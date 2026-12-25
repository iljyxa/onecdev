import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { tokenizeQuery } from '../../domain/query/QueryTokenizer';
import { parseQueryDocument } from '../../domain/query/QueryParser';
import { generateQueryDocument } from '../../domain/query/QueryGenerator';
import {
  createEmptyQueryDocument,
  createEmptySelectStatement,
  type QueryDocument,
  type QueryExpression,
  type QuerySelectStatement,
  type QuerySource,
} from '../../domain/query/QueryModel';
import { validateQueryDocument } from '../../domain/query/QueryValidation';

function parseOk(source: string): QueryDocument {
  const result = parseQueryDocument(source);
  if (!result.ok) {
    assert.fail(`Ожидался разбор запроса: ${source} (${result.reason})`);
  }
  return result.document;
}

function parseFail(source: string) {
  const result = parseQueryDocument(source);
  if (result.ok) {
    assert.fail(`Ожидалось отклонение: ${source}`);
  }
  return result;
}

function selectStatement(document: QueryDocument, index = 0): QuerySelectStatement {
  const statement = document.statements[index];
  if (statement.kind !== 'select') {
    assert.fail('ожидалась инструкция ВЫБРАТЬ');
  }
  return statement;
}

function nameExpression(raw: string): QueryExpression {
  return { kind: 'name', parts: raw.split('.') };
}

function sourceTableName(source: QuerySource | null | undefined): string {
  return source?.kind === 'table' ? source.table : '';
}

function sourceAlias(source: QuerySource | null | undefined): string | undefined {
  return source?.kind === 'table' ? source.alias : undefined;
}

suite('Конструктор запросов 1С: модель, разбор и сборка (#256)', () => {
  test('лексика: комментарии, строки, параметры, числа, операторы и кириллица', () => {
    const tokens = tokenizeQuery(
      'А = &Параметр; & "Строка ""с"" кавычками" \'дата\' 1 2.5 1. <= >= <> != + - * / % \\ // строка\r\n/* не блок */'
    );
    const kinds = tokens.map((item) => item.kind);
    assert.ok(kinds.includes('comment'));
    assert.strictEqual(tokens.filter((item) => item.kind === 'comment').length, 1);
    assert.ok(tokens.some((item) => item.kind === 'symbol' && item.raw === '*'));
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
      '\tСправочник.Номенклатура КАК Т,',
      '\tСправочник.Контрагенты КАК КР',
      '\tЛЕВОЕ ВНЕШНЕЕ СОЕДИНЕНИЕ Справочник.ВидыНоменклатуры КАК ВН',
      '\t\tПО Т.Вид = ВН.Ссылка',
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
    const document = parseOk(source);
    assert.strictEqual(document.statements.length, 1);
    const statement = selectStatement(document);
    assert.strictEqual(statement.terminated, true);
    const query = statement.query;
    assert.strictEqual(query.head.distinct, true);
    assert.strictEqual(query.head.select.length, 3);
    assert.strictEqual(query.head.select[0].alias, 'Ссылка');
    assert.strictEqual(query.head.select[1].alias, 'Количество');
    assert.strictEqual(query.head.select[1].expression.kind, 'call');
    assert.strictEqual(query.head.select[2].expression.kind, 'call');
    const from = query.head.from;
    if (from?.source.kind !== 'table') {
      assert.fail('ожидался табличный источник');
    }
    assert.strictEqual(from.source.table, 'Справочник.Номенклатура');
    assert.strictEqual(from.source.alias, 'Т');
    assert.deepStrictEqual(from.joins.map((join) => join.kind), [
      'cross', 'left', 'inner', 'right', 'full', 'inner',
    ]);
    assert.strictEqual(from.joins[0].source.kind, 'table');
    assert.deepStrictEqual(query.head.groupBy.map((item) => item.kind), ['name', 'name']);
    assert.strictEqual(query.orderBy.length, 2);
    assert.strictEqual(query.orderBy[0].direction, 'asc');
    assert.strictEqual(query.orderBy[1].direction, 'desc');
    assert.strictEqual(query.autoOrder, true);
    const generated = generateQueryDocument(document);
    assert.ok(generated.startsWith('ВЫБРАТЬ РАЗЛИЧНЫЕ\n\tТ.Ссылка КАК Ссылка,'));
    assert.ok(generated.endsWith('АВТОУПОРЯДОЧИВАНИЕ;'));
    assert.deepStrictEqual(parseOk(generated), document);
    assert.strictEqual(generateQueryDocument(parseOk(generated)), generated);
    assert.deepStrictEqual(validateQueryDocument(document), []);
  });

  test('английские ключевые слова, табуляция табличной части и псевдоним без КАК', () => {
    const document = parseOk([
      'SELECT DISTINCT T.Description AS Name, SUM(T.Qty) AS Qty',
      'FROM Catalog.Products AS T',
      'LEFT OUTER JOIN Catalog.Kinds K ON T.Kind = K.Ref',
      'WHERE T.Code = &Code',
      'GROUP BY T.Description',
      'HAVING SUM(T.Qty) > 0',
      'ORDER BY T.Description DESC',
    ].join('\n'));
    const statement = selectStatement(document);
    const head = statement.query.head;
    assert.strictEqual(head.select[0].alias, 'Name');
    assert.strictEqual(head.select[1].alias, 'Qty');
    const aggregate = head.select[1].expression;
    if (aggregate.kind !== 'call') {
      assert.fail('ожидался агрегат СУММА');
    }
    assert.strictEqual(aggregate.name, 'СУММА');
    assert.strictEqual(aggregate.distinct, false);
    assert.strictEqual(head.from?.source.kind, 'table');
    assert.strictEqual(sourceTableName(head.from.source), 'Catalog.Products');
    assert.strictEqual(sourceAlias(head.from.source), 'T');
    assert.strictEqual(head.from.joins[0].kind, 'left');
    assert.strictEqual(selectStatement(document).query.orderBy[0].direction, 'desc');
    assert.ok(generateQueryDocument(document).includes('СУММА(T.Qty) КАК Qty'));

    const tabular = parseOk('ВЫБРАТЬ Т.Реквизит1 ИЗ Документ.Заказ.ТабличнаяЧасть1 Т');
    const tabularFrom = selectStatement(tabular).query.head.from;
    assert.strictEqual(sourceTableName(tabularFrom?.source), 'Документ.Заказ.ТабличнаяЧасть1');
    assert.strictEqual(sourceAlias(tabularFrom?.source), 'Т');
    const outer = parseOk('ВЫБРАТЬ А ИЗ Т ЛЕВОЕ ВНЕШНЕЕ СОЕДИНЕНИЕ У КАК ВН ПО Т.А = ВН.А');
    assert.strictEqual(selectStatement(outer).query.head.from?.joins[0].kind, 'left');
  });

  test('выражения, агрегаты, строки и необязательные секции', () => {
    const document = parseOk(
      'ВЫБРАТЬ ЕСТЬNULL(СУММА(Т.Цена), 0) КАК Цена, СУММА(РАЗЛИЧНЫЕ Т.Цена), ' +
      'СУММА(Т.Цена) + 1, СУММА + 1, СУММА((А)), "Текст ""с"" пробелами" КАК Текст, ' +
      '1.5 КАК Число, СУММА, Ф(А, Б) КАК Функция ИЗ Т'
    );
    const head = selectStatement(document).query.head;
    assert.strictEqual(head.select.length, 9);
    assert.strictEqual(head.select[1].expression.kind, 'call');
    const distinctCall = head.select[1].expression;
    assert.strictEqual(distinctCall.kind, 'call');
    assert.strictEqual(distinctCall.distinct, true);
    assert.strictEqual(distinctCall.name, 'СУММА');
    assert.strictEqual(head.select[5].alias, 'Текст');
    assert.strictEqual(head.select[5].expression.kind, 'literal');
    assert.strictEqual(head.select[7].expression.kind, 'name');
    assert.strictEqual(head.select[8].alias, 'Функция');
    assert.strictEqual(head.from !== null, true);
    assert.strictEqual(head.where, undefined);
    assert.strictEqual(head.having, undefined);
    assert.deepStrictEqual(head.groupBy, []);
    assert.strictEqual(selectStatement(document).query.autoOrder, false);
    assert.strictEqual(selectStatement(document).terminated, false);

    const simple = parseOk('ВЫБРАТЬ А, Б ИЗ Т УПОРЯДОЧИТЬ ПО А, Б ВОЗР, Д УБЫВ');
    const simpleOrder = selectStatement(simple).query.orderBy;
    assert.strictEqual(simpleOrder.length, 3);
    assert.strictEqual(simpleOrder[0].direction, undefined);
    assert.strictEqual(simpleOrder[1].direction, 'asc');
    assert.strictEqual(simpleOrder[2].direction, 'desc');
    assert.strictEqual(selectStatement(parseOk('ВЫБРАТЬ А ИЗ Т ГДЕ Т.Левое = 1;')).terminated, true);
    assert.strictEqual(selectStatement(parseOk('ВЫБРАТЬ А ИЗ Т УПОРЯДОЧИТЬ ПО 1')).query.orderBy[0].expression.kind, 'literal');
    const bare = parseOk('ВЫБРАТЬ А ИЗ Т');
    assert.strictEqual(selectStatement(bare).query.head.from?.source.kind, 'table');
    assert.strictEqual(generateQueryDocument(bare), 'ВЫБРАТЬ\n\tА\nИЗ\n\tТ');
  });

  test('квалифицированные поля и таблицы с ключевыми словами после точки', () => {
    const document = parseOk([
      'ВЫБРАТЬ Т.Левое, Т.Первые, Т.Из, Т.Где, Т.Упорядочить, Т.ВЫБРАТЬ, Т.Как, Т.Поместить',
      'ИЗ Справочник.Из КАК Т',
      'ГДЕ Т.Где = 1 И Т.ВЫБРАТЬ = 2',
      'УПОРЯДОЧИТЬ ПО Т.ВОЗР, Т.Левое УБЫВ',
    ].join('\n'));
    const head = selectStatement(document).query.head;
    assert.deepStrictEqual(
      head.select.map((item) => item.expression.kind === 'name' ? item.expression.parts.join('.') : ''),
      ['Т.Левое', 'Т.Первые', 'Т.Из', 'Т.Где', 'Т.Упорядочить', 'Т.ВЫБРАТЬ', 'Т.Как', 'Т.Поместить']
    );
    assert.strictEqual(head.from?.source.kind === 'table' ? head.from.source.table : '', 'Справочник.Из');
    assert.strictEqual(head.from?.source.alias, 'Т');
    assert.strictEqual(selectStatement(document).query.orderBy[0].direction, undefined);
    assert.strictEqual(selectStatement(document).query.orderBy[1].direction, 'desc');
  });

  test('валидация документа отклоняет некорректные имена, псевдонимы и выражения', () => {
    const base = selectStatement(parseOk('ВЫБРАТЬ Т.А ИЗ Справочник.Т КАК Т'));
    const baseDocument: QueryDocument = { statements: [base] };
    const replaceHead = (patch: Partial<typeof base.query.head>): QueryDocument => ({
      statements: [{ ...base, query: { ...base.query, head: { ...base.query.head, ...patch } } }],
    });
    const invalid: readonly [QueryDocument, string][] = [
      [replaceHead({ select: [] }), 'список выбора пуст'],
      [replaceHead({ select: [{ expression: { kind: 'name', parts: ['Т', 'А'] }, alias: 'Поле один' }] }), 'псевдоним'],
      [replaceHead({ from: { source: { kind: 'table', table: 'Справочник.Т КАК Х' }, joins: [] } }), 'некорректное имя'],
      [
        parseOk('ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт; УНИЧТОЖИТЬ Вт; ВЫБРАТЬ 1 ИЗ Вт'),
        'уже уничтожена',
      ],
      [replaceHead({ select: [{ expression: { kind: 'binary', operator: '+', left: nameExpression('Т.А'), right: { kind: 'literal', literalKind: 'number', raw: '1' } } }] }), ''],
      [replaceHead({ from: { source: { kind: 'table', table: 'Справочник.Т' }, joins: [{ kind: 'left', source: { kind: 'table', table: 'Справочник.У' }, condition: { kind: 'name', parts: ['Т', 'А'] } }] } }), ''],
      [replaceHead({ select: [{ expression: { kind: 'literal', literalKind: 'number', raw: '' } }] }), 'пустой'],
    ];
    for (const [document, expected] of invalid) {
      const errors = validateQueryDocument(document);
      if (expected === '') {
        assert.deepStrictEqual(errors, [], JSON.stringify(document));
      } else {
        assert.ok(errors.length > 0, JSON.stringify(document));
        assert.ok(errors.some((error) => error.includes(expected)), errors.join('; '));
      }
    }

    const withComment = validateQueryDocument(
      replaceHead({ where: { kind: 'binary', operator: '=', left: nameExpression('Т.А'), right: { kind: 'literal', literalKind: 'number', raw: '1', comments: [{ kind: 'line', raw: '// комментарий' }] } } })
    );
    assert.deepStrictEqual(withComment, []);

    const badAlias = validateQueryDocument(
      replaceHead({ select: [{ expression: nameExpression('Т.А'), alias: 'ИЗ' }] })
    );
    assert.ok(badAlias.some((error) => error.includes('псевдоним')));

    const badStar = validateQueryDocument(
      replaceHead({ select: [{ expression: { kind: 'name', parts: ['*'] } }] })
    );
    assert.deepStrictEqual(badStar, []);
    const invalidAggregate = validateQueryDocument(
      replaceHead({
        select: [{
          expression: {
            kind: 'call',
            name: 'СУММА',
            distinct: false,
            star: true,
            arguments: [],
          },
        }],
      })
    );
    assert.ok(invalidAggregate.some((error) => error.includes('звёздочка')));
    assert.deepStrictEqual(validateQueryDocument(createEmptyQueryDocument()), [
      'Инструкция 1: основная ветвь: список выбора пуст.',
    ]);
    const emptySelect = createEmptySelectStatement();
    assert.strictEqual(emptySelect.kind, 'select');
    assert.strictEqual(emptySelect.terminated, false);
    assert.strictEqual(generateQueryDocument({ statements: [emptySelect] }), 'ВЫБРАТЬ');
    assert.deepStrictEqual(validateQueryDocument(baseDocument), []);
  });

  test('бывшие отказы теперь разбираются: комментарии, пакеты, ПЕРВЫЕ, объединения, итоги, подзапросы, виртуальные таблицы', () => {
    const positive: readonly string[] = [
      'ВЫБРАТЬ А // комментарий\nИЗ Справочник.Т',
      '// комментарий\nВЫБРАТЬ А ИЗ Справочник.Т',
      'ВЫБРАТЬ А ПОМЕСТИТЬ Вт ИЗ Справочник.Т',
      'ВЫБРАТЬ ПЕРВЫЕ 10 А ИЗ Справочник.Т',
      'ВЫБРАТЬ А ИЗ Справочник.Т ОБЪЕДИНИТЬ ВЫБРАТЬ Б ИЗ Справочник.У',
      'ВЫБРАТЬ А ИЗ Справочник.Т ИТОГИ СУММА(А) ПО ОБЩИЕ',
      'ВЫБРАТЬ А ИЗ (ВЫБРАТЬ Б ИЗ Справочник.Т) КАК П',
      'ВЫБРАТЬ Т.А, У.А ИЗ Справочник.Т КАК Т, Справочник.У КАК У ГДЕ Т.А = У.А',
      'ВЫБРАТЬ А ИЗ РегистрНакопления.Остатки(&Дата) КАК О',
      'ВЫБРАТЬ А ПОМЕСТИТЬ Вт ИЗ Справочник.Т; ВЫБРАТЬ * ИЗ Вт; УНИЧТОЖИТЬ Вт;',
      'SELECT A INTO Temp FROM Catalog.T; SELECT * FROM Temp; DROP Temp',
      'SELECT TOP 10 A FROM Catalog.T',
      'SELECT A FROM Catalog.T UNION ALL SELECT B FROM Catalog.U',
    ];
    for (const source of positive) {
      const document = parseOk(source);
      assert.deepStrictEqual(validateQueryDocument(document), [], source);
      const generated = generateQueryDocument(document);
      assert.deepStrictEqual(parseOk(generated), document, source);
      assert.strictEqual(generateQueryDocument(parseOk(generated)), generated, source);
    }

    const packageDocument = parseOk(
      'ВЫБРАТЬ А ПОМЕСТИТЬ Вт ИЗ Справочник.Т; ВЫБРАТЬ * ИЗ Вт; УНИЧТОЖИТЬ Вт;'
    );
    assert.strictEqual(packageDocument.statements.length, 3);
    assert.strictEqual(packageDocument.statements[0].kind, 'select');
    assert.strictEqual(packageDocument.statements[2].kind, 'drop');
    assert.strictEqual(selectStatement(packageDocument, 0).into, 'Вт');
    assert.strictEqual(selectStatement(packageDocument, 1).terminated, true);
    assert.strictEqual(generateQueryDocument(packageDocument).endsWith(';'), true);
  });

  test('регресс: пакет с ВТ и комментариями разбирается, валидируется и генерируется', () => {
    const source = [
      '// шапка пакета',
      'ВЫБРАТЬ // выбор',
      '\tТ.Наименование КАК Наименование',
      'ПОМЕСТИТЬ Вт // имя ВТ',
      'ИЗ Справочник.Валюты КАК Т; // конец первой',
      '// перед второй',
      'ВЫБРАТЬ Вт.Наименование ИЗ Вт;',
      'УНИЧТОЖИТЬ // перед именем',
      '\tВт; // конец пакета',
    ].join('\n');
    const document = parseOk(source);
    assert.strictEqual(document.statements.length, 3);
    assert.strictEqual(selectStatement(document, 0).into, 'Вт');
    assert.strictEqual(selectStatement(document, 0).terminated, true);
    assert.strictEqual(selectStatement(document, 1).terminated, true);
    assert.strictEqual(document.statements[2].kind, 'drop');
    assert.strictEqual(document.statements[2].terminated, true);
    assert.deepStrictEqual(validateQueryDocument(document), []);

    const commentRaws = [
      '// шапка пакета',
      '// выбор',
      '// имя ВТ',
      '// конец первой',
      '// перед второй',
      '// перед именем',
      '// конец пакета',
    ];
    const generated = generateQueryDocument(document);
    let previous = -1;
    for (const raw of commentRaws) {
      const position = generated.indexOf(raw);
      assert.ok(position > previous, `${raw}\n${generated}`);
      previous = position;
    }
    const reparsed = parseOk(generated);
    assert.deepStrictEqual(reparsed, document);
    assert.strictEqual(generateQueryDocument(reparsed), generated);
  });

  test('в исходниках конструктора запросов нет старых отказов для поддержанных конструкций', () => {
    const root = path.resolve(__dirname, '../../../src');
    const files = [
      ...fs.readdirSync(path.join(root, 'domain/query')).map((name) => path.join(root, 'domain/query', name)),
      ...fs.readdirSync(path.join(root, 'infra/query')).map((name) => path.join(root, 'infra/query', name)),
    ];
    const forbidden = [
      'Временные таблицы (ПОМЕСТИТЬ) не поддерживаются',
      'Пакетные запросы не поддерживаются',
      'Комментарии в тексте запроса не поддерживаются',
      'Комментарии в выражении ',
      'Ограничение ПЕРВЫЕ не поддерживается',
      'Объединения запросов не поддерживаются',
      'Итоги (ИТОГИ) не поддерживаются',
      'Вложенные запросы не поддерживаются',
      'Виртуальные таблицы и табличные функции не поддерживаются',
    ];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf-8');
      for (const phrase of forbidden) {
        assert.ok(!content.includes(phrase), `${path.basename(file)}: найдено «${phrase}»`);
      }
    }
  });

  test('синтаксические ошибки разбора остаются явными invalid-ошибками', () => {
    const cases: readonly [string, string][] = [
      ['', 'пуст'],
      ['   \n', 'пуст'],
      ['ТЕКСТ', 'Ожидается'],
      ['ВЫБРАТЬ', 'Пустой список'],
      ['ВЫБРАТЬ "незакрытый ИЗ Т', 'Незакрытый'],
      ['ВЫБРАТЬ (А ИЗ Т', 'Несбалансированные'],
      ['ВЫБРАТЬ А) ИЗ Т', 'Несбалансированные'],
      ['ВЫБРАТЬ ИЗ Т', 'Пустой список'],
      ['ВЫБРАТЬ А,, Б ИЗ Т', 'Пустое поле'],
      ['ВЫБРАТЬ А, ИЗ Т', 'Пустое поле'],
      ['ВЫБРАТЬ А КАК ИЗ Т', 'псевдоним'],
      ['ВЫБРАТЬ А КАК 1 ИЗ Т', 'псевдоним'],
      ['ВЫБРАТЬ СУММА() ИЗ Т', 'СУММА'],
      ['ВЫБРАТЬ А ИЗ', 'источник'],
      ['ВЫБРАТЬ А ИЗ 1', 'таблицы'],
      ['ВЫБРАТЬ А ИЗ Т КАК', 'псевдоним'],
      ['ВЫБРАТЬ А ИЗ Т ЛЕВОЕ Т', 'соединении'],
      ['ВЫБРАТЬ А ИЗ Т ЛЕВОЕ СОЕДИНЕНИЕ', 'источник'],
      ['ВЫБРАТЬ А ИЗ Т ЛЕВОЕ СОЕДИНЕНИЕ У', 'ПО'],
      ['ВЫБРАТЬ А ИЗ Т ГДЕ', 'ГДЕ'],
      ['ВЫБРАТЬ А ИЗ Т СГРУППИРОВАТЬ А', 'ПО'],
      ['ВЫБРАТЬ А ИЗ Т СГРУППИРОВАТЬ ПО', 'группировки'],
      ['ВЫБРАТЬ А ИЗ Т ИМЕЮЩИЕ', 'ИМЕЮЩИЕ'],
      ['ВЫБРАТЬ А ИЗ Т УПОРЯДОЧИТЬ А', 'ПО'],
      ['ВЫБРАТЬ А ИЗ Т УПОРЯДОЧИТЬ ПО', 'сортировки'],
      ['ВЫБРАТЬ А ИЗ Т; ; ВЫБРАТЬ Б ИЗ У', 'Пустая инструкция'],
      ['ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт ИТОГИ СУММА(1) ПО ОБЩИЕ', 'ИТОГИ'],
      ['ВЫБРАТЬ 1 ИЗ Справочник.Т УПОРЯДОЧИТЬ ПО 1 ОБЪЕДИНИТЬ ВЫБРАТЬ 2', 'ОБЪЕДИНИТЬ'],
    ];
    for (const [source, expected] of cases) {
      const failed = parseFail(source);
      assert.strictEqual(failed.kind, 'invalid', source);
      assert.ok(failed.reason.includes(expected), `${source}: ${failed.reason}`);
    }
  });
});
