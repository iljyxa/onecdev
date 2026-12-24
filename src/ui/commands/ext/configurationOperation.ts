import * as vscode from 'vscode';
import type { CommandServices } from '../_shared';
import type { ConfigurationImportHooks } from './ExtensionCommandRunner';
import type { ProgressCount, ReportProgress } from '../../../domain/OperationProgress';
import { importPhase, uploadPhase } from '../../../domain/ConfigurationProgress';
import { startOperationProgress } from '../operationProgress';
import { notifyConfigurationOperationBusy } from './configurationOperationBusy';
import { type ConfigurationCommandOutcome, configurationErrorMessage, failedOutcome } from './configurationCommandOutcome';

export interface StandaloneServerGuardOutcome {
  readonly ok: boolean;
  readonly warnings: readonly string[];
  readonly errors: readonly string[];
}

export type StandaloneServerOperationResult =
  | boolean
  | { readonly ok: boolean; readonly restartServer: boolean };

export async function runWithStandaloneServerStopped(
  services: CommandServices,
  operationTitle: string,
  operation: () => Promise<StandaloneServerOperationResult>,
  report: ReportProgress,
  onNotice?: (level: 'warning' | 'error', message: string) => void
): Promise<StandaloneServerGuardOutcome> {
  const warnings: string[] = [];
  const errors: string[] = [];
  const notice = (level: 'warning' | 'error', message: string): void => {
    if (level === 'warning') {
      warnings.push(message);
    } else {
      errors.push(message);
    }
    if (onNotice) {
      onNotice(level, message);
    } else if (level === 'warning') {
      void vscode.window.showWarningMessage(message);
    } else {
      void vscode.window.showErrorMessage(message);
    }
  };
  const status = await services.standaloneServerService.refreshHealth();
  const shouldRestart = status.configured && (
    status.state === 'running' || status.state === 'unresponsive'
  );

  services.outputChannel.appendLine(
    `[standalone] Перед операцией "${operationTitle}": state=${status.state}, pid=${String(status.pid ?? '-')}, restart=${shouldRestart ? 'yes' : 'no'}`
  );

  if (!shouldRestart) {
    const result = await operation();
    return { ok: typeof result === 'boolean' ? result : result.ok, warnings, errors };
  }

  services.outputChannel.appendLine(`[standalone] Перед операцией "${operationTitle}" автономный сервер будет остановлен.`);
  report({ operation: operationTitle, step: 1, steps: 1, phase: 'остановка автономного сервера' });
  await services.standaloneServerService.stop();
  services.refreshActionsView();

  let ok = false;
  let restartServer = false;
  try {
    const result = await operation();
    ok = typeof result === 'boolean' ? result : result.ok;
    restartServer = typeof result === 'boolean' ? result : result.restartServer;
    services.outputChannel.appendLine(
      `[standalone] Операция "${operationTitle}" вернула: ${String(ok)}${restartServer && !ok ? ' (требуется решение)' : ''}`
    );
  } finally {
    if (restartServer) {
      const operationLabel = ok ? 'выполнена' : 'ожидает решения';
      services.outputChannel.appendLine(
        `[standalone] Операция "${operationTitle}" ${operationLabel}, запускаю автономный сервер.`
      );
      report({ operation: operationTitle, step: 1, steps: 1, phase: 'запуск автономного сервера' });
      try {
        const restartedStatus = await services.standaloneServerService.start();
        services.outputChannel.appendLine(
          `[standalone] После операции "${operationTitle}": state=${restartedStatus.state}, pid=${String(restartedStatus.pid ?? '-')}, url=${restartedStatus.url ?? '-'}`
        );
        if (restartedStatus.state !== 'running') {
          notice(
            'warning',
            `Операция "${operationTitle}" ${operationLabel}, но автономный сервер не перешёл в состояние "запущен": ${restartedStatus.message}`
          );
        }
      } catch (error) {
        const message = configurationErrorMessage(error);
        services.outputChannel.appendLine(`[standalone][error] Не удалось запустить сервер после операции "${operationTitle}": ${message}`);
        notice('error', `Операция "${operationTitle}" ${operationLabel}, но автономный сервер не запустился.\n${message}`);
      } finally {
        services.refreshActionsView();
      }
    } else {
      services.outputChannel.appendLine(`[standalone] Операция "${operationTitle}" завершилась неуспешно, автономный сервер не запускается.`);
      services.refreshActionsView();
    }
  }
  return { ok, warnings, errors };
}

export function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export function showConfigurationCommandError(
  title: string,
  error: unknown,
  services: CommandServices,
  onMessage?: (message: string) => void
): void {
  const message = configurationErrorMessage(error);
  services.outputChannel.appendLine(`[actions][error] ${title} ${message}`);
  if (onMessage) {
    onMessage(`${title}\n${message}`);
    return;
  }
  void vscode.window.showErrorMessage(`${title}\n${message}`, 'Открыть журнал').then((action) => {
    if (action === 'Открыть журнал') {
      services.outputChannel.show(true);
    }
  });
}

export function configurationHooks(
  services: CommandServices,
  report: ReportProgress,
  operation: string,
  target?: string,
  targets?: ProgressCount,
  interaction: Partial<Pick<
    ConfigurationImportHooks,
    'silent' | 'onWarning' | 'onFailureReason' | 'onDecisionRequired' | 'confirmFullSyncFallback' | 'confirmAgentQuestions'
  >> = {}
): ConfigurationImportHooks {
  return {
    ...interaction,
    onProgress: event => report({ ...event, operation, target, targets }),
    beforeProjectFilesChanged: files => services.suppressConfigurationReloadForFiles(files),
    assertProjectWriteTarget: services.assertProjectWriteTarget,
  };
}

type ExclusiveConfigurationOperationOutcome =
  | { readonly status: 'done' }
  | Extract<ConfigurationCommandOutcome, { status: 'busy' | 'failed' }>;

export async function runExclusiveConfigurationOperation(
  options: {
    title: string;
    startMessage: string;
    successMessage?: string;
    cleanRootPath?: string;
    reloadEntriesAfterSuccess?: boolean;
    afterSuccess?: () => void | Promise<void>;
    afterFailure?: () => void | Promise<void>;
    services: CommandServices;
  },
  operation: (hooks: ConfigurationImportHooks) => Promise<boolean>
): Promise<ExclusiveConfigurationOperationOutcome> {
  const acquired = options.services.configurationOperationGuard.tryAcquireOrHeldBy(options.title);
  if (!acquired.acquired) {
    notifyConfigurationOperationBusy();
    return { status: 'busy', heldBy: acquired.heldBy };
  }
  const { lease } = acquired;
  const progress = startOperationProgress(options.services);
  let incomplete: string | undefined;
  const hooks = {
    ...configurationHooks(options.services, progress.report, options.title),
    onImportIncomplete: (reason: string) => { incomplete = reason; },
  };
  const phase = options.reloadEntriesAfterSuccess ? importPhase : uploadPhase;
  hooks.onProgress?.(phase(1, options.startMessage));
  await yieldToUi();
  let failureHookCalled = false;
  const runAfterFailure = async (): Promise<void> => {
    // При подключении нового расширения afterFailure удаляет созданный каталог.
    // После замены файлов его нужно сохранить даже при сбое перечитывания дерева.
    if (failureHookCalled || incomplete) {
      return;
    }
    failureHookCalled = true;
    await options.afterFailure?.();
  };
  try {
    const ok = (await runWithStandaloneServerStopped(options.services, options.title, () => operation(hooks), progress.report)).ok;
    if ((ok || incomplete) && options.reloadEntriesAfterSuccess) {
      hooks.onProgress?.(importPhase(5, 'обновление навигатора'));
      await yieldToUi();
      await options.services.reloadEntries();
    }
    if (incomplete) {
      return failedOutcome([], { error: incomplete });
    }
    if (ok) {
      if (options.cleanRootPath) {
        options.services.markConfigurationsClean([options.cleanRootPath]);
      }
      await options.afterSuccess?.();
      if (options.successMessage && progress.visible) {
        void vscode.window.showInformationMessage(options.successMessage);
      }
    } else {
      await runAfterFailure();
    }
    return ok ? { status: 'done' } : { status: 'failed', completed: [] };
  } catch (error) {
    try {
      await runAfterFailure();
    } catch (cleanupError) {
      options.services.outputChannel.appendLine(
        `[actions][error] Ошибка очистки после операции "${options.title}". ${configurationErrorMessage(cleanupError)}`
      );
    }
    showConfigurationCommandError(`Ошибка операции "${options.title}".`, error, options.services);
    return failedOutcome([], { error });
  } finally {
    lease.release();
    progress.dispose();
  }
}
