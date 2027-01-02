/** DTO визуального редактора управляемой формы (контракт webview ↔ extension). */

export type FormEditorPropertyKind = 'string' | 'boolean' | 'enum' | 'number';

export interface FormEditorEnumOptionDto {
  readonly value: string;
  readonly label: string;
}

export interface FormEditorPropertyFieldDto {
  readonly key: string;
  readonly label: string;
  readonly kind: FormEditorPropertyKind;
  readonly value: string | boolean | number | null;
  readonly enumOptions?: readonly FormEditorEnumOptionDto[];
  readonly readonly?: boolean;
}

export interface FormEditorEventDto {
  readonly name: string;
  readonly handler: string;
  readonly callType?: string;
}

export interface FormEditorElementDto {
  readonly tag: string;
  readonly kind: string;
  readonly name: string;
  readonly id: string;
  readonly title?: string;
  readonly dataPath?: string;
  readonly commandName?: string;
  readonly parent: string | null;
  readonly events: readonly FormEditorEventDto[];
  readonly allowedEvents: readonly string[];
  readonly properties: readonly FormEditorPropertyFieldDto[];
  readonly children: readonly FormEditorElementDto[];
  readonly previewKind: string;
}

export interface FormEditorAttributeDto {
  readonly name: string;
  readonly id: string;
  readonly title?: string;
  readonly types: readonly string[];
  readonly typeText: string;
  readonly main: boolean;
  readonly savedData: boolean;
  readonly properties: readonly FormEditorPropertyFieldDto[];
}

export interface FormEditorCommandDto {
  readonly name: string;
  readonly id: string;
  readonly title?: string;
  readonly actions: readonly { readonly handler: string; readonly callType?: string }[];
  readonly properties: readonly FormEditorPropertyFieldDto[];
}

export interface FormEditorParameterDto {
  readonly name: string;
  readonly id: string;
  readonly typeText: string;
  readonly key: boolean;
  readonly properties: readonly FormEditorPropertyFieldDto[];
}

export interface FormPreviewNodeDto {
  readonly kind: string;
  readonly name: string;
  readonly label: string;
  readonly dataPath?: string;
  readonly commandName?: string;
  readonly children: readonly FormPreviewNodeDto[];
}

export interface FormEditorStateDto {
  readonly formPath: string;
  readonly modulePath: string;
  readonly formName: string;
  readonly title: string;
  readonly formatVersion: string;
  readonly locked: boolean;
  readonly lockReason?: string;
  readonly properties: readonly FormEditorPropertyFieldDto[];
  readonly elements: readonly FormEditorElementDto[];
  readonly attributes: readonly FormEditorAttributeDto[];
  readonly commands: readonly FormEditorCommandDto[];
  readonly parameters: readonly FormEditorParameterDto[];
  readonly formEvents: readonly FormEditorEventDto[];
  readonly moduleHandlers: readonly string[];
  readonly previewTitle: string;
  readonly preview: readonly FormPreviewNodeDto[];
  readonly dirty: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
}

export type FormEditorMutationOperation =
  | { readonly type: 'setFormProperty'; readonly patch: { readonly title?: string; readonly properties?: Readonly<Record<string, string | boolean | number>> } }
  | { readonly type: 'addElement'; readonly payload: { readonly parent?: string | null; readonly kind: string; readonly name: string; readonly title?: string; readonly path?: string; readonly command?: string; readonly after?: string } }
  | { readonly type: 'removeElement'; readonly element: string }
  | { readonly type: 'renameElement'; readonly element: string; readonly newName: string }
  | { readonly type: 'moveElement'; readonly element: string; readonly parent?: string | null; readonly index?: number }
  | { readonly type: 'updateElementProperty'; readonly payload: { readonly element: string; readonly key: string; readonly value: string | boolean | number | null } }
  | { readonly type: 'bindEvent'; readonly payload: { readonly element?: string; readonly event: string; readonly handler?: string; readonly callType?: string; readonly createHandler?: boolean } }
  | { readonly type: 'unbindEvent'; readonly payload: { readonly element?: string; readonly event: string; readonly handler?: string } }
  | { readonly type: 'addAttribute'; readonly payload: { readonly name: string; readonly title?: string; readonly type?: string; readonly main?: boolean; readonly savedData?: boolean; readonly fillChecking?: string } }
  | { readonly type: 'updateAttribute'; readonly payload: { readonly originalName?: string; readonly name: string; readonly title?: string; readonly type?: string; readonly main?: boolean; readonly savedData?: boolean; readonly fillChecking?: string } }
  | { readonly type: 'removeAttribute'; readonly name: string }
  | { readonly type: 'addCommand'; readonly payload: { readonly name: string; readonly title?: string; readonly action?: string; readonly shortcut?: string; readonly callType?: string; readonly representation?: string } }
  | { readonly type: 'updateCommand'; readonly payload: { readonly originalName?: string; readonly name: string; readonly title?: string; readonly action?: string; readonly shortcut?: string; readonly callType?: string; readonly representation?: string } }
  | { readonly type: 'removeCommand'; readonly name: string }
  | { readonly type: 'addParameter'; readonly payload: { readonly name: string; readonly type?: string; readonly key?: boolean } }
  | { readonly type: 'updateParameter'; readonly payload: { readonly originalName?: string; readonly name: string; readonly type?: string; readonly key?: boolean } }
  | { readonly type: 'removeParameter'; readonly name: string };

export interface FormEditorHostMessage {
  readonly type: 'formEditorState';
  readonly state: FormEditorStateDto;
}

export interface FormEditorUiMessage {
  readonly type: 'formEditorCommand';
  readonly command: string;
  readonly payload?: unknown;
}
