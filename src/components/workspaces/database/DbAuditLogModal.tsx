import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  RefreshCw,
  ShieldCheck,
  X,
  XCircle,
} from "lucide-react";
import { riffwaveApi } from "@/lib/riffwave-api";
import type { DbAuditQueryResultDto, DbConnectionProfileDto } from "@/types/riffwave";

interface DbAuditLogModalProps {
  open: boolean;
  connections: DbConnectionProfileDto[];
  onClose: () => void;
}

const ACTION_OPTIONS = [
  { id: "", label: "全部操作" },
  { id: "test_connection", label: "连接测试" },
  { id: "query", label: "SQL / 命令查询" },
  { id: "row_insert", label: "新增行" },
  { id: "row_update", label: "修改行" },
  { id: "row_delete", label: "删除行" },
  { id: "redis_set", label: "Redis 写入" },
  { id: "redis_del", label: "Redis 删除" },
  { id: "redis_cmd", label: "Redis 命令" },
  { id: "mongo_mutate", label: "Mongo 文档写入" },
  { id: "mcp:run_query", label: "MCP · 执行查询" },
  { id: "mcp:redis_command", label: "MCP · Redis 命令" },
  { id: "mcp:mongo_find", label: "MCP · Mongo 查询" },
] as const;

export function DbAuditLogModal({ open, connections, onClose }: DbAuditLogModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [connFilter, setConnFilter] = useState("");
  const [actionFilter, setActionFilter] = useState("");
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<DbAuditQueryResultDto | null>(null);

  const loadAudit = async (cid: string, act: string) => {
    setLoading(true);
    try {
      const res = await riffwaveApi.dbQueryAuditLog({
        connectionId: cid || undefined,
        action: act || undefined,
        limit: 150,
      });
      setData(res);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) dialog.showModal();
      void loadAudit(connFilter, actionFilter);
    } else if (dialog.open) {
      dialog.close();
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
                数据库操作审计日志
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
                      SHA-256 哈希链完整 ({data.totalRecords})
                    </>
                  ) : (
                    <>
                      <AlertTriangle className="w-3 h-3" />
                      校验异常：第 #{data.brokenAtSeq} 条可能被篡改
                    </>
                  )}
                </span>
              )}
            </div>
            <p className="text-footnote text-[var(--text-muted)] m-0">
              自动脱敏连接密码与令牌，记录保存在本地 db-audit.jsonl
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rw-btn rw-btn-ghost p-1.5"
          aria-label="关闭数据库审计日志"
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
            aria-label="按数据库连接筛选"
          >
            <option value="">全部连接</option>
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
            aria-label="按操作类型筛选"
          >
            {ACTION_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <button
          type="button"
          disabled={loading}
          onClick={() => void loadAudit(connFilter, actionFilter)}
          className="rw-btn py-1 px-2.5 text-footnote"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
          刷新校验
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-auto rw-scroll">
        {!data || data.entries.length === 0 ? (
          <div className="py-12 text-center text-footnote text-[var(--text-muted)]">
            {loading ? "正在校验审计哈希链..." : "暂无符合条件的数据库审计记录"}
          </div>
        ) : (
          <table className="w-full border-collapse text-left min-w-[680px]">
            <caption className="sr-only">数据库操作审计记录</caption>
            <thead>
              <tr
                className="border-b text-caption text-[var(--text-muted)] sticky top-0"
                style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
              >
                <th scope="col" className="py-2 px-3 font-medium">序号 / 时间</th>
                <th scope="col" className="py-2 px-3 font-medium">连接</th>
                <th scope="col" className="py-2 px-3 font-medium">操作</th>
                <th scope="col" className="py-2 px-3 font-medium">摘要（已脱敏）</th>
                <th scope="col" className="py-2 px-3 font-medium text-right">耗时</th>
                <th scope="col" className="py-2 px-3 font-medium text-right">结果</th>
              </tr>
            </thead>
            <tbody>
              {data.entries.map((e) => (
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
                        成功
                      </span>
                    ) : (
                      <span className="rw-badge text-micro" style={{ backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }}>
                        <XCircle className="w-3 h-3" />
                        失败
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
