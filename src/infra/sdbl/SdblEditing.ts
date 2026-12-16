// Литералы BSL могут содержать удвоенные кавычки и продолжения с |.
// Комментарий вне литерала поглощает все кавычки до конца строки.
function queryStart(source: string, cursor: number): number | undefined {
  const pattern = /\/\/[^\r\n]*|"(?:""|[^"\r\n]|\r?\n[ \t]*\|)*/g;
  const prefix = source.slice(0, cursor);
  for (let match; (match = pattern.exec(prefix));) {
    if (match[0].startsWith('//')) {
      continue;
    }
    if (pattern.lastIndex === prefix.length && /^"[ \t]*(?:\r?\n[ \t]*\|[ \t]*)*ВЫБРАТЬ(?![\p{L}\d_])/iu.test(source.slice(match.index))) {
      return match.index + 1;
    }
    // Закрывающая кавычка или разрыв некорректной строки.
    pattern.lastIndex++;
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
  const start = queryStart(prefix, prefix.length);
  if (start === undefined) {
    return undefined;
  }
  const line = prefix.slice(prefix.lastIndexOf('\n') + 1);
  const body = prefix.slice(Math.max(start, prefix.lastIndexOf('\n') + 1)).replace(/^[ \t]*\|/, '');
  return indent(line) + '|' + (section.test(body.trim()) ? unit : indent(body));
}

function decode(raw: string): string {
  return raw.replace(/\r?\n[ \t]*\|/g, '\n').replace(/""/g, '"');
}

export function parameters(source: string, cursor: number): string[] {
  const start = queryStart(source, cursor);
  if (start === undefined) {
    return [];
  }
  const query = decode(source.slice(start, cursor));
  const partial = /&[\p{L}\d_]*$/u.exec(query);
  if (!partial) {
    return [];
  }
  const names = new Map<string, string>();
  for (const match of query.matchAll(token)) {
    if (match[0] === '"') {
      return [];
    }
    if (match.index === partial.index) {
      return [...names.values()];
    }
    if (match[0].startsWith('&')) {
      const name = match[0].slice(1);
      if (!names.has(name.toUpperCase())) {
        names.set(name.toUpperCase(), name);
      }
    }
  }
  return [];
}

// При поиске оператора пропускаем комментарии целиком. Внутри строк
// последовательность // (например, в URL) не открывает комментарий.
function hasUnsafeBoundary(before: string, after: string): boolean {
  let last = '';
  let wrappers = 0;
  for (const [part] of before.matchAll(/\/\/[^\r\n]*|"(?:""|[^"])*"|\S/g)) {
    if (part === '(') {
      wrappers++;
    } else if (!part.startsWith('//')) {
      wrappers = 0;
      last = part;
    }
  }
  if (last === '+') {
    return true;
  }
  for (const [part] of after.matchAll(/\/\/[^\r\n]*|\S/g)) {
    if (part === ')') {
      wrappers--;
    } else if (!part.startsWith('//')) {
      return wrappers !== 0 || part === '+';
    }
  }
  return wrappers !== 0;
}

export function formatQuery(source: string, cursor: number, unit: string) {
  const start = queryStart(source, cursor);
  if (start === undefined) {
    return;
  }
  const literal = /^((?:""|[^"\r\n]|\r?\n[ \t]*\|)*)"(?!")/.exec(source.slice(start));
  if (!literal) {
    return;
  }
  const end = start + literal[1].length;
  const before = source.slice(0, start - 1);
  if (hasUnsafeBoundary(before, source.slice(end + 1))) {
    return;
  }
  const query = decode(literal[1]);
  if (query.includes('/*')) {
    return;
  }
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
