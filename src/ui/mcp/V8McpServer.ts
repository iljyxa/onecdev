import * as http from 'http';
import { randomUUID } from 'crypto';
import type * as vscode from 'vscode';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { ConfigurationXmlEditor } from '../../infra/xml';
import { MetadataSourceFiles } from '../../infra/fs/MetadataSourceFiles';
import { MetadataMutationService } from '../commands/metadata/MetadataMutationService';
import { registerAllAddTools } from './McpAddToolsRegistration';
import { McpMutationGate } from './registration/McpMutationGate';
import type { McpRegistrationDeps } from './registration/McpRegistrationDeps';
import type { McpCommandServices, McpProjectScopeProvider } from './registration/McpProjectScope';
import { registerNavigationTools } from './registration/McpNavigationTools';
import { registerConfigInfoTools } from './registration/McpConfigInfoTools';
import { registerTemplateTools } from './registration/McpTemplateTools';
import { registerDslTools } from './registration/McpDslTools';
import { registerExternalObjectTools } from './registration/McpExternalObjectTools';
import { registerFormTools } from './registration/McpFormTools';
import { registerSubsystemTools } from './registration/McpSubsystemTools';
import { registerRoleTools } from './registration/McpRoleTools';
import { registerSourceFileTools } from './registration/McpSourceFileTools';
import { registerConfigLifecycleTools } from './registration/McpConfigLifecycleTools';
import { registerEnvironmentTools } from './registration/McpEnvironmentTools';
import { registerDatabaseExtensionTools } from './registration/McpDatabaseExtensionTools';
import { registerPlatformCheckTools } from './registration/McpPlatformCheckTools';
import { registerPropertyTools } from './registration/McpPropertyTools';
import { registerRepositoryTools } from './registration/McpRepositoryTools';
import { McpMetadataPathService } from './McpMetadataPathService';
import { McpPropertyService } from './McpPropertyService';
import { McpDebugService } from './McpDebugService';
import { registerDebugTools } from './registration/McpDebugTools';
import { registerMcpGuideResource } from './registration/McpGuideResource';
import { MCP_SERVER_INSTRUCTIONS } from '../../infra/mcp/McpToolGuide';
import { probeIdentity, reclaimPort } from '../../infra/mcp/McpPortProbe';
import { formatHostForUrl } from '../../infra/mcp/McpHost';
import { decideMcpStart } from '../../infra/mcp/McpStartDecision';
import {
  PRODUCT_ID,
  IDENTITY_PROTOCOL,
  serializeIdentity,
  type McpServerIdentity,
} from '../../infra/mcp/McpServerIdentity';
import {
  buildMcpConflictStatus,
  formatMcpConflictLog,
  type McpConflictStatus,
} from '../../infra/mcp/McpConflictPrompt';

export interface V8McpServerOptions {
  readonly host: string;
  readonly port: number;
}

export interface V8McpServerStatus {
  readonly running: boolean;
  readonly endpoint?: string;
  readonly conflict?: McpConflictStatus;
}

/**
 * Результат попытки старта на preferred-порту. Авто-инкремента порта нет:
 * одна попытка bind, при занятости — зонд занявшего процесса и решение
 * reuse/conflict без исключения.
 */
export type McpStartResult =
  | { readonly kind: 'started'; readonly endpoint: string }
  | { readonly kind: 'reuse'; readonly endpoint: string }
  | { readonly kind: 'conflict-foreign'; readonly occupant: McpServerIdentity }
  | { readonly kind: 'conflict-unknown' }
  | { readonly kind: 'stale' };

export interface McpOperationGuard {
  readonly isCurrent: () => boolean;
}

interface McpSession {
  readonly server: McpServer;
  readonly transport: StreamableHTTPServerTransport;
  readonly debugging?: McpDebugService;
}

/**
 * MCP-сервер расширения. Снаружи виден только localhost HTTP endpoint,
 * а все операции проходят через общий реестр инструментов и существующие
 * сервисы расширения.
 */
export class V8McpServer implements vscode.Disposable {
  private readonly sessions = new Map<string, McpSession>();
  private httpServer: http.Server | undefined;
  private endpoint: string | undefined;
  private conflict: McpConflictStatus | undefined;
  // Набор разрешённых значений Host/Origin для защиты от DNS-rebinding.
  // Заполняется реальным портом при старте; пустой набор = сервер ещё не слушает.
  private allowedHosts = new Set<string>();
  // adopted=true — сервер лишь переиспользовал чужой (свой по product+projectRoot)
  // endpoint на занятом порту и НЕ владеет http.Server: его stop() не должен
  // гасить владельца.
  private adopted = false;

  constructor(
    private readonly services: McpCommandServices,
    private readonly xmlEditor: ConfigurationXmlEditor,
    private readonly projectRoot: string,
    private readonly version: string,
    private readonly debugController?: ConstructorParameters<typeof McpDebugService>[0],
    private readonly getProjectScopes?: McpProjectScopeProvider
  ) {}

  getStatus(): V8McpServerStatus {
    if (this.endpoint) {
      return { running: true, endpoint: this.endpoint };
    }
    return this.conflict
      ? { running: false, conflict: this.conflict }
      : { running: false };
  }

  async start(options: V8McpServerOptions, guard?: McpOperationGuard): Promise<McpStartResult> {
    if (!this.isCurrent(guard)) {
      return { kind: 'stale' };
    }
    if (this.endpoint) {
      return this.adopted
        ? { kind: 'reuse', endpoint: this.endpoint }
        : { kind: 'started', endpoint: this.endpoint };
    }
    this.conflict = undefined;

    const httpServer = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    const boundPort = await this.tryBind(httpServer, options.host, options.port);
    if (boundPort !== null) {
      if (!this.isCurrent(guard)) {
        // Пока шёл bind, поколение устарело: закрываем именно этот слушатель
        // до выхода, чтобы не публиковать endpoint и не держать порт.
        await closeBoundServer(httpServer);
        return { kind: 'stale' };
      }
      this.httpServer = httpServer;
      this.endpoint = `http://${formatHostForUrl(options.host)}:${String(boundPort)}/mcp`;
      this.allowedHosts = buildAllowedHosts(boundPort);
      this.adopted = false;
      this.conflict = undefined;
      this.services.outputChannel.appendLine(`[mcp] Сервер запущен: ${this.endpoint}`);
      return { kind: 'started', endpoint: this.endpoint };
    }

    // Порт занят: один зонд занявшего процесса и решение без авто-инкремента.
    const probe = await probeIdentity(options.host, options.port);
    if (!this.isCurrent(guard)) {
      return { kind: 'stale' };
    }
    const decision = decideMcpStart(probe, this.projectRoot);
    if (decision.kind === 'reuse') {
      this.endpoint = decision.endpoint;
      this.adopted = true;
      this.conflict = undefined;
      this.services.outputChannel.appendLine(`[mcp] Переиспользован сервер того же проекта: ${decision.endpoint}`);
      return { kind: 'reuse', endpoint: decision.endpoint };
    }
    if (decision.kind === 'conflict-foreign') {
      this.recordConflict({ kind: 'conflict-foreign', occupant: decision.occupant }, options.port);
      return { kind: 'conflict-foreign', occupant: decision.occupant };
    }
    this.recordConflict({ kind: 'conflict-unknown' }, options.port);
    return { kind: 'conflict-unknown' };
  }

  private recordConflict(
    input: Parameters<typeof formatMcpConflictLog>[0],
    port: number
  ): void {
    this.conflict = buildMcpConflictStatus(input, port);
    this.services.outputChannel.appendLine(formatMcpConflictLog(input, port));
  }

  /** Гасит занявший порт наш сервер (`/shutdown` + ожидание release) и стартует заново. */
  async forceRestart(options: V8McpServerOptions, guard?: McpOperationGuard): Promise<McpStartResult> {
    if (!this.isCurrent(guard)) {
      return { kind: 'stale' };
    }
    if (this.endpoint) {
      await this.stop();
    }
    if (!this.isCurrent(guard)) {
      return { kind: 'stale' };
    }
    await reclaimPort(options.host, options.port, () => this.isCurrent(guard));
    if (!this.isCurrent(guard)) {
      return { kind: 'stale' };
    }
    return this.start(options, guard);
  }

  private isCurrent(guard: McpOperationGuard | undefined): boolean {
    return !guard || guard.isCurrent();
  }

  async stop(): Promise<void> {
    const httpServer = this.httpServer;
    const adopted = this.adopted;
    this.httpServer = undefined;
    this.endpoint = undefined;
    this.conflict = undefined;
    this.allowedHosts = new Set();
    this.adopted = false;
    // adopter не владеет http.Server на порту — его stop() не трогает владельца.
    if (adopted || !httpServer) {
      return;
    }
    this.services.outputChannel.appendLine(`[mcp] ${new Date().toISOString()} Остановка сервера`);
    // closeAllConnections принудительно рвёт долгоживущие соединения (SSE),
    // иначе httpServer.close() ждёт естественного завершения потока и порт
    // не освобождается (Node >= 18.2, гарантирован @types/node).
    httpServer.closeAllConnections();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(sessions.map(async (session) => {
      await session.transport.close();
      await session.server.close();
      await session.debugging?.dispose();
    }));
  }

  dispose(): void {
    void this.stop();
  }

  private registerTools(server: McpServer): McpDebugService | undefined {
    const paths = new McpMetadataPathService(this.services.treeProvider);
    const properties = new McpPropertyService(this.xmlEditor, this.services.subsystemXmlService);
    const mutations = new MetadataMutationService(this.services);
    const sourceFiles = new MetadataSourceFiles();
    const gate = new McpMutationGate(this.services, this.getProjectScopes);
    const deps: McpRegistrationDeps = {
      services: this.services,
      xmlEditor: this.xmlEditor,
      paths,
      properties,
      mutations,
      sourceFiles,
      gate,
    };

    registerNavigationTools(server, deps);

    registerConfigInfoTools(server, deps);
    registerTemplateTools(server, deps);
    registerDslTools(server, deps);
    registerExternalObjectTools(server, deps);
    registerFormTools(server, deps);
    registerSubsystemTools(server, deps);
    registerRoleTools(server, deps);
    registerConfigLifecycleTools(server, deps);
    registerEnvironmentTools(server, deps);
    registerDatabaseExtensionTools(server, deps);
    registerPlatformCheckTools(server, deps);
    registerPropertyTools(server, deps);
    registerSourceFileTools(server, deps);
    registerRepositoryTools(server, deps);
    const debugging = this.debugController ? new McpDebugService(this.debugController, this.services, paths) : undefined;
    if (debugging) { registerDebugTools(server, debugging); }

    // Корневые add-tools консолидированы в один `onecdev_add_metadata` с
    // обязательным kind (enum русских названий ROOT_ADD_KINDS + META_TYPES);
    // дочерние add-tools остаются отдельными по ChildTag. Бывший
    // `onecdev_add_metadata_by_path` удалён — он заставлял угадывать canonical.
    registerAllAddTools(server, {
      paths,
      mutations,
      properties,
      // registerAllAddTools вызывает этот колбэк только при result.success (см.
      // if(result.success) в McpAddToolsRegistration) — success уже проверен на
      // стороне вызывающего, поэтому шлюз гейтит лишь по непустому списку файлов.
      afterMutation: (changedFiles) => gate.afterMutationIfSucceeded(changedFiles),
      wrapAsync: (fn) => gate.wrapAsync(fn),
    });
    return debugging;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      if (!this.isLoopbackRequest(req)) {
        res.writeHead(403).end('MCP server accepts loopback requests only.');
        return;
      }
      // Защита от DNS-rebinding: даже при loopback-соединении сторонняя
      // веб-страница в браузере может слать запросы на 127.0.0.1 с произвольным
      // Host/Origin. Принимаем только обращения к ожидаемому loopback-endpoint.
      if (!this.isAllowedHostAndOrigin(req)) {
        res.writeHead(403).end('MCP server rejects request: unexpected Host/Origin.');
        return;
      }
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      if (url.pathname === '/identity' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        }).end(serializeIdentity(this.identity()));
        return;
      }
      if (url.pathname === '/shutdown' && req.method === 'POST') {
        // Сначала отправляем 200, затем гасим сервер: stop() рвёт соединения
        // (closeAllConnections), поэтому вызываем его после ответа.
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end('ok');
        setImmediate(() => { void this.stop(); });
        return;
      }
      if (url.pathname !== '/mcp') {
        res.writeHead(404).end('Not found');
        return;
      }
      if (req.method !== 'GET' && req.method !== 'POST' && req.method !== 'DELETE') {
        res.writeHead(405).end('Method not allowed');
        return;
      }
      if (req.method === 'GET' && !acceptsEventStream(req)) {
        this.writeBrowserProbeResponse(res);
        return;
      }
      const sessionId = getHeaderString(req, 'mcp-session-id');
      if (sessionId) {
        const existingSession = this.sessions.get(sessionId);
        if (!existingSession) {
          this.writeJsonRpcError(res, 404, -32001, 'Session not found');
          return;
        }
        const startedAt = performance.now();
        res.once('close', () => {
          if (!res.writableFinished) {
            const elapsed = Math.round(performance.now() - startedAt);
            this.services.outputChannel.appendLine(
              `[mcp] ${new Date().toISOString()} ${String(req.method)} /mcp: ответ прерван через ${String(elapsed)} мс, сессия ${sessionId}`,
            );
          }
        });
        await existingSession.transport.handleRequest(req, res);
        return;
      }
      if (req.method !== 'POST') {
        this.writeJsonRpcError(res, 400, -32000, 'Bad Request: Mcp-Session-Id header is required');
        return;
      }

      const parsedBody = await readJsonBody(req);
      if (!isInitializeRequest(parsedBody)) {
        this.writeJsonRpcError(res, 400, -32000, 'Bad Request: No valid session ID provided');
        return;
      }

      const session = await this.createSession();
      await session.transport.handleRequest(req, res, parsedBody);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.services.outputChannel.appendLine(`[mcp][error] ${message}`);
      if (!res.headersSent) {
        res.writeHead(500).end('MCP server error');
      }
    }
  }

  private async createSession(): Promise<McpSession> {
    let initializedSessionId: string | undefined;
    const server = new McpServer(
      { name: 'onecdev', version: this.version },
      { instructions: MCP_SERVER_INSTRUCTIONS },
    );
    const debugging = this.registerTools(server);
    registerMcpGuideResource(server);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sessionId) => {
        initializedSessionId = sessionId;
        this.sessions.set(sessionId, { server, transport, debugging });
        this.services.outputChannel.appendLine(`[mcp] Сессия подключена: ${sessionId}`);
      },
    });
    transport.onclose = () => {
      void debugging?.dispose();
      const sessionId = transport.sessionId ?? initializedSessionId;
      if (sessionId) {
        this.sessions.delete(sessionId);
        this.services.outputChannel.appendLine(`[mcp] Сессия закрыта: ${sessionId}`);
      }
    };
    try { await server.connect(transport); }
    catch (error) { await debugging?.dispose(); throw error; }
    return { server, transport, debugging };
  }

  /**
   * Одна попытка bind preferred-порта. Возвращает реально занятый порт при
   * успехе или `null` при `EADDRINUSE` (авто-инкремента порта больше нет).
   */
  private tryBind(server: http.Server, host: string, port: number): Promise<number | null> {
    return new Promise((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException) => {
        server.off('listening', onListening);
        if (error.code === 'EADDRINUSE') {
          resolve(null);
          return;
        }
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        const address = server.address();
        resolve(typeof address === 'object' && address ? address.port : port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
  }

  /** Форма идентичности для `GET /identity`: отличает наш сервер от чужого. */
  private identity(): McpServerIdentity {
    // endpoint здесь всегда задан: identity() зовётся только из обработчика GET /identity,
    // а он доступен лишь на слушающем сервере. Fallback '' — защита от типа string|undefined,
    // недостижимая в рантайме, поэтому её ветка исключена из покрытия.
    /* c8 ignore next */
    const endpoint = this.endpoint ?? '';
    return {
      product: PRODUCT_ID,
      protocol: IDENTITY_PROTOCOL,
      pid: process.pid,
      projectRoot: this.projectRoot,
      version: this.version,
      endpoint,
    };
  }

  private isLoopbackRequest(req: http.IncomingMessage): boolean {
    const address = req.socket.remoteAddress ?? '';
    return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
  }

  /**
   * Проверяет заголовки `Host` и `Origin` против ожидаемого loopback-endpoint.
   * `Host` обязателен и должен входить в `allowedHosts`. `Origin` присутствует
   * в кросс-сайтовых запросах из браузера — если задан, его хост:порт тоже
   * обязан совпасть с разрешённым; легитимные MCP-клиенты Origin не шлют.
   */
  private isAllowedHostAndOrigin(req: http.IncomingMessage): boolean {
    const host = getHeaderString(req, 'host');
    if (!host || !this.allowedHosts.has(host.toLowerCase())) {
      return false;
    }
    const origin = getHeaderString(req, 'origin');
    if (origin !== undefined) {
      const originHost = parseOriginHost(origin);
      if (!originHost || !this.allowedHosts.has(originHost)) {
        return false;
      }
    }
    return true;
  }

  private writeBrowserProbeResponse(res: http.ServerResponse): void {
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    }).end([
      'MCP-сервер onecdev запущен.',
      '',
      'Этот endpoint не открывается как обычная веб-страница.',
      'Подключайте MCP-клиент к этому URL; для GET-потока клиент должен отправлять Accept: text/event-stream.',
      'Для JSON-RPC POST клиент должен отправлять Accept: application/json, text/event-stream.',
    ].join('\n'));
  }

  private writeJsonRpcError(res: http.ServerResponse, status: number, code: number, message: string): void {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    }).end(JSON.stringify({
      jsonrpc: '2.0',
      error: { code, message },
      id: null,
    }));
  }

}

/**
 * Набор допустимых значений `Host`/`Origin`-host для реального порта сервера.
 * Сервер всегда слушает loopback, поэтому ожидаем именно loopback-имена:
 * `127.0.0.1:<port>`, `[::1]:<port>`, `localhost:<port>`. Значения в нижнем
 * регистре — сравнение в `isAllowedHostAndOrigin` тоже регистронезависимое.
 */
function buildAllowedHosts(port: number): Set<string> {
  const suffix = `:${String(port)}`;
  return new Set([
    `127.0.0.1${suffix}`,
    `[::1]${suffix}`,
    `localhost${suffix}`,
  ]);
}

/**
 * Извлекает `host:port` из значения заголовка `Origin` в нижнем регистре.
 * Возвращает undefined для `null`/невалидного Origin (такой запрос отклоняется).
 */
function parseOriginHost(origin: string): string | undefined {
  try {
    return new URL(origin).host.toLowerCase();
  } catch {
    return undefined;
  }
}

function closeBoundServer(server: http.Server): Promise<void> {
  server.closeAllConnections();
  return new Promise<void>((resolve) => server.close(() => resolve()));
}

function acceptsEventStream(req: http.IncomingMessage): boolean {
  const accept = req.headers.accept;
  if (Array.isArray(accept)) {
    return accept.some((value: unknown) => typeof value === 'string' && value.includes('text/event-stream'));
  }
  return typeof accept === 'string' && accept.includes('text/event-stream');
}

function getHeaderString(req: http.IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()];
  if (Array.isArray(value)) {
    return value.find((item) => item.trim().length > 0);
  }
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer | string>) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf-8') : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf-8').trim();
  if (!raw) {
    throw new Error('Parse error: empty JSON body');
  }
  return JSON.parse(raw) as unknown;
}

