import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import * as vscode from 'vscode';
import { EXTENSION_MCP_TOOLS } from '../../infra/ai/AiMcpConfiguration';
import { pathKey } from '../../infra/fs/PathKey';
import { McpMutationGate } from '../../ui/mcp/registration/McpMutationGate';
import {
  registerDatabaseExtensionTools,
  type DatabaseExtensionToolsOptions,
} from '../../ui/mcp/registration/McpDatabaseExtensionTools';
import type { McpCommandServices } from '../../ui/mcp/registration/McpProjectScope';
import type { McpRegistrationDeps } from '../../ui/mcp/registration/McpRegistrationDeps';
import { listConnectedDatabaseExtensions } from '../../ui/commands/ext/ExtensionCommandRunner';
import {
  createBatchWorkspace,
  makeListFail,
  setDbExtensions,
  TEST_PASSWORD,
} from './support/cfeBatchFixtures';
import { createTestProjectSecretStorage } from './support/projectSecrets';
import { createTempDir, removeTempDir } from './support/tempDirectory';
import { UiInteractionGuard } from './support/uiInteractionGuard';

const TOOL = 'onecdev_list_database_extensions';
const ERROR_TEXT = 'Не удалось получить список расширений из базы. Проверьте подключение к базе (env.json) и версию платформы — список расширений доступен начиная с 8.3.11.';

type ToolHandler = (args: Record<string, unknown>) => unknown;
type ListExtensions = typeof listConnectedDatabaseExtensions;

interface Harness {
  readonly logs: string[];
  readonly root: string;
  readonly outputChannel: vscode.OutputChannel;
  call(args?: Record<string, unknown>): Promise<CallToolResult>;
}

/** Подменяет withProgress на уже отменённый токен: runProcess не спавнит процесс, ветка прерывания детерминирована. */
function stubCancelledProgress(): () => void {
  const originalWithProgress = vscode.window.withProgress;
  (vscode.window as unknown as { withProgress: typeof originalWithProgress }).withProgress = ((
    _options: unknown,
    task: (progress: { report: () => void }, token: vscode.CancellationToken) => Thenable<unknown>,
  ) => Promise.resolve(task(
    { report: () => undefined },
    {
      isCancellationRequested: true,
      onCancellationRequested: () => ({ dispose: () => undefined }),
    },
  ))) as typeof originalWithProgress;
  return () => {
    (vscode.window as unknown as { withProgress: typeof originalWithProgress }).withProgress = originalWithProgress;
  };
}

function text(result: CallToolResult): string {
  const part = result.content[0];
  return part.type === 'text' ? part.text : '';
}

function parseOk(result: CallToolResult): Record<string, unknown> {
  assert.notStrictEqual(result.isError, true, text(result));
  return JSON.parse(text(result)) as Record<string, unknown>;
}

function createHarness(
  root: string,
  listDatabaseExtensions?: ListExtensions,
): Harness {
  const logs: string[] = [];
  const outputChannel = { appendLine: (line: string) => { logs.push(line); } } as unknown as vscode.OutputChannel;
  const services = {
    workspaceFolder: { uri: vscode.Uri.file(root), name: 'ext-workspace', index: 0 } as vscode.WorkspaceFolder,
    outputChannel,
    projectSecretStorage: createTestProjectSecretStorage(root),
  } as unknown as McpCommandServices;
  const deps = {
    services,
    gate: new McpMutationGate(services),
  } as unknown as McpRegistrationDeps;
  const options: DatabaseExtensionToolsOptions = listDatabaseExtensions === undefined
    ? {}
    : { listDatabaseExtensions };
  const tools = new Map<string, ToolHandler>();
  const server = {
    registerTool: (name: string, _config: unknown, handler: ToolHandler) => {
      tools.set(name, handler);
    },
  };
  registerDatabaseExtensionTools(server as never, deps, options);
  return {
    logs,
    root,
    outputChannel,
    async call(args: Record<string, unknown> = {}): Promise<CallToolResult> {
      const handler = tools.get(TOOL);
      assert.ok(handler, `инструмент ${TOOL} не зарегистрирован`);
      return await Promise.resolve(handler(args)) as CallToolResult;
    },
  };
}

suite('MCP-инструмент onecdev_list_database_extensions (#354)', () => {
  let root: string;
  let guard: UiInteractionGuard;

  setup(() => {
    root = createTempDir('onecdev-mcp-db-ext-');
    fs.mkdirSync(path.join(root, 'src', 'cfe', 'EVOLC'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'cfe', 'not-a-dir.txt'), 'x', 'utf-8');
    guard = new UiInteractionGuard();
  });

  teardown(() => {
    try {
      guard.assertNoUi();
    } finally {
      guard.dispose();
      removeTempDir(root);
    }
  });

  test('возвращает имена расширений базы и признак наличия в проекте', async () => {
    const calls: unknown[] = [];
    const list: ListExtensions = (workspaceFolder, outputChannel, secrets, options) => {
      calls.push([workspaceFolder, outputChannel, secrets, options]);
      return Promise.resolve(['EVOLC', 'ТестРасш']);
    };
    const harness = createHarness(root, list);

    const data = parseOk(await harness.call());

    assert.deepStrictEqual(data, {
      extensions: [
        { name: 'EVOLC', connectedToProject: true },
        { name: 'ТестРасш', connectedToProject: false },
      ],
      total: 2,
      allConnected: false,
    });
    assert.strictEqual(calls.length, 1, 'существующий путь чтения должен вызываться один раз');
    const [workspaceFolder, outputChannel, secrets, options] = calls[0] as [
      vscode.WorkspaceFolder,
      vscode.OutputChannel,
      unknown,
      unknown,
    ];
    assert.strictEqual(pathKey(workspaceFolder.uri.fsPath), pathKey(root));
    assert.strictEqual(outputChannel, harness.outputChannel);
    assert.ok(secrets, 'в существующий путь передаётся ProjectSecretStorage проекта');
    assert.deepStrictEqual(options, { silent: true }, 'MCP-вызов обязан включать silent-режим без UI и логов');
    assert.strictEqual(harness.logs.length, 0, 'инструмент не должен сам писать в журнал');
  });

  test('allConnected=true, когда все расширения базы уже есть в src/cfe', async () => {
    fs.mkdirSync(path.join(root, 'src', 'cfe', 'ТестРасш'), { recursive: true });
    const harness = createHarness(root, () => Promise.resolve(['EVOLC', 'ТестРасш']));

    const data = parseOk(await harness.call());

    assert.deepStrictEqual(data, {
      extensions: [
        { name: 'EVOLC', connectedToProject: true },
        { name: 'ТестРасш', connectedToProject: true },
      ],
      total: 2,
      allConnected: true,
    });
  });

  test('пустой список расширений базы — успешный пустой ответ', async () => {
    const harness = createHarness(root, () => Promise.resolve([]));

    assert.deepStrictEqual(parseOk(await harness.call()), {
      extensions: [],
      total: 0,
      allConnected: false,
    });
  });

  test('undefined от существующего пути — санитизированная ошибка без UI и логов', async () => {
    const harness = createHarness(root, () => Promise.resolve(undefined));

    const result = await harness.call();

    assert.strictEqual(result.isError, true);
    assert.strictEqual(text(result), ERROR_TEXT);
    assert.strictEqual(harness.logs.length, 0);
  });

  test('исключение с секретом не раскрывается в ответе и логах', async () => {
    const secret = 'SuperSecret-354-Password';
    const harness = createHarness(root, () => Promise.reject(new Error(`сбой подключения с секретом ${secret}`)));

    const result = await harness.call();

    assert.strictEqual(result.isError, true);
    assert.strictEqual(text(result), ERROR_TEXT);
    assert.notStrictEqual(text(result).includes(secret), true);
    assert.notStrictEqual(text(result).includes('сбой подключения'), true);
    assert.strictEqual(harness.logs.join('\n').includes(secret), false);
  });

  test('по умолчанию без env.json — ошибка без спавна платформы и без UI', async () => {
    const harness = createHarness(root);

    const result = await harness.call();

    assert.strictEqual(result.isError, true);
    assert.strictEqual(text(result), ERROR_TEXT);
  });

  test('интеграционный путь по умолчанию: CLI list-db-extensions → ExtensionListParser, имена и признаки', async function () {
    this.timeout(25_000);
    const ws = createBatchWorkspace();
    try {
      fs.mkdirSync(path.join(ws.root, 'src', 'cfe', 'EVOLC'), { recursive: true });
      setDbExtensions(ws, ['EVOLC', 'ТестРасш']);
      const harness = createHarness(ws.root);

      const data = parseOk(await harness.call());

      assert.deepStrictEqual(data, {
        extensions: [
          { name: 'EVOLC', connectedToProject: true },
          { name: 'ТестРасш', connectedToProject: false },
        ],
        total: 2,
        allConnected: false,
      });
      assert.deepStrictEqual(harness.logs, [], 'MCP-режим не пишет пути и ход CLI в outputChannel');
    } finally {
      ws.dispose();
    }
  });

  test('интеграционный сбой Конфигуратора — общая ошибка без пароля, путей, сырого текста и логов', async function () {
    this.timeout(25_000);
    const ws = createBatchWorkspace();
    try {
      makeListFail(ws);
      const harness = createHarness(ws.root);

      const result = await harness.call();

      assert.strictEqual(result.isError, true);
      assert.strictEqual(text(result), ERROR_TEXT);
      assert.notStrictEqual(text(result).includes(TEST_PASSWORD), true);
      assert.notStrictEqual(text(result).includes(ws.root), true);
      assert.notStrictEqual(text(result).includes('boom'), true);
      assert.notStrictEqual(text(result).includes('Ошибка при'), true);
      assert.deepStrictEqual(harness.logs, [], 'MCP-режим не должен писать ошибки/пути в outputChannel');
    } finally {
      ws.dispose();
    }
  });

  test('интеграционное прерывание/отмена — без UI-уведомления и без записей в журнал', async function () {
    this.timeout(25_000);
    const ws = createBatchWorkspace();
    const restoreProgress = stubCancelledProgress();
    try {
      setDbExtensions(ws, ['EVOLC']);
      const harness = createHarness(ws.root);

      const result = await harness.call();

      assert.strictEqual(result.isError, true);
      assert.strictEqual(text(result), ERROR_TEXT);
      assert.deepStrictEqual(harness.logs, [], 'прерванный MCP-вызов не пишет пути/статус в outputChannel');
      assert.deepStrictEqual(guard.violations, [], 'прерванный MCP-вызов не показывает UI-уведомлений');
    } finally {
      restoreProgress();
      ws.dispose();
    }
  });

  test('обычный вызов вне MCP (без silent) сохраняет уведомление о прерывании и журнал', async function () {
    this.timeout(25_000);
    const ws = createBatchWorkspace();
    const restoreProgress = stubCancelledProgress();
    try {
      const logs: string[] = [];
      const channel = { appendLine: (line: string) => { logs.push(line); } } as unknown as vscode.OutputChannel;
      const workspaceFolder = { uri: vscode.Uri.file(ws.root), name: 'ext-workspace', index: 0 } as vscode.WorkspaceFolder;

      const result = await listConnectedDatabaseExtensions(
        workspaceFolder,
        channel,
        createTestProjectSecretStorage(ws.root)
      );

      assert.strictEqual(result, undefined);
      assert.ok(logs.length > 0, 'обычный режим по-прежнему пишет ход операции в outputChannel');
      assert.ok(
        guard.violations.some((violation) => violation.api === 'showInformationMessage'),
        'обычный режим по-прежнему показывает уведомление о прерывании',
      );
      guard.reset();
    } finally {
      restoreProgress();
      ws.dispose();
    }
  });

  test('паритет: инструмент перечислен в EXTENSION_MCP_TOOLS', () => {
    const names = new Set(EXTENSION_MCP_TOOLS.map((entry) => entry.name));
    assert.ok(names.has(TOOL), `${TOOL} отсутствует в каталоге EXTENSION_MCP_TOOLS`);
  });
});
