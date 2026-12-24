import * as path from 'path';
import * as vscode from 'vscode';
import type {
  BslDiagnosticsBaselineService,
  BaselineRestoreSelection,
} from '../../../infra/bsl/BslDiagnosticsBaselineService';
import {
  BSL_ANALYZER_DIAGNOSTIC_SOURCE,
  isProtectedDiagnosticCode,
  type BaselineEntry,
  type BaselineRange,
} from '../../../infra/bsl/BslDiagnosticsBaselineFormat';
import type { LspManager } from '../../../lsp/LspManager';

export const BSL_BASELINE_COMMAND_IDS = {
  acceptDiagnostic: 'onecdev.bslBaseline.acceptDiagnostic',
  acceptFile: 'onecdev.bslBaseline.acceptFile',
  restore: 'onecdev.bslBaseline.restore',
} as const;

export interface BslBaselineCommandServices {
  readonly bslBaselineService: BslDiagnosticsBaselineService;
  readonly lspManager: Pick<LspManager, 'mode' | 'isAnalyzerRunning' | 'notifyBaselineChanged'>;
  readonly outputChannel: vscode.OutputChannel;
}

interface RestoreQuickPickItem extends vscode.QuickPickItem {
  readonly action: 'all' | 'one';
  readonly fingerprint?: string;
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
    showFailure(services, 'Команда «Принять замечание» требует диагностику BSL Analyzer.');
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
      showFailure(services, 'Документ изменился во время подготовки операции. Повторите действие.');
      return;
    }
    const result = await services.bslBaselineService.commitPrepared(prepared);
    await notifyBaselineChanged(services, document.uri.toString(), result.added, result.removed);
    void vscode.window.showInformationMessage(`Принято замечаний: ${String(result.added)}.`);
  } catch (error) {
    showFailure(services, errorMessage(error));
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
      showFailure(services, 'Документ изменился во время подготовки операции. Повторите действие.');
      return;
    }
    const result = await services.bslBaselineService.commitPrepared(prepared);
    await notifyBaselineChanged(services, document.uri.toString(), result.added, result.removed);
    void vscode.window.showInformationMessage(`Принято замечаний: ${String(result.added)}.`);
  } catch (error) {
    showFailure(services, errorMessage(error));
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
      showFailure(services, 'Документ изменился во время подготовки операции. Повторите действие.');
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
    showFailure(services, errorMessage(error));
  }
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
      showFailure(services, errorMessage(error));
      return undefined;
    }
  } else {
    document = vscode.window.activeTextEditor?.document;
  }
  if (!document) {
    showFailure(services, 'Откройте BSL-модуль для работы с принятыми замечаниями.');
    return undefined;
  }
  if (document.uri.scheme !== 'file') {
    showFailure(services, 'Команда доступна только для файлов BSL на диске.');
    return undefined;
  }
  if (document.languageId !== 'bsl') {
    showFailure(services, 'Команда доступна только для BSL-модулей.');
    return undefined;
  }
  if (document.isDirty) {
    showFailure(
      services,
      'Файл не сохранён. Сохраните модуль перед работой с базовой линией замечаний: '
      + 'baseline строится по сохранённому файлу и должен совпадать с CLI/CI.'
    );
    return undefined;
  }
  const lspProblem = describeLspProblem(services);
  if (lspProblem) {
    showFailure(services, lspProblem);
    return undefined;
  }
  const version = document.version;
  try {
    await services.bslBaselineService.assertAnalyzerCompatible();
  } catch (error) {
    showFailure(services, errorMessage(error));
    return undefined;
  }
  if (document.version !== version) {
    showFailure(services, 'Документ изменился во время проверки версии BSL Analyzer. Повторите действие.');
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

function showFailure(services: BslBaselineCommandServices, message: string): void {
  services.outputChannel.appendLine(`[bsl-baseline][error] ${message}`);
  void vscode.window.showErrorMessage(message);
}
