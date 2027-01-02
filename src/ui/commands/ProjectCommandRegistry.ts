import { AsyncLocalStorage } from 'async_hooks';
import * as vscode from 'vscode';
import type { MetadataNode } from '../tree/TreeNode';
import type { CommandServices, NodeArg } from './_shared';
import type { ProjectContext } from '../workspace/ProjectContext';
import type { WorkspaceProjects } from '../workspace/WorkspaceProjects';

/**
 * Цель проектной команды. Палитра без цели (`prompt`) выбирает папку при
 * нескольких кандидатах, ресурс (`resource`) определяет владельца по самому
 * глубокому открытому корню, а `invalid` и закрывающийся проект отсекаются до
 * обработчика и побочных эффектов.
 */
export type ProjectCommandTarget =
  | { readonly kind: 'prompt' }
  | { readonly kind: 'resource'; readonly resource: vscode.Uri }
  | { readonly kind: 'project'; readonly project: ProjectContext }
  | { readonly kind: 'invalid'; readonly reason?: string };

export interface ProjectPickItem {
  readonly label: string;
  readonly description: string;
  readonly context: ProjectContext;
}

export interface ProjectCommandRegistryDeps {
  readonly projects: WorkspaceProjects;
  readonly pickProject: (command: string, items: readonly ProjectPickItem[]) => Promise<ProjectContext | undefined>;
  readonly notifyError: (message: string) => void;
}

type ProjectCommandHandler<Args extends unknown[], Result> =
  (services: Readonly<CommandServices>, ...args: Args) => Result | Promise<Result>;

/**
 * Реестр проектных команд: фиксирует проект до обработчика, прокидывает его
 * сервисы через {@link currentProject} и отсекает команды с чужой/устаревшей
 * целью. Вложенный вызов из уже запущенной команды наследует её контекст.
 */
export class ProjectCommandRegistry {
  private readonly runContext = new AsyncLocalStorage<ProjectContext>();
  private readonly pickProject: (command: string, items: readonly ProjectPickItem[]) => Promise<ProjectContext | undefined>;
  private readonly notifyError: (message: string) => void;
  private readonly registerCommandImpl: (
    command: string,
    callback: (...args: unknown[]) => unknown
  ) => vscode.Disposable;

  constructor(private readonly deps: ProjectCommandRegistryDeps) {
    this.pickProject = deps.pickProject;
    this.notifyError = deps.notifyError;
    // Фиксируем оригинальный метод до временной подмены при регистрации пачки команд.
    this.registerCommandImpl = vscode.commands.registerCommand.bind(vscode.commands) as (
      command: string,
      callback: (...args: unknown[]) => unknown
    ) => vscode.Disposable;
  }

  /** Проект, зафиксированный для текущего асинхронного вызова команды. */
  get currentProject(): ProjectContext | undefined {
    return this.runContext.getStore();
  }

  /** Выполняет действие панели в контексте проекта, показанного при создании действия. */
  runInProject<Result>(project: ProjectContext, action: () => Result | Promise<Result>): Result | Promise<Result> {
    return this.runContext.run(project, action);
  }

  register<Args extends unknown[], Result>(
    command: string,
    target: (...args: Args) => ProjectCommandTarget,
    run: ProjectCommandHandler<Args, Result>,
  ): vscode.Disposable {
    return this.registerCommandImpl(command, async (...rawArgs: unknown[]) => {
      const args = rawArgs as Args;
      const project = await this.resolve(command, target(...args));
      if (!project) {
        return undefined;
      }
      return this.runContext.run(project, () => run(project.services, ...args));
    });
  }

  private async resolve(command: string, target: ProjectCommandTarget): Promise<ProjectContext | undefined> {
    if (target.kind === 'invalid') {
      this.notifyError(target.reason ?? `Команда «${command}» не выполнена: цель не принадлежит открытому проекту.`);
      return undefined;
    }
    if (target.kind === 'resource') {
      const owner = this.deps.projects.ownerOf(target.resource);
      if (!owner) {
        this.notifyError(`Команда «${command}» не выполнена: ресурс вне открытого проекта.`);
        return undefined;
      }
      return owner;
    }
    if (target.kind === 'project') {
      const current = this.deps.projects.get(target.project.id);
      if (!current || current.closing) {
        this.notifyError(`Команда «${command}» не выполнена: проект больше не открыт.`);
        return undefined;
      }
      return current;
    }

    const inherited = this.runContext.getStore();
    if (inherited && !inherited.closing) {
      return inherited;
    }
    const candidates = this.deps.projects.list().filter((context) => !context.closing);
    if (candidates.length === 0) {
      this.notifyError(`Команда «${command}» не выполнена: нет открытых проектов.`);
      return undefined;
    }
    if (candidates.length === 1) {
      return candidates[0];
    }
    const picked = await this.pickProject(command, candidates.map((context) => ({
      label: context.folder.name,
      description: context.folder.uri.fsPath,
      context,
    })));
    if (!picked || this.deps.projects.get(picked.id) !== picked || picked.closing) {
      return undefined;
    }
    return picked;
  }
}

// ── Маршрутизация существующих регистраторов без переписывания обработчиков ──

let activeRegistry: ProjectCommandRegistry | undefined;

/** Регистрирует команды через активный проектный реестр (или напрямую вне его). */
export function registerProjectCommand<Args extends unknown[], Result>(
  command: string,
  handler: (...args: Args) => Result | Promise<Result>,
  explicitTarget?: (...args: Args) => ProjectCommandTarget,
): vscode.Disposable {
  const registry = activeRegistry;
  if (!registry || UNSCOPED_COMMANDS.has(command)) {
    return vscode.commands.registerCommand(command, handler);
  }
  const target = explicitTarget ?? ((...args: Args) => projectCommandTargetFor(command, args));
  return registry.register(command, target, (_services, ...args) => handler(...args));
}

/**
 * Выполняет регистрацию набора команд в области активного проектного реестра.
 * Регистраторы команд продолжают вызывать `vscode.commands.registerCommand`;
 * на время регистрации вызов перехватывается и оборачивается проектным выбором.
 */
export function withProjectCommandRegistry<T>(registry: ProjectCommandRegistry, register: () => T): T {
  const previous = activeRegistry;
  activeRegistry = registry;
  const commands = vscode.commands as unknown as {
    registerCommand: (
      command: string,
      callback: (...args: unknown[]) => unknown,
      thisArgs?: unknown,
      disposables?: vscode.Disposable[]
    ) => vscode.Disposable;
  };
  const original = commands.registerCommand;
  commands.registerCommand = (command, callback, thisArgs, disposables) => {
    if (UNSCOPED_COMMANDS.has(command)) {
      return original.call(vscode.commands, command, callback, thisArgs, disposables);
    }
    const disposable = registry.register(
      command,
      (...args: unknown[]) => projectCommandTargetFor(command, args),
      (_services, ...args: unknown[]) => callback.apply(thisArgs, args)
    );
    disposables?.push(disposable);
    return disposable;
  };
  try {
    return register();
  } finally {
    commands.registerCommand = original;
    activeRegistry = previous;
  }
}

/**
 * Команды, которым проект не нужен: оконные настройки/установка/диагностика BSL,
 * а также алиасы нативного меню формы (они лишь передают действие панели,
 * которая сама фиксирует проект узла).
 */
const UNSCOPED_COMMANDS: ReadonlySet<string> = new Set([
  'onecdev.openAiSettings',
  'onecdev.revealActiveModule',
  'onecdev.installAiSkills',
  'onecdev.bslBaseline.acceptDiagnostic',
  'onecdev.bslBaseline.acceptFile',
  'onecdev.bslBaseline.restore',
  'onecdev.debug.updateAdapter',
  'onecdev.formMenu.openFormModule',
  'onecdev.formMenu.openXmlFile',
  'onecdev.formMenu.addMetadata',
  'onecdev.formMenu.help.add',
  'onecdev.formMenu.borrowToExtension',
  'onecdev.formMenu.cfe.addMethodInterceptor',
  'onecdev.formMenu.removeMetadata',
  'onecdev.formMenu.repository.lock',
  'onecdev.formMenu.repository.commit',
  'onecdev.formMenu.repository.unlock',
  'onecdev.formMenu.showProperties',
  'onecdev.formMenu.repository.update',
  'onecdev.formMenu.repository.updateToVersion',
  'onecdev.formMenu.repository.objectHistory',
  'onecdev.formMenu.metadata.info',
  'onecdev.formMenu.metadata.validate',
  'onecdev.formMenu.form.info',
  'onecdev.formMenu.form.validate',
  'onecdev.formMenu.form.editor',
]);

const ALWAYS_PROMPT_COMMANDS: ReadonlySet<string> = new Set([
  'onecdev.refresh',
  'onecdev.searchTree',
  'onecdev.clearTreeSearch',
  'onecdev.openPropertiesView',
  'onecdev.importConfigurations',
  'onecdev.updateChangedConfigurations',
  // Команды с узла-контейнера расширений: у extensions-root нет пути файла,
  // проект берётся из зафиксированного контекста панели или выбирается в палитре.
  'onecdev.connectExtension',
  'onecdev.dumpAllExtensionsToCfe',
  'onecdev.loadAllExtensionsFromCfe',
  'onecdev.initializeProject',
  'onecdev.openAiSettings',
  'onecdev.installAiSkills',
  'onecdev.standalone.configure',
  'onecdev.standalone.start',
  'onecdev.standalone.restart',
  'onecdev.standalone.stop',
  'onecdev.standalone.openWebClient',
  'onecdev.standalone.showLog',
  'onecdev.configureEnvironment',
  'onecdev.runThinClient',
  'onecdev.runConfigurator',
  'onecdev.debug.start',
  'onecdev.debug.importAdapter',
  'onecdev.debug.handoffToAgent',
  'onecdev.debug.revokeHandoff',
  'onecdev.query.format',
]);

const ACTIVE_EDITOR_COMMANDS: ReadonlySet<string> = new Set([
  'onecdev.compareFile',
  'onecdev.queryBuilder.create',
  'onecdev.queryBuilder.open',
]);

/** Определяет цель команды по её идентификатору и фактическим аргументам вызова. */
export function projectCommandTargetFor(command: string, args: readonly unknown[]): ProjectCommandTarget {
  if (ACTIVE_EDITOR_COMMANDS.has(command)) {
    const explicit = resourceFromArg(args[0]);
    if (explicit) {
      return { kind: 'resource', resource: explicit };
    }
    const activeUri = vscode.window.activeTextEditor?.document.uri;
    if (activeUri?.scheme === 'file') {
      return { kind: 'resource', resource: activeUri };
    }
    return { kind: 'prompt' };
  }
  if (ALWAYS_PROMPT_COMMANDS.has(command)) {
    return { kind: 'prompt' };
  }
  const first = args[0];
  const resource = resourceFromArg(first);
  if (resource) {
    return { kind: 'resource', resource };
  }
  if (looksLikeNode(first)) {
    return { kind: 'invalid', reason: `Команда «${command}» не выполнена: у узла нет пути в проекте.` };
  }
  return { kind: 'prompt' };
}

/** Достаёт ресурс из URI, узла дерева или ссылки на узел хранилища. */
export function resourceFromArg(arg: unknown): vscode.Uri | undefined {
  if (!arg || typeof arg !== 'object') {
    return undefined;
  }
  if (arg instanceof vscode.Uri) {
    return arg.scheme === 'file' ? arg : undefined;
  }
  const candidate = arg as Partial<MetadataNode> & Partial<NodeArg> & {
    resourceUri?: unknown;
    uri?: unknown;
    rootPath?: unknown;
    configRoot?: unknown;
    addMetadataTarget?: { configRoot?: unknown; ownerObjectXmlPath?: unknown };
    metaContext?: { ownerObjectXmlPath?: unknown };
    decorationPath?: unknown;
  };
  // Виртуальный URI Git-декорации узла не указывает на файл проекта.
  if (candidate.resourceUri instanceof vscode.Uri && candidate.resourceUri.scheme === 'file') {
    return candidate.resourceUri;
  }
  if (candidate.uri instanceof vscode.Uri) {
    return candidate.uri.scheme === 'file' ? candidate.uri : undefined;
  }
  const pathCandidate = firstString(
    candidate.decorationPath,
    candidate.xmlPath,
    candidate.metaContext?.ownerObjectXmlPath,
    candidate.addMetadataTarget?.ownerObjectXmlPath,
    candidate.addMetadataTarget?.configRoot,
    candidate.rootPath,
    candidate.configRoot,
  );
  return pathCandidate ? vscode.Uri.file(pathCandidate) : undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

function looksLikeNode(arg: unknown): boolean {
  if (!arg || typeof arg !== 'object') {
    return false;
  }
  const candidate = arg as { nodeKind?: unknown; xmlPath?: unknown; label?: unknown; model?: unknown };
  return typeof candidate.nodeKind === 'string' || typeof candidate.xmlPath === 'string' || typeof candidate.label === 'string'
    || (typeof candidate.model === 'object' && candidate.model !== null);
}
