import { t, trLang, type AppLanguage } from "@/lib/i18n-core";
import type { DbEngine, DbEnvironment } from "@/types/riffwave";

export interface DbEngineMeta {
  id: DbEngine;
  name: string;
  shortName: string;
  defaultPort: number;
  paradigm: "sql" | "kv" | "document";
  subtitle: string;
  subtitleEn: string;
  placeholderHost: string;
  placeholderDb: string;
  placeholderUser: string;
  starterQuery: string;
}

export const DB_ENGINES: DbEngineMeta[] = [
  {
    id: "postgres",
    name: "PostgreSQL",
    shortName: "PG",
    defaultPort: 5432,
    paradigm: "sql",
    subtitle: "兼容 CockroachDB / Supabase / Neon",
    subtitleEn: "Compatible with CockroachDB / Supabase / Neon",
    placeholderHost: "127.0.0.1",
    placeholderDb: "postgres",
    placeholderUser: "postgres",
    starterQuery: "SELECT version(), current_database();\n",
  },
  {
    id: "mysql",
    name: "MySQL",
    shortName: "MySQL",
    defaultPort: 3306,
    paradigm: "sql",
    subtitle: "兼容 TiDB / PlanetScale / RDS",
    subtitleEn: "Compatible with TiDB / PlanetScale / RDS",
    placeholderHost: "127.0.0.1",
    placeholderDb: "app",
    placeholderUser: "root",
    starterQuery: "SHOW TABLES;\n",
  },
  {
    id: "mariadb",
    name: "MariaDB",
    shortName: "Maria",
    defaultPort: 3306,
    paradigm: "sql",
    subtitle: "开源 MySQL 分支兼容",
    subtitleEn: "Open-source MySQL drop-in fork",
    placeholderHost: "127.0.0.1",
    placeholderDb: "app",
    placeholderUser: "root",
    starterQuery: "SELECT VERSION(), DATABASE();\n",
  },
  {
    id: "sqlite",
    name: "SQLite",
    shortName: "SQLite",
    defaultPort: 0,
    paradigm: "sql",
    subtitle: "内置纯 Rust 离线单文件库",
    subtitleEn: "Built-in pure-Rust local file database",
    placeholderHost: "",
    placeholderDb: "main",
    placeholderUser: "",
    starterQuery: "SELECT name, type FROM sqlite_master WHERE type IN ('table','view') ORDER BY name;\n",
  },
  {
    id: "mssql",
    name: "SQL Server",
    shortName: "MSSQL",
    defaultPort: 1433,
    paradigm: "sql",
    subtitle: "Microsoft SQL Server 2012–2022",
    subtitleEn: "Microsoft SQL Server 2012–2022",
    placeholderHost: "127.0.0.1",
    placeholderDb: "master",
    placeholderUser: "sa",
    starterQuery: "SELECT TOP 20 name, type_desc FROM sys.tables ORDER BY name;\n",
  },
  {
    id: "clickhouse",
    name: "ClickHouse",
    shortName: "CH",
    defaultPort: 8123,
    paradigm: "sql",
    subtitle: "HTTP 列式分析数据库 (OLAP)",
    subtitleEn: "Columnar analytical database (OLAP via HTTP)",
    placeholderHost: "127.0.0.1",
    placeholderDb: "default",
    placeholderUser: "default",
    starterQuery: "SELECT database, name, engine, total_rows FROM system.tables LIMIT 50;\n",
  },
  {
    id: "redis",
    name: "Redis / Valkey",
    shortName: "Redis",
    defaultPort: 6379,
    paradigm: "kv",
    subtitle: "内存键值缓存、Stream 与数据结构",
    subtitleEn: "In-memory KV cache, Streams & data structures",
    placeholderHost: "127.0.0.1",
    placeholderDb: "0",
    placeholderUser: "",
    starterQuery: "INFO server",
  },
  {
    id: "mongodb",
    name: "MongoDB",
    shortName: "Mongo",
    defaultPort: 27017,
    paradigm: "document",
    subtitle: "文档型 NoSQL 与聚合管道",
    subtitleEn: "Document NoSQL & aggregation pipelines",
    placeholderHost: "127.0.0.1",
    placeholderDb: "test",
    placeholderUser: "",
    starterQuery: JSON.stringify(
      { collection: "users", operation: "find", filter: {}, limit: 50 },
      null,
      2
    ),
  },
];

export const DB_ENGINE_MAP: Record<DbEngine, DbEngineMeta> = Object.fromEntries(
  DB_ENGINES.map((e) => [e.id, e])
) as Record<DbEngine, DbEngineMeta>;

export function getEngineMeta(engine: DbEngine): DbEngineMeta {
  return DB_ENGINE_MAP[engine] ?? DB_ENGINES[0];
}

export function envBadgeStyle(
  env: DbEnvironment,
  lang?: AppLanguage
): {
  label: string;
  short: string;
  bg: string;
  fg: string;
} {
  const pick = (zh: string, en: string) => (lang ? trLang(lang, zh, en) : t(zh, en));
  switch (env) {
    case "production":
      return {
        label: pick("生产", "Prod"),
        short: "PROD",
        bg: "var(--status-err-soft)",
        fg: "var(--status-err)",
      };
    case "staging":
      return {
        label: pick("预发", "Staging"),
        short: "STG",
        bg: "var(--status-warn-soft)",
        fg: "var(--status-warn)",
      };
    case "dev":
      return {
        label: pick("开发", "Dev"),
        short: "DEV",
        bg: "var(--accent-cyan-soft)",
        fg: "var(--accent-cyan)",
      };
    default:
      return {
        label: pick("本地", "Local"),
        short: "LOCAL",
        bg: "var(--status-ok-soft)",
        fg: "var(--status-ok)",
      };
  }
}

export function formatDbBytes(bytes?: number | null): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatUptime(secs?: number | null): string {
  if (secs === null || secs === undefined || !Number.isFinite(secs)) return "—";
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${secs % 60}s`;
}

export function formatCellPreview(val: unknown): string {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "boolean") return val ? "true" : "false";
  if (typeof val === "number") return String(val);
  if (typeof val === "string") return val;
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

export function isDestructiveSqlClient(sql: string): boolean {
  const cleaned = sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:\\.|''|[^'\\])*'/g, "''")
    .trim();
  const stmts = cleaned.split(";").map((s) => s.trim()).filter(Boolean);
  for (const stmt of stmts) {
    const upper = stmt.replace(/\s+/g, " ").toUpperCase();
    if (/^(DROP|TRUNCATE)\b/.test(upper)) return true;
    if (/^ALTER\b.*\bDROP\b/.test(upper)) return true;
    if (/^DELETE\b/.test(upper) && !/\bWHERE\b/.test(upper)) return true;
    if (/^UPDATE\b/.test(upper) && !/\bWHERE\b/.test(upper)) return true;
    if (/^(FLUSHALL|FLUSHDB|SHUTDOWN)\b/.test(upper)) return true;
  }
  return false;
}
