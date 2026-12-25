/**
 * Типы конструктора запросов 1С для webview.
 * Единый источник — `src/domain/query/QueryBuilderProtocol.ts` и `QueryModel.ts`;
 * host и webview используют один и тот же контракт без дублирования DTO.
 */
export type {
  QueryAggregateFunction,
  QueryJoinKind,
  QuerySortDirection,
  QueryDocumentDto,
  QuerySelectStatementDto,
  QuerySelectItemDto,
  QuerySourceDto,
  QueryJoinDto,
  QueryOrderItemDto,
  QueryExpressionDto,
  QueryMetadataTableDto,
  QueryMetadataFieldDto,
  QueryBuilderStateDto,
  QueryBuilderStatusKind,
  QueryBuilderUiMessage,
  QueryBuilderUiIncomingMessage,
  QueryBuilderHostMessage,
} from '../../../src/domain/query/QueryBuilderProtocol';
