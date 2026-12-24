import * as fs from 'fs';
import * as path from 'path';
import type { RepositoryTarget } from '../../../infra/repository/RepositoryService';
import {
  collectScopeFiles,
  detectScopeLayout,
  mapDumpPathToProject,
  resolveLockUnitByRelativePath,
  resolveObjectScope,
  resolveUnitXmlRel,
  toPosixRel,
  type ObjectScope,
} from '../../../infra/repository/RepositoryObjectScope';
import { createTowardsExpansion, runDumpRounds } from '../../../infra/repository/RepositoryDumpRounds';
import { formatRepositoryBusyMessage } from '../repository/RepositoryCommandRunner';
import {
  loadBaseHashes,
  toDumpListName,
  type RepositoryFileSyncDeps,
  type RepositoryFileSyncServices,
} from '../repository/RepositoryFileSyncShared';

export type RepositoryFileReferenceResult =
  | { readonly status: 'ready'; readonly content: string | null }
  | { readonly status: 'error'; readonly reason: string }
  | { readonly status: 'busy' };

/** Файл в терминах единицы хранилища: путь относительно корня, единица и её область. */
export interface RepositoryFileScope {
  readonly rel: string;
  readonly fullName: string;
  readonly scope: ObjectScope;
}

export function resolveRepositoryFileScope(
  target: RepositoryTarget,
  filePath: string
): RepositoryFileScope | null {
  const rel = toPosixRel(path.relative(target.configRoot, filePath));
  const fullName = resolveLockUnitByRelativePath(rel, target);
  if (!fullName) {
    return null;
  }
  const scope = resolveObjectScope(target.configRoot, fullName, target, 'unit');
  return scope ? { rel, fullName, scope } : null;
}

/**
 * Версия файла из хранилища для diff: снимок захвата (быстрый путь, файл
 * отсутствует в снимке — добавлен локально), манифест рекурсивного корня или
 * свежая частичная выгрузка единицы во временный каталог. Рабочие файлы, индекс
 * Git и состояние хранилища не изменяются.
 */
export async function loadRepositoryFileReference(
  target: RepositoryTarget,
  filePath: string,
  services: RepositoryFileSyncServices,
  deps: Pick<RepositoryFileSyncDeps, 'dumpToTemp' | 'notifyBusy'>
): Promise<RepositoryFileReferenceResult> {
  try {
    const resolved = resolveRepositoryFileScope(target, filePath);
    if (!resolved) {
      return { status: 'error', reason: 'файл не относится к объектам хранилища' };
    }
    const { rel, fullName, scope } = resolved;
    const snapshots = services.repositoryService.snapshots;
    const rootManifest = snapshots.readRootManifestHashes(target);
    if (rootManifest && !Object.prototype.hasOwnProperty.call(rootManifest, rel)) {
      return { status: 'ready', content: null };
    }
    const snapshotContent = snapshots.readSnapshotFile(target, fullName, scope, rel);
    if (snapshotContent !== undefined) {
      return { status: 'ready', content: snapshotContent };
    }
    const baseHashes = loadBaseHashes(services, target);
    const unitXmlRel = resolveUnitXmlRel(target.configRoot, fullName);
    if (Object.keys(baseHashes).length > 0 && unitXmlRel !== null && !Object.prototype.hasOwnProperty.call(baseHashes, unitXmlRel)) {
      // Единица появилась в проекте после синхронизации — в хранилище её ещё нет.
      return { status: 'ready', content: null };
    }
    return await loadReferenceFromDump(target, rel, fullName, scope, filePath, services, deps);
  } catch (error) {
    return { status: 'error', reason: error instanceof Error ? error.message : String(error) };
  }
}

async function loadReferenceFromDump(
  target: RepositoryTarget,
  rel: string,
  fullName: string,
  scope: ObjectScope,
  filePath: string,
  services: RepositoryFileSyncServices,
  deps: Pick<RepositoryFileSyncDeps, 'dumpToTemp' | 'notifyBusy'>
): Promise<RepositoryFileReferenceResult> {
  const label = `Сравнение «${path.basename(filePath)}» с хранилищем`;
  const exclusive = await services.configurationOperationGuard.runExclusive(label, async () => {
    const rounds = await runDumpRounds({
      target,
      anchors: [fullName],
      expansion: createTowardsExpansion([]),
      services,
      dumpToTemp: deps.dumpToTemp,
      toDumpListName,
      baseHashes: {},
      optimistic: false,
    });
    if (rounds.status === 'failed') {
      return { status: 'error', reason: rounds.reason } as const;
    }
    try {
      const dumpFile = findDumpFile(rounds.found[0].dir, scope, rel, target.configRoot);
      if (!dumpFile) {
        return { status: 'ready', content: null } as const;
      }
      return { status: 'ready', content: fs.readFileSync(dumpFile, 'utf-8') } as const;
    } finally {
      rounds.dispose();
    }
  });
  if (!exclusive.acquired) {
    deps.notifyBusy(formatRepositoryBusyMessage(label, exclusive.heldBy));
    return { status: 'busy' };
  }
  return exclusive.value;
}

/** Ищет файл проекта в каталоге выгрузки с учётом раскладки XML (плоская/глубокая). */
function findDumpFile(dumpDir: string, scope: ObjectScope, rel: string, projectRoot: string): string | null {
  const projectLayout = detectScopeLayout(projectRoot, scope);
  for (const candidate of collectScopeFiles(dumpDir, scope)) {
    if (mapDumpPathToProject(candidate, scope, projectLayout) === rel) {
      return path.join(dumpDir, candidate);
    }
  }
  return null;
}
