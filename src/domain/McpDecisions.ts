export type McpDecisionKind =
  | 'confirmation'
  | 'conflict-resolution'
  | 'full-sync-fallback'
  | 'agent-question'
  | 'state-changed';

export interface McpDecisionContinueCall {
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

export interface McpDecision {
  readonly kind: McpDecisionKind;
  readonly reason: string;
  readonly message: string;
  readonly options: readonly string[];
  readonly required: boolean;
  readonly data?: Readonly<Record<string, unknown>>;
  readonly continueWith?: McpDecisionContinueCall;
}

const MCP_DECISION_KINDS: readonly string[] = [
  'confirmation',
  'conflict-resolution',
  'full-sync-fallback',
  'agent-question',
  'state-changed',
] satisfies readonly McpDecisionKind[];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && (value as readonly unknown[]).every((item) => typeof item === 'string');
}

function isContinueCall(value: unknown): value is McpDecisionContinueCall {
  return isRecord(value) && typeof value.tool === 'string' && isRecord(value.arguments);
}

export function isMcpDecision(value: unknown): value is McpDecision {
  if (!isRecord(value)) {
    return false;
  }
  if (typeof value.kind !== 'string' || !MCP_DECISION_KINDS.includes(value.kind)) {
    return false;
  }
  if (typeof value.reason !== 'string' || typeof value.message !== 'string') {
    return false;
  }
  if (!isStringArray(value.options) || typeof value.required !== 'boolean') {
    return false;
  }
  if (value.data !== undefined && !isRecord(value.data)) {
    return false;
  }
  return value.continueWith === undefined || isContinueCall(value.continueWith);
}
