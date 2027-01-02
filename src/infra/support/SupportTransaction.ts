import * as fs from 'fs';
import * as path from 'path';
import { writeFileAtomic } from '../fs/AtomicFileWriter';
import { isPathInsideRoot } from '../fs/PathKey';
import { removeFileWithRetries, removePathWithRetries } from '../fs/PathRemoval';
import { renamePathWithRetries } from '../fs/PathRename';
import { mkdirInsideServiceDir } from '../fs/WorkspaceTempDir';

export type SupportFileMutation =
  | { readonly kind: 'write-text'; readonly path: string; readonly content: string }
  | { readonly kind: 'write-bytes'; readonly path: string; readonly content: Buffer }
  | { readonly kind: 'delete'; readonly path: string };

export interface ApplySupportTransactionOptions {
  readonly workspaceRoot: string;
  readonly configRoot: string;
  readonly label: string;
  readonly mutations: readonly SupportFileMutation[];
  readonly now?: Date;
}

export interface SupportTransactionResult {
  readonly backupDir: string | undefined;
  readonly changedFiles: readonly string[];
  readonly backups: readonly { readonly path: string; readonly backupPath: string }[];
}

interface ReservedBackup {
  readonly originalPath: string;
  readonly backupPath: string;
  readonly existed: boolean;
}

let tempCounter = 0;

/**
 * `.onecdev/support/backups/<время>-<метка>` — отдельный каталог на операцию.
 * Служебный каталог закрыт своим `.gitignore` через `mkdirInsideServiceDir`.
 */
export function buildSupportBackupDir(workspaceRoot: string, label: string, now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const safeLabel = label.replace(/[^\p{L}\p{N}_.-]+/gu, '-') || 'support';
  const base = path.join(workspaceRoot, '.onecdev', 'support', 'backups', `${stamp}-${safeLabel}`);
  let candidate = base;
  let suffix = 1;
  while (fs.existsSync(candidate) && fs.readdirSync(candidate).length > 0) {
    suffix += 1;
    candidate = `${base}-${String(suffix)}`;
  }
  mkdirInsideServiceDir(workspaceRoot, candidate);
  return candidate;
}

function writeBytesAtomic(targetPath: string, content: Buffer): void {
  tempCounter += 1;
  const tempPath = path.join(
    path.dirname(targetPath),
    `.${path.basename(targetPath)}.${String(process.pid)}.${String(Date.now())}.${String(tempCounter)}.tmp`
  );
  try {
    fs.writeFileSync(tempPath, content);
    renamePathWithRetries(tempPath, targetPath);
  } catch (error) {
    removeFileWithRetries(tempPath);
    throw error;
  }
}

function copyPathToBackup(sourcePath: string, backupPath: string): void {
  const stats = fs.lstatSync(sourcePath);
  if (stats.isDirectory()) {
    fs.mkdirSync(backupPath, { recursive: true });
    for (const entry of fs.readdirSync(sourcePath)) {
      copyPathToBackup(path.join(sourcePath, entry), path.join(backupPath, entry));
    }
    return;
  }
  fs.mkdirSync(path.dirname(backupPath), { recursive: true });
  fs.copyFileSync(sourcePath, backupPath);
}

function restoreFromBackup(backup: ReservedBackup): void {
  if (backup.existed) {
    removePathWithRetries(backup.originalPath);
    copyPathToBackup(backup.backupPath, backup.originalPath);
  } else {
    removePathWithRetries(backup.originalPath);
  }
}

/**
 * Выполняет набор файловых изменений с бэкапом всех существующих целей и
 * откатом при сбое записи/удаления: ошибка на любом шаге не оставляет проект
 * полузаписанным. Содержимое готовится вызывающим до вызова.
 */
export function applySupportTransaction(options: ApplySupportTransactionOptions): SupportTransactionResult {
  for (const mutation of options.mutations) {
    if (!isPathInsideRoot(options.configRoot, mutation.path)) {
      throw new Error(`Путь вне корня конфигурации: ${mutation.path}`);
    }
  }
  const existing = options.mutations.filter((mutation) => fs.existsSync(mutation.path));
  let backupDir: string | undefined;
  const backups: ReservedBackup[] = [];
  if (existing.length > 0) {
    backupDir = buildSupportBackupDir(options.workspaceRoot, options.label, options.now);
    for (const mutation of existing) {
      const rel = path.relative(options.configRoot, mutation.path);
      const backupPath = path.join(backupDir, 'files', rel);
      copyPathToBackup(mutation.path, backupPath);
      backups.push({ originalPath: mutation.path, backupPath, existed: true });
    }
  }
  for (const mutation of options.mutations) {
    if (existing.includes(mutation)) {
      continue;
    }
    backups.push({
      originalPath: mutation.path,
      backupPath: path.join(backupDir ?? '', 'files', path.relative(options.configRoot, mutation.path)),
      existed: fs.existsSync(mutation.path),
    });
  }
  const applied: SupportFileMutation[] = [];
  try {
    for (const mutation of options.mutations) {
      applied.push(mutation);
      if (mutation.kind === 'delete') {
        if (fs.existsSync(mutation.path)) {
          const stats = fs.lstatSync(mutation.path);
          if (stats.isDirectory()) {
            removePathWithRetries(mutation.path);
          } else {
            removeFileWithRetries(mutation.path);
          }
        }
        continue;
      }
      fs.mkdirSync(path.dirname(mutation.path), { recursive: true });
      if (mutation.kind === 'write-text') {
        writeFileAtomic(mutation.path, mutation.content);
      } else {
        writeBytesAtomic(mutation.path, mutation.content);
      }
    }
  } catch (error) {
    for (const backup of [...backups].reverse()) {
      /* c8 ignore start -- ошибка отката не должна скрывать исходную; откат остальных файлов продолжается */
      try {
        restoreFromBackup(backup);
      } catch {
        // Откат остальных файлов продолжается; исходная ошибка важнее ошибки отката.
      }
      /* c8 ignore stop */
    }
    throw error;
  }
  return {
    backupDir,
    changedFiles: options.mutations.map((mutation) => mutation.path),
    backups: backups.map((backup) => ({ path: backup.originalPath, backupPath: backup.backupPath })),
  };
}
