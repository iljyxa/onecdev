import { findDirectElementRanges, findNestingAwareElementRange } from '../XmlUtils';

export interface MxlXmlValidationIssue {
  readonly severity: 'error' | 'warning' | 'ok';
  readonly message: string;
}

interface TagOccurrence {
  readonly attrs: string;
  readonly inner: string;
  readonly selfClosing: boolean;
}

interface ElementSlice {
  readonly attrs: string;
  readonly inner: string;
  readonly selfClosing: boolean;
}

const NAMED_AREA_TYPES = new Set(['Rows', 'Columns', 'Rectangle']);

/**
 * Проверяет структуру и допустимые значения Template.xml табличного документа
 * по правилам XDTO: числовые индексы (без NaN/null/пустых), диапазоны строк,
 * колонок и палитр, формулы и именованные области.
 */
export function validateMxlXmlStructure(xml: string): MxlXmlValidationIssue[] {
  const issues: MxlXmlValidationIssue[] = [];
  const push = (severity: MxlXmlValidationIssue['severity'], message: string) => {
    issues.push({ severity, message });
  };
  const error = (message: string) => push('error', message);

  const documentInner = getRootInner(xml, 'document') ?? xml;
  const formatCount = countDirectChildren(documentInner, 'format');
  validateRootNumericTags(documentInner, formatCount, error);
  validateFormulaTags(xml, error);

  const columns = readColumnsSize(documentInner, error);
  const fontCount = countDirectChildren(documentInner, 'font');
  const lineCount = countDirectChildren(documentInner, 'line');

  const rows = validateRows(documentInner, columns, formatCount, error);
  const maxRow = rows.reduce((max, row) => (row.index !== null && row.index > max ? row.index : max), -1);
  const height = readDirectIntegerTag(documentInner, 'height', error);
  const effectiveHeight = height !== null && height >= 0 ? height : rows.length;
  if (height !== null && height < 0) {
    error(`height=${String(height)} не может быть отрицательным.`);
  } else if (maxRow >= 0 && effectiveHeight < maxRow + 1) {
    error(`height=${String(effectiveHeight)}, но максимальный индекс строки ${String(maxRow)}.`);
  } else if (height !== null || rows.length > 0) {
    push('ok', `height покрывает строки: ${String(effectiveHeight)}.`);
  }

  validateColumnsItems(documentInner, columns, formatCount, error);
  validateReferencePalettes(xml, fontCount, lineCount, error);
  validateMerges(documentInner, effectiveHeight, columns, error);
  validateNamedAreas(documentInner, effectiveHeight, columns, error);
  return issues;
}

function validateRootNumericTags(
  documentInner: string,
  formatCount: number,
  error: (message: string) => void
): void {
  const vgRows = readDirectIntegerTag(documentInner, 'vgRows', error);
  if (vgRows !== null && vgRows < 0) {
    error(`vgRows=${String(vgRows)} не может быть отрицательным.`);
  }
  const defaultFormatIndex = readDirectIntegerTag(documentInner, 'defaultFormatIndex', error);
  if (defaultFormatIndex !== null && defaultFormatIndex < 0) {
    error(`defaultFormatIndex ${String(defaultFormatIndex)} не может быть отрицательным.`);
  } else if (defaultFormatIndex !== null && defaultFormatIndex > formatCount) {
    error(`defaultFormatIndex ${String(defaultFormatIndex)} больше палитры ${String(formatCount)}.`);
  }
}

function readColumnsSize(documentInner: string, error: (message: string) => void): number {
  const columnsRanges = findDirectElementRanges(documentInner, 'columns');
  if (columnsRanges.length === 0) {
    return 0;
  }
  const block = sliceRange(documentInner, columnsRanges[0].start, columnsRanges[0].end);
  const columnsElement = describeElement(block, 'columns');
  const sizeOccurrences = collectOccurrences(columnsElement.inner, 'size');
  if (sizeOccurrences.length === 0) {
    return 0;
  }
  let parsed = 0;
  for (const occurrence of sizeOccurrences) {
    const value = validateIntegerOccurrence('size', occurrence, error);
    if (value !== null && value < 0) {
      error(`Колонок size не может быть отрицательным: ${String(value)}.`);
      continue;
    }
    if (value !== null) {
      parsed = value;
    }
  }
  return parsed;
}

interface RowInfo {
  readonly index: number | null;
}

function validateRows(
  xml: string,
  columns: number,
  formatCount: number,
  error: (message: string) => void
): RowInfo[] {
  const rows: RowInfo[] = [];
  const seenIndices = new Set<number>();
  for (const range of findDirectElementRanges(xml, 'rowsItem')) {
    const rowsItem = sliceRange(xml, range.start, range.end);
    const rowsItemElement = describeElement(rowsItem, 'rowsItem');
    const indexElement = findDirectChild(rowsItemElement.inner, 'index');
    let rowIndex: number | null = null;
    if (!indexElement) {
      error('Строка rowsItem без обязательного индекса <index>.');
    } else {
      rowIndex = validateIntegerOccurrence('index', indexElement, error);
      if (rowIndex !== null) {
        if (rowIndex < 0) {
          error(`Строка ${String(rowIndex)}: индекс строки не может быть отрицательным.`);
        }
        if (seenIndices.has(rowIndex)) {
          error(`Строка ${String(rowIndex)}: индекс строки повторяется.`);
        }
        seenIndices.add(rowIndex);
      }
    }
    rows.push({ index: rowIndex });

    const rowElement = findDirectChild(rowsItemElement.inner, 'row');
    if (!rowElement) {
      continue;
    }
    validateFormatReference(findDirectChild(rowElement.inner, 'formatIndex'), 'formatIndex', rowPrefix(rowIndex), formatCount, error);
    let positional = 0;
    for (const cellRange of findDirectElementRanges(rowElement.inner, 'c')) {
      const cellWrapper = sliceRange(rowElement.inner, cellRange.start, cellRange.end);
      const wrapperElement = describeElement(cellWrapper, 'c');
      const iElement = findDirectChild(wrapperElement.inner, 'i');
      let columnIndex: number | null = positional;
      if (iElement) {
        columnIndex = validateIntegerOccurrence('i', iElement, error);
        if (columnIndex !== null && columnIndex < 0) {
          error(`Строка ${String(rowIndex ?? '?')}: индекс колонки <i> не может быть отрицательным (${String(columnIndex)}).`);
        }
      }
      positional += 1;
      if (columnIndex !== null && columnIndex >= 0 && columns > 0 && columnIndex >= columns) {
        error(`Строка ${String(rowIndex ?? '?')}: колонка ${String(columnIndex)} вне диапазона ${String(columns)}.`);
      }
      const cellContent = findDirectChild(wrapperElement.inner, 'c');
      if (!cellContent) {
        continue;
      }
      validateCellContent(cellContent.inner, rowIndex, formatCount, error);
    }
  }
  return rows;
}

function validateCellContent(
  cellInner: string,
  rowIndex: number | null,
  formatCount: number,
  error: (message: string) => void
): void {
  validateFormatReference(findDirectChild(cellInner, 'f'), 'f', rowPrefix(rowIndex), formatCount, error);
}

function rowPrefix(rowIndex: number | null): string {
  return rowIndex === null ? 'Строка ?: ' : `Строка ${String(rowIndex)}: `;
}

function validateFormatReference(
  element: TagOccurrence | null,
  tag: string,
  prefix: string,
  formatCount: number,
  error: (message: string) => void
): void {
  if (!element) {
    return;
  }
  const formatIndex = validateIntegerOccurrence(tag, element, error);
  if (formatIndex === null) {
    return;
  }
  if (formatIndex < 0) {
    error(`${prefix}индекс формата <${tag}> не может быть отрицательным (${String(formatIndex)}).`);
  } else if (formatIndex > formatCount) {
    error(`${prefix}формат ${String(formatIndex)} больше палитры ${String(formatCount)}.`);
  }
}

function validateColumnsItems(
  documentInner: string,
  columns: number,
  formatCount: number,
  error: (message: string) => void
): void {
  for (const columnsRange of findDirectElementRanges(documentInner, 'columns')) {
    const columnsBlock = sliceRange(documentInner, columnsRange.start, columnsRange.end);
    const columnsElement = describeElement(columnsBlock, 'columns');
    for (const range of findDirectElementRanges(columnsElement.inner, 'columnsItem')) {
      const itemBlock = sliceRange(columnsElement.inner, range.start, range.end);
      const itemElement = describeElement(itemBlock, 'columnsItem');
      const indexElement = findDirectChild(itemElement.inner, 'index');
      if (indexElement) {
        const columnIndex = validateIntegerOccurrence('index', indexElement, error);
        if (columnIndex !== null && columnIndex < 0) {
          error(`columnsItem: индекс колонки не может быть отрицательным (${String(columnIndex)}).`);
        } else if (columnIndex !== null && columnIndex >= columns) {
          error(`columnsItem: индекс колонки ${String(columnIndex)} вне диапазона ${String(columns)}.`);
        }
      }
      const columnElement = findDirectChild(itemElement.inner, 'column');
      if (!columnElement) {
        continue;
      }
      validateFormatReference(findDirectChild(columnElement.inner, 'formatIndex'), 'formatIndex', 'columnsItem: ', formatCount, error);
    }
  }
}

function validateMerges(
  documentInner: string,
  height: number,
  columns: number,
  error: (message: string) => void
): void {
  for (const range of findDirectElementRanges(documentInner, 'merge')) {
    const mergeBlock = sliceRange(documentInner, range.start, range.end);
    const mergeElement = describeElement(mergeBlock, 'merge');
    const rowIndex = requireMergeIndex(mergeElement.inner, 'r', error);
    const columnIndex = requireMergeIndex(mergeElement.inner, 'c', error);
    requireMergeIndex(mergeElement.inner, 'w', error);
    const hElement = findDirectChild(mergeElement.inner, 'h');
    const mergeHeight = hElement ? validateIntegerOccurrence('h', hElement, error) : null;
    if (mergeHeight !== null && mergeHeight < 0) {
      error(`merge: высота h не может быть отрицательной (${String(mergeHeight)}).`);
    }
    if (rowIndex !== null && rowIndex >= height) {
      error(`merge: строка r=${String(rowIndex)} вне диапазона height=${String(height)}.`);
    }
    if (columnIndex !== null && columns > 0 && columnIndex >= columns) {
      error(`merge: колонка c=${String(columnIndex)} вне диапазона columns=${String(columns)}.`);
    }
  }
}

function requireMergeIndex(
  mergeInner: string,
  tag: string,
  error: (message: string) => void
): number | null {
  const element = findDirectChild(mergeInner, tag);
  if (!element) {
    error(`merge: отсутствует индекс <${tag}>.`);
    return null;
  }
  const value = validateIntegerOccurrence(tag, element, error);
  if (value !== null && value < 0) {
    error(`merge: индекс <${tag}> не может быть отрицательным (${String(value)}).`);
    return null;
  }
  return value;
}

function validateReferencePalettes(
  xml: string,
  fontCount: number,
  lineCount: number,
  error: (message: string) => void
): void {
  for (const occurrence of collectOccurrences(xml, 'font')) {
    if (isPaletteFont(occurrence)) {
      continue;
    }
    const index = validateIntegerOccurrence('font', occurrence, error);
    if (index !== null && index < 0) {
      error(`Ссылка на шрифт ${String(index)} не может быть отрицательной.`);
    } else if (index !== null && index >= fontCount) {
      error(`Ссылка на шрифт ${String(index)} вне палитры ${String(fontCount)}.`);
    }
  }
  for (const tag of ['leftBorder', 'topBorder', 'rightBorder', 'bottomBorder']) {
    for (const occurrence of collectOccurrences(xml, tag)) {
      const index = validateIntegerOccurrence(tag, occurrence, error);
      if (index !== null && index < 0) {
        error(`Ссылка на линию ${String(index)} не может быть отрицательной.`);
      } else if (index !== null && index >= lineCount) {
        error(`Ссылка на линию ${String(index)} вне палитры ${String(lineCount)}.`);
      }
    }
  }
}

function validateFormulaTags(xml: string, error: (message: string) => void): void {
  for (const occurrence of collectOccurrences(xml, 'formula')) {
    if (isNullAttribute(occurrence.attrs)) {
      error('Формула formula: null-значение (xsi:nil="true") недопустимо.');
      continue;
    }
    const text = occurrence.inner.trim();
    if (occurrence.selfClosing || text.length === 0) {
      error('Формула formula: пустая формула недопустима.');
      continue;
    }
    if (/\bNaN\b/i.test(text)) {
      error(`Формула formula содержит недопустимое значение NaN: "${truncate(text)}".`);
    }
  }
}

function validateNamedAreas(
  xml: string,
  height: number,
  columns: number,
  error: (message: string) => void
): void {
  const names = new Set<string>();
  for (const range of findDirectElementRanges(xml, 'namedItem')) {
    const block = sliceRange(xml, range.start, range.end);
    const element = describeElement(block, 'namedItem');
    if (isNullAttribute(element.attrs)) {
      error('Именованная область namedItem: null-значение (xsi:nil="true") недопустимо.');
    }
    const typeMatch = /\bxsi:type\s*=\s*["']([^"']*)["']/.exec(element.attrs);
    const rawType = typeMatch?.[1]?.trim() ?? '';
    if (!rawType) {
      error('Именованная область namedItem без xsi:type.');
    }
    const nameElement = findDirectChild(element.inner, 'name');
    if (!nameElement) {
      error('Именованная область: отсутствует имя <name>.');
    } else {
      if (isNullAttribute(nameElement.attrs) || nameElement.inner.trim().length === 0) {
        error('Именованная область: пустое имя.');
      } else {
        const name = nameElement.inner.trim();
        if (/\bNaN\b/i.test(name)) {
          error(`Именованная область: недопустимое имя "${truncate(name)}".`);
        }
        if (names.has(name)) {
          error(`Именованная область "${name}": имя повторяется.`);
        }
        names.add(name);
      }
    }
    if (rawType !== 'NamedItemCells') {
      continue;
    }
    const areaElement = findDirectChild(element.inner, 'area');
    if (!areaElement) {
      error(`Именованная область "${firstName(nameElement)}": отсутствует блок <area>.`);
      continue;
    }
    const areaTypeElement = findDirectChild(areaElement.inner, 'type');
    if (areaTypeElement) {
      const areaType = areaTypeElement.inner.trim();
      if (!areaType || !NAMED_AREA_TYPES.has(areaType)) {
        error(`Область "${firstName(nameElement)}": недопустимый тип области "${truncate(areaType)}".`);
      }
    }
    const beginRow = requireAreaIndex(areaElement.inner, 'beginRow', firstName(nameElement), error);
    const endRow = requireAreaIndex(areaElement.inner, 'endRow', firstName(nameElement), error);
    const beginColumn = requireAreaIndex(areaElement.inner, 'beginColumn', firstName(nameElement), error);
    const endColumn = requireAreaIndex(areaElement.inner, 'endColumn', firstName(nameElement), error);
    validateAreaRange(beginRow, endRow, height, 'beginRow', 'endRow', firstName(nameElement), error);
    validateAreaRange(beginColumn, endColumn, columns, 'beginColumn', 'endColumn', firstName(nameElement), error);
  }
}

function requireAreaIndex(
  areaInner: string,
  tag: string,
  areaName: string,
  error: (message: string) => void
): number | null {
  const child = findDirectChild(areaInner, tag);
  if (!child) {
    error(`Область "${areaName}": отсутствует индекс ${tag}.`);
    return null;
  }
  return validateIntegerOccurrence(tag, child, (message) => error(`Область "${areaName}": ${message}`));
}

function validateAreaRange(
  begin: number | null,
  end: number | null,
  limit: number,
  beginName: string,
  endName: string,
  areaName: string,
  error: (message: string) => void
): void {
  if (begin !== null && begin < -1) {
    error(`Область ${areaName}: ${beginName} не может быть отрицательным (${String(begin)}).`);
  } else if (begin !== null && begin !== -1 && limit > 0 && begin >= limit) {
    error(`Область ${areaName}: ${beginName} вне диапазона.`);
  }
  if (end !== null && end < -1) {
    error(`Область ${areaName}: ${endName} не может быть отрицательным (${String(end)}).`);
  } else if (end !== null && end !== -1 && limit > 0 && end >= limit) {
    error(`Область ${areaName}: ${endName} вне диапазона.`);
  }
  if (begin !== null && end !== null && begin >= 0 && end >= 0 && begin > end) {
    error(`Область ${areaName}: ${beginName}=${String(begin)} больше ${endName}=${String(end)}.`);
  }
}

function requireIntegerText(
  tag: string,
  text: string,
  attrs: string,
  error: (message: string) => void
): number | null {
  if (isNullAttribute(attrs)) {
    error(`Тег <${tag}>: null-индекс (xsi:nil="true") недопустим.`);
    return null;
  }
  const normalized = text.trim();
  if (normalized.length === 0) {
    error(`Тег <${tag}>: пустой индекс.`);
    return null;
  }
  if (/^(?:NaN|[+-]?(?:Infinity|Inf))$/i.test(normalized)) {
    error(`Тег <${tag}>: недопустимое значение индекса "${normalized}".`);
    return null;
  }
  if (!/^[+-]?\d+$/.test(normalized)) {
    error(`Тег <${tag}>: индекс должен быть целым числом, получено "${truncate(normalized)}".`);
    return null;
  }
  const value = Number(normalized);
  if (!Number.isSafeInteger(value)) {
    error(`Тег <${tag}>: индекс вне допустимого диапазона "${truncate(normalized)}".`);
    return null;
  }
  return value;
}

function validateIntegerOccurrence(
  tag: string,
  occurrence: TagOccurrence,
  error: (message: string) => void
): number | null {
  return requireIntegerText(tag, occurrence.inner, occurrence.attrs, error);
}

function readDirectIntegerTag(
  documentInner: string,
  tag: string,
  error: (message: string) => void
): number | null {
  let result: number | null = null;
  for (const range of findDirectElementRanges(documentInner, tag)) {
    const block = sliceRange(documentInner, range.start, range.end);
    const element = describeElement(block, tag);
    const value = validateIntegerOccurrence(tag, element, error);
    if (value !== null) {
      result = value;
    }
  }
  return result;
}

function collectOccurrences(xml: string, tag: string): TagOccurrence[] {
  const occurrences: TagOccurrence[] = [];
  const openRe = new RegExp(`<${tag}(?=[\\s/>])([^>]*?)(/?)>`, 'g');
  let match: RegExpExecArray | null;
  while ((match = openRe.exec(xml)) !== null) {
    const attrs = match[1];
    const selfClosing = match[2] === '/';
    if (selfClosing) {
      occurrences.push({ attrs, inner: '', selfClosing: true });
      continue;
    }
    const closeIndex = xml.indexOf(`</${tag}>`, openRe.lastIndex);
    if (closeIndex < 0) {
      occurrences.push({ attrs, inner: xml.slice(openRe.lastIndex), selfClosing: false });
      openRe.lastIndex = xml.length;
      continue;
    }
    occurrences.push({ attrs, inner: xml.slice(openRe.lastIndex, closeIndex), selfClosing: false });
    openRe.lastIndex = closeIndex + `</${tag}>`.length;
  }
  return occurrences;
}

function findDirectChild(parentInner: string, tag: string): TagOccurrence | null {
  const ranges = findDirectElementRanges(parentInner, tag);
  if (ranges.length === 0) {
    return null;
  }
  const slice = sliceRange(parentInner, ranges[0].start, ranges[0].end);
  return describeElement(slice, tag);
}

function describeElement(slice: string, tag: string): ElementSlice {
  // Вызывается только на срезах, возвращённых findDirectElementRanges / findNestingAwareElementRange:
  // срез гарантированно начинается с открывающего тега этого имени.
  const openEnd = slice.indexOf('>');
  const selfClosing = slice.charAt(openEnd - 1) === '/';
  const attrs = slice.slice(tag.length + 1, selfClosing ? openEnd - 1 : openEnd);
  if (selfClosing) {
    return { attrs, inner: '', selfClosing: true };
  }
  const closeIndex = slice.lastIndexOf(`</${tag}>`);
  return {
    attrs,
    inner: slice.slice(openEnd + 1, closeIndex),
    selfClosing: false,
  };
}

function sliceRange(xml: string, start: number, end: number): string {
  return xml.slice(start, end);
}

function getRootInner(xml: string, tag: string): string | null {
  const range = findNestingAwareElementRange(xml, tag);
  if (!range || range.closeStart <= range.openEnd) {
    return null;
  }
  return xml.slice(range.openEnd, range.closeStart);
}

function isNullAttribute(attrs: string): boolean {
  return /\bxsi:nil\s*=\s*["']true["']/i.test(attrs);
}

function isPaletteFont(occurrence: TagOccurrence): boolean {
  return occurrence.selfClosing && /\bfaceName\s*=/.test(occurrence.attrs);
}

function countDirectChildren(documentInner: string, tag: string): number {
  return findDirectElementRanges(documentInner, tag).length;
}

function firstName(nameElement: TagOccurrence | null): string {
  if (!nameElement) {
    return '?';
  }
  const name = nameElement.inner.trim();
  return name.length > 0 ? name : '?';
}

function truncate(value: string): string {
  return value.length > 80 ? `${value.slice(0, 80)}…` : value;
}
