import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { mock } from 'node:test';
import * as vscode from 'vscode';
import { findConfigurations } from '../../infra/fs/ConfigLocator';
import { pathKey } from '../../infra/fs/PathKey';
import type { CommandServices } from '../../ui/commands/_shared';
import type { ProjectContext } from '../../ui/workspace/ProjectContext';
import { WorkspaceProjects } from '../../ui/workspace/WorkspaceProjects';
import { workspaceFolderOf } from './support/projectContextHarness';

interface FakeContext extends ProjectContext {
  readonly closeCalls: () => number;
}

function createFakeContext(
  folder: vscode.WorkspaceFolder,
  id: string,
  options: {
    readonly close?: () => Promise<void>;
    readonly initiallyClosing?: boolean;
  } = {}
): FakeContext {
  let closing = options.initiallyClosing ?? false;
  let closeCalls = 0;
  return {
    id,
    folder,
    services: {} as Readonly<CommandServices>,
    ready: Promise.resolve(),
    get closing() { return closing; },
    close: () => {
      closing = true;
      closeCalls += 1;
      return options.close?.() ?? Promise.resolve();
    },
    closeCalls: () => closeCalls,
  };
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeConfig(root: string, extension: boolean): void {
  fs.mkdirSync(root, { recursive: true });
  const extensionTag = extension ? '<ConfigurationExtensionPurpose>Customization</ConfigurationExtensionPurpose>' : '';
  fs.writeFileSync(
    path.join(root, 'Configuration.xml'),
    `<MetaDataObject><Configuration><Properties>${extensionTag}</Properties></Configuration></MetaDataObject>`,
    'utf-8'
  );
}

suite('ConfigLocator — исключение чужих корней и границ проекта', () => {
  let parent: string;
  let root: string;

  setup(() => {
    parent = makeTempDir('onecdev-locator-scope-');
    root = path.join(parent, 'project');
    writeConfig(path.join(root, 'src', 'cf'), false);
    writeConfig(path.join(root, 'src', 'cfe', 'EVOLC'), true);
  });

  teardown(() => {
    fs.rmSync(parent, { recursive: true, force: true });
  });

  test('без исключений и с посторонней папкой внутри проекта находятся оба корня', () => {
    const otherFolder = path.join(root, 'docs', 'nested');
    fs.mkdirSync(otherFolder, { recursive: true });
    assert.strictEqual(findConfigurations(root).length, 2);
    const entries = findConfigurations(root, { excludedRoots: [otherFolder, path.join(parent, 'project-other')] });
    assert.strictEqual(entries.length, 2);
  });

  test('чужой корень скрывает конфигурацию только если лежит внутри её корня', () => {
    const insideDump = path.join(root, 'src', 'cf', 'nested');
    const insideCfe = path.join(root, 'src', 'cfe', 'EVOLC');
    assert.deepStrictEqual(
      findConfigurations(root, { excludedRoots: [insideDump] }).map((entry) => entry.kind),
      ['cfe']
    );
    assert.deepStrictEqual(
      findConfigurations(root, { excludedRoots: [path.join(insideCfe, 'nested')] }).map((entry) => entry.kind),
      ['cf']
    );
    assert.deepStrictEqual(
      findConfigurations(root, { excludedRoots: [insideCfe] }).map((entry) => entry.kind),
      ['cf']
    );
    // Родительская папка, содержащая корень конфигурации, не должна его скрывать.
    assert.deepStrictEqual(
      findConfigurations(root, { excludedRoots: [path.join(root, 'src', 'cfe')] }).map((entry) => entry.kind),
      ['cf', 'cfe']
    );
  });

  test('вложенный проект A при открытом родителе B сохраняет собственный корень конфигурации', () => {
    const nestedRoot = path.join(root, 'src', 'cf', 'nested-project');
    writeConfig(path.join(nestedRoot, 'src', 'cf'), false);
    const siblingRoot = path.join(root, 'nested', 'project-a');
    writeConfig(path.join(siblingRoot, 'src', 'cf'), false);

    assert.deepStrictEqual(
      findConfigurations(nestedRoot, { excludedRoots: [root] }).map((entry) => entry.kind),
      ['cf']
    );
    assert.deepStrictEqual(
      findConfigurations(siblingRoot, { excludedRoots: [root] }).map((entry) => entry.kind),
      ['cf']
    );
    // Для родителя вложенный внутри его cf проект — конфликт, а проект рядом с выгрузкой — нет.
    assert.deepStrictEqual(
      findConfigurations(root, { excludedRoots: [nestedRoot] }).map((entry) => entry.kind),
      ['cfe']
    );
    assert.deepStrictEqual(
      findConfigurations(root, { excludedRoots: [siblingRoot] }).map((entry) => entry.kind),
      ['cf', 'cfe']
    );
  });

  test('алиас исключённого корня сравнивается по физическому пути', () => {
    const insideDump = path.join(root, 'src', 'cf', 'nested');
    fs.mkdirSync(insideDump, { recursive: true });
    const alias = path.join(parent, 'alias-nested');
    fs.symlinkSync(insideDump, alias, process.platform === 'win32' ? 'junction' : 'dir');
    assert.deepStrictEqual(
      findConfigurations(root, { excludedRoots: [alias] }).map((entry) => entry.kind),
      ['cfe']
    );
  });

  test('ошибка realpath не роняет поиск и использует лексическую нормализацию', () => {
    mock.method(fs.realpathSync, 'native', () => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    });
    try {
      assert.strictEqual(findConfigurations(root).length, 2);
      assert.deepStrictEqual(
        findConfigurations(root, { excludedRoots: [path.join(root, 'src', 'cf')] }).map((entry) => entry.kind),
        ['cfe']
      );
    } finally {
      mock.reset();
    }
  });

  test('корень выгрузки, физически ведущий наружу проекта, отсекается', () => {
    const outside = path.join(parent, 'outside-cf');
    writeConfig(outside, false);
    const cfLink = path.join(root, 'src', 'cf');
    fs.rmSync(cfLink, { recursive: true, force: true });
    fs.symlinkSync(outside, cfLink, process.platform === 'win32' ? 'junction' : 'dir');
    const entries = findConfigurations(root);
    assert.deepStrictEqual(entries.map((entry) => entry.kind), ['cfe']);
  });
});

suite('WorkspaceProjects — владение, удаление и повторное добавление', () => {
  let parent: string;
  let projectA: string;
  let nestedB: string;
  let outsideC: string;

  setup(() => {
    parent = makeTempDir('onecdev-workspace-projects-');
    projectA = path.join(parent, 'project');
    nestedB = path.join(projectA, 'nested');
    outsideC = path.join(parent, 'other');
    fs.mkdirSync(nestedB, { recursive: true });
    fs.mkdirSync(outsideC, { recursive: true });
  });

  teardown(() => {
    fs.rmSync(parent, { recursive: true, force: true });
  });

  test('владелец ресурса — самый глубокий открытый корень; не-file и чужие ресурсы ничьи', async () => {
    const created: FakeContext[] = [];
    const projects = new WorkspaceProjects((folder, id) => {
      const context = createFakeContext(folder, id);
      created.push(context);
      return context;
    });
    const nonFileFolder: vscode.WorkspaceFolder = {
      uri: vscode.Uri.parse('untitled:Untitled-1'),
      name: 'untitled',
      index: 0,
    };
    await projects.updateFolders([
      workspaceFolderOf(projectA, 0),
      workspaceFolderOf(nestedB, 1),
      workspaceFolderOf(outsideC, 2),
      nonFileFolder,
    ]);

    assert.deepStrictEqual(projects.list().map((context) => context.id), ['project-1', 'project-2', 'project-3']);
    assert.strictEqual(projects.ownerOf(vscode.Uri.file(path.join(nestedB, 'src', 'cf', 'Configuration.xml')))?.id, 'project-2');
    assert.strictEqual(projects.ownerOf(vscode.Uri.file(projectA))?.id, 'project-1');
    assert.strictEqual(projects.ownerOf(vscode.Uri.file(path.join(projectA, 'src', 'cf')))?.id, 'project-1');
    assert.strictEqual(projects.ownerOf(vscode.Uri.file(path.join(parent, 'project-other'))), undefined);
    assert.strictEqual(projects.ownerOf(vscode.Uri.file(path.join(parent, 'missing'))), undefined);
    assert.strictEqual(projects.ownerOf(vscode.Uri.parse('untitled:file')), undefined);
    assert.strictEqual(pathKey(projects.get('project-1')?.folder.uri.fsPath ?? ''), pathKey(projectA));
    assert.strictEqual(projects.get('project-unknown'), undefined);

    // Повторное обновление с тем же составом сохраняет экземпляры.
    await projects.updateFolders([workspaceFolderOf(projectA, 0), workspaceFolderOf(nestedB, 1)]);
    assert.strictEqual(projects.list()[0], created[0]);
    assert.strictEqual(projects.list()[1], created[1]);
    assert.strictEqual(created[2].closeCalls(), 1);
    assert.strictEqual(projects.ownerOf(vscode.Uri.file(path.join(projectA, 'nested', 'x')))?.id, 'project-2');
    await projects.close();
    assert.deepStrictEqual(projects.list(), []);
  });

  test('удаление исключает папку из выбора сразу и ждёт закрытия перед повторным добавлением', async () => {
    const contexts = new Map<string, FakeContext>();
    let releaseClose: (() => void) | undefined;
    const projects = new WorkspaceProjects((folder, id) => {
      const isOld = id === 'project-2' && releaseClose === undefined;
      const context = createFakeContext(folder, id, isOld ? {
        close: () => new Promise<void>((resolve) => { releaseClose = resolve; }),
      } : {});
      contexts.set(id, context);
      return context;
    });
    await projects.updateFolders([workspaceFolderOf(projectA, 0), workspaceFolderOf(nestedB, 1)]);
    const oldB = contexts.get('project-2');
    assert.ok(oldB);

    const removal = projects.updateFolders([workspaceFolderOf(projectA, 0)]);
    await Promise.resolve();
    await Promise.resolve();
    assert.strictEqual(projects.list().length, 1);
    assert.strictEqual(projects.ownerOf(vscode.Uri.file(path.join(nestedB, 'x')))?.id, 'project-1');
    assert.strictEqual(oldB.closing, true);

    const readd = projects.updateFolders([workspaceFolderOf(projectA, 0), workspaceFolderOf(nestedB, 1)]);
    await Promise.resolve();
    assert.strictEqual(contexts.has('project-3'), false, 'новый экземпляр не создаётся до завершения старого');
    releaseClose?.();
    await Promise.all([removal, readd]);
    assert.notStrictEqual(projects.list()[1].id, 'project-2');
    assert.strictEqual(projects.ownerOf(vscode.Uri.file(path.join(nestedB, 'x')))?.id, projects.list()[1].id);
    await projects.close();
  });

  test('алиас каталога регистрируется один раз, отсутствующий путь не ломает регистрацию', async () => {
    const alias = path.join(parent, 'alias');
    fs.symlinkSync(projectA, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const created: FakeContext[] = [];
    const projects = new WorkspaceProjects((folder, id) => {
      const context = createFakeContext(folder, id);
      created.push(context);
      return context;
    });
    await projects.updateFolders([
      workspaceFolderOf(projectA, 0),
      workspaceFolderOf(projectA, 1),
      workspaceFolderOf(alias, 2),
    ]);
    assert.strictEqual(created.length, 1);
    assert.strictEqual(projects.list().length, 1);

    const missing = path.join(parent, 'absent');
    await projects.updateFolders([workspaceFolderOf(projectA, 0), workspaceFolderOf(missing, 1)]);
    assert.strictEqual(projects.list().length, 2);
    assert.strictEqual(pathKey(projects.ownerOf(vscode.Uri.file(path.join(missing, 'file.xml')))?.folder.uri.fsPath ?? ''), pathKey(missing));
    await projects.close();
  });

  test('повторное открытие перенаправленного алиаса не создаёт второй контекст', async function () {
    const alias = path.join(parent, 'redirected-alias');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    try {
      // На Windows junction не требует прав администратора, в отличие от symlink.
      fs.symlinkSync(projectA, alias, linkType);
    } catch {
      this.skip();
      return;
    }
    const created: FakeContext[] = [];
    const projects = new WorkspaceProjects((folder, id) => {
      const context = createFakeContext(folder, id);
      created.push(context);
      return context;
    });
    try {
      await projects.updateFolders([workspaceFolderOf(alias, 0)]);
      assert.deepStrictEqual(
        projects.list().map((context) => pathKey(context.folder.uri.fsPath)),
        [pathKey(alias)]
      );
      assert.strictEqual(
        pathKey(projects.ownerOf(vscode.Uri.file(path.join(projectA, 'file.xml')))?.folder.uri.fsPath ?? ''),
        pathKey(alias)
      );

      await projects.updateFolders([]);
      assert.deepStrictEqual(projects.list(), []);
      assert.strictEqual(created[0].closeCalls(), 1);

      fs.rmSync(alias, { recursive: true, force: true });
      fs.symlinkSync(outsideC, alias, linkType);
      await projects.updateFolders([workspaceFolderOf(alias, 0), workspaceFolderOf(outsideC, 1)]);
      assert.deepStrictEqual(
        projects.list().map((context) => pathKey(context.folder.uri.fsPath)),
        [pathKey(alias)]
      );
      assert.strictEqual(created.length, 2);
      assert.strictEqual(
        pathKey(projects.ownerOf(vscode.Uri.file(path.join(outsideC, 'file.xml')))?.folder.uri.fsPath ?? ''),
        pathKey(alias)
      );
      assert.strictEqual(projects.ownerOf(vscode.Uri.file(path.join(projectA, 'file.xml'))), undefined);

      // Перенаправление уже открытого алиаса тоже не создаёт второй контекст.
      fs.rmSync(alias, { recursive: true, force: true });
      fs.symlinkSync(projectA, alias, linkType);
      await projects.updateFolders([workspaceFolderOf(alias, 0), workspaceFolderOf(projectA, 1)]);
      assert.deepStrictEqual(
        projects.list().map((context) => pathKey(context.folder.uri.fsPath)),
        [pathKey(alias)]
      );
      assert.strictEqual(created.length, 2);
      assert.strictEqual(
        pathKey(projects.ownerOf(vscode.Uri.file(path.join(projectA, 'file.xml')))?.folder.uri.fsPath ?? ''),
        pathKey(alias)
      );
    } finally {
      await projects.close();
    }
  });

  test('ownerOf выбирает владельца по физическим путям при alias и вложенном alias', async () => {
    const aliasParent = path.join(parent, 'alias-parent');
    const aliasNested = path.join(parent, 'alias-nested');
    fs.symlinkSync(projectA, aliasParent, process.platform === 'win32' ? 'junction' : 'dir');
    fs.symlinkSync(nestedB, aliasNested, process.platform === 'win32' ? 'junction' : 'dir');
    const projects = new WorkspaceProjects((folder, id) => createFakeContext(folder, id));
    try {
      await projects.updateFolders([workspaceFolderOf(aliasParent, 0)]);
      const parentContext = projects.list()[0];
      assert.ok(parentContext);
      assert.strictEqual(
        projects.ownerOf(vscode.Uri.file(path.join(projectA, 'src', 'cf', 'Configuration.xml'))),
        parentContext
      );
      assert.strictEqual(
        projects.ownerOf(vscode.Uri.file(path.join(aliasParent, 'src', 'cf', 'Configuration.xml'))),
        parentContext
      );

      await projects.updateFolders([workspaceFolderOf(aliasParent, 0), workspaceFolderOf(aliasNested, 1)]);
      const nestedContext = projects.list()[1];
      assert.ok(nestedContext);
      assert.strictEqual(
        projects.ownerOf(vscode.Uri.file(path.join(nestedB, 'src', 'cf', 'Configuration.xml'))),
        nestedContext
      );
      assert.strictEqual(
        projects.ownerOf(vscode.Uri.file(path.join(aliasNested, 'src', 'cf', 'Configuration.xml'))),
        nestedContext
      );
      assert.strictEqual(
        projects.ownerOf(vscode.Uri.file(path.join(projectA, 'src', 'cf', 'Configuration.xml'))),
        parentContext
      );
      assert.strictEqual(
        projects.ownerOf(vscode.Uri.file(path.join(aliasParent, 'src', 'cf', 'Configuration.xml'))),
        parentContext
      );

      // Физические корни закэшированы: повторное определение владельца по
      // физическим путям ресурсов не зовёт realpath.
      const physicalProjectA = fs.realpathSync.native(projectA);
      const physicalNestedB = fs.realpathSync.native(nestedB);
      let nativeCalls = 0;
      const originalNative = fs.realpathSync.native;
      mock.method(fs.realpathSync, 'native', (input: string) => {
        nativeCalls += 1;
        return originalNative(input);
      });
      try {
        for (let index = 0; index < 3; index += 1) {
          assert.strictEqual(
            projects.ownerOf(vscode.Uri.file(path.join(physicalNestedB, 'src', 'cf', 'Configuration.xml'))),
            nestedContext
          );
          assert.strictEqual(
            projects.ownerOf(vscode.Uri.file(path.join(physicalProjectA, 'src', 'cf', 'Configuration.xml'))),
            parentContext
          );
        }
        assert.strictEqual(nativeCalls, 0);
      } finally {
        mock.reset();
      }
    } finally {
      await projects.close();
    }
  });

  test('ownerOf разрешает симлинк внутри проекта к другому открытому проекту, включая новые файлы', async function () {
    const linked = path.join(projectA, 'linked');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    try {
      // На Windows junction не требует прав администратора, в отличие от symlink.
      fs.symlinkSync(outsideC, linked, linkType);
    } catch {
      this.skip();
      return;
    }
    const projects = new WorkspaceProjects((folder, id) => createFakeContext(folder, id));
    try {
      await projects.updateFolders([workspaceFolderOf(projectA, 0)]);
      assert.strictEqual(
        projects.ownerOf(vscode.Uri.file(path.join(linked, 'file.xml'))),
        undefined,
        'цель симлинка не принадлежит открытому проекту, пока вторая папка не открыта'
      );

      await projects.updateFolders([workspaceFolderOf(projectA, 0), workspaceFolderOf(outsideC, 1)]);
      const [contextA, contextB] = projects.list();
      assert.strictEqual(projects.list().length, 2);
      fs.writeFileSync(path.join(outsideC, 'file.xml'), '<Configuration/>', 'utf-8');
      fs.writeFileSync(path.join(projectA, 'local.xml'), '<Configuration/>', 'utf-8');
      assert.strictEqual(
        projects.ownerOf(vscode.Uri.file(path.join(linked, 'file.xml'))),
        contextB
      );
      assert.strictEqual(
        projects.ownerOf(vscode.Uri.file(path.join(linked, 'new', 'file.xml'))),
        contextB
      );
      assert.strictEqual(
        projects.ownerOf(vscode.Uri.file(path.join(projectA, 'local.xml'))),
        contextA
      );
    } finally {
      await projects.close();
    }
  });

  test('ownerOf не назначает владельца битому симлинку и пути через него', async function () {
    const dangling = path.join(projectA, 'dangling');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    try {
      fs.symlinkSync(path.join(outsideC, 'absent'), dangling, linkType);
    } catch {
      this.skip();
      return;
    }
    const projects = new WorkspaceProjects((folder, id) => createFakeContext(folder, id));
    try {
      await projects.updateFolders([workspaceFolderOf(projectA, 0)]);
      assert.strictEqual(
        projects.ownerOf(vscode.Uri.file(path.join(dangling, 'file.xml'))),
        undefined
      );
    } finally {
      await projects.close();
    }
  });

  test('ошибка закрытия не рвёт обновление; закрывающий контекст не владелец', async () => {
    const created: FakeContext[] = [];
    const projects = new WorkspaceProjects((folder, id) => {
      const initiallyClosing = pathKey(folder.uri.fsPath) === pathKey(outsideC);
      const context = createFakeContext(folder, id, {
        initiallyClosing,
        close: () => Promise.reject(new Error('fail-close')),
      });
      created.push(context);
      return context;
    });
    await projects.updateFolders([workspaceFolderOf(outsideC, 0), workspaceFolderOf(projectA, 1)]);
    assert.strictEqual(projects.ownerOf(vscode.Uri.file(path.join(outsideC, 'a.xml'))), undefined);
    await assert.doesNotReject(() => projects.updateFolders([workspaceFolderOf(projectA, 1)]));
    assert.strictEqual(created[0].closing, true);
    await assert.doesNotReject(() => projects.close());
  });

  test('вложенный корень раньше родителя остаётся владельцем; ошибка фабрики не блокирует очередь', async () => {
    const projects = new WorkspaceProjects((folder, id) => createFakeContext(folder, id));
    await projects.updateFolders([workspaceFolderOf(nestedB, 0), workspaceFolderOf(projectA, 1)]);
    assert.strictEqual(
      projects.ownerOf(vscode.Uri.file(path.join(nestedB, 'src', 'cf')))?.folder.uri.fsPath,
      workspaceFolderOf(nestedB).uri.fsPath
    );
    await projects.close();

    let fail = true;
    const flaky = new WorkspaceProjects((folder, id) => {
      if (fail) {
        throw new Error('factory-fail');
      }
      return createFakeContext(folder, id);
    });
    await assert.rejects(() => flaky.updateFolders([workspaceFolderOf(projectA, 0)]), /factory-fail/);
    fail = false;
    await flaky.updateFolders([workspaceFolderOf(projectA, 0)]);
    assert.strictEqual(flaky.list().length, 1);
    await flaky.close();
  });

  test('частичный сбой фабрики закрывает уже созданные контексты и не оставляет их в реестре', async () => {
    const created: FakeContext[] = [];
    let calls = 0;
    const projects = new WorkspaceProjects((folder, id) => {
      calls += 1;
      if (calls === 2) {
        throw new Error('second-fail');
      }
      const context = createFakeContext(folder, id);
      created.push(context);
      return context;
    });
    await assert.rejects(
      () => projects.updateFolders([workspaceFolderOf(projectA, 0), workspaceFolderOf(outsideC, 1)]),
      /second-fail/
    );
    assert.strictEqual(created.length, 1);
    assert.strictEqual(created[0].closeCalls(), 1);
    assert.deepStrictEqual(projects.list(), []);
    assert.strictEqual(projects.ownerOf(vscode.Uri.file(path.join(projectA, 'src', 'cf'))), undefined);

    await projects.updateFolders([workspaceFolderOf(projectA, 0)]);
    assert.strictEqual(projects.list().length, 1);
    await projects.close();
  });

  test('close ждёт очередь обновлений и закрывает созданные ею контексты', async () => {
    let releaseA: (() => void) | undefined;
    let markCloseStarted!: () => void;
    const closeStarted = new Promise<void>((resolve) => { markCloseStarted = resolve; });
    const created: FakeContext[] = [];
    const projects = new WorkspaceProjects((folder, id) => {
      const context = createFakeContext(folder, id, created.length === 0 ? {
        close: () => {
          markCloseStarted();
          return new Promise<void>((resolve) => { releaseA = resolve; });
        },
      } : {});
      created.push(context);
      return context;
    });
    await projects.updateFolders([workspaceFolderOf(projectA, 0)]);
    const removal = projects.updateFolders([]);
    await closeStarted;
    const updateB = projects.updateFolders([workspaceFolderOf(outsideC, 0)]);
    const closeAll = projects.close();
    releaseA?.();
    await Promise.all([removal, updateB, closeAll]);
    assert.strictEqual(created.length, 2);
    assert.strictEqual(created[1].closeCalls(), 1);
    assert.deepStrictEqual(projects.list(), []);
  });

  test('повторное добавление через алиас ждёт физического закрытия, а созданные контексты видны сразу', async () => {
    const alias = path.join(parent, 'alias');
    fs.symlinkSync(projectA, alias, process.platform === 'win32' ? 'junction' : 'dir');
    let releaseA: (() => void) | undefined;
    let markCloseStarted!: () => void;
    const closeStarted = new Promise<void>((resolve) => { markCloseStarted = resolve; });
    const created: FakeContext[] = [];
    const projects = new WorkspaceProjects((folder, id) => {
      const context = createFakeContext(folder, id, created.length === 0 ? {
        close: () => {
          markCloseStarted();
          return new Promise<void>((resolve) => { releaseA = resolve; });
        },
      } : {});
      created.push(context);
      return context;
    });
    await projects.updateFolders([workspaceFolderOf(projectA, 0)]);
    const updateAlias = projects.updateFolders([workspaceFolderOf(outsideC, 0), workspaceFolderOf(alias, 1)]);
    await closeStarted;
    // Внешняя папка уже создана и видна, а алиас ещё ждёт закрытия прежнего физического каталога.
    assert.deepStrictEqual(projects.list().map((context) => context.id), ['project-2']);
    assert.strictEqual(created.length, 2);
    assert.strictEqual(created[0].closeCalls(), 1);
    releaseA?.();
    await updateAlias;
    assert.deepStrictEqual(projects.list().map((context) => context.id), ['project-2', 'project-3']);
    assert.strictEqual(created.length, 3);
    await projects.close();
  });

  test('повторное добавление после close ждёт закрытия прежнего экземпляра', async () => {
    let releaseClose: (() => void) | undefined;
    const created: FakeContext[] = [];
    const projects = new WorkspaceProjects((folder, id) => {
      const isFirst = id === 'project-1';
      const context = createFakeContext(folder, id, isFirst ? {
        close: () => new Promise<void>((resolve) => { releaseClose = resolve; }),
      } : {});
      created.push(context);
      return context;
    });
    await projects.updateFolders([workspaceFolderOf(projectA, 0)]);
    const closing = projects.close();
    const reopened = projects.updateFolders([workspaceFolderOf(projectA, 0)]);
    await Promise.resolve();
    await Promise.resolve();
    assert.strictEqual(created.length, 1);
    releaseClose?.();
    await Promise.all([closing, reopened]);
    assert.strictEqual(created.length, 2);
    assert.strictEqual(projects.list().length, 1);
    assert.notStrictEqual(projects.list()[0].id, 'project-1');
    await projects.close();
  });
});
