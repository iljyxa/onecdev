import * as vscode from 'vscode';
import {
  PlatformCheckError,
  defaultPlatformCheckTargetLabel,
  listPlatformCheckTargets,
  resolvePlatformCheckTargetFromNode,
  runPlatformCheck,
  selectPlatformCheckV8Path,
  type PlatformCheckMode,
  type PlatformCheckRunResult,
  type PlatformCheckTarget,
} from '../../../infra/platform';
import type { PlatformDiagnosticsPublisher } from '../../diagnostics/PlatformDiagnosticsPublisher';
import type { CommandServices, NodeArg } from '../_shared';
import { notifyConfigurationOperationBusy } from '../ext/configurationOperationBusy';

export const PLATFORM_CHECK_COMMAND_IDS = {
  syntax: 'onecdev.platformCheck.syntax',
  configuration: 'onecdev.platformCheck.configuration',
} as const;

const COMMAND_TITLES: Readonly<Record<PlatformCheckMode, string>> = {
  syntax: '1С: Синтаксический контроль',
  configuration: '1С: Проверка конфигурации',
};

export type PlatformCheckCommandStatus = 'done' | 'diagnostics' | 'canceled' | 'busy' | 'failed';

export interface PlatformCheckCommandOutcome {
  readonly status: PlatformCheckCommandStatus;
  readonly errors?: number;
  readonly warnings?: number;
  readonly message?: string;
}

export interface PlatformCheckCommandDeps {
  readonly runCheck?: typeof runPlatformCheck;
  readonly pickTarget?: (services: CommandServices) => Promise<PlatformCheckTarget | undefined>;
  readonly publisher?: PlatformDiagnosticsPublisher;
}

export function registerPlatformCheckCommands(
  context: vscode.ExtensionContext,
  services: CommandServices,
  deps: PlatformCheckCommandDeps = {}
): void {
  const publisher = deps.publisher ?? services.platformDiagnosticsPublisher;
  context.subscriptions.push(
    vscode.commands.registerCommand(PLATFORM_CHECK_COMMAND_IDS.syntax, async (node?: NodeArg) => {
      await executePlatformCheck(services, 'syntax', node, deps, publisher);
    }),
    vscode.commands.registerCommand(PLATFORM_CHECK_COMMAND_IDS.configuration, async (node?: NodeArg) => {
      await executePlatformCheck(services, 'configuration', node, deps, publisher);
    })
  );
}

export async function executePlatformCheck(
  services: CommandServices,
  mode: PlatformCheckMode,
  node: NodeArg | undefined,
  deps: PlatformCheckCommandDeps,
  publisher: PlatformDiagnosticsPublisher
): Promise<PlatformCheckCommandOutcome> {
  if (services.configurationOperationGuard.isBusy) {
    notifyConfigurationOperationBusy();
    return { status: 'busy' };
  }
  const target = resolvePlatformCheckTargetFromNode(node)
    ?? await (deps.pickTarget ?? pickPlatformCheckTarget)(services);
  if (!target) {
    return { status: 'canceled' };
  }

  const title = COMMAND_TITLES[mode];
  const lease = services.configurationOperationGuard.tryAcquire(title);
  if (!lease) {
    notifyConfigurationOperationBusy();
    return { status: 'busy' };
  }
  publisher.clear();

  let result: PlatformCheckRunResult | undefined;
  let failure: unknown;
  try {
    const v8Path = await resolvePlatformV8Path(services);
    const runCheck = deps.runCheck ?? runPlatformCheck;
    result = await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title,
      cancellable: true,
    }, (progress, token) => {
      progress.report({ message: 'подготовка временной базы...' });
      return runCheck({
        v8Path,
        projectRoot: services.workspaceFolder.uri.fsPath,
        configDir: target.configRoot,
        target: target.kind,
        ...(target.extensionName ? { extensionName: target.extensionName } : {}),
        mode,
        cancellationToken: token,
        onStage: (event) => progress.report({ message: event.message }),
        log: (line) => services.outputChannel.appendLine(line),
      });
    });
  } catch (error) {
    failure = error;
  } finally {
    lease.release();
  }

  if (failure !== undefined) {
    return handleFailure(services, title, failure);
  }
  if (!result) {
    return { status: 'failed', message: 'Проверка не вернула результат.' };
  }

  publisher.publish(target.configRoot, result.diagnostics);
  return reportResult(services, title, target, result);
}

async function pickPlatformCheckTarget(services: CommandServices): Promise<PlatformCheckTarget | undefined> {
  const targets = listPlatformCheckTargets(services.workspaceFolder.uri.fsPath);
  if (targets.length === 0) {
    void vscode.window.showWarningMessage(
      'В проекте не найдены исходники конфигурации (src/cf) или расширений (src/cfe).'
    );
    return undefined;
  }
  if (targets.length === 1) {
    return targets[0];
  }
  const picked = await vscode.window.showQuickPick(
    targets.map((target) => ({
      label: target.label,
      description: target.configRoot,
      target,
    })),
    { title: 'Что проверить платформой 1С?', placeHolder: 'Выберите конфигурацию или расширение' }
  );
  return picked?.target;
}

async function resolvePlatformV8Path(services: CommandServices): Promise<string> {
  try {
    const settings = await services.projectEnvironmentService.getLaunchSettings();
    return selectPlatformCheckV8Path(settings.platformPath, settings.v8Version);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    services.outputChannel.appendLine(`[platform-check][warn] Не удалось прочитать настройки окружения: ${message}`);
    return '';
  }
}

function handleFailure(
  services: CommandServices,
  title: string,
  error: unknown
): PlatformCheckCommandOutcome {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof PlatformCheckError && error.code === 'canceled') {
    services.outputChannel.appendLine(`[platform-check] ${message}`);
    void vscode.window.showInformationMessage(`${title}: ${message}`);
    return { status: 'canceled', message };
  }
  services.outputChannel.appendLine(`[platform-check][error] ${message}`);
  void vscode.window.showErrorMessage(`${title}: ${message}`, 'Открыть журнал').then((action) => {
    if (action === 'Открыть журнал') {
      services.outputChannel.show(true);
    }
  });
  return { status: 'failed', message };
}

function reportResult(
  services: CommandServices,
  title: string,
  target: PlatformCheckTarget,
  result: PlatformCheckRunResult
): PlatformCheckCommandOutcome {
  const errors = result.diagnostics.filter((item) => item.severity === 'error').length;
  const warnings = result.diagnostics.length - errors;
  const targetLabel = defaultPlatformCheckTargetLabel(target);
  services.outputChannel.appendLine(
    `[platform-check] ${title}: ${targetLabel}, ошибок ${String(errors)}, предупреждений ${String(warnings)}.`
  );
  for (const item of result.diagnostics) {
    const location = item.relativePath ?? item.objectPath;
    const position = item.line === undefined
      ? ''
      : `:${String(item.line)}${item.column === undefined ? '' : `:${String(item.column)}`}`;
    services.outputChannel.appendLine(
      `[platform-check][${item.severity}] ${location}${position}: ${item.message}`
    );
  }
  if (errors === 0 && warnings === 0) {
    services.outputChannel.appendLine('[platform-check] Ошибок не обнаружено.');
    void vscode.window.showInformationMessage(`${title}: ошибок не обнаружено.`);
    return { status: 'done', errors: 0, warnings: 0 };
  }
  const summary = `ошибок ${String(errors)}, предупреждений ${String(warnings)}`;
  services.outputChannel.appendLine(`[platform-check] Обнаружено: ${summary}.`);
  void vscode.window.showWarningMessage(
    `${title}: обнаружено ${summary}. Подробности — в панели «Проблемы».`
  );
  return {
    status: errors > 0 ? 'diagnostics' : 'done',
    errors,
    warnings,
  };
}
