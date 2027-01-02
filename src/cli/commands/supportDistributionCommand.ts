import * as path from 'path';
import { getBool, getString } from '../core/args';
import { createTempDir, safeRemoveDir } from '../core/onecCommon';
import type { CliArgs } from '../core/types';
import { readProjectPlatformHint } from '../../infra/environment/ProjectEnvironmentService';
import {
  SupportPlatformService,
  validateDistributionRequest,
} from '../../infra/support/SupportPlatformService';
import { readSupportProjectState } from '../../infra/support/SupportProjectState';
import { resolveSupportConfigRoot, resolveSupportProjectRoot, resolveSupportV8Path } from './supportCliShared';

export interface SupportDistributionRequest {
  readonly workspaceRoot: string;
  readonly configRoot: string;
  readonly outputCf: string;
  readonly outputCfu?: string;
  readonly previousCf?: string;
  readonly overwrite: boolean;
  readonly workDir?: string;
  readonly v8Path: string;
}

export function parseSupportDistributionArgs(args: CliArgs): SupportDistributionRequest {
  const { configRoot } = resolveSupportConfigRoot(args);
  const workspaceRoot = resolveSupportProjectRoot(args, configRoot);
  const outputCfRaw = getString(args, 'OutputCf', '').trim();
  if (!outputCfRaw) {
    throw new Error('Error: -OutputCf is required');
  }
  const outputCf = path.resolve(outputCfRaw);
  const outputCfuRaw = getString(args, 'OutputCfu', '').trim();
  const outputCfu = outputCfuRaw ? path.resolve(outputCfuRaw) : undefined;
  const previousCfRaw = getString(args, 'PreviousCf', '').trim();
  let previousCf = previousCfRaw ? path.resolve(previousCfRaw) : undefined;
  if (outputCfu && !previousCf) {
    const state = readSupportProjectState(configRoot);
    if (state?.vendorCopyExists) {
      previousCf = state.vendorCopyPath;
    }
  }
  const overwrite = getBool(args, 'Overwrite');
  const workDirRaw = getString(args, 'WorkDir', '').trim();
  const request: SupportDistributionRequest = {
    workspaceRoot,
    configRoot,
    outputCf,
    ...(outputCfu ? { outputCfu } : {}),
    ...(previousCf ? { previousCf } : {}),
    overwrite,
    ...(workDirRaw ? { workDir: path.resolve(workDirRaw) } : {}),
    v8Path: resolveSupportV8Path(args),
  };
  validateDistributionRequest(request);
  return request;
}

export async function supportCreateDistribution(
  args: CliArgs,
  platform?: SupportPlatformService
): Promise<number> {
  const request = parseSupportDistributionArgs(args);
  const workDir = request.workDir ?? createTempDir('support_distribution_');
  try {
    const service = platform ?? new SupportPlatformService({
      v8Path: request.v8Path || readProjectPlatformHint(request.workspaceRoot),
      log: (line) => console.log(line),
    });
    const result = await service.createDistribution({
      workDir,
      configRoot: request.configRoot,
      outputCf: request.outputCf,
      outputCfu: request.outputCfu,
      previousCf: request.previousCf,
      overwrite: request.overwrite,
    });
    console.log(`Файл поставки создан: ${result.outputCf}`);
    if (result.outputCfu) {
      console.log(`Файл обновления создан: ${result.outputCfu}`);
    }
    return 0;
  } finally {
    if (!request.workDir) {
      safeRemoveDir(workDir);
    }
  }
}
