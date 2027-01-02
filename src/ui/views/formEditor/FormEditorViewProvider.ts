import * as vscode from 'vscode';
import type { RepositoryService } from '../../../infra/repository/RepositoryService';
import { SupportMode, type SupportInfoService } from '../../../infra/support/SupportInfoService';
import {
  FormEditorConflictError,
  FormEditorSession,
  isFormEditorOperation,
  type FormEditorSnapshot,
} from '../../../infra/xml/form';
import { supportLockedReasonOf } from '../../support/supportLockReason';
import { WebviewHtmlFactory } from '../webview/WebviewHtmlFactory';

export interface FormEditorState extends FormEditorSnapshot {
  readonly locked: boolean;
  readonly lockReason?: string;
}

interface FormEditorMessage {
  readonly type: string;
  readonly command?: string;
  readonly payload?: unknown;
}

interface ActiveEditor {
  readonly panel: vscode.WebviewPanel;
  session: FormEditorSession;
}

const LOCKED_WARNING = 'Редактирование формы запрещено текущим состоянием поддержки или хранилища.';

/**
 * Провайдер визуального редактора управляемой формы. XML-модель и мутации —
 * в `infra/xml/form/FormEditorSession`, webview только отображает состояние и
 * отправляет операции.
 */
export class FormEditorViewProvider implements vscode.Disposable {
  static readonly viewType = 'onecdevFormEditor';

  private active: ActiveEditor | undefined;
  private readonly htmlFactory: WebviewHtmlFactory;

  constructor(
    private readonly supportInfoService: Pick<SupportInfoService, 'getSupportMode' | 'hasChangesForbidden'>,
    private readonly repositoryService: Pick<RepositoryService, 'isEditRestricted'>,
    private readonly extensionUri: vscode.Uri,
    private readonly outputChannel: vscode.OutputChannel,
    private readonly afterMutation: (changedFiles: readonly string[]) => void,
  ) {
    this.htmlFactory = new WebviewHtmlFactory(extensionUri);
  }

  show(nodeLabel: string, formPath: string): void {
    const session = new FormEditorSession({ formPath });
    const title = `${nodeLabel} — Форма`;
    if (this.active) {
      this.active.session = session;
      this.active.panel.title = title;
      this.active.panel.reveal(vscode.ViewColumn.Active);
      this.renderHtml(this.active, title);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      FormEditorViewProvider.viewType,
      title,
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist', 'ui')],
      },
    );
    const active: ActiveEditor = { panel, session };
    this.active = active;
    panel.webview.onDidReceiveMessage((message: FormEditorMessage) => {
      void this.handleMessage(active, message);
    });
    panel.onDidDispose(() => {
      if (this.active === active) {
        this.active = undefined;
      }
    });
    this.renderHtml(active, title);
  }

  dispose(): void {
    const active = this.active;
    this.active = undefined;
    active?.panel.dispose();
  }

  private renderHtml(active: ActiveEditor, title: string): void {
    active.panel.webview.html = this.htmlFactory.renderVueWebviewHtml({
      webview: active.panel.webview,
      title,
      entry: 'form-editor',
      viewKind: 'form-editor',
      initialState: this.buildState(active.session),
      csp: { allowStyles: true },
    });
  }

  private buildState(session: FormEditorSession): FormEditorState {
    const snapshot = session.snapshot();
    const lockReason = this.lockReason(session.formPath);
    return {
      ...snapshot,
      locked: lockReason !== undefined,
      ...(lockReason ? { lockReason } : {}),
    };
  }

  private lockReason(formPath: string): string | undefined {
    if (this.supportInfoService.getSupportMode(formPath) === SupportMode.Locked) {
      return supportLockedReasonOf(this.supportInfoService.hasChangesForbidden(formPath));
    }
    if (this.repositoryService.isEditRestricted(formPath)) {
      return 'объект не захвачен в хранилище';
    }
    return undefined;
  }

  private postState(active: ActiveEditor): void {
    void active.panel.webview.postMessage({ type: 'formEditorState', state: this.buildState(active.session) });
  }

  private async handleMessage(active: ActiveEditor, message: FormEditorMessage): Promise<void> {
    if (this.active !== active) {
      return;
    }
    if (message.type !== 'formEditorCommand') {
      return;
    }
    const session = active.session;
    const command = message.command ?? '';
    if (command === 'reload') {
      try {
        session.reload();
        this.postState(active);
      } catch (error) {
        await this.fail('Не удалось перечитать форму', error);
      }
      return;
    }
    const lockReason = this.lockReason(session.formPath);
    if (lockReason !== undefined) {
      void vscode.window.showWarningMessage(`${LOCKED_WARNING} (${lockReason})`);
      return;
    }
    try {
      if (command === 'undo') {
        session.undo();
        this.postState(active);
        return;
      }
      if (command === 'redo') {
        session.redo();
        this.postState(active);
        return;
      }
      if (command === 'discard') {
        session.discard();
        this.postState(active);
        return;
      }
      if (command === 'save') {
        const result = session.save();
        if (result.changedFiles.length > 0) {
          this.afterMutation(result.changedFiles);
        }
        this.postState(active);
        return;
      }
      if (command === 'apply') {
        if (!isFormEditorOperation(message.payload)) {
          await this.fail('Не удалось применить операцию редактора формы', new Error('Некорректная операция.'));
          return;
        }
        session.apply(message.payload);
        this.postState(active);
      }
    } catch (error) {
      this.postState(active);
      if (error instanceof FormEditorConflictError) {
        void vscode.window.showWarningMessage(error.message);
        return;
      }
      await this.fail('Не удалось изменить форму', error);
    }
  }

  private async fail(what: string, error: unknown): Promise<void> {
    const text = `${what}: ${String(error)}`;
    this.outputChannel.appendLine(`[formEditor][error] ${text}`);
    await vscode.window.showErrorMessage(text);
  }
}
