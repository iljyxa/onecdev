import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { randomUUID } from 'crypto';
import * as z from 'zod/v4';
import type { McpDecision } from '../../../domain/McpDecisions';
import type { MergeChoice } from '../../../infra/repository/RepositoryMergeApplier';
import type { RepositoryConflictInfo } from '../../../infra/repository/RepositoryConflictContract';
import { buildRepositoryScopeKey } from '../../../infra/repository/RepositoryLockState';
import { getRootLockName, isRootLockName } from '../../../infra/repository/RepositoryObjectNames';
import {
  PENDING_DECISION_TTL_MS,
  isValidPendingDecisionId,
  readPendingRepositoryDecision,
  writePendingRepositoryDecision,
  type PendingDecisionPayload,
  type PendingRepositoryDecision,
} from '../../../infra/repository/RepositoryPendingDecisions';
import { isRepositoryUnitNode, type RepositoryNodeRef, type RepositoryTarget } from '../../../infra/repository/RepositoryService';
import { resolveRepositoryTarget } from '../../commands/repository/RepositoryCommandRunner';
import {
  hasTargetChangesBeforeCommit,
  refreshRepositoryUi,
  updateTargetBeforeCommitNonInteractive,
  type RepositoryDatabaseSyncDeps,
} from '../../commands/repository/RepositoryDatabaseSync';
import {
  DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
  createNonInteractiveRepositoryDeps,
  createRepositoryFeedbackCollector,
  ensureRepositoryGuardFree,
  type RepositoryFeedbackCollector,
  type RepositoryFileSyncDeps,
  type RepositoryFlowOutcome,
} from '../../commands/repository/RepositoryFileSyncShared';
import { runRepositoryFullUpdate } from '../../commands/repository/RepositoryFullUpdate';
import { runRepositoryLockFlow, runRepositoryUpdateFlow } from '../../commands/repository/RepositoryLockSync';
import {
  createNonInteractiveLockStatusContinuation,
  syncTargets,
} from '../../commands/repository/RepositoryLockStatusCommands';
import { resolveRepositoryPendingDecision } from '../../commands/repository/RepositoryResolution';
import { runRepositoryCommitFlow, runRepositoryUnlockFlow } from '../../commands/repository/RepositoryUnlockSync';
import type { McpRegistrationDeps } from './McpRegistrationDeps';

interface RepositoryOperationInput {
  path: string;
  configuration?: string;
  recursive?: boolean;
  version?: number;
  force?: boolean;
  rollbackFiles?: boolean;
  confirm?: boolean;
  conflictDecisionId?: string;
  conflictResolution?: MergeChoice;
  full?: boolean;
  pendingId?: string;
  resolution?: MergeChoice;
  comment?: string;
  keepLocked?: boolean;
}

const ROOT_NODE_KINDS: ReadonlySet<string> = new Set(['configuration', 'extension']);

type RepositoryOperation = 'lock' | 'unlock' | 'update';

interface McpRepositoryOperationDeps {
  flow: RepositoryFileSyncDeps;
  pendingRoot?: string;
  databaseSyncDeps?: RepositoryDatabaseSyncDeps;
  /** Интервал heartbeat-уведомлений прогресса; в тестах уменьшается. */
  progressIntervalMs?: number;
}

interface RepositoryToolContext {
  readonly signal: AbortSignal;
  readonly _meta?: { readonly progressToken?: string | number };
  readonly sendNotification: (notification: {
    method: 'notifications/progress';
    params: { progressToken: string | number; progress: number; message: string };
  }) => Promise<void>;
}

const TOOL_PROGRESS_INTERVAL_MS = 5_000;

/**
 * Длительный вызов инструмента без событий в SSE-потоке клиент обрывает по таймауту
 * запроса (у SDK по умолчанию 60 с). Heartbeat прогресса удерживает запрос живым
 * у клиентов с progress-aware таймаутом; ошибки доставки не прерывают операцию.
 */
function runWithProgress(
  context: RepositoryToolContext,
  title: string,
  repositoryDeps: McpRepositoryOperationDeps,
  run: () => Promise<unknown>
): Promise<unknown> {
  const progressToken = context._meta?.progressToken;
  if (progressToken === undefined) {
    return run();
  }
  const intervalMs = repositoryDeps.progressIntervalMs ?? TOOL_PROGRESS_INTERVAL_MS;
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
    void context.sendNotification({
      method: 'notifications/progress',
      params: {
        progressToken,
        progress: ticks,
        message: `${title}: операция выполняется...`,
      },
    }).catch(() => undefined);
  }, intervalMs);
  return Promise.resolve().then(run).finally(() => clearInterval(timer));
}

export interface RepositoryOperationOutput {
  path: string;
  target: string;
  outcome: RepositoryFlowOutcome | 'cancelled';
  recursive: boolean;
  units: string[];
  changedFiles: string[];
  conflicts: string[];
  conflictDetails: RepositoryConflictInfo[];
  warnings: string[];
  messages: string[];
  decision?: McpDecision;
  completed?: string[];
  replay?: boolean;
}

const DEFAULT_DEPS: McpRepositoryOperationDeps = {
  flow: DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
};

const subjectInput = {
  path: z.string(),
  configuration: z.string().optional(),
  recursive: z.boolean().optional(),
};

const conflictResolutionSchema = z.enum(['compare', 'replace', 'keep-local']);

export function registerRepositoryOperations(
  server: McpServer,
  deps: McpRegistrationDeps,
  repositoryDeps: McpRepositoryOperationDeps = DEFAULT_DEPS,
): void {
  const { gate } = deps;
  server.registerTool('onecdev_repository_lock', {
    title: 'Захватить в хранилище',
    description: 'Захватывает единицу хранилища по каноническому path. Запуск Конфигуратора требует confirm: true, иначе decision-required с continueWith; повторный захват своей единицы идемпотентен.',
    inputSchema: z.object({
      ...subjectInput,
      confirm: z.boolean().optional(),
      conflictDecisionId: z.string().optional(),
      conflictResolution: conflictResolutionSchema.optional(),
    }),
  }, (input, extra) => gate.wrapAsync(() => runWithProgress(extra, 'Захват', repositoryDeps, () =>
    runOperation('lock', input, deps, repositoryDeps, extra.signal))));

  server.registerTool('onecdev_repository_unlock', {
    title: 'Освободить захват',
    description: 'Освобождает единицу хранилища. force: true отменяет непомещённые правки; rollbackFiles: true откатывает файлы; при конфликтах — decision-required с вариантами.',
    inputSchema: z.object({
      ...subjectInput,
      force: z.boolean().optional(),
      rollbackFiles: z.boolean().optional(),
      conflictDecisionId: z.string().optional(),
    }),
  }, (input, extra) => gate.wrapAsync(() => runWithProgress(extra, 'Освобождение', repositoryDeps, () =>
    runOperation('unlock', input, deps, repositoryDeps, extra.signal))));

  server.registerTool('onecdev_repository_status', {
    title: 'Статусы захватов',
    description: 'Статусы захвата для path или массива путей; refresh: true обновляет статусы из хранилища перед чтением.',
    inputSchema: z.object({
      path: z.union([z.string(), z.array(z.string()).min(1)]),
      configuration: z.string().optional(),
      refresh: z.boolean().optional(),
    }),
  }, ({ path, configuration, refresh }) => gate.wrapAsync(async () => {
    const { services } = deps;
    const subjects = (typeof path === 'string' ? [path] : path).map((item) => resolveSubject(item, configuration, deps));
    const warnings: string[] = [];
    const errors: string[] = [];
    if (refresh) {
      const targets = new Map(subjects.map(({ target }) => [target.configRoot, target]));
      await syncTargets([...targets.values()], services, (level, message) => {
        switch (level) {
          case 'error': errors.push(message); break;
          case 'warning': warnings.push(message); break;
        }
      }, {
        notify: (message) => { warnings.push(message); },
        continuation: createNonInteractiveLockStatusContinuation((message) => { warnings.push(message); }),
      });
    }
    if (errors.length > 0) {
      throw new Error(errors.join('\n'));
    }
    return {
      items: subjects.map(({ path, target, fullName }) => ({
        path,
        target: target.displayName,
        ...services.repositoryService.getLockInfo(target, fullName),
      })),
      warnings,
    };
  }));

  server.registerTool('onecdev_repository_update', {
    title: 'Получить из хранилища',
    description: 'Получает версию единицы хранилища (или version) без подтверждения. Конфликты → decision-required с conflictDetails/decision '
      + '(compare/replace/keep-local), продолжение — conflictDecisionId/conflictResolution. full: true — полное обновление корня с pendingId/resolution.',
    inputSchema: z.object({
      ...subjectInput,
      version: z.number().int().positive().optional(),
      confirm: z.boolean().optional(),
      conflictDecisionId: z.string().optional(),
      conflictResolution: conflictResolutionSchema.optional(),
      full: z.boolean().optional(),
      pendingId: z.string().min(1).optional(),
      resolution: z.enum(['compare', 'replace', 'keep-local']).optional(),
    }),
  }, (input, extra) => gate.wrapAsync(() => runWithProgress(extra, 'Получение', repositoryDeps, () => {
    validateUpdateArguments(input);
    return input.full === true
      ? runFullUpdate(input, deps, repositoryDeps, extra.signal)
      : runOperation('update', input, deps, repositoryDeps, extra.signal);
  })));

  server.registerTool('onecdev_repository_commit', {
    title: 'Поместить в хранилище',
    description: 'Помещает изменения единицы с непустым comment. Запуск Конфигуратора требует confirm: true, иначе decision-required с continueWith; '
      + 'keepLocked сохраняет захват; незагруженные изменения при confirm сначала тихо загружаются в базу.',
    inputSchema: z.object({
      ...subjectInput,
      comment: z.string(),
      keepLocked: z.boolean().optional(),
      confirm: z.boolean().optional(),
    }),
  }, (input, extra) => gate.wrapAsync(() => runWithProgress(extra, 'Помещение', repositoryDeps, () =>
    runCommit(input, deps, repositoryDeps, extra.signal))));
}

function validateUpdateArguments(input: RepositoryOperationInput): void {
  if (input.pendingId !== undefined && input.resolution === undefined) {
    throw new Error('Параметры pendingId и resolution передаются только вместе.');
  }
  if (input.pendingId === undefined && input.resolution !== undefined) {
    throw new Error('Параметры pendingId и resolution передаются только вместе.');
  }
  if (input.resolution !== undefined && input.full !== true) {
    throw new Error('Параметры pendingId и resolution допустимы только при full: true.');
  }
  if (input.full === true && input.version !== undefined) {
    throw new Error('Полное обновление (full: true) несовместимо с параметром version.');
  }
  if (input.full === true && (input.conflictDecisionId !== undefined || input.conflictResolution !== undefined)) {
    throw new Error('Полное обновление (full: true) несовместимо с параметрами conflictDecisionId/conflictResolution.');
  }
}

async function runFullUpdate(
  input: RepositoryOperationInput,
  deps: McpRegistrationDeps,
  repositoryDeps: McpRepositoryOperationDeps,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const { services } = deps;
  const { path, node, target } = resolveSubject(input.path, input.configuration, deps);
  if (!ROOT_NODE_KINDS.has(String(node.nodeKind))) {
    throw new Error(
      `Полное обновление (full: true) доступно только для корня конфигурации или расширения `
      + `(«Конфигурация» или «Расширение»); путь «${input.path}» указывает на ${String(node.nodeKind)}. `
      + 'Укажите канонический путь корня.'
    );
  }
  if (signal.aborted) {
    return {
      path,
      target: target.displayName,
      outcome: 'cancelled',
      fullUpdate: true,
      recursive: false,
      units: [],
      changedFiles: [],
      deletedFiles: [],
      conflicts: [],
      warnings: [],
      messages: ['Операция отменена.'],
    };
  }
  const messages: string[] = [];
  const warnings: string[] = [];
  const flow: RepositoryFileSyncDeps = {
    ...repositoryDeps.flow,
    notifyBusy: (message) => { messages.push(message); },
    notifyInfo: (message) => { messages.push(message); },
    notifyWarning: (message) => { warnings.push(message); },
    notifyError: (message) => { warnings.push(message); },
  };
  const options = input.pendingId !== undefined && input.resolution !== undefined
    ? { mode: 'mcp' as const, pending: { id: input.pendingId, choice: input.resolution } }
    : { mode: 'mcp' as const };
  const result = await runRepositoryFullUpdate(target, services, flow, options);
  if (result.outcome === 'done') {
    refreshRepositoryUi(services);
  }
  const pending = result.pending
    ? {
        ...result.pending,
        nextCall: {
          ...result.pending.nextCall,
          arguments: {
            ...result.pending.nextCall.arguments,
            path: input.path,
            ...(input.configuration !== undefined ? { configuration: input.configuration } : {}),
          },
        },
      }
    : undefined;
  const response: Record<string, unknown> = {
    path,
    target: target.displayName,
    outcome: result.outcome,
    fullUpdate: true,
    recursive: false,
    units: [],
    changedFiles: result.changedFiles,
    deletedFiles: result.deletedFiles,
    conflicts: result.conflicts.map((conflict) => conflict.path),
    warnings,
    messages,
    databaseUpdated: result.databaseUpdated,
    fileSyncCompleted: result.fileSyncCompleted,
    locksResumed: result.locksResumed,
    metrics: result.metrics,
  };
  if (result.conflicts.length > 0) {
    response.conflictDetails = result.conflicts;
  }
  if (pending) {
    response.pending = pending;
  }
  if (result.staleReasons) {
    response.staleReasons = result.staleReasons;
  }
  if (result.backupDir) {
    response.backupDir = result.backupDir;
  }
  return response;
}

function resolveSubject(path: string, configuration: string | undefined, { paths, services }: McpRegistrationDeps) {
  const metadata = paths.resolveNode(path, configuration);
  const node: RepositoryNodeRef = {
    nodeKind: metadata.nodeKind, label: metadata.textLabel, xmlPath: metadata.xmlPath, metaContext: metadata.metaContext,
  };
  const repository = services.repositoryService;
  if (!isRepositoryUnitNode(node)) {
    throw new Error(`«${path}» не является единицей хранилища. Укажите канонический путь объекта-владельца, его формы или макета.`);
  }
  const target = resolveRepositoryTarget(repository, node);
  if (!target) {
    throw new Error(`Не удалось определить конфигурацию для пути «${path}».`);
  }
  if (!repository.isConnected(target)) {
    throw new Error(`Для "${target.displayName}" нет активного подключения к хранилищу.`);
  }
  const fullName = node.nodeKind === 'configuration' || node.nodeKind === 'extension'
    ? getRootLockName(target)
    : repository.resolveFullName(node);
  if (fullName === null) {
    throw new Error(`Для пути «${path}» не удалось сформировать полное имя объекта хранилища.`);
  }
  return { path, node, target, fullName };
}

function persistPendingDecision(
  operation: RepositoryOperation,
  input: RepositoryOperationInput,
  path: string,
  target: RepositoryTarget,
  recursive: boolean,
  decision: McpDecision,
  capture: RepositoryFeedbackCollector,
  workspaceRoot: string,
  now: Date
): McpDecision {
  const id = randomUUID();
  const conflicts = [...capture.conflicts];
  const data: Readonly<Record<string, unknown>> = { ...decision.data };
  const payload: PendingDecisionPayload = operation === 'unlock'
    ? {
      kind: 'rollback',
      snapshotSubjects: [...capture.units],
      changedFiles: [...capture.changedFiles],
    }
    : {
      kind: 'merge',
      backupDir: data.backupDir as string,
      changedFiles: [...capture.changedFiles],
      snapshotsSubject: capture.units[0],
    };
  const retryArguments: Record<string, unknown> = {
    path: input.path,
    ...(input.configuration === undefined ? {} : { configuration: input.configuration }),
    ...(operation === 'lock' ? { confirm: true } : {}),
    ...(operation === 'unlock' && input.force === true ? { force: true } : {}),
    ...(input.version === undefined ? {} : { version: input.version }),
  };
  const pending: PendingRepositoryDecision = {
    id,
    operation,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + PENDING_DECISION_TTL_MS).toISOString(),
    targetScopeKey: buildRepositoryScopeKey(target),
    path,
    objectLabel: String(data.objectLabel),
    recursive,
    conflicts,
    payload,
    configRoot: target.configRoot,
    retryArguments,
  };
  writePendingRepositoryDecision(workspaceRoot, pending);
  const args: Record<string, unknown> = {
    path: input.path,
    conflictDecisionId: id,
    ...(input.configuration === undefined ? {} : { configuration: input.configuration }),
    ...(operation === 'unlock'
      ? { rollbackFiles: false }
      : { conflictResolution: 'keep-local' }),
  };
  return {
    ...decision,
    data: { ...decision.data, conflictDecisionId: id },
    continueWith: { tool: `onecdev_repository_${operation}`, arguments: args },
  };
}

function pendingUnits(pending: PendingRepositoryDecision): string[] {
  if (pending.payload.kind === 'rollback') {
    return [...pending.payload.snapshotSubjects];
  }
  return pending.payload.snapshotsSubject === undefined ? [] : [pending.payload.snapshotsSubject];
}

async function runOperation(
  operation: RepositoryOperation,
  input: RepositoryOperationInput,
  deps: McpRegistrationDeps,
  repositoryDeps: McpRepositoryOperationDeps,
  signal: AbortSignal,
): Promise<RepositoryOperationOutput> {
  const { services } = deps;
  const { path, node, target, fullName } = resolveSubject(input.path, input.configuration, deps);
  const capture = createRepositoryFeedbackCollector();
  let decision: McpDecision | undefined;
  let replay: boolean | undefined;
  const flow = createNonInteractiveRepositoryDeps(repositoryDeps.flow, capture, {
    ...(input.conflictResolution === undefined ? {} : { conflictResolution: input.conflictResolution }),
    ...(input.rollbackFiles === undefined ? {} : { rollbackFiles: input.rollbackFiles }),
    onDecision: (value) => { decision = value; },
  });
  let recursive = input.recursive === true && services.repositoryService.canApplyRecursively(node);
  const version = input.version?.toString();
  const pendingWorkspaceRoot = repositoryDeps.pendingRoot ?? services.workspaceFolder.uri.fsPath;
  let outcome: RepositoryOperationOutput['outcome'] = 'cancelled';
  if (!signal.aborted) {
    if (input.conflictDecisionId !== undefined) {
      if (!isValidPendingDecisionId(input.conflictDecisionId)) {
        throw new Error(`Недопустимый идентификатор отложенного решения конфликтов «${input.conflictDecisionId}».`);
      }
      const pending = readPendingRepositoryDecision(pendingWorkspaceRoot, input.conflictDecisionId, flow.now());
      if (!pending) {
        throw new Error(`Отложенное решение конфликтов «${input.conflictDecisionId}» не найдено.`);
      }
      if (pending.operation !== operation) {
        throw new Error(`Отложенное решение конфликтов «${input.conflictDecisionId}» относится к другой операции.`);
      }
      recursive = pending.recursive;
      capture.units.splice(0, capture.units.length, ...pendingUnits(pending));
      const conflictResolution = operation === 'unlock'
        ? (input.rollbackFiles === true ? 'rollback' : 'keep-local')
        : (input.conflictResolution ?? 'keep-local');
      const result = await resolveRepositoryPendingDecision(
        {
          path: input.path,
          ...(input.configuration === undefined ? {} : { configuration: input.configuration }),
          conflictDecisionId: input.conflictDecisionId,
          conflictResolution,
        },
        services,
        { ...flow, pendingRoot: repositoryDeps.pendingRoot }
      );
      outcome = result.outcome === 'state-changed' ? 'decision-required' : result.outcome;
      decision = result.decision;
      replay = result.replay === true ? true : undefined;
      capture.conflicts.splice(0, capture.conflicts.length, ...result.conflicts);
      capture.changedFiles.push(...result.changedFiles);
      capture.warnings.push(...result.warnings);
      capture.messages.push(...result.messages);
    } else {
      const executed = await execute();
      outcome = executed.outcome;
      decision ??= executed.decision;
      decision ??= capture.decisions.at(-1);
      if (outcome === 'decision-required' && decision?.kind === 'conflict-resolution') {
        decision = persistPendingDecision(
          operation,
          input,
          path,
          target,
          recursive,
          decision,
          capture,
          pendingWorkspaceRoot,
          flow.now()
        );
      }
    }
  }
  if (outcome === 'cancelled') {
    capture.messages.push('Операция отменена.');
  } else if (outcome === 'done' || outcome === 'decision-required') {
    refreshRepositoryUi(services);
  }
  const units = [...new Set(capture.units.map((unit) => isRootLockName(unit) ? path : unit))];
  return {
    path,
    target: target.displayName,
    outcome,
    recursive,
    units,
    changedFiles: [...capture.changedFiles],
    conflicts: capture.conflicts.map((item) => item.path),
    conflictDetails: [...capture.conflicts],
    warnings: [...capture.warnings],
    messages: [...capture.messages],
    ...(decision === undefined ? {} : { decision }),
    ...(replay === undefined ? {} : { replay }),
  };

  async function execute(): Promise<{ outcome: RepositoryOperationOutput['outcome']; decision?: McpDecision }> {
    switch (operation) {
      case 'lock': {
        const current = services.repositoryService.getLockInfo(target, fullName);
        if (!recursive && current.state === 'own' && current.confirmed !== false) {
          capture.messages.push(`«${path}» уже захвачен в этом проекте.`);
          capture.units.push(isRootLockName(fullName) ? path : fullName);
          return { outcome: 'done' };
        }
        if (!ensureRepositoryGuardFree(services, flow, `Захват «${path}»`)) {
          return { outcome: 'busy' };
        }
        if (input.confirm !== true) {
          const message = operationPrompt('Захватить');
          capture.messages.push(message);
          return { outcome: 'decision-required', decision: lockConfirmationDecision(input, path, target, recursive, message) };
        }
        return { outcome: await runRepositoryLockFlow(node, recursive, services, flow) };
      }
      case 'unlock':
        return { outcome: await runRepositoryUnlockFlow(node, { recursive, force: input.force ?? false }, services, flow) };
      case 'update': {
        if (!ensureRepositoryGuardFree(services, flow, `Получение «${path}»`)) {
          return { outcome: 'busy' };
        }
        return { outcome: await runRepositoryUpdateFlow(node, { recursive, force: true, version }, services, flow) };
      }
    }
  }

  function operationPrompt(verb: string, versionLabel = ''): string {
    const scope = recursive ? ' с подчинёнными объектами' : '';
    return `${verb} «${path}»${scope} для «${target.displayName}» из хранилища${versionLabel}? `
      + 'Операция может заменить непомещённые изменения в базе.';
  }
}

async function runCommit(
  input: RepositoryOperationInput,
  deps: McpRegistrationDeps,
  repositoryDeps: McpRepositoryOperationDeps,
  signal: AbortSignal
): Promise<RepositoryOperationOutput> {
  const comment = input.comment;
  if (comment === undefined || comment.trim().length === 0) {
    throw new Error('Для помещения требуется непустой комментарий.');
  }
  const { services } = deps;
  const { path, node, target } = resolveSubject(input.path, input.configuration, deps);
  const capture = createRepositoryFeedbackCollector();
  const flow = createNonInteractiveRepositoryDeps(repositoryDeps.flow, capture);
  const recursive = input.recursive === true && services.repositoryService.canApplyRecursively(node);
  let decision: McpDecision | undefined;
  let outcome: RepositoryOperationOutput['outcome'] = 'cancelled';
  if (!signal.aborted) {
    if (!ensureRepositoryGuardFree(services, flow, `Помещение «${path}»`)) {
      outcome = 'busy';
    } else {
      const updateRequired = hasTargetChangesBeforeCommit(target, services);
      if (input.confirm !== true) {
        const message = commitConfirmationMessage(path, target, recursive, updateRequired);
        capture.messages.push(message);
        outcome = 'decision-required';
        decision = commitConfirmationDecision(input, path, target, recursive, updateRequired, message, comment);
      } else {
        const prepared = await updateTargetBeforeCommitNonInteractive(
          target,
          services,
          repositoryDeps.databaseSyncDeps
        );
        if (prepared.status === 'busy') {
          capture.messages.push(prepared.message);
          outcome = 'busy';
        } else if (prepared.status === 'failed') {
          capture.warnings.push(prepared.message);
          outcome = 'failed';
        } else {
          outcome = await runRepositoryCommitFlow(
            node,
            {
              recursive,
              comment,
              keepLocked: input.keepLocked === true,
              force: false,
            },
            services,
            flow
          );
        }
      }
    }
  }
  if (outcome === 'cancelled') {
    capture.messages.push('Операция отменена.');
  } else if (outcome === 'done' || outcome === 'decision-required') {
    refreshRepositoryUi(services);
  }
  const units = [...new Set(capture.units.map((unit) => isRootLockName(unit) ? path : unit))];
  return {
    path,
    target: target.displayName,
    outcome,
    recursive,
    units,
    changedFiles: [...capture.changedFiles],
    conflicts: capture.conflicts.map((item) => item.path),
    conflictDetails: [...capture.conflicts],
    warnings: [...capture.warnings],
    messages: [...capture.messages],
    ...(decision === undefined ? {} : { decision }),
  };
}

function commitConfirmationMessage(
  path: string,
  target: RepositoryTarget,
  recursive: boolean,
  updateRequired: boolean
): string {
  const scope = recursive ? ' с подчинёнными объектами' : '';
  const update = updateRequired ? ' Локальные изменения сначала будут загружены в базу.' : '';
  return `Поместить «${path}»${scope} в хранилище для «${target.displayName}»?${update}`;
}

function commitConfirmationDecision(
  input: RepositoryOperationInput,
  path: string,
  target: RepositoryTarget,
  recursive: boolean,
  updateRequired: boolean,
  message: string,
  comment: string
): McpDecision {
  const args: Record<string, unknown> = {
    path: input.path,
    comment,
    confirm: true,
  };
  if (input.configuration !== undefined) {
    args.configuration = input.configuration;
  }
  if (recursive) {
    args.recursive = true;
  }
  if (input.keepLocked !== undefined) {
    args.keepLocked = input.keepLocked;
  }
  return {
    kind: 'confirmation',
    reason: updateRequired ? 'update-required' : 'confirmation-required',
    message,
    options: ['confirm', 'cancel'],
    required: true,
    data: { path, target: target.displayName, recursive, updateRequired },
    continueWith: { tool: 'onecdev_repository_commit', arguments: args },
  };
}

function lockConfirmationDecision(
  input: RepositoryOperationInput,
  path: string,
  target: RepositoryTarget,
  recursive: boolean,
  message: string
): McpDecision {
  const args: Record<string, unknown> = { path: input.path, confirm: true };
  if (input.configuration !== undefined) {
    args.configuration = input.configuration;
  }
  if (recursive) {
    args.recursive = true;
  }
  return {
    kind: 'confirmation',
    reason: 'confirmation-required',
    message,
    options: ['confirm', 'cancel'],
    required: true,
    data: { path, target: target.displayName, recursive },
    continueWith: { tool: 'onecdev_repository_lock', arguments: args },
  };
}
