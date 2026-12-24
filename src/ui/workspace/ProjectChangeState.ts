import type { ConfigEntry } from '../../domain/Configuration';
import { ConfigurationCleanWindow } from '../../infra/fs/ConfigurationCleanWindow';
import type { ChangedConfiguration, ConfigurationChangeDetector } from '../../infra/fs/ConfigurationChangeDetector';
import { isPathInsideRoot, pathKey } from '../../infra/fs/PathKey';
import type { MetadataTreeProvider } from '../tree/MetadataTreeProvider';
import type { WorkingSetFilterController } from '../tree/WorkingSetFilterController';

const CONFIG_KIND_ORDER: Record<ConfigEntry['kind'], number> = { cf: 0, cfe: 1 };

export interface ProjectChangeStateDeps {
  readonly treeProvider: Pick<
    MetadataTreeProvider,
    'getEntries' | 'refresh' | 'refreshCacheForFiles' | 'refreshDecorations'
  >;
  readonly changeDetector: Pick<ConfigurationChangeDetector, 'detect' | 'describe'>;
  readonly cleanWindow: Pick<ConfigurationCleanWindow, 'open' | 'isOpenFor'>;
  readonly workingSetFilterController: Pick<WorkingSetFilterController, 'rescan' | 'notifyFileChanged'>;
  readonly log: (line: string) => void;
  readonly setContext: (key: string, value: unknown) => void;
  readonly refreshGitMetadata: () => void;
  readonly refreshMetadataChanges: () => void;
  readonly settleDelayMs?: number;
  readonly changeStateDebounceMs?: number;
  readonly treeCacheDebounceMs?: number;
  readonly decorationDebounceMs?: number;
}

/**
 * Проектное состояние изменений: отметка изменённых конфигураций, окно тишины,
 * подавление собственной перезагрузки и отложенные обновления кэша/декораций.
 * Живёт в контексте папки и освобождает свои таймеры при закрытии.
 */
export class ProjectChangeState {
  private changedConfigurations: ChangedConfiguration[] = [];
  private changeStateTimer: NodeJS.Timeout | undefined;
  private treeCacheTimer: NodeJS.Timeout | undefined;
  private decorationRefreshTimer: NodeJS.Timeout | undefined;
  private cleanWindowSettleTimer: NodeJS.Timeout | undefined;
  private readonly pendingTreeCacheFiles = new Set<string>();
  // Два разных механизма подавления собственных записей, не путать:
  // suppressedConfigurationReloads — пофайловый, гасит ПЕРЕСТРОЙКУ КЭША дерева по
  // конкретным записанным файлам; cleanWindow — по корню конфигурации, гасит
  // пометку «изменена» на хвосте запоздавших событий watcher после операции с базой.
  private readonly suppressedConfigurationReloads = new Map<string, number>();
  private disposed = false;

  constructor(private readonly deps: ProjectChangeStateDeps) {}

  getChangedConfigurations(): ChangedConfiguration[] {
    if (this.disposed) {
      return [];
    }
    this.refreshChangedConfigurationState();
    return [...this.changedConfigurations];
  }

  refreshChangedConfigurationState(changed?: ChangedConfiguration[]): void {
    if (this.disposed) {
      return;
    }
    const next = changed ?? this.deps.changeDetector.detect(this.deps.treeProvider.getEntries());
    this.changedConfigurations = next;
    this.deps.setContext('onecdev.hasChangedConfigurations', next.length > 0);
  }

  markChangedConfigurationByFiles(filePaths: string[]): void {
    if (this.disposed) {
      return;
    }
    const countsByRoot = new Map<string, { entry: ConfigEntry; count: number }>();
    for (const filePath of filePaths) {
      const entry = this.deps.treeProvider
        .getEntries()
        .find((item) => isPathInsideRoot(item.rootPath, filePath));
      if (!entry) {
        continue;
      }
      const key = pathKey(entry.rootPath);
      const current = countsByRoot.get(key);
      countsByRoot.set(key, { entry, count: (current?.count ?? 0) + 1 });
    }
    for (const { entry, count } of countsByRoot.values()) {
      this.markChangedConfiguration(entry, count);
    }
  }

  markConfigurationsClean(rootPaths: string[]): void {
    if (this.disposed || rootPaths.length === 0) {
      return;
    }
    // Watcher доставит события файлов, записанных операцией, уже после этой точки.
    // Окно тишины гасит их, а по его закрытии ровно один раз пересчитывается
    // фактическое состояние по хеш-кэшу — так правка, сделанная пользователем
    // во время окна, не теряется, а пересчёт не запускается на каждое событие watcher.
    this.deps.cleanWindow.open(rootPaths);
    void this.deps.workingSetFilterController.rescan();
    clearTimeout(this.cleanWindowSettleTimer);
    this.cleanWindowSettleTimer = setTimeout(() => {
      this.cleanWindowSettleTimer = undefined;
      if (this.disposed) {
        return;
      }
      this.refreshChangedConfigurationState();
      // Операция с базой обновила хеш-кэш — базовую линию фильтра «изменённые и захваченные».
      void this.deps.workingSetFilterController.rescan();
    }, this.deps.settleDelayMs ?? ConfigurationCleanWindow.defaultDurationMs + 1_000);
    const clean = new Set(rootPaths.map((item) => pathKey(item)));
    this.changedConfigurations = this.changedConfigurations.filter(
      (item) => !clean.has(pathKey(item.rootPath))
    );
    this.deps.setContext('onecdev.hasChangedConfigurations', this.changedConfigurations.length > 0);
  }

  scheduleChangedConfigurationStateRefresh(uri?: { readonly fsPath: string }): void {
    if (this.disposed) {
      return;
    }
    // События файлов, записанных самим импортом/обновлением, watcher доставляет с
    // задержкой — уже после markConfigurationsClean. Пока окно тишины открыто,
    // такое событие игнорируется целиком: хеш-кэш операция только что
    // актуализировала, а пересчёт detect (stat-проход по всей выгрузке, в худшем
    // случае — без stat-индекса — ещё и хеширование каждого файла) на каждое из
    // тысяч событий заблокировал бы Extension Host.
    // Отложенный фоновый пересчёт по окончании окна ставит markConfigurationsClean.
    if (uri && this.deps.cleanWindow.isOpenFor(uri.fsPath)) {
      return;
    }
    if (uri && this.markChangedConfigurationByFile(uri.fsPath)) {
      return;
    }
    if (this.changeStateTimer) {
      return;
    }
    this.changeStateTimer = setTimeout(() => {
      this.changeStateTimer = undefined;
      if (this.disposed) {
        return;
      }
      this.refreshChangedConfigurationState();
    }, this.deps.changeStateDebounceMs ?? 1_000);
  }

  scheduleTreeCacheRefresh(filePath: string): void {
    if (this.disposed) {
      return;
    }
    if (!this.deps.treeProvider.getEntries().some((entry) => isPathInsideRoot(entry.rootPath, filePath))) {
      return;
    }
    if (this.consumeSuppressedConfigurationReload(filePath)) {
      return;
    }
    this.pendingTreeCacheFiles.add(filePath);
    if (this.treeCacheTimer) {
      return;
    }
    this.treeCacheTimer = setTimeout(() => {
      this.treeCacheTimer = undefined;
      if (this.disposed) {
        return;
      }
      const filePaths = [...this.pendingTreeCacheFiles];
      this.pendingTreeCacheFiles.clear();
      if (!this.refreshTreeCacheForFiles(filePaths)) {
        this.scheduleDecorationRefresh();
      }
    }, this.deps.treeCacheDebounceMs ?? 500);
  }

  scheduleDecorationRefresh(): void {
    if (this.disposed || this.decorationRefreshTimer) {
      return;
    }
    this.decorationRefreshTimer = setTimeout(() => {
      this.decorationRefreshTimer = undefined;
      if (this.disposed) {
        return;
      }
      this.deps.refreshGitMetadata();
      this.deps.treeProvider.refreshDecorations();
      this.deps.refreshMetadataChanges();
    }, this.deps.decorationDebounceMs ?? 500);
  }

  suppressConfigurationReloadForFiles(filePaths: string[]): void {
    if (this.disposed) {
      return;
    }
    const expiresAt = Date.now() + 5_000;
    for (const filePath of filePaths) {
      this.suppressedConfigurationReloads.set(pathKey(filePath), expiresAt);
    }
  }

  consumeSuppressedConfigurationReload(filePath: string): boolean {
    if (this.disposed) {
      return false;
    }
    const key = pathKey(filePath);
    const expiresAt = this.suppressedConfigurationReloads.get(key);
    if (!expiresAt) {
      return false;
    }
    if (expiresAt < Date.now()) {
      this.suppressedConfigurationReloads.delete(key);
      return false;
    }
    return true;
  }

  notifyWorkingSetFileChanged(filePath: string): void {
    if (this.disposed) {
      return;
    }
    this.deps.workingSetFilterController.notifyFileChanged(filePath);
  }

  isCleanWindowOpen(filePath: string): boolean {
    return !this.disposed && this.deps.cleanWindow.isOpenFor(filePath);
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.changeStateTimer);
    clearTimeout(this.treeCacheTimer);
    clearTimeout(this.decorationRefreshTimer);
    clearTimeout(this.cleanWindowSettleTimer);
    this.changeStateTimer = undefined;
    this.treeCacheTimer = undefined;
    this.decorationRefreshTimer = undefined;
    this.cleanWindowSettleTimer = undefined;
    this.pendingTreeCacheFiles.clear();
    this.changedConfigurations = [];
    this.suppressedConfigurationReloads.clear();
  }

  private markChangedConfigurationByFile(filePath: string): boolean {
    const entry = this.deps.treeProvider
      .getEntries()
      .find((item) => isPathInsideRoot(item.rootPath, filePath));
    if (!entry) {
      return false;
    }
    this.markChangedConfiguration(entry, 1);
    return true;
  }

  private markChangedConfiguration(entry: ConfigEntry, changedFilesCount: number): void {
    const existing = this.changedConfigurations.find((item) => item.rootPath === entry.rootPath);
    if (existing) {
      existing.changedFilesCount = Math.max(existing.changedFilesCount, changedFilesCount);
    } else {
      this.changedConfigurations = [
        ...this.changedConfigurations,
        this.deps.changeDetector.describe(entry, changedFilesCount),
      ].sort((left, right) => {
        if (left.kind !== right.kind) {
          return CONFIG_KIND_ORDER[left.kind] - CONFIG_KIND_ORDER[right.kind];
        }
        return left.name.localeCompare(right.name);
      });
    }
    this.deps.setContext('onecdev.hasChangedConfigurations', true);
  }

  private refreshTreeCacheForFiles(filePaths: string[]): boolean {
    try {
      const refreshed = this.deps.treeProvider.refreshCacheForFiles(filePaths);
      this.deps.refreshGitMetadata();
      this.deps.refreshMetadataChanges();
      return refreshed;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.log(`[meta-cache] Не удалось обновить кэш дерева: ${message}`);
      return false;
    }
  }
}
