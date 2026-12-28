/**
 * Единый post-mutation шлюз и общие формат-хелперы MCP-инструментов.
 *
 * Выделено из `V8McpServer` при декомпозиции God-класса `registerTools`:
 * все доменные модули регистрации (`registration/*`) используют ОДИН и тот же
 * gate, а не собственные копии проверок блокировки и пост-мутационного пути.
 *
 * `McpMutationGate` держит ссылку на `services` и повторяет поведение, ранее
 * жившее в приватных методах `V8McpServer` (`afterMutation`,
 * `afterMutationIfSucceeded`, `assertMetadataEditable`, `assertNodeEditable`,
 * `ok`/`wrap`/`wrapAsync`/`toolError`) — байт-в-байт по логике.
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import * as path from 'path';
import { findConfigurations, isConfigurationRootXmlPath } from '../../../infra/fs/ConfigLocator';
import { pathKey } from '../../../infra/fs/PathKey';
import {
  findContainingWorkspaceRoot,
  resolveWritePathInsideRoots,
} from '../../../infra/fs/WorkspaceWritePath';
import { SupportMode } from '../../../infra/support/SupportInfoService';
import type { MetadataNode } from '../../tree/TreeNode';
import { CHANGES_FORBIDDEN_REASON } from '../../support/supportLockReason';
import { resolveRepositoryEditProbePath } from '../../views/properties/propertyEditLock';
import type {
  McpCommandServices,
  McpProjectScope,
  McpProjectScopeProvider,
} from './McpProjectScope';

/** Статическая оговорка для описаний без конкретного списка корней (#174, #181). */
export const WORKSPACE_WRITE_PATH_HINT =
  'Пути записи — только в workspace; относительный путь при нескольких папках отклоняется.';

/**
 * Оговорка для описаний инструментов, принимающих путь записи (#174, #181).
 * Не зависит от состава workspace: длинные пути корней не должны раздувать
 * `tools/list` и выводить описание за бюджет 300 символов.
 */
export function workspaceWritePathHint(): string {
  return WORKSPACE_WRITE_PATH_HINT;
}

export interface McpResolvedWorkspaceWrite {
  readonly path: string;
  readonly rootPath: string;
  readonly services: McpCommandServices;
}

/**
 * Общий шлюз мутаций и формат-хелперы, разделяемые всеми доменными модулями
 * регистрации MCP-инструментов.
 */
export class McpMutationGate {
  constructor(
    private readonly services: McpCommandServices,
    private readonly getProjectScopes?: McpProjectScopeProvider
  ) {}

  ok(data: unknown): CallToolResult {
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    };
  }

  wrap(fn: () => unknown): CallToolResult {
    try {
      return this.ok(fn());
    } catch (error) {
      return this.toolError(error);
    }
  }

  async wrapAsync(fn: () => Promise<unknown>): Promise<CallToolResult> {
    try {
      return this.ok(await fn());
    } catch (error) {
      return this.toolError(error);
    }
  }

  toolError(error: unknown): CallToolResult {
    const message = error instanceof Error ? error.message : String(error);
    return {
      isError: true,
      content: [{ type: 'text', text: message }],
    };
  }

  /**
   * Перед мутацией существующего объекта повторяет проверки UI: объект на
   * поддержке без права редактирования (`SupportMode.Locked`) или не захвачен
   * в подключённом хранилище конфигурации блокируется. Защищает .cf-объекты;
   * для объектов вне поддержки/хранилища обе проверки возвращают «разрешено».
   *
   * `objectXmlPath` — XML-файл объекта-владельца (для дочерних элементов это
   * `metaContext.ownerObjectXmlPath`), как и в `RemoveMetadataCommand` /
   * `PropertiesViewController`. Поддержка всегда проверяется по нему.
   *
   * `repositoryProbePath` — файл, по которому определяется единица хранилища;
   * для содержимого формы/макета это их собственный XML (захват единицы
   * независим от владельца). Если не задан — проверяется `objectXmlPath`.
   */
  assertMetadataEditable(objectXmlPath: string | undefined, repositoryProbePath?: string): void {
    if (!objectXmlPath) {
      throw new Error('Не удалось определить XML-файл объекта для проверки блокировки изменения.');
    }
    if (this.services.supportService?.getSupportMode(objectXmlPath) === SupportMode.Locked) {
      if (this.services.supportService.hasChangesForbidden(objectXmlPath)) {
        throw new Error(`Объект защищён от изменения: ${CHANGES_FORBIDDEN_REASON}.`);
      }
      throw new Error('Объект защищён от изменения: находится на поддержке с запретом редактирования.');
    }
    if (this.services.repositoryService.isEditRestricted(repositoryProbePath ?? objectXmlPath)) {
      throw new Error('Объект защищён от изменения: не захвачен в хранилище конфигурации.');
    }
  }

  /**
   * Резолвит путь объекта-владельца у узла дерева так же, как UI
   * (`metaContext.ownerObjectXmlPath ?? xmlPath`) и проверяет блокировку.
   * Граница — СОСТАВ владельца (добавление/удаление/переименование дочернего
   * элемента меняет XML владельца), поэтому хранилище проверяется по владельцу
   * даже для формы/макета.
   */
  assertNodeEditable(node: MetadataNode): void {
    this.assertMetadataEditable(node.metaContext?.ownerObjectXmlPath ?? node.xmlPath);
  }

  /**
   * Граница — СОДЕРЖИМОЕ самого узла (свойства, тип, тело формы/макета). Поддержка
   * проверяется по владельцу, хранилище — по единице узла так же, как панель
   * свойств (`resolveRepositoryEditProbePath`): форма/макет объекта захватываются
   * отдельно от владельца.
   */
  assertNodeContentEditable(node: MetadataNode): void {
    this.assertMetadataEditable(node.metaContext?.ownerObjectXmlPath ?? node.xmlPath, resolveRepositoryEditProbePath(node));
  }

  /** Доступные корни записи: все активные папки окна или закреплённая папка в unit-окружении. */
  workspaceRoots(): readonly string[] {
    return this.allowedScopes().map((scope) => scope.rootPath);
  }

  /**
   * Путь, по которому инструмент СОЗДАЁТ или ПИШЕТ файлы, от агента принимается только внутри
   * папки workspace (#174, #181): клиент MCP может исполнять указания из недоверенного контента.
   * Возвращает абсолютный путь и контекст проекта-владельца: выбранный проект применяется ко
   * всей операции (настройки базы, секреты, изменения дерева).
   */
  resolveWorkspaceWriteTarget(targetPath: string): McpResolvedWorkspaceWrite {
    const scopes = this.allowedScopes();
    const resolved = resolveWritePathInsideRoots(
      targetPath,
      scopes.map((scope) => scope.rootPath)
    );
    const rootKey = pathKey(resolved.rootPath);
    const index = scopes.findIndex((item) => pathKey(item.rootPath) === rootKey);
    const scope = scopes[index];
    scope.services.assertProjectWriteTarget?.(resolved.path);
    return { path: resolved.path, rootPath: scope.rootPath, services: scope.services };
  }

  /** Сохраняет прежний контракт для одиночного пути: возвращает только абсолютный путь. */
  resolveWorkspaceWritePath(targetPath: string): string {
    return this.resolveWorkspaceWriteTarget(targetPath).path;
  }

  /**
   * Второй путь записи того же инструмента обязан принадлежать выбранному проекту:
   * иначе нельзя однозначно определить контекст операции.
   */
  resolveWorkspaceWritePathInScope(
    targetPath: string,
    scope: McpResolvedWorkspaceWrite,
    argumentName: string
  ): string {
    const resolved = this.resolveWorkspaceWriteTarget(targetPath);
    if (pathKey(resolved.rootPath) !== pathKey(scope.rootPath)) {
      throw new Error(
        `Параметр ${argumentName} относится к другой папке рабочей области (${resolved.rootPath}), `
        + `чем основной путь записи (${scope.rootPath}). `
        + `Допустимые корни: ${formatRoots(this.workspaceRoots())}.`
      );
    }
    return resolved.path;
  }

  /**
   * Разрешает входной путь MCP-инструмента: относительный — от корня единственной
   * папки workspace, абсолютный — нормализует. Многопапочное окно с относительным
   * путём неоднозначно и отклоняется.
   */
  resolveWorkspaceInputPath(targetPath: string, argumentName: string): string {
    if (targetPath.trim() === '') {
      return targetPath;
    }
    if (path.isAbsolute(targetPath)) {
      return path.resolve(targetPath);
    }
    const roots = this.workspaceRoots();
    if (roots.length > 1) {
      throw new Error(
        `Параметр ${argumentName} задан относительным путём «${targetPath}» при нескольких папках `
        + `рабочей области — путь неоднозначен. Укажите абсолютный путь внутри выбранного проекта: ${formatRoots(roots)}.`
      );
    }
    if (roots.length === 0) {
      throw new Error(
        `Параметр ${argumentName} задан относительным путём «${targetPath}», но в рабочей области нет открытых папок.`
      );
    }
    return path.resolve(roots[0], targetPath);
  }

  assertOptionalPathInScope(targetPath: undefined, scope: McpResolvedWorkspaceWrite, argumentName: string): undefined;
  assertOptionalPathInScope(targetPath: string, scope: McpResolvedWorkspaceWrite, argumentName: string): string;
  assertOptionalPathInScope(targetPath: string | undefined, scope: McpResolvedWorkspaceWrite, argumentName: string): string | undefined;
  /**
   * Необязательный путь чтения (configPath/configRoot): может лежать вне workspace,
   * но если он внутри другой открытой папки-проекта, выбор контекста неоднозначен.
   * Возвращает разрешённый абсолютный путь (относительный — от корня workspace).
   */
  assertOptionalPathInScope(
    targetPath: string | undefined,
    scope: McpResolvedWorkspaceWrite,
    argumentName: string
  ): string | undefined {
    if (targetPath === undefined) {
      return undefined;
    }
    const roots = this.workspaceRoots();
    let resolvedPath = targetPath;
    if (targetPath.trim() !== '') {
      if (path.isAbsolute(targetPath)) {
        resolvedPath = path.resolve(targetPath);
      } else if (roots.length > 1) {
        throw new Error(
          `Параметр ${argumentName} задан относительным путём «${targetPath}» при нескольких папках `
          + `рабочей области — путь неоднозначен. Укажите абсолютный путь внутри выбранного проекта: ${formatRoots(roots)}.`
        );
      } else if (roots.length === 1) {
        resolvedPath = path.resolve(roots[0], targetPath);
      }
    }
    const containingRoot = findContainingWorkspaceRoot(resolvedPath, roots);
    if (containingRoot !== undefined && pathKey(containingRoot) !== pathKey(scope.rootPath)) {
      throw new Error(
        `Параметр ${argumentName} относится к другой папке рабочей области (${containingRoot}), `
        + `чем путь записи (${scope.rootPath}). `
        + `Допустимые корни: ${formatRoots(this.workspaceRoots())}.`
      );
    }
    return resolvedPath;
  }

  private allowedScopes(): readonly McpProjectScope[] {
    if (this.getProjectScopes) {
      return this.getProjectScopes();
    }
    const services: Partial<McpCommandServices> = this.services;
    if (!services.workspaceFolder) {
      return [];
    }
    return [{ rootPath: services.workspaceFolder.uri.fsPath, services: this.services }];
  }

  afterMutation(filePaths: readonly string[], services: McpCommandServices = this.services): void {
    const pending = this.afterMutationAsync(filePaths, services);
    if (pending) {
      void pending.catch((error: unknown) => {
        services.outputChannel.appendLine(`[mcp] Не удалось перечитать конфигурации: ${String(error)}`);
      });
    }
  }

  /**
   * То же, что {@link afterMutation}, но при изменении состава корней
   * возвращает завершение полного перечитывания выгрузки: инструментам,
   * создающим корень, нужно дождаться его до ответа агенту.
   */
  afterMutationAsync(filePaths: readonly string[], services: McpCommandServices = this.services): void | Promise<void> {
    if (filePaths.length === 0) {
      return;
    }
    services.suppressConfigurationReloadForFiles([...filePaths]);
    services.markChangedConfigurationByFiles([...filePaths]);
    if (this.configurationRootsChanged(filePaths, services)) {
      // Состав корней изменился — точечный кэш дерева о новых корнях не знает;
      // перечитываем выгрузку тем же путём, что и onecdev.refresh.
      return Promise.resolve()
        .then(() => services.reloadEntries())
        .then(() => {
          services.refreshActionsView();
        });
    }
    // refreshCacheForFiles сам эмитит onDidChangeTreeData (точечно для изменённых
    // узлов или полным refresh внутри). Дополнительный refresh() дублировал бы
    // работу — десятки тысяч new MetadataNode на больших конфигурациях. Делаем
    // его только если refreshCacheForFiles ничего не обновил (нет совпавших
    // конфигураций — например, файлы вне дерева).
    const refreshed = services.treeProvider.refreshCacheForFiles([...filePaths]);
    if (!refreshed) {
      services.treeProvider.refresh();
    }
    services.refreshActionsView();
  }

  /**
   * Появился/исчез/сменил вид корень выгрузки в штатной раскладке проекта.
   * Сравниваем фактический состав корней на диске с уже загруженным деревом:
   * правка Configuration.xml внутри известного корня полного reloadEntries не требует.
   */
  private configurationRootsChanged(filePaths: readonly string[], services: McpCommandServices): boolean {
    // Часть unit-стендов передаёт усечённый набор сервисов без workspaceFolder.
    const projectRoot = (services as { workspaceFolder?: McpCommandServices['workspaceFolder'] })
      .workspaceFolder?.uri.fsPath;
    if (!projectRoot || !filePaths.some((filePath) => isConfigurationRootXmlPath(projectRoot, filePath))) {
      return false;
    }
    const projectRootKey = pathKey(projectRoot);
    const excludedRoots = this.allowedScopes()
      .filter((scope) => pathKey(scope.rootPath) !== projectRootKey)
      .map((scope) => scope.rootPath);
    const discovered = findConfigurations(projectRoot, { excludedRoots });
    const known = services.treeProvider.getEntries();
    if (discovered.length !== known.length) {
      return true;
    }
    const knownKeys = new Set(known.map((entry) => `${entry.kind}:${pathKey(entry.rootPath)}`));
    return discovered.some((entry) => !knownKeys.has(`${entry.kind}:${pathKey(entry.rootPath)}`));
  }

  /**
   * Единый guarded-шлюз post-mutation (Волна 5b, M8). Гейт по факту успеха
   * мутации: если результат помечен неуспешным (`succeeded === false`),
   * конфигурация НЕ помечается изменённой и дерево НЕ рефрешится — иначе при
   * частичном провале UI зря считал бы конфигурацию грязной. Формы результата,
   * не несущие явного `success` (сервис сигналит провал исключением внутри
   * `wrap`/`wrapAsync`), проходят с `succeeded=true`, а фактический гейт для них
   * даёт пустой список изменённых файлов (см. `afterMutation`).
   */
  afterMutationIfSucceeded(
    changedFiles: readonly string[] | undefined,
    succeeded = true,
    services: McpCommandServices = this.services
  ): void {
    if (!succeeded) {
      return;
    }
    const files = changedFiles ?? [];
    if (files.length === 0) {
      return;
    }
    this.afterMutation([...files], services);
  }
}

function formatRoots(roots: readonly string[]): string {
  return roots.length > 0 ? roots.map((root) => `«${root}»`).join(', ') : 'папки не открыты';
}
