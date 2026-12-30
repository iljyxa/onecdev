import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { Readable } from 'stream';
import { spawn } from 'child_process';
import { Agent, createServer } from 'https';
import type { AddressInfo } from 'net';
import { AdapterInstaller, adapterDownload } from '../../infra/debug/AdapterInstaller';
import { verifiedCache, MAX_ARCHIVE_BYTES } from '../../infra/debug/AdapterArchive';
import {
  adapterEntry,
  adapterRid,
  importedAdapterAsset,
  normalizeAdapterVersion,
  selectAdapterAsset,
  validateAdapterAsset,
  type AdapterAsset,
} from '../../infra/debug/AdapterManifest';
import { parseAdapterRelease } from '../../infra/debug/AdapterRelease';
import { discoverInstalledAdapter, readInstalledAdapter, readInstalledAdapterSync, writeInstalledAdapter } from '../../infra/debug/AdapterState';

interface ZipItem { name: string; data?: string; mode?: number; size?: number; method?: number }

// Минимальный ZIP со stored entries позволяет проверить даже повреждённые или
// дублирующиеся имена, которые обычный архиватор не даст записать.
function zip(items: readonly ZipItem[]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const item of items) {
    const name = Buffer.from(item.name);
    const bytes = Buffer.from(item.data ?? '');
    const size = item.size ?? bytes.length;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(item.method ?? 0, 8);
    header.writeUInt32LE(bytes.length, 18);
    header.writeUInt32LE(size, 22);
    header.writeUInt16LE(name.length, 26);
    local.push(header, name, bytes);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(0x0314, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(item.method ?? 0, 10);
    directory.writeUInt32LE(bytes.length, 20);
    directory.writeUInt32LE(size, 24);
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

const archive = zip([{ name: 'adapter/', mode: 0o40755 }, { name: 'adapter/OnecDebugAdapter', data: 'apphost' }, { name: 'adapter/runtime.dll', data: 'runtime' }]);
const signal = () => new AbortController().signal;
const report = () => undefined;
function asset(bytes: Buffer = archive, version = 'test-1', rid = 'linux-x64', entry = 'adapter/OnecDebugAdapter'): AdapterAsset {
  return { version, rid, url: 'https://example.test/adapter.zip', sha256: createHash('sha256').update(bytes).digest('hex'), entry };
}

suite('Доставка отладчика BSL', () => {
  let root: string;
  setup(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'onecdev-adapter-test-')); });
  teardown(async () => { await fs.rm(root, { force: true, recursive: true }); });

  test('RID и разбор релиза выбирают платформенный архив и его SHA-256', () => {
    const assets = ['linux-x64', 'win-x64', 'osx-x64', 'osx-arm64'].map(rid => asset(archive, 'test-1', rid));
    for (const [platform, arch, rid] of [['linux', 'x64', 'linux-x64'], ['win32', 'x64', 'win-x64'], ['darwin', 'x64', 'osx-x64'], ['darwin', 'arm64', 'osx-arm64']] as const) {
      assert.strictEqual(selectAdapterAsset(platform, arch, assets)?.rid, rid);
    }
    assert.strictEqual(selectAdapterAsset('win32', 'arm64', assets), undefined);
    assert.strictEqual(selectAdapterAsset('freebsd', 'x64', assets), undefined);
    assert.strictEqual(selectAdapterAsset('linux', 'arm64', assets), undefined);
    assert.strictEqual(selectAdapterAsset('linux', 'x64', []), undefined);
    assert.strictEqual(adapterRid('linux', 'x64'), 'linux-x64');
    assert.strictEqual(adapterRid('win32', 'x64'), 'win-x64');
    assert.strictEqual(adapterRid('win32', 'arm64'), undefined);
    assert.strictEqual(adapterEntry('linux-x64'), 'onec-debug-adapter/OnecDebugAdapter');
    assert.strictEqual(adapterEntry('win-x64'), 'onec-debug-adapter/OnecDebugAdapter.exe');
    assert.strictEqual(normalizeAdapterVersion(' v0.4.1 '), '0.4.1');
    assert.strictEqual(normalizeAdapterVersion('release-1'), 'release-1');

    const sha = 'a'.repeat(64);
    const release = {
      tag_name: 'v0.5.0',
      assets: [
        { name: 'onec-debug-adapter-v0.5.0.zip', browser_download_url: 'https://example.test/generic.zip', digest: `sha256:${sha}` },
        { name: 'onec-debug-adapter-linux-x64-v0.5.0.zip', browser_download_url: 'https://example.test/linux.zip', digest: `sha256:${sha.toUpperCase()}` },
      ],
    };
    const linux = parseAdapterRelease(release, 'linux', 'x64');
    assert.deepStrictEqual(linux, {
      version: '0.5.0', rid: 'linux-x64', url: 'https://example.test/linux.zip', sha256: sha,
      entry: 'onec-debug-adapter/OnecDebugAdapter',
    });
    const winRelease = {
      tag_name: 'v0.5.0',
      assets: [{ name: 'onec-debug-adapter-win-x64-v0.5.0.zip', browser_download_url: 'https://example.test/win.zip', digest: `sha256:${sha}` }],
    };
    assert.strictEqual(parseAdapterRelease(winRelease, 'win32', 'x64').entry, 'onec-debug-adapter/OnecDebugAdapter.exe');
    for (const [payload, platform, arch, error] of [
      [null, 'linux', 'x64', /некорректные данные/],
      [{ tag_name: 'v1', assets: null }, 'linux', 'x64', /неполные данные/],
      [{ tag_name: 'v1', assets: [] }, 'linux', 'arm64', /не поддерживается/],
      [{ tag_name: 'v1', assets: [] }, 'linux', 'x64', /нет сборки/],
      [{ tag_name: 'v1', assets: [release.assets[1], release.assets[1]] }, 'linux', 'x64', /несколько сборок/],
      [{ tag_name: 'v1', assets: [{ name: 'onec-debug-adapter-linux-x64-v1.zip' }] }, 'linux', 'x64', /отсутствует URL/],
      [{ tag_name: 'v1', assets: [{ name: 'onec-debug-adapter-linux-x64-v1.zip', browser_download_url: 'https://example.test/a.zip' }] }, 'linux', 'x64', /отсутствует SHA-256/],
      [{ tag_name: 'v1', assets: [{ name: 'onec-debug-adapter-linux-x64-v1.zip', browser_download_url: 'https://example.test/a.zip', digest: 'md5:abc' }] }, 'linux', 'x64', /Некорректный SHA-256/],
      [{ tag_name: '../bad', assets: [{ name: 'onec-debug-adapter-linux-x64-v1.zip', browser_download_url: 'https://example.test/a.zip', digest: `sha256:${sha}` }] }, 'linux', 'x64', /манифест/],
    ] as const) {
      assert.throws(() => parseAdapterRelease(payload, platform, arch), error);
    }
    assert.deepStrictEqual(importedAdapterAsset('win-x64', sha, 'C:\\downloads\\onec-debug-adapter-win-x64-v0.6.0.zip'), {
      version: '0.6.0', rid: 'win-x64', sha256: sha, entry: 'onec-debug-adapter/OnecDebugAdapter.exe',
    });
    assert.strictEqual(importedAdapterAsset('linux-x64', sha, '/tmp/archive.zip').version, `imported-${sha.slice(0, 12)}`);
    assert.strictEqual(importedAdapterAsset('linux-x64', sha, '/tmp/onec-debug-adapter-linux-x64-..zip').version, `imported-${sha.slice(0, 12)}`);

    const noisyRelease = {
      tag_name: 'v0.5.1',
      assets: [
        null, 'bad', [], { name: 42 }, { name: 'other.zip' },
        { name: 'onec-debug-adapter-linux-x64-v0.5.1.tar' },
        release.assets[1],
      ],
    };
    assert.strictEqual(parseAdapterRelease(noisyRelease, 'linux', 'x64').version, '0.5.1');

    assert.throws(() => validateAdapterAsset(null as unknown as AdapterAsset), /манифест/);
    assert.throws(() => validateAdapterAsset([] as unknown as AdapterAsset), /манифест/);
    assert.throws(() => validateAdapterAsset('bad' as unknown as AdapterAsset), /манифест/);
    assert.throws(() => validateAdapterAsset({ ...asset(), url: 42 as unknown as string }), /манифест/);
    assert.throws(() => validateAdapterAsset({ ...asset(), url: 'https://user@example.test/a.zip' }), /манифест/);
  });

  test('win-x64: импорт ZIP с .exe, проверка кэша и офлайн-переиспользование', async () => {
    const windowsArchive = zip([
      { name: 'adapter/', mode: 0o40755 },
      { name: 'adapter/OnecDebugAdapter.exe', data: 'apphost-exe' },
      { name: 'adapter/System.Private.CoreLib.dll', data: 'runtime' },
    ]);
    const winAsset = asset(windowsArchive, 'win-test-1', 'win-x64', 'adapter/OnecDebugAdapter.exe');
    const archiveFile = path.join(root, 'win-x64.zip');
    await fs.writeFile(archiveFile, windowsArchive);
    const cache = path.join(root, 'win-cache');
    const installer = new AdapterInstaller(cache, () => Promise.reject(new Error('Нет сети')));
    const entry = await installer.importArchive(winAsset, archiveFile, signal(), report);
    assert.strictEqual(await fs.readFile(entry, 'utf8'), 'apphost-exe');
    assert.strictEqual(await fs.readFile(path.join(path.dirname(entry), 'System.Private.CoreLib.dll'), 'utf8'), 'runtime');
    assert.strictEqual(await verifiedCache(path.join(cache, 'win-test-1', 'win-x64'), winAsset.sha256, winAsset.entry, signal()), true);
    assert.strictEqual(await new AdapterInstaller(cache, () => Promise.reject(new Error('Нет сети'))).ensure(winAsset, signal(), report), entry);
    const wrong = { ...winAsset, sha256: createHash('sha256').update('other').digest('hex') };
    await assert.rejects(installer.importArchive(wrong, archiveFile, signal(), report), /SHA-256/);
    const noExe = zip([{ name: 'adapter/', mode: 0o40755 }, { name: 'adapter/OnecDebugAdapter', data: 'apphost' }]);
    const noExeFile = path.join(root, 'no-exe.zip');
    await fs.writeFile(noExeFile, noExe);
    const noExeAsset = { ...winAsset, sha256: createHash('sha256').update(noExe).digest('hex') };
    await assert.rejects(installer.importArchive(noExeAsset, noExeFile, signal(), report), /точк/);
    const unsafe = zip([{ name: 'adapter/OnecDebugAdapter.exe', data: 'apphost' }, { name: 'adapter/CON', data: 'x' }]);
    const unsafeFile = path.join(root, 'unsafe.zip');
    await fs.writeFile(unsafeFile, unsafe);
    const unsafeAsset = { ...winAsset, sha256: createHash('sha256').update(unsafe).digest('hex') };
    await assert.rejects(installer.importArchive(unsafeAsset, unsafeFile, signal(), report), /Небезопасный путь/);
  });

  test('opt-in: реальный win-x64 архив соответствует манифесту (ONEC_DEBUG_WIN_ARCHIVE)', async function () {
    const archiveFile = process.env.ONEC_DEBUG_WIN_ARCHIVE;
    if (!archiveFile) { this.skip(); return; }
    const bytes = await fs.readFile(archiveFile);
    const winAsset = importedAdapterAsset('win-x64', createHash('sha256').update(bytes).digest('hex'), archiveFile);
    const cache = path.join(root, 'real-win-cache');
    const installer = new AdapterInstaller(cache, () => Promise.reject(new Error('Нет сети')));
    const entry = await installer.importArchive(winAsset, archiveFile, signal(), report);
    assert.strictEqual(path.basename(entry), 'OnecDebugAdapter.exe');
    assert.ok((await fs.stat(entry)).isFile());
    assert.ok((await fs.stat(path.join(path.dirname(entry), 'System.Private.CoreLib.dll'))).isFile());
    assert.strictEqual(await verifiedCache(path.join(cache, winAsset.version, winAsset.rid), winAsset.sha256, winAsset.entry, signal()), true);
    assert.strictEqual(await new AdapterInstaller(cache, () => Promise.reject(new Error('Нет сети'))).ensure(winAsset, signal(), report), entry);
  });

  test('два параллельных окна скачивают один архив, тёплый кэш работает офлайн', async () => {
    let downloads = 0;
    const transport = () => { downloads++; return Promise.resolve(Readable.from([archive])); };
    const installer = new AdapterInstaller(root, transport);
    const other = new AdapterInstaller(root, transport);
    const [first, second] = await Promise.all([installer.ensure(asset(), signal(), report), other.ensure(asset(), signal(), report)]);
    assert.strictEqual(first, second);
    assert.strictEqual(downloads, 1);
    assert.strictEqual(await fs.readFile(first, 'utf8'), 'apphost');
    if (process.platform !== 'win32') { assert.ok((await fs.stat(first)).mode & 0o100); }
    const offline = new AdapterInstaller(root, () => Promise.reject(new Error('Нет сети')));
    assert.strictEqual(await offline.ensure(asset(), signal(), report), first);
  });

  test('межпроцессная блокировка и восстановление после завершившегося владельца', async () => {
    const version = path.join(root, 'test-1');
    const lock = path.join(version, 'linux-x64.lock');
    const counts = path.join(root, 'downloads.log');
    await fs.mkdir(lock, { recursive: true });
    const departed = spawn(process.execPath, ['-e', ''], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    const pid = departed.pid;
    await new Promise<void>((resolve, reject) => {
      departed.once('exit', () => resolve());
      departed.once('error', reject);
    });
    assert.ok(pid);
    await fs.writeFile(path.join(lock, `${String(pid)}-01234567`), '');
    const code = `
      const { AdapterInstaller } = require(process.argv[1]);
      const { Readable } = require('stream');
      const fs = require('fs/promises');
      const input = JSON.parse(process.argv[2]);
      const installer = new AdapterInstaller(input.root, async () => {
        await fs.appendFile(input.counts, '1');
        return Readable.from([Buffer.from(input.archive, 'base64')]);
      });
      installer.ensure(input.asset, new AbortController().signal, () => {})
        .catch(error => { console.error(error); process.exitCode = 1; });
    `;
    const run = () => new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', code, require.resolve('../../infra/debug/AdapterInstaller'), JSON.stringify({ root, counts, asset: asset(), archive: archive.toString('base64') })], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'ignore', 'pipe'],
      });
      let errors = '';
      child.stderr.on('data', chunk => { errors += String(chunk); });
      child.once('error', reject);
      child.once('exit', code => code === 0 ? resolve() : reject(new Error(errors)));
    });
    await Promise.all([run(), run()]);
    assert.strictEqual(await fs.readFile(counts, 'utf8'), '1');
  });

  test('HTTPS-транспорт следует защищённым редиректам и отклоняет небезопасные', async () => {
    // Сертификат и ключ предназначены исключительно для локального тестового HTTPS.
    const fixture = path.resolve(__dirname, '../../../src/test/fixtures/debug-installer-tls');
    const cert = await fs.readFile(path.join(fixture, 'localhost.crt'));
    const key = await fs.readFile(path.join(fixture, 'localhost.key'));
    const agent = new Agent({ ca: cert });
    const abort = new AbortController();
    const server = createServer({ cert, key }, (request, response) => {
      switch (request.url) {
        case '/redirect': response.writeHead(302, { Location: '/archive' }).end(); break;
        case '/archive': response.end(archive); break;
        case '/downgrade': response.writeHead(302, { Location: 'http://127.0.0.1/' }).end(); break;
        case '/loop': response.writeHead(307, { Location: '/loop' }).end(); break;
        case '/no-location': response.writeHead(302).end(); break;
        case '/abort': abort.abort(); response.end(); break;
        default: response.writeHead(404).end(); break;
      }
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const port = (server.address() as AddressInfo).port;
      const installer = new AdapterInstaller(root, adapterDownload(agent));
      const target = (route: string) => ({ ...asset(archive, `test-${route}`), url: `https://127.0.0.1:${String(port)}/${route}` });
      assert.strictEqual(await fs.readFile(await installer.ensure(target('redirect'), signal(), report), 'utf8'), 'apphost');
      await assert.rejects(installer.ensure(target('downgrade'), signal(), report), /Небезопасный URL/);
      await assert.rejects(installer.ensure(target('loop'), signal(), report), /редиректов/);
      await assert.rejects(installer.ensure(target('no-location'), signal(), report), /HTTP 302/);
      await assert.rejects(installer.ensure(target('missing'), signal(), report), /HTTP 404/);
      await assert.rejects(installer.ensure(target('abort'), abort.signal, report), /abort|отмен/i);
    } finally {
      agent.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test('без URL устанавливается только из импортированного архива', async () => {
    const installer = new AdapterInstaller(root);
    const localAsset = { ...asset(), url: undefined };
    await assert.rejects(installer.ensure(localAsset, signal(), report), /Импортируйте/);
    const cancel = new AbortController();
    cancel.abort();
    await assert.rejects(installer.ensure(localAsset, cancel.signal, report), /отменена/);
  });

  test('повреждённые runtime, исполняемый файл и лишние файлы обнаруживаются', async () => {
    let downloads = 0;
    const installer = new AdapterInstaller(root, () => { downloads++; return Promise.resolve(Readable.from([archive])); });
    const entry = await installer.ensure(asset(), signal(), report);
    await fs.writeFile(path.join(path.dirname(entry), 'runtime.dll'), 'изменён');
    await installer.ensure(asset(), signal(), report);
    assert.strictEqual(await fs.readFile(path.join(path.dirname(entry), 'runtime.dll'), 'utf8'), 'runtime');
    await fs.writeFile(entry, 'изменён');
    await installer.ensure(asset(), signal(), report);
    assert.strictEqual(await fs.readFile(entry, 'utf8'), 'apphost');
    await fs.writeFile(path.join(path.dirname(entry), 'unknown.dll'), 'лишний');
    await installer.ensure(asset(), signal(), report);
    await assert.rejects(fs.stat(path.join(path.dirname(entry), 'unknown.dll')), /ENOENT/);
    assert.strictEqual(downloads, 4);
  });

  test('ручной импорт проверяет тот же SHA-256, не обращаясь к сети', async () => {
    const file = path.join(root, 'external.zip');
    await fs.writeFile(file, archive);
    const installer = new AdapterInstaller(path.join(root, 'cache'), () => Promise.reject(new Error('Нет сети')));
    const entry = await installer.importArchive(asset(), file, signal(), report);
    assert.strictEqual(await installer.ensure(asset(), signal(), report), entry);
    await assert.rejects(installer.importArchive(asset(Buffer.from('other'), 'test-2'), file, signal(), report), /SHA-256/);
    await fs.writeFile(file, 'other');
    await assert.rejects(installer.importArchive(asset(), file, signal(), report), /SHA-256/);
    assert.strictEqual(await fs.readFile(entry, 'utf8'), 'apphost');
  });

  test('неверный хеш, оборванная загрузка, отмена и повторная установка', async () => {
    for (const [stream, error] of [
      [Readable.from([Buffer.from('bad')]), /SHA-256/],
      [Readable.from((function* () { yield archive.subarray(0, 1); throw new Error('обрыв'); })()), /обрыв/],
    ] as const) {
      const installer = new AdapterInstaller(root, () => Promise.resolve(stream));
      await assert.rejects(installer.ensure(asset(), signal(), report), error);
    }
    const cancel = new AbortController();
    const interrupted = new AdapterInstaller(root, () => {
      cancel.abort(); return Promise.resolve(Readable.from([archive]));
    });
    await assert.rejects(interrupted.ensure(asset(), cancel.signal, report), /отмен|abort/i);
    const installer = new AdapterInstaller(root, () => Promise.resolve(Readable.from([archive])));
    const entry = await installer.ensure(asset(), signal(), report);
    assert.strictEqual(await fs.readFile(entry, 'utf8'), 'apphost');
  });

  for (const [name, items] of [
    ['выход из корня', [{ name: '../outside', data: 'x' }]],
    ['абсолютный путь', [{ name: '/outside', data: 'x' }]],
    ['Windows-путь', [{ name: 'C:/outside', data: 'x' }]],
    ['обратная косая черта', [{ name: 'adapter\\outside', data: 'x' }]],
    ['дубликат', [{ name: 'adapter/OnecDebugAdapter', data: 'x' }]],
    ['дубликат регистра', [{ name: 'adapter/ONECDEBUGADAPTER', data: 'x' }]],
    ['символьная ссылка', [{ name: 'adapter/link', data: '../outside', mode: 0o120777 }]],
    ['специальный файл', [{ name: 'adapter/fifo', mode: 0o10644 }]],
    ['файл вместо родительского каталога', [{ name: 'adapter/OnecDebugAdapter/child', data: 'x' }]],
    ['каталог вместо файла', [{ name: 'extra/child', data: 'x' }, { name: 'extra', data: 'x' }]],
    ['неподдерживаемое сжатие', [{ name: 'adapter/unsupported', data: 'x', method: 99 }]],
    ['слишком большой размер распаковки', [{ name: 'adapter/bomb', data: 'x', method: 8, size: 0x30000000 }]],
    ['несогласованный размер', [{ name: 'adapter/huge', data: 'x', size: 0x7fffffff }]],
  ] as const) {
    test(`ZIP отклоняется: ${name}`, async () => {
      const bytes = zip([{ name: 'adapter/OnecDebugAdapter', data: 'apphost' }, ...items]);
      const installer = new AdapterInstaller(root, () => Promise.resolve(Readable.from([bytes])));
      await assert.rejects(installer.ensure(asset(bytes), signal(), report));
      await assert.rejects(fs.stat(path.join(root, 'test-1', 'linux-x64')), /ENOENT/);
    });
  }

  test('нет точки входа, неверный манифест и недоступный каталог', async () => {
    const bytes = zip([{ name: 'runtime.dll', data: 'runtime' }]);
    const installer = new AdapterInstaller(root, () => Promise.resolve(Readable.from([bytes])));
    await assert.rejects(installer.ensure(asset(bytes), signal(), report), /точк|исполняем/);
    for (const invalid of [{ ...asset(), version: '..' }, { ...asset(), rid: '../a' }, { ...asset(), sha256: '' }, { ...asset(), entry: '../a' }, { ...asset(), url: 'http://example.test' }]) {
      await assert.rejects(installer.ensure(invalid, signal(), report), /манифест/i);
    }
    const file = path.join(root, 'file');
    await fs.writeFile(file, 'x');
    await assert.rejects(new AdapterInstaller(file).ensure(asset(), signal(), report));
  });

  test('проверяет границы архива и отвергает неполный кэш', async () => {
    for (const bytes of [Buffer.from('bad ZIP'), zip(Array.from({ length: 10001 }, (_, index) => ({ name: `item-${String(index)}` })))]) {
      await assert.rejects(new AdapterInstaller(root, () => Promise.resolve(Readable.from([bytes]))).ensure(asset(bytes), signal(), report));
    }
    const installer = new AdapterInstaller(root, () => Promise.resolve(Readable.from([archive])));
    const entry = await installer.ensure(asset(), signal(), report);
    const cache = path.join(root, 'test-1', 'linux-x64');
    assert.strictEqual(await verifiedCache(cache, asset().sha256, 'other-entry', signal()), false);
    await fs.writeFile(path.join(cache, 'unexpected'), 'extra');
    assert.strictEqual(await verifiedCache(cache, asset().sha256, asset().entry, signal()), false);
    await fs.unlink(path.join(cache, 'unexpected'));
    if (process.platform !== 'win32') {
      await fs.symlink(entry, path.join(path.dirname(entry), 'alias'));
      assert.strictEqual(await verifiedCache(cache, asset().sha256, asset().entry, signal()), false);
      await fs.unlink(path.join(path.dirname(entry), 'alias'));
    }
    await fs.writeFile(path.join(cache, 'archive.zip'), 'corrupt');
    assert.strictEqual(await verifiedCache(cache, asset().sha256, asset().entry, signal()), false);
    assert.strictEqual(await installer.ensure(asset(), signal(), report), entry);
    if (process.platform !== 'win32') {
      await fs.symlink(cache, path.join(root, 'linked-version'));
      await assert.rejects(installer.ensure(asset(archive, 'linked-version'), signal(), report), /Некорректный каталог/);
    }
    const oversized = Buffer.allocUnsafe(MAX_ARCHIVE_BYTES + 1);
    const large = new AdapterInstaller(root, () => Promise.resolve(Readable.from([oversized])));
    await assert.rejects(large.ensure(asset(archive, 'too-large'), signal(), report), /размер загрузки/);
  });

  test('восстанавливает прежний кэш, если публикация нового не удалась', async () => {
    const installer = new AdapterInstaller(root);
    const publish = installer as unknown as { publish(staging: string, installed: string): Promise<void> };
    const installed = path.join(root, 'installed');
    const staging = path.join(root, 'absent');
    await fs.mkdir(installed);
    await fs.writeFile(path.join(installed, 'marker'), 'old');
    await assert.rejects(publish.publish(staging, installed), /ENOENT/);
    assert.strictEqual(await fs.readFile(path.join(installed, 'marker'), 'utf8'), 'old');
    await assert.rejects(publish.publish(staging, path.join(installed, 'marker', 'child')), /ENOTDIR|ENOENT/);
    await assert.rejects(publish.publish(staging, path.join(root, 'new')), /ENOENT/);
  });

  test('смена закреплённой версии не удаляет файлы прежней сессии', async () => {
    const installer = new AdapterInstaller(root, () => Promise.resolve(Readable.from([archive])));
    const old = await installer.ensure(asset(), signal(), report);
    const updated = await installer.ensure(asset(archive, 'test-2'), signal(), report);
    assert.notStrictEqual(old, updated);
    assert.strictEqual(await fs.readFile(old, 'utf8'), 'apphost');
  });

  test('состояние управляемой установки и обнаружение старого кэша', async () => {
    const stateRoot = path.join(root, 'state');
    const stateZip = zip([{ name: 'onec-debug-adapter/', mode: 0o40755 }, { name: 'onec-debug-adapter/OnecDebugAdapter', data: 'apphost' }]);
    const stateAsset: AdapterAsset = {
      version: '0.4.2', rid: 'linux-x64', url: 'https://example.test/adapter.zip',
      sha256: createHash('sha256').update(stateZip).digest('hex'), entry: 'onec-debug-adapter/OnecDebugAdapter',
    };
    assert.strictEqual(await readInstalledAdapter(stateRoot), undefined);
    assert.strictEqual(readInstalledAdapterSync(stateRoot), undefined);
    const installer = new AdapterInstaller(stateRoot, () => Promise.resolve(Readable.from([stateZip])));
    const entry = await installer.ensure(stateAsset, signal(), report);
    await fs.mkdir(path.join(stateRoot, 'sessions'), { recursive: true });
    await fs.mkdir(path.join(stateRoot, 'broken'), { recursive: true });
    await fs.mkdir(path.join(stateRoot, 'bad!'), { recursive: true });
    assert.deepStrictEqual(await discoverInstalledAdapter(stateRoot, 'linux-x64', signal()), {
      version: '0.4.2', rid: 'linux-x64', sha256: stateAsset.sha256, entry: stateAsset.entry,
    });
    assert.strictEqual(await discoverInstalledAdapter(stateRoot, 'win-x64', signal()), undefined);
    assert.strictEqual(await discoverInstalledAdapter(path.join(root, 'missing'), 'linux-x64', signal()), undefined);
    const cancelled = new AbortController();
    cancelled.abort();
    await assert.rejects(discoverInstalledAdapter(stateRoot, 'linux-x64', cancelled.signal), /отменена/);
    await fs.writeFile(path.join(stateRoot, 'adapter.json'), '{"bad":true}');
    assert.strictEqual(await readInstalledAdapter(stateRoot), undefined);
    await fs.writeFile(path.join(stateRoot, 'adapter.json'), '[]');
    assert.strictEqual(readInstalledAdapterSync(stateRoot), undefined);
    await fs.writeFile(path.join(stateRoot, 'adapter.json'), 'null');
    assert.strictEqual(await readInstalledAdapter(stateRoot), undefined);
    await fs.writeFile(path.join(stateRoot, 'adapter.json'), '123');
    assert.strictEqual(readInstalledAdapterSync(stateRoot), undefined);
    await writeInstalledAdapter(stateRoot, stateAsset);
    assert.deepStrictEqual(await readInstalledAdapter(stateRoot), stateAsset);
    assert.deepStrictEqual(readInstalledAdapterSync(stateRoot), stateAsset);
    assert.strictEqual(await fs.readFile(entry, 'utf8'), 'apphost');
    const brokenRoot = path.join(root, 'broken-state');
    await fs.mkdir(path.join(brokenRoot, 'adapter.json'), { recursive: true });
    await assert.rejects(writeInstalledAdapter(brokenRoot, stateAsset));
    await assert.rejects(writeInstalledAdapter(path.join(root, 'file-state'), { ...stateAsset, version: '..' }), /манифест/);
    const fileAsRoot = path.join(root, 'root-file');
    await fs.writeFile(fileAsRoot, 'x');
    await assert.rejects(writeInstalledAdapter(fileAsRoot, stateAsset));
  });
});
