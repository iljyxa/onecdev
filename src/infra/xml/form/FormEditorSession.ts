/**
 * Сессия визуального редактора формы: держит рабочую копию `Form.xml` и
 * модуля формы, стек undo/redo, защиту от внешнего изменения и согласованное
 * сохранение с сохранением BOM/EOL.
 */
import * as fs from 'fs';
import * as path from 'path';
import { writeTextFilePreservingBomAndEol } from '../XmlUtils';
import {
  addAttributeXml,
  addCommandXml,
  addElementXml,
  addParameterXml,
  bindEventXml,
  moveFormElementXml,
  removeAttributeXml,
  removeCommandXml,
  removeParameterXml,
  renameFormElementXml,
  setFormPropertyXml,
  unbindEventXml,
  updateAttributeXml,
  updateCommandXml,
  updateElementPropertyXml,
  updateParameterXml,
} from './FormEditorMutations';
import { ensureModuleHandler } from './FormModuleEditor';
import { removeElementXml } from './FormEditorXml';
import { buildFormSnapshot, formModulePath } from './FormEditorModel';
import {
  readFormXml,
  resolveFormXmlPath,
  writeNewTextFile,
} from './FormShared';
import {
  FormEditorConflictError,
  type FormEditorOperation,
  type FormEditorSaveResult,
  type FormEditorSnapshot,
} from './FormEditorTypes';

interface WorkingCopy {
  readonly xml: string;
  readonly moduleText: string;
}

export interface FormEditorSessionOptions {
  readonly formPath: string;
}

export class FormEditorSession {
  readonly formPath: string;
  readonly modulePath: string;
  private xml: string;
  private moduleText: string;
  private baselineXml: string;
  private baselineModule: string;
  private moduleExisted: boolean;
  private undoStack: WorkingCopy[] = [];
  private redoStack: WorkingCopy[] = [];

  constructor(options: FormEditorSessionOptions) {
    this.formPath = resolveFormXmlPath(options.formPath);
    this.modulePath = formModulePath(this.formPath);
    this.xml = readFormXml(this.formPath);
    this.moduleExisted = fs.existsSync(this.modulePath);
    this.moduleText = this.moduleExisted ? fs.readFileSync(this.modulePath, 'utf-8') : '';
    this.baselineXml = this.xml;
    this.baselineModule = this.moduleText;
  }

  get isDirty(): boolean {
    return this.xml !== this.baselineXml || this.moduleText !== this.baselineModule;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  snapshot(): FormEditorSnapshot {
    const base = buildFormSnapshot(this.formPath, this.xml, this.moduleText);
    return { ...base, dirty: this.isDirty, canUndo: this.canUndo, canRedo: this.canRedo };
  }

  hasExternalChange(): boolean {
    try {
      const diskXml = fs.readFileSync(this.formPath, 'utf-8');
      if (diskXml !== this.baselineXml) {
        return true;
      }
      if (fs.existsSync(this.modulePath)) {
        return fs.readFileSync(this.modulePath, 'utf-8') !== this.baselineModule;
      }
      return this.baselineModule !== '';
    } catch {
      return true;
    }
  }

  apply(operation: FormEditorOperation): FormEditorSnapshot {
    if (this.hasExternalChange()) {
      throw new FormEditorConflictError();
    }
    const before: WorkingCopy = { xml: this.xml, moduleText: this.moduleText };
    const next = this.mutate(before, operation);
    this.undoStack.push(before);
    this.redoStack = [];
    this.xml = next.xml;
    this.moduleText = next.moduleText;
    return this.snapshot();
  }

  private mutate(before: WorkingCopy, operation: FormEditorOperation): WorkingCopy {
    let xml = before.xml;
    let moduleText = before.moduleText;
    switch (operation.type) {
      case 'setFormProperty': {
        if (operation.patch.title !== undefined) {
          xml = setFormPropertyXml(xml, 'Title', operation.patch.title);
        }
        for (const [key, value] of Object.entries(operation.patch.properties ?? {})) {
          xml = setFormPropertyXml(xml, key, value);
        }
        break;
      }
      case 'addElement':
        xml = addElementXml(xml, operation.payload);
        break;
      case 'removeElement':
        xml = removeElementXml(xml, operation.element);
        break;
      case 'renameElement':
        xml = renameFormElementXml(xml, operation.element, operation.newName);
        break;
      case 'moveElement':
        xml = moveFormElementXml(xml, operation.element, operation.parent, operation.index);
        break;
      case 'updateElementProperty':
        xml = updateElementPropertyXml(xml, operation.payload);
        break;
      case 'bindEvent': {
        const bound = bindEventXml(xml, operation.payload);
        xml = bound.xml;
        if (operation.payload.createHandler !== false) {
          moduleText = ensureModuleHandler(moduleText, bound.handler, {
            scope: operation.payload.element ? 'element' : 'form',
            event: operation.payload.event,
          }).text;
        }
        break;
      }
      case 'unbindEvent':
        xml = unbindEventXml(xml, operation.payload);
        break;
      case 'addAttribute':
        xml = addAttributeXml(xml, operation.payload);
        break;
      case 'updateAttribute':
        xml = updateAttributeXml(xml, operation.payload);
        break;
      case 'removeAttribute':
        xml = removeAttributeXml(xml, operation.name);
        break;
      case 'addCommand':
        xml = addCommandXml(xml, operation.payload);
        break;
      case 'updateCommand':
        xml = updateCommandXml(xml, operation.payload);
        break;
      case 'removeCommand':
        xml = removeCommandXml(xml, operation.name);
        break;
      case 'addParameter':
        xml = addParameterXml(xml, operation.payload);
        break;
      case 'updateParameter':
        xml = updateParameterXml(xml, operation.payload);
        break;
      case 'removeParameter':
        xml = removeParameterXml(xml, operation.name);
        break;
    }
    return { xml, moduleText };
  }

  undo(): FormEditorSnapshot {
    const previous = this.undoStack.pop();
    if (!previous) {
      return this.snapshot();
    }
    this.redoStack.push({ xml: this.xml, moduleText: this.moduleText });
    this.xml = previous.xml;
    this.moduleText = previous.moduleText;
    return this.snapshot();
  }

  redo(): FormEditorSnapshot {
    const next = this.redoStack.pop();
    if (!next) {
      return this.snapshot();
    }
    this.undoStack.push({ xml: this.xml, moduleText: this.moduleText });
    this.xml = next.xml;
    this.moduleText = next.moduleText;
    return this.snapshot();
  }

  reload(): FormEditorSnapshot {
    this.xml = readFormXml(this.formPath);
    this.moduleExisted = fs.existsSync(this.modulePath);
    this.moduleText = this.moduleExisted ? fs.readFileSync(this.modulePath, 'utf-8') : '';
    this.baselineXml = this.xml;
    this.baselineModule = this.moduleText;
    this.undoStack = [];
    this.redoStack = [];
    return this.snapshot();
  }

  discard(): FormEditorSnapshot {
    this.xml = this.baselineXml;
    this.moduleText = this.baselineModule;
    this.undoStack = [];
    this.redoStack = [];
    return this.snapshot();
  }

  save(): FormEditorSaveResult {
    if (this.hasExternalChange()) {
      throw new FormEditorConflictError();
    }
    const changedFiles: string[] = [];
    if (this.xml !== this.baselineXml) {
      writeTextFilePreservingBomAndEol(this.formPath, this.baselineXml, this.xml);
      this.xml = fs.readFileSync(this.formPath, 'utf-8');
      this.baselineXml = this.xml;
      changedFiles.push(this.formPath);
    }
    if (this.moduleText !== this.baselineModule) {
      if (this.moduleExisted) {
        writeTextFilePreservingBomAndEol(this.modulePath, this.baselineModule, this.moduleText);
      } else {
        fs.mkdirSync(path.dirname(this.modulePath), { recursive: true });
        writeNewTextFile(this.modulePath, this.moduleText);
        this.moduleExisted = true;
      }
      this.moduleText = fs.readFileSync(this.modulePath, 'utf-8');
      this.baselineModule = this.moduleText;
      changedFiles.push(this.modulePath);
    }
    return { changedFiles };
  }
}
