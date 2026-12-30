import { useEffect, useMemo, useRef, useState } from "react";
import { Database, Loader2, Play, X } from "lucide-react";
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
      onNotify("success", `已创建数据库：${name.trim()}`);
      onCreated(name.trim());
      onClose();
    } catch (err) {
      onNotify("error", "创建数据库失败", err instanceof Error ? err.message : String(err));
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
          <span className="text-body-sm font-semibold">新建数据库</span>
        </div>
        <button type="button" onClick={onClose} className="rw-btn rw-btn-ghost p-1"><X className="w-4 h-4" /></button>
      </div>

      <form onSubmit={(e) => void handleSubmit(e)} className="p-4 space-y-3">
        <label className="block space-y-1">
          <span className="text-caption font-medium text-[var(--text-secondary)]">数据库名称</span>
          <input
            autoFocus
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="例如：analytics_prod"
            className="rw-input w-full py-1.5 px-2.5 font-mono-code text-footnote"
          />
        </label>

        {(connection.engine === "mysql" || connection.engine === "mariadb") && (
          <div className="grid grid-cols-2 gap-2.5">
            <label className="block space-y-1">
              <span className="text-caption text-[var(--text-muted)]">字符集</span>
              <select value={charset} onChange={(e) => setCharset(e.target.value)} className="rw-input w-full py-1.5 px-2 font-mono-code text-caption">
                <option value="utf8mb4">utf8mb4</option>
                <option value="utf8">utf8</option>
                <option value="latin1">latin1</option>
              </select>
            </label>
            <label className="block space-y-1">
              <span className="text-caption text-[var(--text-muted)]">排序规则</span>
              <select value={collation} onChange={(e) => setCollation(e.target.value)} className="rw-input w-full py-1.5 px-2 font-mono-code text-caption">
                <option value="utf8mb4_unicode_ci">utf8mb4_unicode_ci</option>
                <option value="utf8mb4_general_ci">utf8mb4_general_ci</option>
                <option value="utf8mb4_0900_ai_ci">utf8mb4_0900_ai_ci</option>
                <option value="utf8mb4_bin">utf8mb4_bin</option>
              </select>
            </label>
          </div>
        )}

        {connection.engine === "postgres" && (
          <label className="block space-y-1">
            <span className="text-caption text-[var(--text-muted)]">编码 (Encoding)</span>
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
          {ddl || "-- 请输入数据库名称"}
        </pre>

        <div className="flex items-center justify-end gap-2 pt-2 border-t" style={{ borderColor: "var(--border-subtle)" }}>
          <button type="button" disabled={busy} onClick={onClose} className="rw-btn py-1.5 px-3 text-footnote">取消</button>
          <button type="submit" disabled={busy || !ddl} className="rw-btn rw-btn-primary py-1.5 px-4 text-footnote">
            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
            创建数据库
          </button>
        </div>
      </form>
    </dialog>
  );
}
