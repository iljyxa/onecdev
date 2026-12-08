import type { ActiveTemplateEntry, Checked, RenderSegment } from './TemplateModel';

export type TemplateMacro = 'text' | 'date' | 'time' | 'datetime' | 'author' | 'issue_key' | 'issue_summary' | 'file_basename';
export type TemplateNode =
  | RenderSegment
  | { kind: 'macro'; name: TemplateMacro; prefix?: string }
  | { kind: 'input'; id: string }
  | { kind: 'lineLimit'; max: number; suffix: string; children: readonly TemplateNode[] };

export interface CompiledTemplate {
  entry: ActiveTemplateEntry;
  requirements: { author: boolean; selection: boolean; fileBaseName: boolean; jira: boolean; inputs: readonly string[] };
  nodes: readonly TemplateNode[];
}

const MACROS: readonly TemplateMacro[] = ['text', 'date', 'time', 'datetime', 'author', 'issue_key', 'issue_summary', 'file_basename'];
interface Block { kind: 'lineLimit'; max: number; suffix: string; children: TemplateNode[] }
interface Frame { block: Block; offset: number; length: number }

export function compileTemplate(template: ActiveTemplateEntry): Checked<CompiledTemplate> {
  const body = typeof template.body === 'string' ? template.body : template.body.join('\n');
  const tokens = [...body.matchAll(/\\[\\{}$]|\$\{(\d+)(?::((?:\\[\\}$]|[^}\\])*))?\}|\$(\d+)|\{\s*(@?[a-z_]\w*)((?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^"'}\r\n])*)\}/g)];
  const numbers = tokens.map(token => readIndex(token.slice(1)));
  let nextIndex = numbers.reduce((max, index) => Math.max(max, index), 0);
  const fields = new Map<string, number>();
  const root: TemplateNode[] = [];
  const frames: Frame[] = [];
  const inputs = new Set<string>();
  const requirements = {
    author: false,
    selection: template.mode === 'surround',
    fileBaseName: false,
    jira: Boolean(template.jiraSource)
  };
  let cursor = 0;
  let nodes = root;

  function fail(code: string, message: string, offset: number, length: number): Checked<never> {
    return { ok: false, diagnostics: [{ code, message, templateId: template.id, offset, length }] };
  }

  for (const token of tokens) {
    const raw = token[0];
    const captures: readonly (string | undefined)[] = token.slice(1);
    const [, initial, , name = raw, tail = ''] = captures;
    const start = token.index;
    const end = start + raw.length;
    const standalone = name === '@line_limit' || name === '@end' ? standaloneLine(body, start, end) : undefined;
    let literalEnd = standalone?.start ?? start;
    if (name === '@end' && standalone && literalEnd > cursor) {
      literalEnd -= body[literalEnd - 2] === '\r' ? 2 : 1;
    }
    appendText(nodes, body.slice(cursor, Math.max(literalEnd, cursor)));
    cursor = end;

    if (raw.startsWith('\\')) {
      appendText(nodes, raw.slice(1));
      continue;
    }
    if (raw.startsWith('$')) {
      const index = readIndex(captures);
      if (!Number.isSafeInteger(index)) {
        return fail('tab-index', 'Некорректный номер позиции Tab', start, raw.length);
      }
      if (frames.length > 0) {
        return fail('tab-in-wrap', 'В блоке line_limit доступны поля с предварительным вводом', start, raw.length);
      }
      nodes.push(initial === undefined
        ? { kind: 'tabStop', index }
        : { kind: 'tabStop', index, initialValue: initial.replace(/\\([\\}$])/g, '$1') });
      continue;
    }
    if (name === '@line_limit') {
      const options = parseOptions(tail);
      const max = Number(options?.get('max') ?? 0);
      if (!options || [...options.keys()].some(key => !['max', 'mode', 'suffix'].includes(key))
          || !Number.isSafeInteger(max) || (options.get('mode') ?? 'wrap').toLowerCase() !== 'wrap') {
        return fail('wrap-options', 'Некорректные параметры line_limit', start, raw.length);
      }
      if (frames.length >= 64) {
        return fail('block-depth', 'Слишком глубокая вложенность директив', start, raw.length);
      }
      const block: Block = { kind: 'lineLimit', max, suffix: options.get('suffix') ?? '', children: [] };
      nodes.push(block);
      frames.push({ block, offset: start, length: raw.length });
      nodes = block.children;
      cursor = standalone?.afterEol ?? end;
      continue;
    }
    if (name === '@end') {
      if (tail.trim() || frames.length === 0) {
        return fail('unexpected-end', 'Закрывающая директива без открытого блока', start, raw.length);
      }
      frames.pop();
      nodes = frames.length ? frames[frames.length - 1].block.children : root;
      cursor = standalone?.beforeEol ?? end;
      continue;
    }
    if (name === 'field' && tail.startsWith(':')) {
      const id = tail.slice(1).trim();
      const field = Object.prototype.hasOwnProperty.call(template.fields ?? {}, id) ? template.fields?.[id] : undefined;
      if (!field) {
        return fail('unknown-field', 'Неизвестное поле: ' + id, start, raw.length);
      }
      if (field.kind === 'input') {
        inputs.add(id);
        nodes.push({ kind: 'input', id });
        continue;
      }
      if (frames.length > 0) {
        return fail('tab-in-wrap', 'В блоке line_limit доступны поля с предварительным вводом', start, raw.length);
      }
      const index = fields.get(id);
      if (index !== undefined) {
        nodes.push({ kind: 'tabStop', index });
      } else {
        nextIndex += 1;
        if (!Number.isSafeInteger(nextIndex)) {
          return fail('tab-index', 'Слишком большой номер позиции Tab', start, raw.length);
        }
        fields.set(id, nextIndex);
        nodes.push({ kind: 'tabStop', index: nextIndex, initialValue: field.default ?? '' });
      }
      continue;
    }
    const macro = MACROS.find(value => value === name);
    if (!macro) {
      return fail('unknown-macro', 'Неизвестный макрос или директива: ' + name, start, raw.length);
    }
    const options = parseOptions(tail.trim().startsWith('|') ? tail.trim().slice(1) : tail);
    if (!options || [...options.keys()].some(key => macro !== 'text' || key !== 'prefix')) {
      return fail('macro-options', 'Некорректные параметры макроса: ' + name, start, raw.length);
    }
    if (macro === 'author') {
      requirements.author = true;
    }
    if (macro === 'file_basename') {
      requirements.fileBaseName = true;
    }
    if (macro === 'issue_key' || macro === 'issue_summary') {
      if (!template.jiraSource?.trim()) {
        return fail('jira-source-required', 'Укажите jiraSource для подстановки данных Jira', start, raw.length);
      }
      requirements.jira = true;
    }
    nodes.push({ kind: 'macro', name: macro, prefix: options.get('prefix') });
  }
  const orphan = frames.pop();
  if (orphan) {
    return fail('unclosed-block', 'Директива line_limit не закрыта', orphan.offset, orphan.length);
  }
  appendText(nodes, body.slice(cursor));
  return { ok: true, value: { entry: template, nodes: root, requirements: { ...requirements, inputs: [...inputs] } } };
}

function readIndex(captures: readonly (string | undefined)[]): number {
  return Number(captures[0] ?? captures[2] ?? 0);
}

function appendText(nodes: TemplateNode[], value: string): void {
  if (value) {
    nodes.push({ kind: 'text', value });
  }
}

function standaloneLine(body: string, start: number, end: number) {
  const lineStart = start === 0 ? 0 : Math.max(body.lastIndexOf('\n', start - 1), body.lastIndexOf('\r', start - 1)) + 1;
  if (!/^[ \t]*$/.test(body.slice(lineStart, start))) {
    return undefined;
  }
  const tail = /^[ \t]*(\r\n|\r|\n|$)/.exec(body.slice(end));
  if (!tail) {
    return undefined;
  }
  const afterEol = end + tail[0].length;
  return { start: lineStart, beforeEol: afterEol - tail[1].length, afterEol };
}

function parseOptions(text: string): Map<string, string> | undefined {
  const result = new Map<string, string>();
  let rest = text.trim();
  while (rest) {
    const match = /^([a-z_]\w*)\s*=\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s"'|]+))(?=\s|$)/.exec(rest);
    if (!match || result.has(match[1])) {
      return undefined;
    }
    const escapes: Record<string, string> = { n: '\n', r: '\r', t: '\t', '\\': '\\', '"': '"', "'": "'" };
    const captures: readonly (string | undefined)[] = match.slice(2);
    const value = (captures[0] ?? captures[1] ?? match[4]).replace(/\\([nrt\\'"])/g, (_, char: string) => escapes[char]);
    result.set(match[1], value);
    rest = rest.slice(match[0].length).trimStart();
  }
  return result;
}
