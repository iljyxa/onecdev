import {
  decodeBslString,
  hasBslQueryPlaceholders,
  isBslLiteralBoundaryUnsafe,
  isBslStringTemplateCall,
  scanBslSource,
  type BslSourceScan,
} from './BslLiterals';
import { tokenizeQuery } from '../../domain/query/QueryTokenizer';

interface LiteralAtCursor {
  readonly scan: BslSourceScan;
  readonly start: number;
  readonly inner: string;
}

function isQueryText(text: string): boolean {
  return /^\s*ВЫБРАТЬ(?![\p{L}\d_])/iu.test(text);
}

function findLiteralAtCursor(source: string, cursor: number, includeUnclosed: boolean): LiteralAtCursor | undefined {
  if (cursor <= 0) {
    return undefined;
  }
  const scan = scanBslSource(source);
  for (const literal of scan.literals) {
    if (literal.start < cursor && cursor <= literal.end) {
      const inner = decodeBslString(literal.inner);
      if (!isQueryText(inner) || isBslStringTemplateCall(scan, literal) || hasBslQueryPlaceholders(inner)) {
        return undefined;
      }
      return { scan, start: literal.start + 1, inner };
    }
  }
  if (!includeUnclosed) {
    return undefined;
  }
  for (const literal of scan.unclosed) {
    if (literal.start < cursor && cursor <= literal.end) {
      const inner = decodeBslString(source.slice(literal.start + 1, cursor));
      if (!isQueryText(inner) || hasBslQueryPlaceholders(inner)) {
        return undefined;
      }
      return { scan, start: literal.start + 1, inner };
    }
  }
  return undefined;
}

const section = /^(?:ВЫБРАТЬ(?:\s+РАЗЛИЧНЫЕ)?|ИЗ|ГДЕ|СГРУППИРОВАТЬ\s+ПО|УПОРЯДОЧИТЬ\s+ПО|ИМЕЮЩИЕ)$/iu;
const token = /\/\/[^\r\n]*|"(?:[^"\r\n]|"")*"|(?:СГРУППИРОВАТЬ|УПОРЯДОЧИТЬ)\s+ПО(?![\p{L}\d_])|ВЫБРАТЬ\s+РАЗЛИЧНЫЕ(?![\p{L}\d_])|(?:(?:ЛЕВОЕ|ПРАВОЕ|ПОЛНОЕ|ВНУТРЕННЕЕ)\s+)?(?:ВНЕШНЕЕ\s+)?СОЕДИНЕНИЕ(?![\p{L}\d_])|&?[\p{L}\d_]+|\S/giu;

function indent(line: string): string {
  return line.slice(0, line.length - line.trimStart().length);
}

export function continuation(beforeLine: string, unit: string): string | undefined {
  const prefix = beforeLine.replace(/\r?\n$/, '');
  const found = findLiteralAtCursor(prefix, prefix.length, true);
  if (found === undefined) {
    return undefined;
  }
  const line = prefix.slice(prefix.lastIndexOf('\n') + 1);
  const body = prefix.slice(Math.max(found.start, prefix.lastIndexOf('\n') + 1)).replace(/^[ \t]*\|/, '');
  return indent(line) + '|' + (section.test(body.trim()) ? unit : indent(body));
}

export function parameters(source: string, cursor: number): string[] {
  const found = findLiteralAtCursor(source, cursor, true);
  if (found === undefined) {
    return [];
  }
  const query = decodeBslString(source.slice(found.start, cursor));
  const tokens = tokenizeQuery(query);
  const last = tokens[tokens.length - 1] as ReturnType<typeof tokenizeQuery>[number] | undefined;
  if (last?.end !== query.length) {
    return [];
  }
  const partialParameter = last.kind === 'parameter' || (last.kind === 'symbol' && last.raw === '&');
  if (!partialParameter) {
    return [];
  }
  const names = new Map<string, string>();
  for (const item of tokens.slice(0, -1)) {
    if (item.kind !== 'parameter') {
      continue;
    }
    const name = item.raw.slice(1);
    if (!names.has(name.toUpperCase())) {
      names.set(name.toUpperCase(), name);
    }
  }
  return [...names.values()];
}

export function formatQuery(source: string, cursor: number, unit: string) {
  const found = findLiteralAtCursor(source, cursor, false);
  if (found === undefined) {
    return;
  }
  const scan = found.scan;
  const literal = scan.literals.find((item) => item.start + 1 === found.start);
  if (literal === undefined || isBslLiteralBoundaryUnsafe(scan, literal)) {
    return;
  }
  const query = found.inner;
  if (query.includes('/*')) {
    return;
  }
  const start = literal.start + 1;
  const end = literal.end - 1;
  const before = source.slice(0, literal.start);
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const next = eol + indent(before.slice(before.lastIndexOf('\n') + 1)) + '|';
  let text = '';
  let offset = 0;
  let depth = 0;
  let previous = '';
  let level = 1;
  for (const match of query.matchAll(token)) {
    const word = match[0];
    const key = word.toUpperCase();
    if (word === '"' || (word === ')' && --depth < 0)) {
      return;
    }
    const gap = query.slice(offset, match.index);
    const comment = word.startsWith('//');
    let separator = gap.replace(/\n/g, next);
    if (offset > 0 && !depth && !comment && (gap || previous === ',')) {
      if (section.test(key)) {
        level = 1;
        separator = next;
      } else if (key.endsWith('СОЕДИНЕНИЕ') || key === 'ПО') {
        level = key === 'ПО' ? 2 : 1;
        separator = next + unit.repeat(level);
      } else if (section.test(previous) || previous === ',' || gap.includes('\n')) {
        separator = next + unit.repeat(level);
      }
    }
    text += separator + word.replace(/"/g, '""').replace(/\n/g, next);
    offset = match.index + word.length;
    if (word === '(') {
      depth++;
    }
    if (!comment) {
      previous = key;
    }
  }
  if (depth || section.test(previous) || previous === ',') {
    return;
  }
  return { start, end, text };
}
