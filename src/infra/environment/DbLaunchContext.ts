import * as fs from 'fs/promises';
import * as path from 'path';
import { parseJsonObjectText } from '../fs/JsonTextFile';
import { normalizeInfoBasePath, resolveV8ExecutablePath, resolveV8PathHintFromVersion } from '../process/OnecPlatform';
import { resolveDbPassword } from './DbPasswordResolver';
import type { ProjectSecretStorage } from './ProjectSecretStorage';

export type DbTarget = { kind: 'file'; path: string } | { kind: 'server'; server: string; ref: string };

export interface DebugServerOptions {
  host?: string;
  port?: number;
}

export interface DbLaunchContext {
  target: DbTarget;
  userName: string;
  executable: string;
  debugServer?: DebugServerOptions;
}

/** Хост HTTP-сервера отладки: имя, IPv4 или IPv6 в квадратных скобках, без схемы и порта. */
export function isValidDebugServerHost(value: string): boolean {
  if (value === '' || value.trim() !== value) { return false; }
  if (/^\[[0-9A-Fa-f:.]+\]$/.test(value)) { return true; }
  return !/[\s"\\/\p{Cc}:]/u.test(value);
}

/** Чтение без миграции профиля и обращения к хранилищу секретов. */
export async function readDbLaunchContext(root: string): Promise<DbLaunchContext | undefined> {
  const settings = await readSettings(root);
  if (!settings) { return undefined; }
  const context = resolveContext(settings.defaults, settings.file);
  // Обычный клиент запускается из корня workspace, отладчик — из служебной папки.
  if (context.target.kind === 'file') {
    context.target.path = path.resolve(root, context.target.path);
  }
  return context;
}

/** Обычный запуск сохраняет прежний приоритет секретного и legacy-пароля. */
export async function readDbLaunchContextForRun(root: string, secrets: ProjectSecretStorage): Promise<DbLaunchContext & { password: string }> {
  const settings = await readSettings(root);
  if (!settings) {
    throw new Error(`Не найден env.json для подключения к базе: ${path.join(root, 'env.json')}`);
  }
  const context = resolveContext(settings.defaults, settings.file);
  const password = await resolveDbPassword(secrets, asString(settings.defaults['--db-pwd']) ?? '');
  return { ...context, password };
}

async function readSettings(root: string): Promise<{ file: string; defaults: Record<string, unknown> } | undefined> {
  for (const file of [path.join(root, 'env.json'), path.join(root, 'example', 'env.json')]) {
    let raw: string;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') { continue; }
      throw new Error(`Не удалось прочитать env.json: ${file}`, { cause: error });
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = parseJsonObjectText(raw, 'env.json', file);
    } catch {
      // Сообщение JSON.parse может включать часть текста с legacy-паролем.
      throw new Error(`Повреждён env.json: ${file}`);
    }
    const defaults = parsed.default ?? {};
    if (typeof defaults !== 'object' || Array.isArray(defaults)) {
      throw new Error(`Повреждён env.json: ${file} (ожидался объект default)`);
    }
    return { file, defaults: defaults as Record<string, unknown> };
  }
  return undefined;
}

function resolveContext(defaults: Record<string, unknown>, file: string): DbLaunchContext {
  const connection = asString(defaults['--ibconnection']);
  if (!connection) {
    throw new Error(`В env.json отсутствует "--ibconnection": ${file}`);
  }
  const target = parseDbTarget(connection);
  const hint = asString(defaults['--path']) ?? resolveV8PathHintFromVersion(asString(defaults['--v8version']) ?? '');
  const debugServer = readDebugServerOptions(defaults, file);
  return {
    target,
    userName: asString(defaults['--db-user']) ?? '',
    executable: resolveV8ExecutablePath(hint),
    ...(debugServer ? { debugServer } : {}),
  };
}

function readDebugServerOptions(defaults: Record<string, unknown>, file: string): DebugServerOptions | undefined {
  const rawHost = defaults['--debugServerHost'];
  const rawPort = defaults['--debugServerPort'];
  let host: string | undefined;
  if (rawHost !== undefined && rawHost !== null && rawHost !== '') {
    if (typeof rawHost !== 'string' || !isValidDebugServerHost(rawHost.trim())) {
      throw new Error(`Некорректный "--debugServerHost" в env.json: ${file}`);
    }
    host = rawHost.trim();
  }
  let port: number | undefined;
  if (rawPort !== undefined && rawPort !== null && rawPort !== '') {
    const text = typeof rawPort === 'number' ? String(rawPort) : typeof rawPort === 'string' ? rawPort.trim() : '';
    const value = /^\d+$/.test(text) ? Number(text) : NaN;
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      throw new Error(`Некорректный "--debugServerPort" в env.json: ${file}`);
    }
    port = value;
  }
  if (host === undefined && port === undefined) { return undefined; }
  return { ...(host === undefined ? {} : { host }), ...(port === undefined ? {} : { port }) };
}

export function parseDbTarget(rawValue: string): DbTarget {
  const normalized = rawValue.trim().replace(/^"+|"+$/g, '');
  if (/^\/F/i.test(normalized)) {
    const file = normalizeInfoBasePath(normalized.slice(2).trim());
    if (file) { return { kind: 'file', path: file }; }
  }
  if (/^\/S/i.test(normalized)) {
    const serverRef = normalized.slice(2).trim().replace(/^"+|"+$/g, '');
    const separator = serverRef.search(/[/\\]/);
    if (separator > 0 && separator < serverRef.length - 1) {
      return { kind: 'server', server: serverRef.slice(0, separator), ref: serverRef.slice(separator + 1) };
    }
  }
  throw new Error('Не удалось разобрать "--ibconnection"');
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
