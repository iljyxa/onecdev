import { preserveBomAndEol } from '../xml/LineEndings';

/**
 * Построчное трёхстороннее слияние для конфликтов обновления поставщика:
 * base — старая версия поставщика, local — проект пользователя, vendor — новая
 * версия поставщика. При пересечении правок в одном месте приоритет у local
 * (локальные правки не теряются). BOM и EOL результата повторяют локальный файл.
 */
export interface ThreeWayMergeResult {
  readonly text: string;
  /** Число пересечений, где оставлена локальная версия. */
  readonly localWins: number;
  /** Число перенесённых правок поставщика. */
  readonly mergedChanges: number;
}

interface DiffChunk {
  readonly baseStart: number;
  readonly baseEnd: number;
  readonly lines: readonly string[];
}

const MAX_DIFF_EDIT_DISTANCE = 2000;
const BOM = '\uFEFF';

function splitLines(text: string): string[] {
  return text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
}

export function threeWayMergeText(baseText: string, localText: string, vendorText: string): ThreeWayMergeResult {
  if (localText === vendorText) {
    return { text: localText, localWins: 0, mergedChanges: 0 };
  }
  if (localText === baseText) {
    return { text: preserveBomAndEol(localText, vendorText), localWins: 0, mergedChanges: 1 };
  }
  if (vendorText === baseText) {
    return { text: localText, localWins: 0, mergedChanges: 0 };
  }
  const base = splitLines(baseText);
  const local = splitLines(localText);
  const vendor = splitLines(vendorText);
  const localChunks = diffChunks(base, local);
  const vendorChunks = diffChunks(base, vendor);
  const merged: string[] = [];
  let basePos = 0;
  let localIndex = 0;
  let vendorIndex = 0;
  let localWins = 0;
  let mergedChanges = 0;

  while (localIndex < localChunks.length || vendorIndex < vendorChunks.length) {
    const localChunk = localChunks[localIndex];
    const vendorChunk = vendorChunks[vendorIndex];
    const clusterStart = pickEarlier(localChunk, vendorChunk);
    const clusterStartPos = clusterStart.baseStart;
    merged.push(...base.slice(basePos, clusterStartPos));
    const localCluster: DiffChunk[] = [];
    const vendorCluster: DiffChunk[] = [];
    let clusterEnd = clusterStart.baseEnd;
    let grew = true;
    while (grew) {
      grew = false;
      while (localIndex < localChunks.length && overlaps(clusterStartPos, clusterEnd, localChunks[localIndex])) {
        const chunk = localChunks[localIndex];
        localCluster.push(chunk);
        clusterEnd = Math.max(clusterEnd, chunk.baseEnd);
        localIndex += 1;
        grew = true;
      }
      while (vendorIndex < vendorChunks.length && overlaps(clusterStartPos, clusterEnd, vendorChunks[vendorIndex])) {
        const chunk = vendorChunks[vendorIndex];
        vendorCluster.push(chunk);
        clusterEnd = Math.max(clusterEnd, chunk.baseEnd);
        vendorIndex += 1;
        grew = true;
      }
    }
    if (localCluster.length > 0 && vendorCluster.length > 0) {
      localWins += 1;
      appendChunks(merged, base, clusterStartPos, clusterEnd, localCluster);
    } else if (localCluster.length > 0) {
      appendChunks(merged, base, clusterStartPos, clusterEnd, localCluster);
    } else {
      appendChunks(merged, base, clusterStartPos, clusterEnd, vendorCluster);
      mergedChanges += 1;
    }
    basePos = clusterEnd;
  }
  merged.push(...base.slice(basePos));
  const mergedText = merged.join('\n');
  return {
    text: preserveBomAndEol(localText, mergedText),
    localWins,
    mergedChanges,
  };
}

function pickEarlier(left: DiffChunk | undefined, right: DiffChunk | undefined): DiffChunk {
  if (!left) {
    // eslint-disable-next-line @typescript-eslint/non-nullable-type-assertion-style -- цикл вызывает pickEarlier только при наличии хотя бы одного чанка
    return right as DiffChunk;
  }
  if (!right) {
    return left;
  }
  if (left.baseStart !== right.baseStart) {
    return left.baseStart < right.baseStart ? left : right;
  }
  return left.baseEnd <= right.baseEnd ? left : right;
}

function overlaps(clusterStart: number, clusterEnd: number, chunk: DiffChunk): boolean {
  const chunkIsInsertion = chunk.baseStart === chunk.baseEnd;
  if (clusterEnd === clusterStart) {
    if (chunkIsInsertion) {
      return chunk.baseStart === clusterStart;
    }
    return chunk.baseStart <= clusterStart && clusterStart <= chunk.baseEnd;
  }
  if (chunkIsInsertion) {
    return chunk.baseStart >= clusterStart && chunk.baseStart < clusterEnd;
  }
  return chunk.baseStart < clusterEnd && clusterStart < chunk.baseEnd;
}

function appendChunks(
  out: string[],
  base: readonly string[],
  start: number,
  end: number,
  chunks: readonly DiffChunk[]
): void {
  let pos = start;
  for (const chunk of chunks) {
    if (chunk.baseStart > pos) {
      out.push(...base.slice(pos, chunk.baseStart));
    }
    out.push(...chunk.lines);
    pos = Math.max(pos, chunk.baseEnd);
  }
  if (pos < end) {
    out.push(...base.slice(pos, end));
  }
}

function diffChunks(base: readonly string[], other: readonly string[]): DiffChunk[] {
  const matches = matchLines(base, other);
  const chunks: DiffChunk[] = [];
  let basePos = 0;
  let otherPos = 0;
  for (const [baseMatch, otherMatch] of matches) {
    if (baseMatch > basePos || otherMatch > otherPos) {
      chunks.push({
        baseStart: basePos,
        baseEnd: baseMatch,
        lines: other.slice(otherPos, otherMatch),
      });
    }
    basePos = baseMatch + 1;
    otherPos = otherMatch + 1;
  }
  if (basePos < base.length || otherPos < other.length) {
    chunks.push({
      baseStart: basePos,
      baseEnd: base.length,
      lines: other.slice(otherPos),
    });
  }
  return chunks;
}

function matchLines(a: readonly string[], b: readonly string[]): [number, number][] {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix
    && suffix < b.length - prefix
    && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const ids = new Map<string, number>();
  const intern = (line: string): number => {
    let id = ids.get(line);
    if (id === undefined) {
      id = ids.size;
      ids.set(line, id);
    }
    return id;
  };
  const middleA = a.slice(prefix, a.length - suffix).map(intern);
  const middleB = b.slice(prefix, b.length - suffix).map(intern);
  const middleMatches = myersMatches(middleA, middleB) ?? [];
  const pairs: [number, number][] = [];
  for (let i = 0; i < prefix; i += 1) {
    pairs.push([i, i]);
  }
  for (const [x, y] of middleMatches) {
    pairs.push([prefix + x, prefix + y]);
  }
  for (let i = suffix; i > 0; i -= 1) {
    pairs.push([a.length - i, b.length - i]);
  }
  return pairs;
}

function myersMatches(a: readonly number[], b: readonly number[]): [number, number][] | undefined {
  const n = a.length;
  const m = b.length;
  const offset = MAX_DIFF_EDIT_DISTANCE + 1;
  const v = new Int32Array(2 * offset + 1);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= MAX_DIFF_EDIT_DISTANCE; d += 1) {
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])
        ? v[offset + k + 1]
        : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        return backtrack(trace, n, m, d);
      }
    }
    trace.push(v.slice(offset - d, offset + d + 1));
  }
  return undefined;
}

function backtrack(trace: readonly Int32Array[], n: number, m: number, distance: number): [number, number][] {
  const pairs: [number, number][] = [];
  let x = n;
  let y = m;
  for (let d = distance; d >= 0; d -= 1) {
    let prevX = 0;
    let prevY = 0;
    if (d > 0) {
      const prev = trace[d - 1];
      const at = (k: number): number => prev[k + d - 1];
      const k = x - y;
      const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
      prevX = at(prevK);
      prevY = prevX - prevK;
    }
    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
      pairs.push([x, y]);
    }
    x = prevX;
    y = prevY;
  }
  return pairs.reverse();
}

/** Удаляет BOM для сравнения текстов без изменения содержимого. */
export function stripSupportBom(text: string): string {
  return text.startsWith(BOM) ? text.slice(1) : text;
}
