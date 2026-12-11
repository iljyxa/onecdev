import * as vscode from 'vscode';
import { buildRepositoryScopeKey } from '../../../infra/repository/RepositoryLockState';
import type { RepositoryLockStatusSyncResult } from '../../../infra/repository/RepositoryLockStatusService';
import type { CommandServices } from '../_shared';
import type { RepositoryTarget } from '../../../infra/repository/RepositoryService';
import {
  createLockStatusContinuation,
  listConnectedTargets,
  logLockStatusResult,
  syncTargets,
  WINDOW_NOTIFIER,
  type LockStatusContinuation,
  type RepositoryLockStatusServices,
} from './RepositoryLockStatusCommands';

const INTERVAL_MS = 30_000;
const MIN_FOCUS_INTERVAL_MS = 5_000;
const MAX_BACKOFF_MS = 300_000;

interface PollState {
  lastCompleted: number;
  failures: number;
  lastError?: string;
}

export class RepositoryLockStatusPolling {
  private readonly states = new Map<string, PollState>();
  private readonly syncSubscription: { dispose(): void };
  private focusPending = false;
  private running: Promise<void> | undefined;
  private disposed = false;
  private lastPassError: string | undefined;

  constructor(
    private readonly services: RepositoryLockStatusServices,
    private readonly isTrusted: () => boolean,
    private readonly notify: (message: string) => void,
    private readonly now: () => number = Date.now,
    private readonly continuation?: LockStatusContinuation,
  ) {
    this.syncSubscription = services.repositoryService.lockStatus.onDidSync((target) => {
      this.states.set(buildRepositoryScopeKey(target), { lastCompleted: this.now(), failures: 0 });
    });
  }

  poll(focused = false): Promise<void> {
    if (this.disposed || !this.isTrusted()) {
      return Promise.resolve();
    }
    if (this.running) {
      this.focusPending ||= focused;
      return this.running;
    }
    const request = this.runPasses(focused).finally(() => { this.running = undefined; });
    this.running = request;
    return request;
  }

  dispose(): void {
    this.disposed = true;
    this.syncSubscription.dispose();
  }

  private async runPasses(focused: boolean): Promise<void> {
    await this.pollConnected(focused);
    while (this.focusPending && !this.disposed && this.isTrusted()) {
      this.focusPending = false;
      await this.pollConnected(true);
    }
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
        observe: (target, result) => {
          if (result.status === 'failed') {
            this.recordFailure(target, result);
          }
        },
        notify: this.notify,
        continuation: this.continuation,
        isActive: () => !this.disposed && this.isTrusted(),
      });
      this.lastPassError = undefined;
    } catch (error) {
      const reason = String(error);
      if (reason !== this.lastPassError) {
        this.lastPassError = reason;
        this.services.outputChannel.appendLine(`[repository][locks] автообновление статусов захватов не выполнено: ${reason}`);
      }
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

  private recordFailure(target: RepositoryTarget, result: Extract<RepositoryLockStatusSyncResult, { status: 'failed' }>): void {
    const key = buildRepositoryScopeKey(target);
    const previous = this.states.get(key);
    const lastError = `${result.code}: ${result.reason}`;
    this.states.set(key, { lastCompleted: this.now(), failures: (previous?.failures ?? 0) + 1, lastError });
    if (lastError !== previous?.lastError) {
      logLockStatusResult(this.services, target, result);
    }
  }
}

/* c8 ignore start -- привязка тестируемого опроса к жизненному циклу окна VS Code */
export function registerRepositoryLockStatusPolling(
  context: vscode.ExtensionContext,
  services: CommandServices
): void {
  const polling = new RepositoryLockStatusPolling(
    services, () => vscode.workspace.isTrusted, WINDOW_NOTIFIER.warning, Date.now, createLockStatusContinuation(services)
  );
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
