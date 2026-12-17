import { runBackgroundTask } from './BackgroundTask';
import type { ReportFiles } from '../../domain/OperationProgress';
import type { ConfigEntry } from '../../domain/Configuration';
import type { ChangedConfiguration, ChangeDetectorTiming } from '../fs/ConfigurationChangeDetector';
import type { MetadataCacheSnapshot } from './MetadataCache';

export interface PreparedCaches {
  created: number;
  snapshots: Map<string, MetadataCacheSnapshot>;
  changed: ChangedConfiguration[];
  timings: ChangeDetectorTiming[];
}

export async function prepareCaches(
  projectRoot: string, entries: ConfigEntry[], report?: (message: string) => void, onFiles?: ReportFiles,
  invalidated: ReadonlySet<string> = new Set()
): Promise<PreparedCaches> {
  const snapshots = new Map<string, MetadataCacheSnapshot>();
  const result = await runBackgroundTask({ kind: 'prepare', projectRoot, entries, invalidated }, onFiles, report, snapshots);
  return { ...result, snapshots };
}
