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
      { start: 0, end: 0, text: '' }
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

  test('многострочный текст и комментарий не мешают определению фрагмента', () => {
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
});
