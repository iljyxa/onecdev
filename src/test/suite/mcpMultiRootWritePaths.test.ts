/**
 * #181: MCP-инструменты записи в многопапочном окне.
 *
 * Проверяется, что:
 * - допустимые корни записи — все открытые папки, а не только закреплённая;
 * - абсолютный путь во второй папке выбирает её проектный контекст целиком
 *   (сервисы, настройки/секреты, пост-мутационное обновление дерева);
 * - относительный путь при нескольких корнях отклоняется как неоднозначный;
 * - инструменты с несколькими путями отклоняют пути из разных проектов;
 * - удаление папки из топологии сразу исключает её из допустимых корней.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { CfeBorrowService } from '../../infra/cfe/CfeBorrowService';
import { ConfigurationOperationGuard } from '../../infra/process/ConfigurationOperationGuard';
import { ConfigurationScaffoldService } from '../../infra/xml/ConfigurationScaffoldService';
import { ExternalObjectService } from '../../infra/xml/ExternalObjectService';
import { registerConfigLifecycleTools } from '../../ui/mcp/registration/McpConfigLifecycleTools';
import { registerExternalObjectTools } from '../../ui/mcp/registration/McpExternalObjectTools';
import {
  McpMutationGate,
  workspaceWritePathHint,
} from '../../ui/mcp/registration/McpMutationGate';
import type { McpRegistrationDeps } from '../../ui/mcp/registration/McpRegistrationDeps';
import type { McpProjectScope } from '../../ui/mcp/registration/McpProjectScope';
import { createTestProjectSecretStorage } from './support/projectSecrets';

type ToolHandler = (args: Record<string, unknown>) => unknown;

interface ProjectFixture {
  readonly folder: vscode.WorkspaceFolder;
  readonly services: Record<string, unknown>;
  readonly mutated: string[];
  readonly suppressed: string[];
  readonly lines: string[];
}

interface Harness {
  readonly tools: Map<string, ToolHandler>;
  readonly gate: McpMutationGate;
  readonly scopes: McpProjectScope[];
  readonly projectA: ProjectFixture;
  readonly projectB: ProjectFixture;
  call(name: string, args: Record<string, unknown>): Promise<CallToolResult>;
}

function createProjectFixture(
  root: string,
  name: string,
  index: number,
  overrides: Record<string, unknown> = {}
): ProjectFixture {
  const folder: vscode.WorkspaceFolder = {
    uri: vscode.Uri.file(root),
    name,
    index,
  };
  const mutated: string[] = [];
  const suppressed: string[] = [];
  const lines: string[] = [];
  const services: Record<string, unknown> = {
    workspaceFolder: folder,
    outputChannel: { appendLine: (line: string) => lines.push(line) },
    configurationOperationGuard: new ConfigurationOperationGuard(),
    externalObjectService: new ExternalObjectService(),
    configurationScaffoldService: new ConfigurationScaffoldService(),
    cfeBorrowService: new CfeBorrowService(),
    projectSecretStorage: createTestProjectSecretStorage(folder.uri.fsPath),
    suppressConfigurationReloadForFiles: (files: string[]) => suppressed.push(...files),
    markChangedConfigurationByFiles: (files: string[]) => mutated.push(...files),
    treeProvider: { refreshCacheForFiles: () => true, refresh: () => undefined },
    refreshActionsView: () => undefined,
    ...overrides,
  };
  return { folder, services, mutated, suppressed, lines };
}

function createHarness(projectA: ProjectFixture, projectB: ProjectFixture): Harness {
  const tools = new Map<string, ToolHandler>();
  const server = {
    registerTool: (name: string, _config: unknown, handler: ToolHandler) => {
      tools.set(name, handler);
    },
  };
  const scopes: McpProjectScope[] = [
    { rootPath: projectA.folder.uri.fsPath, services: projectA.services as never },
    { rootPath: projectB.folder.uri.fsPath, services: projectB.services as never },
  ];
  const gate = new McpMutationGate(projectA.services as never, () => scopes);
  const deps = {
    services: projectA.services,
    xmlEditor: {},
    paths: {},
    properties: {},
    mutations: {},
    gate,
  } as unknown as McpRegistrationDeps;
  registerExternalObjectTools(server as never, deps);
  registerConfigLifecycleTools(server as never, deps);
  return {
    tools,
    gate,
    scopes,
    projectA,
    projectB,
    async call(name, args) {
      const handler = tools.get(name);
      assert.ok(handler, `инструмент ${name} не зарегистрирован`);
      return await handler(args) as CallToolResult;
    },
  };
}

function text(result: CallToolResult): string {
  const part = result.content[0];
  return part.type === 'text' ? part.text : '';
}

suite('McpMutationGate — многопапочная политика путей (#181)', () => {
  let sandbox: string;
  let rootA: string;
  let rootB: string;
  let nested: string;
  let outside: string;

  setup(() => {
    sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-mcp-multi-gate-')));
    rootA = path.join(sandbox, 'a');
    rootB = path.join(sandbox, 'b');
    nested = path.join(rootB, 'nested');
    outside = path.join(sandbox, 'outside');
    fs.mkdirSync(path.join(rootA, 'src'), { recursive: true });
    fs.mkdirSync(path.join(rootB, 'src'), { recursive: true });
    fs.mkdirSync(nested, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
  });

  teardown(() => {
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  test('workspaceRoots перечисляет все корни; подсказка описания статична и ограничена бюджетом', () => {
    const projectA = createProjectFixture(rootA, 'a', 0);
    const projectB = createProjectFixture(rootB, 'b', 1);
    const gate = new McpMutationGate(projectA.services as never, () => [
      { rootPath: projectA.folder.uri.fsPath, services: projectA.services as never },
      { rootPath: projectB.folder.uri.fsPath, services: projectB.services as never },
    ]);
    assert.deepStrictEqual(gate.workspaceRoots(), [projectA.folder.uri.fsPath, projectB.folder.uri.fsPath]);
    const hint = workspaceWritePathHint();
    assert.ok(!hint.includes(projectA.folder.uri.fsPath), hint);
    assert.ok(!hint.includes(projectB.folder.uri.fsPath), hint);
    assert.ok(hint.length <= 120, `подсказка описания должна оставаться короткой: ${String(hint.length)}`);
    assert.match(hint, /workspace/);
    assert.deepStrictEqual(new McpMutationGate({} as never).workspaceRoots(), []);
  });

  test('resolveWorkspaceWriteTarget выбирает контекст владельца, включая вложенный корень', () => {
    const asserted: string[] = [];
    const projectA = createProjectFixture(rootA, 'a', 0);
    const projectB = createProjectFixture(rootB, 'b', 1, {
      assertProjectWriteTarget: (targetPath: string) => asserted.push(targetPath),
    });
    const nestedFixture = createProjectFixture(nested, 'nested', 2);
    const gate = new McpMutationGate(projectA.services as never, () => [
      { rootPath: projectA.folder.uri.fsPath, services: projectA.services as never },
      { rootPath: projectB.folder.uri.fsPath, services: projectB.services as never },
      { rootPath: nestedFixture.folder.uri.fsPath, services: nestedFixture.services as never },
    ]);

    const target = gate.resolveWorkspaceWriteTarget(path.join(projectB.folder.uri.fsPath, 'src', 'epf'));
    assert.strictEqual(target.rootPath, projectB.folder.uri.fsPath);
    assert.strictEqual(target.services, projectB.services);
    assert.strictEqual(target.path, path.join(projectB.folder.uri.fsPath, 'src', 'epf'));
    assert.deepStrictEqual(asserted, [target.path]);

    const nestedTarget = gate.resolveWorkspaceWriteTarget(path.join(nestedFixture.folder.uri.fsPath, 'src'));
    assert.strictEqual(nestedTarget.rootPath, nestedFixture.folder.uri.fsPath);
    assert.strictEqual(nestedTarget.services, nestedFixture.services);

    assert.strictEqual(
      gate.resolveWorkspaceWritePath(path.join(projectA.folder.uri.fsPath, 'src')),
      path.join(projectA.folder.uri.fsPath, 'src')
    );
  });

  test('resolveWorkspaceWritePathInScope пропускает тот же проект и отклоняет другой', () => {
    const projectA = createProjectFixture(rootA, 'a', 0);
    const projectB = createProjectFixture(rootB, 'b', 1);
    const gate = new McpMutationGate(projectA.services as never, () => [
      { rootPath: projectA.folder.uri.fsPath, services: projectA.services as never },
      { rootPath: projectB.folder.uri.fsPath, services: projectB.services as never },
    ]);
    const target = gate.resolveWorkspaceWriteTarget(path.join(projectB.folder.uri.fsPath, 'object.xml'));
    assert.strictEqual(
      gate.resolveWorkspaceWritePathInScope(path.join(projectB.folder.uri.fsPath, 'Module.bsl'), target, 'formModulePath'),
      path.join(projectB.folder.uri.fsPath, 'Module.bsl')
    );
    assert.throws(
      () => gate.resolveWorkspaceWritePathInScope(path.join(projectA.folder.uri.fsPath, 'Module.bsl'), target, 'formModulePath'),
      (error: unknown) => error instanceof Error
        && error.message.includes('formModulePath')
        && error.message.includes(projectA.folder.uri.fsPath)
        && error.message.includes(projectB.folder.uri.fsPath)
        && error.message.includes('Допустимые корни')
    );
  });

  test('assertOptionalPathInScope допускает отсутствие/вне workspace и отклоняет чужой проект', () => {
    const projectA = createProjectFixture(rootA, 'a', 0);
    const projectB = createProjectFixture(rootB, 'b', 1);
    const gate = new McpMutationGate(projectA.services as never, () => [
      { rootPath: projectA.folder.uri.fsPath, services: projectA.services as never },
      { rootPath: projectB.folder.uri.fsPath, services: projectB.services as never },
    ]);
    const target = gate.resolveWorkspaceWriteTarget(path.join(projectB.folder.uri.fsPath, 'out.cf'));
    assert.doesNotThrow(() => gate.assertOptionalPathInScope(undefined, target, 'configPath'));
    assert.doesNotThrow(() => gate.assertOptionalPathInScope(path.join(outside, 'env.json'), target, 'configPath'));
    assert.doesNotThrow(() => gate.assertOptionalPathInScope(path.join(projectB.folder.uri.fsPath, 'Configuration.xml'), target, 'configPath'));
    assert.throws(
      () => gate.assertOptionalPathInScope(path.join('relative', 'env.json'), target, 'configPath'),
      (error: unknown) => error instanceof Error
        && error.message.includes('configPath')
        && error.message.includes('неоднозначен')
        && error.message.includes(projectA.folder.uri.fsPath)
        && error.message.includes(projectB.folder.uri.fsPath)
    );
    assert.throws(
      () => gate.assertOptionalPathInScope(path.join(projectA.folder.uri.fsPath, 'Configuration.xml'), target, 'configPath'),
      (error: unknown) => error instanceof Error
        && error.message.includes('configPath')
        && error.message.includes(projectA.folder.uri.fsPath)
        && error.message.includes(projectB.folder.uri.fsPath)
        && error.message.includes('Допустимые корни')
    );

    // В однопапочном окне прежний контракт сохраняется: относительный путь допустим.
    const singleGate = new McpMutationGate(projectA.services as never, () => [
      { rootPath: projectA.folder.uri.fsPath, services: projectA.services as never },
    ]);
    const singleTarget = singleGate.resolveWorkspaceWriteTarget(path.join(projectA.folder.uri.fsPath, 'out.cf'));
    assert.doesNotThrow(() => singleGate.assertOptionalPathInScope(path.join('relative', 'env.json'), singleTarget, 'configPath'));
  });

  test('afterMutation и afterMutationIfSucceeded применяют сервисы выбранного проекта', () => {
    const projectA = createProjectFixture(rootA, 'a', 0);
    const projectB = createProjectFixture(rootB, 'b', 1);
    let refreshCalls = 0;
    projectB.services.treeProvider = {
      refreshCacheForFiles: () => false,
      refresh: () => {
        refreshCalls += 1;
      },
    };
    const gate = new McpMutationGate(projectA.services as never, () => [
      { rootPath: projectA.folder.uri.fsPath, services: projectA.services as never },
      { rootPath: projectB.folder.uri.fsPath, services: projectB.services as never },
    ]);
    const files = [path.join(projectB.folder.uri.fsPath, 'created.xml')];
    gate.afterMutation(files, projectB.services as never);
    assert.deepStrictEqual(projectB.mutated, files);
    assert.deepStrictEqual(projectB.suppressed, files);
    assert.strictEqual(refreshCalls, 1);
    assert.deepStrictEqual(projectA.mutated, []);
    assert.deepStrictEqual(projectA.suppressed, []);

    gate.afterMutation([], projectB.services as never);
    assert.strictEqual(refreshCalls, 1);
    gate.afterMutationIfSucceeded(files, false, projectB.services as never);
    assert.strictEqual(projectB.mutated.length, 1);
    gate.afterMutationIfSucceeded(files, true, projectB.services as never);
    assert.strictEqual(projectB.mutated.length, 2);
    gate.afterMutationIfSucceeded(undefined, true, projectB.services as never);
  });
});

suite('MCP-инструменты записи — многопапочное окно (#181)', () => {
  let sandbox: string;
  let projectA: ProjectFixture;
  let projectB: ProjectFixture;
  let harness: Harness;

  setup(() => {
    sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-mcp-multi-tools-')));
    fs.mkdirSync(path.join(sandbox, 'a', 'src'), { recursive: true });
    fs.mkdirSync(path.join(sandbox, 'b', 'src'), { recursive: true });
    projectA = createProjectFixture(path.join(sandbox, 'a'), 'project-a', 0);
    projectB = createProjectFixture(path.join(sandbox, 'b'), 'project-b', 1);
    harness = createHarness(projectA, projectB);
  });

  teardown(() => {
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  test('create_epf/create_configuration пишут во вторую папку и обновляют её дерево, а не первую', async () => {
    const outputDir = path.join(projectB.folder.uri.fsPath, 'epf-out');
    const epf = await harness.call('onecdev_create_epf', { name: 'Обработка1', outputDir });
    assert.notStrictEqual(epf.isError, true, text(epf));
    assert.ok(projectB.mutated.length > 0);
    assert.deepStrictEqual(projectA.mutated, []);
    for (const file of projectB.mutated) {
      assert.ok(fs.existsSync(file), file);
    }

    projectB.mutated.length = 0;
    const configDir = path.join(projectB.folder.uri.fsPath, 'cf-out');
    const config = await harness.call('onecdev_create_configuration', { name: 'Конфигурация1', outputDir: configDir });
    assert.notStrictEqual(config.isError, true, text(config));
    assert.ok(projectB.mutated.length > 0);
    assert.deepStrictEqual(projectA.mutated, []);
  });

  test('относительный путь при нескольких корнях отклоняется с подсказкой', async () => {
    const result = await harness.call('onecdev_create_epf', {
      name: 'Обработка2',
      outputDir: path.join('src', 'target'),
    });
    assert.strictEqual(result.isError, true);
    assert.match(text(result), /неоднозначен/);
    assert.ok(text(result).includes(projectA.folder.uri.fsPath), text(result));
    assert.ok(text(result).includes(projectB.folder.uri.fsPath), text(result));
    assert.deepStrictEqual(projectA.mutated, []);
    assert.deepStrictEqual(projectB.mutated, []);
  });

  test('create_extension отклоняет configPath из другого открытого проекта', async () => {
    const result = await harness.call('onecdev_create_extension', {
      name: 'Расширение1',
      noRole: true,
      outputDir: path.join(projectB.folder.uri.fsPath, 'cfe-out'),
      configPath: path.join(projectA.folder.uri.fsPath, 'Configuration.xml'),
    });
    assert.strictEqual(result.isError, true);
    assert.match(text(result), /configPath/);
    assert.match(text(result), /другой папке рабочей области/);
    assert.deepStrictEqual(projectA.mutated, []);
    assert.deepStrictEqual(projectB.mutated, []);
  });

  test('epf_bsp_add_command отклоняет formModulePath из другого проекта', async () => {
    const outputDir = path.join(projectB.folder.uri.fsPath, 'epf-bsp');
    const created = await harness.call('onecdev_create_epf', { name: 'Обработка3', outputDir });
    assert.notStrictEqual(created.isError, true, text(created));
    projectB.mutated.length = 0;
    projectB.suppressed.length = 0;

    const result = await harness.call('onecdev_epf_bsp_add_command', {
      objectPath: path.join(outputDir, 'Обработка3.xml'),
      identifier: 'Команда1',
      formModulePath: path.join(projectA.folder.uri.fsPath, 'Module.bsl'),
    });
    assert.strictEqual(result.isError, true);
    assert.match(text(result), /formModulePath/);
    assert.match(text(result), /другой папке рабочей области/);
    assert.deepStrictEqual(projectB.mutated, []);
  });

  test('cfe_borrow берёт контекст из extensionRoot и отклоняет configRoot другого проекта', async () => {
    const calls: unknown[][] = [];
    const methodCalls: string[] = [];
    projectB.services.cfeBorrowService = {
      borrowForm: (...args: unknown[]) => {
        methodCalls.push('form');
        calls.push(args);
        return { files: [] };
      },
      borrowChild: (...args: unknown[]) => {
        methodCalls.push('child');
        calls.push(args);
        return { files: [] };
      },
      borrowObject: (...args: unknown[]) => {
        methodCalls.push('object');
        calls.push(args);
        return { files: [] };
      },
    };
    const extensionRoot = path.join(projectB.folder.uri.fsPath, 'EVOLC');
    const wrong = await harness.call('onecdev_cfe_borrow', {
      configRoot: path.join(projectA.folder.uri.fsPath, 'src', 'cf'),
      extensionRoot,
      typeName: 'Catalog',
      objectName: 'Банки',
    });
    assert.strictEqual(wrong.isError, true);
    assert.match(text(wrong), /configRoot/);
    assert.match(text(wrong), /другой папке рабочей области/);
    assert.deepStrictEqual(calls, []);

    const outside = path.join(sandbox, 'outside-cf');
    fs.mkdirSync(outside, { recursive: true });
    const outsideResult = await harness.call('onecdev_cfe_borrow', {
      configRoot: outside,
      extensionRoot,
      typeName: 'Catalog',
      objectName: 'Банки',
    });
    assert.notStrictEqual(outsideResult.isError, true, text(outsideResult));
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0][1], path.resolve(projectB.folder.uri.fsPath, 'EVOLC'));

    const sameConfig = path.join(projectB.folder.uri.fsPath, 'src', 'cf');
    const formResult = await harness.call('onecdev_cfe_borrow', {
      configRoot: sameConfig,
      extensionRoot,
      typeName: 'Catalog',
      objectName: 'Банки',
      formName: 'Форма',
    });
    assert.notStrictEqual(formResult.isError, true, text(formResult));
    const childResult = await harness.call('onecdev_cfe_borrow', {
      configRoot: sameConfig,
      extensionRoot,
      typeName: 'Catalog',
      objectName: 'Банки',
      childTag: 'Attribute',
      childName: 'Реквизит',
    });
    assert.notStrictEqual(childResult.isError, true, text(childResult));
    const incompleteChild = await harness.call('onecdev_cfe_borrow', {
      configRoot: sameConfig,
      extensionRoot,
      typeName: 'Catalog',
      objectName: 'Банки',
      childTag: 'Attribute',
    });
    assert.notStrictEqual(incompleteChild.isError, true, text(incompleteChild));
    assert.deepStrictEqual(methodCalls, ['object', 'form', 'child', 'object']);
  });

  test('dump_cf использует настройки подключения выбранной второй папки', async () => {
    assert.throws(
      () => harness.gate.resolveWorkspaceWriteTarget(path.join(sandbox, 'outside', 'x')),
      /вне рабочего пространства/
    );
    fs.writeFileSync(path.join(projectA.folder.uri.fsPath, 'env.json'), JSON.stringify({
      default: {
        '--ibconnection': '/F/project-a-ib',
        '--path': path.join(sandbox, 'missing-platform-a'),
      },
    }), 'utf-8');
    const result = await harness.call('onecdev_dump_cf', {
      outputFile: path.join(projectB.folder.uri.fsPath, 'out.cf'),
    });
    assert.strictEqual(result.isError, true);
    assert.ok(
      text(result).includes(path.join(projectB.folder.uri.fsPath, 'env.json')),
      `Ожидалась настройка второй папки, реально: ${text(result)}`
    );
  });

  test('dump_all_cfe использует настройки подключения выбранной второй папки', async () => {
    const outputDir = path.join(projectB.folder.uri.fsPath, 'cfe-out');
    fs.mkdirSync(outputDir, { recursive: true });
    const result = await harness.call('onecdev_dump_all_cfe', { outputDir });
    assert.strictEqual(result.isError, true);
    assert.ok(
      text(result).includes(path.join(projectB.folder.uri.fsPath, 'env.json')),
      `Ожидалась настройка второй папки, реально: ${text(result)}`
    );
  });

  test('dump_cf берёт секреты проекта выбранной второй папки', async () => {
    fs.writeFileSync(path.join(projectB.folder.uri.fsPath, 'env.json'), JSON.stringify({
      default: {
        '--ibconnection': '/F/project-b-ib',
      },
    }), 'utf-8');
    projectB.services.projectSecretStorage = createTestProjectSecretStorage(
      projectB.folder.uri.fsPath,
      {
        get: () => Promise.reject(new Error('secret-from-project-b')),
        store: () => Promise.resolve(),
        delete: () => Promise.resolve(),
      }
    );
    const result = await harness.call('onecdev_dump_cf', {
      outputFile: path.join(projectB.folder.uri.fsPath, 'out-secret.cf'),
    });
    assert.strictEqual(result.isError, true);
    assert.ok(text(result).includes('secret-from-project-b'), text(result));
  });

  test('удаление второй папки из топологии исключает её из допустимых корней', async () => {
    const scopes = harness.scopes;
    const removed = scopes.pop();
    assert.ok(removed);
    const result = await harness.call('onecdev_create_epf', {
      name: 'Обработка4',
      outputDir: path.join(projectB.folder.uri.fsPath, 'after-remove'),
    });
    assert.strictEqual(result.isError, true);
    assert.match(text(result), /вне рабочего пространства/);
    assert.ok(text(result).includes(projectA.folder.uri.fsPath), text(result));

    scopes.length = 0;
    const emptyResult = await harness.call('onecdev_create_epf', {
      name: 'Обработка5',
      outputDir: path.join(projectA.folder.uri.fsPath, 'after-remove'),
    });
    assert.strictEqual(emptyResult.isError, true);
    assert.match(text(emptyResult), /нет папок/);
  });
});
