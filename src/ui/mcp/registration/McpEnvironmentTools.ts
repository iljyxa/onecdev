/**
 * MCP-инструменты настройки окружения проекта: несекретные параметры env.json
 * и пароль подключения в SecretStorage. Границы workspace проверяются по
 * целевому env.json проекта (симлинк наружу отклоняется), секрет не возвращается
 * в ответах и не попадает в ошибки/журнал.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as path from 'path';
import * as z from 'zod/v4';
import { pathKey } from '../../../infra/fs/PathKey';
import type { McpRegistrationDeps } from './McpRegistrationDeps';

export function registerEnvironmentTools(server: McpServer, deps: McpRegistrationDeps): void {
  const { services, gate } = deps;
  const resolveProjectEnvFile = () => {
    const projectRoot = services.workspaceFolder.uri.fsPath;
    const target = gate.resolveWorkspaceWriteTarget(path.join(projectRoot, 'env.json'));
    if (pathKey(target.rootPath) !== pathKey(projectRoot)) {
      throw new Error(
        `Файл env.json проекта «${projectRoot}» указывает на другой проект рабочей области (${target.rootPath}): операция отклонена.`
      );
    }
    return target;
  };

  server.registerTool(
    'onecdev_get_environment',
    {
      title: 'Настройки окружения проекта',
      description: 'Настройки env.json проекта: ibConnection, dbUser, platformPath, v8Version и dbPasswordSet; сам пароль не возвращается.',
      inputSchema: z.object({}),
      annotations: {
        destructiveHint: false,
      },
    },
    () => gate.wrapAsync(async () => {
      const target = resolveProjectEnvFile();
      return {
        envPath: target.path,
        settings: await target.services.projectEnvironmentService.getLaunchSettings(),
      };
    })
  );

  server.registerTool(
    'onecdev_set_environment',
    {
      title: 'Настроить окружение проекта',
      description: 'Записывает несекретные ibConnection, dbUser, platformPath, v8Version в env.json (прочие поля и формат сохраняются; платформы — только установленные). Смена ibConnection/dbUser сбрасывает пароль; пароль в env.json не пишется — onecdev_set_db_password.',
      inputSchema: z.object({
        ibConnection: z.string().optional(),
        dbUser: z.string().optional(),
        platformPath: z.string().optional(),
        v8Version: z.string().optional(),
      }),
      annotations: {
        destructiveHint: true,
      },
    },
    async ({ ibConnection, dbUser, platformPath, v8Version }) => gate.wrapAsync(async () => {
      if (ibConnection === undefined && dbUser === undefined && platformPath === undefined && v8Version === undefined) {
        throw new Error('Укажите хотя бы одно поле: ibConnection, dbUser, platformPath или v8Version.');
      }
      const target = resolveProjectEnvFile();
      const settings = await target.services.projectEnvironmentService.updateLaunchSettings({
        ibConnection,
        dbUser,
        platformPath,
        v8Version,
      });
      return { envPath: target.path, settings };
    })
  );

  server.registerTool(
    'onecdev_set_db_password',
    {
      title: 'Сохранить пароль базы в SecretStorage',
      description: 'Сохраняет пароль базы в SecretStorage проекта; пустая строка очищает и удаляет legacy --db-pwd. Значение пароля не возвращается и не логируется (ответ: dbPasswordSet), в env.json не пишется.',
      inputSchema: z.object({
        password: z.string(),
      }),
      annotations: {
        destructiveHint: true,
      },
    },
    ({ password }) => gate.wrapAsync(async () => {
      const target = resolveProjectEnvFile();
      const dbPasswordSet = await target.services.projectEnvironmentService.setDbPassword(password);
      return { dbPasswordSet };
    })
  );
}
