import * as fs from 'fs';
import * as path from 'path';
import type { McpDecision } from '../../../domain/McpDecisions';
import { computeFileHash, patchHashCacheEntries } from '../../../infra/cache/HashCache';
import { describeFsError } from '../../../infra/fs/PathRemoval';
import { mkdirInsideServiceDir } from '../../../infra/fs/WorkspaceTempDir';
import type { MergeChoice } from '../../../infra/repository/RepositoryMergeApplier';
import type { RepositoryConflictInfo } from '../../../infra/repository/RepositoryConflictContract';
import { buildRepositoryScopeKey } from '../../../infra/repository/RepositoryLockState';
import { isRootLockName } from '../../../infra/repository/RepositoryObjectNames';
import {
  detectScopeLayout,
  isPathInScope,
  mapDumpPathToProject,
  removeEmptyParentDirs,
  toPosixRel,
} from '../../../infra/repository/RepositoryObjectScope';
import {
  readPendingDecisionApplication,
  readPendingRepositoryDecision,
  recordPendingDecisionApplication,
  verifyPendingRepositoryDecision,
  type PendingRepositoryDecision,
  type RepositoryResolutionResult,
} from '../../../infra/repository/RepositoryPendingDecisions';
import type { RepositoryTarget } from '../../../infra/repository/RepositoryService';
import type { CommandServices } from '../_shared';
import {
  buildOperationBackupDir,
  finishPostMutation,
  resolveMergeScope,
  runRepositoryExclusive,
  type RepositoryFileSyncDeps,
} from './RepositoryFileSyncShared';

export type { RepositoryResolutionResult } from '../../../infra/repository/RepositoryPendingDecisions';

export interface RepositoryResolutionRequest {
  readonly path: string;
  readonly configuration?: string;
  readonly conflictDecisionId: string;
  readonly conflictResolution: MergeChoice | 'rollback';
}

const ALL_SCOPE = { kind: 'all' } as const;

function rootFromConflict(conflict: RepositoryConflictInfo): string | undefined {
  if (!conflict.localPath) {
    return undefined;
  }
  const abs = path.resolve(conflict.localPath);
  const suffix = `${path.sep}${path.normalize(conflict.path)}`;
  return abs.slice(0, abs.length - suffix.length);
}

function resolvePendingTarget(services: CommandServices, pending: PendingRepositoryDecision): RepositoryTarget {
  const conflictRoots = pending.conflicts
    .map(rootFromConflict)
    .filter((root): root is string => root !== undefined);
  const storedRoot = pending.configRoot === undefined ? [] : [pending.configRoot];
  const entryRoots = services.treeProvider.getEntries().map((entry) => entry.rootPath);
  for (const root of [...conflictRoots, ...storedRoot, ...entryRoots]) {
    const target = services.repositoryService.resolveTargetByConfigRoot(root);
    if (target && buildRepositoryScopeKey(target) === pending.targetScopeKey) {
      return target;
    }
  }
  throw new Error(`Не удалось определить конфигурацию для отложенного решения «${pending.id}».`);
}

function canonicalResolution(
  pending: PendingRepositoryDecision,
  requested: RepositoryResolutionRequest['conflictResolution']
): 'compare' | 'replace' | 'keep-local' | 'rollback' {
  if (pending.operation === 'unlock') {
    if (requested === 'keep-local') {
      return 'keep-local';
    }
    if (requested === 'rollback' || requested === 'replace') {
      return 'rollback';
    }
    throw new Error(`Недопустимый выбор «${requested}» для отложенного освобождения «${pending.objectLabel}».`);
  }
  if (requested === 'compare' || requested === 'replace' || requested === 'keep-local') {
    return requested;
  }
  throw new Error(`Недопустимый выбор «${requested}» для отложенного решения «${pending.objectLabel}».`);
}

function emptyResult(outcome: RepositoryResolutionResult['outcome']): RepositoryResolutionResult {
  return { outcome, changedFiles: [], conflicts: [], backups: [], warnings: [], messages: [] };
}

function retryArguments(
  pending: PendingRepositoryDecision,
  request: RepositoryResolutionRequest
): Readonly<Record<string, unknown>> {
  const base = pending.retryArguments ?? {
    path: request.path,
    ...(request.configuration === undefined ? {} : { configuration: request.configuration }),
    ...(pending.operation === 'lock' ? { confirm: true } : {}),
  };
  return {
    ...base,
    ...(pending.recursive ? { recursive: true } : {}),
  };
}

function stateChangedResult(
  pending: PendingRepositoryDecision,
  verification: Extract<ReturnType<typeof verifyPendingRepositoryDecision>, { ok: false }>,
  request: RepositoryResolutionRequest
): RepositoryResolutionResult {
  const options = pending.operation === 'unlock' ? ['rollbackFiles', 'keep-local'] : ['compare', 'replace', 'keep-local'];
  const decision: McpDecision = {
    kind: 'state-changed',
    reason: 'local-files-changed',
    message: `Локальные файлы изменились после создания решения конфликтов (${verification.changed.join(', ')}). `
      + 'Файлы не изменены; повторите операцию, чтобы получить актуальные конфликты.',
    options,
    required: true,
    data: {
      operation: pending.operation,
      objectLabel: pending.objectLabel,
      conflicts: verification.conflicts,
    },
    continueWith: {
      tool: `onecdev_repository_${pending.operation}`,
      arguments: retryArguments(pending, request),
    },
  };
  return {
    ...emptyResult('state-changed'),
    conflicts: [...verification.conflicts],
    decision,
  };
}

function backupLocalFile(
  workspaceRoot: string,
  backupDir: string,
  localPath: string,
  rel: string,
  backups: string[]
): void {
  const backupPath = path.join(backupDir, rel);
  mkdirInsideServiceDir(workspaceRoot, path.dirname(backupPath));
  fs.copyFileSync(localPath, backupPath);
  backups.push(backupPath);
}

function applyMergeResolution(
  pending: PendingRepositoryDecision,
  resolution: 'compare' | 'replace' | 'keep-local',
  target: RepositoryTarget,
  services: CommandServices
): RepositoryResolutionResult {
  if (resolution === 'keep-local') {
    return {
      ...emptyResult('done'),
      conflicts: [...pending.conflicts],
      messages: [`«${pending.objectLabel}»: локальные файлы оставлены без изменений (${String(pending.conflicts.length)}).`],
    };
  }
  const payload = pending.payload as Extract<PendingRepositoryDecision['payload'], { kind: 'merge' }>;
  const workspaceRoot = services.workspaceFolder.uri.fsPath;
  const changedFiles: string[] = [];
  const backups: string[] = [];
  const entries: Record<string, string> = {};
  const deleted: string[] = [];
  for (const conflict of pending.conflicts) {
    const localPath = conflict.localPath ?? path.join(target.configRoot, conflict.path);
    if (conflict.kind === 'conflict-write') {
      const repositoryPath = conflict.repositoryPath;
      if (repositoryPath === null || !fs.existsSync(repositoryPath)) {
        if (changedFiles.length > 0 || deleted.length > 0) {
          patchHashCacheEntries(
            workspaceRoot,
            target.configKind,
            target.configRoot,
            target.extensionName ?? '',
            entries,
            deleted
          );
        }
        return {
          ...emptyResult('failed'),
          changedFiles: [...changedFiles],
          conflicts: [conflict],
          backups: [...backups],
          warnings: [`«${pending.objectLabel}»: не сохранена версия хранилища для ${conflict.path} — файл не изменён.`],
        };
      }
      services.suppressConfigurationReloadForFiles([localPath]);
      if (fs.existsSync(localPath)) {
        backupLocalFile(workspaceRoot, payload.backupDir, localPath, conflict.path, backups);
      }
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      fs.copyFileSync(repositoryPath, localPath);
      changedFiles.push(localPath);
      entries[conflict.path] = computeFileHash(localPath);
    } else {
      services.suppressConfigurationReloadForFiles([localPath]);
      if (fs.existsSync(localPath)) {
        backupLocalFile(workspaceRoot, payload.backupDir, localPath, conflict.path, backups);
        fs.rmSync(localPath, { force: true });
        removeEmptyParentDirs(target.configRoot, conflict.path, ALL_SCOPE);
        changedFiles.push(localPath);
      }
      deleted.push(conflict.path);
    }
  }
  patchHashCacheEntries(
    workspaceRoot,
    target.configKind,
    target.configRoot,
    target.extensionName ?? '',
    entries,
    deleted
  );
  return {
    outcome: 'done',
    changedFiles,
    conflicts: [],
    backups,
    warnings: [],
    messages: [`«${pending.objectLabel}»: конфликты заменены версией хранилища (${String(pending.conflicts.length)}).`],
    decision: undefined,
  };
}

async function applyMergeResolutionWithPostMutation(
  pending: PendingRepositoryDecision,
  resolution: 'compare' | 'replace' | 'keep-local',
  target: RepositoryTarget,
  services: CommandServices
): Promise<RepositoryResolutionResult> {
  const result = applyMergeResolution(pending, resolution, target, services);
  if (result.outcome !== 'done' || resolution === 'keep-local') {
    return result;
  }
  const structural = pending.conflicts.some((conflict) => conflict.kind === 'conflict-delete')
    || result.changedFiles.some((filePath) => toPosixRel(path.relative(target.configRoot, filePath)) === 'Configuration.xml');
  await finishPostMutation(services, {
    changedFiles: result.changedFiles,
    keptDivergentFiles: [],
    structural,
  });
  return result;
}

function discardSnapshots(
  services: CommandServices,
  pending: PendingRepositoryDecision,
  subjects: readonly string[],
  target: RepositoryTarget
): string[] {
  const snapshots = services.repositoryService.snapshots;
  try {
    if (pending.recursive && subjects.some((subject) => isRootLockName(subject))) {
      snapshots.discardAll(target);
    } else {
      for (const subject of subjects) {
        snapshots.discard(target, subject);
      }
    }
    return [];
  } catch (error) {
    return [`«${pending.objectLabel}»: не удалось удалить снимки: ${describeFsError(error)}.`];
  }
}

async function applyUnlockResolution(
  pending: PendingRepositoryDecision,
  resolution: 'rollback' | 'keep-local',
  target: RepositoryTarget,
  services: CommandServices,
  deps: RepositoryFileSyncDeps
): Promise<RepositoryResolutionResult> {
  const payload = pending.payload as Extract<PendingRepositoryDecision['payload'], { kind: 'rollback' }>;
  const subjects = payload.snapshotSubjects;
  if (resolution === 'keep-local') {
    const warnings = discardSnapshots(services, pending, subjects, target);
    return {
      outcome: 'done',
      changedFiles: [],
      conflicts: [...pending.conflicts],
      backups: [],
      warnings,
      messages: [`«${pending.objectLabel}»: локальные файлы оставлены без изменений.`],
    };
  }
  const snapshots = services.repositoryService.snapshots;
  const items: { subject: string; scope: NonNullable<ReturnType<typeof resolveMergeScope>>; etalon: Record<string, string> }[] = [];
  const missingWarnings: string[] = [];
  for (const subject of subjects) {
    const info = snapshots.readSnapshotInfo(target, subject);
    if (!info) {
      missingWarnings.push(`«${pending.objectLabel}»: снимок «${subject}» не найден — откат файлов пропущен.`);
      continue;
    }
    const depth = info.depth === 'tree' && pending.recursive ? 'tree' : 'unit';
    const scope = resolveMergeScope(target, subject, undefined, depth);
    if (!scope) {
      missingWarnings.push(`«${pending.objectLabel}»: область файлов «${subject}» не определена — откат пропущен.`);
      continue;
    }
    const layout = detectScopeLayout(target.configRoot, scope);
    const etalon: Record<string, string> = {};
    for (const [rel, hash] of Object.entries(info.hashes)) {
      const projectRel = mapDumpPathToProject(rel, scope, layout);
      if (isPathInScope(projectRel, scope)) {
        etalon[projectRel] = hash;
      }
    }
    items.push({ subject, scope, etalon });
  }
  if (missingWarnings.length > 0) {
    return { ...emptyResult('failed'), conflicts: [...pending.conflicts], warnings: missingWarnings };
  }
  const workspaceRoot = services.workspaceFolder.uri.fsPath;
  const backupDir = buildOperationBackupDir(services, deps, target, 'unlock');
  const changedFiles: string[] = [];
  const backups: string[] = [];
  const entries: Record<string, string> = {};
  const deleted: string[] = [];
  let structural = false;
  const absoluteConflicts = pending.conflicts.map((conflict) =>
    conflict.localPath ?? path.join(target.configRoot, conflict.path));
  services.suppressConfigurationReloadForFiles(absoluteConflicts);
  for (const item of items) {
    const restored = snapshots.restoreToProject(target, item.subject, item.scope, backupDir);
    changedFiles.push(...restored.restored, ...restored.deleted);
    backups.push(...restored.backups.map((backup) => backup.backupPath));
    Object.assign(entries, item.etalon);
    for (const deletedPath of restored.deleted) {
      deleted.push(toPosixRel(path.relative(target.configRoot, deletedPath)));
    }
    structural ||= restored.deleted.length > 0
      || restored.restored.some((filePath) => toPosixRel(path.relative(target.configRoot, filePath)) === 'Configuration.xml');
  }
  patchHashCacheEntries(
    workspaceRoot,
    target.configKind,
    target.configRoot,
    target.extensionName ?? '',
    entries,
    deleted
  );
  await finishPostMutation(services, { changedFiles, keptDivergentFiles: [], structural });
  const warnings = discardSnapshots(services, pending, subjects, target);
  return {
    outcome: 'done',
    changedFiles,
    conflicts: [],
    backups,
    warnings,
    messages: [`«${pending.objectLabel}»: файлы возвращены к версии хранилища (${String(changedFiles.length)}).`],
  };
}

export async function resolveRepositoryPendingDecision(
  request: RepositoryResolutionRequest,
  services: CommandServices,
  deps: RepositoryFileSyncDeps
): Promise<RepositoryResolutionResult> {
  const workspaceRoot = services.workspaceFolder.uri.fsPath;
  const pendingRoot = deps.pendingRoot ?? workspaceRoot;
  const pending = readPendingRepositoryDecision(pendingRoot, request.conflictDecisionId, deps.now());
  if (!pending) {
    throw new Error(`Отложенное решение конфликтов «${request.conflictDecisionId}» не найдено.`);
  }
  if (pending.path !== request.path) {
    throw new Error(`Отложенное решение конфликтов «${request.conflictDecisionId}» относится к другой цели.`);
  }
  const resolution = canonicalResolution(pending, request.conflictResolution);
  const application = readPendingDecisionApplication(pendingRoot, pending.id);
  if (application) {
    if (application.resolution !== resolution) {
      throw new Error(`Отложенное решение конфликтов «${pending.id}» уже применено с другим выбором.`);
    }
    return { ...application.result, replay: true };
  }
  const target = resolvePendingTarget(services, pending);
  const verification = verifyPendingRepositoryDecision(workspaceRoot, pending, target.configRoot);
  if (!verification.ok) {
    return stateChangedResult(pending, verification, request);
  }
  const label = pending.operation === 'unlock'
    ? `Освобождение «${pending.objectLabel}»: решение конфликтов`
    : `Синхронизация «${pending.objectLabel}»: решение конфликтов`;
  let leased: Awaited<ReturnType<typeof runRepositoryExclusive<RepositoryResolutionResult>>>;
  try {
    leased = await runRepositoryExclusive<RepositoryResolutionResult>(services, deps, label, async () => {
      const recheck = verifyPendingRepositoryDecision(workspaceRoot, pending, target.configRoot);
      if (!recheck.ok) {
        return stateChangedResult(pending, recheck, request);
      }
      if (pending.operation === 'unlock') {
        return applyUnlockResolution(pending, resolution as 'rollback' | 'keep-local', target, services, deps);
      }
      return applyMergeResolutionWithPostMutation(
        pending,
        resolution as 'compare' | 'replace' | 'keep-local',
        target,
        services
      );
    });
  } catch (error) {
    return { ...emptyResult('failed'), warnings: [`«${pending.objectLabel}»: не удалось применить решение: ${describeFsError(error)}`] };
  }
  if (!leased.acquired) {
    return emptyResult('busy');
  }
  const result = leased.value;
  if (result.outcome === 'done') {
    recordPendingDecisionApplication(pendingRoot, pending.id, resolution, result);
  }
  return result;
}
