import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import type { ConfigEntry } from './domain/Configuration';
import { ConfigurationReloadQueue, type ReloadPass } from './infra/cache/ConfigurationReloadQueue';
import { prepareCaches } from './infra/cache/PrepareCaches';
import { refreshWithProgress } from './ui/commands/operationProgress';
import type { ReportProgress } from './domain/OperationProgress';
import { findConfigurations } from './infra/fs/ConfigLocator';
import { runLegacyServiceDirMigration } from './infra/fs/LegacyServiceDirMigration';
import {
  type ChangedConfiguration,
  ConfigurationChangeDetector,
  formatChangeDetectorTiming,
} from './infra/fs/ConfigurationChangeDetector';
import { formatPerfLine, measurePerfPhase } from './infra/support/PerfLog';
import { ConfigurationCleanWindow } from './infra/fs/ConfigurationCleanWindow';
import { isWorkspaceServicePath } from './infra/fs/WorkspaceTempDir';
import { ConfigurationOperationGuard } from './infra/process/ConfigurationOperationGuard';
import { pruneStaleOnecParamDirs } from './infra/process/OnecParamFile';
import { STALE_OPERATION_TEMP_MAX_AGE_MS, sweepStaleOperationTemp } from './infra/process/StaleOperationTempSweep';
import { MetadataTreeProvider } from './ui/tree/MetadataTreeProvider';
import { WorkingSetFilterController } from './ui/tree/WorkingSetFilterController';
import { UnloadedChangesScanner } from './infra/cache/UnloadedChangesScanner';
import { DebugSessionController } from './ui/debug/DebugSessionController';
import { AdapterInstaller } from './infra/debug/AdapterInstaller';
import { DebugSessionRegistry } from './infra/debug/DebugSessionRegistry';
import { InfoBaseRegistryService } from './infra/environment/InfoBaseRegistryService';
import { registerCommands, registerBslTemplateCommands } from './ui/commands/CommandRegistry';
import { BslTemplateCatalogWatcher } from './ui/support/BslTemplateCatalogWatcher';
import { createBslTemplateIntegrations, registerBslTemplateIntegrationCommands } from './ui/commands/snippets/BslTemplateIntegrations';
import { INTERACTIVE_BSL_TEMPLATE_COMMAND } from './ui/commands/snippets/BslTemplateCommands';
import { createRenderContext } from './ui/commands/snippets/BslTemplateSession';
import { toSnippetString } from './ui/commands/snippets/BslSnippetAdapter';
import { registerBslTemplateCompletionProvider } from './lsp/BslTemplateCompletionProvider';
import type { CommandServices } from './ui/commands/_shared';
import { PropertiesViewController } from './ui/views/properties/PropertiesViewController';
import { PropertiesViewProvider } from './ui/views/properties/PropertiesViewProvider';
import { PropertiesViewSession } from './ui/views/properties/PropertiesViewSession';
import { selectPropertiesViewId } from './ui/views/properties/propertiesViewPlacement';
import { SubsystemEditorViewProvider } from './ui/views/subsystem/SubsystemEditorViewProvider';
import { TreeSearchViewProvider } from './ui/views/search/TreeSearchViewProvider';
import { SupportInfoService } from './infra/support/SupportInfoService';
import {
  BasedOnXmlService,
  ConfigurationInfoService,
  ConfigurationScaffoldService,
  ConfigurationValidationService,
  ConfigurationXmlEditor,
  CommandInterfaceService,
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
} from './infra/xml';
import { CfeBorrowService } from './infra/cfe/CfeBorrowService';
import { CfeDiffService } from './infra/cfe/CfeDiffService';
import { CfePatchMethodService } from './infra/cfe/CfePatchMethodService';
import { RoleRightsService } from './infra/role';
import { SubsystemXmlService } from './infra/xml/SubsystemXmlService';
import { RepositoryService } from './infra/repository/RepositoryService';
import { RepositoryHistoryService } from './infra/repository/history/RepositoryHistoryService';
import { repositoryHistorySessionDepsFrom, resolveRepositoryHistorySession } from './infra/repository/history/RepositoryHistorySession';
import { ensureEnvJson } from './infra/repository/envJsonTemplate';
import { GitMetadataStatusService } from './infra/git/GitMetadataStatusService';
import { MetadataChangesViewProvider } from './ui/views/changes/MetadataChangesViewProvider';
import { OnecGitContentProvider, ONEC_GIT_SCHEME } from './ui/git/OnecGitContentProvider';
import { OnecRepositoryContentProvider, ONEC_REPOSITORY_SCHEME } from './ui/git/OnecRepositoryContentProvider';
import { FileCompareController } from './ui/commands/fileCompare/FileCompareController';
import { AiSkillsInstaller } from './infra/skills/AiSkillsInstaller';
import { StandaloneServerService } from './infra/standalone';
import { GitMetadataDecorationProvider } from './ui/tree/decorations/GitMetadataDecorationProvider';
import { LspManager } from './lsp/LspManager';
import { BslDiagnosticsBaselineService } from './infra/bsl/BslDiagnosticsBaselineService';
import { BslReadonlyGuard } from './ui/readonly/BslReadonlyGuard';
import { EditorReadonlyController } from './ui/readonly/EditorReadonlyController';
import { registerSupportWatcher } from './ui/support/SupportWatcher';
import { RepositoryCommitViewProvider } from './ui/views/RepositoryCommitViewProvider';
import { FormatStringViewProvider } from './ui/views/formatString/FormatStringViewProvider';
import { RepositoryConnectionViewProvider } from './ui/views/RepositoryConnectionViewProvider';
import { RepositoryHistoryViewProvider } from './ui/views/repositoryHistory/RepositoryHistoryViewProvider';
import { updateMetadataCacheAfterRename } from './infra/cache/MetadataCache';
import {
  BslAnalyzerConfigService,
  BslAnalyzerRootTracker,
  formatServiceExcludeLog,
  ProjectEnvironmentService,
  ProjectSecretStorage,
} from './infra/environment';
import { ProjectEnvironmentViewProvider } from './ui/views/environment/ProjectEnvironmentViewProvider';
import { StandaloneServerViewProvider } from './ui/views/standalone/StandaloneServerViewProvider';
import { QueryBuilderViewProvider } from './ui/views/queryBuilder/QueryBuilderViewProvider';
import { QueryMetadataService } from './infra/query/QueryMetadataService';
import { TypeRegistryService } from './ui/views/properties/TypeRegistryService';
import {
  type UniversalPanelProcessingState,
  UniversalPanelViewProvider,
} from './ui/views/universal/UniversalPanelViewProvider';
import { V8McpServer, type V8McpServerOptions, type McpStartResult } from './ui/mcp/V8McpServer';
import { buildMcpConflictPrompt, resolveMcpConflictAction } from './infra/mcp/McpConflictPrompt';
import { BslAnalyzerMcpService } from './ui/mcp/BslAnalyzerMcpService';
import { AiMcpViewProvider } from './ui/views/ai/AiMcpViewProvider';
import { AiSecretStorage } from './infra/ai/AiSecretStorage';
import { disposeCachedAgentOperationServices } from './ui/commands/ext/ExtensionCommandRunner';
import { disposeRepositoryCommandStatusBar } from './ui/commands/repository/RepositoryCommandRunner';
import { registerRepositoryLockStatusPolling } from './ui/commands/repository/RepositoryLockStatusPolling';
import { GitStateObserver } from './ui/git/GitStateObserver';
import type { GitApiLike, GitExtensionLike } from './ui/git/gitExtensionApi';
import { isPathInsideRoot, pathKey } from './infra/fs/PathKey';

/**
 * Композиционный корень расширения. Собирает зависимости в одном месте,
 * чтобы `extension.ts` оставался тонким (без бизнес-логики).
 *
 * Порядок сборки соответствует целевой архитектуре (см. `AGENTS.md`):
 *   1. Инфраструктурные сервисы (логирование, поддержка).
 *   2. UI-провайдеры (декорации, дерево, свойства, VFS).
 *   3. Композитные подсистемы (LSP-менеджер, watchers).
 *   4. Регистрация команд.
 */
export class Container {
  readonly outputChannel: vscode.OutputChannel;
  readonly configurationOperationGuard: ConfigurationOperationGuard;
  readonly supportService: SupportInfoService;
  readonly treeProvider: MetadataTreeProvider;
  readonly debugSessionController: DebugSessionController;
  readonly subsystemEditorViewProvider: SubsystemEditorViewProvider;
  readonly projectSecretStorage: ProjectSecretStorage;
  readonly repositoryService: RepositoryService;
  readonly gitMetadataStatusService: GitMetadataStatusService;
  readonly gitMetadataDecorationProvider: GitMetadataDecorationProvider;
  readonly metadataChangesViewProvider: MetadataChangesViewProvider;
  readonly onecGitContentProvider: OnecGitContentProvider;
  readonly onecRepositoryContentProvider: OnecRepositoryContentProvider;
  readonly fileCompareController: FileCompareController;
  private workspaceGitRoot: string | null = null;
  private gitDecorationWatcher: vscode.Disposable | undefined;
  private changesConfigRoots: readonly ConfigEntry[] = [];
  readonly repositoryConnectionViewProvider: RepositoryConnectionViewProvider;
  readonly repositoryCommitViewProvider: RepositoryCommitViewProvider;
  readonly formatStringViewProvider: FormatStringViewProvider;
  readonly repositoryHistoryService: RepositoryHistoryService;
  readonly repositoryHistoryViewProvider: RepositoryHistoryViewProvider;
  readonly bslAnalyzerConfigService: BslAnalyzerConfigService;
  readonly projectEnvironmentService: ProjectEnvironmentService;
  readonly projectEnvironmentViewProvider: ProjectEnvironmentViewProvider;
  readonly standaloneServerService: StandaloneServerService;
  readonly standaloneServerViewProvider: StandaloneServerViewProvider;
  readonly queryBuilderViewProvider: QueryBuilderViewProvider;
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
  readonly exchangePlanContentService: ExchangePlanContentService;
  readonly subsystemXmlService: SubsystemXmlService;
  readonly typeRegistryService: TypeRegistryService;
  readonly configurationXmlEditor: ConfigurationXmlEditor;
  readonly basedOnXmlService: BasedOnXmlService;
  readonly cfeBorrowService: CfeBorrowService;
  readonly cfeDiffService: CfeDiffService;
  readonly cfePatchMethodService: CfePatchMethodService;
  readonly roleRightsService: RoleRightsService;
  readonly treeSearchViewProvider: TreeSearchViewProvider;
  readonly universalPanelViewProvider: UniversalPanelViewProvider;
  readonly propertiesViewProvider: PropertiesViewProvider;
  readonly mcpServer: V8McpServer;
  readonly bslAnalyzerMcpService: BslAnalyzerMcpService;
  readonly aiMcpViewProvider: AiMcpViewProvider;
  readonly lspManager: LspManager;
  readonly bslBaselineService: BslDiagnosticsBaselineService;
  readonly changeDetector: ConfigurationChangeDetector;
  private readonly unloadedChangesScanner: UnloadedChangesScanner;
  readonly workingSetFilterController: WorkingSetFilterController;

  private changeStateTimer: NodeJS.Timeout | undefined;
  private treeCacheTimer: NodeJS.Timeout | undefined;
  private decorationRefreshTimer: NodeJS.Timeout | undefined;
  private readonly pendingTreeCacheFiles = new Set<string>();
  private changedConfigurations: ChangedConfiguration[] = [];
  private readonly reloadQueue = new ConfigurationReloadQueue(pass => this.reloadCurrentEntries(pass));
  private treeProcessingState: UniversalPanelProcessingState = { active: false };
  // Два разных механизма подавления собственных записей, не путать:
  // suppressedConfigurationReloads — пофайловый, гасит ПЕРЕСТРОЙКУ КЭША дерева по
  // конкретным записанным файлам; cleanWindow — по корню конфигурации, гасит
  // пометку «изменена» на хвосте запоздавших событий watcher после операции с базой.
  private readonly suppressedConfigurationReloads = new Map<string, number>();
  private readonly cleanWindow = new ConfigurationCleanWindow();
  private readonly bslAnalyzerRootTracker = new BslAnalyzerRootTracker();
  private cleanWindowSettleTimer: NodeJS.Timeout | undefined;

  private constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly workspaceFolder: vscode.WorkspaceFolder
  ) {
    this.outputChannel = vscode.window.createOutputChannel('1С Редактор');
    context.subscriptions.push(this.outputChannel);
    this.configurationOperationGuard = new ConfigurationOperationGuard((error) => {
      const message = error instanceof Error ? error.message : String(error);
      this.outputChannel.appendLine(`[guard][error] ${message}`);
    });
    // Отложенный пересчёт состояния живёт дольше окна тишины: если расширение
    // выгрузят в это время, обратный вызов дёрнул бы уже мёртвые сервисы.
    context.subscriptions.push({
      dispose: () => {
        if (this.cleanWindowSettleTimer) {
          clearTimeout(this.cleanWindowSettleTimer);
          this.cleanWindowSettleTimer = undefined;
        }
      },
    });
    this.outputChannel.appendLine('[init] Расширение активировано');

    this.supportService = new SupportInfoService(this.outputChannel);
    this.projectSecretStorage = new ProjectSecretStorage(context.secrets, workspaceFolder.uri.fsPath);
    this.repositoryService = new RepositoryService(workspaceFolder.uri.fsPath, this.projectSecretStorage, {
      operationGuard: this.configurationOperationGuard,
    });
    const historySessionDeps = repositoryHistorySessionDepsFrom(this.repositoryService, workspaceFolder.uri.fsPath);
    this.repositoryHistoryService = new RepositoryHistoryService({
      resolveSession: (target) => resolveRepositoryHistorySession(target, historySessionDeps),
      onError: (error) => this.outputChannel.appendLine(`[repository][history][error] ${String(error)}`),
    });
    context.subscriptions.push(this.repositoryHistoryService);
    this.bslAnalyzerConfigService = new BslAnalyzerConfigService(workspaceFolder.uri.fsPath, this.outputChannel);
    this.projectEnvironmentService = new ProjectEnvironmentService(workspaceFolder.uri.fsPath, this.projectSecretStorage);
    this.standaloneServerService = new StandaloneServerService(workspaceFolder.uri.fsPath, this.outputChannel);
    this.gitMetadataStatusService = new GitMetadataStatusService(workspaceFolder.uri.fsPath, null);
    this.gitMetadataDecorationProvider = new GitMetadataDecorationProvider(this.gitMetadataStatusService);

    this.changesConfigRoots = findConfigurations(workspaceFolder.uri.fsPath);
    this.onecGitContentProvider = new OnecGitContentProvider();
    this.onecRepositoryContentProvider = new OnecRepositoryContentProvider();

    context.subscriptions.push(
      vscode.window.registerFileDecorationProvider(this.gitMetadataDecorationProvider),
      this.gitMetadataDecorationProvider,
      { dispose: () => { this.gitDecorationWatcher?.dispose(); } }
    );

    this.treeProvider = new MetadataTreeProvider(
      [],
      context.extensionUri,
      workspaceFolder.uri.fsPath,
      // Нативный TreeView демонтирован: статус-сообщения дерева больше некуда выводить.
      () => undefined,
      this.supportService,
      this.repositoryService
    );
    context.subscriptions.push(this.treeProvider);
    const debugRoot = path.join(context.globalStorageUri.fsPath, 'debug');
    this.debugSessionController = new DebugSessionController({
      folder: workspaceFolder,
      entries: () => this.treeProvider.getEntries(),
      hasChanges: () => this.getChangedConfigurations().length > 0,
      installer: new AdapterInstaller(debugRoot),
      registry: new DebugSessionRegistry(path.join(debugRoot, 'sessions')),
      infoBases: new InfoBaseRegistryService(),
    });

    // Панель «Изменения метаданных» повторяет навигаторную иерархию, поэтому
    // создаётся после treeProvider и получает его как источник дерева.
    this.metadataChangesViewProvider = new MetadataChangesViewProvider(context.extensionUri, {
      gitRoot: null,
      getConfigRoots: () => this.changesConfigRoots,
      treeProvider: this.treeProvider,
    });

    this.subsystemXmlService = new SubsystemXmlService();
    this.exchangePlanContentService = new ExchangePlanContentService();
    this.typeRegistryService = new TypeRegistryService();
    this.configurationXmlEditor = new ConfigurationXmlEditor();
    this.basedOnXmlService = new BasedOnXmlService();
    this.cfeBorrowService = new CfeBorrowService();
    this.cfeDiffService = new CfeDiffService();
    this.cfePatchMethodService = new CfePatchMethodService();
    this.roleRightsService = new RoleRightsService();

    const logPropertiesError = (error: unknown) => {
      this.outputChannel.appendLine(`[properties] ${String(error)}`);
    };
    const refreshProperties = () => {
      void propertiesSession.refresh().catch(logPropertiesError);
    };
    const propertiesController = new PropertiesViewController(
      this.subsystemXmlService,
      this.exchangePlanContentService,
      this.typeRegistryService,
      this.configurationXmlEditor,
      this.basedOnXmlService,
      {
        refreshActiveView: refreshProperties,
        replaceActiveNode: (node) => {
          void propertiesSession.replaceSelectedNode(node).catch(logPropertiesError);
        },
      },
      this.supportService,
      this.repositoryService,
      (configRoot, oldXmlPath, newXmlPath) => this.handleAfterRename(configRoot, oldXmlPath, newXmlPath),
      () => this.treeProvider.refresh(),
      this.outputChannel
    );

    const propertiesSession = new PropertiesViewSession(() => propertiesController.getViewState());
    this.propertiesViewProvider = new PropertiesViewProvider(
      context,
      selectPropertiesViewId(vscode.version, vscode.env.appName),
      propertiesSession,
      propertiesController,
      logPropertiesError
    );

    this.subsystemEditorViewProvider = new SubsystemEditorViewProvider(
      this.subsystemXmlService,
      this.supportService,
      this.repositoryService,
      context.extensionUri,
      this.outputChannel,
      (changedFiles) => this.afterSubsystemContentMutation([...changedFiles], refreshProperties)
    );
    this.repositoryConnectionViewProvider = new RepositoryConnectionViewProvider(context.extensionUri);
    this.repositoryCommitViewProvider = new RepositoryCommitViewProvider(context.extensionUri);
    this.formatStringViewProvider = new FormatStringViewProvider(context.extensionUri);
    context.subscriptions.push(this.formatStringViewProvider);
    this.repositoryHistoryViewProvider = new RepositoryHistoryViewProvider(context.extensionUri, this.repositoryHistoryService);
    context.subscriptions.push(this.repositoryHistoryViewProvider);
    this.projectEnvironmentViewProvider = new ProjectEnvironmentViewProvider(
      this.projectEnvironmentService,
      this.outputChannel,
      context.extensionUri
    );
    this.standaloneServerViewProvider = new StandaloneServerViewProvider(
      this.standaloneServerService,
      this.outputChannel,
      () => this.refreshActionsView(),
      context.extensionUri
    );
    this.queryBuilderViewProvider = new QueryBuilderViewProvider(
      context.extensionUri,
      new QueryMetadataService()
    );
    this.aiSkillsInstaller = new AiSkillsInstaller(this.outputChannel);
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
    context.subscriptions.push(
      this.subsystemEditorViewProvider,
      this.projectEnvironmentViewProvider,
      this.standaloneServerViewProvider,
      this.queryBuilderViewProvider
    );
    this.treeSearchViewProvider = new TreeSearchViewProvider(context.extensionUri, {
      treeProvider: this.treeProvider,
      // Нативный TreeView демонтирован: статус поиска отображает сам webview.
      setTreeMessage: () => undefined,
      isProjectInitialized: () => this.isProjectInitialized(),
      getStandaloneServerStatus: () => this.standaloneServerService.getStatus(),
    });
    this.unloadedChangesScanner = new UnloadedChangesScanner(workspaceFolder.uri.fsPath);
    this.workingSetFilterController = new WorkingSetFilterController({
      scanner: this.unloadedChangesScanner,
      treeProvider: this.treeProvider,
      repositoryService: this.repositoryService,
      onDidChangeStatus: () => this.universalPanelViewProvider.refresh(),
      log: (message) => this.outputChannel.appendLine(message),
    });
    context.subscriptions.push(this.workingSetFilterController);
    this.universalPanelViewProvider = new UniversalPanelViewProvider(context.extensionUri, {
      state: context.workspaceState,
      treeProvider: this.treeProvider,
      // Нативный TreeView демонтирован: статус поиска отображает сам webview.
      setTreeMessage: () => undefined,
      isProjectInitialized: () => this.isProjectInitialized(),
      getStandaloneServerStatus: () => this.standaloneServerService.getStatus(),
      refreshStandaloneServerStatus: () => this.standaloneServerService.refreshHealth(),
      getProcessingState: () => this.treeProcessingState,
      gitMetadataStatusService: this.gitMetadataStatusService,
      refreshActionsView: () => this.refreshActionsView(),
      workingSetFilter: this.workingSetFilterController,
      selectPropertiesNode: (node) => this.propertiesViewProvider.selectNode(node),
      log: (message) => this.outputChannel.appendLine(message),
    });
    context.subscriptions.push(this.universalPanelViewProvider);

    this.changeDetector = new ConfigurationChangeDetector(workspaceFolder.uri.fsPath, undefined, {
      report: (timing) => this.outputChannel.appendLine(formatChangeDetectorTiming(timing)),
    });

    this.lspManager = new LspManager(context, this.outputChannel, async (binary) => {
      const result = await this.bslAnalyzerConfigService.prepareForStart({
        ...binary,
        projectInitialized: this.isProjectInitialized(),
      });
      const line = formatServiceExcludeLog(result);
      if (line) {
        this.outputChannel.appendLine(line);
      }
    });
    this.bslBaselineService = new BslDiagnosticsBaselineService(
      workspaceFolder.uri.fsPath,
      this.outputChannel,
      { describeBinary: () => this.lspManager.describeAnalyzerBinary() }
    );
    const extensionPackageJson = context.extension.packageJSON as { version?: string };
    this.mcpServer = new V8McpServer(
      this.buildMcpCommandServices(),
      this.configurationXmlEditor,
      workspaceFolder.uri.fsPath,
      typeof extensionPackageJson.version === 'string' ? extensionPackageJson.version : '0.0.0',
      this.debugSessionController
    );
    this.bslAnalyzerMcpService = new BslAnalyzerMcpService(
      this.outputChannel,
      () => this.lspManager.ensureAnalyzerBinary(),
      () => this.lspManager.getAnalyzerExecutablePath()
    );
    this.aiMcpViewProvider = new AiMcpViewProvider(
      context.extensionUri,
      workspaceFolder,
      this.outputChannel,
      this.mcpServer,
      this.bslAnalyzerMcpService,
      new AiSecretStorage(context.secrets),
      () => this.startMcpServer(true),
      () => this.mcpServer.stop()
    );
    context.subscriptions.push(this.mcpServer, this.bslAnalyzerMcpService, this.aiMcpViewProvider);
    this.fileCompareController = new FileCompareController(
      this.buildCommandServices(),
      () => this.workspaceGitRoot,
      this.onecRepositoryContentProvider
    );
  }

  /** Шаблоны доступны также в окне без папки проекта. */
  static bootstrapBslTemplates(context: vscode.ExtensionContext): void {
    const catalog = new BslTemplateCatalogWatcher(context);
    const integrations = createBslTemplateIntegrations(context, catalog);
    registerBslTemplateIntegrationCommands(context, integrations);
    context.subscriptions.push(catalog, registerBslTemplateCompletionProvider({
      list: (document) => catalog.snapshot(vscode.workspace.getWorkspaceFolder(document.uri)).entries,
      renderContext: (document, range) => {
        const active = vscode.window.activeTextEditor;
        return createRenderContext(document, range, active?.document === document ? active : undefined);
      },
      toSnippet: toSnippetString,
      interactiveCommand: INTERACTIVE_BSL_TEMPLATE_COMMAND
    }));
    context.subscriptions.push({ dispose: () => integrations.dispose() });
    registerBslTemplateCommands(context, catalog, (alias, folder) => integrations.resolveIssue(alias, folder));
    catalog.start();
  }

  /** Создаёт контейнер и регистрирует подсистемы рабочего проекта. */
  static async bootstrap(context: vscode.ExtensionContext, folder: vscode.WorkspaceFolder): Promise<Container> {
    // Перенос служебного каталога v8vscedit → onecdev — ДО создания сервисов: они читают
    // кэши и состояние хранилища уже из `.onecdev/`.
    const migrationLog = runLegacyServiceDirMigration(folder.uri.fsPath);
    const c = new Container(context, folder);
    for (const line of migrationLog) {
      c.outputChannel.appendLine(line);
    }
    c.wireUniversalPanelView();
    c.wireSupportWatcher();
    c.wireMetadataChangesView();
    c.wireFileCompareContext();
    void c.wireGitStateWatcher();
    c.wireConfigurationOperationContext();
    c.wireReadonlyGuard();
    c.wireConfigurationWatcher();
    c.wireConfigurationSourceWatcher();
    await refreshWithProgress(c.buildCommandServices());
    c.debugSessionController.register(context);
    c.wireCommands();
    registerRepositoryLockStatusPolling(context, c.buildCommandServices());
    c.wireMcpConfigurationWatcher();
    c.startMcpServer();
    c.wireLsp();
    c.startBslAnalyzerMcpServers();
    void c.sweepStaleOperationTemp();
    void c.sweepStaleOnecParamFiles();
    return c;
  }

  /**
   * Хвосты временных каталогов после аварийного завершения прошлой сессии. Асинхронно
   * и без ожидания: удаление забытой полной выгрузки не должно задерживать активацию.
   */
  private async sweepStaleOperationTemp(): Promise<void> {
    const { removed, failures } = await sweepStaleOperationTemp(this.workspaceFolder.uri.fsPath, new Date());
    if (removed.length > 0) {
      this.outputChannel.appendLine(`[init] удалены устаревшие временные каталоги операций: ${String(removed.length)}`);
    }
    for (const failure of failures) {
      this.outputChannel.appendLine(`[init][warn] очистка устаревших временных каталогов не удалась: ${failure}`);
    }
  }

  /**
   * Осиротевшие файлы параметров 1С в `os.tmpdir()` после аварийного завершения
   * Extension Host (интерактивный detach-запуск). Возраст защищает файл живого
   * процесса; вызывается при старте и деактивации.
   */
  private async sweepStaleOnecParamFiles(): Promise<void> {
    try {
      const removed = await pruneStaleOnecParamDirs(new Date(), STALE_OPERATION_TEMP_MAX_AGE_MS);
      if (removed.length > 0) {
        this.outputChannel.appendLine(`[init] удалены устаревшие файлы параметров 1С: ${String(removed.length)}`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.outputChannel.appendLine(`[init][warn] очистка устаревших файлов параметров 1С не удалась: ${message}`);
    }
  }

  /** Перечитывает список конфигураций в рабочей области */
  reloadEntries(report?: ReportProgress): Promise<void> {
    return this.reloadQueue.request(report);
  }

  private async reloadCurrentEntries({ report, observe, isCurrent }: ReloadPass): Promise<void> {
    const external = this.treeProvider.reloadExternalObjects(false).catch((error: unknown) => {
      this.outputChannel.appendLine(`Не удалось прочитать внешние объекты: ${String(error)}`);
    });
    const startedAt = performance.now();
    const rootPath = this.workspaceFolder.uri.fsPath;
    const entries = this.measurePhase('поиск конфигураций', () => findConfigurations(rootPath), (found) =>
      `найдено ${String(found.length)}`
    );
    // Пустой/отсутствующий env.json ломает чтение настроек хранилища и весь
    // навигатор. В реальном проекте (есть выгрузки) доинициализируем его тем же
    // шаблоном, что и при создании проекта.
    if (entries.length > 0 && ensureEnvJson(rootPath)) {
      this.outputChannel.appendLine('[init] env.json отсутствовал или был пуст — создан из шаблона');
    }
    this.basedOnXmlService.invalidate();
    const cacheStart = performance.now();
    let phase = 'Подготовка кэшей';
    const update = (done?: number): void => {
      if (isCurrent()) {
        report?.({ operation: 'Чтение конфигураций', phase, step: 1, steps: 2, files: done === undefined ? undefined : { done } });
      }
    };
    update();
    const [prepared] = await Promise.all([prepareCaches(rootPath, entries, message => {
      this.outputChannel.appendLine(`[init] ${message}`);
      phase = message;
      update();
    }, done => update(done), observe(entries)), external]);
    if (!isCurrent()) {
      return;
    }
    for (const timing of prepared.timings) {
      this.outputChannel.appendLine(formatChangeDetectorTiming(timing));
    }
    if (prepared.created > 0) {
      this.outputChannel.appendLine(`[hash-cache] Создано первичных кэшей: ${String(prepared.created)}`);
    }
    this.outputChannel.appendLine(formatPerfLine('подготовка кэшей', performance.now() - cacheStart));
    report?.({ operation: 'Чтение конфигураций', phase: 'Обновление навигатора', step: 2, steps: 2 });
    // Состав корней конфигураций мог измениться (новая cfe / переименование),
    // поэтому кэш `findConfigRoot` нужно сбросить до перестроения дерева.
    this.repositoryService.invalidateConfigRootCache();
    // При полной замене выгрузки события XML могут быть подавлены самой операцией.
    this.gitMetadataDecorationProvider.refresh();
    const treeStart = performance.now();
    await this.treeProvider.updatePreparedEntries(entries, prepared.snapshots, isCurrent);
    if (!isCurrent()) {
      return;
    }
    this.outputChannel.appendLine(formatPerfLine('дерево метаданных', performance.now() - treeStart));
    // Состав корней выгрузки мог измениться — синхронизируем представление
    // изменений (заодно пересчитывается его модель git-статуса).
    this.changesConfigRoots = entries;
    this.measurePhase('панель изменений', () => this.metadataChangesViewProvider.updateConfigRoots());
    if (this.isProjectInitialized()) {
      this.bslAnalyzerConfigService.ensureExists(getExtensionRootPaths(entries));
    }
    this.restartLspOnRootsChange(entries);
    this.refreshChangedConfigurationState(prepared.changed);
    void this.workingSetFilterController.rescan();
    const hasCfe = entries.some((e) => e.kind === 'cfe');
    void vscode.commands.executeCommand('setContext', 'onecdev.hasCfeEntries', hasCfe);
    if (entries.length > 0) {
      void this.propertiesViewProvider.openByDefault().catch((error: unknown) => {
        this.outputChannel.appendLine(`[properties] ${String(error)}`);
      });
    }
    this.outputChannel.appendLine(`[init] Найдено конфигураций: ${String(entries.length)}`);
    this.outputChannel.appendLine(formatPerfLine('перечитывание конфигураций, итого', performance.now() - startedAt));
  }

  /**
   * bsl-analyzer выбирает корень конфигурации только при старте: без перезапуска после
   * появления `src/cf` он продолжает индексировать всю рабочую область (issue #104).
   * Служебный `.onecdev` с #112 исключён через `[source].exclude`, и watcher сервера его больше
   * не держит — перезапуск нужен именно для выбора корня, а не ради служебного каталога.
   */
  private restartLspOnRootsChange(entries: readonly ConfigEntry[]): void {
    const decision = this.bslAnalyzerRootTracker.observe(entries, this.lspManager.mode !== 'off');
    if (!decision.restart) {
      return;
    }
    this.outputChannel.appendLine('[lsp] Появилась основная конфигурация — перезапуск bsl-analyzer');
    void this.lspManager.restart().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      this.outputChannel.appendLine(`[lsp] Не удалось перезапустить bsl-analyzer: ${message}`);
    });
  }

  /**
   * Строка `[perf]` на синхронную фазу reloadEntries: по логу реальной выгрузки
   * видно, что именно тормозит активацию (см. docs/architecture.md).
   */
  private measurePhase<T>(label: string, run: () => T, details?: (result: T) => string): T {
    return measurePerfPhase(() => performance.now(), (line) => this.outputChannel.appendLine(line), label, run, details);
  }

  async deactivate(): Promise<void> {
    // Статус-бар хранилища создаётся лениво и не попадает в subscriptions —
    // диспозим его явно, наравне с disposeCachedAgentOperationServices.
    disposeRepositoryCommandStatusBar();
    await Promise.allSettled([
      this.debugSessionController.closeAll(),
      this.mcpServer.stop(),
      this.bslAnalyzerMcpService.stopAll(),
      disposeCachedAgentOperationServices(),
      this.lspManager.stop(),
      this.sweepStaleOnecParamFiles(),
    ]);
  }

  private wireUniversalPanelView(): void {
    this.propertiesViewProvider.register();
    this.context.subscriptions.push(
      vscode.window.registerWebviewViewProvider(
        UniversalPanelViewProvider.viewType,
        this.universalPanelViewProvider,
        { webviewOptions: { retainContextWhenHidden: true } }
      )
    );
  }

  private wireSupportWatcher(): void {
    registerSupportWatcher(
      this.workspaceFolder,
      this.context,
      this.supportService,
      () => this.treeProvider.refresh()
    );
  }

  /** Доступность сравнения файла зависит от активного редактора, хранилища и Git. */
  private wireFileCompareContext(): void {
    this.context.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor(() => this.fileCompareController.refreshContext()),
      vscode.workspace.onDidCloseTextDocument(({ uri }) => this.onecRepositoryContentProvider.release(uri)),
      this.repositoryService.onDidChangeConnection(() => this.fileCompareController.refreshContext())
    );
    this.fileCompareController.refreshContext();
  }

  /**
   * Контекст enablement команд импорта/обновления выставляется только отсюда:
   * guard общий для всех путей (включая синхронизацию с хранилищем), поэтому
   * команды гаснут, какая бы из операций его ни заняла.
   */
  private wireConfigurationOperationContext(): void {
    const subscription = this.configurationOperationGuard.onDidChangeBusy((busy) => {
      // Отказ setContext асинхронный — onListenerError guard'а его не увидит,
      // поэтому логируем здесь, иначе рассинхрон enablement остался бы немым.
      vscode.commands.executeCommand('setContext', 'onecdev.isUpdatingConfigurations', busy).then(
        undefined,
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          this.outputChannel.appendLine(`[guard][error] setContext: ${message}`);
        }
      );
    });
    this.context.subscriptions.push(subscription);
  }

  private wireCommands(): void {
    registerCommands(this.context, this.buildCommandServices(), this.debugSessionController);
  }

  private buildCommandServices(): CommandServices {
    return {
      ...this.buildMcpCommandServices(),
      aiMcpViewProvider: this.aiMcpViewProvider,
      universalPanelViewProvider: this.universalPanelViewProvider,
      fileCompareController: this.fileCompareController,
    };
  }

  /**
   * Доступ к сервисам для E2E-тестов: раннер открывает example/<версия> как
   * workspace, получает Container через `activate`-экспорт и гоняет реальные
   * сервисы/команды (создание → загрузка в базу → правка → удаление). Не для
   * прод-кода — только тестовый харнесс.
   */
  getServicesForTests(): CommandServices {
    return this.buildCommandServices();
  }

  private buildMcpCommandServices(): Omit<CommandServices, 'aiMcpViewProvider'> {
    return {
      treeProvider: this.treeProvider,
      workspaceFolder: this.workspaceFolder,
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
      reloadEntries: report => this.reloadEntries(report),
      propertiesViewProvider: this.propertiesViewProvider,
      subsystemEditorViewProvider: this.subsystemEditorViewProvider,
      outputChannel: this.outputChannel,
      supportService: this.supportService,
      repositoryService: this.repositoryService,
      projectSecretStorage: this.projectSecretStorage,
      repositoryConnectionViewProvider: this.repositoryConnectionViewProvider,
      repositoryCommitViewProvider: this.repositoryCommitViewProvider,
      formatStringViewProvider: this.formatStringViewProvider,
      repositoryHistoryService: this.repositoryHistoryService,
      repositoryHistoryViewProvider: this.repositoryHistoryViewProvider,
      bslAnalyzerConfigService: this.bslAnalyzerConfigService,
      bslBaselineService: this.bslBaselineService,
      lspManager: this.lspManager,
      projectEnvironmentViewProvider: this.projectEnvironmentViewProvider,
      standaloneServerService: this.standaloneServerService,
      standaloneServerViewProvider: this.standaloneServerViewProvider,
      queryBuilderViewProvider: this.queryBuilderViewProvider,
      aiSkillsInstaller: this.aiSkillsInstaller,
      refreshChangedConfigurationState: () => this.refreshChangedConfigurationState(),
      markChangedConfigurationByFiles: (filePaths) => this.markChangedConfigurationByFiles(filePaths),
      getChangedConfigurations: () => this.getChangedConfigurations(),
      scanUnloadedChanges: (entry, onFiles) => this.unloadedChangesScanner.scan(entry, onFiles),
      markConfigurationsClean: (rootPaths) => this.markConfigurationsClean(rootPaths),
      suppressConfigurationReloadForFiles: (filePaths) => this.suppressConfigurationReloadForFiles(filePaths),
      revealTreeNode: (predicate, rootPath) =>
        Promise.resolve(this.universalPanelViewProvider.revealNode(predicate, rootPath) === 'revealed'),
      // Нативный TreeView демонтирован: статус-сообщения дерева больше некуда выводить.
      setTreeMessage: () => undefined,
      setTreeProcessingState: (state) => this.setTreeProcessingState(state),
      refreshActionsView: () => this.refreshActionsView(),
      configurationOperationGuard: this.configurationOperationGuard,
    };
  }

  private wireConfigurationWatcher(): void {
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(this.workspaceFolder, 'src/**/Configuration.xml'),
      false,
      false,
      false
    );

    const onConfigChange = (uri: vscode.Uri) => {
      if (isWorkspaceServicePath(this.workspaceFolder.uri.fsPath, uri.fsPath)) {
        return;
      }
      if (this.consumeSuppressedConfigurationReload(uri.fsPath)) {
        return;
      }
      // Событие надёжнее отпечатка при замене XML того же размера в пределах одного тика ФС.
      void this.reloadQueue.request(undefined, path.dirname(uri.fsPath)).catch((error: unknown) => {
        this.outputChannel.appendLine(`Не удалось перечитать конфигурации: ${String(error)}`);
      });
    };

    watcher.onDidCreate(onConfigChange, null, this.context.subscriptions);
    watcher.onDidDelete(onConfigChange, null, this.context.subscriptions);
    watcher.onDidChange(onConfigChange, null, this.context.subscriptions);
    this.context.subscriptions.push(watcher);
  }

  private setTreeProcessingState(state: UniversalPanelProcessingState): void {
    this.treeProcessingState = state;
    this.universalPanelViewProvider.refresh();
  }

  private refreshActionsView(): void {
    this.treeSearchViewProvider.refresh();
    this.universalPanelViewProvider.refresh();
  }

  private afterSubsystemContentMutation(
    changedFiles: string[],
    refreshProperties: () => void
  ): void {
    if (changedFiles.length === 0) {
      return;
    }
    this.suppressConfigurationReloadForFiles(changedFiles);
    this.markChangedConfigurationByFiles(changedFiles);
    const refreshed = this.treeProvider.refreshCacheForFiles(changedFiles);
    if (!refreshed) {
      this.treeProvider.refresh();
    }
    refreshProperties();
    this.refreshActionsView();
  }

  private wireConfigurationSourceWatcher(): void {
    const xmlWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(this.workspaceFolder, 'src/**/*.xml'),
      false,
      false,
      false
    );
    const bslWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(this.workspaceFolder, 'src/**/*.bsl'),
      false,
      false,
      false
    );
    const textTemplateWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(this.workspaceFolder, 'src/**/Ext/Template.txt'),
      false,
      false,
      false
    );
    const binaryTemplateWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(this.workspaceFolder, 'src/**/Ext/Template.bin'),
      false,
      false,
      false
    );
    const htmlTemplateWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(this.workspaceFolder, 'src/**/Ext/Template/*.html'),
      false,
      false,
      false
    );

    const hashCacheWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(this.workspaceFolder, '.onecdev/cache/*.json')
    );
    const onHashCacheChange = (uri: vscode.Uri): void => {
      // Запись эталона бывает и без правки исходников, например при освобождении
      // объекта. Изменения stat-индекса самого фильтра не должны запускать пересчёт.
      if (/^[a-f0-9]{40}\.json$/.test(path.basename(uri.fsPath))) {
        void this.workingSetFilterController.rescan();
      }
    };
    this.context.subscriptions.push(
      hashCacheWatcher,
      hashCacheWatcher.onDidCreate(onHashCacheChange),
      hashCacheWatcher.onDidChange(onHashCacheChange),
      hashCacheWatcher.onDidDelete(onHashCacheChange),
    );

    const onSourceChange = (uri: vscode.Uri) => {
      if (isWorkspaceServicePath(this.workspaceFolder.uri.fsPath, uri.fsPath)) {
        return;
      }
      if (!this.consumeSuppressedConfigurationReload(uri.fsPath) && this.reloadQueue.sourceChanged(uri.fsPath)) {
        return;
      }
      this.scheduleChangedConfigurationStateRefresh(uri);
      // Пока открыто окно операции с базой, её записи учтёт полный пересчёт по его закрытии.
      if (!this.cleanWindow.isOpenFor(uri.fsPath)) {
        this.workingSetFilterController.notifyFileChanged(uri.fsPath);
      }
      if (path.extname(uri.fsPath).toLowerCase() === '.xml') {
        this.basedOnXmlService.invalidate();
        // Корневой XML уже обслуживается отдельным watcher с фоновой пересборкой снимка.
        if (path.basename(uri.fsPath) !== 'Configuration.xml') {
          this.scheduleTreeCacheRefresh(uri.fsPath);
        }
      } else {
        this.scheduleDecorationRefresh();
      }
    };
    for (const watcher of [xmlWatcher, bslWatcher, textTemplateWatcher, binaryTemplateWatcher, htmlTemplateWatcher]) {
      watcher.onDidCreate((uri) => onSourceChange(uri), null, this.context.subscriptions);
      watcher.onDidDelete((uri) => onSourceChange(uri), null, this.context.subscriptions);
      watcher.onDidChange((uri) => onSourceChange(uri), null, this.context.subscriptions);
      this.context.subscriptions.push(watcher);
    }
  }

  /**
   * Регистрирует webview-представление «Изменения метаданных» и провайдер левой
   * стороны diff (`onec-git`). Обновление подвешено на тот же путь, что и
   * git-декорации навигатора (`scheduleDecorationRefresh`), плюс смену состава
   * рабочих папок — модель `git status` не пересчитывается на hot path.
   */
  private wireMetadataChangesView(): void {
    this.context.subscriptions.push(
      vscode.window.registerWebviewViewProvider(
        MetadataChangesViewProvider.viewType,
        this.metadataChangesViewProvider,
        { webviewOptions: { retainContextWhenHidden: true } }
      ),
      vscode.workspace.registerTextDocumentContentProvider(ONEC_GIT_SCHEME, this.onecGitContentProvider),
      vscode.workspace.registerTextDocumentContentProvider(ONEC_REPOSITORY_SCHEME, this.onecRepositoryContentProvider),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.metadataChangesViewProvider.refresh();
      })
    );
  }

  private wireGitDecorationWatcher(gitRoot: string): vscode.Disposable {
    // База — реальный git toplevel, а не корень рабочей папки:
    // выгрузка 1С может лежать в подкаталоге репозитория, тогда `.git` находится
    // выше `workspaceFolder`. `.git/logs/HEAD` ловит commit/reset/checkout,
    // которые не всегда трогают `HEAD`/`index` наблюдаемым fs-событием.
    const gitBase = vscode.Uri.file(gitRoot);
    const watchers = [
      new vscode.RelativePattern(gitBase, '.git/HEAD'),
      new vscode.RelativePattern(gitBase, '.git/index'),
      new vscode.RelativePattern(gitBase, '.git/packed-refs'),
      new vscode.RelativePattern(gitBase, '.git/logs/HEAD'),
      new vscode.RelativePattern(gitBase, '.git/refs/**'),
    ].map((pattern) => vscode.workspace.createFileSystemWatcher(pattern, false, false, false));

    for (const watcher of watchers) {
      watcher.onDidCreate(() => this.scheduleDecorationRefresh());
      watcher.onDidDelete(() => this.scheduleDecorationRefresh());
      watcher.onDidChange(() => this.scheduleDecorationRefresh());
    }
    return vscode.Disposable.from(...watchers);
  }

  /**
   * Подписывается на события встроенного Git-расширения (`vscode.git`) —
   * надёжный сигнал stage/unstage/commit/checkout/rebase, который fs-вотчер
   * `.git/*` ловит не всегда. Fs-вотчер остаётся fallback'ом; активацию
   * расширения не блокирует (все ошибки — только в лог).
   */
  private async wireGitStateWatcher(): Promise<void> {
    let api: GitApiLike | undefined;
    try {
      const ext = vscode.extensions.getExtension<GitExtensionLike['exports']>('vscode.git');
      if (ext) {
        if (!ext.isActive) {
          await ext.activate();
        }
        if (ext.exports.enabled) {
          api = ext.exports.getAPI(1);
        }
      }
    } catch (error) {
      // Если встроенный Git недоступен, корень проверяется один раз.
      this.outputChannel.appendLine(`[git-state] Git Extension API недоступен: ${String(error)}`);
    }
    const workspaceRoot = this.workspaceFolder.uri.fsPath;
    const observer = new GitStateObserver(
      api,
      workspaceRoot,
      () => this.scheduleDecorationRefresh(),
      (gitRoot) => {
        this.workspaceGitRoot = gitRoot;
        this.gitMetadataStatusService.setGitRoot(gitRoot);
        this.metadataChangesViewProvider.setGitRoot(gitRoot);
        this.gitDecorationWatcher?.dispose();
        this.gitDecorationWatcher = gitRoot ? this.wireGitDecorationWatcher(gitRoot) : undefined;
        void vscode.commands.executeCommand('setContext', 'onecdev.hasGitRepository', gitRoot !== null);
        this.fileCompareController.refreshContext();
        this.scheduleDecorationRefresh();
      }
    );
    this.context.subscriptions.push(observer);
    observer.start();
  }

  private scheduleChangedConfigurationStateRefresh(uri?: vscode.Uri): void {
    // События файлов, записанных самим импортом/обновлением, watcher доставляет с
    // задержкой — уже после markConfigurationsClean. Пока окно тишины открыто,
    // такое событие игнорируется целиком: хеш-кэш операция только что
    // актуализировала, а пересчёт detect (stat-проход по всей выгрузке, в худшем
    // случае — без stat-индекса — ещё и хеширование каждого файла) на каждое из
    // тысяч событий заблокировал бы Extension Host.
    // Отложенный фоновый пересчёт по окончании окна ставит markConfigurationsClean.
    if (uri && this.cleanWindow.isOpenFor(uri.fsPath)) {
      return;
    }
    if (uri && this.markChangedConfigurationByFile(uri.fsPath)) {
      return;
    }
    if (this.changeStateTimer) {
      return;
    }
    this.changeStateTimer = setTimeout(() => {
      this.changeStateTimer = undefined;
      this.refreshChangedConfigurationState();
    }, 1_000);
  }

  private scheduleTreeCacheRefresh(filePath: string): void {
    if (!this.treeProvider.getEntries().some((entry) => isPathInside(filePath, entry.rootPath))) {
      return;
    }

    if (this.consumeSuppressedConfigurationReload(filePath)) {
      return;
    }

    this.pendingTreeCacheFiles.add(filePath);
    if (this.treeCacheTimer) {
      return;
    }

    this.treeCacheTimer = setTimeout(() => {
      this.treeCacheTimer = undefined;
      const filePaths = [...this.pendingTreeCacheFiles];
      this.pendingTreeCacheFiles.clear();
      const refreshed = this.refreshTreeCacheForFiles(filePaths);
      if (!refreshed) {
        this.scheduleDecorationRefresh();
      }
    }, 500);
  }

  private refreshTreeCacheForFiles(filePaths: string[]): boolean {
    try {
      const refreshed = this.treeProvider.refreshCacheForFiles(filePaths);
      this.gitMetadataDecorationProvider.refresh();
      this.metadataChangesViewProvider.refresh();
      return refreshed;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.outputChannel.appendLine(`[meta-cache] Не удалось обновить кэш дерева: ${message}`);
      return false;
    }
  }

  private scheduleDecorationRefresh(): void {
    if (this.decorationRefreshTimer) {
      return;
    }

    this.decorationRefreshTimer = setTimeout(() => {
      this.decorationRefreshTimer = undefined;
      this.gitMetadataDecorationProvider.refresh();
      this.treeProvider.refreshDecorations();
      this.metadataChangesViewProvider.refresh();
    }, 500);
  }

  private refreshChangedConfigurationState(changed = this.changeDetector.detect(this.treeProvider.getEntries())): void {
    this.changedConfigurations = changed;
    void vscode.commands.executeCommand(
      'setContext',
      'onecdev.hasChangedConfigurations',
      changed.length > 0
    );
  }

  private markChangedConfigurationByFiles(filePaths: string[]): void {
    const countsByRoot = new Map<string, { entry: ConfigEntry; count: number }>();
    for (const filePath of filePaths) {
      const entry = this.treeProvider
        .getEntries()
        .find((item) => isPathInside(filePath, item.rootPath));
      if (!entry) {
        continue;
      }

      const key = pathKey(entry.rootPath);
      const current = countsByRoot.get(key);
      countsByRoot.set(key, {
        entry,
        count: (current?.count ?? 0) + 1,
      });
    }

    for (const { entry, count } of countsByRoot.values()) {
      this.markChangedConfiguration(entry, count);
    }
  }

  /** Проверка по запросу команды: не зависит от окна тишины и доставки событий watcher. */
  private getChangedConfigurations(): ChangedConfiguration[] {
    this.refreshChangedConfigurationState();
    return [...this.changedConfigurations];
  }

  private markConfigurationsClean(rootPaths: string[]): void {
    if (rootPaths.length === 0) {
      return;
    }
    // Watcher доставит события файлов, записанных операцией, уже после этой точки.
    // Окно тишины гасит их, а по его закрытии ровно один раз пересчитывается
    // фактическое состояние по хеш-кэшу — так правка, сделанная пользователем
    // во время окна, не теряется, а пересчёт не запускается на каждое событие watcher.
    this.cleanWindow.open(rootPaths);
    void this.workingSetFilterController.rescan();
    if (this.cleanWindowSettleTimer) {
      clearTimeout(this.cleanWindowSettleTimer);
    }
    this.cleanWindowSettleTimer = setTimeout(() => {
      this.cleanWindowSettleTimer = undefined;
      this.refreshChangedConfigurationState();
      // Операция с базой обновила хеш-кэш — базовую линию фильтра «изменённые и захваченные».
      void this.workingSetFilterController.rescan();
    }, ConfigurationCleanWindow.defaultDurationMs + 1_000);
    const clean = new Set(rootPaths.map((item) => pathKey(item)));
    this.changedConfigurations = this.changedConfigurations.filter(
      (item) => !clean.has(pathKey(item.rootPath))
    );
    void vscode.commands.executeCommand(
      'setContext',
      'onecdev.hasChangedConfigurations',
      this.changedConfigurations.length > 0
    );
  }

  private markChangedConfigurationByFile(filePath: string): boolean {
    const entry = this.treeProvider
      .getEntries()
      .find((item) => isPathInside(filePath, item.rootPath));
    if (!entry) {
      return false;
    }

    this.markChangedConfiguration(entry, 1);
    return true;
  }

  private markChangedConfiguration(entry: ConfigEntry, changedFilesCount: number): void {
    const existing = this.changedConfigurations.find((item) => item.rootPath === entry.rootPath);
    if (existing) {
      existing.changedFilesCount = Math.max(existing.changedFilesCount, changedFilesCount);
    } else {
      this.changedConfigurations = [
        ...this.changedConfigurations,
        this.changeDetector.describe(entry, changedFilesCount),
      ].sort((left, right) => {
        if (left.kind !== right.kind) {
          return left.kind === 'cf' ? -1 : 1;
        }
        return left.name.localeCompare(right.name);
      });
    }

    void vscode.commands.executeCommand('setContext', 'onecdev.hasChangedConfigurations', true);
  }

  private suppressConfigurationReloadForFiles(filePaths: string[]): void {
    const expiresAt = Date.now() + 5_000;
    for (const filePath of filePaths) {
      this.suppressedConfigurationReloads.set(pathKey(filePath), expiresAt);
    }
  }

  private consumeSuppressedConfigurationReload(filePath: string): boolean {
    const key = pathKey(filePath);
    const expiresAt = this.suppressedConfigurationReloads.get(key);
    if (!expiresAt) {
      return false;
    }

    if (expiresAt < Date.now()) {
      this.suppressedConfigurationReloads.delete(key);
      return false;
    }

    return true;
  }

  /**
   * Точечно обновляет кэш метаданных после переименования объекта и сразу обновляет дерево.
   * Подавляет полную перестройку кэша, которую иначе вызвал бы watcher на Configuration.xml.
   */
  private handleAfterRename(configRoot: string, oldXmlPath: string, newXmlPath: string): void {
    const configXmlPath = path.join(configRoot, 'Configuration.xml');
    this.suppressConfigurationReloadForFiles([configXmlPath]);

    const entry = this.treeProvider.getEntries().find(
      (e) => pathKey(e.rootPath) === pathKey(configRoot)
    );

    if (entry) {
      try {
        updateMetadataCacheAfterRename(this.workspaceFolder.uri.fsPath, entry, oldXmlPath, newXmlPath);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.outputChannel.appendLine(`[meta-cache] Точечное обновление кэша при переименовании не удалось: ${message}`);
      }
    }

    this.treeProvider.refresh();
  }

  private wireReadonlyGuard(): void {
    const guard = new BslReadonlyGuard(this.supportService, this.repositoryService, this.outputChannel);
    // Контроллер снимает/ставит readonly уже открытым вкладкам при смене захватов:
    // сам guard реагирует только на открытие документа.
    const controller = new EditorReadonlyController(this.repositoryService, this.supportService, guard, this.outputChannel);
    this.context.subscriptions.push(guard.register(), controller.register());
  }

  private wireLsp(): void {
    this.lspManager.registerCommands();
    this.lspManager.startWithAutoUpdate();
  }

  private wireMcpConfigurationWatcher(): void {
    this.context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (!event.affectsConfiguration('onecdev.mcp') && !event.affectsConfiguration('onecdev.aiMcp')) {
          return;
        }
        if (event.affectsConfiguration('onecdev.mcp')) {
          this.mcpServer
            .stop()
            .then(() => this.startMcpServer())
            .catch((error: unknown) => {
              // Интеграционный путь, без unit-арнеса: при ошибке stop НЕ рестартуем
              // сервер, чтобы не словить двойной bind порта — только логируем.
              /* c8 ignore next 3 */
              this.outputChannel.appendLine(
                `[mcp][error] не удалось перезапустить MCP-сервер: ${error instanceof Error ? error.message : String(error)}`
              );
            });
        }
        if (event.affectsConfiguration('onecdev.aiMcp')) {
          this.startBslAnalyzerMcpServers();
        }
        this.aiMcpViewProvider.refresh();
      })
    );
  }

  private startMcpServer(force = false): void {
    const config = vscode.workspace.getConfiguration('onecdev');
    if (!force && !config.get<boolean>('mcp.enabled', true)) {
      this.outputChannel.appendLine('[mcp] Автозапуск отключён настройкой onecdev.mcp.enabled');
      return;
    }

    const host = config.get<string>('mcp.host', '127.0.0.1');
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
      this.outputChannel.appendLine(`[mcp][warn] Небезопасный адрес "${host}" отклонён, используется 127.0.0.1.`);
    }
    const port = config.get<number>('mcp.port', 38481);
    const options: V8McpServerOptions = {
      host: host === '127.0.0.1' || host === 'localhost' || host === '::1' ? host : '127.0.0.1',
      port,
    };
    void this.mcpServer
      .start(options)
      .then((result) => this.handleMcpStartResult(result, options))
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.outputChannel.appendLine(`[mcp][error] ${message}`);
      });
  }

  /**
   * Обрабатывает исход старта MCP-сервера. Ветвление «конфликт → намерение
   * диалога» вынесено в чистый `buildMcpConflictPrompt`/`resolveMcpConflictAction`
   * (`infra/mcp`, покрыто unit-ом); здесь остаётся только исполнение через vscode.
   */
  private async handleMcpStartResult(result: McpStartResult, options: V8McpServerOptions): Promise<void> {
    if (result.kind === 'started' || result.kind === 'reuse') {
      return;
    }
    const prompt = buildMcpConflictPrompt(result, options.port);
    /* c8 ignore start — чисто-диалоговый vscode-путь: показ окна и исполнение выбора; логика ветвления покрыта unit-тестами McpConflictPrompt */
    const picked = await vscode.window.showWarningMessage(prompt.message, ...prompt.actions);
    const action = resolveMcpConflictAction(picked);
    if (action === 'force-restart') {
      const restarted = await this.mcpServer.forceRestart(options);
      await this.handleMcpStartResult(restarted, options);
      return;
    }
    if (action === 'change-port') {
      await vscode.commands.executeCommand('workbench.action.openSettings', 'onecdev.mcp.port');
    }
    /* c8 ignore stop */
  }

  private startBslAnalyzerMcpServers(): void {
    void this.aiMcpViewProvider
      // Сначала переносим устаревшие секреты в SecretStorage и чистим
      // settings.json, затем запускаем MCP с разрешёнными секретами.
      .migrateLegacySecrets()
      .then(() => this.aiMcpViewProvider.getResolvedSettings())
      .then((settings) => this.bslAnalyzerMcpService.applyAutoStart(settings))
      .then(() => {
        this.aiMcpViewProvider.refresh();
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.outputChannel.appendLine(`[bsl-mcp][error] ${message}`);
        this.aiMcpViewProvider.refresh();
      });
  }

  private isProjectInitialized(): boolean {
    const rootPath = this.workspaceFolder.uri.fsPath;
    return (
      fs.existsSync(path.join(rootPath, 'env.json')) &&
      isDirectory(path.join(rootPath, 'src', 'cf')) &&
      isDirectory(path.join(rootPath, 'src', 'cfe'))
    );
  }
}

function isPathInside(filePath: string, rootPath: string): boolean {
  return isPathInsideRoot(rootPath, filePath);
}

function getExtensionRootPaths(entries: ConfigEntry[]): string[] {
  return entries
    .filter((entry) => entry.kind === 'cfe')
    .map((entry) => entry.rootPath);
}

function isDirectory(directoryPath: string): boolean {
  try {
    return fs.statSync(directoryPath).isDirectory();
  } catch {
    return false;
  }
}

