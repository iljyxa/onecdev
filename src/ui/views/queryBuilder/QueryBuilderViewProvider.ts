import * as fs from 'fs';
import * as vscode from 'vscode';
import type { ConfigEntry } from '../../../domain/Configuration';
import {
  createEmptyQueryDocument,
  type QueryDocument,
} from '../../../domain/query/QueryModel';
import { collectQueryMetadataTables } from '../../../domain/query/QueryFieldResolver';
import { generateQueryDocument } from '../../../domain/query/QueryGenerator';
import {
  validateQueryDocument,
  type QueryValidationOptions,
} from '../../../domain/query/QueryValidation';
import { withinJsonSerializationDepth } from '../../../domain/query/QueryDocumentBudget';
import type {
  QueryBuilderHostMessage,
  QueryBuilderStateDto,
} from '../../../domain/query/QueryBuilderProtocol';
import type { QueryVirtualTableParameter } from '../../../domain/query/QueryTableCatalog';
import {
  createQueryInsertionTarget,
  locateQueryLiteralTarget,
  renderQueryInsertion,
  renderQueryLiteralEdit,
  type QueryInsertionTarget,
  type QueryLiteralTarget,
} from '../../../infra/query/BslQueryLiteral';
import { selectQueryConfiguration } from '../../../infra/query/QueryConfigSelector';
import type {
  QueryMetadataField,
  QueryMetadataService,
  QueryMetadataTable,
} from '../../../infra/query/QueryMetadataService';
import { WebviewHtmlFactory } from '../webview/WebviewHtmlFactory';
import { parseQueryBuilderUiMessage } from './queryBuilderMessages';
import { parseQueryDocumentDto } from './queryDocumentMessageParser';

export type { QueryBuilderStateDto } from '../../../domain/query/QueryBuilderProtocol';

type QueryEditTarget = QueryLiteralTarget | QueryInsertionTarget;

interface QueryBuilderSession {
  /** Уникальный номер сеанса: сообщения старого сеанса не применяются к преемнику. */
  readonly sessionId: number;
  readonly document: vscode.TextDocument;
  readonly documentUri: vscode.Uri;
  readonly sourceText: string;
  readonly diskText: string | undefined;
  readonly version: number;
  readonly mode: 'create' | 'edit';
  readonly target: QueryEditTarget;
  readonly configRoot: string;
  /** Вид выбранной конфигурации: для CFE каталог таблиц заведомо неполон. */
  readonly configKind: ConfigEntry['kind'];
  /** Снимок каталога при открытии панели неполон (ошибка чтения или битый XML объекта). */
  readonly catalogIncomplete: boolean;
  readonly documentModel: QueryDocument;
  readonly tables: readonly QueryMetadataTable[];
  readonly fields: ReadonlyMap<string, readonly QueryMetadataField[]>;
  /** Ошибки разбора выражений, о которых сообщил текущий экземпляр webview. */
  readonly expressionErrors: readonly string[];
  /**
   * При переинициализации webview потерян несинхронизированный черновик:
   * либо невалидное выражение, о котором сообщил webview, либо документ сверх
   * бюджета DTO (`pendingDocument`). Подтверждение последнего валидного AST
   * блокируется до валидного `update`: при выставленном флаге `confirm`
   * отклоняется и флаг не сбрасывает.
   */
  readonly lostDraft: boolean;
  /**
   * Webview изменил документ, но не смог отправить его (например, сверх бюджета DTO).
   * Снимается только валидным `update`; `confirm` при выставленном флаге
   * отклоняется до обработки документа.
   */
  readonly pendingDocument: boolean;
}

interface QueryBuilderPanelEntry {
  readonly panel: vscode.WebviewPanel;
  readonly sessionRef: { current: QueryBuilderSession };
  readonly messages: vscode.Disposable;
}

const PANEL_TITLE = 'Конструктор запроса 1С';
const PANEL_VIEW_TYPE = 'onecdevQueryBuilderPanel';
const LOST_DRAFT_MESSAGE =
  'Незавершённый черновик или несинхронизированные изменения запроса потеряны при перезагрузке панели. Внесите изменение или исправьте запрос перед подтверждением.';
const PENDING_DOCUMENT_CONFIRM_MESSAGE =
  'Подтверждение недоступно: изменения запроса ещё не синхронизированы. Внесите изменение перед подтверждением.';
const EXPRESSION_ERRORS_CONFIRM_MESSAGE =
  'Подтверждение недоступно: исправьте ошибки в выражениях.';
const CATALOG_CHANGED_MESSAGE =
  'Метаданные конфигурации изменились во время подтверждения — проверьте запрос и повторите подтверждение.';

function confirmBlockReason(session: QueryBuilderSession): string | undefined {
  if (session.lostDraft) {
    return LOST_DRAFT_MESSAGE;
  }
  if (session.pendingDocument) {
    return PENDING_DOCUMENT_CONFIRM_MESSAGE;
  }
  if (session.expressionErrors.length > 0) {
    return EXPRESSION_ERRORS_CONFIRM_MESSAGE;
  }
  return undefined;
}

interface QueryBuilderPanelStatus {
  readonly kind: 'error' | 'success' | 'idle';
  readonly message: string;
}

/**
 * Панель визуального конструктора запросов 1С: создание запроса в позиции курсора
 * и редактирование существующего статического литерала. Подтверждение применяет
 * правку только если документ и его текст не изменились с момента открытия панели.
 */
export class QueryBuilderViewProvider implements vscode.Disposable {
  private entry: QueryBuilderPanelEntry | undefined;
  /**
   * Последний статус, отправленный в конкретную панель: webview хранит его
   * только у себя, а хосту нужно понимать, был ли показан статус блокировки
   * черновика, чтобы сбросить его после успешного `update`.
   */
  private readonly panelStatuses = new WeakMap<vscode.WebviewPanel, QueryBuilderPanelStatus>();
  private nextSessionId = 1;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly metadata: QueryMetadataService
  ) {}

  create(editor: vscode.TextEditor | undefined, entries: readonly ConfigEntry[]): void {
    if (!this.ensureBslEditor(editor)) {
      return;
    }
    const config = this.requireConfiguration(editor, entries);
    if (config === undefined) {
      return;
    }
    const document = editor.document;
    const source = document.getText();
    const offset = document.offsetAt(editor.selection.active);
    const tableResult = this.metadata.readTables(config.rootPath);
    if (tableResult.error !== undefined) {
      void vscode.window.showWarningMessage(tableResult.error);
    }
    const session: QueryBuilderSession = {
      sessionId: this.nextSessionId++,
      document,
      documentUri: document.uri,
      sourceText: source,
      diskText: readFileText(document.uri),
      version: document.version,
      mode: 'create',
      target: withDocumentEol(createQueryInsertionTarget(source, offset), document),
      configRoot: config.rootPath,
      configKind: config.kind,
      catalogIncomplete:
        tableResult.error !== undefined || tableResult.incomplete === true,
      documentModel: createEmptyQueryDocument(),
      tables: tableResult.tables,
      fields: new Map(),
      expressionErrors: [],
      lostDraft: false,
      pendingDocument: false,
    };
    this.openPanel(session);
  }

  open(editor: vscode.TextEditor | undefined, entries: readonly ConfigEntry[]): void {
    if (!this.ensureBslEditor(editor)) {
      return;
    }
    const document = editor.document;
    const source = document.getText();
    const result = locateQueryLiteralTarget(
      source,
      document.offsetAt(editor.selection.start),
      document.offsetAt(editor.selection.end)
    );
    if (result.kind === 'not-found') {
      void vscode.window.showWarningMessage(result.reason);
      return;
    }
    if (result.kind === 'rejected') {
      void vscode.window.showWarningMessage(`Конструктор запроса: ${result.reason}`);
      return;
    }
    // Протокол webview не примет документ вне бюджета DTO, а стартовое
    // состояние сериализуется обычным JSON.stringify: проверяем и бюджет DTO,
    // и фактическую глубину JSON до создания панели.
    if (
      parseQueryDocumentDto(result.document) === undefined ||
      !withinJsonSerializationDepth(result.document)
    ) {
      void vscode.window.showWarningMessage(
        'Конструктор запроса: запрос слишком большой или слишком глубокий для редактирования в панели.'
      );
      return;
    }
    const config = this.requireConfiguration(editor, entries);
    if (config === undefined) {
      return;
    }
    const tableResult = this.metadata.readTables(config.rootPath);
    if (tableResult.error !== undefined) {
      void vscode.window.showWarningMessage(tableResult.error);
    }
    const fields = new Map<string, readonly QueryMetadataField[]>();
    for (const table of collectQueryTables(result.document)) {
      fields.set(table, this.metadata.getTableFields(config.rootPath, table));
    }
    const session: QueryBuilderSession = {
      sessionId: this.nextSessionId++,
      document,
      documentUri: document.uri,
      sourceText: source,
      diskText: readFileText(document.uri),
      version: document.version,
      mode: 'edit',
      target: withDocumentEol(result.target, document),
      configRoot: config.rootPath,
      configKind: config.kind,
      catalogIncomplete:
        tableResult.error !== undefined || tableResult.incomplete === true,
      documentModel: result.document,
      tables: tableResult.tables,
      fields,
      expressionErrors: [],
      lostDraft: false,
      pendingDocument: false,
    };
    this.openPanel(session);
  }

  dispose(): void {
    this.entry?.panel.dispose();
  }

  private ensureBslEditor(editor: vscode.TextEditor | undefined): editor is vscode.TextEditor {
    if (editor === undefined) {
      void vscode.window.showWarningMessage('Откройте редактор модуля BSL, чтобы использовать конструктор запросов.');
      return false;
    }
    if (editor.document.languageId !== 'bsl') {
      void vscode.window.showWarningMessage('Конструктор запросов доступен только в модулях BSL.');
      return false;
    }
    return true;
  }

  private requireConfiguration(editor: vscode.TextEditor, entries: readonly ConfigEntry[]): ConfigEntry | undefined {
    const config = selectQueryConfiguration(entries, editor.document.uri.fsPath);
    if (config === undefined) {
      void vscode.window.showWarningMessage('В рабочей области не найдена конфигурация 1С для выбора таблиц и полей.');
    }
    return config;
  }

  private openPanel(session: QueryBuilderSession): void {
    if (this.entry !== undefined) {
      this.entry.sessionRef.current = session;
      this.entry.panel.reveal(vscode.ViewColumn.Active);
      this.postState(this.entry.panel, session, true);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      PANEL_VIEW_TYPE,
      PANEL_TITLE,
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: false }
    );
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist', 'ui')],
    };
    const sessionRef = { current: session };
    const messages = panel.webview.onDidReceiveMessage((raw: unknown) => {
      this.handleMessage(panel, sessionRef, raw);
    });
    const entry: QueryBuilderPanelEntry = { panel, sessionRef, messages };
    this.entry = entry;
    panel.onDidDispose(() => {
      messages.dispose();
      this.entry = undefined;
    });
    panel.webview.html = new WebviewHtmlFactory(this.extensionUri).renderVueWebviewHtml({
      webview: panel.webview,
      title: PANEL_TITLE,
      entry: 'query-builder',
      viewKind: 'query-builder',
      initialState: this.buildState(session),
      csp: { allowStyles: true },
    });
  }

  private handleMessage(
    panel: vscode.WebviewPanel,
    sessionRef: { current: QueryBuilderSession },
    raw: unknown
  ): void {
    const message = parseQueryBuilderUiMessage(raw);
    if (message === undefined) {
      this.postStatus(panel, 'error', 'Некорректное сообщение панели конструктора запроса — изменение не применено.');
      return;
    }
    const session = sessionRef.current;
    if (message.sessionId !== session.sessionId && message.type !== 'ready') {
      // Запоздавшее сообщение от предыдущего открытия панели не должно
      // блокировать подтверждение или менять документ нового сеанса.
      return;
    }
    // `ready` со старым sessionId приходит от пересозданного webview, в HTML
    // которого остался прежний идентификатор: отвечаем текущим состоянием,
    // не применяя из этого сообщения никаких изменений документа.
    switch (message.type) {
      case 'ready': {
        // Перезагрузка контекста webview сбрасывает локальный текст выражений:
        // если там была ошибка, последний валидный AST уже не отражает ввод.
        // Несинхронизированный документ сверх бюджета при этом тоже потерян.
        const lostChanges =
          session.expressionErrors.length > 0 || session.pendingDocument;
        const next = lostChanges
          ? { ...session, expressionErrors: [], lostDraft: true }
          : session;
        if (next !== session) {
          sessionRef.current = next;
        }
        this.postState(panel, next, true);
        if (next.lostDraft) {
          this.postStatus(panel, 'error', LOST_DRAFT_MESSAGE);
        }
        return;
      }
      case 'cancel':
        panel.dispose();
        return;
      case 'documentPending':
        sessionRef.current = { ...session, pendingDocument: true };
        return;
      case 'requestTableFields': {
        if (!session.fields.has(message.table)) {
          const fields = new Map(session.fields);
          fields.set(message.table, this.metadata.getTableFields(session.configRoot, message.table));
          sessionRef.current = { ...session, fields };
        }
        this.postState(panel, sessionRef.current, false);
        return;
      }
      case 'expressionErrors':
        sessionRef.current = { ...session, expressionErrors: message.errors };
        return;
      case 'update': {
        const hadBlockingDraft = session.lostDraft || session.pendingDocument;
        sessionRef.current = {
          ...session,
          documentModel: message.document,
          lostDraft: false,
          pendingDocument: false,
        };
        if (hadBlockingDraft) {
          const lastStatus = this.panelStatuses.get(panel);
          if (
            lastStatus !== undefined &&
            (lastStatus.message === LOST_DRAFT_MESSAGE ||
              lastStatus.message === PENDING_DOCUMENT_CONFIRM_MESSAGE)
          ) {
            this.postStatus(panel, 'idle', '');
          }
        }
        this.postPreview(panel, sessionRef.current);
        return;
      }
      case 'confirm': {
        const blocked = confirmBlockReason(session);
        if (blocked !== undefined) {
          this.postStatus(panel, 'error', blocked);
          return;
        }
        sessionRef.current = {
          ...session,
          documentModel: message.document,
          lostDraft: false,
          pendingDocument: false,
        };
        void this.confirm(panel, sessionRef, message.document);
        return;
      }
    }
  }

  private async confirm(
    panel: vscode.WebviewPanel,
    sessionRef: { current: QueryBuilderSession },
    documentModel: QueryDocument
  ): Promise<void> {
    const session = sessionRef.current;
    // Каталог перечитывается только при подтверждении: XML мог измениться
    // после открытия панели (сервис кэширует и сам инвалидирует по отпечаткам).
    const options = this.freshValidationOptions(session, documentModel);
    if (options === undefined) {
      this.postStatus(panel, 'error', CATALOG_CHANGED_MESSAGE);
      return;
    }
    const errors = validateQueryDocument(documentModel, options);
    if (errors.length > 0) {
      this.postPreview(panel, session);
      this.postStatus(panel, 'error', errors[0]);
      return;
    }
    const queryText = generateQueryDocument(documentModel);
    const document = vscode.workspace.textDocuments.find(
      (item) => item.uri.toString() === session.documentUri.toString()
    );
    if (document === undefined) {
      this.postStatus(panel, 'error', 'Документ больше не открыт — изменение не применено.');
      return;
    }
    if (document.version !== session.version) {
      this.postStatus(panel, 'error', 'Документ изменён во время работы конструктора — изменение не применено.');
      return;
    }
    if (document !== session.document) {
      this.postStatus(panel, 'error', 'Документ был закрыт и открыт заново — изменение не применено.');
      return;
    }
    if (session.diskText !== undefined) {
      const diskText = readFileText(session.documentUri);
      if (diskText !== session.diskText && diskText !== session.sourceText) {
        this.postStatus(panel, 'error', 'Файл документа изменён на диске — изменение не применено.');
        return;
      }
    }
    const currentText = document.getText();
    if (!isTargetStillActual(currentText, session.target)) {
      this.postStatus(panel, 'error', 'Цель правки устарела — литерал или позиция вставки изменились, изменение не применено.');
      return;
    }
    if (currentText !== session.sourceText) {
      this.postStatus(panel, 'error', 'Текст документа изменился с момента открытия конструктора — изменение не применено.');
      return;
    }
    const editPlan = session.target.kind === 'literal'
      ? renderQueryLiteralEdit(session.target, queryText)
      : renderQueryInsertion(session.target, queryText);
    const edit = new vscode.WorkspaceEdit();
    const range = new vscode.Range(document.positionAt(editPlan.start), document.positionAt(editPlan.end));
    if (editPlan.start === editPlan.end) {
      edit.insert(document.uri, range.start, editPlan.newText);
    } else {
      edit.replace(document.uri, range, editPlan.newText);
    }
    const applied = await vscode.workspace.applyEdit(edit);
    if (!applied) {
      this.postStatus(panel, 'error', 'Не удалось изменить документ.');
      return;
    }
    panel.dispose();
  }

  private postState(panel: vscode.WebviewPanel, session: QueryBuilderSession, replaceDocument: boolean): void {
    this.postMessage(panel, {
      type: 'queryBuilderState',
      state: this.buildState(session),
      replaceDocument,
    });
  }

  private postPreview(panel: vscode.WebviewPanel, session: QueryBuilderSession): void {
    const documentModel = session.documentModel;
    this.postMessage(panel, {
      type: 'queryBuilderPreview',
      previewQuery: generateQueryDocument(documentModel),
      validationErrors: validateQueryDocument(documentModel, this.validationOptions(session)),
    });
  }

  /**
   * Таблицы и параметры ВТ для предпросмотра и состояния из снимка каталога
   * сессии: update не перечитывает XML (statSync по всем объектам на каждое
   * изменение выражения). Неполный каталог и CFE не доказывают отсутствие
   * таблицы, поэтому проверка не ограничивается снимком.
   */
  private validationOptions(session: QueryBuilderSession): QueryValidationOptions {
    if (session.configKind !== 'cf' || session.catalogIncomplete) {
      return {};
    }
    return buildValidationOptions(session.tables, session.fields);
  }

  /**
   * Актуальный каталог для подтверждения: XML мог измениться после открытия
   * панели, поэтому confirm перечитывает таблицы и поля используемых таблиц
   * через сервис; для предпросмотра остаётся снимок session.fields. Отпечаток
   * каталога до и после чтения полей должен совпасть: иначе подтверждение
   * использовало бы таблицы одной версии выгрузки, а поля — другой.
   */
  private freshValidationOptions(
    session: QueryBuilderSession,
    documentModel: QueryDocument
  ): QueryValidationOptions | undefined {
    if (session.configKind !== 'cf') {
      return {};
    }
    const before = this.metadata.readTables(session.configRoot);
    if (
      before.error !== undefined ||
      before.incomplete === true
    ) {
      return {};
    }
    const fields = new Map(session.fields);
    for (const table of collectQueryMetadataTables(documentModel)) {
      fields.set(table, this.metadata.getTableFields(session.configRoot, table));
    }
    const after = this.metadata.readTables(session.configRoot);
    if (after.snapshot !== before.snapshot) {
      return undefined;
    }
    return buildValidationOptions(before.tables, fields);
  }

  private buildState(session: QueryBuilderSession): QueryBuilderStateDto {
    const fields: Record<string, readonly QueryMetadataField[]> = {};
    for (const [table, list] of session.fields) {
      fields[table] = list;
    }
    const documentModel = session.documentModel;
    return {
      sessionId: session.sessionId,
      mode: session.mode,
      document: documentModel,
      activeStatementIndex: 0,
      previewQuery: generateQueryDocument(documentModel),
      validationErrors: validateQueryDocument(documentModel, this.validationOptions(session)),
      tables: session.tables,
      fields,
    };
  }

  private postStatus(panel: vscode.WebviewPanel, kind: 'error' | 'success' | 'idle', message: string): void {
    this.panelStatuses.set(panel, { kind, message });
    this.postMessage(panel, { type: 'queryBuilderStatus', kind, message });
  }

  private postMessage(panel: vscode.WebviewPanel, message: QueryBuilderHostMessage): void {
    void panel.webview.postMessage(message);
  }
}

export function collectQueryTables(documentModel: QueryDocument): string[] {
  return [...collectQueryMetadataTables(documentModel)];
}

function buildValidationOptions(
  tables: readonly QueryMetadataTable[],
  fields: ReadonlyMap<string, readonly QueryMetadataField[]>
): QueryValidationOptions {
  const metadataTables = new Set<string>();
  const virtualTables: Record<string, readonly QueryVirtualTableParameter[]> = {};
  const metadataFields: Record<string, readonly QueryMetadataField[]> = {};
  for (const table of tables) {
    metadataTables.add(table.name);
    if (table.virtualTable !== undefined && table.parameters !== undefined) {
      virtualTables[table.name] = table.parameters;
    }
  }
  for (const [table, list] of fields) {
    metadataFields[table] = list;
  }
  return { metadataTables, virtualTables, metadataFields };
}

function withDocumentEol<T extends QueryEditTarget>(target: T, document: vscode.TextDocument): T {
  const eol = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
  return { ...target, eol };
}

function readFileText(uri: vscode.Uri): string | undefined {
  if (uri.scheme !== 'file') {
    return undefined;
  }
  try {
    return fs.readFileSync(uri.fsPath, 'utf-8').replace(/^\uFEFF/u, '');
  } catch {
    return undefined;
  }
}

function isTargetStillActual(source: string, target: QueryEditTarget): boolean {
  if (target.kind === 'literal') {
    return target.start >= 0 &&
      target.end <= source.length &&
      source.slice(target.start, target.end) === target.literalText;
  }
  return target.offset >= 0 && target.offset <= source.length;
}


