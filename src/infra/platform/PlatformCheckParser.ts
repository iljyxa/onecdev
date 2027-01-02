import { recoverGarbledText } from '../process/OutputDecoder';
import { mapPlatformObjectPathToRelativeFile } from './PlatformCheckPaths';

export type PlatformCheckDiagnosticSeverity = 'error' | 'warning';

export interface PlatformCheckDiagnostic {
  /** Предметный путь платформы без префикса расширения. */
  readonly objectPath: string;
  /** Имя расширения из префикса вывода платформы, если проверялось расширение. */
  readonly extensionName?: string;
  /** Номер строки модуля, 1-based. */
  readonly line?: number;
  /** Номер колонки модуля, 1-based. */
  readonly column?: number;
  readonly severity: PlatformCheckDiagnosticSeverity;
  readonly message: string;
  /** Режим проверки платформы из хвоста `(Проверка: Сервер)`. */
  readonly checkScope?: string;
  /** Строка исходника с маркером `<<?>>` из вывода платформы. */
  readonly snippet?: string;
  /** Путь BSL-модуля относительно каталога конфигурации/расширения. */
  readonly relativePath?: string;
}

export type PlatformCheckLogStatus = 'clean' | 'diagnostics' | 'unrecognized';

export interface PlatformCheckParseResult {
  readonly status: PlatformCheckLogStatus;
  readonly diagnostics: readonly PlatformCheckDiagnostic[];
}

export interface PlatformCheckParseOptions {
  /** Имя проверяемого расширения: нужно для префикса вида `EVOLC Справочник...`. */
  readonly extensionName?: string;
}

interface MutableDiagnostic {
  objectPath: string;
  extensionName?: string;
  line?: number;
  column?: number;
  severity: PlatformCheckDiagnosticSeverity;
  message: string;
  checkScope?: string;
  snippet?: string;
}

const CLEAN_MARKER = /^(?:Ошибок не обнаружено|Синтаксических ошибок не обнаружено)[!.]?$/i;
const HEADER = /^\{([^{}]+)\}:\s*(.*)$/;
const COORDS = /^(.*)\((\d+),(\d+)\)$/;
const CHECK_SCOPE_SUFFIX = /^(.*)\s*\(Проверка:\s*([^()]+)\)\s*$/s;
const UNBRACED_WARNING = /^(.*?)\s+(Пустой обработчик:|Не обнаружено ссылок на )/;

/**
 * Разбирает журнал `/Out` платформы 1С после `/CheckConfig` или `/CheckModules`.
 * Формат снят с реальных прогонов 8.3.27 и 8.5.4: ошибка — строка
 * `{Путь.Объекта(строка,колонка)}: текст (Проверка: Режим)`, под ней возможна
 * строка исходника с `<<?>>`; успех — «Ошибок не обнаружено» или
 * «Синтаксических ошибок не обнаружено!». Непустой журнал без этих маркеров
 * считается нераспознанным, чтобы неизвестный ключ не дал ложного успеха.
 */
export function parsePlatformCheckLog(
  text: string,
  options: PlatformCheckParseOptions = {}
): PlatformCheckParseResult {
  const normalized = stripBom(text).replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const diagnostics: MutableDiagnostic[] = [];
  let current: MutableDiagnostic | undefined;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }
    const header = HEADER.exec(trimmed);
    if (header) {
      current = parseHeader(header[1], header[2], options);
      diagnostics.push(current);
      continue;
    }
    if (trimmed.includes('<<?>>')) {
      if (current && !current.snippet) {
        current.snippet = stripCheckScope(trimmed);
      }
      continue;
    }
    const warning = parseUnbracedWarning(trimmed, options);
    if (warning) {
      diagnostics.push(warning);
      current = undefined;
      continue;
    }
    current = undefined;
  }

  const deduped = dedupeDiagnostics(diagnostics).map((item) => ({
    ...item,
    relativePath: mapPlatformObjectPathToRelativeFile(item.objectPath),
  }));
  if (deduped.length > 0) {
    return { status: 'diagnostics', diagnostics: deduped };
  }
  if (lines.some((line) => CLEAN_MARKER.test(line.trim()))) {
    return { status: 'clean', diagnostics: [] };
  }
  return { status: 'unrecognized', diagnostics: [] };
}

function stripBom(text: string): string {
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

function stripCheckScope(value: string): string {
  const match = CHECK_SCOPE_SUFFIX.exec(value);
  return (match ? (match[1]) : value).trim();
}

function parseHeader(inner: string, rawMessage: string, options: PlatformCheckParseOptions): MutableDiagnostic {
  const coords = COORDS.exec(inner);
  const rawPath = coords ? (coords[1]) : inner;
  const { extensionName, objectPath } = splitExtensionPrefix(rawPath, options.extensionName);
  const messageAndScope = CHECK_SCOPE_SUFFIX.exec(rawMessage);
  const message = (messageAndScope ? (messageAndScope[1]) : rawMessage).trim();
  const checkScope = messageAndScope ? (messageAndScope[2]).trim() : undefined;
  return {
    objectPath,
    ...(extensionName ? { extensionName } : {}),
    ...(coords ? { line: Number(coords[2]), column: Number(coords[3]) } : {}),
    severity: 'error',
    message,
    ...(checkScope ? { checkScope } : {}),
  };
}

function splitExtensionPrefix(
  rawPath: string,
  expectedExtensionName: string | undefined
): { extensionName?: string; objectPath: string } {
  if (expectedExtensionName) {
    const prefix = `${expectedExtensionName} `;
    if (rawPath.startsWith(prefix)) {
      return { extensionName: expectedExtensionName, objectPath: rawPath.slice(prefix.length).trim() };
    }
  }
  const firstDot = rawPath.indexOf('.');
  const firstSegment = firstDot >= 0 ? rawPath.slice(0, firstDot) : rawPath;
  const space = firstSegment.indexOf(' ');
  if (space > 0) {
    const extensionName = rawPath.slice(0, space).trim();
    const objectPath = rawPath.slice(space + 1).trim();
    return { extensionName, objectPath };
  }
  return { objectPath: rawPath.trim() };
}

function parseUnbracedWarning(
  trimmed: string,
  options: PlatformCheckParseOptions
): MutableDiagnostic | undefined {
  const match = UNBRACED_WARNING.exec(trimmed);
  if (!match) {
    return undefined;
  }
  const rawPath = match[1];
  const { extensionName, objectPath } = splitExtensionPrefix(rawPath, options.extensionName);
  return {
    objectPath,
    ...(extensionName ? { extensionName } : {}),
    severity: 'warning',
    message: trimmed.slice(rawPath.length).trim(),
  };
}

function dedupeDiagnostics(items: readonly MutableDiagnostic[]): MutableDiagnostic[] {
  const seen = new Set<string>();
  const result: MutableDiagnostic[] = [];
  for (const item of items) {
    const key = [
      item.extensionName ?? '',
      item.objectPath,
      item.line ?? '',
      item.column ?? '',
      item.severity,
      item.message,
    ].join('\u0000');
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(item);
  }
  return result;
}

/** Декодирует файл `/Out`: BOM UTF-16/UTF-8 или OEM/ANSI-кириллица. */
export function decodePlatformCheckLogBuffer(buffer: Buffer): string {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString('utf16le');
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    return buffer.subarray(2).swap16().toString('utf16le');
  }
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return buffer.subarray(3).toString('utf-8');
  }
  return recoverGarbledText(buffer);
}
