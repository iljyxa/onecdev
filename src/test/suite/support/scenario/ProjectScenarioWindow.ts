import * as vscode from 'vscode';
import type { ProjectScenarioStand } from './ProjectScenarioStand';

interface WindowStubs {
  showInformationMessage: typeof vscode.window.showInformationMessage;
  showWarningMessage: typeof vscode.window.showWarningMessage;
  showErrorMessage: typeof vscode.window.showErrorMessage;
  showQuickPick: typeof vscode.window.showQuickPick;
  showInputBox: typeof vscode.window.showInputBox;
}

/**
 * Подменяет модальные диалоги `vscode.window` для сценарного стенда: сообщения
 * складываются в наблюдаемые массивы стенда, а ответы пользователя берутся из
 * `stand.dialogs`. Возвращает функцию восстановления исходных методов.
 */
export function installProjectScenarioWindowStubs(
  getStand: () => ProjectScenarioStand | undefined
): () => void {
  const windowRef = vscode.window as WindowStubs;
  const originals: WindowStubs = {
    showInformationMessage: windowRef.showInformationMessage,
    showWarningMessage: windowRef.showWarningMessage,
    showErrorMessage: windowRef.showErrorMessage,
    showQuickPick: windowRef.showQuickPick,
    showInputBox: windowRef.showInputBox,
  };

  windowRef.showInformationMessage = (message: string) => {
    getStand()?.infoMessages.push(message);
    return Promise.resolve(undefined);
  };

  windowRef.showWarningMessage = (message: string) => {
    getStand()?.warnings.push(message);
    return Promise.resolve(undefined);
  };

  windowRef.showErrorMessage = (message: string) => {
    getStand()?.errors.push(message);
    return Promise.resolve(undefined);
  };

  windowRef.showQuickPick = (async (
    items: readonly vscode.QuickPickItem[] | Thenable<readonly vscode.QuickPickItem[]>,
    options?: vscode.QuickPickOptions
  ) => {
    const stand = getStand();
    if (!stand) {
      return undefined;
    }
    stand.dialogRequests.push('quickPick');
    const resolved = await Promise.resolve(items);
    stand.quickPickRequests.push(resolved);
    return stand.dialogs.quickPick(resolved, options);
  }) as unknown as typeof vscode.window.showQuickPick;

  windowRef.showInputBox = (options?: vscode.InputBoxOptions) => {
    const stand = getStand();
    if (!stand || !options) {
      return Promise.resolve(undefined);
    }
    stand.dialogRequests.push('inputBox');
    stand.inputBoxRequests.push(options);
    return Promise.resolve(stand.dialogs.inputBox(options));
  };

  return (): void => {
    windowRef.showInformationMessage = originals.showInformationMessage;
    windowRef.showWarningMessage = originals.showWarningMessage;
    windowRef.showErrorMessage = originals.showErrorMessage;
    windowRef.showQuickPick = originals.showQuickPick;
    windowRef.showInputBox = originals.showInputBox;
  };
}
