import type { InjectionKey } from 'vue';
import type { QueryBuilderUiState } from '../../../src/domain/query/QueryBuilderUiState';

/** Ключ provide/inject состояния конструктора для дочерних редакторов выражений. */
export const QUERY_BUILDER_UI_KEY: InjectionKey<QueryBuilderUiState> = Symbol('query-builder-ui');

let nextExpressionInputId = 0;

/** Уникальный id экземпляра редактора выражения для реестра ошибок документа. */
export function nextQueryExpressionInputId(): string {
  nextExpressionInputId += 1;
  return `expression-${String(nextExpressionInputId)}`;
}
