import * as fs from 'fs';
import * as path from 'path';
import { isPathInsideRoot } from '../fs/PathKey';
import { removePathWithRetries } from '../fs/PathRemoval';
import { mkdirInsideServiceDir } from '../fs/WorkspaceTempDir';
import { readProjectPlatformHint } from '../environment/ProjectEnvironmentService';
import type { CancellationLike } from '../process';
import { validateSupportUpdateFile, SupportPlatformService } from './SupportPlatformService';
import {
  planSupportUpdate,
  type SupportMergePlan,
  type SupportMergePlanEntry,
} from './SupportMergePlanner';
import { readSupportProjectState } from './SupportProjectState';

export interface PrepareSupportUpdateOptions {
  readonly workspaceRoot: string;
  readonly configRoot: string;
  /** Файл `.cf`/`.cfu`; без него сравнение идёт с текущей копией поставщика. */
  readonly vendorFile?: string;
  readonly includeLocalDifferences?: boolean;
  readonly workDir?: string;
  readonly planFile?: string;
  readonly v8Path?: string;
  readonly platform?: SupportPlatformService;
  readonly log?: (line: string) => void;
  readonly cancellationToken?: CancellationLike;
}

export interface PreparedSupportUpdate {
  readonly plan: SupportMergePlan;
  readonly workDir: string;
  readonly planFile?: string;
}

export function supportPendingRoot(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.onecdev', 'support', 'pending');
}

export function createSupportPendingDir(workspaceRoot: string): string {
  const root = supportPendingRoot(workspaceRoot);
  mkdirInsideServiceDir(workspaceRoot, root);
  return fs.mkdtempSync(path.join(root, 'run-'));
}

/** Удаляет временный каталог подготовки, только если он лежит в pending-каталоге проекта. */
export function cleanupSupportPendingDir(workspaceRoot: string, workDir: string | undefined): void {
  if (!workDir) {
    return;
  }
  if (!isPathInsideRoot(supportPendingRoot(workspaceRoot), workDir)) {
    return;
  }
  removePathWithRetries(workDir);
}

/**
 * Готовит сравнение/обновление: извлекает XML старой и новой версии поставщика
 * временной базой Конфигуратора, строит трёхсторонний план и (опционально)
 * сохраняет его JSON для UI/CLI-применения.
 */
export async function prepareSupportUpdate(options: PrepareSupportUpdateOptions): Promise<PreparedSupportUpdate> {
  const configRoot = path.resolve(options.configRoot);
  if (!fs.existsSync(path.join(configRoot, 'Configuration.xml'))) {
    throw new Error(`Не найден корень конфигурации: ${configRoot}`);
  }
  const state = readSupportProjectState(configRoot);
  if (!state) {
    throw new Error('Конфигурация не находится на поддержке: Ext/ParentConfigurations.bin не найден.');
  }
  if (!state.vendorCopyExists) {
    throw new Error(`Не найдена копия конфигурации поставщика: ${state.vendorCopyPath}`);
  }
  if (options.vendorFile !== undefined) {
    validateSupportUpdateFile(options.vendorFile);
  }
  const autoCreatedWorkDir = options.workDir === undefined;
  const workDir = options.workDir
    ? path.resolve(options.workDir)
    : createSupportPendingDir(options.workspaceRoot);
  try {
    fs.mkdirSync(workDir, { recursive: true });
    const explicitV8 = options.v8Path?.trim() ?? '';
    const platform = options.platform ?? new SupportPlatformService({
      v8Path: explicitV8.length > 0 ? explicitV8 : readProjectPlatformHint(options.workspaceRoot),
      log: options.log,
    });
    const prepared = await platform.prepareVendorUpdate({
      workDir,
      projectConfigRoot: configRoot,
      oldVendorCf: state.vendorCopyPath,
      targetFile: options.vendorFile,
      cancellationToken: options.cancellationToken,
    });
    const plan = planSupportUpdate({
      configRoot,
      baseXmlDir: prepared.baseXmlDir,
      targetXmlDir: prepared.targetXmlDir,
      oldVendorCf: prepared.oldVendorCf,
      newVendorCf: prepared.newVendorCf,
      vendorName: state.document.header.vendorName,
      baseVersion: prepared.baseIdentity.version,
      targetVersion: prepared.targetIdentity.version,
      workDir,
      includeLocalDifferences: options.includeLocalDifferences === true,
    });
    if (options.planFile) {
      const planFile = path.resolve(options.planFile);
      fs.mkdirSync(path.dirname(planFile), { recursive: true });
      fs.writeFileSync(planFile, `${JSON.stringify(plan, null, 2)}\n`, 'utf-8');
      return { plan, workDir, planFile };
    }
    return { plan, workDir };
  } catch (error) {
    if (autoCreatedWorkDir) {
      cleanupSupportPendingDir(options.workspaceRoot, workDir);
    }
    throw error;
  }
}

export function supportPlanLocalDifferences(plan: SupportMergePlan): readonly SupportMergePlanEntry[] {
  return plan.entries.filter((entry) => entry.localOnly === true);
}

export function formatSupportPlanSummary(plan: SupportMergePlan): string {
  const localDifferences = supportPlanLocalDifferences(plan);
  const lines = [
    `Поставщик: ${plan.vendorName}, версия ${plan.baseVersion || '—'} → ${plan.targetVersion || '—'}`,
    `Изменений поставщика: ${String(plan.autoChanges.length)}, конфликтов: ${String(plan.conflicts.length)}, `
      + `пропущено (снято с поддержки): ${String(plan.skippedRemoved.length)}`,
  ];
  if (localDifferences.length > 0) {
    lines.push(`Локальных отличий от копии поставщика: ${String(localDifferences.length)}`);
  }
  if (plan.objects.length > 0) {
    lines.push('Объекты:');
    for (const object of plan.objects) {
      lines.push(
        `  ${object.objectLabel}: изменений ${String(object.changes)}, конфликтов ${String(object.conflicts)}`
      );
    }
  }
  if (plan.conflicts.length > 0) {
    lines.push('Конфликты:');
    for (const conflict of plan.conflicts) {
      lines.push(`  ${conflict.rel} (${conflict.objectLabel}, ${conflict.kind})`);
    }
  }
  return lines.join('\n');
}
