import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  findConcurrentlyChangedEntries,
  planRepositoryFullUpdate,
  type FullUpdatePlanOptions,
} from '../../infra/repository/RepositoryFullUpdatePlan';
import {
  createFullUpdateMetrics,
  formatFullUpdateMetrics,
  measureFullUpdatePhase,
} from '../../infra/repository/RepositoryFullUpdateMetrics';
import {
  FILE_STAT_RACY_WINDOW_MS,
  createFileStatIndexFromKnown,
  type FileStatIndex,
} from '../../infra/cache/FileStatIndex';
import {
  buildScopeKey,
  computeFileHash,
  isSupportedConfigFile,
} from '../../infra/cache/HashCache';
import {
  classifyMergeConflict,
  isTextMergeFile,
  type MergePlan,
  type MergePlanEntry,
} from '../../infra/repository/RepositoryMergePlanner';
import type { RepositoryTarget } from '../../infra/repository/RepositoryService';
import { fixtureUuid, writeBslFile, writeConfigurationXml, writeObjectXml } from './support/flatMetadataFixtures';

const EXAMPLE_2_21_CF = path.resolve(__dirname, '../../../example/2.21/src/cf');
const EXAMPLE_2_20_CF = path.resolve(__dirname, '../../../example/2.20/src/cf');
const EXAMPLE_EVOLC = path.resolve(__dirname, '../../../example/2.21/src/cfe/EVOLC');
const CONFIG_DUMP_INFO_FILE = 'ConfigDumpInfo.xml';

function byName(left: string, right: string): number {
  return left.localeCompare(right);
}

function toPosix(rel: string): string {
  return rel.split(path.sep).join('/');
}

function listTreeFiles(rootDir: string): string[] {
  const result: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else {
        result.push(toPosix(path.relative(rootDir, fullPath)));
      }
    }
  };
  if (fs.existsSync(rootDir)) {
    walk(rootDir);
  }
  return result.sort(byName);
}

function withoutDumpInfo(files: readonly string[]): string[] {
  return files.filter((rel) => rel !== CONFIG_DUMP_INFO_FILE);
}

function rootDumpFiles(files: readonly string[]): string[] {
  return files.filter((rel) => rel === 'Configuration.xml' || rel.startsWith('Ext/'));
}

function cfTarget(configRoot: string, displayName = 'ТорговыйУчет'): RepositoryTarget {
  return { configRoot, configKind: 'cf', displayName };
}

function evolcTarget(configRoot: string): RepositoryTarget {
  return { configRoot, configKind: 'cfe', extensionName: 'EVOLC', displayName: 'EVOLC' };
}

function optionsFor(
  target: RepositoryTarget,
  configRoot: string,
  dumpDir: string,
  nowMs: number,
  overrides: Partial<FullUpdatePlanOptions> = {}
): FullUpdatePlanOptions {
  return {
    target,
    configRoot,
    dumpDir,
    baseHashes: {},
    dirtyRelativePaths: [],
    now: () => nowMs,
    ...overrides,
  };
}

function bumpDumpInfoVersion(filePath: string, name: string, version: string): void {
  const text = fs.readFileSync(filePath, 'utf-8');
  const markerIndex = text.indexOf(`name="${name}"`);
  assert.ok(markerIndex >= 0, `В ConfigDumpInfo.xml нет записи ${name}`);
  const versionPrefix = 'configVersion="';
  const versionStart = text.indexOf(versionPrefix, markerIndex);
  assert.ok(versionStart >= 0, `У записи ${name} нет configVersion`);
  const valueStart = versionStart + versionPrefix.length;
  const valueEnd = text.indexOf('"', valueStart);
  assert.ok(valueEnd >= 0, `У записи ${name} не закрыт configVersion`);
  fs.writeFileSync(filePath, `${text.slice(0, valueStart)}${version}${text.slice(valueEnd)}`, 'utf-8');
}

function addDumpInfoEntry(filePath: string, name: string, version: string): void {
  const text = fs.readFileSync(filePath, 'utf-8');
  const marker = '</ConfigVersions>';
  const markerIndex = text.indexOf(marker);
  assert.ok(markerIndex >= 0, 'В ConfigDumpInfo.xml нет </ConfigVersions>');
  const line = `\t\t<Metadata name="${name}" id="${fixtureUuid(name)}" configVersion="${version}"/>\n\t`;
  fs.writeFileSync(filePath, `${text.slice(0, markerIndex)}${line}${text.slice(markerIndex)}`, 'utf-8');
}

function removeDumpInfoLines(filePath: string, names: readonly string[]): void {
  const text = fs.readFileSync(filePath, 'utf-8');
  const filtered = text
    .split(/\r?\n/)
    .filter((line) => !names.some((name) => line.includes(`name="${name}"`) || line.includes(`name="${name}.`)));
  fs.writeFileSync(filePath, filtered.join('\n'), 'utf-8');
}

function syntheticDumpInfo(entries: readonly [string, string][]): string {
  const rows = entries
    .map(([name, version]) => `\t\t<Metadata name="${name}" id="${fixtureUuid(name)}" configVersion="${version}"/>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<ConfigDumpInfo>\n\t<ConfigVersions>\n${rows}\n\t</ConfigVersions>\n</ConfigDumpInfo>`;
}

suite('RepositoryFullUpdateMetrics', () => {
  test('createFullUpdateMetrics возвращает нулевые счётчики и пустые фазы', () => {
    assert.deepStrictEqual(createFullUpdateMetrics(), {
      phases: {},
      walkedProjectFiles: 0,
      walkedDumpFiles: 0,
      statIndexHits: 0,
      statIndexMisses: 0,
      hashedProjectFiles: 0,
      hashedDumpFiles: 0,
      skippedUnchangedDumpFiles: 0,
      snapshotFilesCopied: 0,
      snapshotFilesHashed: 0,
      totalDurationMs: 0,
    });
  });

  test('measureFullUpdatePhase измеряет sync/async, суммирует повторы и пробрасывает ошибку с записью времени', async () => {
    const metrics = createFullUpdateMetrics();
    let clock = 100;
    const asyncValue = await measureFullUpdatePhase(metrics, 'plan', () => clock, () => {
      clock += 25;
      return Promise.resolve('готово');
    });
    assert.strictEqual(asyncValue, 'готово');
    assert.strictEqual(metrics.phases.plan, 25);
    assert.strictEqual(metrics.totalDurationMs, 25);

    clock = 200;
    const syncValue = await measureFullUpdatePhase(metrics, 'plan', () => clock, () => {
      clock += 10;
      return 7;
    });
    assert.strictEqual(syncValue, 7);
    assert.strictEqual(metrics.phases.plan, 35);
    assert.strictEqual(metrics.totalDurationMs, 35);

    let failingClock = 0;
    await assert.rejects(
      measureFullUpdatePhase(metrics, 'dump', () => failingClock, () => {
        failingClock += 15;
        throw new Error('сбой фазы');
      }),
      /сбой фазы/
    );
    assert.strictEqual(metrics.phases.dump, 15);
    assert.strictEqual(metrics.totalDurationMs, 50);
  });

  test('вложенные фазы суммируются в phases, но не удваивают totalDurationMs', async () => {
    const metrics = createFullUpdateMetrics();
    let clock = 0;
    await measureFullUpdatePhase(metrics, 'plan', () => clock, async () => {
      clock += 10;
      await measureFullUpdatePhase(metrics, 'project-scan', () => clock, () => {
        clock += 5;
      });
      await measureFullUpdatePhase(metrics, 'dump-hash', () => clock, () => {
        clock += 7;
      });
    });
    assert.strictEqual(metrics.phases.plan, 22);
    assert.strictEqual(metrics.phases['project-scan'], 5);
    assert.strictEqual(metrics.phases['dump-hash'], 7);
    assert.strictEqual(metrics.totalDurationMs, 22, 'внешняя фаза уже включает вложенные');

    const failing = createFullUpdateMetrics();
    let failingClock = 0;
    await assert.rejects(
      measureFullUpdatePhase(failing, 'plan', () => failingClock, async () => {
        failingClock += 1;
        await measureFullUpdatePhase(failing, 'project-scan', () => failingClock, () => {
          failingClock += 4;
          throw new Error('вложенный сбой');
        });
      }),
      /вложенный сбой/
    );
    assert.strictEqual(failing.phases.plan, 5);
    assert.strictEqual(failing.phases['project-scan'], 4);
    assert.strictEqual(failing.totalDurationMs, 5);
    let afterClock = 0;
    await measureFullUpdatePhase(failing, 'apply', () => afterClock, () => {
      afterClock += 3;
    });
    assert.strictEqual(failing.totalDurationMs, 8, 'после вложенной ошибки глубина снова нулевая');
  });

  test('formatFullUpdateMetrics форматирует пустые фазы и все счётчики', () => {
    const empty = createFullUpdateMetrics();
    assert.strictEqual(
      formatFullUpdateMetrics(empty),
      '[repository][file-sync][perf] full-update phases=- walkedProjectFiles=0 walkedDumpFiles=0'
        + ' statIndexHits=0 statIndexMisses=0 hashedProjectFiles=0 hashedDumpFiles=0'
        + ' skippedUnchangedDumpFiles=0 snapshotFilesCopied=0 snapshotFilesHashed=0 totalDurationMs=0'
    );

    const filled = createFullUpdateMetrics();
    filled.phases = { apply: 5, plan: 12, navigator: 3 };
    filled.walkedProjectFiles = 100;
    filled.walkedDumpFiles = 90;
    filled.statIndexHits = 80;
    filled.statIndexMisses = 10;
    filled.hashedProjectFiles = 10;
    filled.hashedDumpFiles = 2;
    filled.skippedUnchangedDumpFiles = 88;
    filled.snapshotFilesCopied = 4;
    filled.snapshotFilesHashed = 1;
    filled.totalDurationMs = 15;
    assert.strictEqual(
      formatFullUpdateMetrics(filled),
      '[repository][file-sync][perf] full-update phases=plan:12ms,apply:5ms,navigator:3ms'
        + ' walkedProjectFiles=100 walkedDumpFiles=90 statIndexHits=80 statIndexMisses=10'
        + ' hashedProjectFiles=10 hashedDumpFiles=2 skippedUnchangedDumpFiles=88'
        + ' snapshotFilesCopied=4 snapshotFilesHashed=1 totalDurationMs=15'
    );
  });
});

suite('RepositoryFullUpdatePlan — реальные фикстуры 2.21 CF', () => {
  const roots: string[] = [];
  teardown(() => { roots.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })); });

  function copyFixture(source: string, prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    roots.push(dir);
    fs.cpSync(source, dir, { recursive: true });
    return dir;
  }

  test('холодный план: один проход по проекту и выгрузке, все файлы прочитаны, ConfigDumpInfo не в плане', async () => {
    const projectDir = copyFixture(EXAMPLE_2_21_CF, 'v8-full-cold-project-');
    const dumpDir = copyFixture(EXAMPLE_2_21_CF, 'v8-full-cold-dump-');
    const target = cfTarget(projectDir);
    const nowMs = Date.now() + 3_600_000;
    const expectedProject = withoutDumpInfo(listTreeFiles(projectDir));
    const expectedDump = withoutDumpInfo(listTreeFiles(dumpDir));
    const supportedProject = expectedProject.filter((rel) => isSupportedConfigFile(rel));
    const metrics = createFullUpdateMetrics();
    let onFilesCalls = 0;

    const result = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs, {
      metrics,
      onFiles: (done, total) => {
        onFilesCalls += 1;
        assert.ok(done > 0);
        assert.strictEqual(total, undefined);
      },
    }));
    assert.strictEqual(result.metrics, metrics);

    assert.strictEqual(result.metrics.walkedProjectFiles, expectedProject.length);
    assert.strictEqual(result.metrics.walkedDumpFiles, expectedDump.length);
    assert.strictEqual(result.metrics.hashedProjectFiles, expectedProject.length);
    assert.strictEqual(result.metrics.hashedDumpFiles, expectedDump.length);
    assert.strictEqual(result.metrics.statIndexHits, 0);
    assert.strictEqual(result.metrics.statIndexMisses, expectedProject.length);
    assert.strictEqual(result.metrics.skippedUnchangedDumpFiles, 0);
    assert.strictEqual(typeof result.metrics.phases['project-scan'], 'number');
    assert.strictEqual(typeof result.metrics.phases['dump-hash'], 'number');
    assert.ok(result.metrics.totalDurationMs >= 0);
    assert.strictEqual(onFilesCalls, expectedProject.length + expectedDump.length);

    assert.strictEqual(result.plan.entries.length, expectedProject.length);
    assert.ok(result.plan.entries.every((entry) => entry.action === 'noop'));
    assert.ok(result.plan.entries.every((entry) => entry.rel !== CONFIG_DUMP_INFO_FILE));
    for (const entry of result.plan.entries) {
      assert.strictEqual(entry.localHash, computeFileHash(path.join(projectDir, entry.rel)));
      assert.strictEqual(entry.repositoryHash, computeFileHash(path.join(dumpDir, entry.rel)));
      assert.ok(entry.localStat);
      const stat = fs.statSync(path.join(projectDir, entry.rel));
      assert.strictEqual(entry.localStat.size, stat.size);
      assert.strictEqual(entry.localStat.mtimeMs, stat.mtimeMs);
      assert.strictEqual(entry.localStat.ctimeMs, stat.ctimeMs);
      assert.strictEqual(entry.dumpRel, undefined);
    }

    assert.deepStrictEqual(Object.keys(result.dumpHashes).sort(byName), expectedDump);
    for (const rel of expectedDump) {
      assert.strictEqual(result.dumpHashes[rel], computeFileHash(path.join(dumpDir, rel)));
    }
    assert.deepStrictEqual(Object.keys(result.localEntries).sort(byName), expectedProject.slice().sort(byName));
    for (const rel of expectedProject) {
      const entry = result.localEntries[rel];
      assert.strictEqual(entry.hash, computeFileHash(path.join(projectDir, rel)));
      const stat = fs.statSync(path.join(projectDir, rel));
      assert.deepStrictEqual(entry.stat, { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs });
      if (isSupportedConfigFile(rel)) {
        assert.strictEqual(entry.baselineHash, undefined, 'у поддерживаемых baseline хранится в HashCache');
      } else {
        assert.strictEqual(entry.baselineHash, result.dumpHashes[rel], 'неподдерживаемый файл получает baseline выгрузки');
      }
    }
    assert.ok(supportedProject.length > 0);
    assert.deepStrictEqual(Object.keys(result.dumpRelByProjectRel).sort(byName), expectedProject);
    for (const rel of expectedProject) {
      assert.strictEqual(result.dumpRelByProjectRel[rel], rel);
    }
    assert.strictEqual(result.configDumpInfoSource, path.join(dumpDir, CONFIG_DUMP_INFO_FILE));
    assert.strictEqual(result.configDumpInfoChanged, false);
    assert.strictEqual(result.hasReliableBaseline, false);
  });

  test('изменённая единица ConfigDumpInfo: хешируется только она; write/conflict-write/noop и dirty forceConflict', async () => {
    const projectDir = copyFixture(EXAMPLE_2_21_CF, 'v8-full-unit-project-');
    const dumpDir = copyFixture(EXAMPLE_2_21_CF, 'v8-full-unit-dump-');
    const target = cfTarget(projectDir);
    const nowMs = Date.now() + 3_600_000;
    const expectedProject = withoutDumpInfo(listTreeFiles(projectDir));
    const unsupportedProject = expectedProject.filter((rel) => !isSupportedConfigFile(rel));

    const first = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs));
    const scopeKey = buildScopeKey('cf', projectDir, '');
    const statIndex = createFileStatIndexFromKnown(scopeKey, first.localEntries, nowMs);
    assert.strictEqual(Object.keys(statIndex.files).length, expectedProject.length);

    const moduleRel = 'Catalogs/Валюты/Ext/ObjectModule.bsl';
    const unitFiles = [
      'Catalogs/Валюты.xml',
      'Catalogs/Валюты/Ext/Help.xml',
      'Catalogs/Валюты/Ext/Help/ru.html',
      'Catalogs/Валюты/Ext/ManagerModule.bsl',
      moduleRel,
    ];
    for (const rel of unitFiles) {
      assert.ok(fs.existsSync(path.join(dumpDir, rel)), `Ожидался файл фикстуры ${rel}`);
    }
    const dumpModulePath = path.join(dumpDir, moduleRel);
    fs.appendFileSync(dumpModulePath, '\n// новая версия из хранилища', 'utf-8');
    bumpDumpInfoVersion(path.join(dumpDir, CONFIG_DUMP_INFO_FILE), 'Catalog.Валюты.ObjectModule', 'новая-версия-314');

    const expectedDump = withoutDumpInfo(listTreeFiles(dumpDir));
    const rootFiles = rootDumpFiles(expectedDump);
    const expectedHashedDump = unitFiles.length + rootFiles.length;
    const expectedSkippedDump = expectedDump.length - expectedHashedDump;

    const second = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs, {
      baseHashes: first.dumpHashes,
      statIndex,
    }));

    assert.strictEqual(second.metrics.hashedDumpFiles, expectedHashedDump);
    assert.strictEqual(second.metrics.skippedUnchangedDumpFiles, expectedSkippedDump);
    assert.strictEqual(second.metrics.statIndexHits, expectedProject.length);
    assert.strictEqual(second.metrics.statIndexMisses, 0);
    assert.strictEqual(second.metrics.hashedProjectFiles, 0);
    assert.ok(unsupportedProject.length > 0, 'в фикстуре должны быть неподдерживаемые файлы');

    const moduleEntry = second.plan.entries.find((entry) => entry.rel === moduleRel);
    assert.ok(moduleEntry);
    assert.strictEqual(moduleEntry.action, 'write');
    assert.strictEqual(moduleEntry.localHash, first.dumpHashes[moduleRel]);
    assert.strictEqual(moduleEntry.baseHash, first.dumpHashes[moduleRel]);
    assert.strictEqual(moduleEntry.repositoryHash, computeFileHash(dumpModulePath));
    assert.notStrictEqual(moduleEntry.repositoryHash, moduleEntry.localHash);
    const xmlEntry = second.plan.entries.find((entry) => entry.rel === 'Catalogs/Валюты.xml');
    assert.ok(xmlEntry);
    assert.strictEqual(xmlEntry.action, 'noop');
    assert.strictEqual(second.dumpHashes[moduleRel], computeFileHash(dumpModulePath));

    const projectModulePath = path.join(projectDir, moduleRel);
    fs.appendFileSync(projectModulePath, '\n// локальная правка', 'utf-8');
    const dirtyXml = path.join('Catalogs', 'Валюты.xml');

    const third = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs, {
      baseHashes: first.dumpHashes,
      statIndex,
      dirtyRelativePaths: [dirtyXml],
    }));

    const conflictModule = third.plan.entries.find((entry) => entry.rel === moduleRel);
    assert.ok(conflictModule);
    assert.strictEqual(conflictModule.action, 'conflict-write');
    assert.strictEqual(classifyMergeConflict(conflictModule), 'modified');
    assert.strictEqual(conflictModule.localHash, computeFileHash(projectModulePath));
    assert.strictEqual(conflictModule.repositoryHash, computeFileHash(dumpModulePath));
    assert.strictEqual(conflictModule.baseHash, first.dumpHashes[moduleRel]);
    const dirtyEntry = third.plan.entries.find((entry) => entry.rel === 'Catalogs/Валюты.xml');
    assert.ok(dirtyEntry);
    assert.strictEqual(dirtyEntry.forceConflict, true);
    assert.strictEqual(dirtyEntry.action, 'conflict-write');
    assert.strictEqual(classifyMergeConflict(dirtyEntry), 'modified');
    assert.strictEqual(third.metrics.statIndexMisses, 1);
    assert.strictEqual(third.metrics.statIndexHits, expectedProject.length - 1);
    assert.strictEqual(third.metrics.hashedProjectFiles, 1);
    assert.strictEqual(third.metrics.hashedDumpFiles, expectedHashedDump);
    assert.strictEqual(third.metrics.skippedUnchangedDumpFiles, expectedSkippedDump);
  });

  test('добавленная/удалённая единица: write/delete/conflict-delete, классификация added/modified/deleted', async () => {
    const projectDir = copyFixture(EXAMPLE_2_21_CF, 'v8-full-addremove-project-');
    const dumpDir = copyFixture(EXAMPLE_2_21_CF, 'v8-full-addremove-dump-');
    const target = cfTarget(projectDir);
    const nowMs = Date.now() + 3_600_000;
    const beforeProject = withoutDumpInfo(listTreeFiles(projectDir));

    const first = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs));
    const scopeKey = buildScopeKey('cf', projectDir, '');
    const statIndex = createFileStatIndexFromKnown(scopeKey, first.localEntries, nowMs);

    const addedDumpRel = 'Catalogs/НовыйОбъект.xml';
    const addedDumpPath = writeObjectXml(dumpDir, 'Catalogs', 'НовыйОбъект', 'Catalog', fixtureUuid('new-object-314'), 'flat');
    assert.strictEqual(toPosix(path.relative(dumpDir, addedDumpPath)), addedDumpRel);
    addDumpInfoEntry(path.join(dumpDir, CONFIG_DUMP_INFO_FILE), 'Catalog.НовыйОбъект', 'новая-версия-314');

    fs.rmSync(path.join(dumpDir, 'Catalogs', 'Валюты.xml'), { force: true });
    fs.rmSync(path.join(dumpDir, 'Catalogs', 'Валюты'), { recursive: true, force: true });
    removeDumpInfoLines(path.join(dumpDir, CONFIG_DUMP_INFO_FILE), ['Catalog.Валюты']);

    const modifiedRemovedRel = 'Catalogs/Валюты/Ext/ManagerModule.bsl';
    fs.appendFileSync(path.join(projectDir, modifiedRemovedRel), '\n// локальная правка', 'utf-8');
    const localAddedRel = 'Catalogs/Локальный.xml';
    writeObjectXml(projectDir, 'Catalogs', 'Локальный', 'Catalog', fixtureUuid('local-object-314'), 'flat');
    const locallyDeletedRel = beforeProject.find((rel) => rel.startsWith('Languages/') && rel.endsWith('.xml'));
    assert.ok(locallyDeletedRel, 'В фикстуре должен быть XML языка');
    fs.rmSync(path.join(projectDir, locallyDeletedRel), { force: true });

    const expectedDump = withoutDumpInfo(listTreeFiles(dumpDir));
    const expectedHashedDump = rootDumpFiles(expectedDump).length + 1;

    const second = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs, {
      baseHashes: first.dumpHashes,
      statIndex,
    }));

    assert.strictEqual(second.metrics.hashedDumpFiles, expectedHashedDump);
    assert.strictEqual(second.metrics.skippedUnchangedDumpFiles, expectedDump.length - expectedHashedDump);

    const addedEntry = second.plan.entries.find((entry) => entry.rel === addedDumpRel);
    assert.ok(addedEntry);
    assert.strictEqual(addedEntry.action, 'write');
    assert.strictEqual(addedEntry.repositoryHash, computeFileHash(addedDumpPath));
    assert.strictEqual(addedEntry.localHash, null);
    assert.strictEqual(addedEntry.baseHash, null);
    assert.strictEqual(addedEntry.localStat, undefined);
    assert.strictEqual(second.dumpRelByProjectRel[addedDumpRel], addedDumpRel);

    const untouchedRemovedRel = 'Catalogs/Валюты.xml';
    const removedEntry = second.plan.entries.find((entry) => entry.rel === untouchedRemovedRel);
    assert.ok(removedEntry);
    assert.strictEqual(removedEntry.action, 'delete');
    assert.strictEqual(removedEntry.repositoryHash, null);
    assert.strictEqual(removedEntry.localHash, first.dumpHashes[untouchedRemovedRel]);
    assert.strictEqual(removedEntry.baseHash, first.dumpHashes[untouchedRemovedRel]);
    assert.strictEqual(untouchedRemovedRel in second.dumpRelByProjectRel, false);

    const modifiedRemovedEntry = second.plan.entries.find((entry) => entry.rel === modifiedRemovedRel);
    assert.ok(modifiedRemovedEntry);
    assert.strictEqual(modifiedRemovedEntry.action, 'conflict-delete');
    assert.strictEqual(classifyMergeConflict(modifiedRemovedEntry), 'modified');
    assert.strictEqual(modifiedRemovedEntry.repositoryHash, null);
    assert.strictEqual(modifiedRemovedEntry.baseHash, first.dumpHashes[modifiedRemovedRel]);

    const localAddedEntry = second.plan.entries.find((entry) => entry.rel === localAddedRel);
    assert.ok(localAddedEntry);
    assert.strictEqual(localAddedEntry.action, 'conflict-delete');
    assert.strictEqual(classifyMergeConflict(localAddedEntry), 'added');
    assert.strictEqual(localAddedEntry.repositoryHash, null);
    assert.strictEqual(localAddedEntry.baseHash, null);
    assert.strictEqual(localAddedEntry.localHash, computeFileHash(path.join(projectDir, localAddedRel)));
    assert.ok(second.localEntries[localAddedRel]);

    const locallyDeletedEntry = second.plan.entries.find((entry) => entry.rel === locallyDeletedRel);
    assert.ok(locallyDeletedEntry);
    assert.strictEqual(locallyDeletedEntry.action, 'conflict-write');
    assert.strictEqual(classifyMergeConflict(locallyDeletedEntry), 'deleted');
    assert.strictEqual(locallyDeletedEntry.localHash, null);
    assert.strictEqual(locallyDeletedEntry.localStat, undefined);
    assert.strictEqual(locallyDeletedEntry.baseHash, first.dumpHashes[locallyDeletedRel]);
    assert.strictEqual(locallyDeletedEntry.repositoryHash, first.dumpHashes[locallyDeletedRel]);
    assert.strictEqual(second.dumpRelByProjectRel[locallyDeletedRel], locallyDeletedRel);
  });

  test('локальные правка/добавление/удаление и двоичный файл; localEntries по всем файлам проекта', async () => {
    const projectDir = copyFixture(EXAMPLE_2_21_CF, 'v8-full-local-project-');
    const dumpDir = copyFixture(EXAMPLE_2_21_CF, 'v8-full-local-dump-');
    const target = cfTarget(projectDir);
    const nowMs = Date.now() + 3_600_000;
    const expectedProject = withoutDumpInfo(listTreeFiles(projectDir));
    const supportedProject = expectedProject.filter((rel) => isSupportedConfigFile(rel));
    const unsupportedProject = expectedProject.filter((rel) => !isSupportedConfigFile(rel));
    const expectedDump = withoutDumpInfo(listTreeFiles(dumpDir));

    const first = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs));
    const scopeKey = buildScopeKey('cf', projectDir, '');
    const statIndex = createFileStatIndexFromKnown(scopeKey, first.localEntries, nowMs);

    const modifiedRel = 'Catalogs/Валюты.xml';
    fs.appendFileSync(path.join(projectDir, modifiedRel), '\n<!-- локальная правка -->', 'utf-8');
    const localAddedRel = 'Catalogs/Локальный.xml';
    writeObjectXml(projectDir, 'Catalogs', 'Локальный', 'Catalog', fixtureUuid('local-binary-test'), 'flat');
    const deletedRel = 'Catalogs/Валюты/Ext/Help.xml';
    fs.rmSync(path.join(projectDir, deletedRel), { force: true });
    const binaryRel = 'Ext/ParentConfigurations.bin';
    fs.appendFileSync(path.join(projectDir, binaryRel), Buffer.from([0, 1, 2, 255]));

    const result = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs, {
      baseHashes: first.dumpHashes,
      statIndex,
    }));

    const modifiedEntry = result.plan.entries.find((entry) => entry.rel === modifiedRel);
    assert.ok(modifiedEntry);
    assert.strictEqual(modifiedEntry.action, 'conflict-write');
    assert.strictEqual(classifyMergeConflict(modifiedEntry), 'modified');
    assert.strictEqual(modifiedEntry.repositoryHash, first.dumpHashes[modifiedRel]);
    assert.strictEqual(modifiedEntry.localHash, computeFileHash(path.join(projectDir, modifiedRel)));

    const localAddedEntry = result.plan.entries.find((entry) => entry.rel === localAddedRel);
    assert.ok(localAddedEntry);
    assert.strictEqual(localAddedEntry.action, 'conflict-delete');
    assert.strictEqual(classifyMergeConflict(localAddedEntry), 'added');

    const deletedEntry = result.plan.entries.find((entry) => entry.rel === deletedRel);
    assert.ok(deletedEntry);
    assert.strictEqual(deletedEntry.action, 'conflict-write');
    assert.strictEqual(classifyMergeConflict(deletedEntry), 'deleted');
    assert.strictEqual(deletedEntry.localHash, null);
    assert.strictEqual(deletedEntry.localStat, undefined);
    assert.strictEqual(deletedEntry.repositoryHash, first.dumpHashes[deletedRel]);

    const binaryEntry = result.plan.entries.find((entry) => entry.rel === binaryRel);
    assert.ok(binaryEntry);
    assert.strictEqual(binaryEntry.action, 'conflict-write');
    assert.strictEqual(classifyMergeConflict(binaryEntry), 'modified');
    assert.strictEqual(isTextMergeFile(binaryRel), false);
    assert.strictEqual(binaryEntry.repositoryHash, first.dumpHashes[binaryRel]);
    assert.strictEqual(binaryEntry.localHash, computeFileHash(path.join(projectDir, binaryRel)));
    assert.ok(binaryRel in result.localEntries);
    assert.strictEqual(result.localEntries[binaryRel].hash, computeFileHash(path.join(projectDir, binaryRel)));
    assert.strictEqual(result.localEntries[binaryRel].baselineHash, first.dumpHashes[binaryRel]);
    assert.ok(localAddedRel in result.localEntries);
    assert.strictEqual(deletedRel in result.localEntries, false);
    const currentFiles = expectedProject.filter((rel) => rel !== deletedRel).concat(localAddedRel).sort(byName);
    assert.deepStrictEqual(Object.keys(result.localEntries).sort(byName), currentFiles);
    assert.ok(supportedProject.length > 0 && unsupportedProject.length > 0);

    const expectedHits = expectedProject.length - 3;
    assert.strictEqual(result.metrics.statIndexHits, expectedHits);
    assert.strictEqual(result.metrics.statIndexMisses, 3);
    assert.strictEqual(result.metrics.hashedProjectFiles, 3);
    assert.strictEqual(result.metrics.hashedDumpFiles, rootDumpFiles(expectedDump).length);
    assert.strictEqual(result.metrics.skippedUnchangedDumpFiles, expectedDump.length - rootDumpFiles(expectedDump).length);
    assert.deepStrictEqual(result.dumpHashes, first.dumpHashes);
  });

  test('неподдерживаемые файлы: baselineHash из statIndex, fallback старого индекса и keep-local', async function () {
    this.timeout(15000);
    const projectDir = copyFixture(EXAMPLE_2_21_CF, 'v8-full-unsupported-project-');
    const dumpDir = copyFixture(EXAMPLE_2_21_CF, 'v8-full-unsupported-dump-');
    const target = cfTarget(projectDir);
    const nowMs = Date.now() + 3_600_000;
    const relHelp = 'Catalogs/Валюты/Ext/Help/ru.html';
    const expectedProject = withoutDumpInfo(listTreeFiles(projectDir));
    const expectedDump = withoutDumpInfo(listTreeFiles(dumpDir));
    assert.strictEqual(isSupportedConfigFile(relHelp), false);

    const first = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs));
    const scopeKey = buildScopeKey('cf', projectDir, '');
    const supportedBase: Record<string, string> = {};
    for (const [rel, hash] of Object.entries(first.dumpHashes)) {
      if (isSupportedConfigFile(rel)) {
        supportedBase[rel] = hash;
      }
    }
    const withBaselineEntries = Object.fromEntries(Object.entries(first.localEntries).map(([rel, known]) => [
      rel,
      isSupportedConfigFile(rel) ? known : { ...known, baselineHash: first.dumpHashes[rel] },
    ]));
    const explicitIndex = createFileStatIndexFromKnown(scopeKey, withBaselineEntries, nowMs);
    const rootFiles = rootDumpFiles(expectedDump);

    const warm = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs, {
      baseHashes: supportedBase,
      statIndex: explicitIndex,
    }));
    assert.strictEqual(warm.metrics.hashedProjectFiles, 0);
    assert.strictEqual(warm.metrics.statIndexHits, expectedProject.length);
    assert.strictEqual(warm.metrics.hashedDumpFiles, rootFiles.length, 'неподдерживаемый файл неизменённой единицы не хешируется');
    assert.strictEqual(warm.metrics.skippedUnchangedDumpFiles, expectedDump.length - rootFiles.length);
    assert.ok(warm.plan.entries.every((entry) => entry.action === 'noop'));

    const legacyEntries = Object.fromEntries(Object.entries(first.localEntries).map(([rel, known]) => [
      rel,
      isSupportedConfigFile(rel) ? known : { hash: known.hash, stat: known.stat },
    ]));
    const legacyIndex = createFileStatIndexFromKnown(scopeKey, legacyEntries, nowMs);
    const fallback = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs, {
      baseHashes: supportedBase,
      statIndex: legacyIndex,
    }));
    assert.strictEqual(fallback.metrics.hashedProjectFiles, 0);
    assert.strictEqual(fallback.metrics.hashedDumpFiles, rootFiles.length + 1, 'локальный хеш старого индекса не считается baseline');
    assert.strictEqual(fallback.metrics.skippedUnchangedDumpFiles, expectedDump.length - rootFiles.length - 1);

    const fromBase = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs, {
      baseHashes: first.dumpHashes,
      statIndex: legacyIndex,
    }));
    assert.strictEqual(fromBase.metrics.hashedDumpFiles, rootFiles.length, 'baseline неподдерживаемого файла берётся из baseHashes');

    const fromSnapshot = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs, {
      baseHashes: supportedBase,
      snapshotHashes: { [relHelp]: first.dumpHashes[relHelp] },
      statIndex: legacyIndex,
    }));
    assert.strictEqual(fromSnapshot.metrics.hashedDumpFiles, rootFiles.length, 'baseline неподдерживаемого файла берётся из снимка');

    const withoutUnsupported: FileStatIndex = {
      schemaVersion: explicitIndex.schemaVersion,
      scopeKey,
      files: Object.fromEntries(Object.entries(explicitIndex.files).filter(([rel]) => rel !== relHelp)),
    };
    const noBaseline = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs, {
      baseHashes: supportedBase,
      statIndex: withoutUnsupported,
    }));
    assert.strictEqual(noBaseline.metrics.hashedDumpFiles, rootFiles.length + 1, 'без baseline неподдерживаемый файл хешируется');
    assert.strictEqual(noBaseline.metrics.skippedUnchangedDumpFiles, expectedDump.length - rootFiles.length - 1);

    fs.appendFileSync(path.join(projectDir, relHelp), '\n<!-- локальная правка -->', 'utf-8');
    fs.appendFileSync(path.join(dumpDir, relHelp), '\n<!-- версия хранилища -->', 'utf-8');
    bumpDumpInfoVersion(path.join(dumpDir, CONFIG_DUMP_INFO_FILE), 'Catalog.Валюты', 'unsupported-keep-local');
    const localHash = computeFileHash(path.join(projectDir, relHelp));
    const dumpHash = computeFileHash(path.join(dumpDir, relHelp));

    const conflict = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs, {
      baseHashes: supportedBase,
      statIndex: explicitIndex,
    }));
    const conflictEntry = conflict.plan.entries.find((entry) => entry.rel === relHelp);
    assert.ok(conflictEntry);
    assert.strictEqual(conflictEntry.action, 'conflict-write');
    assert.strictEqual(conflictEntry.localHash, localHash);
    assert.strictEqual(conflictEntry.repositoryHash, dumpHash);
    assert.strictEqual(conflictEntry.baseHash, first.dumpHashes[relHelp]);

    const keptLocalEntries = Object.fromEntries(Object.entries(conflict.localEntries).map(([rel, known]) => [
      rel,
      rel === relHelp ? { ...known, baselineHash: dumpHash } : known,
    ]));
    const keptIndex = createFileStatIndexFromKnown(scopeKey, keptLocalEntries, nowMs);
    const next = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs, {
      baseHashes: supportedBase,
      statIndex: keptIndex,
    }));
    const nextEntry = next.plan.entries.find((entry) => entry.rel === relHelp);
    assert.ok(nextEntry);
    assert.strictEqual(nextEntry.action, 'conflict-write', 'keep-local сохраняет baseline и конфликт на следующем обновлении');
    assert.strictEqual(nextEntry.baseHash, dumpHash);
    assert.strictEqual(nextEntry.localHash, localHash);
    assert.strictEqual(nextEntry.repositoryHash, dumpHash);
  });

  test('неподдерживаемые файлы: добавление, удаление и молчаливые write/delete', async function () {
    this.timeout(15000);
    const projectDir = copyFixture(EXAMPLE_2_21_CF, 'v8-full-unsupported-change-project-');
    const dumpDir = copyFixture(EXAMPLE_2_21_CF, 'v8-full-unsupported-change-dump-');
    const target = cfTarget(projectDir);
    const nowMs = Date.now() + 3_600_000;
    const relHelp = 'Catalogs/Валюты/Ext/Help/ru.html';
    const relAdded = 'Catalogs/Валюты/Ext/Help/local.html';

    const first = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs));
    const scopeKey = buildScopeKey('cf', projectDir, '');
    const baselineEntries = Object.fromEntries(Object.entries(first.localEntries).map(([rel, known]) => [
      rel,
      isSupportedConfigFile(rel) ? known : { ...known, baselineHash: first.dumpHashes[rel] },
    ]));
    const statIndex = createFileStatIndexFromKnown(scopeKey, baselineEntries, nowMs);
    const supportedBase: Record<string, string> = {};
    for (const [rel, hash] of Object.entries(first.dumpHashes)) {
      if (isSupportedConfigFile(rel)) {
        supportedBase[rel] = hash;
      }
    }

    fs.writeFileSync(path.join(projectDir, relAdded), '<html>локальный</html>', 'utf-8');
    fs.rmSync(path.join(projectDir, relHelp));
    const localChanges = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs, {
      baseHashes: supportedBase,
      statIndex,
    }));
    const addedEntry = localChanges.plan.entries.find((entry) => entry.rel === relAdded);
    assert.ok(addedEntry);
    assert.strictEqual(addedEntry.action, 'conflict-delete');
    assert.strictEqual(classifyMergeConflict(addedEntry), 'added');
    assert.strictEqual(addedEntry.baseHash, null);
    assert.strictEqual(addedEntry.repositoryHash, null);
    const deletedEntry = localChanges.plan.entries.find((entry) => entry.rel === relHelp);
    assert.ok(deletedEntry);
    assert.strictEqual(deletedEntry.action, 'conflict-write');
    assert.strictEqual(classifyMergeConflict(deletedEntry), 'deleted');
    assert.strictEqual(deletedEntry.localHash, null);
    assert.strictEqual(deletedEntry.baseHash, first.dumpHashes[relHelp]);

    const cleanProject = copyFixture(EXAMPLE_2_21_CF, 'v8-full-unsupported-silent-project-');
    const cleanDump = copyFixture(EXAMPLE_2_21_CF, 'v8-full-unsupported-silent-dump-');
    const cleanTarget = cfTarget(cleanProject);
    const cleanFirst = await planRepositoryFullUpdate(optionsFor(cleanTarget, cleanProject, cleanDump, nowMs));
    const cleanKey = buildScopeKey('cf', cleanProject, '');
    const cleanEntries = Object.fromEntries(Object.entries(cleanFirst.localEntries).map(([rel, known]) => [
      rel,
      isSupportedConfigFile(rel) ? known : { ...known, baselineHash: cleanFirst.dumpHashes[rel] },
    ]));
    const cleanIndex = createFileStatIndexFromKnown(cleanKey, cleanEntries, nowMs);
    const cleanBase: Record<string, string> = {};
    for (const [rel, hash] of Object.entries(cleanFirst.dumpHashes)) {
      if (isSupportedConfigFile(rel)) {
        cleanBase[rel] = hash;
      }
    }
    fs.appendFileSync(path.join(cleanDump, relHelp), '\n<!-- новая версия -->', 'utf-8');
    bumpDumpInfoVersion(path.join(cleanDump, CONFIG_DUMP_INFO_FILE), 'Catalog.Валюты', 'unsupported-silent');
    const silentWrite = await planRepositoryFullUpdate(optionsFor(cleanTarget, cleanProject, cleanDump, nowMs, {
      baseHashes: cleanBase,
      statIndex: cleanIndex,
    }));
    const writeEntry = silentWrite.plan.entries.find((entry) => entry.rel === relHelp);
    assert.ok(writeEntry);
    assert.strictEqual(writeEntry.action, 'write');
    assert.strictEqual(writeEntry.localHash, cleanFirst.dumpHashes[relHelp]);
    assert.strictEqual(writeEntry.repositoryHash, computeFileHash(path.join(cleanDump, relHelp)));

    const deleteProject = copyFixture(EXAMPLE_2_21_CF, 'v8-full-unsupported-delete-project-');
    const deleteDump = copyFixture(EXAMPLE_2_21_CF, 'v8-full-unsupported-delete-dump-');
    const deleteTarget = cfTarget(deleteProject);
    const deleteFirst = await planRepositoryFullUpdate(optionsFor(deleteTarget, deleteProject, deleteDump, nowMs));
    const deleteKey = buildScopeKey('cf', deleteProject, '');
    const deleteEntries = Object.fromEntries(Object.entries(deleteFirst.localEntries).map(([rel, known]) => [
      rel,
      isSupportedConfigFile(rel) ? known : { ...known, baselineHash: deleteFirst.dumpHashes[rel] },
    ]));
    const deleteIndex = createFileStatIndexFromKnown(deleteKey, deleteEntries, nowMs);
    const deleteBase: Record<string, string> = {};
    for (const [rel, hash] of Object.entries(deleteFirst.dumpHashes)) {
      if (isSupportedConfigFile(rel)) {
        deleteBase[rel] = hash;
      }
    }
    fs.rmSync(path.join(deleteDump, relHelp));
    const silentDelete = await planRepositoryFullUpdate(optionsFor(deleteTarget, deleteProject, deleteDump, nowMs, {
      baseHashes: deleteBase,
      statIndex: deleteIndex,
    }));
    const deleteEntry = silentDelete.plan.entries.find((entry) => entry.rel === relHelp);
    assert.ok(deleteEntry);
    assert.strictEqual(deleteEntry.action, 'delete');
    assert.strictEqual(deleteEntry.repositoryHash, null);
    assert.strictEqual(deleteEntry.baseHash, deleteFirst.dumpHashes[relHelp]);
  });

  test('tombstone неподдерживаемого файла сохраняет baseline в localEntries и даёт конфликт удаления', async function () {
    this.timeout(15000);
    const projectDir = copyFixture(EXAMPLE_2_21_CF, 'v8-full-tombstone-project-');
    const dumpDir = copyFixture(EXAMPLE_2_21_CF, 'v8-full-tombstone-dump-');
    const target = cfTarget(projectDir);
    const nowMs = Date.now() + 3_600_000;
    const relDeleted = 'Catalogs/Валюты/Ext/Help/ru.html';
    const relPresent = 'Ext/ParentConfigurations.bin';
    const relAbsent = 'Catalogs/Нет/Ext/Help/gone.html';
    const relConverted = 'Catalogs/Нет/Ext/Help/converted.html';
    const relLegacyAbsent = 'Catalogs/Нет/Ext/Help/legacy.html';

    const first = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs));
    const scopeKey = buildScopeKey('cf', projectDir, '');
    const tombstone = (baselineHash: string) => ({
      size: 0, mtimeMs: 0, ctimeMs: 0, hash: '', baselineHash, deleted: true as const,
    });
    const relSupportedAbsent = 'Catalogs/Отсутствует.xml';
    const statIndex: FileStatIndex = {
      schemaVersion: 1,
      scopeKey,
      files: {
        [relDeleted]: tombstone(first.dumpHashes[relDeleted]),
        [relAbsent]: tombstone(first.dumpHashes[relDeleted]),
        [relConverted]: {
          size: 5, mtimeMs: 5, ctimeMs: 5, hash: 'local-converted', baselineHash: first.dumpHashes[relDeleted],
        },
        [relPresent]: tombstone(first.dumpHashes[relPresent]),
        [relSupportedAbsent]: tombstone('поддерживаемый-tombstone-игнорируется'),
        [relLegacyAbsent]: { size: 0, mtimeMs: 0, ctimeMs: 0, hash: 'old-local-hash' },
      },
    };
    fs.rmSync(path.join(projectDir, relDeleted));

    const result = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs, {
      baseHashes: first.dumpHashes,
      statIndex,
    }));

    const deletedEntry = result.plan.entries.find((entry) => entry.rel === relDeleted);
    assert.ok(deletedEntry);
    assert.strictEqual(deletedEntry.action, 'conflict-write');
    assert.strictEqual(classifyMergeConflict(deletedEntry), 'deleted');
    assert.strictEqual(deletedEntry.localHash, null);
    assert.strictEqual(deletedEntry.baseHash, first.dumpHashes[relDeleted]);
    assert.deepStrictEqual(result.localEntries[relDeleted], {
      hash: '',
      stat: { size: 0, mtimeMs: 0, ctimeMs: 0 },
      baselineHash: first.dumpHashes[relDeleted],
      deleted: true,
    });
    assert.deepStrictEqual(result.localEntries[relAbsent], {
      hash: '',
      stat: { size: 0, mtimeMs: 0, ctimeMs: 0 },
      baselineHash: first.dumpHashes[relDeleted],
      deleted: true,
    });
    assert.deepStrictEqual(result.localEntries[relConverted], {
      hash: '',
      stat: { size: 0, mtimeMs: 0, ctimeMs: 0 },
      baselineHash: first.dumpHashes[relDeleted],
      deleted: true,
    });
    assert.strictEqual(result.localEntries[relSupportedAbsent], undefined, 'tombstone поддерживаемого пути не сохраняется');
    assert.strictEqual(result.localEntries[relLegacyAbsent], undefined, 'запись без baselineHash не сохраняется');
    assert.strictEqual(result.localEntries[relPresent].deleted, undefined, 'локальный файл заменяет tombstone');
    assert.strictEqual(result.localEntries[relPresent].baselineHash, first.dumpHashes[relPresent]);
  });
});

suite('RepositoryFullUpdatePlan — расширение EVOLC и тёплый stat-индекс', () => {
  const roots: string[] = [];
  teardown(() => { roots.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })); });

  function copyFixture(source: string, prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    roots.push(dir);
    fs.cpSync(source, dir, { recursive: true });
    return dir;
  }

  test('тёплый stat-индекс + неизменённый ConfigDumpInfo: 0 прочитанных файлов проекта, единицы выгрузки пропущены', async () => {
    const projectDir = copyFixture(EXAMPLE_EVOLC, 'v8-full-warm-project-');
    const dumpDir = copyFixture(EXAMPLE_EVOLC, 'v8-full-warm-dump-');
    const target = evolcTarget(projectDir);
    const nowMs = Date.now() + 3_600_000;
    const expectedProject = withoutDumpInfo(listTreeFiles(projectDir));
    const expectedDump = withoutDumpInfo(listTreeFiles(dumpDir));
    const unsupportedProject = expectedProject.filter((rel) => !isSupportedConfigFile(rel));
    assert.strictEqual(unsupportedProject.length, 0, 'EVOLC состоит только из поддерживаемых файлов');

    const first = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs));
    const scopeKey = buildScopeKey('cfe', projectDir, 'EVOLC');
    const statIndex = createFileStatIndexFromKnown(scopeKey, first.localEntries, nowMs);
    assert.strictEqual(Object.keys(statIndex.files).length, expectedProject.length);

    const rootFiles = rootDumpFiles(expectedDump);
    const second = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs, {
      baseHashes: first.dumpHashes,
      statIndex,
    }));

    assert.strictEqual(second.metrics.hashedProjectFiles, 0);
    assert.strictEqual(second.metrics.statIndexHits, expectedProject.length);
    assert.strictEqual(second.metrics.statIndexMisses, 0);
    assert.strictEqual(second.metrics.skippedUnchangedDumpFiles, expectedDump.length - rootFiles.length);
    assert.strictEqual(second.metrics.hashedDumpFiles, rootFiles.length);
    assert.ok(second.metrics.skippedUnchangedDumpFiles > 0);
    assert.deepStrictEqual(second.dumpHashes, first.dumpHashes);
    assert.ok(second.plan.entries.every((entry) => entry.action === 'noop'));
    assert.strictEqual(second.hasReliableBaseline, true);
    assert.strictEqual(second.configDumpInfoChanged, false);

    const partialBase: Record<string, string> = { ...first.dumpHashes };
    const droppedRel = expectedDump.find((rel) => !rootFiles.includes(rel));
    assert.ok(droppedRel);
    Reflect.deleteProperty(partialBase, droppedRel);
    const third = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs, {
      baseHashes: partialBase,
      statIndex,
    }));
    assert.strictEqual(third.metrics.skippedUnchangedDumpFiles, second.metrics.skippedUnchangedDumpFiles - 1);
    assert.strictEqual(third.metrics.hashedDumpFiles, rootFiles.length + 1);
    const droppedEntry = third.plan.entries.find((entry) => entry.rel === droppedRel);
    assert.ok(droppedEntry);
    assert.strictEqual(droppedEntry.baseHash, null);
    assert.strictEqual(droppedEntry.repositoryHash, computeFileHash(path.join(dumpDir, droppedRel)));
    assert.strictEqual(droppedEntry.action, 'noop');

    const snapshotBaseline = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs, {
      baseHashes: {},
      snapshotHashes: first.dumpHashes,
      statIndex,
    }));
    assert.strictEqual(snapshotBaseline.hasReliableBaseline, true);
    assert.strictEqual(snapshotBaseline.metrics.skippedUnchangedDumpFiles, second.metrics.skippedUnchangedDumpFiles);
    assert.strictEqual(snapshotBaseline.metrics.hashedDumpFiles, rootFiles.length);
    const snapshotEntry = snapshotBaseline.plan.entries.find((entry) => entry.rel === expectedProject[0]);
    assert.ok(snapshotEntry);
    assert.strictEqual(snapshotEntry.baseHash, snapshotBaseline.dumpHashes[expectedProject[0]]);
  });

  test('racy stat-индекс: совпадающие записи не переиспользуются, createFileStatIndexFromKnown их отбрасывает', async () => {
    const projectDir = copyFixture(EXAMPLE_EVOLC, 'v8-full-racy-project-');
    const dumpDir = copyFixture(EXAMPLE_EVOLC, 'v8-full-racy-dump-');
    const target = evolcTarget(projectDir);
    const nowMs = Date.now() + 3_600_000;
    const expectedProject = withoutDumpInfo(listTreeFiles(projectDir));

    const first = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs));
    const scopeKey = buildScopeKey('cfe', projectDir, 'EVOLC');
    const statIndex = createFileStatIndexFromKnown(scopeKey, first.localEntries, nowMs);
    const stampMaxes = expectedProject.map((rel) => {
      const stat = fs.statSync(path.join(projectDir, rel));
      return Math.max(stat.mtimeMs, stat.ctimeMs);
    });
    const racyNow = Math.min(...stampMaxes) + FILE_STAT_RACY_WINDOW_MS - 1;

    const racy = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, racyNow, {
      baseHashes: first.dumpHashes,
      statIndex,
    }));

    assert.strictEqual(racy.metrics.statIndexHits, 0);
    assert.strictEqual(racy.metrics.statIndexMisses, expectedProject.length);
    assert.strictEqual(racy.metrics.hashedProjectFiles, expectedProject.length);
    assert.strictEqual(Object.keys(racy.localEntries).length, expectedProject.length);
    assert.deepStrictEqual(createFileStatIndexFromKnown(scopeKey, racy.localEntries, racyNow).files, {});
  });
});

suite('RepositoryFullUpdatePlan — отсутствующий/битый ConfigDumpInfo и 2.20 CF', () => {
  const roots: string[] = [];
  teardown(() => { roots.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })); });

  function copyFixture(source: string, prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    roots.push(dir);
    fs.cpSync(source, dir, { recursive: true });
    return dir;
  }

  test('отсутствует ConfigDumpInfo в выгрузке — полный fallback хеширования, источник null, changed=true', async () => {
    const projectDir = copyFixture(EXAMPLE_EVOLC, 'v8-full-nodumpinfo-project-');
    const dumpDir = copyFixture(EXAMPLE_EVOLC, 'v8-full-nodumpinfo-dump-');
    const target = evolcTarget(projectDir);
    const nowMs = Date.now() + 3_600_000;
    const first = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs));
    const scopeKey = buildScopeKey('cfe', projectDir, 'EVOLC');
    const statIndex = createFileStatIndexFromKnown(scopeKey, first.localEntries, nowMs);
    fs.rmSync(path.join(dumpDir, CONFIG_DUMP_INFO_FILE));
    const expectedDump = withoutDumpInfo(listTreeFiles(dumpDir));

    const second = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs, {
      baseHashes: first.dumpHashes,
      statIndex,
    }));

    assert.strictEqual(second.hasReliableBaseline, true);
    assert.strictEqual(second.metrics.hashedProjectFiles, 0);
    assert.strictEqual(second.metrics.hashedDumpFiles, expectedDump.length);
    assert.strictEqual(second.metrics.skippedUnchangedDumpFiles, 0);
    assert.strictEqual(second.configDumpInfoSource, null);
    assert.strictEqual(second.configDumpInfoChanged, true);
    assert.ok(second.plan.entries.every((entry) => entry.action === 'noop'));
  });

  test('отсутствует проектный ConfigDumpInfo и оба отсутствуют — без падения, fallback хеширования', async () => {
    const projectDir = copyFixture(EXAMPLE_EVOLC, 'v8-full-noprojinfo-project-');
    const dumpDir = copyFixture(EXAMPLE_EVOLC, 'v8-full-noprojinfo-dump-');
    const target = evolcTarget(projectDir);
    const nowMs = Date.now() + 3_600_000;
    const first = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs));
    const scopeKey = buildScopeKey('cfe', projectDir, 'EVOLC');
    const statIndex = createFileStatIndexFromKnown(scopeKey, first.localEntries, nowMs);
    const expectedDump = withoutDumpInfo(listTreeFiles(dumpDir));
    fs.rmSync(path.join(projectDir, CONFIG_DUMP_INFO_FILE));

    const second = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs, {
      baseHashes: first.dumpHashes,
      statIndex,
    }));
    assert.strictEqual(second.metrics.hashedDumpFiles, expectedDump.length);
    assert.strictEqual(second.metrics.skippedUnchangedDumpFiles, 0);
    assert.strictEqual(second.configDumpInfoSource, path.join(dumpDir, CONFIG_DUMP_INFO_FILE));
    assert.strictEqual(second.configDumpInfoChanged, true);

    fs.rmSync(path.join(dumpDir, CONFIG_DUMP_INFO_FILE));
    const third = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs, {
      baseHashes: first.dumpHashes,
      statIndex,
    }));
    assert.strictEqual(third.metrics.hashedDumpFiles, expectedDump.length);
    assert.strictEqual(third.metrics.skippedUnchangedDumpFiles, 0);
    assert.strictEqual(third.configDumpInfoSource, null);
    assert.strictEqual(third.configDumpInfoChanged, false);
  });

  test('битый проектный ConfigDumpInfo (каталог) и мусорный выгрузочный — консервативный fallback', async () => {
    const projectDir = copyFixture(EXAMPLE_EVOLC, 'v8-full-brokenproj-project-');
    const dumpDir = copyFixture(EXAMPLE_EVOLC, 'v8-full-brokenproj-dump-');
    const target = evolcTarget(projectDir);
    const nowMs = Date.now() + 3_600_000;
    const first = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs));
    const scopeKey = buildScopeKey('cfe', projectDir, 'EVOLC');
    const statIndex = createFileStatIndexFromKnown(scopeKey, first.localEntries, nowMs);
    const expectedDump = withoutDumpInfo(listTreeFiles(dumpDir));
    const projectInfoPath = path.join(projectDir, CONFIG_DUMP_INFO_FILE);
    fs.rmSync(projectInfoPath);
    fs.mkdirSync(projectInfoPath);

    const second = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs, {
      baseHashes: first.dumpHashes,
      statIndex,
    }));
    assert.strictEqual(second.metrics.hashedDumpFiles, expectedDump.length);
    assert.strictEqual(second.metrics.skippedUnchangedDumpFiles, 0);
    assert.strictEqual(second.configDumpInfoSource, path.join(dumpDir, CONFIG_DUMP_INFO_FILE));
    assert.strictEqual(second.configDumpInfoChanged, true);

    fs.rmSync(projectInfoPath, { recursive: true, force: true });
    fs.writeFileSync(projectInfoPath, 'мусор вместо xml', 'utf-8');
    const garbageProjectInfo = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs, {
      baseHashes: first.dumpHashes,
      statIndex,
    }));
    assert.strictEqual(garbageProjectInfo.metrics.hashedDumpFiles, expectedDump.length);
    assert.strictEqual(garbageProjectInfo.metrics.skippedUnchangedDumpFiles, 0);
    assert.strictEqual(garbageProjectInfo.configDumpInfoSource, path.join(dumpDir, CONFIG_DUMP_INFO_FILE));
    assert.strictEqual(garbageProjectInfo.configDumpInfoChanged, true);

    const garbageProjectDir = copyFixture(EXAMPLE_EVOLC, 'v8-full-garbage-project-');
    const garbageDumpDir = copyFixture(EXAMPLE_EVOLC, 'v8-full-garbage-dump-');
    const garbageTarget = evolcTarget(garbageProjectDir);
    fs.writeFileSync(path.join(garbageDumpDir, CONFIG_DUMP_INFO_FILE), 'это не xml', 'utf-8');
    const garbage = await planRepositoryFullUpdate(optionsFor(garbageTarget, garbageProjectDir, garbageDumpDir, nowMs));
    assert.strictEqual(garbage.configDumpInfoSource, path.join(garbageDumpDir, CONFIG_DUMP_INFO_FILE));
    assert.strictEqual(garbage.configDumpInfoChanged, true);
    assert.strictEqual(garbage.metrics.hashedDumpFiles, expectedDump.length);
    assert.strictEqual(garbage.metrics.skippedUnchangedDumpFiles, 0);
  });

  test('example/2.20/src/cf: отсутствует ConfigDumpInfo в выгрузке — все файлы хешируются, план строится', async () => {
    const projectDir = copyFixture(EXAMPLE_2_20_CF, 'v8-full-220-project-');
    const dumpDir = copyFixture(EXAMPLE_2_20_CF, 'v8-full-220-dump-');
    const target = cfTarget(projectDir);
    const nowMs = Date.now() + 3_600_000;
    fs.rmSync(path.join(dumpDir, CONFIG_DUMP_INFO_FILE));
    const expectedProject = withoutDumpInfo(listTreeFiles(projectDir));
    const expectedDump = withoutDumpInfo(listTreeFiles(dumpDir));

    const result = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs));

    assert.strictEqual(result.metrics.walkedProjectFiles, expectedProject.length);
    assert.strictEqual(result.metrics.walkedDumpFiles, expectedDump.length);
    assert.strictEqual(result.metrics.hashedProjectFiles, expectedProject.length);
    assert.strictEqual(result.metrics.hashedDumpFiles, expectedDump.length);
    assert.strictEqual(result.metrics.skippedUnchangedDumpFiles, 0);
    assert.strictEqual(result.metrics.statIndexHits, 0);
    assert.strictEqual(result.metrics.statIndexMisses, expectedProject.length);
    assert.strictEqual(result.configDumpInfoSource, null);
    assert.strictEqual(result.configDumpInfoChanged, true);
    assert.strictEqual(result.hasReliableBaseline, false);
    assert.ok(result.plan.entries.every((entry) => entry.action === 'noop'));
    assert.deepStrictEqual(Object.keys(result.dumpHashes).sort(byName), expectedDump);
    assert.deepStrictEqual(Object.keys(result.localEntries).sort(byName), expectedProject.slice().sort(byName));
  });
});

suite('RepositoryFullUpdatePlan — раскладки XML, ошибки и границы', () => {
  const roots: string[] = [];
  teardown(() => { roots.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })); });

  function newDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    roots.push(dir);
    return dir;
  }

  test('dumpRelByProjectRel: глубокая раскладка выгрузки ↔ плоская проекта, пропуск единицы и конфликт', async () => {
    const projectDir = newDir('v8-full-layout-project-');
    const dumpDir = newDir('v8-full-layout-dump-');
    const configUuid = fixtureUuid('layout-config');
    const objectUuid = fixtureUuid('layout-object');
    writeConfigurationXml(projectDir, configUuid);
    writeConfigurationXml(dumpDir, configUuid);
    const projectXmlPath = writeObjectXml(projectDir, 'Catalogs', 'Тест', 'Catalog', objectUuid, 'flat');
    const dumpXmlPath = writeObjectXml(dumpDir, 'Catalogs', 'Тест', 'Catalog', objectUuid, 'deep');
    const projectModule = writeBslFile(path.join(projectDir, 'Catalogs', 'Тест', 'Ext', 'ObjectModule.bsl'), '// модуль');
    const dumpModule = writeBslFile(path.join(dumpDir, 'Catalogs', 'Тест', 'Ext', 'ObjectModule.bsl'), '// модуль');
    const projectUnknown = writeBslFile(path.join(projectDir, 'Unknown', 'Файл.txt'), 'неизвестная папка');
    const dumpUnknown = writeBslFile(path.join(dumpDir, 'Unknown', 'Файл.txt'), 'неизвестная папка');
    const projectNoXml = writeBslFile(path.join(projectDir, 'Catalogs', 'БезXml', 'Ext', 'Module.bsl'), '// без xml');
    const dumpNoXml = writeBslFile(path.join(dumpDir, 'Catalogs', 'БезXml', 'Ext', 'Module.bsl'), '// без xml');
    const dumpInfo = syntheticDumpInfo([
      ['Catalog.Тест', 'v1'],
      ['Catalog.Тест.ObjectModule', 'v1'],
      ['Unknown.Объект', 'v1'],
    ]);
    fs.writeFileSync(path.join(projectDir, CONFIG_DUMP_INFO_FILE), dumpInfo, 'utf-8');
    fs.writeFileSync(path.join(dumpDir, CONFIG_DUMP_INFO_FILE), dumpInfo, 'utf-8');
    const target = cfTarget(projectDir);
    const nowMs = Date.now() + 3_600_000;
    const baseHashes: Record<string, string> = {
      'Configuration.xml': computeFileHash(path.join(projectDir, 'Configuration.xml')),
      'Catalogs/Тест.xml': computeFileHash(projectXmlPath),
      'Catalogs/Тест/Ext/ObjectModule.bsl': computeFileHash(projectModule),
    };

    const result = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs, { baseHashes }));

    assert.strictEqual(result.dumpRelByProjectRel['Catalogs/Тест.xml'], 'Catalogs/Тест/Тест.xml');
    assert.strictEqual(result.dumpRelByProjectRel['Catalogs/Тест/Ext/ObjectModule.bsl'], 'Catalogs/Тест/Ext/ObjectModule.bsl');
    assert.strictEqual(result.dumpRelByProjectRel['Unknown/Файл.txt'], 'Unknown/Файл.txt');
    assert.strictEqual(result.dumpRelByProjectRel['Catalogs/БезXml/Ext/Module.bsl'], 'Catalogs/БезXml/Ext/Module.bsl');

    const xmlEntry = result.plan.entries.find((entry) => entry.rel === 'Catalogs/Тест.xml');
    assert.ok(xmlEntry);
    assert.strictEqual(xmlEntry.dumpRel, 'Catalogs/Тест/Тест.xml');
    assert.strictEqual(xmlEntry.action, 'noop');
    assert.strictEqual(xmlEntry.repositoryHash, baseHashes['Catalogs/Тест.xml']);
    assert.strictEqual(xmlEntry.localHash, baseHashes['Catalogs/Тест.xml']);
    assert.strictEqual(result.dumpHashes['Catalogs/Тест/Тест.xml'], computeFileHash(dumpXmlPath));
    assert.strictEqual('Catalogs/Тест.xml' in result.dumpHashes, false);
    assert.strictEqual(result.metrics.skippedUnchangedDumpFiles, 2);
    assert.strictEqual(result.metrics.hashedDumpFiles, 3);
    assert.strictEqual(result.dumpHashes['Unknown/Файл.txt'], computeFileHash(dumpUnknown));
    assert.strictEqual(result.dumpHashes['Catalogs/БезXml/Ext/Module.bsl'], computeFileHash(dumpNoXml));
    assert.strictEqual(result.dumpHashes['Catalogs/Тест/Ext/ObjectModule.bsl'], computeFileHash(dumpModule));
    assert.strictEqual(result.localEntries['Unknown/Файл.txt'].hash, computeFileHash(projectUnknown));
    assert.strictEqual(result.localEntries['Catalogs/БезXml/Ext/Module.bsl'].hash, computeFileHash(projectNoXml));
    assert.strictEqual(result.localEntries['Catalogs/Тест/Ext/ObjectModule.bsl'].hash, computeFileHash(projectModule));
    assert.strictEqual(result.localEntries['Configuration.xml'].hash, computeFileHash(path.join(projectDir, 'Configuration.xml')));
    assert.ok(projectUnknown && projectNoXml);

    fs.appendFileSync(projectXmlPath, '\n<!-- локальная правка -->', 'utf-8');
    const conflict = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs, { baseHashes }));
    const conflictEntry = conflict.plan.entries.find((entry) => entry.rel === 'Catalogs/Тест.xml');
    assert.ok(conflictEntry);
    assert.strictEqual(conflictEntry.dumpRel, 'Catalogs/Тест/Тест.xml');
    assert.strictEqual(conflictEntry.action, 'conflict-write');
    assert.strictEqual(classifyMergeConflict(conflictEntry), 'modified');
    assert.strictEqual(conflictEntry.repositoryHash, baseHashes['Catalogs/Тест.xml']);
    assert.strictEqual(conflictEntry.localHash, computeFileHash(projectXmlPath));
  });

  test('ошибки выгрузки: отсутствующий каталог, файл вместо каталога, пустой каталог', async () => {
    const projectDir = newDir('v8-full-error-project-');
    const parent = newDir('v8-full-error-parent-');
    const missingDump = path.join(parent, 'нет-выгрузки');
    const target = cfTarget(projectDir);
    const nowMs = Date.now() + 3_600_000;

    await assert.rejects(
      planRepositoryFullUpdate(optionsFor(target, projectDir, missingDump, nowMs)),
      /выгрузк/i
    );

    const fileDump = path.join(parent, 'выгрузка-файл');
    fs.writeFileSync(fileDump, 'не каталог', 'utf-8');
    await assert.rejects(
      planRepositoryFullUpdate(optionsFor(target, projectDir, fileDump, nowMs)),
      /выгрузк/i
    );

    const emptyDump = newDir('v8-full-error-empty-');
    await assert.rejects(
      planRepositoryFullUpdate(optionsFor(target, projectDir, emptyDump, nowMs)),
      /пуст/i
    );
  });

  test('отсутствующий каталог проекта считается пустым: новые файлы выгрузки идут на write', async () => {
    const parent = newDir('v8-full-missing-project-parent-');
    const projectDir = path.join(parent, 'нет-проекта');
    const dumpDir = newDir('v8-full-missing-project-dump-');
    const configPath = writeConfigurationXml(dumpDir, fixtureUuid('missing-project-config'));
    const target = cfTarget(projectDir);
    const nowMs = Date.now() + 3_600_000;

    const result = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs));

    assert.strictEqual(result.metrics.walkedProjectFiles, 0);
    assert.strictEqual(result.metrics.hashedProjectFiles, 0);
    assert.strictEqual(result.metrics.statIndexMisses, 0);
    assert.strictEqual(result.metrics.walkedDumpFiles, 1);
    assert.strictEqual(result.metrics.hashedDumpFiles, 1);
    assert.strictEqual(result.plan.entries.length, 1);
    const entry = result.plan.entries[0];
    assert.strictEqual(entry.rel, 'Configuration.xml');
    assert.strictEqual(entry.action, 'write');
    assert.strictEqual(entry.localHash, null);
    assert.strictEqual(entry.baseHash, null);
    assert.strictEqual(entry.repositoryHash, computeFileHash(configPath));
    assert.strictEqual(entry.localStat, undefined);
    assert.strictEqual(result.configDumpInfoSource, null);
    assert.strictEqual(result.configDumpInfoChanged, false);
    assert.strictEqual(result.hasReliableBaseline, false);
  });
});

suite('RepositoryFullUpdatePlan — findConcurrentlyChangedEntries', () => {
  const roots: string[] = [];
  teardown(() => { roots.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })); });

  test('находит новые правки/удаления/появления и не читает файлы при совпадении stat вне racy-окна', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-full-find-project-'));
    roots.push(projectDir);
    fs.cpSync(EXAMPLE_EVOLC, projectDir, { recursive: true });
    const dumpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-full-find-dump-'));
    roots.push(dumpDir);
    fs.cpSync(EXAMPLE_EVOLC, dumpDir, { recursive: true });
    const target = evolcTarget(projectDir);
    const nowMs = Date.now() + 3_600_000;
    const allDump = withoutDumpInfo(listTreeFiles(dumpDir));
    const missingLocalRel = allDump.find((rel) => rel !== 'Configuration.xml' && rel.endsWith('.xml'));
    assert.ok(missingLocalRel);
    fs.rmSync(path.join(projectDir, missingLocalRel), { force: true });

    const planned = await planRepositoryFullUpdate(optionsFor(target, projectDir, dumpDir, nowMs));
    const missingEntry = planned.plan.entries.find((entry) => entry.rel === missingLocalRel);
    assert.ok(missingEntry);
    assert.strictEqual(missingEntry.localHash, null);
    assert.strictEqual(missingEntry.localStat, undefined);

    const unchangedFar = await findConcurrentlyChangedEntries(planned.plan, projectDir, () => nowMs);
    assert.deepStrictEqual(unchangedFar, []);

    const localStats = planned.plan.entries.flatMap((entry) => entry.localStat ? [Math.max(entry.localStat.mtimeMs, entry.localStat.ctimeMs)] : []);
    assert.ok(localStats.length > 0);
    const racyNow = Math.min(...localStats) + FILE_STAT_RACY_WINDOW_MS - 1;
    const unchangedRacy = await findConcurrentlyChangedEntries(planned.plan, projectDir, () => racyNow);
    assert.deepStrictEqual(unchangedRacy, []);

    const missingPath = path.join(projectDir, missingLocalRel);
    fs.mkdirSync(path.dirname(missingPath), { recursive: true });
    fs.writeFileSync(missingPath, '<локальное появление/>', 'utf-8');
    const appeared = await findConcurrentlyChangedEntries(planned.plan, projectDir, () => nowMs);
    assert.deepStrictEqual(appeared.map((entry) => entry.rel), [missingLocalRel]);

    const modifiedRel = planned.plan.entries.find(
      (entry) => entry.localHash !== null && entry.rel !== missingLocalRel && entry.rel.endsWith('.xml')
    )?.rel;
    assert.ok(modifiedRel);
    fs.appendFileSync(path.join(projectDir, modifiedRel), '\n<!-- новая правка -->', 'utf-8');
    const deletedRel = planned.plan.entries.find(
      (entry) => entry.localHash !== null && entry.rel !== missingLocalRel && entry.rel !== modifiedRel && entry.rel.endsWith('.bsl')
    )?.rel;
    assert.ok(deletedRel);
    fs.rmSync(path.join(projectDir, deletedRel), { force: true });

    const changed = await findConcurrentlyChangedEntries(planned.plan, projectDir, () => nowMs);
    assert.deepStrictEqual(changed.map((entry) => entry.rel).sort(byName), [deletedRel, missingLocalRel, modifiedRel].sort(byName));

    const stableEntry = planned.plan.entries.find(
      (entry) => entry.localHash !== null && entry.localStat !== undefined && entry.rel !== missingLocalRel && entry.rel !== modifiedRel && entry.rel !== deletedRel
    );
    assert.ok(stableEntry);
    const noStatEntry: MergePlanEntry = { ...stableEntry, localStat: undefined };
    const noStatPlan: MergePlan = { entries: [noStatEntry], conflicts: [], silent: [], skipped: [], hasConflicts: false };
    assert.deepStrictEqual(await findConcurrentlyChangedEntries(noStatPlan, projectDir, () => nowMs), []);
    fs.appendFileSync(path.join(projectDir, stableEntry.rel), '\n// правка файла без localStat', 'utf-8');
    const noStatChanged = await findConcurrentlyChangedEntries(noStatPlan, projectDir, () => nowMs);
    assert.deepStrictEqual(noStatChanged.map((entry) => entry.rel), [stableEntry.rel]);
  });

  test('сравнение snapshot/plan без localStat и пустой план', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-full-find-empty-'));
    roots.push(projectDir);
    const emptyPlan: MergePlan = { entries: [], conflicts: [], silent: [], skipped: [], hasConflicts: false };
    assert.deepStrictEqual(await findConcurrentlyChangedEntries(emptyPlan, projectDir, () => Date.now()), []);
  });
});
