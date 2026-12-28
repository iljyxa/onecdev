import { pathKey } from '../../infra/fs/PathKey';
import type { DebugSourceLocation } from '../mcp/McpDebugSources';

export interface DebugBreakpointStatus {
  configuration: string;
  path: string;
  requestedLine: number;
  actualLine?: number;
  state: 'pending' | 'verified' | 'rejected';
  reason?: string;
}

export interface DebugBreakpointProxy {
  request(message: unknown): unknown;
  response(message: unknown): unknown;
  dispose(adapterExited?: boolean): void;
}

type Packet = Record<string, unknown>;
interface Group {
  location: DebugSourceLocation;
  statuses: DebugBreakpointStatus[];
}
interface SessionPoints {
  groups: Map<string, Group>;
  proxy?: SessionProxy;
}
interface PendingRequest {
  file: string;
  uiCount: number;
  own: boolean;
  generation: number;
  lineIndexes: Map<number, number>;
  complete?: (success: boolean) => void;
}

function object(value: unknown): Packet | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Packet : undefined;
}
function records(value: unknown): Packet[] {
  return Array.isArray(value) ? value.map(item => object(item) ?? {}) : [];
}
function sourceFile(value: unknown): string | undefined {
  const file = object(value)?.path;
  return typeof file === 'string' ? file : undefined;
}
function pendingStatus(location: DebugSourceLocation, line: number): DebugBreakpointStatus {
  return { configuration: location.configuration, path: location.path, requestedLine: line, state: 'pending' };
}

/** Агентские точки живут в DAP-сеансе, поэтому VS Code не сохраняет их в глобальный список. */
export class DebugBreakpoints {
  private readonly sessions = new Map<string, SessionPoints>();
  private readonly listeners = new Set<(debugId: string) => void>();

  constructor(onChanged?: (debugId: string) => void) {
    if (onChanged) { this.listeners.add(onChanged); }
  }

  private changed(debugId: string): void {
    for (const listener of [...this.listeners]) { listener(debugId); }
  }

  private points(id: string): SessionPoints {
    let state = this.sessions.get(id);
    if (!state) { state = { groups: new Map() }; this.sessions.set(id, state); }
    return state;
  }

  replace(debugId: string, location: DebugSourceLocation): DebugBreakpointStatus[] {
    const state = this.points(debugId);
    const key = pathKey(location.file);
    const previous = state.groups.get(key);
    if (previous?.location.path === location.path && previous.location.configuration === location.configuration
      && previous.location.lines.length === location.lines.length && previous.location.lines.every((line, index) => line === location.lines[index])) {
      return previous.statuses.map(status => ({ ...status }));
    }
    const group = { location, statuses: location.lines.map(line => pendingStatus(location, line)) };
    if (location.lines.length) { state.groups.set(key, group); }
    else { state.groups.delete(key); }
    this.changed(debugId);
    state.proxy?.update(location.file);
    return group.statuses.map(status => ({ ...status }));
  }

  snapshot(debugId: string): DebugBreakpointStatus[] {
    return [...this.sessions.get(debugId)?.groups.values() ?? []].flatMap(group => group.statuses.map(status => ({ ...status })));
  }

  clear(debugId: string): void {
    const state = this.sessions.get(debugId);
    if (!state) { return; }
    const files = [...state.groups.values()].map(group => group.location.file);
    state.groups.clear();
    for (const file of files) { state.proxy?.update(file); }
    if (!state.proxy) { this.sessions.delete(debugId); }
    this.changed(debugId);
  }

  addOnChanged(listener: (debugId: string) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async clearAndRestore(debugId: string): Promise<void> {
    const state = this.sessions.get(debugId);
    if (!state) { return; }
    state.groups.clear();
    this.changed(debugId);
    if (state.proxy) { await state.proxy.restoreAll(); }
    else { this.sessions.delete(debugId); }
  }

  /** Перед передачей сеанса пользователю дожидаемся восстановления его точек. */
  async release(debugId: string): Promise<void> {
    const state = this.sessions.get(debugId);
    if (!state) { return; }
    state.groups.clear();
    this.changed(debugId);
    await state.proxy?.restoreAll();
    this.sessions.delete(debugId);
  }

  bind(debugId: string, send: (message: unknown) => void): DebugBreakpointProxy {
    const state = this.points(debugId);
    if (state.proxy) { throw new Error('Сеанс уже привязан к адаптеру'); }
    const proxy = new SessionProxy(state.groups, send, () => this.changed(debugId), () => {
      state.proxy = undefined;
      if (!state.groups.size) { this.sessions.delete(debugId); }
    });
    state.proxy = proxy;
    return proxy;
  }

  dispose(): void {
    for (const state of this.sessions.values()) { state.proxy?.dispose(); }
    this.sessions.clear();
  }
}

interface QueuedRequest { packet: Packet; args: Packet; file: string; seq: number; own: boolean; generation: number; complete?: (success: boolean) => void }

class SessionProxy implements DebugBreakpointProxy {
  private readonly ui = new Map<string, Packet>();
  private readonly pending = new Map<number, PendingRequest>();
  private readonly generations = new Map<string, number>();
  private readonly queues = new Map<string, QueuedRequest[]>();
  private readonly active = new Set<string>();
  private readonly ids = new Map<number, { file: string; line: number; ui: boolean }>();
  private readonly dirty = new Map<string, string>();
  private initialized = false;
  private disposed = false;
  private seq = 1000000000;

  constructor(private readonly groups: Map<string, Group>, private readonly send: (message: unknown) => void,
    private readonly changed: () => void, private readonly unbind: () => void) {}

  update(file: string): void {
    if (!this.initialized || this.disposed) { return; }
    const key = pathKey(file);
    const args = this.ui.get(key) ?? { source: { path: file }, breakpoints: [] };
    const seq = this.seq++;
    const packet = this.submit({ type: 'request', command: 'setBreakpoints', seq }, args, file, seq, true);
    if (packet) { this.send(packet); }
  }

  async restoreAll(): Promise<void> {
    await Promise.all([...this.dirty.values()].map(file => this.restore(file)));
  }

  private async restore(file: string): Promise<void> {
    const key = pathKey(file);
    const args = this.ui.get(key) ?? { source: { path: file }, breakpoints: [] };
    const seq = this.seq++;
    let timer: NodeJS.Timeout | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Адаптер не подтвердил восстановление точек пользователя')), 5000);
        const complete = (success: boolean) => success ? resolve() : reject(new Error('Адаптер отклонил восстановление точек пользователя'));
        const packet = this.submit({ type: 'request', command: 'setBreakpoints', seq }, args, file, seq, true, complete);
        if (packet) { this.send(packet); }
      });
    } finally { clearTimeout(timer); }
  }

  request(message: unknown): unknown {
    const packet = object(message);
    if (this.disposed || packet?.type !== 'request' || packet.command !== 'setBreakpoints' || typeof packet.seq !== 'number') { return message; }
    const args = object(packet.arguments);
    const file = sourceFile(args?.source);
    if (!args || !file) { return message; }
    this.ui.set(pathKey(file), args);
    return this.submit(packet, args, file, packet.seq, false);
  }

  private submit(packet: Packet, args: Packet, file: string, seq: number, own: boolean, complete?: (success: boolean) => void): Packet | undefined {
    const key = pathKey(file);
    const generation = (this.generations.get(key) ?? 0) + 1;
    this.generations.set(key, generation);
    const request = { packet, args, file: key, seq, own, generation, complete };
    if (this.active.has(key)) {
      const queue = this.queues.get(key) ?? [];
      queue.push(request);
      this.queues.set(key, queue);
      return undefined;
    }
    return this.dispatch(request);
  }

  private dispatch(request: QueuedRequest): Packet {
    const { packet, args, file: key, seq, own, generation, complete } = request;
    this.active.add(key);
    const uiPoints: Packet[] = Array.isArray(args.breakpoints) ? records(args.breakpoints)
      : Array.isArray(args.lines) ? (args.lines as unknown[]).map(line => ({ line })) : [];
    const merged = [...uiPoints];
    const group = this.groups.get(key);
    const lineIndexes = new Map<number, number>();
    if (group) {
      this.dirty.set(key, group.location.file);
      group.statuses = group.location.lines.map(line => {
        const index = uiPoints.findIndex(point => point.line === line);
        if (index >= 0 && ['condition', 'hitCondition', 'logMessage'].some(field => !!uiPoints[index][field])) {
          return { ...pendingStatus(group.location, line), state: 'rejected', reason: 'Конфликт с условной или логирующей точкой пользователя' };
        }
        if (index >= 0) { lineIndexes.set(line, index); }
        else { lineIndexes.set(line, merged.length); merged.push({ line }); }
        return pendingStatus(group.location, line);
      });
      this.changed();
    }
    this.pending.set(seq, { file: key, uiCount: uiPoints.length, own, generation, lineIndexes, complete });
    return { ...packet, arguments: { ...args, breakpoints: merged, lines: merged.map(point => point.line) } };
  }

  response(message: unknown): unknown {
    const packet = object(message);
    if (!packet || this.disposed) { return message; }
    if (packet.type === 'event' && packet.event === 'initialized') {
      this.initialized = true;
      for (const group of this.groups.values()) { this.update(group.location.file); }
      return message;
    }
    if (packet.type === 'event' && packet.event === 'breakpoint') { return this.breakpointEvent(packet); }
    if (packet.type !== 'response' || packet.command !== 'setBreakpoints' || typeof packet.request_seq !== 'number') { return message; }
    const request = this.pending.get(packet.request_seq);
    if (!request) { return message; }
    this.pending.delete(packet.request_seq);
    const body = object(packet.body);
    const points = records(body?.breakpoints);
    if (this.generations.get(request.file) === request.generation) {
      this.confirm(request, points, packet.success === true);
      if (packet.success === true && !this.groups.has(request.file)) { this.dirty.delete(request.file); }
    }
    request.complete?.(packet.success === true);
    const queue = this.queues.get(request.file);
    const next = queue?.shift();
    if (!queue?.length) { this.queues.delete(request.file); }
    if (next) { this.send(this.dispatch(next)); }
    else { this.active.delete(request.file); }
    if (request.own) { return undefined; }
    return body ? { ...packet, body: { ...body, breakpoints: points.slice(0, request.uiCount) } } : message;
  }

  private confirm(request: PendingRequest, points: Packet[], success: boolean): void {
    for (const [id, point] of this.ids) { if (point.file === request.file) { this.ids.delete(id); } }
    const group = this.groups.get(request.file);
    const byIndex = new Map([...request.lineIndexes].map(([line, index]) => [index, line]));
    points.forEach((point, index) => {
      if (typeof point.id === 'number') { this.ids.set(point.id, { file: request.file, line: byIndex.get(index) ?? 0, ui: index < request.uiCount }); }
    });
    if (!group) { return; }
    group.statuses = group.statuses.map(status => {
      const index = request.lineIndexes.get(status.requestedLine);
      return index === undefined ? status : this.confirmStatus(status, success ? points[index] : undefined);
    });
    this.changed();
  }

  private confirmStatus(status: DebugBreakpointStatus, point: Packet | undefined): DebugBreakpointStatus {
    const updated: DebugBreakpointStatus = { configuration: status.configuration, path: status.path, requestedLine: status.requestedLine,
      state: point?.verified === true ? 'verified' : 'rejected' };
    if (typeof point?.line === 'number' && Number.isInteger(point.line) && point.line > 0) { updated.actualLine = point.line; }
    if (updated.state === 'rejected') { updated.reason = 'Адаптер не подтвердил точку останова'; }
    return updated;
  }

  private breakpointEvent(packet: Packet): unknown {
    const point = object(object(packet.body)?.breakpoint);
    const id = typeof point?.id === 'number' ? point.id : undefined;
    const known = id === undefined ? undefined : this.ids.get(id);
    if (known) {
      const group = this.groups.get(known.file);
      if (group && known.line && !this.active.has(known.file)) {
        group.statuses = group.statuses.map(status => status.requestedLine === known.line ? this.confirmStatus(status, point) : status);
        this.changed();
      }
      return known.ui ? packet : undefined;
    }
    const file = sourceFile(point?.source);
    return file && this.groups.has(pathKey(file)) ? undefined : packet;
  }

  dispose(adapterExited = false): void {
    if (this.disposed) { return; }
    this.disposed = true;
    // Только подтверждённый выход процесса гарантирует, что агентских
    // точек больше нет. Обычная очистка владельца не доказывает этого.
    for (const request of this.pending.values()) { request.complete?.(adapterExited); }
    for (const queue of this.queues.values()) {
      for (const request of queue) { request.complete?.(adapterExited); }
    }
    this.pending.clear();
    this.queues.clear();
    this.active.clear();
    this.ids.clear();
    this.unbind();
  }
}
