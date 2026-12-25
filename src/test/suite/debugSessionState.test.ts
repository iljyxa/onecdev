import * as assert from 'assert';
import { DebugSessionState } from '../../infra/debug/DebugSessionState';
const event = (event: string, body: unknown = {}) => ({type:'event',event,body});
const request = (command:string, seq:number, args:unknown) => ({type:'request',command,seq,arguments:args});
const response = (command:string, request_seq:number, success = true) => ({type:'response',command,request_seq,success});
suite('DebugSessionState', () => {
  test('ссылки одной остановки инвалидируются при ручном шаге, поздний ответ не сбрасывает новый stopId', () => {
    const state = new DebugSessionState('session');
    state.markRunning();
    state.syncThreads([{id:1,name:'A'}, {id:2,name:'B'}]);
    state.observe('response',event('stopped',{threadId:1,reason:'breakpoint'}));
    const first = state.snapshot().threads[0].stopId;
    assert.ok(first);
    assert.ok(first); assert.equal(state.snapshot().threads[1].stopId,undefined);
    const frame = state.frameRef(1,first,10);
    const variable = state.variablesRef(1,first,11);
    assert.ok(variable);
    assert.deepStrictEqual(state.resolveFrame(first,frame),{threadId:1,dapId:10});
    assert.deepStrictEqual(state.resolveVariables(first,variable),{threadId:1,dapId:11});
    assert.equal(state.variablesRef(1,first,0),undefined);
    state.observe('request',request('next',1,{threadId:1,singleThread:true}));
    assert.throws(()=>state.resolveFrame(first,frame),/останов/);
    state.observe('response',event('stopped',{threadId:1,reason:'step'}));
    const second = state.snapshot().threads[0].stopId;
    assert.ok(second);
    state.observe('response',response('next',1));
    assert.notEqual(first,second);
    assert.equal(state.snapshot().threads[0].stopId,second);
    assert.throws(()=>state.resolveVariables(second,variable),/останов/);
  });
  test('allThreadsStopped, новые потоки, выборочное продолжение, выход и поздние события', () => {
    const state = new DebugSessionState('session');
    state.syncThreads([{id:1,name:'A'}, {id:2,name:'B'}]);
    state.observe('response',event('stopped',{threadId:1,allThreadsStopped:true,reason:'pause'}));
    state.syncThreads([{id:1,name:'A'}, {id:2,name:'B'}, {id:3,name:'C'}]);
    const threads = state.snapshot().threads;
    assert.ok(threads.every(thread=>thread.stopId));
    assert.equal(new Set(threads.map(thread=>thread.stopId)).size,3);
    state.observe('response',event('continued',{threadId:2,allThreadsContinued:false}));
    assert.equal(state.snapshot().threads[1].stopId,undefined);
    assert.ok(state.snapshot().threads[0].stopId);
    state.observe('response',event('thread',{threadId:3,reason:'exited'}));
    assert.equal(state.snapshot().threads.length,2);
    state.observe('response',event('continued',{threadId:1,allThreadsContinued:true}));
    assert.equal(state.snapshot().state,'running');
    state.markStopping(); state.finish();
    const finished=state.snapshot();
    state.observe('response',event('stopped',{threadId:1,reason:'step'}));
    assert.deepStrictEqual(state.snapshot(),finished);
  });
  test('wait до и после событий, таймаут, отмена, завершение', async () => {
    const state = new DebugSessionState('session');
    const revision = state.snapshot().revision;
    const waiting = state.wait(revision,100);
    state.touch();
    assert.equal((await waiting).timedOut,false);
    assert.equal((await state.wait(revision,100)).timedOut,false);
    const current=state.snapshot().revision;
    assert.equal((await state.wait(current,1)).timedOut,true);
    const cancellation=new AbortController();
    const cancelled=state.wait(current,100,cancellation.signal);
    cancellation.abort(); await assert.rejects(cancelled,/отмен/);
    const terminal=state.wait(current,100);
    state.finish(true); assert.equal((await terminal).snapshot.state,'failed');
    assert.equal((await state.wait(state.snapshot().revision,100)).timedOut,false);
  });
  test('повтор запроса выполняется один раз, конфликты и очередь',async()=>{
    const state = new DebugSessionState('session');
    const calls:number[]=[];
    const first=state.mutate('a','same',()=>{calls.push(1);return Promise.resolve(1);});
    const repeat=state.mutate('a','same',()=>{calls.push(2);return Promise.resolve(2);});
    const next=state.mutate('b','other',()=>{calls.push(3);return Promise.resolve(3);});
    await assert.rejects(state.mutate('a','other',()=>Promise.resolve(0)),/requestId/);
    assert.deepStrictEqual(await Promise.all([first,repeat,next]),[1,1,3]);
    assert.deepStrictEqual(calls,[1,3]);
    state.setAccess('granted'); assert.equal(state.snapshot().access,'granted');
  });
  test('начальный доступ задаётся при создании и по умолчанию запрещён', () => {
    const denied = new DebugSessionState('denied');
    assert.equal(denied.snapshot().access, 'denied');
    const granted = new DebugSessionState('granted', 'granted');
    assert.equal(granted.snapshot().access, 'granted');
    granted.setAccess('denied');
    assert.equal(granted.snapshot().access, 'denied');
    granted.setAccess('denied');
    granted.finish();
    granted.setAccess('granted');
    assert.equal(granted.snapshot().access, 'denied');
  });
});

suite('DebugSessionState: порядок DAP', () => {
  test('позднее continued от шага не уничтожает следующую остановку', () => {
    const state = new DebugSessionState('session');
    state.observe('response', event('stopped', { threadId: 1, reason: 'breakpoint' }));
    state.observe('request', request('next', 1, { threadId: 1 }));
    state.observe('response', event('stopped', { threadId: 1, reason: 'step' }));
    const snapshot = state.snapshot();
    state.observe('response', event('continued', { threadId: 1, allThreadsContinued: false }));
    state.observe('response', response('next', 1));
    assert.deepStrictEqual(state.snapshot(), snapshot);
  });
  test('terminated во время stopping завершает сеанс', () => {
    const state = new DebugSessionState('session');
    state.markStopping();
    state.observe('response', event('terminated'));
    assert.equal(state.snapshot().state, 'terminated');
  });
  test('ошибка команды шага восстанавливает остановку с новым идентификатором, без старых ссылок', () => {
    const state = new DebugSessionState('session');
    state.observe('response', event('stopped', { threadId: 1, allThreadsStopped: true, reason: 'breakpoint' }));
    const first = state.snapshot().threads[0].stopId;
    assert.ok(first);
    const oldFrame = state.frameRef(1, first, 10);
    state.observe('request', request('next', 1, { threadId: 1 }));
    state.observe('response', response('next', 1, false));
    const second = state.snapshot().threads[0].stopId;
    assert.ok(second);
    assert.notEqual(first, second);
    assert.equal(state.snapshot().state, 'stopped');
    assert.throws(() => state.resolveFrame(second, oldFrame), /устарела/);
    state.syncThreads([{id: 1, name: 'Поток'}, {id: 2, name: 'Другой'}]);
    assert.ok(state.snapshot().threads[1].stopId);
  });
  test('отказ старой команды не заменяет новую остановку или завершённый поток', () => {
    const state = new DebugSessionState('session');
    state.observe('response', event('stopped', { threadId: 1, reason: 'breakpoint' }));
    state.observe('request', request('next', 1, { threadId: 1 }));
    state.observe('response', event('stopped', { threadId: 1, reason: 'step' }));
    const latest = state.snapshot();
    state.observe('response', response('next', 1, false));
    assert.deepStrictEqual(state.snapshot(), latest);
    state.observe('request', request('next', 2, { threadId: 1 }));
    state.observe('response', event('thread', {threadId: 1, reason: 'exited'}));
    state.observe('response', response('next', 2, false));
    assert.deepStrictEqual(state.snapshot().threads, []);
  });
});

suite('DebugSessionState: защитные переходы', () => {
  test('проверяет повреждённые пакеты, события потока и повторный список', () => {
    const state = new DebugSessionState('session');
    const initial = state.snapshot();
    for (const packet of [null, 42, 'packet', {type: 'unknown'}]) {
      state.observe('response', packet);
      state.observe('request', packet);
    }
    assert.deepStrictEqual(state.snapshot(), initial);
    state.observe('response', event('thread', {threadId: 1, reason: 'started'}));
    const started = state.snapshot();
    state.observe('response', event('thread', {threadId: 1, reason: 'started'}));
    state.observe('response', event('thread', {threadId: 1, reason: 'unknown'}));
    assert.deepStrictEqual(state.snapshot(), started);
    state.syncThreads([{id: 1, name: 'Поток'}, {id: 2, name: 'Другой'}]);
    state.observe('response', event('stopped', {threadId: 1}));
    const stopped = state.snapshot().threads[0].stopId;
    assert.ok(stopped);
    assert.equal(state.snapshot().threads[0].reason, 'unknown');
    assert.throws(() => state.requireStop(1, 'old'), /устарел/);
    assert.throws(() => state.requireStop(2, stopped), /не остановлен/);
    state.syncThreads([{id: 1, name: 'Поток'}]);
    assert.equal(state.snapshot().threads.length, 1);
    state.syncThreads([{id: 1, name: 'Переименован'}]);
    const synced = state.snapshot();
    state.syncThreads([{id: 1, name: 'Переименован'}]);
    assert.deepStrictEqual(state.snapshot(), synced);
    state.markStopping();
    state.syncThreads([]);
    state.observe('request', request('next', 1, {threadId: 1}));
    state.observe('response', response('next', 1));
    state.observe('response', event('stopped', {threadId: 2}));
    assert.equal(state.snapshot().state, 'stopping');
    state.observe('response', event('exited'));
    assert.equal(state.snapshot().state, 'terminated');
    state.syncThreads([]);
    assert.equal(state.snapshot().threads.length, 1);
  });

  test('игнорирует ошибочные номера событий и учитывает выборочный continued', () => {
    const state = new DebugSessionState('session');
    for (const id of [-1, 0, 1.5, '1']) {
      state.observe('response', event('thread', {threadId: id, reason: 'started'}));
    }
    assert.deepStrictEqual(state.snapshot().threads, []);
    state.syncThreads([{id: 1, name: 'A'}, {id: 2, name: 'B'}]);
    state.observe('response', event('stopped', {threadId: 1, allThreadsStopped: true, reason: 'pause'}));
    state.observe('request', request('next', 1, {threadId: 1, singleThread: true}));
    state.observe('response', event('stopped', {threadId: 1, reason: 'step'}));
    const stopId = state.snapshot().threads[0].stopId;
    state.observe('response', event('continued', {threadId: 2, allThreadsContinued: false}));
    assert.equal(state.snapshot().threads[1].stopId, undefined);
    assert.equal(state.snapshot().threads[0].stopId, stopId);
    state.observe('response', event('continued', {threadId: 1, allThreadsContinued: false}));
    assert.equal(state.snapshot().threads[0].stopId, stopId);
    state.observe('response', response('next', 1));
    state.observe('response', event('exited'));
    assert.equal(state.snapshot().state, 'terminated');
  });

  test('terminated вне фазы stopping сбрасывает остановку', () => {
    const state = new DebugSessionState('session');
    state.observe('response', event('stopped', {threadId: 1}));
    state.observe('response', event('terminated'));
    assert.equal(state.snapshot().state, 'terminated');
    assert.equal(state.snapshot().threads[0].stopId, undefined);
  });

  test('отмена до ожидания, ожидаемая будущая ревизия и ограничение запросов', async () => {
    const state = new DebugSessionState('session');
    const cancelled = new AbortController(); cancelled.abort();
    await assert.rejects(state.wait(0, 100, cancelled.signal), /отмен/);
    const waiting = state.wait(1, 100);
    state.touch();
    state.touch();
    assert.equal((await waiting).snapshot.revision, 2);
    const runs = Array.from({length: 1000}, (_, i) => state.mutate(String(i), 'same', () => Promise.resolve(i)));
    await assert.rejects(state.mutate('overflow', 'same', () => Promise.resolve(0)), /лимит/);
    await Promise.all(runs);
    assert.equal(await state.mutate('0', 'same', () => Promise.resolve(1)), 0);
  });
});
