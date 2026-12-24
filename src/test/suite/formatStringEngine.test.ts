import * as assert from 'assert';
import {
  buildFormatString,
  formatParameterValue,
  parseFormatString,
  toFormatStringFields,
} from '../../domain/formatString/FormatStringParameters';
import { getFormatLocale, previewFormattedValue } from '../../domain/formatString/FormatStringPreview';
import {
  encodeBslStringLiteral,
  findFormatStringTarget,
  scanBslStringLiterals,
} from '../../domain/formatString/BslStringLiteral';

suite('Форматная строка 1С — разбор и сборка', () => {
  test('разбирает кавычки, экранирование, дубли и нераспознанные фрагменты', () => {
    const parsed = parseFormatString(
      ' ЧДЦ = 2 ; ЧРГ=\' \' ; ЧН="а""б" ; ЧГ=; ; =x; флаг; К=\'abc\'x; '
      + 'Н\'=\'abc; ZZ="q;r"; ЧДЦ=3; ЧВН=0 '
    );
    const byKey = new Map(parsed.entries.map((entry) => [entry.raw, entry]));
    assert.strictEqual(parsed.entries[0].key, 'ЧДЦ');
    assert.strictEqual(parsed.entries[0].value, '2');
    assert.strictEqual(parsed.entries[0].supported, true);
    assert.strictEqual(parsed.entries[1].key, 'ЧРГ');
    assert.strictEqual(parsed.entries[1].value, ' ');
    assert.strictEqual(parsed.entries[2].key, 'ЧН');
    assert.strictEqual(parsed.entries[2].value, 'а"б');
    assert.strictEqual(parsed.entries[3].key, 'ЧГ');
    assert.strictEqual(parsed.entries[3].value, '');
    assert.strictEqual(parsed.entries[3].supported, true);
    const emptyKey = parsed.entries.find((entry) => entry.raw === '=x');
    assert.ok(emptyKey);
    assert.strictEqual(emptyKey.key, '');
    assert.strictEqual(emptyKey.supported, false);
    const flag = parsed.entries.find((entry) => entry.raw === 'флаг');
    assert.ok(flag);
    assert.strictEqual(flag.key, '');
    assert.strictEqual(flag.value, '');
    const badQuote = parsed.entries.find((entry) => entry.raw === "К='abc'x");
    assert.ok(badQuote);
    assert.strictEqual(badQuote.value, "'abc'x");
    const unterminated = parseFormatString("Н='abc");
    assert.strictEqual(unterminated.entries[0].value, "'abc");
    const unknown = parsed.entries.find((entry) => entry.key === 'ZZ');
    assert.ok(unknown);
    assert.strictEqual(unknown.value, 'q;r');
    assert.strictEqual(unknown.supported, false);
    const duplicate = parsed.entries.find((entry) => entry.raw === 'ЧДЦ=3');
    assert.ok(duplicate);
    assert.strictEqual(duplicate.supported, false);
    const singleQuoted = parseFormatString("БИ='а''б'").entries[0];
    assert.strictEqual(singleQuoted.value, "а'б");
    const trailing = parseFormatString('ЧН="abc"   ').entries[0];
    assert.strictEqual(trailing.value, 'abc');
    assert.deepStrictEqual(parseFormatString(' ; ; ').entries, []);
    assert.deepStrictEqual(byKey.get('ЧРГ=\' \'')?.key, 'ЧРГ');
  });

  test('переносит поддерживаемые поля и сохраняет значение ЧВН', () => {
    const all = parseFormatString(
      'ЧЦ=6;ЧДЦ=2;ЧРД=,;ЧРГ=_;ЧГ=3;ЧН=нет;ЧВН=0;ЧС=2;ЧО=1;'
      + 'ДФ="dd.MM.yyyy";ДЛФ=ДВ;БИ=Да;БЛ=Нет;ZZ=1'
    );
    assert.deepStrictEqual(toFormatStringFields(all), {
      integerDigits: '6',
      fractionDigits: '2',
      decimalSeparator: ',',
      groupSeparator: '_',
      groupSize: '3',
      zeroText: 'нет',
      leadingZeros: '0',
      scale: '2',
      negativeFormat: '1',
      dateFormat: 'dd.MM.yyyy',
      dateLocalFormat: 'ДВ',
      trueText: 'Да',
      falseText: 'Нет',
    });
    assert.deepStrictEqual(toFormatStringFields(parseFormatString('')), {});
    assert.deepStrictEqual(toFormatStringFields(parseFormatString('ZZ=1;ЧДЦ=2;ЧДЦ=3')), {
      fractionDigits: '2',
    });
    assert.strictEqual(buildFormatString({ leadingZeros: '0' }, []), 'ЧВН=0');
  });

  test('собирает строку в каноническом порядке и сохраняет raw неподдерживаемых', () => {
    const built = buildFormatString(
      {
        integerDigits: '6',
        fractionDigits: '2',
        decimalSeparator: ';',
        groupSeparator: 'а"б',
        groupSize: "a'b",
        zeroText: '',
        leadingZeros: '1',
        scale: '-2',
        negativeFormat: '0',
        dateFormat: 'dd.MM.yyyy',
        dateLocalFormat: 'Д',
        trueText: ' Да ',
        falseText: 'Нет',
      },
      ['ДП=abc', 'ZZ="q;r"']
    );
    assert.strictEqual(
      built,
      'ЧЦ=6; ЧДЦ=2; ЧРД=";"; ЧРГ=\'а"б\'; ЧГ="a\'b"; ЧН=""; ЧВН=1; ЧС=-2; ЧО=0; '
      + 'ДФ=dd.MM.yyyy; ДЛФ=Д; БИ=" Да "; БЛ=Нет; ДП=abc; ZZ="q;r"'
    );
    assert.strictEqual(buildFormatString({}, []), '');
    assert.strictEqual(buildFormatString({}, ['ZZ=1']), 'ZZ=1');
  });

  test('formatParameterValue выбирает кавычки и удваивает их', () => {
    assert.strictEqual(formatParameterValue('обычное'), 'обычное');
    assert.strictEqual(formatParameterValue(''), '""');
    assert.strictEqual(formatParameterValue('a;b'), '"a;b"');
    assert.strictEqual(formatParameterValue('a"b'), "'a\"b'");
    assert.strictEqual(formatParameterValue('a"b\'c'), '"a""b\'c"');
    assert.strictEqual(formatParameterValue(' a '), '" a "');
  });
});

suite('Форматная строка 1С — предпросмотр', () => {
  const preview = (value: string, format: string, kind: 'number' | 'date' | 'boolean' = 'number', locale: 'ru' | 'en' = 'ru') =>
    previewFormattedValue(parseFormatString(format), { kind, valueText: value, locale });

  test('числа: локаль, разряды, точность, сдвиг и отрицательные', () => {
    assert.strictEqual(preview('1234.5678', '').output, '1\u00A0234,5678');
    assert.strictEqual(preview('1234.5678', 'ЧДЦ=2').output, '1\u00A0234,57');
    assert.strictEqual(preview('1234567.89', 'ЧДЦ=2; ЧГ=0').output, '1234567,89');
    assert.strictEqual(preview('1234567.89', 'ЧДЦ=2; ЧГ=3').output, '1234\u00A0567,89');
    assert.strictEqual(preview('1234567.89', 'ЧДЦ=2; ЧГ=1').output, '123456\u00A07,89');
    assert.strictEqual(preview('1234567.89', 'ЧДЦ=2; ЧГ=10').output, '1234567,89');
    assert.strictEqual(preview('1234567.89', 'ЧДЦ=2; ЧГ=abc').output, '1234567,89');
    assert.strictEqual(preview('1234567', 'ЧГ=2').output, '12345\u00A067');
    assert.strictEqual(preview('1234567', 'ЧГ=3').output, '1234\u00A0567');
    assert.strictEqual(preview('123456789', 'ЧГ=2').output, '1234567\u00A089');
    assert.strictEqual(preview('123456789', 'ЧГ=4').output, '12345\u00A06789');
    assert.strictEqual(preview('1234567', 'ЧРГ=_').output, '1_234_567');
    assert.strictEqual(preview('1234567', 'ЧРГ=""').output, '1\u00A0234\u00A0567');
    assert.strictEqual(preview('1234567', "ЧРГ=''").output, '1\u00A0234\u00A0567');
    assert.strictEqual(preview('1234567', 'ЧРГ=').output, '1\u00A0234\u00A0567');
    assert.strictEqual(preview('1234.5', 'ЧРД="."; ЧДЦ=2').output, '1\u00A0234.50');
    assert.strictEqual(preview('1234.5', 'ЧРД=""').output, '1\u00A0234,5');
    assert.strictEqual(preview('1234.5', "ЧРД=''").output, '1\u00A0234,5');
    assert.strictEqual(preview('1234.5', 'ЧРД=').output, '1\u00A0234,5');
    assert.strictEqual(preview('1234', 'ЧЦ=3').output, '999');
    assert.strictEqual(preview('12', 'ЧЦ=5').output, '12');
    assert.strictEqual(preview('12', 'ЧЦ=5; ЧВН=1').output, '00\u00A0012');
    assert.strictEqual(preview('12', 'ЧЦ=5; ЧВН=0').output, '00\u00A0012');
    assert.strictEqual(preview('12', 'ЧЦ=5; ЧВН=abc').output, '00\u00A0012');
    assert.strictEqual(preview('1234', 'ЧЦ=6; ЧВН=1').output, '001\u00A0234');
    assert.strictEqual(preview('1234', 'ЧВН=1; ЧЦ=4').output, '1\u00A0234');
    assert.strictEqual(preview('12.3', 'ЧЦ=0').output, '12');
    assert.strictEqual(preview('12.3', 'ЧЦ=abc').output, '12');
    assert.strictEqual(preview('12.3', 'ЧЦ=2.5').output, '12');
    assert.strictEqual(preview('1234.56', 'ЧЦ=4').output, '1\u00A0235');
    assert.strictEqual(preview('1234.56', 'ЧЦ=5').output, '1\u00A0235');
    assert.strictEqual(preview('1234567.89', 'ЧЦ=6').output, '999\u00A0999');
    assert.strictEqual(preview('1234567.89', 'ЧЦ=8').output, '1\u00A0234\u00A0568');
    assert.strictEqual(preview('999.6', 'ЧЦ=3').output, '000');
    assert.strictEqual(preview('-999.6', 'ЧЦ=3').output, '-000');
    assert.strictEqual(preview('9999.6', 'ЧЦ=4').output, '0\u00A0000');
    assert.strictEqual(preview('999.94', 'ЧЦ=4; ЧДЦ=1').output, '999,9');
    assert.strictEqual(preview('999.96', 'ЧЦ=4; ЧДЦ=1').output, '000,0');
    assert.strictEqual(preview('1234.56', 'ЧЦ=4; ЧДЦ=1').output, '999,9');
    assert.strictEqual(preview('1234.56', 'ЧЦ=3; ЧДЦ=1').output, '99,9');
    assert.strictEqual(preview('123456.7', 'ЧЦ=5; ЧДЦ=1').output, '9\u00A0999,9');
    assert.strictEqual(preview('12.3', 'ЧЦ=2; ЧДЦ=2').output, ',99');
    assert.strictEqual(preview('9.95', 'ЧЦ=1; ЧДЦ=1').output, ',9');
    assert.strictEqual(preview('12.3', 'ЧДЦ=-1').output, '12');
    assert.strictEqual(preview('12.3', 'ЧДЦ=abc').output, '12');
    assert.strictEqual(preview('1.005', 'ЧДЦ=2.5').output, '1,01');
    assert.strictEqual(preview('1.005', 'ЧДЦ=+1').output, '1,0');
    assert.strictEqual(preview('12.6', 'ЧДЦ=0').output, '13');
    assert.strictEqual(preview('1234.5', 'ZZ=1; ЧДЦ=2').output, '1\u00A0234,50');
    assert.strictEqual(preview('1234.5', 'ЧС=2').output, '12,345');
    assert.strictEqual(preview('1234.5', 'ЧС=0').output, '1\u00A0234,5');
    assert.strictEqual(preview('1234.5', 'ЧС=-1').output, '12\u00A0345');
    assert.strictEqual(preview('1234.5', 'ЧС=abc').output, '1\u00A0234,5');
    assert.strictEqual(preview('1234.56', 'ЧС=1; ЧДЦ=2').output, '123,46');
    assert.strictEqual(preview('1234.56', 'ЧС=1; ЧДЦ=0').output, '123');
    assert.strictEqual(preview('1234.5', 'ЧС=3').output, '1,2345');
    assert.strictEqual(preview('12', 'ЧС=2').output, '0,12');
    assert.strictEqual(preview('1', 'ЧС=2').output, '0,01');
    assert.strictEqual(preview('12.345', 'ЧС=-2').output, '1\u00A0234,5');
    assert.strictEqual(preview('12.3', 'ЧС=-2').output, '1\u00A0230');
    assert.strictEqual(preview('-1234.5', 'ЧДЦ=2').output, '-1\u00A0234,50');
    assert.strictEqual(preview('-1234.5', 'ЧО=0').output, '(1\u00A0234,5)');
    assert.strictEqual(preview('-1234.5', 'ЧО=1').output, '-1\u00A0234,5');
    assert.strictEqual(preview('-1234.5', 'ЧО=2').output, '- 1\u00A0234,5');
    assert.strictEqual(preview('-1234.5', 'ЧО=3').output, '1\u00A0234,5-');
    assert.strictEqual(preview('-1234.5', 'ЧО=4').output, '1\u00A0234,5 -');
    assert.strictEqual(preview('-1234.5', 'ЧО=5').output, '-1\u00A0234,5');
    assert.strictEqual(preview('-1234.5', 'ЧО=abc').output, '-1\u00A0234,5');
    assert.strictEqual(preview('1234.5678', '', 'number', 'en').output, '1,234.5678');
    assert.strictEqual(preview('1234567', 'ЧГ=2; ЧРГ=;').output, '12345\u00A067');
    assert.strictEqual(preview('5', 'ЧГ=2').output, '5');
  });

  test('числа: точное десятичное округление, большие числа и переполнение', () => {
    assert.strictEqual(preview('1.005', 'ЧДЦ=2').output, '1,01');
    assert.strictEqual(preview('2.55', 'ЧДЦ=2').output, '2,55');
    assert.strictEqual(preview('1.015', 'ЧДЦ=2').output, '1,02');
    assert.strictEqual(preview('0.005', 'ЧДЦ=2').output, '0,01');
    assert.strictEqual(preview('-1.005', 'ЧДЦ=2').output, '-1,01');
    assert.strictEqual(preview('2.675', 'ЧДЦ=2').output, '2,68');
    assert.strictEqual(preview('1.255', 'ЧДЦ=2').output, '1,26');
    assert.strictEqual(preview('1.0049999', 'ЧДЦ=2').output, '1,00');
    assert.strictEqual(preview('12.345', 'ЧДЦ=2').output, '12,35');
    assert.strictEqual(preview('1.995', 'ЧДЦ=2').output, '2,00');
    assert.strictEqual(preview('1.5', 'ЧДЦ=0').output, '2');
    assert.strictEqual(preview('2.5', 'ЧДЦ=0').output, '3');
    assert.strictEqual(preview('-2.5', 'ЧДЦ=0').output, '-3');
    assert.strictEqual(preview('0.4', 'ЧДЦ=0').output, '');
    assert.strictEqual(preview('1.005', 'ЧДЦ=2', 'number', 'en').output, '1.01');
    assert.strictEqual(preview('1.005', 'ЧДЦ=4').output, '1,0050');
    assert.strictEqual(preview('1.005', 'ЧДЦ=10').output, '1,0050000000');
    assert.strictEqual(preview('123456789012345678901.5', 'ЧДЦ=2').output, '123\u00A0456\u00A0789\u00A0012\u00A0345\u00A0678\u00A0901,50');
    assert.strictEqual(
      preview('123456789012345.123456789012', '').output,
      '123\u00A0456\u00A0789\u00A0012\u00A0345,123456789012'
    );
    assert.strictEqual(
      preview('123456789012345.123456789012', 'ЧДЦ=15').output,
      '123\u00A0456\u00A0789\u00A0012\u00A0345,123456789012000'
    );
    assert.strictEqual(preview('1000000000000000000000', '').output, '1\u00A0000\u00A0000\u00A0000\u00A0000\u00A0000\u00A0000\u00A0000');
    assert.strictEqual(
      preview('123456789012345678901234567890.999', 'ЧДЦ=2').output,
      '123\u00A0456\u00A0789\u00A0012\u00A0345\u00A0678\u00A0901\u00A0234\u00A0567\u00A0891,00'
    );
  });

  test('числа: нули, ЧН и округление до нуля', () => {
    assert.strictEqual(preview('0', '').output, '');
    assert.strictEqual(preview('0.000', '').output, '');
    assert.strictEqual(preview('-0', '').output, '');
    assert.strictEqual(preview('0', 'ЧДЦ=2').output, '');
    assert.strictEqual(preview('0', 'ЧЦ=5; ЧВН=1').output, '');
    assert.strictEqual(preview('0', 'ЧДЦ=2; ЧЦ=5; ЧВН=1').output, '');
    assert.strictEqual(preview('0', 'ЧН=нет').output, 'нет');
    assert.strictEqual(preview('0', 'ЧДЦ=2; ЧН=0').output, '0');
    assert.strictEqual(preview('0', 'ЧН=ноль').output, 'ноль');
    assert.strictEqual(preview('0', 'ЧН=""').output, '0');
    assert.strictEqual(preview('0', 'ЧДЦ=0; ЧН=""').output, '0');
    assert.strictEqual(preview('0', 'ЧДЦ=2; ЧН=""').output, '0,00');
    assert.strictEqual(preview('0', 'ЧН=""; ЧЦ=5; ЧВН=1').output, '00\u00A0000');
    assert.strictEqual(preview('0', 'ЧН=""; ЧДЦ=2; ЧЦ=5; ЧВН=1').output, '000,00');
    assert.strictEqual(preview('0', 'ЧН=""; ЧДЦ=2; ЧЦ=6; ЧВН=1').output, '0\u00A0000,00');
    assert.strictEqual(preview('0.004', 'ЧДЦ=2').output, '0,00');
    assert.strictEqual(preview('-0.004', 'ЧДЦ=2').output, '0,00');
    assert.strictEqual(preview('0.004', 'ЧДЦ=2; ЧН=0').output, '0,00');
    assert.strictEqual(preview('0.004', 'ЧДЦ=2; ЧО=0').output, '0,00');
    assert.strictEqual(preview('-0.004', 'ЧДЦ=2; ЧО=3').output, '0,00');
    assert.strictEqual(preview('0.0001', 'ЧДЦ=0').output, '');
    assert.strictEqual(preview('-0.0001', 'ЧДЦ=0').output, '');
    assert.strictEqual(preview('0.0001', 'ЧЦ=5; ЧВН=1').output, '');
    assert.strictEqual(preview('0.0001', 'ЧДЦ=2; ЧЦ=5; ЧВН=1').output, '000,00');
    assert.strictEqual(preview('-0.0001', '').output, '-0,0001');
    assert.strictEqual(preview('0.4', '').output, '0,4');
    assert.strictEqual(preview('0.5', 'ЧДЦ=0').output, '1');
  });

  test('числа: локальный ввод, группировка и ошибки ввода', () => {
    assert.strictEqual(preview('1 234,56', '').output, '1\u00A0234,56');
    assert.strictEqual(preview('1.234,56', '').output, '1\u00A0234,56');
    assert.strictEqual(preview('+0012.50', '').output, '12,5');
    assert.strictEqual(preview('.5', '').output, '0,5');
    assert.strictEqual(preview('12.', '').output, '12');
    assert.strictEqual(preview('1,234.56', '', 'number', 'en').output, '1,234.56');
    assert.strictEqual(preview('1,234', '', 'number', 'en').output, '1,234');
    assert.strictEqual(preview('12,5', '', 'number', 'en').output, '12.5');
    assert.strictEqual(preview('12', '', 'number', 'en').output, '12');
    assert.ok(preview('', '').error);
    assert.ok(preview('abc', '').error);
    assert.ok(preview('1.2.3', '').error);
    assert.ok(preview('1,2,3', '').error);
    assert.ok(preview('1,23,4', '', 'number', 'en').error);
    assert.ok(preview('+', '').error);
    assert.strictEqual(preview('', '').output, '');
  });

  test('даты и время: токены, локаль, ДФ и ДЛФ', () => {
    const value = '2026-12-24 15:04:05';
    assert.strictEqual(preview(value, '', 'date').output, '24.12.2026 15:04:05');
    assert.strictEqual(preview(value, '', 'date', 'en').output, '12/24/2026 15:04:05');
    assert.strictEqual(preview('2026-12-24T15:04:05', 'ДФ=dd.MM.yyyy', 'date').output, '24.12.2026');
    assert.strictEqual(preview('2026-12-24', 'ДФ="dd.MM.yyyy HH:mm:ss"', 'date').output, '24.12.2026 00:00:00');
    assert.strictEqual(preview('24.12.2026 15:04:05', 'ДФ=dd.MM.yyyy HH:mm:ss', 'date').output, '24.12.2026 15:04:05');
    assert.strictEqual(preview('24.12.2026', 'ДФ=dd.MM.yyyy', 'date').output, '24.12.2026');
    assert.strictEqual(preview(value, 'ДФ="dd MMMM yyyy"', 'date').output, '24 декабря 2026');
    assert.strictEqual(preview(value, 'ДФ="dddd, d MMMM yyyy"', 'date').output, 'четверг, 24 декабря 2026');
    assert.strictEqual(preview(value, 'ДФ="dd MMM yy"', 'date').output, '24 дек. 26');
    assert.strictEqual(preview(value, 'ДФ="yyyy-MM-dd-HH-mm-ss"', 'date').output, '2026-12-24-15-04-05');
    assert.strictEqual(preview(value, 'ДФ="дд.ММ.гггг ЧЧ:мм:сс"', 'date').output, '24.12.2026 15:04:05');
    assert.strictEqual(preview(value, 'ДФ="гггг-ММ-дд"', 'date').output, '2026-12-24');
    assert.strictEqual(preview(value, 'ДФ="H HH h hh m mm s ss"', 'date').output, '15 15 3 03 4 04 5 05');
    assert.strictEqual(preview('2026-12-24 00:04:05', 'ДФ="h hh"', 'date').output, '12 12');
    assert.strictEqual(preview(value, 'ДФ="M MM MMM MMMM"', 'date').output, '12 12 дек. Декабрь');
    assert.strictEqual(preview(value, 'ДФ="ddd dddd"', 'date').output, 'Чт четверг');
    assert.strictEqual(preview(value, 'ДФ="yyyy yy y"', 'date').output, '2026 26 26');
    assert.strictEqual(preview(value, 'ДФ="MMMM"', 'date').output, 'Декабрь');
    assert.strictEqual(preview(value, 'ДФ="abc MMM"', 'date').output, 'abc дек.');
    assert.strictEqual(preview(value, 'ДФ="\'day\' MMMM"', 'date').output, 'day Декабрь');
    assert.strictEqual(preview(value, 'ДФ="\'day\' dd MMMM"', 'date').output, 'day 24 декабря');
    assert.strictEqual(preview(value, 'ДФ="\'месяц\' MMMM"', 'date').output, 'месяц Декабрь');
    assert.strictEqual(preview('2026-03-15', 'ДФ=MMM', 'date').output, 'март');
    assert.strictEqual(preview('2026-03-15', 'ДФ="dd MMM"', 'date').output, '15 марта');
    assert.strictEqual(preview('2026-05-15', 'ДФ=MMM', 'date').output, 'май');
    assert.strictEqual(preview('2026-05-15', 'ДФ="dd MMM"', 'date').output, '15 мая');
    assert.strictEqual(preview('2026-06-15', 'ДФ=MMM', 'date').output, 'июнь');
    assert.strictEqual(preview('2026-06-15', 'ДФ="dd MMM"', 'date').output, '15 июня');
    assert.strictEqual(preview('2026-07-15', 'ДФ=MMM', 'date').output, 'июль');
    assert.strictEqual(preview('2026-07-15', 'ДФ="dd MMM"', 'date').output, '15 июля');
    assert.strictEqual(preview('2026-01-15', 'ДФ=MMM', 'date').output, 'янв.');
    assert.strictEqual(preview(value, 'ДФ="\'Дата:\' dd.MM.yyyy"', 'date').output, 'Дата: 24.12.2026');
    assert.strictEqual(preview(value, 'ДФ="\'a\'\'b\' dd"', 'date').output, "a'b 24");
    assert.strictEqual(preview(value, 'ДФ="\'abc"', 'date').output, "'abc");
    assert.strictEqual(preview(value, 'ДФ=abc', 'date').output, 'abc');
    assert.strictEqual(preview(value, 'ДФ=""', 'date').output, '24.12.2026 15:04:05');
    assert.strictEqual(preview(value, 'ДФ="dd.MM.yyyy"', 'date', 'en').output, '24.12.2026');
    assert.strictEqual(preview(value, 'ДФ="dd MMMM yyyy"', 'date', 'en').output, '24 December 2026');
    assert.strictEqual(preview(value, 'ДФ=MMM', 'date', 'en').output, 'Dec');
    assert.strictEqual(preview(value, 'ДФ="ddd dddd"', 'date', 'en').output, 'Thu Thursday');
    assert.strictEqual(preview(value, 'ДФ="dd.MM.yyyy \'г.\'"', 'date').output, '24.12.2026 г.');
    assert.strictEqual(preview(value, "ДФ='dd.MM.yyyy ''г.'''", 'date').output, '24.12.2026 г.');
    assert.strictEqual(preview(value, 'ДЛФ=Д', 'date').output, '24.12.2026');
    assert.strictEqual(preview(value, 'ДЛФ=В', 'date').output, '15:04:05');
    assert.strictEqual(preview(value, 'ДЛФ=дв', 'date').output, '24.12.2026 15:04:05');
    assert.strictEqual(preview(value, 'ДЛФ=ДЛ', 'date').output, '24.12.2026');
    assert.strictEqual(preview(value, 'ДЛФ=дл', 'date').output, '24.12.2026');
    assert.strictEqual(preview(value, 'ДЛФ=""', 'date').output, '24.12.2026 15:04:05');
    const unknown = preview(value, 'ДЛФ=XXX', 'date');
    assert.strictEqual(unknown.output, '24.12.2026 15:04:05');
    assert.ok(unknown.warning?.includes('ДЛФ'));
    assert.strictEqual(preview(value, 'ДФ=dd.MM.yyyy; ДЛФ=В', 'date').output, '24.12.2026');
    assert.strictEqual(preview(value, 'ДФ=dd.MM.yyyy; ДЛФ=XXX', 'date').warning, undefined);
  });

  test('даты и время: ошибки ввода и границы', () => {
    for (const bad of ['', 'abc', '0000-12-24', '2026-02-31', '2026-13-01', '2026-12-24 25:00:00',
      '2026-12-24 10:60:00', '2026-12-24 10:00:60']) {
      assert.ok(preview(bad, '', 'date').error, bad);
    }
    assert.strictEqual(preview('2026-12-24', 'ДФ=dd', 'date').output, '24');
    assert.strictEqual(preview('abc', '', 'date').output, '');
  });

  test('булево: локали, БИ/БЛ и ошибки ввода', () => {
    assert.strictEqual(preview('Истина', '', 'boolean').output, 'Да');
    assert.strictEqual(preview('Ложь', '', 'boolean').output, 'Нет');
    assert.strictEqual(preview('true', '', 'boolean', 'en').output, 'Yes');
    assert.strictEqual(preview('0', '', 'boolean', 'en').output, 'No');
    assert.strictEqual(preview('да', 'БИ=Есть; БЛ=Нету', 'boolean').output, 'Есть');
    assert.strictEqual(preview('нет', 'БИ=Есть; БЛ=Нету', 'boolean').output, 'Нету');
    assert.strictEqual(preview('Истина', 'БИ=""', 'boolean').output, '');
    assert.strictEqual(preview('Ложь', 'БЛ=""', 'boolean').output, '');
    assert.ok(preview('может быть', '', 'boolean').error);
    assert.strictEqual(preview('может быть', '', 'boolean').output, '');
  });
});

suite('Пределы числового предпросмотра', () => {
  test('специальные последовательности JavaScript не меняют разделитель групп', () => {
    const result = previewFormattedValue(parseFormatString('ЧРГ="$&"'), { kind: 'number', valueText: '1234', locale: 'ru' });
    assert.strictEqual(result.output, '1$&234');
  });

  test('отклоняет слишком большую разрядность, масштаб и пробное число', () => {
    for (const raw of ['ЧЦ=1001; ЧВН=1', 'ЧДЦ=1001', 'ЧС=-1001', 'ЧС=1001', `ЧДЦ=${'9'.repeat(400)}`]) {
      const result = previewFormattedValue(parseFormatString(raw), { kind: 'number', valueText: '1', locale: 'ru' });
      assert.match(result.error ?? '', /1000/, raw);
      assert.strictEqual(result.output, '');
    }
    const result = previewFormattedValue(parseFormatString(''), { kind: 'number', valueText: '1'.repeat(1001), locale: 'ru' });
    assert.match(result.error ?? '', /1000/);
  });
});

suite('BSL-литерал и поиск цели', () => {
  test('сканирует литералы с экранированием, многострочностью и комментариями', () => {
    const source = [
      '// "коммент"',
      'А = "простой ""кавычка""";',
      'Б = "строка',
      '  |продолжение\t|ещё";',
      'В = "без палочки',
      'тоже";',
      'Г = "lone\rcr";',
      '// комментарий без перевода',
    ].join('\n');
    const literals = scanBslStringLiterals(source);
    assert.strictEqual(literals.length, 4);
    assert.strictEqual(literals[0].value, 'простой "кавычка"');
    assert.strictEqual(literals[1].value, 'строка\nпродолжение\t|ещё');
    assert.strictEqual(literals[2].value, 'без палочки\nтоже');
    assert.strictEqual(literals[3].value, 'lone\rcr');
    assert.deepStrictEqual(scanBslStringLiterals('"не закрыт'), []);
    assert.deepStrictEqual(scanBslStringLiterals('// только комментарий'), []);
    assert.strictEqual(scanBslStringLiterals('"a\n\t|b"')[0].value, 'a\nb');
    assert.strictEqual(scanBslStringLiterals('"a\r\n\t|b"')[0].value, 'a\nb');
    assert.strictEqual(literals[1].valueStart, source.indexOf('строка'));
  });

  test('кодирует литерал BSL с кавычками, многострочностью и EOL', () => {
    assert.strictEqual(encodeBslStringLiteral('просто'), '"просто"');
    assert.strictEqual(encodeBslStringLiteral('а"б'), '"а""б"');
    assert.strictEqual(encodeBslStringLiteral('a\nb'), '"a\n|b"');
    assert.strictEqual(encodeBslStringLiteral('a\r\nb'), '"a\n|b"');
    assert.strictEqual(encodeBslStringLiteral('a\nb', '\r\n'), '"a\r\n|b"');
    assert.strictEqual(encodeBslStringLiteral('a\rb'), '"a\n|b"');
  });

  test('находит литерал, аргумент Формат() и позицию создания', () => {
    const call = 'Результат = Формат (Сумма, "ЧДЦ=2");';
    const inArg = findFormatStringTarget(call, call.indexOf('ЧДЦ'), call.indexOf('ЧДЦ'));
    assert.deepStrictEqual(inArg, {
      mode: 'callArgument',
      replaceStart: call.indexOf('"'),
      replaceEnd: call.indexOf('"', call.indexOf('"') + 1) + 1,
      value: 'ЧДЦ=2',
    });
    const english = 'x = Format(Value, "ЧГ=0")';
    assert.strictEqual(findFormatStringTarget(english, english.indexOf('ЧГ'), english.indexOf('ЧГ')).mode, 'callArgument');
    const firstArg = 'Формат("123", "ЧДЦ=2")';
    assert.strictEqual(findFormatStringTarget(firstArg, 8, 8).mode, 'literal');
    const nested = 'Формат(Функция(a, b), "ЧДЦ=2")';
    assert.strictEqual(findFormatStringTarget(nested, nested.indexOf('ЧДЦ'), nested.indexOf('ЧДЦ')).mode, 'callArgument');
    const other = 'Другая("ЧДЦ=2")';
    assert.strictEqual(findFormatStringTarget(other, other.indexOf('ЧДЦ'), other.indexOf('ЧДЦ')).mode, 'literal');
    const nestedCall = 'Формат(Значение, Функция("ЧДЦ=2"))';
    assert.strictEqual(findFormatStringTarget(nestedCall, nestedCall.indexOf('ЧДЦ'), nestedCall.indexOf('ЧДЦ')).mode, 'literal');
    const before = 'А = 1 / 2; // "коммент"\nСообщить("ЧДЦ=2");';
    assert.strictEqual(findFormatStringTarget(before, before.indexOf('ЧДЦ'), before.indexOf('ЧДЦ')).mode, 'literal');
    const commaOutside = 'а, "ЧДЦ=2"';
    assert.strictEqual(findFormatStringTarget(commaOutside, commaOutside.indexOf('ЧДЦ'), commaOutside.indexOf('ЧДЦ')).mode, 'literal');
    const topLevel = 'Х = "ЧДЦ=2"';
    assert.strictEqual(findFormatStringTarget(topLevel, topLevel.indexOf('ЧДЦ'), topLevel.indexOf('ЧДЦ')).mode, 'literal');
    const parenStart = '("ЧДЦ=2")';
    assert.strictEqual(findFormatStringTarget(parenStart, parenStart.indexOf('ЧДЦ'), parenStart.indexOf('ЧДЦ')).mode, 'literal');
    const callAtStart = 'Формат("ЧДЦ=2", "ЧГ=0")';
    assert.strictEqual(findFormatStringTarget(callAtStart, callAtStart.indexOf('ЧДЦ'), callAtStart.indexOf('ЧДЦ')).mode, 'literal');
    const twoStrings = 'Другая("первая"); Формат(Сумма, "ЧДЦ=2")';
    assert.strictEqual(
      findFormatStringTarget(twoStrings, twoStrings.indexOf('ЧДЦ'), twoStrings.indexOf('ЧДЦ')).mode,
      'callArgument'
    );
  });

  test('выделение, пересечение литерала, простой текст и создание', () => {
    const source = 'Сообщить("ЧДЦ=2");';
    const literalStart = source.indexOf('"');
    const literalEnd = source.lastIndexOf('"') + 1;
    assert.strictEqual(findFormatStringTarget(source, literalStart + 1, literalStart + 3).mode, 'literal');
    const overlapping = findFormatStringTarget(source, literalStart - 1, literalStart + 2);
    assert.strictEqual(overlapping.replaceStart, literalStart);
    const fullLiteral = findFormatStringTarget(source, literalStart, literalEnd);
    assert.strictEqual(fullLiteral.value, 'ЧДЦ=2');
    const plain = findFormatStringTarget(source, 0, 8);
    assert.deepStrictEqual(plain, { mode: 'selection', replaceStart: 0, replaceEnd: 8, value: 'Сообщить' });
    const spaces = findFormatStringTarget(' ' + source, 0, 1);
    assert.deepStrictEqual(spaces, { mode: 'create', replaceStart: 0, replaceEnd: 0, value: '' });
    const createAt = findFormatStringTarget('Сообщить();', 9, 9);
    assert.deepStrictEqual(createAt, { mode: 'create', replaceStart: 9, replaceEnd: 9, value: '' });
    const afterLiteral = '"ЧДЦ=2" + хвост';
    assert.strictEqual(findFormatStringTarget(afterLiteral, 8, afterLiteral.length).mode, 'selection');
    const cursorAfterLiteral = findFormatStringTarget('"ЧДЦ=2" + х', 10, 10);
    assert.strictEqual(cursorAfterLiteral.mode, 'create');
    const cursorBeforeLiteral = findFormatStringTarget('x = "a"', 0, 0);
    assert.strictEqual(cursorBeforeLiteral.mode, 'create');
  });
});

suite('Форматная строка 1С - определения локалей', () => {
  test('getFormatLocale возвращает разделители и тексты для ru и en', () => {
    const ru = getFormatLocale('ru');
    assert.deepStrictEqual(
      [ru.decimalSeparator, ru.groupSeparator, ru.trueText, ru.falseText, ru.dateFormat],
      [',', '\u00A0', 'Да', 'Нет', 'dd.MM.yyyy']
    );
    const en = getFormatLocale('en');
    assert.deepStrictEqual(
      [en.decimalSeparator, en.groupSeparator, en.trueText, en.falseText, en.dateFormat],
      ['.', ',', 'Yes', 'No', 'MM/dd/yyyy']
    );
  });
});
