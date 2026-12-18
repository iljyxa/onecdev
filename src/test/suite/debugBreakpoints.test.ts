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
