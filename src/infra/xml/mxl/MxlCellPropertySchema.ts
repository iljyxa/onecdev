/**
 * Декларативная схема свойств ячейки MXL: подписи, виды контролов, enum-опции
 * и секции. Панель свойств выбранной ячейки строится из этой таблицы через
 * общий конвейер `PropertySectionDto` (`ui/views/dto/propertyDto.ts`).
 */
import type { EnumPropertyOption } from '../PropertySchema';
import type { MxlCellPropertyKey } from '../../../domain/mxl/MxlEditorProtocol';

export type MxlCellPropertyKind = 'string' | 'number' | 'boolean' | 'enum' | 'color';

export interface MxlCellPropertyDescriptorBase {
  readonly key: MxlCellPropertyKey;
  readonly title: string;
  readonly kind: MxlCellPropertyKind;
  readonly section: string;
  readonly sectionOrder: number;
}

export type MxlCellPropertyDescriptor =
  | (MxlCellPropertyDescriptorBase & { readonly kind: 'enum'; readonly options: readonly EnumPropertyOption[] })
  | (MxlCellPropertyDescriptorBase & { readonly kind: Exclude<MxlCellPropertyKind, 'enum'>; readonly options?: undefined });

export const MXL_ALIGN_OPTIONS: readonly EnumPropertyOption[] = [
  { value: 'left', label: 'По левому краю' },
  { value: 'center', label: 'По центру' },
  { value: 'right', label: 'По правому краю' },
];

export const MXL_VALIGN_OPTIONS: readonly EnumPropertyOption[] = [
  { value: 'top', label: 'По верху' },
  { value: 'center', label: 'По центру' },
  { value: 'bottom', label: 'По низу' },
];

export const MXL_BORDER_WIDTH_OPTIONS: readonly EnumPropertyOption[] = [
  { value: 'thin', label: 'Тонкая' },
  { value: 'thick', label: 'Толстая' },
];

export const MXL_CELL_PROPERTY_SCHEMA: readonly MxlCellPropertyDescriptor[] = [
  { key: 'text', title: 'Текст', kind: 'string', section: 'Содержимое', sectionOrder: 0 },
  { key: 'param', title: 'Параметр', kind: 'string', section: 'Содержимое', sectionOrder: 0 },
  { key: 'detail', title: 'Поле детальной записи', kind: 'string', section: 'Содержимое', sectionOrder: 0 },
  { key: 'template', title: 'Шаблон заполнения', kind: 'string', section: 'Содержимое', sectionOrder: 0 },
  { key: 'fontFace', title: 'Шрифт', kind: 'string', section: 'Шрифт', sectionOrder: 1 },
  { key: 'fontSize', title: 'Размер шрифта', kind: 'number', section: 'Шрифт', sectionOrder: 1 },
  { key: 'bold', title: 'Полужирный', kind: 'boolean', section: 'Шрифт', sectionOrder: 1 },
  { key: 'italic', title: 'Курсив', kind: 'boolean', section: 'Шрифт', sectionOrder: 1 },
  { key: 'underline', title: 'Подчёркивание', kind: 'boolean', section: 'Шрифт', sectionOrder: 1 },
  { key: 'strikeout', title: 'Зачёркивание', kind: 'boolean', section: 'Шрифт', sectionOrder: 1 },
  { key: 'color', title: 'Цвет текста', kind: 'color', section: 'Шрифт', sectionOrder: 1 },
  { key: 'align', title: 'Выравнивание по горизонтали', kind: 'enum', section: 'Выравнивание и перенос', sectionOrder: 2, options: MXL_ALIGN_OPTIONS },
  { key: 'valign', title: 'Выравнивание по вертикали', kind: 'enum', section: 'Выравнивание и перенос', sectionOrder: 2, options: MXL_VALIGN_OPTIONS },
  { key: 'wrap', title: 'Перенос текста', kind: 'boolean', section: 'Выравнивание и перенос', sectionOrder: 2 },
  { key: 'border', title: 'Границы', kind: 'string', section: 'Рамка и фон', sectionOrder: 3 },
  { key: 'borderWidth', title: 'Толщина границ', kind: 'enum', section: 'Рамка и фон', sectionOrder: 3, options: MXL_BORDER_WIDTH_OPTIONS },
  { key: 'backColor', title: 'Цвет фона', kind: 'color', section: 'Рамка и фон', sectionOrder: 3 },
  { key: 'format', title: 'Формат значения', kind: 'string', section: 'Рамка и фон', sectionOrder: 3 },
  { key: 'span', title: 'Объединение по колонкам', kind: 'number', section: 'Объединение', sectionOrder: 4 },
  { key: 'rowspan', title: 'Объединение по строкам', kind: 'number', section: 'Объединение', sectionOrder: 4 },
];

export function findMxlCellPropertyDescriptor(key: string): MxlCellPropertyDescriptor | undefined {
  return MXL_CELL_PROPERTY_SCHEMA.find((descriptor) => descriptor.key === key);
}
