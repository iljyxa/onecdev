import * as assert from 'assert';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerDebugTools, McpDebugError, type DebugToolOperations } from '../../ui/mcp/registration/McpDebugTools';

suite('MCP-инструменты отладки: SDK и схемы', () => {
  let server: McpServer;
  let client: Client;
  let received: unknown[];
  let variablesAccess: boolean;
  function record(args: unknown): unknown { received.push(args); return { state: 'starting' }; }
  setup(async () => {
    received = [];
    variablesAccess = false;
    server = new McpServer({ name: 'debug', version: '1' });
    const operations: DebugToolOperations = {
      capabilities: record, start: record, targets: record, select_target: record,
      status: () => { throw new McpDebugError('NOT_FOUND', 'Сеанс не найден'); },
      wait: record, set_breakpoints: record, threads: record, stack: record,
      scopes: record,
      variables: (args) => {
        if (!variablesAccess) { throw new McpDebugError('ACCESS_DENIED', 'Чтение переменных отключено настройкой onecdev.mcp.debugVariablesAccess', false); }
        return record(args);
      },
      step: record, continue: record,
      stop: () => { throw new Error('Внутренний пароль=example'); },
    };
    registerDebugTools(server, operations);
    client = new Client({ name: 'test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });
  teardown(async () => { await client.close(); await server.close(); });

  test('публикует только именованные безопасные команды и принимает режим launch по умолчанию', async () => {
    const tools = await client.listTools();
    assert.deepStrictEqual(tools.tools.map(tool => tool.name).sort(), [
      'capabilities', 'start', 'targets', 'select_target', 'status', 'wait', 'set_breakpoints',
      'threads', 'stack', 'scopes', 'variables', 'step', 'continue', 'stop',
    ].map(name => `onecdev_debug_${name}`).sort());
    const result = await client.callTool({ name: 'onecdev_debug_start', arguments: { configuration: 'Конфигурация', requestId: '1' } });
    assert.ok(!result.isError);
    assert.deepStrictEqual(received, [{ configuration: 'Конфигурация', requestId: '1', mode: 'launch' }]);
  });

  test('принимает scope thread, mode attach и targetId и передаёт аргументы без подмены', async () => {
    const continueThread = { debugId: 's', requestId: 'continue-1', stopId: 'p', threadId: 1, scope: 'thread' as const };
    const continueAll = { debugId: 's', requestId: 'continue-2', stopId: 'p', threadId: 1, scope: 'all' as const };
    const startAttach = { configuration: 'Конфигурация', requestId: 'attach-1', mode: 'attach' as const };
    const startTarget = { configuration: 'Конфигурация', requestId: 'target-1', mode: 'launch' as const, targetId: 'dbgs-42' };
    const targets = { debugId: 's' };
    const selectTarget = { debugId: 's', requestId: 'select-1', targetRef: 'target-1' };
    for (const [name, args] of [
      ['continue', continueThread],
      ['continue', continueAll],
      ['start', startAttach],
      ['start', startTarget],
      ['targets', targets],
      ['select_target', selectTarget],
    ] as const) {
      const result = await client.callTool({ name: `onecdev_debug_${name}`, arguments: args });
      assert.ok(!result.isError, name);
    }
    assert.deepStrictEqual(received, [continueThread, continueAll, startAttach, startTarget, targets, selectTarget]);
  });

  test('отклоняет произвольный DAP, абсолютные параметры запуска и пределы страниц', async () => {
    for (const [name, args] of [
      ['start', { configuration: 'CF', requestId: '1', executable: '/tmp/adapter' }],
      ['start', { configuration: 'CF', requestId: '1', mode: 'attach', unknown: 'x' }],
      ['step', { debugId: 's', stopId: 'p', threadId: 1, requestId: '1', kind: 'evaluate' }],
      ['continue', { debugId: 's', requestId: '1', stopId: 'p', threadId: 1, scope: 'thread', extra: 'x' }],
      ['targets', { debugId: 's', scope: 'thread' }],
      ['select_target', { debugId: 's', requestId: '1', targetRef: 'x', extra: true }],
      ['variables', { debugId: 's', stopId: 'p', variablesRef: 'r', limit: 51 }],
      ['variables', { debugId: 's', stopId: 'p', variablesRef: 'r', access: 'granted' }],
      ['set_breakpoints', { debugId: 's', requestId: '1', configuration: 'CF', path: 'ОбщиеМодули.А', lines: [0] }],
      ['wait', { debugId: 's', afterRevision: 0, timeoutMs: 20001 }],
      ['stop', { debugId: 's' }],
    ] as const) {
      const result = await client.callTool({ name: `onecdev_debug_${name}`, arguments: args });
      assert.strictEqual(result.isError, true, name);
    }
    assert.deepStrictEqual(received, []);
  });

  test('передаёт безопасный код ошибки без внутренней диагностики', async () => {
    const missing = await client.callTool({ name: 'onecdev_debug_status', arguments: { debugId: 'invalid' } });
    assert.strictEqual(missing.isError, true);
    assert.ok(JSON.stringify(missing).includes('NOT_FOUND'));
    const failed = await client.callTool({ name: 'onecdev_debug_stop', arguments: { debugId: 's', requestId: '1' } });
    assert.strictEqual(failed.isError, true);
    assert.ok(JSON.stringify(failed).includes('ADAPTER_ERROR'));
    assert.ok(!JSON.stringify(failed).includes('example'));
  });

  test('описание variables указывает настройку, а ACCESS_DENIED возвращается через isError', async () => {
    const tools = await client.listTools();
    const variables = tools.tools.find(tool => tool.name === 'onecdev_debug_variables');
    assert.ok(variables);
    assert.match(variables.description ?? '', /onecdev\.mcp\.debugVariablesAccess/);
    assert.match(variables.description ?? '', /ACCESS_DENIED/);
    assert.ok(!(variables.description ?? '').includes('разрешения пользователя'));
    const args = { debugId: 's', stopId: 'p', variablesRef: 'r' };
    const denied = await client.callTool({ name: 'onecdev_debug_variables', arguments: args });
    assert.strictEqual(denied.isError, true);
    const text = JSON.stringify(denied);
    assert.ok(text.includes('ACCESS_DENIED'));
    assert.ok(text.includes('onecdev.mcp.debugVariablesAccess'));
    assert.ok(!text.includes('control-secret'));
    variablesAccess = true;
    const allowed = await client.callTool({ name: 'onecdev_debug_variables', arguments: args });
    assert.ok(!allowed.isError);
    assert.deepStrictEqual(received, [args]);
  });
});
