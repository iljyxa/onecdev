import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigurationOperationGuard } from '../../infra/process/ConfigurationOperationGuard';
import { RepositoryService, type RepositoryTarget } from '../../infra/repository/RepositoryService';
import { ProjectSecretStorage } from '../../infra/environment/ProjectSecretStorage';
import {
  buildHashSnapshot,
  buildScopeKey,
  computeFileHash,
  loadHashCache,
  saveHashCache,
} from '../../infra/cache/HashCache';
import { loadFileStatIndex } from '../../infra/cache/FileStatIndex';
import { UnloadedChangesScanner } from '../../infra/cache/UnloadedChangesScanner';
import { SupportInfoService } from '../../infra/support/SupportInfoService';
import { pathKey } from '../../infra/fs/PathKey';
import { getRootLockName } from '../../infra/repository/RepositoryObjectNames';
import { buildPendingRepositoryDir } from '../../infra/repository/RepositoryFullUpdatePending';
import {
  runRepositoryFullUpdate,
  type RepositoryFullUpdateResult,
  type RepositoryFullUpdateServices,
} from '../../ui/commands/repository/RepositoryFullUpdate';
import {
  buildCommandDesignerArgs,
  type RepositoryCliRequest,
} from '../../ui/commands/repository/RepositoryCommandRunner';
import {
  finalizeFullUpdateInLease,
  planSkippedConcurrentEntries,
  updateLocalEntriesAfterApply,
} from '../../ui/commands/repository/RepositoryFullUpdateApply';
import { createFullUpdateMetrics } from '../../infra/repository/RepositoryFullUpdateMetrics';
import type { FullUpdatePlanResult } from '../../infra/repository/RepositoryFullUpdatePlan';
import type { MergePlan, MergePlanEntry } from '../../infra/repository/RepositoryMergePlanner';
import type { RepositoryFileSyncDeps } from '../../ui/commands/repository/RepositoryFileSyncShared';
import type { MergeDiffPair, ConflictSummary, NotificationAction } from '../../ui/commands/repository/RepositoryFileSyncDialogs';
import type { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';
import type { SecretStore } from '../../infra/ai/AiSecretStorage';
import { lockFixturePath } from './support/repositoryLockFixtures';
import { bumpAllConfigDumpInfoVersions, bumpConfigDumpInfoVersion } from './support/configDumpInfoFixture';

const EXAMPLE_CF_221 = path.resolve(__dirname, '../../../example/2.21/src/cf');
const EXAMPLE_CF_220 = path.resolve(__dirname, '../../../example/2.20/src/cf');
const EXAMPLE_EVOLC = path.resolve(__dirname, '../../../example/2.21/src/cfe/EVOLC');

interface FixtureCase {
  readonly title: string;
  readonly source: string;
  readonly modifiedRel: string;
  readonly modifiedInfoName: string;
  readonly deletedRel: string;
}

const FIXTURE_CASES: readonly FixtureCase[] = [
  {
    title: '2.21 CF',
    source: EXAMPLE_CF_221,
    modifiedRel: 'Catalogs/Валюты.xml',
    modifiedInfoName: 'Catalog.Валюты',
    deletedRel: 'Catalogs/Валюты/Ext/ManagerModule.bsl',
  },
  {
    title: '2.20 CF',
    source: EXAMPLE_CF_220,
    modifiedRel: 'Catalogs/Валюты.xml',
    modifiedInfoName: 'Catalog.Валюты',
    deletedRel: 'Catalogs/Валюты/Ext/ManagerModule.bsl',
  },
  {
    title: '2.21 CFE EVOLC',
    source: EXAMPLE_EVOLC,
    modifiedRel: 'Catalogs/Склады.xml',
    modifiedInfoName: 'Catalog.Склады',
    deletedRel: 'Catalogs/ев_РабочийПроцесс/Ext/ObjectModule.bsl',
  },
];

function createFakeSecretStore(): SecretStore {
  const map = new Map<string, string>();
  return {
    get: (key: string) => Promise.resolve(map.get(key)),
    store: (key: string, value: string) => {
      map.set(key, value);
      return Promise.resolve();
    },
    delete: (key: string) => {
      map.delete(key);
      return Promise.resolve();
    },
  };
}

function notCalled(name: string): (...args: unknown[]) => never {
  return () => {
    throw new Error(`"${name}" не должен вызываться в этом сценарии`);
  };
}

interface WriteCheck {
  readonly targetPath: string;
  readonly replaceDirectory?: boolean;
}

interface Harness {
  readonly workspaceRoot: string;
  readonly configRoot: string;
  readonly source: string;
  readonly target: RepositoryTarget;
  readonly repositoryService: RepositoryService;
  readonly guard: ConfigurationOperationGuard;
  readonly services: RepositoryFullUpdateServices;
  readonly outputLines: string[];
  readonly suppressCalls: string[][];
  readonly markChangedCalls: string[][];
  readonly cleanCalls: string[][];
  readonly refreshCacheForFilesCalls: string[][];
  readonly writeChecks: WriteCheck[];
  readonly order: string[];
  readonly dirtyPaths: string[];
  readonly nowMs: number;
  treeRefreshCalls: number;
  actionsViewCalls: number;
  reloadCalls: number;
  disposed: number;
  reloadError?: Error;
  cleanup(): void;
}

function createHarness(source: string, options: { support?: boolean } = {}): Harness {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-full-update-'));
  const isExtension = source === EXAMPLE_EVOLC;
  const configRoot = path.join(workspaceRoot, 'src', isExtension ? 'cfe' : 'cf', isExtension ? 'EVOLC' : 'cf');
  fs.mkdirSync(path.dirname(configRoot), { recursive: true });
  fs.cpSync(source, configRoot, { recursive: true });
  const repositoryService = new RepositoryService(workspaceRoot, new ProjectSecretStorage(createFakeSecretStore(), workspaceRoot));
  const target = repositoryService.resolveTargetByConfigRoot(configRoot);
  assert.ok(target, 'цель хранилища должна определяться по копии фикстуры');
  const guard = new ConfigurationOperationGuard();
  const outputLines: string[] = [];
  const suppressCalls: string[][] = [];
  const markChangedCalls: string[][] = [];
  const cleanCalls: string[][] = [];
  const refreshCacheForFilesCalls: string[][] = [];
  const writeChecks: WriteCheck[] = [];
  const order: string[] = [];
  const dirtyPaths: string[] = [];
  const state = {
    treeRefreshCalls: 0,
    actionsViewCalls: 0,
    reloadCalls: 0,
    disposed: 0,
    reloadError: undefined as Error | undefined,
  };
  const outputChannel = { appendLine: (line: string) => outputLines.push(line) } as unknown as vscode.OutputChannel;
  const services: RepositoryFullUpdateServices = {
    configurationOperationGuard: guard,
    workspaceFolder: { uri: vscode.Uri.file(workspaceRoot), name: 'test', index: 0 },
    outputChannel,
    repositoryService,
    projectSecretStorage: {} as unknown as RepositoryFullUpdateServices['projectSecretStorage'],
    supportService: options.support ? new SupportInfoService(outputChannel) : undefined,
    suppressConfigurationReloadForFiles: (files: string[]) => suppressCalls.push([...files]),
    markChangedConfigurationByFiles: (files: string[]) => {
      order.push('changed');
      markChangedCalls.push([...files]);
    },
    treeProvider: {
      refresh: () => {
        state.treeRefreshCalls += 1;
      },
      refreshCacheForFiles: (files: string[]) => {
        refreshCacheForFilesCalls.push([...files]);
        return true;
      },
    } as unknown as MetadataTreeProvider,
    refreshActionsView: () => {
      state.actionsViewCalls += 1;
    },
    reloadEntries: () => {
      state.reloadCalls += 1;
      if (state.reloadError) {
        return Promise.reject(state.reloadError);
      }
      return Promise.resolve();
    },
    markConfigurationsClean: (roots: string[]) => {
      order.push('clean');
      cleanCalls.push([...roots]);
    },
    assertProjectWriteTarget: (targetPath, writeOptions) => {
      writeChecks.push({ targetPath, replaceDirectory: writeOptions?.replaceDirectory });
    },
  };
  const harness: Harness = {
    workspaceRoot,
    configRoot,
    source,
    target,
    repositoryService,
    guard,
    services,
    outputLines,
    suppressCalls,
    markChangedCalls,
    cleanCalls,
    refreshCacheForFilesCalls,
    writeChecks,
    order,
    dirtyPaths,
    nowMs: Date.now() + 3_600_000,
    get treeRefreshCalls() { return state.treeRefreshCalls; },
    set treeRefreshCalls(value: number) { state.treeRefreshCalls = value; },
    get actionsViewCalls() { return state.actionsViewCalls; },
    set actionsViewCalls(value: number) { state.actionsViewCalls = value; },
    get reloadCalls() { return state.reloadCalls; },
    set reloadCalls(value: number) { state.reloadCalls = value; },
    get disposed() { return state.disposed; },
    set disposed(value: number) { state.disposed = value; },
    get reloadError() { return state.reloadError; },
    set reloadError(value: Error | undefined) { state.reloadError = value; },
    cleanup: () => fs.rmSync(workspaceRoot, { recursive: true, force: true }),
  };
  return harness;
}

async function connectHarness(h: Harness): Promise<void> {
  await h.repositoryService.saveBinding(h.target, {
    repoPath: lockFixturePath('8.5.1'),
    repoUser: 'Admin',
    repoPassword: '',
  });
}

function scopeKey(h: Harness): string {
  return buildScopeKey(h.target.configKind, h.target.configRoot, h.target.extensionName ?? '');
}

function saveBaseline(h: Harness): string {
  const key = scopeKey(h);
  saveHashCache(h.workspaceRoot, buildHashSnapshot(key, h.configRoot));
  return key;
}

function makeDump(h: Harness, mutate?: (dir: string) => void): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-full-update-dump-'));
  fs.cpSync(h.source, dir, { recursive: true });
  mutate?.(dir);
  return dir;
}

/** Версия единицы в ConfigDumpInfo.xml меняется вместе с содержимым (иначе план вправе не хешировать выгрузку). */
function bumpDumpUnitVersion(dir: string, metadataName: string, version = 'versions-new'): void {
  const infoPath = path.join(dir, 'ConfigDumpInfo.xml');
  const current = fs.readFileSync(infoPath, 'utf-8');
  fs.writeFileSync(infoPath, bumpConfigDumpInfoVersion(current, metadataName, version), 'utf-8');
}

interface DepsHarness {
  readonly deps: RepositoryFileSyncDeps;
  readonly requests: RepositoryCliRequest[];
  readonly diffs: MergeDiffPair[][];
  readonly summaries: ConflictSummary[];
  readonly notifications: {
    readonly busy: string[];
    readonly info: string[];
    readonly warning: string[];
    readonly error: string[];
    readonly infoActions: (readonly NotificationAction[] | undefined)[];
  };
  disposed(): number;
}

function createDeps(
  h: Harness,
  dumpDir: string,
  overrides: Partial<RepositoryFileSyncDeps> = {}
): DepsHarness {
  const requests: RepositoryCliRequest[] = [];
  const diffs: MergeDiffPair[][] = [];
  const summaries: ConflictSummary[] = [];
  const notifications = { busy: [] as string[], info: [] as string[], warning: [] as string[], error: [] as string[], infoActions: [] as (readonly NotificationAction[] | undefined)[] };
  let disposed = 0;
  const deps: RepositoryFileSyncDeps = {
    runRepositoryCli: (request) => {
      assert.ok(h.guard.heldBy, 'Конфигуратор должен запускаться под арендой guard');
      requests.push(request);
      return Promise.resolve({ status: 'done' });
    },
    dumpToTemp: (_target, request, _services, onProgress) => {
      assert.ok(h.guard.heldBy, 'полная выгрузка должна идти под арендой guard');
      assert.deepStrictEqual(request, { mode: 'full' });
      onProgress?.({ operation: 'Агент', step: 1, steps: 1, phase: 'Выгрузка', percent: 25 });
      return Promise.resolve({
        ok: true,
        dir: dumpDir,
        dispose: () => {
          disposed += 1;
          h.disposed += 1;
        },
      });
    },
    chooseConflictResolution: notCalled('chooseConflictResolution'),
    confirmRollback: notCalled('confirmRollback'),
    openDiffs: (pairs) => {
      diffs.push(pairs);
    },
    notifyBusy: (message) => {
      notifications.busy.push(message);
    },
    notifyInfo: (message, actions) => {
      notifications.info.push(message);
      notifications.infoActions.push(actions);
    },
    notifyWarning: (message) => {
      notifications.warning.push(message);
    },
    notifyError: (message) => {
      notifications.error.push(message);
    },
    isFileSyncEnabled: () => true,
    getDirtyFilePaths: () => h.dirtyPaths,
    now: () => new Date(h.nowMs),
    ...overrides,
  };
  return { deps, requests, diffs, summaries, notifications, disposed: () => disposed };
}

async function runUpdate(
  h: Harness,
  depsHarness: DepsHarness | RepositoryFileSyncDeps,
  options: Parameters<typeof runRepositoryFullUpdate>[3] = {},
  fullUpdateDeps: Parameters<typeof runRepositoryFullUpdate>[4] = {},
  servicesOverrides: Partial<RepositoryFullUpdateServices> = {}
): Promise<RepositoryFullUpdateResult> {
  const deps = 'deps' in depsHarness ? depsHarness.deps : depsHarness;
  return runRepositoryFullUpdate(h.target, { ...h.services, ...servicesOverrides }, deps, options, fullUpdateDeps);
}

function append(filePath: string, text: string): void {
  fs.appendFileSync(filePath, text, 'utf-8');
}

function perfLogLines(lines: readonly string[]): string[] {
  return lines.filter((line) => line.startsWith('[repository][file-sync][perf] full-update '));
}

function metricValue(line: string, key: string): string {
  const match = new RegExp(`(?:^|\\s)${key}=(\\S+)`).exec(line);
  assert.ok(match, `В строке метрик нет поля ${key}: ${line}`);
  return match[1];
}

function assertMetricsLine(line: string, metrics: RepositoryFullUpdateResult['metrics']): void {
  assert.strictEqual(metricValue(line, 'walkedProjectFiles'), String(metrics.walkedProjectFiles));
  assert.strictEqual(metricValue(line, 'walkedDumpFiles'), String(metrics.walkedDumpFiles));
  assert.strictEqual(metricValue(line, 'statIndexHits'), String(metrics.statIndexHits));
  assert.strictEqual(metricValue(line, 'statIndexMisses'), String(metrics.statIndexMisses));
  assert.strictEqual(metricValue(line, 'hashedProjectFiles'), String(metrics.hashedProjectFiles));
  assert.strictEqual(metricValue(line, 'hashedDumpFiles'), String(metrics.hashedDumpFiles));
  assert.strictEqual(metricValue(line, 'skippedUnchangedDumpFiles'), String(metrics.skippedUnchangedDumpFiles));
  assert.strictEqual(metricValue(line, 'snapshotFilesCopied'), String(metrics.snapshotFilesCopied));
  assert.strictEqual(metricValue(line, 'snapshotFilesHashed'), String(metrics.snapshotFilesHashed));
  assert.strictEqual(metricValue(line, 'totalDurationMs'), String(metrics.totalDurationMs));
  const phases = metricValue(line, 'phases');
  for (const phase of Object.keys(metrics.phases)) {
    assert.ok(phases.includes(`${phase}:`), `В строке метрик нет фазы ${phase}: ${line}`);
  }
}

suite('RepositoryFullUpdate — чистое обновление на реальных фикстурах', function () {
  this.timeout(15000);
  const roots: string[] = [];
  teardown(() => {
    roots.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
  });

  for (const fixture of FIXTURE_CASES) {
    test(`${fixture.title}: без подтверждения и сканера, получение -force, выгрузка, план и кэши`, async () => {
      const h = createHarness(fixture.source);
      roots.push(h.workspaceRoot);
      try {
        const key = saveBaseline(h);
        const dumpDir = makeDump(h, (dir) => {
          append(path.join(dir, fixture.modifiedRel), '\n<!-- Версия хранилища -->');
          bumpDumpUnitVersion(dir, fixture.modifiedInfoName);
          fs.mkdirSync(path.join(dir, 'Ext'), { recursive: true });
          fs.writeFileSync(path.join(dir, 'Ext', 'НовыйМодуль.bsl'), '// новый модуль\r\n');
          fs.rmSync(path.join(dir, fixture.deletedRel), { force: true });
        });
        roots.push(dumpDir);
        const unchangedPath = path.join(h.configRoot, 'Configuration.xml');
        const oldDate = new Date('2000-01-01T00:00:00.000Z');
        fs.utimesSync(unchangedPath, oldDate, oldDate);
        const oldMtime = fs.statSync(unchangedPath).mtimeMs;

        const d = createDeps(h, dumpDir);
        const result = await runUpdate(h, d);

        assert.strictEqual(result.outcome, 'done');
        assert.strictEqual(result.databaseUpdated, true);
        assert.strictEqual(result.fileSyncCompleted, true);
        assert.strictEqual(result.locksResumed, false);
        assert.deepStrictEqual(result.conflicts, []);
        assert.strictEqual(result.target.configRoot, h.target.configRoot);
        assert.strictEqual(d.requests.length, 1);
        const request = d.requests[0];
        assert.deepStrictEqual(buildCommandDesignerArgs(request.command, request.extraArgs), [
          '/ConfigurationRepositoryUpdateCfg', '-force',
        ]);
        assert.ok(!request.extraArgs.includes('-ObjectsFile'));
        assert.ok(!request.extraArgs.includes('-Revised'));
        assert.strictEqual(h.target.configKind === 'cfe', request.target.extensionName === 'EVOLC');
        assert.strictEqual(h.disposed, 1);
        assert.strictEqual(h.guard.heldBy, undefined);
        assert.deepStrictEqual(d.notifications.error, []);

        assert.strictEqual(
          fs.readFileSync(path.join(h.configRoot, fixture.modifiedRel), 'utf-8'),
          fs.readFileSync(path.join(dumpDir, fixture.modifiedRel), 'utf-8')
        );
        assert.strictEqual(
          fs.readFileSync(path.join(h.configRoot, 'Ext', 'НовыйМодуль.bsl'), 'utf-8'),
          '// новый модуль\r\n'
        );
        assert.strictEqual(fs.existsSync(path.join(h.configRoot, fixture.deletedRel)), false);
        assert.strictEqual(fs.statSync(unchangedPath).mtimeMs, oldMtime, 'совпадающий файл не должен перезаписываться');

        const cache = loadHashCache(h.workspaceRoot, key);
        assert.strictEqual(cache.files[fixture.modifiedRel], computeFileHash(path.join(dumpDir, fixture.modifiedRel)));
        assert.strictEqual(cache.files['Ext/НовыйМодуль.bsl'], computeFileHash(path.join(dumpDir, 'Ext', 'НовыйМодуль.bsl')));
        assert.strictEqual(cache.files[fixture.deletedRel], undefined);
        assert.strictEqual(cache.files['ConfigDumpInfo.xml'], undefined);
        assert.strictEqual(cache.initializedLocally, undefined);

        const statIndex = loadFileStatIndex(h.workspaceRoot, key);
        assert.strictEqual(statIndex.files[fixture.modifiedRel].hash, cache.files[fixture.modifiedRel]);
        assert.strictEqual(statIndex.files['Ext/НовыйМодуль.bsl'].hash, cache.files['Ext/НовыйМодуль.bsl']);
        assert.strictEqual(statIndex.files[fixture.deletedRel], undefined);
        assert.ok(statIndex.files['Configuration.xml']);

        assert.deepStrictEqual(h.cleanCalls, [[h.configRoot]]);
        assert.ok(h.writeChecks.length > 0);
        assert.ok(h.writeChecks.every((check) => check.replaceDirectory === undefined));
        assert.ok(h.writeChecks.some((check) => check.targetPath === path.join(h.configRoot, fixture.modifiedRel)));
        assert.ok(h.suppressCalls.some((files) => files.includes(path.join(h.configRoot, fixture.modifiedRel))));
        assert.strictEqual(h.reloadCalls, 1);
        assert.strictEqual(h.actionsViewCalls, 1);
        assert.deepStrictEqual(result.deletedFiles, [path.join(h.configRoot, fixture.deletedRel)]);
        assert.ok(result.changedFiles.includes(path.join(h.configRoot, fixture.modifiedRel)));
        assert.ok(result.changedFiles.includes(path.join(h.configRoot, fixture.deletedRel)));
        assert.ok(result.messages.some((message) => message.includes('обновлена из хранилища')));
        assert.deepStrictEqual(result.warnings, []);
        const perfLines = perfLogLines(h.outputLines);
        assert.strictEqual(perfLines.length, 1);
        const perfLine = perfLines[0];
        assertMetricsLine(perfLine, result.metrics);
        const phases = metricValue(perfLine, 'phases');
        for (const phase of [
          'update-database', 'dump', 'plan', 'project-scan', 'dump-hash',
          'apply', 'caches', 'snapshots', 'metadata', 'navigator',
        ]) {
          assert.ok(phases.includes(`${phase}:`), `В строке метрик нет фазы ${phase}: ${perfLine}`);
        }
        assert.ok(!perfLine.includes(h.workspaceRoot));
        assert.ok(!perfLine.includes(h.configRoot));
        assert.ok(result.metrics.walkedProjectFiles > 0);
        assert.ok(result.metrics.walkedDumpFiles > 0);
        assert.ok(result.metrics.totalDurationMs >= 0);
      } finally {
        h.cleanup();
      }
    });
  }

  test('totalDurationMs не удваивает вложенные project-scan/dump-hash и равен времени внешних фаз', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      saveBaseline(h);
      const rel = 'Catalogs/Валюты.xml';
      const dumpDir = makeDump(h, (dir) => {
        append(path.join(dir, rel), '\n<!-- Версия хранилища -->');
        bumpDumpUnitVersion(dir, 'Catalog.Валюты');
      });
      roots.push(dumpDir);
      let tick = h.nowMs;
      const d = createDeps(h, dumpDir, {
        now: () => {
          tick += 1;
          return new Date(tick);
        },
      });
      const result = await runUpdate(h, d);

      assert.strictEqual(result.outcome, 'done');
      const phases = result.metrics.phases;
      const sum = Object.values(phases).reduce((total: number, value) => total + value, 0);
      const nested = (phases['project-scan'] ?? 0) + (phases['dump-hash'] ?? 0);
      assert.ok(result.metrics.totalDurationMs > 0);
      assert.ok(nested > 0);
      assert.strictEqual(result.metrics.totalDurationMs, sum - nested);
      assert.ok(result.metrics.totalDurationMs < sum, 'вложенные фазы не должны попадать в total повторно');
    } finally {
      h.cleanup();
    }
  });

  test('Configuration.xml и ConfigDumpInfo.xml обновляются с бэкапом, совпадающие файлы не перезаписываются', async () => {
    const h = createHarness(EXAMPLE_CF_221, { support: true });
    roots.push(h.workspaceRoot);
    try {
      const key = saveBaseline(h);
      const oldDumpInfo = fs.readFileSync(path.join(h.configRoot, 'ConfigDumpInfo.xml'), 'utf-8');
      const dumpDir = makeDump(h, (dir) => {
        const infoPath = path.join(dir, 'ConfigDumpInfo.xml');
        fs.writeFileSync(infoPath, bumpAllConfigDumpInfoVersions(fs.readFileSync(infoPath, 'utf-8')), 'utf-8');
        append(path.join(dir, 'Configuration.xml'), '\n');
      });
      roots.push(dumpDir);
      const unchangedPath = path.join(h.configRoot, 'Catalogs', 'Валюты.xml');
      const oldDate = new Date('2000-01-01T00:00:00.000Z');
      fs.utimesSync(unchangedPath, oldDate, oldDate);
      const oldMtime = fs.statSync(unchangedPath).mtimeMs;

      const d = createDeps(h, dumpDir);
      const result = await runUpdate(h, d);

      assert.strictEqual(result.outcome, 'done');
      assert.ok(result.backupDir);
      assert.strictEqual(
        fs.readFileSync(path.join(result.backupDir, 'ConfigDumpInfo.xml'), 'utf-8'),
        oldDumpInfo
      );
      assert.strictEqual(
        fs.readFileSync(path.join(h.configRoot, 'ConfigDumpInfo.xml'), 'utf-8'),
        fs.readFileSync(path.join(dumpDir, 'ConfigDumpInfo.xml'), 'utf-8')
      );
      assert.strictEqual(
        fs.readFileSync(path.join(h.configRoot, 'Configuration.xml'), 'utf-8'),
        fs.readFileSync(path.join(dumpDir, 'Configuration.xml'), 'utf-8')
      );
      assert.strictEqual(fs.statSync(unchangedPath).mtimeMs, oldMtime);
      assert.ok(h.writeChecks.some((check) => check.targetPath === path.join(h.configRoot, 'Configuration.xml')));
      assert.ok(h.writeChecks.some((check) => check.targetPath === path.join(h.configRoot, 'ConfigDumpInfo.xml')));
      assert.ok(h.suppressCalls.some((files) => files.includes(path.join(h.configRoot, 'ConfigDumpInfo.xml'))));
      assert.ok(result.changedFiles.includes(path.join(h.configRoot, 'ConfigDumpInfo.xml')));
      assert.ok(result.changedFiles.includes(path.join(h.configRoot, 'Configuration.xml')));
      assert.strictEqual(loadHashCache(h.workspaceRoot, key).files['ConfigDumpInfo.xml'], undefined);
      assert.ok(h.outputLines.some((line) => line.startsWith('[support]')));
      assert.strictEqual(h.reloadCalls, 1);
      assert.match(result.messages.at(-1) ?? '', /обновлена из хранилища/);
    } finally {
      h.cleanup();
    }
  });

  test('ConfigDumpInfo.xml удаляется с бэкапом, если в выгрузке его нет', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      const oldDumpInfo = fs.readFileSync(path.join(h.configRoot, 'ConfigDumpInfo.xml'), 'utf-8');
      const dumpDir = makeDump(h, (dir) => {
        fs.rmSync(path.join(dir, 'ConfigDumpInfo.xml'), { force: true });
      });
      roots.push(dumpDir);
      const d = createDeps(h, dumpDir);
      const result = await runUpdate(h, d);

      assert.strictEqual(result.outcome, 'done');
      assert.ok(result.backupDir);
      assert.strictEqual(fs.existsSync(path.join(h.configRoot, 'ConfigDumpInfo.xml')), false);
      assert.strictEqual(
        fs.readFileSync(path.join(result.backupDir, 'ConfigDumpInfo.xml'), 'utf-8'),
        oldDumpInfo
      );
      const dumpInfoPath = path.join(h.configRoot, 'ConfigDumpInfo.xml');
      assert.ok(result.deletedFiles.includes(dumpInfoPath));
      assert.ok(result.changedFiles.includes(dumpInfoPath));
      assert.ok(h.writeChecks.some((check) => check.targetPath === dumpInfoPath));
      assert.ok(h.suppressCalls.some((files) => files.includes(dumpInfoPath)));
      assert.strictEqual(h.reloadCalls, 0);
      assert.ok(h.refreshCacheForFilesCalls.some((files) => files.includes(dumpInfoPath)));
    } finally {
      h.cleanup();
    }
  });

  test('отсутствующий в проекте ConfigDumpInfo.xml копируется без бэкапа и без assertProjectWriteTarget', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      const dumpDir = makeDump(h);
      roots.push(dumpDir);
      fs.rmSync(path.join(h.configRoot, 'ConfigDumpInfo.xml'), { force: true });
      const d = createDeps(h, dumpDir);
      const result = await runUpdate(h, d, {}, {}, { assertProjectWriteTarget: undefined });

      assert.strictEqual(result.outcome, 'done');
      assert.strictEqual(result.backupDir, undefined);
      assert.strictEqual(
        fs.readFileSync(path.join(h.configRoot, 'ConfigDumpInfo.xml'), 'utf-8'),
        fs.readFileSync(path.join(dumpDir, 'ConfigDumpInfo.xml'), 'utf-8')
      );
      assert.deepStrictEqual(h.writeChecks, []);
    } finally {
      h.cleanup();
    }
  });

  test('эталоны захватов обновляются из выгрузки без hashScopeFiles и captureFromProject', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      await connectHarness(h);
      saveBaseline(h);
      const root = getRootLockName(h.target);
      const unit = 'Справочник.Валюты';
      h.repositoryService.lockState.applyLock(h.target, { anchor: root, members: [root, unit], mode: 'recursive', recursiveRoot: true });
      h.repositoryService.lockState.applyLock(h.target, { anchor: unit, members: [unit, 'Справочник.Удалённый'], mode: 'object' });
      const dumpDir = makeDump(h, (dir) => {
        append(path.join(dir, 'Catalogs/Валюты.xml'), '\n<!-- Версия хранилища -->');
        bumpDumpUnitVersion(dir, 'Catalog.Валюты');
      });
      roots.push(dumpDir);
      const snapshots = h.repositoryService.snapshots;
      snapshots.captureFromProject = () => {
        throw new Error('captureFromProject не должен вызываться');
      };
      const d = createDeps(h, dumpDir, {
        dumpToTemp: (_target, request) => {
          assert.ok(h.guard.heldBy);
          if (request.mode === 'partial') {
            return Promise.resolve({ ok: false, reason: 'нет демо-базы' });
          }
          return Promise.resolve({ ok: true, dir: dumpDir, dispose: () => { h.disposed += 1; } });
        },
      });
      const result = await runUpdate(h, d);

      assert.strictEqual(result.outcome, 'done');
      assert.strictEqual(result.locksResumed, true);
      assert.strictEqual(result.metrics.snapshotFilesHashed, 0);
      assert.ok(result.metrics.snapshotFilesCopied > 0);
      const dumpHash = computeFileHash(path.join(dumpDir, 'Catalogs/Валюты.xml'));
      assert.strictEqual(snapshots.readSnapshotHashes(h.target, unit)?.['Catalogs/Валюты.xml'], dumpHash);
      assert.deepStrictEqual(snapshots.readSnapshotHashes(h.target, 'Справочник.Удалённый'), {});
      const manifest = snapshots.readRootManifestHashes(h.target);
      assert.ok(manifest);
      assert.strictEqual(manifest['Catalogs/Валюты.xml'], computeFileHash(path.join(dumpDir, 'Catalogs/Валюты.xml')));
      assert.strictEqual(manifest['Configuration.xml'], computeFileHash(path.join(dumpDir, 'Configuration.xml')));
      assert.strictEqual(h.disposed, 1);
    } finally {
      h.cleanup();
    }
  });
});

suite('RepositoryFullUpdate — конфликты и выбор пользователя', function () {
  this.timeout(15000);
  const roots: string[] = [];
  teardown(() => {
    roots.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
  });

  function conflictSetup(): { h: Harness; dumpDir: string; rel: string; localHash: string; dumpHash: string; baseHash: string } {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    const rel = 'Catalogs/Валюты.xml';
    const baseHash = saveBaselineForRel(h, rel);
    const localPath = path.join(h.configRoot, rel);
    append(localPath, '\n<!-- Локальная правка -->');
    const localHash = computeFileHash(localPath);
    const dumpDir = makeDump(h, (dir) => {
      append(path.join(dir, rel), '\n<!-- Версия хранилища -->');
      bumpDumpUnitVersion(dir, 'Catalog.Валюты');
    });
    roots.push(dumpDir);
    const dumpHash = computeFileHash(path.join(dumpDir, rel));
    return { h, dumpDir, rel, localHash, dumpHash, baseHash };
  }

  function saveBaselineForRel(h: Harness, rel: string): string {
    saveBaseline(h);
    return computeFileHash(path.join(h.configRoot, rel));
  }

  for (const choice of ['compare', 'replace', 'keep-local'] as const) {
    test(`локально изменённый файл: выбор ${choice}`, async () => {
      const { h, dumpDir, rel, localHash, dumpHash, baseHash } = conflictSetup();
      try {
        const d = createDeps(h, dumpDir, {
          chooseConflictResolution: (summary) => {
            assert.strictEqual(h.guard.heldBy, undefined);
            d.summaries.push(summary);
            return Promise.resolve(choice);
          },
        });
        const result = await runUpdate(h, d);
        const localPath = path.join(h.configRoot, rel);

        assert.strictEqual(result.outcome, 'done');
        assert.strictEqual(d.summaries.length, 1);
        assert.strictEqual(d.summaries[0].operationLabel, 'Полное обновление');
        assert.strictEqual(d.summaries[0].objectLabel, h.target.displayName);
        assert.strictEqual(d.summaries[0].conflictCount, 1);
        assert.deepStrictEqual(d.summaries[0].files, [rel]);
        assert.strictEqual(result.conflicts.length, 1);
        const conflict = result.conflicts[0];
        assert.strictEqual(conflict.path, rel);
        assert.strictEqual(conflict.kind, 'modified');
        assert.strictEqual(conflict.binary, false);
        assert.strictEqual(conflict.dirty, false);
        assert.strictEqual(conflict.hasBaseline, true);
        assert.strictEqual(conflict.localHash, localHash);
        assert.strictEqual(conflict.repositoryHash, dumpHash);
        assert.strictEqual(conflict.baseHash, baseHash);
        assert.strictEqual(conflict.comparison.local.path, localPath);
        assert.strictEqual(conflict.comparison.local.exists, true);
        assert.strictEqual(conflict.comparison.local.hash, localHash);
        assert.strictEqual(conflict.comparison.repository.path, path.join(dumpDir, rel));
        assert.strictEqual(conflict.comparison.repository.exists, true);
        assert.strictEqual(conflict.comparison.repository.hash, dumpHash);
        assert.deepStrictEqual(conflict.options, ['compare', 'replace', 'keep-local']);
        assert.ok(result.backupDir);

        const key = scopeKey(h);
        if (choice === 'keep-local') {
          assert.strictEqual(fs.readFileSync(localPath, 'utf-8').endsWith('<!-- Локальная правка -->'), true);
          assert.strictEqual(fs.existsSync(path.join(result.backupDir, rel)), false);
          const copy = path.join(result.backupDir, 'repository', rel);
          assert.strictEqual(fs.readFileSync(copy, 'utf-8'), fs.readFileSync(path.join(dumpDir, rel), 'utf-8'));
          assert.deepStrictEqual(result.keptLocalFiles, [localPath]);
          assert.deepStrictEqual(h.markChangedCalls, [[localPath]]);
          assert.deepStrictEqual(h.order, ['clean', 'changed']);
          assert.strictEqual(loadHashCache(h.workspaceRoot, key).files[rel], dumpHash);
          const stat = loadFileStatIndex(h.workspaceRoot, key);
          assert.strictEqual(stat.files[rel].hash, localHash);
          const scanner = new UnloadedChangesScanner(h.workspaceRoot, () => h.nowMs);
          const changes = await scanner.scan({ kind: 'cf', rootPath: h.configRoot });
          assert.ok(changes.changed.has(rel));
          assert.deepStrictEqual(d.diffs, []);
          assert.ok(d.notifications.infoActions.some((actions) => actions?.length === 1));
          assert.match(result.messages.join('\n'), /локальные файлы оставлены/);
        } else {
          assert.strictEqual(fs.readFileSync(localPath, 'utf-8'), fs.readFileSync(path.join(dumpDir, rel), 'utf-8'));
          const backup = path.join(result.backupDir, rel);
          assert.strictEqual(fs.existsSync(backup), true);
          assert.ok(result.changedFiles.includes(localPath));
          assert.deepStrictEqual(result.keptLocalFiles, []);
          assert.strictEqual(loadHashCache(h.workspaceRoot, key).files[rel], dumpHash);
          assert.strictEqual(loadFileStatIndex(h.workspaceRoot, key).files[rel].hash, dumpHash);
          if (choice === 'compare') {
            assert.strictEqual(d.diffs.length, 1);
            const pair = d.diffs[0][0];
            assert.strictEqual(pair.local, backup);
            assert.strictEqual(pair.repository, localPath);
            assert.strictEqual(pair.projectSide, 'repository');
            assert.strictEqual(pair.writable, true);
            assert.match(pair.title, /Валюты\.xml.*копия/);
            assert.ok(fs.existsSync(pair.local));
            assert.ok(fs.existsSync(pair.repository));
          } else {
            assert.deepStrictEqual(d.diffs, []);
          }
        }
      } finally {
        h.cleanup();
      }
    });
  }

  test('локально добавленный, удалённый, двоичный и dirty файлы дают один диалог (Esc=keep-local)', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      saveBaseline(h);
      const addedRel = 'Catalogs/Валюты/Ext/Локальный.bsl';
      const deletedRel = 'Catalogs/Валюты/Ext/Help.xml';
      const binaryRel = 'Ext/ParentConfigurations.bin';
      const dirtyRel = 'Catalogs/Валюты/Ext/ObjectModule.bsl';
      fs.writeFileSync(path.join(h.configRoot, addedRel), '// добавлен локально\r\n');
      fs.rmSync(path.join(h.configRoot, deletedRel), { force: true });
      fs.appendFileSync(path.join(h.configRoot, binaryRel), Buffer.from([0, 1, 2]));
      h.dirtyPaths.push(path.join(h.configRoot, dirtyRel));
      const dumpDir = makeDump(h, (dir) => {
        append(path.join(dir, deletedRel), '\n<!-- Версия хранилища -->');
        append(path.join(dir, dirtyRel), '\n// Версия хранилища\r\n');
        bumpDumpUnitVersion(dir, 'Catalog.Валюты');
      });
      roots.push(dumpDir);
      const d = createDeps(h, dumpDir, {
        chooseConflictResolution: (summary) => {
          d.summaries.push(summary);
          return Promise.resolve('keep-local');
        },
      });
      const result = await runUpdate(h, d);

      assert.strictEqual(result.outcome, 'done');
      assert.strictEqual(d.summaries.length, 1);
      assert.deepStrictEqual([...d.summaries[0].files].sort(), [addedRel, deletedRel, binaryRel, dirtyRel].sort());
      const byPath = new Map(result.conflicts.map((item) => [item.path, item]));
      assert.strictEqual(byPath.get(addedRel)?.kind, 'added');
      assert.strictEqual(byPath.get(addedRel)?.repositoryHash, null);
      assert.strictEqual(byPath.get(addedRel)?.comparison.repository.exists, false);
      assert.strictEqual(byPath.get(deletedRel)?.kind, 'deleted');
      assert.strictEqual(byPath.get(deletedRel)?.localHash, null);
      assert.strictEqual(byPath.get(deletedRel)?.comparison.local.exists, false);
      assert.strictEqual(byPath.get(binaryRel)?.binary, true);
      assert.strictEqual(byPath.get(dirtyRel)?.dirty, true);
      assert.strictEqual(byPath.get(dirtyRel)?.kind, 'modified');

      assert.ok(fs.existsSync(path.join(h.configRoot, addedRel)));
      assert.strictEqual(fs.existsSync(path.join(h.configRoot, deletedRel)), false);
      assert.ok(fs.readFileSync(path.join(h.configRoot, binaryRel)).length > 0);
      assert.ok(result.keptLocalFiles.includes(path.join(h.configRoot, addedRel)));
      assert.ok(result.keptLocalFiles.includes(path.join(h.configRoot, deletedRel)));
      assert.strictEqual(fs.existsSync(path.join(result.backupDir ?? '', 'repository', deletedRel)), true);
      assert.strictEqual(fs.existsSync(path.join(result.backupDir ?? '', 'repository', addedRel)), false);
      assert.deepStrictEqual(d.diffs, []);
    } finally {
      h.cleanup();
    }
  });

  test('replace удаляет локально добавленный файл с бэкапом и восстанавливает локально удалённый', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      saveBaseline(h);
      const addedRel = 'Catalogs/Валюты/Ext/Локальный.bsl';
      const deletedRel = 'Catalogs/Валюты/Ext/Help.xml';
      fs.writeFileSync(path.join(h.configRoot, addedRel), '// добавлен локально\r\n');
      fs.rmSync(path.join(h.configRoot, deletedRel), { force: true });
      const dumpDir = makeDump(h);
      roots.push(dumpDir);
      const d = createDeps(h, dumpDir, {
        chooseConflictResolution: () => Promise.resolve('replace'),
      });
      const result = await runUpdate(h, d);

      assert.strictEqual(result.outcome, 'done');
      assert.strictEqual(fs.existsSync(path.join(h.configRoot, addedRel)), false);
      assert.ok(fs.existsSync(path.join(h.configRoot, deletedRel)));
      assert.strictEqual(
        fs.readFileSync(path.join(h.configRoot, deletedRel), 'utf-8'),
        fs.readFileSync(path.join(dumpDir, deletedRel), 'utf-8')
      );
      assert.strictEqual(
        fs.readFileSync(path.join(result.backupDir ?? '', addedRel), 'utf-8'),
        '// добавлен локально\r\n'
      );
      assert.ok(result.deletedFiles.includes(path.join(h.configRoot, addedRel)));
      assert.ok(result.changedFiles.includes(path.join(h.configRoot, deletedRel)));
    } finally {
      h.cleanup();
    }
  });

  test('без надёжной базовой линии расходящийся файл остаётся конфликтом', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      const rel = 'Catalogs/Валюты.xml';
      const localPath = path.join(h.configRoot, rel);
      append(localPath, '\n<!-- Локальная правка -->');
      const dumpDir = makeDump(h, (dir) => {
        append(path.join(dir, rel), '\n<!-- Версия хранилища -->');
      });
      roots.push(dumpDir);
      const d = createDeps(h, dumpDir, {
        chooseConflictResolution: () => Promise.resolve('keep-local'),
      });
      const result = await runUpdate(h, d);

      assert.strictEqual(result.outcome, 'done');
      assert.strictEqual(result.conflicts.length, 1);
      assert.strictEqual(result.conflicts[0].hasBaseline, false);
      assert.strictEqual(result.conflicts[0].baseHash, null);
      assert.ok(fs.readFileSync(localPath, 'utf-8').endsWith('<!-- Локальная правка -->'));
      assert.ok(fs.existsSync(path.join(result.backupDir ?? '', 'repository', rel)));
    } finally {
      h.cleanup();
    }
  });

  test('правка во время диалога переводит файл в конфликт и повторяет диалог', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      saveBaseline(h);
      const conflictRel = 'Catalogs/Валюты.xml';
      const silentRel = 'Catalogs/Банки.xml';
      const conflictPath = path.join(h.configRoot, conflictRel);
      const silentPath = path.join(h.configRoot, silentRel);
      append(conflictPath, '\n<!-- Локальная правка -->');
      const dumpDir = makeDump(h, (dir) => {
        append(path.join(dir, conflictRel), '\n<!-- Версия хранилища -->');
        append(path.join(dir, silentRel), '\n<!-- Версия хранилища -->');
        bumpDumpUnitVersion(dir, 'Catalog.Валюты');
        bumpDumpUnitVersion(dir, 'Catalog.Банки');
      });
      roots.push(dumpDir);
      const d = createDeps(h, dumpDir, {
        chooseConflictResolution: (summary) => {
          d.summaries.push(summary);
          if (d.summaries.length === 1) {
            append(silentPath, '\n<!-- Правка во время диалога -->');
            return Promise.resolve('replace');
          }
          assert.strictEqual(h.guard.heldBy, undefined);
          assert.ok(fs.readFileSync(silentPath, 'utf-8').endsWith('<!-- Правка во время диалога -->'));
          return Promise.resolve('replace');
        },
      });
      const result = await runUpdate(h, d);

      assert.strictEqual(result.outcome, 'done');
      assert.strictEqual(d.summaries.length, 2);
      assert.ok(!d.summaries[0].files.includes(silentRel));
      assert.ok(d.summaries[1].files.includes(silentRel));
      assert.ok(d.summaries[1].files.includes(conflictRel));
      assert.strictEqual(result.conflicts.length, 2);
      assert.strictEqual(
        fs.readFileSync(silentPath, 'utf-8'),
        fs.readFileSync(path.join(dumpDir, silentRel), 'utf-8')
      );
      assert.match(
        fs.readFileSync(path.join(result.backupDir ?? '', silentRel), 'utf-8'),
        /Правка во время диалога/
      );
    } finally {
      h.cleanup();
    }
  });

  test('удаление файла во время диалога переводит его в удалённый конфликт', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      saveBaseline(h);
      const conflictRel = 'Catalogs/Валюты.xml';
      const deletedRel = 'Catalogs/Банки.xml';
      const deletedPath = path.join(h.configRoot, deletedRel);
      append(path.join(h.configRoot, conflictRel), '\n<!-- Локальная правка -->');
      const dumpDir = makeDump(h, (dir) => {
        append(path.join(dir, conflictRel), '\n<!-- Версия хранилища -->');
      });
      roots.push(dumpDir);
      const d = createDeps(h, dumpDir, {
        chooseConflictResolution: (summary) => {
          d.summaries.push(summary);
          if (d.summaries.length === 1) {
            fs.rmSync(deletedPath, { force: true });
          }
          return Promise.resolve('replace');
        },
      });
      const result = await runUpdate(h, d);

      assert.strictEqual(result.outcome, 'done');
      assert.strictEqual(d.summaries.length, 2);
      assert.ok(d.summaries[1].files.includes(deletedRel));
      const deletedConflict = result.conflicts.find((item) => item.path === deletedRel);
      assert.ok(deletedConflict);
      assert.strictEqual(deletedConflict.kind, 'deleted');
      assert.strictEqual(deletedConflict.localHash, null);
      assert.strictEqual(deletedConflict.repositoryHash, computeFileHash(path.join(dumpDir, deletedRel)));
      assert.strictEqual(fs.existsSync(deletedPath), true);
    } finally {
      h.cleanup();
    }
  });

  test('правка между проверкой и применением не перезаписывается молча (skippedConcurrentFiles)', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      saveBaseline(h);
      const rel = 'Catalogs/Валюты.xml';
      const localPath = path.join(h.configRoot, rel);
      const dumpDir = makeDump(h, (dir) => {
        append(path.join(dir, rel), '\n<!-- Версия хранилища -->');
        bumpDumpUnitVersion(dir, 'Catalog.Валюты');
      });
      roots.push(dumpDir);
      const originalRunExclusive = h.guard.runExclusive.bind(h.guard);
      let calls = 0;
      h.guard.runExclusive = async <T>(title: string, operation: () => Promise<T>) => {
        calls += 1;
        if (calls === 2) {
          append(localPath, '\n<!-- Правка между проверкой и применением -->');
        }
        return originalRunExclusive(title, operation);
      };
      const d = createDeps(h, dumpDir, {
        chooseConflictResolution: (summary) => {
          d.summaries.push(summary);
          assert.ok(fs.readFileSync(localPath, 'utf-8').endsWith('<!-- Правка между проверкой и применением -->'));
          return Promise.resolve('replace');
        },
      });
      const result = await runUpdate(h, d);

      assert.strictEqual(result.outcome, 'done');
      assert.strictEqual(d.summaries.length, 1);
      assert.deepStrictEqual(d.summaries[0].files, [rel]);
      assert.strictEqual(result.conflicts.length, 1);
      assert.ok(result.changedFiles.includes(localPath));
      assert.match(
        fs.readFileSync(path.join(result.backupDir ?? '', rel), 'utf-8'),
        /Правка между проверкой и применением/
      );
      assert.strictEqual(fs.readFileSync(localPath, 'utf-8'), fs.readFileSync(path.join(dumpDir, rel), 'utf-8'));
    } finally {
      h.cleanup();
    }
  });

  test('compare: окна сравнения и writable зависят от захвата единицы', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      await connectHarness(h);
      saveBaseline(h);
      const lockedRel = 'Catalogs/Контрагенты/Ext/ObjectModule.bsl';
      const unlockedRel = 'Catalogs/Валюты/Ext/ManagerModule.bsl';
      h.repositoryService.lockState.applyLock(h.target, {
        anchor: 'Справочник.Контрагенты',
        members: ['Справочник.Контрагенты'],
        mode: 'object',
      });
      for (const rel of [lockedRel, unlockedRel]) {
        append(path.join(h.configRoot, rel), '\n// Локальная правка\r\n');
      }
      const dumpDir = makeDump(h, (dir) => {
        for (const rel of [lockedRel, unlockedRel]) {
          append(path.join(dir, rel), '\n// Версия хранилища\r\n');
        }
        bumpDumpUnitVersion(dir, 'Catalog.Контрагенты');
        bumpDumpUnitVersion(dir, 'Catalog.Валюты');
      });
      roots.push(dumpDir);
      const d = createDeps(h, dumpDir, {
        chooseConflictResolution: () => Promise.resolve('compare'),
      });
      const result = await runUpdate(h, d);

      assert.strictEqual(result.outcome, 'done');
      assert.strictEqual(d.diffs.length, 1);
      assert.strictEqual(d.diffs[0].length, 2);
      const lockedPair = d.diffs[0].find((pair) => pair.repository === path.join(h.configRoot, lockedRel));
      const unlockedPair = d.diffs[0].find((pair) => pair.repository === path.join(h.configRoot, unlockedRel));
      assert.ok(lockedPair);
      assert.ok(unlockedPair);
      assert.strictEqual(lockedPair.writable, true);
      assert.strictEqual(unlockedPair.writable, false);
    } finally {
      h.cleanup();
    }
  });

  test('keep-local: повторный диалог и выбор "skip" трактуется как keep-local', async () => {
    const { h, dumpDir } = conflictSetup();
    try {
      const d = createDeps(h, dumpDir, {
        chooseConflictResolution: () => Promise.resolve('skip' as const),
      });
      const result = await runUpdate(h, d);
      assert.strictEqual(result.outcome, 'done');
      assert.strictEqual(result.keptLocalFiles.length, 1);
      assert.ok(fs.readFileSync(path.join(h.configRoot, 'Catalogs/Валюты.xml'), 'utf-8').endsWith('<!-- Локальная правка -->'));
    } finally {
      h.cleanup();
    }
  });

  test('keep-local неподдерживаемого файла сохраняет baseline и даёт конфликт на следующем обновлении', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      const key = saveBaseline(h);
      const rel = 'Catalogs/Валюты/Ext/Help/ru.html';
      const localPath = path.join(h.configRoot, rel);
      append(localPath, '\n<!-- локальная правка -->');
      const localHash = computeFileHash(localPath);
      const dumpDir = makeDump(h, (dir) => {
        append(path.join(dir, rel), '\n<!-- версия хранилища -->');
        bumpDumpUnitVersion(dir, 'Catalog.Валюты');
      });
      roots.push(dumpDir);
      const dumpHash = computeFileHash(path.join(dumpDir, rel));
      const d = createDeps(h, dumpDir, {
        chooseConflictResolution: (summary) => {
          d.summaries.push(summary);
          return Promise.resolve('keep-local');
        },
      });

      const first = await runUpdate(h, d);
      assert.strictEqual(first.outcome, 'done');
      const statIndex = loadFileStatIndex(h.workspaceRoot, key);
      assert.strictEqual(statIndex.files[rel].hash, localHash);
      assert.strictEqual(statIndex.files[rel].baselineHash, dumpHash);
      const localStat = fs.statSync(localPath);
      assert.strictEqual(statIndex.files[rel].size, localStat.size);
      assert.strictEqual(statIndex.files[rel].mtimeMs, localStat.mtimeMs);

      const second = await runUpdate(h, d);
      assert.strictEqual(second.outcome, 'done');
      assert.strictEqual(d.summaries.length, 2);
      const conflict = second.conflicts.find((item) => item.path === rel);
      assert.ok(conflict);
      assert.strictEqual(conflict.kind, 'modified');
      assert.strictEqual(conflict.hasBaseline, true);
      assert.strictEqual(conflict.baseHash, dumpHash);
      assert.strictEqual(conflict.repositoryHash, dumpHash);
      assert.strictEqual(conflict.localHash, localHash);
    } finally {
      h.cleanup();
    }
  });

  test('локально добавленный неподдерживаемый файл: keep-local два обновления дают конфликт, replace удаляет', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      const key = saveBaseline(h);
      const rel = 'Catalogs/Валюты/Ext/Help/local.html';
      const localPath = path.join(h.configRoot, rel);
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      fs.writeFileSync(localPath, '<html>локальный</html>', 'utf-8');
      const localHash = computeFileHash(localPath);
      const dumpDir = makeDump(h);
      roots.push(dumpDir);
      let choice: 'keep-local' | 'replace' = 'keep-local';
      const d = createDeps(h, dumpDir, {
        chooseConflictResolution: (summary) => {
          d.summaries.push(summary);
          return Promise.resolve(choice);
        },
      });

      const first = await runUpdate(h, d);
      assert.strictEqual(first.outcome, 'done');
      assert.deepStrictEqual(d.summaries[0].files, [rel]);
      assert.strictEqual(first.conflicts.find((item) => item.path === rel)?.kind, 'added');
      assert.ok(fs.existsSync(localPath));
      const afterFirst = loadFileStatIndex(h.workspaceRoot, key);
      assert.strictEqual(afterFirst.files[rel].hash, localHash);
      assert.strictEqual(afterFirst.files[rel].baselineHash, undefined, 'локально добавленный файл не получает baseline');
      assert.strictEqual(afterFirst.files[rel].deleted, undefined);

      const second = await runUpdate(h, d);
      assert.strictEqual(second.outcome, 'done');
      assert.strictEqual(d.summaries.length, 2);
      assert.deepStrictEqual(d.summaries[1].files, [rel]);
      const secondConflict = second.conflicts.find((item) => item.path === rel);
      assert.ok(secondConflict);
      assert.strictEqual(secondConflict.kind, 'added');
      assert.ok(fs.existsSync(localPath), 'повторное обновление не удаляет локально добавленный файл молча');

      choice = 'replace';
      const third = await runUpdate(h, d);
      assert.strictEqual(third.outcome, 'done');
      assert.strictEqual(d.summaries.length, 3);
      assert.strictEqual(fs.existsSync(localPath), false);
      assert.ok(third.deletedFiles.includes(localPath));
      assert.strictEqual(loadFileStatIndex(h.workspaceRoot, key).files[rel], undefined);
    } finally {
      h.cleanup();
    }
  });

  test('локально удалённый неподдерживаемый файл: keep-local оставляет tombstone и конфликт, replace восстанавливает', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      const key = saveBaseline(h);
      const rel = 'Catalogs/Валюты/Ext/Help/ru.html';
      const localPath = path.join(h.configRoot, rel);
      const dumpDir = makeDump(h);
      roots.push(dumpDir);
      const dumpHash = computeFileHash(path.join(dumpDir, rel));
      const warm = await runUpdate(h, createDeps(h, dumpDir));
      assert.strictEqual(warm.outcome, 'done', `ожидался успех: ${[...warm.warnings, ...warm.messages].join(' | ')}`);
      const baselineIndex = loadFileStatIndex(h.workspaceRoot, key);
      assert.strictEqual(baselineIndex.files[rel].baselineHash, dumpHash);
      fs.rmSync(localPath, { force: true });

      let choice: 'keep-local' | 'replace' = 'keep-local';
      const d = createDeps(h, dumpDir, {
        chooseConflictResolution: (summary) => {
          d.summaries.push(summary);
          return Promise.resolve(choice);
        },
      });
      const first = await runUpdate(h, d);
      assert.strictEqual(first.outcome, 'done');
      assert.deepStrictEqual(d.summaries[0].files, [rel]);
      const firstConflict = first.conflicts.find((item) => item.path === rel);
      assert.ok(firstConflict);
      assert.strictEqual(firstConflict.kind, 'deleted');
      assert.strictEqual(firstConflict.hasBaseline, true);
      assert.strictEqual(firstConflict.baseHash, dumpHash);
      assert.strictEqual(fs.existsSync(localPath), false);
      const afterFirst = loadFileStatIndex(h.workspaceRoot, key);
      assert.strictEqual(afterFirst.files[rel].deleted, true);
      assert.strictEqual(afterFirst.files[rel].baselineHash, dumpHash);

      const second = await runUpdate(h, d);
      assert.strictEqual(second.outcome, 'done');
      assert.strictEqual(d.summaries.length, 2);
      assert.deepStrictEqual(d.summaries[1].files, [rel]);
      const secondConflict = second.conflicts.find((item) => item.path === rel);
      assert.ok(secondConflict);
      assert.strictEqual(secondConflict.kind, 'deleted');
      assert.strictEqual(fs.existsSync(localPath), false, 'удаление пользователя не должно затираться молча');
      const afterSecond = loadFileStatIndex(h.workspaceRoot, key);
      assert.strictEqual(afterSecond.files[rel].deleted, true);
      assert.strictEqual(afterSecond.files[rel].baselineHash, dumpHash);

      choice = 'replace';
      const third = await runUpdate(h, d);
      assert.strictEqual(third.outcome, 'done');
      assert.strictEqual(d.summaries.length, 3);
      assert.ok(fs.existsSync(localPath));
      assert.strictEqual(fs.readFileSync(localPath, 'utf-8'), fs.readFileSync(path.join(dumpDir, rel), 'utf-8'));
      const afterReplace = loadFileStatIndex(h.workspaceRoot, key);
      assert.strictEqual(afterReplace.files[rel].deleted, undefined);
      assert.strictEqual(afterReplace.files[rel].hash, dumpHash);
      assert.strictEqual(afterReplace.files[rel].baselineHash, dumpHash);
    } finally {
      h.cleanup();
    }
  });
});

suite('RepositoryFullUpdate — занятость guard, ошибки и восстановление', function () {
  this.timeout(15000);
  const roots: string[] = [];
  teardown(() => {
    roots.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
  });

  test('guard занят до старта: busy без вызова CLI и выгрузки', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      const lease = h.guard.tryAcquire('Загрузка');
      const d = createDeps(h, '', {
        runRepositoryCli: notCalled('runRepositoryCli'),
        dumpToTemp: notCalled('dumpToTemp'),
      });
      const result = await runUpdate(h, d);
      assert.strictEqual(result.outcome, 'busy');
      assert.strictEqual(result.databaseUpdated, false);
      assert.strictEqual(result.fileSyncCompleted, false);
      assert.strictEqual(d.notifications.busy.length, 1);
      assert.ok(result.messages.length > 0);
      assert.strictEqual(h.guard.heldBy, 'Загрузка');
      lease?.release();
    } finally {
      h.cleanup();
    }
  });

  test('lease №1 занят после проверки: busy, база не обновлялась', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      const originalRunExclusive = h.guard.runExclusive.bind(h.guard);
      let other: ReturnType<ConfigurationOperationGuard['tryAcquire']>;
      let once = true;
      h.guard.runExclusive = async <T>(title: string, operation: () => Promise<T>) => {
        if (once) {
          once = false;
          other = h.guard.tryAcquire('Другая операция');
        }
        return originalRunExclusive(title, operation);
      };
      const d = createDeps(h, '', {
        runRepositoryCli: notCalled('runRepositoryCli'),
        dumpToTemp: notCalled('dumpToTemp'),
      });
      const result = await runUpdate(h, d);
      assert.strictEqual(result.outcome, 'busy');
      assert.strictEqual(result.databaseUpdated, false);
      assert.strictEqual(d.notifications.busy.length, 1);
      other?.release();
    } finally {
      h.cleanup();
    }
  });

  test('guard занят между арендами: busy, база обновлена, файлы не перенесены', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      saveBaseline(h);
      const rel = 'Catalogs/Валюты.xml';
      append(path.join(h.configRoot, rel), '\n<!-- Локальная правка -->');
      const dumpDir = makeDump(h, (dir) => {
        append(path.join(dir, rel), '\n<!-- Версия хранилища -->');
        bumpDumpUnitVersion(dir, 'Catalog.Валюты');
      });
      roots.push(dumpDir);
      let overlapping: ReturnType<ConfigurationOperationGuard['tryAcquire']>;
      const d = createDeps(h, dumpDir, {
        chooseConflictResolution: () => {
          overlapping = h.guard.tryAcquire('Загрузка');
          return Promise.resolve('replace');
        },
      });
      const result = await runUpdate(h, d);

      assert.strictEqual(result.outcome, 'busy');
      assert.strictEqual(result.databaseUpdated, true);
      assert.strictEqual(result.fileSyncCompleted, false);
      assert.strictEqual(h.disposed, 1);
      assert.match(result.warnings.join('\n'), /база уже обновлена, файлы проекта не перенесены/);
      assert.match(fs.readFileSync(path.join(h.configRoot, rel), 'utf-8'), /Локальная правка/);
      assert.strictEqual(h.cleanCalls.length, 0);
      overlapping?.release();
    } finally {
      h.cleanup();
    }
  });

  for (const outcome of ['failed', 'interrupted', 'throw'] as const) {
    test(`получение из хранилища не удалось (${outcome}): файлы не меняются`, async () => {
      const h = createHarness(EXAMPLE_CF_221);
      roots.push(h.workspaceRoot);
      try {
        const blocking = path.join(h.configRoot, 'Catalogs', 'Валюты.xml');
        const before = computeFileHash(blocking);
        const d = createDeps(h, '', {
          runRepositoryCli: () => {
            if (outcome === 'throw') {
              throw new Error('Сбой получения');
            }
            return Promise.resolve(outcome === 'interrupted'
              ? { status: 'interrupted', message: 'Сбой получения' }
              : { status: 'failed', message: 'Сбой получения' });
          },
          dumpToTemp: notCalled('dumpToTemp'),
        });
        const result = await runUpdate(h, d);

        assert.strictEqual(result.outcome, outcome === 'interrupted' ? 'interrupted' : 'failed');
        assert.strictEqual(result.databaseUpdated, false);
        assert.strictEqual(result.fileSyncCompleted, false);
        assert.strictEqual(result.locksResumed, false);
        assert.strictEqual(computeFileHash(blocking), before);
        assert.strictEqual(h.reloadCalls, 0);
        assert.ok(result.warnings.some((message) => message.includes('Сбой получения')));
        if (outcome === 'interrupted') {
          assert.ok(d.notifications.warning.some((message) => message.includes('Сбой получения')));
          assert.deepStrictEqual(d.notifications.error, []);
        } else {
          assert.ok(d.notifications.error.some((message) => message.includes('Сбой получения')));
        }
        assert.strictEqual(h.guard.heldBy, undefined);
      } finally {
        h.cleanup();
      }
    });
  }

  for (const mode of ['dump-failed', 'dump-error', 'empty-dump'] as const) {
    test(`выгрузка не удалась (${mode}): база обновлена, файлы прежние`, async () => {
      const h = createHarness(EXAMPLE_CF_221);
      roots.push(h.workspaceRoot);
      try {
        const before = computeFileHash(path.join(h.configRoot, 'Catalogs', 'Валюты.xml'));
        const dumpDir = mode === 'empty-dump'
          ? makeDump(h, (dir) => fs.rmSync(path.join(dir, 'Configuration.xml'), { force: true }))
          : makeDump(h);
        roots.push(dumpDir);
        const d = createDeps(h, dumpDir, {
          dumpToTemp: () => {
            if (mode === 'dump-error') {
              throw new Error('Сбой выгрузки');
            }
            if (mode === 'dump-failed') {
              return Promise.resolve({ ok: false, reason: 'Сбой выгрузки' });
            }
            return Promise.resolve({ ok: true, dir: dumpDir, dispose: () => { h.disposed += 1; } });
          },
        });
        const result = await runUpdate(h, d);

        assert.strictEqual(result.outcome, 'failed');
        assert.strictEqual(result.databaseUpdated, true);
        assert.strictEqual(result.fileSyncCompleted, false);
        assert.strictEqual(computeFileHash(path.join(h.configRoot, 'Catalogs', 'Валюты.xml')), before);
        assert.match(result.warnings.join('\n'), /база уже обновлена/);
        assert.match(result.warnings.join('\n'), /Импортировать из базы/);
        assert.strictEqual(h.disposed, mode === 'empty-dump' ? 1 : 0);
        assert.strictEqual(h.reloadCalls, 0);
      } finally {
        h.cleanup();
      }
    });
  }

  test('ошибка планирования после обновления базы: файлы не меняются, ошибка отражена', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      const dumpDir = makeDump(h);
      roots.push(dumpDir);
      let releasedOnce = false;
      const subscription = h.guard.onDidChangeBusy((busy) => {
        if (!busy && !releasedOnce) {
          releasedOnce = true;
          fs.rmSync(dumpDir, { recursive: true, force: true });
        }
      });
      try {
        const d = createDeps(h, dumpDir);
        const result = await runUpdate(h, d);
        assert.strictEqual(result.outcome, 'failed');
        assert.strictEqual(result.databaseUpdated, true);
        assert.strictEqual(result.fileSyncCompleted, false);
        assert.match(result.warnings.join('\n'), /база уже обновлена/);
        assert.match(result.warnings.join('\n'), /выгрузк/i);
        assert.strictEqual(h.disposed, 1);
        assert.strictEqual(h.reloadCalls, 0);
      } finally {
        subscription.dispose();
      }
    } finally {
      h.cleanup();
    }
  });

  test('ошибка применения после бэкапа: результат failed, бэкапы не теряются', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      saveBaseline(h);
      const conflictRel = 'Catalogs/Банки.xml';
      const silentRel = 'Catalogs/Валюты.xml';
      append(path.join(h.configRoot, conflictRel), '\n<!-- Локальная правка -->');
      const dumpDir = makeDump(h, (dir) => {
        append(path.join(dir, conflictRel), '\n<!-- Версия хранилища -->');
        append(path.join(dir, silentRel), '\n<!-- Версия хранилища -->');
        bumpDumpUnitVersion(dir, 'Catalog.Банки');
        bumpDumpUnitVersion(dir, 'Catalog.Валюты');
      });
      roots.push(dumpDir);
      const d = createDeps(h, dumpDir, {
        chooseConflictResolution: () => {
          fs.rmSync(path.join(dumpDir, silentRel), { force: true });
          return Promise.resolve('keep-local');
        },
      });
      const result = await runUpdate(h, d);

      assert.strictEqual(result.outcome, 'failed');
      assert.strictEqual(result.databaseUpdated, true);
      assert.strictEqual(result.fileSyncCompleted, false);
      assert.ok(result.backupDir);
      assert.ok(fs.existsSync(path.join(result.backupDir, 'repository', conflictRel)));
      assert.ok(result.warnings.some((message) => message.includes('база уже обновлена, замена файлов не завершена')));
      assert.ok(d.notifications.warning.some((message) => message.includes('прежние версии файлов проекта сохранены')));
      assert.match(fs.readFileSync(path.join(h.configRoot, conflictRel), 'utf-8'), /Локальная правка/);
      assert.strictEqual(h.disposed, 1);
      assert.strictEqual(h.cleanCalls.length, 0);
      const perfLines = perfLogLines(h.outputLines);
      assert.strictEqual(perfLines.length, 1, 'строка метрик должна писаться и при ошибке после планирования');
      assertMetricsLine(perfLines[0], result.metrics);
      const phases = metricValue(perfLines[0], 'phases');
      for (const phase of ['update-database', 'dump', 'plan', 'project-scan', 'dump-hash', 'apply']) {
        assert.ok(phases.includes(`${phase}:`), `В строке метрик при ошибке нет фазы ${phase}: ${perfLines[0]}`);
      }
      assert.ok(result.metrics.walkedProjectFiles > 0);
      assert.ok(result.metrics.hashedProjectFiles > 0);
    } finally {
      h.cleanup();
    }
  });

  test('ошибка кэша (HashCache): файлы применены, ConfigDumpInfo не тронут, предупреждение, clean не вызывается', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      saveBaseline(h);
      const rel = 'Catalogs/Валюты.xml';
      const oldDumpInfo = fs.readFileSync(path.join(h.configRoot, 'ConfigDumpInfo.xml'), 'utf-8');
      const dumpDir = makeDump(h, (dir) => {
        append(path.join(dir, rel), '\n<!-- Версия хранилища -->');
        bumpDumpUnitVersion(dir, 'Catalog.Валюты');
      });
      roots.push(dumpDir);
      let cleanCalled = false;
      const d = createDeps(h, dumpDir);
      const result = await runUpdate(h, d, {}, {
        saveHashCache: () => {
          throw new Error('Сбой записи кэша');
        },
      }, {
        markConfigurationsClean: () => {
          cleanCalled = true;
        },
      });

      assert.strictEqual(result.outcome, 'done');
      assert.strictEqual(result.databaseUpdated, true);
      assert.strictEqual(result.fileSyncCompleted, true);
      assert.strictEqual(cleanCalled, false);
      assert.match(result.warnings.join('\n'), /не удалось обновить кэши/);
      assert.ok(h.outputLines.some((line) => line.includes('Сбой записи кэша')));
      assert.strictEqual(fs.readFileSync(path.join(h.configRoot, rel), 'utf-8'), fs.readFileSync(path.join(dumpDir, rel), 'utf-8'));
      assert.strictEqual(
        fs.readFileSync(path.join(h.configRoot, 'ConfigDumpInfo.xml'), 'utf-8'),
        oldDumpInfo,
        'при ошибке кэша ConfigDumpInfo.xml не должен обновляться'
      );
      assert.strictEqual(
        result.backupDir ? fs.existsSync(path.join(result.backupDir, 'ConfigDumpInfo.xml')) : false,
        false
      );
      assert.ok(!result.changedFiles.includes(path.join(h.configRoot, 'ConfigDumpInfo.xml')));
    } finally {
      h.cleanup();
    }
  });

  test('ошибка кэша (FileStatIndex): HashCache записан, ConfigDumpInfo не тронут, предупреждение', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      const key = saveBaseline(h);
      const rel = 'Catalogs/Валюты.xml';
      const oldDumpInfo = fs.readFileSync(path.join(h.configRoot, 'ConfigDumpInfo.xml'), 'utf-8');
      const dumpDir = makeDump(h, (dir) => {
        append(path.join(dir, rel), '\n<!-- Версия хранилища -->');
        bumpDumpUnitVersion(dir, 'Catalog.Валюты');
      });
      roots.push(dumpDir);
      const dumped = new Map<string, string>();
      const d = createDeps(h, dumpDir);
      const result = await runUpdate(h, d, {}, {
        saveHashCache: (projectRoot, snapshot) => {
          saveHashCache(projectRoot, snapshot);
          dumped.set(rel, snapshot.files[rel]);
        },
        saveFileStatIndex: () => {
          throw new Error('Сбой stat-индекса');
        },
      });
      assert.strictEqual(result.outcome, 'done');
      assert.strictEqual(dumped.get(rel), computeFileHash(path.join(dumpDir, rel)));
      assert.strictEqual(loadHashCache(h.workspaceRoot, key).files[rel], dumped.get(rel));
      assert.match(result.warnings.join('\n'), /не удалось обновить кэши/);
      assert.ok(h.outputLines.some((line) => line.includes('Сбой stat-индекса')));
      assert.strictEqual(
        fs.readFileSync(path.join(h.configRoot, 'ConfigDumpInfo.xml'), 'utf-8'),
        oldDumpInfo,
        'при ошибке stat-индекса ConfigDumpInfo.xml не должен обновляться'
      );
      assert.strictEqual(
        result.backupDir ? fs.existsSync(path.join(result.backupDir, 'ConfigDumpInfo.xml')) : false,
        false
      );
      assert.ok(!result.changedFiles.includes(path.join(h.configRoot, 'ConfigDumpInfo.xml')));
    } finally {
      h.cleanup();
    }
  });

  test('ошибка метаданных/очистки после кэшей: предупреждение, файлы применены', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      saveBaseline(h);
      const dumpDir = makeDump(h);
      roots.push(dumpDir);
      const d = createDeps(h, dumpDir);
      const result = await runUpdate(h, d, {}, {}, {
        markConfigurationsClean: () => {
          throw new Error('Сбой очистки состояния');
        },
      });

      assert.strictEqual(result.outcome, 'done');
      assert.strictEqual(result.fileSyncCompleted, true);
      assert.match(result.warnings.join('\n'), /не удалось обновить кэши/);
      assert.ok(h.outputLines.some((line) => line.includes('Сбой очистки состояния')));
    } finally {
      h.cleanup();
    }
  });

  test('ошибка снимка захвата: операция завершена, предупреждение после аренды', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      saveBaseline(h);
      const unit = 'Справочник.Валюты';
      h.repositoryService.lockState.applyLock(h.target, { anchor: unit, members: [unit], mode: 'object' });
      h.repositoryService.snapshots.captureFromDirectory = () => {
        throw new Error('Сбой снимка');
      };
      const rel = 'Catalogs/Валюты.xml';
      const dumpDir = makeDump(h, (dir) => {
        append(path.join(dir, rel), '\n<!-- Версия хранилища -->');
        bumpDumpUnitVersion(dir, 'Catalog.Валюты');
      });
      roots.push(dumpDir);
      const d = createDeps(h, dumpDir);
      const result = await runUpdate(h, d);

      assert.strictEqual(result.outcome, 'done');
      assert.strictEqual(result.fileSyncCompleted, true);
      assert.match(result.warnings.join('\n'), /не сохранено снимков захвата: 1/);
      assert.ok(d.notifications.warning.some((message) => message.includes('не сохранено снимков захвата')));
      assert.ok(h.outputLines.some((line) => line.includes('Сбой снимка')));
    } finally {
      h.cleanup();
    }
  });

  test('ошибка reload после применения файлов: failed, кэши и бэкапы сохранены', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      const key = saveBaseline(h);
      const conflictRel = 'Catalogs/Банки.xml';
      const deletedRel = 'Catalogs/Валюты/Ext/ManagerModule.bsl';
      append(path.join(h.configRoot, conflictRel), '\n<!-- Локальная правка -->');
      const dumpDir = makeDump(h, (dir) => {
        append(path.join(dir, conflictRel), '\n<!-- Версия хранилища -->');
        bumpDumpUnitVersion(dir, 'Catalog.Банки');
        fs.rmSync(path.join(dir, deletedRel), { force: true });
      });
      roots.push(dumpDir);
      const d = createDeps(h, dumpDir, {
        chooseConflictResolution: () => Promise.resolve('replace'),
      });
      const result = await runUpdate(h, d, {}, {}, {
        reloadEntries: () => {
          h.reloadCalls += 1;
          return Promise.reject(new Error('Сбой дерева'));
        },
      });

      assert.strictEqual(result.outcome, 'failed');
      assert.strictEqual(result.databaseUpdated, true);
      assert.strictEqual(result.fileSyncCompleted, true);
      assert.ok(result.backupDir);
      assert.ok(fs.existsSync(path.join(result.backupDir, conflictRel)));
      assert.match(result.warnings.join('\n'), /база уже обновлена, файлы проекта заменены/);
      assert.match(result.warnings.join('\n'), /Сбой дерева/);
      assert.ok(d.notifications.warning.some((message) => message.includes('прежние версии файлов проекта сохранены')));
      assert.strictEqual(fs.existsSync(path.join(h.configRoot, deletedRel)), false);
      assert.strictEqual(loadHashCache(h.workspaceRoot, key).files[conflictRel], computeFileHash(path.join(dumpDir, conflictRel)));
      assert.strictEqual(h.disposed, 1);
      const perfLines = perfLogLines(h.outputLines);
      assert.strictEqual(perfLines.length, 1, 'строка метрик должна писаться в finally и при ошибке reload');
      assertMetricsLine(perfLines[0], result.metrics);
      assert.ok(metricValue(perfLines[0], 'phases').includes('navigator:'));
    } finally {
      h.cleanup();
    }
  });

  test('ошибка обновления ConfigDumpInfo.xml отражается как failed с сохранением состояния', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      saveBaseline(h);
      const dumpDir = makeDump(h, (dir) => {
        const infoPath = path.join(dir, 'ConfigDumpInfo.xml');
        fs.writeFileSync(infoPath, bumpAllConfigDumpInfoVersions(fs.readFileSync(infoPath, 'utf-8')), 'utf-8');
      });
      roots.push(dumpDir);
      const projectDumpInfo = path.join(h.configRoot, 'ConfigDumpInfo.xml');
      fs.rmSync(projectDumpInfo, { force: true });
      fs.mkdirSync(projectDumpInfo);
      const d = createDeps(h, dumpDir);
      const result = await runUpdate(h, d);

      assert.strictEqual(result.outcome, 'failed');
      assert.strictEqual(result.databaseUpdated, true);
      assert.strictEqual(result.fileSyncCompleted, false);
      assert.match(result.warnings.join('\n'), /база уже обновлена/);
      assert.ok(fs.existsSync(projectDumpInfo) && fs.statSync(projectDumpInfo).isDirectory());
      assert.strictEqual(h.disposed, 1);
    } finally {
      h.cleanup();
    }
  });

  test('исключение после применения файлов (сбой ConfigDumpInfo.xml) сохраняет частичные changedFiles/deletedFiles/keptLocalFiles/бэкапы', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      saveBaseline(h);
      const modifiedRel = 'Catalogs/Валюты.xml';
      const conflictRel = 'Catalogs/Банки.xml';
      const deletedRel = 'Catalogs/Валюты/Ext/ManagerModule.bsl';
      append(path.join(h.configRoot, conflictRel), '\n<!-- Локальная правка -->');
      const dumpDir = makeDump(h, (dir) => {
        append(path.join(dir, modifiedRel), '\n<!-- Версия хранилища -->');
        append(path.join(dir, conflictRel), '\n<!-- Версия хранилища -->');
        fs.rmSync(path.join(dir, deletedRel), { force: true });
        bumpDumpUnitVersion(dir, 'Catalog.Валюты');
        bumpDumpUnitVersion(dir, 'Catalog.Банки');
      });
      roots.push(dumpDir);
      const oldDumpInfo = fs.readFileSync(path.join(h.configRoot, 'ConfigDumpInfo.xml'), 'utf-8');
      const originalRunExclusive = h.guard.runExclusive.bind(h.guard);
      let calls = 0;
      h.guard.runExclusive = async <T>(title: string, operation: () => Promise<T>) => {
        calls += 1;
        if (calls === 2) {
          fs.rmSync(path.join(dumpDir, 'ConfigDumpInfo.xml'), { force: true });
        }
        return originalRunExclusive(title, operation);
      };
      try {
        const d = createDeps(h, dumpDir, {
          chooseConflictResolution: () => Promise.resolve('keep-local'),
        });
        const result = await runUpdate(h, d);

        assert.strictEqual(result.outcome, 'failed');
        assert.strictEqual(result.databaseUpdated, true);
        assert.strictEqual(result.fileSyncCompleted, false);
        assert.ok(result.changedFiles.includes(path.join(h.configRoot, modifiedRel)));
        assert.ok(result.changedFiles.includes(path.join(h.configRoot, deletedRel)));
        assert.ok(result.deletedFiles.includes(path.join(h.configRoot, deletedRel)));
        assert.ok(result.keptLocalFiles.includes(path.join(h.configRoot, conflictRel)));
        assert.ok(result.backupDir);
        assert.strictEqual(
          fs.readFileSync(path.join(result.backupDir, 'ConfigDumpInfo.xml'), 'utf-8'),
          oldDumpInfo
        );
        assert.ok(fs.existsSync(path.join(result.backupDir, 'repository', conflictRel)));
        assert.strictEqual(fs.readFileSync(path.join(h.configRoot, modifiedRel), 'utf-8'), fs.readFileSync(path.join(dumpDir, modifiedRel), 'utf-8'));
        assert.ok(fs.readFileSync(path.join(h.configRoot, conflictRel), 'utf-8').endsWith('<!-- Локальная правка -->'));
        assert.strictEqual(fs.existsSync(path.join(h.configRoot, deletedRel)), false);
      } finally {
        h.guard.runExclusive = originalRunExclusive;
      }
    } finally {
      h.cleanup();
    }
  });

  test('ошибка сохранения pending после применения сохраняет фактически записанные файлы и бэкапы', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      saveBaseline(h);
      const conflictRel = 'Catalogs/Валюты.xml';
      const silentRel = 'Catalogs/Банки.xml';
      append(path.join(h.configRoot, conflictRel), '\n<!-- Локальная правка -->');
      const dumpDir = makeDump(h, (dir) => {
        append(path.join(dir, conflictRel), '\n<!-- Версия хранилища -->');
        append(path.join(dir, silentRel), '\n<!-- Версия хранилища -->');
        bumpDumpUnitVersion(dir, 'Catalog.Валюты');
        bumpDumpUnitVersion(dir, 'Catalog.Банки');
      });
      roots.push(dumpDir);
      const originalRunExclusive = h.guard.runExclusive.bind(h.guard);
      let calls = 0;
      h.guard.runExclusive = async <T>(title: string, operation: () => Promise<T>) => {
        calls += 1;
        if (calls === 2) {
          fs.rmSync(path.join(dumpDir, conflictRel), { force: true });
        }
        return originalRunExclusive(title, operation);
      };
      const d = createDeps(h, dumpDir, {
        chooseConflictResolution: notCalled('chooseConflictResolution'),
        openDiffs: notCalled('openDiffs'),
      });
      const result = await runUpdate(h, d, { mode: 'mcp' });

      assert.strictEqual(result.outcome, 'failed');
      assert.strictEqual(result.databaseUpdated, true);
      assert.strictEqual(result.fileSyncCompleted, false);
      assert.ok(result.changedFiles.includes(path.join(h.configRoot, silentRel)));
      assert.ok(result.changedFiles.includes(path.join(h.configRoot, 'ConfigDumpInfo.xml')));
      assert.ok(result.backupDir);
      assert.ok(fs.existsSync(path.join(result.backupDir, 'ConfigDumpInfo.xml')));
      assert.strictEqual(
        fs.readFileSync(path.join(h.configRoot, silentRel), 'utf-8'),
        fs.readFileSync(path.join(dumpDir, silentRel), 'utf-8')
      );
      assert.match(result.warnings.join('\n'), /база уже обновлена/);
    } finally {
      h.cleanup();
    }
  });

  test('занятость guard на продолжении захватов: locksResumed=false, причина в сообщениях', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      await connectHarness(h);
      saveBaseline(h);
      const dumpDir = makeDump(h);
      roots.push(dumpDir);
      const originalRunExclusive = h.guard.runExclusive.bind(h.guard);
      let calls = 0;
      let held: ReturnType<ConfigurationOperationGuard['tryAcquire']>;
      h.guard.runExclusive = async <T>(title: string, operation: () => Promise<T>) => {
        calls += 1;
        if (calls === 3) {
          held = h.guard.tryAcquire('Другая операция');
        }
        return originalRunExclusive(title, operation);
      };
      try {
        const d = createDeps(h, dumpDir);
        const result = await runUpdate(h, d, {
          report: () => undefined,
        });

        assert.strictEqual(result.outcome, 'done');
        assert.strictEqual(result.locksResumed, false);
        assert.ok(result.messages.some((message) => /занят|выполняется/i.test(message)));
      } finally {
        held?.release();
      }
    } finally {
      h.cleanup();
    }
  });

  test('ошибка синхронизации захватов: locksResumed=false, предупреждение сохранено', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      await connectHarness(h);
      await h.repositoryService.saveBinding(h.target, {
        repoPath: path.join(h.workspaceRoot, 'missing-repo'),
        repoUser: 'Admin',
        repoPassword: '',
      });
      saveBaseline(h);
      const dumpDir = makeDump(h);
      roots.push(dumpDir);
      const d = createDeps(h, dumpDir);
      const result = await runUpdate(h, d, {
        report: () => undefined,
      });

      assert.strictEqual(result.outcome, 'done');
      assert.strictEqual(result.locksResumed, false);
      assert.ok(result.warnings.length > 0);
      assert.match(result.warnings.join('\n'), /синхронизац|хранилищ|1cv8/i);
    } finally {
      h.cleanup();
    }
  });

  test('сбой дерева/навигатора: без connected resume захватов не вызывается', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      saveBaseline(h);
      const rel = 'Catalogs/Валюты.xml';
      const dumpDir = makeDump(h, (dir) => {
        append(path.join(dir, rel), '\n<!-- Версия хранилища -->');
        bumpDumpUnitVersion(dir, 'Catalog.Валюты');
      });
      roots.push(dumpDir);
      const d = createDeps(h, dumpDir);
      const result = await runUpdate(h, d, { report: (event) => {
        assert.ok(event.steps === 6 || event.steps === 7);
      } });
      assert.strictEqual(result.locksResumed, false);
      assert.deepStrictEqual(d.requests.map((request) => request.command), ['repository-update']);
    } finally {
      h.cleanup();
    }
  });
});

suite('RepositoryFullUpdate — MCP-режим и pending-конфликты', function () {
  this.timeout(15000);
  const roots: string[] = [];
  teardown(() => {
    roots.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
  });

  test('правка между проверкой и применением даёт pending-конфликт без диалога', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      const key = saveBaseline(h);
      const rel = 'Catalogs/Валюты.xml';
      const localPath = path.join(h.configRoot, rel);
      const oldHash = computeFileHash(localPath);
      const dumpDir = makeDump(h, (dir) => {
        append(path.join(dir, rel), '\n<!-- Версия хранилища -->');
        bumpDumpUnitVersion(dir, 'Catalog.Валюты');
      });
      roots.push(dumpDir);
      const originalRunExclusive = h.guard.runExclusive.bind(h.guard);
      let calls = 0;
      h.guard.runExclusive = async <T>(title: string, operation: () => Promise<T>) => {
        calls += 1;
        if (calls === 2) {
          append(localPath, '\n<!-- Правка между проверкой и применением -->');
        }
        return originalRunExclusive(title, operation);
      };
      const d = createDeps(h, dumpDir, {
        chooseConflictResolution: notCalled('chooseConflictResolution'),
        openDiffs: notCalled('openDiffs'),
      });
      const result = await runUpdate(h, d, { mode: 'mcp' });

      assert.strictEqual(result.outcome, 'conflict');
      assert.strictEqual(result.databaseUpdated, true);
      assert.strictEqual(result.fileSyncCompleted, false);
      assert.strictEqual(result.locksResumed, false);
      assert.ok(result.pending);
      assert.strictEqual(result.pending.nextCall.arguments.path, 'Конфигурация');
      assert.strictEqual(result.conflicts.length, 1);
      const conflict = result.conflicts[0];
      assert.strictEqual(conflict.path, rel);
      assert.strictEqual(conflict.kind, 'modified');
      assert.strictEqual(
        pathKey(conflict.comparison.repository.path),
        pathKey(path.join(buildPendingRepositoryDir(h.workspaceRoot, h.target, result.pending.id), rel))
      );
      assert.strictEqual(conflict.comparison.repository.exists, true);
      assert.deepStrictEqual(d.summaries, []);
      assert.deepStrictEqual(d.diffs, []);
      assert.deepStrictEqual(d.notifications.infoActions.filter((actions) => actions?.length), []);
      assert.strictEqual(h.disposed, 1);
      assert.ok(fs.readFileSync(localPath, 'utf-8').endsWith('<!-- Правка между проверкой и применением -->'));
      assert.ok(fs.readFileSync(conflict.comparison.repository.path, 'utf-8').endsWith('<!-- Версия хранилища -->'));
      const statIndex = loadFileStatIndex(h.workspaceRoot, key);
      assert.strictEqual(statIndex.files[rel].hash, computeFileHash(localPath));
      assert.notStrictEqual(statIndex.files[rel].hash, oldHash, 'в индексе не должен остаться устаревший хеш');
      const actualStat = fs.statSync(localPath);
      assert.strictEqual(statIndex.files[rel].size, actualStat.size);
      assert.strictEqual(statIndex.files[rel].mtimeMs, actualStat.mtimeMs);
      assert.strictEqual(statIndex.files[rel].ctimeMs, actualStat.ctimeMs);
    } finally {
      h.cleanup();
    }
  });

  test('правка неподдерживаемого файла между планом и применением: pending, актуальный stat-индекс и следующий проход', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      const key = saveBaseline(h);
      const rel = 'Catalogs/Валюты/Ext/Help/ru.html';
      const localPath = path.join(h.configRoot, rel);
      const baselineDump = makeDump(h);
      roots.push(baselineDump);
      const warm = await runUpdate(h, createDeps(h, baselineDump), { mode: 'mcp' });
      assert.strictEqual(warm.outcome, 'done', `ожидался успех: ${[...warm.warnings, ...warm.messages].join(' | ')}`);
      const baselineHash = loadFileStatIndex(h.workspaceRoot, key).files[rel].hash;
      assert.strictEqual(baselineHash, computeFileHash(localPath));

      const dumpDir = makeDump(h, (dir) => {
        append(path.join(dir, rel), '\n<!-- Версия хранилища -->');
        bumpDumpUnitVersion(dir, 'Catalog.Валюты');
      });
      roots.push(dumpDir);
      const dumpHash = computeFileHash(path.join(dumpDir, rel));
      const originalRunExclusive = h.guard.runExclusive.bind(h.guard);
      let calls = 0;
      h.guard.runExclusive = async <T>(title: string, operation: () => Promise<T>) => {
        calls += 1;
        if (calls === 2) {
          append(localPath, '\n<!-- Правка между планом и применением -->');
        }
        return originalRunExclusive(title, operation);
      };
      const d = createDeps(h, dumpDir, {
        chooseConflictResolution: notCalled('chooseConflictResolution'),
        openDiffs: notCalled('openDiffs'),
      });
      let result: RepositoryFullUpdateResult;
      try {
        result = await runUpdate(h, d, { mode: 'mcp' });
      } finally {
        h.guard.runExclusive = originalRunExclusive;
      }

      assert.strictEqual(result.outcome, 'conflict');
      assert.ok(result.pending);
      const localHash = computeFileHash(localPath);
      assert.notStrictEqual(localHash, baselineHash);
      const conflict = result.conflicts.find((item) => item.path === rel);
      assert.ok(conflict);
      assert.strictEqual(conflict.localHash, localHash);
      assert.strictEqual(conflict.repositoryHash, dumpHash);
      assert.strictEqual(conflict.baseHash, baselineHash);
      const skippedIndex = loadFileStatIndex(h.workspaceRoot, key);
      assert.strictEqual(skippedIndex.files[rel].hash, localHash, 'индекс не должен хранить устаревший локальный хеш');
      assert.strictEqual(skippedIndex.files[rel].baselineHash, baselineHash);
      const actualStat = fs.statSync(localPath);
      assert.strictEqual(skippedIndex.files[rel].size, actualStat.size);
      assert.strictEqual(skippedIndex.files[rel].mtimeMs, actualStat.mtimeMs);
      assert.strictEqual(skippedIndex.files[rel].ctimeMs, actualStat.ctimeMs);

      const pendingId = result.pending.id;
      const continued = await runUpdate(
        h,
        createDeps(h, dumpDir, {
          chooseConflictResolution: notCalled('chooseConflictResolution'),
          openDiffs: notCalled('openDiffs'),
        }),
        { mode: 'mcp', pending: { id: pendingId, choice: 'replace' } }
      );
      assert.strictEqual(continued.outcome, 'done', `ожидался успех: ${[...continued.warnings, ...continued.messages].join(' | ')}`);
      const appliedIndex = loadFileStatIndex(h.workspaceRoot, key);
      assert.strictEqual(appliedIndex.files[rel].hash, dumpHash);
      assert.strictEqual(appliedIndex.files[rel].baselineHash, dumpHash);

      const nextRun = await runUpdate(h, createDeps(h, dumpDir), { mode: 'mcp' });
      assert.strictEqual(nextRun.outcome, 'done');
      assert.deepStrictEqual(nextRun.conflicts, []);
      assert.deepStrictEqual(nextRun.changedFiles, []);
    } finally {
      h.cleanup();
    }
  });

  test('MCP: локально удалённый неподдерживаемый файл сохраняет tombstone при keep-local и восстанавливается replace', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      const key = saveBaseline(h);
      const rel = 'Catalogs/Валюты/Ext/Help/ru.html';
      const localPath = path.join(h.configRoot, rel);
      const dumpDir = makeDump(h);
      roots.push(dumpDir);
      const dumpHash = computeFileHash(path.join(dumpDir, rel));
      const warm = await runUpdate(h, createDeps(h, dumpDir), { mode: 'mcp' });
      assert.strictEqual(warm.outcome, 'done', `ожидался успех: ${[...warm.warnings, ...warm.messages].join(' | ')}`);
      assert.strictEqual(loadFileStatIndex(h.workspaceRoot, key).files[rel].baselineHash, dumpHash);
      fs.rmSync(localPath, { force: true });

      const first = await runUpdate(
        h,
        createDeps(h, dumpDir, {
          chooseConflictResolution: notCalled('chooseConflictResolution'),
          openDiffs: notCalled('openDiffs'),
        }),
        { mode: 'mcp' }
      );
      assert.strictEqual(first.outcome, 'conflict');
      assert.ok(first.pending);
      const firstConflict = first.conflicts.find((item) => item.path === rel);
      assert.ok(firstConflict);
      assert.strictEqual(firstConflict.kind, 'deleted');
      assert.strictEqual(fs.existsSync(localPath), false);
      const afterFirst = loadFileStatIndex(h.workspaceRoot, key);
      assert.strictEqual(afterFirst.files[rel].deleted, true);
      assert.strictEqual(afterFirst.files[rel].baselineHash, dumpHash);

      const keepLocal = await runUpdate(
        h,
        createDeps(h, dumpDir, {
          chooseConflictResolution: notCalled('chooseConflictResolution'),
          openDiffs: notCalled('openDiffs'),
        }),
        { mode: 'mcp', pending: { id: first.pending.id, choice: 'keep-local' } }
      );
      assert.strictEqual(keepLocal.outcome, 'done', `ожидался успех: ${[...keepLocal.warnings, ...keepLocal.messages].join(' | ')}`);
      assert.strictEqual(fs.existsSync(localPath), false);
      const afterKeepLocal = loadFileStatIndex(h.workspaceRoot, key);
      assert.strictEqual(afterKeepLocal.files[rel].deleted, true);
      assert.strictEqual(afterKeepLocal.files[rel].baselineHash, dumpHash);

      const second = await runUpdate(
        h,
        createDeps(h, dumpDir, {
          chooseConflictResolution: notCalled('chooseConflictResolution'),
          openDiffs: notCalled('openDiffs'),
        }),
        { mode: 'mcp' }
      );
      assert.strictEqual(second.outcome, 'conflict');
      assert.ok(second.pending);
      const secondConflict = second.conflicts.find((item) => item.path === rel);
      assert.ok(secondConflict);
      assert.strictEqual(secondConflict.kind, 'deleted');
      assert.strictEqual(fs.existsSync(localPath), false, 'выгрузка не должна молча вернуть удалённый файл');

      const replace = await runUpdate(
        h,
        createDeps(h, dumpDir, {
          chooseConflictResolution: notCalled('chooseConflictResolution'),
          openDiffs: notCalled('openDiffs'),
        }),
        { mode: 'mcp', pending: { id: second.pending.id, choice: 'replace' } }
      );
      assert.strictEqual(replace.outcome, 'done', `ожидался успех: ${[...replace.warnings, ...replace.messages].join(' | ')}`);
      assert.ok(fs.existsSync(localPath));
      assert.strictEqual(fs.readFileSync(localPath, 'utf-8'), fs.readFileSync(path.join(dumpDir, rel), 'utf-8'));
      const afterReplace = loadFileStatIndex(h.workspaceRoot, key);
      assert.strictEqual(afterReplace.files[rel].deleted, undefined);
      assert.strictEqual(afterReplace.files[rel].hash, dumpHash);
      assert.strictEqual(afterReplace.files[rel].baselineHash, dumpHash);

      const finalRun = await runUpdate(h, createDeps(h, dumpDir), { mode: 'mcp' });
      assert.strictEqual(finalRun.outcome, 'done');
      assert.deepStrictEqual(finalRun.conflicts, []);
      assert.deepStrictEqual(finalRun.changedFiles, []);
    } finally {
      h.cleanup();
    }
  });

  test('повреждённый pending с небезопасным путём даёт stale и не меняет файлы вне configRoot', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      saveBaseline(h);
      const rel = 'Catalogs/Валюты.xml';
      const localPath = path.join(h.configRoot, rel);
      append(localPath, '\n<!-- Локальная правка -->');
      const dumpDir = makeDump(h, (dir) => {
        append(path.join(dir, rel), '\n<!-- Версия хранилища -->');
        bumpDumpUnitVersion(dir, 'Catalog.Валюты');
      });
      roots.push(dumpDir);
      const first = await runUpdate(h, createDeps(h, dumpDir), { mode: 'mcp' });
      assert.strictEqual(first.outcome, 'conflict');
      const pendingId = first.pending?.id;
      assert.ok(pendingId);
      const sessionDir = path.dirname(buildPendingRepositoryDir(h.workspaceRoot, h.target, pendingId));
      const jsonPath = path.join(sessionDir, 'pending.json');
      const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf-8')) as {
        entries: Record<string, unknown>[];
        guardHashes: Record<string, unknown>;
      };
      parsed.entries[0].rel = '../outside.txt';
      parsed.guardHashes['../outside.txt'] = 'hash';
      fs.writeFileSync(jsonPath, JSON.stringify(parsed), 'utf-8');
      const outside = path.join(path.dirname(h.configRoot), 'outside.txt');
      fs.writeFileSync(outside, 'не трогать', 'utf-8');
      const localBefore = fs.readFileSync(localPath, 'utf-8');

      const result = await runUpdate(
        h,
        createDeps(h, dumpDir, {
          chooseConflictResolution: notCalled('chooseConflictResolution'),
          openDiffs: notCalled('openDiffs'),
        }),
        { mode: 'mcp', pending: { id: pendingId, choice: 'replace' } }
      );

      assert.strictEqual(result.outcome, 'stale');
      assert.ok(result.staleReasons?.some((reason) => /не найдена/i.test(reason)));
      assert.strictEqual(fs.readFileSync(outside, 'utf-8'), 'не трогать');
      assert.strictEqual(fs.readFileSync(localPath, 'utf-8'), localBefore);
    } finally {
      h.cleanup();
    }
  });

  test('pending-продолжение: guard занят после проверки — busy, файлы не тронуты', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      saveBaseline(h);
      const rel = 'Catalogs/Валюты.xml';
      const localPath = path.join(h.configRoot, rel);
      append(localPath, '\n<!-- Локальная правка -->');
      const dumpDir = makeDump(h, (dir) => {
        append(path.join(dir, rel), '\n<!-- Версия хранилища -->');
        bumpDumpUnitVersion(dir, 'Catalog.Валюты');
      });
      roots.push(dumpDir);
      const first = await runUpdate(h, createDeps(h, dumpDir), { mode: 'mcp' });
      assert.strictEqual(first.outcome, 'conflict');
      const pendingId = first.pending?.id;
      assert.ok(pendingId);
      const originalRunExclusive = h.guard.runExclusive.bind(h.guard);
      let held: ReturnType<ConfigurationOperationGuard['tryAcquire']>;
      h.guard.runExclusive = async <T>(title: string, operation: () => Promise<T>) => {
        held = h.guard.tryAcquire('Другая операция');
        return originalRunExclusive(title, operation);
      };
      try {
        const d = createDeps(h, dumpDir, {
          chooseConflictResolution: notCalled('chooseConflictResolution'),
          openDiffs: notCalled('openDiffs'),
        });
        const result = await runUpdate(h, d, { mode: 'mcp', pending: { id: pendingId, choice: 'replace' } });

        assert.strictEqual(result.outcome, 'busy');
        assert.strictEqual(result.databaseUpdated, false);
        assert.strictEqual(result.fileSyncCompleted, false);
        assert.ok(fs.readFileSync(localPath, 'utf-8').endsWith('<!-- Локальная правка -->'));
        assert.ok(fs.existsSync(buildPendingRepositoryDir(h.workspaceRoot, h.target, pendingId)));
        assert.deepStrictEqual(d.summaries, []);
      } finally {
        held?.release();
      }
    } finally {
      h.cleanup();
    }
  });

  test('pending-продолжение: сбой синхронизации захватов отражается в locksResumed и warnings', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      await connectHarness(h);
      saveBaseline(h);
      const rel = 'Catalogs/Валюты.xml';
      append(path.join(h.configRoot, rel), '\n<!-- Локальная правка -->');
      const dumpDir = makeDump(h, (dir) => {
        append(path.join(dir, rel), '\n<!-- Версия хранилища -->');
        bumpDumpUnitVersion(dir, 'Catalog.Валюты');
      });
      roots.push(dumpDir);
      const first = await runUpdate(h, createDeps(h, dumpDir), { mode: 'mcp' });
      assert.strictEqual(first.outcome, 'conflict');
      const pendingId = first.pending?.id;
      assert.ok(pendingId);
      await h.repositoryService.saveBinding(h.target, {
        repoPath: path.join(h.workspaceRoot, 'missing-repo'),
        repoUser: 'Admin',
        repoPassword: '',
      });
      const d = createDeps(h, dumpDir, {
        chooseConflictResolution: notCalled('chooseConflictResolution'),
        openDiffs: notCalled('openDiffs'),
      });
      const result = await runUpdate(
        h,
        d,
        { mode: 'mcp', pending: { id: pendingId, choice: 'replace' }, report: () => undefined }
      );

      assert.strictEqual(result.outcome, 'done');
      assert.strictEqual(result.locksResumed, false);
      assert.ok(result.warnings.length > 0);
    } finally {
      h.cleanup();
    }
  });

  test('pending-продолжение: сессия исчезла до аренды — stale, файлы не тронуты', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      saveBaseline(h);
      const rel = 'Catalogs/Валюты.xml';
      const localPath = path.join(h.configRoot, rel);
      append(localPath, '\n<!-- Локальная правка -->');
      const dumpDir = makeDump(h, (dir) => {
        append(path.join(dir, rel), '\n<!-- Версия хранилища -->');
        bumpDumpUnitVersion(dir, 'Catalog.Валюты');
      });
      roots.push(dumpDir);
      const first = await runUpdate(h, createDeps(h, dumpDir), { mode: 'mcp' });
      const pendingId = first.pending?.id;
      assert.ok(pendingId);
      const sessionDir = path.dirname(buildPendingRepositoryDir(h.workspaceRoot, h.target, pendingId));
      const originalRunExclusive = h.guard.runExclusive.bind(h.guard);
      let once = true;
      h.guard.runExclusive = async <T>(title: string, operation: () => Promise<T>) => {
        if (once) {
          once = false;
          fs.rmSync(sessionDir, { recursive: true, force: true });
        }
        return originalRunExclusive(title, operation);
      };
      const d = createDeps(h, dumpDir, {
        chooseConflictResolution: notCalled('chooseConflictResolution'),
        openDiffs: notCalled('openDiffs'),
      });
      const result = await runUpdate(h, d, { mode: 'mcp', pending: { id: pendingId, choice: 'replace' } });

      assert.strictEqual(result.outcome, 'stale');
      assert.ok(result.staleReasons?.some((reason) => /не найдена/i.test(reason)));
      assert.ok(fs.readFileSync(localPath, 'utf-8').endsWith('<!-- Локальная правка -->'));
      assert.deepStrictEqual(d.summaries, []);
    } finally {
      h.cleanup();
    }
  });

  test('продолжение pending без подключения: применяет решение, обновляет индекс и сообщает о сбое индекса', async () => {
    const h = createHarness(EXAMPLE_CF_221);
    roots.push(h.workspaceRoot);
    try {
      saveBaseline(h);
      const rel = 'Catalogs/Валюты.xml';
      append(path.join(h.configRoot, rel), '\n<!-- Локальная правка -->');
      const dumpDir = makeDump(h, (dir) => {
        append(path.join(dir, rel), '\n<!-- Версия хранилища -->');
        bumpDumpUnitVersion(dir, 'Catalog.Валюты');
      });
      roots.push(dumpDir);
      const first = await runUpdate(h, createDeps(h, dumpDir), { mode: 'mcp' });
      assert.strictEqual(first.outcome, 'conflict');
      const pendingId = first.pending?.id;
      assert.ok(pendingId);
      const secondDeps = createDeps(h, dumpDir, {
        chooseConflictResolution: notCalled('chooseConflictResolution'),
        openDiffs: notCalled('openDiffs'),
      });

      const result = await runUpdate(
        h,
        secondDeps,
        { mode: 'mcp', pending: { id: pendingId, choice: 'replace' } },
        { saveFileStatIndex: () => { throw new Error('stat fail'); } },
        { assertProjectWriteTarget: undefined }
      );

      assert.strictEqual(result.outcome, 'done');
      assert.strictEqual(result.databaseUpdated, true);
      assert.strictEqual(result.fileSyncCompleted, true);
      assert.strictEqual(result.locksResumed, false);
      assert.deepStrictEqual(result.conflicts, []);
      assert.strictEqual(result.pending, undefined);
      assert.match(result.warnings.join('\n'), /stat-индекс/);
      assert.ok(secondDeps.notifications.warning.some((message) => message.includes('stat-индекс')));
      assert.ok(fs.readFileSync(path.join(h.configRoot, rel), 'utf-8').endsWith('<!-- Версия хранилища -->'));
      assert.strictEqual(h.disposed, 1);
    } finally {
      h.cleanup();
    }
  });
});

suite('RepositoryFullUpdateApply — граничные состояния FileStatIndex', () => {
  test('записанные/удалённые/keep-local обрабатывают все файлы и baselineHash неподдерживаемых', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-full-update-entries-'));
    try {
      const writtenSupported = 'Catalogs/Записан.xml';
      const writtenUnsupported = 'Ext/Записан.bin';
      const deletedUnsupported = 'Catalogs/Удалён/Ext/Help/ru.html';
      const keepUnsupported = 'Catalogs/Валюты/Ext/Help/ru.html';
      const keepAddedUnsupported = 'Catalogs/Добавлен.html';
      const keepSupported = 'Catalogs/Валюты.xml';
      const keepDeletedSupported = 'Catalogs/УдалёнЛокально.xml';
      const keepDeletedUnsupported = 'Catalogs/Удалён/Ext/Help/deleted.html';
      const keepDeletedUnsupportedNoRepo = 'Catalogs/Удалён/Ext/Help/no-repo.html';
      const keepMissingStat = 'Catalogs/БезStat.xml';
      const writtenNullRepo = 'Catalogs/БезВерсии.xml';
      const writePath = (rel: string, content: string): { hash: string; stat: { size: number; mtimeMs: number; ctimeMs: number } } => {
        const full = path.join(root, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf-8');
        const stat = fs.statSync(full);
        return { hash: computeFileHash(full), stat: { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs } };
      };
      writePath(writtenSupported, 'repo-xml');
      const writtenUnsupportedFile = writePath(writtenUnsupported, 'repo-bin');
      const keepUnsupportedFile = writePath(keepUnsupported, 'local-html');
      const keepAddedFile = writePath(keepAddedUnsupported, 'added-html');
      const keepSupportedFile = writePath(keepSupported, 'local-xml');
      const oldStat = { size: 1, mtimeMs: 1, ctimeMs: 1 };
      const entries: MergePlanEntry[] = [
        { rel: writtenSupported, action: 'write', repositoryHash: 'repo-xml', localHash: 'old', baseHash: 'old' },
        { rel: writtenUnsupported, action: 'write', repositoryHash: 'repo-bin-hash', localHash: 'old', baseHash: 'old' },
        { rel: deletedUnsupported, action: 'delete', repositoryHash: null, localHash: 'old', baseHash: 'old' },
        {
          rel: keepUnsupported, action: 'conflict-write', repositoryHash: 'repo-html-hash',
          localHash: keepUnsupportedFile.hash, localStat: keepUnsupportedFile.stat, baseHash: 'base',
        },
        {
          rel: keepAddedUnsupported, action: 'conflict-delete', repositoryHash: null,
          localHash: keepAddedFile.hash, localStat: keepAddedFile.stat, baseHash: null,
        },
        {
          rel: keepSupported, action: 'conflict-write', repositoryHash: 'repo-xml-2',
          localHash: keepSupportedFile.hash, localStat: keepSupportedFile.stat, baseHash: 'base',
        },
        { rel: keepDeletedSupported, action: 'conflict-write', repositoryHash: 'repo-deleted', localHash: null, baseHash: 'base' },
        {
          rel: keepDeletedUnsupported, action: 'conflict-write', repositoryHash: 'repo-deleted-html',
          localHash: null, baseHash: 'old-html',
        },
        {
          rel: keepDeletedUnsupportedNoRepo, action: 'conflict-write', repositoryHash: null,
          localHash: null, baseHash: null,
        },
        { rel: keepMissingStat, action: 'conflict-write', repositoryHash: 'repo-stat', localHash: 'local', baseHash: 'base' },
        { rel: writtenNullRepo, action: 'write', repositoryHash: null, localHash: 'old', baseHash: 'old' },
      ];
      const plan: MergePlan = {
        entries, conflicts: [], silent: [], skipped: [], hasConflicts: false,
      };
      const next = updateLocalEntriesAfterApply(
        {
          [deletedUnsupported]: { hash: 'old', stat: oldStat, baselineHash: 'old-base' },
          [keepUnsupported]: { hash: 'old-local', stat: oldStat, baselineHash: 'old-base' },
          [keepSupported]: { hash: 'old-local', stat: oldStat },
          [keepDeletedSupported]: { hash: 'old', stat: oldStat },
          [keepDeletedUnsupported]: { hash: 'old', stat: oldStat, baselineHash: 'old-html' },
          [keepDeletedUnsupportedNoRepo]: { hash: 'old', stat: oldStat, baselineHash: 'old-no-repo' },
          [keepMissingStat]: { hash: 'old', stat: oldStat },
          [writtenNullRepo]: { hash: 'old', stat: oldStat },
        },
        plan,
        {
          writtenFiles: [
            path.join(root, writtenSupported),
            path.join(root, writtenUnsupported),
            path.join(root, writtenNullRepo),
          ],
          deletedFiles: [path.join(root, deletedUnsupported)],
          keptLocalFiles: [],
          backups: [],
          repositoryCopies: [],
          skippedConcurrentFiles: [],
        },
        'keep-local',
        root
      );

      assert.strictEqual(next[writtenSupported].hash, 'repo-xml');
      assert.strictEqual(next[writtenSupported].baselineHash, undefined);
      assert.strictEqual(next[writtenUnsupported].hash, 'repo-bin-hash');
      assert.strictEqual(next[writtenUnsupported].baselineHash, 'repo-bin-hash');
      assert.strictEqual(next[writtenUnsupported].stat.size, writtenUnsupportedFile.stat.size);
      assert.strictEqual(next[deletedUnsupported], undefined);
      assert.strictEqual(next[keepUnsupported].hash, keepUnsupportedFile.hash);
      assert.deepStrictEqual(next[keepUnsupported].stat, keepUnsupportedFile.stat);
      assert.strictEqual(next[keepUnsupported].baselineHash, 'repo-html-hash');
      assert.strictEqual(next[keepAddedUnsupported].hash, keepAddedFile.hash);
      assert.strictEqual(next[keepAddedUnsupported].baselineHash, undefined);
      assert.strictEqual(next[keepSupported].hash, keepSupportedFile.hash);
      assert.strictEqual(next[keepSupported].baselineHash, undefined);
      assert.strictEqual(next[keepDeletedSupported], undefined);
      assert.deepStrictEqual(next[keepDeletedUnsupported], {
        hash: '',
        stat: { size: 0, mtimeMs: 0, ctimeMs: 0 },
        baselineHash: 'repo-deleted-html',
        deleted: true,
      });
      assert.strictEqual(next[keepDeletedUnsupportedNoRepo], undefined);
      assert.strictEqual(next[keepMissingStat], undefined);
      assert.strictEqual(next[writtenNullRepo], undefined);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('skippedConcurrentFiles обновляют или удаляют записи для supported и unsupported', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-full-update-skipped-'));
    try {
      const write = (rel: string, content: string): { hash: string; stat: { size: number; mtimeMs: number; ctimeMs: number } } => {
        const full = path.join(root, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf-8');
        const stat = fs.statSync(full);
        return { hash: computeFileHash(full), stat: { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs } };
      };
      const oldStat = { size: 1, mtimeMs: 1, ctimeMs: 1 };
      const supportedRel = 'Catalogs/Валюты.xml';
      const unsupportedRel = 'Catalogs/Валюты/Ext/Help/ru.html';
      const unsupportedPrevRel = 'Catalogs/Валюты/Ext/Help/prev.html';
      const unsupportedNoBaselineRel = 'Catalogs/Валюты/Ext/Help/new.html';
      const missingRel = 'Catalogs/Пропал.xml';
      const missingUnsupportedRel = 'Catalogs/Пропал.html';
      const missingUnsupportedPrevRel = 'Catalogs/ПропалPrev.html';
      const missingUnsupportedNoBaseRel = 'Catalogs/ПропалNoBase.html';
      const directoryRel = 'Catalogs/Каталог.html';
      const supportedDirectoryRel = 'Catalogs/Каталог.xml';
      const leftoverRel = 'Catalogs/Остаток.html';
      const supportedFile = write(supportedRel, 'новый supported');
      const unsupportedFile = write(unsupportedRel, 'новый unsupported');
      const unsupportedPrevFile = write(unsupportedPrevRel, 'новый prev');
      const unsupportedNoBaselineFile = write(unsupportedNoBaselineRel, 'новый без baseline');
      const leftoverFile = write(leftoverRel, 'новый остаток');
      fs.mkdirSync(path.join(root, directoryRel), { recursive: true });
      fs.mkdirSync(path.join(root, supportedDirectoryRel), { recursive: true });
      const skipped = (rel: string, patch: Partial<MergePlanEntry> = {}): MergePlanEntry => ({
        rel, action: 'write', repositoryHash: 'repo-new', localHash: 'old-local', baseHash: 'base-old', localStat: oldStat, ...patch,
      });
      const skippedEntries: MergePlanEntry[] = [
        skipped(supportedRel),
        skipped(unsupportedRel, { baseHash: 'base-unsupported' }),
        skipped(unsupportedPrevRel, { baseHash: null }),
        skipped(unsupportedNoBaselineRel, { baseHash: null }),
        skipped(missingRel),
        skipped(missingUnsupportedRel, { baseHash: 'base-missing' }),
        skipped(missingUnsupportedPrevRel, { baseHash: null }),
        skipped(missingUnsupportedNoBaseRel, { baseHash: null }),
        skipped(directoryRel),
        skipped(supportedDirectoryRel),
        skipped(leftoverRel, { baseHash: 'base-leftover' }),
      ];
      const plan: MergePlan = {
        entries: skippedEntries.filter((entry) => entry.rel !== leftoverRel),
        conflicts: [], silent: [], skipped: [], hasConflicts: false,
      };

      const next = updateLocalEntriesAfterApply(
        {
          [supportedRel]: { hash: 'old-local', stat: oldStat },
          [unsupportedRel]: { hash: 'old-local', stat: oldStat, baselineHash: 'previous-base' },
          [unsupportedPrevRel]: { hash: 'old-local', stat: oldStat, baselineHash: 'prev-index-base' },
          [missingRel]: { hash: 'old-local', stat: oldStat },
          [missingUnsupportedPrevRel]: { hash: 'old-local', stat: oldStat, baselineHash: 'prev-missing-base' },
          [directoryRel]: { hash: 'old-local', stat: oldStat },
        },
        plan,
        {
          writtenFiles: [],
          deletedFiles: [],
          keptLocalFiles: [],
          backups: [],
          repositoryCopies: [],
          skippedConcurrentFiles: skippedEntries,
        },
        'replace',
        root
      );

      assert.strictEqual(next[supportedRel].hash, supportedFile.hash);
      assert.deepStrictEqual(next[supportedRel].stat, supportedFile.stat);
      assert.strictEqual(next[supportedRel].hash === 'old-local', false);
      assert.strictEqual(next[unsupportedRel].hash, unsupportedFile.hash);
      assert.deepStrictEqual(next[unsupportedRel].stat, unsupportedFile.stat);
      assert.strictEqual(next[unsupportedRel].baselineHash, 'base-unsupported');
      assert.strictEqual(next[unsupportedPrevRel].hash, unsupportedPrevFile.hash);
      assert.strictEqual(next[unsupportedPrevRel].baselineHash, 'prev-index-base');
      assert.strictEqual(next[unsupportedNoBaselineRel].hash, unsupportedNoBaselineFile.hash);
      assert.strictEqual(next[unsupportedNoBaselineRel].baselineHash, undefined);
      assert.strictEqual(next[missingRel], undefined);
      assert.deepStrictEqual(next[missingUnsupportedRel], {
        hash: '', stat: { size: 0, mtimeMs: 0, ctimeMs: 0 }, baselineHash: 'base-missing', deleted: true,
      });
      assert.deepStrictEqual(next[missingUnsupportedPrevRel], {
        hash: '', stat: { size: 0, mtimeMs: 0, ctimeMs: 0 }, baselineHash: 'prev-missing-base', deleted: true,
      });
      assert.strictEqual(next[missingUnsupportedNoBaseRel], undefined);
      assert.deepStrictEqual(next[directoryRel], {
        hash: '', stat: { size: 0, mtimeMs: 0, ctimeMs: 0 }, baselineHash: 'base-old', deleted: true,
      });
      assert.strictEqual(next[supportedDirectoryRel], undefined);
      assert.strictEqual(next[leftoverRel].hash, leftoverFile.hash);
      assert.strictEqual(next[leftoverRel].baselineHash, 'base-leftover');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('planSkippedConcurrentEntries обновляет localEntries неподдерживаемого файла с baseline', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-full-update-refresh-'));
    try {
      const rel = 'Catalogs/Валюты/Ext/Help/ru.html';
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, 'изменён после плана', 'utf-8');
      const stat = fs.statSync(full);
      const fresh = { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
      const oldStat = { size: 1, mtimeMs: 1, ctimeMs: 1 };
      const localEntries: Record<string, { hash: string; stat: typeof oldStat; baselineHash?: string }> = {
        [rel]: { hash: 'old-local', stat: oldStat, baselineHash: 'prev-base' },
      };
      const entry: MergePlanEntry = {
        rel,
        action: 'write',
        repositoryHash: 'repo',
        localHash: 'old-local',
        localStat: oldStat,
        baseHash: 'plan-base',
      };

      planSkippedConcurrentEntries([entry], root, Date.now() + 3_600_000, localEntries);

      assert.strictEqual(localEntries[rel].hash, computeFileHash(full));
      assert.deepStrictEqual(localEntries[rel].stat, fresh);
      assert.strictEqual(localEntries[rel].baselineHash, 'plan-base');

      const noBaseEntries: typeof localEntries = { [rel]: { hash: 'old-local', stat: oldStat } };
      planSkippedConcurrentEntries([{ ...entry, baseHash: null }], root, Date.now() + 3_600_000, noBaseEntries);
      assert.strictEqual(noBaseEntries[rel].baselineHash, undefined);

      const previousBaseEntries: typeof localEntries = { [rel]: { hash: 'old-local', stat: oldStat, baselineHash: 'prev-base' } };
      planSkippedConcurrentEntries([{ ...entry, baseHash: null }], root, Date.now() + 3_600_000, previousBaseEntries);
      assert.strictEqual(previousBaseEntries[rel].baselineHash, 'prev-base');

      const missingRel = 'Catalogs/Валюты/Ext/Help/missing.html';
      const missingEntries: typeof localEntries = { [missingRel]: { hash: 'old', stat: oldStat } };
      planSkippedConcurrentEntries([{ ...entry, rel: missingRel, baseHash: 'x' }], root, Date.now() + 3_600_000, missingEntries);
      assert.deepStrictEqual(missingEntries[missingRel], {
        hash: '', stat: { size: 0, mtimeMs: 0, ctimeMs: 0 }, baselineHash: 'x', deleted: true,
      });

      const missingPrevRel = 'Catalogs/Валюты/Ext/Help/missing-prev.html';
      const missingPrevEntries: typeof localEntries = {
        [missingPrevRel]: { hash: 'old', stat: oldStat, baselineHash: 'prev-deleted-base' },
      };
      planSkippedConcurrentEntries(
        [{ ...entry, rel: missingPrevRel, baseHash: null }],
        root,
        Date.now() + 3_600_000,
        missingPrevEntries
      );
      assert.deepStrictEqual(missingPrevEntries[missingPrevRel], {
        hash: '', stat: { size: 0, mtimeMs: 0, ctimeMs: 0 }, baselineHash: 'prev-deleted-base', deleted: true,
      });

      const missingSupportedRel = 'Catalogs/Пропал.xml';
      const missingSupportedEntries: typeof localEntries = { [missingSupportedRel]: { hash: 'old', stat: oldStat } };
      planSkippedConcurrentEntries(
        [{ ...entry, rel: missingSupportedRel, baseHash: 'x' }],
        root,
        Date.now() + 3_600_000,
        missingSupportedEntries
      );
      assert.strictEqual(missingSupportedEntries[missingSupportedRel], undefined);

      const missingNoBaseRel = 'Catalogs/Валюты/Ext/Help/missing-no-base.html';
      const missingNoBaseEntries: typeof localEntries = { [missingNoBaseRel]: { hash: 'old', stat: oldStat } };
      planSkippedConcurrentEntries(
        [{ ...entry, rel: missingNoBaseRel, baseHash: null }],
        root,
        Date.now() + 3_600_000,
        missingNoBaseEntries
      );
      assert.strictEqual(missingNoBaseEntries[missingNoBaseRel], undefined);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('записанный файл без версии выгрузки или пропавший с диска убирается из индекса', () => {
    const root = path.join(os.tmpdir(), `v8-full-update-missing-${String(Date.now())}`);
    const relNoRepository = 'Catalogs/БезВерсии.xml';
    const relMissing = 'Catalogs/Пропавший.xml';
    const stat = { size: 1, mtimeMs: 1, ctimeMs: 1 };
    const plan: MergePlan = {
      entries: [
        { rel: relNoRepository, action: 'write', repositoryHash: null, localHash: 'old', baseHash: 'old' },
        { rel: relMissing, action: 'write', repositoryHash: 'repo-hash', localHash: 'old', baseHash: 'old' },
      ],
      conflicts: [],
      silent: [],
      skipped: [],
      hasConflicts: false,
    };
    const next = updateLocalEntriesAfterApply(
      {
        [relNoRepository]: { hash: 'old', stat },
        [relMissing]: { hash: 'old', stat },
      },
      plan,
      {
        writtenFiles: [path.join(root, relNoRepository), path.join(root, relMissing)],
        deletedFiles: [],
        keptLocalFiles: [],
        backups: [],
        repositoryCopies: [],
        skippedConcurrentFiles: [],
      },
      'replace',
      root
    );

    assert.strictEqual(next[relNoRepository], undefined);
    assert.strictEqual(next[relMissing], undefined);
  });

  test('финализация пропускает файл выгрузки без известного хеша в кэше и эталоне', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-full-update-finalize-'));
    try {
      const configRoot = path.join(root, 'cf');
      fs.mkdirSync(configRoot);
      const target: RepositoryTarget = { configRoot, configKind: 'cf', displayName: 'Тест' };
      const captured: string[][] = [];
      const services = {
        outputChannel: { appendLine: () => undefined },
        repositoryService: {
          lockState: { isRootRecursiveLocked: () => true },
          listOwnLockedFullNames: () => [],
          snapshots: {
            resolveRootManifestPath: () => path.join(root, 'manifest.json'),
            captureRootManifestFromHashes: (_target: RepositoryTarget, hashes: Record<string, string>) => {
              captured.push(Object.keys(hashes));
            },
          },
        },
      } as unknown as RepositoryFullUpdateServices;
      const plan: FullUpdatePlanResult = {
        plan: { entries: [], conflicts: [], silent: [], skipped: [], hasConflicts: false },
        dumpHashes: { 'Catalogs/Есть.xml': 'hash-ok' },
        localEntries: {},
        dumpRelByProjectRel: {
          'Catalogs/Есть.xml': 'Catalogs/Есть.xml',
          'Catalogs/Нет.xml': 'Catalogs/Нет.xml',
        },
        configDumpInfoSource: null,
        configDumpInfoChanged: false,
        hasReliableBaseline: true,
        metrics: createFullUpdateMetrics(),
      };
      const result = await finalizeFullUpdateInLease({
        projectRoot: root,
        target,
        dumpDir: path.join(root, 'dump'),
        plan,
        backupDir: path.join(root, 'backup'),
        localEntries: {},
        services,
        metrics: createFullUpdateMetrics(),
        now: () => Date.now(),
        saveHashCache: () => { throw new Error('cache fail'); },
        saveFileStatIndex: () => undefined,
      });

      assert.match(result.cacheError ?? '', /cache fail/);
      assert.deepStrictEqual(captured, [['Catalogs/Есть.xml']]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
