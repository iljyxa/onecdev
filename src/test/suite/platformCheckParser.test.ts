import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { encode } from 'iconv-lite';
import {
  decodePlatformCheckLogBuffer,
  mapPlatformObjectPathToRelativeFile,
  parsePlatformCheckLog,
} from '../../infra/platform';

const FIXTURES = path.resolve(__dirname, '../../../src/test/fixtures/platform-check');

function readLog(name: string): string {
  return fs.readFileSync(path.join(FIXTURES, name), 'utf-8');
}

suite('PlatformCheckParser — реальные журналы платформы 1С', () => {
  test('CheckConfig без ошибок и CheckModules без ошибок дают clean', () => {
    const config = parsePlatformCheckLog(readLog('checkconfig-clean.txt'));
    assert.deepStrictEqual(config, { status: 'clean', diagnostics: [] });
    const syntax = parsePlatformCheckLog(readLog('checkmodules-clean.txt'));
    assert.deepStrictEqual(syntax, { status: 'clean', diagnostics: [] });
    assert.strictEqual(parsePlatformCheckLog('  Ошибок не обнаружено!  ').status, 'clean');
    assert.strictEqual(parsePlatformCheckLog('Синтаксических ошибок не обнаружено.').status, 'clean');
  });

  test('CheckConfig: ошибки модулей, координаты, сниппеты и пути BSL-модулей', () => {
    const parsed = parsePlatformCheckLog(readLog('checkconfig-errors.txt'));
    assert.strictEqual(parsed.status, 'diagnostics');
    assert.strictEqual(parsed.diagnostics.length, 4);

    const [moduleError, objectError, managerError, formError] = parsed.diagnostics;
    assert.deepStrictEqual(
      {
        objectPath: moduleError.objectPath,
        line: moduleError.line,
        column: moduleError.column,
        severity: moduleError.severity,
        message: moduleError.message,
        checkScope: moduleError.checkScope,
        relativePath: moduleError.relativePath,
      },
      {
        objectPath: 'ОбщийМодуль.GoogleПереводчик.Модуль',
        line: 14,
        column: 1,
        severity: 'error',
        message: 'Ожидается имя формального параметра',
        checkScope: 'Сервер',
        relativePath: path.join('CommonModules', 'GoogleПереводчик', 'Ext', 'Module.bsl'),
      }
    );
    assert.strictEqual(moduleError.snippet, undefined);

    assert.strictEqual(objectError.objectPath, 'Справочник.Валюты.МодульОбъекта');
    assert.strictEqual(objectError.snippet, 'А =<<?>> ;');
    assert.strictEqual(objectError.relativePath, path.join('Catalogs', 'Валюты', 'Ext', 'ObjectModule.bsl'));

    assert.strictEqual(managerError.objectPath, 'Справочник.Валюты.МодульМенеджера');
    assert.strictEqual(managerError.snippet, '#КонецОбласти<<?>>');
    assert.strictEqual(managerError.relativePath, path.join('Catalogs', 'Валюты', 'Ext', 'ManagerModule.bsl'));

    assert.strictEqual(formError.objectPath, 'Справочник.Контрагенты.Форма.ФормаЭлемента.Форма');
    assert.strictEqual(formError.snippet, 'Возврат НесуществующееВыражение +<<?>>;');
    assert.strictEqual(
      formError.relativePath,
      path.join('Catalogs', 'Контрагенты', 'Forms', 'ФормаЭлемента', 'Ext', 'Form', 'Module.bsl')
    );
  });

  test('ошибки расширения: префикс имени и путь расширения (с опцией и без неё)', () => {
    const extensionLog = readLog('checkconfig-extension-errors.txt');
    const withOption = parsePlatformCheckLog(extensionLog, { extensionName: 'EVOLC' });
    const withoutOption = parsePlatformCheckLog(extensionLog);

    for (const parsed of [withOption, withoutOption]) {
      assert.strictEqual(parsed.status, 'diagnostics');
      assert.strictEqual(parsed.diagnostics.length, 1);
      const [item] = parsed.diagnostics;
      assert.strictEqual(item.extensionName, 'EVOLC');
      assert.strictEqual(item.objectPath, 'Справочник.ев_РабочийПроцесс.МодульОбъекта');
      assert.strictEqual(item.line, 3);
      assert.strictEqual(item.column, 1);
      assert.strictEqual(item.relativePath, path.join('Catalogs', 'ев_РабочийПроцесс', 'Ext', 'ObjectModule.bsl'));
    }

    const syntax = parsePlatformCheckLog(readLog('checkmodules-extension-errors.txt'), { extensionName: 'EVOLC' });
    assert.strictEqual(syntax.diagnostics[0]?.message, 'Ожидается имя формального параметра');

    const mismatchedOption = parsePlatformCheckLog(extensionLog, { extensionName: 'Другое' });
    assert.strictEqual(mismatchedOption.diagnostics[0]?.extensionName, 'EVOLC');
  });

  test('CheckConfig с дополнительными флагами: предупреждения без координат и ошибки', () => {
    const parsed = parsePlatformCheckLog(readLog('checkconfig-warnings.txt'));
    assert.strictEqual(parsed.status, 'diagnostics');

    const find = (objectPath: string, message: string) =>
      parsed.diagnostics.find((item) => item.objectPath === objectPath && item.message === message);
    const warning = find('МодульУправляемогоПриложения', 'Пустой обработчик: "ПередНачаломРаботыСистемы"');
    assert.ok(warning);
    assert.strictEqual(warning.severity, 'warning');
    assert.strictEqual(warning.line, undefined);
    assert.strictEqual(warning.relativePath, path.join('Ext', 'ManagedApplicationModule.bsl'));

    assert.strictEqual(
      find('WebСервис.DMILService.Модуль', 'Пустой обработчик: "Ping"')?.relativePath,
      path.join('WebServices', 'DMILService', 'Ext', 'Module.bsl')
    );
    assert.strictEqual(
      find('ОбщаяКоманда.ОткрытьПомощь.МодульКоманды', 'Пустой обработчик: "ОбработкаКоманды"')?.relativePath,
      path.join('CommonCommands', 'ОткрытьПомощь', 'Ext', 'CommandModule.bsl')
    );
    assert.strictEqual(
      find('Справочник.Валюты.МодульОбъекта', 'Не обнаружено ссылок на процедуру: "Плохая"')?.relativePath,
      path.join('Catalogs', 'Валюты', 'Ext', 'ObjectModule.bsl')
    );
    assert.strictEqual(
      find('Справочник.Валюты.МодульОбъекта', 'Не обнаружено ссылок на функцию: "Плохая"'),
      undefined
    );
    assert.strictEqual(
      find('Документ.АвансовыйОтчет.Команда.Команда1.МодульКоманды', 'Пустой обработчик: "ОбработкаКоманды"')?.relativePath,
      path.join('Documents', 'АвансовыйОтчет', 'Commands', 'Команда1', 'Ext', 'CommandModule.bsl')
    );
    assert.strictEqual(
      find('РегистрНакопления.БонусныеБаллы.МодульНабораЗаписей', 'Пустой обработчик: "ОбработкаПроверкиЗаполнения"')?.relativePath,
      path.join('AccumulationRegisters', 'БонусныеБаллы', 'Ext', 'RecordSetModule.bsl')
    );
    assert.strictEqual(
      find('ВнешнийИсточникДанных.ИнтернетМагазин.Таблица.Заказы.МодульМенеджера', 'Пустой обработчик: "ОбработкаПолученияПредставления"')?.relativePath,
      path.join('ExternalDataSources', 'ИнтернетМагазин', 'Tables', 'Заказы', 'Ext', 'ManagerModule.bsl')
    );
    assert.strictEqual(
      find('ВнешнийИсточникДанных.ИнтернетМагазин.Куб.Продажи.ТаблицаИзмерения.Регионы.МодульМенеджера', 'Пустой обработчик: "ОбработкаПолученияДанныхВыбора"')?.relativePath,
      path.join('ExternalDataSources', 'ИнтернетМагазин', 'Cubes', 'Продажи', 'DimensionTables', 'Регионы', 'Ext', 'ManagerModule.bsl')
    );
    assert.ok(parsed.diagnostics.some((item) => item.severity === 'error'));
  });

  test('предупреждение расширения с префиксом имени', () => {
    const parsed = parsePlatformCheckLog(
      'EVOLC Справочник.X.МодульОбъекта Пустой обработчик: "ПередЗаписью"\n',
      { extensionName: 'EVOLC' }
    );
    assert.strictEqual(parsed.diagnostics.length, 1);
    assert.strictEqual(parsed.diagnostics[0].extensionName, 'EVOLC');
    assert.strictEqual(parsed.diagnostics[0].objectPath, 'Справочник.X.МодульОбъекта');
  });

  test('нераспознанный журнал не считается успехом; строки без координат, дубли и сниппеты', () => {
    assert.deepStrictEqual(parsePlatformCheckLog(''), { status: 'unrecognized', diagnostics: [] });
    assert.deepStrictEqual(parsePlatformCheckLog('Пользователь ИБ не идентифицирован'), {
      status: 'unrecognized',
      diagnostics: [],
    });

    const text = [
      '',
      '{Справочник.X}: Без координат (без области)',
      '<<?>>',
      '<<?>>',
      '  ',
      'посторонняя строка',
      '<<?>>',
      '{Справочник.X.МодульОбъекта(1,2)}: Ошибка (Проверка: Сервер)',
      'а<<?>>',
      '{Справочник.X.МодульМенеджера(1,2)}: Ошибка',
      '{Справочник.X.МодульМенеджера(1,2)}: Ошибка',
      'Справочник.X.МодульОбъекта Пустой обработчик: "Тест"',
    ].join('\r\n');
    const parsed = parsePlatformCheckLog(text);
    assert.strictEqual(parsed.status, 'diagnostics');
    assert.strictEqual(parsed.diagnostics.length, 4);

    const [noCoords, first, second, warning] = parsed.diagnostics;
    assert.strictEqual(noCoords.objectPath, 'Справочник.X');
    assert.strictEqual(noCoords.line, undefined);
    assert.strictEqual(noCoords.checkScope, undefined);
    assert.strictEqual(noCoords.severity, 'error');
    assert.strictEqual(noCoords.snippet, '<<?>>');
    assert.strictEqual(first.objectPath, 'Справочник.X.МодульОбъекта');
    assert.strictEqual(first.snippet, 'а<<?>>');
    assert.strictEqual(second.objectPath, 'Справочник.X.МодульМенеджера');
    assert.strictEqual(second.snippet, undefined);
    assert.strictEqual(warning.severity, 'warning');
    assert.strictEqual(warning.message, 'Пустой обработчик: "Тест"');
    assert.strictEqual(warning.relativePath, path.join('Catalogs', 'X', 'Ext', 'ObjectModule.bsl'));
  });
});

suite('PlatformCheckPaths — перевод предметного пути платформы в файл', () => {
  test('корневые модули конфигурации и небезопасные/неизвестные пути', () => {
    assert.strictEqual(
      mapPlatformObjectPathToRelativeFile('Конфигурация.МодульУправляемогоПриложения'),
      path.join('Ext', 'ManagedApplicationModule.bsl')
    );
    assert.strictEqual(mapPlatformObjectPathToRelativeFile('МодульСеанса'), path.join('Ext', 'SessionModule.bsl'));
    assert.strictEqual(mapPlatformObjectPathToRelativeFile('МодульВнешнегоСоединения'), path.join('Ext', 'ExternalConnectionModule.bsl'));
    assert.strictEqual(mapPlatformObjectPathToRelativeFile('МодульОбычногоПриложения'), path.join('Ext', 'OrdinaryApplicationModule.bsl'));

    assert.strictEqual(mapPlatformObjectPathToRelativeFile(''), undefined);
    assert.strictEqual(mapPlatformObjectPathToRelativeFile('   '), undefined);
    assert.strictEqual(mapPlatformObjectPathToRelativeFile('Справочник...Модуль'), undefined);
    assert.strictEqual(mapPlatformObjectPathToRelativeFile('Справочник.X/Y.МодульОбъекта'), undefined);
    assert.strictEqual(mapPlatformObjectPathToRelativeFile('Конфигурация.МодульСеанса.Лишний'), undefined);
    assert.strictEqual(mapPlatformObjectPathToRelativeFile('НеизвестныйТип.X.Модуль'), undefined);
    assert.strictEqual(mapPlatformObjectPathToRelativeFile('Справочник'), undefined);
    assert.strictEqual(mapPlatformObjectPathToRelativeFile('Справочник.X'), undefined);
    assert.strictEqual(mapPlatformObjectPathToRelativeFile('Справочник.X.НеизвестныйХвост'), undefined);
    assert.strictEqual(mapPlatformObjectPathToRelativeFile('Справочник.X.Что.То'), undefined);
    assert.strictEqual(mapPlatformObjectPathToRelativeFile('Справочник.X.Модуль'), undefined);
  });

  test('общие формы, команды, сервисы, слоты модулей и подчинённые объекты', () => {
    const formModule = path.join('CommonForms', 'F', 'Ext', 'Form', 'Module.bsl');
    assert.strictEqual(mapPlatformObjectPathToRelativeFile('ОбщаяФорма.F'), formModule);
    assert.strictEqual(mapPlatformObjectPathToRelativeFile('ОбщаяФорма.F.Форма'), formModule);
    assert.strictEqual(mapPlatformObjectPathToRelativeFile('ОбщаяФорма.F.МодульФормы'), formModule);
    assert.strictEqual(mapPlatformObjectPathToRelativeFile('ОбщаяФорма.F.Лишнее'), undefined);

    assert.strictEqual(
      mapPlatformObjectPathToRelativeFile('ОбщийМодуль.X.Модуль'),
      path.join('CommonModules', 'X', 'Ext', 'Module.bsl')
    );
    assert.strictEqual(
      mapPlatformObjectPathToRelativeFile('HTTPСервис.X.Модуль'),
      path.join('HTTPServices', 'X', 'Ext', 'Module.bsl')
    );
    assert.strictEqual(
      mapPlatformObjectPathToRelativeFile('ОбщаяКоманда.X.МодульКоманды'),
      path.join('CommonCommands', 'X', 'Ext', 'CommandModule.bsl')
    );
    assert.strictEqual(
      mapPlatformObjectPathToRelativeFile('Справочник.X.Команда.C.МодульКоманды'),
      path.join('Catalogs', 'X', 'Commands', 'C', 'Ext', 'CommandModule.bsl')
    );
    assert.strictEqual(mapPlatformObjectPathToRelativeFile('Справочник.X.Команда.C.Лишнее'), undefined);

    assert.strictEqual(
      mapPlatformObjectPathToRelativeFile('Константа.X.МодульМенеджераЗначения'),
      path.join('Constants', 'X', 'Ext', 'ValueManagerModule.bsl')
    );
    assert.strictEqual(
      mapPlatformObjectPathToRelativeFile('РегистрСведений.X.МодульНабораЗаписей'),
      path.join('InformationRegisters', 'X', 'Ext', 'RecordSetModule.bsl')
    );
    assert.strictEqual(
      mapPlatformObjectPathToRelativeFile('Справочник.X.Форма.F.МодульФормы'),
      path.join('Catalogs', 'X', 'Forms', 'F', 'Ext', 'Form', 'Module.bsl')
    );
    assert.strictEqual(
      mapPlatformObjectPathToRelativeFile('Справочник.X.Форма.F'),
      path.join('Catalogs', 'X', 'Forms', 'F', 'Ext', 'Form', 'Module.bsl')
    );
    assert.strictEqual(mapPlatformObjectPathToRelativeFile('Справочник.X.Форма.F.Лишний'), undefined);
    assert.strictEqual(mapPlatformObjectPathToRelativeFile('Справочник.X.МодульКоманды'), undefined);
    assert.strictEqual(
      mapPlatformObjectPathToRelativeFile('ВнешнийИсточникДанных.X.Таблица.T'),
      undefined
    );
    assert.strictEqual(
      mapPlatformObjectPathToRelativeFile('ВнешнийИсточникДанных.X.Таблица'),
      undefined
    );
    assert.strictEqual(
      mapPlatformObjectPathToRelativeFile('ВнешнийИсточникДанных.X.Таблица.T.Форма.F.Форма'),
      path.join('ExternalDataSources', 'X', 'Tables', 'T', 'Forms', 'F', 'Ext', 'Form', 'Module.bsl')
    );
    assert.strictEqual(
      mapPlatformObjectPathToRelativeFile('ВнешнийИсточникДанных.X.Куб.C.ТаблицаИзмерения.D.МодульМенеджера'),
      path.join('ExternalDataSources', 'X', 'Cubes', 'C', 'DimensionTables', 'D', 'Ext', 'ManagerModule.bsl')
    );
  });

  test('нормализация вида платформы: регистр, пробелы, дефисы и ё', () => {
    assert.strictEqual(
      mapPlatformObjectPathToRelativeFile('Регистр накопления.X.МодульНабораЗаписей'),
      path.join('AccumulationRegisters', 'X', 'Ext', 'RecordSetModule.bsl')
    );
    assert.strictEqual(
      mapPlatformObjectPathToRelativeFile('Web-сервис.X.Модуль'),
      path.join('WebServices', 'X', 'Ext', 'Module.bsl')
    );
    assert.strictEqual(
      mapPlatformObjectPathToRelativeFile('ПланВидовРасчета.X.МодульМенеджера'),
      path.join('ChartsOfCalculationTypes', 'X', 'Ext', 'ManagerModule.bsl')
    );
  });
});

suite('PlatformCheckParser — декодирование файла /Out', () => {
  test('UTF-16LE/BE, UTF-8 с BOM, обычный UTF-8 и cp866 без BOM', () => {
    const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Ошибок не обнаружено', 'utf16le')]);
    assert.strictEqual(decodePlatformCheckLogBuffer(utf16le), 'Ошибок не обнаружено');

    const bePayload = Buffer.from('Ошибок не обнаружено', 'utf16le').swap16();
    const utf16be = Buffer.concat([Buffer.from([0xfe, 0xff]), bePayload]);
    assert.strictEqual(decodePlatformCheckLogBuffer(utf16be), 'Ошибок не обнаружено');

    const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('Ошибок не обнаружено', 'utf-8')]);
    assert.strictEqual(decodePlatformCheckLogBuffer(utf8Bom), 'Ошибок не обнаружено');
    assert.strictEqual(decodePlatformCheckLogBuffer(Buffer.from('Ошибок не обнаружено', 'utf-8')), 'Ошибок не обнаружено');
    assert.strictEqual(decodePlatformCheckLogBuffer(encode('Ошибок не обнаружено', 'cp866')), 'Ошибок не обнаружено');
    assert.strictEqual(decodePlatformCheckLogBuffer(Buffer.from('x')), 'x');
    assert.strictEqual(typeof decodePlatformCheckLogBuffer(Buffer.from([0x00, 0x00])), 'string');
  });
});
