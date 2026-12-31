import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import type * as net from 'net';
import { once } from 'events';
import * as vscode from 'vscode';
import type { DebugStartOptions, DebugProtocolObservation } from '../../ui/debug/DebugSessionController';
import { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';
import { McpMetadataPathService } from '../../ui/mcp/McpMetadataPathService';
import { McpDebugService, isMcpDebugVariablesAccessAllowed } from '../../ui/mcp/McpDebugService';
import { McpDebugError } from '../../ui/mcp/registration/McpDebugTools';
import { ProjectSecretStorage } from '../../infra/environment/ProjectSecretStorage';
import type { DebugAdapterStatus } from '../../ui/debug/DebugAdapterService';
import { DebugSessionState } from '../../infra/debug/DebugSessionState';
import { DebugHandoffRegistry } from '../../infra/debug/DebugHandoffRegistry';
import { resolveDebugSources, type DebugSources } from '../../infra/debug/DebugSources';
import { DebugBreakpoints } from '../../ui/debug/DebugBreakpoints';
import {
  DebugHandoffCoordinator,
  type DebugHandoffOwnerHandlers,
  type ManualDebugSession,
} from '../../ui/debug/DebugHandoffCoordinator';
import type { ChangedConfiguration } from '../../infra/fs/ConfigurationChangeDetector';
import { UiInteractionGuard } from './support/uiInteractionGuard';

interface Status { debugId: string; state: string; revision: number; access: string; origin?: string; threads: {threadId: number; stopId?: string}[]; breakpoints: {requestedLine: number}[] }
interface ManualFixture {
  manual: ManualDebugSession;
  points: DebugBreakpoints;
  sent: { seq: number; arguments: { breakpoints: { line: number }[] } }[];
  control: { failResponse: boolean };
}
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
  let adapterStatus: DebugAdapterStatus;
  let accessAllowed: boolean;
  let logs: string[];
  let storage: ProjectSecretStorage;
  let guard: UiInteractionGuard;
  let startBehavior: 'ok' | 'fail' | 'throw' | 'pending' | 'unbound';
  let startFailure: Error | undefined;
  let completeStart: (session: vscode.DebugSession | undefined) => void;
  let failStop: boolean;
  let sentPoints: unknown[];
  let responseRace: boolean;
  let calls: string[];
  let dapCalls: { command: string; args?: Record<string, unknown> }[];
  let seq: number;
  let proxy: ReturnType<NonNullable<DebugStartOptions['breakpoints']>> | undefined;
  let manuals: Map<string, ManualDebugSession>;
  let coordinator: DebugHandoffCoordinator;
  let registry: DebugHandoffRegistry;
  let ownerHandlers: DebugHandoffOwnerHandlers | undefined;
  let sources: DebugSources;
  let manualSeq: number;
  let manualCleanups: (() => void)[];
  let handoffCodeIndex: number;

  function event(name: string, body: unknown = {}): void {
    events.fire({ session: current, direction: 'response', message: { type: 'event', event: name, body } });
  }
  function makeSession(id: string): vscode.DebugSession {
    return { id, customRequest: async (command: string, args?: Record<string, unknown>) => {
      await Promise.resolve();
      calls.push(command);
      dapCalls.push({ command, args });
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

  function makeManualSession(id: string): vscode.DebugSession {
    return { id, customRequest: async (command: string, args?: Record<string, unknown>) => {
      await Promise.resolve();
      dapCalls.push({ command, args });
      if (command === 'threads') { return { threads: [{ id: 1, name: 'Поток' }] }; }
      if (command === 'stackTrace') { return { stackFrames: [{ id: 10, name: 'Метод', line: 5, column: 1, source: { path: file } }] }; }
      if (command === 'scopes') { return { scopes: [{ name: 'Локальные', expensive: false, variablesReference: 3 }] }; }
      if (command === 'variables') { return { variables: [{ name: 'Result', value: '42', type: 'Число', variablesReference: 4 }, { name: 'Пароль', value: 'hidden', variablesReference: 5 }] }; }
      const requestSeq = ++manualSeq;
      const manual = manuals.get(id);
      const session = manual?.session ?? ({ id } as vscode.DebugSession);
      const request = { type: 'request', command, seq: requestSeq, arguments: args };
      manual?.state.observe('request', request);
      events.fire({ session, direction: 'request', message: request });
      const response = { type: 'response', request_seq: requestSeq, success: true, command };
      manual?.state.observe('response', response);
      events.fire({ session, direction: 'response', message: response });
      return {};
    } } as unknown as vscode.DebugSession;
  }

  function createManual(id = 'manual-1', stopped = false): ManualFixture {
    const sent: ManualFixture['sent'] = [];
    const control = { failResponse: false };
    const state = new DebugSessionState(id);
    const points = new DebugBreakpoints(() => state.touch());
    const session = makeManualSession(id);
    const manual: ManualDebugSession = { session, sources, state, breakpoints: points };
    manuals.set(id, manual);
    const proxy = points.bind(id, raw => {
      const packet = raw as { seq: number; arguments: { breakpoints: { line: number }[] } };
      sent.push(packet);
      queueMicrotask(() => {
        proxy.response({
          type: 'response', command: 'setBreakpoints', request_seq: packet.seq, success: !control.failResponse,
          body: { breakpoints: packet.arguments.breakpoints.map((point, index) => ({ id: index + 60, verified: true, line: point.line })) },
        });
      });
    });
    proxy.response({ type: 'event', event: 'initialized' });
    manualCleanups.push(() => { points.dispose(); });
    if (stopped) {
      state.markRunning();
      state.observe('response', { type: 'event', event: 'stopped', body: { threadId: 1, reason: 'breakpoint' } });
    }
    return { manual, points, sent, control };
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
    sources = await resolveDebugSources(tree.getEntries(), undefined, cf);
    events = new vscode.EventEmitter<DebugProtocolObservation>();
    terminated = new vscode.EventEmitter<vscode.DebugSession>(); trusted=true; releaseFailure=false;
    starts = stops = seq = manualSeq = handoffCodeIndex = 0; changed = sourceChanged = failStop = responseRace = false; calls = []; dapCalls = []; sentPoints = []; proxy = undefined;
    accessAllowed = false; logs = [];
    adapterStatus = { available: true, custom: false, managed: true, installedVersion: '0.4.1', offlineImportRequired: false };
    startBehavior = 'ok'; startFailure = undefined;
    manuals = new Map(); manualCleanups = []; ownerHandlers = undefined;
    registry = new DebugHandoffRegistry({ maxPending: 1, generateCode: () => `CODE${String(++handoffCodeIndex).padStart(4, '0')}` });
    coordinator = new DebugHandoffCoordinator(
      id => manuals.get(id),
      active => active ? manuals.get(active.id) : [...manuals.values()][0],
      registry,
    );
    const handoff = {
      register: (handlers: DebugHandoffOwnerHandlers) => {
        ownerHandlers = handlers;
        return coordinator.register(handlers);
      },
    };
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
          sentPoints.push(raw);
          const packet = raw as {seq: number};
          queueMicrotask(() => proxy?.response({type:'response',command:'setBreakpoints',request_seq:packet.seq,success:!releaseFailure,body:{breakpoints:[]}}));
        });
        if (startBehavior === 'throw') { return Promise.reject(startFailure ?? new Error('Ошибка процесса')); }
        if (startBehavior === 'fail') { return Promise.resolve(undefined); }
        if (startBehavior === 'pending') { return new Promise(resolve => { completeStart = resolve; }); }
        return Promise.resolve(current);
      },
      stop: () => { stops++; if (failStop) { return Promise.reject(new Error('Ошибка остановки')); } event('terminated'); proxy?.dispose(); return Promise.resolve(); },
      hasSourceChanged: () => sourceChanged,
      getManualSession: id => manuals.get(id),
      handoff,
    }, { treeProvider: tree, workspaceFolder: {uri:vscode.Uri.file(root),name:'test',index:0}, getChangedConfigurations: () => changed ? [{} as ChangedConfiguration] : [], projectSecretStorage: storage, outputChannel: { appendLine: (line: string) => { logs.push(line); } } as unknown as vscode.OutputChannel },
    new McpMetadataPathService(tree), { adapter: () => adapterStatus, isVariableAccessAllowed: () => accessAllowed, isTrusted: () => trusted, onTerminate: terminated.event });
    guard = new UiInteractionGuard();
  });
  teardown(async () => {
    try {
      await service.dispose();
      guard.assertNoUi();
    } finally {
      guard.dispose();
      coordinator.dispose();
      for (const cleanup of manualCleanups) { cleanup(); }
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
  async function requestHandoffCode(): Promise<{code:string;expiresInSeconds:number}> {
    const capabilities = await service.capabilities({configuration,requestHandoff:true}) as {handoffRequest?:{code:string;expiresInSeconds:number}};
    assert.ok(capabilities.handoffRequest);
    return capabilities.handoffRequest;
  }

  test('возможности, отказы контекста и ограничения запуска', async () => {
    assert.deepStrictEqual((await service.capabilities({configuration}) as {modes:string[]}).modes,['launch']);
    adapterStatus = { ...adapterStatus, offlineImportRequired: true };
    assert.equal((await service.capabilities({configuration}) as {offlineImportRequired:boolean}).offlineImportRequired,true);
    adapterStatus = { ...adapterStatus, offlineImportRequired: false };
    const available = await service.capabilities({configuration}) as {modes:string[];adapterAvailable:boolean;offlineImportRequired:boolean};
    assert.deepStrictEqual(available.modes,['launch']);
    assert.equal(available.adapterAvailable,true);
    assert.equal(available.offlineImportRequired,false);
    adapterStatus = { ...adapterStatus, available: false };
    assert.deepStrictEqual((await service.capabilities({configuration}) as {modes:string[]}).modes,[]);
    await assert.rejects(service.start(initial), errorCode('UNSUPPORTED'));
    adapterStatus = { available: true, custom: false, managed: true, installedVersion: '0.4.1', offlineImportRequired: false };
    await assert.rejects(service.start({...initial,requestId:'attach',mode:'attach'}),errorCode('UNSUPPORTED'));
    await assert.rejects(service.start({...initial,requestId:'target',targetId:'x'}),errorCode('UNSUPPORTED'));
    await assert.rejects(service.capabilities({configuration:'missing'}),errorCode('AMBIGUOUS_TARGET'));
    changed = true; await assert.rejects(service.capabilities({configuration}),errorCode('SOURCE_CHANGED')); changed=false;
    const cfe=path.join(root,'cfe'); fs.cpSync(path.resolve(__dirname,'../../../example/2.20/src/cfe/EVOLC'),cfe,{recursive:true});
    tree.updateEntries([{rootPath:cf,kind:'cf'},{rootPath:cfe,kind:'cfe'}]);
    const extensionName=new McpMetadataPathService(tree).getWorkspaceOverview().extensions[0].configuration;
    await assert.rejects(service.capabilities({configuration:extensionName}),errorCode('AMBIGUOUS_TARGET'));
    fs.rmSync(path.join(root,'env.json')); await assert.rejects(service.capabilities({configuration}),errorCode('AMBIGUOUS_TARGET'));
  });

  test('серверная ИБ: проверка сервера отладки перед MCP-запуском и код недоступности', async () => {
    const requests: { method?: string; url?: string }[] = [];
    const sockets = new Set<net.Socket>();
    const server = http.createServer((request, response) => {
      requests.push({ method: request.method, url: request.url });
      response.statusCode = 200;
      response.end('<xml/>');
    });
    server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const port = address.port;
    let closed = false;
    const closeServer = async (): Promise<void> => {
      if (closed) { return; }
      closed = true;
      for (const socket of sockets) { socket.destroy(); }
      server.close();
      await once(server, 'close');
    };
    const envPath = path.join(root, 'env.json');
    const envData = JSON.parse(fs.readFileSync(envPath, 'utf8')) as { default: Record<string, string> };
    envData.default['--ibconnection'] = '/S127.0.0.1\\base';
    envData.default['--debugServerHost'] = '127.0.0.1';
    envData.default['--debugServerPort'] = String(port);
    fs.writeFileSync(envPath, JSON.stringify(envData));
    try {
      const started = await start('server-start');
      assert.equal(started.state, 'running');
      assert.deepStrictEqual(requests, [{ method: 'POST', url: '/e1crdbg/rdbgTest?cmd=test' }]);
      await service.stop({ debugId: started.debugId, requestId: 'server-stop' });
      await new Promise(resolve => setImmediate(resolve));
      await closeServer();
      envData.default['--debugServerPort'] = String(port);
      fs.writeFileSync(envPath, JSON.stringify(envData));
      await assert.rejects(service.start({ ...initial, requestId: 'server-unavailable' }), (error: unknown) => error instanceof McpDebugError
        && error.code === 'DEBUG_SERVER_UNAVAILABLE'
        && error.retryable
        && error.message.includes(`127.0.0.1:${String(port)}`)
        && error.message.includes('-debug -http'));
      assert.equal(starts, 1);
    } finally { await closeServer(); }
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
    const quietRevision = status(id).revision;
    events.fire({ session: current, direction: 'request', message: { type: 'request', command: 'threads' } });
    assert.equal(status(id).revision, quietRevision);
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
    await service.continue({debugId:id,requestId:'all',threadId:1,stopId:again,scope:'all'});
    sourceChanged=true; await assert.rejects(service.threads({debugId:id}),errorCode('SOURCE_CHANGED')); sourceChanged=false;
    stopAt(id); assert.equal(options.onRequest?.({type:'request',command:'next',seq:99,arguments:{threadId:1}}),true);
    await service.stop({debugId:id,requestId:'stop'}); await new Promise(resolve=>setImmediate(resolve));
    assert.equal(status(id).state,'terminated'); assert.equal((await service.stop({debugId:id,requestId:'again'}) as Status).state,'terminated');
    await assert.rejects(service.threads({debugId:id}),errorCode('ADAPTER_EXITED'));
  });

  test('continue scope thread: singleThread, сохранение второго потока и повтор requestId', async () => {
    const s = await start('continue-scopes'); const id = s.debugId;
    event('thread', { reason: 'started', threadId: 2 });
    event('stopped', { threadId: 1, reason: 'breakpoint', allThreadsStopped: true });
    const stopped = status(id);
    const first = stopped.threads.find(t => t.threadId === 1)?.stopId;
    const second = stopped.threads.find(t => t.threadId === 2)?.stopId;
    assert.ok(first && second && first !== second);
    const frames = await stack(id, first);
    const frameRef = frames.frames[0].frameRef;
    const scopes = await service.scopes({ debugId: id, stopId: first, frameRef }) as { scopes: { variablesRef: string }[] };
    assert.ok(scopes.scopes[0].variablesRef);

    dapCalls.length = 0;
    const continued = await service.continue({ debugId: id, requestId: 'continue-thread', threadId: 1, stopId: first, scope: 'thread' }) as Status;
    assert.equal(continued.state, 'stopped');
    assert.deepStrictEqual(dapCalls, [{ command: 'continue', args: { threadId: 1, singleThread: true, __onecdevStopId: first } }]);
    assert.equal(status(id).threads.find(t => t.threadId === 1)?.stopId, undefined);
    assert.equal(status(id).threads.find(t => t.threadId === 2)?.stopId, second);
    await assert.rejects(service.stack({ debugId: id, threadId: 1, stopId: first }), errorCode('NOT_STOPPED'));
    await assert.rejects(service.scopes({ debugId: id, stopId: first, frameRef }), errorCode('STALE_STOP'));
    await assert.rejects(service.continue({ debugId: id, requestId: 'continue-thread-wrong', threadId: 2, stopId: 'wrong', scope: 'thread' }), errorCode('STALE_STOP'));
    await assert.rejects(service.continue({ debugId: id, requestId: 'continue-thread-again', threadId: 1, stopId: first, scope: 'thread' }), errorCode('NOT_STOPPED'));

    const secondFrames = await service.stack({ debugId: id, threadId: 2, stopId: second }) as { frames: Frame[] };
    const secondFrameRef = secondFrames.frames[0].frameRef;
    dapCalls.length = 0;
    const allArgs = { debugId: id, requestId: 'continue-all', threadId: 2, stopId: second, scope: 'all' as const };
    const all = await service.continue(allArgs) as Status;
    const repeated = await service.continue(allArgs) as Status;
    assert.equal(all.state, 'running');
    assert.equal(repeated.revision, all.revision);
    assert.deepStrictEqual(dapCalls, [{ command: 'continue', args: { threadId: 2, singleThread: false, __onecdevStopId: second } }]);
    assert.equal(status(id).threads.some(t => t.stopId !== undefined), false);
    await assert.rejects(service.scopes({ debugId: id, stopId: second, frameRef: secondFrameRef }), errorCode('STALE_STOP'));
  });

  test('явный отказ attach: capabilities, start и targets/select_target без DAP', async () => {
    const capabilities = await service.capabilities({ configuration }) as { modes: string[]; attach: boolean };
    assert.strictEqual(capabilities.attach, false);
    assert.deepStrictEqual(capabilities.modes, ['launch']);
    await assert.rejects(service.start({ ...initial, requestId: 'attach-mode', mode: 'attach' }), errorCode('UNSUPPORTED'));
    await assert.rejects(service.start({ ...initial, requestId: 'attach-target', targetId: 'target-1' }), errorCode('UNSUPPORTED'));
    assert.equal(starts, 0);
    assert.throws(() => service.targets({ debugId: 'foreign' }), errorCode('NOT_FOUND'));
    assert.throws(() => service.select_target({ debugId: 'foreign', requestId: 'select-foreign', targetRef: 'x' }), errorCode('NOT_FOUND'));
    const started = await start('attach-session');
    await ownerHandlers?.onRevoke('missing-session');
    await ownerHandlers?.onRevoke(current.id);
    assert.equal(status(started.debugId).state, 'running');
    dapCalls.length = 0;
    assert.throws(() => service.targets({ debugId: started.debugId }), errorCode('UNSUPPORTED'));
    assert.throws(() => service.select_target({ debugId: started.debugId, requestId: 'select-known', targetRef: 'x' }), errorCode('UNSUPPORTED'));
    assert.deepStrictEqual(dapCalls, []);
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

  test('закрытие MCP с активным собственным сеансом не останавливает его и восстанавливает точки', async () => {
    const group = {configuration, path: canonical, lines: [5]};
    const started = await service.start({...initial, requestId: 'own-close-points', breakpoints: [group]}) as Status;
    await new Promise(resolve => setImmediate(resolve));
    proxy?.response({type: 'event', event: 'initialized'});
    await new Promise(resolve => setImmediate(resolve));
    stopAt(started.debugId);
    logs.length = 0;
    sentPoints.length = 0;
    await service.dispose();
    assert.equal(stops, 0);
    const restored = sentPoints.at(-1) as {command?: string; arguments?: {breakpoints?: {line: number}[]}};
    assert.strictEqual(restored.command, 'setBreakpoints');
    assert.deepStrictEqual(restored.arguments?.breakpoints, []);
    assert.ok(logs.some(line => line.includes('отладка остаётся под управлением VS Code')));
    assert.ok(logs.every(line => !line.includes('control-secret')));
  });

  test('конфликт аренды: занятая база завершает MCP-запуск и не останавливает чужой сеанс', async () => {
    const foreign = createManual('manual-busy', true);
    const before = foreign.manual.state.snapshot();
    startFailure = new Error('База уже используется другим сеансом отладки');
    startBehavior = 'throw';
    const started = await start('busy-start');
    assert.equal(started.state, 'failed');
    assert.equal(starts, 1);
    assert.equal(stops, 0);
    assert.deepStrictEqual(foreign.manual.state.snapshot(), before);
    assert.ok(manuals.get('manual-busy'));
    startBehavior = 'ok';
    startFailure = undefined;
    const next = await start('after-busy');
    assert.equal(next.state, 'running');
    await service.stop({debugId: next.debugId, requestId: 'stop-after-busy'});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(status(next.debugId).state, 'terminated');
    assert.equal(stops, 1);
    assert.deepStrictEqual(foreign.manual.state.snapshot(), before);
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

  test('capabilities requestHandoff: заявка, замена владельцем, лимит, отказы до заявки и закрытое подключение', async () => {
    const base = await service.capabilities({configuration}) as {attach:boolean;handoff:boolean;handoffRequest?:unknown};
    assert.strictEqual(base.attach,false);
    assert.strictEqual(base.handoff,true);
    assert.equal('handoffRequest' in base,false);
    assert.deepStrictEqual(coordinator.listPending(),[]);
    const first = await service.capabilities({configuration,requestHandoff:true}) as {handoffRequest:{code:string;expiresInSeconds:number};debugId?:string};
    assert.deepStrictEqual(first.handoffRequest,{code:'CODE0001',expiresInSeconds:300});
    assert.equal(first.debugId,undefined);
    assert.equal(JSON.stringify(first).includes('CODE0001'),true);
    assert.equal(coordinator.listPending().length,1);
    const second = await service.capabilities({configuration,requestHandoff:true}) as {handoffRequest:{code:string}};
    assert.equal(second.handoffRequest.code,'CODE0002');
    assert.deepStrictEqual(coordinator.listPending().map(item=>item.code),['CODE0002']);
    const fixture = createManual('manual-capabilities',true);
    await coordinator.grant(fixture.manual.session,'CODE0002');
    await coordinator.revoke(fixture.manual.session.id);
    const other = coordinator.register({onGrant:()=>undefined,onRevoke:()=>undefined});
    const otherRequest = other.request();
    assert.equal(coordinator.listPending().length,1);
    await assert.rejects(service.capabilities({configuration,requestHandoff:true}),errorCode('TARGET_BUSY'));
    assert.deepStrictEqual(coordinator.listPending().map(item=>item.code),[otherRequest.code]);
    trusted=false;
    await assert.rejects(service.capabilities({configuration,requestHandoff:true}),errorCode('UNTRUSTED_WORKSPACE'));
    trusted=true;
    await assert.rejects(service.capabilities({configuration:'missing',requestHandoff:true}),errorCode('AMBIGUOUS_TARGET'));
    changed=true;
    await assert.rejects(service.capabilities({configuration,requestHandoff:true}),errorCode('SOURCE_CHANGED'));
    changed=false;
    assert.deepStrictEqual(coordinator.listPending().map(item=>item.code),[otherRequest.code]);
    other.dispose();
    assert.deepStrictEqual(coordinator.listPending(),[]);
    coordinator.dispose();
    await assert.rejects(service.capabilities({configuration,requestHandoff:true}),errorCode('TARGET_BUSY'));
    await service.dispose();
    await assert.rejects(service.capabilities({configuration,requestHandoff:true}),errorCode('NOT_FOUND'));
    assert.deepStrictEqual(coordinator.listPending(),[]);
  });

  test('handoff: origin, состояние остановки, точки и наблюдение протокола без дублирования', async () => {
    assert.throws(()=>ownerHandlers?.onGrant({id:'missing-manual'} as vscode.DebugSession),errorCode('NOT_FOUND'));
    const fixture = createManual('manual-1',true);
    await coordinator.grant(fixture.manual.session,(await requestHandoffCode()).code);
    const granted = status('manual-1');
    assert.equal(granted.origin,'handoff');
    assert.equal(granted.debugId,'manual-1');
    assert.equal(granted.state,'stopped');
    assert.equal(granted.access,'denied');
    const originalStopId = fixture.manual.state.snapshot().threads.find(thread=>thread.threadId===1)?.stopId;
    assert.ok(originalStopId);
    assert.equal(granted.threads.find(thread=>thread.threadId===1)?.stopId,originalStopId);
    assert.equal(starts,0);
    assert.equal(stops,0);
    const frames = await stack('manual-1',originalStopId);
    assert.equal(frames.frames[0]?.path,canonical);
    const scopes = await service.scopes({debugId:'manual-1',stopId:originalStopId,frameRef:frames.frames[0].frameRef}) as {scopes:{variablesRef:string}[]};
    assert.ok(scopes.scopes[0]?.variablesRef);
    await assert.rejects(service.variables({debugId:'manual-1',stopId:originalStopId,variablesRef:scopes.scopes[0].variablesRef}),errorCode('ACCESS_DENIED'));
    events.fire({session:fixture.manual.session,direction:'request',message:{type:'request',command:'next',seq:500,arguments:{threadId:1}}});
    assert.equal(status('manual-1').state,'running');
    assert.equal(status('manual-1').threads.find(thread=>thread.threadId===1)?.stopId,undefined);
    events.fire({session:fixture.manual.session,direction:'response',message:{type:'event',event:'stopped',body:{threadId:1,reason:'step'}}});
    const newStopId = status('manual-1').threads.find(thread=>thread.threadId===1)?.stopId;
    assert.ok(newStopId && newStopId!==originalStopId);
    events.fire({session:{id:'foreign'} as vscode.DebugSession,direction:'response',message:{type:'event',event:'stopped',body:{}}});
    const revision = status('manual-1').revision;
    fixture.sent.length=0;
    const changed = await service.set_breakpoints({debugId:'manual-1',requestId:'hand-bp',configuration,path:canonical,lines:[5]}) as Status;
    assert.ok(changed.revision>revision);
    assert.deepStrictEqual(changed.breakpoints.map(point=>point.requestedLine),[5]);
    assert.deepStrictEqual(fixture.sent.at(-1)?.arguments.breakpoints.map(point=>point.line),[5]);
    assert.deepStrictEqual(fixture.points.snapshot('manual-1').map(point=>point.requestedLine),[5]);
    await ownerHandlers?.onRevoke('missing-session');
  });

  test('handoff фиксирует access в момент передачи и не меняет его при смене настроек', async () => {
    accessAllowed=true; trusted=true;
    const granted = createManual('manual-granted',true);
    await coordinator.grant(granted.manual.session,(await requestHandoffCode()).code);
    assert.equal(status('manual-granted').access,'granted');
    const stopId = status('manual-granted').threads.find(thread=>thread.threadId===1)?.stopId;
    assert.ok(stopId);
    const frames = await stack('manual-granted',stopId);
    const scopes = await service.scopes({debugId:'manual-granted',stopId,frameRef:frames.frames[0].frameRef}) as {scopes:{variablesRef:string}[]};
    const variables = await service.variables({debugId:'manual-granted',stopId,variablesRef:scopes.scopes[0].variablesRef}) as {variables:{name:string;masked:boolean;value?:string}[]};
    assert.equal(variables.variables[0].value,'42');
    assert.equal(variables.variables[1].masked,true);
    accessAllowed=false; trusted=true;
    assert.equal(status('manual-granted').access,'granted');
    await coordinator.revoke('manual-granted');
    accessAllowed=true; trusted=true;
    const untrustedCode = await requestHandoffCode();
    const untrusted = createManual('manual-untrusted',true);
    trusted=false;
    await coordinator.grant(untrusted.manual.session,untrustedCode.code);
    trusted=true;
    assert.equal(status('manual-untrusted').access,'denied');
    assert.equal(status('manual-untrusted').state,'stopped');
    await coordinator.revoke('manual-untrusted');
    accessAllowed=false; trusted=true;
    const disabled = createManual('manual-disabled',true);
    await coordinator.grant(disabled.manual.session,(await requestHandoffCode()).code);
    assert.equal(status('manual-disabled').access,'denied');
    accessAllowed=true;
  });

  test('stop переданного сеанса: terminated/denied, восстановление точек, без controller.stop и безопасная ошибка', async () => {
    const fixture = createManual('manual-stop',true);
    await coordinator.grant(fixture.manual.session,(await requestHandoffCode()).code);
    await service.set_breakpoints({debugId:'manual-stop',requestId:'stop-bp',configuration,path:canonical,lines:[5]});
    await new Promise(resolve=>setImmediate(resolve));
    fixture.sent.length=0;
    const stopped = await service.stop({debugId:'manual-stop',requestId:'stop-handoff'}) as Status;
    assert.equal(stopped.state,'terminated');
    assert.equal(stopped.access,'denied');
    assert.equal(stopped.origin,'handoff');
    assert.deepStrictEqual(stopped.breakpoints,[]);
    assert.equal(stops,0);
    assert.equal(starts,0);
    assert.equal(registry.grantForSession('manual-stop'),undefined);
    assert.equal(fixture.manual.state.snapshot().state,'stopped');
    assert.deepStrictEqual(fixture.sent.at(-1)?.arguments.breakpoints,[]);
    await assert.rejects(service.threads({debugId:'manual-stop'}),errorCode('ADAPTER_EXITED'));
    const sentCount = fixture.sent.length;
    const again = await service.stop({debugId:'manual-stop',requestId:'stop-handoff-again'}) as Status;
    assert.equal(again.state,'terminated');
    assert.equal(again.access,'denied');
    assert.equal(stops,0);
    assert.equal(fixture.sent.length,sentCount);
    assert.deepStrictEqual(await service.stop({debugId:'manual-stop',requestId:'stop-handoff'}),stopped);
    const failing = createManual('manual-stop-fail',true);
    await coordinator.grant(failing.manual.session,(await requestHandoffCode()).code);
    await service.set_breakpoints({debugId:'manual-stop-fail',requestId:'fail-bp',configuration,path:canonical,lines:[7]});
    await new Promise(resolve=>setImmediate(resolve));
    failing.control.failResponse=true;
    logs.length=0;
    const failed = await service.stop({debugId:'manual-stop-fail',requestId:'stop-handoff-fail'}) as Status;
    assert.equal(failed.state,'terminated');
    assert.equal(failed.access,'denied');
    assert.equal(stops,0);
    assert.ok(logs.some(line=>line.includes('Не удалось восстановить точки пользователя')));
  });

  test('отзыв, ручной Stop и закрытие подключения освобождают переданный сеанс без остановки', async () => {
    const revoked = createManual('manual-revoke',true);
    await coordinator.grant(revoked.manual.session,(await requestHandoffCode()).code);
    await service.set_breakpoints({debugId:'manual-revoke',requestId:'revoke-bp',configuration,path:canonical,lines:[5]});
    await new Promise(resolve=>setImmediate(resolve));
    revoked.sent.length=0;
    await coordinator.revoke('manual-revoke');
    const afterRevoke = status('manual-revoke');
    assert.equal(afterRevoke.state,'terminated');
    assert.equal(afterRevoke.access,'denied');
    assert.equal(afterRevoke.origin,'handoff');
    assert.equal(stops,0);
    assert.equal(registry.grantForSession('manual-revoke'),undefined);
    assert.equal(revoked.manual.state.snapshot().state,'stopped');
    assert.deepStrictEqual(revoked.sent.at(-1)?.arguments.breakpoints,[]);
    await assert.rejects(service.threads({debugId:'manual-revoke'}),errorCode('ADAPTER_EXITED'));
    const manualStop = createManual('manual-stop-event',true);
    await coordinator.grant(manualStop.manual.session,(await requestHandoffCode()).code);
    terminated.fire(manualStop.manual.session);
    await new Promise(resolve=>setImmediate(resolve));
    const afterManualStop = status('manual-stop-event');
    assert.equal(afterManualStop.state,'terminated');
    assert.equal(afterManualStop.access,'denied');
    assert.equal(stops,0);
    assert.equal(registry.grantForSession('manual-stop-event'),undefined);
    terminated.fire({id:'foreign'} as vscode.DebugSession);
    const closing = createManual('manual-close',true);
    await coordinator.grant(closing.manual.session,(await requestHandoffCode()).code);
    await service.set_breakpoints({debugId:'manual-close',requestId:'close-bp',configuration,path:canonical,lines:[5]});
    await new Promise(resolve=>setImmediate(resolve));
    closing.sent.length=0;
    logs.length=0;
    await service.dispose();
    assert.equal(stops,0);
    assert.equal(registry.grantForSession('manual-close'),undefined);
    assert.equal(closing.manual.state.snapshot().state,'stopped');
    assert.deepStrictEqual(closing.sent.at(-1)?.arguments.breakpoints,[]);
    assert.ok(logs.some(line=>line.includes('остаётся под управлением VS Code')));
    assert.ok(logs.every(line=>!line.includes('control-secret')));
    assert.throws(()=>service.status({debugId:'manual-close'}),errorCode('NOT_FOUND'));
  });

  test('runtime по умолчанию берёт доступность адаптера из adapterStatus контроллера', async () => {
    const trustDescriptor = Object.getOwnPropertyDescriptor(vscode.workspace, 'isTrusted');
    assert.ok(trustDescriptor);
    const services = {
      treeProvider: tree,
      workspaceFolder: { uri: vscode.Uri.file(root), name: 'test', index: 0 },
      getChangedConfigurations: () => [],
      projectSecretStorage: storage,
      outputChannel: { appendLine: () => undefined } as unknown as vscode.OutputChannel,
    };
    const makeController = (adapterStatus?: () => DebugAdapterStatus) => ({
      onDidProtocolMessage: () => ({ dispose: () => undefined }),
      start: () => Promise.resolve(undefined),
      stop: () => Promise.resolve(),
      hasSourceChanged: () => false,
      getManualSession: () => undefined,
      handoff: {
        register: () => ({ request: () => ({ code: 'TEST2345', expiresInSeconds: 300 }), release: () => undefined, dispose: () => undefined }),
      },
      ...(adapterStatus ? { adapterStatus } : {}),
    }) as unknown as ConstructorParameters<typeof McpDebugService>[0];
    const withStatus = new McpDebugService(makeController(() => ({
      available: true, custom: false, managed: true, installedVersion: '0.4.1', offlineImportRequired: false,
    })), services, new McpMetadataPathService(tree));
    const withoutStatus = new McpDebugService(makeController(), services, new McpMetadataPathService(tree));
    try {
      Object.defineProperty(vscode.workspace, 'isTrusted', { configurable: true, value: true });
      const supported = await withStatus.capabilities({ configuration }) as { adapterAvailable: boolean; offlineImportRequired: boolean };
      assert.equal(supported.adapterAvailable, true);
      assert.equal(supported.offlineImportRequired, false);
      const unsupported = await withoutStatus.capabilities({ configuration }) as { adapterAvailable: boolean; modes: string[] };
      assert.equal(unsupported.adapterAvailable, false);
      assert.deepStrictEqual(unsupported.modes, []);
    } finally {
      Object.defineProperty(vscode.workspace, 'isTrusted', trustDescriptor);
      await withStatus.dispose();
      await withoutStatus.dispose();
    }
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
