import * as assert from 'assert';
import type {
  QueryBinaryExpression,
  QueryBinaryOperator,
  QueryComment,
  QueryExpression,
  QueryExpressionList,
  QueryInExpression,
  QueryLiteralExpression,
  QueryNameExpression,
  QueryParameterExpression,
  QueryParenExpression,
  QuerySelectQuery,
  QuerySubqueryExpression,
  QueryUnaryExpression,
} from '../../domain/query/QueryModel';
import {
  formatQueryExpression,
  parseExpressionRange,
  type QueryExpressionParserHost,
} from '../../domain/query/QueryExpressionParser';
import { QuerySubqueryHost } from '../../domain/query/QuerySelectQueryParser';
import { tokenizeQueryStream } from '../../domain/query/QueryTokenizer';

function comment(kind: QueryComment['kind'], raw: string): QueryComment {
  return { kind, raw };
}

function nameExpr(...parts: string[]): QueryNameExpression {
  return { kind: 'name', parts };
}

function literalExpr(
  literalKind: QueryLiteralExpression['literalKind'],
  raw: string
): QueryLiteralExpression {
  return { kind: 'literal', literalKind, raw };
}

function paramExpr(name: string): QueryParameterExpression {
  return { kind: 'parameter', name };
}

function binaryExpr(
  operator: QueryBinaryOperator,
  left: QueryExpression,
  right: QueryExpression
): QueryBinaryExpression {
  return { kind: 'binary', operator, left, right };
}

function unaryExpr(
  operator: '+' | '-' | 'NOT',
  operand: QueryExpression
): QueryUnaryExpression {
  return { kind: 'unary', operator, operand };
}

function withComments<T extends QueryExpression>(expression: T, comments: readonly QueryComment[]): T {
  return { ...expression, comments };
}

function parseOk(source: string, host?: QueryExpressionParserHost): QueryExpression {
  const stream = tokenizeQueryStream(source);
  const result = parseExpressionRange(stream.tokens, 0, stream.tokens.length, host);
  if (!result.ok) {
    assert.fail(`Ожидался разбор выражения: ${source} (${result.reason})`);
  }
  return result.expression;
}

function parseFail(source: string, host?: QueryExpressionParserHost, expected?: string) {
  const stream = tokenizeQueryStream(source);
  const result = parseExpressionRange(stream.tokens, 0, stream.tokens.length, host);
  if (result.ok) {
    assert.fail(`Ожидалось отклонение выражения: ${source}`);
  }
  if (expected !== undefined) {
    assert.ok(result.reason.includes(expected), `${source}: ${result.reason}`);
  }
  return result;
}

function assertRoundtrip(expression: QueryExpression, host?: QueryExpressionParserHost): void {
  const text = formatQueryExpression(expression);
  const reparsed = parseOk(text, host);
  assert.deepStrictEqual(reparsed, expression);
  assert.strictEqual(formatQueryExpression(reparsed), text);
}

function asSubquery(expression: QueryExpression): QuerySubqueryExpression {
  if (expression.kind !== 'subquery') {
    assert.fail(`ожидался подзапрос, получено ${expression.kind}`);
  }
  return expression;
}

function asParen(expression: QueryExpression): QueryParenExpression {
  if (expression.kind !== 'paren') {
    assert.fail(`ожидалась скобка, получено ${expression.kind}`);
  }
  return expression;
}

function asIn(expression: QueryExpression): QueryInExpression {
  if (expression.kind !== 'in') {
    assert.fail(`ожидался оператор В, получено ${expression.kind}`);
  }
  return expression;
}

function asQueryTarget(target: QueryExpressionList | QuerySelectQuery): QuerySelectQuery {
  if (!('head' in target)) {
    assert.fail('ожидался подзапрос, получен список');
  }
  return target;
}

function createQuery(headComments?: readonly QueryComment[]): QuerySelectQuery {
  const head = {
    distinct: false,
    select: [{ expression: literalExpr('number', '1') }],
    from: null,
    groupBy: [],
    ...(headComments === undefined ? {} : { comments: headComments }),
  };
  return {
    head,
    unions: [],
    orderBy: [],
    autoOrder: false,
  };
}

type SubqueryHostOptions =
  | { readonly failReason: string }
  | { readonly nextOffset: number };

/**
 * Заглушка нужна только для граничных сценариев, которые реальный
 * QuerySubqueryHost не воспроизводит: отказ хоста и некорректный next.
 * Успешные подзапросы проверяются настоящим QuerySubqueryHost.
 */
function createSubqueryHost(options: SubqueryHostOptions): QueryExpressionParserHost {
  return {
    parseSubquery(_tokens, openParenIndex) {
      if ('failReason' in options) {
        return { ok: false, reason: options.failReason };
      }
      return { ok: true, value: createQuery(), next: openParenIndex + options.nextOffset };
    },
  };
}

suite('Конструктор запросов 1С: AST и разбор выражений (#328)', () => {
  test('литералы, параметры, имена и комментарии к ним', () => {
    assert.deepStrictEqual(parseOk('"текст ""с"""'), literalExpr('string', '"текст ""с"""'));
    assert.deepStrictEqual(parseOk("'дата'"), literalExpr('string', "'дата'"));
    assert.deepStrictEqual(parseOk('1.5'), literalExpr('number', '1.5'));
    assert.deepStrictEqual(parseOk('1'), literalExpr('number', '1'));
    assert.deepStrictEqual(parseOk('ИСТИНА'), literalExpr('boolean', 'ИСТИНА'));
    assert.deepStrictEqual(parseOk('true'), literalExpr('boolean', 'true'));
    assert.deepStrictEqual(parseOk('ЛОЖЬ'), literalExpr('boolean', 'ЛОЖЬ'));
    assert.deepStrictEqual(parseOk('FALSE'), literalExpr('boolean', 'FALSE'));
    assert.deepStrictEqual(parseOk('NULL'), literalExpr('null', 'NULL'));
    assert.deepStrictEqual(parseOk('null'), literalExpr('null', 'null'));
    assert.deepStrictEqual(parseOk('&Параметр'), paramExpr('Параметр'));
    assert.deepStrictEqual(parseOk('&param'), paramExpr('param'));
    assert.deepStrictEqual(parseOk('А'), nameExpr('А'));
    assert.deepStrictEqual(parseOk('Т.Поле'), nameExpr('Т', 'Поле'));
    assert.deepStrictEqual(parseOk('Справочник.Номенклатура'), nameExpr('Справочник', 'Номенклатура'));
    assert.deepStrictEqual(parseOk('Т.Левое.Из'), nameExpr('Т', 'Левое', 'Из'));
    assert.deepStrictEqual(parseOk('СУММА'), nameExpr('СУММА'));
    assert.deepStrictEqual(parseOk('(1)'), {
      kind: 'paren',
      expression: literalExpr('number', '1'),
    });
    assert.deepStrictEqual(parseOk('// блок\n А'), withComments(nameExpr('А'), [comment('line', '// блок')]));
    assert.deepStrictEqual(parseOk('// строка\nА'), withComments(nameExpr('А'), [comment('line', '// строка')]));
    assert.deepStrictEqual(parseOk('//c\n 1'), withComments(literalExpr('number', '1'), [comment('line', '//c')]));
    assert.deepStrictEqual(parseOk('//c\n &П'), withComments(paramExpr('П'), [comment('line', '//c')]));

    const qualifiedComments = parseOk('Т //a\n . //b\n Поле');
    assert.deepStrictEqual(
      qualifiedComments,
      withComments(nameExpr('Т', 'Поле'), [comment('line', '//a'), comment('line', '//b')])
    );
    assertRoundtrip(qualifiedComments);

    parseFail('"незакрыта', undefined, 'Незакрытый');
    parseFail('А + "незакрыта', undefined, 'Незакрытый');
  });

  test('унарные операторы, приоритеты И/ИЛИ/НЕ и арифметика', () => {
    const cases: readonly [string, QueryExpression][] = [
      ['- А', unaryExpr('-', nameExpr('А'))],
      ['+ А', unaryExpr('+', nameExpr('А'))],
      ['++А', unaryExpr('+', unaryExpr('+', nameExpr('А')))],
      ['NOT A = 1', unaryExpr('NOT', binaryExpr('=', nameExpr('A'), literalExpr('number', '1')))],
      ['НЕ А И Б', binaryExpr('AND', unaryExpr('NOT', nameExpr('А')), nameExpr('Б'))],
      [
        'А ИЛИ Б И Г',
        binaryExpr('OR', nameExpr('А'), binaryExpr('AND', nameExpr('Б'), nameExpr('Г'))),
      ],
      [
        'А И Б ИЛИ Г',
        binaryExpr('OR', binaryExpr('AND', nameExpr('А'), nameExpr('Б')), nameExpr('Г')),
      ],
      [
        'А И Б И Г',
        binaryExpr('AND', binaryExpr('AND', nameExpr('А'), nameExpr('Б')), nameExpr('Г')),
      ],
      [
        'А + Б * Г',
        binaryExpr('+', nameExpr('А'), binaryExpr('*', nameExpr('Б'), nameExpr('Г'))),
      ],
      [
        'А + Б - Г',
        binaryExpr('-', binaryExpr('+', nameExpr('А'), nameExpr('Б')), nameExpr('Г')),
      ],
      [
        'А * Б / Г % Д',
        binaryExpr(
          '%',
          binaryExpr('/', binaryExpr('*', nameExpr('А'), nameExpr('Б')), nameExpr('Г')),
          nameExpr('Д')
        ),
      ],
      ['А + - Б', binaryExpr('+', nameExpr('А'), unaryExpr('-', nameExpr('Б')))],
      ['А + + Б', binaryExpr('+', nameExpr('А'), unaryExpr('+', nameExpr('Б')))],
      ['+ + А', unaryExpr('+', unaryExpr('+', nameExpr('А')))],
    ];
    for (const [source, expected] of cases) {
      const expression = parseOk(source);
      assert.deepStrictEqual(expression, expected, source);
      assertRoundtrip(expression);
    }
  });

  test('сравнения, МЕЖДУ, В, ПОДОБНО, ЕСТЬ NULL и вложенные скобки', () => {
    assert.deepStrictEqual(
      parseOk('Т.А = 1'),
      binaryExpr('=', nameExpr('Т', 'А'), literalExpr('number', '1'))
    );
    assert.deepStrictEqual(
      parseOk('Т.А <> 1'),
      binaryExpr('<>', nameExpr('Т', 'А'), literalExpr('number', '1'))
    );
    assert.deepStrictEqual(
      parseOk('Т.А != 1'),
      binaryExpr('<>', nameExpr('Т', 'А'), literalExpr('number', '1'))
    );
    for (const operator of ['<', '<=', '>', '>='] as const) {
      assert.deepStrictEqual(
        parseOk(`Т.А ${operator} 1`),
        binaryExpr(operator, nameExpr('Т', 'А'), literalExpr('number', '1'))
      );
    }

    const between = parseOk('Т.А МЕЖДУ 1 И 2');
    assert.deepStrictEqual(between, {
      kind: 'between',
      value: nameExpr('Т', 'А'),
      low: literalExpr('number', '1'),
      high: literalExpr('number', '2'),
      negated: false,
    });
    assertRoundtrip(between);
    const notBetween = parseOk('Т.А НЕ МЕЖДУ 1 И 2');
    assert.deepStrictEqual(notBetween, {
      kind: 'between',
      value: nameExpr('Т', 'А'),
      low: literalExpr('number', '1'),
      high: literalExpr('number', '2'),
      negated: true,
    });
    assertRoundtrip(notBetween);

    const inList = parseOk('Т.А В (&Список)');
    assert.deepStrictEqual(inList, {
      kind: 'in',
      value: nameExpr('Т', 'А'),
      target: { items: [paramExpr('Список')] },
      hierarchy: false,
      negated: false,
    });
    assertRoundtrip(inList);
    const notInList = parseOk('Т.А НЕ В (1, 2)');
    assert.deepStrictEqual(notInList, {
      kind: 'in',
      value: nameExpr('Т', 'А'),
      target: { items: [literalExpr('number', '1'), literalExpr('number', '2')] },
      hierarchy: false,
      negated: true,
    });
    assertRoundtrip(notInList);
    const inHierarchy = parseOk('Т.А В ИЕРАРХИИ (&Группа)');
    assert.deepStrictEqual(inHierarchy, {
      kind: 'in',
      value: nameExpr('Т', 'А'),
      target: { items: [paramExpr('Группа')] },
      hierarchy: true,
      negated: false,
    });
    assertRoundtrip(inHierarchy);
    const englishIn = parseOk('Т.А IN HIERARCHY (&Group)');
    assert.deepStrictEqual(englishIn, {
      kind: 'in',
      value: nameExpr('Т', 'А'),
      target: { items: [paramExpr('Group')] },
      hierarchy: true,
      negated: false,
    });
    const englishNotIn = parseOk('Т.А NOT IN HIERARCHY (&Group)');
    assert.deepStrictEqual(englishNotIn, {
      kind: 'in',
      value: nameExpr('Т', 'А'),
      target: { items: [paramExpr('Group')] },
      hierarchy: true,
      negated: true,
    });
    const inNameList = parseOk('Т.А В ИЕРАРХИИ (Справочник.Номенклатура)');
    assert.deepStrictEqual(inNameList, {
      kind: 'in',
      value: nameExpr('Т', 'А'),
      target: { items: [nameExpr('Справочник', 'Номенклатура')] },
      hierarchy: true,
      negated: false,
    });

    const like = parseOk('Т.А ПОДОБНО "%abc%"');
    assert.deepStrictEqual(like, {
      kind: 'like',
      value: nameExpr('Т', 'А'),
      pattern: literalExpr('string', '"%abc%"'),
      negated: false,
    });
    assertRoundtrip(like);
    const notLike = parseOk('Т.А НЕ ПОДОБНО &Шаблон');
    assert.deepStrictEqual(notLike, {
      kind: 'like',
      value: nameExpr('Т', 'А'),
      pattern: paramExpr('Шаблон'),
      negated: true,
    });
    assertRoundtrip(notLike);

    const isNull = parseOk('Т.А ЕСТЬ NULL');
    assert.deepStrictEqual(isNull, {
      kind: 'isNull',
      value: nameExpr('Т', 'А'),
      negated: false,
    });
    assertRoundtrip(isNull);
    const isNotNull = parseOk('Т.А ЕСТЬ НЕ NULL');
    assert.deepStrictEqual(isNotNull, {
      kind: 'isNull',
      value: nameExpr('Т', 'А'),
      negated: true,
    });
    assertRoundtrip(isNotNull);
    const englishIsNotNull = parseOk('Т.А IS NOT NULL');
    assert.deepStrictEqual(englishIsNotNull, {
      kind: 'isNull',
      value: nameExpr('Т', 'А'),
      negated: true,
    });

    const grouped = parseOk('Т.А = 1 И (Т.Б = 2 ИЛИ Т.В = 3)');
    assert.deepStrictEqual(
      grouped,
      binaryExpr(
        'AND',
        binaryExpr('=', nameExpr('Т', 'А'), literalExpr('number', '1')),
        {
          kind: 'paren',
          expression: binaryExpr(
            'OR',
            binaryExpr('=', nameExpr('Т', 'Б'), literalExpr('number', '2')),
            binaryExpr('=', nameExpr('Т', 'В'), literalExpr('number', '3'))
          ),
        }
      )
    );
    assertRoundtrip(grouped);
    assert.deepStrictEqual(
      parseOk('А + 1 = Б * 2'),
      binaryExpr(
        '=',
        binaryExpr('+', nameExpr('А'), literalExpr('number', '1')),
        binaryExpr('*', nameExpr('Б'), literalExpr('number', '2'))
      )
    );
    assertRoundtrip(parseOk('Т.А В (1) И Т.Б ЕСТЬ NULL'));
  });

  test('вызовы функций, агрегаты, ВЫРАЗИТЬ и ВЫБОР', () => {
    assert.deepStrictEqual(parseOk('Ф()'), {
      kind: 'call',
      name: 'Ф',
      distinct: false,
      star: false,
      arguments: [],
    });
    assert.deepStrictEqual(parseOk('Ф(А, Б)'), {
      kind: 'call',
      name: 'Ф',
      distinct: false,
      star: false,
      arguments: [nameExpr('А'), nameExpr('Б')],
    });
    assert.deepStrictEqual(parseOk('ЕСТЬNULL(Т.А, 0)'), {
      kind: 'call',
      name: 'ЕСТЬNULL',
      distinct: false,
      star: false,
      arguments: [nameExpr('Т', 'А'), literalExpr('number', '0')],
    });
    assert.deepStrictEqual(parseOk('ISNULL(T.A, 0)'), {
      kind: 'call',
      name: 'ЕСТЬNULL',
      distinct: false,
      star: false,
      arguments: [nameExpr('T', 'A'), literalExpr('number', '0')],
    });
    assert.deepStrictEqual(parseOk('Ф(Г(А))'), {
      kind: 'call',
      name: 'Ф',
      distinct: false,
      star: false,
      arguments: [
        {
          kind: 'call',
          name: 'Г',
          distinct: false,
          star: false,
          arguments: [nameExpr('А')],
        },
      ],
    });
    assert.deepStrictEqual(parseOk('КОЛИЧЕСТВО(*)'), {
      kind: 'call',
      name: 'КОЛИЧЕСТВО',
      distinct: false,
      star: true,
      arguments: [],
    });
    assert.deepStrictEqual(parseOk('COUNT(*)'), {
      kind: 'call',
      name: 'КОЛИЧЕСТВО',
      distinct: false,
      star: true,
      arguments: [],
    });
    assert.deepStrictEqual(parseOk('КОЛИЧЕСТВО(Т.А)'), {
      kind: 'call',
      name: 'КОЛИЧЕСТВО',
      distinct: false,
      star: false,
      arguments: [nameExpr('Т', 'А')],
    });
    assert.deepStrictEqual(parseOk('СУММА(РАЗЛИЧНЫЕ Т.А)'), {
      kind: 'call',
      name: 'СУММА',
      distinct: true,
      star: false,
      arguments: [nameExpr('Т', 'А')],
    });
    assert.deepStrictEqual(parseOk('SUM(DISTINCT T.A)'), {
      kind: 'call',
      name: 'СУММА',
      distinct: true,
      star: false,
      arguments: [nameExpr('T', 'A')],
    });
    assert.deepStrictEqual(
      parseOk('СУММА(Т.Цена) + 1'),
      binaryExpr(
        '+',
        { kind: 'call', name: 'СУММА', distinct: false, star: false, arguments: [nameExpr('Т', 'Цена')] },
        literalExpr('number', '1')
      )
    );
    assert.deepStrictEqual(
      parseOk('СУММА + 1'),
      binaryExpr('+', nameExpr('СУММА'), literalExpr('number', '1'))
    );

    const castString = parseOk('ВЫРАЗИТЬ(Т.А КАК СТРОКА(10))');
    assert.deepStrictEqual(castString, {
      kind: 'cast',
      value: nameExpr('Т', 'А'),
      type: { parts: ['СТРОКА'], parameters: ['10'] },
    });
    assertRoundtrip(castString);
    const castNumber = parseOk('ВЫРАЗИТЬ(Т.А КАК ЧИСЛО(15, 2))');
    assert.deepStrictEqual(castNumber, {
      kind: 'cast',
      value: nameExpr('Т', 'А'),
      type: { parts: ['ЧИСЛО'], parameters: ['15', '2'] },
    });
    assertRoundtrip(castNumber);
    const castEnglish = parseOk('CAST(T.A AS Catalog.Nomenclature)');
    assert.deepStrictEqual(castEnglish, {
      kind: 'cast',
      value: nameExpr('T', 'A'),
      type: { parts: ['Catalog', 'Nomenclature'] },
    });
    assertRoundtrip(castEnglish);
    const castWordParam = parseOk('ВЫРАЗИТЬ(Т.А КАК ТИП(СТРОКА))');
    assert.deepStrictEqual(castWordParam, {
      kind: 'cast',
      value: nameExpr('Т', 'А'),
      type: { parts: ['ТИП'], parameters: ['СТРОКА'] },
    });
    assertRoundtrip(castWordParam);
    const castExpression = parseOk('ВЫРАЗИТЬ(Т.А + 1 КАК СТРОКА)');
    assert.deepStrictEqual(castExpression, {
      kind: 'cast',
      value: binaryExpr('+', nameExpr('Т', 'А'), literalExpr('number', '1')),
      type: { parts: ['СТРОКА'] },
    });
    assertRoundtrip(castExpression);

    const caseWithElse = parseOk('ВЫБОР КОГДА Т.А = 1 ТОГДА "Да" ИНАЧЕ "Нет" КОНЕЦ');
    assert.deepStrictEqual(caseWithElse, {
      kind: 'case',
      branches: [
        {
          when: binaryExpr('=', nameExpr('Т', 'А'), literalExpr('number', '1')),
          then: literalExpr('string', '"Да"'),
        },
      ],
      otherwise: literalExpr('string', '"Нет"'),
    });
    assertRoundtrip(caseWithElse);
    const caseWithOperand = parseOk('CASE T.A WHEN 1 THEN "Да" WHEN 2 THEN "Два" END');
    assert.deepStrictEqual(caseWithOperand, {
      kind: 'case',
      operand: nameExpr('T', 'A'),
      branches: [
        { when: literalExpr('number', '1'), then: literalExpr('string', '"Да"') },
        { when: literalExpr('number', '2'), then: literalExpr('string', '"Два"') },
      ],
    });
    assertRoundtrip(caseWithOperand);
    const caseSimple = parseOk('ВЫБОР КОГДА Т.А = 1 ТОГДА "Да" КОНЕЦ');
    assert.deepStrictEqual(caseSimple, {
      kind: 'case',
      branches: [
        {
          when: binaryExpr('=', nameExpr('Т', 'А'), literalExpr('number', '1')),
          then: literalExpr('string', '"Да"'),
        },
      ],
    });
    assertRoundtrip(caseSimple);
  });

  test('позитивные выражения прежнего корпуса разбираются и проходят roundtrip', () => {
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
      assertRoundtrip(parseOk(expression));
    }
  });

  test('негативные выражения прежнего корпуса отклоняются с причиной', () => {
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
      'ВЫРАЗИТЬ(Т.А КАК',
      'ВЫРАЗИТЬ(Т.А КАК Справочник.',
      'ВЫРАЗИТЬ(Т.А КАК СТРОКА(',
      'ВЫРАЗИТЬ(Т.А КАК СТРОКА(10,',
      'ВЫРАЗИТЬ(Т.А КАК СТРОКА(10 Б))',
      'ВЫРАЗИТЬ(Т.А КАК СТРОКА Б)',
      'ВЫРАЗИТЬ(А КАК ТИП',
      '-',
      'НЕ',
      'А =',
      'А ПОДОБНО',
      'Ф(',
      'КОЛИЧЕСТВО(',
      'КОЛИЧЕСТВО(*',
      'СУММА(РАЗЛИЧНЫЕ',
      'Т.А В (',
      'Т.А В (1 2)',
      '(А Б)',
      '(',
    ];
    for (const expression of badExpressions) {
      const failed = parseFail(expression);
      assert.ok(failed.reason.length > 0, expression);
      assert.ok(!failed.reason.includes('не реализовано'), expression);
    }
  });

  test('границы диапазона и пустой ввод', () => {
    const tokens = tokenizeQueryStream('А + Б').tokens;
    assert.deepStrictEqual(parseExpressionRange([], 0, 0), {
      ok: false,
      reason: 'Пустое выражение.',
    });
    assert.deepStrictEqual(parseExpressionRange(tokens, 1, 1), {
      ok: false,
      reason: 'Пустое выражение.',
    });
    assert.deepStrictEqual(parseExpressionRange(tokens, -1, 1), {
      ok: false,
      reason: 'Некорректный диапазон выражения.',
    });
    assert.deepStrictEqual(parseExpressionRange(tokens, 0, tokens.length + 1), {
      ok: false,
      reason: 'Некорректный диапазон выражения.',
    });
    assert.deepStrictEqual(parseExpressionRange(tokens, 2, 1), {
      ok: false,
      reason: 'Некорректный диапазон выражения.',
    });
    assert.deepStrictEqual(parseExpressionRange(tokens, 0, 1), {
      ok: true,
      expression: nameExpr('А'),
    });
  });

  test('комментарии внутри выражений сохраняются в AST и при форматировании', () => {
    const rootComments = parseOk('// блок\n // строка\nА + 1');
    assert.deepStrictEqual(
      rootComments,
      binaryExpr(
        '+',
        withComments(nameExpr('А'), [comment('line', '// блок'), comment('line', '// строка')]),
        literalExpr('number', '1')
      )
    );
    assertRoundtrip(rootComments);

    const operatorComments = parseOk('А // до +\n + // после +\n Б');
    assert.deepStrictEqual(
      operatorComments,
      binaryExpr(
        '+',
        nameExpr('А'),
        withComments(nameExpr('Б'), [comment('line', '// до +'), comment('line', '// после +')])
      )
    );
    assertRoundtrip(operatorComments);

    const compositePrepend = parseOk('А + //c\n Б * Г');
    assert.deepStrictEqual(
      compositePrepend,
      binaryExpr(
        '+',
        nameExpr('А'),
        binaryExpr('*', withComments(nameExpr('Б'), [comment('line', '//c')]), nameExpr('Г'))
      )
    );
    assertRoundtrip(compositePrepend);

    const functionComments = parseOk('Ф(//c0\n А + Б)');
    assert.deepStrictEqual(functionComments, {
      kind: 'call',
      name: 'Ф',
      distinct: false,
      star: false,
      arguments: [
        binaryExpr('+', withComments(nameExpr('А'), [comment('line', '//c0')]), nameExpr('Б')),
      ],
    });
    assertRoundtrip(functionComments);

    const commaPrepend = parseOk(
      'Ф(0 //b\n, А МЕЖДУ 1 И 2, 0 //i\n, Б В (1), 0 //l\n, Г ПОДОБНО "%", 0 //n\n, Д ЕСТЬ NULL)'
    );
    assert.deepStrictEqual(commaPrepend, {
      kind: 'call',
      name: 'Ф',
      distinct: false,
      star: false,
      arguments: [
        literalExpr('number', '0'),
        {
          kind: 'between',
          value: withComments(nameExpr('А'), [comment('line', '//b')]),
          low: literalExpr('number', '1'),
          high: literalExpr('number', '2'),
          negated: false,
        },
        literalExpr('number', '0'),
        {
          kind: 'in',
          value: withComments(nameExpr('Б'), [comment('line', '//i')]),
          target: { items: [literalExpr('number', '1')] },
          hierarchy: false,
          negated: false,
        },
        literalExpr('number', '0'),
        {
          kind: 'like',
          value: withComments(nameExpr('Г'), [comment('line', '//l')]),
          pattern: literalExpr('string', '"%"'),
          negated: false,
        },
        literalExpr('number', '0'),
        {
          kind: 'isNull',
          value: withComments(nameExpr('Д'), [comment('line', '//n')]),
          negated: false,
        },
      ],
    });
    assertRoundtrip(commaPrepend);

    const closeComment = parseOk('Ф(А, Б //close\n)');
    assert.deepStrictEqual(closeComment, {
      kind: 'call',
      name: 'Ф',
      distinct: false,
      star: false,
      arguments: [nameExpr('А'), withComments(nameExpr('Б'), [comment('line', '//close')])],
    });
    assertRoundtrip(closeComment);

    const aggregateComments = parseOk('СУММА //open\n (РАЗЛИЧНЫЕ //dist\n Т.А //close\n)');
    assert.deepStrictEqual(aggregateComments, {
      kind: 'call',
      name: 'СУММА',
      distinct: true,
      star: false,
      arguments: [
        withComments(nameExpr('Т', 'А'), [
          comment('line', '//open'),
          comment('line', '//dist'),
          comment('line', '//close'),
        ]),
      ],
    });
    assertRoundtrip(aggregateComments);

    const emptyCallComment = parseOk('Ф(//c\n)');
    assert.deepStrictEqual(emptyCallComment, {
      kind: 'call',
      name: 'Ф',
      distinct: false,
      star: false,
      arguments: [],
      comments: [comment('line', '//c')],
    });
    assertRoundtrip(emptyCallComment);

    const starComment = parseOk('КОЛИЧЕСТВО(//c\n *)');
    assert.deepStrictEqual(starComment, {
      kind: 'call',
      name: 'КОЛИЧЕСТВО',
      distinct: false,
      star: true,
      arguments: [],
      comments: [comment('line', '//c')],
    });
    assertRoundtrip(starComment);

    const castComments = parseOk('ВЫРАЗИТЬ //open\n (//val\n А + 1 КАК //type\n СТРОКА //close\n)');
    assert.deepStrictEqual(castComments, {
      kind: 'cast',
      value: binaryExpr(
        '+',
        withComments(nameExpr('А'), [comment('line', '//open'), comment('line', '//val')]),
        literalExpr('number', '1')
      ),
      type: { parts: ['СТРОКА'], comments: [comment('line', '//type'), comment('line', '//close')] },
    });
    assertRoundtrip(castComments);

    const castAsComment = parseOk('ВЫРАЗИТЬ(А //k\n КАК СТРОКА)');
    assert.deepStrictEqual(castAsComment, {
      kind: 'cast',
      value: nameExpr('А'),
      type: { parts: ['СТРОКА'], comments: [comment('line', '//k')] },
    });
    assertRoundtrip(castAsComment);

    const castCloseComment = parseOk('ВЫРАЗИТЬ(А КАК СТРОКА //c\n)');
    assert.deepStrictEqual(castCloseComment, {
      kind: 'cast',
      value: nameExpr('А'),
      type: { parts: ['СТРОКА'], comments: [comment('line', '//c')] },
    });
    assertRoundtrip(castCloseComment);

    const inCloseComment = parseOk('А В (1 //c\n)');
    assert.deepStrictEqual(inCloseComment, {
      kind: 'in',
      value: nameExpr('А'),
      target: { items: [withComments(literalExpr('number', '1'), [comment('line', '//c')])] },
      hierarchy: false,
      negated: false,
    });
    assertRoundtrip(inCloseComment);

    const isNullComments = parseOk('А //c1\n ЕСТЬ //c2\n НЕ //c3\n NULL');
    assert.deepStrictEqual(isNullComments, {
      kind: 'isNull',
      value: withComments(nameExpr('А'), [
        comment('line', '//c1'),
        comment('line', '//c2'),
        comment('line', '//c3'),
      ]),
      negated: true,
    });
    assertRoundtrip(isNullComments);

    const typeComments = parseOk(
      'ВЫРАЗИТЬ(А КАК //t\n Справочник //dot\n . //part\n Номенклатура //params\n (//p1\n 10 //p2\n , 2 //p3\n) //close\n)'
    );
    assert.deepStrictEqual(typeComments, {
      kind: 'cast',
      value: nameExpr('А'),
      type: {
        parts: ['Справочник', 'Номенклатура'],
        parameters: ['10', '2'],
        comments: [
          comment('line', '//t'),
          comment('line', '//dot'),
          comment('line', '//part'),
          comment('line', '//params'),
          comment('line', '//p1'),
          comment('line', '//p2'),
          comment('line', '//p3'),
          comment('line', '//close'),
        ],
      },
    });
    assertRoundtrip(typeComments);

    const caseLeadAndBranch = parseOk('//lead\n ВЫБОР //br\n КОГДА А = 1 ТОГДА 1 ИНАЧЕ 2 КОНЕЦ');
    assert.deepStrictEqual(caseLeadAndBranch, {
      kind: 'case',
      comments: [comment('line', '//lead')],
      branches: [
        {
          when: binaryExpr('=', nameExpr('А'), literalExpr('number', '1')),
          then: literalExpr('number', '1'),
          comments: [comment('line', '//br')],
        },
      ],
      otherwise: literalExpr('number', '2'),
    });
    assertRoundtrip(caseLeadAndBranch);

    const caseOperandAndThen = parseOk('ВЫБОР //op\n Т.А КОГДА //w\n 1 //th\n ТОГДА //then\n 2 КОНЕЦ');
    assert.deepStrictEqual(caseOperandAndThen, {
      kind: 'case',
      operand: withComments(nameExpr('Т', 'А'), [comment('line', '//op')]),
      branches: [
        {
          when: withComments(literalExpr('number', '1'), [comment('line', '//w')]),
          then: withComments(literalExpr('number', '2'), [comment('line', '//th'), comment('line', '//then')]),
        },
      ],
    });
    assertRoundtrip(caseOperandAndThen);

    const caseElse = parseOk('ВЫБОР КОГДА А = 1 ТОГДА 1 //el\n ИНАЧЕ //oth\n 2 КОНЕЦ');
    assert.deepStrictEqual(caseElse, {
      kind: 'case',
      branches: [
        {
          when: binaryExpr('=', nameExpr('А'), literalExpr('number', '1')),
          then: literalExpr('number', '1'),
        },
      ],
      otherwise: withComments(literalExpr('number', '2'), [comment('line', '//el'), comment('line', '//oth')]),
    });
    assertRoundtrip(caseElse);

    const trailingCases: readonly [string, QueryExpression][] = [
      [
        '(А + Б //c\n)',
        {
          kind: 'paren',
          expression: binaryExpr('+', nameExpr('А'), withComments(nameExpr('Б'), [comment('line', '//c')])),
        },
      ],
      [
        '(А МЕЖДУ 1 И 2 //c\n)',
        {
          kind: 'paren',
          expression: {
            kind: 'between',
            value: nameExpr('А'),
            low: literalExpr('number', '1'),
            high: withComments(literalExpr('number', '2'), [comment('line', '//c')]),
            negated: false,
          },
        },
      ],
      [
        '(А В (1, 2) //c\n)',
        {
          kind: 'paren',
          expression: {
            kind: 'in',
            value: nameExpr('А'),
            target: {
              items: [literalExpr('number', '1'), withComments(literalExpr('number', '2'), [comment('line', '//c')])],
            },
            hierarchy: false,
            negated: false,
          },
        },
      ],
      [
        '(А ПОДОБНО "%" //c\n)',
        {
          kind: 'paren',
          expression: {
            kind: 'like',
            value: nameExpr('А'),
            pattern: withComments(literalExpr('string', '"%"'), [comment('line', '//c')]),
            negated: false,
          },
        },
      ],
      [
        '(А ЕСТЬ NULL //c\n)',
        {
          kind: 'paren',
          expression: {
            kind: 'isNull',
            value: withComments(nameExpr('А'), [comment('line', '//c')]),
            negated: false,
          },
        },
      ],
      [
        '(ВЫРАЗИТЬ(А КАК СТРОКА) //c\n)',
        {
          kind: 'paren',
          expression: {
            kind: 'cast',
            value: nameExpr('А'),
            type: { parts: ['СТРОКА'], comments: [comment('line', '//c')] },
          },
        },
      ],
      [
        '(НЕ А //c\n)',
        {
          kind: 'paren',
          expression: unaryExpr('NOT', withComments(nameExpr('А'), [comment('line', '//c')])),
        },
      ],
      [
        '(Ф(А) //c\n)',
        {
          kind: 'paren',
          expression: {
            kind: 'call',
            name: 'Ф',
            distinct: false,
            star: false,
            arguments: [withComments(nameExpr('А'), [comment('line', '//c')])],
          },
        },
      ],
      [
        '(Ф() //c\n)',
        {
          kind: 'paren',
          expression: {
            kind: 'call',
            name: 'Ф',
            distinct: false,
            star: false,
            arguments: [],
            comments: [comment('line', '//c')],
          },
        },
      ],
      [
        '((А) //c\n)',
        {
          kind: 'paren',
          expression: {
            kind: 'paren',
            expression: withComments(nameExpr('А'), [comment('line', '//c')]),
          },
        },
      ],
      [
        '(//x\n А //c\n)',
        {
          kind: 'paren',
          expression: withComments(nameExpr('А'), [comment('line', '//x'), comment('line', '//c')]),
        },
      ],
      [
        '(ВЫБОР КОГДА А = 1 ТОГДА 1 //c\n КОНЕЦ)',
        {
          kind: 'paren',
          expression: {
            kind: 'case',
            branches: [
              {
                when: binaryExpr('=', nameExpr('А'), literalExpr('number', '1')),
                then: withComments(literalExpr('number', '1'), [comment('line', '//c')]),
              },
            ],
          },
        },
      ],
      [
        '(ВЫБОР КОГДА А = 1 ТОГДА 1 ИНАЧЕ 2 //c\n КОНЕЦ)',
        {
          kind: 'paren',
          expression: {
            kind: 'case',
            branches: [
              {
                when: binaryExpr('=', nameExpr('А'), literalExpr('number', '1')),
                then: literalExpr('number', '1'),
              },
            ],
            otherwise: withComments(literalExpr('number', '2'), [comment('line', '//c')]),
          },
        },
      ],
      [
        '(ВЫБОР КОГДА А = 1 ТОГДА 1 КОНЕЦ //c\n)',
        {
          kind: 'paren',
          expression: {
            kind: 'case',
            branches: [
              {
                when: binaryExpr('=', nameExpr('А'), literalExpr('number', '1')),
                then: withComments(literalExpr('number', '1'), [comment('line', '//c')]),
              },
            ],
          },
        },
      ],
      [
        '(ВЫБОР КОГДА А = 1 ТОГДА 1 ИНАЧЕ 2 КОНЕЦ //c\n)',
        {
          kind: 'paren',
          expression: {
            kind: 'case',
            branches: [
              {
                when: binaryExpr('=', nameExpr('А'), literalExpr('number', '1')),
                then: literalExpr('number', '1'),
              },
            ],
            otherwise: withComments(literalExpr('number', '2'), [comment('line', '//c')]),
          },
        },
      ],
    ];
    for (const [source, expected] of trailingCases) {
      const expression = parseOk(source);
      assert.deepStrictEqual(expression, expected, source);
      assertRoundtrip(expression);
    }
  });

  test('подзапросы разбираются через хост, комментарии и ошибки хоста обрабатываются', () => {
    const host = new QuerySubqueryHost();
    const tableQuery = (field: string, table: string): QuerySelectQuery => ({
      head: {
        distinct: false,
        select: [{ expression: nameExpr(field) }],
        from: { source: { kind: 'table', table }, joins: [] },
        groupBy: [],
      },
      unions: [],
      orderBy: [],
      autoOrder: false,
    });
    assert.deepStrictEqual(parseOk('(ВЫБРАТЬ А ИЗ Т)', host), {
      kind: 'subquery',
      query: tableQuery('А', 'Т'),
    });
    assert.deepStrictEqual(parseOk('(SELECT A FROM T)', host), {
      kind: 'subquery',
      query: tableQuery('A', 'T'),
    });
    assertRoundtrip(parseOk('(ВЫБРАТЬ А ИЗ Т)', host), host);

    let called = false;
    const ignoringHost: QueryExpressionParserHost = {
      parseSubquery() {
        called = true;
        return { ok: false, reason: 'не должен вызываться' };
      },
    };
    assert.deepStrictEqual(parseOk('(А + 1)', ignoringHost), {
      kind: 'paren',
      expression: binaryExpr('+', nameExpr('А'), literalExpr('number', '1')),
    });
    assert.strictEqual(called, false);

    const withComment = parseOk('//c\n (ВЫБРАТЬ А ИЗ Т)', host);
    assert.deepStrictEqual(withComment, {
      kind: 'subquery',
      query: tableQuery('А', 'Т'),
      comments: [comment('line', '//c')],
    });
    assertRoundtrip(withComment, host);

    const inSubquery = parseOk('Т.А В (ВЫБРАТЬ Б ИЗ Т)', host);
    assert.deepStrictEqual(inSubquery, {
      kind: 'in',
      value: nameExpr('Т', 'А'),
      target: tableQuery('Б', 'Т'),
      hierarchy: false,
      negated: false,
    });
    assertRoundtrip(inSubquery, host);

    const inSubqueryComments = parseOk('А //c1\n В //c2\n (ВЫБРАТЬ Б ИЗ Т)', host);
    const inExpr = asIn(inSubqueryComments);
    assert.deepStrictEqual(asQueryTarget(inExpr.target).head.comments, [
      comment('line', '//c1'),
      comment('line', '//c2'),
    ]);
    const inSubqueryExistingHead = parseOk('А //c\n В (//head\n ВЫБРАТЬ Б ИЗ Т)', host);
    assert.deepStrictEqual(asQueryTarget(asIn(inSubqueryExistingHead).target).head.comments, [
      comment('line', '//c'),
      comment('line', '//head'),
    ]);

    const inListOpenComment = parseOk('А В //c\n (1)');
    assert.deepStrictEqual(inListOpenComment, {
      kind: 'in',
      value: nameExpr('А'),
      target: { items: [withComments(literalExpr('number', '1'), [comment('line', '//c')])] },
      hierarchy: false,
      negated: false,
    });
    assertRoundtrip(inListOpenComment);
    const inHierarchyComment = parseOk('А В //h\n ИЕРАРХИИ (1)');
    assert.deepStrictEqual(inHierarchyComment, {
      kind: 'in',
      value: nameExpr('А'),
      target: { items: [withComments(literalExpr('number', '1'), [comment('line', '//h')])] },
      hierarchy: true,
      negated: false,
    });
    assertRoundtrip(inHierarchyComment);

    const trailingSubquery = asSubquery(
      asParen(parseOk('((ВЫБРАТЬ А ИЗ Т) //c\n)', host)).expression
    );
    const trailingSubquerySource = trailingSubquery.query.head.from?.source;
    assert.strictEqual(trailingSubquerySource?.kind, 'table');
    assert.deepStrictEqual(trailingSubquerySource.comments, [comment('line', '//c')]);
    const trailingInSubquery = asIn(
      asParen(parseOk('(А В (ВЫБРАТЬ Б ИЗ Т) //c\n)', host)).expression
    );
    const trailingInTarget = asQueryTarget(trailingInSubquery.target);
    const trailingInSource = trailingInTarget.head.from?.source;
    assert.strictEqual(trailingInSource?.kind, 'table');
    assert.deepStrictEqual(trailingInSource.comments, [comment('line', '//c')]);
    const trailingInExistingHead = asIn(
      asParen(parseOk('(А В (//head\n ВЫБРАТЬ Б ИЗ Т) //c\n)', host)).expression
    );
    const trailingExistingTarget = asQueryTarget(trailingInExistingHead.target);
    assert.deepStrictEqual(trailingExistingTarget.head.comments, [comment('line', '//head')]);
    assert.deepStrictEqual(trailingExistingTarget.head.from?.source.comments, [
      comment('line', '//c'),
    ]);

    const failHost = createSubqueryHost({ failReason: 'битый подзапрос' });
    parseFail('(ВЫБРАТЬ А ИЗ Т)', failHost, 'битый подзапрос');
    parseFail('А В (ВЫБРАТЬ Б ИЗ Т)', failHost, 'битый подзапрос');
    parseFail('(ВЫБРАТЬ А ИЗ Т)', undefined, 'хост');
    parseFail('А В (ВЫБРАТЬ Б ИЗ Т)', undefined, 'хост');
    const smallHost = createSubqueryHost({ nextOffset: 1 });
    const largeHost = createSubqueryHost({ nextOffset: 99 });
    parseFail('(ВЫБРАТЬ А ИЗ Т)', smallHost, 'Некорректный диапазон');
    parseFail('(ВЫБРАТЬ А ИЗ Т)', largeHost, 'Некорректный диапазон');
    parseFail('А В (ВЫБРАТЬ Б ИЗ Т)', smallHost, 'Некорректный диапазон');
    parseFail('А В (ВЫБРАТЬ Б ИЗ Т)', largeHost, 'Некорректный диапазон');
  });

  test('форматирование расставляет скобки по приоритетам и сохраняет явные скобки', () => {
    assert.strictEqual(
      formatQueryExpression(
        binaryExpr('*', binaryExpr('+', nameExpr('А'), nameExpr('Б')), nameExpr('Г'))
      ),
      '(А + Б) * Г'
    );
    assert.strictEqual(
      formatQueryExpression(
        binaryExpr('-', nameExpr('А'), binaryExpr('-', nameExpr('Б'), nameExpr('Г')))
      ),
      'А - (Б - Г)'
    );
    assert.strictEqual(
      formatQueryExpression(
        binaryExpr('-', binaryExpr('-', nameExpr('А'), nameExpr('Б')), nameExpr('Г'))
      ),
      'А - Б - Г'
    );
    assert.strictEqual(
      formatQueryExpression(
        binaryExpr('=', binaryExpr('=', nameExpr('А'), nameExpr('Б')), nameExpr('Г'))
      ),
      '(А = Б) = Г'
    );
    assert.strictEqual(
      formatQueryExpression(
        binaryExpr('=', nameExpr('А'), binaryExpr('=', nameExpr('Б'), nameExpr('Г')))
      ),
      'А = (Б = Г)'
    );
    assert.strictEqual(
      formatQueryExpression(
        binaryExpr('AND', binaryExpr('OR', nameExpr('А'), nameExpr('Б')), nameExpr('Г'))
      ),
      '(А ИЛИ Б) И Г'
    );
    assert.strictEqual(
      formatQueryExpression(
        binaryExpr('OR', nameExpr('А'), binaryExpr('AND', nameExpr('Б'), nameExpr('Г')))
      ),
      'А ИЛИ Б И Г'
    );
    assert.strictEqual(
      formatQueryExpression(unaryExpr('-', binaryExpr('+', nameExpr('А'), nameExpr('Б')))),
      '- (А + Б)'
    );
    assert.strictEqual(
      formatQueryExpression(unaryExpr('-', unaryExpr('-', nameExpr('А')))),
      '- - А'
    );
    assert.strictEqual(
      formatQueryExpression(unaryExpr('NOT', binaryExpr('AND', nameExpr('А'), nameExpr('Б')))),
      'НЕ (А И Б)'
    );
    assert.strictEqual(
      formatQueryExpression(parseOk('(А + Б) * Г')),
      '(А + Б) * Г'
    );
    assert.strictEqual(
      formatQueryExpression(parseOk('((А + Б))')),
      '((А + Б))'
    );
  });

  test('форматирование подзапросов и полного запроса в выражении', () => {
    assert.strictEqual(
      formatQueryExpression({ kind: 'subquery', query: createQuery() }),
      '(ВЫБРАТЬ 1)'
    );
    assert.strictEqual(
      formatQueryExpression(
        { kind: 'subquery', query: createQuery() },
        { formatSubquery: () => 'ВЫБРАТЬ 42' }
      ),
      '(ВЫБРАТЬ 42)'
    );
    assert.strictEqual(
      formatQueryExpression({
        kind: 'in',
        value: nameExpr('А'),
        target: createQuery(),
        hierarchy: true,
        negated: true,
      }),
      'А НЕ В ИЕРАРХИИ (ВЫБРАТЬ 1)'
    );
    assert.strictEqual(
      formatQueryExpression({
        kind: 'subquery',
        query: {
          head: {
            distinct: false,
            select: [{ expression: literalExpr('number', '1') }],
            from: {
              source: { kind: 'table', table: 'Т' },
              joins: [
                {
                  kind: 'cross',
                  source: { kind: 'table', table: 'У', comments: [comment('line', '//cross')] },
                },
              ],
            },
            groupBy: [],
          },
          unions: [],
          orderBy: [],
          autoOrder: false,
        },
      }),
      '(ВЫБРАТЬ 1 ИЗ Т, //cross\nУ)'
    );

    const fullQuery: QuerySelectQuery = {
      head: {
        distinct: true,
        top: { count: '10', comments: [comment('line', '// top')] },
        select: [
          { expression: nameExpr('Т', 'Поле'), alias: 'Поле', comments: [comment('line', '//sel')] },
          { expression: literalExpr('number', '2') },
        ],
        from: {
          source: {
            kind: 'table',
            table: 'РегистрНакопления.Товары.Остатки',
            parameters: [nameExpr('Дата'), null, literalExpr('boolean', 'ИСТИНА')],
            alias: 'Т',
            comments: [comment('line', '//src')],
          },
          joins: [
            {
              kind: 'left',
              source: {
                kind: 'subquery',
                query: createQuery(),
                alias: 'П',
                comments: [comment('line', '//sub')],
              },
              condition: binaryExpr('=', nameExpr('Т', 'Поле'), nameExpr('П', 'Поле')),
              comments: [comment('line', '//join')],
            },
            {
              kind: 'inner',
              source: { kind: 'table', table: 'Справочник.Номенклатура' },
              condition: literalExpr('boolean', 'ИСТИНА'),
            },
          ],
        },
        where: literalExpr('boolean', 'ИСТИНА'),
        groupBy: [nameExpr('Т', 'Поле')],
        having: binaryExpr(
          '>',
          {
            kind: 'call',
            name: 'СУММА',
            distinct: false,
            star: false,
            arguments: [nameExpr('Т', 'Сумма')],
          },
          literalExpr('number', '0')
        ),
        comments: [comment('line', '//head')],
      },
      unions: [
        {
          all: true,
          branch: { distinct: false, select: [{ expression: literalExpr('number', '3') }], from: null, groupBy: [] },
          comments: [comment('line', '//union')],
        },
        {
          all: false,
          branch: { distinct: false, select: [{ expression: literalExpr('number', '4') }], from: null, groupBy: [] },
        },
      ],
      orderBy: [
        { expression: nameExpr('Т', 'Поле'), direction: 'asc', comments: [comment('line', '//ord')] },
        { expression: nameExpr('Т', 'Поле'), direction: 'desc' },
        { expression: nameExpr('Т', 'Поле') },
      ],
      autoOrder: true,
      totals: {
        comments: [comment('line', '//tot')],
        aggregates: [
          {
            expression: {
              kind: 'call',
              name: 'СУММА',
              distinct: false,
              star: false,
              arguments: [nameExpr('Т', 'Сумма')],
            },
            comments: [comment('line', '//agg')],
          },
          {
            expression: {
              kind: 'call',
              name: 'КОЛИЧЕСТВО',
              distinct: false,
              star: false,
              arguments: [nameExpr('Т', 'Поле')],
            },
            alias: 'Кол',
          },
        ],
        groupBy: [
          { kind: 'overall', comments: [comment('line', '//overall')] },
          { kind: 'field', expression: nameExpr('Т', 'Поле'), hierarchy: 'none' },
          { kind: 'field', expression: nameExpr('Т', 'Поле'), hierarchy: 'hierarchy', comments: [comment('line', '//grp')] },
          { kind: 'field', expression: nameExpr('Т', 'Поле'), hierarchy: 'onlyHierarchy' },
        ],
      },
    };
    const fullText = formatQueryExpression({ kind: 'subquery', query: fullQuery });
    for (const fragment of [
      '//head\nВЫБРАТЬ РАЗЛИЧНЫЕ ПЕРВЫЕ // top\n10',
      '//sel\nТ.Поле КАК Поле',
      '//src\nРегистрНакопления.Товары.Остатки(Дата, , ИСТИНА) КАК Т',
      ' //join\nЛЕВОЕ СОЕДИНЕНИЕ',
      ' //sub\n(ВЫБРАТЬ 1) КАК П',
      'ВНУТРЕННЕЕ СОЕДИНЕНИЕ Справочник.Номенклатура ПО ИСТИНА',
      ' ГДЕ ИСТИНА',
      'СГРУППИРОВАТЬ ПО Т.Поле',
      'ИМЕЮЩИЕ СУММА(Т.Сумма) > 0',
      ' //union\nОБЪЕДИНИТЬ ВСЕ',
      ' ОБЪЕДИНИТЬ ВЫБРАТЬ 4',
      'УПОРЯДОЧИТЬ ПО //ord\nТ.Поле ВОЗР',
      'Т.Поле УБЫВ',
      'Т.Поле',
      'АВТОУПОРЯДОЧИВАНИЕ',
      ' //tot\nИТОГИ',
      ' //agg\nСУММА(Т.Сумма)',
      'КОЛИЧЕСТВО(Т.Поле) КАК Кол ПО',
      ' //overall\nОБЩИЕ',
      ' //grp\nТ.Поле ИЕРАРХИЯ',
      'Т.Поле ТОЛЬКО ИЕРАРХИЯ',
    ]) {
      assert.ok(fullText.includes(fragment), `${fragment} не найден в ${fullText}`);
    }
  });
});
