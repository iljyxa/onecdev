/**
 * MCP-инструмент чтения списка расширений, подключённых к базе проекта (read-only).
 *
 * Домен «database extensions»: list_database_extensions.
 * Здесь только схема/контракт и адаптация результата; чтение из базы идёт готовым
 * путём ExtensionCommandRunner.listConnectedDatabaseExtensions → CLI
 * list-db-extensions → infra/environment/ExtensionListParser.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod/v4';
import { planExtensionChoices, readConnectedExtensionFolderNames } from '../../../infra/environment';
import { listConnectedDatabaseExtensions } from '../../commands/ext/ExtensionCommandRunner';
import type { McpRegistrationDeps } from './McpRegistrationDeps';

export interface DatabaseExtensionToolsOptions {
  readonly listDatabaseExtensions?: typeof listConnectedDatabaseExtensions;
}

const DATABASE_EXTENSIONS_UNAVAILABLE_MESSAGE =
  'Не удалось получить список расширений из базы. Проверьте подключение к базе (env.json) и версию платформы — список расширений доступен начиная с 8.3.11.';

export function registerDatabaseExtensionTools(
  server: McpServer,
  deps: Pick<McpRegistrationDeps, 'services' | 'gate'>,
  options: DatabaseExtensionToolsOptions = {},
): void {
  const { services, gate } = deps;
  const listDatabaseExtensions = options.listDatabaseExtensions ?? listConnectedDatabaseExtensions;

  server.registerTool(
    'onecdev_list_database_extensions',
    {
      title: 'Расширения базы',
      description: 'Расширения базы проекта: имя и connectedToProject (наличие в src/cfe). Только чтение.',
      inputSchema: z.object({}),
      annotations: {
        destructiveHint: false,
      },
    },
    () => gate.wrapAsync(async () => {
      let names: string[] | undefined;
      try {
        names = await listDatabaseExtensions(
          services.workspaceFolder,
          services.outputChannel,
          services.projectSecretStorage,
          { silent: true }
        );
      } catch {
        // Причина сбоя может содержать путь/подключение — наружу отдаём общее сообщение.
        names = undefined;
      }
      if (names === undefined) {
        throw new Error(DATABASE_EXTENSIONS_UNAVAILABLE_MESSAGE);
      }
      const connected = readConnectedExtensionFolderNames(services.workspaceFolder.uri.fsPath);
      const plan = planExtensionChoices(names, connected);
      const selectable = new Set(plan.selectable);
      return {
        extensions: names.map((name) => ({
          name,
          connectedToProject: !selectable.has(name),
        })),
        total: names.length,
        allConnected: plan.allConnected,
      };
    })
  );
}
