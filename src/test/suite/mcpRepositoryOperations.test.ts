import * as assert from 'assert';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { setTimeout as delay } from 'timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolResultSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import * as vscode from 'vscode';
import type { SecretStore } from '../../infra/ai/AiSecretStorage';
import { buildHashSnapshot, buildScopeKey, computeFileHash, loadHashCache, saveHashCache } from '../../infra/cache/HashCache';
import { loadFileStatIndex } from '../../infra/cache/FileStatIndex';
import { ProjectSecretStorage } from '../../infra/environment/ProjectSecretStorage';
import { pathKey } from '../../infra/fs/PathKey';
import { UnloadedChangesScanner } from '../../infra/cache/UnloadedChangesScanner';
import { ConfigurationOperationGuard } from '../../infra/process/ConfigurationOperationGuard';
import { RepositoryService } from '../../infra/repository/RepositoryService';
import { buildPendingRepositoryDir, type FullUpdatePendingView } from '../../infra/repository/RepositoryFullUpdatePending';
import type { FullUpdateMetrics } from '../../infra/repository/RepositoryFullUpdateMetrics';
import type { RepositoryFullUpdateConflict } from '../../ui/commands/repository/RepositoryFullUpdate';
import { decodeLogFile, type RepositoryCliResult } from '../../ui/commands/repository/RepositoryCommandRunner';
import type { MergeDiffPair, NotificationAction } from '../../ui/commands/repository/RepositoryFileSyncDialogs';
import { DEFAULT_REPOSITORY_FILE_SYNC_DEPS } from '../../ui/commands/repository/RepositoryFileSyncShared';
import { McpMetadataPathService } from '../../ui/mcp/McpMetadataPathService';
import { McpMutationGate } from '../../ui/mcp/registration/McpMutationGate';
import type { McpCommandServices, McpRegistrationDeps } from '../../ui/mcp/registration/McpRegistrationDeps';
import { registerRepositoryOperations } from '../../ui/mcp/registration/McpRepositoryOperations';
import { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';
import { bumpConfigDumpInfoVersion } from './support/configDumpInfoFixture';
import { createPartialDumpFixture } from './support/partialDumpFixture';
import { createLockWorkspace, EXAMPLE_CF_221, lockFixturePath, PARTIAL_LOCKS_ROOT, scenarioFixturePath } from './support/repositoryLockFixtures';

const CATALOG = 'Справочники.Контрагенты';
const FORM = `${CATALOG}.Форма.ФормаЭлемента`;
const TEMPLATE = `${CATALOG}.Макет.ЗагрузкаИзФайла`;
const OWNER_XML = 'Catalogs/Контрагенты.xml';
const ROOT = 'Конфигурация';

interface OperationOutput {
  outcome: string;
  recursive: boolean;
  units: string[];
  changedFiles: string[];
  conflicts: string[];
  warnings: string[];
  messages: string[];
}

interface FullUpdateOutput extends OperationOutput {
  fullUpdate?: true;
  deletedFiles?: string[];
  conflictDetails?: RepositoryFullUpdateConflict[];
  pending?: FullUpdatePendingView;
  staleReasons?: string[];
  backupDir?: string;
  databaseUpdated?: boolean;
  fileSyncCompleted?: boolean;
  locksResumed?: boolean;
  metrics?: FullUpdateMetrics;
}

suite('MCP-операции хранилища (#191)', function () {
  this.timeout(30000);
  let workspace: Awaited<ReturnType<typeof createLockWorkspace>>;
  let tree: MetadataTreeProvider;
  let gate: McpMutationGate;
  let guard: ConfigurationOperationGuard;
  let sync: boolean;
  let confirm: boolean | undefined;
  let request: AbortController;
  let cancelWhileConfirming: boolean;
  let cliResult: RepositoryCliResult;
  let dump: ReturnType<typeof createPartialDumpFixture>;
  let calls: { command: string; flags: string[]; objects: string }[];
  let prompts: string[];
  let notificationActions: NotificationAction[];
  let openedDiffs: MergeDiffPair[];
  let chooseConflictCalls: unknown[];
  let markChangedCalls: string[][];
  let cleanCalls: string[][];
  let dirtyPaths: string[];
  let fullDump: { dir: string; dispose: () => void } | undefined;
  let dumpDisposed: number;
  let fullDumpDirs: string[];
  let registration: McpRegistrationDeps;
  let repositoryDeps: NonNullable<Parameters<typeof registerRepositoryOperations>[2]>;
  let beforeCli: () => Promise<void>;
  let beforeConfirmation: () => Promise<void>;
  let onRefresh: () => void;
  let handlers: Map<string, (args: Record<string, unknown>, extra: { signal: AbortSignal }) => Promise<CallToolResult>>;

  setup(async () => {
    workspace = await createLockWorkspace({ repoPath: lockFixturePath('8.5.1'), repoUser: 'Admin', repoPassword: '' });
    const { configRoot, workspaceRoot, service, target } = workspace;
    service.setConnected(target, true);
    const uri = vscode.Uri.file(workspaceRoot);
    tree = new MetadataTreeProvider([{ rootPath: configRoot, kind: 'cf' }], uri, path.join(workspaceRoot, 'test-cache'));
    guard = new ConfigurationOperationGuard();
    markChangedCalls = [];
    cleanCalls = [];
    dirtyPaths = [];
    fullDump = undefined;
    dumpDisposed = 0;
    fullDumpDirs = [];
    const services = {
      repositoryService: service,
      treeProvider: tree,
      configurationOperationGuard: guard,
      workspaceFolder: { uri, index: 0, name: 'test' },
      outputChannel: { appendLine: () => undefined },
      suppressConfigurationReloadForFiles: () => undefined,
      markChangedConfigurationByFiles: (files: string[]) => { markChangedCalls.push([...files]); },
      markConfigurationsClean: (roots: string[]) => { cleanCalls.push([...roots]); },
      assertProjectWriteTarget: () => undefined,
      refreshActionsView: () => onRefresh(),
      reloadEntries: () => Promise.resolve(),
    } as unknown as McpCommandServices;
    gate = new McpMutationGate(services);
    handlers = new Map();
    calls = [];
    prompts = [];
    notificationActions = [];
    openedDiffs = [];
    chooseConflictCalls = [];
    beforeCli = () => Promise.resolve();
    beforeConfirmation = () => Promise.resolve();
    onRefresh = () => undefined;
    sync = false;
    confirm = undefined;
    request = new AbortController();
    cancelWhileConfirming = false;
    cliResult = { status: 'done' };
    dump = createPartialDumpFixture(EXAMPLE_CF_221, target.displayName);
    const server = {
      registerTool: (name: string, _schema: unknown, handler: (args: Record<string, unknown>, extra: { signal: AbortSignal }) => Promise<CallToolResult>) => {
        handlers.set(name, handler);
      },
    };
    registration = {
      services, paths: new McpMetadataPathService(tree), gate,
    } as McpRegistrationDeps;
    repositoryDeps = {
      flow: {
        ...DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
        runRepositoryCli: async ({ command, extraArgs }) => {
          assert.strictEqual(guard.isBusy, true);
          const objectsIndex = extraArgs.indexOf('-ObjectsFile');
          const objects = objectsIndex >= 0 ? fs.readFileSync(extraArgs[objectsIndex + 1], 'utf-8') : '';
          calls.push({ command, flags: extraArgs, objects });
          await beforeCli();
          return cliResult;
        },
        dumpToTemp: (target, request, services) => {
          if (request.mode === 'full' && fullDump) {
            assert.strictEqual(guard.isBusy, true);
            return Promise.resolve({ ok: true, dir: fullDump.dir, dispose: fullDump.dispose });
          }
          return dump.dumpToTemp(target, request, services);
        },
        chooseConflictResolution: (summary) => {
          chooseConflictCalls.push(summary);
          return Promise.resolve('skip');
        },
        notifyInfo: (_message, actions) => {
          assert.strictEqual(guard.isBusy, false);
          notificationActions.push(...actions ?? []);
        },
        openDiffs: (pairs) => {
          openedDiffs.push(...pairs);
          return Promise.resolve();
        },
        getDirtyFilePaths: () => dirtyPaths,
        isFileSyncEnabled: () => sync,
        now: () => new Date(Date.now() + 3_600_000),
      },
      confirmOperation: async (message, button) => {
        assert.strictEqual(guard.isBusy, false);
        assert.strictEqual(calls.length, 0);
        prompts.push(message);
        if (cancelWhileConfirming) {
          request.abort();
        }
        await beforeConfirmation();
        return confirm ?? button === 'Захватить';
      },
    };
    registerRepositoryOperations(server as never, registration, repositoryDeps);
  });

  teardown(() => {
    fullDumpDirs.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
    dump.disposeAll();
    tree.dispose();
    workspace.dispose();
  });

  function saveBaseline(): string {
    const key = buildScopeKey(workspace.target.configKind, workspace.target.configRoot, workspace.target.extensionName ?? '');
    saveHashCache(workspace.workspaceRoot, buildHashSnapshot(key, workspace.configRoot));
    return key;
  }

  function setFullDump(mutate?: (dir: string) => void): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-mcp-full-dump-'));
    fullDumpDirs.push(dir);
    fs.cpSync(EXAMPLE_CF_221, dir, { recursive: true });
    mutate?.(dir);
    dumpDisposed = 0;
    fullDump = {
      dir,
      dispose: () => {
        dumpDisposed += 1;
        fs.rmSync(dir, { recursive: true, force: true });
      },
    };
    return dir;
  }

  function append(filePath: string, text: string): void {
    fs.appendFileSync(filePath, text, 'utf-8');
  }

  function bumpDumpUnit(dir: string, metadataName: string): void {
    const infoPath = path.join(dir, 'ConfigDumpInfo.xml');
    fs.writeFileSync(
      infoPath,
      bumpConfigDumpInfoVersion(fs.readFileSync(infoPath, 'utf-8'), metadataName, 'versions-mcp-full'),
      'utf-8'
    );
  }

  const REL_MOD = 'Catalogs/Валюты.xml';
  const REL_SILENT = 'Catalogs/Банки.xml';
  const REL_ADD = 'Catalogs/Валюты/Ext/Локальный.bsl';
  const REL_DEL = 'Catalogs/Валюты/Ext/Help.xml';
  const REL_BIN = 'Ext/ParentConfigurations.bin';

  /** Собственные захваты фикстуры уже в локальном состоянии: иначе resume забрал бы старую версию объекта. */
  function markAdminLocksOwn(): void {
    for (const fullName of ['Справочник.Контрагенты', 'Справочник.Контрагенты.Форма.ФормаСписка', 'Справочник.Валюты']) {
      workspace.service.lockState.applyLock(workspace.target, { anchor: fullName, members: [fullName], mode: 'object' });
    }
  }

  function setupConflictScenario(options: { dirty?: boolean } = {}): { key: string; local: { mod: string }; dumpDir: string } {
    markAdminLocksOwn();
    const key = saveBaseline();
    append(path.join(workspace.configRoot, REL_MOD), '\n<!-- Локальная правка -->');
    fs.writeFileSync(path.join(workspace.configRoot, REL_ADD), '// добавлен локально\r\n', 'utf-8');
    fs.rmSync(path.join(workspace.configRoot, REL_DEL), { force: true });
    fs.appendFileSync(path.join(workspace.configRoot, REL_BIN), Buffer.from([1, 2, 3]));
    if (options.dirty) {
      dirtyPaths = [path.join(workspace.configRoot, REL_MOD)];
    }
    const dumpDir = setFullDump((dir) => {
      append(path.join(dir, REL_MOD), '\n<!-- Версия хранилища -->');
      append(path.join(dir, REL_SILENT), '\n<!-- Версия хранилища -->');
      append(path.join(dir, REL_DEL), '\n<!-- Версия хранилища -->');
      fs.appendFileSync(path.join(dir, REL_BIN), Buffer.from([4, 5, 6]));
      bumpDumpUnit(dir, 'Catalog.Валюты');
      bumpDumpUnit(dir, 'Catalog.Банки');
    });
    return { key, local: { mod: fs.readFileSync(path.join(workspace.configRoot, REL_MOD), 'utf-8') }, dumpDir };
  }

  function pendingSessionDir(id: string): string {
    return path.dirname(buildPendingRepositoryDir(workspace.workspaceRoot, workspace.target, id));
  }

  async function invoke(tool: string, args: Record<string, unknown>): Promise<CallToolResult> {
    const call = handlers.get(`onecdev_repository_${tool}`);
    assert.ok(call);
    return await call(args, { signal: request.signal });
  }

  function textOf(result: CallToolResult): string {
    const first = result.content[0];
    assert.strictEqual(first.type, 'text');
    return first.text;
  }

  async function ok<T = OperationOutput>(tool: string, args: Record<string, unknown>): Promise<T> {
    return operationResult(await invoke(tool, args)) as T;
  }

  function assertNoUi(): void {
    assert.deepStrictEqual(prompts, [], 'confirmOperation не должен вызываться');
    assert.deepStrictEqual(openedDiffs, [], 'openDiffs не должен вызываться');
    assert.deepStrictEqual(notificationActions, [], 'уведомления с кнопками не должны вызываться');
    assert.deepStrictEqual(chooseConflictCalls, [], 'диалог конфликтов не должен вызываться');
  }

  function operationResult(result: CallToolResult): unknown {
    assert.notStrictEqual(result.isError, true, textOf(result));
    return JSON.parse(textOf(result)) as unknown;
  }

  async function invokeHttp<T = OperationOutput>(client: Client, tool: string, args: Record<string, unknown>): Promise<T> {
    const result = await client.callTool({ name: `onecdev_repository_${tool}`, arguments: args });
    return operationResult(CallToolResultSchema.parse(result)) as T;
  }

  async function withHttpClients(testRun: (connect: () => Promise<Client>) => Promise<void>): Promise<void> {
    const sessions = new Map<string, StreamableHTTPServerTransport>();
    const clients: Client[] = [];
    const httpServer = http.createServer((req, res) => {
      void (async () => {
        const sessionId = req.headers['mcp-session-id'];
        if (typeof sessionId === 'string') {
          const transport = sessions.get(sessionId);
          assert.ok(transport);
          await transport.handleRequest(req, res);
          return;
        }
        const server = new McpServer({ name: 'onecdev', version: 'test' });
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => String(sessions.size + 1),
          onsessioninitialized: (id) => { sessions.set(id, transport); },
        });
        registerRepositoryOperations(server, registration, repositoryDeps);
        await server.connect(transport);
        await transport.handleRequest(req, res);
      })().catch((error: unknown) => { res.destroy(error instanceof Error ? error : undefined); });
    });
    await new Promise<void>((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(0, '127.0.0.1', resolve);
    });
    try {
      const address = httpServer.address();
      assert.ok(address && typeof address !== 'string');
      const endpoint = new URL(`http://127.0.0.1:${String(address.port)}/mcp`);
      await testRun(async () => {
        const client = new Client({ name: 'onecdev-repository-test', version: 'test' });
        clients.push(client);
        await client.connect(new StreamableHTTPClientTransport(endpoint));
        return client;
      });
    } finally {
      await Promise.all(clients.map((client) => client.close()));
      await Promise.all([...sessions.values()].map((transport) => transport.close()));
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      });
    }
  }

  test('Streamable HTTP возвращает результат захвата и освобождения в одной сессии (#284)', async () => {
    beforeConfirmation = () => delay(150);
    beforeCli = () => delay(150);
    const args = { path: CATALOG };
    await withHttpClients(async (connect) => {
      const client = await connect();
      for (const [tool, state] of [['lock', 'own'], ['unlock', 'free']]) {
        const result = await invokeHttp(client, tool, args);
        assert.strictEqual(result.outcome, 'done');
        const status = await invokeHttp<{ items: { state: string }[] }>(client, 'status', args);
        assert.strictEqual(status.items[0].state, state);
      }
      assert.strictEqual(prompts.length, 1);
      assert.strictEqual(calls.length, 2);
    });
  });

  test('Streamable HTTP уточняет состояние после обрыва при освобождении (#284)', async () => {
    const args = { path: 'Справочники.Товары' };
    workspace.service.setLocked(workspace.target, ['Справочник.Товары'], true);
    const finished = new Promise<void>((resolve) => { onRefresh = resolve; });
    await withHttpClients(async (connect) => {
      const client = await connect();
      beforeCli = () => client.close();
      await assert.rejects(client.callTool({ name: 'onecdev_repository_unlock', arguments: args }), /Connection closed/);
      await finished;
      const reconnected = await connect();
      const status = await invokeHttp<{ items: { state: string }[]; warnings: string[] }>(
        reconnected, 'status', { ...args, refresh: true },
      );
      assert.strictEqual(status.items[0].state, 'free');
      assert.deepStrictEqual(status.warnings, []);
      assert.strictEqual(calls.length, 1);
    });
  });

  async function rejects(tool: string, args: Record<string, unknown>, expected: RegExp): Promise<void> {
    const result = await invoke(tool, args);
    assert.strictEqual(result.isError, true);
    assert.match(textOf(result), expected);
  }

  for (const [canonical, unit] of [
    [CATALOG, 'Справочник.Контрагенты'],
    [FORM, 'Справочник.Контрагенты.Форма.ФормаЭлемента'],
    [TEMPLATE, 'Справочник.Контрагенты.Макет.ЗагрузкаИзФайла'],
    [ROOT, ROOT],
  ]) {
    test(`захват, статус и освобождение: ${canonical}`, async () => {
      const xml = path.join(workspace.configRoot, OWNER_XML);
      const args = { path: canonical, ...(canonical === FORM ? { recursive: true } : {}) };
      if (canonical === CATALOG) {
        assert.throws(() => { gate.assertMetadataEditable(xml); }, /не захвачен/);
      }
      const locked = await ok('lock', args);
      assert.strictEqual(locked.outcome, 'done');
      assert.strictEqual(locked.recursive, false);
      assert.deepStrictEqual(locked.units, [unit]);
      assert.ok(calls[0].flags.includes('-Revised'));
      assert.deepStrictEqual(dump.calls, []);
      assert.deepStrictEqual(notificationActions, []);
      if (canonical === CATALOG) {
        gate.assertMetadataEditable(xml);
      }
      const status = await ok<{ items: { state: string }[] }>('status', { path: [canonical] });
      assert.strictEqual(status.items[0].state, 'own');
      const unlocked = await ok('unlock', args);
      assert.strictEqual(unlocked.outcome, 'done');
      assert.deepStrictEqual(unlocked.units, [unit]);
      assert.ok(!calls[1].flags.includes('-Force'));
      const free = await ok<{ items: { state: string }[] }>('status', args);
      assert.strictEqual(free.items[0].state, 'free');
    });
  }

  test('явный force освобождения передаётся Конфигуратору, серверный отказ возвращается в ответе', async () => {
    cliResult = { status: 'failed', message: 'объект изменён в базе' };
    const response = await ok('unlock', { path: CATALOG, force: true });
    assert.ok(calls[0].flags.includes('-Force'));
    assert.strictEqual(response.outcome, 'failed');
    assert.match(response.warnings.join('\n'), /объект изменён в базе/);
  });

  test('неканонический путь, часть объекта и отключённое хранилище отклоняются', async () => {
    await rejects('lock', { path: 'Catalog.Контрагенты' }, /Catalog/);
    await rejects('update', { path: `${CATALOG}.ИНН` }, /не является единицей/);
    workspace.service.setConnected(workspace.target, false);
    await rejects('status', { path: CATALOG }, /нет активного подключения/);
    assert.deepStrictEqual(calls, []);
    assert.deepStrictEqual(prompts, []);
  });

  test('запись не запускается, если XML из индекса исчез или больше не описывает единицу', async () => {
    await ok('status', { path: FORM });
    const file = path.join(workspace.configRoot, OWNER_XML);
    fs.writeFileSync(file, '<сломанный XML>');
    await rejects('lock', { path: FORM }, /полное имя объекта хранилища/);
    fs.unlinkSync(file);
    await rejects('lock', { path: FORM }, /определить конфигурацию/);
    assert.deepStrictEqual(calls, []);
  });

  test('занятый guard возвращает имя операции до вопроса пользователю', async () => {
    const lease = guard.tryAcquire('Импорт конфигурации');
    assert.ok(lease);
    try {
      for (const tool of ['update', 'lock']) {
        const result = await ok(tool, { path: ROOT });
        assert.strictEqual(result.outcome, 'busy');
        assert.match(result.messages.join('\n'), /Импорт конфигурации/);
      }
      assert.deepStrictEqual(prompts, []);
      assert.deepStrictEqual(calls, []);
    } finally {
      lease.release();
    }
  });

  test('отклонение подтверждения получения блокирует вызов Конфигуратора', async () => {
    const result = await ok('update', { path: ROOT, recursive: true });
    assert.strictEqual(result.outcome, 'cancelled');
    assert.match(prompts[0], /с подчинёнными объектами.*актуальная версия/);
    assert.deepStrictEqual(calls, []);
  });

  for (const canonical of [CATALOG, ROOT]) {
    test(`повторный одиночный захват ${canonical} не вызывает Конфигуратор с -Revised`, async () => {
      await ok('lock', { path: canonical });
      const repeated = await ok('lock', { path: canonical });
      assert.strictEqual(repeated.outcome, 'done');
      assert.match(repeated.messages.join('\n'), /уже захвачен/);
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(prompts.length, 1);
    });
  }

  test('рекурсивный захват требует подтверждения до вызова Конфигуратора', async () => {
    confirm = false;
    const cancelled = await ok('lock', { path: ROOT, recursive: true });
    assert.strictEqual(cancelled.outcome, 'cancelled');
    assert.match(prompts[0], /Захватить.*с подчинёнными объектами/);
    assert.strictEqual(calls.length, 0);
    confirm = true;
    const locked = await ok('lock', { path: ROOT, recursive: true });
    assert.strictEqual(locked.outcome, 'done');
    assert.match(calls[0].objects, /includeChildObjects="true"/);
  });

  test('захват объекта своего пользователя вне проекта требует подтверждения', async () => {
    confirm = false;
    await ok('status', { path: CATALOG, refresh: true });
    const cancelled = await ok('lock', { path: CATALOG });
    assert.strictEqual(cancelled.outcome, 'cancelled');
    assert.match(prompts[0], /Захватить.*может заменить/);
    assert.deepStrictEqual(calls, []);
  });

  test('после подтверждённого освобождения статус свободный, повторный захват требует подтверждения', async () => {
    confirm = false;
    const args = { path: 'Справочники.Товары' };
    workspace.service.setLocked(workspace.target, ['Справочник.Товары'], true);
    const status = await ok<{ items: { state: string }[] }>('status', { ...args, refresh: true });
    assert.strictEqual(status.items[0].state, 'free');
    const cancelled = await ok('lock', args);
    assert.strictEqual(cancelled.outcome, 'cancelled');
    assert.strictEqual(calls.length, 0);
  });

  test('захват требует подтверждения даже при свободном статусе в локальном кэше', async () => {
    confirm = false;
    const args = { path: CATALOG };
    const cached = await ok<{ items: { state: string }[] }>('status', args);
    assert.strictEqual(cached.items[0].state, 'free');
    const result = await ok('lock', args);
    assert.strictEqual(result.outcome, 'cancelled');
    assert.match(prompts[0], /Захватить.*может заменить/);
    assert.strictEqual(calls.length, 0);
    const refreshed = await ok<{ items: { state: string }[] }>('status', { ...args, refresh: true });
    assert.strictEqual(refreshed.items[0].state, 'own-elsewhere');
  });

  for (const tool of ['update', 'lock']) {
    test(`отменённый MCP-запрос ${tool} не запускается после подтверждения в редакторе`, async () => {
      confirm = true;
      cancelWhileConfirming = true;
      const result = await ok(tool, { path: ROOT, recursive: true });
      assert.strictEqual(result.outcome, 'cancelled');
      const lock = await ok('lock', { path: CATALOG });
      assert.strictEqual(lock.outcome, 'cancelled');
      assert.strictEqual(prompts.length, 1);
      assert.deepStrictEqual(calls, []);
    });
  }

  for (const conflict of [false, true]) {
    test(`получение указанной версии, конфликт файлов: ${String(conflict)}`, async () => {
      sync = true;
      confirm = true;
      const file = path.join(workspace.configRoot, OWNER_XML);
      const original = fs.readFileSync(file, 'utf-8');
      fs.writeFileSync(file, original + '\n');
      const scopeKey = buildScopeKey('cf', workspace.configRoot, '');
      saveHashCache(workspace.workspaceRoot, {
        schemaVersion: 1, scopeKey, generatedAt: '',
        files: { [OWNER_XML]: conflict ? 'хеш предыдущей версии' : computeFileHash(file) },
      });
      const result = await ok('update', { path: CATALOG, version: 9 });
      assert.strictEqual(result.outcome, 'done');
      assert.match(prompts[0], /версия 9/);
      assert.deepStrictEqual(calls[0].flags.slice(-3), ['-Version', '9', '-Force']);
      assert.strictEqual(calls[0].command, 'repository-update');
      assert.ok(dump.calls.length > 0);
      assert.deepStrictEqual(result.conflicts, conflict ? [OWNER_XML] : []);
      assert.deepStrictEqual(result.changedFiles, conflict ? [] : [file]);
      assert.deepStrictEqual(notificationActions, []);
      assert.strictEqual(fs.readFileSync(file, 'utf-8'), conflict ? original + '\n' : original);
    });
  }

  test('после захвата сравнивает конфликтующий файл с выгрузкой и синхронизирует чистые файлы', async () => {
    sync = true;
    const file = path.join(workspace.configRoot, OWNER_XML);
    const moduleRel = 'Catalogs/Контрагенты/Ext/ObjectModule.bsl';
    const moduleFile = path.join(workspace.configRoot, moduleRel);
    const receivedXml = fs.readFileSync(file);
    const receivedModule = fs.readFileSync(moduleFile);
    const localXml = fs.readFileSync(file, 'utf-8') + '\n';
    fs.writeFileSync(file, localXml);
    fs.appendFileSync(moduleFile, '\n');
    saveHashCache(workspace.workspaceRoot, {
      schemaVersion: 1, scopeKey: buildScopeKey('cf', workspace.configRoot, ''), generatedAt: '',
      files: { [OWNER_XML]: 'хеш предыдущей версии', [moduleRel]: computeFileHash(moduleFile) },
    });

    const result = await ok('lock', { path: CATALOG });

    assert.strictEqual(result.outcome, 'done');
    assert.deepStrictEqual(result.units, ['Справочник.Контрагенты']);
    assert.deepStrictEqual(result.conflicts, [OWNER_XML]);
    assert.deepStrictEqual(result.changedFiles, [moduleFile]);
    assert.deepStrictEqual(fs.readFileSync(moduleFile), receivedModule);
    assert.match(result.warnings.join('\n'), /получены в базу/);
    assert.match(result.warnings.join('\n'), /Сравнить.*в уведомлении редактора/);
    assert.deepStrictEqual(notificationActions.map(({ label }) => label), ['Сравнить']);
    assert.strictEqual(openedDiffs.length, 0);
    notificationActions[0].run();
    assert.strictEqual(openedDiffs.length, 1);
    const [pair] = openedDiffs;
    assert.strictEqual(pair.local, file);
    assert.strictEqual(pair.projectSide, 'local');
    assert.deepStrictEqual(fs.readFileSync(pair.repository), receivedXml);
    assert.strictEqual(fs.readFileSync(file, 'utf-8'), localXml);
    assert.strictEqual(calls.length, 1);
  });

  test('при частичном рекурсивном захвате сравнение исключает отказанную форму', async () => {
    sync = true;
    const ownerRel = 'Catalogs/ПричиныВозврата.xml';
    const formRel = 'Catalogs/ПричиныВозврата/Forms/ФормаЭлемента/Ext/Form/Module.bsl';
    for (const rel of [ownerRel, formRel]) {
      fs.appendFileSync(path.join(workspace.configRoot, rel), '\n');
    }
    const log = scenarioFixturePath(PARTIAL_LOCKS_ROOT, '8.5.1', 'lock-recursive-subordinate-refused.out.txt');
    cliResult = { status: 'failed', message: 'Ошибка захвата объектов в хранилище', output: decodeLogFile(fs.readFileSync(log)) };

    const result = await ok('lock', { path: 'Справочники.ПричиныВозврата', recursive: true });

    assert.strictEqual(result.outcome, 'done');
    assert.deepStrictEqual(result.units, ['Справочник.ПричиныВозврата']);
    assert.deepStrictEqual(result.conflicts, [ownerRel]);
    assert.match(result.warnings.join('\n'), /захвачены частично/);
    assert.deepStrictEqual(notificationActions.map(({ label }) => label), ['Сравнить']);
    notificationActions[0].run();
    assert.deepStrictEqual(openedDiffs.map(({ local }) => local), [path.join(workspace.configRoot, ownerRel)]);
  });

  for (const rollbackFiles of [undefined, true]) {
    test(`захват сохраняет конфликтующую правку, откат при освобождении: ${String(rollbackFiles)}`, async () => {
      sync = true;
      const file = path.join(workspace.configRoot, OWNER_XML);
      const original = fs.readFileSync(file, 'utf-8');
      fs.writeFileSync(file, original + '\n');
      const scopeKey = buildScopeKey('cf', workspace.configRoot, '');
      saveHashCache(workspace.workspaceRoot, {
        schemaVersion: 1, scopeKey, generatedAt: '',
        files: { [OWNER_XML]: 'хеш предыдущей версии' },
      });
      const locked = await ok('lock', { path: CATALOG });
      assert.deepStrictEqual(locked.conflicts, [OWNER_XML]);
      assert.strictEqual(fs.readFileSync(file, 'utf-8'), original + '\n');
      const [compare] = notificationActions;
      assert.strictEqual(compare.label, 'Сравнить');
      const unlocked = await ok('unlock', { path: CATALOG, rollbackFiles });
      assert.deepStrictEqual(unlocked.changedFiles, rollbackFiles ? [file] : []);
      assert.strictEqual(fs.readFileSync(file, 'utf-8'), rollbackFiles ? original : original + '\n');
      compare.run();
      assert.deepStrictEqual(openedDiffs.map(({ writable }) => writable), [false]);
    });
  }

  test('обновление статусов читает реальное файловое хранилище один раз для набора путей', async () => {
    const result = await ok<{ items: { state: string }[]; warnings: string[] }>('status', { path: [ROOT, CATALOG], refresh: true });
    assert.deepStrictEqual(result.items.map(({ state }) => state), ['foreign', 'own-elsewhere']);
    assert.deepStrictEqual(result.warnings, []);
    assert.deepStrictEqual(calls, []);
  });

  test('обновление статусов возвращает причину ошибки чтения', async () => {
    fs.unlinkSync(path.join(workspace.configRoot, 'ConfigDumpInfo.xml'));
    await rejects('status', { path: ROOT, refresh: true }, /Нет ConfigDumpInfo.xml/);
  });

  test('два одновременных обновления одной цели возвращают одинаковый статус без предупреждений', async () => {
    const args = { path: ROOT, refresh: true };
    const results = await Promise.all([
      ok<{ items: { state: string }[]; warnings: string[] }>('status', args),
      ok<{ items: { state: string }[]; warnings: string[] }>('status', args),
    ]);
    assert.deepStrictEqual(results[0], results[1]);
    assert.deepStrictEqual(results[0].warnings, []);
    assert.strictEqual(results[0].items[0].state, 'foreign');
  });

  test('full: true на корне: без подтверждения и UI, применяет silent-файлы и обновляет кэши', async () => {
    markAdminLocksOwn();
    const key = saveBaseline();
    const deletedRel = 'Catalogs/Валюты/Ext/ManagerModule.bsl';
    const dumpDir = setFullDump((dir) => {
      append(path.join(dir, REL_MOD), '\n<!-- Версия хранилища -->');
      fs.writeFileSync(path.join(dir, 'Ext', 'НовыйМодуль.bsl'), '// новый модуль\r\n', 'utf-8');
      fs.rmSync(path.join(dir, deletedRel), { force: true });
      bumpDumpUnit(dir, 'Catalog.Валюты');
    });
    const dumpModHash = computeFileHash(path.join(dumpDir, REL_MOD));

    const result = await ok<FullUpdateOutput>('update', { path: ROOT, full: true });

    assert.strictEqual(result.outcome, 'done');
    assert.strictEqual(result.fullUpdate, true);
    assert.strictEqual(result.recursive, false);
    assert.deepStrictEqual(result.units, []);
    assert.deepStrictEqual(result.conflicts, []);
    assert.strictEqual(result.pending, undefined);
    assert.strictEqual(result.conflictDetails, undefined);
    assert.strictEqual(result.databaseUpdated, true);
    assert.strictEqual(result.fileSyncCompleted, true);
    assert.strictEqual(result.locksResumed, true);
    const metrics = result.metrics;
    assert.ok(metrics);
    assert.ok(metrics.walkedProjectFiles > 0);
    assert.ok(metrics.walkedDumpFiles > 0);
    assert.ok(metrics.totalDurationMs >= 0);
    for (const phase of [
      'update-database', 'dump', 'plan', 'project-scan', 'dump-hash',
      'apply', 'caches', 'snapshots', 'metadata', 'navigator', 'locks',
    ]) {
      assert.strictEqual(typeof metrics.phases[phase as keyof typeof metrics.phases], 'number', `нет фазы ${phase}`);
    }
    assert.ok(result.backupDir);
    assertNoUi();
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].command, 'repository-update');
    assert.ok(calls[0].flags.some((flag) => flag.toLowerCase() === '-force'));
    assert.ok(!calls[0].flags.includes('-ObjectsFile'));
    assert.ok(!calls[0].flags.includes('-Revised'));
    assert.strictEqual(dumpDisposed, 1);
    assert.strictEqual(fs.existsSync(dumpDir), false);

    assert.ok(fs.readFileSync(path.join(workspace.configRoot, REL_MOD), 'utf-8').endsWith('<!-- Версия хранилища -->'));
    assert.strictEqual(fs.readFileSync(path.join(workspace.configRoot, 'Ext', 'НовыйМодуль.bsl'), 'utf-8'), '// новый модуль\r\n');
    assert.strictEqual(fs.existsSync(path.join(workspace.configRoot, deletedRel)), false);
    assert.ok(result.changedFiles.includes(path.join(workspace.configRoot, REL_MOD)));
    assert.deepStrictEqual(result.deletedFiles, [path.join(workspace.configRoot, deletedRel)]);
    assert.strictEqual(loadHashCache(workspace.workspaceRoot, key).files[REL_MOD], dumpModHash);
    assert.strictEqual(loadHashCache(workspace.workspaceRoot, key).files[deletedRel], undefined);
    assert.strictEqual(loadFileStatIndex(workspace.workspaceRoot, key).files[REL_MOD].hash, dumpModHash);
    assert.ok(cleanCalls.some((roots) => roots.includes(workspace.configRoot)));
    assert.ok(result.messages.some((message) => message.includes('обновлена из хранилища')));
    assert.deepStrictEqual(result.warnings, []);
  });

  test('full: true при конфликтах возвращает pending и conflictDetails, применяя silent-часть', async () => {
    const { dumpDir } = setupConflictScenario();
    const dumpModHash = computeFileHash(path.join(dumpDir, REL_MOD));

    const result = await ok<FullUpdateOutput>('update', {
      path: ROOT,
      full: true,
      configuration: workspace.configRoot,
    });

    assert.strictEqual(result.outcome, 'conflict');
    assert.strictEqual(result.fullUpdate, true);
    assert.strictEqual(result.databaseUpdated, true);
    assert.strictEqual(result.fileSyncCompleted, false);
    assert.strictEqual(result.locksResumed, false);
    assertNoUi();
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(dumpDisposed, 1);
    assert.strictEqual(fs.existsSync(dumpDir), false);
    assert.deepStrictEqual(
      [...result.conflicts].sort(),
      [REL_MOD, REL_ADD, REL_DEL, REL_BIN].sort()
    );
    const details = result.conflictDetails ?? [];
    const byPath = new Map(details.map((detail) => [detail.path, detail]));
    const mod = byPath.get(REL_MOD);
    assert.ok(mod);
    assert.strictEqual(mod.kind, 'modified');
    assert.strictEqual(mod.binary, false);
    assert.strictEqual(mod.dirty, false);
    assert.strictEqual(mod.hasBaseline, true);
    assert.strictEqual(mod.localHash, computeFileHash(path.join(workspace.configRoot, REL_MOD)));
    assert.strictEqual(mod.repositoryHash, dumpModHash);
    assert.ok(mod.baseHash);
    assert.deepStrictEqual(mod.options, ['compare', 'replace', 'keep-local']);
    assert.strictEqual(mod.comparison.local.path, path.join(workspace.configRoot, REL_MOD));
    assert.strictEqual(mod.comparison.local.exists, true);
    assert.strictEqual(mod.comparison.local.hash, mod.localHash);
    assert.strictEqual(mod.comparison.repository.exists, true);
    assert.strictEqual(mod.comparison.repository.hash, mod.repositoryHash);

    const added = byPath.get(REL_ADD);
    assert.ok(added);
    assert.strictEqual(added.kind, 'added');
    assert.strictEqual(added.repositoryHash, null);
    assert.strictEqual(added.baseHash, null);
    assert.strictEqual(added.hasBaseline, false);
    assert.strictEqual(added.comparison.repository.exists, false);

    const deleted = byPath.get(REL_DEL);
    assert.ok(deleted);
    assert.strictEqual(deleted.kind, 'deleted');
    assert.strictEqual(deleted.localHash, null);
    assert.strictEqual(deleted.comparison.local.exists, false);
    assert.strictEqual(deleted.comparison.repository.exists, true);

    const binary = byPath.get(REL_BIN);
    assert.ok(binary);
    assert.strictEqual(binary.binary, true);

    const pending = result.pending;
    assert.ok(pending);
    const repositoryDir = buildPendingRepositoryDir(workspace.workspaceRoot, workspace.target, pending.id);
    assert.strictEqual(pathKey(mod.comparison.repository.path), pathKey(path.join(repositoryDir, REL_MOD)));
    assert.strictEqual(pending.conflictCount, 4);
    assert.deepStrictEqual(pending.options, ['compare', 'replace', 'keep-local']);
    assert.strictEqual(pending.nextCall.tool, 'onecdev_repository_update');
    assert.strictEqual(pending.nextCall.arguments.path, ROOT);
    assert.strictEqual(pending.nextCall.arguments.configuration, workspace.configRoot);
    assert.strictEqual(pending.nextCall.arguments.full, true);
    assert.strictEqual(pending.nextCall.arguments.pendingId, pending.id);
    assert.strictEqual(pending.nextCall.arguments.resolution, 'replace');
    assert.ok(fs.existsSync(path.join(repositoryDir, REL_MOD)));
    assert.strictEqual(fs.existsSync(path.join(repositoryDir, REL_ADD)), false);
    assert.ok(fs.existsSync(path.join(path.dirname(repositoryDir), 'pending.json')));

    assert.ok(fs.readFileSync(path.join(repositoryDir, REL_MOD), 'utf-8').endsWith('<!-- Версия хранилища -->'));
    assert.ok(fs.readFileSync(path.join(workspace.configRoot, REL_SILENT), 'utf-8').endsWith('<!-- Версия хранилища -->'));
    assert.ok(fs.readFileSync(path.join(workspace.configRoot, REL_MOD), 'utf-8').endsWith('<!-- Локальная правка -->'));
    assert.ok(fs.existsSync(path.join(workspace.configRoot, REL_ADD)));
    assert.strictEqual(fs.existsSync(path.join(workspace.configRoot, REL_DEL)), false);
    assert.strictEqual(loadHashCache(workspace.workspaceRoot, buildScopeKey('cf', workspace.configRoot, '')).files[REL_MOD], dumpModHash);
    assert.strictEqual(loadFileStatIndex(workspace.workspaceRoot, buildScopeKey('cf', workspace.configRoot, '')).files[REL_MOD].hash, mod.localHash);
    const scanner = new UnloadedChangesScanner(workspace.workspaceRoot, () => Date.now() + 10_000);
    const changes = await scanner.scan({ kind: 'cf', rootPath: workspace.configRoot });
    assert.ok(changes.changed.has(REL_MOD));
    assert.ok(changes.changed.has(REL_ADD));
    assert.ok(!changes.changed.has(REL_SILENT));
  });

  test('продолжение full-обновления: replace применяет выгрузку, сохраняет бэкапы и удаляет pending', async () => {
    const { key, dumpDir } = setupConflictScenario();
    const dumpModHash = computeFileHash(path.join(dumpDir, REL_MOD));
    const dumpDelHash = computeFileHash(path.join(dumpDir, REL_DEL));
    const dumpBinHash = computeFileHash(path.join(dumpDir, REL_BIN));
    const conflict = await ok<FullUpdateOutput>('update', { path: ROOT, full: true });
    assert.strictEqual(conflict.outcome, 'conflict');
    const pendingId = conflict.pending?.id;
    assert.ok(pendingId);
    const localModBefore = fs.readFileSync(path.join(workspace.configRoot, REL_MOD), 'utf-8');
    const sessionDir = pendingSessionDir(pendingId);

    const result = await ok<FullUpdateOutput>('update', {
      path: ROOT,
      full: true,
      pendingId,
      resolution: 'replace',
    });

    assert.strictEqual(result.outcome, 'done');
    assert.strictEqual(result.fullUpdate, true);
    assert.ok(!('pending' in result));
    assert.deepStrictEqual(result.conflicts, []);
    assert.ok(!('conflictDetails' in result));
    assert.strictEqual(result.databaseUpdated, true);
    assert.strictEqual(result.fileSyncCompleted, true);
    assert.strictEqual(result.locksResumed, true);
    assertNoUi();
    assert.strictEqual(calls.length, 1);
    assert.ok(result.backupDir);
    assert.strictEqual(fs.readFileSync(path.join(result.backupDir, REL_MOD), 'utf-8'), localModBefore);
    assert.strictEqual(fs.readFileSync(path.join(result.backupDir, REL_ADD), 'utf-8'), '// добавлен локально\r\n');
    assert.ok(fs.existsSync(path.join(workspace.configRoot, REL_DEL)));
    assert.ok(fs.readFileSync(path.join(workspace.configRoot, REL_MOD), 'utf-8').endsWith('<!-- Версия хранилища -->'));
    assert.ok(fs.readFileSync(path.join(workspace.configRoot, REL_DEL), 'utf-8').endsWith('<!-- Версия хранилища -->'));
    assert.strictEqual(fs.existsSync(path.join(workspace.configRoot, REL_ADD)), false);
    assert.ok(fs.readFileSync(path.join(workspace.configRoot, REL_BIN)).includes(Buffer.from([4, 5, 6])));
    assert.ok(result.changedFiles.includes(path.join(workspace.configRoot, REL_MOD)));
    assert.ok(result.deletedFiles?.includes(path.join(workspace.configRoot, REL_ADD)));
    assert.strictEqual(fs.existsSync(sessionDir), false);
    assert.strictEqual(loadHashCache(workspace.workspaceRoot, key).files[REL_MOD], dumpModHash);
    const stat = loadFileStatIndex(workspace.workspaceRoot, key);
    assert.strictEqual(stat.files[REL_MOD].hash, dumpModHash);
    assert.strictEqual(stat.files[REL_DEL].hash, dumpDelHash);
    assert.strictEqual(stat.files[REL_BIN].hash, dumpBinHash);
    assert.strictEqual(stat.files[REL_BIN].baselineHash, dumpBinHash, 'неподдерживаемый файл сохраняет baseline после записи');
    assert.ok(!(REL_ADD in stat.files));
    assert.ok(cleanCalls.some((roots) => roots.includes(workspace.configRoot)));
  });

  test('продолжение full-обновления: compare применяет выгрузку без окон сравнения', async () => {
    setupConflictScenario();
    const conflict = await ok<FullUpdateOutput>('update', { path: ROOT, full: true });
    const pendingId = conflict.pending?.id;
    assert.ok(pendingId);
    const localModBefore = fs.readFileSync(path.join(workspace.configRoot, REL_MOD), 'utf-8');

    const result = await ok<FullUpdateOutput>('update', {
      path: ROOT,
      full: true,
      pendingId,
      resolution: 'compare',
    });

    assert.strictEqual(result.outcome, 'done');
    assert.strictEqual(result.fileSyncCompleted, true);
    assertNoUi();
    assert.ok(result.backupDir);
    assert.strictEqual(fs.readFileSync(path.join(result.backupDir, REL_MOD), 'utf-8'), localModBefore);
    assert.ok(fs.readFileSync(path.join(workspace.configRoot, REL_MOD), 'utf-8').endsWith('<!-- Версия хранилища -->'));
    assert.ok(!('pending' in result));
  });

  test('продолжение full-обновления: keep-local оставляет локальные файлы и копии выгрузки даже при dirty', async () => {
    const { key, dumpDir } = setupConflictScenario({ dirty: true });
    const dumpModHash = computeFileHash(path.join(dumpDir, REL_MOD));
    const dumpBinHash = computeFileHash(path.join(dumpDir, REL_BIN));
    const conflict = await ok<FullUpdateOutput>('update', { path: ROOT, full: true });
    assert.strictEqual(conflict.outcome, 'conflict');
    assert.strictEqual(conflict.conflictDetails?.find((item) => item.path === REL_MOD)?.dirty, true);
    const pendingId = conflict.pending?.id;
    assert.ok(pendingId);
    const localModBefore = fs.readFileSync(path.join(workspace.configRoot, REL_MOD), 'utf-8');
    const localBinBefore = fs.readFileSync(path.join(workspace.configRoot, REL_BIN));

    const result = await ok<FullUpdateOutput>('update', {
      path: ROOT,
      full: true,
      pendingId,
      resolution: 'keep-local',
    });

    assert.strictEqual(result.outcome, 'done');
    assert.strictEqual(result.fileSyncCompleted, true);
    assertNoUi();
    assert.ok(result.backupDir);
    assert.strictEqual(fs.readFileSync(path.join(workspace.configRoot, REL_MOD), 'utf-8'), localModBefore);
    assert.ok(fs.readFileSync(path.join(result.backupDir, 'repository', REL_MOD), 'utf-8').endsWith('<!-- Версия хранилища -->'));
    assert.ok(fs.readFileSync(path.join(result.backupDir, 'repository', REL_DEL), 'utf-8').endsWith('<!-- Версия хранилища -->'));
    assert.ok(fs.existsSync(path.join(workspace.configRoot, REL_ADD)));
    assert.strictEqual(fs.existsSync(path.join(workspace.configRoot, REL_DEL)), false);
    assert.deepStrictEqual(fs.readFileSync(path.join(workspace.configRoot, REL_BIN)), localBinBefore);
    assert.ok(markChangedCalls.some((files) => files.includes(path.join(workspace.configRoot, REL_MOD))));
    const scanner = new UnloadedChangesScanner(workspace.workspaceRoot, () => Date.now() + 10_000);
    const changes = await scanner.scan({ kind: 'cf', rootPath: workspace.configRoot });
    assert.ok(changes.changed.has(REL_MOD));
    assert.ok(changes.changed.has(REL_ADD));
    assert.strictEqual(loadHashCache(workspace.workspaceRoot, key).files[REL_MOD], dumpModHash);
    const statAfterKeepLocal = loadFileStatIndex(workspace.workspaceRoot, key);
    assert.strictEqual(statAfterKeepLocal.files[REL_MOD].hash, computeFileHash(path.join(workspace.configRoot, REL_MOD)));
    assert.strictEqual(statAfterKeepLocal.files[REL_BIN].hash, computeFileHash(path.join(workspace.configRoot, REL_BIN)));
    assert.strictEqual(statAfterKeepLocal.files[REL_BIN].baselineHash, dumpBinHash, 'keep-local сохраняет baseline выгрузки');
    assert.ok(!('pending' in result));
  });

  test('продолжение full-обновления: stale без записи при изменении файла, Configuration.xml, TTL и dirty', async () => {
    const scenarios: {
      name: string;
      mutate: (pendingId: string) => void;
      choice: 'replace' | 'compare' | 'keep-local';
      expected: RegExp;
    }[] = [
      {
        name: 'конфликтный файл изменён',
        mutate: () => append(path.join(workspace.configRoot, REL_MOD), '\n<!-- между вызовами -->'),
        choice: 'replace',
        expected: /Валюты\.xml/,
      },
      {
        name: 'Configuration.xml изменён',
        mutate: () => append(path.join(workspace.configRoot, 'Configuration.xml'), '\n'),
        choice: 'replace',
        expected: /Configuration\.xml/,
      },
      {
        name: 'ConfigDumpInfo.xml изменён',
        mutate: () => append(path.join(workspace.configRoot, 'ConfigDumpInfo.xml'), '\n'),
        choice: 'compare',
        expected: /ConfigDumpInfo\.xml/,
      },
      {
        name: 'TTL истёк',
        mutate: (pendingId) => {
          const jsonPath = path.join(pendingSessionDir(pendingId), 'pending.json');
          const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf-8')) as Record<string, unknown>;
          parsed.createdAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
          fs.writeFileSync(jsonPath, JSON.stringify(parsed), 'utf-8');
        },
        choice: 'replace',
        expected: /истёк/i,
      },
    ];
    for (const scenario of scenarios) {
      const { local } = setupConflictScenario();
      const conflict = await ok<FullUpdateOutput>('update', { path: ROOT, full: true });
      assert.strictEqual(conflict.outcome, 'conflict', scenario.name);
      const pendingId = conflict.pending?.id;
      assert.ok(pendingId, scenario.name);
      scenario.mutate(pendingId);
      const modBefore = fs.readFileSync(path.join(workspace.configRoot, REL_MOD), 'utf-8');
      const result = await ok<FullUpdateOutput>('update', {
        path: ROOT,
        full: true,
        pendingId,
        resolution: scenario.choice,
      });
      assert.strictEqual(result.outcome, 'stale', scenario.name);
      assert.ok(
        result.staleReasons?.some((reason) => scenario.expected.test(reason)),
        `${scenario.name}: ${result.staleReasons?.join('; ') ?? ''}`
      );
      assert.ok(!('pending' in result));
      assertNoUi();
      assert.ok(fs.readFileSync(path.join(workspace.configRoot, REL_MOD), 'utf-8').startsWith(local.mod) || scenario.name !== 'конфликтный файл изменён');
      assert.ok(fs.existsSync(pendingSessionDir(pendingId)), scenario.name);
      assert.strictEqual(fs.readFileSync(path.join(workspace.configRoot, REL_MOD), 'utf-8').length >= modBefore.length, true);
    }

    setupConflictScenario({ dirty: true });
    const dirtyConflict = await ok<FullUpdateOutput>('update', { path: ROOT, full: true });
    assert.strictEqual(dirtyConflict.outcome, 'conflict');
    const dirtyPendingId = dirtyConflict.pending?.id;
    assert.ok(dirtyPendingId);
    const dirtyResult = await ok<FullUpdateOutput>('update', {
      path: ROOT,
      full: true,
      pendingId: dirtyPendingId,
      resolution: 'replace',
    });
    assert.strictEqual(dirtyResult.outcome, 'stale');
    assert.ok(dirtyResult.staleReasons?.some((reason) => /несохранён/i.test(reason)));
    assert.ok(fs.existsSync(pendingSessionDir(dirtyPendingId)));
  });

  test('новый full-update инвалидирует прежний pending; неизвестный pendingId — stale', async () => {
    setupConflictScenario();
    const conflict = await ok<FullUpdateOutput>('update', { path: ROOT, full: true });
    const oldPendingId = conflict.pending?.id;
    assert.ok(oldPendingId);
    assert.ok(fs.existsSync(pendingSessionDir(oldPendingId)));

    for (const rel of [REL_MOD, REL_SILENT, REL_DEL, REL_BIN]) {
      const source = path.join(EXAMPLE_CF_221, rel);
      fs.mkdirSync(path.dirname(path.join(workspace.configRoot, rel)), { recursive: true });
      fs.copyFileSync(source, path.join(workspace.configRoot, rel));
    }
    fs.rmSync(path.join(workspace.configRoot, REL_ADD), { force: true });
    setFullDump();
    const fresh = await ok<FullUpdateOutput>('update', { path: ROOT, full: true });
    assert.strictEqual(fresh.outcome, 'done');
    assert.strictEqual(fs.existsSync(pendingSessionDir(oldPendingId)), false);

    const stale = await ok<FullUpdateOutput>('update', {
      path: ROOT,
      full: true,
      pendingId: oldPendingId,
      resolution: 'replace',
    });
    assert.strictEqual(stale.outcome, 'stale');
    assert.ok(stale.staleReasons?.some((reason) => /не найдена/i.test(reason)));
  });

  test('full: true: busy guard без подтверждения и без вызова Конфигуратора; продолжение тоже busy', async () => {
    const lease = guard.tryAcquire('Импорт конфигурации');
    assert.ok(lease);
    try {
      const busy = await ok<FullUpdateOutput>('update', { path: ROOT, full: true });
      assert.strictEqual(busy.outcome, 'busy');
      assertNoUi();
      assert.deepStrictEqual(calls, []);
      assert.match(busy.messages.join('\n'), /Импорт конфигурации/);
    } finally {
      lease.release();
    }

    setupConflictScenario();
    const conflict = await ok<FullUpdateOutput>('update', { path: ROOT, full: true });
    const pendingId = conflict.pending?.id;
    assert.ok(pendingId);
    const secondLease = guard.tryAcquire('Загрузка');
    assert.ok(secondLease);
    try {
      const busyContinuation = await ok<FullUpdateOutput>('update', {
        path: ROOT,
        full: true,
        pendingId,
        resolution: 'replace',
      });
      assert.strictEqual(busyContinuation.outcome, 'busy');
      assert.strictEqual(busyContinuation.databaseUpdated, false);
      assertNoUi();
      assert.ok(fs.existsSync(pendingSessionDir(pendingId)));
      assert.ok(fs.readFileSync(path.join(workspace.configRoot, REL_MOD), 'utf-8').endsWith('<!-- Локальная правка -->'));
    } finally {
      secondLease.release();
    }
  });

  test('валидация аргументов full/pendingId/resolution возвращает isError', async () => {
    await rejects('update', { path: ROOT, full: true, version: 3 }, /version/);
    await rejects('update', { path: CATALOG, full: true }, /корн/i);
    await rejects('update', { path: ROOT, full: true, pendingId: 'abc' }, /pendingId.*resolution|resolution/i);
    await rejects('update', { path: ROOT, full: true, resolution: 'replace' }, /pendingId.*resolution|resolution/i);
    await rejects('update', { path: ROOT, pendingId: 'abc', resolution: 'replace' }, /full/i);
    await rejects('update', { path: ROOT, full: false, pendingId: 'abc', resolution: 'replace' }, /full/i);
    assertNoUi();
    assert.deepStrictEqual(calls, []);
  });

  test('full: true: отменённый сигнал не запускает операцию; ошибка Конфигуратора возвращает failed', async () => {
    request.abort();
    const cancelled = await ok<FullUpdateOutput>('update', { path: ROOT, full: true });
    assert.strictEqual(cancelled.outcome, 'cancelled');
    assert.deepStrictEqual(cancelled.messages, ['Операция отменена.']);
    assertNoUi();
    assert.deepStrictEqual(calls, []);

    request = new AbortController();
    cliResult = { status: 'failed', message: 'сбой получения' };
    const failed = await ok<FullUpdateOutput>('update', { path: ROOT, full: true });
    assert.strictEqual(failed.outcome, 'failed');
    assert.strictEqual(failed.databaseUpdated, false);
    assert.strictEqual(failed.fileSyncCompleted, false);
    assert.ok(failed.metrics);
    assert.strictEqual(typeof failed.metrics.phases['update-database'], 'number');
    assert.ok(failed.metrics.totalDurationMs >= 0);
    assert.match(failed.warnings.join('\n'), /сбой получения/);
    assertNoUi();
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(dumpDisposed, 0);
  });

  test('full: true: ошибка кэшей даёт предупреждение в структурированном результате', async () => {
    markAdminLocksOwn();
    saveBaseline();
    const cachePath = path.join(workspace.workspaceRoot, '.onecdev', 'cache');
    fs.rmSync(cachePath, { recursive: true, force: true });
    fs.writeFileSync(cachePath, 'не каталог', 'utf-8');
    setFullDump((dir) => {
      fs.writeFileSync(path.join(dir, 'Ext', 'Новый.bsl'), '// новый\r\n', 'utf-8');
    });

    const result = await ok<FullUpdateOutput>('update', { path: ROOT, full: true });

    assert.strictEqual(result.outcome, 'done');
    assert.strictEqual(result.fileSyncCompleted, true);
    assert.match(result.warnings.join('\n'), /не удалось обновить кэши/);
    assertNoUi();
    assert.strictEqual(dumpDisposed, 1);
  });

  test('full: true на корне расширения (EVOLC): успешное обновление без подтверждения и UI', async () => {
    const exampleEvolc = path.resolve(__dirname, '../../../example/2.21/src/cfe/EVOLC');
    const extensionWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-mcp-cfe-'));
    const configRoot = path.join(extensionWorkspace, 'src', 'cfe', 'EVOLC');
    const dumpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-mcp-cfe-dump-'));
    let extensionTree: MetadataTreeProvider | undefined;
    try {
      fs.mkdirSync(path.dirname(configRoot), { recursive: true });
      fs.cpSync(exampleEvolc, configRoot, { recursive: true });
      fs.cpSync(exampleEvolc, dumpDir, { recursive: true });
      fs.mkdirSync(path.join(dumpDir, 'Ext'), { recursive: true });
      fs.writeFileSync(path.join(dumpDir, 'Ext', 'Новый.bsl'), '// новый модуль расширения\r\n', 'utf-8');
      const secrets = new Map<string, string>();
      const secretStore: SecretStore = {
        get: (key) => Promise.resolve(secrets.get(key)),
        store: (key, value) => { secrets.set(key, value); return Promise.resolve(); },
        delete: (key) => { secrets.delete(key); return Promise.resolve(); },
      };
      const extensionService = new RepositoryService(extensionWorkspace, new ProjectSecretStorage(secretStore, extensionWorkspace));
      const extensionTarget = extensionService.resolveTargetByConfigRoot(configRoot);
      assert.ok(extensionTarget);
      await extensionService.saveBinding(extensionTarget, {
        repoPath: lockFixturePath('8.5.1'),
        repoUser: 'Admin',
        repoPassword: '',
      });
      extensionService.setConnected(extensionTarget, true);
      const uri = vscode.Uri.file(extensionWorkspace);
      extensionTree = new MetadataTreeProvider([{ rootPath: configRoot, kind: 'cfe' }], uri, path.join(extensionWorkspace, 'test-cache'));
      const extensionGuard = new ConfigurationOperationGuard();
      const outputChannel = { appendLine: () => undefined } as unknown as vscode.OutputChannel;
      const extensionServices = {
        repositoryService: extensionService,
        treeProvider: extensionTree,
        configurationOperationGuard: extensionGuard,
        workspaceFolder: { uri, index: 0, name: 'test' },
        outputChannel,
        projectSecretStorage: {} as unknown as McpCommandServices['projectSecretStorage'],
        supportService: undefined,
        suppressConfigurationReloadForFiles: () => undefined,
        markChangedConfigurationByFiles: () => undefined,
        markConfigurationsClean: () => undefined,
        assertProjectWriteTarget: () => undefined,
        refreshActionsView: () => undefined,
        reloadEntries: () => Promise.resolve(),
      } as unknown as McpCommandServices;
      const extensionGate = new McpMutationGate(extensionServices);
      let confirmCalls = 0;
      let uiCalls = 0;
      let disposed = 0;
      const extensionHandlers = new Map<string, (args: Record<string, unknown>, extra: { signal: AbortSignal }) => Promise<CallToolResult>>();
      const localServer = {
        registerTool: (name: string, _schema: unknown, handler: (args: Record<string, unknown>, extra: { signal: AbortSignal }) => Promise<CallToolResult>) => {
          extensionHandlers.set(name, handler);
        },
      };
      const extensionRegistration = {
        services: extensionServices,
        paths: new McpMetadataPathService(extensionTree),
        gate: extensionGate,
      } as McpRegistrationDeps;
      const extensionRepositoryDeps: NonNullable<Parameters<typeof registerRepositoryOperations>[2]> = {
        flow: {
          ...DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
          runRepositoryCli: ({ extraArgs }) => {
            assert.strictEqual(extensionGuard.isBusy, true);
            assert.ok(extraArgs.some((flag: string) => flag.toLowerCase() === '-force'));
            assert.ok(!extraArgs.includes('-ObjectsFile'));
            assert.ok(!extraArgs.includes('-Revised'));
            return Promise.resolve({ status: 'done' as const });
          },
          dumpToTemp: () => {
            assert.strictEqual(extensionGuard.isBusy, true);
            return Promise.resolve({
              ok: true,
              dir: dumpDir,
              dispose: () => {
                disposed += 1;
                fs.rmSync(dumpDir, { recursive: true, force: true });
              },
            });
          },
          chooseConflictResolution: () => {
            uiCalls += 1;
            return Promise.reject(new Error('диалог конфликтов не должен вызываться'));
          },
          openDiffs: () => {
            uiCalls += 1;
            throw new Error('окна сравнения не должны вызываться');
          },
          notifyInfo: (_message: string, actions?: readonly NotificationAction[]) => {
            if (actions?.length) {
              uiCalls += 1;
            }
          },
          getDirtyFilePaths: () => [],
          now: () => new Date(Date.now() + 3_600_000),
        },
        confirmOperation: () => {
          confirmCalls += 1;
          return Promise.resolve(false);
        },
      };
      registerRepositoryOperations(localServer as never, extensionRegistration, extensionRepositoryDeps);
      const update = extensionHandlers.get('onecdev_repository_update');
      assert.ok(update);

      const response = await update(
        { path: 'Расширение', configuration: configRoot, full: true },
        { signal: new AbortController().signal }
      );

      assert.notStrictEqual(response.isError, true, response.content[0].type === 'text' ? response.content[0].text : '');
      const parsed = JSON.parse((response.content[0] as { text: string }).text) as FullUpdateOutput;
      assert.strictEqual(parsed.outcome, 'done');
      assert.strictEqual(parsed.fullUpdate, true);
      assert.strictEqual(parsed.fileSyncCompleted, true);
      assert.strictEqual(parsed.databaseUpdated, true);
      assert.deepStrictEqual(parsed.conflicts, []);
      assert.strictEqual(confirmCalls, 0);
      assert.strictEqual(uiCalls, 0);
      assert.strictEqual(disposed, 1);
      assert.strictEqual(
        fs.readFileSync(path.join(configRoot, 'Ext', 'Новый.bsl'), 'utf-8'),
        '// новый модуль расширения\r\n'
      );
    } finally {
      extensionTree?.dispose();
      fs.rmSync(extensionWorkspace, { recursive: true, force: true });
      fs.rmSync(dumpDir, { recursive: true, force: true });
    }
  });
});
