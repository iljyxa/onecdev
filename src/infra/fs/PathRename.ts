import * as fs from 'fs';

/**
 * Примитив переименования файла/каталога, устойчивый к кратковременным
 * блокировкам Windows: антивирус, индексатор и watcher LSP-сервера могут
 * держать дескриптор файла или каталога, из-за чего `rename` возвращает
 * EPERM/EACCES/EBUSY. Операция повторяется с паузой; исчерпание попыток
 * или неретраибельная ошибка пробрасываются вызывающему без искажения кода.
 */
export const FS_RENAME_MAX_RETRIES = 5;
export const FS_RENAME_RETRY_DELAY_MS = 100;

const RETRYABLE_RENAME_CODES: ReadonlySet<unknown> = new Set(['EPERM', 'EACCES', 'EBUSY']);

/** Переименование с повторами при временных блокировках ФС Windows. */
export function renamePathWithRetries(oldPath: string, newPath: string): void {
  attemptRename(oldPath, newPath, 0);
}

function attemptRename(oldPath: string, newPath: string, attempt: number): void {
  try {
    fs.renameSync(oldPath, newPath);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (!RETRYABLE_RENAME_CODES.has(code)) {
      throw error;
    }
    if (attempt >= FS_RENAME_MAX_RETRIES) {
      throw error;
    }
    // Синхронный примитив вызывается из sync-операций записи метаданных:
    // блокировка extension host на 100 мс дольше ожидания дескриптора —
    // меньшее зло, чем оставленный наполовину переименованным объект.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, FS_RENAME_RETRY_DELAY_MS);
    attemptRename(oldPath, newPath, attempt + 1);
  }
}
