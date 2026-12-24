import * as path from 'path';
import { pathKey } from '../../../infra/fs/PathKey';
import type { RepositoryService, RepositoryTarget } from '../../../infra/repository/RepositoryService';
import { resolveRepositoryFileScope } from './RepositoryFileReference';

/** Источник эталонной версии для сравнения текущего файла. */
export type FileCompareSource =
  | { readonly kind: 'repository'; readonly target: RepositoryTarget }
  | { readonly kind: 'git'; readonly gitRoot: string };

/** Файл лежит внутри корня (не равен ему и не выходит через `..`). */
export function isFileInsideRoot(filePath: string, rootPath: string): boolean {
  const normalizedRoot = pathKey(rootPath);
  const rootPrefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : `${normalizedRoot}${path.sep}`;
  return pathKey(filePath).startsWith(rootPrefix);
}

/** Заголовок diff: по нему видно, с каким источником сравнивается текущий файл. */
export function formatFileCompareTitle(fileName: string, sourceLabel: string): string {
  return `${fileName} (${sourceLabel} ↔ текущий файл)`;
}

/**
 * Источник для файла: подключённое хранилище имеет приоритет даже при наличии
 * Git; без подключения используется Git-репозиторий, содержащий файл.
 */
export function resolveFileCompareSource(
  filePath: string,
  repositoryService: Pick<RepositoryService, 'resolveTargetByXmlPath' | 'isConnected'>,
  gitRoot: string | null
): FileCompareSource | null {
  const target = repositoryService.resolveTargetByXmlPath(filePath);
  if (target && repositoryService.isConnected(target) && resolveRepositoryFileScope(target, filePath)) {
    return { kind: 'repository', target };
  }
  if (gitRoot !== null && isFileInsideRoot(filePath, gitRoot)) {
    return { kind: 'git', gitRoot };
  }
  return null;
}
