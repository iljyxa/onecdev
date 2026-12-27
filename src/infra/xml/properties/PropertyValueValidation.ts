import { BOOLEAN_PROPERTY_TAGS, COMPOSITE_VALUE_PROPERTY_TAGS, LOCALIZED_PROPERTY_TAGS } from '../PropertySchema';
import { extractTopLevelPropertiesChildren } from '../MetadataPropertiesXml';

export interface PropertyValueIssue {
  readonly severity: 'error';
  readonly code: 'invalid-property-value' | 'localized-string-not-allowed';
  readonly message: string;
}

/**
 * Проверка значений свойств метаданных на соответствие XDTO-типам.
 *
 * Платформа отвергает файл при загрузке, если свойство с XDTO-типом
 * `xs:string` (например, `Comment`) сериализовано локализованной строкой
 * `<v8:item>`, булево свойство содержит не `true`/`false`, а составное —
 * простую строку. Эти дефекты не видны структурным проверкам дочерних тегов,
 * поэтому проверяются отдельно по тем же реестрам, что панель свойств.
 * Enum-свойства не проверяются по имени тега: XDTO-тип зависит от владельца
 * (например, `QuickChoice` справочника — boolean, а реквизита — enum).
 */
const CONTEXT_DEPENDENT_BOOLEAN_TAGS = new Set(['Use', 'TaskNumberAutoPrefix']);

export function validateMetadataPropertyValues(xml: string): PropertyValueIssue[] {
  const issues: PropertyValueIssue[] = [];
  for (const block of collectPropertiesBlocks(xml)) {
    for (const child of extractTopLevelPropertiesChildren(block)) {
      const tag = stripNamespace(child.tag);
      const inner = child.inner;
      const trimmed = inner.trim();

      if (COMPOSITE_VALUE_PROPERTY_TAGS.has(tag)) {
        const hasXsiValueAttribute = /\bxsi:(?:type|nil)\s*=/.test(child.attrs);
        if (trimmed.length > 0 && !trimmed.includes('<') && !hasXsiValueAttribute) {
          issues.push({
            severity: 'error',
            code: 'invalid-property-value',
            message: `Свойство ${tag} хранит составное XML-значение и не может быть простой строкой.`,
          });
        }
        continue;
      }

      if (containsLocalizedItem(inner) && !isLocalizedPropertyTag(tag)) {
        issues.push({
          severity: 'error',
          code: 'localized-string-not-allowed',
          message: `Свойство ${tag} содержит локализованную строку (v8:item), но XDTO ожидает простой текст (xs:string).`,
        });
        continue;
      }

      // `Use` и `TaskNumberAutoPrefix` в одних видах — boolean, в других —
      // enum; по имени тега без владельца тип не определить, поэтому не проверяем.
      if (!CONTEXT_DEPENDENT_BOOLEAN_TAGS.has(tag) && BOOLEAN_PROPERTY_TAGS.has(tag) && trimmed.length > 0) {
        if (trimmed !== 'true' && trimmed !== 'false') {
          issues.push({
            severity: 'error',
            code: 'invalid-property-value',
            message: `Свойство ${tag}: ожидается boolean true/false, получено "${truncate(trimmed)}".`,
          });
        }
      }
    }
  }
  return issues;
}

function collectPropertiesBlocks(xml: string): string[] {
  const blocks: string[] = [];
  const openRe = /<Properties\b([^>]*?)(\/?)>/g;
  let match: RegExpExecArray | null;
  while ((match = openRe.exec(xml)) !== null) {
    if (match[2] === '/') {
      continue;
    }
    const closeIndex = xml.indexOf('</Properties>', openRe.lastIndex);
    if (closeIndex < 0) {
      break;
    }
    blocks.push(xml.slice(match.index, closeIndex + '</Properties>'.length));
    openRe.lastIndex = closeIndex + '</Properties>'.length;
  }
  return blocks;
}

function containsLocalizedItem(inner: string): boolean {
  return /<v8:item\b|<v8:content\b/.test(inner);
}

function isLocalizedPropertyTag(tag: string): boolean {
  // Comment в XDTO — xs:string; в UI-реестре он ещё числится локализованным
  // до исправления писателя (#339), поэтому валидатор не наследует эту ошибку.
  return tag !== 'Comment' && LOCALIZED_PROPERTY_TAGS.has(tag);
}

function stripNamespace(tag: string): string {
  const colon = tag.indexOf(':');
  return colon >= 0 ? tag.slice(colon + 1) : tag;
}

function truncate(value: string): string {
  return value.length > 80 ? `${value.slice(0, 80)}…` : value;
}
