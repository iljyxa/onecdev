import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Создаёт временный каталог с каноническим (длинным) физическим путём.
 * На Windows `os.tmpdir()` может вернуть 8.3-короткий путь (`C:\Users\USER~1...`),
 * тогда как git и `fs.realpathSync.native` отдают длинную форму — тесты,
 * сравнивающие путь с выводом git, должны стартовать из одной формы.
 */
export function createTempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/**
 * Удаляет временный каталог теста с учётом особенностей Windows:
 * - снимает junction/симлинки первыми (rmSync в Extension Host падает UNKNOWN
 *   на ссылке, ведущей внутрь удаляемого корня);
 * - сбрасывает readonly-атрибуты файлов и каталогов (иначе EPERM);
 * - повторяет удаление при коротких блокировках редактором/индексатором.
 */
export function removeTempDir(target: string): void {
  try { prepareRecursive(target); } catch { /* частично удалённый каталог всё равно пробуем снести */ }
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function prepareRecursive(entryPath: string): void {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(entryPath); } catch { return; }
  if (stat.isSymbolicLink()) {
    try { fs.unlinkSync(entryPath); } catch { /* ссылка уже удалена */ }
    return;
  }
  if (stat.isDirectory()) {
    let names: string[];
    try { names = fs.readdirSync(entryPath); } catch { return; }
    for (const name of names) { prepareRecursive(path.join(entryPath, name)); }
    try { fs.chmodSync(entryPath, 0o777); } catch { /* каталог уже удалён */ }
    return;
  }
  try { fs.chmodSync(entryPath, 0o666); } catch { /* файл уже удалён */ }
}
