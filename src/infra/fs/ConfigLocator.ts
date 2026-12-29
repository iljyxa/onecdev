import * as fs from 'fs';
import * as path from 'path';
import type { ConfigEntry } from '../../domain/Configuration';
import { isPathInsideRoot, physicalPath } from './PathKey';

/**
 * Запись реестра совпадает с {@link ConfigEntry} домена; алиас оставлен,
 * чтобы исторический код, импортирующий `FoundConfig`, продолжал работать.
 */
export type FoundConfig = ConfigEntry;

export type { ConfigEntry } from '../../domain/Configuration';

export interface ConfigLocatorOptions {
  /**
   * Корни других открытых папок проекта. Пересекающийся с ними CF/CFE
   * этому проекту не принадлежит: вложенный проект не входит в выгрузку
   * родителя, а папка внутри выгрузки делает её недоступной для операций
   * замены и блокировок хранилища.
   */
  readonly excludedRoots?: readonly string[];
}

/**
 * Поиск штатных каталогов с `Configuration.xml`.
 *
 * Отличает расширение (cfe) от основной конфигурации (cf) по наличию тега
 * `ConfigurationExtensionPurpose` — читаются только первые 8 КБ файла, тег
 * всегда расположен в начале блока `Properties`.
 */
export class ConfigLocator {
  /**
   * Ищет конфигурации только в штатной структуре проекта:
   * `src/cf/Configuration.xml` и прямые подкаталоги `src/cfe`.
   * Произвольный рекурсивный обход `src/**` здесь намеренно запрещён,
   * иначе служебные копии и вложенные выгрузки снова появляются дублями.
   */
  find(rootDir: string, options: ConfigLocatorOptions = {}): FoundConfig[] {
    const results: FoundConfig[] = [];
    const srcDir = path.join(rootDir, 'src');
    if (!isDirectory(srcDir)) {
      return results;
    }

    this.addIfConfigurationRoot(rootDir, path.join(srcDir, 'cf'), options, results);
    this.scanDirectCfeChildren(rootDir, path.join(srcDir, 'cfe'), options, results);
    return results;
  }

  private scanDirectCfeChildren(
    projectRoot: string,
    cfeDir: string,
    options: ConfigLocatorOptions,
    results: FoundConfig[]
  ): void {
    if (!isDirectory(cfeDir)) {
      return;
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cfeDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || isIgnoredDirectoryName(entry.name)) {
        continue;
      }
      this.addIfConfigurationRoot(projectRoot, path.join(cfeDir, entry.name), options, results);
    }
  }

  private addIfConfigurationRoot(
    projectRoot: string,
    dir: string,
    options: ConfigLocatorOptions,
    results: FoundConfig[]
  ): void {
    const configXmlPath = path.join(dir, 'Configuration.xml');
    if (!isFile(configXmlPath)) {
      return;
    }
    if (!isPathInsideRoot(physicalPath(projectRoot), physicalPath(dir))) {
      return;
    }
    if (conflictsWithExcludedRoot(dir, options.excludedRoots ?? [])) {
      return;
    }
    results.push({
      rootPath: dir,
      kind: this.detectKind(configXmlPath),
    });
  }

  private detectKind(configXmlPath: string): 'cf' | 'cfe' {
    try {
      const fd = fs.openSync(configXmlPath, 'r');
      const buf = Buffer.alloc(8192);
      const bytesRead = fs.readSync(fd, buf, 0, 8192, 0);
      fs.closeSync(fd);
      const chunk = buf.toString('utf-8', 0, bytesRead);
      if (chunk.includes('<ConfigurationExtensionPurpose>')) {
        return 'cfe';
      }
    } catch {
      // На ошибках чтения считаем обычной конфигурацией
    }
    return 'cf';
  }
}

function conflictsWithExcludedRoot(configRoot: string, excludedRoots: readonly string[]): boolean {
  const configPhysical = physicalPath(configRoot);
  // Чужой корень отсекает конфигурацию только когда лежит внутри её корня
  // (или совпадает): открытая родительская папка не должна скрывать
  // собственный src/cf вложенного проекта.
  return excludedRoots.some((excluded) => isPathInsideRoot(configPhysical, physicalPath(excluded)));
}

function isDirectory(directoryPath: string): boolean {
  try {
    return fs.statSync(directoryPath).isDirectory();
  } catch {
    return false;
  }
}

function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isIgnoredDirectoryName(name: string): boolean {
  return name.startsWith('.') || name === 'node_modules' || name === 'dist' || name === 'out';
}

/**
 * Функция-фасад над {@link ConfigLocator} — совместимый API для потребителей,
 * которые исторически вызывали `findConfigurations(root)`.
 */
export function findConfigurations(rootDir: string, options?: ConfigLocatorOptions): ConfigEntry[] {
  return new ConfigLocator().find(rootDir, options);
}

/**
 * Признак XML корня конфигурации в штатной раскладке проекта
 * (`src/cf/Configuration.xml` или `src/cfe/<имя>/Configuration.xml`).
 * Используется post-mutation путём, чтобы отличить появление/смену корня
 * выгрузки от правки обычного XML внутри уже известного корня.
 */
export function isConfigurationRootXmlPath(projectRoot: string, filePath: string): boolean {
  if (path.basename(filePath).toLowerCase() !== 'configuration.xml') {
    return false;
  }
  const relativeDir = path.relative(projectRoot, path.dirname(filePath));
  const segments = relativeDir.split(path.sep);
  return (
    (segments.length === 2 && segments[0] === 'src' && segments[1] === 'cf')
    || (
      segments.length === 3
      && segments[0] === 'src'
      && segments[1] === 'cfe'
      && !isIgnoredDirectoryName(segments[2])
    )
  );
}
