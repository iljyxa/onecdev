import { createHash } from 'crypto';
import { searchJiraIssues, type JiraIssue, type JiraSource } from './JiraIssueSearch';

interface CachedIssues {
  revision: string;
  issues: readonly JiraIssue[];
  fetchedAt: number;
}

export type JiraIssueSnapshot = CachedIssues & {
  lastKey?: string;
} & ({ status: 'fresh' } | { status: 'stale'; reason: string });

export interface JiraIssueState {
  get<T>(key: string, fallback: T): T;
  update(key: string, value: unknown): Thenable<void>;
}

interface PendingSearch {
  revision: string;
  controller: AbortController;
  promise: Promise<CachedIssues>;
}

type ReadToken = (source: JiraSource) => PromiseLike<string | undefined>;

interface RefreshTiming {
  now: () => number;
  intervalMs: number;
}

const DEFAULT_REFRESH_TIMING: RefreshTiming = { now: Date.now, intervalMs: 60_000 };

function waitForSearch<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('Выбор задачи Jira отменён'));
    signal.addEventListener('abort', onAbort, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export class JiraIssueService {
  private sources = new Map<string, JiraSource>();
  private readonly cache = new Map<string, CachedIssues>();
  private readonly last = new Map<string, string>();
  private readonly pending = new Map<string, PendingSearch>();
  private lastActivity: number;
  private disposed = false;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly readToken: ReadToken,
    private readonly state?: JiraIssueState,
    private readonly search = searchJiraIssues,
    private readonly refreshTiming = DEFAULT_REFRESH_TIMING,
  ) {
    this.lastActivity = refreshTiming.now();
    this.timer = setInterval(() => this.refreshInBackground(), refreshTiming.intervalMs);
    this.timer.unref();
  }

  setSources(sources: readonly JiraSource[]): void {
    const next = new Map(sources.map(source => {
      const current = this.sources.get(source.id);
      return [source.id, current && JSON.stringify(current) === JSON.stringify(source) ? current : source] as const;
    }));
    for (const [id, source] of this.sources) {
      if (JSON.stringify(source) !== JSON.stringify(next.get(id))) {
        this.invalidateSearch(id);
      }
    }
    this.sources = next;
  }

  credentialsChanged(sourceId: string): void {
    const source = this.sources.get(sourceId);
    if (source) {
      // Сменить ссылку, чтобы запрос, ожидающий чтения старого токена, тоже завершился.
      this.sources.set(sourceId, { ...source });
      this.invalidateSearch(sourceId);
    }
  }

  list(sourceId: string, options: { force: boolean; signal: AbortSignal }): Promise<JiraIssueSnapshot> {
    this.lastActivity = this.refreshTiming.now();
    return this.load(sourceId, options);
  }

  async rememberIssue(sourceId: string, key: string): Promise<void> {
    this.last.set(sourceId, key);
    await this.state?.update('bslTemplates.jira.last.' + sourceId, key);
  }

  dispose(): void {
    this.disposed = true;
    clearInterval(this.timer);
    for (const pending of this.pending.values()) {
      pending.controller.abort();
    }
    this.pending.clear();
  }

  private isCurrent(source: JiraSource): boolean {
    return !this.disposed && this.sources.get(source.id) === source;
  }

  private invalidateSearch(sourceId: string): void {
    this.pending.get(sourceId)?.controller.abort();
    this.pending.delete(sourceId);
    this.cache.delete(sourceId);
  }

  private async load(sourceId: string, options: { force: boolean; signal: AbortSignal }): Promise<JiraIssueSnapshot> {
    options.signal.throwIfAborted();
    if (this.disposed) {
      throw new Error('Сервис Jira остановлен');
    }
    const source = this.sources.get(sourceId);
    if (!source) {
      throw new Error('Настройте источник Jira для этого шаблона');
    }
    const token = await this.readToken(source);
    options.signal.throwIfAborted();
    if (!this.isCurrent(source)) {
      throw new Error('Настройки Jira изменились');
    }
    if (!token) {
      throw new Error('Укажите токен источника Jira');
    }

    const revision = createHash('sha256').update(JSON.stringify(source)).update('\0').update(token).digest('hex');
    const lastKey = this.last.get(sourceId) ?? this.state?.get<string | undefined>('bslTemplates.jira.last.' + sourceId, undefined);
    const cacheKey = 'bslTemplates.jira.cache.' + sourceId;
    const saved = this.cache.get(sourceId) ?? this.state?.get<CachedIssues | undefined>(cacheKey, undefined);
    const cached = source.ttlMinutes !== 0 && saved?.revision === revision ? saved : undefined;
    if (!options.force && cached && (source.ttlMinutes < 0 || this.refreshTiming.now() - cached.fetchedAt < source.ttlMinutes * 60_000)) {
      return { ...cached, status: 'fresh', lastKey };
    }

    try {
      const current = this.pending.get(sourceId);
      const pending = current?.revision === revision ? current : this.start(source, token, revision, cacheKey);
      const result = await waitForSearch(pending.promise, options.signal);
      return { ...result, status: 'fresh', lastKey };
    } catch (error) {
      options.signal.throwIfAborted();
      if (!cached || !this.isCurrent(source)) {
        throw error;
      }
      return { ...cached, status: 'stale', reason: error instanceof Error ? error.message : 'Ошибка Jira', lastKey };
    }
  }

  private start(source: JiraSource, token: string, revision: string, cacheKey: string): PendingSearch {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error('Истёк таймаут запроса Jira')), source.timeoutSeconds * 1000);
    this.pending.get(source.id)?.controller.abort();
    const promise = this.search(source, token, controller.signal).then(async issues => {
      controller.signal.throwIfAborted();
      const entry = { revision, issues, fetchedAt: this.refreshTiming.now() };
      if (source.ttlMinutes !== 0) {
        this.cache.set(source.id, entry);
        await this.state?.update(cacheKey, entry);
      }
      return entry;
    }).finally(() => {
      clearTimeout(timeout);
      if (this.pending.get(source.id)?.controller === controller) {
        this.pending.delete(source.id);
      }
    });
    const pending = { revision, controller, promise };
    this.pending.set(source.id, pending);
    return pending;
  }

  private refreshInBackground(): void {
    if (this.refreshTiming.now() - this.lastActivity > 60 * 60_000) {
      return;
    }
    for (const source of this.sources.values()) {
      if (source.autoRefresh && source.ttlMinutes > 0) {
        void this.load(source.id, { force: false, signal: new AbortController().signal }).catch(() => undefined);
      }
    }
  }
}
