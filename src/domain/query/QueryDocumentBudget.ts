/**
 * Бюджет DTO-документа запроса: лимиты глубины вложенности и общего числа
 * значений. Единый источник для строгого разбора сообщений webview и для
 * самого webview, чтобы панель не отправляла документ, который host отклонит.
 */
export const MAX_DOCUMENT_DEPTH = 512;
export const MAX_DOCUMENT_NODES = 50_000;
/**
 * Предел фактической вложенности контейнеров для обычного `JSON.stringify`
 * (стартовое состояние webview в `WebviewHtmlFactory` и transport): плоские
 * цепочки `binary`/`fieldAccess` не наращивают DTO-глубину, но в JSON остаются
 * вложенными объектами и на 6000+ уровнях переполняют стек.
 */
export const MAX_JSON_SERIALIZATION_DEPTH = 1024;

/** Итеративная проверка фактической вложенности объектов/массивов для JSON.stringify. */
export function withinJsonSerializationDepth(raw: unknown): boolean {
  const stack: DocumentDepthFrame[] = [{ value: raw, depth: 1 }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    stack.length -= 1;
    const value = frame.value;
    if (typeof value !== 'object' || value === null) {
      continue;
    }
    if (frame.depth > MAX_JSON_SERIALIZATION_DEPTH) {
      return false;
    }
    const childDepth = frame.depth + 1;
    if (Array.isArray(value)) {
      for (const child of value) {
        stack.push({ value: child, depth: childDepth });
      }
    } else {
      for (const child of Object.values(value)) {
        stack.push({ value: child, depth: childDepth });
      }
    }
  }
  return true;
}

export type QueryDocumentBudgetViolation = 'depth' | 'nodes';

/** Итеративная проверка общего числа значений в DTO без рекурсии. */
export function withinDocumentSize(raw: unknown): boolean {
  let count = 0;
  const stack: unknown[] = [raw];
  while (stack.length > 0) {
    const value = stack.pop();
    count++;
    if (count > MAX_DOCUMENT_NODES) {
      return false;
    }
    if (typeof value !== 'object' || value === null) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        stack.push(item);
      }
    } else {
      for (const item of Object.values(value)) {
        stack.push(item);
      }
    }
  }
  return true;
}

interface DocumentDepthFrame {
  readonly value: unknown;
  readonly depth: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isExpressionKind(value: unknown, kind: string): boolean {
  return isRecord(value) && value.kind === kind;
}

function pushObjectChildren(
  stack: DocumentDepthFrame[],
  obj: Record<string, unknown>,
  depth: number
): void {
  for (const [key, child] of Object.entries(obj)) {
    // Комментарии DTO разбираются без ограничения глубины и всегда плоские;
    // их проверяет строгий парсер сообщений, а не бюджет.
    if (key === 'comments') {
      continue;
    }
    stack.push({ value: child, depth });
  }
}

/** Итеративная проверка глубины вложенности значений DTO без рекурсии. */
export function withinDocumentDepth(raw: unknown): boolean {
  const stack: DocumentDepthFrame[] = [{ value: raw, depth: 0 }];
  // Итератор массива видит элементы, добавленные в хвост stack во время обхода.
  for (const frame of stack) {
    if (frame.depth > MAX_DOCUMENT_DEPTH) {
      return false;
    }
    const value = frame.value;
    if (typeof value !== 'object' || value === null) {
      continue;
    }
    if (Array.isArray(value)) {
      // Массивы — техническая обёртка списка: DTO-парсер расходует уровень
      // глубины на элемент списка, а не на сам массив, поэтому элементы
      // наследуют глубину массива.
      for (const child of value) {
        stack.push({ value: child, depth: frame.depth });
      }
      continue;
    }
    const obj = value as Record<string, unknown>;
    // Плоские цепочки DTO-парсер разбирает циклами и не наращивает глубину
    // за каждый узел цепочки. Подсчёт обязан совпадать, иначе документ,
    // принятый парсером и доменом (600 слагаемых), блокируется бюджетом.
    if (obj.kind === 'binary') {
      const left = obj.left;
      const leftDepth = isExpressionKind(left, 'unary') ? frame.depth + 1 : frame.depth;
      for (const [key, child] of Object.entries(obj)) {
        if (key === 'comments') {
          continue;
        }
        stack.push({
          value: child,
          depth: key === 'left' ? leftDepth : frame.depth + 1,
        });
      }
      continue;
    }
    if (obj.kind === 'unary') {
      const operand = obj.operand;
      const operandDepth = isExpressionKind(operand, 'binary')
        ? frame.depth + 1
        : frame.depth;
      for (const [key, child] of Object.entries(obj)) {
        if (key === 'comments') {
          continue;
        }
        stack.push({
          value: child,
          depth: key === 'operand' ? operandDepth : frame.depth + 1,
        });
      }
      continue;
    }
    if (obj.kind === 'fieldAccess') {
      const base = obj.value;
      const baseDepth = isExpressionKind(base, 'fieldAccess')
        ? frame.depth
        : frame.depth + 1;
      for (const [key, child] of Object.entries(obj)) {
        if (key === 'comments') {
          continue;
        }
        stack.push({
          value: child,
          depth: key === 'value' ? baseDepth : frame.depth + 1,
        });
      }
      continue;
    }
    if (obj.kind === 'case' && Array.isArray(obj.branches)) {
      for (const [key, child] of Object.entries(obj)) {
        if (key === 'comments') {
          continue;
        }
        if (key === 'branches') {
          for (const branch of child as unknown[]) {
            if (!isRecord(branch)) {
              stack.push({ value: branch, depth: frame.depth + 1 });
              continue;
            }
            for (const [branchKey, branchValue] of Object.entries(branch)) {
              if (branchKey === 'comments') {
                continue;
              }
              stack.push({
                value: branchValue,
                depth:
                  branchKey === 'when' || branchKey === 'then'
                    ? frame.depth + 1
                    : frame.depth + 2,
              });
            }
          }
          continue;
        }
        stack.push({ value: child, depth: frame.depth + 1 });
      }
      continue;
    }
    pushObjectChildren(stack, obj, frame.depth + 1);
  }
  return true;
}

export function queryDocumentBudgetViolation(
  raw: unknown
): QueryDocumentBudgetViolation | undefined {
  if (!withinDocumentSize(raw)) {
    return 'nodes';
  }
  if (!withinDocumentDepth(raw)) {
    return 'depth';
  }
  return undefined;
}
