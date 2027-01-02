/**
 * Единый каталог JSON DSL для MCP-инструментов форм, MXL и СКД (#351).
 *
 * Здесь живут Zod-схемы (источник и JSON Schema для `tools/list`, и валидация
 * сервисов), примеры и справка для `onecdev_get_dsl_schema`. Модуль не зависит
 * от `vscode`/`fs`: его импортируют и MCP-регистрация, и XML-сервисы.
 */
import * as z from 'zod/v4';
import { ELEMENT_TYPE_SYNONYMS, TYPE_KEYS } from '../xml/form/builders/formElements';

export const DSL_KINDS = ['form', 'form-edit', 'mxl', 'skd', 'skd-edit'] as const;
export type DslKind = (typeof DSL_KINDS)[number];

export const SKD_EDIT_OPERATIONS = [
  'add-field',
  'add-total',
  'add-calculated-field',
  'add-parameter',
  'add-filter',
  'add-dataParameter',
  'add-order',
  'add-selection',
  'add-dataSetLink',
  'add-dataSet',
  'add-variant',
  'add-conditionalAppearance',
  'set-query',
  'patch-query',
  'set-outputParameter',
  'set-structure',
  'modify-field',
  'modify-filter',
  'modify-dataParameter',
  'modify-parameter',
  'rename-parameter',
  'reorder-parameters',
  'clear-selection',
  'clear-order',
  'clear-filter',
  'remove-field',
  'remove-total',
  'remove-calculated-field',
  'remove-parameter',
  'remove-filter',
] as const;
export type SkdDslOperation = (typeof SKD_EDIT_OPERATIONS)[number];

/**
 * Операции визуального редактора СКД. Они не входят в enum MCP-инструмента
 * `onecdev_edit_skd` (бюджет `tools/list`), но принимаются сервисом
 * `DataCompositionSchemaService` и его схемой валидации операции.
 */
export const SKD_EDITOR_OPERATIONS = [
  'update-field',
  'update-calculated-field',
  'update-total',
  'update-parameter',
  'modify-variant',
  'remove-variant',
  'modify-order',
  'remove-order',
  'remove-dataParameter',
  'update-filter',
  'remove-selection',
  'remove-outputParameter',
  'modify-conditionalAppearance',
  'remove-conditionalAppearance',
  'add-template',
  'modify-template',
  'remove-template',
] as const;
export type SkdEditorDslOperation = (typeof SKD_EDITOR_OPERATIONS)[number];
type SkdAnyEditOperation = SkdDslOperation | SkdEditorDslOperation;
const ALL_SKD_EDIT_OPERATIONS = [...SKD_EDIT_OPERATIONS, ...SKD_EDITOR_OPERATIONS] as const;

export const FORM_ELEMENT_TYPE_KEYS = [...TYPE_KEYS, 'autoCmdBar'] as const;
export const FORM_ELEMENT_TYPE_SYNONYMS = Object.keys(ELEMENT_TYPE_SYNONYMS);

const jsonSchemaOf = (schema: z.ZodType): Record<string, unknown> => {
  const json = z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
  const rest = { ...json };
  delete rest.$schema;
  return rest;
};

interface CompactSchemaOptions {
  readonly maxDepth: number;
  readonly rootDescription: string;
}

const COMPACT_SCHEMA_OPTIONS: Record<DslKind, CompactSchemaOptions> = {
  form: {
    maxDepth: 1,
    rootDescription: 'Form DSL: onecdev_get_dsl_schema(kind="form").',
  },
  'form-edit': {
    maxDepth: 1,
    rootDescription: 'Form edit DSL: onecdev_get_dsl_schema(kind="form-edit").',
  },
  mxl: {
    maxDepth: 2,
    rootDescription: 'MXL DSL: onecdev_get_dsl_schema(kind="mxl").',
  },
  skd: {
    maxDepth: 1,
    rootDescription: 'SKD DSL: onecdev_get_dsl_schema(kind="skd").',
  },
  'skd-edit': {
    maxDepth: 1,
    rootDescription: 'Аргументы onecdev_edit_skd: onecdev_get_dsl_schema(kind="skd-edit").',
  },
};

const stripSchemaDescriptions = (node: unknown): unknown => {
  if (Array.isArray(node)) {
    return node.map(stripSchemaDescriptions);
  }
  if (node !== null && typeof node === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      // propertyNames для строковых ключей и strict-флаг проверяет сервис; в компактной
      // схеме `tools/list` они лишь раздувают бюджет, полная схема остаётся в get_dsl_schema.
      if (key === 'description' || key === 'examples' || key === '$schema' || key === 'propertyNames') {
        continue;
      }
      if (key === 'additionalProperties' && value === false) {
        continue;
      }
      result[key] = stripSchemaDescriptions(value);
    }
    return result;
  }
  return node;
};

/**
 * Компактная JSON Schema для `tools/list` в рамках бюджета каталога (#352):
 * сохраняет структуру верхних уровней, `required`, `enum` и типы, но убирает
 * подробные описания полей и ограничивает глубину/число вложенных свойств.
 * Полная схема с описаниями и примерами отдаётся `onecdev_get_dsl_schema`.
 */
export function compactJsonSchemaOf(schema: z.ZodType, kind: DslKind): Record<string, unknown> {
  const options = COMPACT_SCHEMA_OPTIONS[kind];
  const stripped = stripSchemaDescriptions(jsonSchemaOf(schema)) as Record<string, unknown>;
  const defs = (stripped.$defs ?? {}) as Record<string, Record<string, unknown>>;
  delete stripped.$defs;

  const walk = (record: Record<string, unknown>, depth: number): unknown => {
    if (typeof record.$ref === 'string') {
      const name = record.$ref.replace('#/$defs/', '');
      return walk(defs[name], depth);
    }
    if (depth > options.maxDepth) {
      const collapsed: Record<string, unknown> = {};
      if (record.type !== undefined) {collapsed.type = record.type;}
      if (record.enum !== undefined) {collapsed.enum = record.enum;}
      if (record.required !== undefined && record.type === 'object') {collapsed.required = record.required;}
      return collapsed;
    }
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (key === 'properties' || key === 'patternProperties') {
        const props: Record<string, unknown> = {};
        for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
          props[propName] = walk(propSchema as Record<string, unknown>, depth + 1);
        }
        result[key] = props;
      } else if (key === 'items' || key === 'additionalProperties' || key === 'propertyNames') {
        result[key] = value !== null && typeof value === 'object'
          ? walk(value as Record<string, unknown>, depth + 1)
          : value;
      } else {
        result[key] = value;
      }
    }
    return result;
  };

  const compact = walk(stripped, 0) as Record<string, unknown>;
  compact.description = options.rootDescription;
  return compact;
}

/**
 * Поле-аргумент MCP с компактной JSON Schema внутри `tools/list`, но без
 * ранней валидации SDK: ошибки DSL формирует сервис на русском с путём и
 * ссылкой на справку.
 */
export function documentedDsl(schema: z.ZodType, kind: DslKind): z.ZodAny {
  return z.any().meta(compactJsonSchemaOf(schema, kind));
}

const text = (description: string) => z.string().describe(description);
const nonEmptyText = (description: string) => z.string().min(1).describe(description);
const flag = (description: string) => z.boolean().describe(description);
const numberLike = (description: string) => z.union([z.string(), z.number()]).describe(description);

// ─── MXL ────────────────────────────────────────────────────────────────────

export const MXL_STYLE_ALIGN = ['left', 'center', 'right'] as const;
export const MXL_STYLE_VALIGN = ['top', 'center', 'bottom'] as const;
export const MXL_BORDER_WIDTH = ['thin', 'thick'] as const;
export const MXL_AREA_TYPES = ['Rows', 'Columns', 'Rectangle'] as const;

export const mxlFontSchema = z.object({
  face: text('Имя шрифта, например Arial.').optional(),
  size: z.number().positive().describe('Размер шрифта в пунктах.').optional(),
  bold: flag('Полужирный шрифт.').optional(),
  italic: flag('Курсив.').optional(),
  underline: flag('Подчёркивание.').optional(),
  strikeout: flag('Зачёркивание.').optional(),
}).strict().describe('Описание шрифта в палитре fonts.');

export const mxlStyleSchema = z.object({
  font: text('Имя шрифта из fonts.').optional(),
  align: z.enum(MXL_STYLE_ALIGN).describe('Горизонтальное выравнивание: left | center | right.').optional(),
  valign: z.enum(MXL_STYLE_VALIGN).describe('Вертикальное выравнивание: top | center | bottom.').optional(),
  border: text('Стороны рамки через запятую: all, left, top, right, bottom или none.').optional(),
  borderWidth: z.enum(MXL_BORDER_WIDTH).describe('Толщина рамки: thin | thick.').optional(),
  wrap: flag('Перенос текста по словам.').optional(),
  format: text('Строка формата значения ячейки.').optional(),
  color: text('Цвет текста ячейки.').optional(),
  backColor: text('Цвет фона ячейки.').optional(),
}).strict().describe('Стиль ячейки, на который ссылается cell.style.');

export const mxlCellSchema = z.object({
  col: z.number().int().min(1).describe('Номер колонки (нумерация с 1). Не задан — позиция ячейки в строке; явный col приоритетен.').optional(),
  span: z.number().int().min(1).describe('Объединение по горизонтали, число колонок.').optional(),
  rowspan: z.number().int().min(1).describe('Объединение по вертикали, число строк.').optional(),
  style: text('Имя стиля из styles.').optional(),
  param: text('Имя параметра области (заполняется при выводе).').optional(),
  detail: text('Имя поля детальной записи.').optional(),
  text: text('Фиксированный текст ячейки.').optional(),
  template: text('Имя шаблона заполнения ячейки.').optional(),
}).strict().describe('Ячейка строки MXL: col необязателен (по умолчанию позиция в строке); text/param/detail/template — вариант заполнения.');

export const mxlRowSchema = z.object({
  height: z.number().positive().describe('Высота строки.').optional(),
  rowStyle: text('Имя стиля строки.').optional(),
  empty: z.number().int().min(1).describe('Количество пустых строк вместо одной.').optional(),
  cells: z.array(z.union([z.string(), mxlCellSchema])).describe('Ячейки строки: строка — текст ячейки; объект без col получает колонку по позиции в списке.').optional(),
}).strict().describe('Строка табличного документа.');

export const mxlSheetRowSchema = z.object({
  index: z.number().int().min(0).describe('Абсолютный индекс строки с нуля.'),
  height: z.number().positive().describe('Высота строки.').optional(),
  rowStyle: text('Имя стиля строки.').optional(),
  cells: z.array(mxlCellSchema).describe('Ячейки строки.'),
}).strict().describe('Строка полного листа MXL.');

export const mxlAreaSchema = z.object({
  name: nonEmptyText('Имя именованной области, например Шапка или Строка.'),
  type: z.enum(MXL_AREA_TYPES).describe('Тип области: Rows | Columns | Rectangle.').optional(),
  beginRow: z.number().int().min(-1).describe('Начальная строка области (с нуля).').optional(),
  endRow: z.number().int().min(-1).describe('Конечная строка области (с нуля, -1 — до конца).').optional(),
  beginColumn: z.number().int().min(-1).describe('Начальная колонка области (с нуля).').optional(),
  endColumn: z.number().int().min(-1).describe('Конечная колонка области (с нуля, -1 — до конца).').optional(),
  rows: z.array(mxlRowSchema).describe('Строки области сверху вниз.').optional(),
}).strict().describe('Именованная область MXL.');

export const mxlDefinitionSchema = z.object({
  columns: z.number().int().min(1).describe('Количество колонок макета, целое ≥ 1. Обязательное поле.'),
  page: z.union([z.number().positive(), z.string().min(1)]).describe('Формат страницы: A4-landscape | A4-portrait или ширина числом/строкой.').optional(),
  defaultWidth: z.number().positive().describe('Ширина колонки по умолчанию.').optional(),
  columnWidths: z.record(z.string(), z.union([z.number().positive(), z.string().regex(/^\d+(?:\.\d+)?x?$/)])).describe('Ширины колонок: ключ — номер или диапазон (1, 2-4), значение — число или Nx.').optional(),
  fonts: z.record(z.string(), mxlFontSchema).describe('Палитра шрифтов по имени.').optional(),
  styles: z.record(z.string(), mxlStyleSchema).describe('Палитра стилей ячеек по имени.').optional(),
  areas: z.array(mxlAreaSchema).describe('Именованные области макета. Обязательное поле без sheet, минимум одна область.'),
  sheet: z.object({
    rows: z.array(mxlSheetRowSchema).describe('Полный лист строк с абсолютными индексами.'),
  }).strict().describe('Полный лист макета; задаёт строки вместо areas[].rows.').optional(),
}).strict().superRefine((definition, ctx) => {
  if (definition.sheet === undefined && definition.areas.length === 0) {
    ctx.addIssue({ code: 'custom', path: ['areas'], message: 'список не может быть пустым' });
  }
}).describe('MXL DSL: описание табличного документа (columns, areas, rows, cells, шрифты и стили).');

// ─── СКД ────────────────────────────────────────────────────────────────────

export const skdEditOperationSchema = z.enum(ALL_SKD_EDIT_OPERATIONS);
export const skdFieldSchema = z.object({
  field: nonEmptyText('Имя поля набора.').optional(),
  dataPath: nonEmptyText('Путь данных поля; обычно совпадает с field.').optional(),
  title: text('Заголовок поля.').optional(),
  type: text('Тип значения: string, string(50), decimal(15,3), CatalogRef.X и т.п.').optional(),
  role: text('Роль поля: dimension, resource, account и т.п.').optional(),
  restrict: z.array(z.string()).describe('Ограничения использования: noField, noFilter, noCondition, noGroup, noOrder.').optional(),
}).strict().describe('Поле набора данных. Укажите field или dataPath; строковая форма — "Имя [Заголовок]: Тип @роль #ограничение".');

export const skdDataSetSchema = z.object({
  name: nonEmptyText('Имя набора данных. Обязательное поле.'),
  query: text('Текст запроса 1С. Для нового набора обязателен, иначе будет пустой запрос.').optional(),
  source: text('Имя источника данных из dataSources; по умолчанию первый источник.').optional(),
  fields: z.array(z.union([z.string(), skdFieldSchema])).describe('Поля набора: строка shorthand или объект поля.').optional(),
}).strict().describe('Набор данных СКД (DataSetQuery).');

export const skdCalculatedFieldSchema = z.object({
  name: text('Имя вычисляемого поля (альтернатива dataPath).').optional(),
  dataPath: text('Путь данных вычисляемого поля.').optional(),
  title: text('Заголовок.').optional(),
  expression: text('Выражение вычисляемого поля.').optional(),
  type: text('Тип значения.').optional(),
  restrict: z.union([z.array(z.string()), z.string()]).describe('Ограничения использования (список или строка через пробел).').optional(),
}).strict().describe('Вычисляемое поле СКД. Строковая форма — "Имя [Заголовок]: Тип = Выражение #ограничение".');

export const skdParameterSchema = z.object({
  name: nonEmptyText('Имя параметра. Обязательное поле.'),
  title: text('Заголовок параметра.').optional(),
  type: text('Тип значения параметра, например date, StandardPeriod, CatalogRef.X.').optional(),
  value: z.union([z.string(), z.number(), z.boolean()]).describe('Значение по умолчанию (строка, число или булево).').optional(),
  hidden: flag('Скрытый параметр (availableAsField=false).').optional(),
  valueListAllowed: flag('Разрешить список значений.').optional(),
  use: text('Режим использования параметра.').optional(),
  denyIncompleteValues: flag('Запретить незаполненные значения.').optional(),
}).strict().describe('Параметр СКД. Строковая форма — "Имя [Заголовок]: Тип = Значение @hidden|@autoDates".');

const skdStructureItemSchema: z.ZodType = z.lazy(() => z.object({
  name: text('Имя группировки.').optional(),
  groupFields: z.array(z.string()).describe('Поля группировки.').optional(),
  groupBy: z.array(z.string()).describe('Синоним groupFields.').optional(),
  selection: z.array(z.string()).describe('Выборка группировки или Auto.').optional(),
  children: z.array(skdStructureItemSchema).describe('Вложенные группировки.').optional(),
}).strict().describe('Элемент структуры варианта настроек (группировка).'));

export const skdSettingsVariantSchema = z.object({
  name: nonEmptyText('Имя варианта настроек. Обязательное поле.'),
  title: text('Заголовок варианта; по умолчанию совпадает с name.').optional(),
  selection: z.array(z.string()).describe('Поля выборки или Auto.').optional(),
  filter: z.array(z.string()).describe('Фильтры вида "Поле > 0", поддерживают @off и @user.').optional(),
  order: z.array(z.string()).describe('Поля сортировки: "Поле", "Поле desc" или Auto.').optional(),
  dataParameters: z.union([z.array(z.string()), z.literal('auto')]).describe('Параметры данных: список имён или "auto".').optional(),
  structure: z.union([z.string().min(1), z.array(skdStructureItemSchema)]).describe('Структура: строка "Группа > Подгруппа > details" или массив группировок.').optional(),
}).strict().describe('Вариант настроек СКД (settingsVariant).');

export const skdDefinitionSchema = z.object({
  dataSources: z.array(z.object({
    name: nonEmptyText('Имя источника данных.'),
    type: text('Тип источника, по умолчанию Local.').optional(),
  }).strict().describe('Источник данных СКД.')).describe('Источники данных; по умолчанию ИсточникДанных1 (Local).').optional(),
  dataSets: z.array(skdDataSetSchema).describe('Наборы данных; по умолчанию набор с запросом "ВЫБРАТЬ 1 КАК Поле1".').optional(),
  calculatedFields: z.array(z.union([z.string(), skdCalculatedFieldSchema])).describe('Вычисляемые поля.').optional(),
  totalFields: z.array(z.string()).describe('Итоги: строки формата "Поле[: Выражение]".').optional(),
  parameters: z.array(z.union([z.string(), skdParameterSchema])).describe('Параметры СКД.').optional(),
  settingsVariants: z.array(skdSettingsVariantSchema).describe('Варианты настроек; по умолчанию Основной.').optional(),
}).strict().describe('СКД DSL: описание схемы компоновки данных (dataSources, dataSets, calculatedFields, totalFields, parameters, settingsVariants).');

// ─── Форма ──────────────────────────────────────────────────────────────────

const formAttributeSchema: z.ZodType = z.lazy(() => z.object({
  name: nonEmptyText('Имя реквизита или колонки (идентификатор 1С). Обязательное поле.'),
  type: text('Тип реквизита: string(260), boolean, ValueTable, CatalogObject.X, DynamicList и т.п.').optional(),
  title: text('Заголовок реквизита.').optional(),
  main: flag('Главный реквизит формы.').optional(),
  savedData: flag('Сохранять данные реквизита.').optional(),
  fillChecking: text('Проверка заполнения.').optional(),
  columns: z.array(formAttributeSchema).describe('Колонки реквизита формы.').optional(),
  settings: z.object({
    mainTable: nonEmptyText('Основная таблица динамического списка.'),
    manualQuery: flag('Ручной запрос.').optional(),
    dynamicDataRead: flag('Динамическое чтение данных.').optional(),
  }).strict().describe('Настройки динамического списка.').optional(),
}).strict().describe('Реквизит формы (name обязателен).'));

const formCommandSchema = z.object({
  name: nonEmptyText('Имя команды формы (идентификатор 1С). Обязательное поле.'),
  title: text('Заголовок команды.').optional(),
  action: text('Имя обработчика команды; по умолчанию <name>Обработка.').optional(),
  shortcut: text('Сочетание клавиш.').optional(),
  picture: text('Ссылка на картинку.').optional(),
  callType: text('callType действия команды.').optional(),
  representation: text('Представление команды.').optional(),
  actions: z.array(z.object({
    handler: nonEmptyText('Имя обработчика.'),
    callType: text('callType действия.').optional(),
  }).strict().describe('Действие команды.')).describe('Список действий команды (альтернатива action).').optional(),
}).strict().describe('Команда формы (name обязателен).');

const formEventPatchSchema = z.object({
  name: nonEmptyText('Имя события, например OnCreateAtServer.'),
  handler: nonEmptyText('Имя обработчика в модуле формы.'),
  callType: text('callType события.').optional(),
}).strict().describe('Событие формы для точечной правки.');

const formElementEventPatchSchema = formEventPatchSchema.extend({
  element: nonEmptyText('Имя элемента формы, к которому добавляется событие.'),
}).strict().describe('Событие элемента формы для точечной правки.');

const formElementMarker = z.union([z.string(), z.boolean()]).describe('Маркер типа элемента: значение задаёт имя элемента; при наличии отдельного name значение может быть true.');

const formChoiceItemSchema = z.looseObject({
  value: z.union([z.string(), z.number(), z.boolean()]).describe('Значение варианта; допускается ключ значение.').optional(),
  значение: z.union([z.string(), z.number(), z.boolean()]).describe('Русский синоним value.').optional(),
  presentation: z.union([z.string(), z.record(z.string(), z.string())]).describe('Представление варианта; допускается представление или title.').optional(),
  представление: z.union([z.string(), z.record(z.string(), z.string())]).describe('Русский синоним presentation.').optional(),
  title: z.string().describe('Заголовок варианта как представление.').optional(),
}).superRefine((item, ctx) => {
  if (item.value === undefined && item.значение === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['value'],
      message: 'обязательное поле: укажите value или значение',
    });
  }
}).describe('Вариант переключателя: обязательно value | значение; presentation | представление | title — необязательное представление.');

const formElementSchema: z.ZodType = z.lazy(() => z.looseObject({
  name: text('Имя элемента формы; если не задано, берётся значение ключа-типа.').optional(),
  title: text('Заголовок элемента.').optional(),
  path: text('DataPath поля или таблицы (например Реквизит или Таблица.Колонка).').optional(),
  group: text('Для group — ориентация: horizontal | vertical | alwaysHorizontal | alwaysVertical | collapsible; для page — ориентация группы.').optional(),
  columnGroup: text('Тип columnGroup: горизонтальная/вертикальная группа колонок или inCell.').optional(),
  input: formElementMarker.optional(),
  check: formElementMarker.optional(),
  radio: formElementMarker.optional(),
  label: formElementMarker.optional(),
  labelField: formElementMarker.optional(),
  table: formElementMarker.optional(),
  pages: formElementMarker.optional(),
  page: formElementMarker.optional(),
  button: formElementMarker.optional(),
  picture: formElementMarker.optional(),
  picField: formElementMarker.optional(),
  calendar: formElementMarker.optional(),
  cmdBar: formElementMarker.optional(),
  popup: formElementMarker.optional(),
  autoCmdBar: formElementMarker.optional(),
  children: z.array(formElementSchema).describe('Вложенные элементы (группы, страницы, командные панели, всплывающие меню).').optional(),
  columns: z.array(formElementSchema).describe('Колонки таблицы или группы колонок.').optional(),
  representation: text('Представление: для group — none | normal | weak | strong, для table/button/popup — значение платформы.').optional(),
  showTitle: flag('Показывать заголовок.').optional(),
  united: flag('Объединять группу с соседними.').optional(),
  collapsed: flag('Свёрнута ли сворачиваемая группа.').optional(),
  showInHeader: flag('Показывать группу колонок в заголовке.').optional(),
  width: numberLike('Ширина элемента.').optional(),
  height: numberLike('Высота элемента (для table — число строк).').optional(),
  titleLocation: text('Расположение заголовка: none | left | right | top | bottom.').optional(),
  multiLine: flag('Многострочное поле ввода.').optional(),
  passwordMode: flag('Режим ввода пароля.').optional(),
  choiceButton: flag('Кнопка выбора.').optional(),
  clearButton: flag('Кнопка очистки.').optional(),
  spinButton: flag('Кнопка-спиннер.').optional(),
  dropListButton: flag('Кнопка раскрытия списка.').optional(),
  markIncomplete: flag('Автоматически отмечать незаполненное.').optional(),
  textEdit: flag('Редактирование текста.').optional(),
  skipOnInput: flag('Пропускать при вводе.').optional(),
  autoMaxWidth: flag('Автоматическая максимальная ширина.').optional(),
  maxWidth: numberLike('Максимальная ширина.').optional(),
  autoMaxHeight: flag('Автоматическая максимальная высота.').optional(),
  maxHeight: numberLike('Максимальная высота.').optional(),
  horizontalStretch: flag('Растягивать по горизонтали.').optional(),
  verticalStretch: flag('Растягивать по вертикали.').optional(),
  inputHint: text('Подсказка при вводе.').optional(),
  hyperlink: flag('Отображать как гиперссылку.').optional(),
  src: text('Ссылка на картинку для picture.').optional(),
  command: text('Имя команды формы для button.').optional(),
  stdCommand: text('Стандартная команда для button, например Form.Print или Print.').optional(),
  type: text('Для button — usual | hyperlink (также CommandBarButton/CommandBarHyperlink).').optional(),
  defaultButton: flag('Кнопка по умолчанию.').optional(),
  locationInCommandBar: text('Расположение кнопки в командной панели.').optional(),
  autofill: flag('Автозаполнение командной панели.').optional(),
  pagesRepresentation: text('Представление страниц.').optional(),
  changeRowSet: flag('Разрешить изменение набора строк таблицы.').optional(),
  changeRowOrder: flag('Разрешить изменение порядка строк.').optional(),
  header: flag('Показывать шапку таблицы.').optional(),
  footer: flag('Показывать подвал таблицы.').optional(),
  commandBarLocation: text('Расположение командной панели.').optional(),
  searchStringLocation: text('Расположение строки поиска.').optional(),
  choiceMode: flag('Режим выбора в таблице.').optional(),
  initialTreeView: text('Начальный вид дерева.').optional(),
  enableStartDrag: flag('Разрешить начало перетаскивания.').optional(),
  enableDrag: flag('Разрешить перетаскивание.').optional(),
  rowPictureDataPath: text('Путь данных картинки строки.').optional(),
  tableAutofill: flag('Автозаполнение командной панели таблицы.').optional(),
  visible: flag('Видимость элемента.').optional(),
  hidden: flag('Скрыть элемент (синоним visible=false).').optional(),
  userVisible: flag('Видимость для пользователя.').optional(),
  enabled: flag('Доступность элемента.').optional(),
  disabled: flag('Заблокировать элемент (синоним enabled=false).').optional(),
  readOnly: flag('Только для чтения.').optional(),
  radioButtonType: text('Вид переключателя: Auto | RadioButtons | Tumbler.').optional(),
  columnsCount: numberLike('Количество колонок переключателя.').optional(),
  choiceList: z.array(formChoiceItemSchema).describe('Список вариантов переключателя: { value | значение, presentation | представление | title }.').optional(),
  on: z.array(z.string()).describe('События элемента (например OnChange, Click).').optional(),
  handlers: z.record(z.string(), z.string()).describe('Обработчики событий по имени события; по умолчанию вычисляются из имени элемента.').optional(),
}).superRefine((value, ctx) => {
  const record = value as Record<string, unknown>;
  const markers = [...FORM_ELEMENT_TYPE_KEYS, ...FORM_ELEMENT_TYPE_SYNONYMS];
  const present = markers.filter((key) => record[key] !== undefined);
  if (present.length === 0) {
    ctx.addIssue({
      code: 'custom',
      message: `не удалось определить тип элемента; укажите один из ключей-типов: ${FORM_ELEMENT_TYPE_KEYS.join(', ')} (или синоним: ${FORM_ELEMENT_TYPE_SYNONYMS.join(', ')})`,
    });
    return;
  }
  const hasName = typeof record.name === 'string' && record.name.trim().length > 0;
  const markerName = present
    .map((key) => record[key])
    .find((candidate) => typeof candidate === 'string' && candidate.trim().length > 0);
  if (!hasName && markerName === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['name'],
      message: `обязательное поле: укажите name (ключ-тип "${present[0]}" не задаёт имя строкой)`,
    });
  }
}).describe('Элемент формы: тип задаётся ключом (group, input, check, radio, label, labelField, table, pages, page, button, picture, picField, calendar, cmdBar, popup, columnGroup, autoCmdBar) или его синонимом; если значение ключа-типа — не строка-имя (например true), укажите name отдельно.'));

const formBaseShape = {
  title: text('Заголовок формы.').optional(),
  properties: z.record(z.string(), z.unknown()).describe('Свойства корня формы: windowOpeningMode, width, height, commandBarLocation и др. — ключ в camelCase.').optional(),
  events: z.record(z.string(), z.string()).describe('События формы: ключ — имя события (OnCreateAtServer, OnOpen, ...), значение — обработчик.').optional(),
  excludedCommands: z.array(z.string()).describe('Исключённые стандартные команды.').optional(),
  elements: z.array(formElementSchema).describe('Иерархия элементов формы.').optional(),
  attributes: z.array(formAttributeSchema).describe('Реквизиты формы.').optional(),
  commands: z.array(formCommandSchema).describe('Команды формы.').optional(),
  parameters: z.array(z.object({
    name: nonEmptyText('Имя параметра формы.'),
    type: text('Тип параметра.').optional(),
    key: flag('Ключевой параметр.').optional(),
  }).strict().describe('Параметр формы.')).describe('Параметры формы.').optional(),
};

export const formCompileDefinitionSchema = z.object(formBaseShape).strict()
  .describe('Form DSL для onecdev_compile_form: title, properties, events, excludedCommands, elements, attributes, commands, parameters. Перезаписывает Form.xml целиком.');

export const formEditDefinitionSchema = z.object({
  ...formBaseShape,
  into: text('Имя элемента-контейнера, в который вставить новые elements (вместе с after или без него).').optional(),
  after: text('Имя элемента, после которого вставить новые elements.').optional(),
  formEvents: z.array(formEventPatchSchema).describe('Добавляемые события формы.').optional(),
  elementEvents: z.array(formElementEventPatchSchema).describe('Добавляемые события элементов формы с указанием element.').optional(),
}).strict().describe('Form DSL для onecdev_edit_form: точечные attributes, commands, elements (+ into/after), formEvents и elementEvents.');

// ─── Правка СКД: форматы value по операциям ─────────────────────────────────

export interface SkdOperationFormat {
  readonly operation: SkdDslOperation;
  readonly valueFormat: string;
  readonly example: string;
}

export const SKD_EDIT_OPERATION_FORMATS: readonly SkdOperationFormat[] = [
  { operation: 'add-field', valueFormat: 'Имя [Заголовок]: Тип @роль #ограничение', example: 'Количество: decimal(15,3)' },
  { operation: 'add-total', valueFormat: 'Поле[: Выражение (функция или выражение)]', example: 'Количество: Сумма' },
  { operation: 'add-calculated-field', valueFormat: 'Имя[: Тип] [Заголовок] = Выражение #ограничение', example: 'Цена = Количество * Цена' },
  { operation: 'add-parameter', valueFormat: 'Имя[: Тип] [Заголовок] [= Значение] [@hidden] [@autoDates]', example: 'Период [Период]: StandardPeriod @autoDates' },
  { operation: 'add-filter', valueFormat: 'Поле оператор Значение [@off] [@user]; операторы = <> > >= < <= filled notFilled', example: 'Количество > 0' },
  { operation: 'add-dataParameter', valueFormat: 'Имя[=подсказка]', example: 'Период' },
  { operation: 'add-order', valueFormat: 'Поле [desc] или Auto', example: 'Номенклатура desc' },
  { operation: 'add-selection', valueFormat: 'Поле или Auto', example: 'Номенклатура' },
  { operation: 'add-dataSetLink', valueFormat: 'Источник > Приёмник on Поле1 = Поле2 [param Имя]', example: 'Товары > Цены on Номенклатура = Номенклатура' },
  { operation: 'add-dataSet', valueFormat: 'Имя: Запрос или просто текст запроса', example: 'Цены: ВЫБРАТЬ 1 КАК Номенклатура' },
  { operation: 'add-variant', valueFormat: 'Имя [Заголовок]', example: 'Основной [Основной вариант]' },
  { operation: 'add-conditionalAppearance', valueFormat: 'Параметр = значение [when условие] [for Поле1, Поле2]', example: 'Цвет = web:Red when Количество > 0 for Номенклатура' },
  { operation: 'set-query', valueFormat: 'Текст запроса 1С для набора данных (dataSet)', example: 'ВЫБРАТЬ 1 КАК Номер' },
  { operation: 'patch-query', valueFormat: 'Текст, дописываемый в конец запроса набора данных (dataSet)', example: 'УПОРЯДОЧИТЬ ПО Номер' },
  { operation: 'set-outputParameter', valueFormat: 'Имя = Значение', example: 'Заголовок = Отчёт за период' },
  { operation: 'set-structure', valueFormat: 'Группа > Подгруппа > details или details/детали', example: 'Номенклатура > Склад > details' },
  { operation: 'modify-field', valueFormat: 'Имя [Заголовок]: Тип @роль #ограничение', example: 'Количество [Кол-во]: decimal(15,3)' },
  { operation: 'modify-filter', valueFormat: 'Поле оператор Значение [@off] [@user]', example: 'Номенклатура = Товар' },
  { operation: 'modify-dataParameter', valueFormat: 'Имя[=подсказка]', example: 'Период' },
  { operation: 'modify-parameter', valueFormat: 'Имя[: Тип] [Заголовок] [= Значение]', example: 'Период [Период]: date' },
  { operation: 'rename-parameter', valueFormat: 'СтароеИмя => НовоеИмя', example: 'Период => ПериодОтчёта' },
  { operation: 'reorder-parameters', valueFormat: 'Имя1, Имя2, ...', example: 'НачалоПериода, КонецПериода' },
  { operation: 'clear-selection', valueFormat: 'Значение не используется (можно пустую строку)', example: '' },
  { operation: 'clear-order', valueFormat: 'Значение не используется (можно пустую строку)', example: '' },
  { operation: 'clear-filter', valueFormat: 'Значение не используется (можно пустую строку)', example: '' },
  { operation: 'remove-field', valueFormat: 'dataPath поля в наборе данных (dataSet)', example: 'Количество' },
  { operation: 'remove-total', valueFormat: 'dataPath итогового поля', example: 'Количество' },
  { operation: 'remove-calculated-field', valueFormat: 'dataPath вычисляемого поля', example: 'Цена' },
  { operation: 'remove-parameter', valueFormat: 'Имя параметра', example: 'Период' },
  { operation: 'remove-filter', valueFormat: 'Поле (левая часть сравнения) в варианте', example: 'Номенклатура' },
];

export const SKD_EDIT_VALUE_DESCRIPTION =
  'Значение операции: onecdev_get_dsl_schema(kind="skd-edit").';

export const skdEditArgsSchema = z.object({
  operation: z.enum(SKD_EDIT_OPERATIONS).describe('Операция точечной правки СКД.'),
  value: z.string().meta({
    description: SKD_EDIT_VALUE_DESCRIPTION,
    examples: [SKD_EDIT_OPERATION_FORMATS[0].example, SKD_EDIT_OPERATION_FORMATS[12].example],
  }),
  dataSet: text('Имя набора данных для операций, работающих с набором (add-field, set-query, modify-field, remove-field и др.).').optional(),
  variant: text('Имя варианта настроек для операций варианта (add-filter, set-structure и др.).').optional(),
  noSelection: flag('Не добавлять выборку при редактировании варианта.').optional(),
}).describe('Аргументы onecdev_edit_skd (кроме path/configuration): operation, value, dataSet, variant, noSelection. Форматы value перечислены в описании value и в SKD_EDIT_OPERATION_FORMATS.');

// ─── Справка и ошибки ───────────────────────────────────────────────────────

export interface DslHelp {
  readonly kind: DslKind;
  readonly title: string;
  readonly description: string;
  readonly jsonSchema: Record<string, unknown>;
  readonly examples: readonly unknown[];
  readonly operationFormats: readonly SkdOperationFormat[];
}

const DSL_TITLES: Record<DslKind, string> = {
  form: 'Form DSL',
  'form-edit': 'Form edit DSL',
  mxl: 'MXL DSL',
  skd: 'SKD DSL',
  'skd-edit': 'SKD edit DSL',
};

const helpEntry = (
  kind: DslKind,
  schema: z.ZodType,
  description: string,
  examples: readonly unknown[],
  operationFormats: readonly SkdOperationFormat[] = [],
): DslHelp => ({
  kind,
  title: DSL_TITLES[kind],
  description,
  jsonSchema: jsonSchemaOf(schema),
  examples,
  operationFormats,
});

export const DSL_HELP: Record<DslKind, DslHelp> = {
  form: helpEntry(
    'form',
    formCompileDefinitionSchema,
    'Полная схема Form DSL для onecdev_compile_form: элементы формы задаются объектами с ключом-типом (или синонимом), реквизиты и команды требуют name.',
    [{
      title: 'Форма элемента',
      attributes: [{ name: 'Объект', type: 'CatalogObject.Контрагенты', main: true }, { name: 'Наименование', type: 'string(150)' }],
      events: { OnCreateAtServer: 'ПриСозданииНаСервере' },
      elements: [{ group: 'horizontal', name: 'Шапка', children: [{ input: 'Наименование', path: 'Наименование' }] }],
      commands: [{ name: 'Заполнить', action: 'ЗаполнитьОбработка' }],
    }],
  ),
  'form-edit': helpEntry(
    'form-edit',
    formEditDefinitionSchema,
    'Схема точечной правки формы для onecdev_edit_form: attributes/commands/elements (с into/after), formEvents и elementEvents.',
    [{
      attributes: [{ name: 'НовыйРеквизит', type: 'string(20)' }],
      elementEvents: [{ element: 'Наименование', name: 'OnChange', handler: 'НаименованиеПриИзменении' }],
    }],
  ),
  mxl: helpEntry(
    'mxl',
    mxlDefinitionSchema,
    'Схема MXL DSL для onecdev_compile_mxl: обязательны columns ≥ 1 и либо areas (минимум одна область), либо полный лист sheet; область поддерживает type/координаты, стиль — color/backColor и valign bottom; ячейка — строка (текст) или объект с необязательным col (по умолчанию позиция в строке) и text, param, detail или template.',
    [{
      columns: 4,
      page: 'A4-landscape',
      styles: { header: { align: 'center', border: 'all', borderWidth: 'thin', wrap: true } },
      areas: [{ name: 'Шапка', rows: [{ cells: [{ span: 4, style: 'header', text: 'Счёт' }] }, { cells: ['Товар', 'Артикул'] }] }],
    }],
  ),
  skd: helpEntry(
    'skd',
    skdDefinitionSchema,
    'Схема СКД DSL для onecdev_compile_skd: наборы данных требуют name, варианты настроек — name; поля и параметры можно задавать строками shorthand.',
    [{
      dataSets: [{ name: 'Товары', query: 'ВЫБРАТЬ Номенклатура, Количество ИЗ РегистрНакопления.Товары', fields: ['Номенклатура: string', 'Количество: decimal(15,3)'] }],
      parameters: ['Период [Период]: StandardPeriod @autoDates'],
      settingsVariants: [{ name: 'Основной', selection: ['Номенклатура'], structure: 'details' }],
    }],
  ),
  'skd-edit': helpEntry(
    'skd-edit',
    skdEditArgsSchema,
    'Схема аргументов onecdev_edit_skd и форматы value для каждой операции.',
    [
      { operation: 'add-field', dataSet: 'Товары', value: 'Количество: decimal(15,3)' },
      { operation: 'rename-parameter', value: 'Период => ПериодОтчёта' },
    ],
    SKD_EDIT_OPERATION_FORMATS,
  ),
};

export function getDslHelp(kind: DslKind): DslHelp {
  return DSL_HELP[kind];
}

const EXPECTED_TYPES: Record<string, string> = {
  string: 'строка',
  number: 'число',
  int: 'целое число',
  boolean: 'логическое значение (true/false)',
  array: 'массив',
  object: 'объект',
  record: 'объект',
};

export function formatIssuePath(path: readonly PropertyKey[]): string {
  let result = '';
  for (const part of path) {
    if (typeof part === 'number') {
      result += `[${String(part)}]`;
    } else {
      result += result.length > 0 ? `.${String(part)}` : String(part);
    }
  }
  return result;
}

function describeIssue(issue: z.core.$ZodIssue): string {
  switch (issue.code) {
    case 'invalid_type': {
      const expected = EXPECTED_TYPES[issue.expected] ?? issue.expected;
      return issue.message.includes('received undefined')
        ? `обязательное поле: требуется ${expected}`
        : `требуется ${expected}`;
    }
    case 'too_small':
      if (issue.origin === 'string') {return 'строка не может быть пустой';}
      if (issue.origin === 'array') {return 'список не может быть пустым';}
      return `значение должно быть >= ${String(issue.minimum)}`;
    case 'too_big':
      return `значение должно быть <= ${String(issue.maximum)}`;
    case 'invalid_value':
      return `недопустимое значение; допустимые значения: ${issue.values.map(String).join(', ')}`;
    case 'invalid_union': {
      const variants = issue.errors.map((branch) => branch.map((nested) => describeIssue(nested)).join(', '));
      return `недопустимое значение; допустимые варианты: ${variants.join(' | ')}`;
    }
    case 'invalid_format':
      return issue.format === 'regex'
        ? `значение не соответствует шаблону ${String(issue.pattern)}`
        : `недопустимый формат: ${issue.format}`;
    case 'unrecognized_keys':
      return `неизвестные поля: ${issue.keys.join(', ')}`;
    default:
      return issue.message;
  }
}

export function formatDslError(kind: DslKind, error: z.ZodError, root = 'definition'): string {
  const issue = error.issues[0];
  const relativePath = formatIssuePath(issue.path);
  const fieldPath = relativePath.length > 0 ? `${root}.${relativePath}` : root;
  return `${DSL_TITLES[kind]}: поле "${fieldPath}" — ${describeIssue(issue)}. `
    + `Допустимые поля, значения и примеры: вызовите onecdev_get_dsl_schema с kind="${kind}".`;
}

export function assertValidDsl(schema: z.ZodType, value: unknown, kind: DslKind, root = 'definition'): void {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new Error(formatDslError(kind, result.error, root));
  }
}

const SKD_VALUE_CHECK: Partial<Record<SkdAnyEditOperation, { readonly test: (value: string) => boolean; readonly format: string }>> = {
  'rename-parameter': {
    test: (value) => /^(.+?)\s*=>\s*(.+)$/.test(value.trim()),
    format: 'СтароеИмя => НовоеИмя',
  },
  'add-dataSetLink': {
    test: (value) => /^(.+?)\s*>\s*(.+?)\s+on\s+(.+?)\s*=\s*(.+?)(?:\s*\[param\s+([^\]]+)])?$/.test(value.trim()),
    format: 'Источник > Приёмник on Поле1 = Поле2 [param Имя]',
  },
  'add-conditionalAppearance': {
    test: (value) => /^(.+?)\s*=\s*(.+?)(?:\s+when\s+(.+?))?(?:\s+for\s+(.+))?$/.test(value.trim()),
    format: 'Параметр = значение [when условие] [for Поле1, Поле2]',
  },
  'modify-conditionalAppearance': {
    test: (value) => /^(.+?)\s*=\s*(.+?)(?:\s+when\s+(.+?))?(?:\s+for\s+(.+))?$/.test(value.trim()),
    format: 'Параметр = значение [when условие] [for Поле1, Поле2]',
  },
};

const SKD_VALUE_OPTIONAL_OPERATIONS: readonly SkdAnyEditOperation[] = ['clear-selection', 'clear-order', 'clear-filter'];

export function validateSkdEditValue(operation: SkdAnyEditOperation, value: string): void {
  const rule = SKD_VALUE_CHECK[operation];
  if (rule && !rule.test(value)) {
    throw new Error(`SKD edit DSL: поле "value" для операции "${operation}" — ожидается формат: ${rule.format}. Допустимые форматы и примеры: вызовите onecdev_get_dsl_schema с kind="skd-edit".`);
  }
  if (!rule && !SKD_VALUE_OPTIONAL_OPERATIONS.includes(operation) && value.trim().length === 0) {
    throw new Error(`SKD edit DSL: поле "value" для операции "${operation}" — значение не может быть пустым. Допустимые форматы и примеры: вызовите onecdev_get_dsl_schema с kind="skd-edit".`);
  }
}
