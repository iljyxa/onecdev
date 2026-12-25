import * as assert from 'assert';
import {
  formatQueryExpressionListText,
  formatQueryForUpdateTablesText,
  formatQueryNestedFieldsText,
  parseQueryExpressionListText,
  parseQueryForUpdateTablesText,
  parseQueryNestedFieldsText,
} from '../../domain/query/QueryExpressionListText';
import type {
  QueryExpression,
  QueryForUpdateTable,
  QuerySelectNestedField,
} from '../../domain/query/QueryModel';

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

function parseForUpdateTables(
  text: string,
  previous?: readonly QueryForUpdateTable[]
): readonly QueryForUpdateTable[] {
  const result = parseQueryForUpdateTablesText(text, previous);
  if (!result.ok) {
    assert.fail(`Ожидался разбор таблиц ДЛЯ ИЗМЕНЕНИЯ: ${text} (${result.reason})`);
  }
  return result.tables;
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

  test('комментарии из текста сохраняются в полях и выражениях и не теряются при форматировании', () => {
    const expression = parseExpressions('Количество // новый');
    assert.deepStrictEqual(expression, [
      {
        kind: 'name',
        parts: ['Количество'],
        comments: [{ kind: 'line', raw: '// новый' }],
      },
    ]);
    const formattedExpressions = formatQueryExpressionListText(expression);
    assert.ok(formattedExpressions.includes('// новый'));
    assert.deepStrictEqual(parseExpressions(formattedExpressions), expression);

    const commentedList = parseExpressions('Т.А // первый\n, Т.Б + 1 // второй');
    assert.strictEqual(commentedList.length, 2);
    assert.deepStrictEqual(commentedList[0].comments, [{ kind: 'line', raw: '// первый' }]);
    assert.ok(formatQueryExpressionListText(commentedList).includes('// второй'));
    assert.deepStrictEqual(
      parseExpressions(formatQueryExpressionListText(commentedList)),
      commentedList
    );

    const trailingNested = parseNestedFields('Количество // новый');
    assert.deepStrictEqual(trailingNested, [
      { name: 'Количество', comments: [{ kind: 'line', raw: '// новый' }] },
    ]);
    const formattedNested = formatQueryNestedFieldsText(trailingNested);
    assert.ok(formattedNested.includes('// новый'));
    assert.deepStrictEqual(parseNestedFields(formattedNested), trailingNested);

    const inlineNested = parseNestedFields(
      '// перед\nНоменклатура КАК // между\nН, Количество // хвост'
    );
    assert.deepStrictEqual(inlineNested, [
      {
        name: 'Номенклатура',
        alias: 'Н',
        comments: [
          { kind: 'line', raw: '// перед' },
          { kind: 'line', raw: '// между' },
        ],
      },
      { name: 'Количество', comments: [{ kind: 'line', raw: '// хвост' }] },
    ]);
    assert.deepStrictEqual(
      parseNestedFields(formatQueryNestedFieldsText(inlineNested)),
      inlineNested
    );
  });

  test('ДЛЯ ИЗМЕНЕНИЯ: список таблиц, пустой ввод, имена с точками и форматирование', () => {
    assert.deepStrictEqual(parseQueryForUpdateTablesText(''), { ok: true, tables: [] });
    assert.deepStrictEqual(parseQueryForUpdateTablesText('   '), { ok: true, tables: [] });
    assert.strictEqual(formatQueryForUpdateTablesText([]), '');

    const single = parseForUpdateTables(' Т1 ');
    assert.deepStrictEqual(single, [{ name: 'Т1' }]);
    assert.strictEqual(formatQueryForUpdateTablesText(single), 'Т1');

    const list = parseForUpdateTables('Т1, Справочник.У, Т.Поле');
    assert.deepStrictEqual(list, [
      { name: 'Т1' },
      { name: 'Справочник.У' },
      { name: 'Т.Поле' },
    ]);
    assert.strictEqual(formatQueryForUpdateTablesText(list), 'Т1, Справочник.У, Т.Поле');
    assert.deepStrictEqual(parseForUpdateTables(formatQueryForUpdateTablesText(list)), list);
  });

  test('ДЛЯ ИЗМЕНЕНИЯ: комментарии в тексте и в предыдущем списке сохраняются', () => {
    const commented = parseForUpdateTables(
      '// перед\nТ1 // хвост\n, // перед У\nСправочник.У'
    );
    assert.deepStrictEqual(commented, [
      {
        name: 'Т1',
        comments: [
          { kind: 'line', raw: '// перед' },
          { kind: 'line', raw: '// хвост' },
        ],
      },
      {
        name: 'Справочник.У',
        comments: [{ kind: 'line', raw: '// перед У' }],
      },
    ]);
    const formatted = formatQueryForUpdateTablesText(commented);
    assert.deepStrictEqual(parseForUpdateTables(formatted), commented);

    const dotted = parseForUpdateTables('Т //a\n. //b\nПоле');
    assert.deepStrictEqual(dotted, [
      {
        name: 'Т.Поле',
        comments: [
          { kind: 'line', raw: '//a' },
          { kind: 'line', raw: '//b' },
        ],
      },
    ]);
    assert.deepStrictEqual(parseForUpdateTables(formatQueryForUpdateTablesText(dotted)), dotted);

    const first = [{ kind: 'line' as const, raw: '// первый' }];
    const second = [{ kind: 'line' as const, raw: '// второй' }];
    const previous: readonly QueryForUpdateTable[] = [
      { name: 'Т1', comments: first },
      { name: 'Т1', comments: second },
      { name: 'Т2' },
    ];
    assert.deepStrictEqual(parseForUpdateTables('Т1, Т1, Т2, Т3', previous), [
      { name: 'Т1', comments: first },
      { name: 'Т1', comments: second },
      { name: 'Т2' },
      { name: 'Т3' },
    ]);
    assert.deepStrictEqual(parseForUpdateTables('Т1 // свежий', previous), [
      { name: 'Т1', comments: [{ kind: 'line', raw: '// свежий' }] },
    ]);
    assert.deepStrictEqual(parseForUpdateTables('Т1, Т1', [{ name: 'Т1', comments: first }]), [
      { name: 'Т1', comments: first },
      { name: 'Т1' },
    ]);
    assert.deepStrictEqual(parseForUpdateTables('Т1 //a,b\n, Т2'), [
      { name: 'Т1', comments: [{ kind: 'line', raw: '//a,b' }] },
      { name: 'Т2' },
    ]);
  });

  test('ДЛЯ ИЗМЕНЕНИЯ: невалидный список таблиц отклоняется с причиной', () => {
    const cases: readonly [string, string][] = [
      ['Т1, , Т2', 'Пустая часть списка.'],
      ['Т1,', 'Пустая часть списка.'],
      ['// только комментарий', 'Пустое имя таблицы ДЛЯ ИЗМЕНЕНИЯ.'],
      ['Т1, // только комментарий', 'Пустое имя таблицы ДЛЯ ИЗМЕНЕНИЯ.'],
      ['123', 'Ожидается имя таблицы ДЛЯ ИЗМЕНЕНИЯ.'],
      ['ВЫБРАТЬ', 'Ожидается имя таблицы ДЛЯ ИЗМЕНЕНИЯ.'],
      ['Т1.', 'Ожидается имя части таблицы после точки.'],
      ['Т1.2', 'Ожидается имя части таблицы после точки.'],
      ['Т1 У', 'Лишние токены после имени таблицы ДЛЯ ИЗМЕНЕНИЯ.'],
    ];
    for (const [text, reason] of cases) {
      assert.deepStrictEqual(parseQueryForUpdateTablesText(text), { ok: false, reason }, text);
    }
  });

  test('повторяющиеся вложенные поля сопоставляются по порядку и не переиспользуют previous', () => {
    const first = [{ kind: 'line' as const, raw: '// первый' }];
    const second = [{ kind: 'line' as const, raw: '// второй' }];
    const previous: readonly QuerySelectNestedField[] = [
      { name: 'Количество', alias: 'Старый1', comments: first },
      { name: 'Количество', alias: 'Старый2', comments: second },
    ];
    const parsed = parseNestedFields(
      'Количество КАК К1 // новый1\n, Количество КАК К2 // новый2\n, Количество',
      previous
    );
    assert.deepStrictEqual(parsed, [
      { name: 'Количество', alias: 'К1', comments: [{ kind: 'line', raw: '// новый1' }] },
      { name: 'Количество', alias: 'К2', comments: [{ kind: 'line', raw: '// новый2' }] },
      { name: 'Количество' },
    ]);

    const inherited = parseNestedFields(
      'Количество КАК К1, Количество КАК К2, Количество',
      previous
    );
    assert.deepStrictEqual(inherited, [
      { name: 'Количество', alias: 'К1', comments: first },
      { name: 'Количество', alias: 'К2', comments: second },
      { name: 'Количество' },
    ]);

    const singlePrevious: readonly QuerySelectNestedField[] = [
      { name: 'Количество', comments: first },
    ];
    const noReuse = parseNestedFields('Количество, Количество', singlePrevious);
    assert.deepStrictEqual(noReuse, [
      { name: 'Количество', comments: first },
      { name: 'Количество' },
    ]);

    const newCommentWins = parseNestedFields('Количество // свежий', previous);
    assert.deepStrictEqual(newCommentWins, [
      { name: 'Количество', comments: [{ kind: 'line', raw: '// свежий' }] },
    ]);
  });
});
