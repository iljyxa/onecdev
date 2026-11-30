import * as vscode from 'vscode';
import type { ChangedConfiguration } from '../../../infra/fs/ConfigurationChangeDetector';
import type { ConfigurationTarget } from './configurationTargetSelection';

export function pickImportTargets(targets: ConfigurationTarget[]): Promise<ConfigurationTarget[] | undefined> {
  return pickConfigurationTargets(targets, {
    title: 'Что импортировать',
    placeholder: 'Выберите конфигурации для импорта из базы',
    selectAllLabel: '$(check-all) Все',
    preselectSingle: true,
    detail: (target) => target.rootPath,
  });
}

export function pickChangedConfigurations(changed: ChangedConfiguration[]): Promise<ChangedConfiguration[] | undefined> {
  return pickConfigurationTargets(changed, {
    title: 'Что обновлять',
    placeholder: 'Выберите конфигурации для обновления',
    selectAllLabel: '$(check-all) Все изменённые',
    detail: (target) => `${String(target.changedFilesCount)} изменённых файлов`,
  });
}

interface ConfigurationPickItem<T> extends vscode.QuickPickItem {
  target?: T;
  selectAll?: boolean;
}

function pickConfigurationTargets<T extends ConfigurationTarget>(
  targets: T[],
  options: {
    title: string;
    placeholder: string;
    selectAllLabel: string;
    preselectSingle?: boolean;
    detail: (target: T) => string;
  }
): Promise<T[] | undefined> {
  return new Promise((resolve) => {
    const quickPick = vscode.window.createQuickPick<ConfigurationPickItem<T>>();
    let resolved = false;
    const selectAllItem: ConfigurationPickItem<T> = {
      label: options.selectAllLabel,
      description: String(targets.length),
      selectAll: true,
    };
    const targetItems = targets.map((target): ConfigurationPickItem<T> => ({
      label: `${target.kind === 'cf' ? '$(database)' : '$(extensions)'} ${target.name}`,
      description: target.kind === 'cf' ? 'Основная конфигурация' : 'Расширение',
      detail: options.detail(target),
      target,
    }));

    let applyingSelectAll = false;
    let selectAllActive = false;
    quickPick.canSelectMany = true;
    quickPick.title = options.title;
    quickPick.placeholder = options.placeholder;
    quickPick.items = [selectAllItem, ...targetItems];
    quickPick.selectedItems = options.preselectSingle && targets.length === 1 ? targetItems : [];

    quickPick.onDidChangeSelection((selection) => {
      if (applyingSelectAll) {
        return;
      }
      const hasSelectAll = selection.some((item) => item.selectAll);
      const selectedTargets = selection.filter((item) => item.target);
      if (hasSelectAll && !selectAllActive) {
        applyingSelectAll = true;
        quickPick.selectedItems = [selectAllItem, ...targetItems];
        selectAllActive = true;
        applyingSelectAll = false;
        return;
      }
      if (hasSelectAll && selectAllActive && selectedTargets.length < targetItems.length) {
        applyingSelectAll = true;
        quickPick.selectedItems = selectedTargets;
        selectAllActive = false;
        applyingSelectAll = false;
        return;
      }
      if (!hasSelectAll && selectedTargets.length === targetItems.length) {
        applyingSelectAll = true;
        quickPick.selectedItems = [selectAllItem, ...targetItems];
        selectAllActive = true;
        applyingSelectAll = false;
        return;
      }
      selectAllActive = hasSelectAll;
    });

    quickPick.onDidAccept(() => {
      const selected = quickPick.selectedItems;
      const result = selected.some((item) => item.selectAll)
        ? targets
        : selected
            .map((item) => item.target)
            .filter((item): item is T => Boolean(item));
      resolved = true;
      quickPick.hide();
      resolve(result);
    });
    quickPick.onDidHide(() => {
      quickPick.dispose();
      if (!resolved) {
        resolve(undefined);
      }
    });
    quickPick.show();
  });
}
