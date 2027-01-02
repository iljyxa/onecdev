/**
 * Соответствие XML-тегов элементов управляемой формы видам редактора.
 * Виды совпадают с ключами DSL-билдера (`TYPE_KEYS`/`KNOWN_EVENTS`), поэтому
 * отдельного реестра событий нет — события берутся из `formBuilderShared`.
 */
import { KNOWN_EVENTS } from './builders/formBuilderShared';
import type { FormElementKind, FormPreviewKind } from './FormEditorTypes';

export const ELEMENT_TAG_TO_KIND: Readonly<Record<string, FormElementKind>> = {
  UsualGroup: 'group',
  ColumnGroup: 'columnGroup',
  InputField: 'input',
  CheckBoxField: 'check',
  RadioButtonField: 'radio',
  LabelDecoration: 'label',
  LabelField: 'labelField',
  PictureDecoration: 'picture',
  PictureField: 'picField',
  CalendarField: 'calendar',
  Table: 'table',
  Pages: 'pages',
  Page: 'page',
  Button: 'button',
  CommandBar: 'cmdBar',
  Popup: 'popup',
  ButtonGroup: 'buttonGroup',
  SpreadSheetDocumentField: 'unknown',
  HTMLDocumentField: 'unknown',
  TextDocumentField: 'unknown',
  ProgressBarField: 'unknown',
  FormattedDocumentField: 'unknown',
  ChartField: 'unknown',
  TrackBarField: 'unknown',
  PDFDocumentField: 'unknown',
  PlannerField: 'unknown',
  GraphicalSchemaField: 'unknown',
  GeographicalSchemaField: 'unknown',
};

/** Канонический тег для вида элемента, создаваемого операцией `addElement`. */
export const KIND_TO_ELEMENT_TAG: Readonly<Record<string, string>> = {
  group: 'UsualGroup',
  columnGroup: 'ColumnGroup',
  input: 'InputField',
  check: 'CheckBoxField',
  radio: 'RadioButtonField',
  label: 'LabelDecoration',
  labelField: 'LabelField',
  picture: 'PictureDecoration',
  picField: 'PictureField',
  calendar: 'CalendarField',
  table: 'Table',
  pages: 'Pages',
  page: 'Page',
  button: 'Button',
  cmdBar: 'CommandBar',
  popup: 'Popup',
};

const CONTAINER_KINDS: ReadonlySet<FormElementKind> = new Set([
  'group', 'columnGroup', 'pages', 'page', 'table', 'cmdBar', 'popup', 'buttonGroup',
]);

const PREVIEW_KIND_BY_ELEMENT_KIND: Readonly<Record<FormElementKind, FormPreviewKind>> = {
  group: 'group',
  columnGroup: 'group',
  buttonGroup: 'group',
  cmdBar: 'group',
  popup: 'group',
  pages: 'pages',
  page: 'page',
  input: 'field',
  check: 'field',
  radio: 'field',
  labelField: 'field',
  picField: 'field',
  calendar: 'field',
  unknown: 'field',
  table: 'table',
  button: 'button',
  label: 'decoration',
  picture: 'decoration',
};

export function isFormElementTag(tag: string): boolean {
  return Object.prototype.hasOwnProperty.call(ELEMENT_TAG_TO_KIND, tag);
}

export function elementKindForTag(tag: string): FormElementKind {
  return Object.prototype.hasOwnProperty.call(ELEMENT_TAG_TO_KIND, tag)
    ? ELEMENT_TAG_TO_KIND[tag]
    : 'unknown';
}

export function elementTagForKind(kind: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(KIND_TO_ELEMENT_TAG, kind) ? KIND_TO_ELEMENT_TAG[kind] : undefined;
}

export function isContainerKind(kind: FormElementKind): boolean {
  return CONTAINER_KINDS.has(kind);
}

export function previewKindFor(kind: FormElementKind): FormPreviewKind {
  return PREVIEW_KIND_BY_ELEMENT_KIND[kind];
}

export function allowedEventsForKind(kind: FormElementKind): readonly string[] {
  return Object.prototype.hasOwnProperty.call(KNOWN_EVENTS, kind) ? KNOWN_EVENTS[kind] : [];
}
