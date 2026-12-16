import * as vscode from 'vscode';
import { formatQuery, parameters } from '../../infra/sdbl/SdblEditing';

export function queryIndent({ insertSpaces, tabSize }: vscode.TextEditorOptions): string {
  return insertSpaces === false ? '\t' : ' '.repeat(typeof tabSize === 'number' ? tabSize : 4);
}

export function registerSdblCommands(id: string): vscode.Disposable {
  return vscode.Disposable.from(
    vscode.commands.registerTextEditorCommand(id, (editor, edit) => {
      const doc = editor.document;
      if (doc.languageId !== 'bsl') {
        return;
      }
      const change = formatQuery(doc.getText(), doc.offsetAt(editor.selection.active), queryIndent(editor.options));
      if (change) {
        edit.replace(new vscode.Range(doc.positionAt(change.start), doc.positionAt(change.end)), change.text);
      }
    }),
    vscode.languages.registerCompletionItemProvider('bsl', {
      provideCompletionItems(doc, position) {
        const prefix = /&[\p{L}\d_]*$/u.exec(doc.lineAt(position).text.slice(0, position.character));
        if (!prefix) {
          return [];
        }
        const offset = doc.offsetAt(position);
        // Стандартный wordPattern языка BSL не включает Ё и ё.
        const range = new vscode.Range(position.with({ character: prefix.index + 1 }), position);
        return parameters(doc.getText(), offset).map(name => {
          const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.Variable);
          item.range = range;
          return item;
        });
      },
    }, '&'),
  );
}
