import type { MxlCellDefinition, MxlDefinition, MxlFontDefinition, MxlStyleDefinition } from '../../../domain/mxl/MxlModel';
import type {
  MxlCellPropertyKey,
  MxlCellRef,
  MxlPropertyControlDto,
  MxlPropertySectionDto,
} from '../../../domain/mxl/MxlEditorProtocol';
import { findMxlCell } from '../../../domain/mxl/MxlModelQueries';
import {
  MXL_CELL_PROPERTY_SCHEMA,
  type MxlCellPropertyDescriptor,
} from '../../../infra/xml/mxl/MxlCellPropertySchema';
import { buildPropertySections } from '../dto/propertyDto';
import type { ObjectPropertyItem } from '../../tree/nodeBuilders/_types';

type CellPropertyValue = string | number | boolean;

const DESCRIPTORS_BY_KEY = Object.fromEntries(
  MXL_CELL_PROPERTY_SCHEMA.map((descriptor) => [descriptor.key, descriptor])
) as Record<string, MxlCellPropertyDescriptor>;

export function buildMxlCellPropertySections(
  definition: MxlDefinition,
  selection: MxlCellRef | null,
  readonly: boolean
): MxlPropertySectionDto[] {
  if (selection === null) {
    return [];
  }
  const cell = findMxlCell(definition, selection.row, selection.col);
  const style = cell?.style !== undefined ? definition.styles?.[cell.style] : undefined;
  const font = style?.font !== undefined ? definition.fonts?.[style.font] : undefined;
  const values = cellPropertyValues(cell, style, font);
  const items: ObjectPropertyItem[] = MXL_CELL_PROPERTY_SCHEMA.map((descriptor) => ({
    key: descriptor.key,
    title: descriptor.title,
    kind: descriptor.kind === 'boolean' ? 'boolean' : descriptor.kind === 'enum' ? 'enum' : 'string',
    value: toPropertyItemValue(descriptor, values[descriptor.key]),
    section: descriptor.section,
    sectionOrder: descriptor.sectionOrder,
    ...(readonly ? { readonly: true } : {}),
  }));
  const sections = buildPropertySections(items);
  return sections.map((section) => ({
    id: section.id,
    title: section.title,
    controls: section.controls.map((control) => {
      const descriptor = DESCRIPTORS_BY_KEY[control.id];
      return toControlDto(descriptor, values[descriptor.key], readonly);
    }),
  }));
}

function cellPropertyValues(
  cell: MxlCellDefinition | undefined,
  style: MxlStyleDefinition | undefined,
  font: MxlFontDefinition | undefined
): Record<MxlCellPropertyKey, CellPropertyValue> {
  return {
    text: cell?.text ?? '',
    param: cell?.param ?? '',
    detail: cell?.detail ?? '',
    template: cell?.template ?? '',
    fontFace: font?.face ?? '',
    fontSize: font?.size ?? 10,
    bold: font?.bold === true,
    italic: font?.italic === true,
    underline: font?.underline === true,
    strikeout: font?.strikeout === true,
    color: style?.color ?? '',
    align: style?.align ?? '',
    valign: style?.valign ?? '',
    wrap: style?.wrap === true,
    border: style?.border ?? '',
    borderWidth: style?.borderWidth ?? 'thin',
    backColor: style?.backColor ?? '',
    format: style?.format ?? '',
    span: cell?.span ?? 1,
    rowspan: cell?.rowspan ?? 1,
  };
}

function toPropertyItemValue(
  descriptor: MxlCellPropertyDescriptor,
  value: CellPropertyValue
): ObjectPropertyItem['value'] {
  if (descriptor.kind === 'boolean') {
    return value === true;
  }
  if (descriptor.kind === 'enum') {
    return { current: String(value), allowedValues: [...descriptor.options] };
  }
  return String(value);
}

function toControlDto(
  descriptor: MxlCellPropertyDescriptor,
  value: CellPropertyValue,
  readonly: boolean
): MxlPropertyControlDto {
  return {
    id: descriptor.key,
    label: descriptor.title,
    kind: descriptor.kind,
    value,
    ...(descriptor.options !== undefined
      ? { options: descriptor.options.map((option) => ({ value: option.value, label: option.label })) }
      : {}),
    ...(readonly ? { readonly: true } : {}),
  };
}
