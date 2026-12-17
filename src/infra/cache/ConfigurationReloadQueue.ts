import * as path from 'path';
import type { ReportProgress } from '../../domain/OperationProgress';
import type { ConfigEntry } from '../../domain/Configuration';
import { pathKey } from '../fs/PathKey';

export interface ReloadPass {
  readonly isCurrent: () => boolean;
  readonly report?: ReportProgress;
  readonly observe: (entries: ConfigEntry[]) => ReadonlySet<string>;
}

export class ConfigurationReloadQueue {
  private revision = 0;
  private running?: Promise<void>;
  private report?: ReportProgress;
  private entries: ConfigEntry[] = [];
  private readonly invalidatedRoots = new Set<string>();

  constructor(private readonly reload: (pass: ReloadPass) => Promise<void>) {}

  request(report?: ReportProgress, root?: string): Promise<void> {
    this.revision++;
    if (root) { this.invalidatedRoots.add(root); }
    // Событие watcher не должно отбирать индикацию у ожидающей команды.
    this.report = report ?? this.report;
    this.running ??= this.drain();
    return this.running;
  }

  sourceChanged(filePath: string): boolean {
    if (!this.running) { return false; }
    const key = pathKey(filePath);
    const entry = this.entries.find(item => key.startsWith(pathKey(item.rootPath) + path.sep));
    if (!entry) { return false; }
    // После detect, но до публикации дерева, могла устареть и отметка изменения,
    // и сам снимок. Серия сохранений за один проход требует одного перечитывания.
    this.revision++;
    if (path.extname(filePath).toLowerCase() === '.xml') {
      this.invalidatedRoots.add(entry.rootPath);
    }
    return true;
  }

  private async drain(): Promise<void> {
    try {
      for (;;) {
        const revision = this.revision;
        await this.reload({
          report: this.report,
          isCurrent: () => revision === this.revision,
          observe: entries => {
            this.entries = entries;
            return this.invalidatedRoots;
          },
        });
        if (revision === this.revision) { break; }
      }
      this.invalidatedRoots.clear();
    } finally {
      this.entries = [];
      this.report = undefined;
      this.running = undefined;
    }
  }
}
