import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { computeFileHash } from '../cache/HashCache';
import { writeFileAtomic } from '../fs/AtomicFileWriter';
import { removePathWithRetries } from '../fs/PathRemoval';
import { isStale, mkdirInsideServiceDir } from '../fs/WorkspaceTempDir';
import { buildRepositoryScopeKey } from './RepositoryLockState';
import type { MergeChoice } from './RepositoryMergeApplier';
import {
  classifyMergeConflict,
  isTextMergeFile,
  type FullUpdateConflictKind,
  type MergePlan,
  type MergePlanEntry,
} from './RepositoryMergePlanner';
import { CONFIG_DUMP_INFO_FILE, toPosixRel } from './RepositoryObjectScope';
import type { FullUpdatePlanResult } from './RepositoryFullUpdatePlan';
import type { RepositoryTarget } from './RepositoryService';
import { getRepositoryPendingDir, readDirOrEmpty } from './RepositoryTempCleanup';

/**
 * Pending-сессия MCP полного обновления: копии конфликтных версий выгрузки и
 * отпечатки состояния до решения агента. Живёт вне аренды как файлы `.onecdev/repository/pending`.
 */

export const FULL_UPDATE_PENDING_SCHEMA_VERSION = 1;
export const FULL_UPDATE_PENDING_TTL_MS = 24 * 60 * 60 * 1000;
export const FULL_UPDATE_CONFLICT_OPTIONS: readonly MergeChoice[] = ['compare', 'replace', 'keep-local'];

const ALL_SCOPE = { kind: 'all' } as const;
const SAFE_PENDING_ID = /^[A-Za-z0-9-]+$/;
const ROOT_PATH_BY_KIND: Record<'cf' | 'cfe', string> = {
  cf: 'Конфигурация',
  cfe: 'Расширение',
};

export interface PendingConflictRecord {
  rel: string;
  dumpRel?: string;
  kind: FullUpdateConflictKind;
  localHash: string | null;
  repositoryHash: string | null;
  baseHash: string | null;
  dirty: boolean;
  hasBaseline: boolean;
  binary: boolean;
}

export interface FullUpdatePendingRecord {
  schemaVersion: 1;
  id: string;
  createdAt: string;
  target: RepositoryTarget;
  scopeKey: string;
  entries: PendingConflictRecord[];
  /** Хеши файлов состояния (конфликты + Configuration.xml + ConfigDumpInfo.xml) на момент возврата conflict. */
  guardHashes: Record<string, string | null>;
}

export interface FullUpdatePendingView {
  id: string;
  createdAt: string;
  conflictCount: number;
  options: readonly MergeChoice[];
  nextCall: {
    tool: 'onecdev_repository_update';
    arguments: {
      path: string;
      configuration?: string;
      full: true;
      pendingId: string;
      resolution: MergeChoice;
    };
  };
}

function isSafePendingId(id: string): boolean {
  return SAFE_PENDING_ID.test(id);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSupportedSchemaVersion(version: number): boolean {
  return version === FULL_UPDATE_PENDING_SCHEMA_VERSION;
}

function fileHashOrNull(filePath: string): string | null {
  return fs.existsSync(filePath) ? computeFileHash(filePath) : null;
}

function pendingScopeDir(workspaceRoot: string, target: RepositoryTarget): string {
  return path.join(getRepositoryPendingDir(workspaceRoot), buildRepositoryScopeKey(target));
}

function pendingRepositoryDir(workspaceRoot: string, scopeKey: string, id: string): string {
  return path.join(getRepositoryPendingDir(workspaceRoot), scopeKey, id, 'repository');
}

/** Новый запуск полного обновления той же цели инвалидирует прежнюю pending-сессию. */
export function invalidateFullUpdatePendingForTarget(workspaceRoot: string, target: RepositoryTarget): void {
  try {
    removePathWithRetries(pendingScopeDir(workspaceRoot, target));
  /* c8 ignore start -- сбой удаления старой pending-сессии не должен срывать новый запуск; детерминированно не воспроизводится */
  } catch {
    // Старая сессия останется до prune — операция важнее её очистки.
  }
  /* c8 ignore stop */
}

export function saveFullUpdatePending(
  workspaceRoot: string,
  target: RepositoryTarget,
  plan: FullUpdatePlanResult,
  conflictEntries: readonly MergePlanEntry[],
  dumpDir: string,
  dirtyRelativePaths: readonly string[],
  now: () => Date
): FullUpdatePendingRecord {
  const createdAt = now();
  const scopeKey = buildRepositoryScopeKey(target);
  const scopeDir = pendingScopeDir(workspaceRoot, target);
  invalidateFullUpdatePendingForTarget(workspaceRoot, target);
  const id = `${createdAt.toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(4).toString('hex')}`;
  const sessionDir = path.join(scopeDir, id);
  const repositoryDir = path.join(sessionDir, 'repository');
  mkdirInsideServiceDir(workspaceRoot, sessionDir);

  const dirty = new Set(dirtyRelativePaths.map(toPosixRel));
  const guardHashes: Record<string, string | null> = {};
  for (const entry of conflictEntries) {
    guardHashes[entry.rel] = entry.localHash;
    if (entry.repositoryHash !== null) {
      const dumpRel = plan.dumpRelByProjectRel[entry.rel];
      const destinationPath = path.join(repositoryDir, entry.rel);
      mkdirInsideServiceDir(workspaceRoot, path.dirname(destinationPath));
      fs.copyFileSync(path.join(dumpDir, dumpRel), destinationPath);
    }
  }
  guardHashes['Configuration.xml'] = fileHashOrNull(path.join(target.configRoot, 'Configuration.xml'));
  guardHashes[CONFIG_DUMP_INFO_FILE] = fileHashOrNull(path.join(target.configRoot, CONFIG_DUMP_INFO_FILE));

  const record: FullUpdatePendingRecord = {
    schemaVersion: FULL_UPDATE_PENDING_SCHEMA_VERSION,
    id,
    createdAt: createdAt.toISOString(),
    target,
    scopeKey,
    entries: conflictEntries.map((entry) => toPendingConflictRecord(entry, dirty)),
    guardHashes,
  };
  writeFileAtomic(path.join(sessionDir, 'pending.json'), JSON.stringify(record, null, 2));
  return record;
}

function toPendingConflictRecord(entry: MergePlanEntry, dirty: ReadonlySet<string>): PendingConflictRecord {
  const record: PendingConflictRecord = {
    rel: entry.rel,
    kind: classifyMergeConflict(entry),
    localHash: entry.localHash,
    repositoryHash: entry.repositoryHash,
    baseHash: entry.baseHash,
    dirty: dirty.has(entry.rel),
    hasBaseline: entry.baseHash !== null,
    binary: !isTextMergeFile(entry.rel),
  };
  if (entry.dumpRel !== undefined) {
    record.dumpRel = entry.dumpRel;
  }
  return record;
}

export function loadFullUpdatePending(
  workspaceRoot: string,
  target: RepositoryTarget,
  id: string
): FullUpdatePendingRecord | undefined {
  if (!isSafePendingId(id)) {
    return undefined;
  }
  const scopeKey = buildRepositoryScopeKey(target);
  const jsonPath = path.join(getRepositoryPendingDir(workspaceRoot), scopeKey, id, 'pending.json');
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
    if (!isPlainObject(parsed)) {
      return undefined;
    }
    if (parsed.schemaVersion !== FULL_UPDATE_PENDING_SCHEMA_VERSION) {
      return undefined;
    }
    if (typeof parsed.id !== 'string' || typeof parsed.createdAt !== 'string' || typeof parsed.scopeKey !== 'string') {
      return undefined;
    }
    if (!isPlainObject(parsed.target) || !Array.isArray(parsed.entries) || !isPlainObject(parsed.guardHashes)) {
      return undefined;
    }
    if (parsed.id !== id || parsed.scopeKey !== scopeKey) {
      return undefined;
    }
    if (buildRepositoryScopeKey(parsed.target as unknown as RepositoryTarget) !== scopeKey) {
      return undefined;
    }
    return parsed as unknown as FullUpdatePendingRecord;
  } catch {
    return undefined;
  }
}

export function buildPendingRepositoryDir(
  workspaceRoot: string,
  target: RepositoryTarget,
  id: string
): string {
  return pendingRepositoryDir(workspaceRoot, buildRepositoryScopeKey(target), id);
}

export function loadPendingConflictPlan(
  workspaceRoot: string,
  record: FullUpdatePendingRecord
): { plan: MergePlan; dumpDir: string } {
  const entries: MergePlanEntry[] = record.entries.map((entry) => ({
    rel: entry.rel,
    repositoryHash: entry.repositoryHash,
    localHash: entry.localHash,
    baseHash: entry.baseHash,
    scope: ALL_SCOPE,
    action: entry.repositoryHash !== null ? 'conflict-write' : 'conflict-delete',
  }));
  return {
    plan: {
      entries,
      conflicts: entries,
      silent: [],
      skipped: [],
      hasConflicts: entries.length > 0,
    },
    dumpDir: pendingRepositoryDir(workspaceRoot, record.scopeKey, record.id),
  };
}

export function verifyFullUpdatePendingFreshness(
  workspaceRoot: string,
  record: FullUpdatePendingRecord,
  dirtyAbsolutePaths: readonly string[],
  now: () => Date
): { fresh: true } | { fresh: false; reasons: string[]; dirtyConflicts: string[] } {
  const reasons: string[] = [];
  const nowMs = now().getTime();
  if (!isSupportedSchemaVersion(record.schemaVersion)) {
    reasons.push('Некорректный формат pending-сессии');
  }
  if (record.scopeKey !== buildRepositoryScopeKey(record.target)) {
    reasons.push('Pending-сессия относится к другой цели хранилища');
  }
  const createdMs = Date.parse(record.createdAt);
  if (Number.isNaN(createdMs) || isStale(createdMs, nowMs, FULL_UPDATE_PENDING_TTL_MS)) {
    reasons.push('Срок ожидания pending-сессии истёк');
  }

  for (const [rel, expected] of Object.entries(record.guardHashes)) {
    const actual = fileHashOrNull(path.join(record.target.configRoot, rel));
    if (actual !== expected) {
      reasons.push(`Файл «${rel}» изменился после создания pending-сессии`);
    }
  }

  const repositoryDir = pendingRepositoryDir(workspaceRoot, record.scopeKey, record.id);
  for (const entry of record.entries) {
    if (entry.repositoryHash === null) {
      continue;
    }
    const copyPath = path.join(repositoryDir, entry.rel);
    if (!fs.existsSync(copyPath) || computeFileHash(copyPath) !== entry.repositoryHash) {
      reasons.push(`Копия версии выгрузки для «${entry.rel}» отсутствует или повреждена`);
    }
  }

  const dirtySet = new Set(dirtyAbsolutePaths.map((filePath) => path.resolve(filePath)));
  const dirtyConflicts = record.entries
    .filter((entry) => dirtySet.has(path.resolve(record.target.configRoot, entry.rel)))
    .map((entry) => entry.rel);
  if (reasons.length > 0 || dirtyConflicts.length > 0) {
    return { fresh: false, reasons, dirtyConflicts };
  }
  return { fresh: true };
}

export function discardFullUpdatePending(
  workspaceRoot: string,
  target: RepositoryTarget,
  id: string
): void {
  if (!isSafePendingId(id)) {
    return;
  }
  const sessionDir = path.join(pendingScopeDir(workspaceRoot, target), id);
  try {
    removePathWithRetries(sessionDir);
  /* c8 ignore start -- сбой удаления не должен срывать завершённую операцию; детерминированно не воспроизводится */
  } catch {
    // Сессия останется до prune.
  }
  /* c8 ignore stop */
}

export function pruneFullUpdatePending(
  workspaceRoot: string,
  now: Date,
  maxAgeMs = FULL_UPDATE_PENDING_TTL_MS
): string[] {
  const root = getRepositoryPendingDir(workspaceRoot);
  const nowMs = now.getTime();
  const removed: string[] = [];
  for (const scopeEntry of readDirOrEmpty(root)) {
    if (!scopeEntry.isDirectory()) {
      continue;
    }
    const scopeDir = path.join(root, scopeEntry.name);
    for (const sessionEntry of readDirOrEmpty(scopeDir)) {
      if (!sessionEntry.isDirectory()) {
        continue;
      }
      const sessionDir = path.join(scopeDir, sessionEntry.name);
      try {
        const createdMs = readPendingCreatedAt(path.join(sessionDir, 'pending.json'));
        if (isStale(createdMs, nowMs, maxAgeMs)) {
          removePathWithRetries(sessionDir);
          removed.push(sessionDir);
        }
      } catch {
        // Сбой чтения или удаления одной сессии не должен мешать очистке остальных.
      }
    }
    if (fs.readdirSync(scopeDir).length === 0) {
      fs.rmdirSync(scopeDir);
    }
  }
  return removed;
}

function readPendingCreatedAt(filePath: string): number | undefined {
  const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  if (!isPlainObject(parsed)) {
    return undefined;
  }
  return typeof parsed.createdAt === 'string' ? Date.parse(parsed.createdAt) : undefined;
}

export function createFullUpdatePendingView(record: FullUpdatePendingRecord): FullUpdatePendingView {
  return {
    id: record.id,
    createdAt: record.createdAt,
    conflictCount: record.entries.length,
    options: FULL_UPDATE_CONFLICT_OPTIONS,
    nextCall: {
      tool: 'onecdev_repository_update',
      arguments: {
        path: ROOT_PATH_BY_KIND[record.target.configKind],
        full: true,
        pendingId: record.id,
        resolution: 'replace',
      },
    },
  };
}
