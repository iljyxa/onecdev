import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ExternalObjectService } from '../../infra/xml/ExternalObjectService';
import { EXTENSION_MCP_TOOLS } from '../../infra/ai/AiMcpConfiguration';
import { registerExternalObjectTools } from '../../ui/mcp/registration/McpExternalObjectTools';
import { McpMutationGate } from '../../ui/mcp/registration/McpMutationGate';
import type { McpRegistrationDeps } from '../../ui/mcp/registration/McpRegistrationDeps';
import type { McpProjectScope } from '../../ui/mcp/registration/McpProjectScope';
import { UiInteractionGuard } from './support/uiInteractionGuard';
import { installFakeBuildPlatform } from './support/fakeExternalBuildPlatform';
import { removeTempDir } from './support/tempDirectory';

interface ToolConfig {
  readonly title: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly annotations?: { readonly destructiveHint?: boolean };
}

interface RegisteredTool extends ToolConfig {
  readonly name: string;
  readonly handler: (args: Record<string, unknown>) => unknown;
}

interface MockMcpServer {
  readonly tools: Map<string, RegisteredTool>;
  registerTool: (name: string, config: ToolConfig, handler: (args: Record<string, unknown>) => unknown) => void;
}

interface ProjectFixture {
  readonly folder: vscode.WorkspaceFolder;
  readonly services: Record<string, unknown>;
  readonly mutated: string[];
  readonly suppressed: string[];
}

function createProject(root: string, name: string, index: number): ProjectFixture {
  const folder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(root), name, index };
  const mutated: string[] = [];
  const suppressed: string[] = [];
  const services: Record<string, unknown> = {
    workspaceFolder: folder,
    outputChannel: { appendLine: () => undefined },
    externalObjectService: new ExternalObjectService(),
    suppressConfigurationReloadForFiles: (files: string[]) => suppressed.push(...files),
    markChangedConfigurationByFiles: (files: string[]) => mutated.push(...files),
    treeProvider: { refreshCacheForFiles: () => true, refresh: () => undefined },
    refreshActionsView: () => undefined,
  };
  return { folder, services, mutated, suppressed };
}

function createMockServer(): MockMcpServer {
  const tools = new Map<string, RegisteredTool>();
  return {
    tools,
    registerTool: (name, config, handler) => {
      tools.set(name, { name, ...config, handler });
    },
  };
}

function createHarness(projects: ProjectFixture[]): {
  server: MockMcpServer;
  tools: Map<string, RegisteredTool>;
  call: (name: string, args: Record<string, unknown>) => Promise<CallToolResult>;
} {
  const server = createMockServer();
  const scopes: McpProjectScope[] = projects.map((project) => ({
    rootPath: project.folder.uri.fsPath,
    services: project.services as never,
  }));
  const gate = new McpMutationGate(projects[0]?.services as never, () => scopes);
  const deps = {
    services: projects[0]?.services,
    xmlEditor: {},
    paths: {},
    properties: {},
    mutations: {},
    gate,
  } as unknown as McpRegistrationDeps;
  registerExternalObjectTools(server as never, deps);
  return {
    server,
    tools: server.tools,
    async call(name, args) {
      const tool = server.tools.get(name);
      assert.ok(tool, `инструмент ${name} не зарегистрирован`);
      return await tool.handler(args) as CallToolResult;
    },
  };
}

function text(result: CallToolResult): string {
  const part = result.content[0];
  return part.type === 'text' ? part.text : '';
}

function parseResult(result: CallToolResult): Record<string, unknown> {
  assert.notStrictEqual(result.isError, true, text(result));
  return JSON.parse(text(result)) as Record<string, unknown>;
}

function schemaShape(inputSchema: unknown): Record<string, boolean> {
  const shape = (inputSchema as { shape?: Record<string, { def?: { type?: string } }> }).shape;
  assert.ok(shape, 'inputSchema должен быть z.object');
  const result: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(shape)) {
    result[key] = value.def?.type === 'optional';
  }
  return result;
}

suite('MCP onecdev_build_external_object — сборка EPF/ERF', () => {
  let root: string;
  let project: ProjectFixture;
  let harness: ReturnType<typeof createHarness>;

  setup(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-mcp-build-')));
    project = createProject(root, 'workspace', 0);
    harness = createHarness([project]);
  });

  teardown(() => {
    removeTempDir(root);
  });

  test('регистрируется с ожидаемой схемой, описанием и destructiveHint', () => {
    const tool = harness.tools.get('onecdev_build_external_object');
    assert.ok(tool, 'onecdev_build_external_object должен быть зарегистрирован');
    assert.deepStrictEqual(schemaShape(tool.inputSchema), {
      objectPath: false,
      outputFile: false,
      overwrite: true,
    });
    assert.strictEqual(tool.annotations?.destructiveHint, true);
    assert.ok(tool.title.length > 0);
    assert.ok(tool.description.length <= 300);
    assert.match(tool.description, /workspace/);
    const catalogued = new Set(EXTENSION_MCP_TOOLS.map((entry) => entry.name));
    assert.ok(catalogued.has('onecdev_build_external_object'), 'нет записи в EXTENSION_MCP_TOOLS');
  });

  test('успешная сборка через фейковый 1cv8: outcome/changedFiles, gate, относительные пути, без UI', async () => {
    installFakeBuildPlatform(root);
    new ExternalObjectService().createExternalDataProcessor({
      name: 'Обработка',
      outputDir: path.join(root, 'src'),
    });
    const ui = new UiInteractionGuard();
    let result: CallToolResult;
    try {
      result = await harness.call('onecdev_build_external_object', {
        objectPath: path.join('src', 'Обработка.xml'),
        outputFile: path.join('build', 'Обработка.epf'),
      });
      ui.assertNoUi();
    } finally {
      ui.dispose();
    }
    const data = parseResult(result);
    const workspaceRoot = project.folder.uri.fsPath;
    const outputFile = path.join(workspaceRoot, 'build', 'Обработка.epf');
    assert.strictEqual(data.outcome, 'done');
    assert.strictEqual(data.kind, 'epf');
    assert.strictEqual(data.sourceFile, path.join(workspaceRoot, 'src', 'Обработка.xml'));
    assert.strictEqual(data.outputFile, outputFile);
    assert.strictEqual(data.overwritten, false);
    assert.deepStrictEqual(data.changedFiles, [outputFile]);
    assert.ok(fs.existsSync(outputFile));
    assert.deepStrictEqual(project.mutated, [outputFile]);
    assert.deepStrictEqual(project.suppressed, [outputFile]);
  });

  test('overwrite: существующий файл отклоняется без флага и заменяется с overwrite: true', async () => {
    installFakeBuildPlatform(root);
    const service = new ExternalObjectService();
    const objectXml = service.createExternalDataProcessor({ name: 'Обработка', outputDir: path.join(root, 'src') }).rootPath;
    const outputFile = path.join(root, 'build', 'Обработка.epf');
    fs.mkdirSync(path.dirname(outputFile));
    fs.writeFileSync(outputFile, 'old');

    const rejected = await harness.call('onecdev_build_external_object', { objectPath: objectXml, outputFile });
    assert.strictEqual(rejected.isError, true);
    assert.match(text(rejected), /уже существует/);
    assert.strictEqual(fs.readFileSync(outputFile, 'utf-8'), 'old');
    assert.deepStrictEqual(project.mutated, []);

    const replaced = await harness.call('onecdev_build_external_object', {
      objectPath: objectXml,
      outputFile,
      overwrite: true,
    });
    const data = parseResult(replaced);
    assert.strictEqual(data.outcome, 'done');
    assert.strictEqual(data.overwritten, true);
    assert.deepStrictEqual(data.changedFiles, [outputFile]);
    assert.strictEqual(fs.readFileSync(outputFile, 'utf-8'), 'fake-external-object:Обработка.xml');
  });

  test('границы workspace: outputFile и objectPath вне workspace, симлинк наружу — отказ без вызовов', async () => {
    const outside = path.join(root, '..', `${path.basename(root)}-outside`);
    fs.mkdirSync(outside, { recursive: true });
    try {
      const service = new ExternalObjectService();
      const source = service.createExternalDataProcessor({ name: 'Обработка', outputDir: path.join(root, 'src') }).rootPath;
      const outsideSource = service.createExternalDataProcessor({ name: 'Чужая', outputDir: outside }).rootPath;

      const outsideOutput = await harness.call('onecdev_build_external_object', {
        objectPath: source,
        outputFile: path.join(outside, 'out.epf'),
      });
      assert.strictEqual(outsideOutput.isError, true);
      assert.match(text(outsideOutput), /вне рабочего пространства/);

      const outsideObject = await harness.call('onecdev_build_external_object', {
        objectPath: outsideSource,
        outputFile: path.join(root, 'out.epf'),
      });
      assert.strictEqual(outsideObject.isError, true);
      assert.match(text(outsideObject), /вне рабочего пространства/);

      const link = path.join(root, 'link-out');
      fs.symlinkSync(outside, link, 'junction');
      const viaLink = await harness.call('onecdev_build_external_object', {
        objectPath: source,
        outputFile: path.join(link, 'out.epf'),
      });
      assert.strictEqual(viaLink.isError, true);
      assert.match(text(viaLink), /вне рабочего пространства/);
      assert.deepStrictEqual(project.mutated, []);
      assert.ok(!fs.existsSync(path.join(outside, 'out.epf')));
    } finally {
      removeTempDir(outside);
    }
  });

  test('многопапочное окно: относительный путь неоднозначен, source и output из разных проектов отклоняются', async () => {
    const rootA = path.join(root, 'a');
    const rootB = path.join(root, 'b');
    fs.mkdirSync(rootA);
    fs.mkdirSync(rootB);
    const projectA = createProject(rootA, 'a', 0);
    const projectB = createProject(rootB, 'b', 1);
    const multi = createHarness([projectA, projectB]);
    installFakeBuildPlatform(rootB);
    const service = new ExternalObjectService();
    const sourceInA = service.createExternalDataProcessor({ name: 'ОбработкаA', outputDir: path.join(rootA, 'src') }).rootPath;
    const sourceInB = service.createExternalDataProcessor({ name: 'ОбработкаB', outputDir: path.join(rootB, 'src') }).rootPath;

    const ambiguous = await multi.call('onecdev_build_external_object', {
      objectPath: sourceInB,
      outputFile: path.join('build', 'ОбработкаB.epf'),
    });
    assert.strictEqual(ambiguous.isError, true);
    assert.match(text(ambiguous), /неоднозначен/);

    const crossProject = await multi.call('onecdev_build_external_object', {
      objectPath: sourceInA,
      outputFile: path.join(rootB, 'build', 'Обработка.epf'),
    });
    assert.strictEqual(crossProject.isError, true);
    assert.match(text(crossProject), /objectPath/);
    assert.match(text(crossProject), /другой папке рабочей области/);
    assert.deepStrictEqual(projectA.mutated, []);
    assert.deepStrictEqual(projectB.mutated, []);

    const ok = await multi.call('onecdev_build_external_object', {
      objectPath: sourceInB,
      outputFile: path.join(rootB, 'build', 'ОбработкаB.epf'),
    });
    const data = parseResult(ok);
    const outputFile = path.join(rootB, 'build', 'ОбработкаB.epf');
    assert.strictEqual(data.outcome, 'done');
    assert.deepStrictEqual(data.changedFiles, [outputFile]);
    assert.deepStrictEqual(projectB.mutated, [outputFile]);
    assert.deepStrictEqual(projectA.mutated, []);
  });

  test('ошибка сборки возвращает isError без UI и без записи target', async () => {
    fs.writeFileSync(
      path.join(root, 'env.json'),
      JSON.stringify({ default: { '--path': path.join(root, 'нет-платформы', '1cv8') } }),
      'utf-8'
    );
    const source = new ExternalObjectService().createExternalDataProcessor({
      name: 'Обработка',
      outputDir: path.join(root, 'src'),
    }).rootPath;
    const outputFile = path.join(root, 'build', 'Обработка.epf');
    const ui = new UiInteractionGuard();
    let result: CallToolResult;
    try {
      result = await harness.call('onecdev_build_external_object', { objectPath: source, outputFile });
      ui.assertNoUi();
    } finally {
      ui.dispose();
    }
    assert.strictEqual(result.isError, true);
    assert.match(text(result), /Не найден исполняемый файл 1С/);
    assert.ok(!fs.existsSync(outputFile));
    assert.deepStrictEqual(project.mutated, []);
  });
});
