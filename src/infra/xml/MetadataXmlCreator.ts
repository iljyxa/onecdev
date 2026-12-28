import { writeNewExportFile } from '../fs/NewExportFile';
import { describeFsError, removePathWithRetries } from '../fs/PathRemoval';
import * as fs from 'fs';
import * as path from 'path';
import { getMetaFolder, type MetaKind } from '../../domain/MetaTypes';
import { ConfigurationXmlEditor, type EditResult } from './ConfigurationXmlEditor';
import { resolveFormatRuleset } from './format/formatRegistry';
import { detectRootObjectKind, writeTextFilePreservingBomAndEol } from './XmlUtils';
import {
  buildBusinessProcessFlowchartXml,
  buildEmptyRightsXml,
  buildManagedFormXml,
  ensureTemplateContentFiles,
} from './creator/auxiliaryFileBuilders';
import { addChildToObjectXml, ensureAuxiliaryChildFiles } from './creator/childElementBuilders';
import {
  ensureEmptyFile,
  fail,
  getDefaultModulePaths,
  ok,
  resolveConfigFormatVersion,
  resolveObjectFormatVersion,
  resolveTemplateType,
  validateMetadataName,
  type AddChildMetadataOptions,
  type AddRootMetadataOptions,
  type TemplateType,
} from './creator/creatorShared';
import { buildRootObjectXml } from './creator/rootObjectBuilders';

export type { AddChildMetadataOptions, AddRootMetadataOptions, TemplateType };

/**
 * Создаёт минимально полноценные XML-исходники метаданных внутри выгрузки.
 * Нужен runtime-расширению, чтобы не зависеть от Python-скриптов 1С-скилов.
 */
export class MetadataXmlCreator {
  private readonly configEditor = new ConfigurationXmlEditor();

  addRootObject(options: AddRootMetadataOptions): EditResult {
    const validation = validateMetadataName(options.name);
    if (!validation.success) {
      return validation;
    }

    const folder = getMetaFolder(options.kind);
    if (!folder) {
      return fail(`Тип "${options.kind}" не поддерживает создание файлов.`);
    }

    const typeDir = path.join(options.configRoot, folder);
    const xmlPath = path.join(typeDir, `${options.name}.xml`);
    const objectDir = path.join(typeDir, options.name);
    if (fs.existsSync(xmlPath) || fs.existsSync(objectDir)) {
      if (this.isRootObjectRegistered(options.configRoot, options.kind, options.name)) {
        return fail(`Объект "${options.kind}.${options.name}" уже существует.`);
      }
      const existingPaths = [xmlPath, objectDir]
        .filter((candidate) => fs.existsSync(candidate))
        .map((candidate) => path.relative(options.configRoot, candidate).split(path.sep).join('/'));
      return fail(
        `Объект "${options.kind}.${options.name}" уже существует, но не зарегистрирован в Configuration.xml `
        + `(найдены осиротевшие файлы: ${existingPaths.join(', ')}). Удалите эти файлы или зарегистрируйте объект вручную.`
      );
    }

    try {
      fs.mkdirSync(typeDir, { recursive: true });
      const formatVersion = resolveConfigFormatVersion(options.configRoot);
      const ruleset = resolveFormatRuleset(formatVersion);
      // `resolveTemplateType` всегда возвращает значение, поэтому внутри ветки
      // CommonTemplate фолбэк недостижим. Вычисляем тип макета отдельно от
      // расширенного `TemplateType | undefined`, который нужен только генератору
      // корневого XML, — иначе появляется ветка, которую нечем покрыть.
      const commonTemplateType = resolveTemplateType(options.templateType);
      const templateType = options.kind === 'CommonTemplate' ? commonTemplateType : undefined;
      writeNewExportFile(xmlPath, buildRootObjectXml(options.kind, options.name, formatVersion, ruleset, templateType));

      const changedFiles = [xmlPath];
      if (options.kind === 'CommonTemplate') {
        changedFiles.push(...ensureTemplateContentFiles(objectDir, commonTemplateType, formatVersion, ruleset));
      }
      for (const modulePath of getDefaultModulePaths(options.kind, objectDir)) {
        ensureEmptyFile(modulePath);
        changedFiles.push(modulePath);
      }
      if (options.kind === 'CommonForm') {
        const formXmlPath = path.join(objectDir, 'Ext', 'Form.xml');
        writeNewExportFile(formXmlPath, buildManagedFormXml(formatVersion, ruleset));
        changedFiles.push(formXmlPath);
      }

      if (options.kind === 'Role') {
        const rightsPath = path.join(objectDir, 'Ext', 'Rights.xml');
        writeNewExportFile(rightsPath, buildEmptyRightsXml(formatVersion));
        changedFiles.push(rightsPath);
      }

      if (options.kind === 'BusinessProcess') {
        const flowchartPath = path.join(objectDir, 'Ext', 'Flowchart.xml');
        writeNewExportFile(flowchartPath, buildBusinessProcessFlowchartXml(formatVersion, ruleset));
        changedFiles.push(flowchartPath);
      }

      const configXmlPath = path.join(options.configRoot, 'Configuration.xml');
      const register = this.configEditor.addChildObject(configXmlPath, `${options.kind}.${options.name}`);
      if (!register.success) {
        this.removeCreatedRootObjectFiles(xmlPath, objectDir);
        return register;
      }

      return ok([...changedFiles, ...register.changedFiles]);
    } catch (error) {
      // Сбой записи/регистрации (в т.ч. исчерпанные повторы rename на Windows)
      // не должен оставлять файлы объекта без записи в Configuration.xml:
      // повторный вызов упёрся бы в «уже существует» и починить объект было бы нечем.
      this.removeCreatedRootObjectFiles(xmlPath, objectDir);
      return fail(
        `Не удалось создать объект "${options.kind}.${options.name}" (${describeFsError(error)}). `
        + 'Созданные файлы объекта удалены.'
      );
    }
  }

  private isRootObjectRegistered(configRoot: string, kind: MetaKind, name: string): boolean {
    const configXml = fs.readFileSync(path.join(configRoot, 'Configuration.xml'), 'utf-8');
    return configXml.includes(`<${kind}>${name}</${kind}>`);
  }

  private removeCreatedRootObjectFiles(xmlPath: string, objectDir: string): void {
    removePathWithRetries(xmlPath);
    removePathWithRetries(objectDir);
  }

  addChildElement(options: AddChildMetadataOptions): EditResult {
    const validation = validateMetadataName(options.name);
    if (!validation.success) {
      return validation;
    }
    if (!fs.existsSync(options.ownerObjectXmlPath)) {
      return fail(`Не найден XML владельца: ${options.ownerObjectXmlPath}`);
    }

    const formatVersion = resolveObjectFormatVersion(options.ownerObjectXmlPath);
    const ruleset = resolveFormatRuleset(formatVersion);
    const xml = fs.readFileSync(options.ownerObjectXmlPath, 'utf-8');
    const nextXml = addChildToObjectXml(xml, options, ruleset);
    if (!nextXml.changed) {
      return fail(nextXml.error);
    }

    writeTextFilePreservingBomAndEol(options.ownerObjectXmlPath, xml, nextXml.xml);
    const changedFiles = [options.ownerObjectXmlPath];
    // Корень владельца уже разобран addChildToObjectXml (иначе — fail выше), вид определён;
    // '' — только защита типа.
    /* c8 ignore next */
    const ownerKind = detectRootObjectKind(xml) ?? '';
    changedFiles.push(...ensureAuxiliaryChildFiles(options, formatVersion, ruleset, ownerKind));
    return ok(changedFiles);
  }
}
