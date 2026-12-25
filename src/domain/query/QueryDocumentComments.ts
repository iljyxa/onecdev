/**
 * Привязка комментариев к QuerySelectQuery и его частям.
 * Реализация живёт в QueryExpressionComments, чтобы хвостовые комментарии
 * подзапросов и выражений обрабатывались единым рекурсивным правилом без
 * циклических импортов. Модуль сохраняет прежнюю точку импорта.
 */
export {
  appendBranchComments,
  appendExpressionComments,
  appendForUpdateComments,
  appendQueryPreTotalsComments,
  appendQueryTrailingComments,
  appendSelectItemTrailingComments,
  appendSourceComments,
  appendTableSourceComments,
  prependSourceComments,
} from './QueryExpressionComments';
