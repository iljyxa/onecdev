import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import * as net from 'net';
import { once } from 'events';
import { buildAdapterConfiguration } from '../../infra/debug/AdapterConfiguration';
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
    const accidental = { ...context, password: 'secret', debugServerPort: 9999, trace: true };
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

  test('принимает тонкий клиент, отсутствие расширений и не выбирает LATEST', async () => {
    context.executable = path.join(bin, `1cv8c${suffix}`);
    await fs.mkdir(path.join(platformPath, '9.9.9.9'));
    const result = await buildAdapterConfiguration(context, { ...sources, cfeRoots: [] });
    assert.strictEqual(result.platformVersion, '8.3.27.2342');
    assert.deepStrictEqual(result.extensions, []);
  });

  test('отвергает серверную ИБ до подключения к внешней цели', async () => {
    const server = net.createServer(() => assert.fail('Отладчик обратился к чужому серверу'));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      await assert.rejects(buildAdapterConfiguration({ ...context, target: { kind: 'server', server: `127.0.0.1:${String(address.port)}`, ref: 'db' } }, sources), /файлов/);
      assert.ok(server.listening);
    } finally {
      server.close();
      await once(server, 'close');
    }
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
  });

  test('отвергает недоступный корень исходников', async () => {
    await assert.rejects(buildAdapterConfiguration(context, { ...sources, cfeRoots: [path.join(root, 'missing')] }), /исходник/);
    await assert.rejects(buildAdapterConfiguration(context, { ...sources, cfRoot: 'relative' }), /исходник/);
  });
});
