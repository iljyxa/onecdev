import * as fs from 'fs/promises';
import * as path from 'path';
import { randomUUID } from 'crypto';

interface DirectoryLease {
  cwd: string;
  release(): Promise<void>;
}

function code(error: unknown): string | undefined { return (error as NodeJS.ErrnoException).code; }

function ownerPid(owner: string): number | undefined {
  const match = /^session-([1-9]\d*)-[a-f0-9-]{36}$/.exec(owner);
  return match ? Number(match[1]) : undefined;
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return code(error) !== 'ESRCH'; }
}

export async function removeEmptyLock(lock: string): Promise<void> {
  try { await fs.rmdir(lock); }
  catch (error) {
    // Другой процесс мог уже атомарно опубликовать новый непустой каталог.
    if (!new Set<unknown>(['ENOENT', 'ENOTEMPTY', 'EEXIST']).has(code(error))) { throw error; }
  }
}

export async function removeAbandonedLock(lock: string): Promise<boolean> {
  let entries: string[];
  try {
    if (!(await fs.lstat(lock)).isDirectory()) { return false; }
    entries = await fs.readdir(lock);
  } catch (error) { if (code(error) === 'ENOENT') { return true; } throw error; }
  for (const entry of entries) {
    const pid = ownerPid(entry);
    if (!pid || processAlive(pid)) { return false; }
  }
  // Имя владельца уникально, запоздалое удаление не затронет новый сеанс.
  for (const entry of entries) { await fs.rm(path.join(lock, entry), { recursive: true, force: true }); }
  await removeEmptyLock(lock);
  return true;
}

async function clearAbandonedPreparation(root: string, key: string): Promise<void> {
  const prefix = `${key}.`;
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (!entry.name.startsWith(prefix) || !entry.isDirectory()) { continue; }
    const pid = ownerPid(entry.name.slice(prefix.length));
    if (pid && !processAlive(pid)) { await fs.rm(path.join(root, entry.name), { recursive: true, force: true }); }
  }
}

export async function acquireDebugTargetLease(root: string, key: string): Promise<DirectoryLease> {
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  await clearAbandonedPreparation(root, key);
  const lock = path.join(root, key);
  const owner = `session-${String(process.pid)}-${randomUUID()}`;
  const temporary = `${lock}.${owner}`;
  const cwd = path.join(lock, owner);
  try {
    await fs.mkdir(path.join(temporary, owner), { recursive: true, mode: 0o700 });
    // Публикуем непустой каталог целиком. POSIX rename не заменяет чужой
    // непустой каталог, поэтому между двумя окнами побеждает ровно одно.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await fs.rename(temporary, lock);
        return {
          cwd,
          release: async () => {
            await fs.rm(cwd, { force: true, recursive: true });
            await removeEmptyLock(lock);
          },
        };
      } catch (error) {
        if (!new Set<unknown>(['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES']).has(code(error))) { throw error; }
        if (!await removeAbandonedLock(lock)) { break; }
      }
    }
    throw new Error('Целевая база уже занята другим сеансом отладки');
  } finally { await fs.rm(temporary, { force: true, recursive: true }); }
}
