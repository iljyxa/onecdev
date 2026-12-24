import * as fs from 'fs';
import * as path from 'path';
import type { McpDecision } from '../../domain/McpDecisions';
import { computeFileHash } from '../cache/HashCache';
import { writeFileAtomic } from '../fs/AtomicFileWriter';
import { removePathWithRetries } from '../fs/PathRemoval';
import { mkdirInsideServiceDir } from '../fs/WorkspaceTempDir';
import type { RepositoryConflictInfo } from './RepositoryConflictContract';
import { getRepositoryPendingRoot } from './RepositoryTempCleanup';

export { PENDING_DECISION_TTL_MS } from './RepositoryTempCleanup';

export interface PendingRepositoryDecision {
  readonly id: string;
  readonly operation: 'lock' | 'update' | 'unlock';
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly targetScopeKey: string;
  readonly path: string;
  readonly objectLabel: string;
  readonly recursive: boolean;
  readonly conflicts: readonly RepositoryConflictInfo[];
  readonly payload: PendingDecisionPayload;
  /** Корень конфигурации на момент создания решения (опционально для манифестов #314). */
  readonly configRoot?: string;
  /** Аргументы повторной операции без `conflictDecisionId` для `state-changed`. */
  readonly retryArguments?: Readonly<Record<string, unknown>>;
}

export type PendingDecisionPayload =
  | {
    readonly kind: 'merge';
    readonly backupDir: string;
    readonly changedFiles: readonly string[];
    readonly snapshotsSubject?: string;
  }
  | {
    readonly kind: 'rollback';
    readonly snapshotSubjects: readonly string[];
    readonly changedFiles: readonly string[];
  };

/** Общий контракт результата продолжения — используется и MCP, и будущим #314. */
export interface RepositoryResolutionResult {
  readonly outcome: 'done' | 'failed' | 'busy' | 'state-changed';
  readonly changedFiles: readonly string[];
  readonly conflicts: readonly RepositoryConflictInfo[];
  readonly backups: readonly string[];
  readonly warnings: readonly string[];
  readonly messages: readonly string[];
  readonly replay?: boolean;
  readonly decision?: McpDecision;
}

const MANIFEST_FILE = 'manifest.json';
const RESULT_FILE = 'result.json';
const APPLICATION_FILE = 'application.json';
const PENDING_DECISION_ID = /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,127}$/u;

/** Идентификатор — только безопасный сегмент имени каталога, без путей и `..`. */
export function isValidPendingDecisionId(id: string): boolean {
  return PENDING_DECISION_ID.test(id);
}

function decisionDir(workspaceRoot: string, id: string): string {
  if (!isValidPendingDecisionId(id)) {
    throw new Error(`Недопустимый идентификатор отложенного решения конфликтов «${id}».`);
  }
  return path.join(getRepositoryPendingRoot(workspaceRoot), id);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJsonObject(filePath: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function writeJson(workspaceRoot: string, id: string, fileName: string, value: unknown): void {
  const dir = decisionDir(workspaceRoot, id);
  mkdirInsideServiceDir(workspaceRoot, dir);
  writeFileAtomic(path.join(dir, fileName), `${JSON.stringify(value, null, 2)}\n`);
}

export function writePendingRepositoryDecision(workspaceRoot: string, decision: PendingRepositoryDecision): void {
  writeJson(workspaceRoot, decision.id, MANIFEST_FILE, decision);
}

export function readPendingRepositoryDecision(
  workspaceRoot: string,
  id: string,
  now: Date = new Date()
): PendingRepositoryDecision | undefined {
  const manifest = readJsonObject(path.join(decisionDir(workspaceRoot, id), MANIFEST_FILE));
  if (manifest?.id !== id || typeof manifest.expiresAt !== 'string') {
    return undefined;
  }
  if (Date.parse(manifest.expiresAt) <= now.getTime()) {
    return undefined;
  }
  return manifest as unknown as PendingRepositoryDecision;
}

/** Корень конфигурации восстанавливается из абсолютного пути локального конфликтного файла. */
function configRootFromConflict(conflict: RepositoryConflictInfo): string | undefined {
  if (!conflict.localPath) {
    return undefined;
  }
  const abs = path.resolve(conflict.localPath);
  const suffix = `${path.sep}${path.normalize(conflict.path)}`;
  return abs.slice(0, abs.length - suffix.length);
}

export function verifyPendingRepositoryDecision(
  workspaceRoot: string,
  decision: PendingRepositoryDecision,
  fallbackConfigRoot?: string
): { readonly ok: true } | { readonly ok: false; readonly changed: readonly string[]; readonly conflicts: readonly RepositoryConflictInfo[] } {
  const knownRoot = decision.configRoot
    ?? decision.conflicts
      .map(configRootFromConflict)
      .find((root): root is string => root !== undefined)
    ?? fallbackConfigRoot;
  const changed: string[] = [];
  const conflicts: RepositoryConflictInfo[] = [];
  for (const conflict of decision.conflicts) {
    const localPath = conflict.localPath ?? (knownRoot === undefined ? null : path.join(knownRoot, conflict.path));
    const currentHash = localPath !== null && fs.existsSync(localPath) ? computeFileHash(localPath) : null;
    if (currentHash !== conflict.localHash) {
      changed.push(conflict.path);
      conflicts.push({
        ...conflict,
        localPath: currentHash === null ? null : localPath,
        localHash: currentHash,
      });
    }
  }
  return changed.length === 0 ? { ok: true } : { ok: false, changed, conflicts };
}

export function recordPendingDecisionResult(workspaceRoot: string, id: string, result: RepositoryResolutionResult): void {
  writeJson(workspaceRoot, id, RESULT_FILE, result);
}

export function readPendingDecisionResult(
  workspaceRoot: string,
  id: string
): RepositoryResolutionResult | undefined {
  const parsed = readJsonObject(path.join(decisionDir(workspaceRoot, id), RESULT_FILE));
  return parsed && typeof parsed.outcome === 'string' ? parsed as unknown as RepositoryResolutionResult : undefined;
}

export function recordPendingDecisionApplication(
  workspaceRoot: string,
  id: string,
  resolution: string,
  result: RepositoryResolutionResult
): void {
  recordPendingDecisionResult(workspaceRoot, id, result);
  writeJson(workspaceRoot, id, APPLICATION_FILE, { resolution });
}

export function readPendingDecisionApplication(
  workspaceRoot: string,
  id: string
): { readonly resolution: string; readonly result: RepositoryResolutionResult } | undefined {
  const parsed = readJsonObject(path.join(decisionDir(workspaceRoot, id), APPLICATION_FILE));
  if (!parsed || typeof parsed.resolution !== 'string') {
    return undefined;
  }
  const result = readPendingDecisionResult(workspaceRoot, id);
  return result === undefined ? undefined : { resolution: parsed.resolution, result };
}

export function discardPendingRepositoryDecision(workspaceRoot: string, id: string): void {
  removePathWithRetries(decisionDir(workspaceRoot, id));
}
