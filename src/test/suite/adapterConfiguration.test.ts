import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { buildAdapterConfiguration, resolveDebugTarget } from '../../infra/debug/AdapterConfiguration';
import type { DbLaunchContext } from '../../infra/environment/DbLaunchContext';
import type { DebugSources } from '../../infra/debug/DebugSources';

suite('Конфигурация адаптера BSL', () => {
  let root: string;
  let context: DbLaunchContext;
  let sources: DebugSources;
  let platformPath: string;
  let bin: string;
  const suffix = process.platform === 'win32' ? '.exe' : '';

  setup(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'onecdev-debug-config-')));
    platformPath = path.join(root, 'Платформа 1С');
    const version = path.join(platformPath, '8.3.27.2342');
    bin = process.platform === 'win32' ? path.join(version, 'bin') : version;
    const db = path.join(root, 'Моя база');
    sources = { cfRoot: path.join(root, 'CF'), cfeRoots: [path.join(root, 'CFE')] };
    await Promise.all([bin, db, sources.cfRoot, ...sources.cfeRoots].map(dir => fs.mkdir(dir, { recursive: true })));
    for (const name of ['1cv8', '1cv8c', 'dbgs']) {
      await fs.writeFile(path.join(bin, name + suffix), '', { mode: 0o700 });
    }
    context = { target: { kind: 'file', path: db }, executable: path.join(bin, `1cv8${suffix}`), userName: 'Пользователь' };
  });
  teardown(async () => { await fs.rm(root, { force: true, recursive: true }); });

  test('переводит проверенный launch с пробелами и кириллицей без аутентификации', async () => {
    const accidental = { ...context, password: 'secret', debugServerPort: 9999, debugServer: { host: 'evil', port: 9999 }, trace: true };
    assert.deepStrictEqual(await buildAdapterConfiguration(accidental, sources), {
      request: 'launch',
      connectionString: `/F${path.join(root, 'Моя база')}`,
      rootProject: sources.cfRoot,
      extensions: [...sources.cfeRoots],
      platformPath,
      platformVersion: '8.3.27.2342',
      debugServerHost: '127.0.0.1',
      autoAttachTypes: ['ManagedClient', 'Server'],
    });
  });

  test('строит launch серверной ИБ с канонической /S и адресом сервера отладки', async () => {
    const base = { ...context, target: { kind: 'server' as const, server: 'srv:1541', ref: 'МояБаза' } };
    assert.deepStrictEqual(await buildAdapterConfiguration(base, sources), {
      request: 'launch',
      connectionString: '/Ssrv:1541\\МояБаза',
      rootProject: sources.cfRoot,
      extensions: [...sources.cfeRoots],
      platformPath,
      platformVersion: '8.3.27.2342',
      debugServerHost: 'srv',
      debugServerPort: 1550,
      autoAttachTypes: ['ManagedClient', 'Server'],
    });
    const override = await buildAdapterConfiguration({ ...base, debugServer: { host: 'debug.local', port: 1600 } }, sources);
    assert.strictEqual(override.debugServerHost, 'debug.local');
    assert.strictEqual(override.debugServerPort, 1600);
    assert.deepStrictEqual(await resolveDebugTarget({ kind: 'server', server: 'srv', ref: 'base' }), {
      connectionString: '/Ssrv\\base',
      identity: 'server\nsrv\nbase',
      debugServerHost: 'srv',
      debugServerPort: 1550,
    });
    assert.strictEqual((await resolveDebugTarget({ kind: 'server', server: '[::1]:1541', ref: 'base' })).debugServerHost, '[::1]');
    assert.strictEqual((await resolveDebugTarget({ kind: 'server', server: '[::1]', ref: 'base' })).debugServerHost, '[::1]');
    assert.strictEqual((await resolveDebugTarget({ kind: 'server', server: 'srv', ref: 'base' }, { port: 1650 })).debugServerPort, 1650);
  });

  test('отвергает некорректные параметры серверной ИБ и сервера отладки', async () => {
    const invalidTargets = [
      { kind: 'server' as const, server: '', ref: 'db' },
      { kind: 'server' as const, server: ' srv', ref: 'db' },
      { kind: 'server' as const, server: 'srv ', ref: 'db' },
      { kind: 'server' as const, server: 'bad host', ref: 'db' },
      { kind: 'server' as const, server: 'srv:0', ref: 'db' },
      { kind: 'server' as const, server: 'srv:65536', ref: 'db' },
      { kind: 'server' as const, server: 'srv:abc', ref: 'db' },
      { kind: 'server' as const, server: 'srv:1:2', ref: 'db' },
      { kind: 'server' as const, server: '[::1]:0', ref: 'db' },
      { kind: 'server' as const, server: 'srv\\x', ref: 'db' },
      { kind: 'server' as const, server: 'srv/x', ref: 'db' },
      { kind: 'server' as const, server: '"srv"', ref: 'db' },
      { kind: 'server' as const, server: 'srv\n', ref: 'db' },
      { kind: 'server' as const, server: 'srv', ref: '' },
      { kind: 'server' as const, server: 'srv', ref: ' bad' },
      { kind: 'server' as const, server: 'srv', ref: 'bad ' },
      { kind: 'server' as const, server: 'srv', ref: 'a\\b' },
      { kind: 'server' as const, server: 'srv', ref: 'a/b' },
      { kind: 'server' as const, server: 'srv', ref: 'a"b' },
      { kind: 'server' as const, server: 'srv', ref: 'a\nb' },
    ];
    for (const target of invalidTargets) {
      await assert.rejects(buildAdapterConfiguration({ ...context, target }, sources), (error: Error) => {
        assert.match(error.message, /серверной баз/);
        assert.ok(!error.message.includes('secret'));
        return true;
      });
    }
    await assert.rejects(buildAdapterConfiguration({ ...context, target: { kind: 'server', server: 'srv', ref: 'db' }, debugServer: { host: 'bad host' } }, sources), /серверной баз/);
    await assert.rejects(resolveDebugTarget({ kind: 'server', server: 'srv', ref: 'db' }, { port: 0 }), /серверной баз/);
  });

  test('принимает тонкий клиент, отсутствие расширений и не выбирает LATEST', async () => {
    context.executable = path.join(bin, `1cv8c${suffix}`);
    await fs.mkdir(path.join(platformPath, '9.9.9.9'));
    const result = await buildAdapterConfiguration(context, { ...sources, cfeRoots: [] });
    assert.strictEqual(result.platformVersion, '8.3.27.2342');
    assert.deepStrictEqual(result.extensions, []);
  });

  test('отвергает несуществующую, относительную базу, файл и кавычки без раскрытия секрета', async () => {
    const file = path.join(root, 'not-db');
    await fs.writeFile(file, '');
    for (const candidate of ['relative', path.join(root, 'missing'), file, `${root}/"/Psecret`]) {
      await assert.rejects(buildAdapterConfiguration({ ...context, target: { kind: 'file', path: candidate } }, sources), (error: Error) => {
        assert.match(error.message, /баз/);
        assert.ok(!error.message.includes('secret'));
        return true;
      });
    }
  });

  test('отвергает непроверенную структуру установки и неполный комплект платформы', async () => {
    await fs.writeFile(path.join(root, `1cv8${suffix}`), '');
    await assert.rejects(buildAdapterConfiguration({ ...context, executable: path.join(root, `1cv8${suffix}`) }, sources), /платформ/);
    await fs.rm(path.join(bin, `dbgs${suffix}`));
    await assert.rejects(buildAdapterConfiguration(context, sources), /платформ/);
    const server = await buildAdapterConfiguration({ ...context, target: { kind: 'server', server: 'srv', ref: 'db' } }, sources);
    assert.strictEqual(server.connectionString, '/Ssrv\\db');
  });

  test('отвергает недоступный корень исходников', async () => {
    await assert.rejects(buildAdapterConfiguration(context, { ...sources, cfeRoots: [path.join(root, 'missing')] }), /исходник/);
    await assert.rejects(buildAdapterConfiguration(context, { ...sources, cfRoot: 'relative' }), /исходник/);
  });
});

suite('Конфигурация адаптера BSL: границы пути', () => {
  let root: string;
  let sources: DebugSources;
  let target: DbLaunchContext['target'];
  setup(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'onecdev-debug-platform-')));
    sources = { cfRoot: root, cfeRoots: [] };
    target = { kind: 'file', path: root };
  });
  teardown(async () => { await fs.rm(root, { force: true, recursive: true }); });

  test('проверяет Windows-структуру и исполняемые файлы', async () => {
    // Реальные временные файлы имитируют раскладку установленной Windows-платформы.
    const version = path.join(root, '8.3.27.2342');
    const bin = path.join(version, 'bin');
    await fs.mkdir(bin, { recursive: true });
    const executable = path.join(bin, '1cv8.exe');
    for (const name of ['1cv8.exe', '1cv8c.exe', 'dbgs.exe']) {
      await fs.writeFile(path.join(bin, name), '', { mode: 0o700 });
    }
    const context = { target, executable, userName: '' };
    const config = await buildAdapterConfiguration(context, sources, 'win32');
    assert.strictEqual(config.platformPath, root);
    assert.strictEqual(config.platformVersion, '8.3.27.2342');
    const wrongBin = path.join(version, 'not-bin');
    await fs.rename(bin, wrongBin);
    await assert.rejects(buildAdapterConfiguration({ ...context, executable: path.join(wrongBin, '1cv8.exe') }, sources, 'win32'), /платформ/);
    await fs.rename(wrongBin, bin);
    await fs.rm(executable);
    await fs.mkdir(executable);
    await assert.rejects(buildAdapterConfiguration(context, sources, 'win32'), /платформ/);
    await fs.rm(executable, { recursive: true });
    await fs.writeFile(executable, '', { mode: 0o700 });
    await fs.rm(path.join(bin, 'dbgs.exe'));
    await fs.mkdir(path.join(bin, 'dbgs.exe'));
    await assert.rejects(buildAdapterConfiguration(context, sources, 'win32'), /платформ/);
    await assert.rejects(buildAdapterConfiguration({ ...context, executable: '1cv8.exe' }, sources, 'win32'), /платформ/);
    const wrong = path.join(bin, 'app.exe');
    await fs.writeFile(wrong, '', { mode: 0o700 });
    await assert.rejects(buildAdapterConfiguration({ ...context, executable: wrong }, sources, 'win32'), /платформ/);
  });

  test('не принимает опасные имена после разрешения ссылок', async function () {
    if (process.platform === 'win32') { this.skip(); }
    for (const name of ['bad"', 'bad ', 'bad\\']) {
      const directory = path.join(root, name);
      await fs.mkdir(directory);
      const link = path.join(root, 'alias');
      await fs.symlink(directory, link);
      await assert.rejects(buildAdapterConfiguration({ target: { kind: 'file', path: link }, executable: '', userName: '' }, sources), /баз/);
      await fs.unlink(link);
    }
  });
});
