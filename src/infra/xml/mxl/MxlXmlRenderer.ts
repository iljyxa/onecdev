/**
 * Сборка/обновление Template.xml MXL по общей модели. При наличии исходного
 * XML правятся только изменившиеся участки: BOM/EOL, незнакомые узлы,
 * неотредактированные строки и прежние элементы палитр сохраняются.
 */
import { prepareEditorDefinition } from '../../../domain/mxl/MxlEditOperations';
import type { MxlDefinition } from '../../../domain/mxl/MxlModel';
import { definitionsEqual } from './MxlModelComparison';
import { buildFreshDocument } from './MxlXmlBlocksGenerator';
import { parseMxlDocument, type MxlParsedDocument } from './MxlXmlParser';
import { patchDocument } from './MxlXmlPatcher';

export { deepEqual } from './MxlModelComparison';

export function renderMxlXml(definition: MxlDefinition, originalXml?: string): string {
  const desired = prepareEditorDefinition(definition);
  if (originalXml !== undefined && originalXml.trim().length > 0) {
    let parsed: MxlParsedDocument | undefined;
    try {
      parsed = parseMxlDocument(originalXml);
    } catch {
      parsed = undefined;
    }
    if (parsed !== undefined && !parsed.source.rootSelfClosing) {
      if (definitionsEqual(parsed.model, desired)) {
        return originalXml;
      }
      return patchDocument(parsed, desired);
    }
  }
  return buildFreshDocument(desired);
}
