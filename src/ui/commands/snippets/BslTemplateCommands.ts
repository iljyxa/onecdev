import * as vscode from 'vscode';
import type { ResolvedTemplate } from '../../../domain/bslTemplates/TemplateCatalogResolver';
import { compileTemplate } from '../../../domain/bslTemplates/TemplateParser';
import { parseCatalog } from '../../../infra/bslTemplates/TemplateCatalog';
import type { TemplateCompletionRequest } from '../../../lsp/BslTemplateCompletionProvider';
import type { BslTemplateCatalogWatcher } from '../../support/BslTemplateCatalogWatcher';
import { runBslTemplate, snapshotEditor, type BslTemplateServices, type BslTemplateTarget } from './BslTemplateSession';

export const INTERACTIVE_BSL_TEMPLATE_COMMAND = 'onecdev.bslTemplates.acceptCompletion';

interface TemplatePick extends vscode.QuickPickItem {
  template: ResolvedTemplate;
}
const previewButton: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('eye'), tooltip: 'Предпросмотр шаблона' };
const copyButton: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('copy'), tooltip: 'Скопировать результат' };

interface TemplateCommandArgs {
  id?: string;
  action?: 'insert' | 'copy' | 'preview';
}

const sourceLabel = { builtin: 'Встроенный', personal: 'Личный', project: 'Проектный' };

function activeBslEditor(): vscode.TextEditor | undefined {
  const editor = vscode.window.activeTextEditor;
  return editor?.document.languageId === 'bsl' ? editor : undefined;
}

function reportFailure(callback: () => Promise<void>): Thenable<void> {
  return callback().catch((error: unknown) => {
    void vscode.window.showErrorMessage(error instanceof Error ? error.message : 'Операция с шаблоном не выполнена.');
  });
}

function pickTemplate(
  templates: readonly ResolvedTemplate[]
): Promise<{ template: ResolvedTemplate; action?: TemplateCommandArgs['action'] } | undefined> {
  return new Promise((resolve) => {
    const pick = vscode.window.createQuickPick<TemplatePick>();
    pick.title = 'Шаблоны BSL';
    pick.placeholder = 'Имя, описание или префикс';
    pick.matchOnDescription = true;
    pick.matchOnDetail = true;
    pick.items = templates.map((template) => ({
      label: template.compiled.entry.name,
      description: sourceLabel[template.source],
      detail: [template.compiled.entry.description, template.compiled.entry.prefix].flat().filter(Boolean).join(' · '),
      buttons: [previewButton, copyButton],
      template
    }));
    pick.onDidAccept(() => {
      if (pick.selectedItems.length) {
        resolve({ template: pick.selectedItems[0].template });
        pick.hide();
      }
    });
    pick.onDidTriggerItemButton(({ item, button }) => {
      resolve({ template: item.template, action: button === previewButton ? 'preview' : 'copy' });
      pick.hide();
    });
    pick.onDidHide(() => {
      pick.dispose();
      resolve(undefined);
    });
    pick.show();
  });
}

function getAcceptedTarget(request: TemplateCompletionRequest): BslTemplateTarget | undefined {
  const editor = activeBslEditor();
  if (editor?.document.uri.toString() !== request.uri || editor.document.version !== request.version + 1
    || editor.selections.length !== 1 || !editor.selection.isEmpty
    || editor.selection.active.line !== request.line || editor.selection.active.character !== request.end) {
    return undefined;
  }
  const range = new vscode.Range(request.line, request.start, request.line, request.end);
  return request.text === editor.document.getText(range) ? snapshotEditor(editor, range) : undefined;
}

export function registerBslTemplateCommands(
  context: vscode.ExtensionContext,
  catalog: BslTemplateCatalogWatcher,
  resolveIssue: BslTemplateServices['resolveIssue'],
  registerCommand: typeof vscode.commands.registerCommand = vscode.commands.registerCommand,
  previewScheme = 'onecdev-bsl-template'
): void {
  let previewSerial = 0;
  const previews = new Map<string, string>();
  const services: BslTemplateServices = {
    resolveIssue,
    isCurrent: (template, folder) => catalog.isCurrent(template, folder),
    showPreview: async (text) => {
      const uri = vscode.Uri.parse(previewScheme + ':Шаблон-' + String(++previewSerial) + '.bsl');
      previews.set(uri.toString(), text);
      try {
        const document = await vscode.workspace.openTextDocument(uri);
        await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true });
        return uri;
      } catch (error) {
        previews.delete(uri.toString());
        throw error;
      }
    }
  };
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(previewScheme, {
      provideTextDocumentContent: (uri) => previews.get(uri.toString()) ?? ''
    }),
    vscode.workspace.onDidCloseTextDocument(({ uri }) => { previews.delete(uri.toString()); }),
    registerCommand('onecdev.bslTemplates.run', (args?: TemplateCommandArgs) => reportFailure(async () => {
      const editor = activeBslEditor();
      if (editor && editor.selections.length !== 1) {
        void vscode.window.showWarningMessage('Оставьте одно выделение для запуска шаблона.');
        return;
      }
      const target = editor && snapshotEditor(editor);
      let folder = target && vscode.workspace.getWorkspaceFolder(target.editor.document.uri);
      const folders = vscode.workspace.workspaceFolders ?? [];
      if (!target && folders.length) {
        const picked = await vscode.window.showQuickPick([
          { label: 'Личные и встроенные шаблоны', folder: undefined },
          ...folders.map((workspaceFolder) => ({ label: workspaceFolder.name, folder: workspaceFolder }))
        ], { placeHolder: 'Папка для выбора каталога шаблонов' });
        if (!picked) {
          return;
        }
        folder = picked.folder;
      }
      const entries = catalog.snapshot(folder).entries;
      if (args?.id) {
        const template = entries.find((entry) => entry.id === args.id);
        if (!template) {
          void vscode.window.showWarningMessage('Шаблон недоступен: ' + args.id);
          return;
        }
        await runBslTemplate({ template, target, folder, action: args.action }, services);
        return;
      }
      const applicable = entries.filter(({ compiled }) => compiled.entry.showInPicker !== false
        && (compiled.entry.mode === 'insert' || Boolean(target && !target.selection.isEmpty)));
      const selected = await pickTemplate(applicable);
      if (selected) {
        await runBslTemplate({ ...selected, target, folder, action: selected.action ?? args?.action }, services);
      }
    })),
    registerCommand(INTERACTIVE_BSL_TEMPLATE_COMMAND, (request: TemplateCompletionRequest) => reportFailure(async () => {
      const target = getAcceptedTarget(request);
      if (!target) {
        void vscode.window.showWarningMessage('Контекст автодополнения изменился. Выберите шаблон повторно.');
        return;
      }
      const folder = vscode.workspace.getWorkspaceFolder(target.editor.document.uri);
      const template = catalog.snapshot(folder).entries.find((entry) => entry.id === request.id
        && entry.source === request.source && entry.revision === request.revision);
      if (!template) {
        void vscode.window.showWarningMessage('Шаблон изменился. Выберите его повторно.');
        return;
      }
      await runBslTemplate({ template, target, folder }, services);
    })),
    registerCommand('onecdev.bslTemplates.openPersonal', () => reportFailure(() => catalog.open(catalog.personalUri))),
    registerCommand('onecdev.bslTemplates.openProject', (projectUri?: vscode.Uri) => reportFailure(async () => {
      const editor = activeBslEditor();
      const folder = projectUri instanceof vscode.Uri ? vscode.workspace.getWorkspaceFolder(projectUri)
        : (editor && vscode.workspace.getWorkspaceFolder(editor.document.uri)) ?? await vscode.window.showWorkspaceFolderPick();
      if (folder) {
        await catalog.open(catalog.projectUri(folder));
      }
    })),
    registerCommand('onecdev.bslTemplates.hide', (projectUri?: vscode.Uri) => reportFailure(async () => {
      const editor = activeBslEditor();
      const folder = projectUri instanceof vscode.Uri ? vscode.workspace.getWorkspaceFolder(projectUri)
        : editor && vscode.workspace.getWorkspaceFolder(editor.document.uri);
      const hidden = catalog.hidden(folder);
      const items = [
        ...catalog.snapshot(folder).entries.map(({ id, compiled }) => ({ label: compiled.entry.name, description: 'Скрыть', id, hide: true })),
        ...hidden.map((id) => ({ label: id, description: 'Вновь показать', id, hide: false }))
      ];
      const selected = await vscode.window.showQuickPick(items, { placeHolder: 'Видимость шаблонов BSL' });
      if (selected) {
        await catalog.setHidden(selected.id, selected.hide, folder);
      }
    })),
    registerCommand('onecdev.bslTemplates.previewCatalog', () => reportFailure(async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        return;
      }
      const result = parseCatalog(editor.document.getText());
      if (!result.ok) {
        void vscode.window.showWarningMessage(result.diagnostics.map(({ message }) => message).join('\n'));
        return;
      }
      const folder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
      const source = folder && catalog.projectUri(folder).toString() === editor.document.uri.toString() ? 'project' : 'personal';
      const templates: ResolvedTemplate[] = [];
      for (const entry of result.value.file.templates) {
        if (entry.enabled !== false) {
          const compiled = compileTemplate(entry);
          if (compiled.ok) {
            templates.push({ id: entry.id, compiled: compiled.value, source, revision: 'draft' });
          }
        }
      }
      const selected = await pickTemplate(templates);
      if (selected) {
        await runBslTemplate({ ...selected, folder, action: 'preview', sample: true }, { ...services, isCurrent: () => true });
      }
    }))
  );
}
