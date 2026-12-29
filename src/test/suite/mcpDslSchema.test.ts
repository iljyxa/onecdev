import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as z from 'zod/v4';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  assertValidDsl,
  DSL_KINDS,
  formCompileDefinitionSchema,
  formatDslError,
  mxlDefinitionSchema,
  skdDefinitionSchema,
  SKD_EDIT_OPERATIONS,
  validateSkdEditValue,
} from '../../infra/mcp/DslSchemas';
import { DataCompositionSchemaService, FormToolsService, MxlTemplateService } from '../../infra/xml';
import { McpMutationGate } from '../../ui/mcp/registration/McpMutationGate';
import type { McpRegistrationDeps } from '../../ui/mcp/registration/McpRegistrationDeps';
import { registerDslTools } from '../../ui/mcp/registration/McpDslTools';
import { registerFormTools } from '../../ui/mcp/registration/McpFormTools';
import { registerTemplateTools } from '../../ui/mcp/registration/McpTemplateTools';

function createSchemaDeps(): McpRegistrationDeps {
  return {
    services: {} as never,
    xmlEditor: {} as never,
    paths: {} as never,
    properties: {} as never,
    mutations: {} as never,
    sourceFiles: {} as never,
    gate: new McpMutationGate({} as never),
  };
}

suite('MCP DSL: JSON Schema в tools/list, справка и ошибки валидации (#351)', () => {
  let server: McpServer | undefined;
  let client: Client | undefined;

  setup(async () => {
    server = new McpServer({ name: 'dsl-test', version: '1.0.0' });
    const deps = createSchemaDeps();
    registerTemplateTools(server, deps);
    registerFormTools(server, deps);
    registerDslTools(server, deps);
    client = new Client({ name: 'dsl-test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  teardown(async () => {
    await client?.close();
    await server?.close();
    client = undefined;
    server = undefined;
  });

  async function listTools(): Promise<Map<string, Record<string, unknown>>> {
    assert.ok(client);
    const result = await client.listTools();
    return new Map(result.tools.map((tool) => [tool.name, tool as unknown as Record<string, unknown>]));
  }

  test('tools/list: definition и value описаны JSON Schema, а не пустым объектом', async () => {
    const tools = await listTools();

    const compileMxl = tools.get('onecdev_compile_mxl');
    assert.ok(compileMxl);
    const mxlSchema = compileMxl.inputSchema as { properties: Record<string, Record<string, unknown>>; required: string[] };
    const mxlDefinition = mxlSchema.properties.definition;
    assert.strictEqual(mxlDefinition.type, 'object');
    assert.ok(typeof mxlDefinition.description === 'string' && mxlDefinition.description.length > 0);
    const mxlProps = mxlDefinition.properties as Record<string, Record<string, unknown>>;
    assert.strictEqual(mxlProps.columns.type, 'integer');
    assert.ok((mxlDefinition.required as string[]).includes('columns'));
    assert.ok((mxlDefinition.required as string[]).includes('areas'));
    assert.strictEqual(mxlProps.areas.type, 'array');
    const styleAlign = ((mxlProps.styles.additionalProperties as Record<string, unknown>).properties as Record<string, Record<string, unknown>>).align;
    assert.deepStrictEqual(styleAlign.enum, ['left', 'center', 'right']);

    const compileSkd = tools.get('onecdev_compile_skd');
    assert.ok(compileSkd);
    const skdSchema = compileSkd.inputSchema as { properties: Record<string, Record<string, unknown>> };
    const skdDefinition = skdSchema.properties.definition;
    assert.strictEqual(skdDefinition.type, 'object');
    assert.ok(typeof skdDefinition.description === 'string' && skdDefinition.description.length > 0);
    const skdProps = skdDefinition.properties as Record<string, Record<string, unknown>>;
    const dataSetItem = skdProps.dataSets.items as { required?: string[]; properties?: Record<string, unknown> };
    assert.ok(dataSetItem.required?.includes('name'));
    const variantItem = skdProps.settingsVariants.items as { required?: string[] };
    assert.ok(variantItem.required?.includes('name'));

    const editSkd = tools.get('onecdev_edit_skd');
    assert.ok(editSkd);
    const editSkdSchema = editSkd.inputSchema as { properties: Record<string, Record<string, unknown>> };
    const editValue = editSkdSchema.properties.value;
    assert.strictEqual(editValue.type, 'string');
    assert.ok(typeof editValue.description === 'string' && editValue.description.includes('onecdev_get_dsl_schema'));
    assert.ok(Array.isArray(editValue.examples) && editValue.examples.length > 0);
    assert.deepStrictEqual(
      editSkdSchema.properties.operation.enum,
      [...SKD_EDIT_OPERATIONS],
    );

    const compileForm = tools.get('onecdev_compile_form');
    assert.ok(compileForm);
    const formSchema = compileForm.inputSchema as { properties: Record<string, Record<string, unknown>> };
    const formDefinition = formSchema.properties.definition;
    assert.strictEqual(formDefinition.type, 'object');
    const formProps = formDefinition.properties as Record<string, Record<string, unknown>>;
    for (const key of ['title', 'properties', 'events', 'excludedCommands', 'elements', 'attributes', 'commands', 'parameters']) {
      assert.ok(key in formProps, `в схеме form DSL нет поля ${key}`);
    }
    assert.strictEqual((formProps.elements.items as { type?: string }).type, 'object');
    const attributeItem = formProps.attributes.items as { required?: string[] };
    assert.ok(attributeItem.required?.includes('name'));

    const editForm = tools.get('onecdev_edit_form');
    assert.ok(editForm);
    const editFormDefinition = (editForm.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties.definition;
    const editFormProps = editFormDefinition.properties as Record<string, unknown>;
    for (const key of ['into', 'after', 'formEvents', 'elementEvents']) {
      assert.ok(key in editFormProps, `в схеме form-edit нет поля ${key}`);
    }

    const help = tools.get('onecdev_get_dsl_schema');
    assert.ok(help);
    assert.ok(typeof help.description === 'string' && help.description.includes('JSON Schema'));
  });

  test('onecdev_get_dsl_schema возвращает схему, примеры и форматы операций для всех kind', async () => {
    assert.ok(client);
    for (const kind of DSL_KINDS) {
      const result = await client.callTool({ name: 'onecdev_get_dsl_schema', arguments: { kind } });
      const content = result.content as { type: 'text'; text: string }[];
      assert.ok(!result.isError, `${kind}: ${content[0].text}`);
      const data = JSON.parse(content[0].text) as {
        kind: string;
        title: string;
        description: string;
        jsonSchema: { type?: string; properties?: Record<string, unknown>; required?: string[] };
        examples: unknown[];
        operationFormats: { operation: string; valueFormat: string; example: string }[];
      };
      assert.strictEqual(data.kind, kind);
      assert.ok(data.title.length > 0);
      assert.ok(data.description.length > 0);
      assert.strictEqual(data.jsonSchema.type, 'object');
      assert.ok(data.jsonSchema.properties && Object.keys(data.jsonSchema.properties).length > 0);
      assert.ok(Array.isArray(data.examples) && data.examples.length > 0);
      if (kind === 'skd-edit') {
        assert.strictEqual(data.operationFormats.length, SKD_EDIT_OPERATIONS.length);
        assert.ok(data.operationFormats.some((item) => item.operation === 'rename-parameter' && item.valueFormat.includes('=>')));
        assert.ok(data.operationFormats.every((item) => item.valueFormat.length > 0));
      } else {
        assert.strictEqual(data.operationFormats.length, 0);
      }
    }
  });

  test('валидаторы DSL формируют путь поля, ожидание и ссылку на справку', () => {
    assert.throws(
      () => assertValidDsl(mxlDefinitionSchema, null, 'mxl'),
      /MXL DSL: поле "definition" — требуется объект.*onecdev_get_dsl_schema с kind="mxl"/,
    );
    assert.throws(
      () => assertValidDsl(mxlDefinitionSchema, { columns: '5', areas: [{ name: 'A', rows: [] }] }, 'mxl'),
      /"definition\.columns" — требуется число/,
    );
    assert.throws(
      () => assertValidDsl(mxlDefinitionSchema, { columns: 0, areas: [{ name: 'A', rows: [] }] }, 'mxl'),
      /"definition\.columns" — значение должно быть >= 1/,
    );
    assert.throws(
      () => assertValidDsl(mxlDefinitionSchema, { columns: 1, areas: [] }, 'mxl'),
      /"definition\.areas" — список не может быть пустым/,
    );
    assert.throws(
      () => assertValidDsl(mxlDefinitionSchema, { columns: 1, areas: [{ name: '', rows: [] }] }, 'mxl'),
      /"definition\.areas\[0\]\.name" — строка не может быть пустой/,
    );
    assert.throws(
      () => assertValidDsl(mxlDefinitionSchema, { columns: 1, styles: { s: { align: 'justify' } }, areas: [{ name: 'A', rows: [] }] }, 'mxl'),
      /"definition\.styles\.s\.align" — недопустимое значение; допустимые значения: left, center, right/,
    );
    assert.throws(
      () => assertValidDsl(mxlDefinitionSchema, { columns: 1, areas: [{ name: 'A', rows: [] }], лишнее: true }, 'mxl'),
      /неизвестные поля: лишнее/,
    );
    assert.throws(
      () => assertValidDsl(formCompileDefinitionSchema, { elements: [{ name: 'БезТипа' }] }, 'form'),
      /"definition\.elements\[0\]" — не удалось определить тип элемента.*columnGroup, group/,
    );
    assert.throws(
      () => assertValidDsl(skdDefinitionSchema, { dataSets: [{ query: 'ВЫБРАТЬ 1' }] }, 'skd'),
      /"definition\.dataSets\[0\]\.name" — обязательное поле: требуется строка/,
    );
    const tooBig = z.number().max(1).safeParse(2);
    assert.ok(!tooBig.success);
    assert.match(formatDslError('mxl', tooBig.error, 'value'), /поле "value" — значение должно быть <= 1/);
    const unknownExpectedType = z.date().safeParse('не дата');
    assert.ok(!unknownExpectedType.success);
    assert.match(formatDslError('mxl', unknownExpectedType.error, 'value'), /поле "value" — требуется date/);
    assert.throws(
      () => assertValidDsl(mxlDefinitionSchema, { columns: 1, columnWidths: { '1': 'широко' }, areas: [{ name: 'A', rows: [] }] }, 'mxl'),
      /"definition\.columnWidths\.1" — значение не соответствует шаблону/,
    );
    assert.throws(
      () => assertValidDsl(mxlDefinitionSchema, { columns: 1, page: {}, areas: [{ name: 'A', rows: [] }] }, 'mxl'),
      /"definition\.page" — недопустимое значение; допустимые варианты: требуется число \| требуется строка/,
    );
    const invalidEmail = z.email().safeParse('не почта');
    assert.ok(!invalidEmail.success);
    assert.match(formatDslError('skd', invalidEmail.error, 'value'), /поле "value" — недопустимый формат: email/);
  });

  test('MXL DSL: позиционные ячейки-строки и ячейки без col допустимы, невалидный col отклоняется', () => {
    assert.doesNotThrow(() => assertValidDsl(mxlDefinitionSchema, {
      columns: 3,
      areas: [{
        name: 'Заголовок',
        rows: [{ cells: ['Товар', { text: 'Артикул' }, { col: 1, param: 'Номер' }] }],
      }],
    }, 'mxl'));
    assert.throws(
      () => assertValidDsl(mxlDefinitionSchema, {
        columns: 2,
        areas: [{ name: 'A', rows: [{ cells: [{ col: 0, text: 'X' }] }] }],
      }, 'mxl'),
      /MXL DSL: поле "definition\.areas\[0\]\.rows\[0\]\.cells\[0\].*"|MXL DSL: поле "definition\.areas\[0\]\.rows\[0\]\.cells\[0\]" — недопустимое значение.*значение должно быть >= 1/,
    );
    assert.throws(
      () => assertValidDsl(mxlDefinitionSchema, {
        columns: 2,
        areas: [{ name: 'A', rows: [{ cells: [{ col: 1.5, text: 'X' }] }] }],
      }, 'mxl'),
      /cells\[0\]/,
    );
  });

  test('Form DSL: совместимость с синонимами и русскими ключами choiceList, проверка name у маркера', () => {
    assert.doesNotThrow(() => assertValidDsl(formCompileDefinitionSchema, {
      elements: [
        { group: 'Основное', children: [{ input: 'Поле', path: 'Поле' }] },
        { input: true, name: 'ЯвноеИмя', path: 'Поле' },
        { radio: 'Статус', choiceList: [{ значение: 1, представление: 'Да' }, { value: 2, title: 'Нет' }] },
      ],
    }, 'form'));
    assert.throws(
      () => assertValidDsl(formCompileDefinitionSchema, { elements: [{ input: true }] }, 'form'),
      /"definition\.elements\[0\]\.name" — обязательное поле/,
    );
    assert.throws(
      () => assertValidDsl(formCompileDefinitionSchema, { elements: [{ radio: 'Статус', choiceList: [{ значение: {} }] }] }, 'form'),
      /"definition\.elements\[0\]\.choiceList\[0\]\.value"|"definition\.elements\[0\]\.choiceList\[0\]\.значение" — недопустимое значение/,
    );
    assert.throws(
      () => assertValidDsl(formCompileDefinitionSchema, { elements: [{ radio: 'Статус', choiceList: [{ presentation: 'Да' }] }] }, 'form'),
      /"definition\.elements\[0\]\.choiceList\[0\]\.value" — обязательное поле: укажите value или значение/,
    );
  });

  test('ошибки форматов value edit_skd: формат операции, пустое значение и неизвестная операция', () => {
    assert.throws(
      () => validateSkdEditValue('rename-parameter', 'ПлохоБезСтрелки'),
      /SKD edit DSL: поле "value" для операции "rename-parameter" — ожидается формат: СтароеИмя => НовоеИмя/,
    );
    assert.throws(
      () => validateSkdEditValue('add-field', '   '),
      /поле "value" для операции "add-field" — значение не может быть пустым/,
    );
    assert.throws(
      () => new DataCompositionSchemaService().edit({
        templatePath: 'нет-файла',
        operation: 'unknown' as never,
        value: 'X',
      }),
      /SKD edit DSL: поле "operation" — недопустимое значение; допустимые значения: add-field/,
    );
  });

  test('сервисы до записи отклоняют невалидный DSL с понятной ошибкой', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-dsl-invalid-'));
    try {
      const mxlPath = path.join(root, 'Mxl', 'Ext', 'Template.xml');
      assert.throws(
        () => new MxlTemplateService().compile({ outputPath: mxlPath, definition: { columns: 2, areas: [] } }),
        /MXL DSL: поле "definition\.areas" — список не может быть пустым.*onecdev_get_dsl_schema/,
      );
      assert.ok(!fs.existsSync(mxlPath));

      const skdPath = path.join(root, 'Skd', 'Ext', 'Template.xml');
      const skdService = new DataCompositionSchemaService();
      assert.throws(
        () => skdService.compile({ outputPath: skdPath, definition: { dataSets: [{ query: 'ВЫБРАТЬ 1' }] } as never }),
        /SKD DSL: поле "definition\.dataSets\[0\]\.name" — обязательное поле/,
      );
      assert.ok(!fs.existsSync(skdPath));

      skdService.compile({ outputPath: skdPath, definition: { dataSets: [{ name: 'Товары', query: 'ВЫБРАТЬ 1 КАК Номенклатура' }] } });
      const skdBefore = fs.readFileSync(skdPath, 'utf-8');
      assert.throws(
        () => skdService.edit({ templatePath: skdPath, operation: 'rename-parameter', value: 'Плохо' }),
        /SKD edit DSL: поле "value" для операции "rename-parameter"/,
      );
      assert.throws(
        () => skdService.edit({ templatePath: skdPath, operation: 'add-field', value: '' }),
        /SKD edit DSL: поле "value" для операции "add-field" — значение не может быть пустым/,
      );
      assert.strictEqual(fs.readFileSync(skdPath, 'utf-8'), skdBefore);

      const formPath = path.join(root, 'Form', 'Ext', 'Form.xml');
      const formService = new FormToolsService();
      assert.throws(
        () => formService.compile({ outputPath: formPath, definition: { elements: [{ name: 'БезТипа' }] } }),
        /Form DSL: поле "definition\.elements\[0\]" — не удалось определить тип элемента/,
      );
      assert.ok(!fs.existsSync(formPath));

      formService.compile({ outputPath: formPath, definition: { title: 'Форма' } });
      const formBefore = fs.readFileSync(formPath, 'utf-8');
      assert.throws(
        () => formService.edit({ formPath, definition: { attributes: [{ type: 'string' }] } as never }),
        /Form edit DSL: поле "definition\.attributes\[0\]\.name" — обязательное поле/,
      );
      assert.strictEqual(fs.readFileSync(formPath, 'utf-8'), formBefore);

      formService.compile({
        outputPath: formPath,
        definition: {
          elements: [{ radio: 'Статус', choiceList: [{ значение: 1, представление: 'Да' }] }],
        },
      });
      assert.match(fs.readFileSync(formPath, 'utf-8'), /<v8:content>Да<\/v8:content>/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
