import * as vscode from 'vscode';
import { WebviewHtmlFactory } from '../webview/WebviewHtmlFactory';
import {
  buildFinalFormatString,
  buildFormatStringState,
  createInitialFormatStringPanel,
  isValidFormatStringForm,
  normalizeFormatStringForm,
} from './formatStringDto';
import type {
  FormatStringPanelRequest,
  FormatStringPanelSession,
} from './formatStringTypes';

interface ActiveFormatStringPanel {
  readonly panel: vscode.WebviewPanel;
  readonly session: FormatStringPanelSession;
  readonly resolve: (value: string | undefined) => void;
}

/**
 * Панель визуального конструктора форматной строки 1С.
 * Возвращает итоговую строку при подтверждении или `undefined` при отмене/закрытии.
 */
export class FormatStringViewProvider implements vscode.Disposable {
  static readonly viewType = 'onecdevFormatStringPanel';

  private active: ActiveFormatStringPanel | undefined;
  private readonly htmlFactory: WebviewHtmlFactory;

  constructor(private readonly extensionUri: vscode.Uri) {
    this.htmlFactory = new WebviewHtmlFactory(extensionUri);
  }

  show(request: FormatStringPanelRequest): Promise<string | undefined> {
    const rendered = createInitialFormatStringPanel(request);
    this.dispose();
    const panel = vscode.window.createWebviewPanel(
      FormatStringViewProvider.viewType,
      request.title,
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist', 'ui')],
    };
    return new Promise((resolve) => {
      const active: ActiveFormatStringPanel = { panel, session: rendered.session, resolve };
      this.active = active;
      panel.webview.onDidReceiveMessage((message: unknown) => this.handleMessage(active, message));
      panel.onDidDispose(() => {
        if (this.active === active) {
          this.active = undefined;
          active.resolve(undefined);
        }
      });
      this.renderHtml(panel, request.title, rendered.state);
    });
  }

  dispose(): void {
    if (this.active) {
      this.close(this.active, undefined);
    }
  }

  private close(active: ActiveFormatStringPanel, value: string | undefined): void {
    this.active = undefined;
    active.resolve(value);
    active.panel.dispose();
  }

  private renderHtml(panel: vscode.WebviewPanel, title: string, state: ReturnType<typeof buildFormatStringState>): void {
    panel.webview.html = this.htmlFactory.renderVueWebviewHtml({
      webview: panel.webview,
      title,
      entry: 'format-string',
      viewKind: 'format-string',
      initialState: state,
      csp: { allowStyles: true },
    });
  }

  private handleMessage(active: ActiveFormatStringPanel, message: unknown): void {
    if (this.active !== active || typeof message !== 'object' || message === null) {
      return;
    }
    const type = (message as { type?: unknown }).type;
    const { panel, session } = active;
    if (type === 'cancel') {
      this.close(active, undefined);
      return;
    }
    if (type !== 'preview' && type !== 'apply') {
      return;
    }
    const rawForm = (message as { form?: unknown }).form;
    if (!isValidFormatStringForm(rawForm)) {
      if (type === 'apply') {
        this.close(active, undefined);
      }
      return;
    }
    const form = normalizeFormatStringForm(rawForm);
    if (type === 'preview') {
      const state = buildFormatStringState(session, form);
      void panel.webview.postMessage({ type: 'state', state });
      return;
    }
    this.close(active, buildFinalFormatString(session, form));
  }
}
