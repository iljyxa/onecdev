import * as assert from 'assert';
import { tokenizeQuery } from '../../domain/query/QueryTokenizer';
import { parseQuery } from '../../domain/query/QueryParser';
import { generateQuery } from '../../domain/query/QueryGenerator';
import {
  createEmptyQueryModel,
  validateQueryModel,
  type QueryModel,
} from '../../domain/query/QueryModel';

function parseOk(source: string): QueryModel {
  const result = parseQuery(source);
  if (!result.ok) {
    assert.fail(`Ожидался разбор запроса: ${source} (${result.reason})`);
  }
  return result.model;
}

function parseFail(source: string) {
  const result = parseQuery(source);
  if (result.ok) {
    assert.fail(`Ожидалось отклонение: ${source}`);
  }
  return result;
}

suite('Конструктор запросов 1С: модель, разбор и сборка (#256)', () => {
  test('лексика: комментарии, строки, параметры, числа, операторы и кириллица', () => {
    const tokens = tokenizeQuery(
      'А = &Параметр; & "Строка ""с"" кавычками" \'дата\' 1 2.5 1. <= >= <> != + - * / % \\ // строка\r\n/* блок */ /* открытый'
    );
    const kinds = tokens.map((item) => item.kind);
    assert.ok(kinds.includes('comment'));
    assert.strictEqual(tokens.filter((item) => item.kind === 'comment').length, 3);
    assert.ok(tokens.some((item) => item.kind === 'string' && item.raw.includes('""')));
    assert.ok(tokens.some((item) => item.kind === 'string' && item.raw === "'дата'"));
    assert.ok(tokens.some((item) => item.kind === 'parameter' && item.upper === '&ПАРАМЕТР'));
    assert.ok(tokens.some((item) => item.kind === 'number' && item.raw === '2.5'));
    assert.ok(tokens.some((item) => item.kind === 'symbol' && item.raw === '<='));
    assert.ok(tokens.some((item) => item.kind === 'symbol' && item.raw === '&'));
    const lineComment = tokenizeQuery('А // без перевода строки');
    assert.strictEqual(lineComment.length, 2);
    const doubleQuote = tokenizeQuery('А "" Б');
    assert.strictEqual(doubleQuote.filter((item) => item.kind === 'string').length, 1);
    const unclosed = tokenizeQuery('"незакрыта');
    assert.strictEqual(unclosed[0].closed, false);
    const danglingDot = tokenizeQuery('1.');
    assert.deepStrictEqual(danglingDot.map((item) => item.raw), ['1', '.']);
  });

  test('полный запрос: поля, агрегаты, псевдонимы, соединения, условия, группировка, сортировка и roundtrip', () => {
    const source = [
      'ВЫБРАТЬ РАЗЛИЧНЫЕ',
      '\tТ.Ссылка КАК Ссылка,',
      '\tСУММА(Т.Количество) КАК Количество,',
      '\tКОЛИЧЕСТВО(*)',
      'ИЗ',
      '\tСправочник.Номенклатура КАК Т',
      '\tЛЕВОЕ ВНЕШНЕЕ СОЕДИНЕНИЕ Справочник.ВидыНоменклатуры КАК В',
      '\t\tПО Т.Вид = В.Ссылка',
      '\tВНУТРЕННЕЕ СОЕДИНЕНИЕ Документ.Заказ КАК З',
      '\t\tПО (З.Номенклатура = Т.Ссылка)',
      '\tПРАВОЕ СОЕДИНЕНИЕ РегистрНакопления.ТоварыНаСкладах П',
      '\t\tПО П.Номенклатура = Т.Ссылка',
      '\tПОЛНОЕ СОЕДИНЕНИЕ РегистрСведений.КурсыВалют КВ',
      '\t\tПО КВ.Валюта = Т.Ссылка',
      '\tСОЕДИНЕНИЕ Перечисление.Ставки КАК СТ',
      '\t\tПО СТ.Ссылка = Т.Ставка',
      'ГДЕ',
      '\tТ.Наименование = &Наименование И Т.Артикул В (&Список)',
      'СГРУППИРОВАТЬ ПО',
      '\tТ.Ссылка,',
      '\tТ.Наименование',
      'ИМЕЮЩИЕ',
      '\tСУММА(Т.Количество) > 0',
      'УПОРЯДОЧИТЬ ПО',
      '\tТ.Наименование ВОЗР,',
      '\tТ.Ссылка УБЫВ',
      'АВТОУПОРЯДОЧИВАНИЕ;',
    ].join('\n');
    const model = parseOk(source);
    assert.deepStrictEqual(model, {
      distinct: true,
      select: [
        { expression: 'Т.Ссылка', alias: 'Ссылка' },
        { expression: 'Т.Количество', alias: 'Количество', aggregate: 'СУММА' },
        { expression: '*', aggregate: 'КОЛИЧЕСТВО' },
      ],
      from: { table: 'Справочник.Номенклатура', alias: 'Т' },
      joins: [
        { kind: 'left', source: { table: 'Справочник.ВидыНоменклатуры', alias: 'В' }, condition: 'Т.Вид = В.Ссылка' },
        { kind: 'inner', source: { table: 'Документ.Заказ', alias: 'З' }, condition: '(З.Номенклатура = Т.Ссылка)' },
        { kind: 'right', source: { table: 'РегистрНакопления.ТоварыНаСкладах', alias: 'П' }, condition: 'П.Номенклатура = Т.Ссылка' },
        { kind: 'full', source: { table: 'РегистрСведений.КурсыВалют', alias: 'КВ' }, condition: 'КВ.Валюта = Т.Ссылка' },
        { kind: 'inner', source: { table: 'Перечисление.Ставки', alias: 'СТ' }, condition: 'СТ.Ссылка = Т.Ставка' },
      ],
      where: 'Т.Наименование = &Наименование И Т.Артикул В (&Список)',
      groupBy: ['Т.Ссылка', 'Т.Наименование'],
      having: 'СУММА(Т.Количество) > 0',
      orderBy: [
        { expression: 'Т.Наименование', direction: 'asc' },
        { expression: 'Т.Ссылка', direction: 'desc' },
      ],
      autoOrder: true,
      trailingSemicolon: true,
    });
    const generated = generateQuery(model);
    assert.ok(generated.startsWith('ВЫБРАТЬ РАЗЛИЧНЫЕ\n\tТ.Ссылка КАК Ссылка,'));
    assert.ok(generated.endsWith('АВТОУПОРЯДОЧИВАНИЕ;'));
    assert.deepStrictEqual(parseOk(generated), model);
    assert.strictEqual(generateQuery(parseOk(generated)), generated);
  });

  test('английские ключевые слова, табуляция табличной части и псевдоним без КАК', () => {
    const model = parseOk([
      'SELECT DISTINCT T.Description AS Name, SUM(T.Qty) AS Qty',
      'FROM Catalog.Products AS T',
      'LEFT OUTER JOIN Catalog.Kinds K ON T.Kind = K.Ref',
      'WHERE T.Code = &Code',
      'GROUP BY T.Description',
      'HAVING SUM(T.Qty) > 0',
      'ORDER BY T.Description DESC',
    ].join('\n'));
    assert.deepStrictEqual(model.select, [
      { expression: 'T.Description', alias: 'Name' },
      { expression: 'T.Qty', alias: 'Qty', aggregate: 'СУММА' },
    ]);
    assert.deepStrictEqual(model.from, { table: 'Catalog.Products', alias: 'T' });
    assert.deepStrictEqual(model.joins[0].source, { table: 'Catalog.Kinds', alias: 'K' });
    assert.strictEqual(model.joins[0].kind, 'left');
    assert.strictEqual(model.orderBy[0].direction, 'desc');
    assert.ok(generateQuery(model).includes('СУММА(T.Qty) КАК Qty'));

    const tabular = parseOk('ВЫБРАТЬ Т.Реквизит1 ИЗ Документ.Заказ.ТабличнаяЧасть1 Т');
    assert.deepStrictEqual(tabular.from, { table: 'Документ.Заказ.ТабличнаяЧасть1', alias: 'Т' });
    const outer = parseOk('ВЫБРАТЬ А ИЗ Т ВНЕШНЕЕ СОЕДИНЕНИЕ У КАК В ПО Т.А = В.А');
    assert.strictEqual(outer.joins[0].kind, 'inner');
  });

  test('выражения, агрегаты, строки и необязательные секции', () => {
    const model = parseOk(
      'ВЫБРАТЬ ЕСТЬNULL(СУММА(Т.Цена), 0) КАК Цена, СУММА(РАЗЛИЧНЫЕ Т.Цена), ' +
      'СУММА(Т.Цена) + 1, СУММА + 1, СУММА((А)), "Текст ""с"" пробелами" КАК Текст, ' +
      '1.5 КАК Число, СУММА, Ф(А, Б) КАК Функция ИЗ Т'
    );
    assert.deepStrictEqual(model.select, [
      { expression: 'ЕСТЬNULL(СУММА(Т.Цена), 0)', alias: 'Цена' },
      { expression: 'РАЗЛИЧНЫЕ Т.Цена', aggregate: 'СУММА' },
      { expression: 'СУММА(Т.Цена) + 1' },
      { expression: 'СУММА + 1' },
      { expression: '(А)', aggregate: 'СУММА' },
      { expression: '"Текст ""с"" пробелами"', alias: 'Текст' },
      { expression: '1.5', alias: 'Число' },
      { expression: 'СУММА' },
      { expression: 'Ф(А, Б)', alias: 'Функция' },
    ]);
    assert.deepStrictEqual(model.joins, []);
    assert.strictEqual(model.where, '');
    assert.deepStrictEqual(model.groupBy, []);
    assert.strictEqual(model.having, '');
    assert.deepStrictEqual(model.orderBy, []);
    assert.strictEqual(model.autoOrder, false);
    assert.strictEqual(model.trailingSemicolon, false);

    const simple = parseOk('ВЫБРАТЬ А, Б ИЗ Т УПОРЯДОЧИТЬ ПО А, Б ВОЗР, В УБЫВ');
    assert.deepStrictEqual(simple.orderBy, [
      { expression: 'А' },
      { expression: 'Б', direction: 'asc' },
      { expression: 'В', direction: 'desc' },
    ]);
    assert.deepStrictEqual(parseOk('ВЫБРАТЬ А ИЗ Т ГДЕ Т.Левое = 1;').trailingSemicolon, true);
    assert.strictEqual(parseOk('ВЫБРАТЬ А ИЗ Т УПОРЯДОЧИТЬ ПО 1').orderBy[0].expression, '1');
    const bare = parseOk('ВЫБРАТЬ А ИЗ Т');
    assert.deepStrictEqual(bare.from, { table: 'Т' });
    assert.strictEqual(generateQuery(bare), 'ВЫБРАТЬ\n\tА\nИЗ\n\tТ');
  });

  test('квалифицированные поля и таблицы с ключевыми словами после точки', () => {
    const model = parseOk([
      'ВЫБРАТЬ Т.Левое, Т.Первые, Т.Из, Т.Где, Т.Упорядочить, Т.ВЫБРАТЬ, Т.Как, Т.Поместить',
      'ИЗ Справочник.Из КАК Т',
      'ГДЕ Т.Где = 1 И Т.ВЫБРАТЬ = 2',
      'УПОРЯДОЧИТЬ ПО Т.ВОЗР, Т.Левое УБЫВ',
    ].join('\n'));
    assert.deepStrictEqual(model.select.map((item) => item.expression), [
      'Т.Левое',
      'Т.Первые',
      'Т.Из',
      'Т.Где',
      'Т.Упорядочить',
      'Т.ВЫБРАТЬ',
      'Т.Как',
      'Т.Поместить',
    ]);
    assert.deepStrictEqual(model.from, { table: 'Справочник.Из', alias: 'Т' });
    assert.strictEqual(model.where, 'Т.Где = 1 И Т.ВЫБРАТЬ = 2');
    assert.deepStrictEqual(model.orderBy, [
      { expression: 'Т.ВОЗР' },
      { expression: 'Т.Левое', direction: 'desc' },
    ]);

    const join = parseOk(
      'ВЫБРАТЬ Т.А ИЗ Т.Левое КАК Т ЛЕВОЕ СОЕДИНЕНИЕ У.Первые КАК У ПО Т.Где = У.Из'
    );
    assert.deepStrictEqual(join.from, { table: 'Т.Левое', alias: 'Т' });
    assert.deepStrictEqual(join.joins[0].source, { table: 'У.Первые', alias: 'У' });
    assert.strictEqual(join.joins[0].condition, 'Т.Где = У.Из');
  });

  test('валидация модели отклоняет некорректные имена, псевдонимы, выражения и вложенные запросы', () => {
    const base: QueryModel = {
      ...createEmptyQueryModel(),
      select: [{ expression: 'Т.А' }],
      from: { table: 'Справочник.Т', alias: 'Т' },
    };
    const cases: readonly [QueryModel, string][] = [
      [{ ...base, from: { table: 'Справочник.Т КАК Х' } }, 'некорректное имя'],
      [{ ...base, from: { table: 'Справочник.Т', alias: 'Т Т' } }, 'некорректное имя'],
      [{ ...base, select: [{ expression: 'Т.А', alias: 'Поле один' }] }, 'некорректное имя'],
      [{ ...base, select: [{ expression: '(ВЫБРАТЬ Б ИЗ Т)' }] }, 'Вложенные запросы'],
      [{ ...base, select: [{ expression: 'Т.А +' }] }, 'Некорректное выражение'],
      [{ ...base, select: [{ expression: 'Т.' }] }, 'Некорректное выражение'],
      [{ ...base, where: 'Т.А = ' }, 'Некорректное выражение'],
      [{ ...base, joins: [{ kind: 'left', source: { table: 'Справочник.У' }, condition: 'Т.А = У.А И' }] }, 'Некорректное выражение'],
      [{ ...base, groupBy: ['Ф(, Т.А)'] }, 'Некорректное выражение'],
      [{ ...base, orderBy: [{ expression: 'Т.А =' }] }, 'Некорректное выражение'],
      [{ ...base, select: [{ expression: 'Т.А', alias: 'ИЗ' }] }, 'некорректное имя'],
      [{ ...base, select: [{ expression: '*', aggregate: 'СУММА' }] }, 'Символ *'],
      [{ ...base, select: [{ expression: 'РАЗЛИЧНЫЕ *', aggregate: 'КОЛИЧЕСТВО' }] }, 'не допускается с РАЗЛИЧНЫЕ'],
      [{
        ...base,
        joins: [{
          kind: 'cross' as unknown as QueryModel['joins'][number]['kind'],
          source: { table: 'Справочник.У' },
          condition: 'Т.А = У.А',
        }],
      }, 'Запрос не прошёл проверку'],
    ];
    for (const [model, expected] of cases) {
      const errors = validateQueryModel(model);
      assert.ok(errors.length > 0, JSON.stringify(model));
      assert.ok(errors.some((error) => error.includes(expected)), `${JSON.stringify(model)}: ${errors.join('; ')}`);
    }

    const withComment = validateQueryModel({ ...base, where: 'Т.А = 1 // комментарий' });
    assert.ok(withComment.some((error) => error.includes('Комментарии')));
    const withOpenQuote = validateQueryModel({ ...base, where: 'Т.А = "незакрыто' });
    assert.ok(withOpenQuote.some((error) => error.includes('Незакрытый')));
    const badAggregate = validateQueryModel({
      ...base,
      select: [{ expression: 'Т.А', aggregate: 'НЕИЗВЕСТНО' as QueryModel['select'][number]['aggregate'] }],
    });
    assert.ok(badAggregate.some((error) => error.includes('Неизвестная агрегатная функция')));

    const badExpressions = [
      'Т.А)',
      'Т.А КАК Б',
      '1.А',
      ', А',
      'А ,',
      'Ф(А,, Б)',
      'Ф(А + , Б)',
      'Ф(А,)',
      '* А',
      'А + )',
      'А + ,',
      'А + .',
      'А + * Б',
      'Ф(* А)',
      'И А',
      'А И',
      'А И )',
      'А И ,',
      'А И ИЛИ Б',
      'Ф(А',
      'Т.А Т.Б',
      'Т.А = "а" "б"',
      'Т.А = 1 И (Т.Б = 2 И)',
      'Т.А В ()',
      'Т.А В (1,)',
      'Т.А В 1',
      'Т.А В (1',
      'Т.А МЕЖДУ 1',
      'Т.А НЕ Т.Б',
      'Т.А ЕСТЬ Т.Б',
      'СУММА()',
      'СУММА(*)',
      'СУММА(РАЗЛИЧНЫЕ *)',
      'СУММА(Т.А, Т.Б)',
      'КОЛИЧЕСТВО(*, 1)',
      'ВЫРАЗИТЬ(Т.А Т.Б)',
      'ВЫРАЗИТЬ(Т.А КАК)',
      'ВЫРАЗИТЬ(Т.А КАК Справочник.)',
      'ВЫРАЗИТЬ(Т.А КАК СТРОКА())',
      'ВЫРАЗИТЬ(Т.А КАК СТРОКА(,1))',
      'ВЫРАЗИТЬ(Т.А КАК СТРОКА(10)',
      'ВЫБОР Т.А КОНЕЦ',
      'ВЫБОР КОГДА Т.А = 1 "Да" КОНЕЦ',
      'ВЫБОР КОГДА Т.А = 1 ТОГДА "Да"',
      'ВЫБОР Т.А КОГДА 1 ТОГДА',
      'ВЫБОР КОГДА Т.А = 1 ТОГДА 2 ИНАЧЕ КОНЕЦ',
      'Т.А.Б.',
      'Т..А',
      'Ф(А Б)',
      'Т.А ИЛИ',
      'Т.А В (И)',
      'Т.А В (1, И)',
      'Т.А В ИЕРАРХИИ',
      'Т.А В ИЕРАРХИИ 1',
      'Т.А В ИЕРАРХИИ ()',
      'Т.А НЕ В ИЕРАРХИИ',
      'Т.А НЕ В ИЕРАРХИИ ()',
      'Т.А IN HIERARCHY',
      'Т.А МЕЖДУ )',
      'Т.А МЕЖДУ 1 И )',
      'А * )',
      '(Т.А',
      '(Т.А + )',
      'ВЫРАЗИТЬ(Т.А + КАК СТРОКА)',
      'ВЫРАЗИТЬ(Т.А КАК СТРОКА(10',
      'ВЫРАЗИТЬ(Т.А КАК СТРОКА(10,))',
      'ВЫБОР ) КОГДА 1 ТОГДА 2 КОНЕЦ',
      'ВЫБОР КОГДА ) ТОГДА 1 КОНЕЦ',
      'ВЫБОР КОГДА Т.А = 1 ТОГДА ) КОНЕЦ',
    ];
    for (const expression of badExpressions) {
      const errors = validateQueryModel({ ...base, where: expression });
      assert.ok(errors.length > 0, expression);
      assert.ok(errors.some((error) => error.includes('Некорректное выражение')), `${expression}: ${errors.join('; ')}`);
    }
    const goodExpressions = [
      'Ф(А, Б)',
      '- А',
      'А + + Б',
      'А + - Б',
      'Ф(- А)',
      'Ф(А, + Б)',
      'А И Б',
      'Ф(А И Б)',
      'Т.А МЕЖДУ 1 И 2',
      'Т.А НЕ МЕЖДУ 1 И 2',
      'Т.А В (&Список)',
      'Т.А НЕ В (1, 2)',
      'Т.А В ИЕРАРХИИ (&Группа)',
      'Т.А НЕ В ИЕРАРХИИ (1, 2)',
      'Т.А В ИЕРАРХИИ (Справочник.Номенклатура)',
      'Т.А IN HIERARCHY (&Group)',
      'Т.А NOT IN HIERARCHY (&Group)',
      'Т.А ПОДОБНО "%abc%"',
      'Т.А НЕ ПОДОБНО &Шаблон',
      'Т.А ЕСТЬ NULL',
      'Т.А ЕСТЬ НЕ NULL',
      'НЕ Т.А = 1',
      'Т.А = 1 И (Т.Б = 2 ИЛИ Т.В = 3)',
      'ЕСТЬNULL(Т.А, 0)',
      'Ф(Т.А)',
      'КОЛИЧЕСТВО(Т.А)',
      'ВЫРАЗИТЬ(Т.А КАК СТРОКА(10))',
      'ВЫРАЗИТЬ(Т.А КАК ЧИСЛО(15, 2))',
      'ВЫРАЗИТЬ(Т.А КАК Справочник.Номенклатура)',
      'ВЫБОР КОГДА Т.А = 1 ТОГДА "Да" ИНАЧЕ "Нет" КОНЕЦ',
      'ВЫБОР Т.А КОГДА 1 ТОГДА "Да" КОГДА 2 ТОГДА "Два" КОНЕЦ',
      'КОЛИЧЕСТВО(*)',
      'СУММА(РАЗЛИЧНЫЕ Т.А)',
      'СУММА(Т.А) + 1',
      'ИСТИНА',
      'ЛОЖЬ',
      'NULL',
      'Ф()',
      'Т.А % 2',
      'Т.А / 2',
      'Т.А * 2',
      'Т.А <> "x"',
      'Т.А != "x"',
      'Т.А >= 1',
      'Т.А <= 1',
      'Т.А < 1',
      'Т.А > 1',
      '++Т.А',
    ];
    for (const expression of goodExpressions) {
      assert.deepStrictEqual(validateQueryModel({ ...base, where: expression }), [], expression);
    }
  });

  test('звёздочка в списке выбора и агрегат КОЛИЧЕСТВО(*)', () => {
    const star = parseOk('ВЫБРАТЬ * ИЗ Т');
    assert.deepStrictEqual(star.select, [{ expression: '*' }]);
    assert.deepStrictEqual(validateQueryModel(star), []);
    assert.strictEqual(generateQuery(star), 'ВЫБРАТЬ\n\t*\nИЗ\n\tТ');
    assert.deepStrictEqual(parseOk(generateQuery(star)), star);

    const count = parseOk('ВЫБРАТЬ КОЛИЧЕСТВО(*) КАК Количество ИЗ Т');
    assert.deepStrictEqual(count.select, [{ expression: '*', alias: 'Количество', aggregate: 'КОЛИЧЕСТВО' }]);
    assert.deepStrictEqual(validateQueryModel(count), []);
    assert.strictEqual(generateQuery(count), 'ВЫБРАТЬ\n\tКОЛИЧЕСТВО(*) КАК Количество\nИЗ\n\tТ');
    assert.deepStrictEqual(parseOk(generateQuery(count)), count);

    const distinctAggregate = parseOk('ВЫБРАТЬ СУММА(РАЗЛИЧНЫЕ Т.Цена) ИЗ Т');
    assert.deepStrictEqual(distinctAggregate.select, [{ expression: 'РАЗЛИЧНЫЕ Т.Цена', aggregate: 'СУММА' }]);
    assert.deepStrictEqual(validateQueryModel(distinctAggregate), []);
  });

  test('отклонение неподдерживаемых конструкций с причиной', () => {
    const cases: readonly [string, string][] = [
      ['ВЫБРАТЬ А // комментарий\nИЗ Т', 'Комментарии'],
      ['ВЫБРАТЬ А /* комментарий */ ИЗ Т', 'Комментарии'],
      ['ВЫБРАТЬ А ПОМЕСТИТЬ Вт ИЗ Т', 'Временные таблицы'],
      ['ВЫБРАТЬ ПОМЕСТИТЬ Вт', 'Временные таблицы'],
      ['ВЫБРАТЬ А ПОМЕСТИТЬ Вт', 'Временные таблицы'],
      ['ВЫБРАТЬ ПЕРВЫЕ 10 А ИЗ Т', 'ПЕРВЫЕ'],
      ['ВЫБРАТЬ А ОБЪЕДИНИТЬ ИЗ Т', 'Объединения'],
      ['ВЫБРАТЬ А ИЗ Т ОБЪЕДИНИТЬ', 'Объединения'],
      ['ВЫБРАТЬ А ИЗ Т ИТОГИ ПО ОБЩИЕ', 'Итоги'],
      ['ВЫБРАТЬ А ИЗ Т ПОМЕСТИТЬ Вт', 'Временные таблицы'],
      ['ВЫБРАТЬ А ИЗ Т УНИЧТОЖИТЬ Вт', 'Пакетные запросы'],
      ['УНИЧТОЖИТЬ Вт', 'Пакетные запросы'],
      ['ВЫБРАТЬ А ИЗ (ВЫБРАТЬ Б ИЗ Т)', 'Вложенные запросы'],
      ['ВЫБРАТЬ А ИЗ (Т)', 'Вложенные запросы'],
      ['ВЫБРАТЬ А ИЗ РегистрНакопления.Остатки(&Дата) КАК О', 'Виртуальные таблицы'],
      ['ВЫБРАТЬ А ИЗ Т; УНИЧТОЖИТЬ Вт', 'Пакетные запросы'],
      ['ВЫБРАТЬ А ИЗ Т ДЛЯ ИЗМЕНЕНИЯ', 'Неподдерживаемая конструкция'],
      ['ВЫБРАТЬ А ИЗ Т.', 'Неподдерживаемая конструкция'],
      ['ВЫБРАТЬ А ИЗ Т.1', 'Неподдерживаемая конструкция'],
      ['SELECT A INTO Temp FROM T', 'Временные таблицы'],
      ['SELECT TOP 10 A FROM T', 'ПЕРВЫЕ'],
      ['SELECT A UNION FROM T', 'Объединения'],
    ];
    for (const [source, expected] of cases) {
      const failed = parseFail(source);
      assert.strictEqual(failed.kind, 'unsupported', source);
      assert.ok(failed.reason.includes(expected), `${source}: ${failed.reason}`);
    }
  });

  test('синтаксические ошибки разбора', () => {
    const cases: readonly [string, string][] = [
      ['', 'Пустой'],
      ['   \n', 'Пустой'],
      ['ТЕКСТ', 'начинаться'],
      ['ВЫБРАТЬ', 'ИЗ'],
      ['ВЫБРАТЬ А', 'ИЗ'],
      ['ВЫБРАТЬ "незакрытый ИЗ Т', 'Незакрытый'],
      ['ВЫБРАТЬ (А ИЗ Т', 'Несбалансированные'],
      ['ВЫБРАТЬ А) ИЗ Т', 'Несбалансированные'],
      ['ВЫБРАТЬ ИЗ Т', 'пуст'],
      ['ВЫБРАТЬ А,, Б ИЗ Т', 'Пустой элемент'],
      ['ВЫБРАТЬ А, ИЗ Т', 'Пустой элемент'],
      ['ВЫБРАТЬ А КАК ИЗ Т', 'псевдоним'],
      ['ВЫБРАТЬ А КАК 1 ИЗ Т', 'псевдоним'],
      ['ВЫБРАТЬ А КАК Б В ИЗ Т', 'псевдоним'],
      ['ВЫБРАТЬ КАК А ИЗ Т', 'выражение'],
      ['ВЫБРАТЬ СУММА() ИЗ Т', 'аргумент'],
      ['ВЫБРАТЬ А ИЗ', 'таблицы'],
      ['ВЫБРАТЬ А ИЗ 1', 'таблицы'],
      ['ВЫБРАТЬ А ИЗ Т КАК', 'псевдоним'],
      ['ВЫБРАТЬ А ИЗ Т КАК 1', 'псевдоним'],
      ['ВЫБРАТЬ А ИЗ Т ЛЕВОЕ Т', 'СОЕДИНЕНИЕ'],
      ['ВЫБРАТЬ А ИЗ Т ЛЕВОЕ', 'СОЕДИНЕНИЕ'],
      ['ВЫБРАТЬ А ИЗ Т ЛЕВОЕ СОЕДИНЕНИЕ', 'таблицы'],
      ['ВЫБРАТЬ А ИЗ Т ЛЕВОЕ СОЕДИНЕНИЕ У', 'ПО'],
      ['ВЫБРАТЬ А ИЗ Т ЛЕВОЕ СОЕДИНЕНИЕ У ПО', 'условие соединения'],
      ['ВЫБРАТЬ А ИЗ Т ГДЕ', 'ГДЕ'],
      ['ВЫБРАТЬ А ИЗ Т СГРУППИРОВАТЬ А', 'ПО'],
      ['ВЫБРАТЬ А ИЗ Т СГРУППИРОВАТЬ ПО', 'группировки'],
      ['ВЫБРАТЬ А ИЗ Т СГРУППИРОВАТЬ ПО А,, Б', 'группировки'],
      ['ВЫБРАТЬ А ИЗ Т ИМЕЮЩИЕ', 'ИМЕЮЩИЕ'],
      ['ВЫБРАТЬ А ИЗ Т УПОРЯДОЧИТЬ А', 'ПО'],
      ['ВЫБРАТЬ А ИЗ Т УПОРЯДОЧИТЬ ПО', 'сортировки'],
      ['ВЫБРАТЬ А ИЗ Т УПОРЯДОЧИТЬ ПО А,', 'сортировки'],
      ['ВЫБРАТЬ А ИЗ Т УПОРЯДОЧИТЬ ПО ВОЗР', 'сортировки'],
    ];
    for (const [source, expected] of cases) {
      const failed = parseFail(source);
      assert.strictEqual(failed.kind, 'invalid', source);
      assert.ok(failed.reason.includes(expected), `${source}: ${failed.reason}`);
    }
  });

  test('проверка модели и сборка пустого запроса', () => {
    assert.deepStrictEqual(validateQueryModel(createEmptyQueryModel()), [
      'Не выбрана таблица источника (ИЗ).',
      'Не выбрано ни одного поля.',
    ]);
    assert.strictEqual(generateQuery(createEmptyQueryModel()), 'ВЫБРАТЬ');

    const invalid: QueryModel = {
      distinct: false,
      select: [{ expression: ' ', aggregate: undefined }],
      from: { table: ' ' },
      joins: [
        { kind: 'inner', source: { table: '' }, condition: '' },
        { kind: 'left', source: { table: 'Т' }, condition: ' ' },
      ],
      where: '',
      groupBy: [' ', 'А'],
      having: '',
      orderBy: [{ expression: ' ' }, { expression: 'Б', direction: 'asc' }],
      autoOrder: false,
      trailingSemicolon: false,
    };
    const errors = validateQueryModel(invalid);
    assert.ok(errors.includes('Поле в списке выбора не может быть пустым.'));
    assert.ok(errors.includes('Не задана таблица соединения.'));
    assert.ok(errors.includes('Не задано условие соединения (ПО).'));
    assert.ok(errors.includes('Поле группировки не может быть пустым.'));
    assert.ok(errors.includes('Поле сортировки не может быть пустым.'));

    const valid: QueryModel = {
      distinct: true,
      select: [
        { expression: ' Т.А ', alias: 'А' },
        { expression: 'Т.Б', alias: 'Б', aggregate: 'СУММА' },
      ],
      from: { table: 'Справочник.Т', alias: 'Т' },
      joins: [
        { kind: 'inner', source: { table: 'Справочник.У' }, condition: ' У.А = Т.А ' },
        { kind: 'left', source: { table: 'Справочник.В', alias: 'В' }, condition: 'В.А = Т.А' },
        { kind: 'right', source: { table: 'Справочник.Г', alias: 'Г' }, condition: 'Г.А = Т.А' },
        { kind: 'full', source: { table: 'Справочник.Д', alias: 'Д' }, condition: 'Д.А = Т.А' },
      ],
      where: ' Т.А = 1 ',
      groupBy: [' Т.А ', 'Т.Б'],
      having: ' СУММА(Т.Б) > 0 ',
      orderBy: [
        { expression: ' Т.А ' },
        { expression: 'Т.Б', direction: 'asc' },
        { expression: 'Т.В', direction: 'desc' },
      ],
      autoOrder: true,
      trailingSemicolon: true,
    };
    assert.deepStrictEqual(validateQueryModel(valid), []);
    const text = generateQuery(valid);
    assert.ok(text.includes('ВЫБРАТЬ РАЗЛИЧНЫЕ'));
    assert.ok(text.includes('\tСУММА(Т.Б) КАК Б'));
    assert.ok(text.includes('ИЗ\n\tСправочник.Т КАК Т'));
    assert.ok(text.includes('\tВНУТРЕННЕЕ СОЕДИНЕНИЕ Справочник.У\n\t\tПО У.А = Т.А'));
    assert.ok(text.includes('\tЛЕВОЕ СОЕДИНЕНИЕ Справочник.В КАК В'));
    assert.ok(text.includes('\tПРАВОЕ СОЕДИНЕНИЕ Справочник.Г КАК Г'));
    assert.ok(text.includes('\tПОЛНОЕ СОЕДИНЕНИЕ Справочник.Д КАК Д'));
    assert.ok(text.includes('ГДЕ\n\tТ.А = 1'));
    assert.ok(text.includes('ИМЕЮЩИЕ\n\tСУММА(Т.Б) > 0'));
    assert.ok(text.includes('\tТ.Б ВОЗР,'));
    assert.ok(text.includes('\tТ.В УБЫВ'));
    assert.ok(text.endsWith('АВТОУПОРЯДОЧИВАНИЕ;'));
  });
});
