import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { randomUUID } from 'crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { DebugSessionRegistry } from '../../infra/debug/DebugSessionRegistry';
import { DebugAdapterService } from '../../ui/debug/DebugAdapterService';
import { InfoBaseRegistryService } from '../../infra/environment/InfoBaseRegistryService';
import { ProjectSecretStorage } from '../../infra/environment/ProjectSecretStorage';
import { ConfigurationXmlEditor } from '../../infra/xml';
import { DebugSessionController } from '../../ui/debug/DebugSessionController';
import { V8McpServer } from '../../ui/mcp/V8McpServer';
import { isMcpDebugVariablesAccessAllowed } from '../../ui/mcp/McpDebugService';
import { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';
import { createCatalogBaselineServices } from './support/mcpToolsCatalogBaseline';
import { createMapSecretStore } from './support/projectSecrets';
import {
  prepareDebugBase,
  processAlive,
  resolvePlatformLayout,
  sourceSnapshot,
  stopWindowsProcesses,
  waitUntil,
  windows,
  windowsProcessesMatching,
  type PlatformLayout,
  type WindowsProcess,
} from './support/oneCStand';

const CONFIGURATION = 'Configuration';
const APP_MODULE = 'Конфигурация.МодульУправляемогоПриложения';
const COMMON_MODULE = 'ОбщиеМодули.Проверка';
const DB_PASSWORD = 'mcp-stand-secret-337';

interface StandContext {
  readonly layout: PlatformLayout;
  readonly stand: string;
  readonly workspace: string;
  readonly cfRoot: string;
  readonly moduleFile: string;
  readonly base: string;
  readonly archive: string;
}

interface Status {
  debugId: string;
  state: string;
  revision: number;
  access: string;
  origin?: string;
  threads: { threadId: number; stopId?: string; reason?: string }[];
  breakpoints: { requestedLine: number }[];
}

interface Stack { frames: { frameRef: string; path?: string; line: number; unmapped?: boolean }[] }
interface Scopes { scopes: { name: string; variablesRef?: string }[] }
interface Variable { name: string; masked: boolean; value?: string; variablesRef?: string }
interface Variables { variables: Variable[] }

interface Connection {
  readonly client: Client;
  readonly transport: StreamableHTTPClientTransport;
  call<T>(name: string, args?: Record<string, unknown>, expectError?: boolean): Promise<T>;
  close(): Promise<void>;
}

interface Harness {
  readonly controller: DebugSessionController;
  readonly server: V8McpServer;
  readonly tree: MetadataTreeProvider;
  readonly logs: string[];
  readonly transcript: string[];
  readonly endpoint: string;
  connect(name: string): Promise<Connection>;
  dispose(): Promise<void>;
}

function standProcesses(ctx: StandContext, fragment = ctx.stand): WindowsProcess[] {
  return windows ? windowsProcessesMatching(fragment) : [];
}

function clientProcesses(ctx: StandContext): WindowsProcess[] {
  return standProcesses(ctx).filter(item => /^1cv8c(\.exe)?$/i.test(item.Name ?? ''));
}

function cleanupStandProcesses(ctx: StandContext): void {
  if (!windows) { return; }
  const pids = standProcesses(ctx).map(item => item.ProcessId);
  if (pids.length) { stopWindowsProcesses(pids); }
}

function variableNamed(variables: Variable[], name: string): Variable | undefined {
  const lower = name.toLowerCase();
  return variables.find(variable => variable.name.toLowerCase() === lower || variable.name.toLowerCase().startsWith(`${lower} (`));
}

function stoppedThread(status: Status): { threadId: number; stopId: string } {
  const thread = status.threads.find(item => item.stopId);
  assert.ok(thread?.stopId, `Нет остановленного потока: ${JSON.stringify(status)}`);
  return { threadId: thread.threadId, stopId: thread.stopId };
}

function assertNoSecrets(harness: Harness): void {
  const answers = harness.transcript.join('\n');
  const logs = harness.logs.join('\n');
  assert.equal(answers.includes(DB_PASSWORD), false, 'Секрет базы попал в ответ MCP');
  assert.equal(logs.includes(DB_PASSWORD), false, 'Секрет базы попал в журнал outputChannel');
}

function samePath(actual: string | undefined, expected: string): boolean {
  if (!actual) { return false; }
  const normalize = (value: string): string => windows ? path.resolve(value).toLowerCase() : path.resolve(value);
  return normalize(actual) === normalize(expected);
}

async function setVariablesAccess(value: boolean | undefined): Promise<void> {
  const configuration = vscode.workspace.getConfiguration('onecdev');
  await configuration.update('mcp.debugVariablesAccess', value, vscode.ConfigurationTarget.Global);
  assert.ok(await waitUntil(() => isMcpDebugVariablesAccessAllowed() === Boolean(value), 5000),
    `Настройка onecdev.mcp.debugVariablesAccess не применилась: ${String(value)}`);
}

suite('MCP BSL отладка Windows-стенд', function () {
  this.timeout(300000);
  let ctx: StandContext | undefined;

  suiteSetup(async function () {
    const archive = process.env.ONEC_DEBUG_UI_ARCHIVE;
    const platform = process.env.ONEC_DEBUG_PLATFORM;
    if (!windows || !archive || !platform) { this.skip(); return; }
    const layout = resolvePlatformLayout(platform);
    const designer = path.join(layout.bin, '1cv8.exe');
    assert.ok(fs.existsSync(designer), `Нет исполняемого файла платформы: ${designer}`);
    assert.ok(fs.existsSync(archive), `Нет архива адаптера: ${archive}`);
    const stand = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'emcpdbg-')));
    const workspace = path.join(stand, 'workspace');
    const cfRoot = path.join(workspace, 'src', 'cf');
    const base = path.join(stand, 'db');
    prepareDebugBase(layout.bin, stand, { base, sources: cfRoot });
    fs.writeFileSync(path.join(workspace, 'env.json'), JSON.stringify({
      default: { '--ibconnection': `/F${base}`, '--path': path.join(layout.bin, '1cv8.exe') },
    }));
    // Контроллер и VS Code разрешают запуск только для открытой папки workspace.
    // Активируем расширение до добавления папки, чтобы его Container остался
    // неактивным в этом прогоне (профиль теста без рабочей папки).
    const extension = vscode.extensions.getExtension('iljyxa.onecdev');
    if (extension && !extension.isActive) { await extension.activate(); }
    let added = false;
    for (let attempt = 0; attempt < 10 && !added; attempt++) {
      added = vscode.workspace.updateWorkspaceFolders(
        (vscode.workspace.workspaceFolders ?? []).length, 0,
        { uri: vscode.Uri.file(workspace), name: 'debug-probe' },
      );
      if (!added) { await new Promise(resolve => setTimeout(resolve, 100)); }
    }
    assert.ok(added, 'Не удалось добавить изолированный workspace');
    assert.ok(await waitUntil(() => (vscode.workspace.workspaceFolders ?? []).some(folder =>
      path.resolve(folder.uri.fsPath).toLowerCase() === path.resolve(workspace).toLowerCase()), 10000),
    'Изолированный workspace не открылся');
    ctx = {
      layout, stand, workspace, cfRoot, base, archive,
      moduleFile: path.join(cfRoot, 'CommonModules', 'Проверка', 'Ext', 'Module.bsl'),
    };
  });

  suiteTeardown(async function () {
    if (!ctx) { return; }
    const stand = ctx;
    ctx = undefined;
    const folders = vscode.workspace.workspaceFolders ?? [];
    const index = folders.findIndex(folder =>
      path.resolve(folder.uri.fsPath).toLowerCase() === path.resolve(stand.workspace).toLowerCase());
    if (index >= 0) {
      vscode.workspace.updateWorkspaceFolders(index, 1);
      await waitUntil(() => (vscode.workspace.workspaceFolders ?? []).every(folder =>
        path.resolve(folder.uri.fsPath).toLowerCase() !== path.resolve(stand.workspace).toLowerCase()), 5000);
    }
    cleanupStandProcesses(stand);
    try {
      fs.rmSync(stand.stand, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Windows держит каталог только что закрытой папки workspace до выхода
      // хоста; корень временного прогона удаляет runnerTempDir.
    }
  });

  async function createHarness(): Promise<Harness> {
    const stand = ctx;
    assert.ok(stand);
    const storage = path.join(stand.stand, `s-${randomUUID().slice(0, 8)}`);
    const tree = new MetadataTreeProvider(
      [{ rootPath: stand.cfRoot, kind: 'cf' }],
      vscode.Uri.file(stand.workspace),
      path.join(storage, 'tree-project'),
    );
    const secrets = new ProjectSecretStorage(createMapSecretStore(), stand.workspace);
    await secrets.setDbPassword(DB_PASSWORD);
    const logs: string[] = [];
    const transcript: string[] = [];
    const folder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(stand.workspace), name: 'debug-probe', index: 0 };
    const services = createCatalogBaselineServices({
      treeProvider: tree,
      workspaceFolder: folder,
      getChangedConfigurations: () => [],
      projectSecretStorage: secrets,
      outputChannel: { appendLine: (line: string) => { logs.push(line); } } as unknown as vscode.OutputChannel,
    });
    const outputChannel = { appendLine: (line: string) => { logs.push(line); } } as unknown as vscode.OutputChannel;
    const controller = new DebugSessionController({
      folder,
      entries: () => tree.getEntries(),
      hasChanges: () => false,
      adapter: new DebugAdapterService({
        storageDir: path.join(storage, 'debug'),
        outputChannel,
      }),
      registry: new DebugSessionRegistry(path.join(storage, 'debug', 'sessions')),
      infoBases: new InfoBaseRegistryService(),
    });
    const subscriptions: vscode.Disposable[] = [];
    controller.register({ subscriptions });
    await controller.importAdapterArchive(stand.archive);
    const server = new V8McpServer(services, new ConfigurationXmlEditor(), stand.workspace, '0.0.0-test', controller);
    const started = await server.start({ host: '127.0.0.1', port: 0 });
    assert.strictEqual(started.kind, 'started', JSON.stringify(started));
    assert.strictEqual(started.kind, 'started');
    const endpoint = started.endpoint;
    const connections: Connection[] = [];
    async function connect(name: string): Promise<Connection> {
      const client = new Client({ name, version: '1' });
      const transport = new StreamableHTTPClientTransport(new URL(endpoint));
      await client.connect(transport);
      const connection: Connection = {
        client,
        transport,
        async call<T>(tool: string, args: Record<string, unknown> = {}, expectError = false): Promise<T> {
          const result = CallToolResultSchema.parse(await client.callTool({ name: `onecdev_debug_${tool}`, arguments: args }));
          const content = result.content[0];
          assert.strictEqual(content.type, 'text');
          transcript.push(content.text);
          assert.strictEqual(Boolean(result.isError), expectError, content.text);
          return JSON.parse(content.text) as T;
        },
        async close(): Promise<void> {
          try { await transport.terminateSession(); } catch { /* сессия уже закрыта */ }
          await client.close();
        },
      };
      connections.push(connection);
      return connection;
    }
    return {
      controller, server, tree, logs, transcript, endpoint, connect,
      async dispose(): Promise<void> {
        for (const connection of connections.splice(0)) {
          try { await connection.close(); } catch { /* соединение уже закрыто */ }
        }
        try { await server.stop(); }
        catch (error) { logs.push(`[cleanup] server.stop: ${error instanceof Error ? error.message : String(error)}`); }
        try { await controller.closeAll(); }
        catch (error) { logs.push(`[cleanup] controller.closeAll: ${error instanceof Error ? error.message : String(error)}`); }
        for (const subscription of subscriptions.splice(0).reverse()) { subscription.dispose(); }
        tree.dispose();
        try { fs.rmSync(storage, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
        catch { /* Windows может держать файлы до выхода процесса */ }
      },
    };
  }

  async function waitForState(connection: Connection, initial: Status, target: string): Promise<Status> {
    let status = initial;
    for (let attempt = 0; attempt < 40 && status.state !== target; attempt++) {
      if ((status.state === 'failed' || status.state === 'terminated') && status.state !== target) {
        throw new Error(`Сеанс перешёл в ${status.state} вместо ${target}: ${JSON.stringify(status)}`);
      }
      status = await connection.call<Status>('wait', {
        debugId: status.debugId, afterRevision: status.revision, timeoutMs: 2000,
      });
    }
    assert.strictEqual(status.state, target, `Ожидалось состояние ${target}: ${JSON.stringify(status)}`);
    return status;
  }

  async function stopSession(connection: Connection, debugId: string, requestId: string): Promise<Status> {
    const stopping = await connection.call<Status>('stop', { debugId, requestId });
    return waitForState(connection, stopping, 'terminated');
  }

  test('сквозной цикл Streamable HTTP SDK: capabilities, start, остановка, переменные, шаги, continue, точки, повторный запуск', async function () {
    assert.ok(ctx);
    const stand = ctx;
    const configuration = vscode.workspace.getConfiguration('onecdev');
    const previousAccess = configuration.inspect<boolean>('mcp.debugVariablesAccess')?.globalValue;
    const snapshot = sourceSnapshot(stand.workspace);
    const harness = await createHarness();
    let connection: Connection | undefined;
    let debugId: string | undefined;
    try {
      await setVariablesAccess(undefined);
      connection = await harness.connect('stand-full');
      const capabilities = await connection.call<{ modes: string[]; attach: boolean; handoff: boolean; adapterAvailable: boolean }>(
        'capabilities', { configuration: CONFIGURATION });
      assert.deepStrictEqual(capabilities.modes, ['launch']);
      assert.strictEqual(capabilities.attach, false);
      assert.strictEqual(capabilities.handoff, true);
      assert.strictEqual(capabilities.adapterAvailable, true);

      const deniedStart = await connection.call<Status>('start', {
        configuration: CONFIGURATION, requestId: 'denied-start', mode: 'launch',
        breakpoints: [{ configuration: CONFIGURATION, path: COMMON_MODULE, lines: [5] }],
      });
      debugId = deniedStart.debugId;
      const deniedStopped = await waitForState(connection, deniedStart, 'stopped');
      const deniedThread = stoppedThread(deniedStopped);
      const deniedThreads = await connection.call<Status>('threads', { debugId });
      assert.ok(deniedThreads.threads.some(thread => thread.threadId === deniedThread.threadId));
      const deniedStack = await connection.call<Stack>('stack', {
        debugId, threadId: deniedThread.threadId, stopId: deniedThread.stopId,
      });
      assert.strictEqual(deniedStack.frames[0]?.path, COMMON_MODULE);
      assert.strictEqual(deniedStack.frames[0]?.line, 5);
      const deniedScopes = await connection.call<Scopes>('scopes', {
        debugId, stopId: deniedThread.stopId, frameRef: deniedStack.frames[0].frameRef,
      });
      const deniedVariablesRef = deniedScopes.scopes.find(scope => scope.variablesRef)?.variablesRef;
      assert.ok(deniedVariablesRef);
      const denied = await connection.call<{ code: string; message: string; retryable: boolean }>('variables', {
        debugId, stopId: deniedThread.stopId, variablesRef: deniedVariablesRef,
      }, true);
      assert.strictEqual(denied.code, 'ACCESS_DENIED');
      assert.strictEqual(denied.retryable, false);
      assert.match(denied.message, /onecdev\.mcp\.debugVariablesAccess/);
      await stopSession(connection, debugId, 'denied-stop');
      debugId = undefined;

      await setVariablesAccess(true);
      const started = await connection.call<Status>('start', {
        configuration: CONFIGURATION, requestId: 'start-full', mode: 'launch',
        breakpoints: [{ configuration: CONFIGURATION, path: APP_MODULE, lines: [2] }],
      });
      debugId = started.debugId;
      assert.strictEqual(started.access, 'granted');
      let status = await waitForState(connection, started, 'stopped');
      let thread = stoppedThread(status);
      let stack = await connection.call<Stack>('stack', { debugId, threadId: thread.threadId, stopId: thread.stopId });
      assert.strictEqual(stack.frames[0]?.path, APP_MODULE);
      assert.strictEqual(stack.frames[0]?.line, 2);

      const steppedInto = await connection.call<Status>('step', {
        debugId, requestId: 'step-into', threadId: thread.threadId, stopId: thread.stopId, kind: 'into',
      });
      status = await waitForState(connection, steppedInto, 'stopped');
      thread = stoppedThread(status);
      stack = await connection.call<Stack>('stack', { debugId, threadId: thread.threadId, stopId: thread.stopId });
      assert.strictEqual(stack.frames[0]?.path, COMMON_MODULE);
      assert.strictEqual(stack.frames[0]?.line, 2);

      const clearedApp = await connection.call<Status>('set_breakpoints', {
        debugId, requestId: 'clear-app', configuration: CONFIGURATION, path: APP_MODULE, lines: [],
      });
      assert.deepStrictEqual(clearedApp.breakpoints, []);
      const setCommon = await connection.call<Status>('set_breakpoints', {
        debugId, requestId: 'set-common', configuration: CONFIGURATION, path: COMMON_MODULE, lines: [5],
      });
      assert.deepStrictEqual(setCommon.breakpoints.map(point => point.requestedLine), [5]);

      const continuedThread = await connection.call<Status>('continue', {
        debugId, requestId: 'continue-thread', threadId: thread.threadId, stopId: thread.stopId, scope: 'thread',
      });
      status = await waitForState(connection, continuedThread, 'stopped');
      thread = stoppedThread(status);
      stack = await connection.call<Stack>('stack', { debugId, threadId: thread.threadId, stopId: thread.stopId });
      assert.strictEqual(stack.frames[0]?.path, COMMON_MODULE);
      assert.strictEqual(stack.frames[0]?.line, 5);

      const scopes = await connection.call<Scopes>('scopes', {
        debugId, stopId: thread.stopId, frameRef: stack.frames[0].frameRef,
      });
      const variablesRef = scopes.scopes.find(scope => scope.variablesRef)?.variablesRef;
      assert.ok(variablesRef);
      const locals = await connection.call<Variables>('variables', { debugId, stopId: thread.stopId, variablesRef });
      const cyrillic = variableNamed(locals.variables, 'Слово');
      assert.ok(cyrillic?.value?.includes('Кириллица'));
      const result = variableNamed(locals.variables, 'Result');
      assert.ok(result?.variablesRef, JSON.stringify(locals.variables));
      assert.strictEqual(result.masked, false);
      const level = await connection.call<Variables>('variables', { debugId, stopId: thread.stopId, variablesRef: result.variablesRef });
      const nested = variableNamed(level.variables, 'Nested');
      assert.ok(nested?.variablesRef, JSON.stringify(level.variables));
      const valueLevel = await connection.call<Variables>('variables', { debugId, stopId: thread.stopId, variablesRef: nested.variablesRef });
      const nestedValue = variableNamed(valueLevel.variables, 'Value');
      assert.strictEqual(nestedValue?.value, '42');

      const cleared = await connection.call<Status>('set_breakpoints', {
        debugId, requestId: 'clear-common-1', configuration: CONFIGURATION, path: COMMON_MODULE, lines: [],
      });
      assert.deepStrictEqual(cleared.breakpoints, []);
      const steppedOver = await connection.call<Status>('step', {
        debugId, requestId: 'step-over', threadId: thread.threadId, stopId: thread.stopId, kind: 'over',
      });
      status = await waitForState(connection, steppedOver, 'stopped');
      thread = stoppedThread(status);
      stack = await connection.call<Stack>('stack', { debugId, threadId: thread.threadId, stopId: thread.stopId });
      assert.strictEqual(stack.frames[0]?.path, COMMON_MODULE);
      assert.strictEqual(stack.frames[0]?.line, 6);

      const steppedOut = await connection.call<Status>('step', {
        debugId, requestId: 'step-out', threadId: thread.threadId, stopId: thread.stopId, kind: 'out',
      });
      status = await waitForState(connection, steppedOut, 'stopped');
      thread = stoppedThread(status);
      stack = await connection.call<Stack>('stack', { debugId, threadId: thread.threadId, stopId: thread.stopId });
      assert.strictEqual(stack.frames[0]?.path, APP_MODULE);
      assert.strictEqual(stack.frames[0]?.line, 2);

      const setApp3 = await connection.call<Status>('set_breakpoints', {
        debugId, requestId: 'set-app-3', configuration: CONFIGURATION, path: APP_MODULE, lines: [3],
      });
      assert.deepStrictEqual(setApp3.breakpoints.map(point => point.requestedLine), [3]);
      const continuedAll = await connection.call<Status>('continue', {
        debugId, requestId: 'continue-all', threadId: thread.threadId, stopId: thread.stopId, scope: 'all',
      });
      status = await waitForState(connection, continuedAll, 'stopped');
      thread = stoppedThread(status);
      stack = await connection.call<Stack>('stack', { debugId, threadId: thread.threadId, stopId: thread.stopId });
      assert.strictEqual(stack.frames[0]?.path, APP_MODULE);
      assert.strictEqual(stack.frames[0]?.line, 3);

      const clearedFinal = await connection.call<Status>('set_breakpoints', {
        debugId, requestId: 'clear-app-final', configuration: CONFIGURATION, path: APP_MODULE, lines: [],
      });
      assert.deepStrictEqual(clearedFinal.breakpoints, []);
      await stopSession(connection, debugId, 'stop-full');
      debugId = undefined;

      const repeated = await connection.call<Status>('start', {
        configuration: CONFIGURATION, requestId: 'start-repeat', mode: 'launch',
        breakpoints: [{ configuration: CONFIGURATION, path: COMMON_MODULE, lines: [5] }],
      });
      debugId = repeated.debugId;
      const repeatedStopped = await waitForState(connection, repeated, 'stopped');
      const repeatedThread = stoppedThread(repeatedStopped);
      const repeatedStack = await connection.call<Stack>('stack', {
        debugId, threadId: repeatedThread.threadId, stopId: repeatedThread.stopId,
      });
      assert.strictEqual(repeatedStack.frames[0]?.path, COMMON_MODULE);
      assert.strictEqual(repeatedStack.frames[0]?.line, 5);
      await stopSession(connection, debugId, 'stop-repeat');
      debugId = undefined;

      assert.ok(await waitUntil(() => standProcesses(stand).length === 0, 15000),
        `Остались процессы стенда: ${JSON.stringify(standProcesses(stand).map(item => [item.ProcessId, item.Name]))}`);
      assert.deepStrictEqual(sourceSnapshot(stand.workspace), snapshot, 'MCP-отладка изменила файлы workspace');
      assertNoSecrets(harness);
    } finally {
      await setVariablesAccess(previousAccess);
      if (connection && debugId) {
        try { await connection.call('stop', { debugId, requestId: 'cleanup-stop' }); } catch { /* сеанс уже завершён */ }
      }
      if (connection) { await connection.close().catch(() => undefined); }
      await harness.dispose();
      cleanupStandProcesses(stand);
    }
  });

  test('отказ ACCESS_DENIED без machine-настройки', async function () {
    assert.ok(ctx);
    const stand = ctx;
    const configuration = vscode.workspace.getConfiguration('onecdev');
    const previousAccess = configuration.inspect<boolean>('mcp.debugVariablesAccess')?.globalValue;
    const snapshot = sourceSnapshot(stand.workspace);
    const harness = await createHarness();
    let connection: Connection | undefined;
    let debugId: string | undefined;
    try {
      await setVariablesAccess(undefined);
      connection = await harness.connect('stand-denied');
      const started = await connection.call<Status>('start', {
        configuration: CONFIGURATION, requestId: 'denied-only-start', mode: 'launch',
        breakpoints: [{ configuration: CONFIGURATION, path: COMMON_MODULE, lines: [5] }],
      });
      debugId = started.debugId;
      assert.strictEqual(started.access, 'denied');
      const stopped = await waitForState(connection, started, 'stopped');
      const thread = stoppedThread(stopped);
      const stack = await connection.call<Stack>('stack', { debugId, threadId: thread.threadId, stopId: thread.stopId });
      assert.strictEqual(stack.frames[0]?.path, COMMON_MODULE);
      assert.strictEqual(stack.frames[0]?.line, 5);
      const scopes = await connection.call<Scopes>('scopes', {
        debugId, stopId: thread.stopId, frameRef: stack.frames[0].frameRef,
      });
      const variablesRef = scopes.scopes.find(scope => scope.variablesRef)?.variablesRef;
      assert.ok(variablesRef);
      const denied = await connection.call<{ code: string; message: string; retryable: boolean }>('variables', {
        debugId, stopId: thread.stopId, variablesRef,
      }, true);
      assert.strictEqual(denied.code, 'ACCESS_DENIED');
      assert.strictEqual(denied.retryable, false);
      assert.match(denied.message, /onecdev\.mcp\.debugVariablesAccess/);
      await stopSession(connection, debugId, 'denied-only-stop');
      debugId = undefined;
      assert.ok(await waitUntil(() => standProcesses(stand).length === 0, 15000),
        `Остались процессы стенда: ${JSON.stringify(standProcesses(stand).map(item => [item.ProcessId, item.Name]))}`);
      assert.deepStrictEqual(sourceSnapshot(stand.workspace), snapshot);
      assertNoSecrets(harness);
    } finally {
      await setVariablesAccess(previousAccess);
      if (connection && debugId) {
        try { await connection.call('stop', { debugId, requestId: 'cleanup-stop' }); } catch { /* сеанс уже завершён */ }
      }
      if (connection) { await connection.close().catch(() => undefined); }
      await harness.dispose();
      cleanupStandProcesses(stand);
    }
  });

  test('совместная работа с ручной отладкой: занятая база, handoff, закрытие MCP, ручной Stop', async function () {
    assert.ok(ctx);
    const stand = ctx;
    const snapshot = sourceSnapshot(stand.workspace);
    const harness = await createHarness();
    const commonFile = stand.moduleFile;
    const userBreakpoints = [5, 7].map(line =>
      new vscode.SourceBreakpoint(new vscode.Location(vscode.Uri.file(commonFile), new vscode.Position(line - 1, 0))));
    vscode.debug.addBreakpoints(userBreakpoints);
    const activeEditorDescriptor = Object.getOwnPropertyDescriptor(vscode.window, 'activeTextEditor');
    const originalPick = vscode.window.showQuickPick;
    const originalInfo = vscode.window.showInformationMessage;
    const originalError = vscode.window.showErrorMessage;
    const notices: string[] = [];
    let manualSession: vscode.DebugSession | undefined;
    let connectionA: Connection | undefined;
    let connectionB: Connection | undefined;
    let debugId: string | undefined;
    try {
      Object.defineProperty(vscode.window, 'activeTextEditor', { configurable: true, value: undefined });
      manualSession = await harness.controller.start({ interactive: true });
      assert.ok(manualSession, 'Ручной сеанс не запустился');
      const manual = harness.controller.getManualSession(manualSession.id);
      assert.ok(manual);
      assert.ok(await waitUntil(() => manual.state.snapshot().state === 'stopped', 30000),
        `Ручной сеанс не остановился на пользовательской точке: ${JSON.stringify(manual.state.snapshot())}`);
      const firstStop = manual.state.snapshot().threads.find(thread => thread.stopId);
      assert.ok(firstStop?.stopId);
      const firstFrame = await manualSession.customRequest('stackTrace', { threadId: firstStop.threadId }) as {
        stackFrames: { line: number; source?: { path?: string } }[];
      };
      assert.ok(samePath(firstFrame.stackFrames[0]?.source?.path, commonFile));
      assert.strictEqual(firstFrame.stackFrames[0]?.line, 5);

      connectionA = await harness.connect('manual-a');
      const capabilities = await connectionA.call<{ modes: string[]; attach: boolean; handoff: boolean }>(
        'capabilities', { configuration: CONFIGURATION });
      assert.deepStrictEqual(capabilities.modes, ['launch']);
      const busyStart = await connectionA.call<Status>('start', {
        configuration: CONFIGURATION, requestId: 'manual-busy', mode: 'launch',
        breakpoints: [{ configuration: CONFIGURATION, path: COMMON_MODULE, lines: [5] }],
      });
      const busyFailed = await waitForState(connectionA, busyStart, 'failed');
      assert.strictEqual(busyFailed.state, 'failed');
      assert.strictEqual(harness.controller.getManualSession(manualSession.id), manual);
      assert.strictEqual(manual.state.snapshot().state, 'stopped');
      const clientPids = clientProcesses(stand).map(item => item.ProcessId);
      assert.ok(clientPids.length > 0, 'Не найден клиент 1С ручного сеанса');

      const handoffCapabilities = await connectionA.call<{ handoffRequest?: { code: string; expiresInSeconds: number } }>(
        'capabilities', { configuration: CONFIGURATION, requestHandoff: true });
      assert.ok(handoffCapabilities.handoffRequest);
      assert.match(handoffCapabilities.handoffRequest.code, /^[A-HJ-NP-Z2-9]{8}$/);
      assert.strictEqual(handoffCapabilities.handoffRequest.expiresInSeconds, 300);
      vscode.window.showQuickPick = ((items: readonly unknown[]) =>
        Promise.resolve(items[0])) as unknown as typeof vscode.window.showQuickPick;
      vscode.window.showInformationMessage = (message: string) => { notices.push(message); return Promise.resolve(undefined); };
      vscode.window.showErrorMessage = (message: string) => { notices.push(message); return Promise.resolve(undefined); };
      await harness.controller.handOffToAgent();
      assert.ok(!notices.some(message => message.includes('Не удалось передать')), notices.join('\n'));
      const handed = await connectionA.call<Status>('status', { debugId: manualSession.id });
      assert.strictEqual(handed.origin, 'handoff');
      assert.strictEqual(handed.state, 'stopped');
      assert.strictEqual(handed.access, 'denied');
      const handThread = stoppedThread(handed);
      assert.strictEqual(handThread.stopId, firstStop.stopId);

      const setAgentPoint = await connectionA.call<Status>('set_breakpoints', {
        debugId: manualSession.id, requestId: 'handoff-bp', configuration: CONFIGURATION, path: COMMON_MODULE, lines: [6],
      });
      assert.deepStrictEqual(setAgentPoint.breakpoints.map(point => point.requestedLine), [6]);
      await manualSession.customRequest('continue', { threadId: handThread.threadId, singleThread: false });
      assert.ok(await waitUntil(() => {
        const status = manual.state.snapshot();
        return status.state === 'stopped' && status.threads.some(thread => thread.stopId && thread.stopId !== firstStop.stopId);
      }, 20000), `Ручной сеанс не остановился на точке агента: ${JSON.stringify(manual.state.snapshot())}`);
      const agentStop = manual.state.snapshot().threads.find(thread => thread.stopId);
      assert.ok(agentStop?.stopId);
      const agentFrame = await manualSession.customRequest('stackTrace', { threadId: agentStop.threadId }) as {
        stackFrames: { line: number; source?: { path?: string } }[];
      };
      assert.ok(samePath(agentFrame.stackFrames[0]?.source?.path, commonFile));
      assert.strictEqual(agentFrame.stackFrames[0]?.line, 6);

      const beforeCloseClients = clientProcesses(stand).map(item => item.ProcessId);
      assert.ok(beforeCloseClients.length > 0);
      const closingConnection = connectionA;
      connectionA = undefined;
      await closingConnection.transport.terminateSession();
      await closingConnection.client.close();
      assert.ok(await waitUntil(() => harness.logs.some(line =>
        line.includes('Переданный сеанс остаётся под управлением VS Code')), 10000), harness.logs.slice(-20).join('\n'));
      assert.strictEqual(harness.controller.getManualSession(manualSession.id), manual);
      assert.strictEqual(manual.state.snapshot().state, 'stopped');
      assert.ok(beforeCloseClients.every(processAlive), 'Закрытие MCP завершило клиент 1С ручного сеанса');
      assert.ok(harness.logs.every(line => !line.includes('Не удалось восстановить точки пользователя')));

      await manualSession.customRequest('continue', { threadId: agentStop.threadId, singleThread: false });
      assert.ok(await waitUntil(() => {
        const status = manual.state.snapshot();
        return status.state === 'stopped' && status.threads.some(thread => thread.stopId && thread.stopId !== agentStop.stopId);
      }, 20000), `Пользовательская точка не восстановлена: ${JSON.stringify(manual.state.snapshot())}`);
      const restoredStop = manual.state.snapshot().threads.find(thread => thread.stopId);
      assert.ok(restoredStop?.stopId);
      const restoredFrame = await manualSession.customRequest('stackTrace', { threadId: restoredStop.threadId }) as {
        stackFrames: { line: number; source?: { path?: string } }[];
      };
      assert.ok(samePath(restoredFrame.stackFrames[0]?.source?.path, commonFile));
      assert.strictEqual(restoredFrame.stackFrames[0]?.line, 7);

      const stoppingManual = manualSession;
      manualSession = undefined;
      await harness.controller.stop(stoppingManual);
      assert.ok(await waitUntil(() => harness.controller.getManualSession(stoppingManual.id) === undefined, 10000));
      assert.ok(await waitUntil(() => standProcesses(stand).length === 0, 15000),
        `После ручного Stop остались процессы: ${JSON.stringify(standProcesses(stand).map(item => [item.ProcessId, item.Name]))}`);

      connectionB = await harness.connect('manual-b');
      const restarted = await connectionB.call<Status>('start', {
        configuration: CONFIGURATION, requestId: 'after-manual-stop', mode: 'launch',
        breakpoints: [{ configuration: CONFIGURATION, path: COMMON_MODULE, lines: [5] }],
      });
      debugId = restarted.debugId;
      const restartedStopped = await waitForState(connectionB, restarted, 'stopped');
      const restartedThread = stoppedThread(restartedStopped);
      const restartedStack = await connectionB.call<Stack>('stack', {
        debugId, threadId: restartedThread.threadId, stopId: restartedThread.stopId,
      });
      assert.strictEqual(restartedStack.frames[0]?.path, COMMON_MODULE);
      assert.strictEqual(restartedStack.frames[0]?.line, 5);
      await stopSession(connectionB, debugId, 'stop-after-manual');
      debugId = undefined;
      assert.ok(await waitUntil(() => standProcesses(stand).length === 0, 15000),
        `Остались процессы стенда: ${JSON.stringify(standProcesses(stand).map(item => [item.ProcessId, item.Name]))}`);
      assert.deepStrictEqual(sourceSnapshot(stand.workspace), snapshot, 'Совместный сеанс изменил файлы workspace');
      assertNoSecrets(harness);
    } finally {
      if (manualSession) {
        const stopping = manualSession;
        try { await harness.controller.stop(stopping); } catch { /* остановка уже могла завершиться */ }
      }
      if (connectionA) { await connectionA.close().catch(() => undefined); }
      if (connectionB && debugId) {
        try { await connectionB.call('stop', { debugId, requestId: 'cleanup-stop' }); } catch { /* сеанс уже завершён */ }
      }
      if (connectionB) { await connectionB.close().catch(() => undefined); }
      vscode.window.showQuickPick = originalPick;
      vscode.window.showInformationMessage = originalInfo;
      vscode.window.showErrorMessage = originalError;
      if (activeEditorDescriptor) { Object.defineProperty(vscode.window, 'activeTextEditor', activeEditorDescriptor); }
      try { vscode.debug.removeBreakpoints(userBreakpoints); } catch { /* список точек уже мог очиститься */ }
      await harness.dispose();
      cleanupStandProcesses(stand);
    }
  });
});
