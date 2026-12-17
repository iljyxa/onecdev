import type { OperationProgress, ReportProgress } from '../../domain/OperationProgress';
import type { CommandServices } from './_shared';
import { beginConfigurationOperationStatus, endConfigurationOperationStatus, updateConfigurationOperationStatus } from './ext/ExtensionCommandRunner';

export interface ProgressClock {
  now(): number;
  every(intervalMs: number, tick: () => void): () => void;
}

const systemClock: ProgressClock = {
  now: Date.now,
  every(intervalMs, tick) {
    const timer = setInterval(tick, intervalMs);
    return () => clearInterval(timer);
  },
};

export function formatOperationProgress(event: OperationProgress, elapsedMs: number): string {
  const { target, targets, step, steps, phase, files, percent } = event;
  const parts: string[] = [];
  if (target && targets?.total !== undefined && targets.done < targets.total) {
    parts.push(`${target} (${String(targets.done + 1)} из ${String(targets.total)})`);
  } else {
    if (target) { parts.push(target); }
    if (targets) {
      parts.push(`Выполнено ${String(targets.done)}` + (targets.total === undefined ? '' : ` из ${String(targets.total)}`));
    }
  }
  parts.push(`шаг ${String(step)} из ${String(steps)}`, phase);
  if (files) {
    parts.push(`файлов ${String(files.done)}` + (files.total === undefined ? '' : ` из ${String(files.total)}`));
  }
  if (percent !== undefined) {
    parts.push(`${String(percent)}%`);
  } else if (files?.total === undefined) {
    parts.push(`${String(Math.floor(elapsedMs / 1000))} с`);
  }
  return parts.join(' · ');
}

// Строка состояния и сообщение над деревом общие для всех команд окна.
type ProgressOwner = 'operation' | 'refresh' | 'locks';
let current: { owner: ProgressOwner; dispose(): void } | undefined;

export function startOperationProgress(
  services: Pick<CommandServices, 'setTreeProcessingState'>,
  clock: ProgressClock = systemClock,
  owner: ProgressOwner = 'operation'
): { readonly visible: boolean; report: ReportProgress; dispose(): void } {
  // Сверка и ручной refresh могут стартовать даже при занятом guard.
  if (current && owner !== 'operation' && current.owner !== owner) {
    return { visible: false, report: () => undefined, dispose: () => undefined };
  }
  current?.dispose();
  const started = clock.now();
  let phaseStarted = started;
  let latest: OperationProgress | undefined;
  let shown: string | undefined;
  const stop = clock.every(100, () => {
    const now = clock.now();
    if (!latest || now - started < 300) { return; }
    const title = latest.operation;
    const message = formatOperationProgress(latest, now - phaseStarted);
    const key = title + '\n' + message;
    if (shown === key) { return; }
    const publish = shown === undefined ? beginConfigurationOperationStatus : updateConfigurationOperationStatus;
    shown = key;
    publish(title, message);
    services.setTreeProcessingState({ active: true, title, message });
  });

  function dispose(): void {
    if (current?.dispose !== dispose) { return; }
    current = undefined;
    stop();
    if (shown !== undefined) {
      endConfigurationOperationStatus(undefined, undefined, true);
      services.setTreeProcessingState({ active: false });
    }
  }

  current = { owner, dispose };
  return {
    get visible() { return current?.dispose === dispose && shown !== undefined; },
    report(event) {
      if (current?.dispose !== dispose) { return; }
      if (latest?.operation !== event.operation || latest.target !== event.target ||
          latest.step !== event.step || latest.phase !== event.phase || latest.targets?.done !== event.targets?.done) {
        phaseStarted = clock.now();
      }
      latest = event;
    },
    dispose,
  };
}

export async function refreshWithProgress(
  services: Pick<CommandServices, 'reloadEntries' | 'setTreeProcessingState'>,
  clock: ProgressClock = systemClock
): Promise<void> {
  const progress = startOperationProgress(services, clock, 'refresh');
  try {
    await services.reloadEntries(progress.report);
  } finally {
    progress.dispose();
  }
}
