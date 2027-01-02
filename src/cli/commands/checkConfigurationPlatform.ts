import * as path from 'path';
import { getString } from '../core/args';
import { resolveConfigDir } from '../core/projectLayout';
import type { CliArgs } from '../core/types';
import {
  runPlatformCheck,
  type PlatformCheckMode,
  type PlatformCheckTargetKind,
} from '../../infra/platform';

export interface CheckConfigurationPlatformRequest {
  readonly projectRoot: string;
  readonly configDir: string;
  readonly target: PlatformCheckTargetKind;
  readonly extensionName: string;
  readonly mode: PlatformCheckMode;
  readonly v8Path: string;
}

export function parseCheckConfigurationPlatformArgs(args: CliArgs): CheckConfigurationPlatformRequest {
  const projectRoot = path.resolve(getString(args, 'ProjectRoot', process.cwd()));
  const target = parseTarget(getString(args, 'Target', 'cf'));
  const extensionName = getString(args, 'Extension', '').trim();
  if (target === 'cfe' && !extensionName) {
    throw new Error('Error: -Extension is required for cfe target');
  }
  if (target === 'cf' && extensionName) {
    throw new Error('Error: -Extension is not allowed for cf target');
  }
  const mode = parseMode(getString(args, 'Mode', 'Configuration'));
  const configDir = getString(args, 'ConfigDir', '') || resolveConfigDir(projectRoot, target, extensionName);
  return {
    projectRoot,
    configDir,
    target,
    extensionName,
    mode,
    v8Path: getString(args, 'V8Path', ''),
  };
}

export async function checkConfigurationPlatform(args: CliArgs): Promise<number> {
  const request = parseCheckConfigurationPlatformArgs(args);
  const log = (line: string): void => console.log(line);
  log(
    request.mode === 'syntax'
      ? 'Синтаксический контроль модулей платформой 1С...'
      : 'Проверка конфигурации платформой 1С...'
  );
  return executeCheckConfigurationPlatform(request, runPlatformCheck, log);
}

/** Выполняет разобранный запрос и печатает отчёт; вынесено для тестируемости веток вывода. */
export async function executeCheckConfigurationPlatform(
  request: CheckConfigurationPlatformRequest,
  runCheck: typeof runPlatformCheck,
  log: (line: string) => void
): Promise<number> {
  const result = await runCheck({
    projectRoot: request.projectRoot,
    configDir: request.configDir,
    target: request.target,
    ...(request.extensionName ? { extensionName: request.extensionName } : {}),
    mode: request.mode,
    v8Path: request.v8Path,
    log,
  });
  for (const item of result.diagnostics) {
    const location = item.relativePath ?? item.objectPath;
    const position = item.line === undefined
      ? ''
      : `:${String(item.line)}${item.column === undefined ? '' : `:${String(item.column)}`}`;
    const scope = item.checkScope ? ` (${item.checkScope})` : '';
    log(`${item.severity}: ${location}${position}: ${item.message}${scope}`);
  }
  const errors = result.diagnostics.filter((item) => item.severity === 'error').length;
  const warnings = result.diagnostics.length - errors;
  if (errors === 0 && warnings === 0) {
    log('Проверка завершена: ошибок не обнаружено.');
    return 0;
  }
  log(`Обнаружено ошибок: ${String(errors)}, предупреждений: ${String(warnings)}.`);
  return errors > 0 ? 1 : 0;
}

function parseTarget(value: string): PlatformCheckTargetKind {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'cf' || normalized === 'cfe') {
    return normalized;
  }
  throw new Error('Error: -Target must be cf or cfe');
}

function parseMode(value: string): PlatformCheckMode {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'syntax' || normalized === 'checkmodules') {
    return 'syntax';
  }
  if (normalized === 'configuration' || normalized === 'checkconfig' || normalized === 'config') {
    return 'configuration';
  }
  throw new Error('Error: -Mode must be Syntax or Configuration');
}
