import { useMemo, useState } from "react";
import { useI18n } from "@/lib/i18n";
import {
  Copy,
  Database,
  Download,
  Eye,
  GitFork,
  LayoutGrid,
  List,
  Plus,
  Search,
  Table2,
  Trash2,
  Wrench,
} from "lucide-react";
import type {
  DbConnectionProfileDto,
  DbObjectSummaryDto,
  DbSchemaTreeDto,
} from "@/types/riffwave";
import { formatDbBytes } from "./engineMeta";
import { formatCompactCount } from "./sqlUtils";

interface DbObjectsGridViewProps {
  connection: DbConnectionProfileDto;
  schemaTree: DbSchemaTreeDto | null;
  databaseFilter?: string | null;
  onOpenTable: (obj: DbObjectSummaryDto) => void;
  onDesignTable: (obj: DbObjectSummaryDto) => void;
  onDuplicateTable: (obj: DbObjectSummaryDto) => void;
  onDumpSql: (scope?: { database?: string; tables?: DbObjectSummaryDto[] }) => void;
  onTableAction: (obj: DbObjectSummaryDto, action: "truncate" | "drop") => void;
  onCreateTable: (databaseName?: string) => void;
  onOpenEr: (databaseName?: string) => void;
}

export function DbObjectsGridView({
  connection,
  schemaTree,
  databaseFilter,
  onOpenTable,
  onDesignTable,
  onDuplicateTable,
  onDumpSql,
  onTableAction,
  onCreateTable,
  onOpenEr,
}: DbObjectsGridViewProps) {
  const { tr } = useI18n();
  const [viewMode, setViewMode] = useState<"list" | "card">("list");
  const [search, setSearch] = useState("");
  const [kindFilter, setKindFilter] = useState<"all" | "table" | "view">("all");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const objects = useMemo(() => {
    const out: DbObjectSummaryDto[] = [];
    if (!schemaTree) return out;
    for (const db of schemaTree.databases) {
      if (databaseFilter && db.name !== databaseFilter) continue;
      for (const sc of db.schemas) {
        out.push(...sc.tables, ...sc.views);
      }
    }
    return out;
  }, [databaseFilter, schemaTree]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return objects.filter((o) => {
      if (kindFilter === "table" && o.objectType !== "table" && o.objectType !== "collection") return false;
      if (kindFilter === "view" && o.objectType !== "view") return false;
      if (
        q &&
        !o.name.toLowerCase().includes(q) &&
        !(o.schema ?? "").toLowerCase().includes(q) &&
        !(o.comment ?? "").toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [kindFilter, objects, search]);

  const selectedObj = useMemo(
    () => filtered.find((o) => `${o.database}:${o.schema}:${o.name}` === selectedKey) ?? null,
    [filtered, selectedKey]
  );

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* Navicat Object Action Bar */}
      <div
        className="px-3.5 py-2 border-b flex items-center justify-between gap-2 flex-wrap shrink-0"
        style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            disabled={!selectedObj}
            onClick={() => selectedObj && onOpenTable(selectedObj)}
            className="rw-btn rw-btn-primary py-1 px-2.5 text-caption"
          >
            <Table2 className="w-3.5 h-3.5" />
            {tr("打开表", "Open Table")}
          </button>
          <button
            type="button"
            disabled={!selectedObj || connection.readOnly || selectedObj.objectType !== "table"}
            onClick={() => selectedObj && onDesignTable(selectedObj)}
            className="rw-btn py-1 px-2.5 text-caption"
          >
            <Wrench className="w-3.5 h-3.5" />
            {tr("设计表", "Design Table")}
          </button>
          {!connection.readOnly && (
            <button type="button" onClick={() => onCreateTable(databaseFilter ?? undefined)} className="rw-btn py-1 px-2.5 text-caption">
              <Plus className="w-3.5 h-3.5" />
              {tr("新建表", "New Table")}
            </button>
          )}
          <button
            type="button"
            disabled={!selectedObj || connection.readOnly || selectedObj.objectType !== "table"}
            onClick={() => selectedObj && onDuplicateTable(selectedObj)}
            className="rw-btn py-1 px-2 text-caption"
          >
            <Copy className="w-3 h-3" />
            {tr("复制表", "Duplicate")}
          </button>
          <button
            type="button"
            onClick={() =>
              onDumpSql({
                database: selectedObj?.database ?? databaseFilter ?? undefined,
                tables: selectedObj ? [selectedObj] : undefined,
              })
            }
            className="rw-btn py-1 px-2 text-caption"
          >
            <Download className="w-3 h-3" />
            {tr("转储 SQL", "Dump SQL")}
          </button>
          <button type="button" onClick={() => onOpenEr(databaseFilter ?? undefined)} className="rw-btn py-1 px-2 text-caption">
            <GitFork className="w-3 h-3" />
            {tr("ER 模型", "ER Diagram")}
          </button>
          {!connection.readOnly && selectedObj && selectedObj.objectType === "table" && (
            <>
              <button
                type="button"
                onClick={() => onTableAction(selectedObj, "truncate")}
                className="rw-btn py-1 px-2 text-caption text-[var(--status-warn)]"
              >
                {tr("清空", "Truncate")}
              </button>
              <button
                type="button"
                onClick={() => onTableAction(selectedObj, "drop")}
                className="rw-btn rw-btn-danger py-1 px-2 text-caption"
              >
                <Trash2 className="w-3 h-3" />
                {tr("删除", "Drop")}
              </button>
            </>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <div className="inline-flex items-center p-0.5 rounded-[var(--radius-xs)] border" style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}>
            {(["all", "table", "view"] as const).map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => setKindFilter(k)}
                className="px-2 py-0.5 rounded-[var(--radius-xs)] text-micro cursor-pointer"
                style={{
                  backgroundColor: kindFilter === k ? "var(--bg-selected)" : "transparent",
                  color: kindFilter === k ? "var(--text-primary)" : "var(--text-muted)",
                  fontWeight: kindFilter === k ? 600 : 500,
                }}
              >
                {k === "all" ? tr("全部", "All") : k === "table" ? tr("表", "Tables") : tr("视图", "Views")}
              </button>
            ))}
          </div>

          <div className="relative">
            <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={tr("过滤对象...", "Filter objects...")}
              className="rw-input py-1 pl-6 pr-2 text-caption w-[140px]"
            />
          </div>

          <button
            type="button"
            onClick={() => setViewMode("list")}
            className="rw-btn rw-btn-ghost p-1"
            style={viewMode === "list" ? { color: "var(--accent-primary)" } : undefined}
            title={tr("列表视图", "List View")}
          >
            <List className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setViewMode("card")}
            className="rw-btn rw-btn-ghost p-1"
            style={viewMode === "card" ? { color: "var(--accent-primary)" } : undefined}
            title={tr("卡片视图", "Card View")}
          >
            <LayoutGrid className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Objects Body */}
      <div className="flex-1 min-h-0 overflow-auto rw-scroll p-3">
        {filtered.length === 0 ? (
          <div className="py-16 text-center space-y-2 text-footnote text-[var(--text-muted)]">
            <Database className="w-7 h-7 mx-auto opacity-60" />
            <div>
              {objects.length === 0
                ? tr("当前数据库暂无表或视图（可在左侧展开数据库加载）", "No tables or views in this database (expand a database in the sidebar to load)")
                : tr("无匹配对象", "No matching objects")}
            </div>
          </div>
        ) : viewMode === "card" ? (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5 gap-2.5">
            {filtered.map((o) => {
              const k = `${o.database}:${o.schema}:${o.name}`;
              const active = k === selectedKey;
              return (
                <button
                  key={k}
                  type="button"
                  onClick={() => setSelectedKey(k)}
                  onDoubleClick={() => onOpenTable(o)}
                  className="rounded-[var(--radius-md)] border p-3 text-left space-y-1.5 hover:bg-[var(--bg-hover)] cursor-pointer transition-colors"
                  style={{
                    backgroundColor: active ? "var(--bg-selected)" : "var(--bg-elevated)",
                    borderColor: active ? "var(--accent-primary)" : "var(--border-subtle)",
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    {o.objectType === "view" ? (
                      <Eye className="w-4 h-4 text-[var(--accent-violet)] shrink-0" />
                    ) : (
                      <Table2 className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
                    )}
                    <span className="text-micro font-mono-code tabular-nums text-[var(--text-muted)]">
                      {typeof o.rowEstimate === "number"
                        ? tr(`${formatCompactCount(o.rowEstimate)} 行`, `${formatCompactCount(o.rowEstimate)} rows`)
                        : o.objectType}
                    </span>
                  </div>
                  <div className="font-mono-code text-caption font-semibold text-[var(--text-primary)] truncate" title={o.name}>
                    {o.name}
                  </div>
                  {o.comment && (
                    <div className="text-micro text-[var(--text-secondary)] truncate" title={o.comment}>
                      {o.comment}
                    </div>
                  )}
                  <div className="text-micro font-mono-code text-[var(--text-muted)] truncate flex items-center justify-between">
                    <span>{o.schema || o.database || "default"}</span>
                    {o.sizeBytes ? <span>{formatDbBytes(o.sizeBytes)}</span> : null}
                  </div>
                </button>
              );
            })}
          </div>
        ) : (
          <table className="w-full border-collapse text-left text-caption">
            <thead>
              <tr className="border-b text-[var(--text-muted)] sticky top-0" style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}>
                <th className="py-2 px-3">{tr("名称", "Name")}</th>
                <th className="py-2 px-3">{tr("注释", "Comment")}</th>
                <th className="py-2 px-3 w-[90px]">{tr("类型", "Type")}</th>
                <th className="py-2 px-3 w-[150px]">{tr("数据库 / Schema", "Database / Schema")}</th>
                <th className="py-2 px-3 w-[100px] text-right">{tr("估算行数", "Est. Rows")}</th>
                <th className="py-2 px-3 w-[100px] text-right">{tr("数据大小", "Data Size")}</th>
                <th className="py-2 px-3 w-[130px] text-right">{tr("操作", "Actions")}</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((o) => {
                const k = `${o.database}:${o.schema}:${o.name}`;
                const active = k === selectedKey;
                return (
                  <tr
                    key={k}
                    onClick={() => setSelectedKey(k)}
                    onDoubleClick={() => onOpenTable(o)}
                    className="border-b last:border-b-0 hover:bg-[var(--bg-hover)] cursor-pointer"
                    style={{
                      borderColor: "var(--border-subtle)",
                      backgroundColor: active ? "var(--bg-selected)" : undefined,
                    }}
                  >
                    <td className="py-1.5 px-3 font-mono-code font-medium text-[var(--text-primary)]">
                      <span className="inline-flex items-center gap-2">
                        {o.objectType === "view" ? (
                          <Eye className="w-3.5 h-3.5 text-[var(--accent-violet)] shrink-0" />
                        ) : (
                          <Table2 className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
                        )}
                        {o.name}
                      </span>
                    </td>
                    <td className="py-1.5 px-3 text-[var(--text-secondary)] max-w-[260px] truncate" title={o.comment || undefined}>
                      {o.comment || <span className="text-[var(--text-muted)]">—</span>}
                    </td>
                    <td className="py-1.5 px-3 text-[var(--text-muted)] uppercase text-micro font-mono-code">{o.objectType}</td>
                    <td className="py-1.5 px-3 font-mono-code text-[var(--text-secondary)]">
                      {[o.database, o.schema].filter(Boolean).join(".") || "—"}
                    </td>
                    <td className="py-1.5 px-3 text-right font-mono-code tabular-nums text-[var(--text-muted)]">
                      {typeof o.rowEstimate === "number" ? o.rowEstimate.toLocaleString() : "—"}
                    </td>
                    <td className="py-1.5 px-3 text-right font-mono-code tabular-nums text-[var(--text-muted)]">
                      {o.sizeBytes ? formatDbBytes(o.sizeBytes) : "—"}
                    </td>
                    <td className="py-1.5 px-3 text-right whitespace-nowrap">
                      <button type="button" onClick={(e) => { e.stopPropagation(); onOpenTable(o); }} className="px-1.5 py-0.5 rounded hover:bg-[var(--bg-active)] text-[var(--accent-primary)] cursor-pointer">
                        {tr("打开", "Open")}
                      </button>
                      {!connection.readOnly && o.objectType === "table" && (
                        <button type="button" onClick={(e) => { e.stopPropagation(); onDesignTable(o); }} className="px-1.5 py-0.5 rounded hover:bg-[var(--bg-active)] text-[var(--text-secondary)] cursor-pointer">
                          {tr("设计", "Design")}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Footer Summary */}
      <div
        className="px-3.5 py-1.5 border-t flex items-center justify-between text-micro font-mono-code text-[var(--text-muted)] shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <span>
          {tr(
            `共 ${filtered.length} 个对象${databaseFilter ? ` · ${databaseFilter}` : ""}`,
            `${filtered.length} objects${databaseFilter ? ` · ${databaseFilter}` : ""}`
          )}
        </span>
        <span>{tr("双击任意表或视图打开数据网格", "Double-click any table or view to open data grid")}</span>
      </div>
    </div>
  );
}
