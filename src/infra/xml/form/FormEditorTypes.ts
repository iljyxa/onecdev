/**
 * Контракт визуального редактора управляемой формы. Живёт в infra рядом с
 * XML-сервисами формы, чтобы webview получал готовые данные и не занимался
 * разбором XML и вычислением путей.
 */
import type { EnumPropertyOption } from '../PropertySchema';

export type FormEditorPropertyKind = 'string' | 'boolean' | 'enum' | 'number';

export interface FormEditorPropertyField {
  readonly key: string;
  readonly label: string;
  readonly kind: FormEditorPropertyKind;
  readonly value: string | boolean | number | null;
  readonly enumOptions?: readonly EnumPropertyOption[];
  readonly readonly?: boolean;
}

export type FormElementKind =
  | 'group'
  | 'columnGroup'
  | 'input'
  | 'check'
  | 'radio'
  | 'label'
  | 'labelField'
  | 'picture'
  | 'picField'
  | 'calendar'
  | 'table'
  | 'pages'
  | 'page'
  | 'button'
  | 'cmdBar'
  | 'popup'
  | 'buttonGroup'
  | 'unknown';

export interface FormEditorEvent {
  readonly name: string;
  readonly handler: string;
  readonly callType?: string;
}

export type FormPreviewKind = 'group' | 'pages' | 'page' | 'field' | 'table' | 'button' | 'decoration';

export interface FormEditorElementNode {
  readonly tag: string;
  readonly kind: FormElementKind;
  readonly name: string;
  readonly id: string;
  readonly title?: string;
  readonly dataPath?: string;
  readonly commandName?: string;
  readonly parent: string | null;
  readonly events: readonly FormEditorEvent[];
  readonly allowedEvents: readonly string[];
  readonly properties: readonly FormEditorPropertyField[];
  readonly children: readonly FormEditorElementNode[];
  readonly previewKind: FormPreviewKind;
}

export interface FormEditorAttributeNode {
  readonly name: string;
  readonly id: string;
  readonly title?: string;
  readonly types: readonly string[];
  readonly typeText: string;
  readonly main: boolean;
  readonly savedData: boolean;
  readonly properties: readonly FormEditorPropertyField[];
}

export interface FormEditorCommandAction {
  readonly handler: string;
  readonly callType?: string;
}

export interface FormEditorCommandNode {
  readonly name: string;
  readonly id: string;
  readonly title?: string;
  readonly actions: readonly FormEditorCommandAction[];
  readonly properties: readonly FormEditorPropertyField[];
}

export interface FormEditorParameterNode {
  readonly name: string;
  readonly id: string;
  readonly typeText: string;
  readonly key: boolean;
  readonly properties: readonly FormEditorPropertyField[];
}

export interface FormPreviewNode {
  readonly kind: FormPreviewKind;
  readonly name: string;
  readonly label: string;
  readonly dataPath?: string;
  readonly commandName?: string;
  readonly children: readonly FormPreviewNode[];
}

export interface FormEditorSnapshot {
  readonly formPath: string;
  readonly modulePath: string;
  readonly formName: string;
  readonly title: string;
  readonly formatVersion: string;
  readonly properties: readonly FormEditorPropertyField[];
  readonly elements: readonly FormEditorElementNode[];
  readonly attributes: readonly FormEditorAttributeNode[];
  readonly commands: readonly FormEditorCommandNode[];
  readonly parameters: readonly FormEditorParameterNode[];
  readonly formEvents: readonly FormEditorEvent[];
  readonly moduleHandlers: readonly string[];
  readonly previewTitle: string;
  readonly preview: readonly FormPreviewNode[];
  readonly dirty: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
}

/** Поле формы, которое можно менять через операцию `setFormProperty`. */
export interface FormDefinitionPatch {
  readonly title?: string;
  readonly properties?: Readonly<Record<string, string | boolean | number>>;
}

export interface AddElementPayload {
  readonly parent?: string | null;
  readonly kind: string;
  readonly name: string;
  readonly title?: string;
  readonly path?: string;
  readonly command?: string;
  readonly after?: string;
}

export interface UpdateElementPropertyPayload {
  readonly element: string;
  readonly key: string;
  readonly value: string | boolean | number | null;
}

export interface ElementEventPayload {
  readonly element?: string;
  readonly event: string;
  readonly handler?: string;
  readonly callType?: string;
  readonly createHandler?: boolean;
}

export interface AttributePayload {
  readonly originalName?: string;
  readonly name: string;
  readonly title?: string;
  readonly type?: string;
  readonly main?: boolean;
  readonly savedData?: boolean;
  readonly fillChecking?: string;
}

export interface CommandPayload {
  readonly originalName?: string;
  readonly name: string;
  readonly title?: string;
  readonly action?: string;
  readonly shortcut?: string;
  readonly callType?: string;
  readonly representation?: string;
}

export interface ParameterPayload {
  readonly originalName?: string;
  readonly name: string;
  readonly type?: string;
  readonly key?: boolean;
}

export type FormEditorOperation =
  | { readonly type: 'setFormProperty'; readonly patch: FormDefinitionPatch }
  | { readonly type: 'addElement'; readonly payload: AddElementPayload }
  | { readonly type: 'removeElement'; readonly element: string }
  | { readonly type: 'renameElement'; readonly element: string; readonly newName: string }
  | { readonly type: 'moveElement'; readonly element: string; readonly parent?: string | null; readonly index?: number }
  | { readonly type: 'updateElementProperty'; readonly payload: UpdateElementPropertyPayload }
  | { readonly type: 'bindEvent'; readonly payload: ElementEventPayload }
  | { readonly type: 'unbindEvent'; readonly payload: ElementEventPayload }
  | { readonly type: 'addAttribute'; readonly payload: AttributePayload }
  | { readonly type: 'updateAttribute'; readonly payload: AttributePayload }
  | { readonly type: 'removeAttribute'; readonly name: string }
  | { readonly type: 'addCommand'; readonly payload: CommandPayload }
  | { readonly type: 'updateCommand'; readonly payload: CommandPayload }
  | { readonly type: 'removeCommand'; readonly name: string }
  | { readonly type: 'addParameter'; readonly payload: ParameterPayload }
  | { readonly type: 'updateParameter'; readonly payload: ParameterPayload }
  | { readonly type: 'removeParameter'; readonly name: string };

export interface FormEditorSaveResult {
  readonly changedFiles: readonly string[];
}

export class FormEditorConflictError extends Error {
  constructor(message = 'Файл формы изменён извне. Перезагрузите форму перед сохранением.') {
    super(message);
    this.name = 'FormEditorConflictError';
  }
}

export const FORM_EDITOR_OPERATION_TYPES: readonly string[] = [
  'setFormProperty', 'addElement', 'removeElement', 'renameElement', 'moveElement',
  'updateElementProperty', 'bindEvent', 'unbindEvent', 'addAttribute', 'updateAttribute',
  'removeAttribute', 'addCommand', 'updateCommand', 'removeCommand', 'addParameter',
  'updateParameter', 'removeParameter',
];

export function isFormEditorOperation(value: unknown): value is FormEditorOperation {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const type = (value as { type?: unknown }).type;
  return typeof type === 'string' && FORM_EDITOR_OPERATION_TYPES.includes(type);
}
