import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readProjectPlatformHint } from '../../environment/ProjectEnvironmentService';
import { isPathInsideRoot, pathKey } from '../../fs/PathKey';
import { removeFileWithRetries, removePathWithRetries } from '../../fs/PathRemoval';
import { renamePathWithRetries } from '../../fs/PathRename';
import { realPathOfExistingPrefix } from '../../fs/WorkspaceWritePath';
import { resolveV8ExecutablePath } from '../../process';
import { runConversionSteps } from './externalProject';
import { resolveExternalObjectXmlPath } from './externalObjectShared';
import { runValidation } from './externalObjectValidation';

export type BuiltExternalObjectKind = 'epf' | 'erf';

export interface BuildExternalObjectOptions {
  readonly objectPath: string;
  readonly outputFile: string;
  readonly overwrite?: boolean;
  /** Корень проекта: из его env.json берётся подсказка пути к платформе 1С. */
  readonly projectRoot: string;
}

export interface BuildExternalObjectResult {
  readonly outcome: 'done';
  readonly kind: BuiltExternalObjectKind;
  readonly sourceFile: string;
  readonly outputFile: string;
  readonly overwritten: boolean;
  readonly changedFiles: readonly string[];
}

export interface ExternalObjectBuildRuntime {
  /** Подмена rename для проверки восстановления target при сбое публикации. */
  readonly renamePath?: (oldPath: string, newPath: string) => void;
}

interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
}

interface NodeIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

interface OutputTargetSnapshotBase {
  readonly physicalOutput: string;
  readonly projectRootPhysical: string;
  readonly parentIdentity: NodeIdentity | undefined;
}

interface NewOutputTargetSnapshot extends OutputTargetSnapshotBase {
  readonly existed: false;
}

interface ExistingOutputTargetSnapshot extends OutputTargetSnapshotBase {
  readonly existed: true;
  readonly fileIdentity: FileIdentity;
}

type OutputTargetSnapshot = NewOutputTargetSnapshot | ExistingOutputTargetSnapshot;

/**
 * Шаги Конфигуратора для упаковки XML-исходников во внешний объект.
 * Временная файловая ИБ создаётся так же, как при импорте EPF/ERF
 * (`externalProject.ts`), чтобы не зависеть от базы проекта.
 */
export function buildExternalObjectSteps(tmpDir: string, sourceFile: string, outputFile: string): string[][] {
  const db = path.join(tmpDir, 'db');
  return [
    ['CREATEINFOBASE', `File="${db}";`],
    ['DESIGNER', '/F', db, '/LoadExternalDataProcessorOrReportFromFiles', sourceFile, outputFile],
  ];
}

function resolveBuildSource(objectPath: string): { sourceFile: string; kind: BuiltExternalObjectKind } {
  const sourceFile = resolveExternalObjectXmlPath(objectPath);
  if (!sourceFile) {
    throw new Error(`Исходники внешнего объекта не найдены: ${objectPath}`);
  }
  const validation = runValidation({ objectPath: sourceFile, maxErrors: 1 });
  if (validation.type === 'unknown' || validation.errors > 0) {
    throw new Error(`Исходники внешнего объекта не прошли проверку:\n${validation.lines.join('\n')}`);
  }
  return { sourceFile, kind: validation.type === 'ExternalReport' ? 'erf' : 'epf' };
}

function validateOutputExtension(outputFile: string, kind: BuiltExternalObjectKind): void {
  const expected = `.${kind}`;
  const actual = path.extname(outputFile).toLowerCase();
  if (actual !== expected) {
    throw new Error(`Для типа ${kind.toUpperCase()} требуется файл с расширением "${expected}", указан "${actual}": ${outputFile}`);
  }
}

function lstatIfExists(targetPath: string): fs.BigIntStats | undefined {
  try {
    return fs.lstatSync(targetPath, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

function fileIdentityOf(stats: fs.BigIntStats): FileIdentity {
  return { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs };
}

function nodeIdentityOf(stats: fs.BigIntStats): NodeIdentity {
  return { dev: stats.dev, ino: stats.ino };
}

function sameNodeIdentity(a: NodeIdentity, b: NodeIdentity): boolean {
  return [a.dev === b.dev, a.ino === b.ino].every(Boolean);
}

function sameFileIdentity(a: FileIdentity, b: FileIdentity): boolean {
  return [
    a.dev === b.dev,
    a.ino === b.ino,
    a.size === b.size,
    a.mtimeNs === b.mtimeNs,
  ].every(Boolean);
}

function targetStateError(outputFile: string, stats: fs.BigIntStats | undefined): Error {
  if (stats?.isDirectory()) {
    return new Error(`Цель сборки является каталогом: ${outputFile}`);
  }
  if (stats && !stats.isFile()) {
    return new Error(`Цель сборки не является обычным файлом: ${outputFile}`);
  }
  return new Error(`Цель сборки изменилась во время сборки: ${outputFile}`);
}

function matchesFileIdentity(stats: fs.BigIntStats | undefined, expected: FileIdentity): boolean {
  if (!stats) {
    return false;
  }
  if (!stats.isFile()) {
    return false;
  }
  return sameFileIdentity(fileIdentityOf(stats), expected);
}

function physicalTargetPath(outputFile: string): string {
  return path.join(realPathOfExistingPrefix(path.dirname(outputFile)), path.basename(outputFile));
}

function inspectOutputTarget(
  outputFile: string,
  overwrite: boolean,
  projectRoot: string
): OutputTargetSnapshot {
  const projectRootPhysical = realPathOfExistingPrefix(path.resolve(projectRoot));
  const physicalOutput = physicalTargetPath(outputFile);
  if (!isPathInsideRoot(projectRootPhysical, physicalOutput)) {
    throw new Error(`Цель сборки находится вне проекта: ${outputFile}`);
  }
  const targetStats = lstatIfExists(outputFile);
  if (targetStats && !targetStats.isFile()) {
    throw targetStateError(outputFile, targetStats);
  }
  const parentStats = lstatIfExists(path.dirname(outputFile));
  const parentIdentity = parentStats ? nodeIdentityOf(parentStats) : undefined;
  if (!targetStats) {
    return { existed: false, physicalOutput, projectRootPhysical, parentIdentity };
  }
  if (!overwrite) {
    throw new Error(`Файл уже существует: ${outputFile}. Разрешите перезапись, чтобы заменить его.`);
  }
  return {
    existed: true,
    fileIdentity: fileIdentityOf(targetStats),
    physicalOutput,
    projectRootPhysical,
    parentIdentity,
  };
}

function assertPhysicalLocation(snapshot: OutputTargetSnapshot, outputFile: string): void {
  const currentPhysical = physicalTargetPath(outputFile);
  if (!isPathInsideRoot(snapshot.projectRootPhysical, currentPhysical)) {
    throw new Error(`Цель сборки оказалась вне проекта во время сборки: ${outputFile}`);
  }
  if (pathKey(currentPhysical) !== pathKey(snapshot.physicalOutput)) {
    throw new Error(`Родительский каталог цели сборки изменился во время сборки: ${outputFile}`);
  }
}

function assertParentUnchanged(snapshot: OutputTargetSnapshot, outputFile: string): void {
  const parentStats = lstatIfExists(path.dirname(outputFile));
  if (snapshot.parentIdentity) {
    if (!parentStats || !sameNodeIdentity(snapshot.parentIdentity, nodeIdentityOf(parentStats))) {
      throw new Error(`Родительский каталог цели сборки изменился во время сборки: ${outputFile}`);
    }
    return;
  }
  if (parentStats) {
    throw new Error(`Родительский каталог цели сборки изменился во время сборки: ${outputFile}`);
  }
}

function assertTargetState(snapshot: OutputTargetSnapshot, outputFile: string): void {
  const stats = lstatIfExists(outputFile);
  if (!snapshot.existed) {
    if (stats) {
      if (stats.isFile()) {
        throw new Error(`Файл уже существует: ${outputFile}. Разрешите перезапись, чтобы заменить его.`);
      }
      throw targetStateError(outputFile, stats);
    }
    return;
  }
  if (!stats || !matchesFileIdentity(stats, snapshot.fileIdentity)) {
    throw targetStateError(outputFile, stats);
  }
}

function publishOverwrite(
  outputFile: string,
  publishPath: string,
  backupPath: string,
  expectedIdentity: FileIdentity,
  rename: (oldPath: string, newPath: string) => void
): void {
  rename(outputFile, backupPath);
  const backupStats = lstatIfExists(backupPath);
  if (!matchesFileIdentity(backupStats, expectedIdentity)) {
    if (backupStats) {
      rename(backupPath, outputFile);
    }
    throw targetStateError(outputFile, backupStats);
  }
  try {
    rename(publishPath, outputFile);
  } catch (error) {
    rename(backupPath, outputFile);
    throw error;
  }
  removeFileWithRetries(backupPath);
}

export async function buildExternalObject(
  options: BuildExternalObjectOptions,
  runtime: ExternalObjectBuildRuntime = {}
): Promise<BuildExternalObjectResult> {
  const { sourceFile, kind } = resolveBuildSource(options.objectPath);
  const outputFile = path.resolve(options.outputFile);
  validateOutputExtension(outputFile, kind);
  const snapshot = inspectOutputTarget(outputFile, options.overwrite === true, options.projectRoot);
  const overwritten = snapshot.existed;
  const rename = runtime.renamePath ?? renamePathWithRetries;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-external-build-'));
  try {
    const staged = path.join(tmp, `result.${kind}`);
    const command = resolveV8ExecutablePath(readProjectPlatformHint(options.projectRoot));
    const log = path.join(tmp, 'platform.log');
    await runConversionSteps(command, buildExternalObjectSteps(tmp, sourceFile, staged), log);
    if (!fs.existsSync(staged) || fs.statSync(staged).size === 0) {
      const detail = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim() : '';
      throw new Error(`Конфигуратор завершился без файла результата: ${staged}${detail ? `\n${detail}` : ''}`);
    }
    const targetDir = path.dirname(outputFile);
    assertPhysicalLocation(snapshot, outputFile);
    assertParentUnchanged(snapshot, outputFile);
    fs.mkdirSync(targetDir, { recursive: true });
    assertPhysicalLocation(snapshot, outputFile);
    assertTargetState(snapshot, outputFile);
    const suffix = `${String(process.pid)}-${String(Date.now())}`;
    const baseName = path.basename(outputFile);
    const publishPath = path.join(targetDir, `.${baseName}.${suffix}.onecdev.part`);
    const backupPath = path.join(targetDir, `.${baseName}.${suffix}.onecdev.backup`);
    try {
      fs.copyFileSync(staged, publishPath);
      // Платформа работает асинхронно: вид и идентичность цели могли смениться за это время.
      assertPhysicalLocation(snapshot, outputFile);
      assertTargetState(snapshot, outputFile);
      if (!snapshot.existed) {
        rename(publishPath, outputFile);
      } else {
        publishOverwrite(outputFile, publishPath, backupPath, snapshot.fileIdentity, rename);
      }
    } finally {
      removeFileWithRetries(publishPath);
    }
    return { outcome: 'done', kind, sourceFile, outputFile, overwritten, changedFiles: [outputFile] };
  } finally {
    removePathWithRetries(tmp);
  }
}
