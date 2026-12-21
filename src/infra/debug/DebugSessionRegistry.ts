import { createHash } from 'crypto';
import * as path from 'path';
import type { DbTarget } from '../environment/DbLaunchContext';
import { pathKey } from '../fs/PathKey';
import { resolveFileDebugTarget } from './AdapterConfiguration';
import { acquireDebugTargetLease } from './DebugTargetLease';

export type DebugSessionState = 'preparing' | 'starting' | 'running' | 'closing' | 'closed';

export interface SessionLease {
  readonly id: string;
  readonly cwd: string;
  readonly state: DebugSessionState;
  /** Обработчик обязан дождаться прекращения своего процесса. */
  registerStop(stop: () => Promise<void>): void;
  markRunning(): void;
  /** Вызывается до запуска либо после подтверждённого прекращения процесса адаптера. */
  close(): Promise<void>;
}

class ActiveLease implements SessionLease {
  private status: DebugSessionState = 'preparing';
  private stop?: () => Promise<void>;
  private closing?: Promise<void>;
  private stopping?: Promise<void>;

  constructor(readonly id: string, readonly cwd: string, private readonly release: () => Promise<void>) {}

  get state(): DebugSessionState { return this.status; }

  registerStop(stop: () => Promise<void>): void {
    if (this.status !== 'preparing') { throw new Error('Сеанс уже начал запуск или завершение'); }
    this.stop = stop;
    this.status = 'starting';
  }

  markRunning(): void {
    if (this.status === 'starting') { this.status = 'running'; }
  }

  close(): Promise<void> {
    if (this.status === 'closed') { return Promise.resolve(); }
    if (!this.closing) {
      this.status = 'closing';
      this.closing = this.release().then(() => { this.status = 'closed'; }).catch((error: unknown) => {
        this.closing = undefined;
        throw error;
      });
    }
    return this.closing;
  }

  async requestStop(timeout: number): Promise<void> {
    if (!this.stop || this.closing) { await this.close(); return; }
    this.status = 'closing';
    this.stopping ??= Promise.resolve().then(this.stop).then(() => this.close()).catch(() => {
      this.stopping = undefined;
      throw new Error('Не удалось завершить процесс отладки');
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([this.stopping, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Время ожидания завершения отладки истекло')), timeout);
      })]);
    } finally { clearTimeout(timer); }
  }
}

interface RegistryEntry {
  promise: Promise<ActiveLease>;
  lease?: ActiveLease;
}

export class DebugSessionRegistry {
  private readonly entries = new Map<string, RegistryEntry>();
  private shuttingDown = false;

  constructor(
    private readonly root: string,
    private readonly stopTimeoutMs = 10000,
    private readonly acquireTargetLease = acquireDebugTargetLease,
  ) {}

  async acquire(id: string, target: DbTarget, signal: AbortSignal): Promise<SessionLease> {
    this.checkOpen(signal);
    if (!id || this.entries.has(id)) { throw new Error('Идентификатор сеанса уже используется или не задан'); }
    const entry: RegistryEntry = { promise: this.prepare(id, target, signal) };
    this.entries.set(id, entry);
    try {
      entry.lease = await entry.promise;
      this.checkOpen(signal);
      return entry.lease;
    } catch (error) {
      // После получения аренды владелец известен даже при отмене.
      // Ошибка освобождения оставляет запись для следующего closeAll.
      if (entry.lease) { await entry.lease.close(); }
      else { this.entries.delete(id); }
      throw error;
    }
  }

  get(id: string): SessionLease | undefined { return this.entries.get(id)?.lease; }

  async closeAll(): Promise<void> {
    this.shuttingDown = true;
    const results = await Promise.allSettled([...this.entries.values()].map(async ({ promise }) => {
      const lease = await promise.catch(() => undefined);
      await lease?.requestStop(this.stopTimeoutMs);
    }));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) { throw failed.reason; }
  }

  private checkOpen(signal: AbortSignal): void {
    if (signal.aborted) { throw new Error('Подготовка сеанса отладки отменена'); }
    if (this.shuttingDown) { throw new Error('Реестр сеансов отладки закрыт'); }
  }

  private async prepare(id: string, target: DbTarget, signal: AbortSignal): Promise<ActiveLease> {
    const directory = await resolveFileDebugTarget(target);
    this.checkOpen(signal);
    const key = createHash('sha256').update(pathKey(directory)).digest('hex');
    const lock = await this.acquireTargetLease(path.resolve(this.root), key);
    return new ActiveLease(id, lock.cwd, async () => {
      await lock.release();
      this.entries.delete(id);
    });
  }
}
