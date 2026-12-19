import * as fs from 'fs/promises';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { setTimeout as delay } from 'timers/promises';
import { checkAbort } from './AdapterArchive';
import { removeEmptyLock } from './DebugTargetLease';

const WAIT_MS = 100;
const LOCK_TIMEOUT_MS = 180000;

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }

export async function clearDeadAdapterOwner(lock: string): Promise<void> {
  let names: string[];
  try {
    if (!(await fs.lstat(lock)).isDirectory()) { throw new Error('Некорректная блокировка кэша адаптера'); }
    names = await fs.readdir(lock);
  } catch (error) { if (missing(error)) { return; } throw error; }
  for (const name of names) {
    const owner = /^(\d+)-[a-f0-9-]+$/.exec(name);
    if (!owner || Number(owner[1]) < 1 || processAlive(Number(owner[1]))) { return; }
    // Удаляем только уникальный маркер завершившегося процесса. Новый владелец
    // публикует уже непустой каталог, поэтому его нельзя удалить через rmdir.
    await fs.rm(path.join(lock, name), { force: true });
  }
  await removeEmptyLock(lock);
}

export async function acquireAdapterLock(lock: string, signal: AbortSignal, timeoutMs = LOCK_TIMEOUT_MS): Promise<() => Promise<void>> {
  const owner = `${String(process.pid)}-${randomUUID()}`;
  const temporary = `${lock}.${owner}`;
  await fs.mkdir(temporary, { mode: 0o700 });
  try {
    await fs.writeFile(path.join(temporary, owner), '', { flag: 'wx', mode: 0o600 });
    const timeout = Date.now() + timeoutMs;
    for (;;) {
      checkAbort(signal);
      try {
        await fs.rename(temporary, lock);
        return async () => {
          await fs.unlink(path.join(lock, owner));
          await removeEmptyLock(lock);
        };
      } catch (error) {
        if (!new Set<unknown>(['ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES']).has((error as NodeJS.ErrnoException).code)) { throw error; }
        await clearDeadAdapterOwner(lock);
      }
      if (Date.now() >= timeout) { throw new Error('Время ожидания установки адаптера истекло'); }
      await delay(WAIT_MS, undefined, { signal });
    }
  } finally { await fs.rm(temporary, { force: true, recursive: true }); }
}
