import * as fs from 'fs';
import * as path from 'path';
import {
  buildEmptySupportBin,
  rewriteSupportBin,
  type SupportBinCode,
} from './SupportBinEditor';
import {
  readSupportProjectState,
  supportBinPath,
  supportVendorCopyPath,
  supportVendorDirPath,
} from './SupportProjectState';
import { resolveSupportTarget } from './SupportTarget';
import {
  applySupportTransaction,
  type SupportFileMutation,
  type SupportTransactionResult,
} from './SupportTransaction';

export type ObjectSupportMode = 'editable' | 'locked' | 'removed';

const MODE_TO_CODE: Readonly<Record<ObjectSupportMode, SupportBinCode>> = {
  editable: 1,
  locked: 0,
  removed: 2,
};

export interface SupportMutationOptions {
  readonly workspaceRoot: string;
  readonly configRoot: string;
  readonly now?: Date;
}

export interface SetObjectSupportModeOptions extends SupportMutationOptions {
  readonly targetXmlPath: string;
  readonly mode: ObjectSupportMode;
}

export interface SetConfigurationChangesOptions extends SupportMutationOptions {
  readonly allowed: boolean;
}

export interface SupportMutationResult extends SupportTransactionResult {
  readonly previousText: string | undefined;
  readonly nextText: string | undefined;
  readonly changesForbidden: boolean;
}

function requireState(configRoot: string) {
  const state = readSupportProjectState(configRoot);
  if (!state) {
    throw new Error('Конфигурация не находится на поддержке: Ext/ParentConfigurations.bin не найден.');
  }
  return state;
}

function requireVendorCopy(configRoot: string, state: ReturnType<typeof requireState>): string {
  if (!state.vendorCopyExists) {
    throw new Error(
      `Не найдена копия конфигурации поставщика: ${supportVendorCopyPath(configRoot, state.document.header.configurationName)}. `
      + 'Без неё платформа не примет разрешение изменений.'
    );
  }
  return state.vendorCopyPath;
}

/**
 * Меняет режим поддержки объекта метаданных (0/1/2 в `.bin`). Если в
 * конфигурации стоял запрет изменений, он снимается — иначе новый режим не
 * подействует даже после перечитывания `.bin`.
 */
export function setObjectSupportMode(options: SetObjectSupportModeOptions): SupportMutationResult {
  const target = resolveSupportTarget(options.targetXmlPath);
  if (path.resolve(target.configRoot) !== path.resolve(options.configRoot)) {
    throw new Error('Объект не принадлежит указанному корню конфигурации.');
  }
  if (target.kind === 'configuration') {
    throw new Error(
      'Режим поддержки конфигурации меняется разрешением/запретом изменений или снятием конфигурации с поддержки.'
    );
  }
  if (!target.uuid) {
    throw new Error(`Не удалось определить uuid объекта: ${options.targetXmlPath}`);
  }
  const state = requireState(options.configRoot);
  const unlock = state.document.header.changesForbidden && options.mode !== 'locked';
  if (unlock) {
    requireVendorCopy(options.configRoot, state);
  }
  const modes = new Map<string, SupportBinCode>([[target.uuid, MODE_TO_CODE[options.mode]]]);
  const rewritten = rewriteSupportBin(state.binText, {
    modes,
    ...(unlock ? { changesForbidden: false, vendorCopyMatches: false } : {}),
  });
  /* c8 ignore next 3 -- state.binText уже разобран requireState */
  if (!rewritten.ok) {
    throw new Error(`ParentConfigurations.bin не распознан: ${rewritten.reason}`);
  }
  if (rewritten.missingUuids.length > 0) {
    throw new Error('Объект отсутствует в данных поддержки поставщика — его режим менять не требуется.');
  }
  if (!rewritten.changed) {
    return {
      backupDir: undefined,
      changedFiles: [],
      backups: [],
      previousText: state.binText,
      nextText: state.binText,
      changesForbidden: state.document.header.changesForbidden,
    };
  }
  const mutations: SupportFileMutation[] = [
    { kind: 'write-text', path: state.binPath, content: rewritten.text },
  ];
  const result = applySupportTransaction({
    workspaceRoot: options.workspaceRoot,
    configRoot: options.configRoot,
    label: `mode-${options.mode}`,
    mutations,
    now: options.now,
  });
  return {
    ...result,
    previousText: state.binText,
    nextText: rewritten.text,
    changesForbidden: unlock ? false : state.document.header.changesForbidden,
  };
}

/** Разрешает или запрещает изменения конфигурации на поддержке (флаг заголовка `.bin`). */
export function setConfigurationChangesAllowed(options: SetConfigurationChangesOptions): SupportMutationResult {
  const state = requireState(options.configRoot);
  if (options.allowed) {
    requireVendorCopy(options.configRoot, state);
  }
  const rewritten = rewriteSupportBin(state.binText, {
    changesForbidden: !options.allowed,
    vendorCopyMatches: options.allowed ? false : state.vendorCopyExists ? false : true,
  });
  /* c8 ignore next 3 -- state.binText уже разобран requireState */
  if (!rewritten.ok) {
    throw new Error(`ParentConfigurations.bin не распознан: ${rewritten.reason}`);
  }
  if (!rewritten.changed) {
    return {
      backupDir: undefined,
      changedFiles: [],
      backups: [],
      previousText: state.binText,
      nextText: state.binText,
      changesForbidden: state.document.header.changesForbidden,
    };
  }
  const result = applySupportTransaction({
    workspaceRoot: options.workspaceRoot,
    configRoot: options.configRoot,
    label: options.allowed ? 'allow-changes' : 'forbid-changes',
    mutations: [{ kind: 'write-text', path: state.binPath, content: rewritten.text }],
    now: options.now,
  });
  return {
    ...result,
    previousText: state.binText,
    nextText: rewritten.text,
    changesForbidden: !options.allowed,
  };
}

/**
 * Снимает конфигурацию с поддержки: пишет пустой `.bin` `{6,0,0,0,1,0}` и
 * удаляет копию поставщика `Ext/ParentConfigurations/`. Исходное состояние —
 * в бэкапе; платформа принимает такую выгрузку без данных поддержки.
 */
export function disableSupport(options: SupportMutationOptions): SupportMutationResult {
  const state = readSupportProjectState(options.configRoot);
  const binPath = supportBinPath(options.configRoot);
  const vendorDir = supportVendorDirPath(options.configRoot);
  const mutations: SupportFileMutation[] = [];
  if (state) {
    mutations.push({
      kind: 'write-text',
      path: binPath,
      content: buildEmptySupportBin(state.binText),
    });
  }
  if (fs.existsSync(vendorDir)) {
    mutations.push({ kind: 'delete', path: vendorDir });
  }
  if (mutations.length === 0) {
    return {
      backupDir: undefined,
      changedFiles: [],
      backups: [],
      previousText: undefined,
      nextText: undefined,
      changesForbidden: false,
    };
  }
  const result = applySupportTransaction({
    workspaceRoot: options.workspaceRoot,
    configRoot: options.configRoot,
    label: 'disable-support',
    mutations,
    now: options.now,
  });
  return {
    ...result,
    previousText: state?.binText,
    nextText: mutations.some((mutation) => mutation.kind === 'write-text')
      ? buildEmptySupportBin(state?.binText)
      : undefined,
    changesForbidden: false,
  };
}
