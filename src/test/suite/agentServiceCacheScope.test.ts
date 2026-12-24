import * as assert from 'assert';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  disposeCachedAgentOperationServices,
  getAgentOperationServiceForInteractiveDesigner,
  getCachedAgentOperationService,
} from '../../ui/commands/ext/ExtensionCommandRunner';
import { createTestProjectSecretStorage } from './support/projectSecrets';

function workspaceFolderOf(root: string): vscode.WorkspaceFolder {
  return { uri: vscode.Uri.file(root), name: path.basename(root), index: 0 };
}

function writeAgentProject(root: string): void {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'env.json'), JSON.stringify({
    default: {
      '--ibconnection': `/F${path.join(root, 'ib')}`,
      '--db-user': 'Admin',
      '--db-pwd': '',
    },
  }), 'utf-8');
}

function createOutputChannel(lines: string[]): vscode.OutputChannel {
  return {
    appendLine: (line: string) => {
      lines.push(line);
    },
    show: () => undefined,
  } as unknown as vscode.OutputChannel;
}

function listenOnLoopback(): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => socket.destroy());
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('не удалось получить порт тестового сервера'));
        return;
      }
      resolve({ server, port: address.port });
    });
  });
}

function closeServer(server: net.Server | undefined): Promise<void> {
  if (!server?.listening) {
    return Promise.resolve();
  }
  return new Promise((resolve) => server.close(() => resolve()));
}

function reserveClosedPort(): Promise<number> {
  return listenOnLoopback().then(async ({ server, port }) => {
    await closeServer(server);
    return port;
  });
}

suite('ExtensionCommandRunner — закрытие только выбранного агента (issue #234)', () => {
  const workspaceRef = vscode.workspace as {
    getConfiguration: typeof vscode.workspace.getConfiguration;
  };
  let originalGetConfiguration: typeof vscode.workspace.getConfiguration;
  let portA: number;
  let portB: number;
  let pendingPort: number;
  let parent: string;
  let serverA: net.Server | undefined;
  let serverB: net.Server | undefined;

  setup(async () => {
    parent = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-agent-scope-'));
    const listeningA = await listenOnLoopback();
    const listeningB = await listenOnLoopback();
    serverA = listeningA.server;
    serverB = listeningB.server;
    portA = listeningA.port;
    portB = listeningB.port;
    pendingPort = portB;
    originalGetConfiguration = workspaceRef.getConfiguration;
    workspaceRef.getConfiguration = ((section: string, scope?: vscode.ConfigurationScope | null) => {
      const config = originalGetConfiguration(section, scope);
      if (section !== 'onecdev.agent') {
        return config;
      }
      const scopePath = scope instanceof vscode.Uri ? scope.fsPath : '';
      const folderName = path.basename(scopePath);
      const selectedPort = folderName === 'pending'
        ? pendingPort
        : folderName === 'project-b'
          ? portB
          : portA;
      return {
        ...config,
        get: (name: string, fallback?: unknown) => {
          if (name === 'host') { return '127.0.0.1'; }
          if (name === 'port') { return selectedPort; }
          return fallback;
        },
      };
    }) as typeof vscode.workspace.getConfiguration;
  });

  teardown(async () => {
    workspaceRef.getConfiguration = originalGetConfiguration;
    await disposeCachedAgentOperationServices();
    await closeServer(serverA);
    await closeServer(serverB);
    serverA = undefined;
    serverB = undefined;
    fs.rmSync(parent, { recursive: true, force: true });
  });

  test('dispose с корнем убирает только агента своей папки, соседний остаётся в кэше', async () => {
    const rootA = path.join(parent, 'project-a');
    const rootB = path.join(parent, 'project-b');
    writeAgentProject(rootA);
    writeAgentProject(rootB);
    const folderA = workspaceFolderOf(rootA);
    const folderB = workspaceFolderOf(rootB);
    const secretsA = createTestProjectSecretStorage(rootA);
    const secretsB = createTestProjectSecretStorage(rootB);
    const lines: string[] = [];
    const output = createOutputChannel(lines);

    const firstA = await getAgentOperationServiceForInteractiveDesigner(folderA, output, secretsA);
    assert.ok(firstA, lines.join('\n'));
    assert.strictEqual(firstA.forceDisconnect, true);
    const cachedA = getCachedAgentOperationService(folderA);
    assert.ok(cachedA);
    const cachedAgainA = await getAgentOperationServiceForInteractiveDesigner(folderA, output, secretsA);
    assert.ok(cachedAgainA);
    assert.strictEqual(cachedAgainA.forceDisconnect, false);
    assert.strictEqual(cachedAgainA.service, cachedA);

    const firstB = await getAgentOperationServiceForInteractiveDesigner(folderB, output, secretsB);
    assert.ok(firstB, lines.join('\n'));
    const cachedB = getCachedAgentOperationService(folderB);
    assert.ok(cachedB);
    assert.notStrictEqual(cachedA, cachedB);

    await disposeCachedAgentOperationServices(rootB);

    assert.strictEqual(getCachedAgentOperationService(folderB), undefined);
    assert.strictEqual(getCachedAgentOperationService(folderA), cachedA);

    await disposeCachedAgentOperationServices(rootA);
    assert.strictEqual(getCachedAgentOperationService(folderA), undefined);

    await disposeCachedAgentOperationServices(rootA);
  });

  test('dispose с корнем дожидается незавершённого промиса запуска и не трогает соседа', async () => {
    const rootA = path.join(parent, 'neighbor');
    const rootPending = path.join(parent, 'pending');
    writeAgentProject(rootA);
    writeAgentProject(rootPending);
    const folderA = workspaceFolderOf(rootA);
    const folderPending = workspaceFolderOf(rootPending);
    const secretsA = createTestProjectSecretStorage(rootA);
    const secretsPending = createTestProjectSecretStorage(rootPending);
    const lines: string[] = [];
    const output = createOutputChannel(lines);

    const neighbor = await getAgentOperationServiceForInteractiveDesigner(folderA, output, secretsA);
    assert.ok(neighbor, lines.join('\n'));
    const cachedNeighbor = getCachedAgentOperationService(folderA);

    pendingPort = await reserveClosedPort();
    const pending = getAgentOperationServiceForInteractiveDesigner(folderPending, output, secretsPending);
    const disposing = disposeCachedAgentOperationServices(rootPending);
    let disposeSettled = false;
    void disposing.then(() => {
      disposeSettled = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.strictEqual(disposeSettled, false, 'dispose обязан дождаться незавершённого промиса запуска');
    assert.strictEqual(getCachedAgentOperationService(folderA), cachedNeighbor);

    const pendingResult = await pending;
    await disposing;

    assert.strictEqual(pendingResult, undefined);
    assert.strictEqual(disposeSettled, true);
    assert.strictEqual(getCachedAgentOperationService(folderPending), undefined);
    assert.strictEqual(getCachedAgentOperationService(folderA), cachedNeighbor);
  });

  test('совпадающий SSH-порт двух папок отклоняется до подключения с сообщением о владельце', async () => {
    const rootA = path.join(parent, 'project-a');
    const rootConflict = path.join(parent, 'conflict');
    writeAgentProject(rootA);
    writeAgentProject(rootConflict);
    const folderA = workspaceFolderOf(rootA);
    const folderConflict = workspaceFolderOf(rootConflict);
    const lines: string[] = [];
    const output = createOutputChannel(lines);

    const first = await getAgentOperationServiceForInteractiveDesigner(
      folderA,
      output,
      createTestProjectSecretStorage(rootA)
    );
    assert.ok(first, lines.join('\n'));

    await assert.rejects(
      () => getAgentOperationServiceForInteractiveDesigner(
        folderConflict,
        output,
        createTestProjectSecretStorage(rootConflict)
      ),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /project-a/);
        assert.match(error.message, /conflict/);
        assert.match(error.message, /batch/);
        return true;
      }
    );
    assert.ok(lines.some((line) => line.includes('[agent][error]') && line.includes('SSH-порт')));
    assert.strictEqual(getCachedAgentOperationService(folderConflict), undefined);
  });
});
