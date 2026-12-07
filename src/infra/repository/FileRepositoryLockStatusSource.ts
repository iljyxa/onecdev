import * as fs from 'fs';
import { OneCdFile, OneCdFormatError } from './onecd/OneCdFile';
import { formatGuidBytesLe, readOneCdTable, type OneCdValue } from './onecd/OneCdTable';
import {
  RepositoryLockStatusError,
  type RepositoryLocation,
  type RepositoryLockReadResult,
  type RepositoryLockStatusSource,
  type RepositoryServerLockRecord,
} from './RepositoryLockStatusSource';

/**
 * Файловое хранилище: захваты — записи OBJECTS с `REVISED = true`, держатель — USERS по
 * `REVISORID`, время — `REVISEDATE`. Файл открывается только на чтение: хранилище
 * разделяемое, писать в него может только платформа.
 */
export class FileRepositoryLockStatusSource implements RepositoryLockStatusSource {
  supports(location: RepositoryLocation): boolean {
    return location.kind === 'file';
  }

  // Контекст (пользователь, пароль) файловому хранилищу не нужен: файл читается без аутентификации.
  async readLocks(location: RepositoryLocation): Promise<RepositoryLockReadResult> {
    if (location.kind !== 'file') {
      throw new RepositoryLockStatusError('invalid-address', `Адрес ${location.repoPath} не является файловым хранилищем.`);
    }
    const filePath = location.databaseFile;
    try {
      return await readStableRepositoryFile(filePath, readRecords);
    } catch (error) {
      throw toStatusError(error, filePath);
    }
  }
}

/** Проверяет, что Конфигуратор не менял и не подменял 1CD между чтениями таблиц. */
export async function readStableRepositoryFile<T>(filePath: string, read: (file: OneCdFile) => Promise<T>): Promise<T> {
  const before = await fileRevision(filePath);
  const file = await OneCdFile.open(filePath);
  try {
    const result = await read(file);
    if (before !== await fileRevision(filePath)) {
      throw new RepositoryLockStatusError('unavailable', `Файл хранилища изменился во время чтения: ${filePath}`);
    }
    return result;
  } finally {
    await file.close();
  }
}

async function fileRevision(filePath: string): Promise<string> {
  const { dev, ino, size, mtimeMs, ctimeMs } = await fs.promises.stat(filePath);
  return [dev, ino, size, mtimeMs, ctimeMs].join(':');
}

/** Строка с неизвестным держателем не подтверждает ни захват конкретным пользователем, ни освобождение. */
async function readRecords(file: OneCdFile): Promise<RepositoryLockReadResult> {
  const users = await readOneCdTable(file, 'USERS');
  const objects = (await readOneCdTable(file, 'OBJECTS')).map((row) => ({
    objectId: formatGuidBytesLe(row.OBJID as Buffer),
    revised: row.REVISED,
    revisor: binaryKey(row.REVISORID),
    lockedAt: typeof row.REVISEDATE === 'string' ? row.REVISEDATE : undefined,
  }));
  const userNames = new Map(users.map((row) => [binaryKey(row.USERID), row.NAME]));
  const records: RepositoryServerLockRecord[] = [];
  const freeObjectIds: string[] = [];
  for (const object of objects) {
    // В 1CD свободная строка обычно хранит NULL в REVISED и REVISORID.
    if (object.revised === false || (object.revised === null && object.revisor === undefined)) {
      freeObjectIds.push(object.objectId);
    } else if (object.revised === true && object.revisor !== undefined) {
      const user = userNames.get(object.revisor);
      if (typeof user === 'string') {
        records.push({ objectId: object.objectId, user, lockedAt: object.lockedAt });
      }
    }
  }
  return { records, freeObjectIds };
}

/** Ошибка доступа к файлу хранилища → код и понятная причина с путём. */
export function classifyFileAccessError(error: unknown, filePath: string): RepositoryLockStatusError {
  if (error instanceof RepositoryLockStatusError) {
    return error;
  }
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return new RepositoryLockStatusError('not-found', `Файл хранилища не найден: ${filePath}`, { cause: error });
  }
  const reason = error instanceof Error ? error.message : String(error);
  return new RepositoryLockStatusError('unavailable', `Файл хранилища недоступен: ${filePath} (${reason})`, { cause: error });
}

function toStatusError(error: unknown, filePath: string): RepositoryLockStatusError {
  if (!(error instanceof OneCdFormatError)) {
    return classifyFileAccessError(error, filePath);
  }
  switch (error.code) {
    case 'not-1cd':
      return new RepositoryLockStatusError('unsupported-format', `Файл не является файлом хранилища 1CD: ${filePath}`, { cause: error });
    case 'corrupted':
      return new RepositoryLockStatusError('corrupted', `${error.message} Файл: ${filePath}`, { cause: error });
    /* c8 ignore next 2 -- версия формата ≠ 8.3.8 и незнакомые поля/Recordlock: см. OneCdFile/OneCdTable */
    default:
      return new RepositoryLockStatusError('unsupported-format', `Формат файла хранилища не поддерживается: ${error.message}`, { cause: error });
  }
}

function binaryKey(value: OneCdValue): string | undefined {
  return Buffer.isBuffer(value) ? value.toString('hex') : undefined;
}
