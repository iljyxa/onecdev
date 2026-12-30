import { createApp } from 'vue';
import '@vscode/codicons/dist/codicon.css';
import '@ui-shared/vscode-elements';
import { loadInitialState } from '@ui-shared/api/loadInitialState';
import { MessageBus } from '@ui-shared/api/messageBus';
import type { TreeNodeDto, OwnershipKind, SupportMode } from '@ui-shared/types/tree';
import UniversalApp from './UniversalApp.vue';

export { TreeNodeDto, OwnershipKind, SupportMode };

export type StandaloneServerState = 'unconfigured' | 'running' | 'unresponsive' | 'stopped' | 'stale' | 'busy';

export interface StandaloneServerStatusDto {
  readonly configured: boolean;
  readonly state: StandaloneServerState;
  readonly port?: number;
  readonly pid?: number;
  readonly name?: string;
}

/** Фильтр дерева «изменённые и захваченные» (`WorkingSetFilterController.getStatus`). */
export interface WorkingSetFilterStatusDto {
  readonly active: boolean;
  readonly pending: boolean;
  readonly message?: string;
}

export interface UniversalProjectDto {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

export interface ToolbarMenuItem {
  readonly id: string;
  readonly label: string;
  readonly enabled?: boolean;
  readonly children?: readonly ToolbarMenuItem[];
}

export type ToolbarMenus = Record<'update' | 'run' | 'more', readonly ToolbarMenuItem[]>;

export interface UniversalPanelState {
  readonly toolbarMenus?: ToolbarMenus;
  readonly configurationBusy?: boolean;
  readonly initialized: boolean;
  readonly processing: boolean;
  readonly processingTitle?: string;
  readonly processingMessage?: string;
  readonly searchQuery: string;
  readonly workingSetFilter?: WorkingSetFilterStatusDto;
  readonly openNodeIds: readonly string[];
  readonly selectedNodeId?: string | null;
  readonly revealNodeId?: string;
  readonly rootNodes: readonly TreeNodeDto[];
  readonly standaloneStatus: StandaloneServerStatusDto;
  readonly treeGeneration?: number;
  readonly projectId?: string;
  readonly projects?: readonly UniversalProjectDto[];
}

const initialState = loadInitialState<UniversalPanelState | null>('universal');
const messageBus = new MessageBus();

const app = createApp(UniversalApp, { initialState, messageBus });
app.provide('messageBus', messageBus);
app.mount('#app');

messageBus.start();
messageBus.send({ type: 'ready' });
