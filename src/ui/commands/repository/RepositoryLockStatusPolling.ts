import * as vscode from 'vscode';
import { buildRepositoryScopeKey } from '../../../infra/repository/RepositoryLockState';
import type { RepositoryLockStatusSyncResult } from '../../../infra/repository/RepositoryLockStatusService';
import type { RepositoryTarget } from '../../../infra/repository/RepositoryService';
import {
  listConnectedTargets,
  syncTargets,
  WINDOW_NOTIFIER,
  type RepositoryLockStatusServices,
} from './RepositoryLockStatusCommands';

const INTERVAL_MS = 30_000;
const MIN_FOCUS_INTERVAL_MS = 5_000;
const MAX_BACKOFF_MS = 300_000;

interface PollState {
  lastCompleted: number;
  failures: number;
}

export class RepositoryLockStatusPolling {
  private readonly states = new Map<string, PollState>();
  private running: Promise<void> | undefined;
  private disposed = false;

  constructor(
    private readonly services: RepositoryLockStatusServices,
    private readonly isTrusted: () => boolean,
    private readonly notify: (message: string) => void,
    private readonly now: () => number = Date.now,
  ) {}

  poll(focused = false): Promise<void> {
    if (this.disposed || !this.isTrusted()) {
      return Promise.resolve();
    }
    if (this.running) {
      return this.running;
    }
    const request = this.pollConnected(focused).finally(() => { this.running = undefined; });
    this.running = request;
    return request;
  }

  dispose(): void {
    this.disposed = true;
  }

  private async pollConnected(focused: boolean): Promise<void> {
    try {
      const targets = listConnectedTargets(this.services);
      const connected = new Set(targets.map(buildRepositoryScopeKey));
      for (const key of this.states.keys()) {
        if (!connected.has(key)) {
          this.states.delete(key);
        }
      }
      const due = targets.filter((target) => this.isDue(target, focused));
      await syncTargets(due, this.services, undefined, {
        observe: (target, result) => this.record(target, result),
        notify: this.notify,
        isActive: () => !this.disposed && this.isTrusted(),
      });
    } catch (error) {
      this.services.outputChannel.appendLine(`[repository][locks] автообновление статусов захватов не выполнено: ${String(error)}`);
    }
  }

  private isDue(target: RepositoryTarget, focused: boolean): boolean {
    const state = this.states.get(buildRepositoryScopeKey(target));
    if (!state) {
      return true;
    }
    const wait = state.failures > 0
      ? Math.min(MAX_BACKOFF_MS, INTERVAL_MS * 2 ** state.failures)
      : focused ? MIN_FOCUS_INTERVAL_MS : INTERVAL_MS;
    return this.now() - state.lastCompleted >= wait;
  }

  private record(target: RepositoryTarget, result: RepositoryLockStatusSyncResult): void {
    const key = buildRepositoryScopeKey(target);
    const previous = this.states.get(key);
    const failures = result.status === 'failed' ? (previous?.failures ?? 0) + 1 : 0;
    this.states.set(key, { lastCompleted: this.now(), failures });
  }
}

/* c8 ignore start -- привязка тестируемого опроса к жизненному циклу окна VS Code */
export function registerRepositoryLockStatusPolling(
  context: vscode.ExtensionContext,
  services: RepositoryLockStatusServices
): void {
  const polling = new RepositoryLockStatusPolling(services, () => vscode.workspace.isTrusted, WINDOW_NOTIFIER.warning);
  const timer = setInterval(() => { void polling.poll(); }, MIN_FOCUS_INTERVAL_MS);
  context.subscriptions.push(
    vscode.workspace.onDidGrantWorkspaceTrust(() => { void polling.poll(); }),
    vscode.window.onDidChangeWindowState(({ focused }) => { if (focused) { void polling.poll(true); } }),
    { dispose: () => {
      clearInterval(timer);
      polling.dispose();
      services.repositoryService.lockStatus.dispose();
    } },
  );
  void polling.poll();
}
/* c8 ignore stop */
