import * as fs from 'fs';

/**
 * Пароль базы для внутреннего CLI передаётся дочернему процессу через
 * окружение, а не через argv: командная строка видна другим процессам.
 * Ручной запуск CLI с `-Password` сохранён для обратной совместимости.
 */
export const DB_PASSWORD_ENV = 'ONECDEV_DB_PASSWORD';

const PASSWORD_OPTION = '-Password';

export interface ExtractedCliPassword {
  /** Аргументы CLI без пары `-Password <пароль>`. */
  readonly args: string[];
  readonly password?: string;
}

/** Выделяет `-Password <пароль>` из вектора аргументов внутреннего CLI. */
export function extractCliPassword(args: readonly string[]): ExtractedCliPassword {
  const result: string[] = [];
  let password: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const current = args[index];
    if (current === PASSWORD_OPTION && index + 1 < args.length) {
      password = args[index + 1];
      index += 1;
      continue;
    }
    result.push(current);
  }
  return password === undefined ? { args: result } : { args: result, password };
}

/** Окружение дочернего CLI с паролем; без пароля возвращает undefined (наследование). */
export function buildCliSecretEnv(password: string | undefined, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv | undefined {
  if (password === undefined) {
    return undefined;
  }
  return { ...baseEnv, [DB_PASSWORD_ENV]: password };
}

/**
 * Кэш пароля из окружения привязан к объекту окружения (`process.env`):
 * внутри одного CLI-процесса `resolveConnection` может вызываться несколько раз
 * (`sync-configuration-*` сначала импортирует, затем применяет конфигурацию).
 * Переменную окружения удаляем при первом чтении, чтобы её не унаследовал 1cv8,
 * а повторные вызовы возвращают уже прочитанное значение.
 */
const cliDbPasswordCache = new WeakMap<NodeJS.ProcessEnv, string>();

/**
 * Идемпотентно читает пароль из окружения и убирает переменную из переданного env.
 * Повторный вызов после удаления возвращает закэшированное значение: так
 * `sync-configuration-*` (импорт + применение) видит пароль в обеих фазах.
 * Повторная установка переменной перезаписывает закэшированное значение.
 */
export function readCliDbPasswordFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const current = env[DB_PASSWORD_ENV];
  if (current !== undefined) {
    cliDbPasswordCache.set(env, current);
    Reflect.deleteProperty(env, DB_PASSWORD_ENV);
    return current;
  }
  return cliDbPasswordCache.get(env) ?? '';
}

/** Сбрасывает кэш пароля для переданного окружения (изоляция тестовых сценариев). */
export function resetCliDbPasswordFromEnvCache(env: NodeJS.ProcessEnv = process.env): void {
  cliDbPasswordCache.delete(env);
}

/** Запись защищённого временного файла с BOM для параметров 1С. */
export function writeProtectedUtf8BomFile(filePath: string, content: string): void {
  fs.writeFileSync(filePath, `\uFEFF${content}`, { encoding: 'utf-8', mode: 0o600 });
  // На POSIX убирает влияние umask; на Windows chmod игнорируется без ошибки.
  fs.chmodSync(filePath, 0o600);
}
