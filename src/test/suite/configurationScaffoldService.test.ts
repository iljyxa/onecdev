import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ConfigurationInfoService,
  ConfigurationScaffoldService,
  ConfigurationValidationService,
} from '../../infra/xml';

suite('configurationScaffoldService', () => {
  test('создаёт пустую CF-конфигурацию и она проходит базовую валидацию', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-cf-init-'));
    const service = new ConfigurationScaffoldService();
    const result = service.createConfiguration({
      name: 'МояКонфигурация',
      synonym: 'Моя конфигурация',
      outputDir: root,
      version: '1.0.0.1',
      vendor: 'Тест',
      compatibilityMode: 'Version8_3_24',
    });

    assert.ok(result.changedFiles.includes(path.join(root, 'Configuration.xml')));
    assert.ok(fs.existsSync(path.join(root, 'Languages', 'Русский.xml')));

    const info = new ConfigurationInfoService().read({ configPath: root, mode: 'brief' });
    assert.strictEqual(info.name, 'МояКонфигурация');
    assert.strictEqual(info.synonym, 'Моя конфигурация');
    assert.strictEqual(info.version, '1.0.0.1');
    assert.strictEqual(info.objectCounts.Language, 1);

    const validation = new ConfigurationValidationService().validate({ configPath: root, detailed: true });
    assert.strictEqual(validation.errors, 0);
  });

  test('считает проверки конфигурации независимо от режима вывода', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-cf-checks-'));
    try {
      new ConfigurationScaffoldService().createConfiguration({
        name: 'Конфигурация', outputDir: root, compatibilityMode: 'Version8_3_24',
      });
      const configXmlPath = path.join(root, 'Configuration.xml');
      const service = new ConfigurationValidationService();
      const quiet = service.validate({ configPath: root });
      const detailed = service.validate({ configPath: root, detailed: true });
      assert.deepStrictEqual(quiet.issues, []);
      assert.ok(detailed.issues.length > 0);
      assert.ok(quiet.checks > 0);
      assert.strictEqual(quiet.checks, detailed.checks);

      fs.unlinkSync(path.join(root, 'Languages', 'Русский.xml'));
      const broken = service.validate({ configPath: root });
      const limited = service.validate({ configPath: root, detailed: true, maxErrors: 1 });
      assert.strictEqual(broken.errors, 2);
      assert.strictEqual(limited.issues.filter((issue) => issue.severity === 'error').length, 1);
      assert.strictEqual(limited.checks, broken.checks);

      const xml = fs.readFileSync(configXmlPath, 'utf-8');
      fs.writeFileSync(configXmlPath, xml.replace('Version8_3_24', 'Unknown'));
      const unknownMode = service.validate({ configPath: root });
      assert.strictEqual(unknownMode.warnings, 1);
      assert.strictEqual(unknownMode.checks, broken.checks);

      fs.writeFileSync(configXmlPath, '<Invalid/>');
      const invalid = service.validate({ configPath: root });
      assert.strictEqual(invalid.errors, 1);
      assert.strictEqual(invalid.checks, 2);

      fs.writeFileSync(configXmlPath, '<MetaDataObject><?xml');
      const malformed = service.validate({ configPath: root });
      assert.strictEqual(malformed.errors, 1);
      assert.strictEqual(malformed.checks, 3);

      fs.rmSync(configXmlPath);
      fs.mkdirSync(configXmlPath);
      const unreadable = service.validate({ configPath: root });
      assert.strictEqual(unreadable.errors, 1);
      assert.strictEqual(unreadable.checks, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('нормализует режим совместимости CF и CFE и отклоняет неизвестные значения (#341)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-compatibility-mode-'));
    try {
      const service = new ConfigurationScaffoldService();
      for (const [index, mode] of ['8.3.27', 'Version8_3_27'].entries()) {
        const cfRoot = path.join(root, `cf-${String(index)}`);
        const cfeRoot = path.join(root, `cfe-${String(index)}`);
        service.createConfiguration({ name: 'Основа', outputDir: cfRoot, compatibilityMode: mode });
        service.createExtension({ name: 'Расширение', outputDir: cfeRoot, configPath: cfRoot, compatibilityMode: mode });
        assert.match(fs.readFileSync(path.join(cfRoot, 'Configuration.xml'), 'utf-8'), /<CompatibilityMode>Version8_3_27<\/CompatibilityMode>/);
        assert.match(fs.readFileSync(path.join(cfeRoot, 'Configuration.xml'), 'utf-8'), /<ConfigurationExtensionCompatibilityMode>Version8_3_27<\/ConfigurationExtensionCompatibilityMode>/);
      }
      for (const mode of ['8.3.99', 'Version8_3_99', '<invalid>', '']) {
        const outputDir = path.join(root, 'invalid');
        const options = { name: 'Ошибка', outputDir, compatibilityMode: mode };
        assert.throws(() => service.createConfiguration(options), /compatibilityMode/);
        assert.throws(() => service.createExtension(options), /compatibilityMode/);
        assert.ok(!fs.existsSync(outputDir));
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('создаёт CFE-расширение с ролью и наследует режим совместимости из CF', () => {
    const cfRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-cf-base-'));
    const cfeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-cfe-init-'));
    new ConfigurationScaffoldService().createConfiguration({
      name: 'Основа',
      outputDir: cfRoot,
      compatibilityMode: 'Version8_3_27',
    });

    const result = new ConfigurationScaffoldService().createExtension({
      name: 'Расширение',
      namePrefix: 'Расш_',
      outputDir: cfeRoot,
      configPath: cfRoot,
      purpose: 'Customization',
    });

    assert.deepStrictEqual(result.warnings, []);
    assert.ok(fs.existsSync(path.join(cfeRoot, 'Roles', 'Расш_ОсновнаяРоль.xml')));
    const xml = fs.readFileSync(path.join(cfeRoot, 'Configuration.xml'), 'utf-8');
    assert.ok(xml.includes('<ConfigurationExtensionPurpose>Customization</ConfigurationExtensionPurpose>'));
    assert.ok(xml.includes('<NamePrefix>Расш_</NamePrefix>'));
    assert.ok(xml.includes('<ConfigurationExtensionCompatibilityMode>Version8_3_27</ConfigurationExtensionCompatibilityMode>'));

    const validation = new ConfigurationValidationService().validate({ configPath: cfeRoot });
    assert.strictEqual(validation.errors, 0);
  });
});
