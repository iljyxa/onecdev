import type { ReportFiles } from '../../domain/OperationProgress';
import * as fs from 'fs';
import * as path from 'path';
import {
  computeFileHash,
  computeFileHashAsync,
  createHashSnapshot,
  isMissingSnapshotPath,
  isSupportedConfigFile,
  resolveHashCacheFileStem,
  walkSupportedFiles,
  walkSupportedFilesAsync,
  type HashCacheSnapshot,
} from './HashCache';
import { writeFileAtomic } from '../fs/AtomicFileWriter';

export const FILE_STAT_INDEX_SCHEMA_VERSION = 1;

/**
 * Окно «ненадёжного» stat: изменение файла в пределах гранулярности mtime
 * (до 2 с на FAT) может не сдвинуть отметку времени, поэтому свежие файлы в
 * индекс не попадают и перехешируются на следующем проходе (как racy-git).
 */
export const FILE_STAT_RACY_WINDOW_MS = 2000;

export interface FileStatEntry {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  hash: string;
  /** Базовая линия версии хранилища для файлов вне HashCache (неподдерживаемые пути). */
  baselineHash?: string;
  /** Tombstone: локального файла нет, запись хранит только baselineHash неподдерживаемого пути. */
  deleted?: true;
}

/**
 * Stat-индекс рабочего дерева: ускоритель построения снапшота хешей и хранилище
 * `baselineHash`/tombstone неподдерживаемых путей для полного обновления.
 * Любая неуверенность в stat-записи — повод перехешировать файл.
 */
export interface FileStatIndex {
  schemaVersion: 1;
  scopeKey: string;
  files: Record<string, FileStatEntry>;
}

export interface HashSnapshotWithStatIndex {
  snapshot: HashCacheSnapshot;
  index: FileStatIndex;
  /** Нужно ли сохранять индекс: неизменный индекс не переписываем лишний раз. */
  indexChanged: boolean;
  /** Сколько файлов пришлось прочитать и хешировать заново. */
  hashedCount: number;
}

export function createEmptyFileStatIndex(scopeKey: string): FileStatIndex {
  return { schemaVersion: FILE_STAT_INDEX_SCHEMA_VERSION, scopeKey, files: {} };
}

export interface KnownFileStat {
  hash: string;
  stat: Pick<fs.Stats, 'size' | 'mtimeMs' | 'ctimeMs'>;
  baselineHash?: string | null;
  deleted?: true;
}

/** Строит индекс из уже известных хешей и stat без чтения файлов; racy-файлы не попадают в индекс. */
export function createFileStatIndexFromKnown(
  scopeKey: string,
  entries: Readonly<Record<string, KnownFileStat>>,
  nowMs: number
): FileStatIndex {
  const files: Record<string, FileStatEntry> = {};
  for (const [relativePath, known] of Object.entries(entries)) {
    if (known.deleted === true || !isRacyFileStat(known.stat, nowMs)) {
      files[relativePath] = toFileStatEntry(known);
    }
  }
  return { schemaVersion: FILE_STAT_INDEX_SCHEMA_VERSION, scopeKey, files };
}

/** Обновляет один файл в индексе (для точечного применения pending-решения). */
export function upsertFileStatEntry(
  index: FileStatIndex,
  rel: string,
  known: KnownFileStat | null,
  nowMs: number
): FileStatIndex {
  const files: Record<string, FileStatEntry> = { ...index.files };
  if (known === null || (known.deleted !== true && isRacyFileStat(known.stat, nowMs))) {
    Reflect.deleteProperty(files, rel);
  } else {
    files[rel] = toFileStatEntry(known);
  }
  return { schemaVersion: index.schemaVersion, scopeKey: index.scopeKey, files };
}

function toFileStatEntry(known: KnownFileStat): FileStatEntry {
  const entry: FileStatEntry = {
    size: known.stat.size,
    mtimeMs: known.stat.mtimeMs,
    ctimeMs: known.stat.ctimeMs,
    hash: known.hash,
  };
  if (typeof known.baselineHash === 'string' && known.baselineHash.length > 0) {
    entry.baselineHash = known.baselineHash;
  }
  if (known.deleted === true) {
    entry.deleted = true;
  }
  return entry;
}

/**
 * Загружает индекс области. Любой дефект файла даёт пустой индекс, а не ошибку:
 * потеря индекса стоит лишь полного перехеширования, а не корректности.
 */
export function loadFileStatIndex(projectRoot: string, scopeKey: string): FileStatIndex {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(getStatIndexFilePath(projectRoot, scopeKey), 'utf-8'));
  } catch {
    return createEmptyFileStatIndex(scopeKey);
  }

  if (
    !isPlainObject(parsed)
    || parsed.schemaVersion !== FILE_STAT_INDEX_SCHEMA_VERSION
    || parsed.scopeKey !== scopeKey
    || !isPlainObject(parsed.files)
  ) {
    return createEmptyFileStatIndex(scopeKey);
  }

  // Отбрасываем записи неверной формы поштучно: одна испорченная запись не
  // должна обесценивать весь индекс и заставлять перехешировать выгрузку целиком.
  const files: Record<string, FileStatEntry> = {};
  for (const [relativePath, value] of Object.entries(parsed.files)) {
    if (isFileStatEntry(value)) {
      const entry: FileStatEntry = { size: value.size, mtimeMs: value.mtimeMs, ctimeMs: value.ctimeMs, hash: value.hash };
      if (value.baselineHash !== undefined) {
        entry.baselineHash = value.baselineHash;
      }
      if (value.deleted === true) {
        entry.deleted = true;
      }
      files[relativePath] = entry;
    }
  }
  return { schemaVersion: FILE_STAT_INDEX_SCHEMA_VERSION, scopeKey, files };
}

/**
 * Сохраняет индекс рядом со снапшотом хешей той же области. Ошибку записи не
 * глушит — решение о её допустимости принимает вызывающий.
 */
export function saveFileStatIndex(projectRoot: string, index: FileStatIndex): void {
  const filePath = getStatIndexFilePath(projectRoot, index.scopeKey);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileAtomic(filePath, JSON.stringify(index));
}

export function isFileStatEntryReusable(
  entry: FileStatEntry | undefined,
  stat: Pick<fs.Stats, 'size' | 'mtimeMs' | 'ctimeMs'>
): entry is FileStatEntry {
  if (!entry || entry.deleted === true) {
    return false;
  }
  // ctime входит в критерий, т.к. его нельзя выставить utimes: подмена mtime
  // «назад» (checkout, распаковка архива) всё равно сдвигает ctime.
  return entry.size === stat.size && entry.mtimeMs === stat.mtimeMs && entry.ctimeMs === stat.ctimeMs;
}

export function isRacyFileStat(stat: Pick<fs.Stats, 'mtimeMs' | 'ctimeMs'>, nowMs: number): boolean {
  // Отметки из будущего (рассинхрон часов, сетевые ФС) тоже считаем ненадёжными.
  return nowMs - Math.max(stat.mtimeMs, stat.ctimeMs) < FILE_STAT_RACY_WINDOW_MS;
}

/**
 * Строит снапшот хешей, читая содержимое только тех файлов, чей stat не совпал
 * с индексом. Результат `snapshot` эквивалентен `buildHashSnapshot` при условии,
 * что совпадение size+mtime+ctime означает неизменное содержимое.
 */
export function buildHashSnapshotWithStatIndex(
  scopeKey: string,
  configDir: string,
  previous: FileStatIndex,
  nowMs: number,
  onFiles?: ReportFiles
): HashSnapshotWithStatIndex {
  const accumulator = new StatIndexSnapshotAccumulator(previous, nowMs, onFiles);
  walkSupportedFiles(configDir, (fullPath, relativePath) => {
    // stat — до чтения содержимого: если файл изменится между stat и чтением,
    // индекс запомнит старый stat, и следующий проход перехеширует файл.
    const stat = fs.statSync(fullPath);
    const hash = accumulator.reusableHash(relativePath, stat) ?? computeFileHash(fullPath);
    accumulator.record(relativePath, stat, hash);
  });
  return accumulator.finish(scopeKey);
}

/**
 * Асинхронный двойник `buildHashSnapshotWithStatIndex` с тем же результатом: для
 * фоновых пересчётов, которые не должны блокировать Extension Host.
 */
export async function buildHashSnapshotWithStatIndexAsync(
  scopeKey: string,
  configDir: string,
  previous: FileStatIndex,
  nowMs: number,
  onFiles?: ReportFiles
): Promise<HashSnapshotWithStatIndex> {
  const accumulator = new StatIndexSnapshotAccumulator(previous, nowMs, onFiles);
  await walkSupportedFilesAsync(configDir, async (fullPath, relativePath) => {
    let stat: fs.Stats;
    let hash: string;
    try {
      stat = await fs.promises.stat(fullPath);
      hash = accumulator.reusableHash(relativePath, stat) ?? await computeFileHashAsync(fullPath);
    } catch (error) {
      if (!isMissingSnapshotPath(error)) {
        throw error;
      }
      // Файл удалён между чтением каталога и stat/чтением.
      return;
    }
    accumulator.record(relativePath, stat, hash);
  });
  return accumulator.finish(scopeKey);
}

/** Общая для sync/async построителей логика «stat совпал → хеш из индекса». */
class StatIndexSnapshotAccumulator {
  private readonly previousFiles: Partial<Record<string, FileStatEntry>>;
  private readonly hashes: Record<string, string> = {};
  private readonly indexFiles: Record<string, FileStatEntry> = {};
  private hashedCount = 0;
  private checkedCount = 0;

  constructor(previous: FileStatIndex, private readonly nowMs: number, private readonly onFiles?: ReportFiles) {
    this.previousFiles = previous.files;
    // Обход читает только поддерживаемые пути: записи неподдерживаемых файлов
    // переносим из прежнего индекса, чтобы не потерять их baseline для полного обновления.
    for (const [relativePath, entry] of Object.entries(previous.files)) {
      if (!isSupportedConfigFile(relativePath)) {
        this.indexFiles[relativePath] = entry;
      }
    }
  }

  /** Хеш из индекса, если stat файла не изменился; иначе файл нужно перехешировать. */
  reusableHash(relativePath: string, stat: fs.Stats): string | undefined {
    const previousEntry = this.previousFiles[relativePath];
    if (isFileStatEntryReusable(previousEntry, stat)) {
      return previousEntry.hash;
    }
    this.hashedCount += 1;
    return undefined;
  }

  record(relativePath: string, stat: fs.Stats, hash: string): void {
    this.hashes[relativePath] = hash;
    if (!isRacyFileStat(stat, this.nowMs)) {
      this.indexFiles[relativePath] = { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, hash };
    }
    this.onFiles?.(++this.checkedCount);
  }

  finish(scopeKey: string): HashSnapshotWithStatIndex {
    return {
      snapshot: createHashSnapshot(scopeKey, this.hashes),
      index: { schemaVersion: FILE_STAT_INDEX_SCHEMA_VERSION, scopeKey, files: this.indexFiles },
      indexChanged: !hasSameEntries(this.previousFiles, this.indexFiles),
      hashedCount: this.hashedCount,
    };
  }
}

function getStatIndexFilePath(projectRoot: string, scopeKey: string): string {
  return `${resolveHashCacheFileStem(projectRoot, scopeKey)}.stat.json`;
}

function hasSameEntries(
  previous: Partial<Record<string, FileStatEntry>>,
  next: Record<string, FileStatEntry>
): boolean {
  const nextPaths = Object.keys(next);
  if (nextPaths.length !== Object.keys(previous).length) {
    return false;
  }
  return nextPaths.every((relativePath) => {
    const left = previous[relativePath];
    const right = next[relativePath];
    // left отсутствует у новых путей: left?.size даёт undefined и сравнение ложно.
    return left?.size === right.size
      && left.mtimeMs === right.mtimeMs
      && left.ctimeMs === right.ctimeMs
      && left.hash === right.hash
      && left.baselineHash === right.baselineHash
      && left.deleted === right.deleted;
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFileStatEntry(value: unknown): value is FileStatEntry {
  if (
    !isPlainObject(value)
    || !isFiniteNumber(value.size)
    || !isFiniteNumber(value.mtimeMs)
    || !isFiniteNumber(value.ctimeMs)
    || typeof value.hash !== 'string'
    || (value.deleted !== undefined && value.deleted !== true)
    || (value.baselineHash !== undefined
      && (typeof value.baselineHash !== 'string' || value.baselineHash.length === 0))
  ) {
    return false;
  }
  if (value.deleted === true) {
    return value.baselineHash !== undefined;
  }
  return value.hash.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
