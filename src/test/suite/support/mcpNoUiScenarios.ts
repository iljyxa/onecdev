/**
 * Сценарии сквозного аудита MCP-инструментов на отсутствие интерактивного UI
 * (этап 6 плана #315).
 *
 * Матрица `MCP_NO_UI_MATRIX` намеренно перечисляет имена инструментов явными
 * литералами, а не строит их из `ROOT_ADD_KINDS`/`CHILD_ADD_TOOLS`/`schemas`:
 * иначе новый зарегистрированный tool автоматически получал бы «сценарий» и
 * проверка полноты матрицы перестала бы ловить пропуск.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import * as vscode from 'vscode';
import { ConfigurationOperationGuard } from '../../../infra/process/ConfigurationOperationGuard';
import { RepositoryService } from '../../../infra/repository/RepositoryService';
import { ProjectEnvironmentService } from '../../../infra/environment/ProjectEnvironmentService';
import type { ProjectSecretStorage } from '../../../infra/environment/ProjectSecretStorage';
import { buildScopeKey, saveHashCache } from '../../../infra/cache/HashCache';
import { DebugHandoffError } from '../../../infra/debug/DebugHandoffRegistry';
import {
  CommandInterfaceService,
  ConfigurationInfoService,
  ConfigurationScaffoldService,
  ConfigurationValidationService,
  ConfigurationXmlEditor,
  DataCompositionSchemaService,
  ExternalObjectService,
  FormToolsService,
  MetadataInfoService,
  MetadataValidationService,
  MetadataXmlCreator,
  MetadataXmlRemover,
  MxlTemplateService,
  SubsystemToolsService,
  SubsystemXmlService,
} from '../../../infra/xml';
import { CfeBorrowService } from '../../../infra/cfe/CfeBorrowService';
import { CfeDiffService } from '../../../infra/cfe/CfeDiffService';
import { CfePatchMethodService } from '../../../infra/cfe/CfePatchMethodService';
import { RoleRightsService } from '../../../infra/role';
import type { RepositoryHistoryService } from '../../../infra/repository/history/RepositoryHistoryService';
import { V8McpServer } from '../../../ui/mcp/V8McpServer';
import { McpMetadataPathService } from '../../../ui/mcp/McpMetadataPathService';
import { McpPropertyService } from '../../../ui/mcp/McpPropertyService';
import { McpDebugService } from '../../../ui/mcp/McpDebugService';
import { registerAllAddTools } from '../../../ui/mcp/McpAddToolsRegistration';
import { registerDebugTools, type DebugToolOperations } from '../../../ui/mcp/registration/McpDebugTools';
import { McpMutationGate } from '../../../ui/mcp/registration/McpMutationGate';
import type { McpCommandServices, McpRegistrationDeps } from '../../../ui/mcp/registration/McpRegistrationDeps';
import { registerRepositoryOperations } from '../../../ui/mcp/registration/McpRepositoryOperations';
import { registerRepositoryTools } from '../../../ui/mcp/registration/McpRepositoryTools';
import { DEFAULT_REPOSITORY_FILE_SYNC_DEPS } from '../../../ui/commands/repository/RepositoryFileSyncShared';
import type { CommandServices } from '../../../ui/commands/_shared';
import type { DebugStartOptions, DebugProtocolObservation } from '../../../ui/debug/DebugSessionController';
import { MetadataTreeProvider } from '../../../ui/tree/MetadataTreeProvider';
import { MetadataNode } from '../../../ui/tree/TreeNode';
import { createTestProjectSecretStorage } from './projectSecrets';
import { installFakeBuildPlatform } from './fakeExternalBuildPlatform';
import { createPartialDumpFixture } from './partialDumpFixture';
import { createLockWorkspace, EXAMPLE_CF_220, lockFixturePath } from './repositoryLockFixtures';
import { createTempDir, removeTempDir } from './tempDirectory';

const REPO_ROOT = path.resolve(__dirname, '../../../../');
const EXAMPLE_CFE_EVOLC = path.join(REPO_ROOT, 'example', '2.20', 'src', 'cfe', 'EVOLC');
const DEBUG_PROBE = path.resolve(__dirname, '../../../../src/test/fixtures/debug-probe');

const CF_NAME = 'ТорговыйУчет';
const CATALOG = 'Справочники.Контрагенты';
const CATALOG_FORM = `${CATALOG}.Форма.ФормаЭлемента`;
const MXL_TEMPLATE = `${CATALOG}.Макет.ЗагрузкаИзФайла`;
const SKD_TEMPLATE = 'Отчеты.Запасы.Макет.ОсновнаяСхемаКомпоновкиДанных';
const SUBSYSTEM = 'Подсистема.Продажи';
const ROLE = 'Роли.Администратор';

export type McpAuditGroup = 'direct' | 'add' | 'debug';
export type McpAuditBranch = 'success' | 'error' | 'decision';
export type McpAuditHarnessKind = 'cf' | 'cfe' | 'add' | 'repository' | 'debug';

export type ToolHandler = (args: Record<string, unknown>, extra?: { readonly signal?: AbortSignal }) => unknown;

export interface RegisteredToolEntry {
  readonly name: string;
  readonly handler: ToolHandler;
}

export interface AuditToolServer {
  readonly tools: Map<string, RegisteredToolEntry>;
  registerTool: (
    name: string,
    config: unknown,
    handler: ToolHandler,
  ) => void;
}

export function createAuditToolServer(): AuditToolServer {
  const tools = new Map<string, RegisteredToolEntry>();
  return {
    tools,
    registerTool: (name, _config, handler) => {
      tools.set(name, { name, handler });
    },
  };
}

export interface McpAuditResult {
  readonly result: CallToolResult;
  readonly text: string;
}

export interface McpAuditContext {
  readonly root: string;
  readonly workspaceRoot: string;
  readonly cfRoot: string;
  readonly cfeRoot: string;
  readonly services: CommandServices;
  readonly treeProvider: MetadataTreeProvider;
  readonly toolNames: ReadonlySet<string>;
  call(tool: string, args?: Record<string, unknown>): Promise<McpAuditResult>;
  debugControls?: DebugAuditControls;
  repositoryControls?: RepositoryAuditControls;
}

export interface DebugAuditControls {
  accessAllowed: boolean;
  trusted: boolean;
  sourceChanged: boolean;
  handoffLimit: boolean;
  readonly terminated: vscode.EventEmitter<vscode.DebugSession>;
  readonly logs: string[];
  currentSession(): vscode.DebugSession | undefined;
  emitProtocol(name: string, body?: unknown): void;
  disposeService(): Promise<void>;
}

export interface RepositoryAuditControls {
  readonly workspaceRoot: string;
  readonly configRoot: string;
  readonly calls: { readonly command: string; readonly flags: readonly string[]; readonly objects: string }[];
  cliStatus: 'done' | 'failed';
  sync: boolean;
  prepareConflict(): void;
  lockOwn(canonical: string): void;
  dispose(): void;
}

export interface McpToolScenario {
  readonly name: string;
  readonly branch: McpAuditBranch;
  readonly run: (ctx: McpAuditContext) => Promise<void>;
  /** На Windows сценарий штатно пропускается (нет POSIX-заглушки Конфигуратора). */
  readonly skipOnWindows?: boolean;
}

export interface McpToolAudit {
  readonly tool: string;
  readonly group: McpAuditGroup;
  readonly harness: McpAuditHarnessKind;
  readonly scenarios: readonly McpToolScenario[];
}

// ─── Общие проверки результата инструмента ────────────────────────────────

export function resultText(result: CallToolResult): string {
  const part = result.content[0];
  assert.ok(part, 'результат инструмента без content');
  assert.strictEqual(part.type, 'text', `ожидался text-content, получено ${part.type}`);
  return part.text;
}

export function parseResultJson(result: CallToolResult): unknown {
  return JSON.parse(resultText(result)) as unknown;
}

export function expectToolSuccess(result: CallToolResult, label: string): unknown {
  assert.notStrictEqual(result.isError, true, `${label}: неожиданная ошибка инструмента: ${resultText(result)}`);
  return parseResultJson(result);
}

export function expectToolError(result: CallToolResult, label: string): string {
  assert.strictEqual(result.isError, true, `${label}: ожидалась ошибка инструмента, получено: ${resultText(result)}`);
  return resultText(result);
}

export function expectDecision(result: CallToolResult, label: string): Record<string, unknown> {
  const data = expectToolSuccess(result, label) as Record<string, unknown>;
  assert.strictEqual(data.outcome, 'decision-required', `${label}: ожидался decision-required, получено ${JSON.stringify(data)}`);
  assert.ok(data.decision && typeof data.decision === 'object', `${label}: нет объекта decision`);
  return data;
}

// ─── Сбор каталога зарегистрированных инструментов ─────────────────────────

/**
 * Настоящий `V8McpServer.registerTools` на мок-транспорте. Для сбора имён
 * достаточно минимальных сервисов: тела инструментов при регистрации не
 * вызываются. Без debug-контроллера возвращает 76 прямых + 12 add-tools.
 */
export function collectRegisteredToolNames(): { readonly direct: string[]; readonly add: string[]; readonly debug: string[] } {
  const noop = (): never => {
    throw new Error('Стаб сервиса не должен вызываться при регистрации MCP-инструментов');
  };
  const tree = {
    getAutomationRoots: () => [],
    getEntries: () => [],
    refreshCacheForFiles: () => false,
    refresh: () => undefined,
  };
  const services = {
    treeProvider: tree,
    workspaceFolder: { uri: vscode.Uri.file(path.join(os.tmpdir(), 'onecdev-audit-register')), name: 'audit', index: 0 },
    metadataXmlCreator: new MetadataXmlCreator(),
    metadataXmlRemover: new MetadataXmlRemover(),
    configurationInfoService: { read: noop },
    configurationScaffoldService: new ConfigurationScaffoldService(),
    configurationValidationService: { validate: noop },
    metadataInfoService: { read: noop },
    metadataValidationService: { validate: noop },
    subsystemToolsService: { info: noop, validate: noop, compile: noop },
    subsystemXmlService: new SubsystemXmlService(),
    commandInterfaceService: { edit: noop, validate: noop },
    mxlTemplateService: new MxlTemplateService(),
    dataCompositionSchemaService: new DataCompositionSchemaService(),
    externalObjectService: new ExternalObjectService(),
    formToolsService: new FormToolsService(),
    cfeBorrowService: new CfeBorrowService(),
    cfeDiffService: new CfeDiffService(),
    cfePatchMethodService: new CfePatchMethodService(),
    roleRightsService: new RoleRightsService(),
    reloadEntries: () => undefined,
    propertiesViewProvider: { handleMetadataRemoved: () => undefined },
    subsystemEditorViewProvider: { handleMetadataRemoved: () => undefined },
    outputChannel: { appendLine: () => undefined },
    supportService: undefined,
    repositoryService: {
      isEditRestricted: () => false,
      resolveTargetByConfigRoot: () => null,
      resolveTargetByXmlPath: () => null,
      isMetadataEditRestricted: () => false,
      isConnected: () => false,
      resolveFullName: () => null,
    },
    projectSecretStorage: { getDbPassword: () => Promise.resolve(undefined) },
    projectEnvironmentService: {},
    repositoryConnectionViewProvider: {},
    repositoryCommitViewProvider: {},
    repositoryHistoryService: { query: () => Promise.resolve({ kind: 'disconnected' }) },
    repositoryHistoryViewProvider: {},
    bslAnalyzerConfigService: {},
    projectEnvironmentViewProvider: {},
    standaloneServerService: {},
    standaloneServerViewProvider: {},
    queryBuilderViewProvider: {},
    aiSkillsInstaller: {},
    refreshChangedConfigurationState: () => undefined,
    markChangedConfigurationByFiles: () => undefined,
    getChangedConfigurations: () => [],
    scanUnloadedChanges: () => { throw new Error('Сканирование изменений не используется'); },
    markConfigurationsClean: () => undefined,
    suppressConfigurationReloadForFiles: () => undefined,
    revealTreeNode: () => Promise.resolve(false),
    setTreeMessage: () => undefined,
    setTreeProcessingState: () => undefined,
    refreshActionsView: () => undefined,
    configurationOperationGuard: new ConfigurationOperationGuard(),
  } as unknown as McpCommandServices;

  const serverTools = createAuditToolServer();
  const server = new V8McpServer(
    services,
    new ConfigurationXmlEditor(),
    path.join(os.tmpdir(), 'onecdev-audit-register'),
    '0.0.0-audit',
  );
  (server as unknown as { registerTools(transport: unknown): void }).registerTools(serverTools);

  const addTools = createAuditToolServer();
  const addPaths = {
    getWorkspaceOverview: () => ({ mainConfigurations: [], extensions: [] }),
    resolveNode: noop,
  };
  const addMutations = { addMetadata: noop };
  registerAllAddTools(addTools as never, {
    paths: addPaths as never,
    mutations: addMutations as never,
    properties: new McpPropertyService(new ConfigurationXmlEditor()),
    afterMutation: () => undefined,
    wrapAsync: async (fn) => ({ content: [{ type: 'text', text: JSON.stringify(await fn()) }] }),
  });

  const debugTools = createAuditToolServer();
  const debugOperations = new Proxy({}, {
    get: () => () => undefined,
  }) as unknown as DebugToolOperations;
  registerDebugTools(debugTools as never, debugOperations);

  const addNames = new Set(addTools.tools.keys());
  const direct = [...serverTools.tools.keys()].filter((name) => !addNames.has(name)).sort();
  const add = [...addTools.tools.keys()].sort();
  const debug = [...debugTools.tools.keys()].sort();
  return { direct, add, debug };
}

/**
 * Возвращает имена зарегистрированных инструментов без сценария в матрице.
 * Вынесено в чистую функцию, чтобы тест мог доказать срабатывание на
 * синтетическом «новом» инструменте, не добавляя его в production-код.
 */
export function findUncoveredTools(
  registered: readonly string[],
  matrix: readonly Pick<McpToolAudit, 'tool' | 'scenarios'>[],
): string[] {
  const covered = new Set(matrix.filter((item) => item.scenarios.length > 0).map((item) => item.tool));
  return [...registered].filter((name) => !covered.has(name)).sort();
}

export function findStaleMatrixTools(
  registered: readonly string[],
  matrix: readonly Pick<McpToolAudit, 'tool'>[],
): string[] {
  const known = new Set(registered);
  return [...new Set(matrix.map((item) => item.tool))].filter((name) => !known.has(name)).sort();
}

// ─── Сервисы и базовый CF-стенд ────────────────────────────────────────────

interface AuditFixtures {
  readonly root: string;
  readonly workspaceRoot: string;
  readonly cfRoot: string;
  readonly cfeRoot: string;
  readonly treeProvider: MetadataTreeProvider;
  readonly services: CommandServices;
  readonly storage: ProjectSecretStorage;
  readonly logs: string[];
}

function createAuditFixtures(options: {
  readonly fixture?: 'debug';
  readonly includeCfeInTree?: boolean;
  readonly includeCfeTreeOnly?: boolean;
} = {}): AuditFixtures {
  const root = createTempDir('onecdev-mcp-audit-');
  const workspaceRoot = path.join(root, 'workspace');
  const cfRoot = path.join(workspaceRoot, 'src', 'cf');
  const cfeRoot = path.join(workspaceRoot, 'src', 'cfe', 'EVOLC');
  fs.mkdirSync(path.dirname(cfRoot), { recursive: true });
  if (options.fixture === 'debug') {
    fs.cpSync(DEBUG_PROBE, cfRoot, { recursive: true });
  } else {
    fs.cpSync(EXAMPLE_CF_220, cfRoot, { recursive: true });
  }
  if (options.fixture !== 'debug') {
    fs.mkdirSync(path.dirname(cfeRoot), { recursive: true });
    fs.cpSync(EXAMPLE_CFE_EVOLC, cfeRoot, { recursive: true });
  }
  const entries = options.includeCfeTreeOnly
    ? [{ rootPath: cfeRoot, kind: 'cfe' as const }]
    : options.includeCfeInTree
      ? [{ rootPath: cfRoot, kind: 'cf' as const }, { rootPath: cfeRoot, kind: 'cfe' as const }]
      : [{ rootPath: cfRoot, kind: 'cf' as const }];
  const treeProvider = new MetadataTreeProvider(entries, vscode.Uri.file(workspaceRoot), path.join(root, 'tree-cache'));
  const storage = createTestProjectSecretStorage(workspaceRoot);
  const logs: string[] = [];
  const repositoryService = new RepositoryService(workspaceRoot, storage);
  const services = {
    treeProvider,
    workspaceFolder: { uri: vscode.Uri.file(workspaceRoot), name: 'audit', index: 0 },
    metadataXmlCreator: new MetadataXmlCreator(),
    metadataXmlRemover: new MetadataXmlRemover(),
    configurationInfoService: new ConfigurationInfoService(),
    configurationScaffoldService: new ConfigurationScaffoldService(),
    configurationValidationService: new ConfigurationValidationService(),
    metadataInfoService: new MetadataInfoService(),
    metadataValidationService: new MetadataValidationService(),
    subsystemToolsService: new SubsystemToolsService(),
    subsystemXmlService: new SubsystemXmlService(),
    commandInterfaceService: new CommandInterfaceService(),
    mxlTemplateService: new MxlTemplateService(),
    dataCompositionSchemaService: new DataCompositionSchemaService(),
    externalObjectService: new ExternalObjectService(),
    formToolsService: new FormToolsService(),
    cfeBorrowService: new CfeBorrowService(),
    cfeDiffService: new CfeDiffService(),
    cfePatchMethodService: new CfePatchMethodService(),
    roleRightsService: new RoleRightsService(),
    reloadEntries: () => {
      treeProvider.refresh();
    },
    propertiesViewProvider: { handleMetadataRemoved: () => undefined },
    subsystemEditorViewProvider: { handleMetadataRemoved: () => undefined },
    outputChannel: { appendLine: (line: string) => { logs.push(line); } } as unknown as vscode.OutputChannel,
    supportService: undefined,
    repositoryService,
    projectSecretStorage: storage,
    projectEnvironmentService: new ProjectEnvironmentService(workspaceRoot, storage),
    repositoryConnectionViewProvider: {} as never,
    repositoryCommitViewProvider: {} as never,
    repositoryHistoryService: {
      query: () => Promise.resolve({
        kind: 'ok',
        history: { versions: [], pending: [] },
      }),
    } as unknown as RepositoryHistoryService,
    repositoryHistoryViewProvider: {} as never,
    bslAnalyzerConfigService: {} as never,
    projectEnvironmentViewProvider: {} as never,
    standaloneServerService: {
      refreshHealth: () => Promise.resolve({ configured: false, state: 'stopped' }),
      stop: () => Promise.resolve(),
      start: () => Promise.resolve(),
    } as never,
    standaloneServerViewProvider: {} as never,
    queryBuilderViewProvider: {} as never,
    aiSkillsInstaller: {} as never,
    refreshChangedConfigurationState: () => undefined,
    markChangedConfigurationByFiles: () => undefined,
    getChangedConfigurations: () => [],
    scanUnloadedChanges: () => [],
    markConfigurationsClean: () => undefined,
    suppressConfigurationReloadForFiles: () => undefined,
    revealTreeNode: () => Promise.resolve(false),
    setTreeMessage: () => undefined,
    setTreeProcessingState: () => undefined,
    refreshActionsView: () => undefined,
    configurationOperationGuard: new ConfigurationOperationGuard(),
  } as unknown as CommandServices;
  return { root, workspaceRoot, cfRoot, cfeRoot, treeProvider, services, storage, logs };
}

function createHarnessFromFixtures(
  fixtures: AuditFixtures,
  options: {
    readonly debugController?: ConstructorParameters<typeof V8McpServer>[4];
    readonly debugControls?: DebugAuditControls;
    readonly repositoryControls?: RepositoryAuditControls;
  } = {},
): McpAuditContext {
  const server = new V8McpServer(
    fixtures.services,
    new ConfigurationXmlEditor(),
    fixtures.workspaceRoot,
    '0.0.0-audit',
    options.debugController,
  );
  const auditServer = createAuditToolServer();
  (server as unknown as { registerTools(transport: unknown): void }).registerTools(auditServer);
  const toolNames = new Set(auditServer.tools.keys());
  const signal = new AbortController().signal;
  return {
    root: fixtures.root,
    workspaceRoot: fixtures.workspaceRoot,
    cfRoot: fixtures.cfRoot,
    cfeRoot: fixtures.cfeRoot,
    services: fixtures.services,
    treeProvider: fixtures.treeProvider,
    toolNames,
    debugControls: options.debugControls,
    repositoryControls: options.repositoryControls,
    async call(tool, args = {}) {
      const registered = auditServer.tools.get(tool);
      if (!registered) {
        throw new Error(`MCP-инструмент ${tool} не зарегистрирован`);
      }
      try {
        const result = await Promise.resolve(registered.handler(args, { signal }));
        if (!result || typeof result !== 'object' || !('content' in result)) {
          throw new Error(`Инструмент ${tool} вернул не CallToolResult: ${JSON.stringify(result)}`);
        }
        const typed = result as CallToolResult;
        return { result: typed, text: resultText(typed) };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const failure: CallToolResult = { isError: true, content: [{ type: 'text', text: message }] };
        return { result: failure, text: message };
      }
    },
  };
}

export function createCfAuditHarness(): McpAuditContext {
  return createHarnessFromFixtures(createAuditFixtures());
}

export function createCfeAuditHarness(): McpAuditContext {
  return createHarnessFromFixtures(createAuditFixtures({ includeCfeInTree: true }));
}

export function disposeCfAuditHarness(ctx: McpAuditContext): void {
  ctx.treeProvider.dispose();
  removeTempDir(ctx.root);
}

// ─── Add-tools стенд (12 инструментов McpAddToolsRegistration) ─────────────

const addToolNodes = new Map<string, MetadataNode>();

function createAddAuditFixtures(): AuditFixtures & { readonly nodes: Map<string, MetadataNode> } {
  const root = createTempDir('onecdev-mcp-audit-add-');
  const workspaceRoot = root;
  const cfRoot = path.join(root, 'cf');
  const cfeRoot = path.join(root, 'cfe');
  fs.mkdirSync(cfRoot, { recursive: true });
  fs.mkdirSync(cfeRoot, { recursive: true });
  new ConfigurationScaffoldService().createConfiguration({ name: 'АудитДобавления', outputDir: cfRoot });
  const creator = new MetadataXmlCreator();
  const createRoot = (kind: Parameters<MetadataXmlCreator['addRootObject']>[0]['kind'], name: string, canonical: string): MetadataNode => {
    const result = creator.addRootObject({ configRoot: cfRoot, kind, name });
    assert.ok(result.success, `подготовка ${kind}.${name}: ${result.errors.join('; ')}`);
    const xmlPath = result.changedFiles.find((file) => file.endsWith(`${name}.xml`) && !file.endsWith('Configuration.xml'));
    assert.ok(xmlPath, `не найден XML ${canonical}`);
    const node = new MetadataNode({ label: name, nodeKind: kind, xmlPath }, vscode.TreeItemCollapsibleState.None);
    addToolNodes.set(canonical, node);
    return node;
  };
  const catalog = createRoot('Catalog', 'АудитСправочник', 'Справочники.АудитСправочник');
  const ts = creator.addChildElement({
    ownerObjectXmlPath: catalog.xmlPath ?? '',
    childTag: 'TabularSection',
    name: 'ТЧАудита',
  });
  assert.ok(ts.success, `подготовка ТЧ: ${ts.errors.join('; ')}`);
  addToolNodes.set(
    'Справочники.АудитСправочник.ТабличнаяЧасть.ТЧАудита',
    new MetadataNode({
      label: 'ТЧАудита',
      nodeKind: 'TabularSection',
      xmlPath: catalog.xmlPath,
      metaContext: { rootMetaKind: 'Catalog', ownerObjectXmlPath: catalog.xmlPath ?? '', tabularSectionName: 'ТЧАудита' },
    }, vscode.TreeItemCollapsibleState.Collapsed),
  );
  createRoot('Task', 'АудитЗадача', 'Задачи.АудитЗадача');
  createRoot('InformationRegister', 'АудитРегистр', 'РегистрыСведений.АудитРегистр');
  createRoot('Enum', 'АудитПеречисление', 'Перечисления.АудитПеречисление');
  const http = createRoot('HTTPService', 'АудитСервис', 'HTTPСервисы.АудитСервис');
  const urlTemplate = creator.addChildElement({
    ownerObjectXmlPath: http.xmlPath ?? '',
    childTag: 'URLTemplate',
    name: 'АудитШаблон',
  });
  assert.ok(urlTemplate.success, `подготовка URL-шаблона: ${urlTemplate.errors.join('; ')}`);
  addToolNodes.set(
    'HTTPСервисы.АудитСервис.URLШаблон.АудитШаблон',
    new MetadataNode({
      label: 'АудитШаблон',
      nodeKind: 'URLTemplate',
      xmlPath: http.xmlPath,
      metaContext: { rootMetaKind: 'HTTPService', ownerObjectXmlPath: http.xmlPath ?? '', urlTemplateName: 'АудитШаблон' },
    }, vscode.TreeItemCollapsibleState.Collapsed),
  );

  const treeProvider = new MetadataTreeProvider(
    [{ rootPath: cfRoot, kind: 'cf' }],
    vscode.Uri.file(workspaceRoot),
    path.join(root, 'tree-cache'),
  );
  const storage = createTestProjectSecretStorage(workspaceRoot);
  const logs: string[] = [];
  const services = {
    treeProvider,
    workspaceFolder: { uri: vscode.Uri.file(workspaceRoot), name: 'audit-add', index: 0 },
    outputChannel: { appendLine: (line: string) => { logs.push(line); } } as unknown as vscode.OutputChannel,
    projectSecretStorage: storage,
    configurationOperationGuard: new ConfigurationOperationGuard(),
  } as unknown as CommandServices;
  return {
    root,
    workspaceRoot,
    cfRoot,
    cfeRoot,
    treeProvider,
    services,
    storage,
    logs,
    nodes: addToolNodes,
  };
}

export function createAddAuditHarness(): McpAuditContext {
  const fixtures = createAddAuditFixtures();
  const tools = createAuditToolServer();
  const paths = {
    getWorkspaceOverview: () => ({
      mainConfigurations: [{
        configuration: 'АудитДобавления',
        rootPath: fixtures.cfRoot,
        configXmlPath: path.join(fixtures.cfRoot, 'Configuration.xml'),
        kind: 'cf',
        name: 'АудитДобавления',
        synonym: '',
        version: '',
        namePrefix: '',
        objectCounts: [],
      }],
      extensions: [],
    }),
    resolveNode: (canonical: string) => {
      const node = fixtures.nodes.get(canonical);
      if (!node) {
        throw new Error(`Метаданные по пути "${canonical}" не найдены.`);
      }
      return node;
    },
  };
  const creator = new MetadataXmlCreator();
  const mutations = {
    addMetadata: (input: {
      readonly target: {
        readonly kind: 'root' | 'child';
        readonly configRoot?: string;
        readonly targetKind?: MetadataNode['nodeKind'];
        readonly ownerObjectXmlPath?: string;
        readonly childTag?: string;
        readonly tabularSectionName?: string;
        readonly urlTemplateName?: string;
      };
      readonly name: string;
      readonly templateType?: 'SpreadsheetDocument' | 'TextDocument' | 'HTMLDocument' | 'BinaryData'
        | 'DataCompositionSchema' | 'DataCompositionAppearanceTemplate' | 'GraphicalSchema' | 'AddIn';
    }) => {
      const result = input.target.kind === 'root'
        ? creator.addRootObject({
          configRoot: input.target.configRoot ?? '',
          kind: input.target.targetKind ?? 'Catalog',
          name: input.name,
          templateType: input.templateType,
        })
        : creator.addChildElement({
          ownerObjectXmlPath: input.target.ownerObjectXmlPath ?? '',
          childTag: (input.target.childTag ?? 'Attribute') as never,
          name: input.name,
          templateType: input.templateType,
          tabularSectionName: input.target.tabularSectionName,
          urlTemplateName: input.target.urlTemplateName,
        });
      return Promise.resolve({
        success: result.success,
        message: result.success ? 'ok' : result.errors.join('; '),
        changedFiles: result.changedFiles,
        warnings: result.warnings,
        errors: result.errors,
      });
    },
  };
  registerAllAddTools(tools as never, {
    paths: paths as never,
    mutations: mutations as never,
    properties: new McpPropertyService(new ConfigurationXmlEditor()),
    afterMutation: () => undefined,
    wrapAsync: async (fn) => {
      try {
        const value = await fn();
        return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { isError: true, content: [{ type: 'text', text: message }] };
      }
    },
  });
  const signal = new AbortController().signal;
  return {
    root: fixtures.root,
    workspaceRoot: fixtures.workspaceRoot,
    cfRoot: fixtures.cfRoot,
    cfeRoot: fixtures.cfeRoot,
    services: fixtures.services,
    treeProvider: fixtures.treeProvider,
    toolNames: new Set(tools.tools.keys()),
    async call(tool, args = {}) {
      const registered = tools.tools.get(tool);
      if (!registered) {
        throw new Error(`MCP-инструмент ${tool} не зарегистрирован`);
      }
      const raw = await Promise.resolve(registered.handler(args, { signal }));
      const result = raw as CallToolResult;
      return { result, text: resultText(result) };
    },
  };
}

// ─── Debug-стенд ───────────────────────────────────────────────────────────

export function createDebugAuditHarness(options: { readonly accessAllowed?: boolean } = {}): McpAuditContext {
  const fixtures = createAuditFixtures({ fixture: 'debug' });
  const db = path.join(fixtures.workspaceRoot, 'db');
  fs.mkdirSync(db, { recursive: true });
  const versionRoot = path.join(fixtures.root, '8.3.27.2342');
  const bin = process.platform === 'win32' ? path.join(versionRoot, 'bin') : versionRoot;
  const suffix = process.platform === 'win32' ? '.exe' : '';
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ['1cv8', '1cv8c', 'dbgs']) {
    fs.writeFileSync(path.join(bin, name + suffix), '', { mode: 0o700 });
  }
  fs.writeFileSync(path.join(fixtures.workspaceRoot, 'env.json'), JSON.stringify({
    default: { '--ibconnection': `/F${db}`, '--path': path.join(bin, `1cv8${suffix}`) },
  }), 'utf-8');

  const events = new vscode.EventEmitter<DebugProtocolObservation>();
  const terminated = new vscode.EventEmitter<vscode.DebugSession>();
  let current: vscode.DebugSession | undefined;
  let seq = 0;
  let starts = 0;
  let optionsRef: DebugStartOptions = {};
  const logs = fixtures.logs;
  const requireCurrentSession = (): vscode.DebugSession => {
    if (!current) {
      throw new Error('Сеанс отладки ещё не запущен');
    }
    return current;
  };
  const makeSession = (id: string): vscode.DebugSession => ({
    id,
    customRequest: async (command: string, args?: Record<string, unknown>) => {
      await Promise.resolve();
      if (command === 'threads') {
        return { threads: [{ id: 1, name: 'Поток' }] };
      }
      if (command === 'stackTrace') {
        return {
          stackFrames: [{
            id: 10, name: 'Метод', line: 5, column: 1,
            source: { path: path.join(fixtures.cfRoot, 'CommonModules', 'Проверка', 'Ext', 'Module.bsl') },
          }],
        };
      }
      if (command === 'scopes') {
        return { scopes: [{ name: 'Локальные', expensive: false, variablesReference: 3 }] };
      }
      if (command === 'variables') {
        return {
          variables: [
            { name: 'Result', value: '42', type: 'Число', variablesReference: 4 },
            { name: 'Пароль', value: 'hidden', variablesReference: 5 },
          ],
        };
      }
      const requestSeq = ++seq;
      if (!optionsRef.onRequest?.({ type: 'request', command, seq: requestSeq, arguments: args })) {
        throw new Error('Rejected');
      }
      if (command === 'next' || command === 'stepIn' || command === 'stepOut') {
        events.fire({ session: requireCurrentSession(), direction: 'response', message: { type: 'event', event: 'stopped', body: { reason: 'step', threadId: 1 } } });
      }
      events.fire({ session: requireCurrentSession(), direction: 'response', message: { type: 'response', request_seq: requestSeq, success: true, command } });
      return {};
    },
  } as unknown as vscode.DebugSession);

  const debugController = {
    onDidProtocolMessage: events.event,
    start: (startOptions?: DebugStartOptions) => {
      optionsRef = startOptions ?? {};
      current = makeSession(String(++starts));
      optionsRef.onSession?.(current);
      return Promise.resolve(current);
    },
    stop: () => {
      events.fire({ session: requireCurrentSession(), direction: 'response', message: { type: 'event', event: 'terminated', body: {} } });
      return Promise.resolve();
    },
    hasSourceChanged: () => controls.sourceChanged,
    getManualSession: () => undefined,
    handoff: {
      register: () => ({
        request: () => {
          if (controls.handoffLimit) {
            throw new DebugHandoffError('HANDOFF_LIMIT', 'Достигнут предел ожидающих заявок на передачу отладки');
          }
          return { code: 'TEST2345', expiresInSeconds: 300 };
        },
        release: () => undefined,
        dispose: () => undefined,
      }),
    },
  };

  const controls: DebugAuditControls = {
    accessAllowed: options.accessAllowed ?? false,
    trusted: true,
    sourceChanged: false,
    handoffLimit: false,
    terminated,
    logs,
    currentSession: () => current,
    emitProtocol(name: string, body: unknown = {}) {
      events.fire({
        session: requireCurrentSession(),
        direction: 'response',
        message: { type: 'event', event: name, body },
      });
    },
    disposeService: () => debugService.dispose(),
  };

  const debugService = new McpDebugService(
    debugController,
    fixtures.services,
    new McpMetadataPathService(fixtures.treeProvider),
    {
      adapter: () => ({ available: true, custom: false, managed: true, installedVersion: '0.4.1', offlineImportRequired: false }),
      isVariableAccessAllowed: () => controls.accessAllowed,
      isTrusted: () => controls.trusted,
      onTerminate: terminated.event,
    },
  );
  const auditServer = createAuditToolServer();
  registerDebugTools(auditServer as never, debugService);
  const signal = new AbortController().signal;
  return {
    root: fixtures.root,
    workspaceRoot: fixtures.workspaceRoot,
    cfRoot: fixtures.cfRoot,
    cfeRoot: fixtures.cfeRoot,
    services: fixtures.services,
    treeProvider: fixtures.treeProvider,
    toolNames: new Set(auditServer.tools.keys()),
    debugControls: controls,
    async call(tool, args = {}) {
      const registered = auditServer.tools.get(tool);
      if (!registered) {
        throw new Error(`MCP-инструмент ${tool} не зарегистрирован`);
      }
      const raw = await Promise.resolve(registered.handler(args, { signal }));
      const result = raw as CallToolResult;
      return { result, text: resultText(result) };
    },
  };
}

export async function disposeDebugAuditHarness(ctx: McpAuditContext): Promise<void> {
  try {
    await ctx.debugControls?.disposeService();
  } finally {
    ctx.debugControls?.terminated.dispose();
    disposeCfAuditHarness(ctx);
  }
}

// ─── Repository-стенд ──────────────────────────────────────────────────────

export async function createRepositoryAuditHarness(): Promise<McpAuditContext> {
  const workspace = await createLockWorkspace({
    repoPath: lockFixturePath('8.5.1'),
    repoUser: 'Admin',
    repoPassword: '',
  });
  workspace.service.setConnected(workspace.target, true);
  const { configRoot, workspaceRoot, service, target } = workspace;
  const uri = vscode.Uri.file(workspaceRoot);
  const treeProvider = new MetadataTreeProvider(
    [{ rootPath: configRoot, kind: 'cf' }],
    uri,
    path.join(workspaceRoot, 'audit-tree-cache'),
  );
  const logs: string[] = [];
  const services = {
    repositoryService: service,
    treeProvider,
    configurationOperationGuard: new ConfigurationOperationGuard(),
    workspaceFolder: { uri, index: 0, name: 'audit-repository' },
    outputChannel: { appendLine: (line: string) => { logs.push(line); } } as unknown as vscode.OutputChannel,
    projectSecretStorage: serviceStorages(workspaceRoot),
    repositoryHistoryService: {
      query: () => Promise.resolve({
        kind: 'ok',
        history: { versions: [], pending: [] },
      }),
    },
    suppressConfigurationReloadForFiles: () => undefined,
    markChangedConfigurationByFiles: () => undefined,
    refreshActionsView: () => undefined,
    reloadEntries: () => Promise.resolve(),
    getChangedConfigurations: () => [],
    supportService: undefined,
  } as unknown as CommandServices;
  const paths = new McpMetadataPathService(treeProvider);
  const registration = {
    services,
    xmlEditor: new ConfigurationXmlEditor(),
    paths,
    properties: {},
    mutations: {},
    gate: new McpMutationGate(services),
  } as unknown as McpRegistrationDeps;

  const calls: { readonly command: string; readonly flags: readonly string[]; readonly objects: string }[] = [];
  const dump = createPartialDumpFixture(EXAMPLE_CF_220, target.displayName);
  const controls: RepositoryAuditControls = {
    workspaceRoot,
    configRoot,
    calls,
    cliStatus: 'done',
    sync: false,
    prepareConflict() {
      controls.sync = true;
      const ownerRel = 'Catalogs/Контрагенты.xml';
      const file = path.join(configRoot, ownerRel);
      const original = fs.readFileSync(file, 'utf-8');
      fs.writeFileSync(file, `${original}\n`, 'utf-8');
      saveHashCache(workspaceRoot, {
        schemaVersion: 1,
        scopeKey: buildScopeKey('cf', configRoot, ''),
        generatedAt: '',
        files: { [ownerRel]: 'хеш предыдущей версии' },
      });
    },
    lockOwn(canonical) {
      const fullName = canonical === CATALOG ? 'Справочник.Контрагенты' : canonical;
      service.lockState.applyLock(target, { anchor: fullName, members: [fullName] });
    },
    dispose() {
      dump.disposeAll();
      treeProvider.dispose();
      workspace.dispose();
    },
  };
  const flow = {
    ...DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
    runRepositoryCli: ({
      command,
      extraArgs,
    }: {
      readonly command: string;
      readonly extraArgs: readonly string[];
    }) => {
      const objectsIndex = extraArgs.indexOf('-ObjectsFile');
      const objectsFile = extraArgs[objectsIndex + 1] ?? '';
      const objects = fs.existsSync(objectsFile) ? fs.readFileSync(objectsFile, 'utf-8') : '';
      calls.push({ command, flags: [...extraArgs], objects });
      if (controls.cliStatus === 'failed') {
        return Promise.resolve({ status: 'failed' as const, message: 'объект изменён в базе' });
      }
      return Promise.resolve({ status: 'done' as const });
    },
    dumpToTemp: (repositoryTarget: typeof target, request: Parameters<typeof dump.dumpToTemp>[1], deps: Parameters<typeof dump.dumpToTemp>[2]) =>
      dump.dumpToTemp(repositoryTarget, request, deps),
    openDiffs: () => Promise.resolve(),
    getDirtyFilePaths: () => [],
    isFileSyncEnabled: () => controls.sync,
    notifyBusy: () => undefined,
    notifyInfo: () => undefined,
    notifyWarning: () => undefined,
    notifyError: () => undefined,
  };
  const auditServer = createAuditToolServer();
  registerRepositoryTools(auditServer as never, registration);
  registerRepositoryOperations(auditServer as never, registration, { flow });
  const signal = new AbortController().signal;
  return {
    root: workspaceRoot,
    workspaceRoot,
    cfRoot: configRoot,
    cfeRoot: configRoot,
    services,
    treeProvider,
    toolNames: new Set(auditServer.tools.keys()),
    repositoryControls: controls,
    async call(tool, args = {}) {
      const registered = auditServer.tools.get(tool);
      if (!registered) {
        throw new Error(`MCP-инструмент ${tool} не зарегистрирован`);
      }
      const raw = await Promise.resolve(registered.handler(args, { signal }));
      const result = raw as CallToolResult;
      return { result, text: resultText(result) };
    },
  };
}

function serviceStorages(workspaceRoot: string): ProjectSecretStorage {
  return createTestProjectSecretStorage(workspaceRoot);
}

export function disposeRepositoryAuditHarness(ctx: McpAuditContext): void {
  ctx.repositoryControls?.dispose();
}

// ─── Матрица сценариев ─────────────────────────────────────────────────────

const success = (name: string, run: (ctx: McpAuditContext) => Promise<void>): McpToolScenario => ({ name, branch: 'success', run });
const error = (name: string, run: (ctx: McpAuditContext) => Promise<void>, skipOnWindows = false): McpToolScenario => ({
  name, branch: 'error', run, ...(skipOnWindows ? { skipOnWindows: true } : {}),
});
const decision = (name: string, run: (ctx: McpAuditContext) => Promise<void>): McpToolScenario => ({
  name, branch: 'decision', run,
});

async function callOk(ctx: McpAuditContext, tool: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const { result } = await ctx.call(tool, args);
  return expectToolSuccess(result, tool);
}

async function callError(ctx: McpAuditContext, tool: string, args: Record<string, unknown> = {}): Promise<void> {
  const { result } = await ctx.call(tool, args);
  expectToolError(result, tool);
}

// Явный перечень корневых add-tools: после #352 все корни добавляются через
// один onecdev_add_metadata с обязательным kind. Не выводится из ROOT_ADD_KINDS,
// чтобы потеря регистрации корневого tool проваливала полноту матрицы.
const ADD_ROOT_TOOL_NAMES = [
  'onecdev_add_metadata',
] as const;

const ADD_CHILD_TOOL_NAMES = [
  'onecdev_add_attribute',
  'onecdev_add_addressing_attribute',
  'onecdev_add_tabular_section',
  'onecdev_add_command',
  'onecdev_add_template',
  'onecdev_add_dimension',
  'onecdev_add_resource',
  'onecdev_add_enum_value',
  'onecdev_add_column',
  'onecdev_add_url_template',
  'onecdev_add_method',
] as const;

const addScenarioObjects = new Map<string, McpToolAudit>();

addScenarioObjects.set('onecdev_add_metadata', {
  tool: 'onecdev_add_metadata',
  group: 'add',
  harness: 'add',
  scenarios: [
    success('add_metadata: добавляет корневой справочник', async (ctx) => {
      const data = await callOk(ctx, 'onecdev_add_metadata', {
        kind: 'Справочник',
        name: 'АудитОбъект01',
      }) as { success?: boolean; changedFiles?: string[] };
      assert.strictEqual(data.success, true, 'add_metadata(Справочник): success=false');
      assert.ok((data.changedFiles ?? []).length > 0, 'add_metadata(Справочник): changedFiles пуст');
    }),
    success('add_metadata: общий макет с templateType', async (ctx) => {
      const data = await callOk(ctx, 'onecdev_add_metadata', {
        kind: 'Общий макет',
        name: 'АудитОбъект02',
        templateType: 'Табличный документ',
      }) as { success?: boolean; changedFiles?: string[] };
      assert.strictEqual(data.success, true, 'add_metadata(Общий макет): success=false');
      assert.ok((data.changedFiles ?? []).length > 0, 'add_metadata(Общий макет): changedFiles пуст');
    }),
    error('add_metadata: неизвестная configuration', async (ctx) => {
      await callError(ctx, 'onecdev_add_metadata', {
        kind: 'Справочник',
        name: 'АудитОшибка',
        configuration: 'НетТакойКонфигурации',
      });
    }),
  ],
});

const addChildScenarios: Record<(typeof ADD_CHILD_TOOL_NAMES)[number], readonly McpToolScenario[]> = {
  onecdev_add_attribute: [
    success('add_attribute: реквизит справочника', async (ctx) => {
      const data = await callOk(ctx, 'onecdev_add_attribute', { path: 'Справочники.АудитСправочник', name: 'АудитРеквизит' }) as { success?: boolean };
      assert.strictEqual(data.success, true);
    }),
  ],
  onecdev_add_addressing_attribute: [
    success('add_addressing_attribute: реквизит адресации задачи', async (ctx) => {
      const data = await callOk(ctx, 'onecdev_add_addressing_attribute', { path: 'Задачи.АудитЗадача', name: 'АудитАдрес' }) as { success?: boolean };
      assert.strictEqual(data.success, true);
    }),
  ],
  onecdev_add_tabular_section: [
    success('add_tabular_section: табличная часть справочника', async (ctx) => {
      const data = await callOk(ctx, 'onecdev_add_tabular_section', { path: 'Справочники.АудитСправочник', name: 'АудитТЧ' }) as { success?: boolean };
      assert.strictEqual(data.success, true);
    }),
  ],
  onecdev_add_command: [
    success('add_command: команда справочника', async (ctx) => {
      const data = await callOk(ctx, 'onecdev_add_command', { path: 'Справочники.АудитСправочник', name: 'АудитКоманда' }) as { success?: boolean };
      assert.strictEqual(data.success, true);
    }),
  ],
  onecdev_add_template: [
    success('add_template: макет справочника', async (ctx) => {
      const data = await callOk(ctx, 'onecdev_add_template', {
        path: 'Справочники.АудитСправочник',
        name: 'АудитМакет',
        templateType: 'Табличный документ',
      }) as { success?: boolean };
      assert.strictEqual(data.success, true);
    }),
  ],
  onecdev_add_dimension: [
    success('add_dimension: измерение регистра сведений', async (ctx) => {
      const data = await callOk(ctx, 'onecdev_add_dimension', { path: 'РегистрыСведений.АудитРегистр', name: 'АудитИзмерение' }) as { success?: boolean };
      assert.strictEqual(data.success, true);
    }),
    error('add_dimension: несовместимый владелец-справочник', async (ctx) => {
      await callError(ctx, 'onecdev_add_dimension', { path: 'Справочники.АудитСправочник', name: 'ПлохоеИзмерение' });
    }),
  ],
  onecdev_add_resource: [
    success('add_resource: ресурс регистра сведений', async (ctx) => {
      const data = await callOk(ctx, 'onecdev_add_resource', { path: 'РегистрыСведений.АудитРегистр', name: 'АудитРесурс' }) as { success?: boolean };
      assert.strictEqual(data.success, true);
    }),
  ],
  onecdev_add_enum_value: [
    success('add_enum_value: значение перечисления', async (ctx) => {
      const data = await callOk(ctx, 'onecdev_add_enum_value', { path: 'Перечисления.АудитПеречисление', name: 'АудитЗначение' }) as { success?: boolean };
      assert.strictEqual(data.success, true);
    }),
  ],
  onecdev_add_column: [
    success('add_column: колонка табличной части', async (ctx) => {
      const data = await callOk(ctx, 'onecdev_add_column', {
        path: 'Справочники.АудитСправочник.ТабличнаяЧасть.ТЧАудита',
        name: 'АудитКолонка',
      }) as { success?: boolean };
      assert.strictEqual(data.success, true);
    }),
  ],
  onecdev_add_url_template: [
    success('add_url_template: URL-шаблон HTTP-сервиса', async (ctx) => {
      const data = await callOk(ctx, 'onecdev_add_url_template', { path: 'HTTPСервисы.АудитСервис', name: 'АудитМаршрут' }) as { success?: boolean };
      assert.strictEqual(data.success, true);
    }),
  ],
  onecdev_add_method: [
    success('add_method: метод URL-шаблона', async (ctx) => {
      const data = await callOk(ctx, 'onecdev_add_method', {
        path: 'HTTPСервисы.АудитСервис.URLШаблон.АудитШаблон',
        name: 'АудитМетод',
      }) as { success?: boolean };
      assert.strictEqual(data.success, true);
    }),
  ],
};

for (const tool of ADD_CHILD_TOOL_NAMES) {
  addScenarioObjects.set(tool, {
    tool,
    group: 'add',
    harness: 'add',
    scenarios: addChildScenarios[tool],
  });
}

// Явный перечень 76 прямых инструментов registerTools.
export const DIRECT_TOOL_NAMES = [
  'onecdev_workspace_overview',
  'onecdev_search_metadata',
  'onecdev_list_metadata',
  'onecdev_tree',
  'onecdev_resolve_path',
  'onecdev_list_supported_types',
  'onecdev_configuration_info',
  'onecdev_validate_configuration',
  'onecdev_metadata_info',
  'onecdev_validate_metadata',
  'onecdev_subsystem_info',
  'onecdev_validate_subsystem',
  'onecdev_mxl_info',
  'onecdev_validate_mxl',
  'onecdev_compile_mxl',
  'onecdev_decompile_mxl',
  'onecdev_skd_info',
  'onecdev_validate_skd',
  'onecdev_compile_skd',
  'onecdev_edit_skd',
  'onecdev_get_dsl_schema',
  'onecdev_add_help',
  'onecdev_create_epf',
  'onecdev_create_erf',
  'onecdev_validate_external_object',
  'onecdev_build_external_object',
  'onecdev_epf_bsp_init',
  'onecdev_epf_bsp_add_command',
  'onecdev_form_info',
  'onecdev_validate_form',
  'onecdev_add_form',
  'onecdev_remove_form',
  'onecdev_compile_form',
  'onecdev_edit_form',
  'onecdev_compile_subsystem',
  'onecdev_edit_subsystem_content',
  'onecdev_edit_command_interface',
  'onecdev_validate_command_interface',
  'onecdev_role_info',
  'onecdev_validate_role',
  'onecdev_compile_role',
  'onecdev_edit_role',
  'onecdev_list_default_roles',
  'onecdev_add_default_role',
  'onecdev_remove_default_role',
  'onecdev_set_default_roles',
  'onecdev_create_configuration',
  'onecdev_create_extension',
  'onecdev_dump_cf',
  'onecdev_load_cf',
  'onecdev_dump_all_cfe',
  'onecdev_load_all_cfe',
  'onecdev_get_properties',
  'onecdev_set_property_by_path',
  'onecdev_set_properties',
  'onecdev_list_available_types',
  'onecdev_set_type',
  'onecdev_rename_metadata',
  'onecdev_remove_metadata',
  'onecdev_cfe_borrow',
  'onecdev_cfe_patch_method',
  'onecdev_cfe_diff',
  'onecdev_execute_command',
  'onecdev_get_environment',
  'onecdev_set_environment',
  'onecdev_set_db_password',
  'onecdev_list_database_extensions',
  'onecdev_check_platform',
  'onecdev_repository_history',
  'onecdev_repository_lock',
  'onecdev_repository_unlock',
  'onecdev_repository_status',
  'onecdev_repository_update',
  'onecdev_repository_commit',
  'onecdev_list_metadata_files',
  'onecdev_read_metadata_file',
] as const;

export const DEBUG_TOOL_NAMES = [
  'onecdev_debug_capabilities',
  'onecdev_debug_start',
  'onecdev_debug_targets',
  'onecdev_debug_select_target',
  'onecdev_debug_status',
  'onecdev_debug_wait',
  'onecdev_debug_set_breakpoints',
  'onecdev_debug_threads',
  'onecdev_debug_stack',
  'onecdev_debug_scopes',
  'onecdev_debug_variables',
  'onecdev_debug_step',
  'onecdev_debug_continue',
  'onecdev_debug_stop',
] as const;

const DIRECT_TOOL_AUDITS = new Map<string, McpToolAudit>();

function directAudit(
  tool: string,
  harness: McpAuditHarnessKind,
  scenarios: readonly McpToolScenario[],
): void {
  DIRECT_TOOL_AUDITS.set(tool, { tool, group: 'direct', harness, scenarios });
}

// Навигация
directAudit('onecdev_workspace_overview', 'cf', [
  success('workspace_overview: обзор CF и CFE', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_workspace_overview') as { mainConfigurations?: unknown[]; extensions?: unknown[] };
    assert.ok(Array.isArray(data.mainConfigurations));
    assert.ok(Array.isArray(data.extensions));
  }),
]);
directAudit('onecdev_search_metadata', 'cf', [
  success('search_metadata: находит Контрагенты', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_search_metadata', { query: 'Контрагенты', configuration: CF_NAME });
    assert.ok(Array.isArray(data));
  }),
  error('search_metadata: неизвестная конфигурация', async (ctx) => {
    await callError(ctx, 'onecdev_search_metadata', { query: 'X', configuration: 'НетТакой' });
  }),
]);
directAudit('onecdev_list_metadata', 'cf', [
  success('list_metadata: справочники', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_list_metadata', { configuration: CF_NAME, kind: 'Catalog' });
    assert.ok(Array.isArray(data));
  }),
]);
directAudit('onecdev_tree', 'cf', [
  success('tree: корневые пути', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_tree', { configuration: CF_NAME, scope: 'roots' }) as { paths?: string[] };
    assert.ok(Array.isArray(data.paths));
  }),
  error('tree: неканонический configuration', async (ctx) => {
    await callError(ctx, 'onecdev_tree', { configuration: 'НетТакой' });
  }),
]);
directAudit('onecdev_resolve_path', 'cf', [
  success('resolve_path: существующий путь', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_resolve_path', { path: CATALOG }) as { exists?: boolean };
    assert.strictEqual(data.exists, true);
  }),
  error('resolve_path: legacy-форма пути', async (ctx) => {
    await callError(ctx, 'onecdev_resolve_path', { path: 'Catalog.Контрагенты' });
  }),
]);
directAudit('onecdev_list_supported_types', 'cf', [
  success('list_supported_types: реквизит метаданных', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_list_supported_types', { context: 'metadataAttribute', configuration: CF_NAME });
    assert.ok(data && typeof data === 'object');
  }),
]);

// Информация и валидация конфигурации
directAudit('onecdev_configuration_info', 'cf', [
  success('configuration_info: корень конфигурации', async (ctx) => {
    await callOk(ctx, 'onecdev_configuration_info', { path: 'Конфигурация' });
  }),
  error('configuration_info: путь не корень', async (ctx) => {
    await callError(ctx, 'onecdev_configuration_info', { path: CATALOG });
  }),
]);
directAudit('onecdev_validate_configuration', 'cf', [
  success('validate_configuration: подробная проверка', async (ctx) => {
    await callOk(ctx, 'onecdev_validate_configuration', { path: 'Конфигурация', detailed: true });
  }),
]);
directAudit('onecdev_metadata_info', 'cf', [
  success('metadata_info: справочник Контрагенты', async (ctx) => {
    await callOk(ctx, 'onecdev_metadata_info', { path: CATALOG });
  }),
  error('metadata_info: неизвестный объект', async (ctx) => {
    await callError(ctx, 'onecdev_metadata_info', { path: 'Справочники.НетТакого' });
  }),
]);
directAudit('onecdev_validate_metadata', 'cf', [
  success('validate_metadata: справочник Контрагенты', async (ctx) => {
    await callOk(ctx, 'onecdev_validate_metadata', { path: CATALOG });
  }),
  error('validate_metadata: пустой выбор объектов', async (ctx) => {
    await callError(ctx, 'onecdev_validate_metadata', {});
  }),
]);
directAudit('onecdev_subsystem_info', 'cf', [
  success('subsystem_info: подсистема Продажи', async (ctx) => {
    await callOk(ctx, 'onecdev_subsystem_info', { path: SUBSYSTEM });
  }),
]);
directAudit('onecdev_validate_subsystem', 'cf', [
  success('validate_subsystem: подсистема Продажи', async (ctx) => {
    await callOk(ctx, 'onecdev_validate_subsystem', { path: SUBSYSTEM });
  }),
  error('validate_subsystem: путь не подсистема', async (ctx) => {
    await callError(ctx, 'onecdev_validate_subsystem', { path: CATALOG });
  }),
]);

// Макеты MXL и СКД
directAudit('onecdev_mxl_info', 'cf', [
  success('mxl_info: макет справочника', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_mxl_info', { path: MXL_TEMPLATE });
    assert.ok(data && typeof data === 'object');
  }),
  error('mxl_info: путь не макет', async (ctx) => {
    await callError(ctx, 'onecdev_mxl_info', { path: CATALOG });
  }),
]);
directAudit('onecdev_validate_mxl', 'cf', [
  success('validate_mxl: макет справочника', async (ctx) => {
    await callOk(ctx, 'onecdev_validate_mxl', { path: MXL_TEMPLATE });
  }),
]);
directAudit('onecdev_decompile_mxl', 'cf', [
  success('decompile_mxl: макет справочника', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_decompile_mxl', { path: MXL_TEMPLATE });
    assert.ok(data && typeof data === 'object');
  }),
]);
directAudit('onecdev_get_dsl_schema', 'cf', [
  success('get_dsl_schema: схема MXL и форматы операций edit_skd', async (ctx) => {
    const mxl = await callOk(ctx, 'onecdev_get_dsl_schema', { kind: 'mxl' }) as { jsonSchema?: { required?: string[] }; examples?: unknown[] };
    assert.ok(mxl.jsonSchema?.required?.includes('columns'));
    assert.ok(Array.isArray(mxl.examples) && mxl.examples.length > 0);
    const skdEdit = await callOk(ctx, 'onecdev_get_dsl_schema', { kind: 'skd-edit' }) as { operationFormats?: unknown[] };
    assert.ok(Array.isArray(skdEdit.operationFormats) && skdEdit.operationFormats.length > 0);
  }),
]);
directAudit('onecdev_compile_mxl', 'cf', [
  success('compile_mxl: перезапись существующего макета', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_compile_mxl', {
      path: MXL_TEMPLATE,
      definition: {
        columns: 3,
        areas: [{ name: 'Шапка', rows: [{ cells: [{ col: 1, param: 'Номер' }] }, { empty: 1 }] }],
      },
    });
    assert.ok(data && typeof data === 'object');
  }),
  error('compile_mxl: без definition', async (ctx) => {
    await callError(ctx, 'onecdev_compile_mxl', { path: MXL_TEMPLATE });
  }),
]);
directAudit('onecdev_skd_info', 'cf', [
  success('skd_info: схема отчёта Запасы', async (ctx) => {
    await callOk(ctx, 'onecdev_skd_info', { path: SKD_TEMPLATE, mode: 'query' });
  }),
]);
directAudit('onecdev_validate_skd', 'cf', [
  success('validate_skd: схема отчёта Запасы', async (ctx) => {
    await callOk(ctx, 'onecdev_validate_skd', { path: SKD_TEMPLATE, detailed: true });
  }),
  error('validate_skd: путь не СКД', async (ctx) => {
    await callError(ctx, 'onecdev_validate_skd', { path: MXL_TEMPLATE });
  }),
]);
directAudit('onecdev_compile_skd', 'cf', [
  success('compile_skd: перезапись схемы', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_compile_skd', {
      path: SKD_TEMPLATE,
      definition: { dataSets: [{ name: 'Товары', query: 'ВЫБРАТЬ 1 КАК Номер', fields: ['Номер'] }] },
    });
    assert.ok(data && typeof data === 'object');
  }),
]);
directAudit('onecdev_edit_skd', 'cf', [
  success('edit_skd: установка запроса набора', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_edit_skd', {
      path: SKD_TEMPLATE,
      operation: 'set-query',
      dataSet: 'Цены',
      value: 'ВЫБРАТЬ 1 КАК Номер',
    });
    assert.ok(data && typeof data === 'object');
  }),
]);

// Внешние объекты и БСП
directAudit('onecdev_add_help', 'cf', [
  success('add_help: справка справочника', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_add_help', { path: CATALOG, title: 'Аудит справки' });
    assert.ok(data && typeof data === 'object');
  }),
  error('add_help: неизвестный объект', async (ctx) => {
    await callError(ctx, 'onecdev_add_help', { path: 'Справочники.НетТакого' });
  }),
]);
directAudit('onecdev_create_epf', 'cf', [
  success('create_epf: минимальная обработка', async (ctx) => {
    const outputDir = path.join(ctx.workspaceRoot, 'external-epf');
    fs.mkdirSync(outputDir, { recursive: true });
    const data = await callOk(ctx, 'onecdev_create_epf', { name: 'АудитОбработка', outputDir });
    assert.ok(data && typeof data === 'object');
  }),
]);
directAudit('onecdev_create_erf', 'cf', [
  success('create_erf: минимальный отчёт со СКД', async (ctx) => {
    const outputDir = path.join(ctx.workspaceRoot, 'external-erf');
    fs.mkdirSync(outputDir, { recursive: true });
    const data = await callOk(ctx, 'onecdev_create_erf', { name: 'АудитОтчет', outputDir, withSkd: true });
    assert.ok(data && typeof data === 'object');
  }),
]);
directAudit('onecdev_validate_external_object', 'cf', [
  success('validate_external_object: созданная обработка', async (ctx) => {
    const outputDir = path.join(ctx.workspaceRoot, 'external-validate');
    fs.mkdirSync(outputDir, { recursive: true });
    const created = ctx.services.externalObjectService.createExternalDataProcessor({
      name: 'ВалиднаяОбработка',
      outputDir,
    });
    const objectXml = created.changedFiles.find((file) => file.endsWith('ВалиднаяОбработка.xml'));
    assert.ok(objectXml, 'подготовка EPF не создала корневой XML');
    await callOk(ctx, 'onecdev_validate_external_object', { objectPath: objectXml });
  }),
  success('validate_external_object: отсутствующий объект даёт ошибку валидации в результате', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_validate_external_object', {
      objectPath: path.join(ctx.workspaceRoot, 'нет-такого.xml'),
    }) as { errors?: number };
    assert.strictEqual(data.errors, 1);
  }),
]);
directAudit('onecdev_build_external_object', 'cf', [
  success('build_external_object: сборка EPF через фейковый 1cv8', async (ctx) => {
    const sourceDir = path.join(ctx.workspaceRoot, 'external-build-src');
    fs.mkdirSync(sourceDir, { recursive: true });
    const created = ctx.services.externalObjectService.createExternalDataProcessor({
      name: 'АудитСборка',
      outputDir: sourceDir,
    });
    const envPath = path.join(ctx.workspaceRoot, 'env.json');
    const previousEnv = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf-8') : undefined;
    installFakeBuildPlatform(ctx.workspaceRoot);
    try {
      const outputFile = path.join(ctx.workspaceRoot, 'external-build', 'АудитСборка.epf');
      const data = await callOk(ctx, 'onecdev_build_external_object', {
        objectPath: created.rootPath,
        outputFile,
      }) as { outcome?: string; changedFiles?: string[] };
      assert.strictEqual(data.outcome, 'done');
      assert.deepStrictEqual(data.changedFiles, [outputFile]);
    } finally {
      if (previousEnv === undefined) {
        fs.rmSync(envPath, { force: true });
      } else {
        fs.writeFileSync(envPath, previousEnv, 'utf-8');
      }
    }
  }),
  error('build_external_object: отсутствующий объект', async (ctx) => {
    await callError(ctx, 'onecdev_build_external_object', {
      objectPath: path.join(ctx.workspaceRoot, 'нет-сборки.xml'),
      outputFile: path.join(ctx.workspaceRoot, 'нет-сборки.epf'),
    });
  }),
]);
directAudit('onecdev_epf_bsp_init', 'cf', [
  success('epf_bsp_init: регистрация БСП в обработке', async (ctx) => {
    const outputDir = path.join(ctx.workspaceRoot, 'external-bsp-init');
    fs.mkdirSync(outputDir, { recursive: true });
    const created = ctx.services.externalObjectService.createExternalDataProcessor({ name: 'ОбработкаБСП', outputDir });
    const objectXml = created.changedFiles.find((file) => file.endsWith('ОбработкаБСП.xml'));
    assert.ok(objectXml);
    const data = await callOk(ctx, 'onecdev_epf_bsp_init', { objectPath: objectXml, kind: 'Обработка' });
    assert.ok(data && typeof data === 'object');
  }),
]);
directAudit('onecdev_epf_bsp_add_command', 'cf', [
  success('epf_bsp_add_command: команда БСП', async (ctx) => {
    const outputDir = path.join(ctx.workspaceRoot, 'external-bsp-command');
    fs.mkdirSync(outputDir, { recursive: true });
    const created = ctx.services.externalObjectService.createExternalDataProcessor({ name: 'ОбработкаКоманды', outputDir });
    const objectXml = created.changedFiles.find((file) => file.endsWith('ОбработкаКоманды.xml'));
    assert.ok(objectXml);
    ctx.services.externalObjectService.initBspRegistration({ objectPath: objectXml, kind: 'Обработка' });
    const data = await callOk(ctx, 'onecdev_epf_bsp_add_command', {
      objectPath: objectXml,
      identifier: 'АудитКоманда',
      commandType: 'ВызовСерверногоМетода',
      presentation: 'Команда аудита',
    });
    assert.ok(data && typeof data === 'object');
  }),
]);

// Формы
directAudit('onecdev_form_info', 'cf', [
  success('form_info: форма элемента справочника', async (ctx) => {
    await callOk(ctx, 'onecdev_form_info', { path: CATALOG_FORM });
  }),
  error('form_info: несуществующая форма', async (ctx) => {
    await callError(ctx, 'onecdev_form_info', { path: `${CATALOG}.Форма.НетТакой` });
  }),
]);
directAudit('onecdev_validate_form', 'cf', [
  success('validate_form: форма элемента', async (ctx) => {
    await callOk(ctx, 'onecdev_validate_form', { path: CATALOG_FORM });
  }),
  error('validate_form: путь не форма', async (ctx) => {
    await callError(ctx, 'onecdev_validate_form', { path: CATALOG });
  }),
]);
directAudit('onecdev_add_form', 'cf', [
  success('add_form: новая форма справочника', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_add_form', {
      parentPath: CATALOG,
      name: 'ФормаАудита',
      synonym: 'Форма аудита',
    });
    assert.ok(data && typeof data === 'object');
  }),
]);
directAudit('onecdev_remove_form', 'cf', [
  success('remove_form: форма списка справочника', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_remove_form', { path: `${CATALOG}.Форма.ФормаСписка` });
    assert.ok(data && typeof data === 'object');
  }),
]);
directAudit('onecdev_compile_form', 'cf', [
  success('compile_form: перезапись формы', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_compile_form', {
      path: CATALOG_FORM,
      definition: { title: 'Форма аудита', attributes: [{ name: 'Объект', type: 'CatalogObject.Контрагенты', main: true }] },
    });
    assert.ok(data && typeof data === 'object');
  }),
]);
directAudit('onecdev_edit_form', 'cf', [
  success('edit_form: добавление реквизита формы', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_edit_form', {
      path: CATALOG_FORM,
      definition: { attributes: [{ name: 'РеквизитАудита', type: 'string(20)' }] },
    });
    assert.ok(data && typeof data === 'object');
  }),
]);

// Подсистемы и командный интерфейс
directAudit('onecdev_compile_subsystem', 'cf', [
  success('compile_subsystem: новая подсистема верхнего уровня', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_compile_subsystem', {
      parentPath: 'Конфигурация',
      definition: { name: 'АудитПодсистема', synonym: 'Аудит' },
    });
    assert.ok(data && typeof data === 'object');
  }),
]);
directAudit('onecdev_edit_subsystem_content', 'cf', [
  success('edit_subsystem_content: добавление объекта в состав', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_edit_subsystem_content', {
      path: SUBSYSTEM,
      add: [CATALOG],
    });
    assert.ok(data && typeof data === 'object');
  }),
  error('edit_subsystem_content: путь не подсистема', async (ctx) => {
    await callError(ctx, 'onecdev_edit_subsystem_content', { path: CATALOG, add: [CATALOG] });
  }),
]);
directAudit('onecdev_edit_command_interface', 'cf', [
  success('edit_command_interface: скрытие команды с созданием файла', async (ctx) => {
    const name = 'АудитКомандныйИнтерфейс';
    await callOk(ctx, 'onecdev_compile_subsystem', {
      parentPath: 'Конфигурация',
      definition: { name },
    });
    const ciPath = path.join(ctx.cfRoot, 'Subsystems', name, 'Ext', 'CommandInterface.xml');
    const data = await callOk(ctx, 'onecdev_edit_command_interface', {
      path: `Подсистема.${name}`,
      createIfMissing: true,
      operations: [{ operation: 'hide', value: 'Catalog.Контрагенты' }],
    }) as { ciPath: string; changedFiles: string[] };
    assert.strictEqual(data.ciPath, ciPath);
    assert.deepStrictEqual(data.changedFiles, [ciPath]);
    assert.ok(fs.existsSync(ciPath));
    assert.ok(!fs.existsSync(path.join(path.dirname(ciPath), 'Ext')));
    const validation = await callOk(ctx, 'onecdev_validate_command_interface', {
      path: `Подсистема.${name}`,
    }) as { ciPath: string; errors: number };
    assert.strictEqual(validation.ciPath, ciPath);
    assert.strictEqual(validation.errors, 0);
  }),
]);
directAudit('onecdev_validate_command_interface', 'cf', [
  success('validate_command_interface: проверка CommandInterface.xml', async (ctx) => {
    const ciPath = path.join(ctx.cfRoot, 'Subsystems', 'Продажи', 'Ext', 'CommandInterface.xml');
    if (!fs.existsSync(ciPath)) {
      ctx.services.commandInterfaceService.edit({
        ciPath,
        createIfMissing: true,
        operations: [{ operation: 'hide', value: 'Catalog.Контрагенты' }],
      });
    }
    await callOk(ctx, 'onecdev_validate_command_interface', { path: SUBSYSTEM });
  }),
]);

// Роли и DefaultRoles
directAudit('onecdev_role_info', 'cf', [
  success('role_info: роль Администратор', async (ctx) => {
    await callOk(ctx, 'onecdev_role_info', { path: ROLE });
  }),
  error('role_info: неизвестная роль', async (ctx) => {
    await callError(ctx, 'onecdev_role_info', { path: 'Роли.НетТакой' });
  }),
]);
directAudit('onecdev_validate_role', 'cf', [
  success('validate_role: роль Администратор', async (ctx) => {
    await callOk(ctx, 'onecdev_validate_role', { path: ROLE });
  }),
]);
directAudit('onecdev_compile_role', 'cf', [
  success('compile_role: новая роль из DSL', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_compile_role', {
      parentPath: 'Конфигурация',
      definition: { name: 'АудитРоль', synonym: 'Роль аудита' },
    });
    assert.ok(data && typeof data === 'object');
  }),
]);
directAudit('onecdev_edit_role', 'cf', [
  success('edit_role: изменение флагов роли', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_edit_role', {
      path: ROLE,
      operations: [{ op: 'setFlags', flags: { setForNewObjects: true } }],
    });
    assert.ok(data && typeof data === 'object');
  }),
]);
directAudit('onecdev_list_default_roles', 'cf', [
  success('list_default_roles: список ролей по умолчанию', async (ctx) => {
    await callOk(ctx, 'onecdev_list_default_roles', { path: 'Конфигурация' });
  }),
]);
directAudit('onecdev_add_default_role', 'cf', [
  success('add_default_role: роль Кладовщик', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_add_default_role', { path: 'Конфигурация', role: 'Кладовщик' }) as { success?: boolean };
    assert.strictEqual(data.success, true);
  }),
]);
directAudit('onecdev_remove_default_role', 'cf', [
  success('remove_default_role: роль Администратор', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_remove_default_role', { path: 'Конфигурация', role: 'Администратор' }) as { success?: boolean };
    assert.strictEqual(data.success, true);
  }),
]);
directAudit('onecdev_set_default_roles', 'cf', [
  success('set_default_roles: замена списка', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_set_default_roles', { path: 'Конфигурация', roles: ['Администратор'] }) as { success?: boolean };
    assert.strictEqual(data.success, true);
  }),
]);

// Жизненный цикл конфигурации и CF/CFE
directAudit('onecdev_create_configuration', 'cf', [
  success('create_configuration: scaffold CF', async (ctx) => {
    const outputDir = path.join(ctx.workspaceRoot, 'created-cf');
    fs.mkdirSync(outputDir, { recursive: true });
    const data = await callOk(ctx, 'onecdev_create_configuration', { name: 'АудитКонфигурация', outputDir });
    assert.ok(data && typeof data === 'object');
  }),
  error('create_configuration: outputDir вне workspace', async (ctx) => {
    await callError(ctx, 'onecdev_create_configuration', {
      name: 'АудитКонфигурация',
      outputDir: path.join(ctx.root, '..', 'outside-workspace'),
    });
  }),
]);
directAudit('onecdev_create_extension', 'cf', [
  success('create_extension: scaffold CFE', async (ctx) => {
    const outputDir = path.join(ctx.workspaceRoot, 'created-cfe');
    fs.mkdirSync(outputDir, { recursive: true });
    const data = await callOk(ctx, 'onecdev_create_extension', { name: 'АудитРасширение', outputDir });
    assert.ok(data && typeof data === 'object');
  }),
]);
directAudit('onecdev_dump_cf', 'cf', [
  error('dump_cf: ошибка без настроенного подключения и без UI', async (ctx) => {
    const outputFile = path.join(ctx.workspaceRoot, 'dump-audit.cf');
    await callError(ctx, 'onecdev_dump_cf', { outputFile });
  }),
  error('dump_cf: занятый guard', async (ctx) => {
    const lease = ctx.services.configurationOperationGuard.tryAcquire('Чужая операция аудита');
    assert.ok(lease);
    try {
      await callError(ctx, 'onecdev_dump_cf', { outputFile: path.join(ctx.workspaceRoot, 'dump-busy.cf') });
    } finally {
      lease.release();
    }
  }),
]);
directAudit('onecdev_load_cf', 'cf', [
  error('load_cf: confirm=false отклоняется', async (ctx) => {
    await callError(ctx, 'onecdev_load_cf', {
      inputFile: path.join(ctx.workspaceRoot, 'load-audit.cf'),
      confirm: false,
    });
  }),
  error('load_cf: confirm=true без платформы сообщает частичное состояние', async (ctx) => {
    const inputFile = path.join(ctx.workspaceRoot, 'load-audit.cf');
    fs.writeFileSync(inputFile, Buffer.from([1, 2, 3]));
    await callError(ctx, 'onecdev_load_cf', { inputFile, confirm: true });
  }),
]);
directAudit('onecdev_dump_all_cfe', 'cf', [
  error('dump_all_cfe: ошибка без подключения/платформы', async (ctx) => {
    const outputDir = path.join(ctx.workspaceRoot, 'cfe-dump-audit');
    fs.mkdirSync(outputDir, { recursive: true });
    await callError(ctx, 'onecdev_dump_all_cfe', { outputDir });
  }),
]);
directAudit('onecdev_load_all_cfe', 'cf', [
  error('load_all_cfe: confirm=false отклоняется', async (ctx) => {
    await callError(ctx, 'onecdev_load_all_cfe', {
      inputDir: path.join(ctx.workspaceRoot, 'cfe-load-audit'),
      confirm: false,
    });
  }),
]);

// Свойства, типы, переименование и удаление
directAudit('onecdev_get_properties', 'cf', [
  success('get_properties: свойства справочника', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_get_properties', { path: CATALOG });
    assert.ok(Array.isArray(data));
  }),
  error('get_properties: неизвестный путь', async (ctx) => {
    await callError(ctx, 'onecdev_get_properties', { path: 'Справочники.НетТакого' });
  }),
]);
directAudit('onecdev_set_property_by_path', 'cf', [
  success('set_property_by_path: комментарий справочника', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_set_property_by_path', {
      path: CATALOG,
      propertyKey: 'Comment',
      value: 'Аудит MCP',
    }) as { success?: boolean };
    assert.strictEqual(data.success, true);
  }),
  error('set_property_by_path: неизвестное свойство', async (ctx) => {
    await callError(ctx, 'onecdev_set_property_by_path', {
      path: CATALOG,
      propertyKey: 'НетТакогоСвойства',
      value: 'x',
    });
  }),
]);
directAudit('onecdev_set_properties', 'cf', [
  success('set_properties: пакетная правка свойств', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_set_properties', {
      path: CATALOG,
      properties: { Comment: 'Пакетный аудит' },
    }) as { applied?: unknown[] };
    assert.ok(Array.isArray(data.applied));
  }),
]);
directAudit('onecdev_list_available_types', 'cf', [
  success('list_available_types: типы реквизита ИНН', async (ctx) => {
    await callOk(ctx, 'onecdev_list_available_types', { path: `${CATALOG}.ИНН`, propertyKey: 'Type' });
  }),
]);
directAudit('onecdev_set_type', 'cf', [
  success('set_type: тип реквизита ИНН', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_set_type', {
      path: `${CATALOG}.ИНН`,
      value: 'Число',
      length: 12,
    }) as { success?: boolean };
    assert.strictEqual(data.success, true);
  }),
  error('set_type: без значения типа', async (ctx) => {
    await callError(ctx, 'onecdev_set_type', { path: `${CATALOG}.ИНН` });
  }),
]);
directAudit('onecdev_rename_metadata', 'cf', [
  success('rename_metadata: переименование реквизита', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_rename_metadata', {
      path: 'Справочники.Пользователи.Логин',
      newName: 'ЛогинАудит',
    }) as { success?: boolean };
    assert.strictEqual(data.success, true);
  }),
  error('rename_metadata: невалидное имя корневого объекта', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_rename_metadata', {
      path: 'Справочники.Пользователи',
      newName: 'Невалидное Имя',
    }) as { success?: boolean };
    assert.strictEqual(data.success, false);
  }),
]);
directAudit('onecdev_remove_metadata', 'cf', [
  success('remove_metadata: удаление реквизита КПП', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_remove_metadata', { path: `${CATALOG}.КПП` }) as { success?: boolean };
    assert.strictEqual(data.success, true);
  }),
  error('remove_metadata: неизвестный путь', async (ctx) => {
    await callError(ctx, 'onecdev_remove_metadata', { path: 'Справочники.НетТакого' });
  }),
]);

// CFE-мосты
directAudit('onecdev_cfe_borrow', 'cfe', [
  success('cfe_borrow: заимствование справочника Валюты', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_cfe_borrow', {
      configRoot: ctx.cfRoot,
      extensionRoot: ctx.cfeRoot,
      typeName: 'Catalog',
      objectName: 'Валюты',
    });
    assert.ok(data && typeof data === 'object');
  }),
  error('cfe_borrow: несуществующий объект', async (ctx) => {
    await callError(ctx, 'onecdev_cfe_borrow', {
      configRoot: ctx.cfRoot,
      extensionRoot: ctx.cfeRoot,
      typeName: 'Catalog',
      objectName: 'НетТакогоОбъекта',
    });
  }),
]);
directAudit('onecdev_cfe_patch_method', 'cfe', [
  success('cfe_patch_method: перехватчик модуля объекта расширения', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_cfe_patch_method', {
      extensionPath: ctx.cfeRoot,
      path: `${CATALOG}.МодульОбъекта`,
      methodName: 'ПередЗаписьюАудит',
      interceptorType: 'Before',
    });
    assert.ok(data && typeof data === 'object');
  }),
  error('cfe_patch_method: путь не модуль', async (ctx) => {
    await callError(ctx, 'onecdev_cfe_patch_method', {
      extensionPath: ctx.cfeRoot,
      path: CATALOG,
      methodName: 'ПередЗаписьюАудит',
      interceptorType: 'Before',
    });
  }),
]);
directAudit('onecdev_cfe_diff', 'cfe', [
  success('cfe_diff: обзор расширения EVOLC', async (ctx) => {
    await callOk(ctx, 'onecdev_cfe_diff', {
      extensionPath: ctx.cfeRoot,
      configPath: ctx.cfRoot,
      mode: 'overview',
    });
  }),
  error('cfe_diff: отсутствующий путь расширения', async (ctx) => {
    await callError(ctx, 'onecdev_cfe_diff', {
      extensionPath: path.join(ctx.workspaceRoot, 'нет-расширения'),
      mode: 'overview',
    });
  }),
]);

// execute_command — делегирование разрешённой команде и разбор исходов.
async function withRegisteredCommand<T>(
  id: string,
  handler: (...args: unknown[]) => unknown,
  run: () => Promise<T>,
): Promise<T> {
  const disposable = vscode.commands.registerCommand(id, handler);
  try {
    return await run();
  } finally {
    disposable.dispose();
  }
}

const executeOutcome = async (
  ctx: McpAuditContext,
  command: string,
  handler: (...args: unknown[]) => unknown,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> => withRegisteredCommand(command, handler, async () => (
  await callOk(ctx, 'onecdev_execute_command', { command, ...args })
) as Record<string, unknown>);

directAudit('onecdev_execute_command', 'cf', [
  success('execute_command: refresh', async (ctx) => {
    let calls = 0;
    const data = await executeOutcome(ctx, 'onecdev.refresh', () => { calls += 1; }, {});
    assert.strictEqual(data.outcome, 'done');
    assert.strictEqual(data.result, true);
    assert.strictEqual(calls, 1);
  }),
  success('execute_command: busy', async (ctx) => {
    const data = await executeOutcome(
      ctx,
      'onecdev.updateChangedConfigurations',
      () => ({ status: 'busy', heldBy: 'Другая операция' }),
      { configurations: [CF_NAME] },
    );
    assert.strictEqual(data.outcome, 'busy');
    assert.strictEqual(data.heldBy, 'Другая операция');
  }),
  success('execute_command: no-changes', async (ctx) => {
    const data = await executeOutcome(
      ctx,
      'onecdev.updateChangedConfigurations',
      () => ({ status: 'no-changes' }),
      {},
    );
    assert.strictEqual(data.outcome, 'no-changes');
    assert.strictEqual(data.result, true);
  }),
  success('execute_command: no-targets', async (ctx) => {
    const data = await executeOutcome(
      ctx,
      'onecdev.importConfigurations',
      () => ({ status: 'no-targets' }),
      {},
    );
    assert.strictEqual(data.outcome, 'no-targets');
    assert.strictEqual(data.result, false);
  }),
  success('execute_command: failed с error', async (ctx) => {
    const data = await executeOutcome(
      ctx,
      'onecdev.updateChangedConfigurations',
      () => ({ status: 'failed', completed: [], stoppedAt: CF_NAME, error: 'Конфигуратор упал' }),
      {},
    );
    assert.strictEqual(data.outcome, 'failed');
    assert.strictEqual(data.error, 'Конфигуратор упал');
    assert.strictEqual(data.result, false);
  }),
  decision('execute_command: decision-required', async (ctx) => {
    const decisionValue = {
      kind: 'full-sync-fallback',
      reason: 'partial-load-refused',
      message: 'Выполнить полную загрузку?',
      options: ['confirm', 'cancel'],
      required: true,
      data: { failureReason: 'причина' },
    };
    const data = await executeOutcome(
      ctx,
      'onecdev.updateChangedConfigurations',
      () => ({ status: 'decision-required', completed: [], decision: decisionValue, warnings: ['Отказ'] }),
      { configurations: [CF_NAME] },
    );
    assert.strictEqual(data.outcome, 'decision-required');
    assert.deepStrictEqual(data.decision, decisionValue);
    assert.deepStrictEqual(data.warnings, ['Отказ']);
    assert.strictEqual(data.result, false);
  }),
  success('execute_command: confirm=true передаётся команде', async (ctx) => {
    let received: Record<string, unknown> | undefined;
    const data = await executeOutcome(
      ctx,
      'onecdev.updateChangedConfigurations',
      (request: unknown) => {
        received = request as Record<string, unknown>;
        return { status: 'done', completed: [CF_NAME] };
      },
      { configurations: [CF_NAME], confirm: true },
    );
    assert.strictEqual(data.outcome, 'done');
    assert.strictEqual(data.result, true);
    assert.strictEqual(received?.confirm, true);
  }),
  error('execute_command: refresh с confirm отклоняется', async (ctx) => {
    await callError(ctx, 'onecdev_execute_command', { command: 'onecdev.refresh', confirm: true });
  }),
]);

// Окружение проекта
directAudit('onecdev_get_environment', 'cf', [
  success('get_environment: настройки без секрета', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_get_environment') as { envPath?: string; settings?: Record<string, unknown> };
    assert.strictEqual(typeof data.envPath, 'string');
    assert.strictEqual(typeof data.settings?.dbPasswordSet, 'boolean');
  }),
]);
directAudit('onecdev_set_environment', 'cf', [
  success('set_environment: запись dbUser', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_set_environment', { dbUser: 'Аудит' }) as { settings?: Record<string, unknown> };
    assert.strictEqual(data.settings?.dbUser, 'Аудит');
  }),
  error('set_environment: без полей', async (ctx) => {
    await callError(ctx, 'onecdev_set_environment', {});
  }),
]);
directAudit('onecdev_set_db_password', 'cf', [
  success('set_db_password: секрет не возвращается', async (ctx) => {
    const secret = 'audit-secret-356';
    const data = await callOk(ctx, 'onecdev_set_db_password', { password: secret }) as { dbPasswordSet?: boolean };
    assert.strictEqual(data.dbPasswordSet, true);
    const cleared = await callOk(ctx, 'onecdev_set_db_password', { password: '' }) as { dbPasswordSet?: boolean };
    assert.strictEqual(cleared.dbPasswordSet, false);
  }),
]);

// Расширения базы
directAudit('onecdev_list_database_extensions', 'cf', [
  error('list_database_extensions: нет env.json — ошибка без UI', async (ctx) => {
    await callError(ctx, 'onecdev_list_database_extensions', {});
  }),
]);

// Проверка платформой 1С
directAudit('onecdev_check_platform', 'cf', [
  error('check_platform: target=cfe без extension — ошибка без UI', async (ctx) => {
    await callError(ctx, 'onecdev_check_platform', { target: 'cfe' });
  }),
  error('check_platform: отсутствует платформа — явная ошибка без UI', async (ctx) => {
    await callError(ctx, 'onecdev_check_platform', {
      target: 'cf',
      v8Path: path.join(ctx.root, 'missing-1cv8.exe'),
    });
  }),
]);

// Хранилище
directAudit('onecdev_repository_history', 'repository', [
  success('repository_history: история корневой конфигурации', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_repository_history', { path: 'Конфигурация' }) as { target?: string; total?: number; versions?: unknown[] };
    assert.strictEqual(typeof data.target, 'string');
    assert.ok(Array.isArray(data.versions));
  }),
  error('repository_history: неизвестный путь', async (ctx) => {
    await callError(ctx, 'onecdev_repository_history', { path: 'Справочники.НетТакого' });
  }),
]);
directAudit('onecdev_repository_lock', 'repository', [
  decision('repository_lock: без confirm возвращает decision-required', async (ctx) => {
    const data = expectDecision((await ctx.call('onecdev_repository_lock', { path: CATALOG })).result, 'repository_lock');
    assert.strictEqual((data.decision as { kind?: string }).kind, 'confirmation');
    assert.deepStrictEqual(ctx.repositoryControls?.calls, []);
  }),
  success('repository_lock: confirm=true запускает Конфигуратор', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_repository_lock', { path: CATALOG, confirm: true }) as { outcome?: string };
    assert.strictEqual(data.outcome, 'done');
    assert.ok((ctx.repositoryControls?.calls.length ?? 0) > 0);
  }),
  error('repository_lock: неканонический путь', async (ctx) => {
    await callError(ctx, 'onecdev_repository_lock', { path: 'Catalog.Контрагенты', confirm: true });
  }),
]);
directAudit('onecdev_repository_status', 'repository', [
  success('repository_status: статусы по каноническим путям', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_repository_status', { path: [CATALOG] }) as { items?: unknown[] };
    assert.ok(Array.isArray(data.items));
  }),
  error('repository_status: часть объекта не единица', async (ctx) => {
    await callError(ctx, 'onecdev_repository_status', { path: `${CATALOG}.ИНН` });
  }),
]);
directAudit('onecdev_repository_update', 'repository', [
  success('repository_update: получение без подтверждения', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_repository_update', { path: CATALOG, version: 9 }) as { outcome?: string; conflictDetails?: unknown[] };
    assert.strictEqual(data.outcome, 'done');
    assert.deepStrictEqual(data.conflictDetails, []);
  }),
  decision('repository_update: конфликт возвращает decision-required и conflictDetails', async (ctx) => {
    ctx.repositoryControls?.prepareConflict();
    const data = expectDecision((await ctx.call('onecdev_repository_update', { path: CATALOG })).result, 'repository_update');
    const details = data.conflictDetails as { path?: string; options?: string[] }[];
    assert.ok(Array.isArray(details) && details.length > 0, 'ожидались conflictDetails');
    assert.strictEqual(details[0].path, 'Catalogs/Контрагенты.xml');
    assert.deepStrictEqual(details[0].options, ['compare', 'replace', 'keep-local']);
    assert.strictEqual((data.decision as { kind?: string }).kind, 'conflict-resolution');
  }),
  error('repository_update: часть объекта отклоняется', async (ctx) => {
    await callError(ctx, 'onecdev_repository_update', { path: `${CATALOG}.ИНН` });
  }),
]);
directAudit('onecdev_repository_unlock', 'repository', [
  success('repository_unlock: освобождение запускает Конфигуратор', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_repository_unlock', { path: CATALOG }) as { outcome?: string };
    assert.strictEqual(data.outcome, 'done');
    assert.ok((ctx.repositoryControls?.calls.length ?? 0) > 0);
  }),
  error('repository_unlock: неканонический путь', async (ctx) => {
    await callError(ctx, 'onecdev_repository_unlock', { path: 'Catalog.Контрагенты' });
  }),
]);
directAudit('onecdev_repository_commit', 'repository', [
  decision('repository_commit: без confirm возвращает decision-required', async (ctx) => {
    const data = expectDecision((await ctx.call('onecdev_repository_commit', { path: CATALOG, comment: 'Комментарий' })).result, 'repository_commit');
    assert.strictEqual((data.decision as { kind?: string }).kind, 'confirmation');
    assert.deepStrictEqual(ctx.repositoryControls?.calls, []);
  }),
  success('repository_commit: confirm=true помещает объект', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_repository_commit', {
      path: CATALOG, comment: 'Комментарий', keepLocked: true, confirm: true,
    }) as { outcome?: string };
    assert.strictEqual(data.outcome, 'done');
    assert.ok((ctx.repositoryControls?.calls.length ?? 0) > 0);
  }),
  error('repository_commit: пустой комментарий отклоняется', async (ctx) => {
    await callError(ctx, 'onecdev_repository_commit', { path: CATALOG, comment: '   ', confirm: true });
  }),
]);

// Файлы исходных метаданных (read-only)
directAudit('onecdev_list_metadata_files', 'cf', [
  success('list_metadata_files: файлы корня конфигурации', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_list_metadata_files', { path: 'Конфигурация' }) as {
      files?: { relativePath?: string; fileKind?: string }[];
    };
    assert.ok(Array.isArray(data.files));
    assert.ok(data.files.some((file) => file.relativePath === 'Configuration.xml' && file.fileKind === 'configurationXml'));
  }),
  error('list_metadata_files: неканонический путь', async (ctx) => {
    await callError(ctx, 'onecdev_list_metadata_files', { path: 'Catalog.Контрагенты' });
  }),
]);
directAudit('onecdev_read_metadata_file', 'cf', [
  success('read_metadata_file: Configuration.xml по fileKind', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_read_metadata_file', {
      path: 'Конфигурация',
      fileKind: 'configurationXml',
      limit: 5,
    }) as { relativePath?: string; fileKind?: string; content?: string };
    assert.strictEqual(data.relativePath, 'Configuration.xml');
    assert.strictEqual(data.fileKind, 'configurationXml');
    assert.strictEqual(typeof data.content, 'string');
  }),
  error('read_metadata_file: оба селектора одновременно', async (ctx) => {
    await callError(ctx, 'onecdev_read_metadata_file', {
      path: 'Конфигурация',
      fileKind: 'configurationXml',
      relativePath: 'Configuration.xml',
    });
  }),
]);

// Отладка
async function startDebugSession(ctx: McpAuditContext, requestId = 'audit-start'): Promise<{ debugId: string; access?: string }> {
  const data = await callOk(ctx, 'onecdev_debug_start', {
    configuration: 'Configuration',
    requestId,
    mode: 'launch',
  }) as { debugId: string; access?: string };
  assert.ok(data.debugId);
  await new Promise<void>((resolve) => setImmediate(resolve));
  return data;
}

function emitStopped(ctx: McpAuditContext): void {
  ctx.debugControls?.emitProtocol('stopped', { threadId: 1, reason: 'breakpoint' });
}

async function stoppedDebugSession(ctx: McpAuditContext, requestId = 'audit-stop'): Promise<{ debugId: string; stopId: string }> {
  const started = await startDebugSession(ctx, requestId);
  emitStopped(ctx);
  const status = await callOk(ctx, 'onecdev_debug_status', { debugId: started.debugId }) as {
    threads?: { stopId?: string }[];
  };
  const stopId = status.threads?.find((thread) => thread.stopId !== undefined)?.stopId;
  assert.ok(stopId, 'после stopped-события ожидался stopId');
  return { debugId: started.debugId, stopId };
}

async function debugVariablesRef(ctx: McpAuditContext, debugId: string, stopId: string): Promise<string> {
  const frames = await callOk(ctx, 'onecdev_debug_stack', { debugId, threadId: 1, stopId }) as {
    frames?: { frameRef?: string }[];
  };
  const frameRef = frames.frames?.[0]?.frameRef;
  assert.ok(frameRef, 'ожидался frameRef');
  const scopes = await callOk(ctx, 'onecdev_debug_scopes', { debugId, stopId, frameRef }) as {
    scopes?: { variablesRef?: string }[];
  };
  const variablesRef = scopes.scopes?.find((scope) => scope.variablesRef !== undefined)?.variablesRef;
  assert.ok(variablesRef, 'ожидался variablesRef');
  return variablesRef;
}

function debugAudit(tool: string, scenarios: readonly McpToolScenario[]): void {
  const debugTool = `onecdev_debug_${tool}`;
  directAudit(debugTool, 'debug', scenarios);
}

// Debug-инструменты перечислены отдельным явным списком DEBUG_TOOL_NAMES
// и получают группу `debug` в матрице ниже.
debugAudit('capabilities', [
  success('debug_capabilities: возможности запуска', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_debug_capabilities', { configuration: 'Configuration' }) as { modes?: string[]; attach?: boolean; handoff?: boolean };
    assert.deepStrictEqual(data.modes, ['launch']);
    assert.strictEqual(data.attach, false);
    assert.strictEqual(data.handoff, true);
  }),
  success('debug_capabilities: requestHandoff создаёт заявку без UI', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_debug_capabilities', {
      configuration: 'Configuration',
      requestHandoff: true,
    }) as { handoffRequest?: { code?: string; expiresInSeconds?: number } };
    assert.match(data.handoffRequest?.code ?? '', /^[A-HJ-NP-Z2-9]{8}$/);
    assert.strictEqual(data.handoffRequest?.expiresInSeconds, 300);
  }),
  error('debug_capabilities: лимит заявок даёт TARGET_BUSY без UI', async (ctx) => {
    assert.ok(ctx.debugControls);
    ctx.debugControls.handoffLimit = true;
    const result = (await ctx.call('onecdev_debug_capabilities', {
      configuration: 'Configuration',
      requestHandoff: true,
    })).result;
    const text = expectToolError(result, 'debug_capabilities handoff limit');
    assert.match(text, /TARGET_BUSY/);
  }),
  error('debug_capabilities: неизвестная конфигурация', async (ctx) => {
    await callError(ctx, 'onecdev_debug_capabilities', { configuration: 'НетТакой' });
  }),
  error('debug_capabilities: закрытый сервис не создаёт заявку', async (ctx) => {
    assert.ok(ctx.debugControls);
    await ctx.debugControls.disposeService();
    const result = (await ctx.call('onecdev_debug_capabilities', {
      configuration: 'Configuration',
      requestHandoff: true,
    })).result;
    const text = expectToolError(result, 'debug_capabilities closed');
    assert.match(text, /NOT_FOUND/);
  }),
]);
debugAudit('start', [
  success('debug_start: запуск сеанса без UI', async (ctx) => {
    const data = await startDebugSession(ctx, 'start-success');
    assert.strictEqual(data.access, 'denied');
  }),
  error('debug_start: повтор requestId с другим запросом', async (ctx) => {
    await startDebugSession(ctx, 'duplicate-request');
    const result = (await ctx.call('onecdev_debug_start', {
      configuration: 'Configuration',
      requestId: 'duplicate-request',
      mode: 'attach',
    })).result;
    const text = expectToolError(result, 'debug_start duplicate');
    assert.match(text, /REQUEST_CONFLICT|UNSUPPORTED/);
  }),
  error('debug_start: режим attach не поддерживается без запуска адаптера', async (ctx) => {
    const result = (await ctx.call('onecdev_debug_start', {
      configuration: 'Configuration',
      requestId: 'attach-unsupported',
      mode: 'attach',
    })).result;
    const text = expectToolError(result, 'debug_start attach');
    assert.match(text, /UNSUPPORTED/);
  }),
  error('debug_start: targetId не поддерживается без запуска адаптера', async (ctx) => {
    const result = (await ctx.call('onecdev_debug_start', {
      configuration: 'Configuration',
      requestId: 'target-unsupported',
      mode: 'launch',
      targetId: 'dbgs-1',
    })).result;
    const text = expectToolError(result, 'debug_start targetId');
    assert.match(text, /UNSUPPORTED/);
  }),
]);
debugAudit('targets', [
  error('debug_targets: подключение к предмету не поддерживается', async (ctx) => {
    const started = await startDebugSession(ctx, 'targets-1');
    const result = (await ctx.call('onecdev_debug_targets', { debugId: started.debugId })).result;
    const text = expectToolError(result, 'debug_targets');
    assert.match(text, /UNSUPPORTED/);
  }),
  error('debug_targets: чужой debugId не найден', async (ctx) => {
    const result = (await ctx.call('onecdev_debug_targets', { debugId: 'foreign' })).result;
    const text = expectToolError(result, 'debug_targets foreign');
    assert.match(text, /NOT_FOUND/);
  }),
]);
debugAudit('select_target', [
  error('debug_select_target: подключение к предмету не поддерживается', async (ctx) => {
    const started = await startDebugSession(ctx, 'select-target-1');
    const result = (await ctx.call('onecdev_debug_select_target', {
      debugId: started.debugId,
      requestId: 'select-target-req',
      targetRef: 'x',
    })).result;
    const text = expectToolError(result, 'debug_select_target');
    assert.match(text, /UNSUPPORTED/);
  }),
  error('debug_select_target: чужой debugId не найден', async (ctx) => {
    const result = (await ctx.call('onecdev_debug_select_target', {
      debugId: 'foreign',
      requestId: 'select-target-foreign',
      targetRef: 'x',
    })).result;
    const text = expectToolError(result, 'debug_select_target foreign');
    assert.match(text, /NOT_FOUND/);
  }),
]);
debugAudit('status', [
  success('debug_status: список сеансов', async (ctx) => {
    const data = await callOk(ctx, 'onecdev_debug_status', {}) as { sessions?: unknown[] };
    assert.ok(Array.isArray(data.sessions));
  }),
  error('debug_status: чужой debugId', async (ctx) => {
    await callError(ctx, 'onecdev_debug_status', { debugId: 'foreign' });
  }),
  success('debug_status: закрытие активного сеанса пишет журнал без UI', async (ctx) => {
    const started = await startDebugSession(ctx, 'close-active');
    assert.ok(ctx.debugControls);
    await ctx.debugControls.disposeService();
    assert.ok(ctx.debugControls.logs.some((line) => line.includes('отладка остаётся под управлением VS Code')));
    assert.strictEqual(typeof started.debugId, 'string');
  }),
]);
debugAudit('wait', [
  success('debug_wait: ожидание ревизии остановки', async (ctx) => {
    const { debugId } = await stoppedDebugSession(ctx, 'wait-1');
    const data = await callOk(ctx, 'onecdev_debug_wait', { debugId, afterRevision: 0, timeoutMs: 100 }) as { timedOut?: boolean };
    assert.strictEqual(data.timedOut, false);
  }),
]);
debugAudit('set_breakpoints', [
  success('debug_set_breakpoints: замена точек сеанса', async (ctx) => {
    const started = await startDebugSession(ctx, 'breakpoints-1');
    const data = await callOk(ctx, 'onecdev_debug_set_breakpoints', {
      debugId: started.debugId,
      requestId: 'bp-1',
      configuration: 'Configuration',
      path: 'ОбщиеМодули.Проверка',
      lines: [5],
    }) as { breakpoints?: unknown[] };
    assert.ok(Array.isArray(data.breakpoints));
  }),
  error('debug_set_breakpoints: линия вне модуля', async (ctx) => {
    const started = await startDebugSession(ctx, 'breakpoints-bad');
    const result = (await ctx.call('onecdev_debug_set_breakpoints', {
      debugId: started.debugId,
      requestId: 'bp-bad',
      configuration: 'Configuration',
      path: 'ОбщиеМодули.Проверка',
      lines: [99],
    })).result;
    const text = expectToolError(result, 'debug_set_breakpoints bad');
    assert.match(text, /INVALID_BREAKPOINT/);
  }),
]);
debugAudit('threads', [
  success('debug_threads: потоки запущенного сеанса', async (ctx) => {
    const started = await startDebugSession(ctx, 'threads-1');
    const data = await callOk(ctx, 'onecdev_debug_threads', { debugId: started.debugId }) as { threads?: unknown[] };
    assert.ok(Array.isArray(data.threads));
  }),
  error('debug_threads: изменение исходника даёт SOURCE_CHANGED без UI', async (ctx) => {
    const started = await startDebugSession(ctx, 'threads-source-changed');
    assert.ok(ctx.debugControls);
    ctx.debugControls.sourceChanged = true;
    const result = (await ctx.call('onecdev_debug_threads', { debugId: started.debugId })).result;
    const text = expectToolError(result, 'debug_threads source changed');
    assert.match(text, /SOURCE_CHANGED/);
  }),
]);
debugAudit('stack', [
  success('debug_stack: кадры остановленного потока', async (ctx) => {
    const { debugId, stopId } = await stoppedDebugSession(ctx, 'stack-1');
    const data = await callOk(ctx, 'onecdev_debug_stack', { debugId, threadId: 1, stopId }) as { frames?: unknown[] };
    assert.ok(Array.isArray(data.frames) && data.frames.length > 0);
  }),
]);
debugAudit('scopes', [
  success('debug_scopes: области кадра', async (ctx) => {
    const { debugId, stopId } = await stoppedDebugSession(ctx, 'scopes-1');
    const frames = await callOk(ctx, 'onecdev_debug_stack', { debugId, threadId: 1, stopId }) as { frames?: { frameRef?: string }[] };
    const frameRef = frames.frames?.[0]?.frameRef;
    assert.ok(frameRef);
    const data = await callOk(ctx, 'onecdev_debug_scopes', { debugId, stopId, frameRef }) as { scopes?: unknown[] };
    assert.ok(Array.isArray(data.scopes) && data.scopes.length > 0);
  }),
]);
debugAudit('variables', [
  error('debug_variables: доступ по умолчанию запрещён (ACCESS_DENIED)', async (ctx) => {
    const { debugId, stopId } = await stoppedDebugSession(ctx, 'variables-denied');
    const variablesRef = await debugVariablesRef(ctx, debugId, stopId);
    const result = (await ctx.call('onecdev_debug_variables', { debugId, stopId, variablesRef })).result;
    const text = expectToolError(result, 'debug_variables denied');
    assert.match(text, /ACCESS_DENIED/);
    assert.match(text, /onecdev\.mcp\.debugVariablesAccess/);
  }),
  success('debug_variables: granted с маскированием чувствительных имён', async (ctx) => {
    assert.ok(ctx.debugControls);
    ctx.debugControls.accessAllowed = true;
    const { debugId, stopId } = await stoppedDebugSession(ctx, 'variables-granted');
    const variablesRef = await debugVariablesRef(ctx, debugId, stopId);
    const data = await callOk(ctx, 'onecdev_debug_variables', { debugId, stopId, variablesRef }) as {
      variables?: { name?: string; masked?: boolean; value?: string }[];
    };
    const secret = data.variables?.find((variable) => variable.name === 'Пароль');
    assert.ok(secret?.masked, 'пароль должен быть замаскирован');
    assert.strictEqual(secret.value, undefined);
  }),
]);
debugAudit('step', [
  success('debug_step: шаг остановленного потока', async (ctx) => {
    const { debugId, stopId } = await stoppedDebugSession(ctx, 'step-1');
    const data = await callOk(ctx, 'onecdev_debug_step', {
      debugId,
      requestId: 'step-req',
      stopId,
      threadId: 1,
      kind: 'over',
    }) as { state?: string };
    assert.strictEqual(typeof data.state, 'string');
  }),
]);
debugAudit('continue', [
  success('debug_continue: продолжение всех потоков', async (ctx) => {
    const { debugId, stopId } = await stoppedDebugSession(ctx, 'continue-1');
    const data = await callOk(ctx, 'onecdev_debug_continue', {
      debugId,
      requestId: 'continue-req',
      stopId,
      threadId: 1,
      scope: 'all',
    }) as { state?: string };
    assert.strictEqual(typeof data.state, 'string');
  }),
  success('debug_continue: продолжение выбранного потока', async (ctx) => {
    const { debugId, stopId } = await stoppedDebugSession(ctx, 'continue-thread');
    const data = await callOk(ctx, 'onecdev_debug_continue', {
      debugId,
      requestId: 'continue-thread-req',
      stopId,
      threadId: 1,
      scope: 'thread',
    }) as { state?: string };
    assert.strictEqual(data.state, 'running');
  }),
]);
debugAudit('stop', [
  success('debug_stop: завершение собственного сеанса', async (ctx) => {
    const started = await startDebugSession(ctx, 'stop-1');
    const data = await callOk(ctx, 'onecdev_debug_stop', { debugId: started.debugId, requestId: 'stop-req' }) as { state?: string };
    assert.ok(typeof data.state === 'string');
  }),
  error('debug_stop: чужой debugId', async (ctx) => {
    await callError(ctx, 'onecdev_debug_stop', { debugId: 'foreign', requestId: 'stop-foreign' });
  }),
]);

export const MCP_NO_UI_MATRIX: readonly McpToolAudit[] = [
  ...DIRECT_TOOL_NAMES.map((tool) => {
    const audit = DIRECT_TOOL_AUDITS.get(tool);
    if (!audit) {
      // Заглушка-аудит без сценариев: тест полноты матрицы обязан назвать tool.
      return { tool, group: 'direct' as const, harness: 'cf' as const, scenarios: [] };
    }
    return audit;
  }),
  ...DEBUG_TOOL_NAMES.map((tool) => {
    const audit = DIRECT_TOOL_AUDITS.get(tool);
    if (!audit) {
      return { tool, group: 'debug' as const, harness: 'debug' as const, scenarios: [] };
    }
    return { ...audit, group: 'debug' as const };
  }),
  ...ADD_ROOT_TOOL_NAMES.map((tool) => addScenarioObjects.get(tool)).filter((item): item is McpToolAudit => item !== undefined),
  ...ADD_CHILD_TOOL_NAMES.map((tool) => addScenarioObjects.get(tool)).filter((item): item is McpToolAudit => item !== undefined),
];
