import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { spawn } from 'child_process';
import { once } from 'events';
import { randomUUID } from 'crypto';
import { acquireDebugTargetLease, removeAbandonedLock, removeEmptyLock } from '../../infra/debug/DebugTargetLease';
import { acquireAdapterLock, clearDeadAdapterOwner } from '../../infra/debug/AdapterInstallLock';

suite('Границы файловых аренд отладчика', () => {
  let root: string;
  let lock: string;
  const signal = () => new AbortController().signal;
  setup(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'onecdev-debug-lease-bounds-'));
    lock = path.join(root, 'target');
  });
  teardown(async () => { await fs.rm(root, { recursive: true, force: true }); });

  test('удаление пустой аренды сохраняет чужой непустой каталог и допускает отсутствие', async () => {
    await removeEmptyLock(lock);
    await fs.mkdir(lock);
    await fs.writeFile(path.join(lock, 'marker'), 'occupied');
    await removeEmptyLock(lock);
    assert.deepStrictEqual(await fs.readdir(lock), ['marker']);
    // На Windows rmdir по пути с файлом-родителем возвращает ENOENT, который
    // removeEmptyLock штатно проглатывает; ENOTDIR есть только на POSIX.
    if (process.platform !== 'win32') {
      await assert.rejects(removeEmptyLock(path.join(lock, 'marker', 'child')), /ENOTDIR|ENOENT/);
    }
  });

  test('некорректная цель не считается бесхозной и не удаляется', async () => {
    assert.strictEqual(await removeAbandonedLock(lock), true);
    await fs.writeFile(lock, 'occupied');
    assert.strictEqual(await removeAbandonedLock(lock), false);
    // lstat ребёнка файла на Windows даёт ENOENT (аренда считается отсутствующей),
    // ENOTDIR с отказом — только на POSIX.
    if (process.platform !== 'win32') {
      await assert.rejects(removeAbandonedLock(path.join(lock, 'child')), /ENOTDIR/);
    }
    if (process.platform === 'win32') {
      // MoveFileEx заменяет существующий файл каталогом, поэтому отказа по файлу нет.
      const lease = await acquireDebugTargetLease(root, 'target');
      await lease.release();
    } else {
      await assert.rejects(acquireDebugTargetLease(root, 'target'));
      assert.strictEqual(await fs.readFile(lock, 'utf8'), 'occupied');
      await fs.rm(lock);
    }
    await fs.mkdir(lock);
    await fs.writeFile(path.join(lock, 'foreign'), 'occupied');
    await assert.rejects(acquireDebugTargetLease(root, 'target'), /занят/);
    assert.deepStrictEqual(await fs.readdir(lock), ['foreign']);
  });

  test('восстанавливает аренду завершившегося процесса, сохраняет живого и чужие файлы', async () => {
    const child = spawn(process.execPath, ['-e', ''], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    const departed = child.pid;
    await once(child, 'exit');
    assert.ok(departed);
    const old = `session-${String(departed)}-${randomUUID()}`;
    const live = `session-${String(process.pid)}-${randomUUID()}`;
    await fs.mkdir(path.join(lock, old), { recursive: true });
    await fs.mkdir(`${lock}.${old}`);
    await fs.mkdir(`${lock}.${live}`);
    await fs.mkdir(`${lock}.foreign`);
    await fs.writeFile(`${lock}.file`, 'foreign');
    const lease = await acquireDebugTargetLease(root, 'target');
    await assert.rejects(fs.stat(`${lock}.${old}`), /ENOENT/);
    for (const preserved of [`${lock}.${live}`, `${lock}.foreign`, `${lock}.file`]) {
      await fs.stat(preserved);
    }
    assert.deepStrictEqual(await fs.readdir(lock), [path.basename(lease.cwd)]);
    await assert.rejects(acquireDebugTargetLease(root, 'target'), /занят/);
    await lease.release();
    await assert.rejects(fs.stat(lock), /ENOENT/);
  });

  test('блокировка установщика обрабатывает отсутствие, неверный тип, срок ожидания и отмену', async () => {
    await clearDeadAdapterOwner(lock);
    await fs.writeFile(lock, 'occupied');
    await assert.rejects(clearDeadAdapterOwner(lock), /Некорректная/);
    if (process.platform === 'win32') {
      // MoveFileEx на Windows заменяет файл каталогом, поэтому первого отказа нет.
      const release = await acquireAdapterLock(lock, signal());
      await release();
    } else {
      await assert.rejects(acquireAdapterLock(lock, signal()));
    }
    await fs.rm(lock, { recursive: true, force: true });
    await fs.mkdir(lock);
    for (const name of ['wrong-owner', '0-invalid', `${String(process.pid)}-abcd`]) {
      await fs.writeFile(path.join(lock, name), '');
      await assert.rejects(acquireAdapterLock(lock, signal(), 0), /Время ожидания/);
      assert.deepStrictEqual(await fs.readdir(lock), [name]);
      await fs.unlink(path.join(lock, name));
    }
    await clearDeadAdapterOwner(lock);
    await assert.rejects(fs.stat(lock), /ENOENT/);
    const cancel = new AbortController();
    cancel.abort();
    await assert.rejects(acquireAdapterLock(lock, cancel.signal), /отмен/);
  });
});
