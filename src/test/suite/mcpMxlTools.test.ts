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
import { ConfigurationScaffoldService, MetadataXmlCreator, MxlTemplateService } from '../../infra/xml';
import type { MxlCanonicalDefinition, MxlCompileResult, MxlDefinition, MxlInfoResult, MxlValidationResult } from '../../infra/xml';
import { McpMetadataPathService } from '../../ui/mcp/McpMetadataPathService';
import { resolveTemplateXmlByCanonical } from '../../ui/mcp/McpPathResolvers';
import { McpMutationGate } from '../../ui/mcp/registration/McpMutationGate';
import type { McpCommandServices, McpRegistrationDeps } from '../../ui/mcp/registration/McpRegistrationDeps';
import { registerTemplateTools } from '../../ui/mcp/registration/McpTemplateTools';
import { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';
import { diffSnapshots, snapshotTree } from './support/fsSnapshot';
import { createMapSecretStore } from './support/repositoryLockFixtures';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const OWNER = 'Контрагенты';
const CASES = [
  { kind: 'Template', name: 'Печать', configDir: 'cf' },
  { kind: 'CommonTemplate', name: 'Печать', configDir: 'cf' },
  { kind: 'CommonTemplate', name: 'CommonTemplates', configDir: 'CommonTemplates' },
] as const;
const DEFINITION: MxlDefinition = {
  columns: 5,
  areas: [{ name: 'Шапка', rows: [{ cells: [{ col: 1, param: 'Номер' }] }, { empty: 1 }] }],
};

suite('MCP-инструменты MXL (#285)', () => {
  for (const { kind, name, configDir } of CASES) {
    suite(`${kind} ${name}`, () => {
      const canonical = kind === 'Template' ? `Справочники.${OWNER}.Макет.${name}` : `ОбщиеМакеты.${name}`;
      let temp: string;
      let root: string;
      let descriptor: string;
      let body: string;
      let tree: MetadataTreeProvider | undefined;
      let server: McpServer | undefined;
      let client: Client | undefined;
      let paths: McpMetadataPathService;
      let changed: string[][];

      setup(async () => {
        temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-mcp-mxl-')));
        root = path.join(temp, configDir);
        new ConfigurationScaffoldService().createConfiguration({ name: 'Тест', outputDir: root });
        const creator = new MetadataXmlCreator();
        const ownerXml = path.join(root, 'Catalogs', `${OWNER}.xml`);
        const templatesDir = kind === 'Template'
          ? path.join(root, 'Catalogs', OWNER, 'Templates')
          : path.join(root, 'CommonTemplates');
        descriptor = path.join(templatesDir, `${name}.xml`);
        body = path.join(templatesDir, name, 'Ext', 'Template.xml');

        if (kind === 'Template') {
          const owner = creator.addRootObject({ configRoot: root, kind: 'Catalog', name: OWNER });
          assert.ok(owner.success, owner.errors.join('\n'));
        }
        const template = kind === 'Template'
          ? creator.addChildElement({
            ownerObjectXmlPath: ownerXml, childTag: 'Template', name, templateType: 'SpreadsheetDocument',
          })
          : creator.addRootObject({
            configRoot: root, kind: 'CommonTemplate', name, templateType: 'SpreadsheetDocument',
          });
        assert.ok(template.success, template.errors.join('\n'));
        assert.ok(fs.existsSync(descriptor), descriptor);

        const mxlTemplateService = new MxlTemplateService();
        mxlTemplateService.compile({ outputPath: body, definition: DEFINITION });
        tree = new MetadataTreeProvider([{ rootPath: root, kind: 'cf' }], vscode.Uri.file(REPO_ROOT), path.join(temp, 'cache'));
        changed = [];
        const services = {
          treeProvider: tree,
          mxlTemplateService,
          repositoryService: new RepositoryService(temp, new ProjectSecretStorage(createMapSecretStore(), temp)),
          suppressConfigurationReloadForFiles: () => undefined,
          markChangedConfigurationByFiles: (files: string[]) => changed.push(files),
          refreshActionsView: () => undefined,
        } as unknown as McpCommandServices;
        paths = new McpMetadataPathService(tree);
        const gate = new McpMutationGate(services);
        server = new McpServer({ name: 'mxl-test', version: '1.0.0' });
        registerTemplateTools(server, { services, paths, gate } as McpRegistrationDeps);
        client = new Client({ name: 'mxl-test-client', version: '1.0.0' });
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
        return await client.callTool({ name: tool, arguments: { path: canonical, ...args } });
      }

      async function read<T>(tool: string, args?: Record<string, unknown>): Promise<T> {
        const result = await call(tool, args);
        const content = result.content as { type: 'text'; text: string }[];
        assert.ok(!result.isError, content[0].text);
        return JSON.parse(content[0].text) as T;
      }

      test('info читает размеры и именованную область из тела макета', async () => {
        const info = await read<MxlInfoResult>('onecdev_mxl_info');
        assert.strictEqual(info.templatePath, body);
        assert.strictEqual(info.rows, 2);
        assert.strictEqual(info.columns, 5);
        assert.deepStrictEqual(info.areas.map(({ name, params }) => ({ name, params })), [{ name: 'Шапка', params: ['Номер'] }]);
      });

      test('резолвер дескриптора по тому же канону возвращает файл описания макета', () => {
        assert.strictEqual(resolveTemplateXmlByCanonical(paths, canonical), descriptor);
      });

      test('validate проверяет тело макета', async () => {
        const result = await read<MxlValidationResult>('onecdev_validate_mxl');
        assert.strictEqual(result.templatePath, body);
        assert.strictEqual(result.errors, 0, result.lines.join('\n'));
      });

      test('validate ловит NaN в индексе ячейки и не даёт ложного «всё хорошо»', async () => {
        const original = fs.readFileSync(body, 'utf-8');
        fs.writeFileSync(body, original.replace('<i>0</i>', '<i>NaN</i>'), 'utf-8');
        const result = await read<MxlValidationResult>('onecdev_validate_mxl');
        assert.ok(result.errors > 0, result.lines.join('\n'));
        assert.ok(result.lines.join('\n').includes('NaN'));
        fs.writeFileSync(body, original.replace('<i>0</i>', '<i>NaN</i>').replace('<index>0</index>', '<index>-1</index>'), 'utf-8');
        const limited = await read<MxlValidationResult>('onecdev_validate_mxl', { maxErrors: 1 });
        const detailed = await read<MxlValidationResult>('onecdev_validate_mxl', { detailed: true });
        assert.strictEqual(limited.issues.length, 1);
        assert.ok(detailed.errors >= 2);
        assert.strictEqual(limited.errors, detailed.errors);
        assert.strictEqual(limited.checks, detailed.checks);
      });

      test('compile с позиционными ячейками даёт Template.xml без NaN и проходит validate', async () => {
        const result = await read<MxlCompileResult>('onecdev_compile_mxl', {
          definition: {
            columns: 2,
            areas: [
              { name: 'Заголовок', rows: [{ cells: ['Товар', 'Артикул'] }] },
              { name: 'Строка', rows: [{ cells: ['{Товар}', '{Артикул}'] }] },
            ],
          },
        });
        assert.deepStrictEqual(result.areas, ['Заголовок', 'Строка']);
        const xml = fs.readFileSync(body, 'utf-8');
        assert.ok(!xml.includes('NaN'), xml);
        const indices = [...xml.matchAll(/<i>([^<]*)<\/i>/g)].map((match) => match[1]);
        assert.deepStrictEqual(indices, ['0', '1', '0', '1']);
        const validation = await read<MxlValidationResult>('onecdev_validate_mxl');
        assert.strictEqual(validation.errors, 0, validation.lines.join('\n'));
        const detailed = await read<MxlValidationResult>('onecdev_validate_mxl', { detailed: true });
        assert.ok(validation.checks > 0);
        assert.strictEqual(validation.checks, detailed.checks);
      });

      test('validate возвращает ошибку синтаксиса XML и число проверок', async () => {
        fs.writeFileSync(body, '<document>', 'utf-8');
        const result = await read<MxlValidationResult>('onecdev_validate_mxl');
        assert.strictEqual(result.errors, 1);
        assert.strictEqual(result.checks, 1);
        assert.match(result.lines.join('\n'), /XML не разобран/);
      });

      test('decompile возвращает DSL с данными тела макета', async () => {
        const result = await read<MxlCanonicalDefinition>('onecdev_decompile_mxl');
        assert.strictEqual(result.columns, 5);
        assert.strictEqual(result.areas[0].name, 'Шапка');
        assert.strictEqual((result.areas[0].rows[0].cells?.[0] as { param?: string }).param, 'Номер');
      });

      test('compile меняет только Ext/Template.xml и передаёт этот путь шлюзу', async () => {
        const originalDescriptor = fs.readFileSync(descriptor);
        const before = snapshotTree(root);
        const result = await read<MxlCompileResult>('onecdev_compile_mxl', { definition: { ...DEFINITION, columns: 7 } });
        assert.deepStrictEqual(result.changedFiles, [body]);
        assert.deepStrictEqual(changed, [[body]]);
        assert.deepStrictEqual(diffSnapshots(before, snapshotTree(root)), [path.relative(root, body)]);
        assert.deepStrictEqual(fs.readFileSync(descriptor), originalDescriptor);
        assert.strictEqual((await read<MxlInfoResult>('onecdev_mxl_info')).columns, 7);
      });

      test('отсутствие тела даёт явную ошибку во всех инструментах', async () => {
        fs.unlinkSync(body);
        const before = snapshotTree(root);
        for (const tool of ['onecdev_mxl_info', 'onecdev_validate_mxl', 'onecdev_decompile_mxl', 'onecdev_compile_mxl']) {
          const result = await call(tool, tool === 'onecdev_compile_mxl' ? { definition: DEFINITION } : {});
          assert.strictEqual(result.isError, true, tool);
          const content = result.content as { type: 'text'; text: string }[];
          assert.match(content[0].text, /не найдено содержимое макета/i);
          assert.ok(content[0].text.includes(body), content[0].text);
        }
        assert.deepStrictEqual(diffSnapshots(before, snapshotTree(root)), []);
        assert.deepStrictEqual(changed, []);
      });

      test('compile возвращает путь к невалидному полю DSL и ссылку на справку без записи', async () => {
        const before = snapshotTree(root);
        const result = await call('onecdev_compile_mxl', { definition: { columns: 0, areas: [] } });
        assert.strictEqual(result.isError, true);
        const text = (result.content as { text: string }[])[0].text;
        assert.match(text, /MXL DSL: поле "definition\.columns" — значение должно быть >= 1/);
        assert.match(text, /onecdev_get_dsl_schema с kind="mxl"/);
        assert.deepStrictEqual(diffSnapshots(before, snapshotTree(root)), []);
        assert.deepStrictEqual(changed, []);
      });

      test('compile отклоняет макет другого типа без записи', async () => {
        const xml = fs.readFileSync(descriptor, 'utf8');
        fs.writeFileSync(descriptor, xml.replace('SpreadsheetDocument', 'DataCompositionSchema'));
        const before = snapshotTree(root);
        const result = await call('onecdev_compile_mxl', { definition: DEFINITION });
        assert.strictEqual(result.isError, true);
        assert.match((result.content as { text: string }[])[0].text, /должен иметь тип «Табличный документ»/);
        assert.deepStrictEqual(diffSnapshots(before, snapshotTree(root)), []);
        assert.deepStrictEqual(changed, []);
      });
    });
  }
});
