/**
 * Общие baseline-хелперы для тестов каталога MCP-инструментов (#352).
 *
 * `createCatalogBaselineServices` вынесен из `mcpToolsCatalog.test.ts`, чтобы
 * golden-тест и замер бюджета `tools/list` на реальном SDK использовали один и
 * тот же минимальный набор `CommandServices`. `measureToolsList` поднимает
 * настоящие `McpServer` + `InMemoryTransport` + `Client` и вызывает приватный
 * `V8McpServer.registerTools` (он сам создаёт `MetadataSourceFiles` и заполняет
 * `McpRegistrationDeps.sourceFiles`).
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import * as vscode from 'vscode';
import { MCP_SERVER_INSTRUCTIONS } from '../../../infra/mcp/McpToolGuide';
import { ConfigurationXmlEditor } from '../../../infra/xml';
import { ConfigurationOperationGuard } from '../../../infra/process/ConfigurationOperationGuard';
import { ConfigurationScaffoldService } from '../../../infra/xml/ConfigurationScaffoldService';
import { ExternalObjectService } from '../../../infra/xml/ExternalObjectService';
import { FormToolsService } from '../../../infra/xml/form/FormToolsService';
import { MetadataXmlCreator } from '../../../infra/xml/MetadataXmlCreator';
import { MetadataXmlRemover } from '../../../infra/xml/MetadataXmlRemover';
import { RoleRightsService } from '../../../infra/role';
import { SubsystemXmlService } from '../../../infra/xml/SubsystemXmlService';
import type { CommandServices } from '../../../ui/commands/_shared';
import { registerMcpGuideResource } from '../../../ui/mcp/registration/McpGuideResource';
import { V8McpServer } from '../../../ui/mcp/V8McpServer';
import type { MetadataTreeProvider } from '../../../ui/tree/MetadataTreeProvider';

/** Пустой `MetadataTreeProvider`-стаб — регистрация tools его методы не вызывает. */
function createEmptyTreeProvider(): MetadataTreeProvider {
  return {
    getAutomationRoots: () => [],
    getEntries: () => [],
    refreshCacheForFiles: () => false,
    refresh: () => undefined,
  } as unknown as MetadataTreeProvider;
}

/**
 * Минимальный набор `CommandServices`, достаточный, чтобы тело
 * `V8McpServer.registerTools` целиком отработало без исключений (регистрирует
 * все tools, не вызывая их handlers). Все поля, не участвующие в замере, —
 * заглушки, которые бросят понятную ошибку при случайном вызове (чтобы не
 * маскировать регресс тихим no-op).
 */
export function createCatalogBaselineServices(overrides: Partial<CommandServices> = {}): CommandServices {
  const notImplemented = (member: string) => () => {
    throw new Error(`Стаб CommandServices: "${member}" не должен вызываться в этом тесте.`);
  };
  const base: CommandServices = {
    treeProvider: createEmptyTreeProvider(),
    workspaceFolder: { uri: vscode.Uri.file('/tmp/onecdev-fixture'), name: 'fixture', index: 0 },
    metadataXmlCreator: new MetadataXmlCreator(),
    metadataXmlRemover: new MetadataXmlRemover(),
    configurationInfoService: notImplemented('configurationInfoService') as never,
    configurationScaffoldService: new ConfigurationScaffoldService(),
    configurationValidationService: notImplemented('configurationValidationService') as never,
    metadataInfoService: notImplemented('metadataInfoService') as never,
    metadataValidationService: notImplemented('metadataValidationService') as never,
    subsystemToolsService: notImplemented('subsystemToolsService') as never,
    subsystemXmlService: new SubsystemXmlService(),
    commandInterfaceService: notImplemented('commandInterfaceService') as never,
    mxlTemplateService: notImplemented('mxlTemplateService') as never,
    dataCompositionSchemaService: notImplemented('dataCompositionSchemaService') as never,
    externalObjectService: new ExternalObjectService(),
    formToolsService: new FormToolsService(),
    cfeBorrowService: notImplemented('cfeBorrowService') as never,
    cfeDiffService: notImplemented('cfeDiffService') as never,
    cfePatchMethodService: notImplemented('cfePatchMethodService') as never,
    roleRightsService: new RoleRightsService(),
    reloadEntries: () => undefined,
    propertiesViewProvider: { handleMetadataRemoved: () => undefined } as never,
    subsystemEditorViewProvider: { handleMetadataRemoved: () => undefined } as never,
    formEditorViewProvider: { show: () => undefined } as never,
    outputChannel: { appendLine: () => undefined } as unknown as vscode.OutputChannel,
    supportService: undefined,
    repositoryService: { isEditRestricted: () => false } as never,
    projectSecretStorage: notImplemented('projectSecretStorage') as never,
    projectEnvironmentService: notImplemented('projectEnvironmentService') as never,
    repositoryConnectionViewProvider: notImplemented('repositoryConnectionViewProvider') as never,
    repositoryCommitViewProvider: notImplemented('repositoryCommitViewProvider') as never,
    repositoryHistoryService: notImplemented('repositoryHistoryService') as never,
    repositoryHistoryViewProvider: notImplemented('repositoryHistoryViewProvider') as never,
    bslAnalyzerConfigService: notImplemented('bslAnalyzerConfigService') as never,
    projectEnvironmentViewProvider: notImplemented('projectEnvironmentViewProvider') as never,
    aiMcpViewProvider: undefined,
    standaloneServerService: notImplemented('standaloneServerService') as never,
    standaloneServerViewProvider: notImplemented('standaloneServerViewProvider') as never,
    queryBuilderViewProvider: notImplemented('queryBuilderViewProvider') as never,
    aiSkillsInstaller: notImplemented('aiSkillsInstaller') as never,
    refreshChangedConfigurationState: () => undefined,
    markChangedConfigurationByFiles: () => undefined,
    getChangedConfigurations: () => [],
    scanUnloadedChanges: () => { throw new Error('Сканирование изменений не используется в этом наборе тестов'); },
    markConfigurationsClean: () => undefined,
    suppressConfigurationReloadForFiles: () => undefined,
    revealTreeNode: () => Promise.resolve(false),
    setTreeMessage: () => undefined,
    setTreeProcessingState: () => undefined,
    refreshActionsView: () => undefined,
    // Issue #10: MCP-мост onecdev_execute_command идёт через общий guard —
    // поле обязательно в CommandServices, гейт мутаций сюда не заглядывает,
    // поэтому реальный (а не notImplemented) экземпляр.
    configurationOperationGuard: new ConfigurationOperationGuard(),
    platformDiagnosticsPublisher: {
      clear: () => undefined,
      publish: () => undefined,
      dispose: () => undefined,
    } as unknown as CommandServices['platformDiagnosticsPublisher'],
  };
  return { ...base, ...overrides };
}

/**
 * Заглушка `DebugSessionController` для регистрации 14 debug-tools: каталог
 * tools строится только при переданном контроллере, а реальные операции
 * отладки в замере не вызываются.
 */
export function createCatalogDebugController(): ConstructorParameters<typeof V8McpServer>[4] {
  return {
    start: () => Promise.reject(new Error('Запуск отладки не выполняется в замере каталога')),
    stop: () => Promise.resolve(),
    hasSourceChanged: () => false,
    onDidProtocolMessage: () => new vscode.Disposable(() => undefined),
    getManualSession: () => undefined,
    handoff: {
      register: () => ({
        request: () => ({ code: 'TEST2345', expiresInSeconds: 300 }),
        release: () => undefined,
        dispose: () => undefined,
      }),
    },
  };
}

export interface ToolsListMeasurement {
  readonly toolCount: number;
  readonly jsonBytes: number;
  readonly totalDescriptionChars: number;
  readonly maxDescriptionChars: number;
  readonly tools: readonly {
    readonly name: string;
    readonly description: string;
    readonly inputSchema?: unknown;
  }[];
}

export interface MeasureToolsListOptions {
  /**
   * Зарегистрировать guide-ресурс и `instructions` как в
   * `V8McpServer.createSession()`: так проверяется, что они не попадают в
   * `tools/list` и не увеличивают его `jsonBytes`.
   */
  readonly withGuide?: boolean;
}

/**
 * Замер `tools/list` ровно так, как его сериализует MCP-клиент: реальный SDK
 * `McpServer` + `InMemoryTransport` + `Client`, полная регистрация
 * `V8McpServer.registerTools` с baseline-сервисами и debug-заглушкой.
 */
export async function measureToolsList(options: MeasureToolsListOptions = {}): Promise<ToolsListMeasurement> {
  const v8 = new V8McpServer(
    createCatalogBaselineServices(),
    new ConfigurationXmlEditor(),
    '/tmp/onecdev-fixture',
    '0.0.0-test',
    createCatalogDebugController(),
  );
  const serverInfo = { name: 'onecdev-catalog-baseline', version: '0.0.0-test' };
  const mcpServer = options.withGuide
    ? new McpServer(serverInfo, { instructions: MCP_SERVER_INSTRUCTIONS })
    : new McpServer(serverInfo);
  const debugging = (v8 as unknown as {
    registerTools(mcp: McpServer): { dispose(): Promise<void> } | undefined;
  }).registerTools(mcpServer);
  if (options.withGuide) {
    registerMcpGuideResource(mcpServer);
  }
  const client = new Client({ name: 'onecdev-catalog-baseline-client', version: '0.0.0-test' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await mcpServer.connect(serverTransport);
    await client.connect(clientTransport);
    const listing = await client.listTools();
    const tools = listing.tools.map((tool) => ({
      name: tool.name,
      description: tool.description ?? '',
      inputSchema: tool.inputSchema,
    }));
    const totalDescriptionChars = tools.reduce((sum, tool) => sum + tool.description.length, 0);
    const maxDescriptionChars = tools.reduce((max, tool) => Math.max(max, tool.description.length), 0);
    return {
      toolCount: tools.length,
      jsonBytes: Buffer.byteLength(JSON.stringify(listing), 'utf8'),
      totalDescriptionChars,
      maxDescriptionChars,
      tools,
    };
  } finally {
    await client.close().catch(() => undefined);
    await mcpServer.close().catch(() => undefined);
    if (debugging) {
      await debugging.dispose();
    }
  }
}
