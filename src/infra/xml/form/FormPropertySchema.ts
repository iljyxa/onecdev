/**
 * Схема свойств визуального редактора формы. Подписи, enum-опции и признаки
 * булевых свойств берутся из общего `PropertySchema` — отдельной копии
 * справочника свойств здесь нет. Модуль задаёт только, какие поля показывать
 * у формы, элемента, реквизита, команды и параметра.
 */
import {
  BOOLEAN_PROPERTY_TAGS,
  ENUM_DEFAULTS,
  ENUM_OPTIONS,
  PROPERTY_TITLE_RU,
} from '../PropertySchema';
import type { FormEditorPropertyField, FormEditorPropertyKind, FormElementKind } from './FormEditorTypes';

export interface FormFieldSpec {
  readonly key: string;
  readonly kind: FormEditorPropertyKind;
  readonly enumKey?: string;
  readonly readonly?: boolean;
}

const FORM_BOOLEAN_KEYS: ReadonlySet<string> = new Set([
  'AutoTitle', 'AutoSaveDataInSettings', 'AutoFillCheck', 'Customizable',
  'Visible', 'Enabled', 'ReadOnly', 'MultiLine', 'PasswordMode', 'ChoiceButton',
  'ClearButton', 'SpinButton', 'DropListButton', 'AutoMarkIncomplete', 'TextEdit',
  'SkipOnInput', 'AutoMaxWidth', 'AutoMaxHeight', 'HorizontalStretch', 'VerticalStretch',
  'Hyperlink', 'DefaultButton', 'ShowTitle', 'United', 'ChangeRowSet', 'ChangeRowOrder',
  'Header', 'Footer', 'ChoiceMode', 'EnableStartDrag', 'EnableDrag', 'MainAttribute',
  'SavedData', 'KeyParameter', 'AutoURL', 'RepostOnWrite',
]);

const FORM_NUMBER_KEYS: ReadonlySet<string> = new Set([
  'MaxWidth', 'MaxHeight', 'Width', 'Height', 'HeightInTableRows', 'ColumnsCount',
]);

const ENUM_KEY_OVERRIDES: Readonly<Record<string, string>> = {
  Group: 'ElementGroup',
  Representation: 'ElementRepresentation',
};

const LABEL_OVERRIDES: Readonly<Record<string, string>> = {
  Group: 'Группировка',
};

function lookup(table: Readonly<Record<string, string>>, key: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

function hasOwnKey(table: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(table, key);
}

function spec(key: string, readonly = false): FormFieldSpec {
  const kind: FormEditorPropertyKind = hasOwnKey(ENUM_OPTIONS, key)
    ? 'enum'
    : FORM_BOOLEAN_KEYS.has(key) || BOOLEAN_PROPERTY_TAGS.has(key)
      ? 'boolean'
      : FORM_NUMBER_KEYS.has(key)
        ? 'number'
        : 'string';
  return { key, kind, readonly };
}

const COMMON_VISUAL: readonly FormFieldSpec[] = [
  spec('Title'), spec('Visible'), spec('Enabled'), spec('ReadOnly'),
];

const INPUT_PROPERTIES: readonly FormFieldSpec[] = [
  ...COMMON_VISUAL,
  spec('DataPath'), spec('TitleLocation'), spec('MultiLine'), spec('PasswordMode'),
  spec('ChoiceButton'), spec('ClearButton'), spec('SpinButton'), spec('DropListButton'),
  spec('AutoMarkIncomplete'), spec('TextEdit'), spec('SkipOnInput'),
  spec('AutoMaxWidth'), spec('MaxWidth'), spec('AutoMaxHeight'), spec('MaxHeight'),
  spec('Width'), spec('Height'), spec('HorizontalStretch'), spec('VerticalStretch'),
];

const ELEMENT_PROPERTIES: Readonly<Record<FormElementKind, readonly FormFieldSpec[]>> = {
  group: [...COMMON_VISUAL, spec('Group'), spec('ShowTitle'), spec('United')],
  columnGroup: [...COMMON_VISUAL, spec('Group'), spec('ShowTitle')],
  input: INPUT_PROPERTIES,
  check: [...COMMON_VISUAL, spec('DataPath'), spec('TitleLocation')],
  radio: [...COMMON_VISUAL, spec('DataPath'), spec('TitleLocation'), spec('RadioButtonType'), spec('ColumnsCount')],
  label: [...COMMON_VISUAL, spec('Hyperlink'), spec('MaxWidth'), spec('MaxHeight')],
  labelField: [...COMMON_VISUAL, spec('DataPath'), spec('Hyperlink')],
  picture: [...COMMON_VISUAL, spec('Hyperlink'), spec('Width'), spec('Height')],
  picField: [...COMMON_VISUAL, spec('DataPath'), spec('Width'), spec('Height')],
  calendar: [...COMMON_VISUAL, spec('DataPath')],
  table: [
    ...COMMON_VISUAL,
    spec('DataPath'), spec('Representation'), spec('CommandBarLocation'), spec('Header'), spec('Footer'),
    spec('ChangeRowSet'), spec('ChangeRowOrder'), spec('HeightInTableRows'), spec('SearchStringLocation'),
    spec('ChoiceMode'), spec('InitialTreeView'), spec('EnableStartDrag'), spec('EnableDrag'),
    spec('RowPictureDataPath'),
  ],
  pages: [...COMMON_VISUAL, spec('PagesRepresentation')],
  page: [...COMMON_VISUAL, spec('Group')],
  button: [
    ...COMMON_VISUAL, spec('CommandName'), spec('DefaultButton'), spec('Representation'),
    spec('LocationInCommandBar'),
  ],
  cmdBar: [...COMMON_VISUAL],
  popup: [...COMMON_VISUAL, spec('Representation')],
  buttonGroup: [...COMMON_VISUAL],
  unknown: [...COMMON_VISUAL],
};

const FORM_PROPERTIES: readonly FormFieldSpec[] = [
  spec('Title'), spec('AutoTitle'), spec('WindowOpeningMode'), spec('CommandBarLocation'),
  spec('SaveDataInSettings'), spec('AutoSaveDataInSettings'), spec('AutoTime'),
  spec('AutoFillCheck'), spec('Customizable'), spec('VerticalScroll'), spec('Width'), spec('Height'),
];

const ATTRIBUTE_PROPERTIES: readonly FormFieldSpec[] = [
  spec('Name', true), spec('Title'), spec('Type'), spec('MainAttribute'),
  spec('SavedData'), spec('FillChecking'),
];

const COMMAND_PROPERTIES: readonly FormFieldSpec[] = [
  spec('Name', true), spec('Title'), spec('Action'), spec('Shortcut'),
  spec('CallType'), spec('Representation'),
];

const PARAMETER_PROPERTIES: readonly FormFieldSpec[] = [
  spec('Name', true), spec('Type'), spec('KeyParameter'),
];

export function formPropertySpecs(): readonly FormFieldSpec[] {
  return FORM_PROPERTIES;
}

export function elementPropertySpecs(kind: FormElementKind): readonly FormFieldSpec[] {
  return ELEMENT_PROPERTIES[kind];
}

export function attributePropertySpecs(): readonly FormFieldSpec[] {
  return ATTRIBUTE_PROPERTIES;
}

export function commandPropertySpecs(): readonly FormFieldSpec[] {
  return COMMAND_PROPERTIES;
}

export function parameterPropertySpecs(): readonly FormFieldSpec[] {
  return PARAMETER_PROPERTIES;
}

/**
 * Строит DTO-поля панели свойств: подпись, вид контрола, текущее значение и
 * опции enum — всё из общей схемы `PropertySchema`.
 */
export function buildFormPropertyFields(
  specs: readonly FormFieldSpec[],
  values: Readonly<Record<string, string | boolean | number | null | undefined>>
): FormEditorPropertyField[] {
  return specs.map((field) => {
    const raw = values[field.key];
    const enumKey = field.enumKey ?? lookup(ENUM_KEY_OVERRIDES, field.key) ?? field.key;
    const options = field.kind === 'enum' ? ENUM_OPTIONS[enumKey] : undefined;
    let fallback: string | boolean = '';
    if (field.kind === 'enum') {
      const defaultEnum = lookup(ENUM_DEFAULTS, field.key);
      const firstOption = options?.[0]?.value;
      fallback = defaultEnum ?? firstOption ?? '';
    } else if (field.kind === 'boolean') {
      fallback = false;
    }
    const value = raw ?? fallback;
    const result: FormEditorPropertyField = {
      key: field.key,
      label: lookup(LABEL_OVERRIDES, field.key) ?? lookup(PROPERTY_TITLE_RU, field.key) ?? field.key,
      kind: field.kind,
      value,
      ...(options ? { enumOptions: options } : {}),
      ...(field.readonly ? { readonly: true } : {}),
    };
    return result;
  });
}

export function isFormBooleanProperty(key: string): boolean {
  return FORM_BOOLEAN_KEYS.has(key) || BOOLEAN_PROPERTY_TAGS.has(key);
}
