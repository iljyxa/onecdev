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

  test('нормализует compatibilityMode основной конфигурации: версия, enum и пробелы', () => {
    const inputs = ['8.3.27', 'Version8_3_27', ' 8.3.27 '];
    for (const [index, compatibilityMode] of inputs.entries()) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), `onecdev-cf-mode-${String(index)}-`));
      try {
        new ConfigurationScaffoldService().createConfiguration({
          name: 'Конфигурация', outputDir: root, compatibilityMode,
        });
        const xml = fs.readFileSync(path.join(root, 'Configuration.xml'), 'utf-8');
        assert.ok(xml.includes('<CompatibilityMode>Version8_3_27</CompatibilityMode>'), xml);
        assert.ok(xml.includes('<ConfigurationExtensionCompatibilityMode>Version8_3_27</ConfigurationExtensionCompatibilityMode>'), xml);
        assert.ok(!xml.includes('>8.3.27<'), xml);
        assert.strictEqual(new ConfigurationValidationService().validate({ configPath: root }).errors, 0);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });

  test('createExtension нормализует compatibilityMode: версия и enum', () => {
    const service = new ConfigurationScaffoldService();
    for (const [index, [input, expected]] of ([['8.3.27', 'Version8_3_27'], ['Version8_5_1', 'Version8_5_1']] as const).entries()) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), `onecdev-cfe-mode-${String(index)}-`));
      try {
        service.createExtension({
          name: 'Расширение', outputDir: root, compatibilityMode: input, noRole: true,
        });
        const xml = fs.readFileSync(path.join(root, 'Configuration.xml'), 'utf-8');
        assert.ok(xml.includes(`<ConfigurationExtensionCompatibilityMode>${expected}</ConfigurationExtensionCompatibilityMode>`), xml);
        assert.strictEqual(new ConfigurationValidationService().validate({ configPath: root }).errors, 0);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });

  test('DontUse принимается как режим совместимости CF и CFE', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-compat-dontuse-'));
    try {
      const service = new ConfigurationScaffoldService();
      const cfRoot = path.join(root, 'cf');
      const cfeRoot = path.join(root, 'cfe');
      service.createConfiguration({ name: 'Основа', outputDir: cfRoot, compatibilityMode: 'DontUse' });
      service.createExtension({ name: 'Расширение', outputDir: cfeRoot, configPath: cfRoot, compatibilityMode: 'DontUse', noRole: true });
      assert.match(fs.readFileSync(path.join(cfRoot, 'Configuration.xml'), 'utf-8'), /<CompatibilityMode>DontUse<\/CompatibilityMode>/);
      assert.match(fs.readFileSync(path.join(cfeRoot, 'Configuration.xml'), 'utf-8'), /<ConfigurationExtensionCompatibilityMode>DontUse<\/ConfigurationExtensionCompatibilityMode>/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('createExtension переопределяет режим совместимости базы нормализованным значением', () => {
    const cfRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-cf-base-mode-'));
    const cfeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-cfe-override-mode-'));
    try {
      new ConfigurationScaffoldService().createConfiguration({
        name: 'Основа', outputDir: cfRoot, compatibilityMode: 'Version8_3_27',
      });
      new ConfigurationScaffoldService().createExtension({
        name: 'Расширение', outputDir: cfeRoot, configPath: cfRoot,
        compatibilityMode: '8.3.24', noRole: true,
      });
      const xml = fs.readFileSync(path.join(cfeRoot, 'Configuration.xml'), 'utf-8');
      assert.ok(xml.includes('<ConfigurationExtensionCompatibilityMode>Version8_3_24</ConfigurationExtensionCompatibilityMode>'), xml);
    } finally {
      fs.rmSync(cfRoot, { recursive: true, force: true });
      fs.rmSync(cfeRoot, { recursive: true, force: true });
    }
  });

  test('createExtension без CompatibilityMode в базе берёт Version8_3_24', () => {
    const cfRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-cf-base-no-mode-'));
    const cfeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-cfe-inherit-default-'));
    try {
      new ConfigurationScaffoldService().createConfiguration({ name: 'Основа', outputDir: cfRoot });
      const configPath = path.join(cfRoot, 'Configuration.xml');
      const baseXml = fs.readFileSync(configPath, 'utf-8')
        .replace('<CompatibilityMode>Version8_3_24</CompatibilityMode>', '');
      fs.writeFileSync(configPath, baseXml);
      new ConfigurationScaffoldService().createExtension({
        name: 'Расширение', outputDir: cfeRoot, configPath, noRole: true,
      });
      const xml = fs.readFileSync(path.join(cfeRoot, 'Configuration.xml'), 'utf-8');
      assert.ok(xml.includes('<ConfigurationExtensionCompatibilityMode>Version8_3_24</ConfigurationExtensionCompatibilityMode>'), xml);
    } finally {
      fs.rmSync(cfRoot, { recursive: true, force: true });
      fs.rmSync(cfeRoot, { recursive: true, force: true });
    }
  });

  test('отклоняет неизвестный compatibilityMode до создания Configuration.xml', () => {
    const service = new ConfigurationScaffoldService();
    for (const input of ['8.3.99', 'Version8_3_99', 'Unknown', '<invalid>', '']) {
      const cfRoot = path.join(os.tmpdir(), `onecdev-cf-invalid-${Math.random().toString(36).slice(2)}`);
      assert.throws(
        () => service.createConfiguration({ name: 'Конфигурация', outputDir: cfRoot, compatibilityMode: input }),
        /Неизвестный режим совместимости compatibilityMode.*8\.3\.27.*Version8_3_27.*DontUse/
      );
      assert.strictEqual(fs.existsSync(cfRoot), false);

      const cfeRoot = path.join(os.tmpdir(), `onecdev-cfe-invalid-${Math.random().toString(36).slice(2)}`);
      assert.throws(
        () => service.createExtension({ name: 'Расширение', outputDir: cfeRoot, compatibilityMode: input, noRole: true }),
        /Неизвестный режим совместимости/
      );
      assert.strictEqual(fs.existsSync(cfeRoot), false);
    }
  });

  test('отклоняет невалидный compatibilityMode, унаследованный из основной конфигурации', () => {
    const cfRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-cf-base-invalid-'));
    const cfeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-cfe-inherit-invalid-'));
    try {
      new ConfigurationScaffoldService().createConfiguration({ name: 'Основа', outputDir: cfRoot });
      const configPath = path.join(cfRoot, 'Configuration.xml');
      const xml = fs.readFileSync(configPath, 'utf-8');
      fs.writeFileSync(configPath, xml.replace('<CompatibilityMode>Version8_3_24</CompatibilityMode>', '<CompatibilityMode>Unknown</CompatibilityMode>'));
      assert.throws(
        () => new ConfigurationScaffoldService().createExtension({ name: 'Расширение', outputDir: cfeRoot, configPath, noRole: true }),
        /Неизвестный режим совместимости/
      );
      assert.strictEqual(fs.existsSync(path.join(cfeRoot, 'Configuration.xml')), false);
    } finally {
      fs.rmSync(cfRoot, { recursive: true, force: true });
      fs.rmSync(cfeRoot, { recursive: true, force: true });
    }
  });
});
