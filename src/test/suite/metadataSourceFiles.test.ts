import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  DEFAULT_METADATA_FILE_LIMIT,
  MAX_METADATA_FILE_CONTENT_BYTES,
  MAX_METADATA_FILE_LIMIT,
  METADATA_SOURCE_FILE_KINDS,
  MetadataSourceFiles,
  type MetadataSourceFileKind,
  type MetadataSourceFileReadResult,
  type MetadataSourceNode,
} from '../../infra/fs/MetadataSourceFiles';
import { McpMetadataPathService } from '../../ui/mcp/McpMetadataPathService';
import { resolveMetadataSourceNodeByCanonical } from '../../ui/mcp/McpPathResolvers';
import { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';
import { MetadataNode } from '../../ui/tree/TreeNode';
import { EXAMPLE_GENERATIONS, hasCorpus } from './support/corpus';
import { createTempDir, removeTempDir } from './support/tempDirectory';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const CF_ROOT = EXAMPLE_GENERATIONS.cf21;
const CFE_ROOT = EXAMPLE_GENERATIONS.cfe21;
const CF_NAME = 'ТорговыйУчет';
const CFE_NAME = 'EVOLC';

const BOM_BYTES = Buffer.from([0xef, 0xbb, 0xbf]);

function fixtureText(filePath: string): string {
  const raw = fs.readFileSync(filePath, 'utf8');
  return raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
}

function fixtureRelative(configRoot: string, filePath: string): string {
  return path.relative(configRoot, filePath).split(path.sep).join('/');
}

suite('MetadataSourceFiles: файлы исходных метаданных (этап 1)', () => {
  let cacheRoot = '';
  let tree: MetadataTreeProvider | undefined;
  let paths: McpMetadataPathService;
  let sourceFiles: MetadataSourceFiles;
  let tempDirs: string[] = [];
  let fixtureNodes: ReadonlyMap<string, MetadataSourceNode>;

  suiteSetup(function () {
    this.timeout(120_000);
    if (!hasCorpus(CF_ROOT, CFE_ROOT)) {
      this.skip();
      return;
    }
    cacheRoot = createTempDir('onecdev-meta-src-cache-');
    tree = new MetadataTreeProvider(
      [
        { rootPath: CF_ROOT, kind: 'cf' },
        { rootPath: CFE_ROOT, kind: 'cfe' },
      ],
      vscode.Uri.file(REPO_ROOT),
      cacheRoot,
    );
    paths = new McpMetadataPathService(tree);
    sourceFiles = new MetadataSourceFiles();
    const entries = [
      ['Конфигурация', CF_NAME],
      ['Расширение', CFE_NAME],
      ['Справочники.Контрагенты', CF_NAME],
      ['Справочники.Контрагенты.Форма.ФормаЭлемента', CF_NAME],
      ['ОбщиеФормы.АЛКОВводРеквизитовОП', CF_NAME],
      ['Справочники.Контрагенты.Макет.ЗагрузкаИзФайла', CF_NAME],
      ['Отчеты.Запасы.Макет.ОсновнаяСхемаКомпоновкиДанных', CF_NAME],
      ['ОбщиеМакеты.Макет', CF_NAME],
      ['Роли.Администратор', CF_NAME],
      ['Подсистема.Продажи', CF_NAME],
      ['Подсистема.Продажи.Розница', CF_NAME],
      ['Справочники.Контрагенты.ИНН', CF_NAME],
      ['Справочники.Валюты', CF_NAME],
      ['Роли.ев_ОсновнаяРоль', CFE_NAME],
      ['Справочники.ев_РабочийПроцесс', CFE_NAME],
      ['Справочники.Склады.Форма.ев_ФормаЭлемента', CFE_NAME],
    ] as const;
    fixtureNodes = new Map(
      entries.map(([canonical, configuration]) => [
        canonical,
        resolveMetadataSourceNodeByCanonical(paths, canonical, configuration),
      ]),
    );
  });

  suiteTeardown(() => {
    tree?.dispose();
    if (cacheRoot) {
      removeTempDir(cacheRoot);
    }
  });

  setup(() => {
    tempDirs = [];
  });

  teardown(() => {
    for (const dir of tempDirs) {
      removeTempDir(dir);
    }
    tempDirs = [];
  });

  const fixtureNode = (canonical: string): MetadataSourceNode => {
    const node = fixtureNodes.get(canonical);
    assert.ok(node, `нет узла ${canonical}`);
    return node;
  };

  const rememberTemp = (prefix: string): string => {
    const dir = createTempDir(prefix);
    tempDirs.push(dir);
    return dir;
  };

  const createTempConfig = (): string => {
    const root = rememberTemp('onecdev-meta-src-cfg-');
    writeRel(root, 'Configuration.xml', '<?xml version="1.0" encoding="UTF-8"?>\n<Configuration/>\n');
    return root;
  };

  const writeRel = (root: string, relPath: string, data: string | Buffer): string => {
    const abs = path.join(root, ...relPath.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, data);
    return abs;
  };

  const makeNode = (
    root: string,
    fields: Pick<MetadataSourceNode, 'canonicalPath' | 'nodeKind' | 'label'> & Partial<MetadataSourceNode>,
  ): MetadataSourceNode => ({
    configuration: 'Тест',
    configXmlPath: path.join(root, 'Configuration.xml'),
    ...fields,
  });

  const createJunction = (target: string, linkPath: string): boolean => {
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    try {
      fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EACCES' || code === 'EINVAL') {
        return false;
      }
      throw error;
    }
  };

  suite('константы и резолвер узла', () => {
    test('лимиты и перечень видов fileKind', () => {
      assert.strictEqual(DEFAULT_METADATA_FILE_LIMIT, 200);
      assert.strictEqual(MAX_METADATA_FILE_LIMIT, 1000);
      assert.strictEqual(MAX_METADATA_FILE_CONTENT_BYTES, 262144);
      assert.deepStrictEqual(METADATA_SOURCE_FILE_KINDS, [
        'configurationXml',
        'configDumpInfoXml',
        'metadataXml',
        'formDescriptor',
        'formBody',
        'templateDescriptor',
        'templateContent',
        'rightsXml',
        'commandInterfaceXml',
        'helpXml',
        'flowchartXml',
        'contentXml',
        'predefinedXml',
      ]);
    });

    test('resolveMetadataSourceNodeByCanonical: корень CF и корневой объект', () => {
      const root = resolveMetadataSourceNodeByCanonical(paths, 'Конфигурация', CF_NAME);
      assert.strictEqual(root.canonicalPath, 'Конфигурация');
      assert.strictEqual(root.configuration, CF_NAME);
      assert.strictEqual(root.nodeKind, 'configuration');
      assert.strictEqual(root.label, CF_NAME);
      assert.strictEqual(root.xmlPath, path.join(CF_ROOT, 'Configuration.xml'));
      assert.strictEqual(root.configXmlPath, path.join(CF_ROOT, 'Configuration.xml'));

      const catalog = resolveMetadataSourceNodeByCanonical(paths, 'Справочники.Контрагенты', CF_NAME);
      assert.strictEqual(catalog.configuration, CF_NAME);
      assert.strictEqual(catalog.nodeKind, 'Catalog');
      assert.strictEqual(catalog.label, 'Контрагенты');
      assert.strictEqual(catalog.xmlPath, path.join(CF_ROOT, 'Catalogs', 'Контрагенты.xml'));
      assert.strictEqual(catalog.ownerObjectXmlPath, undefined);
      assert.strictEqual(catalog.configXmlPath, path.join(CF_ROOT, 'Configuration.xml'));
    });

    test('resolveMetadataSourceNodeByCanonical: форма и расширение CFE отдают владельца и конфигурацию', () => {
      const form = resolveMetadataSourceNodeByCanonical(
        paths, 'Справочники.Контрагенты.Форма.ФормаЭлемента', CF_NAME,
      );
      assert.strictEqual(form.nodeKind, 'Form');
      assert.strictEqual(form.label, 'ФормаЭлемента');
      assert.strictEqual(form.ownerObjectXmlPath, path.join(CF_ROOT, 'Catalogs', 'Контрагенты.xml'));
      assert.strictEqual(form.configuration, CF_NAME);

      const extension = resolveMetadataSourceNodeByCanonical(paths, 'Расширение', CFE_NAME);
      assert.strictEqual(extension.nodeKind, 'extension');
      assert.strictEqual(extension.configuration, CFE_NAME);
      assert.strictEqual(extension.configXmlPath, path.join(CFE_ROOT, 'Configuration.xml'));
    });

    test('resolveMetadataSourceNodeByCanonical: несколько конфигураций требуют configuration, неизвестная — ошибка', () => {
      assert.throws(
        () => resolveMetadataSourceNodeByCanonical(paths, 'Справочники.Контрагенты'),
        /Укажите configuration/,
      );
      assert.throws(
        () => resolveMetadataSourceNodeByCanonical(paths, 'Справочники.Контрагенты', 'НетТакой'),
        /не найдена/,
      );
    });

    test('resolveMetadataSourceNodeByCanonical: корень без xmlPath — понятная ошибка', () => {
      const node = new MetadataNode(
        { label: 'БезКорня', nodeKind: 'configuration' },
        vscode.TreeItemCollapsibleState.None,
      );
      const root = new MetadataNode(
        { label: 'БезКорня', nodeKind: 'configuration' },
        vscode.TreeItemCollapsibleState.None,
      );
      const stub = {
        resolveIndexedNode: () => ({ node, root, canonicalPath: 'Конфигурация' }),
      } as unknown as McpMetadataPathService;
      assert.throws(
        () => resolveMetadataSourceNodeByCanonical(stub, 'Конфигурация'),
        /XML-файл|Configuration\.xml/,
      );
    });
  });

  suite('фикстуры example/2.21: корень CF/CFE', () => {
    test('CF: Configuration.xml и ConfigDumpInfo.xml читаются как слоты корня', () => {
      const node = fixtureNode('Конфигурация');
      const config = sourceFiles.read(node, { fileKind: 'configurationXml', limit: MAX_METADATA_FILE_LIMIT });
      assert.strictEqual(config.configuration, CF_NAME);
      assert.strictEqual(config.path, 'Конфигурация');
      assert.strictEqual(config.relativePath, 'Configuration.xml');
      assert.strictEqual(config.fileKind, 'configurationXml');
      assert.strictEqual(config.format, 'xml');
      assert.strictEqual(config.content, fixtureText(path.join(CF_ROOT, 'Configuration.xml')));
      assert.strictEqual(config.sizeBytes, fs.statSync(path.join(CF_ROOT, 'Configuration.xml')).size);

      const dump = sourceFiles.read(node, { fileKind: 'configDumpInfoXml', limit: MAX_METADATA_FILE_LIMIT });
      assert.strictEqual(dump.relativePath, 'ConfigDumpInfo.xml');
      assert.strictEqual(dump.fileKind, 'configDumpInfoXml');
      assert.strictEqual(dump.content, fixtureText(path.join(CF_ROOT, 'ConfigDumpInfo.xml')));

      assert.throws(() => sourceFiles.read(node, { fileKind: 'metadataXml' }), /не применим/);
      assert.throws(() => sourceFiles.read(node, { fileKind: 'helpXml' }), /Ext\/Help\.xml/);
    });

    test('CF: list корня — только корневые файлы и Ext/** без коллекций, .bsl исключены', () => {
      const node = fixtureNode('Конфигурация');
      const result = sourceFiles.list(node);
      assert.strictEqual(result.configuration, CF_NAME);
      assert.strictEqual(result.path, 'Конфигурация');
      assert.strictEqual(result.offset, 0);
      assert.strictEqual(result.limit, DEFAULT_METADATA_FILE_LIMIT);
      assert.strictEqual(result.truncated, false);
      assert.strictEqual(result.total, result.files.length);
      assert.ok(!('nextOffset' in result));
      const byPath = new Map(result.files.map((file) => [file.relativePath, file]));
      assert.strictEqual(byPath.get('Configuration.xml')?.fileKind, 'configurationXml');
      assert.strictEqual(byPath.get('ConfigDumpInfo.xml')?.fileKind, 'configDumpInfoXml');
      assert.strictEqual(byPath.get('Ext/ParentConfigurations.bin')?.format, 'binary');
      assert.strictEqual(byPath.get('Ext/ParentConfigurations.bin')?.readable, false);
      assert.strictEqual(byPath.get('Ext/ParentConfigurations.bin')?.fileKind, 'auxiliary');
      assert.ok(result.files.every((file) => !file.relativePath.toLowerCase().endsWith('.bsl')));
      assert.ok(result.files.every((file) => !file.relativePath.startsWith('Catalogs/')));
      const sorted = [...result.files].sort((left, right) => (left.relativePath < right.relativePath ? -1 : 1));
      assert.deepStrictEqual(result.files.map((file) => file.relativePath), sorted.map((file) => file.relativePath));
    });

    test('CF: относительный путь корня вне области, .bsl и .bin отвергаются', () => {
      const node = fixtureNode('Конфигурация');
      assert.throws(
        () => sourceFiles.read(node, { relativePath: 'Catalogs/Контрагенты.xml' }),
        /вне области/,
      );
      assert.throws(
        () => sourceFiles.read(node, { relativePath: 'Ext/ManagedApplicationModule.bsl' }),
        /BSL.*вне области|вне области.*BSL/,
      );
      assert.throws(
        () => sourceFiles.read(node, { relativePath: 'Ext/ParentConfigurations.bin' }),
        /бинарн/,
      );
    });

    test('корень без xmlPath: list перечисляет корневые файлы, configurationXml не применим', () => {
      const root = createTempConfig();
      writeRel(root, 'ConfigDumpInfo.xml', '<ConfigDumpInfo/>');
      const node = makeNode(root, {
        canonicalPath: 'Конфигурация',
        nodeKind: 'configuration',
        label: 'Тест',
      });
      const list = sourceFiles.list(node);
      assert.ok(list.files.some((file) => file.relativePath === 'ConfigDumpInfo.xml' && file.fileKind === 'configDumpInfoXml'));
      assert.throws(() => sourceFiles.read(node, { fileKind: 'configurationXml' }), /не применим/);
    });

    test('CFE: корень расширения читает Configuration.xml и перечисляет корневые файлы без Ext', () => {
      const node = fixtureNode('Расширение');
      const read = sourceFiles.read(node, { fileKind: 'configurationXml', limit: MAX_METADATA_FILE_LIMIT });
      assert.strictEqual(read.configuration, CFE_NAME);
      assert.strictEqual(read.relativePath, 'Configuration.xml');
      assert.strictEqual(read.content, fixtureText(path.join(CFE_ROOT, 'Configuration.xml')));

      const result = sourceFiles.list(node);
      assert.strictEqual(result.configuration, CFE_NAME);
      const byPath = new Map(result.files.map((file) => [file.relativePath, file]));
      assert.strictEqual(byPath.get('Configuration.xml')?.fileKind, 'configurationXml');
      assert.strictEqual(byPath.get('ConfigDumpInfo.xml')?.fileKind, 'configDumpInfoXml');
      assert.ok(result.files.every((file) => !file.relativePath.includes('/')));
    });
  });

  suite('фикстуры example/2.21: объекты, формы, роли, подсистемы, макеты', () => {
    test('Справочники.Контрагенты: metadataXml, list области и отказы слотов', () => {
      const node = fixtureNode('Справочники.Контрагенты');
      const descriptorPath = path.join(CF_ROOT, 'Catalogs', 'Контрагенты.xml');
      const metadata = sourceFiles.read(node, { fileKind: 'metadataXml', limit: MAX_METADATA_FILE_LIMIT });
      assert.strictEqual(metadata.relativePath, 'Catalogs/Контрагенты.xml');
      assert.strictEqual(metadata.fileKind, 'metadataXml');
      assert.strictEqual(metadata.content, fixtureText(descriptorPath));

      const list = sourceFiles.list(node);
      const pathsList = list.files.map((file) => file.relativePath);
      assert.strictEqual(list.files[0]?.relativePath, 'Catalogs/Контрагенты.xml');
      assert.strictEqual(list.files[0]?.fileKind, 'metadataXml');
      assert.ok(pathsList.includes('Catalogs/Контрагенты/Forms/ФормаЭлемента.xml'));
      assert.ok(pathsList.includes('Catalogs/Контрагенты/Forms/ФормаЭлемента/Ext/Form.xml'));
      assert.ok(pathsList.includes('Catalogs/Контрагенты/Templates/ЗагрузкаИзФайла.xml'));
      assert.ok(pathsList.includes('Catalogs/Контрагенты/Templates/ЗагрузкаИзФайла/Ext/Template.xml'));
      assert.ok(pathsList.every((item) => !item.toLowerCase().endsWith('.bsl')));
      assert.ok(pathsList.every((item) => !item.startsWith('Catalogs/Пользователи')));
      assert.strictEqual(list.truncated, false);
      assert.ok(!('nextOffset' in list));

      assert.throws(() => sourceFiles.read(node, { fileKind: 'helpXml' }), /Catalogs\/Контрагенты\/Ext\/Help\.xml/);
      assert.throws(() => sourceFiles.read(node, { fileKind: 'formBody' }), /не применим/);
      assert.throws(() => sourceFiles.read(node, { fileKind: 'formDescriptor' }), /не применим/);
      assert.throws(() => sourceFiles.read(node, { fileKind: 'rightsXml' }), /не применим/);
      assert.throws(() => sourceFiles.read(node, { fileKind: 'templateContent' }), /не применим/);
      assert.throws(() => sourceFiles.read(node, { fileKind: 'commandInterfaceXml' }), /не применим/);
      assert.throws(() => sourceFiles.read(node, { fileKind: 'configurationXml' }), /не применим/);
    });

    test('Справочники.Контрагенты.Форма.ФормаЭлемента: дескриптор и тело формы, не XML владельца', () => {
      const node = fixtureNode('Справочники.Контрагенты.Форма.ФормаЭлемента');
      assert.strictEqual(node.ownerObjectXmlPath, path.join(CF_ROOT, 'Catalogs', 'Контрагенты.xml'));
      const descriptorPath = path.join(CF_ROOT, 'Catalogs', 'Контрагенты', 'Forms', 'ФормаЭлемента.xml');
      const bodyPath = path.join(CF_ROOT, 'Catalogs', 'Контрагенты', 'Forms', 'ФормаЭлемента', 'Ext', 'Form.xml');

      const descriptor = sourceFiles.read(node, { fileKind: 'formDescriptor', limit: MAX_METADATA_FILE_LIMIT });
      assert.strictEqual(descriptor.relativePath, 'Catalogs/Контрагенты/Forms/ФормаЭлемента.xml');
      assert.strictEqual(descriptor.fileKind, 'formDescriptor');
      assert.strictEqual(descriptor.content, fixtureText(descriptorPath));

      const body = sourceFiles.read(node, { fileKind: 'formBody', limit: MAX_METADATA_FILE_LIMIT });
      assert.strictEqual(body.relativePath, 'Catalogs/Контрагенты/Forms/ФормаЭлемента/Ext/Form.xml');
      assert.strictEqual(body.fileKind, 'formBody');
      assert.strictEqual(body.content, fixtureText(bodyPath));
      assert.notStrictEqual(body.content, fixtureText(node.ownerObjectXmlPath ?? ''));

      const byRelative = sourceFiles.read(node, {
        relativePath: 'Catalogs/Контрагенты/Forms/ФормаЭлемента/Ext/Form.xml',
        limit: MAX_METADATA_FILE_LIMIT,
      });
      assert.strictEqual(byRelative.fileKind, 'formBody');
      assert.strictEqual(byRelative.content, body.content);

      assert.throws(() => sourceFiles.read(node, { fileKind: 'metadataXml' }), /не применим.*formDescriptor/s);

      const list = sourceFiles.list(node);
      const byPath = new Map(list.files.map((file) => [file.relativePath, file]));
      assert.strictEqual(byPath.get('Catalogs/Контрагенты/Forms/ФормаЭлемента.xml')?.fileKind, 'formDescriptor');
      assert.strictEqual(byPath.get('Catalogs/Контрагенты/Forms/ФормаЭлемента/Ext/Form.xml')?.fileKind, 'formBody');
      assert.ok(!list.files.some((file) => file.relativePath.toLowerCase().endsWith('.bsl')));
      assert.throws(() => sourceFiles.read(node, { fileKind: 'helpXml' }), /Forms\/ФормаЭлемента\/Ext\/Help\.xml/);
    });

    test('ОбщиеФормы.АЛКОВводРеквизитовОП: дескриптор, тело и list', () => {
      const node = fixtureNode('ОбщиеФормы.АЛКОВводРеквизитовОП');
      const descriptorPath = path.join(CF_ROOT, 'CommonForms', 'АЛКОВводРеквизитовОП.xml');
      const bodyPath = path.join(CF_ROOT, 'CommonForms', 'АЛКОВводРеквизитовОП', 'Ext', 'Form.xml');
      const descriptor = sourceFiles.read(node, { fileKind: 'formDescriptor', limit: MAX_METADATA_FILE_LIMIT });
      assert.strictEqual(descriptor.relativePath, 'CommonForms/АЛКОВводРеквизитовОП.xml');
      assert.strictEqual(descriptor.content, fixtureText(descriptorPath));
      const body = sourceFiles.read(node, { fileKind: 'formBody', limit: MAX_METADATA_FILE_LIMIT });
      assert.strictEqual(body.relativePath, 'CommonForms/АЛКОВводРеквизитовОП/Ext/Form.xml');
      assert.strictEqual(body.content, fixtureText(bodyPath));
      assert.throws(() => sourceFiles.read(node, { fileKind: 'metadataXml' }), /не применим.*formDescriptor/s);
      const list = sourceFiles.list(node);
      const kinds = new Map(list.files.map((file) => [file.relativePath, file.fileKind]));
      assert.strictEqual(kinds.get('CommonForms/АЛКОВводРеквизитовОП.xml'), 'formDescriptor');
      assert.strictEqual(kinds.get('CommonForms/АЛКОВводРеквизитовОП/Ext/Form.xml'), 'formBody');
      assert.ok(!list.files.some((file) => file.relativePath.toLowerCase().endsWith('.bsl')));
    });

    test('форма с именем Forms не путается с каталогом Forms (арифметика MetaPathResolver)', () => {
      const root = createTempConfig();
      writeRel(root, 'Catalogs/Объект.xml', '<MetaDataObject/>');
      const descriptorPath = writeRel(root, 'Catalogs/Объект/Forms/Forms.xml', '<Form/>');
      const bodyPath = writeRel(root, 'Catalogs/Объект/Forms/Forms/Ext/Form.xml', '<Form/>');
      const node = makeNode(root, {
        canonicalPath: 'Справочники.Объект.Форма.Forms',
        nodeKind: 'Form',
        label: 'Forms',
        xmlPath: path.join(root, 'Catalogs', 'Объект.xml'),
        ownerObjectXmlPath: path.join(root, 'Catalogs', 'Объект.xml'),
      });
      assert.strictEqual(sourceFiles.read(node, { fileKind: 'formDescriptor' }).content, fixtureText(descriptorPath));
      const body = sourceFiles.read(node, { fileKind: 'formBody' });
      assert.strictEqual(body.relativePath, 'Catalogs/Объект/Forms/Forms/Ext/Form.xml');
      assert.strictEqual(body.content, fixtureText(bodyPath));
    });

    test('макеты CF: дескриптор и содержимое, общий макет без файла содержимого', () => {
      const template = fixtureNode('Справочники.Контрагенты.Макет.ЗагрузкаИзФайла');
      const descriptorPath = path.join(CF_ROOT, 'Catalogs', 'Контрагенты', 'Templates', 'ЗагрузкаИзФайла.xml');
      const contentPath = path.join(CF_ROOT, 'Catalogs', 'Контрагенты', 'Templates', 'ЗагрузкаИзФайла', 'Ext', 'Template.xml');
      assert.strictEqual(
        sourceFiles.read(template, { fileKind: 'templateDescriptor', limit: MAX_METADATA_FILE_LIMIT }).content,
        fixtureText(descriptorPath),
      );
      const content = sourceFiles.read(template, { fileKind: 'templateContent', limit: MAX_METADATA_FILE_LIMIT });
      assert.strictEqual(content.relativePath, 'Catalogs/Контрагенты/Templates/ЗагрузкаИзФайла/Ext/Template.xml');
      assert.strictEqual(content.content, fixtureText(contentPath));
      assert.throws(() => sourceFiles.read(template, { fileKind: 'metadataXml' }), /не применим.*templateContent/s);
      const list = sourceFiles.list(template);
      const kinds = new Map(list.files.map((file) => [file.relativePath, file.fileKind]));
      assert.strictEqual(kinds.get('Catalogs/Контрагенты/Templates/ЗагрузкаИзФайла.xml'), 'templateDescriptor');
      assert.strictEqual(kinds.get('Catalogs/Контрагенты/Templates/ЗагрузкаИзФайла/Ext/Template.xml'), 'templateContent');

      const reportTemplate = fixtureNode('Отчеты.Запасы.Макет.ОсновнаяСхемаКомпоновкиДанных');
      assert.strictEqual(
        sourceFiles.read(reportTemplate, { fileKind: 'templateDescriptor' }).relativePath,
        'Reports/Запасы/Templates/ОсновнаяСхемаКомпоновкиДанных.xml',
      );
      const reportContent = sourceFiles.read(reportTemplate, { fileKind: 'templateContent', limit: MAX_METADATA_FILE_LIMIT });
      assert.strictEqual(
        reportContent.relativePath,
        'Reports/Запасы/Templates/ОсновнаяСхемаКомпоновкиДанных/Ext/Template.xml',
      );
      assert.strictEqual(
        reportContent.content,
        fixtureText(path.join(CF_ROOT, 'Reports', 'Запасы', 'Templates', 'ОсновнаяСхемаКомпоновкиДанных', 'Ext', 'Template.xml')),
      );

      const commonTemplate = fixtureNode('ОбщиеМакеты.Макет');
      const commonDescriptor = sourceFiles.read(commonTemplate, { fileKind: 'templateDescriptor' });
      assert.strictEqual(commonDescriptor.relativePath, 'CommonTemplates/Макет.xml');
      assert.strictEqual(commonDescriptor.content, fixtureText(path.join(CF_ROOT, 'CommonTemplates', 'Макет.xml')));
      assert.throws(
        () => sourceFiles.read(commonTemplate, { fileKind: 'templateContent' }),
        /CommonTemplates\/Макет\/Ext\/Template\.xml/,
      );
    });

    test('Роли.Администратор: metadataXml, rightsXml и list', () => {
      const node = fixtureNode('Роли.Администратор');
      const xmlPath = path.join(CF_ROOT, 'Roles', 'Администратор.xml');
      const rightsPath = path.join(CF_ROOT, 'Roles', 'Администратор', 'Ext', 'Rights.xml');
      const metadata = sourceFiles.read(node, { fileKind: 'metadataXml', limit: MAX_METADATA_FILE_LIMIT });
      assert.strictEqual(metadata.relativePath, 'Roles/Администратор.xml');
      assert.strictEqual(metadata.content, fixtureText(xmlPath));
      const rights = sourceFiles.read(node, { fileKind: 'rightsXml', limit: MAX_METADATA_FILE_LIMIT });
      assert.strictEqual(rights.relativePath, 'Roles/Администратор/Ext/Rights.xml');
      assert.strictEqual(rights.fileKind, 'rightsXml');
      assert.strictEqual(rights.content, fixtureText(rightsPath));
      assert.throws(() => sourceFiles.read(node, { fileKind: 'commandInterfaceXml' }), /не применим/);
      const list = sourceFiles.list(node);
      const kinds = new Map(list.files.map((file) => [file.relativePath, file.fileKind]));
      assert.strictEqual(kinds.get('Roles/Администратор.xml'), 'metadataXml');
      assert.strictEqual(kinds.get('Roles/Администратор/Ext/Rights.xml'), 'rightsXml');
    });

    test('Подсистема.Продажи и вложенная Розница: metadataXml, list, отсутствующий CommandInterface', () => {
      const sales = fixtureNode('Подсистема.Продажи');
      assert.strictEqual(
        sourceFiles.read(sales, { fileKind: 'metadataXml' }).relativePath,
        'Subsystems/Продажи.xml',
      );
      assert.throws(
        () => sourceFiles.read(sales, { fileKind: 'commandInterfaceXml' }),
        /Subsystems\/Продажи\/Ext\/CommandInterface\.xml/,
      );
      assert.throws(() => sourceFiles.read(sales, { fileKind: 'rightsXml' }), /не применим/);
      const list = sourceFiles.list(sales);
      const byPath = new Map(list.files.map((file) => [file.relativePath, file]));
      assert.strictEqual(byPath.get('Subsystems/Продажи.xml')?.fileKind, 'metadataXml');
      assert.ok(byPath.has('Subsystems/Продажи/Subsystems/Розница.xml'));
      assert.ok(list.files.every((file) => !file.relativePath.includes('Персонал')));

      const retail = fixtureNode('Подсистема.Продажи.Розница');
      assert.strictEqual(
        sourceFiles.read(retail, { fileKind: 'metadataXml' }).relativePath,
        'Subsystems/Продажи/Subsystems/Розница.xml',
      );
      assert.throws(
        () => sourceFiles.read(retail, { fileKind: 'commandInterfaceXml' }),
        /Subsystems\/Продажи\/Subsystems\/Розница\/Ext\/CommandInterface\.xml/,
      );
    });

    test('встроенный дочерний узел: metadataXml = XML владельца, область = область владельца', () => {
      const child = fixtureNode('Справочники.Контрагенты.ИНН');
      assert.strictEqual(child.nodeKind, 'Attribute');
      const metadata = sourceFiles.read(child, { fileKind: 'metadataXml', limit: MAX_METADATA_FILE_LIMIT });
      assert.strictEqual(metadata.relativePath, 'Catalogs/Контрагенты.xml');
      assert.strictEqual(metadata.content, fixtureText(path.join(CF_ROOT, 'Catalogs', 'Контрагенты.xml')));
      const ownerList = sourceFiles.list(fixtureNode('Справочники.Контрагенты'));
      const childList = sourceFiles.list(child);
      assert.deepStrictEqual(
        childList.files.map((file) => [file.relativePath, file.fileKind, file.format]),
        ownerList.files.map((file) => [file.relativePath, file.fileKind, file.format]),
      );
    });

    test('Справочники.Валюты: helpXml и вложенная HTML-страница через relativePath', () => {
      const node = fixtureNode('Справочники.Валюты');
      const helpPath = path.join(CF_ROOT, 'Catalogs', 'Валюты', 'Ext', 'Help.xml');
      const htmlPath = path.join(CF_ROOT, 'Catalogs', 'Валюты', 'Ext', 'Help', 'ru.html');
      const help = sourceFiles.read(node, { fileKind: 'helpXml', limit: MAX_METADATA_FILE_LIMIT });
      assert.strictEqual(help.relativePath, 'Catalogs/Валюты/Ext/Help.xml');
      assert.strictEqual(help.fileKind, 'helpXml');
      assert.strictEqual(help.content, fixtureText(helpPath));

      const html = sourceFiles.read(node, {
        relativePath: 'Catalogs/Валюты/Ext/Help/./ru.html',
        limit: MAX_METADATA_FILE_LIMIT,
      });
      assert.strictEqual(html.relativePath, 'Catalogs/Валюты/Ext/Help/ru.html');
      assert.strictEqual(html.fileKind, 'auxiliary');
      assert.strictEqual(html.format, 'html');
      assert.strictEqual(html.content, fixtureText(htmlPath));

      const list = sourceFiles.list(node);
      const byPath = new Map(list.files.map((file) => [file.relativePath, file]));
      assert.strictEqual(byPath.get('Catalogs/Валюты.xml')?.fileKind, 'metadataXml');
      assert.strictEqual(byPath.get('Catalogs/Валюты/Ext/Help.xml')?.fileKind, 'helpXml');
      assert.strictEqual(byPath.get('Catalogs/Валюты/Ext/Help/ru.html')?.fileKind, 'auxiliary');
      assert.strictEqual(byPath.get('Catalogs/Валюты/Ext/Help/ru.html')?.format, 'html');
      assert.strictEqual(byPath.get('Catalogs/Валюты/Ext/Help/ru.html')?.readable, true);
    });

    test('CFE EVOLC: роль, справочник и форма расширения', () => {
      const role = fixtureNode('Роли.ев_ОсновнаяРоль');
      const roleXml = sourceFiles.read(role, { fileKind: 'metadataXml', limit: MAX_METADATA_FILE_LIMIT });
      assert.strictEqual(roleXml.relativePath, 'Roles/ев_ОсновнаяРоль.xml');
      assert.strictEqual(roleXml.configuration, CFE_NAME);
      assert.throws(
        () => sourceFiles.read(role, { fileKind: 'rightsXml' }),
        /Roles\/ев_ОсновнаяРоль\/Ext\/Rights\.xml/,
      );

      const process = fixtureNode('Справочники.ев_РабочийПроцесс');
      assert.strictEqual(
        sourceFiles.read(process, { fileKind: 'metadataXml' }).relativePath,
        'Catalogs/ев_РабочийПроцесс.xml',
      );
      const processList = sourceFiles.list(process);
      assert.deepStrictEqual(processList.files.map((file) => file.relativePath), [
        'Catalogs/ев_РабочийПроцесс.xml',
        'Catalogs/ев_РабочийПроцесс/Forms/ФормаЭлемента.xml',
        'Catalogs/ев_РабочийПроцесс/Forms/ФормаЭлемента/Ext/Form.xml',
      ]);

      const form = fixtureNode('Справочники.Склады.Форма.ев_ФормаЭлемента');
      const descriptor = sourceFiles.read(form, { fileKind: 'formDescriptor', limit: MAX_METADATA_FILE_LIMIT });
      assert.strictEqual(descriptor.relativePath, 'Catalogs/Склады/Forms/ев_ФормаЭлемента.xml');
      const body = sourceFiles.read(form, { fileKind: 'formBody', limit: MAX_METADATA_FILE_LIMIT });
      assert.strictEqual(body.relativePath, 'Catalogs/Склады/Forms/ев_ФормаЭлемента/Ext/Form.xml');
      assert.strictEqual(
        body.content,
        fixtureText(path.join(CFE_ROOT, 'Catalogs', 'Склады', 'Forms', 'ев_ФормаЭлемента', 'Ext', 'Form.xml')),
      );
    });
  });

  suite('синтетические раскладки: макеты, роли, подсистемы, вспомогательные XML', () => {
    test('templateContent по типам макета: XML, Text, BinaryData/AddIn, HTML-страницы', () => {
      const root = createTempConfig();
      const ownerXml = writeRel(root, 'Catalogs/Владелец.xml', '<MetaDataObject/>');
      const addTemplate = (
        name: string,
        templateType: string,
        layout: 'flat' | 'deep' = 'flat',
      ): MetadataSourceNode => {
        const descriptor = layout === 'deep'
          ? path.join(root, 'Catalogs', 'Владелец', 'Templates', name, `${name}.xml`)
          : path.join(root, 'Catalogs', 'Владелец', 'Templates', `${name}.xml`);
        writeRel(
          root,
          fixtureRelative(root, descriptor),
          `<MetaDataObject><TemplateType>${templateType}</TemplateType></MetaDataObject>`,
        );
        return makeNode(root, {
          canonicalPath: `Справочники.Владелец.Макет.${name}`,
          nodeKind: 'Template',
          label: name,
          xmlPath: descriptor,
          ownerObjectXmlPath: ownerXml,
        });
      };

      const sheet = addTemplate('Sheet', 'SpreadsheetDocument');
      writeRel(root, 'Catalogs/Владелец/Templates/Sheet/Ext/Template.xml', '<SpreadsheetDocument/>');
      const sheetContent = sourceFiles.read(sheet, { fileKind: 'templateContent' });
      assert.strictEqual(sheetContent.relativePath, 'Catalogs/Владелец/Templates/Sheet/Ext/Template.xml');
      assert.strictEqual(sheetContent.format, 'xml');
      assert.strictEqual(sheetContent.content, '<SpreadsheetDocument/>');

      const text = addTemplate('Text', 'TextDocument', 'deep');
      const textRel = 'Catalogs/Владелец/Templates/Text/Ext/Template.txt';
      assert.throws(() => sourceFiles.read(text, { fileKind: 'templateContent' }), /Templates\/Text\/Ext\/Template\.txt/);
      writeRel(root, textRel, 'строка1\r\nстрока2\r\n');
      const textContent = sourceFiles.read(text, { fileKind: 'templateContent' });
      assert.strictEqual(textContent.relativePath, textRel);
      assert.strictEqual(textContent.format, 'text');
      assert.strictEqual(textContent.content, 'строка1\r\nстрока2\r\n');
      assert.strictEqual(textContent.eol, 'crlf');
      const textList = sourceFiles.list(text);
      const textKinds = new Map(textList.files.map((file) => [file.relativePath, file.fileKind]));
      assert.strictEqual(textKinds.get('Catalogs/Владелец/Templates/Text/Text.xml'), 'templateDescriptor');
      assert.strictEqual(textKinds.get(textRel), 'templateContent');

      const html = addTemplate('Html', 'HTMLDocument');
      writeRel(root, 'Catalogs/Владелец/Templates/Html/Ext/Template.xml', '<HTMLDocument/>');
      writeRel(root, 'Catalogs/Владелец/Templates/Html/Ext/Template/ru.html', '<html>Привет</html>');
      assert.strictEqual(
        sourceFiles.read(html, { fileKind: 'templateContent' }).relativePath,
        'Catalogs/Владелец/Templates/Html/Ext/Template.xml',
      );
      const htmlPage = sourceFiles.read(html, {
        relativePath: 'Catalogs/Владелец/Templates/Html/Ext/Template/ru.html',
      });
      assert.strictEqual(htmlPage.fileKind, 'auxiliary');
      assert.strictEqual(htmlPage.format, 'html');
      assert.strictEqual(htmlPage.content, '<html>Привет</html>');
      const htmlList = sourceFiles.list(html);
      const htmlKinds = new Map(htmlList.files.map((file) => [file.relativePath, file.fileKind]));
      assert.strictEqual(htmlKinds.get('Catalogs/Владелец/Templates/Html/Ext/Template.xml'), 'templateContent');
      assert.strictEqual(htmlKinds.get('Catalogs/Владелец/Templates/Html/Ext/Template/ru.html'), 'auxiliary');

      for (const [name, type] of [['Binary', 'BinaryData'], ['Addin', 'AddIn']] as const) {
        const binary = addTemplate(name, type);
        const binRel = `Catalogs/Владелец/Templates/${name}/Ext/Template.bin`;
        writeRel(root, binRel, Buffer.from([1, 2, 3, 0]));
        assert.throws(() => sourceFiles.read(binary, { fileKind: 'templateContent' }), /бинарн/);
        const binaryList = sourceFiles.list(binary);
        const entry = binaryList.files.find((file) => file.relativePath === binRel);
        assert.ok(entry);
        assert.strictEqual(entry.fileKind, 'templateContent');
        assert.strictEqual(entry.format, 'binary');
        assert.strictEqual(entry.readable, false);
      }

      const unknown = addTemplate('Unknown', 'НеизвестныйТип');
      assert.throws(() => sourceFiles.read(unknown, { fileKind: 'templateContent' }), /Не удалось определить содержимое макета/);
      assert.strictEqual(
        sourceFiles.list(unknown).files.find((file) => file.relativePath.endsWith('Unknown.xml'))?.fileKind,
        'templateDescriptor',
      );

      const missing = makeNode(root, {
        canonicalPath: 'Справочники.Владелец.Макет.Нет',
        nodeKind: 'Template',
        label: 'Нет',
        xmlPath: path.join(root, 'Catalogs', 'Владелец', 'Templates', 'Нет.xml'),
        ownerObjectXmlPath: ownerXml,
      });
      assert.throws(() => sourceFiles.read(missing, { fileKind: 'templateDescriptor' }), /Templates\/Нет\.xml/);
      assert.throws(() => sourceFiles.read(missing, { fileKind: 'templateContent' }), /Не удалось определить содержимое макета/);
      assert.deepStrictEqual(sourceFiles.list(missing).files, []);
    });

    test('глубокая роль: metadataXml и rightsXml через resolveRightsXmlPath', () => {
      const root = createTempConfig();
      const xmlPath = writeRel(root, 'Roles/Глубокая/Глубокая.xml', '<Role/>');
      const rightsPath = writeRel(root, 'Roles/Глубокая/Ext/Rights.xml', '<Rights/>');
      const node = makeNode(root, {
        canonicalPath: 'Роли.Глубокая',
        nodeKind: 'Role',
        label: 'Глубокая',
        xmlPath,
      });
      assert.strictEqual(sourceFiles.read(node, { fileKind: 'metadataXml' }).content, fixtureText(xmlPath));
      assert.strictEqual(sourceFiles.read(node, { fileKind: 'rightsXml' }).content, fixtureText(rightsPath));
      const list = sourceFiles.list(node);
      const kinds = new Map(list.files.map((file) => [file.relativePath, file.fileKind]));
      assert.strictEqual(kinds.get('Roles/Глубокая/Глубокая.xml'), 'metadataXml');
      assert.strictEqual(kinds.get('Roles/Глубокая/Ext/Rights.xml'), 'rightsXml');
    });

    test('CommandInterface.xml подсистем: плоская, вложенная и глубокая раскладки', () => {
      const root = createTempConfig();
      writeRel(root, 'Subsystems/Продажи.xml', '<Subsystem/>');
      writeRel(root, 'Subsystems/Продажи/Ext/CommandInterface.xml', '<CommandInterface>flat</CommandInterface>');
      writeRel(root, 'Subsystems/Продажи/Subsystems/Розница.xml', '<Subsystem/>');
      writeRel(
        root,
        'Subsystems/Продажи/Subsystems/Розница/Ext/CommandInterface.xml',
        '<CommandInterface>nested</CommandInterface>',
      );
      writeRel(root, 'Subsystems/Глубокая/Глубокая.xml', '<Subsystem/>');
      writeRel(root, 'Subsystems/Глубокая/Ext/CommandInterface.xml', '<CommandInterface>deep</CommandInterface>');
      const sales = makeNode(root, {
        canonicalPath: 'Подсистема.Продажи',
        nodeKind: 'Subsystem',
        label: 'Продажи',
        xmlPath: path.join(root, 'Subsystems', 'Продажи.xml'),
      });
      const nested = makeNode(root, {
        canonicalPath: 'Подсистема.Продажи.Розница',
        nodeKind: 'Subsystem',
        label: 'Розница',
        xmlPath: path.join(root, 'Subsystems', 'Продажи', 'Subsystems', 'Розница.xml'),
      });
      const deep = makeNode(root, {
        canonicalPath: 'Подсистема.Глубокая',
        nodeKind: 'Subsystem',
        label: 'Глубокая',
        xmlPath: path.join(root, 'Subsystems', 'Глубокая', 'Глубокая.xml'),
      });

      const salesCi = sourceFiles.read(sales, { fileKind: 'commandInterfaceXml' });
      assert.strictEqual(salesCi.relativePath, 'Subsystems/Продажи/Ext/CommandInterface.xml');
      assert.strictEqual(salesCi.fileKind, 'commandInterfaceXml');
      assert.strictEqual(salesCi.content, '<CommandInterface>flat</CommandInterface>');
      const nestedCi = sourceFiles.read(nested, { fileKind: 'commandInterfaceXml' });
      assert.strictEqual(nestedCi.relativePath, 'Subsystems/Продажи/Subsystems/Розница/Ext/CommandInterface.xml');
      assert.strictEqual(nestedCi.content, '<CommandInterface>nested</CommandInterface>');
      const deepCi = sourceFiles.read(deep, { fileKind: 'commandInterfaceXml' });
      assert.strictEqual(deepCi.relativePath, 'Subsystems/Глубокая/Ext/CommandInterface.xml');
      assert.strictEqual(deepCi.content, '<CommandInterface>deep</CommandInterface>');

      const deepList = sourceFiles.list(deep);
      const deepKinds = new Map(deepList.files.map((file) => [file.relativePath, file.fileKind]));
      assert.strictEqual(deepKinds.get('Subsystems/Глубокая/Глубокая.xml'), 'metadataXml');
      assert.strictEqual(deepKinds.get('Subsystems/Глубокая/Ext/CommandInterface.xml'), 'commandInterfaceXml');
    });

    test('вспомогательные Ext XML на объекте: все четыре слота и list', () => {
      const root = createTempConfig();
      const xmlPath = writeRel(root, 'Catalogs/Объект.xml', '<MetaDataObject/>');
      const files: readonly [string, MetadataSourceFileKind][] = [
        ['Help.xml', 'helpXml'],
        ['Flowchart.xml', 'flowchartXml'],
        ['Content.xml', 'contentXml'],
        ['Predefined.xml', 'predefinedXml'],
      ];
      const node = makeNode(root, {
        canonicalPath: 'Справочники.Объект',
        nodeKind: 'Catalog',
        label: 'Объект',
        xmlPath,
      });
      for (const [fileName, kind] of files) {
        const abs = writeRel(root, `Catalogs/Объект/Ext/${fileName}`, `<${kind}/>`);
        const read = sourceFiles.read(node, { fileKind: kind });
        assert.strictEqual(read.relativePath, `Catalogs/Объект/Ext/${fileName}`);
        assert.strictEqual(read.fileKind, kind);
        assert.strictEqual(read.content, fixtureText(abs));
      }
      const list = sourceFiles.list(node);
      const kinds = new Map(list.files.map((file) => [file.relativePath, file.fileKind]));
      assert.strictEqual(kinds.get('Catalogs/Объект.xml'), 'metadataXml');
      for (const [fileName, kind] of files) {
        assert.strictEqual(kinds.get(`Catalogs/Объект/Ext/${fileName}`), kind);
      }
    });
  });

  suite('list: сортировка, форматы, пагинация, отсутствующие файлы', () => {
    test('сортировка по кодпоинтам, классификация, фильтр .bsl и форматы', () => {
      const root = createTempConfig();
      const descriptor = writeRel(root, 'Catalogs/X.xml', '<MetaDataObject/>');
      const content: readonly [string, string | Buffer][] = [
        ['Ext/A.txt', 'a'],
        ['Ext/A.txt.bak', 'bak'],
        ['Ext/B.txt', 'B'],
        ['Ext/Help.xml', '<Help/>'],
        ['Ext/Help/ru.html', '<html/>'],
        ['Ext/ab.txt', 'ab'],
        ['Ext/b2.txt', 'b2'],
        ['Ext/data.bin', Buffer.from([1, 2])],
        ['Ext/Module.bsl', 'Процедура Тест() КонецПроцедуры'],
        ['Ext/UPPER.BSL', 'Процедура Верх() КонецПроцедуры'],
        ['Ext/page.htm', '<p/>'],
        ['Ext/unknown.dat', '??'],
        ['Ext/Я.txt', 'я'],
        ['Ext/а.txt', 'а'],
      ];
      for (const [rel, data] of content) {
        writeRel(root, `Catalogs/X/${rel}`, data);
      }
      const node = makeNode(root, {
        canonicalPath: 'Справочники.X',
        nodeKind: 'Catalog',
        label: 'X',
        xmlPath: descriptor,
      });
      const result = sourceFiles.list(node);
      const expected = [
        ['Catalogs/X.xml', 'metadataXml', 'xml', true],
        ['Catalogs/X/Ext/A.txt', 'auxiliary', 'text', true],
        ['Catalogs/X/Ext/A.txt.bak', 'auxiliary', 'other', false],
        ['Catalogs/X/Ext/B.txt', 'auxiliary', 'text', true],
        ['Catalogs/X/Ext/Help.xml', 'helpXml', 'xml', true],
        ['Catalogs/X/Ext/Help/ru.html', 'auxiliary', 'html', true],
        ['Catalogs/X/Ext/ab.txt', 'auxiliary', 'text', true],
        ['Catalogs/X/Ext/b2.txt', 'auxiliary', 'text', true],
        ['Catalogs/X/Ext/data.bin', 'auxiliary', 'binary', false],
        ['Catalogs/X/Ext/page.htm', 'auxiliary', 'html', true],
        ['Catalogs/X/Ext/unknown.dat', 'auxiliary', 'other', false],
        ['Catalogs/X/Ext/Я.txt', 'auxiliary', 'text', true],
        ['Catalogs/X/Ext/а.txt', 'auxiliary', 'text', true],
      ] as const;
      assert.strictEqual(result.total, expected.length);
      assert.deepStrictEqual(
        result.files.map((file) => [file.relativePath, file.fileKind, file.format, file.readable]),
        expected.map((item) => [...item]),
      );
      assert.strictEqual(result.files[2]?.sizeBytes, 3);
      assert.ok(!result.files.some((file) => file.relativePath.toLowerCase().endsWith('.bsl')));

      const page = sourceFiles.list(node, { offset: 2, limit: 3 });
      assert.strictEqual(page.offset, 2);
      assert.strictEqual(page.limit, 3);
      assert.strictEqual(page.total, expected.length);
      assert.deepStrictEqual(page.files.map((file) => file.relativePath), [
        'Catalogs/X/Ext/A.txt.bak',
        'Catalogs/X/Ext/B.txt',
        'Catalogs/X/Ext/Help.xml',
      ]);
      assert.strictEqual(page.truncated, true);
      assert.strictEqual(page.nextOffset, 5);

      const last = sourceFiles.list(node, { offset: 12, limit: 5 });
      assert.deepStrictEqual(last.files.map((file) => file.relativePath), ['Catalogs/X/Ext/а.txt']);
      assert.strictEqual(last.truncated, false);
      assert.ok(!('nextOffset' in last));

      const afterEnd = sourceFiles.list(node, { offset: 20, limit: 5 });
      assert.deepStrictEqual(afterEnd.files, []);
      assert.strictEqual(afterEnd.total, expected.length);
      assert.strictEqual(afterEnd.truncated, false);
      assert.ok(!('nextOffset' in afterEnd));

      const capped = sourceFiles.list(node, { limit: 5000 });
      assert.strictEqual(capped.limit, MAX_METADATA_FILE_LIMIT);
      assert.strictEqual(capped.files.length, expected.length);
    });

    test('list: отсутствующий homeDir и дескриптор не падают', () => {
      const root = createTempConfig();
      const missing = makeNode(root, {
        canonicalPath: 'Справочники.Пустой',
        nodeKind: 'Catalog',
        label: 'Пустой',
        xmlPath: path.join(root, 'Catalogs', 'Пустой.xml'),
      });
      const empty = sourceFiles.list(missing);
      assert.deepStrictEqual(empty.files, []);
      assert.strictEqual(empty.total, 0);
      assert.throws(
        () => sourceFiles.read(missing, { fileKind: 'metadataXml' }),
        /Catalogs\/Пустой\.xml/,
      );

      writeRel(root, 'Catalogs/ТолькоДескриптор.xml', '<MetaDataObject/>');
      const onlyDescriptor = makeNode(root, {
        canonicalPath: 'Справочники.ТолькоДескриптор',
        nodeKind: 'Catalog',
        label: 'ТолькоДескриптор',
        xmlPath: path.join(root, 'Catalogs', 'ТолькоДескриптор.xml'),
      });
      const result = sourceFiles.list(onlyDescriptor);
      assert.deepStrictEqual(result.files.map((file) => [file.relativePath, file.fileKind]), [
        ['Catalogs/ТолькоДескриптор.xml', 'metadataXml'],
      ]);

      const directoryAsXml = path.join(root, 'Catalogs', 'Каталог.xml');
      fs.mkdirSync(directoryAsXml, { recursive: true });
      const directoryNode = makeNode(root, {
        canonicalPath: 'Справочники.Каталог',
        nodeKind: 'Catalog',
        label: 'Каталог',
        xmlPath: directoryAsXml,
      });
      assert.deepStrictEqual(sourceFiles.list(directoryNode).files, []);
      assert.throws(() => sourceFiles.read(directoryNode, { fileKind: 'metadataXml' }), /каталогом/);
    });

    test('корень конфигурации через junction-алиас не ломает containment', function () {
      const container = rememberTemp('onecdev-meta-src-alias-');
      const realRoot = path.join(container, 'real');
      fs.mkdirSync(realRoot, { recursive: true });
      writeRel(realRoot, 'Configuration.xml', '<Configuration/>');
      const descriptor = writeRel(realRoot, 'Catalogs/X.xml', '<MetaDataObject/>');
      writeRel(realRoot, 'Catalogs/X/Ext/Help.xml', '<Help/>');
      const alias = path.join(container, 'alias');
      if (!createJunction(realRoot, alias)) {
        this.skip();
        return;
      }
      const node = makeNode(alias, {
        canonicalPath: 'Справочники.X',
        nodeKind: 'Catalog',
        label: 'X',
        xmlPath: path.join(alias, 'Catalogs', 'X.xml'),
      });
      assert.strictEqual(sourceFiles.read(node, { fileKind: 'metadataXml' }).content, fixtureText(descriptor));
      assert.strictEqual(sourceFiles.read(node, { fileKind: 'helpXml' }).relativePath, 'Catalogs/X/Ext/Help.xml');
      const list = sourceFiles.list(node);
      assert.deepStrictEqual(
        list.files.map((file) => [file.relativePath, file.fileKind]),
        [
          ['Catalogs/X.xml', 'metadataXml'],
          ['Catalogs/X/Ext/Help.xml', 'helpXml'],
        ],
      );
    });

    test('list: узел вне корня не читает и не перечисляет файлы; дескриптор через junction пропускается', function () {
      const container = rememberTemp('onecdev-meta-src-sec-');
      const root = path.join(container, 'cf');
      fs.mkdirSync(root, { recursive: true });
      writeRel(root, 'Configuration.xml', '<Configuration/>');
      const outsideDir = path.join(container, 'outside');
      fs.mkdirSync(outsideDir, { recursive: true });
      const secretPath = path.join(outsideDir, 'Secret.xml');
      fs.writeFileSync(secretPath, '<Secret/>');
      fs.writeFileSync(path.join(outsideDir, 'Fake.xml'), '<OutsideFake/>');

      const outsideNode = makeNode(root, {
        canonicalPath: 'Справочники.Внешний',
        nodeKind: 'Catalog',
        label: 'Внешний',
        xmlPath: secretPath,
      });
      assert.deepStrictEqual(sourceFiles.list(outsideNode).files, []);
      assert.throws(
        () => sourceFiles.read(outsideNode, { fileKind: 'metadataXml' }),
        /вне области/,
      );

      const linkDir = path.join(root, 'Catalogs', 'Link');
      if (!createJunction(outsideDir, linkDir)) {
        this.skip();
        return;
      }
      writeRel(root, 'Catalogs/Fake.xml', '<Fake/>');
      const viaLink = makeNode(root, {
        canonicalPath: 'Справочники.Fake',
        nodeKind: 'Catalog',
        label: 'Fake',
        xmlPath: path.join(linkDir, 'Fake.xml'),
      });
      assert.deepStrictEqual(sourceFiles.list(viaLink).files, []);
      assert.throws(
        () => sourceFiles.read(viaLink, { fileKind: 'metadataXml' }),
        /пределы|небезопасн/,
      );

      const otherObject = path.join(root, 'Catalogs', 'Other');
      fs.mkdirSync(otherObject, { recursive: true });
      fs.writeFileSync(path.join(otherObject, 'Fake.xml'), '<FakeInside/>');
      const linkInside = path.join(root, 'Catalogs', 'LinkInside');
      if (!createJunction(otherObject, linkInside)) {
        this.skip();
        return;
      }
      const viaInsideLink = makeNode(root, {
        canonicalPath: 'Справочники.FakeInside',
        nodeKind: 'Catalog',
        label: 'Fake',
        xmlPath: path.join(linkInside, 'Fake.xml'),
      });
      assert.deepStrictEqual(sourceFiles.list(viaInsideLink).files, []);
      assert.throws(
        () => sourceFiles.read(viaInsideLink, { fileKind: 'metadataXml' }),
        /пределы|небезопасн/,
      );
    });
  });

  suite('read: BOM/EOL/строки/пагинация/байтовый лимит', () => {
    const createCatalogContext = (): { readonly root: string; readonly node: MetadataSourceNode } => {
      const root = createTempConfig();
      const xmlPath = writeRel(root, 'Catalogs/X.xml', '<MetaDataObject/>');
      const node = makeNode(root, {
        canonicalPath: 'Справочники.X',
        nodeKind: 'Catalog',
        label: 'X',
        xmlPath,
      });
      return { root, node };
    };

    test('EOL: crlf, lf, cr, mixed, none; пустой файл; файл без переводов', () => {
      const { root, node } = createCatalogContext();
      const cases: readonly [string, string, MetadataSourceFileReadResult['eol'], number][] = [
        ['crlf.txt', 'a\r\nb', 'crlf', 2],
        ['lf.txt', 'a\nb\n', 'lf', 2],
        ['cr.txt', 'a\rb', 'cr', 2],
        ['mixed.txt', 'a\r\nb\nc', 'mixed', 3],
        ['none.txt', 'abc', 'none', 1],
        ['trailing.txt', 'a\n', 'lf', 1],
      ];
      for (const [name, data, eol, totalLines] of cases) {
        const rel = `Catalogs/X/Ext/${name}`;
        writeRel(root, rel, data);
        const result = sourceFiles.read(node, { relativePath: rel });
        assert.strictEqual(result.format, 'text');
        assert.strictEqual(result.eol, eol, name);
        assert.strictEqual(result.totalLines, totalLines, name);
        assert.strictEqual(result.content, data, name);
        assert.strictEqual(result.hasBom, false, name);
        assert.strictEqual(result.truncated, false, name);
        assert.strictEqual(result.byteTruncated, false, name);
        assert.ok(!('nextOffset' in result), name);
      }

      const emptyRel = 'Catalogs/X/Ext/empty.txt';
      writeRel(root, emptyRel, Buffer.alloc(0));
      const empty = sourceFiles.read(node, { relativePath: emptyRel });
      assert.strictEqual(empty.sizeBytes, 0);
      assert.strictEqual(empty.hasBom, false);
      assert.strictEqual(empty.eol, 'none');
      assert.strictEqual(empty.totalLines, 0);
      assert.strictEqual(empty.returnedLines, 0);
      assert.strictEqual(empty.offset, 0);
      assert.strictEqual(empty.limit, DEFAULT_METADATA_FILE_LIMIT);
      assert.strictEqual(empty.content, '');
      assert.strictEqual(empty.truncated, false);
      assert.strictEqual(empty.byteTruncated, false);
      assert.ok(!('nextOffset' in empty));
    });

    test('BOM снимается с content, hasBom=true, sizeBytes включает BOM', () => {
      const { root, node } = createCatalogContext();
      const rel = 'Catalogs/X/Ext/bom.txt';
      const body = Buffer.from('строка1\r\nстрока2\r\n', 'utf8');
      const bytes = Buffer.concat([BOM_BYTES, body]);
      writeRel(root, rel, bytes);
      const result = sourceFiles.read(node, { relativePath: rel });
      assert.strictEqual(result.hasBom, true);
      assert.strictEqual(result.sizeBytes, bytes.length);
      assert.strictEqual(result.content, 'строка1\r\nстрока2\r\n');
      assert.strictEqual(result.eol, 'crlf');
      assert.strictEqual(result.totalLines, 2);
      assert.strictEqual(result.format, 'text');
    });

    test('срез offset/limit сохраняет исходные EOL, offset за концом, nextOffset', () => {
      const { root, node } = createCatalogContext();
      const rel = 'Catalogs/X/Ext/slice.txt';
      writeRel(root, rel, 'l0\r\nl1\nl2\r\nl3');
      const first = sourceFiles.read(node, { relativePath: rel, offset: 1, limit: 2 });
      assert.strictEqual(first.content, 'l1\nl2\r\n');
      assert.strictEqual(first.totalLines, 4);
      assert.strictEqual(first.eol, 'mixed');
      assert.strictEqual(first.offset, 1);
      assert.strictEqual(first.limit, 2);
      assert.strictEqual(first.returnedLines, 2);
      assert.strictEqual(first.truncated, true);
      assert.strictEqual(first.nextOffset, 3);

      const second = sourceFiles.read(node, { relativePath: rel, offset: 3, limit: 2 });
      assert.strictEqual(second.content, 'l3');
      assert.strictEqual(second.returnedLines, 1);
      assert.strictEqual(second.truncated, false);
      assert.ok(!('nextOffset' in second));

      const afterEnd = sourceFiles.read(node, { relativePath: rel, offset: 10, limit: 2 });
      assert.strictEqual(afterEnd.content, '');
      assert.strictEqual(afterEnd.returnedLines, 0);
      assert.strictEqual(afterEnd.offset, 10);
      assert.strictEqual(afterEnd.truncated, false);
      assert.ok(!('nextOffset' in afterEnd));

      const defaults = sourceFiles.read(node, { relativePath: rel });
      assert.strictEqual(defaults.offset, 0);
      assert.strictEqual(defaults.limit, DEFAULT_METADATA_FILE_LIMIT);
      assert.strictEqual(defaults.returnedLines, 4);
    });

    test('байтовый лимит: многострочный файл ниже лимита читается целиком', () => {
      const { root, node } = createCatalogContext();
      const rel = 'Catalogs/X/Ext/small-many.txt';
      const data = Array.from({ length: 100 }, () => 'line').join('\n');
      writeRel(root, rel, data);
      const result = sourceFiles.read(node, { relativePath: rel, limit: 1000 });
      assert.strictEqual(result.totalLines, 100);
      assert.strictEqual(result.returnedLines, 100);
      assert.strictEqual(result.byteTruncated, false);
      assert.strictEqual(result.truncated, false);
      assert.strictEqual(result.content, data);
    });

    test('байтовый лимит: обрезка по границе строки и nextOffset на следующую строку', () => {
      const { root, node } = createCatalogContext();
      const rel = 'Catalogs/X/Ext/big-lines.txt';
      const line1 = 'a'.repeat(100_000);
      const line2 = 'b'.repeat(100_000);
      const line3 = 'c'.repeat(100_000);
      writeRel(root, rel, `${line1}\n${line2}\n${line3}`);
      const first = sourceFiles.read(node, { relativePath: rel });
      assert.strictEqual(first.totalLines, 3);
      assert.strictEqual(first.returnedLines, 2);
      assert.strictEqual(first.content, `${line1}\n${line2}\n`);
      assert.strictEqual(first.byteTruncated, true);
      assert.strictEqual(first.truncated, true);
      assert.strictEqual(first.nextOffset, 2);
      const second = sourceFiles.read(node, { relativePath: rel, offset: 2 });
      assert.strictEqual(second.content, line3);
      assert.strictEqual(second.returnedLines, 1);
      assert.strictEqual(second.byteTruncated, false);
      assert.strictEqual(second.truncated, false);
    });

    test('байтовый лимит: одна строка больше лимита обрезается по границе UTF-8, хвост не добирается', () => {
      const { root, node } = createCatalogContext();
      const rel = 'Catalogs/X/Ext/giant-utf8.txt';
      const data = `a${'😀'.repeat(70_000)}`;
      writeRel(root, rel, data);
      const result = sourceFiles.read(node, { relativePath: rel });
      const expectedPrefix = `a${'😀'.repeat(65_535)}`;
      assert.strictEqual(result.content, expectedPrefix);
      assert.strictEqual(Buffer.byteLength(result.content, 'utf8'), 262_141);
      assert.ok(Buffer.byteLength(result.content, 'utf8') <= MAX_METADATA_FILE_CONTENT_BYTES);
      assert.ok(!result.content.includes('\uFFFD'));
      assert.strictEqual(result.byteTruncated, true);
      assert.strictEqual(result.totalLines, 1);
      assert.strictEqual(result.returnedLines, 1);
      assert.strictEqual(result.truncated, false);
      assert.ok(!('nextOffset' in result));

      const asciiRel = 'Catalogs/X/Ext/giant-ascii.txt';
      writeRel(root, asciiRel, 'x'.repeat(MAX_METADATA_FILE_CONTENT_BYTES + 10));
      const ascii = sourceFiles.read(node, { relativePath: asciiRel });
      assert.strictEqual(ascii.content.length, MAX_METADATA_FILE_CONTENT_BYTES);
      assert.strictEqual(ascii.byteTruncated, true);
      assert.strictEqual(ascii.returnedLines, 1);
      assert.strictEqual(ascii.truncated, false);
      assert.ok(!('nextOffset' in ascii));
      const tail = sourceFiles.read(node, { relativePath: asciiRel, offset: 1 });
      assert.strictEqual(tail.content, '');
      assert.strictEqual(tail.returnedLines, 0);
    });

    test('отказы read: NUL в .xml, бинарник, неподдерживаемое расширение, .bsl, отсутствие и каталог', () => {
      const { root, node } = createCatalogContext();
      writeRel(root, 'Catalogs/X/Ext/nul.xml', Buffer.from('<?xml?>\0<root/>', 'utf8'));
      assert.throws(
        () => sourceFiles.read(node, { relativePath: 'Catalogs/X/Ext/nul.xml' }),
        /бинарн|NUL/,
      );
      writeRel(root, 'Catalogs/X/Ext/data.bin', Buffer.from([0, 1, 2]));
      assert.throws(
        () => sourceFiles.read(node, { relativePath: 'Catalogs/X/Ext/data.bin' }),
        /бинарн/,
      );
      writeRel(root, 'Catalogs/X/Ext/data.dat', 'data');
      assert.throws(
        () => sourceFiles.read(node, { relativePath: 'Catalogs/X/Ext/data.dat' }),
        /неподдерживаем/,
      );
      writeRel(root, 'Catalogs/X/Ext/Module.bsl', 'Процедура Тест() КонецПроцедуры');
      writeRel(root, 'Catalogs/X/Ext/UPPER.BSL', 'Процедура Верх() КонецПроцедуры');
      assert.throws(
        () => sourceFiles.read(node, { relativePath: 'Catalogs/X/Ext/Module.bsl' }),
        /BSL.*вне области/,
      );
      assert.throws(
        () => sourceFiles.read(node, { relativePath: 'Catalogs/X/Ext/UPPER.BSL' }),
        /BSL.*вне области/,
      );
      assert.throws(
        () => sourceFiles.read(node, { relativePath: 'Catalogs/X/Ext/Нет.xml' }),
        /не найден/,
      );
      assert.throws(
        () => sourceFiles.read(node, { relativePath: 'Catalogs/X/Ext' }),
        /каталогом/,
      );
      writeRel(root, 'Catalogs/X/Ext/ok.txt', 'ok');
      const normalized = sourceFiles.read(node, { relativePath: './Catalogs/X/Ext/ok.txt' });
      assert.strictEqual(normalized.relativePath, 'Catalogs/X/Ext/ok.txt');
    });
  });

  suite('read: отказы селекторов, relativePath, области и симлинков', () => {
    test('ровно один селектор: оба или ни одного — ошибка', () => {
      const node = fixtureNode('Справочники.Контрагенты');
      assert.throws(
        () => sourceFiles.read(node, { fileKind: 'metadataXml', relativePath: 'Catalogs/Контрагенты.xml' }),
        /ровно одно/,
      );
      assert.throws(() => sourceFiles.read(node, {}), /ровно одно/);
    });

    test('недопустимый relativePath: пустой, NUL, \\\\, абсолютный, диск, .., пустой сегмент, "."', () => {
      const node = fixtureNode('Справочники.Контрагенты');
      const invalid: readonly [string, RegExp][] = [
        ['', /не должен быть пустым/],
        ['   ', /не должен быть пустым/],
        ['Catalogs/X.xml\0', /NUL/],
        ['Catalogs\\X.xml', /обратный слеш|разделитель/],
        ['/Catalogs/X.xml', /относительным/],
        ['C:/Catalogs/X.xml', /относительным/],
        ['../outside.xml', /"\.\."/],
        ['Catalogs/../../outside.xml', /"\.\."/],
        ['Catalogs//X.xml', /пустой сегмент/],
        ['Catalogs/X.xml/', /пустой сегмент/],
        ['.', /не указывает на файл/],
      ];
      for (const [relativePath, pattern] of invalid) {
        assert.throws(
          () => sourceFiles.read(node, { relativePath }),
          pattern,
          `ожидалась ошибка для "${relativePath}"`,
        );
      }
    });

    test('выход из области узла: чужой объект и XML владельца у формы', () => {
      const catalog = fixtureNode('Справочники.Контрагенты');
      assert.throws(
        () => sourceFiles.read(catalog, { relativePath: 'Catalogs/Пользователи.xml' }),
        /вне области/,
      );
      const form = fixtureNode('Справочники.Контрагенты.Форма.ФормаЭлемента');
      assert.throws(
        () => sourceFiles.read(form, { relativePath: 'Catalogs/Контрагенты.xml' }),
        /вне области/,
      );
    });

    test('отсутствие владельца формы и XML узла — понятные ошибки', () => {
      const root = createTempConfig();
      const orphanForm = makeNode(root, {
        canonicalPath: 'Справочники.X.Форма.Ф',
        nodeKind: 'Form',
        label: 'Ф',
        xmlPath: path.join(root, 'Catalogs', 'X.xml'),
      });
      assert.throws(() => sourceFiles.list(orphanForm), /объект-владелец/);

      const noXml = makeNode(root, {
        canonicalPath: 'Справочники.БезXml',
        nodeKind: 'Catalog',
        label: 'БезXml',
      });
      assert.throws(() => sourceFiles.list(noXml), /не имеет XML-файла/);

      const childNoOwner = makeNode(root, {
        canonicalPath: 'Справочники.X.Реквизит',
        nodeKind: 'Attribute',
        label: 'Реквизит',
      });
      assert.throws(() => sourceFiles.list(childNoOwner), /не определён XML объекта-владельца/);

      const childWithXmlOnly = makeNode(root, {
        canonicalPath: 'Справочники.X.Реквизит2',
        nodeKind: 'Attribute',
        label: 'Реквизит2',
        xmlPath: writeRel(root, 'Catalogs/X.xml', '<MetaDataObject/>'),
      });
      const read = sourceFiles.read(childWithXmlOnly, { fileKind: 'metadataXml' });
      assert.strictEqual(read.relativePath, 'Catalogs/X.xml');
    });

    test('несуществующий корень конфигурации — ошибка', () => {
      const root = createTempConfig();
      const node = makeNode(root, {
        canonicalPath: 'Конфигурация',
        nodeKind: 'configuration',
        label: 'Тест',
        xmlPath: path.join(root, 'Configuration.xml'),
        configXmlPath: path.join(root, 'Нет', 'Configuration.xml'),
      });
      assert.throws(() => sourceFiles.list(node), /Не найден корень конфигурации/);
    });

    test('junction наружу, на другой объект, homeDir-ссылка и Ext-ссылка отвергаются', function () {
      const container = rememberTemp('onecdev-meta-src-junction-');
      const root = path.join(container, 'cf');
      fs.mkdirSync(root, { recursive: true });
      writeRel(root, 'Configuration.xml', '<Configuration/>');
      writeRel(root, 'Catalogs/X.xml', '<MetaDataObject/>');
      writeRel(root, 'Catalogs/Y.xml', '<MetaDataObject/>');
      writeRel(root, 'Catalogs/X/Ext/ok.txt', 'ok');
      writeRel(root, 'Catalogs/Y/Secret.xml', '<Secret/>');
      const outside = path.join(container, 'outside');
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(path.join(outside, 'outside.xml'), '<OutsideSecret/>');

      if (!createJunction(outside, path.join(root, 'Catalogs', 'X', 'Ext', 'OutLink'))) {
        this.skip();
        return;
      }
      if (!createJunction(path.join(root, 'Catalogs', 'Y'), path.join(root, 'Catalogs', 'X', 'Ext', 'OtherLink'))) {
        this.skip();
        return;
      }
      const xNode = makeNode(root, {
        canonicalPath: 'Справочники.X',
        nodeKind: 'Catalog',
        label: 'X',
        xmlPath: path.join(root, 'Catalogs', 'X.xml'),
      });
      const list = sourceFiles.list(xNode);
      assert.ok(list.files.every((file) => !file.relativePath.includes('Link')));
      assert.throws(
        () => sourceFiles.read(xNode, { relativePath: 'Catalogs/X/Ext/OutLink/outside.xml' }),
        /пределы|небезопасн/,
      );
      assert.throws(
        () => sourceFiles.read(xNode, { relativePath: 'Catalogs/X/Ext/OtherLink/Secret.xml' }),
        /пределы|небезопасн/,
      );
      assert.throws(
        () => sourceFiles.read(xNode, { relativePath: 'Catalogs/X/Ext/OutLink' }),
        /обычным файлом/,
      );

      const homeLink = path.join(root, 'Catalogs', 'HomeLink');
      if (!createJunction(path.join(root, 'Catalogs', 'Y'), homeLink)) {
        this.skip();
        return;
      }
      const homeNode = makeNode(root, {
        canonicalPath: 'Справочники.HomeLink',
        nodeKind: 'Catalog',
        label: 'HomeLink',
        xmlPath: writeRel(root, 'Catalogs/HomeLink.xml', '<MetaDataObject/>'),
      });
      const homeList = sourceFiles.list(homeNode);
      assert.deepStrictEqual(homeList.files.map((file) => file.relativePath), ['Catalogs/HomeLink.xml']);
      assert.throws(
        () => sourceFiles.read(homeNode, { relativePath: 'Catalogs/HomeLink/Secret.xml' }),
        /пределы|небезопасн/,
      );

      const extLink = path.join(root, 'Ext');
      if (!createJunction(path.join(root, 'Catalogs', 'Y'), extLink)) {
        this.skip();
        return;
      }
      const rootNode = makeNode(root, {
        canonicalPath: 'Конфигурация',
        nodeKind: 'configuration',
        label: 'Тест',
        xmlPath: path.join(root, 'Configuration.xml'),
      });
      const rootList = sourceFiles.list(rootNode);
      assert.ok(rootList.files.every((file) => !file.relativePath.startsWith('Ext/')));
      assert.throws(
        () => sourceFiles.read(rootNode, { relativePath: 'Ext/Secret.xml' }),
        /пределы|небезопасн/,
      );
    });
  });
});
