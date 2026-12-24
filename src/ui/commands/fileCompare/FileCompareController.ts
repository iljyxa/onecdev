import * as path from 'path';
import * as vscode from 'vscode';
import type { RepositoryTarget } from '../../../infra/repository/RepositoryService';
import { buildOnecGitUri } from '../../git/OnecGitContentProvider';
import type { OnecRepositoryContentProvider } from '../../git/OnecRepositoryContentProvider';
import { DEFAULT_REPOSITORY_FILE_SYNC_DEPS, type RepositoryFileSyncDeps, type RepositoryFileSyncServices } from '../repository/RepositoryFileSyncShared';
import { resolveFileCompareSource, formatFileCompareTitle } from './fileCompareSource';
import { loadRepositoryFileReference } from './RepositoryFileReference';

export const FILE_COMPARE_COMMAND = 'onecdev.compareFile';
export const FILE_COMPARE_AVAILABLE_CONTEXT = 'onecdev.canCompareFile';

export interface FileCompareDeps {
  dumpToTemp: RepositoryFileSyncDeps['dumpToTemp'];
  notifyBusy: (message: string) => void;
  notifyError: (message: string) => void;
  openDiff: (original: vscode.Uri, modified: vscode.Uri, title: string) => Promise<void>;
}

export const DEFAULT_FILE_COMPARE_DEPS: FileCompareDeps = {
  dumpToTemp: DEFAULT_REPOSITORY_FILE_SYNC_DEPS.dumpToTemp,
  notifyBusy: DEFAULT_REPOSITORY_FILE_SYNC_DEPS.notifyBusy,
  notifyError: DEFAULT_REPOSITORY_FILE_SYNC_DEPS.notifyError,
  openDiff: (original, modified, title) => Promise.resolve(
    vscode.commands.executeCommand('vscode.diff', original, modified, title)
  ).then(() => undefined),
};

/** Команда сравнения текущего файла с хранилищем 1С или Git и её доступность в меню. */
export class FileCompareController {
  constructor(
    private readonly services: RepositoryFileSyncServices,
    private readonly getWorkspaceGitRoot: () => string | null,
    private readonly repositoryContentProvider: OnecRepositoryContentProvider,
    private readonly deps: FileCompareDeps = DEFAULT_FILE_COMPARE_DEPS
  ) {}

  refreshContext(editor: vscode.TextEditor | undefined = vscode.window.activeTextEditor): void {
    const filePath = editorFilePath(editor);
    const available = filePath !== undefined && this.canCompare(filePath);
    void vscode.commands.executeCommand('setContext', FILE_COMPARE_AVAILABLE_CONTEXT, available);
  }

  canCompare(filePath: string): boolean {
    return resolveFileCompareSource(filePath, this.services.repositoryService, this.getWorkspaceGitRoot()) !== null;
  }

  async run(uri?: vscode.Uri): Promise<void> {
    const filePath = resolveCompareFilePath(uri);
    if (!filePath) {
      return;
    }
    const source = resolveFileCompareSource(filePath, this.services.repositoryService, this.getWorkspaceGitRoot());
    if (!source) {
      return;
    }
    if (source.kind === 'git') {
      await this.openGitDiff(filePath, source.gitRoot);
      return;
    }
    await this.openRepositoryDiff(filePath, source.target);
  }

  private async openGitDiff(filePath: string, gitRoot: string): Promise<void> {
    const original = buildOnecGitUri(gitRoot, filePath, 'HEAD');
    await this.deps.openDiff(original, vscode.Uri.file(filePath), formatFileCompareTitle(path.basename(filePath), 'Git: HEAD'));
  }

  private async openRepositoryDiff(filePath: string, target: RepositoryTarget): Promise<void> {
    const result = await loadRepositoryFileReference(target, filePath, this.services, {
      dumpToTemp: this.deps.dumpToTemp,
      notifyBusy: this.deps.notifyBusy,
    });
    if (result.status === 'busy') {
      return;
    }
    if (result.status === 'error') {
      this.deps.notifyError(`Не удалось получить версию файла из хранилища: ${result.reason}`);
      return;
    }
    const original = this.repositoryContentProvider.store(filePath, result.content ?? '');
    try {
      await this.deps.openDiff(original, vscode.Uri.file(filePath), formatFileCompareTitle(path.basename(filePath), 'хранилище 1С'));
    } catch (error) {
      this.repositoryContentProvider.release(original);
      throw error;
    }
  }
}

function editorFilePath(editor: vscode.TextEditor | undefined): string | undefined {
  const uri = editor?.document.uri;
  return uri?.scheme === 'file' ? uri.fsPath : undefined;
}

function resolveCompareFilePath(uri: vscode.Uri | undefined): string | undefined {
  if (uri !== undefined) {
    return uri.scheme === 'file' ? uri.fsPath : undefined;
  }
  return editorFilePath(vscode.window.activeTextEditor);
}

export function registerFileCompareCommands(
  context: Pick<vscode.ExtensionContext, 'subscriptions'>,
  services: { fileCompareController?: FileCompareController }
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(FILE_COMPARE_COMMAND, (uri?: vscode.Uri) => services.fileCompareController?.run(uri))
  );
}
