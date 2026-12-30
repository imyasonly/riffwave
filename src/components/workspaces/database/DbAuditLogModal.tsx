import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
  XCircle,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { riffwaveApi } from "@/lib/riffwave-api";
import type { DbAuditQueryResultDto, DbConnectionProfileDto } from "@/types/riffwave";
import { downloadTextFile } from "./sqlUtils";

interface DbAuditLogModalProps {
  open: boolean;
  connections: DbConnectionProfileDto[];
  onClose: () => void;
}

const ACTION_OPTIONS = [
  { id: "", label: "全部操作", labelEn: "All Actions" },
  { id: "test_connection", label: "连接测试", labelEn: "Connection Test" },
  { id: "query", label: "SQL / 命令查询", labelEn: "SQL / Command Query" },
  { id: "row_insert", label: "新增行", labelEn: "Insert Row" },
  { id: "row_update", label: "修改行", labelEn: "Update Row" },
  { id: "row_delete", label: "删除行", labelEn: "Delete Row" },
  { id: "redis_set", label: "Redis 写入", labelEn: "Redis Write" },
  { id: "redis_del", label: "Redis 删除", labelEn: "Redis Delete" },
  { id: "redis_cmd", label: "Redis 命令", labelEn: "Redis Command" },
  { id: "mongo_mutate", label: "Mongo 文档写入", labelEn: "Mongo Document Write" },
  { id: "mcp:run_query", label: "MCP · 执行查询", labelEn: "MCP · Run Query" },
  { id: "mcp:redis_command", label: "MCP · Redis 命令", labelEn: "MCP · Redis Command" },
  { id: "mcp:mongo_find", label: "MCP · Mongo 查询", labelEn: "MCP · Mongo Find" },
] as const;

export function DbAuditLogModal({ open, connections, onClose }: DbAuditLogModalProps) {
  const { tr } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const reqSeqRef = useRef(0);
  const [connFilter, setConnFilter] = useState("");
  const [actionFilter, setActionFilter] = useState("");
  const [keyword, setKeyword] = useState("");
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [data, setData] = useState<DbAuditQueryResultDto | null>(null);

  const filteredEntries = useMemo(() => {
    const entries = data?.entries ?? [];
    const q = keyword.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(
      (e) =>
        (e.summary ?? "").toLowerCase().includes(q) ||
        (e.detail ?? "").toLowerCase().includes(q) ||
        (e.connectionName ?? "").toLowerCase().includes(q) ||
        (e.action ?? "").toLowerCase().includes(q)
    );
  }, [data?.entries, keyword]);

  const exportAudit = (fmt: "json" | "csv") => {
    if (filteredEntries.length === 0) return;
    if (fmt === "json") {
      downloadTextFile("db-audit-log.json", JSON.stringify(filteredEntries, null, 2), "application/json;charset=utf-8");
    } else {
      const esc = (v: unknown) => {
        const s = v === null || v === undefined ? "" : String(v);
        return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const lines = [
        "seq,ts,connectionName,engine,action,ok,durationMs,summary,detail",
        ...filteredEntries.map((e) =>
          [e.seq, e.ts, e.connectionName, e.engine, e.action, e.ok, e.durationMs, e.summary, e.detail ?? ""]
            .map(esc)
            .join(",")
        ),
      ];
      downloadTextFile("db-audit-log.csv", lines.join("\n"), "text/csv;charset=utf-8");
    }
  };

  const loadAudit = async (cid: string, act: string) => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await riffwaveApi.dbQueryAuditLog({
        connectionId: cid || undefined,
        action: act || undefined,
        limit: 150,
      });
      if (seq === reqSeqRef.current) setData(res);
    } catch (err) {
      if (seq === reqSeqRef.current) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) dialog.showModal();
      void loadAudit(connFilter, actionFilter);
    } else {
      reqSeqRef.current += 1;
      setLoading(false);
      if (dialog.open) dialog.close();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      className="rw-dialog w-[880px] max-w-[94vw] max-h-[84vh]"
      aria-labelledby="db-audit-log-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <div
        className="px-5 py-3.5 border-b flex items-center justify-between gap-3 shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <div
            className="w-8 h-8 rounded-[var(--radius-sm)] border flex items-center justify-center shrink-0"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)" }}
          >
            <ShieldCheck className="w-4 h-4 text-[var(--accent-primary)]" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h1 id="db-audit-log-title" className="text-body font-semibold text-[var(--text-primary)] m-0">
                {tr("数据库操作审计日志", "Database Audit Log")}
              </h1>
              {data && (
                <span
                  className="rw-badge text-caption font-mono-code tabular-nums"
                  style={
                    data.chainValid
                      ? { backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }
                      : { backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }
                  }
                >
                  {data.chainValid ? (
                    <>
                      <CheckCircle2 className="w-3 h-3" />
                      {tr(`SHA-256 哈希链完整 (${data.totalRecords})`, `SHA-256 chain intact (${data.totalRecords})`)}
                    </>
                  ) : (
                    <>
                      <AlertTriangle className="w-3 h-3" />
                      {tr(`校验异常：第 #${data.brokenAtSeq} 条可能被篡改`, `Chain mismatch: entry #${data.brokenAtSeq} may be tampered`)}
                    </>
                  )}
                </span>
              )}
            </div>
            <p className="text-footnote text-[var(--text-muted)] m-0">
              {tr("自动脱敏连接密码与令牌，记录保存在本地 db-audit.jsonl", "Passwords & tokens automatically redacted; stored locally in db-audit.jsonl")}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rw-btn rw-btn-ghost p-1.5"
          aria-label={tr("关闭数据库审计日志", "Close database audit log")}
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div
        className="px-5 py-2.5 border-b flex items-center justify-between gap-2.5 flex-wrap shrink-0"
        style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2 flex-wrap">
          <select
            value={connFilter}
            onChange={(e) => {
              const v = e.target.value;
              setConnFilter(v);
              void loadAudit(v, actionFilter);
            }}
            className="rw-input py-1 px-2.5 text-footnote"
            aria-label={tr("按数据库连接筛选", "Filter by connection")}
          >
            <option value="">{tr("全部连接", "All Connections")}</option>
            {connections.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ({c.engine})
              </option>
            ))}
          </select>

          <select
            value={actionFilter}
            onChange={(e) => {
              const v = e.target.value;
              setActionFilter(v);
              void loadAudit(connFilter, v);
            }}
            className="rw-input py-1 px-2.5 text-footnote"
            aria-label={tr("按操作类型筛选", "Filter by action")}
          >
            {ACTION_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {tr(opt.label, opt.labelEn)}
              </option>
            ))}
          </select>

          <div className="relative">
            <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder={tr("搜索 SQL / 摘要...", "Search SQL / summary...")}
              className="rw-input py-1 pl-6 pr-2 text-footnote w-[170px]"
            />
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={filteredEntries.length === 0}
            onClick={() => exportAudit("csv")}
            className="rw-btn py-1 px-2 text-caption"
          >
            <Download className="w-3 h-3" />
            CSV
          </button>
          <button
            type="button"
            disabled={filteredEntries.length === 0}
            onClick={() => exportAudit("json")}
            className="rw-btn py-1 px-2 text-caption"
          >
            <Download className="w-3 h-3" />
            JSON
          </button>
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadAudit(connFilter, actionFilter)}
            className="rw-btn py-1 px-2.5 text-footnote"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
            {tr("刷新校验", "Verify & Refresh")}
          </button>
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-auto rw-scroll">
        {errorMsg && (
          <div
            className="m-4 rounded-[var(--radius-sm)] border px-3 py-2 text-footnote flex items-center gap-2"
            style={{
              backgroundColor: "var(--status-err-soft)",
              borderColor: "var(--status-err)",
              color: "var(--status-err)",
            }}
          >
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span>{tr(`读取审计日志失败：${errorMsg}`, `Failed to load audit log: ${errorMsg}`)}</span>
          </div>
        )}
        {!data || filteredEntries.length === 0 ? (
          <div className="py-12 text-center text-footnote text-[var(--text-muted)]">
            {loading ? tr("正在校验审计哈希链...", "Verifying audit hash chain...") : tr("暂无符合条件的数据库审计记录", "No matching database audit entries")}
          </div>
        ) : (
          <table className="w-full border-collapse text-left min-w-[680px]">
            <caption className="sr-only">{tr("数据库操作审计记录", "Database audit log records")}</caption>
            <thead>
              <tr
                className="border-b text-caption text-[var(--text-muted)] sticky top-0"
                style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
              >
                <th scope="col" className="py-2 px-3 font-medium">{tr("序号 / 时间", "Seq / Time")}</th>
                <th scope="col" className="py-2 px-3 font-medium">{tr("连接", "Connection")}</th>
                <th scope="col" className="py-2 px-3 font-medium">{tr("操作", "Action")}</th>
                <th scope="col" className="py-2 px-3 font-medium">{tr("摘要（已脱敏）", "Summary (Redacted)")}</th>
                <th scope="col" className="py-2 px-3 font-medium text-right">{tr("耗时", "Duration")}</th>
                <th scope="col" className="py-2 px-3 font-medium text-right">{tr("结果", "Result")}</th>
              </tr>
            </thead>
            <tbody>
              {filteredEntries.map((e) => (
                <tr
                  key={e.seq}
                  className="border-b last:border-b-0 hover:bg-[var(--bg-hover)] text-footnote"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  <td className="py-2 px-3 font-mono-code tabular-nums text-caption text-[var(--text-muted)] whitespace-nowrap">
                    <div>#{e.seq}</div>
                    <div>{e.ts.replace("T", " ").slice(0, 19)}</div>
                  </td>
                  <td className="py-2 px-3 whitespace-nowrap">
                    <div className="font-medium text-[var(--text-primary)]">{e.connectionName || "—"}</div>
                    <div className="font-mono-code text-micro text-[var(--text-muted)]">{e.engine || ""}</div>
                  </td>
                  <td className="py-2 px-3 whitespace-nowrap">
                    <span
                      className="rw-badge font-mono-code text-micro"
                      style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-secondary)" }}
                    >
                      {e.action}
                    </span>
                  </td>
                  <td className="py-2 px-3 max-w-[340px]">
                    <div className="font-mono-code text-caption text-[var(--text-primary)] break-all selectable">
                      {e.summary}
                    </div>
                    {e.detail && (
                      <div className="font-mono-code text-micro text-[var(--text-muted)] truncate">
                        {e.detail}
                      </div>
                    )}
                  </td>
                  <td className="py-2 px-3 font-mono-code tabular-nums text-caption text-[var(--text-muted)] text-right whitespace-nowrap">
                    {e.durationMs} ms
                  </td>
                  <td className="py-2 px-3 text-right whitespace-nowrap">
                    {e.ok ? (
                      <span className="rw-badge text-micro" style={{ backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }}>
                        <CheckCircle2 className="w-3 h-3" />
                        {tr("成功", "OK")}
                      </span>
                    ) : (
                      <span className="rw-badge text-micro" style={{ backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }}>
                        <XCircle className="w-3 h-3" />
                        {tr("失败", "Failed")}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </dialog>
  );
}
