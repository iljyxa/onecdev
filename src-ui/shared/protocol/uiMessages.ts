import type { AiMcpUiMessage } from '../types/ai';
import type { ProjectEnvironmentUiMessage } from '../types/environment';
import type { RepositoryHistoryUiMessage } from '../types/repositoryHistory';
import type { StandaloneServerUiMessage } from '../types/standalone';
import type { QueryBuilderUiMessage } from '../types/queryBuilder';

export type UiToHostMessage =
  | { readonly type: 'ready' }
  | { readonly type: 'refresh' }
  | AiMcpUiMessage
  | ProjectEnvironmentUiMessage
  | StandaloneServerUiMessage
  | RepositoryHistoryUiMessage
  | QueryBuilderUiMessage
  | { readonly type: 'command'; readonly command: string; readonly viewVersion?: number; readonly payload?: unknown }
  | { readonly type: 'request'; readonly requestId: string; readonly name: string; readonly payload?: unknown };
