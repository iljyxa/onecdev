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
  session: FormatStringPanelSession;
}

/**
 * Панель визуального конструктора форматной строки 1С.
 * Возвращает итоговую строку при подтверждении или `undefined` при отмене/закрытии.
 */
export class FormatStringViewProvider implements vscode.Disposable {
  static readonly viewType = 'onecdevFormatStringPanel';

  private active: ActiveFormatStringPanel | undefined;
  private resolvePromise: ((value: string | undefined) => void) | undefined;
  private readonly htmlFactory: WebviewHtmlFactory;

  constructor(private readonly extensionUri: vscode.Uri) {
    this.htmlFactory = new WebviewHtmlFactory(extensionUri);
  }

  show(request: FormatStringPanelRequest): Promise<string | undefined> {
    const rendered = createInitialFormatStringPanel(request);
    if (this.active) {
      const current = this.active;
      this.settle(undefined);
      current.session = rendered.session;
      this.renderHtml(current.panel, request.title, rendered.state);
      current.panel.reveal(vscode.ViewColumn.Active);
      return this.waitForResult();
    }

    const panel = vscode.window.createWebviewPanel(
      FormatStringViewProvider.viewType,
      request.title,
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: false }
    );
    this.active = { panel, session: rendered.session };
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist', 'ui')],
    };
    this.renderHtml(panel, request.title, rendered.state);

    panel.webview.onDidReceiveMessage((message: unknown) => {
      this.handleMessage(message);
    });
    panel.onDidDispose(() => {
      this.settle(undefined);
      this.active = undefined;
    });

    return this.waitForResult();
  }

  dispose(): void {
    if (this.active) {
      this.active.panel.dispose();
    }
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

  private waitForResult(): Promise<string | undefined> {
    return new Promise((resolve) => {
      this.resolvePromise = resolve;
    });
  }

  private settle(value: string | undefined): void {
    const resolve = this.resolvePromise;
    this.resolvePromise = undefined;
    if (resolve) {
      resolve(value);
    }
  }

  private handleMessage(message: unknown): void {
    if (typeof message !== 'object' || message === null) {
      return;
    }
    const type = (message as { type?: unknown }).type;
    const active = this.active;
    if (!active) {
      return;
    }
    const { panel, session } = active;
    if (type === 'cancel') {
      this.settle(undefined);
      panel.dispose();
      return;
    }
    if (type !== 'preview' && type !== 'apply') {
      return;
    }
    const rawForm = (message as { form?: unknown }).form;
    if (!isValidFormatStringForm(rawForm)) {
      if (type === 'apply') {
        this.settle(undefined);
        panel.dispose();
      }
      return;
    }
    const form = normalizeFormatStringForm(rawForm);
    if (type === 'preview') {
      const state = buildFormatStringState(session, form);
      void panel.webview.postMessage({ type: 'state', state });
      return;
    }
    this.settle(buildFinalFormatString(session, form));
    panel.dispose();
  }
}
