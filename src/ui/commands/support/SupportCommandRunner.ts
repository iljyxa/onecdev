import * as fs from 'fs';
import * as path from 'path';
import type * as vscode from 'vscode';
import {
  validateDistributionRequest,
  validateSupportUpdateFile,
} from '../../../infra/support/SupportPlatformService';
import {
  parseSupportMergePlan,
  type SupportMergeChoice,
  type SupportMergePlan,
} from '../../../infra/support/SupportMergePlanner';
import { runInternalCliCommand } from '../ext/ExtensionCommandRunner';

export interface SupportRunnerContext {
  readonly workspaceFolder: vscode.WorkspaceFolder;
  readonly outputChannel: vscode.OutputChannel;
  readonly silent?: boolean;
}

export interface RunSupportCompareOptions extends SupportRunnerContext {
  readonly configRoot: string;
  readonly vendorFile?: string;
  readonly planFile: string;
  readonly workDir?: string;
  readonly v8Path?: string;
}

export interface RunSupportPrepareUpdateOptions extends SupportRunnerContext {
  readonly configRoot: string;
  readonly updateFile: string;
  readonly planFile: string;
  readonly workDir?: string;
  readonly v8Path?: string;
}

export interface RunSupportApplyOptions extends SupportRunnerContext {
  readonly planFile: string;
  readonly decisions?: Readonly<Record<string, SupportMergeChoice>>;
}

export interface RunSupportDistributionOptions extends SupportRunnerContext {
  readonly configRoot: string;
  readonly outputCf: string;
  readonly outputCfu?: string;
  readonly previousCf?: string;
  readonly overwrite?: boolean;
  readonly v8Path?: string;
}

export function buildSupportCompareCliArgs(options: RunSupportCompareOptions): string[] {
  return [
    'support-compare',
    '-ConfigRoot',
    options.configRoot,
    '-ProjectRoot',
    options.workspaceFolder.uri.fsPath,
    ...(options.vendorFile ? ['-VendorFile', options.vendorFile] : []),
    '-PlanFile',
    options.planFile,
    ...(options.workDir ? ['-WorkDir', options.workDir] : []),
    ...(options.v8Path ? ['-V8Path', options.v8Path] : []),
  ];
}

export function buildSupportPrepareUpdateCliArgs(options: RunSupportPrepareUpdateOptions): string[] {
  return [
    'support-prepare-update',
    '-ConfigRoot',
    options.configRoot,
    '-ProjectRoot',
    options.workspaceFolder.uri.fsPath,
    '-UpdateFile',
    options.updateFile,
    '-PlanFile',
    options.planFile,
    ...(options.workDir ? ['-WorkDir', options.workDir] : []),
    ...(options.v8Path ? ['-V8Path', options.v8Path] : []),
  ];
}

export function buildSupportApplyCliArgs(options: RunSupportApplyOptions, decisionsFile?: string): string[] {
  return [
    'support-apply-update',
    '-PlanFile',
    options.planFile,
    '-ProjectRoot',
    options.workspaceFolder.uri.fsPath,
    ...(decisionsFile ? ['-DecisionsFile', decisionsFile] : []),
  ];
}

export function buildSupportDistributionCliArgs(options: RunSupportDistributionOptions): string[] {
  return [
    'support-create-distribution',
    '-ConfigRoot',
    options.configRoot,
    '-ProjectRoot',
    options.workspaceFolder.uri.fsPath,
    '-OutputCf',
    options.outputCf,
    ...(options.outputCfu ? ['-OutputCfu', options.outputCfu] : []),
    ...(options.previousCf ? ['-PreviousCf', options.previousCf] : []),
    ...(options.overwrite ? ['-Overwrite'] : []),
    ...(options.v8Path ? ['-V8Path', options.v8Path] : []),
  ];
}

/* c8 ignore start -- запуск внутреннего CLI и платформы 1С в CI недоступен: тесты покрывают сборку аргументов, а логика плана/слияния/применения проверяется напрямую в infra/support. */
interface PrepareCliOptions {
  readonly cliArgs: string[];
  readonly progressTitle: string;
  readonly planFile: string;
  readonly silent?: boolean;
}

async function runPrepareCli(options: PrepareCliOptions, context: SupportRunnerContext): Promise<SupportMergePlan | undefined> {
  let plan: SupportMergePlan | undefined;
  const ok = await runInternalCliCommand(
    {
      cliArgs: options.cliArgs,
      progressTitle: options.progressTitle,
      progressStartMessage: 'Анализ конфигурации поставщика...',
      successMessage: 'План подготовлен',
      errorTitle: 'Не удалось подготовить сравнение/обновление поставщика.',
      failureOperation: 'подготовке обновления поставщика',
      logPrefix: 'support',
      showSuccessMessage: false,
      showErrorMessage: options.silent !== true,
      silent: options.silent === true,
      afterSuccess: () => {
        plan = parseSupportMergePlan(fs.readFileSync(options.planFile, 'utf-8'));
        return Promise.resolve();
      },
    },
    context.workspaceFolder,
    context.outputChannel
  );
  return ok ? plan : undefined;
}

export async function runSupportCompareViaCli(options: RunSupportCompareOptions): Promise<SupportMergePlan | undefined> {
  if (options.vendorFile) {
    validateSupportUpdateFile(options.vendorFile);
  }
  return runPrepareCli(
    {
      cliArgs: buildSupportCompareCliArgs(options),
      progressTitle: 'Сравнение с поставщиком',
      planFile: options.planFile,
      silent: options.silent,
    },
    options
  );
}

export async function runSupportPrepareViaCli(options: RunSupportPrepareUpdateOptions): Promise<SupportMergePlan | undefined> {
  validateSupportUpdateFile(options.updateFile);
  return runPrepareCli(
    {
      cliArgs: buildSupportPrepareUpdateCliArgs(options),
      progressTitle: 'Подготовка обновления',
      planFile: options.planFile,
      silent: options.silent,
    },
    options
  );
}

export async function runSupportApplyViaCli(options: RunSupportApplyOptions): Promise<boolean> {
  const decisionsFile = options.decisions
    ? path.join(path.dirname(options.planFile), 'decisions.json')
    : undefined;
  if (decisionsFile && options.decisions) {
    fs.writeFileSync(decisionsFile, `${JSON.stringify({ decisions: options.decisions }, null, 2)}\n`, 'utf-8');
  }
  try {
    return await runInternalCliCommand(
      {
        cliArgs: buildSupportApplyCliArgs(options, decisionsFile),
        progressTitle: 'Применение обновления поставщика',
        progressStartMessage: 'Запись файлов обновления и резервных копий...',
        successMessage: 'Обновление поставщика применено',
        errorTitle: 'Не удалось применить обновление поставщика.',
        failureOperation: 'применении обновления поставщика',
        logPrefix: 'support',
        showSuccessMessage: false,
        showErrorMessage: options.silent !== true,
        silent: options.silent === true,
      },
      options.workspaceFolder,
      options.outputChannel
    );
  } finally {
    if (decisionsFile && fs.existsSync(decisionsFile)) {
      fs.rmSync(decisionsFile, { force: true });
    }
  }
}

export async function runSupportCreateDistributionViaCli(
  options: RunSupportDistributionOptions
): Promise<boolean> {
  validateDistributionRequest({
    outputCf: options.outputCf,
    outputCfu: options.outputCfu,
    previousCf: options.previousCf,
    overwrite: options.overwrite,
  });
  return runInternalCliCommand(
    {
      cliArgs: buildSupportDistributionCliArgs(options),
      progressTitle: 'Создание файлов поставки',
      progressStartMessage: 'Сборка комплекта поставки во временной базе...',
      successMessage: options.outputCfu
        ? `Файлы поставки созданы: ${options.outputCf} и ${options.outputCfu}`
        : `Файл поставки создан: ${options.outputCf}`,
      errorTitle: 'Не удалось создать файлы поставки.',
      failureOperation: 'создании файлов поставки',
      logPrefix: 'support',
      showSuccessMessage: options.silent !== true,
      showErrorMessage: options.silent !== true,
      silent: options.silent === true,
    },
    options.workspaceFolder,
    options.outputChannel
  );
}
/* c8 ignore stop */
