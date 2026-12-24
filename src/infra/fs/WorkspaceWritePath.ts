import * as fs from 'fs';
import * as path from 'path';
import { isPathInsideRoot, pathKey } from './PathKey';

export interface WorkspaceWritePathResult {
  readonly path: string;
  readonly rootPath: string;
}

interface WorkspaceRootInfo {
  readonly rootPath: string;
  readonly absoluteRoot: string;
  readonly physicalRoot: string;
  readonly physicalKey: string;
}

/**
 * Проверяет, что путь записи от недоверенного клиента (MCP-агента) лежит внутри одного
 * из корней workspace, и возвращает его абсолютным вместе с владеющим корнем (#174, #181).
 *
 * Правила:
 * - пустой путь отклоняется;
 * - абсолютный путь ищется в самом глубоком подходящем корне (вложенные папки — отдельные проекты);
 * - относительный путь допустим только при единственном корне: в многопапочном окне
 *   он неоднозначен и отклоняется с перечислением доступных корней.
 *
 * Вложенность сравнивается по реальным путям ближайших существующих предков — иначе
 * симлинк внутри workspace уводил бы запись наружу, а ещё не созданный каталог
 * назначения не удалось бы проверить вовсе.
 */
export function resolveWritePathInsideRoots(
  targetPath: string,
  rootPaths: readonly string[],
  platform: NodeJS.Platform = process.platform
): WorkspaceWritePathResult {
  if (targetPath.trim() === '') {
    throw new Error('Путь записи не задан.');
  }
  const roots = collectWorkspaceRoots(rootPaths, platform);
  if (roots.length === 0) {
    throw new Error('В рабочей области нет папок для записи MCP-инструментов.');
  }
  const relative = !path.isAbsolute(targetPath);
  if (relative && roots.length > 1) {
    throw new Error(
      `Относительный путь записи «${targetPath}» неоднозначен: в окне открыто несколько папок рабочей области. `
      + `Укажите абсолютный путь внутри одного из корней: ${formatAllowedRoots(roots)}.`
    );
  }
  const absoluteTarget = relative
    ? path.resolve(roots[0].absoluteRoot, targetPath)
    : path.resolve(targetPath);
  const physicalTarget = realPathOfExistingPrefix(absoluteTarget);
  const owner = findContainingRoot(physicalTarget, roots, platform);
  if (!owner) {
    throw new Error(
      `Путь записи «${targetPath}» вне рабочего пространства. `
      + `Допустимые корни: ${formatAllowedRoots(roots)}. `
      + 'MCP-инструменты пишут только внутри папок workspace; '
      + 'в однопапочном окне относительный путь отсчитывается от её корня.'
    );
  }
  return { path: absoluteTarget, rootPath: owner.rootPath };
}

/**
 * Один корень: сохраняет прежний контракт #174 (относительный путь — от этого корня).
 * Допускает и список корней — тогда действуют правила многопапочного окна (#181).
 */
export function resolveWritePathInsideRoot(
  targetPath: string,
  rootPaths: string | readonly string[],
  platform: NodeJS.Platform = process.platform
): string {
  return resolveWritePathInsideRoots(
    targetPath,
    typeof rootPaths === 'string' ? [rootPaths] : rootPaths,
    platform
  ).path;
}

/**
 * Корень workspace, которому принадлежит существующий/будущий абсолютный путь,
 * либо `undefined`, если путь вне всех корней. Нужен для необязательных путей чтения
 * (например, `configRoot` при заимствовании): они могут быть вне workspace, но не
 * должны молча относиться к другой открытой папке-проекту.
 */
export function findContainingWorkspaceRoot(
  targetPath: string,
  rootPaths: readonly string[],
  platform: NodeJS.Platform = process.platform
): string | undefined {
  if (!path.isAbsolute(targetPath)) {
    return undefined;
  }
  const roots = collectWorkspaceRoots(rootPaths, platform);
  const physicalTarget = realPathOfExistingPrefix(path.resolve(targetPath));
  return findContainingRoot(physicalTarget, roots, platform)?.rootPath;
}

function collectWorkspaceRoots(
  rootPaths: readonly string[],
  platform: NodeJS.Platform
): WorkspaceRootInfo[] {
  const roots: WorkspaceRootInfo[] = [];
  const seen = new Set<string>();
  for (const rootPath of rootPaths) {
    const absoluteRoot = path.resolve(rootPath);
    const physicalRoot = realPathOfExistingPrefix(absoluteRoot);
    const physicalKey = pathKey(physicalRoot, platform);
    if (seen.has(physicalKey)) {
      continue;
    }
    seen.add(physicalKey);
    roots.push({ rootPath, absoluteRoot, physicalRoot, physicalKey });
  }
  return roots;
}

function findContainingRoot(
  physicalTarget: string,
  roots: readonly WorkspaceRootInfo[],
  platform: NodeJS.Platform
): WorkspaceRootInfo | undefined {
  let best: WorkspaceRootInfo | undefined;
  let bestLength = -1;
  for (const root of roots) {
    if (!isPathInsideRoot(root.physicalRoot, physicalTarget, platform)) {
      continue;
    }
    if (root.physicalKey.length > bestLength) {
      best = root;
      bestLength = root.physicalKey.length;
    }
  }
  return best;
}

function formatAllowedRoots(roots: readonly WorkspaceRootInfo[]): string {
  return roots.map((root) => `«${root.absoluteRoot}»`).join(', ');
}

/**
 * Реальный путь ближайшего существующего предка с дописанным несуществующим хвостом.
 * Существование — через `lstat`: висячий симлинк не «пропускается» как несуществующий,
 * а валит `realpath` — запись через него отклоняется, а не проверяется лексически.
 */
export function realPathOfExistingPrefix(absolutePath: string): string {
  const tail: string[] = [];
  let current = absolutePath;
  while (!entryExists(current) && path.dirname(current) !== current) {
    tail.unshift(path.basename(current));
    current = path.dirname(current);
  }
  return path.join(fs.realpathSync.native(current), ...tail);
}

function entryExists(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}
