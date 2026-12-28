/**
 * MCP-инструменты чтения файлов исходных метаданных XML-выгрузки CF/CFE.
 *
 * Домен «source files»: list_metadata_files, read_metadata_file.
 * Здесь только схемы/контракт и адаптация канонического пути к infra-сервису;
 * вся файловая логика, безопасность путей и лимиты живут в MetadataSourceFiles.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod/v4';
import { METADATA_SOURCE_FILE_KINDS } from '../../../infra/fs/MetadataSourceFiles';
import { resolveMetadataSourceNodeByCanonical } from '../McpPathResolvers';
import type { McpRegistrationDeps } from './McpRegistrationDeps';

export function registerSourceFileTools(server: McpServer, deps: McpRegistrationDeps): void {
  const { paths, sourceFiles, gate } = deps;

  server.registerTool(
    'onecdev_list_metadata_files',
    {
      title: 'Список файлов исходных метаданных',
      description: 'Перечисляет существующие файлы исходных метаданных узла (канонический path): relativePath, fileKind, формат, размер, читаемость; пагинация offset/limit. .bsl и бинарные файлы не читаются.',
      inputSchema: z.object({
        path: z.string(),
        configuration: z.string().optional(),
        offset: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(1000).optional(),
      }),
    },
    ({ path: canonical, configuration, offset, limit }) => gate.wrap(() => {
      const node = resolveMetadataSourceNodeByCanonical(paths, canonical, configuration);
      return sourceFiles.list(node, { offset, limit });
    })
  );

  server.registerTool(
    'onecdev_read_metadata_file',
    {
      title: 'Чтение файла исходных метаданных',
      description: 'Читает сырой текст файла исходных метаданных по каноническому path. Укажи ровно одно: fileKind или relativePath (из onecdev_list_metadata_files). Пагинация offset/limit; возвращает размер, BOM, EOL, усечение. .bsl и бинарные файлы не читаются.',
      inputSchema: z.object({
        path: z.string(),
        configuration: z.string().optional(),
        fileKind: z.enum(METADATA_SOURCE_FILE_KINDS).optional(),
        relativePath: z.string().optional(),
        offset: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(1000).optional(),
      }),
    },
    ({ path: canonical, configuration, fileKind, relativePath, offset, limit }) => gate.wrap(() => {
      const node = resolveMetadataSourceNodeByCanonical(paths, canonical, configuration);
      return sourceFiles.read(node, { fileKind, relativePath, offset, limit });
    })
  );
}
