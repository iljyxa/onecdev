/**
 * Детерминированная сборка текста запроса 1С из модели конструктора.
 * Используются русские ключевые слова и единое форматирование (табуляция).
 */
import type { QueryJoinKind, QueryModel, QuerySelectItem, QuerySource } from './QueryModel';

const JOIN_TITLES: Readonly<Record<QueryJoinKind, string>> = {
  inner: 'ВНУТРЕННЕЕ СОЕДИНЕНИЕ',
  left: 'ЛЕВОЕ СОЕДИНЕНИЕ',
  right: 'ПРАВОЕ СОЕДИНЕНИЕ',
  full: 'ПОЛНОЕ СОЕДИНЕНИЕ',
};

export function generateQuery(model: QueryModel): string {
  const lines: string[] = [model.distinct ? 'ВЫБРАТЬ РАЗЛИЧНЫЕ' : 'ВЫБРАТЬ'];
  model.select.forEach((item, index) => {
    const comma = index < model.select.length - 1 ? ',' : '';
    lines.push(`\t${formatSelectItem(item)}${comma}`);
  });
  if (model.from !== null) {
    lines.push('ИЗ');
    lines.push(`\t${formatSource(model.from)}`);
    for (const join of model.joins) {
      lines.push(`\t${JOIN_TITLES[join.kind]} ${formatSource(join.source)}`);
      lines.push(`\t\tПО ${join.condition.trim()}`);
    }
  }
  if (model.where.trim() !== '') {
    lines.push('ГДЕ');
    lines.push(`\t${model.where.trim()}`);
  }
  if (model.groupBy.length > 0) {
    lines.push('СГРУППИРОВАТЬ ПО');
    model.groupBy.forEach((expression, index) => {
      const comma = index < model.groupBy.length - 1 ? ',' : '';
      lines.push(`\t${expression.trim()}${comma}`);
    });
  }
  if (model.having.trim() !== '') {
    lines.push('ИМЕЮЩИЕ');
    lines.push(`\t${model.having.trim()}`);
  }
  if (model.orderBy.length > 0) {
    lines.push('УПОРЯДОЧИТЬ ПО');
    model.orderBy.forEach((item, index) => {
      const direction = item.direction === undefined ? '' : (item.direction === 'desc' ? ' УБЫВ' : ' ВОЗР');
      const comma = index < model.orderBy.length - 1 ? ',' : '';
      lines.push(`\t${item.expression.trim()}${direction}${comma}`);
    });
  }
  if (model.autoOrder) {
    lines.push('АВТОУПОРЯДОЧИВАНИЕ');
  }
  if (model.trailingSemicolon) {
    lines[lines.length - 1] += ';';
  }
  return lines.join('\n');
}

function formatSelectItem(item: QuerySelectItem): string {
  const expression = item.expression.trim();
  const base = item.aggregate === undefined ? expression : `${item.aggregate}(${expression})`;
  return item.alias === undefined ? base : `${base} КАК ${item.alias}`;
}

function formatSource(source: QuerySource): string {
  return source.alias === undefined ? source.table : `${source.table} КАК ${source.alias}`;
}
