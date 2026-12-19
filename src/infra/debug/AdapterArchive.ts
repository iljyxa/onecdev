import * as fs from 'fs/promises';
import { createReadStream, createWriteStream } from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { pipeline } from 'stream/promises';
import type { Readable } from 'stream';
import * as yauzl from 'yauzl';

export const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 512 * 1024 * 1024;
const MAX_ENTRIES = 10000;

export function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) { throw new Error('Установка адаптера отменена'); }
}

export async function fileHash(file: string, signal: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash, { signal });
  return hash.digest('hex');
}

/** Исключаем также имена, интерпретация которых отличается между файловыми системами. */
export function safeZipPath(name: string): string {
  const segments = name.replace(/\/$/, '').split('/');
  if (segments.some(segment => !segment || segment === '.' || segment === '..'
    || /[\\:<>"|?*]/.test(segment) || /\p{Cc}/u.test(segment) || /[. ]$/.test(segment)
    || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment))) {
    throw new Error('Небезопасный путь в ZIP адаптера');
  }
  return segments.join('/');
}

interface ArchiveFile { hash: string }
interface ArchiveContents { files: Map<string, ArchiveFile>; directories: Set<string> }

function openArchive(file: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true }, (error, zip) => {
      if (error) { reject(error); } else { resolve(zip); }
    });
  });
}

function readZipEntry(zip: yauzl.ZipFile, entry: yauzl.Entry): Promise<Readable> {
  return new Promise((resolve, reject) => zip.openReadStream(entry, (error, stream) => {
    if (error) { reject(error); } else { resolve(stream); }
  }));
}

async function collectArchive(file: string, signal: AbortSignal, destination?: string): Promise<ArchiveContents> {
  const zip = await openArchive(file);
  const files = new Map<string, ArchiveFile>();
  const directories = new Set<string>();
  const names = new Map<string, string>();
  const explicitNames = new Set<string>();
  let total = 0;
  const register = (name: string, isDirectory: boolean): void => {
    const key = name.normalize('NFC').toLowerCase();
    const previous = names.get(key);
    if (previous !== undefined && previous !== name) { throw new Error('Дубликаты путей в ZIP адаптера'); }
    names.set(key, name);
    if (isDirectory) {
      if (files.has(name)) { throw new Error('Конфликт файлов и каталогов ZIP адаптера'); }
      directories.add(name);
    } else if (directories.has(name)) { throw new Error('Конфликт файлов и каталогов ZIP адаптера'); }
  };
  try {
    if (zip.entryCount > MAX_ENTRIES) { throw new Error('Слишком много файлов в ZIP адаптера'); }
    await new Promise<void>((resolve, reject) => {
      zip.once('error', reject);
      zip.once('end', resolve);
      zip.on('entry', (entry: yauzl.Entry) => {
        void (async () => {
          checkAbort(signal);
          const name = safeZipPath(entry.fileName);
          const isDirectory = entry.fileName.endsWith('/');
          const kind = (entry.externalFileAttributes >>> 16) & 0o170000;
          if (kind !== 0 && kind !== (isDirectory ? 0o040000 : 0o100000)) {
            throw new Error('Ссылки и специальные файлы запрещены в ZIP адаптера');
          }
          if (explicitNames.has(name)) { throw new Error('Дубликаты путей в ZIP адаптера'); }
          explicitNames.add(name);
          register(name, isDirectory);
          const parents = name.split('/').slice(0, -1);
          for (let index = 1; index <= parents.length; index++) { register(parents.slice(0, index).join('/'), true); }
          if (isDirectory) {
            if (destination) { await fs.mkdir(path.join(destination, name), { recursive: true }); }
          } else {
            total += entry.uncompressedSize;
            if (total > MAX_EXTRACTED_BYTES) { throw new Error('ZIP адаптера превышает размер распаковки'); }
            const hash = createHash('sha256');
            const input = await readZipEntry(zip, entry);
            if (destination) {
              const target = path.join(destination, name);
              await fs.mkdir(path.dirname(target), { recursive: true });
              input.on('data', (chunk: Buffer) => hash.update(chunk));
              await pipeline(input, createWriteStream(target, { flags: 'wx', mode: 0o600 }), { signal });
            } else { await pipeline(input, hash, { signal }); }
            files.set(name, { hash: hash.digest('hex') });
          }
          zip.readEntry();
        })().catch(reject);
      });
      zip.readEntry();
    });
    return { files, directories };
  } finally { zip.close(); }
}

export async function extractArchive(file: string, destination: string, entry: string, signal: AbortSignal): Promise<void> {
  const contents = await collectArchive(file, signal, destination);
  if (!contents.files.has(entry)) { throw new Error('В ZIP адаптера отсутствует точка входа'); }
  if (process.platform !== 'win32') { await fs.chmod(path.join(destination, entry), 0o700); }
}

export async function verifiedCache(cache: string, sha256: string, entry: string, signal: AbortSignal): Promise<boolean> {
  const archive = path.join(cache, 'archive.zip');
  const extracted = path.join(cache, 'program');
  try {
    if (!(await fs.lstat(cache)).isDirectory() || !(await fs.lstat(archive)).isFile()
      || !(await fs.lstat(extracted)).isDirectory() || (await fs.stat(archive)).size > MAX_ARCHIVE_BYTES
      || await fileHash(archive, signal) !== sha256) { return false; }
    const contents = await collectArchive(archive, signal);
    if (!contents.files.has(entry)) { return false; }
    const verifyDirectory = async (directory: string, prefix: string): Promise<boolean> => {
      for (const item of await fs.readdir(directory, { withFileTypes: true })) {
        checkAbort(signal);
        const name = prefix + item.name;
        const file = path.join(directory, item.name);
        if (item.isDirectory()) {
          if (!contents.directories.delete(name) || !await verifyDirectory(file, `${name}/`)) { return false; }
        } else if (item.isFile()) {
          const expected = contents.files.get(name);
          if (await fileHash(file, signal) !== expected?.hash) { return false; }
          contents.files.delete(name);
        } else { return false; }
      }
      return true;
    };
    const rootNames = await fs.readdir(cache);
    if (rootNames.length !== 2 || !rootNames.includes('archive.zip') || !rootNames.includes('program')) { return false; }
    if (!await verifyDirectory(extracted, '') || contents.files.size !== 0 || contents.directories.size !== 0) { return false; }
    return process.platform === 'win32' || Boolean((await fs.stat(path.join(extracted, entry))).mode & 0o100);
  } catch {
    checkAbort(signal);
    return false;
  }
}
