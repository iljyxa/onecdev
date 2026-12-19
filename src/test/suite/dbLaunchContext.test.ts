import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveV8ExecutablePath } from '../../infra/process/OnecPlatform';
import { readDbLaunchContext } from '../../infra/environment/DbLaunchContext';

suite('DbLaunchContext', () => {
  let root: string;
  let executable: string;
  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'db-launch-'));
    executable = path.join(root, process.platform === 'win32' ? '1cv8.exe' : '1cv8');
    fs.writeFileSync(executable, '');
  });
  teardown(() => fs.rmSync(root, { recursive: true, force: true }));

  function write(connection: string, file = path.join(root, 'env.json')): string {
    const raw = '\uFEFF' + JSON.stringify({default: {'--ibconnection': connection, '--path': executable, '--db-user': 'Админ', '--db-pwd': 'secret'}});
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, raw);
    return raw;
  }

  test('отсутствие профиля не создаёт файлы', async () => {
    assert.strictEqual(await readDbLaunchContext(root), undefined);
    assert.deepStrictEqual(fs.readdirSync(root), [path.basename(executable)]);
  });

  test('приоритет корня, BOM, пробелы, пароль не передаётся, env не меняется', async () => {
    write('/Sserver/base', path.join(root, 'example', 'env.json'));
    const base = path.join(root, 'моя база');
    const raw = write(`/F"${base}"`);
    assert.deepStrictEqual(await readDbLaunchContext(root), {target: {kind: 'file', path: base}, userName: 'Админ', executable});
    assert.strictEqual(fs.readFileSync(path.join(root, 'env.json'), 'utf8'), raw);
  });

  test('серверная база из example/env.json, внешние кавычки', async () => {
    write('"/Sserver/base"', path.join(root, 'example', 'env.json'));
    assert.deepStrictEqual(await readDbLaunchContext(root), {target: {kind: 'server', server: 'server', ref: 'base'}, userName: 'Админ', executable});
  });

  test('относительный путь базы разрешается от workspace, а не от каталога адаптера', async () => {
    write('/Fбаза');
    const context = await readDbLaunchContext(root);
    assert.deepStrictEqual(context?.target, {kind: 'file', path: path.join(root, 'база')});
  });

  test('точный путь платформы имеет приоритет над версией', async () => {
    const env = path.join(root, 'env.json');
    const defaults = {'--ibconnection': '/Sserver/base', '--v8version': '0.0.0.0'};
    fs.writeFileSync(env, JSON.stringify({default: {...defaults, '--path': executable}}));
    assert.deepStrictEqual(await readDbLaunchContext(root), {target: {kind: 'server', server: 'server', ref: 'base'}, userName: '', executable});
    fs.writeFileSync(env, JSON.stringify({default: defaults}));
    await assert.rejects(readDbLaunchContext(root), /0\.0\.0\.0/);
  });

  test('без явного пути и версии сохраняется автоматический поиск платформы', async () => {
    fs.writeFileSync(path.join(root, 'env.json'), JSON.stringify({default: {'--ibconnection': '/Sserver/base'}}));
    let expected: string;
    try { expected = resolveV8ExecutablePath(''); }
    catch (error) {
      await assert.rejects(readDbLaunchContext(root), { message: (error as Error).message });
      return;
    }
    assert.equal((await readDbLaunchContext(root))?.executable, expected);
  });

  test('некорректный профиль не приводит к fallback и не раскрывает данные', async () => {
    write('/Sserver/base', path.join(root, 'example', 'env.json'));
    fs.writeFileSync(path.join(root, 'env.json'), '{secret');
    await assert.rejects(readDbLaunchContext(root), (error: Error) => error.message.includes('env.json') && !error.message.includes('secret'));
    for (const value of ['/Sserver/', '/F', 'secret']) {
      write(value);
      await assert.rejects(readDbLaunchContext(root), /ibconnection/);
    }
    fs.writeFileSync(path.join(root, 'env.json'), '{}');
    await assert.rejects(readDbLaunchContext(root), /ibconnection/);
    fs.writeFileSync(path.join(root, 'env.json'), '{"default": []}');
    await assert.rejects(readDbLaunchContext(root), /default/);
    fs.rmSync(path.join(root, 'env.json'));
    fs.mkdirSync(path.join(root, 'env.json'));
    await assert.rejects(readDbLaunchContext(root), /прочитать env.json/);
  });
});
