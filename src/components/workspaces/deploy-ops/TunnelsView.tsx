import { useEffect, useState } from "react";
import {
  ArrowLeftRight,
  Check,
  Copy,
  Edit3,
  Network,
  Play,
  Plus,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { HostProfileDto, TunnelKind, TunnelRuleDto, TunnelRuntimeDto } from "@/types/riffwave";
import { WebPreviewNoticeCard } from "./OpsEmptyStates";

interface TunnelsViewProps {
  host: HostProfileDto;
  isTauri: boolean;
  tunnels: TunnelRuntimeDto[];
  loading: boolean;
  onSaveRule: (rule: TunnelRuleDto) => Promise<void>;
  onDeleteRule: (ruleId: string) => Promise<void>;
  onStart: (ruleId: string) => Promise<void>;
  onStop: (ruleId: string) => Promise<void>;
  onGoToDeploy: () => void;
}

const KIND_LABELS: Record<
  TunnelKind,
  { label: string; labelEn: string; flag: string; desc: string; descEn: string }
> = {
  local: {
    label: "本地转发",
    labelEn: "Local Forward",
    flag: "-L",
    desc: "将本机端口映射至服务器可访问的目标地址",
    descEn: "Forward a local port to a target reachable from the server",
  },
  remote: {
    label: "远程转发",
    labelEn: "Remote Forward",
    flag: "-R",
    desc: "将服务器端口映射回本机服务地址",
    descEn: "Forward a server port back to a local service",
  },
  dynamic: {
    label: "动态 SOCKS5",
    labelEn: "Dynamic SOCKS5",
    flag: "-D",
    desc: "在本机启动 SOCKS5 代理经由 SSH 出口访问内网",
    descEn: "Run a local SOCKS5 proxy over SSH to access private subnets",
  },
};

export function TunnelsView({
  host,
  isTauri,
  tunnels,
  loading,
  onSaveRule,
  onDeleteRule,
  onStart,
  onStop,
  onGoToDeploy,
}: TunnelsViewProps) {
  const { tr } = useI18n();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<TunnelKind>("local");
  const [bindAddr, setBindAddr] = useState("127.0.0.1");
  const [bindPort, setBindPort] = useState("15432");
  const [targetHost, setTargetHost] = useState("127.0.0.1");
  const [targetPort, setTargetPort] = useState("5432");
  const [autoStart, setAutoStart] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    setFormOpen(false);
    setEditingId(null);
    setConfirmDeleteId(null);
    setErrorMsg("");
  }, [host.id]);

  const openCreate = () => {
    setEditingId(null);
    setName("");
    setKind("local");
    setBindAddr("127.0.0.1");
    setBindPort("15432");
    setTargetHost("127.0.0.1");
    setTargetPort("5432");
    setAutoStart(false);
    setErrorMsg("");
    setFormOpen(true);
  };

  const openEdit = (rule: TunnelRuleDto) => {
    setEditingId(rule.id);
    setName(rule.name);
    setKind(rule.kind);
    setBindAddr(rule.bindAddr || "127.0.0.1");
    setBindPort(String(rule.bindPort));
    setTargetHost(rule.targetHost || "127.0.0.1");
    setTargetPort(String(rule.targetPort || 0));
    setAutoStart(rule.autoStart);
    setErrorMsg("");
    setFormOpen(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    const bp = Number.parseInt(bindPort, 10);
    const tp = kind === "dynamic" ? 0 : Number.parseInt(targetPort, 10);
    if (!Number.isInteger(bp) || bp < 1 || bp > 65535) {
      setErrorMsg(tr("监听端口需为 1 – 65535 之间的整数。", "Listen port must be an integer between 1 and 65535."));
      return;
    }
    if (kind !== "dynamic" && (!targetHost.trim() || !Number.isInteger(tp) || tp < 1 || tp > 65535)) {
      setErrorMsg(tr("请填写有效的目标主机与目标端口（1 – 65535）。", "Enter a valid target host and port (1–65535)."));
      return;
    }

    setSaving(true);
    try {
      await onSaveRule({
        id: editingId ?? `tun-${Date.now()}`,
        name: name.trim() || `${KIND_LABELS[kind].flag} ${bp}`,
        kind,
        bindAddr: bindAddr.trim() || "127.0.0.1",
        bindPort: bp,
        targetHost: kind === "dynamic" ? "" : targetHost.trim(),
        targetPort: tp,
        autoStart,
      });
      setFormOpen(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (item: TunnelRuntimeDto) => {
    setBusyId(item.rule.id);
    try {
      if (item.active) await onStop(item.rule.id);
      else await onStart(item.rule.id);
    } finally {
      setBusyId(null);
    }
  };

  const handleCopyEndpoint = async (item: TunnelRuntimeDto) => {
    const addr = item.rule.bindAddr || "127.0.0.1";
    const text =
      item.rule.kind === "dynamic"
        ? `socks5://${addr}:${item.rule.bindPort}`
        : `${addr}:${item.rule.bindPort}`;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(item.rule.id);
      window.setTimeout(() => setCopiedId(null), 1500);
    } catch {
      // ignore
    }
  };

  return (
    <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-4 md:p-5">
      <div className="max-w-[960px] mx-auto space-y-4">
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div className="space-y-1">
            <h2 className="text-title font-semibold text-[var(--text-primary)] m-0 flex items-center gap-2">
              <ArrowLeftRight className="w-4 h-4 text-[var(--accent-primary)]" />
              {tr("SSH 端口转发与隧道", "SSH Port Forwarding & Tunnels")}
            </h2>
            <p className="text-footnote text-[var(--text-muted)] m-0">
              {tr(
                "纯 Rust russh 通道支持本地转发 (-L)、远程转发 (-R) 与动态 SOCKS5 代理 (-D)，规则随主机安全保存在本机。",
                "Native Rust russh channels support local (-L), remote (-R), and dynamic SOCKS5 (-D) forwarding. Rules are stored locally per host."
              )}
            </p>
          </div>
          <button type="button" onClick={openCreate} className="rw-btn rw-btn-primary">
            <Plus className="w-3.5 h-3.5" />
            {tr("新建转发规则", "New Tunnel Rule")}
          </button>
        </div>

        {!isTauri && (
          <WebPreviewNoticeCard
            compact
            featureTitle={tr("SSH 端口转发隧道", "SSH Port Forwarding")}
            featureDescription={tr(
              `可在 Tauri 桌面端为 ${host.name} 一键启动本地数据库映射 (-L)、内网回调穿透 (-R) 或动态 SOCKS5 代理 (-D)。`,
              `Start local DB tunnels (-L), remote callback forwarding (-R), or a dynamic SOCKS5 proxy (-D) for ${host.name} in the Tauri desktop app.`
            )}
            hostLabel={`${host.username}@${host.host}:${host.port}`}
            onGoToDeploy={onGoToDeploy}
          />
        )}

        {formOpen && (
          <form
            onSubmit={(e) => void handleSubmit(e)}
            className="rounded-[var(--radius-md)] border p-4 space-y-3.5"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)" }}
          >
            <div className="flex items-center justify-between">
              <span className="text-body-sm font-semibold text-[var(--text-primary)]">
                {editingId ? tr("编辑转发规则", "Edit Tunnel Rule") : tr("新建转发规则", "New Tunnel Rule")}
              </span>
              <button
                type="button"
                onClick={() => setFormOpen(false)}
                className="rw-btn rw-btn-ghost p-1"
                aria-label={tr("取消编辑转发规则", "Cancel tunnel rule editing")}
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {errorMsg && (
              <div
                className="rounded-[var(--radius-sm)] border px-3 py-2 text-footnote"
                style={{ backgroundColor: "var(--status-err-soft)", borderColor: "var(--status-err)", color: "var(--status-err)" }}
              >
                {errorMsg}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {(["local", "remote", "dynamic"] as const).map((k) => {
                const active = kind === k;
                return (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setKind(k)}
                    className="rounded-[var(--radius-sm)] border px-3 py-2 text-left cursor-pointer transition-colors"
                    style={{
                      backgroundColor: active ? "var(--bg-selected)" : "var(--bg-inset)",
                      borderColor: active ? "var(--accent-primary)" : "var(--border-subtle)",
                    }}
                  >
                    <div className="flex items-center gap-1.5 text-footnote font-semibold text-[var(--text-primary)]">
                      <span className="font-mono-code text-[var(--accent-primary)]">{KIND_LABELS[k].flag}</span>
                      <span>{tr(KIND_LABELS[k].label, KIND_LABELS[k].labelEn)}</span>
                    </div>
                    <div className="text-micro text-[var(--text-muted)] mt-0.5">
                      {tr(KIND_LABELS[k].desc, KIND_LABELS[k].descEn)}
                    </div>
                  </button>
                );
              })}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <label className="space-y-1 block">
                <span className="text-caption text-[var(--text-secondary)]">{tr("规则备注名", "Rule Name")}</span>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={tr("例如：生产 PostgreSQL", "e.g. Prod PostgreSQL")}
                  className="rw-input w-full text-footnote"
                />
              </label>
              <label className="space-y-1 block">
                <span className="text-caption text-[var(--text-secondary)]">
                  {kind === "remote" ? tr("远端监听地址", "Remote Bind Address") : tr("本地监听地址", "Local Bind Address")}
                </span>
                <input
                  type="text"
                  value={bindAddr}
                  onChange={(e) => setBindAddr(e.target.value)}
                  className="rw-input w-full font-mono-code text-footnote"
                />
              </label>
              <label className="space-y-1 block">
                <span className="text-caption text-[var(--text-secondary)]">
                  {kind === "remote" ? tr("远端监听端口", "Remote Bind Port") : tr("本地监听端口", "Local Bind Port")}
                </span>
                <input
                  type="number"
                  min={1}
                  max={65535}
                  value={bindPort}
                  onChange={(e) => setBindPort(e.target.value)}
                  className="rw-input w-full font-mono-code tabular-nums text-footnote"
                />
              </label>
            </div>

            {kind !== "dynamic" && (
              <div className="grid grid-cols-1 sm:grid-cols-[2fr_1fr] gap-3">
                <label className="space-y-1 block">
                  <span className="text-caption text-[var(--text-secondary)]">
                    {kind === "remote" ? tr("本地目标主机", "Local Target Host") : tr("远端目标主机", "Remote Target Host")}
                  </span>
                  <input
                    type="text"
                    value={targetHost}
                    onChange={(e) => setTargetHost(e.target.value)}
                    placeholder={tr("127.0.0.1 或内网域名", "127.0.0.1 or internal hostname")}
                    className="rw-input w-full font-mono-code text-footnote"
                  />
                </label>
                <label className="space-y-1 block">
                  <span className="text-caption text-[var(--text-secondary)]">{tr("目标端口", "Target Port")}</span>
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={targetPort}
                    onChange={(e) => setTargetPort(e.target.value)}
                    className="rw-input w-full font-mono-code tabular-nums text-footnote"
                  />
                </label>
              </div>
            )}

            <div className="flex items-center justify-between gap-3 pt-1 flex-wrap">
              <label className="flex items-center gap-2 text-footnote text-[var(--text-secondary)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoStart}
                  onChange={(e) => setAutoStart(e.target.checked)}
                />
                <span>{tr("保存此规则偏好（后续可一键启动）", "Remember auto-start preference for this rule")}</span>
              </label>
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => setFormOpen(false)} className="rw-btn py-1 px-3 text-footnote">
                  {tr("取消", "Cancel")}
                </button>
                <button type="submit" disabled={saving} className="rw-btn rw-btn-primary py-1 px-3 text-footnote">
                  {saving ? tr("保存中...", "Saving...") : tr("保存规则", "Save Rule")}
                </button>
              </div>
            </div>
          </form>
        )}

        {tunnels.length === 0 && !formOpen ? (
          <div
            className="rounded-[var(--radius-lg)] border p-8 text-center space-y-3"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
          >
            <Network className="w-6 h-6 mx-auto text-[var(--text-muted)]" />
            <div className="space-y-1">
              <h3 className="text-body-sm font-semibold text-[var(--text-primary)] m-0">
                {tr("当前主机暂无端口转发规则", "No tunnel rules for this host")}
              </h3>
              <p className="text-footnote text-[var(--text-muted)] m-0">
                {tr(
                  "例如将远程数据库的 5432 映射到本地 15432，或开启本地 SOCKS5 代理访问服务器内网。",
                  "Forward remote DB port 5432 to local 15432, or launch a local SOCKS5 proxy to reach private subnets."
                )}
              </p>
            </div>
            <button type="button" onClick={openCreate} className="rw-btn rw-btn-primary">
              <Plus className="w-3.5 h-3.5" />
              {tr("添加第一条转发规则", "Add First Tunnel Rule")}
            </button>
          </div>
        ) : (
          <div className="space-y-2.5">
            {loading && tunnels.length === 0 && (
              <div className="py-6 text-center text-footnote text-[var(--text-muted)]">
                {tr("正在加载隧道状态...", "Loading tunnel status...")}
              </div>
            )}
            {tunnels.map((item) => {
              const r = item.rule;
              const meta = KIND_LABELS[r.kind];
              const isBusy = busyId === r.id;
              const confirmingDel = confirmDeleteId === r.id;
              const endpoint =
                r.kind === "dynamic"
                  ? `socks5://${r.bindAddr}:${r.bindPort}`
                  : `${r.bindAddr}:${r.bindPort} → ${r.targetHost}:${r.targetPort}`;

              return (
                <div
                  key={r.id}
                  className="rounded-[var(--radius-md)] border px-4 py-3 flex items-center justify-between gap-3 flex-wrap"
                  style={{
                    backgroundColor: "var(--bg-panel)",
                    borderColor: item.active ? "var(--status-ok)" : "var(--border-subtle)",
                  }}
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span
                        className="w-2 h-2 rounded-full shrink-0"
                        style={{ backgroundColor: item.active ? "var(--status-ok)" : "var(--text-muted)" }}
                      />
                      <span className="text-body-sm font-semibold text-[var(--text-primary)]">{r.name}</span>
                      <span
                        className="rw-badge font-mono-code text-micro"
                        style={{ backgroundColor: "var(--accent-primary-soft)", color: "var(--accent-primary)" }}
                      >
                        {meta.flag} {tr(meta.label, meta.labelEn)}
                      </span>
                      {item.active && (
                        <span
                          className="rw-badge font-mono-code tabular-nums text-micro"
                          style={{ backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }}
                        >
                          {tr(
                            `运行中 · 活跃 ${item.activeConnections} / 累计 ${item.totalConnections}`,
                            `Active · ${item.activeConnections} live / ${item.totalConnections} total`
                          )}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 font-mono-code tabular-nums text-footnote text-[var(--text-muted)]">
                      <span>{endpoint}</span>
                      <button
                        type="button"
                        onClick={() => void handleCopyEndpoint(item)}
                        className="rw-btn rw-btn-ghost p-0.5"
                        title={tr("复制本地端点地址", "Copy local endpoint")}
                        aria-label={tr("复制本地端点地址", "Copy local endpoint")}
                      >
                        {copiedId === r.id ? (
                          <Check className="w-3 h-3 text-[var(--status-ok)]" />
                        ) : (
                          <Copy className="w-3 h-3" />
                        )}
                      </button>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {confirmingDel ? (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setConfirmDeleteId(null);
                            void onDeleteRule(r.id);
                          }}
                          className="rw-btn rw-btn-danger py-1 px-2.5 text-footnote"
                        >
                          {tr("确认删除", "Confirm Delete")}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="rw-btn rw-btn-ghost py-1 px-2 text-footnote"
                        >
                          {tr("取消", "Cancel")}
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={item.active}
                          onClick={() => openEdit(r)}
                          className="rw-btn rw-btn-ghost p-1.5"
                          title={item.active ? tr("请先停止隧道后再编辑", "Stop tunnel before editing") : tr("编辑规则", "Edit rule")}
                          aria-label={tr("编辑转发规则", "Edit tunnel rule")}
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(r.id)}
                          className="rw-btn rw-btn-ghost p-1.5 text-[var(--text-muted)] hover:text-[var(--status-err)]"
                          title={tr("删除规则", "Delete rule")}
                          aria-label={tr("删除转发规则", "Delete tunnel rule")}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={isBusy || !isTauri}
                          onClick={() => void handleToggle(item)}
                          className={`rw-btn py-1.5 px-3 text-footnote ${item.active ? "rw-btn-danger" : "rw-btn-primary"}`}
                        >
                          {item.active ? (
                            <>
                              <Square className="w-3 h-3 fill-current" />
                              {isBusy ? tr("停止中", "Stopping") : tr("停止", "Stop")}
                            </>
                          ) : (
                            <>
                              <Play className="w-3 h-3 fill-current" />
                              {isBusy ? tr("启动中", "Starting") : tr("启动", "Start")}
                            </>
                          )}
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
