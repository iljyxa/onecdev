import type { McpOperationGuard, McpStartResult, V8McpServerOptions } from './V8McpServer';
import { formatMcpConflictLog } from '../../infra/mcp/McpConflictPrompt';

export type McpConflictActionResult = 'force-restart' | 'change-port' | undefined;

type McpConflictResult = Extract<McpStartResult, { kind: 'conflict-foreign' | 'conflict-unknown' }>;

export interface McpWindowCoordinatorDeps {
  readonly getOptions: () => V8McpServerOptions;
  readonly isAutoStartEnabled: () => boolean;
  readonly isBindingAllowed: () => boolean;
  readonly bindingUnavailableReason: () => string | undefined;
  readonly startServer: (
    options: V8McpServerOptions,
    guard: McpOperationGuard
  ) => Promise<McpStartResult>;
  readonly forceRestartServer: (
    options: V8McpServerOptions,
    guard: McpOperationGuard
  ) => Promise<McpStartResult>;
  readonly stopServer: () => Promise<void>;
  readonly askConflictAction: (
    result: McpConflictResult,
    options: V8McpServerOptions,
    isCurrent: () => boolean
  ) => Promise<McpConflictActionResult>;
  readonly openSettings: () => Promise<void> | void;
  readonly isInteractive?: () => boolean;
  readonly log: (line: string) => void;
  readonly onStateChanged?: () => void;
}

/**
 * Оконный координатор встроенного MCP: сериализует start/stop/reuse/forceRestart,
 * смену настроек и топологии, хранит поколение разрешённой привязки и отсекает
 * устаревшие результаты после `await` (поздний bind, reuse, `/shutdown`, диалог).
 */
export class McpWindowCoordinator {
  private generation = 0;
  private blocked = false;
  private closed = false;
  private wanted = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: McpWindowCoordinatorDeps) {}

  requestStart(force = false): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }
    if (this.blocked) {
      this.deps.log('[mcp] Изменение топологии ещё не завершено — запуск отложен.');
      return Promise.resolve();
    }
    if (!force && !this.deps.isAutoStartEnabled()) {
      this.deps.log('[mcp] Автозапуск отключён настройкой onecdev.mcp.enabled');
      return Promise.resolve();
    }
    if (!this.deps.isBindingAllowed()) {
      this.deps.log(`[mcp] ${this.deps.bindingUnavailableReason() ?? 'Привязка к проекту недоступна.'}`);
      this.notify();
      return Promise.resolve();
    }
    this.wanted = true;
    const generation = this.generation;
    return this.enqueue(async () => {
      const guard = this.guardFor(generation);
      if (!guard.isCurrent()) {
        return;
      }
      await this.startWithConflicts(this.deps.getOptions(), guard);
    });
  }

  requestStop(): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }
    this.wanted = false;
    this.generation += 1;
    return this.enqueue(() => this.deps.stopServer());
  }

  requestSettingsChange(): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }
    this.generation += 1;
    const generation = this.generation;
    return this.enqueue(async () => {
      await this.deps.stopServer();
      this.wanted = this.deps.isAutoStartEnabled();
      if (this.closed || !this.wanted) {
        return;
      }
      if (!this.deps.isBindingAllowed()) {
        this.deps.log(`[mcp] ${this.deps.bindingUnavailableReason() ?? 'Привязка к проекту недоступна.'}`);
        return;
      }
      const guard = this.guardFor(generation);
      if (!guard.isCurrent()) {
        return;
      }
      await this.startWithConflicts(this.deps.getOptions(), guard);
    });
  }

  /** Синхронно блокирует вход с начала изменения топологии и гасит endpoint при запрете. */
  beginTopologyChange(shouldStop: boolean): void {
    if (this.closed) {
      return;
    }
    this.generation += 1;
    this.blocked = true;
    if (shouldStop) {
      void this.enqueue(() => this.deps.stopServer());
    }
  }

  endTopologyChange(allowed: boolean): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }
    const generation = this.generation;
    return this.enqueue(async () => {
      if (!allowed) {
        await this.deps.stopServer();
        this.blocked = false;
        return;
      }
      this.blocked = false;
      if (this.closed || !this.wanted || !this.deps.isBindingAllowed()) {
        return;
      }
      const guard = this.guardFor(generation);
      if (!guard.isCurrent()) {
        return;
      }
      await this.startWithConflicts(this.deps.getOptions(), guard);
    });
  }

  async deactivate(): Promise<void> {
    if (this.closed) {
      await this.queue;
      return;
    }
    this.closed = true;
    this.generation += 1;
    this.wanted = false;
    await this.enqueue(() => this.deps.stopServer());
    await this.queue;
  }

  private guardFor(generation: number): McpOperationGuard {
    return {
      isCurrent: () => !this.closed
        && !this.blocked
        && this.generation === generation
        && this.deps.isBindingAllowed(),
    };
  }

  private async startWithConflicts(
    options: V8McpServerOptions,
    guard: McpOperationGuard
  ): Promise<void> {
    let result = await this.deps.startServer(options, guard);
    for (;;) {
      if (result.kind === 'started' || result.kind === 'reuse' || result.kind === 'stale') {
        return;
      }
      if (!guard.isCurrent()) {
        return;
      }
      this.deps.log(formatMcpConflictLog(result, options.port));
      if (!(this.deps.isInteractive?.() ?? true)) {
        // В тестовом/автоматизированном запуске не ждём клика в модальном
        // диалоге: конфликт остаётся в getStatus().conflict и журнале.
        return;
      }
      const action = await this.deps.askConflictAction(result, options, guard.isCurrent);
      if (!guard.isCurrent()) {
        return;
      }
      if (action === 'force-restart') {
        result = await this.deps.forceRestartServer(options, guard);
        continue;
      }
      if (action === 'change-port') {
        await this.deps.openSettings();
      }
      return;
    }
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const run = this.queue.then(async () => {
      try {
        await operation();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.deps.log(`[mcp][error] ${message}`);
      } finally {
        this.notify();
      }
    });
    this.queue = run;
    return run;
  }

  private notify(): void {
    this.deps.onStateChanged?.();
  }
}
