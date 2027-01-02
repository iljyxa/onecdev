import type {
  SupportMergeChoice,
  SupportMergePlan,
  SupportMergePlanEntry,
} from '../../../infra/support/SupportMergePlanner';

export interface SupportConflictChoiceItem {
  readonly label: string;
  readonly description: string;
  readonly detail?: string;
  readonly choice: SupportMergeChoice;
}

export interface SupportConflictCancelItem {
  readonly label: string;
  readonly description: string;
  readonly choice: 'cancel';
}

export type SupportConflictPickItem = SupportConflictChoiceItem | SupportConflictCancelItem;

export type SupportConflictPicker = (
  entry: SupportMergePlanEntry,
  items: readonly SupportConflictPickItem[]
) => Promise<SupportConflictPickItem | undefined>;

const CONFLICT_KIND_LABELS: Readonly<Record<string, string>> = {
  modified: 'изменён и локально, и поставщиком',
  added: 'добавлен и локально, и поставщиком',
  'deleted-by-vendor': 'удалён поставщиком, но изменён локально',
  'deleted-locally': 'удалён локально, но изменён поставщиком',
};

export function describeSupportConflict(entry: SupportMergePlanEntry): string {
  const kind = entry.conflictKind ? CONFLICT_KIND_LABELS[entry.conflictKind] ?? entry.conflictKind : 'конфликт';
  return `${entry.objectLabel}: ${entry.rel} — ${kind}`;
}

export function buildSupportConflictChoiceItems(entry: SupportMergePlanEntry): readonly SupportConflictPickItem[] {
  const items: SupportConflictPickItem[] = [
    {
      label: 'Взять версию поставщика',
      description: 'Заменить файл проекта версией новой конфигурации поставщика',
      detail: entry.rel,
      choice: 'take-vendor',
    },
    {
      label: 'Оставить своё',
      description: 'Не менять файл проекта; правка сохранится',
      detail: entry.rel,
      choice: 'keep-own',
    },
  ];
  if (entry.canMerge && entry.action === 'conflict-write') {
    items.push({
      label: 'Объединить',
      description: 'Перенести изменения поставщика, сохранив локальные правки (при пересечении — локальные)',
      detail: entry.rel,
      choice: 'merge',
    });
  }
  items.push({ label: 'Отмена', description: 'Прервать обновление без изменений в проекте', choice: 'cancel' });
  return items;
}

/**
 * Последовательный опрос решений по конфликтам плана. Возвращает карту
 * `rel → решение`; `undefined` — пользователь отменил хотя бы один конфликт.
 */
export async function resolveSupportConflictChoices(
  plan: SupportMergePlan,
  pick: SupportConflictPicker
): Promise<Readonly<Record<string, SupportMergeChoice>> | undefined> {
  const decisions: Record<string, SupportMergeChoice> = {};
  for (const entry of plan.conflicts) {
    const items = buildSupportConflictChoiceItems(entry);
    const picked = await pick(entry, items);
    if (!picked || picked.choice === 'cancel') {
      return undefined;
    }
    if (!items.some((item) => item.choice === picked.choice)) {
      throw new Error(`Недоступное решение для конфликта ${entry.rel}: ${picked.choice}`);
    }
    decisions[entry.rel] = picked.choice;
  }
  return decisions;
}
