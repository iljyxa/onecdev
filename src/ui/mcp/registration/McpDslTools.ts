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
      description: 'JSON Schema, примеры и справка по DSL форм, MXL и СКД (kind: form, form-edit, mxl, skd, skd-edit).',
      inputSchema: z.object({
        kind: z.enum(DSL_KINDS).describe('Вид DSL: form, form-edit, mxl, skd, skd-edit.'),
      }),
      annotations: {
        destructiveHint: false,
      },
    },
    ({ kind }) => gate.wrap(() => getDslHelp(kind))
  );
}
