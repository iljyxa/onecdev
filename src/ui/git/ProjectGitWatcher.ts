import * as vscode from 'vscode';
import { GitStateObserver } from './GitStateObserver';
import type { GitApiLike } from './gitExtensionApi';

export interface ProjectGitWatcherDeps {
  readonly folderPath: string;
  readonly loadGitApi: () => Promise<GitApiLike | undefined>;
  readonly onDecorationRefresh: () => void;
  readonly onGitRootChanged: (gitRoot: string | null) => void;
}

/**
 * Наблюдатель git-корня папки-проекта: следит за состоянием репозитория
 * встроенного Git-расширения и пересоздаёт fs-вотчер `.git` при смене корня.
 * Ресурсы принадлежат контексту папки и снимаются его закрытием.
 */
export class ProjectGitWatcher implements vscode.Disposable {
  private observer: GitStateObserver | undefined;
  private decorationWatcher: vscode.Disposable | undefined;
  private startPromise: Promise<void> | undefined;
  private disposed = false;

  constructor(private readonly deps: ProjectGitWatcherDeps) {}

  start(): Promise<void> {
    this.startPromise ??= this.startInternal();
    return this.startPromise;
  }

  dispose(): void {
    this.disposed = true;
    this.observer?.dispose();
    this.decorationWatcher?.dispose();
    this.observer = undefined;
    this.decorationWatcher = undefined;
  }

  private async startInternal(): Promise<void> {
    const api = await this.deps.loadGitApi();
    if (this.disposed) {
      return;
    }
    const observer = new GitStateObserver(
      api,
      this.deps.folderPath,
      () => this.deps.onDecorationRefresh(),
      (gitRoot) => { this.handleGitRoot(gitRoot); }
    );
    this.observer = observer;
    observer.start();
  }

  private handleGitRoot(gitRoot: string | null): void {
    this.decorationWatcher?.dispose();
    this.decorationWatcher = gitRoot ? this.watchGitRoot(gitRoot) : undefined;
    this.deps.onGitRootChanged(gitRoot);
  }

  private watchGitRoot(gitRoot: string): vscode.Disposable {
    // База — реальный git toplevel, а не корень рабочей папки:
    // выгрузка 1С может лежать в подкаталоге репозитория, тогда `.git` находится
    // выше `workspaceFolder`. `.git/logs/HEAD` ловит commit/reset/checkout,
    // которые не всегда трогают `HEAD`/`index` наблюдаемым fs-событием.
    const gitBase = vscode.Uri.file(gitRoot);
    const watchers = [
      new vscode.RelativePattern(gitBase, '.git/HEAD'),
      new vscode.RelativePattern(gitBase, '.git/index'),
      new vscode.RelativePattern(gitBase, '.git/packed-refs'),
      new vscode.RelativePattern(gitBase, '.git/logs/HEAD'),
      new vscode.RelativePattern(gitBase, '.git/refs/**'),
    ].map((pattern) => vscode.workspace.createFileSystemWatcher(pattern, false, false, false));
    const refresh = () => this.deps.onDecorationRefresh();
    const subscriptions: vscode.Disposable[] = [...watchers];
    for (const watcher of watchers) {
      subscriptions.push(
        watcher.onDidCreate(refresh),
        watcher.onDidDelete(refresh),
        watcher.onDidChange(refresh)
      );
    }
    return vscode.Disposable.from(...subscriptions);
  }
}
