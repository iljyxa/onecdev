/**
 * Декларативный каталог особых правил таблиц запросов 1С по видам метаданных.
 * Доступность таблиц запросов и поддержка табличных частей объявляются один
 * раз — в `META_TYPES[kind].queryTables`; русские префиксы таблиц берутся в
 * инфраструктуре из `ONE_C_TYPE_NAMES`, а не дублируются здесь. Этот объект
 * уточняет только особые правила грамматики (встроенные поля и виртуальные
 * таблицы) для видов, которым они нужны; обычная таблица вида строится из
 * `META_TYPES` без записи здесь.
 */
import { META_TYPES, type MetaKind } from '../MetaTypes';
import type { QueryMetadataFieldDto } from './QueryBuilderProtocol';

export interface QueryVirtualTableParameter {
  readonly name: string;
  readonly optional: boolean;
  readonly repeatable: boolean;
  readonly description: string;
}

export interface QueryVirtualFieldDef {
  readonly name: string;
  readonly synonym?: string;
  readonly type?: string;
}

export type QueryVirtualFieldSource =
  | 'dimensions'
  | 'resources'
  | 'attributes'
  | 'standard'
  | 'all';

export type QueryVirtualFieldRule =
  | { readonly kind: 'objectField'; readonly source: QueryVirtualFieldSource; readonly suffix?: string; readonly type?: string }
  /** Производное поле базового регистра расчёта: измерения → `…Разрез`, ресурсы → `…База`. */
  | { readonly kind: 'baseRegisterField'; readonly source: 'dimensions' | 'resources'; readonly suffix: string }
  /** Производное поле ресурса связанного графика (регистра сведений из `<Schedule>`). */
  | { readonly kind: 'graphResource'; readonly suffix: string }
  | { readonly kind: 'static'; readonly field: QueryVirtualFieldDef };

export interface QueryVirtualConditionalFieldRule {
  readonly requirePeriodicity: boolean;
  readonly field: QueryVirtualFieldDef;
}

export interface QueryVirtualTableDef {
  readonly name: string;
  /**
   * Дополнительные имена платформы (перевод/историческое имя); канон остаётся
   * в `name`. Поле обязательное: у всех ВТ каталога есть хотя бы один алиас
   * или явный пустой список, поэтому поиск не разветвляется на `?? []`.
   */
  readonly aliases: readonly string[];
  /** Виртуальная таблица доступна только у периодического регистра (срезы). */
  readonly requiresPeriodicity: boolean;
  /**
   * Таблица остатков (`Остатки`/`ОстаткиИОбороты`) недоступна оборотному
   * регистру накопления (`RegisterType=Turnovers`); для `Balance` или
   * отсутствующего тега доступны все три таблицы.
   */
  readonly requiresBalanceRegister?: boolean;
  /** Виртуальная таблица доступна только при `<ActionPeriod>true</ActionPeriod>`. */
  readonly requiresActionPeriod?: boolean;
  readonly parameters: readonly QueryVirtualTableParameter[];
  readonly fields: readonly QueryVirtualFieldRule[];
  readonly conditionalFields?: readonly QueryVirtualConditionalFieldRule[];
}

export interface QueryTableKindDef {
  readonly kind: MetaKind;
  readonly supportsTabularSections: boolean;
  readonly builtInFields?: readonly QueryVirtualFieldDef[];
  readonly virtualTables: readonly QueryVirtualTableDef[];
}

function parameter(
  name: string,
  optional: boolean,
  repeatable: boolean,
  description: string
): QueryVirtualTableParameter {
  return { name, optional, repeatable, description };
}

function objectField(source: QueryVirtualFieldSource, suffix?: string): QueryVirtualFieldRule {
  return {
    kind: 'objectField',
    source,
    ...(suffix === undefined ? {} : { suffix }),
  };
}

function staticField(name: string, type: string): QueryVirtualFieldRule {
  return {
    kind: 'static',
    field: { name, synonym: name, type },
  };
}

const PERIOD_PARAMETERS: readonly QueryVirtualTableParameter[] = [
  parameter('Период', true, false, 'Период, на который рассчитывается виртуальная таблица.'),
  parameter('Условие', true, false, 'Условие отбора записей регистра.'),
];

const SLICE_PARAMETERS: readonly QueryVirtualTableParameter[] = [
  parameter('Период', true, false, 'Период, на который актуальны срезы.'),
  parameter('Условие', true, false, 'Условие отбора записей регистра.'),
];

// У бухгалтерских «Остатков» четыре позиции: период, условие по счёту,
// субконто и общее условие отбора.
const ACCOUNTING_BALANCE_PARAMETERS: readonly QueryVirtualTableParameter[] = [
  parameter('Период', true, false, 'Период, на который рассчитываются остатки.'),
  parameter('УсловиеСчета', true, false, 'Условие отбора остатков по счету.'),
  parameter('Субконто', true, false, 'Условие отбора остатков по субконто.'),
  parameter('Условие', true, false, 'Условие отбора записей регистра.'),
];

// Границы периода необязательны: платформа допускает, например,
// `РегистрНакопления.Т.Обороты` без параметров.
const ACCUMULATION_TURNOVER_PARAMETERS: readonly QueryVirtualTableParameter[] = [
  parameter('НачалоПериода', true, false, 'Начало периода оборотов.'),
  parameter('КонецПериода', true, false, 'Конец периода оборотов.'),
  parameter('Периодичность', true, false, 'Периодичность группировки оборотов.'),
  parameter('Условие', true, false, 'Условие отбора записей регистра.'),
];

// У накопительных «ОстаткиИОбороты» пять позиций: границы периода,
// периодичность, метод дополнения групп записей и условие отбора.
const BALANCE_AND_TURNOVER_PARAMETERS: readonly QueryVirtualTableParameter[] = [
  parameter('НачалоПериода', true, false, 'Начало периода оборотов.'),
  parameter('КонецПериода', true, false, 'Конец периода оборотов.'),
  parameter('Периодичность', true, false, 'Периодичность группировки оборотов.'),
  parameter('МетодДополнения', true, false, 'Метод дополнения групп записей.'),
  parameter('Условие', true, false, 'Условие отбора записей регистра.'),
];

// У бухгалтерских «ОстаткиИОбороты» семь позиций: к накопительным добавляются
// условия отбора по счёту и субконто перед общим условием. Порядок позиций
// требует сверки со справкой целевой версии платформы.
const ACCOUNTING_BALANCE_AND_TURNOVER_PARAMETERS: readonly QueryVirtualTableParameter[] = [
  parameter('НачалоПериода', true, false, 'Начало периода оборотов.'),
  parameter('КонецПериода', true, false, 'Конец периода оборотов.'),
  parameter('Периодичность', true, false, 'Периодичность группировки оборотов.'),
  parameter('МетодДополнения', true, false, 'Метод дополнения групп записей.'),
  parameter('УсловиеСчета', true, false, 'Условие отбора оборотов по счету.'),
  parameter('Субконто', true, false, 'Условие отбора оборотов по субконто.'),
  parameter('Условие', true, false, 'Условие отбора записей регистра.'),
];

// У «Обороты» регистра бухгалтерии восемь позиционных параметров платформы:
// границы периода, периодичность, отборы по счёту/корсчёту и субконто.
// Список накопления (4 позиции) для этого не подходит.
const ACCOUNTING_TURNOVER_PARAMETERS: readonly QueryVirtualTableParameter[] = [
  parameter('НачалоПериода', true, false, 'Начало периода оборотов.'),
  parameter('КонецПериода', true, false, 'Конец периода оборотов.'),
  parameter('Периодичность', true, false, 'Периодичность группировки оборотов.'),
  parameter('УсловиеСчета', true, false, 'Условие отбора оборотов по счету.'),
  parameter('Субконто', true, false, 'Условие отбора оборотов по субконто.'),
  parameter('Условие', true, false, 'Общее условие отбора записей регистра.'),
  parameter('УсловиеКорСчета', true, false, 'Условие отбора оборотов по корреспондирующему счету.'),
  parameter('КорСубконто', true, false, 'Условие отбора оборотов по корреспондирующему субконто.'),
];

const MOVEMENT_PARAMETERS: readonly QueryVirtualTableParameter[] = [
  parameter('НачалоПериода', true, false, 'Начало периода выборки движений.'),
  parameter('КонецПериода', true, false, 'Конец периода выборки движений.'),
  parameter('Условие', true, false, 'Условие отбора записей регистра.'),
];

// У «ОборотыДтКт» восемь позиционных параметров: границы периода,
// периодичность, отборы по счёту/субконто Дт и Кт и общее условие.
// Имена отборов в справках платформы различаются (ВидыСубконтоДт/СубконтоДт
// и т.п.) — состав и имена требуют сверки с официальной справкой версии.
const ACCOUNTING_TURNOVER_DTKT_PARAMETERS: readonly QueryVirtualTableParameter[] = [
  parameter('НачалоПериода', true, false, 'Начало периода оборотов.'),
  parameter('КонецПериода', true, false, 'Конец периода оборотов.'),
  parameter('Периодичность', true, false, 'Периодичность группировки оборотов.'),
  parameter('УсловиеСчетаДт', true, false, 'Условие отбора оборотов по счету дебета.'),
  parameter('СубконтоДт', true, false, 'Условие отбора оборотов по субконто дебета.'),
  parameter('УсловиеСчетаКт', true, false, 'Условие отбора оборотов по счету кредита.'),
  parameter('СубконтоКт', true, false, 'Условие отбора оборотов по субконто кредита.'),
  parameter('Условие', true, false, 'Общее условие отбора записей регистра.'),
];

const CALCULATION_PARAMETERS: readonly QueryVirtualTableParameter[] = [
  parameter('НачалоПериода', true, false, 'Начало периода расчета.'),
  parameter('КонецПериода', true, false, 'Конец периода расчета.'),
  parameter('ВидРасчета', true, true, 'Виды расчета для отбора данных.'),
  parameter('Условие', true, false, 'Условие отбора записей регистра.'),
];

// У таблицы базы регистра расчёта три позиционных параметра (справка
// «Получение базовых данных в регистрах расчета»): измерения основного
// регистра, измерения базового регистра и разрезы (поля), в разрезе которых
// нужно получить базовые данные. Каждый параметр — список имён.
const BASE_REGISTER_PARAMETERS: readonly QueryVirtualTableParameter[] = [
  parameter(
    'ИзмеренияОсновного',
    true,
    false,
    'Измерения основного регистра списком имён.'
  ),
  parameter(
    'ИзмеренияБазового',
    true,
    false,
    'Измерения базового регистра списком имён.'
  ),
  parameter(
    'Разрезы',
    true,
    false,
    'Поля (разрезы), в разрезе которых нужно получить базовые данные.'
  ),
];

// У «ДанныеГрафика» контракт отличается от прочих таблиц регистра расчета:
// платформа принимает условие отбора (например, `ДанныеГрафика(Организация = &Организация)`),
// поэтому параметры опциональны и допускают произвольный набор позиций.
const GRAPH_PARAMETERS: readonly QueryVirtualTableParameter[] = [
  parameter('Условие', true, true, 'Условие отбора и параметры данных графика.'),
];

// Ресурсы связанного с регистром расчёта графика попадают в «ДанныеГрафика»
// производными полями для четырёх периодов. Суффиксы согласованы со стилем
// имён каталога (без пробелов); их написание и состав требуют сверки с
// официальной справкой целевой платформы.
export const QUERY_GRAPH_PERIOD_SUFFIXES: readonly string[] = [
  'БазовыйПериод',
  'ПериодДействия',
  'ПериодРегистрации',
  'ФактическийПериодДействия',
];

const SUBCONTO_FIELDS: readonly QueryVirtualFieldRule[] = [1, 2, 3].map((index) =>
  staticField(`Субконто${String(index)}`, 'Составной')
);

const PERIOD_FIELD = staticField('Период', 'Дата');

// Поля таблицы `База<Имя>`/`Base<Имя>`: регистр-хозяин (измерения, ресурсы,
// реквизиты и стандартные поля), затем производные поля базового регистра —
// каждое его измерение с суффиксом «Разрез» и каждый ресурс с суффиксом «База»,
// а также период. Статического поля «База» в таблице нет.
const BASE_REGISTER_TABLE_FIELDS: readonly QueryVirtualFieldRule[] = [
  objectField('dimensions'),
  objectField('resources'),
  objectField('attributes'),
  objectField('standard'),
  PERIOD_FIELD,
  { kind: 'baseRegisterField', source: 'dimensions', suffix: 'Разрез' },
  { kind: 'baseRegisterField', source: 'resources', suffix: 'База' },
];

const PERIOD_CONDITIONAL_FIELDS: readonly QueryVirtualConditionalFieldRule[] = [
  { requirePeriodicity: true, field: { name: 'Период', synonym: 'Период', type: 'Дата' } },
];

const SLICE_FIELDS: readonly QueryVirtualFieldRule[] = [
  objectField('dimensions'),
  objectField('resources'),
  objectField('attributes'),
];

const TURNOVER_FIELDS: readonly QueryVirtualFieldRule[] = [
  objectField('dimensions'),
  objectField('resources', 'Оборот'),
  PERIOD_FIELD,
];

const BALANCE_AND_TURNOVER_FIELDS: readonly QueryVirtualFieldRule[] = [
  objectField('dimensions'),
  objectField('resources', 'НачальныйОстаток'),
  objectField('resources', 'Оборот'),
  objectField('resources', 'Приход'),
  objectField('resources', 'Расход'),
  objectField('resources', 'КонечныйОстаток'),
  PERIOD_FIELD,
];

/**
 * Каталог обычных и виртуальных таблиц для видов, у которых платформа 1С
 * предоставляет таблицы запросов. Состав виртуальных таблиц расширяемый:
 * новый вид добавляется записью здесь, без отдельного реестра префиксов.
 */
export const QUERY_TABLE_KIND_DEFS: Readonly<Partial<Record<MetaKind, QueryTableKindDef>>> = {
  Constant: {
    kind: 'Constant',
    supportsTabularSections: false,
    builtInFields: [{ name: 'Значение' }],
    virtualTables: [],
  },
  Enum: {
    kind: 'Enum',
    supportsTabularSections: false,
    builtInFields: [
      { name: 'Ссылка', synonym: 'Ссылка', type: 'Ссылка' },
      { name: 'Порядок', synonym: 'Порядок', type: 'Число' },
    ],
    virtualTables: [],
  },
  InformationRegister: {
    kind: 'InformationRegister',
    supportsTabularSections: false,
    virtualTables: [
      {
        name: 'СрезПоследних',
        aliases: ['SliceLast'],
        requiresPeriodicity: true,
        parameters: SLICE_PARAMETERS,
        fields: SLICE_FIELDS,
        conditionalFields: PERIOD_CONDITIONAL_FIELDS,
      },
      {
        name: 'СрезПервых',
        aliases: ['SliceFirst'],
        requiresPeriodicity: true,
        parameters: SLICE_PARAMETERS,
        fields: SLICE_FIELDS,
        conditionalFields: PERIOD_CONDITIONAL_FIELDS,
      },
    ],
  },
  AccumulationRegister: {
    kind: 'AccumulationRegister',
    supportsTabularSections: false,
    virtualTables: [
      {
        name: 'Остатки',
        aliases: ['Balance'],
        requiresPeriodicity: false,
        requiresBalanceRegister: true,
        parameters: PERIOD_PARAMETERS,
        fields: [
          objectField('dimensions'),
          objectField('resources', 'Остаток'),
        ],
      },
      {
        name: 'Обороты',
        aliases: ['Turnovers'],
        requiresPeriodicity: false,
        parameters: ACCUMULATION_TURNOVER_PARAMETERS,
        fields: TURNOVER_FIELDS,
      },
      {
        name: 'ОстаткиИОбороты',
        aliases: ['BalanceAndTurnovers'],
        requiresPeriodicity: false,
        requiresBalanceRegister: true,
        parameters: BALANCE_AND_TURNOVER_PARAMETERS,
        fields: BALANCE_AND_TURNOVER_FIELDS,
      },
    ],
  },
  AccountingRegister: {
    kind: 'AccountingRegister',
    supportsTabularSections: false,
    virtualTables: [
      {
        name: 'Остатки',
        aliases: ['Balance'],
        requiresPeriodicity: false,
        parameters: ACCOUNTING_BALANCE_PARAMETERS,
        fields: [
          objectField('dimensions'),
          objectField('resources', 'Остаток'),
          staticField('Счет', 'ПланСчетов'),
          ...SUBCONTO_FIELDS,
        ],
      },
      {
        name: 'Обороты',
        aliases: ['Turnovers'],
        requiresPeriodicity: false,
        parameters: ACCOUNTING_TURNOVER_PARAMETERS,
        fields: [
          objectField('dimensions'),
          objectField('resources', 'Оборот'),
          staticField('Счет', 'ПланСчетов'),
          staticField('КорСчет', 'ПланСчетов'),
          ...SUBCONTO_FIELDS,
          PERIOD_FIELD,
        ],
      },
      {
        name: 'ОстаткиИОбороты',
        aliases: ['BalanceAndTurnovers'],
        requiresPeriodicity: false,
        // Сигнатура бухгалтерских «ОстаткиИОбороты» отличается от накопительных:
        // семь позиций, порядок которых требует сверки со справкой платформы.
        parameters: ACCOUNTING_BALANCE_AND_TURNOVER_PARAMETERS,
        fields: [
          objectField('dimensions'),
          objectField('resources', 'НачальныйОстаток'),
          objectField('resources', 'Оборот'),
          objectField('resources', 'Приход'),
          objectField('resources', 'Расход'),
          objectField('resources', 'КонечныйОстаток'),
          staticField('Счет', 'ПланСчетов'),
          staticField('КорСчет', 'ПланСчетов'),
          ...SUBCONTO_FIELDS,
          PERIOD_FIELD,
        ],
      },
      {
        name: 'ДвиженияССубконто',
        // Английское имя платформы требует сверки по версии платформы.
        aliases: ['RecordsWithSubconto'],
        requiresPeriodicity: false,
        parameters: MOVEMENT_PARAMETERS,
        fields: [
          objectField('dimensions'),
          objectField('resources'),
          objectField('attributes'),
          staticField('Счет', 'ПланСчетов'),
          staticField('КорСчет', 'ПланСчетов'),
          ...SUBCONTO_FIELDS,
        ],
      },
      {
        name: 'ОборотыДтКт',
        // Английское имя платформы требует сверки по версии платформы.
        aliases: ['TurnoversDrCr'],
        requiresPeriodicity: false,
        parameters: ACCOUNTING_TURNOVER_DTKT_PARAMETERS,
        fields: [
          objectField('dimensions'),
          objectField('resources', 'Оборот'),
          staticField('СчетДт', 'ПланСчетов'),
          staticField('СчетКт', 'ПланСчетов'),
          ...SUBCONTO_FIELDS,
          PERIOD_FIELD,
        ],
      },
    ],
  },
  CalculationRegister: {
    kind: 'CalculationRegister',
    supportsTabularSections: false,
    virtualTables: [
      {
        name: 'ДействияПериода',
        aliases: ['ActionPeriod'],
        requiresPeriodicity: false,
        parameters: CALCULATION_PARAMETERS,
        fields: [
          objectField('dimensions'),
          objectField('resources'),
          objectField('attributes'),
          staticField('ПериодДействия', 'Дата'),
        ],
      },
      {
        name: 'ДанныеГрафика',
        aliases: ['ScheduleData'],
        requiresPeriodicity: false,
        requiresActionPeriod: true,
        parameters: GRAPH_PARAMETERS,
        fields: [
          objectField('dimensions'),
          objectField('resources'),
          objectField('attributes'),
          PERIOD_FIELD,
          ...QUERY_GRAPH_PERIOD_SUFFIXES.map(
            (suffix): QueryVirtualFieldRule => ({ kind: 'graphResource', suffix })
          ),
        ],
      },
      {
        name: 'БазовыеДанные',
        aliases: ['BaseData'],
        requiresPeriodicity: false,
        parameters: CALCULATION_PARAMETERS,
        fields: [
          objectField('dimensions'),
          objectField('resources'),
          objectField('attributes'),
          PERIOD_FIELD,
        ],
      },
      {
        // По справке платформы каноническое имя — «ФактическийПериодДействия»
        // (англ. ActualActionPeriod); «ФактическиеДействия» оставлено алиасом.
        // Сверка на реальной платформе целевой версии не выполнялась.
        name: 'ФактическийПериодДействия',
        aliases: ['ФактическиеДействия', 'ActualActionPeriod'],
        requiresPeriodicity: false,
        parameters: CALCULATION_PARAMETERS,
        fields: [
          objectField('dimensions'),
          objectField('resources'),
          objectField('attributes'),
          staticField('ПериодДействия', 'Дата'),
        ],
      },
    ],
  },
};

/**
 * Русский префикс таблицы запроса выводится из единого реестра META_TYPES:
 * метка вида без пробелов/дефисов и с «ё»→«е» совпадает с ONE_C_TYPE_NAMES
 * (Справочник, РегистрНакопления, ПланВидовРасчета, …), поэтому отдельный
 * словарь префиксов в домене не дублируется.
 */
function queryTableRussianPrefix(kind: MetaKind): string {
  const label = META_TYPES[kind].label;
  return label.replace(/[\s-]/gu, '').replace(/ё/g, 'е').replace(/Ё/g, 'Е');
}

const QUERY_TABLE_KIND_BY_PREFIX: ReadonlyMap<string, MetaKind> = new Map(
  (Object.keys(META_TYPES) as MetaKind[])
    .filter((kind) => META_TYPES[kind].queryTables !== undefined)
    .flatMap((kind) => {
      /* c8 ignore next -- все виды каталога сейчас имеют englishKind; fallback защищает будущие виды META_TYPES */
      const english = META_TYPES[kind].englishKind ?? kind;
      const entries: [string, MetaKind][] = [
        [queryTableRussianPrefix(kind).toLowerCase(), kind],
        [english.toLowerCase(), kind],
      ];
      return entries;
    })
);

const BASE_REGISTER_TABLE_PREFIX_RU = 'База';
const BASE_REGISTER_TABLE_PREFIX_EN = 'Base';

function hasLatinBaseRegisterName(name: string): boolean {
  return /^[A-Za-z]/u.test(name);
}

function canonicalBaseRegisterTableName(baseRegisterName: string): string {
  return hasLatinBaseRegisterName(baseRegisterName)
    ? `${BASE_REGISTER_TABLE_PREFIX_EN}${baseRegisterName}`
    : `${BASE_REGISTER_TABLE_PREFIX_RU}${baseRegisterName}`;
}

/** Суффикс имени таблицы `База<Имя>`/`Base<Имя>`; пустой суффикс не таблица. */
function parseBaseRegisterTableSuffix(virtualTableName: string): string | undefined {
  const trimmed = virtualTableName.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith(BASE_REGISTER_TABLE_PREFIX_RU.toLowerCase())) {
    const suffix = trimmed.slice(BASE_REGISTER_TABLE_PREFIX_RU.length);
    return suffix === '' ? undefined : suffix;
  }
  if (lower.startsWith(BASE_REGISTER_TABLE_PREFIX_EN.toLowerCase())) {
    const suffix = trimmed.slice(BASE_REGISTER_TABLE_PREFIX_EN.length);
    return suffix === '' ? undefined : suffix;
  }
  return undefined;
}

/**
 * Каноническое имя таблицы запроса: русский и английский префиксы вида
 * (`Справочник`/`Catalog`, `РегистрНакопления`/`AccumulationRegister`)
 * сводятся к виду из META_TYPES, псевдонимы виртуальных таблиц — к канону,
 * динамические таблицы базы регистра расчёта (`База<Имя>`/`Base<Имя>`)
 * канонизируются по алфавиту суффикса, остальные части — к верхнему регистру.
 */
export function normalizeQueryTableName(name: string): string {
  const parts = name.split('.').map((part) => part.trim());
  const kind = QUERY_TABLE_KIND_BY_PREFIX.get(parts[0].toLowerCase());
  return parts
    .map((trimmed, index) => {
      if (index === 0) {
        return kind === undefined ? trimmed.toUpperCase() : kind.toUpperCase();
      }
      if (index === 2 && kind !== undefined) {
        const virtualTable = findQueryVirtualTableDef(kind, trimmed);
        if (virtualTable !== undefined) {
          return virtualTable.name.toUpperCase();
        }
        const baseSuffix = kind === 'CalculationRegister'
          ? parseBaseRegisterTableSuffix(trimmed)
          : undefined;
        if (baseSuffix !== undefined) {
          return canonicalBaseRegisterTableName(baseSuffix).toUpperCase();
        }
      }
      return trimmed.toUpperCase();
    })
    .join('.');
}

/**
 * Имя временной таблицы — обычный идентификатор без префикса вида:
 * сравниваем только без учёта регистра и внешних пробелов, иначе
 * `ПОМЕСТИТЬ Справочник` и `ПОМЕСТИТЬ Catalog` склеились бы в одну ВТ.
 */
export function normalizeQueryTempTableName(name: string): string {
  return name.trim().toUpperCase();
}

export function getQueryTableKindDef(kind: MetaKind): QueryTableKindDef | undefined {
  const special = QUERY_TABLE_KIND_DEFS[kind];
  if (special !== undefined) {
    return special;
  }
  const queryTables = META_TYPES[kind].queryTables;
  if (queryTables === undefined) {
    return undefined;
  }
  return {
    kind,
    supportsTabularSections: queryTables.supportsTabularSections,
    virtualTables: [],
  };
}

const BASE_REGISTER_TABLE_DEFS = new Map<string, QueryVirtualTableDef>();

/**
 * Виртуальная таблица базы конкретного базового регистра расчёта:
 * русский канон `База<Имя>` и английский алиас `Base<Имя>`; для имени
 * регистра на латинице каноном становится `Base<Имя>`, чтобы печатать
 * естественное имя платформы, а второй вариант остаётся алиасом.
 */
function baseRegisterVirtualTableDef(baseRegisterName: string): QueryVirtualTableDef {
  const name = baseRegisterName.trim();
  const cached = BASE_REGISTER_TABLE_DEFS.get(name);
  if (cached !== undefined) {
    return cached;
  }
  const russian = `${BASE_REGISTER_TABLE_PREFIX_RU}${name}`;
  const english = `${BASE_REGISTER_TABLE_PREFIX_EN}${name}`;
  const latin = hasLatinBaseRegisterName(name);
  const def: QueryVirtualTableDef = {
    name: latin ? english : russian,
    aliases: [latin ? russian : english],
    requiresPeriodicity: false,
    parameters: BASE_REGISTER_PARAMETERS,
    fields: BASE_REGISTER_TABLE_FIELDS,
  };
  BASE_REGISTER_TABLE_DEFS.set(name, def);
  return def;
}

function matchesVirtualTableName(table: QueryVirtualTableDef, lower: string): boolean {
  return (
    table.name.toLowerCase() === lower ||
    table.aliases.some((alias) => alias.toLowerCase() === lower)
  );
}

export function getQueryVirtualTableDefs(
  kind: MetaKind,
  baseCalculationRegisters: readonly string[] = []
): readonly QueryVirtualTableDef[] {
  const def = getQueryTableKindDef(kind);
  if (def === undefined) {
    return [];
  }
  if (baseCalculationRegisters.length === 0) {
    return def.virtualTables;
  }
  return [
    ...def.virtualTables,
    ...baseCalculationRegisters.map(baseRegisterVirtualTableDef),
  ];
}

export function isQueryBaseRegisterTableName(virtualTableName: string): boolean {
  return parseBaseRegisterTableSuffix(virtualTableName) !== undefined;
}

/** Имя базового регистра из имени виртуальной таблицы `База<Имя>`/`Base<Имя>`. */
export function getQueryBaseRegisterName(virtualTableName: string): string | undefined {
  return parseBaseRegisterTableSuffix(virtualTableName);
}

export function findQueryVirtualTableDef(
  kind: MetaKind,
  virtualTableName: string,
  baseCalculationRegisters: readonly string[] = []
): QueryVirtualTableDef | undefined {
  const lower = virtualTableName.trim().toLowerCase();
  const def = getQueryTableKindDef(kind);
  if (def !== undefined) {
    const staticDef = def.virtualTables.find((table) => matchesVirtualTableName(table, lower));
    if (staticDef !== undefined) {
      return staticDef;
    }
  }
  if (kind !== 'CalculationRegister') {
    return undefined;
  }
  return baseCalculationRegisters
    .map(baseRegisterVirtualTableDef)
    .find((table) => matchesVirtualTableName(table, lower));
}

export interface QueryObjectFieldGroups {
  readonly dimensions: readonly QueryMetadataFieldDto[];
  readonly resources: readonly QueryMetadataFieldDto[];
  readonly attributes: readonly QueryMetadataFieldDto[];
  readonly standard: readonly QueryMetadataFieldDto[];
}

export function buildVirtualTableFields(
  def: QueryVirtualTableDef,
  groups: QueryObjectFieldGroups,
  options?: {
    readonly periodic?: boolean;
    readonly scheduleResources?: readonly QueryMetadataFieldDto[];
    /** Группы полей базового регистра расчёта для правил `baseRegisterField`. */
    readonly baseGroups?: QueryObjectFieldGroups;
  }
): readonly QueryMetadataFieldDto[] {
  const result: QueryMetadataFieldDto[] = [];
  const seen = new Set<string>();
  const add = (field: QueryMetadataFieldDto): void => {
    if (seen.has(field.name)) {
      return;
    }
    seen.add(field.name);
    result.push(field);
  };
  const addStatic = (field: QueryVirtualFieldDef): void => {
    add({
      name: field.name,
      ...(field.synonym === undefined ? {} : { synonym: field.synonym }),
      ...(field.type === undefined ? {} : { type: field.type }),
    });
  };
  for (const rule of def.fields) {
    if (rule.kind === 'static') {
      addStatic(rule.field);
      continue;
    }
    if (rule.kind === 'graphResource') {
      for (const field of options?.scheduleResources ?? []) {
        const suffix = rule.suffix;
        const synonym = field.synonym ?? field.name;
        add({
          name: `${field.name}${suffix}`,
          synonym: `${synonym}${suffix}`,
          ...(field.type === undefined ? {} : { type: field.type }),
        });
      }
      continue;
    }
    if (rule.kind === 'baseRegisterField') {
      const baseGroups = options?.baseGroups;
      if (baseGroups === undefined) {
        continue;
      }
      for (const field of selectVirtualSourceFields(rule.source, baseGroups)) {
        const suffix = rule.suffix;
        add({
          name: `${field.name}${suffix}`,
          ...(field.synonym === undefined ? {} : { synonym: `${field.synonym}${suffix}` }),
          ...(field.type === undefined ? {} : { type: field.type }),
        });
      }
      continue;
    }
    const sourceFields = selectVirtualSourceFields(rule.source, groups);
    for (const field of sourceFields) {
      const suffix = rule.suffix ?? '';
      const type = rule.type ?? field.type;
      add({
        name: `${field.name}${suffix}`,
        ...(field.synonym === undefined ? {} : { synonym: `${field.synonym}${suffix}` }),
        ...(type === undefined ? {} : { type }),
      });
    }
  }
  const periodic = options?.periodic === true;
  for (const conditional of def.conditionalFields ?? []) {
    if (conditional.requirePeriodicity === periodic) {
      addStatic(conditional.field);
    }
  }
  return result;
}

function selectVirtualSourceFields(
  source: QueryVirtualFieldSource,
  groups: QueryObjectFieldGroups
): readonly QueryMetadataFieldDto[] {
  switch (source) {
    case 'dimensions':
      return groups.dimensions;
    case 'resources':
      return groups.resources;
    case 'attributes':
      return groups.attributes;
    case 'standard':
      return groups.standard;
    case 'all':
      return [...groups.dimensions, ...groups.resources, ...groups.attributes];
  }
}

const PRIMITIVE_TYPE_NAMES: ReadonlyMap<string, string> = new Map([
  ['xs:string', 'Строка'],
  ['xs:decimal', 'Число'],
  ['xs:integer', 'Число'],
  ['xs:double', 'Число'],
  ['xs:float', 'Число'],
  ['xs:dateTime', 'Дата'],
  ['xs:date', 'Дата'],
  ['xs:boolean', 'Булево'],
  ['xs:base64Binary', 'ДвоичныеДанные'],
]);

/** Превращает значения `<v8:Type>` из XML в имя типа поля запроса; несколько типов — «Составной». */
export function formatQueryFieldType(types: readonly string[] | undefined): string | undefined {
  if (types === undefined || types.length === 0) {
    return undefined;
  }
  if (types.length > 1) {
    return 'Составной';
  }
  const raw = types[0];
  const primitive = PRIMITIVE_TYPE_NAMES.get(raw);
  if (primitive !== undefined) {
    return primitive;
  }
  const colon = raw.indexOf(':');
  if (colon > 0 && raw.slice(0, colon) === 'cfg') {
    const rest = raw.slice(colon + 1);
    const dot = rest.indexOf('.');
    if (dot <= 0 || dot === rest.length - 1) {
      return rest;
    }
    const typeName = rest.slice(0, dot);
    const objectName = rest.slice(dot + 1);
    const base = typeName.endsWith('Ref')
      ? typeName.slice(0, -3)
      : typeName.endsWith('Object')
        ? typeName.slice(0, -6)
        : typeName;
    const metaDef = Object.values(META_TYPES).find(
      (def) => (def.englishKind ?? def.kind) === base
    );
    return metaDef === undefined ? typeName : `${metaDef.label}.${objectName}`;
  }
  return raw;
}
