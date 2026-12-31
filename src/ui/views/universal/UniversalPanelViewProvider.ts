import * as vscode from 'vscode';
import type { GitMetadataStatusService } from '../../../infra/git/GitMetadataStatusService';
import type { StandaloneServerStatus } from '../../../infra/standalone';
import { isNativeFormMenuNode } from './nativeFormMenu';
import { buildNavigatorToolbarMenus, pickToolbarConfigurationRoot, TOOLBAR_ROOT_COMMANDS, type NavigatorToolbarContext, type NavigatorToolbarMenus } from './navigatorToolbarActions';
import { collectNodeActions } from './nodeContextMenu';
import { buildNodeDto, buildNodeKey } from './nodeDtoBuilder';
import type { TreeNodeDto } from './_types';
import { WebviewHtmlFactory } from '../webview/WebviewHtmlFactory';
import { resolveWebviewLocalResourceRoots } from '../webview/webviewResourceRoots';
import { isWebviewCommandAllowed } from '../webview/webviewCommandGuard';
import type { MetadataNodeLookup, MetadataTreeProvider } from '../../tree/MetadataTreeProvider';
import type { MetadataNode } from '../../tree/TreeNode';
import type { WorkingSetFilterController, WorkingSetFilterStatus } from '../../tree/WorkingSetFilterController';

export type RevealNodeResult = 'revealed' | 'filtered' | 'missing';

interface CachedNodeDto {
  readonly dto: TreeNodeDto;
  readonly contextValue: MetadataNode['contextValue'];
  readonly repositoryLock: MetadataNode['repositoryLock'];
  readonly repositoryRemovalRestricted: MetadataNode['repositoryRemovalRestricted'];
}

export interface UniversalProjectDto {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

export interface UniversalPanelProjectServices {
  list(): readonly UniversalProjectDto[];
  activeId(): string;
  select(projectId: string): boolean;
  selectForResource?(resource: vscode.Uri): boolean;
  onDidChange(listener: () => void): vscode.Disposable;
  executeCommand?(
    projectId: string,
    command: string,
    node?: MetadataNode,
    options?: Record<string, unknown>
  ): Promise<void>;
}

interface UniversalPanelState {
  readonly initialized: boolean;
  readonly processing: boolean;
  readonly processingTitle?: string;
  readonly processingMessage?: string;
  readonly searchQuery: string;
  readonly workingSetFilter: WorkingSetFilterStatus;
  readonly openNodeIds: readonly string[];
  readonly selectedNodeId?: string;
  readonly rootNodes: readonly TreeNodeDto[];
  readonly toolbarMenus: NavigatorToolbarMenus;
  readonly configurationBusy: boolean;
  readonly standaloneStatus: {
    readonly configured: boolean;
    readonly state: string;
    readonly port?: number;
    readonly pid?: number;
    readonly name?: string;
  };
  readonly treeGeneration?: number;
  readonly projectId?: string;
  readonly projects?: readonly UniversalProjectDto[];
}

interface UniversalPanelServices {
  readonly state: vscode.Memento;
  readonly treeProvider: MetadataTreeProvider;
  readonly setTreeMessage: (message: string | undefined) => void;
  readonly isProjectInitialized: () => boolean;
  readonly getToolbarContext?: () => Omit<NavigatorToolbarContext, 'standalone'>;
  readonly getStandaloneServerStatus: () => StandaloneServerStatus;
  readonly refreshStandaloneServerStatus: () => Promise<StandaloneServerStatus>;
  readonly getProcessingState: () => UniversalPanelProcessingState;
  readonly gitMetadataStatusService: GitMetadataStatusService;
  readonly refreshActionsView: () => void;
  readonly workingSetFilter: Pick<WorkingSetFilterController, 'getStatus' | 'toggle'>;
  readonly selectPropertiesNode: (node: MetadataNode | undefined) => void;
  readonly log?: (message: string) => void;
  readonly projects?: UniversalPanelProjectServices;
}

export interface UniversalPanelProcessingState {
  readonly active: boolean;
  readonly title?: string;
  readonly message?: string;
}

// ── Сообщения от webview (формат MessageBus / UiToHostMessage) ──

interface WebviewMessage {
  readonly type: 'ready' | 'refresh' | 'command' | 'request';
  readonly command?: string;
  readonly requestId?: string;
  readonly name?: string;
  readonly payload?: unknown;
  readonly projectId?: string;
  readonly treeGeneration?: number;
}

const FALLBACK_HTML =
  '<!DOCTYPE html><html lang="ru"><body style="font-family:var(--vscode-font-family);padding:12px">' +
  'Не удалось загрузить панель. Подробности — в выводе «1С Редактор».</body></html>';

const CHILDREN_CHUNK_SIZE = 40;
const PASSIVE_NODE_ACTIONS = new Set<string>([
  'onecdev.showProperties',
  'onecdev.openXmlFile',
  'onecdev.openObjectModule',
  'onecdev.openManagerModule',
  'onecdev.openConstantModule',
  'onecdev.openRecordSetModule',
  'onecdev.openServiceModule',
  'onecdev.openCommonModuleCode',
  'onecdev.openCommandModule',
  'onecdev.openFormModule',
]);

/**
 * Универсальная панель — основной навигатор метаданных на Vue.
 * Генерирует HTML через renderVueWebviewHtml, передаёт состояние дерева как TreeNodeDto[].
 */
export class UniversalPanelViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewType = 'onecdevUniversal';
  private static readonly selectedNodeStateKey = 'onecdev.universalPanel.selectedNodeKey';

  private view: vscode.WebviewView | undefined;
  private readonly nodeById = new Map<string, MetadataNode>();
  private readonly nodeKeyById = new Map<string, string>();
  /**
   * Кэш неизменяемой части DTO на время между обновлениями дерева/webview:
   * показ активного модуля перестраивает состояние, но не декодирует и не
   * собирает меню/иконки уже открытых узлов заново.
   */
  private nodeDtoCache = new WeakMap<MetadataNode, CachedNodeDto>();
  private readonly openNodeKeys = new Set<string>();
  private readonly openNodeKeysByProject = new Map<string, Set<string>>();
  private readonly selectedNodeKeyByProject = new Map<string, string | undefined>();
  private readonly treeListener: vscode.Disposable;
  private readonly projectListener: vscode.Disposable | undefined;
  private activeProjectId: string;
  private viewDisposables: vscode.Disposable[] = [];
  /** Кэш зарегистрированных команд для guard'а webview (S2); команды расширения стабильны после активации. */
  private registeredCommandsCache: readonly string[] | undefined;
  private restorePropertiesSelection = true;
  private selectedNodeKey: string | undefined;
  private treeGeneration = 0;
  private projectsSignature: string;
  private cachedRootNodes: TreeNodeDto[] = [];
  private currentOpenNodeIds = new Set<string>();
  private currentSelectedNodeId: string | undefined;
  private scrollToSelection = false;
  // Webview прислал 'ready' (Vue примонтировался). На медленном холодном старте
  // (Windows) первый рендер при восстановлении вью мог не успеть смонтироваться —
  // тогда панель остаётся пустой. Этот флаг + healTimer перерисовывают её сами.
  private ready = false;
  private healAttempts = 0;
  private healTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly services: UniversalPanelServices
  ) {
    this.activeProjectId = services.projects?.activeId() ?? 'default';
    this.projectsSignature = this.computeProjectsSignature();
    this.selectedNodeKey = this.readSelectedNodeKey(this.activeProjectId);
    this.treeListener = this.services.treeProvider.onDidChangeTreeData(() => {
      this.refresh();
    });
    this.projectListener = services.projects?.onDidChange(() => {
      this.handleProjectChanged();
    });
  }

  private selectedStateKey(projectId: string): string {
    return this.services.projects
      ? `${UniversalPanelViewProvider.selectedNodeStateKey}:${projectId}`
      : UniversalPanelViewProvider.selectedNodeStateKey;
  }

  private readSelectedNodeKey(projectId: string): string | undefined {
    const key = this.selectedStateKey(projectId);
    const stored = this.services.state.get<string>(key);
    if (stored !== undefined) {
      return stored;
    }
    if (!this.services.projects) {
      return undefined;
    }
    const legacy = this.services.state.get<string>(UniversalPanelViewProvider.selectedNodeStateKey);
    if (legacy === undefined) {
      return undefined;
    }
    return this.services.projects.list()[0]?.id === projectId ? legacy : undefined;
  }

  private computeProjectsSignature(): string {
    return (this.services.projects?.list() ?? [])
      .map((project) => `${project.id}\u0000${project.path}`)
      .join('\u0000');
  }

  private handleProjectChanged(): void {
    const nextId = this.services.projects?.activeId();
    if (!nextId) {
      return;
    }
    const signature = this.computeProjectsSignature();
    const listChanged = signature !== this.projectsSignature;
    this.projectsSignature = signature;
    if (nextId === this.activeProjectId) {
      if (listChanged) {
        this.postState();
      }
      return;
    }
    this.openNodeKeysByProject.set(this.activeProjectId, new Set(this.openNodeKeys));
    this.selectedNodeKeyByProject.set(this.activeProjectId, this.selectedNodeKey);
    this.activeProjectId = nextId;
    this.invalidateNodeDtoCache();
    this.openNodeKeys.clear();
    for (const key of this.openNodeKeysByProject.get(nextId) ?? []) {
      this.openNodeKeys.add(key);
    }
    this.selectedNodeKey = this.selectedNodeKeyByProject.get(nextId) ?? this.readSelectedNodeKey(nextId);
    this.selectedNodeKeyByProject.delete(nextId);
    // Все id узлов прежнего поколения истекают: сообщения старого webview отсекаются.
    this.treeGeneration += 1;
    this.currentOpenNodeIds = new Set<string>();
    this.currentSelectedNodeId = undefined;
    this.restorePropertiesSelection = true;
    this.postState();
  }

  // ── WebviewViewProvider ──

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    // View может пересоздаваться (сворачивание/разворачивание контейнера),
    // поэтому освобождаем подписки прошлого экземпляра, чтобы они не накапливались.
    this.disposeViewSubscriptions();
    // asWebviewUri уникален для экземпляра webview: старые DTO с URI прежнего webview негодны.
    this.invalidateNodeDtoCache();
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: resolveWebviewLocalResourceRoots(this.extensionUri, { includeIcons: true }),
    };

    this.renderHtml();
    this.viewDisposables.push(
      webviewView.webview.onDidReceiveMessage((message: WebviewMessage) => {
        void this.handleMessage(message);
      }),
      webviewView.onDidChangeVisibility(() => {
        // Перерисовываем при показе только если вью так и не сообщила о готовности
        // (пустая панель после неудачного восстановления), не сбрасывая рабочее состояние.
        if (webviewView.visible && !this.ready) {
          this.renderHtml();
        } else if (webviewView.visible && this.scrollToSelection) {
          this.postState();
        }
      }),
      webviewView.onDidDispose(() => {
        this.treeGeneration += 1;
        this.view = undefined;
        this.invalidateNodeDtoCache();
        this.clearHealTimer();
        this.disposeViewSubscriptions();
      })
    );
  }

  /** Ставит HTML и запускает контроль готовности webview. */
  private renderHtml(): void {
    if (!this.view) {return;}
    this.ready = false;
    this.healAttempts = 0;
    try {
      this.view.webview.html = this.buildHtml(this.view.webview);
    } catch (error) {
      // resolveWebviewView не должен бросать — иначе VS Code заменит вью
      // плейсхолдером «Ошибка при восстановлении представления».
      this.logError('Не удалось построить HTML панели', error);
      this.view.webview.html = FALLBACK_HTML;
      return;
    }
    this.scheduleHealCheck();
  }

  /**
   * Если webview не пришлёт 'ready' за отведённое время, повторно ставим HTML.
   * Покрывает гонку восстановления вью на медленном старте, когда первый рендер
   * не смонтировался и панель осталась пустой.
   */
  private scheduleHealCheck(): void {
    this.clearHealTimer();
    this.healTimer = setTimeout(() => {
      this.healTimer = undefined;
      if (this.ready || !this.view || this.healAttempts >= 2) {return;}
      this.healAttempts += 1;
      this.view.webview.html = this.buildHtml(this.view.webview);
      this.scheduleHealCheck();
    }, 2500);
  }

  private clearHealTimer(): void {
    if (this.healTimer) {
      clearTimeout(this.healTimer);
      this.healTimer = undefined;
    }
  }

  private disposeViewSubscriptions(): void {
    for (const disposable of this.viewDisposables) {
      disposable.dispose();
    }
    this.viewDisposables = [];
  }

  refresh(): void {
    // Явный refresh (в том числе refreshActionsView) пересчитывает декорации и
    // действия меню, поэтому прежние DTO невалидны даже без tree-события.
    this.invalidateNodeDtoCache();
    if (this.view) {
      this.postState();
    }
  }

  private invalidateNodeDtoCache(): void {
    this.nodeDtoCache = new WeakMap();
  }

  refreshToolbar(): void {
    void this.view?.webview.postMessage({ type: 'state', state: this.toolbarState() });
  }

  getActiveTreeProvider(): MetadataTreeProvider {
    return this.services.treeProvider;
  }

  selectProjectForResource(resource: vscode.Uri): boolean {
    return this.services.projects?.selectForResource?.(resource) ?? true;
  }

  revealNode(predicate: (node: MetadataNode) => boolean, rootPath?: string): RevealNodeResult {
    const tree = this.services.treeProvider;
    return this.revealFoundNode(tree.findNode(predicate, rootPath), tree);
  }

  /** Показывает объект по каноническому XML-пути без полного обхода дерева. */
  revealNodeByLookup(lookup: MetadataNodeLookup, rootPath?: string): RevealNodeResult {
    const tree = this.services.treeProvider;
    return this.revealFoundNode(tree.findNodeByXmlPath(lookup, rootPath), tree);
  }

  private revealFoundNode(node: MetadataNode | undefined, tree: MetadataTreeProvider): RevealNodeResult {
    if (!node) {return 'missing';}

    const keys: string[] = [];
    for (let current: MetadataNode | undefined = node; current; current = tree.getParent(current)) {
      keys.push(buildNodeKey(current, ''));
    }
    keys.reverse();
    if (tree.getSearchQuery() || this.services.workingSetFilter.getStatus().active) {
      // Фильтры клонируют узлы. Проверяем путь в видимом дереве по ключам.
      let siblings = tree.getChildren();
      for (const key of keys) {
        const visible = siblings.find((candidate) => buildNodeKey(candidate, '') === key);
        if (!visible) {return 'filtered';}
        siblings = tree.getChildren(visible);
      }
    }

    this.rememberSelection(keys.join('/'));
    this.selectPropertiesNode(node);
    this.scrollToSelection = true;
    if (this.view?.visible && this.ready) {
      this.postState();
    }
    return 'revealed';
  }

  async showNavigator(): Promise<void> {
    if (this.view?.visible) {return;}
    const open = `${UniversalPanelViewProvider.viewType}.open`;
    if ((await vscode.commands.getCommands()).includes(open)) {
      await vscode.commands.executeCommand(open, { preserveFocus: true });
      return;
    }
    /* c8 ignore start -- этот путь проверяется в Extension Host VS Code 1.85; в 1.100+ команда open уже зарегистрирована. */
    const editor = vscode.window.activeTextEditor;
    await vscode.commands.executeCommand(`${UniversalPanelViewProvider.viewType}.focus`);
    if (editor && editor === vscode.window.activeTextEditor) {
      await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
    }
    /* c8 ignore stop */
  }

  dispose(): void {
    this.treeGeneration += 1;
    this.invalidateNodeDtoCache();
    this.treeListener.dispose();
    this.projectListener?.dispose();
    this.clearHealTimer();
    this.disposeViewSubscriptions();
  }

  // ── HTML (Vue) ──

  private buildHtml(webview: vscode.Webview): string {
    const factory = new WebviewHtmlFactory(this.extensionUri);
    return factory.renderVueWebviewHtml({
      webview,
      title: 'Метаданные',
      entry: 'universal',
      viewKind: 'universal',
      initialState: this.buildInitialState(),
      csp: { allowStyles: true, allowImages: true },
    });
  }

  private buildInitialState(): UniversalPanelState {
    this.nodeById.clear();
    this.nodeKeyById.clear();
    this.cachedRootNodes = this.buildRootNodes();
    this.projectsSignature = this.computeProjectsSignature();
    const processingState = this.services.getProcessingState();
    const standalone = this.services.getStandaloneServerStatus();
    return {
      initialized: this.services.isProjectInitialized(),
      processing: processingState.active,
      processingTitle: processingState.title,
      processingMessage: processingState.message,
      searchQuery: this.services.treeProvider.getSearchQuery(),
      workingSetFilter: this.services.workingSetFilter.getStatus(),
      openNodeIds: [...this.currentOpenNodeIds],
      selectedNodeId: this.currentSelectedNodeId,
      rootNodes: this.cachedRootNodes,
      ...this.toolbarState(standalone),
      standaloneStatus: this.toStatusDto(standalone),
      treeGeneration: this.treeGeneration,
      projectId: this.activeProjectId,
      projects: this.services.projects?.list(),
    };
  }

  private postState(): void {
    if (!this.view) {return;}
    this.cachedRootNodes = this.buildRootNodes();
    const revealNodeId = this.ready && this.view.visible && this.scrollToSelection
      ? this.currentSelectedNodeId
      : undefined;
    if (revealNodeId) {this.scrollToSelection = false;}
    const processingState = this.services.getProcessingState();
    const standalone = this.services.getStandaloneServerStatus();
    void this.view.webview.postMessage({
      type: 'state',
      state: {
        initialized: this.services.isProjectInitialized(),
        processing: processingState.active,
        processingTitle: processingState.title,
        processingMessage: processingState.message,
        searchQuery: this.services.treeProvider.getSearchQuery(),
        workingSetFilter: this.services.workingSetFilter.getStatus(),
        openNodeIds: [...this.currentOpenNodeIds],
        selectedNodeId: this.currentSelectedNodeId ?? null,
        revealNodeId,
        rootNodes: this.cachedRootNodes,
        ...this.toolbarState(standalone),
        standaloneStatus: this.toStatusDto(standalone),
        treeGeneration: this.treeGeneration,
        projectId: this.activeProjectId,
        projects: this.services.projects?.list(),
      },
    });
  }

  // ── Сообщения от webview ──

  private async handleMessage(msg: WebviewMessage): Promise<void> {
    if (msg.type === 'ready') {
      this.ready = true;
      this.clearHealTimer();
      if (this.scrollToSelection && this.view?.visible) {this.postState();}
      return;
    }

    if (this.services.getProcessingState().active) {return;}

    if (msg.type === 'command' || msg.type === 'request') {
      const command = msg.command ?? '';
      const selectPayload = msg.payload as { projectId?: unknown } | undefined;
      if (msg.type === 'command' && command === 'selectProject') {
        const targetId = typeof selectPayload?.projectId === 'string' ? selectPayload.projectId : '';
        if (this.services.projects?.select(targetId)) {
          this.postState();
        }
        return;
      }
      if (this.services.projects && msg.projectId !== this.activeProjectId) {
        return;
      }
      // Снимок дерева сменился: id и действия прежнего webview относятся к устаревшему состоянию.
      if (msg.treeGeneration !== this.treeGeneration) {
        return;
      }
    }

    if (msg.type === 'command') {
      // Проект фиксируется до первого await: переключение во время проверки
      // команды не должно переносить уже принятое действие в другой проект.
      await this.handleCommand(msg.command ?? '', msg.payload, this.activeProjectId);
      return;
    }

    if (msg.type === 'request') {
      await this.handleRequest(msg.name ?? '', msg.requestId ?? '', msg.payload);
    }
  }

  async executeNativeFormMenuAction(actionId: string, context: unknown): Promise<void> {
    const target = context as { onecdevFormMenuNodeId?: unknown; onecdevFormMenuNodeKey?: unknown } | undefined;
    const nodeId = target?.onecdevFormMenuNodeId;
    if (typeof nodeId !== 'string' || typeof target?.onecdevFormMenuNodeKey !== 'string'
      || this.nodeKeyById.get(nodeId) !== target.onecdevFormMenuNodeKey) {
      return;
    }
    const node = this.nodeById.get(nodeId);
    if (!node || !isNativeFormMenuNode(node)) {return;}
    const actions = collectNodeActions(node, { getEntries: () => this.services.treeProvider.getEntries() });
    if (actions.some((action) => action.command === actionId)) {
      await this.executeNodeAction(node, actionId, this.activeProjectId);
    }
  }

  private async executeNodeAction(node: MetadataNode, actionId: string, projectId: string): Promise<void> {
    await this.executeCommand(actionId, projectId, node);
    if (!PASSIVE_NODE_ACTIONS.has(actionId)) {
      this.services.refreshActionsView();
    }
  }

  private async handleCommand(command: string, payload: unknown, projectId: string): Promise<void> {
    const p = payload as { nodeId?: string; actionId?: string } | undefined;
    if (p?.nodeId && !this.nodeById.has(p.nodeId)) {
      return;
    }

    // Выбор узла
    if (command === 'selectNode' && p?.nodeId) {
      await this.selectNode(p.nodeId, projectId);
      return;
    }

    if (command === 'nodeDefault' && p?.nodeId) {
      await this.executeNodeDefault(p.nodeId, projectId);
      return;
    }

    if (command === 'toggleNode' && p?.nodeId) {
      this.rememberNodeState(p.nodeId, Boolean((payload as { open?: boolean } | undefined)?.open));
      return;
    }

    // Действие узла (контекстное меню / inline-кнопка)
    if (command === 'executeNodeAction' && p?.nodeId && p.actionId) {
      const node = this.nodeById.get(p.nodeId);
      if (node) {
        await this.executeNodeAction(node, p.actionId, projectId);
      }
      return;
    }

    // Корневые команды используют выбранную конфигурацию, если она определена.
    const node = p?.nodeId ? this.nodeById.get(p.nodeId) : undefined;
    if (!node && TOOLBAR_ROOT_COMMANDS.has(command)) {
      const target = await pickToolbarConfigurationRoot(this.services.treeProvider, this.selectedNodeKey);
      if (target && projectId === this.activeProjectId) {
        await this.executeCommand(command, projectId, target);
      }
      return;
    }
    await this.executeCommand(command, projectId, node);
  }

  private async handleRequest(name: string, requestId: string, payload?: unknown): Promise<void> {
    const p = payload as { nodeId?: string; query?: string } | undefined;

    if (name === 'loadChildren' && p?.nodeId) {
      await this.loadChildren(p.nodeId);
      return;
    }

    if (name === 'search') {
      const query = typeof payload === 'string' ? payload : (p?.query ?? '');
      this.applySearch(query);
      this.postState();
      return;
    }

    if (name === 'toggleWorkingSetFilter') {
      // Состояние панели публикует контроллер (onDidChangeStatus) — и при включении,
      // и по окончании асинхронного пересчёта.
      await this.services.workingSetFilter.toggle();
      return;
    }

    if (name === 'refreshStandaloneStatus') {
      const projectId = this.activeProjectId;
      const status = await this.services.refreshStandaloneServerStatus();
      if (projectId === this.activeProjectId) {
        await this.postStandaloneStatus(status);
      }
      return;
    }

    if (name === 'refreshToolbarMenus') {
      await this.view?.webview.postMessage({ type: 'reply', requestId, payload: { ...this.toolbarState(), projectId: this.activeProjectId } });
    }
  }

  private toolbarState(standalone = this.services.getStandaloneServerStatus()): Pick<UniversalPanelState, 'toolbarMenus' | 'configurationBusy'> {
    const context = this.services.getToolbarContext?.() ?? { busy: false, handoff: 'none', catalogOpen: false };
    return {
      toolbarMenus: buildNavigatorToolbarMenus({ ...context, standalone }),
      configurationBusy: context.busy,
    };
  }

  private async postStandaloneStatus(status = this.services.getStandaloneServerStatus()): Promise<void> {
    await this.view?.webview.postMessage({
      type: 'standaloneStatus',
      status: this.toStatusDto(status),
    });
  }

  // ── Построение дерева ──

  private buildRootNodes(): TreeNodeDto[] {
    this.treeGeneration += 1;
    this.nodeById.clear();
    this.nodeKeyById.clear();
    this.currentOpenNodeIds = new Set<string>();
    this.currentSelectedNodeId = undefined;
    let roots: MetadataNode[];
    try {
      roots = this.services.treeProvider.getChildren();
    } catch (error) {
      this.logError('Не удалось получить корневые узлы дерева', error);
      return [];
    }
    return roots.flatMap((node) => {
      try {
        return [this.buildTreeNode(node, '')];
      } catch (error) {
        // Сбой одного корня не должен ронять весь resolveWebviewView (иначе VS Code
        // показывает плейсхолдер «Ошибка при восстановлении представления»).
        this.logError(`Не удалось построить узел дерева: ${node.textLabel}`, error);
        return [];
      }
    });
  }

  private logError(message: string, error: unknown): void {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
    this.services.log?.(`[universal] ${message}: ${detail}`);
  }

  private buildTreeNode(node: MetadataNode, parentKey: string): TreeNodeDto {
    const cached = this.nodeDtoCache.get(node);
    // Стабильный ключ вместо позиционного id: после пересборки дерева прежний id не адресует другой узел.
    const nodeKey = cached ? cached.dto.key : buildNodeKey(node, parentKey);
    const id = nodeKey;
    this.nodeById.set(id, node);
    this.nodeKeyById.set(id, nodeKey);

    const hasChildren = Boolean(node.childrenLoader);
    const open = this.openNodeKeys.has(nodeKey) || this.isSelectedAncestor(nodeKey);
    const selected = this.selectedNodeKey === nodeKey;
    if (open) {
      this.currentOpenNodeIds.add(id);
    }
    if (selected) {
      this.currentSelectedNodeId = id;
      if (this.restorePropertiesSelection) {
        this.selectPropertiesNode(node);
      }
    }

    // Дети загружаем сразу, если узел открыт (как в старом коде).
    // Сбой обхода (например, недоступный XML) не должен ронять весь рендер —
    // узел остаётся свёрнутым и подгрузится лениво.
    let children: TreeNodeDto[] | undefined;
    let loaded = false;
    if (open && hasChildren) {
      try {
        const raw = this.services.treeProvider.getChildren(node);
        children = raw.map((child) => this.buildTreeNode(child, nodeKey));
        loaded = true;
      } catch (error) {
        this.logError(`Не удалось загрузить дочерние узлы: ${node.textLabel}`, error);
        children = undefined;
        loaded = false;
      }
    }

    if (cached !== undefined && this.isCachedNodeDtoValid(cached, node)) {
      return open ? { ...cached.dto, id, key: nodeKey, hasChildren, loaded, children } : cached.dto;
    }

    this.services.treeProvider.getTreeItem(node);
    const dto = buildNodeDto(node, { id, key: nodeKey, hasChildren, loaded, children, contextValue: node.contextValue }, {
      extensionUri: this.extensionUri,
      webview: this.view?.webview,
      getEntries: () => this.services.treeProvider.getEntries(),
      gitMetadataStatusService: this.services.gitMetadataStatusService,
    });
    this.nodeDtoCache.set(node, {
      dto: { ...dto, loaded: false, children: undefined },
      contextValue: node.contextValue,
      repositoryLock: node.repositoryLock,
      repositoryRemovalRestricted: node.repositoryRemovalRestricted,
    });
    return dto;
  }

  /** Декорации узла, из которых собираются меню, иконки и статусы DTO. */
  private isCachedNodeDtoValid(cached: CachedNodeDto, node: MetadataNode): boolean {
    return cached.contextValue === node.contextValue
      && cached.repositoryLock === node.repositoryLock
      && cached.repositoryRemovalRestricted === node.repositoryRemovalRestricted;
  }

  // ── Загрузка детей (ленивая — если не загружены при начальном рендере) ──

  private async loadChildren(nodeId: string): Promise<void> {
    const node = this.nodeById.get(nodeId);
    if (!node || !this.view) {return;}

    this.rememberNodeState(nodeId, true);
    const raw = this.services.treeProvider.getChildren(node);
    const parentKey = this.nodeKeyById.get(nodeId) ?? '';
    const generation = this.treeGeneration;
    if (raw.length === 0) {
      await this.view.webview.postMessage({
        type: 'childrenLoaded',
        nodeId,
        children: [],
        append: false,
        done: true,
        treeGeneration: generation,
      });
      return;
    }

    const view = this.view;
    for (let offset = 0; offset < raw.length; offset += CHILDREN_CHUNK_SIZE) {
      // После полного снимка id относятся к другому состоянию дерева.
      if (generation !== this.treeGeneration) {return;}
      const chunk = raw
        .slice(offset, offset + CHILDREN_CHUNK_SIZE)
        .map((child) => this.buildTreeNode(child, parentKey));
      await view.webview.postMessage({
        type: 'childrenLoaded',
        nodeId,
        children: chunk,
        append: offset > 0,
        done: offset + CHILDREN_CHUNK_SIZE >= raw.length,
        treeGeneration: generation,
      });
      if (offset + CHILDREN_CHUNK_SIZE < raw.length) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
  }

  // ── Выбор узла ──

  private async selectNode(nodeId: string, projectId: string): Promise<void> {
    const nodeKey = this.nodeKeyById.get(nodeId);
    if (!nodeKey) {return;}

    this.scrollToSelection = false;
    this.rememberSelection(nodeKey);

    const node = this.nodeById.get(nodeId);
    if (!node) {return;}
    this.selectPropertiesNode(node);
    if (node.command) {
      await this.executeCommand(node.command.command, projectId, node, { preserveFocus: true });
    }
  }

  private rememberSelection(nodeKey: string): void {
    this.selectedNodeKey = nodeKey;
    this.openSelectedAncestors(nodeKey);
    const updates = [
      this.services.state.update(this.selectedStateKey(this.activeProjectId), nodeKey),
    ];
    if (!this.services.projects) {
      updates.push(this.services.state.update(UniversalPanelViewProvider.selectedNodeStateKey, nodeKey));
    }
    void Promise.all(updates).then(undefined, () => undefined);
  }

  private async executeNodeDefault(nodeId: string, projectId: string): Promise<void> {
    const node = this.nodeById.get(nodeId);
    if (!node?.xmlPath) {
      return;
    }
    // Двойной клик по подсистеме открывает полноценный редактор (состав, дочерние подсистемы).
    if (node.nodeKind === 'Subsystem') {
      await this.executeCommand('onecdev.openSubsystemEditor', projectId, node);
      return;
    }
    this.selectPropertiesNode(node);
  }

  private selectPropertiesNode(node: MetadataNode): void {
    this.restorePropertiesSelection = false;
    this.services.selectPropertiesNode(node.xmlPath && !node.hidePropertiesCommand ? node : undefined);
  }

  private async executeCommand(
    command: string,
    projectId: string,
    node?: MetadataNode,
    options?: Record<string, unknown>,
  ): Promise<void> {
    if (!(await this.isWebviewCommandAllowed(command))) {
      this.services.log?.(`[webview][guard] Отклонена команда из webview: ${command}`);
      return;
    }
    try {
      if (this.services.projects?.executeCommand) {
        // Container сам отбрасывает устаревшее действие, если выбор проекта уже сменился.
        await this.services.projects.executeCommand(projectId, command, node, options);
        return;
      }
      if (node) {
        if (options !== undefined) {
          await vscode.commands.executeCommand(command, node, options);
        } else {
          await vscode.commands.executeCommand(command, node);
        }
      } else {
        await vscode.commands.executeCommand(command);
      }
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      await vscode.window.showErrorMessage(`Команда не выполнена: ${text}`);
    }
  }

  /**
   * Проверяет, что инициированная из webview команда допустима (S2): только
   * зарегистрированные команды расширения `onecdev.*`. Список команд
   * кэшируется — команды расширения регистрируются при активации и стабильны.
   */
  private async isWebviewCommandAllowed(command: string): Promise<boolean> {
    this.registeredCommandsCache ??= await vscode.commands.getCommands(true);
    return isWebviewCommandAllowed(command, this.registeredCommandsCache);
  }

  private rememberNodeState(nodeId: string, open: boolean): void {
    const nodeKey = this.nodeKeyById.get(nodeId);
    if (!nodeKey) {return;}
    if (open) {
      this.openNodeKeys.add(nodeKey);
    } else {
      this.openNodeKeys.delete(nodeKey);
      for (const k of [...this.openNodeKeys]) {
        if (k.startsWith(`${nodeKey}/`)) {this.openNodeKeys.delete(k);}
      }
    }
  }

  private openSelectedAncestors(nodeKey: string): void {
    const parts = nodeKey.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      this.openNodeKeys.add(parts.slice(0, i).join('/'));
    }
  }

  private isSelectedAncestor(nodeKey: string): boolean {
    return Boolean(this.selectedNodeKey?.startsWith(`${nodeKey}/`));
  }

  // ── Поиск ──

  private applySearch(value: string): void {
    const query = value.trim();
    this.services.treeProvider.setSearchQuery(query);
    const hasSearch = query.length > 2;
    void vscode.commands.executeCommand('setContext', 'onecdev.hasTreeSearch', hasSearch);
    this.services.setTreeMessage(hasSearch ? `Поиск: ${query}` : undefined);
    this.services.refreshActionsView();
  }

  // ── Статус автономного сервера ──

  private toStatusDto(status: StandaloneServerStatus): UniversalPanelState['standaloneStatus'] {
    return {
      configured: status.configured,
      state: status.state,
      port: status.settings.httpPort,
      pid: status.pid ?? undefined,
      name: status.settings.name,
    };
  }
}
