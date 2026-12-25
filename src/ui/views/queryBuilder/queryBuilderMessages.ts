// Входящие сообщения панели конструктора запросов: публичная точка входа
// переэкспортирует строгий разбор из queryDocumentMessageParser, чтобы host
// и тесты не зависели от разбиения файлов парсера.
export {
  parseQueryBuilderUiMessage,
  parseQueryDocumentDto,
  type QueryBuilderIncoming,
} from './queryDocumentMessageParser';
