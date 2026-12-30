import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Check, Copy, GitCompareArrows, Loader2, TerminalSquare, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  DbConnectionProfileDto,
  DbObjectSummaryDto,
  DbSchemaTreeDto,
  DbTableStructureDto,
} from "@/types/riffwave";
import { buildSchemaDiffSql, diffTableStructures } from "./sqlUtils";

interface SchemaCompareModalProps {
  open: boolean;
  connection: DbConnectionProfileDto;
  schemaTree: DbSchemaTreeDto | null;
  onOpenQueryWithSql: (sql: string, title?: string) => void;
  onClose: () => void;
  onNotify: (kind: "success" | "info" | "warn" | "error", title: string, detail?: string) => void;
}

export function SchemaCompareModal({
  open,
  connection,
  schemaTree,
  onOpenQueryWithSql,
  onClose,
  onNotify,
}: SchemaCompareModalProps) {
  const { tr } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);

  const tables = useMemo<DbObjectSummaryDto[]>(() => {
    const out: DbObjectSummaryDto[] = [];
    if (!schemaTree) return out;
    for (const db of schemaTree.databases) {
      for (const sc of db.schemas) {
        out.push(...sc.tables);
      }
    }
    return out;
  }, [schemaTree]);

  const keyOf = (o: DbObjectSummaryDto) => `${o.database ?? ""}:${o.schema ?? ""}:${o.name}`;

  const [srcKey, setSrcKey] = useState("");
  const [dstKey, setDstKey] = useState("");
  const [comparing, setComparing] = useState(false);
  const [srcSt, setSrcSt] = useState<DbTableStructureDto | null>(null);
  const [dstSt, setDstSt] = useState<DbTableStructureDto | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open) {
      setSrcSt(null);
      setDstSt(null);
      if (tables.length >= 1) setSrcKey((v) => v || keyOf(tables[0]));
      if (tables.length >= 2) setDstKey((v) => v || keyOf(tables[1]));
      if (!dlg.open) dlg.showModal();
    } else if (dlg.open) {
      dlg.close();
    }
  }, [open, tables]);

  const runCompare = async () => {
    const sObj = tables.find((t) => keyOf(t) === srcKey);
    const dObj = tables.find((t) => keyOf(t) === dstKey);
    if (!sObj || !dObj) {
      onNotify("warn", tr("请选择源表和目标表", "Please select source and target tables"));
      return;
    }
    setComparing(true);
    try {
      const [s, d] = await Promise.all([
        riffwaveApi.dbDescribeTable(connection.id, sObj.name, {
          database: sObj.database ?? connection.database ?? null,
          schema: sObj.schema ?? null,
        }),
        riffwaveApi.dbDescribeTable(connection.id, dObj.name, {
          database: dObj.database ?? connection.database ?? null,
          schema: dObj.schema ?? null,
        }),
      ]);
      setSrcSt(s);
      setDstSt(d);
    } catch (err) {
      onNotify("error", tr("对比结构失败", "Schema comparison failed"), err instanceof Error ? err.message : String(err));
    } finally {
      setComparing(false);
    }
  };

  const diff = useMemo(() => (srcSt && dstSt ? diffTableStructures(srcSt, dstSt) : null), [dstSt, srcSt]);
  const syncSql = useMemo(
    () => (diff && dstSt ? buildSchemaDiffSql(connection.engine, dstSt.schema, dstSt.table, diff) : []),
    [connection.engine, diff, dstSt]
  );

  return (
    <dialog
      ref={dialogRef}
      onCancel={(e) => { e.preventDefault(); onClose(); }}
      onClick={(e) => { if (e.target === dialogRef.current) onClose(); }}
      className="rw-dialog w-[780px] max-w-[95vw] max-h-[86vh] p-0 rounded-[var(--radius-lg)] border overflow-hidden"
      style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-default)", color: "var(--text-primary)" }}
    >
      <div className="px-5 py-3 border-b flex items-center justify-between" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}>
        <div className="flex items-center gap-2">
          <GitCompareArrows className="w-4 h-4 text-[var(--accent-primary)]" />
          <span className="text-body-sm font-semibold">{tr("结构对比与同步脚本", "Schema Compare & Sync Script")}</span>
        </div>
        <button type="button" onClick={onClose} className="rw-btn rw-btn-ghost p-1" aria-label={tr("关闭", "Close")}><X className="w-4 h-4" /></button>
      </div>

      <div className="p-5 space-y-4 overflow-y-auto rw-scroll max-h-[68vh]">
        <div className="flex items-end gap-2 flex-wrap">
          <label className="flex-1 min-w-[200px] space-y-1">
            <span className="text-caption text-[var(--text-muted)] block">{tr("源表（基准）", "Source Table (Baseline)")}</span>
            <select value={srcKey} onChange={(e) => setSrcKey(e.target.value)} className="rw-input w-full py-1.5 px-2 font-mono-code text-caption">
              {tables.map((t) => (
                <option key={keyOf(t)} value={keyOf(t)}>{t.schema ? `${t.schema}.${t.name}` : t.name}</option>
              ))}
            </select>
          </label>
          <ArrowRight className="w-4 h-4 mb-2 text-[var(--text-muted)] shrink-0" />
          <label className="flex-1 min-w-[200px] space-y-1">
            <span className="text-caption text-[var(--text-muted)] block">{tr("目标表（待同步）", "Target Table (To Sync)")}</span>
            <select value={dstKey} onChange={(e) => setDstKey(e.target.value)} className="rw-input w-full py-1.5 px-2 font-mono-code text-caption">
              {tables.map((t) => (
                <option key={keyOf(t)} value={keyOf(t)}>{t.schema ? `${t.schema}.${t.name}` : t.name}</option>
              ))}
            </select>
          </label>
          <button type="button" disabled={comparing || !srcKey || !dstKey} onClick={() => void runCompare()} className="rw-btn rw-btn-primary py-1.5 px-4 text-caption">
            {comparing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {tr("开始对比", "Compare")}
          </button>
        </div>

        {diff && (
          <div className="space-y-3">
            <div className="grid grid-cols-3 gap-2 text-caption font-mono-code">
              <div className="rounded-[var(--radius-sm)] border p-2.5" style={{ backgroundColor: "var(--status-ok-soft)", borderColor: "var(--status-ok)" }}>
                {tr(
                  `新增: ${diff.addedColumns.length} 列 / ${diff.addedIndexes.length} 索引 / ${diff.addedFks.length} 外键`,
                  `Added: ${diff.addedColumns.length} cols / ${diff.addedIndexes.length} idx / ${diff.addedFks.length} FK`
                )}
              </div>
              <div className="rounded-[var(--radius-sm)] border p-2.5" style={{ backgroundColor: "var(--accent-primary-soft)", borderColor: "var(--accent-primary)" }}>
                {tr(`变更: ${diff.modifiedColumns.length} 列`, `Changed: ${diff.modifiedColumns.length} cols`)}
              </div>
              <div className="rounded-[var(--radius-sm)] border p-2.5" style={{ backgroundColor: "var(--status-err-soft)", borderColor: "var(--status-err)" }}>
                {tr(
                  `删除: ${diff.removedColumns.length} 列 / ${diff.removedIndexes.length} 索引 / ${diff.removedFks.length} 外键`,
                  `Removed: ${diff.removedColumns.length} cols / ${diff.removedIndexes.length} idx / ${diff.removedFks.length} FK`
                )}
              </div>
            </div>

            {syncSql.length === 0 ? (
              <div className="py-6 text-center text-footnote text-[var(--status-ok)]">
                {tr("两张表结构完全一致，无需同步。", "Both table schemas are identical. No sync needed.")}
              </div>
            ) : (
              <pre
                className="m-0 p-3 rounded-[var(--radius-sm)] border font-mono-code text-caption whitespace-pre-wrap selectable max-h-[260px] overflow-auto"
                style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--code-border)", color: "var(--code-text)" }}
              >
                {syncSql.join("\n")}
              </pre>
            )}
          </div>
        )}
      </div>

      <div className="px-5 py-3 border-t flex items-center justify-end gap-2" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}>
        {syncSql.length > 0 && (
          <>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard.writeText(syncSql.join("\n"));
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1400);
              }}
              className="rw-btn py-1.5 px-3 text-caption"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-[var(--status-ok)]" /> : <Copy className="w-3.5 h-3.5" />}
              {tr("复制脚本", "Copy Script")}
            </button>
            <button
              type="button"
              onClick={() => {
                onOpenQueryWithSql(syncSql.join("\n"), tr(`同步 ${dstSt?.table ?? ""}`, `Sync ${dstSt?.table ?? ""}`));
                onClose();
              }}
              className="rw-btn rw-btn-primary py-1.5 px-3 text-caption"
            >
              <TerminalSquare className="w-3.5 h-3.5" />
              {tr("在查询台打开", "Open in Console")}
            </button>
          </>
        )}
        <button type="button" onClick={onClose} className="rw-btn py-1.5 px-3 text-caption">{tr("关闭", "Close")}</button>
      </div>
    </dialog>
  );
}
