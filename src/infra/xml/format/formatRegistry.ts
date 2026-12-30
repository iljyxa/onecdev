import { BASELINE_RULESET } from './baselineRuleset';
import { FORMAT_2_21_RULESET } from './format2_21Ruleset';
import { FORMAT_PRE_2_20_RULESET } from './formatPre2_20Ruleset';
import type { FormatRuleset } from './FormatRuleset';

/**
 * Версия формата сериализации, используемая когда определить её из выгрузки не
 * удалось. Совпадает с прежним поведением `MetadataXmlCreator`.
 */
export const DEFAULT_FORMAT_VERSION = '2.18';

/**
 * Версия формата, которую пишут генераторы выгрузки «с нуля»
 * (ConfigurationScaffoldService, ExternalObjectService — cf/cfe/epf/erf-init).
 * Это отдельная константа, а не производная от `resolveFormatRuleset`: при
 * создании выгрузки с чистого листа определять версию из конфигурации нечем,
 * поэтому scaffold фиксирует её явно. Значение исторически «2.17» — менять
 * его нельзя без пересборки эталонов генераторов.
 */
export const SCAFFOLD_FORMAT_VERSION = '2.17';

/**
 * Версии формата, известные проекту как валидные. Отдельный от
 * `SUPPORTED_FORMATS` набор: последний отвечает за выбор ruleset генерации.
 * База генерации — 2.20 (`format-2.20`), 2.21 — дельта (`format-2.21`), а 2.17
 * (scaffold) привязана к `format-pre-2.20`, у которого корни `MetaDataObject`
 * те же, что у 2.21, поэтому scaffold-выгрузка по объектам не меняется.
 * Здесь же перечислены версии, которые валидаторы
 * (внешнего объекта и формы) считают «обычными» и не помечают предупреждением.
 *
 * Ось версии у `MetaDataObject` и у `Form` одна: генератор подставляет в оба
 * корня одну и ту же переменную (`creator/auxiliaryFileBuilders.ts`), поэтому
 * второго перечня версий для форм заводить нельзя. Список экспортируется
 * именно списком — текст предупреждения валидатора перечисляет версии, и копии
 * перечня в сообщении быть не должно.
 *
 * Замер по эталону `example/` (обе генерации, cf и cfe): в `Form.xml` версии
 * 2.21 (6249 форм) и 2.20 (80), в корнях `MetaDataObject` — 2.21 (27 885) и
 * 2.20 (372); форм/объектов без атрибута `version` нет. 2.19 в корпусе не
 * встречается, поэтому в этот список она не добавлена (в `SUPPORTED_FORMATS`
 * она есть только как привязка к ruleset генерации).
 */
export const KNOWN_FORMAT_VERSIONS: readonly string[] = ['2.17', '2.18', '2.20', '2.21'];

const KNOWN_FORMAT_VERSION_SET: ReadonlySet<string> = new Set(KNOWN_FORMAT_VERSIONS);

/** true для версии формата, известной проекту (см. `KNOWN_FORMAT_VERSIONS`). */
export function isKnownFormatVersion(version: string): boolean {
  return KNOWN_FORMAT_VERSION_SET.has(version);
}

/** Все зарегистрированные ruleset'ы по их id. */
const RULESETS = new Map<string, FormatRuleset>([
  [BASELINE_RULESET.id, BASELINE_RULESET],
  [FORMAT_2_21_RULESET.id, FORMAT_2_21_RULESET],
  [FORMAT_PRE_2_20_RULESET.id, FORMAT_PRE_2_20_RULESET],
]);

/**
 * Карта «версия формата → id ruleset». Несколько версий могут ссылаться на
 * один ruleset, пока генерация между ними не отличается. Когда по донору
 * выясняется, что формат поменялся, — добавляется новый ruleset и его версии.
 */
const SUPPORTED_FORMATS = new Map<string, string>([
  // До 2.20 ось формы — как у базы 2.20 (без pal, LockOwnerWindow), корни объектов — как у 2.21:
  // см. formatPre2_20Ruleset.
  ['2.17', FORMAT_PRE_2_20_RULESET.id],
  ['2.18', FORMAT_PRE_2_20_RULESET.id],
  ['2.19', FORMAT_PRE_2_20_RULESET.id],
  ['2.20', BASELINE_RULESET.id],
  ['2.21', FORMAT_2_21_RULESET.id],
]);

export type FormatRulesetWarning = (message: string) => void;

let emitWarning: FormatRulesetWarning = () => {
  // по умолчанию предупреждения подавляются, пока приёмник не подключён
};

/** Подключает приёмник предупреждений (например, output-канал расширения). */
export function setFormatRulesetWarning(handler: FormatRulesetWarning): void {
  emitWarning = handler;
}

/**
 * Регистрирует ruleset и привязывает к нему перечисленные версии формата.
 * Вызывается при добавлении поддержки нового поколения формата по донору.
 */
export function registerFormatRuleset(ruleset: FormatRuleset, versions: readonly string[]): void {
  RULESETS.set(ruleset.id, ruleset);
  for (const version of versions) {
    SUPPORTED_FORMATS.set(version, ruleset.id);
  }
}

/**
 * Возвращает ruleset для версии формата. Для незнакомой версии берёт самый
 * свежий известный ruleset и сигналит предупреждением: работу не блокируем,
 * но честно помечаем, что вывод может не совпасть с этой версией платформы.
 */
export function resolveFormatRuleset(
  version: string,
  options: { readonly warnOnUnknown?: boolean } = {}
): FormatRuleset {
  const id = SUPPORTED_FORMATS.get(version);
  if (id) {
    return RULESETS.get(id) ?? FORMAT_2_21_RULESET;
  }

  const newest = newestKnownRuleset();
  // `warnOnUnknown: false` — путь чтения: незнакомая версия там ничего не
  // порождает, и предупреждение на каждом показе свойств было бы шумом.
  if (options.warnOnUnknown === false) {
    return newest;
  }
  emitWarning(
    `Формат выгрузки "${version}" не описан в правилах генерации. ` +
      `Используются правила "${newest.id}" (самые свежие из известных). ` +
      `Сгенерированный XML может не совпасть с этой версией платформы 1С.`
  );
  return newest;
}

/** Ruleset, привязанный к максимальной известной версии формата. */
function newestKnownRuleset(): FormatRuleset {
  let bestVersion: string | undefined;
  let bestId = FORMAT_2_21_RULESET.id;
  for (const [version, id] of SUPPORTED_FORMATS) {
    if (bestVersion === undefined || compareFormatVersions(version, bestVersion) > 0) {
      bestVersion = version;
      bestId = id;
    }
  }
  return RULESETS.get(bestId) ?? FORMAT_2_21_RULESET;
}

/** Сравнивает версии формата вида «2.21» покомпонентно. */
function compareFormatVersions(a: string, b: string): number {
  const pa = a.split('.').map((part) => Number.parseInt(part, 10));
  const pb = b.split('.').map((part) => Number.parseInt(part, 10));
  const length = Math.max(pa.length, pb.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}
