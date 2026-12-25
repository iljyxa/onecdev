/**
 * Реакция на события `<корень>/Ext/ParentConfigurations.bin`: после правки файла
 * поддержки кэш `SupportInfoService` обязан перечитаться, а дерево —
 * перерисоваться, иначе индикатор поддержки (он строится из `contextValue` узлов)
 * показывает устаревший режим. Обработчики проверяются напрямую на реальной
 * выгрузке, без ожидания событий файловой системы: их доставка зависит от
 * платформенного watcher'а и дала бы недетерминированный тест.
 */
import * as assert from 'assert';
import fs from 'fs';
import * as path from 'path';
import { mock } from 'node:test';
import * as vscode from 'vscode';
import { syncDirectorySnapshot } from '../../infra/agent/DirectorySnapshot';
import { isPathInsideRoot, pathKey } from '../../infra/fs/PathKey';
import { buildSnapshotBackupDirName } from '../../infra/fs/WorkspaceTempDir';
import { SupportInfoService } from '../../infra/support/SupportInfoService';
import type { Logger } from '../../infra/support/Logger';
import {
  createParentConfigurationsHandlers,
  registerSupportWatcher,
} from '../../ui/support/SupportWatcher';
import { buildSupportFixtureRoot, CHANGES_FORBIDDEN_BIN_PATH, EXAMPLE_CF_ROOTS } from './support/realConfigFixtures';

class TestLogger implements Logger {
  readonly lines: string[] = [];

  appendLine(line: string): void {
    this.lines.push(line);
  }
}

function binPathOf(configRoot: string): string {
  return path.join(configRoot, 'Ext', 'ParentConfigurations.bin');
}

/**
 * Корень в той же форме, которую отдаёт `vscode.Uri.fsPath` (на Windows буква
 * диска в нижнем регистре). Иначе обработчики watcher'а и прямой `loadConfig`
 * в тесте адресуют один каталог разными ключами кэша `SupportInfoService`.
 */
function uriPath(target: string): string {
  return vscode.Uri.file(target).fsPath;
}

function installTestClock(): (elapsedMs: number) => void {
  const timers = new Map<number, { due: number; run: () => void }>();
  let now = 0;
  let nextTimerId = 0;

  // MockTimers недоступен в extension host минимальной поддерживаемой версии VS Code.
  mock.method(globalThis, 'setTimeout', (run: () => void, delay: number) => {
    const id = --nextTimerId;
    timers.set(id, { due: now + delay, run });
    return id;
  });
  const realClearTimeout = clearTimeout;
  mock.method(globalThis, 'clearTimeout', (timer: Parameters<typeof clearTimeout>[0]) => {
    if (typeof timer === 'number' && timer < 0) {
      timers.delete(timer);
    } else {
      realClearTimeout(timer);
    }
  });

  return (elapsedMs) => {
    now += elapsedMs;
    for (const [id, { due, run }] of timers) {
      if (due <= now) {
        timers.delete(id);
        run();
      }
    }
  };
}

suite('SupportWatcher: реакция на ParentConfigurations.bin', () => {
  let tick: (elapsedMs: number) => void;
  setup(() => { tick = installTestClock(); });
  teardown(() => mock.reset());

  test('подмена выгрузки сбрасывает кэш и обновляет дерево один раз после последнего события', () => {
    const fixture = buildSupportFixtureRoot('normal');
    const snapshot = buildSupportFixtureRoot('forbidden');
    try {
      const logger = new TestLogger();
      const supportService = new SupportInfoService(logger);
      supportService.loadConfig(uriPath(fixture.configRoot));
      logger.lines.length = 0;
      let refreshes = 0;
      const handlers = createParentConfigurationsHandlers(fixture.tempDir, supportService, () => { refreshes++; });
      assert.strictEqual(supportService.hasChangesForbidden(fixture.kontragentyXmlPath), false);

      const uri = vscode.Uri.file(binPathOf(fixture.configRoot));
      syncDirectorySnapshot(snapshot.configRoot, fixture.configRoot);
      handlers.onDelete(uri);
      tick(100);
      handlers.onChange(uri); // create
      tick(100);
      handlers.onChange(uri);
      // Запоздавшее удаление относится к старому каталогу.
      handlers.onDelete(uri);
      const backupName = buildSnapshotBackupDirName('cf', process.pid, Date.now());
      handlers.onDelete(vscode.Uri.file(binPathOf(path.join(fixture.tempDir, backupName))));
      handlers.onChange(vscode.Uri.file(binPathOf(path.join(fixture.tempDir, '.onecdev', 'import-temp', 'cf'))));
      tick(249);

      assert.strictEqual(supportService.hasChangesForbidden(fixture.kontragentyXmlPath), false);
      assert.strictEqual(refreshes, 0);
      assert.strictEqual(logger.lines.length, 0);

      tick(1);
      assert.strictEqual(supportService.hasChangesForbidden(fixture.kontragentyXmlPath), true);
      assert.strictEqual(refreshes, 1);
      assert.strictEqual(logger.lines.filter(line => line.endsWith('кэш сброшен')).length, 1);
      assert.strictEqual(logger.lines.filter(line => line.includes('загружено')).length, 1);
    } finally {
      snapshot.dispose();
      fixture.dispose();
    }
  });

  test('onChange на созданный .bin подключает данные поддержки корня', () => {
    const fixture = buildSupportFixtureRoot('forbidden');
    try {
      const binPath = binPathOf(fixture.configRoot);
      const binContent = fs.readFileSync(binPath);
      fs.rmSync(binPath);
      const supportService = new SupportInfoService(new TestLogger());
      supportService.loadConfig(uriPath(fixture.configRoot));
      let refreshes = 0;
      const handlers = createParentConfigurationsHandlers(fixture.tempDir, supportService, () => { refreshes++; });
      assert.strictEqual(supportService.hasConfigData(fixture.kontragentyXmlPath), false);

      fs.writeFileSync(binPath, binContent);
      handlers.onChange(vscode.Uri.file(binPath));
      tick(250);

      assert.strictEqual(supportService.hasConfigData(fixture.kontragentyXmlPath), true);
      assert.strictEqual(supportService.hasChangesForbidden(fixture.kontragentyXmlPath), true);
      assert.strictEqual(refreshes, 1);
    } finally {
      fixture.dispose();
    }
  });

  test('удаление .bin сбрасывает данные поддержки даже при последнем событии change', () => {
    const fixture = buildSupportFixtureRoot('forbidden');
    try {
      const supportService = new SupportInfoService(new TestLogger());
      supportService.loadConfig(uriPath(fixture.configRoot));
      let refreshes = 0;
      const handlers = createParentConfigurationsHandlers(fixture.tempDir, supportService, () => { refreshes++; });
      assert.strictEqual(supportService.hasConfigData(fixture.kontragentyXmlPath), true);

      fs.rmSync(binPathOf(fixture.configRoot));
      handlers.onDelete(vscode.Uri.file(binPathOf(fixture.configRoot)));
      handlers.onChange(vscode.Uri.file(binPathOf(fixture.configRoot)));
      tick(250);

      assert.strictEqual(supportService.hasConfigData(fixture.kontragentyXmlPath), false);
      assert.strictEqual(supportService.hasChangesForbidden(fixture.kontragentyXmlPath), false);
      assert.strictEqual(refreshes, 1);
    } finally {
      fixture.dispose();
    }
  });

  test('ошибка чтения сохраняет запрет до следующей успешной загрузки', () => {
    const fixture = buildSupportFixtureRoot('forbidden');
    try {
      const logger = new TestLogger();
      const supportService = new SupportInfoService(logger);
      supportService.loadConfig(uriPath(fixture.configRoot));
      let refreshes = 0;
      const handlers = createParentConfigurationsHandlers(fixture.tempDir, supportService, () => { refreshes++; });
      const binPath = binPathOf(fixture.configRoot);
      const uri = vscode.Uri.file(binPath);

      fs.rmSync(binPath);
      fs.mkdirSync(binPath);
      handlers.onChange(uri);
      assert.doesNotThrow(() => tick(250));
      assert.strictEqual(supportService.hasChangesForbidden(fixture.kontragentyXmlPath), true);
      assert.strictEqual(refreshes, 0);
      assert.ok(logger.lines.some(line => line.includes('не удалось прочитать')));

      fs.rmdirSync(binPath);
      fs.copyFileSync(binPathOf(EXAMPLE_CF_ROOTS['2.21']), binPath);
      handlers.onChange(uri);
      tick(250);
      assert.strictEqual(supportService.hasChangesForbidden(fixture.kontragentyXmlPath), false);
      assert.strictEqual(refreshes, 1);
    } finally {
      fixture.dispose();
    }
  });

  test('временное исчезновение корня при подмене сохраняет данные поддержки', () => {
    const fixture = buildSupportFixtureRoot('forbidden');
    try {
      const supportService = new SupportInfoService(new TestLogger());
      supportService.loadConfig(uriPath(fixture.configRoot));
      let refreshes = 0;
      const handlers = createParentConfigurationsHandlers(fixture.tempDir, supportService, () => { refreshes++; });

      fs.renameSync(fixture.configRoot, path.join(fixture.tempDir, 'backup'));
      handlers.onDelete(vscode.Uri.file(binPathOf(fixture.configRoot)));
      tick(250);

      assert.strictEqual(supportService.hasChangesForbidden(fixture.kontragentyXmlPath), true);
      assert.strictEqual(refreshes, 0);
    } finally {
      fixture.dispose();
    }
  });

  test('ENOENT при чтении уже возвращённого на место файла сохраняет данные поддержки', () => {
    const fixture = buildSupportFixtureRoot('forbidden');
    try {
      const supportService = new SupportInfoService(new TestLogger());
      supportService.loadConfig(uriPath(fixture.configRoot));
      let refreshes = 0;
      const handlers = createParentConfigurationsHandlers(fixture.tempDir, supportService, () => { refreshes++; });

      // Остальные проверки идут по реальной выгрузке. Подменяется только сбой чтения в момент rename.
      mock.method(fs, 'readFileSync', () => {
        throw Object.assign(new Error('Файл временно отсутствовал'), { code: 'ENOENT' });
      }, { times: 1 });
      handlers.onDelete(vscode.Uri.file(binPathOf(fixture.configRoot)));
      assert.doesNotThrow(() => tick(250));

      assert.strictEqual(supportService.hasChangesForbidden(fixture.kontragentyXmlPath), true);
      assert.strictEqual(refreshes, 0);
    } finally {
      fixture.dispose();
    }
  });

  test('события соседнего корня не сдвигают срок обновления', () => {
    const first = buildSupportFixtureRoot('forbidden');
    const second = buildSupportFixtureRoot('forbidden');
    try {
      const supportService = new SupportInfoService(new TestLogger());
      supportService.loadConfig(uriPath(first.configRoot));
      supportService.loadConfig(uriPath(second.configRoot));
      let refreshes = 0;
      const handlers = createParentConfigurationsHandlers(
        path.dirname(first.tempDir), supportService, () => { refreshes++; }
      );

      fs.rmSync(binPathOf(first.configRoot));
      fs.rmSync(binPathOf(second.configRoot));
      handlers.onDelete(vscode.Uri.file(binPathOf(first.configRoot)));
      tick(100);
      handlers.onDelete(vscode.Uri.file(binPathOf(second.configRoot)));
      tick(150);

      assert.strictEqual(supportService.hasConfigData(first.kontragentyXmlPath), false);
      assert.strictEqual(supportService.hasConfigData(second.kontragentyXmlPath), true);
      assert.strictEqual(refreshes, 1);

      tick(100);
      assert.strictEqual(supportService.hasConfigData(second.kontragentyXmlPath), false);
      assert.strictEqual(refreshes, 2);
    } finally {
      second.dispose();
      first.dispose();
    }
  });

  test('dispose отменяет ожидающее обновление поддержки', () => {
    const supportService = new SupportInfoService(new TestLogger());
    let refreshes = 0;
    const handlers = createParentConfigurationsHandlers(
      path.dirname(CHANGES_FORBIDDEN_BIN_PATH), supportService, () => { refreshes++; }
    );

    handlers.onChange(vscode.Uri.file(CHANGES_FORBIDDEN_BIN_PATH));
    handlers.dispose();
    tick(250);

    assert.strictEqual(refreshes, 0);
  });

  test('registerSupportWatcher отсекает событие вложенной папки по предикату владельца', () => {
    const fixture = buildSupportFixtureRoot('normal');
    const nestedConfigRoot = path.join(fixture.tempDir, 'nested', 'src', 'cf');
    fs.cpSync(fixture.configRoot, nestedConfigRoot, { recursive: true });
    const supportService = new SupportInfoService(new TestLogger());
    const loaded: string[] = [];
    const originalLoad = supportService.loadConfig.bind(supportService);
    supportService.loadConfig = (configRoot, options) => {
      loaded.push(configRoot);
      return originalLoad(configRoot, options);
    };
    type UriHandler = (uri: vscode.Uri) => void;
    const callbacks: Record<'create' | 'change' | 'delete', UriHandler[]> = {
      create: [],
      change: [],
      delete: [],
    };
    let watcherDisposed = 0;
    let createdPattern: unknown;
    const stub = {
      onDidCreate: (handler: UriHandler) => {
        callbacks.create.push(handler);
        return { dispose: () => undefined };
      },
      onDidChange: (handler: UriHandler) => {
        callbacks.change.push(handler);
        return { dispose: () => undefined };
      },
      onDidDelete: (handler: UriHandler) => {
        callbacks.delete.push(handler);
        return { dispose: () => undefined };
      },
      dispose: () => { watcherDisposed += 1; },
    } as unknown as vscode.FileSystemWatcher;
    const workspace = vscode.workspace as unknown as {
      createFileSystemWatcher: (pattern: unknown) => vscode.FileSystemWatcher;
    };
    const originalCreate = workspace.createFileSystemWatcher;
    workspace.createFileSystemWatcher = (pattern: unknown) => {
      createdPattern = pattern;
      return stub;
    };
    const folder: vscode.WorkspaceFolder = {
      uri: vscode.Uri.file(fixture.tempDir),
      name: 'parent',
      index: 0,
    };
    let refreshes = 0;
    const disposable = registerSupportWatcher(
      folder,
      supportService,
      () => { refreshes += 1; },
      (filePath) => isPathInsideRoot(nestedConfigRoot, filePath)
    );
    const fire = (kind: 'create' | 'change' | 'delete', filePath: string): void => {
      const uri = { fsPath: filePath } as vscode.Uri;
      for (const handler of callbacks[kind]) {
        handler(uri);
      }
    };
    try {
      assert.ok(createdPattern instanceof vscode.RelativePattern);
      assert.strictEqual(createdPattern.pattern, '**/Ext/ParentConfigurations.bin');
      const nestedBin = binPathOf(nestedConfigRoot);
      fire('create', nestedBin);
      fire('change', nestedBin);
      fire('delete', nestedBin);
      tick(250);
      assert.deepStrictEqual(loaded, []);
      assert.strictEqual(refreshes, 0);

      fire('change', binPathOf(fixture.configRoot));
      tick(250);
      assert.strictEqual(loaded.length, 1);
      assert.strictEqual(pathKey(loaded[0]), pathKey(fixture.configRoot));
      assert.strictEqual(refreshes, 1);
      disposable.dispose();
      assert.strictEqual(watcherDisposed, 1);
    } finally {
      disposable.dispose();
      workspace.createFileSystemWatcher = originalCreate;
      fixture.dispose();
    }
  });

  test('отложенная загрузка перепроверяет предикат владельца перед чтением конфигурации', () => {
    const fixture = buildSupportFixtureRoot('normal');
    const supportService = new SupportInfoService(new TestLogger());
    const loaded: string[] = [];
    const originalLoad = supportService.loadConfig.bind(supportService);
    supportService.loadConfig = (configRoot, options) => {
      loaded.push(configRoot);
      return originalLoad(configRoot, options);
    };
    type UriHandler = (uri: vscode.Uri) => void;
    const changeHandlers: UriHandler[] = [];
    let watcherDisposed = 0;
    const stub = {
      onDidCreate: () => ({ dispose: () => undefined }),
      onDidChange: (handler: UriHandler) => {
        changeHandlers.push(handler);
        return { dispose: () => undefined };
      },
      onDidDelete: () => ({ dispose: () => undefined }),
      dispose: () => { watcherDisposed += 1; },
    } as unknown as vscode.FileSystemWatcher;
    const workspace = vscode.workspace as unknown as {
      createFileSystemWatcher: (pattern: unknown) => vscode.FileSystemWatcher;
    };
    const originalCreate = workspace.createFileSystemWatcher;
    workspace.createFileSystemWatcher = () => stub;
    let foreign = false;
    let refreshes = 0;
    const folder: vscode.WorkspaceFolder = {
      uri: vscode.Uri.file(fixture.tempDir),
      name: 'parent',
      index: 0,
    };
    const disposable = registerSupportWatcher(
      folder,
      supportService,
      () => { refreshes += 1; },
      () => foreign
    );
    try {
      const uri = { fsPath: binPathOf(fixture.configRoot) } as vscode.Uri;
      for (const handler of changeHandlers) {
        handler(uri);
      }
      foreign = true;
      tick(250);
      assert.deepStrictEqual(loaded, []);
      assert.strictEqual(refreshes, 0);

      disposable.dispose();
      assert.strictEqual(watcherDisposed, 1);
      tick(250);
      assert.deepStrictEqual(loaded, []);
      assert.strictEqual(refreshes, 0);
    } finally {
      disposable.dispose();
      workspace.createFileSystemWatcher = originalCreate;
      fixture.dispose();
    }
  });

  test('registerSupportWatcher возвращает собственный ресурс папки и отменяет таймеры при dispose', () => {
    const fixture = buildSupportFixtureRoot('normal');
    try {
      const workspaceFolder: vscode.WorkspaceFolder = {
        uri: vscode.Uri.file(fixture.tempDir),
        name: path.basename(fixture.tempDir),
        index: 0,
      };

      const disposable = registerSupportWatcher(
        workspaceFolder,
        new SupportInfoService(new TestLogger()),
        () => undefined
      );
      assert.strictEqual(typeof disposable.dispose, 'function');
      disposable.dispose();
    } finally {
      fixture.dispose();
    }
  });
});
