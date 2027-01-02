/**
 * Клиентская проводка визуального редактора MXL: единственная точка отправки
 * `ready` с sessionId и конверт сообщений webview → host. Вынесена из Vue,
 * чтобы поток сообщений проверялся тестами без DOM.
 */
import type {
  MxlEditorHostMessage,
  MxlEditorIncomingMessage,
  MxlEditorStateDto,
  MxlEditorStatusKind,
  MxlEditorUiMessage,
  MxlEditorValidationIssueDto,
} from './MxlEditorProtocol';
import { withMxlSessionId } from './MxlEditorProtocol';

export interface MxlEditorTransport {
  on(
    type: 'mxlEditorState' | 'mxlEditorStatus',
    handler: (message: MxlEditorHostMessage) => void
  ): void;
  off(
    type: 'mxlEditorState' | 'mxlEditorStatus',
    handler: (message: MxlEditorHostMessage) => void
  ): void;
  send(message: MxlEditorIncomingMessage): void;
}

export interface MxlEditorStatusMessage {
  readonly kind: MxlEditorStatusKind;
  readonly message: string;
  readonly issues?: readonly MxlEditorValidationIssueDto[];
}

export interface MxlEditorClientOptions {
  readonly transport: MxlEditorTransport;
  readonly getSessionId: () => number;
  readonly onState: (state: MxlEditorStateDto) => void;
  readonly onStatus: (status: MxlEditorStatusMessage) => void;
}

export interface MxlEditorClient {
  start(): void;
  stop(): void;
  send(message: MxlEditorUiMessage): void;
}

export function createMxlEditorClient(options: MxlEditorClientOptions): MxlEditorClient {
  let started = false;
  const stateHandler = (message: MxlEditorHostMessage): void => {
    if (message.type === 'mxlEditorState') {
      options.onState(message.state);
    }
  };
  const statusHandler = (message: MxlEditorHostMessage): void => {
    if (message.type === 'mxlEditorStatus') {
      options.onStatus({
        kind: message.kind,
        message: message.message,
        ...(message.issues !== undefined ? { issues: message.issues } : {}),
      });
    }
  };
  return {
    start(): void {
      if (started) {
        return;
      }
      started = true;
      options.transport.on('mxlEditorState', stateHandler);
      options.transport.on('mxlEditorStatus', statusHandler);
      options.transport.send(withMxlSessionId({ type: 'ready' }, options.getSessionId()));
    },
    stop(): void {
      if (!started) {
        return;
      }
      started = false;
      options.transport.off('mxlEditorState', stateHandler);
      options.transport.off('mxlEditorStatus', statusHandler);
    },
    send(message: MxlEditorUiMessage): void {
      options.transport.send(withMxlSessionId(message, options.getSessionId()));
    },
  };
}
