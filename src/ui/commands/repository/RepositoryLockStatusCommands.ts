import { repositoryProgress, type RepositoryProgressServices } from './RepositoryFileSyncShared';
import type { ReportProgress } from '../../../domain/OperationProgress';
import * as vscode from 'vscode';
import type { RepositoryLockStatusSyncResult } from '../../../infra/repository/RepositoryLockStatusService';
import type { RepositoryNodeRef, RepositoryTarget } from '../../../infra/repository/RepositoryService';
import type { CommandServices } from '../_shared';
import { buildRepositoryScopeKey } from '../../../infra/repository/RepositoryLockState';
import { resumeRepositoryLocks } from './RepositoryExistingLocks';
import { showNotification, type NotificationAction } from './RepositoryFileSyncDialogs';
import { resolveRepositoryTarget } from './RepositoryCommandRunner';
import { refreshRepositoryUi } from './RepositoryDatabaseSync';

/**
 * «Обновить статусы захватов» (issue #6): опрос сервера хранилища или файла 1CD и запись
 * чужих/своих захватов в state.json. UI и MCP обновляют один и тот же кэш.
 */

export interface RepositoryLockStatusNotifier {
  info: (message: string) => void;
  warning: (message: string) => void;
  error: (message: string) => void;
}

export type RepositoryLockStatusServices = Pick<CommandServices, 'repositoryService' | 'treeProvider' | 'refreshActionsView' | 'outputChannel'> & RepositoryProgressServices;

const LOG_PREFIX = '[repository][locks]';

export function describeLockStatusResult(
  target: RepositoryTarget,
  result: RepositoryLockStatusSyncResult
): { level: 'info' | 'warning' | 'error'; message: string } {
  const name = `«${target.displayName}»`;
  switch (result.status) {
    case 'synced': {
      const details = [
        `чужих — ${String(result.foreign)}`,
        `своих — ${String(result.own)}`,
        ...(result.ownElsewhere.length > 0 ? [`из них вне проекта — ${String(result.ownElsewhere.length)}`] : []),
        ...(result.unconfirmed.length > 0 ? [`не подтверждено сервером — ${String(result.unconfirmed.length)}`] : []),
        ...(result.unmatched > 0 ? [`не найдено в выгрузке — ${String(result.unmatched)}`] : []),
      ];
      return { level: 'info', message: `Статусы захватов ${name} обновлены: ${details.join(', ')}.` };
    }
    case 'not-connected':
      return { level: 'warning', message: `Конфигурация ${name} не подключена к хранилищу.` };
    case 'busy':
      return { level: 'warning', message: `Не удалось обновить статусы захватов ${name}: выполняется операция «${result.operation}».` };
    case 'stale':
      return { level: 'warning', message: `Захваты ${name} изменились во время обновления статусов — повторите обновление.` };
    case 'failed':
      return { level: 'error', message: `Не удалось обновить статусы захватов ${name}: ${result.reason}` };
  }
}

/** Ручное обновление: по узлу — его цель, без узла (палитра команд) — все подключённые цели. */
export async function refreshRepositoryLockStatuses(
  node: RepositoryNodeRef | undefined,
  services: RepositoryLockStatusServices,
  notifier: RepositoryLockStatusNotifier,
  continuation?: LockStatusContinuation,
  report?: ReportProgress
): Promise<void> {
  let targets: RepositoryTarget[];
  if (node) {
    const target = resolveRepositoryTarget(services.repositoryService, node);
    if (!target) {
      notifier.error('Не удалось определить конфигурацию для выбранного узла.');
      return;
    }
    targets = [target];
  } else {
    targets = listConnectedTargets(services);
    if (targets.length === 0) {
      notifier.warning('Нет конфигураций, подключённых к хранилищу.');
      return;
    }
  }
  const progress = repositoryProgress(services, report, 'locks');
  try {
    await syncTargets(targets, services, (level, message) => notifier[level](message), {
      notify: notifier.warning, continuation, onProgress: progress.report,
    });
  } finally {
    progress.dispose();
  }
}

/* c8 ignore start -- тонкая обёртка над vscode.window: сама логика команды проверяется с внедрённым notifier */
export const WINDOW_NOTIFIER: RepositoryLockStatusNotifier = {
  // Немодальные уведомления без ожидания: команда не держит эксклюзивных операций.
  info: (message) => { void vscode.window.showInformationMessage(message); },
  warning: (message) => { void vscode.window.showWarningMessage(message); },
  error: (message) => { void vscode.window.showErrorMessage(message); },
};
export function createLockStatusContinuation(services: CommandServices): LockStatusContinuation {
  return {
    offer: (message, action) => showNotification(
      (text, ...items) => vscode.window.showWarningMessage(text, ...items), message, [action]
    ),
    resume: (target, members) => { void resumeRepositoryLocks(target, services, undefined, members); },
  };
}
/* c8 ignore stop */

/** Неинтерактивное продолжение MCP-статуса: предложение и переходы идут в предупреждения ответа. */
export function createNonInteractiveLockStatusContinuation(
  onNotice: (message: string) => void
): LockStatusContinuation {
  return {
    offer: (message, action) => { onNotice(`${message} Действие: «${action.label}».`); },
    resume: () => undefined,
  };
}

export function registerRepositoryLockStatusCommands(
  context: vscode.ExtensionContext,
  services: CommandServices,
  notifier: RepositoryLockStatusNotifier = WINDOW_NOTIFIER
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('onecdev.repository.refreshLocks', (node?: RepositoryNodeRef) =>
      refreshRepositoryLockStatuses(node, services, notifier, createLockStatusContinuation(services)))
  );
}

export function listConnectedTargets(services: RepositoryLockStatusServices): RepositoryTarget[] {
  const { repositoryService } = services;
  return services.treeProvider.getEntries()
    .map((entry) => repositoryService.resolveTargetByConfigRoot(entry.rootPath))
    .filter((target): target is RepositoryTarget => target !== null && repositoryService.isConnected(target));
}

export interface LockStatusContinuation {
  offer(message: string, action: NotificationAction): void;
  resume(target: RepositoryTarget, members: readonly string[]): void;
}

interface LockStatusReport {
  onProgress?: ReportProgress;
  continuation?: LockStatusContinuation;
  notify(message: string): void;
  observe?(target: RepositoryTarget, result: RepositoryLockStatusSyncResult): void;
  isActive?(): boolean;
}

// Ручной и фоновый вызов могут получить один результат совместного запроса.
const presented = new WeakSet<RepositoryLockStatusSyncResult>();
const offered = new WeakMap<RepositoryLockStatusServices['repositoryService'], Map<string, string>>();

/** Опрос целей по очереди с одним обновлением интерфейса и сводкой переходов. */
export async function syncTargets(
  targets: readonly RepositoryTarget[],
  services: RepositoryLockStatusServices,
  report: ((level: 'info' | 'warning' | 'error', message: string) => void) | undefined,
  options: LockStatusReport = { notify: WINDOW_NOTIFIER.warning }
): Promise<void> {
  let changed = false;
  const transitions: string[] = [];
  for (const [done, target] of targets.entries()) {
    options.onProgress?.({
      operation: 'Сверка захватов', step: 1, steps: 1, phase: 'Проверка статусов',
      target: target.displayName, targets: { done, total: targets.length },
    });
    const result = await services.repositoryService.lockStatus.syncTarget(target);
    if (options.isActive?.() === false) {
      return;
    }
    if (report) {
      const described = logLockStatusResult(services, target, result);
      report(described.level, described.message);
    }
    options.observe?.(target, result);
    if (result.status !== 'synced') {
      continue;
    }
    if (options.continuation) {
      const unmarked = new Set(services.repositoryService.lockState.getUnmarkedLocks(target));
      const eligible = result.confirmedOwnElsewhere.filter((name) => !unmarked.has(name));
      offerOwnLocks(services, target, eligible, options.continuation, report !== undefined);
    }
    const firstPresentation = !presented.has(result);
    if (firstPresentation) {
      presented.add(result);
      changed ||= result.changed.length > 0;
    }
    if (firstPresentation || report) {
      recordTransitions(services, target, result, firstPresentation ? transitions : undefined, report !== undefined);
    }
  }
  if (changed) {
    refreshRepositoryUi(services);
  }
  if (transitions.length > 0) {
    options.notify(transitions.join(' '));
  }
}

function offerOwnLocks(
  services: RepositoryLockStatusServices,
  target: RepositoryTarget,
  members: readonly string[],
  continuation: LockStatusContinuation,
  manual: boolean
): void {
  let states = offered.get(services.repositoryService);
  if (!states) {
    states = new Map();
    offered.set(services.repositoryService, states);
  }
  const key = buildRepositoryScopeKey(target);
  if (members.length === 0) {
    states.delete(key);
    return;
  }
  const signature = JSON.stringify(members);
  if (manual || states.get(key) !== signature) {
    states.set(key, signature);
    continuation.offer(`«${target.displayName}»: собственных захватов вне проекта — ${String(members.length)}.`, {
      label: 'Продолжить редактирование для всех',
      run: () => continuation.resume(target, members),
    });
  }
}

function recordTransitions(
  services: RepositoryLockStatusServices,
  target: RepositoryTarget,
  result: Extract<RepositoryLockStatusSyncResult, { status: 'synced' }>,
  transitions: string[] | undefined,
  logDetails: boolean
): void {
  // Появление, освобождение и смена владельца чужих захватов — штатное состояние
  // хранилища: дерево обновляется по событию состояния, уведомлять пользователя не о чем.
  const units = result.released;
  if (units.length === 0) {
    return;
  }
  const details = `Потерян локальный захват в «${target.displayName}»`;
  const count = `${String(units.length)} ед.`;
  if (transitions && !logDetails && units.length > 1) {
    transitions.push(`${details}: ${count}`);
    return;
  }
  const owners = units.map((name) => {
    const info = services.repositoryService.getLockInfo(target, name);
    return info.state === 'foreign' || info.state === 'own-elsewhere' ? `${name} (${info.user})` : name;
  });
  if (logDetails) {
    services.outputChannel.appendLine(`${LOG_PREFIX} ${details}: ${owners.join(', ')}.`);
  }
  const summary = units.length === 1 ? owners[0] : `${count} Подробности в журнале «1С Редактор»`;
  transitions?.push(`${details}: ${summary}.`);
}

/**
 * Исход опроса одной цели — в журнал: описание и, при успехе, подробности (свои захваты вне
 * проекта, неподтверждённые локальные). Общая для ручного обновления и привязки к хранилищу.
 */
export function logLockStatusResult(
  services: Pick<CommandServices, 'outputChannel'>,
  target: RepositoryTarget,
  result: RepositoryLockStatusSyncResult
): { level: 'info' | 'warning' | 'error'; message: string } {
  const described = describeLockStatusResult(target, result);
  services.outputChannel.appendLine(`${LOG_PREFIX} ${described.message}`);
  if (result.status === 'synced') {
    logSyncDetails(services, target, result);
  }
  return described;
}

function logSyncDetails(
  services: Pick<CommandServices, 'outputChannel'>,
  target: RepositoryTarget,
  result: Extract<RepositoryLockStatusSyncResult, { status: 'synced' }>
): void {
  if (result.ownElsewhere.length > 0) {
    services.outputChannel.appendLine(`${LOG_PREFIX} ${target.displayName}: захвачены вашим пользователем вне проекта `
      + `${result.ownElsewhere.join(', ')}. Выберите «Продолжить редактирование» в контекстном меню объекта.`);
  }
  if (result.unconfirmed.length > 0) {
    services.outputChannel.appendLine(`${LOG_PREFIX}[warn] ${target.displayName}: локальные захваты не подтверждены сервером: `
      + result.unconfirmed.join(', '));
  }
}
