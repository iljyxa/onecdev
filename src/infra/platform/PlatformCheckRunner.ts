import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removePathWithRetries } from '../fs/PathRemoval';
import { resolveConfigDir } from '../fs/ProjectLayout';
import {
  resolveV8ExecutablePath,
  runProcessWithOnecParamFile,
  type CancellationLike,
  type ProcessRunResult,
} from '../process';
import { decodePlatformCheckLogBuffer, parsePlatformCheckLog, type PlatformCheckDiagnostic } from './PlatformCheckParser';

export type PlatformCheckMode = 'syntax' | 'configuration';
export type PlatformCheckTargetKind = 'cf' | 'cfe';
export type PlatformCheckStage = 'create-base' | 'load-main' | 'load-extension' | 'check';

export interface PlatformCheckStageEvent {
  readonly stage: PlatformCheckStage;
  readonly message: string;
}

export type PlatformCheckErrorCode =
  | 'platform-not-found'
  | 'launch-failed'
  | 'license'
  | 'unsupported'
  | 'prepare-failed'
  | 'check-failed'
  | 'canceled'
  | 'invalid-target';

/** Ошибка выполнения проверки с машинно-различимой причиной для UI/CLI/MCP. */
export class PlatformCheckError extends Error {
  constructor(
    readonly code: PlatformCheckErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'PlatformCheckError';
  }
}

export interface PlatformCheckRunnerDeps {
  readonly runProcess?: typeof runProcessWithOnecParamFile;
  readonly removeTempDir?: (dirPath: string) => void;
}

export interface PlatformCheckRunOptions {
  readonly v8Path: string;
  readonly projectRoot: string;
  readonly configDir?: string;
  readonly target?: PlatformCheckTargetKind;
  readonly extensionName?: string;
  readonly mode: PlatformCheckMode;
  readonly cancellationToken?: CancellationLike;
  readonly onStage?: (event: PlatformCheckStageEvent) => void;
  readonly log?: (line: string) => void;
  readonly tempRoot?: string;
  readonly deps?: PlatformCheckRunnerDeps;
}

export interface PlatformCheckRunResult {
  readonly mode: PlatformCheckMode;
  readonly target: PlatformCheckTargetKind;
  readonly extensionName?: string;
  readonly configRoot: string;
  readonly diagnostics: readonly PlatformCheckDiagnostic[];
  readonly clean: boolean;
  readonly checkLog: string;
}

const CHECK_MODES: readonly string[] = [
  '-Server',
  '-ThinClient',
  '-ThickClientOrdinaryApplication',
  '-ExternalConnection',
];

const LICENSE_MARKER = /(?:не найдена лицензия|не обнаружен ключ защиты|ошибка программы защиты)/i;

/**
 * Выполняет `/CheckConfig` или `/CheckModules` платформы 1С над XML-исходниками
 * проекта во временной файловой базе. Рабочая база и файлы проекта не
 * изменяются; временный каталог удаляется в `finally` при любом исходе,
 * включая отмену.
 */
export async function runPlatformCheck(options: PlatformCheckRunOptions): Promise<PlatformCheckRunResult> {
  const extensionName = options.extensionName?.trim() ?? '';
  const target: PlatformCheckTargetKind = options.target ?? (extensionName ? 'cfe' : 'cf');
  if (target === 'cfe') {
    if (!extensionName) {
      throw new PlatformCheckError('invalid-target', 'Не указано имя расширения для проверки.');
    }
  } else if (extensionName) {
    throw new PlatformCheckError('invalid-target', 'Имя расширения указано для основной конфигурации.');
  }
  const configRoot = options.configDir ?? resolveConfigDir(options.projectRoot, target, extensionName);
  if (!fs.existsSync(path.join(configRoot, 'Configuration.xml'))) {
    throw new PlatformCheckError(
      'invalid-target',
      `Не найдены исходники конфигурации (${path.join(configRoot, 'Configuration.xml')}).`
    );
  }

  let executable: string;
  try {
    executable = resolveV8ExecutablePath(options.v8Path);
  } catch (error) {
    throw new PlatformCheckError(
      'platform-not-found',
      `Не удалось запустить проверку платформой 1С: ${errorMessage(error)}`
    );
  }

  const tempParent = options.tempRoot ?? os.tmpdir();
  const tempDir = fs.mkdtempSync(path.join(tempParent, 'onecdev-platform-check-'));
  const removeTempDir = options.deps?.removeTempDir ?? removePathWithRetries;
  const invokeProcess = options.deps?.runProcess ?? runProcessWithOnecParamFile;
  const baseDir = path.join(tempDir, 'ib');

  try {
    await runPrepareStage({
      invokeProcess,
      executable,
      options,
      stage: 'create-base',
      message: 'Создание временной базы 1С...',
      args: buildCreateInfobaseArgs(baseDir, path.join(tempDir, 'create.log')),
      logPath: path.join(tempDir, 'create.log'),
      failureMessage: 'Не удалось создать временную базу 1С',
    });

    const mainConfigRoot = resolveConfigDir(options.projectRoot, 'cf');
    if (target === 'cfe' && fs.existsSync(path.join(mainConfigRoot, 'Configuration.xml'))) {
      const mainLog = path.join(tempDir, 'load-main.log');
      await runPrepareStage({
        invokeProcess,
        executable,
        options,
        stage: 'load-main',
        message: 'Загрузка основной конфигурации во временную базу...',
        args: buildLoadConfigArgs(baseDir, mainConfigRoot, mainLog),
        logPath: mainLog,
        failureMessage: 'Не удалось загрузить основную конфигурацию во временную базу',
      });
    }

    if (target === 'cfe') {
      const extensionLog = path.join(tempDir, 'load-extension.log');
      await runPrepareStage({
        invokeProcess,
        executable,
        options,
        stage: 'load-extension',
        message: `Загрузка расширения "${extensionName}" во временную базу...`,
        args: buildLoadConfigArgs(baseDir, configRoot, extensionLog, extensionName),
        logPath: extensionLog,
        failureMessage: `Не удалось загрузить расширение "${extensionName}" во временную базу`,
      });
    } else {
      const mainLog = path.join(tempDir, 'load-main.log');
      await runPrepareStage({
        invokeProcess,
        executable,
        options,
        stage: 'load-main',
        message: 'Загрузка исходников во временную базу...',
        args: buildLoadConfigArgs(baseDir, configRoot, mainLog),
        logPath: mainLog,
        failureMessage: 'Не удалось загрузить исходники во временную базу',
      });
    }

    const checkLogPath = path.join(tempDir, 'check.log');
    const checkMessage = options.mode === 'syntax'
      ? 'Синтаксический контроль модулей...'
      : 'Проверка конфигурации...';
    const checkStage = await runCheckStage({
      invokeProcess,
      executable,
      options,
      args: buildCheckArgs(baseDir, options.mode, checkLogPath, extensionName),
      logPath: checkLogPath,
      message: checkMessage,
      extensionName,
    });

    return {
      mode: options.mode,
      target,
      ...(target === 'cfe' ? { extensionName } : {}),
      configRoot,
      diagnostics: checkStage.diagnostics,
      clean: checkStage.clean,
      checkLog: checkStage.logText,
    };
  } finally {
    try {
      removeTempDir(tempDir);
    } catch (error) {
      options.log?.(`[platform-check][warn] не удалось удалить временный каталог ${tempDir}: ${errorMessage(error)}`);
    }
  }
}

interface StageContext {
  readonly invokeProcess: typeof runProcessWithOnecParamFile;
  readonly executable: string;
  readonly options: PlatformCheckRunOptions;
  readonly args: readonly string[];
  readonly logPath: string;
}

interface PrepareStageContext extends StageContext {
  readonly stage: Exclude<PlatformCheckStage, 'check'>;
  readonly message: string;
  readonly failureMessage: string;
}

async function runPrepareStage(context: PrepareStageContext): Promise<void> {
  const result = await executeStage(context, context.stage, context.message);
  if (result.exitCode !== 0) {
    throw new PlatformCheckError(
      'prepare-failed',
      `${context.failureMessage} (код ${String(result.exitCode)}): ${summarizeProcessFailure(result.logText, result.run)}`
    );
  }
}

interface CheckStageContext extends StageContext {
  readonly message: string;
  readonly extensionName?: string;
}

async function runCheckStage(context: CheckStageContext): Promise<{
  readonly clean: boolean;
  readonly diagnostics: readonly PlatformCheckDiagnostic[];
  readonly logText: string;
}> {
  const result = await executeStage(context, 'check', context.message);
  const parsed = parsePlatformCheckLog(result.logText, {
    ...(context.extensionName ? { extensionName: context.extensionName } : {}),
  });
  if (parsed.status === 'clean' && result.exitCode === 0) {
    return { clean: true, diagnostics: [], logText: result.logText };
  }
  if (parsed.status === 'diagnostics') {
    return { clean: false, diagnostics: parsed.diagnostics, logText: result.logText };
  }
  const flag = context.options.mode === 'syntax' ? '/CheckModules' : '/CheckConfig';
  if (result.exitCode === 0) {
    throw new PlatformCheckError(
      'unsupported',
      `Платформа 1С не выполнила проверку: ключ ${flag} не поддержан версией платформы или проверка не запущена `
      + `(журнал не содержит диагностик и маркера успеха). ${summarizeProcessFailure(result.logText, result.run)}`.trim()
    );
  }
  throw new PlatformCheckError(
    'check-failed',
    `Проверка ${flag} завершилась ошибкой платформы (код ${String(result.exitCode)}): ${summarizeProcessFailure(result.logText, result.run)}`
  );
}

interface ExecutedStage {
  readonly exitCode: number;
  readonly logText: string;
  readonly run: ProcessRunResult;
}

async function executeStage(
  context: StageContext,
  stage: PlatformCheckStage,
  message: string
): Promise<ExecutedStage> {
  context.options.log?.(`[platform-check] ${message}`);
  context.options.onStage?.({ stage, message });
  let run: ProcessRunResult;
  try {
    run = await context.invokeProcess({
      command: context.executable,
      args: [...context.args],
      cancellationToken: context.options.cancellationToken,
    });
  } catch (error) {
    throw new PlatformCheckError(
      'launch-failed',
      `Не удалось запустить Конфигуратор 1С (${context.executable}): ${errorMessage(error)}`
    );
  }
  if (run.canceled) {
    throw new PlatformCheckError('canceled', 'Проверка отменена пользователем.');
  }
  if (run.timedOut) {
    throw new PlatformCheckError('launch-failed', `Конфигуратор 1С не завершил этап «${message}» по таймауту.`);
  }
  const logText = readLogFile(context.logPath);
  const licenseText = [logText, run.lastStderr, run.lastStdout].find((text) => LICENSE_MARKER.test(text));
  if (licenseText !== undefined) {
    throw new PlatformCheckError(
      'license',
      `Проверка не выполнена: платформа 1С сообщила об ошибке лицензии. ${firstMeaningfulLine(licenseText)}`.trim()
    );
  }
  return { exitCode: run.exitCode, logText, run };
}

function readLogFile(filePath: string): string {
  if (!fs.existsSync(filePath)) {
    return '';
  }
  try {
    return decodePlatformCheckLogBuffer(fs.readFileSync(filePath));
  } catch {
    return '';
  }
}

function summarizeProcessFailure(logText: string, run: ProcessRunResult): string {
  const fromLog = firstMeaningfulLine(logText);
  if (fromLog) {
    return fromLog;
  }
  const fromStreams = firstMeaningfulLine(run.lastStderr) || firstMeaningfulLine(run.lastStdout);
  return fromStreams || 'платформа не вывела подробностей';
}

function firstMeaningfulLine(text: string): string {
  const lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const line = lines.slice(0, 3).join(' ');
  return line.length > 400 ? `${line.slice(0, 397)}...` : line;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function buildCreateInfobaseArgs(basePath: string, logPath: string): string[] {
  return [
    'CREATEINFOBASE',
    `File="${basePath}";`,
    '/Out',
    logPath,
    '/DisableStartupDialogs',
    '/DisableStartupMessages',
  ];
}

export function buildLoadConfigArgs(
  basePath: string,
  configDir: string,
  logPath: string,
  extensionName?: string
): string[] {
  const args = ['DESIGNER', '/F', basePath, '/LoadConfigFromFiles', configDir];
  if (extensionName) {
    args.push('-Extension', extensionName);
  }
  args.push('/Out', logPath, '/DisableStartupDialogs', '/DisableStartupMessages');
  return args;
}

export function buildCheckArgs(
  basePath: string,
  mode: PlatformCheckMode,
  logPath: string,
  extensionName?: string
): string[] {
  const args = ['DESIGNER', '/F', basePath, mode === 'syntax' ? '/CheckModules' : '/CheckConfig'];
  if (mode === 'configuration') {
    args.push('-ConfigLogIntegrity');
  }
  args.push(...CHECK_MODES);
  if (extensionName) {
    args.push('-Extension', extensionName);
  }
  args.push('/Out', logPath, '/DisableStartupDialogs', '/DisableStartupMessages');
  return args;
}
