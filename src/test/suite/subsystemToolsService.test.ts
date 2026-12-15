import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  CommandInterfaceService,
  ConfigurationScaffoldService,
  MetadataXmlCreator,
  SubsystemToolsService,
} from '../../infra/xml';

suite('SubsystemToolsService и CommandInterfaceService', () => {
  test('создаёт, читает и валидирует подсистему', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-subsystem-tools-'));
    new ConfigurationScaffoldService().createConfiguration({ name: 'Конфигурация', outputDir: root });
    new MetadataXmlCreator().addRootObject({ configRoot: root, kind: 'Catalog', name: 'Товары' });

    const service = new SubsystemToolsService();
    const result = service.compile({
      outputDir: root,
      definition: {
        name: 'Продажи',
        synonym: 'Продажи',
        includeInCommandInterface: true,
        content: ['Catalog.Товары'],
        children: ['Розница'],
      },
    });

    assert.ok(fs.existsSync(result.subsystemPath));
    assert.ok(result.changedFiles.includes(path.join(root, 'Configuration.xml')));
    assert.ok(fs.readFileSync(path.join(root, 'Configuration.xml'), 'utf-8').includes('<Subsystem>Продажи</Subsystem>'));

    const info = service.info({ subsystemPath: result.subsystemPath, mode: 'full' });
    assert.strictEqual(info.subsystem?.name, 'Продажи');
    assert.deepStrictEqual(info.contentGroups?.[0]?.refs, ['Catalog.Товары']);
    assert.ok(info.lines.some((line) => line.includes('Контент: 1 объектов')));

    const validation = service.validate({ subsystemPath: result.subsystemPath, detailed: true });
    assert.strictEqual(validation.errors, 0);
  });

  test('считает проверки подсистемы независимо от режима вывода', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-subsystem-checks-'));
    try {
      const service = new SubsystemToolsService();
      const { subsystemPath } = service.compile({
        outputDir: root,
        definition: { name: 'Продажи', content: ['Catalog.Товары'] },
      });
      const quiet = service.validate({ subsystemPath });
      const detailed = service.validate({ subsystemPath, detailed: true });
      assert.deepStrictEqual(quiet.issues, []);
      assert.ok(detailed.issues.length > 0);
      assert.ok(quiet.checks > detailed.issues.length);
      assert.strictEqual(quiet.checks, detailed.checks);

      const xml = fs.readFileSync(subsystemPath, 'utf-8');
      fs.writeFileSync(subsystemPath, xml.replace(/uuid="[^"]+"/, 'uuid="invalid"')
        .replace('<Name>Продажи</Name>', '<Name>123</Name>'));
      const broken = service.validate({ subsystemPath });
      const limited = service.validate({ subsystemPath, detailed: true, maxErrors: 1 });
      assert.strictEqual(broken.errors, 2);
      assert.strictEqual(limited.issues.filter((issue) => issue.severity === 'error').length, 1);
      assert.strictEqual(limited.checks, broken.checks);

      fs.writeFileSync(subsystemPath, '<Invalid');
      assert.strictEqual(service.validate({ subsystemPath }).checks, 1);
      fs.writeFileSync(subsystemPath, '<Invalid/>');
      assert.strictEqual(service.validate({ subsystemPath }).checks, 2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('редактирует и валидирует CommandInterface.xml', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-ci-tools-'));
    new ConfigurationScaffoldService().createConfiguration({ name: 'Конфигурация', outputDir: root });
    const subsystemService = new SubsystemToolsService();
    const subsystem = subsystemService.compile({
      outputDir: root,
      definition: { name: 'Продажи', synonym: 'Продажи' },
    });

    const baseChecks = subsystemService.validate(subsystem).checks;
    const subsystemHome = path.join(path.dirname(subsystem.subsystemPath), 'Продажи');
    const ciService = new CommandInterfaceService();
    const edit = ciService.edit({
      ciPath: path.join(subsystemHome, 'CommandInterface.xml'),
      createIfMissing: true,
      operations: [
        { operation: 'hide', value: ['Catalog.Товары.StandardCommand.Create'] },
        { operation: 'place', value: { command: 'Catalog.Товары.StandardCommand.Create', group: 'NavigationPanelImportant' } },
        { operation: 'order', value: { group: 'NavigationPanelImportant', commands: ['Catalog.Товары.StandardCommand.Create'] } },
        { operation: 'subsystem-order', value: ['Subsystem.Продажи'] },
        { operation: 'group-order', value: ['NavigationPanelImportant'] },
      ],
    });

    assert.strictEqual(edit.changedFiles.length, 1);
    const info = ciService.info({ ciPath: subsystemHome });
    assert.strictEqual(info.visibility[0].common, 'false');
    assert.strictEqual(info.placement[0].group, 'NavigationPanelImportant');
    assert.deepStrictEqual(info.subsystemsOrder, ['Subsystem.Продажи']);

    const validation = ciService.validate({ ciPath: subsystemHome, detailed: true });
    assert.strictEqual(validation.errors, 0);
    assert.strictEqual(validation.checks, 27);
    const quiet = subsystemService.validate(subsystem);
    assert.strictEqual(quiet.commandInterface?.checks, validation.checks);
    assert.strictEqual(quiet.checks, baseChecks + validation.checks);

    const xml = fs.readFileSync(edit.ciPath, 'utf-8');
    fs.writeFileSync(edit.ciPath, xml.replace(/xmlns="[^"]+"/, 'xmlns="invalid"')
      .replace('<xr:Common>false</xr:Common>', '<xr:Common>invalid</xr:Common>'));
    const broken = subsystemService.validate(subsystem);
    const limited = subsystemService.validate({ ...subsystem, detailed: true, maxErrors: 1 });
    assert.strictEqual(broken.commandInterface?.errors, 2);
    assert.strictEqual(limited.commandInterface?.errors, 1);
    assert.strictEqual(limited.commandInterface.checks, validation.checks);
    assert.strictEqual(limited.checks, quiet.checks);

    fs.writeFileSync(edit.ciPath, '<Invalid');
    assert.strictEqual(subsystemService.validate(subsystem).checks, baseChecks + 1);
    fs.writeFileSync(edit.ciPath, '<Invalid/>');
    assert.strictEqual(subsystemService.validate(subsystem).checks, baseChecks + 2);
  });

  test('распознаёт ссылки на команды с именами на кириллице и латинице', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-command-refs-'));
    try {
      const service = new CommandInterfaceService();
      const invalid = 'CommonCommand.Открыть-Справку';
      const { ciPath } = service.edit({
        ciPath: root,
        createIfMissing: true,
        operations: [{
          operation: 'hide',
          value: [
            'Catalog.Контрагенты.Command.ОткрытьКарточку',
            'CommonCommand.ОткрытьСправку',
            'Catalog.Контрагенты.StandardCommand.Создать',
            'Catalog.Products.Command.Open_2',
            'CommonCommand.Help',
            'Catalog.Products.StandardCommand.Create',
            '0:12345678-1234-1234-1234-123456789abc',
            invalid,
          ],
        }],
      });

      const result = service.validate({ ciPath });
      assert.strictEqual(result.errors, 0);
      assert.deepStrictEqual(result.issues, [{
        severity: 'warning',
        message: `Нераспознанный формат ссылки команды: ${invalid}`,
      }]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // Issue #24: повтор той же правки — не изменение. Раньше каждый повтор дописывал лишний
  // `\t` перед секцией (правка не была идемпотентной даже на LF), а на CRLF-файле секции,
  // собранные с `\n`, давали побайтовое отличие только в EOL — файл попадал в changedFiles.
  suite('CommandInterfaceService.edit — идемпотентность повтора', () => {
    const OPERATIONS = [
      { operation: 'hide', value: ['Catalog.Товары.StandardCommand.Create'] },
      { operation: 'place', value: { command: 'Catalog.Товары.StandardCommand.Create', group: 'NavigationPanelImportant' } },
      { operation: 'order', value: { group: 'NavigationPanelImportant', commands: ['Catalog.Товары.StandardCommand.Create'] } },
      { operation: 'subsystem-order', value: ['Subsystem.Продажи'] },
      { operation: 'group-order', value: ['NavigationPanelImportant'] },
    ] as const;

    function createSubsystemHome(): string {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-ci-idempotent-'));
      new ConfigurationScaffoldService().createConfiguration({ name: 'Конфигурация', outputDir: root });
      const subsystem = new SubsystemToolsService().compile({
        outputDir: root,
        definition: { name: 'Продажи', synonym: 'Продажи' },
      });
      return path.join(path.dirname(subsystem.subsystemPath), 'Продажи');
    }

    test('секции вставляются с одним отступом, как в выгрузке платформы', () => {
      const ciService = new CommandInterfaceService();
      const result = ciService.edit({ ciPath: createSubsystemHome(), createIfMissing: true, operations: OPERATIONS });

      // Файл создан в формате выгрузки платформы (CRLF, #165) — вставки наследуют его EOL.
      const xml = fs.readFileSync(result.ciPath, 'utf-8');
      for (const section of ['CommandsVisibility', 'CommandsPlacement', 'CommandsOrder', 'SubsystemsOrder', 'GroupsOrder']) {
        assert.ok(xml.includes(`\r\n\t<${section}>\r\n\t\t<`), `секция ${section} обязана стоять на одном \\t`);
        assert.ok(xml.includes(`\r\n\t</${section}>\r\n`), `закрытие ${section} обязано стоять на одном \\t`);
      }
    });

    for (const eol of ['\n', '\r\n'] as const) {
      test(`повтор тех же операций на ${eol === '\n' ? 'LF' : 'CRLF'}-файле: changedFiles пуст, байты не меняются`, () => {
        const ciService = new CommandInterfaceService();
        const home = createSubsystemHome();
        const first = ciService.edit({ ciPath: home, createIfMissing: true, operations: OPERATIONS });
        const original = fs.readFileSync(first.ciPath, 'utf-8').replace(/\r?\n/g, eol);
        fs.writeFileSync(first.ciPath, original, 'utf-8');

        const repeat = ciService.edit({ ciPath: home, operations: OPERATIONS });

        assert.deepStrictEqual(repeat.changedFiles, []);
        assert.strictEqual(fs.readFileSync(first.ciPath, 'utf-8'), original);
      });
    }

    test('createIfMissing без операций: созданный файл попадает в changedFiles', () => {
      const ciService = new CommandInterfaceService();
      const result = ciService.edit({ ciPath: createSubsystemHome(), createIfMissing: true, operations: [] });

      assert.ok(fs.existsSync(result.ciPath));
      assert.deepStrictEqual(result.changedFiles, [result.ciPath]);
    });
  });
});
