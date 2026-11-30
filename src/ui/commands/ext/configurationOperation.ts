import * as vscode from 'vscode';
import type { CommandServices } from '../_shared';
import {
  type ConfigurationImportHooks,
  type ConfigurationProgressHooks,
  beginConfigurationOperationStatus,
  endConfigurationOperationStatus,
  updateConfigurationOperationStatus,
} from './ExtensionCommandRunner';
import { notifyConfigurationOperationBusy } from './configurationOperationBusy';
import { type ConfigurationCommandOutcome, configurationErrorMessage, failedOutcome } from './configurationCommandOutcome';

export async function runWithStandaloneServerStopped(
  services: CommandServices,
  operationTitle: string,
  operation: () => Promise<boolean>
): Promise<boolean> {
  const status = await services.standaloneServerService.refreshHealth();
  const shouldRestart = status.configured && (
    status.state === 'running' || status.state === 'unresponsive'
  );

  services.outputChannel.appendLine(
    `[standalone] Перед операцией "${operationTitle}": state=${status.state}, pid=${String(status.pid ?? '-')}, restart=${shouldRestart ? 'yes' : 'no'}`
  );

  if (!shouldRestart) {
    return operation();
  }

  services.outputChannel.appendLine(`[standalone] Перед операцией "${operationTitle}" автономный сервер будет остановлен.`);
  setConfigurationProgress(services, operationTitle, 'остановка автономного сервера', true);
  await services.standaloneServerService.stop();
  services.refreshActionsView();

  let ok = false;
  try {
    const result = await operation();
    ok = result;
    services.outputChannel.appendLine(`[standalone] Операция "${operationTitle}" вернула: ${String(result)}`);
    return ok;
  } finally {
    if (ok) {
      services.outputChannel.appendLine(`[standalone] Операция "${operationTitle}" завершена успешно, запускаю автономный сервер.`);
      setConfigurationProgress(services, operationTitle, 'запуск автономного сервера', true);
      try {
        const restartedStatus = await services.standaloneServerService.start();
        services.outputChannel.appendLine(
          `[standalone] После операции "${operationTitle}": state=${restartedStatus.state}, pid=${String(restartedStatus.pid ?? '-')}, url=${restartedStatus.url ?? '-'}`
        );
        if (restartedStatus.state !== 'running') {
          void vscode.window.showWarningMessage(
            `Операция "${operationTitle}" выполнена, но автономный сервер не перешёл в состояние "запущен": ${restartedStatus.message}`
          );
        }
      } catch (error) {
        const message = configurationErrorMessage(error);
        services.outputChannel.appendLine(`[standalone][error] Не удалось запустить сервер после операции "${operationTitle}": ${message}`);
        void vscode.window.showErrorMessage(
          `Операция "${operationTitle}" выполнена, но автономный сервер не запустился.\n${message}`
        );
      } finally {
        setConfigurationProgress(services, operationTitle, 'завершено', false);
        services.refreshActionsView();
      }
    } else {
      services.outputChannel.appendLine(`[standalone] Операция "${operationTitle}" завершилась неуспешно, автономный сервер не запускается.`);
      setConfigurationProgress(services, operationTitle, 'остановлено', false);
      services.refreshActionsView();
    }
  }
}

export function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export function showConfigurationCommandError(
  title: string,
  error: unknown,
  services: CommandServices
): void {
  const message = configurationErrorMessage(error);
  services.outputChannel.appendLine(`[actions][error] ${title} ${message}`);
  void vscode.window.showErrorMessage(`${title}\n${message}`, 'Открыть журнал').then((action) => {
    if (action === 'Открыть журнал') {
      services.outputChannel.show(true);
    }
  });
}

/**
 * Начало операции с конфигурацией: единственная точка инкремента счётчика активных
 * операций статус-бара. Парная точка — {@link clearConfigurationProgress} в finally.
 */
export function beginConfigurationProgress(services: CommandServices, title: string, message: string): void {
  beginConfigurationOperationStatus(title, message);
  services.setTreeProcessingState({ active: true, title, message });
}

/**
 * Промежуточное обновление текста прогресса. Счётчик активных операций НЕ трогается —
 * иначе он рос бы на каждом прогресс-сообщении и статус-бар переставал скрываться
 * (регресс M9). Терминальные текстовые сообщения ('завершено'/'ошибка'/…) тоже идут
 * сюда как текст; фактический декремент выполняет clearConfigurationProgress в finally.
 */
export function setConfigurationProgress(
  services: CommandServices,
  title: string,
  message: string,
  running: boolean
): void {
  updateConfigurationOperationStatus(title, message);
  services.setTreeProcessingState(running ? { active: true, title, message } : { active: false });
}

/**
 * Завершение операции: единственная точка декремента счётчика активных операций
 * (парная к beginConfigurationProgress). Вызывается из finally каждой команды.
 */
export function clearConfigurationProgress(services: CommandServices): void {
  endConfigurationOperationStatus();
  services.setTreeProcessingState({ active: false });
}

export function createImportHooks(
  services: CommandServices,
  title: string,
  messagePrefix?: string
): ConfigurationImportHooks {
  return {
    ...createProgressHooks(services, title, messagePrefix),
    beforeProjectFilesChanged: (filePaths) => {
      services.suppressConfigurationReloadForFiles(filePaths);
    },
  };
}

export function createProgressHooks(
  services: CommandServices,
  title: string,
  messagePrefix?: string
): ConfigurationProgressHooks {
  return {
    onProgressMessage: (message) => {
      const fullMessage = messagePrefix ? `${messagePrefix}: ${message}` : message;
      setConfigurationProgress(services, title, fullMessage, true);
    },
  };
}

type ExclusiveConfigurationOperationOutcome =
  | { readonly status: 'done' }
  | Extract<ConfigurationCommandOutcome, { status: 'busy' | 'failed' }>;

export async function runExclusiveConfigurationOperation(
  options: {
    title: string;
    startMessage: string;
    cleanRootPath?: string;
    reloadEntriesAfterSuccess?: boolean;
    afterSuccess?: () => void | Promise<void>;
    afterFailure?: () => void | Promise<void>;
    services: CommandServices;
  },
  operation: () => Promise<boolean>
): Promise<ExclusiveConfigurationOperationOutcome> {
  const acquired = options.services.configurationOperationGuard.tryAcquireOrHeldBy(options.title);
  if (!acquired.acquired) {
    notifyConfigurationOperationBusy();
    return { status: 'busy', heldBy: acquired.heldBy };
  }
  const { lease } = acquired;
  beginConfigurationProgress(options.services, options.title, options.startMessage);
  await yieldToUi();
  let failureHookCalled = false;
  const runAfterFailure = async (): Promise<void> => {
    if (failureHookCalled) {
      return;
    }
    failureHookCalled = true;
    await options.afterFailure?.();
  };
  try {
    const ok = await runWithStandaloneServerStopped(options.services, options.title, operation);
    if (ok) {
      if (options.reloadEntriesAfterSuccess) {
        setConfigurationProgress(options.services, options.title, 'обновление дерева метаданных', true);
        await yieldToUi();
        await options.services.reloadEntries();
      }
      if (options.cleanRootPath) {
        options.services.markConfigurationsClean([options.cleanRootPath]);
      }
      await options.afterSuccess?.();
      setConfigurationProgress(options.services, options.title, 'завершено', false);
    } else {
      await runAfterFailure();
      setConfigurationProgress(options.services, options.title, 'остановлено', false);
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
    setConfigurationProgress(options.services, options.title, 'ошибка', false);
    showConfigurationCommandError(`Ошибка операции "${options.title}".`, error, options.services);
    return failedOutcome([], { error });
  } finally {
    lease.release();
    clearConfigurationProgress(options.services);
  }
}
