import * as path from 'path';
import { getString } from '../core/args';
import { resolveConfigDir } from '../core/projectLayout';
import type { CliArgs } from '../core/types';
import { resolveConfigRootFromFile } from '../../infra/support/SupportTarget';

export function resolveSupportProjectRoot(args: CliArgs, configRoot?: string): string {
  const explicit = getString(args, 'ProjectRoot', '').trim();
  if (explicit) {
    return path.resolve(explicit);
  }
  if (configRoot) {
    const resolvedRoot = path.resolve(configRoot);
    if (path.basename(resolvedRoot).toLowerCase() === 'cf'
      && path.basename(path.dirname(resolvedRoot)).toLowerCase() === 'src') {
      return path.dirname(path.dirname(resolvedRoot));
    }
  }
  return process.cwd();
}

export function resolveSupportConfigRoot(args: CliArgs): { configRoot: string; projectRoot: string } {
  const targetXml = getString(args, 'TargetXml', '').trim();
  if (targetXml) {
    const resolvedTarget = path.resolve(targetXml);
    const configRoot = resolveConfigRootFromFile(resolvedTarget);
    if (!configRoot) {
      throw new Error(`Не найден корень конфигурации для ${targetXml}`);
    }
    return { configRoot, projectRoot: resolveSupportProjectRoot(args, configRoot) };
  }
  const explicitConfigRoot = getString(args, 'ConfigRoot', '').trim();
  if (explicitConfigRoot) {
    const configRoot = path.resolve(explicitConfigRoot);
    return { configRoot, projectRoot: resolveSupportProjectRoot(args, configRoot) };
  }
  const projectRoot = path.resolve(getString(args, 'ProjectRoot', process.cwd()));
  return { configRoot: resolveConfigDir(projectRoot, 'cf'), projectRoot };
}

export function resolveSupportV8Path(args: CliArgs): string {
  return getString(args, 'V8Path', '').trim();
}
