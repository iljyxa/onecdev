import * as vscode from 'vscode';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import type { AdapterConfiguration } from '../../infra/debug/AdapterConfiguration';
import { terminateAdapterProcess, waitProcessTreeExit } from '../../infra/debug/AdapterProcessTree';
import type { SessionLease } from '../../infra/debug/DebugSessionRegistry';

interface DapPacket extends vscode.DebugProtocolMessage {
  type: string;
  seq: number;
  command?: string;
  event?: string;
  request_seq?: number;
  arguments?: unknown;
  success?: boolean;
  message?: string;
}

export interface DebugBreakpointProxy {
  request(message: unknown): unknown;
  response(message: unknown): unknown;
  dispose(adapterExited?: boolean): void;
}

export type DebugBreakpointFactory = (send: (message: unknown) => void) => DebugBreakpointProxy;

export type AdapterSpawn = (executable: string, cwd: string, env: NodeJS.ProcessEnv) => ChildProcessWithoutNullStreams;

export function spawnAdapterProcess(executable: string, cwd: string, env: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams {
  return spawn(executable, [], {
    cwd,
    detached: process.platform !== 'win32',
    windowsHide: true,
    env,
  });
}

const MAX_FRAME = 64 * 1024 * 1024;

export class DebugAdapterProcess implements vscode.DebugAdapter {
  private readonly messages = new vscode.EventEmitter<vscode.DebugProtocolMessage>();
  readonly onDidSendMessage = this.messages.event;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly exited: Promise<void>;
  private buffer = Buffer.alloc(0);
  private launched = false;
  private disconnectSent = false;
  private stopping?: Promise<void>;
  private disposed = false;
  private terminated = false;
  private readonly breakpoints?: DebugBreakpointProxy;
  private breakpointsDisposed = false;

  constructor(executable: string, private readonly configuration: AdapterConfiguration, private readonly lease: SessionLease, private readonly ended: () => void, breakpoints?: DebugBreakpointFactory, private readonly onRequest?: (message: unknown) => boolean, spawnAdapter: AdapterSpawn = spawnAdapterProcess) {
    this.child = spawnAdapter(executable, lease.cwd, { ...process.env, TMPDIR: lease.cwd, TMP: lease.cwd, TEMP: lease.cwd });
    this.breakpoints = breakpoints?.(message => {
      if (!this.disposed && !this.breakpointsDisposed && this.child.stdin.writable) { this.write(message); }
    });
    this.child.stdout.on('data', (data: Buffer) => this.read(data));
    // stderr адаптера не передаётся наружу: в нём могут быть параметры базы.
    this.child.stderr.resume();
    this.child.stdin.on('error', () => this.fail());
    this.exited = new Promise(resolve => {
      this.child.on('error', () => {
        this.fail();
        // Ошибка запуска без PID подтверждает отсутствие процесса. Ошибки
        // уже запущенного процесса сами по себе не доказывают его выход.
        if (!this.child.pid) { resolve(); }
      });
      this.child.once('exit', () => resolve());
    });
    void this.exited.then(() => {
      this.disposeBreakpoints();
      if (!this.disposed && !this.terminated) { this.messages.fire({ type: 'event', seq: 0, event: 'terminated' }); }
      return this.releaseAfterExit();
    }).catch(() => undefined);
  }

  handleMessage(raw: vscode.DebugProtocolMessage): void {
    if (this.disposed) { return; }
    let packet = raw as DapPacket;
    if (packet.type === 'request' && this.onRequest) {
      let allowed = false;
      try { allowed = this.onRequest(packet); } catch { /* Отказ не передаёт внутренние данные в UI. */ }
      if (!allowed) {
        this.messages.fire({ type: 'response', seq: 0, request_seq: packet.seq, command: packet.command, success: false, message: 'Запрос отладки больше не актуален' });
        return;
      }
      if (packet.arguments && typeof packet.arguments === 'object' && '__onecdevStopId' in packet.arguments) {
        const args = { ...packet.arguments };
        delete args.__onecdevStopId;
        packet = { ...packet, arguments: args };
      }
    }
    if (packet.type === 'request' && (packet.command === 'launch' || packet.command === 'attach')) {
      if (packet.command !== 'launch' || this.launched) {
        this.messages.fire({ type: 'response', seq: 0, request_seq: packet.seq, command: packet.command, success: false, message: 'Запрос запуска не поддерживается' });
        return;
      }
      this.launched = true;
      this.write({ ...packet, arguments: this.configuration });
      return;
    }
    if (packet.type === 'request' && packet.command === 'disconnect') { this.disconnectSent = true; }
    const forwarded = this.breakpoints ? this.breakpoints.request(packet) : packet;
    if (forwarded !== undefined) { this.write(forwarded); }
  }

  private write(packet: unknown): void {
    const bytes = Buffer.from(JSON.stringify(packet), 'utf8');
    this.child.stdin.write(Buffer.concat([Buffer.from(`Content-Length: ${String(bytes.length)}\r\n\r\n`), bytes]));
  }

  private read(data: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, data]);
    try {
      for (;;) {
        const end = this.buffer.indexOf('\r\n\r\n');
        if (end < 0) {
          if (this.buffer.length > 1024) { throw new Error(); }
          return;
        }
        const length = Number(/^Content-Length:\s*(\d+)$/im.exec(this.buffer.subarray(0, end).toString('ascii'))?.[1]);
        if (!Number.isSafeInteger(length) || length < 1 || length > MAX_FRAME) { throw new Error(); }
        const offset = end + 4;
        if (this.buffer.length < offset + length) { return; }
        const packet = JSON.parse(this.buffer.subarray(offset, offset + length).toString('utf8')) as DapPacket;
        this.buffer = this.buffer.subarray(offset + length);
        if (packet.type === 'response' && packet.command === 'launch' && packet.success) { this.lease.markRunning(); }
        if (packet.type === 'event' && packet.event === 'terminated') { this.terminated = true; }
        if (packet.type === 'response' && packet.command === 'disconnect') { this.child.stdin.end(); }
        const visible = this.breakpoints ? this.breakpoints.response(packet) : packet;
        if (visible !== undefined) { this.messages.fire(visible as vscode.DebugProtocolMessage); }
      }
    } catch { this.fail(); }
  }

  private fail(): void {
    if (!this.disposed) { this.messages.fire({ type: 'event', seq: 0, event: 'terminated' }); }
    void this.shutdown().catch(() => undefined);
  }

  dispose(): void { void this.shutdown().catch(() => undefined); }

  shutdown(): Promise<void> {
    this.stopping ??= this.stopProcess().catch((error: unknown) => {
      this.stopping = undefined;
      throw error;
    });
    return this.stopping;
  }

  private disposeBreakpoints(): void {
    if (!this.breakpointsDisposed) {
      this.breakpointsDisposed = true;
      this.breakpoints?.dispose(true);
    }
  }

  private async stopProcess(): Promise<void> {
    this.disposed = true;
    if (!this.disconnectSent && this.child.exitCode === null && this.child.signalCode === null) {
      this.disconnectSent = true;
      this.write({ type: 'request', seq: 2000000000, command: 'disconnect', arguments: {} });
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([this.exited, new Promise<void>(resolve => { timer = setTimeout(resolve, 4000); })]);
    } finally { clearTimeout(timer); }
    if (this.child.exitCode === null && this.child.signalCode === null) {
      // Сервер dbgs имеет ownerPID; клиент 1С не убиваем, в нём могут быть несохранённые данные.
      terminateAdapterProcess(this.child);
      let exitTimer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([this.exited, new Promise<never>((_, reject) => {
          exitTimer = setTimeout(() => reject(new Error('Процесс адаптера не завершился')), 2000);
        })]);
      } finally { clearTimeout(exitTimer); }
    }
    // Успешный exit подтверждает только прекращение адаптера. На POSIX его группа
    // может содержать клиент с несохранёнными данными; на Windows проверяется только PID адаптера.
    await this.exited;
    let releaseTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([this.releaseAfterExit(), new Promise<never>((_, reject) => {
        releaseTimer = setTimeout(() => reject(new Error('Клиент 1С ещё открыт, завершите его штатно')), 5000);
      })]);
    } finally { clearTimeout(releaseTimer); }
  }

  private released?: Promise<void>;
  private releaseAfterExit(): Promise<void> {
    this.released ??= this.release().catch((error: unknown) => {
      this.released = undefined;
      throw error;
    });
    return this.released;
  }

  private async release(): Promise<void> {
    await waitProcessTreeExit(this.child.pid);
    await this.lease.close();
    this.messages.dispose();
    this.ended();
  }
}
