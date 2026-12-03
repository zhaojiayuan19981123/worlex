import { parse } from 'csv-parse/sync';

export const MAX_CSV_BYTES = 2 * 1024 * 1024;
const MAX_ROWS = 10000;
const MAX_COLUMNS = 100;
const DECIMAL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

export function parseResearchCsv(text) {
  const rows = parse(text, { bom: true, skip_empty_lines: true, to: MAX_ROWS + 2 });
  const headers = rows.shift();
  if (!headers?.some((value) => value.trim())) throw new Error('CSV 缺少表头');
  if (headers.length > MAX_COLUMNS || rows.length > MAX_ROWS) throw new Error('CSV 上限为 10,000 行和 100 列');
  return { headers, rows };
}

export function profileResearchCsv({ headers, rows }) {
  const columns = headers.map((name, index) => ({
    name: name.trim() || `列 ${index + 1}`, present: 0, numeric: 0, mean: 0, min: Infinity, max: -Infinity,
  }));
  for (const row of rows) {
    row.forEach((raw, index) => {
      const value = raw.trim();
      if (!value) return;
      const column = columns[index];
      column.present += 1;
      const number = DECIMAL.test(value) ? Number(value) : NaN;
      if (!Number.isFinite(number)) return;
      column.numeric += 1;
      column.min = Math.min(column.min, number);
      column.max = Math.max(column.max, number);
      column.mean = column.mean * ((column.numeric - 1) / column.numeric) + number / column.numeric;
    });
  }
  return {
    rows: rows.length,
    columns: columns.map(({ name, present, numeric, mean, min, max }) => ({
      name, missing: rows.length - present, numeric,
      ...(numeric && numeric === present ? { min, max, mean: Number.isFinite(mean) ? mean : null } : {}),
    })),
  };
}
