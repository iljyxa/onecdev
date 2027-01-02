/**
 * Бюджет каталога MCP-инструментов (#352), финальные предохранители (этап 4).
 *
 * Этап 1 зафиксировал baseline «до» консолидации на реальном `@modelcontextprotocol/sdk`
 * (`McpServer` + `InMemoryTransport` + `Client`): 142 инструмента = 72 прямых +
 * 45 корневых add-tools + 11 дочерних add-tools + 14 debug:
 * `jsonBytes = 122 912`, `totalDescriptionChars = 32 684`, `maxDescriptionChars = 1 224`.
 * Issue #352 упоминает ~283 КБ — вероятно, pretty-вывод/HTTP-конверт; тест фиксирует
 * компактную сериализацию `Buffer.byteLength(JSON.stringify(await client.listTools()), 'utf8')`.
 *
 * Этап 2 объединил 45 корневых add-tools в один `onecdev_add_metadata`:
 * 98 инструментов = 72 прямых + 1 корневой add + 11 дочерних add + 14 debug.
 * Промежуточный факт этапа 2: `jsonBytes = 90 636`,
 * `totalDescriptionChars = 23 068`, `maxDescriptionChars = 1 224`.
 *
 * Этап 3 сжал описания и вынес общие правила в guide-ресурс (ресурс и
 * `instructions` не входят в `tools/list`); после статической подсказки путей
 * записи (без путей корней workspace) фактический результат этапа 4:
 * 98 инструментов, `jsonBytes = 72 248`, `totalDescriptionChars = 12 961`,
 * `maxDescriptionChars = 299`.
 *
 * #351 добавил 99-й инструмент `onecdev_get_dsl_schema` и компактные JSON
 * Schema DSL в `definition`/`value` (полные схемы с описаниями отдаёт
 * `onecdev_get_dsl_schema`); фактический результат: 99 инструментов,
 * `jsonBytes = 79 595`, `totalDescriptionChars = 14 026`,
 * `maxDescriptionChars = 293`.
 *
 * #354 и #355 добавили инструменты `onecdev_list_database_extensions` и
 * `onecdev_build_external_object`; подсказка о путях записи сокращена, чтобы
 * уложиться в прежний лимит: 101 инструмент,
 * `jsonBytes = 79 960`, `totalDescriptionChars = 13 787`,
 * `maxDescriptionChars = 293`.
 *
 * #430 добавил `onecdev_check_platform`; описания сокращены, чтобы остаться
 * в прежнем бюджете: 102 инструмента, `jsonBytes = 79 750`,
 * `totalDescriptionChars = 13 434`, `maxDescriptionChars = 233`.
 *
 * Жёсткий финальный бюджет этапа 4: `jsonBytes <= 80 000`,
 * сумма описаний `<= 18 000`, одно описание `<= 300` символов, count = 102.
 */
import * as assert from 'assert';
import { MCP_GUIDE_RESOURCE_URI, MCP_SERVER_INSTRUCTIONS } from '../../infra/mcp/McpToolGuide';
import { META_TYPES } from '../../domain/MetaTypes';
import { ROOT_ADD_KINDS } from '../../ui/mcp/McpAddToolsRegistration';
import {
  measureToolsList,
  type ToolsListMeasurement,
} from './support/mcpToolsCatalogBaseline';

/**
 * Зафиксированные числа baseline на HEAD d955f65 (до консолидации #352),
 * измеренные `measureToolsList()` на `@modelcontextprotocol/sdk` 1.x.
 */
const BASELINE_TOOL_COUNT = 142;
const BASELINE_TOOLS_LIST_BYTES = 122_912;
const BASELINE_TOTAL_DESCRIPTION_CHARS = 32_684;
const BASELINE_MAX_DESCRIPTION_CHARS = 1_224;

/** Промежуточный факт этапа 2: 45 корневых add-tools заменены на один `onecdev_add_metadata`. */
const STAGE_2_FACT = {
  toolCount: 98,
  jsonBytes: 90_636,
  totalDescriptionChars: 23_068,
  maxDescriptionChars: 1_224,
} as const;

/** Ожидаемый итог этапа 3/4 + #351 + #354 + #355 + #430 (сжатие описаний + guide-ресурс + DSL + расширения базы + сборка EPF/ERF + проверка платформой). */
const FINAL_FACT = {
  toolCount: 102,
  jsonBytes: 79_750,
  totalDescriptionChars: 13_434,
  maxDescriptionChars: 233,
} as const;

/** Финальные жёсткие пороги каталога. */
const EXPECTED_TOOL_COUNT = 102;
const MAX_TOOLS_LIST_BYTES = 80_000;
const MAX_TOTAL_DESCRIPTION_CHARS = 18_000;
const MAX_DESCRIPTION_CHARS = 300;

/** 45 корневых `onecdev_add_*`, удалённых на этапе 2. */
const OLD_ROOT_ADD_TOOL_NAMES = [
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

/** Инструменты #356/#357/#354/#355/#430, входящие в общий бюджет каталога. */
const NEW_TOOL_NAMES = [
  'onecdev_get_environment',
  'onecdev_set_environment',
  'onecdev_set_db_password',
  'onecdev_list_metadata_files',
  'onecdev_read_metadata_file',
  'onecdev_list_database_extensions',
  'onecdev_build_external_object',
  'onecdev_check_platform',
] as const;

suite('MCP tools/list — бюджет каталога (#352, этап 4)', () => {
  let measurement: ToolsListMeasurement;

  suiteSetup(async function () {
    this.timeout(60_000);
    measurement = await measureToolsList();
  });

  test('этап 4 + #351 + #354 + #355 + #430: 102 инструмента и финальный бюджет 80 КБ / 18 000 / 300', () => {
    assert.strictEqual(
      EXPECTED_TOOL_COUNT,
      FINAL_FACT.toolCount,
      'итоговый count в ожиданиях и зафиксированном факте должен совпадать',
    );
    assert.strictEqual(
      measurement.toolCount,
      EXPECTED_TOOL_COUNT,
      `${String(EXPECTED_TOOL_COUNT)} инструментов после этапа 2, #351, #354, #355 и #430 ` +
      `(76 прямых + 1 корневой add + 11 дочерних add + 14 debug), ` +
      `фактически ${String(measurement.toolCount)}`,
    );
    assert.ok(measurement.jsonBytes > 0, 'сериализованный tools/list должен быть непустым');
    assert.ok(
      measurement.jsonBytes <= MAX_TOOLS_LIST_BYTES,
      `tools/list должен укладываться в ${String(MAX_TOOLS_LIST_BYTES)} байт ` +
      `(baseline ${String(BASELINE_TOOLS_LIST_BYTES)}), фактически ${String(measurement.jsonBytes)}`,
    );
    assert.ok(
      measurement.totalDescriptionChars <= MAX_TOTAL_DESCRIPTION_CHARS,
      `сумма описаний должна быть не больше ${String(MAX_TOTAL_DESCRIPTION_CHARS)} символов ` +
      `(baseline ${String(BASELINE_TOTAL_DESCRIPTION_CHARS)}), фактически ${String(measurement.totalDescriptionChars)}`,
    );
    assert.ok(
      measurement.maxDescriptionChars <= MAX_DESCRIPTION_CHARS,
      `описание одного tool должно быть не длиннее ${String(MAX_DESCRIPTION_CHARS)} символов ` +
      `(baseline ${String(BASELINE_MAX_DESCRIPTION_CHARS)}), фактически ${String(measurement.maxDescriptionChars)}`,
    );
    for (const tool of measurement.tools) {
      assert.ok(tool.description.trim().length > 0, `пустое description у "${tool.name}"`);
    }

    const topFive = [...measurement.tools]
      .sort((left, right) => right.description.length - left.description.length)
      .slice(0, 5)
      .map((tool) => `${tool.name}=${String(tool.description.length)}`)
      .join(', ');
    console.log(
      `[mcpToolsListBudget] baseline этапа 1: toolCount=${String(BASELINE_TOOL_COUNT)}, ` +
      `jsonBytes=${String(BASELINE_TOOLS_LIST_BYTES)}, ` +
      `totalDescriptionChars=${String(BASELINE_TOTAL_DESCRIPTION_CHARS)}, ` +
      `maxDescriptionChars=${String(BASELINE_MAX_DESCRIPTION_CHARS)}; ` +
      `этап 2: ${JSON.stringify(STAGE_2_FACT)}; ` +
      `этап 3/4 (ожидалось ${JSON.stringify(FINAL_FACT)}): ` +
      `toolCount=${String(measurement.toolCount)}, ` +
      `jsonBytes=${String(measurement.jsonBytes)}, ` +
      `totalDescriptionChars=${String(measurement.totalDescriptionChars)}, ` +
      `maxDescriptionChars=${String(measurement.maxDescriptionChars)}; ` +
      `топ-5: ${topFive}`,
    );
  });

  test('имена уникальны, 45 старых root-tools удалены, add_metadata и #356/#357/#354/#355/#430 присутствуют', () => {
    const names = measurement.tools.map((tool) => tool.name);
    assert.strictEqual(
      new Set(names).size,
      names.length,
      'имена инструментов в tools/list не должны повторяться',
    );
    assert.strictEqual(
      OLD_ROOT_ADD_TOOL_NAMES.length,
      45,
      'перечень старых корневых add-tools должен содержать ровно 45 имён',
    );
    assert.strictEqual(
      new Set(OLD_ROOT_ADD_TOOL_NAMES).size,
      45,
      'перечень старых корневых add-tools не должен содержать дублей',
    );
    for (const name of OLD_ROOT_ADD_TOOL_NAMES) {
      assert.ok(name.startsWith('onecdev_add_'), `неожиданное имя удалённого tool "${name}"`);
      assert.ok(!names.includes(name), `удалённый корневой tool "${name}" не должен быть в каталоге`);
    }
    for (const name of ['onecdev_add_metadata', ...NEW_TOOL_NAMES]) {
      assert.ok(names.includes(name), `в каталоге должен присутствовать инструмент "${name}"`);
    }
  });

  test('onecdev_add_metadata: enum kind содержит все 45 значений ROOT_ADD_KINDS и совпадает с META_TYPES', () => {
    const addMetadata = measurement.tools.find((tool) => tool.name === 'onecdev_add_metadata');
    assert.ok(addMetadata, 'onecdev_add_metadata должен быть в каталоге');
    assert.ok(addMetadata.inputSchema, 'у onecdev_add_metadata должна быть inputSchema');
    const schema = addMetadata.inputSchema as {
      readonly required?: readonly string[];
      readonly properties?: { readonly kind?: { readonly enum?: unknown } };
    };
    const enumValues = schema.properties?.kind?.enum;
    assert.ok(Array.isArray(enumValues), 'inputSchema.properties.kind.enum должен быть массивом');
    const expected = ROOT_ADD_KINDS.map((kind) => META_TYPES[kind].label);
    assert.strictEqual(expected.length, 45);
    assert.strictEqual(new Set(enumValues).size, 45, 'значения enum kind должны быть уникальны');
    assert.deepStrictEqual(enumValues, expected);
    assert.ok(
      Array.isArray(schema.required) && schema.required.includes('kind') && schema.required.includes('name'),
      'kind и name должны быть обязательными в inputSchema onecdev_add_metadata',
    );
  });

  test('tools/list детерминирован; guide-ресурс и instructions не входят в каталог и не увеличивают jsonBytes', async function () {
    this.timeout(60_000);
    const repeated = await measureToolsList();
    assert.strictEqual(repeated.toolCount, measurement.toolCount, 'повторный замер: число инструментов');
    assert.strictEqual(repeated.jsonBytes, measurement.jsonBytes, 'повторный замер: jsonBytes');
    assert.strictEqual(
      repeated.totalDescriptionChars,
      measurement.totalDescriptionChars,
      'повторный замер: сумма описаний',
    );
    assert.strictEqual(
      repeated.maxDescriptionChars,
      measurement.maxDescriptionChars,
      'повторный замер: максимум описания',
    );
    assert.deepStrictEqual(repeated.tools, measurement.tools, 'повторный вызов tools/list должен совпадать');

    const withGuide = await measureToolsList({ withGuide: true });
    assert.strictEqual(
      withGuide.toolCount,
      measurement.toolCount,
      'guide-ресурс и instructions не должны добавлять инструменты в tools/list',
    );
    assert.strictEqual(
      withGuide.jsonBytes,
      measurement.jsonBytes,
      'guide-ресурс и instructions не должны увеличивать jsonBytes tools/list',
    );
    assert.strictEqual(withGuide.totalDescriptionChars, measurement.totalDescriptionChars);
    assert.strictEqual(withGuide.maxDescriptionChars, measurement.maxDescriptionChars);
    assert.deepStrictEqual(
      withGuide.tools,
      measurement.tools,
      'состав tools/list с guide-ресурсом и instructions должен совпадать',
    );

    const names = withGuide.tools.map((tool) => tool.name);
    assert.ok(!names.includes(MCP_GUIDE_RESOURCE_URI), 'URI guide-ресурса не должен быть именем tool');
    assert.ok(!names.includes('onecdev-guide'), 'имя guide-ресурса не должно быть именем tool');
    const serializedTools = JSON.stringify(withGuide.tools);
    assert.ok(
      !serializedTools.includes(MCP_GUIDE_RESOURCE_URI),
      'guide-ресурс не должен попадать в сериализованный tools/list',
    );
    assert.ok(
      !serializedTools.includes(MCP_SERVER_INSTRUCTIONS),
      'instructions не должны попадать в сериализованный tools/list',
    );
  });
});
