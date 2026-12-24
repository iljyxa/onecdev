import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { DebugStartOptions, DebugProtocolObservation } from '../../ui/debug/DebugSessionController';
import { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';
import { McpMetadataPathService } from '../../ui/mcp/McpMetadataPathService';
import { McpDebugService, isMcpDebugVariablesAccessAllowed } from '../../ui/mcp/McpDebugService';
import { McpDebugError } from '../../ui/mcp/registration/McpDebugTools';
import { ProjectSecretStorage } from '../../infra/environment/ProjectSecretStorage';
import { VERIFIED_ADAPTER_ASSETS, type AdapterAsset } from '../../infra/debug/AdapterManifest';
import type { ChangedConfiguration } from '../../infra/fs/ConfigurationChangeDetector';
import { UiInteractionGuard } from './support/uiInteractionGuard';

interface Status { debugId: string; state: string; revision: number; access: string; threads: {threadId: number; stopId?: string}[]; breakpoints: {requestedLine: number}[] }
interface Frame { frameRef: string; path?: string; unmapped?: boolean; line: number }
interface Variable { name: string; masked: boolean; value?: string; truncated: boolean; variablesRef?: string }
const configuration = 'Configuration';
const canonical = 'ОбщиеМодули.Проверка';
const initial = { configuration, requestId: 'start', mode: 'launch' as const };
const noSignal = new AbortController().signal;
function errorCode(code: string) { return (error: unknown) => (error as {code?: string}).code === code; }

suite('McpDebugService: жизненный цикл и протокол', () => {
  let root: string;
  let cf: string;
  let file: string;
  let tree: MetadataTreeProvider;
  let events: vscode.EventEmitter<DebugProtocolObservation>;
  let terminated: vscode.EventEmitter<vscode.DebugSession>;
  let trusted: boolean;
  let releaseFailure: boolean;
  let service: McpDebugService;
  let options: DebugStartOptions;
  let current: vscode.DebugSession;
  let starts: number;
  let stops: number;
  let changed: boolean;
  let sourceChanged: boolean;
  let asset: AdapterAsset | undefined;
  let accessAllowed: boolean;
  let logs: string[];
  let storage: ProjectSecretStorage;
  let guard: UiInteractionGuard;
  let startBehavior: 'ok' | 'fail' | 'throw' | 'pending' | 'unbound';
  let completeStart: (session: vscode.DebugSession | undefined) => void;
  let failStop: boolean;
  let responseRace: boolean;
  let calls: string[];
  let seq: number;
  let proxy: ReturnType<NonNullable<DebugStartOptions['breakpoints']>> | undefined;

  function event(name: string, body: unknown = {}): void {
    events.fire({ session: current, direction: 'response', message: { type: 'event', event: name, body } });
  }
  function makeSession(id: string): vscode.DebugSession {
    return { id, customRequest: async (command: string, args?: Record<string, unknown>) => {
      await Promise.resolve();
      calls.push(command);
      if (command === 'threads') { if (responseRace) { event('thread', { reason: 'started', threadId: 7 }); } return { threads: [{ id: 1, name: 'Поток' }] }; }
      if (command === 'stackTrace') { return { stackFrames: [{ id: 10, name: 'Метод', line: 5, column: 1, source: { path: file } }, { id: 20, name: 'Другой', line: 1, column: 0, source: { path: '/foreign' } }, { id: 30, name: 'Неизвестный', line: 0, column: 0 }] }; }
      if (command === 'scopes') { return { scopes: [{ name: 'Локальные', expensive: false, variablesReference: 3 }] }; }
      if (command === 'variables') { return { variables: [{ name: 'Result', value: '42'.repeat(300), type: 'Число', variablesReference: 4 }, { name: 'Пароль', value: 'hidden', variablesReference: 5 }, { name: 'Value', value: 'control-secret', variablesReference: 6 }] }; }
      const requestSeq = ++seq;
      if (!options.onRequest?.({ type: 'request', command, seq: requestSeq, arguments: args })) { throw new Error('Rejected'); }
      if (command === 'next' || command === 'stepIn' || command === 'stepOut') { event('stopped', { reason: 'step', threadId: 1 }); }
      events.fire({ session: current, direction: 'response', message: { type: 'response', request_seq: requestSeq, success: true, command } });
      return {};
    } } as unknown as vscode.DebugSession;
  }

  setup(async () => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'onec-mcp-debug-service-')));
    cf = path.join(root, 'cf');
    fs.cpSync(path.resolve(__dirname, '../../../src/test/fixtures/debug-probe'), cf, { recursive: true });
    file = path.join(cf, 'CommonModules', 'Проверка', 'Ext', 'Module.bsl');
    const db = path.join(root, 'db'); fs.mkdirSync(db);
    const versionRoot = path.join(root, '8.3.27.2342');
    const bin = process.platform === 'win32' ? path.join(versionRoot, 'bin') : versionRoot;
    const suffix = process.platform === 'win32' ? '.exe' : '';
    fs.mkdirSync(bin, {recursive:true});
    for (const name of ['1cv8', '1cv8c', 'dbgs']) { fs.writeFileSync(path.join(bin, name + suffix), '', {mode:0o700}); }
    fs.writeFileSync(path.join(root, 'env.json'), JSON.stringify({default: {'--ibconnection': `/F${db}`, '--path': path.join(bin, '1cv8' + suffix)}}));
    tree = new MetadataTreeProvider([{rootPath: cf, kind: 'cf'}], vscode.Uri.file(root), path.join(root, 'cache'));
    events = new vscode.EventEmitter<DebugProtocolObservation>();
    terminated = new vscode.EventEmitter<vscode.DebugSession>(); trusted=true; releaseFailure=false;
    starts = stops = seq = 0; changed = sourceChanged = failStop = responseRace = false; calls = []; proxy = undefined;
    accessAllowed = false; logs = [];
    asset = VERIFIED_ADAPTER_ASSETS[0]; startBehavior = 'ok';
    const secrets = new Map<string,string>();
    storage = new ProjectSecretStorage({get: key => Promise.resolve(secrets.get(key)), store: (key, value) => {secrets.set(key,value); return Promise.resolve();}, delete: key => {secrets.delete(key); return Promise.resolve();}}, root);
    await storage.setDbPassword('control-secret');
    service = new McpDebugService({
      onDidProtocolMessage: events.event,
      start: (startOptions) => {
        options = startOptions ?? {}; current = makeSession(String(++starts));
        if(startBehavior==='unbound') {return new Promise(resolve=>{completeStart=resolve;});}
        options.onSession?.(current);
        proxy = options.breakpoints?.(raw => {
          const packet = raw as {seq: number};
          queueMicrotask(() => proxy?.response({type:'response',command:'setBreakpoints',request_seq:packet.seq,success:!releaseFailure,body:{breakpoints:[]}}));
        });
        if (startBehavior === 'throw') { return Promise.reject(new Error('Ошибка процесса')); }
        if (startBehavior === 'fail') { return Promise.resolve(undefined); }
        if (startBehavior === 'pending') { return new Promise(resolve => { completeStart = resolve; }); }
        return Promise.resolve(current);
      },
      stop: () => { stops++; if (failStop) { return Promise.reject(new Error('Ошибка остановки')); } event('terminated'); proxy?.dispose(); return Promise.resolve(); },
      hasSourceChanged: () => sourceChanged,
    }, { treeProvider: tree, workspaceFolder: {uri:vscode.Uri.file(root),name:'test',index:0}, getChangedConfigurations: () => changed ? [{} as ChangedConfiguration] : [], projectSecretStorage: storage, outputChannel: { appendLine: (line: string) => { logs.push(line); } } as unknown as vscode.OutputChannel },
    new McpMetadataPathService(tree), { asset: () => asset, isVariableAccessAllowed: () => accessAllowed, isTrusted: () => trusted, onTerminate: terminated.event });
    guard = new UiInteractionGuard();
  });
  teardown(async () => {
    try {
      await service.dispose();
      guard.assertNoUi();
    } finally {
      guard.dispose();
      proxy?.dispose(); events.dispose(); terminated.dispose(); tree.dispose(); fs.rmSync(root,{recursive:true,force:true});
    }
  });

  async function start(requestId = 'start'): Promise<Status> {
    const result = await service.start({...initial,requestId}) as Status;
    await new Promise(resolve => setImmediate(resolve));
    return service.status({debugId:result.debugId}) as Status;
  }
  function status(debugId: string): Status { return service.status({debugId}) as Status; }
  function stopAt(debugId: string): string {
    event('stopped',{threadId:1,reason:'breakpoint'});
    const stopId = status(debugId).threads.find(thread => thread.threadId===1)?.stopId;
    assert.ok(stopId); return stopId;
  }
  async function stack(debugId:string, stopId:string): Promise<{frames:Frame[];nextOffset?:number}> {
    return service.stack({debugId,threadId:1,stopId}) as Promise<{frames:Frame[];nextOffset?:number}>;
  }

  test('возможности, отказы контекста и ограничения запуска', async () => {
    assert.deepStrictEqual((await service.capabilities({configuration}) as {modes:string[]}).modes,['launch']);
    asset = {...VERIFIED_ADAPTER_ASSETS[0],url:'https://example.test/adapter.zip'};
    assert.equal((await service.capabilities({configuration}) as {offlineImportRequired:boolean}).offlineImportRequired,false);
    asset = undefined;
    assert.deepStrictEqual((await service.capabilities({configuration}) as {modes:string[]}).modes,[]);
    await assert.rejects(service.start(initial), errorCode('UNSUPPORTED'));
    asset = VERIFIED_ADAPTER_ASSETS[0];
    await assert.rejects(service.start({...initial,requestId:'attach',mode:'attach'}),errorCode('UNSUPPORTED'));
    await assert.rejects(service.start({...initial,requestId:'target',targetId:'x'}),errorCode('UNSUPPORTED'));
    await assert.rejects(service.capabilities({configuration:'missing'}),errorCode('AMBIGUOUS_TARGET'));
    changed = true; await assert.rejects(service.capabilities({configuration}),errorCode('SOURCE_CHANGED')); changed=false;
    const cfe=path.join(root,'cfe'); fs.cpSync(path.resolve(__dirname,'../../../example/2.21/src/cfe/EVOLC'),cfe,{recursive:true});
    tree.updateEntries([{rootPath:cf,kind:'cf'},{rootPath:cfe,kind:'cfe'}]);
    const extensionName=new McpMetadataPathService(tree).getWorkspaceOverview().extensions[0].configuration;
    await assert.rejects(service.capabilities({configuration:extensionName}),errorCode('AMBIGUOUS_TARGET'));
    fs.rmSync(path.join(root,'env.json')); await assert.rejects(service.capabilities({configuration}),errorCode('AMBIGUOUS_TARGET'));
  });

  test('уникальность запросов всего подключения и проверка групп до запуска', async () => {
    const group = {configuration,path:canonical,lines:[5]};
    await assert.rejects(service.start({...initial,requestId:'duplicate',breakpoints:[group,{...group,lines:[7]}]}),errorCode('INVALID_BREAKPOINTS'));
    await assert.rejects(service.start({...initial,requestId:'many',breakpoints:[{...group,lines:Array(101).fill(1) as number[]}]}),errorCode('INVALID_BREAKPOINTS'));
    await assert.rejects(service.start({...initial,requestId:'bad-line',breakpoints:[{...group,lines:[99]}]}),errorCode('INVALID_BREAKPOINT'));
    assert.equal(starts,0);
    const s = await service.start({...initial,breakpoints:[group]}) as Status;
    assert.equal((await service.start({...initial,breakpoints:[group]}) as Status).debugId,s.debugId);
    assert.throws(()=>service.start({...initial,breakpoints:[]}), errorCode('REQUEST_CONFLICT'));
    assert.throws(()=>service.stop({debugId:s.debugId,requestId:'start'}), errorCode('REQUEST_CONFLICT'));
    const other = await start('other');
    await service.set_breakpoints({debugId:s.debugId,requestId:'points',...group});
    await assert.rejects(service.set_breakpoints({debugId:other.debugId,requestId:'points',...group}),errorCode('REQUEST_CONFLICT'));
    assert.equal((service.status({}) as {sessions:Status[]}).sessions.length,2);
    assert.throws(()=>service.status({debugId:'foreign'}),errorCode('NOT_FOUND'));
    assert.throws(()=>service.targets({debugId:s.debugId}),errorCode('UNSUPPORTED'));
    assert.throws(()=>service.select_target({debugId:s.debugId,requestId:'target2',targetRef:'x'}),errorCode('UNSUPPORTED'));
  });

  test('стек, ссылки, ожидание, отказ доступа к значениям и шаги', async () => {
    const s = await start(); const id = s.debugId;
    assert.equal(s.state,'running');
    assert.equal(s.access,'denied');
    await service.threads({debugId:id}); responseRace=true; await service.threads({debugId:id});
    const stopId = stopAt(id);
    const waited=await service.wait({debugId:id,afterRevision:0},noSignal) as Status & {timedOut:boolean}; assert.equal(waited.timedOut,false);
    const page=await service.stack({debugId:id,threadId:1,stopId,offset:0,limit:1}) as {frames:Frame[];nextOffset?:number}; assert.equal(page.nextOffset,1); assert.equal(page.frames[0].path,canonical);
    const all=await stack(id,stopId); assert.equal(all.frames.length,3); assert.ok(all.frames[1].unmapped); assert.ok(all.frames[2].unmapped);
    const scopes=await service.scopes({debugId:id,stopId,frameRef:all.frames[0].frameRef}) as {scopes:{variablesRef:string}[]};
    const args={debugId:id,stopId,variablesRef:scopes.scopes[0].variablesRef};
    await assert.rejects(service.variables({...args,limit:2}), (error: unknown) => error instanceof McpDebugError
      && error.code === 'ACCESS_DENIED' && !error.retryable
      && error.message.includes('onecdev.mcp.debugVariablesAccess')
      && !error.message.includes('control-secret'));
    // Переключение настройки после создания сеанса не расширяет его права.
    accessAllowed = true;
    await assert.rejects(service.variables(args), errorCode('ACCESS_DENIED'));
    accessAllowed = false;
    assert.equal(options.onRequest?.({type:'request',command:'next',arguments:{}}),false);
    assert.equal(options.onRequest?.({type:'request',command:'next',arguments:{threadId:2}}),false);
    assert.equal(options.onRequest?.({type:'request',command:'next',arguments:{threadId:1,__onecdevStopId:'old'}}),false);
    assert.equal(options.onRequest?.({type:'request',command:'threads'}),true);
    const step={debugId:id,requestId:'step',threadId:1,stopId,kind:'over' as const};
    const stepped=await service.step(step) as Status; assert.equal((await service.step(step) as Status).revision,stepped.revision); assert.equal(calls.filter(c=>c==='next').length,1);
    await assert.rejects(service.scopes({debugId:id,stopId,frameRef:all.frames[0].frameRef}),errorCode('STALE_STOP'));
    const again=status(id).threads.find(t=>t.threadId===1)?.stopId; assert.ok(again);
    await assert.rejects(service.continue({debugId:id,requestId:'single',threadId:1,stopId:again,scope:'thread'}),errorCode('UNSUPPORTED'));
    await service.continue({debugId:id,requestId:'all',threadId:1,stopId:again,scope:'all'});
    sourceChanged=true; await assert.rejects(service.threads({debugId:id}),errorCode('SOURCE_CHANGED')); sourceChanged=false;
    stopAt(id); assert.equal(options.onRequest?.({type:'request',command:'next',seq:99,arguments:{threadId:1}}),true);
    await service.stop({debugId:id,requestId:'stop'}); await new Promise(resolve=>setImmediate(resolve));
    assert.equal(status(id).state,'terminated'); assert.equal((await service.stop({debugId:id,requestId:'again'}) as Status).state,'terminated');
    await assert.rejects(service.threads({debugId:id}),errorCode('ADAPTER_EXITED'));
  });

  test('доступ по machine-настройке: granted, маскирование SENSITIVE и пароля, недоверие', async () => {
    accessAllowed = true;
    const s = await start('granted-access'); const id = s.debugId;
    assert.equal(s.access,'granted');
    const stopId = stopAt(id);
    const frames = await stack(id, stopId);
    const scopes = await service.scopes({debugId:id,stopId,frameRef:frames.frames[0].frameRef}) as {scopes:{variablesRef:string}[]};
    const args = {debugId:id,stopId,variablesRef:scopes.scopes[0].variablesRef};
    const page = await service.variables({...args,limit:2}) as {variables:Variable[];nextOffset:number};
    assert.equal(page.nextOffset,2);
    assert.equal(page.variables.length,2);
    assert.equal(page.variables[0].masked,false);
    assert.equal(page.variables[0].value?.length,512);
    assert.equal(page.variables[0].truncated,true);
    assert.ok(page.variables[1].masked);
    assert.equal(page.variables[1].value,undefined);
    const all = await service.variables(args) as {variables:Variable[]};
    assert.equal(all.variables[0].masked,false);
    assert.ok(all.variables[0].variablesRef);
    assert.ok(all.variables[1].masked);
    assert.equal(all.variables[1].value,undefined);
    assert.ok(all.variables[2].masked);
    assert.equal(all.variables[2].value,undefined);
    assert.equal(all.variables[2].variablesRef,undefined);

    await storage.setDbPassword('');
    const withoutPassword = await service.variables(args) as {variables:Variable[]};
    assert.equal(withoutPassword.variables[0].masked,false);
    assert.ok(withoutPassword.variables[1].masked);
    assert.equal(withoutPassword.variables[2].masked,false);
    assert.ok(withoutPassword.variables[2].variablesRef);
    await storage.setDbPassword('control-secret');

    // Недоверенная папка запрещает доступ, даже если настройка включена.
    const pending = service.start({...initial,requestId:'untrusted-grant'});
    trusted = false;
    const denied = await pending as Status;
    trusted = true;
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(status(denied.debugId).access,'denied');
    await service.stop({debugId:denied.debugId,requestId:'stop-untrusted'});
    await new Promise(resolve=>setImmediate(resolve));
    await assert.rejects(service.threads({debugId:denied.debugId}),errorCode('ADAPTER_EXITED'));
  });

  test('лимиты, недоверенный проект, завершение и закрытие транспорта', async () => {
    trusted=false; await assert.rejects(service.capabilities({configuration}),errorCode('UNTRUSTED_WORKSPACE')); trusted=true;
    startBehavior='fail';
    const failed=await start('fail-first');
    for(let i=0;i<31;i++) {await start(`fail-${String(i)}`);}
    await assert.rejects(service.start({...initial,requestId:'limit'}),errorCode('TARGET_BUSY'));
    for(let i=0;i<967;i++) {await service.stop({debugId:failed.debugId,requestId:`stop-${String(i)}`});}
    assert.throws(()=>service.stop({debugId:failed.debugId,requestId:'overflow'}),errorCode('REQUEST_LIMIT'));
    terminated.fire(current);
  });

  test('при закрытии работающего сеанса приватные точки удаляются до отключения прокси', async () => {
    const group={configuration,path:canonical,lines:[5]};
    const first=await service.start({...initial,breakpoints:[group]}) as Status;
    await new Promise(resolve=>setImmediate(resolve)); proxy?.response({type:'event',event:'initialized'});
    await new Promise(resolve=>setImmediate(resolve));
    const stopId=stopAt(first.debugId);
    const frames=await stack(first.debugId,stopId);
    const scopes=await service.scopes({debugId:first.debugId,stopId,frameRef:frames.frames[0].frameRef}) as {scopes:{variablesRef:string}[]};
    await assert.rejects(service.variables({debugId:first.debugId,stopId,variablesRef:scopes.scopes[0].variablesRef}),errorCode('ACCESS_DENIED'));
    releaseFailure=true; guard.reset(); logs.length=0;
    await service.dispose(); assert.equal(stops,0);
    assert.ok(logs.some(line=>line.includes('отладка остаётся под управлением VS Code')));
    assert.ok(logs.some(line=>line.includes('Не удалось восстановить точки пользователя')));
    guard.assertNoUi();
    assert.equal(options.onRequest?.({type:'request',command:'next',arguments:{threadId:1}}),true);
  });

  test('закрытие подключения с успешным восстановлением точек пишет журнал без UI', async () => {
    const group={configuration,path:canonical,lines:[5]};
    const first=await service.start({...initial,requestId:'dispose-ok',breakpoints:[group]}) as Status;
    await new Promise(resolve=>setImmediate(resolve)); proxy?.response({type:'event',event:'initialized'});
    await new Promise(resolve=>setImmediate(resolve));
    stopAt(first.debugId);
    guard.reset(); logs.length=0; releaseFailure=false;
    await service.dispose();
    assert.ok(logs.some(line=>line.includes('отладка остаётся под управлением VS Code')));
    assert.ok(!logs.some(line=>line.includes('Не удалось восстановить точки пользователя')));
    guard.assertNoUi();
  });

  test('событие завершения ручным Stop и отказ остановки', async () => {
    const first=await start('a'); terminated.fire(current);assert.equal(status(first.debugId).state,'terminated');
    const second=await start('b');failStop=true;await service.stop({debugId:second.debugId,requestId:'stop-failure'});await new Promise(resolve=>setImmediate(resolve));assert.equal(status(second.debugId).state,'failed');
  });

  test('закрытие до разрешения контекста и отсутствие DAP-сессии при подготовке', async () => {
    startBehavior='unbound';const pending=await start('unbound');
    await assert.rejects(service.threads({debugId:pending.debugId}),errorCode('NOT_STOPPED'));
    await service.stop({debugId:pending.debugId,requestId:'cancel'});completeStart(undefined);
    const racing=service.start({...initial,requestId:'racing'});await service.dispose();await assert.rejects(racing,errorCode('NOT_FOUND'));
  });

  test('сбой запуска и закрытие подключения при привязанном, но не запущенном сеансе', async () => {
    startBehavior='fail'; const failed=await start('fail'); assert.equal(failed.state,'failed');
    startBehavior='throw'; assert.equal((await start('throw')).state,'failed');
    startBehavior='pending'; const pending=await start('pending'); assert.equal(pending.state,'starting');
    const closing=service.dispose(); assert.equal(options.signal?.aborted,true); completeStart(current); await closing;
    await new Promise(resolve=>setImmediate(resolve)); assert.equal(stops,1);
    assert.throws(()=>service.status({debugId:pending.debugId}),errorCode('NOT_FOUND'));
  });
});

suite('Настройка MCP-доступа к переменным отладки', () => {
  test('package.json объявляет machine-настройку по умолчанию выключенной', () => {
    interface Setting { type?: string; default?: unknown; scope?: string; description?: string }
    interface ConfigurationSection { properties?: Record<string, Setting> }
    const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../package.json'), 'utf-8')) as {
      contributes?: { configuration?: ConfigurationSection | ConfigurationSection[] };
    };
    const configuration = manifest.contributes?.configuration;
    const sections: ConfigurationSection[] = Array.isArray(configuration) ? configuration : configuration ? [configuration] : [];
    const setting = sections.map(section => section.properties?.['onecdev.mcp.debugVariablesAccess'])
      .find((value): value is Setting => value !== undefined);
    assert.ok(setting, 'Настройка onecdev.mcp.debugVariablesAccess не объявлена');
    assert.strictEqual(setting.type, 'boolean');
    assert.strictEqual(setting.default, false);
    assert.strictEqual(setting.scope, 'machine');
    assert.ok(typeof setting.description === 'string' && setting.description.length > 0);
    assert.match(setting.description, /MCP/);
    assert.match(setting.description, /отлад/);
  });

  test('настройка читается из секции onecdev с безопасным значением по умолчанию', () => {
    const original = vscode.workspace.getConfiguration;
    try {
      const calls: { section?: string; key?: string; fallback?: unknown }[] = [];
      const falseCalls: { section?: string; key?: string; fallback?: unknown }[] = [];
      vscode.workspace.getConfiguration = ((section?: string) => ({
        get: (key: string, fallback?: unknown) => {
          calls.push({ section, key, fallback });
          return true;
        },
      })) as unknown as typeof vscode.workspace.getConfiguration;
      assert.strictEqual(isMcpDebugVariablesAccessAllowed(), true);
      assert.deepStrictEqual(calls, [{ section: 'onecdev', key: 'mcp.debugVariablesAccess', fallback: false }]);
      vscode.workspace.getConfiguration = ((section?: string) => ({
        get: (key: string, fallback?: unknown) => {
          falseCalls.push({ section, key, fallback });
          return false;
        },
      })) as unknown as typeof vscode.workspace.getConfiguration;
      assert.strictEqual(isMcpDebugVariablesAccessAllowed(), false);
      assert.deepStrictEqual(falseCalls, [{ section: 'onecdev', key: 'mcp.debugVariablesAccess', fallback: false }]);
    } finally { vscode.workspace.getConfiguration = original; }
  });
});
