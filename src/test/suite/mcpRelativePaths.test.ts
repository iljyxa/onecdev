/**
 * #347: относительные файловые аргументы MCP-инструментов разрешаются от корня
 * workspace, а не от текущего каталога процесса VS Code.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { CfeBorrowService } from '../../infra/cfe/CfeBorrowService';
import { CfeDiffService } from '../../infra/cfe/CfeDiffService';
import { ConfigurationOperationGuard } from '../../infra/process/ConfigurationOperationGuard';
import { ConfigurationScaffoldService } from '../../infra/xml/ConfigurationScaffoldService';
import { registerConfigLifecycleTools } from '../../ui/mcp/registration/McpConfigLifecycleTools';
import { McpMutationGate } from '../../ui/mcp/registration/McpMutationGate';
import type { McpRegistrationDeps } from '../../ui/mcp/registration/McpRegistrationDeps';
import { pathKey } from '../../infra/fs/PathKey';
import { createTestProjectSecretStorage } from './support/projectSecrets';
import { createTempDir, removeTempDir } from './support/tempDirectory';

const EXAMPLE_ROOT = path.resolve(__dirname, '../../../example');
const EXAMPLE_CF_21 = path.join(EXAMPLE_ROOT, '2.21', 'src', 'cf');
const EXAMPLE_CFE_EVOLC = path.join(EXAMPLE_ROOT, '2.21', 'src', 'cfe', 'EVOLC');

type ToolHandler = (args: Record<string, unknown>) => unknown;

interface Harness {
  readonly tools: Map<string, ToolHandler>;
  readonly mutatedFiles: string[];
  readonly gate: McpMutationGate;
}

function createHarness(workspaceRoot: string): Harness {
  const tools = new Map<string, ToolHandler>();
  const mutatedFiles: string[] = [];
  const server = {
    registerTool: (name: string, _config: unknown, handler: ToolHandler) => {
      tools.set(name, handler);
    },
  };
  const workspaceFolder: vscode.WorkspaceFolder = {
    uri: vscode.Uri.file(workspaceRoot),
    name: 'mcp-relative-paths',
    index: 0,
  };
  const services = {
    workspaceFolder,
    outputChannel: { appendLine: () => undefined },
    configurationOperationGuard: new ConfigurationOperationGuard(),
    cfeBorrowService: new CfeBorrowService(),
    cfeDiffService: new CfeDiffService(),
    configurationScaffoldService: new ConfigurationScaffoldService(),
    projectSecretStorage: createTestProjectSecretStorage(workspaceRoot),
    suppressConfigurationReloadForFiles: () => undefined,
    markChangedConfigurationByFiles: (files: string[]) => {
      mutatedFiles.push(...files);
    },
    reloadEntries: () => Promise.resolve(),
    treeProvider: {
      getEntries: () => [],
      refreshCacheForFiles: () => true,
      refresh: () => undefined,
    },
    refreshActionsView: () => undefined,
  };
  const gate = new McpMutationGate(services as never);
  const deps = { services, gate } as unknown as McpRegistrationDeps;
  registerConfigLifecycleTools(server as never, deps);
  return { tools, mutatedFiles, gate };
}

async function call(harness: Harness, name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  const handler = harness.tools.get(name);
  assert.ok(handler, `инструмент ${name} не зарегистрирован`);
  return await handler(args) as CallToolResult;
}

function text(result: CallToolResult): string {
  const part = result.content[0];
  return part.type === 'text' ? part.text : '';
}

function parseResult(result: CallToolResult): Record<string, unknown> {
  assert.notStrictEqual(result.isError, true, text(result));
  return JSON.parse(text(result)) as Record<string, unknown>;
}

function assertContainsPath(message: string, expectedPath: string): void {
  assert.ok(
    message.toLowerCase().includes(expectedPath.toLowerCase()),
    `ожидался путь «${expectedPath}» в сообщении: ${message}`
  );
}

function writeBaseConfiguration(directory: string, languageUuid: string): void {
  fs.mkdirSync(path.join(directory, 'Languages'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'Configuration.xml'),
    '<?xml version="1.0" encoding="UTF-8"?>\n'
      + '<MetaDataObject><Configuration><Properties>'
      + '<CompatibilityMode>Version8_3_24</CompatibilityMode>'
      + '<InterfaceCompatibilityMode>TaxiEnableVersion8_2</InterfaceCompatibilityMode>'
      + '</Properties></Configuration></MetaDataObject>\n',
    'utf-8'
  );
  fs.writeFileSync(
    path.join(directory, 'Languages', 'Русский.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<MetaDataObject><Language uuid="${languageUuid}"/></MetaDataObject>\n`,
    'utf-8'
  );
}

suite('McpMutationGate — единое разрешение путей от корня workspace (#347)', () => {
  let sandbox: string;
  let rootA: string;
  let rootB: string;
  let outside: string;

  setup(() => {
    sandbox = createTempDir('onecdev-mcp-relative-gate-');
    rootA = path.join(sandbox, 'a');
    rootB = path.join(sandbox, 'b');
    outside = path.join(sandbox, 'outside');
    fs.mkdirSync(rootA);
    fs.mkdirSync(rootB);
    fs.mkdirSync(outside);
  });

  teardown(() => {
    removeTempDir(sandbox);
  });

  function scope(rootPath: string) {
    return { rootPath, services: {} as never };
  }

  test('resolveWorkspaceInputPath: относительные (без префикса, ./, вложенный) и абсолютные пути', () => {
    const gate = new McpMutationGate({} as never, () => [scope(rootA)]);
    assert.strictEqual(
      gate.resolveWorkspaceInputPath(path.join('src', 'cf'), 'inputDir'),
      path.join(rootA, 'src', 'cf')
    );
    assert.strictEqual(
      gate.resolveWorkspaceInputPath(`./src/cf`, 'inputDir'),
      path.join(rootA, 'src', 'cf')
    );
    assert.strictEqual(
      gate.resolveWorkspaceInputPath(`./src/cfe/Расш`, 'inputDir'),
      path.join(rootA, 'src', 'cfe', 'Расш')
    );
    const absolute = path.join(outside, 'dump.cf');
    assert.strictEqual(gate.resolveWorkspaceInputPath(absolute, 'inputFile'), path.resolve(absolute));
    assert.strictEqual(gate.resolveWorkspaceInputPath('', 'inputFile'), '');
    assert.strictEqual(gate.resolveWorkspaceInputPath('   ', 'inputFile'), '   ');
  });

  test('resolveWorkspaceInputPath: многопапочное окно и отсутствие папок', () => {
    const multi = new McpMutationGate({} as never, () => [scope(rootA), scope(rootB)]);
    assert.throws(
      () => multi.resolveWorkspaceInputPath(path.join('src', 'cf'), 'configPath'),
      (error: unknown) => error instanceof Error
        && error.message.includes('configPath')
        && error.message.includes('неоднозначен')
        && error.message.includes(rootA)
        && error.message.includes(rootB)
    );

    const empty = new McpMutationGate({} as never, () => []);
    assert.throws(
      () => empty.resolveWorkspaceInputPath(path.join('src', 'cf'), 'configPath'),
      (error: unknown) => error instanceof Error
        && error.message.includes('configPath')
        && error.message.includes('нет открытых папок')
    );
    assert.strictEqual(empty.resolveWorkspaceInputPath(path.join(outside, 'x.cf'), 'configPath'), path.resolve(path.join(outside, 'x.cf')));
  });

  test('assertOptionalPathInScope возвращает разрешённый путь и сохраняет проверки области', () => {
    const gate = new McpMutationGate({} as never, () => [scope(rootA)]);
    const target = { path: path.join(rootA, 'target'), rootPath: rootA, services: {} as never };
    const resolveOptional = (value: string | undefined) => gate.assertOptionalPathInScope(value, target, 'configPath');
    const missing: string | undefined = resolveOptional(undefined);
    assert.strictEqual(missing, undefined);
    assert.strictEqual(gate.assertOptionalPathInScope('', target, 'configPath'), '');
    assert.strictEqual(
      gate.assertOptionalPathInScope(path.join('src', 'cf', 'Configuration.xml'), target, 'configPath'),
      path.join(rootA, 'src', 'cf', 'Configuration.xml')
    );
    assert.strictEqual(
      gate.assertOptionalPathInScope('./src/cf', target, 'configRoot'),
      path.join(rootA, 'src', 'cf')
    );
    assert.strictEqual(
      gate.assertOptionalPathInScope(path.join(outside, 'Configuration.xml'), target, 'configPath'),
      path.resolve(outside, 'Configuration.xml')
    );
    assert.strictEqual(
      gate.assertOptionalPathInScope(path.join(rootA, 'Configuration.xml'), target, 'configPath'),
      path.join(rootA, 'Configuration.xml')
    );

    const noRoots = new McpMutationGate({} as never, () => []);
    const emptyTarget = { path: path.join(rootA, 'target'), rootPath: rootA, services: {} as never };
    assert.strictEqual(noRoots.assertOptionalPathInScope(path.join('relative', 'env.json'), emptyTarget, 'configPath'), path.join('relative', 'env.json'));

    const multi = new McpMutationGate({} as never, () => [scope(rootA), scope(rootB)]);
    assert.throws(
      () => multi.assertOptionalPathInScope(path.join('relative', 'env.json'), target, 'configPath'),
      (error: unknown) => error instanceof Error && error.message.includes('неоднозначен')
    );
    assert.throws(
      () => multi.assertOptionalPathInScope(path.join(rootB, 'Configuration.xml'), target, 'configPath'),
      (error: unknown) => error instanceof Error && error.message.includes('другой папке рабочей области')
    );
  });
});

suite('MCP-инструменты — относительные пути от корня workspace (#347)', () => {
  let sandbox: string;
  let workspace: string;
  let harness: Harness;

  setup(() => {
    sandbox = createTempDir('onecdev-mcp-relative-tools-');
    workspace = path.join(sandbox, 'ws');
    fs.mkdirSync(workspace);
    harness = createHarness(workspace);
  });

  teardown(() => {
    removeTempDir(sandbox);
  });

  test('cfe_borrow: относительные и абсолютные configRoot/extensionRoot', async () => {
    const cfRoot = path.join(workspace, 'src', 'cf');
    const cfeRoot = path.join(workspace, 'src', 'cfe', 'EVOLC');
    fs.cpSync(EXAMPLE_CF_21, cfRoot, { recursive: true });
    fs.cpSync(EXAMPLE_CFE_EVOLC, cfeRoot, { recursive: true });

    for (const [variant, configRoot, extensionRoot, objectName] of [
      ['без префикса', path.join('src', 'cf'), path.join('src', 'cfe', 'EVOLC'), 'Банки'],
      ['./', './src/cf', './src/cfe/EVOLC', 'Валюты'],
      ['абсолютный', cfRoot, cfeRoot, 'Товары'],
    ] as const) {
      const result = parseResult(await call(harness, 'onecdev_cfe_borrow', {
        configRoot,
        extensionRoot,
        typeName: 'Catalog',
        objectName,
      }));
      assert.strictEqual(result.alreadyBorrowed, false, variant);
      assert.ok(fs.existsSync(path.join(cfeRoot, 'Catalogs', `${objectName}.xml`)), variant);
    }
    assert.ok(harness.mutatedFiles.length > 0);
    const rootKey = pathKey(cfeRoot) + path.sep;
    for (const file of harness.mutatedFiles) {
      assert.ok(pathKey(file).startsWith(rootKey), file);
      assert.ok(path.isAbsolute(file), file);
    }
  });

  test('cfe_diff: относительные (без префикса, ./, вложенный) и абсолютные extensionPath/configPath', async () => {
    const cfRoot = path.join(workspace, 'src', 'cf');
    const cfeRoot = path.join(workspace, 'src', 'cfe', 'EVOLC');
    fs.cpSync(EXAMPLE_CF_21, cfRoot, { recursive: true });
    fs.cpSync(EXAMPLE_CFE_EVOLC, cfeRoot, { recursive: true });

    const relativeOverview = parseResult(await call(harness, 'onecdev_cfe_diff', {
      extensionPath: path.join('src', 'cfe', 'EVOLC'),
      mode: 'overview',
    }));
    assert.strictEqual(pathKey(String(relativeOverview.extensionPath)), pathKey(cfeRoot));

    for (const [extensionPath, configPath] of [
      [path.join('src', 'cfe', 'EVOLC'), path.join('src', 'cf')],
      ['./src/cfe/EVOLC', './src/cf'],
      [cfeRoot, cfRoot],
    ] as const) {
      const result = parseResult(await call(harness, 'onecdev_cfe_diff', {
        extensionPath,
        configPath,
        mode: 'transfer',
      }));
      assert.strictEqual(pathKey(String(result.extensionPath)), pathKey(cfeRoot));
      assert.strictEqual(pathKey(String(result.configPath)), pathKey(cfRoot));
    }
  });

  test('create_extension: относительный configPath читается от корня workspace', async () => {
    const uuid = '11111111-2222-3333-4444-555555555555';
    writeBaseConfiguration(path.join(workspace, 'src', 'cf'), uuid);

    for (const [variant, outputDir, configPath] of [
      ['без префикса', path.join('out', 'Расш1'), path.join('src', 'cf', 'Configuration.xml')],
      ['./', './out/Расш2', './src/cf'],
    ] as const) {
      const result = parseResult(await call(harness, 'onecdev_create_extension', {
        name: 'Расширение1',
        noRole: true,
        outputDir,
        configPath,
      }));
      assert.ok(path.isAbsolute(String(result.rootPath)), variant);
      const languageXml = fs.readFileSync(
        path.join(path.resolve(workspace, outputDir), 'Languages', 'Русский.xml'),
        'utf-8'
      );
      assert.ok(languageXml.includes(uuid), variant);
    }
  });

  test('load_cf: относительный inputFile разрешается от корня workspace', async () => {
    const missing = await call(harness, 'onecdev_load_cf', {
      inputFile: path.join('dump', 'Тест.cf'),
      confirm: true,
    });
    assert.strictEqual(missing.isError, true);
    assert.ok(text(missing).startsWith('Файл не найден: '), text(missing));
    assertContainsPath(text(missing), path.join(workspace, 'dump', 'Тест.cf'));

    const missingDot = await call(harness, 'onecdev_load_cf', {
      inputFile: './dump/Тест.cf',
      confirm: true,
    });
    assert.strictEqual(missingDot.isError, true);
    assert.ok(text(missingDot).startsWith('Файл не найден: '), text(missingDot));
    assertContainsPath(text(missingDot), path.join(workspace, 'dump', 'Тест.cf'));
  });

  test('load_all_cfe: относительный inputDir разрешается от корня workspace', async () => {
    for (const inputDir of [path.join('dump', 'cfe'), './dump/cfe']) {
      const result = await call(harness, 'onecdev_load_all_cfe', {
        inputDir,
        confirm: true,
      });
      assert.strictEqual(result.isError, true);
      assertContainsPath(text(result), path.join(workspace, 'dump', 'cfe'));
    }
  });

  test('dump_cf/dump_all_cfe: относительные пути записи разрешаются от корня workspace', async () => {
    const dumpCf = await call(harness, 'onecdev_dump_cf', {
      outputFile: path.join('dump', 'out.cf'),
    });
    assert.strictEqual(dumpCf.isError, true);
    assert.ok(text(dumpCf).startsWith('Каталог назначения не существует: '), text(dumpCf));
    assertContainsPath(text(dumpCf), path.join(workspace, 'dump'));

    const existing = path.join(workspace, 'out.cf');
    fs.writeFileSync(existing, 'data');
    const conflict = await call(harness, 'onecdev_dump_cf', { outputFile: 'out.cf' });
    assert.strictEqual(conflict.isError, true);
    assert.ok(text(conflict).startsWith('Файл уже существует: '), text(conflict));
    assertContainsPath(text(conflict), existing);

    const dumpAll = await call(harness, 'onecdev_dump_all_cfe', {
      outputDir: path.join('no-such', 'cfe'),
    });
    assert.strictEqual(dumpAll.isError, true);
    assertContainsPath(text(dumpAll), path.join(workspace, 'no-such', 'cfe'));
  });
});
