/**
 * MCP-инструменты управляемых форм.
 *
 * Домен «form»: form_info, validate_form, add_form, remove_form,
 * compile_form, edit_form.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod/v4';
import {
  documentedDsl,
  formCompileDefinitionSchema,
  formEditDefinitionSchema,
} from '../../../infra/mcp/DslSchemas';
import {
  resolveFormXmlByCanonical,
  resolveObjectFormNodeByCanonical,
  resolveOwnerObjectXmlByCanonical,
} from '../McpPathResolvers';
import { resolveFormBodyFromNode } from '../../tree/formNodePaths';
import type { McpRegistrationDeps } from './McpRegistrationDeps';

/**
 * Путь тела формы берётся двумя формами записи, и это не разнобой конвенций.
 * Read-only инструменты (`form_info`, `validate_form`) зовут
 * `resolveFormXmlByCanonical` — им узел не нужен ни для чего, кроме деривации.
 * Мутирующим (`compile_form`, `edit_form`, `remove_form`) узел нужен отдельно,
 * для `gate.assertNodeContentEditable`, поэтому они резолвят его ОДИН раз и дальше
 * зовут `resolveFormBodyFromNode`; свести их к первой форме значило бы вернуть
 * второй скан индекса дерева ради того же самого узла.
 */
export function registerFormTools(server: McpServer, deps: McpRegistrationDeps): void {
  const { paths, services, gate } = deps;

  server.registerTool(
    'onecdev_form_info',
    {
      title: 'Информация о форме',
      description: 'Структура управляемой формы: элементы, реквизиты, команды, события. path: Справочники.Контрагенты.Форма.ФормаСписка или ОбщиеФормы.X.',
      inputSchema: z.object({
        path: z.string(),
        configuration: z.string().optional(),
        expand: z.string().optional(),
        limit: z.number().int().min(1).max(1000).optional(),
        offset: z.number().int().min(0).optional(),
      }),
    },
    ({ path: canonical, configuration, ...rest }) => gate.wrap(() => {
      const formPath = resolveFormXmlByCanonical(paths, canonical, configuration);
      return services.formToolsService.info({ ...rest, formPath });
    })
  );

  server.registerTool(
    'onecdev_validate_form',
    {
      title: 'Валидировать форму',
      description: 'Проверяет Form.xml: версию, уникальность ID в пространствах нумерации (BaseForm исключается), DataPath, события, типы. path формы.',
      inputSchema: z.object({
        path: z.string(),
        configuration: z.string().optional(),
        detailed: z.boolean().optional(),
        maxErrors: z.number().int().min(1).max(500).optional(),
      }),
    },
    ({ path: canonical, configuration, ...rest }) => gate.wrap(() => {
      const formPath = resolveFormXmlByCanonical(paths, canonical, configuration);
      return services.formToolsService.validate({ ...rest, formPath });
    })
  );

  server.registerTool(
    'onecdev_add_form',
    {
      title: 'Добавить форму',
      description: 'Создаёт управляемую форму (Forms/<Имя>.xml, Form.xml, Module.bsl) и регистрирует в ChildObjects. parentPath объекта, name формы; synonym и comment сразу в дескриптор.',

      inputSchema: z.object({
        parentPath: z.string(),
        name: z.string(),
        configuration: z.string().optional(),
        purpose: z.string().optional(),
        synonym: z.string().optional(),
        comment: z.string().optional(),
        setDefault: z.boolean().optional(),
        autoFill: z.boolean().optional(),
      }),
      annotations: {
        destructiveHint: true,
      },
    },
    ({ parentPath, name, configuration, ...rest }) => gate.wrap(() => {
      const owner = resolveOwnerObjectXmlByCanonical(paths, parentPath, configuration);
      const objectPath = owner.xmlPath;
      if (!objectPath) {
        throw new Error(`У узла "${parentPath}" нет XML-файла.`);
      }
      gate.assertNodeEditable(owner);
      const result = services.formToolsService.addForm({ ...rest, objectPath, formName: name });
      // Сервис бросает исключение при провале (перехват в wrap); дошли сюда — успех.
      gate.afterMutationIfSucceeded(result.changedFiles);
      return result;
    })
  );

  server.registerTool(
    'onecdev_remove_form',
    {
      title: 'Удалить форму',
      description: 'Удаляет форму: каталог, Forms/<Имя>.xml, ChildObjects и DefaultForm. path: Справочники.Контрагенты.Форма.ФормаСписка.',
      inputSchema: z.object({
        path: z.string(),
        configuration: z.string().optional(),
      }),
      annotations: {
        destructiveHint: true,
      },
    },
    ({ path: canonical, configuration }) => gate.wrap(() => {
      // Порядок сохранён прежний: вид узла проверяется ДО блокировки — общая форма и
      // не-формовые пути отбиваются раньше, чем спрашивается поддержка/хранилище.
      const { node, ownerObjectXmlPath, formName } = resolveObjectFormNodeByCanonical(paths, canonical, configuration);
      gate.assertNodeEditable(node);
      const result = services.formToolsService.removeForm({
        objectPath: ownerObjectXmlPath,
        formName,
      });
      // Сервис бросает исключение при провале (перехват в wrap); дошли сюда — успех.
      gate.afterMutationIfSucceeded(result.changedFiles);
      return result;
    })
  );

  server.registerTool(
    'onecdev_compile_form',
    {
      title: 'Скомпилировать форму',
      description: 'Перезаписывает Form.xml из JSON DSL definition целиком. Новую форму создавай через onecdev_add_form. JSON Schema: onecdev_get_dsl_schema(kind="form"). path существующей формы.',
      inputSchema: z.object({
        path: z.string(),
        configuration: z.string().optional(),
        definition: documentedDsl(formCompileDefinitionSchema, 'form').optional(),
        fromObject: z.boolean().optional(),
      }),
      annotations: {
        destructiveHint: true,
      },
    },
    ({ path: canonical, configuration, ...rest }) => gate.wrap(() => {
      // Узел резолвится один раз: порядок «блокировка → вид узла» тот же, что раньше,
      // но без повторного скана индекса дерева ради того же самого узла.
      const node = paths.resolveNode(canonical, configuration);
      gate.assertNodeContentEditable(node);
      const outputPath = resolveFormBodyFromNode(node, canonical);
      const result = services.formToolsService.compile({ ...rest, outputPath });
      // Сервис бросает исключение при провале (перехват в wrap); дошли сюда — успех.
      gate.afterMutationIfSucceeded(result.changedFiles);
      return result;
    })
  );

  server.registerTool(
    'onecdev_edit_form',
    {
      title: 'Изменить форму',
      description: 'Точечно добавляет элементы, реквизиты, команды и события в Form.xml (без перезаписи целиком). JSON Schema: onecdev_get_dsl_schema(kind="form-edit"). path формы.',
      inputSchema: z.object({
        path: z.string(),
        configuration: z.string().optional(),
        definition: documentedDsl(formEditDefinitionSchema, 'form-edit'),
      }),
      annotations: {
        destructiveHint: true,
      },
    },
    (args) => gate.wrap(() => {
      // См. compile: один resolveNode на вызов, порядок проверок не меняется.
      const node = paths.resolveNode(args.path, args.configuration);
      gate.assertNodeContentEditable(node);
      const formPath = resolveFormBodyFromNode(node, args.path);
      const result = services.formToolsService.edit({ ...args, formPath });
      // Сервис бросает исключение при провале (перехват в wrap); дошли сюда — успех.
      gate.afterMutationIfSucceeded(result.changedFiles);
      return result;
    })
  );
}
