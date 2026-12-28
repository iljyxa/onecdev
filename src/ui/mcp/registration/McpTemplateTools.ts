/**
 * MCP-инструменты работы с макетами: табличные документы (MXL) и схемы
 * компоновки данных (СКД).
 *
 * Домен «template»: mxl_info, validate_mxl, compile_mxl, decompile_mxl,
 * skd_info, validate_skd, compile_skd, edit_skd.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod/v4';
import { resolveTypedTemplateContentPath } from '../McpPathResolvers';
import type { McpRegistrationDeps } from './McpRegistrationDeps';

export function registerTemplateTools(server: McpServer, deps: McpRegistrationDeps): void {
  const { paths, services, gate } = deps;

  server.registerTool(
    'onecdev_mxl_info',
    {
      title: 'Информация о MXL-макете',
      description: 'Области, параметры, текст и статистика MXL-макета. path: Справочники.X.Макет.Y или ОбщиеМакеты.X; withText.',
      inputSchema: z.object({
        path: z.string(),
        configuration: z.string().optional(),
        withText: z.boolean().optional(),
        maxParams: z.number().int().min(1).max(100).optional(),
        limit: z.number().int().min(1).max(1000).optional(),
        offset: z.number().int().min(0).optional(),
      }),
    },
    ({ path: canonical, configuration, ...rest }) => gate.wrap(() => {
      const templatePath = resolveTypedTemplateContentPath(paths.resolveIndexedNode(canonical, configuration), canonical, 'SpreadsheetDocument');
      return services.mxlTemplateService.info({ ...rest, templatePath });
    })
  );

  server.registerTool(
    'onecdev_validate_mxl',
    {
      title: 'Валидировать MXL-макет',
      description: 'Проверяет Template.xml табличного документа: строки, колонки, палитры, индексы (NaN/null), формулы, области. path: Справочники.X.Макет.Y или ОбщиеМакеты.X.',
      inputSchema: z.object({
        path: z.string(),
        configuration: z.string().optional(),
        detailed: z.boolean().optional(),
        maxErrors: z.number().int().min(1).max(500).optional(),
      }),
    },
    ({ path: canonical, configuration, ...rest }) => gate.wrap(() => {
      const templatePath = resolveTypedTemplateContentPath(paths.resolveIndexedNode(canonical, configuration), canonical, 'SpreadsheetDocument');
      return services.mxlTemplateService.validate({ ...rest, templatePath });
    })
  );

  server.registerTool(
    'onecdev_compile_mxl',
    {
      title: 'Скомпилировать MXL-макет',
      description: 'Перезаписывает существующий MXL Template.xml из JSON DSL definition. Новый макет — onecdev_add_template с templateType="Табличный документ".',
      inputSchema: z.object({
        path: z.string(),
        configuration: z.string().optional(),
        definition: z.any(),
      }),
      annotations: {
        destructiveHint: true,
      },
    },
    (args) => gate.wrap(() => {
      const target = paths.resolveIndexedNode(args.path, args.configuration);
      gate.assertNodeContentEditable(target.node);
      const outputPath = resolveTypedTemplateContentPath(target, args.path, 'SpreadsheetDocument');
      // args.definition имеет тип any (z.any()); сервис нормализует данные внутри.
      const result = services.mxlTemplateService.compile({ ...args, outputPath });
      // Сервис бросает исключение при провале (перехват в wrap); дошли сюда — успех.
      gate.afterMutationIfSucceeded(result.changedFiles);
      return result;
    })
  );

  server.registerTool(
    'onecdev_decompile_mxl',
    {
      title: 'Декомпилировать MXL-макет',
      description: 'Возвращает редактируемый JSON DSL существующего MXL Template.xml. path: Справочники.X.Макет.Y или ОбщиеМакеты.X.',
      inputSchema: z.object({
        path: z.string(),
        configuration: z.string().optional(),
      }),
    },
    ({ path: canonical, configuration }) => gate.wrap(() => {
      const templatePath = resolveTypedTemplateContentPath(paths.resolveIndexedNode(canonical, configuration), canonical, 'SpreadsheetDocument');
      return services.mxlTemplateService.decompile({ templatePath });
    })
  );

  server.registerTool(
    'onecdev_skd_info',
    {
      title: 'Информация о СКД',
      description: 'Наборы, запросы, поля, итоги, параметры и варианты СКД по каноническому path макета (Отчеты.X.Макет.ОсновнаяСхема).',
      inputSchema: z.object({
        path: z.string(),
        configuration: z.string().optional(),
        mode: z.enum(['overview', 'query', 'fields', 'calculated', 'resources', 'params', 'variant', 'full']).optional(),
        name: z.string().optional(),
        limit: z.number().int().min(1).max(1000).optional(),
        offset: z.number().int().min(0).optional(),
      }),
    },
    ({ path: canonical, configuration, ...rest }) => gate.wrap(() => {
      const templatePath = resolveTypedTemplateContentPath(paths.resolveIndexedNode(canonical, configuration), canonical, 'DataCompositionSchema');
      return services.dataCompositionSchemaService.info({ ...rest, templatePath });
    })
  );

  server.registerTool(
    'onecdev_validate_skd',
    {
      title: 'Валидировать СКД',
      description: 'Проверяет Template.xml СКД: XML, дубли наборов, полей и параметров. path: Отчеты.X.Макет.ОсновнаяСхема.',
      inputSchema: z.object({
        path: z.string(),
        configuration: z.string().optional(),
        detailed: z.boolean().optional(),
        maxErrors: z.number().int().min(1).max(500).optional(),
      }),
    },
    ({ path: canonical, configuration, ...rest }) => gate.wrap(() => {
      const templatePath = resolveTypedTemplateContentPath(paths.resolveIndexedNode(canonical, configuration), canonical, 'DataCompositionSchema');
      return services.dataCompositionSchemaService.validate({ ...rest, templatePath });
    })
  );

  server.registerTool(
    'onecdev_compile_skd',
    {
      title: 'Скомпилировать СКД',
      description: 'Перезаписывает существующую СКД Template.xml из JSON DSL definition. Новая СКД — onecdev_add_template с templateType="Схема компоновки данных".',
      inputSchema: z.object({
        path: z.string(),
        configuration: z.string().optional(),
        definition: z.any(),
      }),
      annotations: {
        destructiveHint: true,
      },
    },
    (args) => gate.wrap(() => {
      const target = paths.resolveIndexedNode(args.path, args.configuration);
      gate.assertNodeContentEditable(target.node);
      const outputPath = resolveTypedTemplateContentPath(target, args.path, 'DataCompositionSchema');
      const result = services.dataCompositionSchemaService.compile({ ...args, outputPath });
      // Сервис бросает исключение при провале (перехват в wrap); дошли сюда — успех.
      gate.afterMutationIfSucceeded(result.changedFiles);
      return result;
    })
  );

  server.registerTool(
    'onecdev_edit_skd',
    {
      title: 'Изменить СКД',
      description: 'Точечно редактирует Template.xml СКД: поля, итоги, параметры, запрос, выборку, фильтры, оформление. path: Отчеты.X.Макет.ОсновнаяСхема.',
      inputSchema: z.object({
        path: z.string(),
        configuration: z.string().optional(),
        operation: z.enum([
          'add-field',
          'add-total',
          'add-calculated-field',
          'add-parameter',
          'add-filter',
          'add-dataParameter',
          'add-order',
          'add-selection',
          'add-dataSetLink',
          'add-dataSet',
          'add-variant',
          'add-conditionalAppearance',
          'set-query',
          'patch-query',
          'set-outputParameter',
          'set-structure',
          'modify-field',
          'modify-filter',
          'modify-dataParameter',
          'modify-parameter',
          'rename-parameter',
          'reorder-parameters',
          'clear-selection',
          'clear-order',
          'clear-filter',
          'remove-field',
          'remove-total',
          'remove-calculated-field',
          'remove-parameter',
          'remove-filter',
        ]),
        value: z.string(),
        dataSet: z.string().optional(),
        variant: z.string().optional(),
        noSelection: z.boolean().optional(),
      }),
      annotations: {
        destructiveHint: true,
      },
    },
    ({ path: canonical, configuration, ...rest }) => gate.wrap(() => {
      const target = paths.resolveIndexedNode(canonical, configuration);
      gate.assertNodeContentEditable(target.node);
      const templatePath = resolveTypedTemplateContentPath(target, canonical, 'DataCompositionSchema');
      const result = services.dataCompositionSchemaService.edit({ ...rest, templatePath });
      // Сервис бросает исключение при провале (перехват в wrap); дошли сюда — успех.
      gate.afterMutationIfSucceeded(result.changedFiles);
      return result;
    })
  );
}
