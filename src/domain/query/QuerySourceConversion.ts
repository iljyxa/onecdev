/**
 * Преобразование вида источника запроса (таблица ↔ подзапрос) для панели
 * конструктора. Сохраняет псевдоним и комментарии, чтобы переключение вида
 * не теряло введённые пользователем данные.
 */
import type {
  QueryComment,
  QuerySelectQuery,
  QuerySubquerySource,
  QueryTableSource,
} from './QueryModel';

const DEFAULT_SUBQUERY_ALIAS = 'Подзапрос';

export function createDefaultSubqueryQuery(): QuerySelectQuery {
  return {
    head: {
      distinct: false,
      select: [
        {
          expression: { kind: 'literal', literalKind: 'number', raw: '1' },
          alias: 'Поле',
        },
      ],
      from: null,
      groupBy: [],
    },
    unions: [],
    orderBy: [],
    autoOrder: false,
  };
}

function withOptionalComments<T extends object>(
  value: T,
  comments: readonly QueryComment[] | undefined
): T {
  return comments === undefined ? value : { ...value, comments };
}

export function createDefaultSubquerySource(alias = DEFAULT_SUBQUERY_ALIAS): QuerySubquerySource {
  const trimmed = alias.trim();
  return {
    kind: 'subquery',
    alias: trimmed === '' ? DEFAULT_SUBQUERY_ALIAS : trimmed,
    query: createDefaultSubqueryQuery(),
  };
}

export function convertTableSourceToSubquery(source: QueryTableSource): QuerySubquerySource {
  const alias = source.alias?.trim() ?? '';
  return withOptionalComments(
    {
      kind: 'subquery',
      alias: alias === '' ? DEFAULT_SUBQUERY_ALIAS : alias,
      query: createDefaultSubqueryQuery(),
    },
    source.comments
  );
}

export function convertSubquerySourceToTable(source: QuerySubquerySource): QueryTableSource {
  const alias = source.alias.trim();
  return withOptionalComments(
    {
      kind: 'table',
      table: '',
      ...(alias === '' ? {} : { alias }),
    },
    source.comments
  );
}
