import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

suite('UniversalApp.vue — отправка сообщений', () => {
  test('команды и запросы передаются в MessageBus с id выбранного проекта', () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, '../../../src-ui/apps/universal/UniversalApp.vue'),
      'utf-8',
    );
    const postBody = /function post\(message: UiToHostMessage\): void \{\s*([^\n]+)\s*\}/.exec(source)?.[1];
    assert.ok(postBody, 'Не найдена функция отправки сообщений');
    assert.match(postBody, /props\.messageBus\.send\(\{\s*\.\.\.message,\s*projectId: activeProjectId\.value\s*\}/);
  });
});
