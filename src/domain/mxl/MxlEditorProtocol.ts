/**
 * Контракт визуального редактора MXL между host и Vue-webview.
 * Чистый домен: типы импортируются обеими сторонами.
 */
import type { MxlDefinition } from './MxlModel';

export type MxlCellPropertyKey =
  | 'text'
  | 'param'
  | 'detail'
  | 'template'
  | 'fontFace'
  | 'fontSize'
  | 'bold'
  | 'italic'
  | 'underline'
  | 'strikeout'
  | 'color'
  | 'align'
  | 'valign'
  | 'wrap'
  | 'border'
  | 'borderWidth'
  | 'backColor'
  | 'format'
  | 'span'
  | 'rowspan';

export type MxlEditOperation =
  | { readonly kind: 'setCellText'; readonly row: number; readonly col: number; readonly value: string }
  | {
      readonly kind: 'setCellProperty';
      readonly row: number;
      readonly col: number;
      readonly property: MxlCellPropertyKey;
      readonly value: string | number | boolean | null;
    }
  | { readonly kind: 'merge'; readonly row: number; readonly col: number; readonly rowSpan: number; readonly colSpan: number }
  | { readonly kind: 'unmerge'; readonly row: number; readonly col: number }
  | { readonly kind: 'setColumnWidth'; readonly col: number; readonly width: number }
  | { readonly kind: 'setRowHeight'; readonly row: number; readonly height: number }
  | { readonly kind: 'addRow'; readonly afterRow: number }
  | { readonly kind: 'removeRow'; readonly row: number }
  | {
      readonly kind: 'addArea';
      readonly name: string;
      readonly areaType: 'Rows' | 'Columns' | 'Rectangle';
      readonly beginRow?: number;
      readonly endRow?: number;
      readonly beginColumn?: number;
      readonly endColumn?: number;
    }
  | {
      readonly kind: 'updateArea';
      readonly index: number;
      readonly name?: string;
      readonly areaType?: 'Rows' | 'Columns' | 'Rectangle';
      readonly beginRow?: number;
      readonly endRow?: number;
      readonly beginColumn?: number;
      readonly endColumn?: number;
    }
  | { readonly kind: 'removeArea'; readonly index: number };

export interface MxlCellRef {
  readonly row: number;
  readonly col: number;
}

export interface MxlPropertyOptionDto {
  readonly value: string;
  readonly label: string;
}

export interface MxlPropertyControlDto {
  readonly id: MxlCellPropertyKey;
  readonly label: string;
  readonly kind: 'string' | 'number' | 'boolean' | 'enum' | 'color';
  readonly value: unknown;
  readonly options?: readonly MxlPropertyOptionDto[];
  readonly readonly?: boolean;
}

export interface MxlPropertySectionDto {
  readonly id: string;
  readonly title: string;
  readonly controls: readonly MxlPropertyControlDto[];
}

export interface MxlEditorAreaDto {
  readonly index: number;
  readonly name: string;
  readonly type: string;
  readonly beginRow: number;
  readonly endRow: number;
  readonly beginColumn: number;
  readonly endColumn: number;
  readonly params: readonly string[];
  readonly details: readonly string[];
}

export interface MxlEditorStateDto {
  readonly sessionId: number;
  readonly title: string;
  readonly fileName: string;
  readonly definition: MxlDefinition;
  readonly readonly: boolean;
  readonly readonlyReason?: 'support' | 'supportChangesForbidden' | 'repository';
  readonly dirty: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly externalChange: boolean;
  readonly selection: MxlCellRef | null;
  readonly propertySections: readonly MxlPropertySectionDto[];
  readonly areas: readonly MxlEditorAreaDto[];
  readonly parameters: readonly string[];
  readonly details: readonly string[];
  readonly rowCount: number;
  readonly columnCount: number;
  readonly selectedRowHeight: number | null;
  readonly selectedColumnWidth: number | null;
}

export type MxlEditorStatusKind = 'idle' | 'info' | 'success' | 'warning' | 'error';

export interface MxlEditorValidationIssueDto {
  readonly severity: string;
  readonly message: string;
}

export type MxlEditorUiMessage =
  | { readonly type: 'ready' }
  | { readonly type: 'selectCell'; readonly row: number; readonly col: number }
  | { readonly type: 'edit'; readonly operation: MxlEditOperation }
  | { readonly type: 'undo' }
  | { readonly type: 'redo' }
  | { readonly type: 'save' }
  | { readonly type: 'reload' };

/** Входящее на хосте сообщение webview: конверт с идентификатором сеанса панели. */
export type MxlEditorIncomingMessage = MxlEditorUiMessage & { readonly sessionId: number };

export type MxlEditorHostMessage =
  | { readonly type: 'mxlEditorState'; readonly state: MxlEditorStateDto }
  | {
      readonly type: 'mxlEditorStatus';
      readonly kind: MxlEditorStatusKind;
      readonly message: string;
      readonly issues?: readonly MxlEditorValidationIssueDto[];
    };

/** Единственный способ добавить sessionId к сообщению webview. */
export function withMxlSessionId(message: MxlEditorUiMessage, sessionId: number): MxlEditorIncomingMessage {
  return { ...message, sessionId };
}

/** Преобразует значение контрола панели свойств в значение операции редактора. */
export function parseMxlPropertyInput(
  control: Pick<MxlPropertyControlDto, 'kind'>,
  rawValue: unknown
): string | number | boolean | null | undefined {
  if (control.kind === 'boolean') {
    return rawValue === true;
  }
  if (control.kind === 'number') {
    if (rawValue === '' || rawValue === null || rawValue === undefined) {
      return null;
    }
    const parsed = Number(rawValue);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (typeof rawValue === 'string') {
    return rawValue;
  }
  if (typeof rawValue === 'number' || typeof rawValue === 'boolean') {
    return String(rawValue);
  }
  return null;
}
