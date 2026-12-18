import type * as vscode from 'vscode';
import { DebugStateError } from '../../infra/debug/DebugSessionState';

export interface DapThread { id: number; name: string }
export interface DapStackFrame { id: number; name: string; line: number; column: number; source?: { path?: string } }
export interface DapScope { name: string; variablesReference: number; expensive: boolean }
export interface DapVariable { name: string; value: string; type?: string; variablesReference: number }

function invalid(): never { throw new DebugStateError('ADAPTER_ERROR', 'Некорректный ответ адаптера отладки'); }
function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : invalid();
}
function string(value: unknown): string { return typeof value === 'string' ? value : invalid(); }
function integer(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : invalid();
}
function boolean(value: unknown): boolean { return typeof value === 'boolean' ? value : invalid(); }
function array<T>(value: unknown, key: string, decode: (item: Record<string, unknown>) => T): T[] {
  const list = object(value)[key];
  if (!Array.isArray(list)) { return invalid(); }
  return list.map(item => decode(object(item)));
}
function optionalString(value: unknown): string | undefined { return value === undefined ? undefined : string(value); }

export class DebugProtocolClient {
  constructor(private readonly session: Pick<vscode.DebugSession, 'customRequest'>) {}

  private async request(command: string, args?: object): Promise<unknown> {
    try { return await this.session.customRequest(command, args) as unknown; }
    catch { throw new DebugStateError('ADAPTER_ERROR', 'Не удалось выполнить запрос адаптера отладки'); }
  }
  async threads(): Promise<DapThread[]> {
    return array(await this.request('threads'), 'threads', item => ({ id: integer(item.id), name: string(item.name) }));
  }
  async stack(threadId: number, startFrame?: number, levels?: number): Promise<DapStackFrame[]> {
    return array(await this.request('stackTrace', { threadId, startFrame, levels }), 'stackFrames', item => ({
      id: integer(item.id), name: string(item.name), line: integer(item.line), column: integer(item.column),
      source: item.source === undefined ? undefined : { path: optionalString(object(item.source).path) },
    }));
  }
  async scopes(frameId: number): Promise<DapScope[]> {
    return array(await this.request('scopes', { frameId }), 'scopes', item => ({
      name: string(item.name), variablesReference: integer(item.variablesReference), expensive: boolean(item.expensive),
    }));
  }
  async variables(variablesReference: number, start?: number, count?: number): Promise<DapVariable[]> {
    return array(await this.request('variables', { variablesReference, start, count }), 'variables', item => ({
      name: string(item.name), value: string(item.value), type: optionalString(item.type), variablesReference: integer(item.variablesReference),
    }));
  }
  async step(threadId: number, kind: 'into' | 'over' | 'out', expectedStopId?: string): Promise<void> {
    const command = { into: 'stepIn', over: 'next', out: 'stepOut' }[kind];
    await this.request(command, { threadId, ...(expectedStopId === undefined ? {} : { __onecdevStopId: expectedStopId }) });
  }
  async continue(threadId: number, scope: 'thread' | 'all', expectedStopId?: string): Promise<void> {
    await this.request('continue', { threadId, singleThread: scope === 'thread', ...(expectedStopId === undefined ? {} : { __onecdevStopId: expectedStopId }) });
  }
}
