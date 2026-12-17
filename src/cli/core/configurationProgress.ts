import type { OperationProgress } from '../../domain/OperationProgress';
import { reportCliProgress } from '../../infra/process/CliProgress';
import { buildHashSnapshot } from './hashCache';

/** При больших выгрузках stdout не должен заполняться сообщениями по каждому файлу. */
export function buildCliHashSnapshot(scope: string, dir: string, event: OperationProgress): ReturnType<typeof buildHashSnapshot> {
  reportCliProgress(event);
  let next = 0;
  let last = 0;
  let done = 0;
  const snapshot = buildHashSnapshot(scope, dir, count => {
    done = count;
    const now = Date.now();
    if (now >= next) {
      next = now + 100;
      last = done;
      reportCliProgress({ ...event, files: { done } });
    }
  });
  if (last !== done) { reportCliProgress({ ...event, files: { done } }); }
  return snapshot;
}
