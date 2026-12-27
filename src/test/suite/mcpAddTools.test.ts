/**
 * Тесты декомпозированных tools добавления (E8): `onecdev_add_<root>` и
 * `onecdev_add_<child>`. Проверяют:
 *  - регистрацию ожидаемых tools через мок-McpServer;
 *  - happy-path добавления корневого справочника, реквизита и колонки ТЧ
 *    через реальный `MetadataXmlCreator` на временном configRoot;
 *  - валидацию совместимости типа владельца (`add_dimension` к справочнику
 *    должен падать с понятной ошибкой).
 *
 * Тесты не запускают `V8McpServer` целиком — это интеграционная зона.
 * Здесь проверяется именно фабрика регистрации и её колбэки.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import * as vscode from 'vscode';
import { CHILD_ADD_TOOLS, ROOT_ADD_KINDS, registerAllAddTools, toSnakeCase } from '../../ui/mcp/McpAddToolsRegistration';
import { EXTENSION_MCP_TOOLS } from '../../infra/ai/AiMcpConfiguration';
import { META_TYPES, getMetaAccusativeLabel } from '../../domain/MetaTypes';
import { ConfigurationXmlEditor } from '../../infra/xml';
import { MetadataXmlCreator } from '../../infra/xml/MetadataXmlCreator';
import { MetadataNode } from '../../ui/tree/TreeNode';
import type {
  McpConfigurationOverview,
  McpMetadataPathService,
} from '../../ui/mcp/McpMetadataPathService';
import { McpPropertyService } from '../../ui/mcp/McpPropertyService';
import { applyCreationProperties } from '../../ui/mcp/McpAddToolProperties';
import type { MetadataMutationService } from '../../ui/commands/metadata/MetadataMutationService';

interface RegisteredTool {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly handler: (args: Record<string, unknown>) => Promise<CallToolResult>;
}

interface MockMcpServer {
  readonly tools: Map<string, RegisteredTool>;
  registerTool: (name: string, config: { title: string; description: string; inputSchema?: unknown }, handler: (args: Record<string, unknown>) => Promise<CallToolResult>) => void;
}

function createMockServer(): MockMcpServer {
  const tools = new Map<string, RegisteredTool>();
  return {
    tools,
    registerTool: (name, config, handler) => {
      tools.set(name, {
        name,
        title: config.title,
        description: config.description,
        inputSchema: config.inputSchema,
        handler,
      });
    },
  };
}

suite('McpAddToolsRegistration', () => {
  test('toSnakeCase корректно переводит англ. имена типов', () => {
    assert.strictEqual(toSnakeCase('Catalog'), 'catalog');
    assert.strictEqual(toSnakeCase('CommonModule'), 'common_module');
    assert.strictEqual(toSnakeCase('ChartOfCharacteristicTypes'), 'chart_of_characteristic_types');
    assert.strictEqual(toSnakeCase('HTTPService'), 'http_service');
    assert.strictEqual(toSnakeCase('XDTOPackage'), 'xdto_package');
    assert.strictEqual(toSnakeCase('WSReference'), 'ws_reference');
  });

  test('ROOT_ADD_KINDS не содержит типов без folder или с неподдерживаемой группой', () => {
    for (const kind of ROOT_ADD_KINDS) {
      const def = META_TYPES[kind];
      assert.ok(def, `тип "${kind}" должен быть в META_TYPES`);
      assert.ok(def.folder, `у "${kind}" должен быть folder`);
      assert.ok(
        def.group === 'common' || def.group === 'top' || def.group === 'documents-branch',
        `группа "${kind}" должна быть common/top/documents-branch, получено "${def.group}"`,
      );
      assert.ok(def.englishKind, `у "${kind}" должен быть englishKind для построения имени tool-а`);
    }
  });

  test('registerAllAddTools регистрирует ожидаемые корневые tools', () => {
    const server = createMockServer();
    const ctx = createRegistrationContext();
    registerAllAddTools(server as never, ctx);

    // Точный список из требований E8 — проверяем, что каждый есть.
    const expectedRootTools = [
      'onecdev_add_subsystem',
      'onecdev_add_common_module',
      'onecdev_add_session_parameter',
      'onecdev_add_role',
      'onecdev_add_common_attribute',
      'onecdev_add_exchange_plan',
      'onecdev_add_filter_criterion',
      'onecdev_add_event_subscription',
      'onecdev_add_scheduled_job',
      'onecdev_add_functional_option',
      'onecdev_add_functional_options_parameter',
      'onecdev_add_defined_type',
      'onecdev_add_settings_storage',
      'onecdev_add_common_form',
      'onecdev_add_common_command',
      'onecdev_add_command_group',
      'onecdev_add_common_template',
      'onecdev_add_common_picture',
      'onecdev_add_xdto_package',
      'onecdev_add_web_service',
      'onecdev_add_http_service',
      'onecdev_add_ws_reference',
      'onecdev_add_integration_service',
      'onecdev_add_style_item',
      'onecdev_add_style',
      'onecdev_add_language',
      'onecdev_add_constant',
      'onecdev_add_catalog',
      'onecdev_add_document',
      'onecdev_add_document_journal',
      'onecdev_add_document_numerator',
      'onecdev_add_sequence',
      'onecdev_add_enum',
      'onecdev_add_report',
      'onecdev_add_data_processor',
      'onecdev_add_chart_of_characteristic_types',
      'onecdev_add_chart_of_accounts',
      'onecdev_add_chart_of_calculation_types',
      'onecdev_add_information_register',
      'onecdev_add_accumulation_register',
      'onecdev_add_accounting_register',
      'onecdev_add_calculation_register',
      'onecdev_add_business_process',
      'onecdev_add_task',
      'onecdev_add_external_data_source',
    ];
    for (const name of expectedRootTools) {
      assert.ok(server.tools.has(name), `должен быть зарегистрирован ${name}`);
    }
  });

  test('registerAllAddTools регистрирует все дочерние tools из CHILD_ADD_TOOLS', () => {
    const server = createMockServer();
    const ctx = createRegistrationContext();
    registerAllAddTools(server as never, ctx);

    const expectedChildTools = [
      'onecdev_add_attribute',
      'onecdev_add_addressing_attribute',
      'onecdev_add_tabular_section',
      'onecdev_add_command',
      'onecdev_add_template',
      'onecdev_add_dimension',
      'onecdev_add_resource',
      'onecdev_add_enum_value',
      'onecdev_add_column',
      'onecdev_add_url_template',
      'onecdev_add_method',
    ];
    for (const name of expectedChildTools) {
      assert.ok(server.tools.has(name), `должен быть зарегистрирован ${name}`);
    }
    assert.strictEqual(CHILD_ADD_TOOLS.length, expectedChildTools.length,
      'CHILD_ADD_TOOLS должен содержать ровно столько же дескрипторов');
  });

  test('ПАРИТЕТ: каждый фактически зарегистрированный tool добавления присутствует в каталоге EXTENSION_MCP_TOOLS', () => {
    // Реальная сверка перечней: берём рантайм-набор tools добавления (root + child),
    // как их регистрирует registerAllAddTools, и требуем, чтобы каждый был описан
    // в EXTENSION_MCP_TOOLS. Ловит рассинхрон вида «новый add-tool забыли внести
    // в каталог для ИИ-агента» (требование CLAUDE.md, «Перенос новой функции», п.4).
    const server = createMockServer();
    registerAllAddTools(server as never, createRegistrationContext());

    const catalogued = new Set(EXTENSION_MCP_TOOLS.map((tool) => tool.name));
    const missing = [...server.tools.keys()].filter((name) => !catalogued.has(name));
    assert.deepStrictEqual(
      missing,
      [],
      `эти зарегистрированные add-tools отсутствуют в EXTENSION_MCP_TOOLS: ${missing.join(', ')}`
    );
  });

  test('onecdev_add_catalog добавляет справочник в configRoot', async () => {
    const configRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-add-catalog-'));
    fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), buildEmptyConfigXml(), 'utf-8');

    const server = createMockServer();
    const ctx = createRegistrationContext({ configRoot });
    registerAllAddTools(server as never, ctx);

    const tool = server.tools.get('onecdev_add_catalog');
    assert.ok(tool, 'add_catalog должен быть зарегистрирован');
    const result = await tool.handler({ name: 'Контрагенты' });
    const text = extractText(result);
    if (result.isError) {
      assert.fail(`add_catalog вернул ошибку: ${text}`);
    }
    const parsed = JSON.parse(text) as { success: boolean; changedFiles: readonly string[]; errors: readonly string[] };
    assert.strictEqual(parsed.success, true, `success=false: ${JSON.stringify(parsed.errors)}`);
    assert.ok(fs.existsSync(path.join(configRoot, 'Catalogs', 'Контрагенты.xml')),
      'XML справочника должен быть создан');
    const configXml = fs.readFileSync(path.join(configRoot, 'Configuration.xml'), 'utf-8');
    assert.ok(configXml.includes('<Catalog>Контрагенты</Catalog>'),
      `Configuration.xml должен содержать регистрацию <Catalog>Контрагенты</Catalog>; xml=${configXml.slice(0, 300)}`);
  });

  test('onecdev_add_attribute добавляет реквизит к справочнику', async () => {
    const configRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-add-attribute-'));
    fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), buildEmptyConfigXml(), 'utf-8');

    // Сначала создаём сам справочник напрямую через MetadataXmlCreator.
    const creator = new MetadataXmlCreator();
    assert.strictEqual(creator.addRootObject({ configRoot, kind: 'Catalog', name: 'Контрагенты' }).success, true);
    const catalogXmlPath = path.join(configRoot, 'Catalogs', 'Контрагенты.xml');

    const catalogNode = createObjectNode('Контрагенты', 'Catalog', catalogXmlPath);
    const server = createMockServer();
    const ctx = createRegistrationContext({
      configRoot,
      nodes: { 'Справочники.Контрагенты': catalogNode },
    });
    registerAllAddTools(server as never, ctx);

    const tool = server.tools.get('onecdev_add_attribute');
    assert.ok(tool);
    const result = await tool.handler({ path: 'Справочники.Контрагенты', name: 'ИНН' });
    assertOk(result);

    const xml = fs.readFileSync(catalogXmlPath, 'utf-8');
    assert.ok(xml.includes('<Attribute'), 'XML должен содержать тег Attribute');
    assert.ok(xml.includes('<Name>ИНН</Name>'), 'XML должен содержать <Name>ИНН</Name>');
  });

  test('onecdev_add_column добавляет колонку в табличную часть', async () => {
    const configRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-add-column-'));
    fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), buildEmptyConfigXml(), 'utf-8');

    const creator = new MetadataXmlCreator();
    assert.strictEqual(creator.addRootObject({ configRoot, kind: 'Catalog', name: 'Контрагенты' }).success, true);
    const catalogXmlPath = path.join(configRoot, 'Catalogs', 'Контрагенты.xml');
    assert.strictEqual(
      creator.addChildElement({ ownerObjectXmlPath: catalogXmlPath, childTag: 'TabularSection', name: 'КонтактныеЛица' }).success,
      true,
    );

    const tsNode = createTabularSectionNode('КонтактныеЛица', catalogXmlPath);
    const server = createMockServer();
    const ctx = createRegistrationContext({
      configRoot,
      nodes: { 'Справочники.Контрагенты.КонтактныеЛица': tsNode },
    });
    registerAllAddTools(server as never, ctx);

    const tool = server.tools.get('onecdev_add_column');
    assert.ok(tool);
    const result = await tool.handler({
      path: 'Справочники.Контрагенты.КонтактныеЛица',
      name: 'Должность',
    });
    assertOk(result);

    const xml = fs.readFileSync(catalogXmlPath, 'utf-8');
    assert.ok(xml.includes('<Name>Должность</Name>'),
      'XML справочника должен содержать колонку Должность в табличной части');
  });

  test('onecdev_add_dimension в справочник → ошибка о несовместимом типе владельца', async () => {
    const catalogNode = createObjectNode('Контрагенты', 'Catalog', '/tmp/Catalogs/Контрагенты.xml');
    const server = createMockServer();
    const ctx = createRegistrationContext({
      nodes: { 'Справочники.Контрагенты': catalogNode },
    });
    registerAllAddTools(server as never, ctx);

    const tool = server.tools.get('onecdev_add_dimension');
    assert.ok(tool);
    const result = await tool.handler({ path: 'Справочники.Контрагенты', name: 'Валюта' });
    // Ожидаем ошибку: справочник не входит в allowedOwnerKinds для измерения.
    assert.strictEqual(result.isError, true);
    const text = extractText(result);
    assert.ok(/измерение/i.test(text), `ожидалось упоминание «измерение», получено: ${text}`);
    assert.ok(/Справочник/i.test(text), `ожидалось упоминание справочника, получено: ${text}`);
  });

  test('golden: title всех add-tools в винительном падеже', () => {
    const expectedRootTitles: Readonly<Record<string, string>> = {
      onecdev_add_subsystem: 'Добавить подсистему',
      onecdev_add_common_module: 'Добавить общий модуль',
      onecdev_add_session_parameter: 'Добавить параметр сеанса',
      onecdev_add_role: 'Добавить роль',
      onecdev_add_common_attribute: 'Добавить общий реквизит',
      onecdev_add_exchange_plan: 'Добавить план обмена',
      onecdev_add_filter_criterion: 'Добавить критерий отбора',
      onecdev_add_event_subscription: 'Добавить подписку на события',
      onecdev_add_scheduled_job: 'Добавить регламентное задание',
      onecdev_add_functional_option: 'Добавить функциональную опцию',
      onecdev_add_functional_options_parameter: 'Добавить параметр функциональной опции',
      onecdev_add_defined_type: 'Добавить определяемый тип',
      onecdev_add_settings_storage: 'Добавить хранилище настроек',
      onecdev_add_common_command: 'Добавить общую команду',
      onecdev_add_command_group: 'Добавить группу команд',
      onecdev_add_common_form: 'Добавить общую форму',
      onecdev_add_common_template: 'Добавить общий макет',
      onecdev_add_common_picture: 'Добавить общую картинку',
      onecdev_add_xdto_package: 'Добавить XDTO-пакет',
      onecdev_add_web_service: 'Добавить Web-сервис',
      onecdev_add_http_service: 'Добавить HTTP-сервис',
      onecdev_add_ws_reference: 'Добавить WS-ссылку',
      onecdev_add_integration_service: 'Добавить сервис интеграции',
      onecdev_add_style_item: 'Добавить элемент стиля',
      onecdev_add_style: 'Добавить стиль',
      onecdev_add_language: 'Добавить язык',
      onecdev_add_constant: 'Добавить константу',
      onecdev_add_catalog: 'Добавить справочник',
      onecdev_add_document: 'Добавить документ',
      onecdev_add_document_journal: 'Добавить журнал документов',
      onecdev_add_document_numerator: 'Добавить нумератор документов',
      onecdev_add_sequence: 'Добавить последовательность',
      onecdev_add_enum: 'Добавить перечисление',
      onecdev_add_report: 'Добавить отчёт',
      onecdev_add_data_processor: 'Добавить обработку',
      onecdev_add_chart_of_characteristic_types: 'Добавить план видов характеристик',
      onecdev_add_chart_of_accounts: 'Добавить план счетов',
      onecdev_add_chart_of_calculation_types: 'Добавить план видов расчёта',
      onecdev_add_information_register: 'Добавить регистр сведений',
      onecdev_add_accumulation_register: 'Добавить регистр накопления',
      onecdev_add_accounting_register: 'Добавить регистр бухгалтерии',
      onecdev_add_calculation_register: 'Добавить регистр расчёта',
      onecdev_add_business_process: 'Добавить бизнес-процесс',
      onecdev_add_task: 'Добавить задачу',
      onecdev_add_external_data_source: 'Добавить внешний источник данных',
    };
    const expectedChildTitles: Readonly<Record<string, string>> = {
      onecdev_add_attribute: 'Добавить реквизит',
      onecdev_add_addressing_attribute: 'Добавить реквизит адресации',
      onecdev_add_tabular_section: 'Добавить табличную часть',
      onecdev_add_command: 'Добавить команду',
      onecdev_add_template: 'Добавить макет',
      onecdev_add_dimension: 'Добавить измерение',
      onecdev_add_resource: 'Добавить ресурс',
      onecdev_add_enum_value: 'Добавить значение перечисления',
      onecdev_add_column: 'Добавить колонку табличной части',
      onecdev_add_url_template: 'Добавить URL-шаблон',
      onecdev_add_method: 'Добавить метод',
    };
    const server = createMockServer();
    registerAllAddTools(server as never, createRegistrationContext());
    const expected = { ...expectedRootTitles, ...expectedChildTitles };
    assert.strictEqual(server.tools.size, Object.keys(expected).length);
    for (const [name, title] of Object.entries(expected)) {
      const tool = server.tools.get(name);
      assert.ok(tool, `нет tool ${name}`);
      assert.strictEqual(tool.title, title, `${name}: title`);
      assert.ok(!tool.description.includes('Добавляет подсистема'), `${name}: грамматика описания`);
    }
    assert.strictEqual(getMetaAccusativeLabel('Attribute'), 'реквизит', 'фолбэк без accusativeLabel');
  });

  test('golden: схема add-tools содержит общие свойства создания и type только у типизированных', () => {
    const typedRootKinds = new Set(['Constant', 'CommonAttribute', 'DefinedType', 'SessionParameter']);
    const typedChildTags = new Set(['Attribute', 'AddressingAttribute', 'Dimension', 'Resource', 'Column']);
    const server = createMockServer();
    registerAllAddTools(server as never, createRegistrationContext());

    for (const kind of ROOT_ADD_KINDS) {
      const tool = server.tools.get(`onecdev_add_${toSnakeCase(META_TYPES[kind].englishKind ?? kind)}`);
      assert.ok(tool, `нет root tool для ${kind}`);
      const expected: Record<string, boolean> = {
        name: false,
        configuration: true,
        synonym: true,
        comment: true,
        properties: true,
      };
      if (kind === 'CommonTemplate') {
        expected.templateType = true;
      }
      if (typedRootKinds.has(kind)) {
        expected.type = true;
      }
      assert.deepStrictEqual(schemaShapeSignature(tool.inputSchema), expected, `${tool.name}: схема`);
    }

    for (const descriptor of CHILD_ADD_TOOLS) {
      const tool = server.tools.get(descriptor.toolName);
      assert.ok(tool, `нет child tool для ${descriptor.toolName}`);
      const expected: Record<string, boolean> = {
        path: false,
        name: false,
        configuration: true,
        synonym: true,
        comment: true,
        properties: true,
      };
      if (descriptor.childTag === 'Template') {
        expected.templateType = true;
      }
      if (typedChildTags.has(descriptor.childTag)) {
        expected.type = true;
      }
      assert.deepStrictEqual(schemaShapeSignature(tool.inputSchema), expected, `${tool.name}: схема`);
    }
  });

  test('onecdev_add_catalog применяет synonym, comment и properties при создании', async () => {
    const configRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-add-catalog-props-'));
    fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), buildEmptyConfigXml(), 'utf-8');
    const server = createMockServer();
    registerAllAddTools(server as never, createRegistrationContext({ configRoot }));
    const tool = server.tools.get('onecdev_add_catalog');
    assert.ok(tool);

    const result = await tool.handler({
      name: 'Контрагенты',
      synonym: 'Контрагенты (справочник)',
      comment: 'Создан одним вызовом',
      properties: { CheckUnique: false },
    });
    assertOk(result);
    const parsed = JSON.parse(extractText(result)) as {
      properties?: { applied: { propertyKey: string }[]; failed: unknown[] };
    };
    assert.ok(parsed.properties, 'должен быть отчёт properties');
    assert.deepStrictEqual(parsed.properties.failed, []);
    assert.deepStrictEqual(
      parsed.properties.applied.map((item) => item.propertyKey).sort(),
      ['CheckUnique', 'Comment', 'Synonym'].sort(),
    );
    const xml = fs.readFileSync(path.join(configRoot, 'Catalogs', 'Контрагенты.xml'), 'utf-8');
    assert.ok(xml.includes('<v8:content>Контрагенты (справочник)</v8:content>'), 'синоним записан');
    assert.ok(xml.includes('<v8:content>Создан одним вызовом</v8:content>'), 'комментарий записан');
    assert.ok(xml.includes('<CheckUnique>false</CheckUnique>'), 'свойство CheckUnique записано');
  });

  test('onecdev_add_attribute принимает synonym, comment и type', async () => {
    const configRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-add-attribute-props-'));
    fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), buildEmptyConfigXml(), 'utf-8');
    const creator = new MetadataXmlCreator();
    assert.strictEqual(creator.addRootObject({ configRoot, kind: 'Catalog', name: 'Контрагенты' }).success, true);
    const catalogXmlPath = path.join(configRoot, 'Catalogs', 'Контрагенты.xml');
    const catalogNode = createObjectNode('Контрагенты', 'Catalog', catalogXmlPath);
    const server = createMockServer();
    registerAllAddTools(server as never, createRegistrationContext({
      configRoot,
      nodes: { 'Справочники.Контрагенты': catalogNode },
    }));
    const tool = server.tools.get('onecdev_add_attribute');
    assert.ok(tool);

    const result = await tool.handler({
      path: 'Справочники.Контрагенты',
      name: 'Сумма',
      synonym: 'Сумма документа',
      comment: 'Числовой реквизит',
      type: { value: 'Число', length: 10, precision: 2 },
    });
    assertOk(result);
    const parsed = JSON.parse(extractText(result)) as {
      properties?: { applied: { propertyKey: string }[]; failed: unknown[] };
    };
    assert.ok(parsed.properties);
    assert.deepStrictEqual(parsed.properties.failed, []);
    assert.deepStrictEqual(
      parsed.properties.applied.map((item) => item.propertyKey).sort(),
      ['Comment', 'Synonym', 'Type'].sort(),
    );
    const xml = fs.readFileSync(catalogXmlPath, 'utf-8');
    assert.ok(xml.includes('<v8:content>Сумма документа</v8:content>'), 'синоним реквизита записан');
    assert.ok(xml.includes('<v8:content>Числовой реквизит</v8:content>'), 'комментарий реквизита записан');
    assert.ok(xml.includes('<v8:Type>xs:decimal</v8:Type>'), 'тип реквизита изменён');
    assert.ok(xml.includes('<v8:Digits>10</v8:Digits>'));
    assert.ok(xml.includes('<v8:FractionDigits>2</v8:FractionDigits>'));
  });

  test('onecdev_add_constant принимает type без synonym/comment', async () => {
    const configRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-add-constant-type-'));
    fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), buildEmptyConfigXml(), 'utf-8');
    const server = createMockServer();
    registerAllAddTools(server as never, createRegistrationContext({ configRoot }));
    const tool = server.tools.get('onecdev_add_constant');
    assert.ok(tool);

    const result = await tool.handler({ name: 'Валюта', type: 'Число' });
    assertOk(result);
    const parsed = JSON.parse(extractText(result)) as {
      properties: { applied: { propertyKey: string }[]; failed: unknown[] };
    };
    assert.deepStrictEqual(parsed.properties.failed, []);
    assert.deepStrictEqual(parsed.properties.applied.map((item) => item.propertyKey), ['Type']);
    const xml = fs.readFileSync(path.join(configRoot, 'Constants', 'Валюта.xml'), 'utf-8');
    assert.ok(xml.includes('<v8:Type>xs:decimal</v8:Type>'));
  });

  test('ошибка свойства не отменяет создание: отчёт properties.failed заполняется', async () => {
    const configRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-add-props-fail-'));
    fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), buildEmptyConfigXml(), 'utf-8');
    const creator = new MetadataXmlCreator();
    assert.strictEqual(creator.addRootObject({ configRoot, kind: 'Catalog', name: 'Контрагенты' }).success, true);
    const catalogXmlPath = path.join(configRoot, 'Catalogs', 'Контрагенты.xml');
    const catalogNode = createObjectNode('Контрагенты', 'Catalog', catalogXmlPath);
    const server = createMockServer();
    registerAllAddTools(server as never, createRegistrationContext({
      configRoot,
      nodes: { 'Справочники.Контрагенты': catalogNode },
    }));

    const badProperty = await server.tools.get('onecdev_add_catalog')?.handler({
      name: 'Партнёры',
      synonym: 'Партнёры',
      properties: { НесуществующееСвойство: 1 },
    });
    assert.ok(badProperty);
    assertOk(badProperty);
    const badPropertyParsed = JSON.parse(extractText(badProperty)) as {
      properties: { applied: { propertyKey: string }[]; failed: { propertyKey: string }[] };
    };
    assert.deepStrictEqual(
      badPropertyParsed.properties.applied.map((item) => item.propertyKey),
      ['Synonym'],
    );
    assert.deepStrictEqual(
      badPropertyParsed.properties.failed.map((item) => item.propertyKey),
      ['НесуществующееСвойство'],
    );
    assert.ok(fs.existsSync(path.join(configRoot, 'Catalogs', 'Партнёры.xml')), 'объект создан несмотря на ошибку свойства');

    const badType = await server.tools.get('onecdev_add_attribute')?.handler({
      path: 'Справочники.Контрагенты',
      name: 'ПлохойТип',
      type: 'ТакогоТипаНет',
    });
    assert.ok(badType);
    assertOk(badType);
    const badTypeParsed = JSON.parse(extractText(badType)) as {
      properties: { failed: { propertyKey: string; message: string }[] };
    };
    assert.strictEqual(badTypeParsed.properties.failed[0]?.propertyKey, 'Type');
    assert.ok(badTypeParsed.properties.failed[0].message.includes('Недопустимые типы'));
    assert.ok(fs.readFileSync(catalogXmlPath, 'utf-8').includes('<Name>ПлохойТип</Name>'), 'реквизит создан');
  });

  test('applyCreationProperties: отказ записи типа попадает в properties.failed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-add-type-refused-'));
    const xmlPath = path.join(dir, 'Параметр.xml');
    fs.writeFileSync(xmlPath, [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<MetaDataObject>',
      '  <SessionParameter uuid="11111111-1111-1111-1111-111111111111">',
      '  </SessionParameter>',
      '</MetaDataObject>',
    ].join('\n'), 'utf-8');
    const node = new MetadataNode({
      label: 'Параметр',
      nodeKind: 'SessionParameter',
      xmlPath,
    }, vscode.TreeItemCollapsibleState.None);

    const outcome = applyCreationProperties(
      new McpPropertyService(new ConfigurationXmlEditor()),
      node,
      { properties: {}, type: 'Число' },
    );

    assert.deepStrictEqual(outcome.changedFiles, []);
    assert.deepStrictEqual(outcome.report?.failed, [
      { propertyKey: 'Type', message: 'У выбранного элемента нет блока свойств <Properties>.' },
    ]);
  });

  test('невалидные типы аргументов создания отклоняются до создания объекта', async () => {
    const configRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-add-props-invalid-'));
    fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), buildEmptyConfigXml(), 'utf-8');
    const server = createMockServer();
    registerAllAddTools(server as never, createRegistrationContext({ configRoot }));
    const tool = server.tools.get('onecdev_add_enum');
    assert.ok(tool);

    const cases: readonly [Record<string, unknown>, RegExp, string][] = [
      [{ name: 'НедопустимыеСвойства', properties: 'не-объект' }, /properties/i, 'НедопустимыеСвойства'],
      [{ name: 'СвойстваNull', properties: null }, /properties/i, 'СвойстваNull'],
      [{ name: 'СвойстваМассив', properties: [] }, /properties/i, 'СвойстваМассив'],
      [{ name: 'НедопустимыйСиноним', synonym: 42 }, /synonym/i, 'НедопустимыйСиноним'],
      [{ name: 'НедопустимыйКомментарий', comment: 42 }, /comment/i, 'НедопустимыйКомментарий'],
    ];
    for (const [args, pattern, objectName] of cases) {
      const result = await tool.handler(args);
      assert.strictEqual(result.isError, true, `${objectName}: ожидалась ошибка`);
      assert.ok(pattern.test(extractText(result)), `${objectName}: ${extractText(result)}`);
      assert.ok(
        !fs.existsSync(path.join(configRoot, 'Enums', `${objectName}.xml`)),
        `${objectName}: объект не должен быть создан`,
      );
    }
  });
});

// ─── Утилиты тестов ───────────────────────────────────────────────────────

function buildEmptyConfigXml(): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<MetaDataObject>
  <Configuration>
    <Properties>
      <Name>ТестоваяКонфигурация</Name>
      <Synonym/>
    </Properties>
    <ChildObjects/>
  </Configuration>
</MetaDataObject>`;
}

function createObjectNode(name: string, kind: MetadataNode['nodeKind'], xmlPath: string): MetadataNode {
  return new MetadataNode({
    label: name,
    nodeKind: kind,
    xmlPath,
  }, vscode.TreeItemCollapsibleState.None);
}

function createTabularSectionNode(name: string, ownerXmlPath: string): MetadataNode {
  return new MetadataNode({
    label: name,
    nodeKind: 'TabularSection',
    xmlPath: ownerXmlPath,
    metaContext: {
      rootMetaKind: 'Catalog',
      ownerObjectXmlPath: ownerXmlPath,
    },
  }, vscode.TreeItemCollapsibleState.Collapsed);
}

interface RegistrationContextOptions {
  readonly configRoot?: string;
  readonly nodes?: Readonly<Record<string, MetadataNode>>;
}

function createRegistrationContext(options: RegistrationContextOptions = {}): {
  readonly paths: McpMetadataPathService;
  readonly mutations: MetadataMutationService;
  readonly properties: McpPropertyService;
  readonly afterMutation: (changedFiles: readonly string[]) => void;
  readonly wrapAsync: (fn: () => Promise<unknown>) => Promise<CallToolResult>;
} {
  const paths = createPathsStub(options);
  const mutations = createMutationsStub();
  return {
    paths,
    mutations,
    properties: new McpPropertyService(new ConfigurationXmlEditor()),
    afterMutation: () => {
      // В тестах пост-мутация неважна — refresh tree и т.п. не вызываем.
    },
    wrapAsync: async (fn) => {
      try {
        const value = await fn();
        return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { isError: true, content: [{ type: 'text', text: message }] };
      }
    },
  };
}

/**
 * Стаб `McpMetadataPathService`: возвращает заранее подготовленные узлы по
 * каноническим путям и фиктивный overview с одним configRoot. Реальный сервис
 * требует `MetadataTreeProvider`, поэтому тестовая версия минимальна и
 * содержит только методы, вызываемые из McpAddToolsRegistration.
 */
function createPathsStub(options: RegistrationContextOptions): McpMetadataPathService {
  const overview: { mainConfigurations: McpConfigurationOverview[]; extensions: McpConfigurationOverview[] } = {
    mainConfigurations: options.configRoot
      ? [{
        configuration: path.basename(options.configRoot),
        rootPath: options.configRoot,
        configXmlPath: path.join(options.configRoot, 'Configuration.xml'),
        kind: 'cf',
        name: path.basename(options.configRoot),
        synonym: '',
        version: '',
        namePrefix: '',
        objectCounts: [],
      }]
      : [],
    extensions: [],
  };
  const nodes = options.nodes ?? {};
  return {
    getWorkspaceOverview: () => overview,
    resolveNode: (canonical: string) => {
      if (!Object.prototype.hasOwnProperty.call(nodes, canonical)) {
        throw new Error(`Метаданные по пути "${canonical}" не найдены.`);
      }
      return nodes[canonical];
    },
  } as unknown as McpMetadataPathService;
}

/** Канонические типы макетов, поддерживаемые `MetadataXmlCreator`. */
type StubTemplateType =
  | 'SpreadsheetDocument' | 'TextDocument' | 'HTMLDocument' | 'BinaryData'
  | 'DataCompositionSchema' | 'DataCompositionAppearanceTemplate'
  | 'GraphicalSchema' | 'AddIn';

/** Канонические дочерние теги для XML-конвертера (без StandardAttribute). */
type StubChildTag = 'Attribute' | 'AddressingAttribute' | 'TabularSection' | 'Form'
  | 'Command' | 'Template' | 'Dimension' | 'Resource' | 'EnumValue' | 'Column';

/**
 * Тестовый mutation-сервис: делегирует в реальный MetadataXmlCreator,
 * чтобы XML и Configuration.xml действительно создавались на временном диске.
 */
function createMutationsStub(): MetadataMutationService {
  const creator = new MetadataXmlCreator();
  return {
    addMetadata: (input: {
      readonly target: {
        readonly kind: 'root' | 'child';
        readonly configRoot?: string;
        readonly targetKind?: MetadataNode['nodeKind'];
        readonly ownerObjectXmlPath?: string;
        readonly childTag?: StubChildTag;
        readonly tabularSectionName?: string;
      };
      readonly name: string;
      readonly templateType?: StubTemplateType;
    }) => {
      const result = input.target.kind === 'root'
        ? creator.addRootObject({
          configRoot: input.target.configRoot ?? '',
          kind: input.target.targetKind ?? 'Catalog',
          name: input.name,
          templateType: input.templateType,
        })
        : creator.addChildElement({
          ownerObjectXmlPath: input.target.ownerObjectXmlPath ?? '',
          childTag: input.target.childTag ?? 'Attribute',
          name: input.name,
          tabularSectionName: input.target.tabularSectionName,
          templateType: input.templateType,
        });
      return Promise.resolve({
        success: result.success,
        message: result.success ? 'ok' : 'fail',
        changedFiles: result.changedFiles,
        warnings: result.warnings,
        errors: result.errors,
      });
    },
  } as unknown as MetadataMutationService;
}

function assertOk(result: CallToolResult): void {
  if (result.isError) {
    assert.fail(`tool вернул ошибку: ${extractText(result)}`);
  }
  const text = extractText(result);
  const parsed = JSON.parse(text) as { success?: boolean; errors?: readonly string[] };
  assert.strictEqual(parsed.success, true, `результат должен быть успешным, errors=${JSON.stringify(parsed.errors)}`);
}

function extractText(result: CallToolResult): string {
  const part = result.content[0];
  if (part.type === 'text') {
    return part.text;
  }
  return '';
}

function schemaShapeSignature(inputSchema: unknown): Record<string, boolean> {
  const shape = (inputSchema as { shape?: Record<string, { def?: { type?: string } }> }).shape;
  assert.ok(shape, 'inputSchema должен быть z.object(...) с полем shape');
  const signature: Record<string, boolean> = {};
  for (const [key, fieldSchema] of Object.entries(shape)) {
    signature[key] = fieldSchema.def?.type === 'optional';
  }
  return signature;
}
