import type { TemplateDiagnostic, TemplateEntry } from './TemplateModel';
import { compileTemplate, type CompiledTemplate } from './TemplateParser';

export type CatalogSource = 'builtin' | 'personal' | 'project';
export interface CatalogLayer {revision: string; entries: readonly TemplateEntry[]}
export type CatalogLayers = Partial<Record<CatalogSource, CatalogLayer>>;
export interface ResolvedTemplate { id: string; source: CatalogSource; revision: string; compiled: CompiledTemplate }
export interface CatalogSnapshot { entries: readonly ResolvedTemplate[]; diagnostics: readonly TemplateDiagnostic[] }

export function resolveCatalog(layers: CatalogLayers, hidden: ReadonlySet<string>): CatalogSnapshot {
  const sources: readonly CatalogSource[] = ['project', 'personal', 'builtin'];
  const diagnostics: TemplateDiagnostic[] = [];
  const entries: ResolvedTemplate[] = [];
  const visited = new Set<string>();
  for (const source of sources) {
    const layer = layers[source];
    if (!layer) {
      continue;
    }
    for (const entry of layer.entries) {
      if (visited.has(entry.id)) {
        continue;
      }
      visited.add(entry.id);
      if (entry.enabled === false || hidden.has(entry.id)) {
        continue;
      }
      const result = compileTemplate(entry);
      if (result.ok) {
        entries.push({ id: entry.id, source, revision: layer.revision, compiled: result.value });
      } else {
        diagnostics.push(...result.diagnostics);
      }
    }
  }
  return { entries, diagnostics };
}
