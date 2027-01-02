import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { isPathInsideRoot, pathKey } from '../../infra/fs/PathKey';
import { ProjectGitWatcher } from '../../ui/git/ProjectGitWatcher';
import type { GitApiLike } from '../../ui/git/gitExtensionApi';
import {
  createConfigurationChangeHandler,
  createHashCacheChangeHandler,
  createSourceChangeHandler,
  registerProjectFileWatchers,
} from '../../ui/workspace/ProjectFileWatchers';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Не дождались события watcher-а');
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

suite('ProjectFileWatchers — обработчики событий, ограниченные корнем папки', () => {
  test('событие Configuration.xml: служебный каталог и подавление не перечитывают', async () => {
    const root = makeTempDir('onecdev-file-watchers-config-');
    try {
      const calls: string[] = [];
      const logs: string[] = [];
      let suppressed = false;
      let foreign = false;
      let failReload = false;
      const handler = createConfigurationChangeHandler({
        rootPath: root,
        isForeignPath: () => foreign,
        isSuppressed: () => suppressed,
        requestReload: (target) => {
          if (failReload) {
            return Promise.reject(new Error('reload-fail'));
          }
          calls.push(target ?? '<none>');
          return Promise.resolve();
        },
        log: (message) => { logs.push(message); },
      });
      const configPath = path.join(root, 'src', 'cf', 'Configuration.xml');
      handler(vscode.Uri.file(path.join(root, '.onecdev', 'import-temp', 'Configuration.xml')));
      assert.deepStrictEqual(calls, []);
      suppressed = true;
      handler(vscode.Uri.file(configPath));
      assert.deepStrictEqual(calls, []);
      suppressed = false;
      foreign = true;
      handler(vscode.Uri.file(configPath));
      assert.deepStrictEqual(calls, []);
      foreign = false;
      handler(vscode.Uri.file(configPath));
      assert.deepStrictEqual(calls, [path.dirname(vscode.Uri.file(configPath).fsPath)]);
      failReload = true;
      handler(vscode.Uri.file(configPath));
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.ok(logs.some((line) => line.includes('reload-fail')));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('событие исходника: служебный каталог, подавление, окно тишины, XML и BSL', () => {
    const root = makeTempDir('onecdev-file-watchers-source-');
    try {
      const notifications: string[] = [];
      const scheduledStates: string[] = [];
      const sourceChanges: string[] = [];
      const treeCaches: string[] = [];
      let decorations = 0;
      let invalidated = 0;
      let suppressed = false;
      let foreign = false;
      let queueHandled = false;
      let cleanOpen = false;
      const handler = createSourceChangeHandler({
        rootPath: root,
        isForeignPath: () => foreign,
        isSuppressed: () => suppressed,
        reloadQueueSourceChanged: () => queueHandled,
        scheduleChangedConfigurationStateRefresh: (uri) => { scheduledStates.push(uri.fsPath); },
        isCleanWindowOpen: () => cleanOpen,
        notifyWorkingSetFileChanged: (filePath) => { notifications.push(filePath); },
        invalidateBasedOnXml: () => { invalidated += 1; },
        scheduleTreeCacheRefresh: (filePath) => { treeCaches.push(filePath); },
        scheduleDecorationRefresh: () => { decorations += 1; },
        onSourceFileChanged: (filePath) => { sourceChanges.push(filePath); },
      });

      handler(vscode.Uri.file(path.join(root, '.onecdev', 'cache', 'a.bsl')));
      assert.deepStrictEqual(scheduledStates, []);

      queueHandled = true;
      handler(vscode.Uri.file(path.join(root, 'src', 'cf', 'Module.bsl')));
      assert.deepStrictEqual(scheduledStates, []);
      queueHandled = false;

      cleanOpen = true;
      handler(vscode.Uri.file(path.join(root, 'src', 'cf', 'Catalogs', 'Товары.xml')));
      assert.strictEqual(notifications.length, 0);
      assert.strictEqual(invalidated, 1);
      assert.deepStrictEqual(treeCaches, [
        vscode.Uri.file(path.join(root, 'src', 'cf', 'Catalogs', 'Товары.xml')).fsPath,
      ]);

      cleanOpen = false;
      handler(vscode.Uri.file(path.join(root, 'src', 'cf', 'Configuration.xml')));
      assert.strictEqual(notifications.length, 1);
      assert.strictEqual(invalidated, 2);
      assert.strictEqual(treeCaches.length, 1);
      assert.deepStrictEqual(sourceChanges, [
        vscode.Uri.file(path.join(root, 'src', 'cf', 'Catalogs', 'Товары.xml')).fsPath,
        vscode.Uri.file(path.join(root, 'src', 'cf', 'Configuration.xml')).fsPath,
      ]);

      suppressed = true;
      queueHandled = true;
      handler(vscode.Uri.file(path.join(root, 'src', 'cf', 'Catalogs', 'Module.bsl')));
      assert.strictEqual(decorations, 1);
      assert.strictEqual(notifications.length, 2);

      foreign = true;
      handler(vscode.Uri.file(path.join(root, 'src', 'cf', 'Catalogs', 'Foreign.bsl')));
      assert.strictEqual(decorations, 1);
      assert.strictEqual(notifications.length, 2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('событие хеш-кэша пересчитывает только сорокасимвольный JSON', () => {
    const root = makeTempDir('onecdev-file-watchers-hash-');
    try {
      let rescans = 0;
      let foreign = false;
      const handler = createHashCacheChangeHandler(() => { rescans += 1; }, () => foreign);
      handler(vscode.Uri.file(path.join(root, '.onecdev', 'cache', `${'a'.repeat(40)}.json`)));
      handler(vscode.Uri.file(path.join(root, '.onecdev', 'cache', `${'a'.repeat(40)}.stat.json`)));
      foreign = true;
      handler(vscode.Uri.file(path.join(root, '.onecdev', 'cache', `${'b'.repeat(40)}.json`)));
      assert.strictEqual(rescans, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('реальное событие вложенной папки доставляет watcher родителя и отсекается предикатом', async function () {
    this.timeout(15_000);
    const root = makeTempDir('onecdev-file-watchers-nested-');
    const nestedRoot = path.join(root, 'src', 'cf', 'Nested');
    fs.mkdirSync(path.join(nestedRoot, 'src', 'cf'), { recursive: true });
    fs.mkdirSync(path.join(root, 'src', 'cf'), { recursive: true });
    const rawEvents: string[] = [];
    let handled = 0;
    const sourceHandler = createSourceChangeHandler({
      rootPath: root,
      isForeignPath: (filePath) => isPathInsideRoot(nestedRoot, filePath),
      isSuppressed: () => false,
      reloadQueueSourceChanged: () => false,
      scheduleChangedConfigurationStateRefresh: () => { handled += 1; },
      isCleanWindowOpen: () => false,
      notifyWorkingSetFileChanged: () => undefined,
      invalidateBasedOnXml: () => undefined,
      scheduleTreeCacheRefresh: () => undefined,
      scheduleDecorationRefresh: () => undefined,
      onSourceFileChanged: () => undefined,
    });
    const folder: vscode.WorkspaceFolder = {
      uri: vscode.Uri.file(root),
      name: path.basename(root),
      index: 0,
    };
    const disposable = registerProjectFileWatchers({
      folder,
      onConfigurationChange: () => undefined,
      onSourceChange: (uri) => {
        rawEvents.push(uri.fsPath);
        sourceHandler(uri);
      },
      onHashCacheChange: () => undefined,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      const nestedFile = path.join(nestedRoot, 'src', 'cf', 'NestedModule.bsl');
      fs.writeFileSync(nestedFile, 'Процедура Тест()\nКонецПроцедуры\n', 'utf-8');
      await waitFor(() => rawEvents.some((filePath) => pathKey(filePath) === pathKey(nestedFile)), 8000);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.strictEqual(handled, 0);

      const ownFile = path.join(root, 'src', 'cf', 'OwnModule.bsl');
      fs.writeFileSync(ownFile, 'Процедура Своя()\nКонецПроцедуры\n', 'utf-8');
      await waitFor(() => handled > 0, 8000);
    } finally {
      disposable.dispose();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test('обработчики без предиката владельца сохраняют прежнее поведение', () => {
    const root = makeTempDir('onecdev-file-watchers-optional-');
    try {
      let configReloads = 0;
      let sourceStates = 0;
      let rescans = 0;
      const configHandler = createConfigurationChangeHandler({
        rootPath: root,
        isSuppressed: () => false,
        requestReload: () => {
          configReloads += 1;
          return Promise.resolve();
        },
        log: () => undefined,
      });
      const sourceHandler = createSourceChangeHandler({
        rootPath: root,
        isSuppressed: () => false,
        reloadQueueSourceChanged: () => false,
        scheduleChangedConfigurationStateRefresh: () => { sourceStates += 1; },
        isCleanWindowOpen: () => false,
        notifyWorkingSetFileChanged: () => undefined,
        invalidateBasedOnXml: () => undefined,
        scheduleTreeCacheRefresh: () => undefined,
        scheduleDecorationRefresh: () => undefined,
        onSourceFileChanged: () => undefined,
      });
      const hashHandler = createHashCacheChangeHandler(() => { rescans += 1; });
      configHandler(vscode.Uri.file(path.join(root, 'src', 'cf', 'Configuration.xml')));
      sourceHandler(vscode.Uri.file(path.join(root, 'src', 'cf', 'Module.bsl')));
      hashHandler(vscode.Uri.file(path.join(root, '.onecdev', 'cache', `${'c'.repeat(40)}.json`)));
      assert.strictEqual(configReloads, 1);
      assert.strictEqual(sourceStates, 1);
      assert.strictEqual(rescans, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('регистрация watcher-ов возвращает общий ресурс, который можно освободить', () => {
    const root = makeTempDir('onecdev-file-watchers-register-');
    try {
      const folder: vscode.WorkspaceFolder = {
        uri: vscode.Uri.file(root),
        name: path.basename(root),
        index: 0,
      };
      const disposable = registerProjectFileWatchers({
        folder,
        onConfigurationChange: () => undefined,
        onSourceChange: () => undefined,
        onHashCacheChange: () => undefined,
      });
      disposable.dispose();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

function createFakeGitApi(): GitApiLike & { disposeEmitters: () => void; emitOpen: () => void } {
  const stateEmitter = new vscode.EventEmitter<'uninitialized' | 'initialized'>();
  const openEmitter = new vscode.EventEmitter<never>();
  const closeEmitter = new vscode.EventEmitter<never>();
  return {
    state: 'initialized',
    repositories: [],
    onDidChangeState: stateEmitter.event,
    onDidOpenRepository: openEmitter.event,
    onDidCloseRepository: closeEmitter.event,
    emitOpen: () => { openEmitter.fire(undefined as never); },
    disposeEmitters: () => {
      stateEmitter.dispose();
      openEmitter.dispose();
      closeEmitter.dispose();
    },
  };
}

suite('ProjectGitWatcher — окно наблюдает git-корень своей папки', () => {
  let root: string;

  setup(() => {
    root = makeTempDir('onecdev-project-git-');
  });

  teardown(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('без Git API и вне репозитория передаёт null и снимает ресурсы', async () => {
    const roots: (string | null)[] = [];
    let decorations = 0;
    const watcher = new ProjectGitWatcher({
      folderPath: root,
      loadGitApi: () => Promise.resolve(undefined),
      onDecorationRefresh: () => { decorations += 1; },
      onGitRootChanged: (gitRoot) => { roots.push(gitRoot); },
    });
    const first = watcher.start();
    const second = watcher.start();
    assert.strictEqual(first, second);
    await first;
    assert.deepStrictEqual(roots, [null]);
    watcher.dispose();
    watcher.dispose();
    assert.strictEqual(decorations, 0);
  });

  test('находит git-корень и создаёт fs-наблюдатель за метаданными', async () => {
    execFileSync('git', ['init', '--quiet', root]);
    const api = createFakeGitApi();
    const roots: (string | null)[] = [];
    const watcher = new ProjectGitWatcher({
      folderPath: root,
      loadGitApi: () => Promise.resolve(api),
      onDecorationRefresh: () => undefined,
      onGitRootChanged: (gitRoot) => { roots.push(gitRoot); },
    });
    try {
      await watcher.start();
      assert.strictEqual(roots.length, 1);
      assert.strictEqual(
        pathKey(fs.realpathSync.native(roots[0] ?? '')),
        pathKey(fs.realpathSync.native(root))
      );

      // Повторное событие Git-расширения после исчезновения .git снимает прежний
      // fs-наблюдатель и сообщает об отсутствии репозитория.
      fs.rmSync(path.join(root, '.git'), { recursive: true, force: true });
      api.emitOpen();
      assert.deepStrictEqual(roots, [roots[0], null]);
    } finally {
      watcher.dispose();
      api.disposeEmitters();
    }
  });

  test('закрытие до завершения загрузки Git API не запускает наблюдатель', async () => {
    let resolveApi: ((api: GitApiLike | undefined) => void) | undefined;
    const roots: (string | null)[] = [];
    const watcher = new ProjectGitWatcher({
      folderPath: root,
      loadGitApi: () => new Promise((resolve) => { resolveApi = resolve; }),
      onDecorationRefresh: () => undefined,
      onGitRootChanged: (gitRoot) => { roots.push(gitRoot); },
    });
    const started = watcher.start();
    watcher.dispose();
    resolveApi?.(undefined);
    await started;
    assert.deepStrictEqual(roots, []);
  });
});
