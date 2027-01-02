/**
 * Команды поддержки поставщика: смена режима/снятие с поддержки, сравнение и
 * загрузка обновления `.cf`/`.cfu`, создание файлов поставки `.cf`/`.cfu`.
 *
 * Диалоги и обновление состояния — здесь; файловые операции и трёхстороннее
 * слияние — в `infra/support`; запуск платформенных операций — через внутренний
 * CLI (`SupportCommandRunner`), как у CF/CFE-команд.
 */
import * as path from 'path';
import * as vscode from 'vscode';
import type { CommandServices, NodeArg } from '../_shared';
import { parseConfigXml } from '../../../infra/xml';
import {
  disableSupport,
  setConfigurationChangesAllowed,
  setObjectSupportMode,
  type ObjectSupportMode,
} from '../../../infra/support/SupportMutationService';
import {
  supportPlanLocalDifferences,
  cleanupSupportPendingDir,
  createSupportPendingDir,
  formatSupportPlanSummary,
} from '../../../infra/support/SupportUpdateWorkflow';
import type { SupportMergeChoice, SupportMergePlan } from '../../../infra/support/SupportMergePlanner';
import { readSupportProjectState } from '../../../infra/support/SupportProjectState';
import { resolveSupportTarget } from '../../../infra/support/SupportTarget';
import { notifyConfigurationOperationBusy } from '../ext/configurationOperationBusy';
import {
  describeSupportConflict,
  resolveSupportConflictChoices,
} from './SupportConflictPrompt';
import {
  runSupportApplyViaCli,
  runSupportCompareViaCli,
  runSupportCreateDistributionViaCli,
  runSupportPrepareViaCli,
} from './SupportCommandRunner';

const CHANGE_MODE_COMMAND = 'onecdev.support.changeMode';
const DISABLE_COMMAND = 'onecdev.support.disable';
const COMPARE_COMMAND = 'onecdev.support.compare';
const LOAD_UPDATE_COMMAND = 'onecdev.support.loadUpdate';
const CREATE_DISTRIBUTION_COMMAND = 'onecdev.support.createDistribution';

export function registerSupportCommands(context: vscode.ExtensionContext, services: CommandServices): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(CHANGE_MODE_COMMAND, async (node?: NodeArg) => {
      await changeSupportMode(services, node);
    }),
    vscode.commands.registerCommand(DISABLE_COMMAND, async (node?: NodeArg) => {
      await disableSupportCommand(services, node);
    }),
    vscode.commands.registerCommand(COMPARE_COMMAND, async (node?: NodeArg) => {
      await compareWithVendor(services, node);
    }),
    vscode.commands.registerCommand(LOAD_UPDATE_COMMAND, async (node?: NodeArg) => {
      await loadVendorUpdate(services, node);
    }),
    vscode.commands.registerCommand(CREATE_DISTRIBUTION_COMMAND, async (node?: NodeArg) => {
      await createDistribution(services, node);
    })
  );
}

/* c8 ignore start -- диалоги, внутренний CLI и платформа в CI не исполняются; чистая логика плана/слияния/конфликтов и CLI покрыты отдельными тестами. */
interface ConfigRootPickOptions {
  readonly node?: NodeArg;
  readonly title?: string;
}

async function pickSupportConfigRoot(
  services: CommandServices,
  options: ConfigRootPickOptions = {}
): Promise<string | undefined> {
  if (options.node?.xmlPath) {
    try {
      return resolveSupportTarget(options.node.xmlPath).configRoot;
    } catch {
      // Узел не привязан к существующему корню — выберем из реестра.
    }
  }
  const entries = services.treeProvider.getEntries().filter((entry) => entry.kind === 'cf');
  if (entries.length === 0) {
    void vscode.window.showWarningMessage('Основная конфигурация в проекте не найдена.');
    return undefined;
  }
  if (entries.length === 1) {
    return entries[0].rootPath;
  }
  const picked = await vscode.window.showQuickPick(
    entries.map((entry) => {
      let name = entry.rootPath;
      try {
        name = parseConfigXml(path.join(entry.rootPath, 'Configuration.xml')).name || entry.rootPath;
      } catch {
        // имя не критично для выбора
      }
      return { label: name, description: entry.rootPath, rootPath: entry.rootPath };
    }),
    { title: options.title ?? 'Выберите конфигурацию' }
  );
  return picked?.rootPath;
}

async function confirmModal(title: string, detail: string, action: string): Promise<boolean> {
  const answer = await vscode.window.showWarningMessage(title, { modal: true, detail }, action);
  return answer === action;
}

async function refreshAfterSupportMutation(
  services: CommandServices,
  configRoot: string,
  changedFiles: readonly string[],
  fullReload: boolean
): Promise<void> {
  if (changedFiles.length > 0) {
    services.suppressConfigurationReloadForFiles([...changedFiles]);
  }
  services.supportService?.loadConfig(configRoot, { invalidateCache: true });
  if (fullReload) {
    await services.reloadEntries();
  } else {
    services.treeProvider.refresh();
  }
  if (changedFiles.length > 0) {
    services.markChangedConfigurationByFiles([...changedFiles]);
  }
  services.refreshChangedConfigurationState();
  services.refreshReadonlyStates?.();
  services.refreshActionsView();
}

function showSupportError(title: string, error: unknown, services: CommandServices): void {
  const message = error instanceof Error ? error.message : String(error);
  services.outputChannel.appendLine(`[support][error] ${message}`);
  void vscode.window.showErrorMessage(`${title}\n${message}`, 'Открыть журнал').then((action) => {
    if (action === 'Открыть журнал') {
      services.outputChannel.show(true);
    }
  });
}

async function changeSupportMode(services: CommandServices, node?: NodeArg): Promise<void> {
  if (services.configurationOperationGuard.isBusy) {
    notifyConfigurationOperationBusy();
    return;
  }
  try {
    const target = node?.xmlPath ? (() => {
      try {
        return resolveSupportTarget(node.xmlPath);
      } catch {
        return undefined;
      }
    })() : undefined;
    if (target?.kind === 'object') {
      const mode = await vscode.window.showQuickPick<{
        label: string;
        description: string;
        mode: ObjectSupportMode;
      }>([
        {
          label: 'Редактируется с сохранением поддержки',
          description: 'Правки разрешены, обновления поставщика продолжают приходить',
          mode: 'editable',
        },
        {
          label: 'Не редактируется',
          description: 'Объект поставщика закрыт для правок',
          mode: 'locked',
        },
        {
          label: 'Снят с поддержки',
          description: 'Правки разрешены, но обновления поставщика на объект не придут',
          mode: 'removed',
        },
      ], { title: `Режим поддержки: ${path.basename(node?.xmlPath ?? '')}` });
      if (!mode) {
        return;
      }
      if (mode.mode === 'removed') {
        const confirmed = await confirmModal(
          'Снять объект с поддержки?',
          'Объект перестанет получать обновления поставщика. Перед изменением ParentConfigurations.bin будет создана резервная копия.',
          'Снять с поддержки'
        );
        if (!confirmed) {
          return;
        }
      }
      const lease = services.configurationOperationGuard.tryAcquire('Смена режима поддержки');
      if (!lease) {
        notifyConfigurationOperationBusy();
        return;
      }
      let result;
      try {
        result = setObjectSupportMode({
          workspaceRoot: services.workspaceFolder.uri.fsPath,
          configRoot: target.configRoot,
          targetXmlPath: target.xmlPath,
          mode: mode.mode,
        });
      } finally {
        lease.release();
      }
      await refreshAfterSupportMutation(services, target.configRoot, result.changedFiles, false);
      void vscode.window.showInformationMessage(
        result.changedFiles.length > 0
          ? `Режим поддержки объекта изменён. Резервная копия: ${result.backupDir ?? '—'}`
          : 'Режим поддержки объекта уже установлен.'
      );
      return;
    }
    const configRoot = await pickSupportConfigRoot(services, { node, title: 'Конфигурация для смены режима поддержки' });
    if (!configRoot) {
      return;
    }
    const choice = await vscode.window.showQuickPick<{ label: string; description: string; allowed: boolean }>(
      [
        {
          label: 'Разрешить изменения',
          description: 'Снять общий запрет изменений конфигурации на поддержке',
          allowed: true,
        },
        {
          label: 'Запретить изменения',
          description: 'Вся конфигурация на поддержке становится только для чтения',
          allowed: false,
        },
      ],
      { title: 'Режим поддержки конфигурации' }
    );
    if (!choice) {
      return;
    }
    if (!choice.allowed) {
      const confirmed = await confirmModal(
        'Запретить изменения конфигурации?',
        'Все объекты конфигурации станут только для чтения. Перед изменением будет создана резервная копия.',
        'Запретить изменения'
      );
      if (!confirmed) {
        return;
      }
    }
    const lease = services.configurationOperationGuard.tryAcquire('Смена режима поддержки конфигурации');
    if (!lease) {
      notifyConfigurationOperationBusy();
      return;
    }
    let result;
    try {
      result = setConfigurationChangesAllowed({
        workspaceRoot: services.workspaceFolder.uri.fsPath,
        configRoot,
        allowed: choice.allowed,
      });
    } finally {
      lease.release();
    }
    await refreshAfterSupportMutation(services, configRoot, result.changedFiles, false);
    void vscode.window.showInformationMessage(
      choice.allowed ? 'Изменения конфигурации разрешены.' : 'Изменения конфигурации запрещены.'
    );
  } catch (error) {
    showSupportError('Не удалось изменить режим поддержки.', error, services);
  }
}

async function disableSupportCommand(services: CommandServices, node?: NodeArg): Promise<void> {
  if (services.configurationOperationGuard.isBusy) {
    notifyConfigurationOperationBusy();
    return;
  }
  try {
    const configRoot = await pickSupportConfigRoot(services, { node, title: 'Конфигурация для снятия с поддержки' });
    if (!configRoot) {
      return;
    }
    const confirmed = await confirmModal(
      'Снять конфигурацию с поддержки?',
      'Данные поддержки будут удалены: ParentConfigurations.bin станет пустым, копия поставщика Ext/ParentConfigurations/ удалится. '
      + 'Обновления поставщика перестанут применяться. Перед удалением будет создана резервная копия.',
      'Снять с поддержки'
    );
    if (!confirmed) {
      return;
    }
    const lease = services.configurationOperationGuard.tryAcquire('Снятие конфигурации с поддержки');
    if (!lease) {
      notifyConfigurationOperationBusy();
      return;
    }
    let result;
    try {
      result = disableSupport({
        workspaceRoot: services.workspaceFolder.uri.fsPath,
        configRoot,
      });
    } finally {
      lease.release();
    }
    await refreshAfterSupportMutation(services, configRoot, result.changedFiles, false);
    void vscode.window.showInformationMessage(
      result.changedFiles.length > 0
        ? `Конфигурация снята с поддержки. Резервная копия: ${result.backupDir ?? '—'}`
        : 'Конфигурация уже не находится на поддержке.'
    );
  } catch (error) {
    showSupportError('Не удалось снять конфигурацию с поддержки.', error, services);
  }
}

async function pickVendorFile(kind: 'update' | 'compare'): Promise<string | undefined> {
  const uris = await vscode.window.showOpenDialog({
    title: kind === 'update' ? 'Файл обновления поставщика (.cfu/.cf)' : 'Файл конфигурации поставщика (.cf/.cfu)',
    canSelectMany: false,
    openLabel: 'Выбрать',
    filters: { 'Конфигурация/обновление 1С': ['cfu', 'cf'] },
  });
  return uris?.[0]?.fsPath;
}

async function resolvePlanConflicts(plan: SupportMergePlan): Promise<Readonly<Record<string, SupportMergeChoice>> | undefined> {
  return resolveSupportConflictChoices(plan, async (entry, items) => {
    const picked = await vscode.window.showQuickPick(
      items.map((item) => ({ ...item })),
      {
        title: 'Конфликт обновления поставщика',
        placeHolder: describeSupportConflict(entry),
      }
    );
    return picked;
  });
}

function plannedTouchedFiles(plan: SupportMergePlan, decisions: Readonly<Record<string, SupportMergeChoice>>): string[] {
  const paths: string[] = [];
  for (const entry of plan.entries) {
    if (entry.action === 'write' || entry.action === 'delete') {
      paths.push(path.join(plan.configRoot, entry.rel));
    } else if (entry.conflict) {
      const choice = decisions[entry.rel];
      if (choice === 'take-vendor' || choice === 'merge') {
        paths.push(path.join(plan.configRoot, entry.rel));
      }
    }
  }
  const state = readSupportProjectState(plan.configRoot);
  if (state) {
    paths.push(state.binPath, state.vendorCopyPath);
  }
  return paths;
}

async function applyPlanInteractively(
  services: CommandServices,
  plan: SupportMergePlan,
  pendingDir: string,
  planFile: string,
  askApplyConfirmation: boolean
): Promise<void> {
  if (plan.conflicts.length === 0 && plan.autoChanges.length === 0) {
    void vscode.window.showInformationMessage(formatSupportPlanSummary(plan));
    cleanupSupportPendingDir(services.workspaceFolder.uri.fsPath, pendingDir);
    return;
  }
  if (askApplyConfirmation) {
    const confirmed = await confirmModal(
      'Применить изменения поставщика?',
      formatSupportPlanSummary(plan),
      'Применить'
    );
    if (!confirmed) {
      cleanupSupportPendingDir(services.workspaceFolder.uri.fsPath, pendingDir);
      return;
    }
  }
  const decisions = plan.conflicts.length > 0 ? await resolvePlanConflicts(plan) : {};
  if (!decisions) {
    cleanupSupportPendingDir(services.workspaceFolder.uri.fsPath, pendingDir);
    void vscode.window.showInformationMessage('Обновление отменено без изменений в проекте.');
    return;
  }
  const touched = plannedTouchedFiles(plan, decisions);
  const lease = services.configurationOperationGuard.tryAcquire('Применение обновления поставщика');
  if (!lease) {
    cleanupSupportPendingDir(services.workspaceFolder.uri.fsPath, pendingDir);
    notifyConfigurationOperationBusy();
    return;
  }
  if (touched.length > 0) {
    services.suppressConfigurationReloadForFiles(touched);
  }
  let applied: boolean;
  try {
    applied = await runSupportApplyViaCli({
      workspaceFolder: services.workspaceFolder,
      outputChannel: services.outputChannel,
      planFile,
      decisions,
    });
  } catch (error) {
    cleanupSupportPendingDir(services.workspaceFolder.uri.fsPath, pendingDir);
    throw error;
  } finally {
    lease.release();
  }
  if (!applied) {
    cleanupSupportPendingDir(services.workspaceFolder.uri.fsPath, pendingDir);
    return;
  }
  services.supportService?.loadConfig(plan.configRoot, { invalidateCache: true });
  await services.reloadEntries();
  if (touched.length > 0) {
    services.markChangedConfigurationByFiles(touched);
  }
  services.refreshChangedConfigurationState();
  services.refreshReadonlyStates?.();
  services.refreshActionsView();
  cleanupSupportPendingDir(services.workspaceFolder.uri.fsPath, pendingDir);
  void vscode.window.showInformationMessage('Обновление поставщика применено. Подробности — в журнале «1С Редактор».');
}

async function loadVendorUpdate(services: CommandServices, node?: NodeArg): Promise<void> {
  if (services.configurationOperationGuard.isBusy) {
    notifyConfigurationOperationBusy();
    return;
  }
  const workspaceRoot = services.workspaceFolder.uri.fsPath;
  let pendingDir: string | undefined;
  try {
    const configRoot = await pickSupportConfigRoot(services, { node, title: 'Конфигурация для загрузки обновления' });
    if (!configRoot) {
      return;
    }
    const updateFile = await pickVendorFile('update');
    if (!updateFile) {
      return;
    }
    const confirmed = await confirmModal(
      'Загрузить обновление поставщика?',
      `Файл: ${updateFile}\n\nБудут проверены совместимость и режимы поддержки, созданы резервные копии, `
      + 'локальные правки в конфликтах сохраняются по вашему выбору.',
      'Загрузить обновление'
    );
    if (!confirmed) {
      return;
    }
    pendingDir = createSupportPendingDir(workspaceRoot);
    const planFile = path.join(pendingDir, 'plan.json');
    const lease = services.configurationOperationGuard.tryAcquire('Подготовка обновления поставщика');
    if (!lease) {
      cleanupSupportPendingDir(workspaceRoot, pendingDir);
      notifyConfigurationOperationBusy();
      return;
    }
    let plan: SupportMergePlan | undefined;
    try {
      plan = await runSupportPrepareViaCli({
        workspaceFolder: services.workspaceFolder,
        outputChannel: services.outputChannel,
        configRoot,
        updateFile,
        planFile,
        workDir: pendingDir,
      });
    } finally {
      lease.release();
    }
    if (!plan) {
      cleanupSupportPendingDir(workspaceRoot, pendingDir);
      return;
    }
    await applyPlanInteractively(services, plan, pendingDir, planFile, false);
    pendingDir = undefined;
  } catch (error) {
    cleanupSupportPendingDir(workspaceRoot, pendingDir);
    showSupportError('Не удалось загрузить обновление поставщика.', error, services);
  }
}

async function compareWithVendor(services: CommandServices, node?: NodeArg): Promise<void> {
  if (services.configurationOperationGuard.isBusy) {
    notifyConfigurationOperationBusy();
    return;
  }
  const workspaceRoot = services.workspaceFolder.uri.fsPath;
  let pendingDir: string | undefined;
  try {
    const configRoot = await pickSupportConfigRoot(services, { node, title: 'Конфигурация для сравнения с поставщиком' });
    if (!configRoot) {
      return;
    }
    const source = await vscode.window.showQuickPick([
      { label: 'Текущая копия поставщика', description: 'Показать отличия проекта от копии поддержки', value: 'current' },
      { label: 'Выбрать файл .cf/.cfu…', description: 'Сравнить с новой версией поставщика', value: 'file' },
    ], { title: 'С чем сравнить конфигурацию?' });
    if (!source) {
      return;
    }
    const vendorFile = source.value === 'file' ? await pickVendorFile('compare') : undefined;
    if (source.value === 'file' && !vendorFile) {
      return;
    }
    pendingDir = createSupportPendingDir(workspaceRoot);
    const planFile = path.join(pendingDir, 'plan.json');
    const lease = services.configurationOperationGuard.tryAcquire('Сравнение с конфигурацией поставщика');
    if (!lease) {
      cleanupSupportPendingDir(workspaceRoot, pendingDir);
      notifyConfigurationOperationBusy();
      return;
    }
    let plan: SupportMergePlan | undefined;
    try {
      plan = await runSupportCompareViaCli({
        workspaceFolder: services.workspaceFolder,
        outputChannel: services.outputChannel,
        configRoot,
        vendorFile,
        planFile,
        workDir: pendingDir,
      });
    } finally {
      lease.release();
    }
    if (!plan) {
      cleanupSupportPendingDir(workspaceRoot, pendingDir);
      return;
    }
    if (!vendorFile) {
      const localDifferences = supportPlanLocalDifferences(plan).length;
      void vscode.window.showInformationMessage(
        `${formatSupportPlanSummary(plan)}\nЛокальных отличий от копии поставщика: ${String(localDifferences)}`
      );
      cleanupSupportPendingDir(workspaceRoot, pendingDir);
      return;
    }
    await applyPlanInteractively(services, plan, pendingDir, planFile, true);
    pendingDir = undefined;
  } catch (error) {
    cleanupSupportPendingDir(workspaceRoot, pendingDir);
    showSupportError('Не удалось сравнить конфигурацию с поставщиком.', error, services);
  }
}

async function createDistribution(services: CommandServices, node?: NodeArg): Promise<void> {
  if (services.configurationOperationGuard.isBusy) {
    notifyConfigurationOperationBusy();
    return;
  }
  try {
    const configRoot = await pickSupportConfigRoot(services, { node, title: 'Конфигурация для создания поставки' });
    if (!configRoot) {
      return;
    }
    const workspaceRoot = services.workspaceFolder.uri.fsPath;
    const defaultName = path.join(workspaceRoot, `${parseConfigXml(path.join(configRoot, 'Configuration.xml')).name || 'configuration'}.cf`);
    const cfUri = await vscode.window.showSaveDialog({
      title: 'Файл поставки конфигурации',
      defaultUri: vscode.Uri.file(defaultName),
      filters: { 'Конфигурация 1С': ['cf'] },
    });
    if (!cfUri) {
      return;
    }
    const withUpdate = await vscode.window.showQuickPick([
      { label: 'Только файл поставки .cf', value: false },
      { label: 'Файл поставки .cf и файл обновления .cfu', value: true },
    ], { title: 'Состав комплекта поставки' });
    if (!withUpdate) {
      return;
    }
    let outputCfu: string | undefined;
    let previousCf: string | undefined;
    if (withUpdate.value) {
      const cfuUri = await vscode.window.showSaveDialog({
        title: 'Файл обновления поставщика',
        defaultUri: vscode.Uri.file(defaultName.replace(/\.cf$/i, '.cfu')),
        filters: { 'Обновление 1С': ['cfu'] },
      });
      if (!cfuUri) {
        return;
      }
      outputCfu = cfuUri.fsPath;
      const state = readSupportProjectState(configRoot);
      if (state?.vendorCopyExists) {
        previousCf = state.vendorCopyPath;
      } else {
        const previousUris = await vscode.window.showOpenDialog({
          title: 'Предыдущий файл поставки поставщика (.cf)',
          canSelectMany: false,
          filters: { 'Конфигурация 1С': ['cf'] },
        });
        if (!previousUris?.[0]) {
          return;
        }
        previousCf = previousUris[0].fsPath;
      }
    }
    const confirmed = await confirmModal(
      'Создать файлы поставки?',
      `Файл поставки: ${cfUri.fsPath}${outputCfu ? `\nФайл обновления: ${outputCfu}` : ''}`,
      'Создать'
    );
    if (!confirmed) {
      return;
    }
    const lease = services.configurationOperationGuard.tryAcquire('Создание файлов поставки');
    if (!lease) {
      notifyConfigurationOperationBusy();
      return;
    }
    try {
      await runSupportCreateDistributionViaCli({
        workspaceFolder: services.workspaceFolder,
        outputChannel: services.outputChannel,
        configRoot,
        outputCf: cfUri.fsPath,
        outputCfu,
        previousCf,
        overwrite: true,
      });
    } finally {
      lease.release();
    }
  } catch (error) {
    showSupportError('Не удалось создать файлы поставки.', error, services);
  }
}
/* c8 ignore stop */
