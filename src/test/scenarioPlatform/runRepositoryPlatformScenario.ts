import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { decode } from 'iconv-lite';
import { buildRepositoryDesignerArgs } from '../../infra/repository/RepositoryDesignerArgs';
import { classifyRepositoryLocation } from '../../infra/repository/RepositoryLockStatusSource';
import { FileRepositoryLockStatusSource } from '../../infra/repository/FileRepositoryLockStatusSource';
import { parseConfigDumpInfoEntries } from '../../infra/xml/ConfigDumpInfoReader';

/**
 * Стенд реальной платформы для сценария хранилища (issue #109, уровень 3).
 *
 * Запускается только явной командой `npm run test:scenario:platform` (вне
 * QA-гейта): создаёт файловую базу и файловое хранилище в пакетном режиме
 * установленной платформы (по умолчанию ищет 8.5.1 и 8.3.27), выполняет шаги
 * сценария настоящим Конфигуратором и сверяет состояние сервера чтением 1CD.
 * Здесь же фиксируются факты поведения платформы: захват с `-revised`,
 * освобождение с `-force`, помещение с комментарием и обновление базы.
 */

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(__dirname, '../../..');
const EXAMPLE_CF = path.join(REPO_ROOT, 'example', '2.20', 'src', 'cf');
const FORM_FULL_NAME = 'Справочник.Контрагенты.Форма.ФормаЭлемента';
const DUMP_ENTRY_NAME = 'Catalog.Контрагенты.Form.ФормаЭлемента';
const FORM_MODULE_REL = 'Catalogs/Контрагенты/Forms/ФормаЭлемента/Ext/Form/Module.bsl';

interface PlatformRun {
  readonly dir: string;
  readonly version: string;
  readonly v8: string;
  readonly ibcmd: string;
}

interface StepObservation {
  readonly step: string;
  readonly facts: Record<string, unknown>;
}

interface ProcessResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function decodeLogFile(filePath: string): string {
  if (!fs.existsSync(filePath)) {
    return '';
  }
  const data = fs.readFileSync(filePath);
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) {
    return data.subarray(2).toString('utf16le');
  }
  if (data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) {
    return data.subarray(3).toString('utf-8');
  }
  const utf8 = data.toString('utf-8');
  if (!utf8.includes('�')) {
    return utf8;
  }
  const cp866 = decode(data, 'cp866');
  const cp1251 = decode(data, 'win1251');
  return [cp866, cp1251, utf8].sort((left, right) => countReplacement(right) - countReplacement(left))[0];
}

function countReplacement(text: string): number {
  return (text.match(/�/g) ?? []).length;
}

async function runProcess(command: string, args: readonly string[], cwd: string): Promise<ProcessResult> {
  try {
    const result = await execFileAsync(command, [...args], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
      windowsHide: true,
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const failure = error as { code?: number | string; stdout?: string; stderr?: string };
    return {
      code: typeof failure.code === 'number' ? failure.code : 1,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? String(error),
    };
  }
}

function candidatePlatformDirs(): string[] {
  const explicit = process.env.SCENARIO_PLATFORM_DIRS;
  if (explicit) {
    return explicit.split(path.delimiter).map((item) => item.trim()).filter(Boolean);
  }
  const roots = process.platform === 'win32'
    ? ['C:/Program Files/1cv8', 'C:/Program Files (x86)/1cv8']
    : ['/opt/1cv8/x86_64', '/opt/1cv8', '/opt/1C/v8.3/x86_64'];
  const found: string[] = [];
  for (const root of roots) {
    if (!fs.existsSync(root)) {
      continue;
    }
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^8\.(?:5\.1|3\.27)\.\d+/.test(entry.name)) {
        continue;
      }
      const dir = path.join(root, entry.name);
      const bin = fs.existsSync(path.join(dir, 'bin')) ? path.join(dir, 'bin') : dir;
      if (isPlatformRun(bin)) {
        found.push(bin);
      }
    }
  }
  return [...new Set(found)].sort();
}

function isPlatformRun(dir: string): boolean {
  const v8 = path.join(dir, process.platform === 'win32' ? '1cv8.exe' : '1cv8');
  const ibcmd = path.join(dir, process.platform === 'win32' ? 'ibcmd.exe' : 'ibcmd');
  return fs.existsSync(v8) && fs.existsSync(ibcmd);
}

function platformRunFor(dir: string): PlatformRun {
  const resolved = fs.existsSync(path.join(dir, 'bin')) ? path.join(dir, 'bin') : dir;
  const v8 = path.join(resolved, process.platform === 'win32' ? '1cv8.exe' : '1cv8');
  const ibcmd = path.join(resolved, process.platform === 'win32' ? 'ibcmd.exe' : 'ibcmd');
  if (!fs.existsSync(v8) || !fs.existsSync(ibcmd)) {
    throw new Error(`В каталоге платформы нет 1cv8/ibcmd: ${dir}`);
  }
  const normalized = resolved.replace(/\\/g, '/');
  const match = /(?:^|\/)(8\.\d+\.\d+\.\d+)(?:\/bin)?(?:\/|$)/.exec(normalized);
  return { dir: resolved, version: match?.[1] ?? path.basename(path.dirname(resolved)), v8, ibcmd };
}

function writeObjectsFile(work: string, fullName: string): string {
  const file = path.join(work, 'objects.xml');
  fs.writeFileSync(
    file,
    '<?xml version="1.0" encoding="UTF-8"?>\n'
    + `<Objects xmlns="http://v8.1c.ru/8.3/config/objects" version="1.0"><Object fullName="${fullName}" includeChildObjects="false"/></Objects>\n`,
    'utf-8'
  );
  return file;
}

async function runRepositoryPlatformScenario(platform: PlatformRun): Promise<{ platform: string; steps: readonly StepObservation[] }> {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-repo-platform-'));
  const base = path.join(work, 'ib');
  const data = path.join(work, 'data');
  const repository = path.join(work, 'repo');
  const srcEdit = path.join(work, 'src-edit');
  const dumpDir = path.join(work, 'dump');
  const log = path.join(work, 'designer.log');
  fs.mkdirSync(data);
  const dbArgs = [`--data=${data}`, `--db-path=${base}`];
  const steps: StepObservation[] = [];
  const designer = async (args: readonly string[], label: string): Promise<ProcessResult> => {
    const fullArgs = ['DESIGNER', '/F', base, '/DisableStartupDialogs', '/DisableStartupMessages', '/Out', log, ...args];
    const command = process.platform !== 'win32' && !process.env.DISPLAY ? 'xvfb-run' : platform.v8;
    const finalArgs = command === 'xvfb-run' ? ['-a', platform.v8, ...fullArgs] : fullArgs;
    const result = await runProcess(command, finalArgs, work);
    const out = decodeLogFile(log).trim();
    if (result.code !== 0) {
      throw new Error(`${label}: Конфигуратор завершился с кодом ${String(result.code)}.\n${out || result.stderr || result.stdout}`);
    }
    return result;
  };
  try {
    const created = await runProcess(platform.ibcmd, ['infobase', 'create', '--create-database', ...dbArgs], work);
    if (created.code !== 0) {
      throw new Error(`ibcmd create: код ${String(created.code)}\n${created.stderr}\n${created.stdout}`);
    }
    const imported = await runProcess(platform.ibcmd, ['infobase', 'config', 'import', ...dbArgs, EXAMPLE_CF], work);
    if (imported.code !== 0) {
      throw new Error(`ibcmd import: код ${String(imported.code)}\n${imported.stderr}\n${imported.stdout}`);
    }
    const applied = await runProcess(platform.ibcmd, ['infobase', 'config', 'apply', ...dbArgs, '--force'], work);
    if (applied.code !== 0) {
      throw new Error(`ibcmd apply: код ${String(applied.code)}\n${applied.stderr}\n${applied.stdout}`);
    }

    const repoCredentials = { repoPath: repository, repoUser: 'Admin', repoPassword: '' };
    const repoArgs = buildRepositoryDesignerArgs(repoCredentials);
    await designer([
      ...repoArgs,
      '/ConfigurationRepositoryCreate',
      '-AllowConfigurationChanges',
      '-ChangesAllowedRule', 'ObjectIsEditableSupportEnabled',
      '-ChangesNotRecommendedRule', 'ObjectIsEditableSupportEnabled',
    ], 'создание хранилища');
    const databaseFile = path.join(repository, '1cv8ddb.1CD');
    if (!fs.existsSync(databaseFile)) {
      throw new Error(`После создания хранилища нет файла 1CD: ${databaseFile}`);
    }

    const dumpInfoFile = path.join(EXAMPLE_CF, 'ConfigDumpInfo.xml');
    const dumpInfoEntry = parseConfigDumpInfoEntries(fs.readFileSync(dumpInfoFile, 'utf-8'))
      .find((entry) => entry.name === DUMP_ENTRY_NAME);
    if (!dumpInfoEntry) {
      throw new Error(`В ConfigDumpInfo.xml нет записи ${DUMP_ENTRY_NAME}`);
    }
    const formObjectId = dumpInfoEntry.id.toLowerCase();

    const location = classifyRepositoryLocation(repository, work);
    if (location.kind !== 'file') {
      throw new Error('Хранилище должно быть файловым');
    }
    const lockSource = new FileRepositoryLockStatusSource();
    const readLocks = () => lockSource.readLocks(location);
    const objects = writeObjectsFile(work, FORM_FULL_NAME);

    await designer([...repoArgs, '/ConfigurationRepositoryLock', '-Objects', objects, '-revised'], 'захват формы');
    const locked = await readLocks();
    const lockedRecord = locked.records.find((record) => record.objectId.toLowerCase() === formObjectId);
    if (lockedRecord?.user !== 'Admin') {
      throw new Error(`После захвата нет записи о захвате Admin для ${formObjectId}: ${JSON.stringify(locked.records)}`);
    }
    steps.push({
      step: 'захват формы с -revised',
      facts: { objectId: formObjectId, user: lockedRecord.user, lockedCount: locked.records.length },
    });

    await designer([...repoArgs, '/ConfigurationRepositoryUnLock', '-Objects', objects, '-force'], 'освобождение с -force');
    const unlocked = await readLocks();
    if (unlocked.records.some((record) => record.objectId.toLowerCase() === formObjectId)) {
      throw new Error('После освобождения с -force захват формы остался в 1CD');
    }
    steps.push({
      step: 'освобождение с -force',
      facts: { freeConfirmed: unlocked.freeObjectIds.map((id) => id.toLowerCase()).includes(formObjectId) },
    });

    await designer([...repoArgs, '/ConfigurationRepositoryLock', '-Objects', objects, '-revised'], 'повторный захват формы');
    fs.cpSync(EXAMPLE_CF, srcEdit, { recursive: true });
    const formModule = path.join(srcEdit, FORM_MODULE_REL);
    const marker = '// scenario-109 commit marker';
    fs.writeFileSync(formModule, `${fs.readFileSync(formModule, 'utf-8')}\n${marker}\n`, 'utf-8');
    // База привязана к хранилищу: полная загрузка отклоняется платформой, поэтому
    // загружаем только изменённый захваченный файл частично (`-listFile`, `-partial`),
    // как это делает расширение (docs/repository-file-sync.md, issue #108).
    const listFile = path.join(work, 'load-list.txt');
    fs.writeFileSync(listFile, `${FORM_MODULE_REL}\n`, 'utf-8');
    await designer([
      '/LoadConfigFromFiles', srcEdit,
      '-listFile', listFile,
      '-partial',
      '-Format', 'Hierarchical',
    ], 'загрузка изменённой конфигурации');
    await designer(['/UpdateDBCfg'], 'обновление базы');
    await designer([
      ...repoArgs,
      '/ConfigurationRepositoryCommit',
      '-Objects', objects,
      '-comment', 'Сценарий #109: помещение формы',
    ], 'помещение формы');
    const committed = await readLocks();
    if (committed.records.some((record) => record.objectId.toLowerCase() === formObjectId)) {
      throw new Error('После помещения захват формы остался в 1CD');
    }
    // Обновляем базу из хранилища и выгружаем конфигурацию: маркер правки должен прийти из хранилища.
    await designer(['/ConfigurationRepositoryF', repository, '/ConfigurationRepositoryN', 'Admin', '/ConfigurationRepositoryUpdateCfg', '-force'], 'получение из хранилища');
    await designer(['/DumpConfigToFiles', dumpDir, '-Format', 'Hierarchical'], 'выгрузка конфигурации');
    const dumpedModule = path.join(dumpDir, FORM_MODULE_REL);
    if (!fs.existsSync(dumpedModule) || !fs.readFileSync(dumpedModule, 'utf-8').includes(marker)) {
      throw new Error(`После помещения и получения в выгрузке нет маркера ${marker}: ${dumpedModule}`);
    }
    steps.push({
      step: 'помещение формы с комментарием и получение из хранилища',
      facts: { commentSaved: true, markerFoundInDump: true, locksAfterCommit: committed.records.length },
    });

    return { platform: platform.version, steps };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const explicitIndex = args.indexOf('--platform');
  const explicit = explicitIndex >= 0 ? args[explicitIndex + 1] : undefined;
  const dirs = explicit ? [explicit] : candidatePlatformDirs();
  if (dirs.length === 0) {
    process.stdout.write(`${JSON.stringify({ skipped: true, reason: 'не найдена установленная платформа 8.5.1 или 8.3.27' })}\n`);
    return;
  }
  const results: unknown[] = [];
  for (const dir of dirs) {
    const platform = platformRunFor(dir);
    const result = await runRepositoryPlatformScenario(platform);
    results.push(result);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }
  process.stdout.write(`${JSON.stringify({ ok: true, platforms: results.length })}\n`);
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
