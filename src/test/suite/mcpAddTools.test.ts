/**
 * Тесты tools добавления метаданных (#352): консолидированный
 * `onecdev_add_metadata` с обязательным `kind` (enum русских названий типов)
 * и 11 дочерних `onecdev_add_*`. Проверяют:
 *  - enum `rootAddKindOptions()`/`resolveRootAddKindByLabel` из `ROOT_ADD_KINDS` + `META_TYPES`;
 *  - регистрацию одного корневого tool + 11 дочерних, отсутствие 45 старых root-tools;
 *  - параметризованный happy-path по всем 45 `ROOT_ADD_KINDS` через реальный
 *    `MetadataXmlCreator` на временном configRoot;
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
import {
  CHILD_ADD_TOOLS,
  ROOT_ADD_KINDS,
  ROOT_ADD_TOOL_NAME,
  TYPED_CHILD_ADD_TAGS,
  TYPED_ROOT_ADD_KINDS,
  registerAllAddTools,
  resolveRootAddKindByLabel,
  rootAddKindOptions,
} from '../../ui/mcp/McpAddToolsRegistration';
import { EXTENSION_MCP_TOOLS } from '../../infra/ai/AiMcpConfiguration';
import { META_TYPES, getMetaAccusativeLabel, type MetaKind } from '../../domain/MetaTypes';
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
  readonly annotations: unknown;
  readonly handler: (args: Record<string, unknown>) => Promise<CallToolResult>;
}

interface ToolConfig {
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
  readonly annotations?: unknown;
}

interface MockMcpServer {
  readonly tools: Map<string, RegisteredTool>;
  registerTool: (name: string, config: ToolConfig, handler: (args: Record<string, unknown>) => Promise<CallToolResult>) => void;
}

function createMockServer(): MockMcpServer {
  const tools = new Map<string, RegisteredTool>();
  return {
    tools,
    registerTool: (name, config, handler) => {
      tools.set(name, {
        name,
        title: config.title ?? '',
        description: config.description ?? '',
        inputSchema: config.inputSchema,
        annotations: config.annotations,
        handler,
      });
    },
  };
}

const EXPECTED_CHILD_TOOLS = [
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
] as const;

/** Старые 45 корневых tools до консолидации в `onecdev_add_metadata` (#352). */
const OLD_ROOT_TOOL_NAMES = [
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
] as const;

const NEW_356_357_TOOL_NAMES = [
  'onecdev_get_environment',
  'onecdev_set_environment',
  'onecdev_set_db_password',
  'onecdev_list_metadata_files',
  'onecdev_read_metadata_file',
] as const;

/** Принимаемые значения `templateType`: вход и канонический тип макета в XML. */
const TEMPLATE_TYPE_CASES: readonly (readonly [string, StubTemplateType])[] = [
  ['SpreadsheetDocument', 'SpreadsheetDocument'],
  ['spreadsheetdocument', 'SpreadsheetDocument'],
  ['Табличный документ', 'SpreadsheetDocument'],
  ['  ТАБЛИЧНЫЙ  ДОКУМЕНТ  ', 'SpreadsheetDocument'],
  ['Табличный_документ', 'SpreadsheetDocument'],
  ['Табличный-документ', 'SpreadsheetDocument'],
  ['mxl', 'SpreadsheetDocument'],
  ['TextDocument', 'TextDocument'],
  ['Текстовый документ', 'TextDocument'],
  ['текст', 'TextDocument'],
  ['HTMLDocument', 'HTMLDocument'],
  ['HTML', 'HTMLDocument'],
  ['html', 'HTMLDocument'],
  ['HTML-документ', 'HTMLDocument'],
  ['html-документ', 'HTMLDocument'],
  ['htmlдокумент', 'HTMLDocument'],
  ['BinaryData', 'BinaryData'],
  ['Двоичные данные', 'BinaryData'],
  ['DataCompositionSchema', 'DataCompositionSchema'],
  ['Схема компоновки данных', 'DataCompositionSchema'],
  ['скд', 'DataCompositionSchema'],
  ['DataCompositionAppearanceTemplate', 'DataCompositionAppearanceTemplate'],
  ['Макет оформления компоновки данных', 'DataCompositionAppearanceTemplate'],
  ['GraphicalSchema', 'GraphicalSchema'],
  ['Графическая схема', 'GraphicalSchema'],
  ['AddIn', 'AddIn'],
  ['Внешняя компонента', 'AddIn'],
];

/** Ожидаемый перечень допустимых типов в тексте ошибки (все значения есть в TEMPLATE_TYPE_CASES). */
const TEMPLATE_TYPE_ALLOWED_TEXT =
  'Табличный документ (SpreadsheetDocument), Текстовый документ (TextDocument), ' +
  'HTML-документ (HTMLDocument), Двоичные данные (BinaryData), ' +
  'Схема компоновки данных (DataCompositionSchema), ' +
  'Макет оформления компоновки данных (DataCompositionAppearanceTemplate), ' +
  'Графическая схема (GraphicalSchema), Внешняя компонента (AddIn); ' +
  'алиасы: mxl, скд, текст, html.';

suite('McpAddToolsRegistration', () => {
  test('rootAddKindOptions содержит ровно 45 ROOT_ADD_KINDS и берёт label/pathSegment из META_TYPES', () => {
    const options = rootAddKindOptions();
    assert.strictEqual(ROOT_ADD_KINDS.length, 45, 'ROOT_ADD_KINDS должен содержать ровно 45 типов');
    assert.strictEqual(options.length, ROOT_ADD_KINDS.length, 'опции kind должны совпадать с ROOT_ADD_KINDS');
    assert.deepStrictEqual(options.map((option) => option.kind), [...ROOT_ADD_KINDS]);
    assert.strictEqual(
      new Set(options.map((option) => option.label)).size,
      options.length,
      'русские label типов должны быть уникальны',
    );
    for (const option of options) {
      const def = META_TYPES[option.kind];
      assert.strictEqual(option.label, def.label, `label "${option.kind}" должен совпадать с META_TYPES`);
      assert.ok(def.pathSegment, `у "${option.kind}" должен быть pathSegment`);
      assert.strictEqual(
        option.pathSegment,
        def.pathSegment,
        `pathSegment "${option.kind}" должен совпадать с META_TYPES`,
      );
    }
    assert.strictEqual(rootAddKindOptions(), options, 'список опций должен кэшироваться на модуле');
  });

  test('resolveRootAddKindByLabel нормализует пробелы/регистр и находит все 45 label', () => {
    for (const option of rootAddKindOptions()) {
      assert.strictEqual(resolveRootAddKindByLabel(option.label), option.kind);
      assert.strictEqual(
        resolveRootAddKindByLabel(`  ${option.label.toLocaleUpperCase('ru-RU')}  `),
        option.kind,
        `должен нормализоваться label "${option.label}"`,
      );
    }
  });

  test('resolveRootAddKindByLabel: неизвестный label бросает ошибку со списком допустимых', () => {
    assert.throws(
      () => resolveRootAddKindByLabel('НетТакогоТипа'),
      (error: unknown) => {
        assert.ok(error instanceof Error, 'ожидалась Error');
        assert.ok(error.message.includes('НетТакогоТипа'), `в ошибке должен быть label: ${error.message}`);
        assert.ok(error.message.includes('Допустимы'), `в ошибке должен быть список допустимых: ${error.message}`);
        for (const option of rootAddKindOptions()) {
          assert.ok(error.message.includes(option.label), `в списке нет "${option.label}"`);
        }
        return true;
      },
    );
    assert.throws(() => resolveRootAddKindByLabel('   '), /Допустимы/);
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
    }
  });

  test('registerAllAddTools регистрирует один onecdev_add_metadata и 11 дочерних tools', () => {
    const server = createMockServer();
    const ctx = createRegistrationContext();
    registerAllAddTools(server as never, ctx);

    assert.strictEqual(server.tools.size, 12, 'должно быть 1 корневой + 11 дочерних add-tools');
    assert.deepStrictEqual(
      [...server.tools.keys()].sort(),
      [ROOT_ADD_TOOL_NAME, ...EXPECTED_CHILD_TOOLS].sort(),
    );
    assert.strictEqual(CHILD_ADD_TOOLS.length, EXPECTED_CHILD_TOOLS.length,
      'CHILD_ADD_TOOLS должен содержать ровно столько же дескрипторов');

    const rootTool = server.tools.get(ROOT_ADD_TOOL_NAME);
    assert.ok(rootTool, `должен быть зарегистрирован ${ROOT_ADD_TOOL_NAME}`);
    assert.strictEqual(rootTool.title, 'Добавить корневой объект метаданных');
    assert.deepStrictEqual(rootTool.annotations, { destructiveHint: true });

    for (const oldName of OLD_ROOT_TOOL_NAMES) {
      assert.ok(!server.tools.has(oldName), `старый корневой tool "${oldName}" не должен регистрироваться`);
    }
  });

  test('схема onecdev_add_metadata: enum из 45 русских label, обязательный name и опциональные свойства создания', () => {
    const server = createMockServer();
    registerAllAddTools(server as never, createRegistrationContext());
    const tool = server.tools.get(ROOT_ADD_TOOL_NAME);
    assert.ok(tool, `${ROOT_ADD_TOOL_NAME} должен быть зарегистрирован`);

    const options = rootAddKindOptions();
    const shape = (tool.inputSchema as {
      shape?: Record<string, { def?: { type?: string }; options?: readonly string[] }>;
    }).shape;
    assert.ok(shape, 'inputSchema должен быть z.object(...) с полем shape');
    assert.deepStrictEqual(
      Object.keys(shape).sort(),
      ['comment', 'configuration', 'kind', 'name', 'properties', 'synonym', 'templateType', 'type'],
    );
    assert.notStrictEqual(shape.kind.def?.type, 'optional', 'kind обязателен');
    assert.notStrictEqual(shape.name.def?.type, 'optional', 'name обязателен');
    assert.strictEqual(shape.configuration.def?.type, 'optional', 'configuration опционален');
    assert.strictEqual(shape.templateType.def?.type, 'optional', 'templateType опционален');
    for (const key of ['synonym', 'comment', 'properties', 'type']) {
      assert.strictEqual(shape[key].def?.type, 'optional', `${key} опционален`);
    }
    assert.deepStrictEqual(
      shape.kind.options,
      options.map((option) => option.label),
      'enum kind должен содержать ровно 45 label из ROOT_ADD_KINDS + META_TYPES',
    );

    const schema = tool.inputSchema as { safeParse(value: unknown): { success: boolean } };
    for (const option of options) {
      assert.strictEqual(
        schema.safeParse({ kind: option.label, name: 'Объект' }).success,
        true,
        `kind="${option.label}" должен проходить схему`,
      );
    }
    assert.strictEqual(schema.safeParse({ kind: 'НетТакогоТипа', name: 'Объект' }).success, false);
    assert.strictEqual(schema.safeParse({ name: 'Объект' }).success, false);
  });

  test('registerAllAddTools регистрирует все дочерние tools из CHILD_ADD_TOOLS', () => {
    const server = createMockServer();
    const ctx = createRegistrationContext();
    registerAllAddTools(server as never, ctx);

    for (const name of EXPECTED_CHILD_TOOLS) {
      assert.ok(server.tools.has(name), `должен быть зарегистрирован ${name}`);
    }
  });

  test('ПАРИТЕТ: каждый зарегистрированный add-tool есть в EXTENSION_MCP_TOOLS, старых root-имён нет, #356/#357 сохранены', () => {
    const server = createMockServer();
    registerAllAddTools(server as never, createRegistrationContext());

    const catalogued = new Set(EXTENSION_MCP_TOOLS.map((tool) => tool.name));
    assert.strictEqual(
      catalogued.size,
      EXTENSION_MCP_TOOLS.length,
      'имена в EXTENSION_MCP_TOOLS не должны повторяться',
    );
    const missing = [...server.tools.keys()].filter((name) => !catalogued.has(name));
    assert.deepStrictEqual(
      missing,
      [],
      `эти зарегистрированные add-tools отсутствуют в EXTENSION_MCP_TOOLS: ${missing.join(', ')}`
    );
    assert.strictEqual(EXTENSION_MCP_TOOLS.length, 83,
      'в EXTENSION_MCP_TOOLS должно быть 83 записи (45 root заменены одной onecdev_add_metadata, добавлены справка DSL #351, расширения базы #354, сборка внешнего объекта #355 и проверка платформой #430)');
    assert.ok(catalogued.has(ROOT_ADD_TOOL_NAME), 'в каталоге должна быть запись onecdev_add_metadata');
    assert.ok(catalogued.has('onecdev_get_dsl_schema'), 'в каталоге должна быть запись onecdev_get_dsl_schema');
    assert.ok(catalogued.has('onecdev_list_database_extensions'), 'в каталоге должна быть запись onecdev_list_database_extensions');
    assert.ok(catalogued.has('onecdev_build_external_object'), 'в каталоге должна быть запись onecdev_build_external_object');
    assert.ok(catalogued.has('onecdev_check_platform'), 'в каталоге должна быть запись onecdev_check_platform');
    for (const name of NEW_356_357_TOOL_NAMES) {
      assert.ok(catalogued.has(name), `в каталоге должна сохраниться запись ${name}`);
    }
    for (const oldName of OLD_ROOT_TOOL_NAMES) {
      assert.ok(!catalogued.has(oldName), `старая запись "${oldName}" должна быть удалена из EXTENSION_MCP_TOOLS`);
    }
  });

  test('onecdev_add_metadata с kind="Справочник" добавляет справочник в configRoot', async () => {
    const configRoot = createEmptyConfigRoot('onecdev-add-metadata-catalog-');
    const server = createMockServer();
    registerAllAddTools(server as never, createRegistrationContext({ configRoot }));

    const tool = server.tools.get(ROOT_ADD_TOOL_NAME);
    assert.ok(tool, `${ROOT_ADD_TOOL_NAME} должен быть зарегистрирован`);
    const result = await tool.handler({ kind: 'Справочник', name: 'Контрагенты' });
    const text = extractText(result);
    if (result.isError) {
      assert.fail(`onecdev_add_metadata вернул ошибку: ${text}`);
    }
    const parsed = JSON.parse(text) as { success: boolean; changedFiles: readonly string[]; errors: readonly string[] };
    assert.strictEqual(parsed.success, true, `success=false: ${JSON.stringify(parsed.errors)}`);
    assert.ok(fs.existsSync(path.join(configRoot, 'Catalogs', 'Контрагенты.xml')),
      'XML справочника должен быть создан');
    const configXml = fs.readFileSync(path.join(configRoot, 'Configuration.xml'), 'utf-8');
    assert.ok(configXml.includes('<Catalog>Контрагенты</Catalog>'),
      `Configuration.xml должен содержать регистрацию <Catalog>Контрагенты</Catalog>; xml=${configXml.slice(0, 300)}`);
  });

  for (const kind of ROOT_ADD_KINDS) {
    test(`onecdev_add_metadata happy-path для kind="${META_TYPES[kind].label}" (${kind})`, async () => {
      const configRoot = createEmptyConfigRoot('onecdev-add-metadata-kind-');
      const objectName = 'АудитОбъект';
      const server = createMockServer();
      registerAllAddTools(server as never, createRegistrationContext({ configRoot }));
      const tool = server.tools.get(ROOT_ADD_TOOL_NAME);
      assert.ok(tool, `${ROOT_ADD_TOOL_NAME} должен быть зарегистрирован`);

      const args: Record<string, unknown> = { kind: META_TYPES[kind].label, name: objectName };
      if (kind === 'CommonTemplate') {
        args.templateType = 'Табличный документ';
      }
      const result = await tool.handler(args);
      assert.ok(!result.isError, `kind="${kind}" вернул ошибку: ${extractText(result)}`);
      const parsed = JSON.parse(extractText(result)) as {
        success: boolean;
        changedFiles: readonly string[];
        errors: readonly string[];
      };
      assert.strictEqual(parsed.success, true, `kind="${kind}": ${JSON.stringify(parsed.errors)}`);
      assert.ok(parsed.changedFiles.length > 0, `kind="${kind}": changedFiles пуст`);

      const folder = META_TYPES[kind].folder;
      assert.ok(folder, `у "${kind}" должен быть folder`);
      const xmlPath = path.join(configRoot, folder, `${objectName}.xml`);
      assert.ok(fs.existsSync(xmlPath), `kind="${kind}": XML ${xmlPath} должен быть создан`);
      assert.ok(parsed.changedFiles.includes(xmlPath), `kind="${kind}": changedFiles без XML объекта`);
      const xml = fs.readFileSync(xmlPath, 'utf-8');
      assert.ok(xml.includes(`<${kind} uuid=`), `kind="${kind}": XML должен содержать корневой тег <${kind}>`);
      assert.ok(xml.includes(`<Name>${objectName}</Name>`), `kind="${kind}": XML должен содержать <Name>`);

      const configXmlPath = path.join(configRoot, 'Configuration.xml');
      assert.ok(parsed.changedFiles.includes(configXmlPath), `kind="${kind}": changedFiles без Configuration.xml`);
      const configXml = fs.readFileSync(configXmlPath, 'utf-8');
      assert.ok(
        configXml.includes(`<${kind}>${objectName}</${kind}>`),
        `kind="${kind}": Configuration.xml должен содержать регистрацию <${kind}>${objectName}</${kind}>`,
      );

      const expectedExtraFiles: Partial<Record<MetaKind, readonly string[]>> = {
        CommonTemplate: [path.join('CommonTemplates', objectName, 'Ext', 'Template.xml')],
        Role: [path.join('Roles', objectName, 'Ext', 'Rights.xml')],
        BusinessProcess: [
          path.join('BusinessProcesses', objectName, 'Ext', 'ObjectModule.bsl'),
          path.join('BusinessProcesses', objectName, 'Ext', 'Flowchart.xml'),
        ],
        CommonForm: [path.join('CommonForms', objectName, 'Ext', 'Form.xml')],
      };
      for (const relative of expectedExtraFiles[kind] ?? []) {
        const fullPath = path.join(configRoot, relative);
        assert.ok(fs.existsSync(fullPath), `kind="${kind}": ожидался файл ${relative}`);
        assert.ok(parsed.changedFiles.includes(fullPath), `kind="${kind}": changedFiles без ${relative}`);
      }
      if (kind === 'CommonTemplate') {
        assert.ok(xml.includes('<TemplateType>SpreadsheetDocument</TemplateType>'),
          'CommonTemplate с templateType="Табличный документ" должен записать SpreadsheetDocument');
      }
      if (kind === 'Subsystem') {
        assert.ok(xml.includes('<ChildObjects/>'), 'подсистема должна содержать <ChildObjects/>');
      }
    });
  }

  test('onecdev_add_metadata: неизвестный kind в handler напрямую — ошибка со списком допустимых', async () => {
    const server = createMockServer();
    registerAllAddTools(server as never, createRegistrationContext());
    const tool = server.tools.get(ROOT_ADD_TOOL_NAME);
    assert.ok(tool);
    const result = await tool.handler({ kind: 'НетТакогоТипа', name: 'Объект' });
    assert.strictEqual(result.isError, true);
    const text = extractText(result);
    assert.ok(text.includes('НетТакогоТипа'), `ожидалось имя неизвестного kind, получено: ${text}`);
    assert.ok(text.includes('Допустимы'), `ожидался список допустимых, получено: ${text}`);
    assert.ok(text.includes(META_TYPES.Catalog.label), `в списке должен быть Справочник, получено: ${text}`);
  });

  test('onecdev_add_metadata: неизвестная configuration — ошибка с доступными конфигурациями', async () => {
    const configRoot = createEmptyConfigRoot('onecdev-add-metadata-bad-config-');
    const server = createMockServer();
    registerAllAddTools(server as never, createRegistrationContext({ configRoot }));
    const tool = server.tools.get(ROOT_ADD_TOOL_NAME);
    assert.ok(tool);
    const result = await tool.handler({
      kind: 'Справочник',
      name: 'Объект',
      configuration: 'НетТакойКонфигурации',
    });
    assert.strictEqual(result.isError, true);
    const text = extractText(result);
    assert.ok(text.includes('не найдена'), `ожидалось сообщение «не найдена», получено: ${text}`);
    assert.ok(text.includes(path.basename(configRoot)), `ожидались доступные конфигурации, получено: ${text}`);
  });

  test('onecdev_add_metadata: несколько корней без configuration — ошибка выбора configuration', async () => {
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-add-metadata-root-a-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-add-metadata-root-b-'));
    const server = createMockServer();
    registerAllAddTools(server as never, createRegistrationContext({ roots: [rootA, rootB] }));
    const tool = server.tools.get(ROOT_ADD_TOOL_NAME);
    assert.ok(tool);
    const result = await tool.handler({ kind: 'Справочник', name: 'Объект' });
    assert.strictEqual(result.isError, true);
    const text = extractText(result);
    assert.ok(text.includes('Укажите configuration'), `ожидалось требование configuration, получено: ${text}`);
    assert.ok(text.includes(path.basename(rootA)), `в ошибке нет первого корня, получено: ${text}`);
    assert.ok(text.includes(path.basename(rootB)), `в ошибке нет второго корня, получено: ${text}`);
  });

  test('onecdev_add_metadata: невалидное имя возвращает success:false с ошибкой валидации', async () => {
    const configRoot = createEmptyConfigRoot('onecdev-add-metadata-bad-name-');
    const server = createMockServer();
    registerAllAddTools(server as never, createRegistrationContext({ configRoot }));
    const tool = server.tools.get(ROOT_ADD_TOOL_NAME);
    assert.ok(tool);
    const result = await tool.handler({ kind: 'Справочник', name: '1Некорректное' });
    assert.ok(!result.isError, 'валидация имени возвращает результат, а не ошибку транспорта');
    const parsed = JSON.parse(extractText(result)) as { success: boolean; errors: readonly string[] };
    assert.strictEqual(parsed.success, false);
    assert.ok(
      parsed.errors.some((error) => error.includes('Имя должно начинаться с буквы')),
      `ожидалась ошибка валидации имени, получено: ${JSON.stringify(parsed.errors)}`,
    );
    assert.ok(!fs.existsSync(path.join(configRoot, 'Catalogs', '1Некорректное.xml')));
  });

  test('onecdev_add_metadata: afterMutation вызывается при успехе и не вызывается при success:false', async () => {
    const configRoot = createEmptyConfigRoot('onecdev-add-metadata-after-');
    const afterCalls: (readonly string[])[] = [];
    const server = createMockServer();
    registerAllAddTools(server as never, createRegistrationContext({
      configRoot,
      afterMutation: (changedFiles) => afterCalls.push(changedFiles),
    }));
    const tool = server.tools.get(ROOT_ADD_TOOL_NAME);
    assert.ok(tool);

    const success = await tool.handler({ kind: 'Справочник', name: 'Контрагенты' });
    assertOk(success);
    assert.strictEqual(afterCalls.length, 1, 'afterMutation должен вызваться при успехе');
    assert.ok(afterCalls[0].length > 0, 'afterMutation должен получить непустой changedFiles');

    const failure = await tool.handler({ kind: 'Справочник', name: '1Некорректное' });
    const parsed = JSON.parse(extractText(failure)) as { success: boolean };
    assert.strictEqual(parsed.success, false);
    assert.strictEqual(afterCalls.length, 1, 'afterMutation не должен вызываться при success:false');
  });

  test('onecdev_add_attribute добавляет реквизит к справочнику', async () => {
    const configRoot = createEmptyConfigRoot('onecdev-add-attribute-');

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
    const configRoot = createEmptyConfigRoot('onecdev-add-column-');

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

  test('golden: title add-tools в винительном падеже', () => {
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
    assert.strictEqual(server.tools.size, 1 + Object.keys(expectedChildTitles).length);

    const rootTool = server.tools.get(ROOT_ADD_TOOL_NAME);
    assert.ok(rootTool, `нет tool ${ROOT_ADD_TOOL_NAME}`);
    assert.strictEqual(rootTool.title, 'Добавить корневой объект метаданных');

    for (const [name, title] of Object.entries(expectedChildTitles)) {
      const tool = server.tools.get(name);
      assert.ok(tool, `нет tool ${name}`);
      assert.strictEqual(tool.title, title, `${name}: title`);
      assert.ok(!tool.description.includes('Добавляет подсистема'), `${name}: грамматика описания`);
    }
    assert.strictEqual(getMetaAccusativeLabel('Subsystem'), 'подсистему');
    assert.strictEqual(getMetaAccusativeLabel('EventSubscription'), 'подписку на события');
    assert.strictEqual(getMetaAccusativeLabel('Attribute'), 'реквизит', 'фолбэк без accusativeLabel');
  });

  test('golden: схема add-tools содержит общие свойства создания и type только у типизированных', () => {
    const server = createMockServer();
    registerAllAddTools(server as never, createRegistrationContext());

    const rootTool = server.tools.get(ROOT_ADD_TOOL_NAME);
    assert.ok(rootTool, `нет root tool ${ROOT_ADD_TOOL_NAME}`);
    assert.deepStrictEqual(schemaShapeSignature(rootTool.inputSchema), {
      kind: false,
      name: false,
      configuration: true,
      templateType: true,
      synonym: true,
      comment: true,
      properties: true,
      type: true,
    });
    assert.deepStrictEqual(
      [...TYPED_ROOT_ADD_KINDS].sort(),
      ['CommonAttribute', 'Constant', 'DefinedType', 'SessionParameter'],
    );
    assert.deepStrictEqual(
      [...TYPED_CHILD_ADD_TAGS].sort(),
      ['AddressingAttribute', 'Attribute', 'Column', 'Dimension', 'Resource'],
    );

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
      if (TYPED_CHILD_ADD_TAGS.has(descriptor.childTag)) {
        expected.type = true;
      }
      assert.deepStrictEqual(schemaShapeSignature(tool.inputSchema), expected, `${tool.name}: схема`);
    }
  });

  test('onecdev_add_metadata применяет synonym, comment и properties при создании', async () => {
    const configRoot = createEmptyConfigRoot('onecdev-add-props-');
    const server = createMockServer();
    registerAllAddTools(server as never, createRegistrationContext({ configRoot }));
    const tool = server.tools.get(ROOT_ADD_TOOL_NAME);
    assert.ok(tool);

    const result = await tool.handler({
      kind: 'Справочник',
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
    assert.ok(xml.includes('<Comment>Создан одним вызовом</Comment>'), 'комментарий записан простой строкой');
    assert.ok(!/<Comment>\s*<v8:item/.test(xml), 'комментарий не локализуется');
    assert.ok(xml.includes('<CheckUnique>false</CheckUnique>'), 'свойство CheckUnique записано');
  });

  test('onecdev_add_attribute принимает synonym, comment и type', async () => {
    const configRoot = createEmptyConfigRoot('onecdev-add-attribute-props-');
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
    assert.ok(xml.includes('<Comment>Числовой реквизит</Comment>'), 'комментарий реквизита записан простой строкой');
    assert.ok(!/<Comment>\s*<v8:item/.test(xml), 'комментарий реквизита не локализуется');
    assert.ok(xml.includes('<v8:Type>xs:decimal</v8:Type>'), 'тип реквизита изменён');
    assert.ok(xml.includes('<v8:Digits>10</v8:Digits>'));
    assert.ok(xml.includes('<v8:FractionDigits>2</v8:FractionDigits>'));
  });

  test('onecdev_add_metadata принимает type для типизированного kind (Константа)', async () => {
    const configRoot = createEmptyConfigRoot('onecdev-add-constant-type-');
    const server = createMockServer();
    registerAllAddTools(server as never, createRegistrationContext({ configRoot }));
    const tool = server.tools.get(ROOT_ADD_TOOL_NAME);
    assert.ok(tool);

    const result = await tool.handler({ kind: 'Константа', name: 'Валюта', type: 'Число' });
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
    const configRoot = createEmptyConfigRoot('onecdev-add-props-fail-');
    const creator = new MetadataXmlCreator();
    assert.strictEqual(creator.addRootObject({ configRoot, kind: 'Catalog', name: 'Контрагенты' }).success, true);
    const catalogXmlPath = path.join(configRoot, 'Catalogs', 'Контрагенты.xml');
    const catalogNode = createObjectNode('Контрагенты', 'Catalog', catalogXmlPath);
    const server = createMockServer();
    registerAllAddTools(server as never, createRegistrationContext({
      configRoot,
      nodes: { 'Справочники.Контрагенты': catalogNode },
    }));

    const rootTool = server.tools.get(ROOT_ADD_TOOL_NAME);
    assert.ok(rootTool);
    const badProperty = await rootTool.handler({
      kind: 'Справочник',
      name: 'Партнёры',
      synonym: 'Партнёры',
      properties: { НесуществующееСвойство: 1 },
    });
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

    const attributeTool = server.tools.get('onecdev_add_attribute');
    assert.ok(attributeTool);
    const badType = await attributeTool.handler({
      path: 'Справочники.Контрагенты',
      name: 'ПлохойТип',
      type: 'ТакогоТипаНет',
    });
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
    const configRoot = createEmptyConfigRoot('onecdev-add-props-invalid-');
    const server = createMockServer();
    registerAllAddTools(server as never, createRegistrationContext({ configRoot }));
    const tool = server.tools.get(ROOT_ADD_TOOL_NAME);
    assert.ok(tool);

    const cases: readonly [Record<string, unknown>, RegExp, string][] = [
      [{ kind: 'Перечисление', name: 'НедопустимыеСвойства', properties: 'не-объект' }, /properties/i, 'НедопустимыеСвойства'],
      [{ kind: 'Перечисление', name: 'СвойстваNull', properties: null }, /properties/i, 'СвойстваNull'],
      [{ kind: 'Перечисление', name: 'СвойстваМассив', properties: [] }, /properties/i, 'СвойстваМассив'],
      [{ kind: 'Перечисление', name: 'НедопустимыйСиноним', synonym: 42 }, /synonym/i, 'НедопустимыйСиноним'],
      [{ kind: 'Перечисление', name: 'НедопустимыйКомментарий', comment: 42 }, /comment/i, 'НедопустимыйКомментарий'],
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

  test('templateType: onecdev_add_metadata (kind="Общий макет") принимает канонические имена, подписи и алиасы', async () => {
    const configRoot = createEmptyConfigRoot('onecdev-add-metadata-template-types-');
    const server = createMockServer();
    registerAllAddTools(server as never, createRegistrationContext({ configRoot }));
    const tool = server.tools.get(ROOT_ADD_TOOL_NAME);
    assert.ok(tool);

    let index = 0;
    for (const [input, expected] of TEMPLATE_TYPE_CASES) {
      index += 1;
      const name = `МакетТип${String(index)}`;
      const result = await tool.handler({ kind: META_TYPES.CommonTemplate.label, name, templateType: input });
      assertOk(result);
      const xml = fs.readFileSync(path.join(configRoot, 'CommonTemplates', `${name}.xml`), 'utf-8');
      assert.ok(
        xml.includes(`<TemplateType>${expected}</TemplateType>`),
        `templateType="${input}" должен записать <TemplateType>${expected}</TemplateType>`,
      );
      if (expected === 'HTMLDocument') {
        assert.ok(
          fs.existsSync(path.join(configRoot, 'CommonTemplates', name, 'Ext', 'Template', 'ru.html')),
          `templateType="${input}" должен создать HTML-страницу Ext/Template/ru.html`,
        );
      }
    }
  });

  test('templateType: onecdev_add_template принимает канонические имена, подписи и алиасы', async () => {
    const configRoot = createEmptyConfigRoot('onecdev-add-template-template-types-');
    const creator = new MetadataXmlCreator();
    assert.strictEqual(creator.addRootObject({ configRoot, kind: 'Catalog', name: 'Контрагенты' }).success, true);
    const catalogXmlPath = path.join(configRoot, 'Catalogs', 'Контрагенты.xml');
    const catalogNode = createObjectNode('Контрагенты', 'Catalog', catalogXmlPath);
    const server = createMockServer();
    registerAllAddTools(server as never, createRegistrationContext({
      configRoot,
      nodes: { 'Справочники.Контрагенты': catalogNode },
    }));
    const tool = server.tools.get('onecdev_add_template');
    assert.ok(tool);

    let index = 0;
    for (const [input, expected] of TEMPLATE_TYPE_CASES) {
      index += 1;
      const name = `МакетТип${String(index)}`;
      const result = await tool.handler({ path: 'Справочники.Контрагенты', name, templateType: input });
      assertOk(result);
      const templateXmlPath = path.join(configRoot, 'Catalogs', 'Контрагенты', 'Templates', `${name}.xml`);
      const xml = fs.readFileSync(templateXmlPath, 'utf-8');
      assert.ok(
        xml.includes(`<TemplateType>${expected}</TemplateType>`),
        `templateType="${input}" должен записать <TemplateType>${expected}</TemplateType>`,
      );
      if (expected === 'HTMLDocument') {
        assert.ok(
          fs.existsSync(path.join(configRoot, 'Catalogs', 'Контрагенты', 'Templates', name, 'Ext', 'Template', 'ru.html')),
          `templateType="${input}" должен создать HTML-страницу Ext/Template/ru.html`,
        );
      }
    }
  });

  test('templateType: неизвестный тип отклоняется с актуальным перечнем допустимых (add_metadata и add_template)', async () => {
    const expectedError = `Неподдерживаемый тип макета "НеизвестныйТип". Допустимы: ${TEMPLATE_TYPE_ALLOWED_TEXT}`;

    const configRoot = createEmptyConfigRoot('onecdev-template-type-unknown-');
    const creator = new MetadataXmlCreator();
    assert.strictEqual(creator.addRootObject({ configRoot, kind: 'Catalog', name: 'Контрагенты' }).success, true);
    const catalogXmlPath = path.join(configRoot, 'Catalogs', 'Контрагенты.xml');
    const catalogNode = createObjectNode('Контрагенты', 'Catalog', catalogXmlPath);
    const server = createMockServer();
    registerAllAddTools(server as never, createRegistrationContext({
      configRoot,
      nodes: { 'Справочники.Контрагенты': catalogNode },
    }));

    const rootTool = server.tools.get(ROOT_ADD_TOOL_NAME);
    assert.ok(rootTool);
    const rootResult = await rootTool.handler({
      kind: META_TYPES.CommonTemplate.label,
      name: 'ПлохойМакет',
      templateType: 'НеизвестныйТип',
    });
    assert.strictEqual(rootResult.isError, true, 'add_metadata должен вернуть ошибку типа макета');
    assert.strictEqual(extractText(rootResult), expectedError);
    assert.ok(
      !fs.existsSync(path.join(configRoot, 'CommonTemplates', 'ПлохойМакет.xml')),
      'общий макет с неизвестным типом не должен создаваться',
    );

    const templateTool = server.tools.get('onecdev_add_template');
    assert.ok(templateTool);
    const templateResult = await templateTool.handler({
      path: 'Справочники.Контрагенты',
      name: 'ПлохойМакет',
      templateType: 'НеизвестныйТип',
    });
    assert.strictEqual(templateResult.isError, true, 'add_template должен вернуть ошибку типа макета');
    assert.strictEqual(extractText(templateResult), expectedError);
    assert.ok(
      !fs.existsSync(path.join(configRoot, 'Catalogs', 'Контрагенты', 'Templates', 'ПлохойМакет.xml')),
      'макет с неизвестным типом не должен создаваться',
    );
  });
});

// ─── Утилиты тестов ───────────────────────────────────────────────────────

function createEmptyConfigRoot(prefix: string): string {
  const configRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), buildEmptyConfigXml(), 'utf-8');
  return configRoot;
}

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
  readonly roots?: readonly string[];
  readonly nodes?: Readonly<Record<string, MetadataNode>>;
  readonly afterMutation?: (changedFiles: readonly string[]) => void;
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
    afterMutation: options.afterMutation ?? (() => {
      // В тестах пост-мутация неважна — refresh tree и т.п. не вызываем.
    }),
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
  const roots = options.roots ?? (options.configRoot ? [options.configRoot] : []);
  const overview: { mainConfigurations: McpConfigurationOverview[]; extensions: McpConfigurationOverview[] } = {
    mainConfigurations: roots.map((rootPath) => ({
      configuration: path.basename(rootPath),
      rootPath,
      configXmlPath: path.join(rootPath, 'Configuration.xml'),
      kind: 'cf',
      name: path.basename(rootPath),
      synonym: '',
      version: '',
      namePrefix: '',
      objectCounts: [],
    })),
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
