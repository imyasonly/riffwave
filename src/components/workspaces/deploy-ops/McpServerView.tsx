import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Eye,
  EyeOff,
  Loader2,
  Play,
  PlugZap,
  Plus,
  RefreshCw,
  RotateCcw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Square,
  Terminal,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import { riffwaveApi } from "@/lib/riffwave-api";
import { useI18n } from "@/lib/i18n";
import type {
  HostProfileDto,
  KnownHostEntryDto,
  OpsMcpAuthMode,
  OpsMcpCallEventDto,
  OpsMcpSettingsDto,
  OpsMcpStatusDto,
} from "@/types/riffwave";
import { SegmentedTabs, WebPreviewNoticeCard, type SegmentedTabItem } from "./OpsEmptyStates";

type McpSubPanel = "server" | "policy" | "clients" | "tools";
type ClientTab = "claude" | "cursor" | "stdio" | "curl";

interface McpServerViewProps {
  isTauri: boolean;
  hosts: HostProfileDto[];
  liveEvents: OpsMcpCallEventDto[];
  onHostsUpdated: (hosts: HostProfileDto[]) => void;
  onMaybeHostKeyError: (err: unknown, retry: () => Promise<void>) => boolean;
  onNotify: (kind: "success" | "info" | "warn" | "error", title: string, detail?: string) => void;
}

function CopySnippetButton({
  text,
  label,
  ariaLabel,
  className = "rw-btn py-1 px-2 text-caption shrink-0",
}: {
  text: string;
  label?: string;
  ariaLabel: string;
  className?: string;
}) {
  const { tr } = useI18n();
  const [state, setState] = useState<"idle" | "ok" | "fail">("idle");
  const [announcement, setAnnouncement] = useState("");
  const lastMsgRef = useRef("");
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    if (!text) return;
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.cssText = "position:fixed;inset-block-start:0;opacity:0";
        document.body.append(ta);
        ta.select();
        ok = document.execCommand("copy");
        ta.remove();
      } catch {
        ok = false;
      }
    }
    setState(ok ? "ok" : "fail");
    let msg = ok ? tr("已复制", "Copied") : tr("复制失败", "Copy failed");
    if (msg === lastMsgRef.current) msg += "\u00A0";
    lastMsgRef.current = msg;
    setAnnouncement("");
    requestAnimationFrame(() => setAnnouncement(msg));
    timerRef.current = window.setTimeout(() => {
      setState("idle");
      setAnnouncement("");
    }, 1800);
  };

  return (
    <span className="inline-flex items-center gap-1 relative shrink-0">
      <button
        type="button"
        onClick={() => void handleCopy()}
        className={className}
        aria-label={ariaLabel}
      >
        {state === "ok" ? (
          <Check className="w-3.5 h-3.5 text-[var(--status-ok)]" />
        ) : state === "fail" ? (
          <XCircle className="w-3.5 h-3.5 text-[var(--status-err)]" />
        ) : (
          <Copy className="w-3.5 h-3.5" />
        )}
        <span>
          {state === "ok"
            ? tr("已复制", "Copied")
            : state === "fail"
              ? tr("失败", "Failed")
              : (label ?? tr("复制", "Copy"))}
        </span>
      </button>
      <span role="status" className="sr-only">
        {announcement}
      </span>
    </span>
  );
}

function SwitchRow({
  title,
  description,
  checked,
  disabled,
  danger,
  onChange,
}: {
  title: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  danger?: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <label
      className="flex items-start justify-between gap-3 rounded-[var(--radius-sm)] border px-3 py-2.5 cursor-pointer transition-colors hover:bg-[var(--bg-hover)]"
      style={{
        backgroundColor: "var(--bg-elevated)",
        borderColor: danger && checked ? "var(--status-warn)" : "var(--border-subtle)",
        opacity: disabled ? 0.55 : 1,
      }}
    >
      <div className="min-w-0 space-y-0.5">
        <div className="text-footnote font-medium text-[var(--text-primary)]">{title}</div>
        <div className="text-micro text-[var(--text-muted)] leading-relaxed">{description}</div>
      </div>
      <input
        type="checkbox"
        className="rw-switch mt-0.5"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        {...({ switch: "" } as Record<string, string>)}
      />
    </label>
  );
}

export function McpServerView({
  isTauri,
  hosts,
  liveEvents,
  onHostsUpdated,
  onMaybeHostKeyError,
  onNotify,
}: McpServerViewProps) {
  const { tr, lang } = useI18n();
  const [status, setStatus] = useState<OpsMcpStatusDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [subPanel, setSubPanel] = useState<McpSubPanel>("server");
  const [clientTab, setClientTab] = useState<ClientTab>("claude");

  // Token reveal & rotate confirm
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [confirmRotate, setConfirmRotate] = useState(false);

  // Editable draft settings for server/auth/origins/patterns
  const [bindDraft, setBindDraft] = useState("127.0.0.1:28765");
  const [originsDraft, setOriginsDraft] = useState("");
  const [oauthIssuer, setOauthIssuer] = useState("");
  const [oauthResource, setOauthResource] = useState("");
  const [oauthJwksFile, setOauthJwksFile] = useState("");
  const [oauthScope, setOauthScope] = useState("riffwave:ops:mcp");
  const [oauthSubjects, setOauthSubjects] = useState("");
  const [newPattern, setNewPattern] = useState("");

  // Known hosts TOFU trust state
  const [knownHosts, setKnownHosts] = useState<KnownHostEntryDto[]>([]);
  const [testingHostId, setTestingHostId] = useState<string | null>(null);
  const [confirmRevokeKey, setConfirmRevokeKey] = useState<string | null>(null);

  // Tool playground state
  const [selectedTool, setSelectedTool] = useState("list_hosts");
  const [toolArgsDraft, setToolArgsDraft] = useState("{}");
  const [toolRunning, setToolRunning] = useState(false);
  const [toolResult, setToolResult] = useState<{ ok: boolean; text: string } | null>(null);

  const syncDraftsFromStatus = useCallback((st: OpsMcpStatusDto) => {
    setBindDraft(st.settings?.httpBind ?? "127.0.0.1:28765");
    setOriginsDraft((st.settings?.allowedOrigins ?? []).join("\n"));
    setOauthIssuer(st.settings?.oauth?.issuer ?? "");
    setOauthResource(st.settings?.oauth?.resource ?? "");
    setOauthJwksFile(st.settings?.oauth?.jwksFile ?? "");
    setOauthScope(st.settings?.oauth?.requiredScope || "riffwave:ops:mcp");
    setOauthSubjects((st.settings?.oauth?.allowedSubjects ?? []).join(", "));
  }, []);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [st, khRaw] = await Promise.all([
        riffwaveApi.opsMcpGetStatus(),
        riffwaveApi.opsListKnownHosts().catch(() => []),
      ]);
      const normalizedKnownHosts: KnownHostEntryDto[] = (Array.isArray(khRaw) ? khRaw : [])
        .map((raw) => {
          const item = raw as unknown as Record<string, unknown>;
          return {
            hostPort: String(item.hostPort ?? item.host_port ?? ""),
            algorithm: String(item.algorithm ?? "unknown"),
            fingerprint: String(item.fingerprint ?? ""),
            opensshKey: String(item.opensshKey ?? item.openssh_key ?? ""),
          };
        })
        .filter((k) => Boolean(k.hostPort));
      setStatus(st);
      setKnownHosts(normalizedKnownHosts);
      syncDraftsFromStatus(st);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setLoadError(msg);
      onNotify("warn", tr("读取 MCP 服务状态失败", "Failed to load MCP server status"), msg);
    } finally {
      setLoading(false);
    }
  }, [onNotify, syncDraftsFromStatus, tr]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const saveSettings = async (next: OpsMcpSettingsDto, successMsg?: string) => {
    setBusy(true);
    try {
      const updated = await riffwaveApi.opsMcpUpdateSettings(next);
      setStatus(updated);
      syncDraftsFromStatus(updated);
      if (successMsg) onNotify("success", successMsg);
    } catch (err) {
      onNotify("error", tr("保存 MCP 设置失败", "Failed to save MCP settings"), err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleServer = async () => {
    if (!status) return;
    setBusy(true);
    try {
      const updated = status.running
        ? await riffwaveApi.opsMcpStopServer()
        : await riffwaveApi.opsMcpStartServer();
      setStatus(updated);
      onNotify(
        "success",
        updated.running
          ? tr("MCP Streamable HTTP 服务已启动", "MCP Streamable HTTP server started")
          : tr("MCP 服务已停止", "MCP server stopped"),
        updated.running ? updated.endpointUrl : undefined
      );
    } catch (err) {
      onNotify(
        "error",
        status.running ? tr("停止 MCP 服务失败", "Failed to stop MCP server") : tr("启动 MCP 服务失败", "Failed to start MCP server"),
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setBusy(false);
    }
  };

  const handleRevealToken = async () => {
    if (revealedToken) {
      setRevealedToken(null);
      return;
    }
    try {
      const tok = await riffwaveApi.opsMcpRevealToken();
      setRevealedToken(tok);
    } catch (err) {
      onNotify("error", tr("读取令牌失败", "Failed to reveal token"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleRotateToken = async () => {
    setBusy(true);
    try {
      const updated = await riffwaveApi.opsMcpRotateToken();
      setStatus(updated);
      setRevealedToken(null);
      setConfirmRotate(false);
      onNotify(
        "success",
        tr("已轮换 Bearer Token", "Bearer token rotated"),
        tr("请同步更新已接入的外部客户端配置", "Update any connected external client configurations")
      );
    } catch (err) {
      onNotify("error", tr("轮换令牌失败", "Failed to rotate token"), err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConnectAiStudio = async () => {
    if (!status) return;
    setBusy(true);
    try {
      let current = status;
      if (!current.running) {
        current = await riffwaveApi.opsMcpStartServer();
        setStatus(current);
      }
      const token = revealedToken ?? (await riffwaveApi.opsMcpRevealToken());
      setRevealedToken(token);
      await riffwaveApi.upsertMcpServer({
        id: "riffwave-ops-mcp",
        name: "RiffWave Ops",
        enabled: true,
        transport: {
          kind: "streamable_http",
          url: current.endpointUrl,
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
        timeoutMs: 30000,
        instructions: "RiffWave built-in enterprise SSH/SFTP/Docker/Deploy/Audit MCP server.",
        source: "riffwave-ops",
      });
      try {
        const probed = await riffwaveApi.probeMcpServer("riffwave-ops-mcp");
        if (probed.state === "connected") {
          onNotify(
            "success",
            tr("已接入并完成连通验证", "Connected and verified"),
            tr(
              `AI Studio 已发现 ${probed.tools.length} 个运维工具 (${current.endpointUrl})`,
              `AI Studio discovered ${probed.tools.length} ops tools (${current.endpointUrl})`
            )
          );
        } else {
          onNotify("warn", tr("已写入 AI Studio 配置，但探测未通过", "Saved to AI Studio config, but probe failed"), probed.lastError || probed.state);
        }
      } catch (probeErr) {
        onNotify(
          "warn",
          tr("已写入 AI Studio 配置，但探测失败", "Saved to AI Studio config, but probe failed"),
          probeErr instanceof Error ? probeErr.message : String(probeErr)
        );
      }
    } catch (err) {
      onNotify("error", tr("接入 AI Studio 失败", "Failed to connect AI Studio"), err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleTestAndTrustHost = async (hostId: string) => {
    setTestingHostId(hostId);
    try {
      const res = await riffwaveApi.opsTestConnection(hostId);
      if (res.ok) {
        onNotify(
          "success",
          tr(`主机连接与指纹校验通过（${res.latencyMs} ms）`, `Host connection & fingerprint verified (${res.latencyMs} ms)`)
        );
      } else {
        onNotify("warn", tr("主机连接测试未通过", "Host connection test failed"), res.error || undefined);
      }
      void loadStatus();
    } catch (err) {
      if (onMaybeHostKeyError(err, () => handleTestAndTrustHost(hostId))) {
        return;
      }
      onNotify("error", tr("主机连接测试失败", "Host connection test failed"), err instanceof Error ? err.message : String(err));
    } finally {
      setTestingHostId(null);
    }
  };

  const handleRevokeKnownHost = async (hostPort: string) => {
    const lastColon = hostPort.lastIndexOf(":");
    if (lastColon <= 0) return;
    const host = hostPort.slice(0, lastColon);
    const port = Number.parseInt(hostPort.slice(lastColon + 1), 10) || 22;
    try {
      await riffwaveApi.opsRemoveKnownHost(host, port);
      setConfirmRevokeKey(null);
      onNotify("info", tr("已撤销主机指纹信任", "Host fingerprint trust revoked"), hostPort);
      void loadStatus();
    } catch (err) {
      onNotify("error", tr("撤销信任失败", "Failed to revoke trust"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleHostAccessToggle = async (hostId: string, allowed: boolean) => {
    try {
      const updatedHosts = await riffwaveApi.opsMcpSetHostAccess(hostId, allowed);
      onHostsUpdated(updatedHosts);
      void loadStatus();
    } catch (err) {
      onNotify("error", tr("更新主机 MCP 授权失败", "Failed to update host MCP access"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleRunPlayground = async () => {
    setToolRunning(true);
    setToolResult(null);
    let parsedArgs: Record<string, unknown> = {};
    try {
      const val = toolArgsDraft.trim() ? JSON.parse(toolArgsDraft) : {};
      if (typeof val !== "object" || val === null || Array.isArray(val)) {
        setToolResult({ ok: false, text: tr("参数必须是 JSON 对象（例如 {}）。", "Arguments must be a JSON object (e.g. {}).") });
        setToolRunning(false);
        return;
      }
      parsedArgs = val as Record<string, unknown>;
    } catch (err) {
      setToolResult({
        ok: false,
        text: tr(
          `JSON 解析失败：${err instanceof Error ? err.message : String(err)}`,
          `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`
        ),
      });
      setToolRunning(false);
      return;
    }

    try {
      const res = await riffwaveApi.opsMcpTestTool(selectedTool, parsedArgs);
      setToolResult({ ok: true, text: JSON.stringify(res, null, 2) });
      void loadStatus();
    } catch (err) {
      setToolResult({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setToolRunning(false);
    }
  };

  const mergedEvents = useMemo(() => {
    const map = new Map<string, OpsMcpCallEventDto>();
    for (const ev of liveEvents) map.set(ev.id, ev);
    for (const ev of status?.recentCalls ?? []) {
      if (ev?.id && !map.has(ev.id)) map.set(ev.id, ev);
    }
    return Array.from(map.values())
      .sort((a, b) => (b.ts ?? "").localeCompare(a.ts ?? ""))
      .slice(0, 50);
  }, [liveEvents, status?.recentCalls]);

  const hostById = useMemo(() => {
    const m = new Map<string, HostProfileDto>();
    for (const h of hosts) m.set(h.id, h);
    return m;
  }, [hosts]);

  const trustedHostSet = useMemo(() => {
    const s = new Set<string>();
    for (const k of knownHosts) {
      if (k?.hostPort) s.add(k.hostPort.toLowerCase());
    }
    return s;
  }, [knownHosts]);

  const tokenForSnippet = revealedToken || "<YOUR_BEARER_TOKEN>";
  const endpointUrl = status?.endpointUrl || "http://127.0.0.1:28765/mcp";
  const dataDirHint = status?.dataDir || "<RIFFWAVE_DATA_DIR>";
  const stdioBin = status?.stdioBinaryPath || "riffwave-ops-mcp";

  const clientSnippets: Record<ClientTab, { title: string; code: string; desc: string }> = {
    claude: {
      title: tr("Claude Code CLI 接入命令", "Claude Code CLI Setup"),
      desc: tr(
        "通过 Streamable HTTP 协议直连本机运行中的 RiffWave Ops MCP。",
        "Connect directly to the local RiffWave Ops MCP server via Streamable HTTP."
      ),
      code: `claude mcp add --transport http riffwave-ops ${endpointUrl} \\\n  --header "Authorization: Bearer ${tokenForSnippet}"`,
    },
    cursor: {
      title: "Cursor / Windsurf (.mcp.json)",
      desc: tr(
        "写入项目或全局 MCP 配置文件，即可调用全部 17 项运维工具。",
        "Add to your project or global MCP config to access all 17 ops tools."
      ),
      code: JSON.stringify(
        {
          mcpServers: {
            "riffwave-ops": {
              url: endpointUrl,
              headers: {
                Authorization: `Bearer ${tokenForSnippet}`,
              },
            },
          },
        },
        null,
        2
      ),
    },
    stdio: {
      title: tr("Codex / Antigravity / 桌面端 (Stdio 模式)", "Codex / Antigravity / Desktop (Stdio)"),
      desc: tr(
        "无需启动 HTTP 端口，直接以子进程通过标准输入输出通信。",
        "Communicate directly as a child process over stdio without starting an HTTP port."
      ),
      code: JSON.stringify(
        {
          mcpServers: {
            "riffwave-ops": {
              command: stdioBin,
              args: ["--stdio", "--data-dir", dataDirHint],
            },
          },
        },
        null,
        2
      ),
    },
    curl: {
      title: tr("HTTP / cURL 快速自检", "HTTP / cURL Quick Check"),
      desc: tr(
        "验证服务鉴权与 JSON-RPC initialize 握手。",
        "Verify authentication and the JSON-RPC initialize handshake."
      ),
      code: `curl -i -X POST ${endpointUrl} \\\n  -H "Authorization: Bearer ${tokenForSnippet}" \\\n  -H "Content-Type: application/json" \\\n  -H "Accept: application/json, text/event-stream" \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}'`,
    },
  };

  const panelTabs: ReadonlyArray<SegmentedTabItem<McpSubPanel>> = [
    { id: "server", label: tr("服务与认证", "Server & Auth"), icon: PlugZap },
    { id: "policy", label: tr("安全闸门与授权", "Security & Access"), icon: Shield },
    { id: "clients", label: tr("客户端接入", "Clients"), icon: Terminal },
    { id: "tools", label: tr("工具与调试台", "Tools & Playground"), icon: Wrench, badge: status?.tools?.length ?? 0 },
  ];

  if (loading && !status) {
    return (
      <div className="flex-1 flex items-center justify-center text-footnote text-[var(--text-muted)]">
        <Loader2 className="w-4 h-4 animate-spin mr-2" />
        {tr("正在加载 MCP 服务控制台...", "Loading MCP server console...")}
      </div>
    );
  }

  if (loadError && !status) {
    return (
      <div className="flex-1 flex items-center justify-center p-6">
        <div
          className="w-full max-w-[460px] rounded-[var(--radius-lg)] border p-6 text-center space-y-3"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <AlertTriangle className="w-6 h-6 mx-auto text-[var(--status-warn)]" />
          <div className="text-body font-semibold text-[var(--text-primary)]">
            {tr("加载 MCP 服务控制台失败", "Failed to load MCP server console")}
          </div>
          <div className="text-footnote text-[var(--text-muted)] break-words">{loadError}</div>
          <button
            type="button"
            onClick={() => void loadStatus()}
            className="rw-btn rw-btn-primary mx-auto"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            {tr("重新加载", "Reload")}
          </button>
        </div>
      </div>
    );
  }

  const settings = status?.settings;

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-5 space-y-4">
        {!isTauri && (
          <WebPreviewNoticeCard
            compact
            featureTitle={tr("MCP 服务控制中心", "MCP Server Control Center")}
            featureDescription={tr(
              "嵌入式 Streamable HTTP 服务、令牌加密轮换与实时 SSH 工具调试均由 Rust 原生引擎驱动，请在 Tauri 桌面端运行以启用完整能力。",
              "The embedded Streamable HTTP server, encrypted token rotation, and live SSH tool playground are powered by the native Rust engine. Run in the Tauri desktop app for full support."
            )}
          />
        )}

        {/* Top Live Status Banner */}
        <section
          className="rounded-[var(--radius-md)] border p-4 space-y-3"
          style={{
            backgroundColor: "var(--bg-elevated)",
            borderColor: settings?.readOnlyMode ? "var(--status-warn)" : "var(--border-subtle)",
            boxShadow: "var(--shadow-card)",
          }}
        >
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <div className="space-y-1 min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span
                  className="w-2.5 h-2.5 rounded-full shrink-0"
                  style={{
                    backgroundColor: status?.running ? "var(--status-ok)" : "var(--text-muted)",
                  }}
                />
                <h2 className="text-body font-semibold text-[var(--text-primary)] m-0">
                  RiffWave Ops MCP Server
                </h2>
                <span
                  className="rw-badge font-mono-code text-micro"
                  style={{
                    backgroundColor: status?.running ? "var(--status-ok-soft)" : "var(--bg-inset)",
                    color: status?.running ? "var(--status-ok)" : "var(--text-muted)",
                  }}
                >
                  {status?.running ? tr("运行中", "Running") : tr("已停止", "Stopped")}
                </span>
                {settings?.readOnlyMode && (
                  <span
                    className="rw-badge text-micro font-medium"
                    style={{
                      backgroundColor: "var(--status-warn-soft)",
                      color: "var(--status-warn)",
                    }}
                  >
                    <ShieldAlert className="w-3 h-3" />
                    {tr("只读安全模式", "Read-Only Mode")}
                  </span>
                )}
              </div>
              <div className="text-caption font-mono-code text-[var(--text-muted)] flex items-center gap-2 flex-wrap">
                <span className="selectable">{endpointUrl}</span>
                <span>·</span>
                <span>{settings?.authMode === "oauth_jwks" ? "OAuth 2.1 RS256" : "Bearer Token"}</span>
                <span>·</span>
                <span>MCP 2025-11-25</span>
              </div>
            </div>

            <div className="flex items-center gap-2 flex-wrap shrink-0">
              {settings && isTauri && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void saveSettings(
                      { ...settings, readOnlyMode: !settings.readOnlyMode },
                      !settings.readOnlyMode
                        ? tr("已开启只读安全模式", "Read-only safe mode enabled")
                        : tr("已解除只读安全模式", "Read-only safe mode disabled")
                    )
                  }
                  className="rw-btn text-footnote"
                  style={
                    settings.readOnlyMode
                      ? {
                          backgroundColor: "var(--status-warn-soft)",
                          borderColor: "var(--status-warn)",
                          color: "var(--status-warn)",
                        }
                      : undefined
                  }
                >
                  <ShieldAlert className="w-3.5 h-3.5" />
                  {settings.readOnlyMode ? tr("解除只读", "Unlock Writes") : tr("只读熔断", "Read-Only")}
                </button>
              )}

              {isTauri && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleConnectAiStudio()}
                  className="rw-btn text-footnote"
                >
                  <PlugZap className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />
                  {tr("一键接入 AI Studio", "Connect AI Studio")}
                </button>
              )}

              {isTauri && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleToggleServer()}
                  className={`rw-btn text-footnote ${status?.running ? "rw-btn-danger" : "rw-btn-primary"}`}
                >
                  {busy ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : status?.running ? (
                    <Square className="w-3.5 h-3.5" />
                  ) : (
                    <Play className="w-3.5 h-3.5" />
                  )}
                  {status?.running ? tr("停止服务", "Stop Server") : tr("启动 HTTP 服务", "Start HTTP Server")}
                </button>
              )}
            </div>
          </div>

          <div
            className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-2.5 border-t"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            {[
              { label: tr("活跃会话", "Active Sessions"), value: String(status?.activeSessions ?? 0) },
              { label: tr("累计调用", "Total Calls"), value: String(status?.totalToolCalls ?? 0) },
              {
                label: tr("已授权主机", "Authorized Hosts"),
                value: `${status?.exposedHostsCount ?? 0} / ${status?.hostsCount ?? hosts.length}`,
              },
              {
                label: tr("可用工具", "Enabled Tools"),
                value: `${(status?.tools ?? []).filter((t) => t.enabled).length} / ${status?.tools?.length ?? 17}`,
              },
            ].map((m) => (
              <div
                key={m.label}
                className="rounded-[var(--radius-sm)] border px-3 py-2"
                style={{
                  backgroundColor: "var(--bg-inset)",
                  borderColor: "var(--border-subtle)",
                }}
              >
                <div className="text-micro text-[var(--text-muted)]">{m.label}</div>
                <div className="text-title font-semibold font-mono-code tabular-nums text-[var(--text-primary)]">
                  {m.value}
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* Sub-Panel Tabs */}
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <SegmentedTabs
            items={panelTabs}
            activeId={subPanel}
            onChange={setSubPanel}
            ariaLabel={tr("MCP 控制台分区切换", "MCP console sections")}
          />
          <button
            type="button"
            onClick={() => void loadStatus()}
            className="rw-btn py-1 px-2.5 text-footnote"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            {tr("刷新状态", "Refresh")}
          </button>
        </div>

        {/* Panel 1: Server & Auth */}
        {subPanel === "server" && settings && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <SwitchRow
                title={tr("启用 RiffWave Ops MCP", "Enable RiffWave Ops MCP")}
                description={tr(
                  "总开关。关闭后，所有外部 stdio / HTTP MCP 调用将被拒绝并自动停止监听。",
                  "Master switch. When off, all external stdio/HTTP MCP calls are rejected and the listener stops."
                )}
                checked={settings.enabled}
                disabled={!isTauri || busy}
                onChange={(v) => void saveSettings({ ...settings, enabled: v })}
              />
              <SwitchRow
                title={tr("随桌面端自动启动 HTTP 服务", "Auto-start HTTP server on launch")}
                description={tr(
                  "开启后，每次打开 RiffWave 将自动在本地回环地址监听 Streamable HTTP。",
                  "Automatically listen for Streamable HTTP on localhost whenever RiffWave opens."
                )}
                checked={settings.autoStartHttp}
                disabled={!isTauri || busy}
                onChange={(v) => void saveSettings({ ...settings, autoStartHttp: v })}
              />
            </div>

            <div
              className="rounded-[var(--radius-md)] border p-4 space-y-3"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="space-y-1.5 block">
                  <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                    {tr("HTTP 监听地址（推荐仅绑定回环）", "HTTP Bind Address (loopback recommended)")}
                  </span>
                  <input
                    type="text"
                    value={bindDraft}
                    onChange={(e) => setBindDraft(e.target.value)}
                    placeholder="127.0.0.1:28765"
                    className="rw-input w-full font-mono-code tabular-nums"
                  />
                </label>

                <label className="space-y-1.5 block">
                  <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                    {tr("鉴权模式", "Authentication Mode")}
                  </span>
                  <select
                    value={settings.authMode}
                    onChange={(e) =>
                      void saveSettings({
                        ...settings,
                        authMode: e.target.value as OpsMcpAuthMode,
                      })
                    }
                    disabled={!isTauri || busy}
                    className="rw-input w-full"
                  >
                    <option value="bearer_token">
                      {tr("本地 Bearer Token（常量时间比对，开箱即用）", "Local Bearer Token (constant-time check, ready out of the box)")}
                    </option>
                    <option value="oauth_jwks">
                      {tr("外部 OAuth 2.1 RS256 JWKS（公网反代部署）", "External OAuth 2.1 RS256 JWKS (for public reverse proxy)")}
                    </option>
                  </select>
                </label>
              </div>

              {settings.authMode === "bearer_token" ? (
                <div
                  className="rounded-[var(--radius-sm)] border p-3 space-y-2"
                  style={{
                    backgroundColor: "var(--bg-inset)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-caption font-medium text-[var(--text-secondary)]">
                      {tr("访问令牌（AES-256-GCM 加密持久化）", "Access Token (AES-256-GCM encrypted at rest)")}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={!isTauri}
                        onClick={() => void handleRevealToken()}
                        className="rw-btn py-1 px-2 text-caption"
                      >
                        {revealedToken ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                        {revealedToken ? tr("隐藏", "Hide") : tr("显示", "Reveal")}
                      </button>
                      {revealedToken && (
                        <CopySnippetButton text={revealedToken} ariaLabel={tr("复制 Bearer Token", "Copy Bearer Token")} />
                      )}
                      {confirmRotate ? (
                        <>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleRotateToken()}
                            className="rw-btn rw-btn-danger py-1 px-2 text-caption"
                          >
                            {tr("确认轮换", "Confirm Rotate")}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmRotate(false)}
                            className="rw-btn rw-btn-ghost py-1 px-2 text-caption"
                          >
                            {tr("取消", "Cancel")}
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          disabled={!isTauri}
                          onClick={() => setConfirmRotate(true)}
                          className="rw-btn py-1 px-2 text-caption"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          {tr("轮换令牌", "Rotate Token")}
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="font-mono-code text-footnote text-[var(--text-primary)] break-all selectable">
                    {revealedToken || settings.bearerTokenPreview || tr("尚未生成", "Not generated yet")}
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                  <label className="space-y-1 block">
                    <span className="text-caption text-[var(--text-secondary)]">Issuer URL (HTTPS)</span>
                    <input
                      type="text"
                      value={oauthIssuer}
                      onChange={(e) => setOauthIssuer(e.target.value)}
                      placeholder="https://idp.example.com/"
                      className="rw-input w-full font-mono-code text-footnote"
                    />
                  </label>
                  <label className="space-y-1 block">
                    <span className="text-caption text-[var(--text-secondary)]">Resource URL (HTTPS /mcp)</span>
                    <input
                      type="text"
                      value={oauthResource}
                      onChange={(e) => setOauthResource(e.target.value)}
                      placeholder="https://ops.example.com/mcp"
                      className="rw-input w-full font-mono-code text-footnote"
                    />
                  </label>
                  <label className="space-y-1 block">
                    <span className="text-caption text-[var(--text-secondary)]">
                      {tr("公钥 JWKS 文件路径", "Public JWKS File Path")}
                    </span>
                    <input
                      type="text"
                      value={oauthJwksFile}
                      onChange={(e) => setOauthJwksFile(e.target.value)}
                      placeholder="public-jwks.json"
                      className="rw-input w-full font-mono-code text-footnote"
                    />
                  </label>
                  <label className="space-y-1 block">
                    <span className="text-caption text-[var(--text-secondary)]">Required Scope</span>
                    <input
                      type="text"
                      value={oauthScope}
                      onChange={(e) => setOauthScope(e.target.value)}
                      placeholder="riffwave:ops:mcp"
                      className="rw-input w-full font-mono-code text-footnote"
                    />
                  </label>
                  <label className="space-y-1 block sm:col-span-2">
                    <span className="text-caption text-[var(--text-secondary)]">
                      {tr("允许的 OAuth Subject（逗号分隔）", "Allowed OAuth Subjects (comma-separated)")}
                    </span>
                    <input
                      type="text"
                      value={oauthSubjects}
                      onChange={(e) => setOauthSubjects(e.target.value)}
                      placeholder="alice, ci-bot"
                      className="rw-input w-full font-mono-code text-footnote"
                    />
                  </label>
                </div>
              )}

              <label className="space-y-1.5 block">
                <span className="text-caption text-[var(--text-secondary)]">
                  {tr(
                    "允许的浏览器 Origin（每行一个精确 HTTPS 来源，留空则拒绝全部浏览器跨域请求）",
                    "Allowed Browser Origins (one exact HTTPS origin per line; empty rejects all browser CORS)"
                  )}
                </span>
                <textarea
                  rows={2}
                  value={originsDraft}
                  onChange={(e) => setOriginsDraft(e.target.value)}
                  placeholder="https://inspector.example.com"
                  className="rw-input w-full font-mono-code text-footnote"
                />
              </label>

              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={!isTauri || busy}
                  onClick={() =>
                    void saveSettings(
                      {
                        ...settings,
                        httpBind: bindDraft.trim(),
                        allowedOrigins: originsDraft
                          .split(/\r?\n/)
                          .map((s) => s.trim())
                          .filter(Boolean),
                        oauth: {
                          issuer: oauthIssuer.trim(),
                          resource: oauthResource.trim(),
                          jwksFile: oauthJwksFile.trim(),
                          requiredScope: oauthScope.trim() || "riffwave:ops:mcp",
                          allowedSubjects: oauthSubjects
                            .split(",")
                            .map((s) => s.trim())
                            .filter(Boolean),
                        },
                      },
                      tr(
                        "已保存 MCP 网络与认证设置（重启 HTTP 服务后生效）",
                        "MCP network & auth settings saved (restart HTTP server to apply)"
                      )
                    )
                  }
                  className="rw-btn rw-btn-primary text-footnote"
                >
                  {tr("保存服务与认证配置", "Save Server & Auth Config")}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Panel 2: Security Gates & Host Access */}
        {subPanel === "policy" && settings && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
              <SwitchRow
                title={tr("只读安全模式（总熔断）", "Read-Only Safe Mode (Kill Switch)")}
                description={tr(
                  "强制拦截全部写文件、命令执行、提权、上传下载、容器操作、真实发布与配置导入。",
                  "Blocks all file writes, command execution, sudo, transfers, container actions, real deploys, and config imports."
                )}
                checked={settings.readOnlyMode}
                danger
                disabled={!isTauri || busy}
                onChange={(v) => void saveSettings({ ...settings, readOnlyMode: v })}
              />
              <SwitchRow
                title={tr("允许使用已保存凭据", "Allow Saved Credentials")}
                description={tr(
                  "关闭后仅可查看主机清单与审计日志，无法发起任何 SSH / SFTP 连接。",
                  "When disabled, only host inventory and audit logs are accessible; all SSH/SFTP connections are blocked."
                )}
                checked={settings.useSavedCredentials}
                disabled={!isTauri || busy}
                onChange={(v) => void saveSettings({ ...settings, useSavedCredentials: v })}
              />
              <SwitchRow
                title={tr("允许执行远程命令 (run_command)", "Allow Remote Commands (run_command)")}
                description={tr(
                  "支持 cwd、环境变量、stdin 与有界输出截断。",
                  "Supports cwd, environment variables, stdin, and bounded output truncation."
                )}
                checked={settings.allowCommands}
                disabled={!isTauri || busy || settings.readOnlyMode}
                onChange={(v) => void saveSettings({ ...settings, allowCommands: v })}
              />
              <SwitchRow
                title={tr("允许 sudo / run_as 提权", "Allow Privilege Escalation (sudo / run_as)")}
                description={tr(
                  "已保存密码仅经 stdin 管道传入 sudo -S，并自动从输出中脱敏。",
                  "Saved passwords are piped via stdin to sudo -S only and redacted from output."
                )}
                checked={settings.allowSudo}
                danger
                disabled={!isTauri || busy || settings.readOnlyMode}
                onChange={(v) => void saveSettings({ ...settings, allowSudo: v })}
              />
              <SwitchRow
                title={tr("允许写入远程文本文件", "Allow Remote File Writes")}
                description={tr(
                  "启用 write_remote_text_file（支持写入前自动生成时间戳备份）。",
                  "Enables write_remote_text_file (with optional timestamped backup before overwriting)."
                )}
                checked={settings.allowFileWrites}
                danger
                disabled={!isTauri || busy || settings.readOnlyMode}
                onChange={(v) => void saveSettings({ ...settings, allowFileWrites: v })}
              />
              <SwitchRow
                title={tr("允许 SFTP 上传 / 下载", "Allow SFTP Transfers")}
                description={tr(
                  "启用 upload_file 与 download_file（默认拒绝覆盖本地已有文件）。",
                  "Enables upload_file and download_file (refuses to overwrite existing local files by default)."
                )}
                checked={settings.allowFileTransfers}
                disabled={!isTauri || busy || settings.readOnlyMode}
                onChange={(v) => void saveSettings({ ...settings, allowFileTransfers: v })}
              />
              <SwitchRow
                title={tr("允许容器启停等高危操作", "Allow Container Lifecycle Actions")}
                description={tr(
                  "启用 docker_container_action（start / stop / restart）。",
                  "Enables docker_container_action (start / stop / restart)."
                )}
                checked={settings.allowDestructiveOps}
                danger
                disabled={!isTauri || busy || settings.readOnlyMode}
                onChange={(v) => void saveSettings({ ...settings, allowDestructiveOps: v })}
              />
              <SwitchRow
                title={tr("允许执行真实发布配方", "Allow Live Deploy Recipes")}
                description={tr(
                  "dry_run 预览始终可用；真实执行必须开启此开关。",
                  "dry_run previews are always allowed; live execution requires this toggle."
                )}
                checked={settings.allowDeployRecipes}
                danger
                disabled={!isTauri || busy || settings.readOnlyMode}
                onChange={(v) => void saveSettings({ ...settings, allowDeployRecipes: v })}
              />
              <SwitchRow
                title={tr("允许应用 ~/.ssh/config 导入", "Allow ~/.ssh/config Import")}
                description={tr(
                  "预览始终可用；写入主机列表必须开启此开关。",
                  "Previews are always allowed; persisting imported hosts requires this toggle."
                )}
                checked={settings.allowConfigImport}
                disabled={!isTauri || busy || settings.readOnlyMode}
                onChange={(v) => void saveSettings({ ...settings, allowConfigImport: v })}
              />
              <SwitchRow
                title={tr("记录 SHA-256 审计哈希链", "SHA-256 Audit Hash Chain")}
                description={tr(
                  "每次远程调用写入 ops-audit.jsonl 并自动脱敏密钥与令牌。",
                  "Appends every remote call to ops-audit.jsonl with secrets and tokens redacted."
                )}
                checked={settings.auditEnabled}
                disabled={!isTauri || busy}
                onChange={(v) => void saveSettings({ ...settings, auditEnabled: v })}
              />
            </div>

            {/* Command Safety Guardrails */}
            <div
              className="rounded-[var(--radius-md)] border p-4 space-y-3"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h3 className="text-body-sm font-semibold text-[var(--text-primary)] m-0 flex items-center gap-1.5">
                    <ShieldCheck className="w-4 h-4 text-[var(--status-ok)]" />
                    {tr("灾难性命令安全护栏", "Destructive Command Guardrails")}
                  </h3>
                  <p className="text-caption text-[var(--text-muted)] m-0 mt-0.5">
                    {tr(
                      "内置拦截 rm -rf /、mkfs、dd 写裸盘、fork 炸弹、chmod 777 / 与 reboot/shutdown；可追加自定义正则或关键字。",
                      "Built-in blocks for rm -rf /, mkfs, raw dd, fork bombs, chmod 777 /, and reboot/shutdown; append custom regexes or keywords below."
                    )}
                  </p>
                </div>
                <input
                  type="checkbox"
                  className="rw-switch"
                  checked={settings.commandGuardrailEnabled}
                  disabled={!isTauri || busy}
                  onChange={(e) =>
                    void saveSettings({ ...settings, commandGuardrailEnabled: e.target.checked })
                  }
                  aria-label={tr("启用灾难性命令安全护栏", "Enable destructive command guardrails")}
                  {...({ switch: "" } as Record<string, string>)}
                />
              </div>

              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={newPattern}
                  onChange={(e) => setNewPattern(e.target.value)}
                  placeholder={tr("添加自定义拦截规则（例如 DROP TABLE 或 helm uninstall）", "Add custom block pattern (e.g. DROP TABLE or helm uninstall)")}
                  className="rw-input flex-1 font-mono-code text-footnote"
                />
                <button
                  type="button"
                  disabled={!isTauri || busy || !newPattern.trim()}
                  onClick={() => {
                    const p = newPattern.trim();
                    if (!p) return;
                    setNewPattern("");
                    void saveSettings({
                      ...settings,
                      extraBlockedPatterns: [...settings.extraBlockedPatterns, p],
                    });
                  }}
                  className="rw-btn text-footnote shrink-0"
                >
                  <Plus className="w-3.5 h-3.5" />
                  {tr("添加规则", "Add Pattern")}
                </button>
              </div>

              {settings.extraBlockedPatterns.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {settings.extraBlockedPatterns.map((pat, idx) => (
                    <span
                      key={`${pat}-${idx}`}
                      className="rw-badge font-mono-code text-caption gap-1.5"
                      style={{
                        backgroundColor: "var(--status-err-soft)",
                        color: "var(--status-err)",
                      }}
                    >
                      <span>{pat}</span>
                      <button
                        type="button"
                        onClick={() =>
                          void saveSettings({
                            ...settings,
                            extraBlockedPatterns: settings.extraBlockedPatterns.filter(
                              (_, i) => i !== idx
                            ),
                          })
                        }
                        className="cursor-pointer hover:opacity-75"
                        aria-label={tr(`移除拦截规则 ${pat}`, `Remove pattern ${pat}`)}
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>

            {/* Per-Host MCP Exposure Matrix */}
            <div
              className="rounded-[var(--radius-md)] border overflow-hidden"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div
                className="px-4 py-2.5 border-b"
                style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
              >
                <h3 className="text-body-sm font-semibold text-[var(--text-primary)] m-0">
                  {tr("主机 MCP 访问授权矩阵", "Host MCP Access Matrix")}
                </h3>
              </div>
              {hosts.length === 0 ? (
                <div className="p-6 text-center text-footnote text-[var(--text-muted)]">
                  {tr("尚未配置远程主机", "No remote hosts configured")}
                </div>
              ) : (
                <div className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
                  {hosts.map((h) => {
                    const allowed = h.mcpAccess !== false;
                    const trusted = trustedHostSet.has(`${h.host.trim().toLowerCase()}:${h.port}`);
                    const blockedJump = (h.jumpHostIds ?? []).some(
                      (jid) => hostById.get(jid)?.mcpAccess === false
                    );
                    return (
                      <div
                        key={h.id}
                        className="px-4 py-2.5 flex items-center justify-between gap-3 flex-wrap"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-footnote font-medium text-[var(--text-primary)] truncate">
                              {h.name}
                            </span>
                            <span className="text-caption font-mono-code text-[var(--text-muted)]">
                              {h.username}@{h.host}:{h.port}
                            </span>
                            <span
                              className="rw-badge text-micro"
                              style={{
                                backgroundColor: trusted
                                  ? "var(--status-ok-soft)"
                                  : "var(--status-warn-soft)",
                                color: trusted ? "var(--status-ok)" : "var(--status-warn)",
                              }}
                            >
                              {trusted
                                ? tr("指纹已信任", "Fingerprint Trusted")
                                : tr("未信任（无头 MCP 将拒绝）", "Untrusted (Headless MCP Blocked)")}
                            </span>
                            {allowed && blockedJump && (
                              <span
                                className="rw-badge text-micro"
                                style={{
                                  backgroundColor: "var(--status-err-soft)",
                                  color: "var(--status-err)",
                                }}
                              >
                                <AlertTriangle className="w-3 h-3" />
                                {tr("经过未授权跳板机", "Uses Unauthorized Jump Host")}
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {isTauri && !trusted && (
                            <button
                              type="button"
                              disabled={testingHostId === h.id}
                              onClick={() => void handleTestAndTrustHost(h.id)}
                              className="rw-btn py-1 px-2 text-micro"
                            >
                              {testingHostId === h.id ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <PlugZap className="w-3 h-3 text-[var(--accent-cyan)]" />
                              )}
                              {tr("测试并建立信任", "Test & Trust")}
                            </button>
                          )}
                          <input
                            type="checkbox"
                            className="rw-switch"
                            checked={allowed}
                            onChange={(e) => void handleHostAccessToggle(h.id, e.target.checked)}
                            aria-label={tr(`允许 MCP 访问主机 ${h.name}`, `Allow MCP access to host ${h.name}`)}
                            {...({ switch: "" } as Record<string, string>)}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Trusted known_hosts Fingerprint Manager */}
            <div
              className="rounded-[var(--radius-md)] border overflow-hidden"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div
                className="px-4 py-2.5 border-b flex items-center justify-between gap-2"
                style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
              >
                <h3 className="text-body-sm font-semibold text-[var(--text-primary)] m-0">
                  {tr("受信任主机密钥 (ops-known-hosts)", "Trusted Host Keys (ops-known-hosts)")}
                </h3>
                <span className="text-micro font-mono-code tabular-nums text-[var(--text-muted)]">
                  {tr(`${knownHosts.length} 条记录`, `${knownHosts.length} entries`)}
                </span>
              </div>
              {knownHosts.length === 0 ? (
                <div className="p-5 text-center text-footnote text-[var(--text-muted)]">
                  {tr(
                    "尚未信任任何 SSH 主机指纹。无头 MCP 严格 fail-closed，请先点击上方「测试并建立信任」。",
                    "No SSH host fingerprints trusted yet. Headless MCP fails closed; click \"Test & Trust\" above first."
                  )}
                </div>
              ) : (
                <div className="overflow-x-auto rw-scroll-x">
                  <table className="w-full border-collapse text-left min-w-[560px]">
                    <caption className="sr-only">{tr("受信任 SSH 主机密钥列表", "Trusted SSH host keys")}</caption>
                    <thead>
                      <tr
                        className="border-b text-caption text-[var(--text-muted)]"
                        style={{
                          backgroundColor: "var(--bg-inset)",
                          borderColor: "var(--border-subtle)",
                        }}
                      >
                        <th scope="col" className="py-2 px-4 font-medium">{tr("主机:端口", "Host:Port")}</th>
                        <th scope="col" className="py-2 px-3 font-medium">{tr("算法", "Algorithm")}</th>
                        <th scope="col" className="py-2 px-3 font-medium">{tr("SHA-256 指纹", "SHA-256 Fingerprint")}</th>
                        <th scope="col" className="py-2 px-4 font-medium text-right">{tr("操作", "Actions")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {knownHosts.map((kh) => {
                        const confirming = confirmRevokeKey === kh.hostPort;
                        return (
                          <tr
                            key={kh.hostPort}
                            className="border-b last:border-b-0 text-footnote"
                            style={{ borderColor: "var(--border-subtle)" }}
                          >
                            <td className="py-2 px-4 font-mono-code tabular-nums text-[var(--text-primary)] whitespace-nowrap">
                              {kh.hostPort}
                            </td>
                            <td className="py-2 px-3 font-mono-code text-caption text-[var(--text-secondary)] whitespace-nowrap">
                              {kh.algorithm}
                            </td>
                            <td className="py-2 px-3 font-mono-code text-caption text-[var(--text-muted)] selectable truncate max-w-[260px]">
                              {kh.fingerprint}
                            </td>
                            <td className="py-2 px-4 text-right whitespace-nowrap">
                              {confirming ? (
                                <span className="inline-flex items-center gap-1">
                                  <button
                                    type="button"
                                    onClick={() => void handleRevokeKnownHost(kh.hostPort)}
                                    className="rw-btn rw-btn-danger py-0.5 px-2 text-micro"
                                  >
                                    {tr("确认撤销", "Confirm Revoke")}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmRevokeKey(null)}
                                    className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-micro"
                                  >
                                    {tr("取消", "Cancel")}
                                  </button>
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setConfirmRevokeKey(kh.hostPort)}
                                  className="rw-btn rw-btn-ghost py-0.5 px-2 text-micro text-[var(--status-err)]"
                                >
                                  {tr("撤销信任", "Revoke")}
                                </button>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Panel 3: Client Setup Snippets */}
        {subPanel === "clients" && (
          <div
            className="rounded-[var(--radius-md)] border overflow-hidden"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <div
              className="px-4 py-2.5 border-b flex items-center justify-between gap-2 flex-wrap"
              style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
            >
              <div className="flex items-center gap-1.5 flex-wrap">
                {(
                  [
                    { id: "claude", label: "Claude Code" },
                    { id: "cursor", label: "Cursor / Windsurf" },
                    { id: "stdio", label: "Codex / Stdio" },
                    { id: "curl", label: tr("cURL 自检", "cURL Check") },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setClientTab(tab.id)}
                    className={`rw-btn py-1 px-2.5 text-caption ${clientTab === tab.id ? "rw-btn-primary" : ""}`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
              <CopySnippetButton
                text={clientSnippets[clientTab].code}
                ariaLabel={tr(`复制 ${clientSnippets[clientTab].title}`, `Copy ${clientSnippets[clientTab].title}`)}
              />
            </div>

            <div className="p-4 space-y-2.5">
              <div className="space-y-0.5">
                <div className="text-body-sm font-semibold text-[var(--text-primary)]">
                  {clientSnippets[clientTab].title}
                </div>
                <div className="text-caption text-[var(--text-muted)]">
                  {clientSnippets[clientTab].desc}
                </div>
              </div>
              <pre
                className="rounded-[var(--radius-sm)] border p-3.5 overflow-x-auto rw-scroll-x font-mono-code text-caption m-0 selectable"
                style={{
                  backgroundColor: "var(--code-bg)",
                  borderColor: "var(--code-border)",
                  color: "var(--code-text)",
                }}
              >
                <code>{clientSnippets[clientTab].code}</code>
              </pre>
              {clientTab === "stdio" && status && !status.stdioBinaryFound && (
                <div
                  className="rounded-[var(--radius-sm)] border px-3 py-2 text-caption"
                  style={{
                    backgroundColor: "var(--status-warn-soft)",
                    borderColor: "var(--status-warn)",
                    color: "var(--status-warn)",
                  }}
                >
                  {lang === "en" ? (
                    <>
                      Could not find <code className="font-mono-code">riffwave-ops-mcp</code> in the current environment. Run{" "}
                      <code className="font-mono-code">cargo build -p core-ops --bin riffwave-ops-mcp</code> or add it to your PATH.
                    </>
                  ) : (
                    <>
                      未在当前环境检测到 <code className="font-mono-code">riffwave-ops-mcp</code> 可执行文件，请先运行{" "}
                      <code className="font-mono-code">cargo build -p core-ops --bin riffwave-ops-mcp</code> 或将其加入系统 PATH。
                    </>
                  )}
                </div>
              )}
              {!revealedToken && clientTab !== "stdio" && (
                <div className="flex items-center gap-2 text-caption text-[var(--text-muted)]">
                  <span>{tr("提示：当前配置片段使用占位符，点击", "Tip: This snippet uses a placeholder. Click")}</span>
                  <button
                    type="button"
                    disabled={!isTauri}
                    onClick={() => void handleRevealToken()}
                    className="underline cursor-pointer text-[var(--accent-cyan)]"
                  >
                    {tr("显示真实令牌", "Reveal Token")}
                  </button>
                  <span>{tr("后即可直接复制使用。", "to insert your actual token before copying.")}</span>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Panel 4: Tool Catalog, Playground & Live Feed */}
        {subPanel === "tools" && (
          <div className="grid grid-cols-1 xl:grid-cols-[1.2fr_1fr] gap-4">
            {/* 17 Tools Catalog */}
            <div
              className="rounded-[var(--radius-md)] border overflow-hidden flex flex-col min-h-0"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div
                className="px-4 py-2.5 border-b flex items-center justify-between"
                style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
              >
                <span className="text-body-sm font-semibold text-[var(--text-primary)]">
                  {tr(`已注册工具 (${status?.tools.length ?? 0})`, `Registered Tools (${status?.tools.length ?? 0})`)}
                </span>
                <span className="text-micro text-[var(--text-muted)]">
                  {tr("点击工具可载入右侧调试台", "Click a tool to load into playground")}
                </span>
              </div>
              <div className="max-h-[420px] overflow-y-auto rw-scroll divide-y" style={{ borderColor: "var(--border-subtle)" }}>
                {(status?.tools ?? []).map((t) => (
                  <button
                    key={t.name}
                    type="button"
                    onClick={() => {
                      setSelectedTool(t.name);
                      if (t.name === "list_hosts" || t.name === "list_audit_log" || t.name === "list_deploy_recipes") {
                        setToolArgsDraft("{}");
                      } else if (hosts[0]) {
                        setToolArgsDraft(JSON.stringify({ host_id: hosts[0].id }, null, 2));
                      }
                    }}
                    className="w-full px-4 py-2.5 text-left hover:bg-[var(--bg-hover)] cursor-pointer space-y-1"
                    style={{
                      backgroundColor: selectedTool === t.name ? "var(--bg-selected)" : undefined,
                    }}
                  >
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <span className="font-mono-code text-footnote font-semibold text-[var(--text-primary)]">
                        {t.name}
                      </span>
                      <div className="flex items-center gap-1">
                        <span
                          className="rw-badge text-micro font-mono-code"
                          style={{
                            backgroundColor: "var(--bg-inset)",
                            color: "var(--text-muted)",
                          }}
                        >
                          {t.category}
                        </span>
                        {t.readOnly ? (
                          <span
                            className="rw-badge text-micro"
                            style={{
                              backgroundColor: "var(--accent-cyan-soft)",
                              color: "var(--accent-cyan)",
                            }}
                          >
                            {tr("只读", "Read-only")}
                          </span>
                        ) : t.destructive ? (
                          <span
                            className="rw-badge text-micro"
                            style={{
                              backgroundColor: "var(--status-warn-soft)",
                              color: "var(--status-warn)",
                            }}
                          >
                            {tr("写入/高危", "Write / Risky")}
                          </span>
                        ) : null}
                        <span
                          className="rw-badge text-micro"
                          style={{
                            backgroundColor: t.enabled
                              ? "var(--status-ok-soft)"
                              : "var(--status-err-soft)",
                            color: t.enabled ? "var(--status-ok)" : "var(--status-err)",
                          }}
                        >
                          {t.enabled ? tr("已放行", "Allowed") : tr("受限", "Blocked")}
                        </span>
                      </div>
                    </div>
                    <div className="text-caption text-[var(--text-muted)] line-clamp-2">
                      {t.blockedReason ? tr(`策略提示：${t.blockedReason} · `, `Policy: ${t.blockedReason} · `) : ""}
                      {t.description}
                    </div>
                  </button>
                ))}
              </div>
            </div>

            {/* Right Column: Playground + Live Stream */}
            <div className="space-y-4">
              <div
                className="rounded-[var(--radius-md)] border p-4 space-y-2.5"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  borderColor: "var(--border-subtle)",
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-body-sm font-semibold text-[var(--text-primary)]">
                    {tr("调试台", "Playground")} · <code className="font-mono-code text-footnote">{selectedTool}</code>
                  </span>
                  <button
                    type="button"
                    disabled={!isTauri || toolRunning}
                    onClick={() => void handleRunPlayground()}
                    className="rw-btn rw-btn-primary py-1 px-2.5 text-caption"
                  >
                    {toolRunning ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Play className="w-3.5 h-3.5" />
                    )}
                    {tr("调用测试", "Run Tool")}
                  </button>
                </div>
                <textarea
                  rows={4}
                  value={toolArgsDraft}
                  onChange={(e) => setToolArgsDraft(e.target.value)}
                  className="rw-input w-full font-mono-code text-caption"
                  aria-label={tr("MCP 工具 JSON 参数", "MCP tool JSON arguments")}
                />
                {toolResult && (
                  <pre
                    className="max-h-44 overflow-auto rw-scroll rounded-[var(--radius-sm)] border p-2.5 font-mono-code text-caption m-0 selectable"
                    style={{
                      backgroundColor: "var(--code-bg)",
                      borderColor: toolResult.ok ? "var(--status-ok)" : "var(--status-err)",
                      color: toolResult.ok ? "var(--code-text)" : "var(--status-err)",
                    }}
                  >
                    <code>{toolResult.text}</code>
                  </pre>
                )}
              </div>

              <div
                className="rounded-[var(--radius-md)] border overflow-hidden"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  borderColor: "var(--border-subtle)",
                }}
              >
                <div
                  className="px-4 py-2 border-b flex items-center justify-between"
                  style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
                >
                  <span className="text-footnote font-semibold text-[var(--text-primary)]">
                    {tr(`实时调用流 (${mergedEvents.length})`, `Live Call Feed (${mergedEvents.length})`)}
                  </span>
                </div>
                {mergedEvents.length === 0 ? (
                  <div className="p-4 text-center text-caption text-[var(--text-muted)]">
                    {tr("暂无 MCP 调用记录", "No MCP tool calls yet")}
                  </div>
                ) : (
                  <div className="max-h-48 overflow-y-auto rw-scroll divide-y" style={{ borderColor: "var(--border-subtle)" }}>
                    {mergedEvents.map((ev) => (
                      <div key={ev.id} className="px-3.5 py-2 text-caption space-y-0.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="flex items-center gap-1.5 font-mono-code font-medium text-[var(--text-primary)]">
                            {ev.ok ? (
                              <CheckCircle2 className="w-3 h-3 text-[var(--status-ok)] shrink-0" />
                            ) : (
                              <XCircle className="w-3 h-3 text-[var(--status-err)] shrink-0" />
                            )}
                            {ev.tool}
                          </span>
                          <span className="font-mono-code tabular-nums text-micro text-[var(--text-muted)]">
                            {ev.transport} · {ev.durationMs}ms
                          </span>
                        </div>
                        <div className="font-mono-code text-micro text-[var(--text-muted)] truncate">
                          {ev.hostLabel ? `${ev.hostLabel} · ` : ""}
                          {ev.error || ev.summary}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
