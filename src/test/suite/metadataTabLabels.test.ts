import * as assert from 'assert';
import * as path from 'path';
import * as vscode from 'vscode';
import { textTabsOf, waitUntil } from './support/editorTabsHarness';

suite('Заголовки вкладок метаданных', () => {
  const fixtures = path.resolve(__dirname, '../../../example/2.21/src');
  const settings = vscode.workspace.getConfiguration('workbench.editor.customLabels');
  const cases: readonly (readonly [string, string])[] = [
    ['cf/CommonModules/ОбновлениеЦен/Ext/Module.bsl', 'ОбновлениеЦен [cf]'],
    ['cf/CommonModules/РаботаСКонтрагентами/Ext/Module.bsl', 'РаботаСКонтрагентами [cf]'],
    ['cf/Catalogs/Контрагенты/Forms/ФормаЭлемента/Ext/Form/Module.bsl',
      'Контрагенты.ФормаЭлемента — модуль формы [cf/Catalogs]'],
    ['cf/Catalogs/РолиКонтактныхЛиц/Forms/ФормаЭлемента/Ext/Form/Module.bsl',
      'РолиКонтактныхЛиц.ФормаЭлемента — модуль формы [cf/Catalogs]'],
    ['cf/ExternalDataSources/ИнтернетМагазин/Tables/Заказы/Forms/ФормаСписка/Ext/Form/Module.bsl',
      'ИнтернетМагазин.Заказы.ФормаСписка — модуль формы [cf]'],
    ['cfe/EVOLC/Catalogs/ев_РабочийПроцесс/Ext/ObjectModule.bsl',
      'ев_РабочийПроцесс — модуль объекта [EVOLC/Catalogs]'],
    ['cfe/EVOLC/Catalogs/Склады/Forms/ев_ФормаЭлемента/Ext/Form.xml',
      'Склады.ев_ФормаЭлемента — форма XML [EVOLC/Catalogs]'],
    ['cfe/EVOLC/Configuration.xml', 'Configuration.xml [EVOLC]'],
  ];

  test('показывает имена двух общих модулей, владельцев форм и имя расширения в текстовых вкладках', async function () {
    if (!settings.inspect('enabled')) {
      this.skip();
    }

    const uris: vscode.Uri[] = [];
    try {
      for (const [file, label] of cases) {
        const uri = vscode.Uri.file(path.join(fixtures, file));
        uris.push(uri);
        await vscode.window.showTextDocument(uri, { preview: false });
        await waitUntil(() => textTabsOf(uri).length === 1);
        assert.strictEqual(textTabsOf(uri)[0].label, label, file);
      }
    } finally {
      await vscode.window.tabGroups.close(uris.flatMap(textTabsOf));
    }
  });

  test('правило с тем же шаблоном в пользовательских настройках заменяет значение расширения', async function () {
    if (!settings.inspect('enabled')) {
      this.skip();
    }

    const userPatterns = settings.inspect<Record<string, string>>('patterns')?.globalValue;

    const uri = vscode.Uri.file(path.join(fixtures, cases[0][0]));
    try {
      await settings.update('patterns', {
        ...userPatterns,
        '**/CommonModules/*/Ext/Module.bsl': 'Мой модуль ${dirname(1)}',
      }, vscode.ConfigurationTarget.Global);
      await vscode.window.showTextDocument(uri, { preview: false });
      await waitUntil(() => textTabsOf(uri).length === 1);
      assert.strictEqual(textTabsOf(uri)[0].label, 'Мой модуль ОбновлениеЦен');
    } finally {
      await vscode.window.tabGroups.close(textTabsOf(uri));
      await settings.update('patterns', userPatterns, vscode.ConfigurationTarget.Global);
    }
  });
});
