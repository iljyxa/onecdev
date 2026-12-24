import type { BaselineEntry, BaselineRange } from './BslDiagnosticsBaselineFormat';

export interface SingleDiagnosticTarget {
  readonly code: string;
  readonly range: BaselineRange;
}

/**
 * Переводит колонку LSP (единицы UTF-16, как в `vscode.Range.character`) в номер
 * code point в строке (как в диапазонах baseline, которые пишет CLI `bsl-analyzer`).
 * Суррогатная пара считается одним символом; колонка внутри пары прижимается к её началу.
 */
export function utf16ColumnToCodePoint(lineText: string, column: number): number {
  const limit = Math.max(0, Math.min(column, lineText.length));
  let units = 0;
  let codePoints = 0;
  while (units < limit) {
    const first = lineText.charCodeAt(units);
    const second = units + 1 < lineText.length ? lineText.charCodeAt(units + 1) : 0;
    const isPair = first >= 0xd800 && first <= 0xdbff && second >= 0xdc00 && second <= 0xdfff;
    const width = isPair ? 2 : 1;
    if (units + width > limit) {
      break;
    }
    units += width;
    codePoints++;
  }
  return codePoints;
}

/** Нормализует диапазон диагностики из LSP в систему колонок code points. */
export function normalizeLspRangeToCodePoints(range: BaselineRange, text: string): BaselineRange {
  const lines = text.split(/\r\n|\n|\r/);
  const convert = (line: number, column: number): number => {
    const lineText = lines.at(line);
    return lineText === undefined ? column : utf16ColumnToCodePoint(lineText, column);
  };
  return {
    start_line: range.start_line,
    start_column: convert(range.start_line, range.start_column),
    end_line: range.end_line,
    end_column: convert(range.end_line, range.end_column),
  };
}

function rangeKey(range: BaselineRange): string {
  return `${String(range.start_line)}:${String(range.start_column)}:${String(range.end_line)}:${String(range.end_column)}`;
}

export function selectSingleEntry(
  entries: readonly BaselineEntry[],
  selection: SingleDiagnosticTarget
): BaselineEntry[] {
  const selectedRange = rangeKey(selection.range);
  const matches = entries.filter(
    (entry) => entry.code === selection.code && rangeKey(entry.range) === selectedRange
  );
  if (matches.length === 0) {
    throw new Error(
      `Замечание ${selection.code} не найдено среди текущих замечаний файла. `
      + 'Возможно, диагностики устарели или файл изменился.'
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `Замечание ${selection.code} неоднозначно сопоставляется с текущим снимком файла.`
    );
  }
  return [matches[0]];
}

export function selectByFingerprints(
  entries: readonly BaselineEntry[],
  fingerprints: readonly string[]
): BaselineEntry[] {
  const wanted = new Set(fingerprints);
  return entries.filter((entry) => wanted.has(entry.fingerprint));
}
