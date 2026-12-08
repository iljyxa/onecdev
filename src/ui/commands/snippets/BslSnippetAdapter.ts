import * as vscode from 'vscode';
import type { RenderedTemplate, TemplateLayoutContext } from '../../../domain/bslTemplates/TemplateModel';

export function toSnippetString(rendered: RenderedTemplate): vscode.SnippetString {
  const snippet = new vscode.SnippetString();
  for (const segment of rendered.segments) {
    if (segment.kind === 'text') {
      snippet.appendText(segment.value);
    } else if (segment.initialValue === undefined) {
      snippet.appendTabstop(segment.index);
    } else {
      snippet.appendPlaceholder(segment.initialValue, segment.index);
    }
  }
  return snippet;
}

export function editorLayout(document: vscode.TextDocument, position: vscode.Position, editor?: vscode.TextEditor): TemplateLayoutContext {
  const left = document.lineAt(position.line).text.slice(0, position.character);
  return {
    eol: document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n',
    baseIndent: left.replace(/[^\t ].*/, ''),
    tabSize: Number(editor?.options.tabSize) || 4,
    insertSpaces: editor?.options.insertSpaces !== false
  };
}
