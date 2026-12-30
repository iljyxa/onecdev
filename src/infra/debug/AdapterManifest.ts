import { safeZipPath } from './AdapterArchive';

export interface AdapterAsset {
  version: string;
  rid: string;
  /** При отсутствии URL можно использовать только проверенный локальный архив. */
  url?: string;
  sha256: string;
  entry: string;
}

const SAFE_VERSION = /^[a-z0-9][a-z0-9._-]{0,100}$/i;

/** RID сборки адаптера для платформы и архитектуры хоста. */
export function adapterRid(platform: NodeJS.Platform, arch: string): string | undefined {
  if (platform === 'win32') { return arch === 'x64' ? 'win-x64' : undefined; }
  if (platform === 'linux') { return arch === 'x64' ? 'linux-x64' : undefined; }
  if (platform === 'darwin') {
    if (arch === 'x64') { return 'osx-x64'; }
    if (arch === 'arm64') { return 'osx-arm64'; }
  }
  return undefined;
}

/** Относительная точка входа в self-contained архиве сборки upstream. */
export function adapterEntry(rid: string): string {
  return `onec-debug-adapter/OnecDebugAdapter${rid.startsWith('win-') ? '.exe' : ''}`;
}

/** Тег GitHub `v0.4.1` храним как `0.4.1`, чтобы версия была одинаковой для любых источников. */
export function normalizeAdapterVersion(tag: string): string {
  const trimmed = tag.trim();
  return /^v\d/i.test(trimmed) ? trimmed.slice(1) : trimmed;
}

export function selectAdapterAsset(
  platform: NodeJS.Platform,
  arch: string,
  assets: readonly AdapterAsset[],
): AdapterAsset | undefined {
  const rid = adapterRid(platform, arch);
  if (!rid) { return undefined; }
  return assets.find(asset => asset.rid === rid);
}

/** Имя безопасно распакованного архива, импортированного пользователем вручную. */
export function importedAdapterAsset(rid: string, sha256: string, archivePath: string): AdapterAsset {
  const normalized = archivePath.replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  const match = /^onec-debug-adapter-(?:win|linux|osx)-(?:x64|arm64)-(.+)\.zip$/i.exec(base);
  const fromName = match ? normalizeAdapterVersion(match[1]) : '';
  const version = SAFE_VERSION.test(fromName) ? fromName : `imported-${sha256.slice(0, 12)}`;
  const asset: AdapterAsset = { version, rid, sha256, entry: adapterEntry(rid) };
  validateAdapterAsset(asset);
  return asset;
}

/** Проверяет поля манифеста до любых операций с файлами и сетью. */
export function validateAdapterAsset(asset: AdapterAsset): void {
  try {
    const value: unknown = asset;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) { throw new Error(); }
    const record = value as Record<string, unknown>;
    const { version, rid, sha256, entry, url } = record;
    if (typeof version !== 'string' || typeof rid !== 'string'
      || typeof sha256 !== 'string' || typeof entry !== 'string'
      || !SAFE_VERSION.test(version) || !/^[a-z0-9]+-[a-z0-9]+$/i.test(rid)
      || !/^[a-f0-9]{64}$/.test(sha256) || safeZipPath(entry) !== entry
      || safeZipPath(version) !== version || safeZipPath(rid) !== rid) {
      throw new Error();
    }
    if (url !== undefined) {
      if (typeof url !== 'string') { throw new Error(); }
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) { throw new Error(); }
    }
  } catch {
    throw new Error('Некорректный манифест адаптера');
  }
}
