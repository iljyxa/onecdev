import * as https from 'https';
import type { IncomingMessage } from 'http';
import type { Readable } from 'stream';
import { checkAbort } from './AdapterArchive';

export type AdapterDownload = (url: string, signal: AbortSignal) => Promise<Readable>;
const MAX_REDIRECTS = 5;

export function secureUrl(value: string): URL {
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

/** Скачивает небольшой текстовый ответ (JSON релиза) с ограничением размера и времени. */
export async function readDownloadText(
  download: AdapterDownload,
  url: string,
  signal: AbortSignal,
  limitBytes: number,
  timeoutMs: number,
): Promise<string> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timeout = setTimeout(abort, timeoutMs);
  signal.addEventListener('abort', abort, { once: true });
  try {
    checkAbort(signal);
    const stream = await download(url, controller.signal);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
      checkAbort(signal);
      const buffer = Buffer.from(chunk as Uint8Array);
      size += buffer.length;
      if (size > limitBytes) { throw new Error('Ответ GitHub API превышает допустимый размер'); }
      chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
  }
}
