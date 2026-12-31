import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ConfigEntry } from '../../../../domain/Configuration';
import {
  buildHashSnapshot,
  buildScopeKey,
  diffHashSnapshots,
  type HashCacheSnapshot,
  loadHashCache,
  saveHashCache,
} from '../../../../infra/cache/HashCache';
import { ProjectSecretStorage } from '../../../../infra/environment/ProjectSecretStorage';
import type { RemoveTree } from '../../../../infra/fs/PathRemoval';
import { ConfigurationOperationGuard } from '../../../../infra/process/ConfigurationOperationGuard';
import { RepositoryService } from '../../../../infra/repository/RepositoryService';
import { SupportInfoService } from '../../../../infra/support/SupportInfoService';
import { MetadataXmlCreator } from '../../../../infra/xml/MetadataXmlCreator';
import { MetadataXmlRemover } from '../../../../infra/xml/MetadataXmlRemover';
import type { ChangedConfiguration } from '../../../../infra/fs/ConfigurationChangeDetector';
import type { CommandServices } from '../../../../ui/commands/_shared';
import type { ConfigurationImportHooks } from '../../../../ui/commands/ext/ExtensionCommandRunner';
import type { ExtensionCommandsDeps } from '../../../../ui/commands/ext/ExtensionCommands';
import {
  createParentConfigurationsHandlers,
  type ParentConfigurationsHandlers,
} from '../../../../ui/support/SupportWatcher';
import { createMapSecretStore } from '../repositoryLockFixtures';
import { createScenarioProject, type ScenarioProject } from './ScenarioProject';

const EXAMPLE_CF_220 = path.resolve(__dirname, '../../../../../example/2.20/src/cf');

export const DEFAULT_PROJECT_CONFIG_FIXTURE = EXAMPLE_CF_220;

export interface ProjectScenarioImportCall {
  readonly name: string;
  readonly rootPath: string;
  readonly fixtureRoot: string;
  readonly silent: boolean;
}

export interface ProjectScenarioUpdateCall {
  readonly name: string;
  readonly rootPath: string;
  readonly changedFiles: readonly string[];
  readonly snapshotFiles: readonly string[];
  readonly showSuccessMessage: boolean;
  readonly selection?: readonly string[];
}

export interface ProjectScenarioImportFault {
  readonly reason: string;
  /** Файлы проекта уже заменены выгрузкой, но кэш не обновился (неполный импорт). */
  readonly incomplete?: boolean;
}

export interface ProjectScenarioImportFaults {
  failNext: ProjectScenarioImportFault | undefined;
  throwNext: string | undefined;
}

export interface ProjectScenarioUpdateFaults {
  failNext: boolean;
  throwNext: string | undefined;
}

export interface ProjectScenarioDatabaseState {
  snapshot: HashCacheSnapshot | undefined;
  files: readonly string[];
}

export interface ProjectScenarioDialogAnswers {
  quickPick: (
    items: readonly vscode.QuickPickItem[],
    options?: vscode.QuickPickOptions
  ) => vscode.QuickPickItem | readonly vscode.QuickPickItem[] | undefined;
  inputBox: (options: vscode.InputBoxOptions) => string | undefined;
}

export interface ProjectScenarioStandOptions {
  readonly fixtureRoot?: string;
  readonly removeTree?: RemoveTree;
  readonly metadataXmlRemover?: MetadataXmlRemover;
}

/**
 * Стенд сценариев проекта (issue #109, уровень 2) для цепочек импорта/обновления базы,
 * поддержки и метаданных. Временный проект из `example/2.20/src/cf`, настоящие
 * `SupportInfoService`, `RepositoryService`, `MetadataXmlCreator`/`MetadataXmlRemover`
 * и команды; внешние процессы (выгрузка/загрузка в базу) и диалоги управляются через
 * внедряемые зависимости стенда.
 */
export interface ProjectScenarioStand {
  readonly project: ScenarioProject;
  readonly workspaceRoot: string;
  readonly configRoot: string;
  readonly supportBinPath: string;
  readonly guard: ConfigurationOperationGuard;
  readonly supportService: SupportInfoService;
  readonly repositoryService: RepositoryService;
  readonly services: CommandServices;
  readonly extensionDeps: ExtensionCommandsDeps;
  readonly supportHandlers: ParentConfigurationsHandlers;
  readonly log: string[];
  readonly infoMessages: string[];
  readonly warnings: string[];
  readonly errors: string[];
  readonly busyMessages: string[];
  readonly dialogRequests: string[];
  readonly inputBoxRequests: vscode.InputBoxOptions[];
  readonly quickPickRequests: (readonly vscode.QuickPickItem[])[];
  dialogs: ProjectScenarioDialogAnswers;
  readonly importCalls: ProjectScenarioImportCall[];
  readonly updateCalls: ProjectScenarioUpdateCall[];
  readonly importFaults: ProjectScenarioImportFaults;
  readonly updateFaults: ProjectScenarioUpdateFaults;
  readonly database: ProjectScenarioDatabaseState;
  readonly tree: {
    readonly entries: () => readonly ConfigEntry[];
    readonly refreshCount: () => number;
    readonly supportRefreshCount: () => number;
    readonly reloadCount: () => number;
    readonly actionsRefreshCount: () => number;
    readonly markChangedCalls: readonly (readonly string[])[];
    readonly suppressCalls: readonly (readonly string[])[];
    readonly refreshCacheForFilesCalls: readonly (readonly string[])[];
    readonly markCleanCalls: readonly (readonly string[])[];
    readonly refreshNodeFromCacheCalls: () => number;
    readonly propertiesRemovedCalls: () => number;
    readonly subsystemRemovedCalls: () => number;
  };
  /** Копирует фикстуру в проект и обновляет хэш-кэш/поддержку как после успешного импорта. */
  seedImported(fixtureRoot?: string): void;
  getChangedConfigurations(): ChangedConfiguration[];
  editConfigFile(rel: string, content: string): void;
  readConfigFile(rel: string): string;
  configFileExists(rel: string): boolean;
  notifySupportBinChanged(): void;
  waitForSupport(predicate: () => boolean, timeoutMs?: number): Promise<void>;
  dispose(): void;
}

function currentEntries(workspaceRoot: string, configRoot: string): ConfigEntry[] {
  const entries: ConfigEntry[] = [];
  if (fs.existsSync(path.join(configRoot, 'Configuration.xml'))) {
    entries.push({ rootPath: configRoot, kind: 'cf' });
  }
  const cfeRoot = path.join(workspaceRoot, 'src', 'cfe');
  if (fs.existsSync(cfeRoot)) {
    for (const item of fs.readdirSync(cfeRoot, { withFileTypes: true })) {
      if (!item.isDirectory()) {
        continue;
      }
      const rootPath = path.join(cfeRoot, item.name);
      if (fs.existsSync(path.join(rootPath, 'Configuration.xml'))) {
        entries.push({ rootPath, kind: 'cfe' });
      }
    }
  }
  return entries;
}

function extensionNameOf(entry: ConfigEntry): string {
  return entry.kind === 'cfe' ? path.basename(entry.rootPath) : '';
}

function scopeKeyOf(entry: ConfigEntry): string {
  return buildScopeKey(entry.kind, entry.rootPath, extensionNameOf(entry));
}

function reportOperationFailure(hooks: ConfigurationImportHooks | undefined, message: string): void {
  if (hooks?.silent === true) {
    hooks.onFailureReason?.(message);
    return;
  }
  void vscode.window.showErrorMessage(message);
}

export function createProjectScenarioStand(options: ProjectScenarioStandOptions = {}): ProjectScenarioStand {
  const project = createScenarioProject('v8-project-scenario-');
  const fixtureRoot = options.fixtureRoot ?? DEFAULT_PROJECT_CONFIG_FIXTURE;
  const secretStore = createMapSecretStore();
  const repositoryService = new RepositoryService(
    project.workspaceRoot,
    new ProjectSecretStorage(secretStore, project.workspaceRoot)
  );
  const guard = new ConfigurationOperationGuard();
  const log: string[] = [];
  const infoMessages: string[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const busyMessages: string[] = [];
  const dialogRequests: string[] = [];
  const inputBoxRequests: vscode.InputBoxOptions[] = [];
  const quickPickRequests: (readonly vscode.QuickPickItem[])[] = [];
  const importCalls: ProjectScenarioImportCall[] = [];
  const updateCalls: ProjectScenarioUpdateCall[] = [];
  const importFaults: ProjectScenarioImportFaults = { failNext: undefined, throwNext: undefined };
  const updateFaults: ProjectScenarioUpdateFaults = { failNext: false, throwNext: undefined };
  const database: ProjectScenarioDatabaseState = { snapshot: undefined, files: [] };

  const markChangedCalls: (readonly string[])[] = [];
  const suppressCalls: (readonly string[])[] = [];
  const refreshCacheForFilesCalls: (readonly string[])[] = [];
  const markCleanCalls: (readonly string[])[] = [];
  let refreshNodeFromCacheCalls = 0;
  let propertiesRemovedCalls = 0;
  let subsystemRemovedCalls = 0;
  let treeRefreshCount = 0;
  let supportRefreshCount = 0;
  let reloadCount = 0;
  let actionsRefreshCount = 0;

  let dialogs: ProjectScenarioDialogAnswers = {
    quickPick: () => undefined,
    inputBox: () => undefined,
  };

  const recordLog = (line: string): void => { log.push(line); };
  const supportService = new SupportInfoService({ appendLine: recordLog });

  const changedConfigurations = (): ChangedConfiguration[] => {
    const result: ChangedConfiguration[] = [];
    for (const entry of currentEntries(project.workspaceRoot, project.configRoot)) {
      const scopeKey = scopeKeyOf(entry);
      const previous = loadHashCache(project.workspaceRoot, scopeKey);
      const current = buildHashSnapshot(scopeKey, entry.rootPath);
      const diff = diffHashSnapshots(previous, current);
      const count = diff.added.length + diff.modified.length + diff.deleted.length;
      if (count === 0) {
        continue;
      }
      const configXml = path.join(entry.rootPath, 'Configuration.xml');
      const nameMatch = fs.existsSync(configXml)
        ? /<Name>([^<]+)<\/Name>/.exec(fs.readFileSync(configXml, 'utf-8'))
        : undefined;
      result.push({
        kind: entry.kind,
        rootPath: entry.rootPath,
        name: nameMatch?.[1] ?? path.basename(entry.rootPath),
        changedFilesCount: count,
      });
    }
    return result.sort((left, right) => {
      if (left.kind !== right.kind) {
        return left.kind === 'cf' ? -1 : 1;
      }
      return left.name.localeCompare(right.name);
    });
  };

  const saveCurrentSnapshot = (rootPath: string, kind: 'cf' | 'cfe' = 'cf'): HashCacheSnapshot => {
    const entry: ConfigEntry = { rootPath, kind };
    const scopeKey = scopeKeyOf(entry);
    const snapshot = buildHashSnapshot(scopeKey, rootPath);
    saveHashCache(project.workspaceRoot, snapshot);
    return snapshot;
  };

  const seedImported = (root?: string): void => {
    project.copyMainFixture(root ?? fixtureRoot);
    saveCurrentSnapshot(project.configRoot);
    supportService.loadConfig(project.configRoot, { invalidateCache: true });
  };

  const services = {
    workspaceFolder: { uri: vscode.Uri.file(project.workspaceRoot), name: 'scenario', index: 0 },
    outputChannel: { appendLine: recordLog, show: () => undefined } as unknown as vscode.OutputChannel,
    repositoryService,
    projectSecretStorage: new ProjectSecretStorage(secretStore, project.workspaceRoot),
    supportService,
    configurationOperationGuard: guard,
    metadataXmlCreator: new MetadataXmlCreator(),
    metadataXmlRemover: options.metadataXmlRemover
      ?? (options.removeTree ? new MetadataXmlRemover(options.removeTree) : new MetadataXmlRemover()),
    treeProvider: {
      getEntries: () => currentEntries(project.workspaceRoot, project.configRoot),
      refresh: () => { treeRefreshCount += 1; },
      refreshCacheForFiles: (files: string[]) => {
        refreshCacheForFilesCalls.push([...files]);
        return true;
      },
      refreshNodeFromCache: () => {
        refreshNodeFromCacheCalls += 1;
        return false;
      },
      refreshDecorations: () => undefined,
    },
    propertiesViewProvider: {
      handleMetadataRemoved: () => { propertiesRemovedCalls += 1; },
    },
    subsystemEditorViewProvider: {
      handleMetadataRemoved: () => { subsystemRemovedCalls += 1; },
    },
    refreshActionsView: () => { actionsRefreshCount += 1; },
    reloadEntries: () => {
      reloadCount += 1;
      repositoryService.invalidateConfigRootCache();
      return Promise.resolve();
    },
    suppressConfigurationReloadForFiles: (files: readonly string[]) => { suppressCalls.push([...files]); },
    markChangedConfigurationByFiles: (files: readonly string[]) => { markChangedCalls.push([...files]); },
    markConfigurationsClean: (rootPaths: readonly string[]) => { markCleanCalls.push([...rootPaths]); },
    getChangedConfigurations: () => changedConfigurations(),
    setTreeProcessingState: () => undefined,
    refreshChangedConfigurationState: () => undefined,
    scanUnloadedChanges: () => Promise.reject(new Error('scanUnloadedChanges не используется в сценарии')),
    bslAnalyzerConfigService: { ensureExists: () => undefined },
    standaloneServerService: {
      refreshHealth: () => Promise.resolve({ configured: false, state: 'stopped', pid: null, url: null, message: '' }),
      stop: () => Promise.reject(new Error('Автономный сервер не используется в сценарии')),
      start: () => Promise.reject(new Error('Автономный сервер не используется в сценарии')),
    },
    assertProjectWriteTarget: () => undefined,
  } as unknown as CommandServices;

  const extensionDeps: ExtensionCommandsDeps = {
    listDatabaseExtensions: () => Promise.reject(new Error('listDatabaseExtensions не используется в сценарии')),
    decompileMainConfiguration: (
      name: string,
      rootPath: string,
      _workspace: vscode.WorkspaceFolder,
      _output: vscode.OutputChannel,
      _secrets: ProjectSecretStorage,
      hooks?: ConfigurationImportHooks
    ) => {
      importCalls.push({
        name,
        rootPath,
        fixtureRoot,
        silent: hooks?.silent === true,
      });
      if (importFaults.throwNext) {
        const message = importFaults.throwNext;
        importFaults.throwNext = undefined;
        return Promise.reject(new Error(message));
      }
      if (importFaults.failNext) {
        const fault = importFaults.failNext;
        importFaults.failNext = undefined;
        if (fault.incomplete) {
          project.copyMainFixture(fixtureRoot);
        }
        reportOperationFailure(hooks, fault.reason);
        if (fault.incomplete) {
          hooks?.onImportIncomplete?.(fault.reason);
        }
        return Promise.resolve(false);
      }
      hooks?.onProgress?.({ operation: 'Импорт конфигураций', step: 1, steps: 1, phase: 'импорт' });
      project.copyMainFixture(fixtureRoot);
      saveCurrentSnapshot(rootPath);
      supportService.loadConfig(rootPath, { invalidateCache: true });
      return Promise.resolve(true);
    },
    updateMainConfiguration: (
      name: string,
      rootPath: string,
      _workspace: vscode.WorkspaceFolder,
      _output: vscode.OutputChannel,
      _secrets: ProjectSecretStorage,
      showSuccessMessage?: boolean,
      hooks?: ConfigurationImportHooks,
      selection?: readonly string[]
    ) => {
      const scopeKey = scopeKeyOf({ rootPath, kind: 'cf' });
      const previous = loadHashCache(project.workspaceRoot, scopeKey);
      const current = buildHashSnapshot(scopeKey, rootPath);
      const diff = diffHashSnapshots(previous, current);
      const changedFiles = [...diff.added, ...diff.modified, ...diff.deleted].sort((a, b) => a.localeCompare(b));
      updateCalls.push({
        name,
        rootPath,
        changedFiles,
        snapshotFiles: Object.keys(current.files).sort((a, b) => a.localeCompare(b)),
        showSuccessMessage: showSuccessMessage === true,
        selection: selection ? [...selection] : undefined,
      });
      if (updateFaults.throwNext) {
        const message = updateFaults.throwNext;
        updateFaults.throwNext = undefined;
        return Promise.reject(new Error(message));
      }
      if (updateFaults.failNext) {
        updateFaults.failNext = false;
        reportOperationFailure(hooks, `Ошибка обновления конфигурации "${name}" в БД`);
        return Promise.resolve(false);
      }
      hooks?.onProgress?.({ operation: 'Обновление конфигураций', step: 1, steps: 1, phase: 'загрузка' });
      saveHashCache(project.workspaceRoot, current);
      database.snapshot = current;
      database.files = Object.keys(current.files).sort((a, b) => a.localeCompare(b));
      return Promise.resolve(true);
    },
    decompileExtension: () => Promise.reject(new Error('decompileExtension не используется в сценарии')),
    updateExtension: () => Promise.reject(new Error('updateExtension не используется в сценарии')),
    pickImportTargets: (targets) => Promise.resolve([...targets]),
    pickChangedConfigurations: (changed) => Promise.resolve([...changed]),
  };

  const supportHandlers = createParentConfigurationsHandlers(
    project.workspaceRoot,
    supportService,
    () => {
      treeRefreshCount += 1;
      supportRefreshCount += 1;
    }
  );

  return {
    project,
    workspaceRoot: project.workspaceRoot,
    configRoot: project.configRoot,
    supportBinPath: path.join(project.configRoot, 'Ext', 'ParentConfigurations.bin'),
    guard,
    supportService,
    repositoryService,
    services,
    extensionDeps,
    supportHandlers,
    log,
    infoMessages,
    warnings,
    errors,
    busyMessages,
    dialogRequests,
    inputBoxRequests,
    quickPickRequests,
    get dialogs() { return dialogs; },
    set dialogs(value) { dialogs = value; },
    importCalls,
    updateCalls,
    importFaults,
    updateFaults,
    database,
    tree: {
      entries: () => currentEntries(project.workspaceRoot, project.configRoot),
      refreshCount: () => treeRefreshCount,
      supportRefreshCount: () => supportRefreshCount,
      reloadCount: () => reloadCount,
      actionsRefreshCount: () => actionsRefreshCount,
      markChangedCalls,
      suppressCalls,
      refreshCacheForFilesCalls,
      markCleanCalls,
      refreshNodeFromCacheCalls: () => refreshNodeFromCacheCalls,
      propertiesRemovedCalls: () => propertiesRemovedCalls,
      subsystemRemovedCalls: () => subsystemRemovedCalls,
    },
    seedImported,
    getChangedConfigurations: () => changedConfigurations(),
    editConfigFile: (rel: string, content: string): void => {
      const file = path.join(project.configRoot, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content, 'utf-8');
    },
    readConfigFile: (rel: string): string => fs.readFileSync(path.join(project.configRoot, rel), 'utf-8'),
    configFileExists: (rel: string): boolean => fs.existsSync(path.join(project.configRoot, rel)),
    notifySupportBinChanged: (): void => {
      supportHandlers.onChange(vscode.Uri.file(path.join(project.configRoot, 'Ext', 'ParentConfigurations.bin')));
    },
    waitForSupport: async (predicate: () => boolean, timeoutMs = 2000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() > deadline) {
          throw new Error('Не дождались перезагрузки ParentConfigurations.bin watcher-ом');
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    dispose: (): void => {
      supportHandlers.dispose();
      project.dispose();
    },
  };
}

