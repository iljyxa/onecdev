import type { ReportFiles } from '../../domain/OperationProgress';
import type { ConfigEntry } from '../../domain/Configuration';
import type { UnloadedChanges, UnloadedChangesScanner } from '../../infra/cache/UnloadedChangesScanner';
import { isPathInsideRoot, pathKey } from '../../infra/fs/PathKey';
import type { RepositoryService, RepositoryTarget } from '../../infra/repository/RepositoryService';
import { WorkingSetIndex, type WorkingSetSource } from '../../infra/repository/WorkingSetIndex';
import type { MetadataTreeProvider } from './MetadataTreeProvider';

/** Состояние фильтра для панели навигатора. */
export interface WorkingSetFilterStatus {
  readonly active: boolean;
  /** Идёт полный пересчёт изменений: в дереве показан предварительный результат. */
  readonly pending: boolean;
  /** Сообщение над деревом; только у активного фильтра. */
  readonly message?: string;
}

export interface WorkingSetFilterControllerDeps {
  readonly scanner: Pick<UnloadedChangesScanner, 'scan' | 'refreshFiles'>;
  readonly treeProvider: Pick<MetadataTreeProvider, 'getEntries' | 'setWorkingSetFilter'>;
  readonly repositoryService?: Pick<
    RepositoryService,
    'resolveTargetByConfigRoot' | 'isConnected' | 'listOwnLockedFullNames' | 'onDidChangeLocks'
  >;
  readonly onDidChangeStatus: () => void;
  readonly log?: (message: string) => void;
  /** Пауза сбора событий файлов перед пересчётом. */
  readonly fileDebounceMs?: number;
  /**
   * Сколько событий файлов пересчитывается точечно; больше (checkout, массовая
   * замена) — полный асинхронный пересчёт вместо синхронного хеширования пачки.
   */
  readonly maxIncrementalFiles?: number;
}

const DEFAULT_FILE_DEBOUNCE_MS = 500;
const DEFAULT_MAX_INCREMENTAL_FILES = 200;

/**
 * Фильтр дерева «изменённые и захваченные»: держит незагруженные изменения по
 * каждой конфигурации и захваты, собирает из них `WorkingSetIndex` и отдаёт его
 * дереву. Состояние живёт только в сессии, как строка поиска.
 */
export class WorkingSetFilterController {
  private active = false;
  private progress: ScanProgress | undefined;
  private progressTimer: NodeJS.Timeout | undefined;
  private scanIncomplete = false;
  private unitCount = 0;
  private readonly changes = new Map<string, UnloadedChanges>();
  private readonly pendingFiles = new Set<string>();
  private fileTimer: NodeJS.Timeout | undefined;
  /** Номер полного пересчёта: результат устаревшего пересчёта отбрасывается. */
  private generation = 0;
  private disposed = false;
  private readonly locksSubscription: { dispose(): void } | undefined;

  constructor(private readonly deps: WorkingSetFilterControllerDeps) {
    this.locksSubscription = deps.repositoryService?.onDidChangeLocks(() => {
      if (this.active && !this.disposed) {
        this.applyIndex();
      }
    });
  }

  dispose(): void {
    this.disposed = true;
    this.active = false;
    this.generation += 1;
    this.stopProgress();
    this.locksSubscription?.dispose();
    this.clearFileTimer();
    this.pendingFiles.clear();
    this.changes.clear();
    this.unitCount = 0;
    this.scanIncomplete = false;
  }

  getStatus(): WorkingSetFilterStatus {
    if (!this.active) {
      return { active: false, pending: false };
    }
    return { active: true, pending: !!this.progress, message: this.buildMessage() };
  }

  async toggle(): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (this.active) {
      this.active = false;
      this.stopProgress();
      this.generation += 1;
      this.unitCount = 0;
      this.changes.clear();
      this.pendingFiles.clear();
      this.clearFileTimer();
      this.deps.treeProvider.setWorkingSetFilter(undefined);
      this.deps.onDidChangeStatus();
      return;
    }
    this.active = true;
    await this.rescan();
  }

  /**
   * Полный пересчёт незагруженных изменений: при включении, после операций с базой
   * (хеш-кэш обновлён) и при смене состава конфигураций. У выключенного фильтра — no-op.
   */
  async rescan(): Promise<void> {
    if (this.disposed || !this.active) {
      return;
    }
    const generation = ++this.generation;
    this.stopProgress();
    const entries = this.deps.treeProvider.getEntries();
    const progress = new ScanProgress(entries.length);
    this.progress = progress;
    let lastMessage = progress.message();
    this.progressTimer = setInterval(() => {
      const current = progress.message();
      if (current !== lastMessage) {
        lastMessage = current;
        this.deps.onDidChangeStatus();
      }
    }, 100);
    this.pendingFiles.clear();
    this.clearFileTimer();
    this.applyIndex();

    // Каждый обход обновляет только свой объект, даже если его сменил новый пересчёт.
    const scanned = await Promise.all(entries.map(async entry => {
      const item = await this.scanEntry(entry, progress.trackFiles());
      progress.completed += 1;
      return item;
    }));
    if (this.isDisposed() || generation !== this.generation) {
      return;
    }
    this.scanIncomplete = scanned.includes(undefined);
    this.changes.clear();
    for (const item of scanned) {
      if (item) {
        this.changes.set(pathKey(item.entry.rootPath), item);
      }
    }
    this.stopProgress();
    // За время обхода уже прочитанные файлы могли измениться.
    this.clearFileTimer();
    if (this.pendingFiles.size > 0) {
      this.flushFileChanges();
    } else {
      this.applyIndex();
    }
  }

  /** Событие файла выгрузки; пересчёт — пачкой после паузы. */
  notifyFileChanged(filePath: string): void {
    if (this.disposed || !this.active) {
      return;
    }
    this.pendingFiles.add(filePath);
    if (this.fileTimer) {
      return;
    }
    this.fileTimer = setTimeout(() => {
      this.fileTimer = undefined;
      this.flushFileChanges();
    }, this.deps.fileDebounceMs ?? DEFAULT_FILE_DEBOUNCE_MS);
  }

  /** Точечный пересчёт по накопленным событиям файлов. */
  flushFileChanges(): void {
    if (this.disposed || !this.active || this.progress || this.pendingFiles.size === 0) {
      return;
    }
    const files = [...this.pendingFiles];
    this.pendingFiles.clear();
    if (files.length > (this.deps.maxIncrementalFiles ?? DEFAULT_MAX_INCREMENTAL_FILES)) {
      void this.rescan();
      return;
    }
    for (const [key, current] of this.changes) {
      const ownFiles = files.filter((file) => isPathInsideRoot(current.entry.rootPath, file));
      if (ownFiles.length > 0) {
        this.changes.set(key, this.deps.scanner.refreshFiles(current, ownFiles));
      }
    }
    this.applyIndex();
  }

  private async scanEntry(entry: ConfigEntry, onFiles: ReportFiles): Promise<UnloadedChanges | undefined> {
    try {
      return await this.deps.scanner.scan(entry, onFiles);
    } catch (error) {
      this.deps.log?.(`[working-set] Не удалось посчитать изменения ${entry.rootPath}: ${String(error)}`);
      return undefined;
    }
  }

  private applyIndex(): void {
    const sources: WorkingSetSource[] = [];
    for (const entry of this.deps.treeProvider.getEntries()) {
      const changes = this.changes.get(pathKey(entry.rootPath));
      const target = this.resolveTarget(entry, changes?.name);
      if (!target) {
        continue;
      }
      sources.push({
        target,
        changedRelativePaths: changes?.changed ?? [],
        ownLockedFullNames: this.listOwnLocks(target),
      });
    }
    const index = WorkingSetIndex.build(sources);
    this.unitCount = index.unitCount;
    this.deps.treeProvider.setWorkingSetFilter(index);
    this.deps.onDidChangeStatus();
  }

  private resolveTarget(entry: ConfigEntry, name: string | undefined): RepositoryTarget | undefined {
    try {
      const resolved = this.deps.repositoryService?.resolveTargetByConfigRoot(entry.rootPath);
      if (resolved) {
        return resolved;
      }
    } catch (error) {
      this.deps.log?.(`[working-set] Не удалось определить цель хранилища ${entry.rootPath}: ${String(error)}`);
    }
    return name === undefined ? undefined : {
      configRoot: entry.rootPath,
      configKind: entry.kind,
      extensionName: entry.kind === 'cfe' ? name : undefined,
      displayName: name,
    };
  }

  private listOwnLocks(target: RepositoryTarget): string[] {
    const repositoryService = this.deps.repositoryService;
    try {
      return repositoryService?.isConnected(target) ? repositoryService.listOwnLockedFullNames(target) : [];
    } catch (error) {
      this.deps.log?.(`[working-set] Не удалось прочитать захваты ${target.configRoot}: ${String(error)}`);
      return [];
    }
  }

  private buildMessage(): string {
    if (this.progress) {
      return this.progress.message();
    }
    const parts = [`Фильтр: не загруженные в базу и захваченные (${String(this.unitCount)})`];
    let deleted = 0;
    const withoutBaseline: string[] = [];
    for (const changes of this.changes.values()) {
      deleted += changes.deleted.size;
      if (!changes.hasBaseline) {
        withoutBaseline.push(changes.name);
      }
    }
    if (deleted > 0) {
      parts.push(`+ ${String(deleted)} удалённых`);
    }
    if (withoutBaseline.length > 0) {
      parts.push(`нет данных о загрузке в базу: ${withoutBaseline.join(', ')}`);
    }
    if (this.scanIncomplete) {
      parts.push('список изменений может быть неполным');
    }
    return parts.join('; ');
  }

  private isDisposed(): boolean {
    return this.disposed;
  }

  private stopProgress(): void {
    clearInterval(this.progressTimer);
    this.progressTimer = undefined;
    this.progress = undefined;
  }

  private clearFileTimer(): void {
    if (this.fileTimer) {
      clearTimeout(this.fileTimer);
      this.fileTimer = undefined;
    }
  }
}

class ScanProgress {
  completed = 0;
  private files = 0;
  private readonly started = Date.now();

  constructor(private readonly total: number) {}

  trackFiles(): ReportFiles {
    let previous = 0;
    return done => {
      this.files += done - previous;
      previous = done;
    };
  }

  message(): string {
    const seconds = Math.floor((Date.now() - this.started) / 1000);
    return `Фильтр: подсчёт изменений… · конфигураций ${String(this.completed)} из ${String(this.total)} · файлов ${String(this.files)} · ${String(seconds)} с`;
  }
}
