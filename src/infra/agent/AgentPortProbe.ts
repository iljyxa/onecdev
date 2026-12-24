import { execFile } from 'child_process';
import * as net from 'net';

export interface ExecTextResult {
  readonly stdout: string;
}

export type ExecText = (command: string, args: readonly string[]) => Promise<ExecTextResult>;

export const execText: ExecText = (command, args) => new Promise((resolve, reject) => {
  execFile(command, [...args], { windowsHide: true, timeout: 3000 }, (error, stdout) => {
    if (error) {
      reject(new Error(error.message));
      return;
    }
    resolve({ stdout });
  });
});

/** Проверяет, можно ли сейчас занять TCP-порт на указанном локальном адресе. */
export function isTcpPortAvailable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, host, () => {
      probe.close(() => resolve(true));
    });
  });
}

export function parseNetstatListeningPids(output: string, port: number): number[] {
  const pids = new Set<number>();
  for (const rawLine of output.split(/\r?\n/)) {
    const tokens = rawLine.trim().split(/\s+/);
    if (tokens.length < 5 || tokens[0].toUpperCase() !== 'TCP') {
      continue;
    }
    if (endpointPort(tokens[1]) !== port || endpointPort(tokens[2]) !== 0) {
      continue;
    }
    const pid = Number(tokens.at(-1));
    if (Number.isInteger(pid) && pid > 0) {
      pids.add(pid);
    }
  }
  return [...pids];
}

function endpointPort(endpoint: string): number | undefined {
  const index = endpoint.lastIndexOf(':');
  if (index < 0) {
    return undefined;
  }
  const value = Number(endpoint.slice(index + 1));
  return Number.isInteger(value) ? value : undefined;
}

export function parseSsListeningPids(output: string, port: number): number[] {
  const pids = new Set<number>();
  const localPattern = new RegExp(`:${String(port)}\\s`);
  for (const line of output.split(/\r?\n/)) {
    if (!line.includes('LISTEN') || !localPattern.test(`${line} `)) {
      continue;
    }
    for (const match of line.matchAll(/pid=(\d+)/g)) {
      const pid = Number(match[1]);
      if (Number.isInteger(pid) && pid > 0) {
        pids.add(pid);
      }
    }
  }
  return [...pids];
}

export function parseLsofPids(output: string): number[] {
  const pids = new Set<number>();
  for (const token of output.split(/\s+/)) {
    if (!token) {
      continue;
    }
    const pid = Number(token);
    if (Number.isInteger(pid) && pid > 0) {
      pids.add(pid);
    }
  }
  return [...pids];
}

export interface FindListeningPidsOptions {
  readonly platform?: NodeJS.Platform;
  readonly exec?: ExecText;
}

/**
 * Возвращает PID процессов, слушающих порт. `undefined` означает, что платформа
 * не дала подтвердить владельца (команда недоступна/не поддерживается/ошибка).
 */
export async function findListeningProcessIds(
  host: string,
  port: number,
  options: FindListeningPidsOptions = {}
): Promise<number[] | undefined> {
  const platform = options.platform ?? process.platform;
  const exec = options.exec ?? execText;
  try {
    if (platform === 'win32') {
      const result = await exec('netstat', ['-ano']);
      return parseNetstatListeningPids(result.stdout, port);
    }
    if (platform === 'linux') {
      const result = await exec('ss', ['-ltnp']);
      return parseSsListeningPids(result.stdout, port);
    }
    if (platform === 'darwin') {
      const result = await exec('lsof', ['-nP', `-iTCP:${String(port)}`, '-sTCP:LISTEN', '-t']);
      return parseLsofPids(result.stdout);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export type AgentPortOwnerCheck =
  | { readonly ok: true; readonly reason: 'owned' }
  | { readonly ok: false; readonly reason: 'foreign' | 'unverifiable' };

export interface VerifyAgentPortOwnerOptions {
  readonly probe?: (host: string, port: number) => Promise<number[] | undefined>;
}

/**
 * Подтверждает, что слушатель порта принадлежит именно запущенному процессу.
 * Пустой список/недоступность команды трактуются как «подтвердить нельзя».
 */
export async function verifyAgentPortOwner(
  pid: number | undefined,
  host: string,
  port: number,
  options: VerifyAgentPortOwnerOptions = {}
): Promise<AgentPortOwnerCheck> {
  if (pid === undefined) {
    return { ok: false, reason: 'unverifiable' };
  }
  const pids = await (options.probe ?? findListeningProcessIds)(host, port);
  if (!pids || pids.length === 0) {
    return { ok: false, reason: 'unverifiable' };
  }
  return pids.includes(pid)
    ? { ok: true, reason: 'owned' }
    : { ok: false, reason: 'foreign' };
}
