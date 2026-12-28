import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import { DebugAdapterProcess, spawnAdapterProcess, type AdapterSpawn, type DebugBreakpointFactory } from '../../ui/debug/DebugAdapterProcess';
import { terminateAdapterProcess } from '../../infra/debug/AdapterProcessTree';
import { DebugSessionRegistry } from '../../infra/debug/DebugSessionRegistry';
import type { AdapterConfiguration } from '../../infra/debug/AdapterConfiguration';
import { isWindowsStandCommandLine } from './support/oneCStand';

const runner = String.raw`#!/usr/bin/env node
let buffer=Buffer.alloc(0);const fs=require('fs');
fs.writeFileSync('pid',String(process.pid));
function send(packet){const body=Buffer.from(JSON.stringify(packet));const header=Buffer.from('Content-Length: '+body.length+'\r\n\r\n');process.stdout.write(header.subarray(0,5));setTimeout(()=>process.stdout.write(header.subarray(5)),5);setTimeout(()=>process.stdout.write(body),15);}
if(process.env.ONEC_DEBUG_TEST_HANG==='1'){process.on('SIGTERM',()=>{});}
process.stdin.on('data',data=>{buffer=Buffer.concat([buffer,data]);for(;;){const index=buffer.indexOf('\r\n\r\n');if(index<0)return;const size=Number(/Content-Length: (\d+)/.exec(buffer.subarray(0,index).toString())[1]);if(buffer.length<index+4+size)return;const req=JSON.parse(buffer.subarray(index+4,index+4+size).toString());buffer=buffer.subarray(index+4+size);
if(req.command==='corrupt'){process.stdout.write('Content-Length: bad\r\n\r\n');continue;}
if(req.command==='oversize'){process.stdout.write('Content-Length: 67108865\r\n\r\n');continue;}
if(req.command==='zero'){process.stdout.write('Content-Length: 0\r\n\r\n');continue;}
if(req.command==='long-header'){process.stdout.write('x'.repeat(1025));continue;}
if(req.command==='natural-exit'){process.exit(0);}
if(req.command==='terminated'){send({type:'event',seq:7,event:'terminated'});setTimeout(()=>process.exit(0),50);continue;}
if(req.command==='hold-group'){const child=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',cwd:require('path').parse(process.cwd()).root,detached:process.platform==='win32',windowsHide:true,env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}});child.unref();send({type:'response',seq:req.seq,request_seq:req.seq,command:req.command,success:true,body:{pid:child.pid}});setTimeout(()=>process.exit(0),50);continue;}
if(req.command==='disconnect'&&process.env.ONEC_DEBUG_TEST_HANG)continue;
send({type:'response',seq:req.seq,request_seq:req.seq,command:req.command,success:true,body:req.arguments});if(req.command==='disconnect')setTimeout(()=>process.exit(0),35);}});
`;
interface Packet {type:string;command?:string;event?:string;request_seq?:number;success?:boolean;body?:unknown}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

suite('Процесс DAP отладчика: реальный локальный транспорт', function () {
  this.timeout(15000);
  let root:string;
  let registry:DebugSessionRegistry;
  let executable:string;
  let configuration:AdapterConfiguration;
  setup(() => {
    root=fs.mkdtempSync(path.join(os.tmpdir(),'onec-dap-process-'));
    executable=path.join(root,process.platform==='win32'?'adapter.js':'adapter');fs.writeFileSync(executable,runner,{mode:0o700});
    const db=path.join(root,'base');fs.mkdirSync(db);
    registry=new DebugSessionRegistry(path.join(root,'leases'));
    configuration={request:'launch',connectionString:`/F${db}`,rootProject:root,extensions:[],platformPath:root,platformVersion:'8.3.27.2342',debugServerHost:'127.0.0.1',autoAttachTypes:['ManagedClient','Server']};
  });
  teardown(async()=>{ await registry.closeAll();fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:50}); });
  function spawnFor(exec: string): AdapterSpawn {
    if (process.platform === 'win32') {
      // На Windows скрипт-бегунок запускается встроенным Node хоста Electron.
      return (_executable, cwd, env) => spawn(process.execPath, [exec], {
        cwd, env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true,
      });
    }
    return (file, cwd, env) => spawnAdapterProcess(file, cwd, env);
  }
  async function create(id:string,filter?:(message:unknown)=>boolean,proxy: boolean | DebugBreakpointFactory=false,exec=executable,useDefaultSpawn=false){
    const lease=await registry.acquire(id,{kind:'file',path:configuration.connectionString.slice(2)},new AbortController().signal);
    let ended=false;
    const adapter=new DebugAdapterProcess(exec,configuration,lease,()=>{ended=true;},typeof proxy==='function'?proxy:proxy ? () => ({request:msg=>msg,response:msg=>msg,dispose:()=>undefined}) : undefined,filter,useDefaultSpawn?undefined:spawnFor(exec));
    lease.registerStop(()=>adapter.shutdown());
    const packets:Packet[]=[];
    adapter.onDidSendMessage(packet=>packets.push(packet as Packet));
    async function wait(predicate:(packet:Packet)=>boolean) {
      for(let attempt=0;attempt<100;attempt++) {const result=packets.find(predicate);if(result){return result;}await new Promise(resolve=>setTimeout(resolve,20));}
      throw new Error('Нет DAP-ответа');
    }
    function request(seq:number,command:string,args:unknown={}) {adapter.handleMessage({type:'request',seq,command,arguments:args});}
    return {adapter,lease,packets,wait,request,ended:()=>ended};
  }
  test('профиль launch пересобирается, частичные пакеты, фильтр, удаление служебного поля и disconnect',async()=>{
    const proc=await create('a',message=>{const packet=message as {command:string};if(packet.command==='throws'){throw new Error('private');}return packet.command!=='deny';},true);
    proc.request(1,'attach');assert.equal((await proc.wait(p=>p.request_seq===1)).success,false);
    proc.request(2,'launch',{password:'private'});const reply=await proc.wait(p=>p.request_seq===2);assert.deepStrictEqual(reply.body,configuration);assert.equal(proc.lease.state,'running');
    proc.request(3,'launch');assert.equal((await proc.wait(p=>p.request_seq===3)).success,false);
    proc.request(4,'deny');assert.equal((await proc.wait(p=>p.request_seq===4)).success,false);
    proc.request(5,'throws');assert.equal((await proc.wait(p=>p.request_seq===5)).success,false);
    proc.request(6,'next',{threadId:1,__onecdevStopId:'marker'});assert.deepStrictEqual((await proc.wait(p=>p.request_seq===6)).body,{threadId:1});
    proc.request(7,'disconnect');await proc.wait(p=>p.request_seq===7);await proc.adapter.shutdown();assert.equal(proc.ended(),true);assert.equal(proc.lease.state,'closed');
    proc.request(8,'threads');proc.adapter.dispose();
  });
  test('некорректный заголовок прекращает адаптер и освобождает аренду',async()=>{
    const proc=await create('bad');proc.request(1,'corrupt');await proc.wait(p=>p.event==='terminated');await proc.adapter.shutdown();assert.equal(proc.lease.state,'closed');
  });
  test('несуществующий apphost завершает аренду',async()=>{
    const proc=await create('absent',undefined,false,path.join(root,'missing'),true);await proc.wait(p=>p.event==='terminated');await proc.adapter.shutdown();assert.equal(proc.lease.state,'closed');
  });
  test('spawnAdapterProcess запускает процесс и terminateAdapterProcess его завершает',async()=>{
    const child=spawnAdapterProcess(process.execPath,root,{...process.env,ELECTRON_RUN_AS_NODE:'1'});
    try {
      assert.ok(Number.isInteger(child.pid)&&Number(child.pid)>0);
      const exited=new Promise<void>(resolve=>child.once('exit',()=>resolve()));
      terminateAdapterProcess(child);
      await exited;
    } finally {
      if(child.exitCode===null&&child.signalCode===null){
        try{child.kill('SIGKILL');}catch{/* процесс уже завершился */}
      }
    }
  });
  test('ошибка живого процесса не подтверждает прекращение адаптера', async () => {
    let adapterExited=false;
    const proc=await create('runtime-error',undefined,()=>({
      request:message=>message,
      response:message=>message,
      dispose:verified=>{adapterExited=verified===true;},
    }));
    proc.request(1,'launch');
    await proc.wait(packet=>packet.request_seq===1);
    // Внешний транспорт может сообщить ошибку даже после успешного spawn.
    // Эмулируем её без завершения настоящего дочернего процесса.
    const child=(proc.adapter as unknown as {child:ChildProcess}).child;
    child.emit('error',new Error('Транспортная ошибка'));
    await Promise.resolve();
    assert.equal(adapterExited,false);
    assert.notEqual(proc.lease.state,'closed');
    await proc.adapter.shutdown();
    assert.equal(adapterExited,true);
  });
  for (const command of ['oversize','zero','long-header']) {
    test(`невалидный DAP-кадр ${command} прерывает сеанс`,async()=>{
      const proc=await create(command);proc.request(1,command);
      await proc.wait(packet=>packet.event==='terminated');
      await proc.adapter.shutdown();assert.equal(proc.lease.state,'closed');
    });
  }
  for (const command of ['natural-exit','terminated']) {
    test(`прекращение ${command} сообщает завершение ровно один раз`,async()=>{
      const proc=await create(command);proc.request(1,command);
      await proc.wait(packet=>packet.event==='terminated');
      await proc.adapter.shutdown();assert.equal(proc.lease.state,'closed');
      assert.equal(proc.packets.filter(packet=>packet.event==='terminated').length,1);
    });
  }
  test('прокси пересылает собственные запросы и скрывает частные ответы',async()=>{
    let sendPrivate:(message:unknown)=>void=()=>assert.fail('Прокси ещё не создан');
    let disposed=0;
    let receivedPrivate:()=>void=()=>assert.fail();
    const privateReply=new Promise<void>(resolve=>{receivedPrivate=resolve;});
    const proc=await create('proxy',undefined,send=>{
      sendPrivate=send;
      return {
        request:message=>(message as Packet).command==='skip'?undefined:message,
        response:message=>{
          if((message as Packet).command==='private'){receivedPrivate();return undefined;}
          return message;
        },
        dispose:()=>{disposed++;},
      };
    });
    proc.request(1,'skip');
    sendPrivate({type:'request',seq:2,command:'private',arguments:{}});
    await privateReply;
    proc.request(3,'threads');
    await proc.wait(packet=>packet.request_seq===3);
    assert.ok(!proc.packets.some(packet=>packet.request_seq===1||packet.request_seq===2));
    await proc.adapter.shutdown();
    assert.equal(disposed,1);
    sendPrivate({type:'request',seq:4,command:'private'});
  });
  test('ошибка освобождения аренды допускает повтор после выхода процесса',async()=>{
    const lease=await registry.acquire('retry',{kind:'file',path:configuration.connectionString.slice(2)},new AbortController().signal);
    let failClose=true;
    let ended=0;
    // Проверяем ошибку внешней операции освобождения файлового ресурса
    // независимо от прав текущего пользователя на тестовую ФС.
    const adapter=new DebugAdapterProcess(executable,configuration,{
      ...lease,
      get state(){return lease.state;},
      markRunning:()=>lease.markRunning(),
      registerStop:stop=>lease.registerStop(stop),
      close:()=>failClose?Promise.reject(new Error('Ошибка ФС')):lease.close(),
    },()=>{ended++;},undefined,undefined,spawnFor(executable));
    lease.registerStop(()=>adapter.shutdown());
    await assert.rejects(adapter.shutdown(),/Ошибка ФС/);
    assert.equal(ended,0); assert.notEqual(lease.state,'closed');
    failClose=false;
    await adapter.shutdown();
    assert.equal(ended,1); assert.equal(lease.state,'closed');
  });
  test('потомок адаптера: на Windows не удерживает аренду и не завершается, на POSIX удерживает',async()=>{
    const proc=await create('group');
    let pid:number|undefined;
    proc.request(1,'hold-group');
    try {
      const response=await proc.wait(packet=>packet.request_seq===1);
      pid=(response.body as {pid:number}).pid;
      assert.ok(Number.isInteger(pid)&&pid>0);
      await proc.wait(packet=>packet.event==='terminated');
      if(process.platform==='win32'){
        await proc.adapter.shutdown();
        assert.equal(proc.lease.state,'closed');
        assert.equal(processAlive(pid),true,'Чужой дочерний процесс не должен завершаться');
      }else{
        assert.equal(processAlive(pid),true);
        assert.notEqual(proc.lease.state,'closed');
      }
    } finally {
      try {
        if(pid!==undefined){
          try{process.kill(pid,'SIGKILL');}catch{/* уже завершён */}
          for(let attempt=0;attempt<50&&processAlive(pid);attempt++){await new Promise(resolve=>setTimeout(resolve,20));}
        }
      } finally { await proc.adapter.shutdown(); }
    }
    assert.equal(proc.lease.state,'closed');
  });
  test('медленное освобождение аренды ограничивает ожидание остановки',async()=>{
    const lease=await registry.acquire('slow-close',{kind:'file',path:configuration.connectionString.slice(2)},new AbortController().signal);
    let unblock:()=>void=()=>assert.fail();
    const paused=new Promise<void>(resolve=>{unblock=resolve;});
    const adapter=new DebugAdapterProcess(executable,configuration,{
      ...lease,get state(){return lease.state;},markRunning:()=>lease.markRunning(),
      registerStop:stop=>lease.registerStop(stop),close:async()=>{await paused;await lease.close();},
    },()=>undefined,undefined,undefined,spawnFor(executable));
    lease.registerStop(()=>adapter.shutdown());
    try {await assert.rejects(adapter.shutdown(),/Клиент 1С ещё открыт/);assert.notEqual(lease.state,'closed');}
    finally {unblock();await adapter.shutdown();}
    assert.equal(lease.state,'closed');
  });
  test('игнорирование disconnect ограничено сроком: на POSIX аренда остаётся до выхода, на Windows принудительное завершение освобождает её',async()=>{
    const previous=process.env.ONEC_DEBUG_TEST_HANG;process.env.ONEC_DEBUG_TEST_HANG='1';
    let proc:Awaited<ReturnType<typeof create>>|undefined;
    let disposed:boolean|undefined;
    try {
      proc=await create('hang',undefined,()=>({request:message=>message,response:message=>message,dispose:verified=>{disposed=verified;}}));
      proc.request(1,'launch');await proc.wait(p=>p.request_seq===1);
      if(process.platform==='win32'){
        await proc.adapter.shutdown();
        assert.equal(proc.lease.state,'closed');
        assert.equal(disposed,true);
      }else{
        await assert.rejects(proc.adapter.shutdown(),/не завершился/);
        assert.notEqual(proc.lease.state,'closed');
        assert.equal(disposed,undefined);
      }
    } finally {if(previous===undefined){delete process.env.ONEC_DEBUG_TEST_HANG;}else {process.env.ONEC_DEBUG_TEST_HANG=previous;}if(proc){const pidFile=path.join(proc.lease.cwd,'pid');if(fs.existsSync(pidFile)){try{process.kill(Number(fs.readFileSync(pidFile,'utf8')),'SIGKILL');}catch{/* уже завершён */}}await proc.adapter.shutdown();}}
    assert.equal(disposed,true);
  });
  test('если disconnect игнорируется, terminateAdapterProcess освобождает аренду',async()=>{
    const previous=process.env.ONEC_DEBUG_TEST_HANG;
    process.env.ONEC_DEBUG_TEST_HANG='2';
    try {
      const proc=await create('sigterm');
      proc.request(1,'launch');
      await proc.wait(packet=>packet.request_seq===1);
      await proc.adapter.shutdown();
      assert.equal(proc.lease.state,'closed');
    } finally {if(previous===undefined){delete process.env.ONEC_DEBUG_TEST_HANG;}else{process.env.ONEC_DEBUG_TEST_HANG=previous;}}
  });
});

suite('Стенд oneC: предикат процессов по ownerPID', () => {
  const base = 'C:\\Temp\\stand-1';
  test('сопоставляет ownerPID только целиком и не путает 1232 с 12320', () => {
    assert.equal(isWindowsStandCommandLine('dbgs.exe --ownerPID=1232', base, 1232), true);
    assert.equal(isWindowsStandCommandLine('dbgs.exe --ownerPID=12320', base, 1232), false);
    assert.equal(isWindowsStandCommandLine('dbgs.exe --ownerPID=91232', base, 1232), false);
    assert.equal(isWindowsStandCommandLine('dbgs.exe --ownerPID="1232" --addr=127.0.0.1', base, 1232), true);
    assert.equal(isWindowsStandCommandLine("dbgs.exe --ownerPID='1232'", base, 1232), true);
    assert.equal(isWindowsStandCommandLine('dbgs.exe --ownerPID=1232x', base, 1232), false);
    assert.equal(isWindowsStandCommandLine('dbgs.exe --ownerPID="1232"x', base, 1232), false);
    assert.equal(isWindowsStandCommandLine('\t--ownerPID=1232\t--notify=x', base, 1232), true);
    assert.equal(isWindowsStandCommandLine('dbgs.exe --ownerPID=1232', base), false);
    assert.equal(isWindowsStandCommandLine('1cv8.exe /F"c:\\temp\\STAND-1\\db"', base, 1232), true);
    assert.equal(isWindowsStandCommandLine('1cv8.exe /Fother', base, 1232), false);
    assert.equal(isWindowsStandCommandLine(undefined, base, 1232), false);
    assert.equal(isWindowsStandCommandLine('', base, 1232), false);
  });
});
