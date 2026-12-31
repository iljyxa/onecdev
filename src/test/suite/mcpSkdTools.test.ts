import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import * as vscode from 'vscode';
import { ProjectSecretStorage } from '../../infra/environment/ProjectSecretStorage';
import { RepositoryService } from '../../infra/repository/RepositoryService';
import { ConfigurationScaffoldService, DataCompositionSchemaService, MetadataXmlCreator } from '../../infra/xml';
import type { SkdCompileResult, SkdEditResult, SkdInfoResult, SkdValidationResult } from '../../infra/xml/DataCompositionSchemaService';
import { McpMetadataPathService } from '../../ui/mcp/McpMetadataPathService';
import { McpMutationGate } from '../../ui/mcp/registration/McpMutationGate';
import type { McpCommandServices, McpRegistrationDeps } from '../../ui/mcp/registration/McpRegistrationDeps';
import { registerTemplateTools } from '../../ui/mcp/registration/McpTemplateTools';
import { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';
import { diffSnapshots, snapshotTree } from './support/fsSnapshot';
import { createMapSecretStore } from './support/repositoryLockFixtures';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const OWNER = 'Запасы';
const TEMPLATE = 'ОсновнаяСхемаКомпоновкиДанных';
const CANONICAL = `Отчеты.${OWNER}.Макет.${TEMPLATE}`;
const BODY_PATH = path.join('Reports', OWNER, 'Templates', TEMPLATE, 'Ext', 'Template.xml');
const DESCRIPTOR_PATH = path.join('Reports', OWNER, 'Templates', `${TEMPLATE}.xml`);
const COMPILE_ARGS = { definition: { dataSets: [{ name: 'Товары', query: 'ВЫБРАТЬ 1 КАК Номер', fields: ['Номер'] }] } };
const EDIT_ARGS = { operation: 'set-query', dataSet: 'Цены', value: 'ВЫБРАТЬ 1 КАК Номер' };

suite('MCP-инструменты СКД (#287)', () => {
  let temp: string;
  let root: string;
  let body: string;
  let descriptor: string;
  let tree: MetadataTreeProvider | undefined;
  let server: McpServer | undefined;
  let client: Client | undefined;
  let changed: string[][];

  setup(async () => {
    temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-mcp-skd-')));
    root = path.join(temp, 'cf');
    body = path.join(root, BODY_PATH);
    descriptor = path.join(root, DESCRIPTOR_PATH);
    new ConfigurationScaffoldService().createConfiguration({ name: 'Тест', outputDir: root });
    const creator = new MetadataXmlCreator();
    const owner = creator.addRootObject({ configRoot: root, kind: 'Report', name: OWNER });
    assert.ok(owner.success, owner.errors.join('\n'));
    const template = creator.addChildElement({
      ownerObjectXmlPath: path.join(root, 'Reports', `${OWNER}.xml`),
      childTag: 'Template',
      name: TEMPLATE,
      templateType: 'DataCompositionSchema',
    });
    assert.ok(template.success, template.errors.join('\n'));
    const fixture = path.join(REPO_ROOT, 'example', '2.20', 'src', 'cf');
    fs.copyFileSync(path.join(fixture, BODY_PATH), body);
    fs.copyFileSync(path.join(fixture, DESCRIPTOR_PATH), descriptor);

    tree = new MetadataTreeProvider([{ rootPath: root, kind: 'cf' }], vscode.Uri.file(REPO_ROOT), path.join(temp, 'cache'));
    changed = [];
    const services = {
      treeProvider: tree,
      dataCompositionSchemaService: new DataCompositionSchemaService(),
      repositoryService: new RepositoryService(temp, new ProjectSecretStorage(createMapSecretStore(), temp)),
      suppressConfigurationReloadForFiles: () => undefined,
      markChangedConfigurationByFiles: (files: string[]) => changed.push(files),
      refreshActionsView: () => undefined,
    } as unknown as McpCommandServices;
    const paths = new McpMetadataPathService(tree);
    const gate = new McpMutationGate(services);
    server = new McpServer({ name: 'skd-test', version: '1.0.0' });
    registerTemplateTools(server, { services, paths, gate } as McpRegistrationDeps);
    client = new Client({ name: 'skd-test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  teardown(async () => {
    await client?.close();
    await server?.close();
    tree?.dispose();
    client = undefined;
    server = undefined;
    tree = undefined;
    fs.rmSync(temp, { recursive: true, force: true });
  });

  async function call(tool: string, args: Record<string, unknown> = {}) {
    assert.ok(client);
    return client.callTool({ name: tool, arguments: { path: CANONICAL, ...args } });
  }

  async function read<T>(tool: string, args?: Record<string, unknown>): Promise<T> {
    const result = await call(tool, args);
    const [{ text }] = result.content as { text: string }[];
    assert.ok(!result.isError, text);
    return JSON.parse(text) as T;
  }

  for (const mode of ['overview', 'query']) {
    test(`info (${mode}) возвращает наборы и запросы реальной схемы`, async () => {
      const result = await read<SkdInfoResult>('onecdev_skd_info', { mode });
      assert.strictEqual(result.templatePath, body);
      assert.ok(result.dataSets.some(({ name }) => name === 'ТоварыИПоступление'));
      assert.match(result.dataSets.find(({ name }) => name === 'Цены')?.query ?? '', /ВЫБРАТЬ/u);
    });
  }

  test('validate проверяет реальную схему', async () => {
    const result = await read<SkdValidationResult>('onecdev_validate_skd', { detailed: true });
    assert.strictEqual(result.templatePath, body);
    assert.strictEqual(result.errors, 0, result.lines.join('\n'));
    assert.ok(result.issues.some(({ severity, message }) => severity === 'ok' && message === 'XML корректно разобран.'));
  });

  for (const [tool, args, dataSet, query] of [
    ['onecdev_compile_skd', COMPILE_ARGS, 'Товары', COMPILE_ARGS.definition.dataSets[0].query],
    ['onecdev_edit_skd', EDIT_ARGS, EDIT_ARGS.dataSet, EDIT_ARGS.value],
  ] as const) {
    test(`${tool} меняет только содержимое и сообщает шлюзу его путь`, async () => {
      const originalDescriptor = fs.readFileSync(descriptor);
      const before = snapshotTree(root);
      const result = await read<SkdCompileResult | SkdEditResult>(tool, args);
      assert.deepStrictEqual(result.changedFiles, [body]);
      assert.deepStrictEqual(changed, [[body]]);
      assert.deepStrictEqual(diffSnapshots(before, snapshotTree(root)), [BODY_PATH]);
      assert.deepStrictEqual(fs.readFileSync(descriptor), originalDescriptor);
      const updated = await read<SkdInfoResult>('onecdev_skd_info', { mode: 'query' });
      assert.strictEqual(updated.dataSets.find(({ name }) => name === dataSet)?.query, query);
    });
  }

  test('все инструменты сообщают об отсутствующем содержимом без записи', async () => {
    fs.unlinkSync(body);
    const before = snapshotTree(root);
    for (const [tool, args] of [
      ['onecdev_skd_info', {}],
      ['onecdev_validate_skd', {}],
      ['onecdev_compile_skd', COMPILE_ARGS],
      ['onecdev_edit_skd', EDIT_ARGS],
    ] as const) {
      const result = await call(tool, args);
      assert.strictEqual(result.isError, true, tool);
      const [{ text }] = result.content as { text: string }[];
      assert.match(text, /не найдено содержимое макета/iu);
      assert.ok(text.includes(body), text);
    }
    assert.deepStrictEqual(diffSnapshots(before, snapshotTree(root)), []);
    assert.deepStrictEqual(changed, []);
  });

  test('compile_skd и edit_skd возвращают путь к полю DSL и формат value без записи', async () => {
    const before = snapshotTree(root);
    const compileResult = await call('onecdev_compile_skd', { definition: { dataSets: [{ query: 'ВЫБРАТЬ 1' }] } });
    assert.strictEqual(compileResult.isError, true);
    const compileText = (compileResult.content as { text: string }[])[0].text;
    assert.match(compileText, /SKD DSL: поле "definition\.dataSets\[0\]\.name" — обязательное поле/);
    assert.match(compileText, /onecdev_get_dsl_schema с kind="skd"/);

    const editResult = await call('onecdev_edit_skd', { operation: 'rename-parameter', value: 'Плохо' });
    assert.strictEqual(editResult.isError, true);
    const editText = (editResult.content as { text: string }[])[0].text;
    assert.match(editText, /SKD edit DSL: поле "value" для операции "rename-parameter" — ожидается формат: СтароеИмя => НовоеИмя/);
    assert.match(editText, /onecdev_get_dsl_schema с kind="skd-edit"/);
    assert.deepStrictEqual(diffSnapshots(before, snapshotTree(root)), []);
    assert.deepStrictEqual(changed, []);
  });

  test('compile отклоняет макет другого типа без записи', async () => {
    const xml = fs.readFileSync(descriptor, 'utf8');
    fs.writeFileSync(descriptor, xml.replace('DataCompositionSchema', 'SpreadsheetDocument'));
    const before = snapshotTree(root);
    const result = await call('onecdev_compile_skd', COMPILE_ARGS);
    assert.strictEqual(result.isError, true);
    const [{ text }] = result.content as { text: string }[];
    assert.match(text, /должен иметь тип «Схема компоновки данных»/u);
    assert.deepStrictEqual(diffSnapshots(before, snapshotTree(root)), []);
    assert.deepStrictEqual(changed, []);
  });
});
