import * as assert from 'assert';
import { DebugProtocolClient } from '../../ui/debug/DebugProtocolClient';

suite('DebugProtocolClient', () => {
  test('применяет только фиксированные команды и преобразует ответы DAP', async () => {
    const calls: [string, unknown][] = [];
    const responses: Record<string, unknown> = {
      threads: { threads: [{ id: 1, name: 'Поток' }] },
      stackTrace: { stackFrames: [{ id: 2, name: 'Модуль', line: 3, column: 1, source: { path: '/source' } }] },
      scopes: { scopes: [{ name: 'Локальные', variablesReference: 4, expensive: false }] },
      variables: { variables: [{ name: 'A', value: '42', variablesReference: 0 }] },
    };
    // Реальный процесс проверяет отдельный интеграционный тест. Здесь граница DAP
    // нужна для проверки точных аргументов и повреждённых ответов SDK.
    const client = new DebugProtocolClient({ customRequest(command: string, args: unknown) {
      calls.push([command,args]); return Promise.resolve(responses[command]);
    } });
    assert.deepStrictEqual(await client.threads(), [{ id: 1, name: 'Поток' }]);
    assert.deepStrictEqual(await client.stack(1,0,10), [{ id: 2, name: 'Модуль', line: 3, column: 1, source: { path: '/source' } }]);
    assert.deepStrictEqual(await client.scopes(2), [{ name: 'Локальные', variablesReference: 4, expensive: false }]);
    assert.deepStrictEqual(await client.variables(4,0,10), [{ name: 'A', value: '42', type: undefined, variablesReference: 0 }]);
    for (const kind of ['into','over','out'] as const) { await client.step(1,kind); }
    await client.continue(1,'thread'); await client.continue(1,'all');
    await client.step(1, 'over', 'stop'); await client.continue(1,'all','stop');
    assert.deepStrictEqual(calls, [
      ['threads',undefined], ['stackTrace',{ threadId:1,startFrame:0,levels:10 }], ['scopes',{ frameId:2 }],
      ['variables',{ variablesReference:4,start:0,count:10 }], ['stepIn',{threadId:1}], ['next',{threadId:1}], ['stepOut',{threadId:1}],
      ['continue',{threadId:1,singleThread:true}], ['continue',{threadId:1,singleThread:false}],
      ['next',{threadId:1,__onecdevStopId:'stop'}], ['continue',{threadId:1,singleThread:false,__onecdevStopId:'stop'}],
    ]);
  });
  test('не выдаёт исключение адаптера и отклоняет невалидные ответы', async () => {
    const failure = new DebugProtocolClient({ customRequest: () => Promise.reject(new Error('Пароль в сообщении')) });
    await assert.rejects(failure.threads(), error => error instanceof Error && !error.message.includes('Пароль'));
    for (const payload of [undefined, [], {threads:null}, {threads:[null]}, {threads:[{id:-1,name:'A'}]}, {threads:[{id:1,name:42}]}]) {
      const client = new DebugProtocolClient({customRequest: () => Promise.resolve(payload)});
      await assert.rejects(client.threads(), /Некорректный ответ/);
    }
  });
});

suite('DebugProtocolClient: дополнительные ответы DAP', () => {
  test('пропускает отсутствующий источник кадра и отклоняет невалидный флаг области', async () => {
    const client = new DebugProtocolClient({ customRequest: command => Promise.resolve(command === 'stackTrace'
      ? { stackFrames: [{ id: 2, name: 'Кадр', line: 3, column: 1 }] }
      : { scopes: [{ name: 'Область', variablesReference: 4, expensive: 'false' }] }) });
    assert.deepStrictEqual(await client.stack(1), [{ id: 2, name: 'Кадр', line: 3, column: 1, source: undefined }]);
    await assert.rejects(client.scopes(2), /Некорректный ответ/);
  });
});
