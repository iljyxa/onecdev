import type { MetaKind } from './MetaTypes';

/**
 * Дочерний элемент объекта метаданных (реквизит, ТЧ, форма, команда, макет, ...).
 * Совпадает со структурой XML-тега внутри `<ChildObjects>`.
 */
export interface MetaChild {
  /** Тег XML — соответствует одному из значений {@link ChildTag}; для обратной совместимости — строка */
  tag: string;
  name: string;
  /** Представление для UI, если техническое имя отличается от пользовательского */
  presentation?: string;
  synonym: string;
  /**
   * Вложенные дочерние элементы контейнера. Для табличной части — её колонки
   * (Attribute); для URL-шаблона HTTP-сервиса — методы (Method). Один и тот же
   * слот переиспользуется для обоих контейнерных паттернов (ТЧ→Колонка,
   * URLШаблон→Метод).
   */
  columns?: MetaChild[];
  /** Значения `<v8:Type>` из `<Properties><Type>` — для типов полей запросов. */
  readonly types?: readonly string[];
}

/** Признаки объекта из `<Properties>`, нужные для построения запросов и UI. */
export interface MetaObjectProperties {
  readonly hierarchical?: boolean;
  readonly hasOwners?: boolean;
  /** Периодичность регистра (`InformationRegisterPeriodicity` или `Periodicity`). */
  readonly periodicity?: string;
  /** Вид регистра накопления (`RegisterType`: `Balance` или `Turnovers`). */
  readonly registerType?: string;
  /** Признак периода действия регистра расчёта (`<ActionPeriod>`). */
  readonly actionPeriod?: boolean;
  /** Имена базовых регистров расчёта из `<BaseCalculationRegisters>`. */
  readonly baseCalculationRegisters?: readonly string[];
  /** Ссылка на регистр сведений-график из `<Schedule>` регистра расчёта. */
  readonly schedule?: string;
}

/**
 * Описание объекта метаданных (справочник, документ, регистр, ...), полученное
 * парсингом `<Тип>/<Имя>/<Имя>.xml` или плоского `<Тип>/<Имя>.xml`.
 */
export interface MetaObject {
  /** Тип объекта, совпадает с тегом корневого элемента XML */
  tag: string;
  /** Ранее могло быть `string`; приводим к {@link MetaKind} там, где это возможно */
  kind?: MetaKind;
  name: string;
  synonym: string;
  children: MetaChild[];
  properties?: MetaObjectProperties;
}
