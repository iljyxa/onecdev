import * as path from 'path';

export type RepositoryReportFormat = 'txt' | 'mxl';

export function resolveRepositoryDumpPath(workspaceRoot: string, displayName: string): string {
  return path.join(workspaceRoot, '.onecdev', `${sanitizeFileName(displayName)}.cf`);
}

export function resolveRepositoryReportPath(
  workspaceRoot: string,
  displayName: string,
  format: RepositoryReportFormat
): string {
  return path.join(workspaceRoot, '.onecdev', `repository-report-${sanitizeFileName(displayName)}.${format}`);
}

function sanitizeFileName(value: string): string {
  return value.replace(/[\\/:*?"<>|]/g, '_');
}
