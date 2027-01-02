import * as assert from 'assert';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ConfigurationXmlEditor } from '../../infra/xml';
import {
  MCP_GUIDE_MIME_TYPE,
  MCP_GUIDE_RESOURCE_URI,
  MCP_GUIDE_TEXT,
  MCP_SERVER_INSTRUCTIONS,
} from '../../infra/mcp/McpToolGuide';
import { registerMcpGuideResource } from '../../ui/mcp/registration/McpGuideResource';
import { V8McpServer } from '../../ui/mcp/V8McpServer';
import { createCatalogBaselineServices } from './support/mcpToolsCatalogBaseline';

const GUIDE_SECTIONS = [
  '## Канонические пути',
  '## Порядок работы',
  '## Неинтерактивность и подтверждения',
  '## Файлы исходных метаданных',
  '## Окружение проекта',
] as const;

const GUIDE_KEYWORDS = [
  'onecdev_workspace_overview',
  'onecdev_resolve_path',
  'onecdev_list_metadata',
  'onecdev_add_metadata',
  'kind',
  'templateType',
  'validate_',
  'confirm: true',
  'refresh',
  'updateChangedConfigurations',
  'importConfigurations',
  'с перезаписью локальных исходников и требует `confirm: true`',
  'локальные файлы сохраняются',
  'targetLabel',
  'completed',
  'invalid-selection',
  'перезаписью',
  'decision-required',
  'continueWith',
  'fileKind',
  'relativePath',
  'BOM',
  'EOL',
  '.bsl',
  'onecdev_get_environment',
  'onecdev_set_environment',
  'onecdev_set_db_password',
  'не возвращается',
  'onecdev_build_external_object',
  'временной файловой ИБ',
  'onecdev_list_database_extensions',
  'connectedToProject',
  'onecdev_check_platform',
  'временной файловой ИБ',
] as const;

suite('MCP guide-ресурс onecdev://guide/mcp-tools (#352)', () => {
  test('реальный SDK (InMemoryTransport): listResources, readResource и instructions', async () => {
    const server = new McpServer(
      { name: 'onecdev', version: '0.0.0-test' },
      { instructions: MCP_SERVER_INSTRUCTIONS },
    );
    registerMcpGuideResource(server);
    const client = new Client({ name: 'guide-client', version: '0.0.0-test' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);

      assert.strictEqual(client.getInstructions(), MCP_SERVER_INSTRUCTIONS);
      assert.ok(
        MCP_SERVER_INSTRUCTIONS.includes(MCP_GUIDE_RESOURCE_URI),
        'instructions должны ссылаться на guide-ресурс',
      );
      assert.match(MCP_SERVER_INSTRUCTIONS, /канон/i);

      const listed = await client.listResources();
      const guide = listed.resources.find((resource) => resource.uri === MCP_GUIDE_RESOURCE_URI);
      assert.ok(guide, 'в listResources должен быть guide-ресурс');
      assert.strictEqual(guide.name, 'onecdev-guide');
      assert.strictEqual(guide.title, 'Справка onecdev MCP');
      assert.strictEqual(guide.mimeType, MCP_GUIDE_MIME_TYPE);
      assert.ok((guide.description ?? '').trim().length > 0, 'описание ресурса не должно быть пустым');

      const read = await client.readResource({ uri: MCP_GUIDE_RESOURCE_URI });
      assert.strictEqual(read.contents.length, 1);
      const content = read.contents[0];
      assert.strictEqual(content.uri, MCP_GUIDE_RESOURCE_URI);
      assert.strictEqual(content.mimeType, MCP_GUIDE_MIME_TYPE);
      assert.ok('text' in content, 'ресурс должен вернуть текстовое содержимое');
      assert.strictEqual(content.text, MCP_GUIDE_TEXT);
      for (const section of GUIDE_SECTIONS) {
        assert.ok(content.text.includes(section), `в справке нет раздела «${section}»`);
      }
      for (const keyword of GUIDE_KEYWORDS) {
        assert.ok(content.text.includes(keyword), `в справке нет ключевого слова «${keyword}»`);
      }
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });

  test('V8McpServer.createSession: реальный HTTP-handshake отдаёт instructions и guide-ресурс', async function () {
    this.timeout(15_000);
    const server = new V8McpServer(
      createCatalogBaselineServices(),
      new ConfigurationXmlEditor(),
      '/tmp/onecdev-fixture',
      '0.0.0-test',
    );
    const started = await server.start({ host: '127.0.0.1', port: 0 });
    assert.strictEqual(started.kind, 'started');
    const client = new Client({ name: 'guide-http-client', version: '0.0.0-test' });
    const transport = new StreamableHTTPClientTransport(new URL(started.endpoint));
    try {
      await client.connect(transport);
      assert.strictEqual(client.getInstructions(), MCP_SERVER_INSTRUCTIONS);
      const listed = await client.listResources();
      const guide = listed.resources.find((resource) => resource.uri === MCP_GUIDE_RESOURCE_URI);
      assert.ok(guide, 'createSession должен регистрировать guide-ресурс');
      assert.strictEqual(guide.mimeType, MCP_GUIDE_MIME_TYPE);
      const read = await client.readResource({ uri: MCP_GUIDE_RESOURCE_URI });
      const content = read.contents[0];
      assert.ok('text' in content);
      assert.strictEqual(content.text, MCP_GUIDE_TEXT);
    } finally {
      await client.close().catch(() => undefined);
      await server.stop();
    }
  });
});
