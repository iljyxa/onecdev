import * as fs from 'fs/promises';
import { createReadStream, createWriteStream } from 'fs';
import * as path from 'path';
import * as https from 'https';
import type { IncomingMessage } from 'http';
import { randomUUID } from 'crypto';
import { Transform, type Readable } from 'stream';
import { pipeline } from 'stream/promises';
import type { AdapterAsset } from './AdapterManifest';
import { checkAbort, extractArchive, fileHash, MAX_ARCHIVE_BYTES, safeZipPath, verifiedCache } from './AdapterArchive';
import { acquireAdapterLock } from './AdapterInstallLock';

export type AdapterDownload = (url: string, signal: AbortSignal) => Promise<Readable>;
const DOWNLOAD_TIMEOUT_MS = 120000;
const MAX_REDIRECTS = 5;

function secureUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) { throw new Error('Небезопасный URL загрузки адаптера'); }
  return url;
}

/** HTTPS-транспорт допускает инъекцию агента прокси из composition root. */
export function adapterDownload(agent?: https.Agent): AdapterDownload {
  return async function download(value, signal) {
    let url = secureUrl(value);
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
      checkAbort(signal);
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const request = https.get(url, { signal, agent, headers: { 'User-Agent': 'onecdev' } }, resolve);
        request.once('error', reject);
      });
      if (response.statusCode === 200) { return response; }
      response.destroy();
      if (!response.statusCode || response.statusCode < 300 || response.statusCode >= 400 || !response.headers.location) {
        throw new Error(`Ошибка загрузки адаптера (HTTP ${String(response.statusCode)})`);
      }
      url = secureUrl(new URL(response.headers.location, url).href);
    }
    throw new Error('Превышено число редиректов загрузки адаптера');
  };
}

function validateAsset(asset: AdapterAsset): void {
  try {
    if (!/^[a-z0-9][a-z0-9._-]{0,100}$/i.test(asset.version) || !/^[a-z0-9]+-[a-z0-9]+$/i.test(asset.rid)
      || !/^[a-f0-9]{64}$/.test(asset.sha256) || safeZipPath(asset.entry) !== asset.entry
      || safeZipPath(asset.version) !== asset.version || safeZipPath(asset.rid) !== asset.rid) { throw new Error(); }
    if (asset.url) { secureUrl(asset.url); }
  } catch { throw new Error('Некорректный манифест адаптера'); }
}

async function receiveArchive(file: string, source: (signal: AbortSignal) => Promise<Readable>, signal: AbortSignal): Promise<void> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timeout = setTimeout(abort, DOWNLOAD_TIMEOUT_MS);
  signal.addEventListener('abort', abort, { once: true });
  try {
    checkAbort(signal);
    let size = 0;
    const bounded = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > MAX_ARCHIVE_BYTES) { callback(new Error('Архив адаптера превышает размер загрузки')); }
      else { callback(null, chunk); }
    } });
    const stream = await source(controller.signal);
    await pipeline(stream, bounded, createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal: controller.signal });
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
  }
}

export class AdapterInstaller {
  constructor(private readonly cacheRoot: string, private readonly download: AdapterDownload = adapterDownload()) {}

  async ensure(asset: AdapterAsset, signal: AbortSignal, report: (message: string) => void): Promise<string> {
    return this.install(asset, signal, report, async abort => {
      if (!asset.url) { throw new Error('Архив адаптера пока недоступен для загрузки. Импортируйте проверенный архив.'); }
      report('Загрузка адаптера отладки');
      return this.download(asset.url, abort);
    });
  }

  async importArchive(asset: AdapterAsset, archive: string, signal: AbortSignal, report: (message: string) => void): Promise<string> {
    validateAsset(asset);
    checkAbort(signal);
    const stat = await fs.stat(archive);
    if (!stat.isFile() || stat.size > MAX_ARCHIVE_BYTES || await fileHash(archive, signal) !== asset.sha256) {
      throw new Error('Неверная контрольная сумма SHA-256 адаптера');
    }
    return this.install(asset, signal, report, () => Promise.resolve(createReadStream(archive)));
  }

  private async install(asset: AdapterAsset, signal: AbortSignal, report: (message: string) => void, source: (signal: AbortSignal) => Promise<Readable>): Promise<string> {
    validateAsset(asset);
    checkAbort(signal);
    const versionRoot = path.resolve(this.cacheRoot, asset.version);
    const installed = path.join(versionRoot, asset.rid);
    await fs.mkdir(versionRoot, { recursive: true, mode: 0o700 });
    if (!(await fs.lstat(versionRoot)).isDirectory()) { throw new Error('Некорректный каталог кэша адаптера'); }
    const executable = path.join(installed, 'program', asset.entry);
    if (await verifiedCache(installed, asset.sha256, asset.entry, signal)) { return executable; }
    const unlock = await acquireAdapterLock(`${installed}.lock`, signal);
    try {
      if (await verifiedCache(installed, asset.sha256, asset.entry, signal)) { return executable; }
      const staging = await fs.mkdtemp(`${installed}.tmp-`);
      try {
        const archive = path.join(staging, 'archive.zip');
        const program = path.join(staging, 'program');
        await receiveArchive(archive, source, signal);
        report('Проверка SHA-256 адаптера');
        if (await fileHash(archive, signal) !== asset.sha256) { throw new Error('Неверная контрольная сумма SHA-256 адаптера'); }
        report('Распаковка адаптера отладки');
        await fs.mkdir(program, { mode: 0o700 });
        await extractArchive(archive, program, asset.entry, signal);
        checkAbort(signal);
        await this.publish(staging, installed);
        return executable;
      } finally { await fs.rm(staging, { recursive: true, force: true }); }
    } finally { await unlock(); }
  }

  private async publish(staging: string, installed: string): Promise<void> {
    const quarantine = `${installed}.damaged-${randomUUID()}`;
    let previous = false;
    try { await fs.rename(installed, quarantine); previous = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; } }
    try { await fs.rename(staging, installed); }
    catch (error) {
      if (previous) { await fs.rename(quarantine, installed); }
      throw error;
    }
    // Не удаляем повреждённый каталог, если другая сессия удерживает файлы.
    if (previous) { await fs.rm(quarantine, { force: true, recursive: true }).catch(() => undefined); }
  }
}
