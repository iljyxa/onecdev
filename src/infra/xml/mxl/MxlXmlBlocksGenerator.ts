/**
 * Генерация XML-блоков MXL: строки, ячейки, объединения, области, колонки
 * и новый документ с нуля.
 */
import { escapeXmlText } from '../XmlUtils';
import type {
  MxlAreaDefinition,
  MxlCanonicalDefinition,
  MxlDefinition,
  MxlSheetCellDefinition,
  MxlSheetRowDefinition,
} from '../../../domain/mxl/MxlModel';
import { collectMerges } from './MxlModelComparison';
import { PaletteRegistry } from './MxlXmlPaletteRegistry';

const XML_HEADER = '<document xmlns="http://v8.1c.ru/8.2/data/spreadsheet" xmlns:style="http://v8.1c.ru/8.1/data/ui/style" xmlns:v8="http://v8.1c.ru/8.1/data/core" xmlns:v8ui="http://v8.1c.ru/8.1/data/ui" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">';

export function generateRowBlock(row: MxlSheetRowDefinition, registry: PaletteRegistry, eol: string): string {
  const rowElement = generateRowElement(row, registry, eol);
  const parts = [
    '<rowsItem>',
    `\t<index>${String(row.index)}</index>`,
    ...rowElement.split(eol).map((line) => `\t${line}`),
    '</rowsItem>',
  ];
  return parts.join(eol);
}

export function generateRowElement(row: MxlSheetRowDefinition, registry: PaletteRegistry, eol: string): string {
  const parts = ['<row>'];
  if (row.height !== undefined) {
    parts.push(`\t<formatIndex>${String(registry.heightFormatIndex(row.height))}</formatIndex>`);
  }
  if (row.cells.length === 0) {
    parts.push('\t<empty>true</empty>');
  } else {
    for (const cell of row.cells) {
      const wrapperLines = generateCellWrapperLines(cell, row.rowStyle, registry);
      parts.push(...wrapperLines.map((line) => `\t${line}`));
    }
  }
  parts.push('</row>');
  return parts.join(eol);
}

export function generateCellWrapperLines(
  cell: MxlSheetCellDefinition,
  rowStyle: string | undefined,
  registry: PaletteRegistry
): string[] {
  const formatIndex = registry.formatIndexForCell(
    cell.style ?? rowStyle ?? 'default',
    cellFillType(cell)
  );
  const inner = [`<f>${String(formatIndex)}</f>`];
  if (cell.param !== undefined && cell.param.length > 0) {
    inner.push(`<parameter>${escapeXmlText(cell.param)}</parameter>`);
  }
  if (cell.detail !== undefined && cell.detail.length > 0) {
    inner.push(`<detailParameter>${escapeXmlText(cell.detail)}</detailParameter>`);
  }
  const content = cell.text ?? cell.template;
  if (content !== undefined && content.length > 0) {
    inner.push(`<tl><v8:item><v8:lang>ru</v8:lang><v8:content>${escapeXmlText(content)}</v8:content></v8:item></tl>`);
  }
  return [
    '<c>',
    `\t<i>${String(cell.col - 1)}</i>`,
    '\t<c>',
    ...inner.map((line) => `\t${line}`),
    '\t</c>',
    '</c>',
  ];
}

export function cellFillType(cell: MxlSheetCellDefinition): string {
  return cell.param !== undefined && cell.param.length > 0
    ? 'Parameter'
    : cell.template !== undefined && cell.template.length > 0
      ? 'Template'
      : cell.text !== undefined && cell.text.length > 0
        ? 'Text'
        : '';
}

export function generateMergeBlock(
  merge: { row: number; col: number; width: number; height: number },
  eol: string
): string {
  const parts = ['<merge>', `\t<r>${String(merge.row)}</r>`, `\t<c>${String(merge.col)}</c>`];
  if (merge.height > 0) {
    parts.push(`\t<h>${String(merge.height)}</h>`);
  }
  parts.push(`\t<w>${String(merge.width)}</w>`, '</merge>');
  return parts.join(eol);
}

export function generateNamedItemBlock(area: MxlAreaDefinition, eol: string): string {
  return [
    '<namedItem xsi:type="NamedItemCells">',
    `\t<name>${escapeXmlText(area.name)}</name>`,
    '\t<area>',
    `\t\t<type>${String(area.type)}</type>`,
    `\t\t<beginRow>${String(area.beginRow)}</beginRow>`,
    `\t\t<endRow>${String(area.endRow)}</endRow>`,
    `\t\t<beginColumn>${String(area.beginColumn)}</beginColumn>`,
    `\t\t<endColumn>${String(area.endColumn)}</endColumn>`,
    '\t</area>',
    '</namedItem>',
  ].join(eol);
}

export function generateColumnsBlock(
  definition: MxlDefinition,
  defaultWidth: number,
  registry: PaletteRegistry,
  eol: string
): string {
  const parts = ['<columns>', `\t<size>${String(definition.columns)}</size>`];
  for (const [spec, raw] of Object.entries(definition.columnWidths ?? {})) {
    const width = resolveColumnWidth(raw, defaultWidth);
    for (const col of parseColumnSpec(spec)) {
      const formatIndex = registry.widthFormatIndex(width);
      parts.push(`\t<columnsItem><index>${String(col - 1)}</index><column><formatIndex>${String(formatIndex)}</formatIndex></column></columnsItem>`);
    }
  }
  parts.push('</columns>');
  return parts.join(eol);
}

export function resolveColumnWidth(raw: string | number, defaultWidth: number): number {
  const text = String(raw);
  if (text.endsWith('x')) {
    return Math.round(Number(text.slice(0, -1)) * defaultWidth);
  }
  return Number(text);
}

export function parseColumnSpec(spec: string): number[] {
  const values: number[] = [];
  for (const part of spec.split(',')) {
    const trimmed = part.trim();
    const range = /^(\d+)(?:-(\d+))?$/.exec(trimmed);
    if (range === null) { continue; }
    const start = Number(range[1]);
    const endText = range.at(2);
    const end = endText === undefined ? start : Number(endText);
    for (let col = start; col <= end; col += 1) {
      if (col > 0) { values.push(col); }
    }
  }
  return values;
}

export function buildFreshDocument(desired: MxlCanonicalDefinition): string {
  const registry = new PaletteRegistry(undefined, desired);
  const defaultWidth = desired.defaultWidth;
  const defaultFormatIndex = registry.widthFormatIndex(defaultWidth);
  const rows = desired.sheet.rows;
  const rowBlocks = rows.map((row) => generateRowBlock(row, registry, '\n'));
  const columnsBlock = generateColumnsBlock(desired, defaultWidth, registry, '\n');
  const merges = collectMerges(rows);
  const mergeBlocks = merges.map((merge) => generateMergeBlock(merge, '\n'));
  const namedBlocks = desired.areas.map((area) => generateNamedItemBlock(area, '\n'));
  const palette = registry.newPaletteBlocks();
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    XML_HEADER,
    '\t<languageSettings>',
    '\t\t<currentLanguage>ru</currentLanguage>',
    '\t\t<defaultLanguage>ru</defaultLanguage>',
    '\t\t<languageInfo><id>ru</id><code>Русский</code><description>Русский</description></languageInfo>',
    '\t</languageSettings>',
    `\t${columnsBlock}`,
    ...rowBlocks.map((block) => `\t${block}`),
    '\t<templateMode>true</templateMode>',
    `\t<defaultFormatIndex>${String(defaultFormatIndex)}</defaultFormatIndex>`,
    `\t<height>${String(rows.length)}</height>`,
    `\t<vgRows>${String(rows.length)}</vgRows>`,
    ...mergeBlocks.map((block) => `\t${block}`),
    ...namedBlocks.map((block) => `\t${block}`),
    ...palette.map((block) => `\t${block}`),
    '</document>',
    '',
  ];
  return lines.join('\n');
}
