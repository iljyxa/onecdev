import type { OperationProgress, ReportFiles, ReportProgress } from './OperationProgress';

export function importPhase(step: number, phase: string): OperationProgress {
  return { operation: 'Импорт', step, steps: 5, phase };
}

export function uploadPhase(step: number, phase: string): OperationProgress {
  return { operation: 'Обновление базы', step, steps: 4, phase };
}

export function fileProgress(report: ReportProgress | undefined, event: OperationProgress): ReportFiles {
  report?.(event);
  return (done, total) => report?.({ ...event, files: { done, total } });
}
