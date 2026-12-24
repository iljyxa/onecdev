import * as fs from 'fs';
import * as path from 'path';
import { createFakeOnecExecutable } from './onecParamStub';

/**
 * Настоящий исполняемый файл с именем `1cv8`, который записывает свои аргументы
 * построчно и завершается. Нужен, чтобы проверить командную строку запуска
 * конфигуратора через реальный `spawn`, не поднимая платформу 1С с GUI.
 * Запись идёт во временный файл с последующим `mv`: появление итогового файла
 * означает, что аргументы записаны полностью.
 *
 * Поскольку платформа запускается через файл параметров `/@<файл>`, заглушка
 * разворачивает его в логический вектор (`waitForArgs`) и отдельно сохраняет
 * сырой argv процесса (`waitForRawArgs`) и содержимое файла (`waitForParamInfo`).
 */
export interface ArgsRecordingDesigner {
  readonly executablePath: string;
  waitForArgs(timeoutMs?: number): Promise<string[]>;
  waitForRawArgs(timeoutMs?: number): Promise<string[]>;
  waitForParamInfo(timeoutMs?: number): Promise<{ content: string; filePath: string }>;
}

export function createArgsRecordingDesigner(dir: string): ArgsRecordingDesigner {
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const argsPath = path.join(dir, 'designer-args.txt');
  const rawArgsPath = path.join(dir, 'designer-raw-args.txt');
  const paramPath = path.join(dir, 'designer-param.txt');
  const paramFilePath = path.join(dir, 'designer-param-path.txt');
  const executablePath = createFakeOnecExecutable(
    binDir,
    [
      'function writeAtomic(target, content) {',
      "  fs.writeFileSync(target + '.tmp', content);",
      '  fs.renameSync(target + \'.tmp\', target);',
      '}',
      `writeAtomic(${JSON.stringify(argsPath)}, args.join('\\n') + '\\n');`,
      `writeAtomic(${JSON.stringify(rawArgsPath)}, rawArgs.join('\\n') + '\\n');`,
      `writeAtomic(${JSON.stringify(paramPath)}, paramContent ?? '');`,
      `writeAtomic(${JSON.stringify(paramFilePath)}, paramFile ?? '');`,
    ].join('\n')
  );
  return {
    executablePath,
    waitForArgs(timeoutMs = 10000): Promise<string[]> {
      return waitForLines(argsPath, timeoutMs);
    },
    waitForRawArgs(timeoutMs = 10000): Promise<string[]> {
      return waitForLines(rawArgsPath, timeoutMs);
    },
    async waitForParamInfo(timeoutMs = 10000): Promise<{ content: string; filePath: string }> {
      await waitForFile(paramPath, timeoutMs);
      await waitForFile(paramFilePath, timeoutMs);
      return {
        content: fs.readFileSync(paramPath, 'utf-8'),
        filePath: fs.readFileSync(paramFilePath, 'utf-8').trim(),
      };
    },
  };
}

async function waitForFile(filePath: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(filePath)) {
    if (Date.now() > deadline) {
      throw new Error(`Процесс-заглушка 1cv8 не записал файл ${filePath} за ${String(timeoutMs)} мс`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function waitForLines(filePath: string, timeoutMs: number): Promise<string[]> {
  await waitForFile(filePath, timeoutMs);
  return fs.readFileSync(filePath, 'utf-8').split('\n').filter((line) => line.length > 0);
}
