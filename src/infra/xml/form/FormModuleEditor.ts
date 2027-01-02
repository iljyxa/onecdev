/**
 * Правка модуля формы (`Ext/Form/Module.bsl`) для привязки обработчиков.
 * Существующий код и форматирование не переписываются: процедура добавляется
 * в конец с EOL исходного файла, BOM сохраняет запись через
 * `writeTextFilePreservingBomAndEol`.
 */
import { getHandlerName, ownEntry } from './builders/formBuilderShared';
import { hasModuleHandler } from './FormEditorModel';

export type HandlerScope = 'form' | 'element' | 'command';

type HandlerDirective = '&НаСервере' | '&НаКлиенте';

interface HandlerSignature {
  readonly directive: HandlerDirective;
  readonly params: string;
}

const FORM_EVENT_HANDLER_NAMES: Readonly<Record<string, string>> = {
  OnCreateAtServer: 'ПриСозданииНаСервере',
  OnOpen: 'ПриОткрытии',
  BeforeClose: 'ПередЗакрытием',
  OnClose: 'ПриЗакрытии',
  NotificationProcessing: 'ОбработкаОповещения',
  ChoiceProcessing: 'ОбработкаВыбора',
  OnReadAtServer: 'ПриЧтенииНаСервере',
  AfterWriteAtServer: 'ПослеЗаписиНаСервере',
  BeforeWriteAtServer: 'ПередЗаписьюНаСервере',
  AfterWrite: 'ПослеЗаписи',
  BeforeWrite: 'ПередЗаписью',
  OnWriteAtServer: 'ПриЗаписиНаСервере',
  FillCheckProcessingAtServer: 'ОбработкаПроверкиЗаполненияНаСервере',
  OnLoadDataFromSettingsAtServer: 'ПриЗагрузкеДанныхИзНастроекНаСервере',
  BeforeLoadDataFromSettingsAtServer: 'ПередЗагрузкойДанныхИзНастроекНаСервере',
  OnSaveDataInSettingsAtServer: 'ПриСохраненииДанныхВНастройкахНаСервере',
  ExternalEvent: 'ВнешнееСобытие',
  OnReopen: 'ПриПовторномОткрытии',
  Opening: 'Открытие',
};

const FORM_EVENT_SIGNATURES: Readonly<Record<string, HandlerSignature>> = {
  OnCreateAtServer: { directive: '&НаСервере', params: 'Отказ, СтандартнаяОбработка' },
  OnOpen: { directive: '&НаКлиенте', params: 'Отказ' },
  BeforeClose: { directive: '&НаКлиенте', params: 'Отказ, ЗавершениеРаботы' },
  OnClose: { directive: '&НаКлиенте', params: '' },
  NotificationProcessing: { directive: '&НаКлиенте', params: 'Источник, Событие, Данные' },
  ChoiceProcessing: { directive: '&НаКлиенте', params: 'ВыбранноеЗначение, ИсточникВыбора' },
  OnReadAtServer: { directive: '&НаСервере', params: 'ТекущийОбъект' },
  AfterWriteAtServer: { directive: '&НаСервере', params: 'ТекущийОбъект, ПараметрыЗаписи' },
  BeforeWriteAtServer: { directive: '&НаСервере', params: 'Отказ, ТекущийОбъект, ПараметрыЗаписи' },
  AfterWrite: { directive: '&НаКлиенте', params: 'ПараметрыЗаписи' },
  BeforeWrite: { directive: '&НаКлиенте', params: 'Отказ, ПараметрыЗаписи' },
  OnWriteAtServer: { directive: '&НаСервере', params: 'ТекущийОбъект, ПараметрыЗаписи' },
  FillCheckProcessingAtServer: { directive: '&НаСервере', params: 'Отказ, ПроверяемыеРеквизиты' },
  OnLoadDataFromSettingsAtServer: { directive: '&НаСервере', params: 'Настройки' },
  BeforeLoadDataFromSettingsAtServer: { directive: '&НаСервере', params: 'Настройки' },
  OnSaveDataInSettingsAtServer: { directive: '&НаСервере', params: 'Настройки' },
  ExternalEvent: { directive: '&НаКлиенте', params: 'Источник, Событие, Данные' },
  OnReopen: { directive: '&НаКлиенте', params: 'Отказ' },
  Opening: { directive: '&НаКлиенте', params: 'Отказ' },
};

const ELEMENT_EVENT_SIGNATURES: Readonly<Record<string, HandlerSignature>> = {
  OnChange: { directive: '&НаКлиенте', params: 'Элемент' },
  StartChoice: { directive: '&НаКлиенте', params: 'Элемент, ДанныеВыбора, СтандартнаяОбработка' },
  ChoiceProcessing: { directive: '&НаКлиенте', params: 'Элемент, ВыбранноеЗначение, СтандартнаяОбработка' },
  AutoComplete: { directive: '&НаКлиенте', params: 'Элемент, Текст, ДанныеВыбора, ОжиданиеОбработки, СтандартнаяОбработка' },
  TextEditEnd: { directive: '&НаКлиенте', params: 'Элемент, Текст, СтандартнаяОбработка' },
  Clearing: { directive: '&НаКлиенте', params: 'Элемент, СтандартнаяОбработка' },
  Creating: { directive: '&НаКлиенте', params: 'Элемент, ДанныеВыбора' },
  EditTextChange: { directive: '&НаКлиенте', params: 'Элемент, Текст' },
  Click: { directive: '&НаКлиенте', params: 'Элемент, СтандартнаяОбработка' },
  URLProcessing: { directive: '&НаКлиенте', params: 'Элемент, НавигационнаяСсылка, СтандартнаяОбработка' },
  Selection: { directive: '&НаКлиенте', params: 'Элемент' },
  BeforeAddRow: { directive: '&НаКлиенте', params: 'Элемент, Отказ, Копирование, СтандартнаяОбработка' },
  AfterDeleteRow: { directive: '&НаКлиенте', params: 'Элемент, СтандартнаяОбработка' },
  BeforeDeleteRow: { directive: '&НаКлиенте', params: 'Элемент, Отказ, СтандартнаяОбработка' },
  OnActivateRow: { directive: '&НаКлиенте', params: 'Элемент' },
  OnEditEnd: { directive: '&НаКлиенте', params: 'Элемент, НоваяСтрока, СтандартнаяОбработка' },
  OnStartEdit: { directive: '&НаКлиенте', params: 'Элемент, НоваяСтрока, СтандартнаяОбработка' },
  BeforeRowChange: { directive: '&НаКлиенте', params: 'Элемент, Отказ' },
  BeforeEditEnd: { directive: '&НаКлиенте', params: 'Элемент, НоваяСтрока, Отказ' },
  ValueChoice: { directive: '&НаКлиенте', params: 'Элемент, ВыбранноеЗначение, СтандартнаяОбработка' },
  OnActivateCell: { directive: '&НаКлиенте', params: 'Элемент' },
  OnActivateField: { directive: '&НаКлиенте', params: 'Элемент' },
  DragStart: { directive: '&НаКлиенте', params: 'Элемент, ПараметрыПеретаскивания, СтандартнаяОбработка' },
  Drag: { directive: '&НаКлиенте', params: 'Элемент, ПараметрыПеретаскивания, СтандартнаяОбработка' },
  DragCheck: { directive: '&НаКлиенте', params: 'Элемент, ПараметрыПеретаскивания, СтандартнаяОбработка' },
  DragEnd: { directive: '&НаКлиенте', params: 'Элемент, ПараметрыПеретаскивания, Результат' },
  OnGetDataAtServer: { directive: '&НаСервере', params: 'Элемент, НастройкиЭлемента, ДополнительныеПараметры' },
  BeforeLoadUserSettingsAtServer: { directive: '&НаСервере', params: 'Элемент, НастройкиЭлемента, ДополнительныеПараметры' },
  OnUpdateUserSettingSetAtServer: { directive: '&НаСервере', params: 'Элемент, НастройкиЭлемента, ДополнительныеПараметры' },
  OnCurrentPageChange: { directive: '&НаКлиенте', params: 'Элемент' },
  OnActivate: { directive: '&НаКлиенте', params: 'Элемент' },
};

const COMMAND_HANDLER_SIGNATURE: HandlerSignature = { directive: '&НаКлиенте', params: 'Команда' };

function handlerSignature(scope: HandlerScope, event: string): HandlerSignature {
  if (scope === 'command') {
    return COMMAND_HANDLER_SIGNATURE;
  }
  if (scope === 'form') {
    return ownEntry(FORM_EVENT_SIGNATURES, event) ?? { directive: '&НаКлиенте', params: '' };
  }
  return ownEntry(ELEMENT_EVENT_SIGNATURES, event) ?? { directive: '&НаКлиенте', params: 'Элемент' };
}

export function defaultHandlerName(elementName: string | undefined, eventName: string): string {
  if (elementName) {
    return getHandlerName(elementName, eventName);
  }
  return FORM_EVENT_HANDLER_NAMES[eventName] ?? eventName;
}

export interface EnsureHandlerResult {
  readonly text: string;
  readonly created: boolean;
  readonly handler: string;
}

export function ensureModuleHandler(
  moduleText: string,
  handler: string,
  options: { readonly scope: HandlerScope; readonly event: string },
): EnsureHandlerResult {
  if (hasModuleHandler(moduleText, handler)) {
    return { text: moduleText, created: false, handler };
  }
  const eol = moduleText.includes('\r\n') ? '\r\n' : '\n';
  const signature = handlerSignature(options.scope, options.event);
  const procedure = [
    signature.directive,
    `Процедура ${handler}(${signature.params})`,
    '\t',
    'КонецПроцедуры',
  ].join(eol);
  const prefix = moduleText.length === 0
    ? ''
    : `${moduleText.replace(/\s*$/, '')}${eol}${eol}`;
  return {
    text: `${prefix}${procedure}${eol}`,
    created: true,
    handler,
  };
}
