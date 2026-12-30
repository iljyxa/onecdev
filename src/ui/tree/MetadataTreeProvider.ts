import { discoverExternalObjects, type ProjectExternalObject } from '../../infra/xml/external/externalProject';
import { externalRoots } from './nodeBuilders/externalObjects';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ConfigEntry } from '../../infra/fs/ConfigLocator';
import { isSubordinateUnitNode, type RepositoryService, type RepositoryTarget } from '../../infra/repository/RepositoryService';
import { parseConfigXml } from '../../infra/xml';
import { getObjectLocationFromXml } from '../../infra/fs/MetaPathResolver';
import type { SupportInfoService } from '../../infra/support/SupportInfoService';
import {
  buildMetadataCacheScopeKey,
  type MetadataCacheAddTarget,
  loadMetadataCache,
  type MetadataCacheNode,
  type MetadataCacheSnapshot,
  saveMetadataCacheForEntry,
  updateMetadataCacheForChangedFiles,
} from '../../infra/cache/MetadataCache';
import { buildNode } from './nodes/_base';
import { getNodeDescriptor } from './nodes/index';
import { getIconUris } from './presentation/icon';
import { prepareTreeNodes } from './prepareTreeNodes';
import { MetadataNode } from './TreeNode';
import { filterTreeBySearch, filterTreeByWorkingSet } from './TreeNodeFilters';
import type { WorkingSetIndex } from '../../infra/repository/WorkingSetIndex';
import { GitMetadataDecorationProvider } from './decorations/GitMetadataDecorationProvider';
import { SUPPORT_CHANGES_FORBIDDEN_SUFFIX, SUPPORT_SUFFIX_RE, supportModeSuffix } from '../support/supportLockReason';
import type { RepositoryLockInfo } from '../../infra/repository/RepositoryLockState';
import { fileNameKey, isPathInsideRoot, pathKey } from '../../infra/fs/PathKey';

/** Все суффиксы состояния хранилища в contextValue: снимаются перед повторной декорацией. */
const REPOSITORY_CONTEXT_SUFFIX_RE = /-repo(?:Connected|Disconnected|EditRestricted|EditAllowed|ForeignLocked|Locked|Unlocked)/g;

/** Адрес узла навигатора по каноническому XML-пути метаданных. */
export interface MetadataNodeLookup {
  readonly xmlPath: string;
  readonly nodeKind: string;
  readonly label?: string;
  /** Задан для подчинённой формы/команды: вид объекта-владельца. */
  readonly ownerNodeKind?: string;
}

export class MetadataTreeProvider implements vscode.TreeDataProvider<MetadataNode>, vscode.Disposable {
  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<MetadataNode | undefined | null>();
  readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

  private externalObjects: ProjectExternalObject[] = [];
  private externalRevision = 0;

  async reloadExternalObjects(refresh = true): Promise<void> {
    const revision = ++this.externalRevision;
    const objects = await discoverExternalObjects(this.projectRoot);
    if (revision === this.externalRevision) {
      this.externalObjects = objects;
      if (refresh) { this.refresh(); }
    }
  }

  private roots: MetadataNode[] = [];
  private parentByNode = new WeakMap<MetadataNode, MetadataNode>();
  private searchQuery = '';
  private workingSet: WorkingSetIndex | undefined;

  constructor(
    private entries: ConfigEntry[],
    private readonly extensionUri: vscode.Uri,
    private readonly projectRoot: string,
    private readonly setStatusMessage?: (message: string | undefined) => void,
    private readonly supportService?: SupportInfoService,
    private readonly repositoryService?: RepositoryService
  ) {
    this.buildRoots();
  }

  dispose(): void {
    this.onDidChangeTreeDataEmitter.dispose();
  }

  /** Перестраивает корневые узлы дерева только из JSON-кэша метаданных. */
  refresh(): void {
    this.buildRoots();
    this.onDidChangeTreeDataEmitter.fire(undefined);
  }

  /** Обновляет только JSON-кэш дерева для изменённых XML-файлов и перечитывает дерево при успехе. */
  refreshCacheForFiles(filePaths: string[]): boolean {
    let updated = false;
    let needsFullRefresh = false;
    const changedNodes: MetadataNode[] = [];
    for (const entry of this.entries) {
      const result = updateMetadataCacheForChangedFiles(this.projectRoot, entry, filePaths);
      if (!result) {
        continue;
      }

      updated = true;
      if (!result.updatedPartially) {
        needsFullRefresh = true;
        continue;
      }

      const refreshedNodes = this.refreshChangedObjectNodesFromCache(result.snapshot, filePaths);
      if (refreshedNodes.length === 0) {
        needsFullRefresh = true;
        continue;
      }

      changedNodes.push(...refreshedNodes);
    }

    if (!updated) {
      return false;
    }

    if (needsFullRefresh) {
      this.refresh();
      return true;
    }

    for (const node of new Set(changedNodes)) {
      this.onDidChangeTreeDataEmitter.fire(node);
    }

    return true;
  }

  /**
   * Подменяет ветку дерева уже обновлённым JSON-снимком, не перечитывая
   * остальные конфигурации рабочей области.
   */
  applyCacheSnapshot(snapshot: MetadataCacheSnapshot): boolean {
    if (!snapshot.root.xmlPath) {
      return false;
    }

    const node = this.buildNodeFromCache(snapshot.root);
    if (!this.replaceRootBySnapshot(snapshot, node)) {
      return false;
    }

    this.onDidChangeTreeDataEmitter.fire(undefined);
    return true;
  }

  /** Просит VS Code заново запросить элементы, не пересобирая JSON-кэш дерева. */
  refreshDecorations(): void {
    this.onDidChangeTreeDataEmitter.fire(undefined);
  }

  /** Обновляет найденные конфигурации и перестраивает дерево. */
  updateEntries(entries: ConfigEntry[]): void {
    this.entries = entries;
    this.refresh();
  }

  async updatePreparedEntries(
    entries: ConfigEntry[], snapshots: ReadonlyMap<string, MetadataCacheSnapshot>, isCurrent: () => boolean
  ): Promise<void> {
    const prepared = await prepareTreeNodes(snapshots, source => this.createNodeFromCache(source));
    if (!isCurrent()) {
      return;
    }
    this.entries = entries;
    this.buildRoots(prepared);
    this.onDidChangeTreeDataEmitter.fire(undefined);
  }

  /** Возвращает найденные корни конфигураций для команд уровня рабочей области. */
  getEntries(): ConfigEntry[] {
    return [...this.entries];
  }

  /** Возвращает полную модель дерева для автоматизаций без учёта активного поиска. */
  getAutomationRoots(): MetadataNode[] {
    return [...this.roots];
  }

  /** Обновляет фильтр дерева. Строки короче трёх символов сбрасывают фильтрацию. */
  setSearchQuery(query: string): void {
    const nextQuery = query.trim();
    this.searchQuery = nextQuery.length > 2 ? nextQuery : '';
    this.onDidChangeTreeDataEmitter.fire(undefined);
  }

  /** Включает фильтр «изменённые и захваченные» по готовому индексу; `undefined` — выключает. */
  setWorkingSetFilter(index: WorkingSetIndex | undefined): void {
    this.workingSet = index;
    this.onDidChangeTreeDataEmitter.fire(undefined);
  }

  /** Возвращает текущий фильтр дерева для повторного открытия строки поиска. */
  getSearchQuery(): string {
    return this.searchQuery;
  }

  /** Сбрасывает активный фильтр дерева. */
  clearSearchQuery(): void {
    if (!this.searchQuery) {
      return;
    }

    this.searchQuery = '';
    this.onDidChangeTreeDataEmitter.fire(undefined);
  }

  /**
   * Обновляет только выбранный узел дерева из уже изменённого JSON-снимка.
   * Используется после добавления метаданных, чтобы не пересоздавать всё дерево.
   */
  refreshNodeFromCache(targetNode: MetadataNode, snapshot: MetadataCacheSnapshot): boolean {
    const target = targetNode.addMetadataTarget;
    if (!target) {
      return false;
    }

    const cachedNode = this.findCacheNodeByAddTarget(snapshot.root, target);
    if (!cachedNode) {
      return false;
    }

    const children = cachedNode.children.map((child) => this.buildNodeFromCache(child, targetNode));
    targetNode.replaceChildren(
      children,
      children.length > 0 ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None
    );
    for (const child of children) {
      this.parentByNode.set(child, targetNode);
    }
    this.onDidChangeTreeDataEmitter.fire(targetNode);
    return true;
  }

  getTreeItem(element: MetadataNode): vscode.TreeItem {
    element.iconPath = getIconUris(element.nodeKind, element.ownershipTag, this.extensionUri);
    this.applyFileResourceDecoration(element);
    this.applySupportDecoration(element);
    this.applyRepositoryDecoration(element);
    return element;
  }

  getParent(element: MetadataNode): MetadataNode | undefined {
    return this.parentByNode.get(element);
  }

  getChildren(element?: MetadataNode): MetadataNode[] {
    if (!element) {
      if (this.roots.length === 0) {
        return [
          new MetadataNode({
            label: 'Загрузка...',
            nodeKind: 'group-type',
            hidePropertiesCommand: true,
          }, vscode.TreeItemCollapsibleState.None),
        ];
      }
      return this.getVisibleRoots();
    }

    return element.childrenLoader ? element.childrenLoader() : [];
  }

  /** Ищет узел в текущей модели дерева без пересборки кэша. */
  findNode(predicate: (node: MetadataNode) => boolean, rootPath?: string): MetadataNode | undefined {
    const roots = this.resolveRootsForSearch(rootPath);
    return roots ? this.findNodeIn(roots, predicate) : undefined;
  }

  /**
   * Ищет объект метаданных (или его форму/команду) по каноническому XML-пути.
   * Не разворачивает дочерние коллекции посторонних объектов: показ активного
   * модуля адресует только объект, поэтому обход ограничен уровнями групп и
   * объектов, а не всем содержимым конфигурации.
   */
  findNodeByXmlPath(lookup: MetadataNodeLookup, rootPath?: string): MetadataNode | undefined {
    const roots = this.resolveRootsForSearch(rootPath);
    if (!roots) {
      return undefined;
    }
    const xmlKey = pathKey(lookup.xmlPath);
    if (lookup.nodeKind === 'configuration' || lookup.nodeKind === 'extension') {
      const root = roots.find((node) => this.matchesLookupNode(node, lookup, xmlKey));
      if (root) {
        return root;
      }
    } else {
      const owner = this.findCanonicalObject(
        roots,
        lookup.ownerNodeKind ?? lookup.nodeKind,
        path.basename(lookup.xmlPath, '.xml'),
        xmlKey,
      );
      if (owner) {
        if (lookup.ownerNodeKind === undefined) {
          if (this.matchesLookupNode(owner, lookup, xmlKey)) {
            return owner;
          }
        } else {
          const child = this.findLookupChildNode(owner, lookup, xmlKey);
          if (child) {
            return child;
          }
        }
      }
    }
    return this.findNodeByXmlPathIn(roots, lookup, xmlKey);
  }

  private findCanonicalObject(
    roots: MetadataNode[],
    nodeKind: string,
    objectName: string,
    xmlKey: string,
  ): MetadataNode | undefined {
    const visitContainers = (nodes: MetadataNode[]): MetadataNode | undefined => {
      for (const node of nodes) {
        if (node.xmlPath !== undefined || !node.childrenLoader) {
          continue;
        }
        const children = node.childrenLoader();
        for (const child of children) {
          if (child.xmlPath === undefined || child.nodeKind !== nodeKind || child.textLabel !== objectName) {
            continue;
          }
          if (pathKey(child.xmlPath) === xmlKey) {
            return child;
          }
        }
        const nested = visitContainers(children);
        if (nested) {
          return nested;
        }
      }
      return undefined;
    };

    for (const root of roots) {
      const found = visitContainers(root.childrenLoader?.() ?? []);
      if (found) {
        return found;
      }
    }
    return undefined;
  }

  private resolveRootsForSearch(rootPath?: string): MetadataNode[] | undefined {
    if (!rootPath) {
      return this.roots;
    }
    const normalizedRootPath = this.normalizePath(rootPath);
    for (const root of this.roots) {
      if (this.isConfigRootNode(root, normalizedRootPath)) {
        return [root];
      }

      const children = root.childrenLoader?.();
      const targetRoot = children?.find((child) => this.isConfigRootNode(child, normalizedRootPath));
      if (targetRoot) {
        return [targetRoot];
      }
    }
    return undefined;
  }

  /**
   * Добавляет к `contextValue` суффикс режима поддержки для inline-индикаторов.
   */
  private applySupportDecoration(element: MetadataNode): void {
    if (!element.xmlPath || !this.supportService) {
      return;
    }
    if (!this.supportService.hasConfigData(element.xmlPath)) {
      return;
    }

    const mode = this.supportService.getSupportMode(element.xmlPath);
    // `?? ''` — только ради типа `string | undefined` у `vscode.TreeItem.contextValue`:
    // `MetadataNode` проставляет contextValue строкой ещё в конструкторе.
    /* c8 ignore next */
    const baseContextValue = (element.contextValue ?? '').replace(SUPPORT_SUFFIX_RE, '');
    const reasonSuffix = this.supportService.hasChangesForbidden(element.xmlPath)
      ? SUPPORT_CHANGES_FORBIDDEN_SUFFIX
      : '';
    element.contextValue = `${baseContextValue}${supportModeSuffix(mode)}${reasonSuffix}`;
  }

  /** Привязывает узел к реальному файлу или каталогу, чтобы работали штатные git-декорации VS Code. */
  private applyFileResourceDecoration(element: MetadataNode): void {
    if (element.model.gitDecorationTarget) {
      element.resourceUri = GitMetadataDecorationProvider.makeUri(element.model.gitDecorationTarget);
      return;
    }

    const resourcePath = element.model.decorationPath ?? element.xmlPath;
    if (!resourcePath) {
      return;
    }

    element.resourceUri = vscode.Uri.file(resourcePath);
  }

  /**
   * Добавляет к `contextValue` признаки подключения к хранилищу и локального состояния захвата.
   */
  private applyRepositoryDecoration(element: MetadataNode): void {
    if (!this.repositoryService) {
      return;
    }

    const state = this.resolveRepositoryState(element);
    if (!state) {
      return;
    }

    // contextValue узла задаётся в конструкторе MetadataNode всегда; `?? ''` — страховка типа TreeItem.
    /* c8 ignore next */
    const baseContextValue = (element.contextValue ?? '').replace(REPOSITORY_CONTEXT_SUFFIX_RE, '');
    element.contextValue = `${baseContextValue}-${state.connected ? 'repoConnected' : 'repoDisconnected'}`;
    element.repositoryLock = state.ownUnit ? state.lock : undefined;
    element.repositoryRemovalRestricted = Boolean(element.canRemoveMetadata && !element.metaContext
      && (state.editRestricted === true || state.rootEditRestricted === true));

    if (!state.connected) {
      return;
    }

    if (state.editRestricted !== undefined) {
      element.contextValue = `${element.contextValue}-${state.editRestricted ? 'repoEditRestricted' : 'repoEditAllowed'}`;
    }

    if (state.lock !== undefined) {
      // Чужой захват — отдельный суффикс: `-repoLockedByOther` ловился бы проверками includes('-repoLocked').
      element.contextValue = `${element.contextValue}-${state.lock.state === 'own' ? 'repoLocked' : 'repoUnlocked'}`
        + (state.lock.state === 'foreign' ? '-repoForeignLocked' : '');
    }
  }

  private resolveRepositoryState(element: MetadataNode): {
    connected: boolean;
    editRestricted?: boolean;
    rootEditRestricted?: boolean;
    lock?: RepositoryLockInfo;
    /** Узел — самостоятельная единица хранилища, и `lock` — её собственный захват. */
    ownUnit?: boolean;
  } | null {
    if (!this.repositoryService) {
      return null;
    }

    if (element.addMetadataTarget?.kind === 'child') {
      const ownerObjectXmlPath = element.addMetadataTarget.ownerObjectXmlPath;
      const target = this.repositoryService.resolveTargetByXmlPath(ownerObjectXmlPath);
      if (!target) {
        return null;
      }

      const connected = this.repositoryService.hasBinding(target) && this.repositoryService.isConnected(target);
      return {
        connected,
        ...(connected ? this.repositoryService.getMetadataEditRestrictions(target, ownerObjectXmlPath) : {}),
      };
    }

    if (element.addMetadataTarget?.kind === 'root') {
      const target = this.repositoryService.resolveTargetByConfigRoot(element.addMetadataTarget.configRoot);
      if (!target) {
        return null;
      }

      const connected = this.repositoryService.hasBinding(target) && this.repositoryService.isConnected(target);
      return {
        connected,
        editRestricted: connected ? this.repositoryService.isMetadataEditRestricted(target) : undefined,
        lock: connected ? this.repositoryService.getRootLockInfo(target) : undefined,
      };
    }

    const anchorXmlPath = element.metaContext?.ownerObjectXmlPath ?? element.xmlPath;
    if (!anchorXmlPath) {
      return null;
    }

    const target = this.repositoryService.resolveTargetByXmlPath(anchorXmlPath);
    if (!target) {
      return null;
    }

    const connected = this.repositoryService.hasBinding(target) && this.repositoryService.isConnected(target);
    if (!connected) {
      return { connected: false };
    }

    const lock = this.resolveRepositoryLockState(this.repositoryService, element, target);
    // Форма/макет объекта — отдельная единица хранилища: нерекурсивный захват владельца
    // её не захватывает, а захват самой единицы разрешает правку без захвата владельца.
    if (isSubordinateUnitNode(element)) {
      return { connected: true, editRestricted: lock?.state !== 'own', lock, ownUnit: true };
    }

    const isRoot = this.isRootRepositoryNode(element);
    const ownerObjectXmlPath = isRoot
      ? undefined
      : (element.metaContext?.ownerObjectXmlPath ?? element.xmlPath);
    return {
      connected: true,
      ...this.repositoryService.getMetadataEditRestrictions(target, ownerObjectXmlPath),
      lock,
      // Части владельца (metaContext с владельцем) получают захват владельца — он не их собственный.
      ownUnit: isRoot || !element.metaContext?.ownerObjectXmlPath,
    };
  }

  /** Цель уже разрешена вызывающим по тому же якорю узла — повторно её не ищем. */
  private resolveRepositoryLockState(
    repositoryService: RepositoryService,
    element: MetadataNode,
    target: RepositoryTarget
  ): RepositoryLockInfo | undefined {
    if (this.isRootRepositoryNode(element)) {
      return repositoryService.getRootLockInfo(target);
    }

    const fullName = repositoryService.resolveFullName({
      nodeKind: element.nodeKind,
      label: typeof element.label === 'string' ? element.label : element.label?.label,
      xmlPath: element.xmlPath,
      metaContext: element.metaContext,
    });
    return fullName ? repositoryService.getLockInfo(target, fullName) : undefined;
  }

  private isRootRepositoryNode(element: MetadataNode): boolean {
    return element.nodeKind === 'configuration' || element.nodeKind === 'extension';
  }

  private buildRoots(prepared?: Awaited<ReturnType<typeof prepareTreeNodes>>): void {
    this.parentByNode = prepared?.parents ?? new WeakMap<MetadataNode, MetadataNode>();
    if (this.supportService) {
      // У расширения (CFE) режима поддержки нет, ParentConfigurations.bin не бывает: загрузка
      // писала бы в лог ложное «поддержка отсутствует» (#60).
      for (const entry of this.entries.filter((item) => item.kind === 'cf')) {
        this.supportService.loadConfig(entry.rootPath);
      }
    }

    const configRoots: MetadataNode[] = [];
    const extensionRoots: MetadataNode[] = [];

    for (const entry of this.entries) {
      const node = prepared?.roots.get(entry.rootPath) ?? this.buildConfigNode(entry).node;
      if (entry.kind === 'cfe') {
        extensionRoots.push(node);
      } else {
        configRoots.push(node);
      }
    }

    this.roots = [
      ...configRoots,
      this.buildExtensionsRoot(extensionRoots),
      ...externalRoots(this.externalObjects, this.parentByNode),
    ];

    this.setStatusMessage?.(undefined);
  }

  private buildExtensionsRoot(children: MetadataNode[]): MetadataNode {
    const root = new MetadataNode({
      label: 'Расширения',
      nodeKind: 'extensions-root',
      hidePropertiesCommand: true,
      childrenLoader: () => children,
    }, children.length > 0
      ? vscode.TreeItemCollapsibleState.Collapsed
      : vscode.TreeItemCollapsibleState.None);
    for (const child of children) {
      this.parentByNode.set(child, root);
    }
    return root;
  }

  private getVisibleRoots(): MetadataNode[] {
    // Оба фильтра активны — пересечение: текстовый поиск идёт по уже отобранному рабочему набору.
    const roots = this.workingSet ? filterTreeByWorkingSet(this.roots, this.workingSet) : this.roots;
    return this.searchQuery ? filterTreeBySearch(roots, this.searchQuery) : roots;
  }

  private buildConfigNode(entry: ConfigEntry): { node: MetadataNode; rebuiltCache: boolean } {
    const configXmlPath = path.join(entry.rootPath, 'Configuration.xml');
    const info = parseConfigXml(configXmlPath);
    this.setStatusMessage?.(`Инициализация дерева метаданных: ${info.name}`);
    const scopeKey = buildMetadataCacheScopeKey(entry, info);
    let cached = loadMetadataCache(this.projectRoot, scopeKey);
    let rebuiltCache = false;

    if (!cached) {
      this.setStatusMessage?.(`Обновление кэша метаданных: ${info.name}`);
      saveMetadataCacheForEntry(this.projectRoot, scopeKey, entry);
      cached = loadMetadataCache(this.projectRoot, scopeKey);
      rebuiltCache = true;
    }

    if (!cached) {
      return {
        node: new MetadataNode({
          label: `Не удалось создать кэш метаданных: ${info.name}`,
          nodeKind: 'group-type',
          hidePropertiesCommand: true,
        }, vscode.TreeItemCollapsibleState.None),
        rebuiltCache,
      };
    }

    return { node: this.buildNodeFromCache(cached.root), rebuiltCache };
  }

  private createNodeFromCache(cached: MetadataCacheNode): MetadataNode {
    const descriptor = getNodeDescriptor(cached.type);
    const node = buildNode(descriptor, {
      label: cached.label,
      kind: cached.type,
      collapsibleState: cached.children.length > 0
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None,
      xmlPath: cached.xmlPath,
      decorationPath: cached.decorationPath,
      gitDecorationTarget: cached.gitDecorationTarget,
      ownershipTag: cached.ownershipTag,
      hidePropertiesCommand: cached.hidePropertiesCommand &&
        cached.type !== 'configuration' &&
        cached.type !== 'extension',
      metaContext: cached.metaContext,
      addMetadataTarget: cached.addMetadataTarget,
      canRemoveMetadata: cached.canRemoveMetadata,
      singleClickCommand: cached.singleClickAction,
    });

    if (cached.tooltip) {
      node.tooltip = cached.tooltip;
    }

    return node;
  }

  private buildNodeFromCache(cached: MetadataCacheNode, parent?: MetadataNode): MetadataNode {
    const node = this.createNodeFromCache(cached);
    if (parent) {
      this.parentByNode.set(node, parent);
    }

    if (cached.children.length > 0) {
      const children = cached.children.map((child) => this.buildNodeFromCache(child, node));
      node.replaceChildren(children, vscode.TreeItemCollapsibleState.Collapsed);
    }

    return node;
  }

  private replaceRootBySnapshot(snapshot: MetadataCacheSnapshot, nextNode: MetadataNode): boolean {
    const normalizedRootPath = this.normalizePath(snapshot.rootPath);

    for (let index = 0; index < this.roots.length; index += 1) {
      const root = this.roots[index];
      if (this.isConfigRootNode(root, normalizedRootPath)) {
        this.roots[index] = nextNode;
        return true;
      }

      if (root.nodeKind !== 'extensions-root') {
        continue;
      }

      const children = root.childrenLoader?.();
      const childIndex = children?.findIndex((child) => this.isConfigRootNode(child, normalizedRootPath)) ?? -1;
      if (children && childIndex >= 0) {
        children[childIndex] = nextNode;
        this.parentByNode.set(nextNode, root);
        return true;
      }
    }

    return false;
  }

  private findNodeIn(
    nodes: MetadataNode[],
    predicate: (node: MetadataNode) => boolean
  ): MetadataNode | undefined {
    for (const node of nodes) {
      if (predicate(node)) {
        return node;
      }

      const children = node.childrenLoader?.();
      const found = children ? this.findNodeIn(children, predicate) : undefined;
      if (found) {
        return found;
      }
    }

    return undefined;
  }

  private findNodeByXmlPathIn(
    nodes: MetadataNode[],
    lookup: MetadataNodeLookup,
    xmlKey: string,
  ): MetadataNode | undefined {
    for (const node of nodes) {
      if (lookup.ownerNodeKind === undefined && this.matchesLookupNode(node, lookup, xmlKey)) {
        return node;
      }

      if (!node.childrenLoader) {
        continue;
      }

      if (node.xmlPath !== undefined) {
        if (lookup.ownerNodeKind !== undefined
          && node.nodeKind === lookup.ownerNodeKind
          && pathKey(node.xmlPath) === xmlKey) {
          const child = this.findLookupChildNode(node, lookup, xmlKey);
          if (child) {
            return child;
          }
        }
        if (!this.isSearchableContainer(node, lookup)) {
          continue;
        }
      }

      const found = this.findNodeByXmlPathIn(node.childrenLoader(), lookup, xmlKey);
      if (found) {
        return found;
      }
    }

    return undefined;
  }

  private matchesLookupNode(node: MetadataNode, lookup: MetadataNodeLookup, xmlKey: string): boolean {
    if (node.nodeKind !== lookup.nodeKind || node.xmlPath === undefined) {
      return false;
    }
    if (lookup.label !== undefined && fileNameKey(node.textLabel) !== fileNameKey(lookup.label)) {
      return false;
    }
    return pathKey(node.xmlPath) === xmlKey;
  }

  private isSearchableContainer(node: MetadataNode, lookup: MetadataNodeLookup): boolean {
    if (node.xmlPath === undefined) {
      return true;
    }
    if (node.nodeKind === 'configuration' || node.nodeKind === 'extension') {
      return true;
    }
    return node.nodeKind === 'Subsystem'
      && (lookup.nodeKind === 'Subsystem' || lookup.ownerNodeKind === 'Subsystem');
  }

  private findLookupChildNode(
    owner: MetadataNode,
    lookup: MetadataNodeLookup,
    xmlKey: string,
  ): MetadataNode | undefined {
    for (const child of owner.childrenLoader?.() ?? []) {
      if (this.matchesLookupNode(child, lookup, xmlKey)) {
        return child;
      }
      for (const nested of child.childrenLoader?.() ?? []) {
        if (this.matchesLookupNode(nested, lookup, xmlKey)) {
          return nested;
        }
      }
    }
    return undefined;
  }

  private isConfigRootNode(node: MetadataNode, normalizedRootPath: string): boolean {
    if (node.model.decorationPath && this.normalizePath(node.model.decorationPath) === normalizedRootPath) {
      return true;
    }

    return Boolean(
      node.xmlPath &&
      path.basename(node.xmlPath).toLowerCase() === 'configuration.xml' &&
      this.normalizePath(path.dirname(node.xmlPath)) === normalizedRootPath
    );
  }

  private findCacheNodeByAddTarget(node: MetadataCacheNode, target: MetadataCacheAddTarget): MetadataCacheNode | undefined {
    if (node.addMetadataTarget && this.sameAddTarget(node.addMetadataTarget, target)) {
      return node;
    }

    for (const child of node.children) {
      const found = this.findCacheNodeByAddTarget(child, target);
      if (found) {
        return found;
      }
    }

    return undefined;
  }

  private sameAddTarget(left: MetadataCacheAddTarget, right: MetadataCacheAddTarget): boolean {
    if (left.kind !== right.kind) {
      return false;
    }

    if (left.kind === 'root' && right.kind === 'root') {
      return (
        this.samePath(left.configRoot, right.configRoot) &&
        left.configKind === right.configKind &&
        left.targetKind === right.targetKind
      );
    }

    if (left.kind === 'child' && right.kind === 'child') {
      return (
        this.samePath(left.ownerObjectXmlPath, right.ownerObjectXmlPath) &&
        left.childTag === right.childTag &&
        left.tabularSectionName === right.tabularSectionName
      );
    }

    return false;
  }

  private samePath(left: string, right: string): boolean {
    return this.normalizePath(left) === this.normalizePath(right);
  }

  private normalizePath(filePath: string): string {
    return pathKey(filePath);
  }

  private refreshChangedObjectNodesFromCache(
    snapshot: MetadataCacheSnapshot,
    filePaths: string[]
  ): MetadataNode[] {
    const result: MetadataNode[] = [];
    const seenXmlPaths = new Set<string>();

    for (const filePath of filePaths) {
      if (!this.isPathInside(filePath, snapshot.rootPath) || path.extname(filePath).toLowerCase() !== '.xml') {
        continue;
      }

      const cachedNode = this.findCacheObjectNodeByChangedPath(snapshot.root, filePath);
      if (!cachedNode?.xmlPath) {
        return [];
      }

      if (seenXmlPaths.has(this.normalizePath(cachedNode.xmlPath))) {
        continue;
      }

      const currentNode = this.findNode((node) => {
        if (node.metaContext || node.nodeKind !== cachedNode.type || !node.xmlPath || !cachedNode.xmlPath) {
          return false;
        }

        return this.samePath(node.xmlPath, cachedNode.xmlPath);
      }, snapshot.rootPath);
      if (!currentNode) {
        return [];
      }

      this.refreshNodeDataFromCache(currentNode, cachedNode);
      result.push(currentNode);
      seenXmlPaths.add(this.normalizePath(cachedNode.xmlPath));
    }

    return result;
  }

  private refreshNodeDataFromCache(targetNode: MetadataNode, cached: MetadataCacheNode): void {
    targetNode.model.label = cached.label;
    targetNode.model.xmlPath = cached.xmlPath;
    targetNode.model.decorationPath = cached.decorationPath;
    targetNode.model.gitDecorationTarget = cached.gitDecorationTarget;
    targetNode.model.ownershipTag = cached.ownershipTag;
    targetNode.model.hidePropertiesCommand = cached.hidePropertiesCommand &&
      cached.type !== 'configuration' &&
      cached.type !== 'extension';
    targetNode.model.metaContext = cached.metaContext;
    targetNode.model.addMetadataTarget = cached.addMetadataTarget;
    targetNode.model.canRemoveMetadata = cached.canRemoveMetadata;
    targetNode.tooltip = cached.tooltip;

    const children = cached.children.map((child) => this.buildNodeFromCache(child, targetNode));
    targetNode.replaceChildren(
      children,
      children.length > 0 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None
    );
    targetNode.refreshFromModel(targetNode.collapsibleState);
  }

  private findCacheObjectNodeByChangedPath(
    node: MetadataCacheNode,
    changedPath: string
  ): MetadataCacheNode | undefined {
    const normalizedChangedPath = this.normalizePath(changedPath);
    return this.findCacheObjectNodeByChangedPathInner(node, normalizedChangedPath);
  }

  private findCacheObjectNodeByChangedPathInner(
    node: MetadataCacheNode,
    normalizedChangedPath: string
  ): MetadataCacheNode | undefined {
    for (const child of node.children) {
      if (this.isRootObjectCacheNode(child) && child.xmlPath && this.isPathOwnedByObject(normalizedChangedPath, child.xmlPath)) {
        return child;
      }

      const found = this.findCacheObjectNodeByChangedPathInner(child, normalizedChangedPath);
      if (found) {
        return found;
      }
    }

    return undefined;
  }

  private isRootObjectCacheNode(node: MetadataCacheNode): boolean {
    return Boolean(node.xmlPath && node.canRemoveMetadata && !node.metaContext);
  }

  private isPathOwnedByObject(normalizedChangedPath: string, objectXmlPath: string): boolean {
    const normalizedXmlPath = this.normalizePath(objectXmlPath);
    if (normalizedChangedPath === normalizedXmlPath) {
      return true;
    }

    const loc = getObjectLocationFromXml(objectXmlPath);
    const normalizedObjectDir = this.normalizePath(loc.objectDir);
    return isPathInsideRoot(normalizedObjectDir, normalizedChangedPath);
  }

  private isPathInside(filePath: string, rootPath: string): boolean {
    return isPathInsideRoot(rootPath, filePath);
  }
}
