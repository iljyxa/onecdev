import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import type * as net from 'net';
import { once } from 'events';
import * as vscode from 'vscode';
import { DebugSessionController } from '../../ui/debug/DebugSessionController';
import { DebugSessionRouter } from '../../ui/debug/DebugSessionRouter';
import { debugProfile, DEBUG_TYPE } from '../../ui/debug/DebugConfigurationProvider';
import { DebugSessionRegistry } from '../../infra/debug/DebugSessionRegistry';
import { adapterRid } from '../../infra/debug/AdapterManifest';
import type { DebugAdapterStatus } from '../../ui/debug/DebugAdapterService';
import { InfoBaseRegistryService } from '../../infra/environment/InfoBaseRegistryService';
import { registerDbCommands } from '../../ui/commands/db/DbCommands';
import type { CommandServices } from '../../ui/commands/_shared';
import type { ConfigEntry } from '../../domain/Configuration';
import { projectCommandTargetFor } from '../../ui/commands/ProjectCommandRegistry';
import type { ManualDebugSession } from '../../ui/debug/DebugHandoffCoordinator';

async function startFakeDebugServer(): Promise<{ port: number; close(): Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = http.createServer((_request, response) => {
    response.statusCode = 200;
    response.end('<xml/>');
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  let closed = false;
  return {
    port: address.port,
    close: async () => {
      if (closed) { return; }
      closed = true;
      for (const socket of sockets) { socket.destroy(); }
      server.close();
      await once(server, 'close');
    },
  };
}

suite('DebugSessionController: подготовка и владение', function () {
  this.timeout(15000);
  const supportedTest=adapterRid(process.platform,process.arch)?test:test.skip;
  let root:string;let cf:string;let db:string;let env:string;let entries:ConfigEntry[];let folder:vscode.WorkspaceFolder;
  let controller:DebugSessionController;let registry:DebugSessionRegistry;let changed:boolean;let ensureHook:()=>void;
  let infoBases:InfoBaseRegistryService; let warningCount:number; let importError:unknown;
  let importSignal:AbortSignal|undefined; let adapterAvailable:boolean; let adapterCustom:boolean;
  let subscriptions:vscode.Disposable[];
  const originalStart=vscode.debug.startDebugging;const originalStop=vscode.debug.stopDebugging;
  const originalWarn=vscode.window.showWarningMessage;const originalInfo=vscode.window.showInformationMessage;const originalError=vscode.window.showErrorMessage;const originalPick=vscode.window.showQuickPick;
  const originalFolder=vscode.workspace.getWorkspaceFolder;
  const originalOpen=vscode.window.showOpenDialog; const originalProgress=vscode.window.withProgress;
  const originalExecute=vscode.commands.executeCommand;
  function descriptor(target: object, key: string): PropertyDescriptor {
    const result = Object.getOwnPropertyDescriptor(target, key);
    assert.ok(result);
    return result;
  }
  const activeDescriptor=descriptor(vscode.window,'activeTextEditor');
  const trustDescriptor=descriptor(vscode.workspace,'isTrusted');
  const remoteDescriptor=descriptor(vscode.env,'remoteName');
  const archDescriptor=descriptor(process,'arch');
  let warningAnswer:string|undefined;let pickIndex:number|undefined;
  let importCount:number;let stopCount:number;
  function restore(){vscode.debug.startDebugging=originalStart;vscode.debug.stopDebugging=originalStop;vscode.window.showWarningMessage=originalWarn;vscode.window.showInformationMessage=originalInfo;vscode.window.showErrorMessage=originalError;vscode.window.showQuickPick=originalPick;vscode.workspace.getWorkspaceFolder=originalFolder;vscode.window.showOpenDialog=originalOpen;vscode.window.withProgress=originalProgress;vscode.commands.executeCommand=originalExecute;Object.defineProperty(vscode.window,'activeTextEditor',activeDescriptor);}
  setup(()=>{
    root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'onec-debug-controller-')));cf=path.join(root,'cf');db=path.join(root,'db');env=path.join(root,'env.json');
    fs.cpSync(path.resolve(__dirname,'../../../src/test/fixtures/debug-probe'),cf,{recursive:true});fs.mkdirSync(db);
    const versionDir=path.join(root,'8.3.27.2342');
    const bin=process.platform==='win32'?path.join(versionDir,'bin'):versionDir;
    const suffix=process.platform==='win32'?'.exe':'';
    fs.mkdirSync(bin,{recursive:true});for(const n of ['1cv8','1cv8c','dbgs']){fs.writeFileSync(path.join(bin,n+suffix),'',{mode:0o700});}
    fs.writeFileSync(env,JSON.stringify({default:{'--ibconnection':`/F${db}`,'--path':path.join(bin,'1cv8'+suffix)}}));
    const adapter=platformAdapter();
    folder={uri:vscode.Uri.file(root),name:'test',index:0};entries=[{rootPath:cf,kind:'cf'}];changed=false;ensureHook=()=>undefined;importCount=stopCount=warningCount=0;importError=undefined;importSignal=undefined;warningAnswer=undefined;pickIndex=undefined;subscriptions=[];adapterAvailable=true;adapterCustom=false;
    registry=new DebugSessionRegistry(path.join(root,'sessions'));
    infoBases=new InfoBaseRegistryService();
    const status=():DebugAdapterStatus=>({available:adapterAvailable,custom:adapterCustom,managed:!adapterCustom,installedVersion:undefined,offlineImportRequired:false});
    controller=new DebugSessionController({
      folder, entries:()=>entries, hasChanges:()=>changed,
      adapter:{
        status,
        ensure:(_signal,report)=>{ensureHook();report('готов');return Promise.resolve(adapter);},
        beginSession:()=>()=>undefined,
        importArchive:(_archive,signal)=>{
          importCount++;
          importSignal=signal;
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- внешняя ошибка может не быть экземпляром Error.
          return importError===undefined?Promise.resolve(adapter):Promise.reject(importError);
        },
      },
      registry,infoBases,
    });
    vscode.window.showWarningMessage=(()=>{warningCount++;return Promise.resolve(warningAnswer);});
    vscode.window.showInformationMessage=(()=>Promise.resolve(undefined));
    vscode.window.showErrorMessage=(()=>Promise.resolve(undefined));
    vscode.window.showQuickPick=((items:readonly unknown[])=>Promise.resolve(pickIndex===undefined?undefined:items[pickIndex])) as typeof vscode.window.showQuickPick;
    vscode.workspace.getWorkspaceFolder=()=>folder;
    vscode.debug.stopDebugging=()=>{stopCount++;return Promise.resolve();};
  });
  teardown(async()=>{restore();for(const d of subscriptions){d.dispose();}await controller.closeAll();fs.rmSync(root,{recursive:true,force:true});});
  function platformAdapter():string{
    if(process.platform==='win32'){return process.env.ComSpec??'cmd.exe';}
    const adapter=path.join(root,'adapter');
    fs.writeFileSync(adapter,"#!/usr/bin/env node\nprocess.stdin.once('data',()=>process.exit(0));\n",{mode:0o700});
    return adapter;
  }
  function resolve(config:vscode.DebugConfiguration,workspace:vscode.WorkspaceFolder|undefined=folder,token?:vscode.CancellationToken) {
    const inner=controller as unknown as {resolve(f:vscode.WorkspaceFolder|undefined,c:vscode.DebugConfiguration,t:vscode.CancellationToken):Promise<vscode.DebugConfiguration|undefined>};
    return inner.resolve(workspace,config,token??new vscode.CancellationTokenSource().token);
  }
  function session(config:vscode.DebugConfiguration,id='id'):vscode.DebugSession{return {id,type:DEBUG_TYPE,workspaceFolder:folder,configuration:config} as vscode.DebugSession;}
  function prepareCurrentPlatform():void{
    const versionDir=path.join(root,'8.3.27.2342');
    const envData=JSON.parse(fs.readFileSync(env,'utf8')) as {default:Record<string,string>};
    if(process.platform==='win32'){
      const bin=path.join(versionDir,'bin');fs.mkdirSync(bin,{recursive:true});
      for(const name of ['1cv8.exe','1cv8c.exe','dbgs.exe']){fs.writeFileSync(path.join(bin,name),'');}
      envData.default['--path']=path.join(bin,'1cv8.exe');
    }else{
      envData.default['--path']=path.join(versionDir,'1cv8');
    }
    fs.writeFileSync(env,JSON.stringify(envData));
  }
  function installStart(reject=false){vscode.debug.startDebugging=(async (_folder:unknown,value:unknown)=>{const resolved=await resolve(value as vscode.DebugConfiguration);if(!resolved){return false;}if(reject){return false;}await controller.createDebugAdapterDescriptor(session(resolved));return true;});}
  supportedTest('регистрация, импорт, две фазы и устаревшие/подменённые профили',async()=>{
    controller.register({subscriptions});assert.ok(subscriptions.length>=5);
    assert.equal(controller.adapterStatus().available,true);
    await controller.importAdapterArchive('archive');assert.equal(importCount,1);
    assert.equal(await resolve({...debugProfile(),password:'secret'}),undefined);
    assert.equal(await resolve(debugProfile('expired')),undefined);
    const cancelled=new vscode.CancellationTokenSource();cancelled.cancel();assert.equal(await resolve(debugProfile(),folder,cancelled.token),undefined);cancelled.dispose();
    assert.equal(await resolve(debugProfile(),{...folder,uri:vscode.Uri.file('/foreign')}),undefined);
    const prepared=await resolve(debugProfile());assert.ok(prepared);assert.deepStrictEqual(await resolve(prepared),prepared);
    await assert.rejects(controller.createDebugAdapterDescriptor(session(debugProfile())),/проверенного/);
    const descriptor=await controller.createDebugAdapterDescriptor(session(prepared));assert.ok(descriptor instanceof vscode.DebugAdapterInlineImplementation);
    await controller.stop(session(prepared));assert.equal(stopCount,1);
  });
  supportedTest('запуск и отмена, отсутствующая база, изменения и неоднозначность',async()=>{
    installStart();const cancelled=new AbortController();cancelled.abort();assert.equal(await controller.start({interactive:false,signal:cancelled.signal}),undefined);
    const started=await controller.start({interactive:false});assert.ok(started);await controller.stop(started);
    installStart(true);assert.equal(await controller.start({interactive:false}),undefined);
    changed=true;assert.equal(await resolve(debugProfile()),undefined);warningAnswer='Продолжить';assert.ok(await resolve(debugProfile()));changed=false;
    const second=path.join(root,'second');fs.cpSync(cf,second,{recursive:true});entries.push({rootPath:second,kind:'cf'});assert.equal(await resolve(debugProfile()),undefined);pickIndex=0;assert.ok(await resolve(debugProfile()));entries.pop();
    fs.rmSync(env);installStart();assert.equal(await controller.start({interactive:false}),undefined);
  });
  supportedTest('изменившийся алиас базы отменяет запуск до аренды',async function(){
    const linkType=process.platform==='win32'?'junction':'dir';
    const target=path.join(root,'other');fs.mkdirSync(target);const alias=path.join(root,'alias');fs.symlinkSync(db,alias,linkType);
    const parsed=JSON.parse(fs.readFileSync(env,'utf8')) as {default:Record<string,string>};parsed.default['--ibconnection']=`/F${alias}`;fs.writeFileSync(env,JSON.stringify(parsed));
    const prepared=await resolve(debugProfile());assert.ok(prepared);ensureHook=()=>{if(process.platform==='win32'){fs.rmdirSync(alias);}else{fs.unlinkSync(alias);}fs.symlinkSync(target,alias,linkType);};await assert.rejects(controller.createDebugAdapterDescriptor(session(prepared)),/Путь к базе изменился/);assert.equal(registry.get('id'),undefined);
  });

  supportedTest('импорт, команды запуска и отказ в диалоге',async()=>{
    vscode.window.showOpenDialog=()=>Promise.resolve(undefined);
    await controller.importAdapter();assert.equal(importCount,0);
    vscode.window.showOpenDialog=()=>Promise.resolve([vscode.Uri.file(path.join(root,'archive.zip'))]);
    await controller.importAdapter();assert.equal(importCount,1);
    importError=new Error('неверный ZIP');await controller.importAdapter();assert.equal(importCount,2);
    importError='ошибка';await controller.importAdapter();assert.equal(importCount,3);
    importError=undefined;
    registerDbCommands({subscriptions} as vscode.ExtensionContext,{} as CommandServices,controller);
    await vscode.commands.executeCommand('onecdev.debug.importAdapter');assert.equal(importCount,4);
    installStart(true);await vscode.commands.executeCommand('onecdev.debug.start');
  });

  supportedTest('профиль из активного BSL, сохранение изменённого буфера и выбор обновления',async()=>{
    const file=path.join(cf,'Ext','ManagedApplicationModule.bsl');
    let saved=false;
    let saveResult=false;
    const document={languageId:'bsl',uri:vscode.Uri.file(file),isDirty:true,save:()=>{saved=true;return Promise.resolve(saveResult);}};
    Object.defineProperty(vscode.window,'activeTextEditor',{configurable:true,value:{document}});
    assert.equal(await resolve(debugProfile()),undefined);assert.equal(saved,false);
    warningAnswer='Сохранить';assert.equal(await resolve(debugProfile()),undefined);assert.ok(saved);
    saveResult=true;assert.ok(await resolve(debugProfile()));
    vscode.workspace.getWorkspaceFolder=()=>undefined;assert.equal(await resolve(debugProfile()),undefined);
    vscode.workspace.getWorkspaceFolder=()=>folder;
    Object.defineProperty(vscode.window,'activeTextEditor',{configurable:true,value:{document:{...document,uri:vscode.Uri.parse('untitled:other')}}});
    assert.equal(await resolve(debugProfile()),undefined);
    Object.defineProperty(vscode.window,'activeTextEditor',{configurable:true,value:undefined});
    let command:string|undefined;
    vscode.commands.executeCommand=((id:string)=>{command=id;return Promise.resolve(undefined);}) as typeof vscode.commands.executeCommand;
    changed=true;warningAnswer='Обновить конфигурацию';assert.equal(await resolve(debugProfile()),undefined);assert.equal(command,'onecdev.updateChangedConfigurations');
  });

  supportedTest('выбор зарегистрированной базы, отказ и переход в настройки окружения',async()=>{
    fs.rmSync(env);
    let command:string|undefined;
    vscode.commands.executeCommand=((id:string)=>{command=id;return Promise.resolve(undefined);}) as typeof vscode.commands.executeCommand;
    infoBases.scan=()=>({bases:[],sources:[],warnings:[]});
    vscode.window.showInformationMessage=()=>Promise.resolve('Настроить окружение');
    assert.equal(await resolve(debugProfile()),undefined);assert.equal(command,'onecdev.configureEnvironment');
    infoBases.scan=()=>({bases:[{id:'s',name:'server',kind:'server',connection:'',sourcePath:root},{id:'empty',name:'empty',kind:'file',connection:'',sourcePath:root},{id:'b',name:'base',kind:'file',connection:'',sourcePath:root,filePath:db}],sources:[],warnings:[]});
    assert.equal(await resolve(debugProfile()),undefined);
    pickIndex=0;
    const versionDir=path.join(root,'999.999.999.999');
    const bin=process.platform==='win32'?path.join(versionDir,'bin'):versionDir;
    const suffix=process.platform==='win32'?'.exe':'';
    fs.mkdirSync(bin,{recursive:true});
    for(const name of ['1cv8','1cv8c','dbgs']){fs.writeFileSync(path.join(bin,name+suffix),'',{mode:0o700});}
    const previous=process.env.PATH;
    process.env.PATH=bin;
    try {assert.ok(await resolve(debugProfile()));}
    finally {if(previous===undefined){delete process.env.PATH;}else{process.env.PATH=previous;}}
  });

  supportedTest('серверная ИБ: проверка сервера отладки, аренда, смена параметров и диагностика',async()=>{
    const fake=await startFakeDebugServer();
    const envData=JSON.parse(fs.readFileSync(env,'utf8')) as {default:Record<string,unknown>};
    envData.default['--ibconnection']='/S127.0.0.1:1541/base';
    envData.default['--debugServerHost']='127.0.0.1';
    envData.default['--debugServerPort']=String(fake.port);
    fs.writeFileSync(env,JSON.stringify(envData));
    const messages:string[]=[];
    vscode.window.showErrorMessage=(message:string)=>{messages.push(message);return Promise.resolve(undefined);};
    try {
      const prepared=await resolve(debugProfile());assert.ok(prepared);
      const debugSession=session(prepared,'srv');
      const descriptor=await controller.createDebugAdapterDescriptor(debugSession);
      assert.ok(descriptor instanceof vscode.DebugAdapterInlineImplementation);
      assert.ok(registry.get('srv'));
      await controller.stop(debugSession);
      const second=await resolve(debugProfile());assert.ok(second);
      const acquire=registry.acquire.bind(registry);
      registry.acquire=async(...args)=>{const lease=await acquire(...args);if(args[1].kind==='server'){args[1].ref='changed';}return lease;};
      try {
        await assert.rejects(controller.createDebugAdapterDescriptor(session(second,'changed-server')),/Параметры подключения/);
        assert.equal(registry.get('changed-server'),undefined);
      } finally {registry.acquire=acquire;}
      const closedPort=fake.port;
      await fake.close();
      const unavailable=JSON.parse(fs.readFileSync(env,'utf8')) as {default:Record<string,unknown>};
      unavailable.default['--debugServerPort']=String(closedPort);
      fs.writeFileSync(env,JSON.stringify(unavailable));
      assert.equal(await resolve(debugProfile()),undefined);
      assert.ok(messages.some(message=>message.includes('Сервер отладки')&&message.includes(`127.0.0.1:${String(closedPort)}`)&&message.includes('-debug -http')));
    } finally {await fake.close();}
  });

  supportedTest('выбор серверной зарегистрированной базы и отсутствие баз',async()=>{
    fs.rmSync(env);
    const deps=(controller as unknown as {deps:{probeServer?:(endpoint:{debugServerHost:string;debugServerPort:number})=>Promise<void>}}).deps;
    const calls:{debugServerHost:string;debugServerPort:number}[]=[];
    deps.probeServer=(endpoint)=>{calls.push(endpoint);return Promise.resolve();};
    const versionDir=path.join(root,'888.888.888.888');
    const bin=process.platform==='win32'?path.join(versionDir,'bin'):versionDir;
    const suffix=process.platform==='win32'?'.exe':'';
    fs.mkdirSync(bin,{recursive:true});
    for(const name of ['1cv8','1cv8c','dbgs']){fs.writeFileSync(path.join(bin,name+suffix),'',{mode:0o700});}
    const previous=process.env.PATH;
    process.env.PATH=bin;
    try {
      const bases=[
        {id:'bad',name:'broken-server',kind:'server' as const,connection:'',sourcePath:root},
        {id:'empty',name:'empty',kind:'file' as const,connection:'',sourcePath:root},
        {id:'s',name:'server',kind:'server' as const,connection:'/Ssrv/base',sourcePath:root,server:'srv',ref:'base'},
        {id:'b',name:'base',kind:'file' as const,connection:'',sourcePath:root,filePath:db},
      ];
      infoBases.scan=()=>({bases,sources:[],warnings:[]});
      let call=0;let offered:{label:string;description:string}[]=[];
      vscode.window.showQuickPick=((items:readonly {label:string;description:string}[])=>{offered=[...items];return Promise.resolve(call++===0?undefined:items[0]);}) as unknown as typeof vscode.window.showQuickPick;
      assert.equal(await resolve(debugProfile()),undefined);
      assert.deepStrictEqual(offered.map(item=>item.description),[`/Ssrv\\base`,db]);
      const prepared=await resolve(debugProfile());assert.ok(prepared);
      assert.deepStrictEqual(calls,[{debugServerHost:'srv',debugServerPort:1550}]);
      let command:string|undefined;
      vscode.commands.executeCommand=((id:string)=>{command=id;return Promise.resolve(undefined);}) as typeof vscode.commands.executeCommand;
      infoBases.scan=()=>({bases:[],sources:[],warnings:[]});
      vscode.window.showInformationMessage=()=>Promise.resolve(undefined);
      assert.equal(await resolve(debugProfile()),undefined);assert.equal(command,undefined);
      vscode.window.showInformationMessage=()=>Promise.resolve('Настроить окружение');
      assert.equal(await resolve(debugProfile()),undefined);assert.equal(command,'onecdev.configureEnvironment');
    } finally {if(previous===undefined){delete process.env.PATH;}else{process.env.PATH=previous;}}
  });

  supportedTest('tracker сообщает события и помечает исходник, изменённый в остановленном сеансе',async()=>{
    controller.register({subscriptions});
    const prepared=await resolve(debugProfile());assert.ok(prepared);
    const debugSession=session(prepared);
    assert.equal(controller.currentHandoffAvailability(), 'none');
    await controller.createDebugAdapterDescriptor(debugSession);
    assert.ok(controller.getSources(debugSession));
    const observed:unknown[]=[];subscriptions.push(controller.onDidProtocolMessage(event=>observed.push(event)));
    const tracker=controller.createDebugAdapterTracker(debugSession);
    tracker.onWillReceiveMessage?.({command:'threads'});
    tracker.onDidSendMessage?.({event:'continued'});
    tracker.onDidSendMessage?.({event:'stopped'});
    assert.equal(observed.length,3);assert.equal(controller.hasSourceChanged(debugSession),false);
    const source=await vscode.workspace.openTextDocument(path.join(cf,'Ext','ManagedApplicationModule.bsl'));
    const edit=new vscode.WorkspaceEdit();
    edit.insert(source.uri,new vscode.Position(0,0),'// изменение\n');
    assert.ok(await vscode.workspace.applyEdit(edit));
    assert.equal(controller.hasSourceChanged(debugSession),true);assert.equal(warningCount,1);
    const secondEdit=new vscode.WorkspaceEdit();
    secondEdit.delete(source.uri,new vscode.Range(0,0,1,0));
    assert.ok(await vscode.workspace.applyEdit(secondEdit));assert.equal(warningCount,1);
    await source.save();
    await controller.stop(debugSession);
    assert.equal(controller.getSources(debugSession),undefined);
    assert.equal(controller.hasSourceChanged(debugSession),false);
    await controller.stop(debugSession);
  });

  supportedTest('неинтерактивный сеанс не показывает предупреждение, но фиксирует изменение исходника',async()=>{
    controller.register({subscriptions});
    installStart();
    const started=await controller.start({interactive:false});assert.ok(started);
    const tracker=controller.createDebugAdapterTracker(started);
    tracker.onDidSendMessage?.({event:'stopped'});
    const source=await vscode.workspace.openTextDocument(path.join(cf,'Ext','ManagedApplicationModule.bsl'));
    const edit=new vscode.WorkspaceEdit();
    edit.insert(source.uri,new vscode.Position(0,0),'// неинтерактивное изменение\n');
    assert.ok(await vscode.workspace.applyEdit(edit));
    assert.equal(controller.hasSourceChanged(started),true);
    assert.equal(warningCount,0);
    await source.save();
    await controller.stop(started);
  });

  supportedTest('отмена между установкой и началом процесса не удерживает аренду',async()=>{
    const abort=new AbortController();
    vscode.debug.startDebugging=(async (_folder:unknown,value:unknown)=>{const prepared=await resolve(value as vscode.DebugConfiguration);assert.ok(prepared);ensureHook=()=>abort.abort();await assert.rejects(controller.createDebugAdapterDescriptor(session(prepared)),/отмен/i);return false;});
    assert.equal(await controller.start({interactive:false,signal:abort.signal}),undefined);
    assert.equal(registry.get('id'),undefined);
  });

  supportedTest('отмена сразу после аренды освобождает её до запуска процесса',async()=>{
    const abort=new AbortController();
    const acquire=registry.acquire.bind(registry);
    registry.acquire=async(...args)=>{const lease=await acquire(...args);abort.abort();return lease;};
    vscode.debug.startDebugging=(async (_folder:unknown,value:unknown)=>{const prepared=await resolve(value as vscode.DebugConfiguration);assert.ok(prepared);await assert.rejects(controller.createDebugAdapterDescriptor(session(prepared)),/отмен/i);return false;});
    assert.equal(await controller.start({interactive:false,signal:abort.signal}),undefined);
    assert.equal(registry.get('id'),undefined);
  });

  supportedTest('отмена во время повторной проверки каталога после аренды не запускает адаптер',async()=>{
    const abort=new AbortController();
    const acquire=registry.acquire.bind(registry);
    const originalRealpath=fs.promises.realpath;
    let rechecked=false;
    registry.acquire=async(...args)=>{
      const lease=await acquire(...args);
      // Прерываем именно повторную файловую проверку после выдачи аренды,
      // а не предыдущую стадию подготовки.
      fs.promises.realpath=((...realpathArgs:Parameters<typeof originalRealpath>)=>{
        if(realpathArgs[0]===db){rechecked=true;abort.abort();}
        return originalRealpath(...realpathArgs);
      }) as typeof originalRealpath;
      return lease;
    };
    vscode.debug.startDebugging=(async (_folder:unknown,value:unknown)=>{
      const prepared=await resolve(value as vscode.DebugConfiguration);assert.ok(prepared);
      await assert.rejects(controller.createDebugAdapterDescriptor(session(prepared)),/отмен/i);
      return false;
    });
    try {
      assert.equal(await controller.start({interactive:false,signal:abort.signal}),undefined);
      assert.ok(rechecked);
      assert.equal(registry.get('id'),undefined);
    } finally { fs.promises.realpath=originalRealpath; }
  });

  supportedTest('подмена канонического каталога после аренды отклоняется',async()=>{
    const target=path.join(root,'alternate');fs.mkdirSync(target);
    const acquire=registry.acquire.bind(registry);
    registry.acquire=async(...args)=>{const lease=await acquire(...args);fs.renameSync(db,path.join(root,'old'));fs.symlinkSync(target,db,process.platform==='win32'?'junction':'dir');return lease;};
    const prepared=await resolve(debugProfile());assert.ok(prepared);
    await assert.rejects(controller.createDebugAdapterDescriptor(session(prepared)),/Путь к базе изменился/);
    assert.equal(registry.get('id'),undefined);
  });

  test('доверие, удалённое окно и непроверенная архитектура запрещают запуск',async()=>{
    try {
      Object.defineProperty(vscode.workspace,'isTrusted',{configurable:true,value:false});
      assert.equal(await controller.start({interactive:false}),undefined);
      Object.defineProperty(vscode.workspace,'isTrusted',trustDescriptor);
      Object.defineProperty(vscode.env,'remoteName',{configurable:true,value:'ssh-remote'});
      assert.equal(await controller.start(),undefined);
      Object.defineProperty(vscode.env,'remoteName',remoteDescriptor);
      adapterAvailable=false;
      Object.defineProperty(process,'arch',{configurable:true,value:'arm64'});
      assert.equal(await controller.start({interactive:false}),undefined);
      adapterCustom=true;
      assert.equal(await controller.start({interactive:false}),undefined);
      adapterAvailable=true; adapterCustom=false;
    } finally {
      adapterAvailable=true; adapterCustom=false;
      Object.defineProperty(vscode.workspace,'isTrusted',trustDescriptor);
      Object.defineProperty(vscode.env,'remoteName',remoteDescriptor);
      Object.defineProperty(process,'arch',archDescriptor);
    }
    assert.equal(await resolve(debugProfile(),{...folder,uri:vscode.Uri.parse('untitled:other')}),undefined);
  });

  test('сбой запуска процесса после аренды освобождает аренду и сессию', async () => {
    const prepared = await resolve(debugProfile());
    assert.ok(prepared);
    const adapter = (controller as unknown as { deps: { adapter: { ensure: (...args: unknown[]) => Promise<string> } } }).deps.adapter;
    const originalEnsure = adapter.ensure;
    adapter.ensure = () => Promise.resolve('\0');
    try {
      await assert.rejects(controller.createDebugAdapterDescriptor(session(prepared, 'spawn-fail')));
      assert.strictEqual(registry.get('spawn-fail'), undefined);
    } finally {
      adapter.ensure = originalEnsure;
    }
  });

  supportedTest('отмена после создания сессии прекращает процесс, чужой тип не останавливается',async()=>{
    const abort=new AbortController();
    let bound:vscode.DebugSession|undefined;
    vscode.debug.startDebugging=(async (_folder:unknown,value:unknown)=>{const prepared=await resolve(value as vscode.DebugConfiguration);assert.ok(prepared);await controller.createDebugAdapterDescriptor(session(prepared));abort.abort();return true;});
    assert.equal(await controller.start({interactive:false,signal:abort.signal,onSession:current=>{bound=current;}}),undefined);
    assert.ok(bound);assert.equal(stopCount,1);
    const prepared=await resolve(debugProfile());assert.ok(prepared);
    const current=session(prepared);
    await controller.createDebugAdapterDescriptor(current);
    await controller.stop({...current,type:'foreign'});
    assert.equal(stopCount,1);await controller.stop(current);assert.equal(stopCount,2);
  });

  supportedTest('отказ исходника вне workspace и отсутствие подходящей конфигурации',async()=>{
    const file=path.join(cf,'Ext','ManagedApplicationModule.bsl');
    vscode.workspace.getWorkspaceFolder=()=>undefined;
    installStart();assert.equal(await controller.start({interactive:false,sourcePath:file}),undefined);
    vscode.workspace.getWorkspaceFolder=()=>folder;
    const originalEntries=entries;
    entries=[];
    assert.equal(await resolve(debugProfile()),undefined);
    entries=originalEntries;
    installStart();assert.equal(await controller.start({interactive:false,sourcePath:path.join(root,'missing.bsl')}),undefined);
    const other=path.join(root,'other');fs.mkdirSync(other);entries.push({rootPath:other,kind:'cf'});
    assert.equal(await controller.start({interactive:false}),undefined);
    assert.equal(await controller.start({interactive:false,cfRoot:root}),undefined);
  });

  supportedTest('закрытие реестра во время диалога не возвращает устаревший профиль',async()=>{
    changed=true;
    let answer:(value:string)=>void=()=>assert.fail();
    let opened:()=>void=()=>assert.fail();
    const dialog=new Promise<void>(resolve=>{opened=resolve;});
    vscode.window.showWarningMessage=()=>{opened();return new Promise<string>(resolve=>{answer=resolve;});};
    const preparing=resolve(debugProfile());
    await dialog;
    await controller.closeAll();
    answer('Продолжить');
    assert.equal(await preparing,undefined);
  });

  supportedTest('истечение времени готового профиля снимает его до запуска',async()=>{
    const original=globalThis.setTimeout;
    let expire:()=>void=()=>assert.fail('Нет таймера профиля');
    // Ускоряем только таймер ожидания готового профиля; остальные таймеры
    // Extension Host выполняются штатно.
    globalThis.setTimeout=((handler:(...args:unknown[])=>void,delay?:number,...args:unknown[])=>{
      if(delay===120000){expire=()=>handler(...args);}
      return original(handler,delay,...args);
    }) as typeof setTimeout;
    try {
      const prepared=await resolve(debugProfile());assert.ok(prepared);
      expire();
      await assert.rejects(controller.createDebugAdapterDescriptor(session(prepared)),/проверенного/);
    } finally {globalThis.setTimeout=original;}
  });
  test('предупреждение об изменении исходника в интерактивном сеансе (переносимо, без платформенного skip)',async()=>{
    const trustedController=controller as unknown as {trusted:(folder:vscode.WorkspaceFolder|undefined)=>unknown};
    const originalTrusted=trustedController.trusted;
    const installer=(controller as unknown as {deps:{adapter:{ensure:(...args:unknown[])=>Promise<string>}}}).deps.adapter;
    const originalEnsure=installer.ensure;
    const errors:string[]=[];
    vscode.window.showErrorMessage=(message:string)=>{errors.push(message);return Promise.resolve(undefined);};
    prepareCurrentPlatform();
    let started:vscode.DebugSession|undefined;
    let source:vscode.TextDocument|undefined;
    try {
      trustedController.trusted=()=>undefined;
      controller.register({subscriptions});
      installStart();
      started=await controller.start({interactive:true});assert.ok(started,errors.join('\n'));
      const tracker=controller.createDebugAdapterTracker(started);
      tracker.onDidSendMessage?.({event:'stopped'});
      source=await vscode.workspace.openTextDocument(path.join(cf,'Ext','ManagedApplicationModule.bsl'));
      const edit=new vscode.WorkspaceEdit();
      edit.insert(source.uri,new vscode.Position(0,0),'// интерактивное изменение\n');
      assert.ok(await vscode.workspace.applyEdit(edit));
      await new Promise(resolve=>setTimeout(resolve,50));
      assert.equal(controller.hasSourceChanged(started),true);
      assert.equal(warningCount,1);
      await source.save();
      const active=started;started=undefined;
      await controller.stop(active);
    } finally {
      if(source){try{await source.save();}catch{/* после сбоя теста сохранение может не требоваться */}}
      if(started){try{await controller.stop(started);}catch{/* остановка уже могла завершиться */}}
      installer.ensure=originalEnsure;
      trustedController.trusted=originalTrusted;
    }
  });

  test('неинтерактивный сеанс не показывает предупреждение об изменении исходника (переносимо)',async()=>{
    const trustedController=controller as unknown as {trusted:(folder:vscode.WorkspaceFolder|undefined)=>unknown};
    const originalTrusted=trustedController.trusted;
    const installer=(controller as unknown as {deps:{adapter:{ensure:(...args:unknown[])=>Promise<string>}}}).deps.adapter;
    const originalEnsure=installer.ensure;
    const errors:string[]=[];
    vscode.window.showErrorMessage=(message:string)=>{errors.push(message);return Promise.resolve(undefined);};
    prepareCurrentPlatform();
    let started:vscode.DebugSession|undefined;
    let source:vscode.TextDocument|undefined;
    try {
      trustedController.trusted=()=>undefined;
      controller.register({subscriptions});
      installStart();
      started=await controller.start({interactive:false});assert.ok(started,errors.join('\n'));
      const tracker=controller.createDebugAdapterTracker(started);
      tracker.onDidSendMessage?.({event:'stopped'});
      source=await vscode.workspace.openTextDocument(path.join(cf,'Ext','ManagedApplicationModule.bsl'));
      const edit=new vscode.WorkspaceEdit();
      edit.insert(source.uri,new vscode.Position(0,0),'// неинтерактивное изменение\n');
      assert.ok(await vscode.workspace.applyEdit(edit));
      await new Promise(resolve=>setTimeout(resolve,50));
      assert.equal(controller.hasSourceChanged(started),true);
      assert.equal(warningCount,0);
      await source.save();
      const active=started;started=undefined;
      await controller.stop(active);
    } finally {
      if(source){try{await source.save();}catch{/* после сбоя теста сохранение может не требоваться */}}
      if(started){try{await controller.stop(started);}catch{/* остановка уже могла завершиться */}}
      installer.ensure=originalEnsure;
      trustedController.trusted=originalTrusted;
    }
  });

  supportedTest('прогресс передачи внешнему установщику сообщает отмену до начала работы',async()=>{
    const cancelled=new vscode.CancellationTokenSource();
    cancelled.cancel();
    vscode.window.withProgress=(_options,task)=>task({report:()=>undefined},cancelled.token);
    try {
      await controller.importAdapterArchive('archive');
      assert.ok(importSignal?.aborted);
    } finally {cancelled.dispose();}
  });

  test('resolveManualSession выбирает активный или единственный ручной сеанс', () => {
    const manualMap = (controller as unknown as { manual: Map<string, ManualDebugSession> }).manual;
    const fakeManual = (id: string): ManualDebugSession => ({
      session: { id, type: DEBUG_TYPE } as vscode.DebugSession,
    } as unknown as ManualDebugSession);
    assert.equal(controller.resolveManualSession(undefined), undefined);
    const first = fakeManual('manual-1');
    manualMap.set(first.session.id, first);
    assert.strictEqual(controller.getManualSession('manual-1'), first);
    assert.strictEqual(controller.resolveManualSession(undefined), first);
    assert.strictEqual(controller.resolveManualSession(first.session), first);
    assert.equal(controller.resolveManualSession({ id: 'foreign', type: DEBUG_TYPE } as vscode.DebugSession), undefined);
    const second = fakeManual('manual-2');
    manualMap.set(second.session.id, second);
    assert.equal(controller.resolveManualSession(undefined), undefined);
    assert.strictEqual(controller.resolveManualSession(second.session), second);
    assert.equal(controller.resolveManualSession({ id: 'missing', type: DEBUG_TYPE } as vscode.DebugSession), undefined);
  });

  test('интерактивный сеанс создаёт ручной сеанс, прокси точек и обновляет состояние tracker; неинтерактивный не попадает', async () => {
    const trustedController = controller as unknown as { trusted: (folder: vscode.WorkspaceFolder | undefined) => unknown };
    const originalTrusted = trustedController.trusted;
    const installer = (controller as unknown as { deps: { adapter: { ensure: (...args: unknown[]) => Promise<string> } } }).deps.adapter;
    const originalEnsure = installer.ensure;
    const errors: string[] = [];
    vscode.window.showErrorMessage = (message: string) => { errors.push(message); return Promise.resolve(undefined); };
    prepareCurrentPlatform();
    let started: vscode.DebugSession | undefined;
    try {
      trustedController.trusted = () => undefined;
      controller.register({ subscriptions });
      installStart();
      started = await controller.start({ interactive: true });
      assert.ok(started, errors.join('\n'));
      const manual = controller.getManualSession(started.id);
      assert.ok(manual);
      assert.strictEqual(manual.session, started);
      assert.ok(manual.sources);
      assert.equal(manual.state.snapshot().debugId, started.id);
      assert.equal(manual.state.snapshot().state, 'starting');
      const tracker = controller.createDebugAdapterTracker(started);
      tracker.onWillReceiveMessage?.({ type: 'request', command: 'launch', seq: 1 });
      tracker.onDidSendMessage?.({ type: 'response', command: 'launch', request_seq: 1, success: true });
      assert.equal(manual.state.snapshot().state, 'running');
      tracker.onDidSendMessage?.({ type: 'event', event: 'stopped', body: { threadId: 1, reason: 'breakpoint' } });
      const snapshot = manual.state.snapshot();
      assert.equal(snapshot.state, 'stopped');
      assert.ok(snapshot.threads[0]?.stopId);
      assert.equal(snapshot.threads[0]?.reason, 'breakpoint');
      tracker.onWillReceiveMessage?.({ type: 'request', command: 'next', seq: 2, arguments: { threadId: 1, singleThread: true } });
      assert.equal(manual.state.snapshot().threads[0]?.stopId, undefined);
      tracker.onDidSendMessage?.({ type: 'response', command: 'next', request_seq: 2, success: true });
      tracker.onDidSendMessage?.({ type: 'event', event: 'continued', body: { threadId: 1, allThreadsContinued: true } });
      assert.equal(manual.state.snapshot().state, 'running');
      tracker.onDidSendMessage?.({ type: 'event', event: 'thread', body: { threadId: 2, reason: 'started' } });
      assert.ok(manual.state.snapshot().threads.some(thread => thread.threadId === 2));
      tracker.onDidSendMessage?.({ type: 'event', event: 'thread', body: { threadId: 2, reason: 'exited' } });
      assert.equal(manual.state.snapshot().threads.some(thread => thread.threadId === 2), false);
      const revision = manual.state.snapshot().revision;
      manual.breakpoints.replace(started.id, {
        configuration: 'Тест',
        path: 'ОбщийМодуль',
        file: path.join(cf, 'Ext', 'ManagedApplicationModule.bsl'),
        lines: [1],
      });
      assert.ok(manual.state.snapshot().revision > revision);
      assert.throws(() => manual.breakpoints.bind(manual.session.id, () => undefined), /уже привязан/);

      const granted: vscode.DebugSession[] = [];
      const revoked: string[] = [];
      const owner = controller.handoff.register({
        onGrant: session => { granted.push(session); },
        onRevoke: sessionId => { revoked.push(sessionId); },
      });
      const pending = owner.request();
      assert.match(pending.code, /^[A-HJ-NP-Z2-9]{8}$/);
      registerDbCommands({ subscriptions } as vscode.ExtensionContext, {} as CommandServices, controller);
      vscode.window.showQuickPick = ((items: readonly unknown[]) => Promise.resolve(items[0])) as typeof vscode.window.showQuickPick;
      const infos: string[] = [];
      vscode.window.showInformationMessage = (message: string) => { infos.push(message); return Promise.resolve(undefined); };
      await vscode.commands.executeCommand('onecdev.debug.handoffToAgent');
      assert.deepStrictEqual(granted, [started]);
      const active = started;
      started = undefined;
      await controller.stop(active);
      assert.equal(controller.getManualSession(active.id), undefined);
      assert.deepStrictEqual(revoked, [active.id]);
      assert.deepStrictEqual(manual.breakpoints.snapshot(active.id), []);
      assert.equal(manual.state.snapshot().state, 'terminated');

      installStart();
      const nonInteractive = await controller.start({ interactive: false });
      assert.ok(nonInteractive, errors.join('\n'));
      assert.equal(controller.getManualSession(nonInteractive.id), undefined);
      const nonInteractiveTracker = controller.createDebugAdapterTracker(nonInteractive);
      nonInteractiveTracker.onWillReceiveMessage?.({ type: 'request', command: 'threads', seq: 1 });
      nonInteractiveTracker.onDidSendMessage?.({ type: 'event', event: 'continued' });
      await controller.stop(nonInteractive);
      await vscode.commands.executeCommand('onecdev.debug.revokeHandoff');
      assert.ok(infos.length >= 2);
      owner.dispose();
    } finally {
      if (started) { try { await controller.stop(started); } catch { /* остановка уже могла завершиться */ } }
      installer.ensure = originalEnsure;
      trustedController.trusted = originalTrusted;
    }
  });

  supportedTest('занятая база отвергает второй запуск без остановки первого и освобождает аренду после остановки', async function () {
    this.timeout(40000);
    let nextId = 0;
    vscode.debug.startDebugging = (async (_folder: unknown, value: unknown) => {
      const prepared = await resolve(value as vscode.DebugConfiguration);
      if (!prepared) { return false; }
      const current = session(prepared, `lease-${String(++nextId)}`);
      try {
        await controller.createDebugAdapterDescriptor(current);
        return true;
      } catch {
        return false;
      }
    });
    const first = await controller.start({ interactive: false });
    assert.ok(first);
    assert.ok(registry.get(first.id));
    assert.equal(stopCount, 0);
    const blocked = await controller.start({ interactive: false });
    assert.equal(blocked, undefined);
    assert.equal(stopCount, 0);
    assert.ok(registry.get(first.id));
    assert.ok(controller.getSources(first));
    assert.equal(registry.get('lease-2'), undefined);
    await controller.stop(first);
    assert.equal(stopCount, 1);
    assert.equal(registry.get(first.id), undefined);
    const third = await controller.start({ interactive: false });
    assert.ok(third);
    assert.ok(registry.get(third.id));
    await controller.stop(third);
    assert.equal(stopCount, 2);
    assert.equal(registry.get(third.id), undefined);
  });

  test('debug-команды при переключении A→B запускают контроллер выбранного проекта и откатываются на primary', async () => {
    const calls: string[] = [];
    const stub = (name: string): DebugSessionController => ({
      start: () => { calls.push(`${name}:start`); return Promise.resolve(undefined); },
      importAdapter: () => { calls.push(`${name}:importAdapter`); return Promise.resolve(); },
      handOffToAgent: () => { calls.push(`${name}:handOff`); return Promise.resolve(); },
      revokeHandoff: () => { calls.push(`${name}:revoke`); return Promise.resolve(); },
    }) as unknown as DebugSessionController;
    const projectA = stub('A');
    const projectB = stub('B');
    const primary = stub('primary');
    let selected: DebugSessionController | undefined = projectA;
    const services = {
      get debugSessionController(): DebugSessionController | undefined { return selected; },
    } as unknown as CommandServices;
    const commands: [string, string][] = [
      ['start', 'start'],
      ['importAdapter', 'importAdapter'],
      ['handoffToAgent', 'handOff'],
      ['revokeHandoff', 'revoke'],
    ];
    const expected = (name: string): string[] => commands.map(([, method]) => `${name}:${method}`);
    const subscriptions: vscode.Disposable[] = [];
    try {
      registerDbCommands({ subscriptions } as vscode.ExtensionContext, services, primary);
      for (const [command] of commands) { await vscode.commands.executeCommand(`onecdev.debug.${command}`); }
      assert.deepStrictEqual(calls, expected('A'));
      calls.length = 0;
      selected = projectB;
      for (const [command] of commands) { await vscode.commands.executeCommand(`onecdev.debug.${command}`); }
      assert.deepStrictEqual(calls, expected('B'));
      calls.length = 0;
      selected = undefined;
      await vscode.commands.executeCommand('onecdev.debug.start');
      assert.deepStrictEqual(calls, ['primary:start']);
    } finally {
      for (const disposable of subscriptions) { disposable.dispose(); }
    }
    calls.length = 0;
    const noFallbackSubscriptions: vscode.Disposable[] = [];
    let missing: DebugSessionController | undefined = projectA;
    const noFallbackServices = {
      get debugSessionController(): DebugSessionController | undefined { return missing; },
    } as unknown as CommandServices;
    try {
      registerDbCommands({ subscriptions: noFallbackSubscriptions } as vscode.ExtensionContext, noFallbackServices);
      missing = undefined;
      await vscode.commands.executeCommand('onecdev.debug.start');
      assert.deepStrictEqual(calls, []);
    } finally {
      for (const disposable of noFallbackSubscriptions) { disposable.dispose(); }
    }
  });

  supportedTest('маршрутизатор отладки направляет провайдер, дескриптор и трекер к контроллеру папки сеанса', async () => {
    const rootB = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'onec-debug-router-')));
    const cfB = path.join(rootB, 'cf');
    const dbB = path.join(rootB, 'db');
    const envB = path.join(rootB, 'env.json');
    fs.cpSync(path.resolve(__dirname, '../../../src/test/fixtures/debug-probe'), cfB, { recursive: true });
    fs.mkdirSync(dbB);
    const versionDir = path.join(rootB, '8.3.27.2342');
    const bin = process.platform === 'win32' ? path.join(versionDir, 'bin') : versionDir;
    const suffix = process.platform === 'win32' ? '.exe' : '';
    fs.mkdirSync(bin, { recursive: true });
    for (const name of ['1cv8', '1cv8c', 'dbgs']) {
      fs.writeFileSync(path.join(bin, name + suffix), '', { mode: 0o700 });
    }
    fs.writeFileSync(envB, JSON.stringify({ default: { '--ibconnection': `/F${dbB}`, '--path': path.join(bin, '1cv8' + suffix) } }));
    const folderB: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootB), name: 'test-b', index: 1 };
    const adapter = platformAdapter();
    const controllerB = new DebugSessionController({
      folder: folderB,
      entries: () => [{ rootPath: cfB, kind: 'cf' }],
      hasChanges: () => false,
      adapter: {
        status: () => ({ available: true, custom: false, managed: true, installedVersion: undefined, offlineImportRequired: false }),
        ensure: (_signal, report) => { report('готов'); return Promise.resolve(adapter); },
        beginSession: () => () => undefined,
        importArchive: () => Promise.resolve(adapter),
      },
      registry: new DebugSessionRegistry(path.join(rootB, 'sessions')),
      infoBases,
    });
    const router = new DebugSessionRouter((candidate) =>
      candidate?.uri.fsPath === folderB.uri.fsPath
        ? controllerB
        : candidate?.uri.fsPath === folder.uri.fsPath
          ? controller
          : undefined);
    const routerSubscriptions: vscode.Disposable[] = [];
    const cancelled = new vscode.CancellationTokenSource();
    let sessionB: vscode.DebugSession | undefined;
    try {
      router.register({ subscriptions: routerSubscriptions });
      assert.ok(routerSubscriptions.length >= 4);
      assert.deepStrictEqual(router.provideDebugConfigurations(), [debugProfile()]);
      const configA = await router.resolveDebugConfiguration(folder, debugProfile(), cancelled.token);
      assert.ok(configA);
      const configB = await router.resolveDebugConfigurationWithSubstitutedVariables(folderB, debugProfile(), cancelled.token);
      assert.ok(configB);
      assert.notDeepStrictEqual(configA, configB);
      const foreignFolder: vscode.WorkspaceFolder = { ...folderB, uri: vscode.Uri.file(path.join(rootB, 'foreign')) };
      assert.strictEqual(await router.resolveDebugConfiguration(foreignFolder, debugProfile(), cancelled.token), undefined);
      sessionB = { id: 'router-b', type: DEBUG_TYPE, workspaceFolder: folderB, configuration: configB } as vscode.DebugSession;
      await router.createDebugAdapterDescriptor(sessionB);
      assert.ok(controllerB.getSources(sessionB));
      assert.strictEqual(controller.getSources(sessionB), undefined);
      assert.ok(router.createDebugAdapterTracker(sessionB));
      const foreignSession = { ...sessionB, id: 'router-foreign', workspaceFolder: foreignFolder } as vscode.DebugSession;
      assert.strictEqual(router.createDebugAdapterTracker(foreignSession), undefined);
      await assert.rejects(router.createDebugAdapterDescriptor(foreignSession), /Не найден контроллер/);
    } finally {
      if (sessionB && controllerB.getSources(sessionB)) {
        await controllerB.stop(sessionB);
      }
      cancelled.dispose();
      for (const disposable of routerSubscriptions) { disposable.dispose(); }
      await controllerB.closeAll();
      fs.rmSync(rootB, { recursive: true, force: true });
    }
  });

  test('команды передачи отладки объявлены, маршрутизируются и освобождают координатор при closeAll', async () => {
    const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../package.json'), 'utf-8')) as {
      contributes: { commands: { command: string; title: string }[] };
    };
    const titles = new Map(manifest.contributes.commands.map(item => [item.command, item.title]));
    assert.equal(titles.get('onecdev.debug.handoffToAgent'), '1С: Передать управление отладкой агенту');
    assert.equal(titles.get('onecdev.debug.revokeHandoff'), '1С: Отозвать управление отладкой у агента');
    assert.equal(titles.get('onecdev.debug.updateAdapter'), '1С: Проверить обновление адаптера отладки');
    assert.deepStrictEqual(projectCommandTargetFor('onecdev.debug.handoffToAgent', []), { kind: 'prompt' });
    assert.deepStrictEqual(projectCommandTargetFor('onecdev.debug.revokeHandoff', []), { kind: 'prompt' });
    const infos: string[] = [];
    vscode.window.showInformationMessage = (message: string) => { infos.push(message); return Promise.resolve(undefined); };
    registerDbCommands({ subscriptions } as vscode.ExtensionContext, {} as CommandServices, controller);
    await vscode.commands.executeCommand('onecdev.debug.handoffToAgent');
    await vscode.commands.executeCommand('onecdev.debug.revokeHandoff');
    assert.equal(infos.length, 2);
    const owner = controller.handoff.register({
      onGrant: () => undefined,
      onRevoke: () => undefined,
    });
    owner.request();
    await controller.closeAll();
    const coordinator = controller.handoff as unknown as { listPending(): readonly unknown[] };
    assert.deepStrictEqual(coordinator.listPending(), []);
    assert.throws(() => owner.request(), /закрыт/);
  });
});
