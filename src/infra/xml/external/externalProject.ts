import { validateXml } from '../XmlUtils';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  type CancellationLike,
  type ProcessRunOptions,
  type ProcessRunResult,
  resolveV8ExecutablePath,
  runProcessWithOnecParamFile,
} from '../../process';
import { readProjectPlatformHint } from '../../environment/ProjectEnvironmentService';
import { validateName } from './externalObjectShared';
import { runValidation } from './externalObjectValidation';

export interface ProjectExternalObject {
  kind: 'epf' | 'erf';
  name: string;
  xml: string;
  files: { label: string; file: string }[];
}

async function entries(dir: string) {
  try {
    if (!(await fs.lstat(dir)).isDirectory()) {throw new Error(`Ожидался каталог без ссылок: ${dir}`);}
    return await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {return [];}
    throw error;
  }
}

async function sourceFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await entries(dir)) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await sourceFiles(file));
    } else if (entry.isFile()) {
      files.push(file);
    } else {
      throw new Error(`Недопустимый файл или ссылка: ${file}`);
    }
  }
  return files;
}

export async function discoverExternalObjects(root: string): Promise<ProjectExternalObject[]> {
  const result: ProjectExternalObject[] = [];
  const src = path.join(root, 'src');
  if (!(await fs.lstat(src).catch(() => undefined))?.isDirectory()) {return result;}
  for (const kind of ['epf', 'erf'] as const) {
    const base = path.join(root, 'src', kind);
    for (const entry of await entries(base)) {
      const name = entry.name;
      const dir = path.join(base, name);
      const xml = path.join(dir, name + '.xml');
      if (!entry.isDirectory() || !(await fs.lstat(xml).catch(() => undefined))?.isFile()) {continue;}
      // Ошибка чтения одного комплекта не должна скрывать остальные объекты проекта.
      const source = path.join(dir, name);
      const paths = await sourceFiles(source).catch(() => undefined);
      if (paths) {
        const files = paths.map(file => ({ label: path.relative(source, file), file }));
        result.push({ kind, name, xml, files });
      }
    }
  }
  return result;
}

export function conversionSteps(tmp: string, binary: string, xml: string): string[][] {
  const db = path.join(tmp, 'db');
  return [
    ['CREATEINFOBASE', `File="${db}";`],
    ['DESIGNER', '/F', db, '/DumpExternalDataProcessorOrReportToFiles', xml, binary],
  ];
}

async function convert(tmp: string, binary: string, xml: string, token: CancellationLike | undefined, platform: string) {
  const command = resolveV8ExecutablePath(platform);
  const log = path.join(tmp, 'platform.log');
  await runConversionSteps(command, conversionSteps(tmp, binary, xml), log, token);
}

export async function runConversionSteps(
  command: string,
  steps: string[][],
  log: string,
  token?: CancellationLike,
  runStep: (options: ProcessRunOptions) => Promise<ProcessRunResult> = runProcessWithOnecParamFile
) {
  for (const step of steps) {
    const result = await runStep({
      command, args: [...step, '/DisableStartupDialogs', '/Out', log],
      cancellationToken: token, timeoutMs: 300000,
    });
    if (result.canceled) {return;}
    if (result.exitCode !== 0 || result.timedOut) {
      const detail = await fs.readFile(log, 'utf8').catch(() => result.lastStderr);
      throw new Error(`Ошибка Конфигуратора (${step[0]}): ${detail}`);
    }
  }
}

async function ensureDirectory(dir: string) {
  await fs.mkdir(dir).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {throw error;}
  });
  if (!(await fs.lstat(dir)).isDirectory()) {throw new Error(`Ожидался каталог без ссылок: ${dir}`);}
}

export async function importExternalObject(root: string, input: string, token?: CancellationLike, platform?: string): Promise<string | undefined> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'onecdev-external-'));
  try {
    const ext = path.extname(input);
    if (!/^\.(xml|epf|erf)$/i.test(ext)) {throw new Error('Выберите EPF, ERF или XML');}
    let xml = input;
    if (/^\.(epf|erf)$/i.test(ext)) {
      xml = path.join(tmp, 'source.xml');
      await convert(tmp, input, xml, token, platform ?? readProjectPlatformHint(root));
    }
    if (token?.isCancellationRequested) {return undefined;}
    if (validateXml(await fs.readFile(xml, 'utf8')) !== true) {throw new Error('Некорректный XML');}
    const { type, name } = runValidation({ objectPath: xml, maxErrors: 1 });
    if (type === 'unknown') {throw new Error('Выберите XML внешней обработки или отчёта');}
    validateName(name);
    const kind = type === 'ExternalReport' ? 'erf' : 'epf';
    const stage = path.join(tmp, 'stage');
    await fs.mkdir(stage);
    const descriptor = path.join(stage, name + '.xml');
    await fs.copyFile(xml, descriptor);
    const source = xml.slice(0, -path.extname(xml).length);
    for (const file of await sourceFiles(source)) {
      const target = path.join(stage, name, path.relative(source, file));
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.copyFile(file, target);
    }
    const validation = runValidation({ objectPath: descriptor });
    if (validation.errors) {throw new Error(validation.lines.join('\n'));}
    const src = path.join(root, 'src');
    const base = path.join(src, kind);
    await ensureDirectory(src);
    await ensureDirectory(base);
    // Единое имя резерва для всех вариантов регистра, в том числе в разных окнах VS Code.
    const key = name.toLowerCase();
    const reservation = path.join(base, `.${key}.import`);
    await fs.mkdir(reservation);
    try {
      if ((await entries(base)).some(e => e.name.toLowerCase() === key)) {
        throw new Error(`Объект уже существует: ${name}`);
      }
      return await publishExternalObject(stage, path.join(base, name), name, token);
    } finally {
      await fs.rmdir(reservation);
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

export async function publishExternalObject(stage: string, dest: string, name: string, token?: CancellationLike) {
  if (token?.isCancellationRequested) {return undefined;}
  // mkdir резервирует имя без перезаписи даже при одновременном импорте.
  await fs.mkdir(dest);
  let published = false;
  try {
    for (const child of await fs.readdir(stage)) {
      await fs.cp(path.join(stage, child), path.join(dest, child), { recursive: true, force: false, errorOnExist: true });
      if (token?.isCancellationRequested) {return undefined;}
    }
    published = true;
    return path.join(dest, name + '.xml');
  } finally {
    if (!published) {await fs.rm(dest, { recursive: true, force: true });}
  }
}
