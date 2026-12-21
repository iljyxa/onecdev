import * as assert from 'assert';
import * as vscode from 'vscode';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type { ExtensionApi } from '../../extension';

interface Status { debugId: string; state: string; revision: number; threads: {threadId: number; stopId?: string}[] }
interface Stack extends Status { frames: {path?: string; line: number; frameRef: string}[] }

suite('MCP BSL отладка реальный стенд', function () {
  this.timeout(120000);
  test('свои точки, стек, шаг, устаревшие ссылки и завершение через два HTTP-клиента', async function () {
    const archive = process.env.ONEC_DEBUG_UI_ARCHIVE;
    if (!archive) { this.skip(); return; }
    const extension = vscode.extensions.getExtension<ExtensionApi>('iljyxa.onecdev');
    assert.ok(extension);
    const { container } = await extension.activate();
    await container.debugSessionController.importAdapterArchive(archive);
    const server = container.mcpServer;
    const started = await server.start({ host: '127.0.0.1', port: 0 });
    assert.strictEqual(started.kind, 'started');
    const first = new Client({ name: 'first', version: '1' });
    const second = new Client({ name: 'second', version: '1' });
    const t1 = new StreamableHTTPClientTransport(new URL(started.endpoint));
    const t2 = new StreamableHTTPClientTransport(new URL(started.endpoint));
    async function call<T>(client: Client, name: string, args: Record<string, unknown> = {}, expectError = false): Promise<T> {
      const result = CallToolResultSchema.parse(await client.callTool({ name: `onecdev_debug_${name}`, arguments: args }));
      assert.strictEqual(Boolean(result.isError), expectError, JSON.stringify(result));
      const content = result.content[0];
      assert.strictEqual(content.type, 'text');
      return JSON.parse(content.text) as T;
    }
    async function until(initial: Status, target: string): Promise<Status> {
      let status = initial;
      for (let i = 0; i < 15 && status.state !== target; i++) {
        assert.ok(status.state !== 'failed' && status.state !== 'terminated' || target === 'terminated', JSON.stringify(status));
        status = await call<Status>(first, 'wait', { debugId: status.debugId, afterRevision: status.revision, timeoutMs: 2000 });
      }
      assert.strictEqual(status.state, target, JSON.stringify(status));
      return status;
    }
    let debugId: string | undefined;
    try {
      await first.connect(t1); await second.connect(t2);
      const capabilities = await call<{ modes: string[] }>(first, 'capabilities', { configuration: 'Configuration' });
      assert.deepStrictEqual(capabilities.modes, ['launch']);
      const request = { configuration: 'Configuration', requestId: 'start-1', mode: 'launch', breakpoints: [{ configuration: 'Configuration', path: 'ОбщиеМодули.Проверка', lines: [5, 7] }] };
      const initial = await call<Status>(first, 'start', request);
      debugId = initial.debugId;
      assert.strictEqual((await call<Status>(first, 'start', request)).debugId, debugId);
      assert.strictEqual((await call<{code:string}>(second, 'status', { debugId }, true)).code, 'NOT_FOUND');
      assert.deepStrictEqual((await call<{sessions:unknown[]}>(second, 'status')).sessions, []);
      const stopped = await until(initial, 'stopped');
      const thread = stopped.threads.find(item => item.stopId);
      assert.ok(thread?.stopId);
      const stopId = thread.stopId;
      const stack = await call<Stack>(first, 'stack', { debugId, threadId: thread.threadId, stopId });
      assert.strictEqual(stack.frames[0].path, 'ОбщиеМодули.Проверка');
      assert.strictEqual(stack.frames[0].line, 5);
      const scopes = await call<{ scopes: { variablesRef?: string }[] }>(first, 'scopes', { debugId, stopId, frameRef: stack.frames[0].frameRef });
      const scope = scopes.scopes.find(item => item.variablesRef);
      assert.ok(scope?.variablesRef);
      const hidden = await call<{variables: {masked:boolean;value?:string}[]}>(first, 'variables', { debugId, stopId, variablesRef: scope.variablesRef });
      assert.ok(hidden.variables.length);
      assert.ok(hidden.variables.every(item => item.masked && item.value === undefined));
      const stepped = await call<Status>(first, 'step', { debugId, stopId, threadId: thread.threadId, kind: 'over', requestId: 'step-1' });
      const stoppedAgain = await until(stepped, 'stopped');
      const newThread = stoppedAgain.threads.find(item => item.stopId && item.threadId === thread.threadId);
      assert.ok(newThread?.stopId && newThread.stopId !== stopId);
      const newStack = await call<Stack>(first, 'stack', { debugId, stopId: newThread.stopId, threadId: newThread.threadId });
      assert.strictEqual(newStack.frames[0].line, 6);
      assert.strictEqual((await call<{code:string}>(first, 'scopes', { debugId, stopId, frameRef: stack.frames[0].frameRef }, true)).code, 'STALE_STOP');
      const ending = await call<Status>(first, 'stop', { debugId, requestId: 'stop-1' });
      await until(ending, 'terminated');
      debugId = undefined;
    } finally {
      if (debugId) { await first.callTool({ name: 'onecdev_debug_stop', arguments: { debugId, requestId: 'cleanup' } }); }
      await t1.terminateSession(); await t2.terminateSession();
      await first.close(); await second.close(); await server.stop();
    }
  });
});
