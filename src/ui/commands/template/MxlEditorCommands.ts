import * as path from 'path';
import * as vscode from 'vscode';
import { readTemplateTypeFromXml } from '../../../infra/xml';
import { MetadataNode } from '../../tree/TreeNode';
import type { CommandServices, NodeArg } from '../_shared';

export const MXL_EDITOR_COMMAND_ID = 'onecdev.mxl.openEditor';

/** Регистрирует команду открытия визуального редактора MXL. */
export function registerMxlEditorCommands(
  context: Pick<vscode.ExtensionContext, 'subscriptions'>,
  services: Pick<CommandServices, 'mxlEditorViewProvider'>
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(MXL_EDITOR_COMMAND_ID, async (node: NodeArg | undefined) => {
      const descriptorPath = resolveDescriptorPath(node);
      if (descriptorPath === undefined) {
        await vscode.window.showWarningMessage('Выберите макет табличного документа.');
        return;
      }
      if (readTemplateTypeFromXml(descriptorPath) !== 'SpreadsheetDocument') {
        await vscode.window.showWarningMessage('Визуальный редактор доступен только для макетов типа «Табличный документ».');
        return;
      }
      const provider = services.mxlEditorViewProvider;
      if (provider === undefined) {
        await vscode.window.showWarningMessage('Визуальный редактор MXL недоступен.');
        return;
      }
      try {
        provider.show(nodeLabel(node, descriptorPath), descriptorPath);
      } catch (error) {
        await vscode.window.showWarningMessage(
          `Не удалось открыть MXL-макет: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    })
  );
}

function resolveDescriptorPath(node: NodeArg | undefined): string | undefined {
  if (!node?.xmlPath) {
    return undefined;
  }
  if (node.nodeKind !== 'Template' && node.nodeKind !== 'CommonTemplate') {
    return undefined;
  }
  return node.xmlPath;
}

function nodeLabel(node: NodeArg | undefined, descriptorPath: string): string {
  if (node instanceof MetadataNode) {
    return node.textLabel;
  }
  if (typeof node?.label === 'string' && node.label.length > 0) {
    return node.label;
  }
  return path.basename(descriptorPath, '.xml');
}
