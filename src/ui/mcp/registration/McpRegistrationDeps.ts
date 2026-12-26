/**
 * Общие зависимости доменных модулей регистрации MCP-инструментов.
 *
 * Собирается один раз в `V8McpServer.registerTools()` и передаётся в каждую
 * доменную фабрику `registerXxxTools(server, deps)`. Так все домены работают
 * с ОДНИМ экземпляром сервисов (`McpMetadataPathService`, `McpPropertyService`,
 * `MetadataMutationService`, `MetadataSourceFiles`) и ОДНИМ post-mutation шлюзом
 * `McpMutationGate`.
 */
import type { MetadataSourceFiles } from '../../../infra/fs/MetadataSourceFiles';
import type { ConfigurationXmlEditor } from '../../../infra/xml';
import type { MetadataMutationService } from '../../commands/metadata/MetadataMutationService';
import type { McpMetadataPathService } from '../McpMetadataPathService';
import type { McpPropertyService } from '../McpPropertyService';
import type { McpMutationGate } from './McpMutationGate';
import type { McpCommandServices } from './McpProjectScope';

export type { McpCommandServices } from './McpProjectScope';

/** Набор зависимостей, разделяемых всеми доменными модулями регистрации. */
export interface McpRegistrationDeps {
  readonly services: McpCommandServices;
  readonly xmlEditor: ConfigurationXmlEditor;
  readonly paths: McpMetadataPathService;
  readonly properties: McpPropertyService;
  readonly mutations: MetadataMutationService;
  readonly sourceFiles: MetadataSourceFiles;
  readonly gate: McpMutationGate;
}
