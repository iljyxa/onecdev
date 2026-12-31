import * as fs from 'fs/promises';
import { constants } from 'fs';
import * as path from 'path';
import type { DbLaunchContext, DbTarget, DebugServerOptions } from '../environment/DbLaunchContext';
import { isValidDebugServerHost } from '../environment/DbLaunchContext';
import { pathKey } from '../fs/PathKey';
import type { DebugSources } from './DebugSources';

export interface AdapterConfiguration {
  request: 'launch';
  connectionString: string;
  rootProject: string;
  extensions: string[];
  platformPath: string;
  platformVersion: string;
  debugServerHost: string;
  debugServerPort?: number;
  autoAttachTypes: ['ManagedClient', 'Server'];
}

export interface ResolvedDebugTarget {
  connectionString: string;
  identity: string;
  debugServerHost: string;
  debugServerPort?: number;
}

const DEFAULT_DEBUG_SERVER_PORT = 1550;
const SERVER_TARGET_MESSAGE = 'Некорректные параметры или недоступный адрес серверной базы';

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

function validPortNumber(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

function validOptionalPort(value: string | undefined): boolean {
  return value === undefined || validPortNumber(Number(value));
}

function serverHost(server: string): string | undefined {
  const bracketed = /^(\[[0-9A-Fa-f:.]+\])(?::(\d+))?$/.exec(server);
  if (bracketed) {
    return validOptionalPort(bracketed[2]) ? bracketed[1] : undefined;
  }
  const plain = /^([^:]+)(?::(\d+))?$/.exec(server);
  if (!plain) { return undefined; }
  return validOptionalPort(plain[2]) ? plain[1] : undefined;
}

function resolveServerDebugTarget(
  target: Extract<DbTarget, { kind: 'server' }>,
  options?: DebugServerOptions,
): ResolvedDebugTarget {
  const { server, ref } = target;
  if (server === '' || server.trim() !== server || /[\s"\\/\p{Cc}]/u.test(server)) { throw new Error(SERVER_TARGET_MESSAGE); }
  if (ref === '' || ref.trim() !== ref || /["\\/\p{Cc}]/u.test(ref)) { throw new Error(SERVER_TARGET_MESSAGE); }
  const derivedHost = serverHost(server);
  if (!derivedHost) { throw new Error(SERVER_TARGET_MESSAGE); }
  const host = options?.host ?? derivedHost;
  const port = options?.port ?? DEFAULT_DEBUG_SERVER_PORT;
  if (!isValidDebugServerHost(host) || !validPortNumber(port)) { throw new Error(SERVER_TARGET_MESSAGE); }
  return {
    connectionString: `/S${server}\\${ref}`,
    identity: `server\n${server.toLowerCase()}\n${ref.toLowerCase()}`,
    debugServerHost: host,
    debugServerPort: port,
  };
}

export async function resolveDebugTarget(target: DbTarget, options?: DebugServerOptions): Promise<ResolvedDebugTarget> {
  if (target.kind === 'server') {
    return resolveServerDebugTarget(target, options);
  }
  const directory = await resolveFileDebugTarget(target);
  return { connectionString: `/F${directory}`, identity: pathKey(directory), debugServerHost: '127.0.0.1' };
}

async function resolvePlatform(executable: string, platform: NodeJS.Platform, requireDebugServer: boolean): Promise<{ platformPath: string; platformVersion: string }> {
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
    const required = requireDebugServer ? [`1cv8c${suffix}`, `dbgs${suffix}`] : [`1cv8c${suffix}`];
    for (const name of required) {
      const file = path.join(bin, name);
      if (!(await fs.stat(file)).isFile()) { throw new Error(); }
      await fs.access(file, constants.X_OK);
    }
    return { platformPath: path.dirname(versionDirectory), platformVersion };
  } catch { throw new Error('Недоступная или неподдерживаемая установка платформы 1С для отладки'); }
}

/** Переводит только проверенные поля, без параметров произвольного запуска. */
export async function buildAdapterConfiguration(context: DbLaunchContext, sources: DebugSources, hostPlatform = process.platform): Promise<AdapterConfiguration> {
  const target = await resolveDebugTarget(context.target, context.debugServer);
  const platform = await resolvePlatform(context.executable, hostPlatform, context.target.kind === 'file');
  const message = 'Недоступный корень исходников для отладки';
  const rootProject = await existingDirectory(sources.cfRoot, message);
  const extensions = await Promise.all(sources.cfeRoots.map(root => existingDirectory(root, message)));
  // Upstream включает принудительный автовход даже при заполненном только user.
  // Оставляем вход штатному диалогу клиента, SecretStorage здесь не нужен.
  return {
    request: 'launch',
    connectionString: target.connectionString,
    rootProject,
    extensions,
    ...platform,
    debugServerHost: target.debugServerHost,
    ...(target.debugServerPort === undefined ? {} : { debugServerPort: target.debugServerPort }),
    autoAttachTypes: ['ManagedClient', 'Server'],
  };
}
