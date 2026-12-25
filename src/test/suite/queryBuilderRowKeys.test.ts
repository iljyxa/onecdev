import * as assert from 'assert';
import {
  appendQueryBuilderRowKey,
  createQueryBuilderRowKeys,
  insertQueryBuilderRowKey,
  moveQueryBuilderRowKey,
  removeQueryBuilderRowKey,
  resetQueryBuilderRowKeys,
  syncQueryBuilderRowKeys,
} from '../../domain/query/QueryBuilderRowKeys';

suite('Конструктор запросов 1С: стабильные ключи строк (#328)', () => {
  test('создание ключей: префикс по умолчанию, явный префикс и пустой список', () => {
    const empty = createQueryBuilderRowKeys(0);
    assert.deepStrictEqual(empty.keys, []);
    assert.strictEqual(empty.prefix, 'row');
    assert.strictEqual(empty.nextId, 1);

    const select = createQueryBuilderRowKeys(2, 'select');
    assert.deepStrictEqual(select.keys, ['select-1', 'select-2']);
    assert.strictEqual(select.prefix, 'select');
    assert.strictEqual(select.nextId, 3);
  });

  test('добавили строку, удалили предыдущую — ключи оставшихся строк сохранились', () => {
    const initial = createQueryBuilderRowKeys(2, 'select');
    const appended = appendQueryBuilderRowKey(initial);
    assert.deepStrictEqual(appended.keys, ['select-1', 'select-2', 'select-3']);
    assert.strictEqual(appended.nextId, 4);

    const removedFirst = removeQueryBuilderRowKey(appended, 0);
    assert.deepStrictEqual(removedFirst.keys, ['select-2', 'select-3']);
    assert.strictEqual(removedFirst.nextId, 4);

    const appendedAgain = appendQueryBuilderRowKey(removedFirst);
    assert.deepStrictEqual(appendedAgain.keys, ['select-2', 'select-3', 'select-4']);
    assert.strictEqual(appendedAgain.nextId, 5);
  });

  test('вставка ключа по индексу и отклонение некорректных индексов', () => {
    const initial = createQueryBuilderRowKeys(2, 'group');
    const inserted = insertQueryBuilderRowKey(initial, 1);
    assert.deepStrictEqual(inserted.keys, ['group-1', 'group-3', 'group-2']);
    assert.strictEqual(inserted.nextId, 4);

    assert.strictEqual(insertQueryBuilderRowKey(initial, 1.5), initial);
    assert.strictEqual(insertQueryBuilderRowKey(initial, -1), initial);
    assert.strictEqual(insertQueryBuilderRowKey(initial, 3), initial);
  });

  test('удаление ключа отклоняет недопустимые индексы', () => {
    const initial = createQueryBuilderRowKeys(2, 'join');
    assert.strictEqual(removeQueryBuilderRowKey(initial, 1.5), initial);
    assert.strictEqual(removeQueryBuilderRowKey(initial, -1), initial);
    assert.strictEqual(removeQueryBuilderRowKey(initial, 2), initial);
  });

  test('перемещение ключей меняет местами соседние строки и проверяет границы', () => {
    const initial = createQueryBuilderRowKeys(3, 'order');
    const moved = moveQueryBuilderRowKey(initial, 0, 1);
    assert.deepStrictEqual(moved.keys, ['order-2', 'order-1', 'order-3']);

    assert.strictEqual(moveQueryBuilderRowKey(initial, -1, 1), initial);
    assert.strictEqual(moveQueryBuilderRowKey(initial, 0, 3), initial);
    assert.strictEqual(moveQueryBuilderRowKey(initial, 1, 0), initial);
    assert.strictEqual(moveQueryBuilderRowKey(initial, 0, -1), initial);
  });

  test('синхронизация с длиной списка: без изменений, рост и сокращение', () => {
    const initial = createQueryBuilderRowKeys(2, 'union');
    assert.strictEqual(syncQueryBuilderRowKeys(initial, 2), initial);

    const grown = syncQueryBuilderRowKeys(initial, 4);
    assert.deepStrictEqual(grown.keys, ['union-1', 'union-2', 'union-3', 'union-4']);
    assert.strictEqual(grown.nextId, 5);

    const shrunk = syncQueryBuilderRowKeys(grown, 1);
    assert.deepStrictEqual(shrunk.keys, ['union-1']);
    assert.strictEqual(shrunk.nextId, 5);

    const regrown = syncQueryBuilderRowKeys(shrunk, 2);
    assert.deepStrictEqual(regrown.keys, ['union-1', 'union-5']);
  });

  test('внешняя замена модели пересоздаёт ключи, не переиспользуя старые', () => {
    const initial = createQueryBuilderRowKeys(2, 'aggregate');
    const removed = removeQueryBuilderRowKey(initial, 1);
    const replaced = resetQueryBuilderRowKeys(removed, 2);
    assert.deepStrictEqual(replaced.keys, ['aggregate-3', 'aggregate-4']);
    assert.strictEqual(replaced.prefix, 'aggregate');
    assert.strictEqual(replaced.nextId, 5);
    assert.notDeepStrictEqual(replaced.keys, initial.keys);

    const resetEmpty = resetQueryBuilderRowKeys(replaced, 0);
    assert.deepStrictEqual(resetEmpty.keys, []);
    assert.strictEqual(resetEmpty.nextId, 5);
  });
});
