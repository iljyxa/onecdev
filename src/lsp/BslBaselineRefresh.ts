/**
 * Протокольное обновление диагностик после атомарной записи baseline.
 *
 * bsl-analyzer перечитывает baseline перед обработкой любого LSP-сообщения, но не
 * чаще раза в 250 мс (`FLOOR` в `refresh_diagnostics_baseline` проверяет
 * `diagnostics_baseline_checked_at`, обновляемый любым пробуждением event loop).
 * Поэтому одного запроса недостаточно: первый запрос может попасть в окно после
 * предыдущего пробуждения. Несколько лёгких запросов с интервалом больше 250 мс
 * перекрывают это окно; native watcher может перепубликовать диагностики раньше.
 */
export const BSL_BASELINE_REFRESH_ATTEMPTS = 3;
export const BSL_BASELINE_REFRESH_INTERVAL_MS = 300;

export interface BaselineRefreshSender {
  sendDocumentSymbol(documentUri: string): Promise<void>;
}

export interface BaselineRefreshOptions {
  readonly attempts?: number;
  readonly intervalMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly isCancelled?: () => boolean;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function refreshBaselineDiagnostics(
  sender: BaselineRefreshSender,
  documentUri: string,
  options: BaselineRefreshOptions = {}
): Promise<void> {
  const attempts = options.attempts ?? BSL_BASELINE_REFRESH_ATTEMPTS;
  const intervalMs = options.intervalMs ?? BSL_BASELINE_REFRESH_INTERVAL_MS;
  const sleep = options.sleep ?? defaultSleep;
  let succeeded = 0;
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) {
      await sleep(intervalMs);
    }
    if (options.isCancelled?.()) {
      return;
    }
    try {
      await sender.sendDocumentSymbol(documentUri);
      succeeded++;
    } catch (error) {
      lastError = error;
    }
  }
  if (succeeded === 0) {
    throw lastError;
  }
}
