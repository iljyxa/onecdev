/**
 * Этап 6 плана #315: сквозной аудит всех зарегистрированных MCP-инструментов
 * на отсутствие интерактивного UI VS Code.
 *
 * Матрица `MCP_NO_UI_MATRIX` покрывает 76 прямых инструментов `registerTools`,
 * 12 add-tools `McpAddToolsRegistration` (1 корневой `onecdev_add_metadata`
 * + 11 дочерних) и 14 `onecdev_debug_*` (102 имени).
 * Полнота проверяется по фактической регистрации: новый tool без сценария
 * обязан уронить тест со списком непокрытых имён. Каждый сценарий выполняется
 * под `UiInteractionGuard`, который фиксирует диалоги, QuickPick/InputBox и
 * UI-команды (`vscode.diff`, `openSettings`, `onecdev.configureEnvironment`).
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ConfigEntry } from '../../domain/Configuration';
import { ConfigurationOperationGuard } from '../../infra/process/ConfigurationOperationGuard';
import type { CommandServices } from '../../ui/commands/_shared';
import {
  DEFAULT_EXTENSION_COMMANDS_DEPS,
  registerExtensionCommands,
  type ExtensionCommandsDeps,
} from '../../ui/commands/ext/ExtensionCommands';
import { registerRepositoryCommands } from '../../ui/commands/repository/RepositoryCommands';
import {
  DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
  type RepositoryFileSyncDeps,
} from '../../ui/commands/repository/RepositoryFileSyncShared';
import { DebugSessionController } from '../../ui/debug/DebugSessionController';
import {
  MCP_NO_UI_MATRIX,
  collectRegisteredToolNames,
  createAddAuditHarness,
  createCfAuditHarness,
  createCfeAuditHarness,
  createDebugAuditHarness,
  createRepositoryAuditHarness,
  disposeCfAuditHarness,
  disposeDebugAuditHarness,
  disposeRepositoryAuditHarness,
  findStaleMatrixTools,
  findUncoveredTools,
  type McpAuditContext,
  type McpAuditHarnessKind,
  type McpToolAudit,
} from './support/mcpNoUiScenarios';
import { EXAMPLE_CF_220 } from './support/repositoryLockFixtures';
import { createTempDir, removeTempDir } from './support/tempDirectory';
import { UiInteractionGuard } from './support/uiInteractionGuard';

function auditsFor(harness: McpAuditHarnessKind): readonly McpToolAudit[] {
  return MCP_NO_UI_MATRIX.filter((item) => item.harness === harness);
}

function registerSuite(
  label: string,
  harness: McpAuditHarnessKind,
  options: {
    readonly shared: true;
    readonly create: () => McpAuditContext;
    readonly dispose: (ctx: McpAuditContext) => void;
  } | {
    readonly shared: false;
    readonly create: () => Promise<McpAuditContext>;
    readonly dispose: (ctx: McpAuditContext) => void | Promise<void>;
  },
): void {
  suite(label, () => {
    let sharedContext: McpAuditContext | undefined;
    let guard: UiInteractionGuard;

    suiteSetup(() => {
      if (options.shared) {
        sharedContext = options.create();
      }
    });

    suiteTeardown(async () => {
      if (sharedContext) {
        await options.dispose(sharedContext);
        sharedContext = undefined;
      }
    });

    setup(() => {
      guard = new UiInteractionGuard();
    });

    teardown(() => {
      try {
        guard.assertNoUi();
      } finally {
        guard.dispose();
      }
    });

    for (const audit of auditsFor(harness)) {
      test(`${audit.tool}: сценарии матрицы без UI`, async function () {
        this.timeout(60_000);
        assert.ok(audit.scenarios.length > 0, `${audit.tool}: в матрице нет ни одного сценария`);
        const fresh = options.shared ? undefined : await options.create();
        const context = options.shared ? sharedContext : fresh;
        assert.ok(context, `${audit.tool}: стенд не создан`);
        try {
          for (const scenario of audit.scenarios) {
            if (process.platform === 'win32' && scenario.skipOnWindows === true) {
              this.skip();
              return;
            }
            guard.reset();
            await scenario.run(context);
            guard.assertNoUi();
          }
        } finally {
          if (fresh) {
            await options.dispose(fresh);
          }
        }
      });
    }
  });
}

suite('MCP no-UI audit: полнота матрицы 102 инструментов', () => {
  test('каждая группа зарегистрированных tool имеет сценарий; непокрытый tool перечисляется в ошибке', () => {
    const registered = collectRegisteredToolNames();
    assert.strictEqual(registered.direct.length, 76, 'ожидалось 76 прямых tools registerTools');
    assert.strictEqual(registered.add.length, 12, 'ожидалось 12 add-tools McpAddToolsRegistration');
    assert.strictEqual(registered.debug.length, 14, 'ожидалось 14 инструментов onecdev_debug_*');
    const all = [...registered.direct, ...registered.add, ...registered.debug];
    assert.strictEqual(new Set(all).size, 102, 'итого должно быть 102 уникальных имени');
    assert.strictEqual(MCP_NO_UI_MATRIX.length, 102, 'матрица должна содержать ровно 102 записи');
    assert.strictEqual(
      new Set(MCP_NO_UI_MATRIX.map((item) => item.tool)).size,
      102,
      'имена инструментов в матрице должны быть уникальны',
    );

    const uncovered = findUncoveredTools(all, MCP_NO_UI_MATRIX);
    assert.deepStrictEqual(
      uncovered,
      [],
      `в матрице MCP_NO_UI_MATRIX нет сценариев для зарегистрированных инструментов: ${uncovered.join(', ')}`,
    );
    const stale = findStaleMatrixTools(all, MCP_NO_UI_MATRIX);
    assert.deepStrictEqual(stale, [], `матрица содержит незарегистрированные инструменты: ${stale.join(', ')}`);
  });

  test('в каждой группе стендов есть штатный и ошибочный/конфликтный сценарий', () => {
    const harnesses: readonly McpAuditHarnessKind[] = ['cf', 'cfe', 'add', 'repository', 'debug'];
    for (const harness of harnesses) {
      const scenarios = MCP_NO_UI_MATRIX
        .filter((item) => item.harness === harness)
        .flatMap((item) => item.scenarios);
      assert.ok(
        scenarios.some((scenario) => scenario.branch === 'success'),
        `${harness}: в матрице нет штатного сценария`,
      );
      assert.ok(
        scenarios.some((scenario) => scenario.branch === 'error' || scenario.branch === 'decision'),
        `${harness}: в матрице нет ошибочного или конфликтного сценария`,
      );
    }
  });

  test('контрольная проверка ловушки: новый tool без сценария даёт непустой список непокрытых', () => {
    const registered = collectRegisteredToolNames();
    const all = [...registered.direct, ...registered.add, ...registered.debug];
    const withNewTool = [...all, 'onecdev_fake_new_tool'];
    const uncovered = findUncoveredTools(withNewTool, MCP_NO_UI_MATRIX);
    assert.deepStrictEqual(uncovered, ['onecdev_fake_new_tool']);
    assert.ok(
      `в матрице нет сценариев для зарегистрированных инструментов: ${uncovered.join(', ')}`.includes('onecdev_fake_new_tool'),
    );
  });
});

registerSuite('MCP no-UI audit: прямые инструменты CF', 'cf', {
  shared: true,
  create: createCfAuditHarness,
  dispose: disposeCfAuditHarness,
});

registerSuite('MCP no-UI audit: CFE-мосты', 'cfe', {
  shared: true,
  create: createCfeAuditHarness,
  dispose: disposeCfAuditHarness,
});

registerSuite('MCP no-UI audit: add-tools (12)', 'add', {
  shared: true,
  create: createAddAuditHarness,
  dispose: disposeCfAuditHarness,
});

registerSuite('MCP no-UI audit: операции хранилища', 'repository', {
  shared: false,
  create: createRepositoryAuditHarness,
  dispose: disposeRepositoryAuditHarness,
});

registerSuite('MCP no-UI audit: инструменты отладки', 'debug', {
  shared: false,
  create: () => Promise.resolve(createDebugAuditHarness()),
  dispose: disposeDebugAuditHarness,
});

// ─── Отдельный блок UI-регрессии пользовательских команд ───────────────────

const UI_CFE_EVOLC = path.resolve(__dirname, '../../../example/2.20/src/cfe/EVOLC');
const UI_DEBUG_PROBE = path.resolve(__dirname, '../../../src/test/fixtures/debug-probe');

function createUiExtensionDeps(overrides: Partial<ExtensionCommandsDeps> = {}): ExtensionCommandsDeps {
  const notCalled = (name: string): (() => never) => () => {
    throw new Error(`UI-регрессия: неожиданный вызов ${name}`);
  };
  return {
    ...DEFAULT_EXTENSION_COMMANDS_DEPS,
    listDatabaseExtensions: notCalled('listDatabaseExtensions'),
    decompileExtension: notCalled('decompileExtension'),
    decompileMainConfiguration: notCalled('decompileMainConfiguration'),
    updateMainConfiguration: notCalled('updateMainConfiguration'),
    updateExtension: notCalled('updateExtension'),
    ...overrides,
  };
}

function createUiCommandServices(
  workspaceRoot: string,
  overrides: Partial<CommandServices> = {},
): CommandServices {
  const base = {
    treeProvider: {
      getEntries: () => [],
      refresh: () => undefined,
    } as unknown as CommandServices['treeProvider'],
    workspaceFolder: { uri: vscode.Uri.file(workspaceRoot), name: 'ui-regression', index: 0 },
    outputChannel: { appendLine: () => undefined } as unknown as vscode.OutputChannel,
    standaloneServerService: {
      refreshHealth: () => Promise.resolve({ configured: false, state: 'stopped' }),
      stop: () => Promise.resolve(),
      start: () => Promise.resolve(),
    } as unknown as CommandServices['standaloneServerService'],
    getChangedConfigurations: () => [],
    markConfigurationsClean: () => undefined,
    setTreeProcessingState: () => undefined,
    reloadEntries: () => Promise.resolve(),
    refreshActionsView: () => undefined,
    repositoryService: {
      resolveTargetByConfigRoot: () => null,
    } as unknown as CommandServices['repositoryService'],
    projectSecretStorage: {} as CommandServices['projectSecretStorage'],
    configurationOperationGuard: new ConfigurationOperationGuard(),
  };
  return { ...base, ...overrides } as unknown as CommandServices;
}

function createUiRepositoryServices(ctx: McpAuditContext): CommandServices {
  return {
    ...ctx.services,
    scanUnloadedChanges: (entry: ConfigEntry) => Promise.resolve({
      entry,
      name: 'ТорговыйУчет',
      hasBaseline: true,
      changed: new Set<string>(),
      deleted: new Set<string>(),
      baseline: {},
    }),
  };
}

function createUiWorkspace(): { readonly root: string; readonly cfRoot: string; readonly cfeRoot: string; dispose(): void } {
  const root = createTempDir('onecdev-mcp-ui-');
  const cfRoot = path.join(root, 'src', 'cf');
  const cfeRoot = path.join(root, 'src', 'cfe', 'EVOLC');
  fs.mkdirSync(path.dirname(cfRoot), { recursive: true });
  fs.cpSync(EXAMPLE_CF_220, cfRoot, { recursive: true });
  fs.mkdirSync(path.dirname(cfeRoot), { recursive: true });
  fs.cpSync(UI_CFE_EVOLC, cfeRoot, { recursive: true });
  return { root, cfRoot, cfeRoot, dispose: () => removeTempDir(root) };
}

suite('MCP no-UI audit: UI-регрессия пользовательских команд', function () {
  this.timeout(60_000);

  interface WindowSlot {
    showInformationMessage: (...args: unknown[]) => Promise<unknown>;
    showWarningMessage: (...args: unknown[]) => Promise<unknown>;
    showErrorMessage: (...args: unknown[]) => Promise<unknown>;
    showQuickPick: (...args: unknown[]) => Promise<unknown>;
    showInputBox: (...args: unknown[]) => Promise<unknown>;
    createQuickPick: (...args: unknown[]) => unknown;
  }

  const windowRef = vscode.window as unknown as WindowSlot;
  let originals: WindowSlot;
  let uiContext: vscode.ExtensionContext;
  const servicesBox: { current: CommandServices } = { current: createUiCommandServices(os.tmpdir()) };
  const depsBox: { current: ExtensionCommandsDeps } = { current: createUiExtensionDeps() };
  const repositoryDepsBox: { current: RepositoryFileSyncDeps } = { current: DEFAULT_REPOSITORY_FILE_SYNC_DEPS };
  const servicesProxy = new Proxy({}, {
    get: (_target, prop: PropertyKey): unknown => Reflect.get(servicesBox.current, prop),
  }) as CommandServices;
  const depsProxy = new Proxy({}, {
    get: (_target, prop: PropertyKey): unknown => Reflect.get(depsBox.current, prop),
  }) as ExtensionCommandsDeps;
  const repositoryDepsProxy = new Proxy({}, {
    get: (_target, prop: PropertyKey): unknown => Reflect.get(repositoryDepsBox.current, prop),
  }) as RepositoryFileSyncDeps;

  let infoCalls: { readonly message: string; readonly args: readonly unknown[] }[];
  let warningCalls: { readonly message: string; readonly args: readonly unknown[] }[];
  let errorCalls: { readonly message: string; readonly args: readonly unknown[] }[];
  let quickPickCalls: { readonly items: readonly unknown[]; readonly options: unknown }[];
  let inputBoxCalls: readonly unknown[];
  let createQuickPickCalls: { readonly title: string; readonly items: readonly vscode.QuickPickItem[] }[];
  let infoAnswers: (string | undefined)[];
  let warningAnswers: (string | undefined)[];
  let quickPickResolver: (items: readonly unknown[], options: unknown) => unknown;
  let inputAnswer: string | undefined;
  let createPickerChooser: (items: readonly vscode.QuickPickItem[]) => readonly vscode.QuickPickItem[];

  function createFakeQuickPick(): vscode.QuickPick<vscode.QuickPickItem> {
    const selection = new vscode.EventEmitter<readonly vscode.QuickPickItem[]>();
    const accept = new vscode.EventEmitter<void>();
    const hide = new vscode.EventEmitter<void>();
    const state = {
      title: '',
      placeholder: '',
      items: [] as readonly vscode.QuickPickItem[],
      selectedItems: [] as readonly vscode.QuickPickItem[],
    };
    const picker = {
      get title() { return state.title; },
      set title(value: string) { state.title = value; },
      get placeholder() { return state.placeholder; },
      set placeholder(value: string) { state.placeholder = value; },
      get items() { return state.items; },
      set items(value: readonly vscode.QuickPickItem[]) { state.items = value; },
      get selectedItems() { return state.selectedItems; },
      set selectedItems(value: readonly vscode.QuickPickItem[]) {
        state.selectedItems = value;
        selection.fire(value);
      },
      canSelectMany: false,
      onDidChangeSelection: selection.event,
      onDidAccept: accept.event,
      onDidHide: hide.event,
      show: (): void => {
        createQuickPickCalls.push({ title: state.title, items: [...state.items] });
        const chosen = createPickerChooser(state.items);
        if (chosen.length === 0) {
          hide.fire();
          return;
        }
        state.selectedItems = chosen;
        accept.fire();
      },
      hide: (): void => { hide.fire(); },
      dispose: (): void => {
        selection.dispose();
        accept.dispose();
        hide.dispose();
      },
    };
    return picker as unknown as vscode.QuickPick<vscode.QuickPickItem>;
  }

  suiteSetup(() => {
    uiContext = { subscriptions: [] } as unknown as vscode.ExtensionContext;
    registerExtensionCommands(uiContext, servicesProxy, depsProxy);
    registerRepositoryCommands(uiContext, servicesProxy, repositoryDepsProxy);
    originals = {
      showInformationMessage: windowRef.showInformationMessage,
      showWarningMessage: windowRef.showWarningMessage,
      showErrorMessage: windowRef.showErrorMessage,
      showQuickPick: windowRef.showQuickPick,
      showInputBox: windowRef.showInputBox,
      createQuickPick: windowRef.createQuickPick,
    };
    windowRef.showInformationMessage = (message: unknown, ...args: unknown[]) => {
      infoCalls.push({ message: String(message), args });
      return Promise.resolve(infoAnswers.shift());
    };
    windowRef.showWarningMessage = (message: unknown, ...args: unknown[]) => {
      warningCalls.push({ message: String(message), args });
      return Promise.resolve(warningAnswers.shift());
    };
    windowRef.showErrorMessage = (message: unknown, ...args: unknown[]) => {
      errorCalls.push({ message: String(message), args });
      return Promise.resolve(undefined);
    };
    windowRef.showQuickPick = (items: unknown, options?: unknown) => {
      const list = Array.isArray(items) ? items : [];
      quickPickCalls.push({ items: list, options });
      return Promise.resolve(quickPickResolver(list, options));
    };
    windowRef.showInputBox = (options?: unknown) => {
      inputBoxCalls = [...inputBoxCalls, options];
      return Promise.resolve(inputAnswer);
    };
    windowRef.createQuickPick = () => createFakeQuickPick();
  });

  suiteTeardown(() => {
    windowRef.showInformationMessage = originals.showInformationMessage;
    windowRef.showWarningMessage = originals.showWarningMessage;
    windowRef.showErrorMessage = originals.showErrorMessage;
    windowRef.showQuickPick = originals.showQuickPick;
    windowRef.showInputBox = originals.showInputBox;
    windowRef.createQuickPick = originals.createQuickPick;
    (uiContext.subscriptions as vscode.Disposable[]).forEach((subscription) => { subscription.dispose(); });
  });

  setup(() => {
    servicesBox.current = createUiCommandServices(os.tmpdir());
    depsBox.current = createUiExtensionDeps();
    repositoryDepsBox.current = {
      ...DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
      isFileSyncEnabled: () => false,
      getDirtyFilePaths: () => [],
    };
    infoCalls = [];
    warningCalls = [];
    errorCalls = [];
    quickPickCalls = [];
    inputBoxCalls = [];
    createQuickPickCalls = [];
    infoAnswers = [];
    warningAnswers = [];
    quickPickResolver = () => undefined;
    inputAnswer = undefined;
    createPickerChooser = (items) => items.length > 1 ? [items[1]] : [];
  });

  test('importConfigurations без запроса показывает QuickPick и импортирует выбранную конфигурацию', async () => {
    const workspace = createUiWorkspace();
    try {
      const runs: string[] = [];
      servicesBox.current = createUiCommandServices(workspace.root, {
        treeProvider: {
          getEntries: () => [
            { kind: 'cf', rootPath: workspace.cfRoot },
            { kind: 'cfe', rootPath: workspace.cfeRoot },
          ],
          refresh: () => undefined,
        } as unknown as CommandServices['treeProvider'],
      });
      depsBox.current = createUiExtensionDeps({
        decompileMainConfiguration: (name) => {
          runs.push(name);
          return Promise.resolve(true);
        },
        decompileExtension: (name) => {
          runs.push(name);
          return Promise.resolve(true);
        },
      });

      const outcome = await vscode.commands.executeCommand('onecdev.importConfigurations');

      assert.deepStrictEqual(outcome, { status: 'done', completed: ['ТорговыйУчет'] });
      assert.deepStrictEqual(runs, ['ТорговыйУчет']);
      assert.strictEqual(createQuickPickCalls.length, 1, 'ожидался интерактивный выбор целей импорта');
      assert.strictEqual(createQuickPickCalls[0].title, 'Что импортировать');
      assert.ok(createQuickPickCalls[0].items.length >= 2);
    } finally {
      workspace.dispose();
    }
  });

  test('updateChangedConfigurations без запроса показывает QuickPick и обновляет выбранную конфигурацию', async () => {
    const workspace = createUiWorkspace();
    try {
      const runs: string[] = [];
      servicesBox.current = createUiCommandServices(workspace.root, {
        getChangedConfigurations: () => [
          { kind: 'cf', rootPath: workspace.cfRoot, name: 'ТорговыйУчет', changedFilesCount: 1 },
          { kind: 'cfe', rootPath: workspace.cfeRoot, name: 'EVOLC', changedFilesCount: 1 },
        ],
      });
      depsBox.current = createUiExtensionDeps({
        updateMainConfiguration: (name) => {
          runs.push(name);
          return Promise.resolve(true);
        },
        updateExtension: (name) => {
          runs.push(name);
          return Promise.resolve(true);
        },
      });
      createPickerChooser = (items) => items.length > 2 ? [items[2]] : [];

      const outcome = await vscode.commands.executeCommand('onecdev.updateChangedConfigurations');

      assert.deepStrictEqual(outcome, { status: 'done', completed: ['EVOLC'] });
      assert.deepStrictEqual(runs, ['EVOLC']);
      assert.strictEqual(createQuickPickCalls.length, 1, 'ожидался интерактивный выбор целей обновления');
      assert.strictEqual(createQuickPickCalls[0].title, 'Что обновлять');
    } finally {
      workspace.dispose();
    }
  });

  test('updateChangedConfigurations без запроса без изменений показывает уведомление', async () => {
    servicesBox.current = createUiCommandServices(os.tmpdir(), { getChangedConfigurations: () => [] });

    const outcome = await vscode.commands.executeCommand('onecdev.updateChangedConfigurations');

    assert.deepStrictEqual(outcome, { status: 'no-changes' });
    assert.deepStrictEqual(
      infoCalls.map((call) => call.message),
      ['Изменений в конфигурациях не обнаружено.'],
    );
    assert.strictEqual(quickPickCalls.length, 0);
  });

  test('importConfigurations без запроса без целей показывает предупреждение', async () => {
    const missingRoot = path.join(os.tmpdir(), 'onecdev-ui-missing-root');
    servicesBox.current = createUiCommandServices(missingRoot);

    const outcome = await vscode.commands.executeCommand('onecdev.importConfigurations');

    assert.deepStrictEqual(outcome, { status: 'no-targets' });
    assert.strictEqual(warningCalls.length, 1);
    assert.match(warningCalls[0].message, /Нет каталога src\/cf для импорта/);
    assert.strictEqual(createQuickPickCalls.length, 0);
  });

  test('repository.lock UI: спрашивает режим рекурсии и показывает уведомление о захвате', async () => {
    const ctx = await createRepositoryAuditHarness();
    try {
      servicesBox.current = createUiRepositoryServices(ctx);
      const cliCommands: string[] = [];
      repositoryDepsBox.current = {
        ...DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
        runRepositoryCli: (request) => {
          cliCommands.push(request.command);
          return Promise.resolve({ status: 'done' });
        },
        isFileSyncEnabled: () => false,
        getDirtyFilePaths: () => [],
      };
      quickPickResolver = (items) => {
        const choices = items as readonly { readonly value?: boolean }[];
        return choices.find((item) => item.value === false);
      };
      const node = {
        xmlPath: path.join(ctx.cfRoot, 'Configuration.xml'),
        nodeKind: 'configuration',
        label: 'ТорговыйУчет',
      };

      await vscode.commands.executeCommand('onecdev.repository.lock', node);

      assert.strictEqual(quickPickCalls.length, 1, 'ожидался диалог выбора режима захвата');
      assert.strictEqual(
        (quickPickCalls[0].options as { readonly title?: string } | undefined)?.title,
        'Захват объектов',
      );
      assert.deepStrictEqual(cliCommands, ['repository-lock']);
      assert.ok(
        infoCalls.some((call) => call.message.includes('захвачены')),
        'ожидалось уведомление об успешном захвате',
      );
    } finally {
      disposeRepositoryAuditHarness(ctx);
    }
  });

  test('repository.update UI: спрашивает режим рекурсии и показывает уведомление о получении', async () => {
    const ctx = await createRepositoryAuditHarness();
    try {
      servicesBox.current = createUiRepositoryServices(ctx);
      const cliCommands: string[] = [];
      repositoryDepsBox.current = {
        ...DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
        runRepositoryCli: (request) => {
          cliCommands.push(request.command);
          return Promise.resolve({ status: 'done' });
        },
        isFileSyncEnabled: () => false,
        getDirtyFilePaths: () => [],
      };
      quickPickResolver = (items) => {
        const choices = items as readonly { readonly value?: boolean }[];
        return choices.find((item) => item.value === false);
      };
      const node = {
        xmlPath: path.join(ctx.cfRoot, 'Configuration.xml'),
        nodeKind: 'configuration',
        label: 'ТорговыйУчет',
      };

      await vscode.commands.executeCommand('onecdev.repository.update', node);

      assert.strictEqual(quickPickCalls.length, 1, 'ожидался диалог выбора режима получения');
      assert.deepStrictEqual(cliCommands, ['repository-update']);
      assert.ok(
        infoCalls.some((call) => call.message.includes('получены из хранилища')),
        'ожидалось уведомление об успешном получении',
      );
    } finally {
      disposeRepositoryAuditHarness(ctx);
    }
  });

  test('repository.fullUpdate UI: запускает получение без модального подтверждения и сообщает о сбое выгрузки', async () => {
    const ctx = await createRepositoryAuditHarness();
    try {
      servicesBox.current = createUiRepositoryServices(ctx);
      let cliCalls = 0;
      repositoryDepsBox.current = {
        ...DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
        runRepositoryCli: () => {
          cliCalls += 1;
          return Promise.resolve({ status: 'done' });
        },
        dumpToTemp: () => Promise.resolve({ ok: false, reason: 'тестовый сбой выгрузки' }),
        isFileSyncEnabled: () => false,
        getDirtyFilePaths: () => [],
      };
      const node = {
        xmlPath: path.join(ctx.cfRoot, 'Configuration.xml'),
        nodeKind: 'configuration',
        label: 'ТорговыйУчет',
      };

      await vscode.commands.executeCommand('onecdev.repository.fullUpdate', node);

      assert.strictEqual(
        warningCalls.some((call) => call.message === 'Обновить конфигурацию из хранилища'),
        false,
        'полное обновление #314 не показывает общий модальный диалог подтверждения'
      );
      assert.strictEqual(cliCalls, 1, 'получение из хранилища запускается без подтверждения');
      assert.ok(
        [...warningCalls, ...errorCalls].some((call) => call.message.includes('тестовый сбой выгрузки')),
        'сбой выгрузки должен показываться пользователю'
      );
    } finally {
      disposeRepositoryAuditHarness(ctx);
    }
  });

  test('интерактивная отладка сохраняет предупреждение об изменениях и переход в настройки окружения', async () => {
    const root = createTempDir('onecdev-mcp-ui-debug-');
    const cf = path.join(root, 'cf');
    fs.cpSync(UI_DEBUG_PROBE, cf, { recursive: true });
    const folder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(root), name: 'ui-debug', index: 0 };
    const entries: ConfigEntry[] = [{ rootPath: cf, kind: 'cf' }];
    let changed = true;
    const controller = new DebugSessionController({
      folder,
      entries: () => entries,
      hasChanges: () => changed,
      adapter: {} as never,
      registry: {} as never,
      infoBases: { scan: () => ({ bases: [], sources: [], warnings: [] }) },
    });
    const internals = controller as unknown as {
      prepare(options: { readonly interactive?: boolean }): Promise<unknown>;
    };
    const activeEditorDescriptor = Object.getOwnPropertyDescriptor(vscode.window, 'activeTextEditor');
    try {
      Object.defineProperty(vscode.window, 'activeTextEditor', { configurable: true, value: undefined });
      warningAnswers = [undefined];
      const first = await internals.prepare({ interactive: true });

      assert.strictEqual(first, undefined);
      assert.ok(
        warningCalls.some((call) => call.message.includes('Есть изменения')),
        'интерактивная отладка должна предупредить о незагруженных изменениях',
      );

      changed = false;
      warningCalls = [];
      infoCalls = [];
      quickPickCalls = [];
      infoAnswers = ['Настроить окружение'];
      const originalExecute = vscode.commands.executeCommand;
      const executed: string[] = [];
      (vscode.commands as unknown as { executeCommand: (...args: unknown[]) => Thenable<unknown> }).executeCommand =
        (...args: unknown[]) => {
          executed.push(String(args[0]));
          return Promise.resolve(undefined);
        };
      try {
        const second = await internals.prepare({ interactive: true });

        assert.strictEqual(second, undefined);
        assert.ok(
          infoCalls.some((call) => call.message === 'Не найдена зарегистрированная база 1С'),
          'интерактивный выбор базы должен показать информационное сообщение',
        );
        assert.deepStrictEqual(executed, ['onecdev.configureEnvironment']);
      } finally {
        (vscode.commands as unknown as { executeCommand: unknown }).executeCommand = originalExecute;
      }
    } finally {
      if (activeEditorDescriptor) {
        Object.defineProperty(vscode.window, 'activeTextEditor', activeEditorDescriptor);
      }
      removeTempDir(root);
    }
  });
});
