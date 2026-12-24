/**
 * Декларативный каталог таблиц запросов 1С по видам метаданных (`MetaKind`).
 * Ключи — только существующие виды из `META_TYPES`; русские префиксы таблиц
 * берутся в инфраструктуре из `ONE_C_TYPE_NAMES`, а не дублируются здесь.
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

export type QueryVirtualFieldSource = 'dimensions' | 'resources' | 'attributes' | 'all';

export type QueryVirtualFieldRule =
  | { readonly kind: 'objectField'; readonly source: QueryVirtualFieldSource; readonly suffix?: string; readonly type?: string }
  | { readonly kind: 'static'; readonly field: QueryVirtualFieldDef };

export interface QueryVirtualConditionalFieldRule {
  readonly requirePeriodicity: boolean;
  readonly field: QueryVirtualFieldDef;
}

export interface QueryVirtualTableDef {
  readonly name: string;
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

const BALANCE_PARAMETERS: readonly QueryVirtualTableParameter[] = [
  parameter('Период', true, false, 'Период, на который рассчитываются остатки.'),
  parameter('Счет', true, false, 'Счет бухгалтерского учета для отбора остатков.'),
  parameter('Условие', true, false, 'Условие отбора записей регистра.'),
];

const TURNOVER_PARAMETERS: readonly QueryVirtualTableParameter[] = [
  parameter('НачалоПериода', false, false, 'Начало периода оборотов.'),
  parameter('КонецПериода', false, false, 'Конец периода оборотов.'),
  parameter('Периодичность', true, false, 'Периодичность группировки оборотов.'),
  parameter('МетодДополнения', true, false, 'Метод дополнения групп записей.'),
  parameter('Условие', true, false, 'Условие отбора записей регистра.'),
];

const MOVEMENT_PARAMETERS: readonly QueryVirtualTableParameter[] = [
  parameter('НачалоПериода', false, false, 'Начало периода выборки движений.'),
  parameter('КонецПериода', false, false, 'Конец периода выборки движений.'),
  parameter('Условие', true, false, 'Условие отбора записей регистра.'),
];

const CALCULATION_PARAMETERS: readonly QueryVirtualTableParameter[] = [
  parameter('НачалоПериода', false, false, 'Начало периода расчета.'),
  parameter('КонецПериода', false, false, 'Конец периода расчета.'),
  parameter('ВидРасчета', true, true, 'Виды расчета для отбора данных.'),
  parameter('Условие', true, false, 'Условие отбора записей регистра.'),
];

const SUBCONTO_FIELDS: readonly QueryVirtualFieldRule[] = [1, 2, 3].map((index) =>
  staticField(`Субконто${String(index)}`, 'Составной')
);

const PERIOD_FIELD = staticField('Период', 'Дата');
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
  Catalog: {
    kind: 'Catalog',
    supportsTabularSections: true,
    virtualTables: [],
  },
  Document: {
    kind: 'Document',
    supportsTabularSections: true,
    virtualTables: [],
  },
  DocumentJournal: {
    kind: 'DocumentJournal',
    supportsTabularSections: false,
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
        parameters: SLICE_PARAMETERS,
        fields: SLICE_FIELDS,
        conditionalFields: PERIOD_CONDITIONAL_FIELDS,
      },
      {
        name: 'СрезПервых',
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
        parameters: PERIOD_PARAMETERS,
        fields: [
          objectField('dimensions'),
          objectField('resources', 'Остаток'),
        ],
      },
      {
        name: 'Обороты',
        parameters: TURNOVER_PARAMETERS,
        fields: TURNOVER_FIELDS,
      },
      {
        name: 'ОстаткиИОбороты',
        parameters: TURNOVER_PARAMETERS,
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
        parameters: BALANCE_PARAMETERS,
        fields: [
          objectField('dimensions'),
          objectField('resources', 'Остаток'),
          staticField('Счет', 'ПланСчетов'),
          ...SUBCONTO_FIELDS,
        ],
      },
      {
        name: 'Обороты',
        parameters: TURNOVER_PARAMETERS,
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
        parameters: TURNOVER_PARAMETERS,
        fields: [
          objectField('dimensions'),
          objectField('resources', 'НачальныйОстаток'),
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
        parameters: MOVEMENT_PARAMETERS,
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
        parameters: CALCULATION_PARAMETERS,
        fields: [
          objectField('dimensions'),
          objectField('resources'),
          objectField('attributes'),
          PERIOD_FIELD,
        ],
      },
      {
        name: 'БазовыеДанные',
        parameters: CALCULATION_PARAMETERS,
        fields: [
          objectField('dimensions'),
          objectField('resources'),
          objectField('attributes'),
          PERIOD_FIELD,
        ],
      },
      {
        name: 'ФактическиеДействия',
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
  ChartOfCharacteristicTypes: {
    kind: 'ChartOfCharacteristicTypes',
    supportsTabularSections: true,
    virtualTables: [],
  },
  ChartOfAccounts: {
    kind: 'ChartOfAccounts',
    supportsTabularSections: true,
    virtualTables: [],
  },
  ChartOfCalculationTypes: {
    kind: 'ChartOfCalculationTypes',
    supportsTabularSections: true,
    virtualTables: [],
  },
  ExchangePlan: {
    kind: 'ExchangePlan',
    supportsTabularSections: true,
    virtualTables: [],
  },
  BusinessProcess: {
    kind: 'BusinessProcess',
    supportsTabularSections: true,
    virtualTables: [],
  },
  Task: {
    kind: 'Task',
    supportsTabularSections: true,
    virtualTables: [],
  },
};

export function getQueryTableKindDef(kind: MetaKind): QueryTableKindDef | undefined {
  return QUERY_TABLE_KIND_DEFS[kind];
}

export function findQueryVirtualTableDef(
  kind: MetaKind,
  virtualTableName: string
): QueryVirtualTableDef | undefined {
  const lower = virtualTableName.toLowerCase();
  return getQueryTableKindDef(kind)?.virtualTables.find(
    (table) => table.name.toLowerCase() === lower
  );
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
  options?: { readonly periodic?: boolean }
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
