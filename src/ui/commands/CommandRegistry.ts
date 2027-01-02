import { refreshWithProgress } from './operationProgress';
import type * as vscode from 'vscode';
import {
  registerProjectCommand,
  withProjectCommandRegistry,
  type ProjectCommandRegistry,
} from './ProjectCommandRegistry';
import { NATIVE_FORM_MENU_COMMANDS, nativeFormMenuCommandId } from '../views/universal/nativeFormMenu';
import type { DebugSessionController } from '../debug/DebugSessionController';
import type { BslDiagnosticsBaselineService } from '../../infra/bsl/BslDiagnosticsBaselineService';
import type { LspManager } from '../../lsp/LspManager';
import type { CommandServices } from './_shared';
import { registerAiMcpCommands } from './ai/AiMcpCommands';
import { registerConfigurationReportCommands } from './configuration/ConfigurationReportCommands';
import { registerPlatformCheckCommands } from './configuration/PlatformCheckCommands';
import { registerDbCommands } from './db/DbCommands';
import { registerExternalObjectCommands } from './external/ExternalObjectCommands';
import { registerFileCompareCommands } from './fileCompare/FileCompareController';
import { registerBorrowToExtensionCommand } from './ext/BorrowToExtensionCommand';
import { registerBslBaselineCommands } from './bsl/BslBaselineCommands';
import { registerCfFileCommands } from './ext/CfFileCommands';
import { registerCfeBatchCommands } from './ext/CfeBatchCommands';
import { registerCfeToolsCommands } from './ext/CfeToolsCommands';
import { registerExtensionCommands } from './ext/ExtensionCommands';
import { registerFormToolsCommands } from './form/FormToolsCommands';
import { registerFormatStringCommands } from './format/FormatStringCommand';
import { registerAddMetadataCommand } from './metadata/AddMetadataCommand';
import { registerMetadataReportCommands } from './metadata/MetadataReportCommands';
import { registerRemoveMetadataCommand } from './metadata/RemoveMetadataCommand';
import { registerOpenModuleCommands } from './open/OpenModuleCommand';
import { registerOpenTemplateContentCommand } from './open/OpenTemplateContentCommand';
import { registerOpenXmlCommand } from './open/OpenXmlCommand';
import { registerShowPropertiesCommand } from './properties/ShowPropertiesCommand';
import { registerInitializeProjectCommand } from './project/InitializeProjectCommand';
import { registerRepositoryCommands } from './repository/RepositoryCommands';
import { registerRepositoryLockStatusCommands } from './repository/RepositoryLockStatusCommands';
import { registerRepositoryHistoryCommands } from './repository/RepositoryHistoryCommands';
import { registerRoleRightsCommands } from './role/RoleRightsCommands';
import { registerRevealActiveModuleCommand } from './search/RevealActiveModuleCommand';
import { registerTreeSearchCommands } from './search/TreeSearchCommands';
import { registerInstallAiSkillsCommand } from './skills/InstallAiSkillsCommand';
import { registerStandaloneServerCommands } from './standalone/StandaloneServerCommands';
import { registerSupportCommands } from './support/SupportCommands';
import { registerQueryBuilderCommands } from './query/QueryBuilderCommands';
import { registerSubsystemToolsCommands } from './subsystem/SubsystemToolsCommands';
import { registerTemplateToolsCommands } from './template/TemplateToolsCommands';
import { registerMxlEditorCommands } from './template/MxlEditorCommands';

/**
 * Тонкий реестр команд: только связывает команды с конкретными регистраторами.
 */
export function registerCommands(
  context: vscode.ExtensionContext,
  services: CommandServices,
  debugController?: DebugSessionController,
  registry?: ProjectCommandRegistry,
): void {
  const registerAll = (): void => registerAllCommands(context, services, debugController);
  if (registry) {
    withProjectCommandRegistry(registry, registerAll);
  } else {
    registerAll();
  }
}

function registerAllCommands(
  context: vscode.ExtensionContext,
  services: CommandServices,
  debugController?: DebugSessionController,
): void {
  context.subscriptions.push(
    registerProjectCommand('onecdev.refresh', () => {
      return refreshWithProgress(services);
    })
  );

  const panel = services.universalPanelViewProvider;
  if (panel) {
    registerRevealActiveModuleCommand(context, services.treeProvider, panel);
    for (const action of NATIVE_FORM_MENU_COMMANDS) {
      context.subscriptions.push(registerProjectCommand(
        nativeFormMenuCommandId(action),
        (target: unknown) => panel.executeNativeFormMenuAction(action, target),
      ));
    }
  }

  registerOpenXmlCommand(context, services);
  registerConfigurationReportCommands(context, services);
  registerPlatformCheckCommands(context, services);
  registerOpenTemplateContentCommand(context, services);
  registerBorrowToExtensionCommand(context, services);
  registerCfeToolsCommands(context, services);
  registerOpenModuleCommands(context, services);
  registerShowPropertiesCommand(context, services);
  registerMetadataReportCommands(context, services);
  registerAddMetadataCommand(context, services);
  registerRemoveMetadataCommand(context, services);
  registerRoleRightsCommands(context, services);
  registerSubsystemToolsCommands(context, services);
  registerTemplateToolsCommands(context, services);
  registerMxlEditorCommands(context, services);
  registerExternalObjectCommands(context, services);
  registerFormToolsCommands(context, services);
  registerFormatStringCommands(context, services);
  registerTreeSearchCommands(context, services);
  registerFileCompareCommands(context, services);
  registerInitializeProjectCommand(context, services);
  registerAiMcpCommands(context, services);
  registerDbCommands(context, services, debugController);
  registerStandaloneServerCommands(context, services);
  registerQueryBuilderCommands(context, services);
  registerInstallAiSkillsCommand(context, services);
  registerExtensionCommands(context, services);
  registerCfFileCommands(context, services);
  registerSupportCommands(context, services);
  registerCfeBatchCommands(context, services);
  registerRepositoryCommands(context, services);
  registerRepositoryLockStatusCommands(context, services);
  registerRepositoryHistoryCommands(context, services);
  if (services.bslBaselineService && services.lspManager) {
    registerBslBaselineCommands(context, {
      get bslBaselineService() { return services.bslBaselineService as unknown as BslDiagnosticsBaselineService; },
      get lspManager() { return services.lspManager as unknown as LspManager; },
      get bslAnalyzerConfigService() { return services.bslAnalyzerConfigService; },
      get treeProvider() { return services.treeProvider; },
      get outputChannel() { return services.outputChannel; },
    });
  }
}

export { registerBslTemplateCommands } from './snippets/BslTemplateCommands';
export { registerSdblCommands } from './SdblCommands';
