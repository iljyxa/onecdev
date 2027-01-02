import * as path from 'path';
import * as vscode from 'vscode';
import { isWorkspaceServicePath } from '../../infra/fs/WorkspaceTempDir';

export interface ConfigurationChangeHandlerDeps {
  readonly rootPath: string;
  readonly isForeignPath?: (filePath: string) => boolean;
  readonly isSuppressed: (filePath: string) => boolean;
  readonly requestReload: (root?: string) => Promise<void>;
  readonly log: (line: string) => void;
}

/**
 * Реакция на корневой `Configuration.xml` выгрузки: собственная запись операции и
 * служебный каталог `.onecdev` не запускают перечитывание, событие надёжнее
 * отпечатка при замене XML того же размера в пределах одного тика ФС.
 */
export function createConfigurationChangeHandler(
  deps: ConfigurationChangeHandlerDeps
): (uri: vscode.Uri) => void {
  return (uri: vscode.Uri) => {
    if (isWorkspaceServicePath(deps.rootPath, uri.fsPath)) {
      return;
    }
    if (deps.isForeignPath?.(uri.fsPath)) {
      return;
    }
    if (deps.isSuppressed(uri.fsPath)) {
      return;
    }
    void deps.requestReload(path.dirname(uri.fsPath)).catch((error: unknown) => {
      deps.log(`Не удалось перечитать конфигурации: ${String(error)}`);
    });
  };
}

export interface SourceChangeHandlerDeps {
  readonly rootPath: string;
  readonly isForeignPath?: (filePath: string) => boolean;
  readonly isSuppressed: (filePath: string) => boolean;
  readonly reloadQueueSourceChanged: (filePath: string) => boolean;
  readonly scheduleChangedConfigurationStateRefresh: (uri: vscode.Uri) => void;
  readonly isCleanWindowOpen: (filePath: string) => boolean;
  readonly notifyWorkingSetFileChanged: (filePath: string) => void;
  readonly invalidateBasedOnXml: () => void;
  readonly scheduleTreeCacheRefresh: (filePath: string) => void;
  readonly scheduleDecorationRefresh: () => void;
  readonly onSourceFileChanged: (filePath: string) => void;
}

/** Реакция на изменения исходников выгрузки и XML/BSL-шаблонов. */
export function createSourceChangeHandler(deps: SourceChangeHandlerDeps): (uri: vscode.Uri) => void {
  return (uri: vscode.Uri) => {
    if (isWorkspaceServicePath(deps.rootPath, uri.fsPath)) {
      return;
    }
    if (deps.isForeignPath?.(uri.fsPath)) {
      return;
    }
    if (!deps.isSuppressed(uri.fsPath) && deps.reloadQueueSourceChanged(uri.fsPath)) {
      return;
    }
    deps.onSourceFileChanged(uri.fsPath);
    deps.scheduleChangedConfigurationStateRefresh(uri);
    // Пока открыто окно операции с базой, её записи учтёт полный пересчёт по его закрытии.
    if (!deps.isCleanWindowOpen(uri.fsPath)) {
      deps.notifyWorkingSetFileChanged(uri.fsPath);
    }
    if (path.extname(uri.fsPath).toLowerCase() === '.xml') {
      deps.invalidateBasedOnXml();
      // Корневой XML уже обслуживается отдельным watcher с фоновой пересборкой снимка.
      if (path.basename(uri.fsPath) !== 'Configuration.xml') {
        deps.scheduleTreeCacheRefresh(uri.fsPath);
      }
    } else {
      deps.scheduleDecorationRefresh();
    }
  };
}

export function createHashCacheChangeHandler(
  rescan: () => void,
  isForeignPath?: (filePath: string) => boolean
): (uri: vscode.Uri) => void {
  return (uri: vscode.Uri) => {
    if (isForeignPath?.(uri.fsPath)) {
      return;
    }
    // Запись эталона бывает и без правки исходников, например при освобождении
    // объекта. Изменения stat-индекса самого фильтра не должны запускать пересчёт.
    if (/^[a-f0-9]{40}\.json$/.test(path.basename(uri.fsPath))) {
      rescan();
    }
  };
}

export interface ProjectFileWatchersDeps {
  readonly folder: vscode.WorkspaceFolder;
  readonly onConfigurationChange: (uri: vscode.Uri) => void;
  readonly onSourceChange: (uri: vscode.Uri) => void;
  readonly onHashCacheChange: (uri: vscode.Uri) => void;
}

export function registerProjectFileWatchers(deps: ProjectFileWatchersDeps): vscode.Disposable {
  const configurationWatcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(deps.folder, 'src/**/Configuration.xml'),
    false,
    false,
    false
  );
  const watchers = [
    configurationWatcher,
    vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(deps.folder, 'src/**/*.xml'), false, false, false),
    vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(deps.folder, 'src/**/*.bsl'), false, false, false),
    vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(deps.folder, 'src/**/Ext/Template.txt'), false, false, false
    ),
    vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(deps.folder, 'src/**/Ext/Template.bin'), false, false, false
    ),
    vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(deps.folder, 'src/**/Ext/Template/*.html'), false, false, false
    ),
  ];
  const sourceWatchers = watchers.slice(1);
  const hashCacheWatcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(deps.folder, '.onecdev/cache/*.json')
  );
  const subscriptions: vscode.Disposable[] = [
    ...watchers,
    configurationWatcher.onDidCreate(deps.onConfigurationChange),
    configurationWatcher.onDidDelete(deps.onConfigurationChange),
    configurationWatcher.onDidChange(deps.onConfigurationChange),
    hashCacheWatcher,
    hashCacheWatcher.onDidCreate(deps.onHashCacheChange),
    hashCacheWatcher.onDidChange(deps.onHashCacheChange),
    hashCacheWatcher.onDidDelete(deps.onHashCacheChange),
  ];
  for (const watcher of sourceWatchers) {
    subscriptions.push(
      watcher.onDidCreate(deps.onSourceChange),
      watcher.onDidDelete(deps.onSourceChange),
      watcher.onDidChange(deps.onSourceChange)
    );
  }
  return vscode.Disposable.from(...subscriptions);
}
