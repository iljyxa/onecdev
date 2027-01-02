import * as path from 'path';
import { getString } from '../core/args';
import type { CliArgs } from '../core/types';
import {
  disableSupport,
  setConfigurationChangesAllowed,
  setObjectSupportMode,
  type ObjectSupportMode,
  type SupportMutationResult,
} from '../../infra/support/SupportMutationService';
import { resolveSupportConfigRoot } from './supportCliShared';

export type SupportModeFlag = ObjectSupportMode | 'allow-changes' | 'forbid-changes';

interface SupportSetModeBaseRequest {
  readonly workspaceRoot: string;
  readonly configRoot: string;
}

export type SupportSetModeRequest =
  | (SupportSetModeBaseRequest & { readonly mode: ObjectSupportMode; readonly targetXmlPath: string })
  | (SupportSetModeBaseRequest & { readonly mode: 'allow-changes' | 'forbid-changes'; readonly targetXmlPath?: string });

export interface SupportDisableRequest {
  readonly workspaceRoot: string;
  readonly configRoot: string;
}

const SUPPORTED_MODES: readonly SupportModeFlag[] = [
  'editable',
  'locked',
  'removed',
  'allow-changes',
  'forbid-changes',
];

export function parseSupportSetModeArgs(args: CliArgs): SupportSetModeRequest {
  const rawMode = getString(args, 'Mode', '').trim();
  if (!SUPPORTED_MODES.includes(rawMode as SupportModeFlag)) {
    throw new Error(
      `Error: -Mode must be one of: ${SUPPORTED_MODES.join(', ')} (получено "${rawMode}")`
    );
  }
  const mode = rawMode as SupportModeFlag;
  const targetXmlRaw = getString(args, 'TargetXml', '').trim();
  const targetXmlPath = targetXmlRaw ? path.resolve(targetXmlRaw) : undefined;
  const { configRoot, projectRoot } = resolveSupportConfigRoot(args);
  if (mode === 'editable' || mode === 'locked' || mode === 'removed') {
    if (!targetXmlPath) {
      throw new Error('Error: -TargetXml is required для смены режима поддержки объекта');
    }
    return { workspaceRoot: projectRoot, configRoot, targetXmlPath, mode };
  }
  return { workspaceRoot: projectRoot, configRoot, mode };
}

export function parseSupportDisableArgs(args: CliArgs): SupportDisableRequest {
  const { configRoot, projectRoot } = resolveSupportConfigRoot(args);
  return { workspaceRoot: projectRoot, configRoot };
}

function printMutationResult(label: string, result: SupportMutationResult): void {
  if (result.changedFiles.length === 0) {
    console.log(`${label}: изменений нет`);
    return;
  }
  console.log(`${label}: изменено файлов ${String(result.changedFiles.length)}`);
  for (const filePath of result.changedFiles) {
    console.log(`  ${filePath}`);
  }
  if (result.backupDir) {
    console.log(`Резервная копия: ${result.backupDir}`);
  }
}

export function supportSetMode(args: CliArgs): number {
  const request = parseSupportSetModeArgs(args);
  let result: SupportMutationResult;
  if (request.mode === 'editable' || request.mode === 'locked' || request.mode === 'removed') {
    result = setObjectSupportMode({
      workspaceRoot: request.workspaceRoot,
      configRoot: request.configRoot,
      targetXmlPath: request.targetXmlPath,
      mode: request.mode,
    });
    printMutationResult(`Режим поддержки объекта (${request.mode})`, result);
    return 0;
  }
  result = setConfigurationChangesAllowed({
    workspaceRoot: request.workspaceRoot,
    configRoot: request.configRoot,
    allowed: request.mode === 'allow-changes',
  });
  printMutationResult(request.mode === 'allow-changes' ? 'Разрешение изменений' : 'Запрет изменений', result);
  return 0;
}

export function supportDisableSupport(args: CliArgs): number {
  const request = parseSupportDisableArgs(args);
  const result = disableSupport({
    workspaceRoot: request.workspaceRoot,
    configRoot: request.configRoot,
  });
  printMutationResult('Снятие с поддержки', result);
  return 0;
}
