import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, Download, Loader2, Search, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  DbConnectionProfileDto,
  DbObjectSummaryDto,
  DbSchemaTreeDto,
} from "@/types/riffwave";
import {
  buildBatchInsertSql,
  buildDropTableSql,
  downloadTextFile,
  escapeSqlString,
  formatQualifiedTable,
} from "./sqlUtils";

interface SqlDumpModalProps {
  open: boolean;
  connection: DbConnectionProfileDto;
  schemaTree: DbSchemaTreeDto | null;
  initialDatabase?: string | null;
  initialTables?: DbObjectSummaryDto[];
  onClose: () => void;
  onNotify: (kind: "success" | "info" | "warn" | "error", title: string, detail?: string) => void;
}

export function SqlDumpModal({
  open,
  connection,
  schemaTree,
  initialDatabase,
  initialTables,
  onClose,
  onNotify,
}: SqlDumpModalProps) {
  const { tr } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);

  const databaseNames = useMemo<string[]>(() => {
    if (!schemaTree) return [];
    return schemaTree.databases.map((d) => d.name);
  }, [schemaTree]);

  const allTables = useMemo<DbObjectSummaryDto[]>(() => {
    const out: DbObjectSummaryDto[] = [];
    if (!schemaTree) return out;
    for (const db of schemaTree.databases) {
      for (const sc of db.schemas) {
        for (const tbl of sc.tables) {
          out.push(tbl.database ? tbl : { ...tbl, database: db.name });
        }
      }
    }
    return out;
  }, [schemaTree]);

  const [dbFilter, setDbFilter] = useState<string>("");
  const [tableSearch, setTableSearch] = useState<string>("");
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [includeData, setIncludeData] = useState(true);
  const [includeDrop, setIncludeDrop] = useState(true);
  const [batchSize, setBatchSize] = useState(100);
  const [maxRowsPerTable, setMaxRowsPerTable] = useState(5000);
  const [running, setRunning] = useState(false);
  const [progressText, setProgressText] = useState("");
  const [previewSql, setPreviewSql] = useState("");
  const [copied, setCopied] = useState(false);

  const objKey = (t: DbObjectSummaryDto) => `${t.database ?? ""}:${t.schema ?? ""}:${t.name}`;

  const visibleTables = useMemo(() => {
    const q = tableSearch.trim().toLowerCase();
    return allTables.filter((t) => {
      if (dbFilter && (t.database ?? "") !== dbFilter) return false;
      if (q && !t.name.toLowerCase().includes(q) && !(t.comment ?? "").toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [allTables, dbFilter, tableSearch]);

  const prevOpenRef = useRef(false);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open && !prevOpenRef.current) {
      setPreviewSql("");
      setProgressText("");
      setTableSearch("");

      // Determine target database scope
      let targetDb = "";
      if (initialTables && initialTables.length > 0) {
        const dbs = new Set(initialTables.map((t) => t.database ?? "").filter(Boolean));
        targetDb = dbs.size === 1 ? Array.from(dbs)[0] : (initialDatabase ?? "");
        setSelectedKeys(new Set(initialTables.map(objKey)));
      } else if (initialDatabase && databaseNames.includes(initialDatabase)) {
        targetDb = initialDatabase;
        const dbTables = allTables.filter((t) => (t.database ?? "") === initialDatabase);
        setSelectedKeys(new Set(dbTables.map(objKey)));
      } else if (connection.database && databaseNames.includes(connection.database)) {
        targetDb = connection.database;
        const dbTables = allTables.filter((t) => (t.database ?? "") === connection.database);
        setSelectedKeys(new Set(dbTables.map(objKey)));
      } else if (databaseNames.length === 1) {
        targetDb = databaseNames[0];
        setSelectedKeys(new Set(allTables.map(objKey)));
      } else {
        // Multi-database connection with no specific target: default to first loaded database instead of dumping all databases
        const firstLoaded = schemaTree?.databases.find((d) =>
          d.schemas.some((s) => s.tables.length > 0)
        );
        if (firstLoaded) {
          targetDb = firstLoaded.name;
          const dbTables = allTables.filter((t) => (t.database ?? "") === firstLoaded.name);
          setSelectedKeys(new Set(dbTables.map(objKey)));
        } else {
          targetDb = "";
          setSelectedKeys(new Set());
        }
      }
      setDbFilter(targetDb);

      if (!dlg.open) dlg.showModal();
    } else if (!open && dlg.open) {
      dlg.close();
    }
    prevOpenRef.current = open;
  }, [allTables, connection.database, databaseNames, initialDatabase, initialTables, open, schemaTree]);

  // If the target database was lazily loaded AFTER modal opened, auto-select its tables once they arrive
  const initialDbAutoSelectedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!open) {
      initialDbAutoSelectedRef.current = null;
      return;
    }
    if (
      initialDatabase &&
      (!initialTables || initialTables.length === 0) &&
      dbFilter === initialDatabase &&
      selectedKeys.size === 0 &&
      initialDbAutoSelectedRef.current !== initialDatabase
    ) {
      const dbTables = allTables.filter((t) => (t.database ?? "") === initialDatabase);
      if (dbTables.length > 0) {
        initialDbAutoSelectedRef.current = initialDatabase;
        setSelectedKeys(new Set(dbTables.map(objKey)));
      }
    }
  }, [allTables, dbFilter, initialDatabase, initialTables, open, selectedKeys.size]);

  const dumpFileName = useMemo(() => {
    const targets = allTables.filter((t) => selectedKeys.has(objKey(t)));
    if (targets.length === 1) {
      const only = targets[0];
      return `${only.database ? `${only.database}_` : ""}${only.name}-dump.sql`;
    }
    if (dbFilter) return `${dbFilter}-dump.sql`;
    return `${connection.name}-dump.sql`;
  }, [allTables, connection.name, dbFilter, selectedKeys]);

  const handleGenerate = async () => {
    const targets = allTables.filter((t) => selectedKeys.has(objKey(t)));
    if (targets.length === 0) {
      onNotify("warn", tr("请至少选择一张表", "Please select at least one table"));
      return;
    }
    setRunning(true);
    const scopeLabel =
      targets.length === 1
        ? `${targets[0].database ? `${targets[0].database}.` : ""}${targets[0].name}`
        : dbFilter || tr("多库", "Multi-DB");
    const chunks: string[] = [
      `-- RiffWave SQL Dump`,
      `-- Connection: ${connection.name} (${connection.engine})`,
      `-- Scope: ${scopeLabel} (${targets.length} tables)`,
      `-- Mode: ${includeData ? "Structure + Data" : "Structure Only"}`,
      `-- Generated at: ${new Date().toISOString()}`,
      "",
    ];
    try {
      for (let i = 0; i < targets.length; i++) {
        const tbl = targets[i];
        setProgressText(tr(`正在导出 ${i + 1}/${targets.length}: ${tbl.name}`, `Exporting ${i + 1}/${targets.length}: ${tbl.name}`));
        const st = await riffwaveApi.dbDescribeTable(connection.id, tbl.name, {
          database: tbl.database ?? connection.database ?? null,
          schema: tbl.schema ?? null,
        });
        chunks.push(`-- ----------------------------`);
        chunks.push(`-- Table structure for ${tbl.database ? `${tbl.database}.` : ""}${tbl.name}`);
        chunks.push(`-- ----------------------------`);
        if (includeDrop) {
          const fq = formatQualifiedTable(connection.engine, tbl.schema, tbl.name);
          const mssqlObj = escapeSqlString(
            tbl.schema?.trim() ? `${tbl.schema.trim()}.${tbl.name}` : tbl.name,
            connection.engine
          );
          chunks.push(
            connection.engine === "mssql"
              ? `IF OBJECT_ID('${mssqlObj}', 'U') IS NOT NULL ${buildDropTableSql(connection.engine, tbl.schema, tbl.name)}`
              : `DROP TABLE IF EXISTS ${fq};`
          );
        }
        if (st.ddl) {
          chunks.push(st.ddl.trim().endsWith(";") ? st.ddl.trim() : `${st.ddl.trim()};`);
        }
        chunks.push("");

        if (includeData) {
          const data = await riffwaveApi.dbFetchTableData(connection.id, {
            database: tbl.database ?? connection.database ?? null,
            schema: tbl.schema ?? null,
            table: tbl.name,
            limit: maxRowsPerTable,
            offset: 0,
          });
          if (data.rows.length > 0) {
            chunks.push(`-- Records of ${tbl.name} (${data.rows.length}${data.truncated ? "+" : ""})`);
            const colNames = data.columns.map((c) => c.name);
            for (let off = 0; off < data.rows.length; off += batchSize) {
              const slice = data.rows.slice(off, off + batchSize);
              chunks.push(buildBatchInsertSql(connection.engine, tbl.schema, tbl.name, colNames, slice));
            }
            chunks.push("");
          }
        }
      }
      const sql = chunks.join("\n");
      setPreviewSql(sql);
      setProgressText(
        tr(
          `已完成，共导出 ${targets.length} 张表 (${(sql.length / 1024).toFixed(1)} KB)`,
          `Completed: exported ${targets.length} tables (${(sql.length / 1024).toFixed(1)} KB)`
        )
      );
      onNotify("success", tr(`转储 SQL 完成（${targets.length} 张表）`, `SQL dump complete (${targets.length} tables)`));
    } catch (err) {
      onNotify("error", tr("转储 SQL 失败", "SQL dump failed"), err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      onCancel={(e) => {
        e.preventDefault();
        if (!running) onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current && !running) onClose();
      }}
      className="rw-dialog w-[780px] max-w-[95vw] max-h-[86vh] p-0 rounded-[var(--radius-lg)] border overflow-hidden"
      style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-default)", color: "var(--text-primary)" }}
    >
      <div className="px-5 py-3 border-b flex items-center justify-between" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}>
        <div className="flex items-center gap-2 min-w-0">
          <Download className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
          <span className="text-body-sm font-semibold shrink-0">{tr("转储 SQL 文件 (Dump SQL)", "Dump SQL File")}</span>
          <span className="text-caption font-mono-code text-[var(--text-muted)] truncate">
            {connection.name}{dbFilter ? ` · ${dbFilter}` : ""}
          </span>
        </div>
        <button type="button" disabled={running} onClick={onClose} className="rw-btn rw-btn-ghost p-1" aria-label={tr("关闭", "Close")}>
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="p-5 space-y-4 overflow-y-auto rw-scroll max-h-[68vh]">
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-caption">
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={includeData} onChange={(e) => setIncludeData(e.target.checked)} />
            {tr("包含数据 (INSERT)", "Include Data (INSERT)")}
          </label>
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={includeDrop} onChange={(e) => setIncludeDrop(e.target.checked)} />
            {tr("添加 DROP IF EXISTS", "Include DROP IF EXISTS")}
          </label>
          <label className="flex items-center gap-1.5">
            <span className="text-[var(--text-muted)]">{tr("每批行数", "Batch Size")}</span>
            <select value={batchSize} onChange={(e) => setBatchSize(Number(e.target.value))} className="rw-input py-0.5 px-1.5 font-mono-code">
              <option value={50}>50</option>
              <option value={100}>100</option>
              <option value={500}>500</option>
            </select>
          </label>
          <label className="flex items-center gap-1.5">
            <span className="text-[var(--text-muted)]">{tr("单表上限", "Max Rows")}</span>
            <select value={maxRowsPerTable} onChange={(e) => setMaxRowsPerTable(Number(e.target.value))} className="rw-input py-0.5 px-1.5 font-mono-code">
              <option value={500}>500</option>
              <option value={2000}>2000</option>
              <option value={5000}>5000</option>
              <option value={20000}>20000</option>
            </select>
          </label>
        </div>

        <section className="rounded-[var(--radius-md)] border overflow-hidden" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}>
          <div className="px-3 py-1.5 border-b flex items-center justify-between gap-2 flex-wrap text-caption" style={{ borderColor: "var(--border-subtle)" }}>
            <div className="flex items-center gap-2 flex-wrap">
              <span>{tr(`已选 ${selectedKeys.size} 张表（当前视图 ${visibleTables.length}）`, `Selected ${selectedKeys.size} (showing ${visibleTables.length})`)}</span>
              {databaseNames.length > 1 && (
                <select
                  value={dbFilter}
                  onChange={(e) => setDbFilter(e.target.value)}
                  className="rw-input py-0.5 px-1.5 text-caption font-mono-code"
                  aria-label={tr("按数据库筛选", "Filter by database")}
                >
                  <option value="">{tr("全部数据库", "All Databases")}</option>
                  {databaseNames.map((db) => (
                    <option key={db} value={db}>{db}</option>
                  ))}
                </select>
              )}
              <div className="relative">
                <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={tableSearch}
                  onChange={(e) => setTableSearch(e.target.value)}
                  placeholder={tr("筛选表名...", "Filter tables...")}
                  className="rw-input py-0.5 pl-6 pr-2 text-caption w-[140px]"
                />
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  setSelectedKeys((prev) => {
                    const next = new Set(prev);
                    for (const t of visibleTables) next.add(objKey(t));
                    return next;
                  })
                }
                className="text-[var(--accent-primary)] cursor-pointer"
              >
                {tr("全选当前", "Select Visible")}
              </button>
              <button
                type="button"
                onClick={() => setSelectedKeys(new Set())}
                className="text-[var(--text-muted)] cursor-pointer"
              >
                {tr("清空", "Clear")}
              </button>
            </div>
          </div>
          <div className="max-h-[180px] overflow-y-auto rw-scroll p-2 grid grid-cols-2 sm:grid-cols-3 gap-1">
            {visibleTables.length === 0 ? (
              <div className="col-span-full py-4 text-center text-caption text-[var(--text-muted)]">
                {tr("当前筛选范围内暂无已加载的数据表", "No loaded tables in current filter")}
              </div>
            ) : (
              visibleTables.map((t) => {
                const k = objKey(t);
                const label = !dbFilter && t.database ? `${t.database}.${t.name}` : t.name;
                return (
                  <label key={k} title={label} className="flex items-center gap-1.5 px-2 py-1 rounded hover:bg-[var(--bg-hover)] text-caption font-mono-code cursor-pointer truncate">
                    <input
                      type="checkbox"
                      checked={selectedKeys.has(k)}
                      onChange={(e) =>
                        setSelectedKeys((prev) => {
                          const next = new Set(prev);
                          if (e.target.checked) next.add(k);
                          else next.delete(k);
                          return next;
                        })
                      }
                    />
                    <span className="truncate">{label}</span>
                  </label>
                );
              })
            )}
          </div>
        </section>

        {progressText && (
          <div className="text-caption font-mono-code text-[var(--accent-cyan)]">{progressText}</div>
        )}

        {previewSql && (
          <pre
            className="m-0 p-3 rounded-[var(--radius-sm)] border font-mono-code text-micro max-h-[220px] overflow-auto rw-scroll selectable"
            style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--code-border)", color: "var(--code-text)" }}
          >
            {previewSql.slice(0, 12000)}{previewSql.length > 12000 ? tr("\n\n-- ...(预览已截断，下载文件包含完整内容)", "\n\n-- ...(Preview truncated; download file for full content)") : ""}
          </pre>
        )}
      </div>

      <div className="px-5 py-3 border-t flex items-center justify-between gap-2" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}>
        <div className="flex items-center gap-2">
          {previewSql && (
            <>
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(previewSql);
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1400);
                }}
                className="rw-btn py-1.5 px-2.5 text-caption"
              >
                {copied ? <Check className="w-3.5 h-3.5 text-[var(--status-ok)]" /> : <Copy className="w-3.5 h-3.5" />}
                {tr("复制 SQL", "Copy SQL")}
              </button>
              <button
                type="button"
                onClick={() => downloadTextFile(dumpFileName, previewSql, "application/sql;charset=utf-8")}
                className="rw-btn py-1.5 px-2.5 text-caption"
              >
                <Download className="w-3.5 h-3.5" />
                {tr("下载 .sql", "Download .sql")}
              </button>
            </>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button type="button" disabled={running} onClick={onClose} className="rw-btn py-1.5 px-3 text-footnote">{tr("关闭", "Close")}</button>
          <button type="button" disabled={running || selectedKeys.size === 0} onClick={() => void handleGenerate()} className="rw-btn rw-btn-primary py-1.5 px-4 text-footnote">
            {running && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {tr("生成转储 SQL", "Generate SQL Dump")}
          </button>
        </div>
      </div>
    </dialog>
  );
}
