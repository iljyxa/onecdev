import * as crypto from 'crypto';
import * as path from 'path';
import { isPathInsideRoot } from '../fs/PathKey';
import { realPathOfExistingPrefix } from '../fs/WorkspaceWritePath';

export function normalizeSourceRelativePath(relativePath: string, separator: string = path.sep): string {
  const normalized = relativePath.split(separator).join('/');
  if (normalized.length === 0) {
    throw new Error('Файл вне проекта: путь совпадает с корнем рабочей области.');
  }
  if (normalized === '..') {
    throw new Error('Файл вне проекта: путь ведёт в родительский каталог.');
  }
  if (normalized.startsWith('../')) {
    throw new Error('Файл вне проекта: путь ведёт за пределы рабочей области.');
  }
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error('Файл вне проекта: ожидается относительный путь.');
  }
  return normalized;
}

export function normalizeConfigRelativePath(value: string): string {
  if (value.includes('\\') || value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    throw new Error(`Недопустимый путь baseline в [diagnostics.baseline]: ${value}`);
  }
  const parts = value.split('/');
  for (const part of parts) {
    if (part.length === 0 || part === '.' || part === '..') {
      throw new Error(`Недопустимый путь baseline в [diagnostics.baseline]: ${value}`);
    }
  }
  return parts.join('/');
}

export function resolveManagedBaselinePath(baseDir: string, relativeFile: string): string {
  const target = path.join(baseDir, ...relativeFile.split('/'));
  if (!isPathInsideRoot(realPathOfExistingPrefix(baseDir), realPathOfExistingPrefix(target))) {
    throw new Error(`Путь baseline «${relativeFile}» вне управляемого каталога «${baseDir}».`);
  }
  return target;
}

export function replaceObjectFileName(relativeFile: string, hash: string): string {
  return path.posix.join(path.posix.dirname(relativeFile), `${hash}.json`);
}

export function normalizeText(text: string): string {
  const withoutBom = text.startsWith('\uFEFF') ? text.slice(1) : text;
  return withoutBom.replace(/\r\n?/g, '\n');
}

export function sha256Hex(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function conflictError(relativePath: string): Error {
  return new Error(
    `Baseline ${relativePath} изменён другим процессом во время операции. Повторите действие.`
  );
}
