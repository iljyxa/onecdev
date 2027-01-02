import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { applyMxlEdit, prepareEditorDefinition } from '../../../domain/mxl/MxlEditOperations';
import {
  buildMxlEditorAreas,
  collectMxlParameters,
  sheetRowsOf,
} from '../../../domain/mxl/MxlModelQueries';
import type { MxlDefinition } from '../../../domain/mxl/MxlModel';
import type {
  MxlCellRef,
  MxlEditorHostMessage,
  MxlEditorStateDto,
  MxlEditorStatusKind,
  MxlEditorValidationIssueDto,
} from '../../../domain/mxl/MxlEditorProtocol';
import {
  resolveTemplateContentPath,
  type MxlTemplateService,
} from '../../../infra/xml/MxlTemplateService';
import { deepEqual } from '../../../infra/xml/mxl/MxlXmlRenderer';
import { WebviewHtmlFactory } from '../webview/WebviewHtmlFactory';
import { parseMxlEditorUiMessage } from './mxlEditorMessages';
import { buildMxlCellPropertySections } from './mxlPropertiesDto';

export interface MxlEditorSupportLock {
  isLocked(filePath: string): boolean;
  hasChangesForbidden(filePath: string): boolean;
}

export interface MxlEditorRepositoryLock {
  isEditRestricted(filePath: string): boolean;
}

export interface MxlEditorProjectServices {
  readonly mxlTemplateService: MxlTemplateService;
  readonly supportService?: MxlEditorSupportLock;
  readonly repositoryService?: MxlEditorRepositoryLock;
  readonly afterMutation?: (changedFiles: readonly string[]) => void;
}

export interface MxlEditorViewProviderOptions {
  readonly mxlTemplateService: MxlTemplateService;
  readonly supportService?: MxlEditorSupportLock;
  readonly repositoryService?: MxlEditorRepositoryLock;
  /** Сервисы проекта-владельца макета; нужны в multi-root, чтобы проверять блокировки и помечать нужную конфигурацию. */
  readonly resolveProject?: (descriptorPath: string) => MxlEditorProjectServices | undefined;
  readonly extensionUri: vscode.Uri;
  readonly outputChannel?: vscode.OutputChannel;
  readonly afterMutation?: (changedFiles: readonly string[]) => void;
}

type ReadonlyReason = NonNullable<MxlEditorStateDto['readonlyReason']>;

interface MxlEditorSession {
  readonly sessionId: number;
  readonly panel: vscode.WebviewPanel;
  readonly descriptorPath: string;
  readonly templatePath: string;
  readonly project: MxlEditorProjectServices;
  readonly title: string;
  readonly fileName: string;
  definition: MxlDefinition;
  savedDefinition: MxlDefinition;
  past: MxlDefinition[];
  future: MxlDefinition[];
  selection: MxlCellRef | null;
  baseDiskText: string;
  externalChange: boolean;
  readonlyReason: ReadonlyReason | undefined;
}

const PANEL_TITLE = 'Табличный документ MXL';
const PANEL_VIEW_TYPE = 'onecdevMxlEditor';
const EXPORT_MESSAGE = 'Макет сохранён, но валидация нашла';

/**
 * Webview-редактор табличного документа MXL: держит модель-сессию, историю
 * отмены/повтора и сохраняет через общий MxlTemplateService (без XML в webview).
 */
export class MxlEditorViewProvider implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private session: MxlEditorSession | undefined;
  private nextSessionId = 1;
  private readonly htmlFactory: WebviewHtmlFactory;

  constructor(private readonly options: MxlEditorViewProviderOptions) {
    this.htmlFactory = new WebviewHtmlFactory(options.extensionUri);
  }

  show(nodeLabel: string, descriptorPath: string): boolean {
    const project = this.resolveProjectServices(descriptorPath);
    const templatePath = resolveTemplateContentPath(descriptorPath);
    const raw = fs.readFileSync(templatePath, 'utf-8');
    const model = prepareEditorDefinition(project.mxlTemplateService.decompile({ templatePath }));
    const existingPanel = this.panel;
    const panel = existingPanel ?? vscode.window.createWebviewPanel(
      PANEL_VIEW_TYPE,
      `${PANEL_TITLE}: ${nodeLabel}`,
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: false }
    );
    if (existingPanel === undefined) {
      panel.webview.options = {
        enableScripts: true,
        localResourceRoots: [vscode.Uri.joinPath(this.options.extensionUri, 'dist', 'ui')],
      };
      panel.webview.onDidReceiveMessage((rawMessage: unknown) => {
        this.handleMessage(rawMessage, panel);
      });
      panel.onDidDispose(() => {
        this.panel = undefined;
        this.session = undefined;
      });
      this.panel = panel;
    } else {
      panel.reveal(vscode.ViewColumn.Active);
    }
    const session: MxlEditorSession = {
      sessionId: this.nextSessionId++,
      panel,
      descriptorPath,
      templatePath,
      project,
      title: nodeLabel,
      fileName: path.basename(descriptorPath, '.xml'),
      definition: model,
      savedDefinition: model,
      past: [],
      future: [],
      selection: defaultSelection(model),
      baseDiskText: raw,
      externalChange: false,
      readonlyReason: this.lockReason(descriptorPath, project),
    };
    this.session = session;
    panel.title = this.panelTitle(session);
    this.renderHtml(panel, session);
    return true;
  }

  dispose(): void {
    this.panel?.dispose();
    this.panel = undefined;
    this.session = undefined;
  }

  /** Реакция на внешнее изменение файла макета (watcher проекта). */
  handleFileChange(filePath: string): void {
    const session = this.session;
    if (session === undefined) {
      return;
    }
    if (path.resolve(filePath).toLowerCase() !== path.resolve(session.templatePath).toLowerCase()) {
      return;
    }
    if (!fs.existsSync(session.templatePath)) {
      session.externalChange = true;
      this.postState(session);
      this.postStatus(session.panel, 'warning', 'Файл макета удалён или перемещён вне редактора — сохранение заблокировано.');
      return;
    }
    const diskText = fs.readFileSync(session.templatePath, 'utf-8');
    if (diskText === session.baseDiskText) {
      if (session.externalChange) {
        session.externalChange = false;
        this.postState(session);
        this.postStatus(session.panel, 'info', 'Файл макета снова совпадает с открытой версией.');
      }
      return;
    }
    session.externalChange = true;
    this.postState(session);
    this.postStatus(session.panel, 'warning', 'Файл макета изменён вне редактора — сохранение заблокировано до перезагрузки.');
  }

  private handleMessage(raw: unknown, panel: vscode.WebviewPanel): void {
    const message = parseMxlEditorUiMessage(raw);
    if (message === undefined) {
      this.postStatus(panel, 'error', 'Некорректное сообщение панели MXL — изменение не применено.');
      return;
    }
    const session = this.session;
    if (session === undefined) {
      return;
    }
    if (message.sessionId !== session.sessionId) {
      return;
    }
    switch (message.type) {
      case 'ready':
        this.postState(session);
        return;
      case 'selectCell': {
        const rows = sheetRowsOf(session.definition);
        if (message.row < 0 || message.row >= rows.length || message.col < 1 || message.col > session.definition.columns) {
          this.postStatus(panel, 'error', 'Ячейка вне диапазона макета.');
          return;
        }
        session.selection = { row: message.row, col: message.col };
        this.postState(session);
        return;
      }
      case 'edit': {
        if (session.readonlyReason !== undefined) {
          this.postStatus(panel, 'error', readonlyMessage(session.readonlyReason));
          return;
        }
        try {
          const next = applyMxlEdit(session.definition, message.operation);
          session.past.push(session.definition);
          session.future = [];
          session.definition = next;
          session.selection = clampSelection(next, session.selection);
          this.postState(session);
        } catch (error) {
          this.postStatus(panel, 'error', formatError(error));
        }
        return;
      }
      case 'undo': {
        const previous = session.past.pop();
        if (previous === undefined) {
          return;
        }
        session.future.unshift(session.definition);
        session.definition = previous;
        session.selection = clampSelection(previous, session.selection);
        this.postState(session);
        return;
      }
      case 'redo': {
        const next = session.future.shift();
        if (next === undefined) {
          return;
        }
        session.past.push(session.definition);
        session.definition = next;
        session.selection = clampSelection(next, session.selection);
        this.postState(session);
        return;
      }
      case 'save':
        this.save(session);
        return;
      case 'reload':
        this.reload(session);
        return;
    }
  }

  private save(session: MxlEditorSession): void {
    session.readonlyReason = this.lockReason(session.descriptorPath, session.project);
    if (session.readonlyReason !== undefined) {
      this.postState(session);
      this.postStatus(session.panel, 'error', readonlyMessage(session.readonlyReason));
      return;
    }
    if (!fs.existsSync(session.templatePath)) {
      session.externalChange = true;
      this.postState(session);
      this.postStatus(session.panel, 'error', 'Файл макета не найден — сохранение невозможно.');
      return;
    }
    const diskText = fs.readFileSync(session.templatePath, 'utf-8');
    if (diskText !== session.baseDiskText) {
      session.externalChange = true;
      this.postState(session);
      this.postStatus(session.panel, 'error', 'Файл макета изменён вне редактора — сохранение заблокировано до перезагрузки.');
      return;
    }
    try {
      const result = session.project.mxlTemplateService.compile({
        outputPath: session.templatePath,
        definition: session.definition,
      });
      session.baseDiskText = fs.readFileSync(session.templatePath, 'utf-8');
      session.savedDefinition = session.definition;
      session.externalChange = false;
      session.project.afterMutation?.(result.changedFiles);
      const validation = session.project.mxlTemplateService.validate({
        templatePath: session.templatePath,
        detailed: true,
        maxErrors: 100,
      });
      this.postState(session);
      if (validation.errors > 0) {
        const issues: MxlEditorValidationIssueDto[] = validation.issues.map((issue) => ({
          severity: issue.severity,
          message: issue.message,
        }));
        this.postStatus(
          session.panel,
          'error',
          `${EXPORT_MESSAGE} ${String(validation.errors)} ошибок.`,
          issues
        );
        return;
      }
      this.postStatus(
        session.panel,
        'success',
        `Макет сохранён и прошёл валидацию (${String(validation.checks)} проверок).`
      );
    } catch (error) {
      this.postStatus(session.panel, 'error', formatError(error));
    }
  }

  private reload(session: MxlEditorSession): void {
    try {
      const raw = fs.readFileSync(session.templatePath, 'utf-8');
      const model = prepareEditorDefinition(session.project.mxlTemplateService.decompile({
        templatePath: session.templatePath,
      }));
      session.definition = model;
      session.savedDefinition = model;
      session.past = [];
      session.future = [];
      session.selection = clampSelection(model, session.selection);
      session.baseDiskText = raw;
      session.externalChange = false;
      session.readonlyReason = this.lockReason(session.descriptorPath, session.project);
      this.postState(session);
      this.postStatus(session.panel, 'info', 'Макет перезагружен с диска.');
    } catch (error) {
      this.postStatus(session.panel, 'error', formatError(error));
    }
  }

  private resolveProjectServices(descriptorPath: string): MxlEditorProjectServices {
    const resolved = this.options.resolveProject?.(descriptorPath);
    if (resolved !== undefined) {
      return resolved;
    }
    return {
      mxlTemplateService: this.options.mxlTemplateService,
      ...(this.options.supportService !== undefined ? { supportService: this.options.supportService } : {}),
      ...(this.options.repositoryService !== undefined ? { repositoryService: this.options.repositoryService } : {}),
      ...(this.options.afterMutation !== undefined ? { afterMutation: this.options.afterMutation } : {}),
    };
  }

  private lockReason(descriptorPath: string, project: MxlEditorProjectServices): ReadonlyReason | undefined {
    const support = project.supportService;
    if (support?.isLocked(descriptorPath) === true) {
      return 'support';
    }
    if (support?.hasChangesForbidden(descriptorPath) === true) {
      return 'supportChangesForbidden';
    }
    if (project.repositoryService?.isEditRestricted(descriptorPath) === true) {
      return 'repository';
    }
    return undefined;
  }

  private renderHtml(panel: vscode.WebviewPanel, session: MxlEditorSession): void {
    panel.webview.html = this.htmlFactory.renderVueWebviewHtml({
      webview: panel.webview,
      title: this.panelTitle(session),
      entry: 'mxl-editor',
      viewKind: 'mxl-editor',
      initialState: this.buildState(session),
      csp: { allowStyles: true },
    });
  }

  private panelTitle(session: MxlEditorSession): string {
    return `${PANEL_TITLE}: ${session.title}`;
  }

  private buildState(session: MxlEditorSession): MxlEditorStateDto {
    const definition = session.definition;
    const rows = sheetRowsOf(definition);
    const readonly = session.readonlyReason !== undefined;
    const selection = session.selection;
    const selectedRow = selection === null ? undefined : rows.find((row) => row.index === selection.row);
    const rawWidth = selection === null ? undefined : definition.columnWidths?.[String(selection.col)];
    const selectedColumnWidth = rawWidth === undefined ? null : Number(rawWidth);
    const { parameters, details } = collectMxlParameters(definition);
    return {
      sessionId: session.sessionId,
      title: session.title,
      fileName: session.fileName,
      definition,
      readonly,
      ...(session.readonlyReason !== undefined ? { readonlyReason: session.readonlyReason } : {}),
      dirty: !deepEqual(definition, session.savedDefinition),
      canUndo: session.past.length > 0,
      canRedo: session.future.length > 0,
      externalChange: session.externalChange,
      selection,
      propertySections: buildMxlCellPropertySections(definition, selection, readonly),
      areas: buildMxlEditorAreas(definition),
      parameters,
      details,
      rowCount: rows.length,
      columnCount: definition.columns,
      selectedRowHeight: selectedRow?.height ?? null,
      selectedColumnWidth,
    };
  }

  private postState(session: MxlEditorSession): void {
    this.postMessage(session.panel, { type: 'mxlEditorState', state: this.buildState(session) });
  }

  private postStatus(
    panel: vscode.WebviewPanel,
    kind: MxlEditorStatusKind,
    message: string,
    issues?: readonly MxlEditorValidationIssueDto[]
  ): void {
    this.postMessage(panel, {
      type: 'mxlEditorStatus',
      kind,
      message,
      ...(issues !== undefined ? { issues } : {}),
    });
  }

  private postMessage(panel: vscode.WebviewPanel, message: MxlEditorHostMessage): void {
    void panel.webview.postMessage(message);
  }
}

function defaultSelection(definition: MxlDefinition): MxlCellRef | null {
  return sheetRowsOf(definition).length > 0 ? { row: 0, col: 1 } : null;
}

function clampSelection(definition: MxlDefinition, selection: MxlCellRef | null): MxlCellRef | null {
  const rows = sheetRowsOf(definition);
  if (rows.length === 0) {
    return null;
  }
  if (selection === null) {
    return { row: 0, col: 1 };
  }
  return {
    row: Math.min(Math.max(selection.row, 0), rows.length - 1),
    col: Math.min(Math.max(selection.col, 1), definition.columns),
  };
}

function readonlyMessage(reason: ReadonlyReason): string {
  if (reason === 'support') {
    return 'Только чтение: макет на поддержке.';
  }
  if (reason === 'supportChangesForbidden') {
    return 'Только чтение: изменения конфигурации запрещены в настройках поддержки.';
  }
  return 'Только чтение: макет не захвачен в хранилище.';
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
