import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, Download, Loader2, X } from "lucide-react";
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
  initialTables?: DbObjectSummaryDto[];
  onClose: () => void;
  onNotify: (kind: "success" | "info" | "warn" | "error", title: string, detail?: string) => void;
}

export function SqlDumpModal({
  open,
  connection,
  schemaTree,
  initialTables,
  onClose,
  onNotify,
}: SqlDumpModalProps) {
  const { tr } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);

  const allTables = useMemo<DbObjectSummaryDto[]>(() => {
    const out: DbObjectSummaryDto[] = [];
    if (!schemaTree) return out;
    for (const db of schemaTree.databases) {
      for (const sc of db.schemas) {
        out.push(...sc.tables);
      }
    }
    return out;
  }, [schemaTree]);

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

  const prevOpenRef = useRef(false);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open && !prevOpenRef.current) {
      setPreviewSql("");
      setProgressText("");
      if (initialTables && initialTables.length > 0) {
        setSelectedKeys(new Set(initialTables.map(objKey)));
      } else {
        setSelectedKeys(new Set(allTables.map(objKey)));
      }
      if (!dlg.open) dlg.showModal();
    } else if (!open && dlg.open) {
      dlg.close();
    }
    prevOpenRef.current = open;
  }, [allTables, initialTables, open]);

  const handleGenerate = async () => {
    const targets = allTables.filter((t) => selectedKeys.has(objKey(t)));
    if (targets.length === 0) {
      onNotify("warn", tr("请至少选择一张表", "Please select at least one table"));
      return;
    }
    setRunning(true);
    const chunks: string[] = [
      `-- RiffWave SQL Dump`,
      `-- Connection: ${connection.name} (${connection.engine})`,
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
        chunks.push(`-- Table structure for ${tbl.name}`);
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
        <div className="flex items-center gap-2">
          <Download className="w-4 h-4 text-[var(--accent-primary)]" />
          <span className="text-body-sm font-semibold">{tr("转储 SQL 文件 (Dump SQL)", "Dump SQL File")}</span>
          <span className="text-caption font-mono-code text-[var(--text-muted)]">{connection.name}</span>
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
          <div className="px-3 py-1.5 border-b flex items-center justify-between text-caption" style={{ borderColor: "var(--border-subtle)" }}>
            <span>{tr(`选择导出表 (${selectedKeys.size}/${allTables.length})`, `Select Tables (${selectedKeys.size}/${allTables.length})`)}</span>
            <div className="flex items-center gap-2">
              <button type="button" onClick={() => setSelectedKeys(new Set(allTables.map(objKey)))} className="text-[var(--accent-primary)] cursor-pointer">{tr("全选", "Select All")}</button>
              <button type="button" onClick={() => setSelectedKeys(new Set())} className="text-[var(--text-muted)] cursor-pointer">{tr("清空", "Clear")}</button>
            </div>
          </div>
          <div className="max-h-[160px] overflow-y-auto rw-scroll p-2 grid grid-cols-2 sm:grid-cols-3 gap-1">
            {allTables.map((t) => {
              const k = objKey(t);
              return (
                <label key={k} className="flex items-center gap-1.5 px-2 py-1 rounded hover:bg-[var(--bg-hover)] text-caption font-mono-code cursor-pointer truncate">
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
                  <span className="truncate">{t.name}</span>
                </label>
              );
            })}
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
                onClick={() => downloadTextFile(`${connection.name}-dump.sql`, previewSql, "application/sql;charset=utf-8")}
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
