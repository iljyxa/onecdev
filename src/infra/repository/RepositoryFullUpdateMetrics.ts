export type FullUpdatePhase =
  | 'update-database' | 'dump' | 'plan' | 'project-scan' | 'dump-hash'
  | 'apply' | 'caches' | 'snapshots' | 'metadata' | 'navigator' | 'locks';

export interface FullUpdateMetrics {
  phases: Partial<Record<FullUpdatePhase, number>>;
  walkedProjectFiles: number;
  walkedDumpFiles: number;
  statIndexHits: number;
  statIndexMisses: number;
  hashedProjectFiles: number;
  hashedDumpFiles: number;
  skippedUnchangedDumpFiles: number;
  snapshotFilesCopied: number;
  snapshotFilesHashed: number;
  totalDurationMs: number;
}

export function createFullUpdateMetrics(): FullUpdateMetrics {
  return {
    phases: {},
    walkedProjectFiles: 0,
    walkedDumpFiles: 0,
    statIndexHits: 0,
    statIndexMisses: 0,
    hashedProjectFiles: 0,
    hashedDumpFiles: 0,
    skippedUnchangedDumpFiles: 0,
    snapshotFilesCopied: 0,
    snapshotFilesHashed: 0,
    totalDurationMs: 0,
  };
}

/**
 * Глубина вложенных фаз: внешняя фаза уже включает время вложенных, поэтому в
 * totalDurationMs попадает только время вызова верхнего уровня, а phases — все.
 */
const phaseDepth = new WeakMap<FullUpdateMetrics, number>();

export async function measureFullUpdatePhase<T>(
  metrics: FullUpdateMetrics,
  phase: FullUpdatePhase,
  clock: () => number,
  fn: () => Promise<T> | T
): Promise<T> {
  const depth = phaseDepth.get(metrics) ?? 0;
  phaseDepth.set(metrics, depth + 1);
  const startedAt = clock();
  try {
    return await fn();
  } finally {
    if (depth === 0) {
      phaseDepth.delete(metrics);
    } else {
      phaseDepth.set(metrics, depth);
    }
    const elapsed = clock() - startedAt;
    metrics.phases[phase] = (metrics.phases[phase] ?? 0) + elapsed;
    if (depth === 0) {
      metrics.totalDurationMs += elapsed;
    }
  }
}

const PHASE_ORDER: readonly FullUpdatePhase[] = [
  'update-database', 'dump', 'plan', 'project-scan', 'dump-hash',
  'apply', 'caches', 'snapshots', 'metadata', 'navigator', 'locks',
];

export function formatFullUpdateMetrics(metrics: FullUpdateMetrics): string {
  const phaseText = PHASE_ORDER
    .filter((phase) => metrics.phases[phase] !== undefined)
    .map((phase) => `${phase}:${String(metrics.phases[phase])}ms`)
    .join(',') || '-';
  return `[repository][file-sync][perf] full-update phases=${phaseText}`
    + ` walkedProjectFiles=${String(metrics.walkedProjectFiles)}`
    + ` walkedDumpFiles=${String(metrics.walkedDumpFiles)}`
    + ` statIndexHits=${String(metrics.statIndexHits)}`
    + ` statIndexMisses=${String(metrics.statIndexMisses)}`
    + ` hashedProjectFiles=${String(metrics.hashedProjectFiles)}`
    + ` hashedDumpFiles=${String(metrics.hashedDumpFiles)}`
    + ` skippedUnchangedDumpFiles=${String(metrics.skippedUnchangedDumpFiles)}`
    + ` snapshotFilesCopied=${String(metrics.snapshotFilesCopied)}`
    + ` snapshotFilesHashed=${String(metrics.snapshotFilesHashed)}`
    + ` totalDurationMs=${String(metrics.totalDurationMs)}`;
}
