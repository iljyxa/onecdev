import * as vscode from 'vscode';

export type UiInteractionApi =
  | 'showInformationMessage'
  | 'showWarningMessage'
  | 'showErrorMessage'
  | 'showQuickPick'
  | 'showInputBox'
  | 'createQuickPick'
  | 'createInputBox'
  | 'showOpenDialog'
  | 'showSaveDialog'
  | 'showWorkspaceFolderPick'
  | 'executeCommand';

export interface UiInteractionViolation {
  readonly api: UiInteractionApi;
  readonly command?: string;
  readonly args: readonly unknown[];
}

type DialogMethod =
  | 'showInformationMessage'
  | 'showWarningMessage'
  | 'showErrorMessage'
  | 'showQuickPick'
  | 'showInputBox'
  | 'showOpenDialog'
  | 'showSaveDialog'
  | 'showWorkspaceFolderPick';

const DIALOG_METHODS: readonly DialogMethod[] = [
  'showInformationMessage',
  'showWarningMessage',
  'showErrorMessage',
  'showQuickPick',
  'showInputBox',
  'showOpenDialog',
  'showSaveDialog',
  'showWorkspaceFolderPick',
];

/** Команды, которые открывают интерактивный UI и недопустимы в MCP-сценариях. */
const UI_COMMANDS: ReadonlySet<string> = new Set([
  'vscode.diff',
  'workbench.action.openSettings',
  'onecdev.configureEnvironment',
]);

type WindowSlot =
  | DialogMethod
  | 'createQuickPick'
  | 'createInputBox';

type MutableWindow = Record<WindowSlot, unknown>;
type ExecuteCommand = (...args: unknown[]) => Thenable<unknown>;

function passiveEvent<T>(): vscode.Event<T> {
  return () => ({ dispose: (): void => undefined });
}

function createPassiveQuickPick<T extends vscode.QuickPickItem>(): vscode.QuickPick<T> {
  // Заглушка не показывает UI, но сохраняет минимальный контракт QuickPick,
  // чтобы код после ошибочного вызова не падал на отсутствующем методе.
  return {
    activeItems: [],
    items: [],
    selectedItems: [],
    value: '',
    placeholder: '',
    title: '',
    busy: false,
    enabled: true,
    ignoreFocusOut: false,
    matchOnDescription: false,
    matchOnDetail: false,
    onDidChangeActive: passiveEvent(),
    onDidChangeSelection: passiveEvent(),
    onDidChangeValue: passiveEvent(),
    onDidAccept: passiveEvent(),
    onDidHide: passiveEvent(),
    onDidTriggerButton: passiveEvent(),
    onDidTriggerItemButton: passiveEvent(),
    show: (): void => undefined,
    hide: (): void => undefined,
    dispose: (): void => undefined,
  } as unknown as vscode.QuickPick<T>;
}

function createPassiveInputBox(): vscode.InputBox {
  return {
    value: '',
    placeholder: '',
    prompt: '',
    password: false,
    validationMessage: undefined,
    onDidChangeValue: passiveEvent(),
    onDidAccept: passiveEvent(),
    onDidHide: passiveEvent(),
    show: (): void => undefined,
    hide: (): void => undefined,
    dispose: (): void => undefined,
  } as unknown as vscode.InputBox;
}

function formatArgs(args: readonly unknown[]): string {
  try {
    return JSON.stringify(args);
  } catch {
    return '[несериализуемые аргументы]';
  }
}

function describeViolation(violation: UiInteractionViolation): string {
  const target = violation.command === undefined
    ? violation.api
    : `${violation.api}(${violation.command})`;
  return violation.args.length === 0 ? target : `${target}: ${formatArgs(violation.args)}`;
}

/**
 * Перехватчик интерактивного UI VS Code для тестов MCP-сценариев.
 *
 * Подменяет диалоговые методы `vscode.window`, создание QuickPick/InputBox и
 * запрещённые UI-команды `executeCommand`, фиксируя вызовы без показа реального
 * интерфейса. `withProgress` остаётся нетронутым — пассивный прогресс допустим.
 * Обязательно освобождать через `dispose()` в teardown, чтобы вернуть исходные
 * методы для последующих suite'ов.
 */
export class UiInteractionGuard {
  private readonly recorded: UiInteractionViolation[] = [];
  private readonly originalWindow = new Map<WindowSlot, unknown>();
  private originalExecuteCommand: unknown;
  private disposed = false;

  constructor() {
    const windowRef = vscode.window as unknown as MutableWindow;
    const commandsRef = vscode.commands as unknown as { executeCommand: unknown };

    for (const method of DIALOG_METHODS) {
      this.originalWindow.set(method, windowRef[method]);
      windowRef[method] = (...args: unknown[]): Promise<undefined> => {
        this.record({ api: method, args: [...args] });
        return Promise.resolve(undefined);
      };
    }

    this.originalWindow.set('createQuickPick', windowRef.createQuickPick);
    windowRef.createQuickPick = (...args: unknown[]): vscode.QuickPick<vscode.QuickPickItem> => {
      this.record({ api: 'createQuickPick', args: [...args] });
      return createPassiveQuickPick();
    };

    this.originalWindow.set('createInputBox', windowRef.createInputBox);
    windowRef.createInputBox = (...args: unknown[]): vscode.InputBox => {
      this.record({ api: 'createInputBox', args: [...args] });
      return createPassiveInputBox();
    };

    this.originalExecuteCommand = commandsRef.executeCommand;
    const originalExecute = commandsRef.executeCommand as ExecuteCommand;
    commandsRef.executeCommand = (...args: unknown[]): Thenable<unknown> => {
      const command = typeof args[0] === 'string' ? args[0] : undefined;
      if (command !== undefined && UI_COMMANDS.has(command)) {
        this.record({ api: 'executeCommand', command, args: [...args] });
        return Promise.resolve(undefined);
      }
      return originalExecute(...args);
    };
  }

  get violations(): readonly UiInteractionViolation[] {
    return this.recorded;
  }

  assertNoUi(): void {
    if (this.recorded.length === 0) {
      return;
    }
    const details = this.recorded.map(describeViolation).join('; ');
    throw new Error(`Обнаружены вызовы интерактивного UI: ${details}`);
  }

  reset(): void {
    this.recorded.length = 0;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    const windowRef = vscode.window as unknown as MutableWindow;
    for (const [method, original] of this.originalWindow) {
      windowRef[method] = original;
    }
    const commandsRef = vscode.commands as unknown as { executeCommand: unknown };
    commandsRef.executeCommand = this.originalExecuteCommand;
  }

  private record(violation: UiInteractionViolation): void {
    this.recorded.push(violation);
  }
}
