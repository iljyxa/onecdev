import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { SecretStore } from '../../infra/ai/AiSecretStorage';
import { ProjectSecretStorage } from '../../infra/environment/ProjectSecretStorage';
import type { McpDecision } from '../../domain/McpDecisions';
import type { AgentMessage } from '../../domain/agent';
import {
  AgentQuestionDecisionError,
  configurationProcessPort,
  disposeCachedAgentOperationServices,
  getCachedAgentOperationService,
  runApplyDatabaseConfiguration,
  runCompileExtension,
  runDecompileExtension,
  runDecompileMainConfiguration,
  runUpdateExtension,
  runUpdateMainConfiguration,
  type ConfigurationImportHooks,
} from '../../ui/commands/ext/ExtensionCommandRunner';
import { createTestProjectSecretStorage } from './support/projectSecrets';
import { UiInteractionGuard } from './support/uiInteractionGuard';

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
      if (section === 'onecdev.configuration') {
        return { ...config, get: () => 'agent' };
      }
      if (section === 'onecdev.agent') {
        return {
          ...config,
          get: (name: string, fallback: unknown) => name === 'autoStart' ? false : fallback,
        };
      }
      return config;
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

  test('применение в агентском режиме: options.silent и hooks.silent подавляют уведомление', async () => {
    const cfRoot = path.join(root, 'src', 'cf');
    const target = { kind: 'cf' as const, name: 'cf', rootPath: cfRoot };
    const variants = [
      { silent: true, hooks: {} },
      { hooks: { silent: true } },
      { silent: false, hooks: { silent: true } },
      { silent: true, hooks: { silent: true } },
    ];
    for (const [index, options] of variants.entries()) {
      await expectSecretUsed(
        (secrets) => runApplyDatabaseConfiguration(target, workspace, output, secrets, true, options),
        `secret-apply-options-${String(index)}`
      );
    }
  });

  test('раннер агента: уведомление об успехе учитывает showSuccessMessage и silent', async () => {
    const secrets = createTestProjectSecretStorage(root);
    const info: string[] = [];
    windowRef.showInformationMessage = ((message: string) => {
      info.push(message);
      return Promise.resolve(undefined);
    });
    const base = {
      progressTitle: 'Операция агента',
      progressStartMessage: 'Старт',
      successMessage: 'Агент завершил работу',
      errorTitle: 'Ошибка агента',
      workspaceFolder: workspace,
      rootPath: path.join(root, 'src', 'cf'),
      outputChannel: output,
      secrets,
    };
    try {
      assert.strictEqual(await configurationProcessPort.runAgentConfigurationOperation(
        { ...base, showSuccessMessage: true, hooks: {} },
        () => Promise.resolve()
      ), true);
      assert.strictEqual(info.length, 1);
      assert.strictEqual(await configurationProcessPort.runAgentConfigurationOperation(
        { ...base, showSuccessMessage: true, hooks: { silent: true } },
        () => Promise.resolve()
      ), true);
      assert.strictEqual(info.length, 1, 'silent подавляет уведомление об успехе');
      assert.strictEqual(await configurationProcessPort.runAgentConfigurationOperation(
        { ...base, showSuccessMessage: false, hooks: {} },
        () => Promise.resolve()
      ), true);
      assert.strictEqual(info.length, 1, 'showSuccessMessage=false подавляет уведомление');
    } finally {
      windowRef.showInformationMessage = originalShowInformationMessage;
    }
  });

  test('раннер агента: ошибка вопроса без silent показывает сообщение, silent — только причину', async () => {
    const secrets = createTestProjectSecretStorage(root);
    const errors: string[] = [];
    windowRef.showErrorMessage = ((message: string) => {
      errors.push(message);
      return Promise.resolve(undefined);
    });
    try {
      const result = await configurationProcessPort.runAgentConfigurationOperation({
        progressTitle: 'Операция агента',
        progressStartMessage: 'Старт',
        successMessage: 'Готово',
        errorTitle: 'Ошибка агента',
        workspaceFolder: workspace,
        rootPath: path.join(root, 'src', 'cf'),
        outputChannel: output,
        secrets,
      }, () => Promise.reject(
        new AgentQuestionDecisionError('Нужен секрет', 'AGENT_SECRET_MISSING', 'Нет сохранённого пароля')
      ));
      assert.strictEqual(result, false);
      assert.strictEqual(errors.length, 1);
      assert.ok(errors[0].includes('Нет сохранённого пароля'), errors.join('\n'));
    } finally {
      windowRef.showErrorMessage = originalShowErrorMessage;
    }
  });

  test('раннер агента: ошибка открывает журнал по кнопке и молчит при silent', async () => {
    const secrets = createTestProjectSecretStorage(root);
    const errors: string[] = [];
    const reasons: string[] = [];
    let shown = 0;
    const channel = {
      appendLine: () => undefined,
      show: () => { shown += 1; },
    } as unknown as vscode.OutputChannel;
    windowRef.showErrorMessage = ((message: string) => {
      errors.push(message);
      return Promise.resolve('Открыть журнал');
    });
    const base = {
      progressTitle: 'Операция агента',
      progressStartMessage: 'Старт',
      successMessage: 'Готово',
      errorTitle: 'Ошибка агента',
      workspaceFolder: workspace,
      rootPath: path.join(root, 'src', 'cf'),
      outputChannel: channel,
      secrets,
    };
    try {
      assert.strictEqual(await configurationProcessPort.runAgentConfigurationOperation(
        { ...base, hooks: {} },
        () => Promise.reject(new Error('Сбой агента'))
      ), false);
      await Promise.resolve();
      assert.strictEqual(errors.length, 1);
      assert.strictEqual(shown, 1, 'кнопка «Открыть журнал» открывает канал');

      assert.strictEqual(await configurationProcessPort.runAgentConfigurationOperation(
        { ...base, hooks: { silent: true, onFailureReason: reason => { reasons.push(reason); } } },
        () => Promise.reject(new Error('Тихий сбой агента'))
      ), false);
      assert.strictEqual(errors.length, 1, 'silent не показывает ошибку пользователю');
      assert.strictEqual(shown, 1);
      assert.ok(reasons.some((reason) => reason.includes('Тихий сбой агента')), reasons.join('\n'));
    } finally {
      windowRef.showErrorMessage = originalShowErrorMessage;
    }
  });

  test('обновление и компиляция в агентском режиме получают секреты своей папки', async () => {
    const cfRoot = path.join(root, 'src', 'cf');
    const cfeRoot = path.join(root, 'src', 'cfe', 'EVOLC');
    await expectSecretUsed((secrets) => runUpdateMainConfiguration('cf', cfRoot, workspace, output, secrets), 'secret-update-cf');
    await expectSecretUsed((secrets) => runUpdateExtension('EVOLC', cfeRoot, workspace, output, secrets), 'secret-update-cfe');
    await expectSecretUsed((secrets) => runCompileExtension('EVOLC', cfeRoot, workspace, output, secrets), 'secret-compile');
  });

  async function askAgentQuestion(
    message: AgentMessage,
    hooks: ConfigurationImportHooks,
    secrets: ProjectSecretStorage
  ): Promise<{ readonly result: boolean; readonly answer?: string; readonly thrown?: unknown }> {
    let answer: string | undefined;
    let thrown: unknown;
    const result = await configurationProcessPort.runAgentConfigurationOperation({
      progressTitle: 'Вопрос агента',
      progressStartMessage: 'Старт',
      successMessage: 'Готово',
      errorTitle: 'Ошибка агента',
      showSuccessMessage: false,
      workspaceFolder: workspace,
      rootPath: path.join(root, 'src', 'cf'),
      outputChannel: output,
      secrets,
      hooks,
    }, async (_service, operationHooks) => {
      try {
        answer = await operationHooks.onQuestion(message);
      } catch (error) {
        thrown = error;
        throw error;
      }
    });
    return { result, answer, thrown };
  }

  test('неинтерактивный вопрос о пароле берёт значение из ProjectSecretStorage и не пишет его в журнал', async () => {
    const secrets = createTestProjectSecretStorage(root);
    const secret = 'TopSecretAgentDbPwd!42';
    await secrets.setDbPassword(secret);
    const ui = new UiInteractionGuard();
    try {
      const outcome = await askAgentQuestion(
        { type: 'question', message: 'Введите пароль информационной базы' },
        { silent: true },
        secrets
      );
      ui.assertNoUi();
      assert.strictEqual(outcome.result, true, lines.join('\n'));
      assert.strictEqual(outcome.answer, secret);
      assert.strictEqual(outcome.thrown, undefined);
      assert.ok(!lines.join('\n').includes(secret), 'пароль не должен попадать в журнал');
      assert.ok(!lines.join('\n').includes('legacy'), 'legacy-пароль env.json не используется');
    } finally {
      ui.dispose();
    }
  });

  test('неинтерактивный вопрос о логине берёт --db-user из настроек подключения', async () => {
    const secrets = createTestProjectSecretStorage(root);
    const ui = new UiInteractionGuard();
    try {
      const outcome = await askAgentQuestion(
        { type: 'question', message: 'Пользователь информационной базы' },
        { silent: true },
        secrets
      );
      ui.assertNoUi();
      assert.strictEqual(outcome.result, true, lines.join('\n'));
      assert.strictEqual(outcome.answer, 'Admin');
      assert.strictEqual(outcome.thrown, undefined);
    } finally {
      ui.dispose();
    }
  });

  test('отсутствие пароля в SecretStorage — структурированный отказ без UI и без legacy-пароля', async () => {
    const secrets = createTestProjectSecretStorage(root);
    const reasons: string[] = [];
    const decisions: McpDecision[] = [];
    const ui = new UiInteractionGuard();
    try {
      const outcome = await askAgentQuestion(
        { type: 'question', message: 'Введите пароль' },
        { silent: true, onFailureReason: reason => reasons.push(reason), onDecisionRequired: decision => decisions.push(decision) },
        secrets
      );
      ui.assertNoUi();
      assert.strictEqual(outcome.result, false);
      assert.ok(outcome.thrown instanceof AgentQuestionDecisionError);
      assert.strictEqual(outcome.thrown.code, 'AGENT_SECRET_MISSING');
      assert.ok(reasons.length >= 1);
      assert.ok(!reasons.join('\n').includes('legacy'));
      assert.ok(!lines.join('\n').includes('legacy'));
      assert.deepStrictEqual(decisions, []);
    } finally {
      ui.dispose();
    }
  });

  test('отсутствие логина в env.json — структурированный отказ без UI', async () => {
    const envPath = path.join(root, 'env.json');
    const originalEnv = fs.readFileSync(envPath, 'utf-8');
    const parsed = JSON.parse(originalEnv) as { default: Record<string, string> };
    delete parsed.default['--db-user'];
    fs.writeFileSync(envPath, JSON.stringify(parsed), 'utf-8');
    const reasons: string[] = [];
    const ui = new UiInteractionGuard();
    try {
      const outcome = await askAgentQuestion(
        { type: 'question', message: 'Логин пользователя' },
        { silent: true, onFailureReason: reason => reasons.push(reason) },
        createTestProjectSecretStorage(root)
      );
      ui.assertNoUi();
      assert.strictEqual(outcome.result, false);
      assert.ok(outcome.thrown instanceof AgentQuestionDecisionError);
      assert.strictEqual(outcome.thrown.code, 'AGENT_SECRET_MISSING');
      assert.match(reasons.join('\n'), /Пользователь/);
    } finally {
      fs.writeFileSync(envPath, originalEnv, 'utf-8');
      ui.dispose();
    }
  });

  test('вопрос Да/Нет без confirm — decision-required, с confirm — ответ yes без UI', async () => {
    const secrets = createTestProjectSecretStorage(root);
    const decisions: McpDecision[] = [];
    const ui = new UiInteractionGuard();
    try {
      const refused = await askAgentQuestion(
        { type: 'question', message: 'Перезаписать конфигурацию базы?' },
        {
          silent: true,
          confirmAgentQuestions: false,
          onDecisionRequired: decision => decisions.push(decision),
        },
        secrets
      );
      ui.assertNoUi();
      assert.strictEqual(refused.result, false);
      assert.ok(refused.thrown instanceof AgentQuestionDecisionError);
      assert.strictEqual(refused.thrown.code, 'AGENT_QUESTION');
      assert.strictEqual(decisions.length, 1);
      assert.strictEqual(decisions[0].kind, 'agent-question');
      assert.deepStrictEqual(decisions[0].options, ['yes', 'no', 'cancel']);
      assert.strictEqual(decisions[0].required, true);
      assert.match(String(decisions[0].data?.question), /Перезаписать конфигурацию/);

      const confirmed = await askAgentQuestion(
        { type: 'question', message: 'Перезаписать конфигурацию базы?' },
        { silent: true, confirmAgentQuestions: true },
        secrets
      );
      ui.assertNoUi();
      assert.strictEqual(confirmed.result, true, lines.join('\n'));
      assert.strictEqual(confirmed.answer, 'yes');
      assert.strictEqual(confirmed.thrown, undefined);
    } finally {
      ui.dispose();
    }
  });

  test('UI-путь: вопрос Да/Нет без silent по-прежнему показывает модальное окно', async () => {
    const originalWarning = vscode.window.showWarningMessage;
    const calls: unknown[][] = [];
    vscode.window.showWarningMessage = (...args: unknown[]) => {
      calls.push(args);
      return Promise.resolve('Да');
    };
    try {
      const outcome = await askAgentQuestion(
        { type: 'question', message: 'Продолжить операцию?' },
        {},
        createTestProjectSecretStorage(root)
      );
      assert.strictEqual(outcome.result, true, lines.join('\n'));
      assert.strictEqual(outcome.answer, 'yes');
      assert.strictEqual(calls.length, 1);
      assert.ok(calls[0].includes('Да') && calls[0].includes('Нет') && calls[0].includes('Отмена'));
    } finally {
      vscode.window.showWarningMessage = originalWarning;
    }
  });
});
