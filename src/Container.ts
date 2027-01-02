import * as vscode from 'vscode';
import * as path from 'path';
import { PlatformDiagnosticsPublisher } from './ui/diagnostics/PlatformDiagnosticsPublisher';
import type { ConfigEntry } from './domain/Configuration';
import { updateMetadataCacheAfterRename } from './infra/cache/MetadataCache';
import { refreshWithProgress } from './ui/commands/operationProgress';
import { ConfigurationOperationGuard } from './infra/process/ConfigurationOperationGuard';
import { pruneStaleOnecParamDirs } from './infra/process/OnecParamFile';
import { STALE_OPERATION_TEMP_MAX_AGE_MS } from './infra/process/StaleOperationTempSweep';
import { registerCommands, registerBslTemplateCommands } from './ui/commands/CommandRegistry';
import { ProjectCommandRegistry } from './ui/commands/ProjectCommandRegistry';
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
import { MxlEditorViewProvider, type MxlEditorProjectServices } from './ui/views/mxl/MxlEditorViewProvider';
import { FormEditorViewProvider } from './ui/views/formEditor/FormEditorViewProvider';
import { QueryBuilderViewProvider } from './ui/views/queryBuilder/QueryBuilderViewProvider';
import { SkdEditorViewProvider } from './ui/views/skd/SkdEditorViewProvider';
import { QueryMetadataService } from './infra/query/QueryMetadataService';
import { RepositoryConnectionViewProvider } from './ui/views/RepositoryConnectionViewProvider';
import { RepositoryHistoryViewProvider } from './ui/views/repositoryHistory/RepositoryHistoryViewProvider';
import { ProjectEnvironmentViewProvider } from './ui/views/environment/ProjectEnvironmentViewProvider';
import { StandaloneServerViewProvider } from './ui/views/standalone/StandaloneServerViewProvider';
import { UniversalPanelViewProvider } from './ui/views/universal/UniversalPanelViewProvider';
import { V8McpServer, type V8McpServerOptions } from './ui/mcp/V8McpServer';
import { McpWindowCoordinator } from './ui/mcp/McpWindowCoordinator';
import { buildMcpConflictPrompt, resolveMcpConflictAction } from './infra/mcp/McpConflictPrompt';
import {
  MCP_PINNED_PROJECT_STATE_KEY,
  describeMcpProjectBinding,
  resolveMcpPinnedProjectPath,
  type McpProjectBindingState,
} from './infra/mcp/McpProjectPin';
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
import { DebugSessionRouter } from './ui/debug/DebugSessionRouter';
import type { DebugSessionController } from './ui/debug/DebugSessionController';
import { DebugAdapterService } from './ui/debug/DebugAdapterService';
import {
  ProjectContextRuntime,
  createNoopProjectHooks,
  type ProjectContextHooks,
  type ProjectSharedServices,
} from './ui/workspace/ProjectContextRuntime';
import { WorkspaceProjects } from './ui/workspace/WorkspaceProjects';
import { assertProjectWriteTarget } from './ui/workspace/ProjectPathGuard';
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
  private readonly platformDiagnosticsPublisher: PlatformDiagnosticsPublisher;
  private readonly workspaceProjects: WorkspaceProjects;
  private readonly commandRegistry: ProjectCommandRegistry;
  private readonly routingCommandServices: CommandServices;
  private primaryContext: ProjectContextRuntime | undefined;
  private selectedProjectId: string | undefined;
  private workspaceFolderUpdateChain: Promise<void> = Promise.resolve();
  private lspServedProjectId: string | undefined;
  private readonly selectedProjectChanged = new vscode.EventEmitter<void>();
  private readonly selectedProjectTreeChanged = new vscode.EventEmitter<void>();
  private readonly workspaceProjectsChanged = new vscode.EventEmitter<void>();
  private static readonly selectedProjectStateKey = 'onecdev.workspaceProjects.selected';

  private gitMetadataDecorationProvider!: GitMetadataDecorationProvider;
  private metadataChangesViewProvider!: MetadataChangesViewProvider;
  private readonly onecGitContentProvider = new OnecGitContentProvider();
  private readonly onecRepositoryContentProvider = new OnecRepositoryContentProvider();
  private readonly fileCompareControllers = new WeakMap<ProjectContextRuntime, FileCompareController>();
  private repositoryConnectionViewProvider!: RepositoryConnectionViewProvider;
  private repositoryCommitViewProvider!: RepositoryCommitViewProvider;
  private formatStringViewProvider!: FormatStringViewProvider;
  private mxlEditorViewProvider: MxlEditorViewProvider | undefined;
  private formEditorViewProvider!: FormEditorViewProvider;
  private queryBuilderViewProvider!: QueryBuilderViewProvider;
  private skdEditorViewProvider!: SkdEditorViewProvider;
  private repositoryHistoryViewProvider!: RepositoryHistoryViewProvider;
  private projectEnvironmentViewProvider!: ProjectEnvironmentViewProvider;
  private standaloneServerViewProvider!: StandaloneServerViewProvider;
  private propertiesViewProvider!: PropertiesViewProvider;
  private subsystemEditorViewProvider!: SubsystemEditorViewProvider;
  private treeSearchViewProvider!: TreeSearchViewProvider;
  private universalPanelViewProvider!: UniversalPanelViewProvider;
  private mcpServerValue: V8McpServer | undefined;
  private mcpCoordinator: McpWindowCoordinator | undefined;
  private mcpPinnedPath: string | undefined;
  private bslAnalyzerMcpServiceValue: BslAnalyzerMcpService | undefined;
  private aiMcpViewProviderValue: AiMcpViewProvider | undefined;
  private lspManagerValue: LspManager | undefined;
  private bslAnalyzerRootTracker = new BslAnalyzerRootTracker();
  private readonly debugAdapterService: DebugAdapterService;
  private closed = false;

  private constructor(private readonly context: vscode.ExtensionContext) {
    this.outputChannel = vscode.window.createOutputChannel('1С Редактор');
    context.subscriptions.push(this.outputChannel);
    this.platformDiagnosticsPublisher = new PlatformDiagnosticsPublisher();
    context.subscriptions.push(this.platformDiagnosticsPublisher);
    this.debugAdapterService = new DebugAdapterService({
      storageDir: path.join(context.globalStorageUri.fsPath, 'debug'),
      outputChannel: this.outputChannel,
    });
    this.configurationOperationGuard = new ConfigurationOperationGuard((error) => {
      const message = error instanceof Error ? error.message : String(error);
      this.outputChannel.appendLine(`[guard][error] ${message}`);
    });
    this.outputChannel.appendLine('[init] Расширение активировано');
    this.workspaceProjects = new WorkspaceProjects((folder, id) => this.createProjectContext(folder, id));
    this.commandRegistry = new ProjectCommandRegistry({
      projects: this.workspaceProjects,
      pickProject: async (command, items) => {
        const picked = await vscode.window.showQuickPick(items, {
          title: `Проект для команды «${command}»`,
          placeHolder: 'Выберите папку-проект',
        });
        return picked?.context;
      },
      notifyError: (message) => {
        this.outputChannel.appendLine(`[project-command][error] ${message}`);
        void vscode.window.showErrorMessage(message);
      },
    });
    this.routingCommandServices = this.createRoutingCommandServices();
  }

  /** Сервисы проекта, зафиксированного в текущем вызове команды, иначе выбранного/первого. */
  private createRoutingCommandServices(): CommandServices {
    const resolve = (): Readonly<CommandServices> => {
      const active = this.commandRegistry.currentProject;
      if (active && !active.closing) {
        return active.services;
      }
      return this.selectedProject()?.services ?? this.requirePrimary().services;
    };
    return new Proxy({} as CommandServices, {
      get: (_target, property) => {
        const services = resolve() as unknown as Record<PropertyKey, unknown>;
        const value = services[property];
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(services)
          : value;
      },
      has: (_target, property) => property in resolve(),
      ownKeys: () => Reflect.ownKeys(resolve()),
      getOwnPropertyDescriptor: (_target, property) => {
        const descriptor = Object.getOwnPropertyDescriptor(resolve(), property);
        return descriptor ? { ...descriptor, configurable: true } : undefined;
      },
    });
  }

  /** Проект, выбранный в навигаторе; при отсутствии выбора — первый активный. */
  selectedProject(): ProjectContextRuntime | undefined {
    const selected = this.selectedProjectId ? this.workspaceProjects.get(this.selectedProjectId) : undefined;
    if (selected && !selected.closing) {
      return selected as ProjectContextRuntime;
    }
    const first = this.workspaceProjects.list().find((context) => !context.closing);
    return first as ProjectContextRuntime | undefined;
  }

  commandRegistryForTests(): ProjectCommandRegistry {
    return this.commandRegistry;
  }

  /** Переключает выбранный проект навигатора; неизвестный/закрывающийся отклоняется. */
  selectProject(projectId: string): boolean {
    const project = this.workspaceProjects.get(projectId);
    if (!project || project.closing) {
      return false;
    }
    if (this.selectedProjectId === projectId) {
      return true;
    }
    this.selectedProjectId = projectId;
    void this.context.workspaceState.update(
      Container.selectedProjectStateKey,
      pathKey(project.folder.uri.fsPath)
    );
    this.selectedProjectChanged.fire();
    this.selectedProjectTreeChanged.fire();
    return true;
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
    const initialFolderPaths = folders
      .filter((folder) => folder.uri.scheme === 'file')
      .map((folder) => folder.uri.fsPath);
    const pin = resolveMcpPinnedProjectPath(
      this.context.workspaceState.get<string>(MCP_PINNED_PROJECT_STATE_KEY),
      initialFolderPaths
    );
    this.mcpPinnedPath = pin.path;
    if (pin.persist && pin.path) {
      await this.context.workspaceState.update(MCP_PINNED_PROJECT_STATE_KEY, pin.path);
    }
    this.context.subscriptions.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        void this.scheduleWorkspaceFoldersUpdate(vscode.workspace.workspaceFolders ?? []);
      })
    );
    await this.applyWorkspaceFolders(folders, true);
    this.registerDebugAdapterMaintenance();
    const primary = this.primaryContext;
    if (!primary) {
      this.wireCommandsWithoutProject();
      return;
    }
    const savedSelection = this.context.workspaceState.get<string>(Container.selectedProjectStateKey);
    if (savedSelection) {
      const restored = this.workspaceProjects.list().find(
        (context) => !context.closing && pathKey(context.folder.uri.fsPath) === savedSelection
      );
      if (restored && restored.id !== this.selectedProjectId) {
        this.selectedProjectId = restored.id;
        this.selectedProjectChanged.fire();
      }
    }
    this.wireUniversalPanelView();
    this.wireMetadataChangesView();
    this.wireFileCompareContext();
    this.wireConfigurationOperationContext();
    this.wireMcp(primary);
    await primary.ready;
    if (this.closed) {
      return;
    }
    new DebugSessionRouter((folder) => this.debugControllerForFolder(folder)).register(this.context);
    const pinned = this.mcpPinnedContext();
    if (pinned && pinned !== primary) {
      await pinned.ready;
      if (this.isClosed()) {
        return;
      }
    }
    this.wireCommands();
    this.wireMcpConfigurationWatcher();
    this.startMcpServer();
    this.wireLsp();
    this.startBslAnalyzerMcpServers();
  }

  private registerDebugAdapterMaintenance(): void {
    const updateCommand = vscode.commands.registerCommand(
      'onecdev.debug.updateAdapter',
      () => this.debugAdapterService.checkForUpdate(true),
    );
    const timer = setTimeout(() => {
      if (this.debugAdapterService.isAutoUpdateEnabled()) {
        void this.debugAdapterService.checkForUpdate();
      }
    }, 30_000);
    timer.unref();
    this.context.subscriptions.push(updateCommand, { dispose: () => clearTimeout(timer) });
  }

  private scheduleWorkspaceFoldersUpdate(folders: readonly vscode.WorkspaceFolder[]): Promise<void> {
    this.onWorkspaceTopologyWillChange(folders);
    const run = this.workspaceFolderUpdateChain.then(() => this.applyWorkspaceFolders(folders, false));
    this.workspaceFolderUpdateChain = run.then(() => undefined, () => undefined);
    return run;
  }

  private async applyWorkspaceFolders(
    folders: readonly vscode.WorkspaceFolder[],
    initial: boolean
  ): Promise<void> {
    const previousIds = new Set(this.workspaceProjects.list().map((context) => context.id));
    await this.workspaceProjects.updateFolders(folders);
    if (this.closed) {
      return;
    }
    if (initial) {
      return;
    }
    const active = this.workspaceProjects.list().filter((context) => !context.closing);
    const kept = active
      .filter((context) => previousIds.has(context.id))
      .map((context) => context as ProjectContextRuntime);
    const selectedBefore = this.selectedProjectId;
    const selected = this.selectedProjectId ? this.workspaceProjects.get(this.selectedProjectId) : undefined;
    if (!selected || selected.closing) {
      const fallback = active[0] as ProjectContextRuntime | undefined;
      this.selectedProjectId = fallback?.id;
      if (fallback) {
        void this.context.workspaceState.update(
          Container.selectedProjectStateKey,
          pathKey(fallback.folder.uri.fsPath)
        );
      }
    }
    await Promise.allSettled(kept.map((context) => context.reloadEntries()));
    if (this.isClosed()) {
      return;
    }
    this.handleLspServedProjectTopology();
    this.onWorkspaceTopologyChanged();
    if (selectedBefore !== this.selectedProjectId) {
      this.selectedProjectChanged.fire();
      this.selectedProjectTreeChanged.fire();
    }
    this.workspaceProjectsChanged.fire();
    this.universalPanelViewProvider.refresh();
    this.metadataChangesViewProvider.refresh();
  }

  private isClosed(): boolean {
    return this.closed;
  }

  private onWorkspaceTopologyWillChange(folders: readonly vscode.WorkspaceFolder[]): void {
    const openRoots = folders
      .filter((folder) => folder.uri.scheme === 'file')
      .map((folder) => folder.uri.fsPath);
    const state = describeMcpProjectBinding(this.mcpPinnedPath, openRoots);
    this.mcpCoordinator?.beginTopologyChange(!state.bindingAllowed);
  }

  private onWorkspaceTopologyChanged(): void {
    const state = this.mcpBindingState();
    void this.mcpCoordinator?.endTopologyChange(state.bindingAllowed);
    this.aiMcpViewProviderValue?.refresh();
  }

  private mcpBindingState(): McpProjectBindingState {
    return describeMcpProjectBinding(
      this.mcpPinnedPath,
      this.workspaceProjects.list()
        .filter((context) => !context.closing)
        .map((context) => context.folder.uri.fsPath)
    );
  }

  private mcpProjectInfo(): { path: string; available: boolean; reason?: string } {
    const state = this.mcpBindingState();
    return {
      path: state.pinnedPath ?? this.mcpPinnedPath ?? this.primaryContext?.folder.uri.fsPath ?? '',
      available: state.bindingAllowed,
      reason: state.reason,
    };
  }

  private mcpPinnedContext(): ProjectContextRuntime | undefined {
    if (!this.mcpPinnedPath) {
      return undefined;
    }
    const key = pathKey(this.mcpPinnedPath);
    const found = this.workspaceProjects.list().find(
      (context) => !context.closing && pathKey(context.folder.uri.fsPath) === key
    );
    return found as ProjectContextRuntime | undefined;
  }

  private wireMcp(runtime: ProjectContextRuntime): void {
    const target = this.mcpPinnedContext() ?? runtime;
    const extensionPackageJson = this.context.extension.packageJSON as { version?: string };
    const mcpServer = new V8McpServer(
      target.services,
      target.configurationXmlEditor,
      this.mcpPinnedPath ?? target.folder.uri.fsPath,
      typeof extensionPackageJson.version === 'string' ? extensionPackageJson.version : '0.0.0',
      target.debugSessionController,
      () => this.workspaceProjects.list()
        .filter((context) => !context.closing)
        .map((context) => ({ rootPath: context.folder.uri.fsPath, services: context.services }))
    );
    this.mcpServerValue = mcpServer;
    const lspManager = this.requireLspManager();
    const bslAnalyzerMcpService = new BslAnalyzerMcpService(
      this.outputChannel,
      () => lspManager.ensureAnalyzerBinary(),
      () => lspManager.getAnalyzerExecutablePath()
    );
    this.bslAnalyzerMcpServiceValue = bslAnalyzerMcpService;
    const aiMcpViewProvider = new AiMcpViewProvider(
      this.context.extensionUri,
      target.folder,
      this.outputChannel,
      mcpServer,
      bslAnalyzerMcpService,
      new AiSecretStorage(this.context.secrets),
      () => { void this.mcpCoordinator?.requestStart(true); },
      () => this.mcpCoordinator?.requestStop() ?? Promise.resolve(),
      () => this.mcpProjectInfo()
    );
    this.aiMcpViewProviderValue = aiMcpViewProvider;
    this.mcpCoordinator = new McpWindowCoordinator({
      getOptions: () => this.currentMcpOptions(),
      isAutoStartEnabled: () => vscode.workspace.getConfiguration('onecdev').get<boolean>('mcp.enabled', true),
      isBindingAllowed: () => this.mcpBindingState().bindingAllowed,
      bindingUnavailableReason: () => this.mcpBindingState().reason,
      startServer: (options, guard) => mcpServer.start(options, guard),
      forceRestartServer: (options, guard) => mcpServer.forceRestart(options, guard),
      stopServer: () => mcpServer.stop(),
      askConflictAction: async (result, options, isCurrent) => {
        if (!isCurrent()) {
          return undefined;
        }
        const prompt = buildMcpConflictPrompt(result, options.port);
        const picked = await vscode.window.showWarningMessage(prompt.message, ...prompt.actions);
        return resolveMcpConflictAction(picked);
      },
      openSettings: async () => {
        await vscode.commands.executeCommand('workbench.action.openSettings', 'onecdev.mcp.port');
      },
      // В тестовом Extension Host (CI/headless) модальный диалог конфликта
      // блокирует автозапуск без пользователя; в обычном UI оставляем его.
      isInteractive: () => this.context.extensionMode !== vscode.ExtensionMode.Test,
      log: (line) => this.outputChannel.appendLine(line),
      onStateChanged: () => this.aiMcpViewProviderValue?.refresh(),
    });
    for (const context of this.workspaceProjects.list()) {
      (context as ProjectContextRuntime).bindSharedServices(
        this.sharedServicesFor(context as ProjectContextRuntime)
      );
    }
    this.context.subscriptions.push(
      mcpServer,
      bslAnalyzerMcpService,
      aiMcpViewProvider
    );
  }

  private handleLspServedProjectTopology(): void {
    const served = this.lspServedProjectId
      ? this.workspaceProjects.get(this.lspServedProjectId)
      : undefined;
    if (served && !served.closing) {
      return;
    }
    const next = this.selectedProject();
    this.lspServedProjectId = next?.id;
    this.bslAnalyzerRootTracker = new BslAnalyzerRootTracker();
    const manager = this.lspManagerValue;
    if (!manager) {
      return;
    }
    if (!next) {
      void manager.stop().catch((error: unknown) => {
        this.outputChannel.appendLine(`[lsp] Не удалось остановить прежний клиент: ${String(error)}`);
      });
      return;
    }
    void manager.restart().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      this.outputChannel.appendLine(`[lsp] Не удалось перезапустить bsl-analyzer на новом корне: ${message}`);
    });
  }

  private createProjectContext(folder: vscode.WorkspaceFolder, id: string): ProjectContextRuntime {
    const isPrimary = !this.primaryContext;
    const runtime = new ProjectContextRuntime({
      id,
      folder,
      extensionContext: this.context,
      outputChannel: this.outputChannel,
      operationGuard: this.configurationOperationGuard,
      hooks: this.createProjectHooks(id),
      loadGitApi: () => this.loadGitApi(),
      describeAnalyzerBinary: () => this.lspManagerValue?.describeAnalyzerBinary() ?? {
        execPath: '',
        custom: false,
        installedVersion: undefined,
      },
      debugAdapter: this.debugAdapterService,
      getOtherProjectRoots: () => this.workspaceProjects.list()
        .map((context) => context.folder.uri.fsPath),
      checkWriteTarget: (targetPath, options) => {
        const current = this.workspaceProjects.get(id);
        if (!current) {
          throw new Error('Проект больше не открыт: запись отменена.');
        }
        assertProjectWriteTarget(this.workspaceProjects.list(), current, targetPath, options);
      },
      runInitialReload: isPrimary
        ? (reload) => refreshWithProgress({
            reloadEntries: reload,
            setTreeProcessingState: (state) => runtime.setTreeProcessingState(state),
          })
        : undefined,
    });
    if (isPrimary) {
      this.primaryContext = runtime;
      this.selectedProjectId = runtime.id;
      this.buildWindowUi(runtime);
    } else {
      runtime.bindSharedServices(this.sharedServicesFor(runtime));
    }
    this.context.subscriptions.push(
      runtime.treeProvider.onDidChangeTreeData(() => {
        if (this.selectedProject() === runtime) {
          this.selectedProjectTreeChanged.fire();
        }
      }),
      runtime.repositoryService.onDidChangeConnection(() => {
        if (this.selectedProject() !== runtime) {
          return;
        }
        this.fileCompareControllerFor(runtime).refreshContext();
      })
    );
    return runtime;
  }

  private createProjectHooks(runtimeId: string): ProjectContextHooks {
    const noop = createNoopProjectHooks();
    return {
      ...noop,
      onConfigRootsChanged: () => {
        if (this.selectedProject()?.id === runtimeId) {
          this.metadataChangesViewProvider.updateConfigRoots();
        }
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
        if (this.lspServedProjectId === runtimeId) {
          this.restartLspOnRootsChange(entries);
        }
      },
      onGitRootChanged: (gitRoot) => {
        const current = this.selectedProject();
        if (current?.id !== runtimeId) {
          return;
        }
        this.metadataChangesViewProvider.setGitRoot(gitRoot);
        this.fileCompareControllerFor(current).refreshContext();
      },
      onWorkingSetStatusChanged: () => {
        this.universalPanelViewProvider.refresh();
      },
      onProcessingStateChanged: () => {
        this.universalPanelViewProvider.refresh();
      },
      onSourceFileChanged: (filePath) => {
        this.mxlEditorViewProvider?.handleFileChange(filePath);
      },
    };
  }

  private sharedServicesFor(runtime: ProjectContextRuntime): ProjectSharedServices {
    return {
      propertiesViewProvider: this.propertiesViewProvider,
      subsystemEditorViewProvider: this.subsystemEditorViewProvider,
      repositoryConnectionViewProvider: this.repositoryConnectionViewProvider,
      repositoryCommitViewProvider: this.repositoryCommitViewProvider,
      formatStringViewProvider: this.formatStringViewProvider,
      mxlEditorViewProvider: this.mxlEditorViewProvider,
      formEditorViewProvider: this.formEditorViewProvider,
      queryBuilderViewProvider: this.queryBuilderViewProvider,
      skdEditorViewProvider: this.skdEditorViewProvider,
      repositoryHistoryViewProvider: this.repositoryHistoryViewProvider,
      lspManager: this.lspManagerValue,
      projectEnvironmentViewProvider: this.projectEnvironmentViewProvider,
      standaloneServerViewProvider: this.standaloneServerViewProvider,
      universalPanelViewProvider: this.universalPanelViewProvider,
      aiMcpViewProvider: this.aiMcpViewProviderValue,
      fileCompareController: this.fileCompareControllerFor(runtime),
      revealTreeNode: (predicate, rootPath) =>
        Promise.resolve(this.universalPanelViewProvider.revealNode(predicate, rootPath) === 'revealed'),
      platformDiagnosticsPublisher: this.platformDiagnosticsPublisher,
    };
  }

  /** Контроллер сравнения файла для конкретного проекта окна. */
  private mxlProjectRuntimeForPath(descriptorPath: string): ProjectContextRuntime | undefined {
    const owner = this.workspaceProjects.ownerOf(vscode.Uri.file(descriptorPath));
    if (owner !== undefined && !owner.closing) {
      return owner as ProjectContextRuntime;
    }
    return undefined;
  }

  private mxlProjectServicesFor(runtime: ProjectContextRuntime): MxlEditorProjectServices {
    return {
      mxlTemplateService: runtime.mxlTemplateService,
      supportService: runtime.supportService,
      repositoryService: runtime.repositoryService,
      afterMutation: (changedFiles) => this.afterMxlMutation(runtime, changedFiles),
    };
  }

  private afterMxlMutation(runtime: ProjectContextRuntime, changedFiles: readonly string[]): void {
    runtime.suppressConfigurationReloadForFiles([...changedFiles]);
    runtime.markChangedConfigurationByFiles([...changedFiles]);
    runtime.treeProvider.refresh();
    this.refreshActionsView();
  }

  private fileCompareControllerFor(runtime: ProjectContextRuntime): FileCompareController {
    const cached = this.fileCompareControllers.get(runtime);
    if (cached) {
      return cached;
    }
    const controller = new FileCompareController(
      { ...runtime.services },
      () => runtime.gitRoot,
      this.onecRepositoryContentProvider
    );
    this.fileCompareControllers.set(runtime, controller);
    return controller;
  }

  private buildWindowUi(runtime: ProjectContextRuntime): void {
    const activeRuntime = (): ProjectContextRuntime => this.selectedProject() ?? runtime;
    const activeTreeProvider = new Proxy(runtime.treeProvider, {
      get: (target, property) => {
        if (property === 'onDidChangeTreeData') {
          return this.selectedProjectTreeChanged.event;
        }
        const tree = this.selectedProject()?.treeProvider ?? target;
        const value = Reflect.get(tree, property) as unknown;
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(tree)
          : value;
      },
    });
    const activeGitStatus = new Proxy(runtime.gitMetadataStatusService, {
      get: (target, property) => {
        const service = this.selectedProject()?.gitMetadataStatusService ?? target;
        const value = Reflect.get(service, property) as unknown;
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(service)
          : value;
      },
    });
    const activeWorkingSetFilter = {
      getStatus: () => (this.selectedProject()?.workingSetFilterController ?? runtime.workingSetFilterController).getStatus(),
      toggle: () => (this.selectedProject()?.workingSetFilterController ?? runtime.workingSetFilterController).toggle(),
    };
    this.gitMetadataDecorationProvider = new GitMetadataDecorationProvider(runtime.gitMetadataStatusService);
    this.metadataChangesViewProvider = new MetadataChangesViewProvider(this.context.extensionUri, {
      gitRoot: null,
      getConfigRoots: () => activeRuntime().changesConfigRoots,
      treeProvider: activeTreeProvider,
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

    this.context.subscriptions.push(
      this.selectedProjectChanged.event(() => {
        // Выбор узла свойств прежнего проекта недействителен в новом.
        this.propertiesViewProvider.selectNode(undefined);
        const selected = activeRuntime();
        this.metadataChangesViewProvider.setGitRoot(selected.gitRoot);
        this.metadataChangesViewProvider.updateConfigRoots();
        this.metadataChangesViewProvider.refresh();
      })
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
    this.mxlEditorViewProvider = new MxlEditorViewProvider({
      mxlTemplateService: runtime.mxlTemplateService,
      supportService: runtime.supportService,
      repositoryService: runtime.repositoryService,
      resolveProject: (descriptorPath) => {
        const owner = this.mxlProjectRuntimeForPath(descriptorPath);
        return owner === undefined ? undefined : this.mxlProjectServicesFor(owner);
      },
      extensionUri: this.context.extensionUri,
      outputChannel: this.outputChannel,
      afterMutation: (changedFiles) => this.afterMxlMutation(runtime, changedFiles),
    });
    this.context.subscriptions.push(this.mxlEditorViewProvider);
    this.formEditorViewProvider = new FormEditorViewProvider(
      runtime.supportService,
      runtime.repositoryService,
      this.context.extensionUri,
      this.outputChannel,
      (changedFiles) => this.afterSubsystemContentMutation(runtime, [...changedFiles], refreshProperties)
    );
    this.context.subscriptions.push(this.formEditorViewProvider);
    this.queryBuilderViewProvider = new QueryBuilderViewProvider(
      this.context.extensionUri,
      new QueryMetadataService()
    );
    this.context.subscriptions.push(this.queryBuilderViewProvider);
    this.skdEditorViewProvider = new SkdEditorViewProvider(
      runtime.dataCompositionSchemaService,
      runtime.supportService,
      runtime.repositoryService,
      this.context.extensionUri,
      (changedFiles) => this.afterSubsystemContentMutation(runtime, [...changedFiles], refreshProperties)
    );
    this.context.subscriptions.push(this.skdEditorViewProvider);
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
      treeProvider: activeTreeProvider,
      setTreeMessage: () => undefined,
      isProjectInitialized: () => activeRuntime().isProjectInitialized(),
      getStandaloneServerStatus: () => activeRuntime().standaloneServerService.getStatus(),
    });
    this.universalPanelViewProvider = new UniversalPanelViewProvider(this.context.extensionUri, {
      state: this.context.workspaceState,
      treeProvider: activeTreeProvider,
      setTreeMessage: () => undefined,
      isProjectInitialized: () => activeRuntime().isProjectInitialized(),
      getStandaloneServerStatus: () => activeRuntime().standaloneServerService.getStatus(),
      refreshStandaloneServerStatus: () => activeRuntime().standaloneServerService.refreshHealth(),
      getToolbarContext: () => {
        const uri = vscode.window.activeTextEditor?.document.uri;
        return {
          busy: this.configurationOperationGuard.isBusy,
          handoff: activeRuntime().debugSessionController.currentHandoffAvailability(),
          catalogOpen: uri !== undefined && BslTemplateCatalogWatcher.isCatalogUri(this.context, uri),
        };
      },
      getProcessingState: () => activeRuntime().getProcessingState(),
      gitMetadataStatusService: activeGitStatus,
      refreshActionsView: () => this.refreshActionsView(),
      workingSetFilter: activeWorkingSetFilter,
      selectPropertiesNode: (node) => this.propertiesViewProvider.selectNode(node),
      log: (message) => this.outputChannel.appendLine(message),
      projects: {
        list: () => this.workspaceProjects.list()
          .filter((context) => !context.closing)
          .map((context) => ({
            id: context.id,
            name: context.folder.name,
            path: context.folder.uri.fsPath,
          })),
        activeId: () => activeRuntime().id,
        select: (projectId) => this.selectProject(projectId),
        selectForResource: (resource) => {
          const owner = this.workspaceProjects.ownerOf(resource);
          return owner !== undefined && this.selectProject(owner.id);
        },
        onDidChange: (listener) => vscode.Disposable.from(
          this.selectedProjectChanged.event(listener),
          this.workspaceProjectsChanged.event(listener)
        ),
        executeCommand: async (projectId, command, node, options) => {
          const project = this.workspaceProjects.get(projectId);
          // Пока сообщение шло, выбор уже мог смениться — устаревшее действие не выполняем.
          if (!project || project.closing || this.selectedProject()?.id !== project.id) {
            return;
          }
          if (command === 'onecdev.revealActiveModule') {
            await vscode.commands.executeCommand(command);
            return;
          }
          const execute = (): Thenable<unknown> => {
            if (node && options !== undefined) {
              return vscode.commands.executeCommand(command, node, options);
            }
            if (node) {
              return vscode.commands.executeCommand(command, node);
            }
            if (command === 'onecdev.bslTemplates.openProject' || command === 'onecdev.bslTemplates.hide') {
              return vscode.commands.executeCommand(command, project.folder.uri);
            }
            return vscode.commands.executeCommand(command);
          };
          await Promise.resolve(this.commandRegistry.runInProject(project, execute));
        },
      },
    });
    this.context.subscriptions.push(
      this.universalPanelViewProvider,
      this.repositoryHistoryViewProvider,
      this.subsystemEditorViewProvider,
      this.projectEnvironmentViewProvider,
      this.standaloneServerViewProvider
    );

    this.lspServedProjectId = runtime.id;
    const lspManager = new LspManager(this.context, this.outputChannel, async (binary) => {
      const served = this.selectedLspServedProject(runtime);
      const result = await served.bslAnalyzerConfigService.prepareForStart({
        ...binary,
        projectInitialized: served.isProjectInitialized(),
      });
      const line = formatServiceExcludeLog(result);
      if (line) {
        this.outputChannel.appendLine(line);
      }
    });
    this.lspManagerValue = lspManager;
    runtime.bindSharedServices(this.sharedServicesFor(runtime));
    this.context.subscriptions.push(
      vscode.window.registerFileDecorationProvider(this.gitMetadataDecorationProvider),
      this.gitMetadataDecorationProvider
    );
  }

  private debugControllerForFolder(folder: vscode.WorkspaceFolder | undefined): DebugSessionController | undefined {
    if (!folder) {
      return this.primaryContext?.debugSessionController;
    }
    const owner = this.workspaceProjects.ownerOf(folder.uri);
    return owner && !owner.closing
      ? (owner as ProjectContextRuntime).debugSessionController
      : undefined;
  }

  private requirePrimary(): ProjectContextRuntime {
    if (!this.primaryContext) {
      throw new Error('Контекст проекта не создан');
    }
    return this.primaryContext;
  }

  private selectedLspServedProject(fallback: ProjectContextRuntime): ProjectContextRuntime {
    const served = this.lspServedProjectId
      ? this.workspaceProjects.get(this.lspServedProjectId)
      : undefined;
    if (served && !served.closing) {
      return served as ProjectContextRuntime;
    }
    return fallback;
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
    this.selectedProjectChanged.dispose();
    this.selectedProjectTreeChanged.dispose();
    this.workspaceProjectsChanged.dispose();
    // Статус-бар хранилища создаётся лениво и не попадает в subscriptions —
    // диспозим его явно, наравне с disposeCachedAgentOperationServices.
    disposeRepositoryCommandStatusBar();
    await this.workspaceFolderUpdateChain;
    await Promise.allSettled([
      this.workspaceProjects.close(),
      this.mcpCoordinator ? this.mcpCoordinator.deactivate() : this.mcpServerValue?.stop(),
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
    const refreshForEditor = (): void => {
      const editor = vscode.window.activeTextEditor;
      const owner = editor ? this.workspaceProjects.ownerOf(editor.document.uri) : undefined;
      const target = owner && !owner.closing
        ? owner as ProjectContextRuntime
        : this.selectedProject() ?? this.requirePrimary();
      this.fileCompareControllerFor(target).refreshContext(editor);
    };
    this.context.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor(() => refreshForEditor()),
      vscode.workspace.onDidCloseTextDocument(({ uri }) => this.onecRepositoryContentProvider.release(uri)),
      this.selectedProjectChanged.event(() => refreshForEditor())
    );
    refreshForEditor();
  }

  /**
   * Контекст enablement команд импорта/обновления выставляется только отсюда:
   * guard общий для всех путей (включая синхронизацию с хранилищем), поэтому
   * команды гаснут, какая бы из операций его ни заняла.
   */
  private wireConfigurationOperationContext(): void {
    const subscription = this.configurationOperationGuard.onDidChangeBusy((busy) => {
      this.universalPanelViewProvider.refreshToolbar();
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
    registerCommands(
      this.context,
      this.routingCommandServices,
      runtime.debugSessionController,
      this.commandRegistry
    );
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
          void this.mcpCoordinator?.requestSettingsChange();
        }
        if (event.affectsConfiguration('onecdev.aiMcp')) {
          this.startBslAnalyzerMcpServers();
        }
        this.aiMcpViewProviderValue?.refresh();
      })
    );
  }

  private currentMcpOptions(): V8McpServerOptions {
    const config = vscode.workspace.getConfiguration('onecdev');
    const host = config.get<string>('mcp.host', '127.0.0.1');
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
      this.outputChannel.appendLine(`[mcp][warn] Небезопасный адрес "${host}" отклонён, используется 127.0.0.1.`);
    }
    const port = config.get<number>('mcp.port', 38481);
    return {
      host: host === '127.0.0.1' || host === 'localhost' || host === '::1' ? host : '127.0.0.1',
      port,
    };
  }

  private startMcpServer(force = false): void {
    void this.mcpCoordinator?.requestStart(force);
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
