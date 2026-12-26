import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import * as vscode from 'vscode';
import { EXTENSION_MCP_TOOLS } from '../../infra/ai/AiMcpConfiguration';
import {
  METADATA_SOURCE_FILE_KINDS,
  MetadataSourceFiles,
} from '../../infra/fs/MetadataSourceFiles';
import { McpMetadataPathService } from '../../ui/mcp/McpMetadataPathService';
import { McpMutationGate } from '../../ui/mcp/registration/McpMutationGate';
import type { McpCommandServices, McpRegistrationDeps } from '../../ui/mcp/registration/McpRegistrationDeps';
import { registerSourceFileTools } from '../../ui/mcp/registration/McpSourceFileTools';
import { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';
import { EXAMPLE_GENERATIONS, hasCorpus } from './support/corpus';
import { diffSnapshots, snapshotTree, type FsSnapshot } from './support/fsSnapshot';
import { createTempDir, removeTempDir } from './support/tempDirectory';
import { UiInteractionGuard } from './support/uiInteractionGuard';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const CF_ROOT = EXAMPLE_GENERATIONS.cf21;
const CFE_ROOT = EXAMPLE_GENERATIONS.cfe21;
const CF_NAME = 'ТорговыйУчет';
const CFE_NAME = 'EVOLC';

const LIST_TOOL = 'onecdev_list_metadata_files';
const READ_TOOL = 'onecdev_read_metadata_file';
const CATALOG = 'Справочники.Контрагенты';
const CATALOG_FORM = `${CATALOG}.Форма.ФормаЭлемента`;
const CATALOG_TEMPLATE = `${CATALOG}.Макет.ЗагрузкаИзФайла`;
const ROLE = 'Роли.Администратор';
const SUBSYSTEM = 'Подсистема.Продажи';
const CURRENCIES = 'Справочники.Валюты';

const BOM_BYTES = Buffer.from([0xef, 0xbb, 0xbf]);

interface ListedFileJson {
  readonly relativePath: string;
  readonly fileKind: string;
  readonly format: string;
  readonly sizeBytes: number;
  readonly readable: boolean;
}

interface ListJson {
  readonly configuration: string;
  readonly path: string;
  readonly files: readonly ListedFileJson[];
  readonly total: number;
  readonly offset: number;
  readonly limit: number;
  readonly truncated: boolean;
  readonly nextOffset?: number;
}

interface ReadJson {
  readonly configuration: string;
  readonly path: string;
  readonly fileKind: string;
  readonly relativePath: string;
  readonly format: string;
  readonly sizeBytes: number;
  readonly hasBom: boolean;
  readonly eol: string;
  readonly totalLines: number;
  readonly offset: number;
  readonly limit: number;
  readonly returnedLines: number;
  readonly truncated: boolean;
  readonly byteTruncated: boolean;
  readonly nextOffset?: number;
  readonly content: string;
}

interface ExpectedFixtureFile {
  readonly bytes: Buffer;
  readonly hasBom: boolean;
  readonly text: string;
  readonly lines: readonly string[];
}

function splitLinesWithEol(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code !== 0x0a && code !== 0x0d) {
      continue;
    }
    let end = i + 1;
    if (code === 0x0d && text.charCodeAt(i + 1) === 0x0a) {
      end = i + 2;
      i++;
    }
    lines.push(text.slice(start, end));
    start = end;
  }
  if (start < text.length) {
    lines.push(text.slice(start));
  }
  return lines;
}

function expectedFixtureFile(filePath: string): ExpectedFixtureFile {
  const bytes = fs.readFileSync(filePath);
  const hasBom = bytes.length >= BOM_BYTES.length && bytes.subarray(0, BOM_BYTES.length).equals(BOM_BYTES);
  const text = (hasBom ? bytes.subarray(BOM_BYTES.length) : bytes).toString('utf8');
  return { bytes, hasBom, text, lines: splitLinesWithEol(text) };
}

function resultText(result: CallToolResult): string {
  const content = result.content as { type: 'text'; text: string }[];
  return content[0].text;
}

interface PostMutationLog {
  readonly suppress: string[][];
  readonly markChanged: string[][];
  refreshActionsView: number;
}

interface SourceToolsHarness {
  readonly call: (tool: string, args?: Record<string, unknown>) => Promise<CallToolResult>;
  readonly resetPostMutation: () => void;
  readonly postMutation: PostMutationLog;
  readonly dispose: () => Promise<void>;
}

async function createHarness(): Promise<SourceToolsHarness> {
  const cacheRoot = createTempDir('onecdev-mcp-source-cache-');
  const tree = new MetadataTreeProvider(
    [
      { rootPath: CF_ROOT, kind: 'cf' },
      { rootPath: CFE_ROOT, kind: 'cfe' },
    ],
    vscode.Uri.file(REPO_ROOT),
    cacheRoot,
  );
  const paths = new McpMetadataPathService(tree);
  const postMutation: PostMutationLog = { suppress: [], markChanged: [], refreshActionsView: 0 };
  const services = {
    treeProvider: tree,
    suppressConfigurationReloadForFiles: (files: readonly string[]) => {
      postMutation.suppress.push([...files]);
    },
    markChangedConfigurationByFiles: (files: readonly string[]) => {
      postMutation.markChanged.push([...files]);
    },
    refreshActionsView: () => {
      postMutation.refreshActionsView += 1;
    },
  } as unknown as McpCommandServices;
  const server = new McpServer({ name: 'source-file-test', version: '1.0.0' });
  registerSourceFileTools(server, {
    services,
    paths,
    sourceFiles: new MetadataSourceFiles(),
    gate: new McpMutationGate(services),
  } as unknown as McpRegistrationDeps);
  const client = new Client({ name: 'source-file-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    async call(tool, args = {}) {
      return await client.callTool({ name: tool, arguments: args }) as CallToolResult;
    },
    resetPostMutation() {
      postMutation.suppress.length = 0;
      postMutation.markChanged.length = 0;
      postMutation.refreshActionsView = 0;
    },
    postMutation,
    async dispose() {
      await client.close();
      await server.close();
      tree.dispose();
      removeTempDir(cacheRoot);
    },
  };
}

function snapshotFixtures(): { readonly cf: FsSnapshot; readonly cfe: FsSnapshot } {
  return { cf: snapshotTree(CF_ROOT), cfe: snapshotTree(CFE_ROOT) };
}

suite('MCP-инструменты файлов исходных метаданных (#357, этап 2)', () => {
  let harness: SourceToolsHarness | undefined;
  let guard: UiInteractionGuard;

  suiteSetup(async function () {
    this.timeout(120_000);
    if (!hasCorpus(CF_ROOT, CFE_ROOT)) {
      this.skip();
      return;
    }
    harness = await createHarness();
  });

  suiteTeardown(async () => {
    await harness?.dispose();
    harness = undefined;
  });

  setup(() => {
    guard = new UiInteractionGuard();
  });

  teardown(() => {
    try {
      guard.assertNoUi();
    } finally {
      guard.dispose();
    }
  });

  const h = (): SourceToolsHarness => {
    assert.ok(harness, 'MCP-стенд не создан');
    return harness;
  };

  const callOk = async <T>(tool: string, args: Record<string, unknown> = {}): Promise<T> => {
    const result = await h().call(tool, args);
    assert.notStrictEqual(result.isError, true, `${tool}: неожиданная ошибка инструмента: ${resultText(result)}`);
    return JSON.parse(resultText(result)) as T;
  };

  const callError = async (tool: string, args: Record<string, unknown> = {}): Promise<string> => {
    const result = await h().call(tool, args);
    assert.strictEqual(result.isError, true, `${tool}: ожидалась ошибка, получено: ${resultText(result)}`);
    return resultText(result);
  };

  suite('onecdev_list_metadata_files', () => {
    test('CF: корень перечисляет корневые файлы и Ext/** без коллекций и .bsl', async () => {
      const list = await callOk<ListJson>(LIST_TOOL, { path: 'Конфигурация', configuration: CF_NAME });
      assert.strictEqual(list.configuration, CF_NAME);
      assert.strictEqual(list.path, 'Конфигурация');
      assert.strictEqual(list.offset, 0);
      assert.strictEqual(list.limit, 200);
      assert.strictEqual(list.truncated, false);
      assert.strictEqual(list.total, list.files.length);
      assert.ok(!('nextOffset' in list));

      const byPath = new Map(list.files.map((file) => [file.relativePath, file]));
      assert.deepStrictEqual(byPath.get('Configuration.xml'), {
        relativePath: 'Configuration.xml',
        fileKind: 'configurationXml',
        format: 'xml',
        sizeBytes: fs.statSync(path.join(CF_ROOT, 'Configuration.xml')).size,
        readable: true,
      });
      assert.strictEqual(byPath.get('ConfigDumpInfo.xml')?.fileKind, 'configDumpInfoXml');
      assert.strictEqual(byPath.get('Ext/ParentConfigurations.bin')?.format, 'binary');
      assert.strictEqual(byPath.get('Ext/ParentConfigurations.bin')?.readable, false);
      assert.strictEqual(byPath.get('Ext/ParentConfigurations.bin')?.fileKind, 'auxiliary');
      assert.ok(list.files.every((file) => !file.relativePath.toLowerCase().endsWith('.bsl')));
      assert.ok(list.files.every((file) => !file.relativePath.startsWith('Catalogs/')));
      assert.deepStrictEqual(
        list.files.map((file) => file.relativePath),
        [...list.files]
          .sort((left, right) => (left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0))
          .map((file) => file.relativePath),
      );
    });

    test('CF: объект, форма, макет, роль и подсистема отдают свои области и виды файлов', async () => {
      const catalog = await callOk<ListJson>(LIST_TOOL, { path: CATALOG, configuration: CF_NAME });
      const catalogKinds = new Map(catalog.files.map((file) => [file.relativePath, file.fileKind]));
      assert.strictEqual(catalogKinds.get('Catalogs/Контрагенты.xml'), 'metadataXml');
      const catalogPaths = new Set(catalog.files.map((file) => file.relativePath));
      assert.ok(catalogPaths.has('Catalogs/Контрагенты/Forms/ФормаЭлемента.xml'));
      assert.ok(catalogPaths.has('Catalogs/Контрагенты/Forms/ФормаЭлемента/Ext/Form.xml'));
      assert.ok(catalogPaths.has('Catalogs/Контрагенты/Templates/ЗагрузкаИзФайла.xml'));
      assert.ok(catalogPaths.has('Catalogs/Контрагенты/Templates/ЗагрузкаИзФайла/Ext/Template.xml'));
      assert.ok(catalog.files.every((file) => !file.relativePath.toLowerCase().endsWith('.bsl')));
      assert.ok(catalog.files.every((file) => !file.relativePath.includes('Пользователи')));

      const form = await callOk<ListJson>(LIST_TOOL, { path: CATALOG_FORM, configuration: CF_NAME });
      const formKinds = new Map(form.files.map((file) => [file.relativePath, file.fileKind]));
      assert.strictEqual(formKinds.get('Catalogs/Контрагенты/Forms/ФормаЭлемента.xml'), 'formDescriptor');
      assert.strictEqual(formKinds.get('Catalogs/Контрагенты/Forms/ФормаЭлемента/Ext/Form.xml'), 'formBody');
      assert.ok(form.files.every((file) => !file.relativePath.toLowerCase().endsWith('.bsl')));

      const template = await callOk<ListJson>(LIST_TOOL, { path: CATALOG_TEMPLATE, configuration: CF_NAME });
      const templateKinds = new Map(template.files.map((file) => [file.relativePath, file.fileKind]));
      assert.strictEqual(templateKinds.get('Catalogs/Контрагенты/Templates/ЗагрузкаИзФайла.xml'), 'templateDescriptor');
      assert.strictEqual(templateKinds.get('Catalogs/Контрагенты/Templates/ЗагрузкаИзФайла/Ext/Template.xml'), 'templateContent');

      const role = await callOk<ListJson>(LIST_TOOL, { path: ROLE, configuration: CF_NAME });
      const roleKinds = new Map(role.files.map((file) => [file.relativePath, file.fileKind]));
      assert.strictEqual(roleKinds.get('Roles/Администратор.xml'), 'metadataXml');
      assert.strictEqual(roleKinds.get('Roles/Администратор/Ext/Rights.xml'), 'rightsXml');

      const subsystem = await callOk<ListJson>(LIST_TOOL, { path: SUBSYSTEM, configuration: CF_NAME });
      const subsystemKinds = new Map(subsystem.files.map((file) => [file.relativePath, file.fileKind]));
      assert.strictEqual(subsystemKinds.get('Subsystems/Продажи.xml'), 'metadataXml');
      assert.ok(subsystem.files.some((file) => file.relativePath === 'Subsystems/Продажи/Subsystems/Розница.xml'));
      assert.ok(subsystem.files.every((file) => !file.relativePath.includes('Персонал')));
    });

    test('CF: пагинация offset/limit/total/truncated/nextOffset', async () => {
      const full = await callOk<ListJson>(LIST_TOOL, { path: CATALOG, configuration: CF_NAME });
      assert.ok(full.total > 3, `ожидалось несколько файлов объекта, получено ${String(full.total)}`);

      const first = await callOk<ListJson>(LIST_TOOL, {
        path: CATALOG,
        configuration: CF_NAME,
        offset: 1,
        limit: 2,
      });
      assert.strictEqual(first.total, full.total);
      assert.strictEqual(first.offset, 1);
      assert.strictEqual(first.limit, 2);
      assert.deepStrictEqual(first.files, full.files.slice(1, 3));
      assert.strictEqual(first.truncated, true);
      assert.strictEqual(first.nextOffset, 3);

      const last = await callOk<ListJson>(LIST_TOOL, {
        path: CATALOG,
        configuration: CF_NAME,
        offset: full.total - 1,
        limit: 5,
      });
      assert.deepStrictEqual(last.files, full.files.slice(-1));
      assert.strictEqual(last.truncated, false);
      assert.ok(!('nextOffset' in last));
    });

    test('CF: вспомогательные Help.xml и Help/ru.html видны в list', async () => {
      const list = await callOk<ListJson>(LIST_TOOL, { path: CURRENCIES, configuration: CF_NAME });
      const byPath = new Map(list.files.map((file) => [file.relativePath, file]));
      assert.strictEqual(byPath.get('Catalogs/Валюты.xml')?.fileKind, 'metadataXml');
      assert.strictEqual(byPath.get('Catalogs/Валюты/Ext/Help.xml')?.fileKind, 'helpXml');
      assert.strictEqual(byPath.get('Catalogs/Валюты/Ext/Help/ru.html')?.fileKind, 'auxiliary');
      assert.strictEqual(byPath.get('Catalogs/Валюты/Ext/Help/ru.html')?.format, 'html');
      assert.strictEqual(byPath.get('Catalogs/Валюты/Ext/Help/ru.html')?.readable, true);
      assert.strictEqual(
        byPath.get('Catalogs/Валюты/Ext/Help/ru.html')?.sizeBytes,
        fs.statSync(path.join(CF_ROOT, 'Catalogs', 'Валюты', 'Ext', 'Help', 'ru.html')).size,
      );
    });

    test('CFE: корень и роль расширения выбираются через configuration', async () => {
      const root = await callOk<ListJson>(LIST_TOOL, { path: 'Расширение', configuration: CFE_NAME });
      assert.strictEqual(root.configuration, CFE_NAME);
      assert.strictEqual(root.path, 'Расширение');
      const rootKinds = new Map(root.files.map((file) => [file.relativePath, file.fileKind]));
      assert.strictEqual(rootKinds.get('Configuration.xml'), 'configurationXml');
      assert.strictEqual(rootKinds.get('ConfigDumpInfo.xml'), 'configDumpInfoXml');
      assert.ok(root.files.every((file) => !file.relativePath.includes('/')));

      const role = await callOk<ListJson>(LIST_TOOL, { path: 'Роли.ев_ОсновнаяРоль', configuration: CFE_NAME });
      assert.strictEqual(role.configuration, CFE_NAME);
      assert.ok(role.files.some((file) => file.relativePath === 'Roles/ев_ОсновнаяРоль.xml'
        && file.fileKind === 'metadataXml'));
    });
  });

  suite('onecdev_read_metadata_file', () => {
    test('CF: Configuration.xml читается по fileKind с BOM/EOL и точным срезом offset/limit', async () => {
      const filePath = path.join(CF_ROOT, 'Configuration.xml');
      const expected = expectedFixtureFile(filePath);
      assert.strictEqual(expected.hasBom, true);
      assert.strictEqual(expected.lines.length, 354);

      const read = await callOk<ReadJson>(READ_TOOL, {
        path: 'Конфигурация',
        configuration: CF_NAME,
        fileKind: 'configurationXml',
        offset: 10,
        limit: 5,
      });
      assert.strictEqual(read.configuration, CF_NAME);
      assert.strictEqual(read.path, 'Конфигурация');
      assert.strictEqual(read.fileKind, 'configurationXml');
      assert.strictEqual(read.relativePath, 'Configuration.xml');
      assert.strictEqual(read.format, 'xml');
      assert.strictEqual(read.sizeBytes, expected.bytes.length);
      assert.strictEqual(read.hasBom, true);
      assert.strictEqual(read.eol, 'crlf');
      assert.strictEqual(read.totalLines, 354);
      assert.strictEqual(read.offset, 10);
      assert.strictEqual(read.limit, 5);
      assert.strictEqual(read.returnedLines, 5);
      assert.strictEqual(read.truncated, true);
      assert.strictEqual(read.byteTruncated, false);
      assert.strictEqual(read.nextOffset, 15);
      assert.strictEqual(read.content, expected.lines.slice(10, 15).join(''));
    });

    test('CF: metadataXml объекта по умолчанию ограничен 200 строками, вторая страница завершает чтение', async () => {
      const filePath = path.join(CF_ROOT, 'Catalogs', 'Контрагенты.xml');
      const expected = expectedFixtureFile(filePath);
      assert.strictEqual(expected.lines.length, 271);

      const first = await callOk<ReadJson>(READ_TOOL, {
        path: CATALOG,
        configuration: CF_NAME,
        fileKind: 'metadataXml',
      });
      assert.strictEqual(first.relativePath, 'Catalogs/Контрагенты.xml');
      assert.strictEqual(first.fileKind, 'metadataXml');
      assert.strictEqual(first.format, 'xml');
      assert.strictEqual(first.offset, 0);
      assert.strictEqual(first.limit, 200);
      assert.strictEqual(first.returnedLines, 200);
      assert.strictEqual(first.totalLines, 271);
      assert.strictEqual(first.truncated, true);
      assert.strictEqual(first.byteTruncated, false);
      assert.strictEqual(first.nextOffset, 200);
      assert.strictEqual(first.content, expected.lines.slice(0, 200).join(''));

      const second = await callOk<ReadJson>(READ_TOOL, {
        path: CATALOG,
        configuration: CF_NAME,
        fileKind: 'metadataXml',
        offset: 200,
      });
      assert.strictEqual(second.offset, 200);
      assert.strictEqual(second.limit, 200);
      assert.strictEqual(second.returnedLines, 71);
      assert.strictEqual(second.truncated, false);
      assert.ok(!('nextOffset' in second));
      assert.strictEqual(second.content, expected.lines.slice(200).join(''));
    });

    test('CF: форма отдаёт дескриптор и тело, а не XML владельца', async () => {
      const descriptorPath = path.join(CF_ROOT, 'Catalogs', 'Контрагенты', 'Forms', 'ФормаЭлемента.xml');
      const bodyPath = path.join(CF_ROOT, 'Catalogs', 'Контрагенты', 'Forms', 'ФормаЭлемента', 'Ext', 'Form.xml');
      const ownerPath = path.join(CF_ROOT, 'Catalogs', 'Контрагенты.xml');
      const expectedDescriptor = expectedFixtureFile(descriptorPath);
      const expectedBody = expectedFixtureFile(bodyPath);

      const descriptor = await callOk<ReadJson>(READ_TOOL, {
        path: CATALOG_FORM,
        configuration: CF_NAME,
        fileKind: 'formDescriptor',
        limit: 1000,
      });
      assert.strictEqual(descriptor.relativePath, 'Catalogs/Контрагенты/Forms/ФормаЭлемента.xml');
      assert.strictEqual(descriptor.fileKind, 'formDescriptor');
      assert.strictEqual(descriptor.content, expectedDescriptor.text);
      assert.strictEqual(descriptor.totalLines, 22);
      assert.strictEqual(descriptor.hasBom, true);
      assert.strictEqual(descriptor.eol, 'crlf');
      assert.strictEqual(descriptor.truncated, false);

      const body = await callOk<ReadJson>(READ_TOOL, {
        path: CATALOG_FORM,
        configuration: CF_NAME,
        fileKind: 'formBody',
        limit: 1000,
      });
      assert.strictEqual(body.relativePath, 'Catalogs/Контрагенты/Forms/ФормаЭлемента/Ext/Form.xml');
      assert.strictEqual(body.fileKind, 'formBody');
      assert.strictEqual(body.content, expectedBody.text);
      assert.strictEqual(body.totalLines, 108);
      assert.notStrictEqual(body.content, expectedFixtureFile(ownerPath).text);
    });

    test('CF: макет читает дескриптор и содержимое Template.xml', async () => {
      const descriptorPath = path.join(CF_ROOT, 'Catalogs', 'Контрагенты', 'Templates', 'ЗагрузкаИзФайла.xml');
      const contentPath = path.join(
        CF_ROOT,
        'Catalogs',
        'Контрагенты',
        'Templates',
        'ЗагрузкаИзФайла',
        'Ext',
        'Template.xml',
      );
      const descriptor = await callOk<ReadJson>(READ_TOOL, {
        path: CATALOG_TEMPLATE,
        configuration: CF_NAME,
        fileKind: 'templateDescriptor',
        limit: 1000,
      });
      assert.strictEqual(descriptor.relativePath, 'Catalogs/Контрагенты/Templates/ЗагрузкаИзФайла.xml');
      assert.strictEqual(descriptor.fileKind, 'templateDescriptor');
      assert.strictEqual(descriptor.content, expectedFixtureFile(descriptorPath).text);

      const content = await callOk<ReadJson>(READ_TOOL, {
        path: CATALOG_TEMPLATE,
        configuration: CF_NAME,
        fileKind: 'templateContent',
        limit: 1000,
      });
      assert.strictEqual(
        content.relativePath,
        'Catalogs/Контрагенты/Templates/ЗагрузкаИзФайла/Ext/Template.xml',
      );
      assert.strictEqual(content.fileKind, 'templateContent');
      assert.strictEqual(content.format, 'xml');
      assert.strictEqual(content.content, expectedFixtureFile(contentPath).text);
    });

    test('CF: роль читает metadataXml и rightsXml', async () => {
      const metaPath = path.join(CF_ROOT, 'Roles', 'Администратор.xml');
      const rightsPath = path.join(CF_ROOT, 'Roles', 'Администратор', 'Ext', 'Rights.xml');
      const metadata = await callOk<ReadJson>(READ_TOOL, {
        path: ROLE,
        configuration: CF_NAME,
        fileKind: 'metadataXml',
        limit: 1000,
      });
      assert.strictEqual(metadata.relativePath, 'Roles/Администратор.xml');
      assert.strictEqual(metadata.fileKind, 'metadataXml');
      assert.strictEqual(metadata.content, expectedFixtureFile(metaPath).text);

      const rights = await callOk<ReadJson>(READ_TOOL, {
        path: ROLE,
        configuration: CF_NAME,
        fileKind: 'rightsXml',
        limit: 1000,
      });
      assert.strictEqual(rights.relativePath, 'Roles/Администратор/Ext/Rights.xml');
      assert.strictEqual(rights.fileKind, 'rightsXml');
      assert.strictEqual(rights.content, expectedFixtureFile(rightsPath).text);
      assert.strictEqual(rights.totalLines, 6);
    });

    test('CF: подсистема читает metadataXml', async () => {
      const xmlPath = path.join(CF_ROOT, 'Subsystems', 'Продажи.xml');
      const read = await callOk<ReadJson>(READ_TOOL, {
        path: SUBSYSTEM,
        configuration: CF_NAME,
        fileKind: 'metadataXml',
        limit: 1000,
      });
      assert.strictEqual(read.relativePath, 'Subsystems/Продажи.xml');
      assert.strictEqual(read.fileKind, 'metadataXml');
      assert.strictEqual(read.content, expectedFixtureFile(xmlPath).text);
    });

    test('CF: вспомогательные Help.xml и Help/ru.html читаются по fileKind и relativePath', async () => {
      const helpPath = path.join(CF_ROOT, 'Catalogs', 'Валюты', 'Ext', 'Help.xml');
      const htmlPath = path.join(CF_ROOT, 'Catalogs', 'Валюты', 'Ext', 'Help', 'ru.html');

      const help = await callOk<ReadJson>(READ_TOOL, {
        path: CURRENCIES,
        configuration: CF_NAME,
        fileKind: 'helpXml',
        limit: 1000,
      });
      assert.strictEqual(help.relativePath, 'Catalogs/Валюты/Ext/Help.xml');
      assert.strictEqual(help.fileKind, 'helpXml');
      assert.strictEqual(help.format, 'xml');
      assert.strictEqual(help.content, expectedFixtureFile(helpPath).text);

      const html = await callOk<ReadJson>(READ_TOOL, {
        path: CURRENCIES,
        configuration: CF_NAME,
        relativePath: 'Catalogs/Валюты/Ext/Help/ru.html',
      });
      assert.strictEqual(html.configuration, CF_NAME);
      assert.strictEqual(html.path, CURRENCIES);
      assert.strictEqual(html.relativePath, 'Catalogs/Валюты/Ext/Help/ru.html');
      assert.strictEqual(html.fileKind, 'auxiliary');
      assert.strictEqual(html.format, 'html');
      assert.strictEqual(html.hasBom, true);
      assert.strictEqual(html.eol, 'none');
      assert.strictEqual(html.totalLines, 1);
      assert.strictEqual(html.returnedLines, 1);
      assert.strictEqual(html.truncated, false);
      assert.strictEqual(html.byteTruncated, false);
      assert.strictEqual(html.content, expectedFixtureFile(htmlPath).text);
    });

    test('CFE: чтение роли и тела формы расширения через configuration=EVOLC', async () => {
      const rolePath = path.join(CFE_ROOT, 'Roles', 'ев_ОсновнаяРоль.xml');
      const role = await callOk<ReadJson>(READ_TOOL, {
        path: 'Роли.ев_ОсновнаяРоль',
        configuration: CFE_NAME,
        fileKind: 'metadataXml',
        limit: 1000,
      });
      assert.strictEqual(role.configuration, CFE_NAME);
      assert.strictEqual(role.path, 'Роли.ев_ОсновнаяРоль');
      assert.strictEqual(role.relativePath, 'Roles/ев_ОсновнаяРоль.xml');
      assert.strictEqual(role.content, expectedFixtureFile(rolePath).text);
      assert.strictEqual(role.totalLines, 10);
      assert.strictEqual(role.eol, 'crlf');

      const formPath = path.join(
        CFE_ROOT,
        'Catalogs',
        'Склады',
        'Forms',
        'ев_ФормаЭлемента',
        'Ext',
        'Form.xml',
      );
      const form = await callOk<ReadJson>(READ_TOOL, {
        path: 'Справочники.Склады.Форма.ев_ФормаЭлемента',
        configuration: CFE_NAME,
        fileKind: 'formBody',
        limit: 1000,
      });
      assert.strictEqual(form.configuration, CFE_NAME);
      assert.strictEqual(form.relativePath, 'Catalogs/Склады/Forms/ев_ФормаЭлемента/Ext/Form.xml');
      assert.strictEqual(form.content, expectedFixtureFile(formPath).text);
    });

    test('выбор configuration: без configuration при двух корнях и неизвестная конфигурация — isError', async () => {
      const ambiguous = await callError(LIST_TOOL, { path: CATALOG });
      assert.match(ambiguous, /Укажите configuration/);

      const unknown = await callError(READ_TOOL, {
        path: CATALOG,
        configuration: 'НетТакой',
        fileKind: 'metadataXml',
      });
      assert.match(unknown, /не найдена/);
    });
  });

  suite('отказы инструментов (isError)', () => {
    test('неканонический и отсутствующий путь', async () => {
      const nonCanonical = await callError(LIST_TOOL, {
        path: 'Catalog.Контрагенты',
        configuration: CF_NAME,
      });
      assert.match(nonCanonical, /каноническ/);

      const missing = await callError(LIST_TOOL, {
        path: 'Справочники.НетТакого',
        configuration: CF_NAME,
      });
      assert.match(missing, /не найдены/);
    });

    test('оба селектора и ни одного селектора', async () => {
      const none = await callError(READ_TOOL, { path: CATALOG, configuration: CF_NAME });
      assert.match(none, /Укажите ровно одно/);

      const both = await callError(READ_TOOL, {
        path: CATALOG,
        configuration: CF_NAME,
        fileKind: 'metadataXml',
        relativePath: 'Catalogs/Контрагенты.xml',
      });
      assert.match(both, /Укажите ровно одно/);
    });

    const badRelativePaths: readonly { readonly label: string; readonly relativePath: string; readonly message: RegExp }[] = [
      { label: 'traversal в начале', relativePath: '../Configuration.xml', message: /\.\./ },
      { label: 'traversal в середине', relativePath: 'Catalogs/../../Configuration.xml', message: /\.\./ },
      { label: 'POSIX-абсолютный', relativePath: '/etc/passwd', message: /относительным/ },
      { label: 'Windows-диск', relativePath: 'C:/Windows/win.ini', message: /относительным/ },
      { label: 'обратный слеш', relativePath: 'Catalogs\\Контрагенты.xml', message: /обратный слеш/ },
      { label: 'NUL-символ', relativePath: 'Catalogs/Контрагенты.xml\0', message: /NUL/ },
      { label: 'пустой', relativePath: '', message: /пустым/ },
    ];

    for (const bad of badRelativePaths) {
      test(`relativePath: ${bad.label}`, async () => {
        const message = await callError(READ_TOOL, {
          path: CATALOG,
          configuration: CF_NAME,
          relativePath: bad.relativePath,
        });
        assert.match(message, bad.message);
      });
    }

    test('relativePath за пределами области узла и корня, отсутствующий файл', async () => {
      const outsideObject = await callError(READ_TOOL, {
        path: CATALOG,
        configuration: CF_NAME,
        relativePath: 'Catalogs/Пользователи.xml',
      });
      assert.match(outsideObject, /вне области/);

      const outsideRoot = await callError(READ_TOOL, {
        path: 'Конфигурация',
        configuration: CF_NAME,
        relativePath: 'Catalogs/Контрагенты.xml',
      });
      assert.match(outsideRoot, /вне области/);

      const missingFile = await callError(READ_TOOL, {
        path: CATALOG,
        configuration: CF_NAME,
        relativePath: 'Catalogs/Контрагенты/Ext/Нет.xml',
      });
      assert.match(missingFile, /не найден/);

      const directory = await callError(READ_TOOL, {
        path: CATALOG,
        configuration: CF_NAME,
        relativePath: 'Catalogs/Контрагенты/Ext',
      });
      assert.match(directory, /каталогом/);
    });

    test('BSL и бинарный файл отвергаются', async () => {
      const bsl = await callError(READ_TOOL, {
        path: 'Конфигурация',
        configuration: CF_NAME,
        relativePath: 'Ext/ManagedApplicationModule.bsl',
      });
      assert.match(bsl, /BSL/);

      const binary = await callError(READ_TOOL, {
        path: 'Конфигурация',
        configuration: CF_NAME,
        relativePath: 'Ext/ParentConfigurations.bin',
      });
      assert.match(binary, /бинарн/);
    });

    test('неприменимый fileKind и отсутствующий файл слота', async () => {
      const roleCommandInterface = await callError(READ_TOOL, {
        path: ROLE,
        configuration: CF_NAME,
        fileKind: 'commandInterfaceXml',
      });
      assert.match(roleCommandInterface, /не применим/);

      const formMetadata = await callError(READ_TOOL, {
        path: CATALOG_FORM,
        configuration: CF_NAME,
        fileKind: 'metadataXml',
      });
      assert.match(formMetadata, /не применим/);
      assert.match(formMetadata, /formDescriptor/);

      const objectFormBody = await callError(READ_TOOL, {
        path: CATALOG,
        configuration: CF_NAME,
        fileKind: 'formBody',
      });
      assert.match(objectFormBody, /не применим/);

      const rootMetadata = await callError(READ_TOOL, {
        path: 'Конфигурация',
        configuration: CF_NAME,
        fileKind: 'metadataXml',
      });
      assert.match(rootMetadata, /не применим/);

      const templateMetadata = await callError(READ_TOOL, {
        path: CATALOG_TEMPLATE,
        configuration: CF_NAME,
        fileKind: 'metadataXml',
      });
      assert.match(templateMetadata, /не применим/);
      assert.match(templateMetadata, /templateContent/);

      const missingCommandInterface = await callError(READ_TOOL, {
        path: SUBSYSTEM,
        configuration: CF_NAME,
        fileKind: 'commandInterfaceXml',
      });
      assert.match(missingCommandInterface, /Subsystems\/Продажи\/Ext\/CommandInterface\.xml/);
    });
  });

  test('read-only и без UI: вызовы не меняют файлы (snapshot + mtime) и не запускают post-mutation', async () => {
    const trackedFiles = [
      path.join(CF_ROOT, 'Configuration.xml'),
      path.join(CF_ROOT, 'Catalogs', 'Контрагенты.xml'),
      path.join(CF_ROOT, 'Catalogs', 'Контрагенты', 'Forms', 'ФормаЭлемента', 'Ext', 'Form.xml'),
      path.join(CF_ROOT, 'Catalogs', 'Контрагенты', 'Templates', 'ЗагрузкаИзФайла', 'Ext', 'Template.xml'),
      path.join(CF_ROOT, 'Roles', 'Администратор', 'Ext', 'Rights.xml'),
      path.join(CF_ROOT, 'Catalogs', 'Валюты', 'Ext', 'Help', 'ru.html'),
      path.join(CFE_ROOT, 'Roles', 'ев_ОсновнаяРоль.xml'),
    ];
    const before = snapshotFixtures();
    const mtimesBefore = trackedFiles.map((file) => fs.statSync(file).mtimeMs);
    h().resetPostMutation();

    await callOk<ListJson>(LIST_TOOL, { path: 'Конфигурация', configuration: CF_NAME });
    await callOk<ListJson>(LIST_TOOL, { path: CATALOG, configuration: CF_NAME });
    await callOk<ReadJson>(READ_TOOL, {
      path: CATALOG_FORM,
      configuration: CF_NAME,
      fileKind: 'formBody',
      limit: 1000,
    });
    await callOk<ReadJson>(READ_TOOL, {
      path: CURRENCIES,
      configuration: CF_NAME,
      relativePath: 'Catalogs/Валюты/Ext/Help/ru.html',
    });
    await callOk<ReadJson>(READ_TOOL, {
      path: 'Роли.ев_ОсновнаяРоль',
      configuration: CFE_NAME,
      fileKind: 'metadataXml',
    });
    await callError(READ_TOOL, {
      path: CATALOG,
      configuration: CF_NAME,
      relativePath: '../Configuration.xml',
    });
    await callError(READ_TOOL, {
      path: 'Конфигурация',
      configuration: CF_NAME,
      relativePath: 'Ext/ManagedApplicationModule.bsl',
    });

    assert.deepStrictEqual(diffSnapshots(before.cf, snapshotTree(CF_ROOT)), []);
    assert.deepStrictEqual(diffSnapshots(before.cfe, snapshotTree(CFE_ROOT)), []);
    assert.deepStrictEqual(
      trackedFiles.map((file) => fs.statSync(file).mtimeMs),
      mtimesBefore,
      'mtime файлов фикстур не должен меняться',
    );
    assert.deepStrictEqual(h().postMutation.suppress, []);
    assert.deepStrictEqual(h().postMutation.markChanged, []);
    assert.strictEqual(h().postMutation.refreshActionsView, 0);
  });

  test('паритет с EXTENSION_MCP_TOOLS: обе записи добавлены для ИИ-агента', () => {
    const entries = new Map(EXTENSION_MCP_TOOLS.map((entry) => [entry.name, entry]));
    for (const name of [LIST_TOOL, READ_TOOL]) {
      const entry = entries.get(name);
      assert.ok(entry, `${name} отсутствует в EXTENSION_MCP_TOOLS`);
      assert.strictEqual(entry.profile, 'extension');
      assert.ok(entry.description.trim().length > 0, `${name}: пустое description`);
      assert.ok(entry.requirement.trim().length > 0, `${name}: пустой requirement`);
    }
  });
});

interface CapturedSchema {
  readonly title: string;
  readonly description: string;
  readonly inputSchema: {
    readonly shape?: Record<string, { readonly def?: { readonly type?: string } }>;
    readonly safeParse: (value: unknown) => { readonly success: boolean };
  };
}

function registerWithMockServer(): Map<string, CapturedSchema> {
  const tools = new Map<string, CapturedSchema>();
  const server = {
    registerTool: (
      name: string,
      config: { title: string; description: string; inputSchema: CapturedSchema['inputSchema'] },
    ) => {
      tools.set(name, {
        title: config.title,
        description: config.description,
        inputSchema: config.inputSchema,
      });
    },
  };
  registerSourceFileTools(server as never, {
    services: {} as unknown as McpCommandServices,
    paths: {} as unknown as McpRegistrationDeps['paths'],
    sourceFiles: {} as unknown as McpRegistrationDeps['sourceFiles'],
    gate: new McpMutationGate({} as unknown as McpCommandServices),
  } as unknown as McpRegistrationDeps);
  return tools;
}

function schemaSignature(tool: CapturedSchema): Record<string, boolean> {
  const shape = tool.inputSchema.shape;
  assert.ok(shape, 'inputSchema должен быть z.object(...) с полем shape');
  const result: Record<string, boolean> = {};
  for (const [key, field] of Object.entries(shape)) {
    result[key] = field.def?.type === 'optional';
  }
  return result;
}

suite('MCP-инструменты файлов исходных метаданных: контракт схем и каталог', () => {
  test('регистрируются ровно два инструмента с точными title/description/schemaKeys', () => {
    const tools = registerWithMockServer();
    assert.deepStrictEqual([...tools.keys()].sort(), [LIST_TOOL, READ_TOOL]);
    const list = tools.get(LIST_TOOL);
    const read = tools.get(READ_TOOL);
    assert.ok(list && read);
    assert.deepStrictEqual([list.title, read.title], [
      'Список файлов исходных метаданных',
      'Чтение файла исходных метаданных',
    ]);
    assert.strictEqual(
      list.description,
      'Перечисляет реально существующие файлы исходных метаданных выбранного узла: XML объектов, дескрипторы и тела форм, дескрипторы и содержимое макетов, Rights.xml, CommandInterface.xml и вспомогательные XML. Возвращает относительные пути от корня конфигурации, вид файла, формат, размер и признак читаемости. Принимает канонический путь узла.',
    );
    assert.strictEqual(
      read.description,
      'Возвращает сырой текст файла исходных метаданных узла по каноническому пути: XML объекта, дескриптор или тело формы, дескриптор или содержимое макета, Rights.xml, CommandInterface.xml, вспомогательный XML/HTML/TXT. Укажите ровно одно из fileKind (структурный вид файла) или relativePath (путь из onecdev_list_metadata_files). Поддерживает постраничное чтение по строкам (offset/limit), сообщает размер, BOM, EOL и признак усечения. Бинарные файлы и BSL-модули не читаются.',
    );
    assert.deepStrictEqual(schemaSignature(list), {
      path: false,
      configuration: true,
      offset: true,
      limit: true,
    });
    assert.deepStrictEqual(schemaSignature(read), {
      path: false,
      configuration: true,
      fileKind: true,
      relativePath: true,
      offset: true,
      limit: true,
    });
  });

  test('zod-схемы валидируют required/optional, границы offset/limit и enum fileKind', () => {
    const tools = registerWithMockServer();
    const list = tools.get(LIST_TOOL);
    const read = tools.get(READ_TOOL);
    assert.ok(list && read);
    const listSchema = list.inputSchema;
    const readSchema = read.inputSchema;

    assert.strictEqual(listSchema.safeParse({ path: 'Конфигурация' }).success, true);
    assert.strictEqual(listSchema.safeParse({}).success, false);
    assert.strictEqual(listSchema.safeParse({
      path: 'Конфигурация',
      configuration: CF_NAME,
      offset: 0,
      limit: 1000,
    }).success, true);
    assert.strictEqual(listSchema.safeParse({ path: 'Конфигурация', offset: -1 }).success, false);
    assert.strictEqual(listSchema.safeParse({ path: 'Конфигурация', offset: 1.5 }).success, false);
    assert.strictEqual(listSchema.safeParse({ path: 'Конфигурация', limit: 0 }).success, false);
    assert.strictEqual(listSchema.safeParse({ path: 'Конфигурация', limit: 1001 }).success, false);
    assert.strictEqual(listSchema.safeParse({ path: 'Конфигурация', configuration: 1 }).success, false);

    assert.strictEqual(readSchema.safeParse({ path: 'Конфигурация' }).success, true);
    assert.strictEqual(readSchema.safeParse({}).success, false);
    for (const kind of METADATA_SOURCE_FILE_KINDS) {
      assert.strictEqual(
        readSchema.safeParse({ path: 'Конфигурация', fileKind: kind }).success,
        true,
        `fileKind=${kind} должен приниматься схемой`,
      );
    }
    assert.strictEqual(readSchema.safeParse({ path: 'Конфигурация', fileKind: 'auxiliary' }).success, false);
    assert.strictEqual(readSchema.safeParse({ path: 'Конфигурация', fileKind: 'unknown' }).success, false);
    assert.strictEqual(readSchema.safeParse({
      path: 'Конфигурация',
      fileKind: 'configurationXml',
      relativePath: 'Configuration.xml',
    }).success, true);
    assert.strictEqual(readSchema.safeParse({
      path: 'Конфигурация',
      relativePath: 'Configuration.xml',
      offset: 0,
      limit: 1,
    }).success, true);
    assert.strictEqual(readSchema.safeParse({ path: 'Конфигурация', relativePath: 1 }).success, false);
    assert.strictEqual(readSchema.safeParse({ path: 'Конфигурация', limit: 0 }).success, false);
    assert.strictEqual(readSchema.safeParse({ path: 'Конфигурация', limit: 1001 }).success, false);
  });
});
