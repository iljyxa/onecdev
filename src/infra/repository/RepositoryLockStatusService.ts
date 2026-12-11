import * as fs from 'fs';
import * as path from 'path';
import { parseConfigDumpInfoUnitIds } from '../xml/ConfigDumpInfoReader';
import { FileRepositoryLockStatusSource } from './FileRepositoryLockStatusSource';
import { NetworkRepositoryLockStatusSource } from './NetworkRepositoryLockStatusSource';
import type { ConfigurationOperationGuard } from '../process/ConfigurationOperationGuard';
import { buildRepositoryScopeKey, toLocalTimestamp, type RepositoryServerLockApplyResult, type RepositoryLockHolder, type RepositoryLockState } from './RepositoryLockState';
import {
  classifyRepositoryLocation,
  RepositoryLockStatusError,
  type RepositoryLockStatusErrorCode,
  type RepositoryLockStatusSource,
  type RepositoryServerLockRecord,
} from './RepositoryLockStatusSource';
import { dumpInfoOwnerToRepositoryFullName } from './RepositoryObjectNames';
import type { RepositoryBinding, RepositoryTarget } from './RepositoryService';

export interface RepositoryLockStatusServiceDeps {
  readonly workspaceRoot: string;
  readonly lockState: RepositoryLockState;
  readonly operationGuard?: Pick<ConfigurationOperationGuard, 'heldBy' | 'generation'>;
  isConnected(target: RepositoryTarget): boolean;
  /** Привязка с паролем из SecretStorage (пароль живёт только в памяти). */
  resolveBinding(target: RepositoryTarget): Promise<RepositoryBinding | null>;
  readPlatformVersionHint(): string | undefined;
  now(): Date;
}

/** Версия для первого вызова сервера, когда ни опрос, ни env.json её не подсказали. */
export const DEFAULT_CRS_VERSION_HINT = '8.3.27.0';

export type RepositoryLockStatusSyncResult =
  | ({ status: 'synced'; foreign: number; own: number; unmatched: number; confirmedOwnElsewhere: readonly string[] } & RepositoryServerLockApplyResult)
  | { status: 'not-connected' }
  | { status: 'busy'; operation: string }
  | { status: 'stale' }
  | { status: 'failed'; code: RepositoryLockStatusErrorCode | 'no-dump-info' | 'unknown'; reason: string };

/**
 * Опрос статусов захвата цели: привязка → вид хранилища → источник → имена единиц по
 * ConfigDumpInfo.xml цели → сверка захватов в state.json. Никогда не бросает: любой
 * сбой — `failed` с причиной, чтобы автообновление при старте не роняло активацию.
 */
export class RepositoryLockStatusService {
  private readonly inFlight = new Map<string, Promise<RepositoryLockStatusSyncResult>>();
  private readonly syncListeners = new Set<(target: RepositoryTarget) => void>();
  private disposed = false;

  constructor(
    private readonly deps: RepositoryLockStatusServiceDeps,
    private readonly sources: readonly RepositoryLockStatusSource[] = [new FileRepositoryLockStatusSource(), new NetworkRepositoryLockStatusSource()]
  ) {}

  dispose(): void {
    this.disposed = true;
    this.syncListeners.clear();
  }

  onDidSync(listener: (target: RepositoryTarget) => void): { dispose(): void } {
    this.syncListeners.add(listener);
    return { dispose: () => { this.syncListeners.delete(listener); } };
  }

  syncTarget(target: RepositoryTarget): Promise<RepositoryLockStatusSyncResult> {
    const operation = this.deps.operationGuard?.heldBy;
    if (operation !== undefined) {
      return Promise.resolve({ status: 'busy', operation });
    }
    const key = buildRepositoryScopeKey(target);
    const current = this.inFlight.get(key);
    if (current) {
      return current;
    }
    const request = this.readTarget(target).then((result) => {
      if (result.status === 'synced') {
        this.emitSync(target);
      }
      return result;
    }).finally(() => { this.inFlight.delete(key); });
    this.inFlight.set(key, request);
    return request;
  }

  /** Отдельное чтение с сервера для операции, которая уже держит guard. */
  async syncTargetUnderGuard(target: RepositoryTarget): Promise<RepositoryLockStatusSyncResult> {
    const result = await this.readTarget(target);
    if (result.status === 'synced') {
      this.emitSync(target);
    }
    return result;
  }

  private emitSync(target: RepositoryTarget): void {
    for (const listener of [...this.syncListeners]) {
      try {
        listener(target);
      } catch {
        // Статусы уже записаны. Сбой подписчика не должен менять результат сверки.
      }
    }
  }

  private async readTarget(target: RepositoryTarget): Promise<RepositoryLockStatusSyncResult> {
    const { lockState, operationGuard } = this.deps;
    const generation = operationGuard?.generation;
    if (this.disposed) {
      return { status: 'stale' };
    }
    const revision = lockState.getRevision();
    try {
      const binding = this.deps.isConnected(target) ? await this.deps.resolveBinding(target) : null;
      if (!binding) {
        return { status: 'not-connected' };
      }
      const location = classifyRepositoryLocation(binding.repoPath, this.deps.workspaceRoot);
      const source = this.sources.find((candidate) => candidate.supports(location));
      if (!source) {
        return { status: 'failed', code: 'invalid-address', reason: `Неизвестный вид адреса хранилища: ${binding.repoPath}` };
      }
      const platformVersionHint = lockState.getServerVersion(target)
        ?? this.deps.readPlatformVersionHint()
        ?? DEFAULT_CRS_VERSION_HINT;
      const result = await source.readLocks(location, { user: binding.repoUser, password: binding.repoPassword, platformVersionHint });
      const dumpInfo = await readDumpInfo(target);
      if (dumpInfo === null) {
        return {
          status: 'failed',
          code: 'no-dump-info',
          reason: `Нет ConfigDumpInfo.xml в ${target.configRoot}: без него захваты не сопоставить с объектами выгрузки.`,
        };
      }
      const user = binding.repoUser.trim();
      const names = mapExactRepositoryUnits(parseConfigDumpInfoUnitIds(dumpInfo), target);
      const mapped = mapServerLocksToUnits(result.records, names, user);
      const free = new Set<string>();
      for (const id of result.freeObjectIds) {
        const name = names.get(id.toLowerCase());
        if (name && !Object.prototype.hasOwnProperty.call(mapped.own, name) && !Object.prototype.hasOwnProperty.call(mapped.foreign, name)) {
          free.add(name);
        }
      }
      const currentBinding = this.deps.isConnected(target) ? await this.deps.resolveBinding(target) : null;
      if (this.isObsolete(generation) || currentBinding?.repoPath !== binding.repoPath
        || currentBinding.repoUser !== binding.repoUser
        || currentBinding.repoPassword !== binding.repoPassword) {
        return { status: 'stale' };
      }
      const applied = lockState.applyServerLocks(target, {
        user,
        syncedAt: toLocalTimestamp(this.deps.now()),
        serverVersion: result.serverVersion,
        basedOnRevision: revision,
        foreign: mapped.foreign,
        own: mapped.own,
        free: [...free],
      });
      if (!applied) {
        return { status: 'stale' };
      }
      return {
        status: 'synced',
        foreign: Object.keys(mapped.foreign).length,
        own: Object.keys(mapped.own).length,
        unmatched: mapped.unmatched,
        confirmedOwnElsewhere: applied.ownElsewhere.filter((name) => Object.prototype.hasOwnProperty.call(mapped.own, name)),
        ...applied,
      };
    } catch (error) {
      return error instanceof RepositoryLockStatusError
        ? { status: 'failed', code: error.code, reason: error.message }
        : { status: 'failed', code: 'unknown', reason: String(error) };
    }
  }

  private isObsolete(generation: number | undefined): boolean {
    return this.disposed || generation !== this.deps.operationGuard?.generation;
  }
}

/**
 * Захваты сервера → единицы выгрузки по индексу UUID → fullName.
 * Объекты, которых нет в выгрузке проекта, считаются в `unmatched` и пропускаются. Имя
 * пользователя сравнивается без учёта регистра и крайних пробелов (collation CI у USERS.NAME).
 */
export function mapServerLocksToUnits(
  records: readonly RepositoryServerLockRecord[],
  unitNames: ReadonlyMap<string, string>,
  selfUser: string
): { foreign: Record<string, RepositoryLockHolder>; own: Record<string, { lockedAt?: string }>; unmatched: number } {
  const self = normalizeUser(selfUser);
  const foreign: Record<string, RepositoryLockHolder> = {};
  const own: Record<string, { lockedAt?: string }> = {};
  let unmatched = 0;
  for (const record of records) {
    const fullName = unitNames.get(record.objectId.toLowerCase());
    if (!fullName) {
      unmatched += 1;
    } else if (normalizeUser(record.user) === self) {
      own[fullName] = { lockedAt: record.lockedAt };
    } else {
      foreign[fullName] = { user: record.user, lockedAt: record.lockedAt };
    }
  }
  return { foreign, own, unmatched };
}

function mapExactRepositoryUnits(unitIds: ReadonlyMap<string, string>, target: RepositoryTarget): Map<string, string> {
  const names = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const [id, owner] of unitIds) {
    const name = dumpInfoOwnerToRepositoryFullName(owner, target, true);
    if (name) {
      names.set(id, name);
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  return new Map([...names].filter(([, name]) => counts.get(name) === 1));
}

function normalizeUser(user: string): string {
  return user.trim().toLowerCase();
}

async function readDumpInfo(target: RepositoryTarget): Promise<string | null> {
  try {
    return await fs.promises.readFile(path.join(target.configRoot, 'ConfigDumpInfo.xml'), 'utf-8');
  } catch {
    return null;
  }
}
