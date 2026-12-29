import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  ConfigurationScaffoldService,
  ConfigurationValidationService,
  ConfigurationXmlEditor,
  FormToolsService,
  MetadataXmlCreator,
  SubsystemToolsService,
  SubsystemXmlService,
  validateMetadataPropertyValues,
} from '../../infra/xml';
import { McpPropertyService } from '../../ui/mcp/McpPropertyService';
import { MetadataNode } from '../../ui/tree/TreeNode';

const COMMENT_IS_LOCALIZED_RE = /<(?:xr:)?Comment>\s*<v8:item/;

suite('Comment метаданных — xs:string (#339)', () => {
  let root: string;
  let configRoot: string;

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-comment-string-'));
    configRoot = path.join(root, 'cf');
    new ConfigurationScaffoldService().createConfiguration({ name: 'Тест', outputDir: configRoot });
  });

  teardown(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('MCP set_properties/get_properties объекта: Comment — строка, Synonym остаётся локализованным, XML валиден', () => {
    const creator = new MetadataXmlCreator();
    assert.strictEqual(creator.addRootObject({ configRoot, kind: 'Catalog', name: 'Номенклатура' }).success, true);
    const catalogPath = path.join(configRoot, 'Catalogs', 'Номенклатура.xml');
    const node = rootNode(catalogPath, 'Catalog', 'Номенклатура');
    const service = new McpPropertyService(new ConfigurationXmlEditor());

    const before = service.getPropertyContract(node, 'Comment');
    assert.strictEqual(before.kind, 'string');
    assert.strictEqual(before.supportedBySetProperty, true);
    assert.strictEqual(before.currentValue, '');

    const result = service.setProperties(node, {
      Synonym: 'Номенклатура MCP',
      Comment: 'Создан через MCP & <тест>',
    });
    assert.deepStrictEqual(result.failed, []);
    assert.deepStrictEqual(result.applied.map((item) => item.propertyKey).sort(), ['Comment', 'Synonym']);
    assert.deepStrictEqual(result.changedFiles, [catalogPath]);

    const xml = fs.readFileSync(catalogPath, 'utf-8');
    assert.ok(xml.includes('<Comment>Создан через MCP &amp; &lt;тест&gt;</Comment>'));
    assert.ok(!COMMENT_IS_LOCALIZED_RE.test(xml), 'Comment не должен сериализоваться через v8:item');
    assert.ok(xml.includes('<v8:content>Номенклатура MCP</v8:content>'), 'Synonym остаётся локализованным');

    const after = service.getPropertyContract(node, 'Comment');
    assert.strictEqual(after.kind, 'string');
    assert.strictEqual(after.currentValue, 'Создан через MCP & <тест>');

    assert.deepStrictEqual(validateMetadataPropertyValues(xml), []);
    const validation = new ConfigurationValidationService().validate({ configPath: configRoot });
    assert.strictEqual(validation.errors, 0, validation.lines.join('\n'));

    assert.strictEqual(service.setProperty(node, 'Comment', '').success, true);
    const cleared = fs.readFileSync(catalogPath, 'utf-8');
    assert.ok(cleared.includes('<Comment/>'));
    assert.ok(!COMMENT_IS_LOCALIZED_RE.test(cleared));
  });

  test('MCP set_properties Configuration.xml: Comment пишется скалярной строкой', () => {
    const configPath = path.join(configRoot, 'Configuration.xml');
    const node = new MetadataNode({
      label: 'Конфигурация',
      nodeKind: 'configuration',
      xmlPath: configPath,
    }, vscode.TreeItemCollapsibleState.None);
    const service = new McpPropertyService(new ConfigurationXmlEditor());

    assert.strictEqual(service.getPropertyContract(node, 'Comment').kind, 'string');
    const result = service.setProperty(node, 'Comment', 'Комментарий конфигурации & <x>');
    assert.strictEqual(result.success, true, result.message);
    assert.strictEqual(result.changed, true);

    const xml = fs.readFileSync(configPath, 'utf-8');
    assert.ok(xml.includes('<Comment>Комментарий конфигурации &amp; &lt;x&gt;</Comment>'));
    assert.ok(!COMMENT_IS_LOCALIZED_RE.test(xml));

    assert.strictEqual(service.setProperty(node, 'Synonym', 'Тест MCP').success, true);
    const withSynonym = fs.readFileSync(configPath, 'utf-8');
    assert.ok(withSynonym.includes('<v8:content>Тест MCP</v8:content>'));

    assert.deepStrictEqual(validateMetadataPropertyValues(xml), []);
    const validation = new ConfigurationValidationService().validate({ configPath: configRoot });
    assert.strictEqual(validation.errors, 0, validation.lines.join('\n'));
  });

  test('MCP set_property Comment у стандартного реквизита и команды — простая строка', () => {
    const creator = new MetadataXmlCreator();
    assert.strictEqual(creator.addRootObject({ configRoot, kind: 'Catalog', name: 'Товары' }).success, true);
    const catalogPath = path.join(configRoot, 'Catalogs', 'Товары.xml');
    assert.strictEqual(creator.addChildElement({
      ownerObjectXmlPath: catalogPath,
      childTag: 'Command',
      name: 'Команда',
    }).success, true);
    const service = new McpPropertyService(new ConfigurationXmlEditor());

    const standardAttribute = new MetadataNode({
      label: 'Description',
      nodeKind: 'StandardAttribute',
      xmlPath: catalogPath,
      metaContext: {
        rootMetaKind: 'Catalog',
        ownerObjectXmlPath: catalogPath,
        standardAttributeName: 'Description',
      },
    }, vscode.TreeItemCollapsibleState.None);
    assert.strictEqual(service.getPropertyContract(standardAttribute, 'Comment').kind, 'string');
    const standardResult = service.setProperty(standardAttribute, 'Comment', 'Комментарий реквизита');
    assert.strictEqual(standardResult.success, true, standardResult.message);
    const standardXml = fs.readFileSync(catalogPath, 'utf-8');
    const standardElement = /<xr:StandardAttribute name="Description">[\s\S]*?<\/xr:StandardAttribute>/.exec(standardXml);
    assert.ok(standardElement, 'в XML объекта должен быть стандартный реквизит Description');
    assert.ok(standardElement[0].includes('<xr:Comment>Комментарий реквизита</xr:Comment>'));
    assert.ok(!COMMENT_IS_LOCALIZED_RE.test(standardElement[0]));

    const command = new MetadataNode({
      label: 'Команда',
      nodeKind: 'Command',
      xmlPath: catalogPath,
      metaContext: { rootMetaKind: 'Catalog', ownerObjectXmlPath: catalogPath },
    }, vscode.TreeItemCollapsibleState.None);
    assert.strictEqual(service.getPropertyContract(command, 'Comment').kind, 'string');
    const commandResult = service.setProperty(command, 'Comment', 'Комментарий команды & <x>');
    assert.strictEqual(commandResult.success, true, commandResult.message);
    const commandXml = fs.readFileSync(catalogPath, 'utf-8');
    assert.ok(commandXml.includes('<Comment>Комментарий команды &amp; &lt;x&gt;</Comment>'));
    assert.ok(!COMMENT_IS_LOCALIZED_RE.test(commandXml));
  });

  test('MCP get/set Comment подписки на событие — простая строка', () => {
    const creator = new MetadataXmlCreator();
    const created = creator.addRootObject({ configRoot, kind: 'EventSubscription', name: 'Подписка' });
    assert.strictEqual(created.success, true, created.errors.join('\n'));
    const xmlPath = path.join(configRoot, 'EventSubscriptions', 'Подписка.xml');
    const node = new MetadataNode({
      label: 'Подписка',
      nodeKind: 'EventSubscription',
      xmlPath,
    }, vscode.TreeItemCollapsibleState.None);
    const service = new McpPropertyService(new ConfigurationXmlEditor());

    const before = service.getPropertyContract(node, 'Comment');
    assert.strictEqual(before.kind, 'string');
    assert.strictEqual(before.currentValue, '');

    const result = service.setProperty(node, 'Comment', 'Комментарий подписки & <x>');
    assert.strictEqual(result.success, true, result.message);
    const xml = fs.readFileSync(xmlPath, 'utf-8');
    assert.ok(xml.includes('<Comment>Комментарий подписки &amp; &lt;x&gt;</Comment>'));
    assert.ok(!COMMENT_IS_LOCALIZED_RE.test(xml));

    const after = service.getPropertyContract(node, 'Comment');
    assert.strictEqual(after.kind, 'string');
    assert.strictEqual(after.currentValue, 'Комментарий подписки & <x>');
    assert.deepStrictEqual(validateMetadataPropertyValues(xml), []);
  });

  test('MCP set_property Comment подсистемы — простая строка', () => {
    const created = new SubsystemToolsService().compile({
      outputDir: configRoot,
      definition: { name: 'Продажи', synonym: 'Продажи', includeInCommandInterface: true },
    });
    const node = new MetadataNode({
      label: 'Продажи',
      nodeKind: 'Subsystem',
      xmlPath: created.subsystemPath,
    }, vscode.TreeItemCollapsibleState.None);
    const service = new McpPropertyService(new ConfigurationXmlEditor(), new SubsystemXmlService());

    assert.strictEqual(service.getPropertyContract(node, 'Comment').kind, 'string');
    const result = service.setProperty(node, 'Comment', 'Комментарий подсистемы & <x>');
    assert.strictEqual(result.success, true, result.message);

    const xml = fs.readFileSync(created.subsystemPath, 'utf-8');
    assert.ok(xml.includes('<Comment>Комментарий подсистемы &amp; &lt;x&gt;</Comment>'));
    assert.ok(!COMMENT_IS_LOCALIZED_RE.test(xml));
    const cdata = 'x </Comment> <Comment> </Properties> </Subsystem> y';
    fs.writeFileSync(created.subsystemPath, xml.replace('<Comment>Комментарий подсистемы &amp; &lt;x&gt;</Comment>', `<Comment><![CDATA[${cdata}]]></Comment>`));
    assert.strictEqual(service.getPropertyContract(node, 'Comment').currentValue, cdata);
    assert.strictEqual(service.setProperty(node, 'Comment', 'Комментарий подсистемы & <x>').success, true);
    assert.strictEqual(fs.readFileSync(created.subsystemPath, 'utf-8'), xml);
    fs.writeFileSync(created.subsystemPath, xml.replace('<Comment>Комментарий подсистемы &amp; &lt;x&gt;</Comment>', ''));
    assert.strictEqual(new SubsystemXmlService().updateProperty(created.subsystemPath, 'Comment', 'Текст'), true);
    assert.ok(fs.readFileSync(created.subsystemPath, 'utf-8').includes('<Comment>Текст</Comment>'));
    const broken = '<MetaDataObject><Subsystem/></MetaDataObject>';
    fs.writeFileSync(created.subsystemPath, broken);
    assert.strictEqual(new SubsystemXmlService().updateProperty(created.subsystemPath, 'Comment', 'Текст'), false);
    assert.strictEqual(fs.readFileSync(created.subsystemPath, 'utf-8'), broken);

  });

  test('FormToolsService.addForm с комментарием пишет Comment простой строкой', () => {
    const creator = new MetadataXmlCreator();
    assert.strictEqual(creator.addRootObject({ configRoot, kind: 'Catalog', name: 'Товары' }).success, true);
    const catalogPath = path.join(configRoot, 'Catalogs', 'Товары.xml');
    new FormToolsService().addForm({
      objectPath: catalogPath,
      formName: 'ФормаЭлемента',
      purpose: 'Object',
      synonym: 'Форма элемента',
      comment: 'Основная форма & <товара>',
    });

    const descriptorPath = path.join(configRoot, 'Catalogs', 'Товары', 'Forms', 'ФормаЭлемента.xml');
    const descriptor = fs.readFileSync(descriptorPath, 'utf-8');
    assert.ok(descriptor.includes('<Comment>Основная форма &amp; &lt;товара&gt;</Comment>'));
    assert.ok(!COMMENT_IS_LOCALIZED_RE.test(descriptor));
    assert.ok(descriptor.includes('<v8:content>Форма элемента</v8:content>'));
    assert.deepStrictEqual(validateMetadataPropertyValues(descriptor), []);
  });
});

function rootNode(xmlPath: string, kind: 'Catalog', label: string): MetadataNode {
  return new MetadataNode({ label, nodeKind: kind, xmlPath }, vscode.TreeItemCollapsibleState.None);
}
