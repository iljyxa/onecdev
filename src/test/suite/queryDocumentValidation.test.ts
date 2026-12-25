import * as assert from 'assert';
import type {
  QueryDocument,
  QueryExpression,
  QuerySelectBranch,
  QuerySelectQuery,
} from '../../domain/query/QueryModel';
import { generateQueryDocument } from '../../domain/query/QueryGenerator';
import { parseQueryDocument } from '../../domain/query/QueryParser';
import {
  findQueryVirtualTableDef,
  normalizeQueryTableName,
} from '../../domain/query/QueryTableCatalog';
import {
  validateQueryDocument,
  type QueryValidationOptions,
} from '../../domain/query/QueryValidation';

function parseOk(source: string): QueryDocument {
  const result = parseQueryDocument(source);
  if (!result.ok) {
    assert.fail(`Ожидался разбор документа: ${source}\n${result.kind}: ${result.reason}`);
  }
  return result.document;
}

function validateUnknown(
  value: unknown,
  options?: QueryValidationOptions
): string[] {
  return validateQueryDocument(value as QueryDocument, options);
}

function assertValid(source: string, options?: QueryValidationOptions): void {
  const errors = validateQueryDocument(parseOk(source), options);
  assert.deepStrictEqual(errors, [], source);
}

function assertInvalid(
  value: unknown,
  expectedPart?: string,
  options?: QueryValidationOptions
): string[] {
  const errors = validateUnknown(value, options);
  assert.ok(errors.length > 0, `Ожидались ошибки валидации: ${JSON.stringify(value)}`);
  if (expectedPart !== undefined) {
    assert.ok(
      errors.some((message) => message.includes(expectedPart)),
      `Среди ошибок нет «${expectedPart}»:\n${errors.join('\n')}`
    );
  }
  return errors;
}

function assertInvalidSource(
  source: string,
  expectedPart?: string,
  options?: QueryValidationOptions
): string[] {
  return assertInvalid(parseOk(source), expectedPart, options);
}

function docWithExpression(expression: unknown): QueryDocument {
  const branch = {
    distinct: false,
    select: [{ expression }],
    from: null,
    groupBy: [],
  } as unknown as QuerySelectBranch;
  const query = {
    head: branch,
    unions: [],
    orderBy: [],
    autoOrder: false,
  } as QuerySelectQuery;
  return { statements: [{ kind: 'select', query, terminated: false }] };
}

function docWithBranch(patch: Record<string, unknown>): QueryDocument {
  const branch = {
    distinct: false,
    select: [{ expression: { kind: 'literal', literalKind: 'number', raw: '1' } }],
    from: null,
    groupBy: [],
    ...patch,
  } as unknown as QuerySelectBranch;
  const query = {
    head: branch,
    unions: [],
    orderBy: [],
    autoOrder: false,
  } as QuerySelectQuery;
  return { statements: [{ kind: 'select', query, terminated: false }] };
}

const literal = (raw = '1'): QueryExpression => ({
  kind: 'literal',
  literalKind: 'number',
  raw,
});

suite('Конструктор запросов 1С: валидация документа (#328, этап 3)', () => {
  test('корректные документы проходят валидацию без ошибок', () => {
    const validSources = [
      'ВЫБРАТЬ 1',
      'ВЫБРАТЬ *',
      'ВЫБРАТЬ РАЗЛИЧНЫЕ *',
      'ВЫБРАТЬ 1 ИЗ Справочник.Т КАК Т ЛЕВОЕ СОЕДИНЕНИЕ Справочник.У КАК У ПО Т.А = У.А, Справочник.Z КАК Z',
      'ВЫБРАТЬ Т.* КАК ВсеПоля, КОЛИЧЕСТВО(*) КАК Кол, СУММА(РАЗЛИЧНЫЕ Т.Сумма) КАК С',
      'ВЫБРАТЬ 1 ИТОГИ КОЛИЧЕСТВО(*), СУММА(А) ПО Т.А ИЕРАРХИЯ, Т.Б ТОЛЬКО ИЕРАРХИЯ, ОБЩИЕ',
      'ВЫБРАТЬ 1 КАК П ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 2 КАК П УПОРЯДОЧИТЬ ПО П ВОЗР, П УБЫВ',
      'ВЫБРАТЬ 1 ИЗ (ВЫБРАТЬ 1) КАК П',
      'ВЫБРАТЬ 1 ИЗ Функция() КАК Ф ВНУТРЕННЕЕ СОЕДИНЕНИЕ Функция(1, &П) КАК Ф2 ПО Ф.А = Ф2.А',
      'ВЫБРАТЬ 1 ИЗ Справочник.Т КАК Т ГДЕ Т.А = -1 И НЕ (Т.Б В (1, 2)) И Т.В ЕСТЬ NULL',
      'ВЫБРАТЬ Т.А, У.А ИЗ Справочник.Т КАК Т, Справочник.У КАК У ГДЕ Т.А = У.А',
      'ВЫБРАТЬ 1 ИЗ Справочник.Т КАК Т ГДЕ Т.А В (ВЫБРАТЬ 1)',
      'ВЫБРАТЬ 1 ИЗ Справочник.Т КАК Т ГДЕ Т.А В ИЕРАРХИИ (ВЫБРАТЬ 1)',
      'ВЫБРАТЬ 1 ИЗ Справочник.Т КАК Т ГДЕ Т.А = // комментарий\n 1',
      '// перед\nВЫБРАТЬ //c\n 1 // хвост',
      'ВЫБРАТЬ ПЕРВЫЕ 10 1',
      'ВЫБРАТЬ ПЕРВЫЕ &Кол 1',
      'ВЫБРАТЬ РАЗРЕШЕННЫЕ РАЗЛИЧНЫЕ ПЕРВЫЕ 10 1',
      'SELECT ALLOWED 1',
      'ВЫБРАТЬ 1 ИЗ Справочник.Т КАК Т ГДЕ Т.Ссылка ССЫЛКА Справочник.Товары',
      'ВЫБРАТЬ 1 ИЗ Справочник.Т КАК Т ГДЕ Т.Ссылка НЕ ССЫЛКА Справочник.Товары',
      'ВЫБРАТЬ 1 ИЗ Справочник.Т КАК Т ГДЕ Т.Имя ПОДОБНО "%a%" СПЕЦСИМВОЛ "!"',
      'ВЫБРАТЬ ВЫРАЗИТЬ(Т.Регистратор КАК Документ.Заказ).Номер КАК Номер ИЗ Справочник.Т КАК Т',
      'ВЫБРАТЬ ВЫРАЗИТЬ(Т.Регистратор КАК Документ.Заказ).Ссылка.Номер ИЗ Справочник.Т КАК Т',
      'ВЫБРАТЬ ВЫБОР КОГДА 1 = 1 ТОГДА 1 ИНАЧЕ 0 КОНЕЦ, ВЫБОР 1 КОГДА 1 ТОГДА 2 КОНЕЦ',
      [
        'ВЫБРАТЬ РАЗЛИЧНЫЕ ПЕРВЫЕ 10',
        '\tТ.Поле КАК Поле,',
        '\tКОЛИЧЕСТВО(*) КАК Кол',
        'ИЗ',
        '\tСправочник.Товары КАК Т',
        '\tЛЕВОЕ ВНЕШНЕЕ СОЕДИНЕНИЕ Справочник.Виды КАК В2 ПО Т.Вид = В2.Ссылка',
        '\tПОЛНОЕ СОЕДИНЕНИЕ Справочник.Цены КАК Ц ПО Ц.Товар = Т.Ссылка',
        'ГДЕ',
        '\tТ.Цена МЕЖДУ 1 И 100 И Т.Имя ПОДОБНО "%a%" И Т.Удалён ЕСТЬ НЕ NULL',
        'СГРУППИРОВАТЬ ПО',
        '\tТ.Поле',
        'ИМЕЮЩИЕ',
        '\tСУММА(Т.Цена) > 0',
        'УПОРЯДОЧИТЬ ПО',
        '\tТ.Поле ВОЗР,',
        '\tТ.Цена',
        'АВТОУПОРЯДОЧИВАНИЕ',
        'ИТОГИ',
        '\tСУММА(Т.Цена)',
        'ПО',
        '\tТ.Поле ИЕРАРХИЯ,',
        '\tТ.Б ТОЛЬКО ИЕРАРХИЯ,',
        '\tОБЩИЕ',
      ].join('\n'),
    ];
    for (const source of validSources) {
      assertValid(source);
    }
  });

  test('пакет с временными таблицами: создание, использование, уничтожение и рекурсия подзапросов', () => {
    assertValid(
      'ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт; ВЫБРАТЬ 1 ИЗ вт КАК Вт; УНИЧТОЖИТЬ ВТ;'
    );
    assertValid(
      'ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт; ВЫБРАТЬ 1 ИЗ (ВЫБРАТЬ 2 ИЗ Вт) КАК П'
    );
    assertValid(
      'ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт; УНИЧТОЖИТЬ Вт; ВЫБРАТЬ 2 ПОМЕСТИТЬ Вт; ВЫБРАТЬ 1 ИЗ Вт'
    );

    // Неизвестная таблица без точки может прийти из общего менеджера
    // временных таблиц BSL-кода, поэтому чтение и уничтожение не блокируются.
    assertValid('ВЫБРАТЬ 1 ИЗ Вт; ВЫБРАТЬ 2 ПОМЕСТИТЬ Вт');
    assertValid('ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт ИЗ Вт');
    assertValid('УНИЧТОЖИТЬ Вт;');
    assertValid('ВЫБРАТЬ 1 ИЗ Чужая КАК Ч');
    assertInvalidSource(
      'ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт; УНИЧТОЖИТЬ Вт; ВЫБРАТЬ 1 ИЗ Вт',
      'уничтожена'
    );
    assertInvalidSource(
      'УНИЧТОЖИТЬ Вт; ВЫБРАТЬ 1 ИЗ Вт',
      'уничтожена'
    );
    assertInvalidSource(
      'ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт; УНИЧТОЖИТЬ Вт; УНИЧТОЖИТЬ Вт;',
      'уже уничтожена'
    );
    assertInvalidSource(
      'ВЫБРАТЬ 1 КАК N ПОМЕСТИТЬ Вт; ВЫБРАТЬ 2 КАК N ПОМЕСТИТЬ вт',
      'уже создана'
    );
    assertInvalidSource('ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт; УНИЧТОЖИТЬ Справочник.Т;', 'временной таблицы');
  });

  test('временные таблицы сравниваются без учёта регистра и не склеивают префиксы видов', () => {
    assertValid(
      [
        'ВЫБРАТЬ 1 ПОМЕСТИТЬ Справочник;',
        'ВЫБРАТЬ 2 ПОМЕСТИТЬ Catalog;',
        'ВЫБРАТЬ * ИЗ Справочник;',
        'ВЫБРАТЬ * ИЗ Catalog;',
        'УНИЧТОЖИТЬ справочник;',
        'ВЫБРАТЬ * ИЗ catalog;',
      ].join(' ')
    );
    assertInvalidSource(
      'ВЫБРАТЬ 1 ПОМЕСТИТЬ Справочник; ВЫБРАТЬ 1 ПОМЕСТИТЬ Catalog; УНИЧТОЖИТЬ справочник; ВЫБРАТЬ 1 ИЗ Справочник',
      'уничтожена'
    );
    assertValid(
      'ВЫБРАТЬ 1 ПОМЕСТИТЬ Справочник; УНИЧТОЖИТЬ Catalog; ВЫБРАТЬ * ИЗ Справочник'
    );
  });

  test('metadataTables: известные и неизвестные таблицы, нормализация имён', () => {
    const query = 'ВЫБРАТЬ 1 ИЗ Справочник.Товары КАК Т';
    assertValid(query);
    assertValid(query, { metadataTables: new Set(['справочник.товары']) });
    assertValid(query, { metadataTables: new Set(['СПРАВОЧНИК.ТОВАРЫ']) });
    assertInvalidSource(query, 'Справочник.Товары', {
      metadataTables: new Set(['Справочник.Другие']),
    });

    const virtual =
      'ВЫБРАТЬ 1 ИЗ РегистрНакопления.ТоварыНаСкладах.Остатки(&Дата) КАК О';
    assertValid(virtual, {
      metadataTables: new Set(['регистрнакопления.товарынаскладах.остатки']),
    });
    assertInvalidSource(virtual, 'РегистрНакопления.ТоварыНаСкладах.Остатки', {
      metadataTables: new Set(['Справочник.Товары']),
    });

    assertValid('ВЫБРАТЬ 1 ИЗ Функция(1) КАК Ф', { metadataTables: new Set() });
    assertValid('ВЫБРАТЬ 1 ИЗ Temp', { metadataTables: new Set(['Temp']) });
    assertInvalidSource('ВЫБРАТЬ 1 ИЗ Справочник.Temp', 'Temp', {
      metadataTables: new Set(['Temp']),
    });

    // Русские и английские префиксы видов таблиц нормализуются к одному канону.
    assertValid('ВЫБРАТЬ 1 ИЗ Catalog.Товары КАК Т', {
      metadataTables: new Set(['Справочник.Товары']),
    });
    assertValid('ВЫБРАТЬ 1 ИЗ ПланВидовРасчета.Начисления КАК Вид', {
      metadataTables: new Set(['ПЛАНВИДОВРАСЧЕТА.НАЧИСЛЕНИЯ']),
    });
    assertValid('ВЫБРАТЬ 1 ИЗ AccumulationRegister.Товары.Остатки КАК О', {
      metadataTables: new Set(['РегистрНакопления.Товары.Остатки']),
    });
    assert.strictEqual(
      normalizeQueryTableName('  регистрнакопления . товары . остатки '),
      'ACCUMULATIONREGISTER.ТОВАРЫ.ОСТАТКИ'
    );
  });

  test('виртуальная таблица регистра расчёта распознаётся по канону и псевдонимам', () => {
    const actualActions = findQueryVirtualTableDef('CalculationRegister', 'ФактическийПериодДействия');
    assert.ok(actualActions);
    const canonical = 'РегистрРасчета.Начисления.ФактическийПериодДействия';
    const options: QueryValidationOptions = {
      metadataTables: new Set([canonical]),
      virtualTables: {
        [canonical]: actualActions.parameters,
      },
    };
    assertValid(
      'ВЫБРАТЬ 1 ИЗ РегистрРасчета.Начисления.ФактическийПериодДействия КАК Ф',
      options
    );
    assertValid(
      'ВЫБРАТЬ 1 ИЗ РегистрРасчета.Начисления.ФактическиеДействия КАК Ф',
      options
    );
    assertValid(
      'ВЫБРАТЬ 1 ИЗ CalculationRegister.Начисления.ActualActionPeriod КАК Ф',
      options
    );
  });

  test('virtualTables: количество параметров по каталогу, обязательные и повторяемые', () => {
    const period: QueryValidationOptions = {
      virtualTables: {
        'регистрнакопления.товарынаскладах.остатки': [
          { name: 'Период', optional: true, repeatable: false, description: '' },
        ],
      },
    };
    assertValid('ВЫБРАТЬ 1 ИЗ РегистрНакопления.ТоварыНаСкладах.Остатки КАК О', period);
    assertValid('ВЫБРАТЬ 1 ИЗ РегистрНакопления.ТоварыНаСкладах.Остатки(&Дата) КАК О', period);
    assertValid(
      'ВЫБРАТЬ 1 ИЗ РегистрНакопления.ТоварыНаСкладах.Остатки(&Дата) КАК О',
      { virtualTables: { 'РегистрСведений.Другой.СрезПоследних': [] } }
    );
    const tooMany = assertInvalidSource(
      'ВЫБРАТЬ 1 ИЗ РегистрНакопления.ТоварыНаСкладах.Остатки(&Дата, &Лишний) КАК О',
      'не более 1 параметров',
      period
    );
    assert.ok(tooMany.some((message) => message.includes('Инструкция 1')));

    const turnover: QueryValidationOptions = {
      virtualTables: {
        'РегистрНакопления.ТоварыНаСкладах.Обороты': [
          { name: 'НачалоПериода', optional: false, repeatable: false, description: '' },
          { name: 'КонецПериода', optional: false, repeatable: false, description: '' },
          { name: 'ВидРасчета', optional: true, repeatable: true, description: '' },
          { name: 'Условие', optional: true, repeatable: false, description: '' },
        ],
      },
    };
    assertValid(
      'ВЫБРАТЬ 1 ИЗ РегистрНакопления.ТоварыНаСкладах.Обороты(&Нач, &Кон) КАК О',
      turnover
    );
    assertValid(
      'ВЫБРАТЬ 1 ИЗ РегистрНакопления.ТоварыНаСкладах.Обороты(&Нач, &Кон, &В, &В2, &Еще) КАК О',
      turnover
    );
    assertInvalidSource(
      'ВЫБРАТЬ 1 ИЗ РегистрНакопления.ТоварыНаСкладах.Обороты(&Нач) КАК О',
      'не менее 2 параметров',
      turnover
    );
    assertInvalidSource(
      'ВЫБРАТЬ 1 ИЗ РегистрНакопления.ТоварыНаСкладах.Обороты КАК О',
      'не менее 2 параметров',
      turnover
    );
    assertInvalidSource(
      'ВЫБРАТЬ 1 ИЗ РегистрНакопления.ТоварыНаСкладах.Обороты(, &Кон) КАК О',
      'обязателен',
      turnover
    );

    const nullableTurnover: QueryValidationOptions = {
      virtualTables: {
        'РегистрНакопления.ТоварыНаСкладах.Обороты': [
          { name: 'НачалоПериода', optional: true, repeatable: false, description: '' },
          { name: 'КонецПериода', optional: true, repeatable: false, description: '' },
          { name: 'Условие', optional: true, repeatable: false, description: '' },
        ],
      },
    };
    assertValid(
      'ВЫБРАТЬ 1 ИЗ РегистрНакопления.ТоварыНаСкладах.Обороты КАК О',
      nullableTurnover
    );
    assertValid(
      'ВЫБРАТЬ 1 ИЗ РегистрНакопления.ТоварыНаСкладах.Обороты(, , Условие.Склад = &Склад) КАК О',
      nullableTurnover
    );
    assertValid('ВЫБРАТЬ 1 ИЗ Функция(, 2) КАК Ф');
    assertValid('ВЫБРАТЬ 1 ИЗ Функция(1, ) КАК Ф');

    assertValid(
      'ВЫБРАТЬ 1 ИЗ РегистрРасчета.Начисления.ДанныеГрафика(Условие.А = 1, Условие.Б = 2) КАК Д',
      {
        virtualTables: {
          'РегистрРасчета.Начисления.ДанныеГрафика': [
            { name: 'Условие', optional: true, repeatable: true, description: '' },
          ],
        },
      }
    );
    assertValid(
      'ВЫБРАТЬ 1 ИЗ РегистрНакопления.ТоварыНаСкладах.Обороты(&Нач, &Кон) КАК О',
      { virtualTables: { 'РегистрНакопления.Другой.Обороты': [] } }
    );

    const accumulationTurnover = findQueryVirtualTableDef('AccumulationRegister', 'Обороты');
    assert.ok(accumulationTurnover);
    assert.deepStrictEqual(
      accumulationTurnover.parameters.map((parameter) => parameter.name),
      ['НачалоПериода', 'КонецПериода', 'Периодичность', 'Условие']
    );
    const accumulationTurnoverOptions: QueryValidationOptions = {
      virtualTables: {
        'РегистрНакопления.ТоварыНаСкладах.Обороты': accumulationTurnover.parameters,
      },
    };
    assertValid(
      'ВЫБРАТЬ 1 ИЗ РегистрНакопления.ТоварыНаСкладах.Обороты(1, 2, 3, 4) КАК О',
      accumulationTurnoverOptions
    );
    assertInvalidSource(
      'ВЫБРАТЬ 1 ИЗ РегистрНакопления.ТоварыНаСкладах.Обороты(1, 2, 3, 4, 5) КАК О',
      'не более 4 параметров',
      accumulationTurnoverOptions
    );
    const balanceAndTurnover = findQueryVirtualTableDef('AccumulationRegister', 'ОстаткиИОбороты');
    assert.ok(balanceAndTurnover);
    const balanceAndTurnoverOptions: QueryValidationOptions = {
      virtualTables: {
        'РегистрНакопления.ТоварыНаСкладах.ОстаткиИОбороты': balanceAndTurnover.parameters,
      },
    };
    assertValid(
      'ВЫБРАТЬ 1 ИЗ РегистрНакопления.ТоварыНаСкладах.ОстаткиИОбороты(1, 2, 3, 4, 5) КАК О',
      balanceAndTurnoverOptions
    );

    const accountingTurnover = findQueryVirtualTableDef('AccountingRegister', 'Обороты');
    assert.ok(accountingTurnover);
    assert.deepStrictEqual(
      accountingTurnover.parameters.map((parameter) => parameter.name),
      [
        'НачалоПериода',
        'КонецПериода',
        'Периодичность',
        'УсловиеСчета',
        'Субконто',
        'Условие',
        'УсловиеКорСчета',
        'КорСубконто',
      ]
    );
    const accountingOptions: QueryValidationOptions = {
      virtualTables: {
        'РегистрБухгалтерии.Хозрасчетный.Обороты': accountingTurnover.parameters,
      },
    };
    assertValid(
      'ВЫБРАТЬ 1 ИЗ РегистрБухгалтерии.Хозрасчетный.Обороты(, , , , , , , ) КАК О',
      accountingOptions
    );
    assertValid(
      'ВЫБРАТЬ 1 ИЗ РегистрБухгалтерии.Хозрасчетный.Обороты(&Нач, &Кон, Авто, , , Условие.А = 1, , ) КАК О',
      accountingOptions
    );
    assertValid(
      'ВЫБРАТЬ 1 ИЗ РегистрБухгалтерии.Хозрасчетный.Обороты(1, 2, 3, 4, 5, 6, 7) КАК О',
      accountingOptions
    );
    assertInvalidSource(
      'ВЫБРАТЬ 1 ИЗ РегистрБухгалтерии.Хозрасчетный.Обороты(1, 2, 3, 4, 5, 6, 7, 8, 9) КАК О',
      'не более 8 параметров',
      accountingOptions
    );

    const accountingBalance = findQueryVirtualTableDef('AccountingRegister', 'Остатки');
    assert.ok(accountingBalance);
    const accountingBalanceOptions: QueryValidationOptions = {
      virtualTables: {
        'РегистрБухгалтерии.Хозрасчетный.Остатки': accountingBalance.parameters,
      },
    };
    assertValid(
      'ВЫБРАТЬ 1 ИЗ РегистрБухгалтерии.Хозрасчетный.Остатки(&Дата, , , Измерение1 = &Значение) КАК О',
      accountingBalanceOptions
    );
    assertValid(
      'ВЫБРАТЬ 1 ИЗ РегистрБухгалтерии.Хозрасчетный.Остатки(&Дата, , , ) КАК О',
      accountingBalanceOptions
    );
    assertValid(
      'ВЫБРАТЬ 1 ИЗ РегистрБухгалтерии.Хозрасчетный.Остатки(1, 2, 3) КАК О',
      accountingBalanceOptions
    );
    assertInvalidSource(
      'ВЫБРАТЬ 1 ИЗ РегистрБухгалтерии.Хозрасчетный.Остатки(1, 2, 3, 4, 5) КАК О',
      'не более 4 параметров',
      accountingBalanceOptions
    );

    const dtkt = findQueryVirtualTableDef('AccountingRegister', 'ОборотыДтКт');
    assert.ok(dtkt);
    const dtktOptions: QueryValidationOptions = {
      virtualTables: {
        'РегистрБухгалтерии.Хозрасчетный.ОборотыДтКт': dtkt.parameters,
      },
    };
    assertValid(
      'ВЫБРАТЬ 1 ИЗ РегистрБухгалтерии.Хозрасчетный.ОборотыДтКт(, , , УсловиеСчетаДт = &СчДт, , , , Условие = &Условие) КАК О',
      dtktOptions
    );
    assertValid(
      'ВЫБРАТЬ 1 ИЗ РегистрБухгалтерии.Хозрасчетный.ОборотыДтКт(1, 2, 3) КАК О',
      dtktOptions
    );
    assertInvalidSource(
      'ВЫБРАТЬ 1 ИЗ РегистрБухгалтерии.Хозрасчетный.ОборотыДтКт(1, 2, 3, 4, 5, 6, 7, 8, 9) КАК О',
      'не более 8 параметров',
      dtktOptions
    );
  });

  test('проверка структуры документа, инструкций и запроса', () => {
    assertInvalid(null, 'структур');
    assertInvalid({ statements: 'нет' }, 'список инструкций');
    assertInvalid({ statements: [] }, 'не содержит инструкций');
    assertInvalid({ statements: [null] }, 'структур');
    assertInvalid({ statements: [{ kind: 'unknown' }] }, 'вид инструкции');
    assertInvalid(
      { statements: [{ kind: 'select', terminated: false, query: null }] },
      'запрос'
    );
    assertInvalid(
      {
        statements: [
          {
            kind: 'select',
            terminated: false,
            query: {
              head: null,
              unions: [],
              orderBy: [],
              autoOrder: false,
            },
          },
        ],
      },
      'ветвь'
    );
    assertInvalid(
      {
        statements: [
          {
            kind: 'select',
            terminated: false,
            query: {
              head: {
                distinct: false,
                select: [{ expression: literal() }],
                from: null,
                groupBy: [],
              },
              unions: null,
              orderBy: [],
              autoOrder: false,
            },
          },
        ],
      },
      'объединений'
    );
    assertInvalid(
      {
        statements: [
          {
            kind: 'select',
            terminated: false,
            query: {
              head: {
                distinct: false,
                select: [{ expression: literal() }],
                from: null,
                groupBy: [],
              },
              unions: [null, { all: false, branch: null }],
              orderBy: [],
              autoOrder: false,
            },
          },
        ],
      },
      'объединени'
    );
  });

  test('пустые списки выбора, полей, группировок, сортировки и итогов', () => {
    assertInvalid(docWithBranch({ select: [] }), 'список выбора');
    assertInvalid(docWithBranch({ select: 'нет' }), 'список выбора');
    assertInvalid(docWithBranch({ select: [null] }), 'структур');
    assertInvalid(
      docWithBranch({
        select: [{ expression: { kind: 'literal', literalKind: 'number', raw: '' } }],
      }),
      'литерал'
    );
    assertInvalid(docWithBranch({ groupBy: null }), 'группировк');
    assertInvalid(docWithBranch({ groupBy: [{ kind: 'name', parts: [] }] }), 'имя');
    assertInvalid(
      {
        statements: [
          {
            kind: 'select',
            terminated: false,
            query: {
              head: {
                distinct: false,
                select: [{ expression: literal() }],
                from: null,
                groupBy: [],
              },
              unions: [],
              orderBy: null,
              autoOrder: false,
            },
          },
        ],
      },
      'сортировк'
    );
    assertInvalid(
      {
        statements: [
          {
            kind: 'select',
            terminated: false,
            query: {
              head: {
                distinct: false,
                select: [{ expression: literal() }],
                from: null,
                groupBy: [],
              },
              unions: [],
              orderBy: [
                null,
                { expression: { kind: 'literal', literalKind: 'number', raw: '1' }, direction: 'up' },
                { expression: { kind: 'literal', literalKind: 'number', raw: '1' }, direction: 42 },
              ],
              autoOrder: false,
            },
          },
        ],
      },
      'сортировк'
    );

    const noTotals = (totals: unknown): QueryDocument =>
      ({
        statements: [
          {
            kind: 'select',
            terminated: false,
            query: {
              head: {
                distinct: false,
                select: [{ expression: literal() }],
                from: null,
                groupBy: [],
              },
              unions: [],
              orderBy: [],
              autoOrder: false,
              totals,
            },
          },
        ],
      }) as unknown as QueryDocument;

    assertInvalid(noTotals(null), 'ИТОГИ');
    assertInvalid(noTotals({ aggregates: 'нет', groupBy: [{ kind: 'overall' }] }), 'агрегат');
    assert.deepStrictEqual(
      validateQueryDocument(noTotals({ aggregates: [], groupBy: [{ kind: 'overall' }] })),
      []
    );
    assertInvalid(noTotals({ aggregates: [{ expression: literal() }], groupBy: 'нет' }), 'группировок');
    assertInvalid(noTotals({ aggregates: [{ expression: literal() }], groupBy: [] }), 'группировок');
    assertInvalid(
      noTotals({
        aggregates: [
          null,
          { expression: literal() },
          { expression: { kind: 'name', parts: ['*'] } },
        ],
        groupBy: [null, { kind: 'bad' }],
      }),
      'агрегат'
    );
    assertInvalid(
      noTotals({
        aggregates: [{ expression: literal(), alias: 'ГДЕ' }],
        groupBy: [{ kind: 'overall' }],
      }),
      'псевдоним'
    );
    assertInvalid(
      noTotals({
        aggregates: [{ expression: { kind: 'literal', literalKind: 'number', raw: 42 } }],
        groupBy: [{ kind: 'overall' }],
      }),
      'литерал'
    );
    assertInvalid(
      noTotals({
        aggregates: [{ expression: literal() }],
        groupBy: [
          { kind: 'overall' },
          { kind: 'field', expression: literal(), hierarchy: 'bad' },
          { kind: 'field', expression: literal(), hierarchy: 42 },
        ],
      }),
      'ИЕРАРХИЯ'
    );
    assert.deepStrictEqual(
      validateQueryDocument(
        noTotals({
          aggregates: [{ expression: literal(), alias: 'Итог' }],
          groupBy: [{ kind: 'field', expression: literal(), hierarchy: 'none' }],
        })
      ),
      []
    );
  });

  test('псевдонимы, имена таблиц, ПОМЕСТИТЬ и УНИЧТОЖИТЬ', () => {
    assertInvalid(
      docWithBranch({
        select: [{ expression: literal(), alias: 'ГДЕ' }],
      }),
      'псевдоним'
    );
    assertInvalid(
      docWithBranch({
        select: [{ expression: literal(), alias: '1Имя' }],
      }),
      'псевдоним'
    );
    assertInvalid(
      docWithBranch({
        select: [{ expression: literal(), alias: 42 }],
      }),
      'псевдоним'
    );
    assertInvalid(
      docWithBranch({
        from: { source: { kind: 'table', table: 'Т', alias: 'NULL' }, joins: [] },
      }),
      'псевдоним'
    );
    assertInvalid(
      docWithBranch({
        from: { source: { kind: 'table', table: 'Т', alias: '1Т' }, joins: [] },
      }),
      'псевдоним'
    );
    assertInvalid(
      docWithBranch({ from: { source: { kind: 'table', table: 'Справочник..Т' }, joins: [] } }),
      'имя таблицы'
    );
    assertInvalid(
      docWithBranch({ from: { source: { kind: 'table', table: '1.Т' }, joins: [] } }),
      'имя таблицы'
    );
    assertInvalid(
      docWithBranch({ from: { source: { kind: 'table', table: 'A.B.C.D' }, joins: [] } }),
      'имя таблицы'
    );
    assertInvalid(docWithBranch({ from: { source: { kind: 'table', table: 42 }, joins: [] } }), 'имя таблицы');
    assertInvalid(docWithBranch({ from: { source: { kind: 'table', table: '' }, joins: [] } }), 'имя таблицы');
    assertInvalid(
      docWithBranch({
        from: {
          source: { kind: 'subquery', query: null, alias: '' },
          joins: [],
        },
      }),
      'псевдоним'
    );
    assertInvalid(
      docWithBranch({
        from: {
          source: { kind: 'subquery', query: { head: null }, alias: 'ГДЕ' },
          joins: [],
        },
      }),
      'псевдоним'
    );
    assertInvalid(
      docWithBranch({
        from: {
          source: { kind: 'subquery', query: { head: null }, alias: 'П' },
          joins: [],
        },
      }),
      'ветвь'
    );
    assertInvalid(
      docWithBranch({ from: { source: { kind: 'bad' }, joins: [] } }),
      'источник'
    );
    assertInvalid(
      docWithBranch({ from: { source: null, joins: [] } }),
      'источник'
    );
    assertInvalid(
      docWithBranch({ from: 'нет' }),
      'ИЗ'
    );
    assertInvalid(
      docWithBranch({ from: { source: { kind: 'table', table: 'Т' }, joins: null } }),
      'соединений'
    );
    assertInvalid(
      docWithBranch({
        from: {
          source: { kind: 'table', table: 'Т', parameters: null },
          joins: [],
        },
      }),
      'параметры таблицы'
    );
    assertInvalid(
      docWithBranch({
        from: {
          source: { kind: 'table', table: 'Т' },
          joins: [
            null,
            { kind: 'bad', source: { kind: 'table', table: 'У' }, condition: literal() },
            { kind: 42, source: { kind: 'table', table: 'У' }, condition: literal() },
          ],
        },
      }),
      'соединен'
    );
    assertInvalid(
      docWithBranch({
        from: {
          source: { kind: 'table', table: 'Т' },
          joins: [
            {
              kind: 'left',
              source: { kind: 'table', table: 'У' },
              condition: { kind: 'name', parts: [] },
            },
          ],
        },
      }),
      'ПО'
    );
    assertInvalid(
      docWithBranch({
        from: {
          source: { kind: 'table', table: 'Т' },
          joins: [
            {
              kind: 'cross',
              source: { kind: 'table', table: 'У' },
              condition: literal(),
            },
          ],
        },
      }),
      'условие ПО'
    );
    assertInvalid(
      docWithBranch({
        top: { count: '' },
      }),
      'ПЕРВЫЕ'
    );
    assertInvalid(
      docWithBranch({
        top: { count: 42 },
      }),
      'ПЕРВЫЕ'
    );
    assertInvalid(
      docWithBranch({
        top: null,
      }),
      'ПЕРВЫЕ'
    );

    for (const into of [42, '1Вт', 'ГДЕ', 'Вт.Имя']) {
      const doc = {
        statements: [
          {
            kind: 'select',
            into,
            terminated: false,
            query: {
              head: {
                distinct: false,
                select: [{ expression: literal() }],
                from: null,
                groupBy: [],
              },
              unions: [],
              orderBy: [],
              autoOrder: false,
            },
          },
        ],
      };
      assertInvalid(doc, 'временной таблицы');
    }
    assertInvalid(
      {
        statements: [{ kind: 'drop', table: 42, terminated: false }],
      },
      'имя таблицы'
    );
    assertInvalid(
      {
        statements: [{ kind: 'drop', table: '1Вт', terminated: false }],
      },
      'имя таблицы'
    );
  });

  test('непустое ПО и размещение ИТОГИ с ПОМЕСТИТЬ', () => {
    assertInvalid(
      docWithBranch({
        from: {
          source: { kind: 'table', table: 'Т' },
          joins: [{ kind: 'inner', source: { kind: 'table', table: 'У' }, condition: null }],
        },
      }),
      'ПО'
    );
    assertInvalid(
      {
        statements: [
          {
            kind: 'select',
            into: 'Вт',
            terminated: false,
            query: null,
          },
        ],
      },
      'запрос'
    );
    const doc = {
      statements: [
        {
          kind: 'select',
          into: 'Вт',
          terminated: false,
          query: {
            head: {
              distinct: false,
              select: [{ expression: literal() }],
              from: null,
              groupBy: [],
            },
            unions: [],
            orderBy: [],
            autoOrder: false,
            totals: { aggregates: [{ expression: literal() }], groupBy: [{ kind: 'overall' }] },
          },
        },
      ],
    };
    assertInvalid(doc, 'ИТОГИ');
  });

  test('выражения: все структурные ошибки модели от webview без исключений', () => {
    const invalidExpressions: readonly [unknown, string][] = [
      [null, 'выражение'],
      [{ kind: 'mystery' }, 'неизвестный вид выражения'],
      [{ kind: 'literal', literalKind: 'date', raw: '1' }, 'литерал'],
      [{ kind: 'literal', literalKind: 42, raw: '1' }, 'литерал'],
      [{ kind: 'literal', literalKind: 'string', raw: 1 }, 'литерал'],
      [{ kind: 'literal', literalKind: 'string', raw: ' ' }, 'литерал'],
      [{ kind: 'parameter', name: '1Имя' }, 'параметр'],
      [{ kind: 'parameter', name: 42 }, 'параметр'],
      [{ kind: 'name', parts: 'Т.А' }, 'имя'],
      [{ kind: 'name', parts: [] }, 'имя'],
      [{ kind: 'name', parts: ['Т', '1А'] }, 'имя'],
      [{ kind: 'name', parts: ['Т', 42] }, 'имя'],
      [{ kind: 'name', parts: ['ГДЕ'] }, 'имя'],
      [{ kind: 'name', parts: ['*', 'Т'] }, 'звёздочк'],
      [{ kind: 'unary', operator: '~', operand: literal() }, 'оператор'],
      [{ kind: 'unary', operator: 'NOT', operand: null }, 'выражение'],
      [{ kind: 'binary', operator: '==', left: literal(), right: literal() }, 'оператор'],
      [{ kind: 'binary', operator: '=', left: null, right: literal() }, 'выражение'],
      [{ kind: 'binary', operator: '=', left: literal(), right: null }, 'выражение'],
      [{ kind: 'between', value: literal(), low: null, high: literal(), negated: false }, 'выражение'],
      [{ kind: 'between', value: literal(), low: literal(), high: null, negated: false }, 'выражение'],
      [{ kind: 'in', value: literal(), target: null, hierarchy: false, negated: false }, 'выражение'],
      [{ kind: 'in', value: literal(), target: {}, hierarchy: false, negated: false }, 'запрос'],
      [{ kind: 'in', value: literal(), target: { items: null }, hierarchy: false, negated: false }, 'список В'],
      [{ kind: 'in', value: literal(), target: { items: [] }, hierarchy: false, negated: false }, 'список В'],
      [{ kind: 'in', value: literal(), target: { items: [null] }, hierarchy: false, negated: false }, 'выражение'],
      [{ kind: 'in', values: null, target: { items: [literal()] }, hierarchy: false, negated: false }, 'список выражений'],
      [{ kind: 'in', values: [], target: { items: [literal()] }, hierarchy: false, negated: false }, 'список выражений'],
      [{ kind: 'in', values: [literal()], target: { items: [literal()] }, hierarchy: false, negated: false }, 'список выражений'],
      [{ kind: 'in', values: [literal(), null], target: { items: [literal()] }, hierarchy: false, negated: false }, 'выражение'],
      [{ kind: 'in', values: [literal(), literal()], target: null, hierarchy: false, negated: false }, 'выражение'],
      [{ kind: 'like', value: literal(), pattern: null, negated: false }, 'выражение'],
      [{ kind: 'isNull', value: null, negated: false }, 'выражение'],
      [{ kind: 'cast', value: literal(), type: null }, 'тип'],
      [{ kind: 'cast', value: literal(), type: { parts: [] } }, 'тип'],
      [{ kind: 'cast', value: literal(), type: { parts: ['1Т'] } }, 'тип'],
      [{ kind: 'cast', value: literal(), type: { parts: [42] } }, 'тип'],
      [{ kind: 'cast', value: literal(), type: { parts: ['СТРОКА'], parameters: '10' } }, 'тип'],
      [{ kind: 'cast', value: literal(), type: { parts: ['СТРОКА'], parameters: [] } }, 'тип'],
      [{ kind: 'cast', value: literal(), type: { parts: 'СТРОКА' } }, 'тип'],
      [{ kind: 'cast', value: literal(), type: { parts: ['СТРОКА'], parameters: ['10', ''] } }, 'тип'],
      [{ kind: 'cast', value: literal(), type: { parts: ['СТРОКА'], parameters: [42] } }, 'тип'],
      [{ kind: 'case', branches: null }, 'ВЫБОР'],
      [{ kind: 'case', branches: [] }, 'ВЫБОР'],
      [{ kind: 'case', branches: [null] }, 'ВЫБОР'],
      [{ kind: 'case', branches: [{ when: null, then: literal() }] }, 'выражение'],
      [{ kind: 'case', branches: [{ when: literal(), then: literal() }], otherwise: null }, 'выражение'],
      [{ kind: 'case', operand: null, branches: [{ when: literal(), then: literal() }] }, 'выражение'],
      [{ kind: 'call', name: '', distinct: false, star: false, arguments: [] }, 'имя функции'],
      [{ kind: 'call', name: 42, distinct: false, star: false, arguments: [] }, 'имя функции'],
      [{ kind: 'call', name: '1Ф', distinct: false, star: false, arguments: [] }, 'имя функции'],
      [{ kind: 'call', name: 'Функция', distinct: false, star: false, arguments: null }, 'аргументы'],
      [{ kind: 'call', name: 'Функция', distinct: false, star: false, arguments: [null] }, 'выражение'],
      [{ kind: 'call', name: 'СУММА', distinct: false, star: true, arguments: [] }, 'звёздочк'],
      [{ kind: 'call', name: 'КОЛИЧЕСТВО', distinct: true, star: true, arguments: [] }, 'РАЗЛИЧНЫЕ'],
      [{ kind: 'call', name: 'КОЛИЧЕСТВО', distinct: false, star: true, arguments: [literal()] }, 'звёздочк'],
      [{ kind: 'call', name: 'КОЛИЧЕСТВО', distinct: false, star: true, arguments: null }, 'аргументы'],
      [{ kind: 'call', name: 'Функция', distinct: true, star: false, arguments: [] }, 'РАЗЛИЧНЫЕ'],
      [{ kind: 'call', name: 'СУММА', distinct: false, star: false, arguments: [] }, 'один аргумент'],
      [{ kind: 'call', name: 'СУММА', distinct: false, star: false, arguments: null }, 'аргументы'],
      [{ kind: 'call', name: 'СУММА', distinct: false, star: false, arguments: [literal(), literal()] }, 'один аргумент'],
      [{ kind: 'subquery', query: null }, 'запрос'],
      [{ kind: 'paren', expression: null }, 'выражение'],
      [{ kind: 'like', value: literal(), pattern: literal(), escape: null, negated: false }, 'выражение'],
      [{ kind: 'refs', value: null, type: { parts: ['Справочник', 'Т'] }, negated: false }, 'выражение'],
      [{ kind: 'refs', value: literal(), type: null, negated: false }, 'тип'],
      [{ kind: 'refs', value: literal(), type: { parts: ['1Т'] }, negated: false }, 'тип'],
      [{ kind: 'fieldAccess', value: null, field: 'Номер' }, 'выражение'],
      [{ kind: 'fieldAccess', value: literal(), field: null }, 'имя поля'],
      [{ kind: 'fieldAccess', value: literal(), field: '1Поле' }, 'имя поля'],
    ];
    for (const [expression, part] of invalidExpressions) {
      const errors = assertInvalid(docWithExpression(expression));
      if (part.length > 0) {
        assert.ok(
          errors.some((message) => message.includes(part)),
          `Выражение ${JSON.stringify(expression)}: нет «${part}» в ${errors.join('; ')}`
        );
      }
    }

    const validExpressions: readonly unknown[] = [
      { kind: 'in', value: literal(), target: { items: [literal()] }, hierarchy: false, negated: false },
      { kind: 'in', values: [literal(), literal()], target: { items: [literal()] }, hierarchy: false, negated: false },
      { kind: 'cast', value: literal(), type: { parts: ['СТРОКА'] } },
      { kind: 'cast', value: literal(), type: { parts: ['ЧИСЛО'], parameters: ['15', '2'] } },
      { kind: 'case', branches: [{ when: literal(), then: literal() }] },
      { kind: 'case', operand: literal(), branches: [{ when: literal(), then: literal() }], otherwise: literal() },
      { kind: 'call', name: 'КОЛИЧЕСТВО', distinct: false, star: true, arguments: [] },
      { kind: 'call', name: 'Функция', distinct: false, star: false, arguments: [] },
      { kind: 'name', parts: ['Т', 'Где'] },
      { kind: 'name', parts: ['*'] },
      { kind: 'like', value: literal(), pattern: literal(), escape: { kind: 'literal', literalKind: 'string', raw: '"!"' }, negated: false },
      { kind: 'refs', value: literal(), type: { parts: ['Справочник', 'Т'] }, negated: false },
      { kind: 'refs', value: literal(), type: { parts: ['Справочник', 'Т'] }, negated: true },
      { kind: 'fieldAccess', value: { kind: 'cast', value: literal(), type: { parts: ['Строка'] } }, field: 'Номер' },
      { kind: 'fieldAccess', value: { kind: 'cast', value: literal(), type: { parts: ['Строка'] } }, field: 'В' },
    ];
    for (const expression of validExpressions) {
      assert.deepStrictEqual(validateQueryDocument(docWithExpression(expression)), [], JSON.stringify(expression));
    }

    // Звёздочка как имя в ГДЕ и в аргументе агрегата ИТОГИ недопустима.
    const starInWhere = {
      statements: [
        {
          kind: 'select',
          terminated: false,
          query: {
            head: {
              distinct: false,
              select: [{ expression: literal() }],
              from: null,
              where: { kind: 'name', parts: ['*'] },
              groupBy: [],
            },
            unions: [],
            orderBy: [],
            autoOrder: false,
          },
        },
      ],
    };
    assertInvalid(starInWhere, 'звёздочк');
    assertInvalid(
      {
        statements: [
          {
            kind: 'select',
            terminated: false,
            query: {
              head: {
                distinct: false,
                select: [{ expression: literal() }],
                from: null,
                groupBy: [],
              },
              unions: [],
              orderBy: [],
              autoOrder: false,
              totals: {
                aggregates: [
                  { expression: { kind: 'name', parts: ['*'] } },
                ],
                groupBy: [{ kind: 'overall' }],
              },
            },
          },
        ],
      },
      'звёздочк'
    );
  });

  test('комментарии с некорректной структурой отклоняются без исключения', () => {
    const cases: readonly unknown[] = [
      'строка',
      [null],
      [{ kind: 'line', raw: '' }],
      [{ kind: 'line', raw: 1 }],
      [{ kind: 'line', raw: 'ВЫБРАТЬ 2;' }],
      [{ kind: 'line', raw: '//a\nВЫБРАТЬ 2;' }],
      [{ kind: 'line', raw: '//a\rВЫБРАТЬ 2;' }],
      [{ kind: 'other', raw: '//x' }],
      [{ kind: 'block', raw: '/*c*/' }],
    ];
    for (const trailingComments of cases) {
      assertInvalid({ statements: [{ kind: 'drop', table: 'Вт', terminated: false }], trailingComments }, 'комментари');
    }
    assertInvalid(
      docWithBranch({
        select: [
          {
            expression: { kind: 'literal', literalKind: 'number', raw: '1', comments: 'нет' },
          },
        ],
      }),
      'комментари'
    );
    assertInvalid(
      docWithBranch({
        select: [
          {
            expression: literal(),
            comments: [{ kind: 'block', raw: '/*c*/' }],
          },
        ],
      }),
      'комментари'
    );
    assert.deepStrictEqual(
      validateQueryDocument({
        ...docWithBranch({}),
        trailingComments: [
          { kind: 'line', raw: '//' },
          { kind: 'line', raw: '// обычный комментарий' },
        ],
      }),
      []
    );
  });

  test('литералы: raw проверяется лексером и не допускает подмены инструкциями', () => {
    const validLiterals: readonly [string, QueryExpression, string][] = [
      ['number', { kind: 'literal', literalKind: 'number', raw: '1.50' }, '1.50'],
      ['string double', { kind: 'literal', literalKind: 'string', raw: '"a""b"' }, '"a""b"'],
      ['string single', { kind: 'literal', literalKind: 'string', raw: "'дата'" }, "'дата'"],
      ['boolean ru', { kind: 'literal', literalKind: 'boolean', raw: 'ИСТИНА' }, 'ИСТИНА'],
      ['boolean en', { kind: 'literal', literalKind: 'boolean', raw: 'FALSE' }, 'FALSE'],
      ['null ru', { kind: 'literal', literalKind: 'null', raw: 'NULL' }, 'NULL'],
      ['null lower', { kind: 'literal', literalKind: 'null', raw: 'null' }, 'null'],
      ['date string', { kind: 'literal', literalKind: 'string', raw: '"20240101"' }, '"20240101"'],
    ];
    for (const [, expression, raw] of validLiterals) {
      const doc = docWithExpression(expression);
      assert.deepStrictEqual(validateQueryDocument(doc), []);
      assert.ok(generateQueryDocument(doc).includes(raw), raw);
    }

    const invalidLiterals: readonly unknown[] = [
      { kind: 'literal', literalKind: 'number', raw: '1; ВЫБРАТЬ 2' },
      { kind: 'literal', literalKind: 'number', raw: '1 2' },
      { kind: 'literal', literalKind: 'number', raw: '1 + 1' },
      { kind: 'literal', literalKind: 'number', raw: 'ИСТИНА' },
      { kind: 'literal', literalKind: 'number', raw: ' 1' },
      { kind: 'literal', literalKind: 'string', raw: 'a' },
      { kind: 'literal', literalKind: 'string', raw: '"a" + "b"' },
      { kind: 'literal', literalKind: 'string', raw: '"незакрыта' },
      { kind: 'literal', literalKind: 'boolean', raw: 'ИСТИНА И ЛОЖЬ' },
      { kind: 'literal', literalKind: 'boolean', raw: '1' },
      { kind: 'literal', literalKind: 'boolean', raw: 'NULL' },
      { kind: 'literal', literalKind: 'null', raw: 'NULL; УНИЧТОЖИТЬ Вт' },
      { kind: 'literal', literalKind: 'null', raw: 'ИСТИНА' },
      { kind: 'literal', literalKind: 'null', raw: '1' },
      { kind: 'literal', literalKind: 'number', raw: '//c\n1' },
      { kind: 'literal', literalKind: 'number', raw: '1 //c' },
    ];
    for (const expression of invalidLiterals) {
      assertInvalid(docWithExpression(expression), 'литерал');
    }
  });

  test('признак РАЗРЕШЕННЫЕ в ветви проверяется по типу', () => {
    assert.deepStrictEqual(validateQueryDocument(docWithBranch({ allowed: true })), []);
    assert.deepStrictEqual(validateQueryDocument(docWithBranch({ allowed: false })), []);
    assertInvalid(docWithBranch({ allowed: 'да' }), 'РАЗРЕШЕННЫЕ');
    assertInvalid(docWithBranch({ allowed: 1 }), 'РАЗРЕШЕННЫЕ');
  });

  test('лимит глубины считает синтаксическое вложение, а не плоские цепочки', () => {
    const simple = parseOk('ВЫБРАТЬ 1');
    assert.deepStrictEqual(validateQueryDocument(simple, { maxDepth: 0 }), []);
    assert.deepStrictEqual(
      validateQueryDocument(parseOk('ВЫБРАТЬ 1 + 2 + 3 * 4 - 5'), { maxDepth: 0 }),
      []
    );
    assertInvalid(parseOk('ВЫБРАТЬ (1)'), 'лимит вложенности', { maxDepth: 0 });

    for (const source of [
      'ВЫБРАТЬ ВЫБОР КОГДА ИСТИНА ТОГДА 1 КОНЕЦ',
      'ВЫБРАТЬ ВЫБОР 1 КОГДА 1 ТОГДА 2 ИНАЧЕ 3 КОНЕЦ',
    ]) {
      const caseDocument = parseOk(source);
      assert.deepStrictEqual(validateQueryDocument(caseDocument), [], source);
      assertInvalid(caseDocument, 'лимит вложенности', { maxDepth: 0 });
      assert.deepStrictEqual(validateQueryDocument(caseDocument, { maxDepth: 1 }), [], source);
    }

    const nested = parseOk(
      'ВЫБРАТЬ 1 ИЗ (ВЫБРАТЬ 1 ИЗ (ВЫБРАТЬ 1) КАК П2) КАК П1'
    );
    assert.deepStrictEqual(validateQueryDocument(nested, { maxDepth: 2 }), []);
    assertInvalid(nested, 'лимит вложенности', { maxDepth: 1 });

    // Длинная плоская цепочка не должна упираться в лимит вложенности.
    const terms = Array.from({ length: 600 }, (_, index) => String(index + 1)).join(' + ');
    const chain = parseOk(`ВЫБРАТЬ ${terms}`);
    assert.deepStrictEqual(validateQueryDocument(chain, { maxDepth: 5 }), []);

    // Глубина подзапросов и вложенность выражений считаются отдельно:
    // допустимое 64-уровневое дерево подзапросов с ВЫБОР в глубине проходит.
    let nestedSource = 'ВЫБРАТЬ ВЫБОР КОГДА ИСТИНА ТОГДА 1 КОНЕЦ';
    for (let level = 0; level < 64; level++) {
      nestedSource = `ВЫБРАТЬ 1 ИЗ (${nestedSource}) КАК П${String(level)}`;
    }
    const deepWithCase = parseOk(nestedSource);
    assert.deepStrictEqual(validateQueryDocument(deepWithCase), []);
    assertInvalid(deepWithCase, 'лимит вложенности', { maxDepth: 63 });
  });

  test('источник-параметр &Таблица проходит валидацию без проверки метаданных', () => {
    const options: QueryValidationOptions = {
      metadataTables: new Set(['Справочник.Товары']),
      metadataFields: { 'Справочник.Товары': [{ name: 'Код' }] },
    };
    assertValid('ВЫБРАТЬ Т.Код ПОМЕСТИТЬ Вт ИЗ &Таблица КАК Т', options);
    assertValid('ВЫБРАТЬ * ИЗ &Таблица КАК Т ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 1, 2', options);

    assertInvalid(
      docWithBranch({
        from: {
          source: { kind: 'table', table: '&1Таблица' },
          joins: [],
        },
      }),
      'некорректное имя таблицы'
    );
    assertInvalid(
      {
        statements: [{ kind: 'drop', table: '&Таблица', terminated: false }],
      },
      'некорректное имя таблицы'
    );
  });

  test('контрольный roundtrip сообщает причину, если генерация дала неразбираемый текст', () => {
    // Выражение проходит структурную валидацию, но зарезервированное слово
    // в имени таблицы не разбирается парсером источника — срабатывает roundtrip.
    const doc = docWithBranch({
      from: {
        source: { kind: 'table', table: 'ВЫБРАТЬ.Т' },
        joins: [],
      },
    });
    const errors = validateQueryDocument(doc);
    assert.ok(errors.some((message) => message.includes('разбор')), errors.join('\n'));
  });

  test('ИНДЕКСИРОВАТЬ ПО: только с ПОМЕСТИТЬ, непустой список полей и корректные выражения', () => {
    assertValid('ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт ИНДЕКСИРОВАТЬ ПО Поле');
    assertValid('ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт ИЗ Т ИНДЕКСИРОВАТЬ ПО Поле1, Т.Поле2');

    const base = parseOk('ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт ИНДЕКСИРОВАТЬ ПО Поле');
    const statement = base.statements[0];
    assert.strictEqual(statement.kind, 'select');
    const withStatement = (patch: Record<string, unknown>): QueryDocument => ({
      statements: [{ ...statement, ...patch }],
    });
    const noInto = withStatement({ into: undefined });
    assertInvalid(noInto, 'только в инструкции с ПОМЕСТИТЬ');
    assertInvalid(withStatement({ indexBy: 'Поле' }), 'список полей ИНДЕКСИРОВАТЬ ПО');
    assertInvalid(withStatement({ indexBy: [] }), 'список полей ИНДЕКСИРОВАТЬ ПО');
    assertInvalid(withStatement({ indexBy: [{ kind: 'literal', literalKind: 'number', raw: '' }] }), 'литерал');
    assertInvalid(
      withStatement({
        indexBy: [{ kind: 'name', parts: ['Поле'], comments: [{ kind: 'line', raw: 'без слэшей' }] }],
      }),
      'комментарии'
    );
  });

  test('ОстаткиИОбороты: бухгалтерский список из 7 параметров, накопительный по-прежнему из 5', () => {
    const accounting = findQueryVirtualTableDef('AccountingRegister', 'ОстаткиИОбороты');
    assert.ok(accounting);
    assert.deepStrictEqual(
      accounting.parameters.map((parameter) => parameter.name),
      [
        'НачалоПериода',
        'КонецПериода',
        'Периодичность',
        'МетодДополнения',
        'УсловиеСчета',
        'Субконто',
        'Условие',
      ]
    );
    const accountingOptions: QueryValidationOptions = {
      virtualTables: {
        'РегистрБухгалтерии.Хозрасчетный.ОстаткиИОбороты': accounting.parameters,
      },
    };
    assertValid(
      'ВЫБРАТЬ 1 ИЗ РегистрБухгалтерии.Хозрасчетный.ОстаткиИОбороты(1, 2, 3, 4, 5, 6) КАК О',
      accountingOptions
    );
    assertValid(
      'ВЫБРАТЬ 1 ИЗ РегистрБухгалтерии.Хозрасчетный.ОстаткиИОбороты(1, 2, 3, 4, 5, 6, 7) КАК О',
      accountingOptions
    );
    assertInvalidSource(
      'ВЫБРАТЬ 1 ИЗ РегистрБухгалтерии.Хозрасчетный.ОстаткиИОбороты(1, 2, 3, 4, 5, 6, 7, 8) КАК О',
      'не более 7 параметров',
      accountingOptions
    );

    const accumulation = findQueryVirtualTableDef('AccumulationRegister', 'ОстаткиИОбороты');
    assert.ok(accumulation);
    assert.strictEqual(accumulation.parameters.length, 5);
    const accumulationOptions: QueryValidationOptions = {
      virtualTables: {
        'РегистрНакопления.ТоварыНаСкладах.ОстаткиИОбороты': accumulation.parameters,
      },
    };
    assertValid(
      'ВЫБРАТЬ 1 ИЗ РегистрНакопления.ТоварыНаСкладах.ОстаткиИОбороты(1, 2, 3, 4, 5) КАК О',
      accumulationOptions
    );
    assertInvalidSource(
      'ВЫБРАТЬ 1 ИЗ РегистрНакопления.ТоварыНаСкладах.ОстаткиИОбороты(1, 2, 3, 4, 5, 6) КАК О',
      'не более 5 параметров',
      accumulationOptions
    );
  });

  test('ОБЪЕДИНИТЬ: число колонок ветвей и ширина * по доступной схеме', () => {
    const fields = {
      'Справочник.Т': [{ name: 'А' }, { name: 'Б' }],
      'Справочник.У': [{ name: 'В' }],
    };
    assertInvalidSource('ВЫБРАТЬ 1 ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 1, 2', 'число колонок');
    assertValid('ВЫБРАТЬ 1, 2 ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 3, 4');
    assertValid('ВЫБРАТЬ 1, 2 ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 3, 4 ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 5, 6');

    // Без схемы ширина * неизвестна — несовпадение не доказывается.
    assertValid('ВЫБРАТЬ 1 ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ * ИЗ Справочник.Т КАК Т');
    assertValid('ВЫБРАТЬ * ИЗ Справочник.Т КАК Т ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 1');
    assertValid('ВЫБРАТЬ * ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 1, 2');

    assertValid('ВЫБРАТЬ * ИЗ Справочник.Т КАК Т ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 1, 2', {
      metadataFields: fields,
    });
    assertInvalidSource(
      'ВЫБРАТЬ * ИЗ Справочник.Т КАК Т ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 1',
      'число колонок',
      { metadataFields: fields }
    );
    assertValid('ВЫБРАТЬ Т.* ИЗ Справочник.Т КАК Т ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 1, 2', {
      metadataFields: fields,
    });
    assertInvalidSource(
      'ВЫБРАТЬ Справочник.Т.* ИЗ Справочник.Т КАК Т ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 1',
      'число колонок',
      { metadataFields: fields }
    );
    assertInvalidSource(
      'ВЫБРАТЬ * ИЗ Справочник.Т КАК Т, Справочник.У КАК У ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 1',
      'число колонок',
      { metadataFields: fields }
    );
    assertValid(
      'ВЫБРАТЬ * ИЗ Справочник.Неизвестная КАК Т ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 1',
      { metadataFields: fields }
    );
    assertValid(
      'ВЫБРАТЬ Нет.* ИЗ Справочник.Т КАК Т ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 1',
      { metadataFields: fields }
    );

    // Временные таблицы и подзапросы дают ширину без схемы метаданных.
    assertInvalidSource(
      'ВЫБРАТЬ 1 КАК А, 2 КАК Б ПОМЕСТИТЬ Вт; ВЫБРАТЬ * ИЗ Вт КАК Т ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 1',
      'число колонок'
    );
    assertInvalidSource(
      'ВЫБРАТЬ * ИЗ (ВЫБРАТЬ 1, 2) КАК П ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 1',
      'число колонок'
    );
    assertInvalidSource(
      'ВЫБРАТЬ Т.Товары.(А, Б) ИЗ Документ.Заказ КАК Т ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 1, 2',
      'число колонок'
    );
    assertValid(
      'ВЫБРАТЬ * ПОМЕСТИТЬ ВтНеизв ИЗ Справочник.Неизвестная КАК Т; ВЫБРАТЬ * ИЗ ВтНеизв КАК Т ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 1',
      { metadataFields: fields }
    );
    assertValid(
      'ВЫБРАТЬ * ПОМЕСТИТЬ Вт2 ИЗ Справочник.Т КАК Т; ВЫБРАТЬ * ИЗ Вт2 КАК Т ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 1, 2',
      { metadataFields: fields }
    );
    // Повторное создание ВТ после УНИЧТОЖИТЬ обновляет её ширину.
    assertInvalidSource(
      'ВЫБРАТЬ * ПОМЕСТИТЬ Вт3 ИЗ Справочник.Т КАК Т; УНИЧТОЖИТЬ Вт3; ВЫБРАТЬ 1, 2, 3 ПОМЕСТИТЬ Вт3; ВЫБРАТЬ * ИЗ Вт3 КАК Т ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 1',
      'число колонок',
      { metadataFields: fields }
    );
  });

  test('ОБЪЕДИНИТЬ: некорректные структуры ветвей не дают ложного несовпадения колонок', () => {
    const withHead = (head: Record<string, unknown>): QueryDocument => ({
      statements: [
        {
          kind: 'select',
          terminated: false,
          query: {
            head: {
              distinct: false,
              select: [{ expression: { kind: 'name', parts: ['*'] } }],
              from: null,
              groupBy: [],
              ...head,
            },
            unions: [],
            orderBy: [],
            autoOrder: false,
          },
        },
      ],
    });
    assertInvalid(withHead({ from: { source: null, joins: [] } }), 'источник');
    assertInvalid(
      withHead({
        select: [{ expression: { kind: 'name', parts: [42, '*'] } }],
        from: null,
      }),
      'имя'
    );
    assertInvalid(
      withHead({ from: { source: { kind: 'table', table: 'Т' }, joins: [null] } }),
      'соединения'
    );
    assertInvalid(withHead({ from: 'нет' }), 'раздел ИЗ');
    assertInvalid(
      withHead({ from: { source: { kind: 'table', table: 'Т' }, joins: null } }),
      'список соединений'
    );
    assertInvalid(
      withHead({
        select: [{ expression: { kind: 'name', parts: ['Т', '*'] } }],
        from: { source: null, joins: [] },
      }),
      'источник'
    );
    assertInvalid(
      withHead({
        select: [{ expression: { kind: 'name', parts: ['Т', '*'] } }],
        from: {
          source: { kind: 'table', table: 42, alias: 42 },
          joins: [],
        },
      }),
      'имя таблицы'
    );
    assertInvalid(
      withHead({
        select: [{ expression: { kind: 'name', parts: ['*'] } }],
        from: { source: { kind: 'subquery', query: null, alias: 'П' }, joins: [] },
      }),
      'запрос'
    );
    assertInvalid(
      withHead({
        select: [{ expression: { kind: 'name', parts: ['*'] } }],
        from: { source: { kind: 'неизвестно' }, joins: [] },
      }),
      'неизвестный вид источника'
    );
  });

  test('повторные псевдонимы источников одной ветви отклоняются, у подзапроса своя область', () => {
    assertInvalidSource(
      'ВЫБРАТЬ Т.Код ИЗ Справочник.А КАК Т, Справочник.Б КАК Т',
      'уже используется'
    );
    assertInvalidSource(
      'ВЫБРАТЬ 1 ИЗ Справочник.А КАК Т ЛЕВОЕ СОЕДИНЕНИЕ Справочник.Б КАК т ПО 1 = 1',
      'уже используется'
    );
    assertValid(
      'ВЫБРАТЬ 1 ИЗ Справочник.А КАК Т ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 1 ИЗ Справочник.Б КАК Т'
    );
    assertValid(
      'ВЫБРАТЬ 1 ИЗ (ВЫБРАТЬ 1 ИЗ Справочник.Б КАК Т) КАК Т'
    );
    assertInvalidSource(
      'ВЫБРАТЬ 1 ИЗ (ВЫБРАТЬ 1 ИЗ Справочник.Б КАК Т, Справочник.В КАК Т) КАК П',
      'уже используется'
    );
    assertValid('ВЫБРАТЬ 1 ИЗ Справочник.А, Справочник.Б');
    assertValid('ВЫБРАТЬ 1 ИЗ Справочник.А КАК Т, Справочник.Б');
  });

  test('выборка вложенной таблицы в списке выбора: структура nestedFields', () => {
    assertValid('ВЫБРАТЬ Т.Товары.(Номенклатура, Количество КАК Кол, *) ИЗ Документ.Заказ КАК Т');
    assertValid('ВЫБРАТЬ Т.Товары.* ИЗ Документ.Заказ КАК Т');
    assertValid('ВЫБРАТЬ Т.Товары.(Номенклатура) КАК Строки ИЗ Документ.Заказ КАК Т');

    const make = (nestedFields: unknown): QueryDocument => ({
      statements: [
        {
          kind: 'select',
          terminated: false,
          query: {
            head: {
              distinct: false,
              select: [
                {
                  expression: { kind: 'name', parts: ['Т', 'Товары'] },
                  nestedFields,
                } as unknown as QuerySelectBranch['select'][number],
              ],
              from: { source: { kind: 'table', table: 'Документ.Заказ', alias: 'Т' }, joins: [] },
              groupBy: [],
            },
            unions: [],
            orderBy: [],
            autoOrder: false,
          },
        },
      ],
    });
    assertInvalid(make('нет'), 'список полей вложенной таблицы');
    assertInvalid(make([]), 'список полей вложенной таблицы');
    assertInvalid(make([null]), 'некорректная структура');
    assertInvalid(make([{ name: 'Поле 1' }]), 'некорректное имя поля');
    assertInvalid(make([{ name: 'ГДЕ' }]), 'недопустимое имя поля');
    assertInvalid(make([{ name: 'Поле', alias: 'Плохой псевдоним' }]), 'псевдоним');
    assertInvalid(
      make([{ name: 'Поле', comments: [{ kind: 'line', raw: 'без слэшей' }] }]),
      'комментарии'
    );
  });

  test('ДЛЯ ИЗМЕНЕНИЯ и ПЕРИОДАМИ: структура, имена, комментарии и выражения', () => {
    assertValid('ВЫБРАТЬ 1 ИЗ Т ДЛЯ ИЗМЕНЕНИЯ');
    assertValid('SELECT 1 FROM T FOR UPDATE T, U');
    assertValid('ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ(Неделя,,)');
    assertValid('ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) ПО Т.А ИЕРАРХИЯ ПЕРИОДАМИ(Неделя, &Н, &К)');

    const base = parseOk(
      'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ(Неделя) ДЛЯ ИЗМЕНЕНИЯ Т'
    );
    const statement = base.statements[0];
    if (statement.kind !== 'select') {
      assert.fail('ожидалась инструкция ВЫБРАТЬ');
    }
    const withQuery = (patch: Record<string, unknown>): QueryDocument => ({
      statements: [{ ...statement, query: { ...statement.query, ...patch } }],
    });
    const withPeriods = (periods: unknown): QueryDocument =>
      withQuery({
        totals: {
          aggregates: [],
          groupBy: [
            {
              kind: 'field',
              expression: { kind: 'literal', literalKind: 'number', raw: '1' },
              hierarchy: 'none',
              periods,
            },
          ],
        },
      });

    assertInvalid(withQuery({ forUpdate: 'нет' }), 'ДЛЯ ИЗМЕНЕНИЯ');
    assertInvalid(withQuery({ forUpdate: { tables: 'нет' } }), 'список таблиц ДЛЯ ИЗМЕНЕНИЯ');
    assertInvalid(withQuery({ forUpdate: { tables: [null] } }), 'некорректная структура');
    assertInvalid(
      withQuery({ forUpdate: { tables: [{ name: 'Плохое Имя' }] } }),
      'некорректное имя таблицы'
    );
    assertInvalid(
      withQuery({
        forUpdate: {
          tables: [{ name: 'Т', comments: [{ kind: 'line', raw: 'без слэшей' }] }],
        },
      }),
      'комментарии'
    );

    assertInvalid(withPeriods(null), 'ПЕРИОДАМИ');
    assertInvalid(withPeriods({}), 'периодичность');
    assertInvalid(
      withPeriods({
        periodicity: { kind: 'name', parts: ['Неделя'] },
        start: { kind: 'unknown' },
      }),
      'неизвестный вид выражения'
    );
    assertInvalid(
      withPeriods({
        periodicity: { kind: 'name', parts: ['Неделя'] },
        end: { kind: 'literal', literalKind: 'number', raw: '' },
      }),
      'литерал'
    );
    assertInvalid(
      withPeriods({
        periodicity: { kind: 'name', parts: ['Неделя'] },
        comments: [{ kind: 'line', raw: 'без слэшей' }],
      }),
      'комментарии'
    );
  });

  test('ширина подзапроса считается один раз на инструкцию: повторные * не дают экспоненциального обхода', () => {
    let query = 'ВЫБРАТЬ 1';
    for (let depth = 0; depth < 30; depth++) {
      query = `ВЫБРАТЬ *, * ИЗ (${query}) КАК П${String(depth)}`;
    }
    assertValid(query);
  });
});
