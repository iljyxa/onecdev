/**
 * Публичная точка входа строгого разбора QueryDocument и входящих сообщений
 * webview конструктора запросов. Структура документа и выражения разнесены
 * по отдельным модулям; контракт экспорта остаётся здесь.
 */
import type { QueryBuilderUiMessage } from '../../../domain/query/QueryBuilderProtocol';
import { parseQueryDocumentDto } from './queryDocumentMessageParserCore';
import { asRecord, asString, hasOnlyKeys, parseStringList } from './queryMessageParserPrimitives';

export { parseQueryDocumentDto } from './queryDocumentMessageParserCore';

export type QueryBuilderIncoming = QueryBuilderUiMessage;

function parseDocumentMessage(
  message: Record<string, unknown>,
  type: 'update' | 'confirm'
): QueryBuilderUiMessage | undefined {
  if (!hasOnlyKeys(message, ['type', 'document'])) {
    return undefined;
  }
  const document = parseQueryDocumentDto(message.document);
  if (document === undefined) {
    return undefined;
  }
  return type === 'update' ? { type: 'update', document } : { type: 'confirm', document };
}

export function parseQueryBuilderUiMessage(raw: unknown): QueryBuilderUiMessage | undefined {
  const message = asRecord(raw);
  if (message === undefined) {
    return undefined;
  }
  const type = asString(message.type);
  switch (type) {
    case 'ready':
      return hasOnlyKeys(message, ['type']) ? { type: 'ready' } : undefined;
    case 'cancel':
      return hasOnlyKeys(message, ['type']) ? { type: 'cancel' } : undefined;
    case 'requestTableFields': {
      if (!hasOnlyKeys(message, ['type', 'table'])) {
        return undefined;
      }
      const table = asString(message.table);
      if (table === undefined || table.trim() === '') {
        return undefined;
      }
      return { type: 'requestTableFields', table };
    }
    case 'expressionErrors': {
      if (!hasOnlyKeys(message, ['type', 'errors'])) {
        return undefined;
      }
      const errors = parseStringList(message.errors);
      if (errors === undefined) {
        return undefined;
      }
      if (errors.some((error) => error.trim() === '')) {
        return undefined;
      }
      return { type: 'expressionErrors', errors };
    }
    case 'documentPending':
      return hasOnlyKeys(message, ['type']) ? { type: 'documentPending' } : undefined;
    case 'update':
      return parseDocumentMessage(message, 'update');
    case 'confirm':
      return parseDocumentMessage(message, 'confirm');
    default:
      return undefined;
  }
}
