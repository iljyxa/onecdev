import * as vscode from 'vscode';
import type { RepositoryService } from '../../infra/repository/RepositoryService';
import type { SupportInfoService } from '../../infra/support/SupportInfoService';

/**
 * Переводит file:// BSL-файлы в readonly, если редактирование запрещено
 * поддержкой или объект не захвачен в хранилище.
 * Несохранённый документ (например, буфер, восстановленный hot exit после перезапуска)
 * не переводится: readonly сессии запрещает сохранение. Guard сообщает о нём событием
 * `onDidSkipDirty`, и переход откладывается до сохранения или отката правок.
 */
export class BslReadonlyGuard {
  // Отслеживает документы, для которых readonly-статус уже применён в этой
  // сессии, — синхронный путь и fallback-watcher в `register()` теоретически
  // могут пересечься для одного и того же документа (например, при split-editor:
  // документ становится видимым сразу в нескольких группах). `WeakSet` по
  // идентичности `TextDocument`: при реальном закрытии и повторном открытии
  // файла VS Code создаёт новый объект документа — трекинг для него сбрасывается
  // сам собой, readonly-статус применится заново (это корректно и нужно).
  private readonly appliedTo = new WeakSet<vscode.TextDocument>();
  private readonly skipDirtyEmitter = new vscode.EventEmitter<vscode.TextDocument>();
  private readonly fallbackWatchers = new Set<vscode.Disposable>();
  private disposed = false;
  /** Документ требует readonly, но не переведён из-за несохранённых правок. */
  readonly onDidSkipDirty = this.skipDirtyEmitter.event;

  constructor(
    private readonly supportService: SupportInfoService,
    private readonly repositoryService: RepositoryService,
    private readonly log: vscode.OutputChannel
  ) {}

  /** Подписывается на открытия BSL-файлов и помечает редактор readonly в текущей сессии. */
  register(): vscode.Disposable {
    this.disposed = false;
    const open = vscode.workspace.onDidOpenTextDocument(async (doc) => {
      if (this.disposed) {
        return;
      }
      if (doc.uri.scheme !== 'file') {
        return;
      }
      if (!doc.fileName.toLowerCase().endsWith('.bsl')) {
        return;
      }

      const supportLocked = this.supportService.isLocked(doc.fileName);
      const repositoryLocked = this.repositoryService.isEditRestricted(doc.fileName);
      if (!supportLocked && !repositoryLocked) {
        return;
      }

      this.log.appendLine(`[readonly] Блокировка file:// BSL: ${vscode.workspace.asRelativePath(doc.uri)}`);

      // Типичный случай: к моменту открытия редактор уже видим. Ставим readonly
      // синхронно, не дожидаясь события смены видимых редакторов.
      const visibleEditor = vscode.window.visibleTextEditors.find(
        (item) => item.document.uri.toString() === doc.uri.toString()
      );
      if (visibleEditor) {
        await this.applyReadonly(visibleEditor);
        return;
      }

      // Запасной путь: редактор может стать видимым позже (например, открытие в фоне).
      let cleanup: () => void = () => undefined;
      const watcher = vscode.window.onDidChangeVisibleTextEditors(async (editors) => {
        const editor = editors.find((item) => item.document.uri.toString() === doc.uri.toString());
        if (!editor) {
          return;
        }

        cleanup();
        await this.applyReadonly(editor);
      });
      const timer = setTimeout(cleanup, 5_000);
      const fallback = { dispose: () => { watcher.dispose(); clearTimeout(timer); } };
      cleanup = () => {
        fallback.dispose();
        this.fallbackWatchers.delete(fallback);
      };
      this.fallbackWatchers.add(fallback);
    });
    return vscode.Disposable.from(
      open,
      this.skipDirtyEmitter,
      { dispose: () => {
        this.disposed = true;
        for (const fallback of [...this.fallbackWatchers]) {
          fallback.dispose();
          this.fallbackWatchers.delete(fallback);
        }
      } }
    );
  }

  /**
   * Забывает, что readonly уже применён к документу: после захвата файл стал
   * редактируемым, и после отмены захвата его нужно снова пометить readonly.
   */
  forget(uri: vscode.Uri): void {
    const key = uri.toString();
    const document = vscode.workspace.textDocuments.find((item) => item.uri.toString() === key);
    if (document) {
      this.appliedTo.delete(document);
    }
  }

  /** Делает указанный видимый редактор readonly в текущей сессии. */
  private isDisposed(): boolean {
    return this.disposed;
  }

  private async applyReadonly(editor: vscode.TextEditor): Promise<void> {
    if (this.disposed || this.appliedTo.has(editor.document)) {
      return;
    }
    // Признак проверяется в момент применения, а не при открытии: к этому моменту
    // восстановленный буфер уже получил свои правки. В `appliedTo` документ не попадает:
    // readonly для него ещё не применён, и следующий вызов после отката должен его применить.
    if (editor.document.isDirty) {
      this.log.appendLine(`[readonly] Только чтение отложено до сохранения правок: ${vscode.workspace.asRelativePath(editor.document.uri)}`);
      this.skipDirtyEmitter.fire(editor.document);
      return;
    }
    this.appliedTo.add(editor.document);

    // `preserveFocus: true` — редактор становится активным (это всё, что нужно
    // команде ниже: она применяется к `window.activeTextEditor`), но фокус
    // клавиатуры не отбирается у текущего фокуса (например, у webview-панели
    // навигатора с открытым контекстным меню). До этой правки `false` безусловно
    // перехватывал фокус на каждое (пере)применение readonly-статуса, включая
    // фоновые срабатывания через `onDidChangeVisibleTextEditors` — см. issue #4.
    await vscode.window.showTextDocument(editor.document, {
      viewColumn: editor.viewColumn,
      preserveFocus: true,
    });
    if (this.isDisposed()) {
      return;
    }
    await vscode.commands.executeCommand('workbench.action.files.setActiveEditorReadonlyInSession');
  }
}
