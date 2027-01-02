import type { ReportProgress } from '../../domain/OperationProgress';
import type * as vscode from 'vscode';
import type { UnloadedChangesScanner } from '../../infra/cache/UnloadedChangesScanner';
import type { ChangedConfiguration } from '../../infra/fs/ConfigurationChangeDetector';
import type { CfeBorrowService } from '../../infra/cfe/CfeBorrowService';
import type { CfeDiffService } from '../../infra/cfe/CfeDiffService';
import type { CfePatchMethodService } from '../../infra/cfe/CfePatchMethodService';
import type { RepositoryService } from '../../infra/repository/RepositoryService';
import type { RepositoryHistoryService } from '../../infra/repository/history/RepositoryHistoryService';
import type { ProjectEnvironmentService, ProjectSecretStorage } from '../../infra/environment';
import type { RoleRightsService } from '../../infra/role';
import type { AiSkillsInstaller } from '../../infra/skills/AiSkillsInstaller';
import type { StandaloneServerService } from '../../infra/standalone';
import type { SupportInfoService } from '../../infra/support/SupportInfoService';
import type { ConfigurationOperationGuard } from '../../infra/process/ConfigurationOperationGuard';
import type {
  ConfigurationInfoService,
  ConfigurationScaffoldService,
  ConfigurationValidationService,
  CommandInterfaceService,
  DataCompositionSchemaService,
  ExternalObjectService,
  FormToolsService,
  MetadataInfoService,
  MetadataValidationService,
  MetadataXmlCreator,
  MetadataXmlRemover,
  MxlTemplateService,
  SubsystemToolsService,
  SubsystemXmlService,
} from '../../infra/xml';
import type { BslAnalyzerConfigService } from '../../infra/environment';
import type { BslDiagnosticsBaselineService } from '../../infra/bsl/BslDiagnosticsBaselineService';
import type { LspManager } from '../../lsp/LspManager';
import type { MetadataTreeProvider } from '../tree/MetadataTreeProvider';
import type { MetadataNode } from '../tree/TreeNode';
import type { PropertiesViewProvider } from '../views/properties/PropertiesViewProvider';
import type { RepositoryCommitViewProvider } from '../views/RepositoryCommitViewProvider';
import type { RepositoryConnectionViewProvider } from '../views/RepositoryConnectionViewProvider';
import type { RepositoryHistoryViewProvider } from '../views/repositoryHistory/RepositoryHistoryViewProvider';
import type { ProjectEnvironmentViewProvider } from '../views/environment/ProjectEnvironmentViewProvider';
import type { AiMcpViewProvider } from '../views/ai/AiMcpViewProvider';
import type { StandaloneServerViewProvider } from '../views/standalone/StandaloneServerViewProvider';
import type { QueryBuilderViewProvider } from '../views/queryBuilder/QueryBuilderViewProvider';
import type { SkdEditorViewProvider } from '../views/skd/SkdEditorViewProvider';
import type { SubsystemEditorViewProvider } from '../views/subsystem/SubsystemEditorViewProvider';
import type { UniversalPanelProcessingState, UniversalPanelViewProvider } from '../views/universal/UniversalPanelViewProvider';
import type { FormatStringViewProvider } from '../views/formatString/FormatStringViewProvider';
import type { MxlEditorViewProvider } from '../views/mxl/MxlEditorViewProvider';
import type { FormEditorViewProvider } from '../views/formEditor/FormEditorViewProvider';
import type { FileCompareController } from './fileCompare/FileCompareController';
import type { DebugSessionController } from '../debug/DebugSessionController';
import type { PlatformDiagnosticsPublisher } from '../diagnostics/PlatformDiagnosticsPublisher';

export type NodeArg = MetadataNode | { xmlPath?: string; nodeKind?: string; label?: string };

export interface CommandServices {
  treeProvider: MetadataTreeProvider;
  workspaceFolder: vscode.WorkspaceFolder;
  metadataXmlCreator: MetadataXmlCreator;
  metadataXmlRemover: MetadataXmlRemover;
  configurationInfoService: ConfigurationInfoService;
  configurationScaffoldService: ConfigurationScaffoldService;
  configurationValidationService: ConfigurationValidationService;
  metadataInfoService: MetadataInfoService;
  metadataValidationService: MetadataValidationService;
  subsystemToolsService: SubsystemToolsService;
  subsystemXmlService: SubsystemXmlService;
  commandInterfaceService: CommandInterfaceService;
  mxlTemplateService: MxlTemplateService;
  dataCompositionSchemaService: DataCompositionSchemaService;
  externalObjectService: ExternalObjectService;
  formToolsService: FormToolsService;
  cfeBorrowService: CfeBorrowService;
  cfeDiffService: CfeDiffService;
  cfePatchMethodService: CfePatchMethodService;
  roleRightsService: RoleRightsService;
  reloadEntries: (report?: ReportProgress) => void | Promise<void>;
  propertiesViewProvider: PropertiesViewProvider;
  subsystemEditorViewProvider: SubsystemEditorViewProvider;
  outputChannel: vscode.OutputChannel;
  supportService?: SupportInfoService;
  repositoryService: RepositoryService;
  projectSecretStorage: ProjectSecretStorage;
  projectEnvironmentService: ProjectEnvironmentService;
  repositoryConnectionViewProvider: RepositoryConnectionViewProvider;
  repositoryCommitViewProvider: RepositoryCommitViewProvider;
  repositoryHistoryService: RepositoryHistoryService;
  repositoryHistoryViewProvider: RepositoryHistoryViewProvider;
  bslAnalyzerConfigService: BslAnalyzerConfigService;
  bslBaselineService?: BslDiagnosticsBaselineService;
  lspManager?: LspManager;
  projectEnvironmentViewProvider: ProjectEnvironmentViewProvider;
  aiMcpViewProvider?: AiMcpViewProvider;
  universalPanelViewProvider?: UniversalPanelViewProvider;
  formatStringViewProvider?: FormatStringViewProvider;
  mxlEditorViewProvider?: MxlEditorViewProvider;
  formEditorViewProvider: FormEditorViewProvider;
  skdEditorViewProvider?: SkdEditorViewProvider;
  fileCompareController?: FileCompareController;
  debugSessionController?: DebugSessionController;
  standaloneServerService: StandaloneServerService;
  standaloneServerViewProvider: StandaloneServerViewProvider;
  queryBuilderViewProvider: QueryBuilderViewProvider;
  aiSkillsInstaller: AiSkillsInstaller;
  refreshChangedConfigurationState: () => void;
  /** Пересчитывает readonly открытых вкладок после изменения режимов поддержки/файлов. */
  refreshReadonlyStates?: () => void;
  markChangedConfigurationByFiles: (filePaths: string[]) => void;
  /** Актуальная проверка выгрузок на диске по запросу команды. */
  getChangedConfigurations: () => ChangedConfiguration[];
  scanUnloadedChanges: UnloadedChangesScanner['scan'];
  markConfigurationsClean: (rootPaths: string[]) => void;
  suppressConfigurationReloadForFiles: (filePaths: string[]) => void;
  revealTreeNode: (predicate: (node: MetadataNode) => boolean, rootPath?: string) => Promise<boolean>;
  setTreeMessage: (message: string | undefined) => void;
  setTreeProcessingState: (state: UniversalPanelProcessingState) => void;
  refreshActionsView: () => void;
  configurationOperationGuard: ConfigurationOperationGuard;
  /** Оконная коллекция диагностик платформы 1С (отдельно от bsl-analyzer). */
  platformDiagnosticsPublisher: PlatformDiagnosticsPublisher;
  /** Проверка владельца пути перед записью по актуальной топологии папок окна. */
  assertProjectWriteTarget?: (
    targetPath: string,
    options?: { readonly replaceDirectory?: boolean }
  ) => void;
}
