/**
 * Публичная точка входа строгого разбора QueryDocument и входящих сообщений
 * webview конструктора запросов. Структура документа и выражения разнесены
 * по отдельным модулям; контракт экспорта остаётся здесь.
 */
import type {
  QueryBuilderUiIncomingMessage,
} from '../../../domain/query/QueryBuilderProtocol';
import { parseQueryDocumentDto } from './queryDocumentMessageParserCore';
import { asRecord, asString, hasOnlyKeys, parseStringList } from './queryMessageParserPrimitives';

export { parseQueryDocumentDto } from './queryDocumentMessageParserCore';

export type QueryBuilderIncoming = QueryBuilderUiIncomingMessage;

function parseSessionId(message: Record<string, unknown>): number | undefined {
  const value = message.sessionId;
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

function parseDocumentMessage(
  message: Record<string, unknown>,
  type: 'update' | 'confirm',
  sessionId: number
): QueryBuilderUiIncomingMessage | undefined {
  if (!hasOnlyKeys(message, ['type', 'sessionId', 'document'])) {
    return undefined;
  }
  const document = parseQueryDocumentDto(message.document);
  if (document === undefined) {
    return undefined;
  }
  return type === 'update'
    ? { type: 'update', sessionId, document }
    : { type: 'confirm', sessionId, document };
}

export function parseQueryBuilderUiMessage(raw: unknown): QueryBuilderUiIncomingMessage | undefined {
  const message = asRecord(raw);
  if (message === undefined) {
    return undefined;
  }
  const sessionId = parseSessionId(message);
  if (sessionId === undefined) {
    return undefined;
  }
  const type = asString(message.type);
  switch (type) {
    case 'ready':
      return hasOnlyKeys(message, ['type', 'sessionId'])
        ? { type: 'ready', sessionId }
        : undefined;
    case 'cancel':
      return hasOnlyKeys(message, ['type', 'sessionId'])
        ? { type: 'cancel', sessionId }
        : undefined;
    case 'requestTableFields': {
      if (!hasOnlyKeys(message, ['type', 'sessionId', 'table'])) {
        return undefined;
      }
      const table = asString(message.table);
      if (table === undefined || table.trim() === '') {
        return undefined;
      }
      return { type: 'requestTableFields', sessionId, table };
    }
    case 'expressionErrors': {
      if (!hasOnlyKeys(message, ['type', 'sessionId', 'errors'])) {
        return undefined;
      }
      const errors = parseStringList(message.errors);
      if (errors === undefined) {
        return undefined;
      }
      if (errors.some((error) => error.trim() === '')) {
        return undefined;
      }
      return { type: 'expressionErrors', sessionId, errors };
    }
    case 'documentPending':
      return hasOnlyKeys(message, ['type', 'sessionId'])
        ? { type: 'documentPending', sessionId }
        : undefined;
    case 'update':
      return parseDocumentMessage(message, 'update', sessionId);
    case 'confirm':
      return parseDocumentMessage(message, 'confirm', sessionId);
    default:
      return undefined;
  }
}
