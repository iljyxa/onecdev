import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { planExtensionChoices } from '../../../infra/environment';
import { pathKey } from '../../../infra/fs/PathKey';
import { describeFsError, removePathWithRetries } from '../../../infra/fs/PathRemoval';
import type { CommandServices } from '../_shared';
import type { listConnectedDatabaseExtensions, runDecompileExtension } from './ExtensionCommandRunner';
import { type ConfigurationCommandOutcome, failedOutcome } from './configurationCommandOutcome';
import { runExclusiveConfigurationOperation, showConfigurationCommandError } from './configurationOperation';
import { notifyConfigurationOperationBusy } from './configurationOperationBusy';

export interface ConnectExtensionDeps {
  readonly listDatabaseExtensions: typeof listConnectedDatabaseExtensions;
  readonly decompileExtension: typeof runDecompileExtension;
}

export async function connectExtension(
  services: CommandServices,
  deps: ConnectExtensionDeps
): Promise<ConfigurationCommandOutcome> {
  // Запрос списка расширений — отдельный запуск Конфигуратора и выбор
  // пользователя; при занятом guard'е подключение всё равно не стартует.
  const heldBy = services.configurationOperationGuard.heldBy;
  if (heldBy !== undefined) {
    notifyConfigurationOperationBusy();
    return { status: 'busy', heldBy };
  }

  const selection = await resolveExtensionNameToConnect(services, deps.listDatabaseExtensions);
  if (typeof selection !== 'string') {
    return selection;
  }
  const normalizedExtensionName = selection;

  const extensionRoot = path.join(services.workspaceFolder.uri.fsPath, 'src', 'cfe', normalizedExtensionName);
  if (!isPathInside(extensionRoot, path.join(services.workspaceFolder.uri.fsPath, 'src', 'cfe'))) {
    const error = 'Имя расширения приводит к пути вне src/cfe.';
    await vscode.window.showErrorMessage(error);
    return failedOutcome([], { error });
  }
  if (fs.existsSync(extensionRoot)) {
    const error = `Каталог расширения уже существует: ${extensionRoot}`;
    await vscode.window.showErrorMessage(error);
    return failedOutcome([], { error });
  }

  const outcome = await runExclusiveConfigurationOperation(
    {
      title: `Подключение расширения ${normalizedExtensionName}`,
      startMessage: 'подготовка',
      services,
      reloadEntriesAfterSuccess: true,
      afterSuccess: () => {
        services.markConfigurationsClean([extensionRoot]);
        services.bslAnalyzerConfigService.updateSource(getConnectedExtensionRoots(services, extensionRoot));
      },
      afterFailure: async () => {
        // Каталог под watcher'ами проекта: на Windows удаление упирается в чужие дескрипторы.
        // Неудача не должна срывать перезагрузку дерева — остаток каталога виден пользователю (#111).
        try {
          removePathWithRetries(extensionRoot);
        } catch (error) {
          services.outputChannel.appendLine(
            `[actions][warn] Не удалось удалить каталог расширения ${extensionRoot}: ${describeFsError(error)}`
          );
        }
        await services.reloadEntries();
      },
    },
    hooks => {
      // Каталог создаётся только под захваченным guard'ом: при отказе в
      // захвате afterFailure не вызывается, и пустой src/cfe/<имя> остался
      // бы, блокируя повторное подключение того же расширения.
      fs.mkdirSync(extensionRoot, { recursive: true });
      return deps.decompileExtension(
        normalizedExtensionName,
        extensionRoot,
        services.workspaceFolder,
        services.outputChannel,
        hooks
      );
    }
  );
  return outcome.status === 'done' ? { status: 'done', completed: [normalizedExtensionName] } : outcome;
}

function getConnectedExtensionRoots(services: CommandServices, extensionRoot: string): string[] {
  const roots = new Set(
    services.treeProvider
      .getEntries()
      .filter((entry) => entry.kind === 'cfe')
      .map((entry) => entry.rootPath)
  );
  roots.add(extensionRoot);
  return [...roots];
}

/**
 * Определяет имя расширения для подключения ТОЛЬКО из списка расширений базы,
 * полученного через `DumpDBCfgList` (уже подключённые отфильтрованы). Ручного
 * ввода нет: если список недоступен (нет подключения к базе / старая платформа),
 * в базе нет расширений или все они уже подключены — подключение невозможно, и
 * причина явно сообщается пользователю. Ветвящаяся логика выбора вынесена в
 * чистую `planExtensionChoices`; здесь — только диалоги vscode.
 */
async function resolveExtensionNameToConnect(
  services: CommandServices,
  listDatabaseExtensions: ConnectExtensionDeps['listDatabaseExtensions']
): Promise<string | ConfigurationCommandOutcome> {
  const workspaceRoot = services.workspaceFolder.uri.fsPath;
  let dbNames: string[] | undefined;
  try {
    dbNames = await listDatabaseExtensions(services.workspaceFolder, services.outputChannel);
  } catch (error) {
    showConfigurationCommandError('Не удалось получить список расширений из базы.', error, services);
    return failedOutcome([], { error });
  }

  if (dbNames === undefined) {
    const error = 'Не удалось получить список расширений из базы. Проверьте подключение к базе (env.json) и версию платформы — список расширений доступен начиная с 8.3.11.';
    await vscode.window.showErrorMessage(error);
    return failedOutcome([], { error });
  }
  if (dbNames.length === 0) {
    await vscode.window.showInformationMessage('В подключённой базе нет расширений.');
    return { status: 'no-targets' };
  }

  const connectedNames = readConnectedExtensionFolderNames(workspaceRoot);
  const plan = planExtensionChoices(dbNames, connectedNames);
  if (plan.allConnected) {
    await vscode.window.showInformationMessage('Все расширения базы уже подключены.');
    return { status: 'no-targets' };
  }

  const picked = await vscode.window.showQuickPick(plan.selectable, {
    title: 'Подключить расширение',
    placeHolder: 'Выберите расширение из базы',
  });
  if (!picked) {
    return { status: 'cancelled' };
  }
  return picked;
}

function readConnectedExtensionFolderNames(workspaceRoot: string): string[] {
  const cfeRoot = path.join(workspaceRoot, 'src', 'cfe');
  try {
    return fs
      .readdirSync(cfeRoot)
      .filter((name) => isDirectory(path.join(cfeRoot, name)));
  } catch {
    return [];
  }
}

function isPathInside(filePath: string, rootPath: string): boolean {
  const normalizedFilePath = pathKey(filePath);
  const normalizedRootPath = pathKey(rootPath);
  const relative = path.relative(normalizedRootPath, normalizedFilePath);
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function isDirectory(directoryPath: string): boolean {
  try {
    return fs.statSync(directoryPath).isDirectory();
  } catch {
    return false;
  }
}
