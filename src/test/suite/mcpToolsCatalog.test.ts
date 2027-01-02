/**
 * CHARACTERIZATION/GOLDEN-тест для `V8McpServer.registerTools` перед
 * декомпозицией God-класса (`src/ui/mcp/V8McpServer.ts`, ~2182 строки) на
 * `src/ui/mcp/registration/*` по образцу уже вынесенного
 * `McpAddToolsRegistration.ts` (тот декомпозирован раньше и уже застрахован
 * `mcpAddTools.test.ts` — дублировать его каталог здесь не нужно).
 *
 * Это НЕ тест новой функциональности — рефакторинг чисто косметический,
 * поэтому тест обязан быть ЗЕЛЁНЫМ на текущем HEAD. Его смысл — стать
 * ловушкой регресса: любое случайное изменение состава/схемы/текста
 * инструментов или пост-мутационного гейта при дроблении файла должно
 * провалить именно этот тест.
 *
 * Зафиксировано:
 *  1) Полный каталог из 76 прямых tool, регистрируемых через
 *     `registerTools` (`server.registerTool(...)` в V8McpServer.ts и registration/*),
 *     включая 5 инструментов #356/#357 и справку DSL #351. Для каждого — имя, title, description
 *     (построчно, дословно; после сжатия описаний #352) и набор ключей
 *     inputSchema с их опциональностью. Было 59 на момент снятия эталона;
 *     +2 — пакетные onecdev_dump_all_cfe/onecdev_load_all_cfe (новая
 *     функциональность, а не дробление: см. cfeBatch*.test.ts); +1 —
 *     onecdev_repository_history (#117); ещё четыре операции хранилища добавлены в #191;
 *     +1 — onecdev_repository_commit (#353); +3 — окружение проекта (#356);
 *     +2 — файлы исходных метаданных (#357); +1 — onecdev_get_dsl_schema (#351);
 *     +1 — onecdev_list_database_extensions (#354); +1 — onecdev_build_external_object (#355).
 *     Отдельно вызываемые `registerAllAddTools` (1 корневой `onecdev_add_metadata`
 *     + 11 дочерних = 12 tools) сюда не входят — они уже застрахованы
 *     `mcpAddTools.test.ts` как самостоятельный декомпозированный модуль.
 *  2) Инвариант единого post-mutation пути (`suppressConfigurationReloadForFiles`
 *     → `markChangedConfigurationByFiles` → `refreshCacheForFiles`/`refresh`
 *     → `refreshActionsView`) на репрезентативных tools из разных будущих
 *     доменов регистрации: метаданные (`remove_metadata`, `set_type`,
 *     `rename_metadata`), роли (`set_default_roles`), формы (`add_form`,
 *     `edit_form`), подсистемы (`edit_subsystem_content`), внешние объекты
 *     (`create_epf`), жизненный цикл (`create_configuration`).
 *     `edit_role` уже полностью покрыт `mcpServerAfterMutationGate.test.ts` —
 *     здесь не дублируется.
 *
 * Приватный `registerTools` вызывается через структурное приведение типа
 * (`as unknown`), как уже принято в `mcpServerAfterMutationGate.test.ts`.
 * Мутационные сценарии используют реальные временные каталоги и реальные
 * сервисы (без моков бизнес-логики) — по образцу `mcpAddTools.test.ts` и
 * `mcpSetProperties.test.ts`; мокается только сам транспортный `McpServer`
 * (внешняя недоступная в юните MCP SDK инфраструктура) и минимальный набор
 * сервисов `CommandServices`, не участвующих в проверяемом call-site.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import * as vscode from 'vscode';
import { V8McpServer } from '../../ui/mcp/V8McpServer';
import { workspaceWritePathHint } from '../../ui/mcp/registration/McpMutationGate';
import type { DebugProtocolObservation } from '../../ui/debug/DebugSessionController';
import { removePathWithRetries } from '../../infra/fs/PathRemoval';
import { ConfigurationXmlEditor } from '../../infra/xml';
import { MetadataXmlCreator } from '../../infra/xml/MetadataXmlCreator';
import { MetadataXmlRemover } from '../../infra/xml/MetadataXmlRemover';
import { FormToolsService } from '../../infra/xml/form/FormToolsService';
import { MetadataNode } from '../../ui/tree/TreeNode';
import type { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';
import type { CommandServices } from '../../ui/commands/_shared';
import { getRootLockName } from '../../infra/repository/RepositoryObjectNames';
import { createCatalogBaselineServices } from './support/mcpToolsCatalogBaseline';
import { createLockWorkspace, lockFixturePath, must } from './support/repositoryLockFixtures';

// ─── Инфраструктура мока McpServer (образец mcpAddTools.test.ts / mcpServerAfterMutationGate.test.ts) ───

interface RegisteredTool {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly handler: (args: Record<string, unknown>) => unknown;
}

interface MockMcpServer {
  readonly tools: Map<string, RegisteredTool>;
  registerTool: (
    name: string,
    config: { title: string; description: string; inputSchema: unknown },
    handler: (args: Record<string, unknown>) => unknown,
  ) => void;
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

/** Создаёт `V8McpServer` и вызывает приватный `registerTools` на mock-сервере. */
function registerAllTools(services: CommandServices): { tools: Map<string, RegisteredTool> } {
  // Доработка жизненного цикла MCP-сервера (5c) добавляет обязательные
  // projectRoot/version в конструктор — этот golden-тест бьёт по каталогу
  // tools через registerTools, само значение projectRoot/version не проверяет.
  const server = new V8McpServer(services, new ConfigurationXmlEditor(), '/tmp/onecdev-fixture', '0.0.0-test');
  const mock = createMockServer();
  (server as unknown as { registerTools(mcp: unknown): void }).registerTools(mock);
  return { tools: mock.tools };
}

/**
 * Ключи `z.object({...}).shape` вместе с флагом «поле обёрнуто в `.optional()`».
 *
 * `isOptional()` здесь не годится: в zod v4 он возвращает `true` и для
 * `z.any()`/`z.unknown()` без явного `.optional()` (эти типы в принципе
 * допускают `undefined`), что дало бы ложные срабатывания на `definition:
 * z.any()` (compile_mxl/compile_skd/edit_form) и `value: z.unknown()`
 * (set_property_by_path). Реальная обёртка `.optional()` отличается по
 * внутреннему дискриминатору схемы `def.type === 'optional'` — именно он
 * значим для дробления: агент обязан видеть один и тот же набор required/
 * optional полей независимо от того, как физически собран tool.
 */
function schemaShapeSignature(inputSchema: unknown): Record<string, boolean> {
  const shape = (inputSchema as { shape?: Record<string, { def?: { type?: string } }> }).shape;
  assert.ok(shape, 'inputSchema должен быть z.object(...) с полем shape');
  const signature: Record<string, boolean> = {};
  for (const [key, fieldSchema] of Object.entries(shape)) {
    signature[key] = fieldSchema.def?.type === 'optional';
  }
  return signature;
}

function extractText(result: unknown): string {
  const part = (result as CallToolResult).content[0];
  return part.type === 'text' ? part.text : '';
}

function isErrorResult(result: unknown): boolean {
  return (result as CallToolResult).isError === true;
}

// ─── 1. Полный каталог инструментов ────────────────────────────────────────

/**
 * Эталон построен построчно из текущего исходника `V8McpServer.ts`
 * (`server.registerTool('name', { title, description, inputSchema }, handler)`),
 * взятого дословно — намеренно хрупкая проверка: дробление файла обязано
 * сохранить каждый символ title/description и состав inputSchema.
 */
interface ExpectedTool {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly schemaKeys: Record<string, boolean>;
}

const WRITE_PATH_HINT = workspaceWritePathHint();

const EXPECTED_TOOLS: readonly ExpectedTool[] = [
  {
    name: 'onecdev_workspace_overview',
    title: 'Обзор конфигураций и расширений',
    description: "Основная конфигурация, расширения, корневые пути и счётчики объектов workspace (первый шаг ориентации).",
    schemaKeys: {},
  },
  {
    name: 'onecdev_search_metadata',
    title: 'Поиск метаданных по пути',
    description: "Поиск метаданных по части строки в путях конфигурации: query, configuration; например \"Польз\" → Справочники.Пользователи.",
    schemaKeys: { query: false, configuration: false, kind: true, limit: true },
  },
  {
    name: 'onecdev_list_metadata',
    title: 'Список метаданных по группе или объекту',
    description: "Объекты группы или дочерние элементы по каноническому parentPath/kind/group/query с ограничением числа результатов limit.",
    schemaKeys: { configuration: true, parentPath: true, kind: true, group: true, query: true, limit: true },
  },
  {
    name: 'onecdev_tree',
    title: 'Плоское дерево канонических путей',
    description: "Плоское дерево канонических путей (scope/depth/include/limit) для быстрой ориентации: Справочники.Контрагенты.ИНН, не Catalog.X.",
    schemaKeys: { configuration: true, scope: true, depth: true, include: true, limit: true },
  },
  {
    name: 'onecdev_resolve_path',
    title: 'Резолв канонического пути',
    description: "Нормализует канонический путь и проверяет узел: canonical и exists. Английские алиасы (Catalog.X) отклоняются с подсказкой канона.",
    schemaKeys: { path: false, configuration: true },
  },
  {
    name: 'onecdev_list_supported_types',
    title: 'Реестр платформенных типов',
    description: "Платформенные типы свойства по context (metadataAttribute/formAttribute/commandParameter/eventSource); ссылочные группы — при заданной configuration.",
    schemaKeys: { context: false, configuration: true },
  },
  {
    name: 'onecdev_configuration_info',
    title: 'Информация о конфигурации',
    description: "Свойства конфигурации/расширения и счётчики ChildObjects. path: Конфигурация или Расширение; mode/limit/offset.",
    schemaKeys: { path: false, configuration: true, mode: true, limit: true, offset: true },
  },
  {
    name: 'onecdev_validate_configuration',
    title: 'Валидировать конфигурацию',
    description: 'Проверяет Configuration.xml, ChildObjects, DefaultLanguage, enum-значения и XDTO-типы значений свойств объектов. path: Конфигурация или Расширение.',
    schemaKeys: { path: false, configuration: true, detailed: true, maxErrors: true },
  },
  {
    name: 'onecdev_metadata_info',
    title: 'Информация об объекте метаданных',
    description: "Структура объекта: реквизиты, ТЧ, формы, команды, макеты. path: Справочники.Контрагенты, Документы.X и т.п.",
    schemaKeys: { path: false, configuration: true, mode: true, name: true, limit: true, offset: true },
  },
  {
    name: 'onecdev_validate_metadata',
    title: 'Валидировать объект метаданных',
    description: "Проверяет XML объекта, тип, имя, UUID, дочерние элементы и файлы. path или paths (пакетно), configuration.",
    schemaKeys: { path: true, paths: true, configuration: true, detailed: true, maxErrors: true },
  },
  {
    name: 'onecdev_subsystem_info',
    title: 'Информация о подсистеме',
    description: "Свойства подсистемы, состав, дерево дочерних и CommandInterface.xml. path: Подсистема.Продажи.Розница.",
    schemaKeys: { path: false, configuration: true, mode: true, name: true, limit: true, offset: true },
  },
  {
    name: 'onecdev_validate_subsystem',
    title: 'Валидировать подсистему',
    description: "Проверяет XML подсистемы: свойства, Content, ChildObjects, файлы и CommandInterface.xml. path: Подсистема.Продажи.Розница.",
    schemaKeys: { path: false, configuration: true, detailed: true, maxErrors: true },
  },
  {
    name: 'onecdev_mxl_info',
    title: 'Информация о MXL-макете',
    description: "Области, параметры, текст и статистика MXL-макета. path: Справочники.X.Макет.Y или ОбщиеМакеты.X; withText.",
    schemaKeys: { path: false, configuration: true, withText: true, maxParams: true, limit: true, offset: true },
  },
  {
    name: 'onecdev_validate_mxl',
    title: 'Валидировать MXL-макет',
    description: 'Проверяет Template.xml табличного документа: строки, колонки, палитры, индексы (NaN/null), формулы, области. path: Справочники.X.Макет.Y или ОбщиеМакеты.X.',
    schemaKeys: { path: false, configuration: true, detailed: true, maxErrors: true },
  },
  {
    name: 'onecdev_compile_mxl',
    title: 'Скомпилировать MXL-макет',
    description: "Перезаписывает существующий MXL Template.xml из JSON DSL definition. Новый макет — onecdev_add_template с templateType=\"Табличный документ\". Схема: onecdev_get_dsl_schema(kind=\"mxl\").",
    schemaKeys: { path: false, configuration: true, definition: false },
  },
  {
    name: 'onecdev_decompile_mxl',
    title: 'Декомпилировать MXL-макет',
    description: "Возвращает редактируемый JSON DSL существующего MXL Template.xml. path: Справочники.X.Макет.Y или ОбщиеМакеты.X.",
    schemaKeys: { path: false, configuration: true },
  },
  {
    name: 'onecdev_skd_info',
    title: 'Информация о СКД',
    description: "Наборы, запросы, поля, итоги, параметры и варианты СКД по каноническому path макета (Отчеты.X.Макет.ОсновнаяСхема).",
    schemaKeys: { path: false, configuration: true, mode: true, name: true, limit: true, offset: true },
  },
  {
    name: 'onecdev_validate_skd',
    title: 'Валидировать СКД',
    description: "Проверяет Template.xml СКД: XML, дубли наборов, полей и параметров. path: Отчеты.X.Макет.ОсновнаяСхема.",
    schemaKeys: { path: false, configuration: true, detailed: true, maxErrors: true },
  },
  {
    name: 'onecdev_compile_skd',
    title: 'Скомпилировать СКД',
    description: "Перезаписывает существующую СКД Template.xml из JSON DSL definition. Новая СКД — onecdev_add_template с templateType=\"Схема компоновки данных\". Схема: onecdev_get_dsl_schema(kind=\"skd\").",
    schemaKeys: { path: false, configuration: true, definition: false },
  },
  {
    name: 'onecdev_edit_skd',
    title: 'Изменить СКД',
    description: 'Точечно правит Template.xml СКД: поля, итоги, параметры, запрос, выборку, фильтры, оформление; value и примеры — onecdev_get_dsl_schema(kind="skd-edit").',
    schemaKeys: {
      path: false, configuration: true, operation: false, value: false,
      dataSet: true, variant: true, noSelection: true,
    },
  },
  {
    name: 'onecdev_get_dsl_schema',
    title: 'Схема JSON DSL',
    description: 'JSON Schema, примеры и справка по DSL (kind).',
    schemaKeys: { kind: false },
  },
  {
    name: 'onecdev_add_help',
    title: 'Добавить встроенную справку',
    description: "Создаёт Ext/Help.xml, Ext/Help/<lang>.html и IncludeHelpInContents у форм. path: Справочники.X.",
    schemaKeys: { path: false, configuration: true, lang: true, title: true },
  },
  {
    name: 'onecdev_create_epf',
    title: 'Создать внешнюю обработку EPF',
    description: "Создаёт XML-исходники EPF: корневой XML, Ext и ObjectModule.bsl." + ' ' + WRITE_PATH_HINT,
    schemaKeys: { name: false, synonym: true, outputDir: false },
  },
  {
    name: 'onecdev_create_erf',
    title: 'Создать внешний отчёт ERF',
    description: "Создаёт XML-исходники ERF; withSkd — основную СКД." + ' ' + WRITE_PATH_HINT,
    schemaKeys: { name: false, synonym: true, outputDir: false, withSkd: true },
  },
  {
    name: 'onecdev_validate_external_object',
    title: 'Валидировать EPF/ERF XML',
    description: "Проверяет XML EPF/ERF: InternalInfo, Properties, ChildObjects, ссылки и файлы.",
    schemaKeys: { objectPath: false, detailed: true, maxErrors: true },
  },
  {
    name: 'onecdev_build_external_object',
    title: 'Собрать EPF/ERF из исходников',
    description: "Собирает .epf/.erf из XML-исходников Конфигуратором 1С; overwrite заменяет файл." + ' ' + WRITE_PATH_HINT,
    schemaKeys: { objectPath: false, outputFile: false, overwrite: true },
  },
  {
    name: 'onecdev_epf_bsp_init',
    title: 'Добавить регистрацию БСП',
    description: "Добавляет СведенияОВнешнейОбработке в ObjectModule.bsl и обработчик команды." + ' ' + WRITE_PATH_HINT,
    schemaKeys: { objectPath: false, kind: false, targets: true },
  },
  {
    name: 'onecdev_epf_bsp_add_command',
    title: 'Добавить команду БСП',
    description: "Добавляет команду БСП в СведенияОВнешнейОбработке и обработчик (серверный/клиентский/печатный)." + ' ' + WRITE_PATH_HINT,
    schemaKeys: { objectPath: false, identifier: false, commandType: true, presentation: true, formModulePath: true },
  },
  {
    name: 'onecdev_form_info',
    title: 'Информация о форме',
    description: "Структура управляемой формы: элементы, реквизиты, команды, события. path: Справочники.Контрагенты.Форма.ФормаСписка или ОбщиеФормы.X.",
    schemaKeys: { path: false, configuration: true, expand: true, limit: true, offset: true },
  },
  {
    name: 'onecdev_validate_form',
    title: 'Валидировать форму',
    description: "Проверяет Form.xml: версию, уникальность ID в пространствах нумерации (BaseForm исключается), DataPath, события, типы. path формы.",
    schemaKeys: { path: false, configuration: true, detailed: true, maxErrors: true },
  },
  {
    name: 'onecdev_add_form',
    title: 'Добавить форму',
    description: 'Создаёт управляемую форму (Forms/<Имя>.xml, Form.xml, Module.bsl) и регистрирует в ChildObjects. parentPath объекта, name; synonym и comment в дескриптор.',
    schemaKeys: {
      parentPath: false, name: false, configuration: true, purpose: true,
      synonym: true, comment: true, setDefault: true, autoFill: true,
    },
  },
  {
    name: 'onecdev_remove_form',
    title: 'Удалить форму',
    description: "Удаляет форму (каталог, Forms/<Имя>.xml, ChildObjects, DefaultForm) по path формы.",
    schemaKeys: { path: false, configuration: true },
  },
  {
    name: 'onecdev_compile_form',
    title: 'Скомпилировать форму',
    description: 'Перезаписывает Form.xml из JSON DSL definition целиком. Новую форму создавай через onecdev_add_form. JSON Schema: onecdev_get_dsl_schema(kind="form"). path существующей формы.',
    schemaKeys: { path: false, configuration: true, definition: true, fromObject: true },
  },
  {
    name: 'onecdev_edit_form',
    title: 'Изменить форму',
    description: 'Точечно добавляет элементы, реквизиты, команды и события в Form.xml (без перезаписи целиком). JSON Schema: onecdev_get_dsl_schema(kind="form-edit"). path формы.',
    schemaKeys: { path: false, configuration: true, definition: false },
  },
  {
    name: 'onecdev_compile_subsystem',
    title: 'Создать подсистему',
    description: "Создаёт XML подсистемы из JSON DSL и регистрирует в Configuration.xml или родительской. parentPath: Конфигурация/Расширение/Подсистема.X.Y.",
    schemaKeys: { parentPath: true, configuration: true, definition: false },
  },
  {
    name: 'onecdev_edit_subsystem_content',
    title: 'Изменить состав подсистемы',
    description: "Меняет Content подсистемы (add/remove) по канону: Справочники.X, Документы.X; ссылки Catalog.X отвергаются. Свойства — onecdev_get_properties. path: Подсистема.Продажи.Розница.",
    schemaKeys: { path: false, configuration: true, add: true, remove: true },
  },
  {
    name: 'onecdev_edit_command_interface',
    title: 'Изменить командный интерфейс',
    description: "Редактирует CommandInterface.xml подсистемы: hide/show/place/order/subsystem-order/group-order; createIfMissing создаёт файл. path подсистемы.",
    schemaKeys: { path: false, configuration: true, createIfMissing: true, operations: false },
  },
  {
    name: 'onecdev_validate_command_interface',
    title: 'Валидировать командный интерфейс',
    description: "Проверяет CommandInterface.xml: разделы, порядок, ссылки команд, дубли и форматы списков. path: Подсистема.Продажи.Розница.",
    schemaKeys: { path: false, configuration: true, detailed: true, maxErrors: true },
  },
  {
    name: 'onecdev_role_info',
    title: 'Информация о правах роли',
    description: "Права (allow/deny), RLS и шаблоны ограничений из Rights.xml роли. path: Роли.БазовыеПрава; showDenied.",
    schemaKeys: { path: false, configuration: true, showDenied: true, limit: true, offset: true },
  },
  {
    name: 'onecdev_validate_role',
    title: 'Валидировать роль',
    description: "Проверяет Rights.xml роли: XML, флаги, права объектов, RLS, шаблоны и регистрацию в Configuration.xml. path: Роли.БазовыеПрава.",
    schemaKeys: { path: false, configuration: true, detailed: true, maxErrors: true },
  },
  {
    name: 'onecdev_compile_role',
    title: 'Создать роль из DSL',
    description: "Создаёт Roles/<Имя>.xml и Ext/Rights.xml из JSON DSL definition, регистрирует в ChildObjects; DefaultRoles не меняет. parentPath корня: Конфигурация или Расширение.",
    schemaKeys: { parentPath: true, configuration: true, definition: false },
  },
  {
    name: 'onecdev_edit_role',
    title: 'Точечное редактирование прав роли',
    description: "Меняет Rights.xml роли операциями grant/revoke/setRls/setFlags/addTemplate/removeTemplate; объекты — именами 1С. path: Роли.БазовыеПрава.",
    schemaKeys: { path: false, configuration: true, operations: false },
  },
  {
    name: 'onecdev_list_default_roles',
    title: 'Список ролей по умолчанию',
    description: "Текущий список <DefaultRoles> из Configuration.xml. path: Конфигурация или Расширение.",
    schemaKeys: { path: false, configuration: true },
  },
  {
    name: 'onecdev_add_default_role',
    title: 'Добавить роль в DefaultRoles',
    description: "Добавляет роль в <DefaultRoles> Configuration.xml. role: имя или Role.X; path: Конфигурация или Расширение.",
    schemaKeys: { path: false, configuration: true, role: false },
  },
  {
    name: 'onecdev_remove_default_role',
    title: 'Удалить роль из DefaultRoles',
    description: "Убирает роль из <DefaultRoles> Configuration.xml. role: имя или Role.X; path: Конфигурация или Расширение.",
    schemaKeys: { path: false, configuration: true, role: false },
  },
  {
    name: 'onecdev_set_default_roles',
    title: 'Задать список DefaultRoles',
    description: "Полностью заменяет <DefaultRoles> в Configuration.xml (имена нормализуются в Role.X). path: Конфигурация или Расширение.",
    schemaKeys: { path: false, configuration: true, roles: false },
  },
  {
    name: 'onecdev_create_configuration',
    title: 'Создать пустую конфигурацию',
    description: "Создаёт scaffold CF: Configuration.xml и Languages/Русский.xml." + ' ' + WRITE_PATH_HINT,
    schemaKeys: {
      name: false, synonym: true, outputDir: false, version: true,
      vendor: true, compatibilityMode: true,
    },
  },
  {
    name: 'onecdev_create_extension',
    title: 'Создать расширение',
    description: "Создаёт scaffold CFE: Configuration.xml, язык и опционально основную роль." + ' ' + WRITE_PATH_HINT,
    schemaKeys: {
      name: false, synonym: true, namePrefix: true, outputDir: false, purpose: true,
      version: true, vendor: true, compatibilityMode: true, configPath: true, noRole: true,
    },
  },
  {
    name: 'onecdev_dump_cf',
    title: 'Выгрузить конфигурацию в CF-файл',
    description: "Выгрузка базы в .cf или .cfe (extensionName) через Конфигуратор; overwrite разрешает замену. Все расширения — onecdev_dump_all_cfe." + ' ' + WRITE_PATH_HINT,
    schemaKeys: { outputFile: false, extensionName: true, overwrite: true },
  },
  {
    name: 'onecdev_load_cf',
    title: 'Загрузить конфигурацию из CF-файла',
    description: "Загрузка .cf (или .cfe в extensionName) в базу через Конфигуратор необратима и требует confirm: true. applyToDatabase обновляет конфигурацию БД; XML проекта устаревает — выполните импорт.",
    schemaKeys: { inputFile: false, extensionName: true, confirm: false, applyToDatabase: true },
  },
  {
    name: 'onecdev_dump_all_cfe',
    title: 'Выгрузить все расширения базы в CFE-файлы',
    description: "Выгружает все расширения базы в .cfe каталога outputDir с манифестом cfe-dump.json; ошибка одного — в failed, остальные продолжаются; overwrite." + ' ' + WRITE_PATH_HINT,
    schemaKeys: { outputDir: false, overwrite: true },
  },
  {
    name: 'onecdev_load_all_cfe',
    title: 'Загрузить все расширения базы из CFE-файлов',
    description: "Загрузка .cfe из inputDir (имена по cfe-dump.json) необратима и требует confirm: true. Отказ останавливает загрузку; createMissing создаёт отсутствующие; applyToDatabase; XML проекта устаревает.",
    schemaKeys: { inputDir: false, confirm: false, createMissing: true, applyToDatabase: true },
  },
  {
    name: 'onecdev_get_properties',
    title: 'Свойства объекта по пути',
    description: "Все свойства узла (включая readonly) с enum и notes: propertyKey, title, kind, currentValue, supportedBySetProperty. Типы — list_available_types/set_type.",
    schemaKeys: { path: false, configuration: true },
  },
  {
    name: 'onecdev_set_property_by_path',
    title: 'Изменить свойство по пути',
    description: "Меняет простое свойство по каноническому path (propertyKey, value) с проверками enum/boolean/readonly; допустим путь Конфигурация/Расширение. Для DefaultRoles — onecdev_add_default_role/set_default_roles.",
    schemaKeys: { path: false, configuration: true, propertyKey: false, value: false },
  },
  {
    name: 'onecdev_set_properties',
    title: 'Пакетная смена свойств по пути',
    description: "Пакетно меняет простые свойства: properties = { propertyKey: value } из onecdev_get_properties. Типы Type/Source/CommandParameterType пропускаются — onecdev_set_type.",
    schemaKeys: { path: false, configuration: true, properties: false },
  },
  {
    name: 'onecdev_list_available_types',
    title: 'Доступные типы 1С',
    description: "Стандартные и конфигурационные типы для свойства Тип/Источник/Тип параметра команды. Перед set_type; для CFE — объекты расширения.",
    schemaKeys: { path: true, configuration: true, propertyKey: true },
  },
  {
    name: 'onecdev_set_type',
    title: 'Изменить тип объекта',
    description: "Меняет Тип/Источник/Тип параметра команды по path (propertyKey?, value/type/items, квалификаторы). Перед ссылочным типом — onecdev_list_available_types.",
    schemaKeys: {
      path: false, configuration: true, propertyKey: true, value: true, type: true, items: true,
      length: true, allowedLength: true, digits: true, fractionDigits: true, precision: true,
      allowedSign: true, dateFractions: true,
    },
  },
  {
    name: 'onecdev_rename_metadata',
    title: 'Переименовать метаданные',
    description: "Переименовывает объект или дочерний элемент по path (newName): файл, каталог, ChildObjects и ссылки. path: Справочники.Контрагенты.",
    schemaKeys: { path: false, configuration: true, newName: false },
  },
  {
    name: 'onecdev_remove_metadata',
    title: 'Удалить метаданные',
    description: "Удаляет объект или дочерний элемент через общий сервис (keepFiles?); не редактируй XML вручную. path: Справочники.Контрагенты или Справочники.X.ИНН.",
    schemaKeys: { path: false, configuration: true, keepFiles: true },
  },
  {
    name: 'onecdev_cfe_borrow',
    title: 'Заимствовать объект в расширение',
    description: "Заимствует объект, форму или дочерний элемент из CF в CFE." + ' ' + WRITE_PATH_HINT,
    schemaKeys: {
      configRoot: false, extensionRoot: false, typeName: false, objectName: false,
      formName: true, childTag: true, childName: true,
    },
  },
  {
    name: 'onecdev_cfe_patch_method',
    title: 'Добавить перехватчик метода CFE',
    description: "Создаёт/дописывает BSL-модуль расширения перехватчиком &Перед/&После/&ИзменениеИКонтроль. path: Справочники.X.МодульОбъекта, Справочники.X.Форма.Y.МодульФормы, ОбщиеМодули.X.",
    schemaKeys: { extensionPath: false, path: false, methodName: false, interceptorType: false, context: true, isFunction: true },
  },
  {
    name: 'onecdev_cfe_diff',
    title: 'Анализ расширения CFE',
    description: "Состав расширения, заимствованные объекты, BSL-перехватчики и проверка переноса #Вставка (mode=transfer).",
    schemaKeys: { extensionPath: false, configPath: true, mode: true },
  },
  {
    name: 'onecdev_execute_command',
    title: 'Выполнить команду расширения',
    description: 'refresh без аргументов; importConfigurations — из базы в проект (нужен confirm: true); '
      + 'updateChangedConfigurations — из проекта в базу, сначала без confirm; configurations/all; '
      + 'decision-required: continueWith.',
    schemaKeys: { command: false, configurations: true, all: true, confirm: true },
  },
  {
    name: 'onecdev_get_environment',
    title: 'Настройки окружения проекта',
    description: "Настройки env.json: ibConnection, dbUser, platformPath, v8Version, dbPasswordSet; пароль не возвращается.",
    schemaKeys: {},
  },
  {
    name: 'onecdev_set_environment',
    title: 'Настроить окружение проекта',
    description: "Записывает ibConnection, dbUser, platformPath, v8Version в env.json (прочие поля и формат сохраняются; платформы — только установленные). Смена ibConnection/dbUser сбрасывает пароль; пароль — onecdev_set_db_password.",
    schemaKeys: { ibConnection: true, dbUser: true, platformPath: true, v8Version: true },
  },
  {
    name: 'onecdev_set_db_password',
    title: 'Сохранить пароль базы в SecretStorage',
    description: "Пароль базы в SecretStorage; пустая строка очищает и удаляет legacy --db-pwd. Не возвращается и не логируется; в env.json не пишется.",
    schemaKeys: { password: false },
  },
  {
    name: 'onecdev_list_database_extensions',
    title: 'Расширения базы',
    description: "Расширения базы проекта: имя и connectedToProject (наличие в src/cfe). Только чтение.",
    schemaKeys: {},
  },
  {
    name: 'onecdev_repository_history',
    title: 'История хранилища',
    description: "История хранилища (версии, автор, дата, комментарий, метка, изменения) для корня, объекта, формы, макета или подсистемы; beforeVersion — следующая страница.",
    schemaKeys: { path: false, configuration: true, limit: true, beforeVersion: true, maxChangesPerVersion: true },
  },
  {
    name: 'onecdev_repository_lock',
    title: 'Захватить в хранилище',
    description: "Захватывает единицу хранилища по каноническому path. Запуск Конфигуратора требует confirm: true, иначе decision-required с continueWith; повторный захват своей единицы идемпотентен.",
    schemaKeys: { path: false, configuration: true, recursive: true, confirm: true, conflictDecisionId: true, conflictResolution: true },
  },
  {
    name: 'onecdev_repository_unlock',
    title: 'Освободить захват',
    description: "Освобождает единицу хранилища. force: true отменяет непомещённые правки; rollbackFiles: true откатывает файлы; при конфликтах — decision-required с вариантами.",
    schemaKeys: { path: false, configuration: true, recursive: true, force: true, rollbackFiles: true, conflictDecisionId: true },
  },
  {
    name: 'onecdev_repository_status',
    title: 'Статусы захватов',
    description: "Статусы захвата для path или массива путей; refresh: true обновляет статусы из хранилища перед чтением.",
    schemaKeys: { path: false, configuration: true, refresh: true },
  },
  {
    name: 'onecdev_repository_update',
    title: 'Получить из хранилища',
    description: "Получает версию единицы хранилища (version) без confirm. Конфликты → decision-required (conflictDetails/decision; compare/replace/keep-local), продолжение — conflictDecisionId/conflictResolution. full: true — полное обновление корня.",
    schemaKeys: { path: false, configuration: true, recursive: true, version: true, confirm: true, conflictDecisionId: true, conflictResolution: true, full: true, pendingId: true, resolution: true },
  },
  {
    name: 'onecdev_repository_commit',
    title: 'Поместить в хранилище',
    description: "Помещает изменения единицы с comment; Конфигуратор — confirm: true (иначе decision-required: continueWith); keepLocked сохраняет захват; незагруженные изменения при confirm загружаются в базу.",
    schemaKeys: { path: false, configuration: true, recursive: true, comment: false, keepLocked: true, confirm: true },
  },
  {
    name: 'onecdev_list_metadata_files',
    title: 'Список файлов исходных метаданных',
    description: "Перечисляет существующие файлы исходных метаданных узла (канонический path): relativePath, fileKind, формат, размер, читаемость; пагинация offset/limit. .bsl и бинарные файлы не читаются.",
    schemaKeys: { path: false, configuration: true, offset: true, limit: true },
  },
  {
    name: 'onecdev_read_metadata_file',
    title: 'Чтение файла исходных метаданных',
    description: "Читает текст файла метаданных по path: ровно одно из fileKind/relativePath (из onecdev_list_metadata_files), offset/limit; размер, BOM, EOL, усечение; .bsl и бинарные нельзя.",
    schemaKeys: { path: false, configuration: true, fileKind: true, relativePath: true, offset: true, limit: true },
  },
  {
    name: 'onecdev_check_platform',
    title: 'Проверка платформой 1С',
    description: '/CheckModules или /CheckConfig платформой 1С во временной ИБ: диагностики relativePath/line/column; проект и база не меняются.',
    schemaKeys: { mode: true, target: true, extension: true, v8Path: true },
  },
];

suite('V8McpServer.registerTools — golden-каталог перед декомпозицией (характеризационный)', () => {
  test('регистрирует ровно 76 прямых tool (без учёта registerAllAddTools)', () => {
    const { tools } = registerAllTools(createCatalogBaselineServices());
    // registerAllAddTools добавляет ещё 1 корневой onecdev_add_metadata + 11 дочерних
    // = 12 tool-ов поверх этих 76 — их каталог отдельно застрахован mcpAddTools.test.ts.
    // Здесь фиксируем именно прямые регистрации, чтобы дробление не потеряло и не
    // задвоило ни одну из них.
    assert.strictEqual(tools.size, EXPECTED_TOOLS.length + 12,
      `фактический размер каталога (${String(tools.size)}) разошёлся с ожидаемым (76 прямых + 12 add-tools)`);
    for (const expected of EXPECTED_TOOLS) {
      assert.ok(tools.has(expected.name), `должен быть зарегистрирован tool "${expected.name}"`);
    }
  });

  test('ровно 76 прямых tool описаны в эталоне EXPECTED_TOOLS (защита от рассинхронизации самого теста)', () => {
    assert.strictEqual(EXPECTED_TOOLS.length, 76);
    const uniqueNames = new Set(EXPECTED_TOOLS.map((tool) => tool.name));
    assert.strictEqual(uniqueNames.size, EXPECTED_TOOLS.length, 'имена tools в эталоне не должны повторяться');
  });

  for (const expected of EXPECTED_TOOLS) {
    test(`каталог: "${expected.name}" — title/description/inputSchema побайтово совпадают с эталоном`, () => {
      const { tools } = registerAllTools(createCatalogBaselineServices());
      const actual = tools.get(expected.name);
      assert.ok(actual, `tool "${expected.name}" должен быть зарегистрирован`);
      assert.strictEqual(actual.title, expected.title, `title "${expected.name}" разошёлся с эталоном`);
      assert.strictEqual(actual.description, expected.description, `description "${expected.name}" разошёлся с эталоном`);
      const actualShape = schemaShapeSignature(actual.inputSchema);
      assert.deepStrictEqual(actualShape, expected.schemaKeys,
        `форма inputSchema "${expected.name}" (ключи + опциональность) разошлась с эталоном`);
    });
  }

  test('onecdev_edit_skd: операции add-drilldown в контракте нет (#34)', () => {
    // Операция писала в корень схемы <template> с дочерним <field>, которого у макета СКД нет:
    // платформа отбивала импорт всей конфигурации. Убрана до генерации по эталону Конфигуратора.
    const tool = registerAllTools(createCatalogBaselineServices()).tools.get('onecdev_edit_skd');
    assert.ok(tool);
    const schema = tool.inputSchema as { safeParse: (value: unknown) => { success: boolean } };
    const args = { path: 'Отчеты.Запасы.Макет.ОсновнаяСхемаКомпоновкиДанных', value: 'Номенклатура' };
    assert.strictEqual(schema.safeParse({ ...args, operation: 'add-drilldown' }).success, false);
    assert.strictEqual(schema.safeParse({ ...args, operation: 'add-field' }).success, true, 'контроль: допустимая операция проходит');
  });
});

// ─── 2. Инвариант единого post-mutation пути на репрезентативных доменах ───

interface PostMutationSpy {
  readonly suppressCalls: (readonly string[])[];
  readonly markChangedCalls: (readonly string[])[];
  readonly refreshCacheForFilesCalls: (readonly string[])[];
  refreshActionsViewCalls: number;
}

function createSpy(): PostMutationSpy {
  return {
    suppressCalls: [],
    markChangedCalls: [],
    refreshCacheForFilesCalls: [],
    refreshActionsViewCalls: 0,
  };
}

/**
 * Оборачивает `treeProvider` (свой у каждого мутационного теста — строит его
 * `createNodeResolvingTreeProvider`, чтобы `resolveNode` находил нужные
 * канонические пути) шпионскими `refreshCacheForFiles`/`refresh`, сохраняя
 * `getAutomationRoots`/`getEntries` исходного провайдера нетронутыми.
 */
function withSpiedGate(spy: PostMutationSpy, overrides: Partial<CommandServices> = {}): CommandServices {
  const baseTreeProvider = overrides.treeProvider ?? ({
    getAutomationRoots: () => [],
    getEntries: () => [],
  } as unknown as MetadataTreeProvider);
  const spiedTreeProvider = {
    ...(baseTreeProvider as unknown as Record<string, unknown>),
    refreshCacheForFiles: (filePaths: string[]) => {
      spy.refreshCacheForFilesCalls.push([...filePaths]);
      return true;
    },
    refresh: () => undefined,
  } as unknown as MetadataTreeProvider;

  return createCatalogBaselineServices({
    ...overrides,
    treeProvider: spiedTreeProvider,
    suppressConfigurationReloadForFiles: (filePaths: string[]) => {
      spy.suppressCalls.push([...filePaths]);
    },
    markChangedConfigurationByFiles: (filePaths: string[]) => {
      spy.markChangedCalls.push([...filePaths]);
    },
    refreshActionsView: () => {
      spy.refreshActionsViewCalls += 1;
    },
  });
}

function assertGateFired(spy: PostMutationSpy, expectedFiles: readonly string[], label: string): void {
  assert.strictEqual(spy.suppressCalls.length, 1, `${label}: suppressConfigurationReloadForFiles должен вызваться ровно один раз`);
  assert.deepStrictEqual(spy.suppressCalls[0], [...expectedFiles], `${label}: suppressConfigurationReloadForFiles должен получить изменённые файлы`);
  assert.strictEqual(spy.markChangedCalls.length, 1, `${label}: markChangedConfigurationByFiles должен вызваться ровно один раз`);
  assert.strictEqual(spy.refreshCacheForFilesCalls.length, 1, `${label}: refreshCacheForFiles должен вызваться ровно один раз`);
  assert.strictEqual(spy.refreshActionsViewCalls, 1, `${label}: refreshActionsView должен вызваться ровно один раз`);
}

function assertGateNotFired(spy: PostMutationSpy, label: string): void {
  assert.strictEqual(spy.suppressCalls.length, 0, `${label}: suppressConfigurationReloadForFiles НЕ должен вызываться`);
  assert.strictEqual(spy.markChangedCalls.length, 0, `${label}: markChangedConfigurationByFiles НЕ должен вызываться`);
  assert.strictEqual(spy.refreshCacheForFilesCalls.length, 0, `${label}: refreshCacheForFiles НЕ должен вызываться`);
  assert.strictEqual(spy.refreshActionsViewCalls, 0, `${label}: refreshActionsView НЕ должен вызываться`);
}

function buildEmptyConfigXml(): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<MetaDataObject>',
    '  <Configuration>',
    '    <Properties>',
    '      <Name>ТестоваяКонфигурация</Name>',
    '      <Synonym/>',
    // <DefaultRoles/> нужен onecdev_set_default_roles/add_default_role: без
    // него ConfigurationXmlEditor.updateDefaultRoles возвращает success:false
    // («В Configuration.xml отсутствует блок <DefaultRoles>») ещё до попытки
    // реальной записи ролей.
    '      <DefaultRoles/>',
    '    </Properties>',
    '    <ChildObjects/>',
    '  </Configuration>',
    '</MetaDataObject>',
  ].join('\n');
}

function mkTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function tmpWorkspaceFolder(root: string): vscode.WorkspaceFolder {
  return { uri: vscode.Uri.file(root), name: 'tmp-workspace', index: 0 };
}

suite('V8McpServer — единый post-mutation гейт на репрезентативных доменах дробления', () => {
  test('issue #250: onecdev_remove_metadata требует захват корня для удаления объекта верхнего уровня', async () => {
    const ws = await createLockWorkspace({ repoPath: lockFixturePath('8.5.1'), repoUser: 'Admin', repoPassword: '' });
    try {
      const name = 'ОбъектДляУдаления';
      const manifestPath = path.join(ws.configRoot, 'Configuration.xml');
      const creator = new MetadataXmlCreator();
      assert.ok(creator.addRootObject({ configRoot: ws.configRoot, kind: 'Catalog', name }).success);
      const xmlPath = path.join(ws.configRoot, 'Catalogs', `${name}.xml`);
      assert.ok(creator.addChildElement({ ownerObjectXmlPath: xmlPath, childTag: 'Attribute', name: 'РеквизитДляУдаления' }).success);
      const attribute = new MetadataNode({
        label: 'РеквизитДляУдаления', nodeKind: 'Attribute', xmlPath, canRemoveMetadata: true,
        metaContext: { rootMetaKind: 'Catalog', ownerObjectXmlPath: xmlPath },
      }, vscode.TreeItemCollapsibleState.None);
      const attributes = new MetadataNode({
        label: 'Реквизиты', nodeKind: 'group-type', childrenLoader: () => [attribute],
        addMetadataTarget: { kind: 'child', ownerObjectXmlPath: xmlPath, childTag: 'Attribute' },
      }, vscode.TreeItemCollapsibleState.Collapsed);
      const node = new MetadataNode({
        label: name, nodeKind: 'Catalog', xmlPath, canRemoveMetadata: true, childrenLoader: () => [attributes],
      }, vscode.TreeItemCollapsibleState.Collapsed);
      const spy = createSpy();
      const { tools } = registerAllTools(withSpiedGate(spy, {
        repositoryService: ws.service,
        treeProvider: createNodeResolvingTreeProvider({ objectNodes: [node] }),
      }));
      const remove = must(tools.get('onecdev_remove_metadata'), 'onecdev_remove_metadata');
      const object = `Справочник.${name}`;
      ws.service.lockState.applyLock(ws.target, { anchor: object, members: [object] });

      const before = fs.readFileSync(manifestPath);
      const denied = await remove.handler({ path: `Справочники.${name}` });
      assert.ok(isErrorResult(denied), extractText(denied));
      assert.match(extractText(denied), /корень.+не захвачен/i);
      assert.deepStrictEqual(fs.readFileSync(manifestPath), before);
      assert.ok(fs.existsSync(xmlPath));
      assertGateNotFired(spy, 'remove_metadata без захвата корня');

      const childResult = await remove.handler({ path: `Справочники.${name}.РеквизитДляУдаления` });
      assert.ok(!isErrorResult(childResult), extractText(childResult));
      assert.strictEqual((JSON.parse(extractText(childResult)) as { success: boolean }).success, true);
      assert.ok(!fs.readFileSync(xmlPath, 'utf8').includes('РеквизитДляУдаления'));

      const root = getRootLockName(ws.target);
      ws.service.lockState.applyLock(ws.target, { anchor: root, members: [root] });
      const rootSpy = createSpy();
      const { tools: rootTools } = registerAllTools(withSpiedGate(rootSpy, {
        repositoryService: ws.service,
        treeProvider: createNodeResolvingTreeProvider({ objectNodes: [node] }),
      }));
      const allowed = await must(rootTools.get('onecdev_remove_metadata'), 'onecdev_remove_metadata')
        .handler({ path: `Справочники.${name}` });
      assert.ok(!isErrorResult(allowed), extractText(allowed));
      const result = JSON.parse(extractText(allowed)) as { success: boolean; changedFiles: string[] };
      assert.strictEqual(result.success, true, extractText(allowed));
      assert.ok(!fs.existsSync(xmlPath));
      assertGateFired(rootSpy, result.changedFiles, 'remove_metadata с захватом корня');
    } finally {
      ws.dispose();
    }
  });

  test('домен «метаданные»: onecdev_remove_metadata — success:true запускает гейт, success:false — нет', async () => {
    const configRoot = mkTmpDir('onecdev-catalog-remove-');
    fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), buildEmptyConfigXml(), 'utf-8');
    const creator = new MetadataXmlCreator();
    assert.strictEqual(creator.addRootObject({ configRoot, kind: 'Catalog', name: 'Контрагенты' }).success, true);
    const catalogXmlPath = path.join(configRoot, 'Catalogs', 'Контрагенты.xml');
    const node = new MetadataNode({ label: 'Контрагенты', nodeKind: 'Catalog', xmlPath: catalogXmlPath, canRemoveMetadata: true }, vscode.TreeItemCollapsibleState.None);

    // success:false — реальный сценарий: узел ссылается на реальный XML и
    // помечен как поддерживающий удаление (canRemoveMetadata:true), но
    // указывает на объект, не зарегистрированный в Configuration.xml и без
    // собственного файла/каталога — removeRootObject.fail без исключения.
    const missingNode = new MetadataNode({
      label: 'НетТакого', nodeKind: 'Catalog', xmlPath: catalogXmlPath, canRemoveMetadata: true,
    }, vscode.TreeItemCollapsibleState.None);
    const spyFail = createSpy();
    const { tools: toolsFail } = registerAllTools(withSpiedGate(spyFail, {
      treeProvider: createNodeResolvingTreeProvider({ objectNodes: [missingNode] }),
    }));
    const removeToolFail = toolsFail.get('onecdev_remove_metadata');
    assert.ok(removeToolFail, 'onecdev_remove_metadata должен быть зарегистрирован');
    const failResult = await Promise.resolve(removeToolFail.handler({ path: 'Справочники.НетТакого' }));
    assert.ok(!isErrorResult(failResult), `удаление несуществующего объекта не должно бросать исключение верхнего уровня: ${extractText(failResult)}`);
    const failParsed = JSON.parse(extractText(failResult)) as { success: boolean };
    assert.strictEqual(failParsed.success, false, 'удаление незарегистрированного объекта должно вернуть success:false');
    assertGateNotFired(spyFail, 'remove_metadata success:false');

    // success:true — реальное удаление существующего, зарегистрированного справочника.
    const spyOk = createSpy();
    const { tools: toolsOk } = registerAllTools(withSpiedGate(spyOk, {
      treeProvider: createNodeResolvingTreeProvider({ objectNodes: [node] }),
    }));
    const removeToolOk = toolsOk.get('onecdev_remove_metadata');
    assert.ok(removeToolOk);
    const okResult = await Promise.resolve(removeToolOk.handler({ path: 'Справочники.Контрагенты' }));
    assert.ok(!isErrorResult(okResult), `удаление существующего справочника не должно падать: ${extractText(okResult)}`);
    const okParsed = JSON.parse(extractText(okResult)) as { success: boolean; changedFiles: string[] };
    assert.strictEqual(okParsed.success, true, `удаление должно быть успешным: ${extractText(okResult)}`);
    assert.ok(okParsed.changedFiles.length > 0, 'успешное удаление должно вернуть непустой changedFiles');
    assertGateFired(spyOk, okParsed.changedFiles, 'remove_metadata success:true');

    fs.rmSync(configRoot, { recursive: true, force: true });
  });

  test('issue #344: onecdev_remove_metadata удаляет пустой вложенный каталог и возвращает success:true', async () => {
    const configRoot = mkTmpDir('onecdev-remove-empty-');
    try {
      fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), buildEmptyConfigXml(), 'utf-8');
      const name = 'ВременныйСправочник';
      const creator = new MetadataXmlCreator();
      assert.strictEqual(creator.addRootObject({ configRoot, kind: 'Catalog', name }).success, true);
      const objectDir = path.join(configRoot, 'Catalogs', name);
      fs.mkdirSync(path.join(objectDir, 'Ext'), { recursive: true });
      const xmlPath = path.join(configRoot, 'Catalogs', `${name}.xml`);
      const node = new MetadataNode({
        label: name, nodeKind: 'Catalog', xmlPath, canRemoveMetadata: true,
      }, vscode.TreeItemCollapsibleState.None);
      const spy = createSpy();
      const { tools } = registerAllTools(withSpiedGate(spy, {
        treeProvider: createNodeResolvingTreeProvider({ objectNodes: [node] }),
      }));
      const remove = must(tools.get('onecdev_remove_metadata'), 'onecdev_remove_metadata');

      const result = await Promise.resolve(remove.handler({ path: `Справочники.${name}` }));

      assert.ok(!isErrorResult(result), extractText(result));
      const parsed = JSON.parse(extractText(result)) as { success: boolean; changedFiles: string[] };
      assert.strictEqual(parsed.success, true, extractText(result));
      assert.ok(!fs.existsSync(objectDir), 'каталог объекта с пустым Ext не должен оставаться');
      assert.ok(!fs.readFileSync(path.join(configRoot, 'Configuration.xml'), 'utf-8').includes(`<Catalog>${name}</Catalog>`));
      assertGateFired(spy, parsed.changedFiles, 'remove_metadata issue #344');
    } finally {
      fs.rmSync(configRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  test('issue #344: сбой удаления каталога после снятия регистрации — не isError, success:true и предупреждение', async () => {
    const configRoot = mkTmpDir('onecdev-remove-busy-');
    try {
      fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), buildEmptyConfigXml(), 'utf-8');
      const name = 'ЗанятыйСправочник';
      const creator = new MetadataXmlCreator();
      assert.strictEqual(creator.addRootObject({ configRoot, kind: 'Catalog', name }).success, true);
      const objectDir = path.join(configRoot, 'Catalogs', name);
      fs.mkdirSync(path.join(objectDir, 'Ext'), { recursive: true });
      const xmlPath = path.join(configRoot, 'Catalogs', `${name}.xml`);
      const node = new MetadataNode({
        label: name, nodeKind: 'Catalog', xmlPath, canRemoveMetadata: true,
      }, vscode.TreeItemCollapsibleState.None);
      const busyRemover = new MetadataXmlRemover((targetPath) => {
        if (targetPath === objectDir) {
          throw Object.assign(new Error('ENOTEMPTY: Directory not empty'), { code: 'ENOTEMPTY' });
        }
        removePathWithRetries(targetPath);
      });
      const spy = createSpy();
      const { tools } = registerAllTools(withSpiedGate(spy, {
        metadataXmlRemover: busyRemover,
        treeProvider: createNodeResolvingTreeProvider({ objectNodes: [node] }),
      }));
      const remove = must(tools.get('onecdev_remove_metadata'), 'onecdev_remove_metadata');

      const result = await Promise.resolve(remove.handler({ path: `Справочники.${name}` }));

      assert.ok(!isErrorResult(result), extractText(result));
      const parsed = JSON.parse(extractText(result)) as { success: boolean; warnings: string[]; changedFiles: string[] };
      assert.strictEqual(parsed.success, true, extractText(result));
      assert.ok(parsed.warnings.some((warning) => warning.includes('ENOTEMPTY')), parsed.warnings.join('\n'));
      assert.ok(!fs.readFileSync(path.join(configRoot, 'Configuration.xml'), 'utf-8').includes(`<Catalog>${name}</Catalog>`));
      assert.ok(!fs.existsSync(xmlPath));
      assert.ok(!parsed.changedFiles.includes(objectDir), 'неудалённый каталог не должен числиться изменённым');
      assertGateFired(spy, parsed.changedFiles, 'remove_metadata issue #344 при сбое каталога');
    } finally {
      fs.rmSync(configRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  test('домен «метаданные»: onecdev_set_type — реальная смена запускает гейт, повтор без изменений и неподдерживаемый тип — нет', async () => {
    const root = mkTmpDir('onecdev-catalog-settype-');
    const xmlPath = path.join(root, 'Параметр.xml');
    fs.writeFileSync(xmlPath, [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<MetaDataObject>',
      '  <SessionParameter>',
      '    <Properties>',
      '      <Name>Параметр</Name>',
      '      <Type>',
      '        <v8:Type>xs:string</v8:Type>',
      '      </Type>',
      '    </Properties>',
      '  </SessionParameter>',
      '</MetaDataObject>',
    ].join('\n'), 'utf-8');
    const node = new MetadataNode({ label: 'Параметр', nodeKind: 'SessionParameter', xmlPath }, vscode.TreeItemCollapsibleState.None);

    // success:true: реальная смена типа существующего SessionParameter (первый вызов —
    // формат XML-блока меняется с исходного «плоского» на нормализованный, поэтому
    // hasRealChange фиксирует реальное отличие).
    const spyOk = createSpy();
    const { tools: toolsOk } = registerAllTools(withSpiedGate(spyOk, {
      treeProvider: createNodeResolvingTreeProvider({ objectNodes: [node] }),
    }));
    const setTypeOk = toolsOk.get('onecdev_set_type');
    assert.ok(setTypeOk, 'onecdev_set_type должен быть зарегистрирован');
    const okResult = await Promise.resolve(setTypeOk.handler({
      path: 'ПараметрыСеанса.Параметр',
      value: 'Число',
      length: 10,
      precision: 2,
    }));
    assert.ok(!isErrorResult(okResult), `смена типа существующего параметра не должна падать: ${extractText(okResult)}`);
    const okParsed = JSON.parse(extractText(okResult)) as { success: boolean; changedFiles: string[] };
    assert.strictEqual(okParsed.success, true, `смена типа должна быть успешной: ${extractText(okResult)}`);
    assertGateFired(spyOk, okParsed.changedFiles, 'set_type success:true');

    // Идемпотентный повтор (#360): тип уже совпадает — success:true, changed:false,
    // понятное сообщение, пост-мутационный гейт не запускается.
    const spyRepeat = createSpy();
    const { tools: toolsRepeat } = registerAllTools(withSpiedGate(spyRepeat, {
      treeProvider: createNodeResolvingTreeProvider({ objectNodes: [node] }),
    }));
    const setTypeRepeat = toolsRepeat.get('onecdev_set_type');
    assert.ok(setTypeRepeat);
    const repeatResult = await Promise.resolve(setTypeRepeat.handler({
      path: 'ПараметрыСеанса.Параметр',
      value: 'Число',
      length: 10,
      precision: 2,
    }));
    assert.ok(!isErrorResult(repeatResult), `повторная установка уже действующего типа не должна падать: ${extractText(repeatResult)}`);
    const repeatParsed = JSON.parse(extractText(repeatResult)) as { success: boolean; changed: boolean; message: string; changedFiles: string[] };
    assert.strictEqual(repeatParsed.success, true, `повторная установка уже действующего типа — идемпотентный успех: ${extractText(repeatResult)}`);
    assert.strictEqual(repeatParsed.changed, false, 'повтор не должен менять XML');
    assert.deepStrictEqual(repeatParsed.changedFiles, [], 'повтор не должен возвращать changedFiles');
    assert.strictEqual(repeatParsed.message, 'Тип уже установлен.');
    assertGateNotFired(spyRepeat, 'set_type unchanged');

    // Неподдерживаемый тип — явная ошибка инструмента (isError), гейт не запускается.
    const spyInvalid = createSpy();
    const { tools: toolsInvalid } = registerAllTools(withSpiedGate(spyInvalid, {
      treeProvider: createNodeResolvingTreeProvider({ objectNodes: [node] }),
    }));
    const setTypeInvalid = toolsInvalid.get('onecdev_set_type');
    assert.ok(setTypeInvalid);
    const invalidResult = await Promise.resolve(setTypeInvalid.handler({
      path: 'ПараметрыСеанса.Параметр',
      type: 'ТакогоТипаНет',
    }));
    assert.strictEqual(isErrorResult(invalidResult), true, `неподдерживаемый тип должен вернуть isError: ${extractText(invalidResult)}`);
    assert.ok(extractText(invalidResult).includes('Недопустимые типы'), `неожиданный текст ошибки: ${extractText(invalidResult)}`);
    assertGateNotFired(spyInvalid, 'set_type invalid');

    fs.rmSync(root, { recursive: true, force: true });
  });

  test('домен «метаданные»: onecdev_rename_metadata — success:true запускает гейт, success:false — нет', async () => {
    const configRoot = mkTmpDir('onecdev-catalog-rename-');
    fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), buildEmptyConfigXml(), 'utf-8');
    const creator = new MetadataXmlCreator();
    assert.strictEqual(creator.addRootObject({ configRoot, kind: 'Catalog', name: 'Партнёры' }).success, true);
    const xmlPath = path.join(configRoot, 'Catalogs', 'Партнёры.xml');
    const node = new MetadataNode({ label: 'Партнёры', nodeKind: 'Catalog', xmlPath }, vscode.TreeItemCollapsibleState.None);

    // success:false: невалидное новое имя (пробел недопустим в имени объекта 1С) —
    // validateRenameMetadataObject возвращает success:false без исключения.
    const spyFail = createSpy();
    const { tools: toolsFail } = registerAllTools(withSpiedGate(spyFail, {
      treeProvider: createNodeResolvingTreeProvider({ objectNodes: [node] }),
    }));
    const renameFail = toolsFail.get('onecdev_rename_metadata');
    assert.ok(renameFail, 'onecdev_rename_metadata должен быть зарегистрирован');
    const failResult = await Promise.resolve(renameFail.handler({ path: 'Справочники.Партнёры', newName: 'Невалидное Имя' }));
    assert.ok(!isErrorResult(failResult), `невалидное имя не должно приводить к исключению верхнего уровня: ${extractText(failResult)}`);
    const failParsed = JSON.parse(extractText(failResult)) as { success: boolean };
    assert.strictEqual(failParsed.success, false, 'переименование в невалидное имя должно вернуть success:false');
    assertGateNotFired(spyFail, 'rename_metadata success:false');

    // success:true: валидное новое имя реального справочника.
    const spyOk = createSpy();
    const { tools: toolsOk } = registerAllTools(withSpiedGate(spyOk, {
      treeProvider: createNodeResolvingTreeProvider({ objectNodes: [node] }),
    }));
    const renameOk = toolsOk.get('onecdev_rename_metadata');
    assert.ok(renameOk);
    const okResult = await Promise.resolve(renameOk.handler({ path: 'Справочники.Партнёры', newName: 'Клиенты' }));
    assert.ok(!isErrorResult(okResult), `валидное переименование не должно падать: ${extractText(okResult)}`);
    const okParsed = JSON.parse(extractText(okResult)) as { success: boolean; changedFiles: string[] };
    assert.strictEqual(okParsed.success, true, `переименование должно быть успешным: ${extractText(okResult)}`);
    assert.ok(okParsed.changedFiles.length > 0, 'успешное переименование должно вернуть непустой changedFiles');
    assertGateFired(spyOk, okParsed.changedFiles, 'rename_metadata success:true');

    fs.rmSync(configRoot, { recursive: true, force: true });
  });

  test('домен «роли»: onecdev_set_default_roles — успешное изменение запускает гейт, ошибка конфигурации — нет', async () => {
    const configRoot = mkTmpDir('onecdev-catalog-roles-');
    const configXmlPath = path.join(configRoot, 'Configuration.xml');
    fs.writeFileSync(configXmlPath, buildEmptyConfigXml(), 'utf-8');
    const configNode = new MetadataNode({ label: 'Конфигурация', nodeKind: 'configuration', xmlPath: configXmlPath }, vscode.TreeItemCollapsibleState.None);

    // success:false без исключения: конфигурация указывает на несуществующий
    // Configuration.xml — ConfigurationXmlEditor.updateDefaultRoles ловит это через
    // fs.existsSync и возвращает this.fail(...) (success:false), а не throw —
    // RoleDefaultRolesService и tool этот неуспех не эскалируют в isError.
    const missingXmlPath = path.join(configRoot, 'НетТакого', 'Configuration.xml');
    const missingConfigNode = new MetadataNode({ label: 'Конфигурация', nodeKind: 'configuration', xmlPath: missingXmlPath }, vscode.TreeItemCollapsibleState.None);
    const spyFail = createSpy();
    const { tools: toolsFail } = registerAllTools(withSpiedGate(spyFail, {
      treeProvider: createNodeResolvingTreeProvider({ configurationNode: missingConfigNode }),
    }));
    const setRolesFail = toolsFail.get('onecdev_set_default_roles');
    assert.ok(setRolesFail, 'onecdev_set_default_roles должен быть зарегистрирован');
    const failResult = await Promise.resolve(setRolesFail.handler({ path: 'Конфигурация', roles: ['БазовыеПрава'] }));
    assert.ok(!isErrorResult(failResult), `отсутствие Configuration.xml не должно приводить к исключению верхнего уровня: ${extractText(failResult)}`);
    const failParsed = JSON.parse(extractText(failResult)) as { success: boolean };
    assert.strictEqual(failParsed.success, false, 'запись в несуществующий Configuration.xml должна вернуть success:false');
    assertGateNotFired(spyFail, 'set_default_roles failure');

    // Успех: реальная запись DefaultRoles в существующий Configuration.xml.
    const spyOk = createSpy();
    const { tools: toolsOk } = registerAllTools(withSpiedGate(spyOk, {
      treeProvider: createNodeResolvingTreeProvider({ configurationNode: configNode }),
    }));
    const setRolesOk = toolsOk.get('onecdev_set_default_roles');
    assert.ok(setRolesOk);
    const okResult = await Promise.resolve(setRolesOk.handler({ path: 'Конфигурация', roles: ['БазовыеПрава'] }));
    assert.ok(!isErrorResult(okResult), `запись DefaultRoles не должна падать: ${extractText(okResult)}`);
    const okParsed = JSON.parse(extractText(okResult)) as { success: boolean; changedFiles: string[] };
    assert.strictEqual(okParsed.success, true, `запись DefaultRoles должна быть успешной: ${extractText(okResult)}`);
    assert.ok(okParsed.changedFiles.length > 0, 'успешная запись DefaultRoles должна вернуть непустой changedFiles');
    assertGateFired(spyOk, okParsed.changedFiles, 'set_default_roles success');

    fs.rmSync(configRoot, { recursive: true, force: true });
  });

  test('домен «формы»: onecdev_add_form — успех запускает гейт (happy-path через реальный FormToolsService)', async () => {
    const configRoot = mkTmpDir('onecdev-catalog-addform-');
    fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), buildEmptyConfigXml(), 'utf-8');
    const creator = new MetadataXmlCreator();
    assert.strictEqual(creator.addRootObject({ configRoot, kind: 'Catalog', name: 'Контрагенты' }).success, true);
    const xmlPath = path.join(configRoot, 'Catalogs', 'Контрагенты.xml');
    const node = new MetadataNode({ label: 'Контрагенты', nodeKind: 'Catalog', xmlPath }, vscode.TreeItemCollapsibleState.None);

    const spy = createSpy();
    const { tools } = registerAllTools(withSpiedGate(spy, {
      treeProvider: createNodeResolvingTreeProvider({ objectNodes: [node] }),
    }));
    const addForm = tools.get('onecdev_add_form');
    assert.ok(addForm, 'onecdev_add_form должен быть зарегистрирован');
    const result = await Promise.resolve(addForm.handler({
      parentPath: 'Справочники.Контрагенты',
      name: 'ФормаСписка',
      synonym: 'Список контрагентов',
      comment: 'Комментарий формы',
    }));
    assert.ok(!isErrorResult(result), `добавление формы не должно падать: ${extractText(result)}`);
    const parsed = JSON.parse(extractText(result)) as { changedFiles: string[] };
    assert.ok(parsed.changedFiles.length > 0, 'успешное добавление формы должно вернуть непустой changedFiles');
    assertGateFired(spy, parsed.changedFiles, 'add_form success');
    assert.ok(fs.existsSync(path.join(configRoot, 'Catalogs', 'Контрагенты', 'Forms', 'ФормаСписка', 'Ext', 'Form.xml')),
      'реальный Form.xml должен быть создан на диске (Forms/<Имя>/Ext/Form.xml)');
    const descriptor = fs.readFileSync(
      path.join(configRoot, 'Catalogs', 'Контрагенты', 'Forms', 'ФормаСписка.xml'),
      'utf-8',
    );
    assert.ok(descriptor.includes('<v8:content>Список контрагентов</v8:content>'), 'синоним формы записан');
    assert.ok(descriptor.includes('<Comment>Комментарий формы</Comment>'), 'комментарий формы записан простой строкой');

    fs.rmSync(configRoot, { recursive: true, force: true });
  });

  test('домен «формы»: onecdev_edit_form — успех запускает гейт (happy-path через реальный FormEditService)', async () => {
    const configRoot = mkTmpDir('onecdev-catalog-editform-');
    fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), buildEmptyConfigXml(), 'utf-8');
    const creator = new MetadataXmlCreator();
    assert.strictEqual(creator.addRootObject({ configRoot, kind: 'Catalog', name: 'Контрагенты' }).success, true);
    const catalogXmlPath = path.join(configRoot, 'Catalogs', 'Контрагенты.xml');
    const catalogNode = new MetadataNode({ label: 'Контрагенты', nodeKind: 'Catalog', xmlPath: catalogXmlPath }, vscode.TreeItemCollapsibleState.None);

    const formToolsService = new FormToolsService();
    assert.ok(
      formToolsService.addForm({ objectPath: catalogXmlPath, formName: 'ФормаЭлемента' }).changedFiles.length > 0,
      'подготовительное создание формы должно пройти успешно (непустой changedFiles)',
    );
    const formXmlPath = path.join(configRoot, 'Catalogs', 'Контрагенты', 'Forms', 'ФормаЭлемента', 'Ext', 'Form.xml');
    // Узел формы собран ТАК ЖЕ, как его собирает продакшн-билдер дерева
    // (`resolveLeafXmlPath`, `MetadataCache.resolveLeafXmlPath`): `xmlPath` формы
    // объекта — это XML ОБЪЕКТА-владельца (адрес открытия по клику), а не тело
    // формы. Прежняя фикстура подсовывала сюда путь `…/Ext/Form.xml`, которого
    // продакшн не делает никогда, — именно поэтому `edit_form` был зелёным в
    // тестах и одновременно перезаписывал XML справочника формой в жизни.
    const catalogXmlBefore = fs.readFileSync(catalogXmlPath);
    const formNode = new MetadataNode({
      label: 'ФормаЭлемента',
      nodeKind: 'Form',
      xmlPath: catalogXmlPath,
      metaContext: { rootMetaKind: 'Catalog', ownerObjectXmlPath: catalogXmlPath },
    }, vscode.TreeItemCollapsibleState.None);

    // FormEditService.edit — известная особенность (не предмет этой задачи):
    // возвращает `changedFiles: [formPath]` безусловно, даже когда definition
    // пуст и XML не изменился ни на байт (нет проверки на реальное изменение,
    // в отличие от modifyObjectType/validateRenameMetadataObject). Поэтому для
    // этого домена показываем именно happy-path: реальная команда добавляет
    // клиентское событие формы — гейт обязан сработать на непустом changedFiles.
    const spy = createSpy();
    const { tools } = registerAllTools(withSpiedGate(spy, {
      treeProvider: createNodeResolvingTreeProvider({
        objectNodes: [catalogNode],
        formsByOwner: [{ ownerNode: catalogNode, formNode }],
      }),
    }));
    const editForm = tools.get('onecdev_edit_form');
    assert.ok(editForm, 'onecdev_edit_form должен быть зарегистрирован');
    const result = await Promise.resolve(editForm.handler({
      path: 'Справочники.Контрагенты.Форма.ФормаЭлемента',
      definition: { formEvents: [{ name: 'ПередЗакрытием', handler: 'ПередЗакрытием' }] },
    }));
    assert.ok(!isErrorResult(result), `добавление события формы не должно падать: ${extractText(result)}`);
    const parsed = JSON.parse(extractText(result)) as { changedFiles: string[] };
    assert.ok(parsed.changedFiles.length > 0, 'успешное редактирование формы должно вернуть непустой changedFiles');
    assertGateFired(spy, parsed.changedFiles, 'edit_form success');
    // Правка обязана лечь в ТЕЛО формы, а XML объекта остаться нетронутым.
    assert.deepStrictEqual(parsed.changedFiles, [formXmlPath],
      'edit_form должен изменить ровно тело формы Ext/Form.xml');
    assert.ok(fs.readFileSync(catalogXmlPath).equals(catalogXmlBefore),
      'XML справочника не должен измениться при правке формы (регресс: правка формы писалась поверх XML объекта)');
    assert.ok(fs.readFileSync(formXmlPath, 'utf-8').includes('ПередЗакрытием'),
      'клиентское событие формы должно появиться в теле формы');

    fs.rmSync(configRoot, { recursive: true, force: true });
  });

  test('домен «подсистемы»: onecdev_edit_subsystem_content — успех запускает гейт, неизвестная ссылка — нет', async () => {
    const configRoot = mkTmpDir('onecdev-catalog-subsystem-');
    fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), buildEmptyConfigXml(), 'utf-8');
    const creator = new MetadataXmlCreator();
    assert.strictEqual(creator.addRootObject({ configRoot, kind: 'Catalog', name: 'Товары' }).success, true);
    assert.strictEqual(creator.addRootObject({ configRoot, kind: 'Document', name: 'ЗаказПокупателя' }).success, true);
    assert.strictEqual(creator.addRootObject({ configRoot, kind: 'Subsystem', name: 'Продажи' }).success, true);
    const subsystemXmlPath = path.join(configRoot, 'Subsystems', 'Продажи.xml');
    const subsystemNode = new MetadataNode({ label: 'Продажи', nodeKind: 'Subsystem', xmlPath: subsystemXmlPath }, vscode.TreeItemCollapsibleState.None);
    const catalogXmlPath = path.join(configRoot, 'Catalogs', 'Товары.xml');
    const catalogNode = new MetadataNode({ label: 'Товары', nodeKind: 'Catalog', xmlPath: catalogXmlPath }, vscode.TreeItemCollapsibleState.None);
    const documentXmlPath = path.join(configRoot, 'Documents', 'ЗаказПокупателя.xml');
    const documentNode = new MetadataNode({ label: 'ЗаказПокупателя', nodeKind: 'Document', xmlPath: documentXmlPath }, vscode.TreeItemCollapsibleState.None);

    // Неизвестная ссылка: валидный канонический синтаксис («Справочники.НетТакого»),
    // но такого справочника нет ни в дереве, ни в ChildObjects конфигурации —
    // paths.resolveNode бросает исключение (перехват в wrap), гейт не должен сработать.
    const spyFail = createSpy();
    const { tools: toolsFail } = registerAllTools(withSpiedGate(spyFail, {
      treeProvider: createNodeResolvingTreeProvider({ objectNodes: [subsystemNode, catalogNode, documentNode] }),
    }));
    const editContentFail = toolsFail.get('onecdev_edit_subsystem_content');
    assert.ok(editContentFail, 'onecdev_edit_subsystem_content должен быть зарегистрирован');
    const failResult = await Promise.resolve(editContentFail.handler({ path: 'Подсистема.Продажи', add: ['Справочники.НетТакого'] }));
    assert.strictEqual(isErrorResult(failResult), true, 'добавление неизвестной ссылки должно вернуть ошибку tool-а');
    assertGateNotFired(spyFail, 'edit_subsystem_content failure');

    // Английская форма не документована и отвергается каноном ещё до чтения файлов.
    const englishResult = await Promise.resolve(editContentFail.handler({ path: 'Подсистема.Продажи', add: ['Catalog.Товары'] }));
    assert.strictEqual(isErrorResult(englishResult), true, 'английская ссылка Catalog.X должна отвергаться');
    assert.ok(extractText(englishResult).includes('Catalog'), `ошибка должна указывать на английский сегмент: ${extractText(englishResult)}`);
    assertGateNotFired(spyFail, 'edit_subsystem_content english alias rejection');

    // Успех: документированный канонический вход из двух типов объектов.
    const spyOk = createSpy();
    const { tools: toolsOk } = registerAllTools(withSpiedGate(spyOk, {
      treeProvider: createNodeResolvingTreeProvider({ objectNodes: [subsystemNode, catalogNode, documentNode] }),
    }));
    const editContentOk = toolsOk.get('onecdev_edit_subsystem_content');
    assert.ok(editContentOk);
    const okResult = await Promise.resolve(editContentOk.handler({
      path: 'Подсистема.Продажи',
      add: ['Справочники.Товары', 'Документы.ЗаказПокупателя'],
    }));
    assert.ok(!isErrorResult(okResult), `добавление известной ссылки не должно падать: ${extractText(okResult)}`);
    const okParsed = JSON.parse(extractText(okResult)) as {
      changed: boolean;
      added: string[];
      contentRefs: string[];
      changedFiles: string[];
    };
    assert.strictEqual(okParsed.changed, true, 'добавление новых объектов должно менять состав подсистемы');
    assert.deepStrictEqual(okParsed.added, ['Catalog.Товары', 'Document.ЗаказПокупателя']);
    assert.deepStrictEqual(okParsed.contentRefs, ['Catalog.Товары', 'Document.ЗаказПокупателя']);
    assert.ok(okParsed.changedFiles.length > 0, 'успешное изменение состава подсистемы должно вернуть непустой changedFiles');
    assertGateFired(spyOk, okParsed.changedFiles, 'edit_subsystem_content success');
    const subsystemXml = fs.readFileSync(subsystemXmlPath, 'utf-8');
    assert.ok(subsystemXml.includes('Catalog.Товары') && subsystemXml.includes('Document.ЗаказПокупателя'),
      'Content подсистемы должен содержать ссылки на добавленные объекты');

    fs.rmSync(configRoot, { recursive: true, force: true });
  });

  test('домен «внешние объекты»: onecdev_create_epf — успех запускает гейт (happy-path)', async () => {
    const outputDir = mkTmpDir('onecdev-catalog-epf-');
    const spy = createSpy();
    // Путь записи MCP обязан лежать в workspace (#174): workspace — сам временный каталог.
    const { tools } = registerAllTools(withSpiedGate(spy, { workspaceFolder: tmpWorkspaceFolder(outputDir) }));
    const createEpf = tools.get('onecdev_create_epf');
    assert.ok(createEpf, 'onecdev_create_epf должен быть зарегистрирован');
    const result = await Promise.resolve(createEpf.handler({ name: 'ТестоваяОбработка', outputDir }));
    assert.ok(!isErrorResult(result), `создание EPF не должно падать: ${extractText(result)}`);
    const parsed = JSON.parse(extractText(result)) as { changedFiles: string[] };
    assert.ok(parsed.changedFiles.length > 0, 'успешное создание EPF должно вернуть непустой changedFiles');
    assertGateFired(spy, parsed.changedFiles, 'create_epf success');

    fs.rmSync(outputDir, { recursive: true, force: true });
  });

  test('домен «жизненный цикл»: onecdev_create_configuration — успех запускает гейт, конфликт с существующей — нет', async () => {
    const outputDir = mkTmpDir('onecdev-catalog-createcfg-');
    const spyOk = createSpy();
    const { tools: toolsOk } = registerAllTools(withSpiedGate(spyOk, { workspaceFolder: tmpWorkspaceFolder(outputDir) }));
    const createCfgOk = toolsOk.get('onecdev_create_configuration');
    assert.ok(createCfgOk, 'onecdev_create_configuration должен быть зарегистрирован');
    const okResult = await Promise.resolve(createCfgOk.handler({ name: 'ТестоваяКонфигурация', outputDir }));
    assert.ok(!isErrorResult(okResult), `создание конфигурации не должно падать: ${extractText(okResult)}`);
    const okParsed = JSON.parse(extractText(okResult)) as { changedFiles: string[] };
    assert.ok(okParsed.changedFiles.length > 0, 'успешное создание конфигурации должно вернуть непустой changedFiles');
    assertGateFired(spyOk, okParsed.changedFiles, 'create_configuration success');

    // Повторное создание в уже занятом каталоге — ensureNoConfiguration бросает
    // исключение (перехват в wrap), гейт не должен сработать.
    const spyFail = createSpy();
    const { tools: toolsFail } = registerAllTools(withSpiedGate(spyFail, { workspaceFolder: tmpWorkspaceFolder(outputDir) }));
    const createCfgFail = toolsFail.get('onecdev_create_configuration');
    assert.ok(createCfgFail);
    const failResult = await Promise.resolve(createCfgFail.handler({ name: 'ТестоваяКонфигурация2', outputDir }));
    assert.strictEqual(isErrorResult(failResult), true, 'повторное создание конфигурации в занятом каталоге должно вернуть ошибку');
    assertGateNotFired(spyFail, 'create_configuration failure');

    fs.rmSync(outputDir, { recursive: true, force: true });
  });
});

/**
 * Стаб `MetadataTreeProvider`, воспроизводящий реальную схему обхода
 * `McpMetadataPathService.buildIndex` (см. `collectRoot`/`collectRootChildren`/
 * `collectRootGroup`/`collectObjectChildren` в McpMetadataPathService.ts):
 * канонический путь строится сервисом из `META_TYPES[nodeKind].pathSegment` и
 * `textLabel` узлов, а не из произвольной группировки в дереве — поэтому
 * названия узлов-групп здесь чисто технические и на резолвинг не влияют.
 *
 * `objectNodes` — корневые объекты метаданных (справочники, подсистемы,
 * параметры сеанса и т.п.), добавляются прямо в единственную группу-обёртку.
 * `formsByOwnerCanonical` — формы конкретных объектов: сервис ищет их только
 * через дочернюю группу с `addMetadataTarget.kind==='child'` и
 * `childTag==='Form'` внутри childrenLoader объекта-владельца
 * (`collectObjectChildren`), поэтому форма не долетит до индекса, если
 * её просто добавить как «ещё один корневой объект».
 */
function createNodeResolvingTreeProvider(options: {
  readonly objectNodes?: readonly MetadataNode[];
  readonly formsByOwner?: readonly { readonly ownerNode: MetadataNode; readonly formNode: MetadataNode }[];
  readonly configurationNode?: MetadataNode;
}): MetadataTreeProvider {
  const configRoot = '/tmp/onecdev-fixture';
  const objectNodes = options.objectNodes ?? [];
  const formsByOwnerNode = new Map<MetadataNode, MetadataNode[]>();
  for (const { ownerNode, formNode } of options.formsByOwner ?? []) {
    const list = formsByOwnerNode.get(ownerNode) ?? [];
    list.push(formNode);
    formsByOwnerNode.set(ownerNode, list);
  }
  for (const [ownerNode, forms] of formsByOwnerNode) {
    const ownerXmlPath = ownerNode.xmlPath;
    assert.ok(ownerXmlPath, 'у объекта-владельца формы должен быть xmlPath');
    const formGroupWrapper = new MetadataNode(
      {
        label: 'Формы',
        nodeKind: 'group-type',
        addMetadataTarget: { kind: 'child', ownerObjectXmlPath: ownerXmlPath, childTag: 'Form' },
        childrenLoader: () => forms,
      },
      vscode.TreeItemCollapsibleState.Collapsed,
    );
    // childrenLoader объекта переопределяется, чтобы содержать группу форм —
    // безопасно для теста, т.к. в объектах-фикстурах он изначально не задан.
    Object.assign(ownerNode.model, { childrenLoader: () => [formGroupWrapper] });
  }

  const objectsGroup = new MetadataNode(
    { label: 'Объекты', nodeKind: 'group-type', childrenLoader: () => [...objectNodes] },
    vscode.TreeItemCollapsibleState.Collapsed,
  );
  const configurationRoot = options.configurationNode ?? new MetadataNode(
    {
      label: 'Конфигурация',
      nodeKind: 'configuration',
      xmlPath: path.join(configRoot, 'Configuration.xml'),
      childrenLoader: () => [objectsGroup],
    },
    vscode.TreeItemCollapsibleState.Collapsed,
  );
  return {
    getAutomationRoots: () => [configurationRoot],
    getEntries: () => [{ rootPath: configRoot, kind: 'cf' as const }],
    refreshCacheForFiles: () => false,
    refresh: () => undefined,
  } as unknown as MetadataTreeProvider;
}

suite('V8McpServer — регистрация отладки в двух реальных MCP-транспортах', () => {
  test('каждый клиент получает свой каталог и освобождает подписку при отключении', async () => {
    const {Client}=await import('@modelcontextprotocol/sdk/client/index.js');
    const {StreamableHTTPClientTransport}=await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
    const emitter=new vscode.EventEmitter<DebugProtocolObservation>();
    let subscribers=0;
    const controller: ConstructorParameters<typeof V8McpServer>[4] = {
      start:()=>Promise.reject(new Error('Запуск не разрешён в этом сценарии')),
      stop:()=>Promise.resolve(),hasSourceChanged:()=>false,
      onDidProtocolMessage:(listener,thisArgs,disposables)=>{
        subscribers++;
        const subscription=emitter.event(listener,thisArgs,disposables);
        return new vscode.Disposable(()=>{subscribers--;subscription.dispose();});
      },
      getManualSession:()=>undefined,
      handoff:{register:()=>({request:()=>({code:'TEST2345',expiresInSeconds:300}),release:()=>undefined,dispose:()=>undefined})},
    };
    const server=new V8McpServer(createCatalogBaselineServices(),new ConfigurationXmlEditor(),'/tmp/onecdev-fixture','0.0.0-test',controller);
    const start=await server.start({host:'127.0.0.1',port:0});assert.strictEqual(start.kind,'started');
    const first=new Client({name:'one',version:'1'});const second=new Client({name:'two',version:'1'});
    const firstTransport=new StreamableHTTPClientTransport(new URL(start.endpoint));const secondTransport=new StreamableHTTPClientTransport(new URL(start.endpoint));
    try {
      await first.connect(firstTransport);await second.connect(secondTransport);
      assert.equal(subscribers,2);
      for(const client of [first,second]) {
        assert.equal((await client.listTools()).tools.filter(tool=>tool.name.startsWith('onecdev_debug_')).length,14);
        const result=await client.callTool({name:'onecdev_debug_status',arguments:{}});
        assert.equal((result.content as {text:string}[])[0].text,'{"sessions":[]}');
      }
      await firstTransport.terminateSession();assert.equal(subscribers,1);
      await server.stop();assert.equal(subscribers,0);
    } finally {await first.close();await second.close();await server.stop();emitter.dispose();}
  });
  test('сбой connect освобождает подписку на события отладки', async () => {
    const {McpServer}=await import('@modelcontextprotocol/sdk/server/mcp.js');
    const original=Object.getOwnPropertyDescriptor(McpServer.prototype,'connect');
    assert.ok(original);
    let released=false;
    const controller: ConstructorParameters<typeof V8McpServer>[4] = {
      start:()=>Promise.resolve(undefined),stop:()=>Promise.resolve(),hasSourceChanged:()=>false,
      onDidProtocolMessage:()=>new vscode.Disposable(()=>{released=true;}),
      getManualSession:()=>undefined,
      handoff:{register:()=>({request:()=>({code:'TEST2345',expiresInSeconds:300}),release:()=>undefined,dispose:()=>undefined})},
    };
    const server=new V8McpServer(createCatalogBaselineServices(),new ConfigurationXmlEditor(),'/tmp/onecdev-fixture','0.0.0-test',controller);
    const internals=server as unknown as {createSession():Promise<unknown>};
    McpServer.prototype.connect=()=>Promise.reject(new Error('connect failed'));
    try {
      await assert.rejects(internals.createSession(),/connect failed/);assert.equal(released,true);
      const withoutDebugging=new V8McpServer(createCatalogBaselineServices(),new ConfigurationXmlEditor(),'/tmp/onecdev-fixture','0.0.0-test') as unknown as {createSession():Promise<unknown>};
      await assert.rejects(withoutDebugging.createSession(),/connect failed/);
    }
    finally {Object.defineProperty(McpServer.prototype,'connect',original);}
  });

});
