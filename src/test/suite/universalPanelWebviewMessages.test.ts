import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { runInThisContext } from 'node:vm';
import * as ts from 'typescript';
import { parse } from 'vue/compiler-sfc';

suite('UniversalApp.vue — отправка сообщений', () => {
  test('команды и запросы передаются в MessageBus с id выбранного проекта и поколением снимка', () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, '../../../src-ui/apps/universal/UniversalApp.vue'),
      'utf-8',
    );
    const { descriptor } = parse(source);
    assert.ok(descriptor.scriptSetup);
    const script = ts.createSourceFile('UniversalApp.ts', descriptor.scriptSetup.content, ts.ScriptTarget.Latest, true);
    const post = script.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === 'post');
    assert.ok(post, 'Не найдена функция отправки сообщений');

    const { outputText } = ts.transpileModule(post.getText(script), {
      compilerOptions: { target: ts.ScriptTarget.ES2020 },
    });
    const sent: unknown[] = [];
    const props = { messageBus: { send: (message: unknown) => { sent.push(message); } } };
    const activeProjectId = { value: 'project-a' };
    const treeGeneration = { value: 7 };
    // Исполняем функцию из настоящего компонента с наблюдаемой границей MessageBus.
    const createPost = runInThisContext(`(function (props, activeProjectId, treeGeneration) { ${outputText}\nreturn post; })`) as (
      props: { messageBus: { send(message: unknown): void } },
      activeProjectId: { value: string },
      treeGeneration: { value: number },
    ) => (message: unknown) => void;
    const send = createPost(props, activeProjectId, treeGeneration);

    const command = { type: 'command', command: 'onecdev.importConfigurations' };
    const request = { type: 'request', requestId: 'load_n0', name: 'loadChildren', payload: { nodeId: 'n0' } };
    send(command);
    activeProjectId.value = 'project-b';
    treeGeneration.value = 8;
    send(request);

    assert.deepStrictEqual(sent, [
      { ...command, projectId: 'project-a', treeGeneration: 7 },
      { ...request, projectId: 'project-b', treeGeneration: 8 },
    ]);
  });
});
