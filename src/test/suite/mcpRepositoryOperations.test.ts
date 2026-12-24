import * as assert from 'assert';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { setTimeout as delay } from 'timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolResultSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import * as vscode from 'vscode';
import { buildScopeKey, computeFileHash, saveHashCache } from '../../infra/cache/HashCache';
import { ConfigurationOperationGuard } from '../../infra/process/ConfigurationOperationGuard';
import { getRootLockName } from '../../infra/repository/RepositoryObjectNames';
import type { RepositoryConflictInfo } from '../../infra/repository/RepositoryConflictContract';
import { decodeLogFile, type RepositoryCliResult } from '../../ui/commands/repository/RepositoryCommandRunner';
import type { MergeDiffPair } from '../../ui/commands/repository/RepositoryFileSyncDialogs';
import { DEFAULT_REPOSITORY_FILE_SYNC_DEPS } from '../../ui/commands/repository/RepositoryFileSyncShared';
import { McpMetadataPathService } from '../../ui/mcp/McpMetadataPathService';
import { McpMutationGate } from '../../ui/mcp/registration/McpMutationGate';
import type { McpCommandServices, McpRegistrationDeps } from '../../ui/mcp/registration/McpRegistrationDeps';
import { registerRepositoryOperations } from '../../ui/mcp/registration/McpRepositoryOperations';
import { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';
import { createPartialDumpFixture } from './support/partialDumpFixture';
import { createLockWorkspace, EXAMPLE_CF_221, lockFixturePath, PARTIAL_LOCKS_ROOT, scenarioFixturePath } from './support/repositoryLockFixtures';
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

suite('MCP-операции хранилища (#191, #315)', () => {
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
  let registration: McpRegistrationDeps;
  let repositoryDeps: NonNullable<Parameters<typeof registerRepositoryOperations>[2]>;
  let beforeCli: () => Promise<void>;
  let onRefresh: () => void;
  let handlers: Map<string, (args: Record<string, unknown>, extra: { signal: AbortSignal }) => Promise<CallToolResult>>;

  setup(async () => {
    workspace = await createLockWorkspace({ repoPath: lockFixturePath('8.5.1'), repoUser: 'Admin', repoPassword: '' });
    const { configRoot, workspaceRoot, service, target } = workspace;
    service.setConnected(target, true);
    const uri = vscode.Uri.file(workspaceRoot);
    tree = new MetadataTreeProvider([{ rootPath: configRoot, kind: 'cf' }], uri, path.join(workspaceRoot, 'test-cache'));
    guard = new ConfigurationOperationGuard();
    const services = {
      repositoryService: service,
      treeProvider: tree,
      configurationOperationGuard: guard,
      workspaceFolder: { uri, index: 0, name: 'test' },
      outputChannel: { appendLine: () => undefined },
      suppressConfigurationReloadForFiles: () => undefined,
      markChangedConfigurationByFiles: () => undefined,
      refreshActionsView: () => onRefresh(),
      reloadEntries: () => Promise.resolve(),
    } as unknown as McpCommandServices;
    gate = new McpMutationGate(services);
    handlers = new Map();
    calls = [];
    openedDiffs = [];
    beforeCli = () => Promise.resolve();
    onRefresh = () => undefined;
    sync = false;
    request = new AbortController();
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
        runRepositoryCli: async ({ command, extraArgs, externalProgress }) => {
          assert.strictEqual(guard.isBusy, true);
          const objects = fs.readFileSync(extraArgs[extraArgs.indexOf('-ObjectsFile') + 1], 'utf-8');
          calls.push({ command, flags: extraArgs, objects, externalProgress });
          await beforeCli();
          return cliResult;
        },
        dumpToTemp: (target, request, services) => dump.dumpToTemp(target, request, services),
        openDiffs: (pairs) => {
          openedDiffs.push(...pairs);
          return Promise.resolve();
        },
        getDirtyFilePaths: () => [],
        isFileSyncEnabled: () => sync,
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
      dump.disposeAll();
      tree.dispose();
      workspace.dispose();
    }
  });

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
});
