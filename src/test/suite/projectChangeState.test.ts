import * as assert from 'assert';
import * as path from 'path';
import { mock } from 'node:test';
import type { ConfigEntry } from '../../domain/Configuration';
import type { ChangedConfiguration } from '../../infra/fs/ConfigurationChangeDetector';
import { ProjectChangeState, type ProjectChangeStateDeps } from '../../ui/workspace/ProjectChangeState';

class FakeTimers {
  now = 0;
  private nextId = 0;
  private readonly timers = new Map<number, { due: number; run: () => void }>();

  install(): void {
    mock.method(globalThis, 'setTimeout', (run: () => void, delay?: number) => {
      const id = ++this.nextId;
      this.timers.set(id, { due: this.now + (delay ?? 0), run });
      return id;
    });
    mock.method(globalThis, 'clearTimeout', (timer: unknown) => {
      if (typeof timer === 'number') {
        this.timers.delete(timer);
      }
    });
  }

  tick(ms: number): void {
    this.now += ms;
    for (const [id, timer] of [...this.timers]) {
      if (timer.due <= this.now) {
        this.timers.delete(id);
        timer.run();
      }
    }
  }

  pendingCount(): number {
    return this.timers.size;
  }

  takeLastRun(): (() => void) | undefined {
    const values = [...this.timers.values()];
    return values[values.length - 1]?.run;
  }
}

interface StateHarness {
  readonly state: ProjectChangeState;
  readonly calls: {
    refreshGitMetadata: number;
    refreshMetadataChanges: number;
    decorations: number;
    rescans: number;
    notifies: string[];
    opened: string[][];
    contexts: [string, unknown][];
    log: string[];
    detects: number;
  };
  entries: ConfigEntry[];
  detectResult: ChangedConfiguration[];
  setRefreshCache: (implementation: (filePaths: string[]) => boolean) => void;
  setDescribeName: (rootPath: string, name: string) => void;
}

function createHarness(options: Partial<ProjectChangeStateDeps> = {}): StateHarness {
  const entries: ConfigEntry[] = [
    { kind: 'cf', rootPath: path.join('root', 'src', 'cf') },
    { kind: 'cfe', rootPath: path.join('root', 'src', 'cfe', 'B') },
    { kind: 'cfe', rootPath: path.join('root', 'src', 'cfe', 'A') },
  ];
  const names = new Map<string, string>();
  const contexts: [string, unknown][] = [];
  const calls = {
    refreshGitMetadata: 0,
    refreshMetadataChanges: 0,
    decorations: 0,
    rescans: 0,
    notifies: [] as string[],
    opened: [] as string[][],
    contexts,
    log: [] as string[],
    detects: 0,
  };
  let refreshCache: (filePaths: string[]) => boolean = () => true;
  const detectResult: ChangedConfiguration[] = [];
  const state = new ProjectChangeState({
    treeProvider: {
      getEntries: () => entries,
      refresh: () => undefined,
      refreshCacheForFiles: (filePaths) => refreshCache(filePaths),
      refreshDecorations: () => { calls.decorations += 1; },
    },
    changeDetector: {
      detect: () => {
        calls.detects += 1;
        return detectResult;
      },
      describe: (entry, changedFilesCount) => ({
        kind: entry.kind,
        rootPath: entry.rootPath,
        name: names.get(entry.rootPath) ?? path.basename(entry.rootPath),
        changedFilesCount,
      }),
    },
    cleanWindow: {
      open: (rootPaths) => { calls.opened.push([...rootPaths]); },
      isOpenFor: () => false,
    },
    workingSetFilterController: {
      rescan: () => {
        calls.rescans += 1;
        return Promise.resolve();
      },
      notifyFileChanged: (filePath) => { calls.notifies.push(filePath); },
    },
    log: (line) => { calls.log.push(line); },
    setContext: (key, value) => { contexts.push([key, value]); },
    refreshGitMetadata: () => { calls.refreshGitMetadata += 1; },
    refreshMetadataChanges: () => { calls.refreshMetadataChanges += 1; },
    settleDelayMs: 10,
    changeStateDebounceMs: 5,
    treeCacheDebounceMs: 5,
    decorationDebounceMs: 5,
    ...options,
  });
  return {
    state,
    calls,
    entries,
    detectResult,
    setRefreshCache: (implementation) => { refreshCache = implementation; },
    setDescribeName: (rootPath, name) => { names.set(rootPath, name); },
  };
}

suite('ProjectChangeState — состояние изменений папки-проекта', () => {
  let timers: FakeTimers;
  let dateNow = 10_000;

  setup(() => {
    timers = new FakeTimers();
    timers.install();
    dateNow = 10_000;
    mock.method(Date, 'now', () => dateNow);
  });

  teardown(() => {
    mock.reset();
  });

  test('getChangedConfigurations и явное обновление состояния выставляют контекст', () => {
    const harness = createHarness();
    try {
      const changed: ChangedConfiguration[] = [
        { kind: 'cf', rootPath: harness.entries[0].rootPath, name: 'Основная', changedFilesCount: 2 },
      ];
      harness.detectResult.push(...changed);
      harness.state.refreshChangedConfigurationState(changed);
      assert.deepStrictEqual(harness.state.getChangedConfigurations(), changed);
      assert.strictEqual(harness.calls.detects, 1);
      assert.deepStrictEqual(harness.calls.contexts, [
        ['onecdev.hasChangedConfigurations', true],
        ['onecdev.hasChangedConfigurations', true],
      ]);
    } finally {
      harness.state.dispose();
    }
  });

  test('markChangedConfigurationByFiles считает файлы по корням, сливает счётчики и сортирует', () => {
    const harness = createHarness();
    try {
      harness.setDescribeName(harness.entries[1].rootPath, 'РасширениеБ');
      harness.setDescribeName(harness.entries[2].rootPath, 'РасширениеА');
      const cfFile = path.join(harness.entries[0].rootPath, 'Catalogs', 'Товары.xml');
      const cfeBFile = path.join(harness.entries[1].rootPath, 'Catalogs', 'Товары.xml');
      const cfeAFile = path.join(harness.entries[2].rootPath, 'Catalogs', 'Товары.xml');
      harness.state.markChangedConfigurationByFiles([cfeBFile, harness.entries[0].rootPath + path.sep + 'x.xml']);
      harness.state.markChangedConfigurationByFiles([cfFile, cfFile, cfeAFile, '/outside/file.xml']);
      const result = (harness.state as unknown as { changedConfigurations: ChangedConfiguration[] }).changedConfigurations;
      assert.deepStrictEqual(result.map((item) => [item.kind, item.name, item.changedFilesCount]), [
        ['cf', 'cf', 2],
        ['cfe', 'РасширениеА', 1],
        ['cfe', 'РасширениеБ', 1],
      ]);
      assert.strictEqual(harness.calls.contexts.some(([, value]) => value === true), true);
    } finally {
      harness.state.dispose();
    }
  });

  test('markConfigurationsClean открывает окно, снимает отметки и пересчитывает по таймеру', () => {
    const harness = createHarness();
    try {
      harness.state.markConfigurationsClean([]);
      assert.strictEqual(harness.calls.opened.length, 0);
      harness.state.markChangedConfigurationByFiles([path.join(harness.entries[0].rootPath, 'a.xml')]);
      harness.state.markConfigurationsClean([harness.entries[0].rootPath]);
      assert.deepStrictEqual(harness.calls.opened, [[harness.entries[0].rootPath]]);
      assert.strictEqual(harness.calls.rescans, 1);
      assert.deepStrictEqual(harness.state.getChangedConfigurations(), []);
      harness.state.markConfigurationsClean([harness.entries[0].rootPath]);
      const detectsBefore = harness.calls.detects;
      timers.tick(10);
      assert.strictEqual(harness.calls.detects, detectsBefore + 1);
      assert.strictEqual(harness.calls.rescans, 3);
    } finally {
      harness.state.dispose();
    }
  });

  test('таймер окна тишины после dispose не публикует состояние', () => {
    const harness = createHarness();
    try {
      harness.state.markConfigurationsClean([harness.entries[0].rootPath]);
      const stale = timers.takeLastRun();
      harness.state.dispose();
      const rescans = harness.calls.rescans;
      stale?.();
      assert.strictEqual(harness.calls.rescans, rescans);
      harness.state.dispose();
    } finally {
      harness.state.dispose();
    }
  });

  test('scheduleChangedConfigurationStateRefresh учитывает окно тишины, файл корня и дебаунс', () => {
    const harness = createHarness();
    try {
      const cfFile = path.join(harness.entries[0].rootPath, 'Catalogs', 'Товары.xml');
      harness.state.scheduleChangedConfigurationStateRefresh({ fsPath: cfFile });
      assert.ok(harness.calls.contexts.some(([, value]) => value === true));
      assert.strictEqual(timers.pendingCount(), 0);

      harness.state.scheduleChangedConfigurationStateRefresh({ fsPath: path.join('root', 'src', 'other.txt') });
      assert.strictEqual(timers.pendingCount(), 1);
      harness.state.scheduleChangedConfigurationStateRefresh({ fsPath: path.join('root', 'src', 'second.txt') });
      harness.state.scheduleChangedConfigurationStateRefresh();
      timers.tick(5);
      assert.strictEqual(harness.calls.detects, 1);
    } finally {
      harness.state.dispose();
    }
  });

  test('scheduleChangedConfigurationStateRefresh пропускает событие открытого окна и работает после dispose', () => {
    const harness = createHarness();
    try {
      const cfFile = path.join(harness.entries[0].rootPath, 'Catalogs', 'Товары.xml');
      // Окно тишины открыто: быстрое событие файла корня игнорируется.
      const gated = createHarness({
        cleanWindow: {
          open: () => undefined,
          isOpenFor: () => true,
        },
      });
      try {
        gated.state.scheduleChangedConfigurationStateRefresh({ fsPath: cfFile });
        assert.strictEqual(gated.calls.contexts.length, 0);
      } finally {
        gated.state.dispose();
      }
      // После dispose новые расписания не создаются.
      harness.state.scheduleChangedConfigurationStateRefresh({ fsPath: path.join('root', 'src', 'a.txt') });
      const stale = timers.takeLastRun();
      harness.state.dispose();
      stale?.();
      harness.state.scheduleChangedConfigurationStateRefresh();
      harness.state.scheduleTreeCacheRefresh(path.join(harness.entries[0].rootPath, 'a.xml'));
      harness.state.scheduleDecorationRefresh();
    } finally {
      harness.state.dispose();
    }
  });

  test('scheduleTreeCacheRefresh обновляет кэш, откатывается к декорациям и логирует ошибки', () => {
    const harness = createHarness();
    try {
      const cfFile = path.join(harness.entries[0].rootPath, 'Catalogs', 'Товары.xml');
      harness.state.scheduleTreeCacheRefresh(path.join('root', 'src', 'outside.xml'));
      assert.strictEqual(timers.pendingCount(), 0);

      harness.state.suppressConfigurationReloadForFiles([cfFile]);
      harness.state.scheduleTreeCacheRefresh(cfFile);
      assert.strictEqual(timers.pendingCount(), 0);

      dateNow += 6_000;
      assert.strictEqual(harness.state.consumeSuppressedConfigurationReload(cfFile), false);
      assert.strictEqual(harness.state.consumeSuppressedConfigurationReload(cfFile), false);

      harness.state.scheduleTreeCacheRefresh(cfFile);
      harness.state.scheduleTreeCacheRefresh(path.join(harness.entries[0].rootPath, 'second.xml'));
      assert.strictEqual(timers.pendingCount(), 1);
      timers.tick(5);
      assert.strictEqual(harness.calls.refreshGitMetadata, 1);
      assert.strictEqual(harness.calls.refreshMetadataChanges, 1);

      harness.setRefreshCache(() => false);
      harness.state.scheduleTreeCacheRefresh(cfFile);
      timers.tick(5);
      assert.strictEqual(timers.pendingCount(), 1);
      timers.tick(5);
      assert.strictEqual(harness.calls.decorations, 1);

      harness.setRefreshCache(() => { throw new Error('cache-fail'); });
      harness.state.scheduleTreeCacheRefresh(cfFile);
      timers.tick(10);
      assert.ok(harness.calls.log.some((line) => line.includes('cache-fail')));

      // Проверка ветки, где ошибка не является экземпляром Error.
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      harness.setRefreshCache(() => { throw 'cache-string'; });
      harness.state.scheduleTreeCacheRefresh(cfFile);
      timers.tick(10);
      assert.ok(harness.calls.log.some((line) => line.includes('cache-string')));

      // После dispose старый таймер кэша не исполняется.
      harness.state.scheduleTreeCacheRefresh(cfFile);
      const stale = timers.takeLastRun();
      harness.state.dispose();
      stale?.();
    } finally {
      harness.state.dispose();
    }
  });

  test('scheduleDecorationRefresh дедуплицирует таймер и после dispose не публикует', () => {
    const harness = createHarness();
    try {
      harness.state.scheduleDecorationRefresh();
      harness.state.scheduleDecorationRefresh();
      assert.strictEqual(timers.pendingCount(), 1);
      timers.tick(5);
      assert.strictEqual(harness.calls.refreshGitMetadata, 1);
      assert.strictEqual(harness.calls.refreshMetadataChanges, 1);
      assert.strictEqual(harness.calls.decorations, 1);

      harness.state.scheduleDecorationRefresh();
      const stale = timers.takeLastRun();
      harness.state.dispose();
      stale?.();
      assert.strictEqual(harness.calls.refreshGitMetadata, 1);
    } finally {
      harness.state.dispose();
    }
  });

  test('suppress/consume учитывает срок и работает без подавления', () => {
    const harness = createHarness();
    try {
      const file = path.join(harness.entries[0].rootPath, 'a.xml');
      assert.strictEqual(harness.state.consumeSuppressedConfigurationReload(file), false);
      harness.state.suppressConfigurationReloadForFiles([file]);
      assert.strictEqual(harness.state.consumeSuppressedConfigurationReload(file), true);
      dateNow += 6_000;
      assert.strictEqual(harness.state.consumeSuppressedConfigurationReload(file), false);
    } finally {
      harness.state.dispose();
    }
  });

  test('проксирующие методы уведомляют фильтр и проверяют окно тишины', () => {
    const harness = createHarness({
      cleanWindow: {
        open: () => undefined,
        isOpenFor: (filePath) => filePath.endsWith('opened.xml'),
      },
    });
    try {
      harness.state.notifyWorkingSetFileChanged('x.bsl');
      assert.deepStrictEqual(harness.calls.notifies, ['x.bsl']);
      assert.strictEqual(harness.state.isCleanWindowOpen('opened.xml'), true);
      assert.strictEqual(harness.state.isCleanWindowOpen('closed.xml'), false);
    } finally {
      harness.state.dispose();
    }
  });

  test('после dispose мутаторы и планировщики не меняют состояние и не вызывают хуки', () => {
    const harness = createHarness();
    try {
      const cfFile = path.join(harness.entries[0].rootPath, 'Catalogs', 'Товары.xml');
      harness.state.markChangedConfigurationByFiles([cfFile]);
      harness.state.suppressConfigurationReloadForFiles([cfFile]);
      harness.state.dispose();
      const contextsBefore = harness.calls.contexts.length;
      const rescansBefore = harness.calls.rescans;
      const notifiesBefore = harness.calls.notifies.length;
      const detectsBefore = harness.calls.detects;

      harness.state.refreshChangedConfigurationState();
      harness.state.markChangedConfigurationByFiles([cfFile]);
      harness.state.markConfigurationsClean([harness.entries[0].rootPath]);
      harness.state.suppressConfigurationReloadForFiles([cfFile]);
      assert.strictEqual(harness.state.consumeSuppressedConfigurationReload(cfFile), false);
      harness.state.notifyWorkingSetFileChanged('x.bsl');
      harness.state.scheduleChangedConfigurationStateRefresh({ fsPath: cfFile });
      harness.state.scheduleTreeCacheRefresh(cfFile);
      harness.state.scheduleDecorationRefresh();
      assert.deepStrictEqual(harness.state.getChangedConfigurations(), []);

      assert.strictEqual(harness.calls.contexts.length, contextsBefore);
      assert.strictEqual(harness.calls.rescans, rescansBefore);
      assert.strictEqual(harness.calls.notifies.length, notifiesBefore);
      assert.strictEqual(harness.calls.detects, detectsBefore);
      assert.strictEqual(timers.pendingCount(), 0);
    } finally {
      harness.state.dispose();
    }
  });

  test('значения дебаунса по умолчанию используются, если не заданы', () => {
    const harness = createHarness({
      settleDelayMs: undefined,
      changeStateDebounceMs: undefined,
      treeCacheDebounceMs: undefined,
      decorationDebounceMs: undefined,
    });
    try {
      const cfFile = path.join(harness.entries[0].rootPath, 'Catalogs', 'Товары.xml');
      harness.state.markConfigurationsClean([harness.entries[0].rootPath]);
      harness.state.scheduleChangedConfigurationStateRefresh({ fsPath: path.join('root', 'other.txt') });
      harness.state.scheduleTreeCacheRefresh(cfFile);
      harness.state.scheduleDecorationRefresh();
      assert.strictEqual(timers.pendingCount(), 4);
      timers.tick(16_001);
      assert.ok(harness.calls.refreshGitMetadata >= 1);
    } finally {
      harness.state.dispose();
    }
  });
});
