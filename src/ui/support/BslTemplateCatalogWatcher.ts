import { createHash } from 'crypto';
import * as vscode from 'vscode';
import {
  resolveCatalog, type CatalogLayer, type CatalogSnapshot, type ResolvedTemplate
} from '../../domain/bslTemplates/TemplateCatalogResolver';
import type { TemplateDiagnostic } from '../../domain/bslTemplates/TemplateModel';
import { compileTemplate } from '../../domain/bslTemplates/TemplateParser';
import { parseCatalog } from '../../infra/bslTemplates/TemplateCatalog';

const PROJECT_FILE = '.vscode/onecdev-bsl-templates.json';

function personalCatalogUri(context: Pick<vscode.ExtensionContext, 'globalStorageUri'>): vscode.Uri {
  return vscode.Uri.joinPath(context.globalStorageUri, 'bsl-templates', 'templates.json');
}

function projectCatalogUri(folder: vscode.WorkspaceFolder): vscode.Uri {
  return vscode.Uri.joinPath(folder.uri, ...PROJECT_FILE.split('/'));
}
const EMPTY_CATALOG = new TextEncoder().encode('{\n  "version": 1,\n  "templates": []\n}\n');

function diagnosticsOf(result: ReturnType<typeof parseCatalog>): readonly TemplateDiagnostic[] {
  if (!result.ok) {
    return result.diagnostics;
  }
  const diagnostics = [...result.value.diagnostics];
  for (const entry of result.value.file.templates) {
    if (entry.enabled !== false) {
      const compiled = compileTemplate(entry);
      if (!compiled.ok) {
        diagnostics.push(...compiled.diagnostics);
      }
    }
  }
  return diagnostics;
}

function positionAt(content: string, offset: number): vscode.Position {
  const preceding = content.slice(0, offset).split(/\r?\n/);
  return new vscode.Position(preceding.length - 1, preceding[preceding.length - 1].length);
}

function rangeForEntry(content: string, id: string | undefined): vscode.Range {
  if (id) {
    for (const candidate of content.matchAll(/(?<!\\)"id"\s*:\s*("(?:\\.|[^"\\])*")/g)) {
      if (candidate[1] === JSON.stringify(id)) {
        const end = candidate.index + candidate[0].length;
        return new vscode.Range(positionAt(content, end - candidate[1].length), positionAt(content, end));
      }
    }
  }
  return new vscode.Range(0, 0, 0, 0);
}

export class BslTemplateCatalogWatcher implements vscode.Disposable {
  readonly personalUri: vscode.Uri;
  private readonly builtinUri: vscode.Uri;
  private readonly diagnostics = vscode.languages.createDiagnosticCollection('onecdev-bsl-templates');
  private readonly layers = new Map<string, CatalogLayer>();
  private readonly pending = new Map<string, symbol>();
  private readonly watchers = new Map<string, vscode.FileSystemWatcher>();
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly snapshots = new Map<string, CatalogSnapshot>();
  private disposed = false;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.personalUri = personalCatalogUri(context);
    this.builtinUri = vscode.Uri.joinPath(context.extensionUri, 'snippets', 'onecdev-bsl-templates.json');
  }

  start(): void {
    const storage = this.context.globalStorageUri;
    const directory = storage.path.slice(storage.path.lastIndexOf('/') + 1);
    this.watch(this.personalUri, vscode.Uri.joinPath(storage, '..'), directory + '/bsl-templates/templates.json');
    void this.refresh(this.builtinUri);
    this.syncWorkspaceFolders(vscode.workspace.workspaceFolders ?? []);
    this.subscriptions.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.syncWorkspaceFolders(vscode.workspace.workspaceFolders ?? [])),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (this.watchers.has(doc.uri.toString())) {
          void this.refresh(doc.uri);
        }
      }),
      vscode.workspace.onDidChangeTextDocument(({ document }) => {
        if (this.watchers.has(document.uri.toString())) {
          const content = document.getText();
          this.report(document.uri, diagnosticsOf(parseCatalog(content)), content);
        }
      })
    );
  }

  static isCatalogUri(context: Pick<vscode.ExtensionContext, 'globalStorageUri'>, uri: vscode.Uri): boolean {
    const personal = personalCatalogUri(context);
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    return uri.toString() === personal.toString() || (folder !== undefined
      && uri.toString() === projectCatalogUri(folder).toString());
  }

  projectUri(folder: vscode.WorkspaceFolder): vscode.Uri {
    return projectCatalogUri(folder);
  }

  snapshot(folder?: vscode.WorkspaceFolder): CatalogSnapshot {
    const key = folder?.uri.toString() ?? '';
    const cached = this.snapshots.get(key);
    if (cached) {
      return cached;
    }
    const result = resolveCatalog({
      builtin: this.layers.get(this.builtinUri.toString()),
      personal: this.layers.get(this.personalUri.toString()),
      project: folder && this.layers.get(this.projectUri(folder).toString())
    }, new Set(this.context.globalState.get<string[]>(this.hideKey(folder), [])));
    this.snapshots.set(key, result);
    return result;
  }

  isCurrent(template: ResolvedTemplate, folder?: vscode.WorkspaceFolder): boolean {
    return this.snapshot(folder).entries.some((entry) => entry.id === template.id
      && entry.source === template.source && entry.revision === template.revision);
  }

  async setHidden(id: string, hidden: boolean, folder?: vscode.WorkspaceFolder): Promise<void> {
    const key = this.hideKey(folder);
    const hiddenIds = new Set(this.context.globalState.get<string[]>(key, []));
    if (hidden) {
      hiddenIds.add(id);
    } else {
      hiddenIds.delete(id);
    }
    await this.context.globalState.update(key, [...hiddenIds]);
    this.snapshots.clear();
  }

  hidden(folder?: vscode.WorkspaceFolder): readonly string[] {
    return this.context.globalState.get<string[]>(this.hideKey(folder), []);
  }

  async refresh(uri: vscode.Uri): Promise<void> {
    const key = uri.toString();
    const generation = Symbol(key);
    this.pending.set(key, generation);
    try {
      const content = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
      if (!this.isLatest(key, generation)) {
        return;
      }
      const result = parseCatalog(content);
      if (result.ok) {
        this.layers.set(key, {
          revision: createHash('sha256').update(content).digest('hex'),
          entries: result.value.file.templates
        });
        this.snapshots.clear();
      }
      const draft = vscode.workspace.textDocuments.find(document => document.isDirty && document.uri.toString() === key);
      if (draft) {
        const draftText = draft.getText();
        this.report(uri, diagnosticsOf(parseCatalog(draftText)), draftText);
      } else {
        this.report(uri, diagnosticsOf(result), content);
      }
    } catch (error) {
      if (!this.isLatest(key, generation)) {
        return;
      }
      if (error instanceof vscode.FileSystemError && error.code === 'FileNotFound') {
        this.layers.delete(key);
        this.snapshots.clear();
        this.diagnostics.delete(uri);
      } else {
        this.report(uri, [{ code: 'read', message: 'Не удалось прочитать каталог шаблонов.' }]);
      }
    } finally {
      if (this.isLatest(key, generation)) {
        this.pending.delete(key);
      }
    }
  }

  async open(uri: vscode.Uri): Promise<void> {
    try {
      await vscode.workspace.fs.stat(uri);
    } catch (error) {
      if (!(error instanceof vscode.FileSystemError) || error.code !== 'FileNotFound') {
        throw error;
      }
      const create = 'Создать каталог';
      if (await vscode.window.showInformationMessage('Каталог шаблонов ещё не создан.', create) !== create) {
        return;
      }
      await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
      if (!await vscode.workspace.applyEdit(this.createCatalogEdit(uri))) {
        throw new Error('Редактор не создал каталог шаблонов.', { cause: error });
      }
      await this.refresh(uri);
    }
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
  }

  dispose(): void {
    this.disposed = true;
    this.pending.clear();
    this.diagnostics.dispose();
    for (const disposable of [...this.watchers.values(), ...this.subscriptions]) {
      disposable.dispose();
    }
  }

  private createCatalogEdit(uri: vscode.Uri): vscode.WorkspaceEdit {
    const edit = new vscode.WorkspaceEdit();
    edit.createFile(uri, { ignoreIfExists: true, contents: EMPTY_CATALOG });
    return edit;
  }

  private hideKey(folder?: vscode.WorkspaceFolder): string {
    return 'onecdev.bslTemplates.hidden:' + (folder?.uri.toString() ?? '');
  }

  private isLatest(key: string, generation: symbol): boolean {
    return !this.disposed && this.pending.get(key) === generation;
  }

  private report(uri: vscode.Uri, values: readonly TemplateDiagnostic[], content = ''): void {
    const diagnostics = values.map(({ offset, message, code, templateId }) => {
      const bodyLocation = offset === undefined ? '' : ' (позиция в теле: ' + String(offset + 1) + ')';
      const text = templateId ? templateId + ' — ' + message + bodyLocation : message;
      const diagnostic = new vscode.Diagnostic(rangeForEntry(content, templateId), text);
      diagnostic.code = code;
      diagnostic.source = 'onecdev';
      return diagnostic;
    });
    this.diagnostics.set(uri, diagnostics);
  }

  syncWorkspaceFolders(folders: readonly vscode.WorkspaceFolder[]): void {
    const keep = new Set([this.personalUri.toString()]);
    for (const folder of folders) {
      const uri = this.projectUri(folder);
      keep.add(uri.toString());
      this.watch(uri, folder.uri, PROJECT_FILE);
    }
    for (const [key, watcher] of this.watchers) {
      if (keep.has(key)) {
        continue;
      }
      watcher.dispose();
      this.watchers.delete(key);
      this.pending.delete(key);
      this.layers.delete(key);
      this.diagnostics.delete(vscode.Uri.parse(key));
    }
    this.snapshots.clear();
  }

  private watch(uri: vscode.Uri, base: vscode.Uri, pattern: string): void {
    const key = uri.toString();
    if (this.watchers.has(key)) {
      return;
    }
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(base, pattern));
    watcher.onDidCreate(() => { void this.refresh(uri); });
    watcher.onDidChange(() => { void this.refresh(uri); });
    watcher.onDidDelete(() => { void this.refresh(uri); });
    this.watchers.set(key, watcher);
    void this.refresh(uri);
  }
}
