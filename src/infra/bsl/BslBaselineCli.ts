import { runProcess } from '../process/ProcessRunner';

export interface BslBaselineBinaryInfo {
  readonly execPath: string;
  readonly custom: boolean;
  readonly installedVersion: string | undefined;
}

export interface BslBaselineCliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type BslBaselineCliRunner = (
  execPath: string,
  args: readonly string[],
  cwd: string
) => Promise<BslBaselineCliResult>;

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseCliResult(result: BslBaselineCliResult, action: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout.trim());
  } catch {
    throw new Error(
      `bsl-analyzer diagnostics baseline ${action} завершилась с ошибкой `
      + `(код ${String(result.code)}): ${cliErrorMessage(result)}`
    );
  }
  if (!isPlainRecord(parsed)) {
    throw new Error(
      `bsl-analyzer diagnostics baseline ${action} вернула неожиданный JSON `
      + `(код ${String(result.code)}): ${cliErrorMessage(result)}`
    );
  }
  return parsed;
}

export function cliErrorMessage(result: BslBaselineCliResult): string {
  const lines = result.stderr.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  const errorLine = lines.find((line) => line.startsWith('Error:')) ?? lines[0];
  if (!errorLine) {
    return `код выхода ${String(result.code)}`;
  }
  return errorLine.replace(/^Error:\s*/, '');
}

export async function defaultRunCli(
  execPath: string,
  args: readonly string[],
  cwd: string
): Promise<BslBaselineCliResult> {
  const result = await runProcess({
    command: execPath,
    args: [...args],
    cwd,
    timeoutMs: 120_000,
  });
  return { code: result.exitCode, stdout: result.lastStdout, stderr: result.lastStderr };
}
