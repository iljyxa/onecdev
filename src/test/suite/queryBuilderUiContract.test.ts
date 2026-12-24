import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '../../..');
const VUE_SOURCE = fs.readFileSync(
  path.join(ROOT, 'src-ui/apps/query-builder/QueryBuilderApp.vue'),
  'utf-8'
);

suite('Конструктор запросов 1С: контракт UI (#256)', () => {
  test('в UI есть управление завершающей ; и его обработчик отправляет модель', () => {
    assert.ok(VUE_SOURCE.includes(':checked="model.trailingSemicolon"'));
    assert.ok(VUE_SOURCE.includes('setTrailingSemicolon(($event.target as HTMLInputElement).checked)'));
    assert.ok(VUE_SOURCE.includes('function setTrailingSemicolon(value: boolean): void'));
    assert.ok(VUE_SOURCE.includes('applyModel({ ...model.value, trailingSemicolon: value })'));
  });

  test('availableFields строится по полям метаданных и псевдонимам источников', () => {
    assert.ok(VUE_SOURCE.includes('const availableFields = computed<readonly FieldOption[]>'));
    assert.ok(VUE_SOURCE.includes('const fields = state.value.fields[source.table] ?? [];'));
    assert.ok(VUE_SOURCE.includes('value: `${alias}.${field.name}`'));
    assert.ok(VUE_SOURCE.includes('label: field.synonym ? `${alias}.${field.name} — ${field.synonym}` : `${alias}.${field.name}`'));
  });

  test('state не откатывает локальный ввод, preview обновляет только предпросмотр', () => {
    assert.ok(VUE_SOURCE.includes("props.messageBus.on('queryBuilderState', handleState)"));
    assert.ok(VUE_SOURCE.includes("props.messageBus.on('queryBuilderPreview', handlePreview)"));
    assert.ok(VUE_SOURCE.includes("props.messageBus.on('queryBuilderStatus', handleStatus)"));
    assert.ok(VUE_SOURCE.includes('if (message.replaceModel)'));
    const previewStart = VUE_SOURCE.indexOf('function handlePreview');
    const previewEnd = VUE_SOURCE.indexOf('function handleStatus', previewStart);
    assert.ok(previewStart > 0 && previewEnd > previewStart);
    const previewBody = VUE_SOURCE.slice(previewStart, previewEnd);
    assert.ok(!previewBody.includes('model.value ='));
    assert.ok(previewBody.includes('previewQuery: message.previewQuery'));
    assert.ok(previewBody.includes('validationErrors: message.validationErrors'));
  });
});
