import { randomUUID } from 'crypto';

export type DebugState = 'starting' | 'running' | 'stopped' | 'stopping' | 'terminated' | 'failed';
export type DebugAccess = 'granted' | 'denied';
export interface DebugThread { threadId: number; name?: string; stopId?: string; reason?: string }
export interface DebugSessionSnapshot { debugId: string; state: DebugState; revision: number; threads: DebugThread[]; access: DebugAccess }
export interface DebugExecutionTransfer { seq: number; threadId?: number; all: boolean; stops: [number, string | undefined][]; allStoppedReason?: string }
export interface DebugStateTransfer { state: 'running' | 'stopped'; threads: DebugThread[]; allStoppedReason?: string; executing?: DebugExecutionTransfer[] }
export interface DebugReference { threadId: number; dapId: number }
interface ScopedReference extends DebugReference { stopId: string }
interface Mutation { signature: string; result: Promise<unknown> }
interface Execution { threadId?: number; all: boolean; stops: Map<number, string | undefined>; allStoppedReason?: string }
export class DebugStateError extends Error { constructor(readonly code: string, message: string) { super(message); } }

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}
function threadNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export class DebugSessionState {
  private state: DebugState = 'starting';
  private revision = 0;
  private access: DebugAccess = 'denied';
  private readonly threads = new Map<number, DebugThread>();
  private allStoppedReason?: string;
  private readonly frames = new Map<string, ScopedReference>();
  private readonly variables = new Map<string, ScopedReference>();
  private readonly listeners = new Set<() => void>();
  private readonly mutations = new Map<string, Mutation>();
  private readonly executing = new Map<number, Execution>();
  private tail: Promise<unknown> = Promise.resolve();

  constructor(readonly debugId: string, access: DebugAccess = 'denied') { this.access = access; }

  snapshot(): DebugSessionSnapshot {
    return { debugId: this.debugId, state: this.state, revision: this.revision, threads: [...this.threads.values()].map(thread => ({ ...thread })), access: this.access };
  }

  capture(): DebugStateTransfer {
    if (this.state !== 'running' && this.state !== 'stopped') {
      throw new DebugStateError('INVALID_STATE', 'Состояние сеанса нельзя передать');
    }
    return {
      state: this.state,
      threads: [...this.threads.values()].map(thread => ({ ...thread })),
      ...(this.allStoppedReason === undefined ? {} : { allStoppedReason: this.allStoppedReason }),
      ...(this.executing.size === 0 ? {} : {
        executing: [...this.executing].map(([seq, execution]) => ({
          seq,
          ...(execution.threadId === undefined ? {} : { threadId: execution.threadId }),
          all: execution.all,
          stops: [...execution.stops].map(([threadId, reason]) => [threadId, reason] as [number, string | undefined]),
          ...(execution.allStoppedReason === undefined ? {} : { allStoppedReason: execution.allStoppedReason }),
        })),
      }),
    };
  }

  restore(value: DebugStateTransfer): void {
    if (this.terminal) {
      throw new DebugStateError('INVALID_STATE', 'Завершённый сеанс нельзя восстановить');
    }
    this.state = value.state;
    this.allStoppedReason = value.allStoppedReason;
    this.threads.clear();
    for (const thread of value.threads) {
      this.threads.set(thread.threadId, { ...thread });
    }
    this.frames.clear();
    this.variables.clear();
    this.executing.clear();
    for (const entry of value.executing ?? []) {
      this.executing.set(entry.seq, {
        ...(entry.threadId === undefined ? {} : { threadId: entry.threadId }),
        all: entry.all,
        stops: new Map(entry.stops.map(([threadId, reason]) => [threadId, reason] as [number, string | undefined])),
        ...(entry.allStoppedReason === undefined ? {} : { allStoppedReason: entry.allStoppedReason }),
      });
    }
    this.touch();
  }

  private get terminal(): boolean { return this.state === 'terminated' || this.state === 'failed'; }

  observe(direction: 'request' | 'response', message: unknown): void {
    if (this.terminal) { return; }
    const packet = record(message);
    if (this.state === 'stopping') {
      if (direction === 'response' && packet.type === 'event' && (packet.event === 'terminated' || packet.event === 'exited')) { this.finish(); }
      return;
    }
    if (direction === 'request' && packet.type === 'request') {
      if (['continue', 'next', 'stepIn', 'stepOut'].includes(String(packet.command))) {
        const args = record(packet.arguments);
        const threadId = threadNumber(args.threadId);
        const all = args.singleThread !== true;
        const seq = threadNumber(packet.seq);
        const stopped = [...this.threads.values()].filter(thread => thread.stopId && (all || thread.threadId === threadId));
        const previous: Execution = { threadId, all, stops: new Map(stopped.map(thread => [thread.threadId, thread.reason])), allStoppedReason: this.allStoppedReason };
        this.resume(threadId, all);
        if (seq !== undefined) { this.executing.set(seq, previous); }
      }
      return;
    }
    if (direction !== 'response') { return; }
    if (packet.type === 'response') {
      const seq = threadNumber(packet.request_seq);
      if (seq !== undefined) {
        const execution = this.executing.get(seq);
        this.executing.delete(seq);
        if (execution && packet.success === false) { this.restoreStops(execution); }
      }
      return;
    }
    if (packet.type !== 'event') { return; }
    const body = record(packet.body);
    const id = threadNumber(body.threadId);
    switch (packet.event) {
      case 'stopped': this.stop(id, body.allThreadsStopped === true, typeof body.reason === 'string' ? body.reason : 'unknown'); break;
      case 'continued': {
        const all = body.allThreadsContinued !== false;
        const pending = [...this.executing.values()].some(entry => entry.all || all || entry.threadId === id);
        // В ответ на команду шага адаптер может прислать continued уже после
        // следующего stopped. Старую остановку сняли при отправке запроса.
        if (!pending) { this.resume(id, all); }
        break;
      }
      case 'thread':
        if (id !== undefined && body.reason === 'exited') {
          this.invalidate(id);
          this.threads.delete(id);
          this.recompute();
          this.touch();
        } else if (id !== undefined && body.reason === 'started' && !this.threads.has(id)) {
          this.threads.set(id, this.newThread(id));
          this.touch();
        }
        break;
      case 'terminated': case 'exited': this.finish(); break;
    }
  }

  private newThread(id: number, name?: string): DebugThread {
    return { threadId: id, name, ...(this.allStoppedReason === undefined ? {} : { stopId: randomUUID(), reason: this.allStoppedReason }) };
  }

  private stop(id: number | undefined, all: boolean, reason: string): void {
    if (id !== undefined && !this.threads.has(id)) { this.threads.set(id, this.newThread(id)); }
    if (all) { this.allStoppedReason = reason; }
    for (const thread of this.threads.values()) {
      if (all || thread.threadId === id) {
        this.invalidate(thread.threadId);
        thread.stopId = randomUUID();
        thread.reason = reason;
      }
    }
    this.state = 'stopped';
    this.touch();
  }

  private resume(id: number | undefined, all: boolean): void {
    this.allStoppedReason = undefined;
    for (const thread of this.threads.values()) {
      if (all || thread.threadId === id) {
        this.invalidate(thread.threadId);
        delete thread.stopId;
        delete thread.reason;
      }
    }
    this.recompute();
    this.touch();
  }

  private recompute(): void {
    if (this.state === 'starting' || this.state === 'running' || this.state === 'stopped') {
      this.state = [...this.threads.values()].some(thread => thread.stopId) || this.allStoppedReason !== undefined ? 'stopped' : 'running';
    }
  }

  private restoreStops(execution: Execution): void {
    if (!execution.stops.size && execution.allStoppedReason === undefined) { return; }
    this.allStoppedReason ??= execution.allStoppedReason;
    for (const thread of this.threads.values()) {
      if (execution.stops.has(thread.threadId)) {
        thread.stopId = randomUUID();
        thread.reason = execution.stops.get(thread.threadId);
      }
    }
    this.recompute();
    this.touch();
  }

  private invalidate(id: number): void {
    for (const execution of this.executing.values()) {
      execution.stops.delete(id);
      execution.allStoppedReason = undefined;
    }
    for (const cache of [this.frames, this.variables]) {
      for (const [ref, value] of cache) { if (value.threadId === id) { cache.delete(ref); } }
    }
  }

  markRunning(): void { if (this.state === 'starting') { this.state = 'running'; this.touch(); } }
  markStopping(): void { if (!this.terminal && this.state !== 'stopping') { this.state = 'stopping'; this.clearStops(); this.touch(); } }
  finish(failed = false): void { if (!this.terminal) { this.state = failed ? 'failed' : 'terminated'; this.access = 'denied'; this.clearStops(); this.touch(); } }
  private clearStops(): void {
    this.allStoppedReason = undefined;
    this.frames.clear(); this.variables.clear(); this.executing.clear();
    for (const thread of this.threads.values()) { delete thread.stopId; delete thread.reason; }
  }
  setAccess(access: DebugAccess): void { if (this.access !== access && !this.terminal) { this.access = access; this.touch(); } }
  touch(): void { this.revision++; for (const listener of this.listeners) { listener(); } }

  async wait(afterRevision: number, timeoutMs: number, signal?: AbortSignal): Promise<{ snapshot: DebugSessionSnapshot; timedOut: boolean }> {
    if (signal?.aborted) { throw new DebugStateError('CANCELLED', 'Ожидание отменено'); }
    if (this.revision > afterRevision || this.terminal) { return { snapshot: this.snapshot(), timedOut: false }; }
    return new Promise((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); this.listeners.delete(changed); signal?.removeEventListener('abort', aborted); };
      const complete = (timedOut: boolean) => { cleanup(); resolve({ snapshot: this.snapshot(), timedOut }); };
      const changed = () => { if (this.revision > afterRevision || this.terminal) { complete(false); } };
      const aborted = () => { cleanup(); reject(new DebugStateError('CANCELLED', 'Ожидание отменено')); };
      const timer = setTimeout(() => complete(true), timeoutMs);
      this.listeners.add(changed);
      signal?.addEventListener('abort', aborted, { once: true });
    });
  }

  syncThreads(threads: readonly {id: number; name: string}[]): void {
    if (this.terminal || this.state === 'stopping') { return; }
    const ids = new Set(threads.map(thread => thread.id));
    let changed = false;
    for (const id of this.threads.keys()) {
      if (!ids.has(id)) { this.invalidate(id); this.threads.delete(id); changed = true; }
    }
    for (const thread of threads) {
      const previous = this.threads.get(thread.id);
      if (!previous) { this.threads.set(thread.id, this.newThread(thread.id, thread.name)); changed = true; }
      else if (previous.name !== thread.name) { previous.name = thread.name; changed = true; }
    }
    if (changed) { this.recompute(); this.touch(); }
  }

  requireStop(threadId: number, stopId: string): void {
    const current = this.threads.get(threadId)?.stopId;
    if (!current) { throw new DebugStateError('NOT_STOPPED', 'Поток не остановлен'); }
    if (current !== stopId) { throw new DebugStateError('STALE_STOP', 'Идентификатор остановки устарел'); }
  }
  frameRef(threadId: number, stopId: string, dapId: number): string {
    return this.createRef(this.frames, threadId, stopId, dapId);
  }
  variablesRef(threadId: number, stopId: string, dapId: number): string | undefined {
    this.requireStop(threadId, stopId);
    return dapId > 0 ? this.createRef(this.variables, threadId, stopId, dapId) : undefined;
  }
  private createRef(cache: Map<string, ScopedReference>, threadId: number, stopId: string, dapId: number): string {
    this.requireStop(threadId, stopId);
    const ref = randomUUID(); cache.set(ref, { threadId, stopId, dapId }); return ref;
  }
  resolveFrame(stopId: string, ref: string): DebugReference { return this.resolveRef(this.frames, stopId, ref); }
  resolveVariables(stopId: string, ref: string): DebugReference { return this.resolveRef(this.variables, stopId, ref); }
  private resolveRef(cache: Map<string, ScopedReference>, stopId: string, ref: string): DebugReference {
    const value = cache.get(ref);
    if (value?.stopId !== stopId) { throw new DebugStateError('STALE_STOP', 'Ссылка на остановку устарела'); }
    this.requireStop(value.threadId, stopId);
    return { threadId: value.threadId, dapId: value.dapId };
  }

  mutate<T>(requestId: string, signature: string, run: () => Promise<T>): Promise<T> {
    const previous = this.mutations.get(requestId);
    if (previous) {
      return previous.signature === signature ? previous.result as Promise<T> : Promise.reject(new DebugStateError('REQUEST_CONFLICT', 'requestId уже использован для другого запроса'));
    }
    if (this.mutations.size >= 1000) { return Promise.reject(new DebugStateError('REQUEST_LIMIT', 'Исчерпан лимит уникальных requestId для сеанса')); }
    const result = this.tail.then(run);
    this.tail = result.catch(() => undefined);
    this.mutations.set(requestId, { signature, result });
    return result;
  }
}
