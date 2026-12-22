import { collectConfigFilesForLoad } from '../agent/ConfigLoadFileCollector';
import { collectCurrentHashes, type HashDiffResult } from '../cache/HashCache';
import { resolveLockUnitByRelativePath } from './RepositoryObjectScope';
import type { RepositoryTarget } from './RepositoryService';

export const SELECTIVE_LOAD_SKIPPED = 'No selected changes found';

export interface SelectiveLoadObject {
  readonly name: string;
  readonly changed: string[];
  readonly deleted: string[];
}

export function groupSelectiveLoadChanges(
  target: RepositoryTarget,
  changed: Iterable<string>,
  deleted: Iterable<string>,
): SelectiveLoadObject[] {
  const objects = new Map<string, SelectiveLoadObject>();
  for (const [kind, files] of [['changed', changed], ['deleted', deleted]] as const) {
    for (const file of files) {
      const name = resolveLockUnitByRelativePath(file, target);
      if (!name) { continue; }
      let object = objects.get(name);
      if (!object) {
        object = { name, changed: [], deleted: [] };
        objects.set(name, object);
      }
      object[kind].push(file);
    }
  }
  return [...objects.values()];
}

export function selectLoadChanges(target: RepositoryTarget, diff: HashDiffResult, names: readonly string[]): string[] {
  const selected = groupSelectiveLoadChanges(target, [...diff.added, ...diff.modified], diff.deleted)
    .filter(object => names.includes(object.name));
  const removed = selected.filter(object => object.deleted.length > 0);
  if (removed.length > 0) {
    throw new Error(`Частичная загрузка с удалением файлов не поддерживается: ${removed.map(object => object.name).join(', ')}`);
  }
  return selected.flatMap(object => object.changed);
}

/** Служебные XML, добавленные сборщиком списка загрузки, могут содержать
 * собственные незагруженные изменения. Включать их без выбора нельзя. */
export function collectSelectiveLoadFiles(configDir: string, changedFiles: string[], diff: HashDiffResult): string[] {
  const files = collectConfigFilesForLoad(configDir, changedFiles, false);
  const missing = changedFiles.filter(file => !files.includes(file));
  if (missing.length > 0) {
    throw new Error(`Изменённые файлы исчезли перед загрузкой: ${missing.join(', ')}`);
  }
  const unselected = new Set([...diff.added, ...diff.modified].filter(file => !changedFiles.includes(file)));
  const dependencies = files.filter(file => unselected.has(file));
  if (dependencies.length > 0) {
    throw new Error(`Для загрузки необходимо также выбрать объекты с изменёнными файлами: ${dependencies.join(', ')}`);
  }
  return files;
}

/** Проверяет уже подготовленную копию, поскольку исходники могут меняться
 * между расчётом разности и копированием. В кэш идут хеши переданных платформе байтов. */
export function hashSelectiveLoadFiles(
  stagingDir: string,
  selectedFiles: string[],
  filesForLoad: string[],
  baseline: Readonly<Record<string, string>>,
): Record<string, string> {
  const stagedHashes = collectCurrentHashes(stagingDir, filesForLoad);
  for (const file of filesForLoad) {
    if (!stagedHashes[file]) {
      throw new Error(`Файл исчез при подготовке частичной загрузки: ${file}`);
    }
    if (!selectedFiles.includes(file) && stagedHashes[file] !== baseline[file]) {
      throw new Error(`После выбора объектов изменился необходимый для загрузки файл: ${file}`);
    }
  }
  return Object.fromEntries(selectedFiles
    .filter(file => stagedHashes[file] !== baseline[file])
    .map(file => [file, stagedHashes[file]]));
}
