import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ConfigurationDumpRequest } from '../../../../infra/agent';
import type { ConfigurationImportHooks } from '../../../../ui/commands/ext/ExtensionCommandRunner';
import { decodeLogFile, type RepositoryCliRequest, type RepositoryCliResult } from '../../../../ui/commands/repository/RepositoryCommandRunner';
import { buildHashSnapshot, buildScopeKey, diffHashSnapshots, loadHashCache, saveHashCache } from '../../../../infra/cache/HashCache';
import type { ChangedConfiguration } from '../../../../infra/fs/ConfigurationChangeDetector';
import { ProjectSecretStorage } from '../../../../infra/environment/ProjectSecretStorage';
import type { SecretStore } from '../../../../infra/ai/AiSecretStorage';
import { ConfigurationOperationGuard } from '../../../../infra/process/ConfigurationOperationGuard';
import { RepositoryService, type RepositoryNodeRef, type RepositoryServiceOptions, type RepositoryTarget } from '../../../../infra/repository/RepositoryService';
import { getRootLockName } from '../../../../infra/repository/RepositoryObjectNames';
import type { RepositoryDumpToTempResult, RepositoryFileSyncDeps, RepositoryFileSyncServices } from '../../../../ui/commands/repository/RepositoryFileSyncShared';
import type { RepositoryBindDeps, RepositoryBindServices } from '../../../../ui/commands/repository/RepositoryBindFlow';
import type { RepositoryDatabaseSyncDeps, RepositoryDatabaseSyncServices } from '../../../../ui/commands/repository/RepositoryDatabaseSync';
import type { CommandServices } from '../../../../ui/commands/_shared';
import type { ExtensionCommandsDeps } from '../../../../ui/commands/ext/ExtensionCommands';
import type { RepositoryCommitFormData } from '../../../../ui/views/RepositoryCommitViewProvider';
import type {
  RepositoryConnectionFormData,
  RepositoryConnectionSubmitOutcome,
} from '../../../../ui/views/RepositoryConnectionViewProvider';
import type { MergeDiffPair } from '../../../../ui/commands/repository/RepositoryFileSyncDialogs';
import { createPartialDumpFixture } from '../partialDumpFixture';
import { createMapSecretStore, BIND_LOCKS_ROOT, scenarioFixturePath } from '../repositoryLockFixtures';
import { createTempDir, removeTempDir } from '../tempDirectory';
import { createScenarioProject, type ScenarioProject } from './ScenarioProject';

 

const EXAMPLE_CF_220 = path.resolve(__dirname, '../../../../../example/2.20/src/cf');
const NOW = new Date('2026-09-27T13:00:00');

/** Один пользовательский клик в диалоге «рекурсивно/только выбранный объект». */
export interface RepositoryDialogAnswers {
  quickPick: (items: readonly vscode.QuickPickItem[]) => vscode.QuickPickItem | undefined;
  inputBox: (options: vscode.InputBoxOptions) => string | undefined;
}

export interface RepositoryCliOverride {
  readonly command: string;
  readonly result: RepositoryCliResult;
  /** Одноразовый отказ: после первого срабатывания снимается. */
  readonly once?: boolean;
}

export interface RepositoryDumpFaults {
  /** Следующий вызов выгрузки вернёт rc=1. */
  failNext: { reason: string } | undefined;
  /** Из следующей выгрузки пропадёт единица (эмуляция неполной выгрузки). */
  dropNextUnit: string | undefined;
}

export interface RepositoryScenarioStand {
  readonly project: ScenarioProject;
  readonly workspaceRoot: string;
  readonly configRoot: string;
  readonly repoRoot: string;
  readonly guard: ConfigurationOperationGuard;
  readonly repositoryService: RepositoryService;
  readonly services: CommandServices & RepositoryFileSyncServices & RepositoryBindServices & RepositoryDatabaseSyncServices;
  readonly fileSyncDeps: RepositoryFileSyncDeps;
  readonly extensionDeps: ExtensionCommandsDeps;
  readonly bindDeps: RepositoryBindDeps;
  readonly databaseDeps: RepositoryDatabaseSyncDeps;
  readonly log: string[];
  readonly infoMessages: string[];
  readonly warnings: string[];
  readonly errors: string[];
  readonly busyMessages: string[];
  readonly openDiffsCalls: MergeDiffPair[][];
  readonly cliRequests: RepositoryCliRequest[];
  readonly commitCalls: { comment: string; fullNames: readonly string[]; recursive: boolean; keepLocked: boolean }[];
  readonly changedFiles: string[];
  readonly affectedUnits: string[];
  readonly dialogRequests: string[];
  /** Ответы пользователя на диалоги; сценарий выставляет их на шаг. */
  dialogs: RepositoryDialogAnswers;
  connectionForm: RepositoryConnectionFormData | undefined;
  commitForm: RepositoryCommitFormData | undefined;
  /** Очередь ответов на диалог конфликтов; пустая очередь — ошибка сценария. */
  conflictChoices: ('compare' | 'replace' | 'keep-local' | 'skip')[];
  rollbackAnswers: boolean[];
  dirtyFilePaths: string[];
  cliOverrides: RepositoryCliOverride[];
  dumpFaults: RepositoryDumpFaults;
  readonly tree: {
    readonly refreshCount: () => number;
    readonly refreshCacheForFiles: readonly (readonly string[])[];
    readonly actionsRefreshCount: () => number;
    readonly reloadCount: () => number;
    readonly markChangedCalls: readonly (readonly string[])[];
    readonly suppressCalls: readonly (readonly string[])[];
  };
  getTarget(): RepositoryTarget;
  /** Быстрый стенд для отдельных сбойных прогонов: проект уже импортирован и подключён. */
  seedConnectedProject(): Promise<RepositoryTarget>;
  rootNode(): RepositoryNodeRef;
  catalogNode(name: string): RepositoryNodeRef;
  formNode(catalog: string, form: string): RepositoryNodeRef;
  editFile(rel: string, content: string): void;
  readProjectFile(rel: string): string;
  readRepositoryFile(rel: string): string;
  writeRepositoryFile(rel: string, content: string): void;
  setDirtyFiles(paths: readonly string[]): void;
  stateScope(): Record<string, unknown>;
  isLocked(fullName: string): boolean;
  dispose(): void;
}

interface FakeRepository {
  readonly root: string;
  readonly locks: Map<string, string>;
}

function parseObjectsFile(filePath: string, target: RepositoryTarget): { fullNames: string[]; recursive: boolean; root: boolean } {
  const xml = fs.readFileSync(filePath, 'utf-8');
  if (xml.includes('<Configuration')) {
    return { fullNames: [getRootLockName(target)], recursive: xml.includes('includeChildObjects="true"'), root: true };
  }
  const fullName = /<Object\s+[^>]*fullName="([^"]+)"/.exec(xml)?.[1];
  if (!fullName) {
    throw new Error(`В Objects.xml нет fullName: ${xml.slice(0, 200)}`);
  }
  return { fullNames: [fullName], recursive: xml.includes('includeChildObjects="true"'), root: false };
}

function extraArg(extraArgs: readonly string[], name: string): string | undefined {
  const index = extraArgs.indexOf(name);
  return index >= 0 ? extraArgs[index + 1] : undefined;
}

function unitLocation(fullName: string): { xmlRel: string; dirRel: string } | null {
  const segments = fullName.split('.');
  if (segments.length < 2) {
    return null;
  }
  const folder = segments[0] === 'Справочник' ? 'Catalogs'
    : segments[0] === 'РегистрРасчета' ? 'CalculationRegisters'
      : segments[0] === 'ВнешнийИсточникДанных' ? 'ExternalDataSources'
        : null;
  if (!folder) {
    return null;
  }
  let dirRel = `${folder}/${segments[1]}`;
  for (let index = 2; index + 1 < segments.length; index += 2) {
    const subFolder = segments[index] === 'Форма' ? 'Forms'
      : segments[index] === 'Макет' ? 'Templates'
        : segments[index] === 'Таблица' ? 'Tables'
          : segments[index] === 'Куб' ? 'Cubes'
            : segments[index] === 'Подсистема' ? 'Subsystems'
              : null;
    if (!subFolder) {
      return null;
    }
    dirRel = `${dirRel}/${subFolder}/${segments[index + 1]}`;
  }
  return { xmlRel: `${dirRel}.xml`, dirRel };
}

/**
 * Стенд сценария хранилища (issue #109, уровень 2): временный проект из пустого
 * каталога + реальная копия `example/2.20/src/cf` после импорта, настоящие
 * `RepositoryService`/команды/потоки, управляемые внешние системы — процесс
 * Конфигуратора (`runRepositoryCli`), выгрузка (`dumpToTemp`), диалоги и формы.
 * Хранилище эмулируется копией `repoRoot` и картой захватов; 1CD для опроса
 * статусов при подключении берётся из реальной фикстуры `example/repository/2.21-bind`.
 */
export function createRepositoryScenarioStand(options: { repositoryServiceOptions?: RepositoryServiceOptions } = {}): RepositoryScenarioStand {
  const project = createScenarioProject('v8-repository-scenario-');
  const repoRoot = createTempDir('v8-repository-scenario-repo-');
  fs.cpSync(EXAMPLE_CF_220, repoRoot, { recursive: true });
  const repo: FakeRepository = { root: repoRoot, locks: new Map() };
  const partialFixture = createPartialDumpFixture(repoRoot, 'ТорговыйУчет');

  const secretStore: SecretStore = createMapSecretStore();
  const repositoryService = new RepositoryService(
    project.workspaceRoot,
    new ProjectSecretStorage(secretStore, project.workspaceRoot),
    options.repositoryServiceOptions
  );
  const guard = new ConfigurationOperationGuard();
  const log: string[] = [];
  const infoMessages: string[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const busyMessages: string[] = [];
  const openDiffsCalls: MergeDiffPair[][] = [];
  const cliRequests: RepositoryCliRequest[] = [];
  const commitCalls: { comment: string; fullNames: readonly string[]; recursive: boolean; keepLocked: boolean }[] = [];
  const changedFiles: string[] = [];
  const affectedUnits: string[] = [];
  const dialogRequests: string[] = [];
  const refreshCacheForFiles: (readonly string[])[] = [];
  const markChangedCalls: (readonly string[])[] = [];
  const suppressCalls: (readonly string[])[] = [];
  let treeRefreshCount = 0;
  let actionsRefreshCount = 0;
  let reloadCount = 0;
  const conflictChoices: ('compare' | 'replace' | 'keep-local' | 'skip')[] = [];
  const rollbackAnswers: boolean[] = [];
  const dirtyFilePaths: string[] = [];
  const cliOverrides: RepositoryCliOverride[] = [];
  const dumpFaults: RepositoryDumpFaults = { failNext: undefined, dropNextUnit: undefined };
  let connectionForm: RepositoryConnectionFormData | undefined;
  let commitForm: RepositoryCommitFormData | undefined;
  let dialogs: RepositoryDialogAnswers = {
    quickPick: () => undefined,
    inputBox: () => undefined,
  };

  const target = (): RepositoryTarget => {
    const resolved = repositoryService.resolveTargetByConfigRoot(project.configRoot);
    if (!resolved) {
      throw new Error('Цель хранилища ещё не создана: нет src/cf/Configuration.xml');
    }
    return resolved;
  };

  const scopeKeyFor = (item: RepositoryTarget): string => buildScopeKey(item.configKind, item.configRoot, item.extensionName ?? '');

  const markConfigurationsClean = (rootPaths: readonly string[]): void => {
    for (const rootPath of rootPaths) {
      const item = repositoryService.resolveTargetByConfigRoot(rootPath);
      if (!item) {
        continue;
      }
      const scopeKey = scopeKeyFor(item);
      saveHashCache(project.workspaceRoot, buildHashSnapshot(scopeKey, item.configRoot));
    }
  };

  const changedConfigurations = (): ChangedConfiguration[] => {
    const item = repositoryService.resolveTargetByConfigRoot(project.configRoot);
    if (!item) {
      return [];
    }
    const scopeKey = scopeKeyFor(item);
    const previous = loadHashCache(project.workspaceRoot, scopeKey);
    const current = buildHashSnapshot(scopeKey, item.configRoot);
    const diff = diffHashSnapshots(previous, current);
    const count = diff.added.length + diff.modified.length + diff.deleted.length;
    return count > 0
      ? [{ kind: item.configKind, rootPath: item.configRoot, name: item.displayName, changedFilesCount: count }]
      : [];
  };

  const recordLog = (line: string): void => { log.push(line); };

  const runRepositoryCli = (request: RepositoryCliRequest): Promise<RepositoryCliResult> => {
    cliRequests.push(request);
    const overrideIndex = cliOverrides.findIndex((item) => item.command === request.command);
    if (overrideIndex >= 0) {
      const override = cliOverrides[overrideIndex];
      if (override.once !== false) {
        cliOverrides.splice(overrideIndex, 1);
      }
      return Promise.resolve(override.result);
    }
    if (request.command === 'repository-bind') {
      const bindOutput = decodeLogFile(fs.readFileSync(scenarioFixturePath(BIND_LOCKS_ROOT, '8.3.27', 'bind-own-locks.out.txt')));
      return Promise.resolve({ status: 'done', output: bindOutput });
    }
    if (request.command === 'repository-create' || request.command === 'repository-update') {
      return Promise.resolve({ status: 'done' });
    }
    const objectsFile = extraArg(request.extraArgs, '-ObjectsFile');
    if (!objectsFile) {
      return Promise.resolve({ status: 'failed', message: `Нет -ObjectsFile для ${request.command}` });
    }
    let parsed: { fullNames: string[]; recursive: boolean; root: boolean };
    try {
      parsed = parseObjectsFile(objectsFile, request.target);
    } catch (error) {
      return Promise.resolve({ status: 'failed', message: error instanceof Error ? error.message : String(error) });
    }
    if (request.command === 'repository-lock') {
      for (const fullName of parsed.fullNames) {
        repo.locks.set(fullName, 'Petrov');
      }
      return Promise.resolve({ status: 'done' });
    }
    if (request.command === 'repository-unlock') {
      for (const fullName of parsed.fullNames) {
        if (parsed.root || parsed.recursive) {
          for (const key of [...repo.locks.keys()]) {
            if (key === fullName || key.startsWith(`${fullName}.`)) {
              repo.locks.delete(key);
            }
          }
        } else {
          repo.locks.delete(fullName);
        }
      }
      return Promise.resolve({ status: 'done' });
    }
    if (request.command === 'repository-commit') {
      const comment = extraArg(request.extraArgs, '-Comment') ?? '';
      commitCalls.push({
        comment,
        fullNames: parsed.fullNames,
        recursive: parsed.recursive,
        keepLocked: request.extraArgs.includes('-KeepLocked'),
      });
      // Помещённая версия становится версией хранилища: для следующих шагов
      // конфликта/сравнения repoRoot синхронизируется с проектом.
      fs.rmSync(repo.root, { recursive: true, force: true });
      fs.cpSync(project.configRoot, repo.root, { recursive: true });
      if (!request.extraArgs.includes('-KeepLocked')) {
        for (const fullName of parsed.fullNames) {
          repo.locks.delete(fullName);
        }
      }
      return Promise.resolve({ status: 'done' });
    }
    return Promise.resolve({ status: 'failed', message: `Неизвестная команда хранилища: ${request.command}` });
  };

  const dumpToTemp = async (
    item: RepositoryTarget,
    request: ConfigurationDumpRequest,
    services: RepositoryFileSyncServices
  ): Promise<RepositoryDumpToTempResult> => {
    if (dumpFaults.failNext) {
      const { reason } = dumpFaults.failNext;
      dumpFaults.failNext = undefined;
      return { ok: false, reason };
    }
    if (request.mode !== 'partial') {
      return { ok: false, reason: `стенд сценария поддерживает только частичную выгрузку, запрошено ${request.mode}` };
    }
    const result = await partialFixture.dumpToTemp(item, request, services);
    if (result.ok && dumpFaults.dropNextUnit) {
      const dropped = dumpFaults.dropNextUnit;
      dumpFaults.dropNextUnit = undefined;
      const location = unitLocation(dropped);
      if (!location) {
        throw new Error(`Не удалось определить путь выгруженной единицы ${dropped}`);
      }
      fs.rmSync(path.join(result.dir, location.xmlRel), { force: true });
      fs.rmSync(path.join(result.dir, location.dirRel), { recursive: true, force: true });
    }
    return result;
  };

  const chooseConflictResolution = (): Promise<'compare' | 'replace' | 'keep-local' | 'skip'> => {
    const choice = conflictChoices.shift();
    if (!choice) {
      return Promise.reject(new Error('Неожиданный диалог конфликта: сценарий не задал ответ'));
    }
    return Promise.resolve(choice);
  };

  const confirmRollback = (): Promise<boolean> => {
    const answer = rollbackAnswers.shift();
    if (answer === undefined) {
      return Promise.reject(new Error('Неожиданный диалог отката: сценарий не задал ответ'));
    }
    return Promise.resolve(answer);
  };

  const fileSyncDeps: RepositoryFileSyncDeps = {
    runRepositoryCli: (request) => runRepositoryCli(request),
    dumpToTemp: (item, request, services) => dumpToTemp(item, request, services),
    chooseConflictResolution: () => chooseConflictResolution(),
    confirmRollback: () => confirmRollback(),
    openDiffs: (pairs) => { openDiffsCalls.push([...pairs]); },
    notifyBusy: (message) => { busyMessages.push(message); },
    notifyInfo: (message) => { infoMessages.push(message); },
    notifyWarning: (message) => { warnings.push(message); },
    notifyError: (message) => { errors.push(message); },
    onChangedFiles: (files) => { changedFiles.push(...files); },
    onAffectedUnits: (units) => { affectedUnits.push(...units); },
    isFileSyncEnabled: () => true,
    getDirtyFilePaths: () => [...dirtyFilePaths],
    now: () => NOW,
  };

  const services = {
    workspaceFolder: { uri: vscode.Uri.file(project.workspaceRoot), name: 'scenario', index: 0 },
    outputChannel: { appendLine: recordLog, show: () => undefined } as unknown as vscode.OutputChannel,
    repositoryService,
    projectSecretStorage: new ProjectSecretStorage(secretStore, project.workspaceRoot),
    supportService: undefined,
    configurationOperationGuard: guard,
    treeProvider: {
      getEntries: () => fs.existsSync(path.join(project.configRoot, 'Configuration.xml'))
        ? [{ kind: 'cf' as const, rootPath: project.configRoot }]
        : [],
      refresh: () => { treeRefreshCount += 1; },
      refreshCacheForFiles: (files: string[]) => { refreshCacheForFiles.push(files); return true; },
    },
    refreshActionsView: () => { actionsRefreshCount += 1; },
    reloadEntries: () => {
      reloadCount += 1;
      repositoryService.invalidateConfigRootCache();
      return Promise.resolve();
    },
    suppressConfigurationReloadForFiles: (files: readonly string[]) => { suppressCalls.push([...files]); },
    markChangedConfigurationByFiles: (files: readonly string[]) => { markChangedCalls.push([...files]); },
    markConfigurationsClean: (rootPaths: readonly string[]) => { markConfigurationsClean(rootPaths); },
    getChangedConfigurations: () => changedConfigurations(),
    setTreeProcessingState: () => undefined,
    bslAnalyzerConfigService: { ensureExists: () => undefined },
    standaloneServerService: {
      refreshHealth: () => Promise.resolve({ configured: false, state: 'stopped', pid: null, url: null, message: '' }),
      stop: () => Promise.reject(new Error('Автономный сервер не используется в сценарии')),
      start: () => Promise.reject(new Error('Автономный сервер не используется в сценарии')),
    },
    repositoryConnectionViewProvider: {
      show: async (
        _mode: string,
        _target: string,
        _initial: unknown,
        onSubmit: (data: RepositoryConnectionFormData) => Promise<RepositoryConnectionSubmitOutcome<unknown>>
      ) => {
        if (!connectionForm) {
          return undefined;
        }
        const outcome = await onSubmit(connectionForm);
        if (!outcome.ok) {
          errors.push(outcome.error);
          return undefined;
        }
        return outcome.value;
      },
    },
    repositoryCommitViewProvider: {
      show: () => Promise.resolve(commitForm),
    },
  } as unknown as RepositoryScenarioStand['services'];

  const extensionDeps: ExtensionCommandsDeps = {
    listDatabaseExtensions: () => Promise.reject(new Error('listDatabaseExtensions не используется в сценарии')),
    decompileExtension: () => Promise.reject(new Error('decompileExtension не используется в сценарии')),
    decompileMainConfiguration: (
      _name: string,
      rootPath: string,
      _workspace: vscode.WorkspaceFolder,
      _output: vscode.OutputChannel,
      _secrets: ProjectSecretStorage,
      hooks?: ConfigurationImportHooks
    ) => {
      hooks?.onProgress?.({ operation: 'Импорт конфигураций', step: 1, steps: 1, phase: 'импорт' });
      project.copyMainFixture(EXAMPLE_CF_220);
      markConfigurationsClean([rootPath]);
      return Promise.resolve(true);
    },
    updateMainConfiguration: () => Promise.reject(new Error('updateMainConfiguration не используется в сценарии импорта')),
    updateExtension: () => Promise.reject(new Error('updateExtension не используется в сценарии импорта')),
    pickImportTargets: () => Promise.reject(new Error('pickImportTargets не используется в сценарии')),
    pickChangedConfigurations: () => Promise.reject(new Error('pickChangedConfigurations не используется в сценарии')),
    repositoryFileSync: fileSyncDeps,
  };

  const bindDeps: RepositoryBindDeps = {
    runPostSync: async (_item, bindServices) => {
      bindServices.markConfigurationsClean([project.configRoot]);
      await bindServices.reloadEntries();
      bindServices.treeProvider.refresh();
      bindServices.refreshActionsView();
      return 'done';
    },
    isWorkspaceTrusted: () => true,
    notifyWarning: (message) => { warnings.push(message); },
    now: () => NOW,
  };

  const databaseDeps: RepositoryDatabaseSyncDeps = {
    applyDatabaseConfiguration: () => Promise.reject(new Error('applyDatabaseConfiguration не используется')),
    decompileMainConfiguration: () => Promise.reject(new Error('decompileMainConfiguration не используется')),
    decompileExtension: () => Promise.reject(new Error('decompileExtension не используется')),
    updateMainConfiguration: () => {
      dialogRequests.push('updateBeforeCommit:main');
      return Promise.resolve(true);
    },
    updateExtension: () => Promise.reject(new Error('updateExtension не используется')),
    confirmUpdateBeforeCommit: () => {
      dialogRequests.push('confirmUpdateBeforeCommit');
      return Promise.resolve(true);
    },
    notifyBusy: (message) => { busyMessages.push(message); },
  };

  const stateScope = (): Record<string, unknown> => {
    const file = path.join(project.workspaceRoot, '.onecdev', 'repository', 'state.json');
    if (!fs.existsSync(file)) {
      return {};
    }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as { scopes?: Record<string, Record<string, unknown>> };
    return Object.values(parsed.scopes ?? {})[0] ?? {};
  };

  return {
    project,
    workspaceRoot: project.workspaceRoot,
    configRoot: project.configRoot,
    repoRoot,
    guard,
    repositoryService,
    services,
    fileSyncDeps,
    extensionDeps,
    bindDeps,
    databaseDeps,
    log,
    infoMessages,
    warnings,
    errors,
    busyMessages,
    openDiffsCalls,
    cliRequests,
    commitCalls,
    changedFiles,
    affectedUnits,
    dialogRequests,
    get dialogs() { return dialogs; },
    set dialogs(value) { dialogs = value; },
    get connectionForm() { return connectionForm; },
    set connectionForm(value) { connectionForm = value; },
    get commitForm() { return commitForm; },
    set commitForm(value) { commitForm = value; },
    conflictChoices,
    rollbackAnswers,
    dirtyFilePaths,
    cliOverrides,
    dumpFaults,
    tree: {
      refreshCount: () => treeRefreshCount,
      refreshCacheForFiles,
      actionsRefreshCount: () => actionsRefreshCount,
      reloadCount: () => reloadCount,
      markChangedCalls,
      suppressCalls,
    },
    getTarget: target,
    seedConnectedProject: async (): Promise<RepositoryTarget> => {
      project.copyMainFixture(EXAMPLE_CF_220);
      markConfigurationsClean([project.configRoot]);
      const item = target();
      await repositoryService.saveBinding(item, { repoPath: repoRoot, repoUser: 'Petrov', repoPassword: '' });
      repositoryService.setConnected(item, true);
      return item;
    },
    rootNode: () => ({
      nodeKind: 'configuration',
      label: 'Основная конфигурация',
      xmlPath: path.join(project.configRoot, 'Configuration.xml'),
    }),
    catalogNode: (name: string): RepositoryNodeRef => {
      const xmlPath = path.join(project.configRoot, 'Catalogs', `${name}.xml`);
      if (!fs.existsSync(xmlPath)) {
        throw new Error(`Нет объекта фикстуры Catalogs/${name}.xml`);
      }
      return { nodeKind: 'Catalog', label: name, xmlPath };
    },
    formNode: (catalog: string, form: string): RepositoryNodeRef => {
      const ownerXmlPath = path.join(project.configRoot, 'Catalogs', `${catalog}.xml`);
      if (!fs.existsSync(ownerXmlPath)) {
        throw new Error(`Нет объекта фикстуры Catalogs/${catalog}.xml`);
      }
      return {
        nodeKind: 'Form',
        label: form,
        xmlPath: ownerXmlPath,
        metaContext: { rootMetaKind: 'Catalog', ownerObjectXmlPath: ownerXmlPath },
      };
    },
    editFile: (rel: string, content: string): void => {
      fs.writeFileSync(path.join(project.configRoot, rel), content, 'utf-8');
    },
    readProjectFile: (rel: string): string => fs.readFileSync(path.join(project.configRoot, rel), 'utf-8'),
    readRepositoryFile: (rel: string): string => fs.readFileSync(path.join(repo.root, rel), 'utf-8'),
    writeRepositoryFile: (rel: string, content: string): void => {
      const file = path.join(repo.root, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content, 'utf-8');
    },
    setDirtyFiles: (paths: readonly string[]): void => {
      dirtyFilePaths.splice(0, dirtyFilePaths.length, ...paths);
    },
    stateScope,
    isLocked: (fullName: string): boolean => repositoryService.isLocked(target(), fullName),
    dispose: (): void => {
      partialFixture.disposeAll();
      removeTempDir(repo.root);
      project.dispose();
    },
  };
}


