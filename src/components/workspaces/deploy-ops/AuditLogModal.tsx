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
import type { AuditQueryResultDto, HostProfileDto } from "@/types/riffwave";

interface AuditLogModalProps {
  open: boolean;
  hosts: HostProfileDto[];
  onClose: () => void;
}

const ACTION_OPTIONS = [
  { id: "", label: "全部操作" },
  { id: "ssh_exec", label: "SSH 命令" },
  { id: "shell_open", label: "打开终端" },
  { id: "sftp_upload", label: "SFTP 上传" },
  { id: "sftp_download", label: "SFTP 下载" },
  { id: "sftp_write", label: "远程编辑" },
  { id: "sftp_delete", label: "SFTP 删除" },
  { id: "sftp_chmod", label: "修改权限" },
  { id: "tunnel_start", label: "启动隧道" },
  { id: "deploy_run", label: "发布配方" },
  { id: "docker_action", label: "容器操作" },
  { id: "process_kill", label: "结束进程" },
  { id: "mcp:run_command", label: "MCP · 执行命令" },
  { id: "mcp:write_remote_text_file", label: "MCP · 远程写入" },
  { id: "mcp:upload_file", label: "MCP · SFTP 上传" },
  { id: "mcp:download_file", label: "MCP · SFTP 下载" },
  { id: "mcp:docker_container_action", label: "MCP · 容器操作" },
  { id: "mcp:run_deploy_recipe", label: "MCP · 发布配方" },
  { id: "mcp:import_ssh_config", label: "MCP · 导入配置" },
] as const;

export function AuditLogModal({ open, hosts, onClose }: AuditLogModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const reqSeqRef = useRef(0);
  const [hostFilter, setHostFilter] = useState("");
  const [actionFilter, setActionFilter] = useState("");
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [data, setData] = useState<AuditQueryResultDto | null>(null);

  const loadAudit = async (hid: string, act: string) => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await riffwaveApi.opsQueryAuditLog({
        hostId: hid || undefined,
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
      void loadAudit(hostFilter, actionFilter);
    } else {
      reqSeqRef.current += 1;
      setLoading(false);
      if (dialog.open) dialog.close();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const handleRefresh = () => void loadAudit(hostFilter, actionFilter);

  return (
    <dialog
      ref={dialogRef}
      className="rw-dialog w-[860px] max-w-[94vw] max-h-[84vh]"
      aria-labelledby="audit-log-title"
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
              <h1 id="audit-log-title" className="text-body font-semibold text-[var(--text-primary)] m-0">
                运维操作审计日志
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
              自动脱敏密码与令牌，记录保存在本地 ops-audit.jsonl
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rw-btn rw-btn-ghost p-1.5"
          aria-label="关闭审计日志窗口"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Filters */}
      <div
        className="px-5 py-2.5 border-b flex items-center justify-between gap-2.5 flex-wrap shrink-0"
        style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2 flex-wrap">
          <select
            value={hostFilter}
            onChange={(e) => {
              const v = e.target.value;
              setHostFilter(v);
              void loadAudit(v, actionFilter);
            }}
            className="rw-input py-1 px-2.5 text-footnote"
            aria-label="按服务器筛选"
          >
            <option value="">全部服务器</option>
            {hosts.map((h) => (
              <option key={h.id} value={h.id}>
                {h.name} ({h.host})
              </option>
            ))}
          </select>

          <select
            value={actionFilter}
            onChange={(e) => {
              const v = e.target.value;
              setActionFilter(v);
              void loadAudit(hostFilter, v);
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
          onClick={handleRefresh}
          className="rw-btn py-1 px-2.5 text-footnote"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
          刷新校验
        </button>
      </div>

      {/* Table */}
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
            <span>读取审计日志失败：{errorMsg}</span>
          </div>
        )}
        {!data || data.entries.length === 0 ? (
          <div className="py-12 text-center text-footnote text-[var(--text-muted)]">
            {loading ? "正在校验审计哈希链..." : "暂无符合条件的运维审计记录"}
          </div>
        ) : (
          <table className="w-full border-collapse text-left min-w-[680px]">
            <caption className="sr-only">运维操作审计记录</caption>
            <thead>
              <tr
                className="border-b text-caption text-[var(--text-muted)] sticky top-0"
                style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
              >
                <th scope="col" className="py-2 px-3 font-medium">序号 / 时间</th>
                <th scope="col" className="py-2 px-3 font-medium">服务器</th>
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
                    <div className="font-medium text-[var(--text-primary)]">{e.hostLabel || "—"}</div>
                    <div className="font-mono-code text-micro text-[var(--text-muted)]">{e.hostAddr || ""}</div>
                  </td>
                  <td className="py-2 px-3 whitespace-nowrap">
                    <span
                      className="rw-badge font-mono-code text-micro"
                      style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-secondary)" }}
                    >
                      {e.action}
                    </span>
                  </td>
                  <td className="py-2 px-3 max-w-[320px]">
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
