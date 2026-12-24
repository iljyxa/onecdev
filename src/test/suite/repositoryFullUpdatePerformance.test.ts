import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigurationOperationGuard } from '../../infra/process/ConfigurationOperationGuard';
import { RepositoryService, type RepositoryTarget } from '../../infra/repository/RepositoryService';
import { ProjectSecretStorage } from '../../infra/environment/ProjectSecretStorage';
import {
  buildScopeKey,
  computeFileHash,
  isSupportedConfigFile,
  loadHashCache,
  resolveHashCacheFileStem,
} from '../../infra/cache/HashCache';
import {
  FILE_STAT_RACY_WINDOW_MS,
  loadFileStatIndex,
} from '../../infra/cache/FileStatIndex';
import { UnloadedChangesScanner } from '../../infra/cache/UnloadedChangesScanner';
import { resolveLockUnitByRelativePath } from '../../infra/repository/RepositoryObjectScope';
import {
  runRepositoryFullUpdate,
  type RepositoryFullUpdateResult,
  type RepositoryFullUpdateServices,
} from '../../ui/commands/repository/RepositoryFullUpdate';
import type { RepositoryFileSyncDeps } from '../../ui/commands/repository/RepositoryFileSyncShared';
import type { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';
import type { SecretStore } from '../../infra/ai/AiSecretStorage';
import { bumpConfigDumpInfoVersion } from './support/configDumpInfoFixture';

const EXAMPLE_CF_221 = path.resolve(__dirname, '../../../example/2.21/src/cf');
const EXTRA_SUPPORTED_FILES = 900;
const CONFIG_DUMP_INFO_FILE = 'ConfigDumpInfo.xml';

type Metrics = RepositoryFullUpdateResult['metrics'];

function toPosix(rel: string): string {
  return rel.split(path.sep).join('/');
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function listFiles(rootDir: string): string[] {
  const result: string[] = [];
  const walk = (dir: string, relDir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, rel);
      } else {
        result.push(rel);
      }
    }
  };
  walk(rootDir, '');
  return result.sort(compareCodeUnits);
}

function withoutDumpInfo(files: readonly string[]): string[] {
  return files.filter((rel) => rel !== CONFIG_DUMP_INFO_FILE);
}

function rootDumpFiles(files: readonly string[]): string[] {
  return files.filter((rel) => rel === 'Configuration.xml' || rel.startsWith('Ext/'));
}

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

interface Harness {
  readonly workspaceRoot: string;
  readonly configRoot: string;
  readonly target: RepositoryTarget;
  readonly repositoryService: RepositoryService;
  readonly guard: ConfigurationOperationGuard;
  readonly services: RepositoryFullUpdateServices;
  readonly deps: RepositoryFileSyncDeps;
  readonly outputLines: string[];
  readonly clock: { ms: number };
  readonly tempDirs: string[];
  currentDumpDir?: string;
  disposed: number;
  cleanup(): void;
}

function createHarness(extraSupportedFiles: number): Harness {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-full-update-perf-'));
  const configRoot = path.join(workspaceRoot, 'src', 'cf', 'cf');
  fs.mkdirSync(path.dirname(configRoot), { recursive: true });
  fs.cpSync(EXAMPLE_CF_221, configRoot, { recursive: true });

  const catalogObjects = fs.readdirSync(path.join(configRoot, 'Catalogs'))
    .filter((name) => name.toLowerCase().endsWith('.xml'))
    .map((name) => name.slice(0, -'.xml'.length))
    .sort(compareCodeUnits);
  assert.ok(catalogObjects.length > 0, 'В фикстуре должны быть справочники для распределения файлов');
  for (let index = 0; index < extraSupportedFiles; index += 1) {
    const objectName = catalogObjects[index % catalogObjects.length];
    const rel = `Catalogs/${objectName}/Ext/Perf/Module_${String(index).padStart(4, '0')}.bsl`;
    const fullPath = path.join(configRoot, ...rel.split('/'));
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    const indexText = String(index);
    fs.writeFileSync(
      fullPath,
      `// Сгенерированный модуль ${indexText}\r\nProcedure Тест${indexText}()\r\nEndProcedure\r\n`,
      'utf-8'
    );
  }

  const repositoryService = new RepositoryService(workspaceRoot, new ProjectSecretStorage(createFakeSecretStore(), workspaceRoot));
  const target = repositoryService.resolveTargetByConfigRoot(configRoot);
  assert.ok(target, 'цель хранилища должна определяться по копии фикстуры');
  const guard = new ConfigurationOperationGuard();
  const outputLines: string[] = [];
  const tempDirs: string[] = [];
  const clock = { ms: Date.now() + 3_600_000 };
  const state = { disposed: 0 };
  const outputChannel = { appendLine: (line: string) => outputLines.push(line) } as unknown as vscode.OutputChannel;
  const harness: Harness = {
    workspaceRoot,
    configRoot,
    target,
    repositoryService,
    guard,
    services: {
      configurationOperationGuard: guard,
      workspaceFolder: { uri: vscode.Uri.file(workspaceRoot), name: 'test', index: 0 },
      outputChannel,
      repositoryService,
      projectSecretStorage: {} as unknown as RepositoryFullUpdateServices['projectSecretStorage'],
      suppressConfigurationReloadForFiles: () => undefined,
      markChangedConfigurationByFiles: () => undefined,
      treeProvider: {
        refresh: () => undefined,
        refreshCacheForFiles: () => true,
      } as unknown as MetadataTreeProvider,
      refreshActionsView: () => undefined,
      reloadEntries: () => Promise.resolve(),
      markConfigurationsClean: () => undefined,
      assertProjectWriteTarget: () => undefined,
    },
    deps: {
      runRepositoryCli: (request) => {
        assert.ok(harness.guard.heldBy, 'Конфигуратор должен запускаться под арендой guard');
        assert.ok(request.extraArgs.includes('-Force'));
        return Promise.resolve({ status: 'done' });
      },
      dumpToTemp: () => {
        assert.ok(harness.guard.heldBy, 'полная выгрузка должна идти под арендой guard');
        assert.ok(harness.currentDumpDir, 'каталог выгрузки должен быть задан тестом');
        return Promise.resolve({
          ok: true,
          dir: harness.currentDumpDir,
          dispose: () => {
            state.disposed += 1;
          },
        });
      },
      chooseConflictResolution: notCalled('chooseConflictResolution'),
      confirmRollback: notCalled('confirmRollback'),
      openDiffs: () => {
        throw new Error('openDiffs не должен вызываться в сценарии производительности');
      },
      notifyBusy: () => undefined,
      notifyInfo: () => undefined,
      notifyWarning: () => undefined,
      notifyError: () => undefined,
      isFileSyncEnabled: () => true,
      getDirtyFilePaths: () => [],
      now: () => new Date(clock.ms),
    },
    outputLines,
    clock,
    tempDirs,
    get disposed() { return state.disposed; },
    set disposed(value: number) { state.disposed = value; },
    cleanup: () => {
      for (const dir of tempDirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
      fs.rmSync(workspaceRoot, { recursive: true, force: true });
    },
  };
  return harness;
}

function makeDump(h: Harness, mutate?: (dir: string) => void): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-full-update-perf-dump-'));
  h.tempDirs.push(dir);
  fs.cpSync(h.configRoot, dir, { recursive: true });
  mutate?.(dir);
  return dir;
}

/** Версия единицы в ConfigDumpInfo.xml меняется вместе с содержимым (иначе план вправе не хешировать выгрузку). */
function bumpDumpUnitVersion(dir: string, metadataName: string, version: string): void {
  const infoPath = path.join(dir, CONFIG_DUMP_INFO_FILE);
  const current = fs.readFileSync(infoPath, 'utf-8');
  fs.writeFileSync(infoPath, bumpConfigDumpInfoVersion(current, metadataName, version), 'utf-8');
}

async function runFullUpdate(h: Harness, dumpDir: string): Promise<RepositoryFullUpdateResult> {
  h.currentDumpDir = dumpDir;
  return runRepositoryFullUpdate(h.target, h.services, h.deps);
}

function scopeKeyOf(h: Harness): string {
  return buildScopeKey(h.target.configKind, h.target.configRoot, h.target.extensionName ?? '');
}

function perfLineOf(lines: readonly string[]): string {
  const matching = lines.filter((line) => line.startsWith('[repository][file-sync][perf] full-update '));
  assert.strictEqual(matching.length, 1, 'ожидалась ровно одна строка метрик полного обновления');
  return matching[0];
}

function metricValue(line: string, key: string): string {
  const match = new RegExp(`(?:^|\\s)${key}=(\\S+)`).exec(line);
  assert.ok(match, `В строке метрик нет поля ${key}: ${line}`);
  return match[1];
}

function assertLogMatchesMetrics(line: string, metrics: Metrics): void {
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

interface ReadTrace<T> {
  result: T;
  paths: string[];
}

/** Наблюдает реальные асинхронные чтения с диска, чтобы отличить переиспользование индекса от перехеширования. */
async function tracePromiseReads<T>(rootDir: string, action: () => Promise<T>): Promise<ReadTrace<T>> {
  const fsPromises = fs.promises as unknown as {
    readFile: (filePath: string, ...args: unknown[]) => Promise<unknown>;
  };
  const original = fsPromises.readFile;
  const paths: string[] = [];
  fsPromises.readFile = (filePath, ...args) => {
    const relative = toPosix(path.relative(rootDir, filePath));
    if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
      paths.push(relative);
    }
    return original.call(fsPromises, filePath, ...args);
  };
  try {
    const result = await action();
    return { result, paths: paths.sort(compareCodeUnits) };
  } finally {
    fsPromises.readFile = original;
  }
}

suite('RepositoryFullUpdatePerformance — крупная конфигурация и тёплый кэш', function () {
  this.timeout(60000);

  test('холодный кэш хеширует все файлы и сохраняет оба кэша; прогретый — только файлы корня', async () => {
    const h = createHarness(EXTRA_SUPPORTED_FILES);
    try {
      const projectFiles = withoutDumpInfo(listFiles(h.configRoot));
      const supportedProject = projectFiles.filter(isSupportedConfigFile);
      const unsupportedProject = projectFiles.filter((rel) => !isSupportedConfigFile(rel));
      assert.ok(
        supportedProject.length > 1000,
        `ожидалось >1000 поддерживаемых файлов, получено ${String(supportedProject.length)}`
      );
      const dumpDir = makeDump(h);
      const dumpFiles = withoutDumpInfo(listFiles(dumpDir));
      const rootFiles = rootDumpFiles(dumpFiles);
      const scopeKey = scopeKeyOf(h);
      const stem = resolveHashCacheFileStem(h.workspaceRoot, scopeKey);
      assert.strictEqual(fs.existsSync(`${stem}.json`), false);
      assert.strictEqual(fs.existsSync(`${stem}.stat.json`), false);

      const cold = await runFullUpdate(h, dumpDir);
      assert.strictEqual(cold.outcome, 'done', `ожидался успех: ${[...cold.warnings, ...cold.messages].join(' | ')}`);
      assert.strictEqual(cold.databaseUpdated, true);
      assert.strictEqual(cold.fileSyncCompleted, true);
      assert.strictEqual(cold.metrics.walkedProjectFiles, projectFiles.length);
      assert.strictEqual(cold.metrics.walkedDumpFiles, dumpFiles.length);
      assert.strictEqual(cold.metrics.statIndexHits, 0);
      assert.strictEqual(cold.metrics.statIndexMisses, projectFiles.length);
      assert.strictEqual(cold.metrics.hashedProjectFiles, projectFiles.length);
      assert.strictEqual(cold.metrics.hashedDumpFiles, dumpFiles.length);
      assert.strictEqual(cold.metrics.skippedUnchangedDumpFiles, 0);
      assertLogMatchesMetrics(perfLineOf(h.outputLines), cold.metrics);

      assert.ok(fs.existsSync(`${stem}.json`), 'HashCache должен быть сохранён после операции');
      assert.ok(fs.existsSync(`${stem}.stat.json`), 'FileStatIndex должен быть сохранён после операции');
      const savedCache = loadHashCache(h.workspaceRoot, scopeKey);
      assert.strictEqual(Object.keys(savedCache.files).length, supportedProject.length);
      assert.strictEqual(
        savedCache.files['Configuration.xml'],
        computeFileHash(path.join(dumpDir, 'Configuration.xml'))
      );
      const savedStatIndex = loadFileStatIndex(h.workspaceRoot, scopeKey);
      assert.strictEqual(Object.keys(savedStatIndex.files).length, projectFiles.length);
      assert.ok(unsupportedProject.length > 0);
      for (const rel of unsupportedProject) {
        assert.ok(savedStatIndex.files[rel], `неподдерживаемый файл ${rel} должен быть в stat-индексе`);
        assert.strictEqual(
          savedStatIndex.files[rel].baselineHash,
          computeFileHash(path.join(dumpDir, rel)),
          `неподдерживаемый файл ${rel} должен получить baseline выгрузки`
        );
      }

      h.outputLines.length = 0;
      const warm = await runFullUpdate(h, dumpDir);
      assert.strictEqual(warm.outcome, 'done', `ожидался успех: ${[...warm.warnings, ...warm.messages].join(' | ')}`);
      assert.deepStrictEqual(warm.changedFiles, []);
      assert.strictEqual(warm.metrics.walkedProjectFiles, projectFiles.length);
      assert.strictEqual(warm.metrics.walkedDumpFiles, dumpFiles.length);
      assert.strictEqual(warm.metrics.statIndexHits, projectFiles.length);
      assert.strictEqual(warm.metrics.statIndexMisses, 0);
      assert.strictEqual(
        warm.metrics.hashedProjectFiles,
        0,
        'ни один неизменённый файл проекта, включая неподдерживаемые, не должен перехешироваться'
      );
      // Baseline неподдерживаемых файлов берётся из stat-индекса, поэтому Help/ru.html
      // неизменённой единицы пропускается; хешируются только файлы корня/новых/изменённых единиц.
      assert.strictEqual(warm.metrics.hashedDumpFiles, rootFiles.length);
      assert.strictEqual(warm.metrics.skippedUnchangedDumpFiles, dumpFiles.length - rootFiles.length);
      assert.ok(warm.metrics.skippedUnchangedDumpFiles > 1000);
      assertLogMatchesMetrics(perfLineOf(h.outputLines), warm.metrics);
      const phaseSum = (metric: Metrics): number =>
        Object.values(metric.phases).reduce((sum: number, value) => sum + value, 0);
      assert.ok(
        warm.metrics.totalDurationMs <= phaseSum(warm.metrics),
        'totalDurationMs учитывает вложенные фазы один раз'
      );

      const warmLine = perfLineOf(h.outputLines);
      const warmPhases = metricValue(warmLine, 'phases');
      for (const phase of ['plan', 'project-scan', 'dump-hash', 'apply', 'caches', 'snapshots', 'metadata', 'navigator']) {
        assert.ok(warmPhases.includes(`${phase}:`), `В строке метрик нет фазы ${phase}: ${warmLine}`);
      }

      h.outputLines.length = 0;
      const repeat = await runFullUpdate(h, dumpDir);
      assert.strictEqual(repeat.outcome, 'done');
      assert.strictEqual(repeat.metrics.walkedProjectFiles, warm.metrics.walkedProjectFiles);
      assert.strictEqual(repeat.metrics.walkedDumpFiles, warm.metrics.walkedDumpFiles);
      assert.strictEqual(repeat.metrics.statIndexHits, warm.metrics.statIndexHits);
      assert.strictEqual(repeat.metrics.statIndexMisses, warm.metrics.statIndexMisses);
      assert.strictEqual(repeat.metrics.hashedProjectFiles, warm.metrics.hashedProjectFiles);
      assert.strictEqual(repeat.metrics.hashedDumpFiles, warm.metrics.hashedDumpFiles);
      assert.strictEqual(repeat.metrics.skippedUnchangedDumpFiles, warm.metrics.skippedUnchangedDumpFiles);
      assert.ok(
        Math.max(warm.metrics.totalDurationMs, repeat.metrics.totalDurationMs)
          < Math.max(cold.metrics.totalDurationMs * 4, 5000),
        'повторное полное обновление не должно деградировать экспоненциально'
      );
    } finally {
      h.cleanup();
    }
  });

  test('изменение одной единицы: хешируются только её файлы выгрузки и файлы корня', async () => {
    const h = createHarness(EXTRA_SUPPORTED_FILES);
    try {
      const projectFiles = withoutDumpInfo(listFiles(h.configRoot));
      const dumpDir = makeDump(h);
      const first = await runFullUpdate(h, dumpDir);
      assert.strictEqual(first.outcome, 'done', `ожидался успех: ${[...first.warnings, ...first.messages].join(' | ')}`);
      assert.strictEqual(first.metrics.hashedProjectFiles, projectFiles.length);

      const unitName = 'Валюты';
      const unitFullName = `Справочник.${unitName}`;
      const dumpFiles = withoutDumpInfo(listFiles(dumpDir));
      const unitFiles = dumpFiles.filter((rel) => resolveLockUnitByRelativePath(rel, h.target) === unitFullName);
      assert.ok(unitFiles.length > 1, 'в единице Валюты должны быть XML и модули');
      const changedRel = unitFiles.find((rel) => rel.startsWith(`Catalogs/${unitName}/Ext/Perf/`));
      assert.ok(changedRel, 'в единице должен быть сгенерированный модуль');
      fs.appendFileSync(path.join(dumpDir, ...changedRel.split('/')), '\n// Новая версия из хранилища\r\n', 'utf-8');
      bumpDumpUnitVersion(dumpDir, `Catalog.${unitName}.ObjectModule`, 'версия-314-performance');
      const rootFiles = rootDumpFiles(dumpFiles);
      const expectedHashedDump = unitFiles.length + rootFiles.length;

      h.outputLines.length = 0;
      const second = await runFullUpdate(h, dumpDir);
      assert.strictEqual(second.outcome, 'done', `ожидался успех: ${[...second.warnings, ...second.messages].join(' | ')}`);
      assert.strictEqual(second.metrics.statIndexHits, projectFiles.length);
      assert.strictEqual(second.metrics.statIndexMisses, 0);
      assert.strictEqual(second.metrics.hashedProjectFiles, 0);
      assert.strictEqual(second.metrics.hashedDumpFiles, expectedHashedDump);
      assert.strictEqual(second.metrics.skippedUnchangedDumpFiles, dumpFiles.length - expectedHashedDump);
      assert.ok(second.metrics.skippedUnchangedDumpFiles > 900);
      assert.deepStrictEqual(
        [...second.changedFiles].sort(compareCodeUnits),
        [path.join(h.configRoot, ...changedRel.split('/')), path.join(h.configRoot, CONFIG_DUMP_INFO_FILE)].sort(compareCodeUnits)
      );
      assert.deepStrictEqual(second.deletedFiles, []);
      assertLogMatchesMetrics(perfLineOf(h.outputLines), second.metrics);
    } finally {
      h.cleanup();
    }
  });

  test('UnloadedChangesScanner после полного обновления использует тёплый индекс и видит локальные правки', async () => {
    const h = createHarness(EXTRA_SUPPORTED_FILES);
    try {
      const projectFiles = withoutDumpInfo(listFiles(h.configRoot));
      const dumpDir = makeDump(h);
      const result = await runFullUpdate(h, dumpDir);
      assert.strictEqual(result.outcome, 'done', `ожидался успех: ${[...result.warnings, ...result.messages].join(' | ')}`);
      const statIndex = loadFileStatIndex(h.workspaceRoot, scopeKeyOf(h));
      assert.strictEqual(Object.keys(statIndex.files).length, projectFiles.length);

      const modifiedRel = 'Catalogs/Валюты/Ext/ObjectModule.bsl';
      const deletedRel = 'Catalogs/Валюты/Ext/Help.xml';
      assert.ok(fs.existsSync(path.join(h.configRoot, ...modifiedRel.split('/'))));
      assert.ok(fs.existsSync(path.join(h.configRoot, ...deletedRel.split('/'))));
      fs.appendFileSync(path.join(h.configRoot, ...modifiedRel.split('/')), '\n// Локальная правка\r\n', 'utf-8');
      fs.rmSync(path.join(h.configRoot, ...deletedRel.split('/')));

      const scanner = new UnloadedChangesScanner(h.workspaceRoot, () => h.clock.ms);
      const traced = await tracePromiseReads(h.configRoot, () => scanner.scan({
        kind: 'cf',
        rootPath: h.configRoot,
      }));
      assert.strictEqual(traced.result.hasBaseline, true);
      assert.deepStrictEqual([...traced.result.changed], [modifiedRel]);
      assert.deepStrictEqual([...traced.result.deleted], [deletedRel]);
      assert.deepStrictEqual(traced.paths, [modifiedRel], 'неизменённые файлы не должны перехешироваться сканером');
    } finally {
      h.cleanup();
    }
  });

  test('racy-файл после полного обновления перехешируется сканером только он один', async () => {
    const h = createHarness(EXTRA_SUPPORTED_FILES);
    try {
      const projectFiles = withoutDumpInfo(listFiles(h.configRoot));
      const baselineDumpDir = makeDump(h);
      const baseline = await runFullUpdate(h, baselineDumpDir);
      assert.strictEqual(baseline.outcome, 'done', `ожидался успех: ${[...baseline.warnings, ...baseline.messages].join(' | ')}`);
      const maxStamp = Math.max(...projectFiles.map((rel) => {
        const stat = fs.statSync(path.join(h.configRoot, ...rel.split('/')));
        return Math.max(stat.mtimeMs, stat.ctimeMs);
      }));
      // Все прежние файлы — за границей racy-окна, а записанный во время операции окажется внутри него.
      h.clock.ms = maxStamp + FILE_STAT_RACY_WINDOW_MS + 1;

      const racyRel = 'Catalogs/Валюты/Ext/ObjectModule.bsl';
      const dumpDir = makeDump(h, (dir) => {
        fs.appendFileSync(path.join(dir, ...racyRel.split('/')), '\n// Версия хранилища\r\n', 'utf-8');
        bumpDumpUnitVersion(dir, 'Catalog.Валюты.ObjectModule', 'racy-версия-314');
      });
      const result = await runFullUpdate(h, dumpDir);
      assert.strictEqual(result.outcome, 'done', `ожидался успех: ${[...result.warnings, ...result.messages].join(' | ')}`);
      assert.deepStrictEqual(
        [...result.changedFiles].sort(compareCodeUnits),
        [path.join(h.configRoot, ...racyRel.split('/')), path.join(h.configRoot, CONFIG_DUMP_INFO_FILE)].sort(compareCodeUnits)
      );

      const statIndex = loadFileStatIndex(h.workspaceRoot, scopeKeyOf(h));
      assert.strictEqual(statIndex.files[racyRel], undefined, 'записанный в racy-окне файл не попадает в индекс');
      assert.ok(statIndex.files['Catalogs/Валюты.xml'], 'остальные файлы должны быть в индексе');
      assert.strictEqual(Object.keys(statIndex.files).length, projectFiles.length - 1);

      const scanner = new UnloadedChangesScanner(h.workspaceRoot, () => h.clock.ms);
      const traced = await tracePromiseReads(h.configRoot, () => scanner.scan({
        kind: 'cf',
        rootPath: h.configRoot,
      }));
      assert.strictEqual(traced.result.hasBaseline, true);
      assert.deepStrictEqual([...traced.result.changed], []);
      assert.deepStrictEqual([...traced.result.deleted], []);
      assert.deepStrictEqual(traced.paths, [racyRel], 'перехешироваться должен только racy-файл');
    } finally {
      h.cleanup();
    }
  });
});
