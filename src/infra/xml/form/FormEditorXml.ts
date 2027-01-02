/**
 * Низкоуровневые операции над XML управляемой формы для визуального редактора:
 * поиск диапазонов без разрушения исходного форматирования. Регулярные
 * выражения допустимы — модуль живёт в `infra/xml/`.
 */
import {
  escapeRegExp,
  findDirectElementEntries,
  findNestingAwareElementRange,
} from '../XmlUtils';
import { attr } from './FormShared';
import { isFormElementTag } from './FormElementTags';

export interface XmlRange {
  readonly start: number;
  readonly openEnd: number;
  readonly closeStart: number;
  readonly end: number;
  readonly selfClosing: boolean;
}

export interface DirectChildRange extends XmlRange {
  readonly tag: string;
  readonly openTag: string;
  readonly attrs: string;
}

export function rootFormRange(xml: string): DirectChildRange {
  const range = findNestingAwareElementRange(xml, 'Form');
  if (!range) {
    throw new Error('В XML формы не найден корневой элемент Form.');
  }
  const openTag = xml.slice(range.start, range.openEnd);
  return {
    start: range.start,
    openEnd: range.openEnd,
    closeStart: range.closeStart,
    end: range.end,
    selfClosing: range.openEnd === range.end,
    tag: 'Form',
    openTag,
    attrs: openTag.replace(/^<Form\b/, '').replace(/\/?>\s*$/, ''),
  };
}

function toChildRange(xml: string, start: number, end: number, tag: string): DirectChildRange {
  // `start` приходит из разбора тега регулярным выражением, поэтому `>` впереди есть.
  const openEnd = xml.indexOf('>', start) + 1;
  const openTag = xml.slice(start, openEnd);
  const selfClosing = /\/>\s*$/.test(openTag);
  const closeStart = selfClosing ? openEnd : end - `</${tag}>`.length;
  const attrs = openTag.replace(new RegExp(`^<${escapeRegExp(tag)}\\b`), '').replace(/\/?>\s*$/, '');
  return { tag, start, openEnd, closeStart, end, selfClosing, openTag, attrs };
}

/** Прямые дочерние элементы контейнера формы в документном порядке. */
export function directChildren(xml: string, parent: { openEnd: number; closeStart: number }): DirectChildRange[] {
  if (parent.openEnd >= parent.closeStart) {
    return [];
  }
  const inner = xml.slice(parent.openEnd, parent.closeStart);
  return findDirectElementEntries(inner).map((entry) =>
    toChildRange(xml, parent.openEnd + entry.start, parent.openEnd + entry.end, entry.tag));
}

export function findDirectChild(
  xml: string,
  parent: { openEnd: number; closeStart: number },
  tag: string,
  name?: string,
): DirectChildRange | null {
  return directChildren(xml, parent).find((child) =>
    child.tag === tag && (name === undefined || attr(child.attrs, 'name') === name)) ?? null;
}

export function findRootChildItems(xml: string): DirectChildRange | null {
  return findDirectChild(xml, rootFormRange(xml), 'ChildItems');
}

export function findRootChild(xml: string, tag: string): DirectChildRange | null {
  return findDirectChild(xml, rootFormRange(xml), tag);
}

/** Все элементы формы (не служебные companion-теги), глубина — в документном порядке. */
export function walkElements(
  xml: string,
  container: { openEnd: number; closeStart: number },
  visit: (range: DirectChildRange) => boolean | undefined,
): void {
  for (const child of directChildren(xml, container)) {
    if (!isFormElementTag(child.tag)) {
      continue;
    }
    if (visit(child) === false) {
      return;
    }
    const childItems = findDirectChild(xml, child, 'ChildItems');
    if (childItems) {
      walkElements(xml, childItems, visit);
    }
  }
}

/** Диапазон элемента по имени (имя уникально в форме) в любом контейнере. */
export function findElementRange(xml: string, name: string): DirectChildRange | null {
  const rootCi = findRootChildItems(xml);
  if (!rootCi) {
    return null;
  }
  let found: DirectChildRange | null = null;
  walkElements(xml, rootCi, (range) => {
    if (attr(range.attrs, 'name') === name) {
      found = range;
      return false;
    }
    return undefined;
  });
  return found;
}

export interface ChildItemsLocation {
  readonly container: DirectChildRange;
  readonly created: boolean;
}

function leadingWhitespaceWidth(line: string): number {
  let width = 0;
  while (width < line.length && (line[width] === ' ' || line[width] === '\t')) {
    width += 1;
  }
  return width;
}

function lineIndentAt(xml: string, pos: number): string {
  const lineStart = xml.lastIndexOf('\n', pos - 1) + 1;
  const prefix = xml.slice(lineStart, pos);
  return prefix.slice(0, leadingWhitespaceWidth(prefix));
}

function stripCommonIndent(block: string): string {
  const lines = block.split(/\r?\n/);
  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  const minIndent = nonEmpty.reduce((min, line) => Math.min(min, leadingWhitespaceWidth(line)), Number.POSITIVE_INFINITY);
  if (minIndent === 0) {
    return lines.join('\n');
  }
  return lines.map((line) => line.slice(Math.min(minIndent, line.length))).join('\n');
}

function indentBlock(block: string, indent: string): string {
  return stripCommonIndent(block)
    .split('\n')
    .map((line) => (line.trim().length === 0 ? '' : `${indent}${line}`))
    .join('\n');
}

/** Вставка XML-блока элемента в контейнер `ChildItems` родителя (или корня). */
export function insertElementXml(
  xml: string,
  parentName: string | null | undefined,
  content: string,
  options: { readonly after?: string; readonly index?: number } = {},
): string {
  const parent = parentName ? findElementRange(xml, parentName) : rootFormRange(xml);
  if (!parent) {
    throw new Error(`Родительский элемент не найден: ${String(parentName)}`);
  }
  const parentIndent = lineIndentAt(xml, parent.start);
  const childIndent = `${parentIndent}\t`;
  const elementIndent = `${childIndent}\t`;
  const indented = indentBlock(content, elementIndent);
  const childItems = findDirectChild(xml, parent, 'ChildItems');
  if (!childItems) {
    if (parent.selfClosing) {
      throw new Error('Элемент не может принимать дочерние элементы.');
    }
    const before = xml.slice(0, parent.closeStart).replace(/\s*$/, '');
    const block = `\n${childIndent}<ChildItems>\n${indented}\n${childIndent}</ChildItems>\n${parentIndent}`;
    return `${before}${block}${xml.slice(parent.closeStart)}`;
  }
  if (childItems.selfClosing) {
    const childItemsIndent = lineIndentAt(xml, childItems.start);
    const expanded = `<ChildItems>\n${indented}\n${childItemsIndent}</ChildItems>`;
    return `${xml.slice(0, childItems.start)}${expanded}${xml.slice(childItems.end)}`;
  }
  const children = directChildren(xml, childItems);
  if (options.after !== undefined) {
    const anchor = children.find((child) => attr(child.attrs, 'name') === options.after);
    if (!anchor) {
      throw new Error(`Элемент after="${options.after}" не найден в контейнере.`);
    }
    return `${xml.slice(0, anchor.end)}\n${indented}${xml.slice(anchor.end)}`;
  }
  if (options.index !== undefined) {
    if (options.index < 0 || options.index > children.length) {
      throw new Error(`Недопустимый индекс вставки: ${String(options.index)}`);
    }
    if (options.index < children.length) {
      const before = children[options.index];
      const lineStart = xml.lastIndexOf('\n', before.start - 1) + 1;
      const prefix = xml.slice(lineStart, before.start);
      if (/^[ \t]*$/.test(prefix)) {
        return `${xml.slice(0, lineStart)}${indented}\n${xml.slice(lineStart)}`;
      }
      return `${xml.slice(0, before.start)}${indented}\n${xml.slice(before.start)}`;
    }
  }
  const inner = xml.slice(childItems.openEnd, childItems.closeStart);
  const trimmedEnd = inner.replace(/\s*$/, '');
  const closingIndent = lineIndentAt(xml, childItems.closeStart);
  const block = `${trimmedEnd}\n${indented}\n${closingIndent}`;
  return `${xml.slice(0, childItems.openEnd)}${block}${xml.slice(childItems.closeStart)}`;
}

/** Удаляет элемент вместе с отступом строки. */
export function removeElementXml(xml: string, name: string): string {
  const range = findElementRange(xml, name);
  if (!range) {
    throw new Error(`Элемент не найден: ${name}`);
  }
  let start = range.start;
  const lineStart = xml.lastIndexOf('\n', start - 1) + 1;
  if (/^[ \t]*$/.test(xml.slice(lineStart, start))) {
    start = lineStart;
  }
  let end = range.end;
  if (xml.slice(end, end + 2) === '\r\n') {
    end += 2;
  } else if (xml.slice(end, end + 1) === '\n') {
    end += 1;
  }
  return `${xml.slice(0, start)}${xml.slice(end)}`;
}

export function renameElementXml(xml: string, name: string, newName: string): string {
  const range = findElementRange(xml, name);
  if (!range) {
    throw new Error(`Элемент не найден: ${name}`);
  }
  const newOpenTag = range.openTag.replace(new RegExp(`(\\bname=")${escapeRegExp(name)}(")`), `$1${newName}$2`);
  const renamed = `${xml.slice(0, range.start)}${newOpenTag}${xml.slice(range.openEnd)}`;
  // Companion-элементы внутри переносят имя основного элемента в своём `name`.
  const delta = newOpenTag.length - range.openTag.length;
  const innerStart = range.openEnd + delta;
  const innerEnd = range.closeStart + delta;
  const inner = renamed.slice(innerStart, innerEnd);
  const companionTags = ['ExtendedTooltip', 'ContextMenu', 'AutoCommandBar', 'SearchStringAddition', 'ViewStatusAddition', 'SearchControlAddition'];
  let nextInner = inner;
  for (const tag of companionTags) {
    const re = new RegExp(`(<${tag}\\b[^>]*\\bname=")${escapeRegExp(name)}(?=[^"]*")`, 'g');
    nextInner = nextInner.replace(re, `$1${newName}`);
  }
  return `${renamed.slice(0, innerStart)}${nextInner}${renamed.slice(innerEnd)}`;
}

export function moveElementXml(
  xml: string,
  name: string,
  parent: string | null | undefined,
  index?: number,
): string {
  const range = findElementRange(xml, name);
  if (!range) {
    throw new Error(`Элемент не найден: ${name}`);
  }
  if (parent && (parent === name || isDescendantXml(xml, range, parent))) {
    throw new Error(`Нельзя переместить элемент "${name}" внутрь самого себя.`);
  }
  const lineStart = xml.lastIndexOf('\n', range.start - 1) + 1;
  let removeStart = range.start;
  let removeEnd = range.end;
  if (/^[ \t]*$/.test(xml.slice(lineStart, range.start))) {
    removeStart = lineStart;
    if (xml.slice(removeEnd, removeEnd + 2) === '\r\n') {
      removeEnd += 2;
    } else if (xml.slice(removeEnd, removeEnd + 1) === '\n') {
      removeEnd += 1;
    }
  }
  const currentIndent = lineIndentAt(xml, range.start);
  const block = xml.slice(range.start, range.end)
    .split(/\r?\n/)
    .map((line, idx) => (idx > 0 && line.startsWith(currentIndent) ? line.slice(currentIndent.length) : line))
    .join('\n');
  const without = `${xml.slice(0, removeStart)}${xml.slice(removeEnd)}`;
  const targetParent = parent ? findElementRange(without, parent) : rootFormRange(without);
  if (!targetParent) {
    throw new Error(`Родительский элемент не найден: ${String(parent)}`);
  }
  return insertElementXml(without, parent, block, { index });
}

function isDescendantXml(xml: string, ancestor: DirectChildRange, name: string): boolean {
  const ci = findDirectChild(xml, ancestor, 'ChildItems');
  if (!ci) {
    return false;
  }
  let found = false;
  walkElements(xml, ci, (range) => {
    if (attr(range.attrs, 'name') === name) {
      found = true;
      return false;
    }
    return undefined;
  });
  return found;
}

/** Удаляет прямой дочерний тег по имени (scalar-свойство) из диапазона. */
export function removeDirectChildTag(xml: string, parent: { openEnd: number; closeStart: number }, tag: string): string {
  const child = findDirectChild(xml, parent, tag);
  if (!child) {
    return xml;
  }
  let start = child.start;
  const lineStart = xml.lastIndexOf('\n', start - 1) + 1;
  let end = child.end;
  if (/^[ \t]*$/.test(xml.slice(lineStart, start))) {
    start = lineStart;
    if (xml.slice(end, end + 2) === '\r\n') {
      end += 2;
    } else if (xml.slice(end, end + 1) === '\n') {
      end += 1;
    }
  }
  return `${xml.slice(0, start)}${xml.slice(end)}`;
}

/** Вставляет тег перед закрывающим тегом родителя; build возвращает тег с отступом. */
export function insertDirectChildXml(
  xml: string,
  parent: { start: number; openEnd: number; closeStart: number },
  build: (childIndent: string) => string,
): string {
  const indent = lineIndentAt(xml, parent.start);
  const childIndent = `${indent}\t`;
  const beforeClose = xml.slice(0, parent.closeStart).replace(/\s*$/, '');
  return `${beforeClose}\n${build(childIndent)}\n${indent}${xml.slice(parent.closeStart)}`;
}

/** Заменяет прямой дочерний тег (или добавляет его, если тега нет). */
export function setDirectChildXml(
  xml: string,
  parent: { start: number; openEnd: number; closeStart: number },
  tag: string,
  build: (childIndent: string) => string,
): string {
  const indent = lineIndentAt(xml, parent.start);
  const childIndent = `${indent}\t`;
  const existing = findDirectChild(xml, parent, tag);
  if (existing) {
    const lineStart = xml.lastIndexOf('\n', existing.start - 1) + 1;
    const hasOwnLine = /^[ \t]*$/.test(xml.slice(lineStart, existing.start));
    const replacement = build(childIndent);
    if (hasOwnLine) {
      return `${xml.slice(0, lineStart)}${replacement}${xml.slice(existing.end)}`;
    }
    return `${xml.slice(0, existing.start)}${replacement.trimStart()}${xml.slice(existing.end)}`;
  }
  return insertDirectChildXml(xml, parent, build);
}


