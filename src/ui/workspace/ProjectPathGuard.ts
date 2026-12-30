import * as path from 'path';
import { isPathInsideRoot, pathKey, physicalPath } from '../../infra/fs/PathKey';
import { realPathOfExistingPrefix } from '../../infra/fs/WorkspaceWritePath';
import type { ProjectContext } from './ProjectContext';

export interface ProjectWriteTargetOptions {
  /** Замена/удаление каталога целиком: проверяется всё поддерево. */
  readonly replaceDirectory?: boolean;
}

/**
 * Проверяет, что запись в `targetPath` принадлежит текущему проекту по актуальной
 * топологии открытых папок. Для замены каталога целиком запрещает, если внутри
 * целевого поддерева уже открыт другой проект (вложенная папка), и если сам путь
 * принадлежит более глубокому чужому корню.
 */
export function checkProjectWriteTarget(
  projects: readonly ProjectContext[],
  project: ProjectContext,
  targetPath: string,
  options: ProjectWriteTargetOptions = {},
): string | undefined {
  if (project.closing) {
    return `Проект «${project.folder.name}» закрывается: запись отменена.`;
  }
  if (!projects.includes(project)) {
    return `Проект «${project.folder.name}» больше не открыт: запись отменена.`;
  }
  const physicalTarget = realPathOfExistingPrefix(path.resolve(targetPath));
  const physicalRoot = physicalPath(project.folder.uri.fsPath);
  if (!isPathInsideRoot(physicalRoot, physicalTarget)) {
    return `Путь «${path.resolve(targetPath)}» вне проекта «${project.folder.name}».`;
  }
  // Глубина корней — по физическим путям (как в WorkspaceWritePath): лексический
  // алиас родителя длиннее реального пути вложенного проекта и перебивал владельца.
  const physicalRootKeyLength = pathKey(physicalRoot).length;

  for (const other of projects) {
    if (other === project || other.closing) {
      continue;
    }
    const otherPhysical = physicalPath(other.folder.uri.fsPath);
    if (options.replaceDirectory && isPathInsideRoot(physicalTarget, otherPhysical)) {
      return `Внутри заменяемого каталога «${path.resolve(targetPath)}» находится открытая папка-проект «${other.folder.uri.fsPath}». `
        + 'Закройте вложенную папку или исключите её из операции.';
    }
    if (isPathInsideRoot(otherPhysical, physicalTarget)
      && pathKey(otherPhysical).length > physicalRootKeyLength) {
      return `Путь «${path.resolve(targetPath)}» принадлежит проекту «${other.folder.uri.fsPath}».`;
    }
  }
  return undefined;
}

export function assertProjectWriteTarget(
  projects: readonly ProjectContext[],
  project: ProjectContext,
  targetPath: string,
  options: ProjectWriteTargetOptions = {},
): void {
  const error = checkProjectWriteTarget(projects, project, targetPath, options);
  if (error) {
    throw new Error(error);
  }
}
