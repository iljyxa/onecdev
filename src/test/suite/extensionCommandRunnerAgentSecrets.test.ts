import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { SecretStore } from '../../infra/ai/AiSecretStorage';
import { ProjectSecretStorage } from '../../infra/environment/ProjectSecretStorage';
import {
  disposeCachedAgentOperationServices,
  getCachedAgentOperationService,
  runApplyDatabaseConfiguration,
  runCompileExtension,
  runDecompileExtension,
  runDecompileMainConfiguration,
  runUpdateExtension,
  runUpdateMainConfiguration,
} from '../../ui/commands/ext/ExtensionCommandRunner';

function createFailingSecretStorage(workspaceRoot: string, marker: string): ProjectSecretStorage {
  const store: SecretStore = {
    get: () => Promise.reject(new Error(marker)),
    store: () => Promise.resolve(),
    delete: () => Promise.resolve(),
  };
  return new ProjectSecretStorage(store, workspaceRoot);
}

suite('ExtensionCommandRunner — секреты проекта в агентском режиме (issue #234)', () => {
  const workspaceRef = vscode.workspace as {
    getConfiguration: typeof vscode.workspace.getConfiguration;
  };
  const windowRef = vscode.window as Pick<typeof vscode.window, 'showErrorMessage' | 'showInformationMessage'>;
  let originalGetConfiguration: typeof vscode.workspace.getConfiguration;
  let originalShowErrorMessage: typeof vscode.window.showErrorMessage;
  let originalShowInformationMessage: typeof vscode.window.showInformationMessage;
  let root: string;
  let workspace: vscode.WorkspaceFolder;
  let output: vscode.OutputChannel;
  let lines: string[];

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-agent-secrets-'));
    workspace = { uri: vscode.Uri.file(root), name: 'Проект', index: 0 };
    lines = [];
    output = { appendLine: (line: string) => lines.push(line), show: () => undefined } as unknown as vscode.OutputChannel;
    for (const relative of ['src/cf', 'src/cfe/EVOLC']) {
      fs.mkdirSync(path.join(root, relative), { recursive: true });
    }
    fs.writeFileSync(path.join(root, 'env.json'), JSON.stringify({
      default: {
        '--ibconnection': `/F${path.join(root, 'ib')}`,
        '--db-user': 'Admin',
        '--db-pwd': 'legacy',
      },
    }), 'utf-8');
    originalGetConfiguration = workspaceRef.getConfiguration;
    workspaceRef.getConfiguration = ((section: string, scope?: vscode.ConfigurationScope | null) => {
      const config = originalGetConfiguration(section, scope);
      if (section !== 'onecdev.configuration') {
        return config;
      }
      return { ...config, get: () => 'agent' };
    }) as typeof vscode.workspace.getConfiguration;
    originalShowErrorMessage = vscode.window.showErrorMessage;
    originalShowInformationMessage = vscode.window.showInformationMessage;
    windowRef.showErrorMessage = () => Promise.resolve(undefined);
    windowRef.showInformationMessage = () => Promise.resolve(undefined);
  });

  teardown(async () => {
    workspaceRef.getConfiguration = originalGetConfiguration;
    windowRef.showErrorMessage = originalShowErrorMessage;
    windowRef.showInformationMessage = originalShowInformationMessage;
    await disposeCachedAgentOperationServices();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function expectSecretUsed(run: (secrets: ProjectSecretStorage) => Promise<boolean>, marker: string): Promise<void> {
    lines.length = 0;
    const secrets = createFailingSecretStorage(root, marker);
    assert.strictEqual(await run(secrets), false);
    assert.ok(lines.some((line) => line.includes(marker)), lines.join('\n'));
    assert.strictEqual(getCachedAgentOperationService(workspace), undefined);
  }

  test('выгрузка и применение в агентском режиме получают секреты своей папки', async () => {
    const cfRoot = path.join(root, 'src', 'cf');
    const cfeRoot = path.join(root, 'src', 'cfe', 'EVOLC');
    await expectSecretUsed((secrets) => runDecompileMainConfiguration('cf', cfRoot, workspace, output, secrets), 'secret-decompile-cf');
    await expectSecretUsed((secrets) => runDecompileExtension('EVOLC', cfeRoot, workspace, output, secrets), 'secret-decompile-cfe');
    await expectSecretUsed(
      (secrets) => runApplyDatabaseConfiguration({ kind: 'cf', name: 'cf', rootPath: cfRoot }, workspace, output, secrets),
      'secret-apply'
    );
  });

  test('обновление и компиляция в агентском режиме получают секреты своей папки', async () => {
    const cfRoot = path.join(root, 'src', 'cf');
    const cfeRoot = path.join(root, 'src', 'cfe', 'EVOLC');
    await expectSecretUsed((secrets) => runUpdateMainConfiguration('cf', cfRoot, workspace, output, secrets), 'secret-update-cf');
    await expectSecretUsed((secrets) => runUpdateExtension('EVOLC', cfeRoot, workspace, output, secrets), 'secret-update-cfe');
    await expectSecretUsed((secrets) => runCompileExtension('EVOLC', cfeRoot, workspace, output, secrets), 'secret-compile');
  });
});
