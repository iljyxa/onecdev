import * as fs from 'fs';
import * as path from 'path';
import { execFileSync, type ChildProcess } from 'child_process';
import { createHash } from 'crypto';

// Общие хелперы opt-in стендов с реальной 1С: временная файловая ИБ из
// фикстуры, снимок файлов и проверка/очистка только процессов этого стенда.

export const windows = process.platform === 'win32';
export const exeSuffix = windows ? '.exe' : '';

export interface PlatformLayout {
  bin: string;
  platformPath: string;
  platformVersion: string;
}

export function resolvePlatformLayout(platformDirectory: string): PlatformLayout {
  if (windows) {
    const bin = platformDirectory;
    const versionDirectory = path.dirname(bin);
    return { bin, platformPath: path.dirname(versionDirectory), platformVersion: path.basename(versionDirectory) };
  }
  return { bin: platformDirectory, platformPath: path.dirname(platformDirectory), platformVersion: path.basename(platformDirectory) };
}

function windowsArgument(value: string): string {
  if (!/\s/.test(value) || value.includes('"')) { return value; }
  return `"${value}"`;
}

export interface DebugBaseOptions {
  /** Каталог файловой ИБ; по умолчанию `stand/db`. */
  readonly base?: string;
  /** Каталог копии фикстуры; по умолчанию `stand/sources`. */
  readonly sources?: string;
  /** Абсолютный путь к исходникам фикстуры; по умолчанию `debug-probe`. */
  readonly fixture?: string;
}

export interface PreparedDebugBase {
  readonly base: string;
  readonly sources: string;
}

/**
 * Создаёт изолированную файловую ИБ через Конфигуратор и загружает в неё
 * фикстуру. Рабочие ИБ пользователя не затрагиваются.
 */
export function prepareDebugBase(platformBin: string, stand: string, options: DebugBaseOptions = {}): PreparedDebugBase {
  const executable = path.join(platformBin, `1cv8${exeSuffix}`);
  const base = options.base ?? path.join(stand, 'db');
  const sources = options.sources ?? path.join(stand, 'sources');
  const fixture = options.fixture ?? path.resolve(__dirname, '../../../../src/test/fixtures/debug-probe');
  fs.mkdirSync(base, { recursive: true });
  fs.mkdirSync(path.dirname(sources), { recursive: true });
  fs.cpSync(fixture, sources, { recursive: true });
  const log = path.join(stand, 'designer.log');
  function designer(args: string[]): void {
    const allArgs = [...args, '/DisableStartupDialogs', '/DisableStartupMessages', '/Out', log];
    const label = args.slice(0, 2).join(' ');
    fs.rmSync(log, { force: true });
    try {
      if (windows) {
        // Node экранирует кавычки внутри аргумента, а 1С разбирает командную строку
        // Конфигуратора сама; Start-Process передаёт её в исходном виде.
        const commandLine = allArgs.map(windowsArgument).join(' ');
        const script = '$ErrorActionPreference="Stop"; '
          + '$p = Start-Process -FilePath $env:ONEC_DESIGNER_EXE -ArgumentList $env:ONEC_DESIGNER_ARGS -PassThru -NoNewWindow; '
          + 'if (-not $p.WaitForExit(60000)) { $p.Kill(); exit 124 }; exit $p.ExitCode';
        execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
          env: { ...process.env, ONEC_DESIGNER_EXE: executable, ONEC_DESIGNER_ARGS: commandLine },
          timeout: 70000, stdio: 'pipe',
        });
      } else {
        execFileSync(executable, allArgs, { timeout: 60000, stdio: 'pipe' });
      }
    } catch (error) {
      const details = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').replace(/^\uFEFF/, '').trim() : '';
      const reason = details || (error instanceof Error ? error.message : String(error));
      throw new Error(`Команда Конфигуратора ${label} не выполнена: ${reason}`, { cause: error });
    }
    // 1cv8.exe может вернуть код 0, хотя дочерний процесс Конфигуратора
    // записал ошибку (например, об отсутствии лицензии) только в /Out.
    const details = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').replace(/^\uFEFF/, '').trim() : '';
    if (/не найдена лицензия|не обнаружен ключ защиты|ошибка программы защиты/i.test(details)) {
      throw new Error(`Команда Конфигуратора ${label} не выполнена: ${details}`);
    }
  }
  designer(['CREATEINFOBASE', `File="${base}";`]);
  designer(['DESIGNER', ...(windows ? [`/F"${base}"`] : ['/F', base]), '/LoadConfigFromFiles', sources]);
  designer(['DESIGNER', ...(windows ? [`/F"${base}"`] : ['/F', base]), '/CheckConfig', '-ConfigLogIntegrity', '-ThinClient', '-Server']);
  designer(['DESIGNER', ...(windows ? [`/F"${base}"`] : ['/F', base]), '/UpdateDBCfg']);
  return { base, sources };
}

export async function waitUntil(condition: () => boolean, timeout = 20000): Promise<boolean> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (condition()) { return true; }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return false;
}

export function processAlive(pid: number): boolean {
  if (!(pid > 0)) { return false; }
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export function processGroupAlive(child: ChildProcess): boolean {
  if (!child.pid) { return false; }
  if (windows) { return processAlive(child.pid); }
  try { process.kill(-child.pid, 0); return true; } catch { return false; }
}

export interface WindowsProcess {
  ProcessId: number;
  Name?: string | null;
  CommandLine?: string | null;
}

function isWindowsProcess(value: unknown): value is WindowsProcess {
  return typeof value === 'object' && value !== null && 'ProcessId' in value
    && typeof (value as { ProcessId?: unknown }).ProcessId === 'number';
}

/** Перечень процессов только для проверки/очистки изолированного стенда на Windows. */
export function windowsProcesses(): WindowsProcess[] {
  const script = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; '
    + '@(Get-CimInstance Win32_Process | Select-Object ProcessId,Name,CommandLine) | ConvertTo-Json -Compress';
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 15000,
  }).trim();
  if (!output) { return []; }
  const parsed: unknown = JSON.parse(output);
  const items: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  return items.filter(isWindowsProcess);
}

/** Процессы с фрагментом командной строки (уникальным путём временного стенда). */
export function windowsProcessesMatching(fragment: string): WindowsProcess[] {
  const needle = fragment.toLowerCase();
  return windowsProcesses()
    .filter(item => item.ProcessId !== process.pid)
    .filter(item => item.CommandLine?.toLowerCase().includes(needle) ?? false);
}

/**
 * Процессы, принадлежащие конкретной пробе: клиент/служебные процессы с путём
 * временной ИБ в командной строке либо dbgs с --ownerPID этого адаптера.
 */
export function isWindowsStandCommandLine(commandLine: string | null | undefined, isolatedBase: string, ownerPid?: number): boolean {
  if (!commandLine) { return false; }
  const command = commandLine.toLowerCase();
  if (command.includes(isolatedBase.toLowerCase())) { return true; }
  if (ownerPid === undefined) { return false; }
  const pid = String(ownerPid);
  const pattern = new RegExp(`(?:^|\\s)--ownerpid=(?:${pid}|"${pid}"|'${pid}')(?=\\s|$)`);
  return pattern.test(command);
}

export function windowsStandProcesses(isolatedBase: string, ownerPid?: number): number[] {
  return windowsProcesses()
    .filter(item => item.ProcessId !== process.pid)
    .filter(item => isWindowsStandCommandLine(item.CommandLine, isolatedBase, ownerPid))
    .map(item => item.ProcessId);
}

export function sessionTreeAlive(child: ChildProcess, isolatedBase?: string): boolean {
  if (!child.pid) { return false; }
  if (!windows) { return processGroupAlive(child); }
  if (processAlive(child.pid)) { return true; }
  return isolatedBase !== undefined && windowsStandProcesses(isolatedBase, child.pid).length > 0;
}

/** `taskkill /T /F` допустим только для процессов изолированного стенда. */
export function stopWindowsProcesses(pids: Iterable<number>): void {
  for (const pid of pids) {
    try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); }
    catch { /* процесс уже завершился */ }
  }
}

export function stopProcessGroup(child: ChildProcess, isolatedBase?: string): void {
  if (!child.pid) { return; }
  if (windows) {
    // taskkill /T /F допустим только для процессов изолированной стендовой ИБ.
    const pids = new Set<number>([child.pid]);
    if (isolatedBase) {
      for (const pid of windowsStandProcesses(isolatedBase, child.pid)) { pids.add(pid); }
    }
    stopWindowsProcesses(pids);
    return;
  }
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* группа завершилась */ }
}

export function sourceSnapshot(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  function visit(directory: string): void {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      const relative = path.relative(root, file);
      if (entry.isDirectory()) {
        result[relative] = 'directory';
        visit(file);
      } else {
        result[relative] = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      }
    }
  }
  visit(root);
  return result;
}
