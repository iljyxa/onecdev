import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as path from 'path';
import { randomUUID } from 'crypto';
import type { ConfigEntry } from '../../domain/Configuration';
import { readDbLaunchContext, type DbLaunchContext, type DbTarget } from '../../infra/environment/DbLaunchContext';
import type { InfoBaseRegistryService } from '../../infra/environment/InfoBaseRegistryService';
import { resolveV8ExecutablePath } from '../../infra/process/OnecPlatform';
import { isPathInsideRoot } from '../../infra/fs/PathKey';
import { DebugSourceError, resolveDebugSources, isDebugSourceFile, type DebugSources } from '../../infra/debug/DebugSources';
import { buildAdapterConfiguration, resolveDebugTarget, type AdapterConfiguration, type ResolvedDebugTarget } from '../../infra/debug/AdapterConfiguration';
import { probeDebugServer } from '../../infra/debug/DebugServerProbe';
import type { DebugSessionRegistry } from '../../infra/debug/DebugSessionRegistry';
import type { DebugAdapterService } from './DebugAdapterService';
import { DebugSessionState } from '../../infra/debug/DebugSessionState';
import { debugProfile, DEBUG_TYPE, isOwnLaunchProfile, LAUNCH_TOKEN, DebugConfigurationProvider } from './DebugConfigurationProvider';
import { DebugAdapterProcess, type DebugBreakpointFactory } from './DebugAdapterProcess';
import { DebugBreakpoints } from './DebugBreakpoints';
import { DebugHandoffCoordinator, type DebugHandoffHost, type ManualDebugSession } from './DebugHandoffCoordinator';

export interface DebugStartOptions {
  sourcePath?: string;
  cfRoot?: string;
  interactive?: boolean;
  onSession?: (session: vscode.DebugSession) => void;
  breakpoints?: DebugBreakpointFactory;
  signal?: AbortSignal;
  onRequest?: (message: unknown) => boolean;
}

interface PreparedLaunch {
  context: DbLaunchContext;
  sources: DebugSources;
  configuration: AdapterConfiguration;
  target: ResolvedDebugTarget;
}

interface PendingLaunch {
  options: DebugStartOptions;
  prepared?: PreparedLaunch;
  session?: vscode.DebugSession;
  timer?: NodeJS.Timeout;
}

export interface DebugProtocolObservation {
  session: vscode.DebugSession;
  direction: 'request' | 'response';
  message: unknown;
}

interface DebugControllerDeps {
  folder: vscode.WorkspaceFolder;
  entries: () => readonly ConfigEntry[];
  hasChanges: () => boolean;
  adapter: Pick<DebugAdapterService, 'ensure' | 'importArchive' | 'beginSession' | 'status'>;
  registry: DebugSessionRegistry;
  infoBases: InfoBaseRegistryService;
  probeServer?: typeof probeDebugServer;
}

const PENDING_TIMEOUT = 120000;

export class DebugSessionController implements vscode.DebugAdapterDescriptorFactory, vscode.DebugAdapterTrackerFactory {
  private readonly pending = new Map<string, PendingLaunch>();
  private readonly running = new Map<string, { sources: DebugSources; transport: DebugAdapterProcess; stopped: boolean; sourceChanged: boolean; interactive: boolean; endActivity: () => void }>();
  private readonly manual = new Map<string, ManualDebugSession>();
  private readonly observations = new vscode.EventEmitter<DebugProtocolObservation>();
  readonly onDidProtocolMessage = this.observations.event;
  private readonly provider = new DebugConfigurationProvider((folder, config, token) => this.resolve(folder, config, token));
  private readonly handoffCoordinator: DebugHandoffCoordinator;
  readonly handoff: DebugHandoffHost;

  constructor(private readonly deps: DebugControllerDeps) {
    this.handoffCoordinator = new DebugHandoffCoordinator(
      sessionId => this.getManualSession(sessionId),
      active => this.resolveManualSession(active),
    );
    this.handoff = this.handoffCoordinator;
  }

  getManualSession(sessionId: string): ManualDebugSession | undefined {
    return this.manual.get(sessionId);
  }

  resolveManualSession(active: vscode.DebugSession | undefined): ManualDebugSession | undefined {
    if (active) {
      return this.manual.get(active.id);
    }
    const sessions = [...this.manual.values()];
    return sessions.length === 1 ? sessions[0] : undefined;
  }

  currentHandoffAvailability(): 'none' | 'available' | 'granted' {
    return this.handoffCoordinator.currentHandoffAvailability();
  }

  handOffToAgent(): Promise<void> {
    return this.handoffCoordinator.handOffCurrent();
  }

  revokeHandoff(): Promise<void> {
    return this.handoffCoordinator.revokeCurrent();
  }

  register(scope: { readonly subscriptions: vscode.Disposable[] }): void {
    scope.subscriptions.push(
      vscode.debug.registerDebugConfigurationProvider(DEBUG_TYPE, this.provider),
      vscode.debug.registerDebugConfigurationProvider(DEBUG_TYPE, this.provider, vscode.DebugConfigurationProviderTriggerKind.Dynamic),
      vscode.debug.registerDebugAdapterDescriptorFactory(DEBUG_TYPE, this),
      vscode.debug.registerDebugAdapterTrackerFactory(DEBUG_TYPE, this),
    );
    this.registerEvents(scope);
  }

  /** Локальные подписки контроллера, не зависящие от регистрации фабрик VS Code. */
  registerEvents(scope: { readonly subscriptions: vscode.Disposable[] }): void {
    scope.subscriptions.push(
      vscode.workspace.onDidChangeTextDocument(event => {
        if (event.contentChanges.length && event.document.uri.scheme === 'file') { this.warnSourceChanged(event.document.uri.fsPath); }
      }),
      this.observations,
    );
  }

  resolveConfiguration(
    folder: vscode.WorkspaceFolder | undefined,
    config: vscode.DebugConfiguration,
    token: vscode.CancellationToken,
  ): Promise<vscode.DebugConfiguration | undefined> {
    return this.resolve(folder, config, token);
  }

  /** Состояние адаптера для MCP без сети и без запуска отладочных побочных эффектов. */
  adapterStatus() {
    return this.deps.adapter.status();
  }

  private trusted(folder: vscode.WorkspaceFolder | undefined): void {
    if (!vscode.workspace.isTrusted) { throw new Error('Для отладки требуется доверенная рабочая папка'); }
    if (folder?.uri.scheme !== 'file' || this.deps.folder.uri.toString() !== folder.uri.toString()) {
      throw new Error('Откройте нужную папку 1С в отдельном окне');
    }
    if (vscode.env.remoteName) { throw new Error('Отладка доступна только в локальном окне VS Code'); }
    const status = this.deps.adapter.status();
    if (!status.available) {
      throw new Error(status.custom
        ? 'Указанный файл адаптера отладки не найден'
        : `Сборка адаптера отладки для ${process.platform}-${process.arch} не поддерживается`);
    }
  }

  private addPending(options: DebugStartOptions): { id: string; pending: PendingLaunch } {
    const id = randomUUID();
    const pending = { options };
    this.pending.set(id, pending);
    return { id, pending };
  }

  private removePending(id: string): void {
    clearTimeout(this.pending.get(id)?.timer);
    this.pending.delete(id);
  }

  async start(options: DebugStartOptions = {}): Promise<vscode.DebugSession | undefined> {
    try { this.trusted(this.deps.folder); }
    catch (error) { this.reportError(error, options.interactive !== false); return undefined; }
    if (options.signal?.aborted) { return undefined; }
    const { id, pending } = this.addPending(options);
    try {
      const started = await vscode.debug.startDebugging(this.deps.folder, debugProfile(id), { suppressSaveBeforeStart: true });
      if (options.signal?.aborted && pending.session) { await this.stop(pending.session); return undefined; }
      return started ? pending.session : undefined;
    } finally { this.removePending(id); }
  }

  async stop(session: vscode.DebugSession): Promise<void> {
    const active = this.running.get(session.id);
    if (!active || session.type !== DEBUG_TYPE) { return; }
    await vscode.debug.stopDebugging(session);
    await active.transport.shutdown();
  }

  getSources(session: vscode.DebugSession): DebugSources | undefined { return this.running.get(session.id)?.sources; }

  hasSourceChanged(session: vscode.DebugSession): boolean { return this.running.get(session.id)?.sourceChanged ?? false; }

  async closeAll(): Promise<void> {
    for (const id of this.pending.keys()) { this.removePending(id); }
    this.handoffCoordinator.dispose();
    await this.deps.registry.closeAll();
  }

  async importAdapter(): Promise<void> {
    try {
      this.trusted(this.deps.folder);
      const selected = await vscode.window.showOpenDialog({ canSelectMany: false, filters: { ZIP: ['zip'] }, openLabel: 'Импортировать адаптер' });
      if (selected?.[0]?.scheme !== 'file') { return; }
      await this.importAdapterArchive(selected[0].fsPath);
      void vscode.window.showInformationMessage('Проверенный адаптер отладки импортирован');
    } catch (error) { this.reportError(error, true); }
  }

  async importAdapterArchive(archive: string): Promise<string> {
    this.trusted(this.deps.folder);
    return this.progress((signal, report) => this.deps.adapter.importArchive(archive, signal, report));
  }

  private async resolve(folder: vscode.WorkspaceFolder | undefined, config: vscode.DebugConfiguration, token: vscode.CancellationToken): Promise<vscode.DebugConfiguration | undefined> {
    const suppliedId = config[LAUNCH_TOKEN] as unknown;
    const cancelled = (signal?: AbortSignal) => token.isCancellationRequested || signal?.aborted === true;
    let id: string | undefined;
    let interactive = true;
    try {
      this.trusted(folder);
      if (!isOwnLaunchProfile(config)) { throw new Error('Профиль отладки содержит неподдерживаемые параметры'); }
      id = typeof suppliedId === 'string' ? suppliedId : this.addPending({}).id;
      const pending = this.pending.get(id);
      if (!pending) { throw new Error('Запрос запуска отладки устарел'); }
      interactive = pending.options.interactive !== false;
      if (cancelled(pending.options.signal)) { this.removePending(id); return undefined; }
      pending.prepared ??= await this.prepare(pending.options);
      if (!pending.prepared || cancelled(pending.options.signal) || this.pending.get(id) !== pending) { this.removePending(id); return undefined; }
      if (!pending.timer) {
        const launchId = id;
        pending.timer = setTimeout(() => this.removePending(launchId), PENDING_TIMEOUT);
        pending.timer.unref();
      }
      return debugProfile(id);
    } catch (error) {
      if (id) { this.removePending(id); }
      this.reportError(error, interactive);
      return undefined;
    }
  }

  private async prepare(options: DebugStartOptions): Promise<PreparedLaunch | undefined> {
    const interactive = options.interactive !== false;
    const active = interactive && !options.sourcePath ? vscode.window.activeTextEditor?.document : undefined;
    let source = options.sourcePath;
    if (active?.languageId === 'bsl') {
      if (active.uri.scheme !== 'file' || vscode.workspace.getWorkspaceFolder(active.uri)?.uri.toString() !== this.deps.folder.uri.toString()) {
        throw new Error('Активный BSL находится вне выбранной рабочей папки');
      }
      if (active.isDirty) {
        const answer = await vscode.window.showWarningMessage('Сохраните модуль перед отладкой', 'Сохранить');
        if (answer !== 'Сохранить' || !await active.save()) { return undefined; }
      }
      source = active.uri.fsPath;
    }
    if (source && vscode.workspace.getWorkspaceFolder(vscode.Uri.file(source))?.uri.toString() !== this.deps.folder.uri.toString()) {
      throw new Error('Модуль отладки находится вне выбранной рабочей папки');
    }
    const root = await fs.realpath(this.deps.folder.uri.fsPath);
    const entries = [];
    for (const entry of this.deps.entries()) {
      if (isInside(root, await fs.realpath(entry.rootPath))) { entries.push(entry); }
    }
    let sources: DebugSources;
    try { sources = await resolveDebugSources(entries, source, options.cfRoot); }
    catch (error) {
      if (!(error instanceof DebugSourceError) || !error.candidates.length || !interactive || options.cfRoot) { throw error; }
      const selected = await vscode.window.showQuickPick(error.candidates.map(item => ({ label: path.basename(item), description: item })), { title: 'Выберите конфигурацию для отладки' });
      if (!selected) { return undefined; }
      sources = await resolveDebugSources(entries, source, selected.description);
    }
    if (this.deps.hasChanges() && interactive) {
      const answer = await vscode.window.showWarningMessage('Есть изменения, которые ещё не загружены в базу. Перед отладкой убедитесь, что исходники соответствуют базе.', 'Продолжить', 'Обновить конфигурацию');
      if (answer === 'Обновить конфигурацию') { await vscode.commands.executeCommand('onecdev.updateChangedConfigurations'); return undefined; }
      if (answer !== 'Продолжить') { return undefined; }
    }
    let context = await readDbLaunchContext(this.deps.folder.uri.fsPath);
    context ??= await this.selectBase(interactive);
    if (!context) { return undefined; }
    const target = await resolveDebugTarget(context.target, context.debugServer);
    const configuration = await buildAdapterConfiguration(context, sources);
    if (configuration.debugServerPort !== undefined) {
      await (this.deps.probeServer ?? probeDebugServer)({ debugServerHost: configuration.debugServerHost, debugServerPort: configuration.debugServerPort });
    }
    return { context, sources, configuration, target };
  }

  private async selectBase(interactive: boolean): Promise<DbLaunchContext | undefined> {
    if (!interactive) { throw new Error('Не настроено подключение к информационной базе'); }
    const candidates: { label: string; description: string; target: DbTarget }[] = [];
    for (const base of this.deps.infoBases.scan().bases) {
      if (base.kind === 'file' && base.filePath) {
        candidates.push({ label: base.name, description: base.filePath, target: { kind: 'file', path: base.filePath } });
      } else if (base.kind === 'server' && base.server && base.ref) {
        candidates.push({ label: base.name, description: `/S${base.server}\\${base.ref}`, target: { kind: 'server', server: base.server, ref: base.ref } });
      }
    }
    const selected = await vscode.window.showQuickPick(candidates, { title: 'Выберите базу для отладки' });
    if (!selected) {
      if (!candidates.length && await vscode.window.showInformationMessage('Не найдена зарегистрированная база 1С', 'Настроить окружение') === 'Настроить окружение') {
        await vscode.commands.executeCommand('onecdev.configureEnvironment');
      }
      return undefined;
    }
    return { target: selected.target, userName: '', executable: resolveV8ExecutablePath('') };
  }

  async createDebugAdapterDescriptor(session: vscode.DebugSession): Promise<vscode.DebugAdapterDescriptor> {
    this.trusted(session.workspaceFolder);
    const id = session.configuration[LAUNCH_TOKEN] as unknown;
    const pending = typeof id === 'string' ? this.pending.get(id) : undefined;
    if (!pending?.prepared || pending.session || !isOwnLaunchProfile(session.configuration)) { throw new Error('Нет проверенного запроса запуска отладки'); }
    const { context, sources, configuration, target: preparedTarget } = pending.prepared;
    pending.session = session;
    pending.options.onSession?.(session);
    this.removePending(id as string);
    const verifyTarget = async (): Promise<void> => {
      const current = await resolveDebugTarget(context.target, context.debugServer);
      if (targetFingerprint(current) !== targetFingerprint(preparedTarget)) {
        throw new Error(context.target.kind === 'file'
          ? 'Путь к базе изменился во время подготовки отладки'
          : 'Параметры подключения к базе изменились во время подготовки отладки');
      }
    };
    return this.progress(async (signal, report) => {
      const executable = await this.deps.adapter.ensure(signal, report);
      await verifyTarget();
      const lease = await this.deps.registry.acquire(session.id, context.target, signal);
      try {
        await verifyTarget();
        if (signal.aborted) { throw new Error('Запуск отменён'); }
        const interactive = pending.options.interactive !== false;
        let manual: ManualDebugSession | undefined;
        let breakpoints = pending.options.breakpoints;
        if (interactive) {
          const state = new DebugSessionState(session.id);
          const points = new DebugBreakpoints(() => state.touch());
          manual = { session, sources, state, breakpoints: points };
          breakpoints = send => points.bind(session.id, send);
        }
        const endActivity = this.deps.adapter.beginSession();
        try {
          const transport = new DebugAdapterProcess(executable, configuration, lease, () => this.endSession(session.id), breakpoints, pending.options.onRequest);
          lease.registerStop(() => this.stop(session));
          if (manual) { this.manual.set(session.id, manual); }
          this.running.set(session.id, { transport, sources, stopped: false, sourceChanged: false, interactive, endActivity });
          return new vscode.DebugAdapterInlineImplementation(transport);
        } catch (error) { endActivity(); throw error; }
      } catch (error) { await lease.close(); throw error; }
    }, pending.options.signal);
  }

  createDebugAdapterTracker(session: vscode.DebugSession): vscode.DebugAdapterTracker {
    return {
      onWillReceiveMessage: (message: unknown) => {
        this.manual.get(session.id)?.state.observe('request', message);
        this.observations.fire({ session, direction: 'request', message });
      },
      onDidSendMessage: (message: unknown) => {
        const active = this.running.get(session.id);
        if (active && typeof message === 'object' && message !== null && 'event' in message) {
          if (message.event === 'stopped') { active.stopped = true; }
          if (message.event === 'continued') { active.stopped = false; }
        }
        const manual = this.manual.get(session.id);
        if (manual) {
          manual.state.observe('response', message);
          manual.state.markRunning();
        }
        this.observations.fire({ session, direction: 'response', message });
      },
    };
  }

  private endSession(sessionId: string): void {
    const active = this.running.get(sessionId);
    this.running.delete(sessionId);
    active?.endActivity();
    const manual = this.manual.get(sessionId);
    if (manual) {
      this.manual.delete(sessionId);
      manual.state.finish();
      manual.breakpoints.dispose();
    }
    void this.handoffCoordinator.handleSessionTerminated(sessionId);
  }

  private warnSourceChanged(file: string): void {
    for (const active of this.running.values()) {
      if (active.stopped && !active.sourceChanged && isDebugSourceFile(active.sources, file)) {
        active.sourceChanged = true;
        if (active.interactive) {
          void vscode.window.showWarningMessage('Исходник изменён во время отладки. Перезапустите отладку после обновления базы.');
        }
      }
    }
  }

  private progress<T>(run: (signal: AbortSignal, report: (message: string) => void) => Promise<T>, external?: AbortSignal): Thenable<T> {
    return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Отладка 1С', cancellable: true }, async (progress, token) => {
      const abort = new AbortController();
      const subscription = token.onCancellationRequested(() => abort.abort());
      const cancel = () => abort.abort();
      external?.addEventListener('abort', cancel, { once: true });
      if (token.isCancellationRequested || external?.aborted) { abort.abort(); }
      try { return await run(abort.signal, message => progress.report({ message })); }
      finally { subscription.dispose(); external?.removeEventListener('abort', cancel); }
    });
  }

  private reportError(error: unknown, interactive: boolean): undefined {
    if (interactive) { void vscode.window.showErrorMessage(error instanceof Error ? error.message : 'Не удалось подготовить отладку'); }
    return undefined;
  }
}

function isInside(root: string, file: string): boolean {
  return isPathInsideRoot(root, file);
}

function targetFingerprint(target: ResolvedDebugTarget): string {
  return JSON.stringify([target.identity, target.connectionString, target.debugServerHost, target.debugServerPort]);
}
