/**
 * MCP-инструмент синтаксического контроля и проверки конфигурации платформой
 * 1С (`/CheckModules`, `/CheckConfig`). Неинтерактивный: работает во временной
 * файловой ИБ, проект и база не изменяются, UI не показывается.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod/v4';
import {
  runPlatformCheck,
  selectPlatformCheckV8Path,
} from '../../../infra/platform';
import type { McpRegistrationDeps } from './McpRegistrationDeps';
import type { McpCommandServices } from './McpProjectScope';

export const PLATFORM_CHECK_TOOL_NAME = 'onecdev_check_platform';

export interface PlatformCheckToolsOptions {
  readonly runCheck?: typeof runPlatformCheck;
}

/** Сервисы, необходимые MCP-инструменту проверки платформой. */
export type PlatformCheckServices = Pick<
  McpCommandServices,
  'workspaceFolder' | 'configurationOperationGuard' | 'projectEnvironmentService'
>;

export function registerPlatformCheckTools(
  server: McpServer,
  deps: Pick<McpRegistrationDeps, 'services' | 'gate'>,
  options: PlatformCheckToolsOptions = {},
): void {
  const { services, gate } = deps;
  const runCheck = options.runCheck ?? runPlatformCheck;

  server.registerTool(
    PLATFORM_CHECK_TOOL_NAME,
    {
      title: 'Проверка платформой 1С',
      description: '/CheckModules или /CheckConfig платформой 1С во временной ИБ: диагностики relativePath/line/column; проект и база не меняются.',
      inputSchema: z.object({
        mode: z.enum(['syntax', 'configuration']).optional(),
        target: z.enum(['cf', 'cfe']).optional(),
        extension: z.string().optional(),
        v8Path: z.string().optional(),
      }),
      annotations: {
        destructiveHint: false,
      },
    },
    (args) => gate.wrapAsync(async () => {
      const mode = args.mode ?? 'configuration';
      const extension = args.extension?.trim() ?? '';
      if (args.extension !== undefined && !extension) {
        throw new Error('Для расширения укажите extension (имя расширения из src/cfe).');
      }
      const target = args.target ?? (extension ? 'cfe' : 'cf');
      if (target === 'cfe' && !extension) {
        throw new Error('Для проверки расширения укажите extension (имя расширения из src/cfe).');
      }
      if (target === 'cf' && extension) {
        throw new Error('Параметр extension допустим только при target="cfe".');
      }

      const acquired = services.configurationOperationGuard.tryAcquireOrHeldBy('Проверка платформой 1С');
      if (!acquired.acquired) {
        throw new Error(`Операция уже выполняется: ${acquired.heldBy}. Дождитесь её завершения.`);
      }
      try {
        const v8Path = await resolveV8Path(services, args.v8Path);
        const result = await runCheck({
          v8Path,
          projectRoot: services.workspaceFolder.uri.fsPath,
          mode,
          target,
          ...(extension ? { extensionName: extension } : {}),
        });
        const errors = result.diagnostics.filter((item) => item.severity === 'error').length;
        return {
          mode: result.mode,
          target: result.target,
          ...(result.extensionName ? { extensionName: result.extensionName } : {}),
          configRoot: result.configRoot,
          clean: result.clean,
          errors,
          warnings: result.diagnostics.length - errors,
          diagnostics: result.diagnostics,
        };
      } finally {
        acquired.lease.release();
      }
    })
  );
}

async function resolveV8Path(services: PlatformCheckServices, explicit: string | undefined): Promise<string> {
  const trimmed = explicit?.trim();
  if (trimmed) {
    return trimmed;
  }
  const settings = await services.projectEnvironmentService.getLaunchSettings();
  return selectPlatformCheckV8Path(settings.platformPath, settings.v8Version);
}
