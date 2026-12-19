import * as fs from 'fs/promises';
import { constants } from 'fs';
import * as path from 'path';
import type { DbLaunchContext, DbTarget } from '../environment/DbLaunchContext';
import type { DebugSources } from './DebugSources';

export interface AdapterConfiguration {
  request: 'launch';
  connectionString: string;
  rootProject: string;
  extensions: string[];
  platformPath: string;
  platformVersion: string;
  debugServerHost: '127.0.0.1';
  autoAttachTypes: ['ManagedClient', 'Server'];
}

async function existingDirectory(directory: string, message: string): Promise<string> {
  try {
    if (!path.isAbsolute(directory)) { throw new Error(message); }
    const real = await fs.realpath(directory);
    if ((await fs.stat(real)).isDirectory()) { return real; }
  } catch { /* Не передаём значения полей подключения в диагностику. */ }
  throw new Error(message);
}

export async function resolveFileDebugTarget(target: DbTarget): Promise<string> {
  if (target.kind !== 'file') { throw new Error('Отладка поддерживает запуск только файловой базы'); }
  const message = 'Некорректный или недоступный путь файловой базы';
  if (/["\p{Cc}]/u.test(target.path)) { throw new Error(message); }
  const directory = await existingDirectory(target.path, message);
  // Адаптер сам заключает значение /F в кавычки при формировании аргумента 1С.
  // Кавычки и управляющие символы не допускаются и после разрешения ссылок.
  if (/["\p{Cc}]/u.test(directory) || directory.trimEnd() !== directory || directory.endsWith('\\')) { throw new Error(message); }
  return directory;
}

async function resolvePlatform(executable: string, platform: NodeJS.Platform): Promise<{ platformPath: string; platformVersion: string }> {
  try {
    if (!path.isAbsolute(executable)) { throw new Error(); }
    const windows = platform === 'win32';
    const suffix = windows ? '.exe' : '';
    const realExecutable = await fs.realpath(executable);
    if (![`1cv8${suffix}`, `1cv8c${suffix}`].includes(path.basename(realExecutable)) || !(await fs.stat(realExecutable)).isFile()) {
      throw new Error();
    }
    const bin = path.dirname(realExecutable);
    const versionDirectory = windows ? path.dirname(bin) : bin;
    const platformVersion = path.basename(versionDirectory);
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(platformVersion) || (windows && path.basename(bin).toLowerCase() !== 'bin')) {
      throw new Error();
    }
    for (const name of [`1cv8c${suffix}`, `dbgs${suffix}`]) {
      const file = path.join(bin, name);
      if (!(await fs.stat(file)).isFile()) { throw new Error(); }
      await fs.access(file, constants.X_OK);
    }
    return { platformPath: path.dirname(versionDirectory), platformVersion };
  } catch { throw new Error('Недоступная или неподдерживаемая установка платформы 1С для отладки'); }
}

/** Переводит только проверенные поля, без параметров произвольного запуска. */
export async function buildAdapterConfiguration(context: DbLaunchContext, sources: DebugSources, hostPlatform = process.platform): Promise<AdapterConfiguration> {
  const directory = await resolveFileDebugTarget(context.target);
  const platform = await resolvePlatform(context.executable, hostPlatform);
  const message = 'Недоступный корень исходников для отладки';
  const rootProject = await existingDirectory(sources.cfRoot, message);
  const extensions = await Promise.all(sources.cfeRoots.map(root => existingDirectory(root, message)));
  // Upstream включает принудительный автовход даже при заполненном только user.
  // Оставляем вход штатному диалогу клиента, SecretStorage здесь не нужен.
  return {
    request: 'launch',
    connectionString: `/F${directory}`,
    rootProject,
    extensions,
    ...platform,
    debugServerHost: '127.0.0.1',
    autoAttachTypes: ['ManagedClient', 'Server'],
  };
}
