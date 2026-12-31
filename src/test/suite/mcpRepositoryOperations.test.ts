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
import { getRootLockName } from '../../infra/repository/RepositoryObjectNames';
import type { RepositoryConflictInfo } from '../../infra/repository/RepositoryConflictContract';
import { RepositoryService } from '../../infra/repository/RepositoryService';
import { buildPendingRepositoryDir, type FullUpdatePendingView } from '../../infra/repository/RepositoryFullUpdatePending';
import type { FullUpdateMetrics } from '../../infra/repository/RepositoryFullUpdateMetrics';
import type { RepositoryFullUpdateConflict } from '../../ui/commands/repository/RepositoryFullUpdate';
import { decodeLogFile, type RepositoryCliResult } from '../../ui/commands/repository/RepositoryCommandRunner';
import { DEFAULT_REPOSITORY_DATABASE_SYNC_DEPS } from '../../ui/commands/repository/RepositoryDatabaseSync';
import type { ChangedConfiguration } from '../../infra/fs/ConfigurationChangeDetector';
import type { MergeDiffPair, NotificationAction } from '../../ui/commands/repository/RepositoryFileSyncDialogs';
import { DEFAULT_REPOSITORY_FILE_SYNC_DEPS } from '../../ui/commands/repository/RepositoryFileSyncShared';
import { McpMetadataPathService } from '../../ui/mcp/McpMetadataPathService';
import { McpMutationGate } from '../../ui/mcp/registration/McpMutationGate';
import type { McpCommandServices, McpRegistrationDeps } from '../../ui/mcp/registration/McpRegistrationDeps';
import { registerRepositoryOperations } from '../../ui/mcp/registration/McpRepositoryOperations';
import { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';
import { bumpConfigDumpInfoVersion } from './support/configDumpInfoFixture';
import { createPartialDumpFixture } from './support/partialDumpFixture';
import { createLockWorkspace, EXAMPLE_CF_220, lockFixturePath, PARTIAL_LOCKS_ROOT, scenarioFixturePath } from './support/repositoryLockFixtures';
import { UiInteractionGuard } from './support/uiInteractionGuard';

const CATALOG = 'Справочники.Контрагенты';
const FORM = `${CATALOG}.Форма.ФормаЭлемента`;
const TEMPLATE = `${CATALOG}.Макет.ЗагрузкаИзФайла`;
const OWNER_XML = 'Catalogs/Контрагенты.xml';
const ROOT = 'Конфигурация';

interface DecisionOutput {
  kind: string;
  reason: string;
  message: string;
  options: string[];
  required: boolean;
  data?: Record<string, unknown>;
  continueWith?: { tool: string; arguments: Record<string, unknown> };
}

interface OperationOutput {
  outcome: string;
  recursive: boolean;
  units: string[];
  changedFiles: string[];
  conflicts: string[];
  conflictDetails: RepositoryConflictInfo[];
  warnings: string[];
  messages: string[];
  decision?: DecisionOutput;
  completed?: string[];
  replay?: boolean;
}

interface FullUpdateOutput extends Omit<OperationOutput, 'conflictDetails'> {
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

suite('MCP-операции хранилища (#191, #315)', function () {
  this.timeout(30000);
  let workspace: Awaited<ReturnType<typeof createLockWorkspace>>;
  let tree: MetadataTreeProvider;
  let gate: McpMutationGate;
  let guard: ConfigurationOperationGuard;
  let uiGuard: UiInteractionGuard;
  let sync: boolean;
  let request: AbortController;
  let cliResult: RepositoryCliResult;
  let dump: ReturnType<typeof createPartialDumpFixture>;
  let calls: { command: string; flags: string[]; objects: string; externalProgress?: boolean }[];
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
  let prompts: string[];
  let notificationActions: NotificationAction[];
  let onRefresh: () => void;
  let changedConfigurations: ChangedConfiguration[];
  let getChangedConfigurations: () => ChangedConfiguration[];
  let updateBeforeCommitCalls: { kind: 'cf' | 'cfe'; name: string; showSuccessMessage: boolean; silent: boolean }[];
  let updateBeforeCommitResult: boolean;
  let handlers: Map<string, (
    args: Record<string, unknown>,
    extra: {
      signal: AbortSignal;
      _meta?: { progressToken?: string | number };
      sendNotification?: (notification: unknown) => Promise<void>;
    },
  ) => Promise<CallToolResult>>;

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
    changedConfigurations = [];
    getChangedConfigurations = () => changedConfigurations;
    updateBeforeCommitCalls = [];
    updateBeforeCommitResult = true;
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
      getChangedConfigurations: () => getChangedConfigurations(),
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
    onRefresh = () => undefined;
    sync = false;
    request = new AbortController();
    cliResult = { status: 'done' };
    dump = createPartialDumpFixture(EXAMPLE_CF_220, target.displayName);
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
        runRepositoryCli: async ({ command, extraArgs, externalProgress }) => {
          assert.strictEqual(guard.isBusy, true);
          const objectsIndex = extraArgs.indexOf('-ObjectsFile');
          const objects = objectsIndex >= 0 ? fs.readFileSync(extraArgs[objectsIndex + 1], 'utf-8') : '';
          calls.push({ command, flags: extraArgs, objects, externalProgress });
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
      databaseSyncDeps: {
        ...DEFAULT_REPOSITORY_DATABASE_SYNC_DEPS,
        confirmUpdateBeforeCommit: () => {
          throw new Error('интерактивное подтверждение не должно вызываться в MCP');
        },
        updateMainConfiguration: (name, _root, _ws, _out, _secrets, showSuccessMessage, hooks) => {
          updateBeforeCommitCalls.push({ kind: 'cf', name, showSuccessMessage: showSuccessMessage !== false, silent: hooks?.silent === true });
          assert.strictEqual(guard.isBusy, true);
          return Promise.resolve(updateBeforeCommitResult);
        },
        updateExtension: (name, _root, _ws, _out, _secrets, showSuccessMessage, hooks) => {
          updateBeforeCommitCalls.push({ kind: 'cfe', name, showSuccessMessage: showSuccessMessage !== false, silent: hooks?.silent === true });
          assert.strictEqual(guard.isBusy, true);
          return Promise.resolve(updateBeforeCommitResult);
        },
      },
    };
    uiGuard = new UiInteractionGuard();
    registerRepositoryOperations(server as never, registration, repositoryDeps);
  });

  teardown(() => {
    try {
      uiGuard.assertNoUi();
    } finally {
      uiGuard.dispose();
      fullDumpDirs.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
      dump.disposeAll();
      tree.dispose();
      workspace.dispose();
    }
  });

  function saveBaseline(): string {
    const key = buildScopeKey(workspace.target.configKind, workspace.target.configRoot, workspace.target.extensionName ?? '');
    saveHashCache(workspace.workspaceRoot, buildHashSnapshot(key, workspace.configRoot));
    return key;
  }

  function setFullDump(mutate?: (dir: string) => void): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-mcp-full-dump-'));
    fullDumpDirs.push(dir);
    fs.cpSync(EXAMPLE_CF_220, dir, { recursive: true });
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

  async function invokeHttpWithOptions<T = OperationOutput>(
    client: Client,
    tool: string,
    args: Record<string, unknown>,
    options: NonNullable<Parameters<Client['callTool']>[2]>
  ): Promise<T> {
    const result = await client.callTool({ name: `onecdev_repository_${tool}`, arguments: args }, undefined, options);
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
    beforeCli = () => delay(150);
    const args = { path: CATALOG };
    await withHttpClients(async (connect) => {
      const client = await connect();
      const locked = await invokeHttp(client, 'lock', { ...args, confirm: true });
      assert.strictEqual(locked.outcome, 'done');
      const unlock = await invokeHttp(client, 'unlock', args);
      assert.strictEqual(unlock.outcome, 'done');
      const status = await invokeHttp<{ items: { state: string }[] }>(client, 'status', args);
      assert.strictEqual(status.items[0].state, 'free');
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
      assert.strictEqual(status.warnings.length, 1);
      assert.match(status.warnings[0], /собственных захватов вне проекта/);
      assert.strictEqual(calls.length, 1);
    });
  });

  test('Streamable HTTP: длительные lock и unlock удерживают сессию прогрессом (#284)', async () => {
    repositoryDeps.progressIntervalMs = 50;
    beforeCli = () => delay(700);
    const args = { path: CATALOG };
    const xml = path.join(workspace.configRoot, OWNER_XML);
    await withHttpClients(async (connect) => {
      const client = await connect();
      const progress: number[] = [];
      const options = {
        timeout: 400,
        resetTimeoutOnProgress: true,
        onprogress: (event: { progress: number }) => { progress.push(event.progress); },
      };
      const locked = await invokeHttpWithOptions(client, 'lock', { ...args, confirm: true }, options);
      assert.strictEqual(locked.outcome, 'done');
      gate.assertMetadataEditable(xml);
      assert.ok(progress.length >= 2);
      assert.ok(progress.every((value, index) => index === 0 || value > progress[index - 1]));
      const unlocked = await invokeHttpWithOptions(client, 'unlock', args, options);
      assert.strictEqual(unlocked.outcome, 'done');
      const status = await invokeHttp<{ items: { state: string }[] }>(client, 'status', args);
      assert.strictEqual(status.items[0].state, 'free');
      assert.strictEqual(calls.length, 2);
    });
  });

  test('Streamable HTTP: прогресс с интервалом по умолчанию не мешает короткой операции (#284)', async () => {
    const args = { path: CATALOG };
    beforeCli = () => delay(20);
    await withHttpClients(async (connect) => {
      const client = await connect();
      const locked = await invokeHttpWithOptions(
        client, 'lock', { ...args, confirm: true }, { onprogress: () => undefined },
      );
      assert.strictEqual(locked.outcome, 'done');
      assert.strictEqual(calls.length, 1);
    });
  });

  test('Ошибка отправки прогресса не прерывает освобождение захвата (#284)', async () => {
    const args = { path: 'Справочники.Товары' };
    workspace.service.setLocked(workspace.target, ['Справочник.Товары'], true);
    repositoryDeps.progressIntervalMs = 5;
    beforeCli = () => delay(30);
    const handler = handlers.get('onecdev_repository_unlock');
    assert.ok(handler);
    const result = await handler(args, {
      signal: request.signal,
      _meta: { progressToken: 'progress-1' },
      sendNotification: () => Promise.reject(new Error('connection closed')),
    });
    const unlocked = operationResult(result) as OperationOutput;
    assert.strictEqual(unlocked.outcome, 'done');
    assert.strictEqual(calls.length, 1);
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
    test(`захват с confirm, статус и освобождение: ${canonical}`, async () => {
      const xml = path.join(workspace.configRoot, OWNER_XML);
      const args = { path: canonical, ...(canonical === FORM ? { recursive: true } : {}) };
      if (canonical === CATALOG) {
        assert.throws(() => { gate.assertMetadataEditable(xml); }, /не захвачен/);
      }
      const locked = await ok('lock', { ...args, confirm: true });
      assert.strictEqual(locked.outcome, 'done');
      assert.strictEqual(locked.recursive, false);
      assert.deepStrictEqual(locked.units, [unit]);
      assert.ok(calls[0].flags.includes('-Revised'));
      assert.strictEqual(calls[0].externalProgress, true);
      assert.deepStrictEqual(dump.calls, []);
      assert.deepStrictEqual(openedDiffs, []);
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

  test('lock без confirm возвращает decision-required без запуска Конфигуратора и побочных эффектов', async () => {
    const result = await ok('lock', { path: CATALOG });

    assert.strictEqual(result.outcome, 'decision-required');
    assert.deepStrictEqual(calls, []);
    assert.deepStrictEqual(result.units, []);
    const { decision } = result;
    assert.ok(decision);
    assert.strictEqual(decision.kind, 'confirmation');
    assert.strictEqual(decision.reason, 'confirmation-required');
    assert.deepStrictEqual(decision.options, ['confirm', 'cancel']);
    assert.strictEqual(decision.required, true);
    assert.deepStrictEqual(decision.continueWith, {
      tool: 'onecdev_repository_lock',
      arguments: { path: CATALOG, confirm: true },
    });
    assert.strictEqual(workspace.service.getLockInfo(workspace.target, 'Справочник.Контрагенты').state, 'free');
  });

  test('lock без confirm с configuration сохраняет выбор проекта в continueWith', async () => {
    const result = await ok('lock', { path: CATALOG, configuration: 'ТорговыйУчет' });
    assert.strictEqual(result.outcome, 'decision-required');
    assert.ok(result.decision);
    assert.deepStrictEqual(result.decision.continueWith, {
      tool: 'onecdev_repository_lock',
      arguments: { path: CATALOG, configuration: 'ТорговыйУчет', confirm: true },
    });
  });

  test('lock с confirm запускает Конфигуратор и захватывает единицу', async () => {
    const result = await ok('lock', { path: CATALOG, confirm: true });
    assert.strictEqual(result.outcome, 'done');
    assert.deepStrictEqual(result.units, ['Справочник.Контрагенты']);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(result.decision, undefined);
  });

  test('явный force освобождения передаётся Конфигуратору, серверный отказ возвращается в ответе', async () => {
    cliResult = { status: 'failed', message: 'объект изменён в базе' };
    const response = await ok('unlock', { path: CATALOG, force: true });
    assert.ok(calls[0].flags.includes('-Force'));
    assert.strictEqual(response.outcome, 'failed');
    assert.match(response.warnings.join('\n'), /объект изменён в базе/);
  });

  test('неканонический путь, часть объекта и отключённое хранилище отклоняются', async () => {
    await rejects('lock', { path: 'Catalog.Контрагенты', confirm: true }, /Catalog/);
    await rejects('update', { path: `${CATALOG}.ИНН` }, /не является единицей/);
    workspace.service.setConnected(workspace.target, false);
    await rejects('status', { path: CATALOG }, /нет активного подключения/);
    await rejects('lock', { path: CATALOG, confirm: true }, /нет активного подключения/);
    assert.deepStrictEqual(calls, []);
  });

  test('запись не запускается, если XML из индекса исчез или больше не описывает единицу', async () => {
    await ok('status', { path: FORM });
    const file = path.join(workspace.configRoot, OWNER_XML);
    fs.writeFileSync(file, '<сломанный XML>');
    await rejects('lock', { path: FORM, confirm: true }, /полное имя объекта хранилища/);
    fs.unlinkSync(file);
    await rejects('lock', { path: FORM, confirm: true }, /определить конфигурацию/);
    assert.deepStrictEqual(calls, []);
  });

  test('занятый guard возвращает имя операции до принятия решения о подтверждении', async () => {
    const lease = guard.tryAcquire('Импорт конфигурации');
    assert.ok(lease);
    try {
      for (const [tool, args] of [['update', { path: ROOT }], ['lock', { path: ROOT }]] as const) {
        const result = await ok(tool, args);
        assert.strictEqual(result.outcome, 'busy');
        assert.match(result.messages.join('\n'), /Импорт конфигурации/);
        assert.strictEqual(result.decision, undefined);
      }
      assert.deepStrictEqual(calls, []);
    } finally {
      lease.release();
    }
  });

  for (const canonical of [CATALOG, ROOT]) {
    test(`повторный одиночный захват ${canonical} идемпотентен и не требует подтверждения и Конфигуратора`, async () => {
      await ok('lock', { path: canonical, confirm: true });
      const repeated = await ok('lock', { path: canonical });
      assert.strictEqual(repeated.outcome, 'done');
      assert.match(repeated.messages.join('\n'), /уже захвачен/);
      assert.strictEqual(repeated.decision, undefined);
      assert.strictEqual(calls.length, 1);
    });
  }

  test('рекурсивный захват требует confirm до вызова Конфигуратора', async () => {
    const pending = await ok('lock', { path: ROOT, recursive: true });
    assert.strictEqual(pending.outcome, 'decision-required');
    assert.ok(pending.decision);
    assert.strictEqual(pending.decision.kind, 'confirmation');
    assert.match(pending.decision.message, /Захватить.*с подчинёнными объектами/);
    assert.strictEqual(calls.length, 0);
    const locked = await ok('lock', { path: ROOT, recursive: true, confirm: true });
    assert.strictEqual(locked.outcome, 'done');
    assert.match(calls[0].objects, /includeChildObjects="true"/);
  });

  test('захват объекта своего пользователя вне проекта требует confirm', async () => {
    await ok('status', { path: CATALOG, refresh: true });
    const pending = await ok('lock', { path: CATALOG });
    assert.strictEqual(pending.outcome, 'decision-required');
    assert.match(pending.decision?.message ?? '', /Захватить.*может заменить/);
    assert.deepStrictEqual(calls, []);
  });

  test('после освобождения статус свободный, повторный захват снова требует confirm', async () => {
    const args = { path: 'Справочники.Товары' };
    workspace.service.setLocked(workspace.target, ['Справочник.Товары'], true);
    const status = await ok<{ items: { state: string }[] }>('status', { ...args, refresh: true });
    assert.strictEqual(status.items[0].state, 'free');
    const pending = await ok('lock', args);
    assert.strictEqual(pending.outcome, 'decision-required');
    assert.strictEqual(calls.length, 0);
  });

  test('захват свободной единицы по локальному кэшу всё равно требует confirm', async () => {
    const args = { path: CATALOG };
    const cached = await ok<{ items: { state: string }[] }>('status', args);
    assert.strictEqual(cached.items[0].state, 'free');
    const result = await ok('lock', args);
    assert.strictEqual(result.outcome, 'decision-required');
    assert.match(result.decision?.message ?? '', /Захватить.*может заменить/);
    assert.strictEqual(calls.length, 0);
    const refreshed = await ok<{ items: { state: string }[] }>('status', { ...args, refresh: true });
    assert.strictEqual(refreshed.items[0].state, 'own-elsewhere');
  });

  test('отменённый AbortSignal не запускает CLI и не возвращает решение', async () => {
    request.abort();
    const updated = await ok('update', { path: ROOT, recursive: true });
    assert.strictEqual(updated.outcome, 'cancelled');
    assert.match(updated.messages.join('\n'), /Операция отменена/);
    assert.strictEqual(updated.decision, undefined);
    const locked = await ok('lock', { path: CATALOG, confirm: true });
    assert.strictEqual(locked.outcome, 'cancelled');
    assert.deepStrictEqual(calls, []);
  });

  for (const conflict of [false, true]) {
    test(`получение версии без подтверждения, конфликт файлов: ${String(conflict)}`, async () => {
      sync = true;
      const file = path.join(workspace.configRoot, OWNER_XML);
      const original = fs.readFileSync(file, 'utf-8');
      fs.writeFileSync(file, original + '\n');
      const scopeKey = buildScopeKey('cf', workspace.configRoot, '');
      saveHashCache(workspace.workspaceRoot, {
        schemaVersion: 1, scopeKey, generatedAt: '',
        files: { [OWNER_XML]: conflict ? 'хеш предыдущей версии' : computeFileHash(file) },
      });
      const result = await ok('update', { path: CATALOG, version: 9 });
      assert.strictEqual(result.outcome, conflict ? 'decision-required' : 'done');
      assert.deepStrictEqual(calls[0].flags.slice(-3), ['-Version', '9', '-Force']);
      assert.strictEqual(calls[0].command, 'repository-update');
      assert.ok(dump.calls.length > 0);
      assert.deepStrictEqual(result.conflicts, conflict ? [OWNER_XML] : []);
      assert.deepStrictEqual(result.changedFiles, conflict ? [] : [file]);
      assert.deepStrictEqual(openedDiffs, []);
      assert.strictEqual(fs.readFileSync(file, 'utf-8'), conflict ? `${original}\n` : original);
      if (conflict) {
        assert.strictEqual(result.conflictDetails.length, 1);
        const [info] = result.conflictDetails;
        assert.strictEqual(info.path, OWNER_XML);
        assert.strictEqual(info.kind, 'conflict-write');
        assert.strictEqual(info.localPath, file);
        assert.ok(info.repositoryPath);
        assert.strictEqual(fs.readFileSync(info.repositoryPath, 'utf-8'), original);
        assert.strictEqual(info.localHash, computeFileHash(file));
        assert.strictEqual(info.repositoryHash, computeFileHash(info.repositoryPath));
        assert.strictEqual(info.baseHash, 'хеш предыдущей версии');
        assert.strictEqual(info.writable, false, 'единица при получении не захвачена — файл проекта недоступен для записи.');
        assert.deepStrictEqual(info.options, ['compare', 'replace', 'keep-local']);
        assert.ok(result.decision);
        assert.strictEqual(result.decision.kind, 'conflict-resolution');
        assert.strictEqual(result.decision.reason, 'conflicts-detected');
        assert.deepStrictEqual(result.decision.options, ['compare', 'replace', 'keep-local']);
        assert.strictEqual(result.decision.required, true);
        assert.strictEqual(result.decision.data?.operation, 'update');
      } else {
        assert.deepStrictEqual(result.conflictDetails, []);
        assert.strictEqual(result.decision, undefined);
      }
    });
  }

  test('после захвата с confirm конфликтующий файл остаётся локальным, чистые синхронизируются', async () => {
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

    const result = await ok('lock', { path: CATALOG, confirm: true });

    assert.strictEqual(result.outcome, 'decision-required');
    assert.deepStrictEqual(result.units, ['Справочник.Контрагенты']);
    assert.deepStrictEqual(result.conflicts, [OWNER_XML]);
    assert.deepStrictEqual(result.changedFiles, [moduleFile]);
    assert.deepStrictEqual(fs.readFileSync(moduleFile), receivedModule);
    assert.deepStrictEqual(openedDiffs, []);
    assert.ok(result.decision);
    assert.strictEqual(result.decision.kind, 'conflict-resolution');
    assert.deepStrictEqual(result.decision.options, ['compare', 'replace', 'keep-local']);
    const [info] = result.conflictDetails;
    assert.ok(info.repositoryPath);
    assert.deepStrictEqual(fs.readFileSync(info.repositoryPath), receivedXml);
    assert.strictEqual(fs.readFileSync(file, 'utf-8'), localXml);
    assert.strictEqual(calls.length, 1);
  });

  test('при частичном рекурсивном захвате конфликты и решение исключают отказанную форму', async () => {
    sync = true;
    const ownerRel = 'Catalogs/ПричиныВозврата.xml';
    const formRel = 'Catalogs/ПричиныВозврата/Forms/ФормаЭлемента/Ext/Form/Module.bsl';
    for (const rel of [ownerRel, formRel]) {
      fs.appendFileSync(path.join(workspace.configRoot, rel), '\n');
    }
    const log = scenarioFixturePath(PARTIAL_LOCKS_ROOT, '8.5.1', 'lock-recursive-subordinate-refused.out.txt');
    cliResult = { status: 'failed', message: 'Ошибка захвата объектов в хранилище', output: decodeLogFile(fs.readFileSync(log)) };

    const result = await ok('lock', { path: 'Справочники.ПричиныВозврата', recursive: true, confirm: true });

    assert.strictEqual(result.outcome, 'decision-required');
    assert.deepStrictEqual(result.units, ['Справочник.ПричиныВозврата']);
    assert.deepStrictEqual(result.conflicts, [ownerRel]);
    assert.strictEqual(result.conflictDetails[0].localPath, path.join(workspace.configRoot, ownerRel));
    assert.match(result.warnings.join('\n'), /захвачены частично/);
    assert.deepStrictEqual(openedDiffs, []);
    assert.ok(result.decision);
    assert.strictEqual(result.decision.kind, 'conflict-resolution');
    assert.deepStrictEqual(result.decision.options, ['compare', 'replace', 'keep-local']);
  });

  for (const rollbackFiles of [undefined, true]) {
    test(`захват сохраняет конфликтующую правку, освобождение с rollbackFiles=${String(rollbackFiles)}`, async () => {
      sync = true;
      const file = path.join(workspace.configRoot, OWNER_XML);
      const original = fs.readFileSync(file, 'utf-8');
      fs.writeFileSync(file, original + '\n');
      const scopeKey = buildScopeKey('cf', workspace.configRoot, '');
      saveHashCache(workspace.workspaceRoot, {
        schemaVersion: 1, scopeKey, generatedAt: '',
        files: { [OWNER_XML]: 'хеш предыдущей версии' },
      });
      const locked = await ok('lock', { path: CATALOG, confirm: true });
      assert.deepStrictEqual(locked.conflicts, [OWNER_XML]);
      assert.strictEqual(fs.readFileSync(file, 'utf-8'), original + '\n');
      const unlocked = await ok('unlock', { path: CATALOG, rollbackFiles });
      assert.strictEqual(unlocked.outcome, rollbackFiles === true ? 'done' : 'decision-required');
      assert.deepStrictEqual(unlocked.conflicts, [OWNER_XML]);
      assert.deepStrictEqual(unlocked.changedFiles, rollbackFiles === true ? [file] : []);
      assert.strictEqual(fs.readFileSync(file, 'utf-8'), rollbackFiles === true ? original : `${original}\n`);
      const [info] = unlocked.conflictDetails;
      assert.strictEqual(info.kind, 'conflict-write');
      assert.strictEqual(info.localPath, file);
      assert.ok(info.localHash);
      assert.ok(info.repositoryHash);
      assert.strictEqual(info.repositoryPath, null);
      assert.strictEqual(info.writable, false, 'после освобождения захвата файл проекта недоступен для записи.');
      assert.deepStrictEqual(info.options, ['replace', 'keep-local']);
      if (rollbackFiles === undefined) {
        assert.ok(unlocked.decision);
        assert.strictEqual(unlocked.decision.kind, 'conflict-resolution');
        assert.strictEqual(unlocked.decision.reason, 'rollback-conflicts');
        assert.deepStrictEqual(unlocked.decision.options, ['rollbackFiles', 'keep-local']);
        assert.ok(workspace.service.snapshots.readSnapshotInfo(workspace.target, 'Справочник.Контрагенты'));
      } else {
        assert.strictEqual(unlocked.decision, undefined);
        assert.strictEqual(workspace.service.snapshots.readSnapshotInfo(workspace.target, 'Справочник.Контрагенты'), undefined);
      }
      assert.strictEqual(calls.filter((call) => call.command === 'repository-unlock').length, 1);
    });
  }

  test('обновление статусов читает реальное файловое хранилище один раз для набора путей', async () => {
    const result = await ok<{ items: { state: string }[]; warnings: string[] }>('status', { path: [ROOT, CATALOG], refresh: true });
    assert.deepStrictEqual(result.items.map(({ state }) => state), ['foreign', 'own-elsewhere']);
    assert.strictEqual(result.warnings.length, 1);
    assert.match(result.warnings[0], /собственных захватов вне проекта/);
    assert.deepStrictEqual(calls, []);
  });

  test('обновление статусов при потере локального захвата передаёт переходы в warnings без UI', async () => {
    const rootName = getRootLockName(workspace.target);
    workspace.service.lockState.applyLock(workspace.target, { anchor: rootName, members: [rootName] });
    const result = await ok<{ items: { state: string }[]; warnings: string[] }>('status', { path: ROOT, refresh: true });
    assert.strictEqual(result.items[0].state, 'foreign');
    assert.match(result.warnings.join('\n'), /Потерян локальный захват/);
  });

  test('обновление статусов не показывает уведомление о собственных захватах вне проекта', async () => {
    const result = await ok<{ items: { state: string }[]; warnings: string[] }>('status', {
      path: 'Справочники.Валюты', refresh: true,
    });
    assert.strictEqual(result.items[0].state, 'own-elsewhere');
    assert.match(result.warnings.join('\n'), /собственных захватов вне проекта/);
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
    assert.strictEqual(results[0].warnings.length, 1);
    assert.match(results[0].warnings[0], /собственных захватов вне проекта/);
    assert.strictEqual(results[0].items[0].state, 'foreign');
  });

  test('неизвестный conflictDecisionId отклоняется без запуска Конфигуратора', async () => {
    await rejects('update', { path: CATALOG, conflictDecisionId: 'missing' }, /не найдено/i);
    assert.deepStrictEqual(calls, []);
  });

  test('conflictDecisionId с traversal и абсолютным путём отклоняется до чтения каталога и CLI', async () => {
    for (const conflictDecisionId of ['../outside', '..', '/abs', 'C:\\abs', 'a/b']) {
      await rejects('update', { path: CATALOG, conflictDecisionId }, /Недопустимый идентификатор/);
    }
    assert.deepStrictEqual(calls, []);
  });

  function conflictPendingId(output: OperationOutput): string {
    const id = output.decision?.data?.conflictDecisionId;
    if (typeof id !== 'string') {
      assert.fail('в решении нет conflictDecisionId');
    }
    return id;
  }

  test('получение: отложенное решение replace без повторного CLI, повтор — replay, другой выбор — ошибка', async () => {
    sync = true;
    const file = path.join(workspace.configRoot, OWNER_XML);
    const original = fs.readFileSync(file, 'utf-8');
    fs.writeFileSync(file, `${original}\n`);
    saveHashCache(workspace.workspaceRoot, {
      schemaVersion: 1, scopeKey: buildScopeKey('cf', workspace.configRoot, ''), generatedAt: '',
      files: { [OWNER_XML]: 'хеш предыдущей версии' },
    });

    const pending = await ok('update', { path: CATALOG, version: 9 });
    assert.strictEqual(pending.outcome, 'decision-required');
    const id = conflictPendingId(pending);
    const manifestPath = path.join(workspace.workspaceRoot, '.onecdev', 'repository', 'pending', id, 'manifest.json');
    assert.ok(fs.existsSync(manifestPath));
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as { configRoot?: string; retryArguments?: Record<string, unknown> };
    assert.strictEqual(manifest.configRoot, workspace.configRoot);
    assert.deepStrictEqual(manifest.retryArguments, { path: CATALOG, version: 9 });
    assert.strictEqual(calls.length, 1);

    const resolved = await ok('update', { path: CATALOG, conflictDecisionId: id, conflictResolution: 'replace' });
    assert.strictEqual(resolved.outcome, 'done');
    assert.strictEqual(resolved.replay, undefined);
    assert.deepStrictEqual(resolved.changedFiles, [file]);
    assert.strictEqual(fs.readFileSync(file, 'utf-8'), original);
    assert.strictEqual(calls.length, 1);

    const replay = await ok('update', { path: CATALOG, conflictDecisionId: id, conflictResolution: 'replace' });
    assert.strictEqual(replay.outcome, 'done');
    assert.strictEqual(replay.replay, true);
    assert.deepStrictEqual(replay.changedFiles, [file]);
    assert.strictEqual(calls.length, 1);

    await rejects('update', { path: CATALOG, conflictDecisionId: id, conflictResolution: 'keep-local' }, /другим выбором/);
  });

  test('получение: изменение локального файла после решения — state-changed без перезаписи и CLI', async () => {
    sync = true;
    const file = path.join(workspace.configRoot, OWNER_XML);
    const original = fs.readFileSync(file, 'utf-8');
    fs.writeFileSync(file, `${original}\n`);
    saveHashCache(workspace.workspaceRoot, {
      schemaVersion: 1, scopeKey: buildScopeKey('cf', workspace.configRoot, ''), generatedAt: '',
      files: { [OWNER_XML]: 'хеш предыдущей версии' },
    });
    const pending = await ok('update', { path: CATALOG });
    const id = conflictPendingId(pending);
    fs.writeFileSync(file, `${original}\n\n`);

    const stale = await ok('update', { path: CATALOG, conflictDecisionId: id, conflictResolution: 'replace' });

    assert.strictEqual(stale.outcome, 'decision-required');
    const staleDecision = stale.decision;
    assert.ok(staleDecision);
    assert.strictEqual(staleDecision.kind, 'state-changed');
    assert.strictEqual(staleDecision.data?.conflictDecisionId, undefined);
    assert.ok(staleDecision.continueWith);
    assert.deepStrictEqual(staleDecision.continueWith, {
      tool: 'onecdev_repository_update',
      arguments: { path: CATALOG },
    });
    assert.deepStrictEqual(stale.conflicts, [OWNER_XML]);
    assert.strictEqual(fs.readFileSync(file, 'utf-8'), `${original}\n\n`);
    assert.strictEqual(calls.length, 1);

    const retryArguments = staleDecision.continueWith.arguments;
    const refreshed = await ok('update', retryArguments);
    assert.strictEqual(refreshed.outcome, 'decision-required');
    const freshId = conflictPendingId(refreshed);
    assert.notStrictEqual(freshId, id);
    assert.strictEqual(calls.length, 2);
    const resolved = await ok('update', { path: CATALOG, conflictDecisionId: freshId, conflictResolution: 'replace' });
    assert.strictEqual(resolved.outcome, 'done');
    assert.strictEqual(fs.readFileSync(file, 'utf-8'), original);
    assert.strictEqual(calls.length, 2);
  });

  test('получение: удалённый, истёкший, чужой путь и другая операция отклоняются без CLI', async () => {
    sync = true;
    const file = path.join(workspace.configRoot, OWNER_XML);
    const original = fs.readFileSync(file, 'utf-8');
    fs.writeFileSync(file, `${original}\n`);
    saveHashCache(workspace.workspaceRoot, {
      schemaVersion: 1, scopeKey: buildScopeKey('cf', workspace.configRoot, ''), generatedAt: '',
      files: { [OWNER_XML]: 'хеш предыдущей версии' },
    });
    const pending = await ok('update', { path: CATALOG });
    const id = conflictPendingId(pending);
    const manifestPath = path.join(workspace.workspaceRoot, '.onecdev', 'repository', 'pending', id, 'manifest.json');

    await rejects('update', { path: FORM, conflictDecisionId: id, conflictResolution: 'replace' }, /другой цели/);
    await rejects('lock', { path: CATALOG, conflictDecisionId: id, conflictResolution: 'replace' }, /другой операции/);

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as Record<string, unknown>;
    fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, expiresAt: new Date(0).toISOString() }), 'utf-8');
    await rejects('update', { path: CATALOG, conflictDecisionId: id, conflictResolution: 'replace' }, /не найдено/i);

    fs.rmSync(path.dirname(manifestPath), { recursive: true, force: true });
    await rejects('update', { path: CATALOG, conflictDecisionId: id, conflictResolution: 'replace' }, /не найдено/i);
    assert.strictEqual(calls.length, 1);
  });

  test('захват: конфликт продолжается по conflictDecisionId и replace не повторяет CLI', async () => {
    sync = true;
    const file = path.join(workspace.configRoot, OWNER_XML);
    const original = fs.readFileSync(file, 'utf-8');
    fs.writeFileSync(file, `${original}\n`);
    saveHashCache(workspace.workspaceRoot, {
      schemaVersion: 1, scopeKey: buildScopeKey('cf', workspace.configRoot, ''), generatedAt: '',
      files: { [OWNER_XML]: 'хеш предыдущей версии' },
    });

    const pending = await ok('lock', { path: CATALOG, confirm: true });
    assert.strictEqual(pending.outcome, 'decision-required');
    const id = conflictPendingId(pending);
    assert.strictEqual(calls.length, 1);

    const resolved = await ok('lock', { path: CATALOG, conflictDecisionId: id, conflictResolution: 'replace' });
    assert.strictEqual(resolved.outcome, 'done');
    assert.strictEqual(fs.readFileSync(file, 'utf-8'), original);
    assert.strictEqual(calls.length, 1);
  });

  test('освобождение: конфликт продолжается по conflictDecisionId, rollbackFiles откатывает файлы и удаляет снимки', async () => {
    sync = true;
    const file = path.join(workspace.configRoot, OWNER_XML);
    const original = fs.readFileSync(file, 'utf-8');
    fs.writeFileSync(file, `${original}\n`);
    saveHashCache(workspace.workspaceRoot, {
      schemaVersion: 1, scopeKey: buildScopeKey('cf', workspace.configRoot, ''), generatedAt: '',
      files: { [OWNER_XML]: 'хеш предыдущей версии' },
    });
    await ok('lock', { path: CATALOG, confirm: true });
    const pending = await ok('unlock', { path: CATALOG, force: true });
    assert.strictEqual(pending.outcome, 'decision-required');
    const id = conflictPendingId(pending);
    assert.ok(workspace.service.snapshots.readSnapshotInfo(workspace.target, 'Справочник.Контрагенты'));
    assert.strictEqual(calls.length, 2);

    fs.writeFileSync(file, `${original}\n\n`);
    const stale = await ok('unlock', { path: CATALOG, conflictDecisionId: id, rollbackFiles: true });
    assert.strictEqual(stale.outcome, 'decision-required');
    const staleDecision = stale.decision;
    assert.ok(staleDecision);
    assert.strictEqual(staleDecision.kind, 'state-changed');
    assert.deepStrictEqual(staleDecision.continueWith, {
      tool: 'onecdev_repository_unlock',
      arguments: { path: CATALOG, force: true },
    });
    assert.strictEqual(fs.readFileSync(file, 'utf-8'), `${original}\n\n`);

    fs.writeFileSync(file, `${original}\n`);
    const resolved = await ok('unlock', { path: CATALOG, conflictDecisionId: id, rollbackFiles: true });
    assert.strictEqual(resolved.outcome, 'done');
    assert.strictEqual(fs.readFileSync(file, 'utf-8'), original);
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(workspace.service.snapshots.readSnapshotInfo(workspace.target, 'Справочник.Контрагенты'), undefined);

    const replay = await ok('unlock', { path: CATALOG, conflictDecisionId: id, rollbackFiles: true });
    assert.strictEqual(replay.outcome, 'done');
    assert.strictEqual(replay.replay, true);
    assert.strictEqual(fs.readFileSync(file, 'utf-8'), original);
    assert.strictEqual(calls.length, 2);
  });

  test('освобождение: keep-local закрывает решение, удаляет снимки и повторяется как replay', async () => {
    sync = true;
    const file = path.join(workspace.configRoot, OWNER_XML);
    const original = fs.readFileSync(file, 'utf-8');
    fs.writeFileSync(file, `${original}\n`);
    saveHashCache(workspace.workspaceRoot, {
      schemaVersion: 1, scopeKey: buildScopeKey('cf', workspace.configRoot, ''), generatedAt: '',
      files: { [OWNER_XML]: 'хеш предыдущей версии' },
    });
    await ok('lock', { path: CATALOG, confirm: true });
    const pending = await ok('unlock', { path: CATALOG });
    const id = conflictPendingId(pending);
    assert.strictEqual(calls.length, 2);

    const resolved = await ok('unlock', { path: CATALOG, conflictDecisionId: id });
    assert.strictEqual(resolved.outcome, 'done');
    assert.deepStrictEqual(resolved.conflicts, [OWNER_XML]);
    assert.strictEqual(fs.readFileSync(file, 'utf-8'), `${original}\n`);
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(workspace.service.snapshots.readSnapshotInfo(workspace.target, 'Справочник.Контрагенты'), undefined);

    const replay = await ok('unlock', { path: CATALOG, conflictDecisionId: id });
    assert.strictEqual(replay.outcome, 'done');
    assert.strictEqual(replay.replay, true);
    assert.strictEqual(calls.length, 2);
  });

  test('получение: continueWith сохраняет configuration, продолжение без conflictResolution — keep-local', async () => {
    sync = true;
    const file = path.join(workspace.configRoot, OWNER_XML);
    const original = fs.readFileSync(file, 'utf-8');
    fs.writeFileSync(file, `${original}\n`);
    saveHashCache(workspace.workspaceRoot, {
      schemaVersion: 1, scopeKey: buildScopeKey('cf', workspace.configRoot, ''), generatedAt: '',
      files: { [OWNER_XML]: 'хеш предыдущей версии' },
    });
    const pending = await ok('update', { path: CATALOG, configuration: 'ТорговыйУчет' });
    const id = conflictPendingId(pending);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(workspace.workspaceRoot, '.onecdev', 'repository', 'pending', id, 'manifest.json'), 'utf-8')
    ) as { retryArguments?: Record<string, unknown> };
    assert.deepStrictEqual(manifest.retryArguments, { path: CATALOG, configuration: 'ТорговыйУчет' });
    assert.deepStrictEqual(pending.decision?.continueWith, {
      tool: 'onecdev_repository_update',
      arguments: {
        path: CATALOG,
        configuration: 'ТорговыйУчет',
        conflictDecisionId: id,
        conflictResolution: 'keep-local',
      },
    });

    const resolved = await ok('update', { path: CATALOG, configuration: 'ТорговыйУчет', conflictDecisionId: id });
    assert.strictEqual(resolved.outcome, 'done');
    assert.deepStrictEqual(resolved.conflicts, [OWNER_XML]);
    assert.strictEqual(fs.readFileSync(file, 'utf-8'), `${original}\n`);
    assert.strictEqual(calls.length, 1);
  });

  test('получение: merge-решение без snapshotsSubject продолжается, units пуст', async () => {
    sync = true;
    const file = path.join(workspace.configRoot, OWNER_XML);
    const original = fs.readFileSync(file, 'utf-8');
    fs.writeFileSync(file, `${original}\n`);
    saveHashCache(workspace.workspaceRoot, {
      schemaVersion: 1, scopeKey: buildScopeKey('cf', workspace.configRoot, ''), generatedAt: '',
      files: { [OWNER_XML]: 'хеш предыдущей версии' },
    });
    const pending = await ok('update', { path: CATALOG });
    const id = conflictPendingId(pending);
    const manifestPath = path.join(workspace.workspaceRoot, '.onecdev', 'repository', 'pending', id, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as {
      payload: { snapshotsSubject?: string };
    };
    delete manifest.payload.snapshotsSubject;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest), 'utf-8');

    const resolved = await ok('update', { path: CATALOG, conflictDecisionId: id, conflictResolution: 'keep-local' });
    assert.strictEqual(resolved.outcome, 'done');
    assert.deepStrictEqual(resolved.units, []);
    assert.strictEqual(calls.length, 1);
  });

  test('pendingRoot переопределяет рабочую область хранения отложенных решений', async () => {
    sync = true;
    const file = path.join(workspace.configRoot, OWNER_XML);
    const original = fs.readFileSync(file, 'utf-8');
    fs.writeFileSync(file, `${original}\n`);
    saveHashCache(workspace.workspaceRoot, {
      schemaVersion: 1, scopeKey: buildScopeKey('cf', workspace.configRoot, ''), generatedAt: '',
      files: { [OWNER_XML]: 'хеш предыдущей версии' },
    });
    repositoryDeps.pendingRoot = path.join(workspace.workspaceRoot, 'pending-root');
    try {
      const pending = await ok('update', { path: CATALOG });
      const id = conflictPendingId(pending);
      assert.ok(fs.existsSync(path.join(
        repositoryDeps.pendingRoot, '.onecdev', 'repository', 'pending', id, 'manifest.json'
      )));
      assert.strictEqual(
        fs.existsSync(path.join(workspace.workspaceRoot, '.onecdev', 'repository', 'pending', id)),
        false
      );
      const resolved = await ok('update', { path: CATALOG, conflictDecisionId: id, conflictResolution: 'replace' });
      assert.strictEqual(resolved.outcome, 'done');
      assert.strictEqual(fs.readFileSync(file, 'utf-8'), original);
      assert.strictEqual(calls.length, 1);
    } finally {
      delete repositoryDeps.pendingRoot;
    }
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
      const source = path.join(EXAMPLE_CF_220, rel);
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
    await rejects(
      'update',
      { path: ROOT, full: true, conflictDecisionId: 'pending-id' },
      /несовместимо.*conflictDecisionId.*conflictResolution/i
    );
    await rejects(
      'update',
      { path: ROOT, full: true, conflictResolution: 'replace' },
      /несовместимо.*conflictDecisionId.*conflictResolution/i
    );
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
    const exampleEvolc = path.resolve(__dirname, '../../../example/2.20/src/cfe/EVOLC');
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

  test('commit без confirm возвращает decision-required без запуска Конфигуратора и побочных эффектов (#353)', async () => {
    const result = await ok('commit', { path: CATALOG, comment: 'Правка объекта', keepLocked: true, recursive: true });

    assert.strictEqual(result.outcome, 'decision-required');
    assert.deepStrictEqual(calls, []);
    assert.deepStrictEqual(result.units, []);
    const { decision } = result;
    assert.ok(decision);
    assert.strictEqual(decision.kind, 'confirmation');
    assert.strictEqual(decision.reason, 'confirmation-required');
    assert.deepStrictEqual(decision.options, ['confirm', 'cancel']);
    assert.strictEqual(decision.required, true);
    assert.strictEqual(decision.data?.updateRequired, false);
    assert.deepStrictEqual(decision.continueWith, {
      tool: 'onecdev_repository_commit',
      arguments: { path: CATALOG, recursive: true, comment: 'Правка объекта', keepLocked: true, confirm: true },
    });
    assert.strictEqual(workspace.service.getLockInfo(workspace.target, 'Справочник.Контрагенты').state, 'free');
  });

  test('commit без confirm сохраняет configuration в continueWith и сообщает об обязательном обновлении (#353)', async () => {
    changedConfigurations = [{
      kind: 'cf',
      rootPath: workspace.configRoot,
      name: workspace.target.displayName,
      changedFilesCount: 1,
    }];
    const result = await ok('commit', { path: CATALOG, configuration: 'ТорговыйУчет', comment: 'Правка', keepLocked: false });

    assert.strictEqual(result.outcome, 'decision-required');
    const decision = result.decision;
    assert.ok(decision);
    assert.strictEqual(decision.reason, 'update-required');
    assert.deepStrictEqual(decision.continueWith, {
      tool: 'onecdev_repository_commit',
      arguments: { path: CATALOG, configuration: 'ТорговыйУчет', comment: 'Правка', keepLocked: false, confirm: true },
    });
    assert.deepStrictEqual(calls, []);
  });

  test('commit с confirm помещает объект, передаёт комментарий и keepLocked, обновляет UI (#353)', async () => {
    let refreshes = 0;
    onRefresh = () => { refreshes += 1; };
    const result = await ok('commit', { path: CATALOG, comment: 'Правка объекта', keepLocked: true, confirm: true });

    assert.strictEqual(result.outcome, 'done');
    assert.strictEqual(result.decision, undefined);
    assert.deepStrictEqual(result.units, ['Справочник.Контрагенты']);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].command, 'repository-commit');
    assert.strictEqual(calls[0].externalProgress, true);
    assert.ok(calls[0].flags.includes('-Comment'));
    assert.ok(calls[0].flags.includes('Правка объекта'));
    assert.ok(calls[0].flags.includes('-KeepLocked'));
    assert.ok(!calls[0].flags.includes('-Force'));
    assert.ok(calls[0].objects.includes('Справочник.Контрагенты'));
    assert.ok(refreshes > 0);
    assertNoUi();
  });

  test('commit корня рекурсивно передаёт подчинённые объекты и возвращает корневой путь в units (#353)', async () => {
    const result = await ok('commit', { path: ROOT, recursive: true, comment: 'Корневое помещение', confirm: true });

    assert.strictEqual(result.outcome, 'done');
    assert.strictEqual(result.recursive, true);
    assert.deepStrictEqual(result.units, [ROOT]);
    assert.strictEqual(calls.length, 1);
    assert.match(calls[0].objects, /includeChildObjects="true"/);
  });

  test('commit без комментария и с неканоническим путём отклоняется до запуска CLI (#353)', async () => {
    await rejects('commit', { path: CATALOG }, /непустой комментарий/);
    await rejects('commit', { path: CATALOG, comment: '   ', confirm: true }, /непустой комментарий/);
    await rejects('commit', { path: 'Catalog.Контрагенты', comment: 'Правка', confirm: true }, /Catalog/);
    await rejects('commit', { path: `${CATALOG}.ИНН`, comment: 'Правка', confirm: true }, /не является единицей/);
    assert.deepStrictEqual(calls, []);
  });

  test('commit при занятом guard возвращает busy до подтверждения и вызова Конфигуратора (#353)', async () => {
    const lease = guard.tryAcquire('Импорт конфигурации');
    assert.ok(lease);
    try {
      const result = await ok('commit', { path: CATALOG, comment: 'Правка' });
      assert.strictEqual(result.outcome, 'busy');
      assert.match(result.messages.join('\n'), /Импорт конфигурации/);
      assert.strictEqual(result.decision, undefined);
      assert.deepStrictEqual(calls, []);
    } finally {
      lease.release();
    }
  });

  test('commit: ошибка и прерывание Конфигуратора возвращают failed/interrupted в warnings (#353)', async () => {
    cliResult = { status: 'failed', message: 'объект изменён в базе' };
    const failed = await ok('commit', { path: CATALOG, comment: 'Правка', confirm: true });
    assert.strictEqual(failed.outcome, 'failed');
    assert.deepStrictEqual(failed.units, []);
    assert.match(failed.warnings.join('\n'), /объект изменён в базе/);

    calls = [];
    cliResult = { status: 'interrupted', message: 'процесс прерван' };
    const interrupted = await ok('commit', { path: CATALOG, comment: 'Правка', confirm: true });
    assert.strictEqual(interrupted.outcome, 'interrupted');
    assert.match(interrupted.warnings.join('\n'), /процесс прерван/);
  });

  test('commit с отменённым сигналом не запускает CLI и не возвращает решение (#353)', async () => {
    request.abort();
    const result = await ok('commit', { path: CATALOG, comment: 'Правка', confirm: true });
    assert.strictEqual(result.outcome, 'cancelled');
    assert.match(result.messages.join('\n'), /Операция отменена/);
    assert.strictEqual(result.decision, undefined);
    assert.deepStrictEqual(calls, []);
  });

  test('commit при незагруженных в базу изменениях: без confirm — decision-required, с confirm — тихое обновление и помещение (#353)', async () => {
    changedConfigurations = [{
      kind: 'cf',
      rootPath: workspace.configRoot,
      name: workspace.target.displayName,
      changedFilesCount: 2,
    }];

    const pending = await ok('commit', { path: CATALOG, comment: 'Правка' });
    assert.strictEqual(pending.outcome, 'decision-required');
    const decision = pending.decision;
    assert.ok(decision);
    assert.strictEqual(decision.reason, 'update-required');
    const data = decision.data;
    assert.ok(data);
    assert.strictEqual(data.updateRequired, true);
    assert.match(decision.message, /загружены в базу/);
    assert.deepStrictEqual(decision.continueWith, {
      tool: 'onecdev_repository_commit',
      arguments: { path: CATALOG, comment: 'Правка', confirm: true },
    });
    assert.deepStrictEqual(updateBeforeCommitCalls, []);
    assert.strictEqual(calls.length, 0);

    const done = await ok('commit', { path: CATALOG, comment: 'Правка', confirm: true });
    assert.strictEqual(done.outcome, 'done');
    assert.deepStrictEqual(updateBeforeCommitCalls, [{ kind: 'cf', name: workspace.target.displayName, showSuccessMessage: false, silent: true }]);
    assert.deepStrictEqual(cleanCalls, [[workspace.configRoot]]);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].command, 'repository-commit');
    assertNoUi();
  });

  test('commit: сбой предварительного обновления даёт failed без запуска Конфигуратора (#353)', async () => {
    changedConfigurations = [{
      kind: 'cf',
      rootPath: workspace.configRoot,
      name: workspace.target.displayName,
      changedFilesCount: 1,
    }];
    updateBeforeCommitResult = false;

    const result = await ok('commit', { path: CATALOG, comment: 'Правка', confirm: true });
    assert.strictEqual(result.outcome, 'failed');
    assert.match(result.warnings.join('\n'), /Не удалось обновить/);
    assert.strictEqual(updateBeforeCommitCalls.length, 1);
    assert.deepStrictEqual(calls, []);
    assert.strictEqual(guard.isBusy, false);
  });

  test('commit: guard занят между проверкой и предварительным обновлением — busy без CLI (#353)', async () => {
    changedConfigurations = [{
      kind: 'cf',
      rootPath: workspace.configRoot,
      name: workspace.target.displayName,
      changedFilesCount: 1,
    }];
    let readCount = 0;
    let lease: ReturnType<ConfigurationOperationGuard['tryAcquire']> | undefined;
    getChangedConfigurations = () => {
      readCount += 1;
      if (readCount === 2) {
        lease = guard.tryAcquire('Чужая операция');
      }
      return changedConfigurations;
    };

    try {
      const result = await ok('commit', { path: CATALOG, comment: 'Правка', confirm: true });
      assert.strictEqual(result.outcome, 'busy');
      assert.match(result.messages.join('\n'), /уже выполняется/);
      assert.deepStrictEqual(updateBeforeCommitCalls, []);
      assert.deepStrictEqual(calls, []);
    } finally {
      lease?.release();
    }
  });
});
