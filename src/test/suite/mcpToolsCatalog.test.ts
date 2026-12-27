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
 *  1) Полный каталог из 66 tool, регистрируемых через
 *     `registerTools` (`server.registerTool(...)` прямо в V8McpServer.ts).
 *     Для каждого — имя, title, description (построчно, дословно) и набор
 *     ключей inputSchema с их опциональностью. Было 59 на момент снятия эталона;
 *     +2 — пакетные onecdev_dump_all_cfe/onecdev_load_all_cfe (новая
 *     функциональность, а не дробление: см. cfeBatch*.test.ts); +1 —
 *     onecdev_repository_history (#117); ещё четыре операции хранилища добавлены в #191;
 *     +1 — onecdev_repository_commit (#353).
 *     Отдельно вызываемые `registerAllAddTools` (45 root + 11 child = 56 tools)
 *     сюда не входят — они уже застрахованы `mcpAddTools.test.ts` как
 *     самостоятельный декомпозированный модуль.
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
import { ConfigurationXmlEditor } from '../../infra/xml';
import { MetadataXmlCreator } from '../../infra/xml/MetadataXmlCreator';
import { MetadataXmlRemover } from '../../infra/xml/MetadataXmlRemover';
import { ExternalObjectService } from '../../infra/xml/ExternalObjectService';
import { ConfigurationScaffoldService } from '../../infra/xml/ConfigurationScaffoldService';
import { SubsystemXmlService } from '../../infra/xml/SubsystemXmlService';
import { FormToolsService } from '../../infra/xml/form/FormToolsService';
import { RoleRightsService } from '../../infra/role';
import { MetadataNode } from '../../ui/tree/TreeNode';
import type { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';
import type { CommandServices } from '../../ui/commands/_shared';
import { ConfigurationOperationGuard } from '../../infra/process/ConfigurationOperationGuard';
import { getRootLockName } from '../../infra/repository/RepositoryObjectNames';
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

/** Пустой `MetadataTreeProvider`-стаб — регистрация tools его методы не вызывает. */
function createEmptyTreeProvider(): MetadataTreeProvider {
  return {
    getAutomationRoots: () => [],
    getEntries: () => [],
    refreshCacheForFiles: () => false,
    refresh: () => undefined,
  } as unknown as MetadataTreeProvider;
}

/**
 * Минимальный набор `CommandServices`, достаточный, чтобы тело
 * `registerTools` целиком отработало без исключений (регистрирует все tools,
 * не вызывая их handlers). Все поля, не участвующие ни в одном мутационном
 * сценарии теста, — заглушки, которые бросят понятную ошибку при случайном
 * вызове (чтобы не маскировать регресс тихим no-op).
 */
function createBaselineServices(overrides: Partial<CommandServices> = {}): CommandServices {
  const notImplemented = (member: string) => () => {
    throw new Error(`Стаб CommandServices: "${member}" не должен вызываться в этом тесте.`);
  };
  const base: CommandServices = {
    treeProvider: createEmptyTreeProvider(),
    workspaceFolder: { uri: vscode.Uri.file('/tmp/onecdev-fixture'), name: 'fixture', index: 0 },
    metadataXmlCreator: new MetadataXmlCreator(),
    metadataXmlRemover: new MetadataXmlRemover(),
    configurationInfoService: notImplemented('configurationInfoService') as never,
    configurationScaffoldService: new ConfigurationScaffoldService(),
    configurationValidationService: notImplemented('configurationValidationService') as never,
    metadataInfoService: notImplemented('metadataInfoService') as never,
    metadataValidationService: notImplemented('metadataValidationService') as never,
    subsystemToolsService: notImplemented('subsystemToolsService') as never,
    subsystemXmlService: new SubsystemXmlService(),
    commandInterfaceService: notImplemented('commandInterfaceService') as never,
    mxlTemplateService: notImplemented('mxlTemplateService') as never,
    dataCompositionSchemaService: notImplemented('dataCompositionSchemaService') as never,
    externalObjectService: new ExternalObjectService(),
    formToolsService: new FormToolsService(),
    cfeBorrowService: notImplemented('cfeBorrowService') as never,
    cfeDiffService: notImplemented('cfeDiffService') as never,
    cfePatchMethodService: notImplemented('cfePatchMethodService') as never,
    roleRightsService: new RoleRightsService(),
    reloadEntries: () => undefined,
    propertiesViewProvider: { handleMetadataRemoved: () => undefined } as never,
    subsystemEditorViewProvider: { handleMetadataRemoved: () => undefined } as never,
    outputChannel: { appendLine: () => undefined } as unknown as vscode.OutputChannel,
    supportService: undefined,
    repositoryService: { isEditRestricted: () => false } as never,
    projectSecretStorage: notImplemented('projectSecretStorage') as never,
    projectEnvironmentService: notImplemented('projectEnvironmentService') as never,
    repositoryConnectionViewProvider: notImplemented('repositoryConnectionViewProvider') as never,
    repositoryCommitViewProvider: notImplemented('repositoryCommitViewProvider') as never,
    repositoryHistoryService: notImplemented('repositoryHistoryService') as never,
    repositoryHistoryViewProvider: notImplemented('repositoryHistoryViewProvider') as never,
    bslAnalyzerConfigService: notImplemented('bslAnalyzerConfigService') as never,
    projectEnvironmentViewProvider: notImplemented('projectEnvironmentViewProvider') as never,
    aiMcpViewProvider: undefined,
    standaloneServerService: notImplemented('standaloneServerService') as never,
    standaloneServerViewProvider: notImplemented('standaloneServerViewProvider') as never,
    queryBuilderViewProvider: notImplemented('queryBuilderViewProvider') as never,
    aiSkillsInstaller: notImplemented('aiSkillsInstaller') as never,
    refreshChangedConfigurationState: () => undefined,
    markChangedConfigurationByFiles: () => undefined,
    getChangedConfigurations: () => [],
    scanUnloadedChanges: () => { throw new Error('Сканирование изменений не используется в этом наборе тестов'); },
    markConfigurationsClean: () => undefined,
    suppressConfigurationReloadForFiles: () => undefined,
    revealTreeNode: () => Promise.resolve(false),
    setTreeMessage: () => undefined,
    setTreeProcessingState: () => undefined,
    refreshActionsView: () => undefined,
    // Issue #10: MCP-мост onecdev_execute_command идёт через общий guard —
    // поле обязательно в CommandServices, гейт мутаций сюда не заглядывает,
    // поэтому реальный (а не notImplemented) экземпляр.
    configurationOperationGuard: new ConfigurationOperationGuard(),
  };
  return { ...base, ...overrides };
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

const WRITE_PATH_HINT = workspaceWritePathHint([vscode.Uri.file('/tmp/onecdev-fixture').fsPath]);

const EXPECTED_TOOLS: readonly ExpectedTool[] = [
  {
    name: 'onecdev_workspace_overview',
    title: 'Обзор конфигураций и расширений',
    description: 'Возвращает основную конфигурацию, расширения, корневые пути и счётчики объектов без обхода дерева по nodeId.',
    schemaKeys: {},
  },
  {
    name: 'onecdev_search_metadata',
    title: 'Поиск метаданных по пути',
    description: 'Ищет по части строки в предметных путях метаданных выбранной конфигурации: например "Польз" найдёт Справочники.Пользователи.',
    schemaKeys: { query: false, configuration: false, kind: true, limit: true },
  },
  {
    name: 'onecdev_list_metadata',
    title: 'Список метаданных по группе или объекту',
    description: 'Возвращает объекты группы или дочерние элементы по предметному пути без nodeId: список справочников, форм, реквизитов, измерений, ресурсов и т.п.',
    schemaKeys: { configuration: true, parentPath: true, kind: true, group: true, query: true, limit: true },
  },
  {
    name: 'onecdev_tree',
    title: 'Плоское дерево канонических путей',
    description: 'Возвращает плоский список канонических путей метаданных. Используй для быстрой ориентации в конфигурации без пагинации. Канон путей: множественное число корня, прямые реквизиты/ТЧ, без английских алиасов (Справочники.Контрагенты.ИНН, не Catalog.Counterparties.Attribute.TIN).',
    schemaKeys: { configuration: true, scope: true, depth: true, include: true, limit: true },
  },
  {
    name: 'onecdev_resolve_path',
    title: 'Резолв канонического пути',
    description: 'Нормализует канонический путь и проверяет наличие узла в дереве. Возвращает каноническую форму входа и exists. На вход принимает только канонические русские пути; английские/legacy формы (Catalog.X) отбиваются с подсказкой канона. exists=false без ошибки означает «узла нет».',
    schemaKeys: { path: false, configuration: true },
  },
  {
    name: 'onecdev_list_supported_types',
    title: 'Реестр платформенных типов',
    description: 'Возвращает доступные типы для свойства по контексту: реквизит метаданных, реквизит формы, параметр команды, источник подписки. Для metadataAttribute / formAttribute базовая группа выдаётся даже без configuration; ссылочные группы (Справочник/Документ/…) появляются только при указанной configuration.',
    schemaKeys: { context: false, configuration: true },
  },
  {
    name: 'onecdev_configuration_info',
    title: 'Информация о конфигурации',
    description: 'Свойства конфигурации/расширения и счётчики ChildObjects. Принимает канонический путь корня: Конфигурация или Расширение.',
    schemaKeys: { path: false, configuration: true, mode: true, limit: true, offset: true },
  },
  {
    name: 'onecdev_validate_configuration',
    title: 'Валидировать конфигурацию',
    description: 'Проверяет Configuration.xml, ChildObjects, DefaultLanguage и базовые enum-значения. Принимает канонический путь корня: Конфигурация или Расширение.',
    schemaKeys: { path: false, configuration: true, detailed: true, maxErrors: true },
  },
  {
    name: 'onecdev_metadata_info',
    title: 'Информация об объекте метаданных',
    description: 'Возвращает структуру объекта: реквизиты, табличные части, формы, команды, макеты. Принимает канонический путь объекта: Справочники.Контрагенты, Документы.РасходТовара, РегистрыСведений.КурсыВалют, Перечисления.СтатусыЗаказа и т.п.',
    schemaKeys: { path: false, configuration: true, mode: true, name: true, limit: true, offset: true },
  },
  {
    name: 'onecdev_validate_metadata',
    title: 'Валидировать объект метаданных',
    description: 'Проверяет XML объекта, тип, имя, UUID, дочерние элементы и связанные файлы. Принимает канонический путь объекта (Справочники.Контрагенты) либо массив таких путей через `paths` для пакетной проверки.',
    schemaKeys: { path: true, paths: true, configuration: true, detailed: true, maxErrors: true },
  },
  {
    name: 'onecdev_subsystem_info',
    title: 'Информация о подсистеме',
    description: 'Возвращает свойства подсистемы, состав, дерево дочерних подсистем и CommandInterface.xml. Принимает канонический путь подсистемы: Подсистема.Продажи.Розница.',
    schemaKeys: { path: false, configuration: true, mode: true, name: true, limit: true, offset: true },
  },
  {
    name: 'onecdev_validate_subsystem',
    title: 'Валидировать подсистему',
    description: 'Проверяет XML подсистемы: свойства, Content, ChildObjects, файлы и CommandInterface.xml. Принимает канонический путь подсистемы: Подсистема.Продажи.Розница.',
    schemaKeys: { path: false, configuration: true, detailed: true, maxErrors: true },
  },
  {
    name: 'onecdev_mxl_info',
    title: 'Информация о MXL-макете',
    description: 'Возвращает области, параметры, текст и статистику табличного документа. Принимает канонический путь макета: Справочники.X.Макет.СчетФактура или ОбщиеМакеты.X.',
    schemaKeys: { path: false, configuration: true, withText: true, maxParams: true, limit: true, offset: true },
  },
  {
    name: 'onecdev_validate_mxl',
    title: 'Валидировать MXL-макет',
    description: 'Проверяет Template.xml табличного документа: строки, колонки, палитры, области. Принимает канонический путь макета: Справочники.X.Макет.СчетФактура или ОбщиеМакеты.X.',
    schemaKeys: { path: false, configuration: true, detailed: true, maxErrors: true },
  },
  {
    name: 'onecdev_compile_mxl',
    title: 'Скомпилировать MXL-макет',
    description: 'Перезаписывает содержимое существующего MXL Template.xml из JSON DSL. Для нового макета сначала используй onecdev_add_template с templateType="Табличный документ". Принимает канонический путь существующего макета: Справочники.X.Макет.Y или ОбщиеМакеты.X.',
    schemaKeys: { path: false, configuration: true, definition: false },
  },
  {
    name: 'onecdev_decompile_mxl',
    title: 'Декомпилировать MXL-макет',
    description: 'Возвращает редактируемый JSON DSL по существующему Template.xml табличного документа. Принимает канонический путь макета: Справочники.X.Макет.СчетФактура или ОбщиеМакеты.X.',
    schemaKeys: { path: false, configuration: true },
  },
  {
    name: 'onecdev_skd_info',
    title: 'Информация о СКД',
    description: 'Возвращает наборы, запросы, поля, итоги, параметры и варианты СКД. Принимает канонический путь макета: Отчеты.X.Макет.ОсновнаяСхема.',
    schemaKeys: { path: false, configuration: true, mode: true, name: true, limit: true, offset: true },
  },
  {
    name: 'onecdev_validate_skd',
    title: 'Валидировать СКД',
    description: 'Проверяет Template.xml схемы компоновки данных: XML, дубли наборов, полей и параметров. Принимает канонический путь макета: Отчеты.X.Макет.ОсновнаяСхема.',
    schemaKeys: { path: false, configuration: true, detailed: true, maxErrors: true },
  },
  {
    name: 'onecdev_compile_skd',
    title: 'Скомпилировать СКД',
    description: 'Перезаписывает содержимое существующей СКД Template.xml из JSON DSL. Для новой СКД сначала используй onecdev_add_template с templateType="Схема компоновки данных". Принимает канонический путь существующего макета СКД.',
    schemaKeys: { path: false, configuration: true, definition: false },
  },
  {
    name: 'onecdev_edit_skd',
    title: 'Изменить СКД',
    description: 'Точечно редактирует Template.xml СКД: поля, итоги, параметры, запрос, выборку, фильтры. Принимает канонический путь макета: Отчеты.X.Макет.ОсновнаяСхема.',
    schemaKeys: {
      path: false, configuration: true, operation: false, value: false,
      dataSet: true, variant: true, noSelection: true,
    },
  },
  {
    name: 'onecdev_add_help',
    title: 'Добавить встроенную справку',
    description: 'Создаёт Ext/Help.xml и Ext/Help/<lang>.html для объекта и проставляет IncludeHelpInContents у форм при отсутствии. Принимает канонический путь объекта: Справочники.Контрагенты.',
    schemaKeys: { path: false, configuration: true, lang: true, title: true },
  },
  {
    name: 'onecdev_create_epf',
    title: 'Создать внешнюю обработку EPF',
    description: 'Создаёт минимальные XML-исходники внешней обработки: корневой XML, каталог Ext и ObjectModule.bsl. ' + WRITE_PATH_HINT,
    schemaKeys: { name: false, synonym: true, outputDir: false },
  },
  {
    name: 'onecdev_create_erf',
    title: 'Создать внешний отчёт ERF',
    description: 'Создаёт минимальные XML-исходники внешнего отчёта; опционально добавляет основную СКД и привязку MainDataCompositionSchema. ' + WRITE_PATH_HINT,
    schemaKeys: { name: false, synonym: true, outputDir: false, withSkd: true },
  },
  {
    name: 'onecdev_validate_external_object',
    title: 'Валидировать EPF/ERF XML',
    description: 'Проверяет структуру XML-исходников внешней обработки или отчёта: InternalInfo, Properties, ChildObjects, ссылки и файлы.',
    schemaKeys: { objectPath: false, detailed: true, maxErrors: true },
  },
  {
    name: 'onecdev_epf_bsp_init',
    title: 'Добавить регистрацию БСП',
    description: 'Добавляет функцию СведенияОВнешнейОбработке в ObjectModule.bsl внешней обработки/отчёта и базовый обработчик команды. ' + WRITE_PATH_HINT,
    schemaKeys: { objectPath: false, kind: false, targets: true },
  },
  {
    name: 'onecdev_epf_bsp_add_command',
    title: 'Добавить команду БСП',
    description: 'Добавляет команду в СведенияОВнешнейОбработке и создаёт/дополняет серверный, клиентский или печатный обработчик. ' + WRITE_PATH_HINT,
    schemaKeys: { objectPath: false, identifier: false, commandType: true, presentation: true, formModulePath: true },
  },
  {
    name: 'onecdev_form_info',
    title: 'Информация о форме',
    description: 'Возвращает структуру управляемой формы: иерархию элементов, реквизиты, команды и события. Принимает канонический путь формы: Справочники.Контрагенты.Форма.ФормаСписка или общую форму ОбщиеФормы.X.',
    schemaKeys: { path: false, configuration: true, expand: true, limit: true, offset: true },
  },
  {
    name: 'onecdev_validate_form',
    title: 'Валидировать форму',
    description: 'Проверяет Form.xml: версию, уникальность ID внутри каждого пространства нумерации (элементы формы / реквизиты / команды / колонки таблицы отдельно — не по всему файлу), DataPath, CommandName, события, callType, типы. Регион <BaseForm> (копия базовой формы в расширении) из проверки уникальности исключается целиком. Принимает канонический путь формы: Справочники.Контрагенты.Форма.ФормаСписка или ОбщиеФормы.X.',
    schemaKeys: { path: false, configuration: true, detailed: true, maxErrors: true },
  },
  {
    name: 'onecdev_add_form',
    title: 'Добавить форму',
    description: 'Создаёт управляемую форму у объекта: Forms/<Имя>.xml, Form.xml, Module.bsl, регистрирует <Form>Имя</Form> в ChildObjects. parentPath — канонический путь объекта-владельца (Справочники.Контрагенты); name — идентификатор формы 1С (ФормаЭлемента/ФормаСписка/…).',
    schemaKeys: {
      parentPath: false, name: false, configuration: true, purpose: true,
      synonym: true, setDefault: true, autoFill: true,
    },
  },
  {
    name: 'onecdev_remove_form',
    title: 'Удалить форму',
    description: 'Удаляет форму у объекта: каталог формы, дескриптор Forms/<Имя>.xml, снимает регистрацию из ChildObjects и очищает DefaultForm/DefaultObjectForm/… Принимает канонический путь формы: Справочники.Контрагенты.Форма.ФормаСписка.',
    schemaKeys: { path: false, configuration: true },
  },
  {
    name: 'onecdev_compile_form',
    title: 'Скомпилировать форму',
    description: 'Перезаписывает Form.xml из JSON DSL (целиком). Для создания новой формы с регистрацией в объекте и Module.bsl используй onecdev_add_form. Принимает канонический путь существующей формы: Справочники.X.Форма.Y или ОбщиеФормы.X.',
    schemaKeys: { path: false, configuration: true, definition: true, fromObject: true },
  },
  {
    name: 'onecdev_edit_form',
    title: 'Изменить форму',
    description: 'Точечно добавляет элементы, реквизиты, команды и события в существующий Form.xml. Не перезаписывает форму целиком (в отличие от compile). Принимает канонический путь формы: Справочники.X.Форма.Y или ОбщиеФормы.X.',
    schemaKeys: { path: false, configuration: true, definition: false },
  },
  {
    name: 'onecdev_compile_subsystem',
    title: 'Создать подсистему',
    description: 'Создаёт XML подсистемы из JSON DSL и регистрирует её в Configuration.xml или родительской подсистеме. parentPath — канонический путь: Конфигурация / Расширение (по умолчанию) или Подсистема.X.Y.',
    schemaKeys: { parentPath: true, configuration: true, definition: false },
  },
  {
    name: 'onecdev_edit_subsystem_content',
    title: 'Изменить состав подсистемы',
    description: 'Добавляет и убирает объекты из Content подсистемы по каноническим путям объектов (например, Справочники.Товары, Документы.ЗаказПокупателя); английские ссылки вида Catalog.Товары отвергаются. Свойства подсистемы — через onecdev_get_properties и onecdev_set_property_by_path. Принимает канонический путь подсистемы: Подсистема.Продажи.Розница.',
    schemaKeys: { path: false, configuration: true, add: true, remove: true },
  },
  {
    name: 'onecdev_edit_command_interface',
    title: 'Изменить командный интерфейс',
    description: 'Редактирует CommandInterface.xml подсистемы: hide/show/place/order/subsystem-order/group-order. Принимает канонический путь подсистемы: Подсистема.Продажи.Розница. CommandInterface.xml ищется рядом с её XML; createIfMissing создаёт его, если отсутствует.',
    schemaKeys: { path: false, configuration: true, createIfMissing: true, operations: false },
  },
  {
    name: 'onecdev_validate_command_interface',
    title: 'Валидировать командный интерфейс',
    description: 'Проверяет CommandInterface.xml: разделы, порядок, ссылки команд, дубли и форматы списков. Принимает канонический путь подсистемы: Подсистема.Продажи.Розница.',
    schemaKeys: { path: false, configuration: true, detailed: true, maxErrors: true },
  },
  {
    name: 'onecdev_role_info',
    title: 'Информация о правах роли',
    description: 'Возвращает разрешённые/запрещённые права, RLS и шаблоны ограничений из Rights.xml. Принимает канонический путь роли: Роли.БазовыеПрава.',
    schemaKeys: { path: false, configuration: true, showDenied: true, limit: true, offset: true },
  },
  {
    name: 'onecdev_validate_role',
    title: 'Валидировать роль',
    description: 'Проверяет Rights.xml роли: XML, глобальные флаги, права объектов, RLS, шаблоны и регистрацию в Configuration.xml. Принимает канонический путь роли: Роли.БазовыеПрава.',
    schemaKeys: { path: false, configuration: true, detailed: true, maxErrors: true },
  },
  {
    name: 'onecdev_compile_role',
    title: 'Создать роль из DSL',
    description: 'Создаёт Roles/<Имя>.xml и Roles/<Имя>/Ext/Rights.xml из JSON DSL и регистрирует роль в Configuration.xml через ChildObjects. DefaultRoles не затрагивается. parentPath — канонический путь корня: Конфигурация (по умолчанию) или Расширение.',
    schemaKeys: { parentPath: true, configuration: true, definition: false },
  },
  {
    name: 'onecdev_edit_role',
    title: 'Точечное редактирование прав роли',
    description: 'Применяет операции к Rights.xml роли. Объекты задаются именами 1С с типами (Catalog.Контрагенты или Справочник.Контрагенты). Поддерживаются операции: grant/revoke/setRls/setFlags/addTemplate/removeTemplate. Принимает канонический путь роли: Роли.БазовыеПрава.',
    schemaKeys: { path: false, configuration: true, operations: false },
  },
  {
    name: 'onecdev_list_default_roles',
    title: 'Список ролей по умолчанию',
    description: 'Возвращает текущий список <DefaultRoles> из Configuration.xml. Принимает канонический путь корня: Конфигурация или Расширение.',
    schemaKeys: { path: false, configuration: true },
  },
  {
    name: 'onecdev_add_default_role',
    title: 'Добавить роль в DefaultRoles',
    description: 'Добавляет роль в <DefaultRoles> Configuration.xml. role — имя роли (БазовыеПрава) или полная ссылка (Role.БазовыеПрава). Принимает канонический путь корня: Конфигурация или Расширение.',
    schemaKeys: { path: false, configuration: true, role: false },
  },
  {
    name: 'onecdev_remove_default_role',
    title: 'Удалить роль из DefaultRoles',
    description: 'Убирает роль из <DefaultRoles> Configuration.xml. role — имя роли (БазовыеПрава) или полная ссылка (Role.БазовыеПрава). Принимает канонический путь корня: Конфигурация или Расширение.',
    schemaKeys: { path: false, configuration: true, role: false },
  },
  {
    name: 'onecdev_set_default_roles',
    title: 'Задать список DefaultRoles',
    description: 'Полностью заменяет список <DefaultRoles> в Configuration.xml. Каждое имя нормализуется в форму Role.<Имя>. Принимает канонический путь корня: Конфигурация или Расширение.',
    schemaKeys: { path: false, configuration: true, roles: false },
  },
  {
    name: 'onecdev_create_configuration',
    title: 'Создать пустую конфигурацию',
    description: 'Создаёт scaffold CF: Configuration.xml и Languages/Русский.xml. ' + WRITE_PATH_HINT,
    schemaKeys: {
      name: false, synonym: true, outputDir: false, version: true,
      vendor: true, compatibilityMode: true,
    },
  },
  {
    name: 'onecdev_create_extension',
    title: 'Создать расширение',
    description: 'Создаёт scaffold CFE: Configuration.xml, язык и опциональную основную роль. ' + WRITE_PATH_HINT,
    schemaKeys: {
      name: false, synonym: true, namePrefix: true, outputDir: false, purpose: true,
      version: true, vendor: true, compatibilityMode: true, configPath: true, noRole: true,
    },
  },
  {
    name: 'onecdev_dump_cf',
    title: 'Выгрузить конфигурацию в CF-файл',
    description: 'Выгружает конфигурацию базы в бинарный файл через пакетный Конфигуратор: основную конфигурацию в .cf, расширение — в .cfe (если задан extensionName). Файл появляется на целевом пути только при успешном завершении; overwrite разрешает заменить существующий файл. Для выгрузки ВСЕХ расширений базы одной операцией используйте onecdev_dump_all_cfe — этот инструмент работает с одним объектом за вызов. ' + WRITE_PATH_HINT,
    schemaKeys: { outputFile: false, extensionName: true, overwrite: true },
  },
  {
    name: 'onecdev_load_cf',
    title: 'Загрузить конфигурацию из CF-файла',
    description: 'Загружает конфигурацию из бинарного файла в базу через пакетный Конфигуратор: .cf — в основную конфигурацию, .cfe — в расширение (если задан extensionName; несуществующее расширение при этом создаётся в базе). Операция необратима и требует confirm: true. Конфигурация БАЗЫ при загрузке не обновляется — примените изменения отдельно через applyToDatabase: true. XML-выгрузка проекта после загрузки перестаёт соответствовать базе: выполните импорт конфигураций.',
    schemaKeys: { inputFile: false, extensionName: true, confirm: false, applyToDatabase: true },
  },
  {
    name: 'onecdev_dump_all_cfe',
    title: 'Выгрузить все расширения базы в CFE-файлы',
    description: 'Выгружает КАЖДОЕ подключённое к базе расширение в отдельный .cfe-файл каталога outputDir. Список расширений берётся у самой базы; рядом с файлами пишется манифест cfe-dump.json, по которому загрузка восстанавливает исходные имена расширений (имя файла санитизируется необратимо). Отказ по отдельному расширению не останавливает операцию: такие расширения возвращаются в failed, их прежние файлы остаются нетронутыми. overwrite разрешает заменять уже существующие файлы каталога. ' + WRITE_PATH_HINT,
    schemaKeys: { outputDir: false, overwrite: true },
  },
  {
    name: 'onecdev_load_all_cfe',
    title: 'Загрузить все расширения базы из CFE-файлов',
    description: 'Загружает в базу КАЖДОЕ расширение из .cfe-файлов каталога inputDir (имена восстанавливаются по манифесту cfe-dump.json). Операция необратима и требует confirm: true. При отказе на любом расширении загрузка ОСТАНАВЛИВАЕТСЯ: состояние сбойного расширения в базе неопределённо, остальные не трогаются. createMissing разрешает создавать в базе расширения, которых в ней ещё нет. Конфигурация БАЗЫ при загрузке не обновляется — примените изменения отдельно через applyToDatabase: true. XML-выгрузка проекта после загрузки перестаёт соответствовать базе: выполните импорт конфигураций.',
    schemaKeys: { inputDir: false, confirm: false, createMissing: true, applyToDatabase: true },
  },
  {
    name: 'onecdev_get_properties',
    title: 'Свойства объекта по пути',
    description: 'Возвращает ВСЕ свойства узла, включая readonly, со всеми допустимыми enum/multiEnum-значениями. Каждый контракт содержит propertyKey, title, kind, currentValue, supportedBySetProperty и notes. Свойства с kind= "metadataType" (Type/Source/CommandParameterType) сами список значений не несут — в notes указано, какой tool вызывать для смены и получения списка доступных типов.',
    schemaKeys: { path: false, configuration: true },
  },
  {
    name: 'onecdev_set_property_by_path',
    title: 'Изменить свойство по пути',
    description: 'Меняет простое свойство объекта по каноническому пути с проверками enum/boolean/readonly. Корневые свойства доступны по path="Конфигурация" или "Расширение". Для DefaultRoles удобнее onecdev_add_default_role / set_default_roles.',
    schemaKeys: { path: false, configuration: true, propertyKey: false, value: false },
  },
  {
    name: 'onecdev_set_properties',
    title: 'Пакетная смена свойств по пути',
    description: 'Меняет несколько простых свойств объекта за один вызов. properties — объект вида { propertyKey: value, ... }, ключи — английские имена свойств из onecdev_get_properties. Применяет последовательно, в отчёте показывает результат каждой пары. Для типов (Type/Source/CommandParameterType) используй onecdev_set_type — set_properties их пропустит.',
    schemaKeys: { path: false, configuration: true, properties: false },
  },
  {
    name: 'onecdev_list_available_types',
    title: 'Доступные типы 1С',
    description: 'Возвращает стандартные и конфигурационные типы для свойства Тип / Источник / Тип параметра команды. Для CFE показывает только собственные и заимствованные объекты текущего расширения. Используй русское поле value при вызове set_type.',
    schemaKeys: { path: true, configuration: true, propertyKey: true },
  },
  {
    name: 'onecdev_set_type',
    title: 'Изменить тип объекта',
    description: 'Меняет свойство Тип / Источник / Тип параметра команды по каноническому пути. Перед ссылочным типом вызови onecdev_list_available_types для того же path. Принимает русские имена типов и квалификаторы (длина/точность).',
    schemaKeys: {
      path: false, configuration: true, propertyKey: true, value: true, type: true, items: true,
      length: true, allowedLength: true, digits: true, fractionDigits: true, precision: true,
      allowedSign: true, dateFractions: true,
    },
  },
  {
    name: 'onecdev_rename_metadata',
    title: 'Переименовать метаданные',
    description: 'Переименовывает объект или дочерний элемент по каноническому пути. Для корневого объекта обновляет файл, каталог, ChildObjects и ссылки. Принимает канонический путь: Справочники.Контрагенты.',
    schemaKeys: { path: false, configuration: true, newName: false },
  },
  {
    name: 'onecdev_remove_metadata',
    title: 'Удалить метаданные',
    description: 'Удаляет объект или дочерний элемент по каноническому пути через общий сервис удаления (используется и UI). Не удаляй XML/каталоги вручную. Принимает канонический путь: Справочники.Контрагенты или Справочники.X.ИНН.',
    schemaKeys: { path: false, configuration: true, keepFiles: true },
  },
  {
    name: 'onecdev_cfe_borrow',
    title: 'Заимствовать объект в расширение',
    description: 'Заимствует объект, форму или дочерний элемент из CF в CFE через CfeBorrowService. ' + WRITE_PATH_HINT,
    schemaKeys: {
      configRoot: false, extensionRoot: false, typeName: false, objectName: false,
      formName: true, childTag: true, childName: true,
    },
  },
  {
    name: 'onecdev_cfe_patch_method',
    title: 'Добавить перехватчик метода CFE',
    description: 'Создаёт или дописывает BSL-модуль расширения перехватчиком &Перед/&После/&ИзменениеИКонтроль. path — канонический путь модуля расширения: Справочники.X.МодульОбъекта, Справочники.X.Форма.Y.МодульФормы, ОбщиеМодули.X. Модуль может пока отсутствовать.',
    schemaKeys: { extensionPath: false, path: false, methodName: false, interceptorType: false, context: true, isFunction: true },
  },
  {
    name: 'onecdev_cfe_diff',
    title: 'Анализ расширения CFE',
    description: 'Возвращает состав расширения, заимствованные объекты, BSL-перехватчики и опционально проверку переноса #Вставка.',
    schemaKeys: { extensionPath: false, configPath: true, mode: true },
  },
  {
    name: 'onecdev_execute_command',
    title: 'Выполнить команду расширения',
    description: 'Безопасный мост только для явно разрешённых команд расширения: refresh, importConfigurations, updateChangedConfigurations. '
      + 'importConfigurations и updateChangedConfigurations выбирают конфигурации без участия пользователя: '
      + 'configurations — имена конфигураций из onecdev_workspace_overview или из поля available прошлого ответа, без учёта регистра; '
      + 'all: true — все конфигурации (для updateChangedConfigurations — все изменённые). '
      + 'configurations и all взаимоисключающие и недопустимы для refresh. '
      + 'confirm: true подтверждает продолжение неинтерактивной операции (полная загрузка после отказа быстрой, ответ «Да» агенту Конфигуратора) '
      + 'и недопустим для refresh; без подтверждения возвращается decision-required с decision и continueWith. '
      + 'Без них единственная конфигурация обрабатывается сразу, а при нескольких возвращается invalid-selection. '
      + 'Ответ: command, outcome (done|no-changes|no-targets|cancelled|busy|failed|invalid-selection|decision-required), result (true при done/no-changes), '
      + 'heldBy при busy — выполняющаяся операция, completed/stoppedAt/error при done/failed, decision при decision-required, warnings и lockSync при наличии, '
      + 'reason (selection-required|unknown-names)/message/available/unknown при invalid-selection.',
    schemaKeys: { command: false, configurations: true, all: true, confirm: true },
  },
  {
    name: 'onecdev_get_environment',
    title: 'Настройки окружения проекта',
    description: 'Возвращает настройки подключения проекта из env.json: ibConnection (--ibconnection), dbUser (--db-user), platformPath (--path), v8Version (--v8version) и признак сохранённого пароля dbPasswordSet. Сам пароль не возвращается.',
    schemaKeys: {},
  },
  {
    name: 'onecdev_set_environment',
    title: 'Настроить окружение проекта',
    description: 'Записывает несекретные настройки подключения в env.json проекта: ibConnection (--ibconnection), dbUser (--db-user), platformPath (--path), v8Version (--v8version). Переданные поля заменяются, остальные и формат файла сохраняются. Смена ibConnection или dbUser сбрасывает сохранённый пароль; platformPath и v8Version допустимы только из установленных платформ 1С. Пароль в env.json не пишется — используйте onecdev_set_db_password.',
    schemaKeys: { ibConnection: true, dbUser: true, platformPath: true, v8Version: true },
  },
  {
    name: 'onecdev_set_db_password',
    title: 'Сохранить пароль базы в SecretStorage',
    description: 'Сохраняет пароль подключения к информационной базе в защищённом хранилище SecretStorage для проекта. Пустая строка или пробелы удаляют сохранённый пароль. Явная смена или очистка затирает legacy-поле --db-pwd в env.json. Значение пароля не возвращается и не пишется в журнал: в ответе только dbPasswordSet; в env.json пароль не записывается.',
    schemaKeys: { password: false },
  },
  {
    name: 'onecdev_repository_history',
    title: 'История хранилища',
    description: 'Версии хранилища конфигурации по протоколу сервера: номер, автор, дата, комментарий, метка и изменённые объекты. Принимает канонический путь: Конфигурация или Расширение — вся история; объект (Справочники.Контрагенты), его форма или макет (Справочники.X.Форма.Y, Справочники.X.Макет.Y), ОбщиеФормы.X, Подсистема.X.Y — история этого объекта. Более ранние версии — повторный вызов с beforeVersion = nextBeforeVersion. Только чтение.',
    schemaKeys: { path: false, configuration: true, limit: true, beforeVersion: true, maxChangesPerVersion: true },
  },
  {
    name: 'onecdev_repository_lock',
    title: 'Захватить в хранилище',
    description: 'Захватывает единицу хранилища по каноническому пути перед редактированием. Запуск Конфигуратора требует явного confirm: true; без него возвращается decision-required с continueWith. Повторный захват собственной единицы идемпотентен и не требует подтверждения.',
    schemaKeys: { path: false, configuration: true, recursive: true, confirm: true, conflictDecisionId: true, conflictResolution: true },
  },
  {
    name: 'onecdev_repository_unlock',
    title: 'Освободить захват',
    description: 'Освобождает единицу хранилища. force: true отменяет непомещённые правки в базе. При расхождении файлов возвращает decision-required с конфликтами и безопасными действиями; rollbackFiles: true откатывает файлы проекта к версии хранилища. По умолчанию оба флага false.',
    schemaKeys: { path: false, configuration: true, recursive: true, force: true, rollbackFiles: true, conflictDecisionId: true },
  },
  {
    name: 'onecdev_repository_status',
    title: 'Статусы захватов',
    description: 'Показывает статус захвата для одного канонического пути или массива путей. refresh: true обновляет статусы из хранилища перед чтением.',
    schemaKeys: { path: false, configuration: true, refresh: true },
  },
  {
    name: 'onecdev_repository_update',
    title: 'Получить из хранилища',
    description: 'Получает актуальную или указанную версию единицы хранилища без подтверждения в редакторе. '
      + 'При конфликтах синхронизирует чистые файлы, сохраняет конфликтные и возвращает decision-required с conflictDetails '
      + 'и decision (compare, replace, keep-local), продолжение — conflictDecisionId и conflictResolution. '
      + 'full: true — полное обновление корня конфигурации или расширения без подтверждения и предпроверки: при конфликтах '
      + 'возвращает outcome conflict, conflictDetails и pending, продолжите вызов с full: true, pendingId и resolution '
      + '(compare/replace/keep-local).',
    schemaKeys: { path: false, configuration: true, recursive: true, version: true, confirm: true, conflictDecisionId: true, conflictResolution: true, full: true, pendingId: true, resolution: true },
  },
  {
    name: 'onecdev_repository_commit',
    title: 'Поместить в хранилище',
    description: 'Помещает изменения единицы хранилища с непустым комментарием. '
      + 'Запуск Конфигуратора требует явного confirm: true; без него возвращается decision-required с continueWith без побочных эффектов. '
      + 'Если локальные изменения ещё не загружены в базу, с confirm: true они сначала загружаются в базу без интерактивных диалогов. '
      + 'keepLocked: true сохраняет захват после помещения; по умолчанию захват снимается. '
      + 'Ответ: путь, цель, исход, units, changedFiles, warnings, messages и decision при decision-required.',
    schemaKeys: { path: false, configuration: true, recursive: true, comment: false, keepLocked: true, confirm: true },
  },
  {
    name: 'onecdev_list_metadata_files',
    title: 'Список файлов исходных метаданных',
    description: 'Перечисляет реально существующие файлы исходных метаданных выбранного узла: XML объектов, дескрипторы и тела форм, дескрипторы и содержимое макетов, Rights.xml, CommandInterface.xml и вспомогательные XML. Возвращает относительные пути от корня конфигурации, вид файла, формат, размер и признак читаемости. Принимает канонический путь узла.',
    schemaKeys: { path: false, configuration: true, offset: true, limit: true },
  },
  {
    name: 'onecdev_read_metadata_file',
    title: 'Чтение файла исходных метаданных',
    description: 'Возвращает сырой текст файла исходных метаданных узла по каноническому пути: XML объекта, дескриптор или тело формы, дескриптор или содержимое макета, Rights.xml, CommandInterface.xml, вспомогательный XML/HTML/TXT. Укажите ровно одно из fileKind (структурный вид файла) или relativePath (путь из onecdev_list_metadata_files). Поддерживает постраничное чтение по строкам (offset/limit), сообщает размер, BOM, EOL и признак усечения. Бинарные файлы и BSL-модули не читаются.',
    schemaKeys: { path: false, configuration: true, fileKind: true, relativePath: true, offset: true, limit: true },
  },
];

suite('V8McpServer.registerTools — golden-каталог перед декомпозицией (характеризационный)', () => {
  test('регистрирует ровно 72 прямых tool (без учёта registerAllAddTools)', () => {
    const { tools } = registerAllTools(createBaselineServices());
    // registerAllAddTools добавляет ещё 45 root + 11 child = 56 tool-ов поверх
    // этих 72 — их каталог отдельно застрахован mcpAddTools.test.ts. Здесь
    // фиксируем именно прямые регистрации, чтобы дробление не потеряло и не
    // задвоило ни одну из них.
    assert.strictEqual(tools.size, EXPECTED_TOOLS.length + 56,
      `фактический размер каталога (${String(tools.size)}) разошёлся с ожидаемым (72 прямых + 56 add-tools)`);
    for (const expected of EXPECTED_TOOLS) {
      assert.ok(tools.has(expected.name), `должен быть зарегистрирован tool "${expected.name}"`);
    }
  });

  test('ровно 72 прямых tool описаны в эталоне EXPECTED_TOOLS (защита от рассинхронизации самого теста)', () => {
    assert.strictEqual(EXPECTED_TOOLS.length, 72);
    const uniqueNames = new Set(EXPECTED_TOOLS.map((tool) => tool.name));
    assert.strictEqual(uniqueNames.size, EXPECTED_TOOLS.length, 'имена tools в эталоне не должны повторяться');
  });

  for (const expected of EXPECTED_TOOLS) {
    test(`каталог: "${expected.name}" — title/description/inputSchema побайтово совпадают с эталоном`, () => {
      const { tools } = registerAllTools(createBaselineServices());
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
    const tool = registerAllTools(createBaselineServices()).tools.get('onecdev_edit_skd');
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

  return createBaselineServices({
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
    const result = await Promise.resolve(addForm.handler({ parentPath: 'Справочники.Контрагенты', name: 'ФормаСписка' }));
    assert.ok(!isErrorResult(result), `добавление формы не должно падать: ${extractText(result)}`);
    const parsed = JSON.parse(extractText(result)) as { changedFiles: string[] };
    assert.ok(parsed.changedFiles.length > 0, 'успешное добавление формы должно вернуть непустой changedFiles');
    assertGateFired(spy, parsed.changedFiles, 'add_form success');
    assert.ok(fs.existsSync(path.join(configRoot, 'Catalogs', 'Контрагенты', 'Forms', 'ФормаСписка', 'Ext', 'Form.xml')),
      'реальный Form.xml должен быть создан на диске (Forms/<Имя>/Ext/Form.xml)');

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
    };
    const server=new V8McpServer(createBaselineServices(),new ConfigurationXmlEditor(),'/tmp/onecdev-fixture','0.0.0-test',controller);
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
    };
    const server=new V8McpServer(createBaselineServices(),new ConfigurationXmlEditor(),'/tmp/onecdev-fixture','0.0.0-test',controller);
    const internals=server as unknown as {createSession():Promise<unknown>};
    McpServer.prototype.connect=()=>Promise.reject(new Error('connect failed'));
    try {
      await assert.rejects(internals.createSession(),/connect failed/);assert.equal(released,true);
      const withoutDebugging=new V8McpServer(createBaselineServices(),new ConfigurationXmlEditor(),'/tmp/onecdev-fixture','0.0.0-test') as unknown as {createSession():Promise<unknown>};
      await assert.rejects(withoutDebugging.createSession(),/connect failed/);
    }
    finally {Object.defineProperty(McpServer.prototype,'connect',original);}
  });

});
