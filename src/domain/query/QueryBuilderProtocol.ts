/**
 * Общий контракт конструктора запросов 1С для host и webview.
 * Чистый домен: типы импортируются и host-стороной, и Vue-приложением.
 */
import type {
  QueryAggregateFunction,
  QueryJoinKind,
  QueryModel,
  QueryOrderItem,
  QuerySelectItem,
  QuerySortDirection,
  QuerySource,
} from './QueryModel';

export type {
  QueryAggregateFunction,
  QueryJoinKind,
  QuerySortDirection,
};
export type QuerySelectItemDto = QuerySelectItem;
export type QuerySourceDto = QuerySource;
export type QueryJoinDto = QueryModel['joins'][number];
export type QueryOrderItemDto = QueryOrderItem;
export type QueryModelDto = QueryModel;

export interface QueryMetadataTableDto {
  readonly name: string;
  readonly kind: string;
  readonly objectName: string;
  readonly tabularSection?: string;
}

export interface QueryMetadataFieldDto {
  readonly name: string;
  readonly synonym?: string;
}

export interface QueryBuilderStateDto {
  readonly mode: 'create' | 'edit';
  readonly model: QueryModel;
  readonly previewQuery: string;
  readonly validationErrors: readonly string[];
  readonly tables: readonly QueryMetadataTableDto[];
  readonly fields: Readonly<Record<string, readonly QueryMetadataFieldDto[]>>;
}

export type QueryBuilderStatusKind = 'idle' | 'error' | 'success';

export type QueryBuilderUiMessage =
  | { readonly type: 'ready' }
  | { readonly type: 'update'; readonly model: QueryModel }
  | { readonly type: 'requestTableFields'; readonly table: string }
  | { readonly type: 'confirm'; readonly model: QueryModel }
  | { readonly type: 'cancel' };

export type QueryBuilderHostMessage =
  | {
      readonly type: 'queryBuilderState';
      readonly state: QueryBuilderStateDto;
      /** true — заменить локальную модель (открытие/переоткрытие панели); false — только поля и таблицы. */
      readonly replaceModel: boolean;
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
