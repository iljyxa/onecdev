import * as assert from 'assert';
import * as path from 'path';
import * as vscode from 'vscode';
import { AiSecretStorage, type SecretStore } from '../../infra/ai/AiSecretStorage';
import type { BslAnalyzerMcpService } from '../../ui/mcp/BslAnalyzerMcpService';
import type { V8McpServer } from '../../ui/mcp/V8McpServer';
import { AiMcpViewProvider, type AiMcpProjectInfo } from '../../ui/views/ai/AiMcpViewProvider';

const EXTENSION_URI = vscode.Uri.file(path.resolve(__dirname, '../../../'));

function memoryStore(): SecretStore {
  const map = new Map<string, string>();
  return {
    get: (key: string) => Promise.resolve(map.get(key)),
    store: (key: string, value: string) => {
      map.set(key, value);
      return Promise.resolve();
    },
    delete: (key: string) => {
      map.delete(key);
      return Promise.resolve();
    },
  };
}

function createProvider(
  workspaceRoot: string,
  getProjectInfo?: () => AiMcpProjectInfo
): AiMcpViewProvider {
  const mcpServer = {
    getStatus: () => ({ running: false }),
  } as unknown as V8McpServer;
  const bslService = {
    getStatus: () => ({ profiles: [] }),
  } as unknown as BslAnalyzerMcpService;
  return new AiMcpViewProvider(
    EXTENSION_URI,
    { uri: vscode.Uri.file(workspaceRoot), name: 'pinned-test', index: 0 },
    { appendLine: () => undefined } as unknown as vscode.OutputChannel,
    mcpServer,
    bslService,
    new AiSecretStorage(memoryStore()),
    () => undefined,
    () => Promise.resolve(),
    getProjectInfo
  );
}

suite('AiMcpViewProvider — закреплённый проект встроенного MCP', () => {
  test('без внешнего провайдера показывает папку окна как доступный проект', async () => {
    const root = path.resolve('/workspace/first');
    const provider = createProvider(root);
    try {
      const snapshot = await provider.getSnapshot();
      assert.strictEqual(snapshot.extensionProjectPath, vscode.Uri.file(root).fsPath);
      assert.strictEqual(snapshot.extensionProjectAvailable, true);
      assert.strictEqual('extensionProjectUnavailableReason' in snapshot, false);
    } finally {
      provider.dispose();
    }
  });

  test('показывает полный путь закреплённого проекта и причину недоступности', async () => {
    const root = path.resolve('/workspace/selected');
    const pinned = path.resolve('/workspace/pinned');
    let info: AiMcpProjectInfo = { path: pinned, available: false, reason: 'Папка не открыта' };
    const provider = createProvider(root, () => info);
    try {
      const unavailable = await provider.getSnapshot();
      assert.strictEqual(unavailable.extensionProjectPath, pinned);
      assert.strictEqual(unavailable.extensionProjectAvailable, false);
      assert.strictEqual(unavailable.extensionProjectUnavailableReason, 'Папка не открыта');

      info = { path: pinned, available: true };
      const available = await provider.getSnapshot();
      assert.strictEqual(available.extensionProjectPath, pinned);
      assert.strictEqual(available.extensionProjectAvailable, true);
      assert.strictEqual('extensionProjectUnavailableReason' in available, false);
    } finally {
      provider.dispose();
    }
  });
});
