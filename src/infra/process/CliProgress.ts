import type { OperationProgress, ReportProgress } from '../../domain/OperationProgress';

const prefix = '@onecdev-progress ';

export function reportCliProgress(
  event: OperationProgress, argv: readonly string[] = process.argv, output: Pick<NodeJS.WriteStream, 'write'> = process.stdout
): void {
  if (argv.includes('-OnecdevProgress')) {
    output.write(prefix + JSON.stringify(event) + '\n');
  }
}

/** Конфигуратор также пишет в stdout. Не принимаем повреждённую строку за событие. */
export function consumeCliProgress(line: string, report?: ReportProgress): boolean {
  if (!report || !line.startsWith(prefix)) { return false; }
  let event: OperationProgress | null;
  try {
    event = JSON.parse(line.slice(prefix.length)) as OperationProgress | null;
  } catch {
    return false;
  }
  if (typeof event?.operation !== 'string' || typeof event.phase !== 'string' ||
      !Number.isInteger(event.step) || !Number.isInteger(event.steps)) { return false; }
  report(event);
  return true;
}
