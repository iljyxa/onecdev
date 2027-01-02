import * as fs from 'fs';
import * as path from 'path';
import { computeFileHash } from '../cache/HashCache';
import { isPathInsideRoot } from '../fs/PathKey';
import { removeEmptyParentDirs, type ObjectScope } from '../repository/RepositoryObjectScope';
import { readConfigurationIdentity } from '../xml/ConfigurationIdentity';
import { updateSupportBinForVendor } from './SupportBinEditor';
import type {
  SupportMergeChoice,
  SupportMergePlan,
  SupportMergePlanEntry,
} from './SupportMergePlanner';
import { readSupportProjectState, supportVendorCopyPath } from './SupportProjectState';
import { threeWayMergeText } from './SupportTextMerge';
import { applySupportTransaction, type SupportFileMutation } from './SupportTransaction';

export type SupportConflictPolicy = 'fail' | 'take-vendor' | 'keep-own' | 'merge';

export interface ApplySupportUpdateOptions {
  readonly workspaceRoot: string;
  readonly plan: SupportMergePlan;
  readonly decisions?: Readonly<Record<string, SupportMergeChoice>>;
  readonly conflictPolicy?: SupportConflictPolicy;
  readonly now?: Date;
}

export interface SupportUpdateApplyResult {
  readonly backupDir: string | undefined;
  readonly writtenFiles: readonly string[];
  readonly deletedFiles: readonly string[];
  readonly mergedFiles: readonly string[];
  readonly keptFiles: readonly string[];
  readonly skippedRemovedFiles: readonly string[];
  readonly backups: readonly { readonly path: string; readonly backupPath: string }[];
  readonly supportBinUpdated: boolean;
  readonly vendorCopyPath: string;
  readonly vendorCopyUpdated: boolean;
  readonly changedFiles: readonly string[];
}

const ALL_SCOPE: ObjectScope = { kind: 'all' };

function resolveInside(root: string, rel: string, what: string): string {
  const resolvedRoot = path.resolve(root);
  const candidate = path.resolve(resolvedRoot, rel);
  if (!isPathInsideRoot(resolvedRoot, candidate) || candidate === resolvedRoot) {
    throw new Error(`${what} вне допустимого каталога: ${rel}`);
  }
  return candidate;
}

function currentLocalHash(configRoot: string, rel: string): string | null {
  const fullPath = resolveInside(configRoot, rel, 'Путь проекта');
  return fs.existsSync(fullPath) && fs.statSync(fullPath).isFile() ? computeFileHash(fullPath) : null;
}

function policyChoice(policy: SupportConflictPolicy | undefined): SupportMergeChoice | undefined {
  if (policy === 'take-vendor' || policy === 'keep-own' || policy === 'merge') {
    return policy;
  }
  return undefined;
}

function resolveConflictChoice(
  entry: SupportMergePlanEntry,
  options: ApplySupportUpdateOptions
): SupportMergeChoice | undefined {
  const explicit = options.decisions?.[entry.rel] ?? options.decisions?.[entry.canonicalRel];
  if (explicit !== undefined) {
    const explicitText: string = explicit;
    if (explicitText !== 'take-vendor' && explicitText !== 'keep-own' && explicitText !== 'merge') {
      throw new Error(`Неизвестное решение по конфликту ${entry.rel}: ${explicitText}`);
    }
    return explicit === 'merge' && !entry.canMerge ? 'keep-own' : explicit;
  }
  const policy = policyChoice(options.conflictPolicy);
  if (policy === 'merge' && !entry.canMerge) {
    return 'keep-own';
  }
  return policy;
}

function unchangedCheck(entry: SupportMergePlanEntry, configRoot: string): void {
  const actual = currentLocalHash(configRoot, entry.rel);
  if (actual !== entry.localHash) {
    throw new Error(`Файл изменён после построения плана обновления: ${entry.rel}`);
  }
}

/**
 * Применяет план обновления поставщика: пишет/удаляет файлы, сливает текстовые
 * конфликты, обновляет `ParentConfigurations.bin` и копию поставщика. Все
 * изменения готовятся заранее, существующие файлы бэкапятся, при сбое записи
 * выполняется откат.
 */
export function applySupportUpdate(options: ApplySupportUpdateOptions): SupportUpdateApplyResult {
  const { plan } = options;
  const configRoot = plan.configRoot;
  const state = readSupportProjectState(configRoot);
  if (!state) {
    throw new Error('Конфигурация не находится на поддержке: Ext/ParentConfigurations.bin не найден.');
  }
  if (state.document.header.changesForbidden) {
    throw new Error('Изменения конфигурации запрещены в настройках поддержки — сначала разрешите изменения.');
  }
  if (path.resolve(plan.oldVendorCf) === path.resolve(plan.newVendorCf)
    && path.resolve(plan.baseXmlDir) === path.resolve(plan.targetXmlDir)) {
    throw new Error('План не содержит обновления поставщика: применять сравнение с текущей копией нечего.');
  }
  const conflictChoices: Record<string, SupportMergeChoice> = {};
  const missingChoices: SupportMergePlanEntry[] = [];
  for (const entry of plan.conflicts) {
    const choice = resolveConflictChoice(entry, options);
    if (choice === undefined) {
      missingChoices.push(entry);
    } else {
      conflictChoices[entry.rel] = choice;
    }
  }
  if (missingChoices.length > 0) {
    throw new Error(
      'Обновление содержит конфликты, требующие решения: '
      + missingChoices.map((entry) => `${entry.rel} (${entry.objectLabel})`).join(', ')
    );
  }

  const mutations: SupportFileMutation[] = [];
  const writtenFiles: string[] = [];
  const deletedFiles: string[] = [];
  const mergedFiles: string[] = [];
  const keptFiles: string[] = [];
  const skippedRemovedFiles: string[] = [];

  for (const entry of plan.entries) {
    if (entry.action === 'noop') {
      continue;
    }
    if (entry.action === 'skip-removed') {
      if (entry.localRel) {
        skippedRemovedFiles.push(resolveInside(configRoot, entry.rel, 'Путь проекта'));
      }
      continue;
    }
    const projectPath = resolveInside(configRoot, entry.rel, 'Путь проекта');
    if (entry.conflict) {
      const choice = conflictChoices[entry.rel];
      if (choice === 'keep-own') {
        keptFiles.push(projectPath);
        continue;
      }
      unchangedCheck(entry, configRoot);
      if (choice === 'merge') {
        if (!entry.canMerge || !entry.localRel || !entry.baseRel || !entry.targetRel) {
          keptFiles.push(projectPath);
          continue;
        }
        const basePath = resolveInside(plan.baseXmlDir, entry.baseRel, 'Путь базовой версии');
        const targetPath = resolveInside(plan.targetXmlDir, entry.targetRel, 'Путь версии поставщика');
        const baseText = fs.readFileSync(basePath, 'utf-8');
        const localText = fs.readFileSync(projectPath, 'utf-8');
        const vendorText = fs.readFileSync(targetPath, 'utf-8');
        const merged = threeWayMergeText(baseText, localText, vendorText);
        if (merged.text === localText) {
          keptFiles.push(projectPath);
          continue;
        }
        mutations.push({ kind: 'write-text', path: projectPath, content: merged.text });
        writtenFiles.push(projectPath);
        mergedFiles.push(projectPath);
        continue;
      }
      if (entry.action === 'conflict-delete') {
        mutations.push({ kind: 'delete', path: projectPath });
        deletedFiles.push(projectPath);
        continue;
      }
      const targetPath = resolveInside(plan.targetXmlDir, entry.targetRel ?? entry.rel, 'Путь версии поставщика');
      const content = fs.readFileSync(targetPath);
      mutations.push({ kind: 'write-bytes', path: projectPath, content });
      writtenFiles.push(projectPath);
      continue;
    }
    unchangedCheck(entry, configRoot);
    if (entry.action === 'write') {
      const targetPath = resolveInside(plan.targetXmlDir, entry.targetRel ?? entry.rel, 'Путь версии поставщика');
      const content = fs.readFileSync(targetPath);
      mutations.push({ kind: 'write-bytes', path: projectPath, content });
      writtenFiles.push(projectPath);
    } else {
      mutations.push({ kind: 'delete', path: projectPath });
      deletedFiles.push(projectPath);
    }
  }

  const targetConfigIdentity = fs.existsSync(path.join(plan.targetXmlDir, 'Configuration.xml'))
    ? readConfigurationIdentity(path.join(plan.targetXmlDir, 'Configuration.xml'))
    : undefined;
  const targetBinPath = path.join(plan.targetXmlDir, 'Ext', 'ParentConfigurations.bin');
  const targetBinText = fs.existsSync(targetBinPath) ? fs.readFileSync(targetBinPath, 'utf-8') : undefined;
  const nextBinText = updateSupportBinForVendor({
    projectText: state.binText,
    targetText: targetBinText,
    vendorVersion: plan.targetVersion || targetConfigIdentity?.version,
    vendorUuid: targetConfigIdentity?.uuid,
  });
  const supportBinUpdated = nextBinText !== state.binText;
  if (supportBinUpdated) {
    mutations.push({ kind: 'write-text', path: state.binPath, content: nextBinText });
  }

  const vendorCopyPath = supportVendorCopyPath(configRoot, state.document.header.configurationName);
  if (!fs.existsSync(plan.newVendorCf)) {
    throw new Error(`Не найден новый файл конфигурации поставщика: ${plan.newVendorCf}`);
  }
  const newVendorBytes = fs.readFileSync(plan.newVendorCf);
  const vendorCopyChanged = !state.vendorCopyExists
    || !fs.readFileSync(vendorCopyPath).equals(newVendorBytes);
  if (vendorCopyChanged) {
    mutations.push({ kind: 'write-bytes', path: vendorCopyPath, content: newVendorBytes });
  }

  const result = applySupportTransaction({
    workspaceRoot: options.workspaceRoot,
    configRoot,
    label: 'vendor-update',
    mutations,
    now: options.now,
  });
  for (const deleted of deletedFiles) {
    removeEmptyParentDirs(configRoot, path.relative(configRoot, deleted).replace(/\\/g, '/'), ALL_SCOPE);
  }
  const changedFiles = mutations.map((mutation) => mutation.path);
  return {
    backupDir: result.backupDir,
    writtenFiles,
    deletedFiles,
    mergedFiles,
    keptFiles,
    skippedRemovedFiles,
    backups: result.backups,
    supportBinUpdated,
    vendorCopyPath,
    vendorCopyUpdated: vendorCopyChanged,
    changedFiles,
  };
}
