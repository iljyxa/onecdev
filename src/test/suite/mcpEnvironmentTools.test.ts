import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import * as vscode from 'vscode';
import type { SecretStore } from '../../infra/ai/AiSecretStorage';
import { EXTENSION_MCP_TOOLS } from '../../infra/ai/AiMcpConfiguration';
import { ProjectEnvironmentService } from '../../infra/environment/ProjectEnvironmentService';
import { ProjectSecretStorage } from '../../infra/environment/ProjectSecretStorage';
import { pathKey } from '../../infra/fs/PathKey';
import { McpMutationGate } from '../../ui/mcp/registration/McpMutationGate';
import { registerEnvironmentTools } from '../../ui/mcp/registration/McpEnvironmentTools';
import type { McpRegistrationDeps } from '../../ui/mcp/registration/McpRegistrationDeps';
import { createMapSecretStore } from './support/projectSecrets';
import { createTempDir, removeTempDir } from './support/tempDirectory';

type ToolHandler = (args: Record<string, unknown>) => unknown;

interface Harness {
  readonly root: string;
  readonly envPath: string;
  readonly logs: string[];
  readonly storage: ProjectSecretStorage;
  call(name: string, args?: Record<string, unknown>): Promise<CallToolResult>;
}

function createHarness(root: string, store: SecretStore = createMapSecretStore()): Harness {
  const tools = new Map<string, ToolHandler>();
  const server = {
    registerTool: (name: string, _config: unknown, handler: ToolHandler) => {
      tools.set(name, handler);
    },
  };
  const logs: string[] = [];
  const storage = new ProjectSecretStorage(store, root);
  const environmentService = new ProjectEnvironmentService(root, storage);
  const services = {
    workspaceFolder: { uri: vscode.Uri.file(root), name: 'env-workspace', index: 0 },
    outputChannel: { appendLine: (line: string) => { logs.push(line); } },
    projectSecretStorage: storage,
    projectEnvironmentService: environmentService,
  };
  const gate = new McpMutationGate(services as never);
  const deps = { services, gate } as unknown as McpRegistrationDeps;
  registerEnvironmentTools(server as never, deps);
  return {
    root,
    envPath: path.join(root, 'env.json'),
    logs,
    storage,
    async call(name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
      const handler = tools.get(name);
      assert.ok(handler, `инструмент ${name} не зарегистрирован`);
      return await Promise.resolve(handler(args)) as CallToolResult;
    },
  };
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

    const result = await harness.call('onecdev_set_environment', { dbUser: 'Новый' });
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
