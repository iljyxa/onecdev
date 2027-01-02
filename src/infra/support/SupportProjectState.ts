import * as fs from 'fs';
import * as path from 'path';
import { isCanonicalEmptySupportBin, parseSupportBinDocument, type SupportBinDocument } from './SupportBinEditor';

export const SUPPORT_BIN_REL = 'Ext/ParentConfigurations.bin';
export const SUPPORT_VENDOR_DIR_REL = 'Ext/ParentConfigurations';

export function supportBinPath(configRoot: string): string {
  return path.join(configRoot, 'Ext', 'ParentConfigurations.bin');
}

export function supportVendorDirPath(configRoot: string): string {
  return path.join(configRoot, 'Ext', 'ParentConfigurations');
}

function assertSafeConfigurationName(configurationName: string): string {
  if (!configurationName || configurationName === '.' || configurationName === '..'
    || configurationName.includes('/') || configurationName.includes('\\') || configurationName.includes('\0')) {
    throw new Error(`Недопустимое имя конфигурации в ParentConfigurations.bin: "${configurationName}"`);
  }
  return configurationName;
}

/** Копия поставщика лежит под именем конфигурации (`"<имя>"` в заголовке `.bin`). */
export function supportVendorCopyPath(configRoot: string, configurationName: string): string {
  return path.join(supportVendorDirPath(configRoot), `${assertSafeConfigurationName(configurationName)}.cf`);
}

export interface SupportProjectState {
  readonly binPath: string;
  readonly binText: string;
  readonly document: SupportBinDocument;
  readonly vendorCopyPath: string;
  readonly vendorCopyExists: boolean;
}

/** Читает данные поддержки проекта; `undefined` — файла поддержки нет. */
export function readSupportProjectState(configRoot: string): SupportProjectState | undefined {
  const binPath = supportBinPath(configRoot);
  if (!fs.existsSync(binPath)) {
    return undefined;
  }
  const binText = fs.readFileSync(binPath, 'utf-8');
  if (isCanonicalEmptySupportBin(binText)) {
    return undefined;
  }
  const parsed = parseSupportBinDocument(binText);
  if (!parsed.ok) {
    throw new Error(`ParentConfigurations.bin не распознан: ${parsed.reason}`);
  }
  const vendorCopyPath = supportVendorCopyPath(configRoot, parsed.document.header.configurationName);
  return {
    binPath,
    binText,
    document: parsed.document,
    vendorCopyPath,
    vendorCopyExists: fs.existsSync(vendorCopyPath),
  };
}
