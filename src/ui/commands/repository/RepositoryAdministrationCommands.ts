import * as path from 'path';
import * as vscode from 'vscode';
import type { CommandServices, NodeArg } from '../_shared';
import { pickBoolean, promptOptionalText, promptRequiredText } from './RepositoryCommandDialogs';
import { requireFreeRootTarget, toCliServices } from './RepositoryCommandContext';
import { runRepositoryCliCommand } from './RepositoryCommandRunner';
import type { RepositoryFileSyncDeps } from './RepositoryFileSyncShared';

interface ReportFlagItem extends vscode.QuickPickItem {
  flag:
    | 'GroupByObject'
    | 'GroupByComment'
    | 'DoNotIncludeVersionsWithLabels'
    | 'IncludeOnlyVersionsWithLabels'
    | 'IncludeCommentLinesWithDoubleSlash';
}

interface RightsPickItem extends vscode.QuickPickItem {
  value: 'ReadOnly' | 'LockObjects' | 'ManageConfigurationVersions' | 'Administration';
}

export function registerRepositoryAdministrationCommands(
  context: vscode.ExtensionContext,
  services: CommandServices,
  deps: RepositoryFileSyncDeps
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('onecdev.repository.addUser', async (node: NodeArg) => {
      const resolved = requireFreeRootTarget(services, deps, node, 'Пользователь хранилища', true);
      if (!resolved) {
        return;
      }
      const { target, title } = resolved;

      const userName = await promptRequiredText('Добавление пользователя', 'Имя пользователя хранилища');
      if (!userName) {
        return;
      }
      const password = await promptRequiredText('Добавление пользователя', 'Пароль пользователя', true);
      if (!password) {
        return;
      }
      const rights = await pickRights();
      if (!rights) {
        return;
      }
      const restoreDeletedUser = await pickBoolean(
        'Добавление пользователя',
        'Восстанавливать пользователя, если он был удалён?',
        'Да, восстановить',
        'Нет'
      );
      if (restoreDeletedUser === undefined) {
        return;
      }

      await runRepositoryCliCommand({
        command: 'repository-add-user',
        target,
        extraArgs: [
          '-User', userName,
          '-Pwd', password,
          '-Rights', rights,
          ...(restoreDeletedUser ? ['-RestoreDeletedUser'] : []),
        ],
        progressTitle: title,
        progressStartMessage: 'Добавляю пользователя в хранилище...',
        successMessage: `Пользователь "${userName}" добавлен в хранилище.`,
        errorTitle: `Ошибка добавления пользователя в хранилище "${target.displayName}".`,
        failureOperation: 'добавлении пользователя в хранилище',
      }, toCliServices(services), deps.runRepositoryCli, deps.notifyBusy);
    }),

    vscode.commands.registerCommand('onecdev.repository.copyUsers', async (node: NodeArg) => {
      const resolved = requireFreeRootTarget(services, deps, node, 'Копирование пользователей', true);
      if (!resolved) {
        return;
      }
      const { target, title } = resolved;

      const sourcePath = await promptRequiredText('Копирование пользователей', 'Путь к исходному хранилищу или его каталогу');
      if (!sourcePath) {
        return;
      }
      const userName = await promptRequiredText('Копирование пользователей', 'Имя пользователя исходного хранилища');
      if (!userName) {
        return;
      }
      const password = await promptRequiredText('Копирование пользователей', 'Пароль пользователя исходного хранилища', true);
      if (!password) {
        return;
      }
      const restoreDeletedUser = await pickBoolean(
        'Копирование пользователей',
        'Восстанавливать удалённых пользователей?',
        'Да, восстанавливать',
        'Нет'
      );
      if (restoreDeletedUser === undefined) {
        return;
      }

      await runRepositoryCliCommand({
        command: 'repository-copy-users',
        target,
        extraArgs: [
          '-Path', sourcePath,
          '-User', userName,
          '-Pwd', password,
          ...(restoreDeletedUser ? ['-RestoreDeletedUser'] : []),
        ],
        progressTitle: title,
        progressStartMessage: 'Копирую пользователей из другого хранилища...',
        successMessage: `Пользователи для "${target.displayName}" скопированы.`,
        errorTitle: `Ошибка копирования пользователей в хранилище "${target.displayName}".`,
        failureOperation: 'копировании пользователей хранилища',
      }, toCliServices(services), deps.runRepositoryCli, deps.notifyBusy);
    }),

    vscode.commands.registerCommand('onecdev.repository.dump', async (node: NodeArg) => {
      const resolved = requireFreeRootTarget(services, deps, node, 'Выгрузка версии', true);
      if (!resolved) {
        return;
      }
      const { target, title } = resolved;

      const fileUri = await vscode.window.showSaveDialog({
        title: 'Выгрузка версии из хранилища',
        defaultUri: vscode.Uri.file(path.join(
          services.workspaceFolder.uri.fsPath,
          '.onecdev',
          `${sanitizeFileName(target.displayName)}.cf`
        )),
        filters: {
          'Файл конфигурации 1С': ['cf'],
          'Все файлы': ['*'],
        },
      });
      if (!fileUri) {
        return;
      }

      const version = await vscode.window.showInputBox({
        title: 'Выгрузка версии из хранилища',
        prompt: 'Версия для выгрузки. Оставьте пустым для актуальной.',
        placeHolder: 'Например: 125',
        ignoreFocusOut: true,
      });
      if (version === undefined) {
        return;
      }

      await runRepositoryCliCommand({
        command: 'repository-dump',
        target,
        extraArgs: [
          '-File', fileUri.fsPath,
          ...(version.trim() ? ['-Version', version.trim()] : []),
        ],
        progressTitle: title,
        progressStartMessage: 'Выгружаю конфигурацию из хранилища...',
        successMessage: `Версия хранилища "${target.displayName}" выгружена в "${fileUri.fsPath}".`,
        errorTitle: `Ошибка выгрузки версии хранилища "${target.displayName}".`,
        failureOperation: 'выгрузке версии из хранилища',
      }, toCliServices(services), deps.runRepositoryCli, deps.notifyBusy);
    }),

    vscode.commands.registerCommand('onecdev.repository.report', async (node: NodeArg) => {
      const resolved = requireFreeRootTarget(services, deps, node, 'Отчёт по хранилищу', true);
      if (!resolved) {
        return;
      }
      const { target, title } = resolved;

      const format = await pickReportFormat();
      if (!format) {
        return;
      }
      const defaultExtension = format === 'mxl' ? 'mxl' : 'txt';
      const fileUri = await vscode.window.showSaveDialog({
        title: 'Отчёт по хранилищу',
        defaultUri: vscode.Uri.file(path.join(
          services.workspaceFolder.uri.fsPath,
          '.onecdev',
          `repository-report-${sanitizeFileName(target.displayName)}.${defaultExtension}`
        )),
        filters: {
          'Файлы отчёта': [defaultExtension],
          'Все файлы': ['*'],
        },
      });
      if (!fileUri) {
        return;
      }

      const nBegin = await promptOptionalText('Отчёт по хранилищу', 'Начальная версия');
      if (nBegin === undefined) {
        return;
      }
      const nEnd = await promptOptionalText('Отчёт по хранилищу', 'Конечная версия');
      if (nEnd === undefined) {
        return;
      }
      const dateBegin = await promptOptionalText('Отчёт по хранилищу', 'Начальная дата');
      if (dateBegin === undefined) {
        return;
      }
      const dateEnd = await promptOptionalText('Отчёт по хранилищу', 'Конечная дата');
      if (dateEnd === undefined) {
        return;
      }
      const configurationVersion = await promptOptionalText(
        'Отчёт по хранилищу',
        'Фильтр по номеру версии конфигурации'
      );
      if (configurationVersion === undefined) {
        return;
      }

      const flags = await pickReportFlags();
      if (!flags) {
        return;
      }

      await runRepositoryCliCommand({
        command: 'repository-report',
        target,
        extraArgs: [
          '-File', fileUri.fsPath,
          ...(nBegin.trim() ? ['-NBegin', nBegin.trim()] : []),
          ...(nEnd.trim() ? ['-NEnd', nEnd.trim()] : []),
          ...(dateBegin.trim() ? ['-DateBegin', dateBegin.trim()] : []),
          ...(dateEnd.trim() ? ['-DateEnd', dateEnd.trim()] : []),
          ...(configurationVersion.trim() ? ['-ConfigurationVersion', configurationVersion.trim()] : []),
          '-ReportFormat', format,
          ...flags.flatMap((flag) => [`-${flag}`]),
        ],
        progressTitle: title,
        progressStartMessage: 'Строю отчёт по истории хранилища...',
        successMessage: `Отчёт по хранилищу "${target.displayName}" сформирован.`,
        errorTitle: `Ошибка построения отчёта по хранилищу "${target.displayName}".`,
        failureOperation: 'построении отчёта по хранилищу',
      }, toCliServices(services), deps.runRepositoryCli, deps.notifyBusy);
    }),

    vscode.commands.registerCommand('onecdev.repository.setLabel', async (node: NodeArg) => {
      const resolved = requireFreeRootTarget(services, deps, node, 'Установка метки', true);
      if (!resolved) {
        return;
      }
      const { target, title } = resolved;

      const labelName = await promptRequiredText('Установка метки', 'Имя метки');
      if (!labelName) {
        return;
      }
      const version = await promptOptionalText('Установка метки', 'Версия. Оставьте пустым для текущей.');
      if (version === undefined) {
        return;
      }
      const comment = await promptOptionalText('Установка метки', 'Комментарий к метке');
      if (comment === undefined) {
        return;
      }

      await runRepositoryCliCommand({
        command: 'repository-set-label',
        target,
        extraArgs: [
          '-LabelName', labelName,
          ...(version.trim() ? ['-Version', version.trim()] : []),
          ...(comment.trim() ? ['-Comment', comment.trim()] : []),
        ],
        progressTitle: title,
        progressStartMessage: 'Устанавливаю метку версии в хранилище...',
        successMessage: `Метка "${labelName}" установлена для "${target.displayName}".`,
        errorTitle: `Ошибка установки метки для "${target.displayName}".`,
        failureOperation: 'установке метки хранилища',
      }, toCliServices(services), deps.runRepositoryCli, deps.notifyBusy);
    })
  );
}

async function pickRights(): Promise<RightsPickItem['value'] | undefined> {
  const items: RightsPickItem[] = [
    {
      label: 'Administration',
      description: 'Полный административный доступ к хранилищу',
      value: 'Administration',
    },
    {
      label: 'ManageConfigurationVersions',
      description: 'Управление версиями и метками',
      value: 'ManageConfigurationVersions',
    },
    {
      label: 'LockObjects',
      description: 'Захват, освобождение и помещение объектов',
      value: 'LockObjects',
    },
    {
      label: 'ReadOnly',
      description: 'Только чтение истории и версий',
      value: 'ReadOnly',
    },
  ];
  const picked = await vscode.window.showQuickPick(items, {
    title: 'Права пользователя хранилища',
    placeHolder: 'Выберите набор прав',
    ignoreFocusOut: true,
  });
  return picked?.value;
}

async function pickReportFormat(): Promise<'txt' | 'mxl' | undefined> {
  const picked = await vscode.window.showQuickPick([
    { label: 'txt', description: 'Текстовый отчёт' },
    { label: 'mxl', description: 'Табличный документ 1С' },
  ], {
    title: 'Формат отчёта по хранилищу',
    placeHolder: 'Выберите формат файла отчёта',
    ignoreFocusOut: true,
  });

  if (picked?.label === 'txt' || picked?.label === 'mxl') {
    return picked.label;
  }
  return undefined;
}

async function pickReportFlags(): Promise<ReportFlagItem['flag'][] | undefined> {
  const items: ReportFlagItem[] = [
    {
      label: 'Группировать по объектам',
      description: 'Параметр GroupByObject',
      flag: 'GroupByObject',
    },
    {
      label: 'Группировать по комментариям',
      description: 'Параметр GroupByComment',
      flag: 'GroupByComment',
    },
    {
      label: 'Исключить версии с метками',
      description: 'Параметр DoNotIncludeVersionsWithLabels',
      flag: 'DoNotIncludeVersionsWithLabels',
    },
    {
      label: 'Включить только версии с метками',
      description: 'Параметр IncludeOnlyVersionsWithLabels',
      flag: 'IncludeOnlyVersionsWithLabels',
    },
    {
      label: 'Включать строки комментариев с //',
      description: 'Параметр IncludeCommentLinesWithDoubleSlash',
      flag: 'IncludeCommentLinesWithDoubleSlash',
    },
  ];

  const picked = await vscode.window.showQuickPick(items, {
    title: 'Дополнительные параметры отчёта',
    placeHolder: 'Можно выбрать несколько флагов или не выбирать ни одного',
    canPickMany: true,
    ignoreFocusOut: true,
  });
  return picked?.map((item) => item.flag);
}

function sanitizeFileName(value: string): string {
  return value.replace(/[\\/:*?"<>|]/g, '_');
}
