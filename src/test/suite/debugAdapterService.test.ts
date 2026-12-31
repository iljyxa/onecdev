import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { createHash } from 'crypto';
import { Readable } from 'stream';
import { AdapterInstaller } from '../../infra/debug/AdapterInstaller';
import { ADAPTER_RELEASE_API } from '../../infra/debug/AdapterRelease';
import {
  installedAdapterEntry,
  readInstalledAdapter,
  writeInstalledAdapter,
} from '../../infra/debug/AdapterState';
import { readDownloadText, type AdapterDownload } from '../../infra/debug/AdapterTransport';
import { DebugAdapterService } from '../../ui/debug/DebugAdapterService';

interface ZipItem { name: string; data?: string; mode?: number }

function zip(items: readonly ZipItem[]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const item of items) {
    const name = Buffer.from(item.name);
    const bytes = Buffer.from(item.data ?? '');
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0, 8);
    header.writeUInt32LE(bytes.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(name.length, 26);
    local.push(header, name, bytes);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(0x0314, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(0, 10);
    directory.writeUInt32LE(bytes.length, 20);
    directory.writeUInt32LE(bytes.length, 24);
    directory.writeUInt16LE(name.length, 28);
    directory.writeUInt32LE(((item.mode ?? 0o100644) << 16) >>> 0, 38);
    directory.writeUInt32LE(offset, 42);
    central.push(directory, name);
    offset += header.length + name.length + bytes.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(items.length, 8);
  end.writeUInt16LE(items.length, 10);
  end.writeUInt32LE(central.reduce((total, chunk) => total + chunk.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

function adapterZip(entryName: string, content = 'apphost'): Buffer {
  return zip([
    { name: 'onec-debug-adapter/', mode: 0o40755 },
    { name: `onec-debug-adapter/${entryName}`, data: content },
  ]);
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function releasePayload(tag: string, item: { rid: string; zip: Buffer }): string {
  return JSON.stringify({
    tag_name: tag,
    assets: [{
      name: `onec-debug-adapter-${item.rid}-${tag}.zip`,
      browser_download_url: `https://example.test/${item.rid}-${tag}.zip`,
      digest: `sha256:${sha256(item.zip)}`,
    }],
  });
}

function assetUrl(rid: string, tag: string): string {
  return `https://example.test/${rid}-${tag}.zip`;
}

interface RawRejection { readonly raw: unknown }
type FakeRoute = Buffer | string | Error | RawRejection | undefined;
type FakeRoutes = Record<string, FakeRoute>;

function rawReject(raw: unknown): RawRejection {
  return { raw };
}

function isRawRejection(route: FakeRoute): route is RawRejection {
  return typeof route === 'object' && 'raw' in route;
}

function fakeDownload(routes: FakeRoutes): { download: AdapterDownload; calls: string[] } {
  const calls: string[] = [];
  const download: AdapterDownload = (url) => {
    calls.push(url);
    const route = routes[url];
    if (route === undefined) { return Promise.reject(new Error(`Неожиданный URL: ${url}`)); }
    if (route instanceof Error) { return Promise.reject(route); }
    if (isRawRejection(route)) {
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- проверяем ветку диагностики для не-Error.
      return Promise.reject(route.raw);
    }
    return Promise.resolve(Readable.from([Buffer.isBuffer(route) ? route : Buffer.from(route)]));
  };
  return { download, calls };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) { throw new Error('Условие не выполнено'); }
    await new Promise(resolve => setImmediate(resolve));
  }
}

const signal = (): AbortSignal => new AbortController().signal;
const noopReport = (): void => undefined;
const noNetwork: AdapterDownload = () => Promise.reject(new Error('Нет сети'));

suite('DebugAdapterService: управляемая установка адаптера отладки', () => {
  const originalGetConfiguration = vscode.workspace.getConfiguration;
  const originalInfo = vscode.window.showInformationMessage;
  const originalError = vscode.window.showErrorMessage;
  const originalProgress = vscode.window.withProgress;
  let root: string;
  let storageDir: string;
  let settings: Record<string, unknown>;
  let infoAnswer: string | undefined;
  let infoMessages: string[];
  let errorMessages: string[];
  let progressReports: string[];
  let logs: string[];
  let progressTokenSource: vscode.CancellationTokenSource;
  let progressHook: (() => void) | undefined;

  const outputChannel = { appendLine: (line: string) => { logs.push(line); } } as unknown as vscode.OutputChannel;

  setup(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'onecdev-adapter-service-'));
    storageDir = path.join(root, 'storage');
    settings = {};
    infoAnswer = undefined;
    infoMessages = [];
    errorMessages = [];
    progressReports = [];
    logs = [];
    progressHook = undefined;
    progressTokenSource = new vscode.CancellationTokenSource();
    vscode.workspace.getConfiguration = ((section?: string) => ({
      get: <T>(key: string, defaultValue?: T): T => {
        const full = section ? `${section}.${key}` : key;
        return (Object.prototype.hasOwnProperty.call(settings, full) ? settings[full] : defaultValue) as T;
      },
    })) as typeof vscode.workspace.getConfiguration;
    vscode.window.showInformationMessage = (message: string, ...items: unknown[]) => {
      infoMessages.push(message);
      return Promise.resolve(items.length ? infoAnswer : undefined);
    };
    vscode.window.showErrorMessage = (message: string) => {
      errorMessages.push(message);
      return Promise.resolve(undefined);
    };
    vscode.window.withProgress = ((_options: unknown, task: (
      progress: { report: (value: { message?: string }) => void },
      token: vscode.CancellationToken,
    ) => Thenable<unknown>) => {
      const progress = {
        report: (value: { message?: string }) => {
          if (value.message) { progressReports.push(value.message); }
        },
      };
      progressHook?.();
      return task(progress, progressTokenSource.token);
    }) as typeof vscode.window.withProgress;
  });

  teardown(async () => {
    progressTokenSource.dispose();
    vscode.workspace.getConfiguration = originalGetConfiguration;
    vscode.window.showInformationMessage = originalInfo;
    vscode.window.showErrorMessage = originalError;
    vscode.window.withProgress = originalProgress;
    await fs.rm(root, { recursive: true, force: true });
  });

  function service(platform: NodeJS.Platform, arch: string, download: AdapterDownload, dir = storageDir): DebugAdapterService {
    return new DebugAdapterService({ storageDir: dir, outputChannel, download, platform, arch });
  }

  test('первый запуск ставит последний релиз, повторный использует кэш без сети', async () => {
    const defaults = new DebugAdapterService({ storageDir: path.join(root, 'default-storage'), outputChannel });
    assert.strictEqual(defaults.status().managed, true);
    assert.strictEqual(defaults.status().custom, false);
    const linuxZip = adapterZip('OnecDebugAdapter', 'linux-apphost');
    const linuxRoutes = fakeDownload({
      [ADAPTER_RELEASE_API]: releasePayload('v0.4.1', { rid: 'linux-x64', zip: linuxZip }),
      [assetUrl('linux-x64', 'v0.4.1')]: linuxZip,
    });
    const linux = service('linux', 'x64', linuxRoutes.download);
    assert.deepStrictEqual(linux.status(), {
      available: true, custom: false, managed: true, installedVersion: undefined, offlineImportRequired: false,
    });
    const reports: string[] = [];
    const first = await linux.ensure(signal(), message => reports.push(message));
    const expected = path.join(storageDir, '0.4.1', 'linux-x64', 'program', 'onec-debug-adapter', 'OnecDebugAdapter');
    assert.strictEqual(first, expected);
    assert.strictEqual(await fs.readFile(first, 'utf8'), 'linux-apphost');
    assert.strictEqual(linux.installedVersion, '0.4.1');
    assert.strictEqual(linux.status().installedVersion, '0.4.1');
    assert.ok(reports.some(message => message.includes('Получение сведений о релизе')));
    assert.ok(reports.some(message => message.includes('Загрузка адаптера')));
    assert.deepStrictEqual(linuxRoutes.calls, [ADAPTER_RELEASE_API, assetUrl('linux-x64', 'v0.4.1')]);
    assert.equal(linux.isAutoUpdateEnabled(), true);
    settings['onecdev.debug.autoUpdate'] = false;
    assert.equal(linux.isAutoUpdateEnabled(), false);

    const offlineCalls: string[] = [];
    const offline = service('linux', 'x64', (url) => {
      offlineCalls.push(url);
      return Promise.reject(new Error('Нет сети'));
    });
    assert.strictEqual(await offline.ensure(signal(), noopReport), first);
    assert.deepStrictEqual(offlineCalls, []);

    const winStorage = path.join(root, 'win-storage');
    const winZip = adapterZip('OnecDebugAdapter.exe', 'win-apphost');
    const winRoutes = fakeDownload({
      [ADAPTER_RELEASE_API]: releasePayload('v0.4.1', { rid: 'win-x64', zip: winZip }),
      [assetUrl('win-x64', 'v0.4.1')]: winZip,
    });
    const windows = service('win32', 'x64', winRoutes.download, winStorage);
    const winPath = await windows.ensure(signal(), noopReport);
    assert.strictEqual(winPath, path.join(winStorage, '0.4.1', 'win-x64', 'program', 'onec-debug-adapter', 'OnecDebugAdapter.exe'));
    assert.strictEqual(await fs.readFile(winPath, 'utf8'), 'win-apphost');
  });

  test('неподдерживаемая платформа, сбои сети и повреждённый архив не создают установку', async () => {
    const unsupported = service('linux', 'arm64', fakeDownload({}).download);
    assert.strictEqual(unsupported.status().available, false);
    await assert.rejects(unsupported.ensure(signal(), noopReport), /не поддерживается/);
    await assert.rejects(unsupported.importArchive(path.join(root, 'missing.zip'), signal(), noopReport), /не поддерживается/);
    assert.equal(await unsupported.checkForUpdate(true), false);
    assert.ok(errorMessages.some(message => message.includes('не поддерживается')));

    const network = service('linux', 'x64', noNetwork);
    await assert.rejects(network.ensure(signal(), noopReport), /Нет сети/);
    assert.strictEqual(network.installedVersion, undefined);
    assert.equal(await network.checkForUpdate(false), false);
    assert.ok(logs.some(line => line.includes('Не удалось проверить обновление')));
    const errorsBefore = errorMessages.length;
    assert.equal(await network.checkForUpdate(true), false);
    assert.ok(errorMessages.slice(errorsBefore).some(message => message.includes('Нет сети')));
    const rawNetwork = service('linux', 'x64', fakeDownload({
      [ADAPTER_RELEASE_API]: rawReject('сырой сбой сети'),
    }).download, path.join(root, 'raw-network'));
    assert.equal(await rawNetwork.checkForUpdate(true), false);
    assert.ok(errorMessages.some(message => message.includes('сырой сбой сети')));

    const correctZip = adapterZip('OnecDebugAdapter', 'right');
    const wrongZip = adapterZip('OnecDebugAdapter', 'wrong');
    const corruptRoutes = fakeDownload({
      [ADAPTER_RELEASE_API]: releasePayload('v0.4.1', { rid: 'linux-x64', zip: correctZip }),
      [assetUrl('linux-x64', 'v0.4.1')]: wrongZip,
    });
    const corrupt = service('linux', 'x64', corruptRoutes.download, path.join(root, 'corrupt'));
    await assert.rejects(corrupt.ensure(signal(), noopReport), /SHA-256/);
    assert.strictEqual(corrupt.installedVersion, undefined);

    const missingAssetRoutes = fakeDownload({
      [ADAPTER_RELEASE_API]: JSON.stringify({ tag_name: 'v0.4.1', assets: [] }),
    });
    const missingAsset = service('linux', 'x64', missingAssetRoutes.download, path.join(root, 'missing-asset'));
    await assert.rejects(missingAsset.ensure(signal(), noopReport), /нет сборки/);

    const freshRoutes = fakeDownload({
      [ADAPTER_RELEASE_API]: releasePayload('v0.5.0', { rid: 'linux-x64', zip: correctZip }),
    });
    const fresh = service('linux', 'x64', freshRoutes.download, path.join(root, 'fresh'));
    infoAnswer = 'Пропустить';
    assert.equal(await fresh.checkForUpdate(false), false);
    assert.ok(infoMessages.some(message => message.includes('Доступна новая версия') && message.includes('не установлена')));

    const invalidJson = service('linux', 'x64', fakeDownload({ [ADAPTER_RELEASE_API]: '{bad' }).download, path.join(root, 'bad-json'));
    await assert.rejects(invalidJson.ensure(signal(), noopReport), /некорректный JSON/);
    const oversized = service('linux', 'x64', fakeDownload({
      [ADAPTER_RELEASE_API]: 'x'.repeat(2 * 1024 * 1024 + 1),
    }).download, path.join(root, 'oversized'));
    await assert.rejects(oversized.ensure(signal(), noopReport), /превышает допустимый размер/);
  });

  test('локальный путь имеет приоритет и отключает загрузки и обновления', async () => {
    const executable = path.join(root, 'custom-adapter');
    await fs.writeFile(executable, 'custom');
    settings['onecdev.debug.adapterPath'] = executable;
    let calls = 0;
    const download: AdapterDownload = () => { calls++; return Promise.reject(new Error('Сеть не нужна')); };
    const local = service('linux', 'x64', download);
    assert.deepStrictEqual(local.status(), {
      available: true, custom: true, managed: false, installedVersion: undefined, offlineImportRequired: false,
    });
    assert.strictEqual(await local.ensure(signal(), noopReport), executable);
    assert.equal(await local.checkForUpdate(false), false);
    assert.equal(await local.checkForUpdate(true), false);
    assert.strictEqual(calls, 0);
    assert.ok(infoMessages.some(message => message.includes('onecdev.debug.adapterPath')));

    settings['onecdev.debug.adapterPath'] = '   ';
    assert.strictEqual(local.status().custom, false);
    settings['onecdev.debug.adapterPath'] = 42;
    assert.strictEqual(local.status().custom, false);

    settings['onecdev.debug.adapterPath'] = path.join(root, 'missing-adapter');
    assert.strictEqual(local.status().available, false);
    await assert.rejects(local.ensure(signal(), noopReport), /не найден/);
    settings['onecdev.debug.adapterPath'] = root;
    assert.strictEqual(local.status().available, false);
    await assert.rejects(local.ensure(signal(), noopReport), /не найден/);
  });

  test('офлайн-импорт, обнаружение старого кэша и ошибки импорта', async () => {
    const importedZip = adapterZip('OnecDebugAdapter', 'imported');
    const archiveFile = path.join(root, 'onec-debug-adapter-linux-x64-v0.4.2.zip');
    await fs.writeFile(archiveFile, importedZip);
    const offline = service('linux', 'x64', noNetwork);
    const entry = await offline.importArchive(archiveFile, signal(), noopReport);
    assert.strictEqual(entry, path.join(storageDir, '0.4.2', 'linux-x64', 'program', 'onec-debug-adapter', 'OnecDebugAdapter'));
    assert.strictEqual(await fs.readFile(entry, 'utf8'), 'imported');
    assert.strictEqual(offline.installedVersion, '0.4.2');
    assert.deepStrictEqual(await readInstalledAdapter(storageDir), {
      version: '0.4.2', rid: 'linux-x64', sha256: sha256(importedZip), entry: 'onec-debug-adapter/OnecDebugAdapter',
    });
    assert.strictEqual(await offline.ensure(signal(), noopReport), entry);
    assert.ok(logs.some(line => line.includes('Импортирован адаптер отладки 0.4.2')));

    await assert.rejects(offline.importArchive(path.join(root, 'missing.zip'), signal(), noopReport), /не найден/);
    await assert.rejects(offline.importArchive(root, signal(), noopReport), /не найден/);
    const unsafeFile = path.join(root, 'onec-debug-adapter-linux-x64-v0.9.0.zip');
    await fs.writeFile(unsafeFile, zip([{ name: 'onec-debug-adapter/CON', data: 'x' }]));
    await assert.rejects(offline.importArchive(unsafeFile, signal(), noopReport), /Небезопасный путь/);
    assert.strictEqual(offline.installedVersion, '0.4.2');

    const arbitraryFile = path.join(root, 'renamed.zip');
    await fs.writeFile(arbitraryFile, importedZip);
    const fallbackEntry = await offline.importArchive(arbitraryFile, signal(), noopReport);
    const fallbackVersion = `imported-${sha256(importedZip).slice(0, 12)}`;
    assert.strictEqual(fallbackEntry, path.join(storageDir, fallbackVersion, 'linux-x64', 'program', 'onec-debug-adapter', 'OnecDebugAdapter'));
    assert.strictEqual(offline.installedVersion, fallbackVersion);

    const legacyRoot = path.join(root, 'legacy');
    const legacyZip = adapterZip('OnecDebugAdapter', 'legacy');
    const legacyAsset = {
      version: '0.4.0', rid: 'linux-x64', sha256: sha256(legacyZip), entry: 'onec-debug-adapter/OnecDebugAdapter',
    };
    const installer = new AdapterInstaller(legacyRoot, () => Promise.resolve(Readable.from([legacyZip])));
    const legacyEntry = await installer.ensure({ ...legacyAsset, url: 'https://example.test/legacy.zip' }, signal(), noopReport);
    assert.strictEqual(legacyEntry, installedAdapterEntry(legacyRoot, legacyAsset));
    const legacyService = service('linux', 'x64', noNetwork, legacyRoot);
    assert.strictEqual(await legacyService.ensure(signal(), noopReport), legacyEntry);
    assert.strictEqual(legacyService.installedVersion, '0.4.0');
    assert.ok(logs.some(line => line.includes('Найден установленный адаптер отладки 0.4.0')));

    await fs.writeFile(path.join(legacyRoot, 'adapter.json'), 'broken');
    const corruptState = service('linux', 'x64', noNetwork, legacyRoot);
    assert.strictEqual(corruptState.installedVersion, undefined);
    assert.strictEqual(await corruptState.ensure(signal(), noopReport), legacyEntry);
    assert.strictEqual(corruptState.installedVersion, '0.4.0');

    await writeInstalledAdapter(legacyRoot, {
      version: '0.3.0', rid: 'win-x64', sha256: 'a'.repeat(64), entry: 'onec-debug-adapter/OnecDebugAdapter.exe',
    });
    const otherPlatformState = service('linux', 'x64', noNetwork, legacyRoot);
    assert.strictEqual(otherPlatformState.installedVersion, '0.3.0');
    assert.strictEqual(await otherPlatformState.ensure(signal(), noopReport), legacyEntry);
    assert.strictEqual(otherPlatformState.installedVersion, '0.4.0');
  });

  test('обновление ждёт завершения сеанса, сохраняет версию при сбое и отмене', async () => {
    const v1Zip = adapterZip('OnecDebugAdapter', 'v1');
    const v2Zip = adapterZip('OnecDebugAdapter', 'v2');
    const routes: FakeRoutes = {
      [ADAPTER_RELEASE_API]: releasePayload('v0.4.1', { rid: 'linux-x64', zip: v1Zip }),
      [assetUrl('linux-x64', 'v0.4.1')]: v1Zip,
    };
    const { download, calls } = fakeDownload(routes);
    const adapter = service('linux', 'x64', download);
    const v1Entry = path.join(storageDir, '0.4.1', 'linux-x64', 'program', 'onec-debug-adapter', 'OnecDebugAdapter');
    const v2Entry = path.join(storageDir, '0.5.0', 'linux-x64', 'program', 'onec-debug-adapter', 'OnecDebugAdapter');
    assert.strictEqual(await adapter.ensure(signal(), noopReport), v1Entry);

    assert.equal(await adapter.checkForUpdate(false), false);
    assert.equal(await adapter.checkForUpdate(true), false);
    assert.ok(infoMessages.some(message => message.includes('актуален: 0.4.1')));

    routes[ADAPTER_RELEASE_API] = releasePayload('v0.5.0', { rid: 'linux-x64', zip: v2Zip });
    routes[assetUrl('linux-x64', 'v0.5.0')] = v2Zip;
    infoAnswer = 'Пропустить';
    assert.equal(await adapter.checkForUpdate(false), false);
    assert.ok(infoMessages.some(message => message.includes('Доступна новая версия') && !message.includes('не установлена')));

    infoAnswer = 'Обновить';
    progressReports.length = 0;
    const release = adapter.beginSession();
    const update = adapter.checkForUpdate(false);
    await waitUntil(() => progressReports.some(message => message.includes('Ожидание завершения')));
    assert.strictEqual(adapter.installedVersion, '0.4.1');
    release();
    assert.equal(await update, true);
    assert.strictEqual(adapter.installedVersion, '0.5.0');
    assert.strictEqual(await fs.readFile(v1Entry, 'utf8'), 'v1');
    assert.strictEqual(await fs.readFile(v2Entry, 'utf8'), 'v2');
    assert.ok(logs.some(line => line.includes('Обновлён адаптер отладки до 0.5.0')));
    const releasedTwice = adapter.beginSession();
    releasedTwice();
    releasedTwice();
    const abortedWait = new AbortController();
    abortedWait.abort();
    await assert.rejects(
      (adapter as unknown as { waitForNoActiveSessions(value: AbortSignal): Promise<void> }).waitForNoActiveSessions(abortedWait.signal),
      /отменено/,
    );

    const v3Zip = adapterZip('OnecDebugAdapter', 'v3');
    routes[ADAPTER_RELEASE_API] = releasePayload('v0.6.0', { rid: 'linux-x64', zip: v3Zip });
    routes[assetUrl('linux-x64', 'v0.6.0')] = new Error('Нет сети');
    assert.equal(await adapter.checkForUpdate(false), false);
    assert.strictEqual(adapter.installedVersion, '0.5.0');
    assert.ok(errorMessages.some(message => message.includes('ошибка обновления')));
    assert.strictEqual(await fs.readFile(v2Entry, 'utf8'), 'v2');

    routes[assetUrl('linux-x64', 'v0.6.0')] = adapterZip('OnecDebugAdapter', 'corrupt');
    assert.equal(await adapter.checkForUpdate(true), false);
    assert.strictEqual(adapter.installedVersion, '0.5.0');

    const v4Zip = adapterZip('OnecDebugAdapter', 'v4');
    routes[ADAPTER_RELEASE_API] = releasePayload('v0.7.0', { rid: 'linux-x64', zip: v4Zip });
    routes[assetUrl('linux-x64', 'v0.7.0')] = rawReject('сырой сбой обновления');
    assert.equal(await adapter.checkForUpdate(false), false);
    assert.strictEqual(adapter.installedVersion, '0.5.0');
    assert.ok(errorMessages.some(message => message.includes('сырой сбой обновления')));

    infoAnswer = 'Обновить';
    progressReports.length = 0;
    const cancelSource = new vscode.CancellationTokenSource();
    progressTokenSource = cancelSource;
    const cancelledSession = adapter.beginSession();
    const cancelledUpdate = adapter.checkForUpdate(false);
    await waitUntil(() => progressReports.some(message => message.includes('Ожидание завершения')));
    cancelSource.cancel();
    assert.equal(await cancelledUpdate, false);
    cancelledSession();
    cancelSource.dispose();
    assert.strictEqual(adapter.installedVersion, '0.5.0');

    const offline = service('linux', 'x64', noNetwork);
    assert.strictEqual(await offline.ensure(signal(), noopReport), v2Entry);
    assert.ok(calls.some(url => url === assetUrl('linux-x64', 'v0.4.1')));
  });

  test('чтение ответа API поддерживает отмену, таймаут и строковые чанки', async () => {
    const cancelled = new AbortController();
    cancelled.abort();
    await assert.rejects(
      readDownloadText(() => Promise.resolve(Readable.from([])), 'https://example.test', cancelled.signal, 100, 1000),
      /отменена/,
    );
    const controllable: AdapterDownload = (_url, requestSignal) => {
      const stream = new Readable({ read() { /* stream управляется тестом */ } });
      requestSignal.addEventListener('abort', () => stream.destroy(new Error('прервано')));
      return Promise.resolve(stream);
    };
    const abortController = new AbortController();
    const aborted = readDownloadText(controllable, 'https://example.test', abortController.signal, 100, 1000);
    setImmediate(() => abortController.abort());
    await assert.rejects(aborted, /прервано|отмен/);
    await assert.rejects(
      readDownloadText(controllable, 'https://example.test', signal(), 100, 10),
      /прервано/,
    );
    let read = 0;
    const stringChunks: AdapterDownload = () => Promise.resolve(new Readable({
      read() {
        if (read === 0) { this.push('часть1'); }
        else if (read === 1) { this.push('часть2'); }
        else { this.push(null); }
        read++;
      },
    }));
    assert.strictEqual(await readDownloadText(stringChunks, 'https://example.test', signal(), 100, 1000), 'часть1часть2');
  });
});
