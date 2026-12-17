import { parentPort, workerData } from 'worker_threads';
import type { ReportFiles } from '../../domain/OperationProgress';
import {
  collectSnapshotProjectFiles, mirrorDirectorySnapshot, syncDirectorySnapshot, syncSelectedSnapshotFiles,
} from '../agent/DirectorySnapshot';
import { ConfigurationChangeDetector } from '../fs/ConfigurationChangeDetector';
import { buildHashSnapshot } from './HashCache';
import { saveMetadataCacheForEntry, type MetadataCacheSnapshot, type MetadataCacheNode } from './MetadataCache';
import type { BackgroundTask, TaskMessage } from './BackgroundTask';
import type { PreparedCaches } from './PrepareCaches';

function post(message: TaskMessage<unknown>): void {
  parentPort?.postMessage(message);
}

// Один structured clone большого дерева блокирует даже принимающий поток на сотни
// миллисекунд. Отправляем узлы в ширину, с индексом уже переданного родителя.
async function sendSnapshot(snapshot: MetadataCacheSnapshot): Promise<void> {
  post({ kind: 'snapshot', snapshot: { ...snapshot, root: { ...snapshot.root, children: [] } } });
  const queue = [snapshot.root];
  const rows: { parent: number; node: MetadataCacheNode }[] = [];
  const sendRows = async (): Promise<void> => {
    post({ kind: 'nodes', rows });
    // Подтверждение последнего пакета тоже нужно дождаться, иначе его примет следующая конфигурация.
    await new Promise<void>(resolve => parentPort?.once('message', () => resolve()));
    rows.length = 0;
  };
  for (let parent = 0; parent < queue.length; parent++) {
    for (const child of queue[parent].children) {
      queue.push(child);
      rows.push({ parent, node: { ...child, children: [] } });
      if (rows.length === 256) {
        await sendRows();
      }
    }
  }
  await sendRows();
}

async function execute(task: BackgroundTask, onFiles: ReportFiles): Promise<unknown> {
  switch (task.kind) {
    case 'prepare': {
      const result: PreparedCaches = { created: 0, snapshots: new Map(), changed: [], timings: [] };
      const detector = new ConfigurationChangeDetector(task.projectRoot, undefined, {
        report: timing => result.timings.push(timing),
      });
      const report = (message: string): void => {
        flushFiles();
        post({ kind: 'status', message });
      };
      result.created = detector.ensureCaches(task.entries, report, result.snapshots, onFiles, task.invalidated);
      result.changed = detector.detect(task.entries, onFiles, report);
      flushFiles();
      for (const snapshot of result.snapshots.values()) {
        await sendSnapshot(snapshot);
      }
      result.snapshots.clear();
      return result;
    }
    case 'hash':
      return buildHashSnapshot(task.scopeKey, task.configDir, onFiles);
    case 'metadata':
      saveMetadataCacheForEntry(task.projectRoot, task.scopeKey, task.entry);
      return;
    case 'collect':
      return collectSnapshotProjectFiles(task.sourceDir, task.targetDir);
    case 'sync':
      syncDirectorySnapshot(task.sourceDir, task.targetDir, onFiles);
      return;
    case 'mirror':
      mirrorDirectorySnapshot(task.sourceDir, task.targetDir, onFiles);
      return;
    case 'selected':
      syncSelectedSnapshotFiles(task.sourceDir, task.targetDir, task.relativeFiles, onFiles);
      return;
  }
}

// Не заполняем очередь сообщений Extension Host при копировании тысяч мелких файлов.
let last = -Infinity;
let pending: TaskMessage<unknown> | undefined;
function flushFiles(): void {
  if (pending) {
    post(pending);
    pending = undefined;
  }
}
void execute(workerData as BackgroundTask, (done, total) => {
  pending = { kind: 'files', done, total };
  const now = performance.now();
  if (now - last >= 100) {
    flushFiles();
    last = now;
  }
}).then(value => {
  flushFiles();
  post({ kind: 'result', value });
});
