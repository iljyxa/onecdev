export interface AgentPortOwner {
  readonly projectRoot: string;
  readonly folderName: string;
  readonly host: string;
  readonly listenAddress?: string;
  readonly port: number;
  readonly scopes: readonly string[];
}

export interface AgentEndpointRequest {
  readonly host: string;
  readonly listenAddress?: string;
  readonly port: number;
}

/**
 * Нормализует написание локального адреса: `localhost`, `127.*`, `::1`
 * и IPv6-обёртка `::ffff:127.0.0.1` считаются одним loopback-пространством.
 */
export function normalizeAgentHost(host: string | undefined): string {
  const normalized = (host ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (
    normalized === 'localhost'
    || normalized === '::1'
    || normalized === '::ffff:127.0.0.1'
    || /^127(?:\.\d{1,3}){3}$/.test(normalized)
  ) {
    return 'loopback';
  }
  if (normalized === '0.0.0.0' || normalized === '::' || normalized === '*') {
    return 'wildcard';
  }
  return normalized;
}

function hostsConflict(left: string, right: string): boolean {
  if (left === right) {
    return true;
  }
  const local = new Set(['loopback', 'wildcard']);
  return local.has(left) && local.has(right);
}

export class AgentPortConflictError extends Error {
  constructor(
    readonly port: number,
    readonly owner: AgentPortOwner,
    readonly projectRoot: string,
    readonly folderName: string
  ) {
    super(
      `SSH-порт ${String(port)} уже занят агентом проекта «${owner.folderName}» (${owner.projectRoot}). `
      + `Укажите отдельный onecdev.agent.port для папки «${folderName}» (${projectRoot}) `
      + 'или переключите onecdev.configuration.operationMode в batch.'
    );
    this.name = 'AgentPortConflictError';
  }
}

/**
 * Оконный реестр SSH-портов агентов Конфигуратора. Резервирование живёт от
 * старта/подключения до освобождения сессий и собственного процесса проекта.
 */
export class AgentPortRegistry {
  private readonly owners = new Map<string, AgentPortOwner>();

  reserve(
    projectRoot: string,
    folderName: string,
    endpoint: AgentEndpointRequest
  ): AgentPortOwner {
    const scopes = [...new Set([
      normalizeAgentHost(endpoint.host),
      normalizeAgentHost(endpoint.listenAddress),
    ].filter((scope) => scope.length > 0))];
    const conflict = this.findConflict(projectRoot, endpoint.port, scopes);
    if (conflict) {
      throw new AgentPortConflictError(endpoint.port, conflict, projectRoot, folderName);
    }
    const owner: AgentPortOwner = {
      projectRoot,
      folderName,
      host: endpoint.host,
      listenAddress: endpoint.listenAddress,
      port: endpoint.port,
      scopes,
    };
    this.owners.set(projectRoot, owner);
    return owner;
  }

  release(projectRoot: string): void {
    this.owners.delete(projectRoot);
  }

  clear(): void {
    this.owners.clear();
  }

  get(projectRoot: string): AgentPortOwner | undefined {
    return this.owners.get(projectRoot);
  }

  private findConflict(
    projectRoot: string,
    port: number,
    scopes: readonly string[]
  ): AgentPortOwner | undefined {
    for (const owner of this.owners.values()) {
      if (owner.projectRoot === projectRoot || owner.port !== port) {
        continue;
      }
      if (owner.scopes.some((scope) => scopes.some((candidate) => hostsConflict(scope, candidate)))) {
        return owner;
      }
    }
    return undefined;
  }
}
