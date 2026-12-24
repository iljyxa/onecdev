import * as vscode from 'vscode';
import * as path from 'path';
import type { ConfigEntry } from './domain/Configuration';
import { updateMetadataCacheAfterRename } from './infra/cache/MetadataCache';
import { refreshWithProgress } from './ui/commands/operationProgress';
import { ConfigurationOperationGuard } from './infra/process/ConfigurationOperationGuard';
import { pruneStaleOnecParamDirs } from './infra/process/OnecParamFile';
import { STALE_OPERATION_TEMP_MAX_AGE_MS } from './infra/process/StaleOperationTempSweep';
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
import { GitMetadataDecorationProvider } from './ui/tree/decorations/GitMetadataDecorationProvider';
import { LspManager } from './lsp/LspManager';
import { RepositoryCommitViewProvider } from './ui/views/RepositoryCommitViewProvider';
import { FormatStringViewProvider } from './ui/views/formatString/FormatStringViewProvider';
import { QueryBuilderViewProvider } from './ui/views/queryBuilder/QueryBuilderViewProvider';
import { QueryMetadataService } from './infra/query/QueryMetadataService';
import { RepositoryConnectionViewProvider } from './ui/views/RepositoryConnectionViewProvider';
import { RepositoryHistoryViewProvider } from './ui/views/repositoryHistory/RepositoryHistoryViewProvider';
import { ProjectEnvironmentViewProvider } from './ui/views/environment/ProjectEnvironmentViewProvider';
import { StandaloneServerViewProvider } from './ui/views/standalone/StandaloneServerViewProvider';
import { UniversalPanelViewProvider } from './ui/views/universal/UniversalPanelViewProvider';
import { V8McpServer, type V8McpServerOptions, type McpStartResult } from './ui/mcp/V8McpServer';
import { buildMcpConflictPrompt, resolveMcpConflictAction } from './infra/mcp/McpConflictPrompt';
import { BslAnalyzerMcpService } from './ui/mcp/BslAnalyzerMcpService';
import { AiMcpViewProvider } from './ui/views/ai/AiMcpViewProvider';
import { AiSecretStorage } from './infra/ai/AiSecretStorage';
import { disposeCachedAgentOperationServices } from './ui/commands/ext/ExtensionCommandRunner';
import { disposeRepositoryCommandStatusBar } from './ui/commands/repository/RepositoryCommandRunner';
import { MetadataChangesViewProvider } from './ui/views/changes/MetadataChangesViewProvider';
import { OnecGitContentProvider, ONEC_GIT_SCHEME } from './ui/git/OnecGitContentProvider';
import { OnecRepositoryContentProvider, ONEC_REPOSITORY_SCHEME } from './ui/git/OnecRepositoryContentProvider';
import { FileCompareController } from './ui/commands/fileCompare/FileCompareController';
import { pathKey } from './infra/fs/PathKey';
import { BslAnalyzerRootTracker, formatServiceExcludeLog } from './infra/environment';
import {
  ProjectContextRuntime,
  createNoopProjectHooks,
  type ProjectContextHooks,
  type ProjectSharedServices,
} from './ui/workspace/ProjectContextRuntime';
import { WorkspaceProjects } from './ui/workspace/WorkspaceProjects';
import type { GitApiLike, GitExtensionLike } from './ui/git/gitExtensionApi';

/**
 * Композиционный корень расширения. Собирает оконные регистрации и создаёт
 * проектные контексты через {@link WorkspaceProjects}; `extension.ts` остаётся
 * тонким. Проектные ресурсы (дерево, наблюдатели, привязка, таймеры) живут в
 * контексте папки, оконные (guard, LSP, MCP, команды, webview) — здесь.
 */
export class Container {
  readonly outputChannel: vscode.OutputChannel;
  readonly configurationOperationGuard: ConfigurationOperationGuard;
  private readonly workspaceProjects: WorkspaceProjects;
  private primaryContext: ProjectContextRuntime | undefined;

  private gitMetadataDecorationProvider!: GitMetadataDecorationProvider;
  private metadataChangesViewProvider!: MetadataChangesViewProvider;
  private onecGitContentProvider!: OnecGitContentProvider;
  private onecRepositoryContentProvider!: OnecRepositoryContentProvider;
  private fileCompareControllerValue: FileCompareController | undefined;
  private repositoryConnectionViewProvider!: RepositoryConnectionViewProvider;
  private repositoryCommitViewProvider!: RepositoryCommitViewProvider;
  private formatStringViewProvider!: FormatStringViewProvider;
  private queryBuilderViewProvider!: QueryBuilderViewProvider;
  private repositoryHistoryViewProvider!: RepositoryHistoryViewProvider;
  private projectEnvironmentViewProvider!: ProjectEnvironmentViewProvider;
  private standaloneServerViewProvider!: StandaloneServerViewProvider;
  private propertiesViewProvider!: PropertiesViewProvider;
  private subsystemEditorViewProvider!: SubsystemEditorViewProvider;
  private treeSearchViewProvider!: TreeSearchViewProvider;
  private universalPanelViewProvider!: UniversalPanelViewProvider;
  private mcpServerValue: V8McpServer | undefined;
  private bslAnalyzerMcpServiceValue: BslAnalyzerMcpService | undefined;
  private aiMcpViewProviderValue: AiMcpViewProvider | undefined;
  private lspManagerValue: LspManager | undefined;
  private readonly bslAnalyzerRootTracker = new BslAnalyzerRootTracker();
  private closed = false;

  private constructor(private readonly context: vscode.ExtensionContext) {
    this.outputChannel = vscode.window.createOutputChannel('1С Редактор');
    context.subscriptions.push(this.outputChannel);
    this.configurationOperationGuard = new ConfigurationOperationGuard((error) => {
      const message = error instanceof Error ? error.message : String(error);
      this.outputChannel.appendLine(`[guard][error] ${message}`);
    });
    this.outputChannel.appendLine('[init] Расширение активировано');
    this.workspaceProjects = new WorkspaceProjects((folder, id) => this.createProjectContext(folder, id));
  }

  get debugSessionController(): ProjectContextRuntime['debugSessionController'] {
    return this.requirePrimary().debugSessionController;
  }

  get mcpServer(): V8McpServer {
    return this.requireMcpServer();
  }

  get lspManager(): LspManager | undefined {
    return this.lspManagerValue;
  }

  private requireMcpServer(): V8McpServer {
    const server = this.mcpServerValue;
    if (!server) {
      throw new Error('MCP-сервер ещё не создан');
    }
    return server;
  }

  private requireLspManager(): LspManager {
    const manager = this.lspManagerValue;
    if (!manager) {
      throw new Error('LSP-менеджер ещё не создан');
    }
    return manager;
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

  /** Создаёт контейнер и регистрирует оконные подсистемы рабочего проекта. */
  static async bootstrap(
    context: vscode.ExtensionContext,
    folders: readonly vscode.WorkspaceFolder[]
  ): Promise<Container> {
    const container = new Container(context);
    await container.start(folders);
    return container;
  }

  private async start(folders: readonly vscode.WorkspaceFolder[]): Promise<void> {
    void this.sweepStaleOnecParamFiles();
    await this.workspaceProjects.updateFolders(folders);
    const primary = this.primaryContext;
    if (!primary) {
      this.wireCommandsWithoutProject();
      return;
    }
    this.wireUniversalPanelView();
    this.wireMetadataChangesView();
    this.wireFileCompareContext();
    this.wireConfigurationOperationContext();
    await primary.ready;
    if (this.closed) {
      return;
    }
    primary.debugSessionController.register(this.context);
    this.wireCommands();
    this.wireMcpConfigurationWatcher();
    this.startMcpServer();
    this.wireLsp();
    this.startBslAnalyzerMcpServers();
  }

  private createProjectContext(folder: vscode.WorkspaceFolder, id: string): ProjectContextRuntime {
    const isPrimary = !this.primaryContext;
    const runtime = new ProjectContextRuntime({
      id,
      folder,
      extensionContext: this.context,
      outputChannel: this.outputChannel,
      operationGuard: this.configurationOperationGuard,
      hooks: this.createProjectHooks(),
      loadGitApi: () => this.loadGitApi(),
      describeAnalyzerBinary: () => this.lspManagerValue?.describeAnalyzerBinary() ?? {
        execPath: '',
        custom: false,
        installedVersion: undefined,
      },
      getOtherProjectRoots: () => this.workspaceProjects.list()
        .map((context) => context.folder.uri.fsPath),
      runInitialReload: isPrimary
        ? (reload) => refreshWithProgress({
            reloadEntries: reload,
            setTreeProcessingState: (state) => runtime.setTreeProcessingState(state),
          })
        : undefined,
    });
    if (isPrimary) {
      this.primaryContext = runtime;
      this.buildWindowUi(runtime);
    } else {
      runtime.bindSharedServices(this.sharedServicesFor());
    }
    return runtime;
  }

  private createProjectHooks(): ProjectContextHooks {
    const noop = createNoopProjectHooks();
    return {
      ...noop,
      onConfigRootsChanged: () => {
        this.metadataChangesViewProvider.updateConfigRoots();
      },
      refreshGitMetadata: () => {
        this.gitMetadataDecorationProvider.refresh();
        this.metadataChangesViewProvider.refresh();
      },
      refreshMetadataChanges: () => {
        this.metadataChangesViewProvider.refresh();
      },
      refreshActionsView: () => {
        this.refreshActionsView();
      },
      openPropertiesByDefault: () => {
        void this.propertiesViewProvider.openByDefault().catch((error: unknown) => {
          this.outputChannel.appendLine(`[properties] ${String(error)}`);
        });
      },
      onEntriesReloaded: (entries) => {
        this.restartLspOnRootsChange(entries);
      },
      onGitRootChanged: (gitRoot) => {
        this.metadataChangesViewProvider.setGitRoot(gitRoot);
        this.fileCompareControllerValue?.refreshContext();
      },
      onWorkingSetStatusChanged: () => {
        this.universalPanelViewProvider.refresh();
      },
      onProcessingStateChanged: () => {
        this.universalPanelViewProvider.refresh();
      },
    };
  }

  private sharedServicesFor(): ProjectSharedServices {
    return {
      propertiesViewProvider: this.propertiesViewProvider,
      subsystemEditorViewProvider: this.subsystemEditorViewProvider,
      repositoryConnectionViewProvider: this.repositoryConnectionViewProvider,
      repositoryCommitViewProvider: this.repositoryCommitViewProvider,
      formatStringViewProvider: this.formatStringViewProvider,
      queryBuilderViewProvider: this.queryBuilderViewProvider,
      repositoryHistoryViewProvider: this.repositoryHistoryViewProvider,
      lspManager: this.lspManagerValue,
      projectEnvironmentViewProvider: this.projectEnvironmentViewProvider,
      standaloneServerViewProvider: this.standaloneServerViewProvider,
      universalPanelViewProvider: this.universalPanelViewProvider,
      aiMcpViewProvider: this.aiMcpViewProviderValue,
      fileCompareController: this.fileCompareControllerValue,
      revealTreeNode: (predicate, rootPath) =>
        Promise.resolve(this.universalPanelViewProvider.revealNode(predicate, rootPath) === 'revealed'),
    };
  }

  private buildWindowUi(runtime: ProjectContextRuntime): void {
    this.gitMetadataDecorationProvider = new GitMetadataDecorationProvider(runtime.gitMetadataStatusService);
    this.onecGitContentProvider = new OnecGitContentProvider();
    this.onecRepositoryContentProvider = new OnecRepositoryContentProvider();
    this.metadataChangesViewProvider = new MetadataChangesViewProvider(this.context.extensionUri, {
      gitRoot: null,
      getConfigRoots: () => runtime.changesConfigRoots,
      treeProvider: runtime.treeProvider,
    });

    const logPropertiesError = (error: unknown) => {
      this.outputChannel.appendLine(`[properties] ${String(error)}`);
    };
    const refreshProperties = () => {
      void propertiesSession.refresh().catch(logPropertiesError);
    };
    const propertiesController = new PropertiesViewController(
      runtime.subsystemXmlService,
      runtime.exchangePlanContentService,
      runtime.typeRegistryService,
      runtime.configurationXmlEditor,
      runtime.basedOnXmlService,
      {
        refreshActiveView: refreshProperties,
        replaceActiveNode: (node) => {
          void propertiesSession.replaceSelectedNode(node).catch(logPropertiesError);
        },
      },
      runtime.supportService,
      runtime.repositoryService,
      (configRoot, oldXmlPath, newXmlPath) => this.handleAfterRename(runtime, configRoot, oldXmlPath, newXmlPath),
      () => runtime.treeProvider.refresh(),
      this.outputChannel
    );
    const propertiesSession = new PropertiesViewSession(() => propertiesController.getViewState());
    this.propertiesViewProvider = new PropertiesViewProvider(
      this.context,
      selectPropertiesViewId(vscode.version, vscode.env.appName),
      propertiesSession,
      propertiesController,
      logPropertiesError
    );

    this.subsystemEditorViewProvider = new SubsystemEditorViewProvider(
      runtime.subsystemXmlService,
      runtime.supportService,
      runtime.repositoryService,
      this.context.extensionUri,
      this.outputChannel,
      (changedFiles) => this.afterSubsystemContentMutation(runtime, [...changedFiles], refreshProperties)
    );
    this.repositoryConnectionViewProvider = new RepositoryConnectionViewProvider(this.context.extensionUri);
    this.repositoryCommitViewProvider = new RepositoryCommitViewProvider(this.context.extensionUri);
    this.formatStringViewProvider = new FormatStringViewProvider(this.context.extensionUri);
    this.context.subscriptions.push(this.formatStringViewProvider);
    this.queryBuilderViewProvider = new QueryBuilderViewProvider(
      this.context.extensionUri,
      new QueryMetadataService()
    );
    this.context.subscriptions.push(this.queryBuilderViewProvider);
    this.repositoryHistoryViewProvider = new RepositoryHistoryViewProvider(
      this.context.extensionUri,
      runtime.repositoryHistoryService
    );
    this.projectEnvironmentViewProvider = new ProjectEnvironmentViewProvider(
      runtime.projectEnvironmentService,
      this.outputChannel,
      this.context.extensionUri
    );
    this.standaloneServerViewProvider = new StandaloneServerViewProvider(
      runtime.standaloneServerService,
      this.outputChannel,
      () => this.refreshActionsView(),
      this.context.extensionUri
    );
    this.treeSearchViewProvider = new TreeSearchViewProvider(this.context.extensionUri, {
      treeProvider: runtime.treeProvider,
      setTreeMessage: () => undefined,
      isProjectInitialized: () => runtime.isProjectInitialized(),
      getStandaloneServerStatus: () => runtime.standaloneServerService.getStatus(),
    });
    this.universalPanelViewProvider = new UniversalPanelViewProvider(this.context.extensionUri, {
      state: this.context.workspaceState,
      treeProvider: runtime.treeProvider,
      setTreeMessage: () => undefined,
      isProjectInitialized: () => runtime.isProjectInitialized(),
      getStandaloneServerStatus: () => runtime.standaloneServerService.getStatus(),
      refreshStandaloneServerStatus: () => runtime.standaloneServerService.refreshHealth(),
      getProcessingState: () => runtime.getProcessingState(),
      gitMetadataStatusService: runtime.gitMetadataStatusService,
      refreshActionsView: () => this.refreshActionsView(),
      workingSetFilter: runtime.workingSetFilterController,
      selectPropertiesNode: (node) => this.propertiesViewProvider.selectNode(node),
      log: (message) => this.outputChannel.appendLine(message),
    });
    this.context.subscriptions.push(
      this.universalPanelViewProvider,
      this.repositoryHistoryViewProvider,
      this.subsystemEditorViewProvider,
      this.projectEnvironmentViewProvider,
      this.standaloneServerViewProvider
    );

    const lspManager = new LspManager(this.context, this.outputChannel, async (binary) => {
      const result = await runtime.bslAnalyzerConfigService.prepareForStart({
        ...binary,
        projectInitialized: runtime.isProjectInitialized(),
      });
      const line = formatServiceExcludeLog(result);
      if (line) {
        this.outputChannel.appendLine(line);
      }
    });
    this.lspManagerValue = lspManager;
    const extensionPackageJson = this.context.extension.packageJSON as { version?: string };
    runtime.bindSharedServices(this.sharedServicesFor());
    const mcpServer = new V8McpServer(
      runtime.services,
      runtime.configurationXmlEditor,
      runtime.folder.uri.fsPath,
      typeof extensionPackageJson.version === 'string' ? extensionPackageJson.version : '0.0.0',
      runtime.debugSessionController
    );
    this.mcpServerValue = mcpServer;
    const bslAnalyzerMcpService = new BslAnalyzerMcpService(
      this.outputChannel,
      () => lspManager.ensureAnalyzerBinary(),
      () => lspManager.getAnalyzerExecutablePath()
    );
    this.bslAnalyzerMcpServiceValue = bslAnalyzerMcpService;
    const aiMcpViewProvider = new AiMcpViewProvider(
      this.context.extensionUri,
      runtime.folder,
      this.outputChannel,
      mcpServer,
      bslAnalyzerMcpService,
      new AiSecretStorage(this.context.secrets),
      () => this.startMcpServer(true),
      () => mcpServer.stop()
    );
    this.aiMcpViewProviderValue = aiMcpViewProvider;
    this.fileCompareControllerValue = new FileCompareController(
      { ...runtime.services },
      () => runtime.gitRoot,
      this.onecRepositoryContentProvider
    );
    runtime.bindSharedServices(this.sharedServicesFor());
    this.context.subscriptions.push(
      mcpServer,
      bslAnalyzerMcpService,
      aiMcpViewProvider,
      vscode.window.registerFileDecorationProvider(this.gitMetadataDecorationProvider),
      this.gitMetadataDecorationProvider
    );
  }

  private requirePrimary(): ProjectContextRuntime {
    if (!this.primaryContext) {
      throw new Error('Контекст проекта не создан');
    }
    return this.primaryContext;
  }

  private async loadGitApi(): Promise<GitApiLike | undefined> {
    try {
      const ext = vscode.extensions.getExtension<GitExtensionLike['exports']>('vscode.git');
      if (ext) {
        if (!ext.isActive) {
          await ext.activate();
        }
        if (ext.exports.enabled) {
          return ext.exports.getAPI(1);
        }
      }
    } catch (error) {
      // Если встроенный Git недоступен, корень проверяется один раз.
      this.outputChannel.appendLine(`[git-state] Git Extension API недоступен: ${String(error)}`);
    }
    return undefined;
  }

  /**
   * Хвосты временных каталогов после аварийного завершения прошлой сессии
   * в `os.tmpdir()`. Вызывается при деактивации.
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

  async deactivate(): Promise<void> {
    this.closed = true;
    // Статус-бар хранилища создаётся лениво и не попадает в subscriptions —
    // диспозим его явно, наравне с disposeCachedAgentOperationServices.
    disposeRepositoryCommandStatusBar();
    await Promise.allSettled([
      this.workspaceProjects.close(),
      this.mcpServerValue?.stop(),
      this.bslAnalyzerMcpServiceValue?.stopAll(),
      disposeCachedAgentOperationServices(),
      this.lspManagerValue?.stop(),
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

  /** Доступность сравнения файла зависит от активного редактора, хранилища и Git. */
  private wireFileCompareContext(): void {
    const runtime = this.requirePrimary();
    this.context.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor(() => this.fileCompareControllerValue?.refreshContext()),
      vscode.workspace.onDidCloseTextDocument(({ uri }) => this.onecRepositoryContentProvider.release(uri)),
      runtime.repositoryService.onDidChangeConnection(() => this.fileCompareControllerValue?.refreshContext())
    );
    this.fileCompareControllerValue?.refreshContext();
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
    const runtime = this.requirePrimary();
    registerCommands(this.context, runtime.services, runtime.debugSessionController);
  }

  private wireCommandsWithoutProject(): void {
    // В окне без поддерживаемой папки команды недоступны; шаблоны BSL уже
    // зарегистрированы в extension.ts.
  }

  /**
   * Доступ к сервисам для E2E-тестов: раннер открывает example/<версия> как
   * workspace, получает Container через `activate`-экспорт и гоняет реальные
   * сервисы/команды. Перегрузка с папкой — для многопапочных сценариев.
   */
  getServicesForTests(): CommandServices;
  getServicesForTests(folder: vscode.WorkspaceFolder): CommandServices | undefined;
  getServicesForTests(folder?: vscode.WorkspaceFolder): CommandServices | undefined {
    if (folder !== undefined) {
      const key = pathKey(folder.uri.fsPath);
      const context = this.workspaceProjects.list().find(
        (candidate) => pathKey(candidate.folder.uri.fsPath) === key && !candidate.closing
      );
      return context?.services;
    }
    return this.requirePrimary().services;
  }

  private refreshActionsView(): void {
    this.treeSearchViewProvider.refresh();
    this.universalPanelViewProvider.refresh();
  }

  private afterSubsystemContentMutation(
    runtime: ProjectContextRuntime,
    changedFiles: string[],
    refreshProperties: () => void
  ): void {
    if (changedFiles.length === 0) {
      return;
    }
    runtime.suppressConfigurationReloadForFiles(changedFiles);
    runtime.markChangedConfigurationByFiles(changedFiles);
    const refreshed = runtime.treeProvider.refreshCacheForFiles(changedFiles);
    if (!refreshed) {
      runtime.treeProvider.refresh();
    }
    refreshProperties();
    this.refreshActionsView();
  }

  /**
   * Регистрирует webview-представление «Изменения метаданных» и провайдер левой
   * стороны diff (`onec-git`).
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

  private restartLspOnRootsChange(entries: readonly ConfigEntry[]): void {
    const decision = this.bslAnalyzerRootTracker.observe(entries, this.lspManagerValue?.mode !== 'off');
    if (!decision.restart) {
      return;
    }
    this.outputChannel.appendLine('[lsp] Появилась основная конфигурация — перезапуск bsl-analyzer');
    void this.requireLspManager().restart().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      this.outputChannel.appendLine(`[lsp] Не удалось перезапустить bsl-analyzer: ${message}`);
    });
  }

  private handleAfterRename(runtime: ProjectContextRuntime, configRoot: string, oldXmlPath: string, newXmlPath: string): void {
    const configXmlPath = path.join(configRoot, 'Configuration.xml');
    runtime.suppressConfigurationReloadForFiles([configXmlPath]);
    const entry = runtime.treeProvider.getEntries().find(
      (item) => pathKey(item.rootPath) === pathKey(configRoot)
    );
    if (entry) {
      try {
        updateMetadataCacheAfterRename(runtime.folder.uri.fsPath, entry, oldXmlPath, newXmlPath);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.outputChannel.appendLine(`[meta-cache] Точечное обновление кэша при переименовании не удалось: ${message}`);
      }
    }
    runtime.treeProvider.refresh();
  }

  private wireLsp(): void {
    const lspManager = this.requireLspManager();
    lspManager.registerCommands();
    lspManager.startWithAutoUpdate();
  }

  private wireMcpConfigurationWatcher(): void {
    this.context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (!event.affectsConfiguration('onecdev.mcp') && !event.affectsConfiguration('onecdev.aiMcp')) {
          return;
        }
        if (event.affectsConfiguration('onecdev.mcp')) {
          this.mcpServer.stop()
            .then(() => this.startMcpServer())
            .catch((error: unknown) => {
              /* c8 ignore next 3 */
              this.outputChannel.appendLine(
                `[mcp][error] не удалось перезапустить MCP-сервер: ${error instanceof Error ? error.message : String(error)}`
              );
            });
        }
        if (event.affectsConfiguration('onecdev.aiMcp')) {
          this.startBslAnalyzerMcpServers();
        }
        this.aiMcpViewProviderValue?.refresh();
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
    void this.requireMcpServer().start(options)
      .then((result) => this.handleMcpStartResult(result, options))
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.outputChannel.appendLine(`[mcp][error] ${message}`);
      });
  }

  private async handleMcpStartResult(result: McpStartResult, options: V8McpServerOptions): Promise<void> {
    if (result.kind === 'started' || result.kind === 'reuse') {
      return;
    }
    const prompt = buildMcpConflictPrompt(result, options.port);
    /* c8 ignore start — чисто-диалоговый vscode-путь */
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
    const aiMcpViewProvider = this.aiMcpViewProviderValue;
    const bslAnalyzerMcpService = this.bslAnalyzerMcpServiceValue;
    if (!aiMcpViewProvider || !bslAnalyzerMcpService) {
      return;
    }
    void aiMcpViewProvider.migrateLegacySecrets()
      .then(() => aiMcpViewProvider.getResolvedSettings())
      .then((settings) => bslAnalyzerMcpService.applyAutoStart(settings))
      .then(() => {
        aiMcpViewProvider.refresh();
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.outputChannel.appendLine(`[bsl-mcp][error] ${message}`);
        aiMcpViewProvider.refresh();
      });
  }
}
