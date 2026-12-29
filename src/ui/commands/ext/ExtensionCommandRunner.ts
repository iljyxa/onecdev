import { withDelayedCancellation } from '../cancellableProgress';
import { consumeCliProgress } from '../../../infra/process/CliProgress';
import { fileProgress, importPhase, uploadPhase } from '../../../domain/ConfigurationProgress';
import type { ReportProgress } from '../../../domain/OperationProgress';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { MetadataNode } from '../../tree/TreeNode';
import type { AgentMessage } from '../../../domain/agent';
import type { McpDecision } from '../../../domain/McpDecisions';
import {
  AgentCommandError,
  AgentOperationService,
  AgentPortConflictError,
  AgentPortRegistry,
  DesignerAgentProcess,
  DesignerAgentSessionManager,
  ProcessDesignerAgentTransportFactory,
  buildDesignerAgentModeArgs,
  isTcpPortAvailable,
  resolveAgentEndpoint,
  verifyAgentPortOwner,
  waitForTcpPort,
  type ConfigurationDumpRequest,
  type DesignerAgentInfoBaseConnection,
  type DesignerAgentConnectionOptions,
} from '../../../infra/agent';
import {
  buildCliSecretEnv,
  describeProcessInterruption,
  extractCliPassword,
  getOrCreate,
  maskSensitiveCliArgs,
  normalizeInfoBasePath,
  resolveV8PathHintFromVersion,
  runProcess,
} from '../../../infra/process';
import { readExtensionListFromDumpFile, resolveDbPassword, type ProjectSecretStorage } from '../../../infra/environment';
import { createImportTempDir as createWorkspaceTempDir } from '../../../infra/fs/WorkspaceTempDir';
import { describeFsError, removePathWithRetries } from '../../../infra/fs/PathRemoval';
import { SELECTIVE_LOAD_SKIPPED } from '../../../infra/repository/SelectiveLoad';
import { classifyPartialLoadRefusal, describeRepositoryLoadRefusal } from '../../../infra/process/PartialLoadRefusal';
import { collectSnapshotProjectFilesAsync, syncDirectorySnapshotAsync } from '../../../infra/agent/DirectorySnapshot';
import { pathKey } from '../../../infra/fs/PathKey';
import { parseJsonObjectText } from '../../../infra/fs/JsonTextFile';
import {
  AgentQuestionDecisionError,
  buildAgentQuestionDecision,
  buildFullSyncFallbackDecision,
  createAgentQuestionResolver,
  extractAgentQuestionText,
} from './configurationInteraction';

export { AgentQuestionDecisionError };
export type { AgentQuestionResolver } from './configurationInteraction';

type NodeArg = MetadataNode | { xmlPath?: string; nodeKind?: string; label?: string };

export interface ConfigurationProgressHooks {
  readonly onProgress?: ReportProgress;
  readonly onProgressMessage?: (message: string) => void;
  readonly silent?: boolean;
  readonly onWarning?: (message: string) => void;
  readonly onFailureReason?: (reason: string) => void;
  readonly onDecisionRequired?: (decision: McpDecision) => void;
  readonly confirmFullSyncFallback?: boolean;
  readonly confirmAgentQuestions?: boolean;
}

export interface ConfigurationImportHooks extends ConfigurationProgressHooks {
  readonly onImportIncomplete?: (reason: string) => void;
  readonly beforeProjectFilesChanged?: (filePaths: string[]) => void;
  readonly assertProjectWriteTarget?: (
    targetPath: string,
    options?: { readonly replaceDirectory?: boolean }
  ) => void;
}

/* c8 ignore start -- внешний CLI-путь импорта: проверка владельца покрыта через DirectorySnapshot/ProjectPathGuard */
function writeCheckOptions(
  hooks: ConfigurationImportHooks | undefined
): { beforeWrite: (directory: string) => void } {
  return {
    beforeWrite: (directory: string) => {
      hooks?.assertProjectWriteTarget?.(directory, { replaceDirectory: true });
    },
  };
}
/* c8 ignore stop */

export interface ConnectionParams {
  infoBasePath?: string;
  infoBaseServer?: string;
  infoBaseRef?: string;
  userName?: string;
  password?: string;
  v8Path?: string;
}

export interface AgentCommandSettings {
  readonly host: string;
  readonly listenAddress: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly privateKeyPath: string;
  readonly visible: boolean;
  readonly autoStart: boolean;
  readonly agentModeArgs: readonly string[];
  readonly progressInterval: number;
  readonly startupTimeoutMs: number;
}

interface RunAgentOptions {
  readonly progressTitle: string;
  readonly progressStartMessage: string;
  readonly successMessage: string;
  readonly errorTitle: string;
  readonly showSuccessMessage?: boolean;
  readonly workspaceFolder: vscode.WorkspaceFolder;
  readonly outputChannel: vscode.OutputChannel;
  readonly secrets: ProjectSecretStorage;
  readonly rootPath: string;
  readonly hooks?: ConfigurationImportHooks;
  readonly onProgressMessage?: (message: string) => void;
}

export interface RunCliOptions {
  readonly onProgress?: ReportProgress;
  cliArgs: string[];
  progressTitle: string;
  progressStartMessage: string;
  successMessage: string;
  errorTitle: string;
  /** Человекочитаемое описание операции для текста причины ошибки */
  failureOperation?: string;
  logPrefix: string;
  showSuccessMessage?: boolean;
  /** Если false — popup с ошибкой не показывается, ответственность за UX-обработку у вызывающей стороны. */
  showErrorMessage?: boolean;
  /** Колбэк получает извлечённую причину при сбое. Вызывается до показа popup'а (если он включён). */
  onFailureReason?: (reason: string) => void;
  /** Колбэк получает нейтральное описание штатного прерывания/отмены процесса. */
  onInterruption?: (reason: string) => void;
  /** Подавляет уведомления о прерывании, успехе и ошибке; прогресс остаётся пассивным. */
  silent?: boolean;
  afterSuccess?: () => Promise<void>;
  onProgressMessage?: (message: string) => void;
}

interface CachedAgentService {
  readonly service: AgentOperationService;
  readonly sessions: DesignerAgentSessionManager;
  readonly process?: DesignerAgentProcess;
}

export interface InteractiveDesignerAgentService {
  readonly service: AgentOperationService;
  readonly forceDisconnect: boolean;
}

// Кэшируем именно промис сервиса (а не готовый сервис), чтобы параллельные
// запросы с одним ключом не запускали конфигуратор/подключение дважды (TOCTOU).
const agentServices = new Map<string, Promise<CachedAgentService>>();
const agentPortRegistry = new AgentPortRegistry();

let statusBarItem: vscode.StatusBarItem | undefined;
let clearStatusTimer: NodeJS.Timeout | undefined;
// Счётчик активных операций: параллельные операции делят один статус-бар-синглтон,
// поэтому скрывать его по таймеру можно только когда завершилась ПОСЛЕДНЯЯ (count → 0).
let activeOperationCount = 0;

export function isAgentConfigurationOperationMode(workspaceFolder?: vscode.WorkspaceFolder): boolean {
  const config = workspaceFolder
    ? vscode.workspace.getConfiguration('onecdev.configuration', workspaceFolder.uri)
    : vscode.workspace.getConfiguration('onecdev.configuration');
  return config.get<string>('operationMode', 'batch') === 'agent';
}

/**
 * Единая точка создания/переиспользования кэшированного сервиса агента.
 * getOrCreate кладёт промис в map до await (TOCTOU-защита), а при ошибке старта
 * удаляет ключ, чтобы неудачная попытка не «отравляла» кэш навсегда.
 */
function ensureAgentService(
  workspaceRoot: string,
  factory: () => Promise<CachedAgentService>
): Promise<CachedAgentService> {
  const key = getAgentServiceCacheKey(workspaceRoot);
  const entry = getOrCreate(agentServices, key, factory);
  // Помечаем промис его значением для синхронного геттера getCachedAgentOperationService.
  void entry.then((value) => resolvedServices.set(entry, value.service), () => undefined);
  return entry;
}

export function getAgentServiceCacheKey(workspaceRoot: string): string {
  return pathKey(workspaceRoot);
}

export function getCachedAgentOperationService(workspaceFolder: vscode.WorkspaceFolder): AgentOperationService | undefined {
  const key = getAgentServiceCacheKey(workspaceFolder.uri.fsPath);
  const cached = agentServices.get(key);
  if (!cached) {
    return undefined;
  }
  // Синхронный геттер отдаёт сервис, только если промис старта уже успешно
  // разрешён (значение попало в resolvedServices при создании через ensureAgentService).
  return resolvedServices.get(cached);
}

// Слабое сопоставление «промис старта → готовый сервис» для синхронного геттера:
// как только промис разрешается успешно, кладём сюда его значение.
const resolvedServices = new WeakMap<Promise<CachedAgentService>, AgentOperationService>();

export async function disposeCachedAgentOperationServices(workspaceRoot?: string): Promise<void> {
  const scopedKey = workspaceRoot === undefined ? undefined : getAgentServiceCacheKey(workspaceRoot);
  if (scopedKey === undefined) {
    // Статус-бар создаётся лениво при begin/update/end и не попадает в context.subscriptions,
    // поэтому освобождаем его здесь — на общем пути остановки расширения.
    if (clearStatusTimer) {
      clearTimeout(clearStatusTimer);
      clearStatusTimer = undefined;
    }
    statusBarItem?.dispose();
    statusBarItem = undefined;
    activeOperationCount = 0;
  }

  const scopedEntry = scopedKey === undefined ? undefined : agentServices.get(scopedKey);
  const entries = scopedKey === undefined ? [...agentServices.values()] : scopedEntry ? [scopedEntry] : [];
  if (scopedKey === undefined) {
    agentServices.clear();
  } else {
    agentServices.delete(scopedKey);
  }
  await Promise.all(entries.map(async (entryPromise) => {
    // Зафейленный промис старта не должен ронять остановку расширения.
    const entry = await entryPromise.catch(() => undefined);
    if (!entry) {
      return;
    }
    try {
      await entry.sessions.disposeAll();
    } finally {
      await entry.process?.stop();
    }
  }));
  if (workspaceRoot === undefined) {
    agentPortRegistry.clear();
  } else {
    agentPortRegistry.release(workspaceRoot);
  }
}

export async function getAgentOperationServiceForInteractiveDesigner(
  workspaceFolder: vscode.WorkspaceFolder,
  outputChannel: vscode.OutputChannel,
  secrets: ProjectSecretStorage
): Promise<InteractiveDesignerAgentService | undefined> {
  const cached = getCachedAgentOperationService(workspaceFolder);
  if (cached) {
    return { service: cached, forceDisconnect: false };
  }

  const workspaceRoot = workspaceFolder.uri.fsPath;
  try {
    // Сигнальным исключением помечаем случай «агент не найден» — тогда ключ
    // не должен осесть в кэше отравленным, и getOrCreate его удалит.
    const entry = await ensureAgentService(workspaceRoot, async () => {
      const settingsPath = resolveSettingsPath(workspaceRoot, workspaceRoot);
      const connection = await resolveConnectionFromSettings(settingsPath, secrets);
      const agentSettings = readAgentCommandSettings(connection, workspaceFolder);
      reserveAgentEndpoint(workspaceFolder, agentSettings);
      try {
        const portOpened = await waitForTcpPort({
          host: agentSettings.host,
          port: agentSettings.port,
          timeoutMs: 500,
        });
        if (!portOpened) {
          throw new AgentPortNotOpenError();
        }
        outputChannel.appendLine(
          `[agent] Найден запущенный агент конфигуратора: ${agentSettings.host}:${String(agentSettings.port)}.`
        );
        return createAgentOperationServiceEntry(workspaceRoot, agentSettings);
      } catch (error) {
        agentPortRegistry.release(workspaceRoot);
        throw error;
      }
    });
    return { service: entry.service, forceDisconnect: true };
  } catch (error) {
    if (error instanceof AgentPortNotOpenError) {
      return undefined;
    }
    if (error instanceof AgentPortConflictError) {
      outputChannel.appendLine(`[agent][error] ${error.message}`);
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    outputChannel.appendLine(`[agent][warn] Не удалось проверить запущенный агент конфигуратора: ${message}`);
    return undefined;
  }
}

/** Внутренний сигнал: агент не слушает порт — не ошибка старта, а «нет агента». */
class AgentPortNotOpenError extends Error {
  constructor() {
    super('агент конфигуратора не обнаружен на порту');
    this.name = 'AgentPortNotOpenError';
  }
}

export function extractExtensionTarget(node: NodeArg): { extensionName: string; extensionRoot: string } | null {
  const nodeKind = node.nodeKind;
  const xmlPath = node.xmlPath;
  const rawLabel = (node as MetadataNode).label;
  const extensionName = typeof rawLabel === 'string' ? rawLabel : rawLabel?.label ?? '';
  if (nodeKind !== 'extension' || !xmlPath || !extensionName) {
    return null;
  }
  return {
    extensionName,
    extensionRoot: path.dirname(xmlPath),
  };
}

export async function runDecompileExtension(
  extensionName: string,
  extensionRoot: string,
  workspaceFolder: vscode.WorkspaceFolder,
  outputChannel: vscode.OutputChannel,
  secrets: ProjectSecretStorage,
  hooks?: ConfigurationImportHooks
): Promise<boolean> {
  if (!isAgentConfigurationOperationMode(workspaceFolder)) {
    return runBatchDecompileExtension(extensionName, extensionRoot, workspaceFolder, outputChannel, secrets, hooks);
  }

  return runAgentConfigurationOperation(
    {
      progressTitle: `Выгрузка расширения ${extensionName} во внутренний XML`,
      progressStartMessage: 'Импорт расширения через агент...',
      successMessage: `Импорт расширения "${extensionName}" успешно завершен.`,
      errorTitle: `Ошибка импорта расширения "${extensionName}".`,
      showSuccessMessage: false,
      workspaceFolder,
      outputChannel,
      secrets,
      hooks,
      rootPath: extensionRoot,
    },
    async (service, operationHooks) => {
      await service.importFromDatabase(
        { kind: 'cfe', name: extensionName, rootPath: extensionRoot, extensionName },
        operationHooks
      );
    }
  );
}

export async function runDecompileMainConfiguration(
  configName: string,
  configRoot: string,
  workspaceFolder: vscode.WorkspaceFolder,
  outputChannel: vscode.OutputChannel,
  secrets: ProjectSecretStorage,
  hooks?: ConfigurationImportHooks
): Promise<boolean> {
  if (!isAgentConfigurationOperationMode(workspaceFolder)) {
    return runBatchDecompileMainConfiguration(configName, configRoot, workspaceFolder, outputChannel, secrets, hooks);
  }

  return runAgentConfigurationOperation(
    {
      progressTitle: `Выгрузка основной конфигурации ${configName} во внутренний XML`,
      progressStartMessage: 'Импорт основной конфигурации через агент...',
      successMessage: `Импорт основной конфигурации "${configName}" успешно завершён.`,
      errorTitle: `Ошибка импорта основной конфигурации "${configName}".`,
      showSuccessMessage: false,
      workspaceFolder,
      outputChannel,
      secrets,
      hooks,
      rootPath: configRoot,
    },
    async (service, operationHooks) => {
      await service.importFromDatabase(
        { kind: 'cf', name: configName, rootPath: configRoot },
        operationHooks
      );
    }
  );
}

export async function runApplyDatabaseConfiguration(
  target: {
    kind: 'cf' | 'cfe';
    name: string;
    rootPath: string;
    extensionName?: string;
  },
  workspaceFolder: vscode.WorkspaceFolder,
  outputChannel: vscode.OutputChannel,
  secrets: ProjectSecretStorage,
  showSuccessMessage = false,
  options?: { readonly silent?: boolean; readonly hooks?: ConfigurationProgressHooks }
): Promise<boolean> {
  const baseHooks = options?.hooks;
  const silent = options?.silent === true || baseHooks?.silent === true;
  const hooks = silent && baseHooks?.silent !== true
    ? { ...baseHooks, silent: true }
    : baseHooks;
  if (!isAgentConfigurationOperationMode(workspaceFolder)) {
    return runBatchApplyDatabaseConfiguration(target, workspaceFolder, outputChannel, secrets, showSuccessMessage, hooks);
  }

  const targetLabel = target.kind === 'cfe'
    ? `расширения ${target.name}`
    : `конфигурации ${target.name}`;

  return runAgentConfigurationOperation(
    {
      progressTitle: `Обновление ${targetLabel} в БД`,
      progressStartMessage: 'Применение изменений конфигурации через агент...',
      successMessage: `Обновление ${targetLabel} в БД успешно завершено.`,
      errorTitle: `Ошибка обновления ${targetLabel} в БД.`,
      showSuccessMessage: silent ? false : showSuccessMessage,
      workspaceFolder,
      outputChannel,
      secrets,
      rootPath: target.rootPath,
      hooks,
    },
    async (service, operationHooks) => {
      await service.updateDatabaseConfiguration(target, operationHooks);
    }
  );
}

export async function runCompileExtension(
  extensionName: string,
  extensionRoot: string,
  workspaceFolder: vscode.WorkspaceFolder,
  outputChannel: vscode.OutputChannel,
  secrets: ProjectSecretStorage,
  showSuccessMessage = true,
  hooks?: ConfigurationProgressHooks
): Promise<boolean> {
  if (!isAgentConfigurationOperationMode(workspaceFolder)) {
    return runBatchCompileExtension(extensionName, extensionRoot, workspaceFolder, outputChannel, secrets, showSuccessMessage, hooks);
  }

  return runAgentConfigurationOperation(
    {
      progressTitle: `Полное обновление расширения ${extensionName} в БД`,
      progressStartMessage: 'Загрузка исходников через агент, применение изменений...',
      successMessage: `Полное обновление расширения "${extensionName}" успешно завершено.`,
      errorTitle: `Ошибка загрузки или применения расширения "${extensionName}" в БД.`,
      showSuccessMessage,
      hooks,
      workspaceFolder,
      outputChannel,
      secrets,
      rootPath: extensionRoot,
    },
    async (service, operationHooks) => {
      await service.loadFullAndUpdate(
        { kind: 'cfe', name: extensionName, rootPath: extensionRoot, extensionName },
        operationHooks
      );
    }
  );
}

export async function runUpdateExtension(
  extensionName: string,
  extensionRoot: string,
  workspaceFolder: vscode.WorkspaceFolder,
  outputChannel: vscode.OutputChannel,
  secrets: ProjectSecretStorage,
  showSuccessMessage = true,
  hooks?: ConfigurationProgressHooks,
  selection?: readonly string[]
): Promise<boolean> {
  if (!isAgentConfigurationOperationMode(workspaceFolder)) {
    return runBatchUpdateExtension(extensionName, extensionRoot, workspaceFolder, outputChannel, secrets, showSuccessMessage, hooks, selection);
  }

  return runAgentConfigurationOperation(
    {
      progressTitle: `Обновление расширения ${extensionName} в БД`,
      progressStartMessage: 'Поиск и загрузка изменённых файлов через агент...',
      successMessage: `Обновление расширения "${extensionName}" в БД успешно завершено.`,
      errorTitle: `Ошибка обновления расширения "${extensionName}" в БД.`,
      showSuccessMessage,
      hooks,
      workspaceFolder,
      outputChannel,
      secrets,
      rootPath: extensionRoot,
    },
    async (service, operationHooks) => {
      await service.loadChangedAndUpdate(
        { kind: 'cfe', name: extensionName, rootPath: extensionRoot, extensionName },
        operationHooks, selection
      );
    }
  );
}

export async function runUpdateMainConfiguration(
  configName: string,
  configRoot: string,
  workspaceFolder: vscode.WorkspaceFolder,
  outputChannel: vscode.OutputChannel,
  secrets: ProjectSecretStorage,
  showSuccessMessage = true,
  hooks?: ConfigurationProgressHooks,
  selection?: readonly string[]
): Promise<boolean> {
  if (!isAgentConfigurationOperationMode(workspaceFolder)) {
    return runBatchUpdateMainConfiguration(configName, configRoot, workspaceFolder, outputChannel, secrets, showSuccessMessage, hooks, selection);
  }

  return runAgentConfigurationOperation(
    {
      progressTitle: `Обновление конфигурации ${configName} в БД`,
      progressStartMessage: 'Поиск и загрузка изменённых файлов через агент...',
      successMessage: `Обновление конфигурации "${configName}" в БД успешно завершено.`,
      errorTitle: `Ошибка обновления конфигурации "${configName}" в БД.`,
      showSuccessMessage,
      hooks,
      workspaceFolder,
      outputChannel,
      secrets,
      rootPath: configRoot,
    },
    async (service, operationHooks) => {
      await service.loadChangedAndUpdate(
        { kind: 'cf', name: configName, rootPath: configRoot },
        operationHooks, selection
      );
    }
  );
}

/** Значение `-Mode` внутреннего CLI `export-configuration` для каждого вида выгрузки. */
const EXPORT_CLI_MODE: Readonly<Record<ConfigurationDumpRequest['mode'], string>> = {
  partial: 'Partial',
  'update-info': 'UpdateInfo',
  full: 'Full',
};

/** Аргументы `export-configuration` для выгрузки во временный каталог (пакетный режим). */
export function buildExportToTempCliArgs(
  target: { kind: 'cf' | 'cfe'; extensionName?: string },
  request: ConfigurationDumpRequest,
  tempDir: string,
  projectRoot: string,
  connectionArgs: readonly string[]
): string[] {
  return [
    'export-configuration',
    '-ProjectRoot', projectRoot,
    '-Target', target.kind,
    '-ConfigDir', tempDir,
    '-Mode', EXPORT_CLI_MODE[request.mode],
    ...(request.mode === 'partial' ? ['-Objects', request.fullNames.join(',')] : []),
    ...(target.kind === 'cfe' && target.extensionName ? ['-Extension', target.extensionName] : []),
    ...connectionArgs,
  ];
}

async function runBatchDecompileExtension(
  extensionName: string,
  extensionRoot: string,
  workspaceFolder: vscode.WorkspaceFolder,
  outputChannel: vscode.OutputChannel,
  secrets: ProjectSecretStorage,
  hooks?: ConfigurationImportHooks
): Promise<boolean> {
  const settingsPath = resolveSettingsPath(workspaceFolder.uri.fsPath, extensionRoot);
  const connection = await resolveConnectionFromSettings(settingsPath, secrets);
  const tempRoot = createWorkspaceTempDir(workspaceFolder.uri.fsPath, 'import-ext-');
  const tempConfigDir = path.join(tempRoot, 'cfe', extensionName);
  fs.mkdirSync(tempConfigDir, { recursive: true });
  const cliArgs = buildExportToTempCliArgs(
    { kind: 'cfe', extensionName }, { mode: 'full' }, tempConfigDir, workspaceFolder.uri.fsPath, buildConnectionCliArgs(connection)
  );
  hooks?.onProgress?.(importPhase(2, 'выгрузка из базы'));
  try {
    return await runInternalCliCommand(
      {
        cliArgs,
        progressTitle: `Выгрузка расширения ${extensionName} во внутренний XML`,
        progressStartMessage: 'Импорт расширения: выгрузка во временный каталог...',
        successMessage: `Импорт расширения "${extensionName}" успешно завершен.`,
        errorTitle: `Ошибка импорта расширения "${extensionName}".`,
        failureOperation: 'импорте расширения',
        logPrefix: 'export-configuration',
        showSuccessMessage: hooks?.silent === true ? false : !hooks?.onProgress,
        silent: hooks?.silent === true,
        onFailureReason: hooks?.onFailureReason,
        onInterruption: hooks?.onFailureReason,
        onProgress: hooks?.onProgress,
        onProgressMessage: hooks?.onProgressMessage,
        afterSuccess: async () => {
          const reportFiles = fileProgress(hooks?.onProgress, importPhase(3, 'перенос файлов'));
          const changedProjectFiles = await collectSnapshotProjectFilesAsync(tempConfigDir, extensionRoot);
          hooks?.onProgressMessage?.(`замена файлов выгрузки: ${String(changedProjectFiles.length)}`);
          hooks?.beforeProjectFilesChanged?.(changedProjectFiles);
          await yieldToUi();
          /* c8 ignore next -- внешний CLI-путь импорта: проверка владельца покрыта через DirectorySnapshot/ProjectPathGuard */
          await syncDirectorySnapshotAsync(tempConfigDir, extensionRoot, reportFiles, writeCheckOptions(hooks));
          hooks?.beforeProjectFilesChanged?.(changedProjectFiles);
          hooks?.onProgressMessage?.('обновление кэша метаданных');
          await refreshConfigurationHashCache('cfe', extensionName, extensionRoot, workspaceFolder, outputChannel, hooks);
        },
      },
      workspaceFolder,
      outputChannel
    );
  } finally {
    removeTempDir(tempRoot, outputChannel);
  }
}

export interface ListConnectedDatabaseExtensionsOptions {
  /** MCP-режим: без уведомлений UI и записей в outputChannel (пути и хвост ошибки не утекают). */
  readonly silent?: boolean;
}

/**
 * Возвращает список имён расширений, подключённых к базе проекта, через
 * внутренний CLI (`list-db-extensions` → Конфигуратор). Если подключение к базе
 * не настроено (нет env.json/`--ibconnection`) или CLI завершился ошибкой —
 * возвращает `undefined`, чтобы вызывающая сторона откатилась на ручной ввод.
 */
/* c8 ignore start -- спавн node-CLI и реального Конфигуратора не юнит-тестируется в CI (правило CLAUDE.md №4); тестируемая логика разбора списка вынесена в infra/environment/ExtensionListParser */
export async function listConnectedDatabaseExtensions(
  workspaceFolder: vscode.WorkspaceFolder,
  outputChannel: vscode.OutputChannel,
  secrets: ProjectSecretStorage,
  options?: ListConnectedDatabaseExtensionsOptions
): Promise<string[] | undefined> {
  const silent = options?.silent === true;
  const logChannel = silent
    ? { appendLine: (): void => undefined, show: (): void => undefined } as unknown as vscode.OutputChannel
    : outputChannel;
  const settingsPath = resolveProjectSettingsPath(workspaceFolder.uri.fsPath);
  let connection: ConnectionParams;
  try {
    connection = await resolveConnectionFromSettings(settingsPath, secrets);
  } catch {
    return undefined;
  }

  const tempRoot = createWorkspaceTempDir(workspaceFolder.uri.fsPath, 'list-ext-');
  const resultFile = path.join(tempRoot, 'extensions.txt');
  try {
    const cliArgs = [
      'list-db-extensions',
      '-ProjectRoot',
      workspaceFolder.uri.fsPath,
      '-ResultFile',
      resultFile,
      ...buildConnectionCliArgs(connection),
    ];
    const ok = await runInternalCliCommand(
      {
        cliArgs,
        progressTitle: 'Получение списка расширений базы',
        progressStartMessage: 'Запрос списка расширений из базы...',
        successMessage: 'Список расширений базы получен.',
        errorTitle: 'Не удалось получить список расширений базы.',
        failureOperation: 'получении списка расширений базы',
        logPrefix: 'list-db-extensions',
        showSuccessMessage: false,
        showErrorMessage: false,
        silent,
      },
      workspaceFolder,
      logChannel
    );
    if (!ok) {
      return undefined;
    }
    return readExtensionListFromDumpFile(resultFile);
  } finally {
    removeTempDir(tempRoot, logChannel);
  }
}
/* c8 ignore stop */

async function runBatchDecompileMainConfiguration(
  configName: string,
  configRoot: string,
  workspaceFolder: vscode.WorkspaceFolder,
  outputChannel: vscode.OutputChannel,
  secrets: ProjectSecretStorage,
  hooks?: ConfigurationImportHooks
): Promise<boolean> {
  const settingsPath = resolveSettingsPath(workspaceFolder.uri.fsPath, configRoot);
  const connection = await resolveConnectionFromSettings(settingsPath, secrets);
  const tempRoot = createWorkspaceTempDir(workspaceFolder.uri.fsPath, 'import-cf-');
  const tempConfigDir = path.join(tempRoot, 'cf');
  fs.mkdirSync(tempConfigDir, { recursive: true });
  const cliArgs = buildExportToTempCliArgs(
    { kind: 'cf' }, { mode: 'full' }, tempConfigDir, workspaceFolder.uri.fsPath, buildConnectionCliArgs(connection)
  );
  hooks?.onProgress?.(importPhase(2, 'выгрузка из базы'));
  try {
    return await runInternalCliCommand(
      {
        cliArgs,
        progressTitle: `Выгрузка основной конфигурации ${configName} во внутренний XML`,
        progressStartMessage: 'Импорт основной конфигурации: выгрузка во временный каталог...',
        successMessage: `Импорт основной конфигурации "${configName}" успешно завершён.`,
        errorTitle: `Ошибка импорта основной конфигурации "${configName}".`,
        failureOperation: 'импорте основной конфигурации',
        logPrefix: 'export-configuration',
        showSuccessMessage: hooks?.silent === true ? false : !hooks?.onProgress,
        silent: hooks?.silent === true,
        onFailureReason: hooks?.onFailureReason,
        onInterruption: hooks?.onFailureReason,
        onProgress: hooks?.onProgress,
        onProgressMessage: hooks?.onProgressMessage,
        afterSuccess: async () => {
          const reportFiles = fileProgress(hooks?.onProgress, importPhase(3, 'перенос файлов'));
          const changedProjectFiles = await collectSnapshotProjectFilesAsync(tempConfigDir, configRoot);
          hooks?.onProgressMessage?.(`замена файлов выгрузки: ${String(changedProjectFiles.length)}`);
          hooks?.beforeProjectFilesChanged?.(changedProjectFiles);
          await yieldToUi();
          /* c8 ignore next -- внешний CLI-путь импорта: проверка владельца покрыта через DirectorySnapshot/ProjectPathGuard */
          await syncDirectorySnapshotAsync(tempConfigDir, configRoot, reportFiles, writeCheckOptions(hooks));
          hooks?.beforeProjectFilesChanged?.(changedProjectFiles);
          hooks?.onProgressMessage?.('обновление кэша метаданных');
          await refreshConfigurationHashCache('cf', '', configRoot, workspaceFolder, outputChannel, hooks);
        },
      },
      workspaceFolder,
      outputChannel
    );
  } finally {
    removeTempDir(tempRoot, outputChannel);
  }
}

async function runBatchApplyDatabaseConfiguration(
  target: {
    kind: 'cf' | 'cfe';
    name: string;
    rootPath: string;
    extensionName?: string;
  },
  workspaceFolder: vscode.WorkspaceFolder,
  outputChannel: vscode.OutputChannel,
  secrets: ProjectSecretStorage,
  showSuccessMessage: boolean,
  hooks?: ConfigurationProgressHooks
): Promise<boolean> {
  const settingsPath = resolveSettingsPath(workspaceFolder.uri.fsPath, target.rootPath);
  const connection = await resolveConnectionFromSettings(settingsPath, secrets);
  const cliArgs = [
    'update-configuration',
    ...(target.kind === 'cfe' && target.extensionName ? ['-Extension', target.extensionName] : []),
    ...buildConnectionCliArgs(connection),
  ];

  const targetLabel = target.kind === 'cfe'
    ? `расширения ${target.name}`
    : `конфигурации ${target.name}`;

  return runInternalCliCommand(
    {
      cliArgs,
      progressTitle: `Обновление ${targetLabel} в БД`,
      progressStartMessage: 'Применение изменений конфигурации в базе...',
      successMessage: `Обновление ${targetLabel} в БД успешно завершено.`,
      errorTitle: `Ошибка обновления ${targetLabel} в БД.`,
      failureOperation: `обновлении ${targetLabel} в базе`,
      logPrefix: 'update-configuration',
      showSuccessMessage: hooks?.silent === true ? false : showSuccessMessage,
      silent: hooks?.silent === true,
      onFailureReason: hooks?.onFailureReason,
      onInterruption: hooks?.onFailureReason,
    },
    workspaceFolder,
    outputChannel
  );
}

const FULL_SYNC_CONFIRM_BUTTON = 'Выполнить полную загрузку';

/**
 * Детальный текст отказа частичной загрузки: отказ хранилища (объект не захвачен,
 * конфигурация помещена в хранилище) полной загрузкой не обойти (#113).
 */
function fullSyncFallbackDetail(targetLabel: string, failureReason: string): string {
  const isMismatch = classifyPartialLoadRefusal(failureReason).kind === 'configuration-id-mismatch';
  return isMismatch
    ? `Идентификатор конфигурации в файлах не совпадает с идентификатором базы — частичная загрузка платформой запрещена. Это типично для первой синхронизации с базой или после её пересоздания.\n\nПолная загрузка перезапишет конфигурацию базы исходниками из ${targetLabel}.`
    : `Причина:\n${failureReason}\n\nПолная загрузка перезапишет конфигурацию базы исходниками из ${targetLabel}.`;
}

/**
 * Решает, переходить ли к полной загрузке после отказа частичной. В UI показывает
 * модальное предложение; в неинтерактивном MCP-режиме отказ хранилища идёт в
 * warning/error, а без `confirmFullSyncFallback === true` возвращает decision-required.
 */
async function resolveFullSyncFallback(
  targetLabel: string,
  failureReason: string,
  outputChannel: vscode.OutputChannel,
  hooks?: ConfigurationProgressHooks
): Promise<boolean> {
  const nonInteractive = hooks?.silent === true
    || hooks?.confirmFullSyncFallback !== undefined
    || hooks?.confirmAgentQuestions !== undefined;
  const refusal = classifyPartialLoadRefusal(failureReason);
  const repositoryMessage = describeRepositoryLoadRefusal(refusal, targetLabel);
  if (repositoryMessage) {
    outputChannel.appendLine(`[update-configuration] ${repositoryMessage}`);
    if (nonInteractive) {
      hooks.onWarning?.(repositoryMessage);
      hooks.onFailureReason?.(repositoryMessage);
      return false;
    }
    void vscode.window.showErrorMessage(repositoryMessage, 'Открыть журнал').then((action) => {
      if (action === 'Открыть журнал') {
        outputChannel.show(true);
      }
    });
    return false;
  }
  outputChannel.appendLine(
    `[update-configuration] Частичная загрузка ${targetLabel} недоступна, запрашиваю подтверждение полной загрузки.`
  );
  if (nonInteractive) {
    if (hooks.confirmFullSyncFallback === true) {
      outputChannel.appendLine('[update-configuration] Полная загрузка подтверждена параметром confirm.');
      return true;
    }
    outputChannel.appendLine('[update-configuration] Требуется решение о полной загрузке.');
    hooks.onDecisionRequired?.(buildFullSyncFallbackDecision(
      targetLabel,
      failureReason,
      fullSyncFallbackDetail(targetLabel, failureReason)
    ));
    return false;
  }
  const confirmed = await confirmFullSyncFallback(targetLabel, failureReason, outputChannel);
  if (!confirmed) {
    outputChannel.appendLine('[update-configuration] Полная загрузка отклонена пользователем.');
  }
  return confirmed;
}

async function confirmFullSyncFallback(
  targetLabel: string,
  failureReason: string,
  outputChannel: vscode.OutputChannel
): Promise<boolean> {
  const detail = fullSyncFallbackDetail(targetLabel, failureReason);

  const choice = await vscode.window.showWarningMessage(
    `Не удалось выполнить быструю загрузку изменений ${targetLabel}. Выполнить полную загрузку?`,
    {
      modal: true,
      detail,
    },
    FULL_SYNC_CONFIRM_BUTTON,
    'Открыть журнал'
  );

  if (choice === 'Открыть журнал') {
    outputChannel.show(true);
    return false;
  }
  return choice === FULL_SYNC_CONFIRM_BUTTON;
}

async function runBatchCompileExtension(
  extensionName: string,
  extensionRoot: string,
  workspaceFolder: vscode.WorkspaceFolder,
  outputChannel: vscode.OutputChannel,
  secrets: ProjectSecretStorage,
  showSuccessMessage: boolean,
  hooks?: ConfigurationProgressHooks
): Promise<boolean> {
  const settingsPath = resolveSettingsPath(workspaceFolder.uri.fsPath, extensionRoot);
  const connection = await resolveConnectionFromSettings(settingsPath, secrets);
  const cliArgs = [
    'sync-configuration-full',
    '-ProjectRoot',
    workspaceFolder.uri.fsPath,
    '-Target',
    'cfe',
    '-ConfigDir',
    extensionRoot,
    '-Extension',
    extensionName,
    ...buildConnectionCliArgs(connection),
  ];
  return runInternalCliCommand(
    {
      cliArgs,
      progressTitle: `Полное обновление расширения ${extensionName} в БД`,
      progressStartMessage: 'Загрузка исходников, применение изменений...',
      successMessage: `Полное обновление расширения "${extensionName}" успешно завершено.`,
      errorTitle: `Ошибка загрузки или применения расширения "${extensionName}" в БД.`,
      failureOperation: 'полном обновлении расширения',
      logPrefix: 'sync-configuration-full',
      onProgress: hooks?.onProgress,
      onProgressMessage: hooks?.onProgressMessage,
      silent: hooks?.silent === true,
      onFailureReason: hooks?.onFailureReason,
      onInterruption: hooks?.onFailureReason,
      showSuccessMessage: hooks?.silent === true ? false : showSuccessMessage,
    },
    workspaceFolder,
    outputChannel
  );
}

async function runBatchUpdateExtension(
  extensionName: string,
  extensionRoot: string,
  workspaceFolder: vscode.WorkspaceFolder,
  outputChannel: vscode.OutputChannel,
  secrets: ProjectSecretStorage,
  showSuccessMessage: boolean,
  hooks?: ConfigurationProgressHooks,
  selection?: readonly string[]
): Promise<boolean> {
  const settingsPath = resolveSettingsPath(workspaceFolder.uri.fsPath, extensionRoot);
  const connection = await resolveConnectionFromSettings(settingsPath, secrets);
  const importChangedFilesArgs = [
    'import-git-changes',
    ...(selection ? ['-SelectedObjects', JSON.stringify(selection)] : []),
    '-ProjectRoot',
    workspaceFolder.uri.fsPath,
    '-Target',
    'cfe',
    '-ConfigDir',
    extensionRoot,
    '-Extension',
    extensionName,
    ...buildConnectionCliArgs(connection),
  ];
  const importStatus = { failureReason: '', selectionSkipped: false };
  const imported = await runInternalCliCommand(
    {
      cliArgs: importChangedFilesArgs,
      progressTitle: `Подготовка обновления ${extensionName}`,
      progressStartMessage: 'Поиск и загрузка изменённых файлов XML/BSL по хеш-кэшу...',
      successMessage: `Изменённые файлы расширения "${extensionName}" загружены по хеш-кэшу.`,
      errorTitle: `Ошибка загрузки изменённых файлов расширения "${extensionName}" по хеш-кэшу.`,
      failureOperation: 'быстрой загрузке изменённых файлов',
      logPrefix: 'import-git-changes',
      showSuccessMessage: false,
      showErrorMessage: Boolean(selection) && hooks?.silent !== true,
      silent: hooks?.silent === true,
      onFailureReason: (reason) => {
        importStatus.failureReason = reason;
        hooks?.onFailureReason?.(reason);
      },
      onInterruption: hooks?.onFailureReason,
      onProgress: hooks?.onProgress,
      onProgressMessage: (message) => {
        if (message === SELECTIVE_LOAD_SKIPPED) { importStatus.selectionSkipped = true; }
        hooks?.onProgressMessage?.(message);
      },
    },
    workspaceFolder,
    outputChannel
  );
  if (!imported) {
    if (selection || !importStatus.failureReason) { return false; }
    if (!await resolveFullSyncFallback(`расширения "${extensionName}"`, importStatus.failureReason, outputChannel, hooks)) {
      return false;
    }
    hooks?.onProgress?.(uploadPhase(2, 'переход к полной загрузке'));
    const fallbackArgs = [
      'sync-configuration-full',
      '-ProjectRoot',
      workspaceFolder.uri.fsPath,
      '-Target',
      'cfe',
      '-ConfigDir',
      extensionRoot,
      '-Extension',
      extensionName,
      ...buildConnectionCliArgs(connection),
    ];
    return runInternalCliCommand(
      {
        cliArgs: fallbackArgs,
        progressTitle: `Обновление расширения ${extensionName} (полная загрузка)`,
        progressStartMessage: 'Выполняется полная синхронизация исходников и применение в базе...',
        successMessage: `Обновление расширения "${extensionName}" завершено через полную загрузку.`,
        errorTitle: `Ошибка полной загрузки расширения "${extensionName}".`,
        failureOperation: 'полной загрузке расширения',
        logPrefix: 'sync-configuration-full',
        showSuccessMessage: hooks?.silent === true ? false : showSuccessMessage,
        silent: hooks?.silent === true,
        onFailureReason: hooks?.onFailureReason,
        onInterruption: hooks?.onFailureReason,
        onProgress: hooks?.onProgress,
        onProgressMessage: hooks?.onProgressMessage,
      },
      workspaceFolder,
      outputChannel
    );
  }

  if (selection && importStatus.selectionSkipped) { return true; }
  hooks?.onProgress?.(uploadPhase(4, 'применение изменений в базе'));
  const updateArgs = [
    'update-configuration',
    '-Extension',
    extensionName,
    ...buildConnectionCliArgs(connection),
  ];
  return runInternalCliCommand(
    {
      cliArgs: updateArgs,
      progressTitle: `Обновление расширения ${extensionName} в БД`,
      progressStartMessage: 'Применение загруженных изменений в базе...',
      successMessage: `Обновление расширения "${extensionName}" в БД успешно завершено.`,
      errorTitle: `Ошибка обновления расширения "${extensionName}" в БД.`,
      failureOperation: 'обновлении расширения',
      logPrefix: 'update-configuration',
      showSuccessMessage: hooks?.silent === true ? false : showSuccessMessage,
      silent: hooks?.silent === true,
      onFailureReason: hooks?.onFailureReason,
      onInterruption: hooks?.onFailureReason,
      onProgress: hooks?.onProgress,
      onProgressMessage: hooks?.onProgressMessage,
    },
    workspaceFolder,
    outputChannel
  );
}

async function runBatchUpdateMainConfiguration(
  configName: string,
  configRoot: string,
  workspaceFolder: vscode.WorkspaceFolder,
  outputChannel: vscode.OutputChannel,
  secrets: ProjectSecretStorage,
  showSuccessMessage: boolean,
  hooks?: ConfigurationProgressHooks,
  selection?: readonly string[]
): Promise<boolean> {
  const settingsPath = resolveSettingsPath(workspaceFolder.uri.fsPath, configRoot);
  const connection = await resolveConnectionFromSettings(settingsPath, secrets);
  const importChangedFilesArgs = [
    'import-git-changes',
    ...(selection ? ['-SelectedObjects', JSON.stringify(selection)] : []),
    '-ProjectRoot',
    workspaceFolder.uri.fsPath,
    '-Target',
    'cf',
    '-ConfigDir',
    configRoot,
    ...buildConnectionCliArgs(connection),
  ];
  const importStatus = { failureReason: '', selectionSkipped: false };
  const imported = await runInternalCliCommand(
    {
      cliArgs: importChangedFilesArgs,
      progressTitle: `Подготовка обновления ${configName}`,
      progressStartMessage: 'Поиск и загрузка изменённых файлов XML/BSL по хеш-кэшу...',
      successMessage: `Изменённые файлы конфигурации "${configName}" загружены по хеш-кэшу.`,
      errorTitle: `Ошибка загрузки изменённых файлов конфигурации "${configName}" по хеш-кэшу.`,
      failureOperation: 'быстрой загрузке изменённых файлов',
      logPrefix: 'import-git-changes',
      showSuccessMessage: false,
      showErrorMessage: Boolean(selection) && hooks?.silent !== true,
      silent: hooks?.silent === true,
      onFailureReason: (reason) => {
        importStatus.failureReason = reason;
        hooks?.onFailureReason?.(reason);
      },
      onInterruption: hooks?.onFailureReason,
      onProgress: hooks?.onProgress,
      onProgressMessage: (message) => {
        if (message === SELECTIVE_LOAD_SKIPPED) { importStatus.selectionSkipped = true; }
        hooks?.onProgressMessage?.(message);
      },
    },
    workspaceFolder,
    outputChannel
  );
  if (!imported) {
    if (selection || !importStatus.failureReason) { return false; }
    if (!await resolveFullSyncFallback(`конфигурации "${configName}"`, importStatus.failureReason, outputChannel, hooks)) {
      return false;
    }
    hooks?.onProgress?.(uploadPhase(2, 'переход к полной загрузке'));
    const fallbackArgs = [
      'sync-configuration-full',
      '-ProjectRoot',
      workspaceFolder.uri.fsPath,
      '-Target',
      'cf',
      '-ConfigDir',
      configRoot,
      ...buildConnectionCliArgs(connection),
    ];
    return runInternalCliCommand(
      {
        cliArgs: fallbackArgs,
        progressTitle: `Обновление конфигурации ${configName} (полная загрузка)`,
        progressStartMessage: 'Выполняется полная синхронизация исходников и применение в базе...',
        successMessage: `Обновление конфигурации "${configName}" завершено через полную загрузку.`,
        errorTitle: `Ошибка полной загрузки конфигурации "${configName}".`,
        failureOperation: 'полной загрузке конфигурации',
        logPrefix: 'sync-configuration-full',
        showSuccessMessage: hooks?.silent === true ? false : showSuccessMessage,
        silent: hooks?.silent === true,
        onFailureReason: hooks?.onFailureReason,
        onInterruption: hooks?.onFailureReason,
        onProgress: hooks?.onProgress,
        onProgressMessage: hooks?.onProgressMessage,
      },
      workspaceFolder,
      outputChannel
    );
  }

  if (selection && importStatus.selectionSkipped) { return true; }
  hooks?.onProgress?.(uploadPhase(4, 'применение изменений в базе'));
  const updateArgs = [
    'update-configuration',
    ...buildConnectionCliArgs(connection),
  ];
  return runInternalCliCommand(
    {
      cliArgs: updateArgs,
      progressTitle: `Обновление конфигурации ${configName} в БД`,
      progressStartMessage: 'Применение загруженных изменений в базе...',
      successMessage: `Обновление конфигурации "${configName}" в БД успешно завершено.`,
      errorTitle: `Ошибка обновления конфигурации "${configName}" в БД.`,
      failureOperation: 'обновлении конфигурации',
      logPrefix: 'update-configuration',
      showSuccessMessage: hooks?.silent === true ? false : showSuccessMessage,
      silent: hooks?.silent === true,
      onFailureReason: hooks?.onFailureReason,
      onInterruption: hooks?.onFailureReason,
      onProgress: hooks?.onProgress,
      onProgressMessage: hooks?.onProgressMessage,
    },
    workspaceFolder,
    outputChannel
  );
}

export async function runInternalCliCommand(
  options: RunCliOptions,
  workspaceFolder: vscode.WorkspaceFolder,
  outputChannel: vscode.OutputChannel
): Promise<boolean> {
  const cliPath = resolveInternalCliPath(workspaceFolder.uri.fsPath);
  const loggedArgs = [...options.cliArgs, ...(options.onProgress ? ['-OnecdevProgress'] : [])];
  // Пароль базы уходит дочернему CLI через окружение, а не через argv:
  // командная строка процесса node видна другим процессам. В журнал по-прежнему
  // пишем МАСКИРОВАННЫЙ вектор (с `-Password ********`), чтобы формат лога и
  // обратная совместимость ручного запуска CLI сохранялись.
  const { args: safeCliArgs, password } = extractCliPassword(loggedArgs);
  const processArgs = [cliPath, ...safeCliArgs];
  const commandAsText = `node ${maskSensitiveCliArgs([cliPath, ...loggedArgs]).join(' ')}`;
  outputChannel.appendLine(`[actions] Старт: ${commandAsText}`);
  if (!options.onProgress) { beginConfigurationOperationStatus(options.progressTitle, options.progressStartMessage); }
  options.onProgressMessage?.(options.progressStartMessage);

  try {
    let lastStdout = '';
    let lastStderr = '';
    const outputTail: string[] = [];

    const run = (token: vscode.CancellationToken) => runProcess({
      command: process.execPath,
      args: processArgs,
      cwd: workspaceFolder.uri.fsPath,
      shell: false,
      env: buildCliSecretEnv(password),
      cancellationToken: token,
      onStdout: (text) => {
        const line = text.trim();
        if (consumeCliProgress(line, options.onProgress)) { return; }
        if (line.length > 0) {
          lastStdout = line;
          appendOutputTail(outputTail, line);
          outputChannel.appendLine(`[${options.logPrefix}] ${line}`);
          const statusMessage = trimStatusMessage(line);
          if (!options.onProgress) { updateConfigurationOperationStatus(options.progressTitle, statusMessage); }
          options.onProgressMessage?.(statusMessage);
        }
      },
      onStderr: (text) => {
        const line = text.trim();
        if (line.length > 0) {
          lastStderr = line;
          appendOutputTail(outputTail, line);
          outputChannel.appendLine(`[${options.logPrefix}][stderr] ${line}`);
          const statusMessage = trimStatusMessage(`stderr: ${line}`);
          if (!options.onProgress) { updateConfigurationOperationStatus(options.progressTitle, statusMessage); }
          options.onProgressMessage?.(statusMessage);
        }
      },
    });
    const result = options.onProgress
      ? await withDelayedCancellation(options.progressTitle, run)
      : await vscode.window.withProgress({
          location: vscode.ProgressLocation.Notification,
          title: options.progressTitle,
          cancellable: true,
        }, (_, token) => run(token));

    // Штатная отмена/таймаут — не ошибка: показываем нейтральное сообщение.
    const interruption = describeProcessInterruption(result);
    if (interruption) {
      outputChannel.appendLine(`[actions] ${interruption}`);
      if (!options.onProgress) { endConfigurationOperationStatus(options.progressTitle, 'прервано'); }
      options.onInterruption?.(interruption);
      options.onProgressMessage?.(interruption);
      if (options.silent !== true) {
        void vscode.window.showInformationMessage(`${options.progressTitle}: ${interruption}`);
      }
      return false;
    }

    if (result.exitCode !== 0) {
      const details = outputTail.length > 0
        ? outputTail
        : [lastStderr || result.lastStderr, lastStdout || result.lastStdout].filter(Boolean);
      const reason = extractFailureReason(details, result.exitCode);
      const operation = options.failureOperation ?? options.progressTitle.toLowerCase();
      throw new Error(`Ошибка при ${operation} по причине: ${reason}`);
    }

    outputChannel.appendLine(`[actions] Завершено: ${commandAsText}`);
    if (options.afterSuccess) {
      await options.afterSuccess();
    }
    if (!options.onProgress) { endConfigurationOperationStatus(options.progressTitle, 'завершено'); }
    if (options.showSuccessMessage !== false && options.silent !== true) {
      void vscode.window.showInformationMessage(options.successMessage);
    }
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    outputChannel.appendLine(`[actions][error] ${message}`);
    if (!options.onProgress) { endConfigurationOperationStatus(options.progressTitle, 'ошибка'); }
    options.onFailureReason?.(message);
    if (options.showErrorMessage !== false && options.silent !== true) {
      void vscode.window.showErrorMessage(
        `${options.errorTitle}\n${message}`,
        'Открыть журнал'
      ).then((action) => {
        if (action === 'Открыть журнал') {
          outputChannel.show(true);
        }
      });
    }
    return false;
  }
}

async function runAgentConfigurationOperation(
  options: RunAgentOptions,
  operation: (
    service: AgentOperationService,
    hooks: {
      onMessage: (message: string) => void;
      onProgress?: ReportProgress;
      onImportIncomplete?: (reason: string) => void;
      onProjectFilesWillChange?: (filePaths: string[]) => void;
      onQuestion: (message: AgentMessage) => Promise<string | undefined>;
    }
  ) => Promise<void>
): Promise<boolean> {
  options.outputChannel.appendLine(`[agent] Старт: ${options.progressTitle}`);
  if (!options.hooks?.onProgress) { beginConfigurationOperationStatus(options.progressTitle, options.progressStartMessage); }
  options.hooks?.onProgressMessage?.(options.progressStartMessage);
  options.onProgressMessage?.(options.progressStartMessage);

  const importHooks = isImportHooks(options.hooks) ? options.hooks : undefined;
  const nonInteractiveQuestions = options.hooks?.silent === true;
  const confirmAgentQuestions = options.hooks?.confirmAgentQuestions === true;
  const questionResolver = nonInteractiveQuestions
    ? createAgentQuestionResolver({
        confirmAgentQuestions,
        resolveSettingsPath,
      })
    : undefined;
  const buildOperationHooks = () => ({
    onImportIncomplete: options.hooks?.onImportIncomplete,
    onProgress: options.hooks?.onProgress,
    onMessage: (message: string) => {
      options.outputChannel.appendLine(`[agent] ${message}`);
      const statusMessage = getAgentStatusMessage(message);
      if (statusMessage) {
        if (!options.hooks?.onProgress) { updateConfigurationOperationStatus(options.progressTitle, statusMessage); }
        options.hooks?.onProgressMessage?.(statusMessage);
        options.onProgressMessage?.(statusMessage);
      }
    },
    onProjectFilesWillChange: importHooks
      ? (filePaths: string[]) => importHooks.beforeProjectFilesChanged?.(filePaths)
      : undefined,
    onQuestion: (message: AgentMessage) => questionResolver
      ? questionResolver(message, {
          secrets: options.secrets,
          workspaceFolder: options.workspaceFolder,
          rootPath: options.rootPath,
        })
      : showAgentQuestion(message),
  });

  try {
    const service = await getAgentOperationService(
      options.workspaceFolder,
      options.rootPath,
      options.outputChannel,
      options.secrets
    );
    await operation(service, buildOperationHooks());

    if (!options.hooks?.onProgress) { endConfigurationOperationStatus(options.progressTitle, 'завершено'); }
    options.outputChannel.appendLine(`[agent] Завершено: ${options.progressTitle}`);
    if (options.showSuccessMessage !== false && options.hooks?.silent !== true) {
      void vscode.window.showInformationMessage(options.successMessage);
    }
    return true;
  } catch (error) {
    if (error instanceof AgentQuestionDecisionError) {
      if (error.code === 'AGENT_QUESTION') {
        options.outputChannel.appendLine(`[agent] Требуется решение по вопросу: ${error.question}`);
        if (!options.hooks?.onProgress) { endConfigurationOperationStatus(options.progressTitle, 'требуется решение'); }
        options.hooks?.onDecisionRequired?.(buildAgentQuestionDecision(error));
        return false;
      }
      const message = error.message;
      options.outputChannel.appendLine(`[agent][error] ${message}`);
      if (!options.hooks?.onProgress) { endConfigurationOperationStatus(options.progressTitle, 'ошибка'); }
      options.hooks?.onFailureReason?.(message);
      if (options.hooks?.silent !== true) {
        void vscode.window.showErrorMessage(`${options.errorTitle}\n${message}`, 'Открыть журнал');
      }
      return false;
    }
    const message = error instanceof Error ? error.message : String(error);
    options.outputChannel.appendLine(`[agent][error] ${message}`);
    if (error instanceof AgentCommandError) {
      options.outputChannel.appendLine(`[agent][error] Команда: ${error.command}`);
    }
    logAgentDiagnostics(options.workspaceFolder, options.outputChannel);
    if (!options.hooks?.onProgress) { endConfigurationOperationStatus(options.progressTitle, 'ошибка'); }
    options.hooks?.onFailureReason?.(message);
    if (options.hooks?.silent !== true) {
      void vscode.window.showErrorMessage(
        `${options.errorTitle}\n${message}`,
        'Открыть журнал'
      ).then((action) => {
        if (action === 'Открыть журнал') {
          options.outputChannel.show(true);
        }
      });
    }
    return false;
  }
}

function logAgentDiagnostics(workspaceFolder: vscode.WorkspaceFolder, outputChannel: vscode.OutputChannel): void {
  const workspaceRoot = workspaceFolder.uri.fsPath;
  const agentBaseDir = path.join(workspaceRoot, '.onecdev', 'agent');
  outputChannel.appendLine(`[agent][diag] Каталог агента: ${agentBaseDir}`);
  // Сам конфигуратор пишет дамп в `~/.1cv8/1C/1cv8/dumps` либо в каталог временных файлов платформы.
  // Здесь сообщаем только то, что мы заведомо знаем — служебный каталог расширения.
}

async function getAgentOperationService(
  workspaceFolder: vscode.WorkspaceFolder,
  rootPath: string,
  outputChannel: vscode.OutputChannel,
  secrets: ProjectSecretStorage
): Promise<AgentOperationService> {
  const workspaceRoot = workspaceFolder.uri.fsPath;
  // ensureAgentService закрывает TOCTOU: параллельные операции не запустят
  // конфигуратор дважды, а неудачный старт удалит ключ (getOrCreate).
  try {
    const entry = await ensureAgentService(
      workspaceRoot,
      () => startAgentOperationService(workspaceFolder, rootPath, outputChannel, secrets)
    );
    return entry.service;
  } catch (error) {
    agentPortRegistry.release(workspaceRoot);
    throw error;
  }
}

async function startAgentOperationService(
  workspaceFolder: vscode.WorkspaceFolder,
  rootPath: string,
  outputChannel: vscode.OutputChannel,
  secrets: ProjectSecretStorage
): Promise<CachedAgentService> {
  const workspaceRoot = workspaceFolder.uri.fsPath;
  const settingsPath = resolveSettingsPath(workspaceRoot, rootPath);
  const connection = await resolveConnectionFromSettings(settingsPath, secrets);
  const agentSettings = readAgentCommandSettings(connection, workspaceFolder);
  reserveAgentEndpoint(workspaceFolder, agentSettings);
  let agentProcess: DesignerAgentProcess | undefined;
  if (agentSettings.autoStart) {
    /* c8 ignore start -- запуск реального Конфигуратора 1С и проверка его PID недоступны в unit-окружении */
    const portAvailable = await isTcpPortAvailable(
      agentSettings.listenAddress || agentSettings.host,
      agentSettings.port
    );
    if (!portAvailable) {
      throw new Error(
        `SSH-порт ${agentSettings.listenAddress || agentSettings.host}:${String(agentSettings.port)} уже занят другим процессом. `
        + `Для папки «${workspaceFolder.name}» (${workspaceRoot}) укажите другой onecdev.agent.port или переключите `
        + 'onecdev.configuration.operationMode в batch.'
      );
    }
    agentProcess = new DesignerAgentProcess();
    const agentBaseDir = path.join(workspaceRoot, '.onecdev', 'agent');
    fs.mkdirSync(agentBaseDir, { recursive: true });
    const args = buildAgentStartLogArgs(toDesignerAgentConnection(connection), agentSettings, agentBaseDir);
    outputChannel.appendLine(`[agent] Запуск конфигуратора: ${args.join(' ')}`);
    agentProcess.start({
      connection: toDesignerAgentConnection(connection),
      visible: agentSettings.visible,
      agentPort: agentSettings.port,
      agentListenAddress: agentSettings.listenAddress,
      agentBaseDir,
      agentModeArgs: agentSettings.agentModeArgs,
      // 1С создаёт 1cv8u.pfl в рабочем каталоге процесса, поэтому держим его в служебной папке агента.
      cwd: agentBaseDir,
      onStdout: (text) => appendAgentProcessOutput(outputChannel, 'stdout', text),
      onStderr: (text) => appendAgentProcessOutput(outputChannel, 'stderr', text),
      onExit: (code, signal) => {
        outputChannel.appendLine(`[agent][process] Конфигуратор в режиме агента завершился: код=${String(code ?? '-')}, сигнал=${signal ?? '-'}`);
      },
    });
    outputChannel.appendLine('[agent] Конфигуратор запущен в режиме агента.');
    outputChannel.appendLine(`[agent] Ожидание SSH-порта ${agentSettings.host}:${String(agentSettings.port)} до ${String(agentSettings.startupTimeoutMs)} мс.`);
    const portOpened = await waitForTcpPort({
      host: agentSettings.host,
      port: agentSettings.port,
      timeoutMs: agentSettings.startupTimeoutMs,
      isAborted: () => agentProcess?.hasExited() ?? false,
    });
    if (!portOpened) {
      const description = agentProcess.getExitDescription();
      await agentProcess.stop();
      throw new Error(
        `Конфигуратор в режиме агента не открыл SSH-порт ${agentSettings.host}:${String(agentSettings.port)}. ` +
        `Состояние процесса: ${description}. Подробности выше в журнале 1С Редактора.`
      );
    }
    const ownership = await verifyAgentPortOwner(agentProcess.getPid(), agentSettings.host, agentSettings.port);
    if (!ownership.ok) {
      await agentProcess.stop();
      throw new Error(
        ownership.reason === 'unverifiable'
          ? `Не удалось подтвердить, что SSH-порт ${agentSettings.host}:${String(agentSettings.port)} принадлежит `
            + `запущенному Конфигуратору папки «${workspaceFolder.name}». Переключите папку в пакетный режим `
            + 'onecdev.configuration.operationMode=batch.'
          : `SSH-порт ${agentSettings.host}:${String(agentSettings.port)} принадлежит другому процессу, а не `
            + `запущенному Конфигуратору папки «${workspaceFolder.name}». Укажите другой порт или пакетный режим.`
      );
    }
    outputChannel.appendLine(`[agent] SSH-порт ${agentSettings.host}:${String(agentSettings.port)} открыт.`);
    /* c8 ignore stop */
  }

  return createAgentOperationServiceEntry(workspaceRoot, agentSettings, agentProcess);
}

function createAgentOperationServiceEntry(
  workspaceRoot: string,
  agentSettings: AgentCommandSettings,
  agentProcess?: DesignerAgentProcess
): CachedAgentService {
  const transportOptions: DesignerAgentConnectionOptions = {
    host: agentSettings.host,
    port: agentSettings.port,
    user: agentSettings.user,
    password: agentSettings.password,
    privateKeyPath: nonEmptyString(agentSettings.privateKeyPath),
    connectAttempts: 8,
    connectRetryDelayMs: 1000,
  };
  const sessions = new DesignerAgentSessionManager(
    new ProcessDesignerAgentTransportFactory(transportOptions),
    { notifyProgressInterval: agentSettings.progressInterval }
  );
  return {
    service: new AgentOperationService(workspaceRoot, sessions),
    sessions,
    process: agentProcess,
  };
}

function reserveAgentEndpoint(
  workspaceFolder: vscode.WorkspaceFolder,
  settings: AgentCommandSettings
): void {
  agentPortRegistry.reserve(workspaceFolder.uri.fsPath, workspaceFolder.name, {
    host: settings.host,
    listenAddress: settings.listenAddress,
    port: settings.port,
  });
}

function isMultiRootWorkspace(): boolean {
  return (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
}

function hasExplicitFolderSetting(config: vscode.WorkspaceConfiguration, key: string): boolean {
  const inspected = typeof config.inspect === 'function' ? config.inspect<unknown>(key) : undefined;
  return inspected?.workspaceFolderValue !== undefined;
}

export function readAgentCommandSettings(
  connection: ConnectionParams,
  workspaceFolder: vscode.WorkspaceFolder
): AgentCommandSettings {
  const config = vscode.workspace.getConfiguration('onecdev.agent', workspaceFolder.uri);
  const rawModeArgs = config.get<string>('agentModeArgs', '');
  const agentModeArgs = splitAgentModeArgs(rawModeArgs);
  const autoStart = config.get<boolean>('autoStart', true);
  if (!autoStart && isMultiRootWorkspace()) {
    const missing: string[] = [];
    if (!hasExplicitFolderSetting(config, 'host')) {
      missing.push('host');
    }
    if (!hasExplicitFolderSetting(config, 'port')) {
      missing.push('port');
    }
    if (missing.length > 0) {
      throw new Error(
        `В многопапочном окне при autoStart=false укажите onecdev.agent.${missing.join(' и onecdev.agent.')} `
        + `в настройках папки «${workspaceFolder.name}» (${workspaceFolder.uri.fsPath}) или переключите `
        + 'onecdev.configuration.operationMode в batch.'
      );
    }
  }
  const configuredListenAddress = nonEmptyString(config.get<string>('listenAddress', '127.0.0.1')) ?? '127.0.0.1';
  const configuredPort = config.get<number>('port', 1543);
  const endpoint = resolveAgentEndpoint(configuredListenAddress, configuredPort, agentModeArgs);
  const configuredUser = config.get<string>('user', '').trim();
  return {
    host: nonEmptyString(config.get<string>('host', 'localhost')) ?? 'localhost',
    listenAddress: endpoint.listenAddress,
    port: endpoint.port,
    user: configuredUser ? configuredUser : (nonEmptyString(connection.userName) ?? 'admin'),
    password: connection.password ?? '',
    privateKeyPath: config.get<string>('privateKeyPath', '').trim(),
    visible: config.get<boolean>('visible', false),
    autoStart,
    agentModeArgs,
    progressInterval: config.get<number>('progressInterval', 0.5),
    startupTimeoutMs: config.get<number>('startupTimeoutMs', 15000),
  };
}

export function splitAgentModeArgs(rawValue: string): string[] {
  const result: string[] = [];
  let current = '';
  let quote: '"' | '\'' | undefined;
  let escaped = false;

  for (let index = 0; index < rawValue.length; index += 1) {
    const char = rawValue[index] ?? '';
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === '\\' && quote) {
      const next = rawValue[index + 1];
      if (next === quote || next === '\\') {
        escaped = true;
      } else {
        current += char;
      }
      continue;
    }
    if ((char === '"' || char === "'") && (!quote || quote === char)) {
      quote = quote ? undefined : char;
      continue;
    }
    if (!quote && /\s/.test(char)) {
      if (current) {
        result.push(current);
        current = '';
      }
      continue;
    }
    current += char;
  }

  if (escaped) {
    current += '\\';
  }
  if (quote) {
    throw new Error('Некорректные дополнительные параметры /AgentMode: не закрыта кавычка.');
  }
  if (current) {
    result.push(current);
  }
  return result;
}

function toDesignerAgentConnection(connection: ConnectionParams): DesignerAgentInfoBaseConnection {
  const v8Path = connection.v8Path ?? '';
  if (connection.infoBaseServer && connection.infoBaseRef) {
    return {
      infoBasePath: '',
      infoBaseServer: connection.infoBaseServer,
      infoBaseRef: connection.infoBaseRef,
      v8Path,
    };
  }
  if (connection.infoBasePath) {
    return {
      infoBasePath: connection.infoBasePath,
      v8Path,
    };
  }
  throw new Error('Недостаточно параметров подключения к базе из env.json.');
}

function buildAgentStartLogArgs(
  connection: DesignerAgentInfoBaseConnection,
  settings: AgentCommandSettings,
  agentBaseDir: string
): string[] {
  const args = ['1cv8', 'DESIGNER'];
  if (connection.infoBaseServer && connection.infoBaseRef) {
    args.push('/S', `${connection.infoBaseServer}/${connection.infoBaseRef}`);
  } else {
    args.push('/F', connection.infoBasePath);
  }
  args.push('/AgentMode', ...buildDesignerAgentModeArgs({
    connection,
    agentPort: settings.port,
    agentListenAddress: settings.listenAddress,
    agentBaseDir,
    agentModeArgs: settings.agentModeArgs,
  }));
  if (settings.visible) {
    args.push('/Visible');
  }
  return args;
}

function appendAgentProcessOutput(outputChannel: vscode.OutputChannel, stream: 'stdout' | 'stderr', text: string): void {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const line of lines) {
    outputChannel.appendLine(`[agent][process][${stream}] ${line}`);
  }
}

async function showAgentQuestion(message: AgentMessage): Promise<string | undefined> {
  const text = extractAgentQuestionText(message);
  if (/(парол|password)/i.test(text)) {
    return vscode.window.showInputBox({
      title: 'Пароль информационной базы',
      prompt: text,
      password: true,
      ignoreFocusOut: true,
    });
  }
  if (/(пользователь|логин|user|login)/i.test(text)) {
    return vscode.window.showInputBox({
      title: 'Пользователь информационной базы',
      prompt: text,
      ignoreFocusOut: true,
    });
  }
  const action = await vscode.window.showWarningMessage(
    text,
    { modal: true },
    'Да',
    'Нет',
    'Отмена'
  );
  if (action === 'Да') {
    return 'yes';
  }
  if (action === 'Нет') {
    return 'no';
  }
  return 'cancel';
}

function isImportHooks(hooks: ConfigurationImportHooks | ConfigurationProgressHooks | undefined): hooks is ConfigurationImportHooks {
  return Boolean(hooks && 'beforeProjectFilesChanged' in hooks);
}

/**
 * Компат-обёртка: `running=true` трактуется как ГРАНИЦА старта операции (begin),
 * `running=false` — как терминал (end). Промежуточные обновления текста прогресса
 * должны идти через {@link updateConfigurationOperationStatus}, а НЕ сюда, иначе
 * счётчик активных операций растёт на каждом прогресс-сообщении и статус-бар
 * перестаёт скрываться (регресс M9). Тесты используют только begin/end.
 */
export function setConfigurationOperationStatus(title: string, message: string, running: boolean): void {
  if (running) {
    beginConfigurationOperationStatus(title, message);
  } else {
    endConfigurationOperationStatus(title, message);
  }
}

/** Начало операции: инкремент счётчика активных операций + спиннер-текст. */
export function beginConfigurationOperationStatus(title: string, message: string): void {
  ensureConfigurationStatusItem();
  cancelConfigurationHideTimer();
  activeOperationCount++;
  showSpinnerStatus(title, message);
}

/** Обновление текста прогресса без изменения счётчика активных операций. */
export function updateConfigurationOperationStatus(title: string, message: string): void {
  ensureConfigurationStatusItem();
  cancelConfigurationHideTimer();
  showSpinnerStatus(title, message);
}

/**
 * Терминал операции: декремент счётчика; при достижении нуля — таймер скрытия.
 * Если `title`/`message` заданы — показывает финальный check-текст; без них
 * оставляет уже отображённый текст (используется финализирующим
 * внешним владельцем прогресса, где сообщение уже выставлено предыдущим шагом).
 */
export function endConfigurationOperationStatus(title?: string, message?: string, hideImmediately = false): void {
  ensureConfigurationStatusItem();
  cancelConfigurationHideTimer();
  activeOperationCount = Math.max(0, activeOperationCount - 1);

  if (statusBarItem && title !== undefined && message !== undefined) {
    const text = `${title}: ${message}`;
    statusBarItem.text = `$(check) ${trimStatusMessage(text)}`;
    statusBarItem.tooltip = text;
    statusBarItem.show();
  }

  // Скрываем статус только когда завершилась последняя активная операция —
  // завершение одной из параллельных операций не должно гасить статус остальных.
  if (activeOperationCount === 0) {
    if (hideImmediately) {
      statusBarItem?.hide();
      return;
    }
    clearStatusTimer = setTimeout(() => {
      statusBarItem?.hide();
      clearStatusTimer = undefined;
    }, 5_000);
  }
}

function ensureConfigurationStatusItem(): void {
  if (!statusBarItem) {
    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    statusBarItem.name = '1С: операция с конфигурацией';
  }
}

function cancelConfigurationHideTimer(): void {
  if (clearStatusTimer) {
    clearTimeout(clearStatusTimer);
    clearStatusTimer = undefined;
  }
}

function showSpinnerStatus(title: string, message: string): void {
  const text = `${title}: ${message}`;
  if (statusBarItem) {
    statusBarItem.text = `$(sync~spin) ${trimStatusMessage(text)}`;
    statusBarItem.tooltip = text;
    statusBarItem.show();
  }
}

/**
 * Повторы — потому что на Windows каталог держит watcher bsl-analyzer или антивирус
 * (ENOTEMPTY/EPERM); код ошибки вместо message — путь в message Node приходит в неверной кодировке.
 */
export function removeTempDir(tempRoot: string, outputChannel: vscode.OutputChannel): void {
  try {
    removePathWithRetries(tempRoot);
  } catch (error) {
    outputChannel.appendLine(`[actions][warn] Не удалось удалить временный каталог ${tempRoot}: ${describeFsError(error)}`);
  }
}

function resolveInternalCliPath(workspaceRoot: string): string {
  const candidates = collectCliCandidates(workspaceRoot);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `Не найден внутренний CLI раннер. Ожидался один из путей: ${candidates.join(', ')}`
  );
}

function collectCliCandidates(workspaceRoot: string): string[] {
  const result: string[] = [];
  const seen = new Set<string>();

  // Основной путь: CLI из пакета самого расширения (dist/cli/onec-tools.js).
  // В рантайме __dirname указывает на dist/ui/commands/ext.
  addCandidate(result, seen, path.join(__dirname, '..', '..', '..', 'cli', 'onec-tools.js'));
  addCandidate(result, seen, path.join(__dirname, '..', '..', '..', '..', 'cli', 'onec-tools.js'));

  // Резерв: dev-режим/нестандартный запуск из workspace.
  addCandidate(result, seen, path.join(workspaceRoot, 'dist', 'cli', 'onec-tools.js'));
  addCandidate(result, seen, path.join(workspaceRoot, 'out', 'cli', 'onec-tools.js'));

  // Дополнительный fallback: подъём по родительским каталогам workspace.
  let current = path.resolve(workspaceRoot);
  for (let depth = 0; depth < 8; depth += 1) {
    addCandidate(result, seen, path.join(current, 'dist', 'cli', 'onec-tools.js'));
    addCandidate(result, seen, path.join(current, 'out', 'cli', 'onec-tools.js'));

    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  addCandidate(result, seen, path.join(__dirname, 'cli', 'onec-tools.js'));
  addCandidate(result, seen, path.join(__dirname, '..', 'cli', 'onec-tools.js'));
  addCandidate(result, seen, path.join(__dirname, '..', '..', 'cli', 'onec-tools.js'));

  return result;
}

function addCandidate(target: string[], seen: Set<string>, candidatePath: string): void {
  const normalized = path.resolve(candidatePath);
  if (seen.has(normalized)) {
    return;
  }
  seen.add(normalized);
  target.push(normalized);
}

export function resolveSettingsPath(workspaceRoot: string, extensionRoot: string): string {
  const extensionParent = path.dirname(extensionRoot);
  const extensionGrandParent = path.dirname(extensionParent);
  const candidates = [
    path.join(workspaceRoot, 'env.json'),
    path.join(extensionGrandParent, 'env.json'),
    path.join(extensionParent, 'env.json'),
    path.join(workspaceRoot, 'example', 'env.json'),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

/**
 * Файл настроек подключения ПРОЕКТА (не конкретного расширения): `env.json`
 * ищется от корня рабочей папки. Псевдо-корень `src/cfe/_probe` — способ
 * переиспользовать общий `resolveSettingsPath` там, где конкретного расширения
 * нет (список расширений базы, операции с CF/CFE-файлами, пакетные операции):
 * третьей копии этого литерала быть не должно.
 */
export function resolveProjectSettingsPath(workspaceRoot: string): string {
  return resolveSettingsPath(workspaceRoot, path.join(workspaceRoot, 'src', 'cfe', '_probe'));
}

export async function resolveConnectionFromSettings(
  settingsPath: string,
  secrets: ProjectSecretStorage
): Promise<ConnectionParams> {
  if (!fs.existsSync(settingsPath)) {
    throw new Error(`Не найден env.json для подключения к базе: ${settingsPath}`);
  }

  const raw = fs.readFileSync(settingsPath, 'utf-8');
  const parsed = parseJsonObjectText(raw, 'env.json', settingsPath) as {
    default?: Record<string, unknown>;
  };
  const defaults = parsed.default ?? {};

  const ibConnectionRaw = asString(defaults['--ibconnection']);
  if (!ibConnectionRaw) {
    throw new Error(`В env.json отсутствует "--ibconnection": ${settingsPath}`);
  }

  const connection: ConnectionParams = parseIbConnection(ibConnectionRaw);
  connection.userName = asString(defaults['--db-user']) ?? '';
  connection.password = await resolveDbPassword(secrets, asString(defaults['--db-pwd']) ?? '');
  connection.v8Path = resolveV8PathFromSettings(defaults);
  return connection;
}

function parseIbConnection(rawValue: string): ConnectionParams {
  const normalized = rawValue.replace(/^"+|"+$/g, '');
  if (/^\/F/i.test(normalized)) {
    const infoBasePath = normalizeInfoBasePath(normalized.slice(2).trim());
    return { infoBasePath };
  }

  if (/^\/S/i.test(normalized)) {
    const serverRef = normalized.slice(2).trim();
    const slashIndex = serverRef.indexOf('/');
    if (slashIndex > 0) {
      return {
        infoBaseServer: serverRef.slice(0, slashIndex),
        infoBaseRef: serverRef.slice(slashIndex + 1),
      };
    }
  }

  throw new Error(`Не удалось разобрать "--ibconnection": ${rawValue}`);
}

export function buildConnectionCliArgs(params: ConnectionParams): string[] {
  const args: string[] = [];
  if (params.infoBasePath) {
    args.push('-InfoBasePath', params.infoBasePath);
  } else if (params.infoBaseServer && params.infoBaseRef) {
    args.push('-InfoBaseServer', params.infoBaseServer, '-InfoBaseRef', params.infoBaseRef);
  } else {
    throw new Error('Недостаточно параметров подключения к базе из env.json');
  }

  if (params.userName) {
    args.push('-UserName', params.userName);
  }
  if (params.password) {
    args.push('-Password', params.password);
  }
  if (params.v8Path) {
    args.push('-V8Path', params.v8Path);
  }
  return args;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function nonEmptyString(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (trimmed) {
    return trimmed;
  }
  return undefined;
}

function resolveV8PathFromSettings(defaults: Record<string, unknown>): string {
  return asString(defaults['--path']) ?? resolveV8PathHintFromVersion(asString(defaults['--v8version']) ?? '');
}

function trimStatusMessage(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= 80) {
    return oneLine;
  }
  return `${oneLine.slice(0, 77)}...`;
}

function appendOutputTail(outputTail: string[], text: string): void {
  outputTail.push(text);
  if (outputTail.length > 40) {
    outputTail.splice(0, outputTail.length - 40);
  }
}

function extractFailureReason(details: string[], exitCode: number): string {
  const merged = details
    .map((item) => item.replace(/\r/g, '').trim())
    .filter(Boolean);
  if (merged.length === 0) {
    return `команда завершилась с кодом ${String(exitCode)}`;
  }

  const lines = merged
    .flatMap((block) => block.split('\n'))
    .map((line) => line.trim())
    .filter(Boolean);

  const meaningfulLines = lines.filter((line) =>
    !isDiagnosticNoise(line, exitCode)
  );
  const refusedObjects = meaningfulLines.filter(line => classifyPartialLoadRefusal(line).kind === 'not-locked-in-repository');
  if (refusedObjects.length > 0) {
    return refusedObjects.join('\n');
  }
  const errorIndex = findLastIndex(meaningfulLines, (line) => isErrorLine(line));
  if (errorIndex >= 0) {
    const start = errorIndex > 0 && shouldIncludePreviousErrorLine(meaningfulLines[errorIndex - 1])
      ? errorIndex - 1
      : errorIndex;
    const end = meaningfulLines[errorIndex].endsWith(':')
      ? Math.min(meaningfulLines.length, errorIndex + 5)
      : errorIndex + 1;
    return meaningfulLines.slice(start, end).join('\n');
  }

  return meaningfulLines.at(-1) ?? lines.at(-1) ?? `команда завершилась с кодом ${String(exitCode)}`;
}

function findLastIndex<T>(items: T[], predicate: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (predicate(items[index])) {
      return index;
    }
  }
  return -1;
}

function isErrorLine(line: string): boolean {
  return /(ошиб|error|failed|exception|не удалось|not found|denied|отказ|конфликт|заблок|недостаточно)/i.test(line);
}

function shouldIncludePreviousErrorLine(line: string | undefined): boolean {
  return Boolean(line && /(ошиб|error|failed|exception)/i.test(line));
}

function isDiagnosticNoise(line: string, exitCode: number): boolean {
  const normalized = line.trim();
  if (!normalized || normalized === '--- Log ---' || normalized === '--- End ---') {
    return true;
  }
  if (new RegExp(`\\(code:\\s*${String(exitCode)}\\)`, 'i').test(normalized)) {
    return true;
  }
  return /^(\[INFO\]|\[WARN\]|Getting |Git changes detected|Hash changes detected|Files for loading|Executing |Created output directory:|Выгрузка исходников|Загрузка исходников|Применение изменений)$/i.test(normalized);
}

async function refreshConfigurationHashCache(
  target: 'cf' | 'cfe',
  extensionName: string,
  configRoot: string,
  workspaceFolder: vscode.WorkspaceFolder,
  outputChannel: vscode.OutputChannel,
  hooks?: ConfigurationImportHooks
): Promise<void> {
  hooks?.onProgress?.(importPhase(4, 'расчёт хешей'));
  const isExtension = target === 'cfe';
  const name = isExtension ? extensionName : 'основная конфигурация';
  let reason = 'обновление отменено или прервано';
  const refreshed = await runInternalCliCommand(
    {
      cliArgs: [
        'refresh-hash-cache',
        '-ProjectRoot',
        workspaceFolder.uri.fsPath,
        '-Target',
        target,
        '-ConfigDir',
        configRoot,
        ...(isExtension ? ['-Extension', extensionName] : []),
      ],
      progressTitle: `Актуализация хеш-кэша ${name}`,
      progressStartMessage: 'Обновляю локальный хеш-кэш...',
      successMessage: `Хеш-кэш "${name}" успешно обновлён.`,
      errorTitle: `Ошибка актуализации хеш-кэша "${name}".`,
      failureOperation: 'актуализации хеш-кэша',
      logPrefix: 'refresh-hash-cache',
      showSuccessMessage: false,
      showErrorMessage: false,
      silent: hooks?.silent === true,
      onFailureReason: message => { reason = message; },
      onInterruption: message => {
        reason = message;
        hooks?.onFailureReason?.(message);
      },
      onProgress: hooks?.onProgress,
      onProgressMessage: hooks?.onProgressMessage,
    },
    workspaceFolder,
    outputChannel
  );
  if (!refreshed) {
    const message = `Файлы проекта заменены, обновление кэшей не завершено (${name}): ${reason}.`;
    hooks?.onImportIncomplete?.(message);
    throw new Error(message);
  }
}

function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function getAgentStatusMessage(message: string): string | undefined {
  const text = trimStatusMessage(message);
  if (isRawAgentCommandMessage(text)) {
    return undefined;
  }
  return text;
}

function isRawAgentCommandMessage(message: string): boolean {
  const normalized = message.replace(/\s+/g, ' ').trim().toLowerCase();
  return /^(common|config|options|infobase-tools)\s+/.test(normalized) ||
    /^выполнено:\s*(common|config|options|infobase-tools)\s+/.test(normalized) ||
    /^the operation is completed:\s*(common|config|options|infobase-tools)\s+/.test(normalized);
}

/**
 * Порт запуска процессов конфигурации для соседних модулей (`ConfigurationDumpRunner`):
 * они переиспользуют общий запуск CLI/агента, прогресс и разбор подключения, не
 * дублируя их и не раздувая этот файл новыми сценариями.
 */
export const configurationProcessPort = {
  runInternalCliCommand,
  runAgentConfigurationOperation,
  resolveSettingsPath,
  resolveConnectionFromSettings,
  buildConnectionCliArgs,
  createWorkspaceTempDir,
  removeTempDir,
};
