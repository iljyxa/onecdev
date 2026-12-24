import * as path from 'path';
import * as vscode from 'vscode';

/**
 * Левая сторона diff «текущий файл ↔ версия хранилища»: содержимое эталонной
 * версии задаёт команда сравнения, а URI кодирует ключ записи в памяти
 * провайдера. Схема отдельная от `onec-git`, чтобы не смешивать источники.
 */
export const ONEC_REPOSITORY_SCHEME = 'onec-repository';

export class OnecRepositoryContentProvider implements vscode.TextDocumentContentProvider {
  private readonly contents = new Map<string, string>();
  private sequence = 0;

  provideTextDocumentContent(uri: vscode.Uri): string {
    const key = new URLSearchParams(uri.query).get('key') ?? '';
    return this.contents.get(key) ?? '';
  }

  release(uri: vscode.Uri): void {
    if (uri.scheme === ONEC_REPOSITORY_SCHEME) {
      const key = new URLSearchParams(uri.query).get('key') ?? '';
      this.contents.delete(key);
    }
  }

  /** Запоминает эталонную версию и возвращает URI для её левой стороны diff. */
  store(filePath: string, content: string): vscode.Uri {
    this.sequence += 1;
    const key = String(this.sequence);
    this.contents.set(key, content);
    const query = new URLSearchParams({ key }).toString();
    return vscode.Uri.from({ scheme: ONEC_REPOSITORY_SCHEME, path: `/${path.basename(filePath)}`, query });
  }
}
