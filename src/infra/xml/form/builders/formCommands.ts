/**
 * Эмиттеры команд формы: `emitCommands` (полный блок `<Commands>` при сборке
 * формы) и `buildCommandXml` (legacy-хелпер для FormEditService).
 */
import { buildLocalizedTag, validateName, type IdAllocator } from '../FormShared';
import type { FormCommandDefinition } from '../types';
import { escapeXml, normalizePictureRef, titleFromName } from './formBuilderShared';

export function emitCommands(lines: string[], cmds: readonly FormCommandDefinition[] | undefined, indent: string, id: IdAllocator): void {
  if (!cmds || cmds.length === 0) {return;}
  lines.push(`${indent}<Commands>`);
  for (const cmd of cmds) {
    validateName(cmd.name, 'Имя команды формы');
    const cmdId = id.nextCommand();
    lines.push(`${indent}\t<Command name="${escapeXml(cmd.name)}" id="${String(cmdId)}">`);
    const inner = `${indent}\t\t`;
    const cmdTitle = cmd.title ?? titleFromName(cmd.name);
    if (cmdTitle) {
      lines.push(...buildLocalizedTag(inner, 'Title', cmdTitle).split('\n'));
    }
    // Порядок свойств команды — как в XDTO-схеме и выгрузке платформы:
    // Title, Shortcut, Picture, Action, Representation.
    if (cmd.shortcut) {
      lines.push(`${inner}<Shortcut>${escapeXml(cmd.shortcut)}</Shortcut>`);
    }
    if (cmd.picture) {
      lines.push(`${inner}<Picture>`);
      lines.push(`${inner}\t<xr:Ref>${escapeXml(normalizePictureRef(cmd.picture))}</xr:Ref>`);
      lines.push(`${inner}\t<xr:LoadTransparent>true</xr:LoadTransparent>`);
      lines.push(`${inner}</Picture>`);
    }
    if (cmd.action) {
      lines.push(buildActionXml(inner, cmd.action));
    }
    const representation = (cmd as { representation?: string }).representation;
    if (representation) {
      lines.push(`${inner}<Representation>${escapeXml(representation)}</Representation>`);
    }
    lines.push(`${indent}\t</Command>`);
  }
  lines.push(`${indent}</Commands>`);
}

/** Каноническая запись действия команды: необязательный callType и обработчик. */
export function buildActionXml(indent: string, handler: string, callType?: string): string {
  const callTypeAttr = callType ? ` callType="${escapeXml(callType)}"` : '';
  return `${indent}<Action${callTypeAttr}>${escapeXml(handler)}</Action>`;
}

// ─── Legacy edit helper (используется FormEditService) ──────────────────────

export function buildCommandXml(cmd: FormCommandDefinition, indent: string, id: number): string {
  const lines: string[] = [];
  validateName(cmd.name, 'Имя команды формы');
  lines.push(`${indent}<Command name="${escapeXml(cmd.name)}" id="${String(id)}">`);
  const inner = `${indent}\t`;
  if (cmd.title) {
    lines.push(...buildLocalizedTag(inner, 'Title', cmd.title).split('\n'));
  }
  if (cmd.shortcut) {
    lines.push(`${inner}<Shortcut>${escapeXml(cmd.shortcut)}</Shortcut>`);
  }
  if (cmd.actions?.length) {
    for (const action of cmd.actions) {
      lines.push(buildActionXml(inner, action.handler, action.callType));
    }
  } else {
    lines.push(buildActionXml(inner, cmd.action ?? `${cmd.name}Обработка`, cmd.callType));
  }
  lines.push(`${indent}</Command>`);
  return lines.join('\n');
}
