import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ConfigurationDumpRequest } from '../../infra/agent';
import type { SecretStore } from '../../infra/ai/AiSecretStorage';
import { buildScopeKey, computeFileHash, saveHashCache } from '../../infra/cache/HashCache';
import { ProjectSecretStorage } from '../../infra/environment/ProjectSecretStorage';
import { ConfigurationOperationGuard } from '../../infra/process/ConfigurationOperationGuard';
import { resolveObjectScope } from '../../infra/repository/RepositoryObjectScope';
import { RepositoryService, type RepositoryTarget } from '../../infra/repository/RepositoryService';
import type { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';
import { OnecGitContentProvider, ONEC_GIT_SCHEME } from '../../ui/git/OnecGitContentProvider';
import { ONEC_REPOSITORY_SCHEME, OnecRepositoryContentProvider } from '../../ui/git/OnecRepositoryContentProvider';
import { formatFileCompareTitle, isFileInsideRoot, resolveFileCompareSource } from '../../ui/commands/fileCompare/fileCompareSource';
import { loadRepositoryFileReference, resolveRepositoryFileScope } from '../../ui/commands/fileCompare/RepositoryFileReference';
import {
  DEFAULT_FILE_COMPARE_DEPS,
  FILE_COMPARE_AVAILABLE_CONTEXT,
  FILE_COMPARE_COMMAND,
  FileCompareController,
  registerFileCompareCommands,
  type FileCompareDeps,
} from '../../ui/commands/fileCompare/FileCompareController';
import type { RepositoryFileSyncDeps, RepositoryFileSyncServices } from '../../ui/commands/repository/RepositoryFileSyncShared';

const EXAMPLE_CF = path.resolve(__dirname, '../../../example/2.21/src/cf');
const CATALOG = 'Справочник.Валюты';
const CATALOG_XML_REL = 'Catalogs/Валюты.xml';
const MODULE_REL = 'Catalogs/Валюты/Ext/ObjectModule.bsl';

function makeWritableRecursive(target: string): void {
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(target);
  } catch {
    return;
  }
  try {
    fs.chmodSync(target, stats.isDirectory() ? 0o777 : 0o666);
  } catch {
    // каталог мог исчезнуть между проверками
  }
  if (!stats.isDirectory()) {
    return;
  }
  for (const entry of fs.readdirSync(target)) {
    makeWritableRecursive(path.join(target, entry));
  }
}

function removeTempDir(target: string): void {
  try {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    return;
  } catch {
    // на Windows файлы git-объектов бывают read-only — снимаем атрибут и повторяем
  }
  makeWritableRecursive(target);
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function createFakeSecretStore(): SecretStore {
  const map = new Map<string, string>();
  return {
    get: (key: string) => Promise.resolve(map.get(key)),
    store: (key: string, value: string) => { map.set(key, value); return Promise.resolve(); },
    delete: (key: string) => { map.delete(key); return Promise.resolve(); },
  };
}

function notCalled(name: string): (...args: unknown[]) => never {
  return () => {
    throw new Error(`"${name}" не должен вызываться в этом сценарии`);
  };
}

interface WorkspaceHarness {
  workspaceRoot: string;
  configRoot: string;
  target: RepositoryTarget;
  repositoryService: RepositoryService;
  guard: ConfigurationOperationGuard;
  services: RepositoryFileSyncServices;
  outputLines: string[];
  dispose(): void;
}

function createServices(workspaceRoot: string, repositoryService: RepositoryService, guard: ConfigurationOperationGuard): {
  services: RepositoryFileSyncServices;
  outputLines: string[];
} {
  const outputLines: string[] = [];
  const services: RepositoryFileSyncServices = {
    configurationOperationGuard: guard,
    workspaceFolder: { uri: vscode.Uri.file(workspaceRoot), name: 'test', index: 0 },
    outputChannel: { appendLine: (line: string) => outputLines.push(line) } as unknown as vscode.OutputChannel,
    repositoryService,
    projectSecretStorage: {} as unknown as RepositoryFileSyncServices['projectSecretStorage'],
    supportService: undefined,
    suppressConfigurationReloadForFiles: () => undefined,
    markChangedConfigurationByFiles: () => undefined,
    treeProvider: { refresh: () => undefined, refreshCacheForFiles: () => true } as unknown as MetadataTreeProvider,
    refreshActionsView: () => undefined,
    reloadEntries: () => Promise.resolve(),
  };
  return { services, outputLines };
}

function createRepositoryHarness(sourceRoot: string = EXAMPLE_CF): WorkspaceHarness {
  const workspaceRoot = vscode.Uri.file(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-file-compare-')))).fsPath;
  const configRoot = path.join(workspaceRoot, 'src', 'cf');
  fs.mkdirSync(path.dirname(configRoot), { recursive: true });
  fs.cpSync(sourceRoot, configRoot, { recursive: true });
  const repositoryService = new RepositoryService(
    workspaceRoot,
    new ProjectSecretStorage(createFakeSecretStore(), workspaceRoot)
  );
  const target: RepositoryTarget = { configRoot, configKind: 'cf', displayName: 'ТорговыйУчет' };
  const guard = new ConfigurationOperationGuard();
  const { services, outputLines } = createServices(workspaceRoot, repositoryService, guard);
  return {
    workspaceRoot,
    configRoot,
    target,
    repositoryService,
    guard,
    services,
    outputLines,
    dispose: () => removeTempDir(workspaceRoot),
  };
}

async function connectRepository(harness: WorkspaceHarness): Promise<void> {
  await harness.repositoryService.saveBinding(harness.target, {
    repoPath: '\\\\repo\\storage',
    repoUser: 'tester',
    repoPassword: 'secret',
  });
  harness.repositoryService.setConnected(harness.target, true);
}

function seedHashCache(harness: WorkspaceHarness, files: Record<string, string>): void {
  saveHashCache(harness.workspaceRoot, {
    schemaVersion: 1,
    scopeKey: buildScopeKey('cf', harness.configRoot, ''),
    generatedAt: '',
    files,
  });
}

function makeDumpDir(files: Record<string, string>): { dir: string; dispose(): void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-file-compare-dump-'));
  for (const [rel, content] of Object.entries(files)) {
    const filePath = path.join(dir, rel);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, 'utf-8');
  }
  return {
    dir,
    dispose: () => removeTempDir(dir),
  };
}

function repositoryReferenceDeps(overrides: Partial<Pick<RepositoryFileSyncDeps, 'dumpToTemp' | 'notifyBusy'>> = {}): Pick<RepositoryFileSyncDeps, 'dumpToTemp' | 'notifyBusy'> {
  return {
    dumpToTemp: notCalled('dumpToTemp'),
    notifyBusy: () => undefined,
    ...overrides,
  };
}

function fileCompareDeps(overrides: Partial<FileCompareDeps> = {}): FileCompareDeps {
  return {
    dumpToTemp: notCalled('dumpToTemp'),
    notifyBusy: () => undefined,
    notifyError: () => undefined,
    openDiff: () => Promise.resolve(),
    ...overrides,
  };
}

function gitCommand(repo: string, args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf-8' });
}

interface GitFixture {
  root: string;
  file: string;
  dispose(): void;
}

function createGitFixture(): GitFixture {
  const root = vscode.Uri.file(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-file-compare-git-')))).fsPath;
  const file = path.join(root, 'Module.bsl');
  fs.writeFileSync(file, 'версия HEAD\n', 'utf-8');
  gitCommand(root, ['init', '-q']);
  gitCommand(root, ['config', 'user.email', 'test@test.local']);
  gitCommand(root, ['config', 'user.name', 'test']);
  gitCommand(root, ['add', '-A']);
  gitCommand(root, ['commit', '-q', '-m', 'baseline']);
  return {
    root,
    file,
    dispose: () => removeTempDir(root),
  };
}

suite('fileCompareSource — выбор источника эталонной версии', () => {
  test('isFileInsideRoot: внутри true, сам корень и внешний путь false, корень ФС с хвостовым разделителем', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-file-compare-inside-'));
    try {
      assert.strictEqual(isFileInsideRoot(path.join(root, 'Module.bsl'), root), true);
      assert.strictEqual(isFileInsideRoot(root, root), false);
      assert.strictEqual(isFileInsideRoot(path.join(path.dirname(root), 'other.bsl'), root), false);
      assert.strictEqual(isFileInsideRoot(path.join(root, 'Module.bsl'), path.parse(root).root), true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('formatFileCompareTitle содержит источник', () => {
    assert.strictEqual(formatFileCompareTitle('Module.bsl', 'хранилище 1С'), 'Module.bsl (хранилище 1С ↔ текущий файл)');
  });

  test('только хранилище → repository; хранилище и Git одновременно → приоритет хранилища', async () => {
    const harness = createRepositoryHarness();
    try {
      const filePath = path.join(harness.configRoot, MODULE_REL);
      const gitRoot = path.join(harness.workspaceRoot, 'git-root');
      await connectRepository(harness);

      const onlyRepository = resolveFileCompareSource(filePath, harness.repositoryService, null);
      assert.ok(onlyRepository?.kind === 'repository');
      assert.strictEqual(onlyRepository.target.configRoot, harness.configRoot);

      const both = resolveFileCompareSource(filePath, harness.repositoryService, gitRoot);
      assert.strictEqual(both?.kind, 'repository');
    } finally {
      harness.dispose();
    }
  });

  test('только Git → git; ни одного источника → null; файл вне Git-корня не относится к нему', async () => {
    const harness = createRepositoryHarness();
    try {
      const filePath = path.join(harness.configRoot, MODULE_REL);
      const gitRoot = harness.workspaceRoot;

      const onlyGit = resolveFileCompareSource(filePath, harness.repositoryService, gitRoot);
      assert.deepStrictEqual(onlyGit, { kind: 'git', gitRoot });

      assert.strictEqual(resolveFileCompareSource(filePath, harness.repositoryService, null), null);
      const outsideConfig = path.join(harness.workspaceRoot, 'вне-конфигурации.bsl');
      assert.deepStrictEqual(resolveFileCompareSource(outsideConfig, harness.repositoryService, gitRoot), { kind: 'git', gitRoot });
      assert.strictEqual(resolveFileCompareSource(outsideConfig, harness.repositoryService, null), null);
      assert.strictEqual(resolveFileCompareSource(filePath, harness.repositoryService, path.join(os.tmpdir(), 'чужой-репозиторий')), null);

      await connectRepository(harness);
      harness.repositoryService.setConnected(harness.target, false);
      const disconnectedWithGit = resolveFileCompareSource(filePath, harness.repositoryService, gitRoot);
      assert.strictEqual(disconnectedWithGit?.kind, 'git');
    } finally {
      harness.dispose();
    }
  });

  test('файл без единицы хранилища сравнивается с Git даже при активном подключении', async () => {
    const harness = createRepositoryHarness();
    try {
      await connectRepository(harness);
      const readme = path.join(harness.configRoot, 'readme.txt');
      fs.writeFileSync(readme, 'Документация проекта');
      const gitRoot = harness.workspaceRoot;
      assert.deepStrictEqual(resolveFileCompareSource(readme, harness.repositoryService, gitRoot), { kind: 'git', gitRoot });
      assert.strictEqual(resolveFileCompareSource(readme, harness.repositoryService, null), null);
    } finally {
      harness.dispose();
    }
  });
});

suite('OnecRepositoryContentProvider — содержимое эталонной версии хранилища', () => {
  test('закрытие документа освобождает только его эталонную версию', () => {
    const provider = new OnecRepositoryContentProvider();
    const first = provider.store('/project/Module.bsl', 'первая версия');
    const second = provider.store('/project/Module.bsl', 'вторая версия');

    provider.release(first.with({ scheme: 'file' }));
    provider.release(first.with({ query: '' }));
    assert.strictEqual(provider.provideTextDocumentContent(first), 'первая версия');
    provider.release(first);
    assert.strictEqual(provider.provideTextDocumentContent(first), '');
    assert.strictEqual(provider.provideTextDocumentContent(second), 'вторая версия');
  });

  test('store сохраняет содержимое, URI кодирует схему и имя файла', () => {
    const provider = new OnecRepositoryContentProvider();
    const uri = provider.store('/project/src/cf/Catalogs/Валюты/Ext/ObjectModule.bsl', 'версия хранилища');

    assert.strictEqual(uri.scheme, ONEC_REPOSITORY_SCHEME);
    assert.ok(uri.path.endsWith('ObjectModule.bsl'));
    assert.strictEqual(provider.provideTextDocumentContent(uri), 'версия хранилища');
  });

  test('URI без ключа и с неизвестным ключом дают пустое содержимое', () => {
    const provider = new OnecRepositoryContentProvider();
    const withoutKey = vscode.Uri.from({ scheme: ONEC_REPOSITORY_SCHEME, path: '/Module.bsl' });
    const unknownKey = vscode.Uri.from({ scheme: ONEC_REPOSITORY_SCHEME, path: '/Module.bsl', query: 'key=999' });

    assert.strictEqual(provider.provideTextDocumentContent(withoutKey), '');
    assert.strictEqual(provider.provideTextDocumentContent(unknownKey), '');
  });
});

suite('RepositoryLockSnapshotStore.readSnapshotFile — чтение версии из снимка', () => {
  test('нет снимка → undefined; снимок без файла → null; снимок с файлом → содержимое', () => {
    const harness = createRepositoryHarness();
    try {
      const snapshots = harness.repositoryService.snapshots;
      const filePath = path.join(harness.configRoot, MODULE_REL);
      const rel = MODULE_REL;
      const scope = resolveObjectScope(harness.configRoot, CATALOG, harness.target, 'unit');
      assert.ok(scope);

      assert.strictEqual(snapshots.readSnapshotFile(harness.target, CATALOG, scope, rel), undefined);

      snapshots.captureFromDirectory(harness.target, CATALOG, harness.configRoot, scope);
      const content = fs.readFileSync(filePath, 'utf-8');
      assert.strictEqual(snapshots.readSnapshotFile(harness.target, CATALOG, scope, rel), content);
      assert.strictEqual(snapshots.readSnapshotFile(harness.target, CATALOG, scope, 'Catalogs/Валюты/Ext/Новый.bsl'), null);
    } finally {
      harness.dispose();
    }
  });

  test('глубокий снимок (tree) читается областью unit только по файлам этой области', () => {
    const harness = createRepositoryHarness();
    try {
      const fullName = 'Справочник.Контрагенты';
      const snapshots = harness.repositoryService.snapshots;
      const treeScope = resolveObjectScope(harness.configRoot, fullName, harness.target, 'tree');
      const unitScope = resolveObjectScope(harness.configRoot, fullName, harness.target, 'unit');
      assert.ok(treeScope && unitScope);
      snapshots.captureFromDirectory(harness.target, fullName, harness.configRoot, treeScope);

      assert.strictEqual(
        snapshots.readSnapshotFile(harness.target, fullName, unitScope, 'Catalogs/Контрагенты/Forms/ФормаЭлемента/Ext/Form.xml'),
        null
      );
      assert.strictEqual(
        snapshots.readSnapshotFile(harness.target, fullName, unitScope, 'Catalogs/Контрагенты.xml'),
        fs.readFileSync(path.join(harness.configRoot, 'Catalogs/Контрагенты.xml'), 'utf-8')
      );
    } finally {
      harness.dispose();
    }
  });
});

suite('RepositoryService — onDidChangeConnection', () => {
  test('saveBinding/setConnected/clearBinding уведомляют подписчиков, dispose отключает, сбой подписчика не ломает остальных', async () => {
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-repo-connection-'));
    const configRoot = path.join(workspaceRoot, 'src', 'cf');
    fs.mkdirSync(configRoot, { recursive: true });
    fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), '<MetaDataObject><Name>Тест</Name></MetaDataObject>', 'utf-8');
    const service = new RepositoryService(
      workspaceRoot,
      new ProjectSecretStorage(createFakeSecretStore(), workspaceRoot)
    );
    const target: RepositoryTarget = { configRoot, configKind: 'cf', displayName: 'Тест' };
    try {
      const events: RepositoryTarget[] = [];
      const subscription = service.onDidChangeConnection((changed) => events.push(changed));
      let secondListenerCalls = 0;
      service.onDidChangeConnection(() => { throw new Error('сбой подписчика'); });
      service.onDidChangeConnection(() => { secondListenerCalls += 1; });

      await service.saveBinding(target, { repoPath: '\\\\repo\\storage', repoUser: 'tester', repoPassword: 'secret' });
      service.setConnected(target, false);
      await service.clearBinding(target);

      assert.deepStrictEqual(events, [target, target, target]);
      assert.strictEqual(secondListenerCalls, 3);

      subscription.dispose();
      service.setConnected(target, true);
      assert.strictEqual(events.length, 3, 'после dispose подписка не должна получать события');
    } finally {
      removeTempDir(workspaceRoot);
    }
  });
});

suite('RepositoryFileReference — версия файла из хранилища', () => {
  test('resolveRepositoryFileScope и загрузка: файл вне типов метаданных и без XML единицы → ошибка', async () => {
    const harness = createRepositoryHarness();
    try {
      const readme = path.join(harness.configRoot, 'readme.txt');
      assert.strictEqual(resolveRepositoryFileScope(harness.target, readme), null);
      assert.deepStrictEqual(
        await loadRepositoryFileReference(harness.target, readme, harness.services, repositoryReferenceDeps()),
        { status: 'error', reason: 'файл не относится к объектам хранилища' }
      );
      assert.strictEqual(
        resolveRepositoryFileScope(harness.target, path.join(harness.configRoot, 'Catalogs', 'НетXml', 'Ext', 'Module.bsl')),
        null
      );
      const valid = resolveRepositoryFileScope(harness.target, path.join(harness.configRoot, MODULE_REL));
      assert.ok(valid);
      assert.strictEqual(valid.fullName, CATALOG);
      assert.strictEqual(valid.rel, MODULE_REL);
    } finally {
      harness.dispose();
    }
  });

  test('снимок изменённого файла возвращает версию хранилища без выгрузки', async () => {
    const harness = createRepositoryHarness();
    try {
      const filePath = path.join(harness.configRoot, MODULE_REL);
      const snapshotContent = fs.readFileSync(filePath, 'utf-8');
      const scope = resolveObjectScope(harness.configRoot, CATALOG, harness.target, 'unit');
      assert.ok(scope);
      harness.repositoryService.snapshots.captureFromProject(harness.target, CATALOG, scope);
      fs.writeFileSync(filePath, 'локальная правка текущего файла', 'utf-8');

      const result = await loadRepositoryFileReference(harness.target, filePath, harness.services, repositoryReferenceDeps());

      assert.deepStrictEqual(result, { status: 'ready', content: snapshotContent });
    } finally {
      harness.dispose();
    }
  });

  test('новый файл отсутствует в снимке → представлен как добавленный (content: null)', async () => {
    const harness = createRepositoryHarness();
    try {
      const scope = resolveObjectScope(harness.configRoot, CATALOG, harness.target, 'unit');
      assert.ok(scope);
      harness.repositoryService.snapshots.captureFromProject(harness.target, CATALOG, scope);
      const newFile = path.join(harness.configRoot, 'Catalogs/Валюты/Ext/Новый.bsl');
      fs.writeFileSync(newFile, 'новый локальный файл', 'utf-8');

      const result = await loadRepositoryFileReference(harness.target, newFile, harness.services, repositoryReferenceDeps());

      assert.deepStrictEqual(result, { status: 'ready', content: null });
    } finally {
      harness.dispose();
    }
  });

  test('ошибка чтения копии снимка → ошибка эталонной версии', async () => {
    const harness = createRepositoryHarness();
    try {
      const filePath = path.join(harness.configRoot, MODULE_REL);
      const scope = resolveObjectScope(harness.configRoot, CATALOG, harness.target, 'unit');
      assert.ok(scope);
      harness.repositoryService.snapshots.captureFromProject(harness.target, CATALOG, scope);
      const snapshotDir = harness.repositoryService.snapshots.resolveSnapshotDir(harness.target, CATALOG);
      fs.rmSync(path.join(snapshotDir, 'files', MODULE_REL));

      const result = await loadRepositoryFileReference(harness.target, filePath, harness.services, repositoryReferenceDeps());

      assert.ok(result.status === 'error');
      assert.ok(result.reason.length > 0);
    } finally {
      harness.dispose();
    }
  });

  test('манифест рекурсивного корня: новый файл вне манифеста → добавленный; файл из манифеста читается из снимка', async () => {
    const harness = createRepositoryHarness();
    try {
      const modulePath = path.join(harness.configRoot, MODULE_REL);
      const moduleContent = fs.readFileSync(modulePath, 'utf-8');
      const scope = resolveObjectScope(harness.configRoot, CATALOG, harness.target, 'unit');
      assert.ok(scope);
      harness.repositoryService.snapshots.captureRootManifest(harness.target);
      harness.repositoryService.snapshots.captureFromProject(harness.target, CATALOG, scope);
      const newFile = path.join(harness.configRoot, 'Catalogs/Валюты/Ext/Новый.bsl');
      fs.writeFileSync(newFile, 'новый файл', 'utf-8');

      assert.deepStrictEqual(
        await loadRepositoryFileReference(harness.target, newFile, harness.services, repositoryReferenceDeps()),
        { status: 'ready', content: null }
      );
      assert.deepStrictEqual(
        await loadRepositoryFileReference(harness.target, modulePath, harness.services, repositoryReferenceDeps()),
        { status: 'ready', content: moduleContent }
      );
    } finally {
      harness.dispose();
    }
  });

  test('нет снимка: частичная выгрузка единицы возвращает изменённый файл и освобождает временный каталог', async () => {
    const harness = createRepositoryHarness();
    try {
      const filePath = path.join(harness.configRoot, MODULE_REL);
      seedHashCache(harness, { [CATALOG_XML_REL]: computeFileHash(path.join(harness.configRoot, CATALOG_XML_REL)) });
      const dump = makeDumpDir({
        [CATALOG_XML_REL]: '<MetaDataObject/>',
        'Catalogs/Валюты/Ext/ManagerModule.bsl': 'модуль менеджера',
        [MODULE_REL]: 'версия хранилища',
      });
      const requests: ConfigurationDumpRequest[] = [];
      const deps = repositoryReferenceDeps({
        dumpToTemp: (_target, request) => {
          requests.push(request);
          return Promise.resolve({ ok: true, dir: dump.dir, dispose: () => dump.dispose() });
        },
      });

      const result = await loadRepositoryFileReference(harness.target, filePath, harness.services, deps);

      assert.deepStrictEqual(result, { status: 'ready', content: 'версия хранилища' });
      assert.deepStrictEqual(requests, [{ mode: 'partial', fullNames: [CATALOG] }]);
      assert.strictEqual(fs.existsSync(dump.dir), false, 'временный каталог выгрузки должен быть удалён');
      assert.strictEqual(harness.guard.isBusy, false);
    } finally {
      harness.dispose();
    }
  });

  test('нет снимка: файл отсутствует в выгрузке существующей единицы → добавленный', async () => {
    const harness = createRepositoryHarness();
    try {
      const newFile = path.join(harness.configRoot, 'Catalogs/Валюты/Ext/Новый.bsl');
      fs.writeFileSync(newFile, 'новый файл', 'utf-8');
      const dump = makeDumpDir({
        [CATALOG_XML_REL]: '<MetaDataObject/>',
        [MODULE_REL]: 'версия хранилища',
      });
      const deps = repositoryReferenceDeps({
        dumpToTemp: () => Promise.resolve({ ok: true, dir: dump.dir, dispose: () => dump.dispose() }),
      });

      const result = await loadRepositoryFileReference(harness.target, newFile, harness.services, deps);

      assert.deepStrictEqual(result, { status: 'ready', content: null });
      assert.strictEqual(fs.existsSync(dump.dir), false);
    } finally {
      harness.dispose();
    }
  });

  test('единица без XML в хеш-кэше считается новой и не выгружается; корневой файл при непустом кэше выгружается', async () => {
    const harness = createRepositoryHarness();
    try {
      const configXml = path.join(harness.configRoot, 'Configuration.xml');
      seedHashCache(harness, { 'Configuration.xml': computeFileHash(configXml) });
      const newXml = path.join(harness.configRoot, 'Catalogs', 'НовыйОбъект.xml');
      fs.writeFileSync(newXml, '<MetaDataObject><Catalog><Name>НовыйОбъект</Name></Catalog></MetaDataObject>', 'utf-8');

      const newResult = await loadRepositoryFileReference(harness.target, newXml, harness.services, repositoryReferenceDeps());
      assert.deepStrictEqual(newResult, { status: 'ready', content: null });

      const dump = makeDumpDir({ 'Configuration.xml': 'версия хранилища корня' });
      let requestedName = '';
      const rootResult = await loadRepositoryFileReference(harness.target, configXml, harness.services, repositoryReferenceDeps({
        dumpToTemp: (_target, request) => {
          requestedName = request.mode === 'partial' ? request.fullNames[0] ?? '' : '';
          return Promise.resolve({ ok: true, dir: dump.dir, dispose: () => dump.dispose() });
        },
      }));
      assert.deepStrictEqual(rootResult, { status: 'ready', content: 'версия хранилища корня' });
      assert.strictEqual(requestedName, 'Конфигурация.ТорговыйУчет');
    } finally {
      harness.dispose();
    }
  });

  test('guard занят → busy и уведомление без выгрузки; аренда держателя остаётся', async () => {
    const harness = createRepositoryHarness();
    try {
      const filePath = path.join(harness.configRoot, MODULE_REL);
      const lease = harness.guard.tryAcquire('Импорт конфигураций');
      assert.ok(lease);
      let busyMessage = '';
      const result = await loadRepositoryFileReference(
        harness.target,
        filePath,
        harness.services,
        repositoryReferenceDeps({ notifyBusy: (message) => { busyMessage = message; } })
      );

      assert.deepStrictEqual(result, { status: 'busy' });
      assert.ok(busyMessage.includes('Импорт конфигураций'));
      assert.strictEqual(harness.guard.heldBy, 'Импорт конфигураций');
      lease.release();
    } finally {
      harness.dispose();
    }
  });

  test('сбой выгрузки (ok:false) → ошибка с причиной', async () => {
    const harness = createRepositoryHarness();
    try {
      const filePath = path.join(harness.configRoot, MODULE_REL);
      const result = await loadRepositoryFileReference(
        harness.target,
        filePath,
        harness.services,
        repositoryReferenceDeps({ dumpToTemp: () => Promise.resolve({ ok: false, reason: 'rc=1: нет объекта' }) })
      );

      assert.deepStrictEqual(result, { status: 'error', reason: 'rc=1: нет объекта' });
      assert.strictEqual(harness.guard.isBusy, false);
    } finally {
      harness.dispose();
    }
  });

  test('исключение Error и не-Error при выгрузке → ошибка с текстом', async () => {
    const harness = createRepositoryHarness();
    try {
      const filePath = path.join(harness.configRoot, MODULE_REL);
      const errorResult = await loadRepositoryFileReference(
        harness.target,
        filePath,
        harness.services,
        repositoryReferenceDeps({ dumpToTemp: () => Promise.reject(new Error('сбой выгрузки')) })
      );
      assert.deepStrictEqual(errorResult, { status: 'error', reason: 'сбой выгрузки' });

      const stringResult = await loadRepositoryFileReference(
        harness.target,
        filePath,
        harness.services,
        repositoryReferenceDeps({
          // Проверяем ветку не-Error причины: реальный вызов может бросить не Error.
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
          dumpToTemp: () => Promise.reject('строковый сбой'),
        })
      );
      assert.deepStrictEqual(stringResult, { status: 'error', reason: 'строковый сбой' });
    } finally {
      harness.dispose();
    }
  });
});

suite('FileCompareController — команда и контекст доступности', function () {
  this.timeout(15_000);
  test('refreshContext обновляет контекст для файла и скрывает для не-файла/без источника; DEFAULT_FILE_COMPARE_DEPS открывает vscode.diff', async () => {
    const gitFixture = createGitFixture();
    const harness = createRepositoryHarness();
    const originalExecuteCommand = vscode.commands.executeCommand;
    const commands = vscode.commands as { executeCommand: typeof vscode.commands.executeCommand };
    try {
      const repositoryService = new RepositoryService(
        harness.workspaceRoot,
        new ProjectSecretStorage(createFakeSecretStore(), harness.workspaceRoot)
      );
      const services = createServices(harness.workspaceRoot, repositoryService, new ConfigurationOperationGuard()).services;
      const provider = new OnecRepositoryContentProvider();
      const controller = new FileCompareController(services, () => gitFixture.root, provider, fileCompareDeps());
      const filePath = path.join(gitFixture.root, 'Module.bsl');
      const contexts: unknown[][] = [];
      commands.executeCommand = ((command: string, ...args: unknown[]) => {
        contexts.push([command, ...args]);
        return Promise.resolve(undefined);
      }) as typeof vscode.commands.executeCommand;

      controller.refreshContext({ document: { uri: vscode.Uri.file(filePath) } } as unknown as vscode.TextEditor);
      controller.refreshContext({ document: { uri: vscode.Uri.parse('untitled:БезИмени') } } as unknown as vscode.TextEditor);
      controller.refreshContext({ document: { uri: vscode.Uri.file(path.join(harness.configRoot, MODULE_REL)) } } as unknown as vscode.TextEditor);
      controller.refreshContext();
      assert.deepStrictEqual(contexts, [
        ['setContext', FILE_COMPARE_AVAILABLE_CONTEXT, true],
        ['setContext', FILE_COMPARE_AVAILABLE_CONTEXT, false],
        ['setContext', FILE_COMPARE_AVAILABLE_CONTEXT, false],
        ['setContext', FILE_COMPARE_AVAILABLE_CONTEXT, false],
      ]);

      const original = vscode.Uri.parse('onec-git:/Module.bsl');
      const modified = vscode.Uri.file(filePath);
      const diffArgs: unknown[] = [];
      commands.executeCommand = ((command: string, ...args: unknown[]) => {
        diffArgs.push([command, ...args]);
        return Promise.resolve(undefined);
      }) as typeof vscode.commands.executeCommand;
      await DEFAULT_FILE_COMPARE_DEPS.openDiff(original, modified, 'заголовок');
      assert.deepStrictEqual(diffArgs, [['vscode.diff', original, modified, 'заголовок']]);
    } finally {
      commands.executeCommand = originalExecuteCommand;
      gitFixture.dispose();
      harness.dispose();
    }
  });

  test('Git: слева HEAD через OnecGitContentProvider, справа текущий файл; новый файл в HEAD пустой', async () => {
    const fixture = createGitFixture();
    try {
      const repositoryService = new RepositoryService(
        fixture.root,
        new ProjectSecretStorage(createFakeSecretStore(), fixture.root)
      );
      const services = createServices(fixture.root, repositoryService, new ConfigurationOperationGuard()).services;
      const provider = new OnecRepositoryContentProvider();
      const opened: { original: vscode.Uri; modified: vscode.Uri; title: string }[] = [];
      const controller = new FileCompareController(
        services,
        () => fixture.root,
        provider,
        fileCompareDeps({
          openDiff: (original, modified, title) => {
            opened.push({ original, modified, title });
            return Promise.resolve();
          },
        })
      );
      fs.appendFileSync(fixture.file, '\nлокальная правка\n', 'utf-8');

      await controller.run(vscode.Uri.file(fixture.file));

      assert.strictEqual(opened.length, 1);
      const first = opened[0];
      assert.strictEqual(first.original.scheme, ONEC_GIT_SCHEME);
      assert.strictEqual(first.modified.fsPath, fixture.file);
      assert.ok(first.title.includes('Git'));
      const gitProvider = new OnecGitContentProvider();
      assert.strictEqual(gitProvider.provideTextDocumentContent(first.original), 'версия HEAD\n');

      const newFile = path.join(fixture.root, 'Новый.bsl');
      fs.writeFileSync(newFile, 'новый файл\n', 'utf-8');
      await controller.run(vscode.Uri.file(newFile));
      assert.strictEqual(opened.length, 2);
      assert.strictEqual(gitProvider.provideTextDocumentContent(opened[1].original), '');
    } finally {
      fixture.dispose();
    }
  });

  test('несохранённые изменения открытого документа попадают в правую сторону сравнения', async () => {
    const fixture = createGitFixture();
    const repositoryService = new RepositoryService(
      fixture.root,
      new ProjectSecretStorage(createFakeSecretStore(), fixture.root)
    );
    const services = createServices(fixture.root, repositoryService, new ConfigurationOperationGuard()).services;
    try {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(fixture.file));
      const editor = await vscode.window.showTextDocument(document, { preview: false });
      await editor.edit((builder) => builder.insert(new vscode.Position(0, 0), '// несохранённая правка\n'));
      assert.ok(document.isDirty);

      let opened: { original: vscode.Uri; modified: vscode.Uri; title: string } | undefined;
      const controller = new FileCompareController(
        services,
        () => fixture.root,
        new OnecRepositoryContentProvider(),
        fileCompareDeps({
          openDiff: (original, modified, title) => {
            opened = { original, modified, title };
            return Promise.resolve();
          },
        })
      );
      await controller.run(vscode.Uri.file(fixture.file));

      assert.ok(opened);
      assert.strictEqual(opened.modified.fsPath, fixture.file);
      assert.ok(!fs.readFileSync(fixture.file, 'utf-8').includes('несохранённая правка'), 'на диске правка не сохранена');
      const openDocument = vscode.workspace.textDocuments.find((item) => item.uri.fsPath === fixture.file);
      assert.ok(openDocument?.getText().includes('несохранённая правка'), 'правая сторона берёт открытый документ с несохранёнными правками');
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    } finally {
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor').then(undefined, () => undefined);
      fixture.dispose();
    }
  });

  test('хранилище имеет приоритет над Git, сравнение не меняет файл и снимок; заголовок указывает источник', async () => {
    const harness = createRepositoryHarness();
    try {
      await connectRepository(harness);
      const filePath = path.join(harness.configRoot, MODULE_REL);
      const snapshotContent = fs.readFileSync(filePath, 'utf-8');
      const scope = resolveObjectScope(harness.configRoot, CATALOG, harness.target, 'unit');
      assert.ok(scope);
      harness.repositoryService.snapshots.captureFromProject(harness.target, CATALOG, scope);
      fs.writeFileSync(filePath, 'локальная правка', 'utf-8');
      const snapshotDir = harness.repositoryService.snapshots.resolveSnapshotDir(harness.target, CATALOG);
      const snapshotBefore = fs.readFileSync(path.join(snapshotDir, 'files', MODULE_REL), 'utf-8');

      const provider = new OnecRepositoryContentProvider();
      let opened: { original: vscode.Uri; modified: vscode.Uri; title: string } | undefined;
      let errorText = '';
      const controller = new FileCompareController(
        harness.services,
        () => harness.workspaceRoot,
        provider,
        fileCompareDeps({
          notifyError: (message) => { errorText = message; },
          openDiff: (original, modified, title) => {
            opened = { original, modified, title };
            return Promise.resolve();
          },
        })
      );

      await controller.run(vscode.Uri.file(filePath));

      assert.ok(opened, errorText);
      assert.strictEqual(opened.original.scheme, ONEC_REPOSITORY_SCHEME);
      assert.strictEqual(provider.provideTextDocumentContent(opened.original), snapshotContent);
      assert.strictEqual(opened.modified.fsPath, filePath);
      assert.ok(opened.title.includes('хранилище'));
      assert.strictEqual(fs.readFileSync(filePath, 'utf-8'), 'локальная правка');
      assert.strictEqual(fs.readFileSync(path.join(snapshotDir, 'files', MODULE_REL), 'utf-8'), snapshotBefore);
    } finally {
      harness.dispose();
    }
  });

  test('добавленный файл в хранилище → пустая левая сторона', async () => {
    const harness = createRepositoryHarness();
    try {
      await connectRepository(harness);
      const scope = resolveObjectScope(harness.configRoot, CATALOG, harness.target, 'unit');
      assert.ok(scope);
      harness.repositoryService.snapshots.captureFromProject(harness.target, CATALOG, scope);
      const newFile = path.join(harness.configRoot, 'Catalogs/Валюты/Ext/Новый.bsl');
      fs.writeFileSync(newFile, 'новый файл', 'utf-8');

      const provider = new OnecRepositoryContentProvider();
      let opened: { original: vscode.Uri; modified: vscode.Uri; title: string } | undefined;
      const controller = new FileCompareController(
        harness.services,
        () => null,
        provider,
        fileCompareDeps({
          openDiff: (original, modified, title) => {
            opened = { original, modified, title };
            return Promise.resolve();
          },
        })
      );
      await controller.run(vscode.Uri.file(newFile));

      assert.ok(opened);
      assert.strictEqual(provider.provideTextDocumentContent(opened.original), '');
      assert.strictEqual(opened.modified.fsPath, vscode.Uri.file(newFile).fsPath);
    } finally {
      harness.dispose();
    }
  });

  test('сбой открытия сравнения освобождает эталонную версию', async () => {
    const harness = createRepositoryHarness();
    try {
      await connectRepository(harness);
      const filePath = path.join(harness.configRoot, MODULE_REL);
      const scope = resolveObjectScope(harness.configRoot, CATALOG, harness.target, 'unit');
      assert.ok(scope);
      harness.repositoryService.snapshots.captureFromProject(harness.target, CATALOG, scope);
      const provider = new OnecRepositoryContentProvider();
      let originalUri: vscode.Uri | undefined;
      const controller = new FileCompareController(harness.services, () => null, provider, fileCompareDeps({
        openDiff: (original) => {
          originalUri = original;
          assert.ok(provider.provideTextDocumentContent(original));
          return Promise.reject(new Error('сбой редактора'));
        },
      }));

      await assert.rejects(controller.run(vscode.Uri.file(filePath)), /сбой редактора/);
      assert.ok(originalUri);
      assert.strictEqual(provider.provideTextDocumentContent(originalUri), '');
    } finally {
      harness.dispose();
    }
  });

  test('ошибка версии из хранилища → сообщение об ошибке, diff не открывается; busy → уведомление', async () => {
    const harness = createRepositoryHarness();
    try {
      await connectRepository(harness);
      const filePath = path.join(harness.configRoot, MODULE_REL);
      const scope = resolveObjectScope(harness.configRoot, CATALOG, harness.target, 'unit');
      assert.ok(scope);
      harness.repositoryService.snapshots.captureFromProject(harness.target, CATALOG, scope);
      const snapshotDir = harness.repositoryService.snapshots.resolveSnapshotDir(harness.target, CATALOG);
      fs.rmSync(path.join(snapshotDir, 'files', MODULE_REL));

      let errorMessage = '';
      let openCalls = 0;
      const controller = new FileCompareController(
        harness.services,
        () => null,
        new OnecRepositoryContentProvider(),
        fileCompareDeps({
          notifyError: (message) => { errorMessage = message; },
          openDiff: () => { openCalls += 1; return Promise.resolve(); },
        })
      );
      await controller.run(vscode.Uri.file(filePath));
      assert.ok(errorMessage.includes('Не удалось получить версию файла из хранилища'));
      assert.strictEqual(openCalls, 0);

      const lease = harness.guard.tryAcquire('Помещение');
      assert.ok(lease);
      fs.rmSync(snapshotDir, { recursive: true, force: true });
      let busyMessage = '';
      const busyController = new FileCompareController(
        harness.services,
        () => null,
        new OnecRepositoryContentProvider(),
        fileCompareDeps({
          notifyBusy: (message) => { busyMessage = message; },
          openDiff: () => { openCalls += 1; return Promise.resolve(); },
        })
      );
      await busyController.run(vscode.Uri.file(filePath));
      assert.ok(busyMessage.includes('Помещение'));
      assert.strictEqual(openCalls, 0);
      lease.release();
    } finally {
      harness.dispose();
    }
  });

  test('нет источника/некорректный URI → команда ничего не открывает', async () => {
    const harness = createRepositoryHarness();
    const originalExecuteCommand = vscode.commands.executeCommand;
    const commands = vscode.commands as { executeCommand: typeof vscode.commands.executeCommand };
    try {
      commands.executeCommand = (() => Promise.resolve(undefined)) as typeof vscode.commands.executeCommand;
      await originalExecuteCommand.call(vscode.commands, 'workbench.action.closeAllEditors').then(undefined, () => undefined);
      let openCalls = 0;
      const controller = new FileCompareController(
        harness.services,
        () => null,
        new OnecRepositoryContentProvider(),
        fileCompareDeps({ openDiff: () => { openCalls += 1; return Promise.resolve(); } })
      );

      await controller.run(vscode.Uri.file(path.join(harness.configRoot, MODULE_REL)));
      await controller.run(vscode.Uri.parse('untitled:БезИмени'));
      await controller.run();
      assert.strictEqual(openCalls, 0);
    } finally {
      commands.executeCommand = originalExecuteCommand;
      harness.dispose();
    }
  });

  test('registerFileCompareCommands регистрирует команду и делегирует контроллеру', async () => {
    const subscriptions: vscode.Disposable[] = [];
    const serviceBox: { fileCompareController?: FileCompareController } = {};
    registerFileCompareCommands({ subscriptions }, serviceBox);
    try {
      const uri = vscode.Uri.file('/tmp/Module.bsl');
      let calledWith: vscode.Uri | undefined;
      serviceBox.fileCompareController = {
        run: (target?: vscode.Uri) => {
          calledWith = target;
          return Promise.resolve();
        },
      } as unknown as FileCompareController;
      await vscode.commands.executeCommand(FILE_COMPARE_COMMAND, uri);
      assert.strictEqual(calledWith?.fsPath, uri.fsPath);

      delete serviceBox.fileCompareController;
      await vscode.commands.executeCommand(FILE_COMPARE_COMMAND, uri);
    } finally {
      subscriptions.forEach((subscription) => { subscription.dispose(); });
    }
  });

  test('package.json объявляет команду и пункт контекстного меню редактора', () => {
    const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../package.json'), 'utf-8')) as {
      contributes: {
        commands: { command: string; title?: string; enablement?: string }[];
        menus: { 'editor/context': { command?: string; when?: string }[] };
      };
    };
    const command = manifest.contributes.commands.find((item) => item.command === FILE_COMPARE_COMMAND);
    assert.ok(command);
    assert.strictEqual(command.title, 'Сравнить с хранилищем / Git');
    assert.strictEqual(command.enablement, FILE_COMPARE_AVAILABLE_CONTEXT);
    const menu = manifest.contributes.menus['editor/context'].find((item) => item.command === FILE_COMPARE_COMMAND);
    assert.ok(menu);
    assert.strictEqual(menu.when, FILE_COMPARE_AVAILABLE_CONTEXT);
  });
});
