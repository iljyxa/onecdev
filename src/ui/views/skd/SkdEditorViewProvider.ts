import * as fs from 'fs';
import * as vscode from 'vscode';
import {
  parseSkdEditorUiMessage,
  type SkdEditorStateDto,
  type SkdEditorStatusDto,
} from '../../../domain/skd/SkdEditorProtocol';
import type { SkdEditOperation, DataCompositionSchemaService } from '../../../infra/xml/DataCompositionSchemaService';
import { hasRealChange } from '../../../infra/xml/XmlUtils';
import { parseSkdEditorModel } from '../../../infra/xml/dcs/editorModel';
import { SupportMode, type SupportInfoService } from '../../../infra/support/SupportInfoService';
import type { RepositoryService } from '../../../infra/repository/RepositoryService';
import { WebviewHtmlFactory } from '../webview/WebviewHtmlFactory';

interface SkdEditorSession {
  readonly sessionId: number;
  readonly nodeLabel: string;
  readonly templatePath: string;
  baseXml: string;
  xml: string;
  readonly undo: string[];
  readonly redo: string[];
  status: SkdEditorStatusDto | null;
}

/**
 * Панель визуального редактора СКД: держит рабочую копию XML и историю undo/redo
 * в host, применяет правки через DataCompositionSchemaService и пишет файл только
 * по явной команде сохранения после валидации.
 */
export class SkdEditorViewProvider implements vscode.Disposable {
  static readonly viewType = 'onecdevSkdEditor';

  private panel: vscode.WebviewPanel | undefined;
  private session: SkdEditorSession | undefined;
  private nextSessionId = 1;
  private readonly htmlFactory: WebviewHtmlFactory;

  constructor(
    private readonly schemaService: DataCompositionSchemaService,
    private readonly supportInfoService: Pick<SupportInfoService, 'getSupportMode'>,
    private readonly repositoryService: Pick<RepositoryService, 'isEditRestricted'>,
    private readonly extensionUri: vscode.Uri,
    private readonly afterMutation: (changedFiles: readonly string[]) => void
  ) {
    this.htmlFactory = new WebviewHtmlFactory(extensionUri);
  }

  show(nodeLabel: string, templatePath: string): void {
    let loaded: { templatePath: string; xml: string };
    try {
      loaded = this.schemaService.readXml(templatePath);
    } catch (error) {
      void vscode.window.showWarningMessage(`Не удалось открыть СКД: ${String(error)}`);
      return;
    }
    const session: SkdEditorSession = {
      sessionId: this.nextSessionId++,
      nodeLabel,
      templatePath: loaded.templatePath,
      baseXml: loaded.xml,
      xml: loaded.xml,
      undo: [],
      redo: [],
      status: null,
    };
    this.session = session;
    const existing = this.panel;
    if (existing) {
      existing.title = this.buildTitle(nodeLabel);
      existing.reveal(vscode.ViewColumn.Active);
      this.renderHtml(existing, session);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      SkdEditorViewProvider.viewType,
      this.buildTitle(nodeLabel),
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist', 'ui')],
    };
    this.panel = panel;
    panel.webview.onDidReceiveMessage((raw: unknown) => this.handleMessage(panel, raw));
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.session = undefined;
    });
    this.renderHtml(panel, session);
  }

  dispose(): void {
    this.panel?.dispose();
    this.panel = undefined;
    this.session = undefined;
  }

  private buildTitle(nodeLabel: string): string {
    return `${nodeLabel} — СКД`;
  }

  private renderHtml(panel: vscode.WebviewPanel, session: SkdEditorSession): void {
    panel.webview.html = this.htmlFactory.renderVueWebviewHtml({
      webview: panel.webview,
      title: this.buildTitle(session.nodeLabel),
      entry: 'skd-editor',
      viewKind: 'skd-editor',
      initialState: this.buildState(session),
      csp: { allowStyles: true },
    });
  }

  private postState(panel: vscode.WebviewPanel, session: SkdEditorSession): void {
    void panel.webview.postMessage({ type: 'state', state: this.buildState(session) });
  }

  private readonlyReason(templatePath: string): string | null {
    if (this.supportInfoService.getSupportMode(templatePath) === SupportMode.Locked) {
      return 'Файл заблокирован поддержкой.';
    }
    if (this.repositoryService.isEditRestricted(templatePath)) {
      return 'Файл заблокирован хранилищем.';
    }
    return null;
  }

  private isExternalChanged(session: SkdEditorSession): boolean {
    if (!fs.existsSync(session.templatePath)) {
      return true;
    }
    return hasRealChange(session.baseXml, fs.readFileSync(session.templatePath, 'utf-8'));
  }

  private buildState(session: SkdEditorSession): SkdEditorStateDto {
    const model = parseSkdEditorModel(session.xml);
    const validation = this.schemaService.validateXmlContent({
      templatePath: session.templatePath,
      xml: session.xml,
      maxErrors: 50,
    });
    const readonlyReason = this.readonlyReason(session.templatePath);
    const readonly = readonlyReason !== null;
    const externalChanged = this.isExternalChanged(session);
    const dirty = hasRealChange(session.baseXml, session.xml);
    const saveBlockedReason = readonly
      ? readonlyReason
      : externalChanged
        ? 'Файл изменён на диске — перезагрузите его перед сохранением.'
        : validation.errors > 0
          ? 'Схема содержит ошибки — исправьте их перед сохранением.'
          : !dirty
            ? 'Нет изменений для сохранения.'
            : null;
    return {
      sessionId: session.sessionId,
      templatePath: session.templatePath,
      title: this.buildTitle(session.nodeLabel),
      readonly,
      readonlyReason,
      dirty,
      canUndo: session.undo.length > 0,
      canRedo: session.redo.length > 0,
      externalChanged,
      canSave: saveBlockedReason === null,
      saveBlockedReason,
      model,
      issues: validation.issues,
      errorCount: validation.errors,
      warningCount: validation.warnings,
      status: session.status,
    };
  }

  private handleMessage(panel: vscode.WebviewPanel, raw: unknown): void {
    const session = this.session;
    if (!session) {
      return;
    }
    const message = parseSkdEditorUiMessage(raw);
    if (message === undefined) {
      session.status = { kind: 'error', message: 'Некорректное сообщение визуального редактора — изменение не применено.' };
      this.postState(panel, session);
      return;
    }
    if (message.type === 'ready') {
      this.postState(panel, session);
      return;
    }
    if (message.sessionId !== session.sessionId) {
      return;
    }
    switch (message.type) {
      case 'applyEdit':
        this.applyEdit(panel, session, message);
        return;
      case 'undo': {
        const previous = session.undo.pop();
        if (previous !== undefined) {
          session.redo.push(session.xml);
          session.xml = previous;
          session.status = { kind: 'idle', message: 'Правка отменена.' };
        }
        this.postState(panel, session);
        return;
      }
      case 'redo': {
        const next = session.redo.pop();
        if (next !== undefined) {
          session.undo.push(session.xml);
          session.xml = next;
          session.status = { kind: 'idle', message: 'Правка повторена.' };
        }
        this.postState(panel, session);
        return;
      }
      case 'save':
        this.save(panel, session);
        return;
      case 'revert':
        this.revert(panel, session);
        return;
    }
  }

  private applyEdit(
    panel: vscode.WebviewPanel,
    session: SkdEditorSession,
    message: Extract<NonNullable<ReturnType<typeof parseSkdEditorUiMessage>>, { readonly type: 'applyEdit' }>
  ): void {
    const readOnly = this.readonlyReason(session.templatePath);
    if (readOnly !== null) {
      session.status = { kind: 'error', message: 'Редактирование запрещено: файл доступен только для чтения.' };
      this.postState(panel, session);
      return;
    }
    try {
      const result = this.schemaService.applyEditToXml(session.xml, {
        templatePath: session.templatePath,
        operation: message.operation as SkdEditOperation,
        value: message.value,
        ...(message.dataSet === undefined ? {} : { dataSet: message.dataSet }),
        ...(message.variant === undefined ? {} : { variant: message.variant }),
        ...(message.index === undefined ? {} : { index: message.index }),
      });
      if (result.changed) {
        session.undo.push(session.xml);
        session.redo.splice(0);
        session.xml = result.xml;
        session.status = {
          kind: result.warnings.length > 0 ? 'warning' : 'success',
          message: result.warnings.length > 0 ? result.warnings.join(' ') : result.lines.join('; '),
        };
      } else {
        session.status = {
          kind: result.warnings.length > 0 ? 'warning' : 'idle',
          message: result.warnings.length > 0 ? result.warnings.join(' ') : 'Изменений нет.',
        };
      }
    } catch (error) {
      session.status = {
        kind: 'error',
        message: `Не удалось применить правку: ${String(error)}`,
      };
    }
    this.postState(panel, session);
  }

  private save(panel: vscode.WebviewPanel, session: SkdEditorSession): void {
    if (this.readonlyReason(session.templatePath) !== null) {
      session.status = { kind: 'error', message: 'Сохранение запрещено: файл доступен только для чтения.' };
      this.postState(panel, session);
      return;
    }
    const result = this.schemaService.saveXml({
      templatePath: session.templatePath,
      originalXml: session.baseXml,
      xml: session.xml,
    });
    if (result.written) {
      const saved = fs.readFileSync(result.templatePath, 'utf-8');
      session.baseXml = saved;
      session.xml = saved;
      this.afterMutation(result.changedFiles);
      session.status = { kind: 'success', message: 'Схема сохранена и провалидирована.' };
    } else if (result.reason === 'invalid') {
      session.status = { kind: 'error', message: 'Схема содержит ошибки — сохранение отменено.' };
    } else if (result.reason === 'external-change') {
      session.status = { kind: 'error', message: 'Файл изменён на диске — сохранение отменено.' };
    } else {
      session.status = { kind: 'idle', message: 'Изменений нет — файл не перезаписан.' };
    }
    this.postState(panel, session);
  }

  private revert(panel: vscode.WebviewPanel, session: SkdEditorSession): void {
    if (!fs.existsSync(session.templatePath)) {
      session.status = { kind: 'error', message: 'Файл СКД не найден на диске.' };
      this.postState(panel, session);
      return;
    }
    const loaded = this.schemaService.readXml(session.templatePath);
    session.baseXml = loaded.xml;
    session.xml = loaded.xml;
    session.undo.splice(0);
    session.redo.splice(0);
    session.status = { kind: 'success', message: 'Схема перезагружена с диска.' };
    this.postState(panel, session);
  }
}
