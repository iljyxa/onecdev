import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { AgentMessage } from '../../domain/agent';
import type { McpDecision } from '../../domain/McpDecisions';
import {
  AgentQuestionDecisionError,
  addConfigurationWarning,
  buildAgentQuestionDecision,
  buildFullSyncFallbackDecision,
  configurationContinueCall,
  createAgentQuestionResolver,
  createConfigurationFeedback,
  extractAgentQuestionText,
  withConfigurationContinueCall,
} from '../../ui/commands/ext/configurationInteraction';
import { createTestProjectSecretStorage } from './support/projectSecrets';

function makeWorkspace(root: string): vscode.WorkspaceFolder {
  return { uri: vscode.Uri.file(root), name: 'Тест', index: 0 };
}

suite('configurationInteraction', () => {
  let root: string;
  let workspace: vscode.WorkspaceFolder;

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-interaction-'));
    workspace = makeWorkspace(root);
  });

  teardown(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  suite('extractAgentQuestionText', () => {
    test('строковое message с пробелами обрезается', () => {
      assert.strictEqual(
        extractAgentQuestionText({ type: 'question', message: '  Пароль пользователя?  ' }),
        'Пароль пользователя?'
      );
    });

    test('пустое message → body строкой как есть', () => {
      assert.strictEqual(
        extractAgentQuestionText({ type: 'question', message: '   ', body: ' Логин? ' }),
        ' Логин? '
      );
    });

    test('body объектом → JSON представление body', () => {
      assert.strictEqual(
        extractAgentQuestionText({ type: 'question', body: { text: 'Вопрос' } }),
        JSON.stringify({ text: 'Вопрос' })
      );
    });

    test('нет message и body → JSON представление всего сообщения', () => {
      const message: AgentMessage = { type: 'question' };
      assert.strictEqual(extractAgentQuestionText(message), JSON.stringify(message));
    });
  });

  suite('createAgentQuestionResolver', () => {
    const settingsPath = (): string => path.join(root, 'env.json');

    function writeEnv(content: string): void {
      fs.writeFileSync(settingsPath(), content, 'utf-8');
    }

    function makeResolver(confirmAgentQuestions: boolean) {
      return createAgentQuestionResolver({
        confirmAgentQuestions,
        resolveSettingsPath: () => settingsPath(),
      });
    }

    test('вопрос про пароль → пароль из защищённого хранилища', async () => {
      const secrets = createTestProjectSecretStorage(root);
      await secrets.setDbPassword('s3cret');
      const result = await makeResolver(false)(
        { type: 'question', message: 'Введите пароль информационной базы' },
        { secrets, workspaceFolder: workspace, rootPath: root }
      );
      assert.strictEqual(result, 's3cret');
    });

    test('вопрос про пароль без сохранённого пароля → AGENT_SECRET_MISSING без значения секрета', async () => {
      const secrets = createTestProjectSecretStorage(root);
      await assert.rejects(
        makeResolver(true)(
          { type: 'question', message: '  Password?  ' },
          { secrets, workspaceFolder: workspace, rootPath: root }
        ),
        (error: unknown) => {
          assert.ok(error instanceof AgentQuestionDecisionError);
          assert.strictEqual(error.code, 'AGENT_SECRET_MISSING');
          assert.strictEqual(error.question, 'Password?');
          assert.match(error.message, /Пароль информационной базы не найден/);
          assert.match(error.message, /onecdev_set_db_password/);
          return true;
        }
      );
    });

    test('вопрос про пользователя → --db-user из env.json (trim)', async () => {
      writeEnv(JSON.stringify({ default: { '--db-user': '  Администратор  ' } }));
      const secrets = createTestProjectSecretStorage(root);
      const result = await makeResolver(false)(
        { type: 'question', message: 'Укажите логин' },
        { secrets, workspaceFolder: workspace, rootPath: root }
      );
      assert.strictEqual(result, 'Администратор');
    });

    test('вопрос про пользователя без env.json → AGENT_SECRET_MISSING', async () => {
      const secrets = createTestProjectSecretStorage(root);
      await assert.rejects(
        makeResolver(false)(
          { type: 'question', message: 'Введите логин' },
          { secrets, workspaceFolder: workspace, rootPath: root }
        ),
        (error: unknown) => {
          assert.ok(error instanceof AgentQuestionDecisionError);
          assert.strictEqual(error.code, 'AGENT_SECRET_MISSING');
          assert.match(error.message, /не указан в настройках подключения/);
          assert.match(error.message, /onecdev_set_environment/);
          return true;
        }
      );
    });

    test('вопрос про пользователя при повреждённом env.json → AGENT_SECRET_MISSING (перехват парсинга)', async () => {
      writeEnv('{ broken json');
      const secrets = createTestProjectSecretStorage(root);
      await assert.rejects(
        makeResolver(false)(
          { type: 'question', message: 'user login?' },
          { secrets, workspaceFolder: workspace, rootPath: root }
        ),
        (error: unknown) => {
          assert.ok(error instanceof AgentQuestionDecisionError);
          assert.strictEqual(error.code, 'AGENT_SECRET_MISSING');
          return true;
        }
      );
    });

    test('вопрос про пользователя при пустом --db-user → AGENT_SECRET_MISSING', async () => {
      writeEnv(JSON.stringify({ default: { '--db-user': '   ' } }));
      const secrets = createTestProjectSecretStorage(root);
      await assert.rejects(
        makeResolver(false)(
          { type: 'question', message: 'пользователь?' },
          { secrets, workspaceFolder: workspace, rootPath: root }
        ),
        (error: unknown) => {
          assert.ok(error instanceof AgentQuestionDecisionError);
          assert.strictEqual(error.code, 'AGENT_SECRET_MISSING');
          return true;
        }
      );
    });

    test('прочий вопрос при confirmAgentQuestions=true → yes', async () => {
      const secrets = createTestProjectSecretStorage(root);
      const result = await makeResolver(true)(
        { type: 'question', message: 'Продолжить операцию?' },
        { secrets, workspaceFolder: workspace, rootPath: root }
      );
      assert.strictEqual(result, 'yes');
    });

    test('прочий вопрос при confirmAgentQuestions=false → AGENT_QUESTION с текстом вопроса', async () => {
      const secrets = createTestProjectSecretStorage(root);
      await assert.rejects(
        makeResolver(false)(
          { type: 'question', message: 'Перезаписать файлы?' },
          { secrets, workspaceFolder: workspace, rootPath: root }
        ),
        (error: unknown) => {
          assert.ok(error instanceof AgentQuestionDecisionError);
          assert.strictEqual(error.code, 'AGENT_QUESTION');
          assert.strictEqual(error.question, 'Перезаписать файлы?');
          assert.strictEqual(error.message, 'Перезаписать файлы?');
          return true;
        }
      );
    });
  });

  suite('feedback и решения', () => {
    test('addConfigurationWarning добавляет без дублей', () => {
      const feedback = createConfigurationFeedback();
      addConfigurationWarning(feedback, 'первое');
      addConfigurationWarning(feedback, 'второе');
      addConfigurationWarning(feedback, 'первое');
      assert.deepStrictEqual(feedback.warnings, ['первое', 'второе']);
      assert.deepStrictEqual(feedback.failureReasons, []);
      assert.deepStrictEqual(feedback.decisions, []);
    });

    test('buildAgentQuestionDecision формирует решение agent-question', () => {
      const error = new AgentQuestionDecisionError('Вопрос?', 'AGENT_QUESTION', 'сообщение');
      assert.deepStrictEqual(buildAgentQuestionDecision(error), {
        kind: 'agent-question',
        reason: 'agent-question',
        message: 'сообщение',
        options: ['yes', 'no', 'cancel'],
        required: true,
        data: { question: 'Вопрос?' },
      });
    });

    test('buildFullSyncFallbackDecision формирует решение full-sync-fallback', () => {
      assert.deepStrictEqual(buildFullSyncFallbackDecision('EVOLC', 'partial refused', 'подробности'), {
        kind: 'full-sync-fallback',
        reason: 'partial-load-refused',
        message: 'Не удалось выполнить быструю загрузку изменений EVOLC. Выполнить полную загрузку?\n\nподробности',
        options: ['confirm', 'cancel'],
        required: true,
        data: { targetLabel: 'EVOLC', failureReason: 'partial refused' },
      });
    });

    test('configurationContinueCall: auto → только command и confirm', () => {
      assert.deepStrictEqual(configurationContinueCall('update', { mode: 'auto' }), {
        tool: 'onecdev_execute_command',
        arguments: { command: 'update', confirm: true },
      });
    });

    test('configurationContinueCall: all → all: true', () => {
      assert.deepStrictEqual(configurationContinueCall('update', { mode: 'all' }), {
        tool: 'onecdev_execute_command',
        arguments: { command: 'update', all: true, confirm: true },
      });
    });

    test('configurationContinueCall: names → копия names в configurations', () => {
      const request = { mode: 'names' as const, names: ['ТорговыйУчет', 'EVOLC'] };
      const call = configurationContinueCall('update', request);
      assert.deepStrictEqual(call, {
        tool: 'onecdev_execute_command',
        arguments: { command: 'update', configurations: ['ТорговыйУчет', 'EVOLC'], confirm: true },
      });
      assert.notStrictEqual(
        (call.arguments as { configurations: readonly string[] }).configurations,
        request.names
      );
    });

    test('withConfigurationContinueCall добавляет continueWith, если его нет', () => {
      const decision: McpDecision = {
        kind: 'confirmation',
        reason: 'confirm',
        message: 'Подтвердить?',
        options: ['confirm', 'cancel'],
        required: true,
      };
      const call = configurationContinueCall('update', { mode: 'auto' });
      assert.deepStrictEqual(withConfigurationContinueCall(decision, call), { ...decision, continueWith: call });
      assert.strictEqual(decision.continueWith, undefined);
    });

    test('withConfigurationContinueCall сохраняет существующий continueWith', () => {
      const existing = { tool: 'existing', arguments: { a: 1 } };
      const decision: McpDecision = {
        kind: 'confirmation',
        reason: 'confirm',
        message: 'Подтвердить?',
        options: ['confirm', 'cancel'],
        required: true,
        continueWith: existing,
      };
      const result = withConfigurationContinueCall(decision, configurationContinueCall('update', { mode: 'auto' }));
      assert.strictEqual(result, decision);
      assert.strictEqual(result.continueWith, existing);
    });
  });
});
