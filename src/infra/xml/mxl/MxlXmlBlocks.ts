/**
 * Общие операции правки XML-блоков MXL по диапазонам: замена внутреннего
 * содержимого тега и применение набора патчей без пересборки документа.
 */
import { escapeXmlText } from '../XmlUtils';
import type { MxlParsedSource, XmlBlock } from './MxlXmlParser';

export interface Patch {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export function applySimpleTag(
  source: MxlParsedSource,
  patches: Patch[],
  appendBlocks: string[],
  tag: string,
  value: string
): void {
  const blocks = source.tagBlocks.get(tag) ?? [];
  const block = blocks.at(0);
  if (block !== undefined) {
    patches.push({ start: block.start, end: block.end, text: `<${tag}>${escapeXmlText(value)}</${tag}>` });
  } else {
    appendBlocks.push(`<${tag}>${escapeXmlText(value)}</${tag}>`);
  }
}

export function firstTagBlock(source: MxlParsedSource, tag: string): XmlBlock | undefined {
  return source.tagBlocks.get(tag)?.at(0);
}

export function applyPatches(inner: string, patches: readonly Patch[], insertions: readonly Patch[]): string {
  const all = [...patches, ...insertions].sort((left, right) => left.start - right.start);
  let result = '';
  let cursor = 0;
  for (const patch of all) {
    result += inner.slice(cursor, patch.start) + patch.text;
    cursor = Math.max(cursor, patch.end);
  }
  return result + inner.slice(cursor);
}

export function blockRawWithInner(block: XmlBlock, inner: string): string {
  if (block.selfClosing) {
    const open = block.raw.slice(0, -2).trimEnd();
    return `${open}>${inner}</${block.tag}>`;
  }
  const openEnd = block.raw.indexOf('>');
  const innerStart = openEnd + 1;
  const closeLength = block.tag.length + 3;
  return block.raw.slice(0, innerStart) + inner + block.raw.slice(block.raw.length - closeLength);
}

export function replaceInnerRange(block: XmlBlock, start: number, end: number, text: string): string {
  return blockRawWithInner(block, applyPatches(block.inner, [{ start, end, text }], []));
}

export function detectChildIndent(inner: string, children: readonly XmlBlock[], fallback: string): string {
  if (children.length === 0) {
    const lastNewline = inner.lastIndexOf('\n');
    if (lastNewline < 0) {
      return fallback;
    }
    return `${inner.slice(lastNewline + 1)}\t`;
  }
  const first = children[0];
  const lineStart = inner.lastIndexOf('\n', first.start - 1) + 1;
  return inner.slice(lineStart, first.start);
}
