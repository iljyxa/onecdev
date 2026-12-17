import * as vscode from 'vscode';

/** Процесс стартует сразу. Кнопка отмены живёт ровно до выхода процесса. */
export async function withDelayedCancellation<T>(
  title: string,
  run: (token: vscode.CancellationToken) => Promise<T>
): Promise<T> {
  const source = new vscode.CancellationTokenSource();
  const task = Promise.resolve().then(() => run(source.token));
  const timer = setTimeout(() => {
    void vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title,
      cancellable: true,
    }, async (_, token) => {
      const listener = token.onCancellationRequested(() => source.cancel());
      try {
        // Результат и ошибку обрабатывает вызывающий код, а не уведомление.
        await task.then(() => undefined, () => undefined);
      } finally {
        listener.dispose();
      }
    });
  }, 300);
  try {
    return await task;
  } finally {
    clearTimeout(timer);
    source.dispose();
  }
}
