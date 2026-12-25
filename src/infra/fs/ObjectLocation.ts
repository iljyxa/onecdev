import * as fs from 'fs';
import * as path from 'path';

/** Разобранный путь к объекту метаданных внутри каталога выгрузки */
export interface ObjectLocation {
  /** Абсолютный путь к каталогу конфигурации */
  configRoot: string;
  /** Имя папки категории (например `Catalogs`, `Documents`) */
  folderName: string;
  /** Имя объекта */
  objectName: string;
  /** Абсолютный путь к каталогу объекта (всегда существует концептуально, даже при плоской структуре) */
  objectDir: string;
}

/**
 * Возвращает корень конфигурации, имя папки, имя объекта и каталог объекта по пути XML.
 * Понимает две формы выгрузки:
 *   - глубокая: `<Root>/<Folder>/<Name>/<Name>.xml`;
 *   - плоская:  `<Root>/<Folder>/<Name>.xml`.
 */
export function getObjectLocationFromXml(xmlPath: string): ObjectLocation {
  const normalized = path.normalize(xmlPath);
  const fileName = path.basename(normalized, '.xml');
  const xmlDir = path.dirname(normalized);
  const parentName = path.basename(xmlDir);

  const isDeep = parentName === fileName;

  if (isDeep) {
    const folderDir = path.dirname(xmlDir);
    return {
      configRoot: path.dirname(folderDir),
      folderName: path.basename(folderDir),
      objectName: fileName,
      objectDir: xmlDir,
    };
  }

  return {
    configRoot: path.dirname(xmlDir),
    folderName: path.basename(xmlDir),
    objectName: fileName,
    objectDir: path.join(xmlDir, fileName),
  };
}

// Имя объекта приходит из Configuration.xml (недоверенный ввод): запрещаем
// разделители путей, абсолютные/дисковые имена, «..» и недопустимые в Windows
// символы, чтобы имя не превратилось в путь вне корня выгрузки.
const SAFE_OBJECT_PATH_SEGMENT = /^(?!\.{1,2}$)(?!.*\.\.)[^\\/:*?"<>|\0]+$/u;

function isSafeObjectPathSegment(segment: string): boolean {
  return SAFE_OBJECT_PATH_SEGMENT.test(segment);
}

function isPathInsideRoot(configRoot: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(configRoot), path.resolve(candidate));
  // Пустая строка, «..», выход выше корня и абсолютный путь (в том числе
  // другой диск Windows) означают, что кандидат остался за пределами корня.
  return !/^(?:\.\.(?:[\\/]|$)|[\\/]|[A-Za-z]:|$)/u.test(relative);
}

/**
 * Ищет XML объекта метаданных в папке категории выгрузки: сначала глубокая форма
 * `<Root>/<Folder>/<Name>/<Name>.xml`, затем плоская `<Root>/<Folder>/<Name>.xml`.
 * Имя объекта приходит из `Configuration.xml`, поэтому перед возвратом пути
 * проверяются безопасность сегментов и то, что кандидат остался внутри корня
 * конфигурации.
 *
 * Глубокая форма проверяется первой, чтобы сохранить порядок, в котором искали
 * прежние копии этой логики (`MetaPathResolver.resolveXml`,
 * `RepositoryService.resolveOwnerObjectXmlPath`): при одновременном наличии обоих
 * файлов результат не меняется.
 *
 * Имя папки категории вычисляет вызывающий — из `META_TYPES` или из сегмента пути
 * к модулю; своего словаря «тип → папка» здесь нет, поэтому функция работает и
 * для папок, которых нет в реестре.
 */
export function getObjectXmlCandidates(configRoot: string, folderName: string, objectName: string): string[] {
  const candidates = [
    path.join(configRoot, folderName, objectName, `${objectName}.xml`),
    path.join(configRoot, folderName, `${objectName}.xml`),
  ];
  if (!candidates.every((candidate) => isPathInsideRoot(configRoot, candidate))) {
    return [];
  }
  if (!isSafeObjectPathSegment(folderName) || !isSafeObjectPathSegment(objectName)) {
    return [];
  }
  return candidates;
}

/**
 * Возвращает физическую цель существующего пути, если она лежит внутри
 * физического корня конфигурации. Возвращённый путь можно читать вместо
 * исходного симлинка, чтобы не следовать повторно по перенаправленной ссылке.
 */
export function resolveRealPathInsideRoot(
  rootPath: string,
  candidatePath: string
): string | undefined {
  try {
    const realRoot = fs.realpathSync(rootPath);
    const realCandidate = fs.realpathSync(candidatePath);
    return isPathInsideRoot(realRoot, realCandidate) ? realCandidate : undefined;
  } catch {
    // Битый симлинк или гонка удаления — кандидат не считается безопасным.
    return undefined;
  }
}

/**
 * Проверяет физическую цель существующего пути: симлинк/джункшн внутри
 * выгрузки не должен выводить чтение XML за пределы корня конфигурации.
 * Лексическая проверка `isPathInsideRoot` этого не ловит, поэтому для
 * существующего файла сравниваем realpath кандидата и корня.
 */
export function isRealPathInsideRoot(rootPath: string, candidatePath: string): boolean {
  return resolveRealPathInsideRoot(rootPath, candidatePath) !== undefined;
}

export function findObjectXmlInFolder(configRoot: string, folderName: string, objectName: string): string | null {
  for (const candidate of getObjectXmlCandidates(configRoot, folderName, objectName)) {
    if (fs.existsSync(candidate) && isRealPathInsideRoot(configRoot, candidate)) {
      return candidate;
    }
  }
  return null;
}

function isUnsafeNestedName(name: string): boolean {
  return (
    name === '' ||
    name.includes('\0') ||
    /^[A-Za-z]:/u.test(name) ||
    name.startsWith('/') ||
    name.startsWith('\\')
  );
}

/**
 * Ищет XML вложенного объекта в папке `folderName` относительно `baseDir`,
 * но проверяет, что кандидат остаётся внутри `rootPath`. Нужна для дочерних
 * подсистем: в выгрузке циклическая ссылка может задавать имя с `..`
 * (например, `../../Продажи`), которое нормализуется к существующему файлу
 * внутри корня конфигурации, но не должно выводить чтение за его пределы.
 */
export function findRelativeObjectXmlInFolder(
  rootPath: string,
  baseDir: string,
  folderName: string,
  objectName: string
): string | null {
  if (isUnsafeNestedName(folderName) || isUnsafeNestedName(objectName)) {
    return null;
  }
  const candidates = [
    path.join(baseDir, folderName, objectName, `${objectName}.xml`),
    path.join(baseDir, folderName, `${objectName}.xml`),
  ];
  for (const candidate of candidates) {
    if (
      isPathInsideRoot(rootPath, candidate) &&
      fs.existsSync(candidate) &&
      isRealPathInsideRoot(rootPath, candidate)
    ) {
      return candidate;
    }
  }
  return null;
}
