import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CfeBorrowService } from '../../infra/cfe/CfeBorrowService';
import { extractNestingAwareBlock, findChildMetaElementRange, findNestingAwareElementRange } from '../../infra/xml/XmlUtils';

/**
 * Оболочка заимствованного объекта получала `<ChildObjects/>` только по параллельному списку типов,
 * в котором не было обработок, отчётов и журналов документов (issue #28). `borrowForm`/`borrowChild`
 * для них не находили `<ChildObjects>` и молча ничего не регистрировали, возвращая
 * `alreadyBorrowed: false`. Состав теперь берётся из `META_TYPES[kind].childTags`, а невозможность
 * регистрации — исключение до записи файлов. #84 сверяет реальные заимствования
 * из Конфигуратора, выгруженные платформой 8.3.27 в формат 2.20.
 */

const EXAMPLE_ROOT = path.resolve(__dirname, '../../../example/2.20/src');
const CF_DIR = path.join(EXAMPLE_ROOT, 'cf');
const EVOLC_DIR = path.join(EXAMPLE_ROOT, 'cfe', 'EVOLC');

interface ShellCase {
  typeName: string;
  folder: string;
  objectName: string;
}

const SHELL_CASES: ShellCase[] = [
  { typeName: 'DataProcessor', folder: 'DataProcessors', objectName: 'УправлениеПользователями' },
  { typeName: 'Report', folder: 'Reports', objectName: 'Запасы' },
  { typeName: 'DocumentJournal', folder: 'DocumentJournals', objectName: 'ДокументыСклада' },
];

const GUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

function maskGeneratedUuids(xml: string): string {
  return xml
    .replace(new RegExp(` uuid="${GUID}"`, 'g'), ' uuid="UUID"')
    .replace(new RegExp(`<xr:(TypeId|ValueId)>${GUID}<`, 'g'), '<xr:$1>UUID<');
}

function platformObject(c: ShellCase): string {
  return fs.readFileSync(path.join(EVOLC_DIR, c.folder, `${c.objectName}.xml`), 'utf-8');
}

function expectedShell(c: ShellCase): string {
  const platformXml = platformObject(c);
  const children = findNestingAwareElementRange(platformXml, 'ChildObjects');
  assert.ok(children, 'в эталоне Конфигуратора должен быть блок ChildObjects');
  return `${platformXml.slice(0, children.start)}<ChildObjects/>${platformXml.slice(children.end)}`;
}

function legacyShellWithoutChildObjects(c: ShellCase): string {
  return expectedShell(c).replace('\t\t<ChildObjects/>\r\n', '');
}

/**
 * Зарегистрирован ли дочерний элемент в главном `<ChildObjects>`: структурные (реквизит, команда)
 * пишутся полным блоком с `<Name>`, остальные (макет, форма) — текстовой ссылкой.
 */
function isRegisteredInMainChildObjects(xml: string, childTag: string, childName: string): boolean {
  if (findChildMetaElementRange(xml, childTag, childName)) {
    return true;
  }
  return (extractNestingAwareBlock(xml, 'ChildObjects') ?? '').includes(`<${childTag}>${childName}</${childTag}>`);
}

suite('CfeBorrowService — оболочки и дочерние объекты по выгрузке Конфигуратора (#28, #84)', () => {
  let extDir: string;
  let service: CfeBorrowService;

  setup(() => {
    extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-cfe-child-objects-'));
    const config = fs.readFileSync(path.join(EVOLC_DIR, 'Configuration.xml'), 'utf-8');
    const children = findNestingAwareElementRange(config, 'ChildObjects');
    assert.ok(children);
    fs.writeFileSync(path.join(extDir, 'Configuration.xml'), `${config.slice(0, children.start)}<ChildObjects/>${config.slice(children.end)}`, 'utf-8');
    service = new CfeBorrowService();
  });

  teardown(() => {
    fs.rmSync(extDir, { recursive: true, force: true });
  });

  const objFileOf = (c: ShellCase): string => path.join(extDir, c.folder, `${c.objectName}.xml`);
  const caseOf = (typeName: string): ShellCase => {
    const found = SHELL_CASES.find((c) => c.typeName === typeName);
    assert.ok(found);
    return found;
  };

  for (const c of SHELL_CASES) {
    test(`${c.typeName}: оболочка побайтно совпадает с эталоном и содержит <ChildObjects/>`, () => {
      const result = service.borrowObject(CF_DIR, extDir, c.typeName, c.objectName);

      const objFile = objFileOf(c);
      assert.deepStrictEqual(result, {
        alreadyBorrowed: false,
        files: [objFile, path.join(extDir, 'Configuration.xml')],
      });
      const actual = fs.readFileSync(objFile, 'utf-8');
      assert.strictEqual(maskGeneratedUuids(actual), maskGeneratedUuids(expectedShell(c)));
    });
  }

  const registrations: { typeName: string; childTag: string; childName: string }[] = [
    { typeName: 'DataProcessor', childTag: 'TabularSection', childName: 'Пользователи' },
    { typeName: 'DataProcessor', childTag: 'Attribute', childName: 'Организация' },
    { typeName: 'DataProcessor', childTag: 'Command', childName: 'УправлениеПользователями' },
    { typeName: 'Report', childTag: 'Template', childName: 'ОсновнаяСхемаКомпоновкиДанных' },
    { typeName: 'DocumentJournal', childTag: 'Template', childName: 'Макет' },
  ];

  for (const r of registrations) {
    test(`${r.typeName}: borrowChild ${r.childTag}.${r.childName} регистрирует элемент в <ChildObjects>`, () => {
      const c = caseOf(r.typeName);
      const result = service.borrowChild(CF_DIR, extDir, r.typeName, c.objectName, r.childTag, r.childName);

      const objFile = objFileOf(c);
      const files = [objFile, path.join(extDir, 'Configuration.xml')];
      if (r.childTag === 'Template') {
        files.push(path.join(extDir, c.folder, c.objectName, 'Templates', `${r.childName}.xml`));
      }
      assert.deepStrictEqual(result, { alreadyBorrowed: false, files });
      const xml = fs.readFileSync(objFile, 'utf-8');
      assert.ok(
        isRegisteredInMainChildObjects(xml, r.childTag, r.childName),
        `в XML объекта должен быть зарегистрирован ${r.childTag}.${r.childName}`
      );

      const repeat = service.borrowChild(CF_DIR, extDir, r.typeName, c.objectName, r.childTag, r.childName);
      assert.deepStrictEqual(repeat, { alreadyBorrowed: true, files: [] });
      assert.strictEqual(fs.readFileSync(objFile, 'utf-8'), xml);
    });
  }

  test('Report: регистрация формы и макета побайтно совпадает с выгрузкой Конфигуратора', () => {
    const c = caseOf('Report');
    service.borrowChild(CF_DIR, extDir, c.typeName, c.objectName, 'Template', 'ОсновнаяСхемаКомпоновкиДанных');
    service.borrowForm(CF_DIR, extDir, c.typeName, c.objectName, 'ФормаОтчета');
    assert.strictEqual(maskGeneratedUuids(fs.readFileSync(objFileOf(c), 'utf-8')), maskGeneratedUuids(platformObject(c)));

    const relative = path.join('Reports', 'Запасы', 'Templates', 'ОсновнаяСхемаКомпоновкиДанных.xml');
    const actual = fs.readFileSync(path.join(extDir, relative), 'utf-8');
    const platform = fs.readFileSync(path.join(EVOLC_DIR, relative), 'utf-8');
    assert.strictEqual(maskGeneratedUuids(actual), maskGeneratedUuids(platform));
  });

  test('DocumentJournal: регистрация графы и формы побайтно совпадает с выгрузкой Конфигуратора', () => {
    const c = caseOf('DocumentJournal');
    service.borrowForm(CF_DIR, extDir, c.typeName, c.objectName, 'ФормаСписка');
    service.borrowChild(CF_DIR, extDir, c.typeName, c.objectName, 'Column', 'Склад');
    assert.strictEqual(maskGeneratedUuids(fs.readFileSync(objFileOf(c), 'utf-8')), maskGeneratedUuids(platformObject(c)));

    const repeat = service.borrowChild(CF_DIR, extDir, c.typeName, c.objectName, 'Column', 'Склад');
    assert.deepStrictEqual(repeat, { alreadyBorrowed: true, files: [] });
  });

  test('DataProcessor: borrowForm регистрирует форму в XML обработки', () => {
    // Форм у обработок в example/ нет — во временную копию выгрузки переносится реальная форма
    // справочника: для заимствования важна только структура Forms/<Имя>.xml + Ext/Form.xml.
    const cfDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-cfe-child-objects-cf-'));
    try {
      const sourceForms = path.join(CF_DIR, 'Catalogs', 'ПричиныВозврата', 'Forms');
      const targetForms = path.join(cfDir, 'DataProcessors', 'УправлениеПользователями', 'Forms');
      fs.cpSync(path.join(CF_DIR, 'DataProcessors'), path.join(cfDir, 'DataProcessors'), { recursive: true });
      fs.cpSync(sourceForms, targetForms, { recursive: true });

      const result = service.borrowForm(cfDir, extDir, 'DataProcessor', 'УправлениеПользователями', 'ФормаЭлемента');

      const c = caseOf('DataProcessor');
      const objFile = objFileOf(c);
      const formsDir = path.join(extDir, 'DataProcessors', 'УправлениеПользователями', 'Forms');
      assert.deepStrictEqual(result, {
        alreadyBorrowed: false,
        files: [
          objFile,
          path.join(extDir, 'Configuration.xml'),
          path.join(formsDir, 'ФормаЭлемента.xml'),
          path.join(formsDir, 'ФормаЭлемента', 'Ext', 'Form.xml'),
        ],
      });
      const xml = maskGeneratedUuids(fs.readFileSync(objFile, 'utf-8'));
      assert.strictEqual(
        xml,
        maskGeneratedUuids(expectedShell(c)).replace(
          '\t\t<ChildObjects/>',
          '\t\t<ChildObjects>\r\n\t\t\t<Form>ФормаЭлемента</Form>\r\n\t\t</ChildObjects>'
        )
      );
    } finally {
      fs.rmSync(cfDir, { recursive: true, force: true });
    }
  });

  for (const c of SHELL_CASES) {
    test(`${c.typeName}: оболочке, заимствованной до исправления, <ChildObjects> дописывается с сохранением BOM/CRLF`, () => {
      const objFile = objFileOf(c);
      fs.mkdirSync(path.dirname(objFile), { recursive: true });
      const legacy = legacyShellWithoutChildObjects(c);
      fs.writeFileSync(objFile, legacy, 'utf-8');

      const registration = registrations.find((item) => item.typeName === c.typeName);
      assert.ok(registration);
      const { childTag, childName } = registration;
      const result = service.borrowChild(CF_DIR, extDir, c.typeName, c.objectName, childTag, childName);
      assert.strictEqual(result.alreadyBorrowed, false);
      assert.ok(result.files.includes(objFile));

      const xml = fs.readFileSync(objFile, 'utf-8');
      assert.ok(isRegisteredInMainChildObjects(xml, childTag, childName));
      const children = findNestingAwareElementRange(xml, 'ChildObjects');
      assert.ok(children);
      const inserted = xml.slice(children.start, children.end);
      assert.match(inserted, /^<ChildObjects>\r\n(?:.|\r\n)*\r\n\t\t<\/ChildObjects>$/);
      assert.strictEqual(xml.replace(`\t\t${inserted}\r\n`, ''), legacy);
    });
  }

  test('Report: дескриптор исходного макета без UUID или типа отклоняется до записи в EVOLC', () => {
    const c = caseOf('Report');
    const templateName = 'ОсновнаяСхемаКомпоновкиДанных';
    const sourceFile = path.join(CF_DIR, c.folder, c.objectName, 'Templates', `${templateName}.xml`);
    const source = fs.readFileSync(sourceFile, 'utf-8');
    const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-borrow-template-source-'));
    try {
      const sourceCopy = path.join(sourceRoot, c.folder, c.objectName, 'Templates', `${templateName}.xml`);
      fs.mkdirSync(path.dirname(sourceCopy), { recursive: true });

      for (const invalid of [source.replace(/ uuid="[^"]+"/, ''), source.replace(/<TemplateType>[^<]+<\/TemplateType>/, '')]) {
        fs.writeFileSync(sourceCopy, invalid, 'utf-8');
        assert.throws(
          () => service.borrowChild(sourceRoot, extDir, c.typeName, c.objectName, 'Template', templateName),
          /Не удалось извлечь UUID или тип из XML макета/
        );
        assert.deepStrictEqual(fs.readdirSync(extDir), ['Configuration.xml']);
      }
    } finally {
      fs.rmSync(sourceRoot, { recursive: true, force: true });
    }
  });

  suite('borrowForm: файлы формы уже есть, а запись в XML объекта не попала', () => {
    /** Имитирует формы, оставленные borrowForm до исправления: файл формы есть, регистрации нет. */
    const placeFormFiles = (): void => {
      const formsDir = path.join(extDir, 'DataProcessors', 'УправлениеПользователями', 'Forms');
      fs.mkdirSync(formsDir, { recursive: true });
      fs.copyFileSync(
        path.join(CF_DIR, 'Catalogs', 'ПричиныВозврата', 'Forms', 'ФормаЭлемента.xml'),
        path.join(formsDir, 'ФормаЭлемента.xml')
      );
    };

    test('старая оболочка без <ChildObjects>: форма регистрируется, BOM/CRLF сохраняются', () => {
      const c = caseOf('DataProcessor');
      const objFile = objFileOf(c);
      fs.mkdirSync(path.dirname(objFile), { recursive: true });
      const legacy = legacyShellWithoutChildObjects(c);
      fs.writeFileSync(objFile, legacy, 'utf-8');
      placeFormFiles();

      const result = service.borrowForm(CF_DIR, extDir, 'DataProcessor', 'УправлениеПользователями', 'ФормаЭлемента');

      assert.deepStrictEqual(result, { alreadyBorrowed: false, files: [objFile] });
      assert.strictEqual(
        fs.readFileSync(objFile, 'utf-8'),
        legacy.replace(
          '\t\t</Properties>\r\n',
          '\t\t</Properties>\r\n\t\t<ChildObjects>\r\n\t\t\t<Form>ФормаЭлемента</Form>\r\n\t\t</ChildObjects>\r\n'
        )
      );

      const repeat = service.borrowForm(CF_DIR, extDir, 'DataProcessor', 'УправлениеПользователями', 'ФормаЭлемента');
      assert.deepStrictEqual(repeat, { alreadyBorrowed: true, files: [] });
    });

    test('оболочки объекта нет: она создаётся, форма регистрируется, XML объекта в files один раз', () => {
      placeFormFiles();

      const result = service.borrowForm(CF_DIR, extDir, 'DataProcessor', 'УправлениеПользователями', 'ФормаЭлемента');

      const objFile = objFileOf(caseOf('DataProcessor'));
      assert.deepStrictEqual(result, {
        alreadyBorrowed: false,
        files: [objFile, path.join(extDir, 'Configuration.xml')],
      });
      assert.ok(isRegisteredInMainChildObjects(fs.readFileSync(objFile, 'utf-8'), 'Form', 'ФормаЭлемента'));
    });
  });

  test('XML объекта без <Properties> и <ChildObjects> — явная ошибка, файл не меняется', () => {
    const c = caseOf('Report');
    const objFile = objFileOf(c);
    fs.mkdirSync(path.dirname(objFile), { recursive: true });
    const broken = `<?xml version="1.0" encoding="UTF-8"?>\n<MetaDataObject>\n\t<Report uuid="x"/>\n</MetaDataObject>`;
    fs.writeFileSync(objFile, broken, 'utf-8');

    assert.throws(
      () => service.borrowChild(CF_DIR, extDir, 'Report', c.objectName, 'Template', 'ОсновнаяСхемаКомпоновкиДанных'),
      /Не удалось зарегистрировать Template\.ОсновнаяСхемаКомпоновкиДанных: в XML объекта нет блока <Properties>/
    );
    assert.strictEqual(fs.readFileSync(objFile, 'utf-8'), broken);
  });

  suite('тип без дочерних объектов — ошибка до записи файлов', () => {
    const snapshotExtension = (): Record<string, string> => {
      const files: Record<string, string> = {};
      const walk = (dir: string): void => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
          } else {
            files[path.relative(extDir, full)] = fs.readFileSync(full, 'utf-8');
          }
        }
      };
      walk(extDir);
      return files;
    };

    test('borrowChild у общего модуля отбивается, расширение не меняется', () => {
      const before = snapshotExtension();
      assert.throws(
        () => service.borrowChild(CF_DIR, extDir, 'CommonModule', 'ОбщийМодуль1', 'Template', 'Макет'),
        /Тип "CommonModule" не содержит дочерних объектов: заимствование Template\.Макет невозможно/
      );
      assert.deepStrictEqual(snapshotExtension(), before);
    });

    test('borrowForm у константы отбивается, расширение не меняется', () => {
      const before = snapshotExtension();
      assert.throws(
        () => service.borrowForm(CF_DIR, extDir, 'Constant', 'Константа1', 'Форма'),
        /Тип "Constant" не содержит дочерних объектов: заимствование формы Форма невозможно/
      );
      assert.deepStrictEqual(snapshotExtension(), before);
    });

    test('URL-шаблон HTTP-сервиса (контейнер с методами) отбивается, расширение не меняется', () => {
      // Оболочка HTTP-сервиса теперь несёт <ChildObjects/>, но текстовая ссылка <URLTemplate>Имя</URLTemplate>
      // была бы невалидным XML для платформы.
      const before = snapshotExtension();
      assert.throws(
        () => service.borrowChild(CF_DIR, extDir, 'HTTPService', 'Chatbot', 'URLTemplate', 'Шаблон'),
        /Заимствование URLTemplate\.Шаблон не поддерживается: элемент содержит вложенные объекты/
      );
      assert.deepStrictEqual(snapshotExtension(), before);
    });

    test('неизвестный тип по-прежнему отбивается сообщением borrowObject', () => {
      assert.throws(
        () => service.borrowChild(CF_DIR, extDir, 'constructor', 'X', 'Template', 'Макет'),
        /Неизвестный тип метаданных для заимствования: "constructor"/
      );
    });
  });
});
