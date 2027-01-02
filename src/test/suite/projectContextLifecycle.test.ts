import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { mock } from 'node:test';
import * as vscode from 'vscode';
import { pathKey } from '../../infra/fs/PathKey';
import { createMapSecretStore } from './support/projectSecrets';
import type { ProjectSharedServices } from '../../ui/workspace/ProjectContextRuntime';
import {
  EXAMPLE_CF_220,
  createCountingHooks,
  createTempProject,
  createTestProjectRuntime,
  waitUntil,
  workspaceFolderOf,
} from './support/projectContextHarness';

function makeTempParent(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeTempDir(directory: string): void {
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

suite('ProjectContextRuntime — изоляция двух папок-проектов и жизненный цикл', function () {
  this.timeout(120_000);

  test('два проекта независимо хранят привязки, пароли, state.json и .onecdev; watcher ограничен папкой', async () => {
    const parent = makeTempParent('onecdev-two-projects-');
    const rootA = createTempProject(parent, 'project-a', { cfe: true });
    const rootB = createTempProject(parent, 'project-b', { cfe: true });
    const secrets = createMapSecretStore();
    const hooksA = createCountingHooks();
    const hooksB = createCountingHooks();
    const otherRoots = (): readonly string[] => [rootA, rootB];
    const { runtime: runtimeA } = createTestProjectRuntime(rootA, {
      id: 'a',
      secrets,
      hooks: hooksA,
      storageRoot: path.join(parent, 'storage-a'),
      getOtherProjectRoots: otherRoots,
    });
    const { runtime: runtimeB } = createTestProjectRuntime(rootB, {
      id: 'b',
      secrets,
      hooks: hooksB,
      storageRoot: path.join(parent, 'storage-b'),
      getOtherProjectRoots: otherRoots,
    });
    try {
      await Promise.all([runtimeA.ready, runtimeB.ready]);
      assert.ok(runtimeA.changesConfigRoots.length > 0);
      assert.strictEqual(runtimeA.treeProvider.getEntries().length, 2);
      assert.strictEqual(runtimeB.treeProvider.getEntries().length, 2);
      runtimeA.services.refreshReadonlyStates?.();
      assert.ok(fs.existsSync(path.join(rootA, 'env.json')));
      assert.ok(fs.existsSync(path.join(rootB, 'env.json')));
      assert.ok(fs.existsSync(path.join(rootA, '.onecdev', 'cache')));
      assert.ok(fs.existsSync(path.join(rootB, '.onecdev', 'cache')));
      assert.ok(fs.existsSync(path.join(rootA, 'bsl-analyzer.toml')));
      assert.ok(fs.existsSync(path.join(rootB, 'bsl-analyzer.toml')));

      const targetA = runtimeA.repositoryService.resolveTargetByConfigRoot(path.join(rootA, 'src', 'cf'));
      const targetB = runtimeB.repositoryService.resolveTargetByConfigRoot(path.join(rootB, 'src', 'cf'));
      assert.ok(targetA);
      assert.ok(targetB);
      await Promise.all([
        runtimeA.repositoryService.saveBinding(targetA, { repoPath: '/repo-a', repoUser: 'user-a', repoPassword: 'pass-a' }),
        runtimeB.repositoryService.saveBinding(targetB, { repoPath: '/repo-b', repoUser: 'user-b', repoPassword: 'pass-b' }),
      ]);
      assert.deepStrictEqual(await runtimeA.repositoryService.loadBinding(targetA), { repoPath: '/repo-a', repoUser: 'user-a' });
      assert.deepStrictEqual(await runtimeB.repositoryService.loadBinding(targetB), { repoPath: '/repo-b', repoUser: 'user-b' });
      assert.strictEqual((await runtimeA.repositoryService.resolveBindingForCommand(targetA))?.repoPassword, 'pass-a');
      assert.strictEqual((await runtimeB.repositoryService.resolveBindingForCommand(targetB))?.repoPassword, 'pass-b');
      const envA = fs.readFileSync(path.join(rootA, 'env.json'), 'utf-8');
      const envB = fs.readFileSync(path.join(rootB, 'env.json'), 'utf-8');
      assert.ok(envA.includes('/repo-a'));
      assert.ok(!envA.includes('/repo-b'));
      assert.ok(envB.includes('/repo-b'));
      assert.ok(!envB.includes('/repo-a'));

      runtimeA.repositoryService.setLocked(targetA, ['Справочник.А'], true);
      runtimeB.repositoryService.setLocked(targetB, ['Справочник.Б'], true);
      assert.strictEqual(runtimeA.repositoryService.lockState.isLocked(targetA, 'Справочник.А'), true);
      assert.strictEqual(runtimeA.repositoryService.lockState.isLocked(targetA, 'Справочник.Б'), false);
      assert.strictEqual(runtimeB.repositoryService.lockState.isLocked(targetB, 'Справочник.Б'), true);
      assert.strictEqual(runtimeB.repositoryService.lockState.isLocked(targetB, 'Справочник.А'), false);
      const stateA = fs.readFileSync(path.join(rootA, '.onecdev', 'repository', 'state.json'), 'utf-8');
      const stateB = fs.readFileSync(path.join(rootB, '.onecdev', 'repository', 'state.json'), 'utf-8');
      assert.ok(stateA.includes('Справочник.А'));
      assert.ok(!stateA.includes('Справочник.Б'));
      assert.ok(stateB.includes('Справочник.Б'));
      assert.ok(!stateB.includes('Справочник.А'));

      // Даём завершиться отложенным обновлениям декораций после старта.
      await new Promise((resolve) => setTimeout(resolve, 650));
      const beforeA = hooksA.counts.metadataChangesRefresh;
      const beforeB = hooksB.counts.metadataChangesRefresh;
      const beforeSourceA = hooksA.counts.sourceFileChanged;
      const beforeSourceB = hooksB.counts.sourceFileChanged;
      runtimeA.handleSourceChange(vscode.Uri.file(
        path.join(rootA, 'src', 'cf', 'Catalogs', 'Контрагенты', 'Ext', 'ObjectModule.bsl')
      ));
      await waitUntil(() => hooksA.counts.metadataChangesRefresh > beforeA, 4000);
      assert.strictEqual(hooksA.counts.sourceFileChanged, beforeSourceA + 1);
      assert.strictEqual(hooksB.counts.metadataChangesRefresh, beforeB);
      assert.strictEqual(hooksB.counts.sourceFileChanged, beforeSourceB);
      runtimeB.handleSourceChange(vscode.Uri.file(
        path.join(rootB, 'src', 'cf', 'Catalogs', 'Контрагенты', 'Ext', 'ObjectModule.bsl')
      ));
      await waitUntil(() => hooksB.counts.metadataChangesRefresh > beforeB, 4000);
      assert.strictEqual(hooksB.counts.sourceFileChanged, beforeSourceB + 1);
    } finally {
      await runtimeA.close();
      await runtimeB.close();
      removeTempDir(parent);
    }
  });

  test('закрытие B снимает его ресурсы и отменяет таймеры, не затрагивая A', async () => {
    const parent = makeTempParent('onecdev-close-b-');
    const rootA = createTempProject(parent, 'a', { cfe: false });
    const rootB = createTempProject(parent, 'b', { cfe: false });
    const hooksA = createCountingHooks();
    const hooksB = createCountingHooks();
    const { runtime: runtimeA } = createTestProjectRuntime(rootA, { hooks: hooksA, storageRoot: path.join(parent, 'sa') });
    const { runtime: runtimeB } = createTestProjectRuntime(rootB, { hooks: hooksB, storageRoot: path.join(parent, 'sb') });
    try {
      await Promise.all([runtimeA.ready, runtimeB.ready]);
      await new Promise((resolve) => setTimeout(resolve, 650));
      const beforeA = hooksA.counts.metadataChangesRefresh;
      const beforeB = hooksB.counts.metadataChangesRefresh;
      runtimeB.handleSourceChange(vscode.Uri.file(path.join(rootB, 'src', 'cf', 'Catalogs', 'Module.bsl')));
      const closing = runtimeB.close();
      assert.strictEqual(runtimeB.closing, true);
      assert.strictEqual(runtimeB.close(), closing);
      await closing;
      await new Promise((resolve) => setTimeout(resolve, 650));
      assert.strictEqual(hooksB.counts.metadataChangesRefresh, beforeB, 'таймер удалённой папки не должен сработать');
      runtimeA.handleSourceChange(vscode.Uri.file(path.join(rootA, 'src', 'cf', 'Catalogs', 'Module.bsl')));
      await waitUntil(() => hooksA.counts.metadataChangesRefresh > beforeA, 4000);
    } finally {
      await runtimeA.close();
      await runtimeB.close();
      removeTempDir(parent);
    }
  });

  test('удаление во время подготовки не публикует состояние и не запускает новые опросы', async () => {
    const parent = makeTempParent('onecdev-close-during-ready-');
    const root = createTempProject(parent, 'slow', { cfe: true });
    try {
      const hooks = createCountingHooks();
      const { runtime } = createTestProjectRuntime(root, {
        hooks,
        storageRoot: path.join(parent, 'storage'),
      });
      let releaseExternal: (() => void) | undefined;
      let externalStarted = false;
      runtime.treeProvider.reloadExternalObjects = () => {
        externalStarted = true;
        return new Promise<void>((resolve) => { releaseExternal = resolve; });
      };
      let workingSetDisposed = 0;
      let treeDisposed = 0;
      const originalWorkingSetDispose = runtime.workingSetFilterController.dispose.bind(runtime.workingSetFilterController);
      const originalTreeDispose = runtime.treeProvider.dispose.bind(runtime.treeProvider);
      runtime.workingSetFilterController.dispose = () => {
        workingSetDisposed += 1;
        originalWorkingSetDispose();
      };
      runtime.treeProvider.dispose = () => {
        treeDisposed += 1;
        originalTreeDispose();
      };
      await waitUntil(() => externalStarted, 4000);
      const closing = runtime.close();
      // Контроллер фильтра и дерево освобождены сразу, не дожидаясь готовности.
      assert.strictEqual(workingSetDisposed, 1);
      assert.strictEqual(treeDisposed, 1);
      let closed = false;
      void closing.then(() => { closed = true; });
      await Promise.resolve();
      assert.strictEqual(closed, false);
      releaseExternal?.();
      await closing;
      assert.strictEqual(runtime.closing, true);
      assert.strictEqual(runtime.treeProvider.getEntries().length, 0);
      assert.strictEqual(hooks.counts.configRootsChanged, 0);
      assert.strictEqual(hooks.counts.entriesReloaded, 0);
      await runtime.reloadEntries();
      assert.strictEqual(hooks.counts.configRootsChanged, 0);
    } finally {
      removeTempDir(parent);
    }
  });

  test('закрытие до старта подготовки не запускает её; проектные сервисы и хуки доступны', async () => {
    const parent = makeTempParent('onecdev-empty-context-');
    const root = path.join(parent, 'empty');
    fs.mkdirSync(path.join(root, '.onecdev', 'import-temp', 'stale-dir'), { recursive: true });
    const staleDir = path.join(root, '.onecdev', 'import-temp', 'stale-dir');
    const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    fs.utimesSync(staleDir, old, old);
    const hooks = createCountingHooks();
    const outputLines: string[] = [];
    const { runtime } = createTestProjectRuntime(root, {
      id: 'empty',
      hooks,
      outputLines,
      storageRoot: path.join(parent, 'storage'),
      getOtherProjectRoots: () => [root, path.join(parent, 'other')],
    });
    try {
      await runtime.ready;
      await waitUntil(() => outputLines.some((line) => line.includes('устаревшие временные каталоги')), 4000);
      assert.strictEqual(runtime.treeProvider.getEntries().length, 0);
      assert.strictEqual(runtime.isProjectInitialized(), false);
      fs.writeFileSync(path.join(root, 'env.json'), '{}', 'utf-8');
      assert.strictEqual(runtime.isProjectInitialized(), false);
      assert.strictEqual(hooks.counts.openProperties, 0);
      assert.strictEqual(hooks.counts.configRootsChanged, 1);
      runtime.bindSharedServices({} as ProjectSharedServices);
      runtime.services.setTreeMessage('msg');
      runtime.services.setTreeProcessingState({ active: true });
      assert.deepStrictEqual(runtime.getProcessingState(), { active: true });
      assert.strictEqual(hooks.counts.processingState, 1);
      runtime.services.refreshActionsView();
      assert.strictEqual(hooks.counts.actionsRefresh, 1);
      runtime.services.refreshChangedConfigurationState();
      runtime.refreshChangedConfigurationState([]);
      runtime.services.markChangedConfigurationByFiles([]);
      assert.deepStrictEqual(runtime.services.getChangedConfigurations(), []);
      runtime.services.markConfigurationsClean([]);
      runtime.services.suppressConfigurationReloadForFiles([]);
      await runtime.services.reloadEntries();
      await runtime.services.scanUnloadedChanges({ kind: 'cf', rootPath: path.join(root, 'src', 'cf') }, undefined)
        .catch(() => undefined);

      runtime.handleHashCacheChange(vscode.Uri.file(
        path.join(root, '.onecdev', 'cache', `${'a'.repeat(40)}.json`)
      ));
      runtime.handleSourceChange(vscode.Uri.file(path.join(root, 'src', 'cf', 'Catalogs', 'Module.bsl')));
      runtime.handleSourceChange(vscode.Uri.file(path.join(root, 'src', 'cf', 'Catalogs', 'Товары.xml')));
      runtime.handleSourceChange(vscode.Uri.file(path.join(parent, 'outside', 'FarModule.bsl')));
      const aliasTarget = path.join(root, 'alias-target');
      fs.mkdirSync(aliasTarget, { recursive: true });
      const aliasFile = path.join(aliasTarget, 'AliasModule.bsl');
      fs.writeFileSync(aliasFile, 'Процедура Алиас()\nКонецПроцедуры\n', 'utf-8');
      const aliasRoot = path.join(parent, 'alias-to-root');
      fs.symlinkSync(aliasTarget, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir');
      runtime.handleSourceChange(vscode.Uri.file(path.join(aliasRoot, 'AliasModule.bsl')));
      const suppressedPath = path.join(root, 'src', 'cf', 'Suppressed.xml');
      runtime.suppressConfigurationReloadForFiles([suppressedPath]);
      runtime.handleConfigurationChange(vscode.Uri.file(suppressedPath));
      const originalInvalidate = runtime.repositoryService.invalidateConfigRootCache.bind(runtime.repositoryService);
      runtime.repositoryService.invalidateConfigRootCache = () => { throw new Error('boom'); };
      runtime.handleConfigurationChange(vscode.Uri.file(path.join(root, 'src', 'cf', 'Configuration.xml')));
      await waitUntil(() => outputLines.some((line) => line.includes('Не удалось перечитать конфигурации')), 4000);
      runtime.repositoryService.invalidateConfigRootCache = originalInvalidate;
    } finally {
      await runtime.close();
      removeTempDir(parent);
    }
  });

  test('проект только с CF: инициализация без расширений, git-корень и закрытие до подготовки', async () => {
    const parent = makeTempParent('onecdev-cf-only-');
    const root = path.join(parent, 'cf-only');
    const cfRoot = path.join(root, 'src', 'cf');
    fs.cpSync(EXAMPLE_CF_220, cfRoot, { recursive: true });
    execFileSync('git', ['init', '--quiet', root]);
    const hooks = createCountingHooks();
    const { runtime } = createTestProjectRuntime(root, { hooks, storageRoot: path.join(parent, 'storage') });
    try {
      await runtime.ready;
      assert.strictEqual(runtime.treeProvider.getEntries().map((entry) => entry.kind).join(','), 'cf');
      assert.strictEqual(runtime.isProjectInitialized(), false);
      assert.strictEqual(hooks.counts.openProperties, 1);
      await runtime.reloadEntries();
      assert.strictEqual(runtime.isProjectInitialized(), false);
      await waitUntil(() => runtime.gitRoot !== null, 4000);
      assert.strictEqual(
        pathKey(fs.realpathSync.native(runtime.gitRoot ?? '')),
        pathKey(fs.realpathSync.native(root))
      );
      assert.ok(hooks.counts.gitRootChanged > 0);
    } finally {
      await runtime.close();
    }

    const earlyRoot = path.join(parent, 'early');
    fs.mkdirSync(earlyRoot, { recursive: true });
    const { runtime: early } = createTestProjectRuntime(earlyRoot, { storageRoot: path.join(parent, 'storage2') });
    try {
      const closed = early.close();
      await closed;
      assert.strictEqual(early.treeProvider.getEntries().length, 0);
      await early.reloadEntries();
    } finally {
      await early.close();
      removeTempDir(parent);
    }
  });

  test('параллельные запросы перечитывания не публикуют устаревший проход и обновляют прогресс', async () => {
    const parent = makeTempParent('onecdev-reload-race-');
    const root = path.join(parent, 'race');
    fs.mkdirSync(root, { recursive: true });
    const events: string[] = [];
    const { runtime } = createTestProjectRuntime(root, { storageRoot: path.join(parent, 'storage') });
    try {
      await runtime.ready;
      const first = runtime.reloadEntries((event) => { events.push(event.phase); });
      const second = runtime.reloadEntries((event) => { events.push(`second:${event.phase}`); });
      await Promise.all([first, second]);
      assert.ok(events.length > 0);
      // Устаревший внешний объект не роняет перечитывание.
      runtime.treeProvider.reloadExternalObjects = () => Promise.reject(new Error('external-fail'));
      await runtime.reloadEntries();
      assert.strictEqual(runtime.treeProvider.getEntries().length, 0);
    } finally {
      await runtime.close();
      removeTempDir(parent);
    }
  });

  test('реальное событие вложенной открытой папки не запускает обработчики родителя', async () => {
    const parent = makeTempParent('onecdev-nested-watch-');
    const parentRoot = createTempProject(parent, 'parent', { cfe: true });
    const childRoot = createTempProject(path.join(parentRoot, 'src', 'cfe'), 'Nested', { cfe: false });
    const hooksParent = createCountingHooks();
    const hooksChild = createCountingHooks();
    const roots = [parentRoot, childRoot];
    const outputParent: string[] = [];
    const outputChild: string[] = [];
    const { runtime: parentRuntime } = createTestProjectRuntime(parentRoot, {
      hooks: hooksParent,
      outputLines: outputParent,
      storageRoot: path.join(parent, 'storage-parent'),
      getOtherProjectRoots: () => roots,
    });
    const { runtime: childRuntime } = createTestProjectRuntime(childRoot, {
      hooks: hooksChild,
      outputLines: outputChild,
      storageRoot: path.join(parent, 'storage-child'),
      getOtherProjectRoots: () => roots,
    });
    const rawEvents: string[] = [];
    const rawWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(workspaceFolderOf(parentRoot), 'src/**/*.bsl'),
      false,
      false,
      false
    );
    const rawSubscription = rawWatcher.onDidCreate((uri) => { rawEvents.push(uri.fsPath); });
    try {
      await Promise.all([parentRuntime.ready, childRuntime.ready]);
      assert.strictEqual(parentRuntime.treeProvider.getEntries().length, 2);
      assert.strictEqual(childRuntime.treeProvider.getEntries().length, 1);
      await new Promise((resolve) => setTimeout(resolve, 650));
      const beforeParent = hooksParent.counts.metadataChangesRefresh;
      const beforeChild = hooksChild.counts.metadataChangesRefresh;
      const nestedFile = path.join(childRoot, 'src', 'cf', 'Catalogs', 'RealNestedModule.bsl');
      fs.mkdirSync(path.dirname(nestedFile), { recursive: true });
      fs.writeFileSync(nestedFile, 'Процедура Тест()\nКонецПроцедуры\n', 'utf-8');
      await waitUntil(
        () => rawEvents.some((filePath) => pathKey(filePath) === pathKey(nestedFile)),
        10000
      );
      await waitUntil(() => hooksChild.counts.metadataChangesRefresh > beforeChild, 10000);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.strictEqual(hooksParent.counts.metadataChangesRefresh, beforeParent);
    } finally {
      rawSubscription.dispose();
      rawWatcher.dispose();
      await parentRuntime.close();
      await childRuntime.close();
      removeTempDir(parent);
    }
  });

  test('isForeignProjectPath кэширует физические корни и сохраняет проверку alias', async () => {
    const parent = makeTempParent('onecdev-foreign-cache-');
    const root = createTempProject(parent, 'root', { cfe: true });
    const nestedRoot = path.join(root, 'src', 'cf', 'nested-project');
    fs.mkdirSync(nestedRoot, { recursive: true });
    const roots = [root, nestedRoot];
    const { runtime } = createTestProjectRuntime(root, {
      storageRoot: path.join(parent, 'storage'),
      getOtherProjectRoots: () => roots,
    });
    try {
      await runtime.ready;
      const internals = runtime as unknown as {
        isForeignProjectPath: (filePath: string) => boolean;
      };
      const originalNative = fs.realpathSync.native;
      let nativeCalls = 0;
      mock.method(fs.realpathSync, 'native', (input: string) => {
        nativeCalls += 1;
        return originalNative(input);
      });
      try {
        for (let index = 0; index < 3; index += 1) {
          assert.strictEqual(
            internals.isForeignProjectPath(path.join(root, 'src', 'cf', 'Catalogs', 'Module.bsl')),
            false
          );
          assert.strictEqual(
            internals.isForeignProjectPath(path.join(nestedRoot, 'Catalogs', 'Module.bsl')),
            true
          );
        }
        assert.strictEqual(nativeCalls, 0);

        const aliasRoot = path.join(parent, 'alias-root');
        fs.symlinkSync(root, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir');
        assert.strictEqual(
          internals.isForeignProjectPath(path.join(aliasRoot, 'src', 'cf', 'Configuration.xml')),
          false
        );

        // Новый вложенный чужой корень разрешается один раз, затем берётся из кэша.
        const addedRoot = path.join(root, 'added-nested');
        fs.mkdirSync(addedRoot, { recursive: true });
        roots.push(addedRoot);
        const addedFile = path.join(addedRoot, 'src', 'cf', 'Module.bsl');
        assert.strictEqual(internals.isForeignProjectPath(addedFile), true);
        const callsAfterResolve = nativeCalls;
        for (let index = 0; index < 3; index += 1) {
          assert.strictEqual(internals.isForeignProjectPath(addedFile), true);
        }
        assert.strictEqual(nativeCalls, callsAfterResolve);
      } finally {
        mock.reset();
      }
    } finally {
      await runtime.close();
      removeTempDir(parent);
    }
  });

  test('ошибка закрытия не мешает освободить остальные сервисы проекта', async () => {
    const parent = makeTempParent('onecdev-close-error-');
    const root = createTempProject(parent, 'close-error', { cfe: false });
    const { runtime, outputLines } = createTestProjectRuntime(root, {
      storageRoot: path.join(parent, 'storage'),
    });
    try {
      await runtime.ready;
      let historyDisposed = 0;
      let lockStatusDisposed = 0;
      let workingSetDisposed = 0;
      let treeDisposed = 0;
      const originalHistory = runtime.repositoryHistoryService.dispose.bind(runtime.repositoryHistoryService);
      const originalLockStatus = runtime.repositoryService.lockStatus.dispose.bind(runtime.repositoryService.lockStatus);
      const originalWorkingSet = runtime.workingSetFilterController.dispose.bind(runtime.workingSetFilterController);
      const originalTree = runtime.treeProvider.dispose.bind(runtime.treeProvider);
      runtime.repositoryHistoryService.dispose = () => {
        historyDisposed += 1;
        originalHistory();
        throw new Error('history-dispose-fail');
      };
      runtime.repositoryService.lockStatus.dispose = () => {
        lockStatusDisposed += 1;
        originalLockStatus();
      };
      runtime.workingSetFilterController.dispose = () => {
        workingSetDisposed += 1;
        originalWorkingSet();
      };
      runtime.treeProvider.dispose = () => {
        treeDisposed += 1;
        originalTree();
      };
      runtime.debugSessionController.closeAll = () => Promise.reject(new Error('closeAll-fail'));

      await assert.doesNotReject(() => runtime.close());
      assert.strictEqual(historyDisposed, 1);
      assert.strictEqual(lockStatusDisposed, 1);
      assert.strictEqual(workingSetDisposed, 1);
      assert.strictEqual(treeDisposed, 1);
      assert.ok(outputLines.some((line) => line.includes('Ошибка освобождения ресурсов проекта')));
    } finally {
      await runtime.close();
      removeTempDir(parent);
    }
  });

  test('обёртка начальной загрузки получает reload и вызывается один раз', async () => {
    const parent = makeTempParent('onecdev-initial-reload-');
    const root = createTempProject(parent, 'initial-reload', { cfe: true });
    let calls = 0;
    const { runtime } = createTestProjectRuntime(root, {
      storageRoot: path.join(parent, 'storage'),
      runInitialReload: async (reload) => {
        calls += 1;
        await reload();
      },
    });
    try {
      await runtime.ready;
      assert.strictEqual(calls, 1);
      assert.strictEqual(runtime.treeProvider.getEntries().length, 2);
    } finally {
      await runtime.close();
      removeTempDir(parent);
    }
  });

  test('ошибка обёртки начальной загрузки отклоняет ready и не мешает закрытию', async () => {
    const parent = makeTempParent('onecdev-initial-reload-error-');
    const root = createTempProject(parent, 'initial-reload-error', { cfe: true });
    const hooks = createCountingHooks();
    const { runtime } = createTestProjectRuntime(root, {
      hooks,
      storageRoot: path.join(parent, 'storage'),
      runInitialReload: () => Promise.reject(new Error('initial-reload-fail')),
    });
    try {
      await assert.rejects(() => runtime.ready, /initial-reload-fail/);
      assert.strictEqual(hooks.counts.entriesReloaded, 0);
      await assert.doesNotReject(() => runtime.close());
      assert.strictEqual(runtime.closing, true);
    } finally {
      await runtime.close();
      removeTempDir(parent);
    }
  });

  test('устаревший проход с отчётом не публикует прогресс и не меняет дерево', async () => {
    const parent = makeTempParent('onecdev-stale-report-');
    const root = createTempProject(parent, 'stale-report', { cfe: true });
    const { runtime, outputLines } = createTestProjectRuntime(root, {
      storageRoot: path.join(parent, 'storage'),
    });
    try {
      await runtime.ready;
      assert.ok(outputLines.some((line) => line.startsWith('[init]')));
      const events: { readonly files?: unknown }[] = [];
      let second: Promise<void> | undefined;
      const first = runtime.reloadEntries((event) => {
        events.push(event);
        second ??= Promise.resolve().then(() => runtime.reloadEntries());
      });
      await first;
      await second;
      assert.ok(events.some((event) => event.files === undefined));
      assert.ok(events.some((event) => event.files !== undefined));
      assert.strictEqual(runtime.treeProvider.getEntries().length, 2);
    } finally {
      await runtime.close();
      removeTempDir(parent);
    }
  });

  test('закрытие во время подготовки с отчётом прекращает обновление состояния', async () => {
    const parent = makeTempParent('onecdev-closing-report-');
    const root = createTempProject(parent, 'closing-report', { cfe: true });
    const { runtime } = createTestProjectRuntime(root, {
      storageRoot: path.join(parent, 'storage'),
    });
    let closing: Promise<void> | undefined;
    try {
      await runtime.ready;
      const events: { readonly files?: unknown }[] = [];
      await runtime.reloadEntries((event) => {
        events.push(event);
        closing ??= runtime.close();
      });
      await closing;
      assert.ok(events.length > 0);
      assert.strictEqual(runtime.closing, true);
    } finally {
      await runtime.close();
      removeTempDir(parent);
    }
  });

  test('запрос перечитывания во время обновления дерева отменяет текущий проход', async () => {
    const parent = makeTempParent('onecdev-tree-race-');
    const root = createTempProject(parent, 'tree-race', { cfe: true });
    const { runtime } = createTestProjectRuntime(root, {
      storageRoot: path.join(parent, 'storage'),
    });
    try {
      await runtime.ready;
      let requested = false;
      const original = runtime.treeProvider.updatePreparedEntries.bind(runtime.treeProvider);
      runtime.treeProvider.updatePreparedEntries = async (entries, snapshots, isCurrent) => {
        if (!requested) {
          requested = true;
          void runtime.reloadEntries();
        }
        return original(entries, snapshots, isCurrent);
      };
      await runtime.reloadEntries();
      assert.strictEqual(requested, true);
      assert.strictEqual(runtime.treeProvider.getEntries().length, 2);
    } finally {
      await runtime.close();
      removeTempDir(parent);
    }
  });

  test('закрытие во время обновления дерева отменяет публикацию устаревшего прохода', async () => {
    const parent = makeTempParent('onecdev-close-during-tree-');
    const root = path.join(parent, 'tree');
    fs.mkdirSync(root, { recursive: true });
    const { runtime } = createTestProjectRuntime(root, { storageRoot: path.join(parent, 'storage') });
    try {
      await runtime.ready;
      let release: (() => void) | undefined;
      let entered = false;
      let isCurrentCallback: (() => boolean) | undefined;
      const original = runtime.treeProvider.updatePreparedEntries.bind(runtime.treeProvider);
      runtime.treeProvider.updatePreparedEntries = async (entries, snapshots, isCurrent) => {
        entered = true;
        isCurrentCallback = isCurrent;
        await new Promise<void>((resolve) => { release = resolve; });
        return original(entries, snapshots, isCurrent);
      };
      const reload = runtime.reloadEntries();
      await waitUntil(() => entered, 4000);
      const closing = runtime.close();
      assert.strictEqual(isCurrentCallback?.(), false);
      release?.();
      await Promise.all([reload, closing]);
      assert.strictEqual(runtime.treeProvider.getEntries().length, 0);
    } finally {
      await runtime.close();
      removeTempDir(parent);
    }
  });
});
