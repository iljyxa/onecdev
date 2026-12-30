import type { AdapterAsset } from './AdapterManifest';
import { adapterEntry, adapterRid, normalizeAdapterVersion, validateAdapterAsset } from './AdapterManifest';
import type { AdapterDownload } from './AdapterTransport';
import { readDownloadText } from './AdapterTransport';

export const ADAPTER_RELEASE_API = 'https://api.github.com/repos/yellow-hammer/onec-debug-adapter/releases/latest';
const RELEASE_TIMEOUT_MS = 30_000;
const MAX_RELEASE_JSON_BYTES = 2 * 1024 * 1024;

interface ReleaseAssetJson {
  name?: unknown;
  browser_download_url?: unknown;
  digest?: unknown;
}

function isReleaseAsset(value: unknown): value is ReleaseAssetJson {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Разбирает ответ GitHub API и выбирает self-contained сборку для платформы. */
export function parseAdapterRelease(payload: unknown, platform: NodeJS.Platform, arch: string): AdapterAsset {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error('GitHub API вернул некорректные данные релиза адаптера');
  }
  const release = payload as { tag_name?: unknown; assets?: unknown };
  if (typeof release.tag_name !== 'string' || !release.tag_name.trim() || !Array.isArray(release.assets)) {
    throw new Error('GitHub API вернул неполные данные релиза адаптера');
  }
  const version = normalizeAdapterVersion(release.tag_name);
  const rid = adapterRid(platform, arch);
  if (!rid) {
    throw new Error(`Платформа ${platform}-${arch} не поддерживается адаптером отладки`);
  }
  const prefix = `onec-debug-adapter-${rid}-`;
  const candidates = release.assets.filter((item): item is ReleaseAssetJson => {
    if (!isReleaseAsset(item) || typeof item.name !== 'string') { return false; }
    return item.name.startsWith(prefix) && item.name.endsWith('.zip');
  });
  if (candidates.length === 0) {
    throw new Error(`В последнем релизе адаптера нет сборки для ${rid}`);
  }
  if (candidates.length > 1) {
    throw new Error(`В релизе адаптера найдено несколько сборок для ${rid}`);
  }
  const asset = candidates[0];
  if (typeof asset.browser_download_url !== 'string') {
    throw new Error('В релизе адаптера отсутствует URL сборки');
  }
  if (typeof asset.digest !== 'string') {
    throw new Error(`В релизе адаптера отсутствует SHA-256 для сборки ${rid}`);
  }
  const digest = /^sha256:([a-f0-9]{64})$/i.exec(asset.digest.trim());
  if (!digest) {
    throw new Error(`Некорректный SHA-256 релиза адаптера для ${rid}`);
  }
  const result: AdapterAsset = {
    version,
    rid,
    url: asset.browser_download_url,
    sha256: digest[1].toLowerCase(),
    entry: adapterEntry(rid),
  };
  validateAdapterAsset(result);
  return result;
}

/** Запрашивает последний стабильный релиз официального репозитория адаптера. */
export async function fetchLatestAdapterAsset(
  platform: NodeJS.Platform,
  arch: string,
  download: AdapterDownload,
  signal: AbortSignal,
): Promise<AdapterAsset> {
  const body = await readDownloadText(download, ADAPTER_RELEASE_API, signal, MAX_RELEASE_JSON_BYTES, RELEASE_TIMEOUT_MS);
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error('GitHub API вернул некорректный JSON релиза адаптера');
  }
  return parseAdapterRelease(payload, platform, arch);
}
