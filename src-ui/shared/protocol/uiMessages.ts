import type { AiMcpUiMessage } from '../types/ai';
import type { ProjectEnvironmentUiMessage } from '../types/environment';
import type { RepositoryHistoryUiMessage } from '../types/repositoryHistory';
import type { StandaloneServerUiMessage } from '../types/standalone';
import type { QueryBuilderUiMessage } from '../types/queryBuilder';
import type { FormatStringUiMessage } from '../types/formatString';
import type { MxlEditorUiMessage } from '../types/mxlEditor';
import type { FormEditorUiMessage } from '../types/formEditor';
import type { SkdEditorUiMessage } from '../types/skdEditor';

export type UiToHostMessage =
  | { readonly type: 'ready' }
  | { readonly type: 'refresh' }
  | AiMcpUiMessage
  | ProjectEnvironmentUiMessage
  | StandaloneServerUiMessage
  | RepositoryHistoryUiMessage
  | QueryBuilderUiMessage
  | FormatStringUiMessage
  | MxlEditorUiMessage
  | FormEditorUiMessage
  | SkdEditorUiMessage
  | {
      readonly type: 'command';
      readonly command: string;
      readonly viewVersion?: number;
      readonly payload?: unknown;
      readonly projectId?: string;
      readonly treeGeneration?: number;
    }
  | {
      readonly type: 'request';
      readonly requestId: string;
      readonly name: string;
      readonly payload?: unknown;
      readonly projectId?: string;
      readonly treeGeneration?: number;
    };
