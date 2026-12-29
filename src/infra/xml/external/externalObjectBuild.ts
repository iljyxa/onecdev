import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readProjectPlatformHint } from '../../environment/ProjectEnvironmentService';
import { removePathWithRetries } from '../../fs/PathRemoval';
import { renamePathWithRetries } from '../../fs/PathRename';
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

function assertOutputTarget(outputFile: string, overwrite: boolean): boolean {
  if (!fs.existsSync(outputFile)) {
    return false;
  }
  if (fs.statSync(outputFile).isDirectory()) {
    throw new Error(`Цель сборки является каталогом: ${outputFile}`);
  }
  if (!overwrite) {
    throw new Error(`Файл уже существует: ${outputFile}. Разрешите перезапись, чтобы заменить его.`);
  }
  return true;
}

export async function buildExternalObject(
  options: BuildExternalObjectOptions,
  runtime: ExternalObjectBuildRuntime = {}
): Promise<BuildExternalObjectResult> {
  const { sourceFile, kind } = resolveBuildSource(options.objectPath);
  const outputFile = path.resolve(options.outputFile);
  validateOutputExtension(outputFile, kind);
  const overwritten = assertOutputTarget(outputFile, options.overwrite === true);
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
    fs.mkdirSync(targetDir, { recursive: true });
    const suffix = `${String(process.pid)}-${String(Date.now())}`;
    const baseName = path.basename(outputFile);
    const publishPath = path.join(targetDir, `.${baseName}.${suffix}.onecdev.part`);
    const backupPath = path.join(targetDir, `.${baseName}.${suffix}.onecdev.backup`);
    try {
      fs.copyFileSync(staged, publishPath);
      if (!overwritten) {
        // Файл мог появиться, пока платформа собирала результат: не перезаписываем его.
        if (fs.existsSync(outputFile)) {
          throw new Error(`Файл уже существует: ${outputFile}. Разрешите перезапись, чтобы заменить его.`);
        }
        rename(publishPath, outputFile);
      } else {
        rename(outputFile, backupPath);
        try {
          rename(publishPath, outputFile);
        } catch (error) {
          rename(backupPath, outputFile);
          throw error;
        }
        removePathWithRetries(backupPath);
      }
    } finally {
      removePathWithRetries(publishPath);
    }
    return { outcome: 'done', kind, sourceFile, outputFile, overwritten, changedFiles: [outputFile] };
  } finally {
    removePathWithRetries(tmp);
  }
}
