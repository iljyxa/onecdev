import type {
  Checked, RenderContext, RenderedTemplate, RenderSegment, TemplateIssue, TemplateLayoutContext
} from './TemplateModel';
import type { CompiledTemplate, TemplateMacro, TemplateNode } from './TemplateParser';

interface ResolvedRenderContext extends RenderContext {
  author: string;
  fileBaseName: string;
  issue: TemplateIssue;
}

export function renderTemplate(compiled: CompiledTemplate, context: RenderContext): Checked<RenderedTemplate> {
  const { requirements } = compiled;
  const diagnostics = [
    requirements.author && !context.author ? 'Укажите автора в настройках' : undefined,
    requirements.selection && !context.selection ? 'Выделите фрагмент BSL' : undefined,
    requirements.fileBaseName && !context.fileBaseName ? 'Откройте сохранённый BSL-файл' : undefined,
    requirements.jira && !context.issue ? 'Выберите задачу Jira' : undefined,
    ...requirements.inputs
      .filter(id => !Object.prototype.hasOwnProperty.call(context.inputs, id))
      .map(id => 'Введите значение поля: ' + id)
  ].filter((message): message is string => message !== undefined);
  if (diagnostics.length) {
    return {
      ok: false,
      diagnostics: diagnostics.map(message => ({ code: 'missing-context', message, templateId: compiled.entry.id }))
    };
  }
  const selection = relativeSelection(context.selection ?? '', context.layout);
  const resolved: ResolvedRenderContext = {
    ...context,
    author: context.author ?? '',
    fileBaseName: context.fileBaseName ?? '',
    issue: context.issue ?? { key: '', summary: '' }
  };
  const segments = renderNodes(compiled.nodes, resolved, selection);
  return { ok: true, value: { segments, previewText: layoutText(plainText(segments), context.layout) } };
}

function renderNodes(nodes: readonly TemplateNode[], context: ResolvedRenderContext, selection: string): RenderSegment[] {
  let indent = '';
  let atLineStart = true;
  return nodes.map(node => {
    const segment = renderNode(node, context, selection, indent);
    const value = segment.kind === 'text' ? segment.value : segment.initialValue ?? '';
    const newline = value.lastIndexOf('\n');
    if (newline >= 0) {
      indent = '';
      atLineStart = true;
    }
    if (atLineStart) {
      const currentLine = value.slice(newline + 1);
      const leading = leadingIndent(currentLine);
      indent += leading;
      atLineStart = leading.length === currentLine.length;
    }
    return segment;
  });
}

function renderNode(node: TemplateNode, context: ResolvedRenderContext, selection: string, indent: string): RenderSegment {
  switch (node.kind) {
    case 'text': return { ...node, value: normalizeEol(node.value) };
    case 'tabStop': return node;
    case 'input': return { kind: 'text', value: normalizeEol(context.inputs[node.id]) };
    case 'macro': {
      const value = normalizeEol(macroText(node.name, context, selection, node.prefix));
      // Отступ перед макросом относится и к продолжениям подставленного выделения.
      return { kind: 'text', value: node.name === 'text' && indent ? value.replace(/\n(?=[^\n])/g, '\n' + indent) : value };
    }
    case 'lineLimit': {
      const value = plainText(renderNodes(node.children, context, selection));
      return { kind: 'text', value: wrapLines(value, node.max, node.suffix) };
    }
  }
}

function macroText(name: TemplateMacro, context: ResolvedRenderContext, selection: string, prefix?: string): string {
  switch (name) {
    case 'text':
      return prefix ? selection.split('\n').map(line => line.trim() ? prefix + line : line).join('\n') : selection;
    case 'author': return context.author;
    case 'file_basename': return context.fileBaseName;
    case 'issue_key': return context.issue.key;
    case 'issue_summary': return context.issue.summary
      .replace(/[«»“”„‟]/g, '"').replace(/[’‘‚‛]/g, "'").replace(/[\s\u200B]+/gu, ' ').trim();
    case 'date': return formatDate(context.now);
    case 'time': return formatTime(context.now);
    case 'datetime': return formatDate(context.now) + ' ' + formatTime(context.now);
  }
}

function pad(number: number): string {
  return String(number).padStart(2, '0');
}

function formatDate(now: Date): string {
  return [pad(now.getDate()), pad(now.getMonth() + 1), String(now.getFullYear()).padStart(4, '0')].join('.');
}

function formatTime(now: Date): string {
  return [pad(now.getHours()), pad(now.getMinutes())].join(':');
}

function normalizeEol(value: string): string {
  return value.replace(/\r\n?/g, '\n');
}

function leadingIndent(value: string): string {
  return value.slice(0, value.search(/[^ \t]|$/));
}

function indentWidth(indent: string, tabSize: number): number {
  let total = 0;
  for (const char of indent) {
    total += char === '\t' ? tabSize - total % tabSize : 1;
  }
  return total;
}

function relativeSelection(selection: string, layout: TemplateLayoutContext): string {
  const lines = normalizeEol(selection).split('\n');
  const nonEmpty = lines.filter(line => line.trim());
  if (!nonEmpty.length) {
    return lines.join('\n');
  }
  const tabSize = Math.max(1, layout.tabSize);
  // Снимаем только отступ, который редактор вернёт при вставке.
  const margin = indentWidth(layout.baseIndent, tabSize);
  return lines.map((line, index) => {
    const indent = leadingIndent(line);
    if (index === 0 || !margin || !indent) {
      return line;
    }
    const remainder = Math.max(0, indentWidth(indent, tabSize) - margin);
    return formatIndent(remainder, layout) + line.slice(indent.length);
  }).join('\n');
}

function formatIndent(width: number, layout: TemplateLayoutContext): string {
  const tabSize = Math.max(1, layout.tabSize);
  return layout.insertSpaces
    ? ' '.repeat(width)
    : '\t'.repeat(Math.floor(width / tabSize)) + ' '.repeat(width % tabSize);
}

function layoutText(text: string, layout: TemplateLayoutContext): string {
  const tabSize = Math.max(1, layout.tabSize);
  return normalizeEol(text).split('\n').map((line, index) => {
    const indent = leadingIndent(line);
    const baseIndent = index && line ? layout.baseIndent : '';
    return baseIndent + formatIndent(indentWidth(indent, tabSize), layout) + line.slice(indent.length);
  }).join(layout.eol);
}

function plainText(segments: readonly RenderSegment[]): string {
  const values = new Map<number, string>();
  for (const segment of segments) {
    if (segment.kind === 'tabStop' && segment.initialValue !== undefined && !values.has(segment.index)) {
      values.set(segment.index, segment.initialValue);
    }
  }
  return segments.map(segment => segment.kind === 'text' ? segment.value : values.get(segment.index) ?? '').join('');
}

function wrapLines(value: string, width: number, suffix: string): string {
  if (width <= 0) {
    return value;
  }
  return value.split('\n').map(line => wrapLine(line, width, suffix)).join('\n');
}

function charLength(text: string): number {
  return Array.from(text).length;
}

function wrapLine(line: string, width: number, suffix: string): string {
  const indentation = leadingIndent(line);
  if (charLength(line) <= width || !line.trim()) {
    return line;
  }
  const words = line.slice(indentation.length).trimEnd().split(/(\s+)/u);
  const lines: string[] = [];
  let row = '';
  let prefix = indentation;
  let gap = '';
  for (const word of words) {
    if (/^\s+$/u.test(word)) {
      gap = word;
      continue;
    }
    if (row && charLength(prefix + row + gap + word) > width) {
      lines.push(prefix + row);
      prefix = indentation + suffix;
      row = '';
    }
    row += row ? gap + word : word;
  }
  lines.push(prefix + row);
  return lines.join('\n');
}
