import * as assert from 'assert';
import type {
  QueryCaseExpression,
  QueryComment,
  QueryDocument,
  QueryDropStatement,
  QueryExpression,
  QueryFromClause,
  QueryInExpression,
  QuerySelectBranch,
  QuerySelectQuery,
  QuerySelectStatement,
  QuerySubqueryExpression,
  QuerySubquerySource,
  QueryTableSource,
  QueryTotals,
  QueryTotalsGroup,
} from '../../domain/query/QueryModel';
import {
  appendBranchComments,
  appendExpressionComments,
  appendQueryPreTotalsComments,
  appendQueryTrailingComments,
  appendSourceComments,
  prependSourceComments,
} from '../../domain/query/QueryDocumentComments';
import {
  parseQueryDocument,
  parseQueryExpression,
} from '../../domain/query/QueryParser';
import { generateQueryDocument } from '../../domain/query/QueryGenerator';
import {
  formatQueryExpression,
  type QueryExpressionParserHost,
} from '../../domain/query/QueryExpressionParser';
import {
  CLAUSE_STOP,
  commentsOf,
  keywordOf,
  type StopRules,
} from '../../domain/query/QuerySelectParserShared';
import { QuerySubqueryHost, SelectQueryParser } from '../../domain/query/QuerySelectQueryParser';
import { tokenizeQueryStream } from '../../domain/query/QueryTokenizer';

function parseOk(source: string): QueryDocument {
  const result = parseQueryDocument(source);
  if (!result.ok) {
    assert.fail(`Ожидался разбор документа: ${source}\n${result.kind}: ${result.reason}`);
  }
  return result.document;
}

function parseFail(
  source: string,
  expectedKind: 'invalid' | 'unsupported' = 'invalid',
  reasonPart?: string
) {
  const result = parseQueryDocument(source);
  if (result.ok) {
    assert.fail(`Ожидалось отклонение документа: ${source}`);
  }
  assert.strictEqual(result.kind, expectedKind, `${source}: ${result.kind}: ${result.reason}`);
  assert.ok(result.reason.length > 0, `${source}: пустая причина`);
  if (reasonPart !== undefined) {
    assert.ok(
      result.reason.toLowerCase().includes(reasonPart.toLowerCase()),
      `${source}: в причине «${result.reason}» нет «${reasonPart}»`
    );
  }
  assert.ok(!('document' in result), `${source}: результат отказа не должен содержать документ`);
  return result;
}

function asSelect(document: QueryDocument, index = 0): QuerySelectStatement {
  const statement = document.statements[index];
  if (statement.kind !== 'select') {
    assert.fail('ожидалась инструкция ВЫБРАТЬ');
  }
  return statement;
}

function asDrop(document: QueryDocument, index = 0): QueryDropStatement {
  const statement = document.statements[index];
  if (statement.kind !== 'drop') {
    assert.fail('ожидалась инструкция УНИЧТОЖИТЬ');
  }
  return statement;
}

function fromOf(statement: QuerySelectStatement): QueryFromClause {
  const from = statement.query.head.from;
  if (from === null) {
    assert.fail('ожидался раздел ИЗ');
  }
  return from;
}

function totalsOf(query: QuerySelectQuery): QueryTotals {
  const totals = query.totals;
  if (totals === undefined) {
    assert.fail('ожидался раздел ИТОГИ');
  }
  return totals;
}

function asFieldGroup(
  group: QueryTotalsGroup | undefined
): Extract<QueryTotalsGroup, { kind: 'field' }> {
  if (group?.kind !== 'field') {
    assert.fail('ожидалась группировка ИТОГИ по полю');
  }
  return group;
}

function asSubqueryExpression(expression: QueryExpression): QuerySubqueryExpression {
  if (expression.kind !== 'subquery') {
    assert.fail('ожидался подзапрос как выражение');
  }
  return expression;
}

function asCaseExpression(expression: QueryExpression): QueryCaseExpression {
  if (expression.kind !== 'case') {
    assert.fail('ожидался ВЫБОР');
  }
  return expression;
}

function asInExpression(expression: QueryExpression | undefined): QueryInExpression {
  if (expression?.kind !== 'in') {
    assert.fail('ожидался оператор В');
  }
  return expression;
}

function parseExprOk(source: string): QueryExpression {
  const result = parseQueryExpression(source);
  if (!result.ok) {
    assert.fail(`Ожидался разбор выражения: ${source} (${result.reason})`);
  }
  return result.expression;
}

function parseExprFail(source: string): string {
  const result = parseQueryExpression(source);
  if (result.ok) {
    assert.fail(`Ожидалось отклонение выражения: ${source}`);
  }
  return result.reason;
}

function asTable(source: unknown): QueryTableSource {
  assert.ok(source !== null && typeof source === 'object' && 'kind' in source);
  if ((source as QueryTableSource | QuerySubquerySource).kind !== 'table') {
    assert.fail('ожидался табличный источник');
  }
  return source as QueryTableSource;
}

function asSubquerySource(source: unknown): QuerySubquerySource {
  assert.ok(source !== null && typeof source === 'object' && 'kind' in source);
  if ((source as QueryTableSource | QuerySubquerySource).kind !== 'subquery') {
    assert.fail('ожидался подзапрос как источник');
  }
  return source as QuerySubquerySource;
}

function sourceComments(source: string): string[] {
  const stream = tokenizeQueryStream(source);
  const result: string[] = [];
  for (const token of stream.tokens) {
    for (const comment of token.leadingComments ?? []) {
      result.push(comment.raw);
    }
  }
  for (const comment of stream.trailingComments) {
    result.push(comment.raw);
  }
  return result;
}

function astComments(value: unknown): string[] {
  const result: string[] = [];
  const visit = (node: unknown): void => {
    if (node === null || node === undefined) {
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item);
      }
      return;
    }
    if (typeof node !== 'object') {
      return;
    }
    const record = node as Record<string, unknown>;
    if (
      typeof record.raw === 'string' &&
      record.kind === 'line'
    ) {
      result.push(record.raw);
      return;
    }
    for (const item of Object.values(record)) {
      visit(item);
    }
  };
  visit(value);
  return result;
}

function assertCommentsPreserved(source: string, document: QueryDocument): void {
  const expected = sourceComments(source);
  const actual = astComments(document);
  assert.deepStrictEqual([...actual].sort(), [...expected].sort(), source);
  assert.strictEqual(actual.length, expected.length, source);
}

suite('Конструктор запросов 1С: парсер документа (#328, этап 2)', () => {
  test('пакет: ПОМЕСТИТЬ/INTO, УНИЧТОЖИТЬ/DROP, ; и завершение инструкций', () => {
    const document = parseOk([
      'ВЫБРАТЬ',
      '\tТ.Ссылка КАК Ссылка',
      'ПОМЕСТИТЬ Вт;',
      'ВЫБРАТЬ',
      '\tВт.Ссылка',
      'ИЗ',
      '\tВт КАК Вт;',
      'УНИЧТОЖИТЬ Вт;',
    ].join('\n'));
    assert.strictEqual(document.statements.length, 3);
    const first = asSelect(document, 0);
    assert.strictEqual(first.into, 'Вт');
    assert.strictEqual(first.terminated, true);
    assert.strictEqual(first.query.head.select.length, 1);
    assert.strictEqual(first.query.head.select[0].alias, 'Ссылка');
    const second = asSelect(document, 1);
    assert.strictEqual(second.into, undefined);
    assert.strictEqual(second.terminated, true);
    const source = asTable(second.query.head.from?.source);
    assert.strictEqual(source.table, 'Вт');
    assert.strictEqual(source.alias, 'Вт');
    const drop = asDrop(document, 2);
    assert.strictEqual(drop.table, 'Вт');
    assert.strictEqual(drop.terminated, true);

    const english = parseOk('SELECT T.Field AS Field INTO Temp; SELECT * FROM Temp; DROP Temp');
    assert.strictEqual(english.statements.length, 3);
    const englishSelect = asSelect(english, 0);
    assert.strictEqual(englishSelect.into, 'Temp');
    assert.strictEqual(englishSelect.terminated, true);
    const starItem = asSelect(english, 1).query.head.select[0];
    assert.deepStrictEqual(starItem.expression, { kind: 'name', parts: ['*'] });
    const englishDrop = asDrop(english, 2);
    assert.strictEqual(englishDrop.table, 'Temp');
    assert.strictEqual(englishDrop.terminated, false);

    const noSemicolon = parseOk('ВЫБРАТЬ 1');
    assert.strictEqual(asSelect(noSemicolon).terminated, false);
    const doubleInto = parseOk('ВЫБРАТЬ 1; ВЫБРАТЬ 2 ПОМЕСТИТЬ Итог');
    assert.strictEqual(asSelect(doubleInto, 0).into, undefined);
    assert.strictEqual(asSelect(doubleInto, 1).into, 'Итог');
    assert.strictEqual(asSelect(doubleInto, 1).terminated, false);

    const dropNoSemicolon = asDrop(parseOk('УНИЧТОЖИТЬ Вт'));
    assert.strictEqual(dropNoSemicolon.terminated, false);
    const dropQualified = asDrop(parseOk('УНИЧТОЖИТЬ Справочник.Т;'));
    assert.strictEqual(dropQualified.table, 'Справочник.Т');
  });

  test('пакет: ошибки пустых и двойных инструкций, отсутствия ;', () => {
    parseFail('', 'invalid', 'пуст');
    parseFail('   \n\t  ', 'invalid', 'пуст');
    parseFail('// только комментарий', 'invalid');
    // Блочных комментариев в 1С нет: `/*` — обычные символы и синтаксическая ошибка.
    parseFail('/* только комментарий */', 'invalid');
    parseFail(';', 'invalid');
    parseFail('; ВЫБРАТЬ 1', 'invalid', 'Пустая инструкция');
    parseFail('ВЫБРАТЬ 1;; ВЫБРАТЬ 2', 'invalid', 'Пустая инструкция');
    parseFail('ВЫБРАТЬ 1;;', 'invalid', 'Пустая инструкция');
    parseFail('ВЫБРАТЬ 1 ВЫБРАТЬ 2', 'invalid', ';');
    parseFail('ВЫБРАТЬ 1; ВЫБРАТЬ', 'invalid', 'выбор');
    parseFail('ВЫБРАТЬ 1; УНИЧТОЖИТЬ', 'invalid', 'имя');
    parseFail('ВЫБРАТЬ 1; УНИЧТОЖИТЬ 1', 'invalid', 'имя');
    parseFail('ВЫБРАТЬ 1; УНИЧТОЖИТЬ ГДЕ', 'invalid', 'имя');
    parseFail('ВЫБРАТЬ 1; УНИЧТОЖИТЬ Вт.', 'invalid', 'имя');
    parseFail('ВЫБРАТЬ 1; УНИЧТОЖИТЬ Справочник.2', 'invalid', 'имя');
    parseFail('ВЫБРАТЬ 1; УНИЧТОЖИТЬ Вт Вт2', 'invalid', ';');
    parseFail('ВЫБРАТЬ 1 ПОМЕСТИТЬ 2', 'invalid', 'ПОМЕСТИТЬ');
    parseFail('ПОМЕСТИТЬ Вт ВЫБРАТЬ 1', 'invalid');
    parseFail('ВЫБРАТЬ 1 ПОМЕСТИТЬ', 'invalid', 'ПОМЕСТИТЬ');
    parseFail('ВЫБРАТЬ 1 ПОМЕСТИТЬ ВЫБРАТЬ', 'invalid', 'ПОМЕСТИТЬ');
  });

  test('одиночный запрос: РАЗЛИЧНЫЕ, ПЕРВЫЕ/TOP, соединения, ГДЕ, группировка, ИМЕЮЩИЕ, сортировка и ИТОГИ', () => {
    const source = [
      'SELECT DISTINCT TOP 10',
      '\tT.Field AS Alias,',
      '\tCOUNT(*) AS Cnt,',
      '\tSUM(DISTINCT T.Amount) AS Sum,',
      '\tT.Price * 2 AS Doubled',
      'FROM Catalog.Products AS T',
      'LEFT OUTER JOIN Catalog.Kinds AS K ON T.Kind = K.Ref',
      'INNER JOIN Doc.Orders AS O ON O.Product = T.Ref',
      'RIGHT JOIN InfoReg.Currencies AS C ON C.Currency = T.Currency',
      'FULL OUTER JOIN Temp AS V ON V.Ref = T.Ref',
      'JOIN Enum.States AS S ON S.Ref = T.State',
      'WHERE T.Price BETWEEN 1 AND 10 AND T.Name LIKE "%a%" AND T.Deleted IS NOT NULL',
      'GROUP BY T.Field, T.Kind',
      'HAVING SUM(T.Amount) > 0',
      'ORDER BY T.Field ASC, T.Kind DESC',
      'AUTOORDER',
      'TOTALS SUM(T.Amount), COUNT(*)',
      'BY T.Field HIERARCHY, T.Kind ONLY HIERARCHY, OVERALL',
    ].join('\n');
    const document = parseOk(source);
    const statement = asSelect(document);
    const query = statement.query;
    const head = query.head;
    assert.strictEqual(head.distinct, true);
    assert.strictEqual(head.top?.count, '10');
    assert.strictEqual(head.select.length, 4);
    assert.strictEqual(head.select[0].alias, 'Alias');
    assert.strictEqual(head.select[1].alias, 'Cnt');
    assert.deepStrictEqual(head.select[1].expression, {
      kind: 'call',
      name: 'КОЛИЧЕСТВО',
      distinct: false,
      star: true,
      arguments: [],
    });
    const sumExpression = head.select[2].expression;
    if (sumExpression.kind !== 'call') {
      assert.fail('ожидался вызов агрегатной функции');
    }
    assert.strictEqual(sumExpression.name, 'СУММА');
    assert.strictEqual(sumExpression.distinct, true);
    assert.strictEqual(sumExpression.star, false);
    assert.strictEqual(sumExpression.arguments.length, 1);
    const from = fromOf(statement);
    const sourceTable = asTable(from.source);
    assert.strictEqual(sourceTable.table, 'Catalog.Products');
    assert.strictEqual(sourceTable.alias, 'T');
    assert.strictEqual(from.joins.length, 5);
    assert.deepStrictEqual(from.joins.map((join) => join.kind), [
      'left',
      'inner',
      'right',
      'full',
      'inner',
    ]);
    assert.strictEqual(from.joins[0].condition?.kind, 'binary');
    assert.notStrictEqual(head.where, undefined);
    assert.strictEqual(head.groupBy.length, 2);
    assert.notStrictEqual(head.having, undefined);
    assert.deepStrictEqual(query.orderBy.map((item) => item.direction), ['asc', 'desc']);
    assert.strictEqual(query.autoOrder, true);
    const totals = totalsOf(query);
    assert.strictEqual(totals.aggregates.length, 2);
    const firstTotal = totals.aggregates[0].expression;
    const secondTotal = totals.aggregates[1].expression;
    assert.strictEqual(firstTotal.kind, 'call');
    assert.strictEqual(firstTotal.name, 'СУММА');
    assert.strictEqual(secondTotal.kind, 'call');
    assert.strictEqual(secondTotal.name, 'КОЛИЧЕСТВО');
    assert.strictEqual(secondTotal.star, true);
    assert.strictEqual(totals.groupBy.length, 3);
    assert.strictEqual(asFieldGroup(totals.groupBy[0]).hierarchy, 'hierarchy');
    assert.strictEqual(asFieldGroup(totals.groupBy[1]).hierarchy, 'onlyHierarchy');
    assert.strictEqual(totals.groupBy[2].kind, 'overall');
  });

  test('одиночный запрос: русские ключевые слова, квалифицированные имена и табличная функция', () => {
    const document = parseOk([
      'ВЫБРАТЬ РАЗЛИЧНЫЕ ПЕРВЫЕ 5',
      '\tТ.Из,',
      '\tТ.Где КАК Поле',
      'ИЗ',
      '\tФункция(1, &П) КАК Ф',
      '\tСОЕДИНЕНИЕ Справочник.Т КАК Т ПО Т.Ссылка = Ф.Ссылка',
      'АВТОУПОРЯДОЧИВАНИЕ',
      'ИТОГИ СУММА(Т.Сумма) ПО Т.Из',
    ].join('\n'));
    const statement = asSelect(document);
    assert.strictEqual(statement.query.head.distinct, true);
    assert.strictEqual(statement.query.head.top?.count, '5');
    const item = statement.query.head.select[1];
    assert.deepStrictEqual(item.expression, { kind: 'name', parts: ['Т', 'Где'] });
    const from = fromOf(statement);
    const tableSource = asTable(from.source);
    assert.strictEqual(tableSource.table, 'Функция');
    assert.strictEqual(tableSource.parameters?.length, 2);
    assert.strictEqual(from.joins[0].kind, 'inner');
    assert.strictEqual(statement.query.autoOrder, true);
    const totals = totalsOf(statement.query);
    assert.strictEqual(totals.groupBy.length, 1);
    assert.strictEqual(asFieldGroup(totals.groupBy[0]).hierarchy, 'none');

    const topParameter = asSelect(parseOk('ВЫБРАТЬ ПЕРВЫЕ &Кол 1'));
    assert.strictEqual(topParameter.query.head.top?.count, '&Кол');
    parseFail('ВЫБРАТЬ ПЕРВЫЕ А 1', 'invalid', 'число');
    parseFail('ВЫБРАТЬ ПЕРВЫЕ', 'invalid', 'выбор');

    const starOnly = asSelect(parseOk('ВЫБРАТЬ *'));
    assert.deepStrictEqual(starOnly.query.head.select[0].expression, {
      kind: 'name',
      parts: ['*'],
    });
    const qualifiedStar = asSelect(parseOk('ВЫБРАТЬ Т.* КАК ВсеПоля'));
    assert.deepStrictEqual(qualifiedStar.query.head.select[0].expression, {
      kind: 'name',
      parts: ['Т', '*'],
    });
    assert.strictEqual(qualifiedStar.query.head.select[0].alias, 'ВсеПоля');
    parseFail('ВЫБРАТЬ * 2', 'invalid');
    parseFail('ВЫБРАТЬ Т.', 'invalid');
    parseFail('ВЫБРАТЬ Т.&П', 'invalid');
    parseFail('ВЫБРАТЬ Т.А.', 'invalid');
  });

  test('модификатор РАЗРЕШЕННЫЕ/ALLOWED и порядок с РАЗЛИЧНЫЕ/ПЕРВЫЕ', () => {
    const allowed = asSelect(parseOk('ВЫБРАТЬ РАЗРЕШЕННЫЕ Т.А ИЗ Т'));
    assert.strictEqual(allowed.query.head.allowed, true);
    assert.strictEqual(allowed.query.head.distinct, false);

    const english = asSelect(parseOk('SELECT ALLOWED DISTINCT TOP 5 T.A FROM T'));
    assert.strictEqual(english.query.head.allowed, true);
    assert.strictEqual(english.query.head.distinct, true);
    assert.strictEqual(english.query.head.top?.count, '5');

    const plain = asSelect(parseOk('ВЫБРАТЬ 1'));
    assert.strictEqual(plain.query.head.allowed, undefined);

    parseFail('ВЫБРАТЬ РАЗЛИЧНЫЕ РАЗРЕШЕННЫЕ 1', 'invalid', 'РАЗРЕШЕННЫЕ');
    parseFail('ВЫБРАТЬ ПЕРВЫЕ 5 РАЗРЕШЕННЫЕ 1', 'invalid', 'РАЗРЕШЕННЫЕ');
    parseFail('ВЫБРАТЬ РАЗРЕШЕННЫЕ РАЗРЕШЕННЫЕ 1', 'invalid', 'РАЗРЕШЕННЫЕ');
    parseFail('ВЫБРАТЬ ПЕРВЫЕ ПЕРВЫЕ 1', 'invalid', 'выбор');
    parseFail('SELECT DISTINCT FROM T', 'invalid', 'выбор');
    const contextName = asSelect(parseOk('ВЫБРАТЬ Ссылка, Разрешенные ИЗ Справочник.Т КАК Т'));
    assert.deepStrictEqual(contextName.query.head.select[0].expression, {
      kind: 'name',
      parts: ['Ссылка'],
    });
    assert.deepStrictEqual(contextName.query.head.select[1].expression, {
      kind: 'name',
      parts: ['Разрешенные'],
    });
    assert.strictEqual(contextName.query.head.allowed, undefined);

    const allowedStar = asSelect(parseOk('SELECT ALLOWED * FROM T'));
    assert.strictEqual(allowedStar.query.head.allowed, true);
    const allowedTop = asSelect(parseOk('SELECT ALLOWED TOP 5 T.A FROM T'));
    assert.strictEqual(allowedTop.query.head.allowed, true);
    assert.strictEqual(allowedTop.query.head.top?.count, '5');

    // ALLOWED — контекстное слово и остаётся именем/квалификатором поля,
    // когда после него не начинается список выбора.
    const allowedQualifier = asSelect(
      parseOk('SELECT ALLOWED.A, 1 FROM Справочник.T AS ALLOWED')
    );
    assert.strictEqual(allowedQualifier.query.head.allowed, undefined);
    assert.deepStrictEqual(allowedQualifier.query.head.select[0].expression, {
      kind: 'name',
      parts: ['ALLOWED', 'A'],
    });
    const qualifierSource = allowedQualifier.query.head.from?.source;
    assert.ok(qualifierSource?.kind === 'table');
    assert.strictEqual(qualifierSource.alias, 'ALLOWED');

    const allowedField = asSelect(parseOk('SELECT ALLOWED, 1 FROM T'));
    assert.strictEqual(allowedField.query.head.allowed, undefined);
    assert.deepStrictEqual(allowedField.query.head.select[0].expression, {
      kind: 'name',
      parts: ['ALLOWED'],
    });

    const bareAllowed = asSelect(parseOk('SELECT ALLOWED;'));
    assert.strictEqual(bareAllowed.query.head.allowed, undefined);
    assert.deepStrictEqual(bareAllowed.query.head.select[0].expression, {
      kind: 'name',
      parts: ['ALLOWED'],
    });
    const allowedFrom = asSelect(parseOk('SELECT ALLOWED FROM T'));
    assert.strictEqual(allowedFrom.query.head.allowed, undefined);
    assert.deepStrictEqual(allowedFrom.query.head.select[0].expression, {
      kind: 'name',
      parts: ['ALLOWED'],
    });
    const allowedAlias = asSelect(parseOk('SELECT ALLOWED AS Псевдоним FROM T'));
    assert.strictEqual(allowedAlias.query.head.allowed, undefined);
    assert.deepStrictEqual(allowedAlias.query.head.select[0].expression, {
      kind: 'name',
      parts: ['ALLOWED'],
    });
    assert.strictEqual(allowedAlias.query.head.select[0].alias, 'Псевдоним');

    const distinctAllowed = asSelect(parseOk('SELECT РАЗЛИЧНЫЕ ALLOWED.A FROM T'));
    assert.strictEqual(distinctAllowed.query.head.distinct, true);
    assert.strictEqual(distinctAllowed.query.head.allowed, undefined);
    assert.deepStrictEqual(distinctAllowed.query.head.select[0].expression, {
      kind: 'name',
      parts: ['ALLOWED', 'A'],
    });

    const topAllowed = asSelect(parseOk('SELECT ПЕРВЫЕ 1 ALLOWED.A FROM T'));
    assert.strictEqual(topAllowed.query.head.top?.count, '1');
    assert.strictEqual(topAllowed.query.head.allowed, undefined);
    assert.deepStrictEqual(topAllowed.query.head.select[0].expression, {
      kind: 'name',
      parts: ['ALLOWED', 'A'],
    });
  });

  test('объединения и правила размещения УПОРЯДОЧИТЬ ПО / ИТОГИ', () => {
    const document = parseOk([
      'ВЫБРАТЬ 1 КАК Поле1',
      'ОБЪЕДИНИТЬ',
      'ВЫБРАТЬ 2 КАК Поле2',
      'ОБЪЕДИНИТЬ ВСЕ',
      'ВЫБРАТЬ 3 КАК Поле3',
      'УПОРЯДОЧИТЬ ПО Поле1',
      'АВТОУПОРЯДОЧИВАНИЕ',
      'ИТОГИ СУММА(А) ПО ОБЩИЕ',
    ].join('\n'));
    const query = asSelect(document).query;
    assert.strictEqual(query.unions.length, 2);
    assert.strictEqual(query.unions[0].all, false);
    assert.strictEqual(query.unions[1].all, true);
    assert.strictEqual(query.orderBy.length, 1);
    assert.strictEqual(query.autoOrder, true);
    assert.strictEqual(query.totals?.aggregates.length, 1);

    const english = parseOk('SELECT 1 UNION ALL SELECT 2 UNION SELECT 3');
    assert.deepStrictEqual(asSelect(english).query.unions.map((union) => union.all), [true, false]);

    parseFail(
      'ВЫБРАТЬ 1 УПОРЯДОЧИТЬ ПО 1 ОБЪЕДИНИТЬ ВЫБРАТЬ 2',
      'invalid',
      'ОБЪЕДИНИТЬ'
    );
    parseFail(
      'ВЫБРАТЬ 1 ОБЪЕДИНИТЬ ВЫБРАТЬ 2 УПОРЯДОЧИТЬ ПО 1 ОБЪЕДИНИТЬ ВЫБРАТЬ 3',
      'invalid',
      'ОБЪЕДИНИТЬ'
    );
    parseFail(
      'ВЫБРАТЬ 1 ИТОГИ СУММА(А) ПО ОБЩИЕ ОБЪЕДИНИТЬ ВЫБРАТЬ 2',
      'invalid',
      'ОБЪЕДИНИТЬ'
    );
    parseFail(
      'ВЫБРАТЬ 1 УПОРЯДОЧИТЬ ПО 1 ИТОГИ СУММА(А) ПО ОБЩИЕ УПОРЯДОЧИТЬ ПО 2',
      'invalid',
      'УПОРЯДОЧИТЬ'
    );
    parseFail(
      'ВЫБРАТЬ 1 ИТОГИ СУММА(А) ПО ОБЩИЕ АВТОУПОРЯДОЧИВАНИЕ',
      'invalid',
      'АВТОУПОРЯДОЧИВАНИЕ'
    );
    parseFail(
      'ВЫБРАТЬ 1 АВТОУПОРЯДОЧИВАНИЕ АВТОУПОРЯДОЧИВАНИЕ',
      'invalid',
      'АВТОУПОРЯДОЧИВАНИЕ'
    );
    parseFail(
      'ВЫБРАТЬ 1 ИТОГИ СУММА(А) ПО ОБЩИЕ ИТОГИ СУММА(А) ПО ОБЩИЕ',
      'invalid',
      'ИТОГИ'
    );
    const totalsHierarchy = parseOk('ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) ПО Т.А В ИЕРАРХИИ (Т.Б)');
    const hierarchyGroup = asFieldGroup(
      totalsOf(asSelect(totalsHierarchy).query).groupBy[0]
    );
    assert.strictEqual(hierarchyGroup.hierarchy, 'none');
    parseFail(
      'ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт ИТОГИ СУММА(А) ПО ОБЩИЕ',
      'invalid',
      'ИТОГИ'
    );
    const intoWithOrder = parseOk('ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт УПОРЯДОЧИТЬ ПО 1');
    assert.strictEqual(asSelect(intoWithOrder).into, 'Вт');
    assert.strictEqual(asSelect(intoWithOrder).query.orderBy.length, 1);
    parseFail('ВЫБРАТЬ 1 ОБЪЕДИНИТЬ ВЫБРАТЬ 2 ПОМЕСТИТЬ Вт', 'invalid', 'ПОМЕСТИТЬ');
    const intoWithUnion = parseOk('ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт ОБЪЕДИНИТЬ ВЫБРАТЬ 2');
    assert.strictEqual(asSelect(intoWithUnion).into, 'Вт');
    assert.strictEqual(asSelect(intoWithUnion).query.unions.length, 1);

    const totalsByOverall = parseOk('ВЫБРАТЬ 1 ИЗ Т ИТОГИ ПО ОБЩИЕ');
    const overallTotals = totalsOf(asSelect(totalsByOverall).query);
    assert.deepStrictEqual(overallTotals.aggregates, []);
    assert.deepStrictEqual(overallTotals.groupBy, [{ kind: 'overall' }]);
    assert.strictEqual(
      generateQueryDocument(totalsByOverall),
      ['ВЫБРАТЬ', '\t1', 'ИЗ', '\tТ', 'ИТОГИ', 'ПО', '\tОБЩИЕ'].join('\n')
    );
    assert.deepStrictEqual(parseOk(generateQueryDocument(totalsByOverall)), totalsByOverall);
    assert.strictEqual(
      generateQueryDocument(parseOk(generateQueryDocument(totalsByOverall))),
      generateQueryDocument(totalsByOverall)
    );

    const totalsByFieldSource =
      'ВЫБРАТЬ 1 ИЗ Т ИТОГИ ПО // перед группировкой\n Т.А ИЕРАРХИЯ, ОБЩИЕ // хвост\n;';
    const totalsByField = parseOk(totalsByFieldSource);
    assertCommentsPreserved(totalsByFieldSource, totalsByField);
    const fieldTotals = totalsOf(asSelect(totalsByField).query);
    assert.deepStrictEqual(fieldTotals.aggregates, []);
    assert.strictEqual(fieldTotals.groupBy.length, 2);
    assert.strictEqual(asFieldGroup(fieldTotals.groupBy[0]).hierarchy, 'hierarchy');
    assert.strictEqual(fieldTotals.groupBy[1].kind, 'overall');
    const totalsByFieldGenerated = generateQueryDocument(totalsByField);
    assert.deepStrictEqual(parseOk(totalsByFieldGenerated), totalsByField);
    assert.strictEqual(generateQueryDocument(parseOk(totalsByFieldGenerated)), totalsByFieldGenerated);

    const totalsInExpression = parseExprOk('(ВЫБРАТЬ 1 ИЗ Т ИТОГИ ПО ОБЩИЕ)');
    assert.strictEqual(
      formatQueryExpression(totalsInExpression),
      '(ВЫБРАТЬ 1 ИЗ Т ИТОГИ ПО ОБЩИЕ)'
    );
    assert.deepStrictEqual(parseExprOk(formatQueryExpression(totalsInExpression)), totalsInExpression);
  });

  test('источники: подзапросы в ИЗ/ГДЕ/ИМЕЮЩИЕ/ПО/выборе/ВЫБОР, параметры и виртуальные таблицы', () => {
    const source = [
      'ВЫБРАТЬ',
      '\tП.Поле,',
      '\t(ВЫБРАТЬ МАКС(C.Поле) ИЗ Справочник.С КАК C) КАК МаксПоле,',
      '\tВЫБОР КОГДА (ВЫБРАТЬ 1) = 1 ТОГДА 1 ИНАЧЕ 0 КОНЕЦ КАК Флаг',
      'ИЗ',
      '\t(ВЫБРАТЬ Т.Поле ИЗ Справочник.Т КАК Т ГДЕ Т.Поле В (ВЫБРАТЬ Б.Поле ИЗ Справочник.Б КАК Б)) КАК П',
      '\tЛЕВОЕ СОЕДИНЕНИЕ РегистрНакопления.ТоварыНаСкладах.Остатки(&Дата, Условие.Склад = &Склад) КАК О',
      '\t\tПО О.Номенклатура = П.Поле',
      'ГДЕ П.Поле В (ВЫБРАТЬ Значение ИЗ РегистрСведений.Значения.СрезПоследних(&Дата) КАК З)',
      'СГРУППИРОВАТЬ ПО П.Поле',
      'ИМЕЮЩИЕ П.Поле В (ВЫБРАТЬ Поле ИЗ Справочник.Проверка КАК П2)',
    ].join('\n');
    const document = parseOk(source);
    const query = asSelect(document).query;
    const from = fromOf(asSelect(document));
    const subquerySource = asSubquerySource(from.source);
    assert.strictEqual(subquerySource.alias, 'П');
    assert.strictEqual(subquerySource.query.head.from?.source.kind, 'table');
    const innerInWhere = asInExpression(subquerySource.query.head.where);
    assert.ok('head' in innerInWhere.target);
    const join = from.joins[0];
    const virtual = asTable(join.source);
    assert.strictEqual(virtual.table, 'РегистрНакопления.ТоварыНаСкладах.Остатки');
    assert.strictEqual(virtual.alias, 'О');
    assert.strictEqual(virtual.parameters?.length, 2);
    assert.strictEqual(join.condition?.kind, 'binary');
    const selectSubquery = asSubqueryExpression(query.head.select[1].expression);
    assert.strictEqual(selectSubquery.query.head.select.length, 1);
    const caseExpression = asCaseExpression(query.head.select[2].expression);
    assert.strictEqual(caseExpression.branches[0].when.kind, 'binary');
    assert.strictEqual(caseExpression.otherwise?.kind, 'literal');
    assert.notStrictEqual(query.head.where, undefined);
    const having = asInExpression(query.head.having);
    assert.ok('head' in having.target);

    const simpleSource = parseOk('ВЫБРАТЬ 1 ИЗ Таблица');
    const simpleFrom = fromOf(asSelect(simpleSource));
    assert.strictEqual(asTable(simpleFrom.source).alias, undefined);

    const commaQuery = parseOk(
      'ВЫБРАТЬ Т.А, У.А ИЗ Справочник.Т КАК Т, Справочник.У КАК У ГДЕ Т.А = У.А'
    );
    const commaFrom = fromOf(asSelect(commaQuery));
    assert.strictEqual(commaFrom.source.kind === 'table' ? commaFrom.source.table : '', 'Справочник.Т');
    assert.strictEqual(commaFrom.joins.length, 1);
    assert.strictEqual(commaFrom.joins[0].kind, 'cross');
    assert.strictEqual(commaFrom.joins[0].condition, undefined);
    assert.strictEqual(
      commaFrom.joins[0].source.kind === 'table' ? commaFrom.joins[0].source.table : '',
      'Справочник.У'
    );
    const commaComments = parseOk(
      'ВЫБРАТЬ 1 ИЗ Справочник.Т // до запятой\n, // после запятой\nСправочник.У'
    );
    const commentsFrom = fromOf(asSelect(commaComments));
    assert.deepStrictEqual(commentsFrom.source.comments, [{ kind: 'line', raw: '// до запятой' }]);
    assert.deepStrictEqual(commentsFrom.joins[0].source.comments, [{ kind: 'line', raw: '// после запятой' }]);

    const repeatedCommaSource =
      'ВЫБРАТЬ 1 ИЗ Справочник.Т КАК Т, Справочник.У КАК У // перед второй запятой\n, Справочник.Z КАК Z';
    const repeatedComma = parseOk(repeatedCommaSource);
    assertCommentsPreserved(repeatedCommaSource, repeatedComma);
    const repeatedFrom = fromOf(asSelect(repeatedComma));
    assert.strictEqual(repeatedFrom.joins.length, 2);
    assert.deepStrictEqual(repeatedFrom.joins[0].source.comments, [
      { kind: 'line', raw: '// перед второй запятой' },
    ]);

    parseFail('ВЫБРАТЬ 1 ИЗ (ВЫБРАТЬ 1)', 'invalid', 'псевдоним');
    parseFail('ВЫБРАТЬ 1 ИЗ (ВЫБРАТЬ 1) КАК', 'invalid', 'псевдоним');
    parseFail('ВЫБРАТЬ 1 ИЗ (ВЫБРАТЬ 1) КАК ГДЕ', 'invalid', 'псевдоним');
    parseFail('ВЫБРАТЬ 1 ИЗ Таблица КАК', 'invalid', 'псевдоним');
    parseFail('ВЫБРАТЬ 1 ИЗ Таблица КАК ВЫБРАТЬ', 'invalid', 'псевдоним');
    parseFail('ВЫБРАТЬ 1 ИЗ (ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт) КАК П', 'invalid', 'ПОМЕСТИТЬ');
  });

  test('источник-параметр &Таблица сохраняется при разборе и генерации', () => {
    const source = 'ВЫБРАТЬ Т.Код ПОМЕСТИТЬ Вт ИЗ &Таблица КАК Т';
    const document = parseOk(source);
    const table = asTable(fromOf(asSelect(document)).source);
    assert.strictEqual(table.table, '&Таблица');
    assert.strictEqual(table.alias, 'Т');
    assert.strictEqual(
      generateQueryDocument(document),
      'ВЫБРАТЬ\n\tТ.Код\nПОМЕСТИТЬ Вт\nИЗ\n\t&Таблица КАК Т'
    );

    const commented = parseOk('ВЫБРАТЬ 1 ИЗ // перед параметром\n&Таблица Т');
    const commentedTable = asTable(fromOf(asSelect(commented)).source);
    assert.strictEqual(commentedTable.table, '&Таблица');
    assert.strictEqual(commentedTable.alias, 'Т');
    assert.deepStrictEqual(commentedTable.comments, [
      { kind: 'line', raw: '// перед параметром' },
    ]);
    const aliasCommented = parseOk('ВЫБРАТЬ 1 ИЗ &Таблица // перед псевдонимом\nТ');
    const aliasCommentedTable = asTable(fromOf(asSelect(aliasCommented)).source);
    assert.strictEqual(aliasCommentedTable.alias, 'Т');
    assert.deepStrictEqual(aliasCommentedTable.comments, [
      { kind: 'line', raw: '// перед псевдонимом' },
    ]);
    parseFail('ВЫБРАТЬ 1 ИЗ &Таблица.Поле', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИЗ &Таблица КАК', 'invalid', 'псевдоним');
  });

  test('пропущенные позиционные параметры таблицы: начало, середина и конец списка', () => {
    const document = parseOk(
      'ВЫБРАТЬ QuantityBalance ИЗ AccumulationRegister.Inventory.Balance(, Item = &Item)'
    );
    const table = asTable(fromOf(asSelect(document)).source);
    assert.strictEqual(table.table, 'AccumulationRegister.Inventory.Balance');
    const parameters = table.parameters;
    assert.ok(parameters !== undefined);
    assert.strictEqual(parameters.length, 2);
    assert.strictEqual(parameters[0], null);
    assert.strictEqual(parameters[1]?.kind, 'binary');
    const generated = generateQueryDocument(document);
    assert.ok(generated.includes('Balance(, Item = &Item)'), generated);
    assert.deepStrictEqual(parseOk(generated), document);
    assert.strictEqual(generateQueryDocument(parseOk(generated)), generated);

    const cases: readonly [string, readonly (string | null)[]][] = [
      ['ВЫБРАТЬ 1 ИЗ Функция(, 2) КАК Ф', [null, '2']],
      ['ВЫБРАТЬ 1 ИЗ Функция(1, , 3) КАК Ф', ['1', null, '3']],
      ['ВЫБРАТЬ 1 ИЗ Функция(1, ) КАК Ф', ['1', null]],
      ['ВЫБРАТЬ 1 ИЗ Функция(,) КАК Ф', [null, null]],
    ];
    for (const [source, expectedKinds] of cases) {
      const parsed = parseOk(source);
      const src = asTable(fromOf(asSelect(parsed)).source);
      assert.deepStrictEqual(
        src.parameters?.map((parameter) =>
          parameter === null ? null : parameter.kind === 'literal' && parameter.literalKind === 'number'
            ? parameter.raw
            : parameter.kind
        ),
        expectedKinds,
        source
      );
      const text = generateQueryDocument(parsed);
      const reparsed = parseOk(text);
      assert.deepStrictEqual(reparsed, parsed, text);
      assert.strictEqual(generateQueryDocument(reparsed), text, text);
    }

    for (const source of [
      'ВЫБРАТЬ 1 ИЗ Функция(//c\n, 2) КАК Ф',
      'ВЫБРАТЬ 1 ИЗ Функция(1, //c\n) КАК Ф',
      'ВЫБРАТЬ 1 ИЗ Функция(//c\n, //d\n) КАК Ф',
      'ВЫБРАТЬ 1 ИЗ Функция(1 //c\n) КАК Ф',
      'ВЫБРАТЬ 1 ИЗ Функция(1 //c\n, 2) КАК Ф',
    ]) {
      const parsed = parseOk(source);
      assertCommentsPreserved(source, parsed);
      const text = generateQueryDocument(parsed);
      assert.deepStrictEqual(parseOk(text), parsed, text);
      assert.strictEqual(generateQueryDocument(parseOk(text)), text);
    }
  });

  test('явное соединение с источником через запятую и комментарием перед запятой', () => {
    {
      const source = [
        'ВЫБРАТЬ 1',
        'ИЗ Справочник.Т КАК Т',
        'ЛЕВОЕ СОЕДИНЕНИЕ Справочник.У КАК У ПО Т.А = У.А',
        '// перед запятой',
        ', Справочник.Z КАК Z',
      ].join('\n');
      const document = parseOk(source);
      const from = fromOf(asSelect(document));
      assert.deepStrictEqual(from.joins.map((join) => join.kind), ['left', 'cross']);
      const left = from.joins[0];
      if (left.kind !== 'left') {
        assert.fail('ожидалось явное левое соединение');
      }
      assert.strictEqual(left.source.comments, undefined);
      if (left.condition.kind !== 'binary') {
        assert.fail('ожидалось бинарное условие ПО');
      }
      assert.strictEqual(left.condition.right.comments?.length, 1);
      assert.deepStrictEqual(astComments(document), sourceComments(source));
      const generated = generateQueryDocument(document);
      const reparsed = parseQueryDocument(generated);
      if (!reparsed.ok) {
        assert.fail(`Сгенерированный текст не разобрался:\n${generated}\n${reparsed.reason}`);
      }
      assert.deepStrictEqual(reparsed.document, document, generated);
      assert.strictEqual(generateQueryDocument(reparsed.document), generated);
    }

    const valid = parseOk(
      'ВЫБРАТЬ 1 ИЗ Т ЛЕВОЕ СОЕДИНЕНИЕ У КАК У ПО 1 = 1, Z'
    );
    assert.deepStrictEqual(fromOf(asSelect(valid)).joins.map((join) => join.kind), [
      'left',
      'cross',
    ]);
  });

  test('лимит глубины вложенности подзапросов даёт unsupported без падения', () => {
    const build = (depth: number): string => {
      if (depth === 0) {
        return 'Таблица';
      }
      return `(ВЫБРАТЬ 1 ИЗ ${build(depth - 1)}) КАК В${String(depth)}`;
    };
    const source = `ВЫБРАТЬ 1 ИЗ ${build(8)}`;
    const ok = parseQueryDocument(source);
    assert.strictEqual(ok.ok, true);

    const tooDeep = `ВЫБРАТЬ 1 ИЗ ${build(70)}`;
    parseFail(tooDeep, 'unsupported', 'вложенност');
  });

  test('глубокая вложенность скобок ограничена лимитом с unsupported и без stack overflow', () => {
    const deepParens = `ВЫБРАТЬ ${'('.repeat(70)}1${')'.repeat(70)}`;
    parseFail(deepParens, 'unsupported', 'вложенност');
    const deepExpression = `${'('.repeat(70)}1${')'.repeat(70)}`;
    const expressionReason = parseExprFail(deepExpression);
    assert.ok(expressionReason.includes('вложенност'), expressionReason);
    const boundary = parseOk(`ВЫБРАТЬ ${'('.repeat(60)}1${')'.repeat(60)}`);
    assert.strictEqual(asSelect(boundary).query.head.select.length, 1);
  });

  test('большой запрос с сотнями полей разбирается и генерируется без падений', () => {
    const fieldCount = 400;
    const fields = Array.from(
      { length: fieldCount },
      (_, index) => `\tТ.Поле${String(index)} КАК Поле${String(index)}`
    ).join(',\n');
    const source = `ВЫБРАТЬ\n${fields}\nИЗ\n\tСправочник.БольшаяТаблица КАК Т\nУПОРЯДОЧИТЬ ПО\n\tТ.Поле0`;
    const document = parseOk(source);
    const statement = asSelect(document);
    assert.strictEqual(statement.query.head.select.length, fieldCount);
    assert.strictEqual(statement.query.head.select[fieldCount - 1].alias, `Поле${String(fieldCount - 1)}`);
    const generated = generateQueryDocument(document);
    const reparsed = parseOk(generated);
    assert.deepStrictEqual(reparsed, document);
    assert.strictEqual(generateQueryDocument(reparsed), generated);
  });

  test('комментарии // во всех позициях сохраняются без потерь', () => {
    const source = [
      '// ведущий',
      'ВЫБРАТЬ // после выбрать',
      '\t// перед полем',
      '\tТ.А КАК А, // после поля',
      '\tТ.Б',
      'ИЗ // перед источником',
      '\tСправочник.Т // перед как',
      '\tКАК Т',
      '\tЛЕВОЕ // внутри соединения',
      '\tСОЕДИНЕНИЕ',
      '\t\t(ВЫБРАТЬ Т2.А ИЗ Справочник.Т2 КАК Т2 // перед закрытием',
      '\t\t) КАК С',
      '\t\tПО Т.А = С.А // после условия',
      'ГДЕ Т.Б > 0 // перед группировкой',
      'СГРУППИРОВАТЬ ПО // перед полем группы',
      '\tТ.А',
      'ИМЕЮЩИЕ СУММА(Т.Б) > 0',
      'УПОРЯДОЧИТЬ ПО // перед порядком',
      '\tТ.А УБЫВ // после направления',
      'АВТОУПОРЯДОЧИВАНИЕ // перед итогами',
      'ИТОГИ СУММА(// внутри суммы',
      '\tТ.Б), // перед вторым агрегатом',
      '\tКОЛИЧЕСТВО(*)',
      'ПО // перед группой',
      '\tОБЩИЕ, // перед полем итога',
      '\tТ.А ИЕРАРХИЯ',
      '; // после точки с запятой',
      'ВЫБРАТЬ 1;',
      '// хвост',
      '// конец',
    ].join('\n');
    const document = parseOk(source);
    assertCommentsPreserved(source, document);
    const first = asSelect(document, 0);
    assert.strictEqual(first.comments?.[0].raw, '// ведущий');
    assert.ok(document.trailingComments?.some((comment) => comment.raw === '// хвост'));
    assert.ok(document.trailingComments?.some((comment) => comment.raw === '// конец'));
    const second = asSelect(document, 1);
    assert.ok(second.comments?.some((comment) => comment.raw === '// после точки с запятой'));
    assert.strictEqual(document.statements.length, 2);

    const unionSource = [
      'ВЫБРАТЬ 1 // до объединения',
      'ОБЪЕДИНИТЬ // между объединением и все',
      'ВСЕ // перед ветвью',
      'ВЫБРАТЬ 2',
    ].join('\n');
    const unionDocument = parseOk(unionSource);
    assertCommentsPreserved(unionSource, unionDocument);
    const union = asSelect(unionDocument).query.unions[0];
    assert.deepStrictEqual(union.comments?.map((comment) => comment.raw), [
      '// до объединения',
      '// между объединением и все',
    ]);
    assert.deepStrictEqual(union.branch.comments?.map((comment) => comment.raw), [
      '// перед ветвью',
    ]);

    const onlyCommentsInside = parseOk('ВЫБРАТЬ //а\n1 //б');
    assertCommentsPreserved('ВЫБРАТЬ //а\n1 //б', onlyCommentsInside);
    const lineInExpression = 'ВЫБРАТЬ 1 ИЗ Т ГДЕ Т.А = // строка\n 1';
    assertCommentsPreserved(lineInExpression, parseOk(lineInExpression));
  });

  test('комментарии перед ключевыми словами секций и после последней инструкции', () => {
    const cases = [
      'ВЫБРАТЬ 1 //c\n ИЗ Т',
      'ВЫБРАТЬ 1 ИЗ Т //c\n ГДЕ Т.А = 1',
      'ВЫБРАТЬ 1 ИЗ Т ГДЕ Т.А = 1 //c\n СГРУППИРОВАТЬ ПО Т.А',
      'ВЫБРАТЬ 1 ИЗ Т СГРУППИРОВАТЬ ПО Т.А //c\n ИМЕЮЩИЕ СУММА(Т.А) > 0',
      'ВЫБРАТЬ 1 ИЗ Т УПОРЯДОЧИТЬ ПО Т.А //c\n УБЫВ',
      'ВЫБРАТЬ 1 ИЗ Т УПОРЯДОЧИТЬ ПО Т.А //c\n АВТОУПОРЯДОЧИВАНИЕ',
      'ВЫБРАТЬ 1 ИЗ Т УПОРЯДОЧИТЬ ПО Т.А //c\n ИТОГИ СУММА(Т.А) ПО ОБЩИЕ',
      'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(Т.А) ПО Т.А //c\n ТОЛЬКО ИЕРАРХИЯ',
      'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(Т.А) ПО //c\n ОБЩИЕ',
      'ВЫБРАТЬ 1 ИЗ Т ЛЕВОЕ //c\n СОЕДИНЕНИЕ У КАК У ПО Т.А = У.А',
      'ВЫБРАТЬ 1 ИЗ Т ЛЕВОЕ СОЕДИНЕНИЕ У КАК У //c\n ПО Т.А = У.А',
      'ВЫБРАТЬ 1 ИЗ Т ЛЕВОЕ СОЕДИНЕНИЕ У КАК У ПО //c\n Т.А = У.А',
      'ВЫБРАТЬ 1 ИЗ Т КАК //c\n Т',
      'ВЫБРАТЬ 1 //c\n ПОМЕСТИТЬ Вт',
      'ВЫБРАТЬ 1 ПОМЕСТИТЬ //c\n Вт',
      'ВЫБРАТЬ 1 //c\n ПОМЕСТИТЬ //d\n Вт',
      'ВЫБРАТЬ 1 ИЗ Функция //c\n (1, //c2\n 2 //c3\n) КАК Ф',
      'ВЫБРАТЬ //c\n РАЗЛИЧНЫЕ 1',
      'ВЫБРАТЬ РАЗЛИЧНЫЕ //c\n ПЕРВЫЕ 5 1',
      'ВЫБРАТЬ ПЕРВЫЕ //c\n 5 1',
      'ВЫБРАТЬ 1 КАК //c\n А',
      'ВЫБРАТЬ 1 ИЗ Т ГДЕ Т.А В (1 //c\n, //c2\n 2)',
      'ВЫБРАТЬ 1 ИЗ Т ГДЕ Т.А В (ВЫБРАТЬ 1 //c\n)',
      'ВЫБРАТЬ 1 FROM T LEFT JOIN U AS Uc ON //c\n T.A = Uc.A',
      'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) ПО Т.А, //c\n ОБЩИЕ',
      'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) ПО Т.А //c\n ИЕРАРХИЯ',
      'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) ПО ОБЩИЕ //c\n;',
      'ВЫБРАТЬ 1 //c\n;',
      'ВЫБРАТЬ 1 ИЗ Т //c\n;',
      'ВЫБРАТЬ 1 ИЗ Т ГДЕ Т.А = 1 //c\n;',
      'ВЫБРАТЬ 1 ИЗ Т ГДЕ Т.А В (1 //c\n);',
      'ВЫБРАТЬ 1 ИЗ Т СГРУППИРОВАТЬ ПО Т.А //c\n;',
      'ВЫБРАТЬ 1 ИЗ Т СГРУППИРОВАТЬ ПО Т.А ИМЕЮЩИЕ СУММА(Т.А) > 0 //c\n;',
      'ВЫБРАТЬ (ВЫБРАТЬ 1) //c\n;',
      'ВЫБРАТЬ 1 ГДЕ Т.А В (ВЫБРАТЬ 1) //c\n;',
      'ВЫБРАТЬ 1 ИЗ (ВЫБРАТЬ 1) КАК П //c\n;',
      'ВЫБРАТЬ 1 ИЗ Т ЛЕВОЕ СОЕДИНЕНИЕ У КАК У ПО Т.А = У.А //c\n;',
      'ВЫБРАТЬ 1 ИЗ Функция() КАК //c\n Ф',
      'ВЫБРАТЬ 1 ИЗ Функция(1) КАК //c\n Ф',
      'ВЫБРАТЬ 1 ИЗ Функция(1) КАК Ф //c\n;',
      'ВЫБРАТЬ 1 УПОРЯДОЧИТЬ ПО 1 //c\n;',
      'ВЫБРАТЬ 1 //c\n АВТОУПОРЯДОЧИВАНИЕ',
      'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) //c\n КАК //d\n Итог ПО ОБЩИЕ',
      'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) //c\n, //d\n СУММА(2) ПО ОБЩИЕ',
      'УНИЧТОЖИТЬ //c\n Вт //d\n;',
      '// до\nВЫБРАТЬ 1\n// после',
    ];
    for (const source of cases) {
      assertCommentsPreserved(source, parseOk(source));
    }
  });

  test('ошибки синтаксиса: скобки, строки, комментарии, обязательные секции, списки и псевдонимы', () => {
    parseFail('ВЫБРАТЬ (1', 'invalid', 'скоб');
    parseFail('ВЫБРАТЬ 1)', 'invalid', 'скоб');
    parseFail('ВЫБРАТЬ 1 ИЗ Т ГДЕ (Т.А = 1', 'invalid', 'скоб');
    parseFail('ВЫБРАТЬ "незакрыта', 'invalid', 'строк');
    // Блочных комментариев в языке запросов нет: `/* ... */` — синтаксическая ошибка.
    parseFail('ВЫБРАТЬ 1 /* не комментарий */', 'invalid');
    parseFail('ВЫБРАТЬ 1 // строка\n/* не комментарий */', 'invalid');
    parseFail('ВЫБРАТЬ', 'invalid', 'выбор');
    parseFail('ВЫБРАТЬ ;', 'invalid', 'выбор');
    parseFail('ВЫБРАТЬ ИЗ Т', 'invalid', 'выбор');
    parseFail('ВЫБРАТЬ 1, ИЗ Т', 'invalid');
    parseFail('ВЫБРАТЬ , 1', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИЗ', 'invalid', 'источник');
    parseFail('ВЫБРАТЬ 1 ИЗ ;', 'invalid', 'источник');
    parseFail('ВЫБРАТЬ 1 ГДЕ', 'invalid', 'ГДЕ');
    parseFail('ВЫБРАТЬ 1 ГДЕ 1 +', 'invalid');
    parseFail('ВЫБРАТЬ 1 СГРУППИРОВАТЬ 1', 'invalid', 'ПО');
    parseFail('ВЫБРАТЬ 1 СГРУППИРОВАТЬ ПО', 'invalid', 'группировк');
    parseFail('ВЫБРАТЬ 1 СГРУППИРОВАТЬ ПО 1,', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИМЕЮЩИЕ', 'invalid', 'ИМЕЮЩИЕ');
    parseFail('ВЫБРАТЬ 1 УПОРЯДОЧИТЬ 1', 'invalid', 'ПО');
    parseFail('ВЫБРАТЬ 1 УПОРЯДОЧИТЬ ПО', 'invalid', 'сортировк');
    parseFail('ВЫБРАТЬ 1 УПОРЯДОЧИТЬ ПО 1,', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИТОГИ', 'invalid', 'ИТОГИ');
    parseFail('ВЫБРАТЬ 1 ИТОГИ ПО', 'invalid', 'ИТОГИ');
    parseFail('ВЫБРАТЬ 1 ИТОГИ СУММА(1) ПО', 'invalid', 'ИТОГИ');
    parseFail('ВЫБРАТЬ 1 ИТОГИ СУММА(1) ПО 1,', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИТОГИ СУММА() ПО ОБЩИЕ', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИТОГИ СРЕДНЕЕ(1, 2) ПО ОБЩИЕ', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИТОГИ СУММА(1), ПО ОБЩИЕ', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИТОГИ , ПО ОБЩИЕ', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИТОГИ СУММА(1) КАК 2 ПО ОБЩИЕ', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИТОГИ СУММА(1) КАК ГДЕ ПО ОБЩИЕ', 'invalid');
    const customTotal = parseOk('ВЫБРАТЬ 1 ИТОГИ НЕИЗВЕСТНО(1) / 2 КАК Итог ПО ОБЩИЕ');
    const customItem = totalsOf(asSelect(customTotal).query).aggregates[0];
    assert.strictEqual(customItem.alias, 'Итог');
    assert.strictEqual(customItem.expression.kind, 'binary');
    parseFail('ВЫБРАТЬ 1 ИТОГИ СУММА(1) ПО Т.А ТОЛЬКО', 'invalid', 'ИЕРАРХИЯ');
    parseFail('ВЫБРАТЬ 1 ИТОГИ СУММА(1) ПО Т.А,', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИЗ Т ЛЕВОЕ СОЕДИНЕНИЕ У КАК У', 'invalid', 'ПО');
    parseFail('ВЫБРАТЬ 1 ИЗ Т ЛЕВОЕ СОЕДИНЕНИЕ У КАК У ПО', 'invalid', 'условие');
    parseFail('ВЫБРАТЬ 1 ИЗ Т ВНЕШНЕЕ У КАК У ПО 1 = 1', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИЗ Т OUTER LEFT JOIN У КАК У ПО 1 = 1', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИЗ Т ВНЕШНЕЕ СОЕДИНЕНИЕ У КАК У ПО 1 = 1', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИЗ Т OUTER JOIN У КАК У ПО 1 = 1', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИЗ Т INNER OUTER JOIN У КАК У ПО 1 = 1', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИЗ Т ВНУТРЕННЕЕ ВНЕШНЕЕ СОЕДИНЕНИЕ У КАК У ПО 1 = 1', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИЗ Т ЛЕВОЕ ПРАВОЕ СОЕДИНЕНИЕ У КАК У ПО 1 = 1', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИЗ Т,', 'invalid', 'источник');
    parseFail('ВЫБРАТЬ 1 КАК', 'invalid', 'псевдоним');
    parseFail('ВЫБРАТЬ 1 КАК 2', 'invalid', 'псевдоним');
    parseFail('ВЫБРАТЬ 1 КАК ГДЕ', 'invalid', 'псевдоним');
    parseFail('ВЫБРАТЬ 1 КАК NULL', 'invalid', 'псевдоним');
    parseFail('ВЫБРАТЬ 1 2', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИЗ Т ГДЕ Т.А = 1 2', 'invalid');
    parseFail('ВЫБРАТЬ 1 # 2', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИЗ Т КАК Т.У', 'invalid');
    parseFail('ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт.Имя', 'invalid');
    parseFail('ВЫБРАТЬ 1 ПОМЕСТИТЬ ГДЕ', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИТОГИ СУММА(1) ПО ОБЩИЕ ИЕРАРХИЯ', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИЗ (ВЫБРАТЬ 1 ; ) КАК П', 'invalid', 'скоб');
    parseFail('ВЫБРАТЬ 1 ИЗ (ВЫБРАТЬ) КАК П', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИЗ Функция(1;)', 'invalid', 'скоб');
    parseFail('ВЫБРАТЬ 1 ИЗ Функция(1', 'invalid', 'скоб');
    parseFail('ВЫБРАТЬ 1 ИЗ Функция(;)', 'invalid', 'параметр');
    parseFail('ВЫБРАТЬ 1 ИЗ Таблица КАК 2', 'invalid', 'псевдоним');
    parseFail('ВЫБРАТЬ 1 ИЗ Т ЛЕВОЕ 2', 'invalid');
    parseFail(
      'ВЫБРАТЬ 1 ИЗ Т ВНУТРЕННЕЕ ВНЕШНЕЕ ЛЕВОЕ ПРАВОЕ СОЕДИНЕНИЕ У КАК У ПО 1 = 1',
      'invalid'
    );
    parseFail('ВЫБРАТЬ 1 ИЗ Т УПОРЯДОЧИТЬ ПО Т.А NEXT', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИТОГИ 1(А) ПО ОБЩИЕ', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИТОГИ СУММА 1 ПО ОБЩИЕ', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИТОГИ СУММА', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИТОГИ СУММА(1;) ПО ОБЩИЕ', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИТОГИ СУММА(1) ОБЩИЕ', 'invalid');
    parseFail('ВЫБРАТЬ 1 ИТОГИ КОЛИЧЕСТВО(*, 1) ПО ОБЩИЕ', 'invalid');
    parseFail('ВЫБРАТЬ 1 ОБЪЕДИНИТЬ', 'invalid', 'Ожидается ВЫБРАТЬ');
    parseFail('ВЫБРАТЬ 1 ОБЪЕДИНИТЬ 2', 'invalid', 'Ожидается ВЫБРАТЬ');
    parseFail('ВЫБРАТЬ 1, УБЫВ', 'invalid', 'Пустое поле выбора');
    parseFail('ВЫБРАТЬ 1 ИЗ Справочник.', 'invalid', 'части таблицы');
    parseFail('ВЫБРАТЬ 1 ИЗ Справочник.2', 'invalid', 'части таблицы');
    parseFail('1', 'invalid', 'Ожидается ВЫБРАТЬ');
  });

  test('parseQueryExpression: выражения и подзапросы через хост', () => {
    const expression = parseExprOk(
      'Т.А = 1 И Т.Б В (ВЫБРАТЬ А ИЗ Справочник.Т КАК Т)'
    );
    assert.strictEqual(expression.kind, 'binary');
    const formatted = formatQueryExpression(expression);
    const reparsedExpression = parseExprOk(formatted);
    assert.deepStrictEqual(reparsedExpression, expression);
    assert.strictEqual(formatQueryExpression(reparsedExpression), formatted);

    const subqueryOnly = asSubqueryExpression(parseExprOk('(ВЫБРАТЬ 1)'));
    assert.strictEqual(subqueryOnly.query.head.select.length, 1);

    assert.ok(astComments(parseExprOk('Т.А В (ВЫБРАТЬ 1 //c\n)')).includes('//c'));
    assert.ok(astComments(parseExprOk('1 //хвост')).includes('//хвост'));

    const nestedReason = parseExprFail('Т.А В (ВЫБРАТЬ 1 ИЗ (ВЫБРАТЬ))');
    assert.ok(nestedReason.length > 0);
    parseExprFail('');
    const unbalancedReason = parseExprFail('(1');
    assert.ok(unbalancedReason.toLowerCase().includes('скоб'));
    parseExprFail('(ВЫБРАТЬ 1 ; )');
    parseExprFail('"abc');
    parseExprFail('1 /*abc');
    parseExprFail('1 2');
  });

  test('комментарии в star-агрегате ИТОГИ и хвосте объединения, cross-соединения и ИТОГИ по полю', () => {
    const starAggregateSource =
      'ВЫБРАТЬ 1 ИЗ Т ИТОГИ КОЛИЧЕСТВО(// до звёздочки\n *) ПО Т.А';
    const starAggregateDocument = parseOk(starAggregateSource);
    assertCommentsPreserved(starAggregateSource, starAggregateDocument);
    const starAggregate = totalsOf(asSelect(starAggregateDocument).query).aggregates[0];
    assert.deepStrictEqual(starAggregate.expression, {
      kind: 'call',
      name: 'КОЛИЧЕСТВО',
      distinct: false,
      star: true,
      arguments: [],
      comments: [{ kind: 'line', raw: '// до звёздочки' }],
    });

    const unionSource =
      'ВЫБРАТЬ 1 // до объединения\nОБЪЕДИНИТЬ ВЫБРАТЬ 2 // хвост объединения\n;';
    const unionDocument = parseOk(unionSource);
    assertCommentsPreserved(unionSource, unionDocument);
    const unionQuery = asSelect(unionDocument).query;
    assert.strictEqual(unionQuery.unions.length, 1);
    assert.deepStrictEqual(astComments(unionQuery.unions[0].branch.select[0].expression), [
      '// хвост объединения',
    ]);

    const crossSource =
      'ВЫБРАТЬ 1 ИЗ Справочник.Т КАК Т, Справочник.У КАК У // хвост соединения\n;';
    const crossDocument = parseOk(crossSource);
    assertCommentsPreserved(crossSource, crossDocument);
    const crossJoin = fromOf(asSelect(crossDocument)).joins[0];
    assert.strictEqual(crossJoin.kind, 'cross');
    assert.deepStrictEqual(astComments(crossJoin.source), ['// хвост соединения']);

    const totalsSource = 'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) ПО Т.А // хвост итогов\n;';
    const totalsDocument = parseOk(totalsSource);
    assertCommentsPreserved(totalsSource, totalsDocument);
    const totalsGroup = asFieldGroup(totalsOf(asSelect(totalsDocument).query).groupBy[0]);
    assert.deepStrictEqual(astComments(totalsGroup.expression), ['// хвост итогов']);
  });

  test('звёздочка списка выбора: комментарии и завершение перед запятой, ; и )', () => {
    const commaDocument = parseOk('ВЫБРАТЬ *, Т.А ИЗ Т');
    const commaSelect = asSelect(commaDocument).query.head.select;
    assert.strictEqual(commaSelect.length, 2);
    assert.deepStrictEqual(commaSelect[0].expression, { kind: 'name', parts: ['*'] });

    const semicolonDocument = parseOk('ВЫБРАТЬ *;');
    assert.deepStrictEqual(asSelect(semicolonDocument).query.head.select[0].expression, {
      kind: 'name',
      parts: ['*'],
    });

    const nestedDocument = parseOk('ВЫБРАТЬ 1 ИЗ (ВЫБРАТЬ *) КАК П');
    const nestedSource = asSubquerySource(fromOf(asSelect(nestedDocument)).source);
    assert.deepStrictEqual(nestedSource.query.head.select[0].expression, {
      kind: 'name',
      parts: ['*'],
    });

    const commentedStar = parseOk('ВЫБРАТЬ // перед звездой\n *');
    const starExpression = asSelect(commentedStar).query.head.select[0].expression;
    assert.deepStrictEqual(astComments(starExpression), ['// перед звездой']);
    const commentedQualified = parseOk('ВЫБРАТЬ Т // до точки\n . // перед звездой\n * ИЗ Т');
    const qualifiedExpression = asSelect(commentedQualified).query.head.select[0].expression;
    assert.deepStrictEqual(qualifiedExpression, {
      kind: 'name',
      parts: ['Т', '*'],
      comments: [
        { kind: 'line', raw: '// до точки' },
        { kind: 'line', raw: '// перед звездой' },
      ],
    });
  });

  test('SelectQueryParser: не-синтаксическая ошибка хоста пробрасывается, скан с index=0', () => {
    const tokens = tokenizeQueryStream('ВЫБРАТЬ (ВЫБРАТЬ 1)').tokens;
    const throwingHost: QueryExpressionParserHost = {
      parseSubquery: () => {
        throw new Error('сбой хоста');
      },
    };
    const parser = new SelectQueryParser(tokens, throwingHost, 0, {
      allowInto: true,
      captureHeadComments: false,
    });
    assert.throws(() => parser.parse(), /сбой хоста/);

    class ScanningParser extends SelectQueryParser {
      scanFromStart(stop: StopRules): number {
        return this.scanExpressionEnd(0, stop);
      }
    }
    const scanning = new ScanningParser(
      tokenizeQueryStream('ГДЕ 1').tokens,
      new QuerySubqueryHost(),
      0,
      { allowInto: false, captureHeadComments: false }
    );
    assert.strictEqual(scanning.scanFromStart(CLAUSE_STOP), 0);

    assert.deepStrictEqual(commentsOf(undefined), []);
    assert.strictEqual(keywordOf(undefined), undefined);
    assert.strictEqual(keywordOf(tokenizeQueryStream('1').tokens[0]), undefined);

    const unclosedSubquery = tokenizeQueryStream('(ВЫБРАТЬ 1').tokens;
    assert.deepStrictEqual(
      new QuerySubqueryHost().parseSubquery(unclosedSubquery, 0),
      { ok: false, reason: 'Не закрыта скобка подзапроса.' }
    );
  });

  test('вспомогательные привязки комментариев: пустые цели и краевые структуры', () => {
    const comment: QueryComment = { kind: 'line', raw: '//c' };
    const literal: QueryExpression = { kind: 'literal', literalKind: 'number', raw: '1' };
    const emptyQuery: QuerySelectQuery = {
      head: { distinct: false, select: [{ expression: literal }], from: null, groupBy: [] },
      unions: [],
      orderBy: [],
      autoOrder: false,
    };
    const sourceNoParams: QueryTableSource = { kind: 'table', table: 'Т' };
    assert.strictEqual(appendExpressionComments(literal, []), literal);
    assert.strictEqual(appendSourceComments(sourceNoParams, []), sourceNoParams);
    assert.strictEqual(prependSourceComments(sourceNoParams, []), sourceNoParams);
    assert.strictEqual(appendBranchComments(
      { distinct: false, select: [], from: null, groupBy: [] },
      []
    ).select.length, 0);

    const tableWithEmptyParams: QueryTableSource = { kind: 'table', table: 'Т', parameters: [] };
    assert.deepStrictEqual(appendSourceComments(tableWithEmptyParams, [comment]), {
      kind: 'table',
      table: 'Т',
      parameters: [],
      comments: [comment],
    });
    const tableWithParam: QueryTableSource = { kind: 'table', table: 'Т', parameters: [literal] };
    assert.deepStrictEqual(appendSourceComments(tableWithParam, [comment]), {
      kind: 'table',
      table: 'Т',
      parameters: [{ ...literal, comments: [comment] }],
    });
    const tableWithTrailingNulls: QueryTableSource = {
      kind: 'table',
      table: 'Т',
      parameters: [literal, null, null],
    };
    assert.deepStrictEqual(appendSourceComments(tableWithTrailingNulls, [comment]), {
      kind: 'table',
      table: 'Т',
      parameters: [{ ...literal, comments: [comment] }, null, null],
    });
    const tableWithAllNulls: QueryTableSource = {
      kind: 'table',
      table: 'Т',
      parameters: [null, null],
      comments: [{ kind: 'line', raw: '//old' }],
    };
    assert.deepStrictEqual(appendSourceComments(tableWithAllNulls, [comment]), {
      kind: 'table',
      table: 'Т',
      parameters: [null, null],
      comments: [{ kind: 'line', raw: '//old' }, comment],
    });
    const subquerySource: QuerySubquerySource = {
      kind: 'subquery',
      query: emptyQuery,
      alias: 'П',
    };
    const subqueryWithComment = appendSourceComments(subquerySource, [comment]);
    assert.ok(astComments(subqueryWithComment).includes(comment.raw));
    const prepended = prependSourceComments(
      { ...sourceNoParams, comments: [{ kind: 'line', raw: '//a' }] },
      [comment]
    );
    assert.deepStrictEqual(prepended.comments, [comment, { kind: 'line', raw: '//a' }]);

    const emptyBranch: QuerySelectBranch = {
      distinct: false,
      select: [],
      from: null,
      groupBy: [],
    };
    assert.deepStrictEqual(appendBranchComments(emptyBranch, [comment]), emptyBranch);
    const queryEmptyGroups: QuerySelectQuery = {
      ...emptyQuery,
      totals: { aggregates: [], groupBy: [] },
    };
    const withTotalsComment = appendQueryTrailingComments(queryEmptyGroups, [comment]);
    assert.deepStrictEqual(withTotalsComment.totals?.comments, [comment]);
    assert.strictEqual(appendQueryTrailingComments(emptyQuery, []), emptyQuery);
    const withPreTotals = appendQueryPreTotalsComments(emptyQuery, [comment]);
    assert.ok(astComments(withPreTotals).includes(comment.raw));
  });

  test('групповое вхождение (Выражение 1, ...) В/IN: AST, подзапрос, комментарии и roundtrip', () => {
    const source =
      'ВЫБРАТЬ 1 ИЗ Справочник.Т КАК Т ГДЕ (Т.А, Т.Б) В (ВЫБРАТЬ 1 КАК А, 2 КАК Б)';
    const document = parseOk(source);
    const inExpression = asInExpression(asSelect(document).query.head.where);
    assert.ok('values' in inExpression);
    if (!('values' in inExpression)) {
      assert.fail('ожидалось групповое вхождение');
    }
    assert.strictEqual(inExpression.values.length, 2);
    assert.strictEqual(inExpression.hierarchy, false);
    assert.strictEqual(inExpression.negated, false);
    assert.ok('head' in inExpression.target);
    if (!('head' in inExpression.target)) {
      assert.fail('ожидался подзапрос справа от В');
    }
    assert.strictEqual(inExpression.target.head.select.length, 2);
    const generated = generateQueryDocument(document);
    assert.deepStrictEqual(parseOk(generated), document);
    assert.strictEqual(generateQueryDocument(parseOk(generated)), generated);

    const english = parseOk(
      'SELECT 1 FROM Catalog.T AS T WHERE (T.A, T.B) NOT IN (SELECT 1 AS A, 2 AS B)'
    );
    const englishIn = asInExpression(asSelect(english).query.head.where);
    assert.ok('values' in englishIn);
    assert.strictEqual(englishIn.negated, true);
    assert.strictEqual(generateQueryDocument(parseOk(generateQueryDocument(english))), generateQueryDocument(english));

    const nestedThreeColumns = parseExprOk(
      '(Т.А, Т.Б, Т.В) IN (SELECT 1 AS A, 2 AS B, 3 AS C)'
    );
    const threeIn = asInExpression(nestedThreeColumns);
    assert.ok('values' in threeIn);
    assert.strictEqual(threeIn.values.length, 3);
    assert.ok('head' in threeIn.target);
    assert.strictEqual(formatQueryExpression(parseExprOk(formatQueryExpression(nestedThreeColumns))), formatQueryExpression(nestedThreeColumns));

    const hierarchyIn = asInExpression(parseExprOk('(Т.А, Т.Б) IN HIERARCHY (Т.В, Т.Г)'));
    assert.ok('values' in hierarchyIn);
    assert.strictEqual(hierarchyIn.hierarchy, true);

    const commentSource = [
      'ВЫБРАТЬ 1 ИЗ Т КАК Т ГДЕ',
      '(Т.А, // после первого',
      ' Т.Б // перед закрытием',
      ') // перед В',
      ' В // после В',
      ' (1, 2)',
    ].join('\n');
    const commented = parseOk(commentSource);
    assertCommentsPreserved(commentSource, commented);
    const commentedGenerated = generateQueryDocument(commented);
    assert.deepStrictEqual(parseOk(commentedGenerated), commented);
    assert.strictEqual(generateQueryDocument(parseOk(commentedGenerated)), commentedGenerated);

    for (const prependedSource of [
      'ВЫБРАТЬ 1 ИЗ Т // перед ГДЕ\n ГДЕ (Т.А, Т.Б) В (1, 2)',
      'ВЫБРАТЬ 1 ИЗ Т // перед ГДЕ\n ГДЕ Т.А В (1, 2)',
    ]) {
      const prepended = parseOk(prependedSource);
      assertCommentsPreserved(prependedSource, prepended);
      const prependedGenerated = generateQueryDocument(prepended);
      assert.deepStrictEqual(parseOk(prependedGenerated), prepended);
      assert.strictEqual(generateQueryDocument(parseOk(prependedGenerated)), prependedGenerated);
    }

    parseFail('ВЫБРАТЬ 1 ГДЕ () В (1)', 'invalid');
    parseFail('ВЫБРАТЬ 1 ГДЕ (, 1) В (1)', 'invalid');
    parseFail('ВЫБРАТЬ 1 ГДЕ (1, ) В (1)', 'invalid');
    parseFail('ВЫБРАТЬ 1 ГДЕ (1, 2) (3)', 'invalid', 'В');
    parseFail('ВЫБРАТЬ 1 ГДЕ (1 2) В (2, 3)', 'invalid');
    parseFail('ВЫБРАТЬ 1 ГДЕ (1, 2 3) В (4, 5)', 'invalid');
    parseFail('ВЫБРАТЬ 1 ГДЕ (1 +, 2) В (3, 4)', 'invalid');
    parseFail('ВЫБРАТЬ 1 ГДЕ (1, 2 +) В (3, 4)', 'invalid');
    parseFail('ВЫБРАТЬ 1 ГДЕ (1, 2) В ()', 'invalid');
    parseFail('ВЫБРАТЬ 1 ГДЕ (1, 2) В (1, )', 'invalid');
    parseFail('ВЫБРАТЬ 1 ГДЕ (1, 2) В (ВЫБРАТЬ 1', 'invalid');
  });

  test('ключевые слова после точки в квалифицированных именах не считаются ВЫБОР/КОНЕЦ', () => {
    const fields = Array.from({ length: 65 }, () => 'Т.Выбор').join(', ');
    const document = parseOk(`ВЫБРАТЬ ${fields} ИЗ Справочник.Т КАК Т`);
    assert.strictEqual(asSelect(document).query.head.select.length, 65);
    const withEnd = parseOk(
      `ВЫБРАТЬ ${Array.from({ length: 65 }, () => 'Т.Конец').join(', ')} ИЗ Т КАК Т`
    );
    assert.strictEqual(asSelect(withEnd).query.head.select.length, 65);
    const nestedCase: string = (() => {
      let inner = '1';
      for (let index = 0; index < 65; index++) {
        inner = `ВЫБОР КОГДА 1 ТОГДА ${inner} ИНАЧЕ 0 КОНЕЦ`;
      }
      return inner;
    })();
    parseFail(`ВЫБРАТЬ ${nestedCase}`, 'unsupported', 'ВЫБОР');
  });

  test('длинная цепочка fieldAccess с комментарием перед ГДЕ не переполняет стек', () => {
    const chain = `(А)${'.Б'.repeat(5000)}`;
    for (const source of [
      `ВЫБРАТЬ 1 ИЗ Т ГДЕ ${chain}`,
      `ВЫБРАТЬ 1 ИЗ Т // перед ГДЕ\n ГДЕ ${chain}`,
    ]) {
      const parsed = parseQueryDocument(source);
      if (!parsed.ok) {
        assert.fail(`разбор упал: ${parsed.reason}`);
      }
      const generated = generateQueryDocument(parsed.document);
      assert.ok(generated.includes('.Б'));
      if (source.includes('// перед ГДЕ')) {
        assert.ok(generated.includes('// перед ГДЕ'), generated.slice(0, 200));
      }
      const reparsed = parseQueryDocument(generated);
      assert.strictEqual(reparsed.ok, true);
    }
  });

  test('ВЫБОР с большим числом соседних ветвей КОГДА разбирается без квадратичного копирования', () => {
    const branchCount = 5000;
    const branches = Array.from({ length: branchCount }, (_, index) => `КОГДА ${String(index)} ТОГДА ${String(index)}`).join(' ');
    const expression = asCaseExpression(parseExprOk(`ВЫБОР ${branches} КОНЕЦ`));
    assert.strictEqual(expression.branches.length, branchCount);
    assert.strictEqual(expression.branches[branchCount - 1].then.kind, 'literal');
  });

  test('ИНДЕКСИРОВАТЬ ПО с ПОМЕСТИТЬ: поля, псевдонимы, комментарии и отсутствие ; у последней инструкции', () => {
    const document = parseOk([
      'ВЫБРАТЬ',
      '\tТ.Код,',
      '\tТ.Ссылка КАК Ссылка',
      'ПОМЕСТИТЬ Вт',
      'ИЗ',
      '\tСправочник.Т КАК Т',
      '// перед индексом',
      'ИНДЕКСИРОВАТЬ ПО',
      '\t// поле индекса',
      '\tКод,',
      '\tТ.Ссылка',
    ].join('\n'));
    const statement = asSelect(document, 0);
    assert.strictEqual(statement.terminated, false);
    const indexBy = statement.indexBy;
    assert.ok(indexBy !== undefined);
    assert.strictEqual(indexBy.length, 2);
    const first = indexBy[0];
    assert.ok(first.kind === 'name');
    assert.deepStrictEqual(first.parts, ['Код']);
    assert.deepStrictEqual(first.comments, [
      { kind: 'line', raw: '// перед индексом' },
      { kind: 'line', raw: '// поле индекса' },
    ]);
    const second = indexBy[1];
    assert.ok(second.kind === 'name');
    assert.deepStrictEqual(second.parts, ['Т', 'Ссылка']);

    const english = parseOk(
      'SELECT T.Code INTO Temp FROM Catalog.T AS T INDEX BY Code, T.Ref'
    );
    const englishStatement = asSelect(english);
    assert.strictEqual(englishStatement.into, 'Temp');
    assert.deepStrictEqual(
      englishStatement.indexBy?.map((item) => (item.kind === 'name' ? item.parts : [])),
      [['Code'], ['T', 'Ref']]
    );
    assert.strictEqual(englishStatement.terminated, false);

    const lastWithoutSemicolon = parseOk('ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт ИНДЕКСИРОВАТЬ ПО Поле');
    assert.strictEqual(asSelect(lastWithoutSemicolon).terminated, false);

    parseFail('ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт ИНДЕКСИРОВАТЬ Поле', 'invalid', 'ПО');
    parseFail('ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт ИНДЕКСИРОВАТЬ ПО', 'invalid', 'Пустой список');
    parseFail('ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт ИНДЕКСИРОВАТЬ ПО Поле,', 'invalid', 'Пустое поле');
    parseFail('ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт ИНДЕКСИРОВАТЬ ПО , Поле', 'invalid', 'Пустой список');
    parseFail('ВЫБРАТЬ 1 ИНДЕКСИРОВАТЬ ПО Поле', 'invalid', 'ПОМЕСТИТЬ');
    const trailing = parseFail('ВЫБРАТЬ 1 РАЗЛИЧНЫЕ', 'invalid', 'Лишний токен');
    assert.ok(!trailing.reason.includes(';'), trailing.reason);
  });

  test('выборка вложенной таблицы Т.Товары.(...): поля, псевдонимы, * и комментарии', () => {
    const document = parseOk([
      'ВЫБРАТЬ',
      '\tТ.Товары.(Номенклатура, Количество КАК Кол) КАК Строки,',
      '\tТ.Товары.(*),',
      '\tТ.Товары.*',
      'ИЗ Документ.Заказ КАК Т',
    ].join('\n'));
    const items = asSelect(document).query.head.select;
    assert.strictEqual(items.length, 3);
    const first = items[0];
    assert.ok(first.expression.kind === 'name');
    assert.deepStrictEqual(first.expression.parts, ['Т', 'Товары']);
    assert.deepStrictEqual(first.nestedFields, [
      { name: 'Номенклатура' },
      { name: 'Количество', alias: 'Кол' },
    ]);
    assert.strictEqual(first.alias, 'Строки');
    assert.deepStrictEqual(items[1].nestedFields, [{ name: '*' }]);
    assert.ok(items[2].expression.kind === 'name');
    assert.deepStrictEqual(items[2].expression.parts, ['Т', 'Товары', '*']);
    assert.strictEqual(items[2].nestedFields, undefined);

    const english = parseOk('SELECT T.Goods.(Name AS N, Qty) FROM Document.Order AS T');
    const englishItem = asSelect(english).query.head.select[0];
    assert.deepStrictEqual(englishItem.nestedFields, [
      { name: 'Name', alias: 'N' },
      { name: 'Qty' },
    ]);

    const withComments = parseOk(
      'ВЫБРАТЬ Т. //a\nТовары.( //b\nНоменклатура КАК //c\nН, //d\nКоличество //e\n) ИЗ Документ.Заказ КАК Т'
    );
    const commentedItem = asSelect(withComments).query.head.select[0];
    assert.ok(commentedItem.expression.kind === 'name');
    assert.deepStrictEqual(commentedItem.expression.comments, [
      { kind: 'line', raw: '//a' },
    ]);
    assert.deepStrictEqual(commentedItem.nestedFields, [
      {
        name: 'Номенклатура',
        alias: 'Н',
        comments: [{ kind: 'line', raw: '//b' }, { kind: 'line', raw: '//c' }],
      },
      { name: 'Количество', comments: [{ kind: 'line', raw: '//d' }, { kind: 'line', raw: '//e' }] },
    ]);

    const closeCommentOnly = parseOk(
      'ВЫБРАТЬ Т.Товары.(Номенклатура //e\n) ИЗ Документ.Заказ КАК Т'
    );
    assert.deepStrictEqual(
      asSelect(closeCommentOnly).query.head.select[0].nestedFields,
      [{ name: 'Номенклатура', comments: [{ kind: 'line', raw: '//e' }] }]
    );

    parseFail('ВЫБРАТЬ Т.Товары.() ИЗ Документ.Заказ КАК Т', 'invalid', 'Пустой список');
    parseFail('ВЫБРАТЬ Т.Товары.(Номенклатура,) ИЗ Документ.Заказ КАК Т', 'invalid', 'Пустое поле');
    parseFail('ВЫБРАТЬ Т.Товары.(, Номенклатура) ИЗ Документ.Заказ КАК Т', 'invalid', 'Пустое поле');
    parseFail('ВЫБРАТЬ Т.Товары.(Номенклатура, +) ИЗ Документ.Заказ КАК Т', 'invalid', 'ожидается имя поля вложенной таблицы');
    parseFail('ВЫБРАТЬ Т.Товары.(Номенклатура +) ИЗ Документ.Заказ КАК Т', 'invalid', 'ожидается «,» или «)»');
    parseFail('ВЫБРАТЬ Т.Товары.(Номенклатура КАК) ИЗ Документ.Заказ КАК Т', 'invalid', 'псевдоним');
    parseFail('ВЫБРАТЬ Т.Товары.(Номенклатура КАК ГДЕ) ИЗ Документ.Заказ КАК Т', 'invalid', 'Недопустимый псевдоним');
    parseFail('ВЫБРАТЬ Т.Товары.(Номенклатура', 'invalid');
    // Незавершённый путь без списка полей уходит в парсер выражений.
    parseFail('ВЫБРАТЬ Т.Товары.', 'invalid', 'точки');

    // Без предпроверки баланса скобок парсер запроса сам сообщает о
    // незакрытом списке полей вложенной таблицы.
    for (const source of ['ВЫБРАТЬ Т.Товары.(', 'ВЫБРАТЬ Т.Товары.(Номенклатура']) {
      const tokens = tokenizeQueryStream(source).tokens;
      const parsed = new SelectQueryParser(tokens, new QuerySubqueryHost(), 0, {
        allowInto: true,
        captureHeadComments: false,
      }).parse();
      assert.ok(!parsed.ok, source);
      assert.ok(parsed.reason.includes('Не закрыта скобка полей вложенной таблицы'), parsed.reason);
    }
  });

  test('хвостовые комментарии элемента выбора с вложенными полями идут к последнему полю', () => {
    const cases: readonly {
      readonly source: string;
      readonly check: (statement: QuerySelectStatement) => void;
    }[] = [
      {
        source: 'ВЫБРАТЬ Т.Товары.(А //a\n) //b\nКАК //c\nСтроки ИЗ Документ.Заказ КАК Т',
        check: (statement) => {
          assert.strictEqual(statement.query.head.select[0].alias, 'Строки');
        },
      },
      {
        source: 'ВЫБРАТЬ Т.Товары.(А //a\n) //b\nПОМЕСТИТЬ //c\nВт ИЗ Документ.Заказ КАК Т',
        check: (statement) => {
          assert.strictEqual(statement.into, 'Вт');
        },
      },
      {
        source: 'ВЫБРАТЬ Т.Товары.(А //a\n) //b\n;',
        check: (statement) => {
          assert.strictEqual(statement.terminated, true);
        },
      },
    ];
    for (const { source, check } of cases) {
      const document = parseOk(source);
      const statement = asSelect(document);
      check(statement);
      const item = statement.query.head.select[0];
      assert.strictEqual(item.expression.comments, undefined, source);
      assert.deepStrictEqual(
        item.nestedFields,
        [
          {
            name: 'А',
            comments: [
              { kind: 'line', raw: '//a' },
              { kind: 'line', raw: '//b' },
              ...(source.includes('//c') ? [{ kind: 'line', raw: '//c' }] : []),
            ],
          },
        ],
        source
      );
      assertCommentsPreserved(source, document);
    }
    const withoutInnerComment = parseOk(
      'ВЫБРАТЬ Т.Товары.(А) //b\nКАК С ИЗ Документ.Заказ КАК Т'
    );
    assert.deepStrictEqual(
      asSelect(withoutInnerComment).query.head.select[0].nestedFields,
      [{ name: 'А', comments: [{ kind: 'line', raw: '//b' }] }]
    );
  });

  test('комментарий перед ; после ИНДЕКСИРОВАТЬ ПО идёт к последнему полю индекса', () => {
    const source = 'ВЫБРАТЬ 1 КАК Поле ПОМЕСТИТЬ Вт ИНДЕКСИРОВАТЬ ПО //a\nПоле //b\n;';
    const document = parseOk(source);
    const statement = asSelect(document);
    assert.strictEqual(statement.terminated, true);
    assert.deepStrictEqual(statement.indexBy, [
      {
        kind: 'name',
        parts: ['Поле'],
        comments: [
          { kind: 'line', raw: '//a' },
          { kind: 'line', raw: '//b' },
        ],
      },
    ]);
    assert.strictEqual(statement.query.head.select[0].expression.comments, undefined);
    assertCommentsPreserved(source, document);
  });

  test('секция ДЛЯ ИЗМЕНЕНИЯ/FOR UPDATE: список таблиц, комментарии, порядок и ошибки', () => {
    const simple = parseOk('ВЫБРАТЬ Т.Ссылка ИЗ Справочник.Т КАК Т ДЛЯ ИЗМЕНЕНИЯ');
    assert.deepStrictEqual(asSelect(simple).query.forUpdate, { tables: [] });

    const english = parseOk(
      'SELECT T.Ref FROM Catalog.T AS T FOR UPDATE T, Catalog.U'
    );
    assert.deepStrictEqual(asSelect(english).query.forUpdate, {
      tables: [{ name: 'T' }, { name: 'Catalog.U' }],
    });

    const allSections = parseOk([
      'ВЫБРАТЬ Т.Ссылка',
      'ПОМЕСТИТЬ Вт',
      'ИЗ Справочник.Т КАК Т',
      'УПОРЯДОЧИТЬ ПО Т.Ссылка',
      'ИНДЕКСИРОВАТЬ ПО Т.Ссылка',
      'ДЛЯ ИЗМЕНЕНИЯ Т, Справочник.У',
    ].join('\n'));
    assert.deepStrictEqual(asSelect(allSections).query.forUpdate, {
      tables: [{ name: 'Т' }, { name: 'Справочник.У' }],
    });

    const commentedSource = [
      'ВЫБРАТЬ 1 //c1',
      'ДЛЯ //c2',
      'ИЗМЕНЕНИЯ //c3',
      'Т1 //c4',
      ', //c5',
      'Т //c6',
      '. //c7',
      'Поле //c8',
      '; //c9',
    ].join('\n');
    const commaAfterPlainTable = parseOk('ВЫБРАТЬ 1 ДЛЯ ИЗМЕНЕНИЯ Т1 //c1\n, //c2\nУ');
    assert.deepStrictEqual(asSelect(commaAfterPlainTable).query.forUpdate, {
      tables: [
        { name: 'Т1', comments: [{ kind: 'line', raw: '//c1' }] },
        { name: 'У', comments: [{ kind: 'line', raw: '//c2' }] },
      ],
    });
    const commented = parseOk(commentedSource);
    assertCommentsPreserved(commentedSource, commented);
    assert.deepStrictEqual(asSelect(commented).query.forUpdate, {
      comments: [
        { kind: 'line', raw: '//c1' },
        { kind: 'line', raw: '//c2' },
      ],
      tables: [
        {
          name: 'Т1',
          comments: [
            { kind: 'line', raw: '//c3' },
            { kind: 'line', raw: '//c4' },
          ],
        },
        {
          name: 'Т.Поле',
          comments: [
            { kind: 'line', raw: '//c5' },
            { kind: 'line', raw: '//c6' },
            { kind: 'line', raw: '//c7' },
            { kind: 'line', raw: '//c8' },
          ],
        },
      ],
    });

    const trailingNoTables = 'ВЫБРАТЬ 1 ДЛЯ ИЗМЕНЕНИЯ //c\n;';
    assertCommentsPreserved(trailingNoTables, parseOk(trailingNoTables));

    parseFail('ВЫБРАТЬ 1 ДЛЯ', 'invalid', 'ИЗМЕНЕНИЯ');
    parseFail('ВЫБРАТЬ 1 ДЛЯ ИЗМЕНЕНИЯ ,', 'invalid', 'имя таблицы');
    parseFail('ВЫБРАТЬ 1 ДЛЯ ИЗМЕНЕНИЯ Т1,', 'invalid', 'имя таблицы');
    parseFail('ВЫБРАТЬ 1 ДЛЯ ИЗМЕНЕНИЯ Т.', 'invalid', 'части таблицы');
    parseFail('ВЫБРАТЬ 1 ДЛЯ ИЗМЕНЕНИЯ ЕСТЬ', 'invalid', 'имя таблицы');
    parseFail(
      'ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт ДЛЯ ИЗМЕНЕНИЯ ИНДЕКСИРОВАТЬ ПО Поле',
      'invalid',
      'ИНДЕКСИРОВАТЬ ПО'
    );
    parseFail('ВЫБРАТЬ 1 ДЛЯ ИЗМЕНЕНИЯ ДЛЯ ИЗМЕНЕНИЯ', 'invalid', 'повторно');
    parseFail('ВЫБРАТЬ 1 ДЛЯ ИЗМЕНЕНИЯ 2', 'invalid', 'Лишний токен');
    parseFail('ВЫБРАТЬ 1 ДЛЯ ИЗМЕНЕНИЯ ИТОГИ СУММА(1) ПО ОБЩИЕ', 'invalid', 'ИТОГИ');
  });

  test('ИТОГИ: ПЕРИОДАМИ/PERIODS с периодичностью, пропущенными границами, комментариями и ошибками', () => {
    const simple = parseOk(
      'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(Количество) ПО Период ПЕРИОДАМИ(Неделя,,)'
    );
    const simpleGroup = asFieldGroup(totalsOf(asSelect(simple).query).groupBy[0]);
    assert.strictEqual(simpleGroup.hierarchy, 'none');
    assert.deepStrictEqual(simpleGroup.periods, {
      periodicity: { kind: 'name', parts: ['Неделя'] },
    });

    const english = parseOk(
      'SELECT 1 FROM T TOTALS SUM(Qty) BY Period PERIODS(WEEK,, &End)'
    );
    const englishGroup = asFieldGroup(totalsOf(asSelect(english).query).groupBy[0]);
    assert.deepStrictEqual(englishGroup.periods, {
      periodicity: { kind: 'name', parts: ['WEEK'] },
      end: { kind: 'parameter', name: 'End' },
    });

    const filled = parseOk(
      'ВЫБРАТЬ 1 ИТОГИ СУММА(1) ПО Т.А ИЕРАРХИЯ ПЕРИОДАМИ(Месяц, &Нач, &Кон), Т.Б ПЕРИОДАМИ(Квартал)'
    );
    const groups = totalsOf(asSelect(filled).query).groupBy;
    assert.strictEqual(asFieldGroup(groups[0]).hierarchy, 'hierarchy');
    assert.deepStrictEqual(asFieldGroup(groups[0]).periods, {
      periodicity: { kind: 'name', parts: ['Месяц'] },
      start: { kind: 'parameter', name: 'Нач' },
      end: { kind: 'parameter', name: 'Кон' },
    });
    assert.strictEqual(asFieldGroup(groups[1]).hierarchy, 'none');
    assert.deepStrictEqual(asFieldGroup(groups[1]).periods, {
      periodicity: { kind: 'name', parts: ['Квартал'] },
    });

    const reverseOrder = parseOk(
      'ВЫБРАТЬ 1 ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ(Неделя) ИЕРАРХИЯ'
    );
    assert.strictEqual(asFieldGroup(totalsOf(asSelect(reverseOrder).query).groupBy[0]).hierarchy, 'hierarchy');

    // Комментарий перед ИЕРАРХИЯ после ПЕРИОДАМИ остаётся в последнем
    // присутствующем аргументе, поэтому печатается после комментариев периода.
    const hierarchyAfterPeriodsCases: readonly [string, 'periodicity' | 'start' | 'end', string][] = [
      ['ПЕРИОДАМИ(//a\nНеделя) //b\nИЕРАРХИЯ', 'periodicity', 'ИЕРАРХИЯ'],
      ['ПЕРИОДАМИ(Неделя, //a\n&Нач) //b\nИЕРАРХИЯ', 'start', 'ИЕРАРХИЯ'],
      ['ПЕРИОДАМИ(Неделя, &Нач, //a\n&Кон) //b\nТОЛЬКО ИЕРАРХИЯ', 'end', 'ТОЛЬКО ИЕРАРХИЯ'],
    ];
    for (const [clause, lastArgument, hierarchyText] of hierarchyAfterPeriodsCases) {
      const source = `ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) ПО Т.А ${clause}`;
      const parsed = parseOk(source);
      const group = asFieldGroup(totalsOf(asSelect(parsed).query).groupBy[0]);
      const periods = group.periods;
      assert.ok(periods, source);
      const target = periods[lastArgument];
      assert.ok(target, source);
      assert.deepStrictEqual(target.comments, [
        { kind: 'line', raw: '//a' },
        { kind: 'line', raw: '//b' },
      ], source);
      const generated = generateQueryDocument(parsed);
      assert.ok(generated.indexOf('//a') < generated.indexOf('//b'), generated);
      assert.ok(generated.includes(hierarchyText), generated);
      const reparsed = parseOk(generated);
      assert.deepStrictEqual(reparsed, parsed, generated);
      assert.strictEqual(generateQueryDocument(reparsed), generated);
    }

    const commentsSource = [
      'ВЫБРАТЬ 1 ИТОГИ СУММА(1) ПО Т.А //c1',
      'ПЕРИОДАМИ //c2',
      '( //c3',
      'Неделя //c4',
      ', //c5',
      '&Нач //c6',
      ', //c7',
      ') //c8',
      ';',
    ].join('\n');
    const commented = parseOk(commentsSource);
    assertCommentsPreserved(commentsSource, commented);
    const commentedGroup = asFieldGroup(totalsOf(asSelect(commented).query).groupBy[0]);
    assert.deepStrictEqual(commentedGroup.periods, {
      comments: [
        { kind: 'line', raw: '//c1' },
        { kind: 'line', raw: '//c2' },
      ],
      periodicity: {
        kind: 'name',
        parts: ['Неделя'],
        comments: [
          { kind: 'line', raw: '//c3' },
          { kind: 'line', raw: '//c4' },
        ],
      },
      start: {
        kind: 'parameter',
        name: 'Нач',
        comments: [
          { kind: 'line', raw: '//c5' },
          { kind: 'line', raw: '//c6' },
          { kind: 'line', raw: '//c7' },
          { kind: 'line', raw: '//c8' },
        ],
      },
    });
    for (const periods of [
      'ПЕРИОДАМИ(Неделя)',
      'ПЕРИОДАМИ(Неделя, &Нач)',
      'ПЕРИОДАМИ(Неделя, &Нач, &Кон)',
    ]) {
      const laterSource = `ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) ПО Т.А ${periods} //c\n;`;
      assertCommentsPreserved(laterSource, parseOk(laterSource));
    }
    const endCloseComment = [
      'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ(Неделя, &Нач, &Кон //c1',
      ') //c2',
      ';',
    ].join('\n');
    assertCommentsPreserved(endCloseComment, parseOk(endCloseComment));
    const endBeforeComma = parseOk(
      'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ(Неделя, &Нач, &Кон //c1\n)'
    );
    assert.ok(asFieldGroup(totalsOf(asSelect(endBeforeComma).query).groupBy[0]).periods?.end);

    parseFail('ВЫБРАТЬ 1 ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ', 'invalid', '«(»');
    parseFail('ВЫБРАТЬ 1 ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ()', 'invalid', 'периодичность');
    parseFail('ВЫБРАТЬ 1 ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ(, &Н)', 'invalid', 'периодичность');
    parseFail('ВЫБРАТЬ 1 ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ(Неделя', 'invalid', 'скоб');
    // Без предпроверки баланса скобок парсер сам сообщает о незакрытой ПЕРИОДАМИ.
    const unclosedTokens = tokenizeQueryStream(
      'ВЫБРАТЬ 1 ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ(Неделя'
    ).tokens;
    const unclosedParsed = new SelectQueryParser(unclosedTokens, new QuerySubqueryHost(), 0, {
      allowInto: true,
      captureHeadComments: false,
    }).parse();
    assert.ok(!unclosedParsed.ok);
    assert.ok(unclosedParsed.reason.includes('Не закрыта скобка ПЕРИОДАМИ'), unclosedParsed.reason);
    parseFail(
      'ВЫБРАТЬ 1 ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ(Неделя, 1, 2, 3)',
      'invalid',
      'не более трёх'
    );
    parseFail(
      [
        'ВЫБРАТЬ 1 ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ(Неделя, &Н, &К //c1',
        ', //c2',
        ')',
      ].join('\n'),
      'invalid',
      'не более трёх'
    );
    parseFail(
      'ВЫБРАТЬ 1 ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ(Неделя, ;)',
      'invalid',
      'Пустое выражение'
    );
    parseFail(
      'ВЫБРАТЬ 1 ИТОГИ СУММА(1) ПО Т.А ИЕРАРХИЯ ИЕРАРХИЯ',
      'invalid',
      'повторно'
    );
    parseFail(
      'ВЫБРАТЬ 1 ИТОГИ СУММА(1) ПО Т.А ТОЛЬКО ИЕРАРХИЯ ИЕРАРХИЯ',
      'invalid',
      'повторно'
    );
    parseFail(
      'ВЫБРАТЬ 1 ИТОГИ СУММА(1) ПО Т.А ТОЛЬКО ИЕРАРХИЯ ТОЛЬКО ИЕРАРХИЯ',
      'invalid',
      'повторно'
    );
    parseFail(
      'ВЫБРАТЬ 1 ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ(Неделя) ПЕРИОДАМИ(Месяц)',
      'invalid',
      'повторно'
    );
  });
});
