import * as assert from 'assert';
import { META_TYPES, type MetaKind } from '../../domain/MetaTypes';
import {
  QUERY_GRAPH_PERIOD_SUFFIXES,
  QUERY_TABLE_KIND_DEFS,
  buildVirtualTableFields,
  getQueryBaseRegisterName,
  findQueryVirtualTableDef,
  formatQueryFieldType,
  getQueryTableKindDef,
  getQueryVirtualTableDefs,
  isQueryBaseRegisterTableName,
  normalizeQueryTableName,
  normalizeQueryTempTableName,
  type QueryObjectFieldGroups,
  type QueryVirtualTableDef,
} from '../../domain/query/QueryTableCatalog';
import { ONE_C_TYPE_NAMES } from '../../infra/repository/RepositoryObjectNames';

const QUERY_KINDS: readonly MetaKind[] = (Object.keys(META_TYPES) as MetaKind[]).filter(
  (kind) => META_TYPES[kind].queryTables !== undefined
);

suite('Конструктор запросов 1С: каталог таблиц (#328, этап 4)', () => {
  test('каталог привязан к META_TYPES и ONE_C_TYPE_NAMES', () => {
    for (const kind of QUERY_KINDS) {
      assert.strictEqual(META_TYPES[kind].kind, kind, kind);
      const queryTables = META_TYPES[kind].queryTables;
      assert.ok(queryTables, kind);
      const prefix = ONE_C_TYPE_NAMES[kind];
      assert.ok(prefix !== undefined && prefix !== '', `нет русского префикса для ${kind}`);
      const def = getQueryTableKindDef(kind);
      assert.ok(def, kind);
      assert.strictEqual(def.kind, kind);
      assert.strictEqual(def.supportsTabularSections, queryTables.supportsTabularSections, kind);
      for (const virtualTable of def.virtualTables) {
        assert.ok(virtualTable.name !== '', `${kind}: пустое имя виртуальной таблицы`);
        for (const parameter of virtualTable.parameters) {
          assert.strictEqual(typeof parameter.optional, 'boolean');
          assert.strictEqual(typeof parameter.repeatable, 'boolean');
          assert.ok(parameter.description.length > 0);
        }
      }
    }
    for (const kind of Object.keys(QUERY_TABLE_KIND_DEFS) as MetaKind[]) {
      assert.ok(
        META_TYPES[kind].queryTables !== undefined,
        `${kind}: особая запись каталога требует queryTables в META_TYPES`
      );
      assert.strictEqual(getQueryTableKindDef(kind), QUERY_TABLE_KIND_DEFS[kind]);
    }
    assert.strictEqual(getQueryTableKindDef('Report'), undefined);
    assert.strictEqual(getQueryTableKindDef('configuration'), undefined);

    for (const kind of QUERY_KINDS) {
      const prefix = ONE_C_TYPE_NAMES[kind];
      assert.ok(prefix !== undefined);
      assert.strictEqual(
        normalizeQueryTableName(`${prefix}.Объект`),
        `${kind.toUpperCase()}.ОБЪЕКТ`,
        kind
      );
      const english = META_TYPES[kind].englishKind;
      if (english !== undefined) {
        assert.strictEqual(
          normalizeQueryTableName(`${english}.Объект`),
          `${kind.toUpperCase()}.ОБЪЕКТ`,
          english
        );
      }
    }
    assert.strictEqual(normalizeQueryTableName('  справочник . товары '), 'CATALOG.ТОВАРЫ');
    assert.strictEqual(normalizeQueryTableName('Функция'), 'ФУНКЦИЯ');
    assert.strictEqual(normalizeQueryTempTableName('  справочник '), 'СПРАВОЧНИК');
    assert.strictEqual(normalizeQueryTempTableName('Catalog'), 'CATALOG');
    assert.strictEqual(normalizeQueryTempTableName('Справочник'), 'СПРАВОЧНИК');
  });

  test('обычные таблицы, табличные части и встроенные поля видов', () => {
    const tabularKinds: readonly MetaKind[] = [
      'Catalog',
      'Document',
      'ChartOfCharacteristicTypes',
      'ChartOfAccounts',
      'ChartOfCalculationTypes',
      'ExchangePlan',
      'BusinessProcess',
      'Task',
    ];
    for (const kind of QUERY_KINDS) {
      const def = getQueryTableKindDef(kind);
      assert.ok(def, kind);
      assert.strictEqual(def.supportsTabularSections, tabularKinds.includes(kind), kind);
    }
    assert.deepStrictEqual(
      getQueryTableKindDef('Enum')?.builtInFields?.map((field) => field.name),
      ['Ссылка', 'Порядок']
    );
    assert.deepStrictEqual(
      getQueryTableKindDef('Constant')?.builtInFields?.map((field) => field.name),
      ['Значение']
    );
  });

  test('виртуальные таблицы регистров и параметры', () => {
    const expected: readonly [MetaKind, readonly string[]][] = [
      ['InformationRegister', ['СрезПоследних', 'СрезПервых']],
      ['AccumulationRegister', ['Остатки', 'Обороты', 'ОстаткиИОбороты']],
      [
        'AccountingRegister',
        ['Остатки', 'Обороты', 'ОстаткиИОбороты', 'ДвиженияССубконто', 'ОборотыДтКт'],
      ],
      [
        'CalculationRegister',
        ['ДействияПериода', 'ДанныеГрафика', 'БазовыеДанные', 'ФактическийПериодДействия'],
      ],
    ];
    for (const [kind, names] of expected) {
      const def = getQueryTableKindDef(kind);
      assert.ok(def, kind);
      assert.deepStrictEqual(
        def.virtualTables.map((table) => table.name),
        names,
        kind
      );
      for (const name of names) {
        assert.ok(findQueryVirtualTableDef(kind, name), `${kind}.${name}`);
        assert.ok(findQueryVirtualTableDef(kind, name.toLowerCase()), `${kind}.${name.toLowerCase()}`);
        assert.strictEqual(findQueryVirtualTableDef(kind, 'НетТакой'), undefined);
      }
    }
    assert.ok(findQueryVirtualTableDef('Catalog', 'Остатки') === undefined);
    assert.ok(findQueryVirtualTableDef('Report', 'Остатки') === undefined);

    const slice = findQueryVirtualTableDef('InformationRegister', 'СрезПоследних');
    assert.ok(slice);
    assert.strictEqual(slice.requiresPeriodicity, true);
    assert.deepStrictEqual(slice.parameters.map((parameter) => parameter.name), ['Период', 'Условие']);
    assert.ok(slice.parameters.every((parameter) => parameter.optional && !parameter.repeatable));
    assert.strictEqual(
      findQueryVirtualTableDef('InformationRegister', 'СрезПервых')?.requiresPeriodicity,
      true
    );
    const nonSliceKinds: readonly [MetaKind, string][] = [
      ['AccumulationRegister', 'Остатки'],
      ['AccumulationRegister', 'Обороты'],
      ['AccumulationRegister', 'ОстаткиИОбороты'],
      ['AccountingRegister', 'Остатки'],
      ['AccountingRegister', 'Обороты'],
      ['AccountingRegister', 'ОстаткиИОбороты'],
      ['AccountingRegister', 'ДвиженияССубконто'],
      ['AccountingRegister', 'ОборотыДтКт'],
      ['CalculationRegister', 'ДействияПериода'],
      ['CalculationRegister', 'ДанныеГрафика'],
      ['CalculationRegister', 'БазовыеДанные'],
      ['CalculationRegister', 'ФактическийПериодДействия'],
    ];
    for (const [kind, name] of nonSliceKinds) {
      assert.strictEqual(findQueryVirtualTableDef(kind, name)?.requiresPeriodicity, false, `${kind}.${name}`);
    }

    const accountingBalance = findQueryVirtualTableDef('AccountingRegister', 'Остатки');
    assert.ok(accountingBalance);
    assert.deepStrictEqual(
      accountingBalance.parameters.map((parameter) => [parameter.name, parameter.optional, parameter.repeatable]),
      [
        ['Период', true, false],
        ['УсловиеСчета', true, false],
        ['Субконто', true, false],
        ['Условие', true, false],
      ]
    );
    const accumulationBalance = findQueryVirtualTableDef('AccumulationRegister', 'Остатки');
    assert.ok(accumulationBalance);
    assert.deepStrictEqual(
      accumulationBalance.parameters.map((parameter) => parameter.name),
      ['Период', 'Условие']
    );

    const turnover = findQueryVirtualTableDef('AccumulationRegister', 'ОстаткиИОбороты');
    assert.ok(turnover);
    assert.deepStrictEqual(
      turnover.parameters.map((parameter) => [parameter.name, parameter.optional, parameter.repeatable]),
      [
        ['НачалоПериода', true, false],
        ['КонецПериода', true, false],
        ['Периодичность', true, false],
        ['МетодДополнения', true, false],
        ['Условие', true, false],
      ]
    );
    const accountingBalanceAndTurnover = findQueryVirtualTableDef(
      'AccountingRegister',
      'ОстаткиИОбороты'
    );
    assert.ok(accountingBalanceAndTurnover);
    assert.deepStrictEqual(
      accountingBalanceAndTurnover.parameters.map((parameter) => [
        parameter.name,
        parameter.optional,
        parameter.repeatable,
      ]),
      [
        ['НачалоПериода', true, false],
        ['КонецПериода', true, false],
        ['Периодичность', true, false],
        ['МетодДополнения', true, false],
        ['УсловиеСчета', true, false],
        ['Субконто', true, false],
        ['Условие', true, false],
      ]
    );
    const turnoverOnly = findQueryVirtualTableDef('AccumulationRegister', 'Обороты');
    assert.ok(turnoverOnly);
    assert.deepStrictEqual(
      turnoverOnly.parameters.map((parameter) => [parameter.name, parameter.optional, parameter.repeatable]),
      [
        ['НачалоПериода', true, false],
        ['КонецПериода', true, false],
        ['Периодичность', true, false],
        ['Условие', true, false],
      ]
    );
    const accountingTurnover = findQueryVirtualTableDef('AccountingRegister', 'Обороты');
    assert.ok(accountingTurnover);
    assert.deepStrictEqual(
      accountingTurnover.parameters.map((parameter) => [parameter.name, parameter.optional, parameter.repeatable]),
      [
        ['НачалоПериода', true, false],
        ['КонецПериода', true, false],
        ['Периодичность', true, false],
        ['УсловиеСчета', true, false],
        ['Субконто', true, false],
        ['Условие', true, false],
        ['УсловиеКорСчета', true, false],
        ['КорСубконто', true, false],
      ]
    );
    assert.deepStrictEqual(
      findQueryVirtualTableDef('AccountingRegister', 'ОборотыДтКт')?.parameters.map((parameter) => [
        parameter.name,
        parameter.optional,
        parameter.repeatable,
      ]),
      [
        ['НачалоПериода', true, false],
        ['КонецПериода', true, false],
        ['Периодичность', true, false],
        ['УсловиеСчетаДт', true, false],
        ['СубконтоДт', true, false],
        ['УсловиеСчетаКт', true, false],
        ['СубконтоКт', true, false],
        ['Условие', true, false],
      ]
    );
    const movements = findQueryVirtualTableDef('AccountingRegister', 'ДвиженияССубконто');
    assert.ok(movements);
    assert.deepStrictEqual(
      movements.parameters.map((parameter) => [parameter.name, parameter.optional]),
      [
        ['НачалоПериода', true],
        ['КонецПериода', true],
        ['Условие', true],
      ]
    );
    const graph = findQueryVirtualTableDef('CalculationRegister', 'ДанныеГрафика');
    assert.ok(graph);
    assert.strictEqual(graph.requiresActionPeriod, true);
    assert.deepStrictEqual(
      graph.parameters.map((parameter) => [parameter.name, parameter.optional, parameter.repeatable]),
      [['Условие', true, true]]
    );

    const baseData = findQueryVirtualTableDef('CalculationRegister', 'БазовыеДанные');
    assert.ok(baseData);
    assert.notStrictEqual(baseData.requiresActionPeriod, true);
    const calcType = baseData.parameters.find((parameter) => parameter.name === 'ВидРасчета');
    assert.ok(calcType);
    assert.strictEqual(calcType.optional, true);
    assert.strictEqual(calcType.repeatable, true);

    const actualActions = findQueryVirtualTableDef(
      'CalculationRegister',
      'ФактическийПериодДействия'
    );
    assert.ok(actualActions);
    assert.strictEqual(actualActions.name, 'ФактическийПериодДействия');
    assert.deepStrictEqual(actualActions.aliases, ['ФактическиеДействия', 'ActualActionPeriod']);
    assert.notStrictEqual(actualActions.requiresActionPeriod, true);
    for (const alias of ['ФактическиеДействия', 'ActualActionPeriod']) {
      assert.strictEqual(findQueryVirtualTableDef('CalculationRegister', alias), actualActions, alias);
      assert.strictEqual(
        findQueryVirtualTableDef('CalculationRegister', alias.toLowerCase()),
        actualActions,
        alias
      );
      assert.strictEqual(
        normalizeQueryTableName(`РегистрРасчета.Начисления.${alias}`),
        'CALCULATIONREGISTER.НАЧИСЛЕНИЯ.ФАКТИЧЕСКИЙПЕРИОДДЕЙСТВИЯ',
        alias
      );
    }
    assert.strictEqual(
      normalizeQueryTableName('CalculationRegister.Начисления.ФактическийПериодДействия'),
      'CALCULATIONREGISTER.НАЧИСЛЕНИЯ.ФАКТИЧЕСКИЙПЕРИОДДЕЙСТВИЯ'
    );
  });

  test('английские имена виртуальных таблиц — алиасы с русским каноном', () => {
    const cases: readonly [MetaKind, string, string][] = [
      ['InformationRegister', 'СрезПоследних', 'SliceLast'],
      ['InformationRegister', 'СрезПервых', 'SliceFirst'],
      ['AccumulationRegister', 'Остатки', 'Balance'],
      ['AccumulationRegister', 'Обороты', 'Turnovers'],
      ['AccumulationRegister', 'ОстаткиИОбороты', 'BalanceAndTurnovers'],
      ['AccountingRegister', 'Остатки', 'Balance'],
      ['AccountingRegister', 'Обороты', 'Turnovers'],
      ['AccountingRegister', 'ОстаткиИОбороты', 'BalanceAndTurnovers'],
      ['AccountingRegister', 'ДвиженияССубконто', 'RecordsWithSubconto'],
      ['AccountingRegister', 'ОборотыДтКт', 'TurnoversDrCr'],
      ['CalculationRegister', 'ДействияПериода', 'ActionPeriod'],
      ['CalculationRegister', 'ДанныеГрафика', 'ScheduleData'],
      ['CalculationRegister', 'БазовыеДанные', 'BaseData'],
      ['CalculationRegister', 'ФактическийПериодДействия', 'ActualActionPeriod'],
      ['CalculationRegister', 'ФактическийПериодДействия', 'ФактическиеДействия'],
    ];
    for (const [kind, canonical, alias] of cases) {
      const def = findQueryVirtualTableDef(kind, canonical);
      assert.ok(def, `${kind}.${canonical}`);
      assert.strictEqual(findQueryVirtualTableDef(kind, alias), def, `${kind}.${alias}`);
      assert.strictEqual(findQueryVirtualTableDef(kind, alias.toLowerCase()), def, `${kind}.${alias}`);
      assert.strictEqual(findQueryVirtualTableDef(kind, alias.toUpperCase()), def, `${kind}.${alias}`);
      const prefix = ONE_C_TYPE_NAMES[kind];
      assert.ok(prefix, kind);
      assert.strictEqual(
        normalizeQueryTableName(`${prefix}.Объект.${alias}`),
        `${kind.toUpperCase()}.ОБЪЕКТ.${canonical.toUpperCase()}`,
        `${kind}.${alias}`
      );
      assert.strictEqual(
        normalizeQueryTableName(`${kind}.Объект.${alias}`),
        `${kind.toUpperCase()}.ОБЪЕКТ.${canonical.toUpperCase()}`,
        `${kind}.${alias}`
      );
    }
  });

  test('базовые регистры расчёта: динамические ВТ База<Имя>/Base<Имя> и алиасы', () => {
    const staticNames = [
      'ДействияПериода',
      'ДанныеГрафика',
      'БазовыеДанные',
      'ФактическийПериодДействия',
    ];
    assert.deepStrictEqual(
      getQueryVirtualTableDefs('CalculationRegister').map((table) => table.name),
      staticNames
    );
    assert.deepStrictEqual(getQueryVirtualTableDefs('Report'), []);

    const withBases = getQueryVirtualTableDefs('CalculationRegister', ['Базовый', 'Accruals']);
    assert.deepStrictEqual(withBases.map((table) => table.name), [
      ...staticNames,
      'БазаБазовый',
      'BaseAccruals',
    ]);
    assert.deepStrictEqual(withBases.slice(staticNames.length).map((table) => table.aliases), [
      ['BaseБазовый'],
      ['БазаAccruals'],
    ]);

    const russianBase = findQueryVirtualTableDef('CalculationRegister', 'БазаБазовый', ['Базовый']);
    assert.ok(russianBase);
    assert.strictEqual(russianBase.name, 'БазаБазовый');
    assert.strictEqual(
      findQueryVirtualTableDef('CalculationRegister', 'BaseБазовый', ['Базовый']),
      russianBase
    );
    assert.strictEqual(
      findQueryVirtualTableDef('CalculationRegister', 'baseбазовый', ['Базовый']),
      russianBase
    );
    assert.deepStrictEqual(
      russianBase.parameters.map((parameter) => [parameter.name, parameter.optional, parameter.repeatable]),
      [
        ['ИзмеренияОсновного', true, false],
        ['ИзмеренияБазового', true, false],
        ['Разрезы', true, false],
      ]
    );
    assert.deepStrictEqual(
      russianBase.fields.map((rule) =>
        rule.kind === 'static'
          ? rule.field.name
          : rule.kind === 'graphResource'
            ? rule.suffix
            : rule.kind === 'baseRegisterField'
              ? `${rule.source}:${rule.suffix}`
              : rule.source
      ),
      ['dimensions', 'resources', 'attributes', 'standard', 'Период', 'dimensions:Разрез', 'resources:База']
    );
    assert.deepStrictEqual(
      russianBase.fields.filter((rule) => rule.kind === 'static').map((rule) => rule.field),
      [{ name: 'Период', synonym: 'Период', type: 'Дата' }]
    );

    const latinBase = findQueryVirtualTableDef('CalculationRegister', 'BaseAccruals', ['Accruals']);
    assert.ok(latinBase);
    assert.strictEqual(latinBase.name, 'BaseAccruals');
    assert.strictEqual(
      findQueryVirtualTableDef('CalculationRegister', 'базаaccruals', ['Accruals']),
      latinBase
    );
    assert.strictEqual(
      findQueryVirtualTableDef('CalculationRegister', 'БазаЧужой', ['Базовый']),
      undefined
    );
    assert.strictEqual(
      findQueryVirtualTableDef('CalculationRegister', 'БазаБазовый'),
      undefined
    );
    assert.strictEqual(
      findQueryVirtualTableDef('Catalog', 'БазаБазовый', ['Базовый']),
      undefined
    );
    assert.strictEqual(
      findQueryVirtualTableDef('CalculationRegister', 'БазовыеДанные')?.name,
      'БазовыеДанные'
    );

    assert.strictEqual(
      normalizeQueryTableName('РегистрРасчета.Начисления.БазаБазовый'),
      'CALCULATIONREGISTER.НАЧИСЛЕНИЯ.БАЗАБАЗОВЫЙ'
    );
    assert.strictEqual(
      normalizeQueryTableName('РегистрРасчета.Начисления.БазовыеДанные'),
      'CALCULATIONREGISTER.НАЧИСЛЕНИЯ.БАЗОВЫЕДАННЫЕ'
    );
    assert.strictEqual(
      normalizeQueryTableName('CalculationRegister.Начисления.BaseБазовый'),
      'CALCULATIONREGISTER.НАЧИСЛЕНИЯ.БАЗАБАЗОВЫЙ'
    );
    assert.strictEqual(
      normalizeQueryTableName('РегистрРасчета.Начисления.BaseAccruals'),
      'CALCULATIONREGISTER.НАЧИСЛЕНИЯ.BASEACCRUALS'
    );
    assert.strictEqual(
      normalizeQueryTableName('РегистрРасчета.Начисления.БазаAccruals'),
      'CALCULATIONREGISTER.НАЧИСЛЕНИЯ.BASEACCRUALS'
    );
    assert.strictEqual(
      normalizeQueryTableName('РегистрРасчета.Начисления.База'),
      'CALCULATIONREGISTER.НАЧИСЛЕНИЯ.БАЗА'
    );
    assert.strictEqual(
      normalizeQueryTableName('РегистрРасчета.Начисления.Base'),
      'CALCULATIONREGISTER.НАЧИСЛЕНИЯ.BASE'
    );
    assert.strictEqual(
      normalizeQueryTableName('РегистрРасчета.Начисления.Неизвестная'),
      'CALCULATIONREGISTER.НАЧИСЛЕНИЯ.НЕИЗВЕСТНАЯ'
    );
    assert.strictEqual(
      normalizeQueryTableName('Справочник.Товары.БазовыеПоле'),
      'CATALOG.ТОВАРЫ.БАЗОВЫЕПОЛЕ'
    );
    assert.strictEqual(isQueryBaseRegisterTableName('БазаБазовый'), true);
    assert.strictEqual(isQueryBaseRegisterTableName('БазовыеДанные'), false);
    assert.strictEqual(isQueryBaseRegisterTableName('BaseAccruals'), true);
    assert.strictEqual(isQueryBaseRegisterTableName('База'), false);
    assert.strictEqual(isQueryBaseRegisterTableName('Base'), false);
    assert.strictEqual(isQueryBaseRegisterTableName('Остатки'), false);
    assert.strictEqual(getQueryBaseRegisterName('БазаБазовый'), 'Базовый');
    assert.strictEqual(getQueryBaseRegisterName('BaseAccruals'), 'Accruals');
    assert.strictEqual(getQueryBaseRegisterName('Остатки'), undefined);
  });

  test('buildVirtualTableFields применяет правила полей, суффиксы, типы и периодичность', () => {
    const def: QueryVirtualTableDef = {
      name: 'Тест',
      aliases: [],
      requiresPeriodicity: false,
      parameters: [],
      fields: [
        { kind: 'objectField', source: 'dimensions' },
        { kind: 'objectField', source: 'resources', suffix: 'Остаток' },
        { kind: 'objectField', source: 'attributes', type: 'Строка' },
        { kind: 'static', field: { name: 'Счет', synonym: 'Счет учета', type: 'ПланСчетов' } },
        { kind: 'static', field: { name: 'БезТипа' } },
        { kind: 'objectField', source: 'all' },
        { kind: 'static', field: { name: 'Счет', type: 'Другой' } },
      ],
      conditionalFields: [
        { requirePeriodicity: true, field: { name: 'Период', synonym: 'Период', type: 'Дата' } },
        { requirePeriodicity: false, field: { name: 'НеПериодическоеПоле', type: 'Булево' } },
      ],
    };
    const groups: QueryObjectFieldGroups = {
      dimensions: [{ name: 'Номенклатура', synonym: 'Номенклатура', type: 'Справочник.Номенклатура' }],
      resources: [{ name: 'Количество', synonym: 'Количество', type: 'Число' }],
      attributes: [{ name: 'Комментарий', type: 'Строка' }],
      standard: [{ name: 'Ссылка', synonym: 'Ссылка' }],
    };

    assert.deepStrictEqual(buildVirtualTableFields(def, groups, { periodic: true }), [
      { name: 'Номенклатура', synonym: 'Номенклатура', type: 'Справочник.Номенклатура' },
      { name: 'КоличествоОстаток', synonym: 'КоличествоОстаток', type: 'Число' },
      { name: 'Комментарий', type: 'Строка' },
      { name: 'Счет', synonym: 'Счет учета', type: 'ПланСчетов' },
      { name: 'БезТипа' },
      { name: 'Количество', synonym: 'Количество', type: 'Число' },
      { name: 'Период', synonym: 'Период', type: 'Дата' },
    ]);
    assert.deepStrictEqual(buildVirtualTableFields(def, groups), [
      { name: 'Номенклатура', synonym: 'Номенклатура', type: 'Справочник.Номенклатура' },
      { name: 'КоличествоОстаток', synonym: 'КоличествоОстаток', type: 'Число' },
      { name: 'Комментарий', type: 'Строка' },
      { name: 'Счет', synonym: 'Счет учета', type: 'ПланСчетов' },
      { name: 'БезТипа' },
      { name: 'Количество', synonym: 'Количество', type: 'Число' },
      { name: 'НеПериодическоеПоле', type: 'Булево' },
    ]);
    assert.deepStrictEqual(buildVirtualTableFields(def, { ...groups, dimensions: [], resources: [], attributes: [] }, { periodic: false }), [
      { name: 'Счет', synonym: 'Счет учета', type: 'ПланСчетов' },
      { name: 'БезТипа' },
      { name: 'НеПериодическоеПоле', type: 'Булево' },
    ]);
    const plainDef: QueryVirtualTableDef = {
      name: 'БезУсловий',
      aliases: [],
      requiresPeriodicity: false,
      parameters: [],
      fields: [
        { kind: 'objectField', source: 'attributes' },
      ],
    };
    assert.deepStrictEqual(
      buildVirtualTableFields(plainDef, {
        dimensions: [],
        resources: [],
        attributes: [{ name: 'БезТипа' }],
        standard: [],
      }),
      [{ name: 'БезТипа' }]
    );

    for (const kind of ['AccumulationRegister', 'AccountingRegister'] as const) {
      const balanceAndTurnover = findQueryVirtualTableDef(kind, 'ОстаткиИОбороты');
      assert.ok(balanceAndTurnover, kind);
      const fields = buildVirtualTableFields(balanceAndTurnover, groups);
      const byName = new Map(fields.map((field) => [field.name, field]));
      assert.deepStrictEqual(byName.get('КоличествоОборот'), {
        name: 'КоличествоОборот',
        synonym: 'КоличествоОборот',
        type: 'Число',
      });
      const names = fields.map((field) => field.name);
      assert.ok(
        names.indexOf('КоличествоОборот') === names.indexOf('КоличествоНачальныйОстаток') + 1,
        `${kind}: ${names.join(', ')}`
      );
      assert.ok(names.includes('КоличествоПриход'));
      assert.ok(names.includes('КоличествоРасход'));
      assert.ok(names.includes('КоличествоКонечныйОстаток'));
    }

    const graph = findQueryVirtualTableDef('CalculationRegister', 'ДанныеГрафика');
    assert.ok(graph);
    assert.deepStrictEqual(
      buildVirtualTableFields(graph, groups).map((field) => field.name),
      ['Номенклатура', 'Количество', 'Комментарий', 'Период']
    );
    const graphFields = buildVirtualTableFields(graph, groups, {
      scheduleResources: [
        { name: 'Значение', synonym: 'Значение графика', type: 'Число' },
        { name: 'Отметка' },
      ],
    });
    const graphByName = new Map(graphFields.map((field) => [field.name, field]));
    for (const suffix of QUERY_GRAPH_PERIOD_SUFFIXES) {
      assert.deepStrictEqual(graphByName.get(`Значение${suffix}`), {
        name: `Значение${suffix}`,
        synonym: `Значение графика${suffix}`,
        type: 'Число',
      });
      assert.deepStrictEqual(graphByName.get(`Отметка${suffix}`), {
        name: `Отметка${suffix}`,
        synonym: `Отметка${suffix}`,
      });
    }
    assert.strictEqual(
      buildVirtualTableFields(graph, groups, { scheduleResources: [] }).length,
      4
    );

    const baseDef = findQueryVirtualTableDef('CalculationRegister', 'БазаБазовый', ['Базовый']);
    assert.ok(baseDef);
    const hostGroups = {
      dimensions: [{ name: 'Организация' }],
      resources: [{ name: 'Сумма', type: 'Число' }],
      attributes: [{ name: 'Комментарий' }],
      standard: [
        { name: 'ВидРасчета', synonym: 'Вид расчета' },
        { name: 'Регистратор', synonym: 'Регистратор' },
      ],
    };
    const baseGroups = {
      dimensions: [{ name: 'Сотрудник', synonym: 'Сотрудник', type: 'Справочник.Сотрудники' }],
      resources: [{ name: 'Оклад', type: 'Число' }, { name: 'Надбавка' }],
      attributes: [{ name: 'Примечание', type: 'Строка' }],
      standard: [{ name: 'Регистратор', synonym: 'Регистратор' }],
    };
    assert.deepStrictEqual(
      buildVirtualTableFields(baseDef, hostGroups, { baseGroups }),
      [
        { name: 'Организация' },
        { name: 'Сумма', type: 'Число' },
        { name: 'Комментарий' },
        { name: 'ВидРасчета', synonym: 'Вид расчета' },
        { name: 'Регистратор', synonym: 'Регистратор' },
        { name: 'Период', synonym: 'Период', type: 'Дата' },
        {
          name: 'СотрудникРазрез',
          synonym: 'СотрудникРазрез',
          type: 'Справочник.Сотрудники',
        },
        { name: 'ОкладБаза', type: 'Число' },
        { name: 'НадбавкаБаза' },
      ]
    );
    assert.deepStrictEqual(
      buildVirtualTableFields(baseDef, hostGroups).map((field) => field.name),
      ['Организация', 'Сумма', 'Комментарий', 'ВидРасчета', 'Регистратор', 'Период']
    );
  });

  test('formatQueryFieldType переводит типы XML в имена типов запроса', () => {
    assert.strictEqual(formatQueryFieldType(undefined), undefined);
    assert.strictEqual(formatQueryFieldType([]), undefined);
    assert.strictEqual(formatQueryFieldType(['xs:string']), 'Строка');
    assert.strictEqual(formatQueryFieldType(['xs:decimal']), 'Число');
    assert.strictEqual(formatQueryFieldType(['xs:dateTime']), 'Дата');
    assert.strictEqual(formatQueryFieldType(['xs:boolean']), 'Булево');
    assert.strictEqual(formatQueryFieldType(['xs:base64Binary']), 'ДвоичныеДанные');
    assert.strictEqual(formatQueryFieldType(['xs:string', 'xs:decimal']), 'Составной');
    assert.strictEqual(formatQueryFieldType(['cfg:CatalogRef.Товары']), 'Справочник.Товары');
    assert.strictEqual(formatQueryFieldType(['cfg:DocumentObject.Заказ']), 'Документ.Заказ');
    assert.strictEqual(formatQueryFieldType(['cfg:EnumRef.Статусы']), 'Перечисление.Статусы');
    assert.strictEqual(formatQueryFieldType(['cfg:UnknownRef.X']), 'UnknownRef');
    assert.strictEqual(formatQueryFieldType(['cfg:ValueTable']), 'ValueTable');
    assert.strictEqual(formatQueryFieldType(['cfg:ValueTable.X']), 'ValueTable');
    assert.strictEqual(formatQueryFieldType(['cfg:CatalogRef.']), 'CatalogRef.');
    assert.strictEqual(formatQueryFieldType(['custom:Type']), 'custom:Type');
    assert.strictEqual(formatQueryFieldType(['ValueTable']), 'ValueTable');
    // Повреждённый XML не должен возвращать свойства Object.prototype как тип.
    assert.strictEqual(formatQueryFieldType(['toString']), 'toString');
    assert.strictEqual(formatQueryFieldType(['constructor']), 'constructor');
    assert.strictEqual(formatQueryFieldType(['__proto__']), '__proto__');
  });
});
