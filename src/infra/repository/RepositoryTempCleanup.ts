import * as fs from 'fs';
import * as path from 'path';
import { removePathWithRetries } from '../fs/PathRemoval';

/**
 * Временные артефакты операций хранилища в `.onecdev/repository`: файлы `Objects.xml`
 * для `-ObjectsFile`, каталоги резервных копий слияния, отложенные решения конфликтов
 * (#315: `pending/<id>`) и pending-сессии MCP полного обновления (#314:
 * `pending/<scopeKey>/<pendingId>`). Единственное место, знающее их раскладку, — и запись,
 * и очистка опираются на функции этого модуля.
 */

export interface MergeBackupRetention {
  /** Каталог старше этого возраста удаляется (строго больше). */
  readonly maxAgeMs: number;
  /** Сколько последних каталогов хранится в каждом scope. */
  readonly maxPerScope: number;
}

export const DEFAULT_MERGE_BACKUP_RETENTION: MergeBackupRetention = {
  maxAgeMs: 7 * 24 * 60 * 60 * 1000,
  maxPerScope: 20,
};

/**
 * Метка времени в имени каталога бэкапа — формат `buildMergeBackupDir`:
 * `toISOString()` с заменой `:` и `.` на `-`, затем `-<метка операции>`.
 */
const MERGE_BACKUP_NAME = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-.+$/;

function getRepositoryTempRoot(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.onecdev', 'repository');
}

export function getRepositoryObjectsDir(workspaceRoot: string): string {
  return path.join(getRepositoryTempRoot(workspaceRoot), 'objects');
}

export function getRepositoryMergeRoot(workspaceRoot: string): string {
  return path.join(getRepositoryTempRoot(workspaceRoot), 'merge');
}

/** Корень pending-артефактов: отложенные решения #315 и сессии полного обновления #314. */
export function getRepositoryPendingDir(workspaceRoot: string): string {
  return path.join(getRepositoryTempRoot(workspaceRoot), 'pending');
}

/** Историческое имя #315; раскладка едина с `getRepositoryPendingDir`. */
export function getRepositoryPendingRoot(workspaceRoot: string): string {
  return getRepositoryPendingDir(workspaceRoot);
}

/** TTL отложенных решений конфликтов; манифест хранит собственный `expiresAt`. */
export const PENDING_DECISION_TTL_MS = 24 * 60 * 60 * 1000;

function readPendingExpiryMs(manifestPath: string): number | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as { expiresAt?: unknown } | null;
    if (typeof parsed?.expiresAt !== 'string') {
      return undefined;
    }
    const expiresMs = Date.parse(parsed.expiresAt);
    return Number.isNaN(expiresMs) ? undefined : expiresMs;
  } catch {
    return undefined;
  }
}

function isDirectoryOlderThan(dir: string, nowMs: number, maxAgeMs: number): boolean {
  const mtimeMs = fs.statSync(dir).mtimeMs;
  return mtimeMs <= nowMs && nowMs - mtimeMs > maxAgeMs;
}

/**
 * Подметает отложенные решения конфликтов по истечении TTL из манифеста;
 * каталог без читаемого манифеста (недописанный хвост) или с неразборчивым/`NaN`
 * `expiresAt` удаляется по возрасту mtime.
 */
export function prunePendingDecisions(
  workspaceRoot: string,
  now: Date,
  maxAgeMs = PENDING_DECISION_TTL_MS
): string[] {
  const root = getRepositoryPendingRoot(workspaceRoot);
  const nowMs = now.getTime();
  const removed: string[] = [];
  for (const entry of readDirOrEmpty(root)) {
    if (!entry.isDirectory()) {
      continue;
    }
    const dir = path.join(root, entry.name);
    const expiresMs = readPendingExpiryMs(path.join(dir, 'manifest.json'));
    if (expiresMs === undefined && isFullUpdateScopeDirectory(dir)) {
      // #314 хранит сессии в pending/<scopeKey>/<id>/pending.json; их чистит pruneFullUpdatePending.
      continue;
    }
    const expired = expiresMs !== undefined ? expiresMs <= nowMs : isDirectoryOlderThan(dir, nowMs, maxAgeMs);
    if (expired) {
      removePathWithRetries(dir);
      removed.push(dir);
    }
  }
  return removed;
}

function isFullUpdateScopeDirectory(dir: string): boolean {
  return readDirOrEmpty(dir).some((entry) => entry.isDirectory());
}

/** Отсутствие каталога — нормальное состояние «чистить нечего»; прочие сбои — наружу. */
export function readDirOrEmpty(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

/**
 * Возраст, после которого `objects/*.xml` считается хвостом прерванной операции. Заведомо
 * больше любой операции хранилища: свежий файл свой владелец удаляет сам.
 */
export const OBJECTS_FILE_MAX_AGE_MS = 60 * 60 * 1000;

/** Метка времени в имени файла — формат `writeObjectsFile`: `<scope>-<Date.now()>.xml`. */
const OBJECTS_FILE_TIMESTAMP = /-(\d+)\.xml$/i;

/**
 * Удаляет из `objects/` только `*.xml` старше `maxAgeMs`. Guard хранилища действует лишь внутри
 * одного extension host: ту же папку может держать открытой второй хост (VS Code и Cursor), и
 * свежий файл — это `-ObjectsFile` его работающего Конфигуратора (#77). Возраст — по метке в
 * имени, без неё — по mtime.
 */
export function pruneRepositoryObjectsFiles(workspaceRoot: string, now: Date, maxAgeMs = OBJECTS_FILE_MAX_AGE_MS): string[] {
  const dir = getRepositoryObjectsDir(workspaceRoot);
  const nowMs = now.getTime();
  const removed: string[] = [];
  for (const entry of readDirOrEmpty(dir)) {
    if (entry.isFile() && entry.name.toLowerCase().endsWith('.xml')) {
      const filePath = path.join(dir, entry.name);
      const stamp = OBJECTS_FILE_TIMESTAMP.exec(entry.name)?.[1];
      const createdMs = stamp ? Number(stamp) : fs.statSync(filePath).mtimeMs;
      if (nowMs - createdMs <= maxAgeMs) {
        continue;
      }
      removePathWithRetries(filePath);
      removed.push(filePath);
    }
  }
  return removed;
}

function parseMergeBackupStamp(name: string): number | undefined {
  const match = MERGE_BACKUP_NAME.exec(name);
  if (!match) {
    return undefined;
  }
  const [, date, hours, minutes, seconds, millis] = match;
  const time = Date.parse(`${date}T${hours}:${minutes}:${seconds}.${millis}Z`);
  return Number.isNaN(time) ? undefined : time;
}

/**
 * Ротация резервных копий слияния по всем scope: удаляется каталог старше
 * `maxAgeMs` или не входящий в `maxPerScope` последних своего scope. Возраст берётся из
 * имени, а не из mtime: копирование/распаковка рабочей области mtime меняют. Имена
 * другого формата и метки из будущего (сбитые часы) не трогаются и в счёт лимита не
 * входят — удалять то, что не понимаешь, опаснее, чем оставить. Опустевший каталог
 * scope удаляется.
 */
export function pruneMergeBackups(
  workspaceRoot: string,
  now: Date,
  retention: MergeBackupRetention = DEFAULT_MERGE_BACKUP_RETENTION
): string[] {
  const root = getRepositoryMergeRoot(workspaceRoot);
  const nowMs = now.getTime();
  const removed: string[] = [];
  for (const scopeEntry of readDirOrEmpty(root)) {
    if (!scopeEntry.isDirectory()) {
      continue;
    }
    const scopeDir = path.join(root, scopeEntry.name);
    const backups = readDirOrEmpty(scopeDir)
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({ dir: path.join(scopeDir, entry.name), time: parseMergeBackupStamp(entry.name) }))
      .filter((backup): backup is { dir: string; time: number } => backup.time !== undefined && backup.time <= nowMs)
      .sort((left, right) => right.time - left.time);
    backups.forEach((backup, index) => {
      if (nowMs - backup.time > retention.maxAgeMs || index >= retention.maxPerScope) {
        removePathWithRetries(backup.dir);
        removed.push(backup.dir);
      }
    });
    if (fs.readdirSync(scopeDir).length === 0) {
      fs.rmdirSync(scopeDir);
    }
  }
  return removed;
}

/**
 * Ресурс освобождается, только если тело упало: при успехе владение переходит
 * вызывающему (обычно — в возвращаемом значении).
 */
export function disposeOnError<T>(resource: { dispose(): void }, body: () => T): T {
  try {
    return body();
  } catch (error) {
    resource.dispose();
    throw error;
  }
}

export async function disposeOnErrorAsync<T>(resource: { dispose(): void }, body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (error) {
    resource.dispose();
    throw error;
  }
}
