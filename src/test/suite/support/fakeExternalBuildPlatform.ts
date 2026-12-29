import * as fs from 'fs';
import * as path from 'path';
import { createFakeOnecExecutable } from './onecParamStub';

export type FakeBuildBehavior = 'success' | 'fail' | 'missing-output' | 'empty-output' | 'race-output';

export interface FakeBuildPlatform {
  readonly executable: string;
  readonly argsLog: string;
}

/**
 * Устанавливает фейковый `1cv8` в `env.json` временного проекта.
 * На `CREATEINFOBASE` возвращает 0, на `/LoadExternalDataProcessorOrReportFromFiles`
 * воспроизводит выбранный исход (успех/сбой/отсутствие результата).
 */
export function installFakeBuildPlatform(
  root: string,
  behavior: FakeBuildBehavior = 'success',
  raceTarget?: string
): FakeBuildPlatform {
  const binDir = path.join(root, '.fake-1cv8');
  fs.mkdirSync(binDir, { recursive: true });
  const argsLog = path.join(root, '.fake-1cv8-args.json');
  const handlerBody = `
const argsLog = ${JSON.stringify(argsLog)};
fs.appendFileSync(argsLog, JSON.stringify(args) + '\\n');
const loadIndex = args.indexOf('/LoadExternalDataProcessorOrReportFromFiles');
if (loadIndex < 0) {
  process.exit(0);
}
const source = args[loadIndex + 1];
const target = args[loadIndex + 2];
const behavior = ${JSON.stringify(behavior)};
if (behavior === 'race-output') {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'fake-external-object:' + path.basename(source));
  fs.writeFileSync(${JSON.stringify(raceTarget ?? '')}, 'race-created-target');
  process.exit(0);
}
if (behavior === 'fail') {
  const outIndex = args.indexOf('/Out');
  if (outIndex >= 0) fs.writeFileSync(args[outIndex + 1], 'платформа: ошибка исходников');
  process.exit(1);
}
if (behavior === 'missing-output') {
  const outIndex = args.indexOf('/Out');
  if (outIndex >= 0) fs.writeFileSync(args[outIndex + 1], 'пустой лог платформы');
  process.exit(0);
}
if (behavior === 'empty-output') {
  fs.writeFileSync(target, '');
  process.exit(0);
}
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target, 'fake-external-object:' + path.basename(source));
process.exit(0);
`;
  const executable = createFakeOnecExecutable(binDir, handlerBody);
  fs.writeFileSync(
    path.join(root, 'env.json'),
    `\uFEFF${JSON.stringify({ default: { '--path': executable } })}`,
    'utf-8'
  );
  return { executable, argsLog };
}

export function readFakePlatformArgs(argsLog: string): string[][] {
  if (!fs.existsSync(argsLog)) {
    return [];
  }
  return fs.readFileSync(argsLog, 'utf-8')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as string[]);
}
