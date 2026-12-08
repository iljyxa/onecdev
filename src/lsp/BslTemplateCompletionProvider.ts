import * as vscode from 'vscode';
import type { ResolvedTemplate } from '../domain/bslTemplates/TemplateCatalogResolver';
import type { RenderContext, RenderedTemplate } from '../domain/bslTemplates/TemplateModel';
import { renderTemplate } from '../domain/bslTemplates/TemplateRenderer';

export interface TemplateCompletionRequest {
  id: string;
  source: string;
  revision: string;
  uri: string;
  version: number;
  line: number;
  start: number;
  end: number;
  text: string;
}

interface CompletionServices {
  list(document: vscode.TextDocument): readonly ResolvedTemplate[];
  renderContext(document: vscode.TextDocument, range: vscode.Range): RenderContext;
  toSnippet(rendered: RenderedTemplate): vscode.SnippetString;
  interactiveCommand: string;
}

const sources = { builtin: 'Встроенный каталог', personal: 'Личный каталог', project: 'Каталог проекта' };

export function registerBslTemplateCompletionProvider(services: CompletionServices): vscode.Disposable {
  return vscode.languages.registerCompletionItemProvider([
    { language: 'bsl', scheme: 'file' },
    { language: 'bsl', scheme: 'untitled' }
  ], {
    provideCompletionItems(document, position) {
      const prefix = (/[\p{L}\p{N}_]+$/u.exec(document.lineAt(position.line).text.slice(0, position.character)))?.[0];
      if (!prefix) {
        return [];
      }
      const active = vscode.window.activeTextEditor;
      if (active?.document === document && (active.selections.length !== 1 || !active.selection.isEmpty)) {
        return [];
      }
      const range = new vscode.Range(position.line, position.character - prefix.length, position.line, position.character);
      const context = services.renderContext(document, range);
      context.selection = undefined;
      const items: vscode.CompletionItem[] = [];
      for (const resolved of services.list(document)) {
        const { entry, requirements } = resolved.compiled;
        if (entry.mode !== 'insert' || (requirements.author && !context.author)) {
          continue;
        }
        const aliases = typeof entry.prefix === 'string' ? [entry.prefix] : entry.prefix ?? [];
        for (const alias of aliases) {
          if (!alias.toLowerCase().startsWith(prefix.toLowerCase())) {
            continue;
          }
          const item = new vscode.CompletionItem({ label: alias, description: entry.name }, vscode.CompletionItemKind.Snippet);
          item.detail = sources[resolved.source];
          item.documentation = entry.description;
          item.range = range;
          if (requirements.inputs.length || requirements.jira) {
            item.insertText = prefix;
            const request: TemplateCompletionRequest = {
              id: entry.id, source: resolved.source, revision: resolved.revision,
              uri: document.uri.toString(), version: document.version,
              line: position.line, start: range.start.character, end: position.character, text: prefix
            };
            item.command = { command: services.interactiveCommand, title: 'Выполнить шаблон BSL', arguments: [request] };
          } else {
            const rendered = renderTemplate(resolved.compiled, context);
            if (!rendered.ok) {
              continue;
            }
            item.insertText = services.toSnippet(rendered.value);
          }
          items.push(item);
        }
      }
      // Интерактивная подсказка хранит введённый префикс и версию документа.
      // При допечатывании префикса VS Code должен снова вызвать провайдер.
      return new vscode.CompletionList(items, items.some(item => item.command));
    }
  });
}
