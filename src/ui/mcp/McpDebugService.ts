import * as vscode from 'vscode';
import { randomUUID } from 'crypto';
import { readDbLaunchContext } from '../../infra/environment/DbLaunchContext';
import { buildAdapterConfiguration } from '../../infra/debug/AdapterConfiguration';
import { selectAdapterAsset, type AdapterAsset } from '../../infra/debug/AdapterManifest';
import { resolveDebugSources, type DebugSources } from '../../infra/debug/DebugSources';
import { DebugSessionState, DebugStateError } from '../../infra/debug/DebugSessionState';
import type { DebugSessionController } from '../debug/DebugSessionController';
import { DebugProtocolClient } from '../debug/DebugProtocolClient';
import { DebugBreakpoints } from '../debug/DebugBreakpoints';
import { McpDebugSources, McpDebugSourceError } from './McpDebugSources';
import type { McpMetadataPathService } from './McpMetadataPathService';
import type { McpCommandServices } from './registration/McpRegistrationDeps';
import { McpDebugError, type DebugToolArguments, type DebugToolOperations } from './registration/McpDebugTools';

interface OwnedSession {
  state: DebugSessionState;
  sources: DebugSources;
  session?: vscode.DebugSession;
  started: boolean;
  accessRequested: boolean;
  cancelled: boolean;
  abort: AbortController;
}

const MAX_SESSIONS = 32;
const MAX_REQUESTS = 1000;
const EXECUTION = new Set(['next', 'stepIn', 'stepOut', 'continue']);
const SENSITIVE = /password|passwd|secret|token|credential|api.?key|парол|секрет|токен|ключ.?доступа/i;

interface DebugServiceRuntime {
  asset: () => AdapterAsset | undefined;
  askAccess: () => Thenable<string | undefined>;
  isTrusted: () => boolean;
  onTerminate: vscode.Event<vscode.DebugSession>;
}

const DEFAULT_RUNTIME: DebugServiceRuntime = {
  asset: () => selectAdapterAsset(process.platform, process.arch),
  askAccess: () => vscode.window.showWarningMessage('Разрешить MCP-агенту читать значения переменных этой отладки?', 'Разрешить', 'Отказать'),
  isTrusted: () => vscode.workspace.isTrusted,
  onTerminate: vscode.debug.onDidTerminateDebugSession,
};

/** Один экземпляр на транспорт MCP. Чужие идентификаторы никогда не разрешаются. */
export class McpDebugService implements DebugToolOperations {
  private readonly owned = new Map<string, OwnedSession>();
  private readonly bySession = new Map<string, OwnedSession>();
  private readonly requests = new Map<string, { signature: string; result: Promise<unknown> }>();
  private startCount = 0;
  private readonly sources: McpDebugSources;
  private readonly points = new DebugBreakpoints(id => this.owned.get(id)?.state.touch());
  private readonly subscriptions: vscode.Disposable[];
  private closed = false;
  private closing?: Promise<void>;

  constructor(private readonly controller: Pick<DebugSessionController, 'start' | 'stop' | 'hasSourceChanged' | 'onDidProtocolMessage'>,
    private readonly services: Pick<McpCommandServices, 'treeProvider' | 'workspaceFolder' | 'getChangedConfigurations' | 'projectSecretStorage'>, paths: McpMetadataPathService,
    private readonly runtime: DebugServiceRuntime = DEFAULT_RUNTIME) {
    this.sources = new McpDebugSources(paths);
    this.subscriptions = [controller.onDidProtocolMessage(({ session, direction, message }) => {
      if (direction === 'response') { this.bySession.get(session.id)?.state.observe(direction, message); }
    }), this.runtime.onTerminate(session => {
      const owned = this.bySession.get(session.id);
      if (owned) { this.finish(owned); }
    })];
  }

  async capabilities(args: DebugToolArguments<'capabilities'>): Promise<unknown> {
    this.trusted();
    const supported = this.runtime.asset();
    await this.context(args.configuration);
    return { modes: supported ? ['launch'] : [], attach: false, handoff: false, adapterAvailable: Boolean(supported), offlineImportRequired: Boolean(supported && !supported.url), nextActions: supported ? ['start'] : [] };
  }

  start(args: DebugToolArguments<'start'>): Promise<unknown> {
    this.trusted();
    return this.reserve('start', args, () => {
      if (this.startCount >= MAX_SESSIONS) { throw new McpDebugError('TARGET_BUSY', 'Достигнут предел запросов запуска для подключения'); }
      this.startCount++;
      return this.safe(() => this.prepareStart(args));
    });
  }

  private reserve<T>(operation: string, args: { requestId: string }, run: () => Promise<T>): Promise<T> {
    const signature = JSON.stringify([operation, args]);
    const existing = this.requests.get(args.requestId);
    if (existing) {
      if (existing.signature !== signature) { throw new McpDebugError('REQUEST_CONFLICT', 'requestId уже использован для другого запроса'); }
      return existing.result as Promise<T>;
    }
    if (this.requests.size >= MAX_REQUESTS) { throw new McpDebugError('REQUEST_LIMIT', 'Исчерпан лимит уникальных requestId для подключения'); }
    const result = Promise.resolve().then(run);
    this.requests.set(args.requestId, { signature, result });
    return result;
  }

  private async prepareStart(args: DebugToolArguments<'start'>): Promise<unknown> {
    if (args.mode !== 'launch' || args.targetId) { throw new McpDebugError('UNSUPPORTED', 'Подключение к существующему предмету отладки пока недоступно'); }
    if (!this.runtime.asset()) { throw new McpDebugError('UNSUPPORTED', 'Нет проверенного адаптера для этой платформы'); }
    const sources = await this.context(args.configuration);
    const groups = args.breakpoints ?? [];
    if (groups.reduce((sum, group) => sum + group.lines.length, 0) > 100) { throw new McpDebugError('INVALID_BREAKPOINTS', 'Допускается не более 100 точек'); }
    const locations = await Promise.all(groups.map(group => this.sources.resolve(group.configuration, group.path, group.lines, sources)));
    if (new Set(locations.map(location => location.file)).size !== locations.length) { throw new McpDebugError('INVALID_BREAKPOINTS', 'Повторяющиеся группы точек одного модуля'); }
    if (this.closed) { throw new McpDebugError('NOT_FOUND', 'Подключение завершено'); }
    const debugId = randomUUID();
    const owned: OwnedSession = { state: new DebugSessionState(debugId), sources, started: false, accessRequested: false, cancelled: false, abort: new AbortController() };
    this.owned.set(debugId, owned);
    for (const location of locations) { this.points.replace(debugId, location); }
    void this.runStart(owned);
    return this.snapshot(owned);
  }

  private async context(configuration: string): Promise<DebugSources> {
    try {
      const overview = await this.sources.configuration(configuration);
      if (overview.kind !== 'cf') { throw new McpDebugError('AMBIGUOUS_TARGET', 'Выберите основную конфигурацию CF для запуска'); }
      const sources = await resolveDebugSources(this.services.treeProvider.getEntries(), undefined, overview.rootPath);
      const context = await readDbLaunchContext(this.services.workspaceFolder.uri.fsPath);
      if (!context) { throw new McpDebugError('AMBIGUOUS_TARGET', 'Настройте подключение к файловой базе в VS Code'); }
      await buildAdapterConfiguration(context, sources);
      if (this.services.getChangedConfigurations().length) { throw new McpDebugError('SOURCE_CHANGED', 'Перед отладкой проверьте соответствие исходников базе и синхронизируйте изменения'); }
      return sources;
    } catch (error) {
      if (error instanceof McpDebugError) { throw error; }
      throw new McpDebugError('AMBIGUOUS_TARGET', 'Не удалось однозначно определить конфигурацию, исходники и файловую базу');
    }
  }

  private async runStart(owned: OwnedSession): Promise<void> {
    try {
      const session = await this.controller.start({ cfRoot: owned.sources.cfRoot, interactive: false,
        onSession: current => { owned.session = current; this.bySession.set(current.id, owned); },
        breakpoints: send => this.points.bind(owned.state.debugId, send), signal: owned.abort.signal,
        onRequest: message => this.observeRequest(owned, message),
      });
      if (!session) { this.finish(owned, !owned.cancelled); return; }
      if (owned.cancelled) { await this.controller.stop(session); this.finish(owned); }
      else { owned.started = true; owned.state.markRunning(); }
    } catch { this.finish(owned, !owned.cancelled); }
  }

  private observeRequest(owned: OwnedSession, message: unknown): boolean {
    if (this.closed) { return true; }
    const packet = message as { type?: string; command?: string; arguments?: { threadId?: number; __onecdevStopId?: string } };
    if (packet.type === 'request' && packet.command && EXECUTION.has(packet.command)) {
      const args = packet.arguments;
      if (typeof args?.threadId !== 'number') { return false; }
      const stopId = args.__onecdevStopId ?? owned.state.snapshot().threads.find(thread => thread.threadId === args.threadId)?.stopId;
      if (!stopId) { return false; }
      try { owned.state.requireStop(args.threadId, stopId); } catch { return false; }
    }
    owned.state.observe('request', message);
    return true;
  }

  targets(args: DebugToolArguments<'targets'>): never { this.get(args.debugId); throw new McpDebugError('UNSUPPORTED', 'Подключение к предмету отладки не поддерживается'); }
  select_target(args: DebugToolArguments<'select_target'>): never { this.get(args.debugId); throw new McpDebugError('UNSUPPORTED', 'Подключение к предмету отладки не поддерживается'); }

  status(args: DebugToolArguments<'status'>): unknown {
    return args.debugId ? this.snapshot(this.get(args.debugId)) : { sessions: [...this.owned.values()].map(owned => this.snapshot(owned)) };
  }

  async wait(args: DebugToolArguments<'wait'>, signal: AbortSignal): Promise<unknown> {
    const owned = this.get(args.debugId);
    const waited = await this.safe(() => owned.state.wait(args.afterRevision, args.timeoutMs ?? 5000, signal));
    return { ...this.snapshot(owned), timedOut: waited.timedOut };
  }

  async set_breakpoints(args: DebugToolArguments<'set_breakpoints'>): Promise<unknown> {
    const owned = this.get(args.debugId);
    return this.mutate(owned, 'set_breakpoints', args, async () => {
      this.requireActive(owned);
      const location = await this.sources.resolve(args.configuration, args.path, args.lines, owned.sources);
      this.points.replace(args.debugId, location);
      return this.snapshot(owned);
    });
  }

  async threads(args: DebugToolArguments<'threads'>): Promise<unknown> {
    const owned = this.get(args.debugId);
    const revision = owned.state.snapshot().revision;
    const threads = await this.client(owned).threads();
    if (owned.state.snapshot().revision === revision) { owned.state.syncThreads(threads); }
    return this.snapshot(owned);
  }

  async stack(args: DebugToolArguments<'stack'>): Promise<unknown> {
    const owned = this.get(args.debugId);
    return this.safe(async () => {
      owned.state.requireStop(args.threadId, args.stopId);
      const offset = args.offset ?? 0;
      const limit = args.limit ?? 50;
      const allFrames = await this.client(owned).stack(args.threadId);
      const frames = allFrames.slice(offset, offset + limit + 1);
      const items = await Promise.all(frames.slice(0, limit).map(async frame => ({
        frameRef: owned.state.frameRef(args.threadId, args.stopId, frame.id), name: frame.name.slice(0, 512), line: frame.line, column: frame.column,
        ...(frame.source?.path ? await this.sources.map(frame.source.path, owned.sources) ?? { unmapped: true } : { unmapped: true }),
      })));
      owned.state.requireStop(args.threadId, args.stopId);
      return { ...this.snapshot(owned), frames: items, nextOffset: frames.length > limit ? offset + limit : undefined };
    });
  }

  async scopes(args: DebugToolArguments<'scopes'>): Promise<unknown> {
    const owned = this.get(args.debugId);
    return this.safe(async () => {
      const ref = owned.state.resolveFrame(args.stopId, args.frameRef);
      const values = await this.client(owned).scopes(ref.dapId);
      owned.state.requireStop(ref.threadId, args.stopId);
      return { ...this.snapshot(owned), scopes: values.slice(0, 50).map(scope => ({ name: scope.name.slice(0, 512), expensive: scope.expensive, variablesRef: owned.state.variablesRef(ref.threadId, args.stopId, scope.variablesReference) })) };
    });
  }

  async variables(args: DebugToolArguments<'variables'>): Promise<unknown> {
    const owned = this.get(args.debugId);
    return this.safe(async () => {
      const ref = owned.state.resolveVariables(args.stopId, args.variablesRef);
      this.requestAccess(owned);
      const offset = args.offset ?? 0;
      const limit = args.limit ?? 50;
      const values = (await this.client(owned).variables(ref.dapId)).slice(offset, offset + limit + 1);
      const granted = owned.state.snapshot().access === 'granted';
      const password = granted ? await this.services.projectSecretStorage.getDbPassword() : undefined;
      owned.state.requireStop(ref.threadId, args.stopId);
      const access = owned.state.snapshot().access;
      const reveal = granted && access === 'granted';
      return { ...this.snapshot(owned), variables: values.slice(0, limit).map(variable => {
        const masked = !reveal || SENSITIVE.test(variable.name) || Boolean(password && variable.value.includes(password));
        return { name: variable.name.slice(0, 512), type: variable.type?.slice(0, 200), masked, value: masked ? undefined : variable.value.slice(0, 512), truncated: !masked && variable.value.length > 512,
          variablesRef: (SENSITIVE.test(variable.name) || Boolean(password && variable.value.includes(password))) ? undefined : owned.state.variablesRef(ref.threadId, args.stopId, variable.variablesReference) };
      }), nextOffset: values.length > limit ? offset + limit : undefined };
    });
  }

  private requestAccess(owned: OwnedSession): void {
    if (owned.accessRequested || this.closed) { return; }
    owned.accessRequested = true;
    void this.runtime.askAccess().then(answer => {
      if (!this.closed && this.owned.has(owned.state.debugId)) { owned.state.setAccess(answer === 'Разрешить' ? 'granted' : 'denied'); }
    });
  }

  step(args: DebugToolArguments<'step'>): Promise<unknown> {
    const owned = this.get(args.debugId);
    return this.mutate(owned, 'step', args, async () => {
      owned.state.requireStop(args.threadId, args.stopId);
      await this.client(owned).step(args.threadId, args.kind, args.stopId);
      return this.snapshot(owned);
    });
  }

  continue(args: DebugToolArguments<'continue'>): Promise<unknown> {
    const owned = this.get(args.debugId);
    return this.mutate(owned, 'continue', args, async () => {
      owned.state.requireStop(args.threadId, args.stopId);
      if (args.scope !== 'all') { throw new McpDebugError('UNSUPPORTED', 'Адаптер поддерживает только продолжение всех потоков'); }
      await this.client(owned).continue(args.threadId, args.scope, args.stopId);
      return this.snapshot(owned);
    });
  }

  stop(args: DebugToolArguments<'stop'>): Promise<unknown> {
    const owned = this.get(args.debugId);
    return this.mutate(owned, 'stop', args, () => {
      if (['terminated', 'failed'].includes(owned.state.snapshot().state)) { return Promise.resolve(this.snapshot(owned)); }
      owned.cancelled = true;
      owned.abort.abort();
      owned.state.markStopping();
      if (owned.session) { void this.controller.stop(owned.session).then(() => this.finish(owned), () => this.finish(owned, true)); }
      return Promise.resolve(this.snapshot(owned));
    });
  }

  private mutate<T>(owned: OwnedSession, operation: string, args: { requestId: string }, run: () => Promise<T>): Promise<T> {
    return this.reserve(operation, args, () => this.safe(() => owned.state.mutate(args.requestId, JSON.stringify(args), run)));
  }

  private async safe<T>(run: () => Promise<T>): Promise<T> {
    try { return await run(); }
    catch (error) {
      if (error instanceof DebugStateError || error instanceof McpDebugSourceError) { throw new McpDebugError(error.code, error.message); }
      throw error;
    }
  }

  private get(id: string): OwnedSession {
    this.trusted();
    const owned = this.owned.get(id);
    if (!owned || this.closed) { throw new McpDebugError('NOT_FOUND', 'Сеанс отладки не найден'); }
    return owned;
  }

  private trusted(): void {
    if (!this.runtime.isTrusted()) { throw new McpDebugError('UNTRUSTED_WORKSPACE', 'Требуется доверенная рабочая папка'); }
  }

  private requireActive(owned: OwnedSession): void {
    if (['stopping', 'terminated', 'failed'].includes(owned.state.snapshot().state)) { throw new McpDebugError('ADAPTER_EXITED', 'Сеанс отладки завершён'); }
    if (owned.session && this.controller.hasSourceChanged(owned.session)) { throw new McpDebugError('SOURCE_CHANGED', 'Исходники изменились. Перезапустите отладку'); }
  }

  private client(owned: OwnedSession): DebugProtocolClient {
    this.requireActive(owned);
    if (!owned.session) { throw new McpDebugError('NOT_STOPPED', 'Сеанс ещё запускается', true); }
    return new DebugProtocolClient(owned.session);
  }

  private snapshot(owned: OwnedSession) {
    const snapshot = owned.state.snapshot();
    const nextActions = snapshot.state === 'stopped' ? ['stack', 'threads', 'step', 'continue', 'stop'] : snapshot.state === 'running' ? ['threads', 'wait', 'stop'] : snapshot.state === 'starting' ? ['wait', 'stop'] : snapshot.state === 'stopping' ? ['wait'] : [];
    return { ...snapshot, breakpoints: this.points.snapshot(snapshot.debugId), nextActions };
  }

  private finish(owned: OwnedSession, failed = false): void {
    owned.state.finish(failed);
    this.points.clear(owned.state.debugId);
    if (owned.session) { this.bySession.delete(owned.session.id); }
  }

  dispose(): Promise<void> {
    this.closing ??= this.close();
    return this.closing;
  }

  private async close(): Promise<void> {
    this.closed = true;
    for (const disposable of this.subscriptions) { disposable.dispose(); }
    const releases: Promise<void>[] = [];
    for (const owned of this.owned.values()) {
      owned.state.setAccess('denied');
      if (!owned.started) {
        owned.cancelled = true;
        owned.abort.abort();
        this.points.clear(owned.state.debugId);
      } else if (!['terminated', 'failed'].includes(owned.state.snapshot().state)) {
        releases.push(this.points.release(owned.state.debugId));
        void vscode.window.showInformationMessage('MCP-подключение закрыто. Запущенная отладка остаётся под управлением VS Code.');
      }
      owned.state.finish();
    }
    const results = await Promise.allSettled(releases);
    if (results.every(result => result.status === 'fulfilled')) { this.points.dispose(); }
    else { void vscode.window.showWarningMessage('Не удалось восстановить точки пользователя. Перезапустите отладку.'); }
    this.owned.clear(); this.bySession.clear(); this.requests.clear();
  }
}
