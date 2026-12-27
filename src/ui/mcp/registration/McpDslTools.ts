/**
 * MCP-инструмент справки по JSON DSL форм, MXL и СКД (#351).
 *
 * Домен «dsl»: get_dsl_schema. Read-only: возвращает JSON Schema, примеры
 * и форматы value по операциям edit_skd из общего каталога infra/mcp/DslSchemas.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod/v4';
import { DSL_KINDS, getDslHelp } from '../../../infra/mcp/DslSchemas';
import type { McpRegistrationDeps } from './McpRegistrationDeps';

export function registerDslTools(server: McpServer, deps: McpRegistrationDeps): void {
  const { gate } = deps;

  server.registerTool(
    'onecdev_get_dsl_schema',
    {
      title: 'Схема JSON DSL',
      description: 'Возвращает JSON Schema, примеры и справку по JSON DSL инструментов onecdev_compile_form/edit_form/compile_mxl/compile_skd/edit_skd.',
      inputSchema: z.object({
        kind: z.enum(DSL_KINDS).describe('Вид DSL: form (compile_form), form-edit (edit_form), mxl (compile_mxl), skd (compile_skd), skd-edit (edit_skd: аргументы и форматы value по операциям).'),
      }),
      annotations: {
        destructiveHint: false,
      },
    },
    ({ kind }) => gate.wrap(() => getDslHelp(kind))
  );
}
