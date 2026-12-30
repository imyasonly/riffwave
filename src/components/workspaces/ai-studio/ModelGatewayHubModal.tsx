import { useEffect, useMemo, useRef, useState } from "react";
import {
  BarChart3,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Cpu,
  GitBranch,
  Play,
  Plus,
  RefreshCw,
  Server,
  Square,
  Terminal,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { useWorkbench, type ModelHubTab } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
import { riffwaveApi } from "@/lib/riffwave-api";
import { ProviderGalleryAndEditor } from "./model-hub/ProviderGalleryAndEditor";
import { isLocalProviderUrl } from "./model-hub/providerCatalog";
import { RoutingTopologyTab } from "./model-hub/RoutingTopologyTab";
import { UsageTelemetryTab } from "./model-hub/UsageTelemetryTab";

const BUILTIN_CLI_IDS = new Set([
  "claude",
  "codex",
  "dsh",
  "workbuddy",
  "gemini",
  "opencode",
  "aider",
]);

const TABS: Array<{ id: ModelHubTab; label: string; labelEn: string; icon: typeof Cpu }> = [
  { id: "providers", label: "供应商", labelEn: "Providers", icon: Cpu },
  { id: "routing", label: "路由", labelEn: "Routing", icon: GitBranch },
  { id: "gateway", label: "网关", labelEn: "Gateway", icon: Server },
  { id: "clis", label: "Agent", labelEn: "Agents", icon: Terminal },
  { id: "usage", label: "用量", labelEn: "Usage", icon: BarChart3 },
];

export function ModelGatewayHubModal() {
  const { tr } = useI18n();
  const {
    modelHubOpen,
    modelHubTab,
    closeModelHub,
    isTauri,
    providers,
    gatewayStatus,
    refreshGatewayStatus,
    clis,
    refreshClis,
    acpAgents,
    refreshAcpAgents,
    acpOptionsMap,
    probingAcpId,
    probeAcpAgent,
    notify,
  } = useWorkbench();

  const dialogRef = useRef<HTMLDialogElement>(null);
  const pressedOutsideRef = useRef(false);
  const [activeTab, setActiveTab] = useState<ModelHubTab>(modelHubTab);

  // Gateway form state
  const [gwHost, setGwHost] = useState("127.0.0.1");
  const [gwPort, setGwPort] = useState(17425);
  const [gwKey, setGwKey] = useState("");
  const [gwRequireAuth, setGwRequireAuth] = useState(false);
  const [togglingGw, setTogglingGw] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Agents tab UX state
  const [showMissingAgents, setShowMissingAgents] = useState(false);
  const [customFormOpen, setCustomFormOpen] = useState(false);
  const [customCliName, setCustomCliName] = useState("");
  const [customCliExe, setCustomCliExe] = useState("");
  const [customCliTransport, setCustomCliTransport] = useState<"cli" | "acp">("cli");
  const [customCliArgs, setCustomCliArgs] = useState("");
  const [customCliVersionArgs, setCustomCliVersionArgs] = useState("--version");
  const [savingCustomCli, setSavingCustomCli] = useState(false);
  const [confirmDeleteCliId, setConfirmDeleteCliId] = useState<string | null>(null);

  useEffect(() => {
    setActiveTab(modelHubTab);
  }, [modelHubTab]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (modelHubOpen && !dialog.open) {
      dialog.showModal();
      if (gatewayStatus) {
        setGwHost(gatewayStatus.host);
        setGwPort(gatewayStatus.port);
        setGwRequireAuth(Boolean(gatewayStatus.requireLocalAuth));
      }
    } else if (!modelHubOpen && dialog.open) {
      dialog.close();
    }
  }, [modelHubOpen, gatewayStatus]);

  const handleToggleGateway = async () => {
    setTogglingGw(true);
    try {
      const next = !(gatewayStatus?.running ?? false);
      await riffwaveApi.toggleGateway(next, gwPort);
      await refreshGatewayStatus();
      notify(
        "success",
        next ? tr("本地多协议网关已启动", "Local multi-protocol gateway started") : tr("本地网关已停止", "Local gateway stopped"),
        `http://${gwHost}:${gwPort}`
      );
    } catch (err) {
      notify("warn", tr("网关切换未完成", "Gateway toggle incomplete"), err instanceof Error ? err.message : String(err));
    } finally {
      setTogglingGw(false);
    }
  };

  const handleSaveGateway = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await riffwaveApi.updateGatewaySettings({
        host: gwHost.trim() || "127.0.0.1",
        port: Number(gwPort) || 17425,
        localApiKey: gwKey.trim() || undefined,
        requireLocalAuth: gwRequireAuth,
      });
      await refreshGatewayStatus();
      setGwKey("");
      notify("success", tr("本地网关配置已保存", "Local gateway settings saved"));
    } catch (err) {
      notify("error", tr("保存网关设置失败", "Failed to save gateway settings"), String(err));
    }
  };

  const copySnippet = (id: string, text: string) => {
    void navigator.clipboard?.writeText(text);
    setCopiedId(id);
    notify("info", tr("已复制到剪贴板", "Copied to clipboard"));
    window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
  };

  const handleSaveCustomCli = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customCliName.trim() || !customCliExe.trim()) {
      notify("warn", tr("请填写显示名称与可执行命令", "Enter display name and executable command"));
      return;
    }
    setSavingCustomCli(true);
    try {
      const defaultArgs = customCliArgs
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const versionArgs = customCliVersionArgs
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
      await riffwaveApi.upsertCustomCli({
        displayName: customCliName.trim(),
        executable: customCliExe.trim(),
        transport: customCliTransport,
        defaultArgs,
        versionArgs: versionArgs.length > 0 ? versionArgs : undefined,
        protocolTarget: customCliTransport === "acp" ? "acp" : "custom",
      });
      await Promise.all([refreshClis(), refreshAcpAgents()]);
      setCustomCliName("");
      setCustomCliExe("");
      setCustomCliTransport("cli");
      setCustomCliArgs("");
      setCustomCliVersionArgs("--version");
      setCustomFormOpen(false);
      notify("success", tr("已添加自定义 Agent CLI / ACP", "Added custom Agent CLI / ACP"), customCliName.trim());
    } catch (err) {
      notify("error", tr("添加自定义 CLI 失败", "Failed to add custom CLI"), err instanceof Error ? err.message : String(err));
    } finally {
      setSavingCustomCli(false);
    }
  };

  const handleDeleteCustomCli = async (id: string) => {
    try {
      await riffwaveApi.deleteCustomCli(id);
      await Promise.all([refreshClis(), refreshAcpAgents()]);
      setConfirmDeleteCliId(null);
      notify("info", tr("已移除自定义 Agent CLI / ACP", "Removed custom Agent CLI / ACP"));
    } catch (err) {
      notify("error", tr("删除自定义 CLI 失败", "Failed to delete custom CLI"), err instanceof Error ? err.message : String(err));
    }
  };

  const installedAcp = useMemo(() => acpAgents.filter((a) => a.installed), [acpAgents]);
  const missingAcp = useMemo(() => acpAgents.filter((a) => !a.installed), [acpAgents]);
  const installedClis = useMemo(() => clis.filter((c) => c.installed), [clis]);
  const missingClis = useMemo(() => clis.filter((c) => !c.installed), [clis]);
  const readyProvidersCount = useMemo(
    () => providers.filter((p) => p.enabled && (p.hasApiKey || isLocalProviderUrl(p.baseUrl))).length,
    [providers]
  );

  const isOutsideDialog = (e: React.PointerEvent<HTMLDialogElement>) => {
    const dialog = dialogRef.current;
    if (!dialog) return false;
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };

  const endpointUrl = gatewayStatus?.endpointUrl ?? `http://${gwHost}:${gwPort}`;
  const psSnippet = `$env:ANTHROPIC_BASE_URL="${endpointUrl}"\n$env:ANTHROPIC_AUTH_TOKEN="riffwave-local"\n$env:OPENAI_BASE_URL="${endpointUrl}/v1"\n$env:OPENAI_API_KEY="riffwave-local"`;
  const bashSnippet = `export ANTHROPIC_BASE_URL="${endpointUrl}"\nexport ANTHROPIC_AUTH_TOKEN="riffwave-local"\nexport OPENAI_BASE_URL="${endpointUrl}/v1"\nexport OPENAI_API_KEY="riffwave-local"`;
  const claudeSnippet = `{\n  "env": {\n    "ANTHROPIC_BASE_URL": "${endpointUrl}",\n    "ANTHROPIC_AUTH_TOKEN": "riffwave-local"\n  }\n}`;
  const geminiSnippet = `export GOOGLE_GEMINI_BASE_URL="${endpointUrl}"\nexport GEMINI_API_KEY="riffwave-local"`;

  return (
    <dialog
      ref={dialogRef}
      className="rw-dialog w-[940px] max-w-[94vw] h-[640px] max-h-[86vh]"
      aria-labelledby="model-hub-title"
      onCancel={(e) => {
        e.preventDefault();
        closeModelHub();
      }}
      onPointerDown={(e) => {
        pressedOutsideRef.current = isOutsideDialog(e);
      }}
      onPointerUp={(e) => {
        if (pressedOutsideRef.current && isOutsideDialog(e)) {
          closeModelHub();
        }
        pressedOutsideRef.current = false;
      }}
    >
      {/* Clean Segmented Top Header */}
      <div
        className="px-5 py-3 border-b flex items-center justify-between gap-3 shrink-0 flex-wrap"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="min-w-0">
          <h1 id="model-hub-title" className="text-body-sm font-semibold m-0 text-[var(--text-primary)] truncate">
            {tr("模型与本地路由", "Models & Local Routing")}
          </h1>
          <p className="text-micro text-[var(--text-muted)] mt-0.5 mb-0 truncate flex items-center gap-1.5">
            <span
              className="w-1.5 h-1.5 rounded-full shrink-0"
              style={{
                backgroundColor: gatewayStatus?.running ? "var(--status-ok)" : "var(--text-faint)",
              }}
            />
            <span className="font-mono-code tabular-nums">
              {gatewayStatus?.running
                ? tr(`网关 :${gatewayStatus.port}`, `Gateway :${gatewayStatus.port}`)
                : tr("网关未启动", "Gateway stopped")}
            </span>
            <span>·</span>
            <span>
              {readyProvidersCount > 0
                ? tr(`${readyProvidersCount} 线路已就绪`, `${readyProvidersCount} ready`)
                : tr("未配置 API 线路", "No API providers")}
            </span>
          </p>
        </div>

        {/* Centered Segmented Tabs */}
        <div
          className="inline-flex items-center p-0.5 rounded-[var(--radius-sm)] border gap-0.5"
          style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
          role="tablist"
          aria-label={tr("模型与本地路由分区", "Model and routing sections")}
        >
          {TABS.map((t) => {
            const Icon = t.icon;
            const active = activeTab === t.id;
            const badge =
              t.id === "providers"
                ? providers.length
                : t.id === "clis"
                  ? installedAcp.length + installedClis.length
                  : 0;
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveTab(t.id)}
                className="px-2.5 py-1 rounded-[var(--radius-xs)] text-footnote font-medium transition-colors cursor-pointer flex items-center gap-1.5"
                style={
                  active
                    ? {
                        backgroundColor: "var(--bg-elevated)",
                        color: "var(--text-primary)",
                        boxShadow: "var(--shadow-sm)",
                      }
                    : { color: "var(--text-muted)" }
                }
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{tr(t.label, t.labelEn)}</span>
                {badge > 0 && (
                  <span className="text-micro font-mono-code text-[var(--text-muted)] tabular-nums">
                    {badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={closeModelHub}
          className="rw-btn rw-btn-ghost p-1.5 shrink-0"
          aria-label={tr("关闭模型与路由中心", "Close model hub")}
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* TAB 1: PROVIDERS (Gallery / Local Import / Streamlined Editor) */}
      {activeTab === "providers" && <ProviderGalleryAndEditor />}

      {/* TAB 2: ROUTING TOPOLOGY & FAILOVER / ALIASES */}
      {activeTab === "routing" && <RoutingTopologyTab />}

      {/* TAB 3: LOCAL MULTI-PROTOCOL GATEWAY */}
      {activeTab === "gateway" && (
        <div className="flex-1 overflow-y-auto rw-scroll p-5 space-y-5">
          <div
            className="rounded-[var(--radius-md)] border p-4 flex items-center justify-between gap-4 flex-wrap"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <span
                  className={`w-2 h-2 rounded-full ${gatewayStatus?.running ? "rw-pulse" : ""}`}
                  style={{
                    backgroundColor: gatewayStatus?.running ? "var(--status-ok)" : "var(--text-muted)",
                  }}
                />
                <span className="text-body-sm font-semibold text-[var(--text-primary)]">
                  {tr("本地多协议转换网关（Anthropic ↔ OpenAI ↔ Gemini）", "Local Multi-Protocol Gateway (Anthropic ↔ OpenAI ↔ Gemini)")}
                </span>
              </div>
              <div className="text-footnote font-mono-code text-[var(--text-muted)]">
                {tr("监听地址：", "Listening: ")}{endpointUrl} ·{" "}
                {!isTauri
                  ? tr("浏览器预览模式（需桌面端启动真实监听）", "Browser preview mode (desktop required for live listener)")
                  : tr("Rust axum 本地回环服务", "Rust axum loopback service")}
              </div>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => copySnippet("endpoint", endpointUrl)}
                className="rw-btn"
              >
                {copiedId === "endpoint" ? (
                  <Check className="w-3.5 h-3.5 text-[var(--status-ok)]" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
                {tr("复制地址", "Copy URL")}
              </button>
              <button
                type="button"
                disabled={togglingGw}
                onClick={() => void handleToggleGateway()}
                className={`rw-btn ${gatewayStatus?.running ? "rw-btn-danger" : "rw-btn-primary"}`}
              >
                {gatewayStatus?.running ? (
                  <>
                    <Square className="w-3 h-3 fill-current" /> {tr("停止网关", "Stop Gateway")}
                  </>
                ) : (
                  <>
                    <Play className="w-3 h-3 fill-current" /> {tr("启动网关", "Start Gateway")}
                  </>
                )}
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {[
              { label: tr("累计请求", "Requests"), val: String(gatewayStatus?.requestsServed ?? 0) },
              { label: tr("平均延迟", "Avg Latency"), val: `${gatewayStatus?.avgLatencyMs ?? 0} ms` },
              {
                label: tr("故障切换", "Failovers"),
                val: tr(`${gatewayStatus?.failoverEvents ?? 0} 次`, String(gatewayStatus?.failoverEvents ?? 0)),
              },
              { label: tr("累计 Tokens", "Total Tokens"), val: (gatewayStatus?.totalTokens ?? 0).toLocaleString() },
            ].map((stat) => (
              <div
                key={stat.label}
                className="rounded-[var(--radius-md)] border p-3"
                style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
              >
                <div className="text-caption text-[var(--text-muted)]">{stat.label}</div>
                <div className="mt-1 text-title font-semibold font-mono-code text-[var(--text-primary)] tabular-nums">
                  {stat.val}
                </div>
              </div>
            ))}
          </div>

          <form
            onSubmit={(e) => void handleSaveGateway(e)}
            className="rounded-[var(--radius-md)] border p-4 space-y-3"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div className="text-body-sm font-semibold text-[var(--text-primary)]">
              {tr("监听与鉴权参数", "Listener & Auth Settings")}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <label className="block space-y-1">
                <span className="text-footnote text-[var(--text-secondary)]">{tr("绑定地址", "Bind Host")}</span>
                <input
                  type="text"
                  value={gwHost}
                  onChange={(e) => setGwHost(e.target.value)}
                  className="rw-input w-full font-mono-code"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-footnote text-[var(--text-secondary)]">{tr("监听端口", "Port")}</span>
                <input
                  type="number"
                  min={1024}
                  max={65535}
                  value={gwPort}
                  onChange={(e) => setGwPort(Number(e.target.value))}
                  className="rw-input w-full font-mono-code"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-footnote text-[var(--text-secondary)]">{tr("本地访问令牌（留空不变）", "Local Token (blank to keep)")}</span>
                <input
                  type="password"
                  value={gwKey}
                  onChange={(e) => setGwKey(e.target.value)}
                  placeholder={gatewayStatus?.localApiKeyMasked || "riffwave-local"}
                  className="rw-input w-full font-mono-code"
                />
              </label>
            </div>
            <div className="flex items-center justify-between pt-1 flex-wrap gap-2">
              <label className="flex items-center gap-2 text-footnote text-[var(--text-secondary)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={gwRequireAuth}
                  onChange={(e) => setGwRequireAuth(e.target.checked)}
                />
                {tr("强制校验本地访问令牌（Require Local Auth）", "Require local auth token")}
              </label>
              <button type="submit" className="rw-btn rw-btn-primary">
                {tr("保存网关配置", "Save Gateway")}
              </button>
            </div>
          </form>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {[
              { id: "ps", title: tr("PowerShell 环境变量（Windows）", "PowerShell Env (Windows)"), code: psSnippet },
              { id: "bash", title: tr("Bash / Zsh 环境变量（macOS / Linux）", "Bash / Zsh Env (macOS / Linux)"), code: bashSnippet },
              { id: "claude", title: tr("Claude Code settings.json 片段", "Claude Code settings.json"), code: claudeSnippet },
              { id: "gemini", title: tr("Gemini CLI 环境变量", "Gemini CLI Env"), code: geminiSnippet },
            ].map((item) => (
              <div
                key={item.id}
                className="rounded-[var(--radius-md)] border overflow-hidden"
                style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--code-border)" }}
              >
                <div
                  className="px-3 py-2 border-b flex items-center justify-between text-footnote"
                  style={{ backgroundColor: "var(--code-header-bg)", borderColor: "var(--code-border)" }}
                >
                  <span className="text-[var(--code-text)] font-medium">{item.title}</span>
                  <button
                    type="button"
                    onClick={() => copySnippet(item.id, item.code)}
                    className="flex items-center gap-1 text-[var(--code-muted)] hover:text-[var(--code-text)] cursor-pointer"
                  >
                    {copiedId === item.id ? (
                      <>
                        <Check className="w-3 h-3 text-[var(--status-ok)]" /> {tr("已复制", "Copied")}
                      </>
                    ) : (
                      <>
                        <Copy className="w-3 h-3" /> {tr("复制", "Copy")}
                      </>
                    )}
                  </button>
                </div>
                <pre
                  className="p-3 text-caption font-mono-code overflow-x-auto m-0 leading-relaxed"
                  style={{ color: "var(--code-text)" }}
                >
                  {item.code}
                </pre>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* TAB 4: INSTALLED-FIRST AGENTS (CLI / ACP) */}
      {activeTab === "clis" && (
        <div className="flex-1 overflow-y-auto rw-scroll p-5 space-y-4">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div>
              <h2 className="text-body-sm font-semibold m-0">{tr("本机 Agent CLI / ACP", "Local Agent CLI / ACP")}</h2>
              <p className="text-footnote text-[var(--text-muted)] mt-0.5 mb-0">
                {tr(
                  "优先展示已安装的 Agent，支持 ACP 持久会话探测可用模型与推理强度。",
                  "Shows installed agents first, with ACP session probing for models and reasoning effort."
                )}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setCustomFormOpen((v) => !v)}
                className="rw-btn"
              >
                <Plus className="w-3.5 h-3.5" />
                {tr("添加自定义 Agent", "Add Custom Agent")}
              </button>
              <button
                type="button"
                onClick={async () => {
                  await Promise.all([refreshAcpAgents(), refreshClis()]);
                  notify("info", tr("已重新探测本机 Agent CLI / ACP", "Re-probed local Agent CLI / ACP"));
                }}
                className="rw-btn"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                {tr("重新探测", "Rescan")}
              </button>
            </div>
          </div>

          {/* Collapsible Custom Agent Form */}
          {customFormOpen && (
            <form
              onSubmit={(e) => void handleSaveCustomCli(e)}
              className="rounded-[var(--radius-md)] border p-4 space-y-3"
              style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--accent-primary)" }}
            >
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="text-body-sm font-semibold text-[var(--text-primary)]">
                  {tr("添加自定义 Agent CLI / ACP", "Add Custom Agent CLI / ACP")}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setCustomCliName("DeepSeek Harness (ACP)");
                    setCustomCliExe("dsh");
                    setCustomCliTransport("acp");
                    setCustomCliArgs("--profile acp");
                    setCustomCliVersionArgs("--version");
                  }}
                  className="rw-btn rw-btn-ghost text-caption py-1 px-2"
                >
                  <Zap className="w-3 h-3 text-[var(--accent-primary)]" />
                  {tr("填入 DeepSeek Harness ACP", "Fill DeepSeek Harness ACP")}
                </button>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <input
                  type="text"
                  required
                  value={customCliName}
                  onChange={(e) => setCustomCliName(e.target.value)}
                  placeholder={tr("显示名称 *", "Display name *")}
                  className="rw-input text-footnote"
                />
                <input
                  type="text"
                  required
                  value={customCliExe}
                  onChange={(e) => setCustomCliExe(e.target.value)}
                  placeholder={tr("可执行命令 *", "Executable *")}
                  className="rw-input font-mono-code text-footnote"
                />
                <select
                  value={customCliTransport}
                  onChange={(e) => setCustomCliTransport(e.target.value as "cli" | "acp")}
                  className="rw-input text-footnote"
                >
                  <option value="cli">{tr("CLI 子进程", "CLI Subprocess")}</option>
                  <option value="acp">ACP（JSON-RPC stdio）</option>
                </select>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 items-center">
                <input
                  type="text"
                  value={customCliArgs}
                  onChange={(e) => setCustomCliArgs(e.target.value)}
                  placeholder={tr("默认启动参数（空格分隔）", "Default args (space-separated)")}
                  className="rw-input font-mono-code text-footnote sm:col-span-2"
                />
                <input
                  type="text"
                  value={customCliVersionArgs}
                  onChange={(e) => setCustomCliVersionArgs(e.target.value)}
                  placeholder={tr("版本参数（如 --version）", "Version flag (e.g., --version)")}
                  className="rw-input font-mono-code text-footnote"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setCustomFormOpen(false)}
                  className="rw-btn rw-btn-ghost"
                >
                  {tr("取消", "Cancel")}
                </button>
                <button type="submit" disabled={savingCustomCli} className="rw-btn rw-btn-primary">
                  <Check className="w-3.5 h-3.5" />
                  {savingCustomCli ? tr("保存中...", "Saving...") : tr("保存 Agent", "Save Agent")}
                </button>
              </div>
            </form>
          )}

          {/* Installed Agents List */}
          <div className="space-y-2">
            {installedAcp.length === 0 && installedClis.length === 0 ? (
              <div
                className="rounded-[var(--radius-md)] border p-6 text-center text-footnote text-[var(--text-muted)]"
                style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
              >
                {isTauri
                  ? tr("当前未检测到已安装的本机 Coding CLI / ACP Agent，可展开下方查看安装命令。", "No local Coding CLI / ACP agents detected. Expand below to view install commands.")
                  : tr("需在 Tauri 桌面端探测本机 Agent。", "Desktop app required to detect local agents.")}
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                {installedAcp.map((agent) => {
                  const opts = acpOptionsMap[agent.id];
                  const modelCount = opts?.models?.options.length ?? 0;
                  const modeCount = opts?.modes?.options.length ?? 0;
                  const isProbing = probingAcpId === agent.id;
                  return (
                    <div
                      key={`acp-${agent.id}`}
                      className="rounded-[var(--radius-md)] border p-3.5 space-y-2"
                      style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span
                              className="w-2 h-2 rounded-full shrink-0"
                              style={{ backgroundColor: "var(--status-ok)" }}
                            />
                            <span className="text-body-sm font-semibold text-[var(--text-primary)] truncate">
                              {agent.name}
                            </span>
                            <span
                              className="px-1.5 rounded-[var(--radius-xs)] text-micro font-mono-code"
                              style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-muted)" }}
                            >
                              ACP
                            </span>
                          </div>
                          <div className="mt-0.5 text-caption font-mono-code text-[var(--text-muted)] truncate">
                            {agent.command} {agent.args.join(" ")}
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={isProbing}
                          onClick={() => void probeAcpAgent(agent.id)}
                          className="rw-btn text-caption py-0.5 px-2 shrink-0"
                        >
                          <RefreshCw className={`w-3 h-3 ${isProbing ? "animate-spin" : ""}`} />
                          {isProbing
                            ? tr("探测中", "Probing")
                            : opts
                              ? tr(`${modelCount} 模型`, `${modelCount} models`)
                              : tr("探测", "Probe")}
                        </button>
                      </div>
                      {opts && (
                        <div className="text-micro font-mono-code text-[var(--text-muted)]">
                          {tr(`已探测 ${modelCount} 个模型 · ${modeCount} 种模式`, `Detected ${modelCount} models · ${modeCount} modes`)}
                        </div>
                      )}
                    </div>
                  );
                })}

                {installedClis.map((cli) => {
                  const isCustom = !BUILTIN_CLI_IDS.has(cli.id);
                  return (
                    <div
                      key={`cli-${cli.id}`}
                      className="rounded-[var(--radius-md)] border p-3.5 flex items-start justify-between gap-2"
                      style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span
                            className="w-2 h-2 rounded-full shrink-0"
                            style={{ backgroundColor: "var(--status-ok)" }}
                          />
                          <span className="text-body-sm font-semibold text-[var(--text-primary)] truncate">
                            {cli.name}
                          </span>
                          <span
                            className="px-1.5 rounded-[var(--radius-xs)] text-micro font-mono-code"
                            style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-muted)" }}
                          >
                            v{cli.version || tr("就绪", "ready")}
                          </span>
                        </div>
                        <div className="text-caption font-mono-code text-[var(--text-muted)] truncate">
                          {cli.command} · {cli.protocolTarget}
                        </div>
                      </div>
                      {isCustom &&
                        (confirmDeleteCliId === cli.id ? (
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              onClick={() => void handleDeleteCustomCli(cli.id)}
                              className="rw-btn rw-btn-danger py-0.5 px-2 text-caption"
                            >
                              {tr("删", "Del")}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteCliId(null)}
                              className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-caption"
                            >
                              {tr("取消", "Cancel")}
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteCliId(cli.id)}
                            className="rw-btn rw-btn-ghost p-1 text-[var(--status-err)] shrink-0"
                            title={tr("删除自定义 Agent", "Delete custom agent")}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        ))}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Folded Missing Agents Section */}
          {(missingAcp.length > 0 || missingClis.length > 0) && (
            <div className="pt-2 border-t space-y-2.5" style={{ borderColor: "var(--border-subtle)" }}>
              <button
                type="button"
                onClick={() => setShowMissingAgents((v) => !v)}
                className="rw-btn rw-btn-ghost text-footnote text-[var(--text-muted)] mx-auto"
              >
                {showMissingAgents ? (
                  <ChevronUp className="w-3.5 h-3.5" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5" />
                )}
                <span>
                  {showMissingAgents
                    ? tr("收起未安装 Agent", "Hide not-installed agents")
                    : tr(
                        `显示其余 ${missingAcp.length + missingClis.length} 个未安装 Agent`,
                        `Show ${missingAcp.length + missingClis.length} not-installed agents`
                      )}
                </span>
              </button>

              {showMissingAgents && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                  {[...missingAcp.map((a) => ({
                    id: `m-acp-${a.id}`,
                    name: a.name,
                    cmd: `${a.command} ${a.args.join(" ")}`,
                    hint: a.installHint,
                    isCustom: false,
                    rawId: a.id,
                  })), ...missingClis.map((c) => ({
                    id: `m-cli-${c.id}`,
                    name: c.name,
                    cmd: c.command,
                    hint: c.installHint,
                    isCustom: !BUILTIN_CLI_IDS.has(c.id),
                    rawId: c.id,
                  }))].map((item) => (
                    <div
                      key={item.id}
                      className="rounded-[var(--radius-sm)] border p-3 flex items-center justify-between gap-2"
                      style={{
                        backgroundColor: "var(--bg-panel)",
                        borderColor: "var(--border-subtle)",
                        opacity: 0.78,
                      }}
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="text-footnote font-medium text-[var(--text-primary)] truncate">
                          {item.name}
                        </div>
                        <div className="text-micro font-mono-code text-[var(--text-muted)] truncate">
                          {item.hint || item.cmd}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {item.hint && (
                          <button
                            type="button"
                            onClick={() => copySnippet(item.id, item.hint!)}
                            className="rw-btn rw-btn-ghost py-0.5 px-2 text-caption"
                          >
                            {copiedId === item.id ? (
                              <Check className="w-3 h-3 text-[var(--status-ok)]" />
                            ) : (
                              <Copy className="w-3 h-3" />
                            )}
                            {tr("复制命令", "Copy command")}
                          </button>
                        )}
                        {item.isCustom && (
                          <button
                            type="button"
                            onClick={() => void handleDeleteCustomCli(item.rawId)}
                            className="rw-btn rw-btn-ghost p-1 text-[var(--status-err)]"
                            title={tr("删除自定义 Agent", "Delete custom agent")}
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* TAB 5: USAGE & TELEMETRY */}
      {activeTab === "usage" && <UsageTelemetryTab />}
    </dialog>
  );
}
