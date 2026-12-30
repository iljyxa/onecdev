import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { once } from 'events';
import { createHash } from 'crypto';
import { DebugSessionRegistry } from '../../infra/debug/DebugSessionRegistry';
import { acquireDebugTargetLease } from '../../infra/debug/DebugTargetLease';
import type { DbTarget } from '../../infra/environment/DbLaunchContext';
import { pathKey } from '../../infra/fs/PathKey';

const signal = () => new AbortController().signal;

suite('Аренда сеанса отладки BSL', () => {
  let root: string;
  let store: string;
  let target: DbTarget;
  let registry: DebugSessionRegistry;

  setup(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'onecdev-debug-session-')));
    store = path.join(root, 'sessions');
    const base = path.join(root, 'db');
    await fs.mkdir(base);
    target = { kind: 'file', path: base };
    registry = new DebugSessionRegistry(store, 40);
  });
  teardown(async () => { await registry.closeAll(); await fs.rm(root, { force: true, recursive: true }); });

  test('состояния, служебный каталог, повторное завершение и новая аренда', async () => {
    const lease = await registry.acquire('a', target, signal());
    assert.strictEqual(registry.get('a'), lease);
    assert.strictEqual(lease.state, 'preparing');
    assert.ok(lease.cwd.startsWith(store + path.sep));
    if (process.platform !== 'win32') { assert.strictEqual((await fs.stat(lease.cwd)).mode & 0o777, 0o700); }
    lease.registerStop(() => Promise.resolve());
    assert.strictEqual(lease.state, 'starting');
    lease.markRunning();
    assert.strictEqual(lease.state, 'running');
    await fs.writeFile(path.join(lease.cwd, 'owned'), '');
    await Promise.all([lease.close(), lease.close()]);
    assert.strictEqual(lease.state, 'closed');
    assert.strictEqual(registry.get('a'), undefined);
    await assert.rejects(fs.stat(lease.cwd), { code: 'ENOENT' });
    const other = await registry.acquire('a', target, signal());
    assert.notStrictEqual(other.cwd, lease.cwd);
    await other.close();
  });

  test('ошибка файловой системы при освобождении оставляет возможность повторить завершение', async function () {
    // Подмена каталога аренды файлом даёт ENOTDIR при rmdir только на POSIX:
    // Windows для rmdir(file) отдаёт ENOENT, который removeEmptyLock считает успехом.
    if (process.platform === 'win32') { this.skip(); }
    const lease = await registry.acquire('a', target, signal());
    const lock = path.dirname(lease.cwd);
    const backup = lock + '.backup';
    await fs.rename(lock, backup);
    await fs.writeFile(lock, 'объект вместо каталога');
    try {
      await assert.rejects(lease.close());
      assert.strictEqual(lease.state, 'closing');
      assert.strictEqual(registry.get('a'), lease);
    } finally {
      await fs.unlink(lock);
      await fs.rename(backup, lock);
    }
    await lease.close();
    await lease.close();
    assert.strictEqual(lease.state, 'closed');
    assert.strictEqual(registry.get('a'), undefined);
  });

  test('конкурентные окна и алиас цели не получают вторую аренду', async () => {
    const other = new DebugSessionRegistry(store);
    assert.strictEqual(target.kind, 'file');
    const alias = path.join(root, 'alias');
    await fs.symlink(target.path, alias, 'junction');
    const [first, second] = await Promise.allSettled([registry.acquire('a', target, signal()), other.acquire('b', { kind: 'file', path: alias }, signal())]);
    const successes = [first, second].filter(item => item.status === 'fulfilled');
    assert.strictEqual(successes.length, 1);
    const lease = successes[0].value;
    assert.ok([first, second].some(item => item.status === 'rejected' && String(item.reason).includes('занята')));
    await lease.close();
    await other.closeAll();
  });

  test('аренда между независимыми процессами, повтор после завершения', async () => {
    assert.strictEqual(target.kind, 'file');
    const modulePath = path.resolve(__dirname, '../../infra/debug/DebugSessionRegistry.js');
    const child = spawn(process.execPath, ['-e', `
      const [modulePath, root, db] = process.argv.slice(1);
      const { DebugSessionRegistry } = require(modulePath);
      const registry = new DebugSessionRegistry(root);
      registry.acquire('child', { kind: 'file', path: db }, new AbortController().signal).then(() => {
        process.stdout.write('ready');
        process.stdin.resume();
        process.stdin.once('end', () => registry.closeAll());
      }).catch(() => { process.exitCode = 1; });
    `, modulePath, store, target.path], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    const exit = once(child, 'exit');
    try {
      const message = await Promise.race([once(child.stdout, 'data'), exit]);
      assert.strictEqual(String(message[0]), 'ready');
      await assert.rejects(registry.acquire('a', target, signal()), /занята/);
    } finally { child.stdin.end(); await exit; }
    const lease = await registry.acquire('a', target, signal());
    await lease.close();
  });

  test('две разные базы имеют независимые аренды, id внутри окна уникален', async () => {
    const another = path.join(root, 'db2');
    await fs.mkdir(another);
    const first = await registry.acquire('a', target, signal());
    await assert.rejects(registry.acquire('a', { kind: 'file', path: another }, signal()), /идентификатор/i);
    const second = await registry.acquire('b', { kind: 'file', path: another }, signal());
    assert.notStrictEqual(first.cwd, second.cwd);
  });

  test('отмена перед захватом и в начале асинхронного захвата не оставляет ресурсы', async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(registry.acquire('a', target, controller.signal), /отмен/);
    const pending = new AbortController();
    const acquisition = registry.acquire('b', target, pending.signal);
    pending.abort();
    await assert.rejects(acquisition, /отмен/);
    const lease = await registry.acquire('a', target, signal());
    await lease.close();
  });

  test('отмена после публикации каталога освобождает только что полученную аренду', async () => {
    assert.strictEqual(target.kind, 'file');
    const controller = new AbortController();
    // Отменяем после реального захвата каталога, до проверки результата в реестре.
    // Явная граница операции исключает гонку между наблюдением ФС и завершением rename.
    registry = new DebugSessionRegistry(store, 40, async (storage, key) => {
      const lock = await acquireDebugTargetLease(storage, key);
      controller.abort();
      return lock;
    });
    await assert.rejects(registry.acquire('a', target, controller.signal), /отмен/);
    assert.deepStrictEqual(await fs.readdir(store), []);
    const lease = await registry.acquire('a', target, signal());
    await lease.close();
  });

  test('сбой очистки отменённого захвата сохраняет аренду до успешного closeAll', async function () {
    // Как и выше: ошибка освобождения через файл вместо каталога воспроизводится только на POSIX.
    if (process.platform === 'win32') { this.skip(); }
    const controller = new AbortController();
    let lockPath: string | undefined;
    registry = new DebugSessionRegistry(store, 40, async (storage, key) => {
      const lock = await acquireDebugTargetLease(storage, key);
      lockPath = path.dirname(lock.cwd);
      // Реальная ошибка ФС между публикацией аренды и её освобождением.
      await fs.rename(lockPath, lockPath + '.backup');
      await fs.writeFile(lockPath, 'объект вместо каталога');
      controller.abort();
      return lock;
    });
    try {
      await assert.rejects(registry.acquire('a', target, controller.signal));
      assert.strictEqual(registry.get('a')?.state, 'closing');
      await assert.rejects(registry.closeAll());
      assert.strictEqual(registry.get('a')?.state, 'closing');
    } finally {
      assert.ok(lockPath);
      await fs.unlink(lockPath);
      await fs.rename(lockPath + '.backup', lockPath);
    }
    await registry.closeAll();
    assert.strictEqual(registry.get('a'), undefined);
    assert.deepStrictEqual(await fs.readdir(store), []);
    const other = new DebugSessionRegistry(store);
    const lease = await other.acquire('b', target, signal());
    await lease.close();
  });

  test('closeAll завершает собственный процесс, не затрагивая чужой', async () => {
    const owned = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    const foreign = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    const exit = once(owned, 'exit');
    const foreignExit = once(foreign, 'exit');
    try {
      const lease = await registry.acquire('a', target, signal());
      lease.registerStop(async () => { owned.kill(); await exit; });
      lease.markRunning();
      await registry.closeAll();
      assert.strictEqual(lease.state, 'closed');
      assert.strictEqual(foreign.exitCode, null);
      assert.strictEqual(foreign.signalCode, null);
      await assert.rejects(registry.acquire('b', target, signal()), /закрыт/);
    } finally { owned.kill(); foreign.kill(); await Promise.all([exit, foreignExit]); }
  });

  test('таймаут остановки сохраняет аренду до подтверждения завершения', async () => {
    const lease = await registry.acquire('a', target, signal());
    lease.registerStop(() => new Promise(() => undefined));
    await assert.rejects(registry.closeAll(), /ожидания/);
    assert.ok(await fs.stat(lease.cwd));
    const other = new DebugSessionRegistry(store);
    await assert.rejects(other.acquire('b', target, signal()), /занята/);
    await lease.close();
    const next = await other.acquire('b', target, signal());
    await next.close();
    await other.closeAll();
  });

  test('отказ подготовки и некорректная серверная цель не блокируют следующую попытку', async () => {
    await assert.rejects(registry.acquire('a', { kind: 'file', path: path.join(root, 'missing') }, signal()), /баз/);
    await assert.rejects(registry.acquire('a', { kind: 'server', server: 'bad host', ref: 'db' }, signal()), /баз/);
    const lease = await registry.acquire('a', target, signal());
    await lease.close();
  });

  test('серверная база арендуется по канонической цели и блокирует алиасы регистра', async () => {
    const first = await registry.acquire('a', { kind: 'server', server: 'srv', ref: 'Base' }, signal());
    await assert.rejects(registry.acquire('b', { kind: 'server', server: 'SRV', ref: 'base' }, signal()), /занята/);
    const second = await registry.acquire('c', { kind: 'server', server: 'srv', ref: 'other' }, signal());
    assert.notStrictEqual(first.cwd, second.cwd);
    await first.close();
    await second.close();
    const again = await registry.acquire('d', { kind: 'server', server: 'srv', ref: 'base' }, signal());
    await again.close();
  });


  test('отмена при закрытии окна до получения аренды', async () => {
    const pending = registry.acquire('a', target, signal());
    const closed = registry.closeAll();
    await assert.rejects(pending, /закрыт/);
    await closed;
    const other = new DebugSessionRegistry(store);
    const lease = await other.acquire('b', target, signal());
    await lease.close();
    await other.closeAll();
  });

  test('ошибка остановки не раскрывает детали, сохраняет аренду и допускает повтор', async () => {
    const lease = await registry.acquire('a', target, signal());
    let stops = 0;
    lease.registerStop(() => ++stops === 1 ? Promise.reject(new Error('password=secret')) : Promise.resolve());
    assert.throws(() => lease.registerStop(() => Promise.resolve()), /запуск/);
    await assert.rejects(registry.closeAll(), (error: Error) => {
      assert.match(error.message, /завершить процесс/);
      assert.ok(!error.message.includes('secret'));
      return true;
    });
    assert.strictEqual(lease.state, 'closing');
    lease.markRunning();
    assert.strictEqual(lease.state, 'closing');
    await registry.closeAll();
    assert.strictEqual(lease.state, 'closed');
    assert.strictEqual(stops, 2);
  });

  test('удаляет служебный каталог завершившегося владельца при повторной аренде', async () => {
    assert.strictEqual(target.kind, 'file');
    const child = spawn(process.execPath, ['-e', ''], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    const pid = child.pid;
    await once(child, 'exit');
    assert.ok(pid);
    const key = createHash('sha256').update(pathKey(target.path)).digest('hex');
    const abandoned = path.join(store, key, `session-${String(pid)}-00000000-0000-4000-8000-000000000000`);
    await fs.mkdir(abandoned, { recursive: true });
    await fs.writeFile(path.join(abandoned, 'owned'), '');
    const preparation = path.join(store, `${key}.session-${String(pid)}-00000000-0000-4000-8000-000000000001`);
    await fs.mkdir(preparation);
    await fs.writeFile(path.join(preparation, 'owned'), '');
    const lease = await registry.acquire('a', target, signal());
    await assert.rejects(fs.stat(abandoned), { code: 'ENOENT' });
    await assert.rejects(fs.stat(preparation), { code: 'ENOENT' });
    await lease.close();
  });
});
