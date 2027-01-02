import * as path from 'path';
import * as vscode from 'vscode';
import { mapPlatformObjectPathToRelativeFile, type PlatformCheckDiagnostic } from '../../infra/platform';

export const PLATFORM_DIAGNOSTICS_COLLECTION = 'onecdev-platform-check';
export const PLATFORM_DIAGNOSTICS_SOURCE = '1С: платформа';

/**
 * Публикация диагностик платформы в отдельную коллекцию VS Code, не смешивая
 * их с диагностиками `bsl-analyzer`. Коллекция принадлежит окну и сбрасывается
 * перед каждым запуском, поэтому устаревшие проблемы не остаются в панели.
 */
export class PlatformDiagnosticsPublisher implements vscode.Disposable {
  private readonly collection: vscode.DiagnosticCollection;

  constructor(collection?: vscode.DiagnosticCollection) {
    this.collection = collection ?? vscode.languages.createDiagnosticCollection(PLATFORM_DIAGNOSTICS_COLLECTION);
  }

  clear(): void {
    this.collection.clear();
  }

  publish(configRoot: string, diagnostics: readonly PlatformCheckDiagnostic[]): void {
    this.collection.clear();
    const byFile = new Map<string, vscode.Diagnostic[]>();
    for (const item of diagnostics) {
      const relativePath = item.relativePath ?? mapPlatformObjectPathToRelativeFile(item.objectPath);
      const filePath = path.join(configRoot, relativePath ?? 'Configuration.xml');
      const line = Math.max(0, (item.line ?? 1) - 1);
      const column = Math.max(0, (item.column ?? 1) - 1);
      const range = new vscode.Range(line, column, line, column + 1);
      const message = relativePath
        ? formatDiagnosticMessage(item)
        : `${item.objectPath}: ${formatDiagnosticMessage(item)}`;
      const diagnostic = new vscode.Diagnostic(
        range,
        message,
        item.severity === 'warning'
          ? vscode.DiagnosticSeverity.Warning
          : vscode.DiagnosticSeverity.Error
      );
      diagnostic.source = PLATFORM_DIAGNOSTICS_SOURCE;
      diagnostic.code = item.checkScope ?? item.objectPath;
      const list = byFile.get(filePath) ?? [];
      list.push(diagnostic);
      byFile.set(filePath, list);
    }
    for (const [filePath, items] of byFile) {
      this.collection.set(vscode.Uri.file(filePath), items);
    }
  }

  dispose(): void {
    this.collection.dispose();
  }
}

function formatDiagnosticMessage(item: PlatformCheckDiagnostic): string {
  return item.snippet ? `${item.message}\n${item.snippet}` : item.message;
}
