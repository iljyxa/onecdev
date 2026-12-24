/**
 * Бюджет DTO-документа запроса: лимиты глубины вложенности и общего числа
 * значений. Единый источник для строгого разбора сообщений webview и для
 * самого webview, чтобы панель не отправляла документ, который host отклонит.
 */
export const MAX_DOCUMENT_DEPTH = 512;
export const MAX_DOCUMENT_NODES = 50_000;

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
    const isArray = Array.isArray(value);
    const children = isArray ? value : Object.values(value);
    // Массивы — техническая обёртка списка: DTO-парсер расходует уровень
    // глубины на переход к элементу списка, а не на сам массив, поэтому
    // элементы наследуют глубину массива.
    const childDepth = isArray ? frame.depth : frame.depth + 1;
    for (const child of children) {
      stack.push({ value: child, depth: childDepth });
    }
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
