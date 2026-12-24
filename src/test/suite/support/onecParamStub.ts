import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type * as ChildProcessModule from 'child_process';

/**
 * Общий парсер файла параметров `/@` для тестовых заглушек 1cv8.
 * Формат совпадает с `serializeOnecParamFileArgs`: аргументы через пробел,
 * значения в двойных кавычках, внутренняя кавычка удвоена.
 */
export function parseOnecParamFileContent(text: string): string[] {
  const raw = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const args: string[] = [];
  let index = 0;
  while (index < raw.length) {
    while (index < raw.length && /\s/.test(raw[index] ?? '')) {
      index += 1;
    }
    if (index >= raw.length) {
      break;
    }
    let token = '';
    while (index < raw.length && !/\s/.test(raw[index] ?? '')) {
      if (raw[index] === '"') {
        index += 1;
        while (index < raw.length) {
          if (raw[index] === '"') {
            if (raw[index + 1] === '"') {
              token += '"';
              index += 2;
              continue;
            }
            index += 1;
            break;
          }
          token += raw[index];
          index += 1;
        }
        continue;
      }
      token += raw[index];
      index += 1;
    }
    args.push(token);
  }
  return args;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const PARAM_PARSER_SOURCE = `function parseOnecParamFileContent(text) {
  const raw = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const args = [];
  let index = 0;
  while (index < raw.length) {
    while (index < raw.length && /\\s/.test(raw[index])) index += 1;
    if (index >= raw.length) break;
    let token = '';
    while (index < raw.length && !/\\s/.test(raw[index])) {
      if (raw[index] === '"') {
        index += 1;
        while (index < raw.length) {
          if (raw[index] === '"') {
            if (raw[index + 1] === '"') { token += '"'; index += 2; continue; }
            index += 1; break;
          }
          token += raw[index]; index += 1;
        }
        continue;
      }
      token += raw[index]; index += 1;
    }
    args.push(token);
  }
  return args;
}`;

const WINDOWS_STUB_MAP_ENV = 'ONECDEV_FAKE_DESIGNER_MAP';
const WINDOWS_SPAWN_HOOK_SOURCE = `const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const map = JSON.parse(process.env.${WINDOWS_STUB_MAP_ENV} || '{}');
const originalSpawn = childProcess.spawn;
childProcess.spawn = function patchedSpawn(command, args, options) {
  if (typeof command === 'string') {
    const script = map[path.resolve(command).toLowerCase()];
    if (script) {
      const base = options || {};
      const env = { ...(base.env || process.env), ELECTRON_RUN_AS_NODE: '1' };
      const child = originalSpawn.call(childProcess, process.execPath, [script, ...(args || [])], { ...base, env });
      const marker = path.join(path.dirname(script), 'interrupt-requested');
      child.once('close', () => {
        if (fs.existsSync(marker)) {
          fs.rmSync(marker, { force: true });
          process.emit('SIGTERM');
        }
      });
      return child;
    }
  }
  return originalSpawn.apply(childProcess, arguments);
};`;

let windowsStubInfrastructure: { hookPath: string } | undefined;
const windowsStubMap = new Map<string, string>();

function ensureWindowsStubInfrastructure(): string {
  if (windowsStubInfrastructure) {
    return windowsStubInfrastructure.hookPath;
  }
  const hookDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-onec-stub-'));
  const hookPath = path.join(hookDir, 'spawn-hook.js');
  fs.writeFileSync(hookPath, WINDOWS_SPAWN_HOOK_SOURCE, 'utf-8');
  windowsStubInfrastructure = { hookPath };
  const childProcess = require('child_process') as typeof ChildProcessModule;
  const originalSpawn = childProcess.spawn;
  const resolvedExecPath = path.resolve(process.execPath).toLowerCase();
  childProcess.spawn = function patchedStubSpawn(
    this: unknown,
    ...spawnArgs: [command: string, args?: readonly string[], options?: unknown]
  ) {
    const [command, maybeArgs, options] = spawnArgs;
    const args = maybeArgs ?? [];
    const resolvedCommand = typeof command === 'string' ? path.resolve(command).toLowerCase() : '';
    const script = windowsStubMap.get(resolvedCommand);
    if (script) {
      const base = (options ?? {}) as { env?: NodeJS.ProcessEnv };
      const env = { ...(base.env ?? process.env), ELECTRON_RUN_AS_NODE: '1' };
      return originalSpawn.call(childProcess, process.execPath, [script, ...args], { ...base, env });
    }
    // Хук нужен только дочернему CLI (он запускает Конфигуратор через spawn).
    // Окружение процесса тестов не меняем: иначе NODE_OPTIONS утекал бы во все
    // служебные процессы VS Code и мог их сломать.
    if (resolvedCommand === resolvedExecPath && args.some((arg) => /(^|[\\/])onec-tools\.js$/i.test(arg))) {
      const base = (options ?? {}) as { env?: NodeJS.ProcessEnv };
      const inherited = base.env ?? process.env;
      const env: NodeJS.ProcessEnv = { ...inherited };
      env[WINDOWS_STUB_MAP_ENV] = JSON.stringify(Object.fromEntries(windowsStubMap));
      const nodeOptions = env.NODE_OPTIONS ?? '';
      if (!nodeOptions.includes(hookPath)) {
        env.NODE_OPTIONS = `${nodeOptions}${nodeOptions ? ' ' : ''}--require ${JSON.stringify(hookPath)}`.trim();
      }
      return originalSpawn.call(childProcess, command, args, { ...base, env });
    }
    return originalSpawn.apply(childProcess, spawnArgs as unknown as Parameters<typeof originalSpawn>);
  } as typeof ChildProcessModule.spawn;
  return hookPath;
}

/**
 * Создаёт исполняемый файл `1cv8` (обёртка вокруг Node), который разворачивает
 * `/@<файл>` в логический вектор аргументов и выполняет переданный обработчик.
 * На POSIX это shell-скрипт с шебангом; на Windows — `.exe`-маркер и перехват
 * `spawn` в текущем процессе и дочерних Node-процессах через `NODE_OPTIONS`.
 * Нужен тестам, которые проверяют поведение CLI/UI на реальном дочернем процессе
 * без установленной платформы.
 */
export function createFakeOnecExecutable(dir: string, handlerBody: string, fileName = '1cv8'): string {
  const windows = process.platform === 'win32';
  const actualFileName = windows && !fileName.toLowerCase().endsWith('.exe') ? `${fileName}.exe` : fileName;
  const executablePath = path.join(dir, actualFileName);
  const scriptPath = path.join(dir, `${fileName}.stub.js`);
  const source = [
    "const fs = require('fs');",
    "const path = require('path');",
    'const dir = __dirname;',
    PARAM_PARSER_SOURCE,
    'const rawArgs = process.argv.slice(2);',
    "const paramArg = rawArgs.length === 1 && rawArgs[0].startsWith('/@') ? rawArgs[0] : undefined;",
    'const paramFile = paramArg ? paramArg.slice(2) : undefined;',
    "const paramContent = paramFile ? fs.readFileSync(paramFile, 'utf-8') : undefined;",
    'const args = paramContent !== undefined ? parseOnecParamFileContent(paramContent) : rawArgs;',
    handlerBody,
    '',
  ].join('\n');
  fs.writeFileSync(scriptPath, source, 'utf-8');
  if (windows) {
    ensureWindowsStubInfrastructure();
    fs.writeFileSync(executablePath, '', 'utf-8');
    windowsStubMap.set(path.resolve(executablePath).toLowerCase(), scriptPath);
    return executablePath;
  }
  fs.writeFileSync(
    executablePath,
    `#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec ${shellSingleQuote(process.execPath)} ${shellSingleQuote(scriptPath)} "$@"\n`,
    { encoding: 'utf-8', mode: 0o755 }
  );
  fs.chmodSync(executablePath, 0o755);
  return executablePath;
}
