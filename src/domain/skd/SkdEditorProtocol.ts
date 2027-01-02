/**
 * Контракт визуального редактора СКД между host-провайдером и Vue-webview.
 * Чистые типы и разбор сообщений webview; XML-логики здесь нет.
 */

export type SkdEditorIssueSeverity = 'error' | 'warning' | 'ok';

export interface SkdEditorIssueDto {
  readonly severity: SkdEditorIssueSeverity;
  readonly message: string;
}

export interface SkdEditorStatusDto {
  readonly kind: 'idle' | 'success' | 'warning' | 'error';
  readonly message: string;
}

export interface SkdDataSourceDto {
  readonly name: string;
  readonly type: string;
}

export interface SkdFieldDto {
  readonly dataPath: string;
  readonly field: string;
  readonly title: string;
  readonly type: string;
  readonly role: string;
  readonly restrict: readonly string[];
}

export interface SkdDataSetDto {
  readonly name: string;
  readonly kind: 'Query' | 'Object' | 'Union' | 'Unknown';
  readonly source: string;
  readonly query: string;
  readonly fields: readonly SkdFieldDto[];
}

export interface SkdCalculatedFieldDto {
  readonly dataPath: string;
  readonly expression: string;
  readonly title: string;
  readonly type: string;
  readonly restrict: readonly string[];
}

export interface SkdTotalFieldDto {
  readonly dataPath: string;
  readonly expression: string;
}

export interface SkdParameterDto {
  readonly name: string;
  readonly title: string;
  readonly type: string;
  readonly value: string;
  readonly hidden: boolean;
  readonly valueListAllowed: boolean;
  readonly use: string;
  readonly denyIncompleteValues: boolean;
}

export interface SkdTemplateDto {
  readonly name: string;
  readonly title: string;
}

export interface SkdSelectionItemDto {
  readonly kind: 'auto' | 'field' | 'other';
  readonly field: string;
}

export interface SkdFilterItemDto {
  readonly kind: 'comparison' | 'other';
  readonly field: string;
  readonly operator: string;
  readonly value: string;
  readonly use: boolean;
}

export interface SkdOrderItemDto {
  readonly kind: 'auto' | 'field' | 'other';
  readonly field: string;
  readonly direction: 'Asc' | 'Desc';
}

export interface SkdDataParameterDto {
  readonly name: string;
  readonly value: string;
  readonly use: boolean;
}

export interface SkdAppearanceValueDto {
  readonly parameter: string;
  readonly value: string;
}

export interface SkdAppearanceItemDto {
  /** Первый параметр/значение и первое условие — для формы редактирования. */
  readonly parameter: string;
  readonly value: string;
  readonly condition: string;
  readonly fields: readonly string[];
  /** Все параметры оформления правила (dcsset:appearance). */
  readonly values: readonly SkdAppearanceValueDto[];
  /** Все условия/группы правила (dcsset:filter). */
  readonly conditions: readonly SkdFilterItemDto[];
}

export interface SkdOutputParameterDto {
  readonly name: string;
  readonly value: string;
}

export interface SkdStructureItemDto {
  readonly name: string;
  readonly groupFields: readonly string[];
  readonly selection: readonly string[];
  readonly children: readonly SkdStructureItemDto[];
}

export interface SkdVariantDto {
  readonly name: string;
  readonly title: string;
  readonly hasPlatformSettings: boolean;
  readonly selection: readonly SkdSelectionItemDto[];
  readonly filter: readonly SkdFilterItemDto[];
  readonly dataParameters: readonly SkdDataParameterDto[];
  readonly order: readonly SkdOrderItemDto[];
  readonly conditionalAppearance: readonly SkdAppearanceItemDto[];
  readonly outputParameters: readonly SkdOutputParameterDto[];
  readonly structure: readonly SkdStructureItemDto[];
}

export interface SkdSchemaModelDto {
  readonly dataSources: readonly SkdDataSourceDto[];
  readonly dataSets: readonly SkdDataSetDto[];
  readonly calculatedFields: readonly SkdCalculatedFieldDto[];
  readonly totalFields: readonly SkdTotalFieldDto[];
  readonly parameters: readonly SkdParameterDto[];
  readonly templates: readonly SkdTemplateDto[];
  readonly variants: readonly SkdVariantDto[];
}

export interface SkdEditorStateDto {
  readonly sessionId: number;
  readonly templatePath: string;
  readonly title: string;
  readonly readonly: boolean;
  readonly readonlyReason: string | null;
  readonly dirty: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly externalChanged: boolean;
  readonly canSave: boolean;
  readonly saveBlockedReason: string | null;
  readonly model: SkdSchemaModelDto;
  readonly issues: readonly SkdEditorIssueDto[];
  readonly errorCount: number;
  readonly warningCount: number;
  readonly status: SkdEditorStatusDto | null;
}

export type SkdEditorUiMessage =
  | { readonly type: 'ready'; readonly sessionId?: number }
  | {
      readonly type: 'applyEdit';
      readonly sessionId: number;
      readonly operation: string;
      readonly value: string;
      readonly dataSet?: string;
      readonly variant?: string;
      readonly index?: number;
    }
  | { readonly type: 'undo'; readonly sessionId: number }
  | { readonly type: 'redo'; readonly sessionId: number }
  | { readonly type: 'save'; readonly sessionId: number }
  | { readonly type: 'revert'; readonly sessionId: number };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSessionId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function isOptionalIndex(value: unknown): value is number | undefined {
  return value === undefined || isSessionId(value);
}

/** Разбирает сообщение webview редактора СКД; некорректное сообщение — `undefined`. */
export function parseSkdEditorUiMessage(raw: unknown): SkdEditorUiMessage | undefined {
  if (!isRecord(raw) || typeof raw.type !== 'string') {
    return undefined;
  }
  const type = raw.type;
  if (type === 'ready') {
    if (raw.sessionId !== undefined && !isSessionId(raw.sessionId)) {
      return undefined;
    }
    return raw.sessionId === undefined
      ? { type: 'ready' }
      : { type: 'ready', sessionId: raw.sessionId };
  }
  if (!isSessionId(raw.sessionId)) {
    return undefined;
  }
  const sessionId = raw.sessionId;
  if (type === 'undo' || type === 'redo' || type === 'save' || type === 'revert') {
    return { type, sessionId };
  }
  if (type !== 'applyEdit') {
    return undefined;
  }
  if (typeof raw.operation !== 'string' || raw.operation.trim().length === 0 || typeof raw.value !== 'string') {
    return undefined;
  }
  const dataSet = raw.dataSet;
  const variant = raw.variant;
  const index = raw.index;
  if (!isOptionalString(dataSet) || !isOptionalString(variant) || !isOptionalIndex(index)) {
    return undefined;
  }
  return {
    type: 'applyEdit',
    sessionId,
    operation: raw.operation,
    value: raw.value,
    ...(dataSet === undefined ? {} : { dataSet }),
    ...(variant === undefined ? {} : { variant }),
    ...(index === undefined ? {} : { index }),
  };
}
