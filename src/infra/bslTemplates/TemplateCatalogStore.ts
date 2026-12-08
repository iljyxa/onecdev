import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import { resolve } from 'path';
import { writeJsonPreservingStyle } from '../fs/JsonTextFile';
import { parseCatalog, type CatalogFile } from './TemplateCatalog';

export type CatalogRevision = string;
export type CatalogKey = string;
export interface StoredCatalog { revision: CatalogRevision; content: string; result: ReturnType<typeof parseCatalog> }
export interface TemplateCatalogStore {
  read(key: CatalogKey): Promise<StoredCatalog | undefined>;
  write(key: CatalogKey, next: CatalogFile, expectedRevision: CatalogRevision | undefined): Promise<StoredCatalog>;
}

const pendingWrites = new Map<CatalogKey, Promise<StoredCatalog>>();

export class FileTemplateCatalogStore implements TemplateCatalogStore {
  async read(key: CatalogKey): Promise<StoredCatalog | undefined> {
    let content: string;
    try {
      content = await fs.readFile(key, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
    return makeSnapshot(content);
  }

  async write(key: CatalogKey, next: CatalogFile, expectedRevision: CatalogRevision | undefined): Promise<StoredCatalog> {
    const filename = resolve(key);
    const previous = pendingWrites.get(filename);
    const pending = this.writeRevision(filename, next, expectedRevision, previous);
    pendingWrites.set(filename, pending);
    try {
      return await pending;
    } finally {
      if (pendingWrites.get(filename) === pending) {
        pendingWrites.delete(filename);
      }
    }
  }

  private async writeRevision(
    filename: string, next: CatalogFile, expectedRevision: CatalogRevision | undefined,
    previous: Promise<StoredCatalog> | undefined
  ): Promise<StoredCatalog> {
    await previous?.catch(() => undefined);
    const latest = await this.read(filename);
    if (latest?.revision !== expectedRevision) {
      throw new Error('Каталог шаблонов изменился. Обновите список и повторите действие.');
    }
    return makeSnapshot(writeJsonPreservingStyle(filename, latest?.content, next));
  }
}

function makeSnapshot(content: string): StoredCatalog {
  return {
    content, result: parseCatalog(content),
    revision: createHash('sha256').update(content).digest('hex')
  };
}
