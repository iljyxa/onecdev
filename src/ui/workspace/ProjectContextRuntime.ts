import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ConfigEntry } from '../../domain/Configuration';
import type { ReportProgress } from '../../domain/OperationProgress';
import { prepareCaches } from '../../infra/cache/PrepareCaches';
import { ConfigurationReloadQueue, type ReloadPass } from '../../infra/cache/ConfigurationReloadQueue';
import { UnloadedChangesScanner } from '../../infra/cache/UnloadedChangesScanner';
import { BslDiagnosticsBaselineService } from '../../infra/bsl/BslDiagnosticsBaselineService';
import type { BslBaselineBinaryInfo } from '../../infra/bsl/BslBaselineCli';
import { DebugSessionRegistry } from '../../infra/debug/DebugSessionRegistry';
import {
  BslAnalyzerConfigService,
  ProjectEnvironmentService,
  ProjectSecretStorage,
} from '../../infra/environment';
import { InfoBaseRegistryService } from '../../infra/environment/InfoBaseRegistryService';
import { findConfigurations } from '../../infra/fs/ConfigLocator';
import { ConfigurationChangeDetector, formatChangeDetectorTiming } from '../../infra/fs/ConfigurationChangeDetector';
import { ConfigurationCleanWindow } from '../../infra/fs/ConfigurationCleanWindow';
import { runLegacyServiceDirMigration } from '../../infra/fs/LegacyServiceDirMigration';
import { isPathInsideRoot, pathKey, physicalPath } from '../../infra/fs/PathKey';
import type { ConfigurationOperationGuard } from '../../infra/process/ConfigurationOperationGuard';
import {
  sweepStaleOperationTemp,
} from '../../infra/process/StaleOperationTempSweep';
import { GitMetadataStatusService } from '../../infra/git/GitMetadataStatusService';
import { RepositoryService } from '../../infra/repository/RepositoryService';
import { RepositoryHistoryService } from '../../infra/repository/history/RepositoryHistoryService';
import {
  repositoryHistorySessionDepsFrom,
  resolveRepositoryHistorySession,
} from '../../infra/repository/history/RepositoryHistorySession';
import { ensureEnvJson } from '../../infra/repository/envJsonTemplate';
import { AiSkillsInstaller } from '../../infra/skills/AiSkillsInstaller';
import { StandaloneServerService } from '../../infra/standalone';
import { SupportInfoService } from '../../infra/support/SupportInfoService';
import { formatPerfLine, measurePerfPhase } from '../../infra/support/PerfLog';
import {
  BasedOnXmlService,
  CommandInterfaceService,
  ConfigurationInfoService,
  ConfigurationScaffoldService,
  ConfigurationValidationService,
  ConfigurationXmlEditor,
  DataCompositionSchemaService,
  ExchangePlanContentService,
  ExternalObjectService,
  FormToolsService,
  MetadataInfoService,
  MetadataValidationService,
  MetadataXmlCreator,
  MetadataXmlRemover,
  MxlTemplateService,
  SubsystemToolsService,
  SubsystemXmlService,
} from '../../infra/xml';
import { TypeRegistryService } from '../views/properties/TypeRegistryService';
import { CfeBorrowService } from '../../infra/cfe/CfeBorrowService';
import { CfeDiffService } from '../../infra/cfe/CfeDiffService';
import { CfePatchMethodService } from '../../infra/cfe/CfePatchMethodService';
import { RoleRightsService } from '../../infra/role';
import { MetadataTreeProvider } from '../tree/MetadataTreeProvider';
import { WorkingSetFilterController } from '../tree/WorkingSetFilterController';
import { DebugSessionController } from '../debug/DebugSessionController';
import type { DebugAdapterService } from '../debug/DebugAdapterService';
import type { GitApiLike } from '../git/gitExtensionApi';
import { ProjectGitWatcher } from '../git/ProjectGitWatcher';
import {
  createConfigurationChangeHandler,
  createHashCacheChangeHandler,
  createSourceChangeHandler,
  registerProjectFileWatchers,
} from './ProjectFileWatchers';
import { registerSupportWatcher } from '../support/SupportWatcher';
import { BslReadonlyGuard } from '../readonly/BslReadonlyGuard';
import { EditorReadonlyController } from '../readonly/EditorReadonlyController';
import { startRepositoryLockStatusPolling } from '../commands/repository/RepositoryLockStatusPolling';
import type { CommandServices } from '../commands/_shared';
import type { UniversalPanelProcessingState } from '../views/universal/UniversalPanelViewProvider';
import { disposeCachedAgentOperationServices } from '../commands/ext/ExtensionCommandRunner';
import { ProjectChangeState } from './ProjectChangeState';
import type { ProjectContext, ProjectId } from './ProjectContext';

export interface ProjectContextHooks {
  readonly onConfigRootsChanged: (entries: readonly ConfigEntry[]) => void;
  readonly refreshGitMetadata: () => void;
  readonly refreshMetadataChanges: () => void;
  readonly refreshActionsView: () => void;
  readonly openPropertiesByDefault: () => void;
  readonly onEntriesReloaded: (entries: readonly ConfigEntry[]) => void;
  readonly onGitRootChanged: (gitRoot: string | null) => void;
  readonly onWorkingSetStatusChanged: () => void;
  readonly onProcessingStateChanged: (state: UniversalPanelProcessingState) => void;
  readonly onSourceFileChanged: (filePath: string) => void;
}

/** Пустые оконные хуки для тестового/автономного контекста папки. */
export function createNoopProjectHooks(): ProjectContextHooks {
  const noop = () => undefined;
  return {
    onConfigRootsChanged: noop,
    refreshGitMetadata: noop,
    refreshMetadataChanges: noop,
    refreshActionsView: noop,
    openPropertiesByDefault: noop,
    onEntriesReloaded: noop,
    onGitRootChanged: noop,
    onWorkingSetStatusChanged: noop,
    onProcessingStateChanged: noop,
    onSourceFileChanged: noop,
  };
}

export interface ProjectContextRuntimeDeps {
  readonly id: ProjectId;
  readonly folder: vscode.WorkspaceFolder;
  readonly extensionContext: vscode.ExtensionContext;
  readonly outputChannel: vscode.OutputChannel;
  readonly operationGuard: ConfigurationOperationGuard;
  readonly hooks: ProjectContextHooks;
  readonly loadGitApi: () => Promise<GitApiLike | undefined>;
  readonly describeAnalyzerBinary: () => BslBaselineBinaryInfo;
  readonly debugAdapter: DebugAdapterService;
  readonly getOtherProjectRoots?: () => readonly string[];
  readonly checkWriteTarget?: (
    targetPath: string,
    options?: { readonly replaceDirectory?: boolean }
  ) => void;
  readonly runInitialReload?: (reload: (report?: ReportProgress) => Promise<void>) => Promise<void>;
}

interface ProjectRootScope {
  readonly root: string;
  readonly physicalRoot: string;
  readonly physicalKey: string;
  readonly physicalKeyLength: number;
}

function describeProjectRoot(root: string): ProjectRootScope {
  const physicalRoot = physicalPath(root);
  const physicalKey = pathKey(physicalRoot);
  return { root, physicalRoot, physicalKey, physicalKeyLength: physicalKey.length };
}

type SharedServiceKey =
  | 'propertiesViewProvider'
  | 'subsystemEditorViewProvider'
  | 'repositoryConnectionViewProvider'
  | 'repositoryCommitViewProvider'
  | 'formatStringViewProvider'
  | 'mxlEditorViewProvider'
  | 'formEditorViewProvider'
  | 'queryBuilderViewProvider'
  | 'skdEditorViewProvider'
  | 'repositoryHistoryViewProvider'
  | 'lspManager'
  | 'projectEnvironmentViewProvider'
  | 'standaloneServerViewProvider'
  | 'universalPanelViewProvider'
  | 'aiMcpViewProvider'
  | 'fileCompareController'
  | 'revealTreeNode'
  | 'platformDiagnosticsPublisher';
export type ProjectSharedServices = Pick<CommandServices, SharedServiceKey>;
export type ProjectCoreCommandServices = Omit<CommandServices, SharedServiceKey>;

/**
 * Контекст одной папки-проекта: владеет привязкой и секретами, деревом,
 * наблюдателями, таймерами и фоновыми задачами. Закрытие снимает подписки,
 * отменяет ещё не начатые проходы и дожидается уже запущенной подготовки,
 * не публикуя её устаревший результат.
 */
export class ProjectContextRuntime implements ProjectContext {
  readonly id: ProjectId;
  readonly folder: vscode.WorkspaceFolder;
  readonly ready: Promise<void>;

  readonly supportService: SupportInfoService;
  readonly projectSecretStorage: ProjectSecretStorage;
  readonly repositoryService: RepositoryService;
  readonly repositoryHistoryService: RepositoryHistoryService;
  readonly bslAnalyzerConfigService: BslAnalyzerConfigService;
  readonly projectEnvironmentService: ProjectEnvironmentService;
  readonly standaloneServerService: StandaloneServerService;
  readonly gitMetadataStatusService: GitMetadataStatusService;
  readonly treeProvider: MetadataTreeProvider;
  readonly debugSessionController: DebugSessionController;
  readonly bslBaselineService: BslDiagnosticsBaselineService;
  readonly changeDetector: ConfigurationChangeDetector;
  readonly unloadedChangesScanner: UnloadedChangesScanner;
  readonly workingSetFilterController: WorkingSetFilterController;
  readonly subsystemXmlService: SubsystemXmlService;
  readonly exchangePlanContentService: ExchangePlanContentService;
  readonly typeRegistryService: TypeRegistryService;
  readonly configurationXmlEditor: ConfigurationXmlEditor;
  readonly basedOnXmlService: BasedOnXmlService;
  readonly cfeBorrowService: CfeBorrowService;
  readonly cfeDiffService: CfeDiffService;
  readonly cfePatchMethodService: CfePatchMethodService;
  readonly roleRightsService: RoleRightsService;
  readonly aiSkillsInstaller: AiSkillsInstaller;
  readonly metadataXmlCreator: MetadataXmlCreator;
  readonly metadataXmlRemover: MetadataXmlRemover;
  readonly configurationInfoService: ConfigurationInfoService;
  readonly configurationScaffoldService: ConfigurationScaffoldService;
  readonly configurationValidationService: ConfigurationValidationService;
  readonly metadataInfoService: MetadataInfoService;
  readonly metadataValidationService: MetadataValidationService;
  readonly subsystemToolsService: SubsystemToolsService;
  readonly commandInterfaceService: CommandInterfaceService;
  readonly mxlTemplateService: MxlTemplateService;
  readonly dataCompositionSchemaService: DataCompositionSchemaService;
  readonly externalObjectService: ExternalObjectService;
  readonly formToolsService: FormToolsService;

  private readonly changeState: ProjectChangeState;
  private readonly reloadQueue: ConfigurationReloadQueue;
  private readonlyController!: EditorReadonlyController;
  private readonly configurationsChangeHandler: (uri: vscode.Uri) => void;
  private readonly sourcesChangeHandler: (uri: vscode.Uri) => void;
  private readonly hashCacheChangeHandler: (uri: vscode.Uri) => void;
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly backgroundTasks = new Set<Promise<unknown>>();
  private readonly ownRootScope: ProjectRootScope;
  private readonly rootScopes = new Map<string, ProjectRootScope>();
  private readonly gitWatcher: ProjectGitWatcher;
  private readonly coreServices: ProjectCoreCommandServices;
  private servicesValue: Readonly<CommandServices>;
  private closePromise: Promise<void> | undefined;
  private closingFlag = false;
  private changesConfigRootsValue: readonly ConfigEntry[] = [];
  private treeProcessingState: UniversalPanelProcessingState = { active: false };
  private gitRootValue: string | null = null;

  constructor(private readonly deps: ProjectContextRuntimeDeps) {
    this.id = deps.id;
    this.folder = deps.folder;
    const rootPath = this.folder.uri.fsPath;
    this.ownRootScope = describeProjectRoot(rootPath);
    this.rootScopes.set(pathKey(rootPath), this.ownRootScope);
    // Перенос служебного каталога v8vscedit → onecdev — ДО создания сервисов: они читают
    // кэши и состояние хранилища уже из `.onecdev/`.
    for (const line of runLegacyServiceDirMigration(rootPath)) {
      this.log(line);
    }

    this.supportService = new SupportInfoService(deps.outputChannel);
    this.projectSecretStorage = new ProjectSecretStorage(deps.extensionContext.secrets, rootPath);
    this.repositoryService = new RepositoryService(rootPath, this.projectSecretStorage, {
      operationGuard: deps.operationGuard,
    });
    const historySessionDeps = repositoryHistorySessionDepsFrom(this.repositoryService, rootPath);
    this.repositoryHistoryService = new RepositoryHistoryService({
      resolveSession: (target) => resolveRepositoryHistorySession(target, historySessionDeps),
      onError: (error) => this.log(`[repository][history][error] ${String(error)}`),
    });
    this.bslAnalyzerConfigService = new BslAnalyzerConfigService(rootPath, deps.outputChannel);
    this.projectEnvironmentService = new ProjectEnvironmentService(rootPath, this.projectSecretStorage);
    this.standaloneServerService = new StandaloneServerService(rootPath, deps.outputChannel);
    this.gitMetadataStatusService = new GitMetadataStatusService(rootPath, null);
    this.bslBaselineService = new BslDiagnosticsBaselineService(rootPath, deps.outputChannel, {
      describeBinary: deps.describeAnalyzerBinary,
    });

    this.changesConfigRootsValue = findConfigurations(rootPath, { excludedRoots: this.otherProjectRoots() });
    this.treeProvider = new MetadataTreeProvider(
      [],
      deps.extensionContext.extensionUri,
      rootPath,
      () => undefined,
      this.supportService,
      this.repositoryService
    );
    const debugRoot = path.join(deps.extensionContext.globalStorageUri.fsPath, 'debug');
    this.debugSessionController = new DebugSessionController({
      folder: this.folder,
      entries: () => this.treeProvider.getEntries(),
      hasChanges: () => this.changeState.getChangedConfigurations().length > 0,
      adapter: deps.debugAdapter,
      registry: new DebugSessionRegistry(path.join(debugRoot, 'sessions')),
      infoBases: new InfoBaseRegistryService(),
    });
    this.debugSessionController.registerEvents({ subscriptions: this.subscriptions });

    this.subsystemXmlService = new SubsystemXmlService();
    this.exchangePlanContentService = new ExchangePlanContentService();
    this.typeRegistryService = new TypeRegistryService();
    this.configurationXmlEditor = new ConfigurationXmlEditor();
    this.basedOnXmlService = new BasedOnXmlService();
    this.cfeBorrowService = new CfeBorrowService();
    this.cfeDiffService = new CfeDiffService();
    this.cfePatchMethodService = new CfePatchMethodService();
    this.roleRightsService = new RoleRightsService();
    this.aiSkillsInstaller = new AiSkillsInstaller(deps.outputChannel);
    this.metadataXmlCreator = new MetadataXmlCreator();
    this.metadataXmlRemover = new MetadataXmlRemover();
    this.configurationInfoService = new ConfigurationInfoService();
    this.configurationScaffoldService = new ConfigurationScaffoldService();
    this.configurationValidationService = new ConfigurationValidationService();
    this.metadataInfoService = new MetadataInfoService();
    this.metadataValidationService = new MetadataValidationService();
    this.subsystemToolsService = new SubsystemToolsService();
    this.commandInterfaceService = new CommandInterfaceService();
    this.mxlTemplateService = new MxlTemplateService();
    this.dataCompositionSchemaService = new DataCompositionSchemaService();
    this.externalObjectService = new ExternalObjectService();
    this.formToolsService = new FormToolsService();

    this.unloadedChangesScanner = new UnloadedChangesScanner(rootPath);
    this.workingSetFilterController = new WorkingSetFilterController({
      scanner: this.unloadedChangesScanner,
      treeProvider: this.treeProvider,
      repositoryService: this.repositoryService,
      onDidChangeStatus: () => this.deps.hooks.onWorkingSetStatusChanged(),
      log: (message) => this.log(message),
    });
    this.changeDetector = new ConfigurationChangeDetector(rootPath, undefined, {
      report: (timing) => this.log(formatChangeDetectorTiming(timing)),
    });
    this.changeState = new ProjectChangeState({
      treeProvider: this.treeProvider,
      changeDetector: this.changeDetector,
      cleanWindow: new ConfigurationCleanWindow(),
      workingSetFilterController: this.workingSetFilterController,
      log: (message) => this.log(message),
      setContext: (key, value) => {
        void vscode.commands.executeCommand('setContext', key, value);
      },
      refreshGitMetadata: () => this.deps.hooks.refreshGitMetadata(),
      refreshMetadataChanges: () => this.deps.hooks.refreshMetadataChanges(),
    });

    this.reloadQueue = new ConfigurationReloadQueue((pass) => this.reloadCurrentEntries(pass));
    this.coreServices = this.buildCoreCommandServices();
    this.servicesValue = this.coreServices as Readonly<CommandServices>;
    this.configurationsChangeHandler = this.createConfigurationsChangeHandler();
    this.sourcesChangeHandler = this.createSourcesChangeHandler();
    this.hashCacheChangeHandler = createHashCacheChangeHandler(() => {
      this.trackBackground(this.workingSetFilterController.rescan());
    }, (filePath) => this.isForeignProjectPath(filePath));

    this.wireWatchers();
    this.gitWatcher = new ProjectGitWatcher({
      folderPath: rootPath,
      loadGitApi: () => deps.loadGitApi(),
      onDecorationRefresh: () => this.changeState.scheduleDecorationRefresh(),
      onGitRootChanged: (gitRoot) => this.handleGitRootChanged(gitRoot),
    });
    this.subscriptions.push(this.gitWatcher);
    void this.gitWatcher.start();

    this.ready = Promise.resolve().then(() => this.initialize());
  }

  get closing(): boolean {
    return this.closingFlag;
  }

  private isClosing(): boolean {
    return this.closingFlag;
  }

  get services(): Readonly<CommandServices> {
    return this.servicesValue;
  }

  get changesConfigRoots(): readonly ConfigEntry[] {
    return this.changesConfigRootsValue;
  }

  get gitRoot(): string | null {
    return this.gitRootValue;
  }

  bindSharedServices(shared: ProjectSharedServices): void {
    this.servicesValue = { ...this.coreServices, ...shared };
  }

  reloadEntries(report?: ReportProgress): Promise<void> {
    return this.reloadQueue.request(report);
  }

  getChangedConfigurations(): ReturnType<ProjectChangeState['getChangedConfigurations']> {
    return this.changeState.getChangedConfigurations();
  }

  refreshChangedConfigurationState(changed?: ReturnType<ConfigurationChangeDetector['detect']>): void {
    if (changed === undefined) {
      this.changeState.refreshChangedConfigurationState();
    } else {
      this.changeState.refreshChangedConfigurationState(changed);
    }
  }

  markChangedConfigurationByFiles(filePaths: string[]): void {
    this.changeState.markChangedConfigurationByFiles(filePaths);
  }

  markConfigurationsClean(rootPaths: string[]): void {
    this.changeState.markConfigurationsClean(rootPaths);
  }

  suppressConfigurationReloadForFiles(filePaths: string[]): void {
    this.changeState.suppressConfigurationReloadForFiles(filePaths);
  }

  getProcessingState(): UniversalPanelProcessingState {
    return this.treeProcessingState;
  }

  setTreeProcessingState(state: UniversalPanelProcessingState): void {
    this.treeProcessingState = state;
    this.deps.hooks.onProcessingStateChanged(state);
  }

  isProjectInitialized(): boolean {
    const rootPath = this.folder.uri.fsPath;
    return (
      fs.existsSync(path.join(rootPath, 'env.json')) &&
      isDirectory(path.join(rootPath, 'src', 'cf')) &&
      isDirectory(path.join(rootPath, 'src', 'cfe'))
    );
  }

  /** Обработчик события `Configuration.xml` (вызывается watcher'ом папки). */
  handleConfigurationChange(uri: vscode.Uri): void {
    this.configurationsChangeHandler(uri);
  }

  /** Обработчик события исходника выгрузки (вызывается watcher'ом папки). */
  handleSourceChange(uri: vscode.Uri): void {
    this.sourcesChangeHandler(uri);
  }

  /** Обработчик события хеш-кэша (вызывается watcher'ом папки). */
  handleHashCacheChange(uri: vscode.Uri): void {
    this.hashCacheChangeHandler(uri);
  }

  close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }
    this.closingFlag = true;
    this.closePromise = this.performClose();
    return this.closePromise;
  }

  private log(line: string): void {
    this.deps.outputChannel.appendLine(line);
  }

  private rootScopeOf(rootPath: string): ProjectRootScope {
    const cacheKey = pathKey(rootPath);
    const cached = this.rootScopes.get(cacheKey);
    if (cached) {
      return cached;
    }
    const scope = describeProjectRoot(rootPath);
    this.rootScopes.set(cacheKey, scope);
    return scope;
  }

  private currentOtherRootScopes(): readonly ProjectRootScope[] {
    const roots = this.deps.getOtherProjectRoots?.() ?? [];
    return roots.map((root) => this.rootScopeOf(root));
  }

  private otherProjectRoots(): readonly string[] {
    return this.currentOtherRootScopes()
      .filter((scope) => scope.physicalKey !== this.ownRootScope.physicalKey)
      .map((scope) => scope.root);
  }

  private isForeignProjectPath(filePath: string): boolean {
    let filePhysical: string | undefined;
    const physicalOfFile = (): string => filePhysical ??= physicalPath(filePath);
    let mappedPhysical: string | undefined;
    let mappedResolved = false;
    const mappedFilePhysical = (): string | undefined => {
      if (!mappedResolved) {
        mappedResolved = true;
        for (const scope of [this.ownRootScope, ...this.currentOtherRootScopes()]) {
          if (isPathInsideRoot(scope.root, filePath)) {
            mappedPhysical = path.join(scope.physicalRoot, path.relative(scope.root, filePath));
            break;
          }
        }
      }
      return mappedPhysical;
    };
    const matches = (scope: ProjectRootScope): boolean =>
      isPathInsideRoot(scope.root, filePath) ||
      isPathInsideRoot(scope.physicalRoot, filePath) ||
      isPathInsideRoot(scope.physicalRoot, mappedFilePhysical() ?? physicalOfFile());
    if (!matches(this.ownRootScope)) {
      return true;
    }
    return this.currentOtherRootScopes().some((scope) =>
      scope.physicalKey !== this.ownRootScope.physicalKey &&
      scope.physicalKeyLength > this.ownRootScope.physicalKeyLength &&
      matches(scope)
    );
  }

  private async initialize(): Promise<void> {
    if (this.isClosing()) {
      return;
    }
    if (this.deps.runInitialReload) {
      await this.deps.runInitialReload((report) => this.reloadEntries(report));
    } else {
      await this.reloadEntries();
    }
    if (this.isClosing()) {
      return;
    }
    this.startBackgroundMaintenance();
  }

  private startBackgroundMaintenance(): void {
    this.trackBackground(this.sweepStaleOperationTemp());
    this.subscriptions.push(startRepositoryLockStatusPolling(this.services));
  }

  private trackBackground(task: Promise<unknown>): void {
    this.backgroundTasks.add(task);
    void task.finally(() => { this.backgroundTasks.delete(task); });
  }

  private async sweepStaleOperationTemp(): Promise<void> {
    const { removed, failures } = await sweepStaleOperationTemp(this.folder.uri.fsPath, new Date());
    if (removed.length + failures.length > 0) {
      this.log(`[init] устаревшие временные каталоги операций: удалено ${String(removed.length)}, ошибок ${String(failures.length)}`);
    }
  }

  private async reloadCurrentEntries({ report, observe, isCurrent }: ReloadPass): Promise<void> {
    if (this.closing) {
      return;
    }
    const external = this.treeProvider.reloadExternalObjects(false).catch((error: unknown) => {
      this.log(`Не удалось прочитать внешние объекты: ${String(error)}`);
    });
    const startedAt = performance.now();
    const rootPath = this.folder.uri.fsPath;
    const entries = this.measurePhase(
      'поиск конфигураций',
      () => findConfigurations(rootPath, { excludedRoots: this.otherProjectRoots() }),
      (found) => `найдено ${String(found.length)}`
    );
    // Пустой/отсутствующий env.json ломает чтение настроек хранилища и весь
    // навигатор. В реальном проекте (есть выгрузки) доинициализируем его тем же
    // шаблоном, что и при создании проекта.
    if (entries.length > 0 && ensureEnvJson(rootPath)) {
      this.log('[init] env.json отсутствовал или был пуст — создан из шаблона');
    }
    this.basedOnXmlService.invalidate();
    const cacheStart = performance.now();
    let phase = 'Подготовка кэшей';
    const update = (done?: number): void => {
      if (isCurrent() && !this.closing) {
        report?.({ operation: 'Чтение конфигураций', phase, step: 1, steps: 2, files: done === undefined ? undefined : { done } });
      }
    };
    update();
    const [prepared] = await Promise.all([
      prepareCaches(rootPath, entries, (message) => {
        this.log(`[init] ${message}`);
        phase = message;
        update();
      }, (done) => update(done), observe(entries)),
      external,
    ]);
    if (!isCurrent() || this.isClosing()) {
      return;
    }
    for (const timing of prepared.timings) {
      this.log(formatChangeDetectorTiming(timing));
    }
    if (prepared.created > 0) {
      this.log(`[hash-cache] Создано первичных кэшей: ${String(prepared.created)}`);
    }
    this.log(formatPerfLine('подготовка кэшей', performance.now() - cacheStart));
    report?.({ operation: 'Чтение конфигураций', phase: 'Обновление навигатора', step: 2, steps: 2 });
    // Состав корней конфигураций мог измениться (новая cfe / переименование),
    // поэтому кэш `findConfigRoot` нужно сбросить до перестроения дерева.
    this.repositoryService.invalidateConfigRootCache();
    // При импорте/обновлении выгрузки события XML могут быть подавлены самой операцией.
    this.deps.hooks.refreshGitMetadata();
    const treeStart = performance.now();
    await this.treeProvider.updatePreparedEntries(entries, prepared.snapshots, () => isCurrent() && !this.isClosing());
    if (!isCurrent() || this.isClosing()) {
      return;
    }
    this.log(formatPerfLine('дерево метаданных', performance.now() - treeStart));
    // Состав корней выгрузки мог измениться — синхронизируем представление
    // изменений (заодно пересчитывается его модель git-статуса).
    this.changesConfigRootsValue = entries;
    this.deps.hooks.onConfigRootsChanged(entries);
    if (this.isProjectInitialized()) {
      this.bslAnalyzerConfigService.ensureExists(getExtensionRootPaths(entries));
    }
    this.deps.hooks.onEntriesReloaded(entries);
    this.changeState.refreshChangedConfigurationState(prepared.changed);
    void this.workingSetFilterController.rescan();
    const hasCfe = entries.some((entry) => entry.kind === 'cfe');
    void vscode.commands.executeCommand('setContext', 'onecdev.hasCfeEntries', hasCfe);
    if (entries.length > 0) {
      this.deps.hooks.openPropertiesByDefault();
    }
    this.log(`[init] Найдено конфигураций: ${String(entries.length)}`);
    this.log(formatPerfLine('перечитывание конфигураций, итого', performance.now() - startedAt));
  }

  private measurePhase<T>(label: string, run: () => T, details?: (result: T) => string): T {
    return measurePerfPhase(() => performance.now(), (line) => this.log(line), label, run, details);
  }

  private createConfigurationsChangeHandler(): (uri: vscode.Uri) => void {
    return createConfigurationChangeHandler({
      rootPath: this.folder.uri.fsPath,
      isForeignPath: (filePath) => this.isForeignProjectPath(filePath),
      isSuppressed: (filePath) => this.changeState.consumeSuppressedConfigurationReload(filePath),
      requestReload: (root) => this.reloadQueue.request(undefined, root),
      log: (message) => this.log(message),
    });
  }

  private createSourcesChangeHandler(): (uri: vscode.Uri) => void {
    return createSourceChangeHandler({
      rootPath: this.folder.uri.fsPath,
      isForeignPath: (filePath) => this.isForeignProjectPath(filePath),
      isSuppressed: (filePath) => this.changeState.consumeSuppressedConfigurationReload(filePath),
      reloadQueueSourceChanged: (filePath) => this.reloadQueue.sourceChanged(filePath),
      scheduleChangedConfigurationStateRefresh: (uri) => this.changeState.scheduleChangedConfigurationStateRefresh(uri),
      isCleanWindowOpen: (filePath) => this.changeState.isCleanWindowOpen(filePath),
      notifyWorkingSetFileChanged: (filePath) => this.changeState.notifyWorkingSetFileChanged(filePath),
      invalidateBasedOnXml: () => this.basedOnXmlService.invalidate(),
      scheduleTreeCacheRefresh: (filePath) => this.changeState.scheduleTreeCacheRefresh(filePath),
      scheduleDecorationRefresh: () => this.changeState.scheduleDecorationRefresh(),
      onSourceFileChanged: (filePath) => this.deps.hooks.onSourceFileChanged(filePath),
    });
  }

  private wireWatchers(): void {
    this.subscriptions.push(
      registerSupportWatcher(
        this.folder,
        this.supportService,
        () => this.treeProvider.refresh(),
        (filePath) => this.isForeignProjectPath(filePath)
      ),
      registerProjectFileWatchers({
        folder: this.folder,
        onConfigurationChange: (uri) => this.handleConfigurationChange(uri),
        onSourceChange: (uri) => this.handleSourceChange(uri),
        onHashCacheChange: (uri) => this.handleHashCacheChange(uri),
      }),
      { dispose: () => { this.changeState.dispose(); } }
    );
    const guard = new BslReadonlyGuard(this.supportService, this.repositoryService, this.deps.outputChannel);
    const controller = new EditorReadonlyController(
      this.repositoryService,
      this.supportService,
      guard,
      this.deps.outputChannel
    );
    this.readonlyController = controller;
    this.subscriptions.push(guard.register(), controller.register());
  }

  private handleGitRootChanged(gitRoot: string | null): void {
    this.gitRootValue = gitRoot;
    this.gitMetadataStatusService.setGitRoot(gitRoot);
    this.deps.hooks.onGitRootChanged(gitRoot);
    void vscode.commands.executeCommand('setContext', 'onecdev.hasGitRepository', gitRoot !== null);
    this.changeState.scheduleDecorationRefresh();
  }

  private buildCoreCommandServices(): ProjectCoreCommandServices {
    return {
      treeProvider: this.treeProvider,
      workspaceFolder: this.folder,
      metadataXmlCreator: this.metadataXmlCreator,
      metadataXmlRemover: this.metadataXmlRemover,
      configurationInfoService: this.configurationInfoService,
      configurationScaffoldService: this.configurationScaffoldService,
      configurationValidationService: this.configurationValidationService,
      metadataInfoService: this.metadataInfoService,
      metadataValidationService: this.metadataValidationService,
      subsystemToolsService: this.subsystemToolsService,
      subsystemXmlService: this.subsystemXmlService,
      commandInterfaceService: this.commandInterfaceService,
      mxlTemplateService: this.mxlTemplateService,
      dataCompositionSchemaService: this.dataCompositionSchemaService,
      externalObjectService: this.externalObjectService,
      formToolsService: this.formToolsService,
      cfeBorrowService: this.cfeBorrowService,
      cfeDiffService: this.cfeDiffService,
      cfePatchMethodService: this.cfePatchMethodService,
      roleRightsService: this.roleRightsService,
      reloadEntries: (report) => this.reloadEntries(report),
      refreshReadonlyStates: () => {
        for (const entry of this.treeProvider.getEntries()) {
          this.readonlyController.refreshRoot(entry.rootPath);
        }
      },
      outputChannel: this.deps.outputChannel,
      debugSessionController: this.debugSessionController,
      supportService: this.supportService,
      repositoryService: this.repositoryService,
      projectSecretStorage: this.projectSecretStorage,
      projectEnvironmentService: this.projectEnvironmentService,
      repositoryHistoryService: this.repositoryHistoryService,
      bslAnalyzerConfigService: this.bslAnalyzerConfigService,
      bslBaselineService: this.bslBaselineService,
      standaloneServerService: this.standaloneServerService,
      aiSkillsInstaller: this.aiSkillsInstaller,
      refreshChangedConfigurationState: () => this.refreshChangedConfigurationState(),
      markChangedConfigurationByFiles: (filePaths) => this.markChangedConfigurationByFiles(filePaths),
      getChangedConfigurations: () => this.getChangedConfigurations(),
      scanUnloadedChanges: (entry, onFiles) => this.unloadedChangesScanner.scan(entry, onFiles),
      markConfigurationsClean: (rootPaths) => this.markConfigurationsClean(rootPaths),
      suppressConfigurationReloadForFiles: (filePaths) => this.suppressConfigurationReloadForFiles(filePaths),
      setTreeMessage: () => undefined,
      configurationOperationGuard: this.deps.operationGuard,
      assertProjectWriteTarget: this.deps.checkWriteTarget
        ? (targetPath, options) => this.deps.checkWriteTarget?.(targetPath, options)
        : undefined,
      setTreeProcessingState: (state) => this.setTreeProcessingState(state),
      // Оконные поля заполняет Container через bindSharedServices; в тестовом
      // контексте команды не регистрируются, а проектные поля доступны сразу.
      refreshActionsView: () => this.deps.hooks.refreshActionsView(),
    };
  }

  private async performClose(): Promise<void> {
    this.closingFlag = true;
    const subscriptions = this.subscriptions.splice(0).reverse();
    for (const subscription of subscriptions) {
      subscription.dispose();
    }
    // Проектные контроллеры и дерево гасим до ожидания фоновых задач, чтобы
    // завершающиеся ready/rescan не публиковали состояние в закрывающееся окно.
    const disposeErrors: unknown[] = [];
    const releaseSync = (release: () => void): void => {
      try {
        release();
      } catch (error) {
        disposeErrors.push(error);
      }
    };
    releaseSync(() => { this.repositoryHistoryService.dispose(); });
    releaseSync(() => { this.repositoryService.lockStatus.dispose(); });
    releaseSync(() => { this.workingSetFilterController.dispose(); });
    releaseSync(() => { this.treeProvider.dispose(); });
    await Promise.allSettled([this.ready, ...this.backgroundTasks]);
    const results = await Promise.allSettled([
      this.debugSessionController.closeAll(),
      disposeCachedAgentOperationServices(this.folder.uri.fsPath),
    ]);
    for (const error of disposeErrors) {
      this.log(`[close] Ошибка освобождения ресурсов проекта: ${String(error)}`);
    }
    for (const result of results) {
      if (result.status === 'rejected') {
        this.log(`[close] Ошибка освобождения ресурсов проекта: ${String(result.reason)}`);
      }
    }
  }
}

function getExtensionRootPaths(entries: ConfigEntry[]): string[] {
  return entries
    .filter((entry) => entry.kind === 'cfe')
    .map((entry) => entry.rootPath);
}

function isDirectory(directoryPath: string): boolean {
  return fs.statSync(directoryPath, { throwIfNoEntry: false })?.isDirectory() === true;
}
