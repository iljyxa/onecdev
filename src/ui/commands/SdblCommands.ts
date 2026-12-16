import * as vscode from 'vscode';
import { formatQuery, parameters } from '../../lsp/SdblEditing';
import { getFormattingOptions } from '../../lsp/LspManager';

export function registerSdblCommands(id: string): vscode.Disposable {
  return vscode.Disposable.from(
    vscode.commands.registerTextEditorCommand(id, (editor, edit) => {
      const doc = editor.document;
      if (doc.languageId !== 'bsl') {
        return;
      }
      const options = getFormattingOptions(editor);
      const change = formatQuery(doc.getText(), doc.offsetAt(editor.selection.active),
        options.insertSpaces ? ' '.repeat(options.tabSize) : '\t');
      if (change) {
        edit.replace(new vscode.Range(doc.positionAt(change.start), doc.positionAt(change.end)), change.text);
      }
    }),
    vscode.languages.registerCompletionItemProvider('bsl', {
      provideCompletionItems(doc, position) {
        if (!/&[\p{L}\d_]*$/u.test(doc.lineAt(position).text.slice(0, position.character))) {
          return [];
        }
        const offset = doc.offsetAt(position);
        return parameters(doc.getText(), offset).map(name =>
          new vscode.CompletionItem(name, vscode.CompletionItemKind.Variable));
      },
    }, '&'),
  );
}
