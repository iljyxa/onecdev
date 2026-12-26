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
      description: [
        'Возвращает настройки подключения проекта из env.json: ibConnection (--ibconnection),',
        'dbUser (--db-user), platformPath (--path), v8Version (--v8version) и признак',
        'сохранённого пароля dbPasswordSet. Сам пароль не возвращается.',
      ].join(' '),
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
      description: [
        'Записывает несекретные настройки подключения в env.json проекта: ibConnection (--ibconnection),',
        'dbUser (--db-user), platformPath (--path), v8Version (--v8version).',
        'Переданные поля заменяются, остальные и формат файла сохраняются.',
        'Смена ibConnection или dbUser сбрасывает сохранённый пароль; platformPath и v8Version допустимы только из установленных платформ 1С.',
        'Пароль в env.json не пишется — используйте onecdev_set_db_password.',
      ].join(' '),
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
      description: [
        'Сохраняет пароль подключения к информационной базе в защищённом хранилище SecretStorage для проекта.',
        'Пустая строка или пробелы удаляют сохранённый пароль. Явная смена или очистка затирает legacy-поле --db-pwd в env.json.',
        'Значение пароля не возвращается и не пишется в журнал: в ответе только dbPasswordSet; в env.json пароль не записывается.',
      ].join(' '),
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
