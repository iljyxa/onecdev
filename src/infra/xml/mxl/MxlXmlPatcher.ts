/** Точечная правка существующего Template.xml MXL по снимку блоков парсера. */
import { escapeXmlText, unescapeXml } from '../XmlUtils';
import type {
  MxlCanonicalDefinition,
  MxlSheetCellDefinition,
  MxlSheetRowDefinition,
} from '../../../domain/mxl/MxlModel';
import { cellContentEqual, collectMerges, deepEqual, rowContentEqual, sheetRowsContentEqual, sortMerges } from './MxlModelComparison';
import {
  applyPatches,
  applySimpleTag,
  blockRawWithInner,
  detectChildIndent,
  firstTagBlock,
  replaceInnerRange,
  type Patch,
} from './MxlXmlBlocks';
import {
  cellFillType,
  generateCellWrapperLines,
  generateColumnsBlock,
  generateMergeBlock,
  generateNamedItemBlock,
  generateRowBlock,
  generateRowElement,
} from './MxlXmlBlocksGenerator';
import { PaletteRegistry } from './MxlXmlPaletteRegistry';
import {
  directChildBlocks,
  type MxlParsedDocument,
  type MxlParsedSource,
  type MxlRowSource,
  type XmlBlock,
} from './MxlXmlParser';

export function patchDocument(parsed: MxlParsedDocument, desired: MxlCanonicalDefinition): string {
  const source = parsed.source;
  const eol = source.lineEnding;
  const registry = new PaletteRegistry(source, desired);
  const patches: Patch[] = [];
  const appendBlocks: string[] = [];
  const desiredDefaultWidth = desired.defaultWidth;
  const rows = desired.sheet.rows;

  const columnsChanged =
    desired.columns !== parsed.model.columns ||
    !deepEqual(desired.columnWidths ?? {}, parsed.model.columnWidths ?? {}) ||
    desiredDefaultWidth !== parsed.model.defaultWidth;
  if (columnsChanged) {
    const columnsXml = generateColumnsBlock(desired, desiredDefaultWidth, registry, eol);
    if (source.columnsBlock !== undefined) {
      patches.push({ start: source.columnsBlock.start, end: source.columnsBlock.end, text: columnsXml });
    } else {
      appendBlocks.push(columnsXml);
    }
  }

  const rowsChanged = !sheetRowsContentEqual(parsed.model.sheet.rows, rows);
  if (rowsChanged) {
    const rowBlocks = generateRowBlocks(source, rows, registry, eol);
    const originalRows = source.tagBlocks.get('rowsItem') ?? [];
    if (originalRows.length > 0) {
      patches.push({
        start: originalRows[0].start,
        end: originalRows[originalRows.length - 1].end,
        text: rowBlocks.join(`${eol}\t`),
      });
    } else if (rowBlocks.length > 0) {
      appendBlocks.push(...rowBlocks);
    }
  }

  const desiredMerges = collectMerges(rows);
  const originalMerges = source.merges.map((merge) => ({
    row: merge.row,
    col: merge.col,
    width: merge.width,
    height: merge.height,
  }));
  if (!deepEqual(sortMerges(originalMerges), sortMerges(desiredMerges))) {
    const mergeBlocks = desiredMerges.map((merge) => generateMergeBlock(merge, eol));
    const originalMergeBlocks = source.tagBlocks.get('merge') ?? [];
    if (originalMergeBlocks.length > 0) {
      patches.push({
        start: originalMergeBlocks[0].start,
        end: originalMergeBlocks[originalMergeBlocks.length - 1].end,
        text: mergeBlocks.join(`${eol}\t`),
      });
    } else if (mergeBlocks.length > 0) {
      appendBlocks.push(...mergeBlocks);
    }
  }

  if (!deepEqual(parsed.model.areas, desired.areas)) {
    const namedBlocks = desired.areas.map((area) => generateNamedItemBlock(area, eol));
    const originalNamed = source.namedItems.filter((item) => item.cells);
    const count = Math.max(originalNamed.length, namedBlocks.length);
    for (let index = 0; index < count; index += 1) {
      const original = originalNamed.at(index);
      const next = namedBlocks.at(index);
      if (original !== undefined && next !== undefined) {
        patches.push({ start: original.block.start, end: original.block.end, text: next });
      } else if (original !== undefined) {
        patches.push({ start: original.block.start, end: original.block.end, text: '' });
      } else if (next !== undefined) {
        appendBlocks.push(next);
      }
    }
  }

  const rowCount = rows.length;
  const originalRowCount = parsed.model.sheet.rows.length;
  if (rowCount !== originalRowCount) {
    applySimpleTag(source, patches, appendBlocks, 'height', String(rowCount));
    applySimpleTag(source, patches, appendBlocks, 'vgRows', String(rowCount));
  }
  if (desiredDefaultWidth !== parsed.model.defaultWidth || firstTagBlock(source, 'defaultFormatIndex') === undefined) {
    applySimpleTag(
      source,
      patches,
      appendBlocks,
      'defaultFormatIndex',
      String(registry.widthFormatIndex(desiredDefaultWidth))
    );
  }

  patches.push(...registry.palettePatches());
  const paletteBlocks = registry.newPaletteBlocks();
  if (paletteBlocks.length > 0) {
    appendBlocks.push(...paletteBlocks);
  }

  const trailing = source.rootInner.slice(source.rootInner.trimEnd().length);
  const insertAt = source.rootInner.length - trailing.length;
  const insertions: Patch[] = appendBlocks.length > 0
    ? [{
        start: insertAt,
        end: insertAt,
        text: `${appendBlocks.map((block) => `${eol}\t${block}`).join('')}${trailing.length > 0 ? '' : eol}`,
      }]
    : [];
  const inner = applyPatches(source.rootInner, patches, insertions);
  return source.xml.slice(0, source.rootOpenEnd) + inner + source.xml.slice(source.rootCloseStart);
}

function generateRowBlocks(
  source: MxlParsedSource,
  rows: readonly MxlSheetRowDefinition[],
  registry: PaletteRegistry,
  eol: string
): string[] {
  const sourceRows = source.rows.filter(
    (row): row is MxlRowSource & { readonly block: XmlBlock } => row.block !== undefined
  );
  const consumed = new Set<number>();
  const matches = new Array<number | undefined>(rows.length).fill(undefined);
  const matchUnmatched = (
    accept: (candidate: MxlRowSource & { readonly block: XmlBlock }, rowIndex: number) => boolean
  ): void => {
    for (let index = 0; index < sourceRows.length; index += 1) {
      if (consumed.has(index)) { continue; }
      const candidate = sourceRows[index];
      for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
        if (matches[rowIndex] !== undefined) { continue; }
        if (accept(candidate, rowIndex)) {
          matches[rowIndex] = index;
          consumed.add(index);
          break;
        }
      }
    }
  };

  // 1. Неизменённые строки на своих местах.
  rows.forEach((row, rowIndex) => {
    for (let index = 0; index < sourceRows.length; index += 1) {
      if (consumed.has(index)) { continue; }
      const candidate = sourceRows[index];
      if (candidate.row.index === row.index && rowContentEqual(candidate.row, row)) {
        matches[rowIndex] = index;
        consumed.add(index);
        break;
      }
    }
  });
  // 2. Неизменённые строки, сдвинутые вставкой/удалением другой строки.
  matchUnmatched((candidate, rowIndex) => rowContentEqual(candidate.row, rows[rowIndex]));
  // 3. Изменённые строки на прежнем индексе — патчим их XML, сохраняя незнакомые узлы.
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    if (matches[rowIndex] !== undefined) { continue; }
    const row = rows[rowIndex];
    for (let index = 0; index < sourceRows.length; index += 1) {
      if (consumed.has(index)) { continue; }
      const candidate = sourceRows[index];
      if (candidate.row.index === row.index) {
        matches[rowIndex] = index;
        consumed.add(index);
        break;
      }
    }
  }
  // 4. Оставшиеся изменённые строки — по порядку.
  matchUnmatched(() => true);

  return rows.map((row, rowIndex) => {
    const matchPosition = matches[rowIndex];
    if (matchPosition === undefined) {
      return generateRowBlock(row, registry, eol);
    }
    const candidate = sourceRows[matchPosition];
    if (rowContentEqual(candidate.row, row)) {
      return row.index === candidate.row.index
        ? candidate.block.raw
        : replaceRowIndex(candidate.block.raw, row.index);
    }
    return patchRowsItem(candidate.block, candidate, row, registry, eol);
  });
}

function patchRowsItem(
  block: XmlBlock,
  sourceRow: MxlRowSource,
  desiredRow: MxlSheetRowDefinition,
  registry: PaletteRegistry,
  eol: string
): string {
  const children = directChildBlocks(block);
  const patches: Patch[] = [];
  const indexBlock = children.find((child) => child.tag === 'index');
  if (indexBlock !== undefined && sourceRow.index !== desiredRow.index) {
    patches.push({
      start: indexBlock.start,
      end: indexBlock.end,
      text: `<index>${String(desiredRow.index)}</index>`,
    });
  }
  const rowBlock = children.find((child) => child.tag === 'row');
  if (rowBlock !== undefined) {
    const patchedRow = patchRowElement(rowBlock, sourceRow, desiredRow, registry, eol);
    patches.push({ start: rowBlock.start, end: rowBlock.end, text: patchedRow });
  } else if (desiredRow.cells.length > 0 || desiredRow.height !== undefined) {
    const childIndent = detectChildIndent(block.inner, children, '\t');
    const rowRaw = indentBlock(generateRowElement(desiredRow, registry, eol), childIndent);
    const trailing = block.inner.slice(block.inner.trimEnd().length);
    const insertAt = block.inner.length - trailing.length;
    patches.push({
      start: insertAt,
      end: insertAt,
      text: `${eol}${rowRaw}`,
    });
  }
  return blockRawWithInner(block, applyPatches(block.inner, patches, []));
}

function patchRowElement(
  rowBlock: XmlBlock,
  sourceRow: MxlRowSource,
  desiredRow: MxlSheetRowDefinition,
  registry: PaletteRegistry,
  eol: string
): string {
  const children = directChildBlocks(rowBlock);
  const patches: Patch[] = [];
  const appendParts: string[] = [];
  const childIndent = detectChildIndent(rowBlock.inner, children, '\t\t');
  const formatChild = children.find((child) => child.tag === 'formatIndex');
  let prepend: string | undefined;
  if (sourceRow.row.height !== desiredRow.height) {
    if (desiredRow.height !== undefined) {
      const raw = `<formatIndex>${String(registry.heightFormatIndex(desiredRow.height))}</formatIndex>`;
      if (formatChild !== undefined) {
        patches.push({ start: formatChild.start, end: formatChild.end, text: raw });
      } else {
        prepend = raw;
      }
    } else if (formatChild !== undefined) {
      patches.push({ start: formatChild.start, end: formatChild.end, text: '' });
    }
  }

  const emptyChild = children.find((child) => child.tag === 'empty');
  if (desiredRow.cells.length === 0) {
    if (emptyChild === undefined && sourceRow.cells.length > 0) {
      appendParts.push('<empty>true</empty>');
    }
  } else if (emptyChild !== undefined) {
    patches.push({ start: emptyChild.start, end: emptyChild.end, text: '' });
  }

  const desiredByCol = new Map(desiredRow.cells.map((cell) => [cell.col, cell]));
  const sourceCols = new Set<number>();
  for (const sourceCell of sourceRow.cells) {
    sourceCols.add(sourceCell.col);
    const desiredCell = desiredByCol.get(sourceCell.col);
    if (desiredCell === undefined) {
      patches.push({ start: sourceCell.wrapper.start, end: sourceCell.wrapper.end, text: '' });
      continue;
    }
    if (cellContentEqual(sourceCell.cell, desiredCell)) {
      continue;
    }
    const newCellInner = patchCellElement(
      sourceCell.inner,
      sourceCell.cell,
      desiredCell,
      desiredRow.rowStyle,
      registry,
      eol
    );
    const newWrapperRaw = blockRawWithInner(
      sourceCell.wrapper,
      applyPatches(sourceCell.wrapper.inner, [{
        start: sourceCell.inner.start,
        end: sourceCell.inner.end,
        text: newCellInner,
      }], [])
    );
    patches.push({ start: sourceCell.wrapper.start, end: sourceCell.wrapper.end, text: newWrapperRaw });
  }

  for (const desiredCell of desiredRow.cells) {
    if (sourceCols.has(desiredCell.col)) {
      continue;
    }
    appendParts.push(generateCellWrapperLines(desiredCell, desiredRow.rowStyle, registry).join(eol));
  }
  if (appendParts.length > 0) {
    const trailing = rowBlock.inner.slice(rowBlock.inner.trimEnd().length);
    const insertAt = rowBlock.inner.length - trailing.length;
    const text = appendParts.map((part) => {
      const indented = part.includes(eol)
        ? part.split(eol).map((line) => `${childIndent}${line}`).join(eol)
        : `${childIndent}${part}`;
      return `${eol}${indented}`;
    }).join('');
    patches.push({ start: insertAt, end: insertAt, text });
  }
  if (prepend !== undefined) {
    patches.unshift({ start: 0, end: 0, text: prepend });
  }
  return blockRawWithInner(rowBlock, applyPatches(rowBlock.inner, patches, []));
}

function patchCellElement(
  innerBlock: XmlBlock,
  sourceCell: MxlSheetCellDefinition,
  desiredCell: MxlSheetCellDefinition,
  rowStyle: string | undefined,
  registry: PaletteRegistry,
  eol: string
): string {
  const children = directChildBlocks(innerBlock);
  const childIndent = detectChildIndent(innerBlock.inner, children, '\t\t\t\t');
  const patches: Patch[] = [];
  const appendParts: string[] = [];
  let prepend: string | undefined;

  const formatIndex = registry.formatIndexForCell(
    desiredCell.style ?? rowStyle ?? 'default',
    cellFillType(desiredCell)
  );
  const formatChild = children.find((child) => child.tag === 'f');
  if (formatChild !== undefined) {
    if (formatChild.inner.trim() !== String(formatIndex)) {
      patches.push({ start: formatChild.start, end: formatChild.end, text: `<f>${String(formatIndex)}</f>` });
    }
  } else {
    prepend = `<f>${String(formatIndex)}</f>`;
  }

  collectSimpleCellChildPatch(patches, appendParts, children, 'parameter', desiredCell.param);
  collectSimpleCellChildPatch(patches, appendParts, children, 'detailParameter', desiredCell.detail);
  patchCellText(patches, appendParts, children, sourceCell, desiredCell, childIndent, eol);

  if (appendParts.length > 0) {
    const trailing = innerBlock.inner.slice(innerBlock.inner.trimEnd().length);
    const insertAt = innerBlock.inner.length - trailing.length;
    const text = appendParts.map((part) => `${eol}${childIndent}${part}`).join('');
    patches.push({ start: insertAt, end: insertAt, text });
  }
  if (prepend !== undefined) {
    patches.unshift({ start: 0, end: 0, text: prepend });
  }
  return blockRawWithInner(innerBlock, applyPatches(innerBlock.inner, patches, []));
}

function collectSimpleCellChildPatch(
  patches: Patch[],
  appendParts: string[],
  children: readonly XmlBlock[],
  tag: string,
  desiredValue: string | undefined
): void {
  const hasDesired = desiredValue !== undefined && desiredValue.length > 0;
  const existing = children.find((child) => child.tag === tag);
  if (hasDesired) {
    const raw = `<${tag}>${escapeXmlText(desiredValue)}</${tag}>`;
    if (existing !== undefined) {
      if (unescapeXml(existing.inner.trim()) !== desiredValue) {
        patches.push({ start: existing.start, end: existing.end, text: raw });
      }
    } else {
      appendParts.push(raw);
    }
  } else if (existing !== undefined) {
    patches.push({ start: existing.start, end: existing.end, text: '' });
  }
}

function patchCellText(
  patches: Patch[],
  appendParts: string[],
  children: readonly XmlBlock[],
  sourceCell: MxlSheetCellDefinition,
  desiredCell: MxlSheetCellDefinition,
  childIndent: string,
  eol: string
): void {
  const desiredContent = desiredCell.text ?? desiredCell.template;
  const sourceContent = sourceCell.text ?? sourceCell.template;
  const hasDesired = desiredContent !== undefined && desiredContent.length > 0;
  const hasSource = sourceContent !== undefined && sourceContent.length > 0;
  if (hasDesired === hasSource && desiredContent === sourceContent) {
    return;
  }
  const tlBlock = children.find((child) => child.tag === 'tl');
  if (tlBlock === undefined) {
    appendParts.push(
      `<tl><v8:item><v8:lang>ru</v8:lang><v8:content>${escapeXmlText(String(desiredContent))}</v8:content></v8:item></tl>`
    );
    return;
  }
  if (hasDesired) {
    const tlChildren = directChildBlocks(tlBlock);
    const tlIndent = detectChildIndent(tlBlock.inner, tlChildren, `${childIndent}\t`);
    const items = tlChildren.filter((child) => child.tag === 'v8:item');
    for (const item of items) {
      const contentChild = directChildBlocks(item).find((child) => child.tag === 'v8:content');
      if (contentChild !== undefined) {
        const newItemRaw = replaceInnerRange(
          item,
          contentChild.start,
          contentChild.end,
          `<v8:content>${escapeXmlText(desiredContent)}</v8:content>`
        );
        const newTlInner = applyPatches(tlBlock.inner, [{
          start: item.start,
          end: item.end,
          text: newItemRaw,
        }], []);
        patches.push({
          start: tlBlock.start,
          end: tlBlock.end,
          text: blockRawWithInner(tlBlock, newTlInner),
        });
        return;
      }
    }
    const directContent = tlChildren.find((child) => child.tag === 'v8:content');
    if (directContent !== undefined) {
      patches.push({
        start: tlBlock.start,
        end: tlBlock.end,
        text: replaceInnerRange(
          tlBlock,
          directContent.start,
          directContent.end,
          `<v8:content>${escapeXmlText(desiredContent)}</v8:content>`
        ),
      });
      return;
    }
    const newItem = `<v8:item><v8:lang>ru</v8:lang><v8:content>${escapeXmlText(desiredContent)}</v8:content></v8:item>`;
    const trailing = tlBlock.inner.slice(tlBlock.inner.trimEnd().length);
    const insertAt = tlBlock.inner.length - trailing.length;
    const newTlInner = applyPatches(tlBlock.inner, [{
      start: insertAt,
      end: insertAt,
      text: `${eol}${tlIndent}${newItem}`,
    }], []);
    patches.push({
      start: tlBlock.start,
      end: tlBlock.end,
      text: blockRawWithInner(tlBlock, newTlInner),
    });
    return;
  }
  const tlChildren = directChildBlocks(tlBlock);
  const textTags = new Set(['v8:item', 'v8:content']);
  const otherChildren = tlChildren.filter((child) => !textTags.has(child.tag));
  if (otherChildren.length === 0) {
    patches.push({ start: tlBlock.start, end: tlBlock.end, text: '' });
  } else {
    const removals: Patch[] = tlChildren
      .filter((child) => textTags.has(child.tag))
      .map((child) => ({ start: child.start, end: child.end, text: '' }));
    const newTlInner = applyPatches(tlBlock.inner, removals, []);
    patches.push({
      start: tlBlock.start,
      end: tlBlock.end,
      text: blockRawWithInner(tlBlock, newTlInner),
    });
  }
}

function indentBlock(text: string, indent: string): string {
  return text.split('\n').map((line) => `${indent}${line}`).join('\n');
}

function replaceRowIndex(raw: string, index: number): string {
  return raw.replace(/<index\s*>[\s\S]*?<\/index>/, `<index>${String(index)}</index>`);
}
