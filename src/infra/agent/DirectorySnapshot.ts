import { runBackgroundTask } from '../cache/BackgroundTask';
import type { ReportFiles } from '../../domain/OperationProgress';
import * as fs from 'fs';
import * as path from 'path';
import { removePathWithRetries } from '../fs/PathRemoval';
import { buildSnapshotBackupDirName } from '../fs/WorkspaceTempDir';

export interface DirectorySnapshotOptions {
  /**
   * Проверка владельца/границ записи. Вызывается после асинхронной подготовки
   * перед синхронной заменой и повторно перед запасным пофайловым путём.
   */
  readonly beforeWrite?: (targetDir: string) => void;
}

export function syncDirectorySnapshot(
  sourceDir: string,
  targetDir: string,
  onFiles?: ReportFiles,
  options: DirectorySnapshotOptions = {},
): void {
  if (!fs.existsSync(sourceDir)) {
    throw new Error(`Каталог источника не найден: ${sourceDir}`);
  }

  options.beforeWrite?.(targetDir);
  if (replaceDirectorySnapshot(sourceDir, targetDir)) {
    return;
  }

  // Между попыткой замены и запасным пофайловым путём топология могла измениться.
  options.beforeWrite?.(targetDir);
  fs.mkdirSync(targetDir, { recursive: true });
  deleteMissingEntries(sourceDir, targetDir);
  let done = 0;
  copyAllEntries(sourceDir, targetDir, () => onFiles?.(++done));
}

export function copyDirectorySnapshot(sourceDir: string, targetDir: string): void {
  if (!fs.existsSync(sourceDir)) {
    throw new Error(`Каталог источника не найден: ${sourceDir}`);
  }
  fs.mkdirSync(targetDir, { recursive: true });
  copyAllEntries(sourceDir, targetDir);
}

export function mirrorDirectorySnapshot(sourceDir: string, targetDir: string, onFiles?: ReportFiles): void {
  if (!fs.existsSync(sourceDir)) {
    throw new Error(`Каталог источника не найден: ${sourceDir}`);
  }
  fs.mkdirSync(targetDir, { recursive: true });
  deleteMissingEntries(sourceDir, targetDir);
  let done = 0;
  copyAllEntries(sourceDir, targetDir, () => onFiles?.(++done));
}

export function syncSelectedSnapshotFiles(sourceDir: string, targetDir: string, relativeFiles: readonly string[], onFiles?: ReportFiles): void {
  if (!fs.existsSync(sourceDir)) {
    throw new Error(`Каталог источника не найден: ${sourceDir}`);
  }

  let done = 0;
  for (const relativeFile of relativeFiles) {
    const normalized = normalizeSnapshotRelativePath(relativeFile);
    const sourcePath = path.join(sourceDir, normalized);
    const targetPath = path.join(targetDir, normalized);
    if (!fs.existsSync(sourcePath)) {
      fs.rmSync(targetPath, { force: true });
      onFiles?.(++done, relativeFiles.length);
      continue;
    }

    const stat = fs.statSync(sourcePath);
    if (!stat.isFile()) {
      onFiles?.(++done, relativeFiles.length);
      continue;
    }

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.copyFileSync(sourcePath, targetPath);
    onFiles?.(++done, relativeFiles.length);
  }
}

/**
 * Собирает относительные пути ВСЕХ файлов внутри `dir` (без сравнения с другим
 * деревом). Нужна для мёржа частичной выгрузки (`-Objects`/`-listFile` по
 * конкретным fullName): в отличие от {@link collectSnapshotProjectFiles}, которая
 * трактует отсутствие пути в источнике как «удалено в БД» — это корректно только
 * когда источник является ПОЛНЫМ зеркалом конфигурации. Для частичного дампа
 * источник содержит только запрошенные объекты, и та же логика ошибочно пометила
 * бы как «удалённые» файлы всех остальных, не участвовавших в дампе объектов.
 * Поэтому для частичного дампа безопасно только «то, что реально появилось
 * в `dir`» — без каких-либо выводов об удалении.
 */
export function collectAllRelativeFiles(dir: string): string[] {
  const result: string[] = [];
  const walk = (current: string): void => {
    if (!fs.existsSync(current)) {
      return;
    }
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(entryPath);
        continue;
      }
      result.push(path.relative(dir, entryPath));
    }
  };
  walk(dir);
  return result;
}

export function collectSnapshotProjectFiles(sourceDir: string, targetDir: string): string[] {
  const result = new Set<string>();
  collectSourceProjectFiles(sourceDir, targetDir, result);
  collectDeletedProjectFiles(sourceDir, targetDir, result);
  return [...result];
}

function replaceDirectorySnapshot(sourceDir: string, targetDir: string): boolean {
  const targetParent = path.dirname(targetDir);
  fs.mkdirSync(targetParent, { recursive: true });

  const backupDir = path.join(targetParent, buildSnapshotBackupDirName(path.basename(targetDir), process.pid, Date.now()));
  let targetMoved = false;

  try {
    if (fs.existsSync(targetDir)) {
      fs.renameSync(targetDir, backupDir);
      targetMoved = true;
    }

    fs.renameSync(sourceDir, targetDir);
    if (targetMoved) {
      fs.rm(backupDir, { recursive: true, force: true }, () => undefined);
    }
    return true;
  } catch (error) {
    // Если бэкап создан, а второй rename не прошёл, целевой каталог отсутствует —
    // обязательно восстанавливаем его из бэкапа, иначе target «исчезнет».
    if (targetMoved && !fs.existsSync(targetDir) && fs.existsSync(backupDir)) {
      try {
        fs.renameSync(backupDir, targetDir);
      } catch (restoreError) {
        // Откат через rename не удался (редкий случай Windows-блокировок) —
        // пробуем восстановить target копированием, чтобы не оставить каталог
        // исчезнувшим, а бэкап осиротевшим. Сам сбой отката не маскируем.
        try {
          copyDirectorySnapshot(backupDir, targetDir);
          fs.rm(backupDir, { recursive: true, force: true }, () => undefined);
        } catch {
          // Восстановить не удалось — оставляем бэкап нетронутым как последний
          // шанс на ручное восстановление и пробрасываем исходную ошибку ниже.
          void restoreError;
        }
      }
    } else if (targetMoved && fs.existsSync(targetDir) && fs.existsSync(backupDir)) {
      // target на месте, бэкап осиротел — подчищаем, чтобы не копить мусор.
      fs.rm(backupDir, { recursive: true, force: true }, () => undefined);
    }

    if (isRenameFallbackError(error)) {
      return false;
    }

    throw error;
  }
}

function isRenameFallbackError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }
  // EXDEV — rename между томами; EPERM/EACCES/EBUSY — типичная ошибка Windows,
  // когда внутри каталога удерживается дескриптор (file watcher, антивирус).
  const code = (error as { code?: unknown }).code;
  return code === 'EXDEV' || code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
}

function collectSourceProjectFiles(sourceDir: string, targetDir: string, result: Set<string>): void {
  if (!fs.existsSync(sourceDir)) {
    return;
  }

  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    const sourcePath = path.join(sourceDir, entry.name);
    const targetPath = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      collectSourceProjectFiles(sourcePath, targetPath, result);
      continue;
    }

    addProjectFile(targetPath, result);
  }
}

function collectDeletedProjectFiles(sourceDir: string, targetDir: string, result: Set<string>): void {
  if (!fs.existsSync(targetDir)) {
    return;
  }

  for (const entry of fs.readdirSync(targetDir, { withFileTypes: true })) {
    const targetPath = path.join(targetDir, entry.name);
    const sourcePath = path.join(sourceDir, entry.name);
    if (!fs.existsSync(sourcePath)) {
      collectExistingFilePaths(targetPath, result);
      continue;
    }

    if (entry.isDirectory()) {
      collectDeletedProjectFiles(sourcePath, targetPath, result);
    }
  }
}

function collectExistingFilePaths(filePath: string, result: Set<string>): void {
  if (!fs.existsSync(filePath)) {
    return;
  }

  const stat = fs.statSync(filePath);
  if (!stat.isDirectory()) {
    addProjectFile(filePath, result);
    return;
  }

  for (const entry of fs.readdirSync(filePath, { withFileTypes: true })) {
    collectExistingFilePaths(path.join(filePath, entry.name), result);
  }
}

function addProjectFile(filePath: string, result: Set<string>): void {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase();
  if (
    normalized.endsWith('.xml') ||
    normalized.endsWith('.bsl') ||
    normalized.endsWith('/ext/template.txt') ||
    normalized.endsWith('/ext/template.bin') ||
    /\/ext\/template\/.+\.html$/.test(normalized)
  ) {
    result.add(filePath);
  }
}

function deleteMissingEntries(sourceDir: string, targetDir: string): void {
  for (const entry of fs.readdirSync(targetDir, { withFileTypes: true })) {
    const targetPath = path.join(targetDir, entry.name);
    const sourcePath = path.join(sourceDir, entry.name);
    if (!fs.existsSync(sourcePath)) {
      // Каталог проекта под watcher'ами: на Windows удаление упирается в чужие дескрипторы (#111).
      removePathWithRetries(targetPath);
      continue;
    }
    if (entry.isDirectory()) {
      deleteMissingEntries(sourcePath, targetPath);
    }
  }
}

function copyAllEntries(sourceDir: string, targetDir: string, copied?: () => void): void {
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    const sourcePath = path.join(sourceDir, entry.name);
    const targetPath = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(targetPath, { recursive: true });
      copyAllEntries(sourcePath, targetPath, copied);
      continue;
    }
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.copyFileSync(sourcePath, targetPath);
    copied?.();
  }
}

function normalizeSnapshotRelativePath(relativePath: string): string {
  const normalized = relativePath.replace(/\\/g, '/').trim();
  if (!normalized || path.posix.isAbsolute(normalized)) {
    throw new Error('Путь файла снимка должен быть относительным.');
  }

  const parts = normalized.split('/').filter(Boolean);
  if (parts.some((part) => part === '..')) {
    throw new Error('Путь файла снимка не должен выходить за пределы каталога.');
  }

  return parts.join(path.sep);
}

export async function syncDirectorySnapshotAsync(
  sourceDir: string,
  targetDir: string,
  onFiles?: ReportFiles,
  options: DirectorySnapshotOptions = {},
): Promise<void> {
  if (!options.beforeWrite) {
    return runBackgroundTask({ kind: 'sync', sourceDir, targetDir }, onFiles);
  }
  // С проверкой владельца перенос выполняем в extension host, чтобы проверка
  // выполнялась непосредственно перед синхронной заменой каталога.
  await new Promise<void>((resolve) => setImmediate(resolve));
  syncDirectorySnapshot(sourceDir, targetDir, onFiles, options);
}

export async function mirrorDirectorySnapshotAsync(sourceDir: string, targetDir: string, onFiles?: ReportFiles): Promise<void> {
  return runBackgroundTask({ kind: 'mirror', sourceDir, targetDir }, onFiles);
}

export async function syncSelectedSnapshotFilesAsync(
  sourceDir: string, targetDir: string, relativeFiles: readonly string[], onFiles?: ReportFiles
): Promise<void> {
  return runBackgroundTask({ kind: 'selected', sourceDir, targetDir, relativeFiles }, onFiles);
}

export async function collectSnapshotProjectFilesAsync(sourceDir: string, targetDir: string): Promise<string[]> {
  return runBackgroundTask({ kind: 'collect', sourceDir, targetDir });
}
