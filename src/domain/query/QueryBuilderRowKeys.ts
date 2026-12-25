/**
 * Стабильные UI-ключи строк списков конструктора запросов.
 * Хранятся отдельно от строгой модели, чтобы ключ следовал за строкой,
 * а не за её позицией при удалении соседних строк.
 */

export interface QueryBuilderRowKeyState {
  readonly prefix: string;
  readonly keys: readonly string[];
  /** Следующий номер не уменьшается при удалении: ключи удалённых строк не переиспользуются. */
  readonly nextId: number;
}

function makeRowKey(prefix: string, id: number): string {
  return `${prefix}-${String(id)}`;
}

function buildRowKeys(prefix: string, count: number, startId: number): QueryBuilderRowKeyState {
  const keys: string[] = [];
  let nextId = startId;
  for (let index = 0; index < count; index++) {
    keys.push(makeRowKey(prefix, nextId));
    nextId++;
  }
  return { prefix, keys, nextId };
}

export function createQueryBuilderRowKeys(count: number, prefix = 'row'): QueryBuilderRowKeyState {
  return buildRowKeys(prefix, count, 1);
}

/** Внешняя замена модели: все ключи пересоздаются, чтобы редакторы строк не переиспользовались. */
export function resetQueryBuilderRowKeys(
  state: QueryBuilderRowKeyState,
  count: number
): QueryBuilderRowKeyState {
  return buildRowKeys(state.prefix, count, state.nextId);
}

export function appendQueryBuilderRowKey(state: QueryBuilderRowKeyState): QueryBuilderRowKeyState {
  return {
    ...state,
    keys: [...state.keys, makeRowKey(state.prefix, state.nextId)],
    nextId: state.nextId + 1,
  };
}

export function insertQueryBuilderRowKey(
  state: QueryBuilderRowKeyState,
  index: number
): QueryBuilderRowKeyState {
  if (!Number.isInteger(index) || index < 0 || index > state.keys.length) {
    return state;
  }
  const keys = [...state.keys];
  keys.splice(index, 0, makeRowKey(state.prefix, state.nextId));
  return { ...state, keys, nextId: state.nextId + 1 };
}

function isValidRowIndex(state: QueryBuilderRowKeyState, index: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < state.keys.length;
}

export function removeQueryBuilderRowKey(
  state: QueryBuilderRowKeyState,
  index: number
): QueryBuilderRowKeyState {
  if (!isValidRowIndex(state, index)) {
    return state;
  }
  return {
    ...state,
    keys: state.keys.filter((_, position) => position !== index),
  };
}

export function moveQueryBuilderRowKey(
  state: QueryBuilderRowKeyState,
  index: number,
  offset: number
): QueryBuilderRowKeyState {
  const target = index + offset;
  if (!isValidRowIndex(state, index) || !isValidRowIndex(state, target) || target === index) {
    return state;
  }
  const keys = [...state.keys];
  const moved = keys[index];
  keys[index] = keys[target];
  keys[target] = moved;
  return { ...state, keys };
}

/** Синхронизация с длиной внешне изменившегося списка без смены ключей оставшихся строк. */
export function syncQueryBuilderRowKeys(
  state: QueryBuilderRowKeyState,
  count: number
): QueryBuilderRowKeyState {
  if (count === state.keys.length) {
    return state;
  }
  if (count < state.keys.length) {
    return { ...state, keys: state.keys.slice(0, count) };
  }
  let next = state;
  for (let index = state.keys.length; index < count; index++) {
    next = appendQueryBuilderRowKey(next);
  }
  return next;
}
