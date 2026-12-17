import * as path from 'path';
import { Worker } from 'worker_threads';
import type { ConfigEntry } from '../../domain/Configuration';
import type { ReportFiles } from '../../domain/OperationProgress';
import type { MetadataCacheNode, MetadataCacheSnapshot } from './MetadataCache';
import type { HashCacheSnapshot } from './HashCache';
import type { PreparedCaches } from './PrepareCaches';

export type BackgroundTask =
  | { kind: 'prepare'; projectRoot: string; entries: ConfigEntry[]; invalidated: ReadonlySet<string> }
  | { kind: 'hash'; scopeKey: string; configDir: string }
  | { kind: 'metadata'; projectRoot: string; scopeKey: string; entry: ConfigEntry }
  | { kind: 'sync' | 'mirror' | 'collect'; sourceDir: string; targetDir: string }
  | { kind: 'selected'; sourceDir: string; targetDir: string; relativeFiles: readonly string[] };

type Result<T extends BackgroundTask> =
  T['kind'] extends 'prepare' ? Omit<PreparedCaches, 'snapshots'> :
  T['kind'] extends 'hash' ? HashCacheSnapshot :
  T['kind'] extends 'collect' ? string[] : undefined;

export type TaskMessage<T> =
  | { kind: 'files'; done: number; total?: number }
  | { kind: 'status'; message: string }
  | { kind: 'nodes'; rows: { parent: number; node: MetadataCacheNode }[] }
  | { kind: 'snapshot'; snapshot: MetadataCacheSnapshot }
  | { kind: 'result'; value: T };

// При tsc точка входа лежит рядом, а Vite может вынести вызывающий модуль в dist/chunks.
export function cacheWorkerPath(directory: string): string {
  return path.join(directory, path.basename(directory) === 'chunks' ? '..' : '.', 'cacheWorker.js');
}

export function runBackgroundTask<T extends BackgroundTask>(
  task: T, onFiles?: ReportFiles, report?: (message: string) => void, snapshots?: Map<string, MetadataCacheSnapshot>
): Promise<Result<T>> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(cacheWorkerPath(__dirname), { workerData: task });
    const nodes: MetadataCacheNode[] = [];
    worker.once('error', reject);
    worker.on('message', (message: TaskMessage<Result<T>>) => {
      if (message.kind === 'files') {
        onFiles?.(message.done, message.total);
      } else if (message.kind === 'status') {
        report?.(message.message);
      } else if (message.kind === 'nodes') {
        for (const { parent, node } of message.rows) {
          nodes[parent].children.push(node);
          nodes.push(node);
        }
        worker.postMessage('ready');
      } else if (message.kind === 'snapshot') {
        const { snapshot } = message;
        snapshots?.set(snapshot.rootPath, snapshot);
        nodes.length = 0;
        nodes.push(snapshot.root);
      } else {
        resolve(message.value);
      }
    });
    // После result или error Promise уже закрыт. Иначе нельзя оставлять аренду операции зависшей.
    worker.once('exit', code => reject(new Error(`Фоновая операция завершена без результата (код ${String(code)})`)));
  });
}
