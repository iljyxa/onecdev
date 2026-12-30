import * as fs from 'fs';
import * as path from 'path';
import type * as vscode from 'vscode';
import { isPathInsideRoot, pathKey, physicalPath } from '../../infra/fs/PathKey';
import { realPathOfExistingPrefix } from '../../infra/fs/WorkspaceWritePath';
import type { ProjectContext, ProjectId } from './ProjectContext';

export type ProjectContextFactory = (folder: vscode.WorkspaceFolder, id: ProjectId) => ProjectContext;

interface PhysicalRootInfo {
  readonly path: string;
  readonly key: string;
  readonly keyLength: number;
}

interface ProjectScope {
  readonly context: ProjectContext;
  readonly root: string;
  readonly physical: PhysicalRootInfo;
}

interface PhysicalLocation {
  readonly base: string;
  readonly path: string;
}

/**
 * Реестр папок-проектов окна. Хранит только активные экземпляры: удалённая папка
 * исключается из списка и маршрутизации сразу, а её ресурсы освобождаются в фоне
 * (повторное добавление той же папки ждёт завершения старого экземпляра).
 */
export class WorkspaceProjects {
  private contexts: ProjectContext[] = [];
  private readonly closingByKey = new Map<string, Promise<void>>();
  private readonly physicalRoots = new Map<string, PhysicalRootInfo>();
  private updateChain: Promise<void> = Promise.resolve();
  private nextId = 0;

  constructor(private readonly createContext: ProjectContextFactory) {}

  list(): readonly ProjectContext[] {
    return [...this.contexts];
  }

  get(id: ProjectId): ProjectContext | undefined {
    return this.contexts.find((context) => context.id === id);
  }

  /**
   * Владелец ресурса — самый глубокий открытый корень. Сравнение идёт по
   * физическим путям, чтобы алиас/junction открытой папки и вложенный
   * симлинк внутри проекта совпадали с фактическим местом ресурса. Ресурсы
   * вне `file:`-папок и вне зарегистрированных проектов ничьи.
   */
  ownerOf(resource: vscode.Uri): ProjectContext | undefined {
    if (resource.scheme !== 'file') {
      return undefined;
    }
    const scopes = this.contexts
      .filter((context) => !context.closing)
      .map((context) => {
        const root = context.folder.uri.fsPath;
        return { context, root, physical: this.physicalRootOf(root) };
      });
    const physicalResource = resolvePhysicalResource(resource.fsPath, scopes);
    if (!physicalResource) {
      return undefined;
    }
    let owner: ProjectContext | undefined;
    let ownerKeyLength = -1;
    for (const scope of scopes) {
      if (!isPathInsideRoot(scope.physical.path, physicalResource)) {
        continue;
      }
      if (scope.physical.keyLength > ownerKeyLength) {
        owner = scope.context;
        ownerKeyLength = scope.physical.keyLength;
      }
    }
    return owner;
  }

  /** Применяет новый состав папок: удаляет лишние, сохраняет прежние и создаёт новые. */
  updateFolders(folders: readonly vscode.WorkspaceFolder[]): Promise<void> {
    const run = this.updateChain.then(() => this.applyFolders(folders));
    // Ошибка одной смены состава не должна навсегда блокировать очередь обновлений.
    this.updateChain = run.then(() => undefined, () => undefined);
    return run;
  }

  close(): Promise<void> {
    const run = this.updateChain.then(() => this.closeNow());
    this.updateChain = run.then(() => undefined, () => undefined);
    return run;
  }

  private async closeNow(): Promise<void> {
    const active = this.contexts;
    this.contexts = [];
    const closes = active.map((context) => this.startClose(context));
    await Promise.allSettled([...closes, ...this.closingByKey.values()]);
  }

  private async applyFolders(folders: readonly vscode.WorkspaceFolder[]): Promise<void> {
    const fileFolders = folders.filter((folder) => folder.uri.scheme === 'file');
    const desiredKeys = new Set(fileFolders.map((folder) => pathKey(folder.uri.fsPath)));
    const removed = this.contexts.filter((context) => !desiredKeys.has(pathKey(context.folder.uri.fsPath)));
    const kept = this.contexts.filter((context) => desiredKeys.has(pathKey(context.folder.uri.fsPath)));
    this.contexts = kept;
    const closes = removed.map((context) => this.startClose(context));

    // Алиас мог быть перенаправлен, пока контекст открыт: физический ключ
    // действующего контекста пересчитывается при каждой смене состава папок.
    for (const context of kept) {
      this.physicalRoots.delete(pathKey(context.folder.uri.fsPath));
    }
    const byKey = new Map(kept.map((context) => [pathKey(context.folder.uri.fsPath), context]));
    const usedPhysicalKeys = new Set(kept.map((context) => this.physicalKeyOf(context.folder.uri.fsPath)));
    const created: ProjectContext[] = [];

    try {
      for (const folder of fileFolders) {
        const key = pathKey(folder.uri.fsPath);
        if (byKey.has(key)) {
          continue;
        }
        const physicalKey = this.resolvePhysicalRoot(folder.uri.fsPath).key;
        const previousClose = this.closingByKey.get(physicalKey);
        if (previousClose) {
          await previousClose;
        }
        if (usedPhysicalKeys.has(physicalKey)) {
          // Алиас уже открытой папки не получает второй экземпляр контекста.
          continue;
        }
        const context = this.createContext(folder, `project-${String(++this.nextId)}`);
        created.push(context);
        usedPhysicalKeys.add(physicalKey);
        byKey.set(key, context);
        // Созданный контекст сразу виден выбору и владельцу ресурсов, даже если
        // следующий алиас ждёт завершения закрытия прежнего экземпляра.
        this.contexts = [...this.contexts, context];
      }
    } catch (error) {
      const failedCloses = created.map((context) => this.startClose(context));
      this.contexts = this.contexts.filter((context) => !created.includes(context));
      await Promise.allSettled(failedCloses);
      throw error;
    }

    const ordered: ProjectContext[] = [];
    const addedKeys = new Set<string>();
    for (const folder of fileFolders) {
      const key = pathKey(folder.uri.fsPath);
      const context = byKey.get(key);
      if (context && !addedKeys.has(key)) {
        addedKeys.add(key);
        ordered.push(context);
      }
    }
    this.contexts = ordered;
    await Promise.allSettled(closes);
  }

  private startClose(context: ProjectContext): Promise<void> {
    const cacheKey = pathKey(context.folder.uri.fsPath);
    // Ключ закрытия — актуальный физический путь: алиас мог быть перенаправлен.
    // Запись кеша удаляется вместе с контекстом, чтобы повторное открытие
    // разрешало путь заново.
    const key = this.resolvePhysicalRoot(context.folder.uri.fsPath).key;
    this.physicalRoots.delete(cacheKey);
    const closing = context.close().catch(() => undefined);
    const tracked = closing.finally(() => {
      this.closingByKey.delete(key);
    });
    this.closingByKey.set(key, tracked);
    return tracked;
  }

  private physicalRootOf(rootPath: string): PhysicalRootInfo {
    const cacheKey = pathKey(rootPath);
    const cached = this.physicalRoots.get(cacheKey);
    if (cached) {
      return cached;
    }
    const info = this.resolvePhysicalRoot(rootPath);
    this.physicalRoots.set(cacheKey, info);
    return info;
  }

  private resolvePhysicalRoot(rootPath: string): PhysicalRootInfo {
    const resolved = physicalPath(rootPath);
    const key = pathKey(resolved);
    return { path: resolved, key, keyLength: key.length };
  }

  private physicalKeyOf(rootPath: string): string {
    return this.physicalRootOf(rootPath).key;
  }
}

/**
 * Физический путь ресурса для выбора владельца. Обычный путь внутри
 * известного физического корня проверяется через lstat без realpath: так
 * сохраняется быстрый путь, но вложенный симлинк/junction всё равно
 * обнаруживается и разрешается. Несуществующий хвост новых файлов и путь
 * вне корней разрешаются по ближайшему существующему предку — как в
 * проверке записи `WorkspaceWritePath`.
 */
function resolvePhysicalResource(
  resourcePath: string,
  scopes: readonly ProjectScope[]
): string | undefined {
  const absolute = path.resolve(resourcePath);
  try {
    const mapped = mapResourceToPhysical(absolute, scopes);
    if (!mapped) {
      return realPathOfExistingPrefix(absolute);
    }
    return hasSymlinkOnPath(mapped.base, mapped.path)
      ? realPathOfExistingPrefix(absolute)
      : mapped.path;
  } catch {
    // Битый симлинк или гонка удаления: путь не должен назначаться проекту.
    return undefined;
  }
}

function mapResourceToPhysical(
  absolute: string,
  scopes: readonly ProjectScope[]
): PhysicalLocation | undefined {
  for (const scope of scopes) {
    if (isPathInsideRoot(scope.physical.path, absolute)) {
      return { base: scope.physical.path, path: absolute };
    }
  }
  for (const scope of scopes) {
    if (isPathInsideRoot(scope.root, absolute)) {
      return {
        base: scope.physical.path,
        path: path.join(scope.physical.path, path.relative(scope.root, absolute)),
      };
    }
  }
  return undefined;
}

function hasSymlinkOnPath(base: string, target: string): boolean {
  const relative = path.relative(base, target);
  if (relative === '') {
    return false;
  }
  let current = base;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    const stats = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stats) {
      return false;
    }
    if (stats.isSymbolicLink()) {
      return true;
    }
  }
  return false;
}
