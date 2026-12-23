import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, type ChildProcess, type SpawnOptions } from 'child_process';
import { FS_RM_MAX_RETRIES, FS_RM_RETRY_DELAY_MS } from '../fs/PathRemoval';
import { isStale, readDirOrEmptyAsync, readMtimeMs } from '../fs/WorkspaceTempDir';
import { runProcess, type ProcessRunOptions, type ProcessRunResult } from './ProcessRunner';
import { writeProtectedUtf8BomFile } from './ProcessSecrets';

/**
 * Запуск процессов 1С через файл параметров `/@<файл>`.
 *
 * Пароли базы и хранилища нельзя передавать в командной строке: она видна
 * другим процессам через `ps` и `/proc/<pid>/cmdline`. Платформа принимает
 * ключ `/@<файл>`, но он ЗАМЕНЯЕТ ВСЮ командную строку: в файле должны быть
 * режим (`DESIGNER`/`ENTERPRISE`/`CREATEINFOBASE`) и все параметры. Поэтому
 * файл параметров — единственный аргумент процесса, а его содержимое доступно
 * только владельцу (каталог 0700, файл 0600).
 */

const MODE_KEYWORDS = new Set(['DESIGNER', 'ENTERPRISE', 'CREATEINFOBASE']);

export const ONEC_PARAM_TEMP_PREFIX = 'onecdev-onec-params-';

/**
 * Аргумент платформы. Склеенные «ключ+значение» (`/P<пароль>`, `/N<пользователь>`)
 * представляются ЯВНО, а не угадываются по началу строки: иначе пароль со слешем
 * или значение вида `/Private`/`/Natalia` ломают сериализацию.
 */
export interface FusedOnecParamArg {
  readonly key: string;
  readonly value: string;
}

export type OnecParamArg = string | FusedOnecParamArg;

export function fusedOnecParamArg(key: string, value: string): FusedOnecParamArg {
  return { key, value };
}

/** Представление структурированного аргумента строкой — для логов и маскера. */
export function onecParamArgToString(arg: OnecParamArg): string {
  return typeof arg === 'string' ? arg : `${arg.key}${arg.value}`;
}

export function onecParamArgsToStrings(args: readonly OnecParamArg[]): string[] {
  return args.map(onecParamArgToString);
}

function quoteOnecValue(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function formatOnecArg(arg: OnecParamArg): string {
  if (typeof arg !== 'string') {
    return `${arg.key}${quoteOnecValue(arg.value)}`;
  }
  if (arg.length === 0) {
    return '""';
  }
  if (MODE_KEYWORDS.has(arg)) {
    return arg;
  }
  if (/[\s"]/.test(arg)) {
    return quoteOnecValue(arg);
  }
  if (arg.startsWith('/') || arg.startsWith('-')) {
    return arg;
  }
  return quoteOnecValue(arg);
}

/**
 * Сериализует полный вектор аргументов в строку файла параметров `/@`.
 * Значения закавычиваются, внутренняя кавычка удваивается (например
 * `/P"Секрет 1""23"`), поэтому пробелы и кавычки в путях и паролях не ломают
 * разбор платформой.
 */
export function serializeOnecParamFileArgs(args: readonly OnecParamArg[]): string {
  return args.map(formatOnecArg).join(' ');
}

export interface OnecParamFile {
  readonly filePath: string;
  /** Готовый единственный аргумент запуска: `/@<путь>`. */
  readonly arg: string;
  dispose(): void;
}

function removeParamFileDirectory(dirPath: string): void {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    /* c8 ignore next -- ошибка удаления временного каталога не должна ломать результат операции. */
  }
}

/** Создаёт защищённый временный файл параметров и возвращает аргумент `/@<путь>`. */
export function createOnecParamFile(
  args: readonly OnecParamArg[],
  tempPrefix = ONEC_PARAM_TEMP_PREFIX
): OnecParamFile {
  const dirPath = fs.mkdtempSync(path.join(os.tmpdir(), tempPrefix));
  try {
    // На POSIX убирает влияние umask; на Windows chmod игнорируется без ошибки.
    fs.chmodSync(dirPath, 0o700);
    const filePath = path.join(dirPath, 'params.txt');
    const content = `${serializeOnecParamFileArgs(args)}\n`;
    writeProtectedUtf8BomFile(filePath, content);
    let disposed = false;
    return {
      filePath,
      arg: `/@${filePath}`,
      dispose: () => {
        if (disposed) {
          return;
        }
        disposed = true;
        removeParamFileDirectory(dirPath);
      },
    };
  } catch (error) {
    /* c8 ignore start -- защита от утечки каталога при отказе ФС; штатная запись сюда не попадает. */
    removeParamFileDirectory(dirPath);
    throw error;
    /* c8 ignore stop */
  }
}

/** Создаёт файл параметров на время операции и гарантированно удаляет его. */
export async function withOnecParamFile<T>(
  args: readonly OnecParamArg[],
  action: (paramFile: OnecParamFile) => Promise<T> | T,
  tempPrefix = ONEC_PARAM_TEMP_PREFIX
): Promise<T> {
  const paramFile = createOnecParamFile(args, tempPrefix);
  try {
    return await action(paramFile);
  } finally {
    paramFile.dispose();
  }
}

/** Запускает процесс 1cv8 с единственным аргументом `/@<файл параметров>`. */
export async function runProcessWithOnecParamFile(
  options: Omit<ProcessRunOptions, 'args'> & { args: readonly OnecParamArg[] },
  tempPrefix = ONEC_PARAM_TEMP_PREFIX
): Promise<ProcessRunResult> {
  const { args, ...rest } = options;
  return withOnecParamFile(args, (paramFile) => runProcess({ ...rest, args: [paramFile.arg] }), tempPrefix);
}

export interface SpawnedOnecProcess {
  readonly child: ChildProcess;
  readonly paramFile: OnecParamFile;
}

/**
 * Запускает долгоживущий/интерактивный процесс 1cv8 через файл параметров.
 * Файл удаляется только после фактического выхода процесса (или ошибки spawn),
 * а при синхронном исключении spawn — сразу.
 */
export function spawnWithOnecParamFile(
  command: string,
  args: readonly OnecParamArg[],
  spawnOptions: SpawnOptions,
  tempPrefix = ONEC_PARAM_TEMP_PREFIX
): SpawnedOnecProcess {
  const paramFile = createOnecParamFile(args, tempPrefix);
  try {
    const child = spawn(command, [paramFile.arg], spawnOptions);
    const dispose = (): void => { paramFile.dispose(); };
    child.once('exit', dispose);
    child.once('error', dispose);
    return { child, paramFile };
  } catch (error) {
    // Синхронный отказ spawn: файл параметров не должен остаться на диске.
    paramFile.dispose();
    throw error;
  }
}

/**
 * Подметает в `os.tmpdir()` осиротевшие каталоги файлов параметров 1С старше
 * `maxAgeMs` (аварийное завершение Extension Host для интерактивного запуска).
 * Свежие каталоги живых процессов не трогаются: защита — возраст, как у
 * `pruneStaleImportTempDirs`.
 */
export async function pruneStaleOnecParamDirs(
  now: Date,
  maxAgeMs: number,
  tempRoot: string = os.tmpdir()
): Promise<string[]> {
  const nowMs = now.getTime();
  const removed: string[] = [];
  for (const entry of await readDirOrEmptyAsync(tempRoot)) {
    if (!entry.isDirectory() || !entry.name.startsWith(ONEC_PARAM_TEMP_PREFIX)) {
      continue;
    }
    const dir = path.join(tempRoot, entry.name);
    if (isStale(await readMtimeMs(dir), nowMs, maxAgeMs)) {
      await fs.promises.rm(dir, {
        recursive: true,
        force: true,
        maxRetries: FS_RM_MAX_RETRIES,
        retryDelay: FS_RM_RETRY_DELAY_MS,
      });
      removed.push(dir);
    }
  }
  return removed;
}
