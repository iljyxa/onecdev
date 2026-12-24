import * as assert from 'assert';
import type { QueryComment, QueryExpression } from '../../domain/query/QueryModel';
import { formatQueryExpression } from '../../domain/query/QueryExpressionFormatter';
import { parseQueryExpressionEditorText } from '../../domain/query/QueryExpressionEditor';

const LINE: QueryComment = { kind: 'line', raw: '// комментарий' };

function parseOk(text: string, options?: Parameters<typeof parseQueryExpressionEditorText>[1]): QueryExpression {
  const result = parseQueryExpressionEditorText(text, options);
  if (!result.ok) {
    assert.fail(`Ожидался разбор текста редактора: ${text} (${result.reason})`);
  }
  return result.expression;
}

suite('Конструктор запросов 1С: редактор выражения (#328)', () => {
  test('комментарий перед выражением сохраняется в многострочном тексте', () => {
    const expression: QueryExpression = {
      kind: 'name',
      parts: ['Т', 'Поле'],
      comments: [LINE],
    };
    const text = formatQueryExpression(expression);
    assert.strictEqual(text, '// комментарий\nТ.Поле');
    assert.deepStrictEqual(parseOk(text), expression);
  });

  test('пустой текст и ошибки разбора возвращаются с причиной', () => {
    for (const text of ['', '   ', '\n\t']) {
      const result = parseQueryExpressionEditorText(text);
      if (result.ok) {
        assert.fail('ожидался отказ разбора пустого текста');
      }
      assert.ok(result.reason.includes('Пустое'), result.reason);
    }
    const invalid = parseQueryExpressionEditorText('Т.А +');
    assert.strictEqual(invalid.ok, false);
    const commentOnly = parseQueryExpressionEditorText('// только комментарий', {
      allowStar: true,
    });
    assert.strictEqual(commentOnly.ok, false);
  });

  test('комментарии предыдущего выражения сохраняются и заменяются новыми', () => {
    const previous: QueryExpression = {
      kind: 'name',
      parts: ['Старое'],
      comments: [LINE],
    };
    assert.deepStrictEqual(parseOk('Т.А', { previous }), {
      kind: 'name',
      parts: ['Т', 'А'],
      comments: [LINE],
    });
    assert.deepStrictEqual(parseOk('/* новый */ Т.А', { previous }), {
      kind: 'name',
      parts: ['Т', 'А'],
      comments: [{ kind: 'block', raw: '/* новый */' }],
    });
    assert.deepStrictEqual(
      parseOk('Т.А', { previous: { kind: 'name', parts: ['БезКомментариев'] } }),
      { kind: 'name', parts: ['Т', 'А'] }
    );
    assert.deepStrictEqual(
      parseOk('Т.А', {
        previous: { kind: 'name', parts: ['Пустые'], comments: [] },
      }),
      { kind: 'name', parts: ['Т', 'А'] }
    );
  });

  test('звёздочка списка выбора с комментариями и без', () => {
    assert.deepStrictEqual(parseOk('*', { allowStar: true }), {
      kind: 'name',
      parts: ['*'],
    });
    assert.deepStrictEqual(parseOk('Т.*', { allowStar: true }), {
      kind: 'name',
      parts: ['Т', '*'],
    });
    assert.deepStrictEqual(parseOk('Справочник.Товары.*', { allowStar: true }), {
      kind: 'name',
      parts: ['Справочник', 'Товары', '*'],
    });
    assert.deepStrictEqual(parseOk('// перед\n*', { allowStar: true }), {
      kind: 'name',
      parts: ['*'],
      comments: [{ kind: 'line', raw: '// перед' }],
    });
    assert.deepStrictEqual(parseOk('/*c*/ Т.*', { allowStar: true }), {
      kind: 'name',
      parts: ['Т', '*'],
      comments: [{ kind: 'block', raw: '/*c*/' }],
    });
    assert.deepStrictEqual(parseOk('* // хвост', { allowStar: true }), {
      kind: 'name',
      parts: ['*'],
      comments: [{ kind: 'line', raw: '// хвост' }],
    });
    assert.deepStrictEqual(
      parseOk('Т.*', {
        allowStar: true,
        previous: { kind: 'name', parts: ['Старое'], comments: [LINE] },
      }),
      { kind: 'name', parts: ['Т', '*'], comments: [LINE] }
    );

    assert.strictEqual(parseQueryExpressionEditorText('*').ok, false);
    assert.deepStrictEqual(parseOk('1 + 2', { allowStar: true }), {
      kind: 'binary',
      operator: '+',
      left: { kind: 'literal', literalKind: 'number', raw: '1' },
      right: { kind: 'literal', literalKind: 'number', raw: '2' },
    });
    for (const invalidStar of ['Т*', '1.*', 'Т * *', 'Т + )']) {
      const result = parseQueryExpressionEditorText(invalidStar, { allowStar: true });
      assert.strictEqual(result.ok, false, invalidStar);
    }
  });
});
