import * as assert from 'assert';
import { stripSupportBom, threeWayMergeText } from '../../infra/support/SupportTextMerge';

suite('SupportTextMerge — построчное трёхстороннее слияние', () => {
  test('одинаковые local/vendor и неизменённые стороны', () => {
    assert.deepStrictEqual(threeWayMergeText('a\nb\n', 'x\n', 'x\n'), {
      text: 'x\n', localWins: 0, mergedChanges: 0,
    });
    assert.strictEqual(threeWayMergeText('a\nb\n', 'a\nb\n', 'a\nV\n').text, 'a\nV\n');
    assert.strictEqual(threeWayMergeText('a\nb\n', 'a\nL\n', 'a\nb\n').text, 'a\nL\n');
  });

  test('непересекающиеся правки объединяются', () => {
    const base = 'line0\nline1\nline3\nline4\nline5\n';
    const local = 'line0\nL1\nline3\nline4\nline5\n';
    const vendor = 'line0\nline1\nline3\nV4\nline5\n';
    const result = threeWayMergeText(base, local, vendor);
    assert.strictEqual(result.text, 'line0\nL1\nline3\nV4\nline5\n');
    assert.strictEqual(result.localWins, 0);
    assert.ok(result.mergedChanges >= 1);
  });

  test('пересечение правок: локальная версия приоритетнее', () => {
    const result = threeWayMergeText('a\nb\nc\n', 'a\nLOCAL\nc\n', 'a\nVENDOR\nc\n');
    assert.strictEqual(result.text, 'a\nLOCAL\nc\n');
    assert.strictEqual(result.localWins, 1);
  });

  test('вставки и удаления: несовпадающие позиции переносятся, совпадающие — локальные', () => {
    assert.strictEqual(
      threeWayMergeText('a\nb\n', 'a\nL\nb\n', 'a\nb\nV\n').text,
      'a\nL\nb\nV\n'
    );
    assert.strictEqual(
      threeWayMergeText('a\nb\n', 'a\nL\nb\n', 'a\nb\n').text,
      'a\nL\nb\n'
    );
    assert.strictEqual(
      threeWayMergeText('a\nb\nc\n', 'a\nc\n', 'a\nb\nc\n').text,
      'a\nc\n'
    );
    assert.strictEqual(
      threeWayMergeText('a\nb\n', 'a\nL\nb\n', 'a\nV\nb\n').text,
      'a\nL\nb\n'
    );
    assert.strictEqual(
      threeWayMergeText('a\nb\nc\n', 'a\nX\nc\n', 'a\nc\n').text,
      'a\nX\nc\n'
    );
  });

  test('BOM и CRLF локального файла сохраняются при слиянии', () => {
    const base = 'line0\r\nline1\r\nline3\r\nline4\r\n';
    const local = '\uFEFFline0\r\nL1\r\nline3\r\nline4\r\n';
    const vendor = 'line0\nline1\nline3\nV4\n';
    const result = threeWayMergeText(base, local, vendor);
    assert.ok(result.text.startsWith('\uFEFF'));
    assert.ok(result.text.includes('\r\n'));
    assert.ok(result.text.includes('L1'));
    assert.ok(result.text.includes('V4'));
    assert.ok(!result.text.replace(/\r\n/g, '').includes('\n'));
  });

  test('слишком большой дифф сворачивается в один ханк — локальные правки не теряются', function () {
    this.timeout(10_000);
    const count = 2002;
    const base = Array.from({ length: count }, (_, index) => `base-${String(index)}`).join('\n');
    const local = Array.from({ length: count }, (_, index) => `local-${String(index)}`).join('\n');
    const vendor = Array.from({ length: count }, (_, index) => `vendor-${String(index)}`).join('\n');
    const result = threeWayMergeText(base, local, vendor);
    assert.strictEqual(result.text, local);
    assert.strictEqual(result.localWins, 1);
  });

  test('порядок чанков, вставки в удаление и несколько чанков в одном кластере', () => {
    assert.strictEqual(
      threeWayMergeText('a\nb\nc\nd\n', 'a\nb\nc\nL\n', 'a\nV\nc\nd\n').text,
      'a\nV\nc\nL\n'
    );
    assert.strictEqual(
      threeWayMergeText('a\nb\nc\nd\n', 'a\nc\nd\n', 'a\nd\n').text,
      'a\nc\nd\n'
    );
    assert.strictEqual(
      threeWayMergeText('a\nb\nc\nd\n', 'a\nd\n', 'a\nc\nd\n').text,
      'a\nd\n'
    );
    assert.strictEqual(
      threeWayMergeText('a\n', 'L\n', '\uFEFFa\n').text,
      'L\n'
    );
    assert.strictEqual(
      threeWayMergeText('a\nb\nc\nd\ne\n', 'a\nd\ne\n', 'a\nb\nX\nc\nd\ne\n').text,
      'a\nd\ne\n'
    );
    assert.strictEqual(
      threeWayMergeText(
        'line0\nline1\nline2\nline3\nline4\nline5\nline6\n',
        'line0\nL1\nline2\nline3\nline4\nL5\nline6\n',
        'line0\nV1\nV2\nV3\nV4\nV5\nline6\n'
      ).text,
      'line0\nL1\nline2\nline3\nline4\nL5\nline6\n'
    );
  });

  test('вставка в начале и несовпадающая не-вставка при нулевом диапазоне кластера', () => {
    assert.strictEqual(
      threeWayMergeText('a\nb\n', 'X\na\nb\n', 'V\nb\n').text,
      'X\na\nb\n'
    );
    assert.strictEqual(
      threeWayMergeText('a\nb\nc\n', 'a\nX\nb\nc\n', 'a\nb\nV\n').text,
      'a\nX\nb\nV\n'
    );
  });

  test('совпадения внутри изменённой середины и backtrack', () => {
    const result = threeWayMergeText('a\nb\nc\nd\n', 'L0\nb\nc\nLD\n', 'V0\nb\nC\nLD\n');
    assert.strictEqual(result.text, 'L0\nb\nc\nLD\n');
    assert.ok(result.localWins >= 1);
  });

  test('stripSupportBom удаляет только ведущий BOM', () => {
    assert.strictEqual(stripSupportBom('\uFEFFabc'), 'abc');
    assert.strictEqual(stripSupportBom('abc'), 'abc');
  });
});
