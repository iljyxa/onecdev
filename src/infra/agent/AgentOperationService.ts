import { fileProgress, importPhase, uploadPhase } from '../../domain/ConfigurationProgress';
import type { OperationProgress, ReportProgress } from '../../domain/OperationProgress';
import * as fs from 'fs';
import * as path from 'path';
import {
  buildDumpConfigToFilesCommand,
  buildLoadConfigFromFilesCommand,
  buildUpdateDbCfgCommand,
  getAgentMessageText,
  type AgentMessage,
} from '../../domain/agent';
import {
  buildHashSnapshotAsync,
  buildScopeKey,
  collectCurrentHashes,
  diffHashSnapshots,
  loadHashCache,
  patchHashSnapshot,
  saveHashCache,
} from '../cache/HashCache';
import { collectSelectiveLoadFiles, hashSelectiveLoadFiles, selectLoadChanges } from '../repository/SelectiveLoad';
import { saveMetadataCacheForEntryAsync } from '../cache/MetadataCache';
import { buildAgentDumpSessionId } from './AgentDumpCleanup';
import { AgentWorkspaceService } from './AgentWorkspaceService';
import { collectConfigFilesForLoad, detectPotentialRename } from './ConfigLoadFileCollector';
import {
  collectAllRelativeFiles,
  collectSnapshotProjectFilesAsync,
  mirrorDirectorySnapshotAsync,
  syncSelectedSnapshotFilesAsync,
} from './DirectorySnapshot';
import type {
  AgentCommandHooks,
  DesignerAgentTransport,
  DesignerAgentTransportFactory,
  ResettableDesignerAgentTransportFactory,
} from './AgentTransport';

export interface AgentConfigurationOperationTarget {
  readonly kind: 'cf' | 'cfe';
  readonly name: string;
  readonly rootPath: string;
  readonly extensionName?: string;
}

export interface AgentOperationHooks {
  readonly onImportIncomplete?: (reason: string) => void;
  readonly onProgress?: ReportProgress;
  readonly onMessage?: (message: string) => void;
  readonly onProjectFilesWillChange?: (filePaths: string[]) => void;
  readonly onQuestion?: (message: AgentMessage) => Promise<string | undefined>;
}

/**
 * Что выгрузить из базы во временный каталог: объекты по списку fullName, только
 * `ConfigDumpInfo.xml` (версии объектов для инкрементального сравнения) или всё.
 */
export type ConfigurationDumpRequest =
  | { readonly mode: 'partial'; readonly fullNames: readonly string[] }
  | { readonly mode: 'update-info' }
  | { readonly mode: 'full' };

/** Выгрузка во временный каталог; `dispose()` удаляет каталог. */
export interface ConfigurationDumpHandle {
  readonly dir: string;
  /** Файлы выгрузки относительно `dir`. */
  readonly relativeFiles: string[];
  dispose(): void;
}

export interface AgentOperationResult {
  readonly changedProjectFiles: string[];
  readonly skipped?: boolean;
}

export interface DesignerAgentInfoBaseSession {
  isInfoBaseConnected(): boolean;
  disconnectInfoBase(hooks?: AgentOperationHooks, options?: { readonly force?: boolean }): Promise<boolean>;
  reconnectInfoBase(hooks?: AgentOperationHooks): Promise<void>;
}

/** Счётчик одноразовых выгрузок: два вызова в одну миллисекунду не должны делить каталог. */
let dumpSequence = 0;

export class AgentOperationService {
  private readonly workspaceService: AgentWorkspaceService;
  private connected = false;

  constructor(
    private readonly projectRoot: string,
    private readonly transportFactory: DesignerAgentTransportFactory | ResettableDesignerAgentTransportFactory
  ) {
    this.workspaceService = new AgentWorkspaceService(projectRoot);
  }

  isInfoBaseConnected(): boolean {
    return this.connected;
  }

  async disconnectInfoBase(hooks?: AgentOperationHooks, options?: { readonly force?: boolean }): Promise<boolean> {
    if (!this.connected && options?.force !== true) {
      return false;
    }

    const transport = await this.transportFactory.create('default');
    const commandHooks = this.createCommandHooks(hooks);
    hooks?.onMessage?.('Отключение информационной базы от агента конфигуратора.');
    try {
      await transport.execute('common disconnect-ib', commandHooks);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!isInfoBaseNotConnectedMessage(message)) {
        throw error;
      }
    }
    this.connected = false;
    return true;
  }

  async reconnectInfoBase(hooks?: AgentOperationHooks): Promise<void> {
    const transport = await this.transportFactory.create('default');
    await this.ensureConnected(transport, this.createCommandHooks(hooks));
  }

  async importFromDatabase(target: AgentConfigurationOperationTarget, hooks?: AgentOperationHooks): Promise<AgentOperationResult> {
    return this.runInfoBaseOperation(hooks, async () => {
      const workspace = this.workspaceService.ensureWorkspace(buildSessionKey(target), target);
      const command = buildDumpConfigToFilesCommand(workspace.targetAgentDir, {
        extensionName: target.kind === 'cfe' ? target.extensionName ?? target.name : undefined,
        format: 'hierarchical',
        update: fs.existsSync(path.join(workspace.targetDir, 'ConfigDumpInfo.xml')),
        force: true,
      });

      await this.executeAgentCommand(command, hooks, importPhase(2, 'выгрузка из базы'));
      const copied = fileProgress(hooks?.onProgress, importPhase(3, 'перенос файлов'));
      const changedProjectFiles = await collectSnapshotProjectFilesAsync(workspace.targetDir, target.rootPath);
      hooks?.onProjectFilesWillChange?.(changedProjectFiles);
      // Раньше тут стоял `syncDirectorySnapshot`, который через `rename` переносил
      // workspace в проект и оставлял workspace.targetDir пустым. После этого
      // первая же `load-config-from-files --partial` валилась с пустым UnknownError,
      // потому что в `--dir=workspace/...` не было целостной структуры конфигурации
      // (Configuration.xml, родительских XML для модулей форм и т.п.).
      // Сейчас зеркалим в проект копированием — workspace остаётся полным
      // снимком текущего состояния БД и пригоден для последующих частичных загрузок.
      await mirrorDirectorySnapshotAsync(workspace.targetDir, target.rootPath, copied);
      hooks?.onProjectFilesWillChange?.(changedProjectFiles);
      try {
        await this.refreshCaches(target, hooks);
      } catch (error) {
        const message = `Файлы проекта заменены, обновление кэшей не завершено (${target.name}): ${String(error)}`;
        hooks?.onImportIncomplete?.(message);
        throw new Error(message, { cause: error });
      }
      return { changedProjectFiles };
    });
  }

  /**
   * Выгрузка из базы в одноразовый каталог без изменения проекта: слияние с проектом —
   * забота вызывающей стороны. Каталог отдельный от персистентного зеркала
   * `ensureWorkspace(buildSessionKey(target))`, которое поддерживается для частичных
   * ЗАГРУЗОК: смешивание с ним подсунуло бы в результат весь ранее накопленный снимок.
   */
  async dumpToDirectory(
    target: AgentConfigurationOperationTarget,
    request: ConfigurationDumpRequest,
    hooks?: AgentOperationHooks
  ): Promise<ConfigurationDumpHandle> {
    return this.runInfoBaseOperation(hooks, async () => {
      dumpSequence += 1;
      const sessionId = buildAgentDumpSessionId(buildSessionKey(target), Date.now(), dumpSequence);
      const workspace = this.workspaceService.ensureWorkspace(sessionId, target);
      const listFile = request.mode === 'partial'
        ? this.workspaceService.writeObjectNamesFile(sessionId, request.fullNames)
        : undefined;
      const dispose = (): void => {
        fs.rmSync(workspace.workspaceRoot, { recursive: true, force: true });
        if (listFile) {
          fs.rmSync(listFile, { force: true });
        }
      };
      try {
        await this.executeAgentCommand(
          buildDumpConfigToFilesCommand(workspace.targetAgentDir, {
            // resolveWorkspace уже отверг cfe без extensionName; `?? target.name` — общий для
            // сервиса запасной вариант, здесь недостижимый.
            /* c8 ignore next */
            extensionName: target.kind === 'cfe' ? target.extensionName ?? target.name : undefined,
            format: 'hierarchical',
            listFile: listFile ? this.workspaceService.toAgentPath(listFile) : undefined,
            configDumpInfoOnly: request.mode === 'update-info',
          }),
          hooks,
          { operation: 'Выгрузка из базы', step: 1, steps: 1, phase: 'выгрузка из базы' }
        );
        return { dir: workspace.targetDir, relativeFiles: collectAllRelativeFiles(workspace.targetDir), dispose };
      } catch (error) {
        dispose();
        throw error;
      }
    });
  }

  async loadFullAndUpdate(target: AgentConfigurationOperationTarget, hooks?: AgentOperationHooks): Promise<AgentOperationResult> {
    return this.runInfoBaseOperation(hooks, async () => {
      await this.loadFull(target, hooks);
      return this.updateDatabaseConfigurationConnected(target, hooks);
    });
  }

  async loadChangedAndUpdate(target: AgentConfigurationOperationTarget, hooks?: AgentOperationHooks, selection?: readonly string[]): Promise<AgentOperationResult> {
    return this.runInfoBaseOperation(hooks, async () => {
      const loaded = await this.loadChanged(target, hooks, selection);
      if (loaded.skipped) {
        hooks?.onMessage?.('изменений для загрузки нет');
        return loaded;
      }
      await this.updateDatabaseConfigurationConnected(target, hooks);
      return loaded;
    });
  }

  async updateDatabaseConfiguration(target: AgentConfigurationOperationTarget, hooks?: AgentOperationHooks): Promise<AgentOperationResult> {
    return this.runInfoBaseOperation(hooks, () => this.updateDatabaseConfigurationConnected(target, hooks));
  }

  private async updateDatabaseConfigurationConnected(target: AgentConfigurationOperationTarget, hooks?: AgentOperationHooks): Promise<AgentOperationResult> {
    hooks?.onMessage?.('Обновление конфигурации базы данных.');
    await this.executeAgentCommand(
      buildUpdateDbCfgCommand({ extensionName: target.kind === 'cfe' ? target.extensionName ?? target.name : undefined }),
      hooks,
      uploadPhase(4, 'применение изменений в базе')
    );
    return { changedProjectFiles: [] };
  }

  private async loadFull(target: AgentConfigurationOperationTarget, hooks?: AgentOperationHooks): Promise<AgentOperationResult> {
    const workspace = this.workspaceService.ensureWorkspace(buildSessionKey(target), target);
    hooks?.onMessage?.('Подготовка файлов для полной загрузки.');
    await mirrorDirectorySnapshotAsync(target.rootPath, workspace.targetDir,
      fileProgress(hooks?.onProgress, uploadPhase(2, 'подготовка полной загрузки')));
    hooks?.onMessage?.('Полная загрузка конфигурации из файлов.');
    await this.executeAgentCommand(
      buildLoadConfigFromFilesCommand(workspace.targetAgentDir, {
        extensionName: target.kind === 'cfe' ? target.extensionName ?? target.name : undefined,
        format: 'hierarchical',
        updateConfigDumpInfo: true,
      }),
      hooks,
      uploadPhase(3, 'полная загрузка')
    );
    await this.refreshHashCache(target, hooks);
    return { changedProjectFiles: [] };
  }

  private async loadChanged(target: AgentConfigurationOperationTarget, hooks?: AgentOperationHooks, selection?: readonly string[]): Promise<AgentOperationResult> {
    if (!fs.existsSync(target.rootPath)) {
      throw new Error(`Каталог исходников не найден: ${target.rootPath}`);
    }

    const extensionName = target.kind === 'cfe' ? target.extensionName ?? target.name : '';
    const commandExtensionName = target.kind === 'cfe' ? extensionName : undefined;
    const scopeKey = buildScopeKey(target.kind, target.rootPath, extensionName);
    const previousSnapshot = loadHashCache(this.projectRoot, scopeKey);
    const currentSnapshot = await buildHashSnapshotAsync(scopeKey, target.rootPath,
      fileProgress(hooks?.onProgress, uploadPhase(1, 'поиск изменений')));
    const diff = diffHashSnapshots(previousSnapshot, currentSnapshot);
    if (selection && (previousSnapshot.initializedLocally || !Object.keys(previousSnapshot.files).length)) {
      throw new Error('Для выборочной загрузки необходим хеш-кэш базы.');
    }
    const changedFiles = selection
      ? selectLoadChanges({ configRoot: target.rootPath, configKind: target.kind, extensionName, displayName: target.name }, diff, selection)
      : [...diff.added, ...diff.modified];
    const deletedFiles = selection ? [] : diff.deleted;

    if (changedFiles.length === 0 && deletedFiles.length === 0) {
      return { changedProjectFiles: [], skipped: true };
    }

    if (Object.keys(previousSnapshot.files).length === 0) {
      hooks?.onMessage?.('Кэш изменений не найден, выполняется полная загрузка.');
      return this.loadFull(target, hooks);
    }

    if (deletedFiles.length > 0) {
      hooks?.onMessage?.('Обнаружено удаление файлов, выполняется полная загрузка.');
      return this.loadFull(target, hooks);
    }

    const forceFullLoad = detectPotentialRename(previousSnapshot.files, currentSnapshot.files, diff.added, deletedFiles);
    if (forceFullLoad) {
      hooks?.onMessage?.('Обнаружено переименование объектов, выполняется полная загрузка.');
      return this.loadFull(target, hooks);
    }

    const prepared = fileProgress(hooks?.onProgress, uploadPhase(2, 'подготовка частичной загрузки'));
    const filesForLoad = selection
      ? collectSelectiveLoadFiles(target.rootPath, changedFiles, diff)
      : collectConfigFilesForLoad(target.rootPath, changedFiles, false);
    if (filesForLoad.length === 0) {
      return { changedProjectFiles: [], skipped: true };
    }

    const workspace = this.workspaceService.ensureWorkspace(buildSessionKey(target), target);
    hooks?.onMessage?.(`Подготовка частичной загрузки: ${String(filesForLoad.length)} файл(ов).`);
    // Конфигуратору на `load-config-from-files --partial` нужен целостный каркас
    // выгрузки в `--dir`: Configuration.xml, родительские XML для модулей форм и т.д.
    // Если workspace пуст (например, проект только что заведён или каталог был очищен),
    // зеркалим проект целиком. Иначе агент валится в пустой UnknownError, не имея
    // контекста для частичной загрузки.
    if (!fs.existsSync(path.join(workspace.targetDir, 'Configuration.xml'))) {
      await mirrorDirectorySnapshotAsync(target.rootPath, workspace.targetDir,
        fileProgress(hooks?.onProgress, uploadPhase(2, 'подготовка рабочей копии')));
    }
    await syncSelectedSnapshotFilesAsync(target.rootPath, workspace.targetDir, filesForLoad, prepared);
    const selectedHashes = selection
      ? hashSelectiveLoadFiles(workspace.targetDir, changedFiles, filesForLoad, previousSnapshot.files)
      : undefined;
    if (selectedHashes && Object.keys(selectedHashes).length === 0) {
      return { changedProjectFiles: [], skipped: true };
    }
    const operationId = `${buildSessionKey(target)}-${String(Date.now())}`;
    const listFile = this.workspaceService.writeListFile(operationId, filesForLoad);
    const agentListFile = this.workspaceService.toAgentPath(listFile);

    hooks?.onMessage?.('Частичная загрузка изменённых файлов.');
    // ConfigDumpInfo.xml для расширения/конфигурации поддерживается на стороне `loadFull`.
    // На частичной загрузке передавать `--update-config-dump-info` нельзя:
    // конфигуратор перезаписывает файл «срезом» только из переданного списка и при
    // повторных частичных загрузках уходит во внутреннее `UnknownError` с пустым телом.
    await this.executeAgentCommand(
      buildLoadConfigFromFilesCommand(workspace.targetAgentDir, {
        extensionName: commandExtensionName,
        format: 'hierarchical',
        listFile: agentListFile,
        partial: true,
        noCheck: true,
      }),
      hooks,
      uploadPhase(3, 'частичная загрузка')
    );

    const changedHashes = selectedHashes ?? collectCurrentHashes(target.rootPath, changedFiles);
    saveHashCache(this.projectRoot, patchHashSnapshot(previousSnapshot, changedHashes, deletedFiles));
    return { changedProjectFiles: [] };
  }

  private async refreshCaches(target: AgentConfigurationOperationTarget, hooks?: AgentOperationHooks): Promise<void> {
    const scopeKey = await this.refreshHashCache(target, hooks, importPhase(4, 'расчёт хешей'));
    hooks?.onProgress?.(importPhase(4, 'построение кэша метаданных'));
    await saveMetadataCacheForEntryAsync(this.projectRoot, scopeKey, { kind: target.kind, rootPath: target.rootPath });
  }

  private async refreshHashCache(
    target: AgentConfigurationOperationTarget, hooks?: AgentOperationHooks, event = uploadPhase(3, 'расчёт хешей')
  ): Promise<string> {
    const extensionName = target.kind === 'cfe' ? target.extensionName ?? target.name : '';
    const scopeKey = buildScopeKey(target.kind, target.rootPath, extensionName);
    const snapshot = await buildHashSnapshotAsync(scopeKey, target.rootPath, fileProgress(hooks?.onProgress, event));
    saveHashCache(this.projectRoot, snapshot);
    return scopeKey;
  }

  private async executeAgentCommand(
    command: string, hooks: AgentOperationHooks | undefined, phase: OperationProgress
  ): Promise<void> {
    const transport = await this.transportFactory.create('default');
    await this.ensureConnected(transport, this.createCommandHooks(hooks));
    hooks?.onProgress?.(phase);
    const commandHooks = this.createCommandHooks(hooks);
    // Прогресс подключения и отключения не относится к команде Конфигуратора.
    let active = true;
    try {
      await transport.execute(command, {
        ...commandHooks,
        onMessage: message => {
          if (active && message.type === 'progress') {
            const percent = (message.body as { percent?: unknown } | undefined)?.percent;
            if (typeof percent === 'number') { hooks?.onProgress?.({ ...phase, percent: Math.round(percent) }); }
          }
          commandHooks.onMessage?.(message);
        },
      });
    } finally {
      active = false;
    }
  }

  private async runInfoBaseOperation<T>(hooks: AgentOperationHooks | undefined, operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      try {
        await this.disconnectInfoBase(hooks);
      } catch (disconnectError) {
        const message = disconnectError instanceof Error ? disconnectError.message : String(disconnectError);
        hooks?.onMessage?.(`Не удалось отключить информационную базу после ошибки операции: ${message}`);
      }
      throw error;
    } finally {
      if (this.connected) {
        await this.disconnectInfoBase(hooks);
      }
      await this.resetAgentSession(hooks);
    }
  }

  private async resetAgentSession(hooks?: AgentOperationHooks): Promise<void> {
    if (!isResettableTransportFactory(this.transportFactory)) {
      return;
    }
    try {
      await this.transportFactory.reset('default');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      hooks?.onMessage?.(`Не удалось сбросить SSH-сессию агента: ${message}`);
    }
  }

  private createCommandHooks(hooks?: AgentOperationHooks): AgentCommandHooks {
    return {
      onQuestion: hooks?.onQuestion,
      onMessage: (message) => {
        const text = getAgentMessageText(message);
        if (text) {
          hooks?.onMessage?.(text);
        }
      },
    };
  }

  private async ensureConnected(transport: DesignerAgentTransport, commandHooks: AgentCommandHooks): Promise<void> {
    if (!this.connected) {
      try {
        commandHooks.onMessage?.({ type: 'log', message: 'Подключение информационной базы к агенту конфигуратора.' });
        await transport.execute('common connect-ib', commandHooks);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!isInfoBaseAlreadyConnectedMessage(message)) {
          throw error;
        }
      }
      this.connected = true;
    }
  }
}

function buildSessionKey(target: AgentConfigurationOperationTarget): string {
  return target.kind === 'cf' ? 'cf' : `cfe-${target.extensionName ?? target.name}`;
}

function normalizeAgentErrorMessage(message: string): string {
  return message.replace(/\s+/g, ' ').trim().toLowerCase();
}

function isResettableTransportFactory(
  factory: DesignerAgentTransportFactory | ResettableDesignerAgentTransportFactory
): factory is ResettableDesignerAgentTransportFactory {
  return typeof (factory as Partial<ResettableDesignerAgentTransportFactory>).reset === 'function';
}

export function isInfoBaseAlreadyConnectedMessage(message: string): boolean {
  const normalized = normalizeAgentErrorMessage(message);
  return /designeralreadyconnectedtoinfobase/i.test(message) ||
    normalized.includes('already connected') ||
    normalized.includes('уже установлено') ||
    /соединение.*информационн.*баз.*уже.*установлен/.test(normalized) ||
    /подключ.*уже.*установлен/.test(normalized);
}

function isInfoBaseNotConnectedMessage(message: string): boolean {
  const normalized = normalizeAgentErrorMessage(message);
  return normalized.includes('not connected') ||
    normalized.includes('не подключ') ||
    normalized.includes('не установлено') ||
    /соединение.*информационн.*баз.*не.*установлен/.test(normalized);
}
