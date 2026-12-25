import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { runTests } from '@vscode/test-electron';
import { takeRunnerSettingsAndSanitize } from '../runnerEnv';
import { withIsolatedTempDir } from '../runnerTempDir';

function reserveFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : undefined;
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        if (port === undefined) {
          reject(new Error('не удалось выбрать свободный порт MCP'));
          return;
        }
        resolve(port);
      });
    });
  });
}

function writeFolderSettings(projectRoot: string, settings: Record<string, unknown>): void {
  const dir = path.join(projectRoot, '.vscode');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings, null, 2), 'utf-8');
}

function prepareFixture(): { readonly root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-multi-root-e2e-'));
  const exampleRoot = path.resolve(__dirname, '../../../example/2.21/src');
  const folderSettings: Readonly<Record<string, Record<string, unknown>>> = {
    'project-a': {
      'onecdev.agent.autoStart': false,
      'onecdev.agent.host': '127.0.0.1',
      'onecdev.agent.port': 16001,
    },
    'project-b': {
      'onecdev.agent.autoStart': false,
      'onecdev.agent.host': 'localhost',
      'onecdev.agent.port': 16002,
    },
  };
  for (const name of ['project-a', 'project-b']) {
    const projectRoot = path.join(root, name);
    fs.cpSync(path.join(exampleRoot, 'cf'), path.join(projectRoot, 'src', 'cf'), { recursive: true });
    fs.cpSync(path.join(exampleRoot, 'cfe', 'EVOLC'), path.join(projectRoot, 'src', 'cfe', 'EVOLC'), { recursive: true });
    writeFolderSettings(projectRoot, folderSettings[name]);
  }
  fs.mkdirSync(path.join(root, 'foreign'), { recursive: true });
  return { root };
}

async function main(): Promise<void> {
  const { version } = takeRunnerSettingsAndSanitize();
  const fixture = prepareFixture();
  const mcpPort = await reserveFreePort();
  const projectA = path.join(fixture.root, 'project-a');
  const projectB = path.join(fixture.root, 'project-b');
  const foreign = path.join(fixture.root, 'foreign');
  const workspaceFile = path.join(fixture.root, 'multi-root.code-workspace');
  fs.writeFileSync(workspaceFile, JSON.stringify({
    folders: [
      { path: projectA, name: 'project-a' },
      { path: projectB, name: 'project-b' },
      { path: foreign, name: 'foreign' },
    ],
    settings: {
      'onecdev.mcp.enabled': true,
      'onecdev.mcp.host': '127.0.0.1',
      'onecdev.mcp.port': mcpPort,
      'onecdev.configuration.operationMode': 'batch',
      'onecdev.agent.autoStart': false,
    },
  }, null, 2), 'utf-8');

  const extensionDevelopmentPath = path.resolve(__dirname, '../../../');
  const extensionTestsPath = path.resolve(__dirname, './index');
  try {
    await withIsolatedTempDir((extensionTestsEnv) => runTests({
      extensionDevelopmentPath,
      extensionTestsPath,
      extensionTestsEnv: { ...extensionTestsEnv, E2E_MULTI_ROOT: '1' },
      launchArgs: [workspaceFile, '--disable-extensions'],
      version,
    }));
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

void main().catch((error: unknown) => {
  console.error('E2E multi-root завершились с ошибкой:', error);
  process.exit(1);
});
