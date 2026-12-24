import * as fs from 'fs';
import * as path from 'path';

/**
 * Общий парсер файла параметров `/@` для тестовых заглушек 1cv8.
 * Формат совпадает с `serializeOnecParamFileArgs`: аргументы через пробел,
 * значения в двойных кавычках, внутренняя кавычка удвоена.
 */
export function parseOnecParamFileContent(text: string): string[] {
  const raw = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const args: string[] = [];
  let index = 0;
  while (index < raw.length) {
    while (index < raw.length && /\s/.test(raw[index] ?? '')) {
      index += 1;
    }
    if (index >= raw.length) {
      break;
    }
    let token = '';
    while (index < raw.length && !/\s/.test(raw[index] ?? '')) {
      if (raw[index] === '"') {
        index += 1;
        while (index < raw.length) {
          if (raw[index] === '"') {
            if (raw[index + 1] === '"') {
              token += '"';
              index += 2;
              continue;
            }
            index += 1;
            break;
          }
          token += raw[index];
          index += 1;
        }
        continue;
      }
      token += raw[index];
      index += 1;
    }
    args.push(token);
  }
  return args;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const PARAM_PARSER_SOURCE = `function parseOnecParamFileContent(text) {
  const raw = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const args = [];
  let index = 0;
  while (index < raw.length) {
    while (index < raw.length && /\\s/.test(raw[index])) index += 1;
    if (index >= raw.length) break;
    let token = '';
    while (index < raw.length && !/\\s/.test(raw[index])) {
      if (raw[index] === '"') {
        index += 1;
        while (index < raw.length) {
          if (raw[index] === '"') {
            if (raw[index + 1] === '"') { token += '"'; index += 2; continue; }
            index += 1; break;
          }
          token += raw[index]; index += 1;
        }
        continue;
      }
      token += raw[index]; index += 1;
    }
    args.push(token);
  }
  return args;
}`;

/**
 * Создаёт POSIX-исполняемый файл `1cv8` (обёртка вокруг Node), который
 * разворачивает `/@<файл>` в логический вектор аргументов и выполняет
 * переданный обработчик. Нужен тестам, которые проверяют поведение CLI/UI
 * на реальном дочернем процессе без установленной платформы.
 */
export function createFakeOnecExecutable(dir: string, handlerBody: string, fileName = '1cv8'): string {
  const executablePath = path.join(dir, fileName);
  const scriptPath = path.join(dir, `${fileName}.stub.js`);
  const source = [
    "const fs = require('fs');",
    "const path = require('path');",
    'const dir = __dirname;',
    PARAM_PARSER_SOURCE,
    'const rawArgs = process.argv.slice(2);',
    "const paramArg = rawArgs.length === 1 && rawArgs[0].startsWith('/@') ? rawArgs[0] : undefined;",
    'const paramFile = paramArg ? paramArg.slice(2) : undefined;',
    "const paramContent = paramFile ? fs.readFileSync(paramFile, 'utf-8') : undefined;",
    'const args = paramContent !== undefined ? parseOnecParamFileContent(paramContent) : rawArgs;',
    handlerBody,
    '',
  ].join('\n');
  fs.writeFileSync(scriptPath, source, 'utf-8');
  fs.writeFileSync(
    executablePath,
    `#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec ${shellSingleQuote(process.execPath)} ${shellSingleQuote(scriptPath)} "$@"\n`,
    { encoding: 'utf-8', mode: 0o755 }
  );
  fs.chmodSync(executablePath, 0o755);
  return executablePath;
}
