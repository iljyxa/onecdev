import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ConfigurationXmlEditor } from '../../infra/xml/ConfigurationXmlEditor';
import { FS_RENAME_MAX_RETRIES } from '../../infra/fs/PathRename';

interface FsModuleWithRename {
  renameSync: typeof fs.renameSync;
}

suite('configurationXmlEditor', () => {
  test('Изменяет свойства Configuration.xml и роли по умолчанию', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-cfg-'));
    const configPath = path.join(dir, 'Configuration.xml');
    fs.writeFileSync(
      configPath,
      `<?xml version="1.0" encoding="utf-8"?>
<MetaDataObject>
  <Configuration>
    <Properties>
      <Name>Тест</Name>
      <Version>1.0</Version>
      <Synonym>
        <v8:item><v8:lang>ru</v8:lang><v8:content>Старое</v8:content></v8:item>
      </Synonym>
      <DefaultRoles>
        <xr:Item xsi:type="xr:MDObjectRef">Role.СтаршаяРоль</xr:Item>
      </DefaultRoles>
    </Properties>
    <ChildObjects></ChildObjects>
  </Configuration>
</MetaDataObject>`,
      'utf-8'
    );
    const editor = new ConfigurationXmlEditor();
    const r1 = editor.modifyConfigurationProperty(configPath, 'Version', '2.0', 'scalar');
    const r2 = editor.modifyConfigurationProperty(configPath, 'Synonym', 'Новое', 'localized');
    const r3 = editor.setDefaultRoles(configPath, ['НоваяРоль']);

    assert.strictEqual(r1.success, true);
    assert.strictEqual(r2.success, true);
    assert.strictEqual(r3.success, true);
    const saved = fs.readFileSync(configPath, 'utf-8');
    assert.ok(saved.includes('<Version>2.0</Version>'));
    assert.ok(saved.includes('<v8:content>Новое</v8:content>'));
    assert.ok(saved.includes('Role.НоваяРоль'));
  });

  test('Развёртывает самозакрывающийся <DefaultRoles/> при добавлении роли', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-cfg-'));
    const configPath = path.join(dir, 'Configuration.xml');
    fs.writeFileSync(
      configPath,
      `<?xml version="1.0" encoding="utf-8"?>
<MetaDataObject>
  <Configuration>
    <Properties>
      <Name>Тест</Name>
      <ScriptVariant>Russian</ScriptVariant>
      <DefaultRoles/>
    </Properties>
    <ChildObjects/>
  </Configuration>
</MetaDataObject>`,
      'utf-8'
    );
    const editor = new ConfigurationXmlEditor();
    const added = editor.addDefaultRole(configPath, 'БазовыеПрава');
    assert.strictEqual(added.success, true);
    assert.strictEqual(added.changed, true);
    const after = fs.readFileSync(configPath, 'utf-8');
    assert.ok(!/<DefaultRoles\s*\/>/.test(after), 'остался self-closing блок');
    assert.ok(after.includes('<xr:Item xsi:type="xr:MDObjectRef">Role.БазовыеПрава</xr:Item>'));

    const cleared = editor.setDefaultRoles(configPath, []);
    assert.strictEqual(cleared.success, true);
    const empty = fs.readFileSync(configPath, 'utf-8');
    assert.ok(/<DefaultRoles\s*\/>/.test(empty), 'после очистки блок должен схлопнуться');
  });

  test('modifyConfigurationProperty с multiEnum DefaultRoles переиспользует setDefaultRoles', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-cfg-'));
    const configPath = path.join(dir, 'Configuration.xml');
    fs.writeFileSync(
      configPath,
      `<?xml version="1.0" encoding="utf-8"?>
<MetaDataObject>
  <Configuration>
    <Properties>
      <Name>Тест</Name>
      <DefaultRoles/>
    </Properties>
    <ChildObjects/>
  </Configuration>
</MetaDataObject>`,
      'utf-8'
    );
    const editor = new ConfigurationXmlEditor();
    const result = editor.modifyConfigurationProperty(configPath, 'DefaultRoles', ['Role.Один', 'Два'], 'multiEnum');
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.changed, true);
    const saved = fs.readFileSync(configPath, 'utf-8');
    assert.ok(saved.includes('<xr:Item xsi:type="xr:MDObjectRef">Role.Один</xr:Item>'));
    assert.ok(saved.includes('<xr:Item xsi:type="xr:MDObjectRef">Role.Два</xr:Item>'));
    assert.ok(!saved.includes('<DefaultRoles>Role.Один,Role.Два'), 'не должно сериализоваться как scalar строка');
  });

  test('Добавляет и удаляет объект из ChildObjects', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-cfg-'));
    fs.mkdirSync(path.join(dir, 'Catalogs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Catalogs', 'Клиенты.xml'), '<MetaDataObject />', 'utf-8');
    const configPath = path.join(dir, 'Configuration.xml');
    fs.writeFileSync(
      configPath,
      `<?xml version="1.0" encoding="utf-8"?>
<MetaDataObject>
  <Configuration>
    <Properties><Name>Тест</Name></Properties>
    <ChildObjects>
      <SessionParameter>ТекущийПользователь</SessionParameter>
    </ChildObjects>
  </Configuration>
</MetaDataObject>`,
      'utf-8'
    );
    const editor = new ConfigurationXmlEditor();
    const addRes = editor.addChildObject(configPath, 'Catalog.Клиенты');
    const delRes = editor.removeChildObject(configPath, 'Catalog.Клиенты');
    assert.strictEqual(addRes.success, true);
    assert.strictEqual(delRes.success, true);
    const saved = fs.readFileSync(configPath, 'utf-8');
    assert.ok(!saved.includes('<Catalog>Клиенты</Catalog>'));
    assert.ok(saved.includes('<SessionParameter>ТекущийПользователь</SessionParameter>'));
  });

  test('Изменяет список владельцев справочника', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-catalog-'));
    const catalogPath = path.join(dir, 'Клиенты.xml');
    fs.writeFileSync(
      catalogPath,
      `<?xml version="1.0" encoding="utf-8"?>
<MetaDataObject>
  <Catalog>
    <Properties>
      <Name>Клиенты</Name>
      <Owners/>
      <SubordinationUse>ToItems</SubordinationUse>
    </Properties>
  </Catalog>
</MetaDataObject>`,
      'utf-8'
    );
    const editor = new ConfigurationXmlEditor();
    const addRes = editor.modifyObjectProperty(catalogPath, {
      targetKind: 'Self',
      targetName: 'Клиенты',
      propertyKey: 'Owners',
      valueKind: 'metadataReferenceList',
      value: ['Catalog.Контрагенты', 'Catalog.Партнеры'],
    });
    assert.strictEqual(addRes.success, true);
    let saved = fs.readFileSync(catalogPath, 'utf-8');
    assert.ok(saved.includes('<xr:Item xsi:type="xr:MDObjectRef">Catalog.Контрагенты</xr:Item>'));
    assert.ok(saved.includes('<xr:Item xsi:type="xr:MDObjectRef">Catalog.Партнеры</xr:Item>'));

    const removeRes = editor.modifyObjectProperty(catalogPath, {
      targetKind: 'Self',
      targetName: 'Клиенты',
      propertyKey: 'Owners',
      valueKind: 'metadataReferenceList',
      value: [],
    });
    assert.strictEqual(removeRes.success, true);
    saved = fs.readFileSync(catalogPath, 'utf-8');
    assert.ok(saved.includes('<Owners/>'));
  });

  test('Изменяет списки полей через xr:Field', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-catalog-'));
    const catalogPath = path.join(dir, 'Клиенты.xml');
    fs.writeFileSync(
      catalogPath,
      `<?xml version="1.0" encoding="utf-8"?>
<MetaDataObject>
  <Catalog>
    <Properties>
      <Name>Клиенты</Name>
      <InputByString/>
      <DataLockFields/>
    </Properties>
  </Catalog>
</MetaDataObject>`,
      'utf-8'
    );
    const editor = new ConfigurationXmlEditor();
    const result = editor.modifyObjectProperty(catalogPath, {
      targetKind: 'Self',
      targetName: 'Клиенты',
      propertyKey: 'InputByString',
      valueKind: 'metadataFieldList',
      value: ['Catalog.Клиенты.StandardAttribute.Code', 'Catalog.Клиенты.StandardAttribute.Description'],
    });
    assert.strictEqual(result.success, true);
    let saved = fs.readFileSync(catalogPath, 'utf-8');
    assert.ok(saved.includes('<xr:Field>Catalog.Клиенты.StandardAttribute.Code</xr:Field>'));
    assert.ok(saved.includes('<xr:Field>Catalog.Клиенты.StandardAttribute.Description</xr:Field>'));
    assert.ok(!saved.includes('<xr:Item'));

    const lockResult = editor.modifyObjectProperty(catalogPath, {
      targetKind: 'Self',
      targetName: 'Клиенты',
      propertyKey: 'DataLockFields',
      valueKind: 'metadataFieldList',
      value: ['Catalog.Клиенты.Attribute.Организация'],
    });
    assert.strictEqual(lockResult.success, true);
    saved = fs.readFileSync(catalogPath, 'utf-8');
    assert.ok(saved.includes('<DataLockFields>'));
    assert.ok(saved.includes('<xr:Field>Catalog.Клиенты.Attribute.Организация</xr:Field>'));
    assert.ok(!saved.includes('<xr:Item'));
  });

  test('Переименовывает корневой объект и обновляет Configuration.xml', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-cfg-'));
    const catalogs = path.join(dir, 'Catalogs');
    fs.mkdirSync(catalogs, { recursive: true });
    const oldXmlPath = path.join(catalogs, 'Контрагенты.xml');
    fs.writeFileSync(
      oldXmlPath,
      `<?xml version="1.0" encoding="utf-8"?>
<MetaDataObject><Catalog><Properties><Name>Контрагенты</Name></Properties></Catalog></MetaDataObject>`,
      'utf-8'
    );
    const configPath = path.join(dir, 'Configuration.xml');
    fs.writeFileSync(
      configPath,
      `<?xml version="1.0" encoding="utf-8"?>
<MetaDataObject>
  <Configuration>
    <Properties><Name>Тест</Name></Properties>
    <ChildObjects>
      <Catalog>ДругойСправочник</Catalog>
      <Catalog>Контрагенты</Catalog>
    </ChildObjects>
  </Configuration>
</MetaDataObject>`,
      'utf-8'
    );
    const editor = new ConfigurationXmlEditor();
    const result = editor.renameMetadataObject(oldXmlPath, 'Catalog', 'Партнеры');
    assert.strictEqual(result.success, true);
    assert.ok(fs.existsSync(path.join(catalogs, 'Партнеры.xml')));
    const cfg = fs.readFileSync(configPath, 'utf-8');
    assert.ok(cfg.includes('<Catalog>ДругойСправочник</Catalog>'));
    assert.ok(cfg.includes('<Catalog>Партнеры</Catalog>'));
  });

  suite('переименование корневого объекта и блокировки Windows (#342)', function () {
    this.timeout(30000);

    const OLD_NAME = 'ВременныйСправочник';
    const NEW_NAME = 'ПереименованныйСправочник';

    interface RenameFixture {
      root: string;
      configPath: string;
      catalogsDir: string;
      oldDir: string;
      newDir: string;
      oldXml: string;
      newDeepXml: string;
      partnerXml: string;
      configBefore: string;
      objectBefore: string;
      partnerBefore: string;
    }

    function createFixture(): RenameFixture {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-cfg-rename-'));
      const catalogsDir = path.join(root, 'Catalogs');
      const oldDir = path.join(catalogsDir, OLD_NAME);
      const newDir = path.join(catalogsDir, NEW_NAME);
      fs.mkdirSync(oldDir, { recursive: true });
      const oldXml = path.join(oldDir, `${OLD_NAME}.xml`);
      const newDeepXml = path.join(newDir, `${NEW_NAME}.xml`);
      const partnerXml = path.join(catalogsDir, 'Партнеры.xml');
      const configPath = path.join(root, 'Configuration.xml');

      const objectBefore = `<?xml version="1.0" encoding="utf-8"?>
<MetaDataObject><Catalog><Properties><Name>${OLD_NAME}</Name></Properties></Catalog></MetaDataObject>`;
      const partnerBefore = `<?xml version="1.0" encoding="utf-8"?>
<MetaDataObject><Catalog><Properties><Name>Партнеры</Name></Properties></Catalog></MetaDataObject>
<!-- ссылка: Catalog.${OLD_NAME} -->`;
      const configBefore = `<?xml version="1.0" encoding="utf-8"?>
<MetaDataObject>
  <Configuration>
    <Properties><Name>Тест</Name></Properties>
    <ChildObjects>
      <Catalog>Партнеры</Catalog>
      <Catalog>${OLD_NAME}</Catalog>
    </ChildObjects>
  </Configuration>
</MetaDataObject>`;
      fs.writeFileSync(oldXml, objectBefore, 'utf-8');
      fs.writeFileSync(partnerXml, partnerBefore, 'utf-8');
      fs.writeFileSync(configPath, configBefore, 'utf-8');
      return {
        root,
        configPath,
        catalogsDir,
        oldDir,
        newDir,
        oldXml,
        newDeepXml,
        partnerXml,
        configBefore,
        objectBefore,
        partnerBefore,
      };
    }

    function withRenameMock<T>(
      fault: (oldPath: string, newPath: string) => Error | undefined,
      run: () => T
    ): T {
      const fsModule = require('fs') as FsModuleWithRename;
      const original = fsModule.renameSync;
      fsModule.renameSync = (oldPath: fs.PathLike, newPath: fs.PathLike): void => {
        const error = fault(String(oldPath), String(newPath));
        if (error) {
          throw error;
        }
        original(oldPath, newPath);
      };
      try {
        return run();
      } finally {
        fsModule.renameSync = original;
      }
    }

    function errorWithCode(code: string): Error {
      return Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
    }

    function samePath(left: string, right: string): boolean {
      return path.resolve(left) === path.resolve(right);
    }

    test('повторяет EPERM и EBUSY на переименовании каталога и доводит операцию до конца', () => {
      const fixture = createFixture();
      try {
        const attemptsByCode = ['EPERM', 'EBUSY'];
        let directoryAttempts = 0;
        withRenameMock(
          (oldPath, newPath) => {
            if (samePath(oldPath, fixture.oldDir) && samePath(newPath, fixture.newDir)) {
              const code = attemptsByCode[directoryAttempts];
              directoryAttempts += 1;
              if (code) {
                return errorWithCode(code);
              }
            }
            return undefined;
          },
          () => {
            const result = new ConfigurationXmlEditor().renameMetadataObject(fixture.oldXml, 'Catalog', NEW_NAME);
            assert.strictEqual(result.success, true, result.errors.join('; '));
            assert.strictEqual(directoryAttempts, 3);
          }
        );

        assert.strictEqual(fs.existsSync(fixture.oldDir), false);
        assert.strictEqual(fs.existsSync(fixture.newDir), true);
        assert.ok(fs.readFileSync(fixture.newDeepXml, 'utf-8').includes(`<Name>${NEW_NAME}</Name>`));
        assert.strictEqual(fs.existsSync(path.join(fixture.newDir, `${OLD_NAME}.xml`)), false);
        const config = fs.readFileSync(fixture.configPath, 'utf-8');
        assert.ok(config.includes(`<Catalog>${NEW_NAME}</Catalog>`));
        assert.ok(!config.includes(`<Catalog>${OLD_NAME}</Catalog>`));
        assert.ok(
          fs.readFileSync(fixture.partnerXml, 'utf-8').includes(`Catalog.${NEW_NAME}`),
          'ссылки на переименованный объект должны обновиться'
        );
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    });

    test('исчерпание EPERM возвращает структурированную ошибку и не оставляет переименованный каталог', () => {
      const fixture = createFixture();
      try {
        const innerOldXml = path.join(fixture.newDir, `${OLD_NAME}.xml`);
        let innerAttempts = 0;
        const result = withRenameMock(
          (oldPath, newPath) => {
            if (samePath(oldPath, innerOldXml) && samePath(newPath, fixture.newDeepXml)) {
              innerAttempts += 1;
              return errorWithCode('EPERM');
            }
            return undefined;
          },
          () => new ConfigurationXmlEditor().renameMetadataObject(fixture.oldXml, 'Catalog', NEW_NAME)
        );

        assert.strictEqual(result.success, false);
        assert.strictEqual(result.changed, false);
        assert.deepStrictEqual(result.changedFiles, []);
        assert.strictEqual(innerAttempts, FS_RENAME_MAX_RETRIES + 1);
        const message = result.errors[0];
        assert.ok(message.includes(OLD_NAME) && message.includes(NEW_NAME), message);
        assert.ok(message.includes('EPERM'), message);
        assert.ok(message.includes('Изменения отменены.'), message);
        assert.strictEqual(fs.existsSync(fixture.oldDir), true);
        assert.strictEqual(fs.existsSync(fixture.newDir), false);
        assert.strictEqual(fs.readFileSync(fixture.oldXml, 'utf-8'), fixture.objectBefore);
        assert.strictEqual(fs.readFileSync(fixture.configPath, 'utf-8'), fixture.configBefore);
        assert.strictEqual(fs.readFileSync(fixture.partnerXml, 'utf-8'), fixture.partnerBefore);
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    });

    test('ошибка записи Configuration.xml откатывает XML объекта, ссылки и переименование', () => {
      const fixture = createFixture();
      try {
        const result = withRenameMock(
          (_oldPath, newPath) => (samePath(newPath, fixture.configPath) ? errorWithCode('EIO') : undefined),
          () => new ConfigurationXmlEditor().renameMetadataObject(fixture.oldXml, 'Catalog', NEW_NAME)
        );

        assert.strictEqual(result.success, false);
        const message = result.errors[0];
        assert.ok(message.includes('EIO'), message);
        assert.ok(message.includes('Изменения отменены.'), message);
        assert.strictEqual(fs.existsSync(fixture.oldDir), true);
        assert.strictEqual(fs.existsSync(fixture.newDir), false);
        assert.strictEqual(fs.readFileSync(fixture.oldXml, 'utf-8'), fixture.objectBefore);
        assert.strictEqual(fs.readFileSync(fixture.partnerXml, 'utf-8'), fixture.partnerBefore);
        assert.strictEqual(fs.readFileSync(fixture.configPath, 'utf-8'), fixture.configBefore);
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    });

    test('сбой отката не маскируется и явно сообщается в ошибке', () => {
      const fixture = createFixture();
      try {
        const innerOldXml = path.join(fixture.newDir, `${OLD_NAME}.xml`);
        const result = withRenameMock(
          (oldPath, newPath) => {
            if (samePath(oldPath, innerOldXml) && samePath(newPath, fixture.newDeepXml)) {
              return errorWithCode('EIO');
            }
            if (samePath(oldPath, fixture.newDir) && samePath(newPath, fixture.oldDir)) {
              return errorWithCode('EACCES');
            }
            return undefined;
          },
          () => new ConfigurationXmlEditor().renameMetadataObject(fixture.oldXml, 'Catalog', NEW_NAME)
        );

        assert.strictEqual(result.success, false);
        const message = result.errors[0];
        assert.ok(message.includes('EIO'), message);
        assert.ok(message.includes('Не удалось полностью откатить изменения (EACCES)'), message);
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    });
  });
});
