import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  Loader2,
  Play,
  PlugZap,
  RefreshCw,
  RotateCcw,
  Shield,
  ShieldAlert,
  Square,
  Terminal,
  Wrench,
} from "lucide-react";
import { SegmentedTabs, WebPreviewNoticeCard, type SegmentedTabItem } from "@/components/workspaces/deploy-ops/OpsEmptyStates";
import { useI18n } from "@/lib/i18n";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  DbConnectionProfileDto,
  DbMcpAuthMode,
  DbMcpCallEventDto,
  DbMcpSettingsDto,
  DbMcpStatusDto,
  DbSchemaTreeDto,
} from "@/types/riffwave";

type McpSubPanel = "server" | "policy" | "clients" | "tools";
type ClientTab = "claude" | "cursor" | "stdio" | "curl";

interface DbMcpServerViewProps {
  isTauri: boolean;
  connections: DbConnectionProfileDto[];
  schemaTree?: DbSchemaTreeDto | null;
  liveEvents: DbMcpCallEventDto[];
  onConnectionsUpdated: (list: DbConnectionProfileDto[]) => void;
  onOpenAuditLog?: () => void;
  onNotify: (kind: "success" | "info" | "warn" | "error", title: string, detail?: string) => void;
}

function buildMcpToolTemplate(
  toolName: string,
  connId: string,
  dbName: string,
  tableName: string
): Record<string, unknown> {
  switch (toolName) {
    case "list_connections":
      return {};
    case "query_audit_log":
      return { limit: 20 };
    case "test_connection":
    case "get_server_metrics":
      return { connection_id: connId };
    case "get_schema_tree":
      return { connection_id: connId, database: dbName || undefined };
    case "describe_table":
      return { connection_id: connId, database: dbName || undefined, table: tableName };
    case "fetch_table_data":
      return { connection_id: connId, database: dbName || undefined, table: tableName, limit: 20, offset: 0 };
    case "run_query":
    case "explain_query":
      return { connection_id: connId, database: dbName || undefined, query: `SELECT * FROM ${tableName} LIMIT 10;` };
    case "mutate_row":
      return { connection_id: connId, table: tableName, mutation: { op: "update", primary_key: { id: 1 }, changes: {} } };
    case "redis_scan":
      return { connection_id: connId, db_index: 0, pattern: "*", count: 50 };
    case "redis_command":
      return { connection_id: connId, db_index: 0, command: "PING" };
    case "mongo_find":
      return { connection_id: connId, database: dbName || "test", collection: tableName, filter: {}, limit: 20 };
    default:
      return { connection_id: connId };
  }
}

function CopyBtn({ text, label }: { text: string; label?: string }) {
  const { tr } = useI18n();
  const displayLabel = label ?? tr("复制", "Copy");
  const [ok, setOk] = useState(false);
  const timerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard
          .writeText(text)
          .then(() => {
            setOk(true);
            if (timerRef.current !== null) window.clearTimeout(timerRef.current);
            timerRef.current = window.setTimeout(() => setOk(false), 1500);
          })
          .catch(() => {});
      }}
      className="rw-btn py-1 px-2 text-caption shrink-0"
    >
      {ok ? <Check className="w-3.5 h-3.5 text-[var(--status-ok)]" /> : <Copy className="w-3.5 h-3.5" />}
      {ok ? tr("已复制", "Copied") : displayLabel}
    </button>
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
      className="flex items-start justify-between gap-3 rounded-[var(--radius-sm)] border px-3 py-2.5 cursor-pointer hover:bg-[var(--bg-hover)]"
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

export function DbMcpServerView({
  isTauri,
  connections,
  schemaTree = null,
  liveEvents,
  onConnectionsUpdated,
  onOpenAuditLog,
  onNotify,
}: DbMcpServerViewProps) {
  const { tr } = useI18n();
  const [status, setStatus] = useState<DbMcpStatusDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [subPanel, setSubPanel] = useState<McpSubPanel>("server");
  const [clientTab, setClientTab] = useState<ClientTab>("claude");
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [bindDraft, setBindDraft] = useState("127.0.0.1:28766");
  const [selectedTool, setSelectedTool] = useState("list_connections");
  const [toolArgsDraft, setToolArgsDraft] = useState("{}");
  const [toolRunning, setToolRunning] = useState(false);
  const [toolResult, setToolResult] = useState<{ ok: boolean; text: string } | null>(null);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    try {
      const st = await riffwaveApi.dbMcpGetStatus();
      setStatus(st);
      setBindDraft(st.settings.httpBind || "127.0.0.1:28766");
    } catch (err) {
      onNotify("warn", tr("读取 DB MCP 状态失败", "Failed to load DB MCP status"), err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [onNotify, tr]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const saveSettings = async (next: DbMcpSettingsDto, msg?: string) => {
    setBusy(true);
    try {
      const updated = await riffwaveApi.dbMcpUpdateSettings(next);
      setStatus(updated);
      setBindDraft(updated.settings.httpBind);
      if (msg) onNotify("success", msg);
    } catch (err) {
      onNotify("error", tr("保存 DB MCP 设置失败", "Failed to save DB MCP settings"), err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleServer = async () => {
    if (!status) return;
    setBusy(true);
    try {
      const updated = status.running
        ? await riffwaveApi.dbMcpStopServer()
        : await riffwaveApi.dbMcpStartServer();
      setStatus(updated);
      onNotify(
        "success",
        updated.running ? tr("DB MCP Streamable HTTP 服务已启动", "DB MCP Streamable HTTP server started") : tr("DB MCP 服务已停止", "DB MCP server stopped"),
        updated.running ? updated.endpointUrl : undefined
      );
    } catch (err) {
      onNotify("error", status.running ? tr("停止失败", "Failed to stop") : tr("启动失败", "Failed to start"), err instanceof Error ? err.message : String(err));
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
        current = await riffwaveApi.dbMcpStartServer();
        setStatus(current);
      }
      const token = revealedToken ?? (await riffwaveApi.dbMcpRevealToken());
      setRevealedToken(token);
      await riffwaveApi.upsertMcpServer({
        id: "riffwave-db-mcp",
        name: "RiffWave DB",
        enabled: true,
        transport: {
          kind: "streamable_http",
          url: current.endpointUrl,
          headers: { Authorization: `Bearer ${token}` },
        },
        timeoutMs: 30000,
        instructions: "RiffWave built-in pure-Rust multi-database MCP server (read-only by default).",
        source: "riffwave-db",
      });
      const probed = await riffwaveApi.probeMcpServer("riffwave-db-mcp").catch(() => null);
      if (probed?.state === "connected") {
        onNotify("success", tr("已接入 AI Studio 并验证连通", "Connected to AI Studio & verified"), tr(`已发现 ${probed.tools.length} 个数据库工具`, `Discovered ${probed.tools.length} database tools`));
      } else {
        onNotify("success", tr("已写入 AI Studio MCP 配置", "Saved AI Studio MCP config"), current.endpointUrl);
      }
    } catch (err) {
      onNotify("error", tr("接入 AI Studio 失败", "Failed to connect to AI Studio"), err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRunPlayground = async () => {
    setToolRunning(true);
    setToolResult(null);
    let parsed: Record<string, unknown> = {};
    try {
      parsed = toolArgsDraft.trim() ? (JSON.parse(toolArgsDraft) as Record<string, unknown>) : {};
    } catch (err) {
      setToolResult({ ok: false, text: tr(`JSON 解析失败：${err instanceof Error ? err.message : String(err)}`, `JSON parse error: ${err instanceof Error ? err.message : String(err)}`) });
      setToolRunning(false);
      return;
    }
    try {
      const res = await riffwaveApi.dbMcpTestTool(selectedTool, parsed);
      setToolResult({ ok: true, text: JSON.stringify(res, null, 2) });
      void loadStatus();
    } catch (err) {
      setToolResult({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setToolRunning(false);
    }
  };

  const mergedEvents = useMemo(() => {
    const map = new Map<string, DbMcpCallEventDto>();
    for (const ev of liveEvents) map.set(ev.id, ev);
    for (const ev of status?.recentCalls ?? []) {
      if (ev?.id && !map.has(ev.id)) map.set(ev.id, ev);
    }
    return Array.from(map.values())
      .sort((a, b) => (b.ts ?? "").localeCompare(a.ts ?? ""))
      .slice(0, 50);
  }, [liveEvents, status?.recentCalls]);

  if (loading && !status) {
    return (
      <div className="flex-1 flex items-center justify-center text-footnote text-[var(--text-muted)]">
        <Loader2 className="w-4 h-4 animate-spin mr-2" />
        {tr("正在加载 DB MCP 服务控制台...", "Loading DB MCP server console...")}
      </div>
    );
  }

  const settings = status?.settings;
  const endpointUrl = status?.endpointUrl || "http://127.0.0.1:28766/mcp";
  const tokenSnippet = revealedToken || "<YOUR_DB_MCP_TOKEN>";
  const stdioBin = status?.stdioBinaryPath || "riffwave-db-mcp";
  const dataDirHint = status?.dataDir || "<RIFFWAVE_DATA_DIR>";

  const snippets: Record<ClientTab, { title: string; code: string }> = {
    claude: {
      title: "Claude Code CLI",
      code: `claude mcp add --transport http riffwave-db ${endpointUrl} \\\n  --header "Authorization: Bearer ${tokenSnippet}"`,
    },
    cursor: {
      title: "Cursor / Windsurf (.mcp.json)",
      code: JSON.stringify(
        {
          mcpServers: {
            "riffwave-db": {
              url: endpointUrl,
              headers: { Authorization: `Bearer ${tokenSnippet}` },
            },
          },
        },
        null,
        2
      ),
    },
    stdio: {
      title: tr("Codex / 桌面端 (Stdio 模式)", "Codex / Desktop (Stdio)"),
      code: JSON.stringify(
        {
          mcpServers: {
            "riffwave-db": {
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
      title: tr("cURL 自检", "cURL Check"),
      code: `curl -i -X POST ${endpointUrl} \\\n  -H "Authorization: Bearer ${tokenSnippet}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`,
    },
  };

  const panelTabs: ReadonlyArray<SegmentedTabItem<McpSubPanel>> = [
    { id: "server", label: tr("服务与认证", "Server & Auth"), icon: PlugZap },
    { id: "policy", label: tr("安全闸门与授权", "Safety & Access"), icon: Shield },
    { id: "clients", label: tr("客户端接入", "Client Setup"), icon: Terminal },
    { id: "tools", label: tr("工具与调试台", "Tools & Playground"), icon: Wrench, badge: status?.tools?.length ?? 14 },
  ];

  return (
    <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-5 space-y-4">
      {!isTauri && (
        <WebPreviewNoticeCard
          compact
          featureTitle={tr("DB MCP 服务控制中心", "DB MCP Control Center")}
          featureDescription={tr(
            "嵌入式 Streamable HTTP 服务（默认端口 28766）、AES 令牌轮换与 14 项数据库 MCP 工具调试台需在 Tauri 桌面端启用。",
            "The embedded Streamable HTTP server (default port 28766), AES token rotation, and 14-tool DB MCP playground require the Tauri desktop app."
          )}
        />
      )}

      {/* Status Banner */}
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
                style={{ backgroundColor: status?.running ? "var(--status-ok)" : "var(--text-muted)" }}
              />
              <h2 className="text-body font-semibold text-[var(--text-primary)] m-0">
                RiffWave DB MCP Server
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
                  style={{ backgroundColor: "var(--status-warn-soft)", color: "var(--status-warn)" }}
                >
                  <ShieldAlert className="w-3 h-3" />
                  {tr("默认只读模式", "Read-Only by Default")}
                </span>
              )}
            </div>
            <div className="text-caption font-mono-code text-[var(--text-muted)] selectable">
              {endpointUrl} · {settings?.authMode === "oauth_jwks" ? "OAuth 2.1 RS256" : "Bearer Token"} · MCP 2025-11-25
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
                      ? tr("已开启只读保护", "Read-only protection enabled")
                      : tr("已解除只读保护（仍受写入/DDL 策略约束）", "Read-only protection lifted (write/DDL policies still apply)")
                  )
                }
                className="rw-btn text-footnote"
              >
                <ShieldAlert className="w-3.5 h-3.5" />
                {settings.readOnlyMode ? tr("解除只读", "Unlock Writes") : tr("只读熔断", "Force Read-Only")}
              </button>
            )}
            {isTauri && (
              <>
                <button type="button" disabled={busy} onClick={() => void handleConnectAiStudio()} className="rw-btn text-footnote">
                  <PlugZap className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />
                  {tr("一键接入 AI Studio", "Connect AI Studio")}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleToggleServer()}
                  className={`rw-btn text-footnote ${status?.running ? "rw-btn-danger" : "rw-btn-primary"}`}
                >
                  {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : status?.running ? <Square className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                  {status?.running ? tr("停止服务", "Stop Server") : tr("启动 HTTP 服务", "Start HTTP Server")}
                </button>
              </>
            )}
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-2.5 border-t" style={{ borderColor: "var(--border-subtle)" }}>
          {[
            { label: tr("活跃会话", "Active Sessions"), value: String(status?.activeSessions ?? 0) },
            { label: tr("累计调用", "Total Calls"), value: String(status?.totalToolCalls ?? 0) },
            { label: tr("已授权连接", "Exposed Connections"), value: `${status?.exposedConnectionsCount ?? 0} / ${status?.connectionsCount ?? connections.length}` },
            { label: tr("可用工具", "Enabled Tools"), value: `${(status?.tools ?? []).filter((t) => t.enabled).length} / ${status?.tools?.length ?? 14}` },
          ].map((m) => (
            <div key={m.label} className="rounded-[var(--radius-sm)] border px-3 py-2" style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}>
              <div className="text-micro text-[var(--text-muted)]">{m.label}</div>
              <div className="text-title font-semibold font-mono-code tabular-nums text-[var(--text-primary)]">{m.value}</div>
            </div>
          ))}
        </div>
      </section>

      <div className="flex items-center justify-between gap-2 flex-wrap">
        <SegmentedTabs items={panelTabs} activeId={subPanel} onChange={setSubPanel} ariaLabel={tr("DB MCP 分区切换", "DB MCP sections")} />
        <div className="flex items-center gap-1.5">
          {onOpenAuditLog && (
            <button type="button" onClick={onOpenAuditLog} className="rw-btn py-1 px-2.5 text-footnote">
              <Shield className="w-3.5 h-3.5 text-[var(--status-ok)]" />
              {tr("完整审计日志", "Full Audit Log")}
            </button>
          )}
          <button type="button" onClick={() => void loadStatus()} className="rw-btn py-1 px-2.5 text-footnote">
            <RefreshCw className="w-3.5 h-3.5" />
            {tr("刷新状态", "Refresh")}
          </button>
        </div>
      </div>

      {subPanel === "server" && settings && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <SwitchRow
              title={tr("启用 RiffWave DB MCP", "Enable RiffWave DB MCP")}
              description={tr("总开关。关闭后立即拒绝所有外部与内部 DB MCP 请求。", "Master switch. Rejects all external and internal DB MCP requests immediately when off.")}
              checked={settings.enabled}
              disabled={!isTauri || busy}
              onChange={(v) => void saveSettings({ ...settings, enabled: v })}
            />
            <SwitchRow
              title={tr("随桌面端自动启动 HTTP 服务", "Auto-start HTTP Server")}
              description={tr("每次启动 RiffWave 时自动监听本地回环地址。", "Automatically listen on localhost when RiffWave starts.")}
              checked={settings.autoStartHttp}
              disabled={!isTauri || busy}
              onChange={(v) => void saveSettings({ ...settings, autoStartHttp: v })}
            />
          </div>

          <div className="rounded-[var(--radius-md)] border p-4 space-y-3" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="space-y-1.5 block">
                <span className="text-footnote font-medium text-[var(--text-secondary)] block">{tr("监听地址", "Bind Address")}</span>
                <input
                  type="text"
                  value={bindDraft}
                  onChange={(e) => setBindDraft(e.target.value)}
                  className="rw-input w-full font-mono-code tabular-nums"
                />
              </label>
              <label className="space-y-1.5 block">
                <span className="text-footnote font-medium text-[var(--text-secondary)] block">{tr("鉴权模式", "Auth Mode")}</span>
                <select
                  value={settings.authMode}
                  onChange={(e) => void saveSettings({ ...settings, authMode: e.target.value as DbMcpAuthMode })}
                  disabled={!isTauri || busy}
                  className="rw-input w-full"
                >
                  <option value="bearer_token">{tr("本地 Bearer Token（常量时间比对）", "Local Bearer Token (constant-time)")}</option>
                  <option value="oauth_jwks">{tr("外部 OAuth 2.1 RS256 JWKS", "External OAuth 2.1 RS256 JWKS")}</option>
                </select>
              </label>
            </div>

            {settings.authMode === "bearer_token" && (
              <div className="rounded-[var(--radius-sm)] border p-3 space-y-2" style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}>
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="text-caption text-[var(--text-secondary)]">{tr("Bearer Token（AES-256-GCM 加密持久化）", "Bearer Token (AES-256-GCM encrypted)")}</span>
                  <div className="flex items-center gap-1.5">
                    {isTauri && (
                      <button
                        type="button"
                        onClick={() => {
                          if (revealedToken) setRevealedToken(null);
                          else void riffwaveApi.dbMcpRevealToken().then(setRevealedToken);
                        }}
                        className="rw-btn py-1 px-2 text-caption"
                      >
                        {revealedToken ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                        {revealedToken ? tr("隐藏", "Hide") : tr("显示", "Reveal")}
                      </button>
                    )}
                    {revealedToken && <CopyBtn text={revealedToken} />}
                    {isTauri && (
                      confirmRotate ? (
                        <button
                          type="button"
                          onClick={() => {
                            void riffwaveApi.dbMcpRotateToken().then((u) => {
                              setStatus(u);
                              setRevealedToken(null);
                              setConfirmRotate(false);
                              onNotify("success", tr("已轮换 DB MCP Bearer Token", "Rotated DB MCP Bearer Token"));
                            });
                          }}
                          className="rw-btn rw-btn-danger py-1 px-2 text-caption"
                        >
                          {tr("确认轮换", "Confirm Rotate")}
                        </button>
                      ) : (
                        <button type="button" onClick={() => setConfirmRotate(true)} className="rw-btn py-1 px-2 text-caption">
                          <RotateCcw className="w-3.5 h-3.5" />
                          {tr("轮换", "Rotate")}
                        </button>
                      )
                    )}
                  </div>
                </div>
                <div className="font-mono-code text-caption text-[var(--text-primary)] break-all selectable">
                  {revealedToken || settings.bearerTokenPreview || tr("未生成", "Not generated")}
                </div>
              </div>
            )}

            {isTauri && (
              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void saveSettings({ ...settings, httpBind: bindDraft.trim() }, tr("已保存监听配置", "Saved bind configuration"))}
                  className="rw-btn rw-btn-primary text-footnote"
                >
                  {tr("保存配置", "Save Config")}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {subPanel === "policy" && settings && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <SwitchRow
              title={tr("只读安全模式（默认开启）", "Read-Only Safety Mode (Default On)")}
              description={tr("开启后仅允许只读 SELECT / SCAN / find / EXPLAIN，阻断一切写操作。", "Allows only read-only SELECT / SCAN / find / EXPLAIN; blocks all writes.")}
              checked={settings.readOnlyMode}
              danger
              disabled={!isTauri || busy}
              onChange={(v) => void saveSettings({ ...settings, readOnlyMode: v })}
            />
            <SwitchRow
              title={tr("允许写入 DML (INSERT / UPDATE / DELETE)", "Allow DML Writes (INSERT / UPDATE / DELETE)")}
              description={tr("需先关闭只读安全模式且目标连接未加只读锁。", "Requires disabling read-only mode and an unlocked connection.")}
              checked={settings.allowWriteQueries}
              danger
              disabled={!isTauri || busy}
              onChange={(v) => void saveSettings({ ...settings, allowWriteQueries: v })}
            />
            <SwitchRow
              title={tr("允许非破坏性 DDL (CREATE / ALTER)", "Allow Non-Destructive DDL (CREATE / ALTER)")}
              description={tr("DROP / TRUNCATE / FLUSHALL 等高危命令始终被 MCP 强制拦截。", "Destructive commands like DROP / TRUNCATE / FLUSHALL are always blocked.")}
              checked={settings.allowDdl}
              danger
              disabled={!isTauri || busy}
              onChange={(v) => void saveSettings({ ...settings, allowDdl: v })}
            />
            <SwitchRow
              title={tr("启用 SQL / 命令护栏与审计链", "Enable Guardrails & Audit Chain")}
              description={tr("记录全部 MCP 调用至 SHA-256 哈希链日志 db-audit.jsonl。", "Logs all MCP calls to the SHA-256 hash-chained db-audit.jsonl.")}
              checked={settings.auditEnabled}
              disabled={!isTauri || busy}
              onChange={(v) => void saveSettings({ ...settings, auditEnabled: v })}
            />
          </div>

          <section className="rounded-[var(--radius-md)] border p-4 space-y-2.5" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}>
            <h3 className="text-body-sm font-semibold m-0">{tr("按连接授权 MCP 访问", "Per-Connection MCP Access")}</h3>
            {connections.length === 0 ? (
              <div className="text-caption text-[var(--text-muted)]">{tr("暂无数据库连接配置。", "No database connections configured.")}</div>
            ) : (
              <div className="space-y-1.5">
                {connections.map((c) => (
                  <div
                    key={c.id}
                    className="flex items-center justify-between gap-2 rounded-[var(--radius-sm)] border px-3 py-2"
                    style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
                  >
                    <div className="min-w-0">
                      <div className="text-footnote font-medium text-[var(--text-primary)] truncate">{c.name}</div>
                      <div className="text-micro font-mono-code text-[var(--text-muted)]">
                        {c.engine} · {c.environment} {c.readOnly ? tr("· 只读锁", "· Read-Only") : ""}
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      className="rw-switch"
                      checked={c.mcpAccess !== false}
                      onChange={(e) => {
                        void riffwaveApi
                          .dbMcpSetConnectionAccess(c.id, e.target.checked)
                          .then((list) => {
                            onConnectionsUpdated(list);
                            void loadStatus();
                          });
                      }}
                      {...({ switch: "" } as Record<string, string>)}
                    />
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {subPanel === "clients" && (
        <div className="rounded-[var(--radius-md)] border p-4 space-y-3" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}>
          <div className="flex items-center gap-1.5 flex-wrap">
            {(["claude", "cursor", "stdio", "curl"] as const).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setClientTab(t)}
                className="rw-btn py-1 px-2.5 text-caption"
                style={{
                  backgroundColor: clientTab === t ? "var(--bg-selected)" : "transparent",
                  borderColor: clientTab === t ? "var(--border-default)" : "var(--border-subtle)",
                }}
              >
                {snippets[t].title}
              </button>
            ))}
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-footnote font-medium text-[var(--text-primary)]">{snippets[clientTab].title}</span>
            <CopyBtn text={snippets[clientTab].code} />
          </div>
          <pre
            className="m-0 p-3 rounded-[var(--radius-sm)] border font-mono-code text-caption whitespace-pre-wrap selectable overflow-auto"
            style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--code-border)", color: "var(--code-text)" }}
          >
            {snippets[clientTab].code}
          </pre>
        </div>
      )}

      {subPanel === "tools" && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="rounded-[var(--radius-md)] border p-4 space-y-2" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}>
            <h3 className="text-body-sm font-semibold m-0">{tr("14 项 DB MCP 工具", "14 DB MCP Tools")}</h3>
            <div className="space-y-1.5 max-h-[380px] overflow-y-auto rw-scroll">
              {(status?.tools ?? []).map((t) => (
                <button
                  key={t.name}
                  type="button"
                  onClick={() => {
                    setSelectedTool(t.name);
                    const firstConn = connections[0];
                    const firstDb = firstConn?.database || schemaTree?.databases[0]?.name || "";
                    const firstTable =
                      schemaTree?.databases[0]?.schemas[0]?.tables[0]?.name || "users";
                    setToolArgsDraft(
                      JSON.stringify(
                        buildMcpToolTemplate(t.name, firstConn?.id || "", firstDb, firstTable),
                        null,
                        2
                      )
                    );
                  }}
                  className="w-full text-left rounded-[var(--radius-sm)] border px-3 py-2 hover:bg-[var(--bg-hover)] cursor-pointer space-y-0.5"
                  style={{
                    backgroundColor: selectedTool === t.name ? "var(--bg-selected)" : "var(--bg-inset)",
                    borderColor: selectedTool === t.name ? "var(--accent-primary)" : "var(--border-subtle)",
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono-code text-caption font-semibold text-[var(--text-primary)]">{t.name}</span>
                    <span className="rw-badge text-micro" style={{ backgroundColor: "var(--bg-elevated)", color: t.readOnly ? "var(--status-ok)" : "var(--status-warn)" }}>
                      {t.readOnly ? tr("只读", "Read-Only") : tr("受护栏", "Guarded")}
                    </span>
                  </div>
                  <div className="text-micro text-[var(--text-muted)]">{t.description}</div>
                </button>
              ))}
            </div>
          </div>

          <div className="rounded-[var(--radius-md)] border p-4 space-y-3" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}>
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono-code text-footnote font-semibold">{selectedTool}</span>
              <button
                type="button"
                disabled={!isTauri || toolRunning}
                onClick={() => void handleRunPlayground()}
                className="rw-btn rw-btn-primary py-1 px-3 text-caption"
              >
                {toolRunning ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                {tr("调用测试", "Run Tool")}
              </button>
            </div>
            <textarea
              value={toolArgsDraft}
              onChange={(e) => setToolArgsDraft(e.target.value)}
              className="rw-input w-full h-[140px] font-mono-code text-caption p-2.5"
            />
            {toolResult && (
              <pre
                className="m-0 p-3 rounded-[var(--radius-sm)] border font-mono-code text-caption max-h-[200px] overflow-auto rw-scroll selectable"
                style={{
                  backgroundColor: "var(--code-bg)",
                  borderColor: toolResult.ok ? "var(--code-border)" : "var(--status-err)",
                  color: toolResult.ok ? "var(--code-text)" : "var(--status-err)",
                }}
              >
                {toolResult.text}
              </pre>
            )}

            {mergedEvents.length > 0 && (
              <div className="space-y-1.5 pt-2 border-t" style={{ borderColor: "var(--border-subtle)" }}>
                <div className="text-caption font-medium text-[var(--text-secondary)]">{tr("最近调用日志", "Recent Calls")}</div>
                <div className="space-y-1 max-h-[130px] overflow-y-auto rw-scroll">
                  {mergedEvents.slice(0, 12).map((ev) => (
                    <div
                      key={ev.id}
                      className="text-micro font-mono-code flex items-center justify-between gap-2 px-2 py-1 rounded"
                      style={{ backgroundColor: "var(--bg-inset)" }}
                    >
                      <span className="truncate">
                        <span style={{ color: ev.ok ? "var(--status-ok)" : "var(--status-err)" }}>
                          {ev.ok ? "OK" : "ERR"}
                        </span>{" "}
                        {ev.tool}
                      </span>
                      <span className="text-[var(--text-muted)] tabular-nums shrink-0">{ev.durationMs}ms</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
