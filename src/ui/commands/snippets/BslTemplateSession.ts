import * as path from 'path';
import * as vscode from 'vscode';
import type { ResolvedTemplate } from '../../../domain/bslTemplates/TemplateCatalogResolver';
import type { RenderContext, TemplateField, TemplateIssue } from '../../../domain/bslTemplates/TemplateModel';
import { renderTemplate } from '../../../domain/bslTemplates/TemplateRenderer';
import { editorLayout, toSnippetString } from './BslSnippetAdapter';

export interface BslTemplateTarget {
  editor: vscode.TextEditor;
  version: number;
  selection: vscode.Selection;
  range: vscode.Range;
  insert: (snippet: vscode.SnippetString) => Thenable<boolean>;
}

export interface BslTemplateRequest {
  template: ResolvedTemplate;
  target?: BslTemplateTarget;
  folder?: vscode.WorkspaceFolder;
  action?: 'insert' | 'copy' | 'preview';
  sample?: boolean;
}

export interface BslTemplateServices {
  resolveIssue(alias: string, folder: vscode.WorkspaceFolder | undefined): Promise<TemplateIssue | undefined>;
  isCurrent(template: ResolvedTemplate, folder: vscode.WorkspaceFolder | undefined): boolean;
  showPreview(text: string): Promise<vscode.Uri>;
}

export function snapshotEditor(editor: vscode.TextEditor, range: vscode.Range = editor.selection): BslTemplateTarget {
  const replacement = selectionReplacement(editor, range);
  return {
    editor, version: editor.document.version, selection: editor.selection, range: replacement,
    insert: snippet => editor.insertSnippet(snippet, replacement, { undoStopBefore: true, undoStopAfter: true })
  };
}

function selectionReplacement(editor: vscode.TextEditor, range: vscode.Range): vscode.Range {
  if (range.isEmpty || !range.isEqual(editor.selection)) {
    return range;
  }
  const { document } = editor;
  const end = range.end.character === 0 ? document.lineAt(range.end.line - 1).range.end : range.end;
  let start = range.start;
  if (start.character === 0) {
    // VS Code добавляет отступ к следующим строкам сниппета по тексту слева от диапазона.
    // Оставляем общий отступ и завершающий перевод строки за пределами правки.
    const lines = document.getText(new vscode.Range(start, end)).split(/\r?\n/);
    let prefix = lines[0].slice(0, document.lineAt(start.line).firstNonWhitespaceCharacterIndex);
    for (const line of lines.filter(line => line.trim())) {
      while (!line.startsWith(prefix)) {
        prefix = prefix.slice(0, -1);
      }
    }
    start = new vscode.Position(start.line, prefix.length);
  }
  return new vscode.Range(start, end);
}

export function createRenderContext(
  document?: vscode.TextDocument,
  range?: vscode.Range,
  editor?: vscode.TextEditor
): RenderContext {
  const author = vscode.workspace.getConfiguration('onecdev.bslTemplates').get<string>('author')?.trim();
  return {
    author,
    now: new Date(),
    fileBaseName: document ? path.parse(document.fileName).name : undefined,
    selection: document && range && !range.isEmpty ? document.getText(range) : undefined,
    inputs: {},
    layout: document && range
      ? editorLayout(document, range.start, editor)
      : { eol: '\n', baseIndent: '', tabSize: 4, insertSpaces: true }
  };
}

function isEditorCurrent(target: BslTemplateTarget): boolean {
  return vscode.window.visibleTextEditors.includes(target.editor)
    && target.editor.document.version === target.version
    && target.editor.selections.length === 1
    && target.editor.selection.isEqual(target.selection);
}

function stale(): void {
  void vscode.window.showWarningMessage('Редактор или шаблон изменился. Запустите шаблон повторно.');
}

export async function runBslTemplate(request: BslTemplateRequest, services: BslTemplateServices): Promise<void> {
  const { template, target, folder } = request;
  const { entry, requirements } = template.compiled;
  if (target && !isEditorCurrent(target)) {
    stale();
    return;
  }
  if (entry.mode === 'surround' && !request.sample && (!target || target.selection.isEmpty)) {
    void vscode.window.showWarningMessage('Для этого шаблона выделите фрагмент BSL.');
    return;
  }
  const renderContext = createRenderContext(target?.editor.document, target?.range, target?.editor);
  if (entry.mode === 'insert' && target?.selection.isEmpty) {
    renderContext.selection = undefined;
  }
  if (request.sample) {
    renderContext.fileBaseName = 'Модуль';
    renderContext.selection = 'Если Истина Тогда\n    Сообщить("Пример");\nКонецЕсли;';
  }
  const inputs: Record<string, string> = Object.create(null) as Record<string, string>;
  // Компилятор добавляет в requirements.inputs только объявленные поля.
  const fields: Readonly<Record<string, TemplateField>> = entry.fields ?? {};
  for (const id of requirements.inputs) {
    const field = fields[id];
    const value = await vscode.window.showInputBox({ prompt: field.label, value: field.default, ignoreFocusOut: true });
    if (value === undefined) {
      return;
    }
    inputs[id] = value;
  }
  renderContext.inputs = inputs;
  if (entry.jiraSource) {
    renderContext.issue = await services.resolveIssue(entry.jiraSource, template.source === 'project' ? folder : undefined);
    if (!renderContext.issue) {
      return;
    }
  }
  const rendered = renderTemplate(template.compiled, renderContext);
  if (!rendered.ok) {
    void vscode.window.showWarningMessage(rendered.diagnostics.map(({ message }) => message).join('\n'));
    return;
  }
  let action = request.action ?? (target ? 'insert' : 'copy');
  let preview: vscode.Uri | undefined;
  if (action === 'preview') {
    preview = await services.showPreview(rendered.value.previewText);
    const selected = await vscode.window.showQuickPick(target ? ['Вставить', 'Скопировать'] : ['Скопировать'], {
      placeHolder: 'Действие с результатом шаблона',
      ignoreFocusOut: true
    });
    if (!selected) {
      return;
    }
    action = selected === 'Вставить' ? 'insert' : 'copy';
  }
  if (!services.isCurrent(template, folder) || (target && !isEditorCurrent(target))) {
    stale();
    return;
  }
  if (action === 'copy') {
    await vscode.env.clipboard.writeText(rendered.value.previewText);
    return;
  }
  if (!target) {
    void vscode.window.showWarningMessage('Откройте файл BSL для вставки шаблона.');
    return;
  }
  if (preview && vscode.window.activeTextEditor?.document.uri.toString() === preview.toString()) {
    await vscode.window.showTextDocument(target.editor.document, target.editor.viewColumn);
  }
  if (vscode.window.activeTextEditor !== target.editor || !isEditorCurrent(target) || !services.isCurrent(template, folder)) {
    stale();
    return;
  }
  if (!await target.insert(toSnippetString(rendered.value))) {
    void vscode.window.showWarningMessage('Редактор не разрешил вставить шаблон.');
  }
}
