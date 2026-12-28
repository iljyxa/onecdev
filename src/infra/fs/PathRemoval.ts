import * as fs from 'fs';

/**
 * Примитив удаления файлов и каталогов, общий для операций хранилища и временных
 * каталогов операций Конфигуратора: на Windows удаление регулярно упирается в чужие
 * дескрипторы (антивирус, индексатор, watcher LSP-сервера), и повтор попыток нужен везде.
 */

/** Примитив удаления файла/каталога; внедряется ради сбоев совместного доступа Windows. */
export type RemoveTree = (targetPath: string) => void;

/**
 * На Windows EPERM/EBUSY/ENOTEMPTY при удалении обычно временные — файл держит антивирус,
 * индексатор или LSP-сервер; `rmSync` повторяет попытку только при заданных `maxRetries`.
 */
export const FS_RM_MAX_RETRIES = 3;
export const FS_RM_RETRY_DELAY_MS = 100;

/** Удаление файла или каталога целиком; отсутствие пути — не ошибка. */
export function removePathWithRetries(targetPath: string): void {
  fs.rmSync(targetPath, {
    recursive: true,
    force: true,
    maxRetries: FS_RM_MAX_RETRIES,
    retryDelay: FS_RM_RETRY_DELAY_MS,
  });
}

/**
 * Переименование файла или каталога с повторами на Windows-блокировках.
 *
 * `renameSync` поверх цели, которую в этот момент держит антивирус, индексатор
 * или watcher LSP-сервера, падает EPERM/EBUSY/EACCES/ENOTEMPTY. Для временного
 * файла атомарной записи это выглядит как обрыв мутации после уже созданных
 * файлов, поэтому повтор здесь обязателен. Ошибки ФС, не связанные с занятостью
 * (ENOENT и т.п.), пробрасываются сразу, без задержки.
 */
export const FS_RENAME_MAX_RETRIES = 4;
export const FS_RENAME_RETRY_DELAY_MS = 20;

const TRANSIENT_FS_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']);

function isRetryableFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' && TRANSIENT_FS_ERROR_CODES.has(code);
}

function sleepSync(delayMs: number): void {
  // Синхронный примитив записи не может ждать через Promise; короткий Atomics.wait
  // не крутит CPU, пока антивирус/индексатор отпускает файл.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
}

export function renamePathWithRetries(oldPath: string, newPath: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(oldPath, newPath);
      return;
    } catch (error) {
      if (!isRetryableFsError(error) || attempt >= FS_RENAME_MAX_RETRIES) {
        throw error;
      }
      sleepSync(FS_RENAME_RETRY_DELAY_MS * 2 ** attempt);
    }
  }
}

/**
 * Код ошибки ФС ('EPERM') вместо message: в message Node путь приходит в неверной кодировке
 * (`\\?\c:\Ïðîåêòû\…`), поэтому вызывающий подставляет свой путь. Error без строкового
 * code — message; не-Error — String().
 */
export function describeFsError(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return typeof code === 'string' ? code : error.message;
  }
  return String(error);
}
