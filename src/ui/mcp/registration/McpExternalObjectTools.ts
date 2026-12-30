/**
 * MCP-инструменты внешних объектов (EPF/ERF), встроенной справки и БСП.
 *
 * Домен «externalObject»: add_help, create_epf, create_erf,
 * validate_external_object, build_external_object, epf_bsp_init, epf_bsp_add_command.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod/v4';
import { resolveObjectXmlByCanonical } from '../McpPathResolvers';
import { workspaceWritePathHint } from './McpMutationGate';
import type { McpRegistrationDeps } from './McpRegistrationDeps';

export function registerExternalObjectTools(server: McpServer, deps: McpRegistrationDeps): void {
  const { paths, services, gate } = deps;
  const writePathHint = workspaceWritePathHint();

  server.registerTool(
    'onecdev_add_help',
    {
      title: 'Добавить встроенную справку',
      description: 'Создаёт Ext/Help.xml, Ext/Help/<lang>.html и IncludeHelpInContents у форм. path: Справочники.X.',
      inputSchema: z.object({
        path: z.string(),
        configuration: z.string().optional(),
        lang: z.string().optional(),
        title: z.string().optional(),
      }),
      annotations: {
        destructiveHint: true,
      },
    },
    ({ path: canonical, configuration, ...rest }) => gate.wrap(() => {
      gate.assertNodeEditable(paths.resolveNode(canonical, configuration));
      const objectPath = resolveObjectXmlByCanonical(paths, canonical, configuration);
      const result = services.externalObjectService.addHelp({ ...rest, objectPath });
      // Сервис бросает исключение при провале (перехват в wrap); дошли сюда — успех.
      gate.afterMutationIfSucceeded(result.changedFiles);
      return result;
    })
  );

  server.registerTool(
    'onecdev_create_epf',
    {
      title: 'Создать внешнюю обработку EPF',
      description: `Создаёт XML-исходники EPF: корневой XML, Ext и ObjectModule.bsl. ${writePathHint}`,
      inputSchema: z.object({
        name: z.string(),
        synonym: z.string().optional(),
        outputDir: z.string(),
      }),
      annotations: {
        destructiveHint: true,
      },
    },
    (args) => gate.wrap(() => {
      const target = gate.resolveWorkspaceWriteTarget(args.outputDir);
      const result = target.services.externalObjectService.createExternalDataProcessor({ ...args, outputDir: target.path });
      // Сервис бросает исключение при провале (перехват в wrap); дошли сюда — успех.
      gate.afterMutationIfSucceeded(result.changedFiles, true, target.services);
      return result;
    })
  );

  server.registerTool(
    'onecdev_create_erf',
    {
      title: 'Создать внешний отчёт ERF',
      description: `Создаёт XML-исходники ERF; withSkd — основную СКД. ${writePathHint}`,
      inputSchema: z.object({
        name: z.string(),
        synonym: z.string().optional(),
        outputDir: z.string(),
        withSkd: z.boolean().optional(),
      }),
      annotations: {
        destructiveHint: true,
      },
    },
    (args) => gate.wrap(() => {
      const target = gate.resolveWorkspaceWriteTarget(args.outputDir);
      const result = target.services.externalObjectService.createExternalReport({ ...args, outputDir: target.path });
      // Сервис бросает исключение при провале (перехват в wrap); дошли сюда — успех.
      gate.afterMutationIfSucceeded(result.changedFiles, true, target.services);
      return result;
    })
  );

  server.registerTool(
    'onecdev_validate_external_object',
    {
      title: 'Валидировать EPF/ERF XML',
      description: 'Проверяет XML EPF/ERF: InternalInfo, Properties, ChildObjects, ссылки и файлы.',
      inputSchema: z.object({
        objectPath: z.string(),
        detailed: z.boolean().optional(),
        maxErrors: z.number().int().min(1).max(500).optional(),
      }),
    },
    (args) => gate.wrap(() => {
      const objectPath = gate.resolveWorkspaceInputPath(args.objectPath, 'objectPath');
      return services.externalObjectService.validate({ ...args, objectPath });
    })
  );

  server.registerTool(
    'onecdev_build_external_object',
    {
      title: 'Собрать EPF/ERF из исходников',
      description: `Собирает .epf/.erf из XML-исходников Конфигуратором 1С; overwrite заменяет файл. ${writePathHint}`,
      inputSchema: z.object({
        objectPath: z.string(),
        outputFile: z.string(),
        overwrite: z.boolean().optional(),
      }),
      annotations: {
        destructiveHint: true,
      },
    },
    async (args) => gate.wrapAsync(async () => {
      const target = gate.resolveWorkspaceWriteTarget(args.outputFile);
      const objectPath = gate.resolveWorkspaceWritePathInScope(args.objectPath, target, 'objectPath');
      const result = await target.services.externalObjectService.buildExternalObject({
        objectPath,
        outputFile: target.path,
        overwrite: args.overwrite,
        projectRoot: target.rootPath,
      });
      gate.afterMutationIfSucceeded(result.changedFiles, true, target.services);
      return result;
    })
  );

  server.registerTool(
    'onecdev_epf_bsp_init',
    {
      title: 'Добавить регистрацию БСП',
      description: `Добавляет СведенияОВнешнейОбработке в ObjectModule.bsl и обработчик команды. ${writePathHint}`,
      inputSchema: z.object({
        objectPath: z.string(),
        kind: z.string(),
        targets: z.array(z.string()).optional(),
      }),
      annotations: {
        destructiveHint: true,
      },
    },
    (args) => gate.wrap(() => {
      const target = gate.resolveWorkspaceWriteTarget(args.objectPath);
      const result = target.services.externalObjectService.initBspRegistration({ ...args, objectPath: target.path });
      // Сервис бросает исключение при провале (перехват в wrap); дошли сюда — успех.
      gate.afterMutationIfSucceeded(result.changedFiles, true, target.services);
      return result;
    })
  );

  server.registerTool(
    'onecdev_epf_bsp_add_command',
    {
      title: 'Добавить команду БСП',
      description: `Добавляет команду БСП в СведенияОВнешнейОбработке и обработчик (серверный/клиентский/печатный). ${writePathHint}`,
      inputSchema: z.object({
        objectPath: z.string(),
        identifier: z.string(),
        commandType: z.string().optional(),
        presentation: z.string().optional(),
        formModulePath: z.string().optional(),
      }),
      annotations: {
        destructiveHint: true,
      },
    },
    (args) => gate.wrap(() => {
      const target = gate.resolveWorkspaceWriteTarget(args.objectPath);
      const formModulePath = args.formModulePath === undefined
        ? undefined
        : gate.resolveWorkspaceWritePathInScope(args.formModulePath, target, 'formModulePath');
      const result = target.services.externalObjectService.addBspCommand({
        ...args,
        objectPath: target.path,
        formModulePath,
      });
      // Сервис бросает исключение при провале (перехват в wrap); дошли сюда — успех.
      gate.afterMutationIfSucceeded(result.changedFiles, true, target.services);
      return result;
    })
  );
}
