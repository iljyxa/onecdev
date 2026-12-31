import * as fs from 'fs/promises';
import { readFileSync, type Dirent } from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import type { AdapterAsset } from './AdapterManifest';
import { adapterEntry, validateAdapterAsset } from './AdapterManifest';
import { checkAbort, fileHash, verifiedCache } from './AdapterArchive';

const STATE_FILE = 'adapter.json';

export function installedAdapterEntry(root: string, asset: AdapterAsset): string {
  return path.join(root, asset.version, asset.rid, 'program', asset.entry);
}

function parseState(raw: string): AdapterAsset | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) { return undefined; }
    const asset = parsed as AdapterAsset;
    validateAdapterAsset(asset);
    return asset;
  } catch {
    return undefined;
  }
}

export async function readInstalledAdapter(root: string): Promise<AdapterAsset | undefined> {
  try {
    return parseState(await fs.readFile(path.join(root, STATE_FILE), 'utf8'));
  } catch {
    return undefined;
  }
}

export function readInstalledAdapterSync(root: string): AdapterAsset | undefined {
  try {
    return parseState(readFileSync(path.join(root, STATE_FILE), 'utf8'));
  } catch {
    return undefined;
  }
}

export async function writeInstalledAdapter(root: string, asset: AdapterAsset): Promise<void> {
  validateAdapterAsset(asset);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const file = path.join(root, STATE_FILE);
  const temp = `${file}.${randomUUID()}.tmp`;
  const stored: AdapterAsset = {
    version: asset.version,
    rid: asset.rid,
    ...(asset.url ? { url: asset.url } : {}),
    sha256: asset.sha256,
    entry: asset.entry,
  };
  await fs.writeFile(temp, JSON.stringify(stored, null, 2), { encoding: 'utf8', mode: 0o600 });
  try {
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw error;
  }
}

/**
 * Находит уже распакованный проверенный кэш без записи состояния — например,
 * оставшийся от версии onecdev с ручным импортом стендового архива.
 */
export async function discoverInstalledAdapter(
  root: string,
  rid: string,
  signal: AbortSignal,
): Promise<AdapterAsset | undefined> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    checkAbort(signal);
    if (!entry.isDirectory() || entry.name === 'sessions') { continue; }
    const cache = path.join(root, entry.name, rid);
    try {
      const asset: AdapterAsset = { version: entry.name, rid, sha256: '', entry: adapterEntry(rid) };
      validateAdapterAsset({ ...asset, sha256: '0'.repeat(64) });
      const sha256 = await fileHash(path.join(cache, 'archive.zip'), signal);
      asset.sha256 = sha256;
      if (await verifiedCache(cache, sha256, asset.entry, signal)) { return asset; }
    } catch {
      checkAbort(signal);
    }
  }
  return undefined;
}
