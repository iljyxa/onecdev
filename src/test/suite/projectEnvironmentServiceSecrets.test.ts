import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { SecretStore } from '../../infra/ai/AiSecretStorage';
import type { InstalledOnecPlatform } from '../../infra/process';
import { ProjectEnvironmentService } from '../../infra/environment/ProjectEnvironmentService';
import { ProjectSecretStorage } from '../../infra/environment/ProjectSecretStorage';

/**
 * Системный реестр баз 1С и список установленных платформ — внешние сканы ОС,
 * недоступные в тест-хосте и медленные. Инжектируем детерминированные фейки,
 * чтобы проверять именно S1-логику паролей (реестр содержит нужную базу
 * `any-base-id`, платформы не нужны). Секрет-хранилище — реальный код на Map.
 */
function makeService(
  workspaceRoot: string,
  secrets: ProjectSecretStorage,
  platforms: readonly InstalledOnecPlatform[] = []
): ProjectEnvironmentService {
  return new ProjectEnvironmentService(workspaceRoot, secrets, {
    scanInfoBases: () => ({
      bases: [
        {
          id: 'any-base-id',
          name: 'Тестовая база',
          kind: 'file',
          connection: 'File="/tmp/test-base";',
          sourcePath: '/tmp/ibases.v8i',
        },
        {
          id: 'second-base-id',
          name: 'Вторая база',
          kind: 'file',
          connection: 'File="/tmp/second-base";',
          sourcePath: '/tmp/ibases.v8i',
        },
      ],
      sources: [],
      warnings: [],
    }),
    scanPlatforms: () => [...platforms],
  });
}

/**
 * Фейковый SecretStore на Map — структурный контракт vscode.SecretStorage,
 * реального Extension Host в модульных тестах нет.
 */
function createFakeSecretStore(): SecretStore {
  const map = new Map<string, string>();
  return {
    get: (key: string) => Promise.resolve(map.get(key)),
    store: (key: string, value: string) => {
      map.set(key, value);
      return Promise.resolve();
    },
    delete: (key: string) => {
      map.delete(key);
      return Promise.resolve();
    },
  };
}

// Задача S1: ProjectEnvironmentService.save не должен писать непустой
// --db-pwd в env.json — пароль переезжает в ProjectSecretStorage. Тесты
// фиксируют целевое поведение конструктора (принимает ProjectSecretStorage),
// формата env.json после save и снапшота (dbPasswordSet вместо пароля).
suite('ProjectEnvironmentService — секреты (S1)', () => {
  let workspaceRoot: string;

  setup(() => {
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-project-env-'));
  });

  teardown(() => {
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  });

  function readEnvJson(): Record<string, unknown> {
    const raw = fs.readFileSync(path.join(workspaceRoot, 'env.json'), 'utf-8');
    return JSON.parse(raw) as Record<string, unknown>;
  }

  function writeEnvJson(content: Record<string, unknown>): void {
    fs.mkdirSync(workspaceRoot, { recursive: true });
    fs.writeFileSync(path.join(workspaceRoot, 'env.json'), JSON.stringify(content, null, 2), 'utf-8');
  }

  test('save с паролем не пишет непустой --db-pwd в env.json, пароль уходит в секрет-хранилище', async () => {
    const secretStore = createFakeSecretStore();
    const secrets = new ProjectSecretStorage(secretStore, workspaceRoot);
    const service = makeService(workspaceRoot, secrets);

    await service.save({
      platformPath: '/opt/1C/8.3.20/1cv8',
      baseId: 'any-base-id',
      dbUser: 'Администратор',
      dbPassword: 'my-real-password',
    });

    const env = readEnvJson();
    const defaults = env.default as Record<string, unknown>;
    // Пароль не должен утекать в git вместе с env.json.
    assert.notStrictEqual(defaults['--db-pwd'], 'my-real-password');
    assert.ok(
      defaults['--db-pwd'] === '' || defaults['--db-pwd'] === undefined,
      `--db-pwd должен быть пустым в env.json, получено: ${JSON.stringify(defaults['--db-pwd'])}`
    );

    assert.strictEqual(await secrets.getDbPassword(), 'my-real-password');
  });

  test('снапшот содержит dbPasswordSet:true и не содержит самого пароля', async () => {
    const secretStore = createFakeSecretStore();
    const secrets = new ProjectSecretStorage(secretStore, workspaceRoot);
    const service = makeService(workspaceRoot, secrets);

    await service.save({
      platformPath: '/opt/1C/8.3.20/1cv8',
      baseId: 'any-base-id',
      dbUser: 'Администратор',
      dbPassword: 'my-real-password',
    });

    const snapshot = await service.getSnapshot();
    const settings = snapshot.settings as unknown as Record<string, unknown>;

    assert.strictEqual(settings.dbPasswordSet, true);
    // Реального пароля в снапшоте (который уходит в webview) быть не должно.
    assert.strictEqual(settings.dbPassword, undefined);
    assert.notStrictEqual(JSON.stringify(snapshot).includes('my-real-password'), true);
  });

  test('повторный save с тем же подключением и пустым паролем не стирает ранее сохранённый секрет', async () => {
    const secretStore = createFakeSecretStore();
    const secrets = new ProjectSecretStorage(secretStore, workspaceRoot);
    const service = makeService(workspaceRoot, secrets);

    await service.save({
      platformPath: '/opt/1C/8.3.20/1cv8',
      baseId: 'any-base-id',
      dbUser: 'Администратор',
      dbPassword: 'kept-password',
    });

    // Пользователь пересохраняет настройки, не трогая поле пароля (пустой ввод).
    await service.save({
      platformPath: '/opt/1C/8.3.20/1cv8',
      baseId: 'any-base-id',
      dbUser: 'Администратор',
      dbPassword: '',
    });

    assert.strictEqual(await secrets.getDbPassword(), 'kept-password');
    const snapshot = await service.getSnapshot();
    assert.strictEqual((snapshot.settings as unknown as Record<string, unknown>).dbPasswordSet, true);
  });

  test('save при смене базы или пользователя с пустым паролем сбрасывает сохранённый секрет', async () => {
    const secretStore = createFakeSecretStore();
    const secrets = new ProjectSecretStorage(secretStore, workspaceRoot);
    const service = makeService(workspaceRoot, secrets);

    await service.save({
      platformPath: '/opt/1C/8.3.20/1cv8',
      baseId: 'any-base-id',
      dbUser: 'Администратор',
      dbPassword: 'password-for-old-connection',
    });

    const userChanged = await service.save({
      platformPath: '/opt/1C/8.3.20/1cv8',
      baseId: 'any-base-id',
      dbUser: 'Другой',
      dbPassword: '',
    });
    assert.strictEqual(await secrets.getDbPassword(), undefined);
    assert.strictEqual(userChanged.settings.dbUser, 'Другой');
    assert.strictEqual(userChanged.settings.dbPasswordSet, false);

    await service.save({
      platformPath: '/opt/1C/8.3.20/1cv8',
      baseId: 'any-base-id',
      dbUser: 'Другой',
      dbPassword: 'password-for-first-base',
    });
    const baseChanged = await service.save({
      platformPath: '/opt/1C/8.3.20/1cv8',
      baseId: 'second-base-id',
      dbUser: 'Другой',
      dbPassword: '',
    });
    assert.strictEqual(await secrets.getDbPassword(), undefined);
    assert.strictEqual(baseChanged.settings.ibConnection, 'File="/tmp/second-base";');
    assert.strictEqual(baseChanged.settings.dbPasswordSet, false);
  });

  test('save при ошибке сброса пароля не переключает подключение', async () => {
    const map = new Map<string, string>();
    const secretStore: SecretStore = {
      get: (key: string) => Promise.resolve(map.get(key)),
      store: (key: string, value: string) => {
        map.set(key, value);
        return Promise.resolve();
      },
      delete: () => {
        throw new Error('сбой удаления секрета');
      },
    };
    const secrets = new ProjectSecretStorage(secretStore, workspaceRoot);
    const service = makeService(workspaceRoot, secrets);
    await service.save({
      platformPath: '/opt/1C/8.3.20/1cv8',
      baseId: 'any-base-id',
      dbUser: 'Администратор',
      dbPassword: 'kept-on-failure',
    });

    await assert.rejects(
      service.save({
        platformPath: '/opt/1C/8.3.20/1cv8',
        baseId: 'second-base-id',
        dbUser: 'Другой',
        dbPassword: '',
      }),
      /Не удалось сохранить пароль/
    );

    const defaults = readEnvJson().default as Record<string, unknown>;
    assert.strictEqual(defaults['--ibconnection'], 'File="/tmp/test-base";');
    assert.strictEqual(defaults['--db-user'], 'Администратор');
    assert.strictEqual(await secrets.getDbPassword(), 'kept-on-failure');
  });

  test('getInitialSnapshot до и после сканирования возвращает пустые списки без ошибок', async () => {
    const secrets = new ProjectSecretStorage(createFakeSecretStore(), workspaceRoot);
    const service = makeService(workspaceRoot, secrets);

    const beforeScan = await service.getInitialSnapshot();
    assert.deepStrictEqual(beforeScan.bases, []);
    assert.deepStrictEqual(beforeScan.sources, []);
    assert.deepStrictEqual(beforeScan.warnings, []);
    assert.deepStrictEqual(beforeScan.platforms, []);
    assert.strictEqual(beforeScan.settings.ibConnection, '');

    const scanned = await service.getSnapshot();
    const afterScan = await service.getInitialSnapshot();
    assert.deepStrictEqual(afterScan.bases, scanned.bases);
    assert.deepStrictEqual(afterScan.sources, scanned.sources);
    assert.deepStrictEqual(afterScan.warnings, scanned.warnings);
    assert.deepStrictEqual(afterScan.platforms, scanned.platforms);
  });

  test('save записывает версию выбранной установленной платформы в --v8version', async () => {
    const secrets = new ProjectSecretStorage(createFakeSecretStore(), workspaceRoot);
    const service = makeService(workspaceRoot, secrets, [
      { executablePath: '/opt/1C/8.3.20/1cv8', version: '8.3.20.1000', label: '8.3.20.1000 (1cv8)' },
    ]);

    await service.save({
      platformPath: '/opt/1C/8.3.20/1cv8',
      baseId: 'any-base-id',
      dbUser: 'Администратор',
      dbPassword: '',
    });

    const defaults = readEnvJson().default as Record<string, unknown>;
    assert.strictEqual(defaults['--v8version'], '8.3.20.1000');
  });

  test('миграция: legacy непустой --db-pwd в env.json переносится в секрет-хранилище и стирается из файла', async () => {
    writeEnvJson({
      default: {
        '--ibconnection': '/Flegacy',
        '--db-user': 'Администратор',
        '--db-pwd': 'legacy-plaintext-password',
        '--path': '',
        '--v8version': '',
      },
    });

    const secretStore = createFakeSecretStore();
    const secrets = new ProjectSecretStorage(secretStore, workspaceRoot);
    const service = makeService(workspaceRoot, secrets);

    // Обращение к снапшоту должно запускать миграцию legacy-пароля.
    const snapshot = await service.getSnapshot();

    assert.strictEqual(await secrets.getDbPassword(), 'legacy-plaintext-password');
    assert.strictEqual((snapshot.settings as unknown as Record<string, unknown>).dbPasswordSet, true);

    const env = readEnvJson();
    const defaults = env.default as Record<string, unknown>;
    assert.ok(
      defaults['--db-pwd'] === '' || defaults['--db-pwd'] === undefined,
      'После миграции legacy --db-pwd в env.json должен быть затёрт'
    );
  });
});

/**
 * #138: env.json общий с vanessa-runner и профилем Platform Tools. Сохранение настроек
 * окружения меняет только свои ключи и не переформатирует файл (отступ, CRLF, BOM).
 */
suite('ProjectEnvironmentService — формат env.json (#138)', () => {
  let workspaceRoot: string;
  let envPath: string;

  setup(() => {
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-project-env-style-'));
    envPath = path.join(workspaceRoot, 'env.json');
  });

  teardown(() => {
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  });

  /** Профиль в стиле Platform Tools: табуляция, CRLF; секции команд vanessa-runner. */
  function platformToolsEnv(defaults: Record<string, string>, bom: boolean): string {
    const json = JSON.stringify({
      $schema: 'https://raw.githubusercontent.com/vanessa-opensource/vanessa-runner/develop/vanessa-runner-schema.json',
      default: defaults,
      xunit: { '--xddConfig': './tools/JSON/xUnitParams.json' },
    }, null, '\t').replace(/\n/g, '\r\n');
    return `${bom ? '﻿' : ''}${json}\r\n`;
  }

  const SOURCE_DEFAULTS = {
    '--ibconnection': '/Fbuild/ib',
    '--db-user': 'Старый',
    '--db-pwd': '',
    '--path': '',
    '--v8version': '',
    '--storage-name': 'tcp://server/repo',
  };

  for (const bom of [false, true]) {
    test(`save сохраняет табуляцию, CRLF${bom ? ', BOM' : ''} и чужие ключи; меняются только ключи окружения`, async () => {
      fs.writeFileSync(envPath, platformToolsEnv(SOURCE_DEFAULTS, bom), 'utf-8');
      const service = makeService(workspaceRoot, new ProjectSecretStorage(createFakeSecretStore(), workspaceRoot));

      await service.save({ platformPath: '/opt/1C/8.3.20/1cv8', baseId: 'any-base-id', dbUser: 'Администратор', dbPassword: '' });

      const expected = platformToolsEnv({
        ...SOURCE_DEFAULTS,
        '--ibconnection': 'File="/tmp/test-base";',
        '--db-user': 'Администратор',
        '--path': '/opt/1C/8.3.20/1cv8',
      }, bom);
      assert.strictEqual(fs.readFileSync(envPath, 'utf-8'), expected);
    });
  }

  test('миграция legacy --db-pwd затирает пароль, не переформатируя файл', async () => {
    fs.writeFileSync(envPath, platformToolsEnv({ ...SOURCE_DEFAULTS, '--db-pwd': 'legacy' }, true), 'utf-8');
    const secrets = new ProjectSecretStorage(createFakeSecretStore(), workspaceRoot);

    const snapshot = await makeService(workspaceRoot, secrets).getSnapshot();

    assert.strictEqual(await secrets.getDbPassword(), 'legacy');
    assert.strictEqual(snapshot.settings.ibConnection, '/Fbuild/ib');
    assert.strictEqual(fs.readFileSync(envPath, 'utf-8'), platformToolsEnv(SOURCE_DEFAULTS, true));
  });

  test('env.json с BOM читается: настройки берутся из файла', async () => {
    fs.writeFileSync(envPath, platformToolsEnv(SOURCE_DEFAULTS, true), 'utf-8');
    const snapshot = await makeService(workspaceRoot, new ProjectSecretStorage(createFakeSecretStore(), workspaceRoot)).getSnapshot();
    assert.strictEqual(snapshot.settings.ibConnection, '/Fbuild/ib');
    assert.strictEqual(snapshot.settings.dbUser, 'Старый');
  });

  test('пустой env.json: save пишет настройки с отступом в 2 пробела', async () => {
    fs.writeFileSync(envPath, '', 'utf-8');
    const service = makeService(workspaceRoot, new ProjectSecretStorage(createFakeSecretStore(), workspaceRoot));

    await service.save({ platformPath: '/opt/1C/8.3.20/1cv8', baseId: 'any-base-id', dbUser: 'u', dbPassword: '' });

    const text = fs.readFileSync(envPath, 'utf-8');
    assert.ok(text.startsWith('{\n  "'), JSON.stringify(text.slice(0, 20)));
    assert.ok(text.endsWith('}\n'));
    assert.strictEqual((JSON.parse(text) as { default: Record<string, string> }).default['--db-user'], 'u');
  });

  test('env.json не объект (массив): настройки по умолчанию, save заменяет содержимое объектом', async () => {
    fs.writeFileSync(envPath, '[]\n', 'utf-8');
    const service = makeService(workspaceRoot, new ProjectSecretStorage(createFakeSecretStore(), workspaceRoot));
    assert.strictEqual((await service.getSnapshot()).settings.ibConnection, '');

    await service.save({ platformPath: '/opt/1C/8.3.20/1cv8', baseId: 'any-base-id', dbUser: 'u', dbPassword: '' });

    const text = fs.readFileSync(envPath, 'utf-8');
    assert.ok(text.startsWith('{\n  "'), 'стиль испорченного файла не наследуется — отступ по умолчанию');
    assert.strictEqual((JSON.parse(text) as { default: Record<string, string> }).default['--db-user'], 'u');
  });

  test('env.json отсутствует: save создаёт файл', async () => {
    const service = makeService(workspaceRoot, new ProjectSecretStorage(createFakeSecretStore(), workspaceRoot));
    await service.save({ platformPath: '/opt/1C/8.3.20/1cv8', baseId: 'any-base-id', dbUser: 'u', dbPassword: '' });
    assert.strictEqual((JSON.parse(fs.readFileSync(envPath, 'utf-8')) as { default: Record<string, string> }).default['--ibconnection'], 'File="/tmp/test-base";');
  });
});
