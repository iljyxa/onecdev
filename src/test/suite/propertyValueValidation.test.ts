import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import * as vscode from 'vscode';
import {
  ConfigurationScaffoldService,
  ConfigurationValidationService,
  MetadataValidationService,
  MetadataXmlCreator,
  validateMetadataPropertyValues,
} from '../../infra/xml';
import type { ConfigurationValidationResult } from '../../infra/xml';
import { McpMetadataPathService } from '../../ui/mcp/McpMetadataPathService';
import { registerConfigInfoTools } from '../../ui/mcp/registration/McpConfigInfoTools';
import { McpMutationGate } from '../../ui/mcp/registration/McpMutationGate';
import type { McpCommandServices, McpRegistrationDeps } from '../../ui/mcp/registration/McpRegistrationDeps';
import { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';

suite('Проверка значений свойств метаданных (XDTO)', () => {
  test('ловит локализованный Comment в объекте метаданных', () => {
    const xml = buildCatalogXml(
      'Номенклатура',
      '<Comment><v8:item><v8:lang>ru</v8:lang><v8:content>Создан через MCP</v8:content></v8:item></Comment>'
    );
    const issues = validateMetadataPropertyValues(xml);
    assert.strictEqual(issues.length, 1);
    assert.strictEqual(issues[0].code, 'localized-string-not-allowed');
    assert.match(issues[0].message, /Comment/);
    assert.match(issues[0].message, /v8:item/);
  });

  test('не считает локализованным пустой Comment и простой текст Comment', () => {
    for (const comment of ['<Comment/>', '<Comment>Простой текст</Comment>', '<Comment><![CDATA[</Properties> <v8:item> </Comment>]]></Comment>']) {
      const issues = validateMetadataPropertyValues(buildCatalogXml('Номенклатура', comment));
      assert.deepStrictEqual(issues, [], comment);
    }
  });

  test('разрешает локализованный Synonym и находит запрещённый v8:item в Name', () => {
    const xml = `<MetaDataObject><Catalog><Properties>
      <Synonym><v8:item><v8:lang>ru</v8:lang><v8:content>Синоним</v8:content></v8:item></Synonym>
      <Name><v8:item><v8:lang>ru</v8:lang><v8:content>Имя</v8:content></v8:item></Name>
    </Properties></Catalog></MetaDataObject>`;
    const issues = validateMetadataPropertyValues(xml);
    assert.strictEqual(issues.length, 1);
    assert.match(issues[0].message, /Name/);
  });

  test('проверяет boolean-значения свойств', () => {
    const bad = buildCatalogXml('Номенклатура', [
      '<Comment>Текст</Comment>',
      '<CheckUnique>maybe</CheckUnique>',
      '<Autonumbering>ОченьДлинноеЗначениеКотороеПревышаетВосемьдесятСимволовДляПроверкиОбрезанияСообщенияОбОшибке</Autonumbering>',
    ].join(''));
    const issues = validateMetadataPropertyValues(bad);
    assert.ok(issues.some((issue) => issue.message.includes('CheckUnique') && issue.message.includes('boolean')));
    assert.ok(issues.some((issue) => issue.message.includes('Autonumbering') && issue.message.includes('…')));

    const good = buildCatalogXml('Номенклатура', [
      '<Comment>Текст</Comment>',
      '<CheckUnique>false</CheckUnique>',
      '<Autonumbering>true</Autonumbering>',
      '<CheckUnique/>',
      '<Use>ForItem</Use>',
      '<TaskNumberAutoPrefix>DontUse</TaskNumberAutoPrefix>',
      '<FakeBoolean/>',
    ].join(''));
    assert.deepStrictEqual(validateMetadataPropertyValues(good), []);
  });

  test('отвергает простую строку в составном свойстве и пропускает вложенный XML', () => {
    const bad = `<MetaDataObject><Catalog><Properties>
      <Comment>Текст</Comment>
      <FillValue>простая строка</FillValue>
      <MinValue xsi:nil="true"/>
    </Properties></Catalog></MetaDataObject>`;
    const issues = validateMetadataPropertyValues(bad);
    assert.strictEqual(issues.length, 1);
    assert.match(issues[0].message, /FillValue/);

    const good = `<MetaDataObject><Catalog><Properties>
      <Comment>Текст</Comment>
      <FillValue><v8:item><v8:lang>ru</v8:lang><v8:content>Значение</v8:content></v8:item></FillValue>
      <MinValue xsi:nil="true"/>
      <FillValue xsi:type="xs:string">Значение</FillValue>
      <MaxValue xsi:type="xs:decimal">0</MaxValue>
      <MinValue xsi:nil="true"> </MinValue>
    </Properties></Catalog></MetaDataObject>`;
    assert.deepStrictEqual(validateMetadataPropertyValues(good), []);
  });

  test('обрабатывает несколько блоков Properties, namespace-префикс и незакрытый блок', () => {
    const xml = `<MetaDataObject><Catalog><Properties>
      <xr:Comment>Текст</xr:Comment>
    </Properties>
    <ChildObjects><Attribute><Properties>
      <Comment><v8:item><v8:lang>ru</v8:lang><v8:content>Плохой</v8:content></v8:item></Comment>
    </Properties></Attribute></ChildObjects>
    <Properties/>
    <Properties><Comment>Без закрытия`;
    const issues = validateMetadataPropertyValues(xml);
    assert.strictEqual(issues.length, 1);
    assert.match(issues[0].message, /Comment/);
  });

  test('validate_metadata сообщает ошибку invalid-property-value с путём', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-property-value-'));
    try {
      fs.mkdirSync(path.join(root, 'Catalogs'), { recursive: true });
      const xmlPath = path.join(root, 'Catalogs', 'Номенклатура.xml');
      fs.writeFileSync(xmlPath, buildCatalogXml('Номенклатура', '<Comment><v8:item><v8:lang>ru</v8:lang><v8:content>Плохой</v8:content></v8:item></Comment>'), 'utf-8');

      const result = new MetadataValidationService().validate({ objectPath: xmlPath });
      assert.strictEqual(result.ok, false);
      const issue = result.objects[0].issues.find((item) => item.code === 'localized-string-not-allowed');
      assert.ok(issue);
      assert.strictEqual(issue.path, xmlPath);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('validate_configuration ловит локализованный Comment в XML объекта', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-config-validation-'));
    try {
      const configRoot = path.join(root, 'cf');
      new ConfigurationScaffoldService().createConfiguration({ name: 'Тест', outputDir: configRoot });
      const creator = new MetadataXmlCreator();
      const created = creator.addRootObject({ configRoot, kind: 'Catalog', name: 'Номенклатура' });
      assert.strictEqual(created.success, true, created.errors.join('\n'));
      const catalogPath = path.join(configRoot, 'Catalogs', 'Номенклатура.xml');
      const original = fs.readFileSync(catalogPath, 'utf-8');
      fs.writeFileSync(
        catalogPath,
        original.replace('<Comment/>', '<Comment><v8:item><v8:lang>ru</v8:lang><v8:content>Создан через MCP</v8:content></v8:item></Comment>'),
        'utf-8'
      );

      const result = new ConfigurationValidationService().validate({ configPath: configRoot });
      assert.ok(result.errors > 0);
      assert.ok(result.issues.some((issue) => issue.severity === 'error' && issue.message.includes('Catalog.Номенклатура') && issue.message.includes('Comment')));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('validate_configuration ловит локализованный Comment в Configuration.xml', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-config-root-validation-'));
    try {
      const configRoot = path.join(root, 'cf');
      new ConfigurationScaffoldService().createConfiguration({ name: 'Тест', outputDir: configRoot });
      const configXmlPath = path.join(configRoot, 'Configuration.xml');
      const original = fs.readFileSync(configXmlPath, 'utf-8');
      fs.writeFileSync(
        configXmlPath,
        original.replace('<Comment/>', '<Comment><v8:item><v8:lang>ru</v8:lang><v8:content>Плохой</v8:content></v8:item></Comment>'),
        'utf-8'
      );

      const result = new ConfigurationValidationService().validate({ configPath: configRoot });
      assert.ok(result.errors > 0);
      assert.ok(result.issues.some((issue) => issue.severity === 'error' && issue.message.startsWith('Configuration.xml:') && issue.message.includes('Comment')));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('сгенерированные конфигурация и справочник проходят validate_configuration без ошибок', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-generated-valid-'));
    try {
      const configRoot = path.join(root, 'cf');
      new ConfigurationScaffoldService().createConfiguration({ name: 'Тест', outputDir: configRoot });
      const creator = new MetadataXmlCreator();
      assert.strictEqual(creator.addRootObject({ configRoot, kind: 'Catalog', name: 'Валюты' }).success, true);
      const result = new ConfigurationValidationService().validate({ configPath: configRoot });
      assert.strictEqual(result.errors, 0, result.lines.join('\n'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('MCP validate_configuration возвращает ошибку на локализованный Comment в объекте', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-mcp-config-validate-'));
    const configRoot = path.join(root, 'cf');
    let tree: MetadataTreeProvider | undefined;
    let server: McpServer | undefined;
    let client: Client | undefined;
    try {
      new ConfigurationScaffoldService().createConfiguration({ name: 'Тест', outputDir: configRoot });
      const creator = new MetadataXmlCreator();
      assert.strictEqual(creator.addRootObject({ configRoot, kind: 'Catalog', name: 'Номенклатура' }).success, true);
      const catalogPath = path.join(configRoot, 'Catalogs', 'Номенклатура.xml');
      fs.writeFileSync(
        catalogPath,
        fs.readFileSync(catalogPath, 'utf-8').replace('<Comment/>', '<Comment><v8:item><v8:lang>ru</v8:lang><v8:content>Плохой</v8:content></v8:item></Comment>'),
        'utf-8'
      );
      const repoRoot = path.resolve(__dirname, '../../..');
      tree = new MetadataTreeProvider([{ rootPath: configRoot, kind: 'cf' }], vscode.Uri.file(repoRoot), path.join(root, 'cache'));
      const services = {
        configurationValidationService: new ConfigurationValidationService(),
        metadataValidationService: new MetadataValidationService(),
      } as unknown as McpCommandServices;
      const paths = new McpMetadataPathService(tree);
      const gate = new McpMutationGate(services);
      server = new McpServer({ name: 'config-test', version: '1.0.0' });
      registerConfigInfoTools(server, { services, paths, gate } as McpRegistrationDeps);
      client = new Client({ name: 'config-test-client', version: '1.0.0' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      await client.connect(clientTransport);

      const toolResult = await client.callTool({ name: 'onecdev_validate_configuration', arguments: { path: 'Конфигурация' } });
      assert.ok(!toolResult.isError);
      const content = toolResult.content as { type: 'text'; text: string }[];
      const parsed = JSON.parse(content[0].text) as ConfigurationValidationResult;
      assert.ok(parsed.errors > 0);
      assert.ok(parsed.lines.join('\n').includes('Comment'));
    } finally {
      await client?.close();
      await server?.close();
      tree?.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

function buildCatalogXml(name: string, extraProperties: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<MetaDataObject>
  <Catalog uuid="11111111-1111-1111-1111-111111111111">
    <Properties>
      <Name>${name}</Name>
      <Synonym><v8:item><v8:lang>ru</v8:lang><v8:content>${name}</v8:content></v8:item></Synonym>
      ${extraProperties}
    </Properties>
    <ChildObjects/>
  </Catalog>
</MetaDataObject>`;
}
