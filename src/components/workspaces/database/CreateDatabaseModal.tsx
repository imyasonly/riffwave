import { useEffect, useMemo, useRef, useState } from "react";
import { Database, Loader2, Play, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { riffwaveApi } from "@/lib/riffwave-api";
import type { DbConnectionProfileDto } from "@/types/riffwave";
import { buildCreateDatabaseSql } from "./sqlUtils";

interface CreateDatabaseModalProps {
  open: boolean;
  connection: DbConnectionProfileDto;
  onClose: () => void;
  onCreated: (name: string) => void;
  onNotify: (kind: "success" | "info" | "warn" | "error", title: string, detail?: string) => void;
}

export function CreateDatabaseModal({
  open,
  connection,
  onClose,
  onCreated,
  onNotify,
}: CreateDatabaseModalProps) {
  const { tr } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState("");
  const [charset, setCharset] = useState("utf8mb4");
  const [collation, setCollation] = useState("utf8mb4_unicode_ci");
  const [encoding, setEncoding] = useState("UTF8");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open) {
      setName("");
      if (!dlg.open) dlg.showModal();
    } else if (dlg.open) {
      dlg.close();
    }
  }, [open]);

  const ddl = useMemo(
    () => buildCreateDatabaseSql(connection.engine, name, { charset, collation, encoding }),
    [charset, collation, connection.engine, encoding, name]
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !ddl) return;
    setBusy(true);
    try {
      await riffwaveApi.dbExecuteQuery(connection.id, ddl, { maxRows: 1 });
      onNotify("success", tr(`已创建数据库：${name.trim()}`, `Database created: ${name.trim()}`));
      onCreated(name.trim());
      onClose();
    } catch (err) {
      onNotify("error", tr("创建数据库失败", "Failed to create database"), err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      onCancel={(e) => { e.preventDefault(); if (!busy) onClose(); }}
      onClick={(e) => { if (e.target === dialogRef.current && !busy) onClose(); }}
      className="rw-dialog w-[460px] max-w-[92vw] p-0 rounded-[var(--radius-lg)] border overflow-hidden"
      style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-default)", color: "var(--text-primary)" }}
    >
      <div className="px-4 py-3 border-b flex items-center justify-between" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}>
        <div className="flex items-center gap-2">
          <Database className="w-4 h-4 text-[var(--accent-primary)]" />
          <span className="text-body-sm font-semibold">{tr("新建数据库", "New Database")}</span>
        </div>
        <button type="button" disabled={busy} onClick={onClose} className="rw-btn rw-btn-ghost p-1" aria-label={tr("关闭", "Close")}><X className="w-4 h-4" /></button>
      </div>

      <form onSubmit={(e) => void handleSubmit(e)} className="p-4 space-y-3">
        <label className="block space-y-1">
          <span className="text-caption font-medium text-[var(--text-secondary)]">{tr("数据库名称", "Database Name")}</span>
          <input
            autoFocus
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={tr("例如：analytics_prod", "e.g., analytics_prod")}
            className="rw-input w-full py-1.5 px-2.5 font-mono-code text-footnote"
          />
        </label>

        {(connection.engine === "mysql" || connection.engine === "mariadb") && (
          <div className="grid grid-cols-2 gap-2.5">
            <label className="block space-y-1">
              <span className="text-caption text-[var(--text-muted)]">{tr("字符集", "Charset")}</span>
              <select
                value={charset}
                onChange={(e) => {
                  const next = e.target.value;
                  setCharset(next);
                  if (next === "utf8mb4") setCollation("utf8mb4_unicode_ci");
                  else if (next === "utf8") setCollation("utf8_general_ci");
                  else setCollation("latin1_swedish_ci");
                }}
                className="rw-input w-full py-1.5 px-2 font-mono-code text-caption"
              >
                <option value="utf8mb4">utf8mb4</option>
                <option value="utf8">utf8</option>
                <option value="latin1">latin1</option>
              </select>
            </label>
            <label className="block space-y-1">
              <span className="text-caption text-[var(--text-muted)]">{tr("排序规则", "Collation")}</span>
              <select value={collation} onChange={(e) => setCollation(e.target.value)} className="rw-input w-full py-1.5 px-2 font-mono-code text-caption">
                {charset === "utf8mb4" && (
                  <>
                    <option value="utf8mb4_unicode_ci">utf8mb4_unicode_ci</option>
                    <option value="utf8mb4_general_ci">utf8mb4_general_ci</option>
                    <option value="utf8mb4_0900_ai_ci">utf8mb4_0900_ai_ci</option>
                    <option value="utf8mb4_bin">utf8mb4_bin</option>
                  </>
                )}
                {charset === "utf8" && (
                  <>
                    <option value="utf8_general_ci">utf8_general_ci</option>
                    <option value="utf8_unicode_ci">utf8_unicode_ci</option>
                    <option value="utf8_bin">utf8_bin</option>
                  </>
                )}
                {charset === "latin1" && (
                  <>
                    <option value="latin1_swedish_ci">latin1_swedish_ci</option>
                    <option value="latin1_general_ci">latin1_general_ci</option>
                    <option value="latin1_bin">latin1_bin</option>
                  </>
                )}
              </select>
            </label>
          </div>
        )}

        {connection.engine === "postgres" && (
          <label className="block space-y-1">
            <span className="text-caption text-[var(--text-muted)]">{tr("编码 (Encoding)", "Encoding")}</span>
            <select value={encoding} onChange={(e) => setEncoding(e.target.value)} className="rw-input w-full py-1.5 px-2 font-mono-code text-caption">
              <option value="UTF8">UTF8</option>
              <option value="SQL_ASCII">SQL_ASCII</option>
            </select>
          </label>
        )}

        <pre
          className="m-0 p-2.5 rounded-[var(--radius-sm)] border font-mono-code text-caption whitespace-pre-wrap selectable"
          style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--code-border)", color: "var(--code-text)" }}
        >
          {ddl || tr("-- 请输入数据库名称", "-- Enter database name")}
        </pre>

        <div className="flex items-center justify-end gap-2 pt-2 border-t" style={{ borderColor: "var(--border-subtle)" }}>
          <button type="button" disabled={busy} onClick={onClose} className="rw-btn py-1.5 px-3 text-footnote">{tr("取消", "Cancel")}</button>
          <button type="submit" disabled={busy || !ddl} className="rw-btn rw-btn-primary py-1.5 px-4 text-footnote">
            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
            {tr("创建数据库", "Create Database")}
          </button>
        </div>
      </form>
    </dialog>
  );
}
