import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  BaselineConfigurationRequiredError,
  type BaselineDiagnosticSelection,
  type BaselineRestoreSelection,
  type BslDiagnosticsBaselineService,
  type PreparedBaselineChange,
} from '../../infra/bsl/BslDiagnosticsBaselineService';
import type { BaselineEntry, BaselineRange } from '../../infra/bsl/BslDiagnosticsBaselineFormat';
import { diagnosticFingerprint } from '../../infra/bsl/BslDiagnosticsBaselineFormat';
import { BslAnalyzerConfigService } from '../../infra/environment/BslAnalyzerConfigService';
import {
  BSL_BASELINE_COMMAND_IDS,
  BslBaselineCodeActionProvider,
  diagnosticCodeText,
  registerBslBaselineCommands,
  type BslBaselineCommandServices,
} from '../../ui/commands/bsl/BslBaselineCommands';

function makeEntry(overrides: Partial<BaselineEntry> = {}): BaselineEntry {
  const base = {
    path: 'src/Main.bsl',
    code: 'SelfAssign',
    snippet: 'А = А;',
    occurrence: 0,
    message: 'Присваивание переменной самой себе',
    severity: 'Major',
    range: { start_line: 1, start_column: 4, end_line: 1, end_column: 9 },
  };
  const values = { ...base, ...overrides };
  return {
    ...values,
    fingerprint: overrides.fingerprint ?? diagnosticFingerprint(values.path, values.code, values.snippet, values.occurrence),
  };
}

function bumpVersion(document: vscode.TextDocument): void {
  (document as unknown as { version: number }).version += 1;
}

function preparedChange(root: string, overrides: Partial<PreparedBaselineChange> = {}): PreparedBaselineChange {
  return {
    operation: 'accept',
    config: {
      kind: 'file',
      relativePath: 'baseline.json',
      absPath: path.join(root, 'baseline.json'),
      configContent: '',
    },
    source: {
      absPath: path.join(root, 'src', 'Main.bsl'),
      relativePath: 'src/Main.bsl',
      sha256: 'a'.repeat(64),
    },
    snapshot: { kind: 'file', exists: true, sha256: 'b'.repeat(64) },
    seed: { kind: 'file', scope: { source_root: 'src', extensions: [] } },
    entriesToAdd: [],
    fingerprintsToRemove: [],
    removedEntries: [],
    protectedSkipped: 0,
    ...overrides,
  };
}

interface FakeImplementation {
  assertAnalyzerCompatible?: () => Promise<void>;
  getAcceptedForFile?: (filePath: string) => Promise<BaselineEntry[]>;
  prepareAccept?: (filePath: string, selection: BaselineDiagnosticSelection) => Promise<PreparedBaselineChange>;
  prepareRestore?: (filePath: string, selection: BaselineRestoreSelection) => Promise<PreparedBaselineChange>;
  commitPrepared?: (prepared: PreparedBaselineChange) => Promise<{ added: number; removed: number }>;
}

suite('BslBaselineCommands — Code Action, команды и подтверждения', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-bsl-commands-'));
  const filePath = path.join(root, 'src', 'Main.bsl');
  const fileUri = vscode.Uri.file(filePath);
  const logs: string[] = [];
  const errors: string[] = [];
  const errorArguments: unknown[][] = [];
  const infos: string[] = [];
  const warnings: { message: string; options: unknown }[] = [];
  const configNotifications: string[] = [];
  const configNotifiedPaths: string[] = [];
  let quickPickItems: readonly vscode.QuickPickItem[] = [];
  let quickPickResult: vscode.QuickPickItem | undefined;
  let quickPickResultQueue: (vscode.QuickPickItem | undefined)[] = [];
  let warningResult: string | undefined;
  let errorActionResult: string | undefined;
  let onWarning: (() => void) | undefined;
  let fakeDocument: vscode.TextDocument | undefined;
  let openDocumentError: Error | undefined;
  let lspMode: 'bsl-analyzer' | 'off' = 'bsl-analyzer';
  let lspRunning = true;
  let impl: FakeImplementation = {};
  let treeEntries: { kind: string; rootPath: string }[] = [];
  const calls: string[] = [];
  const notifications: string[][] = [];
  let subscriptions: vscode.Disposable[] = [];
  let configService: BslAnalyzerConfigService;
  const configPath = path.join(root, 'bsl-analyzer.toml');

  const originalShowErrorMessage = vscode.window.showErrorMessage;
  const originalShowInformationMessage = vscode.window.showInformationMessage;
  const originalShowWarningMessage = vscode.window.showWarningMessage;
  const originalShowQuickPick = vscode.window.showQuickPick;
  const originalOpenTextDocument = vscode.workspace.openTextDocument;

  const services: BslBaselineCommandServices = {
    bslBaselineService: {
      assertAnalyzerCompatible: () => (impl.assertAnalyzerCompatible ?? (() => Promise.resolve()))(),
      getAcceptedForFile: (target: string) => {
        calls.push(`getAccepted:${target}`);
        return (impl.getAcceptedForFile ?? (() => Promise.resolve([])))(target);
      },
      prepareAccept: (target: string, selection: BaselineDiagnosticSelection) => {
        calls.push(`prepareAccept:${selection.kind}`);
        return (impl.prepareAccept ?? (() => Promise.reject(new Error('нет prepareAccept'))))(target, selection);
      },
      prepareRestore: (target: string, selection: BaselineRestoreSelection) => {
        calls.push(`prepareRestore:${selection.kind}`);
        return (impl.prepareRestore ?? (() => Promise.reject(new Error('нет prepareRestore'))))(target, selection);
      },
      commitPrepared: (prepared: PreparedBaselineChange) => {
        calls.push('commitPrepared');
        return (impl.commitPrepared ?? (() => Promise.resolve({ added: 0, removed: 0 })))(prepared);
      },
    } as unknown as BslDiagnosticsBaselineService,
    lspManager: {
      get mode() {
        return lspMode;
      },
      isAnalyzerRunning: () => lspRunning,
      notifyBaselineChanged: (documentUri: string) => {
        notifications.push([documentUri]);
        return Promise.resolve();
      },
      notifyConfigChanged: (documentUri: string, configPath: string) => {
        configNotifications.push(documentUri);
        configNotifiedPaths.push(configPath);
        return Promise.resolve();
      },
    },
    get bslAnalyzerConfigService() {
      return configService;
    },
    treeProvider: {
      getEntries: () => treeEntries as unknown as ReturnType<BslBaselineCommandServices['treeProvider']['getEntries']>,
    },
    outputChannel: {
      appendLine: (line: string) => { logs.push(line); },
    } as unknown as vscode.OutputChannel,
  };

  const docValues: Record<string, unknown> = {};

  function fakeDoc(overrides: { languageId?: string; isDirty?: boolean; version?: number; uri?: vscode.Uri } = {}): vscode.TextDocument {
    for (const key of Object.keys(docValues)) {
      Reflect.deleteProperty(docValues, key);
    }
    docValues.uri = overrides.uri ?? fileUri;
    docValues.languageId = overrides.languageId ?? 'bsl';
    docValues.isDirty = overrides.isDirty ?? false;
    docValues.version = overrides.version ?? 1;
    return docValues as unknown as vscode.TextDocument;
  }

  function reset(): void {
    logs.length = 0;
    errors.length = 0;
    errorArguments.length = 0;
    infos.length = 0;
    warnings.length = 0;
    configNotifications.length = 0;
    configNotifiedPaths.length = 0;
    calls.length = 0;
    notifications.length = 0;
    quickPickItems = [];
    quickPickResult = undefined;
    quickPickResultQueue = [];
    warningResult = undefined;
    errorActionResult = undefined;
    onWarning = undefined;
    fakeDocument = undefined;
    openDocumentError = undefined;
    lspMode = 'bsl-analyzer';
    lspRunning = true;
    impl = {};
    treeEntries = [];
    fs.rmSync(configPath, { force: true });
    configService.setSourceExcludeSupport('unknown');
  }

  function writeConfig(content: string): void {
    fs.writeFileSync(configPath, content, 'utf8');
  }

  function readConfig(): string {
    return fs.readFileSync(configPath, 'utf8');
  }

  function backdateConfig(): number {
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(configPath, past, past);
    return fs.statSync(configPath).mtimeMs;
  }

  function range(): BaselineRange {
    return { start_line: 1, start_column: 4, end_line: 1, end_column: 9 };
  }

  suiteSetup(() => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, 'Процедура Тест()\n    А = А;\nКонецПроцедуры\n', 'utf8');
    configService = new BslAnalyzerConfigService(root, { appendLine: (line) => { logs.push(line); } });
    const context = { subscriptions: [] } as unknown as vscode.ExtensionContext;
    registerBslBaselineCommands(context, services);
    subscriptions = context.subscriptions;

    const windowRef = vscode.window as unknown as {
      showErrorMessage: (...args: unknown[]) => Promise<unknown>;
      showInformationMessage: (...args: unknown[]) => Promise<unknown>;
      showWarningMessage: (...args: unknown[]) => Promise<unknown>;
      showQuickPick: (items: readonly vscode.QuickPickItem[]) => Promise<unknown>;
    };
    windowRef.showErrorMessage = (...args: unknown[]) => {
      errors.push(String(args[0]));
      errorArguments.push(args);
      return Promise.resolve(errorActionResult);
    };
    windowRef.showInformationMessage = (...args: unknown[]) => {
      infos.push(String(args[0]));
      return Promise.resolve(undefined);
    };
    windowRef.showWarningMessage = (...args: unknown[]) => {
      warnings.push({ message: String(args[0]), options: args[1] });
      onWarning?.();
      return Promise.resolve(warningResult);
    };
    windowRef.showQuickPick = (items: readonly vscode.QuickPickItem[]) => {
      quickPickItems = items;
      return Promise.resolve(quickPickResultQueue.length > 0 ? quickPickResultQueue.shift() : quickPickResult);
    };

    const workspaceRef = vscode.workspace as unknown as {
      openTextDocument: (...args: unknown[]) => Promise<vscode.TextDocument>;
    };
    const original = originalOpenTextDocument.bind(vscode.workspace) as (...args: unknown[]) => Promise<vscode.TextDocument>;
    workspaceRef.openTextDocument = (...args: unknown[]) => {
      if (openDocumentError) {
        return Promise.reject(openDocumentError);
      }
      return fakeDocument ? Promise.resolve(fakeDocument) : original(...args);
    };
  });

  suiteTeardown(() => {
    for (const subscription of subscriptions) {
      subscription.dispose();
    }
    const windowRef = vscode.window as unknown as Record<string, unknown>;
    windowRef.showErrorMessage = originalShowErrorMessage;
    windowRef.showInformationMessage = originalShowInformationMessage;
    windowRef.showWarningMessage = originalShowWarningMessage;
    windowRef.showQuickPick = originalShowQuickPick;
    const workspaceRef = vscode.workspace as unknown as Record<string, unknown>;
    workspaceRef.openTextDocument = originalOpenTextDocument;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  setup(reset);

  test('diagnosticCodeText обрабатывает строку, число, объект и undefined', () => {
    assert.strictEqual(diagnosticCodeText('SelfAssign'), 'SelfAssign');
    assert.strictEqual(diagnosticCodeText(42), '42');
    assert.strictEqual(diagnosticCodeText({ value: 'CodeOutOfRegion', target: fileUri }), 'CodeOutOfRegion');
    assert.strictEqual(diagnosticCodeText(undefined), undefined);
  });

  test('Code Action: только BSL Analyzer, не защищённые, с сериализуемым диапазоном', () => {
    fakeDocument = fakeDoc();
    const provider = new BslBaselineCodeActionProvider();
    const makeDiagnostic = (code: vscode.Diagnostic['code'], source = 'bsl-analyzer'): vscode.Diagnostic => {
      const diagnostic = new vscode.Diagnostic(new vscode.Range(1, 4, 1, 9), 'msg', vscode.DiagnosticSeverity.Warning);
      diagnostic.source = source;
      diagnostic.code = code;
      return diagnostic;
    };
    const context = {
      diagnostics: [
        makeDiagnostic('SelfAssign'),
        makeDiagnostic({ value: 'CodeOutOfRegion', target: fileUri }),
        makeDiagnostic(undefined),
        makeDiagnostic('UnknownSuppressionCode'),
        makeDiagnostic('SuppressionWithoutCode'),
        makeDiagnostic('SelfAssign', 'other'),
        makeDiagnostic(7),
      ],
      triggerKind: vscode.CodeActionTriggerKind.Invoke,
    } as unknown as vscode.CodeActionContext;
    const actions = provider.provideCodeActions(
      fakeDocument,
      new vscode.Range(0, 0, 0, 0),
      context
    );
    assert.deepStrictEqual(actions.map((action) => action.title), [
      'Принять замечание',
      'Принять замечание',
      'Принять замечание',
    ]);
    assert.strictEqual(actions[0].kind, vscode.CodeActionKind.QuickFix);
    const command0 = actions[0].command;
    const command1 = actions[1].command;
    const command2 = actions[2].command;
    assert.ok(command0);
    assert.ok(command1);
    assert.ok(command2);
    assert.strictEqual(command0.command, BSL_BASELINE_COMMAND_IDS.acceptDiagnostic);
    assert.deepStrictEqual(command0.arguments, [fileUri.toString(), 'SelfAssign', range()]);
    assert.deepStrictEqual(command1.arguments, [fileUri.toString(), 'CodeOutOfRegion', range()]);
    assert.deepStrictEqual(command2.arguments, [fileUri.toString(), '7', range()]);
  });

  test('принятие одного замечания через команду', async () => {
    fakeDocument = fakeDoc();
    const entry = makeEntry();
    impl = {
      prepareAccept: (_target, selection) => {
        assert.deepStrictEqual(selection, { kind: 'single', code: 'SelfAssign', range: range() });
        return Promise.resolve(preparedChange(root, { entriesToAdd: [entry] }));
      },
      commitPrepared: () => Promise.resolve({ added: 1, removed: 0 }),
    };
    await vscode.commands.executeCommand(
      BSL_BASELINE_COMMAND_IDS.acceptDiagnostic,
      fileUri.toString(),
      'SelfAssign',
      range()
    );
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(infos, ['Принято замечаний: 1.']);
    assert.deepStrictEqual(calls, ['prepareAccept:single', 'commitPrepared']);
    assert.deepStrictEqual(notifications, [[fileUri.toString()]]);
  });

  test('принятие замечания с каталогом baseline запускает обновление диагностик LSP', async () => {
    fakeDocument = fakeDoc();
    const entry = makeEntry();
    impl = {
      prepareAccept: () => Promise.resolve(preparedChange(root, {
        config: {
          kind: 'directory',
          relativePath: 'baselines',
          absPath: path.join(root, 'baselines'),
          configContent: '',
        },
        entriesToAdd: [entry],
      })),
      commitPrepared: () => Promise.resolve({ added: 1, removed: 0 }),
    };
    await vscode.commands.executeCommand(
      BSL_BASELINE_COMMAND_IDS.acceptDiagnostic,
      fileUri.toString(),
      'SelfAssign',
      range()
    );
    assert.deepStrictEqual(notifications, [[fileUri.toString()]]);
  });

  test('принятие одного замечания: неверные аргументы, ошибка подготовки и ошибка записи', async () => {
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.acceptDiagnostic);
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.acceptDiagnostic, fileUri.toString(), 1, range());
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.acceptDiagnostic, fileUri.toString(), 'SelfAssign', null);
    assert.ok(errors.length === 3);
    assert.ok(errors.every((message) => message.includes('требует диагностику')));

    reset();
    fakeDocument = fakeDoc();
    impl = {
      prepareAccept: () => Promise.reject(new Error('сбой подготовки')),
    };
    await vscode.commands.executeCommand(
      BSL_BASELINE_COMMAND_IDS.acceptDiagnostic,
      fileUri.toString(),
      'SelfAssign',
      range()
    );
    assert.deepStrictEqual(errors, ['сбой подготовки']);
    assert.ok(logs.some((line) => line.includes('[bsl-baseline][error] сбой подготовки')));

    reset();
    fakeDocument = fakeDoc();
    impl = {
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- проверяется ветка не-Error причины
      prepareAccept: () => Promise.reject('строка-ошибка'),
    };
    await vscode.commands.executeCommand(
      BSL_BASELINE_COMMAND_IDS.acceptDiagnostic,
      fileUri.toString(),
      'SelfAssign',
      range()
    );
    assert.deepStrictEqual(errors, ['строка-ошибка']);

    reset();
    fakeDocument = fakeDoc();
    impl = {
      prepareAccept: () => Promise.resolve(preparedChange(root, { entriesToAdd: [makeEntry()] })),
      commitPrepared: () => Promise.reject(new Error('сбой записи')),
    };
    await vscode.commands.executeCommand(
      BSL_BASELINE_COMMAND_IDS.acceptDiagnostic,
      fileUri.toString(),
      'SelfAssign',
      range()
    );
    assert.deepStrictEqual(errors, ['сбой записи']);
  });

  test('документ изменился во время подготовки одиночного принятия', async () => {
    const document = fakeDoc();
    fakeDocument = document;
    impl = {
      prepareAccept: () => {
        bumpVersion(document);
        return Promise.resolve(preparedChange(root, { entriesToAdd: [makeEntry()] }));
      },
    };
    await vscode.commands.executeCommand(
      BSL_BASELINE_COMMAND_IDS.acceptDiagnostic,
      fileUri.toString(),
      'SelfAssign',
      range()
    );
    assert.deepStrictEqual(errors, ['Документ изменился во время подготовки операции. Повторите действие.']);
    assert.deepStrictEqual(calls, ['prepareAccept:single']);
  });

  test('валидация документа: нет активного редактора, untitled, не BSL, несохранённый', async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.acceptFile);
    assert.deepStrictEqual(errors, ['Откройте BSL-модуль для работы с принятыми замечаниями.']);

    reset();
    fakeDocument = fakeDoc({ uri: vscode.Uri.parse('untitled:Untitled-1') });
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.acceptFile, fakeDocument.uri.toString());
    assert.deepStrictEqual(errors, ['Команда доступна только для файлов BSL на диске.']);

    reset();
    fakeDocument = fakeDoc({ languageId: 'plaintext' });
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.acceptFile, fileUri.toString());
    assert.deepStrictEqual(errors, ['Команда доступна только для BSL-модулей.']);

    reset();
    fakeDocument = fakeDoc({ isDirty: true });
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.acceptFile, fileUri.toString());
    assert.strictEqual(errors.length, 1);
    assert.match(errors[0], /Файл не сохранён/);
  });

  test('команда контекстного меню открывает переданный объект Uri', async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    fakeDocument = fakeDoc();
    impl.prepareAccept = () => Promise.resolve(preparedChange(root));
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.acceptFile, fileUri);
    assert.deepStrictEqual(calls, ['prepareAccept:all']);
    assert.deepStrictEqual(errors, []);
  });

  test('ошибка открытия документа по URI показывается пользователю', async () => {
    openDocumentError = new Error('Файл недоступен');
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.acceptFile, fileUri.toString());
    assert.deepStrictEqual(errors, ['Файл недоступен']);
  });

  test('LSP отключён, не запущен и несовместимая версия', async () => {
    fakeDocument = fakeDoc();
    lspMode = 'off';
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.acceptFile, fileUri.toString());
    await vscode.commands.executeCommand(
      BSL_BASELINE_COMMAND_IDS.acceptDiagnostic,
      fileUri.toString(),
      'SelfAssign',
      range()
    );
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.restore, fileUri.toString());
    assert.strictEqual(errors.length, 3);
    assert.ok(errors.every((message) => message.includes('отключён')));

    reset();
    fakeDocument = fakeDoc();
    lspRunning = false;
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.acceptFile, fileUri.toString());
    assert.match(errors[0], /не запущен/);

    reset();
    fakeDocument = fakeDoc();
    impl = {
      assertAnalyzerCompatible: () => Promise.reject(new Error('Требуется версия 0.4.7 или новее')),
    };
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.acceptFile, fileUri.toString());
    assert.deepStrictEqual(errors, ['Требуется версия 0.4.7 или новее']);
    assert.deepStrictEqual(calls, []);
  });

  test('отклоняет изменения документа во время проверки версии анализатора', async () => {
    fakeDocument = fakeDoc();
    impl = {
      assertAnalyzerCompatible: async () => {
        await Promise.resolve();
        docValues.version = 2;
      },
    };
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.acceptFile, fileUri.toString());
    assert.match(errors[0], /Документ изменился/);
    assert.deepStrictEqual(calls, []);
  });

  test('массовое принятие: подтверждение количества, отмена и принятие', async () => {
    fakeDocument = fakeDoc();
    const prepared = preparedChange(root, {
      entriesToAdd: [makeEntry(), makeEntry({ path: 'src/Main.bsl', snippet: 'Б = Б;', occurrence: 1 })],
      protectedSkipped: 1,
    });
    impl = {
      prepareAccept: () => Promise.resolve(prepared),
      commitPrepared: () => Promise.resolve({ added: 2, removed: 0 }),
    };
    warningResult = undefined;
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.acceptFile, fileUri.toString());
    assert.strictEqual(warnings.length, 1);
    assert.match(warnings[0].message, /Будет принято: 2\. Защищённых замечаний пропущено: 1\./);
    assert.deepStrictEqual(warnings[0].options, { modal: true });
    assert.deepStrictEqual(calls, ['prepareAccept:all']);

    reset();
    fakeDocument = fakeDoc();
    impl = {
      prepareAccept: () => Promise.resolve(prepared),
      commitPrepared: () => Promise.resolve({ added: 2, removed: 0 }),
    };
    warningResult = 'Принять';
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.acceptFile, fileUri.toString());
    assert.deepStrictEqual(infos, ['Принято замечаний: 2.']);
    assert.deepStrictEqual(calls, ['prepareAccept:all', 'commitPrepared']);
    assert.deepStrictEqual(notifications, [[fileUri.toString()]]);
  });

  test('массовое принятие: нечего принимать и изменение документа после подтверждения', async () => {
    fakeDocument = fakeDoc();
    impl = {
      prepareAccept: () => Promise.resolve(preparedChange(root, { entriesToAdd: [], protectedSkipped: 0 })),
    };
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.acceptFile, fileUri.toString());
    assert.deepStrictEqual(infos, ['В файле нет новых замечаний для принятия.']);
    assert.strictEqual(warnings.length, 0);

    reset();
    fakeDocument = fakeDoc();
    impl = {
      prepareAccept: () => Promise.resolve(preparedChange(root, { entriesToAdd: [], protectedSkipped: 1 })),
    };
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.acceptFile, fileUri.toString());
    assert.deepStrictEqual(infos, [
      'В файле нет новых замечаний для принятия. Защищённых замечаний пропущено: 1.',
    ]);
    assert.strictEqual(warnings.length, 0);

    reset();
    const document = fakeDoc();
    fakeDocument = document;
    impl = {
      prepareAccept: () => {
        bumpVersion(document);
        return Promise.resolve(preparedChange(root, { entriesToAdd: [makeEntry()], protectedSkipped: 0 }));
      },
    };
    warningResult = 'Принять';
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.acceptFile, fileUri.toString());
    assert.deepStrictEqual(errors, ['Документ изменился во время подготовки операции. Повторите действие.']);
    assert.deepStrictEqual(calls, ['prepareAccept:all']);
  });

  test('массовое принятие через активный редактор и ошибки подготовки', async () => {
    reset();
    const document = await vscode.workspace.openTextDocument(filePath);
    await vscode.window.showTextDocument(document);
    impl = {
      prepareAccept: () => Promise.resolve(preparedChange(root, { entriesToAdd: [makeEntry()], protectedSkipped: 0 })),
      commitPrepared: () => Promise.resolve({ added: 1, removed: 0 }),
    };
    warningResult = 'Принять';
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.acceptFile);
    assert.deepStrictEqual(infos, ['Принято замечаний: 1.']);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');

    reset();
    fakeDocument = fakeDoc();
    impl = { prepareAccept: () => Promise.reject(new Error('ошибка подготовки')) };
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.acceptFile, fileUri.toString());
    assert.deepStrictEqual(errors, ['ошибка подготовки']);

    reset();
    fakeDocument = fakeDoc();
    impl = {
      prepareAccept: () => Promise.resolve(preparedChange(root, { entriesToAdd: [makeEntry()] })),
      commitPrepared: () => Promise.reject(new Error('ошибка записи')),
    };
    warningResult = 'Принять';
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.acceptFile, fileUri.toString());
    assert.deepStrictEqual(errors, ['ошибка записи']);
  });

  test('восстановление: нет принятых, отмена выбора, все и одно замечание', async () => {
    fakeDocument = fakeDoc();
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.restore, fileUri.toString());
    assert.deepStrictEqual(infos, ['В файле нет принятых замечаний BSL Analyzer.']);

    reset();
    fakeDocument = fakeDoc();
    const first = makeEntry();
    const second = makeEntry({ snippet: '', occurrence: 1 });
    impl = {
      getAcceptedForFile: () => Promise.resolve([first, second]),
    };
    quickPickResult = undefined;
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.restore, fileUri.toString());
    assert.strictEqual(quickPickItems.length, 3);
    assert.ok(String(quickPickItems[1].detail).includes('А = А; — Присваивание'));
    assert.strictEqual(quickPickItems[2].detail, 'Присваивание переменной самой себе');

    reset();
    fakeDocument = fakeDoc();
    impl = {
      getAcceptedForFile: () => Promise.resolve([first]),
      prepareRestore: (_target, selection) => {
        assert.deepStrictEqual(selection, { kind: 'fingerprints', fingerprints: [first.fingerprint] });
        return Promise.resolve(preparedChange(root, { operation: 'restore', removedEntries: [first] }));
      },
      commitPrepared: () => Promise.resolve({ added: 0, removed: 0 }),
    };
    quickPickResult = {
      label: '$(undo) Восстановить все (1)',
      action: 'all',
    } as vscode.QuickPickItem;
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.restore, fileUri.toString());
    assert.deepStrictEqual(infos, ['Принятые замечания уже восстановлены.']);
    assert.deepStrictEqual(calls, [`getAccepted:${vscode.Uri.file(filePath).fsPath}`, 'prepareRestore:fingerprints', 'commitPrepared']);
    assert.deepStrictEqual(notifications, []);

    reset();
    fakeDocument = fakeDoc();
    impl = {
      getAcceptedForFile: () => Promise.resolve([first]),
      prepareRestore: (_target, selection) => {
        assert.deepStrictEqual(selection, { kind: 'fingerprints', fingerprints: [first.fingerprint] });
        return Promise.resolve(preparedChange(root, { operation: 'restore', removedEntries: [first] }));
      },
      commitPrepared: () => Promise.resolve({ added: 0, removed: 1 }),
    };
    quickPickResult = {
      label: '$(circle-slash) SelfAssign',
      action: 'one',
      fingerprint: first.fingerprint,
    } as vscode.QuickPickItem;
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.restore, fileUri.toString());
    assert.deepStrictEqual(infos, ['Восстановлено замечаний: 1.']);
    assert.deepStrictEqual(calls, [`getAccepted:${vscode.Uri.file(filePath).fsPath}`, 'prepareRestore:fingerprints', 'commitPrepared']);
    assert.deepStrictEqual(notifications, [[fileUri.toString()]]);
  });

  test('восстановление: ошибки и изменение документа', async () => {
    fakeDocument = fakeDoc();
    impl = { getAcceptedForFile: () => Promise.reject(new Error('ошибка списка')) };
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.restore, fileUri.toString());
    assert.deepStrictEqual(errors, ['ошибка списка']);

    reset();
    fakeDocument = fakeDoc();
    const entry = makeEntry();
    impl = {
      getAcceptedForFile: () => Promise.resolve([entry]),
      prepareRestore: () => Promise.reject(new Error('ошибка подготовки')),
    };
    quickPickResult = { label: 'all', action: 'all' } as vscode.QuickPickItem;
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.restore, fileUri.toString());
    assert.deepStrictEqual(errors, ['ошибка подготовки']);

    reset();
    const document = fakeDoc();
    fakeDocument = document;
    impl = {
      getAcceptedForFile: () => Promise.resolve([entry]),
      prepareRestore: () => {
        bumpVersion(document);
        return Promise.resolve(preparedChange(root, { operation: 'restore', removedEntries: [entry] }));
      },
    };
    quickPickResult = { label: 'all', action: 'all' } as vscode.QuickPickItem;
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.restore, fileUri.toString());
    assert.deepStrictEqual(errors, ['Документ изменился во время подготовки операции. Повторите действие.']);

    reset();
    fakeDocument = fakeDoc();
    impl = {
      getAcceptedForFile: () => Promise.resolve([entry]),
      prepareRestore: () => Promise.resolve(preparedChange(root, { operation: 'restore', removedEntries: [entry] })),
      commitPrepared: () => Promise.reject(new Error('ошибка записи')),
    };
    quickPickResult = { label: 'all', action: 'all' } as vscode.QuickPickItem;
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.restore, fileUri.toString());
    assert.deepStrictEqual(errors, ['ошибка записи']);
  });

  test('настройка baseline: уже настроенная секция и неподдерживаемая форма не меняют файл', async () => {
    const configured = '[source]\nroot = "src"\n[diagnostics.baseline]\npath = "real.json"\n';
    writeConfig(configured);
    const mtime = backdateConfig();
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.configure);
    assert.deepStrictEqual(errors, []);
    assert.match(infos[0], /уже настроена .*path = "real\.json"/);
    assert.strictEqual(quickPickItems.length, 0);
    assert.strictEqual(warnings.length, 0);
    assert.strictEqual(fs.statSync(configPath).mtimeMs, mtime);

    reset();
    const unsupported = '[diagnostics.baseline]\ninclude = ["main"]\n';
    writeConfig(unsupported);
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.configure);
    assert.strictEqual(errors.length, 1);
    assert.match(errors[0], /не поддерживается.*include.*не изменён/);
    assert.strictEqual(quickPickItems.length, 0);
    assert.strictEqual(readConfig(), unsupported);

    reset();
    writeConfig('[diagnostics.baseline]\npath = "../base.json"\n');
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.configure);
    assert.match(errors[0], /не поддерживается.*Недопустимый путь baseline/);
    assert.strictEqual(quickPickItems.length, 0);
  });

  test('настройка baseline: выбор варианта, отмена и подтверждение добавления секции', async () => {
    const source = '[source]\nroot = "src"\n';
    writeConfig(source);
    quickPickResult = undefined;
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.configure);
    assert.strictEqual(quickPickItems.length, 2);
    assert.strictEqual(quickPickItems[0].description, 'path = "baseline.json"');
    assert.strictEqual(quickPickItems[1].description, 'directory = "baselines"');
    assert.strictEqual(warnings.length, 0);
    assert.strictEqual(readConfig(), source);

    reset();
    writeConfig(source);
    quickPickResult = { label: 'path', choice: { kind: 'path', path: 'baseline.json' } } as unknown as vscode.QuickPickItem;
    warningResult = undefined;
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.configure, fileUri);
    assert.strictEqual(warnings.length, 1);
    assert.match(warnings[0].message, /\[diagnostics\.baseline\]\npath = "baseline\.json"/);
    assert.deepStrictEqual(warnings[0].options, { modal: true });
    assert.strictEqual(readConfig(), source);
    assert.deepStrictEqual(configNotifications, []);

    reset();
    writeConfig(source);
    quickPickResult = { label: 'path', choice: { kind: 'path', path: 'baseline.json' } } as unknown as vscode.QuickPickItem;
    warningResult = 'Добавить';
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.configure, fileUri);
    assert.strictEqual(
      readConfig(),
      '[source]\nroot = "src"\n\n[diagnostics.baseline]\npath = "baseline.json"\n'
    );
    assert.match(infos[0], /Секция \[diagnostics\.baseline\] добавлена в bsl-analyzer\.toml \(path = "baseline\.json"\)/);
    assert.deepStrictEqual(configNotifications, [fileUri.toString()]);
    assert.deepStrictEqual(configNotifiedPaths, [configPath]);
    assert.strictEqual(errors.length, 0);
  });

  test('настройка baseline: каталог, создание отсутствующего конфига и уведомление анализатора по строке URI', async () => {
    reset();
    writeConfig('[source]\nroot = "src"\n');
    quickPickResult = { label: 'dir', choice: { kind: 'directory', path: 'baselines' } } as unknown as vscode.QuickPickItem;
    warningResult = 'Добавить';
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.configure, fileUri.toString());
    assert.strictEqual(
      readConfig(),
      '[source]\nroot = "src"\n\n[diagnostics.baseline]\ndirectory = "baselines"\n'
    );
    assert.deepStrictEqual(configNotifications, [fileUri.toString()]);

    reset();
    treeEntries = [
      { kind: 'cf', rootPath: path.join(root, 'src', 'cf') },
      { kind: 'cfe', rootPath: path.join(root, 'src', 'cfe', 'EVOLC') },
    ];
    configService.setSourceExcludeSupport('supported');
    quickPickResult = { label: 'path', choice: { kind: 'path', path: 'baseline.json' } } as unknown as vscode.QuickPickItem;
    warningResult = 'Создать';
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.configure, fileUri);
    const expected = [
      '[source]',
      'root = "src/cf"',
      'exclude = [".onecdev"]',
      '',
      'extensions = [',
      '  "src/cfe/EVOLC",',
      ']',
      '',
      '[diagnostics.baseline]',
      'path = "baseline.json"',
      '',
    ].join('\n');
    assert.strictEqual(readConfig(), expected);
    assert.strictEqual(warnings.length, 1);
    assert.ok(warnings[0].message.includes(expected.trimEnd()));
    assert.match(infos[0], /Файл bsl-analyzer\.toml создан/);
    assert.deepStrictEqual(configNotifications, [fileUri.toString()]);
  });

  test('настройка baseline: гонка файла после подтверждения и ошибки подготовки', async () => {
    writeConfig('[source]\nroot = "src"\n');
    quickPickResult = { label: 'path', choice: { kind: 'path', path: 'baseline.json' } } as unknown as vscode.QuickPickItem;
    warningResult = 'Добавить';
    onWarning = () => { writeConfig('[source]\nroot = "changed"\n'); };
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.configure, fileUri);
    assert.match(errors[0], /изменился с момента подтверждения/);
    assert.strictEqual(readConfig(), '[source]\nroot = "changed"\n');
    assert.deepStrictEqual(configNotifications, []);
    assert.deepStrictEqual(infos, []);

    reset();
    const originalInspect = configService.inspectDiagnosticsBaselineConfig.bind(configService);
    const originalPrepare = configService.prepareDiagnosticsBaselineConfig.bind(configService);
    try {
      configService.inspectDiagnosticsBaselineConfig = () => {
        throw new Error('сбой чтения конфига');
      };
      await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.configure);
      assert.deepStrictEqual(errors, ['сбой чтения конфига']);

      reset();
      configService.inspectDiagnosticsBaselineConfig = () => ({ status: 'absent' });
      configService.prepareDiagnosticsBaselineConfig = () => {
        throw new Error('сбой подготовки');
      };
      quickPickResult = { label: 'path', choice: { kind: 'path', path: 'baseline.json' } } as unknown as vscode.QuickPickItem;
      await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.configure);
      assert.deepStrictEqual(errors, ['сбой подготовки']);

      reset();
      configService.inspectDiagnosticsBaselineConfig = () => ({ status: 'absent' });
      configService.prepareDiagnosticsBaselineConfig = () => ({ status: 'configured', kind: 'path', path: 'real.json' });
      quickPickResult = { label: 'path', choice: { kind: 'path', path: 'baseline.json' } } as unknown as vscode.QuickPickItem;
      await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.configure);
      assert.match(infos[0], /уже настроена .*path = "real\.json"/);
      assert.strictEqual(warnings.length, 0);

      reset();
      configService.inspectDiagnosticsBaselineConfig = () => ({ status: 'absent' });
      configService.prepareDiagnosticsBaselineConfig = () => ({ status: 'unsupported', detail: 'чужая форма' });
      quickPickResult = { label: 'path', choice: { kind: 'path', path: 'baseline.json' } } as unknown as vscode.QuickPickItem;
      await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.configure);
      assert.match(errors[0], /не поддерживается.*чужая форма/);
      assert.strictEqual(warnings.length, 0);
    } finally {
      configService.inspectDiagnosticsBaselineConfig = originalInspect;
      configService.prepareDiagnosticsBaselineConfig = originalPrepare;
    }
  });

  test('настройка baseline: цель обновления берётся из активного BSL-документа, иначе не отправляется', async () => {
    writeConfig('[source]\nroot = "src"\n');
    await vscode.workspace.openTextDocument(filePath);
    await vscode.window.showTextDocument(vscode.Uri.file(filePath));
    quickPickResult = { label: 'path', choice: { kind: 'path', path: 'baseline.json' } } as unknown as vscode.QuickPickItem;
    warningResult = 'Добавить';
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.configure);
    assert.deepStrictEqual(configNotifications, [fileUri.toString()]);

    reset();
    const otherPath = path.join(root, 'readme.txt');
    fs.writeFileSync(otherPath, 'text', 'utf8');
    await vscode.window.showTextDocument(vscode.Uri.file(otherPath));
    writeConfig('[source]\nroot = "src"\n');
    quickPickResult = { label: 'path', choice: { kind: 'path', path: 'baseline.json' } } as unknown as vscode.QuickPickItem;
    warningResult = 'Добавить';
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.configure);
    assert.deepStrictEqual(configNotifications, []);

    reset();
    const untitled = await vscode.workspace.openTextDocument({ language: 'bsl', content: 'Процедура Тест()\nКонецПроцедуры\n' });
    await vscode.window.showTextDocument(untitled);
    writeConfig('[source]\nroot = "src"\n');
    quickPickResult = { label: 'path', choice: { kind: 'path', path: 'baseline.json' } } as unknown as vscode.QuickPickItem;
    warningResult = 'Добавить';
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.configure);
    assert.deepStrictEqual(configNotifications, []);

    reset();
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    writeConfig('[source]\nroot = "src"\n');
    quickPickResult = { label: 'path', choice: { kind: 'path', path: 'baseline.json' } } as unknown as vscode.QuickPickItem;
    warningResult = 'Добавить';
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.configure);
    assert.deepStrictEqual(configNotifications, []);
    assert.strictEqual(
      readConfig(),
      '[source]\nroot = "src"\n\n[diagnostics.baseline]\npath = "baseline.json"\n'
    );
  });

  test('ошибка принятия и восстановления предлагает кнопку «Настроить baseline»', async () => {
    fakeDocument = fakeDoc();
    impl = {
      prepareAccept: () => Promise.reject(
        new BaselineConfigurationRequiredError('В bsl-analyzer.toml не настроена секция [diagnostics.baseline].', 'absent-baseline')
      ),
    };
    errorActionResult = 'Настроить baseline';
    quickPickResult = undefined;
    // Восстановление сначала показывает список принятых замечаний; сразу выбираем «все».
    await vscode.commands.executeCommand(
      BSL_BASELINE_COMMAND_IDS.acceptDiagnostic,
      fileUri.toString(),
      'SelfAssign',
      range()
    );
    assert.deepStrictEqual(errors, ['В bsl-analyzer.toml не настроена секция [diagnostics.baseline].']);
    assert.deepStrictEqual(errorArguments[0].slice(1), ['Настроить baseline']);
    assert.strictEqual(quickPickItems.length, 2, 'кнопка ведёт в сценарий настройки baseline');

    reset();
    fakeDocument = fakeDoc();
    const entry = makeEntry();
    impl = {
      getAcceptedForFile: () => Promise.resolve([entry]),
      prepareRestore: () => Promise.reject(
        new BaselineConfigurationRequiredError('Файл bsl-analyzer.toml не найден.', 'missing-config')
      ),
    };
    errorActionResult = 'Настроить baseline';
    quickPickResultQueue = [
      { label: '', action: 'all' } as unknown as vscode.QuickPickItem,
      undefined,
    ];
    await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.restore, fileUri.toString());
    assert.deepStrictEqual(errors, ['Файл bsl-analyzer.toml не найден.']);
    assert.deepStrictEqual(errorArguments[0].slice(1), ['Настроить baseline']);
    assert.strictEqual(quickPickItems.length, 2);

    reset();
    fakeDocument = fakeDoc();
    impl = { prepareAccept: () => Promise.reject(new Error('обычная ошибка')) };
    await vscode.commands.executeCommand(
      BSL_BASELINE_COMMAND_IDS.acceptDiagnostic,
      fileUri.toString(),
      'SelfAssign',
      range()
    );
    assert.strictEqual(errorArguments[0].length, 1);
  });
});
