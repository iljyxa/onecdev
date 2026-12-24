import * as path from 'path';
import * as vscode from 'vscode';
import {
  BaselineConfigurationRequiredError,
  type BslDiagnosticsBaselineService,
  type BaselineRestoreSelection,
} from '../../../infra/bsl/BslDiagnosticsBaselineService';
import {
  BSL_ANALYZER_DIAGNOSTIC_SOURCE,
  isProtectedDiagnosticCode,
  type BaselineEntry,
  type BaselineRange,
} from '../../../infra/bsl/BslDiagnosticsBaselineFormat';
import type { BslAnalyzerConfigService, PreparedDiagnosticsBaselineConfigWrite } from '../../../infra/environment/BslAnalyzerConfigService';
import type { DiagnosticsBaselineConfigChoice } from '../../../infra/environment/BslAnalyzerToml';
import type { LspManager } from '../../../lsp/LspManager';
import type { MetadataTreeProvider } from '../../tree/MetadataTreeProvider';

export const BSL_BASELINE_COMMAND_IDS = {
  acceptDiagnostic: 'onecdev.bslBaseline.acceptDiagnostic',
  acceptFile: 'onecdev.bslBaseline.acceptFile',
  restore: 'onecdev.bslBaseline.restore',
  configure: 'onecdev.bslBaseline.configure',
} as const;

const BASELINE_CONFIGURE_ACTION = 'Настроить baseline';
const BASELINE_ADD_ACTION = 'Добавить';
const BASELINE_CREATE_ACTION = 'Создать';

export interface BslBaselineCommandServices {
  readonly bslBaselineService: BslDiagnosticsBaselineService;
  readonly lspManager: Pick<LspManager, 'mode' | 'isAnalyzerRunning' | 'notifyBaselineChanged' | 'notifyConfigChanged'>;
  readonly bslAnalyzerConfigService: BslAnalyzerConfigService;
  readonly treeProvider: Pick<MetadataTreeProvider, 'getEntries'>;
  readonly outputChannel: vscode.OutputChannel;
}

interface RestoreQuickPickItem extends vscode.QuickPickItem {
  readonly action: 'all' | 'one';
  readonly fingerprint?: string;
}

interface ConfigureBaselinePickItem extends vscode.QuickPickItem {
  readonly choice: DiagnosticsBaselineConfigChoice;
}

export function registerBslBaselineCommands(
  context: vscode.ExtensionContext,
  services: BslBaselineCommandServices
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(
      BSL_BASELINE_COMMAND_IDS.acceptDiagnostic,
      (uriArg: unknown, codeArg: unknown, rangeArg: unknown) =>
        acceptDiagnosticCommand(services, uriArg, codeArg, rangeArg)
    ),
    vscode.commands.registerCommand(
      BSL_BASELINE_COMMAND_IDS.acceptFile,
      (uriArg?: unknown) => acceptFileCommand(services, uriArg)
    ),
    vscode.commands.registerCommand(
      BSL_BASELINE_COMMAND_IDS.restore,
      (uriArg?: unknown) => restoreCommand(services, uriArg)
    ),
    vscode.commands.registerCommand(
      BSL_BASELINE_COMMAND_IDS.configure,
      (uriArg?: unknown) => configureBaselineCommand(services, uriArg)
    ),
    vscode.languages.registerCodeActionsProvider(
      { scheme: 'file', language: 'bsl' },
      new BslBaselineCodeActionProvider(),
      { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }
    )
  );
}

export class BslBaselineCodeActionProvider implements vscode.CodeActionProvider {
  provideCodeActions(
    document: vscode.TextDocument,
    _range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext
  ): vscode.CodeAction[] {
    const actions: vscode.CodeAction[] = [];
    for (const diagnostic of context.diagnostics) {
      if (diagnostic.source !== BSL_ANALYZER_DIAGNOSTIC_SOURCE) {
        continue;
      }
      const code = diagnosticCodeText(diagnostic.code);
      if (code === undefined || isProtectedDiagnosticCode(code)) {
        continue;
      }
      const action = new vscode.CodeAction('Принять замечание', vscode.CodeActionKind.QuickFix);
      action.diagnostics = [diagnostic];
      action.command = {
        command: BSL_BASELINE_COMMAND_IDS.acceptDiagnostic,
        title: action.title,
        arguments: [document.uri.toString(), code, toSerializableRange(diagnostic.range)],
      };
      actions.push(action);
    }
    return actions;
  }
}

export function diagnosticCodeText(code: vscode.Diagnostic['code']): string | undefined {
  if (typeof code === 'string') {
    return code;
  }
  if (typeof code === 'number') {
    return String(code);
  }
  if (code === undefined) {
    return undefined;
  }
  return String(code.value);
}

function toSerializableRange(range: vscode.Range): BaselineRange {
  return {
    start_line: range.start.line,
    start_column: range.start.character,
    end_line: range.end.line,
    end_column: range.end.character,
  };
}

function isRangeObject(value: unknown): value is BaselineRange {
  return typeof value === 'object' && value !== null;
}

function readSingleArguments(
  uriArg: unknown,
  codeArg: unknown,
  rangeArg: unknown
): { uri: string; code: string; range: BaselineRange } | undefined {
  if (typeof uriArg !== 'string') {
    return undefined;
  }
  if (typeof codeArg !== 'string') {
    return undefined;
  }
  if (!isRangeObject(rangeArg)) {
    return undefined;
  }
  return { uri: uriArg, code: codeArg, range: rangeArg };
}

async function acceptDiagnosticCommand(
  services: BslBaselineCommandServices,
  uriArg: unknown,
  codeArg: unknown,
  rangeArg: unknown
): Promise<void> {
  const args = readSingleArguments(uriArg, codeArg, rangeArg);
  if (!args) {
    await showFailure(services, 'Команда «Принять замечание» требует диагностику BSL Analyzer.');
    return;
  }
  const document = await resolveActionDocument(services, args.uri);
  if (!document) {
    return;
  }
  const version = document.version;
  try {
    const prepared = await services.bslBaselineService.prepareAccept(document.uri.fsPath, {
      kind: 'single',
      code: args.code,
      range: args.range,
    });
    if (document.version !== version) {
      await showFailure(services, 'Документ изменился во время подготовки операции. Повторите действие.');
      return;
    }
    const result = await services.bslBaselineService.commitPrepared(prepared);
    await notifyBaselineChanged(services, document.uri.toString(), result.added, result.removed);
    void vscode.window.showInformationMessage(`Принято замечаний: ${String(result.added)}.`);
  } catch (error) {
    await showFailure(services, error, document.uri);
  }
}

async function acceptFileCommand(services: BslBaselineCommandServices, uriArg?: unknown): Promise<void> {
  const document = await resolveActionDocument(services, uriArg);
  if (!document) {
    return;
  }
  const version = document.version;
  try {
    const prepared = await services.bslBaselineService.prepareAccept(document.uri.fsPath, { kind: 'all' });
    const skippedNote = protectedNote(prepared.protectedSkipped);
    if (prepared.entriesToAdd.length === 0) {
      void vscode.window.showInformationMessage(`В файле нет новых замечаний для принятия.${skippedNote}`);
      return;
    }
    const answer = await vscode.window.showWarningMessage(
      `Принять текущие замечания файла ${path.basename(document.uri.fsPath)}? `
      + `Будет принято: ${String(prepared.entriesToAdd.length)}.${skippedNote}`,
      { modal: true },
      'Принять'
    );
    if (answer !== 'Принять') {
      return;
    }
    if (document.version !== version) {
      await showFailure(services, 'Документ изменился во время подготовки операции. Повторите действие.');
      return;
    }
    const result = await services.bslBaselineService.commitPrepared(prepared);
    await notifyBaselineChanged(services, document.uri.toString(), result.added, result.removed);
    void vscode.window.showInformationMessage(`Принято замечаний: ${String(result.added)}.`);
  } catch (error) {
    await showFailure(services, error, document.uri);
  }
}

async function restoreCommand(services: BslBaselineCommandServices, uriArg?: unknown): Promise<void> {
  const document = await resolveActionDocument(services, uriArg);
  if (!document) {
    return;
  }
  const version = document.version;
  try {
    const accepted = await services.bslBaselineService.getAcceptedForFile(document.uri.fsPath);
    if (accepted.length === 0) {
      void vscode.window.showInformationMessage('В файле нет принятых замечаний BSL Analyzer.');
      return;
    }
    const items: RestoreQuickPickItem[] = [
      { label: `$(undo) Восстановить все (${String(accepted.length)})`, action: 'all' },
      ...accepted.map((entry) => ({
        label: `$(circle-slash) ${entry.code}`,
        description: `строка ${String(entry.range.start_line + 1)}`,
        detail: entryDetail(entry),
        action: 'one' as const,
        fingerprint: entry.fingerprint,
      })),
    ];
    const picked = await vscode.window.showQuickPick(items, {
      title: 'Принятые замечания BSL',
      placeHolder: 'Выберите замечание для восстановления или восстановите все',
    });
    if (!picked) {
      return;
    }
    const selection: BaselineRestoreSelection = {
      kind: 'fingerprints',
      fingerprints: picked.action === 'all'
        ? accepted.map((entry) => entry.fingerprint)
        : [String(picked.fingerprint)],
    };
    const prepared = await services.bslBaselineService.prepareRestore(document.uri.fsPath, selection);
    if (document.version !== version) {
      await showFailure(services, 'Документ изменился во время подготовки операции. Повторите действие.');
      return;
    }
    const result = await services.bslBaselineService.commitPrepared(prepared);
    await notifyBaselineChanged(services, document.uri.toString(), result.added, result.removed);
    if (result.removed === 0) {
      void vscode.window.showInformationMessage('Принятые замечания уже восстановлены.');
      return;
    }
    void vscode.window.showInformationMessage(`Восстановлено замечаний: ${String(result.removed)}.`);
  } catch (error) {
    await showFailure(services, error, document.uri);
  }
}

async function configureBaselineCommand(services: BslBaselineCommandServices, uriArg?: unknown): Promise<void> {
  let inspection;
  try {
    inspection = services.bslAnalyzerConfigService.inspectDiagnosticsBaselineConfig();
  } catch (error) {
    await showFailure(services, error);
    return;
  }
  if (inspection.status === 'configured') {
    reportConfigured(services.bslAnalyzerConfigService, inspection.kind, inspection.path);
    return;
  }
  if (inspection.status === 'unsupported') {
    await showFailure(
      services,
      `Настройка [diagnostics.baseline] не поддерживается: ${inspection.detail}. Файл bsl-analyzer.toml не изменён.`
    );
    return;
  }
  const choice = await pickBaselineChoice();
  if (!choice) {
    return;
  }
  const extensionRootPaths = services.treeProvider.getEntries()
    .filter((entry) => entry.kind === 'cfe')
    .map((entry) => entry.rootPath);
  let prepared;
  try {
    prepared = services.bslAnalyzerConfigService.prepareDiagnosticsBaselineConfig(choice, extensionRootPaths);
  } catch (error) {
    await showFailure(services, error);
    return;
  }
  if (prepared.status === 'configured') {
    reportConfigured(services.bslAnalyzerConfigService, prepared.kind, prepared.path);
    return;
  }
  if (prepared.status === 'unsupported') {
    await showFailure(
      services,
      `Настройка [diagnostics.baseline] не поддерживается: ${prepared.detail}. Файл bsl-analyzer.toml не изменён.`
    );
    return;
  }
  const action = prepared.action === 'create-config' ? BASELINE_CREATE_ACTION : BASELINE_ADD_ACTION;
  const answer = await vscode.window.showWarningMessage(
    buildConfigureConfirmMessage(prepared),
    { modal: true },
    action
  );
  if (answer !== action) {
    return;
  }
  let result;
  try {
    result = services.bslAnalyzerConfigService.commitDiagnosticsBaselineConfig(prepared);
  } catch (error) {
    await showFailure(services, error);
    return;
  }
  const documentUri = resolveConfigureDocumentUri(uriArg);
  if (documentUri) {
    await services.lspManager.notifyConfigChanged(documentUri, prepared.configPath);
  }
  void vscode.window.showInformationMessage(
    result.action === 'created'
      ? `Файл bsl-analyzer.toml создан: добавлена секция [diagnostics.baseline] (${result.kind} = "${result.path}").`
      : `Секция [diagnostics.baseline] добавлена в bsl-analyzer.toml (${result.kind} = "${result.path}").`
  );
}

async function pickBaselineChoice(): Promise<DiagnosticsBaselineConfigChoice | undefined> {
  const items: ConfigureBaselinePickItem[] = [
    {
      label: '$(file) Файл baseline.json',
      description: 'path = "baseline.json"',
      detail: 'Один файл baseline в корне проекта',
      choice: { kind: 'path', path: 'baseline.json' },
    },
    {
      label: '$(folder) Каталог baselines',
      description: 'directory = "baselines"',
      detail: 'Раздельный baseline одним каталогом с manifest.json',
      choice: { kind: 'directory', path: 'baselines' },
    },
  ];
  const picked = await vscode.window.showQuickPick(items, {
    title: 'Настройка baseline BSL Analyzer',
    placeHolder: 'Выберите вариант секции [diagnostics.baseline] (по умолчанию — файл baseline.json)',
  });
  return picked?.choice;
}

function buildConfigureConfirmMessage(prepared: PreparedDiagnosticsBaselineConfigWrite): string {
  if (prepared.action === 'create-config') {
    return 'Файл bsl-analyzer.toml не найден. Будет создан минимальный конфиг:\n\n'
      + `${prepared.previewText.trimEnd()}\n\nСоздать файл?`;
  }
  return 'В bsl-analyzer.toml будет добавлена секция:\n\n'
    + `${prepared.previewText}\n\nДобавить секцию?`;
}

function reportConfigured(service: BslAnalyzerConfigService, kind: 'path' | 'directory', value: string): void {
  void vscode.window.showInformationMessage(
    `Секция [diagnostics.baseline] уже настроена в ${path.basename(service.getConfigPath())}: ${kind} = "${value}".`
  );
}

function resolveConfigureDocumentUri(uriArg?: unknown): string | undefined {
  if (uriArg instanceof vscode.Uri) {
    return uriArg.toString();
  }
  if (typeof uriArg === 'string') {
    return uriArg;
  }
  const active = vscode.window.activeTextEditor?.document;
  if (active?.uri.scheme === 'file' && active.languageId === 'bsl') {
    return active.uri.toString();
  }
  return undefined;
}

async function resolveActionDocument(
  services: BslBaselineCommandServices,
  uriArg?: unknown
): Promise<vscode.TextDocument | undefined> {
  let document: vscode.TextDocument | undefined;
  if (typeof uriArg === 'string' || uriArg instanceof vscode.Uri) {
    try {
      const uri = typeof uriArg === 'string' ? vscode.Uri.parse(uriArg) : uriArg;
      document = await vscode.workspace.openTextDocument(uri);
    } catch (error) {
      await showFailure(services, error);
      return undefined;
    }
  } else {
    document = vscode.window.activeTextEditor?.document;
  }
  if (!document) {
    await showFailure(services, 'Откройте BSL-модуль для работы с принятыми замечаниями.');
    return undefined;
  }
  if (document.uri.scheme !== 'file') {
    await showFailure(services, 'Команда доступна только для файлов BSL на диске.');
    return undefined;
  }
  if (document.languageId !== 'bsl') {
    await showFailure(services, 'Команда доступна только для BSL-модулей.');
    return undefined;
  }
  if (document.isDirty) {
    await showFailure(
      services,
      'Файл не сохранён. Сохраните модуль перед работой с базовой линией замечаний: '
      + 'baseline строится по сохранённому файлу и должен совпадать с CLI/CI.'
    );
    return undefined;
  }
  const lspProblem = describeLspProblem(services);
  if (lspProblem) {
    await showFailure(services, lspProblem);
    return undefined;
  }
  const version = document.version;
  try {
    await services.bslBaselineService.assertAnalyzerCompatible();
  } catch (error) {
    await showFailure(services, error);
    return undefined;
  }
  if (document.version !== version) {
    await showFailure(services, 'Документ изменился во время проверки версии BSL Analyzer. Повторите действие.');
    return undefined;
  }
  return document;
}

function describeLspProblem(services: BslBaselineCommandServices): string | undefined {
  if (services.lspManager.mode === 'off') {
    return 'BSL Analyzer отключён (onecdev.lsp.mode = off). Включите LSP для принятия замечаний.';
  }
  if (!services.lspManager.isAnalyzerRunning()) {
    return 'BSL Analyzer не запущен. Дождитесь запуска языкового сервера и повторите действие.';
  }
  return undefined;
}

async function notifyBaselineChanged(
  services: BslBaselineCommandServices,
  documentUri: string,
  added: number,
  removed: number
): Promise<void> {
  if (added === 0 && removed === 0) {
    return;
  }
  await services.lspManager.notifyBaselineChanged(documentUri);
}

function protectedNote(count: number): string {
  if (count === 0) {
    return '';
  }
  return ` Защищённых замечаний пропущено: ${String(count)}.`;
}

function entryDetail(entry: BaselineEntry): string {
  if (entry.snippet.length === 0) {
    return entry.message;
  }
  return `${entry.snippet} — ${entry.message}`;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

async function showFailure(
  services: BslBaselineCommandServices,
  error: unknown,
  configureTarget?: vscode.Uri
): Promise<void> {
  const message = errorMessage(error);
  services.outputChannel.appendLine(`[bsl-baseline][error] ${message}`);
  if (error instanceof BaselineConfigurationRequiredError) {
    const answer = await vscode.window.showErrorMessage(message, BASELINE_CONFIGURE_ACTION);
    if (answer === BASELINE_CONFIGURE_ACTION) {
      await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.configure, configureTarget);
    }
    return;
  }
  await vscode.window.showErrorMessage(message);
}
