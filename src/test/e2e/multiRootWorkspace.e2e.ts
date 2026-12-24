import * as assert from 'assert';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ExtensionApi } from '../../extension';
import { pathKey } from '../../infra/fs/PathKey';
import {
  readAgentCommandSettings,
  type ConnectionParams,
} from '../../ui/commands/ext/ExtensionCommandRunner';

interface ProjectContextLike {
  readonly id: string;
  readonly folder: vscode.WorkspaceFolder;
}

async function waitFor(predicate: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      assert.fail(`Не дождались: ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function readIdentity(port: number): Promise<{ projectRoot?: string } | undefined> {
  return new Promise((resolve) => {
    const req = http.get(
      {
        host: '127.0.0.1',
        port,
        path: '/identity',
        headers: { host: `127.0.0.1:${String(port)}` },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')) as { projectRoot?: string });
          } catch {
            resolve(undefined);
          }
        });
      }
    );
    req.on('error', () => resolve(undefined));
    req.end();
  });
}

suite('Многопапочное окно — команды, панели, MCP и настройки папок', function () {
  this.timeout(120_000);

  test('контексты, панель и MCP следуют закреплённому проекту при изменении топологии', async function () {
    if (process.env.E2E_MULTI_ROOT !== '1') {
      this.skip();
      return;
    }
    const extension = vscode.extensions.getExtension<ExtensionApi>('iljyxa.onecdev');
    assert.ok(extension);
    const { container } = await extension.activate();
    const folders = vscode.workspace.workspaceFolders ?? [];
    assert.strictEqual(folders.length, 3);
    const folderA = folders.find((folder) => folder.name === 'project-a');
    const folderB = folders.find((folder) => folder.name === 'project-b');
    const foreign = folders.find((folder) => folder.name === 'foreign');
    assert.ok(folderA && folderB && foreign);

    const servicesA = container.getServicesForTests(folderA);
    const servicesB = container.getServicesForTests(folderB);
    assert.ok(servicesA && servicesB);
    assert.strictEqual(pathKey(servicesA.workspaceFolder.uri.fsPath), pathKey(folderA.uri.fsPath));
    assert.strictEqual(pathKey(servicesB.workspaceFolder.uri.fsPath), pathKey(folderB.uri.fsPath));
    assert.notStrictEqual(servicesA, servicesB);

    // Ресурсные настройки папок различаются, а унаследованные autoStart=false без
    // явного адреса/порта для посторонней папки отклоняются.
    const connection: ConnectionParams = { infoBasePath: '/ib' };
    assert.strictEqual(readAgentCommandSettings(connection, folderA).port, 16001);
    assert.strictEqual(readAgentCommandSettings(connection, folderB).port, 16002);
    assert.throws(() => readAgentCommandSettings(connection, foreign), /autoStart=false/);

    const projects = (container as unknown as {
      workspaceProjects: { list(): readonly ProjectContextLike[] };
    }).workspaceProjects.list();
    const projectA = projects.find((item) => pathKey(item.folder.uri.fsPath) === pathKey(folderA.uri.fsPath));
    const projectB = projects.find((item) => pathKey(item.folder.uri.fsPath) === pathKey(folderB.uri.fsPath));
    assert.ok(projectA && projectB);
    assert.strictEqual(container.selectProject(projectB.id), true);
    assert.strictEqual(
      pathKey(container.selectedProject()?.folder.uri.fsPath ?? ''),
      pathKey(folderB.uri.fsPath)
    );

    const commandsBefore = (await vscode.commands.getCommands(true)).filter(
      (command) => command === 'onecdev.refresh'
    ).length;
    assert.strictEqual(commandsBefore, 1);

    const config = vscode.workspace.getConfiguration('onecdev');
    const mcpPort = config.get<number>('mcp.port', 38481);
    await waitFor(() => container.mcpServer.getStatus().running, 'запуск встроенного MCP');
    const initialIdentity = await readIdentity(mcpPort);
    assert.strictEqual(pathKey(initialIdentity?.projectRoot ?? ''), pathKey(folderA.uri.fsPath));

    // Смена выбранного проекта в UI не меняет закреплённый проект MCP.
    container.selectProject(projectA.id);
    const afterSelect = await readIdentity(mcpPort);
    assert.strictEqual(pathKey(afterSelect?.projectRoot ?? ''), pathKey(folderA.uri.fsPath));

    const extra = path.join(path.dirname(folderA.uri.fsPath), 'extra');
    fs.mkdirSync(extra, { recursive: true });
    const addExtra = vscode.workspace.updateWorkspaceFolders(
      (vscode.workspace.workspaceFolders?.length ?? 0),
      0,
      { uri: vscode.Uri.file(extra), name: 'extra' }
    );
    assert.strictEqual(addExtra, true);
    await waitFor(() => container.getServicesForTests({
      uri: vscode.Uri.file(extra),
      name: 'extra',
      index: 0,
    }) !== undefined, 'добавление независимой папки');
    const afterExtra = await readIdentity(mcpPort);
    assert.strictEqual(pathKey(afterExtra?.projectRoot ?? ''), pathKey(folderA.uri.fsPath));

    // Вложенный корень внутри закреплённого проекта останавливает endpoint.
    const nested = path.join(folderA.uri.fsPath, 'nested-project');
    fs.mkdirSync(nested, { recursive: true });
    const addNested = vscode.workspace.updateWorkspaceFolders(
      (vscode.workspace.workspaceFolders?.length ?? 0),
      0,
      { uri: vscode.Uri.file(nested), name: 'nested-project' }
    );
    assert.strictEqual(addNested, true);
    await waitFor(() => !container.mcpServer.getStatus().running, 'остановка MCP при вложенном корне');
    assert.strictEqual(await readIdentity(mcpPort), undefined);

    // После удаления вложенного корня запуск на прежнем закреплённом корне снова доступен.
    const nestedIndex = (vscode.workspace.workspaceFolders ?? []).findIndex(
      (folder) => pathKey(folder.uri.fsPath) === pathKey(nested)
    );
    assert.ok(nestedIndex >= 0);
    assert.strictEqual(vscode.workspace.updateWorkspaceFolders(nestedIndex, 1), true);
    await waitFor(() => container.mcpServer.getStatus().running, 'повторный запуск MCP после снятия ограничения');
    const afterNestedRemoval = await readIdentity(mcpPort);
    assert.strictEqual(pathKey(afterNestedRemoval?.projectRoot ?? ''), pathKey(folderA.uri.fsPath));

    // Удаление исходного проекта останавливает MCP и не переназначает закрепление
    // на новый первый корень.
    const aIndex = (vscode.workspace.workspaceFolders ?? []).findIndex(
      (folder) => pathKey(folder.uri.fsPath) === pathKey(folderA.uri.fsPath)
    );
    assert.ok(aIndex >= 0);
    assert.strictEqual(vscode.workspace.updateWorkspaceFolders(aIndex, 1), true);
    await waitFor(() => !container.mcpServer.getStatus().running, 'остановка MCP при удалении закреплённого проекта');
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.strictEqual(container.mcpServer.getStatus().running, false);
    assert.strictEqual(
      pathKey(((container as unknown as { mcpPinnedPath?: string }).mcpPinnedPath) ?? ''),
      pathKey(folderA.uri.fsPath)
    );
    const commandsAfter = (await vscode.commands.getCommands(true)).filter(
      (command) => command === 'onecdev.refresh'
    ).length;
    assert.strictEqual(commandsAfter, 1, 'изменение топологии не регистрирует команды повторно');
  });
});
