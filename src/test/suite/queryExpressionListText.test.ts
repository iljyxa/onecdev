import * as assert from 'assert';
import {
  formatQueryExpressionListText,
  formatQueryNestedFieldsText,
  parseQueryExpressionListText,
  parseQueryNestedFieldsText,
} from '../../domain/query/QueryExpressionListText';
import type { QueryExpression, QuerySelectNestedField } from '../../domain/query/QueryModel';

function parseExpressions(text: string): readonly QueryExpression[] {
  const result = parseQueryExpressionListText(text);
  if (!result.ok) {
    assert.fail(`Ожидался разбор списка выражений: ${text} (${result.reason})`);
  }
  return result.expressions;
}

function parseNestedFields(
  text: string,
  previous?: readonly QuerySelectNestedField[]
): readonly QuerySelectNestedField[] {
  const result = parseQueryNestedFieldsText(text, previous);
  if (!result.ok) {
    assert.fail(`Ожидался разбор вложенных полей: ${text} (${result.reason})`);
  }
  return result.fields;
}

suite('Конструктор запросов 1С: текстовые списки выражений и вложенных полей (#328)', () => {
  test('список выражений: пустой ввод, одиночное поле и форматирование', () => {
    assert.deepStrictEqual(parseQueryExpressionListText(''), { ok: true, expressions: [] });
    assert.deepStrictEqual(parseQueryExpressionListText('   '), { ok: true, expressions: [] });
    assert.strictEqual(formatQueryExpressionListText([]), '');

    const single = parseExpressions(' Т.Код ');
    assert.strictEqual(single.length, 1);
    assert.deepStrictEqual(single[0], { kind: 'name', parts: ['Т', 'Код'] });
    assert.strictEqual(formatQueryExpressionListText(single), 'Т.Код');

    const list = parseExpressions('Т.Код, ЕСТЬNULL(Т.Сумма, 0), Т.А / Т.Б');
    assert.strictEqual(list.length, 3);
    assert.strictEqual(formatQueryExpressionListText(list), 'Т.Код, ЕСТЬNULL(Т.Сумма, 0), Т.А / Т.Б');
    assert.deepStrictEqual(parseExpressions(formatQueryExpressionListText(list)), list);
  });

  test('список выражений: запятые и скобки внутри строк и комментариев не делят список', () => {
    const doubleQuoted = parseExpressions('"а,б", "в""г"');
    assert.strictEqual(doubleQuoted.length, 2);
    assert.deepStrictEqual(doubleQuoted[0], { kind: 'literal', literalKind: 'string', raw: '"а,б"' });
    assert.deepStrictEqual(doubleQuoted[1], { kind: 'literal', literalKind: 'string', raw: '"в""г"' });

    const singleQuoted = parseExpressions("'а,б', Т.Поле");
    assert.strictEqual(singleQuoted.length, 2);
    assert.strictEqual(singleQuoted[1].kind, 'name');

    const withLfComment = parseExpressions('Т.А // к,1\n, Т.Б');
    assert.strictEqual(withLfComment.length, 2);
    assert.deepStrictEqual(
      withLfComment[1].kind === 'name' ? withLfComment[1].parts : [],
      ['Т', 'Б']
    );

    const withCrComment = parseExpressions('Т.А // к,1\r, Т.Б');
    assert.strictEqual(withCrComment.length, 2);
    assert.deepStrictEqual(
      withCrComment[1].kind === 'name' ? withCrComment[1].parts : [],
      ['Т', 'Б']
    );

    const withCall = parseExpressions('Функция(1, 2), Т.В');
    assert.strictEqual(withCall.length, 2);
  });

  test('список выражений: невалидный ввод отклоняется с указанием причины', () => {
    for (const text of ['Т.А,, Т.Б', ',Т.А', 'Т.А,', 'Т.А,   ']) {
      const result = parseQueryExpressionListText(text);
      if (result.ok) {
        assert.fail(`Ожидался отказ разбора: ${text}`);
      }
      assert.strictEqual(result.reason, 'Пустая часть списка.', text);
    }
    const trailingComma = parseQueryExpressionListText('Т.А,');
    assert.strictEqual(trailingComma.ok, false);

    const badExpression = parseQueryExpressionListText('Т.А, Т.Б +');
    if (badExpression.ok) {
      assert.fail('Ожидался отказ разбора неполного выражения');
    }
    assert.ok(badExpression.reason.length > 0);

    const star = parseQueryExpressionListText('*');
    assert.strictEqual(star.ok, false);

    const unmatchedParen = parseQueryExpressionListText('Т.А)');
    assert.strictEqual(unmatchedParen.ok, false);
  });

  test('вложенные поля: пустой ввод, *, псевдонимы и roundtrip', () => {
    assert.deepStrictEqual(parseQueryNestedFieldsText(''), { ok: true, fields: [] });
    assert.deepStrictEqual(parseQueryNestedFieldsText('   '), { ok: true, fields: [] });
    assert.strictEqual(formatQueryNestedFieldsText([]), '');

    assert.deepStrictEqual(parseNestedFields('*'), [{ name: '*' }]);
    assert.strictEqual(formatQueryNestedFieldsText([{ name: '*' }]), '*');

    const fields = parseNestedFields('Номенклатура, Количество КАК Кол, *');
    assert.deepStrictEqual(fields, [
      { name: 'Номенклатура' },
      { name: 'Количество', alias: 'Кол' },
      { name: '*' },
    ]);
    const formatted = formatQueryNestedFieldsText(fields);
    assert.strictEqual(formatted, 'Номенклатура, Количество КАК Кол, *');
    assert.deepStrictEqual(parseNestedFields(formatted), fields);

    const english = parseNestedFields('Name AS N, Qty');
    assert.deepStrictEqual(english, [{ name: 'Name', alias: 'N' }, { name: 'Qty' }]);
    assert.strictEqual(formatQueryNestedFieldsText(english), 'Name КАК N, Qty');
  });

  test('вложенные поля: редактирование списка сохраняет комментарии, но не возвращает удалённый псевдоним', () => {
    const comments = [{ kind: 'line' as const, raw: '// комментарий' }];
    const previous: readonly QuerySelectNestedField[] = [
      { name: 'Номенклатура', alias: 'Ном', comments },
      { name: 'Количество' },
    ];
    const edited = parseNestedFields('Номенклатура, Количество, Цена', previous);
    assert.deepStrictEqual(edited, [
      { name: 'Номенклатура', comments },
      { name: 'Количество' },
      { name: 'Цена' },
    ]);

    const removedAlias = parseNestedFields('Номенклатура', previous);
    assert.deepStrictEqual(removedAlias, [{ name: 'Номенклатура', comments }]);

    const changedAlias = parseNestedFields('Номенклатура КАК Другое', previous);
    assert.deepStrictEqual(changedAlias, [
      { name: 'Номенклатура', alias: 'Другое', comments },
    ]);

    const withExplicitAlias = parseNestedFields(
      'Количество КАК К',
      [{ name: 'Количество', alias: 'Старый', comments }]
    );
    assert.deepStrictEqual(withExplicitAlias, [
      { name: 'Количество', alias: 'К', comments },
    ]);

    const withoutPrevious = parseNestedFields('Цена');
    assert.deepStrictEqual(withoutPrevious, [{ name: 'Цена' }]);
  });

  test('вложенные поля: невалидные имена, псевдонимы и лишние токены отклоняются', () => {
    const cases: readonly [string, string][] = [
      ['Номенклатура, , Цена', 'Пустая часть списка.'],
      ['// только комментарий', 'Пустое поле вложенной таблицы.'],
      ['ВЫБРАТЬ', 'Недопустимое имя поля «ВЫБРАТЬ».'],
      ['123', 'Ожидается имя поля вложенной таблицы или «*».'],
      ['Поле Псевдоним', 'Ожидается «КАК» и псевдоним поля.'],
      ['Т.Поле', 'Ожидается «КАК» и псевдоним поля.'],
      ['Поле КАК', 'После КАК ожидается псевдоним.'],
      ['Поле КАК 1', 'После КАК ожидается псевдоним.'],
      ['Поле КАК ВЫБРАТЬ', 'Недопустимый псевдоним «ВЫБРАТЬ».'],
      ['Поле КАК П ЛИШНЕЕ', 'Лишние токены после поля вложенной таблицы.'],
    ];
    for (const [text, reason] of cases) {
      const result = parseQueryNestedFieldsText(text);
      assert.deepStrictEqual(result, { ok: false, reason }, text);
    }
  });
});
