import { BASELINE_RULESET } from './baselineRuleset';
import type { FormatRuleset } from './FormatRuleset';

/**
 * Ruleset формата 2.21 — дельта от базы 2.20 (8.3.27). Отличия, снятые с
 * эталона `example/2.21` и родной формы 8.5.1 (`example/crs/config`):
 *   - у корневого `<MetaDataObject>`, корня графической схемы `<GraphicalSchema>`
 *     и корня формы `<Form>` (`Ext/Form.xml`) добавлен `xmlns:pal`;
 *   - у отчёта есть свойство `<AuxiliaryVariantForm/>`;
 *   - режим открытия окна «блокировать окно владельца» пишется `LockOwner`
 *     (в 2.20 — `LockOwnerWindow`);
 *   - в дескрипторе формы и общей формы есть
 *     `<UseInInterfaceCompatibilityMode>Any</UseInInterfaceCompatibilityMode>`.
 *
 * Шаблоны SA-блоков, таблица generatedTypes и `emitDefaultStandardBlocks: false`
 * у 2.20 и 2.21 совпадают и наследуются из базы без изменений.
 */
export const FORMAT_2_21_RULESET: FormatRuleset = {
  ...BASELINE_RULESET,
  id: 'format-2.21',
  // Полный набор пространств имён формата 2.21 — 1С пишет его одинаковым для
  // всех корневых `MetaDataObject`; `pal` добавлен между `lf` и `style`.
  metaDataObjectXmlns:
    'xmlns="http://v8.1c.ru/8.3/MDClasses" xmlns:app="http://v8.1c.ru/8.2/managed-application/core" xmlns:cfg="http://v8.1c.ru/8.1/data/enterprise/current-config" xmlns:cmi="http://v8.1c.ru/8.2/managed-application/cmi" xmlns:ent="http://v8.1c.ru/8.1/data/enterprise" xmlns:lf="http://v8.1c.ru/8.2/managed-application/logform" xmlns:pal="http://v8.1c.ru/8.1/data/ui/colors/palette" xmlns:style="http://v8.1c.ru/8.1/data/ui/style" xmlns:sys="http://v8.1c.ru/8.1/data/ui/fonts/system" xmlns:v8="http://v8.1c.ru/8.1/data/core" xmlns:v8ui="http://v8.1c.ru/8.1/data/ui" xmlns:web="http://v8.1c.ru/8.1/data/ui/colors/web" xmlns:win="http://v8.1c.ru/8.1/data/ui/colors/windows" xmlns:xen="http://v8.1c.ru/8.3/xcf/enums" xmlns:xpr="http://v8.1c.ru/8.3/xcf/predef" xmlns:xr="http://v8.1c.ru/8.3/xcf/readable" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"',
  // Набор префиксов графической схемы снят с эталона
  // example/2.21/src/cf/BusinessProcesses/*/Ext/Flowchart.xml: `pal` сразу после
  // пространства схемы.
  graphicalSchemaXmlns:
    'xmlns="http://v8.1c.ru/8.3/xcf/scheme" xmlns:pal="http://v8.1c.ru/8.1/data/ui/colors/palette" xmlns:sch="http://v8.1c.ru/8.2/data/graphscheme" xmlns:style="http://v8.1c.ru/8.1/data/ui/style" xmlns:v8="http://v8.1c.ru/8.1/data/core" xmlns:v8ui="http://v8.1c.ru/8.1/data/ui" xmlns:web="http://v8.1c.ru/8.1/data/ui/colors/web" xmlns:win="http://v8.1c.ru/8.1/data/ui/colors/windows" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"',
  includeReportAuxiliaryVariantForm: true,
  // Корень `Form.xml` 2.21: тот же набор префиксов, что у 2.20, плюс `pal`.
  managedFormXmlns:
    'xmlns="http://v8.1c.ru/8.3/xcf/logform" xmlns:app="http://v8.1c.ru/8.2/managed-application/core" xmlns:cfg="http://v8.1c.ru/8.1/data/enterprise/current-config" xmlns:dcscor="http://v8.1c.ru/8.1/data-composition-system/core" xmlns:dcssch="http://v8.1c.ru/8.1/data-composition-system/schema" xmlns:dcsset="http://v8.1c.ru/8.1/data-composition-system/settings" xmlns:ent="http://v8.1c.ru/8.1/data/enterprise" xmlns:lf="http://v8.1c.ru/8.2/managed-application/logform" xmlns:pal="http://v8.1c.ru/8.1/data/ui/colors/palette" xmlns:style="http://v8.1c.ru/8.1/data/ui/style" xmlns:sys="http://v8.1c.ru/8.1/data/ui/fonts/system" xmlns:v8="http://v8.1c.ru/8.1/data/core" xmlns:v8ui="http://v8.1c.ru/8.1/data/ui" xmlns:web="http://v8.1c.ru/8.1/data/ui/colors/web" xmlns:win="http://v8.1c.ru/8.1/data/ui/colors/windows" xmlns:xr="http://v8.1c.ru/8.3/xcf/readable" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"',
  managedFormPropertyValueAliases: { WindowOpeningMode: { LockOwnerWindow: 'LockOwner' } },
  includeFormUseInInterfaceCompatibilityMode: true,
};
