import * as assert from 'assert';
import type { QueryBuilderFieldOption } from '../../domain/query/QueryBuilderUiState';
import {
  applyQueryExpressionSuggestion,
  findQueryExpressionAutocomplete,
} from '../../domain/query/QueryExpressionSuggestions';

const FIELDS: readonly QueryBuilderFieldOption[] = [
  { value: 'Т.Наименование', label: 'Т.Наименование — Наименование' },
  { value: 'Т.Код', label: 'Т.Код — Код' },
  { value: 'К.Наименование', label: 'К.Наименование — Наименование' },
];

suite('Конструктор запросов 1С: подсказки полей выражения (#328)', () => {
  test('фрагмент перед курсором фильтрует поля без учёта регистра', () => {
    const source = 'Т.На + 1';
    const result = findQueryExpressionAutocomplete(source, 4, FIELDS);
    assert.deepStrictEqual(result.fragment, { start: 0, end: 4, text: 'Т.На' });
    assert.deepStrictEqual(result.suggestions.map((field) => field.value), [
      'Т.Наименование',
    ]);

    const lower = findQueryExpressionAutocomplete('т.к', 3, FIELDS);
    assert.deepStrictEqual(lower.suggestions.map((field) => field.value), ['Т.Код']);

    const byPart = findQueryExpressionAutocomplete('наим', 4, FIELDS);
    assert.deepStrictEqual(byPart.suggestions.map((field) => field.value), [
      'Т.Наименование',
      'К.Наименование',
    ]);
  });

  test('пустой фрагмент и пробелы показывают все поля, границы курсора ограничиваются', () => {
    assert.deepStrictEqual(
      findQueryExpressionAutocomplete('Т.А = ', 6, FIELDS).suggestions.map((field) => field.value),
      FIELDS.map((field) => field.value)
    );
    assert.deepStrictEqual(
      findQueryExpressionAutocomplete('+', 1, FIELDS).fragment,
      { start: 1, end: 1, text: '' }
    );
    assert.deepStrictEqual(
      findQueryExpressionAutocomplete('Т.Код', -5, FIELDS).fragment,
      { start: 0, end: 5, text: 'Т.Код' }
    );
    assert.deepStrictEqual(
      findQueryExpressionAutocomplete('Т.Код', 100, FIELDS).fragment,
      { start: 0, end: 5, text: 'Т.Код' }
    );
    assert.deepStrictEqual(findQueryExpressionAutocomplete('Т.Нет', 5, FIELDS).suggestions, []);
  });

  test('выбор подсказки заменяет фрагмент и сохраняет остальной текст', () => {
    const source = 'Т.На + Т.Ко';
    const { fragment } = findQueryExpressionAutocomplete(source, 4, FIELDS);
    const applied = applyQueryExpressionSuggestion(source, fragment, 'Т.Наименование');
    assert.deepStrictEqual(applied, {
      text: 'Т.Наименование + Т.Ко',
      caret: 14,
    });
    const second = findQueryExpressionAutocomplete(applied.text, applied.text.length, FIELDS);
    assert.deepStrictEqual(second.fragment, {
      start: applied.text.length - 4,
      end: applied.text.length,
      text: 'Т.Ко',
    });
    const replaced = applyQueryExpressionSuggestion(applied.text, second.fragment, 'Т.Код');
    assert.strictEqual(replaced.text, 'Т.Наименование + Т.Код');
  });

  test('замена включает остаток имени справа от курсора и не трогает хвост выражения', () => {
    const source = 'Т.Код + 1';
    const result = findQueryExpressionAutocomplete(source, 3, FIELDS);
    assert.deepStrictEqual(result.fragment, { start: 0, end: 5, text: 'Т.Код' });
    assert.deepStrictEqual(result.suggestions.map((field) => field.value), ['Т.Код']);
    const applied = applyQueryExpressionSuggestion(source, result.fragment, 'Т.Код');
    assert.deepStrictEqual(applied, { text: 'Т.Код + 1', caret: 5 });
  });

  test('пробелы вокруг точки внутри квалифицированного имени заменяются целиком', () => {
    const source = 'Т. На + 1';
    const result = findQueryExpressionAutocomplete(source, 5, FIELDS);
    assert.deepStrictEqual(result.fragment, { start: 0, end: 5, text: 'Т. На' });
    assert.deepStrictEqual(result.suggestions.map((field) => field.value), [
      'Т.Наименование',
    ]);
    assert.deepStrictEqual(applyQueryExpressionSuggestion(source, result.fragment, 'Т.Наименование'), {
      text: 'Т.Наименование + 1',
      caret: 14,
    });

    const bothSpaces = 'Т . На + 1';
    const bothResult = findQueryExpressionAutocomplete(bothSpaces, 6, FIELDS);
    assert.deepStrictEqual(bothResult.fragment, { start: 0, end: 6, text: 'Т . На' });
    assert.deepStrictEqual(bothResult.suggestions.map((field) => field.value), [
      'Т.Наименование',
    ]);
    assert.strictEqual(
      applyQueryExpressionSuggestion(bothSpaces, bothResult.fragment, 'Т.Наименование').text,
      'Т.Наименование + 1'
    );

    const middle = findQueryExpressionAutocomplete('Т. На', 4, FIELDS);
    assert.deepStrictEqual(middle.fragment, { start: 0, end: 5, text: 'Т. На' });
    assert.deepStrictEqual(middle.suggestions.map((field) => field.value), [
      'Т.Наименование',
    ]);

    const afterDot = findQueryExpressionAutocomplete('Т.', 2, FIELDS);
    assert.deepStrictEqual(afterDot.fragment, { start: 0, end: 2, text: 'Т.' });
    assert.deepStrictEqual(afterDot.suggestions.map((field) => field.value), [
      'Т.Наименование',
      'Т.Код',
    ]);

    // Комментарий, разделяющий квалифицированное имя, отключает подсказку:
    // замена части имени оставила бы лишние части или комментарий внутри имени.
    const commentInside = findQueryExpressionAutocomplete('Т. //c\nНа', 8, FIELDS);
    assert.deepStrictEqual(commentInside.fragment, { start: 7, end: 9, text: 'На' });
    assert.deepStrictEqual(commentInside.suggestions, []);
    assert.deepStrictEqual(
      applyQueryExpressionSuggestion('Т. //c\nНа', commentInside.fragment, 'Т.Наименование'),
      { text: 'Т. //c\nНа', caret: 9 }
    );

    const commentRight = findQueryExpressionAutocomplete('Т. //c\nНа', 2, FIELDS);
    assert.deepStrictEqual(commentRight.fragment, { start: 0, end: 2, text: 'Т.' });
    assert.deepStrictEqual(commentRight.suggestions, []);
    assert.deepStrictEqual(
      applyQueryExpressionSuggestion('Т. //c\nНа', commentRight.fragment, 'Т.Код'),
      { text: 'Т. //c\nНа', caret: 2 }
    );

    const commentBeforeDot = 'Т //c\n. На';
    const commentBeforeDotResult = findQueryExpressionAutocomplete(
      commentBeforeDot,
      commentBeforeDot.length,
      FIELDS
    );
    assert.deepStrictEqual(commentBeforeDotResult.fragment, {
      start: commentBeforeDot.length - 2,
      end: commentBeforeDot.length,
      text: 'На',
    });
    assert.deepStrictEqual(commentBeforeDotResult.suggestions, []);
    assert.strictEqual(
      applyQueryExpressionSuggestion(commentBeforeDot, commentBeforeDotResult.fragment, 'Т.Наименование').text,
      commentBeforeDot
    );

    const gap = findQueryExpressionAutocomplete('Т  .  На', 2, FIELDS);
    assert.deepStrictEqual(gap.fragment, { start: 0, end: 8, text: 'Т  .  На' });
    assert.deepStrictEqual(gap.suggestions.map((field) => field.value), [
      'Т.Наименование',
      'Т.Код',
    ]);

    const leadingDot = findQueryExpressionAutocomplete('.На', 3, FIELDS);
    assert.deepStrictEqual(leadingDot.fragment, { start: 1, end: 3, text: 'На' });
    assert.deepStrictEqual(leadingDot.suggestions.map((field) => field.value), [
      'Т.Наименование',
      'К.Наименование',
    ]);
    const onlyDot = findQueryExpressionAutocomplete('.', 1, FIELDS);
    assert.deepStrictEqual(onlyDot.fragment, { start: 0, end: 1, text: '.' });
    assert.deepStrictEqual(onlyDot.suggestions.map((field) => field.value), [
      'Т.Наименование',
      'Т.Код',
      'К.Наименование',
    ]);
  });

  test('многострочный текст и комментарий перед выражением не мешают определению фрагмента', () => {
    const source = '// комментарий\nТ.На';
    const result = findQueryExpressionAutocomplete(source, source.length, FIELDS);
    assert.deepStrictEqual(result.fragment, {
      start: source.length - 4,
      end: source.length,
      text: 'Т.На',
    });
    assert.deepStrictEqual(result.suggestions.map((field) => field.value), [
      'Т.Наименование',
    ]);
  });

  test('внутри строки, комментария и параметра поля не предлагаются и не заменяются', () => {
    const cases: readonly [string, number][] = [
      ['Т.А = "Т.На"', 9],
      ["Т.А = 'Т.Код'", 9],
      ['Т.А = "a""Т.На"', 13],
      ['Т.А = 1 // Т.На', 'Т.А = 1 // Т.На'.length],
      ['// Т.На\nТ.А', 6],
      ['&На', 3],
      ['Т.А = &Параметр', 14],
    ];
    for (const [source, caret] of cases) {
      const result = findQueryExpressionAutocomplete(source, caret, FIELDS);
      assert.deepStrictEqual(result.suggestions, [], `${source} @ ${String(caret)}`);
      const applied = applyQueryExpressionSuggestion(
        source,
        result.fragment,
        'Т.Код'
      );
      assert.strictEqual(applied.text, source, `${source} @ ${String(caret)}`);
    }

    // Строка правее курсора не подавляет подсказку, незакрытая строка — подавляет.
    const beforeString = findQueryExpressionAutocomplete('Т.На + "строка"', 4, FIELDS);
    assert.deepStrictEqual(beforeString.fragment, { start: 0, end: 4, text: 'Т.На' });
    assert.deepStrictEqual(beforeString.suggestions.map((field) => field.value), [
      'Т.Наименование',
    ]);
    const unclosed = 'Т.А = "незакрыто';
    const unclosedResult = findQueryExpressionAutocomplete(unclosed, unclosed.length, FIELDS);
    assert.deepStrictEqual(unclosedResult.suggestions, []);
    assert.strictEqual(
      applyQueryExpressionSuggestion(unclosed, unclosedResult.fragment, 'Т.Код').text,
      unclosed
    );

    // После закрытой строки, комментария и параметра подсказки снова работают.
    const afterString = findQueryExpressionAutocomplete('"Т.На" + Т.Ко', 14, FIELDS);
    assert.deepStrictEqual(afterString.suggestions.map((field) => field.value), ['Т.Код']);
    const afterComment = findQueryExpressionAutocomplete('// Т.На\nТ.Ко', 14, FIELDS);
    assert.deepStrictEqual(afterComment.suggestions.map((field) => field.value), ['Т.Код']);
    const afterParameter = findQueryExpressionAutocomplete('&На + Т.Ко', 11, FIELDS);
    assert.deepStrictEqual(afterParameter.suggestions.map((field) => field.value), ['Т.Код']);

    const beforeComment = findQueryExpressionAutocomplete('// комментарий\nТ.Ко', 18, FIELDS);
    assert.deepStrictEqual(beforeComment.suggestions.map((field) => field.value), ['Т.Код']);
    assert.strictEqual(
      applyQueryExpressionSuggestion('// комментарий\nТ.Ко', beforeComment.fragment, 'Т.Код').text,
      '// комментарий\nТ.Код'
    );

    const emptyFragment = findQueryExpressionAutocomplete('Т.А = ', 6, FIELDS);
    assert.deepStrictEqual(
      applyQueryExpressionSuggestion('Т.А = ', emptyFragment.fragment, 'Т.Код'),
      { text: 'Т.А = Т.Код', caret: 11 }
    );
  });

  test('подстановка сохраняет комментарий вне разделённого имени и заменяет цельное имя', () => {
    const source = 'Т. //c\nКод + Т.На';
    const split = findQueryExpressionAutocomplete(source, 9, FIELDS);
    assert.deepStrictEqual(split.fragment, { start: 7, end: 10, text: 'Код' });
    assert.deepStrictEqual(split.suggestions, []);
    assert.deepStrictEqual(applyQueryExpressionSuggestion(source, split.fragment, 'Т.Код'), {
      text: source,
      caret: 10,
    });

    const carrier = '1 + //c\nТ.На';
    const carrierResult = findQueryExpressionAutocomplete(carrier, carrier.length, FIELDS);
    assert.deepStrictEqual(carrierResult.suggestions.map((field) => field.value), ['Т.Наименование']);
    assert.strictEqual(
      applyQueryExpressionSuggestion(carrier, carrierResult.fragment, 'Т.Наименование').text,
      '1 + //c\nТ.Наименование'
    );

    const fullChain = 'Т. //c\nНаименование + 1';
    const chainResult = findQueryExpressionAutocomplete(fullChain, 2, FIELDS);
    assert.deepStrictEqual(chainResult.suggestions, []);
    assert.deepStrictEqual(applyQueryExpressionSuggestion(fullChain, chainResult.fragment, 'Т.Код'), {
      text: fullChain,
      caret: 2,
    });
  });

  test('постфиксный доступ после скобок, вызова и ВЫРАЗИТЬ не предлагает полное имя источника', () => {
    const sources = [
      '(Т.Ссылка).Код',
      '(Т.Ссылка).',
      '(Т.Ссылка). ',
      '(Т.Ссылка). //c\nКод',
      '(Т.Ссылка).Поле.Код',
      'Функция(Т.А).Код',
      'ВЫРАЗИТЬ(Т.А КАК Строка).Код',
    ];
    for (const source of sources) {
      const result = findQueryExpressionAutocomplete(source, source.length, FIELDS);
      assert.deepStrictEqual(result.suggestions, [], source);
      const applied = applyQueryExpressionSuggestion(source, result.fragment, 'Т.Код');
      assert.strictEqual(applied.text, source, source);
    }

    // После точки от обычного токена (не закрывающей скобки) подсказка
    // остаётся доступной, а обычное имя источника заменяется как раньше.
    const normal = findQueryExpressionAutocomplete('Т.Ко', 4, FIELDS);
    assert.deepStrictEqual(normal.suggestions.map((field) => field.value), ['Т.Код']);
    assert.strictEqual(
      applyQueryExpressionSuggestion('Т.Ко', normal.fragment, 'Т.Код').text,
      'Т.Код'
    );
    const afterLiteral = findQueryExpressionAutocomplete('1 .Код', 6, FIELDS);
    assert.deepStrictEqual(afterLiteral.fragment, { start: 3, end: 6, text: 'Код' });
    assert.deepStrictEqual(afterLiteral.suggestions.map((field) => field.value), ['Т.Код']);

    const emptyBeforeToken = findQueryExpressionAutocomplete('Т.А =  + 1', 6, FIELDS);
    assert.deepStrictEqual(emptyBeforeToken.fragment, { start: 6, end: 6, text: '' });
    assert.deepStrictEqual(
      emptyBeforeToken.suggestions.map((field) => field.value),
      FIELDS.map((field) => field.value)
    );
  });
});
