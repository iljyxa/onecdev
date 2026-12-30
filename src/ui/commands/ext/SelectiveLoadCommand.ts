import * as vscode from 'vscode';
import type { CommandServices } from '../_shared';
import { groupSelectiveLoadChanges } from '../../../infra/repository/SelectiveLoad';
import { isRootLockName } from '../../../infra/repository/RepositoryObjectNames';
import type { RepositoryTarget } from '../../../infra/repository/RepositoryService';
import { notifyConfigurationOperationBusy } from './configurationOperationBusy';
import { runExclusiveConfigurationOperation } from './configurationOperation';
import type { ExtensionCommandsDeps } from './ExtensionCommands';

interface ObjectItem extends vscode.QuickPickItem {
  target: RepositoryTarget;
  name: string;
}

export const SELECTIVE_LOAD_TITLE = 'Загрузить изменённые объекты в базу';

export async function loadSelectedObjects(services: CommandServices, deps: Pick<ExtensionCommandsDeps, 'updateMainConfiguration' | 'updateExtension'>): Promise<void> {
  if (services.configurationOperationGuard.heldBy !== undefined) {
    notifyConfigurationOperationBusy();
    return;
  }
  const items: ObjectItem[] = [];
  for (const entry of services.treeProvider.getEntries()) {
    const target = services.repositoryService.resolveTargetByConfigRoot(entry.rootPath);
    if (!target) { continue; }
    const changes = await services.scanUnloadedChanges(entry);
    for (const object of groupSelectiveLoadChanges(target, changes.changed, changes.deleted)) {
      items.push({
        target,
        name: object.name,
        label: isRootLockName(object.name) ? target.displayName : object.name,
        description: target.displayName,
        detail: `${String(object.changed.length)} изменённых, ${String(object.deleted.length)} удалённых файлов`,
      });
    }
  }
  if (items.length === 0) {
    void vscode.window.showInformationMessage('Объектов с незагруженными изменениями не обнаружено.');
    return;
  }
  const selected = await vscode.window.showQuickPick(items, { title: SELECTIVE_LOAD_TITLE, canPickMany: true, matchOnDescription: true });
  if (!selected?.length) { return; }
  await runExclusiveConfigurationOperation({
    title: SELECTIVE_LOAD_TITLE,
    startMessage: 'Подготовка частичной загрузки',
    successMessage: 'Выборочная загрузка завершена.',
    services,
    afterSuccess: services.refreshChangedConfigurationState,
    afterFailure: services.refreshChangedConfigurationState,
  }, async hooks => {
    const targets = new Set(selected.map(item => item.target));
    for (const target of targets) {
      const names = selected.filter(item => item.target === target).map(item => item.name);
      const update = target.configKind === 'cf' ? deps.updateMainConfiguration : deps.updateExtension;
      if (!await update(
        target.displayName,
        target.configRoot,
        services.workspaceFolder,
        services.outputChannel,
        services.projectSecretStorage,
        false,
        hooks,
        names
      )) {
        return false;
      }
    }
    return true;
  });
}
