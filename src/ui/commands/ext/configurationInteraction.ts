import * as fs from 'fs';
import type * as vscode from 'vscode';
import type { AgentMessage } from '../../../domain/agent';
import type { McpDecision, McpDecisionContinueCall } from '../../../domain/McpDecisions';
import type { ProjectSecretStorage } from '../../../infra/environment';
import { parseJsonObjectText } from '../../../infra/fs/JsonTextFile';
import type { ConfigurationTargetRequest } from './configurationTargetSelection';

export type AgentQuestionResolver = (
  message: AgentMessage,
  context: {
    readonly secrets: ProjectSecretStorage;
    readonly workspaceFolder: vscode.WorkspaceFolder;
    readonly rootPath: string;
  }
) => Promise<string | undefined>;

/**
 * Исключение неинтерактивного ответа агенту Конфигуратора. Поля и сообщение
 * никогда не содержат значения секретов: только текст вопроса и код отказа,
 * чтобы причина могла попасть в результат MCP без утечки пароля.
 */
export class AgentQuestionDecisionError extends Error {
  constructor(
    readonly question: string,
    readonly code: 'AGENT_QUESTION' | 'AGENT_SECRET_MISSING',
    message: string
  ) {
    super(message);
    this.name = 'AgentQuestionDecisionError';
  }
}

export interface ConfigurationFeedback {
  readonly warnings: string[];
  readonly failureReasons: string[];
  readonly decisions: McpDecision[];
}

export function createConfigurationFeedback(): ConfigurationFeedback {
  return { warnings: [], failureReasons: [], decisions: [] };
}

export function addConfigurationWarning(feedback: ConfigurationFeedback, message: string): void {
  if (!feedback.warnings.includes(message)) {
    feedback.warnings.push(message);
  }
}

export function extractAgentQuestionText(message: AgentMessage): string {
  return typeof message.message === 'string' && message.message.trim()
    ? message.message.trim()
    : typeof message.body === 'string'
      ? message.body
      : JSON.stringify(message.body ?? message);
}

export function createAgentQuestionResolver(options: {
  readonly confirmAgentQuestions: boolean;
  readonly resolveSettingsPath: (workspaceRoot: string, rootPath: string) => string;
}): AgentQuestionResolver {
  return async (message, context) => {
    const text = extractAgentQuestionText(message);
    if (/(парол|password)/i.test(text)) {
      const stored = await context.secrets.getDbPassword();
      if (!stored) {
        throw new AgentQuestionDecisionError(
          text,
          'AGENT_SECRET_MISSING',
          'Пароль информационной базы не найден в защищённом хранилище секретов. '
            + 'Сохраните пароль через MCP-инструмент onecdev_set_db_password '
            + '(или в настройках подключения проекта) и повторите операцию.'
        );
      }
      return stored;
    }
    if (/(пользователь|логин|user|login)/i.test(text)) {
      const settingsPath = options.resolveSettingsPath(context.workspaceFolder.uri.fsPath, context.rootPath);
      const userName = readConnectionUserName(settingsPath);
      if (!userName) {
        throw new AgentQuestionDecisionError(
          text,
          'AGENT_SECRET_MISSING',
          'Пользователь информационной базы не указан в настройках подключения (env.json). '
            + 'Укажите --db-user через MCP-инструмент onecdev_set_environment (dbUser) и повторите операцию.'
        );
      }
      return userName;
    }
    if (options.confirmAgentQuestions) {
      return 'yes';
    }
    throw new AgentQuestionDecisionError(text, 'AGENT_QUESTION', text);
  };
}

function readConnectionUserName(settingsPath: string): string | undefined {
  try {
    if (!fs.existsSync(settingsPath)) {
      return undefined;
    }
    const parsed = parseJsonObjectText(fs.readFileSync(settingsPath, 'utf-8'), 'env.json', settingsPath) as {
      default?: Record<string, unknown>;
    };
    const raw = parsed.default?.['--db-user'];
    return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
  } catch {
    return undefined;
  }
}

export function buildAgentQuestionDecision(error: AgentQuestionDecisionError): McpDecision {
  return {
    kind: 'agent-question',
    reason: 'agent-question',
    message: error.message,
    options: ['yes', 'no', 'cancel'],
    required: true,
    data: { question: error.question },
  };
}

export function buildFullSyncFallbackDecision(
  targetLabel: string,
  failureReason: string,
  detail: string
): McpDecision {
  return {
    kind: 'full-sync-fallback',
    reason: 'partial-load-refused',
    message: `Не удалось выполнить быструю загрузку изменений ${targetLabel}. Выполнить полную загрузку?\n\n${detail}`,
    options: ['confirm', 'cancel'],
    required: true,
    data: { targetLabel, failureReason },
  };
}

export function configurationContinueCall(
  command: string,
  request: ConfigurationTargetRequest
): McpDecisionContinueCall {
  const args: Record<string, unknown> = { command };
  if (request.mode === 'all') {
    args.all = true;
  } else if (request.mode === 'names') {
    args.configurations = [...request.names];
  }
  args.confirm = true;
  return { tool: 'onecdev_execute_command', arguments: args };
}

export function withConfigurationContinueCall(
  decision: McpDecision,
  continueWith: McpDecisionContinueCall
): McpDecision {
  return decision.continueWith ? decision : { ...decision, continueWith };
}
