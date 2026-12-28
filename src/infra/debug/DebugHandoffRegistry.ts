import { randomInt, randomUUID } from 'crypto';

export type DebugHandoffErrorCode = 'HANDOFF_NOT_FOUND' | 'HANDOFF_CONFLICT' | 'HANDOFF_LIMIT';

export class DebugHandoffError extends Error {
  constructor(readonly code: DebugHandoffErrorCode, message: string) {
    super(message);
    this.name = 'DebugHandoffError';
  }
}

export interface DebugHandoffPending {
  readonly id: string;
  readonly code: string;
  readonly ownerId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface DebugHandoffGrant {
  readonly requestId: string;
  readonly ownerId: string;
  readonly sessionId: string;
  readonly grantedAt: number;
}

export interface DebugHandoffRegistryOptions {
  ttlMs?: number;
  maxPending?: number;
  now?: () => number;
  generateCode?: () => string;
  generateId?: () => string;
}

const DEFAULT_TTL_MS = 300000;
const DEFAULT_MAX_PENDING = 8;
const CODE_LENGTH = 8;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_CODE_ATTEMPTS = 100;

function normalizeCode(value: string): string {
  return value.trim().toUpperCase();
}

function defaultCode(): string {
  let code = '';
  for (let index = 0; index < CODE_LENGTH; index += 1) {
    code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  }
  return code;
}

function copyPending(pending: DebugHandoffPending): DebugHandoffPending {
  return { ...pending };
}

function copyGrant(grant: DebugHandoffGrant): DebugHandoffGrant {
  return { ...grant };
}

export class DebugHandoffRegistry {
  readonly ttlMs: number;
  private readonly maxPending: number;
  private readonly now: () => number;
  private readonly generateCode: () => string;
  private readonly generateId: () => string;
  private readonly requests = new Map<string, DebugHandoffPending>();
  private readonly grants = new Map<string, DebugHandoffGrant>();

  constructor(options: DebugHandoffRegistryOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
    this.now = options.now ?? Date.now;
    this.generateCode = options.generateCode ?? defaultCode;
    this.generateId = options.generateId ?? (() => randomUUID());
  }

  request(ownerId: string): DebugHandoffPending {
    const current = this.now();
    this.pruneExpired(current);
    const previous = this.requests.get(ownerId);
    if (!previous && this.requests.size >= this.maxPending) {
      throw new DebugHandoffError('HANDOFF_LIMIT', 'Достигнут предел ожидающих заявок на передачу отладки');
    }
    if (previous) {
      this.requests.delete(ownerId);
    }
    const code = this.uniqueCode();
    const pending: DebugHandoffPending = {
      id: this.generateId(),
      code,
      ownerId,
      createdAt: current,
      expiresAt: current + this.ttlMs,
    };
    this.requests.set(ownerId, pending);
    return copyPending(pending);
  }

  pending(): readonly DebugHandoffPending[] {
    this.pruneExpired(this.now());
    return [...this.requests.values()].map(copyPending);
  }

  grant(code: string, sessionId: string): DebugHandoffGrant {
    const current = this.now();
    this.pruneExpired(current);
    const normalized = normalizeCode(code);
    const pending = [...this.requests.values()].find(item => item.code === normalized);
    if (!pending) {
      throw new DebugHandoffError('HANDOFF_NOT_FOUND', 'Заявка на передачу отладки не найдена или истекла');
    }
    const ownerBusy = [...this.grants.values()].some(item => item.ownerId === pending.ownerId);
    if (this.grants.has(sessionId) || ownerBusy) {
      throw new DebugHandoffError('HANDOFF_CONFLICT', 'Сеанс или владелец уже связаны с передачей отладки');
    }
    this.requests.delete(pending.ownerId);
    const grant: DebugHandoffGrant = {
      requestId: pending.id,
      ownerId: pending.ownerId,
      sessionId,
      grantedAt: current,
    };
    this.grants.set(sessionId, grant);
    return copyGrant(grant);
  }

  grantForSession(sessionId: string): DebugHandoffGrant | undefined {
    const grant = this.grants.get(sessionId);
    return grant ? copyGrant(grant) : undefined;
  }

  revoke(sessionId: string): DebugHandoffGrant | undefined {
    const grant = this.grants.get(sessionId);
    if (!grant) {
      return undefined;
    }
    this.grants.delete(sessionId);
    return copyGrant(grant);
  }

  revokeOwner(ownerId: string): DebugHandoffGrant[] {
    this.requests.delete(ownerId);
    const revoked: DebugHandoffGrant[] = [];
    for (const [sessionId, grant] of this.grants) {
      if (grant.ownerId === ownerId) {
        revoked.push(copyGrant(grant));
        this.grants.delete(sessionId);
      }
    }
    return revoked;
  }

  terminate(sessionId: string): void {
    this.revoke(sessionId);
  }

  private pruneExpired(now: number): void {
    for (const [ownerId, pending] of this.requests) {
      if (pending.expiresAt <= now) {
        this.requests.delete(ownerId);
      }
    }
  }

  private uniqueCode(): string {
    for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt += 1) {
      const candidate = normalizeCode(this.generateCode());
      const used = [...this.requests.values()].some(item => item.code === candidate);
      if (!used) {
        return candidate;
      }
    }
    throw new Error('Не удалось сгенерировать уникальный код заявки на передачу отладки');
  }
}
