/**
 * Исход импорта, обновления или подключения расширения. Так вызывающий код
 * может различить занятость, отмену и сбой. MCP-мост использует эти исходы
 * для импорта и обновления конфигураций.
 */
import type { McpDecision } from '../../../domain/McpDecisions';
import type { RepositoryResumeSummary } from '../repository/RepositoryExistingLocks';

/**
 * Почему выбор целей без человека не состоялся: `selection-required` —
 * кандидатов несколько, а вызывающий не указал, какие брать;
 * `unknown-names` — названы имена, которых нет среди кандидатов.
 */
export type InvalidSelectionReason = 'selection-required' | 'unknown-names';

export type ConfigurationCommandOutcome =
  | {
    readonly status: 'done';
    readonly completed: readonly string[];
    readonly warnings?: readonly string[];
    readonly lockSync?: readonly RepositoryResumeSummary[];
  }
  | { readonly status: 'no-changes'; readonly warnings?: readonly string[]; readonly lockSync?: readonly RepositoryResumeSummary[] }
  | { readonly status: 'no-targets'; readonly warnings?: readonly string[]; readonly lockSync?: readonly RepositoryResumeSummary[] }
  | { readonly status: 'cancelled' }
  | { readonly status: 'busy'; readonly heldBy: string }
  | {
    readonly status: 'failed';
    readonly completed: readonly string[];
    readonly stoppedAt?: string;
    readonly error?: string;
    readonly warnings?: readonly string[];
    readonly lockSync?: readonly RepositoryResumeSummary[];
  }
  | {
    readonly status: 'decision-required';
    readonly completed: readonly string[];
    readonly decision: McpDecision;
    readonly warnings?: readonly string[];
    readonly lockSync?: readonly RepositoryResumeSummary[];
  }
  | {
    readonly status: 'invalid-selection';
    readonly reason: InvalidSelectionReason;
    readonly message: string;
    readonly available: readonly string[];
    readonly unknown?: readonly string[];
  };

export type ConfigurationCommandStatus = ConfigurationCommandOutcome['status'];

/** Единый перечень статусов — из него собирается описание MCP-инструмента. */
export const CONFIGURATION_COMMAND_STATUSES = [
  'done',
  'no-changes',
  'no-targets',
  'cancelled',
  'busy',
  'failed',
  'invalid-selection',
  'decision-required',
] as const satisfies readonly ConfigurationCommandStatus[];

/** `no-changes` — тоже успех: прежняя boolean-семантика обновления давала `true`. */
export function isConfigurationCommandSucceeded(outcome: ConfigurationCommandOutcome): boolean {
  return outcome.status === 'done' || outcome.status === 'no-changes';
}

export function configurationErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function failedOutcome(
  completed: readonly string[],
  cause: { readonly stoppedAt: string } | { readonly error: unknown }
): Extract<ConfigurationCommandOutcome, { status: 'failed' }> {
  if ('stoppedAt' in cause) {
    return { status: 'failed', completed, stoppedAt: cause.stoppedAt };
  }
  // Исход уходит в JSON-ответ MCP: объект Error сериализуется в `{}`.
  return { status: 'failed', completed, error: configurationErrorMessage(cause.error) };
}
