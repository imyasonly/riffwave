import type {
  DbConnectionProfileDto,
  DbEngine,
  DbEnvironment,
  DbResultColumnDto,
} from "@/types/riffwave";

/* ==================== Dialect Quoting & Literals ==================== */

export function quoteSqlIdent(engine: DbEngine, ident: string): string {
  if (engine === "mysql" || engine === "mariadb") {
    return `\`${ident.replace(/`/g, "``")}\``;
  }
  if (engine === "mssql") {
    return `[${ident.replace(/]/g, "]]")}]`;
  }
  return `"${ident.replace(/"/g, '""')}"`;
}

export function formatQualifiedTable(
  engine: DbEngine,
  schema: string | null | undefined,
  table: string
): string {
  const cleanSchema = schema?.trim();
  if (cleanSchema && !(engine === "sqlite" && cleanSchema === "main")) {
    return `${quoteSqlIdent(engine, cleanSchema)}.${quoteSqlIdent(engine, table)}`;
  }
  return quoteSqlIdent(engine, table);
}

export function formatSqlLiteral(value: unknown, engine: DbEngine): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") {
    if (engine === "mysql" || engine === "mariadb" || engine === "mssql" || engine === "sqlite") {
      return value ? "1" : "0";
    }
    return value ? "TRUE" : "FALSE";
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "NULL";
  }
  const str = typeof value === "object" ? JSON.stringify(value) : String(value);
  return `'${str.replace(/'/g, "''")}'`;
}

/* ==================== SQL Statement Boundary Splitter ==================== */

export interface SqlStatementSpan {
  text: string;
  start: number;
  end: number;
}

/**
 * Splits a SQL script into executable statement spans while respecting
 * `'...'`, `"..."`, `` `...` ``, PostgreSQL `$tag$...$tag$`, `--` line comments,
 * and `/* ... *\/` block comments.
 */
export function splitSqlStatements(sql: string): SqlStatementSpan[] {
  const spans: SqlStatementSpan[] = [];
  const n = sql.length;
  let stmtStart = 0;
  let i = 0;

  let quote: "'" | '"' | "`" | null = null;
  let dollarTag: string | null = null;
  let inLineComment = false;
  let inBlockComment = false;

  const pushSpan = (endIdx: number) => {
    const raw = sql.slice(stmtStart, endIdx);
    const trimmed = raw.trim();
    if (!trimmed) {
      stmtStart = endIdx + 1;
      return;
    }
    // Check if the span contains only comments/whitespace
    if (!hasExecutableToken(trimmed)) {
      stmtStart = endIdx + 1;
      return;
    }
    const leadWs = raw.length - raw.trimStart().length;
    const trailWs = raw.length - raw.trimEnd().length;
    spans.push({
      text: trimmed,
      start: stmtStart + leadWs,
      end: endIdx - trailWs,
    });
    stmtStart = endIdx + 1;
  };

  while (i < n) {
    const ch = sql[i];
    const next = i + 1 < n ? sql[i + 1] : "";

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      i += 1;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (dollarTag !== null) {
      if (sql.startsWith(dollarTag, i)) {
        i += dollarTag.length;
        dollarTag = null;
        continue;
      }
      i += 1;
      continue;
    }
    if (quote !== null) {
      if (ch === "\\" && quote === "'" && i + 1 < n) {
        i += 2;
        continue;
      }
      if (ch === quote) {
        if (next === quote) {
          i += 2;
          continue;
        }
        quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === "-" && next === "-") {
      inLineComment = true;
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === "$") {
      const m = sql.slice(i).match(/^\$[A-Za-z0-9_]*\$/);
      if (m) {
        dollarTag = m[0];
        i += m[0].length;
        continue;
      }
    }
    if (ch === ";") {
      pushSpan(i);
      i += 1;
      continue;
    }
    i += 1;
  }

  if (stmtStart < n) {
    pushSpan(n);
  }
  return spans;
}

function hasExecutableToken(text: string): boolean {
  const stripped = text
    .replace(/--[^\r\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .trim();
  return stripped.length > 0;
}

/**
 * Returns the SQL statement containing `offset`, or the nearest preceding statement
 * if the cursor sits right after a trailing semicolon / whitespace.
 */
export function extractStatementAtOffset(
  sql: string,
  offset: number
): SqlStatementSpan | null {
  const spans = splitSqlStatements(sql);
  if (spans.length === 0) return null;
  const clamped = Math.max(0, Math.min(offset, sql.length));
  for (const span of spans) {
    if (clamped >= span.start && clamped <= span.end) {
      return span;
    }
  }
  let best: SqlStatementSpan | null = null;
  for (const span of spans) {
    if (span.end <= clamped) best = span;
    else break;
  }
  return best ?? spans[0];
}

/* ==================== Visual Filter Builder ==================== */

export type FilterOperator =
  | "="
  | "!="
  | "LIKE"
  | "NOT LIKE"
  | ">"
  | ">="
  | "<"
  | "<="
  | "IN"
  | "IS NULL"
  | "IS NOT NULL";

export const FILTER_OPERATORS: readonly FilterOperator[] = [
  "=",
  "!=",
  "LIKE",
  "NOT LIKE",
  ">",
  ">=",
  "<",
  "<=",
  "IN",
  "IS NULL",
  "IS NOT NULL",
] as const;

export interface VisualFilterRule {
  id: string;
  column: string;
  operator: FilterOperator;
  value: string;
  enabled: boolean;
}

export function buildFilterCondition(
  rule: Pick<VisualFilterRule, "column" | "operator" | "value">,
  engine: DbEngine
): string {
  if (!rule.column.trim()) return "";
  const col = quoteSqlIdent(engine, rule.column);
  if (rule.operator === "IS NULL") return `${col} IS NULL`;
  if (rule.operator === "IS NOT NULL") return `${col} IS NOT NULL`;
  const raw = rule.value.trim();
  if (rule.operator === "IN") {
    const parts = raw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .map((s) => (isNumericLiteral(s) ? s : formatSqlLiteral(s, engine)));
    if (parts.length === 0) return "";
    return `${col} IN (${parts.join(", ")})`;
  }
  if (rule.operator === "LIKE" || rule.operator === "NOT LIKE") {
    const likeVal = raw.includes("%") || raw.includes("_") ? raw : `%${raw}%`;
    return `${col} ${rule.operator} ${formatSqlLiteral(likeVal, engine)}`;
  }
  if (isNumericLiteral(raw)) {
    return `${col} ${rule.operator} ${raw}`;
  }
  return `${col} ${rule.operator} ${formatSqlLiteral(rule.value, engine)}`;
}

export function buildWhereFromRules(
  rules: readonly VisualFilterRule[],
  combinator: "AND" | "OR",
  engine: DbEngine
): string {
  const parts = rules
    .filter((r) => r.enabled && r.column.trim())
    .map((r) => buildFilterCondition(r, engine))
    .filter(Boolean);
  return parts.join(` ${combinator} `);
}

function isNumericLiteral(val: string): boolean {
  return /^-?\d+(\.\d+)?$/.test(val);
}

/* ==================== SQL Preview & DDL Builders ==================== */

export function buildUpdatePreviewSql(
  engine: DbEngine,
  schema: string | null | undefined,
  table: string,
  pk: Record<string, unknown>,
  changes: Record<string, unknown>
): string {
  const fq = formatQualifiedTable(engine, schema, table);
  const sets = Object.entries(changes)
    .map(([k, v]) => `${quoteSqlIdent(engine, k)} = ${formatSqlLiteral(v, engine)}`)
    .join(", ");
  const where = Object.entries(pk)
    .map(([k, v]) =>
      v === null || v === undefined
        ? `${quoteSqlIdent(engine, k)} IS NULL`
        : `${quoteSqlIdent(engine, k)} = ${formatSqlLiteral(v, engine)}`
    )
    .join(" AND ");
  return `UPDATE ${fq} SET ${sets} WHERE ${where};`;
}

export function buildInsertPreviewSql(
  engine: DbEngine,
  schema: string | null | undefined,
  table: string,
  values: Record<string, unknown>
): string {
  const fq = formatQualifiedTable(engine, schema, table);
  const entries = Object.entries(values);
  const cols = entries.map(([k]) => quoteSqlIdent(engine, k)).join(", ");
  const vals = entries.map(([, v]) => formatSqlLiteral(v, engine)).join(", ");
  return `INSERT INTO ${fq} (${cols}) VALUES (${vals});`;
}

export function buildDeletePreviewSql(
  engine: DbEngine,
  schema: string | null | undefined,
  table: string,
  pk: Record<string, unknown>
): string {
  const fq = formatQualifiedTable(engine, schema, table);
  const where = Object.entries(pk)
    .map(([k, v]) =>
      v === null || v === undefined
        ? `${quoteSqlIdent(engine, k)} IS NULL`
        : `${quoteSqlIdent(engine, k)} = ${formatSqlLiteral(v, engine)}`
    )
    .join(" AND ");
  return `DELETE FROM ${fq} WHERE ${where};`;
}

export function buildBatchInsertSql(
  engine: DbEngine,
  schema: string | null | undefined,
  table: string,
  columns: readonly string[],
  rows: readonly unknown[][]
): string {
  if (columns.length === 0 || rows.length === 0) return "";
  const fq = formatQualifiedTable(engine, schema, table);
  const colList = columns.map((c) => quoteSqlIdent(engine, c)).join(", ");
  const valueTuples = rows.map(
    (row) => `(${columns.map((_, idx) => formatSqlLiteral(row[idx], engine)).join(", ")})`
  );
  return `INSERT INTO ${fq} (${colList}) VALUES\n  ${valueTuples.join(",\n  ")};`;
}

export interface NewColumnDraft {
  name: string;
  dataType: string;
  nullable: boolean;
  defaultValue: string;
}

export function buildAddColumnSql(
  engine: DbEngine,
  schema: string | null | undefined,
  table: string,
  col: NewColumnDraft
): string {
  const fq = formatQualifiedTable(engine, schema, table);
  const colName = quoteSqlIdent(engine, col.name.trim());
  const type = col.dataType.trim() || "TEXT";
  const parts = [`ALTER TABLE ${fq} ADD`, engine === "mssql" ? "" : "COLUMN", colName, type];
  if (!col.nullable) parts.push("NOT NULL");
  if (col.defaultValue.trim()) {
    parts.push(`DEFAULT ${col.defaultValue.trim()}`);
  }
  return `${parts.filter(Boolean).join(" ")};`;
}

export function buildDropColumnSql(
  engine: DbEngine,
  schema: string | null | undefined,
  table: string,
  colName: string
): string {
  const fq = formatQualifiedTable(engine, schema, table);
  return `ALTER TABLE ${fq} DROP COLUMN ${quoteSqlIdent(engine, colName)};`;
}

export interface NewIndexDraft {
  name: string;
  columns: string[];
  unique: boolean;
}

export function buildCreateIndexSql(
  engine: DbEngine,
  schema: string | null | undefined,
  table: string,
  idx: NewIndexDraft
): string {
  const fq = formatQualifiedTable(engine, schema, table);
  const idxName = quoteSqlIdent(engine, idx.name.trim());
  const cols = idx.columns.map((c) => quoteSqlIdent(engine, c)).join(", ");
  const uq = idx.unique ? "UNIQUE " : "";
  return `CREATE ${uq}INDEX ${idxName} ON ${fq} (${cols});`;
}

export function buildDropIndexSql(
  engine: DbEngine,
  schema: string | null | undefined,
  table: string,
  idxName: string
): string {
  const qi = quoteSqlIdent(engine, idxName);
  if (engine === "mysql" || engine === "mariadb") {
    return `DROP INDEX ${qi} ON ${formatQualifiedTable(engine, schema, table)};`;
  }
  if (engine === "mssql") {
    return `DROP INDEX ${qi} ON ${formatQualifiedTable(engine, schema, table)};`;
  }
  if (engine === "postgres" && schema?.trim()) {
    return `DROP INDEX ${quoteSqlIdent(engine, schema.trim())}.${qi};`;
  }
  return `DROP INDEX ${qi};`;
}

/* ==================== Row Copy Formatters & Download ==================== */

export function formatRowAsJson(
  columns: readonly DbResultColumnDto[],
  row: readonly unknown[]
): string {
  const obj: Record<string, unknown> = {};
  columns.forEach((col, i) => {
    obj[col.name] = row[i] ?? null;
  });
  return JSON.stringify(obj, null, 2);
}

export function formatRowAsCsv(row: readonly unknown[]): string {
  return row
    .map((v) => {
      if (v === null || v === undefined) return "";
      const s = typeof v === "object" ? JSON.stringify(v) : String(v);
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    })
    .join(",");
}

export function formatRowAsInsert(
  engine: DbEngine,
  schema: string | null | undefined,
  table: string,
  columns: readonly DbResultColumnDto[],
  row: readonly unknown[]
): string {
  const map: Record<string, unknown> = {};
  columns.forEach((col, i) => {
    map[col.name] = row[i] ?? null;
  });
  return buildInsertPreviewSql(engine, schema, table, map);
}

export function downloadTextFile(filename: string, content: string, mime = "text/plain;charset=utf-8"): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ==================== CSV / TSV / JSON Import Parser ==================== */

export function detectDelimiter(sample: string): "," | "\t" | ";" {
  const firstLine = sample.split(/\r?\n/, 1)[0] ?? "";
  const tabs = (firstLine.match(/\t/g) ?? []).length;
  const semis = (firstLine.match(/;/g) ?? []).length;
  const commas = (firstLine.match(/,/g) ?? []).length;
  if (tabs >= commas && tabs >= semis && tabs > 0) return "\t";
  if (semis > commas && semis > 0) return ";";
  return ",";
}

export function parseCsvText(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = 0;
  const clean = text.replace(/^\uFEFF/, "");

  while (i < clean.length) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (ch === delimiter) {
      row.push(field);
      field = "";
      i += 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      row.push(field);
      field = "";
      if (row.some((cell) => cell.length > 0)) {
        rows.push(row);
      }
      row = [];
      if (ch === "\r" && clean[i + 1] === "\n") i += 2;
      else i += 1;
      continue;
    }
    field += ch;
    i += 1;
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.length > 0)) {
      rows.push(row);
    }
  }
  return rows;
}

export interface ParsedImportData {
  format: "csv" | "tsv" | "json";
  columns: string[];
  rows: string[][];
}

export function parseImportFile(
  fileName: string,
  text: string,
  opts?: { delimiter?: "," | "\t" | ";"; hasHeader?: boolean }
): ParsedImportData {
  const lower = fileName.toLowerCase();
  const trimmed = text.replace(/^\uFEFF/, "").trim();

  if (lower.endsWith(".json") || trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : typeof parsed === "object" && parsed !== null
        ? [parsed]
        : [];
    const colSet = new Set<string>();
    for (const item of list) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        Object.keys(item as Record<string, unknown>).forEach((k) => colSet.add(k));
      }
    }
    const columns = [...colSet];
    const rows = list.map((item) => {
      const obj = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
      return columns.map((c) => {
        const v = obj[c];
        if (v === null || v === undefined) return "";
        return typeof v === "object" ? JSON.stringify(v) : String(v);
      });
    });
    return { format: "json", columns, rows };
  }

  const delimiter = opts?.delimiter ?? (lower.endsWith(".tsv") ? "\t" : detectDelimiter(text));
  const rawRows = parseCsvText(text, delimiter);
  if (rawRows.length === 0) {
    return { format: delimiter === "\t" ? "tsv" : "csv", columns: [], rows: [] };
  }
  const hasHeader = opts?.hasHeader ?? true;
  if (hasHeader) {
    const columns = rawRows[0].map((c, idx) => c.trim() || `col_${idx + 1}`);
    const rows = rawRows.slice(1).map((r) => columns.map((_, idx) => r[idx] ?? ""));
    return { format: delimiter === "\t" ? "tsv" : "csv", columns, rows };
  }
  const colCount = Math.max(...rawRows.map((r) => r.length));
  const columns = Array.from({ length: colCount }, (_, idx) => `col_${idx + 1}`);
  const rows = rawRows.map((r) => columns.map((_, idx) => r[idx] ?? ""));
  return { format: delimiter === "\t" ? "tsv" : "csv", columns, rows };
}

/* ==================== DBeaver / Multi-URI Batch Import ==================== */

function mapDbeaverProvider(provider: string, driver: string): DbEngine | null {
  const key = `${provider} ${driver}`.toLowerCase();
  if (key.includes("postgres") || key.includes("cockroach")) return "postgres";
  if (key.includes("mariadb")) return "mariadb";
  if (key.includes("mysql") || key.includes("tidb")) return "mysql";
  if (key.includes("sqlite")) return "sqlite";
  if (key.includes("sqlserver") || key.includes("mssql")) return "mssql";
  if (key.includes("clickhouse")) return "clickhouse";
  if (key.includes("redis") || key.includes("valkey")) return "redis";
  if (key.includes("mongo")) return "mongodb";
  return null;
}

function mapDbeaverEnv(folder: string): DbEnvironment {
  const low = folder.toLowerCase();
  if (low.includes("prod")) return "production";
  if (low.includes("stag")) return "staging";
  if (low.includes("dev") || low.includes("test")) return "dev";
  return "local";
}

export function parseDbeaverConnectionsJson(text: string): Partial<DbConnectionProfileDto>[] {
  const parsed = JSON.parse(text) as {
    connections?: Record<
      string,
      {
        provider?: string;
        driver?: string;
        name?: string;
        folder?: string;
        configuration?: {
          host?: string;
          port?: string | number;
          database?: string;
          url?: string;
          user?: string;
        };
      }
    >;
  };
  const map = parsed?.connections;
  if (!map || typeof map !== "object") return [];

  const out: Partial<DbConnectionProfileDto>[] = [];
  for (const [id, entry] of Object.entries(map)) {
    const engine = mapDbeaverProvider(entry.provider || "", entry.driver || "");
    if (!engine) continue;
    const cfg = entry.configuration ?? {};
    const portNum = Number(cfg.port);
    const defaultPort =
      engine === "postgres" ? 5432
        : engine === "mysql" || engine === "mariadb" ? 3306
          : engine === "mssql" ? 1433
            : engine === "clickhouse" ? 8123
              : engine === "redis" ? 6379
                : engine === "mongodb" ? 27017
                  : 0;
    out.push({
      id: `db-imp-${id.slice(0, 12)}-${Math.random().toString(36).slice(2, 6)}`,
      name: entry.name?.trim() || `${engine.toUpperCase()} (${cfg.host || cfg.database || "imported"})`,
      group: entry.folder?.trim() || "DBeaver 导入",
      engine,
      environment: mapDbeaverEnv(entry.folder || ""),
      host: engine === "sqlite" ? "" : cfg.host?.trim() || "127.0.0.1",
      port: Number.isFinite(portNum) && portNum > 0 ? portNum : defaultPort,
      database: cfg.database?.trim() || null,
      filePath: engine === "sqlite" ? cfg.database?.trim() || null : null,
      username: cfg.user?.trim() || null,
      connectTimeoutSecs: 30,
      mcpAccess: true,
      readOnly: false,
      tlsMode: "disable",
      status: "unknown",
    });
  }
  return out;
}

export function parseMultiLineUris(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#") && line.includes("://"));
}

/* ==================== Tokenizer-Aware SQL Formatter ==================== */

const SQL_UPPER_KEYWORDS = new Set([
  "SELECT", "DISTINCT", "FROM", "WHERE", "AND", "OR", "NOT", "IN", "IS", "NULL",
  "LIKE", "ILIKE", "BETWEEN", "EXISTS", "CASE", "WHEN", "THEN", "ELSE", "END",
  "AS", "ON", "USING", "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "CROSS", "OUTER",
  "GROUP", "BY", "HAVING", "ORDER", "ASC", "DESC", "NULLS", "FIRST", "LAST",
  "LIMIT", "OFFSET", "UNION", "ALL", "INTERSECT", "EXCEPT", "INSERT", "INTO",
  "VALUES", "UPDATE", "SET", "DELETE", "RETURNING", "CREATE", "ALTER", "DROP",
  "TRUNCATE", "TABLE", "INDEX", "UNIQUE", "VIEW", "WITH", "RECURSIVE", "EXPLAIN",
  "ANALYZE", "CAST", "TRUE", "FALSE", "DEFAULT", "PRIMARY", "KEY", "FOREIGN",
  "REFERENCES", "CONSTRAINT", "CHECK", "CONFLICT", "DO", "NOTHING",
]);

const SQL_MAJOR_CLAUSES = [
  "SELECT DISTINCT",
  "SELECT",
  "INSERT INTO",
  "DELETE FROM",
  "UPDATE",
  "SET",
  "VALUES",
  "FROM",
  "LEFT OUTER JOIN",
  "RIGHT OUTER JOIN",
  "FULL OUTER JOIN",
  "LEFT JOIN",
  "RIGHT JOIN",
  "INNER JOIN",
  "FULL JOIN",
  "CROSS JOIN",
  "JOIN",
  "WHERE",
  "GROUP BY",
  "HAVING",
  "ORDER BY",
  "LIMIT",
  "OFFSET",
  "UNION ALL",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "RETURNING",
];

/**
 * Formats SQL statements while safely preserving single/double/backtick quotes,
 * PostgreSQL dollar-quoted strings, line comments, and block comments.
 */
export function formatSql(rawSql: string): string {
  const input = rawSql.trim();
  if (!input) return "";

  const statements = splitSqlStatements(input);
  if (statements.length === 0) return input;

  return statements.map((s) => formatSingleSqlStatement(s.text)).join(";\n\n") + (input.endsWith(";") ? ";" : "");
}

function formatSingleSqlStatement(sql: string): string {
  interface Tok {
    kind: "word" | "literal" | "comment" | "punct" | "ws";
    text: string;
  }

  const tokens: Tok[] = [];
  const n = sql.length;
  let i = 0;

  while (i < n) {
    const ch = sql[i];
    const next = i + 1 < n ? sql[i + 1] : "";

    if (/\s/.test(ch)) {
      let j = i + 1;
      while (j < n && /\s/.test(sql[j])) j += 1;
      tokens.push({ kind: "ws", text: " " });
      i = j;
      continue;
    }
    if (ch === "-" && next === "-") {
      let j = i + 2;
      while (j < n && sql[j] !== "\n") j += 1;
      tokens.push({ kind: "comment", text: sql.slice(i, j) });
      i = j;
      continue;
    }
    if (ch === "/" && next === "*") {
      let j = i + 2;
      while (j + 1 < n && !(sql[j] === "*" && sql[j + 1] === "/")) j += 1;
      j = Math.min(n, j + 2);
      tokens.push({ kind: "comment", text: sql.slice(i, j) });
      i = j;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      let j = i + 1;
      while (j < n) {
        if (sql[j] === "\\" && q === "'" && j + 1 < n) {
          j += 2;
          continue;
        }
        if (sql[j] === q) {
          if (j + 1 < n && sql[j + 1] === q) {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      tokens.push({ kind: "literal", text: sql.slice(i, j) });
      i = j;
      continue;
    }
    if (ch === "$") {
      const m = sql.slice(i).match(/^\$[A-Za-z0-9_]*\$/);
      if (m) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        const stop = end === -1 ? n : end + tag.length;
        tokens.push({ kind: "literal", text: sql.slice(i, stop) });
        i = stop;
        continue;
      }
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(sql[j])) j += 1;
      const word = sql.slice(i, j);
      const upper = word.toUpperCase();
      tokens.push({
        kind: "word",
        text: SQL_UPPER_KEYWORDS.has(upper) ? upper : word,
      });
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[0-9.]/.test(sql[j])) j += 1;
      tokens.push({ kind: "literal", text: sql.slice(i, j) });
      i = j;
      continue;
    }
    tokens.push({ kind: "punct", text: ch });
    i += 1;
  }

  const out: string[] = [];
  let parenDepth = 0;
  let currentClause = "";
  const nonWsAt = (start: number): { tok: Tok; idx: number } | null => {
    for (let k = start; k < tokens.length; k++) {
      if (tokens[k].kind !== "ws") return { tok: tokens[k], idx: k };
    }
    return null;
  };

  const pushSpaceIfNeeded = () => {
    if (out.length === 0) return;
    const last = out[out.length - 1];
    if (last.endsWith("\n") || last.endsWith(" ") || last.endsWith("(") || last.endsWith(".")) return;
    out.push(" ");
  };

  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx];
    if (tok.kind === "ws") continue;

    if (tok.kind === "comment") {
      if (tok.text.startsWith("--")) {
        if (out.length > 0 && !out[out.length - 1].endsWith("\n")) out.push(" ");
        out.push(tok.text, "\n");
      } else {
        pushSpaceIfNeeded();
        out.push(tok.text, " ");
      }
      continue;
    }

    if (tok.kind === "punct") {
      if (tok.text === "(") {
        pushSpaceIfNeeded();
        out.push("(");
        parenDepth += 1;
      } else if (tok.text === ")") {
        parenDepth = Math.max(0, parenDepth - 1);
        out.push(")");
      } else if (tok.text === ",") {
        if (parenDepth === 0 && (currentClause === "SELECT" || currentClause === "SELECT DISTINCT" || currentClause === "SET")) {
          out.push(",\n  ");
        } else {
          out.push(", ");
        }
      } else if (tok.text === ".") {
        out.push(".");
      } else {
        pushSpaceIfNeeded();
        out.push(tok.text);
      }
      continue;
    }

    if (tok.kind === "word" && parenDepth === 0) {
      let matchedClause = "";
      let consumedEnd = idx;
      for (const clause of SQL_MAJOR_CLAUSES) {
        const parts = clause.split(" ");
        let ok = true;
        let scan = idx;
        for (let p = 0; p < parts.length; p++) {
          const found = nonWsAt(scan);
          if (!found || found.tok.kind !== "word" || found.tok.text !== parts[p]) {
            ok = false;
            break;
          }
          consumedEnd = found.idx;
          scan = found.idx + 1;
        }
        if (ok) {
          matchedClause = clause;
          break;
        }
      }

      if (matchedClause) {
        if (out.length > 0 && !out[out.length - 1].endsWith("\n")) {
          out.push("\n");
        }
        out.push(matchedClause);
        if (matchedClause === "SELECT" || matchedClause === "SELECT DISTINCT") {
          out.push("\n  ");
        } else {
          out.push(" ");
        }
        currentClause = matchedClause;
        idx = consumedEnd;
        continue;
      }

      if ((tok.text === "AND" || tok.text === "OR") && (currentClause === "WHERE" || currentClause === "HAVING")) {
        out.push("\n  ", tok.text, " ");
        continue;
      }
      if (tok.text === "ON" && currentClause.endsWith("JOIN")) {
        out.push("\n  ON ");
        continue;
      }
    }

    pushSpaceIfNeeded();
    out.push(tok.text);
  }

  return out
    .join("")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/* ==================== SQL Alias & Table Inference ==================== */

const NON_ALIAS_KEYWORDS = new Set([
  "WHERE", "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "CROSS", "ON", "GROUP",
  "ORDER", "HAVING", "LIMIT", "OFFSET", "SET", "VALUES", "UNION", "SELECT",
  "INTO", "USING", "NATURAL", "AND", "OR", "WHEN", "THEN", "ELSE", "END",
  "RETURNING", "FOR",
]);

function stripSqlIdentQuotes(raw: string): string {
  const s = raw.trim();
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("`") && s.endsWith("`")) ||
    (s.startsWith("[") && s.endsWith("]"))
  ) {
    return s.slice(1, -1);
  }
  return s;
}

/**
 * Extracts table names and aliases from `FROM` / `JOIN` clauses (lowercase key -> raw table name).
 */
export function extractSqlTableAliases(sql: string): Record<string, string> {
  const stripped = sql
    .replace(/--[^\r\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:\\.|''|[^'\\])*'/g, "''");
  const aliases: Record<string, string> = {};
  const re =
    /\b(?:FROM|JOIN|UPDATE|INTO)\s+((?:["`[]?[A-Za-z0-9_]+["`\]]?\.)?["`[]?[A-Za-z0-9_]+["`\]]?)(?:\s+(?:AS\s+)?(["`[]?[A-Za-z_][A-Za-z0-9_]*["`\]]?))?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped)) !== null) {
    const rawTarget = m[1];
    const parts = rawTarget.split(".");
    const tableName = stripSqlIdentQuotes(parts[parts.length - 1]);
    if (!tableName || NON_ALIAS_KEYWORDS.has(tableName.toUpperCase())) continue;
    aliases[tableName.toLowerCase()] = tableName;
    if (m[2]) {
      const alias = stripSqlIdentQuotes(m[2]);
      if (alias && !NON_ALIAS_KEYWORDS.has(alias.toUpperCase())) {
        aliases[alias.toLowerCase()] = tableName;
      }
    }
  }
  return aliases;
}

export function inferPrimaryTableFromSql(sql: string): string | null {
  const stripped = sql
    .replace(/--[^\r\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:\\.|''|[^'\\])*'/g, "''");
  const m = stripped.match(
    /\bFROM\s+((?:["`[]?[A-Za-z0-9_]+["`\]]?\.)?["`[]?[A-Za-z0-9_]+["`\]]?)/i
  );
  if (!m) return null;
  const parts = m[1].split(".");
  return stripSqlIdentQuotes(parts[parts.length - 1]) || null;
}

/* ==================== Visual Table DDL Builders ==================== */

export interface CreateTableColumnDraft {
  id: string;
  name: string;
  dataType: string;
  primaryKey: boolean;
  nullable: boolean;
  unique: boolean;
  autoIncrement: boolean;
  defaultValue: string;
}

export function buildCreateTableSql(
  engine: DbEngine,
  schema: string | null | undefined,
  tableName: string,
  columns: readonly CreateTableColumnDraft[]
): string {
  const cleanName = tableName.trim();
  if (!cleanName) return "";
  const validCols = columns.filter((c) => c.name.trim().length > 0);
  if (validCols.length === 0) return "";
  const fq = formatQualifiedTable(engine, schema, cleanName);
  const pkCols = validCols.filter((c) => c.primaryKey);
  const compositePk = pkCols.length > 1;

  const lines: string[] = validCols.map((c) => {
    const qCol = quoteSqlIdent(engine, c.name.trim());
    let type = c.dataType.trim() || "TEXT";
    if (c.autoIncrement && c.primaryKey) {
      if (engine === "postgres") {
        type = type.toUpperCase().includes("BIG") ? "BIGSERIAL" : "SERIAL";
      } else if (engine === "sqlite") {
        type = "INTEGER";
      }
    }
    const parts = [`  ${qCol} ${type}`];
    if (c.primaryKey && !compositePk) {
      parts.push("PRIMARY KEY");
      if (c.autoIncrement && engine === "sqlite") parts.push("AUTOINCREMENT");
    }
    if (c.autoIncrement && (engine === "mysql" || engine === "mariadb")) {
      parts.push("AUTO_INCREMENT");
    }
    if (c.autoIncrement && engine === "mssql") {
      parts.push("IDENTITY(1,1)");
    }
    if (!c.nullable && !c.primaryKey) {
      parts.push("NOT NULL");
    }
    if (c.unique && !c.primaryKey) {
      parts.push("UNIQUE");
    }
    if (c.defaultValue.trim()) {
      parts.push(`DEFAULT ${c.defaultValue.trim()}`);
    }
    return parts.join(" ");
  });

  if (compositePk) {
    lines.push(`  PRIMARY KEY (${pkCols.map((c) => quoteSqlIdent(engine, c.name.trim())).join(", ")})`);
  }

  return `CREATE TABLE ${fq} (\n${lines.join(",\n")}\n);`;
}

export function buildTruncateTableSql(
  engine: DbEngine,
  schema: string | null | undefined,
  tableName: string
): string {
  const fq = formatQualifiedTable(engine, schema, tableName);
  if (engine === "sqlite") {
    return `DELETE FROM ${fq};`;
  }
  return `TRUNCATE TABLE ${fq};`;
}

export function buildDropTableSql(
  engine: DbEngine,
  schema: string | null | undefined,
  tableName: string
): string {
  const fq = formatQualifiedTable(engine, schema, tableName);
  return `DROP TABLE ${fq};`;
}

export function buildRenameTableSql(
  engine: DbEngine,
  schema: string | null | undefined,
  oldName: string,
  newName: string
): string {
  const fqOld = formatQualifiedTable(engine, schema, oldName);
  const qNew = quoteSqlIdent(engine, newName.trim());
  if (engine === "mssql") {
    return `EXEC sp_rename '${oldName.replace(/'/g, "''")}', '${newName.trim().replace(/'/g, "''")}';`;
  }
  return `ALTER TABLE ${fqOld} RENAME TO ${qNew};`;
}

/* ==================== Connection URI & Display Helpers ==================== */

export function buildConnectionUri(conn: DbConnectionProfileDto): string {
  if (conn.engine === "sqlite") {
    return `sqlite://${conn.filePath || ":memory:"}`;
  }
  const scheme =
    conn.engine === "postgres" ? "postgresql"
      : conn.engine === "mssql" ? "sqlserver"
        : conn.engine === "mongodb" ? "mongodb"
          : conn.engine;
  const user = conn.username ? encodeURIComponent(conn.username) : "";
  const pwd = conn.hasPassword ? "<password>" : "";
  const auth = user ? (pwd ? `${user}:${pwd}@` : `${user}@`) : "";
  const dbPath = conn.database ? `/${encodeURIComponent(conn.database)}` : "";
  const params = new URLSearchParams();
  if (conn.tlsMode && conn.tlsMode !== "disable") {
    if (conn.engine === "postgres") params.set("sslmode", conn.tlsMode);
    else params.set("tls", "true");
  }
  if (conn.engine === "mongodb" && conn.authSource) {
    params.set("authSource", conn.authSource);
  }
  const qs = params.toString();
  return `${scheme}://${auth}${conn.host || "127.0.0.1"}:${conn.port}${dbPath}${qs ? `?${qs}` : ""}`;
}

export function formatCompactCount(n?: number | null): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1_000)}K`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export function formatTtlShort(ttl: number): string {
  if (ttl < 0) return "永久";
  if (ttl < 60) return `${ttl}s`;
  if (ttl < 3600) return `${Math.floor(ttl / 60)}m`;
  if (ttl < 86400) return `${Math.floor(ttl / 3600)}h`;
  return `${Math.floor(ttl / 86400)}d`;
}
