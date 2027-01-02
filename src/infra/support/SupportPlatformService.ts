import * as fs from 'fs';
import * as path from 'path';
import { decode } from 'iconv-lite';
import { resolveDumpStagingPath } from '../cfFile/CfFileValidation';
import { resolveV8ExecutablePath } from '../process/OnecPlatform';
import { onecParamArgToString } from '../process/OnecParamFile';

import {
  recoverGarbledText,
  runProcessWithOnecParamFile,
  type CancellationLike,
  type OnecParamArg,
  type ProcessRunOptions,
  type ProcessRunResult,
} from '../process';
import { readConfigurationIdentity, type ConfigurationIdentity } from '../xml/ConfigurationIdentity';

export type SupportPlatformRunOptions = Omit<ProcessRunOptions, 'args'> & { args: readonly OnecParamArg[] };
export type SupportPlatformRunner = (options: SupportPlatformRunOptions) => Promise<ProcessRunResult>;

export interface SupportPlatformOptions {
  readonly v8Path: string;
  readonly runner?: SupportPlatformRunner;
  readonly log?: (line: string) => void;
}

export interface PreparedVendorUpdate {
  readonly baseXmlDir: string;
  readonly targetXmlDir: string;
  readonly oldVendorCf: string;
  readonly newVendorCf: string;
  readonly baseIdentity: ConfigurationIdentity;
  readonly targetIdentity: ConfigurationIdentity;
}

export interface PrepareVendorUpdateOptions {
  readonly workDir: string;
  readonly projectConfigRoot: string;
  readonly oldVendorCf: string;
  /** Если не задан — сравнение с текущей копией поставщика. */
  readonly targetFile?: string;
  readonly cancellationToken?: CancellationLike;
}

export interface CreateDistributionOptions {
  readonly workDir: string;
  readonly configRoot: string;
  readonly outputCf: string;
  readonly outputCfu?: string;
  readonly previousCf?: string;
  readonly overwrite?: boolean;
  readonly cancellationToken?: CancellationLike;
}

export interface CreateDistributionResult {
  readonly outputCf: string;
  readonly outputCfu?: string;
}

const DESIGNER_TIMEOUT_MS = 300_000;
const FAILURE_LOG_RE = /(?:^|\r?\n)\s*(?:Невозможно|Ошибка|Неверные|Информационная база не обнаружена|Файл не содержит доступных обновлений|Загрузка невозможна|Не удалось|Не найден)/i;

function designerArgs(dbPath: string, commandArgs: readonly string[], logFile: string): OnecParamArg[] {
  return [
    'DESIGNER',
    '/F',
    path.resolve(dbPath),
    ...commandArgs,
    '/DisableStartupDialogs',
    '/DisableStartupMessages',
    '/Out',
    path.resolve(logFile),
  ];
}

export function buildSupportLoadCfgArgs(dbPath: string, cfFile: string, logFile: string): OnecParamArg[] {
  return designerArgs(dbPath, ['/LoadCfg', path.resolve(cfFile)], logFile);
}

export function buildSupportUpdateCfgArgs(dbPath: string, updateFile: string, logFile: string): OnecParamArg[] {
  return designerArgs(dbPath, ['/UpdateCfg', path.resolve(updateFile)], logFile);
}

export function buildSupportDumpXmlArgs(dbPath: string, outputDir: string, logFile: string): OnecParamArg[] {
  return designerArgs(
    dbPath,
    ['/DumpConfigToFiles', path.resolve(outputDir), '-Format', 'Hierarchical'],
    logFile
  );
}

export function buildSupportDumpCfgArgs(dbPath: string, outputCf: string, logFile: string): OnecParamArg[] {
  return designerArgs(dbPath, ['/DumpCfg', path.resolve(outputCf)], logFile);
}

export function buildSupportLoadXmlArgs(dbPath: string, configRoot: string, logFile: string): OnecParamArg[] {
  return designerArgs(
    dbPath,
    ['/LoadConfigFromFiles', path.resolve(configRoot), '-Format', 'Hierarchical'],
    logFile
  );
}

export function buildSupportUpdateDbArgs(dbPath: string, logFile: string): OnecParamArg[] {
  return designerArgs(dbPath, ['/UpdateDBCfg'], logFile);
}

export function buildSupportCreateBaseArgs(dbPath: string): OnecParamArg[] {
  return ['CREATEINFOBASE', `File="${path.resolve(dbPath)}";`];
}

export function buildSupportCreateDistributionArgs(
  dbPath: string,
  options: { readonly outputCf: string; readonly outputCfu?: string; readonly previousCf?: string },
  logFile: string
): OnecParamArg[] {
  const args = ['/CreateDistributionFiles', '-cffile', path.resolve(options.outputCf)];
  if (options.outputCfu) {
    args.push('-cfufile', path.resolve(options.outputCfu));
    if (options.previousCf) {
      args.push('-f', path.resolve(options.previousCf));
    }
  }
  return designerArgs(dbPath, args, logFile);
}

function validateExistingFile(filePath: string, what: string): void {
  if (!fs.existsSync(filePath)) {
    throw new Error(`${what} не найден: ${filePath}`);
  }
  if (!fs.statSync(filePath).isFile()) {
    throw new Error(`${what} не является файлом: ${filePath}`);
  }
  if (fs.statSync(filePath).size === 0) {
    throw new Error(`${what} пуст (0 байт): ${filePath}`);
  }
}

export function validateSupportUpdateFile(filePath: string): void {
  if (!filePath.trim()) {
    throw new Error('Не указан файл обновления/конфигурации поставщика.');
  }
  const extension = path.extname(filePath).toLowerCase();
  if (extension !== '.cf' && extension !== '.cfu') {
    throw new Error(`Ожидается файл .cf или .cfu поставщика, указан: ${filePath}`);
  }
  validateExistingFile(filePath, 'Файл обновления поставщика');
}

export function validateDistributionRequest(options: {
  readonly outputCf: string;
  readonly outputCfu?: string;
  readonly previousCf?: string;
  readonly overwrite?: boolean;
}): void {
  if (!options.outputCf.trim()) {
    throw new Error('Не указан путь к файлу поставки .cf.');
  }
  if (path.extname(options.outputCf).toLowerCase() !== '.cf') {
    throw new Error(`Для файла поставки ожидается суффикс ".cf": ${options.outputCf}`);
  }
  if (options.outputCfu !== undefined) {
    if (!options.outputCfu.trim() || path.extname(options.outputCfu).toLowerCase() !== '.cfu') {
      throw new Error(`Для файла обновления ожидается суффикс ".cfu": ${options.outputCfu}`);
    }
    if (!options.previousCf?.trim()) {
      throw new Error('Для создания файла обновления .cfu нужен предыдущий файл поставщика (-PreviousCf).');
    }
    if (path.extname(options.previousCf).toLowerCase() !== '.cf') {
      throw new Error(`Предыдущий файл поставщика должен быть .cf: ${options.previousCf}`);
    }
    validateExistingFile(options.previousCf, 'Предыдущий файл поставщика');
  }
  for (const [filePath, what] of [
    [options.outputCf, 'Файл поставки'] as const,
    ...(options.outputCfu ? [[options.outputCfu, 'Файл обновления'] as const] : []),
  ]) {
    const targetDir = path.dirname(filePath);
    if (!fs.existsSync(targetDir)) {
      throw new Error(`Каталог назначения не существует: ${targetDir}`);
    }
    if (options.overwrite !== true && fs.existsSync(filePath)) {
      throw new Error(`${what} уже существует: ${filePath}. Разрешите перезапись.`);
    }
  }
}

function decodeLog(filePath: string): string {
  if (!fs.existsSync(filePath)) {
    return '';
  }
  const data = fs.readFileSync(filePath);
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) {
    return data.subarray(2).toString('utf16le');
  }
  if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) {
    return decode(data.subarray(2), 'utf16-be');
  }
  if (data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) {
    return data.subarray(3).toString('utf-8');
  }
  return recoverGarbledText(data);
}

function moveStaging(staging: string, target: string): void {
  if (fs.existsSync(target)) {
    fs.rmSync(target, { force: true });
  }
  fs.renameSync(staging, target);
}

export class SupportPlatformService {
  private readonly command: string;
  private readonly runner: SupportPlatformRunner;
  private readonly log: (line: string) => void;

  constructor(options: SupportPlatformOptions) {
    this.command = resolveV8ExecutablePath(options.v8Path);
    this.runner = options.runner ?? ((runOptions) => runProcessWithOnecParamFile(runOptions));
    this.log = options.log ?? (() => undefined);
  }

  async prepareVendorUpdate(options: PrepareVendorUpdateOptions): Promise<PreparedVendorUpdate> {
    const projectConfigXml = path.join(options.projectConfigRoot, 'Configuration.xml');
    if (!fs.existsSync(projectConfigXml)) {
      throw new Error(`Не найден корень конфигурации проекта: ${projectConfigXml}`);
    }
    validateExistingFile(options.oldVendorCf, 'Копия конфигурации поставщика');
    if (path.extname(options.oldVendorCf).toLowerCase() !== '.cf') {
      throw new Error(`Копия поставщика должна быть файлом .cf: ${options.oldVendorCf}`);
    }
    if (options.targetFile !== undefined) {
      validateSupportUpdateFile(options.targetFile);
    }
    const workDir = path.resolve(options.workDir);
    fs.mkdirSync(workDir, { recursive: true });
    const baseXmlDir = path.join(workDir, 'base-xml');
    const targetXmlDir = path.join(workDir, 'target-xml');
    fs.rmSync(baseXmlDir, { recursive: true, force: true });
    fs.rmSync(targetXmlDir, { recursive: true, force: true });
    const dbBase = path.join(workDir, 'base-ib');
    fs.rmSync(dbBase, { recursive: true, force: true });
    await this.runDesigner(
      buildSupportLoadCfgArgs(dbBase, options.oldVendorCf, path.join(workDir, 'load-old.log')),
      'загрузка старой копии поставщика',
      workDir,
      options.cancellationToken
    );
    await this.runDesigner(
      buildSupportDumpXmlArgs(dbBase, baseXmlDir, path.join(workDir, 'dump-base.log')),
      'выгрузка старой версии поставщика',
      workDir,
      options.cancellationToken
    );

    let newVendorCf: string;
    if (options.targetFile !== undefined) {
      const targetPath = path.resolve(options.targetFile);
      const extension = path.extname(targetPath).toLowerCase();
      if (extension === '.cfu') {
        await this.runDesigner(
          buildSupportUpdateCfgArgs(dbBase, targetPath, path.join(workDir, 'update.log')),
          'применение обновления поставщика во временной базе',
          workDir,
          options.cancellationToken
        );
        await this.runDesigner(
          buildSupportDumpXmlArgs(dbBase, targetXmlDir, path.join(workDir, 'dump-target.log')),
          'выгрузка новой версии поставщика',
          workDir,
          options.cancellationToken
        );
        newVendorCf = path.join(workDir, 'new-vendor.cf');
        await this.runDesigner(
          buildSupportDumpCfgArgs(dbBase, newVendorCf, path.join(workDir, 'dump-vendor-cf.log')),
          'сохранение новой копии поставщика',
          workDir,
          options.cancellationToken
        );
      } else {
        const dbTarget = path.join(workDir, 'target-ib');
        fs.rmSync(dbTarget, { recursive: true, force: true });
        await this.runDesigner(
          buildSupportLoadCfgArgs(dbTarget, targetPath, path.join(workDir, 'load-target.log')),
          'загрузка новой конфигурации поставщика',
          workDir,
          options.cancellationToken
        );
        await this.runDesigner(
          buildSupportDumpXmlArgs(dbTarget, targetXmlDir, path.join(workDir, 'dump-target.log')),
          'выгрузка новой конфигурации поставщика',
          workDir,
          options.cancellationToken
        );
        newVendorCf = path.join(workDir, 'new-vendor.cf');
        await this.runDesigner(
          buildSupportDumpCfgArgs(dbTarget, newVendorCf, path.join(workDir, 'dump-vendor-cf.log')),
          'сохранение новой копии поставщика',
          workDir,
          options.cancellationToken
        );
      }
    } else {
      // Сравнение с текущей копией: новая версия совпадает со старой.
      newVendorCf = path.resolve(options.oldVendorCf);
    }
    const effectiveTargetXmlDir = options.targetFile === undefined ? baseXmlDir : targetXmlDir;
    const projectIdentity = readConfigurationIdentity(path.join(options.projectConfigRoot, 'Configuration.xml'));
    const baseIdentity = readConfigurationIdentity(path.join(baseXmlDir, 'Configuration.xml'));
    const targetIdentity = options.targetFile === undefined
      ? baseIdentity
      : readConfigurationIdentity(path.join(effectiveTargetXmlDir, 'Configuration.xml'));
    this.assertCompatibleIdentity(projectIdentity, baseIdentity, 'Копия поставщика');
    this.assertCompatibleIdentity(projectIdentity, targetIdentity, 'Новая конфигурация поставщика');
    if (options.targetFile !== undefined && baseIdentity.version === targetIdentity.version
      && baseIdentity.uuid === targetIdentity.uuid) {
      throw new Error(
        `Версия конфигурации поставщика не изменилась (${targetIdentity.version || 'без версии'}) — обновление не применимо.`
      );
    }
    return {
      baseXmlDir,
      targetXmlDir: effectiveTargetXmlDir,
      oldVendorCf: path.resolve(options.oldVendorCf),
      newVendorCf,
      baseIdentity,
      targetIdentity,
    };
  }

  async createDistribution(options: CreateDistributionOptions): Promise<CreateDistributionResult> {
    if (!fs.existsSync(path.join(options.configRoot, 'Configuration.xml'))) {
      throw new Error(`Не найден корень конфигурации: ${options.configRoot}`);
    }
    const outputCf = path.resolve(options.outputCf);
    const outputCfu = options.outputCfu ? path.resolve(options.outputCfu) : undefined;
    validateDistributionRequest({
      outputCf,
      outputCfu,
      previousCf: options.previousCf,
      overwrite: options.overwrite,
    });
    const workDir = path.resolve(options.workDir);
    fs.mkdirSync(workDir, { recursive: true });
    const db = path.join(workDir, 'distribution-ib');
    fs.rmSync(db, { recursive: true, force: true });
    await this.runCreateBase(db, workDir, options.cancellationToken);
    await this.runDesigner(
      buildSupportLoadXmlArgs(db, options.configRoot, path.join(workDir, 'load-xml.log')),
      'загрузка XML-выгрузки проекта во временную базу',
      workDir,
      options.cancellationToken
    );
    await this.runDesigner(
      buildSupportUpdateDbArgs(db, path.join(workDir, 'update-db.log')),
      'обновление временной базы',
      workDir,
      options.cancellationToken
    );
    const unique = `${String(process.pid)}-${String(Date.now())}`;
    const stagingCf = resolveDumpStagingPath(outputCf, unique);
    const stagingCfu = outputCfu ? resolveDumpStagingPath(outputCfu, `${unique}-cfu`) : undefined;
    try {
      await this.runDesigner(
        buildSupportCreateDistributionArgs(
          db,
          { outputCf: stagingCf, outputCfu: stagingCfu, previousCf: options.previousCf },
          path.join(workDir, 'distribution.log')
        ),
        'создание файлов поставки',
        workDir,
        options.cancellationToken
      );
      if (!fs.existsSync(stagingCf)) {
        throw new Error('Конфигуратор завершился без создания файла поставки .cf.');
      }
      if (stagingCfu && !fs.existsSync(stagingCfu)) {
        throw new Error('Конфигуратор завершился без создания файла обновления .cfu.');
      }
      moveStaging(stagingCf, outputCf);
      if (stagingCfu && outputCfu) {
        moveStaging(stagingCfu, outputCfu);
      }
      return { outputCf, ...(outputCfu ? { outputCfu } : {}) };
    } finally {
      if (fs.existsSync(stagingCf)) {
        fs.rmSync(stagingCf, { force: true });
      }
      if (stagingCfu && fs.existsSync(stagingCfu)) {
        fs.rmSync(stagingCfu, { force: true });
      }
    }
  }

  private assertCompatibleIdentity(project: ConfigurationIdentity, candidate: ConfigurationIdentity, what: string): void {
    if (!candidate.uuid || candidate.uuid !== project.uuid || candidate.name !== project.name) {
      throw new Error(
        `${what} не совместима с конфигурацией проекта: uuid "${candidate.uuid}" / имя "${candidate.name}", `
        + `ожидалось "${project.uuid}" / "${project.name}".`
      );
    }
  }

  private async runCreateBase(dbPath: string, workDir: string, token?: CancellationLike): Promise<void> {
    this.log('[support-platform] Создание временной информационной базы');
    const result = await this.runner({
      command: this.command,
      args: buildSupportCreateBaseArgs(dbPath),
      cwd: workDir,
      timeoutMs: DESIGNER_TIMEOUT_MS,
      cancellationToken: token,
    });
    if (result.canceled) {
      throw new Error('Операция отменена.');
    }
    if (result.exitCode !== 0 || result.timedOut) {
      throw new Error(`Не удалось создать временную базу (код ${String(result.exitCode)}): ${result.lastStderr || result.lastStdout}`);
    }
  }

  private async runDesigner(
    args: OnecParamArg[],
    label: string,
    workDir: string,
    token?: CancellationLike
  ): Promise<void> {
    this.log(`[support-platform] ${label}`);
    const logFile = onecParamArgToString(args[args.length - 1]);
    const result = await this.runner({
      command: this.command,
      args,
      cwd: workDir,
      timeoutMs: DESIGNER_TIMEOUT_MS,
      cancellationToken: token,
    });
    if (result.canceled) {
      throw new Error('Операция отменена.');
    }
    const logText = decodeLog(logFile).trim();
    if (result.exitCode !== 0 || result.timedOut || FAILURE_LOG_RE.test(logText)) {
      const detail = logText || [result.lastStderr, result.lastStdout].filter(Boolean).join('\n');
      throw new Error(`Конфигуратор: ${label} — ${detail || `код ${String(result.exitCode)}`}`);
    }
  }
}
