import * as fs from 'fs';
import * as path from 'path';
import { createFakeOnecExecutable } from './onecParamStub';

export interface FakePlatformCheckStageResult {
  readonly exitCode?: number;
  readonly out?: string;
  readonly stderr?: string;
}

export interface FakePlatformCheckBehavior {
  readonly create?: FakePlatformCheckStageResult;
  readonly loadMain?: FakePlatformCheckStageResult;
  readonly loadExtension?: FakePlatformCheckStageResult;
  readonly check?: FakePlatformCheckStageResult;
}

export interface FakePlatformCheck {
  readonly executable: string;
  readonly configPath: string;
  readonly callsPath: string;
  setBehavior(behavior: FakePlatformCheckBehavior): void;
  calls(): string[][];
  dispose(): void;
}

/**
 * Фейковый `1cv8`, воспроизводящий этапы проверки платформой: пишет argv
 * каждого запуска и по конфигурации заполняет `/Out`/stderr и код возврата.
 * Поведение читается из JSON-файла на каждый запуск, поэтому один стенд
 * подходит и для прямых вызовов runner, и для дочернего CLI.
 */
export function installFakePlatformCheck(root: string): FakePlatformCheck {
  const binDir = path.join(root, '.fake-platform-check');
  fs.mkdirSync(binDir, { recursive: true });
  const configPath = path.join(binDir, 'behavior.json');
  const callsPath = path.join(binDir, 'calls.jsonl');
  const handlerBody = `
const configPath = ${JSON.stringify(configPath)};
const callsPath = ${JSON.stringify(callsPath)};
fs.appendFileSync(callsPath, JSON.stringify(args) + '\\n');
const config = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf-8')) : {};
let stage = 'check';
if (args[0] === 'CREATEINFOBASE') stage = 'create';
else if (args.includes('/LoadConfigFromFiles')) stage = args.includes('-Extension') ? 'loadExtension' : 'loadMain';
const behavior = config[stage] || {};
const outIndex = args.indexOf('/Out');
if (outIndex >= 0 && typeof behavior.out === 'string') {
  fs.mkdirSync(path.dirname(args[outIndex + 1]), { recursive: true });
  fs.writeFileSync(args[outIndex + 1], behavior.out, 'utf-8');
}
if (typeof behavior.stderr === 'string') process.stderr.write(behavior.stderr + '\\n');
process.exit(typeof behavior.exitCode === 'number' ? behavior.exitCode : 0);
`;
  const executable = createFakeOnecExecutable(binDir, handlerBody);
  return {
    executable,
    configPath,
    callsPath,
    setBehavior(behavior) {
      fs.writeFileSync(configPath, JSON.stringify(behavior), 'utf-8');
    },
    calls() {
      if (!fs.existsSync(callsPath)) {
        return [];
      }
      return fs.readFileSync(callsPath, 'utf-8')
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as string[]);
    },
    dispose() {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    },
  };
}
