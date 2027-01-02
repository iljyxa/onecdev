import * as fs from 'fs';
import * as path from 'path';
import { getString } from '../core/args';
import type { CliArgs } from '../core/types';
import {
  applySupportUpdate,
  type SupportConflictPolicy,
} from '../../infra/support/SupportMergeApplier';
import {
  parseSupportMergePlan,
  type SupportMergeChoice,
} from '../../infra/support/SupportMergePlanner';
import {
  cleanupSupportPendingDir,
  createSupportPendingDir,
  formatSupportPlanSummary,
  prepareSupportUpdate,
} from '../../infra/support/SupportUpdateWorkflow';
import type { SupportPlatformService } from '../../infra/support/SupportPlatformService';
import { resolveSupportConfigRoot, resolveSupportProjectRoot, resolveSupportV8Path } from './supportCliShared';

export interface SupportCompareRequest {
  readonly workspaceRoot: string;
  readonly configRoot: string;
  readonly vendorFile?: string;
  readonly planFile?: string;
  readonly workDir?: string;
  readonly v8Path: string;
}

export interface SupportPrepareUpdateRequest extends SupportCompareRequest {
  readonly vendorFile: string;
  readonly planFile: string;
}

export interface SupportApplyUpdateRequest {
  readonly workspaceRoot: string;
  readonly planFile: string;
  readonly decisionsFile?: string;
  readonly conflictPolicy: SupportConflictPolicy;
}

export interface SupportUpdateRequest {
  readonly workspaceRoot: string;
  readonly configRoot: string;
  readonly vendorFile: string;
  readonly conflictPolicy: SupportConflictPolicy;
  readonly workDir?: string;
  readonly v8Path: string;
}

const CONFLICT_POLICIES: readonly SupportConflictPolicy[] = ['fail', 'take-vendor', 'keep-own', 'merge'];

function parseConflictPolicy(args: CliArgs): SupportConflictPolicy {
  const raw = getString(args, 'ConflictPolicy', 'fail').trim() || 'fail';
  if (!CONFLICT_POLICIES.includes(raw as SupportConflictPolicy)) {
    throw new Error(
      `Error: -ConflictPolicy must be one of: ${CONFLICT_POLICIES.join(', ')} (получено "${raw}")`
    );
  }
  return raw as SupportConflictPolicy;
}

export function parseSupportCompareArgs(args: CliArgs): SupportCompareRequest {
  const { configRoot } = resolveSupportConfigRoot(args);
  const vendorFileRaw = getString(args, 'VendorFile', '').trim();
  const planFileRaw = getString(args, 'PlanFile', '').trim();
  const workDirRaw = getString(args, 'WorkDir', '').trim();
  return {
    workspaceRoot: resolveSupportProjectRoot(args, configRoot),
    configRoot,
    ...(vendorFileRaw ? { vendorFile: path.resolve(vendorFileRaw) } : {}),
    ...(planFileRaw ? { planFile: path.resolve(planFileRaw) } : {}),
    ...(workDirRaw ? { workDir: path.resolve(workDirRaw) } : {}),
    v8Path: resolveSupportV8Path(args),
  };
}

export function parseSupportPrepareUpdateArgs(args: CliArgs): SupportPrepareUpdateRequest {
  const base = parseSupportCompareArgs(args);
  const updateFileRaw = getString(args, 'UpdateFile', '').trim();
  if (!updateFileRaw) {
    throw new Error('Error: -UpdateFile is required');
  }
  if (!base.planFile) {
    throw new Error('Error: -PlanFile is required');
  }
  return {
    ...base,
    vendorFile: path.resolve(updateFileRaw),
    planFile: base.planFile,
  };
}

export function parseSupportApplyUpdateArgs(args: CliArgs): SupportApplyUpdateRequest {
  const planFileRaw = getString(args, 'PlanFile', '').trim();
  if (!planFileRaw) {
    throw new Error('Error: -PlanFile is required');
  }
  const planFile = path.resolve(planFileRaw);
  const decisionsFileRaw = getString(args, 'DecisionsFile', '').trim();
  return {
    workspaceRoot: path.resolve(getString(args, 'ProjectRoot', process.cwd())),
    planFile,
    ...(decisionsFileRaw ? { decisionsFile: path.resolve(decisionsFileRaw) } : {}),
    conflictPolicy: parseConflictPolicy(args),
  };
}

export function parseSupportUpdateArgs(args: CliArgs): SupportUpdateRequest {
  const { configRoot } = resolveSupportConfigRoot(args);
  const updateFileRaw = getString(args, 'UpdateFile', '').trim();
  if (!updateFileRaw) {
    throw new Error('Error: -UpdateFile is required');
  }
  const workDirRaw = getString(args, 'WorkDir', '').trim();
  return {
    workspaceRoot: resolveSupportProjectRoot(args, configRoot),
    configRoot,
    vendorFile: path.resolve(updateFileRaw),
    conflictPolicy: parseConflictPolicy(args),
    ...(workDirRaw ? { workDir: path.resolve(workDirRaw) } : {}),
    v8Path: resolveSupportV8Path(args),
  };
}

export function parseSupportDecisions(text: string): Readonly<Record<string, SupportMergeChoice>> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    const message = (error as Error).message;
    throw new Error(`Файл решений не является JSON: ${message}`, { cause: error });
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Файл решений должен содержать объект «путь → решение».');
  }
  const record = raw as Record<string, unknown>;
  const source = record.decisions && typeof record.decisions === 'object' && !Array.isArray(record.decisions)
    ? record.decisions as Record<string, unknown>
    : record;
  const decisions: Record<string, SupportMergeChoice> = {};
  for (const [rel, value] of Object.entries(source)) {
    if (value !== 'take-vendor' && value !== 'keep-own' && value !== 'merge') {
      throw new Error(`Неизвестное решение по конфликту ${rel}: ${String(value)}`);
    }
    decisions[rel] = value;
  }
  return decisions;
}

function printApplySummary(result: ReturnType<typeof applySupportUpdate>): void {
  console.log(
    `Обновление применено: записано файлов ${String(result.writtenFiles.length)}, `
    + `удалено ${String(result.deletedFiles.length)}, объединено ${String(result.mergedFiles.length)}, `
    + `оставлено локально ${String(result.keptFiles.length)}, пропущено (снято с поддержки) `
    + String(result.skippedRemovedFiles.length)
  );
  if (result.supportBinUpdated) {
    console.log('  ParentConfigurations.bin обновлён');
  }
  if (result.vendorCopyUpdated) {
    console.log(`  Копия поставщика обновлена: ${result.vendorCopyPath}`);
  }
  if (result.backupDir) {
    console.log(`Резервная копия: ${result.backupDir}`);
  }
}

export async function supportCompare(args: CliArgs, platform?: SupportPlatformService): Promise<number> {
  const request = parseSupportCompareArgs(args);
  const prepared = await prepareSupportUpdate({
    workspaceRoot: request.workspaceRoot,
    configRoot: request.configRoot,
    vendorFile: request.vendorFile,
    includeLocalDifferences: true,
    workDir: request.workDir,
    planFile: request.planFile,
    v8Path: request.v8Path,
    ...(platform ? { platform } : {}),
  });
  console.log(formatSupportPlanSummary(prepared.plan));
  if (request.planFile) {
    console.log(`План сохранён: ${request.planFile}`);
  } else {
    cleanupSupportPendingDir(request.workspaceRoot, prepared.workDir);
  }
  return 0;
}

export async function supportPrepareUpdate(args: CliArgs, platform?: SupportPlatformService): Promise<number> {
  const request = parseSupportPrepareUpdateArgs(args);
  const prepared = await prepareSupportUpdate({
    workspaceRoot: request.workspaceRoot,
    configRoot: request.configRoot,
    vendorFile: request.vendorFile,
    includeLocalDifferences: false,
    workDir: request.workDir,
    planFile: request.planFile,
    v8Path: request.v8Path,
    ...(platform ? { platform } : {}),
  });
  console.log(formatSupportPlanSummary(prepared.plan));
  console.log(`План сохранён: ${request.planFile}`);
  return 0;
}

export function supportApplyUpdate(args: CliArgs): number {
  const request = parseSupportApplyUpdateArgs(args);
  const plan = parseSupportMergePlan(fs.readFileSync(request.planFile, 'utf-8'));
  const decisions = request.decisionsFile
    ? parseSupportDecisions(fs.readFileSync(request.decisionsFile, 'utf-8'))
    : undefined;
  const result = applySupportUpdate({
    workspaceRoot: request.workspaceRoot,
    plan,
    decisions,
    conflictPolicy: request.conflictPolicy,
  });
  cleanupSupportPendingDir(request.workspaceRoot, plan.workDir);
  printApplySummary(result);
  return 0;
}

export async function supportUpdate(args: CliArgs, platform?: SupportPlatformService): Promise<number> {
  const request = parseSupportUpdateArgs(args);
  const workDir = request.workDir ?? createSupportPendingDir(request.workspaceRoot);
  try {
    const prepared = await prepareSupportUpdate({
      workspaceRoot: request.workspaceRoot,
      configRoot: request.configRoot,
      vendorFile: request.vendorFile,
      includeLocalDifferences: false,
      workDir,
      v8Path: request.v8Path,
      log: (line) => console.log(line),
      ...(platform ? { platform } : {}),
    });
    const result = applySupportUpdate({
      workspaceRoot: request.workspaceRoot,
      plan: prepared.plan,
      conflictPolicy: request.conflictPolicy,
    });
    printApplySummary(result);
    return 0;
  } finally {
    cleanupSupportPendingDir(request.workspaceRoot, workDir);
  }
}
