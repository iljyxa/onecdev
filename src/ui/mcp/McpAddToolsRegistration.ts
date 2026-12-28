/**
 * Регистрация MCP-инструментов добавления метаданных.
 *
 * Корневые объекты добавляются одним инструментом `onecdev_add_metadata`
 * с обязательным `kind` — enum русских названий типов из `ROOT_ADD_KINDS` +
 * `META_TYPES` (без второго реестра). Дочерние элементы остаются отдельными
 * tools (`onecdev_add_attribute`, `onecdev_add_dimension`, `onecdev_add_column`, …),
 * чтобы у них сохранялись точечные контракты (`path`, `templateType`).
 *
 * Регистрация устроена фабриками `registerAddRootTool`/`registerAddChildTool` —
 * каждая регистрация — тонкая обёртка над `MetadataMutationService.addMetadata`,
 * без дублирующего кода и без новой бизнес-логики.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import * as path from 'path';
import * as z from 'zod/v4';
import type { ChildTag } from '../../domain/ChildTag';
import { META_TYPES, type MetaKind } from '../../domain/MetaTypes';
import type { TemplateType } from '../../infra/xml';
import type { MetadataMutationService } from '../commands/metadata/MetadataMutationService';
import type { McpMetadataPathService } from './McpMetadataPathService';
import type { McpPropertyService } from './McpPropertyService';
import {
  applyCreationProperties,
  createChildMetadataNode,
  createRootMetadataNode,
  readCreationPropertiesInput,
} from './McpAddToolProperties';

/**
 * Поддерживаемые типы макетов для `onecdev_add_template`/`onecdev_add_metadata`
 * (`kind = "Общий макет"`). Совпадает с `TemplateType` в `infra/xml/MetadataXmlCreator.ts`.
 */
const TEMPLATE_TYPES = [
  'SpreadsheetDocument',
  'TextDocument',
  'HTMLDocument',
  'BinaryData',
  'DataCompositionSchema',
  'DataCompositionAppearanceTemplate',
  'GraphicalSchema',
  'AddIn',
] as const;

/** Алиасы русских/английских имён типов макета для удобного ввода. */
const TEMPLATE_TYPE_ALIASES: Readonly<Record<string, TemplateType>> = {
  'spreadsheetdocument': 'SpreadsheetDocument',
  'табличныйдокумент': 'SpreadsheetDocument',
  'mxl': 'SpreadsheetDocument',
  'datacompositionschema': 'DataCompositionSchema',
  'схемакомпоновкиданных': 'DataCompositionSchema',
  'скд': 'DataCompositionSchema',
  'textdocument': 'TextDocument',
  'текстовыйдокумент': 'TextDocument',
  'текст': 'TextDocument',
  'htmldocument': 'HTMLDocument',
  'htmlдокумент': 'HTMLDocument',
  'html': 'HTMLDocument',
  'binarydata': 'BinaryData',
  'двоичныеданные': 'BinaryData',
  'datacompositionappearancetemplate': 'DataCompositionAppearanceTemplate',
  'макетоформлениякомпоновкиданных': 'DataCompositionAppearanceTemplate',
  'graphicalschema': 'GraphicalSchema',
  'графическаясхема': 'GraphicalSchema',
  'addin': 'AddIn',
  'внешняякомпонента': 'AddIn',
};

/** Имя консолидированного MCP-инструмента добавления корневых объектов. */
export const ROOT_ADD_TOOL_NAME = 'onecdev_add_metadata' as const;

/**
 * Список корневых типов метаданных, поддерживаемых `onecdev_add_metadata`.
 * Включает только типы из таблицы §1.1 канона: `group ∈ {common, top, documents-branch}`
 * и наличие `folder`. Из общего списка исключены `Bot`/`WebSocketClient`/`Interface`/
 * `PaletteColor` — у платформы их XML-структура отличается от того, что умеет
 * `MetadataXmlCreator.addRootObject`, и они не входят в каноническую таблицу путей.
 */
export const ROOT_ADD_KINDS: readonly MetaKind[] = [
  // group: common
  'Subsystem',
  'CommonModule',
  'SessionParameter',
  'Role',
  'CommonAttribute',
  'ExchangePlan',
  'FilterCriterion',
  'EventSubscription',
  'ScheduledJob',
  'FunctionalOption',
  'FunctionalOptionsParameter',
  'DefinedType',
  'SettingsStorage',
  'CommonCommand',
  'CommandGroup',
  'CommonForm',
  'CommonTemplate',
  'CommonPicture',
  'XDTOPackage',
  'WebService',
  'HTTPService',
  'WSReference',
  'IntegrationService',
  'StyleItem',
  'Style',
  'Language',
  // group: top
  'Constant',
  'Catalog',
  'Document',
  'DocumentJournal',
  'Enum',
  'Report',
  'DataProcessor',
  'ChartOfCharacteristicTypes',
  'ChartOfAccounts',
  'ChartOfCalculationTypes',
  'InformationRegister',
  'AccumulationRegister',
  'AccountingRegister',
  'CalculationRegister',
  'BusinessProcess',
  'Task',
  'ExternalDataSource',
  // group: documents-branch
  'DocumentNumerator',
  'Sequence',
];

/** Опция enum-аргумента `kind` для `onecdev_add_metadata`. */
export interface RootAddKindOption {
  readonly kind: MetaKind;
  readonly label: string;
  readonly pathSegment: string;
}

const ROOT_ADD_KIND_OPTIONS: readonly RootAddKindOption[] = ROOT_ADD_KINDS.map((kind) => {
  const def = META_TYPES[kind];
  return {
    kind,
    label: def.label,
    /* c8 ignore next -- все ROOT_ADD_KINDS имеют pathSegment; fallback защищает будущие виды META_TYPES */
    pathSegment: def.pathSegment ?? def.pluralLabel,
  };
});

const ROOT_ADD_KIND_LABELS = ROOT_ADD_KIND_OPTIONS.map((option) => option.label) as [string, ...string[]];

/** Детерминированный список опций `kind` (порядок `ROOT_ADD_KINDS`), кэшируется на модуле. */
export function rootAddKindOptions(): readonly RootAddKindOption[] {
  return ROOT_ADD_KIND_OPTIONS;
}

/** Находит `MetaKind` по русскому названию типа; нормализует пробелы и регистр ru-RU. */
export function resolveRootAddKindByLabel(label: string): MetaKind {
  const normalized = label.trim().toLocaleLowerCase('ru-RU');
  const option = ROOT_ADD_KIND_OPTIONS.find(
    (item) => item.label.toLocaleLowerCase('ru-RU') === normalized,
  );
  if (!option) {
    throw new Error(
      `Неизвестный kind "${label}". Допустимы: ${ROOT_ADD_KIND_OPTIONS.map((item) => item.label).join(', ')}.`,
    );
  }
  return option.kind;
}

/**
 * Дескриптор tool-а добавления дочернего элемента.
 *
 * `allowedOwnerKinds` — белый список типов корневого объекта-владельца,
 * который проверяется до вызова `addMetadata`. Это позволяет давать понятную
 * ошибку «измерение можно добавлять только в регистры» вместо разнотипных
 * сообщений из недр XML-конвертера.
 */
export interface ChildAddToolDescriptor {
  /** Имя MCP-инструмента, например `onecdev_add_attribute`. */
  readonly toolName: string;
  /**
   * `ChildTag` для XML-конвертера. Для колонок табличной части — литерал
   * `'Column'`, который `MetadataXmlCreator` обрабатывает специально.
   */
  readonly childTag: ChildTag | 'Column';
  /** Русская подпись типа дочернего элемента — для описания tool. */
  readonly russianLabel: string;
  /**
   * Список допустимых типов владельца. Для `Column` владельцем считается
   * табличная часть (узел `nodeKind === 'TabularSection'`); все остальные
   * tool-ы работают с корневым объектом метаданных.
   */
  readonly allowedOwnerKinds: readonly MetaKind[];
  /**
   * Указатель на то, что tool работает внутри табличной части. Поле задаётся
   * только для `onecdev_add_column` — отличает её от прочих дочерних tools.
   */
  readonly inTabularSection?: true;
  /**
   * Указатель на то, что tool работает внутри URL-шаблона HTTP-сервиса. Поле
   * задаётся только для `onecdev_add_method` — аналог `inTabularSection`
   * у `onecdev_add_column` (контейнер-владелец — узел `URLTemplate`).
   */
  readonly inUrlTemplate?: true;
}

// Форма добавляется через отдельный onecdev_add_form (см. V8McpServer) —
// в этом списке tools для добавления формы как тонкой обёртки нет.

/**
 * Владельцы, у которых `META_TYPES[kind].childTags` содержит тег дочернего
 * элемента. Рукописных списков владельцев здесь больше нет: они были вторым,
 * расходящимся с реестром источником правды (запрет №2 CLAUDE.md) — регистры
 * приходилось дописывать к `add_attribute` руками, а `add_template` не знал
 * журнал документов, планы, бизнес-процесс и задачу.
 */
function ownersWithChildTag(tag: ChildTag): readonly MetaKind[] {
  return Object.values(META_TYPES)
    .filter((def) => def.childTags?.includes(tag) === true)
    .map((def) => def.kind);
}

/**
 * Дескрипторы tools для добавления дочерних элементов.
 *
 * `onecdev_add_form` НЕ входит в этот список — для добавления формы есть
 * отдельный, более богатый, инструмент с аргументами `purpose`/`autoFill`/…
 * (см. `V8McpServer.registerTools()`).
 */
export const CHILD_ADD_TOOLS: readonly ChildAddToolDescriptor[] = [
  {
    toolName: 'onecdev_add_attribute',
    childTag: 'Attribute',
    russianLabel: 'реквизит',
    // Исключение из вывода: общий реквизит сам по себе объект-реквизит, у него
    // нет владельца с тегом `Attribute` в childTags.
    allowedOwnerKinds: [...ownersWithChildTag('Attribute'), 'CommonAttribute'],
  },
  {
    toolName: 'onecdev_add_addressing_attribute',
    childTag: 'AddressingAttribute',
    russianLabel: 'реквизит адресации',
    allowedOwnerKinds: ownersWithChildTag('AddressingAttribute'),
  },
  {
    toolName: 'onecdev_add_tabular_section',
    childTag: 'TabularSection',
    russianLabel: 'табличную часть',
    allowedOwnerKinds: ownersWithChildTag('TabularSection'),
  },
  {
    toolName: 'onecdev_add_command',
    childTag: 'Command',
    russianLabel: 'команду',
    allowedOwnerKinds: ownersWithChildTag('Command'),
  },
  {
    toolName: 'onecdev_add_template',
    childTag: 'Template',
    russianLabel: 'макет',
    allowedOwnerKinds: ownersWithChildTag('Template'),
  },
  {
    toolName: 'onecdev_add_dimension',
    childTag: 'Dimension',
    russianLabel: 'измерение',
    allowedOwnerKinds: ownersWithChildTag('Dimension'),
  },
  {
    toolName: 'onecdev_add_resource',
    childTag: 'Resource',
    russianLabel: 'ресурс',
    allowedOwnerKinds: ownersWithChildTag('Resource'),
  },
  {
    toolName: 'onecdev_add_enum_value',
    childTag: 'EnumValue',
    russianLabel: 'значение перечисления',
    allowedOwnerKinds: ownersWithChildTag('EnumValue'),
  },
  {
    toolName: 'onecdev_add_column',
    childTag: 'Column',
    russianLabel: 'колонку табличной части',
    // Исключение из вывода: `Column` не входит в `ChildTag` (колонка ТЧ
    // сериализуется тегом `Attribute` внутри контейнера), владелец колонки —
    // сама табличная часть.
    allowedOwnerKinds: ['TabularSection'],
    inTabularSection: true,
  },
  {
    toolName: 'onecdev_add_url_template',
    childTag: 'URLTemplate',
    russianLabel: 'URL-шаблон',
    allowedOwnerKinds: ownersWithChildTag('URLTemplate'),
  },
  {
    toolName: 'onecdev_add_method',
    childTag: 'Method',
    russianLabel: 'метод',
    allowedOwnerKinds: ownersWithChildTag('Method'),
    inUrlTemplate: true,
  },
];

/** Корневые add-виды, у которых создаваемый объект имеет свойство `Type`. */
export const TYPED_ROOT_ADD_KINDS: ReadonlySet<MetaKind> = new Set([
  'SessionParameter',
  'CommonAttribute',
  'DefinedType',
  'Constant',
]);

/** Дочерние add-элементы, у которых создаваемый элемент имеет свойство `Type`. */
export const TYPED_CHILD_ADD_TAGS: ReadonlySet<ChildTag | 'Column'> = new Set([
  'Attribute',
  'AddressingAttribute',
  'Dimension',
  'Resource',
  'Column',
]);

/** Тип callback-а пост-мутации, переиспользует существующий путь в `V8McpServer`. */
export type AfterMutationCallback = (changedFiles: readonly string[]) => void;
/** Обёртка `wrapAsync` `V8McpServer` — возвращает `CallToolResult` с JSON-выдачей. */
export type WrapAsyncFn = (fn: () => Promise<unknown>) => Promise<CallToolResult>;

/** Параметры регистрации tool-а — то, что приходит из `V8McpServer.registerTools()`. */
export interface RegistrationContext {
  readonly paths: McpMetadataPathService;
  readonly mutations: MetadataMutationService;
  readonly properties: McpPropertyService;
  readonly afterMutation: AfterMutationCallback;
  readonly wrapAsync: WrapAsyncFn;
}

/**
 * Регистрирует все tool-ы добавления (корневые + дочерние).
 * Вызывается из `V8McpServer.registerTools()` один раз для каждой сессии.
 */
export function registerAllAddTools(server: McpServer, ctx: RegistrationContext): void {
  registerAddRootTool(server, ctx);
  for (const descriptor of CHILD_ADD_TOOLS) {
    registerAddChildTool(server, descriptor, ctx);
  }
}

/** Регистрирует единый tool добавления корневых объектов `onecdev_add_metadata`. */
export function registerAddRootTool(server: McpServer, ctx: RegistrationContext): void {
  server.registerTool(
    ROOT_ADD_TOOL_NAME,
    {
      title: 'Добавить корневой объект метаданных',
      description: 'Добавляет корневой объект метаданных: kind — русское название из enum (например, "Справочник"), '
        + 'name; configuration при нескольких корнях; для "Общий макет" templateType; '
        + 'synonym, comment, properties, type — сразу при создании. '
        + 'Дочерние — onecdev_add_*, подсистемы — onecdev_compile_subsystem.',
      inputSchema: z.object({
        kind: z.enum(ROOT_ADD_KIND_LABELS),
        name: z.string(),
        configuration: z.string().optional(),
        templateType: z.string().optional(),
        ...creationPropertiesShape(true),
      }),
      annotations: { destructiveHint: true },
    },
    async (args: Record<string, unknown>) => ctx.wrapAsync(async () => {
      const kind = resolveRootAddKindByLabel(z.string().parse(args.kind));
      const name = z.string().parse(args.name);
      const configuration = optionalString(args.configuration);
      const creationInput = readCreationPropertiesInput(args);
      const templateType = kind === 'CommonTemplate'
        ? normalizeTemplateTypeInput(args.templateType)
        : undefined;
      const { configRoot, configKind, namePrefix } = resolveConfigContext(ctx.paths, configuration);
      const result = await ctx.mutations.addMetadata({
        target: {
          kind: 'root',
          configRoot,
          configKind,
          targetKind: kind,
          namePrefix,
        },
        name,
        templateType,
      });
      if (result.success) {
        const outcome = applyCreationProperties(
          ctx.properties,
          createRootMetadataNode(kind, configRoot, name),
          creationInput,
        );
        const changedFiles = new Set(result.changedFiles);
        for (const file of outcome.changedFiles) {
          changedFiles.add(file);
        }
        ctx.afterMutation([...changedFiles]);
        if (outcome.report) {
          return { ...result, changedFiles: [...changedFiles], properties: outcome.report };
        }
      }
      return result;
    }),
  );
}

/**
 * Регистрирует tool добавления дочернего элемента по дескриптору.
 *
 * Сценарии:
 *  - `inTabularSection: true` — `path` должен указывать на табличную часть
 *    (узел `TabularSection`); из него берётся `ownerObjectXmlPath` и
 *    `tabularSectionName = node.textLabel`.
 *  - Обычный дочерний — `path` указывает на корневой объект; используется
 *    его `xmlPath` как `ownerObjectXmlPath`.
 */
export function registerAddChildTool(
  server: McpServer,
  descriptor: ChildAddToolDescriptor,
  ctx: RegistrationContext,
): void {
  const inputShape: Record<string, z.ZodType> = {
    path: z.string(),
    name: z.string(),
    configuration: z.string().optional(),
    ...creationPropertiesShape(TYPED_CHILD_ADD_TAGS.has(descriptor.childTag)),
  };
  if (descriptor.childTag === 'Template') {
    inputShape.templateType = z.string().optional();
  }

  server.registerTool(
    descriptor.toolName,
    {
      title: `Добавить ${descriptor.russianLabel}`,
      description: buildChildDescription(descriptor),
      inputSchema: z.object(inputShape),
      annotations: { destructiveHint: true },
    },
    async (args: Record<string, unknown>) => ctx.wrapAsync(async () => {
      const ownerPath = z.string().parse(args.path);
      const name = z.string().parse(args.name);
      const configuration = optionalString(args.configuration);
      const creationInput = readCreationPropertiesInput(args);
      const templateType = descriptor.childTag === 'Template'
        ? normalizeTemplateTypeInput(args.templateType)
        : undefined;
      const node = ctx.paths.resolveNode(ownerPath, configuration);

      // Колонка ТЧ: узел-владелец должен быть TabularSection; имя ТЧ — textLabel.
      if (descriptor.inTabularSection) {
        if (node.nodeKind !== 'TabularSection' || !node.metaContext?.ownerObjectXmlPath) {
          throw new Error(
            `Путь "${ownerPath}" должен указывать на табличную часть ` +
            `(Справочники.X.КонтактныеЛица), получено ${node.nodeKind}.`,
          );
        }
        const result = await ctx.mutations.addMetadata({
          target: {
            kind: 'child',
            ownerObjectXmlPath: node.metaContext.ownerObjectXmlPath,
            childTag: 'Column',
            tabularSectionName: node.textLabel,
          },
          name,
          templateType,
        });
        return finalizeChildAdd(result, descriptor.childTag, node, name, creationInput, ctx);
      }

      // Метод HTTP-сервиса: узел-владелец — URL-шаблон; имя шаблона — textLabel
      // (симметрично колонке ТЧ). Метод кладётся во вложенный <ChildObjects> шаблона.
      if (descriptor.inUrlTemplate) {
        if (node.nodeKind !== 'URLTemplate' || !node.metaContext?.ownerObjectXmlPath) {
          throw new Error(
            `Путь "${ownerPath}" должен указывать на URL-шаблон ` +
            `(HTTPСервисы.X.URLШаблон.Y), получено ${node.nodeKind}.`,
          );
        }
        const result = await ctx.mutations.addMetadata({
          target: {
            kind: 'child',
            ownerObjectXmlPath: node.metaContext.ownerObjectXmlPath,
            childTag: 'Method',
            urlTemplateName: node.textLabel,
          },
          name,
          templateType,
        });
        return finalizeChildAdd(result, 'Method', node, name, creationInput, ctx);
      }

      // Обычный дочерний: владелец — сам корневой объект (метаконтекста нет).
      if (node.metaContext || !node.xmlPath) {
        throw new Error(
          `Путь "${ownerPath}" должен указывать на корневой объект метаданных ` +
          `(Справочники.X, Документы.X, РегистрыСведений.X), получено ${node.nodeKind}.`,
        );
      }
      if (!descriptor.allowedOwnerKinds.includes(node.nodeKind)) {
        throw new Error(
          `Дочерний элемент «${descriptor.russianLabel}» нельзя добавить к ` +
          `${describeOwnerKind(node.nodeKind)} — допустимы только: ` +
          `${descriptor.allowedOwnerKinds.map(describeOwnerKind).join(', ')}.`,
        );
      }
      const result = await ctx.mutations.addMetadata({
        target: {
          kind: 'child',
          ownerObjectXmlPath: node.xmlPath,
          childTag: descriptor.childTag,
        },
        name,
        templateType,
      });
      return finalizeChildAdd(result, descriptor.childTag, node, name, creationInput, ctx);
    }),
  );
}

/** Общие опциональные аргументы создания: синоним/комментарий/свойства и type для типизированных. */
function creationPropertiesShape(withType: boolean): Record<string, z.ZodType> {
  return {
    synonym: z.string().optional(),
    comment: z.string().optional(),
    properties: z.record(z.string(), z.unknown()).optional(),
    ...(withType ? { type: z.unknown().optional() } : {}),
  };
}

function finalizeChildAdd(
  result: {
    readonly success: boolean;
    readonly changedFiles: readonly string[];
  },
  childTag: ChildTag | 'Column',
  ownerNode: Parameters<typeof createChildMetadataNode>[1],
  name: string,
  creationInput: ReturnType<typeof readCreationPropertiesInput>,
  ctx: RegistrationContext,
): unknown {
  if (!result.success) {
    return result;
  }
  const outcome = applyCreationProperties(
    ctx.properties,
    createChildMetadataNode(childTag, ownerNode, name),
    creationInput,
  );
  const changedFiles = new Set(result.changedFiles);
  for (const file of outcome.changedFiles) {
    changedFiles.add(file);
  }
  ctx.afterMutation([...changedFiles]);
  return outcome.report
    ? { ...result, changedFiles: [...changedFiles], properties: outcome.report }
    : result;
}

/**
 * Возвращает `configRoot`/`configKind`/`namePrefix` для добавления корня.
 * Использует `paths.getWorkspaceOverview()`: уже отдаёт нормализованные
 * данные, выбираемые тем же способом, что и UI-навигатор.
 */
function resolveConfigContext(
  paths: McpMetadataPathService,
  configuration: string | undefined,
): { readonly configRoot: string; readonly configKind: 'cf' | 'cfe'; readonly namePrefix: string } {
  const overview = paths.getWorkspaceOverview();
  const all = [...overview.mainConfigurations, ...overview.extensions];
  if (all.length === 0) {
    throw new Error('Не найдено ни одной конфигурации или расширения для добавления объекта.');
  }
  if (configuration === undefined) {
    if (all.length > 1) {
      throw new Error(
        `Укажите configuration. Найдено несколько конфигураций: ${all.map((item) => item.configuration).join(', ')}.`,
      );
    }
    return contextFromEntry(all[0]);
  }
  const normalized = configuration.trim().toLocaleLowerCase('ru-RU');
  const match = all.find((item) => (
    item.configuration.toLocaleLowerCase('ru-RU') === normalized
    || path.basename(item.rootPath).toLocaleLowerCase('ru-RU') === normalized
    || item.rootPath.toLocaleLowerCase('ru-RU') === normalized
  ));
  if (!match) {
    throw new Error(
      `Конфигурация "${configuration}" не найдена. Доступные: ${all.map((item) => item.configuration).join(', ')}.`,
    );
  }
  return contextFromEntry(match);
}

function contextFromEntry(
  entry: { readonly rootPath: string; readonly kind: 'cf' | 'cfe'; readonly namePrefix: string },
): { readonly configRoot: string; readonly configKind: 'cf' | 'cfe'; readonly namePrefix: string } {
  return {
    configRoot: entry.rootPath,
    configKind: entry.kind,
    namePrefix: entry.namePrefix,
  };
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function normalizeTemplateTypeInput(value: unknown): TemplateType | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const normalized = value.trim().toLocaleLowerCase('ru-RU').replace(/ё/g, 'е').replace(/[\s_-]+/g, '');
  if (normalized.length === 0) {
    return undefined;
  }
  // Сначала прямое совпадение (как раз для канонического `SpreadsheetDocument`).
  const direct = (TEMPLATE_TYPES as readonly string[]).find((candidate) => candidate.toLocaleLowerCase('ru-RU') === normalized);
  if (direct) {
    return direct as TemplateType;
  }
  if (Object.prototype.hasOwnProperty.call(TEMPLATE_TYPE_ALIASES, normalized)) {
    return TEMPLATE_TYPE_ALIASES[normalized];
  }
  throw new Error(
    `Неподдерживаемый тип макета "${value}". Допустимы: ` +
    'Табличный документ (SpreadsheetDocument), Текстовый документ (TextDocument), ' +
    'HTML-документ (HTMLDocument), Двоичные данные (BinaryData), ' +
    'Схема компоновки данных (DataCompositionSchema), ' +
    'Макет оформления компоновки данных (DataCompositionAppearanceTemplate), ' +
    'Графическая схема (GraphicalSchema), Внешняя компонента (AddIn); ' +
    'алиасы: mxl, скд, текст, html.',
  );
}

function buildChildDescription(descriptor: ChildAddToolDescriptor): string {
  return `${buildChildDescriptionBody(descriptor)} ${creationArgumentsHint(TYPED_CHILD_ADD_TAGS.has(descriptor.childTag))}`;
}

function creationArgumentsHint(withType: boolean): string {
  return withType
    ? 'synonym, comment, properties, type — сразу при создании.'
    : 'synonym, comment, properties — сразу при создании.';
}

function buildChildDescriptionBody(descriptor: ChildAddToolDescriptor): string {
  if (descriptor.inTabularSection) {
    return 'Добавляет колонку (реквизит ТЧ). path — канонический путь табличной части '
      + '(Справочники.Контрагенты.КонтактныеЛица); name — имя колонки.';
  }
  if (descriptor.inUrlTemplate) {
    return 'Добавляет метод HTTP-сервиса. path — канонический путь URL-шаблона '
      + '(HTTPСервисы.X.URLШаблон.Y); name — имя метода.';
  }
  if (descriptor.childTag === 'URLTemplate') {
    return 'Добавляет URL-шаблон HTTP-сервису. path — канонический путь сервиса '
      + '(HTTPСервисы.Обмен); name — имя шаблона.';
  }
  if (descriptor.childTag === 'Template') {
    return 'Добавляет макет объекту. path — канонический путь владельца (Справочники.Контрагенты); '
      + 'name; templateType — тип содержимого (Табличный документ, СКД, …).';
  }
  if (descriptor.childTag === 'AddressingAttribute') {
    return 'Добавляет реквизит адресации задаче. path — канонический путь задачи '
      + '(Задачи.ВыполнитьПоручение); name.';
  }
  if (descriptor.childTag === 'Dimension' || descriptor.childTag === 'Resource') {
    return `Добавляет ${descriptor.russianLabel} в регистр. path — канонический путь регистра `
      + '(РегистрыСведений.КурсыВалют); name.';
  }
  if (descriptor.childTag === 'EnumValue') {
    return 'Добавляет значение перечисления. path — канонический путь перечисления '
      + '(Перечисления.СтатусыЗаказа); name.';
  }
  if (descriptor.childTag === 'TabularSection') {
    return 'Добавляет табличную часть объекту. path — канонический путь владельца '
      + '(Справочники.Контрагенты); name.';
  }
  if (descriptor.childTag === 'Command') {
    return 'Добавляет команду объекту. path — канонический путь владельца '
      + '(Справочники.Контрагенты); name.';
  }
  return `Добавляет ${descriptor.russianLabel} объекту. path — канонический путь владельца `
    + '(Справочники.Контрагенты); name.';
}

function describeOwnerKind(kind: MetaKind): string {
  return META_TYPES[kind].label;
}
