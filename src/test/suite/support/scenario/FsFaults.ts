interface FsModule {
  copyFileSync: (...args: never[]) => unknown;
  renameSync: (...args: never[]) => unknown;
  rmSync: (...args: never[]) => unknown;
}

/**
 * Управляемая подстановка сбоев файловой системы (issue #109, уровень 2).
 *
 * Windows-блокировки (EPERM/EBUSY на удалении и записи файла, который держит
 * антивирус/индексатор/другой процесс) на Linux не воспроизводятся, поэтому
 * поток проверяется с внедрённым отказом конкретной операции ФС по пути.
 * Подменяются только синхронные примитивы `fs`, которыми пользуются потоки
 * хранилища (`copyFileSync`, `renameSync`, `rmSync`); остальные операции идут
 * в настоящую ФС. Все патчи снимаются в `restore()` — вызывающий обязан
 * вызвать его в `finally`.
 */

export type FsFaultOperation = 'copyFileSync' | 'renameSync' | 'rmSync';

export interface FsFaultSpec {
  readonly operation: FsFaultOperation;
  /** Проверяет путь операции: для copy/rename — путь назначения; для rm — удаляемый путь. */
  readonly match: (targetPath: string, allPaths: readonly string[]) => boolean;
  /** Код ошибки Node (по умолчанию EPERM). */
  readonly code?: string;
  /** Сколько раз подряд срабатывает правило (по умолчанию один). */
  readonly times?: number;
  readonly message?: string;
}

export interface FsFaultHandle {
  readonly spec: FsFaultSpec;
  readonly triggered: string[];
  remaining(): number;
}

interface MutableFaultHandle extends FsFaultHandle {
  consume(): void;
}

export interface FsFaultInjector {
  add(spec: FsFaultSpec): FsFaultHandle;
  readonly handles: readonly FsFaultHandle[];
  restore(): void;
}

function fsError(spec: FsFaultSpec, targetPath: string): NodeJS.ErrnoException {
  const code = spec.code ?? 'EPERM';
  const error = new Error(spec.message ?? `${code}: simulated filesystem failure on ${targetPath}`) as NodeJS.ErrnoException;
  error.code = code;
  error.syscall = spec.operation.replace(/Sync$/, '').toLowerCase();
  error.path = targetPath;
  return error;
}

/**
 * Ставит патчи на методы `fs` и возвращает управление для добавления правил.
 * Правила проверяются по порядку; первое подходящее с оставшимся счётчиком
 * бросает синхронную ошибку с кодом.
 */
export function installFsFaults(): FsFaultInjector {
  const fsModule = require('fs') as FsModule;
  const targets = fsModule as unknown as Record<FsFaultOperation, (...args: never[]) => unknown>;
  const originals: Partial<Record<FsFaultOperation, (...args: never[]) => unknown>> = {};
  const handles: FsFaultHandle[] = [];
  const operations: readonly FsFaultOperation[] = ['copyFileSync', 'renameSync', 'rmSync'];

  for (const operation of operations) {
    const original = targets[operation];
    originals[operation] = original;
    const patched = (...args: unknown[]): unknown => {
      const paths = args.filter((arg): arg is string | Buffer => typeof arg === 'string' || arg instanceof Buffer)
        .map((arg) => (typeof arg === 'string' ? arg : (arg).toString()));
      const targetPath = paths.length === 0
        ? ''
        : operation === 'rmSync'
          ? paths[0]
          : paths[paths.length - 1];
      for (const handle of handles) {
        if (handle.spec.operation !== operation || handle.remaining() <= 0) {
          continue;
        }
        if (!handle.spec.match(targetPath, paths)) {
          continue;
        }
        handle.triggered.push(targetPath);
        (handle as MutableFaultHandle).consume();
        throw fsError(handle.spec, targetPath);
      }
      return original.apply(fsModule, args as never[]);
    };
    targets[operation] = patched;
  }

  return {
    handles,
    add(spec: FsFaultSpec): FsFaultHandle {
      let left = spec.times ?? 1;
      const handle: MutableFaultHandle = {
        spec,
        triggered: [],
        remaining: () => left,
        consume: () => { left -= 1; },
      };
      handles.push(handle);
      return handle;
    },
    restore(): void {
      for (const operation of operations) {
        const original = originals[operation];
        if (original) {
          targets[operation] = original;
        }
      }
      handles.splice(0);
    },
  };
}
