import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import * as vscode from 'vscode';
import { EXTENSION_MCP_TOOLS } from '../../infra/ai/AiMcpConfiguration';
import { ConfigurationOperationGuard } from '../../infra/process/ConfigurationOperationGuard';
import type { PlatformCheckRunOptions, PlatformCheckRunResult } from '../../infra/platform';
import { removePathWithRetries } from '../../infra/fs/PathRemoval';
import {
  PLATFORM_CHECK_TOOL_NAME,
  registerPlatformCheckTools,
  type PlatformCheckToolsOptions,
} from '../../ui/mcp/registration/McpPlatformCheckTools';
import { McpMutationGate } from '../../ui/mcp/registration/McpMutationGate';
import type { McpCommandServices } from '../../ui/mcp/registration/McpProjectScope';
import type { McpRegistrationDeps } from '../../ui/mcp/registration/McpRegistrationDeps';
import { UiInteractionGuard } from './support/uiInteractionGuard';

interface ToolConfig {
  readonly title: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly annotations?: { readonly destructiveHint?: boolean };
}

type ToolHandler = (args: Record<string, unknown>) => unknown;

interface Harness {
  readonly tools: Map<string, ToolConfig & { handler: ToolHandler }>;
  readonly logs: string[];
  readonly guard: ConfigurationOperationGuard;
  call(args?: Record<string, unknown>): Promise<CallToolResult>;
}

function createHarness(
  root: string,
  options: PlatformCheckToolsOptions = {},
  overrides: {
    readonly platformPath?: string;
    readonly v8Version?: string;
    readonly guard?: ConfigurationOperationGuard;
  } = {}
): Harness {
  const logs: string[] = [];
  const guard = overrides.guard ?? new ConfigurationOperationGuard();
  const services = {
    workspaceFolder: { uri: vscode.Uri.file(root), name: 'mcp-platform-check', index: 0 },
    outputChannel: {
      appendLine: (line: string) => {
        logs.push(line);
      },
    },
    configurationOperationGuard: guard,
    projectEnvironmentService: {
      getLaunchSettings: () => Promise.resolve({
        ibConnection: '',
        dbUser: '',
        dbPasswordSet: false,
        platformPath: overrides.platformPath ?? '',
        v8Version: overrides.v8Version ?? '',
      }),
    },
  } as unknown as McpCommandServices;
  const deps = {
    services,
    gate: new McpMutationGate(services),
  } as unknown as McpRegistrationDeps;
  const tools = new Map<string, ToolConfig & { handler: ToolHandler }>();
  const server = {
    registerTool: (name: string, config: ToolConfig, handler: ToolHandler) => {
      tools.set(name, { ...config, handler });
    },
  };
  registerPlatformCheckTools(server as never, deps, options);
  return {
    tools,
    logs,
    guard,
    async call(args: Record<string, unknown> = {}): Promise<CallToolResult> {
      const tool = tools.get(PLATFORM_CHECK_TOOL_NAME);
      assert.ok(tool, `${PLATFORM_CHECK_TOOL_NAME} не зарегистрирован`);
      return await Promise.resolve(tool.handler(args)) as CallToolResult;
    },
  };
}

function text(result: CallToolResult): string {
  const part = result.content[0];
  return part.type === 'text' ? part.text : '';
}

function parseOk(result: CallToolResult): Record<string, unknown> {
  assert.notStrictEqual(result.isError, true, text(result));
  return JSON.parse(text(result)) as Record<string, unknown>;
}

function parseError(result: CallToolResult): string {
  assert.strictEqual(result.isError, true, `ожидалась ошибка, получено: ${text(result)}`);
  return text(result);
}

suite('MCP-инструмент onecdev_check_platform (#430)', () => {
  let root: string;

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-mcp-platform-check-'));
    fs.mkdirSync(path.join(root, 'src', 'cf'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'cf', 'Configuration.xml'), '<Configuration/>', 'utf-8');
  });

  teardown(() => {
    removePathWithRetries(root);
  });

  test('схема, описание, каталог EXTENSION_MCP_TOOLS и destructiveHint=false', () => {
    const harness = createHarness(root);
    const tool = harness.tools.get(PLATFORM_CHECK_TOOL_NAME);
    assert.ok(tool);
    assert.strictEqual(tool.title, 'Проверка платформой 1С');
    assert.ok(tool.description.length <= 300);
    assert.strictEqual(tool.annotations?.destructiveHint, false);
    const shape = (tool.inputSchema as { shape?: Record<string, { def?: { type?: string } }> }).shape;
    assert.ok(shape);
    assert.deepStrictEqual(
      Object.fromEntries(Object.entries(shape).map(([key, value]) => [key, value.def?.type === 'optional'])),
      { mode: true, target: true, extension: true, v8Path: true }
    );
    assert.ok(
      EXTENSION_MCP_TOOLS.some((entry) => entry.name === PLATFORM_CHECK_TOOL_NAME),
      'инструмент должен быть в каталоге EXTENSION_MCP_TOOLS'
    );
  });

  test('успех по умолчанию: mode=configuration, target=cf, явный v8Path, без UI и журнала', async () => {
    const calls: PlatformCheckRunOptions[] = [];
    const result: PlatformCheckRunResult = {
      mode: 'configuration',
      target: 'cf',
      configRoot: path.join(root, 'src', 'cf'),
      diagnostics: [],
      clean: true,
      checkLog: 'Ошибок не обнаружено',
    };
    const harness = createHarness(root, {
      runCheck: (options) => {
        calls.push(options);
        return Promise.resolve(result);
      },
    });
    const ui = new UiInteractionGuard();
    let response: CallToolResult;
    try {
      response = await harness.call({ v8Path: '  C:/custom/1cv8.exe  ' });
      ui.assertNoUi();
    } finally {
      ui.dispose();
    }

    assert.deepStrictEqual(parseOk(response), {
      mode: 'configuration',
      target: 'cf',
      configRoot: result.configRoot,
      clean: true,
      errors: 0,
      warnings: 0,
      diagnostics: [],
    });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].v8Path, 'C:/custom/1cv8.exe');
    assert.strictEqual(calls[0].projectRoot, vscode.Uri.file(root).fsPath);
    assert.strictEqual(calls[0].mode, 'configuration');
    assert.strictEqual(calls[0].target, 'cf');
    assert.strictEqual(calls[0].extensionName, undefined);
    assert.strictEqual(harness.guard.isBusy, false);
    assert.deepStrictEqual(harness.logs, [], 'MCP-вызов не пишет в outputChannel');
  });

  test('расширение в режиме syntax: target выводится из extension, путь платформы из env.json', async () => {
    const calls: PlatformCheckRunOptions[] = [];
    const harness = createHarness(root, {
      runCheck: (options) => {
        calls.push(options);
        return Promise.resolve({
          mode: 'syntax',
          target: 'cfe',
          extensionName: 'EVOLC',
          configRoot: path.join(root, 'src', 'cfe', 'EVOLC'),
          clean: false,
          diagnostics: [
            { objectPath: 'Справочник.X.МодульОбъекта', relativePath: 'Catalogs/X/Ext/ObjectModule.bsl', line: 3, column: 1, severity: 'error', message: 'Ошибка' },
            { objectPath: 'Справочник.Y.МодульОбъекта', severity: 'warning', message: 'Предупреждение' },
          ],
          checkLog: '',
        });
      },
    }, { platformPath: ' C:/env/1cv8.exe ' });

    const data = parseOk(await harness.call({ mode: 'syntax', extension: ' EVOLC ' }));

    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].v8Path, 'C:/env/1cv8.exe');
    assert.strictEqual(calls[0].target, 'cfe');
    assert.strictEqual(calls[0].extensionName, 'EVOLC');
    assert.strictEqual(calls[0].mode, 'syntax');
    assert.strictEqual(data.mode, 'syntax');
    assert.strictEqual(data.target, 'cfe');
    assert.strictEqual(data.extensionName, 'EVOLC');
    assert.strictEqual(data.clean, false);
    assert.strictEqual(data.errors, 1);
    assert.strictEqual(data.warnings, 1);
    assert.strictEqual((data.diagnostics as unknown[]).length, 2);
  });

  test('пустой platformPath — путь строится по v8Version; пустой extension при target=cfe — ошибка', async () => {
    const calls: PlatformCheckRunOptions[] = [];
    const harness = createHarness(root, {
      runCheck: (options) => {
        calls.push(options);
        return Promise.resolve({
          mode: 'configuration',
          target: 'cf',
          configRoot: path.join(root, 'src', 'cf'),
          diagnostics: [],
          clean: true,
          checkLog: '',
        });
      },
    }, { v8Version: '8.3.27.2342' });

    await harness.call({ v8Path: '   ' });
    assert.strictEqual(calls.length, 1);
    assert.ok(calls[0].v8Path.includes('8.3.27.2342'));

    const missingExtension = parseError(await harness.call({ target: 'cfe' }));
    assert.match(missingExtension, /укажите extension/);
    assert.strictEqual(calls.length, 1);

    const extraExtension = parseError(await harness.call({ target: 'cf', extension: 'EVOLC' }));
    assert.match(extraExtension, /только при target="cfe"/);

    const whitespaceExtension = parseError(await harness.call({ extension: '   ' }));
    assert.match(whitespaceExtension, /укажите extension/);
    assert.strictEqual(harness.guard.isBusy, false);
  });

  test('занятый guard, ошибка runCheck и освобождение guard в finally', async () => {
    const guard = new ConfigurationOperationGuard();
    const harness = createHarness(root, {
      runCheck: () => Promise.reject(new Error('проверка упала')),
    }, { guard });
    const lease = guard.tryAcquire('Другая операция');
    assert.ok(lease);
    const busy = parseError(await harness.call({ v8Path: 'C:/x/1cv8.exe' }));
    assert.match(busy, /Операция уже выполняется: Другая операция/);
    lease.release();

    const failed = parseError(await harness.call({ v8Path: 'C:/x/1cv8.exe' }));
    assert.strictEqual(failed, 'проверка упала');
    assert.strictEqual(guard.isBusy, false);
  });

  test('опции по умолчанию: реальный runner без платформы возвращает явную ошибку без запуска процесса', async () => {
    const harness = createHarness(root);
    const failed = parseError(await harness.call({
      target: 'cf',
      v8Path: path.join(root, 'missing-1cv8.exe'),
    }));
    assert.match(failed, /Не удалось запустить проверку платформой 1С/);
    assert.strictEqual(harness.guard.isBusy, false);
  });
});
