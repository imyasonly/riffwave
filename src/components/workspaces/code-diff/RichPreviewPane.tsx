import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Archive,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Database,
  FileText,
  KeyRound,
  Link2,
  ListTree,
  Loader2,
  Minus,
  Plus,
  Search,
  Table2,
  X,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/keyboard";
import { formatBytes, tokenizeDocument } from "@/lib/syntax";
import type {
  ArchiveEntryDto,
  DocumentDiagnostic,
  DocxBlockDto,
  HexWindowDto,
  SqlObjectRef,
  SqlStatementSummary,
  SqlTableSchema,
  XlsxSheetDto,
} from "@/types/riffwave";
import { sanitizeTokenClass } from "./types";

/* ======================== SQL Schema & Diagnostics Preview ======================== */

interface SqlSchemaPreviewProps {
  statements: SqlStatementSummary;
  tables: SqlTableSchema[];
  views: SqlObjectRef[];
  indexes: SqlObjectRef[];
  routines: SqlObjectRef[];
  triggers: SqlObjectRef[];
  ctes: SqlObjectRef[];
  diagnostics: DocumentDiagnostic[];
  onJumpToLine: (line: number) => void;
}

export function SqlSchemaPreview({
  statements,
  tables,
  views,
  indexes,
  routines,
  triggers,
  ctes,
  diagnostics,
  onJumpToLine,
}: SqlSchemaPreviewProps) {
  const { tr } = useI18n();
  const [filter, setFilter] = useState("");
  const q = filter.trim().toLowerCase();

  const filteredTables = useMemo(() => {
    if (!q) return tables;
    return tables.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        t.columns.some((c) => c.name.toLowerCase().includes(q) || c.dataType.toLowerCase().includes(q))
    );
  }, [tables, q]);

  const fkEdges = useMemo(() => {
    const edges: Array<{ fromTable: string; fromCol: string; toTable: string; toCol: string }> = [];
    for (const t of tables) {
      for (const c of t.columns) {
        if (c.references) {
          edges.push({
            fromTable: t.name,
            fromCol: c.name,
            toTable: c.references.table,
            toCol: c.references.column,
          });
        }
      }
    }
    return edges;
  }, [tables]);

  const statPills = [
    { key: "total", label: tr("语句总数", "Statements"), value: statements.total, color: "var(--text-primary)" },
    { key: "ddl", label: "DDL", value: statements.ddl, color: "var(--accent-primary)" },
    { key: "select", label: "SELECT", value: statements.select, color: "var(--accent-cyan)" },
    { key: "insert", label: "INSERT", value: statements.insert, color: "var(--status-ok)" },
    { key: "update", label: "UPDATE", value: statements.update, color: "var(--status-warn)" },
    { key: "delete", label: "DELETE", value: statements.delete, color: "var(--status-err)" },
  ].filter((p) => p.key === "total" || p.value > 0);

  return (
    <div
      className="flex-1 min-h-0 overflow-y-auto rw-scroll p-4 space-y-4 selectable"
      style={{ backgroundColor: "var(--bg-canvas)" }}
    >
      {/* Top summary bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {statPills.map((p) => (
            <span
              key={p.key}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[var(--radius-sm)] border text-footnote font-mono-code tabular-nums"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
                color: "var(--text-secondary)",
              }}
            >
              <span>{p.label}</span>
              <strong style={{ color: p.color }}>{p.value}</strong>
            </span>
          ))}
        </div>

        <div className="relative w-[220px]">
          <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={tr("过滤表名或字段...", "Filter tables or columns...")}
            className="rw-input w-full pl-7 pr-6 py-1 text-footnote"
          />
          {filter && (
            <button
              type="button"
              onClick={() => setFilter("")}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>
      </div>

      {/* Diagnostics */}
      {diagnostics.length > 0 && (
        <div
          className="rounded-[var(--radius-md)] border p-3 space-y-1.5"
          style={{
            backgroundColor: "var(--status-err-soft)",
            borderColor: "var(--status-err)",
          }}
        >
          <div className="flex items-center gap-1.5 text-footnote font-semibold" style={{ color: "var(--status-err)" }}>
            <AlertTriangle className="w-3.5 h-3.5" />
            {tr(
              `检测到 ${diagnostics.length} 处 SQL 语法问题`,
              `Detected ${diagnostics.length} SQL syntax ${diagnostics.length === 1 ? "issue" : "issues"}`
            )}
          </div>
          {diagnostics.map((d, idx) => (
            <button
              key={idx}
              type="button"
              onClick={() => onJumpToLine(d.line)}
              className="w-full text-left flex items-center gap-2 px-2 py-1 rounded text-footnote font-mono-code hover:bg-[var(--bg-hover)] cursor-pointer"
              style={{ color: "var(--text-primary)" }}
            >
              <span className="shrink-0 opacity-75">
                L{d.line}:{d.col}
              </span>
              <span className="truncate">{d.message}</span>
            </button>
          ))}
        </div>
      )}

      {/* Table Schema Cards */}
      {filteredTables.length > 0 ? (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
          {filteredTables.map((tbl) => (
            <div
              key={`${tbl.name}-${tbl.line}`}
              className="rounded-[var(--radius-md)] border overflow-hidden"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-default)",
              }}
            >
              <button
                type="button"
                onClick={() => onJumpToLine(tbl.line)}
                className="w-full px-3 py-2 border-b flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                style={{
                  backgroundColor: "var(--bg-panel)",
                  borderColor: "var(--border-subtle)",
                }}
                title={tr(`点击跳转到第 ${tbl.line} 行`, `Jump to line ${tbl.line}`)}
              >
                <span className="flex items-center gap-2 min-w-0">
                  <Database className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
                  <span className="font-mono-code text-body-sm font-semibold text-[var(--text-primary)] truncate">
                    {tbl.name}
                  </span>
                </span>
                <span className="text-caption font-mono-code text-[var(--text-muted)] shrink-0 tabular-nums">
                  {tr(`${tbl.columns.length} 列`, `${tbl.columns.length} cols`)} · L{tbl.line}
                </span>
              </button>

              <div className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
                {tbl.columns.map((col, ci) => (
                  <div
                    key={`${col.name}-${ci}`}
                    className="px-3 py-1.5 flex items-center justify-between gap-2 text-footnote font-mono-code"
                    style={{ borderColor: "var(--border-subtle)" }}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-[var(--text-primary)] font-medium truncate">
                        {col.name}
                      </span>
                      {col.primaryKey && (
                        <span
                          className="inline-flex items-center gap-0.5 px-1 py-0 rounded text-micro font-semibold shrink-0"
                          style={{ backgroundColor: "var(--accent-primary-soft)", color: "var(--accent-primary)" }}
                        >
                          <KeyRound className="w-2.5 h-2.5" />
                          PK
                        </span>
                      )}
                      {col.references && (
                        <span
                          className="inline-flex items-center gap-0.5 px-1 py-0 rounded text-micro font-semibold shrink-0"
                          style={{ backgroundColor: "var(--accent-cyan-soft)", color: "var(--accent-cyan)" }}
                          title={tr(`外键 → ${col.references.table}.${col.references.column}`, `FK → ${col.references.table}.${col.references.column}`)}
                        >
                          <Link2 className="w-2.5 h-2.5" />
                          FK
                        </span>
                      )}
                      {col.unique && (
                        <span
                          className="px-1 py-0 rounded text-micro shrink-0"
                          style={{ backgroundColor: "var(--accent-violet-soft)", color: "var(--accent-violet)" }}
                        >
                          UQ
                        </span>
                      )}
                      {col.notNull && (
                        <span className="text-micro text-[var(--text-muted)] shrink-0">NN</span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0 text-caption">
                      <span style={{ color: "var(--syn-type)" }}>{col.dataType}</span>
                      {col.defaultValue && (
                        <span className="text-[var(--text-muted)] max-w-[110px] truncate" title={tr(`默认值: ${col.defaultValue}`, `Default: ${col.defaultValue}`)}>
                          = {col.defaultValue}
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div
          className="rounded-[var(--radius-md)] border border-dashed p-6 text-center text-footnote text-[var(--text-muted)]"
          style={{ borderColor: "var(--border-default)", backgroundColor: "var(--bg-inset)" }}
        >
          {q
            ? tr(`未找到匹配「${filter}」的数据表或字段`, `No tables or columns matching "${filter}"`)
            : tr("当前 SQL 未包含 CREATE TABLE 建表语句，可查看下方对象或切换到源码视图。", "No CREATE TABLE statements found in this SQL file. View objects below or switch to source view.")}
        </div>
      )}

      {/* Foreign key relations */}
      {fkEdges.length > 0 && (
        <div
          className="rounded-[var(--radius-md)] border p-3 space-y-2"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <div className="text-footnote font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
            <Link2 className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />
            {tr(`外键关系（${fkEdges.length}）`, `Foreign Keys (${fkEdges.length})`)}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {fkEdges.map((edge, idx) => (
              <span
                key={idx}
                className="px-2 py-1 rounded-[var(--radius-sm)] border font-mono-code text-caption"
                style={{
                  backgroundColor: "var(--bg-inset)",
                  borderColor: "var(--border-subtle)",
                  color: "var(--text-secondary)",
                }}
              >
                {edge.fromTable}.{edge.fromCol} → {edge.toTable}.{edge.toCol}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Other SQL objects */}
      {(views.length > 0 || indexes.length > 0 || routines.length > 0 || triggers.length > 0 || ctes.length > 0) && (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2.5">
          {[
            { title: tr("视图 Views", "Views"), items: views, color: "var(--accent-cyan)" },
            { title: tr("索引 Indexes", "Indexes"), items: indexes, color: "var(--accent-orange)" },
            { title: tr("函数 / 存储过程", "Functions / Procedures"), items: routines, color: "var(--syn-fn)" },
            { title: tr("触发器 Triggers", "Triggers"), items: triggers, color: "var(--accent-violet)" },
            { title: tr("公共表表达式 CTE", "CTEs"), items: ctes, color: "var(--accent-teal)" },
          ]
            .filter((g) => g.items.length > 0)
            .map((group) => (
              <div
                key={group.title}
                className="rounded-[var(--radius-md)] border overflow-hidden"
                style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
              >
                <div
                  className="px-3 py-1.5 border-b text-caption font-semibold text-[var(--text-secondary)]"
                  style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
                >
                  {group.title}{tr(`（${group.items.length}）`, ` (${group.items.length})`)}
                </div>
                <div className="p-1.5 space-y-0.5">
                  {group.items.map((item, idx) => (
                    <button
                      key={`${item.name}-${idx}`}
                      type="button"
                      onClick={() => onJumpToLine(item.line)}
                      className="w-full px-2 py-1 rounded-[var(--radius-sm)] flex items-center justify-between gap-2 text-footnote font-mono-code hover:bg-[var(--bg-hover)] cursor-pointer text-left"
                    >
                      <span className="truncate" style={{ color: group.color }}>
                        {item.name}
                      </span>
                      <span className="text-micro text-[var(--text-muted)] shrink-0">
                        {item.detail ? `${item.detail} · ` : ""}L{item.line}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            ))}
        </div>
      )}
    </div>
  );
}

/* ======================== Data Table Preview (CSV / TSV / XLSX) ======================== */

interface DataTablePreviewProps {
  headers: string[];
  columnTypes?: string[];
  rows: string[][];
  totalRows: number;
  truncated?: boolean;
  delimiterLabel?: string;
  sheets?: XlsxSheetDto[];
  onCopyCell?: (value: string) => void;
}

const TABLE_PAGE_SIZE = 100;

export function DataTablePreview({
  headers: defaultHeaders,
  columnTypes: defaultTypes,
  rows: defaultRows,
  totalRows: defaultTotal,
  truncated: defaultTruncated,
  delimiterLabel,
  sheets,
  onCopyCell,
}: DataTablePreviewProps) {
  const { tr } = useI18n();
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);
  const [filter, setFilter] = useState("");
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortAsc, setSortAsc] = useState(true);
  const [page, setPage] = useState(0);

  const activeSheet = sheets && sheets[activeSheetIdx] ? sheets[activeSheetIdx] : null;
  const headers = activeSheet ? activeSheet.headers : defaultHeaders;
  const rows = activeSheet ? activeSheet.rows : defaultRows;
  const totalRows = activeSheet ? activeSheet.totalRows : defaultTotal;
  const truncated = activeSheet ? activeSheet.truncated : Boolean(defaultTruncated);
  const columnTypes = activeSheet ? undefined : defaultTypes;

  useEffect(() => {
    setPage(0);
    setSortCol(null);
  }, [activeSheetIdx, filter]);

  const filteredRows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const base = q
      ? rows.filter((r) => r.some((cell) => cell.toLowerCase().includes(q)))
      : rows;
    if (sortCol === null) return base;
    return [...base].sort((a, b) => {
      const av = a[sortCol] ?? "";
      const bv = b[sortCol] ?? "";
      const an = Number(av);
      const bn = Number(bv);
      const cmp =
        av !== "" && bv !== "" && !Number.isNaN(an) && !Number.isNaN(bn)
          ? an - bn
          : av.localeCompare(bv);
      return sortAsc ? cmp : -cmp;
    });
  }, [rows, filter, sortCol, sortAsc]);

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / TABLE_PAGE_SIZE));
  const pageRows = filteredRows.slice(page * TABLE_PAGE_SIZE, (page + 1) * TABLE_PAGE_SIZE);

  return (
    <div className="flex-1 flex flex-col min-h-0 min-w-0" style={{ backgroundColor: "var(--bg-canvas)" }}>
      {/* Sheet Tabs (XLSX) + Filter & Stats Bar */}
      <div
        className="px-3 py-2 border-b flex flex-wrap items-center justify-between gap-2 shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          <Table2 className="w-3.5 h-3.5 text-[var(--accent-cyan)] shrink-0" />
          {sheets && sheets.length > 0 && (
            <div className="flex items-center gap-1 overflow-x-auto">
              {sheets.map((s, idx) => (
                <button
                  key={`${s.name}-${idx}`}
                  type="button"
                  onClick={() => setActiveSheetIdx(idx)}
                  className="px-2 py-0.5 rounded-[var(--radius-sm)] border text-caption font-medium cursor-pointer shrink-0"
                  style={
                    idx === activeSheetIdx
                      ? {
                          backgroundColor: "var(--bg-selected)",
                          borderColor: "var(--border-default)",
                          color: "var(--text-primary)",
                        }
                      : {
                          backgroundColor: "transparent",
                          borderColor: "transparent",
                          color: "var(--text-muted)",
                        }
                  }
                >
                  {s.name}
                </button>
              ))}
            </div>
          )}
          <span className="text-caption font-mono-code tabular-nums text-[var(--text-muted)]">
            {tr(
              `${headers.length} 列 · ${filteredRows.length.toLocaleString()}${filter ? ` / ${totalRows.toLocaleString()}` : ""} 行`,
              `${headers.length} cols · ${filteredRows.length.toLocaleString()}${filter ? ` / ${totalRows.toLocaleString()}` : ""} rows`
            )}
            {truncated ? tr("（仅预览前 2,000 行）", " (first 2,000 rows)") : ""}
            {delimiterLabel ? tr(` · 分隔符: ${delimiterLabel}`, ` · Delimiter: ${delimiterLabel}`) : ""}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <div className="relative w-[190px]">
            <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder={tr("筛选表格内容...", "Filter table...")}
              className="rw-input w-full pl-6 pr-5 py-0.5 text-caption"
            />
            {filter && (
              <button
                type="button"
                onClick={() => setFilter("")}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
          {totalPages > 1 && (
            <div className="flex items-center gap-1 text-caption font-mono-code text-[var(--text-muted)]">
              <button
                type="button"
                disabled={page <= 0}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
                className="rw-btn p-1"
              >
                <ChevronLeft className="w-3 h-3" />
              </button>
              <span>
                {page + 1}/{totalPages}
              </span>
              <button
                type="button"
                disabled={page + 1 >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                className="rw-btn p-1"
              >
                <ChevronRight className="w-3 h-3" />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Scrollable Data Grid */}
      <div className="flex-1 min-h-0 overflow-auto rw-scroll selectable">
        <table className="w-full border-collapse text-footnote font-mono-code">
          <thead className="sticky top-0 z-10" style={{ backgroundColor: "var(--bg-elevated)" }}>
            <tr>
              <th
                className="px-2 py-1.5 border-b border-r text-right text-micro text-[var(--text-muted)] w-12"
                style={{ borderColor: "var(--border-subtle)" }}
              >
                #
              </th>
              {headers.map((h, ci) => {
                const isSorted = sortCol === ci;
                return (
                  <th
                    key={`${h}-${ci}`}
                    className="px-2.5 py-1.5 border-b border-r text-left whitespace-nowrap select-none"
                    style={{ borderColor: "var(--border-subtle)" }}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        if (isSorted) setSortAsc((v) => !v);
                        else {
                          setSortCol(ci);
                          setSortAsc(true);
                        }
                      }}
                      className="flex items-center gap-1.5 text-[var(--text-primary)] font-semibold hover:text-[var(--accent-primary)] cursor-pointer"
                    >
                      <span>{h || tr(`列${ci + 1}`, `Col ${ci + 1}`)}</span>
                      {columnTypes?.[ci] && (
                        <span className="text-micro font-normal px-1 rounded text-[var(--text-muted)]" style={{ backgroundColor: "var(--bg-inset)" }}>
                          {columnTypes[ci]}
                        </span>
                      )}
                      {isSorted && (sortAsc ? <ArrowUp className="w-3 h-3" /> : <ArrowDown className="w-3 h-3" />)}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {pageRows.map((row, ri) => (
              <tr
                key={ri}
                className="hover:bg-[var(--bg-hover)] transition-colors"
                style={{ backgroundColor: ri % 2 === 1 ? "var(--bg-inset)" : "transparent" }}
              >
                <td
                  className="px-2 py-1 border-b border-r text-right text-micro text-[var(--text-muted)] tabular-nums"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  {page * TABLE_PAGE_SIZE + ri + 1}
                </td>
                {headers.map((_, ci) => {
                  const val = row[ci] ?? "";
                  return (
                    <td
                      key={ci}
                      onClick={() => {
                        if (val) {
                          void navigator.clipboard?.writeText(val);
                          onCopyCell?.(val);
                        }
                      }}
                      title={val ? tr(`${val}（点击复制）`, `${val} (click to copy)`) : undefined}
                      className="px-2.5 py-1 border-b border-r whitespace-nowrap max-w-[320px] truncate text-[var(--text-secondary)] cursor-pointer"
                      style={{ borderColor: "var(--border-subtle)" }}
                    >
                      {val}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* ======================== Structured Tree Preview (JSON/JSONC/TOML/YAML/INI) ======================== */

interface StructuredTreePreviewProps {
  value: unknown;
  rootType: string;
  nodeCount: number;
  maxDepth: number;
  diagnostics: DocumentDiagnostic[];
  onJumpToLine: (line: number) => void;
  onCopyPath?: (path: string) => void;
}

export function StructuredTreePreview({
  value,
  rootType,
  nodeCount,
  maxDepth,
  diagnostics,
  onJumpToLine,
  onCopyPath,
}: StructuredTreePreviewProps) {
  const { tr } = useI18n();
  const [filter, setFilter] = useState("");
  const [expandAll, setExpandAll] = useState(true);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);

  const handleCopy = (path: string) => {
    void navigator.clipboard?.writeText(path);
    setCopiedPath(path);
    onCopyPath?.(path);
    window.setTimeout(() => setCopiedPath(null), 1200);
  };

  return (
    <div className="flex-1 flex flex-col min-h-0" style={{ backgroundColor: "var(--bg-canvas)" }}>
      <div
        className="px-3 py-2 border-b flex flex-wrap items-center justify-between gap-2 shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2 text-caption font-mono-code text-[var(--text-muted)]">
          <ListTree className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
          <span>
            {tr(`${rootType} · ${nodeCount} 节点 · 深度 ${maxDepth}`, `${rootType} · ${nodeCount} nodes · Depth ${maxDepth}`)}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={tr("过滤键名或值...", "Filter keys or values...")}
            className="rw-input py-0.5 px-2 text-caption w-[170px]"
          />
          <button
            type="button"
            onClick={() => setExpandAll((v) => !v)}
            className="rw-btn text-caption py-0.5 px-2"
          >
            {expandAll ? tr("折叠子项", "Collapse All") : tr("展开全部", "Expand All")}
          </button>
        </div>
      </div>

      {diagnostics.length > 0 && (
        <div className="mx-3 mt-2 rounded-[var(--radius-sm)] border p-2 text-footnote" style={{ backgroundColor: "var(--status-warn-soft)", borderColor: "var(--status-warn)", color: "var(--status-warn)" }}>
          {diagnostics.slice(0, 5).map((d, i) => (
            <button
              key={i}
              type="button"
              onClick={() => onJumpToLine(d.line)}
              className="block text-left font-mono-code hover:underline cursor-pointer"
            >
              L{d.line}:{d.col} {d.message}
            </button>
          ))}
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-auto rw-scroll p-3 font-mono-code text-footnote leading-[1.6] selectable">
        <TreeNodeRow
          label="$"
          path="$"
          value={value}
          depth={0}
          defaultOpen={true}
          expandAll={expandAll}
          filter={filter.trim().toLowerCase()}
          copiedPath={copiedPath}
          onCopyPath={handleCopy}
        />
      </div>
    </div>
  );
}

function TreeNodeRow({
  label,
  path,
  value,
  depth,
  defaultOpen,
  expandAll,
  filter,
  copiedPath,
  onCopyPath,
}: {
  label: string;
  path: string;
  value: unknown;
  depth: number;
  defaultOpen: boolean;
  expandAll: boolean;
  filter: string;
  copiedPath: string | null;
  onCopyPath: (path: string) => void;
}) {
  const { tr } = useI18n();
  const [open, setOpen] = useState(defaultOpen);

  useEffect(() => {
    if (depth > 0) setOpen(expandAll);
  }, [expandAll, depth]);

  const isObj = typeof value === "object" && value !== null;
  const isArr = Array.isArray(value);

  if (filter && !isObj) {
    const matches =
      label.toLowerCase().includes(filter) || String(value ?? "null").toLowerCase().includes(filter);
    if (!matches) return null;
  }

  if (!isObj) {
    const color =
      value === null
        ? "var(--syn-kw)"
        : typeof value === "boolean"
          ? "var(--syn-kw)"
          : typeof value === "number"
            ? "var(--syn-num)"
            : "var(--syn-str)";
    return (
      <div
        className="group flex items-center justify-between gap-2 py-0.5 px-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)]"
        style={{ paddingLeft: `${depth * 16 + 18}px` }}
      >
        <div className="min-w-0 truncate">
          <span style={{ color: "var(--syn-key)" }}>{label}</span>
          <span className="text-[var(--text-muted)]">: </span>
          <span style={{ color }}>{typeof value === "string" ? JSON.stringify(value) : String(value)}</span>
        </div>
        <button
          type="button"
          onClick={() => onCopyPath(path)}
          className="opacity-0 group-hover:opacity-100 text-micro text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer shrink-0 flex items-center gap-0.5"
          title={tr(`复制路径: ${path}`, `Copy path: ${path}`)}
        >
          {copiedPath === path ? <Check className="w-3 h-3 text-[var(--status-ok)]" /> : <Copy className="w-3 h-3" />}
        </button>
      </div>
    );
  }

  const entries = isArr
    ? value.map((v, i) => [String(i), v] as [string, unknown])
    : Object.entries(value as Record<string, unknown>);

  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center gap-1 py-0.5 px-1 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] cursor-pointer text-left"
        style={{ paddingLeft: `${depth * 16 + 4}px` }}
      >
        {open ? (
          <ChevronDown className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
        ) : (
          <ChevronRight className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
        )}
        <span style={{ color: "var(--syn-key)" }}>{label}</span>
        <span className="text-[var(--text-muted)] text-caption ml-1">
          {isArr ? `[${entries.length}]` : `{${entries.length}}`}
        </span>
      </button>
      {open &&
        entries.slice(0, 500).map(([k, v]) => {
          const childPath = isArr ? `${path}[${k}]` : /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? `${path}.${k}` : `${path}[${JSON.stringify(k)}]`;
          return (
            <TreeNodeRow
              key={childPath}
              label={k}
              path={childPath}
              value={v}
              depth={depth + 1}
              defaultOpen={depth < 1}
              expandAll={expandAll}
              filter={filter}
              copiedPath={copiedPath}
              onCopyPath={onCopyPath}
            />
          );
        })}
    </div>
  );
}

function MdCodeBlock({ lang, code }: { lang: string; code: string }) {
  const { tr } = useI18n();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  const tokenized = useMemo(() => tokenizeDocument(code, lang), [code, lang]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  return (
    <div
      className="my-3 rounded-[var(--radius-sm)] border overflow-hidden"
      style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--code-border)" }}
    >
      <div
        className="px-3 py-1 border-b flex items-center justify-between text-caption font-mono-code"
        style={{
          backgroundColor: "var(--code-header-bg)",
          borderColor: "var(--code-border)",
          color: "var(--code-muted)",
        }}
      >
        <span>{lang}</span>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(code).catch(() => undefined);
            setCopied(true);
            if (timerRef.current !== null) window.clearTimeout(timerRef.current);
            timerRef.current = window.setTimeout(() => setCopied(false), 1200);
          }}
          className="flex items-center gap-1 hover:text-[var(--code-text)] cursor-pointer"
        >
          {copied ? <Check className="w-3 h-3 text-[var(--status-ok)]" /> : <Copy className="w-3 h-3" />}
          <span>{copied ? tr("已复制", "Copied") : tr("复制", "Copy")}</span>
        </button>
      </div>
      <pre className="p-3 m-0 rw-scroll-x font-mono-code text-footnote leading-[1.6]" style={{ color: "var(--code-text)" }}>
        {tokenized.map((toks, li) => (
          <div key={li}>
            {toks.length === 0 ? "\u00A0" : toks.map((t, ti) => (
              <span key={ti} className={sanitizeTokenClass(t.cls)}>{t.text}</span>
            ))}
          </div>
        ))}
      </pre>
    </div>
  );
}

/* ======================== Upgraded Markdown Rich Preview ======================== */

export function MarkdownRichPreview({
  content,
  onJumpToLine,
}: {
  content: string;
  onJumpToLine?: (line: number) => void;
}) {
  const { tr } = useI18n();
  const bodyRef = useRef<HTMLDivElement>(null);

  const parsed = useMemo(() => {
    const lines = content.replace(/\r\n/g, "\n").split("\n");
    const toc: Array<{ level: number; text: string; line: number }> = [];
    const blocks: React.ReactNode[] = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      // Fenced code block with inner syntax highlighting
      const fence = line.match(/^```([\w+-]*)/);
      if (fence) {
        const fenceLang = fence[1] || "plaintext";
        const blockId = i;
        const codeLines: string[] = [];
        i += 1;
        while (i < lines.length && !lines[i].startsWith("```")) {
          codeLines.push(lines[i]);
          i += 1;
        }
        i += 1;
        const codeText = codeLines.join("\n");
        blocks.push(
          <MdCodeBlock key={`code-${blockId}`} lang={fenceLang} code={codeText} />
        );
        continue;
      }

      // Heading
      const heading = line.match(/^(#{1,6})\s+(.*)$/);
      if (heading) {
        const level = heading[1].length;
        const text = heading[2];
        const headingLine = i + 1;
        toc.push({ level, text, line: headingLine });
        const sizeCls =
          level === 1 ? "text-display mt-4 mb-2" : level === 2 ? "text-title mt-3.5 mb-1.5" : "text-body mt-3 mb-1";
        blocks.push(
          <div
            key={`h-${i}`}
            data-md-heading-line={headingLine}
            className={`font-semibold text-[var(--text-primary)] pb-1 ${level <= 2 ? "border-b" : ""} ${sizeCls}`}
            style={level <= 2 ? { borderColor: "var(--border-subtle)" } : undefined}
          >
            {renderInlineMd(text)}
          </div>
        );
        i += 1;
        continue;
      }

      // Horizontal rule
      if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
        blocks.push(<hr key={`hr-${i}`} className="my-4 border-0 border-t" style={{ borderColor: "var(--border-subtle)" }} />);
        i += 1;
        continue;
      }

      // GFM Table
      if (line.includes("|") && i + 1 < lines.length && /^\|?[\s:|-]+\|/.test(lines[i + 1])) {
        const splitRow = (r: string) =>
          r.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
        const headers = splitRow(line);
        i += 2;
        const rows: string[][] = [];
        while (i < lines.length && lines[i].includes("|") && lines[i].trim() !== "") {
          rows.push(splitRow(lines[i]));
          i += 1;
        }
        blocks.push(
          <div key={`tbl-${i}`} className="my-3 overflow-x-auto rounded-[var(--radius-sm)] border" style={{ borderColor: "var(--border-subtle)" }}>
            <table className="w-full border-collapse text-footnote">
              <thead style={{ backgroundColor: "var(--bg-elevated)" }}>
                <tr>
                  {headers.map((h, hi) => (
                    <th key={hi} className="px-3 py-1.5 text-left font-semibold border-b text-[var(--text-primary)]" style={{ borderColor: "var(--border-subtle)" }}>
                      {renderInlineMd(h)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, ri) => (
                  <tr key={ri} className="border-b last:border-b-0" style={{ borderColor: "var(--border-subtle)" }}>
                    {headers.map((_, ci) => (
                      <td key={ci} className="px-3 py-1.5 text-[var(--text-secondary)]">
                        {renderInlineMd(row[ci] ?? "")}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
        continue;
      }

      // Blockquote (inset card, zero border-left stripe)
      if (/^\s*>\s?/.test(line)) {
        const qLines: string[] = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          qLines.push(lines[i].replace(/^\s*>\s?/, ""));
          i += 1;
        }
        blocks.push(
          <div
            key={`q-${i}`}
            className="my-2.5 px-3.5 py-2.5 rounded-[var(--radius-sm)] border text-body-sm text-[var(--text-secondary)]"
            style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
          >
            {qLines.map((ql, qi) => (
              <div key={qi}>{renderInlineMd(ql)}</div>
            ))}
          </div>
        );
        continue;
      }

      // Task list / ordered / bullet list with nested indentation
      const listMatch = line.match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
      if (listMatch) {
        const indentSpaces = listMatch[1].replace(/\t/g, "  ").length;
        const padLeft = 10 + Math.min(4, Math.floor(indentSpaces / 2)) * 14;
        const marker = listMatch[2];
        const itemText = listMatch[3];
        const task = itemText.match(/^\[([ xX])\]\s+(.*)$/);
        if (task) {
          const checked = task[1].toLowerCase() === "x";
          blocks.push(
            <div key={`task-${i}`} className="flex items-start gap-2 my-1 text-body-sm text-[var(--text-secondary)]" style={{ paddingLeft: `${padLeft}px` }}>
              <input type="checkbox" checked={checked} readOnly className="mt-1 shrink-0" />
              <span className={checked ? "line-through opacity-70" : ""}>{renderInlineMd(task[2])}</span>
            </div>
          );
        } else if (/^\d+\.$/.test(marker)) {
          blocks.push(
            <div key={`ol-${i}`} className="flex items-start gap-2 my-0.5 text-body-sm text-[var(--text-secondary)] leading-[1.65]" style={{ paddingLeft: `${padLeft}px` }}>
              <span className="font-mono-code tabular-nums text-[var(--text-muted)] shrink-0 min-w-[1.25rem] text-right">{marker}</span>
              <span className="min-w-0 flex-1">{renderInlineMd(itemText)}</span>
            </div>
          );
        } else {
          blocks.push(
            <div key={`li-${i}`} className="flex items-start gap-2 my-0.5 text-body-sm text-[var(--text-secondary)] leading-[1.65]" style={{ paddingLeft: `${padLeft}px` }}>
              <span className="mt-2 w-1 h-1 rounded-full shrink-0" style={{ backgroundColor: "var(--text-muted)" }} />
              <span className="min-w-0 flex-1">{renderInlineMd(itemText)}</span>
            </div>
          );
        }
        i += 1;
        continue;
      }

      if (!line.trim()) {
        blocks.push(<div key={`sp-${i}`} className="h-2" />);
        i += 1;
        continue;
      }

      blocks.push(
        <p key={`p-${i}`} className="my-1 text-body-sm text-[var(--text-secondary)] leading-[1.7]">
          {renderInlineMd(line)}
        </p>
      );
      i += 1;
    }

    return { blocks, toc };
  }, [content]);

  const handleTocClick = (line: number) => {
    const target = bodyRef.current?.querySelector(`[data-md-heading-line="${line}"]`);
    if (target instanceof HTMLElement) {
      target.scrollIntoView({ block: "start", behavior: "smooth" });
    }
    onJumpToLine?.(line);
  };

  return (
    <div className="flex-1 flex min-h-0 overflow-hidden" style={{ backgroundColor: "var(--bg-canvas)" }}>
      <div ref={bodyRef} className="flex-1 min-h-0 overflow-y-auto rw-scroll px-6 py-5 selectable">
        <div className="max-w-[780px] mx-auto">{parsed.blocks}</div>
      </div>
      {parsed.toc.length >= 2 && (
        <aside
          className="hidden xl:flex w-[196px] shrink-0 border-l flex-col min-h-0 overflow-y-auto rw-scroll p-3 space-y-1"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <div className="text-caption font-semibold text-[var(--text-muted)] mb-1">{tr("文档目录", "Table of Contents")}</div>
          {parsed.toc.map((item, idx) => (
            <button
              key={idx}
              type="button"
              onClick={() => handleTocClick(item.line)}
              className="text-left text-footnote text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] rounded-[var(--radius-xs)] py-0.5 px-1.5 truncate cursor-pointer"
              style={{ paddingLeft: `${(item.level - 1) * 10 + 6}px` }}
              title={tr(`第 ${item.line} 行`, `Line ${item.line}`)}
            >
              {item.text}
            </button>
          ))}
        </aside>
      )}
    </div>
  );
}

function renderInlineMd(text: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  const regex =
    /(!\[([^\]]*)\]\(([^)]+)\))|(`[^`]+`)|(\*\*[^*]+\*\*)|(~~[^~]+~~)|(\[([^\]]+)\]\(([^)]+)\))|((?<!\*)\*([^*\n]+)\*(?!\*))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let idx = 0;
  while ((m = regex.exec(text)) !== null) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    if (m[1]) {
      const alt = m[2];
      const src = m[3].trim();
      if (/^(https?:\/\/|data:image\/)/i.test(src)) {
        parts.push(
          <img
            key={idx++}
            src={src}
            alt={alt}
            loading="lazy"
            className="inline-block max-w-full rounded-[var(--radius-sm)] border my-1.5"
            style={{ borderColor: "var(--border-subtle)" }}
          />
        );
      } else {
        parts.push(
          <span
            key={idx++}
            className="inline-flex items-center px-1.5 py-0.5 rounded-[var(--radius-xs)] text-caption font-mono-code"
            style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-muted)" }}
            title={src}
          >
            {alt || src}
          </span>
        );
      }
    } else if (m[4]) {
      parts.push(
        <code
          key={idx++}
          className="font-mono-code px-1 py-0.5 rounded-[var(--radius-xs)] text-[0.9em]"
          style={{ backgroundColor: "var(--inline-code-bg)", color: "var(--inline-code-fg)" }}
        >
          {m[4].slice(1, -1)}
        </code>
      );
    } else if (m[5]) {
      parts.push(<strong key={idx++} className="font-semibold text-[var(--text-primary)]">{m[5].slice(2, -2)}</strong>);
    } else if (m[6]) {
      parts.push(<span key={idx++} className="line-through opacity-75">{m[6].slice(2, -2)}</span>);
    } else if (m[7]) {
      const label = m[8];
      const href = m[9].trim();
      if (/^https?:\/\//i.test(href)) {
        parts.push(
          <a key={idx++} href={href} target="_blank" rel="noreferrer" className="underline" style={{ color: "var(--accent-primary)" }}>
            {label}
          </a>
        );
      } else {
        parts.push(
          <span
            key={idx++}
            className="inline-flex items-center px-1 py-0 rounded-[var(--radius-xs)] underline decoration-dotted"
            style={{ color: "var(--accent-cyan)", backgroundColor: "var(--bg-inset)" }}
            title={href}
          >
            {label}
          </span>
        );
      }
    } else if (m[10]) {
      // Strictly NO italics per DESIGN.md — emphasize with medium weight & primary ink
      parts.push(<span key={idx++} className="font-medium text-[var(--text-primary)]">{m[11]}</span>);
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/* ======================== HTML Sandboxed Live Preview ======================== */

export function HtmlLivePreview({ content }: { content: string }) {
  const { tr } = useI18n();
  return (
    <div className="flex-1 flex flex-col min-h-0" style={{ backgroundColor: "var(--bg-canvas)" }}>
      <div
        className="px-3 py-1.5 border-b flex items-center justify-between text-caption shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)", color: "var(--text-muted)" }}
      >
        <span>{tr("HTML 沙盒实时预览（已禁用脚本执行以保障安全）", "Sandboxed HTML Live Preview (scripts disabled for security)")}</span>
      </div>
      <iframe
        title="HTML Preview"
        sandbox=""
        srcDoc={content}
        className="flex-1 w-full border-0 bg-white"
      />
    </div>
  );
}

/* ======================== Image & SVG Zoom Preview ======================== */

export function ImageZoomPreview({
  src,
  alt,
  fileSize,
  width,
  height,
}: {
  src: string;
  alt: string;
  fileSize?: number;
  width?: number | null;
  height?: number | null;
}) {
  const { tr } = useI18n();
  const [zoom, setZoom] = useState(1);

  useEffect(() => {
    setZoom(1);
  }, [src]);

  return (
    <div className="flex-1 flex flex-col min-h-0" style={{ backgroundColor: "var(--bg-canvas)" }}>
      <div
        className="px-3 py-1.5 border-b flex items-center justify-between gap-2 text-caption shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="font-mono-code text-[var(--text-muted)] flex items-center gap-2">
          <span className="truncate max-w-[240px]">{alt}</span>
          {width && height && <span>{width} × {height} px</span>}
          {typeof fileSize === "number" && <span>{formatBytes(fileSize)}</span>}
        </div>
        <div className="flex items-center gap-1">
          <button type="button" onClick={() => setZoom((z) => Math.max(0.2, Number((z - 0.2).toFixed(1))))} className="rw-btn p-1" title={tr("缩小", "Zoom out")}>
            <Minus className="w-3 h-3" />
          </button>
          <span className="font-mono-code text-caption w-11 text-center text-[var(--text-secondary)]">
            {Math.round(zoom * 100)}%
          </span>
          <button type="button" onClick={() => setZoom((z) => Math.min(5, Number((z + 0.2).toFixed(1))))} className="rw-btn p-1" title={tr("放大", "Zoom in")}>
            <Plus className="w-3 h-3" />
          </button>
          <button type="button" onClick={() => setZoom(1)} className="rw-btn text-caption py-0.5 px-2">
            100%
          </button>
        </div>
      </div>
      <div
        className="flex-1 min-h-0 overflow-auto rw-scroll flex items-center justify-center p-6"
        style={{
          backgroundImage:
            "repeating-conic-gradient(var(--bg-inset) 0% 25%, transparent 0% 50%)",
          backgroundSize: "16px 16px",
        }}
        onWheel={(e) => {
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            setZoom((z) =>
              Math.max(0.2, Math.min(5, Number((z + (e.deltaY < 0 ? 0.15 : -0.15)).toFixed(2))))
            );
          }
        }}
      >
        <img
          src={src}
          alt={alt}
          className="max-w-none transition-transform"
          style={{ transform: `scale(${zoom})`, transformOrigin: "center" }}
        />
      </div>
    </div>
  );
}

/* ======================== PDF Preview ======================== */

export function PdfPreview({ base64, fileSize }: { base64: string; fileSize: number }) {
  const { tr } = useI18n();
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [decodeError, setDecodeError] = useState<string | null>(null);

  useEffect(() => {
    let url: string | null = null;
    try {
      setDecodeError(null);
      const raw = atob(base64);
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
      const blob = new Blob([bytes], { type: "application/pdf" });
      url = URL.createObjectURL(blob);
      setBlobUrl(url);
    } catch (err) {
      setBlobUrl(null);
      setDecodeError(err instanceof Error ? err.message : tr("PDF 数据解码失败", "Failed to decode PDF data"));
    }
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [base64, tr]);

  return (
    <div className="flex-1 flex flex-col min-h-0" style={{ backgroundColor: "var(--bg-canvas)" }}>
      <div
        className="px-3 py-1.5 border-b text-caption font-mono-code text-[var(--text-muted)] shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        {tr("PDF 文档预览", "PDF Preview")} · {formatBytes(fileSize)}
      </div>
      {decodeError ? (
        <div className="flex-1 flex items-center justify-center p-6 text-footnote text-[var(--status-err)]">
          {tr("无法预览该 PDF：", "Unable to preview PDF: ")}{decodeError}
        </div>
      ) : blobUrl ? (
        <iframe title="PDF Preview" src={blobUrl} className="flex-1 w-full border-0" />
      ) : (
        <div className="flex-1 flex items-center justify-center text-footnote text-[var(--text-muted)]">
          <Loader2 className="w-4 h-4 animate-spin mr-2" />
          {tr("正在加载 PDF...", "Loading PDF...")}
        </div>
      )}
    </div>
  );
}

/* ======================== DOCX Document Preview ======================== */

export function DocxPreview({ blocks, fileSize }: { blocks: DocxBlockDto[]; fileSize: number }) {
  const { tr } = useI18n();
  return (
    <div className="flex-1 flex flex-col min-h-0" style={{ backgroundColor: "var(--bg-canvas)" }}>
      <div
        className="px-3 py-1.5 border-b flex items-center gap-2 text-caption font-mono-code text-[var(--text-muted)] shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <FileText className="w-3.5 h-3.5 text-[var(--accent-violet)]" />
        {tr(`DOCX 文档预览 · ${blocks.length} 块`, `DOCX Preview · ${blocks.length} blocks`)} · {formatBytes(fileSize)}
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto rw-scroll px-6 py-5 selectable">
        <div className="max-w-[780px] mx-auto space-y-2.5">
          {blocks.length === 0 ? (
            <div className="text-footnote text-[var(--text-muted)] text-center py-8">{tr("文档正文为空", "Document is empty")}</div>
          ) : (
            blocks.map((b, i) => {
              if (b.blockType === "heading") {
                const lvl = b.level ?? 1;
                return (
                  <div
                    key={i}
                    className={`font-semibold text-[var(--text-primary)] ${lvl === 1 ? "text-display pt-2" : lvl === 2 ? "text-title pt-2" : "text-body pt-1"}`}
                  >
                    {b.text}
                  </div>
                );
              }
              if (b.blockType === "table" && b.rows) {
                return (
                  <div key={i} className="overflow-x-auto rounded-[var(--radius-sm)] border my-2" style={{ borderColor: "var(--border-subtle)" }}>
                    <table className="w-full border-collapse text-footnote">
                      <tbody>
                        {b.rows.map((row, ri) => (
                          <tr key={ri} className="border-b last:border-b-0" style={{ borderColor: "var(--border-subtle)", backgroundColor: ri === 0 ? "var(--bg-elevated)" : "transparent" }}>
                            {row.map((cell, ci) => (
                              <td key={ci} className={`px-3 py-1.5 border-r last:border-r-0 ${ri === 0 ? "font-semibold text-[var(--text-primary)]" : "text-[var(--text-secondary)]"}`} style={{ borderColor: "var(--border-subtle)" }}>
                                {cell}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                );
              }
              return (
                <p key={i} className="m-0 text-body-sm text-[var(--text-secondary)] leading-[1.7]">
                  {b.text}
                </p>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}

/* ======================== Archive (ZIP / JAR / WHL / APK) Preview ======================== */

export function ArchivePreview({
  entries,
  totalEntries,
  totalUncompressed,
  fileSize,
}: {
  entries: ArchiveEntryDto[];
  totalEntries: number;
  totalUncompressed: number;
  fileSize: number;
}) {
  const { tr } = useI18n();
  const [filter, setFilter] = useState("");
  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((e) => e.name.toLowerCase().includes(q));
  }, [entries, filter]);

  return (
    <div className="flex-1 flex flex-col min-h-0" style={{ backgroundColor: "var(--bg-canvas)" }}>
      <div
        className="px-3 py-2 border-b flex flex-wrap items-center justify-between gap-2 shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2 text-caption font-mono-code text-[var(--text-muted)]">
          <Archive className="w-3.5 h-3.5 text-[var(--accent-orange)]" />
          <span>
            {tr(
              `${totalEntries} 项 · 压缩 ${formatBytes(fileSize)} / 解压 ${formatBytes(totalUncompressed)}`,
              `${totalEntries} items · Compressed ${formatBytes(fileSize)} / Uncompressed ${formatBytes(totalUncompressed)}`
            )}
          </span>
        </div>
        <input
          type="text"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder={tr("搜索包内文件...", "Search archive entries...")}
          className="rw-input py-0.5 px-2 text-caption w-[190px]"
        />
      </div>
      <div className="flex-1 min-h-0 overflow-auto rw-scroll selectable">
        <table className="w-full border-collapse text-footnote font-mono-code">
          <thead className="sticky top-0" style={{ backgroundColor: "var(--bg-elevated)" }}>
            <tr>
              <th className="px-3 py-1.5 border-b text-left text-[var(--text-primary)]" style={{ borderColor: "var(--border-subtle)" }}>{tr("路径", "Path")}</th>
              <th className="px-3 py-1.5 border-b text-right text-[var(--text-muted)] w-28" style={{ borderColor: "var(--border-subtle)" }}>{tr("压缩大小", "Compressed")}</th>
              <th className="px-3 py-1.5 border-b text-right text-[var(--text-muted)] w-28" style={{ borderColor: "var(--border-subtle)" }}>{tr("原始大小", "Uncompressed")}</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((e, i) => (
              <tr key={`${e.name}-${i}`} className="hover:bg-[var(--bg-hover)] border-b" style={{ borderColor: "var(--border-subtle)" }}>
                <td className="px-3 py-1 text-[var(--text-secondary)] truncate max-w-[460px]">{e.name}</td>
                <td className="px-3 py-1 text-right text-[var(--text-muted)] tabular-nums">{e.isDir ? "-" : formatBytes(e.compressedSize)}</td>
                <td className="px-3 py-1 text-right text-[var(--text-muted)] tabular-nums">{e.isDir ? "-" : formatBytes(e.uncompressedSize)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* ======================== Windowed Binary Hex Inspector ======================== */

export function HexInspectorView({
  windowData,
  loading,
  error,
  magicLabel,
  onChangeOffset,
}: {
  windowData: HexWindowDto | null;
  loading: boolean;
  error: string | null;
  magicLabel?: string;
  onChangeOffset: (offset: number) => void;
}) {
  const { tr } = useI18n();
  const [jumpHex, setJumpHex] = useState("0");

  useEffect(() => {
    if (windowData) setJumpHex(`0x${windowData.offset.toString(16).toUpperCase()}`);
  }, [windowData?.offset]);

  const rows = useMemo(() => {
    if (!windowData) return [];
    const list: Array<{ off: number; hex: string; ascii: string }> = [];
    const b = windowData.bytes;
    for (let i = 0; i < b.length; i += 16) {
      const slice = b.slice(i, i + 16);
      const hexParts: string[] = [];
      let ascii = "";
      for (let j = 0; j < 16; j += 1) {
        if (j < slice.length) {
          const byte = slice[j];
          hexParts.push(byte.toString(16).padStart(2, "0").toUpperCase());
          ascii += byte >= 32 && byte <= 126 ? String.fromCharCode(byte) : ".";
        } else {
          hexParts.push("  ");
        }
        if (j === 7) hexParts.push("");
      }
      list.push({ off: windowData.offset + i, hex: hexParts.join(" "), ascii });
    }
    return list;
  }, [windowData]);

  const commitJump = () => {
    const parsed = Number.parseInt(jumpHex.trim(), jumpHex.trim().toLowerCase().startsWith("0x") ? 16 : 10);
    if (!Number.isNaN(parsed) && parsed >= 0) {
      onChangeOffset(Math.floor(parsed / 16) * 16);
    }
  };

  return (
    <div className="flex-1 flex flex-col min-h-0" style={{ backgroundColor: "var(--code-bg)" }}>
      <div
        className="px-3 py-1.5 border-b flex flex-wrap items-center justify-between gap-2 text-caption font-mono-code shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2 text-[var(--text-muted)]">
          <span>{tr("Hex 检视器", "Hex Inspector")}</span>
          {magicLabel && <span className="text-[var(--accent-cyan)]">{magicLabel}</span>}
          {windowData && <span>{formatBytes(windowData.fileSize)}</span>}
        </div>
        {windowData && (
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={jumpHex}
              onChange={(e) => setJumpHex(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !isImeComposing(e)) commitJump(); }}
              onBlur={commitJump}
              className="rw-input w-[92px] py-0.5 px-1.5 text-caption"
              aria-label={tr("跳转到十六进制偏移", "Jump to hex offset")}
            />
            <button
              type="button"
              disabled={windowData.offset <= 0 || loading}
              onClick={() => onChangeOffset(Math.max(0, windowData.offset - 4096))}
              className="rw-btn p-1"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={windowData.offset + windowData.length >= windowData.fileSize || loading}
              onClick={() => onChangeOffset(windowData.offset + 4096)}
              className="rw-btn p-1"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>

      <div className="flex-1 min-h-0 overflow-auto rw-scroll p-3 font-mono-code text-footnote leading-[1.6] selectable" style={{ color: "var(--code-text)" }}>
        {loading && !windowData ? (
          <div className="flex items-center gap-2 text-[var(--syn-comment)]">
            <Loader2 className="w-4 h-4 animate-spin" />
            {tr("正在读取二进制窗口...", "Loading binary window...")}
          </div>
        ) : error ? (
          <div className="text-[var(--status-err)]">{error}</div>
        ) : (
          rows.map((r) => (
            <div key={r.off} className="flex gap-4 whitespace-pre">
              <span style={{ color: "var(--syn-comment)" }}>{r.off.toString(16).padStart(8, "0").toUpperCase()}</span>
              <span style={{ color: "var(--syn-key)" }}>{r.hex}</span>
              <span style={{ color: "var(--syn-str)" }}>{r.ascii}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
