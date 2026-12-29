import type { ChildProcess } from 'child_process';

export type ProcessProbe = (pid: number, signal: number) => void;

function defaultProbe(pid: number, signal: number): void {
  process.kill(pid, signal);
}

/**
 * Проверяет жизнь процесса адаптера. На Windows процесс проверяется по PID,
 * на POSIX — вся группа: после выхода адаптера клиент 1С может остаться
 * открытым для сохранения данных и удерживает аренду до штатного закрытия.
 */
export function isProcessTreeAlive(pid: number, platform: NodeJS.Platform = process.platform, probe: ProcessProbe = defaultProbe): boolean {
  if (!(pid > 0)) { return false; }
  const target = platform === 'win32' ? pid : -pid;
  try {
    probe(target, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export interface WaitProcessTreeOptions {
  platform?: NodeJS.Platform;
  probe?: ProcessProbe;
  intervalMs?: number;
}

/**
 * Ждёт прекращения процесса/группы адаптера, опрашивая его через интервал.
 * Вынесено из UI-адаптера, чтобы ветка ожидания проверялась детерминированно на любой ОС.
 */
export async function waitProcessTreeExit(pid: number | undefined, options: WaitProcessTreeOptions = {}): Promise<void> {
  const { platform = process.platform, probe = defaultProbe, intervalMs = 200 } = options;
  if (!pid) { return; }
  while (isProcessTreeAlive(pid, platform, probe)) {
    await new Promise<void>(resolve => { const timer = setTimeout(resolve, intervalMs); timer.unref(); });
  }
}

/** Завершает только процесс адаптера; дерево 1cv8c/dbgs в продукте не убивается. */
export function terminateAdapterProcess(child: Pick<ChildProcess, 'pid' | 'kill'>, platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32') {
    child.kill();
  } else {
    child.kill('SIGTERM');
  }
}
