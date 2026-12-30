import * as assert from 'assert';
import fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { mock } from 'node:test';
import { writeFileAtomic } from '../../infra/fs/AtomicFileWriter';
import {
  FS_RM_MAX_RETRIES,
  FS_RM_RETRY_DELAY_MS,
  removeFileWithRetries,
  removePathWithRetries,
} from '../../infra/fs/PathRemoval';
import { FS_RENAME_MAX_RETRIES, renamePathWithRetries } from '../../infra/fs/PathRename';
import { ConfigurationXmlEditor } from '../../infra/xml/ConfigurationXmlEditor';
import { MetadataXmlCreator } from '../../infra/xml/MetadataXmlCreator';

/**
 * Windows держит свежезаписанный файл дескрипторами антивируса, индексатора и
 * watcher'ов: `rename` поверх цели и `rm` временного файла на короткое время
 * падают EPERM/EBUSY/ENOTEMPTY. Быстрые серии мутаций через MCP не должны
 * оставлять осиротевшие файлы и несогласованный Configuration.xml.
 */

function tmpDir(prefix = 'onecdev-fs-retry-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fsError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

function withRenameMock(
  implementation: (oldPath: string, newPath: string) => void,
  action: () => void
): void {
  const context = mock.method(fs, 'renameSync', (oldPath: string, newPath: string): void => {
    implementation(oldPath, newPath);
  });
  try {
    action();
  } finally {
    context.mock.restore();
  }
}

function originalRename(): (oldPath: string, newPath: string) => void {
  return fs.renameSync;
}

function writeMinimalConfig(configRoot: string, childObjects = '<ChildObjects/>'): string {
  const configXml = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<MetaDataObject version="2.21">',
    '\t<Configuration>',
    '\t\t<Properties><Name>Тест</Name><Synonym/></Properties>',
    `\t\t${childObjects}`,
    '\t</Configuration>',
    '</MetaDataObject>',
    '',
  ].join('\n');
  const configPath = path.join(configRoot, 'Configuration.xml');
  fs.writeFileSync(configPath, configXml, 'utf-8');
  return configXml;
}

suite('PathRename.renamePathWithRetries: повторы переименования на Windows-блокировках', function () {
  this.timeout(30000);

  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    test(`${code} на первых попытках — rename повторяется и завершается успешно`, () => {
      const dir = tmpDir();
      const from = path.join(dir, 'Старое.xml');
      const to = path.join(dir, 'Новое.xml');
      fs.writeFileSync(from, 'содержимое', 'utf-8');
      const realRename = originalRename();
      let attempts = 0;
      withRenameMock((oldPath, newPath) => {
        attempts += 1;
        if (attempts <= 2) {
          throw fsError(code);
        }
        realRename(oldPath, newPath);
      }, () => {
        renamePathWithRetries(from, to);
      });
      assert.strictEqual(attempts, 3);
      assert.ok(!fs.existsSync(from));
      assert.strictEqual(fs.readFileSync(to, 'utf-8'), 'содержимое');
    });
  }

  test('исчерпание попыток: исходная ошибка пробрасывается, файл не потерян', () => {
    const dir = tmpDir();
    const from = path.join(dir, 'Старое.xml');
    const to = path.join(dir, 'Новое.xml');
    fs.writeFileSync(from, 'содержимое', 'utf-8');
    let attempts = 0;
    let thrown: unknown;
    withRenameMock(() => {
      attempts += 1;
      throw fsError('EPERM');
    }, () => {
      try {
        renamePathWithRetries(from, to);
      } catch (error) {
        thrown = error;
      }
    });
    assert.strictEqual(attempts, FS_RENAME_MAX_RETRIES + 1, 'должны быть исчерпаны все попытки');
    assert.strictEqual((thrown as NodeJS.ErrnoException).code, 'EPERM');
    assert.ok(fs.existsSync(from), 'источник остался на месте');
    assert.ok(!fs.existsSync(to));
  });

  for (const code of ['ENOENT', 'ENOTEMPTY']) {
    test(`неповторяемая ошибка ${code} пробрасывается с первой попытки`, () => {
      const dir = tmpDir();
      const from = path.join(dir, 'Старое.xml');
      const to = path.join(dir, 'Новое.xml');
      let attempts = 0;
      withRenameMock(() => {
        attempts += 1;
        throw fsError(code);
      }, () => {
        assert.throws(() => { renamePathWithRetries(from, to); }, (error: NodeJS.ErrnoException) => error.code === code);
      });
      assert.strictEqual(attempts, 1);
    });
  }

  test('ошибка без кода ФС не повторяется', () => {
    let attempts = 0;
    withRenameMock(() => {
      attempts += 1;
      throw new Error('не файловая ошибка');
    }, () => {
      assert.throws(() => { renamePathWithRetries('A', 'B'); }, /не файловая ошибка/);
    });
    assert.strictEqual(attempts, 1);
  });
});

suite('AtomicFileWriter: устойчивость к Windows-блокировкам rename и очистке', function () {
  this.timeout(30000);

  test('EPERM на rename временного файла — запись повторяется и доходит до цели', () => {
    const dir = tmpDir();
    const target = path.join(dir, 'Configuration.xml');
    fs.writeFileSync(target, 'прежнее', 'utf-8');
    const realRename = originalRename();
    let failed = 0;
    withRenameMock((oldPath, newPath) => {
      if (newPath === target && failed < 2) {
        failed += 1;
        throw fsError('EPERM');
      }
      realRename(oldPath, newPath);
    }, () => {
      writeFileAtomic(target, 'новое');
    });
    assert.strictEqual(failed, 2);
    assert.strictEqual(fs.readFileSync(target, 'utf-8'), 'новое');
    assert.deepStrictEqual(fs.readdirSync(dir), ['Configuration.xml'], 'временный файл не остался');
  });

  test('постоянный EPERM: цель не испорчена, временный файл убран с повторами rmSync', () => {
    const dir = tmpDir();
    const target = path.join(dir, 'Занято.xml');
    fs.writeFileSync(target, 'прежнее', 'utf-8');
    const realRename = originalRename();
    let renameFailed = 0;
    const realRm = fs.rmSync;
    const rmOptions: NonNullable<Parameters<typeof fs.rmSync>[1]>[] = [];
    const rmContext = mock.method(fs, 'rmSync', (rmTarget: Parameters<typeof fs.rmSync>[0], options?: Parameters<typeof fs.rmSync>[1]): void => {
      rmOptions.push(options ?? {});
      realRm(rmTarget, options);
    });
    try {
      withRenameMock((oldPath, newPath) => {
        if (newPath === target) {
          renameFailed += 1;
          throw fsError('EBUSY');
        }
        realRename(oldPath, newPath);
      }, () => {
        assert.throws(() => { writeFileAtomic(target, 'новое'); }, (error: NodeJS.ErrnoException) => error.code === 'EBUSY');
      });
    } finally {
      rmContext.mock.restore();
    }
    assert.strictEqual(renameFailed, FS_RENAME_MAX_RETRIES + 1);
    assert.strictEqual(fs.readFileSync(target, 'utf-8'), 'прежнее');
    assert.deepStrictEqual(fs.readdirSync(dir), ['Занято.xml']);
    assert.ok(rmOptions.length > 0, 'очистка обязана идти через removePathWithRetries');
    assert.strictEqual(rmOptions[rmOptions.length - 1].maxRetries, FS_RM_MAX_RETRIES);
    assert.strictEqual(rmOptions[rmOptions.length - 1].retryDelay, FS_RM_RETRY_DELAY_MS);
  });

  test('removePathWithRetries удаляет каталог и не падает на отсутствующем пути', () => {
    const dir = tmpDir();
    const nested = path.join(dir, 'a', 'b.txt');
    fs.mkdirSync(path.dirname(nested), { recursive: true });
    fs.writeFileSync(nested, 'x', 'utf-8');
    removePathWithRetries(path.join(dir, 'a'));
    assert.ok(!fs.existsSync(path.join(dir, 'a')));
    assert.doesNotThrow(() => { removePathWithRetries(path.join(dir, 'нет-такого')); });
  });
});

suite('PathRemoval.removeFileWithRetries: повторы удаления файла без рекурсии', function () {
  this.timeout(30000);

  test('EPERM на первых попытках — удаление файла повторяется и завершается успешно', () => {
    const dir = tmpDir();
    const file = path.join(dir, 'staging.part');
    fs.writeFileSync(file, 'staging', 'utf-8');
    const realRm = fs.rmSync;
    let attempts = 0;
    const context = mock.method(
      fs,
      'rmSync',
      (targetPath: Parameters<typeof fs.rmSync>[0], options?: Parameters<typeof fs.rmSync>[1]): void => {
        attempts += 1;
        if (attempts <= 2) {
          throw fsError('EPERM');
        }
        realRm(targetPath, options);
      }
    );
    try {
      removeFileWithRetries(file);
    } finally {
      context.mock.restore();
    }
    assert.strictEqual(attempts, 3);
    assert.ok(!fs.existsSync(file));
  });

  test('исчерпание повторов EPERM: исходная ошибка пробрасывается, файл остаётся', () => {
    const dir = tmpDir();
    const file = path.join(dir, 'staging.part');
    fs.writeFileSync(file, 'staging', 'utf-8');
    let attempts = 0;
    let thrown: unknown;
    const context = mock.method(fs, 'rmSync', (): void => {
      attempts += 1;
      throw fsError('EPERM');
    });
    try {
      removeFileWithRetries(file);
    } catch (error) {
      thrown = error;
    } finally {
      context.mock.restore();
    }
    assert.strictEqual(attempts, FS_RM_MAX_RETRIES + 1, 'должны быть исчерпаны все попытки');
    assert.strictEqual((thrown as NodeJS.ErrnoException).code, 'EPERM');
    assert.ok(fs.existsSync(file), 'файл остался на месте');
  });

  test('отсутствующий путь — не ошибка', () => {
    const dir = tmpDir();
    assert.doesNotThrow(() => { removeFileWithRetries(path.join(dir, 'нет-такого.epf')); });
  });

  test('каталог не удаляется рекурсивно и его содержимое остаётся целым', () => {
    const dir = tmpDir();
    const folder = path.join(dir, 'folder.epf');
    const important = path.join(folder, 'important.txt');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(important, 'important', 'utf-8');
    assert.throws(
      () => { removeFileWithRetries(folder); },
      (error: NodeJS.ErrnoException) => ['EISDIR', 'ERR_FS_EISDIR'].includes(error.code ?? '')
    );
    assert.ok(fs.lstatSync(folder).isDirectory());
    assert.strictEqual(fs.readFileSync(important, 'utf-8'), 'important');
  });
});

suite('ConfigurationXmlEditor: переименование объекта переживает EPERM', function () {
  this.timeout(30000);

  test('EPERM на rename файла объекта — повтор и успешное переименование', () => {
    const dir = tmpDir();
    const catalogs = path.join(dir, 'Catalogs');
    fs.mkdirSync(catalogs, { recursive: true });
    const oldXmlPath = path.join(catalogs, 'Контрагенты.xml');
    fs.writeFileSync(
      oldXmlPath,
      '<?xml version="1.0" encoding="utf-8"?>\n<MetaDataObject><Catalog><Properties><Name>Контрагенты</Name></Properties></Catalog></MetaDataObject>',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'Configuration.xml'),
      [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<MetaDataObject><Configuration><Properties><Name>Тест</Name></Properties>',
        '<ChildObjects><Catalog>Контрагенты</Catalog></ChildObjects></Configuration></MetaDataObject>',
      ].join('\n'),
      'utf-8'
    );
    const realRename = originalRename();
    let failed = 0;
    withRenameMock((oldPath, newPath) => {
      if (oldPath === oldXmlPath && failed === 0) {
        failed += 1;
        throw fsError('EPERM');
      }
      realRename(oldPath, newPath);
    }, () => {
      const result = new ConfigurationXmlEditor().renameMetadataObject(oldXmlPath, 'Catalog', 'Партнеры');
      assert.strictEqual(result.success, true);
    });
    assert.strictEqual(failed, 1);
    assert.ok(fs.existsSync(path.join(catalogs, 'Партнеры.xml')));
    assert.ok(!fs.existsSync(oldXmlPath));
  });
});

suite('MetadataXmlCreator: откат созданных файлов при сбое регистрации', function () {
  this.timeout(30000);

  test('сбой rename Configuration.xml (EPERM): файлы объекта убраны, ошибка с кодом ФС', () => {
    const configRoot = tmpDir();
    const originalConfig = writeMinimalConfig(configRoot);
    const realRename = originalRename();
    let failedRenames = 0;
    const mockContext = mock.method(fs, 'renameSync', (oldPath: string, newPath: string): void => {
      if (newPath.toLowerCase().endsWith('configuration.xml')) {
        failedRenames += 1;
        throw fsError('EPERM');
      }
      realRename(oldPath, newPath);
    });
    let result: ReturnType<MetadataXmlCreator['addRootObject']>;
    try {
      result = new MetadataXmlCreator().addRootObject({ configRoot, kind: 'HTTPService', name: 'ТестОткат' });
    } finally {
      mockContext.mock.restore();
    }
    assert.strictEqual(failedRenames, FS_RENAME_MAX_RETRIES + 1);
    assert.strictEqual(result.success, false);
    assert.ok(result.errors.join(' ').includes('EPERM'), `ожидался код EPERM: ${result.errors.join(' ')}`);
    assert.ok(!fs.existsSync(path.join(configRoot, 'HTTPServices', 'ТестОткат.xml')));
    assert.ok(!fs.existsSync(path.join(configRoot, 'HTTPServices', 'ТестОткат')));
    assert.strictEqual(fs.readFileSync(path.join(configRoot, 'Configuration.xml'), 'utf-8'), originalConfig);
  });

  test('отказ регистрации (нет ChildObjects в Configuration.xml): файлы объекта тоже убраны', () => {
    const configRoot = tmpDir();
    const originalConfig = writeMinimalConfig(configRoot, '');
    const result = new MetadataXmlCreator().addRootObject({ configRoot, kind: 'HTTPService', name: 'ТестОтказ' });
    assert.strictEqual(result.success, false);
    assert.ok(!fs.existsSync(path.join(configRoot, 'HTTPServices', 'ТестОтказ.xml')));
    assert.ok(!fs.existsSync(path.join(configRoot, 'HTTPServices', 'ТестОтказ')));
    assert.strictEqual(fs.readFileSync(path.join(configRoot, 'Configuration.xml'), 'utf-8'), originalConfig);
  });

  test('зарегистрированный объект: повторный add → «уже существует» без диагностики сирот', () => {
    const configRoot = tmpDir();
    writeMinimalConfig(configRoot);
    const creator = new MetadataXmlCreator();
    assert.strictEqual(creator.addRootObject({ configRoot, kind: 'HTTPService', name: 'Сервис' }).success, true);
    const result = creator.addRootObject({ configRoot, kind: 'HTTPService', name: 'Сервис' });
    assert.strictEqual(result.success, false);
    assert.deepStrictEqual(result.errors, ['Объект "HTTPService.Сервис" уже существует.']);
  });

  test('осиротевшие файлы без регистрации: диагностика вместо сухого «уже существует»', () => {
    const configRoot = tmpDir();
    writeMinimalConfig(configRoot);
    const serviceDir = path.join(configRoot, 'HTTPServices');
    fs.mkdirSync(serviceDir, { recursive: true });
    const orphanPath = path.join(serviceDir, 'Сирота.xml');
    fs.writeFileSync(orphanPath, '<orphan/>', 'utf-8');
    const result = new MetadataXmlCreator().addRootObject({ configRoot, kind: 'HTTPService', name: 'Сирота' });
    assert.strictEqual(result.success, false);
    const message = result.errors.join(' ');
    assert.ok(message.includes('уже существует'), message);
    assert.ok(message.includes('не зарегистрирован'), message);
    assert.ok(message.includes('Сирота.xml'), message);
    assert.strictEqual(fs.readFileSync(orphanPath, 'utf-8'), '<orphan/>', 'чужие файлы не удаляются');
  });

  test('быстрая серия разнотипных addRootObject подряд: все успешны, Configuration.xml согласован', () => {
    const configRoot = tmpDir();
    writeMinimalConfig(configRoot);
    const creator = new MetadataXmlCreator();
    const additions: readonly { kind: 'HTTPService' | 'CommonModule' | 'Catalog'; name: string; folder: string; tag: string }[] = [
      { kind: 'HTTPService', name: 'Сервис1', folder: 'HTTPServices', tag: 'HTTPService' },
      { kind: 'CommonModule', name: 'Модуль1', folder: 'CommonModules', tag: 'CommonModule' },
      { kind: 'Catalog', name: 'Справочник1', folder: 'Catalogs', tag: 'Catalog' },
      { kind: 'HTTPService', name: 'Сервис2', folder: 'HTTPServices', tag: 'HTTPService' },
    ];
    for (const item of additions) {
      const result = creator.addRootObject({ configRoot, kind: item.kind, name: item.name });
      assert.strictEqual(result.success, true, `${item.kind}.${item.name}: ${result.errors.join('; ')}`);
      assert.ok(fs.existsSync(path.join(configRoot, item.folder, `${item.name}.xml`)));
    }
    const configXml = fs.readFileSync(path.join(configRoot, 'Configuration.xml'), 'utf-8');
    for (const item of additions) {
      assert.ok(configXml.includes(`<${item.tag}>${item.name}</${item.tag}>`), `нет регистрации ${item.kind}.${item.name}`);
    }
  });
});
