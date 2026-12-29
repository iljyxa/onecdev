/**
 * #346: после создания конфигурации/расширения через MCP в пустом workspace
 * `onecdev_workspace_overview` сразу видит новый корень, без ручного
 * `onecdev_execute_command {"command":"onecdev.refresh"}`.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { isConfigurationRootXmlPath } from '../../infra/fs/ConfigLocator';
import { ConfigurationScaffoldService } from '../../infra/xml/ConfigurationScaffoldService';
import { ConfigurationXmlEditor } from '../../infra/xml';
import type { McpCommandServices } from '../../ui/mcp/registration/McpProjectScope';
import { McpMutationGate } from '../../ui/mcp/registration/McpMutationGate';
import { V8McpServer } from '../../ui/mcp/V8McpServer';
import type { ProjectContextRuntime } from '../../ui/workspace/ProjectContextRuntime';
import { createTestProjectRuntime, workspaceFolderOf } from './support/projectContextHarness';
import { createMapSecretStore } from './support/projectSecrets';
import { createTempDir, removeTempDir } from './support/tempDirectory';

type ToolHandler = (args: Record<string, unknown>, extra?: unknown) => unknown;

function text(result: CallToolResult): string {
  const part = result.content[0];
  return part.type === 'text' ? part.text : '';
}

function createEmptyRuntime(parent: string, name: string): { runtime: ProjectContextRuntime; tools: Map<string, ToolHandler> } {
  const root = path.join(parent, name);
  fs.mkdirSync(root, { recursive: true });
  const { runtime } = createTestProjectRuntime(root, {
    secrets: createMapSecretStore(),
    storageRoot: path.join(parent, `${name}-storage`),
  });
  const tools = new Map<string, ToolHandler>();
  const mockServer = {
    registerTool: (toolName: string, _config: unknown, handler: ToolHandler) => {
      tools.set(toolName, handler);
    },
  };
  const server = new V8McpServer(runtime.services, new ConfigurationXmlEditor(), root, '0.0.0-test');
  (server as unknown as { registerTools(transport: unknown): void }).registerTools(mockServer);
  return { runtime, tools };
}

async function call(tools: Map<string, ToolHandler>, name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
  const handler = tools.get(name);
  assert.ok(handler, `инструмент ${name} не зарегистрирован`);
  return await Promise.resolve(handler(args, { signal: new AbortController().signal })) as CallToolResult;
}

function parseOverview(result: CallToolResult): {
  mainConfigurations: { name: string }[];
  extensions: { name: string }[];
} {
  assert.notStrictEqual(result.isError, true, text(result));
  return JSON.parse(text(result)) as { mainConfigurations: { name: string }[]; extensions: { name: string }[] };
}

suite('MCP: создание конфигурации/расширения обновляет состав корней без onecdev.refresh (#346)', function () {
  this.timeout(30_000);
  let parent: string;

  setup(() => {
    parent = createTempDir('onecdev-mcp-create-refresh-');
  });

  teardown(() => {
    removeTempDir(parent);
  });

  test('create_configuration в пустом workspace: workspace_overview сразу показывает конфигурацию', async () => {
    const { runtime, tools } = createEmptyRuntime(parent, 'empty-cf');
    try {
      await runtime.ready;
      const outputDir = path.join(runtime.folder.uri.fsPath, 'src', 'cf');
      const created = await call(tools, 'onecdev_create_configuration', { name: 'ТестMCP', outputDir });
      assert.notStrictEqual(created.isError, true, text(created));

      const overview = parseOverview(await call(tools, 'onecdev_workspace_overview'));
      assert.deepStrictEqual(overview.mainConfigurations.map((item) => item.name), ['ТестMCP']);
      assert.deepStrictEqual(overview.extensions, []);
    } finally {
      await runtime.close();
    }
  });

  test('create_extension в пустом workspace: workspace_overview сразу показывает расширение', async () => {
    const { runtime, tools } = createEmptyRuntime(parent, 'empty-cfe');
    try {
      await runtime.ready;
      const outputDir = path.join(runtime.folder.uri.fsPath, 'src', 'cfe', 'ТестРасширение');
      const created = await call(tools, 'onecdev_create_extension', {
        name: 'РасширениеMCP',
        outputDir,
        noRole: true,
      });
      assert.notStrictEqual(created.isError, true, text(created));

      const overview = parseOverview(await call(tools, 'onecdev_workspace_overview'));
      assert.deepStrictEqual(overview.mainConfigurations, []);
      assert.deepStrictEqual(overview.extensions.map((item) => item.name), ['РасширениеMCP']);
    } finally {
      await runtime.close();
    }
  });

  test('#341: compatibilityMode-версия нормализуется в XML CF/CFE, неизвестное значение — ошибка без файла', async () => {
    const { runtime, tools } = createEmptyRuntime(parent, 'compat-mode');
    try {
      await runtime.ready;
      const workspaceRoot = runtime.folder.uri.fsPath;

      const cfDir = path.join(workspaceRoot, 'src', 'cf');
      const cfCreated = await call(tools, 'onecdev_create_configuration', {
        name: 'СовместимостьCF', outputDir: cfDir, compatibilityMode: '8.3.27',
      });
      assert.notStrictEqual(cfCreated.isError, true, text(cfCreated));
      const cfXml = fs.readFileSync(path.join(cfDir, 'Configuration.xml'), 'utf-8');
      assert.ok(cfXml.includes('<CompatibilityMode>Version8_3_27</CompatibilityMode>'), cfXml);
      assert.ok(cfXml.includes('<ConfigurationExtensionCompatibilityMode>Version8_3_27</ConfigurationExtensionCompatibilityMode>'), cfXml);

      const badCfDir = path.join(workspaceRoot, 'src', 'bad-cf');
      const cfFailed = await call(tools, 'onecdev_create_configuration', {
        name: 'ПлохаяCF', outputDir: badCfDir, compatibilityMode: '8.3.99',
      });
      assert.strictEqual(cfFailed.isError, true);
      assert.ok(text(cfFailed).includes('Неизвестный режим совместимости'), text(cfFailed));
      assert.strictEqual(fs.existsSync(path.join(badCfDir, 'Configuration.xml')), false);

      const cfeDir = path.join(workspaceRoot, 'src', 'cfe', 'СовместимостьCFE');
      const cfeCreated = await call(tools, 'onecdev_create_extension', {
        name: 'СовместимостьCFE', outputDir: cfeDir, compatibilityMode: 'Version8_3_27', noRole: true,
      });
      assert.notStrictEqual(cfeCreated.isError, true, text(cfeCreated));
      const cfeXml = fs.readFileSync(path.join(cfeDir, 'Configuration.xml'), 'utf-8');
      assert.ok(cfeXml.includes('<ConfigurationExtensionCompatibilityMode>Version8_3_27</ConfigurationExtensionCompatibilityMode>'), cfeXml);

      const badCfeDir = path.join(workspaceRoot, 'src', 'cfe', 'ПлохаяCFE');
      const cfeFailed = await call(tools, 'onecdev_create_extension', {
        name: 'ПлохаяCFE', outputDir: badCfeDir, compatibilityMode: 'Unknown', noRole: true,
      });
      assert.strictEqual(cfeFailed.isError, true);
      assert.ok(text(cfeFailed).includes('Неизвестный режим совместимости'), text(cfeFailed));
      assert.strictEqual(fs.existsSync(path.join(badCfeDir, 'Configuration.xml')), false);
    } finally {
      await runtime.close();
    }
  });
});

suite('isConfigurationRootXmlPath — штатные места Configuration.xml', () => {
  const root = path.join(os.tmpdir(), 'onecdev-config-root-helper');

  test('распознаёт только src/cf и прямой дочерний каталог src/cfe', () => {
    assert.strictEqual(isConfigurationRootXmlPath(root, path.join(root, 'src', 'cf', 'Configuration.xml')), true);
    assert.strictEqual(isConfigurationRootXmlPath(root, path.join(root, 'src', 'cfe', 'EVOLC', 'Configuration.xml')), true);
    assert.strictEqual(isConfigurationRootXmlPath(root, path.join(root, 'src', 'cf', 'Other.xml')), false);
    assert.strictEqual(isConfigurationRootXmlPath(root, path.join(root, 'Configuration.xml')), false);
    assert.strictEqual(isConfigurationRootXmlPath(root, path.join(root, 'docs', 'cf', 'Configuration.xml')), false);
    assert.strictEqual(isConfigurationRootXmlPath(root, path.join(root, 'src', 'other', 'Configuration.xml')), false);
    assert.strictEqual(isConfigurationRootXmlPath(root, path.join(root, 'src', 'cfe', 'Configuration.xml')), false);
    assert.strictEqual(isConfigurationRootXmlPath(root, path.join(root, 'src', 'cfe', '.hidden', 'Configuration.xml')), false);
  });
});

interface GateFixture {
  readonly services: McpCommandServices;
  readonly events: string[];
  readonly lines: string[];
  readonly counts: { reload: number; refreshCache: number; refresh: number };
}

function createGateFixture(
  root: string,
  entries: { rootPath: string; kind: 'cf' | 'cfe' }[],
  reloaded: () => Promise<void> | void = () => undefined
): GateFixture {
  const events: string[] = [];
  const lines: string[] = [];
  const counts = { reload: 0, refreshCache: 0, refresh: 0 };
  const services = {
    workspaceFolder: workspaceFolderOf(root),
    outputChannel: { appendLine: (line: string) => { lines.push(line); } },
    suppressConfigurationReloadForFiles: () => { events.push('suppress'); },
    markChangedConfigurationByFiles: () => { events.push('mark'); },
    reloadEntries: () => {
      counts.reload += 1;
      events.push('reload');
      return Promise.resolve(reloaded()).then(() => { events.push('reload-done'); });
    },
    treeProvider: {
      getEntries: () => entries,
      refreshCacheForFiles: () => {
        counts.refreshCache += 1;
        events.push('refresh-cache');
        return true;
      },
      refresh: () => {
        counts.refresh += 1;
        events.push('refresh');
      },
    },
    refreshActionsView: () => { events.push('actions'); },
  } as unknown as McpCommandServices;
  return { services, events, lines, counts };
}

suite('McpMutationGate: изменение состава корней — reloadEntries после post-mutation (#346)', () => {
  let parent: string;

  setup(() => {
    parent = createTempDir('onecdev-gate-roots-');
  });

  teardown(() => {
    removeTempDir(parent);
  });

  test('новый корень src/cf: полный reloadEntries вместо точечного refresh, действия обновляются после reload', async () => {
    const root = path.join(parent, 'project');
    const created = new ConfigurationScaffoldService().createConfiguration({
      name: 'НоваяКонфигурация',
      outputDir: path.join(root, 'src', 'cf'),
    });
    const fixture = createGateFixture(root, []);
    const gate = new McpMutationGate(fixture.services);

    const pending = gate.afterMutationAsync(created.changedFiles, fixture.services);
    assert.ok(pending instanceof Promise);
    await pending;

    assert.strictEqual(fixture.counts.reload, 1);
    assert.strictEqual(fixture.counts.refreshCache, 0);
    assert.strictEqual(fixture.counts.refresh, 0);
    assert.ok(fixture.events.indexOf('actions') > fixture.events.indexOf('reload-done'));
  });

  test('синхронный afterMutation при смене корней не роняет вызов и журналирует отказ reloadEntries', async () => {
    const root = path.join(parent, 'project');
    const created = new ConfigurationScaffoldService().createConfiguration({
      name: 'СбойПеречитывания',
      outputDir: path.join(root, 'src', 'cf'),
    });
    const fixture = createGateFixture(root, [], () => Promise.reject(new Error('boom')));
    const gate = new McpMutationGate(fixture.services);

    assert.doesNotThrow(() => {
      gate.afterMutation(created.changedFiles, fixture.services);
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.strictEqual(fixture.counts.reload, 1);
    assert.ok(fixture.lines.some((line) => line.includes('boom')), fixture.lines.join('\n'));
  });

  test('корень уже известен: точечное обновление дерева без reloadEntries', () => {
    const root = path.join(parent, 'project');
    const created = new ConfigurationScaffoldService().createConfiguration({
      name: 'СуществующаяКонфигурация',
      outputDir: path.join(root, 'src', 'cf'),
    });
    const configRoot = path.join(root, 'src', 'cf');
    const fixture = createGateFixture(root, [{ rootPath: configRoot, kind: 'cf' }]);
    const gate = new McpMutationGate(fixture.services);

    const pending = gate.afterMutationAsync(created.changedFiles, fixture.services);

    assert.strictEqual(pending, undefined);
    assert.strictEqual(fixture.counts.reload, 0);
    assert.strictEqual(fixture.counts.refreshCache, 1);
    assert.strictEqual(fixture.counts.refresh, 0);
  });

  test('устаревший вид корня при том же числе корней: перечитывание состава корней', async () => {
    const root = path.join(parent, 'project');
    const created = new ConfigurationScaffoldService().createConfiguration({
      name: 'СменившийВидКорень',
      outputDir: path.join(root, 'src', 'cf'),
    });
    const configRoot = path.join(root, 'src', 'cf');
    const fixture = createGateFixture(root, [{ rootPath: configRoot, kind: 'cfe' }]);
    const gate = new McpMutationGate(fixture.services);

    await gate.afterMutationAsync(created.changedFiles, fixture.services);

    assert.strictEqual(fixture.counts.reload, 1);
    assert.strictEqual(fixture.counts.refreshCache, 0);
  });

  test('многопапочное окно: исключает корни других проектов и перечитывает корни целевого', async () => {
    const rootA = path.join(parent, 'project-a');
    const rootB = path.join(parent, 'project-b');
    fs.mkdirSync(rootA, { recursive: true });
    const created = new ConfigurationScaffoldService().createConfiguration({
      name: 'ВторойПроект',
      outputDir: path.join(rootB, 'src', 'cf'),
    });
    const scopeA = createGateFixture(rootA, []);
    const scopeB = createGateFixture(rootB, []);
    const gate = new McpMutationGate(scopeB.services, () => [
      { rootPath: rootA, services: scopeA.services },
      { rootPath: rootB, services: scopeB.services },
    ]);

    await gate.afterMutationAsync(created.changedFiles, scopeB.services);

    assert.strictEqual(scopeB.counts.reload, 1);
    assert.strictEqual(scopeA.counts.reload, 0);
  });
});
