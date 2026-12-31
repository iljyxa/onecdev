import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import { statSync } from 'fs';
import { fileHash } from '../../infra/debug/AdapterArchive';
import { importedAdapterAsset, adapterRid, type AdapterAsset } from '../../infra/debug/AdapterManifest';
import { fetchLatestAdapterAsset } from '../../infra/debug/AdapterRelease';
import {
  discoverInstalledAdapter,
  installedAdapterEntry,
  readInstalledAdapter,
  readInstalledAdapterSync,
  writeInstalledAdapter,
} from '../../infra/debug/AdapterState';
import { adapterDownload, type AdapterDownload } from '../../infra/debug/AdapterTransport';
import { AdapterInstaller } from '../../infra/debug/AdapterInstaller';

export interface DebugAdapterStatus {
  readonly available: boolean;
  readonly custom: boolean;
  readonly managed: boolean;
  readonly installedVersion: string | undefined;
  readonly offlineImportRequired: boolean;
}

export interface DebugAdapterServiceOptions {
  readonly storageDir: string;
  readonly outputChannel: vscode.OutputChannel;
  readonly download?: AdapterDownload;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
}

/**
 * Единое управление адаптером отладки для VS Code и MCP: локальный путь
 * пользователя, управляемый кэш с автоустановкой/обновлением и офлайн-импорт.
 */
export class DebugAdapterService {
  private readonly root: string;
  private readonly outputChannel: vscode.OutputChannel;
  private readonly download: AdapterDownload;
  private readonly installer: AdapterInstaller;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly activeSessions = new Set<symbol>();
  private readonly idleWaiters = new Set<() => void>();

  constructor(options: DebugAdapterServiceOptions) {
    this.root = options.storageDir;
    this.outputChannel = options.outputChannel;
    this.download = options.download ?? adapterDownload();
    this.installer = new AdapterInstaller(this.root, this.download);
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
  }

  /** Версия управляемой установки из сохранённого состояния. */
  get installedVersion(): string | undefined {
    return readInstalledAdapterSync(this.root)?.version;
  }

  /** Доступность адаптера без сети и без побочных эффектов. */
  status(): DebugAdapterStatus {
    const custom = this.configuredPath();
    if (custom) {
      let available: boolean;
      try {
        available = statSync(custom).isFile();
      } catch {
        available = false;
      }
      return { available, custom: true, managed: false, installedVersion: undefined, offlineImportRequired: false };
    }
    return {
      available: adapterRid(this.platform, this.arch) !== undefined,
      custom: false,
      managed: true,
      installedVersion: this.installedVersion,
      offlineImportRequired: false,
    };
  }

  isAutoUpdateEnabled(): boolean {
    return vscode.workspace.getConfiguration('onecdev.debug').get<boolean>('autoUpdate', true);
  }

  /** Учитывает активный сеанс отладки, чтобы обновление не подменяло адаптер во время работы. */
  beginSession(): () => void {
    const token = Symbol('debug-adapter-session');
    this.activeSessions.add(token);
    let released = false;
    return () => {
      if (released) { return; }
      released = true;
      this.activeSessions.delete(token);
      if (this.activeSessions.size === 0) {
        for (const notify of [...this.idleWaiters]) { notify(); }
      }
    };
  }

  /** Возвращает исполняемый файл адаптера, при первом запуске устанавливая последний релиз. */
  async ensure(signal: AbortSignal, report: (message: string) => void): Promise<string> {
    const custom = this.configuredPath();
    if (custom) { return this.ensureCustom(custom); }
    const rid = this.requireRid();
    const recorded = await readInstalledAdapter(this.root);
    if (recorded?.rid === rid) {
      return this.installer.ensure(recorded, signal, report);
    }
    const discovered = await discoverInstalledAdapter(this.root, rid, signal);
    if (discovered) {
      await writeInstalledAdapter(this.root, discovered);
      this.outputChannel.appendLine(`[debug] Найден установленный адаптер отладки ${discovered.version} (${discovered.rid})`);
      return installedAdapterEntry(this.root, discovered);
    }
    report('Получение сведений о релизе адаптера отладки');
    const latest = await fetchLatestAdapterAsset(this.platform, this.arch, this.download, signal);
    const executable = await this.installer.ensure(latest, signal, report);
    await writeInstalledAdapter(this.root, latest);
    this.outputChannel.appendLine(`[debug] Установлен адаптер отладки ${latest.version} (${latest.rid})`);
    return executable;
  }

  /** Импорт заранее скачанного архива без обращения к сети. */
  async importArchive(archive: string, signal: AbortSignal, report: (message: string) => void): Promise<string> {
    const rid = this.requireRid();
    let stat;
    try {
      stat = await fs.stat(archive);
    } catch {
      throw new Error('Архив адаптера отладки не найден');
    }
    if (!stat.isFile()) { throw new Error('Архив адаптера отладки не найден'); }
    const sha256 = await fileHash(archive, signal);
    const asset = importedAdapterAsset(rid, sha256, archive);
    const executable = await this.installer.importArchive(asset, archive, signal, report);
    await writeInstalledAdapter(this.root, asset);
    this.outputChannel.appendLine(`[debug] Импортирован адаптер отладки ${asset.version} (${asset.rid})`);
    return executable;
  }

  /**
   * Проверяет последний релиз и предлагает установить его. Автоматическая
   * проверка пишет только в журнал при ошибках, ручная команда показывает причину.
   */
  async checkForUpdate(manual = false): Promise<boolean> {
    const custom = this.configuredPath();
    if (custom) {
      this.outputChannel.appendLine(`[debug] Используется локальный адаптер отладки: ${custom}; обновление не выполняется`);
      if (manual) {
        void vscode.window.showInformationMessage('Используется локальный адаптер отладки из настройки onecdev.debug.adapterPath; обновление не выполняется');
      }
      return false;
    }
    let latest: AdapterAsset;
    try {
      this.requireRid();
      latest = await fetchLatestAdapterAsset(this.platform, this.arch, this.download, new AbortController().signal);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.outputChannel.appendLine(`[debug] Не удалось проверить обновление адаптера отладки: ${message}`);
      if (manual) { void vscode.window.showErrorMessage(`Адаптер отладки: ${message}`); }
      return false;
    }
    const installed = this.installedVersion;
    if (installed === latest.version) {
      this.outputChannel.appendLine(`[debug] Версия адаптера отладки ${installed} актуальна`);
      if (manual) { void vscode.window.showInformationMessage(`Адаптер отладки актуален: ${latest.version}`); }
      return false;
    }
    const action = await vscode.window.showInformationMessage(
      `Доступна новая версия адаптера отладки: ${latest.version} (текущая: ${installed ?? 'не установлена'})`,
      'Обновить',
      'Пропустить',
    );
    if (action !== 'Обновить') { return false; }
    return this.installUpdate(latest);
  }

  private async installUpdate(latest: AdapterAsset): Promise<boolean> {
    const abort = new AbortController();
    try {
      return await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Адаптер отладки ${latest.version}`, cancellable: true },
        async (progress, token) => {
          const subscription = token.onCancellationRequested(() => abort.abort());
          try {
            if (this.activeSessions.size > 0) {
              progress.report({ message: 'Ожидание завершения активных сеансов отладки' });
            }
            await this.waitForNoActiveSessions(abort.signal);
            await this.installer.ensure(latest, abort.signal, message => progress.report({ message }));
            await writeInstalledAdapter(this.root, latest);
            this.outputChannel.appendLine(`[debug] Обновлён адаптер отладки до ${latest.version}`);
            return true;
          } finally {
            subscription.dispose();
          }
        },
      );
    } catch (error) {
      if (abort.signal.aborted) { return false; }
      const message = error instanceof Error ? error.message : String(error);
      this.outputChannel.appendLine(`[debug] Не удалось обновить адаптер отладки: ${message}`);
      void vscode.window.showErrorMessage(`Адаптер отладки: ошибка обновления: ${message}`);
      return false;
    }
  }

  private waitForNoActiveSessions(signal: AbortSignal): Promise<void> {
    if (signal.aborted) { return Promise.reject(new Error('Обновление адаптера отменено')); }
    if (this.activeSessions.size === 0) { return Promise.resolve(); }
    return new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        signal.removeEventListener('abort', onAbort);
        this.idleWaiters.delete(onIdle);
      };
      const onAbort = (): void => {
        cleanup();
        reject(new Error('Обновление адаптера отменено'));
      };
      const onIdle = (): void => {
        cleanup();
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.idleWaiters.add(onIdle);
    });
  }

  private configuredPath(): string | undefined {
    const raw = vscode.workspace.getConfiguration('onecdev.debug').get<string | undefined>('adapterPath');
    if (typeof raw !== 'string') { return undefined; }
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  private async ensureCustom(custom: string): Promise<string> {
    try {
      if (!(await fs.stat(custom)).isFile()) { throw new Error(); }
    } catch {
      throw new Error(`Указанный файл адаптера отладки не найден: ${custom}`);
    }
    return custom;
  }

  private requireRid(): string {
    const rid = adapterRid(this.platform, this.arch);
    if (!rid) {
      throw new Error(`Сборка адаптера отладки для ${this.platform}-${this.arch} не поддерживается`);
    }
    return rid;
  }
}
