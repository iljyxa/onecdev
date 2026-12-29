import * as assert from 'assert';
import * as path from 'path';
import * as os from 'os';
import * as vscode from 'vscode';
import { DebugBreakpoints } from '../../ui/debug/DebugBreakpoints';

interface Request { seq: number; arguments: { breakpoints: { line: number; condition?: string }[] } }
const location = { configuration: 'Тест', path: 'ОбщиеМодули.Модуль', file: path.join(os.tmpdir(), 'debug-breakpoints-test.bsl'), lines: [2, 4] };
const initialized = { type: 'event', event: 'initialized' };
function request(seq: number, breakpoints: { line: number; condition?: string }[] = []) {
  return { type: 'request', command: 'setBreakpoints', seq, arguments: { source: { path: location.file }, breakpoints } };
}
function response(seq: number, breakpoints: Record<string, unknown>[], success = true) {
  return { type: 'response', command: 'setBreakpoints', request_seq: seq, success, body: { breakpoints } };
}

suite('DebugBreakpoints', () => {
  test('начальные точки отправляются в сеанс до передачи initialized и не меняют глобальный список', () => {
    const original = vscode.debug.breakpoints.map(point => point.id);
    const changes: string[] = [];
    const points = new DebugBreakpoints(id => changes.push(id));
    const sent: Request[] = [];
    assert.deepStrictEqual(points.replace('a', location).map(point => point.state), ['pending', 'pending']);
    const proxy = points.bind('a', message => sent.push(message as Request));
    assert.strictEqual(sent.length, 0);
    assert.strictEqual(proxy.response(initialized), initialized);
    assert.deepStrictEqual(sent[0].arguments.breakpoints, [{ line: 2 }, { line: 4 }]);
    assert.strictEqual(proxy.response(response(sent[0].seq, [{ id: 11, verified: true, line: 3 }, { id: 12, verified: false }])), undefined);
    assert.deepStrictEqual(points.snapshot('a').map(point => [point.state, point.actualLine]), [['verified', 3], ['rejected', undefined]]);
    assert.deepStrictEqual(vscode.debug.breakpoints.map(point => point.id), original);
    assert.ok(changes.length >= 2);
    assert.deepStrictEqual(points.replace('a', location), points.snapshot('a'));
    assert.strictEqual(sent.length, 1);
    points.dispose();
  });

  test('UI набор сохраняется, простая точка общая, условная конфликтует, ответ разделяется', () => {
    const points = new DebugBreakpoints();
    points.replace('a', location);
    const sent: Request[] = [];
    const proxy = points.bind('a', message => sent.push(message as Request));
    proxy.response(initialized);
    const ui = [{ line: 2 }, { line: 4, condition: 'condition' }, { line: 8 }];
    // Первый private setBreakpoints ещё выполняется, UI-запрос ждёт его ответа.
    assert.strictEqual(proxy.request(request(1, ui)), undefined);
    assert.strictEqual(sent.length, 1);
    proxy.response(response(sent[0].seq, [], false));
    assert.strictEqual(sent.length, 2);
    assert.strictEqual(sent[1].seq, 1);
    assert.deepStrictEqual(sent[1].arguments.breakpoints, ui);
    const result = response(1, [{ id: 1, verified: true, line: 2 }, { id: 2, verified: true, line: 4 }, { id: 3, verified: true, line: 8 }]);
    assert.deepStrictEqual(proxy.response(result), result);
    assert.deepStrictEqual(points.snapshot('a').map(point => point.state), ['verified', 'rejected']);
    const publicEvent={type:'event',event:'breakpoint',body:{breakpoint:{id:1,verified:false}}};
    assert.strictEqual(proxy.response(publicEvent),publicEvent);
    assert.equal(points.snapshot('a')[0].state,'rejected');
    proxy.response({...publicEvent,body:{breakpoint:{id:1,verified:true}}});
    // Устаревший ответ не должен перезаписать новые статусы.
    proxy.response(response(sent[0].seq, [], false));
    assert.deepStrictEqual(points.snapshot('a').map(point => point.state), ['verified', 'rejected']);
    points.clear('a');
    assert.deepStrictEqual(sent.at(-1)?.arguments.breakpoints, ui);
    assert.deepStrictEqual(points.snapshot('a'), []);
    proxy.dispose();
    points.dispose();
  });

  test('два сеанса имеют свои точки, частные события скрываются, неизвестные события проходят', () => {
    const points = new DebugBreakpoints();
    points.replace('a', location);
    points.replace('b', { ...location, lines: [7] });
    const first: Request[] = [];
    const second: Request[] = [];
    const a = points.bind('a', msg => first.push(msg as Request));
    const b = points.bind('b', msg => second.push(msg as Request));
    a.response(initialized);
    b.response(initialized);
    assert.deepStrictEqual(first[0].arguments.breakpoints.map(point => point.line), [2, 4]);
    assert.deepStrictEqual(second[0].arguments.breakpoints.map(point => point.line), [7]);
    a.response(response(first[0].seq, [{ id: 1, verified: true }, { id: 2, verified: true }]));
    const event = { type: 'event', event: 'breakpoint', body: { breakpoint: { id: 1, verified: false } } };
    assert.strictEqual(a.response(event), undefined);
    assert.strictEqual(points.snapshot('a')[0].state, 'rejected');
    assert.deepStrictEqual(points.snapshot('b').map(point => point.state), ['pending']);
    assert.strictEqual(b.response(event), event);
    points.replace('a', { ...location, lines: [] });
    assert.deepStrictEqual(first.at(-1)?.arguments.breakpoints, []);
    a.dispose();
    points.clear('a');
    assert.deepStrictEqual(points.snapshot('b').map(point => point.requestedLine), [7]);
    points.dispose();
  });
});

suite('DebugBreakpoints: передача управления', () => {
  test('пропускает прочие сообщения и старый формат lines, не меняет несуществующий сеанс', async () => {
    const points=new DebugBreakpoints();
    points.clear('missing');await points.release('missing');
    assert.deepStrictEqual(points.snapshot('missing'),[]);
    points.replace('unbound',location);points.clear('unbound');
    points.replace('unbound',location);await points.release('unbound');
    const proxy=points.bind('a',()=>undefined);
    assert.throws(()=>points.bind('a',()=>undefined),/уже привязан/);
    points.replace('a',location); // До initialized изменений на адаптере нет.
    for (const packet of [undefined,null,[],{type:'event'},{type:'request',command:'threads'},{type:'request',command:'setBreakpoints',seq:'1'},{type:'request',command:'setBreakpoints',seq:1},{type:'request',command:'setBreakpoints',seq:1,arguments:{source:{path:123}}}]) {
      assert.strictEqual(proxy.request(packet),packet);
    }
    const oldRequest={type:'request',command:'setBreakpoints',seq:1,arguments:{source:{path:location.file},lines:[8]}};
    assert.deepStrictEqual((proxy.request(oldRequest) as Request).arguments.breakpoints,[{line:8},{line:2},{line:4}]);
    proxy.response(response(1,[null as unknown as Record<string,unknown>,{id:2,verified:true},{verified:false}]));
    const invalidSource={type:'event',event:'breakpoint',body:{breakpoint:{source:{path:location.file}}}};
    assert.equal(proxy.response(invalidSource),undefined);
    const unknownId={type:'event',event:'breakpoint',body:{breakpoint:{source:{path:'foreign'},id:999}}};
    assert.strictEqual(proxy.response(unknownId),unknownId);
    const invalidReply={type:'response',command:'setBreakpoints',request_seq:'bad'};
    assert.strictEqual(proxy.response(invalidReply),invalidReply);
    const legacy={type:'request',command:'setBreakpoints',seq:2,arguments:{source:{path:location.file}}};
    proxy.request(legacy);
    const missingBody={type:'response',command:'setBreakpoints',request_seq:2,success:false};
    assert.strictEqual(proxy.response(missingBody),missingBody);
    assert.deepStrictEqual(points.snapshot('a').map(status=>status.state),['rejected','rejected']);
    proxy.dispose();proxy.dispose();assert.strictEqual(proxy.response(null),null);
    assert.strictEqual(proxy.request(oldRequest),oldRequest);
    points.dispose();
  });

  test('неудачное восстановление пользовательских точек можно повторить', async () => {
    const points=new DebugBreakpoints();
    const sent:Request[]=[];
    points.replace('a',location);
    const proxy=points.bind('a',packet=>sent.push(packet as Request));
    proxy.response(initialized);
    proxy.response(response(sent[0].seq,[{id:1,verified:true,line:0},{id:2,verified:true,line:1.2}]));
    assert.ok(points.snapshot('a').every(point=>point.actualLine===undefined));
    const first=points.release('a');
    proxy.response(response(sent[1].seq,[],false));
    await assert.rejects(first,/отклонил/);
    const retry=points.release('a');
    proxy.response(response(sent[2].seq,[]));
    await retry;
    points.dispose();
  });

  test('завершение процесса разрешает ожидающие восстановления и не оставляет приватных точек', async () => {
    const points=new DebugBreakpoints();
    points.replace('a',location);
    const sent:Request[]=[];
    const proxy=points.bind('a',packet=>sent.push(packet as Request));
    proxy.response(initialized);
    proxy.response(response(sent[0].seq,[{id:1,verified:true},{id:2,verified:true}]));
    const first=points.release('a');
    const second=points.release('a');
    proxy.dispose(true);
    await Promise.all([first,second]);
    assert.deepStrictEqual(points.snapshot('a'),[]);
  });

  test('снятие владельца без подтверждения выхода не объявляет восстановление успешным', async () => {
    const points=new DebugBreakpoints();
    const sent:Request[]=[];
    points.replace('a',location);
    const proxy=points.bind('a',packet=>sent.push(packet as Request));
    proxy.response(initialized);
    proxy.response(response(sent[0].seq,[{id:1,verified:true},{id:2,verified:true}]));
    const first=points.release('a');
    const second=points.release('a');
    const rejected=Promise.all([assert.rejects(first,/отклонил/),assert.rejects(second,/отклонил/)]);
    proxy.dispose();
    await rejected;
    points.dispose();
  });

  test('отсутствие подтверждения не выдаёт успех восстановления', async function () {
    this.timeout(10000);
    const points=new DebugBreakpoints();
    const sent:Request[]=[];
    points.replace('a',location);
    const proxy=points.bind('a',packet=>sent.push(packet as Request));
    proxy.response(initialized);
    proxy.response(response(sent[0].seq,[{id:1,verified:true},{id:2,verified:true}]));
    await assert.rejects(points.release('a'),/не подтвердил/);
    proxy.dispose();
    points.dispose();
  });

  test('изменение набора во время подтверждения использует последнюю редакцию', () => {
    const points=new DebugBreakpoints();
    const sent:Request[]=[];
    points.replace('a',location);
    const proxy=points.bind('a',packet=>sent.push(packet as Request));
    proxy.response(initialized);
    points.replace('a',{...location,lines:[3]});
    points.replace('a',{...location,lines:[5]});
    proxy.response(response(sent[0].seq,[{id:1,verified:true},{id:2,verified:true}]));
    proxy.response(response(sent[1].seq,[{id:3,verified:true}]));
    proxy.response(response(sent[2].seq,[{id:4,verified:true}]));
    assert.deepStrictEqual(points.snapshot('a').map(point=>point.requestedLine),[5]);
    points.dispose();
  });

  test('ожидает подтверждения пользовательских точек после уже отправленного private-запроса', async () => {
    const points = new DebugBreakpoints();
    const sent: Request[] = [];
    points.replace('a',location);
    const proxy = points.bind('a', message => sent.push(message as Request));
    proxy.response(initialized);
    const ui = [{line:8}];
    assert.equal(proxy.request(request(1,ui)),undefined);
    proxy.response(response(sent[0].seq,[{id:10,verified:true},{id:11,verified:true}]));
    assert.equal(sent[1].seq,1);
    let released = false;
    const releasing = points.release('a').then(() => {released=true;});
    assert.equal(sent.length,2);
    proxy.response(response(1,[{id:12,verified:true},{id:13,verified:true},{id:14,verified:true}]));
    assert.equal(sent.length,3);
    assert.deepStrictEqual(sent[2].arguments.breakpoints,ui);
    assert.equal(released,false);
    proxy.response(response(sent[2].seq,[{id:15,verified:true}]));
    await releasing;
    assert.equal(released,true);
    assert.deepStrictEqual(points.snapshot('a'),[]);
    assert.deepStrictEqual((proxy.request(request(2,ui)) as Request).arguments.breakpoints,ui);
    proxy.dispose(); points.dispose();
  });

  test('старое событие не меняет статус конфликтующей точки пока выполняется замена', () => {
    const points = new DebugBreakpoints();
    const sent: Request[] = [];
    points.replace('a',location);
    const proxy=points.bind('a',message=>sent.push(message as Request));
    proxy.response(initialized);
    proxy.response(response(sent[0].seq,[{id:10,verified:true},{id:11,verified:true}]));
    proxy.request(request(1,[{line:2,condition:'x'}]));
    const stale={type:'event',event:'breakpoint',body:{breakpoint:{id:10,verified:true}}};
    proxy.response(stale);
    assert.equal(points.snapshot('a')[0].state,'rejected');
    proxy.response(response(1,[{id:12,verified:true},{id:13,verified:true}]));
    assert.equal(points.snapshot('a')[0].state,'rejected');
    points.dispose();
  });
});

suite('DebugBreakpoints: ручная передача', () => {
  test('addOnChanged уведомляет дополнительного слушателя и отписывается', () => {
    const constructorChanges: string[] = [];
    const points = new DebugBreakpoints(id => constructorChanges.push(id));
    const listenerChanges: string[] = [];
    const unsubscribe = points.addOnChanged(id => listenerChanges.push(id));
    points.replace('a', location);
    assert.deepStrictEqual(constructorChanges, ['a']);
    assert.deepStrictEqual(listenerChanges, ['a']);
    unsubscribe();
    points.replace('a', { ...location, lines: [3] });
    assert.deepStrictEqual(constructorChanges, ['a', 'a']);
    assert.deepStrictEqual(listenerChanges, ['a']);
    points.dispose();
  });

  test('clearAndRestore очищает точки агента, восстанавливает пользовательские и оставляет прокси привязанным', async () => {
    const changes: string[] = [];
    const points = new DebugBreakpoints(id => changes.push(id));
    const sent: Request[] = [];
    points.replace('a', location);
    const proxy = points.bind('a', packet => sent.push(packet as Request));
    proxy.response(initialized);
    proxy.response(response(sent[0].seq, [{ id: 1, verified: true }, { id: 2, verified: true }]));
    const forwarded = proxy.request(request(2, [{ line: 8 }])) as Request;
    assert.deepStrictEqual(forwarded.arguments.breakpoints, [{ line: 8 }, { line: 2 }, { line: 4 }]);
    proxy.response(response(2, [{ id: 10, verified: true }, { id: 11, verified: true }, { id: 12, verified: true }]));
    const changeCount = changes.length;
    const restoring = points.clearAndRestore('a');
    assert.deepStrictEqual(points.snapshot('a'), []);
    assert.ok(changes.length > changeCount);
    assert.strictEqual(sent.length, 2);
    assert.deepStrictEqual(sent[1].arguments.breakpoints, [{ line: 8 }]);
    proxy.response(response(sent[1].seq, [{ id: 20, verified: true }]));
    await restoring;
    points.replace('a', { ...location, lines: [5] });
    assert.strictEqual(sent.length, 3);
    assert.deepStrictEqual(sent[2].arguments.breakpoints, [{ line: 8 }, { line: 5 }]);
    proxy.response(response(sent[2].seq, [{ id: 21, verified: true }, { id: 22, verified: true }]));
    const second = points.clearAndRestore('a');
    assert.strictEqual(sent.length, 4);
    assert.deepStrictEqual(sent[3].arguments.breakpoints, [{ line: 8 }]);
    proxy.response(response(sent[3].seq, []));
    await second;
    points.dispose();
  });

  test('clearAndRestore без сеанса, без прокси и без точек агента', async () => {
    const points = new DebugBreakpoints();
    await points.clearAndRestore('missing');
    points.replace('unbound', location);
    await points.clearAndRestore('unbound');
    assert.deepStrictEqual(points.snapshot('unbound'), []);
    const proxy = points.bind('unbound', () => undefined);
    proxy.dispose();
    const bound = points.bind('plain', () => undefined);
    await points.clearAndRestore('plain');
    assert.throws(() => points.bind('plain', () => undefined), /уже привязан/);
    bound.dispose();
    points.dispose();
  });

  test('ошибка восстановления clearAndRestore пробрасывается, прокси остаётся привязанным и повтор работает', async () => {
    const points = new DebugBreakpoints();
    const sent: Request[] = [];
    points.replace('a', location);
    const proxy = points.bind('a', packet => sent.push(packet as Request));
    proxy.response(initialized);
    proxy.response(response(sent[0].seq, [{ id: 1, verified: true }, { id: 2, verified: true }]));
    const first = points.clearAndRestore('a');
    assert.strictEqual(sent.length, 2);
    proxy.response(response(sent[1].seq, [], false));
    await assert.rejects(first, /отклонил/);
    assert.deepStrictEqual(points.snapshot('a'), []);
    const retry = points.clearAndRestore('a');
    assert.strictEqual(sent.length, 3);
    proxy.response(response(sent[2].seq, []));
    await retry;
    points.replace('a', { ...location, lines: [9] });
    assert.strictEqual(sent.length, 4);
    assert.deepStrictEqual(sent[3].arguments.breakpoints, [{ line: 9 }]);
    proxy.dispose();
    points.dispose();
  });

  test('таймаут восстановления clearAndRestore пробрасывается', async function () {
    this.timeout(10000);
    const points = new DebugBreakpoints();
    const sent: Request[] = [];
    points.replace('a', location);
    const proxy = points.bind('a', packet => sent.push(packet as Request));
    proxy.response(initialized);
    proxy.response(response(sent[0].seq, [{ id: 1, verified: true }, { id: 2, verified: true }]));
    await assert.rejects(points.clearAndRestore('a'), /не подтвердил/);
    proxy.dispose();
    points.dispose();
  });
});
