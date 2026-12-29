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

function CopyBtn({ text, label = "复制" }: { text: string; label?: string }) {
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
      {ok ? "已复制" : label}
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
      onNotify("warn", "读取 DB MCP 状态失败", err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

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
      onNotify("error", "保存 DB MCP 设置失败", err instanceof Error ? err.message : String(err));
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
        updated.running ? "DB MCP Streamable HTTP 服务已启动" : "DB MCP 服务已停止",
        updated.running ? updated.endpointUrl : undefined
      );
    } catch (err) {
      onNotify("error", status.running ? "停止失败" : "启动失败", err instanceof Error ? err.message : String(err));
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
        onNotify("success", "已接入 AI Studio 并验证连通", `已发现 ${probed.tools.length} 个数据库工具`);
      } else {
        onNotify("success", "已写入 AI Studio MCP 配置", current.endpointUrl);
      }
    } catch (err) {
      onNotify("error", "接入 AI Studio 失败", err instanceof Error ? err.message : String(err));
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
      setToolResult({ ok: false, text: `JSON 解析失败：${err instanceof Error ? err.message : String(err)}` });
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
        正在加载 DB MCP 服务控制台...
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
      title: "Codex / 桌面端 (Stdio 模式)",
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
      title: "cURL 自检",
      code: `curl -i -X POST ${endpointUrl} \\\n  -H "Authorization: Bearer ${tokenSnippet}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`,
    },
  };

  const panelTabs: ReadonlyArray<SegmentedTabItem<McpSubPanel>> = [
    { id: "server", label: "服务与认证", icon: PlugZap },
    { id: "policy", label: "安全闸门与授权", icon: Shield },
    { id: "clients", label: "客户端接入", icon: Terminal },
    { id: "tools", label: "工具与调试台", icon: Wrench, badge: status?.tools?.length ?? 14 },
  ];

  return (
    <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-5 space-y-4">
      {!isTauri && (
        <WebPreviewNoticeCard
          compact
          featureTitle="DB MCP 服务控制中心"
          featureDescription="嵌入式 Streamable HTTP 服务（默认端口 28766）、AES 令牌轮换与 14 项数据库 MCP 工具调试台需在 Tauri 桌面端启用。"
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
                {status?.running ? "运行中" : "已停止"}
              </span>
              {settings?.readOnlyMode && (
                <span
                  className="rw-badge text-micro font-medium"
                  style={{ backgroundColor: "var(--status-warn-soft)", color: "var(--status-warn)" }}
                >
                  <ShieldAlert className="w-3 h-3" />
                  默认只读模式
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
                    !settings.readOnlyMode ? "已开启只读保护" : "已解除只读保护（仍受写入/DDL 策略约束）"
                  )
                }
                className="rw-btn text-footnote"
              >
                <ShieldAlert className="w-3.5 h-3.5" />
                {settings.readOnlyMode ? "解除只读" : "只读熔断"}
              </button>
            )}
            {isTauri && (
              <>
                <button type="button" disabled={busy} onClick={() => void handleConnectAiStudio()} className="rw-btn text-footnote">
                  <PlugZap className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />
                  一键接入 AI Studio
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleToggleServer()}
                  className={`rw-btn text-footnote ${status?.running ? "rw-btn-danger" : "rw-btn-primary"}`}
                >
                  {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : status?.running ? <Square className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                  {status?.running ? "停止服务" : "启动 HTTP 服务"}
                </button>
              </>
            )}
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-2.5 border-t" style={{ borderColor: "var(--border-subtle)" }}>
          {[
            { label: "活跃会话", value: String(status?.activeSessions ?? 0) },
            { label: "累计调用", value: String(status?.totalToolCalls ?? 0) },
            { label: "已授权连接", value: `${status?.exposedConnectionsCount ?? 0} / ${status?.connectionsCount ?? connections.length}` },
            { label: "可用工具", value: `${(status?.tools ?? []).filter((t) => t.enabled).length} / ${status?.tools?.length ?? 14}` },
          ].map((m) => (
            <div key={m.label} className="rounded-[var(--radius-sm)] border px-3 py-2" style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}>
              <div className="text-micro text-[var(--text-muted)]">{m.label}</div>
              <div className="text-title font-semibold font-mono-code tabular-nums text-[var(--text-primary)]">{m.value}</div>
            </div>
          ))}
        </div>
      </section>

      <div className="flex items-center justify-between gap-2 flex-wrap">
        <SegmentedTabs items={panelTabs} activeId={subPanel} onChange={setSubPanel} ariaLabel="DB MCP 分区切换" />
        <div className="flex items-center gap-1.5">
          {onOpenAuditLog && (
            <button type="button" onClick={onOpenAuditLog} className="rw-btn py-1 px-2.5 text-footnote">
              <Shield className="w-3.5 h-3.5 text-[var(--status-ok)]" />
              完整审计日志
            </button>
          )}
          <button type="button" onClick={() => void loadStatus()} className="rw-btn py-1 px-2.5 text-footnote">
            <RefreshCw className="w-3.5 h-3.5" />
            刷新状态
          </button>
        </div>
      </div>

      {subPanel === "server" && settings && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <SwitchRow
              title="启用 RiffWave DB MCP"
              description="总开关。关闭后立即拒绝所有外部与内部 DB MCP 请求。"
              checked={settings.enabled}
              disabled={!isTauri || busy}
              onChange={(v) => void saveSettings({ ...settings, enabled: v })}
            />
            <SwitchRow
              title="随桌面端自动启动 HTTP 服务"
              description="每次启动 RiffWave 时自动监听本地回环地址。"
              checked={settings.autoStartHttp}
              disabled={!isTauri || busy}
              onChange={(v) => void saveSettings({ ...settings, autoStartHttp: v })}
            />
          </div>

          <div className="rounded-[var(--radius-md)] border p-4 space-y-3" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="space-y-1.5 block">
                <span className="text-footnote font-medium text-[var(--text-secondary)] block">监听地址</span>
                <input
                  type="text"
                  value={bindDraft}
                  onChange={(e) => setBindDraft(e.target.value)}
                  className="rw-input w-full font-mono-code tabular-nums"
                />
              </label>
              <label className="space-y-1.5 block">
                <span className="text-footnote font-medium text-[var(--text-secondary)] block">鉴权模式</span>
                <select
                  value={settings.authMode}
                  onChange={(e) => void saveSettings({ ...settings, authMode: e.target.value as DbMcpAuthMode })}
                  disabled={!isTauri || busy}
                  className="rw-input w-full"
                >
                  <option value="bearer_token">本地 Bearer Token（常量时间比对）</option>
                  <option value="oauth_jwks">外部 OAuth 2.1 RS256 JWKS</option>
                </select>
              </label>
            </div>

            {settings.authMode === "bearer_token" && (
              <div className="rounded-[var(--radius-sm)] border p-3 space-y-2" style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}>
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="text-caption text-[var(--text-secondary)]">Bearer Token（AES-256-GCM 加密持久化）</span>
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
                        {revealedToken ? "隐藏" : "显示"}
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
                              onNotify("success", "已轮换 DB MCP Bearer Token");
                            });
                          }}
                          className="rw-btn rw-btn-danger py-1 px-2 text-caption"
                        >
                          确认轮换
                        </button>
                      ) : (
                        <button type="button" onClick={() => setConfirmRotate(true)} className="rw-btn py-1 px-2 text-caption">
                          <RotateCcw className="w-3.5 h-3.5" />
                          轮换
                        </button>
                      )
                    )}
                  </div>
                </div>
                <div className="font-mono-code text-caption text-[var(--text-primary)] break-all selectable">
                  {revealedToken || settings.bearerTokenPreview || "未生成"}
                </div>
              </div>
            )}

            {isTauri && (
              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void saveSettings({ ...settings, httpBind: bindDraft.trim() }, "已保存监听配置")}
                  className="rw-btn rw-btn-primary text-footnote"
                >
                  保存配置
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
              title="只读安全模式（默认开启）"
              description="开启后仅允许只读 SELECT / SCAN / find / EXPLAIN，阻断一切写操作。"
              checked={settings.readOnlyMode}
              danger
              disabled={!isTauri || busy}
              onChange={(v) => void saveSettings({ ...settings, readOnlyMode: v })}
            />
            <SwitchRow
              title="允许写入 DML (INSERT / UPDATE / DELETE)"
              description="需先关闭只读安全模式且目标连接未加只读锁。"
              checked={settings.allowWriteQueries}
              danger
              disabled={!isTauri || busy}
              onChange={(v) => void saveSettings({ ...settings, allowWriteQueries: v })}
            />
            <SwitchRow
              title="允许非破坏性 DDL (CREATE / ALTER)"
              description="DROP / TRUNCATE / FLUSHALL 等高危命令始终被 MCP 强制拦截。"
              checked={settings.allowDdl}
              danger
              disabled={!isTauri || busy}
              onChange={(v) => void saveSettings({ ...settings, allowDdl: v })}
            />
            <SwitchRow
              title="启用 SQL / 命令护栏与审计链"
              description="记录全部 MCP 调用至 SHA-256 哈希链日志 db-audit.jsonl。"
              checked={settings.auditEnabled}
              disabled={!isTauri || busy}
              onChange={(v) => void saveSettings({ ...settings, auditEnabled: v })}
            />
          </div>

          <section className="rounded-[var(--radius-md)] border p-4 space-y-2.5" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}>
            <h3 className="text-body-sm font-semibold m-0">按连接授权 MCP 访问</h3>
            {connections.length === 0 ? (
              <div className="text-caption text-[var(--text-muted)]">暂无数据库连接配置。</div>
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
                        {c.engine} · {c.environment} {c.readOnly ? "· 只读锁" : ""}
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
            <h3 className="text-body-sm font-semibold m-0">14 项 DB MCP 工具</h3>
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
                      {t.readOnly ? "只读" : "受护栏"}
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
                调用测试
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
                <div className="text-caption font-medium text-[var(--text-secondary)]">最近调用日志</div>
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
