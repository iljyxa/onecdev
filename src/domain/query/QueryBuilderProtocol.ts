/**
 * Общий контракт конструктора запросов 1С для host и webview.
 * Чистый домен: типы импортируются и host-стороной, и Vue-приложением.
 */
import type { MetaKind } from '../MetaTypes';
import type {
  QueryAggregateFunction,
  QueryDocument,
  QueryExpression,
  QueryJoin,
  QueryJoinKind,
  QueryOrderItem,
  QuerySelectItem,
  QuerySelectNestedField,
  QuerySelectStatement,
  QuerySortDirection,
  QuerySource,
} from './QueryModel';
import type { QueryVirtualTableParameter } from './QueryTableCatalog';

export type {
  QueryAggregateFunction,
  QueryJoinKind,
  QuerySortDirection,
};
export type QueryDocumentDto = QueryDocument;
export type QuerySelectStatementDto = QuerySelectStatement;
export type QuerySelectItemDto = QuerySelectItem;
export type QuerySelectNestedFieldDto = QuerySelectNestedField;
export type QuerySourceDto = QuerySource;
export type QueryJoinDto = QueryJoin;
export type QueryOrderItemDto = QueryOrderItem;
export type QueryExpressionDto = QueryExpression;

export interface QueryMetadataTableDto {
  readonly name: string;
  readonly kind: MetaKind;
  readonly objectName: string;
  readonly tabularSection?: string;
  readonly virtualTable?: string;
  readonly parameters?: readonly QueryVirtualTableParameter[];
}

export interface QueryMetadataFieldDto {
  readonly name: string;
  readonly synonym?: string;
  readonly type?: string;
}

export interface QueryBuilderStateDto {
  /** Идентификатор сеанса панели: webview возвращает его в каждом сообщении. */
  readonly sessionId: number;
  readonly mode: 'create' | 'edit';
  readonly document: QueryDocument;
  readonly activeStatementIndex: number;
  readonly previewQuery: string;
  readonly validationErrors: readonly string[];
  readonly tables: readonly QueryMetadataTableDto[];
  readonly fields: Readonly<Record<string, readonly QueryMetadataFieldDto[]>>;
}

export type QueryBuilderStatusKind = 'idle' | 'error' | 'success';

export type QueryBuilderUiMessage =
  | { readonly type: 'ready' }
  | { readonly type: 'update'; readonly document: QueryDocument }
  | { readonly type: 'requestTableFields'; readonly table: string }
  | { readonly type: 'expressionErrors'; readonly errors: readonly string[] }
  /** Локальный документ изменён, но не отправлен (например, сверх бюджета DTO). */
  | { readonly type: 'documentPending' }
  | { readonly type: 'confirm'; readonly document: QueryDocument }
  | { readonly type: 'cancel' };

type WithSessionId<Message> = Message extends unknown
  ? Message & { readonly sessionId: number }
  : never;

/** Входящее на хосте сообщение webview: тот же конверт плюс id сеанса панели. */
export type QueryBuilderUiIncomingMessage = WithSessionId<QueryBuilderUiMessage>;

export type QueryBuilderHostMessage =
  | {
      readonly type: 'queryBuilderState';
      readonly state: QueryBuilderStateDto;
      /** true — заменить локальный документ (открытие/переоткрытие панели); false — только поля и таблицы. */
      readonly replaceDocument: boolean;
    }
  | {
      readonly type: 'queryBuilderPreview';
      readonly previewQuery: string;
      readonly validationErrors: readonly string[];
    }
  | {
      readonly type: 'queryBuilderStatus';
      readonly kind: QueryBuilderStatusKind;
      readonly message: string;
    };
