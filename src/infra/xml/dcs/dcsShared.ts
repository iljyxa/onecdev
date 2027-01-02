import * as fs from 'fs';
import * as path from 'path';
import { escapeRegExp, escapeXmlText, findDirectElementEntries, findDirectElementRanges, findNestingAwareElementRange, unescapeXml } from '../XmlUtils';

export interface LocatedBlock {
  readonly start: number;
  readonly end: number;
  readonly block: string;
}

/** Содержимое блока между открывающим и закрывающим тегом; у самозакрытого — пусто. */
export function innerOf(block: string): string {
  return block.endsWith('/>') ? '' : block.slice(block.indexOf('>') + 1, block.lastIndexOf('<'));
}

export function isSelfClosingBlock(block: string): boolean {
  return block.endsWith('/>');
}

/** Разворачивает самозакрытый `<tag …/>` в `<tag …>\n<closeIndent></tag>` (блок уже самозакрытый). */
export function expandSelfClosingBlock(block: string, closeIndent: string): string {
  const openTag = block.slice(0, -2).trimEnd();
  const tagName = openTag.slice(1).split(/[\s/>]/, 1)[0];
  return `${openTag}>\n${closeIndent}</${tagName}>`;
}

export function xsiTypeOf(block: string): string {
  const openTag = block.slice(0, block.indexOf('>') + 1);
  return /xsi:type="([^"]+)"/.exec(openTag)?.[1] ?? '';
}

/** Меняет `xsi:type` в открывающем теге развёрнутого блока, не трогая остальные атрибуты. */
export function setXsiType(block: string, type: string): string {
  const openEnd = block.indexOf('>');
  const openTag = block.slice(0, openEnd);
  const updated = /xsi:type="[^"]*"/.test(openTag)
    ? openTag.replace(/xsi:type="[^"]*"/, `xsi:type="${type}"`)
    : `${openTag} xsi:type="${type}"`;
  return `${updated}${block.slice(openEnd)}`;
}

export function spliceText(text: string, start: number, end: number, replacement: string): string {
  return `${text.slice(0, start)}${replacement}${text.slice(end)}`;
}

/** Удаляет диапазон вместе с предшествующим переводом строки и отступом — без пустых строк. */
export function removeWithLeadingBreak(text: string, start: number, end: number): string {
  const head = text.slice(0, start).replace(/(?:\r?\n)?[ \t]*$/, '');
  return `${head}${text.slice(end)}`;
}

/** Прямые (верхнего уровня) дети `DataCompositionSchema` с координатами в исходном XML. */
export function findRootChildren(xml: string, tag: string): LocatedBlock[] {
  const root = findNestingAwareElementRange(xml, 'DataCompositionSchema');
  if (!root) {
    return [];
  }
  const inner = xml.slice(root.openEnd, root.closeStart);
  return findDirectElementRanges(inner, tag).map((range) => ({
    start: root.openEnd + range.start,
    end: root.openEnd + range.end,
    block: inner.slice(range.start, range.end),
  }));
}

export function rootChildBlocks(xml: string, tag: string): string[] {
  return findRootChildren(xml, tag).map((item) => item.block);
}

/** Первый прямой ребёнок `tag` блока вместе с координатами внутри блока. */
export function findDirectChild(block: string, tag: string): LocatedBlock | null {
  const openEnd = block.indexOf('>') + 1;
  if (openEnd === 0 || block.endsWith('/>')) {
    return null;
  }
  const inner = innerOf(block);
  const entry = findDirectElementEntries(inner).find((item) => item.tag === tag);
  if (!entry) {
    return null;
  }
  return {
    start: openEnd + entry.start,
    end: openEnd + entry.end,
    block: inner.slice(entry.start, entry.end),
  };
}

export function findDirectChildren(block: string, tag: string): LocatedBlock[] {
  const openEnd = block.indexOf('>') + 1;
  if (openEnd === 0 || block.endsWith('/>')) {
    return [];
  }
  const inner = innerOf(block);
  return findDirectElementRanges(inner, tag).map((range) => ({
    start: openEnd + range.start,
    end: openEnd + range.end,
    block: inner.slice(range.start, range.end),
  }));
}

export function directChildBlocks(block: string, tag: string): string[] {
  return findDirectChildren(block, tag).map((item) => item.block);
}

export function directChildBlock(block: string, tag: string): string | null {
  return findDirectChild(block, tag)?.block ?? null;
}

export function directChildText(block: string, tag: string): string {
  const child = findDirectChild(block, tag);
  return child ? readText(child.block, tag) : '';
}

export function directChildMlText(block: string, tag: string): string {
  const child = findDirectChild(block, tag);
  return child ? readMlText(child.block, tag) : '';
}

function readElementInner(block: string): string {
  const inner = innerOf(block);
  const content = /<v8:content>([\s\S]*?)<\/v8:content>/.exec(inner)?.[1];
  return unescapeXml((content ?? inner).trim());
}

/** Значение простого или LocalStringType-элемента без учёта обёртки. */
export function readElementValue(block: string | null | undefined): string {
  return block ? readElementInner(block) : '';
}

/** Текст элемента с сохранением его открывающего / закрывающего тегов и атрибутов. */
export function setElementText(block: string, value: string): string {
  if (block.includes('<v8:content>')) {
    return block.replace(/<v8:content>[\s\S]*?<\/v8:content>/, `<v8:content>${escapeXmlText(value)}</v8:content>`);
  }
  if (isSelfClosingBlock(block)) {
    const openTag = `${block.slice(0, -2).trimEnd()}>`;
    const tagName = block.slice(1).split(/[\s/>]/, 1)[0];
    return `${openTag}${escapeXmlText(value)}</${tagName}>`;
  }
  const openEnd = block.indexOf('>') + 1;
  const closeStart = block.lastIndexOf('<');
  return `${block.slice(0, openEnd)}${escapeXmlText(value)}${block.slice(closeStart)}`;
}

export function readRole(block: string): string {
  const role = findDirectChild(block, 'role');
  return role ? /<dcscom:([A-Za-z0-9_]+)>true<\/dcscom:\1>/.exec(innerOf(role.block))?.[1] ?? '' : '';
}

const RESTRICTION_TAG_TO_DSL: Readonly<Record<string, string>> = {
  field: 'noField',
  condition: 'noCondition',
  group: 'noGroup',
  order: 'noOrder',
};

export function readRestrictions(block: string): string[] {
  const restriction = findDirectChild(block, 'useRestriction');
  if (!restriction) {
    return [];
  }
  return [...innerOf(restriction.block).matchAll(/<(field|condition|group|order)>true<\/\1>/g)].map((match) => RESTRICTION_TAG_TO_DSL[match[1]]);
}

export function childIndentOf(block: string): string {
  const match = /\r?\n([ \t]+)</.exec(block);
  return match?.[1] ?? '\t\t\t';
}

export function appendBeforeClose(block: string, tagXml: string, childIndent: string): string {
  const closeStart = block.lastIndexOf('<');
  const before = block.slice(0, closeStart);
  let closingIndent = '';
  for (let index = before.length - 1; index >= 0 && (before[index] === ' ' || before[index] === '\t'); index -= 1) {
    closingIndent = `${before[index]}${closingIndent}`;
  }
  const head = before.slice(0, before.length - closingIndent.length);
  return `${head}${childIndent}${tagXml}\n${closingIndent}${block.slice(closeStart)}`;
}

/**
 * Вставляет прямой ребёнок по каноническому порядку `order`: перед первым ребёнком,
 * который идёт позже; неизвестные теги считаются последними, чтобы известные не
 * дописывались после них. Нет якоря — перед закрывающим тегом.
 */
export function insertDirectChildByOrder(
  block: string,
  tag: string,
  tagXml: string,
  childIndent: string,
  order: readonly string[]
): string {
  const closeIndent = childIndent.replace(/\t$/, '');
  const normalized = block.replace(
    /^(<[A-Za-z_][\w:.-]*)([^>]*)\/>$/,
    (_match: string, open: string, attrs: string) => `${open}${attrs}>\n${closeIndent}</${open.slice(1)}>`
  );
  const openEnd = normalized.indexOf('>') + 1;
  const entries = findDirectElementEntries(innerOf(normalized));
  const rank = order.indexOf(tag);
  if (rank >= 0) {
    const higher = entries.find((entry) => order.indexOf(entry.tag) > rank);
    const unknown = entries.find((entry) => !order.includes(entry.tag));
    const anchor = higher ?? unknown;
    if (anchor) {
      const at = openEnd + anchor.start;
      return `${normalized.slice(0, at)}${tagXml}\n${childIndent}${normalized.slice(at)}`;
    }
  }
  return appendBeforeClose(normalized, tagXml, childIndent);
}

export function upsertDirectChildByOrder(
  block: string,
  tag: string,
  tagXml: string,
  childIndent: string,
  order: readonly string[]
): string {
  const existing = findDirectChild(block, tag);
  if (existing) {
    return spliceText(block, existing.start, existing.end, tagXml);
  }
  return insertDirectChildByOrder(block, tag, tagXml, childIndent, order);
}

export function removeDirectChild(block: string, tag: string): string {
  const child = findDirectChild(block, tag);
  return child ? removeWithLeadingBreak(block, child.start, child.end) : block;
}

/**
 * Обновляет значение прямого ребёнка `tag` (с сохранением его xsi:type и обёртки
 * LocalStringType). Нет элемента — создаёт `createXml(value)` в каноническом порядке.
 */
export function updateDirectChildValue(
  block: string,
  tag: string,
  value: string,
  childIndent: string,
  order: readonly string[],
  createXml: (value: string) => string
): string {
  const existing = findDirectChild(block, tag);
  if (!existing) {
    return insertDirectChildByOrder(block, tag, createXml(value), childIndent, order);
  }
  const current = existing.block;
  if (readElementInner(current) === value && !current.includes('xsi:nil="true"')) {
    return block;
  }
  let replacement: string;
  if (current.includes('<v8:content>')) {
    replacement = setElementText(current, value).replace(/\s+xsi:nil="true"/, '');
  } else if (isSelfClosingBlock(current)) {
    const openWithoutNil = current.slice(0, -2).replace(/\s+xsi:nil="true"/, '').trimEnd();
    replacement = /xsi:type="[^"]+"/.test(openWithoutNil)
      ? `${openWithoutNil}>${escapeXmlText(value)}</${tag}>`
      : createXml(value);
  } else {
    const openEnd = current.indexOf('>') + 1;
    const openTag = current.slice(0, openEnd).replace(/\s+xsi:nil="true"/, '');
    const closeStart = current.lastIndexOf('<');
    replacement = `${openTag}${escapeXmlText(value)}${current.slice(closeStart)}`;
  }
  return spliceText(block, existing.start, existing.end, replacement);
}

export function resolveTemplateContentPath(inputPath: string): string {
  let target = path.resolve(inputPath);
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    target = path.join(target, 'Ext', 'Template.xml');
  }
  if (!fs.existsSync(target) && path.basename(target) === 'Template.xml') {
    const ext = path.join(path.dirname(target), 'Ext', 'Template.xml');
    if (fs.existsSync(ext)) {
      target = ext;
    }
  }
  if (!fs.existsSync(target) && target.endsWith('.xml')) {
    const stem = path.basename(target, '.xml');
    const nested = path.join(path.dirname(target), stem, 'Ext', 'Template.xml');
    if (fs.existsSync(nested)) {
      target = nested;
    }
  }
  if (!fs.existsSync(target)) {
    throw new Error(`Template.xml СКД не найден: ${target}`);
  }
  return target;
}

export function resolveType(type: string): string {
  const aliases: Record<string, string> = { строка: 'string', число: 'decimal', булево: 'boolean', дата: 'date', bool: 'boolean', int: 'decimal', number: 'decimal' };
  return aliases[type.toLowerCase()] ?? type;
}

export function emitValueType(type: string, indent: string): string {
  const normalized = resolveType(type);
  if (/^string(?:\((\d+)\))?$/.test(normalized)) {
    const length = /^string\((\d+)\)$/.exec(normalized)?.[1] ?? '0';
    return [`${indent}<v8:Type>xs:string</v8:Type>`, `${indent}<v8:StringQualifiers><v8:Length>${length}</v8:Length><v8:AllowedLength>Variable</v8:AllowedLength></v8:StringQualifiers>`].join('\n');
  }
  const decimal = /^decimal\((\d+),(\d+)\)$/.exec(normalized);
  if (decimal) {
    return [`${indent}<v8:Type>xs:decimal</v8:Type>`, `${indent}<v8:NumberQualifiers><v8:Digits>${decimal[1]}</v8:Digits><v8:FractionDigits>${decimal[2]}</v8:FractionDigits><v8:AllowedSign>Any</v8:AllowedSign></v8:NumberQualifiers>`].join('\n');
  }
  if (normalized === 'decimal') {
    return `${indent}<v8:Type>xs:decimal</v8:Type>`;
  }
  if (normalized === 'boolean') {
    return `${indent}<v8:Type>xs:boolean</v8:Type>`;
  }
  if (normalized === 'date' || normalized === 'dateTime') {
    return `${indent}<v8:Type>xs:dateTime</v8:Type>`;
  }
  if (normalized === 'StandardPeriod') {
    return `${indent}<v8:Type>v8:StandardPeriod</v8:Type>`;
  }
  return normalized.includes('.')
    ? `${indent}<v8:Type xmlns:d5p1="http://v8.1c.ru/8.1/data/enterprise/current-config">d5p1:${escapeXmlText(normalized)}</v8:Type>`
    : `${indent}<v8:Type>${escapeXmlText(normalized)}</v8:Type>`;
}

export function buildUseRestriction(restrict: readonly string[], indent: string): string {
  const map: Record<string, string> = { noField: 'field', noFilter: 'condition', noCondition: 'condition', noGroup: 'group', noOrder: 'order' };
  return [`${indent}<useRestriction>`, ...restrict.map((item) => map[item] ? `${indent}\t<${map[item]}>true</${map[item]}>` : '').filter(Boolean), `${indent}</useRestriction>`].join('\n');
}

export function buildMlText(tagName: string, value: string, indent: string): string {
  return [`${indent}<${tagName} xsi:type="v8:LocalStringType">`, `${indent}\t<v8:item><v8:lang>ru</v8:lang><v8:content>${escapeXmlText(value)}</v8:content></v8:item>`, `${indent}</${tagName}>`].join('\n');
}

export interface BlockRange {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/**
 * Внешние (не вложенные друг в друга) элементы `tagName` с учётом вложенности одноимённых
 * тегов. Нежадный поиск `<field…>…</field>` обрывался на внутреннем `<field>Имя</field>` поля
 * набора данных, и замена/удаление оставляли висящий `</field>` — битый Template.xml (#130).
 */
export function matchBlockRanges(xml: string, tagName: string): BlockRange[] {
  const tagRe = new RegExp(`<(/?)${escapeRegExp(tagName)}(?=[\\s/>])[^>]*?(/?)>`, 'g');
  const result: BlockRange[] = [];
  let depth = 0;
  let start = 0;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(xml)) !== null) {
    const end = match.index + match[0].length;
    if (match[1] === '/') {
      // Закрывающий без открывающего (обрывок фрагмента) пропускается.
      if (depth > 0 && --depth === 0) {
        result.push({ start, end, text: xml.slice(start, end) });
      }
    } else if (match[2] === '/') {
      if (depth === 0) {
        result.push({ start: match.index, end, text: match[0] });
      }
    } else if (depth++ === 0) {
      start = match.index;
    }
  }
  return result;
}

export function matchBlocks(xml: string, tagName: string): string[] {
  return matchBlockRanges(xml, tagName).map((range) => range.text);
}

function spliceRange(xml: string, range: BlockRange, replacement: string): string {
  return `${xml.slice(0, range.start)}${replacement}${xml.slice(range.end)}`;
}

export function extractBlock(xml: string, tagName: string): string | null {
  return new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`).exec(xml)?.[1] ?? null;
}

export function readText(xml: string, tagName: string): string {
  return unescapeXml(extractBlock(xml, tagName)?.trim() ?? '');
}

export function readMlText(xml: string, tagName: string): string {
  const block = extractBlock(xml, tagName) ?? '';
  return unescapeXml(/<v8:content>([\s\S]*?)<\/v8:content>/.exec(block)?.[1]?.trim() ?? '');
}

export function readValueType(xml: string): string {
  const raw = /<v8:Type(?:\s[^>]*)?>([\s\S]*?)<\/v8:Type>/.exec(xml)?.[1]?.trim() ?? '';
  return raw.replace(/^[A-Za-z0-9]+:/, '');
}

export function countTags(xml: string, tagName: string): number {
  return (xml.match(new RegExp(`<${tagName}\\b`, 'g')) ?? []).length;
}

export function replaceFirstMatchingBlock(xml: string, tagName: string, predicate: (block: string) => boolean, editor: (block: string) => string): string {
  // Замена по позиции блока: одинаковый текст может встретиться раньше (вложенный набор).
  const range = matchBlockRanges(xml, tagName).find((item) => predicate(item.text));
  return range ? spliceRange(xml, range, editor(range.text)) : xml;
}

export function insertBeforeClose(xml: string, tagName: string, fragment: string): string {
  return xml.replace(new RegExp(`\\s*</${tagName}>`), () => `\n${fragment}\n</${tagName}>`);
}

/**
 * Порядок прямых детей корня схемы СКД (xs:sequence), снятый с выгрузки платформы 8.3.27 и
 * 8.5.1: элементы, записанные не на своё место, платформа принимает, но при выгрузке
 * переставляет — вставка в конец корня (после settingsVariant) давала лишний diff при первой
 * же выгрузке из конфигуратора.
 */
export const DCS_ROOT_ELEMENT_ORDER = [
  'dataSource',
  'dataSet',
  'dataSetLink',
  'calculatedField',
  'totalField',
  'parameter',
  'template',
  'groupTemplate',
  'settingsVariant',
] as const;

export type DcsRootElement = typeof DCS_ROOT_ELEMENT_ORDER[number];

/**
 * Вставляет элемент корня схемы перед первым прямым ребёнком, который по
 * {@link DCS_ROOT_ELEMENT_ORDER} идёт позже, — то есть после последнего элемента своего или
 * предшествующего вида. Отступ перед вытесняемым элементом переносится на него самого, а
 * `fragment` (собранный builder'ом с ведущим `\t`) встаёт на место этого отступа. Нет
 * последующих элементов — вставка перед закрывающим тегом корня.
 */
export function insertIntoSchemaRoot(xml: string, tagName: DcsRootElement, fragment: string): string {
  const rootRange = findNestingAwareElementRange(xml, 'DataCompositionSchema');
  const inner = rootRange ? xml.slice(rootRange.openEnd, rootRange.closeStart) : '';
  const following = DCS_ROOT_ELEMENT_ORDER.slice(DCS_ROOT_ELEMENT_ORDER.indexOf(tagName) + 1);
  const starts = following.flatMap((tag) => findDirectElementRanges(inner, tag).slice(0, 1).map((range) => range.start));
  if (!rootRange || starts.length === 0) {
    return insertBeforeClose(xml, 'DataCompositionSchema', fragment);
  }
  const at = rootRange.openEnd + Math.min(...starts);
  const before = xml.slice(0, at);
  const indent = before.slice(before.replace(/[ \t]+$/, '').length);
  return `${before}${fragment.trimStart()}\n${indent}${xml.slice(at)}`;
}

export function replaceOrInsert(xml: string, tagName: string, inner: string, parentTag: string): string {
  const re = new RegExp(`<${tagName}>[\\s\\S]*?<\\/${tagName}>`);
  if (re.test(xml)) {
    return xml.replace(re, () => `<${tagName}>${inner}</${tagName}>`);
  }
  return insertBeforeClose(xml, parentTag, `<${tagName}>${inner}</${tagName}>`);
}

export function removeElementByChildText(xml: string, tagName: string, childTag: string, value: string): string {
  const range = matchBlockRanges(xml, tagName).find((item) => readText(item.text, childTag) === value);
  return range ? spliceRange(xml, range, '') : xml;
}

export function editFirstDataSet(xml: string, dataSetName: string | undefined, editor: (block: string) => string): string {
  return replaceFirstMatchingBlock(xml, 'dataSet', (block) => !dataSetName || readText(block, 'name') === dataSetName, editor);
}
