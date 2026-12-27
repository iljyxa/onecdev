import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import * as vscode from 'vscode';
import type { SecretStore } from '../../infra/ai/AiSecretStorage';
import { EXTENSION_MCP_TOOLS } from '../../infra/ai/AiMcpConfiguration';
import type { InstalledOnecPlatform } from '../../infra/process';
import { ProjectEnvironmentService } from '../../infra/environment/ProjectEnvironmentService';
import { ProjectSecretStorage } from '../../infra/environment/ProjectSecretStorage';
import { pathKey } from '../../infra/fs/PathKey';
import { McpMutationGate } from '../../ui/mcp/registration/McpMutationGate';
import { registerEnvironmentTools } from '../../ui/mcp/registration/McpEnvironmentTools';
import type { McpCommandServices, McpProjectScopeProvider } from '../../ui/mcp/registration/McpProjectScope';
import type { McpRegistrationDeps } from '../../ui/mcp/registration/McpRegistrationDeps';
import { createMapSecretStore } from './support/projectSecrets';
import { createTempDir, removeTempDir } from './support/tempDirectory';

type ToolHandler = (args: Record<string, unknown>) => unknown;

const TEST_PLATFORMS: readonly InstalledOnecPlatform[] = [
  { executablePath: 'C:\\1C\\8.3.20\\1cv8.exe', version: '8.3.20.1000', label: '8.3.20.1000 (1cv8.exe)' },
  { executablePath: '/opt/1C/1cv8', version: '8.3.20.1000', label: '8.3.20.1000 (1cv8)' },
];

interface ProjectContextFixture {
  readonly root: string;
  readonly logs: string[];
  readonly storage: ProjectSecretStorage;
  readonly services: McpCommandServices;
}

interface Harness {
  readonly root: string;
  readonly envPath: string;
  readonly logs: string[];
  readonly storage: ProjectSecretStorage;
  call(name: string, args?: Record<string, unknown>): Promise<CallToolResult>;
}

function createProjectContext(
  root: string,
  store: SecretStore = createMapSecretStore(),
  platforms: readonly InstalledOnecPlatform[] = TEST_PLATFORMS,
): ProjectContextFixture {
  const logs: string[] = [];
  const storage = new ProjectSecretStorage(store, root);
  const environmentService = new ProjectEnvironmentService(root, storage, {
    scanInfoBases: () => ({ bases: [], sources: [], warnings: [] }),
    scanPlatforms: () => [...platforms],
  });
  const services = {
    workspaceFolder: { uri: vscode.Uri.file(root), name: 'env-workspace', index: 0 },
    outputChannel: { appendLine: (line: string) => { logs.push(line); } },
    projectSecretStorage: storage,
    projectEnvironmentService: environmentService,
  } as unknown as McpCommandServices;
  return { root, logs, storage, services };
}

function createHarnessFromProject(
  project: ProjectContextFixture,
  getProjectScopes?: McpProjectScopeProvider,
): Harness {
  const tools = new Map<string, ToolHandler>();
  const server = {
    registerTool: (name: string, _config: unknown, handler: ToolHandler) => {
      tools.set(name, handler);
    },
  };
  const gate = new McpMutationGate(project.services, getProjectScopes);
  const deps = { services: project.services, gate } as unknown as McpRegistrationDeps;
  registerEnvironmentTools(server as never, deps);
  return {
    root: project.root,
    envPath: path.join(project.root, 'env.json'),
    logs: project.logs,
    storage: project.storage,
    async call(name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
      const handler = tools.get(name);
      assert.ok(handler, `инструмент ${name} не зарегистрирован`);
      return await Promise.resolve(handler(args)) as CallToolResult;
    },
  };
}

function createHarness(
  root: string,
  store: SecretStore = createMapSecretStore(),
  platforms: readonly InstalledOnecPlatform[] = TEST_PLATFORMS,
): Harness {
  return createHarnessFromProject(createProjectContext(root, store, platforms));
}

function text(result: CallToolResult): string {
  const part = result.content[0];
  return part.type === 'text' ? part.text : '';
}

function parseOk(result: CallToolResult): Record<string, unknown> {
  assert.notStrictEqual(result.isError, true, text(result));
  return JSON.parse(text(result)) as Record<string, unknown>;
}

function writeStyledEnv(envPath: string, defaults: Record<string, unknown>, bom: boolean): string {
  const json = JSON.stringify({
    $schema: 'https://raw.githubusercontent.com/vanessa-opensource/vanessa-runner/develop/vanessa-runner-schema.json',
    default: defaults,
    xunit: { '--xddConfig': './tools/JSON/xUnitParams.json' },
  }, null, '\t').replace(/\n/g, '\r\n');
  const content = `${bom ? '\uFEFF' : ''}${json}\r\n`;
  fs.writeFileSync(envPath, content, 'utf-8');
  return content;
}

suite('MCP-инструменты окружения проекта (#356)', () => {
  let root: string;
  let harness: Harness;

  setup(() => {
    root = createTempDir('onecdev-mcp-env-');
    harness = createHarness(root);
  });

  teardown(() => {
    removeTempDir(root);
  });

  test('onecdev_get_environment: пустой workspace возвращает пустые настройки и dbPasswordSet false', async () => {
    const result = await harness.call('onecdev_get_environment');
    const data = parseOk(result);

    assert.strictEqual(pathKey(String(data.envPath)), pathKey(harness.envPath));
    assert.deepStrictEqual(data.settings, {
      ibConnection: '',
      dbUser: '',
      dbPasswordSet: false,
      platformPath: '',
      v8Version: '',
    });
    assert.ok(!fs.existsSync(harness.envPath), 'чтение не должно создавать env.json');
  });

  test('onecdev_set_environment: пишет 4 поля, сохраняет чужие ключи и формат (BOM, CRLF, табуляция)', async () => {
    const original = writeStyledEnv(harness.envPath, {
      '--ibconnection': '/Fold',
      '--db-user': 'Старый',
      '--db-pwd': '',
      '--path': '',
      '--v8version': '',
      '--storage-name': 'tcp://server/repo',
    }, true);

    const result = await harness.call('onecdev_set_environment', {
      ibConnection: 'File="/tmp/ib";',
      dbUser: 'Администратор',
      platformPath: 'C:\\1C\\8.3.20\\1cv8.exe',
      v8Version: '8.3.20.1000',
    });
    const data = parseOk(result);

    assert.strictEqual(pathKey(String(data.envPath)), pathKey(harness.envPath));
    assert.deepStrictEqual(data.settings, {
      ibConnection: 'File="/tmp/ib";',
      dbUser: 'Администратор',
      dbPasswordSet: false,
      platformPath: 'C:\\1C\\8.3.20\\1cv8.exe',
      v8Version: '8.3.20.1000',
    });
    assert.ok(original.startsWith('\uFEFF'));

    const actual = fs.readFileSync(harness.envPath, 'utf-8');
    const expected = writeStyledEnv(harness.envPath, {
      '--ibconnection': 'File="/tmp/ib";',
      '--db-user': 'Администратор',
      '--db-pwd': '',
      '--path': 'C:\\1C\\8.3.20\\1cv8.exe',
      '--v8version': '8.3.20.1000',
      '--storage-name': 'tcp://server/repo',
    }, true);
    assert.strictEqual(actual, expected);
  });

  test('onecdev_set_environment: частичное обновление меняет только переданные поля, пустая строка очищает', async () => {
    await harness.call('onecdev_set_environment', {
      ibConnection: 'File="/tmp/ib";',
      dbUser: 'Администратор',
      platformPath: 'C:\\1C\\8.3.20\\1cv8.exe',
      v8Version: '8.3.20.1000',
    });

    let data = parseOk(await harness.call('onecdev_set_environment', { dbUser: '' }));
    assert.deepStrictEqual(data.settings, {
      ibConnection: 'File="/tmp/ib";',
      dbUser: '',
      dbPasswordSet: false,
      platformPath: 'C:\\1C\\8.3.20\\1cv8.exe',
      v8Version: '8.3.20.1000',
    });

    data = parseOk(await harness.call('onecdev_set_environment', { platformPath: '/opt/1C/1cv8' }));
    assert.deepStrictEqual(data.settings, {
      ibConnection: 'File="/tmp/ib";',
      dbUser: '',
      dbPasswordSet: false,
      platformPath: '/opt/1C/1cv8',
      v8Version: '8.3.20.1000',
    });
  });

  test('onecdev_set_environment: без полей — ошибка, env.json не создан', async () => {
    const result = await harness.call('onecdev_set_environment', {});

    assert.strictEqual(result.isError, true);
    assert.match(text(result), /хотя бы одно поле/i);
    assert.ok(!fs.existsSync(harness.envPath));
  });

  test('onecdev_set_environment: legacy --db-pwd переносится в SecretStorage и не попадает в ответ', async () => {
    const legacy = 'legacy-plaintext-356';
    fs.writeFileSync(harness.envPath, JSON.stringify({
      default: {
        '--ibconnection': '/Flegacy',
        '--db-user': 'Старый',
        '--db-pwd': legacy,
      },
    }, null, 2), 'utf-8');

    const result = await harness.call('onecdev_set_environment', { platformPath: '/opt/1C/1cv8' });
    const data = parseOk(result);

    assert.notStrictEqual(text(result).includes(legacy), true);
    assert.strictEqual(await harness.storage.getDbPassword(), legacy);
    assert.strictEqual((data.settings as Record<string, unknown>).dbPasswordSet, true);
    const raw = fs.readFileSync(harness.envPath, 'utf-8');
    assert.notStrictEqual(raw.includes(legacy), true);
    assert.strictEqual((JSON.parse(raw) as { default: Record<string, string> }).default['--db-pwd'], '');
  });

  test('onecdev_get_environment: legacy --db-pwd переносится при чтении, секрет не возвращается', async () => {
    const legacy = 'legacy-read-356';
    fs.writeFileSync(harness.envPath, JSON.stringify({
      default: { '--ibconnection': '/Flegacy', '--db-user': 'Старый', '--db-pwd': legacy },
    }, null, 2), 'utf-8');

    const result = await harness.call('onecdev_get_environment');
    const data = parseOk(result);

    assert.strictEqual((data.settings as Record<string, unknown>).dbPasswordSet, true);
    assert.notStrictEqual(text(result).includes(legacy), true);
    assert.notStrictEqual(fs.readFileSync(harness.envPath, 'utf-8').includes(legacy), true);
    assert.strictEqual(await harness.storage.getDbPassword(), legacy);
  });

  test('onecdev_set_db_password: сохраняет пароль в SecretStorage, не раскрывая его в ответе, env.json и логах', async () => {
    const secret = 'P@ssw0rd-356-VerySecret';
    const setResult = await harness.call('onecdev_set_db_password', { password: secret });
    const setData = parseOk(setResult);

    assert.deepStrictEqual(setData, { dbPasswordSet: true });
    assert.notStrictEqual(text(setResult).includes(secret), true);
    assert.notStrictEqual(harness.logs.join('\n').includes(secret), true);
    assert.strictEqual(await harness.storage.getDbPassword(), secret);
    assert.ok(!fs.existsSync(harness.envPath), 'пароль не должен создавать env.json');

    const getResult = await harness.call('onecdev_get_environment');
    const getData = parseOk(getResult);
    assert.strictEqual((getData.settings as Record<string, unknown>).dbPasswordSet, true);
    assert.notStrictEqual(text(getResult).includes(secret), true);
  });

  test('onecdev_set_db_password: env.json без --db-pwd не переписывается', async () => {
    const before = JSON.stringify({ default: { '--ibconnection': '/F' } }, null, 2);
    fs.writeFileSync(harness.envPath, before, 'utf-8');

    const result = parseOk(await harness.call('onecdev_set_db_password', { password: 'with-env-secret-356' }));

    assert.deepStrictEqual(result, { dbPasswordSet: true });
    assert.strictEqual(fs.readFileSync(harness.envPath, 'utf-8'), before);
  });

  test('onecdev_set_db_password: пустая строка и пробелы очищают сохранённый пароль', async () => {
    await harness.call('onecdev_set_db_password', { password: 'to-clear-356' });

    const cleared = await harness.call('onecdev_set_db_password', { password: '   ' });
    assert.deepStrictEqual(parseOk(cleared), { dbPasswordSet: false });
    assert.strictEqual(await harness.storage.getDbPassword(), undefined);
  });

  test('onecdev_set_db_password: ошибка SecretStorage не раскрывает пароль в ответе и логах', async () => {
    const secret = 'top-secret-356';
    const failingStore: SecretStore = {
      get: () => Promise.resolve(undefined),
      store: (_key: string, _value: string) => {
        throw new Error(`сбой хранилища с значением: ${_value}`);
      },
      delete: () => Promise.resolve(),
    };
    const failingHarness = createHarness(root, failingStore);

    const result = await failingHarness.call('onecdev_set_db_password', { password: secret });

    assert.strictEqual(result.isError, true);
    const message = text(result);
    assert.match(message, /Не удалось сохранить пароль/);
    assert.notStrictEqual(message.includes(secret), true);
    assert.notStrictEqual(failingHarness.logs.join('\n').includes(secret), true);
  });

  test('legacy --db-pwd при сбое SecretStorage не раскрывается в get/set инструментах', async () => {
    const secret = 'legacy-failing-356';
    const failingStore: SecretStore = {
      get: () => Promise.resolve(undefined),
      store: (_key: string, value: string) => {
        throw new Error(`сбой миграции с значением: ${value}`);
      },
      delete: () => Promise.resolve(),
    };
    const failingHarness = createHarness(root, failingStore);
    fs.writeFileSync(failingHarness.envPath, JSON.stringify({
      default: { '--ibconnection': '/Flegacy', '--db-user': 'Старый', '--db-pwd': secret },
    }, null, 2), 'utf-8');

    for (const [name, args] of [
      ['onecdev_get_environment', {}],
      ['onecdev_set_environment', { dbUser: 'Новый' }],
    ] as const) {
      const result = await failingHarness.call(name, args);
      assert.strictEqual(result.isError, true, `${name}: ожидалась ошибка хранилища`);
      const message = text(result);
      assert.match(message, /Не удалось сохранить пароль/);
      assert.notStrictEqual(message.includes(secret), true);
      assert.notStrictEqual(failingHarness.logs.join('\n').includes(secret), true);
    }
  });

  test('onecdev_set_environment: platformPath вне установленных платформ отклоняется, допустимые перечислены', async () => {
    const result = await harness.call('onecdev_set_environment', { platformPath: 'C:\\evil\\1cv8.exe' });

    assert.strictEqual(result.isError, true);
    assert.match(text(result), /не входит в список установленных платформ/);
    assert.match(text(result), /C:\\1C\\8\.3\.20\\1cv8\.exe/);
    assert.ok(!fs.existsSync(harness.envPath));

    const noPlatforms = createHarness(root, createMapSecretStore(), []);
    const noPlatformsResult = await noPlatforms.call('onecdev_set_environment', { platformPath: '/opt/1C/1cv8' });
    assert.strictEqual(noPlatformsResult.isError, true);
    assert.match(text(noPlatformsResult), /Установленные платформы 1С не найдены/);

    const cleared = parseOk(await harness.call('onecdev_set_environment', { platformPath: '' }));
    assert.strictEqual((cleared.settings as Record<string, unknown>).platformPath, '');
  });

  test('onecdev_set_environment: v8Version вне установленных платформ отклоняется, допустимая принимается', async () => {
    const result = await harness.call('onecdev_set_environment', { v8Version: '../../tmp/evil' });

    assert.strictEqual(result.isError, true);
    assert.match(text(result), /не входит в список установленных платформ/);
    assert.match(text(result), /8\.3\.20\.1000/);
    assert.ok(!fs.existsSync(harness.envPath));

    const noPlatforms = createHarness(root, createMapSecretStore(), []);
    const noPlatformsResult = await noPlatforms.call('onecdev_set_environment', { v8Version: '8.3.20.1000' });
    assert.strictEqual(noPlatformsResult.isError, true);
    assert.match(text(noPlatformsResult), /Установленные платформы 1С не найдены/);

    const versionless = createHarness(root, createMapSecretStore(), [
      { executablePath: '/opt/1C/1cv8', version: '', label: '/opt/1C/1cv8' },
    ]);
    const versionlessResult = await versionless.call('onecdev_set_environment', { v8Version: '8.3.20.1000' });
    assert.strictEqual(versionlessResult.isError, true);
    assert.match(text(versionlessResult), /Допустимые версии: нет/);

    const accepted = parseOk(await harness.call('onecdev_set_environment', { v8Version: '8.3.20.1000' }));
    assert.strictEqual((accepted.settings as Record<string, unknown>).v8Version, '8.3.20.1000');

    const cleared = parseOk(await harness.call('onecdev_set_environment', { v8Version: '' }));
    assert.strictEqual((cleared.settings as Record<string, unknown>).v8Version, '');
  });

  test('onecdev_set_environment: создание корневого env.json не перекрывает резервный example/env.json без ibConnection', async () => {
    const exampleDir = path.join(root, 'example');
    fs.mkdirSync(exampleDir, { recursive: true });
    const exampleEnv = path.join(exampleDir, 'env.json');
    const exampleBefore = JSON.stringify({
      default: { '--ibconnection': 'File="/Fexample";', '--db-user': 'Пример', '--db-pwd': '' },
    }, null, 2);
    fs.writeFileSync(exampleEnv, exampleBefore, 'utf-8');

    const rejected = await harness.call('onecdev_set_environment', { platformPath: '/opt/1C/1cv8' });
    assert.strictEqual(rejected.isError, true);
    assert.match(text(rejected), /резервный example\/env\.json/);
    assert.ok(!fs.existsSync(harness.envPath));

    const accepted = parseOk(await harness.call('onecdev_set_environment', {
      ibConnection: 'File="/Fexample";',
      platformPath: '/opt/1C/1cv8',
    }));
    assert.strictEqual((accepted.settings as Record<string, unknown>).ibConnection, 'File="/Fexample";');
    assert.strictEqual(fs.readFileSync(exampleEnv, 'utf-8'), exampleBefore);
  });

  test('onecdev_set_environment: смена ibConnection или dbUser сбрасывает пароль, смена платформы сохраняет', async () => {
    await harness.call('onecdev_set_environment', {
      ibConnection: 'File="/tmp/ib";',
      dbUser: 'Администратор',
      platformPath: 'C:\\1C\\8.3.20\\1cv8.exe',
      v8Version: '8.3.20.1000',
    });
    await harness.call('onecdev_set_db_password', { password: 'old-password-356' });

    const sameConnection = parseOk(await harness.call('onecdev_set_environment', { ibConnection: 'File="/tmp/ib";' }));
    assert.strictEqual((sameConnection.settings as Record<string, unknown>).dbPasswordSet, true);

    const platformChanged = parseOk(await harness.call('onecdev_set_environment', { platformPath: '/opt/1C/1cv8' }));
    assert.strictEqual((platformChanged.settings as Record<string, unknown>).dbPasswordSet, true);
    assert.strictEqual(await harness.storage.getDbPassword(), 'old-password-356');

    const userChanged = parseOk(await harness.call('onecdev_set_environment', { dbUser: 'Другой' }));
    assert.strictEqual((userChanged.settings as Record<string, unknown>).dbPasswordSet, false);
    assert.strictEqual(await harness.storage.getDbPassword(), undefined);

    await harness.call('onecdev_set_db_password', { password: 'second-password-356' });
    const connectionChanged = parseOk(await harness.call('onecdev_set_environment', { ibConnection: 'File="/tmp/ib2";' }));
    assert.strictEqual((connectionChanged.settings as Record<string, unknown>).dbPasswordSet, false);
    assert.strictEqual(await harness.storage.getDbPassword(), undefined);
  });

  test('onecdev_set_db_password: явная смена и очистка завершают legacy-миграцию и не возвращают старый пароль', async () => {
    const legacy = 'legacy-old-356';
    fs.writeFileSync(harness.envPath, JSON.stringify({
      default: { '--ibconnection': '/Fold', '--db-user': 'Старый', '--db-pwd': legacy },
    }, null, 2), 'utf-8');

    const setResult = parseOk(await harness.call('onecdev_set_db_password', { password: 'new-password-356' }));
    assert.deepStrictEqual(setResult, { dbPasswordSet: true });
    assert.strictEqual(await harness.storage.getDbPassword(), 'new-password-356');
    assert.strictEqual((JSON.parse(fs.readFileSync(harness.envPath, 'utf-8')) as { default: Record<string, string> }).default['--db-pwd'], '');
    const afterSet = parseOk(await harness.call('onecdev_get_environment'));
    assert.strictEqual((afterSet.settings as Record<string, unknown>).dbPasswordSet, true);
    assert.strictEqual(await harness.storage.getDbPassword(), 'new-password-356');

    // Если legacy-поле осталось после частичного сбоя, миграция не заменяет им уже сохранённый новый пароль.
    fs.writeFileSync(harness.envPath, JSON.stringify({
      default: { '--ibconnection': '/Fold', '--db-user': 'Старый', '--db-pwd': legacy },
    }, null, 2), 'utf-8');
    const afterLeftover = parseOk(await harness.call('onecdev_get_environment'));
    assert.strictEqual((afterLeftover.settings as Record<string, unknown>).dbPasswordSet, true);
    assert.strictEqual(await harness.storage.getDbPassword(), 'new-password-356');
    assert.strictEqual((JSON.parse(fs.readFileSync(harness.envPath, 'utf-8')) as { default: Record<string, string> }).default['--db-pwd'], '');

    // Имитируем оставшееся legacy-поле после частичного сбоя: явная очистка не должна дать миграции вернуть его.
    fs.writeFileSync(harness.envPath, JSON.stringify({
      default: { '--ibconnection': '/Fold', '--db-user': 'Старый', '--db-pwd': legacy },
    }, null, 2), 'utf-8');
    const cleared = parseOk(await harness.call('onecdev_set_db_password', { password: '' }));
    assert.deepStrictEqual(cleared, { dbPasswordSet: false });
    assert.strictEqual(await harness.storage.getDbPassword(), undefined);
    assert.strictEqual((JSON.parse(fs.readFileSync(harness.envPath, 'utf-8')) as { default: Record<string, string> }).default['--db-pwd'], '');
    const afterClear = parseOk(await harness.call('onecdev_get_environment'));
    assert.strictEqual((afterClear.settings as Record<string, unknown>).dbPasswordSet, false);
    assert.strictEqual(await harness.storage.getDbPassword(), undefined);
  });

  test('миграция legacy-пароля не затирает параллельное изменение env.json во время ожидания SecretStorage', async () => {
    const map = new Map<string, string>();
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    let releaseStore!: () => void;
    const gate = new Promise<void>((resolve) => { releaseStore = resolve; });
    const slowStore: SecretStore = {
      get: (key) => Promise.resolve(map.get(key)),
      store: async (key, value) => {
        signalStarted();
        await gate;
        map.set(key, value);
      },
      delete: (key) => {
        map.delete(key);
        return Promise.resolve();
      },
    };
    const slowHarness = createHarness(root, slowStore);
    fs.writeFileSync(slowHarness.envPath, JSON.stringify({
      default: { '--ibconnection': '/Fold', '--db-user': 'Старый', '--db-pwd': 'legacy-race-356' },
    }, null, 2), 'utf-8');

    const pending = slowHarness.call('onecdev_set_environment', { platformPath: '/opt/1C/1cv8' });
    await started;
    fs.writeFileSync(slowHarness.envPath, JSON.stringify({
      default: { '--ibconnection': '/Fold', '--db-user': 'НовыйСнаружи', '--db-pwd': 'legacy-race-356' },
    }, null, 2), 'utf-8');
    releaseStore();

    const data = parseOk(await pending);
    assert.strictEqual((data.settings as Record<string, unknown>).dbUser, 'НовыйСнаружи');
    assert.strictEqual((data.settings as Record<string, unknown>).platformPath, '/opt/1C/1cv8');
    assert.strictEqual((data.settings as Record<string, unknown>).dbPasswordSet, true);
  });

  test('миграция legacy-пароля не затирает изменившееся legacy-поле после ожидания SecretStorage', async () => {
    const map = new Map<string, string>();
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    let releaseStore!: () => void;
    const gate = new Promise<void>((resolve) => { releaseStore = resolve; });
    const slowStore: SecretStore = {
      get: (key) => Promise.resolve(map.get(key)),
      store: async (key, value) => {
        signalStarted();
        await gate;
        map.set(key, value);
      },
      delete: (key) => {
        map.delete(key);
        return Promise.resolve();
      },
    };
    const slowHarness = createHarness(root, slowStore);
    fs.writeFileSync(slowHarness.envPath, JSON.stringify({
      default: { '--ibconnection': '/Fold', '--db-user': 'Старый', '--db-pwd': 'legacy-old-race-356' },
    }, null, 2), 'utf-8');

    const pending = slowHarness.call('onecdev_get_environment');
    await started;
    fs.writeFileSync(slowHarness.envPath, JSON.stringify({
      default: { '--ibconnection': '/Fold', '--db-user': 'Старый', '--db-pwd': 'legacy-newer-race-356' },
    }, null, 2), 'utf-8');
    releaseStore();

    const data = parseOk(await pending);
    assert.strictEqual((data.settings as Record<string, unknown>).dbPasswordSet, true);
    assert.strictEqual(
      (JSON.parse(fs.readFileSync(slowHarness.envPath, 'utf-8')) as { default: Record<string, string> }).default['--db-pwd'],
      'legacy-newer-race-356'
    );
  });

  test('ошибка чтения SecretStorage при миграции legacy-пароля санитизируется', async () => {
    const readFailStore: SecretStore = {
      get: () => { throw new Error('сбой чтения с legacy-migrate-356'); },
      store: () => Promise.resolve(),
      delete: () => Promise.resolve(),
    };
    const readFailHarness = createHarness(root, readFailStore);
    fs.writeFileSync(readFailHarness.envPath, JSON.stringify({
      default: { '--ibconnection': '/Fold', '--db-user': 'Старый', '--db-pwd': 'legacy-migrate-356' },
    }, null, 2), 'utf-8');

    const result = await readFailHarness.call('onecdev_get_environment');

    assert.strictEqual(result.isError, true);
    assert.match(text(result), /Не удалось сохранить пароль/);
    assert.notStrictEqual(text(result).includes('legacy-migrate-356'), true);
    assert.notStrictEqual(readFailHarness.logs.join('\n').includes('legacy-migrate-356'), true);
  });

  test('ошибка чтения SecretStorage без legacy-пароля санитизируется', async () => {
    const readFailStore: SecretStore = {
      get: () => { throw new Error('сбой чтения с plain-356'); },
      store: () => Promise.resolve(),
      delete: () => Promise.resolve(),
    };
    const readFailHarness = createHarness(root, readFailStore);
    fs.writeFileSync(readFailHarness.envPath, JSON.stringify({
      default: { '--ibconnection': '/Fold', '--db-user': 'Старый', '--db-pwd': '' },
    }, null, 2), 'utf-8');

    const result = await readFailHarness.call('onecdev_get_environment');

    assert.strictEqual(result.isError, true);
    assert.match(text(result), /Не удалось сохранить пароль/);
    assert.notStrictEqual(text(result).includes('plain-356'), true);
    assert.notStrictEqual(readFailHarness.logs.join('\n').includes('plain-356'), true);
  });

  test('параллельные смена подключения и установка пароля сериализуются общей очередью', async () => {
    const map = new Map<string, string>();
    let signalDeleteStarted!: () => void;
    const deleteStarted = new Promise<void>((resolve) => { signalDeleteStarted = resolve; });
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => { releaseDelete = resolve; });
    const slowStore: SecretStore = {
      get: (key) => Promise.resolve(map.get(key)),
      store: (key, value) => {
        map.set(key, value);
        return Promise.resolve();
      },
      delete: async (key) => {
        signalDeleteStarted();
        await deleteGate;
        map.delete(key);
      },
    };
    const slowHarness = createHarness(root, slowStore);
    fs.writeFileSync(slowHarness.envPath, JSON.stringify({
      default: { '--ibconnection': 'File="/tmp/a";', '--db-user': 'A', '--db-pwd': '' },
    }, null, 2), 'utf-8');
    await slowHarness.call('onecdev_set_db_password', { password: 'password-a-356' });

    const changing = slowHarness.call('onecdev_set_environment', { ibConnection: 'File="/tmp/b";' });
    await deleteStarted;
    const setting = slowHarness.call('onecdev_set_db_password', { password: 'password-b-356' });
    // Второй вызов стоит в очереди и не успевает записать пароль, пока идёт сброс старого.
    assert.strictEqual(await slowHarness.storage.getDbPassword(), 'password-a-356');
    releaseDelete();

    const changed = parseOk(await changing);
    assert.strictEqual((changed.settings as Record<string, unknown>).ibConnection, 'File="/tmp/b";');
    assert.strictEqual((changed.settings as Record<string, unknown>).dbPasswordSet, false);
    assert.deepStrictEqual(parseOk(await setting), { dbPasswordSet: true });
    assert.strictEqual(await slowHarness.storage.getDbPassword(), 'password-b-356');
  });

  test('env.json, перенаправленный на внешний каталог после проверки MCP, отклоняется сервисом до чтения', async () => {
    const outside = createTempDir('onecdev-mcp-env-swap-');
    try {
      const outsideEnv = path.join(outside, 'env.json');
      fs.writeFileSync(outsideEnv, JSON.stringify({
        default: { '--ibconnection': '/Foutside', '--db-user': 'Снаружи', '--db-pwd': 'swap-secret-356' },
      }, null, 2), 'utf-8');
      const before = fs.readFileSync(outsideEnv, 'utf-8');

      const pending = harness.call('onecdev_get_environment');
      fs.symlinkSync(outside, harness.envPath, process.platform === 'win32' ? 'junction' : 'dir');
      const result = await pending;

      assert.strictEqual(result.isError, true);
      assert.match(text(result), /указывает за пределы проекта/);
      assert.notStrictEqual(text(result).includes('swap-secret-356'), true);
      assert.strictEqual(fs.readFileSync(outsideEnv, 'utf-8'), before);
      fs.unlinkSync(harness.envPath);
    } finally {
      removeTempDir(outside);
    }
  });

  test('повреждённый env.json с legacy-паролем: ошибка безопасна и не раскрывает секрет', async () => {
    const secret = 'broken-secret-356';
    fs.writeFileSync(harness.envPath, `{"default":{"--ibconnection":"/F","--db-pwd":"${secret}",}}`, 'utf-8');

    for (const [name, args] of [
      ['onecdev_get_environment', {}],
      ['onecdev_set_environment', { dbUser: 'Новый' }],
      ['onecdev_set_db_password', { password: 'new-secret-356' }],
    ] as const) {
      const result = await harness.call(name, args);
      assert.strictEqual(result.isError, true, `${name}: ожидалась ошибка разбора env.json`);
      const message = text(result);
      assert.match(message, /env\.json повреждён/);
      assert.match(message, /некорректный JSON/);
      assert.notStrictEqual(message.includes(secret), true, `${name}: секрет в тексте ошибки`);
      assert.notStrictEqual(harness.logs.join('\n').includes(secret), true, `${name}: секрет в логах`);
    }
  });

  test('недоверенный workspace: env.json проекта A, указывающий на проект B, отклоняется до доступа к B', async () => {
    const rootB = createTempDir('onecdev-mcp-env-b-');
    try {
      const projectA = createProjectContext(root);
      const projectB = createProjectContext(rootB);
      const harnessA = createHarnessFromProject(projectA, () => [
        { rootPath: projectA.root, services: projectA.services },
        { rootPath: projectB.root, services: projectB.services },
      ]);
      const envB = path.join(rootB, 'env.json');
      fs.writeFileSync(envB, JSON.stringify({
        default: { '--ibconnection': '/FB', '--db-user': 'BUser', '--db-pwd': '' },
      }, null, 2), 'utf-8');
      const beforeB = fs.readFileSync(envB, 'utf-8');
      fs.symlinkSync(rootB, harnessA.envPath, process.platform === 'win32' ? 'junction' : 'dir');

      for (const [name, args] of [
        ['onecdev_get_environment', {}],
        ['onecdev_set_environment', { dbUser: 'Агент' }],
        ['onecdev_set_db_password', { password: 'secret-for-b' }],
      ] as const) {
        const result = await harnessA.call(name, args);
        assert.strictEqual(result.isError, true, `${name}: ожидался отказ`);
        assert.match(text(result), /другой проект рабочей области/);
      }

      assert.strictEqual(fs.readFileSync(envB, 'utf-8'), beforeB);
      assert.strictEqual(await projectB.storage.getDbPassword(), undefined);
    } finally {
      removeTempDir(rootB);
    }
  });

  test('недоверенный workspace: env.json-симлинк наружу отклоняется для всех инструментов, внешние файлы не трогаются', async () => {
    const outside = createTempDir('onecdev-mcp-env-outside-');
    try {
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      fs.symlinkSync(outside, harness.envPath, linkType);
      const outsideEnv = path.join(outside, 'env.json');
      fs.writeFileSync(outsideEnv, JSON.stringify({
        default: { '--ibconnection': '/Foutside', '--db-user': 'Снаружи', '--db-pwd': 'outside-secret-356' },
      }, null, 2), 'utf-8');
      const before = fs.readFileSync(outsideEnv, 'utf-8');

      for (const [name, args] of [
        ['onecdev_get_environment', {}],
        ['onecdev_set_environment', { dbUser: 'Агент' }],
        ['onecdev_set_db_password', { password: 'new-secret-356' }],
      ] as const) {
        const result = await harness.call(name, args);
        assert.strictEqual(result.isError, true, `${name}: ожидался отказ`);
        assert.match(text(result), /вне рабочего пространства/);
        assert.notStrictEqual(text(result).includes('outside-secret-356'), true);
      }

      assert.strictEqual(fs.readFileSync(outsideEnv, 'utf-8'), before);
      assert.strictEqual(await harness.storage.getDbPassword(), undefined);
    } finally {
      removeTempDir(outside);
    }
  });

  test('паритет: инструменты окружения перечислены в EXTENSION_MCP_TOOLS', () => {
    const names = new Set(EXTENSION_MCP_TOOLS.map((entry) => entry.name));
    for (const tool of ['onecdev_get_environment', 'onecdev_set_environment', 'onecdev_set_db_password']) {
      assert.ok(names.has(tool), `${tool} отсутствует в каталоге EXTENSION_MCP_TOOLS`);
    }
  });
});
