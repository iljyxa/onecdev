import * as vscode from 'vscode';
import { encodeBslStringLiteral, findFormatStringTarget } from '../../../domain/formatString/BslStringLiteral';
import type { FormatStringTargetMode } from '../../../domain/formatString/BslStringLiteral';
import type { CommandServices } from '../_shared';
import type { FormatStringViewProvider } from '../../views/formatString/FormatStringViewProvider';

export const FORMAT_STRING_COMMAND_ID = 'onecdev.formatString';

const TARGET_LABELS: Record<FormatStringTargetMode, { readonly title: string; readonly label: string }> = {
  literal: { title: 'Конструктор форматной строки', label: 'Редактирование строкового литерала' },
  callArgument: { title: 'Конструктор форматной строки', label: 'Строковый аргумент функции Формат()' },
  selection: { title: 'Конструктор форматной строки', label: 'Редактирование выделенного текста' },
  create: { title: 'Конструктор форматной строки', label: 'Новая строка в позиции курсора' },
};

export function registerFormatStringCommands(
  context: vscode.ExtensionContext,
  services: Pick<CommandServices, 'formatStringViewProvider'>
): void {
  context.subscriptions.push(
    vscode.commands.registerTextEditorCommand(FORMAT_STRING_COMMAND_ID, (editor) => {
      void openFormatStringConstructor(editor, services);
    })
  );
}

export async function openFormatStringConstructor(
  editor: vscode.TextEditor,
  services: Pick<CommandServices, 'formatStringViewProvider'>
): Promise<void> {
  const provider: FormatStringViewProvider | undefined = services.formatStringViewProvider;
  if (!provider) {
    return;
  }
  const document = editor.document;
  if (document.languageId !== 'bsl') {
    return;
  }
  const text = document.getText();
  const selectionStart = document.offsetAt(editor.selection.start);
  const selectionEnd = document.offsetAt(editor.selection.end);
  const target = findFormatStringTarget(text, selectionStart, selectionEnd);
  const range = new vscode.Range(
    document.positionAt(target.replaceStart),
    document.positionAt(target.replaceEnd)
  );
  const version = document.version;
  const labels = TARGET_LABELS[target.mode];
  const result = await provider.show({
    initialFormatString: target.value,
    mode: target.mode,
    title: labels.title,
    targetLabel: labels.label,
  });
  if (result === undefined) {
    return;
  }
  if (document.isClosed || document.version !== version) {
    void vscode.window.showWarningMessage(
      'Документ изменён во время редактирования форматной строки — вставка отменена.'
    );
    return;
  }
  const eol = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
  const literal = encodeBslStringLiteral(result, eol);
  const edit = new vscode.WorkspaceEdit();
  edit.replace(document.uri, range, literal);
  if (!await vscode.workspace.applyEdit(edit)) {
    void vscode.window.showWarningMessage('Не удалось вставить форматную строку в документ.');
  }
}
