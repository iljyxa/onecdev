import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { CommandServices } from '../../ui/commands/_shared';
import {
  ProjectCommandRegistry,
  projectCommandTargetFor,
  registerProjectCommand,
  resourceFromArg,
  withProjectCommandRegistry,
  type ProjectPickItem,
} from '../../ui/commands/ProjectCommandRegistry';
import type { ProjectContext } from '../../ui/workspace/ProjectContext';
import { WorkspaceProjects } from '../../ui/workspace/WorkspaceProjects';
import { MetadataNode } from '../../ui/tree/TreeNode';
import { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';
import { GIT_METADATA_DECORATION_SCHEME } from '../../ui/tree/decorations/GitMetadataDecorationProvider';
import {
  assertProjectWriteTarget,
  checkProjectWriteTarget,
} from '../../ui/workspace/ProjectPathGuard';
import { syncDirectorySnapshot, syncDirectorySnapshotAsync } from '../../infra/agent/DirectorySnapshot';
import { configurationHooks } from '../../ui/commands/ext/configurationOperation';
import { connectExtension } from '../../ui/commands/ext/connectExtension';
import { ConfigurationOperationGuard } from '../../infra/process/ConfigurationOperationGuard';
import {
  createUniversalPanelFixture,
  createFakeMemento,
  type TreeNodeDtoLike,
} from './support/universalPanelHarness';
import {
  createTempProject,
  createTestProjectRuntime,
  workspaceFolderOf,
} from './support/projectContextHarness';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeTempDir(directory: string): void {
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function fakeContext(
  folder: vscode.WorkspaceFolder,
  id: string,
  marker: string,
  options: { readonly closing?: boolean } = {},
): ProjectContext {
  const services = {
    workspaceFolder: folder,
    marker,
  } as unknown as Readonly<CommandServices>;
  let closing = options.closing ?? false;
  return {
    id,
    folder,
    services,
    ready: Promise.resolve(),
    get closing() { return closing; },
    close: () => {
      closing = true;
      return Promise.resolve();
    },
  };
}

suite('ProjectCommandRegistry — выбор проекта, отмена и чужие цели', () => {
  let parent: string;
  let rootA: string;
  let rootB: string;
  let outside: string;
  let projects: WorkspaceProjects;
  let registry: ProjectCommandRegistry;
  let errors: string[];
  let pickedItems: readonly ProjectPickItem[] | undefined;
  let pickResult: ((items: readonly ProjectPickItem[]) => ProjectContext | undefined) | undefined;
  let pickCalls: number;
  const disposables: vscode.Disposable[] = [];

  setup(async () => {
    parent = makeTempDir('onecdev-project-commands-');
    rootA = path.join(parent, 'project-a');
    rootB = path.join(parent, 'project-b');
    outside = path.join(parent, 'outside');
    fs.mkdirSync(rootA, { recursive: true });
    fs.mkdirSync(rootB, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    projects = new WorkspaceProjects((folder, id) => fakeContext(folder, id, path.basename(folder.uri.fsPath)));
    await projects.updateFolders([workspaceFolderOf(rootA, 0), workspaceFolderOf(rootB, 1)]);
    errors = [];
    pickCalls = 0;
    pickedItems = undefined;
    pickResult = undefined;
    registry = new ProjectCommandRegistry({
      projects,
      pickProject: (_command, items) => {
        pickCalls += 1;
        pickedItems = items;
        return Promise.resolve(pickResult?.(items));
      },
      notifyError: (message) => { errors.push(message); },
    });
  });

  teardown(async () => {
    for (const disposable of disposables.splice(0)) {
      disposable.dispose();
    }
    await projects.close();
    removeTempDir(parent);
  });

  test('палитра без цели: выбор, отмена и единственный кандидат', async () => {
    const calls: string[] = [];
    disposables.push(registry.register('test.palette', () => ({ kind: 'prompt' }), (services) => {
      const context = registry.currentProject;
      calls.push(`${context?.folder.name ?? '?'}:${services.workspaceFolder.name}`);
      return context?.id;
    }));

    await vscode.commands.executeCommand('test.palette');
    assert.strictEqual(pickCalls, 1);
    assert.deepStrictEqual(pickedItems?.map((item) => [item.label, item.description]), [
      ['project-a', vscode.Uri.file(rootA).fsPath],
      ['project-b', vscode.Uri.file(rootB).fsPath],
    ]);
    assert.strictEqual(calls.length, 0);

    pickResult = (items) => items[1]?.context;
    const result = await vscode.commands.executeCommand('test.palette');
    assert.strictEqual(result, projects.list()[1].id);
    assert.deepStrictEqual(calls, ['project-b:project-b']);

    // Вложенный вызов из запущенной команды наследует проект без нового выбора.
    pickCalls = 0;
    disposables.push(registry.register('test.nested', () => ({ kind: 'prompt' }), () => {
      calls.push(`nested:${registry.currentProject?.folder.name ?? '?'}`);
      return 'ok';
    }));
    disposables.push(registry.register('test.outer', () => ({ kind: 'prompt' }), async () => {
      return await vscode.commands.executeCommand('test.nested');
    }));
    pickResult = (items) => items[0]?.context;
    assert.strictEqual(await vscode.commands.executeCommand('test.outer'), 'ok');
    assert.strictEqual(pickCalls, 1);
    assert.ok(calls.includes('nested:project-a'));

    // Если исходный контекст закрылся во время команды, вложенный вызов выбирает заново.
    disposables.push(registry.register('test.outerClosing', () => ({ kind: 'prompt' }), async () => {
      await projects.updateFolders([workspaceFolderOf(rootB, 0)]);
      return await vscode.commands.executeCommand('test.nested');
    }));
    pickResult = (items) => items[0]?.context;
    pickCalls = 0;
    assert.strictEqual(await vscode.commands.executeCommand('test.outerClosing'), 'ok');
    assert.ok(calls.includes('nested:project-b'));
    assert.strictEqual(pickCalls, 1);

    // Единственный кандидат выбирается без Quick Pick.
    await projects.updateFolders([workspaceFolderOf(rootA, 0)]);
    pickCalls = 0;
    const single = await vscode.commands.executeCommand('test.palette');
    assert.strictEqual(single, projects.list()[0].id);
    assert.strictEqual(pickCalls, 0);
  });

  test('цель-ресурс: владелец по самому глубокому корню, ресурс вне папок отклоняется', async () => {
    const calls: string[] = [];
    disposables.push(registry.register<[unknown], string>(
      'test.resource',
      (arg) => {
        const node = arg as { xmlPath?: string };
        return node.xmlPath
          ? { kind: 'resource', resource: vscode.Uri.file(node.xmlPath) }
          : { kind: 'invalid', reason: 'нет пути' };
      },
      (services) => {
        calls.push(services.workspaceFolder.uri.fsPath);
        return registry.currentProject?.folder.name ?? '';
      },
    ));

    assert.strictEqual(
      await vscode.commands.executeCommand('test.resource', { xmlPath: path.join(rootB, 'src', 'cf', 'Configuration.xml') }),
      'project-b'
    );
    assert.deepStrictEqual(calls, [vscode.Uri.file(rootB).fsPath]);
    assert.strictEqual(pickCalls, 0);

    // Цель вне папок не доходит до обработчика.
    calls.length = 0;
    await vscode.commands.executeCommand('test.resource', { xmlPath: path.join(outside, 'Configuration.xml') });
    assert.strictEqual(calls.length, 0);
    assert.ok(errors.some((message) => message.includes('вне открытого проекта')));

    // Устаревший/закрывающийся проект не запускает обработчик.
    errors.length = 0;
    const removed = projects.list()[1];
    await projects.updateFolders([workspaceFolderOf(rootA, 0)]);
    disposables.push(registry.register('test.project', () => ({ kind: 'project', project: removed }), () => {
      calls.push('stale');
    }));
    await vscode.commands.executeCommand('test.project');
    assert.strictEqual(calls.length, 0);
    assert.ok(errors.some((message) => message.includes('больше не открыт')));
  });

  test('registerProjectCommand направляет команду от узла другого проекта', async () => {
    const calls: string[] = [];
    const command = 'onecdev.test.nodeCommand';
    withProjectCommandRegistry(registry, () => {
      disposables.push(registerProjectCommand(command, (arg: unknown) => {
        const node = arg as { xmlPath?: string };
        calls.push(`${node.xmlPath ?? '?'}:${registry.currentProject?.folder.name ?? '?'}`);
        return registry.currentProject?.folder.uri.fsPath;
      }));
    });
    const result = await vscode.commands.executeCommand(command, {
      xmlPath: path.join(rootB, 'src', 'cf', 'Catalogs', 'X.xml'),
    });
    assert.strictEqual(result, vscode.Uri.file(rootB).fsPath);
    assert.deepStrictEqual(calls, [`${path.join(rootB, 'src', 'cf', 'Catalogs', 'X.xml')}:project-b`]);
    assert.strictEqual(pickCalls, 0);

    const entity = await vscode.commands.executeCommand(command, { nodeKind: 'Catalog' });
    assert.strictEqual(entity, undefined);
    assert.ok(errors.some((message) => message.includes('нет пути в проекте')));
  });

  test('команды открытия и свойств находят проект по XML узла с виртуальной Git-декорацией', async () => {
    const xmlPath = path.join(rootB, 'src', 'cf', 'CommonModules', 'ОбщийМодуль.xml');
    fs.mkdirSync(path.dirname(xmlPath), { recursive: true });
    fs.writeFileSync(xmlPath, '<CommonModule/>');
    const tree = new MetadataTreeProvider([], vscode.Uri.file(rootB), rootB);
    disposables.push(tree);
    const node = new MetadataNode({
      label: 'ОбщийМодуль', nodeKind: 'CommonModule', xmlPath,
      gitDecorationTarget: { kind: 'paths', ownerXmlPath: xmlPath, childKind: 'CommonModule', paths: [xmlPath] },
    }, vscode.TreeItemCollapsibleState.None);
    tree.getTreeItem(node);
    assert.strictEqual(node.resourceUri?.scheme, GIT_METADATA_DECORATION_SCHEME);

    const commands = ['onecdev.openCommonModuleCode', 'onecdev.openXmlFile', 'onecdev.showProperties'];
    withProjectCommandRegistry(registry, () => {
      for (const command of commands) {
        disposables.push(vscode.commands.registerCommand(command, (arg: MetadataNode) => {
          assert.strictEqual(arg, node);
          return registry.currentProject?.id;
        }));
      }
    });
    const [contextA, contextB] = projects.list();
    for (const command of commands) {
      const result = await registry.runInProject(contextA, () => vscode.commands.executeCommand(command, node));
      assert.strictEqual(result, contextB.id, command);
    }
    assert.strictEqual(errors.length, 0);
    assert.strictEqual(pickCalls, 0);

    const externalNode = new MetadataNode({
      label: 'ЧужойОбъект', nodeKind: 'Catalog', xmlPath: path.join(outside, 'ЧужойОбъект.xml'),
    }, vscode.TreeItemCollapsibleState.None);
    externalNode.resourceUri = node.resourceUri;
    assert.strictEqual(await registry.runInProject(contextB, () =>
      vscode.commands.executeCommand('onecdev.showProperties', externalNode)), undefined);
    assert.ok(errors.some((message) => message.includes('вне открытого проекта')));
  });

  test('перехват vscode.commands.registerCommand, явная цель и команды без проекта', async () => {
    const calls: string[] = [];
    const disposables: vscode.Disposable[] = [];
    withProjectCommandRegistry(registry, () => {
      const register = vscode.commands.registerCommand as unknown as (
        command: string,
        callback: (...args: unknown[]) => unknown,
        thisArgs?: unknown,
        disposables?: vscode.Disposable[]
      ) => vscode.Disposable;
      disposables.push(register(
        'onecdev.test.patched',
        (arg: unknown) => {
          const node = arg as { xmlPath?: string };
          calls.push(`patched:${node.xmlPath ?? '?'}:${registry.currentProject?.folder.name ?? '?'}`);
          return registry.currentProject?.id;
        },
        undefined,
        disposables
      ));
      disposables.push(registerProjectCommand('onecdev.test.explicit', () => 'explicit', () =>
        ({ kind: 'project', project: projects.list()[0] })
      ));
      disposables.push(registerProjectCommand('onecdev.openAiSettings', () => 'global-settings'));
      disposables.push(vscode.commands.registerCommand('onecdev.installAiSkills', () => 'global-skills'));
    });
    // Вызов вне области реестра регистрирует команду напрямую.
    disposables.push(registerProjectCommand('onecdev.test.direct', () => 'direct'));
    assert.strictEqual(await vscode.commands.executeCommand('onecdev.test.direct'), 'direct');
    assert.strictEqual(await vscode.commands.executeCommand('onecdev.test.explicit'), 'explicit');
    assert.strictEqual(await vscode.commands.executeCommand('onecdev.openAiSettings'), 'global-settings');
    assert.strictEqual(await vscode.commands.executeCommand('onecdev.installAiSkills'), 'global-skills');
    assert.strictEqual(
      await vscode.commands.executeCommand('onecdev.test.patched', { xmlPath: path.join(rootB, 'Configuration.xml') }),
      projects.list()[1].id
    );
    assert.deepStrictEqual(calls, [`patched:${path.join(rootB, 'Configuration.xml')}:project-b`]);
    for (const disposable of disposables) {
      disposable.dispose();
    }
  });

  test('ветки resolve: нет проектов, устаревший выбор, закрывающиеся проекты и runInProject', async () => {
    // Неизвестная цель без причины получает общий текст ошибки.
    disposables.push(registry.register('test.invalid', () => ({ kind: 'invalid' }), () => 'never'));
    assert.strictEqual(await vscode.commands.executeCommand('test.invalid'), undefined);
    assert.ok(errors.some((message) => message.includes('цель не принадлежит открытому проекту')));

    // Наследование контекста через runInProject.
    const contextA = projects.list()[0];
    assert.strictEqual(registry.runInProject(contextA, () => registry.currentProject?.id), contextA.id);

    // Устаревший выбор отменяется: выбранный экземпляр уже удалён и заменён новым.
    const staleB = projects.list()[1];
    await projects.updateFolders([workspaceFolderOf(rootA, 0)]);
    await projects.updateFolders([workspaceFolderOf(rootA, 0), workspaceFolderOf(rootB, 1)]);
    pickResult = () => staleB;
    disposables.push(registry.register('test.palette', () => ({ kind: 'prompt' }), () => 'stale'));
    errors.length = 0;
    assert.strictEqual(await vscode.commands.executeCommand('test.palette'), undefined);
    assert.strictEqual(errors.length, 0);

    // Закрывающийся проект в списке не участвует в выборе и отклоняется как цель.
    const rootC = path.join(parent, 'project-c');
    fs.mkdirSync(rootC, { recursive: true });
    const closingContext = {
      ...fakeContext(workspaceFolderOf(rootB, 1), 'closing-project', 'closing'),
      closing: true,
    };
    const closingProjects = new WorkspaceProjects((folder, id) => (
      folder.uri.fsPath.toLowerCase().includes('project-b')
        ? closingContext
        : fakeContext(folder, id, path.basename(folder.uri.fsPath))
    ));
    const closingErrors: string[] = [];
    const closingRegistry = new ProjectCommandRegistry({
      projects: closingProjects,
      // Picker намеренно возвращает закрывающийся проект, чтобы проверить отсечение.
      pickProject: () => Promise.resolve(closingContext),
      notifyError: (message) => { closingErrors.push(message); },
    });
    const d1 = closingRegistry.register('test.closingPalette', () => ({ kind: 'prompt' }), () => 'x');
    const d2 = closingRegistry.register(
      'test.closingProject',
      () => ({ kind: 'project', project: closingContext }),
      () => 'x'
    );
    try {
      await closingProjects.updateFolders([
        workspaceFolderOf(rootA, 0),
        workspaceFolderOf(rootB, 1),
        workspaceFolderOf(rootC, 2),
      ]);
      await vscode.commands.executeCommand('test.closingProject');
      assert.ok(closingErrors.some((message) => message.includes('проект больше не открыт')));
      assert.strictEqual(await vscode.commands.executeCommand('test.closingPalette'), undefined);
      await closingProjects.updateFolders([]);
      closingErrors.length = 0;
      assert.strictEqual(await vscode.commands.executeCommand('test.closingPalette'), undefined);
      assert.ok(closingErrors.some((message) => message.includes('нет открытых проектов')));
    } finally {
      d1.dispose();
      d2.dispose();
      await closingProjects.close();
    }
  });

  test('resourceFromArg и projectCommandTargetFor разбирают URI, узлы и активный редактор', () => {
    const filePath = path.join(rootB, 'src', 'cf', 'Configuration.xml');
    assert.strictEqual(resourceFromArg(undefined), undefined);
    assert.strictEqual(resourceFromArg('str'), undefined);
    assert.strictEqual(resourceFromArg(42), undefined);
    assert.strictEqual(resourceFromArg(vscode.Uri.file(filePath))?.fsPath, vscode.Uri.file(filePath).fsPath);
    assert.strictEqual(resourceFromArg(vscode.Uri.parse('untitled:doc')), undefined);
    assert.strictEqual(resourceFromArg({ resourceUri: vscode.Uri.file(filePath) })?.fsPath, vscode.Uri.file(filePath).fsPath);
    assert.strictEqual(resourceFromArg({ resourceUri: vscode.Uri.parse('http://x') }), undefined);
    assert.strictEqual(resourceFromArg({ uri: vscode.Uri.file(filePath) })?.fsPath, vscode.Uri.file(filePath).fsPath);
    assert.strictEqual(resourceFromArg({ uri: vscode.Uri.parse('http://x') }), undefined);
    assert.strictEqual(resourceFromArg({ decorationPath: filePath })?.fsPath, vscode.Uri.file(filePath).fsPath);
    assert.strictEqual(resourceFromArg({ xmlPath: '' }) , undefined);
    assert.strictEqual(resourceFromArg({ xmlPath: filePath })?.fsPath, vscode.Uri.file(filePath).fsPath);
    assert.strictEqual(resourceFromArg({ metaContext: { ownerObjectXmlPath: filePath } })?.fsPath, vscode.Uri.file(filePath).fsPath);
    assert.strictEqual(resourceFromArg({ addMetadataTarget: { ownerObjectXmlPath: filePath } })?.fsPath, vscode.Uri.file(filePath).fsPath);
    assert.strictEqual(resourceFromArg({ addMetadataTarget: { configRoot: filePath } })?.fsPath, vscode.Uri.file(filePath).fsPath);
    assert.strictEqual(resourceFromArg({ rootPath: filePath })?.fsPath, vscode.Uri.file(filePath).fsPath);
    assert.strictEqual(resourceFromArg({ configRoot: filePath })?.fsPath, vscode.Uri.file(filePath).fsPath);
    assert.strictEqual(resourceFromArg({ decorationPath: '', xmlPath: '' }), undefined);

    assert.deepStrictEqual(projectCommandTargetFor('onecdev.refresh', []), { kind: 'prompt' });
    assert.deepStrictEqual(
      projectCommandTargetFor('onecdev.connectExtension', [{ nodeKind: 'extensions-root', label: 'Расширения' }]),
      { kind: 'prompt' }
    );
    assert.deepStrictEqual(projectCommandTargetFor('unknown.cmd', []), { kind: 'prompt' });
    assert.strictEqual(projectCommandTargetFor('unknown.cmd', [{ xmlPath: filePath }]).kind, 'resource');
    assert.strictEqual(projectCommandTargetFor('unknown.cmd', [{ nodeKind: 'Catalog' }]).kind, 'invalid');
    assert.strictEqual(projectCommandTargetFor('unknown.cmd', [{ xmlPath: '' }]).kind, 'invalid');
    assert.strictEqual(projectCommandTargetFor('unknown.cmd', [{ label: 'x' }]).kind, 'invalid');
    assert.strictEqual(projectCommandTargetFor('unknown.cmd', [{ model: {} }]).kind, 'invalid');
    assert.strictEqual(projectCommandTargetFor('unknown.cmd', [{ model: null }]).kind, 'prompt');
    assert.strictEqual(projectCommandTargetFor('unknown.cmd', [{ model: 'x' }]).kind, 'prompt');
    assert.strictEqual(projectCommandTargetFor('unknown.cmd', [{}]).kind, 'prompt');
    assert.strictEqual(projectCommandTargetFor('unknown.cmd', ['str']).kind, 'prompt');

    const fileUri = vscode.Uri.file(filePath);
    assert.strictEqual(projectCommandTargetFor('onecdev.queryBuilder.create', [fileUri]).kind, 'resource');
    const descriptor = Object.getOwnPropertyDescriptor(vscode.window, 'activeTextEditor');
    try {
      Object.defineProperty(vscode.window, 'activeTextEditor', {
        configurable: true,
        value: { document: { uri: vscode.Uri.parse('untitled:other') } },
      });
      assert.deepStrictEqual(projectCommandTargetFor('onecdev.compareFile', []), { kind: 'prompt' });
      Object.defineProperty(vscode.window, 'activeTextEditor', {
        configurable: true,
        value: { document: { uri: fileUri } },
      });
      assert.deepStrictEqual(projectCommandTargetFor('onecdev.compareFile', []), { kind: 'resource', resource: fileUri });
      Object.defineProperty(vscode.window, 'activeTextEditor', { configurable: true, value: undefined });
      assert.deepStrictEqual(projectCommandTargetFor('onecdev.compareFile', []), { kind: 'prompt' });
    } finally {
      if (descriptor) {
        Object.defineProperty(vscode.window, 'activeTextEditor', descriptor);
      }
    }
  });
});

suite('ProjectCommandRegistry — подключение расширения из навигатора (#414)', () => {
  let parent: string;
  let rootA: string;
  let rootB: string;
  let projects: WorkspaceProjects;
  let registry: ProjectCommandRegistry;
  let errors: string[];
  let errorMessages: string[];
  let pickCalls: number;
  let pickResult: ((items: readonly ProjectPickItem[]) => ProjectContext | undefined) | undefined;
  let decompiledIn: string[];
  const disposables: vscode.Disposable[] = [];
  let originalShowQuickPick: typeof vscode.window.showQuickPick;
  let originalShowErrorMessage: typeof vscode.window.showErrorMessage;
  let originalShowInformationMessage: typeof vscode.window.showInformationMessage;

  function createConnectServices(folder: vscode.WorkspaceFolder): CommandServices {
    return {
      workspaceFolder: folder,
      configurationOperationGuard: new ConfigurationOperationGuard(),
      standaloneServerService: {
        refreshHealth: () => Promise.resolve({ configured: false, state: 'stopped' }),
      },
      setTreeProcessingState: () => undefined,
      outputChannel: { appendLine: () => undefined },
      treeProvider: { getEntries: () => [] },
      markConfigurationsClean: () => undefined,
      bslAnalyzerConfigService: { updateSource: () => undefined },
      reloadEntries: () => Promise.resolve(),
    } as unknown as CommandServices;
  }

  function createConnectContext(folder: vscode.WorkspaceFolder, id: string): ProjectContext {
    return {
      id,
      folder,
      services: createConnectServices(folder),
      ready: Promise.resolve(),
      closing: false,
      close: () => Promise.resolve(),
    };
  }

  function routingServices(): CommandServices {
    return new Proxy({} as CommandServices, {
      get(_target, property) {
        const services = registry.currentProject?.services;
        if (!services) {
          throw new Error('Проект команды не зафиксирован');
        }
        const value = (services as unknown as Record<PropertyKey, unknown>)[property];
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(services)
          : value;
      },
    });
  }

  setup(async () => {
    parent = makeTempDir('onecdev-connect-extension-routing-');
    rootA = path.join(parent, 'project-a');
    rootB = path.join(parent, 'project-b');
    fs.mkdirSync(rootA, { recursive: true });
    fs.mkdirSync(rootB, { recursive: true });
    projects = new WorkspaceProjects((folder, id) => createConnectContext(folder, id));
    await projects.updateFolders([workspaceFolderOf(rootA, 0), workspaceFolderOf(rootB, 1)]);
    errors = [];
    errorMessages = [];
    pickCalls = 0;
    pickResult = undefined;
    decompiledIn = [];
    registry = new ProjectCommandRegistry({
      projects,
      pickProject: (_command, items) => {
        pickCalls += 1;
        return Promise.resolve(pickResult?.(items));
      },
      notifyError: (message) => { errors.push(message); },
    });
    originalShowQuickPick = vscode.window.showQuickPick;
    originalShowErrorMessage = vscode.window.showErrorMessage;
    originalShowInformationMessage = vscode.window.showInformationMessage;
    vscode.window.showQuickPick = ((items: readonly unknown[]) =>
      Promise.resolve(typeof items[0] === 'string' ? items[0] : undefined)) as typeof vscode.window.showQuickPick;
    vscode.window.showErrorMessage = (message: string) => {
      errorMessages.push(message);
      return Promise.resolve(undefined);
    };
    vscode.window.showInformationMessage = () => Promise.resolve(undefined);

    withProjectCommandRegistry(registry, () => {
      disposables.push(vscode.commands.registerCommand('onecdev.connectExtension', () =>
        connectExtension(routingServices(), {
          listDatabaseExtensions: () => Promise.resolve(['EVOLC']),
          decompileExtension: (name, extensionRoot) => {
            decompiledIn.push(extensionRoot);
            fs.writeFileSync(path.join(extensionRoot, 'Configuration.xml'), `<Configuration><Name>${name}</Name></Configuration>`);
            return Promise.resolve(true);
          },
        })));
    });
  });

  teardown(async () => {
    for (const disposable of disposables.splice(0)) {
      disposable.dispose();
    }
    vscode.window.showQuickPick = originalShowQuickPick;
    vscode.window.showErrorMessage = originalShowErrorMessage;
    vscode.window.showInformationMessage = originalShowInformationMessage;
    await projects.close();
    removeTempDir(parent);
  });

  function assertConnectedOnlyTo(root: string, otherRoot: string): void {
    assert.strictEqual(fs.existsSync(path.join(root, 'src', 'cfe', 'EVOLC', 'Configuration.xml')), true);
    assert.strictEqual(fs.existsSync(path.join(otherRoot, 'src', 'cfe', 'EVOLC')), false);
    // Uri.file на Windows нормализует букву диска к нижнему регистру — как и команда.
    const workspaceRoot = vscode.Uri.file(root).fsPath;
    assert.deepStrictEqual(decompiledIn, [path.join(workspaceRoot, 'src', 'cfe', 'EVOLC')]);
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(errorMessages, []);
  }

  test('контекстное меню узла «Расширения»: подключение идёт в выбранный проект B', async () => {
    const tree = new MetadataTreeProvider([], vscode.Uri.file(rootB), path.join(parent, 'cache-b'));
    disposables.push(tree);
    const extensionsRoot = tree.getChildren().find((node) => node.nodeKind === 'extensions-root');
    assert.ok(extensionsRoot);
    assert.strictEqual(extensionsRoot.xmlPath, undefined);
    const contextB = projects.list()[1];

    const outcome = await registry.runInProject(contextB, () =>
      vscode.commands.executeCommand('onecdev.connectExtension', extensionsRoot));

    assert.deepStrictEqual(outcome, { status: 'done', completed: ['EVOLC'] });
    assertConnectedOnlyTo(rootB, rootA);
    assert.strictEqual(pickCalls, 0);
  });

  test('меню дополнительных действий: команда без узла работает в выбранном проекте B', async () => {
    const contextB = projects.list()[1];

    const outcome = await registry.runInProject(contextB, () =>
      vscode.commands.executeCommand('onecdev.connectExtension'));

    assert.deepStrictEqual(outcome, { status: 'done', completed: ['EVOLC'] });
    assertConnectedOnlyTo(rootB, rootA);
    assert.strictEqual(pickCalls, 0);
  });

  test('палитра команд при двух проектах: выбор проекта направляет подключение в него', async () => {
    const contextB = projects.list()[1];
    pickResult = (items) => items.find((item) => item.context.id === contextB.id)?.context;

    const outcome = await vscode.commands.executeCommand('onecdev.connectExtension');

    assert.deepStrictEqual(outcome, { status: 'done', completed: ['EVOLC'] });
    assertConnectedOnlyTo(rootB, rootA);
    assert.strictEqual(pickCalls, 1);
  });
});

suite('ProjectPathGuard — владение путём и вложенная папка во время операции', () => {
  let parent: string;
  let rootA: string;
  let rootB: string;
  let projects: WorkspaceProjects;

  setup(async () => {
    parent = makeTempDir('onecdev-project-path-guard-');
    rootA = path.join(parent, 'a');
    rootB = path.join(parent, 'b');
    fs.mkdirSync(path.join(rootA, 'src', 'cf'), { recursive: true });
    fs.mkdirSync(path.join(rootB, 'src', 'cf'), { recursive: true });
    projects = new WorkspaceProjects((folder, id) => fakeContext(folder, id, path.basename(folder.uri.fsPath)));
    await projects.updateFolders([workspaceFolderOf(rootA, 0), workspaceFolderOf(rootB, 1)]);
  });

  teardown(async () => {
    await projects.close();
    removeTempDir(parent);
  });

  test('чужой проект и вложенный корень отклоняются, свой путь разрешён', () => {
    const contextA = projects.list()[0];
    const contextB = projects.list()[1];
    assert.strictEqual(checkProjectWriteTarget(projects.list(), contextA, path.join(rootA, 'src', 'cf')), undefined);
    assert.match(
      checkProjectWriteTarget(projects.list(), contextA, path.join(rootB, 'src', 'cf')) ?? '',
      /вне проекта/u
    );
    assert.match(
      checkProjectWriteTarget(projects.list(), contextB, path.join(rootB, 'src', 'cf')) ?? '',
      /^$/u
    );
    assert.ok(
      checkProjectWriteTarget(projects.list(), contextB, path.join(rootA, 'src', 'cf')) !== undefined
    );
  });

  test('закрывающийся/удалённый проект и вложенный чужой корень отклоняются', async () => {
    const contextA = projects.list()[0];
    const contextB = projects.list()[1];
    assert.doesNotThrow(() => assertProjectWriteTarget(
      projects.list(),
      contextA,
      path.join(rootA, 'src', 'cf'),
      { replaceDirectory: true }
    ));
    const closingContext = { ...contextA, closing: true };
    assert.match(
      checkProjectWriteTarget(projects.list(), closingContext, path.join(rootA, 'src', 'cf')) ?? '',
      /закрывается/u
    );
    const removedContext = fakeContext(workspaceFolderOf(rootA, 0), 'removed', 'a');
    assert.match(
      checkProjectWriteTarget(projects.list(), removedContext, path.join(rootA, 'src', 'cf')) ?? '',
      /больше не открыт/u
    );

    const nestedRoot = path.join(rootA, 'src', 'cf', 'nested-project');
    fs.mkdirSync(nestedRoot, { recursive: true });
    await projects.updateFolders([
      workspaceFolderOf(rootA, 0),
      workspaceFolderOf(rootB, 1),
      workspaceFolderOf(nestedRoot, 2),
    ]);
    const nestedContext = projects.list()[2];
    assert.match(
      checkProjectWriteTarget(projects.list(), contextA, nestedRoot, { replaceDirectory: true }) ?? '',
      /открытая папка-проект/u
    );
    assert.match(
      checkProjectWriteTarget(projects.list(), contextA, path.join(nestedRoot, 'File.xml')) ?? '',
      /принадлежит проекту/u
    );
    // Для вложенного проекта родительский корень не делает путь чужим.
    assert.strictEqual(
      checkProjectWriteTarget(projects.list(), nestedContext, path.join(nestedRoot, 'File.xml')),
      undefined
    );
    assert.strictEqual(
      checkProjectWriteTarget(projects.list(), contextB, path.join(rootB, 'src', 'cf'), { replaceDirectory: true }),
      undefined
    );
    // Закрывающийся сосед не мешает операции.
    const closingOther = { ...contextB, closing: true };
    assert.strictEqual(
      checkProjectWriteTarget(
        [...projects.list().filter((context) => context !== contextB), closingOther],
        contextA,
        path.join(rootA, 'src', 'cf')
      ),
      undefined
    );
  });

  test('алиас родительского корня длиннее физического вложенного не перебивает владельца', async function () {
    const actualParent = path.join(parent, 'actual-parent');
    const nestedRoot = path.join(actualParent, 'nested');
    fs.mkdirSync(nestedRoot, { recursive: true });
    const aliasParent = path.join(parent, 'very-long-alias-to-parent-project');
    try {
      // На Windows junction не требует прав администратора, в отличие от symlink.
      fs.symlinkSync(actualParent, aliasParent, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      this.skip();
      return;
    }
    await projects.updateFolders([
      workspaceFolderOf(aliasParent, 0),
      workspaceFolderOf(nestedRoot, 1),
    ]);
    const [parentContext, nestedContext] = projects.list();
    assert.match(
      checkProjectWriteTarget(projects.list(), parentContext, path.join(aliasParent, 'nested', 'File.xml')) ?? '',
      /принадлежит проекту/u
    );
    assert.match(
      checkProjectWriteTarget(projects.list(), parentContext, path.join(nestedRoot, 'File.xml')) ?? '',
      /принадлежит проекту/u
    );
    assert.strictEqual(
      checkProjectWriteTarget(projects.list(), nestedContext, path.join(nestedRoot, 'File.xml')),
      undefined
    );
  });

  test('вложенная папка, добавленная во время операции, обрывает замену каталога до записи', async () => {
    const contextA = projects.list()[0];
    const targetDir = path.join(rootA, 'src', 'cf');
    fs.writeFileSync(path.join(targetDir, 'Old.xml'), 'old', 'utf-8');
    const nestedRoot = path.join(targetDir, 'nested-project');
    const sourceDir = path.join(parent, 'dump');
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'New.xml'), 'new', 'utf-8');

    async function runOperation(): Promise<void> {
      // Асинхронная подготовка операции.
      await Promise.resolve();
      fs.mkdirSync(nestedRoot, { recursive: true });
      fs.writeFileSync(path.join(nestedRoot, 'Marker.bsl'), 'keep', 'utf-8');
      await projects.updateFolders([workspaceFolderOf(rootA, 0), workspaceFolderOf(nestedRoot, 2)]);
      await syncDirectorySnapshotAsync(sourceDir, targetDir, undefined, {
        beforeWrite: (directory) => assertProjectWriteTarget(
          projects.list(),
          contextA,
          directory,
          { replaceDirectory: true }
        ),
      });
    }

    await assert.rejects(runOperation, /открытая папка-проект/u);
    assert.strictEqual(fs.readFileSync(path.join(targetDir, 'Old.xml'), 'utf-8'), 'old');
    assert.strictEqual(fs.readFileSync(path.join(nestedRoot, 'Marker.bsl'), 'utf-8'), 'keep');
    assert.ok(!fs.existsSync(path.join(targetDir, 'New.xml')));
  });

  test('configurationHooks передаёт проверку владельца пути в хуки импорта', () => {
    const check = (): void => undefined;
    const hooks = configurationHooks(
      {
        suppressConfigurationReloadForFiles: undefined,
        assertProjectWriteTarget: check,
      } as unknown as CommandServices,
      () => undefined,
      'Импорт'
    );
    assert.strictEqual(hooks.assertProjectWriteTarget, check);
  });

  test('ProjectContextRuntime пробрасывает проверку владельца пути в сервисы команд', async () => {
    const root = createTempProject(parent, 'runtime-guard', { cf: false });
    const calls: { readonly targetPath: string; readonly replaceDirectory?: boolean }[] = [];
    const { runtime: guarded } = createTestProjectRuntime(root, {
      storageRoot: path.join(parent, 'storage-guarded'),
      checkWriteTarget: (targetPath, options) => {
        calls.push({ targetPath, replaceDirectory: options?.replaceDirectory });
      },
    });
    const { runtime: unguarded } = createTestProjectRuntime(root, {
      storageRoot: path.join(parent, 'storage-unguarded'),
    });
    try {
      await Promise.all([guarded.ready, unguarded.ready]);
      guarded.services.assertProjectWriteTarget?.(path.join(root, 'src'), { replaceDirectory: true });
      unguarded.services.assertProjectWriteTarget?.(path.join(root, 'src'));
      assert.deepStrictEqual(calls, [{ targetPath: path.join(root, 'src'), replaceDirectory: true }]);
    } finally {
      await guarded.close();
      await unguarded.close();
    }
  });

  test('syncDirectorySnapshot проверяет владельца повторно перед пофайловым путём', () => {
    const targetDir = path.join(parent, 'target');
    const sourceDir = path.join(parent, 'source');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'old.txt'), 'old', 'utf-8');
    fs.writeFileSync(path.join(sourceDir, 'new.txt'), 'new', 'utf-8');
    const calls: string[] = [];
    const fsModule = require('fs') as { renameSync: typeof fs.renameSync };
    const originalRename = fsModule.renameSync;
    let renameAttempts = 0;
    fsModule.renameSync = (oldPath: fs.PathLike, newPath: fs.PathLike): void => {
      renameAttempts += 1;
      if (renameAttempts <= 2) {
        throw Object.assign(new Error('busy'), { code: 'EPERM' });
      }
      originalRename(oldPath, newPath);
    };
    try {
      syncDirectorySnapshot(sourceDir, targetDir, undefined, {
        beforeWrite: (directory) => {
          calls.push(directory);
          if (calls.length === 2) {
            throw new Error('nested-project-added');
          }
        },
      });
    } catch (error) {
      // Запасной пофайловый путь не должен начаться после смены топологии.
      assert.match(String(error), /nested-project-added/u);
    } finally {
      fsModule.renameSync = originalRename;
    }
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(fs.readFileSync(path.join(targetDir, 'old.txt'), 'utf-8'), 'old');
    assert.ok(!fs.existsSync(path.join(targetDir, 'new.txt')));
  });
});

suite('Панель навигатора — переключение проекта и устаревшие сообщения webview', () => {
  const panelCommand = 'onecdev.test.panelCommand';
  let fixture: ReturnType<typeof createUniversalPanelFixture> | undefined;
  let registeredCommand: vscode.Disposable | undefined;
  let activeId: string;
  let projects: readonly { id: string; name: string; path: string }[];
  let listeners: (() => void)[];
  let executed: { projectId: string; command: string; nodeId?: string }[];

  setup(() => {
    registeredCommand = vscode.commands.registerCommand(panelCommand, () => undefined);
  });

  teardown(() => {
    fixture?.dispose();
    fixture = undefined;
    registeredCommand?.dispose();
    registeredCommand = undefined;
  });

  test('переключение меняет проект, а поздние сообщения старого webview отбрасываются', async () => {
    const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
    activeId = 'p1';
    projects = [
      { id: 'p1', name: 'A', path: '/workspace/A' },
      { id: 'p2', name: 'B', path: '/workspace/B' },
    ];
    listeners = [];
    executed = [];
    fixture = createUniversalPanelFixture(
      createFakeMemento(),
      () => undefined,
      undefined,
      {
        list: () => projects,
        activeId: () => activeId,
        select: (projectId) => {
          if (!projects.some((project) => project.id === projectId)) {
            return false;
          }
          activeId = projectId;
          for (const listener of listeners) {
            listener();
          }
          return true;
        },
        selectForResource: (resource) => resource.fsPath.includes('workspace'),
        onDidChange: (listener) => {
          listeners.push(listener);
          return { dispose: () => undefined };
        },
        executeCommand: (projectId, command, node) => {
          // Как Container: устаревшее действие для уже не выбранного проекта не выполняется.
          if (projectId !== activeId) {
            return Promise.resolve();
          }
          executed.push(node ? { projectId, command, nodeId: 'node' } : { projectId, command });
          return Promise.resolve();
        },
      }
    );
    assert.equal(fixture.provider.selectProjectForResource(vscode.Uri.file('/workspace/A/Module.bsl')), true);
    assert.equal(fixture.provider.selectProjectForResource(vscode.Uri.file('/outside/Module.bsl')), false);
    const nodeId = fixture.rootNodes[0]?.id;
    assert.ok(nodeId);

    // Сообщение текущего проекта проходит.
    const allCommands = await vscode.commands.getCommands(true);
    assert.ok(allCommands.includes(panelCommand), 'тестовая команда должна быть зарегистрирована');
    fixture.send({ type: 'command', command: panelCommand, projectId: 'p1' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepStrictEqual(executed, [{ projectId: 'p1', command: panelCommand }]);

    // Переключение на B по проверенному ключу.
    fixture.send({ type: 'command', command: 'selectProject', payload: { projectId: 'p2' } });
    await flush();
    assert.strictEqual(activeId, 'p2');
    const lastState = fixture.postedMessages.at(-1) as { state?: { projectId?: string } } | undefined;
    assert.strictEqual(lastState?.state?.projectId, 'p2');

    // Позднее сообщение старого webview проекта A не выполняется.
    executed.length = 0;
    fixture.send({ type: 'command', command: panelCommand, projectId: 'p1' });
    fixture.send({ type: 'command', command: 'executeNodeAction', projectId: 'p1', payload: { nodeId, actionId: 'onecdev.repository.lock' } });
    fixture.send({ type: 'request', requestId: '1', name: 'search', projectId: 'p1', payload: { query: 'x' } });
    await flush();
    assert.deepStrictEqual(executed, []);

    // Неизвестный проект или некорректный payload выбора не меняют активный.
    fixture.send({ type: 'command', command: 'selectProject', payload: { projectId: 'unknown' } });
    fixture.send({ type: 'command', command: 'selectProject', payload: { projectId: 123 } });
    fixture.send({ type: 'command', command: 'selectProject' });
    assert.strictEqual(activeId, 'p2');

    // Повторное событие с тем же проектом и пустой идентификатор ничего не меняют.
    listeners[0]?.();
    activeId = '';
    listeners[0]?.();
    activeId = 'p2';
    assert.strictEqual(activeId, 'p2');

    // Список проектов изменился без смены активного — панель публикует новый состав.
    const postedBeforeListChange = fixture.postedMessages.length;
    projects = [...projects, { id: 'p3', name: 'C', path: '/workspace/C' }];
    listeners[0]?.();
    assert.ok(fixture.postedMessages.length > postedBeforeListChange);
    const listState = fixture.postedMessages.at(-1) as { state?: { projects?: readonly { id: string }[] } } | undefined;
    assert.deepStrictEqual(listState?.state?.projects?.map((project) => project.id), ['p1', 'p2', 'p3']);

    // Свежее сообщение B выполняется в проекте B.
    fixture.send({ type: 'command', command: panelCommand, projectId: 'p2' });
    await flush();
    assert.deepStrictEqual(executed, [{ projectId: 'p2', command: panelCommand }]);

    // Переключение между проверкой команды и её исполнением отменяет старое действие.
    executed.length = 0;
    fixture.send({ type: 'command', command: panelCommand, projectId: 'p2' });
    fixture.send({ type: 'command', command: 'selectProject', payload: { projectId: 'p1' } });
    await flush();
    assert.deepStrictEqual(executed, []);
  });

  function setupProjectSwitchRace(): {
    panel: NonNullable<typeof fixture>;
    received: { projectId: string; command: string; nodeId?: string }[];
    executed: { projectId: string; command: string; nodeId?: string }[];
  } {
    activeId = 'p1';
    projects = [
      { id: 'p1', name: 'A', path: '/workspace/A' },
      { id: 'p2', name: 'B', path: '/workspace/B' },
    ];
    listeners = [];
    const received: { projectId: string; command: string; nodeId?: string }[] = [];
    const executed: { projectId: string; command: string; nodeId?: string }[] = [];
    const panel = createUniversalPanelFixture(
      createFakeMemento(),
      () => undefined,
      undefined,
      {
        list: () => projects,
        activeId: () => activeId,
        select: (projectId) => {
          if (!projects.some((project) => project.id === projectId)) {
            return false;
          }
          activeId = projectId;
          for (const listener of listeners) {
            listener();
          }
          return true;
        },
        onDidChange: (listener) => {
          listeners.push(listener);
          return { dispose: () => undefined };
        },
        executeCommand: (projectId, command, node) => {
          const entry = node ? { projectId, command, nodeId: 'node' } : { projectId, command };
          received.push(entry);
          // Как Container: после смены выбранного проекта устаревшая команда не выполняется.
          if (projectId !== activeId) {
            return Promise.resolve();
          }
          executed.push(entry);
          return Promise.resolve();
        },
      }
    );
    fixture = panel;
    return { panel, received, executed };
  }

  async function waitForReceived(
    received: readonly unknown[],
    failureMessage: string,
  ): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (received.length === 0) {
      if (Date.now() > deadline) {
        throw new Error(failureMessage);
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  test('переключение во время проверки принятой команды без узла не выполняет её в новом проекте', async () => {
    const { panel, received, executed } = setupProjectSwitchRace();
    panel.send({ type: 'command', command: panelCommand, projectId: 'p1' });
    // Сообщение о переключении приходит до завершения проверки команды.
    panel.send({ type: 'command', command: 'selectProject', payload: { projectId: 'p2' } });
    await waitForReceived(received, 'принятая команда не дошла до Container');
    assert.strictEqual(activeId, 'p2');
    assert.deepStrictEqual(received, [{ projectId: 'p1', command: panelCommand }]);
    assert.deepStrictEqual(executed, []);
  });

  test('переключение во время проверки уже принятого действия узла не выполняет его в новом проекте', async () => {
    const { panel, received, executed } = setupProjectSwitchRace();
    const nodeId = panel.rootNodes[0]?.id;
    assert.ok(nodeId);
    panel.send({
      type: 'command',
      command: 'executeNodeAction',
      projectId: 'p1',
      payload: { nodeId, actionId: panelCommand },
    });
    panel.send({ type: 'command', command: 'selectProject', payload: { projectId: 'p2' } });
    await waitForReceived(received, 'действие узла не дошло до Container');
    assert.strictEqual(activeId, 'p2');
    assert.deepStrictEqual(received, [{ projectId: 'p1', command: panelCommand, nodeId: 'node' }]);
    assert.deepStrictEqual(executed, []);
  });

  async function loadChildrenWithProject(
    panel: NonNullable<typeof fixture>,
    nodeId: string,
  ): Promise<readonly TreeNodeDtoLike[]> {
    panel.send({
      type: 'request',
      requestId: `load-${nodeId}`,
      name: 'loadChildren',
      projectId: 'p1',
      payload: { nodeId },
    });
    const deadline = Date.now() + 30_000;
    for (;;) {
      const messages = panel.postedMessages.filter(
        (item): item is { type: 'childrenLoaded'; nodeId: string; children: readonly TreeNodeDtoLike[]; done: boolean } =>
          typeof item === 'object' && item !== null
          && (item as { type?: string }).type === 'childrenLoaded'
          && (item as { nodeId?: string }).nodeId === nodeId,
      );
      const finalChunk = messages.find((message) => message.done);
      if (finalChunk) {
        return messages.flatMap((message) => [...message.children]);
      }
      if (Date.now() > deadline) {
        throw new Error(`не получено завершение loadChildren для узла ${nodeId}`);
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  test('выбор узла с командой, двойной клик по подсистеме и команда без имени передают проект', async () => {
    const { panel, received, executed } = setupProjectSwitchRace();
    const openForm = 'onecdev.openFormModule';
    const openSubsystem = 'onecdev.openSubsystemEditor';
    const existing = new Set(await vscode.commands.getCommands(true));
    const probes = [openForm, openSubsystem]
      .filter((command) => !existing.has(command))
      .map((command) => vscode.commands.registerCommand(command, () => undefined));
    try {
      const root = panel.rootNodes.find((node) => node.kind === 'configuration');
      assert.ok(root);
      const groups = await loadChildrenWithProject(panel, root.id);
      const common = groups.find((node) => node.kind === 'group-common');
      assert.ok(common);
      const commonGroups = await loadChildrenWithProject(panel, common.id);

      const subsystemsCollection = commonGroups.find((node) => node.label === 'Подсистемы');
      assert.ok(subsystemsCollection);
      const subsystem = (await loadChildrenWithProject(panel, subsystemsCollection.id))
        .find((node) => node.kind === 'Subsystem');
      assert.ok(subsystem);

      const formsCollection = commonGroups.find((node) => node.label === 'Общие формы');
      assert.ok(formsCollection);
      const form = (await loadChildrenWithProject(panel, formsCollection.id))
        .find((node) => node.kind === 'CommonForm');
      assert.ok(form);

      // Выбор узла с singleClickCommand выполняет команду в зафиксированном проекте.
      panel.send({ type: 'command', command: 'selectNode', projectId: 'p1', payload: { nodeId: form.id } });
      await waitForReceived(received, 'команда выбора узла не дошла до Container');
      assert.deepStrictEqual(received, [{ projectId: 'p1', command: openForm, nodeId: 'node' }]);
      assert.deepStrictEqual(executed, [{ projectId: 'p1', command: openForm, nodeId: 'node' }]);

      // Двойной клик по подсистеме открывает редактор в зафиксированном проекте.
      received.length = 0;
      executed.length = 0;
      panel.send({ type: 'command', command: 'nodeDefault', projectId: 'p1', payload: { nodeId: subsystem.id } });
      await waitForReceived(received, 'команда открытия подсистемы не дошла до Container');
      assert.deepStrictEqual(received, [{ projectId: 'p1', command: openSubsystem, nodeId: 'node' }]);
      assert.deepStrictEqual(executed, [{ projectId: 'p1', command: openSubsystem, nodeId: 'node' }]);

      // Сообщение command без имени не выполняет команду и не мешает следующей.
      received.length = 0;
      executed.length = 0;
      panel.send({ type: 'command', projectId: 'p1' });
      panel.send({ type: 'command', command: panelCommand, projectId: 'p1' });
      await waitForReceived(received, 'команда без имени не пропустила следующую команду');
      assert.deepStrictEqual(received, [{ projectId: 'p1', command: panelCommand }]);
      assert.deepStrictEqual(executed, [{ projectId: 'p1', command: panelCommand }]);
    } finally {
      for (const probe of probes) {
        probe.dispose();
      }
    }
  });

  test('старое сохранённое выделение принимается однократно для единственной папки', async () => {
    activeId = 'p1';
    const probeState = createFakeMemento();
    projects = [{ id: 'p1', name: 'A', path: '/workspace/A' }];
    listeners = [];
    executed = [];
    const probe = createUniversalPanelFixture(probeState, () => undefined, undefined, {
      list: () => projects,
      activeId: () => activeId,
      select: () => true,
      onDidChange: () => ({ dispose: () => undefined }),
    });
    const legacyKey = probe.rootNodes[0]?.key;
    assert.ok(legacyKey);
    probe.dispose();
    const state = createFakeMemento();
    await state.update('onecdev.universalPanel.selectedNodeKey', legacyKey);
    fixture = createUniversalPanelFixture(state, () => undefined, undefined, {
      list: () => projects,
      activeId: () => activeId,
      select: () => true,
      onDidChange: () => ({ dispose: () => undefined }),
    });
    assert.strictEqual(fixture.initialState.state.selectedNodeId, fixture.rootNodes[0]?.id);
    assert.strictEqual(fixture.initialState.state.projectId, 'p1');
    fixture.dispose();
    fixture = undefined;

    // Проектное сохранённое значение читается напрямую.
    const projectState = createFakeMemento();
    await projectState.update('onecdev.universalPanel.selectedNodeKey:p1', legacyKey);
    fixture = createUniversalPanelFixture(projectState, () => undefined, undefined, {
      list: () => projects,
      activeId: () => activeId,
      select: () => true,
      onDidChange: () => ({ dispose: () => undefined }),
    });
    assert.strictEqual(fixture.initialState.state.selectedNodeId, fixture.rootNodes[0]?.id);
    fixture.dispose();
    fixture = undefined;

    // Старое сохранение не принимается, если первым идёт другой проект.
    const mismatchedState = createFakeMemento();
    await mismatchedState.update('onecdev.universalPanel.selectedNodeKey', legacyKey);
    activeId = 'p2';
    fixture = createUniversalPanelFixture(mismatchedState, () => undefined, undefined, {
      list: () => [{ id: 'p1', name: 'A', path: '/workspace/A' }, { id: 'p2', name: 'B', path: '/workspace/B' }],
      activeId: () => activeId,
      select: () => true,
      onDidChange: () => ({ dispose: () => undefined }),
    });
    assert.strictEqual(fixture.initialState.state.selectedNodeId ?? null, null);
    fixture.dispose();
    fixture = undefined;
    activeId = 'p1';
  });

  test('выбор узла сохраняется отдельно для каждого проекта', () => {
    activeId = 'p1';
    const state = createFakeMemento();
    projects = [
      { id: 'p1', name: 'A', path: '/workspace/A' },
      { id: 'p2', name: 'B', path: '/workspace/B' },
    ];
    listeners = [];
    executed = [];
    fixture = createUniversalPanelFixture(state, () => undefined, undefined, {
      list: () => projects,
      activeId: () => activeId,
      select: (projectId) => {
        activeId = projectId;
        for (const listener of listeners) {
          listener();
        }
        return true;
      },
      onDidChange: (listener) => {
        listeners.push(listener);
        return { dispose: () => undefined };
      },
    });
    const nodeId = fixture.rootNodes[0]?.id;
    assert.ok(nodeId);
    fixture.send({ type: 'command', command: 'toggleNode', projectId: 'p1', payload: { nodeId, open: true } });
    fixture.send({ type: 'command', command: 'selectNode', projectId: 'p1', payload: { nodeId } });
    fixture.send({ type: 'command', command: 'selectProject', payload: { projectId: 'p2' } });
    fixture.send({ type: 'command', command: 'selectNode', projectId: 'p2', payload: { nodeId } });
    fixture.send({ type: 'command', command: 'selectProject', payload: { projectId: 'p1' } });
    // Ключи выбора хранятся в workspaceState с привязкой к проекту.
    const keyP1 = state.get<string>('onecdev.universalPanel.selectedNodeKey:p1');
    const keyP2 = state.get<string>('onecdev.universalPanel.selectedNodeKey:p2');
    assert.ok(keyP1);
    assert.strictEqual(keyP2, keyP1);
  });
});

interface PanelStateMessageLike {
  readonly type?: string;
  readonly state?: {
    readonly rootNodes: readonly TreeNodeDtoLike[];
    readonly treeGeneration?: number;
    readonly workingSetFilter?: { readonly active: boolean; readonly pending: boolean };
    readonly projectId?: string;
  };
}

suite('Панель навигатора — устаревшее поколение снимка дерева (#402)', () => {
  const panelCommand = 'onecdev.test.panelStaleCommand';
  const cfeEvolcRoot = path.resolve(__dirname, '../../../example/2.20/src/cfe/EVOLC');
  let registration: vscode.Disposable | undefined;

  setup(() => {
    registration = vscode.commands.registerCommand(panelCommand, () => undefined);
  });

  teardown(() => {
    registration?.dispose();
    registration = undefined;
  });

  const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  function lastStateOf(panel: ReturnType<typeof createUniversalPanelFixture>): PanelStateMessageLike['state'] {
    for (let index = panel.postedMessages.length - 1; index >= 0; index -= 1) {
      const message = panel.postedMessages[index] as PanelStateMessageLike;
      if (message.type === 'state' && message.state) {
        return message.state;
      }
    }
    throw new Error('панель не публиковала состояние');
  }

  function createPanel(projectIds: readonly string[] = ['p1']) {
    let activeId = projectIds[0];
    let projects = projectIds.map((id) => ({ id, name: id.toUpperCase(), path: `/workspace/${id}` }));
    const listeners: (() => void)[] = [];
    const calls: { projectId: string; command: string; node?: MetadataNode }[] = [];
    const panel = createUniversalPanelFixture(createFakeMemento(), () => undefined, undefined, {
      list: () => projects,
      activeId: () => activeId,
      select: (projectId) => {
        if (!projects.some((project) => project.id === projectId)) {
          return false;
        }
        activeId = projectId;
        for (const listener of listeners) {
          listener();
        }
        return true;
      },
      onDidChange: (listener) => {
        listeners.push(listener);
        return { dispose: () => undefined };
      },
      executeCommand: (projectId, command, node) => {
        calls.push({ projectId, command, node });
        return Promise.resolve();
      },
    });
    return {
      panel,
      calls,
      setProjects: (next: typeof projects) => { projects = next; for (const listener of listeners) { listener(); } },
    };
  }

  test('отложенная команда со старым nodeId после обновления дерева не адресует новый узел', async () => {
    const { panel, calls } = createPanel();
    try {
      const firstRoot = panel.rootNodes[0];
      assert.ok(firstRoot);
      assert.strictEqual(firstRoot.kind, 'configuration');
      const oldNodeId = firstRoot.id;
      const oldGeneration = panel.initialState.state.treeGeneration;
      assert.ok(typeof oldGeneration === 'number');

      panel.treeProvider.updateEntries([{ kind: 'cfe', rootPath: cfeEvolcRoot }]);
      panel.provider.refresh();

      const nextState = lastStateOf(panel);
      assert.ok(nextState);
      const nextRoot = nextState.rootNodes[0];
      assert.ok(nextRoot);
      assert.strictEqual(nextRoot.label, 'Расширения');
      assert.strictEqual(nextRoot.kind, 'extensions-root');
      assert.notStrictEqual(nextRoot.id, oldNodeId);
      assert.ok(typeof nextState.treeGeneration === 'number');
      assert.ok(nextState.treeGeneration > oldGeneration);

      // Устаревшее поколение снимка и устаревший id (даже с актуальным поколением) отбрасываются.
      panel.send({
        type: 'command', command: panelCommand, projectId: 'p1',
        treeGeneration: oldGeneration, payload: { nodeId: oldNodeId },
      });
      panel.send({
        type: 'command', command: panelCommand, projectId: 'p1',
        treeGeneration: nextState.treeGeneration, payload: { nodeId: oldNodeId },
      });
      panel.send({
        type: 'request', requestId: 'stale-load', name: 'loadChildren', projectId: 'p1',
        treeGeneration: oldGeneration, payload: { nodeId: oldNodeId },
      });
      panel.send({
        type: 'request', requestId: 'stale-load-2', name: 'loadChildren', projectId: 'p1',
        treeGeneration: nextState.treeGeneration, payload: { nodeId: oldNodeId },
      });
      await delay(100);
      assert.strictEqual(calls.length, 0);
      assert.ok(!panel.postedMessages.some((message) => (message as { type?: string; nodeId?: string }).type === 'childrenLoaded'
        && (message as { nodeId?: string }).nodeId === oldNodeId));

      // Свежее сообщение с новым id получает именно новый корень.
      panel.send({
        type: 'command', command: panelCommand, projectId: 'p1',
        treeGeneration: nextState.treeGeneration, payload: { nodeId: nextRoot.id },
      });
      await delay(100);
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].projectId, 'p1');
      assert.strictEqual(calls[0].command, panelCommand);
      assert.strictEqual(calls[0].node?.textLabel, 'Расширения');
    } finally {
      panel.dispose();
    }
  });

  test('смена поиска, фильтра и перезагрузка закрывают старое поколение сообщений', async () => {
    const { panel, calls } = createPanel();
    try {
      const root = panel.rootNodes[0];
      assert.ok(root);
      const rootId = root.id;
      const initialGeneration = panel.initialState.state.treeGeneration;
      assert.ok(typeof initialGeneration === 'number');

      panel.send({
        type: 'request', requestId: 'search', name: 'search', projectId: 'p1',
        payload: { query: 'Справочники' },
      });
      await delay(100);
      const searchedState = lastStateOf(panel);
      assert.ok(searchedState);
      assert.ok(typeof searchedState.treeGeneration === 'number');
      assert.ok(searchedState.treeGeneration > initialGeneration);

      panel.send({
        type: 'command', command: panelCommand, projectId: 'p1',
        treeGeneration: initialGeneration, payload: { nodeId: rootId },
      });
      await delay(100);
      assert.strictEqual(calls.length, 0);

      await panel.toggleWorkingSetFilter();
      await delay(100);
      const filteredState = lastStateOf(panel);
      assert.ok(filteredState);
      assert.strictEqual(filteredState.workingSetFilter?.active, true);
      assert.ok(typeof filteredState.treeGeneration === 'number');
      assert.ok(filteredState.treeGeneration > searchedState.treeGeneration);

      panel.send({
        type: 'command', command: panelCommand, projectId: 'p1',
        treeGeneration: searchedState.treeGeneration, payload: { nodeId: rootId },
      });
      await delay(100);
      assert.strictEqual(calls.length, 0);

      panel.provider.refresh();
      const refreshedState = lastStateOf(panel);
      assert.ok(refreshedState);
      assert.ok(typeof refreshedState.treeGeneration === 'number');
      assert.ok(refreshedState.treeGeneration > filteredState.treeGeneration);

      panel.send({
        type: 'command', command: panelCommand, projectId: 'p1',
        treeGeneration: filteredState.treeGeneration, payload: { nodeId: rootId },
      });
      await delay(100);
      assert.strictEqual(calls.length, 0);

      panel.send({
        type: 'command', command: panelCommand, projectId: 'p1',
        treeGeneration: refreshedState.treeGeneration,
      });
      await delay(100);
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].command, panelCommand);
    } finally {
      panel.dispose();
    }
  });

  test('пустой ответ loadChildren несёт поколение снимка дерева', async () => {
    const panel = createUniversalPanelFixture(undefined, undefined, []);
    try {
      const root = panel.rootNodes[0];
      assert.ok(root);
      const children = await panel.loadChildren(root.id);
      assert.deepStrictEqual(children, []);
      const loaded = panel.postedMessages.find((message) =>
        (message as { type?: string; nodeId?: string; done?: boolean }).type === 'childrenLoaded'
        && (message as { nodeId?: string }).nodeId === root.id
        && (message as { done?: boolean }).done === true,
      ) as { treeGeneration?: number } | undefined;
      assert.ok(loaded);
      assert.strictEqual(loaded.treeGeneration, panel.initialState.state.treeGeneration);
    } finally {
      panel.dispose();
    }
  });

  test('смена проекта туда-обратно делает старые поколения недействительными', async () => {
    const { panel, calls } = createPanel(['p1', 'p2']);
    try {
      const initialRoot = panel.rootNodes[0];
      assert.ok(initialRoot);
      const generationP1 = panel.initialState.state.treeGeneration;
      assert.ok(typeof generationP1 === 'number');

      panel.send({ type: 'command', command: 'selectProject', payload: { projectId: 'p2' } });
      await delay(50);
      const stateP2 = lastStateOf(panel);
      assert.ok(stateP2);
      assert.strictEqual(stateP2.projectId, 'p2');
      assert.ok(typeof stateP2.treeGeneration === 'number');
      assert.ok(stateP2.treeGeneration > generationP1);
      const rootP2 = stateP2.rootNodes[0];
      assert.ok(rootP2);

      panel.send({
        type: 'command', command: panelCommand, projectId: 'p2',
        treeGeneration: generationP1, payload: { nodeId: rootP2.id },
      });
      await delay(50);
      assert.strictEqual(calls.length, 0);

      panel.send({ type: 'command', command: 'selectProject', payload: { projectId: 'p1' } });
      await delay(50);
      const stateBack = lastStateOf(panel);
      assert.ok(stateBack);
      assert.strictEqual(stateBack.projectId, 'p1');
      assert.ok(typeof stateBack.treeGeneration === 'number');
      assert.ok(stateBack.treeGeneration > stateP2.treeGeneration);
      const rootBack = stateBack.rootNodes[0];
      assert.ok(rootBack);

      panel.send({
        type: 'command', command: panelCommand, projectId: 'p1',
        treeGeneration: stateP2.treeGeneration, payload: { nodeId: rootBack.id },
      });
      await delay(50);
      assert.strictEqual(calls.length, 0);

      panel.send({
        type: 'command', command: panelCommand, projectId: 'p1',
        treeGeneration: stateBack.treeGeneration, payload: { nodeId: rootBack.id },
      });
      await delay(50);
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].projectId, 'p1');
      assert.strictEqual(calls[0].node?.textLabel, rootBack.label);
    } finally {
      panel.dispose();
    }
  });
});
