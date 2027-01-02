import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removePathWithRetries } from '../../infra/fs/PathRemoval';
import { resolveV8PathHintFromVersion } from '../../infra/process/OnecPlatform';
import {
  defaultPlatformCheckTargetLabel,
  listPlatformCheckTargets,
  resolvePlatformCheckTargetFromNode,
  selectPlatformCheckV8Path,
} from '../../infra/platform';

suite('PlatformCheckTargets — цели проверки и выбор платформы', () => {
  let root: string;

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-platform-targets-'));
  });

  teardown(() => {
    removePathWithRetries(root);
  });

  function writeConfig(dir: string): void {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'Configuration.xml'), '<Configuration/>', 'utf-8');
  }

  test('перечисляет основную конфигурацию и только валидные расширения из src/cfe', () => {
    assert.deepStrictEqual(listPlatformCheckTargets(root), []);

    writeConfig(path.join(root, 'src', 'cf'));
    writeConfig(path.join(root, 'src', 'cfe', 'Бета'));
    writeConfig(path.join(root, 'src', 'cfe', 'Альфа'));
    fs.mkdirSync(path.join(root, 'src', 'cfe', 'БезXml'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'cfe', 'Файл.txt'), 'x', 'utf-8');

    const targets = listPlatformCheckTargets(root);
    assert.deepStrictEqual(targets.map((item) => [item.kind, item.label, item.extensionName]), [
      ['cf', 'Основная конфигурация', undefined],
      ['cfe', 'Расширение Альфа', 'Альфа'],
      ['cfe', 'Расширение Бета', 'Бета'],
    ]);
    assert.strictEqual(targets[0].configRoot, path.join(root, 'src', 'cf'));
  });

  test('цель из корневого узла навигатора: configuration/extension/прочие', () => {
    const configXml = path.join(root, 'src', 'cf', 'Configuration.xml');
    const extensionXml = path.join(root, 'src', 'cfe', 'EVOLC', 'Configuration.xml');

    assert.strictEqual(resolvePlatformCheckTargetFromNode(undefined), undefined);
    assert.strictEqual(resolvePlatformCheckTargetFromNode({ nodeKind: 'configuration' }), undefined);
    assert.strictEqual(resolvePlatformCheckTargetFromNode({ nodeKind: 'Catalog', xmlPath: configXml }), undefined);

    const cfTarget = resolvePlatformCheckTargetFromNode({ nodeKind: 'configuration', xmlPath: configXml });
    assert.deepStrictEqual(cfTarget, {
      kind: 'cf',
      label: 'Основная конфигурация',
      configRoot: path.join(root, 'src', 'cf'),
    });
    const cfeTarget = resolvePlatformCheckTargetFromNode({ nodeKind: 'extension', xmlPath: extensionXml });
    assert.deepStrictEqual(cfeTarget, {
      kind: 'cfe',
      label: 'Расширение EVOLC',
      configRoot: path.join(root, 'src', 'cfe', 'EVOLC'),
      extensionName: 'EVOLC',
    });

    assert.ok(cfTarget);
    assert.ok(cfeTarget);
    assert.strictEqual(defaultPlatformCheckTargetLabel(cfTarget), 'основной конфигурации');
    assert.strictEqual(defaultPlatformCheckTargetLabel(cfeTarget), 'расширения "EVOLC"');
    assert.strictEqual(
      defaultPlatformCheckTargetLabel({ kind: 'cfe', label: 'x', configRoot: root }),
      'основной конфигурации'
    );
  });

  test('selectPlatformCheckV8Path: явный путь важнее версии, пустая версия — автоопределение', () => {
    assert.strictEqual(selectPlatformCheckV8Path('  C:/custom/bin  ', '8.3.27.2342'), 'C:/custom/bin');
    assert.strictEqual(selectPlatformCheckV8Path('   ', ''), '');
    assert.strictEqual(selectPlatformCheckV8Path(undefined, undefined), '');
    const fromVersion = selectPlatformCheckV8Path(undefined, '8.3.27.2342');
    assert.strictEqual(fromVersion, resolveV8PathHintFromVersion('8.3.27.2342'));
    assert.ok(fromVersion.includes('8.3.27.2342'), fromVersion);
  });
});
