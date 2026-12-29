/**
 * Тесты пакетного MCP-инструмента `onecdev_set_properties`.
 *
 * Проверяют поведение метода `McpPropertyService.setProperties`:
 *  - happy-path: несколько валидных свойств одного узла применяются
 *    последовательно, накопленный `changedFiles` непустой;
 *  - частичный сбой: невалидное enum-значение попадает в `failed`,
 *    остальные свойства всё равно записываются;
 *  - полный сбой: при всех невалидных значениях `changedFiles` пуст
 *    и XML не меняется;
 *  - дедупликация `changedFiles`: повторная запись в один и тот же файл
 *    не порождает дубликаты в итоговом массиве.
 *
 * Тесты не поднимают `V8McpServer` целиком — батч-логика живёт в
 * `McpPropertyService`, а tool в `V8McpServer` — её тонкий адаптер.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { execFileSync } from 'child_process';
import { resolveV8ExecutablePath } from '../../infra/process/OnecPlatform';
import { ConfigurationScaffoldService, ConfigurationXmlEditor, ENUM_OPTIONS, extractSimpleTag, FormToolsService, MxlTemplateService, validateXml } from '../../infra/xml';
import { validateMetadataPropertyValues } from '../../infra/xml/properties/PropertyValueValidation';
import { MetadataXmlCreator } from '../../infra/xml/MetadataXmlCreator';
import { MetadataNode } from '../../ui/tree/TreeNode';
import { McpPropertyService } from '../../ui/mcp/McpPropertyService';

suite('McpPropertyService.setProperties', () => {
  test('happy-path: применяет несколько свойств одного справочника за один вызов', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-mcp-set-props-happy-'));
    try {
      const xmlPath = setupCatalog(root, 'Контрагенты');
      const node = createCatalogNode(xmlPath, 'Контрагенты');
      const service = new McpPropertyService(new ConfigurationXmlEditor());

      const result = service.setProperties(node, {
        Synonym: 'Контрагенты — все',
        Comment: 'Пакетная правка',
        CheckUnique: false,
      });

      assert.strictEqual(result.applied.length, 3, 'все три свойства должны примениться');
      assert.strictEqual(result.failed.length, 0, 'неудач быть не должно');
      assert.ok(result.changedFiles.length > 0, 'changedFiles должен быть непустым');
      const applyKeys = result.applied.map((item) => item.propertyKey);
      assert.deepStrictEqual(applyKeys, ['Synonym', 'Comment', 'CheckUnique'], 'порядок применения совпадает с порядком properties');

      const saved = fs.readFileSync(xmlPath, 'utf-8');
      assert.ok(saved.includes('<v8:content>Контрагенты — все</v8:content>'), 'синоним записан');
      assert.ok(saved.includes('<Comment>Пакетная правка</Comment>'));
      assert.deepStrictEqual(validateMetadataPropertyValues(saved), []);
      assert.strictEqual(service.getPropertyContract(node, 'Comment').kind, 'string');
      assert.strictEqual(service.getPropertyContract(node, 'Comment').currentValue, 'Пакетная правка');
      assert.ok(saved.includes('<CheckUnique>false</CheckUnique>'), 'булево свойство записано');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('Comment остаётся строкой при значении true и позволяет исправить старый XML', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-mcp-comment-'));
    try {
      const xmlPath = setupCatalog(root, 'Товары');
      const node = createCatalogNode(xmlPath, 'Товары');
      const service = new McpPropertyService(new ConfigurationXmlEditor());
      const original = fs.readFileSync(xmlPath, 'utf-8');
      fs.writeFileSync(xmlPath, original.replace('<Comment/>', ''));
      assert.strictEqual(service.getPropertyContract(node, 'Comment').currentValue, '');
      const escaped = ' A &amp; B &lt;текст&gt; &amp;lt; ';
      const comment = ' A & B <текст> &lt; ';
      const old = original.replace('<Comment/>',
        `<Comment><v8:item><v8:lang>ru</v8:lang><v8:content>${escaped}</v8:content></v8:item></Comment>`);
      fs.writeFileSync(xmlPath, old);
      assert.strictEqual(service.getPropertyContract(node, 'Comment').currentValue, comment);
      assert.strictEqual(service.setProperty(node, 'Comment', comment).success, true);
      assert.ok(fs.readFileSync(xmlPath, 'utf-8').includes(`<Comment>${escaped}</Comment>`));
      assert.strictEqual(service.getPropertyContract(node, 'Comment').currentValue, comment);
      assert.strictEqual(service.setProperty(node, 'Comment', ' ').success, true);
      assert.strictEqual(service.getPropertyContract(node, 'Comment').currentValue, ' ');
      assert.ok(fs.readFileSync(xmlPath, 'utf-8').includes('<Comment> </Comment>'));
      assert.strictEqual(service.setProperty(node, 'Comment', 'true').success, true);
      assert.strictEqual(service.getPropertyContract(node, 'Comment').kind, 'string');
      assert.strictEqual(service.getPropertyContract(node, 'Comment').currentValue, 'true');
      assert.strictEqual(service.setProperty(node, 'Comment', 'Справочник.Товары').success, true);
      assert.match(fs.readFileSync(xmlPath, 'utf-8'), /<Comment>Справочник.Товары<\/Comment>/);
      assert.strictEqual(service.getPropertyContract(node, 'Comment').currentValue, 'Справочник.Товары');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('Comment с CDATA и пустым старым v8:content можно прочитать и перезаписать', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-mcp-comment-cdata-'));
    try {
      const xmlPath = setupCatalog(root, 'Товары');
      const original = fs.readFileSync(xmlPath, 'utf-8');
      const node = createCatalogNode(xmlPath, 'Товары');
      const service = new McpPropertyService(new ConfigurationXmlEditor());
      const cases = [
        ['<![CDATA[ A &lt; & B ]]>', ' A &lt; & B '],
        ['A<![CDATA[ B ]]>C&#10;&#x41; &amp;#39;', 'A B C\nA &#39;'],
        ['<![CDATA[x </Comment> <Comment> </Properties> </Catalog> <Name> y]]>', 'x </Comment> <Comment> </Properties> </Catalog> <Name> y'],
        ['<v8:item><v8:lang>ru</v8:lang><v8:content/></v8:item>', ''],
      ];
      for (const [inner, expected] of cases) {
        fs.writeFileSync(xmlPath, original.replace('<Comment/>', `<Comment>${inner}</Comment>`));
        const contract = service.getPropertyContract(node, 'Comment');
        assert.strictEqual(contract.kind, 'string');
        assert.strictEqual(contract.currentValue, expected);
        assert.strictEqual(contract.readonly, false);
        assert.strictEqual(service.setProperty(node, 'Comment', '').success, true);
        const saved = fs.readFileSync(xmlPath, 'utf-8');
        assert.strictEqual(saved, original);
        assert.strictEqual(validateXml(saved), true);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('Comment сохраняет строковое значение в Configuration.xml', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-mcp-config-comment-'));
    try {
      new ConfigurationScaffoldService().createConfiguration({ name: 'Тест', outputDir: root });
      const xmlPath = path.join(root, 'Configuration.xml');
      const node = new MetadataNode({ label: 'Тест', nodeKind: 'configuration', xmlPath }, vscode.TreeItemCollapsibleState.None);
      const service = new McpPropertyService(new ConfigurationXmlEditor());
      for (const comment of ['true', 'Справочник.Товары']) {
        assert.strictEqual(service.setProperty(node, 'Comment', comment).success, true);
        assert.strictEqual(service.getPropertyContract(node, 'Comment').kind, 'string');
        assert.strictEqual(service.getPropertyContract(node, 'Comment').currentValue, comment);
        assert.ok(fs.readFileSync(xmlPath, 'utf-8').includes(`<Comment>${comment}</Comment>`));
      }
      const language = new MetadataXmlCreator().addRootObject({ configRoot: root, kind: 'Language', name: 'Английский' });
      assert.strictEqual(language.success, true, language.errors.join('\n'));
      const other = service.setProperties(node, { Synonym: 'Новое имя', IncludeHelpInContents: true, DefaultLanguage: 'Language.Английский' });
      assert.deepStrictEqual(other.failed, []);
      const xml = fs.readFileSync(xmlPath, 'utf-8');
      assert.match(xml, /<v8:content>Новое имя<\/v8:content>/);
      assert.match(xml, /<IncludeHelpInContents>true<\/IncludeHelpInContents>/);
      assert.match(xml, /<DefaultLanguage>Language.Английский<\/DefaultLanguage>/);
      const cdataText = 'x </Comment> <Comment> </Properties> </Configuration> y';
      fs.writeFileSync(xmlPath, xml.replace('<Comment>Справочник.Товары</Comment>', `<Comment><![CDATA[${cdataText}]]></Comment>`));
      assert.strictEqual(service.getPropertyContract(node, 'Comment').currentValue, cdataText);
      assert.strictEqual(service.setProperty(node, 'Comment', 'Справочник.Товары').success, true);
      assert.strictEqual(fs.readFileSync(xmlPath, 'utf-8'), xml);
      const cdataBlock = '<Comment><![CDATA[</Comment><CompatibilityMode/>]]></Comment>';
      fs.writeFileSync(xmlPath, xml.replace('<Comment>Справочник.Товары</Comment>', cdataBlock).replace('<DefaultLanguage>Language.Английский</DefaultLanguage>', ''));
      const inserted = new ConfigurationXmlEditor().modifyConfigurationProperty(xmlPath, 'DefaultLanguage', 'Language.Английский', 'reference');
      assert.strictEqual(inserted.success, true);
      const afterInsert = fs.readFileSync(xmlPath, 'utf-8');
      assert.ok(afterInsert.includes(cdataBlock));
      assert.strictEqual(extractSimpleTag(afterInsert, 'DefaultLanguage'), 'Language.Английский');
      assert.strictEqual(validateXml(afterInsert), true);
      fs.writeFileSync(xmlPath, xml);
      fs.writeFileSync(xmlPath, fs.readFileSync(xmlPath, 'utf-8').replace('<Comment>Справочник.Товары</Comment>', '<Comment><Other/></Comment>'));
      assert.strictEqual(service.getPropertyContract(node, 'Comment').readonly, true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('платформа принимает Comment, позиционный MXL и режимы совместимости CF/CFE (#339–341)', function () {
    if (process.env.V8_ONEC_INTEGRATION !== '1') {
      this.skip();
      return;
    }
    this.timeout(5 * 60_000);
    const executable = resolveV8ExecutablePath('');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-mcp-xml-platform-'));
    try {
      const scaffold = new ConfigurationScaffoldService();
      const creator = new MetadataXmlCreator();
      const properties = new McpPropertyService(new ConfigurationXmlEditor());
      const mxl = new MxlTemplateService();
      const log = path.join(root, 'designer.log');
      const designer = (args: string[]) => {
        try {
          execFileSync(executable, [...args, '/DisableStartupDialogs', '/DisableStartupMessages', '/Out', log], {
            timeout: 60_000, stdio: 'pipe',
          });
        } catch (error) {
          throw new Error(`${String(error)}\n${fs.existsSync(log) ? fs.readFileSync(log, 'utf-8') : ''}`, { cause: error });
        }
      };
      const assertLoadedMode = (file: string, tag: 'CompatibilityMode' | 'ConfigurationExtensionCompatibilityMode', expected: string) => {
        const actual = extractSimpleTag(fs.readFileSync(file, 'utf-8'), tag);
        if (expected === 'DontUse') {
          // При загрузке DontUse платформа может назначить конкретную версию режима совместимости.
          assert.ok(ENUM_OPTIONS[tag].some((option) => option.value === actual), `${tag}: ${String(actual)}`);
        } else {
          assert.strictEqual(actual, expected);
        }
      };
      for (const [index, [compatibilityMode, expectedMode]] of ([['8.3.27', 'Version8_3_27'], ['Version8_3_27', 'Version8_3_27'], ['DontUse', 'DontUse']] as const).entries()) {
        const cfRoot = path.join(root, `cf-${String(index)}`);
        const cfeRoot = path.join(root, `cfe-${String(index)}`);
        const base = path.join(root, `db-${String(index)}`);
        const dump = path.join(root, `dump-${String(index)}`);
        fs.mkdirSync(base);
        fs.mkdirSync(dump);
        scaffold.createConfiguration({ name: 'Тест', outputDir: cfRoot, compatibilityMode });
        const catalog = creator.addRootObject({ configRoot: cfRoot, kind: 'Catalog', name: 'Товары' });
        assert.strictEqual(catalog.success, true, catalog.errors.join('\n'));
        const catalogPath = path.join(cfRoot, 'Catalogs', 'Товары.xml');
        const node = createCatalogNode(catalogPath, 'Товары');
        const result = properties.setProperties(node, {
          Synonym: 'Товары', Comment: 'Создан через MCP', ObjectPresentation: 'Товар',
          ExtendedObjectPresentation: 'Карточка товара', ListPresentation: 'Товары',
          ExtendedListPresentation: 'Список товаров', Explanation: 'Пояснение',
        });
        assert.deepStrictEqual(result.failed, []);
        const attribute = creator.addChildElement({ ownerObjectXmlPath: catalogPath, childTag: 'Attribute', name: 'Артикул' });
        assert.strictEqual(attribute.success, true, attribute.errors.join('\n'));
        const attributeNode = new MetadataNode({
          label: 'Артикул', nodeKind: 'Attribute', xmlPath: catalogPath,
          metaContext: { rootMetaKind: 'Catalog', ownerObjectXmlPath: catalogPath },
        }, vscode.TreeItemCollapsibleState.None);
        assert.deepStrictEqual(properties.setProperties(attributeNode, { ToolTip: 'Код товара', Comment: 'Реквизит' }).failed, []);
        const template = creator.addChildElement({ ownerObjectXmlPath: catalogPath, childTag: 'Template', name: 'Печать', templateType: 'SpreadsheetDocument' });
        assert.strictEqual(template.success, true, template.errors.join('\n'));
        new FormToolsService().addForm({ objectPath: catalogPath, formName: 'ФормаЭлемента', comment: 'Создана через MCP' });
        const relativeTemplate = path.join('Catalogs', 'Товары', 'Templates', 'Печать', 'Ext', 'Template.xml');
        const templatePath = path.join(cfRoot, relativeTemplate);
        mxl.compile({ outputPath: templatePath, definition: { columns: 2, areas: [
          { name: 'Шапка', rows: [{ cells: ['Товар', 'Артикул'] }] },
          { name: 'Строка', rows: [{ cells: ['{Товар}', '{Артикул}'] }] },
          { name: 'Параметры', rows: [{ cells: [{ param: 'Товар' }, { param: 'Артикул' }] }] },
        ] } });
        assert.strictEqual(mxl.validate({ templatePath }).errors, 0);
        scaffold.createExtension({ name: 'Расширение', outputDir: cfeRoot, configPath: cfRoot, compatibilityMode, noRole: true });
        designer(['CREATEINFOBASE', `File="${base}";`]);
        designer(['DESIGNER', '/F', base, '/LoadConfigFromFiles', cfRoot]);
        designer(['DESIGNER', '/F', base, '/DumpConfigToFiles', dump]);
        assert.match(fs.readFileSync(path.join(dump, 'Catalogs', 'Товары.xml'), 'utf-8'), /<Comment>Создан через MCP<\/Comment>/);
        assert.match(fs.readFileSync(path.join(dump, 'Catalogs', 'Товары', 'Forms', 'ФормаЭлемента.xml'), 'utf-8'), /<Comment>Создана через MCP<\/Comment>/);
        assertLoadedMode(path.join(dump, 'Configuration.xml'), 'CompatibilityMode', expectedMode);
        assert.strictEqual(mxl.validate({ templatePath: path.join(dump, relativeTemplate) }).errors, 0);
        const configNode = new MetadataNode({ label: 'Тест', nodeKind: 'configuration', xmlPath: path.join(dump, 'Configuration.xml') }, vscode.TreeItemCollapsibleState.None);
        const localized = properties.setProperties(configNode, {
          Caption: 'Заголовок', ShortCaption: 'Кратко', BriefInformation: 'Информация', DetailedInformation: 'Подробности',
          Copyright: 'Автор', VendorInformationAddress: 'https://example.com/vendor', ConfigurationInformationAddress: 'https://example.com/config',
        });
        assert.deepStrictEqual(localized.failed, []);
        designer(['DESIGNER', '/F', base, '/LoadConfigFromFiles', dump]);
        designer(['DESIGNER', '/F', base, '/LoadConfigFromFiles', cfeRoot, '-Extension', 'Расширение']);
        const extensionDump = path.join(root, `extension-dump-${String(index)}`);
        fs.mkdirSync(extensionDump);
        designer(['DESIGNER', '/F', base, '/DumpConfigToFiles', extensionDump, '-Extension', 'Расширение']);
        assertLoadedMode(path.join(extensionDump, 'Configuration.xml'), 'ConfigurationExtensionCompatibilityMode', expectedMode);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('частичный сбой: валидные свойства применяются, невалидное попадает в failed', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-mcp-set-props-partial-'));
    try {
      const xmlPath = setupCatalog(root, 'Партнёры');
      const node = createCatalogNode(xmlPath, 'Партнёры');
      const service = new McpPropertyService(new ConfigurationXmlEditor());

      const result = service.setProperties(node, {
        Synonym: 'Партнёры (батч)',
        EditType: 'НетТакогоВарианта',
        Comment: 'Частичный сбой',
      });

      assert.strictEqual(result.applied.length, 2, 'должны примениться два валидных свойства');
      assert.strictEqual(result.failed.length, 1, 'одно свойство должно упасть');
      assert.strictEqual(result.failed[0].propertyKey, 'EditType');
      assert.ok(result.failed[0].message.includes('Недопустимое значение'), 'сообщение об ошибке содержит причину');
      assert.ok(result.changedFiles.length > 0, 'успешные правки должны попасть в changedFiles');

      const saved = fs.readFileSync(xmlPath, 'utf-8');
      assert.ok(saved.includes('<v8:content>Партнёры (батч)</v8:content>'));
      assert.ok(saved.includes('<Comment>Частичный сбой</Comment>'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('все значения невалидны: applied пуст, changedFiles пуст, XML не меняется', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-mcp-set-props-all-bad-'));
    try {
      const xmlPath = setupCatalog(root, 'Клиенты');
      const before = fs.readFileSync(xmlPath, 'utf-8');
      const node = createCatalogNode(xmlPath, 'Клиенты');
      const service = new McpPropertyService(new ConfigurationXmlEditor());

      const result = service.setProperties(node, {
        EditType: 'НеВалидно',
        CheckUnique: 'не_булево',
        UnknownProperty: 'whatever',
      });

      assert.strictEqual(result.applied.length, 0);
      assert.strictEqual(result.failed.length, 3);
      assert.strictEqual(result.changedFiles.length, 0);
      assert.strictEqual(fs.readFileSync(xmlPath, 'utf-8'), before, 'XML должен остаться нетронутым');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('changedFiles накапливаются без дубликатов при правках одного файла', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-mcp-set-props-dedup-'));
    try {
      const xmlPath = setupCatalog(root, 'Города');
      const node = createCatalogNode(xmlPath, 'Города');
      const service = new McpPropertyService(new ConfigurationXmlEditor());

      const result = service.setProperties(node, {
        Synonym: 'Города (1)',
        Comment: 'Первая правка',
        CheckUnique: false,
        Autonumbering: false,
      });

      assert.strictEqual(result.failed.length, 0);
      assert.ok(result.applied.length >= 2, 'минимум два свойства должны примениться');
      const fileCount = new Set(result.changedFiles).size;
      assert.strictEqual(
        result.changedFiles.length,
        fileCount,
        'changedFiles не должен содержать дубликатов'
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

function setupCatalog(root: string, name: string): string {
  fs.writeFileSync(path.join(root, 'Configuration.xml'), buildConfigXml(), 'utf-8');
  const creator = new MetadataXmlCreator();
  const created = creator.addRootObject({ configRoot: root, kind: 'Catalog', name });
  assert.strictEqual(created.success, true, 'справочник должен создаться');
  return path.join(root, 'Catalogs', `${name}.xml`);
}

function createCatalogNode(xmlPath: string, label: string): MetadataNode {
  return new MetadataNode({
    label,
    nodeKind: 'Catalog',
    xmlPath,
  }, vscode.TreeItemCollapsibleState.None);
}

function buildConfigXml(): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<MetaDataObject>',
    '  <Configuration>',
    '    <Properties>',
    '      <Name>Тест</Name>',
    '      <Synonym/>',
    '      <Comment/>',
    '    </Properties>',
    '    <ChildObjects/>',
    '  </Configuration>',
    '</MetaDataObject>',
  ].join('\n');
}
