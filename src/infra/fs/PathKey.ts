import * as fs from 'fs';
import * as path from 'path';

/**
 * ФС по умолчанию регистронезависимы только на Windows (NTFS) и macOS (APFS/HFS+). На Linux
 * `ObjectModule.bsl` и `objectmodule.bsl` — разные файлы, и ключ через `toLowerCase()` их
 * склеивал (#123). Платформа — параметром, чтобы правило проверялось тестом на любой ОС.
 */
const CASE_INSENSITIVE_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set<NodeJS.Platform>(['win32', 'darwin']);

/** Ключ имени файла или сегмента пути с учётом правил регистра платформы. */
export function fileNameKey(name: string, platform: NodeJS.Platform = process.platform): string {
  return CASE_INSENSITIVE_PLATFORMS.has(platform) ? name.toLowerCase() : name;
}

/** Ключ сравнения путей: абсолютный путь, в нижнем регистре — только на регистронезависимой ФС. */
export function pathKey(filePath: string, platform: NodeJS.Platform = process.platform): string {
  return fileNameKey(path.resolve(filePath), platform);
}

/**
 * Физический путь с разрешением симлинков и junction. Если путь уже удалён или
 * недоступен (EPERM/ENOENT между проверкой и разрешением), используется
 * лексическая нормализация: сравнение путей не должно ронять сканирование.
 */
export function physicalPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    // Путь уже удалён или недоступен: разрешаем ближайший существующий
    // предок, чтобы короткие и длинные формы одного каталога совпадали.
  }
  const tail: string[] = [];
  let current = resolved;
  for (;;) {
    const parent = path.dirname(current);
    if (parent === current) {
      return resolved;
    }
    tail.unshift(path.basename(current));
    current = parent;
    try {
      return path.join(fs.realpathSync.native(current), ...tail);
    } catch {
      // Поднимаемся выше, пока не найдём существующий каталог.
    }
  }
}

/**
 * Ключ пути с разделителями `/` — для ключей, которые дальше сравниваются префиксом
 * (`key.startsWith(dir + '/')`) или совпадают с путями из git, где разделитель всегда `/`.
 */
export function slashPathKey(filePath: string, platform: NodeJS.Platform = process.platform): string {
  return pathKey(filePath, platform).split(/[\\/]/).join('/');
}

const WINDOWS_ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|\\\\)/;

function pathImplementationFor(filePath: string, platform: NodeJS.Platform): typeof path.win32 {
  return platform === 'win32' || WINDOWS_ABSOLUTE_PATH.test(filePath) ? path.win32 : path.posix;
}

/**
 * Принадлежит ли путь корню проекта: сам корень и его потомки. Сравнение по
 * сегментам, а не по строковому префиксу: `/a/project-other` не потомок `/a/project`.
 * Нормализация `..` и граница тома учитываются; регистр — по правилам платформы.
 */
export function isPathInsideRoot(
  root: string,
  candidate: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const pathImpl = pathImplementationFor(root, platform);
  const rootKey = fileNameKey(pathImpl.resolve(root), platform);
  const candidateKey = fileNameKey(pathImpl.resolve(candidate), platform);
  if (rootKey === candidateKey) {
    return true;
  }
  const prefix = rootKey.endsWith(pathImpl.sep) ? rootKey : `${rootKey}${pathImpl.sep}`;
  return candidateKey.startsWith(prefix);
}

/** Принадлежит ли файл каталогу конфигурации, чей XML лежит в `configXmlPath`. */
export function isPathInsideConfigurationRoot(
  configXmlPath: string,
  candidate: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const pathImpl = pathImplementationFor(configXmlPath, platform);
  return isPathInsideRoot(pathImpl.dirname(configXmlPath), candidate, platform);
}
