<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watchEffect, onMounted, onUnmounted } from 'vue';
import { MessageBus } from '@ui-shared/api/messageBus';
import type { HostToUiMessage } from '@ui-shared/protocol/hostMessages';
import type { TreeNodeDto, TreeNodeActionDto } from '@ui-shared/types/tree';
import type { UniversalPanelState, UniversalProjectDto, ToolbarMenus, WorkingSetFilterStatusDto } from './main';
import type { UiToHostMessage } from '@ui-shared/protocol/uiMessages';
import UniversalTree from '@ui-shared/components/tree/UniversalTree.vue';
import UniversalSearchBox from './UniversalSearchBox.vue';
import UniversalProcessingOverlay from './UniversalProcessingOverlay.vue';
import AppContextMenu, { type ContextMenuItem } from '@ui-shared/components/AppContextMenu.vue';

type IdMap = Readonly<Record<string, true>>;

const props = defineProps<{
  initialState: UniversalPanelState | null;
  messageBus: MessageBus;
}>();

const initialized = ref(props.initialState?.initialized ?? false);
const processing = ref(props.initialState?.processing ?? false);
const processingTitle = ref(props.initialState?.processingTitle ?? '');
const processingMessage = ref(props.initialState?.processingMessage ?? '');
const searchQuery = ref(props.initialState?.searchQuery ?? '');
const workingSetFilter = ref<WorkingSetFilterStatusDto>(
  props.initialState?.workingSetFilter ?? { active: false, pending: false },
);
const openNodeIds = ref<IdMap>(toIdMap(props.initialState?.openNodeIds));
const loadingNodeIds = ref<IdMap>(Object.freeze({}));
const rootNodes = ref<TreeNodeDto[]>([...(props.initialState?.rootNodes ?? [])]);
const toolbarMenus = ref<ToolbarMenus>(props.initialState?.toolbarMenus ?? { update: [], run: [], more: [] });
const configurationBusy = ref(props.initialState?.configurationBusy ?? false);
const toolbarMenu = ref<{ kind: keyof ToolbarMenus; x: number; y: number; trigger: HTMLElement } | null>(null);
let toolbarRequestSerial = 0;
let pendingToolbarMenu: { requestId: string; menu: NonNullable<typeof toolbarMenu.value> } | undefined;
const toolbarItems = computed(() => toolbarMenu.value ? toolbarMenus.value[toolbarMenu.value.kind] : []);
const activeProjectId = ref<string>(props.initialState?.projectId ?? '');
const projects = ref<readonly UniversalProjectDto[]>([...(props.initialState?.projects ?? [])]);
const treeGeneration = ref<number>(props.initialState?.treeGeneration ?? 0);

function post(message: UiToHostMessage): void {
  props.messageBus.send({
    ...message,
    projectId: activeProjectId.value,
    treeGeneration: treeGeneration.value,
  } as UiToHostMessage);
}

function onSelectProject(event: Event): void {
  const projectId = (event.target as HTMLSelectElement).value;
  if (!projectId || projectId === activeProjectId.value) {
    return;
  }
  post({ type: 'command', command: 'selectProject', payload: { projectId } });
}

const panelContent = ref<HTMLElement | null>(null);
const selectedNodeId = ref<string | null>(props.initialState?.selectedNodeId ?? null);

/** Плоский индекс по id — обновляется watchEffect-ом при изменении rootNodes. shallowRef — Map не нужно делать реактивной. */
const nodeIndex = shallowRef<Map<string, TreeNodeDto>>(new Map());
watchEffect(() => {
  const index = new Map<string, TreeNodeDto>();
  buildNodeIndex(rootNodes.value, index);
  nodeIndex.value = index;
});

const STANDALONE_POLL_INTERVAL_MS = 1_000;
const STANDALONE_POLL_DURATION_MS = 8_000;
let standalonePollTimer: ReturnType<typeof setInterval> | undefined;
let standalonePollStopAt = 0;

const contextMenu = ref<{
  visible: boolean;
  x: number;
  y: number;
  actions: readonly TreeNodeActionDto[];
  inlineSubmenuOnOverflow: boolean;
}>({
  visible: false,
  x: 0,
  y: 0,
  actions: [],
  inlineSubmenuOnOverflow: false,
});

function onToggle(nodeId: string, open: boolean): void {
  if (open) {
    if (!openNodeIds.value[nodeId]) {
      openNodeIds.value = { ...openNodeIds.value, [nodeId]: true };
    }
    const node = findNodeById(nodeId);
    if (node && !node.loaded && !loadingNodeIds.value[nodeId]) {
      loadingNodeIds.value = { ...loadingNodeIds.value, [nodeId]: true };
      post({
        type: 'request',
        requestId: `load_${nodeId}`,
        name: 'loadChildren',
        payload: { nodeId },
      });
    }
  } else if (openNodeIds.value[nodeId]) {
    const { [nodeId]: _removed, ...rest } = openNodeIds.value;
    openNodeIds.value = rest;
  }
  post({
    type: 'command',
    command: 'toggleNode',
    payload: { nodeId, open },
  });
}

function onSelect(nodeId: string | null): void {
  selectedNodeId.value = nodeId;
  if (nodeId) {
    post({
      type: 'command',
      command: 'selectNode',
      payload: { nodeId },
    });
  }
}

function onNodeAction(nodeId: string, actionId: string): void {
  post({
    type: 'command',
    command: 'executeNodeAction',
    payload: { nodeId, actionId },
  });
}

function onNodeDefault(nodeId: string): void {
  selectedNodeId.value = nodeId;
  post({
    type: 'command',
    command: 'nodeDefault',
    payload: { nodeId },
  });
}

function sendCommand(command: string): void {
  post({ type: 'command', command });
  if (command.startsWith('onecdev.standalone.')) {
    startStandalonePollBurst();
  }
}

function openToolbarMenu(kind: keyof ToolbarMenus, event: MouseEvent): void {
  const trigger = event.currentTarget as HTMLElement;
  const rect = trigger.getBoundingClientRect();
  closeContextMenu();
  const requestId = `toolbarMenus_${++toolbarRequestSerial}`;
  pendingToolbarMenu = { requestId, menu: { kind, x: rect.left, y: rect.bottom, trigger } };
  post({ type: 'request', requestId, name: 'refreshToolbarMenus' });
}

function closeToolbarMenu(): void {
  const trigger = toolbarMenu.value?.trigger;
  toolbarMenu.value = null;
  pendingToolbarMenu = undefined;
  void nextTick(() => {
    if (document.activeElement === document.body) trigger?.focus({ preventScroll: true });
  });
}

function selectToolbarAction(item: ContextMenuItem): void {
  closeToolbarMenu();
  sendCommand(item.id);
}

function requestStandaloneStatus(): void {
  post({
    type: 'request',
    requestId: 'standaloneStatus',
    name: 'refreshStandaloneStatus',
  });
}

/** После команды управления автономным сервером кратко поллим статус — пока хост не эмитит push. */
function startStandalonePollBurst(): void {
  standalonePollStopAt = Date.now() + STANDALONE_POLL_DURATION_MS;
  requestStandaloneStatus();
  if (standalonePollTimer) {
    return;
  }
  standalonePollTimer = setInterval(() => {
    if (Date.now() >= standalonePollStopAt) {
      stopStandalonePollBurst();
      return;
    }
    requestStandaloneStatus();
  }, STANDALONE_POLL_INTERVAL_MS);
}

function stopStandalonePollBurst(): void {
  if (standalonePollTimer) {
    clearInterval(standalonePollTimer);
    standalonePollTimer = undefined;
  }
}

function onSearch(query: string): void {
  searchQuery.value = query;
  post({
    type: 'request',
    requestId: 'search',
    name: 'search',
    payload: { query },
  });
}

function onToggleWorkingSetFilter(): void {
  post({
    type: 'request',
    requestId: 'toggleWorkingSetFilter',
    name: 'toggleWorkingSetFilter',
  });
}

function onClearSearch(): void {
  searchQuery.value = '';
  onSearch('');
}

function onContextMenu(nodeId: string, event: MouseEvent): void {
  const node = findNodeById(nodeId);
  if (!node?.actions?.length) return;
  selectedNodeId.value = nodeId;
  contextMenu.value = {
    visible: true,
    x: event.clientX,
    y: event.clientY,
    actions: node.actions,
    inlineSubmenuOnOverflow: node.kind !== 'configuration' && node.kind !== 'extension'
      && node.actions.some((item) => item.id === 'submenu:check'),
  };
}

function onContextMenuAction(action: ContextMenuItem): void {
  contextMenu.value.visible = false;
  const nodeId = selectedNodeId.value;
  if (nodeId) {
    onNodeAction(nodeId, action.id);
  }
}

function closeContextMenu(): void {
  contextMenu.value.visible = false;
}

function findNodeById(id: string): TreeNodeDto | undefined {
  return nodeIndex.value.get(id);
}

function buildNodeIndex(nodes: readonly TreeNodeDto[], target: Map<string, TreeNodeDto>): void {
  for (const node of nodes) {
    target.set(node.id, node);
    if (node.children?.length) {
      buildNodeIndex(node.children, target);
    }
  }
}

function toIdMap(ids: readonly string[] | undefined): IdMap {
  if (!ids?.length) return Object.freeze({});
  const map: Record<string, true> = {};
  for (const id of ids) {
    map[id] = true;
  }
  return Object.freeze(map);
}

function handleHostMessage(msg: HostToUiMessage): void {
  if (msg.type === 'reply' && pendingToolbarMenu?.requestId === msg.requestId) {
    const pending = pendingToolbarMenu;
    pendingToolbarMenu = undefined;
    const state = msg.payload as Partial<UniversalPanelState>;
    if (state.projectId === activeProjectId.value && state.toolbarMenus && document.activeElement === pending.menu.trigger) {
      toolbarMenus.value = state.toolbarMenus;
      configurationBusy.value = state.configurationBusy ?? false;
      toolbarMenu.value = pending.menu;
    }
    return;
  }
  if (msg.type === 'state' || msg.type === 'init') {
    const state = msg.state as Partial<UniversalPanelState>;
    if (state.initialized !== undefined) initialized.value = state.initialized;
    if (state.processing !== undefined) processing.value = state.processing;
    if (state.processingTitle !== undefined) processingTitle.value = state.processingTitle;
    if (state.processingMessage !== undefined) processingMessage.value = state.processingMessage;
    if (state.searchQuery !== undefined) searchQuery.value = state.searchQuery;
    if (state.workingSetFilter !== undefined) workingSetFilter.value = state.workingSetFilter;
    if (state.openNodeIds) openNodeIds.value = toIdMap(state.openNodeIds);
    if (state.selectedNodeId !== undefined) selectedNodeId.value = state.selectedNodeId;
    if (typeof state.treeGeneration === 'number') {
      if (state.treeGeneration !== treeGeneration.value) {
        treeGeneration.value = state.treeGeneration;
        closeContextMenu();
      }
    }
    if (state.rootNodes) {
      rootNodes.value = state.rootNodes as TreeNodeDto[];
      // Полный снимок отменяет загрузки и открытые меню из прежнего состояния дерева.
      loadingNodeIds.value = Object.freeze({});
      closeContextMenu();
    }
    if (state.revealNodeId) {
      const nodeId = state.revealNodeId;
      closeContextMenu();
      void nextTick(() => {
        if (selectedNodeId.value === nodeId) {
          panelContent.value?.querySelector(`[data-node-id="${CSS.escape(nodeId)}"]`)
            ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
      });
    }
    if (state.toolbarMenus) toolbarMenus.value = state.toolbarMenus;
    if (state.configurationBusy !== undefined) {
      if (configurationBusy.value !== state.configurationBusy && toolbarMenu.value) closeToolbarMenu();
      configurationBusy.value = state.configurationBusy;
    }
    if (state.projectId && state.projectId !== activeProjectId.value) {
      toolbarMenu.value = null;
      pendingToolbarMenu = undefined;
      activeProjectId.value = state.projectId;
    }
    if (state.projects) projects.value = state.projects as readonly UniversalProjectDto[];
    return;
  }

  if (msg.type === 'childrenLoaded') {
    if (typeof msg.treeGeneration === 'number' && msg.treeGeneration !== treeGeneration.value) {
      return;
    }
    const updated = replaceNodeChildren(
      rootNodes.value,
      msg.nodeId,
      msg.children as TreeNodeDto[],
      msg.append === true,
      msg.done !== false,
    );
    if (updated) {
      rootNodes.value = updated;
    }
    if (msg.done !== false && loadingNodeIds.value[msg.nodeId]) {
      const { [msg.nodeId]: _removed, ...rest } = loadingNodeIds.value;
      loadingNodeIds.value = rest;
    }
    return;
  }


}

/** Заменяет children у узла по id, возвращает новый массив узлов (иммутабельно) */
function replaceNodeChildren(
  nodes: readonly TreeNodeDto[],
  targetId: string,
  children: TreeNodeDto[],
  append: boolean,
  done: boolean,
): TreeNodeDto[] | null {
  for (let i = 0; i < nodes.length; i += 1) {
    if (nodes[i].id === targetId) {
      const updated = [...nodes];
      updated[i] = {
        ...nodes[i],
        children: append ? [...(nodes[i].children ?? []), ...children] : children,
        loaded: done,
      };
      return updated;
    }
    if (nodes[i].children) {
      const updatedChildren = replaceNodeChildren(nodes[i].children!, targetId, children, append, done);
      if (updatedChildren) {
        const updated = [...nodes];
        updated[i] = { ...nodes[i], children: updatedChildren };
        return updated;
      }
    }
  }
  return null;
}

onMounted(() => {
  props.messageBus.on('reply', handleHostMessage);
  props.messageBus.on('state', handleHostMessage);
  props.messageBus.on('init', handleHostMessage);
  props.messageBus.on('childrenLoaded', handleHostMessage);
  // Однократный pull при монтировании — далее статус приходит push-ом в state
  // или burst-поллингом после команд автономного сервера.
  requestStandaloneStatus();
});

onUnmounted(() => {
  props.messageBus.off('reply', handleHostMessage);
  props.messageBus.off('state', handleHostMessage);
  props.messageBus.off('init', handleHostMessage);
  props.messageBus.off('childrenLoaded', handleHostMessage);
  stopStandalonePollBurst();
});
</script>

<template>
  <div class="universal-panel">
    <UniversalProcessingOverlay
      v-if="processing"
      :title="processingTitle"
      :message="processingMessage"
    />

    <section class="operations" aria-label="Операции">
      <section v-if="!initialized" class="initialization" aria-label="Инициализация проекта">
        <div class="init-title">Проект не инициализирован</div>
        <div class="init-text">Будут созданы env.json и минимальные каталоги src/cf, src/cfe.</div>
        <button class="primary-action" type="button" @click="sendCommand('onecdev.initializeProject')">
          Инициализировать проект
        </button>
      </section>

      <template v-else>
        <div v-if="projects.length > 1" class="project-switcher">
          <select
            class="project-select"
            :value="activeProjectId"
            title="Выбрать проект"
            aria-label="Выбрать проект"
            @change="onSelectProject"
          >
            <option v-for="project in projects" :key="project.id" :value="project.id">
              {{ project.name }} — {{ project.path }}
            </option>
          </select>
        </div>

        <div class="actions">
          <button type="button" title="Импортировать конфигурации из базы" aria-label="Импортировать конфигурации из базы" @click="sendCommand('onecdev.importConfigurations')">
            <span class="codicon codicon-arrow-down" aria-hidden="true" />
          </button>
          <button type="button" title="Настройки проекта" aria-label="Настройки проекта" @click="sendCommand('onecdev.configureEnvironment')">
            <span class="codicon codicon-settings-gear" aria-hidden="true" />
          </button>
          <button type="button" title="ИИ и MCP" aria-label="ИИ и MCP" @click="sendCommand('onecdev.openAiSettings')">
            <span class="ai-mark" aria-hidden="true">AI</span>
          </button>
          <button
            type="button"
            :class="{ active: workingSetFilter.active }"
            title="Только изменённые и захваченные"
            aria-label="Только изменённые и захваченные"
            :aria-pressed="workingSetFilter.active"
            @click="onToggleWorkingSetFilter"
          >
            <span :class="['codicon', workingSetFilter.active ? 'codicon-filter-filled' : 'codicon-filter']" aria-hidden="true" />
          </button>
          <div class="split-button group-right">
            <button type="button" title="Обновить изменённые конфигурации" aria-label="Обновить изменённые конфигурации" :disabled="configurationBusy" @click="sendCommand('onecdev.updateChangedConfigurations')">
              <span class="codicon codicon-database" aria-hidden="true" />
            </button>
            <button class="split-arrow" type="button" title="Варианты обновления базы" aria-label="Варианты обновления базы" aria-haspopup="menu" :aria-expanded="toolbarMenu?.kind === 'update'" @click="openToolbarMenu('update', $event)">
              <span class="codicon codicon-chevron-down" aria-hidden="true" />
            </button>
          </div>
          <button type="button" title="Запустить конфигуратор" aria-label="Запустить конфигуратор" :disabled="configurationBusy" @click="sendCommand('onecdev.runConfigurator')">
            <span class="codicon codicon-code-oss" aria-hidden="true" />
          </button>
          <div class="split-button">
            <button type="button" title="Запустить тонкий клиент" aria-label="Запустить тонкий клиент" :disabled="configurationBusy" @click="sendCommand('onecdev.runThinClient')">
              <span class="codicon codicon-play" aria-hidden="true" />
            </button>
            <button class="split-arrow" type="button" title="Варианты запуска" aria-label="Варианты запуска" aria-haspopup="menu" :aria-expanded="toolbarMenu?.kind === 'run'" @click="openToolbarMenu('run', $event)">
              <span class="codicon codicon-chevron-down" aria-hidden="true" />
            </button>
          </div>
          <button type="button" title="Показать объект активного модуля в навигаторе" aria-label="Показать объект активного модуля в навигаторе" @click="sendCommand('onecdev.revealActiveModule')">
            <span class="codicon codicon-target" aria-hidden="true" />
          </button>
          <button type="button" title="Другие действия" aria-label="Другие действия" aria-haspopup="menu" :aria-expanded="toolbarMenu?.kind === 'more'" @click="openToolbarMenu('more', $event)">
            <span class="codicon codicon-ellipsis" aria-hidden="true" />
          </button>
        </div>

        <div class="search-actions">
          <UniversalSearchBox
            :query="searchQuery"
            @search="onSearch"
            @clear="onClearSearch"
          />
          <button type="button" title="Обновить дерево" aria-label="Обновить дерево" @click="sendCommand('onecdev.refresh')">
            <span class="codicon codicon-refresh" aria-hidden="true" />
          </button>
        </div>
        <div v-if="workingSetFilter.active && workingSetFilter.message" class="tree-message" role="status">
          {{ workingSetFilter.message }}
        </div>
      </template>
    </section>

    <div v-if="initialized" ref="panelContent" class="panel-content">
      <UniversalTree
        :nodes="rootNodes"
        :selected-id="selectedNodeId"
        :open-ids="openNodeIds"
        :loading-ids="loadingNodeIds"
        @toggle="onToggle"
        @select="onSelect"
        @default="onNodeDefault"
        @action="onNodeAction"
        @context-menu="onContextMenu"
      />
    </div>

    <div v-else class="uninitialized-state">
      <div class="empty-icon codicon codicon-folder-opened" />
      <p class="empty-title">Проект не открыт</p>
      <p class="empty-description">Откройте папку с XML-выгрузкой конфигурации 1С</p>
    </div>

    <AppContextMenu
      :visible="toolbarMenu !== null"
      :x="toolbarMenu?.x ?? 0"
      :y="toolbarMenu?.y ?? 0"
      :items="toolbarItems"
      inline-submenu-on-overflow
      wrap-labels
      @select="selectToolbarAction"
      @close="closeToolbarMenu"
    />
    <AppContextMenu
      :visible="contextMenu.visible"
      :x="contextMenu.x"
      :y="contextMenu.y"
      :items="contextMenu.actions"
      :inline-submenu-on-overflow="contextMenu.inlineSubmenuOnOverflow"
      @select="onContextMenuAction"
      @close="closeContextMenu"
    />
  </div>
</template>

<style scoped>
:global(html),
:global(body),
:global(#app) {
  width: 100%;
  height: 100%;
  margin: 0;
  padding: 0;
  overflow: hidden;
}
.universal-panel {
  display: flex;
  flex-direction: column;
  height: 100vh;
  min-height: 100vh;
  font-family: var(--vscode-font-family);
  font-size: var(--vscode-font-size, 13px);
  color: var(--vscode-foreground);
  background: var(--vscode-sideBar-background);
  position: relative;
  overflow: hidden;
}
.operations {
  flex: 0 0 auto;
  padding: 4px 6px 6px;
}
.actions {
  display: flex;
  align-items: center;
  gap: 3px;
  flex-wrap: wrap;
}
.split-button {
  display: inline-flex;
  flex: 0 0 auto;
}
.split-button .split-arrow {
  width: 16px;
  border-inline-start-color: var(--vscode-toolbar-hoverOutline, var(--vscode-panel-border));
}
.search-actions {
  display: flex;
  align-items: center;
  gap: 3px;
  margin-top: 8px;
}
.search-actions > :first-child {
  flex: 1;
  min-width: 0;
  margin-top: 0;
}
button:disabled {
  opacity: .5;
  cursor: default;
}
/* Пустое место между левой группой (импорт/настройки/AI) и правой (обновление/конфигуратор/клиент). */
.actions .group-right {
  margin-inline-start: auto;
}
button {
  width: 26px;
  height: 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 1px solid transparent;
  color: var(--vscode-icon-foreground);
  background: transparent;
  border-radius: 4px;
  font: inherit;
  cursor: pointer;
}
button:hover {
  background: var(--vscode-toolbar-hoverBackground);
  outline: 1px solid var(--vscode-toolbar-hoverOutline, transparent);
}
button.active {
  color: var(--vscode-inputOption-activeForeground, var(--vscode-icon-foreground));
  background: var(--vscode-inputOption-activeBackground, var(--vscode-toolbar-activeBackground));
  border-color: var(--vscode-inputOption-activeBorder, transparent);
}
.project-switcher {
  margin-bottom: 4px;
}
.project-select {
  width: 100%;
  min-width: 0;
  height: 24px;
  padding: 0 4px;
  color: var(--vscode-dropdown-foreground);
  background: var(--vscode-dropdown-background);
  border: 1px solid var(--vscode-dropdown-border, transparent);
  border-radius: 3px;
  font: inherit;
}
.tree-message {
  margin-top: 4px;
  font-size: 11px;
  color: var(--vscode-descriptionForeground);
  overflow-wrap: anywhere;
}
.ai-mark {
  font-size: 11px;
  line-height: 1;
  font-weight: 700;
  letter-spacing: 0;
}
.primary-action {
  width: 100%;
  height: auto;
  min-height: 30px;
  padding: 5px 10px;
  color: var(--vscode-button-foreground);
  background: var(--vscode-button-background);
  border-color: var(--vscode-button-border, transparent);
}
.primary-action:hover {
  background: var(--vscode-button-hoverBackground);
}
.panel-content {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.uninitialized-state {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px;
}
.initialization {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.init-title {
  font-weight: 600;
  color: var(--vscode-sideBarTitle-foreground, var(--vscode-foreground));
}
.init-text {
  color: var(--vscode-descriptionForeground);
  line-height: 1.35;
}
.empty-icon {
  font-size: 48px;
  color: var(--vscode-descriptionForeground);
  opacity: 0.4;
}
.empty-title {
  font-size: 14px;
  font-weight: 600;
  margin: 0;
  color: var(--vscode-foreground);
}
.empty-description {
  font-size: 12px;
  margin: 0;
  color: var(--vscode-descriptionForeground);
  text-align: center;
}
</style>
