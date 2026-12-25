/**
 * Каноническая генерация текста документа запроса 1С из QueryDocument.
 * Ключевые слова всегда русские, отступы — табуляцией; литералы, имена,
 * псевдонимы и комментарии печатаются в исходном написании без нормализации.
 * Чистый домен: без vscode/fs/path.
 */
import type {
  QueryComment,
  QueryDocument,
  QueryExpression,
  QueryExplicitJoin,
  QueryForUpdate,
  QueryJoinKind,
  QueryOrderItem,
  QuerySelectBranch,
  QuerySelectItem,
  QuerySelectNestedField,
  QuerySelectQuery,
  QuerySelectStatement,
  QuerySource,
  QueryStatement,
  QueryTableSource,
  QueryTotalItem,
  QueryTotals,
  QueryTotalsGroup,
  QueryTotalsPeriods,
} from './QueryModel';
import { formatQueryExpression } from './QueryExpressionFormatter';

const JOIN_TITLES: Readonly<Record<Exclude<QueryJoinKind, 'cross'>, string>> = {
  inner: 'ВНУТРЕННЕЕ СОЕДИНЕНИЕ',
  left: 'ЛЕВОЕ СОЕДИНЕНИЕ',
  right: 'ПРАВОЕ СОЕДИНЕНИЕ',
  full: 'ПОЛНОЕ СОЕДИНЕНИЕ',
};

function indent(level: number): string {
  return '\t'.repeat(level);
}

/**
 * Комментарии перед структурным узлом печатаются отдельными строками с тем же
 * отступом: при повторном разборе они снова станут leadingComments этого узла.
 */
function pushCommentLines(
  lines: string[],
  comments: readonly QueryComment[] | undefined,
  level: number
): void {
  if (comments === undefined) {
    return;
  }
  for (const comment of comments) {
    lines.push(`${indent(level)}${comment.raw}`);
  }
}

/**
 * Комментарий внутри строки (топ, элемент списка): строчный завершается
 * переводом строки и отступом, чтобы следующий текст не ушёл в комментарий.
 */
function formatInlineComments(
  comments: readonly QueryComment[] | undefined,
  level: number
): string {
  if (comments === undefined) {
    return '';
  }
  let text = '';
  for (const comment of comments) {
    text += `${comment.raw}\n${indent(level)}`;
  }
  return text;
}

/**
 * Форматирование выражения делегируется общему форматтеру AST; подзапросы
 * печатаются тем же генератором, чтобы внутри них были канонические отступы.
 */
function formatExpressionAt(expression: QueryExpression, level: number): string {
  return formatQueryExpression(expression, {
    indent: indent(level),
    formatSubquery: (query) =>
      `\n${formatQuery(query, level + 1).join('\n')}\n${indent(level)}`,
  });
}

export function generateQueryDocument(document: QueryDocument): string {
  const lines: string[] = [];
  for (let index = 0; index < document.statements.length; index++) {
    const statement = document.statements[index];
    const statementLines = formatStatement(statement);
    if (index < document.statements.length - 1 || statement.terminated) {
      statementLines[statementLines.length - 1] += ';';
    }
    if (index > 0) {
      lines.push('');
    }
    lines.push(...statementLines);
  }
  pushCommentLines(lines, document.trailingComments, 0);
  return lines.join('\n');
}

function formatStatement(statement: QueryStatement): string[] {
  const lines: string[] = [];
  pushCommentLines(lines, statement.comments, 0);
  if (statement.kind === 'drop') {
    lines.push(`УНИЧТОЖИТЬ ${statement.table}`);
    return lines;
  }
  lines.push(...formatSelectStatement(statement));
  return lines;
}

function formatSelectStatement(statement: QuerySelectStatement): string[] {
  // ДЛЯ ИЗМЕНЕНИЯ идёт в конце инструкции, после списка ИНДЕКСИРОВАТЬ ПО.
  const lines = formatQuery(statement.query, 0, statement.into, false);
  if (statement.indexBy !== undefined && statement.indexBy.length > 0) {
    lines.push('ИНДЕКСИРОВАТЬ ПО');
    for (let index = 0; index < statement.indexBy.length; index++) {
      const item = statement.indexBy[index];
      const comma = index < statement.indexBy.length - 1 ? ',' : '';
      lines.push(`\t${formatExpressionAt(item, 1)}${comma}`);
    }
  }
  if (statement.query.forUpdate !== undefined) {
    lines.push(...formatForUpdate(statement.query.forUpdate, 0));
  }
  return lines;
}

function formatQuery(
  query: QuerySelectQuery,
  level: number,
  into?: string,
  includeForUpdate = true
): string[] {
  const lines: string[] = [];
  lines.push(...formatBranch(query.head, level, into));
  for (const union of query.unions) {
    pushCommentLines(lines, union.comments, level);
    lines.push(`${indent(level)}ОБЪЕДИНИТЬ${union.all ? ' ВСЕ' : ''}`);
    lines.push(...formatBranch(union.branch, level));
  }
  if (query.orderBy.length > 0) {
    lines.push(`${indent(level)}УПОРЯДОЧИТЬ ПО`);
    for (let index = 0; index < query.orderBy.length; index++) {
      const item = query.orderBy[index];
      const comma = index < query.orderBy.length - 1 ? ',' : '';
      lines.push(`${indent(level + 1)}${formatOrderItem(item, level + 1)}${comma}`);
    }
  }
  if (query.autoOrder) {
    lines.push(`${indent(level)}АВТОУПОРЯДОЧИВАНИЕ`);
  }
  if (query.totals !== undefined) {
    lines.push(...formatTotals(query.totals, level));
  }
  if (includeForUpdate && query.forUpdate !== undefined) {
    lines.push(...formatForUpdate(query.forUpdate, level));
  }
  return lines;
}

function formatForUpdate(forUpdate: QueryForUpdate, level: number): string[] {
  const lines: string[] = [];
  pushCommentLines(lines, forUpdate.comments, level);
  const tables = forUpdate.tables
    .map((table) => `${formatInlineComments(table.comments, level)}${table.name}`)
    .join(', ');
  lines.push(`${indent(level)}ДЛЯ ИЗМЕНЕНИЯ${tables === '' ? '' : ` ${tables}`}`);
  return lines;
}

function formatBranch(
  branch: QuerySelectBranch,
  level: number,
  into?: string
): string[] {
  const lines: string[] = [];
  pushCommentLines(lines, branch.comments, level);
  let header = `${indent(level)}ВЫБРАТЬ`;
  if (branch.allowed === true) {
    header += ' РАЗРЕШЕННЫЕ';
  }
  if (branch.distinct) {
    header += ' РАЗЛИЧНЫЕ';
  }
  if (branch.top !== undefined) {
    header += ` ПЕРВЫЕ ${formatInlineComments(branch.top.comments, level)}${branch.top.count}`;
  }
  lines.push(header);
  for (let index = 0; index < branch.select.length; index++) {
    const item = branch.select[index];
    const comma = index < branch.select.length - 1 ? ',' : '';
    lines.push(`${indent(level + 1)}${formatSelectItem(item, level + 1)}${comma}`);
  }
  if (into !== undefined) {
    lines.push(`${indent(level)}ПОМЕСТИТЬ ${into}`);
  }
  if (branch.from !== null) {
    lines.push(`${indent(level)}ИЗ`);
    const fromLines = formatSource(branch.from.source, level + 1);
    for (const join of branch.from.joins) {
      if (join.kind === 'cross') {
        fromLines[fromLines.length - 1] += ',';
        pushCommentLines(fromLines, join.comments, level + 1);
        fromLines.push(...formatSource(join.source, level + 1));
      } else {
        fromLines.push(...formatJoin(join, level + 1));
      }
    }
    lines.push(...fromLines);
  }
  if (branch.where !== undefined) {
    lines.push(`${indent(level)}ГДЕ`);
    lines.push(`${indent(level + 1)}${formatExpressionAt(branch.where, level + 1)}`);
  }
  if (branch.groupBy.length > 0) {
    lines.push(`${indent(level)}СГРУППИРОВАТЬ ПО`);
    for (let index = 0; index < branch.groupBy.length; index++) {
      const expression = branch.groupBy[index];
      const comma = index < branch.groupBy.length - 1 ? ',' : '';
      lines.push(
        `${indent(level + 1)}${formatExpressionAt(expression, level + 1)}${comma}`
      );
    }
  }
  if (branch.having !== undefined) {
    lines.push(`${indent(level)}ИМЕЮЩИЕ`);
    lines.push(`${indent(level + 1)}${formatExpressionAt(branch.having, level + 1)}`);
  }
  return lines;
}

function formatSelectItem(item: QuerySelectItem, level: number): string {
  const alias = item.alias !== undefined ? ` КАК ${item.alias}` : '';
  const expression =
    item.nestedFields === undefined
      ? formatExpressionAt(item.expression, level)
      : formatNestedSelectItem(item, item.nestedFields, level);
  return `${formatInlineComments(item.comments, level)}${expression}${alias}`;
}

function formatNestedSelectItem(
  item: QuerySelectItem,
  nestedFields: readonly QuerySelectNestedField[],
  level: number
): string {
  const fields = nestedFields
    .map((field) => {
      const fieldAlias = field.alias !== undefined ? ` КАК ${field.alias}` : '';
      return `${formatInlineComments(field.comments, level)}${field.name}${fieldAlias}`;
    })
    .join(', ');
  return `${formatExpressionAt(item.expression, level)}.(${fields})`;
}

function formatOrderItem(item: QueryOrderItem, level: number): string {
  const direction =
    item.direction === undefined
      ? ''
      : item.direction === 'asc'
        ? ' ВОЗР'
        : ' УБЫВ';
  return `${formatInlineComments(item.comments, level)}${formatExpressionAt(item.expression, level)}${direction}`;
}

function formatSource(source: QuerySource, level: number): string[] {
  const lines: string[] = [];
  pushCommentLines(lines, source.comments, level);
  if (source.kind === 'table') {
    lines.push(`${indent(level)}${formatTableSource(source, level)}`);
    return lines;
  }
  lines.push(`${indent(level)}(`);
  lines.push(...formatQuery(source.query, level + 1));
  lines.push(`${indent(level)}) КАК ${source.alias}`);
  return lines;
}

function formatTableSource(source: QueryTableSource, level: number): string {
  const parameters =
    source.parameters !== undefined
      ? `(${source.parameters
          .map((parameter) =>
            parameter === null ? '' : formatExpressionAt(parameter, level)
          )
          .join(', ')})`
      : '';
  const alias = source.alias !== undefined ? ` КАК ${source.alias}` : '';
  return `${source.table}${parameters}${alias}`;
}

function formatJoin(join: QueryExplicitJoin, level: number): string[] {
  const lines: string[] = [];
  pushCommentLines(lines, join.comments, level);
  const title = JOIN_TITLES[join.kind];
  if (join.source.comments === undefined || join.source.comments.length === 0) {
    const sourceLines = formatSource(join.source, level);
    const prefix = indent(level);
    sourceLines[0] = `${prefix}${title} ${sourceLines[0].slice(prefix.length)}`;
    lines.push(...sourceLines);
  } else {
    // Комментарий источника соединения должен остаться перед источником,
    // а не прилипнуть к ключевым словам соединения.
    lines.push(`${indent(level)}${title}`);
    lines.push(...formatSource(join.source, level + 1));
  }
  lines.push(
    `${indent(level + 1)}ПО ${formatExpressionAt(join.condition, level + 1)}`
  );
  return lines;
}

function formatTotals(totals: QueryTotals, level: number): string[] {
  const lines: string[] = [];
  pushCommentLines(lines, totals.comments, level);
  lines.push(`${indent(level)}ИТОГИ`);
  for (let index = 0; index < totals.aggregates.length; index++) {
    const item = totals.aggregates[index];
    const comma = index < totals.aggregates.length - 1 ? ',' : '';
    lines.push(`${indent(level + 1)}${formatTotalItem(item, level + 1)}${comma}`);
  }
  lines.push(`${indent(level)}ПО`);
  for (let index = 0; index < totals.groupBy.length; index++) {
    const group = totals.groupBy[index];
    const comma = index < totals.groupBy.length - 1 ? ',' : '';
    lines.push(...formatTotalsGroup(group, level + 1, comma));
  }
  return lines;
}

function formatTotalItem(item: QueryTotalItem, level: number): string {
  const alias = item.alias !== undefined ? ` КАК ${item.alias}` : '';
  return `${formatInlineComments(item.comments, level)}${formatExpressionAt(item.expression, level)}${alias}`;
}

function formatTotalsGroup(
  group: QueryTotalsGroup,
  level: number,
  comma: string
): string[] {
  const lines: string[] = [];
  pushCommentLines(lines, group.comments, level);
  if (group.kind === 'overall') {
    lines.push(`${indent(level)}ОБЩИЕ${comma}`);
    return lines;
  }
  const hierarchy =
    group.hierarchy === 'onlyHierarchy'
      ? ' ТОЛЬКО ИЕРАРХИЯ'
      : group.hierarchy === 'hierarchy'
        ? ' ИЕРАРХИЯ'
        : '';
  const periods =
    group.periods === undefined
      ? ''
      : ` ${formatInlineComments(group.periods.comments, level)}${formatPeriodsGroup(group.periods, level)}`;
  lines.push(
    `${indent(level)}${formatExpressionAt(group.expression, level)}${hierarchy}${periods}${comma}`
  );
  return lines;
}

function formatPeriodsGroup(periods: QueryTotalsPeriods, level: number): string {
  const args = [
    formatExpressionAt(periods.periodicity, level),
    periods.start === undefined ? '' : formatExpressionAt(periods.start, level),
    periods.end === undefined ? '' : formatExpressionAt(periods.end, level),
  ];
  return `ПЕРИОДАМИ(${args.join(', ')})`;
}
