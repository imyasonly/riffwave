import { useEffect, useRef, useState } from "react";
import {
  Check,
  FileText,
  Plug,
  Plus,
  RefreshCw,
  Server,
  Sparkles,
  Trash2,
  Webhook,
  Wrench,
  X,
} from "lucide-react";
import { useWorkbench, type PluginsHubTab } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
import { riffwaveApi } from "@/lib/riffwave-api";
import type { CustomToolPluginDto, McpServerConfigDto } from "@/types/riffwave";

interface McpPreset {
  id: string;
  name: string;
  label: string;
  labelEn: string;
  desc: string;
  descEn: string;
  transport: "stdio" | "streamable_http";
  command?: string;
  args?: string[];
  url?: string;
}

const MCP_PRESETS: McpPreset[] = [
  {
    id: "context7",
    name: "context7",
    label: "Context7 文档查询",
    labelEn: "Context7 Docs",
    desc: "实时检索最新库与框架官方文档",
    descEn: "Live lookup for up-to-date library & framework docs",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@upstash/context7-mcp"],
  },
  {
    id: "filesystem",
    name: "filesystem",
    label: "Filesystem 扩展访问",
    labelEn: "Filesystem Extended",
    desc: "跨目录读写与批量文件操作",
    descEn: "Cross-directory read/write and batch file operations",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
  },
  {
    id: "fetch",
    name: "fetch",
    label: "Fetch 网页与 API",
    labelEn: "Fetch Web & API",
    desc: "标准 MCP HTTP/Markdown 网页抓取服务",
    descEn: "Standard MCP HTTP/Markdown web fetching server",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-fetch"],
  },
  {
    id: "playwright",
    name: "playwright",
    label: "Playwright 浏览器自动化",
    labelEn: "Playwright Browser",
    desc: "驱动无头浏览器进行页面检查与交互测试",
    descEn: "Headless browser automation for UI inspection and testing",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@playwright/mcp@latest"],
  },
  {
    id: "github",
    name: "github",
    label: "GitHub 连接器",
    labelEn: "GitHub Connector",
    desc: "管理 Issue、PR、代码检索与仓库操作",
    descEn: "Manage issues, PRs, code search, and repository actions",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
  },
  {
    id: "linear",
    name: "linear",
    label: "Linear 远程 MCP",
    labelEn: "Linear Remote MCP",
    desc: "通过 Streamable HTTP 连接 Linear 项目看板",
    descEn: "Connect Linear project boards via Streamable HTTP",
    transport: "streamable_http",
    url: "https://mcp.linear.app/mcp",
  },
];

const HUB_TABS: Array<{ id: PluginsHubTab; label: string; labelEn: string }> = [
  { id: "mcp", label: "MCP 连接器", labelEn: "MCP Connectors" },
  { id: "skills", label: "Skills 技能库", labelEn: "Skills" },
  { id: "plugins", label: "自定义工具插件", labelEn: "Custom Plugins" },
];

function splitShellArgs(input: string): string[] {
  const args: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let tokenStarted = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < input.length && (input[i + 1] === '"' || input[i + 1] === "\\")) {
        cur += input[i + 1];
        i++;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      tokenStarted = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      tokenStarted = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (tokenStarted) {
        args.push(cur);
        cur = "";
        tokenStarted = false;
      }
      continue;
    }
    cur += ch;
    tokenStarted = true;
  }
  if (tokenStarted) args.push(cur);
  return args;
}

export function PluginsConnectorsModal() {
  const { tr } = useI18n();
  const {
    pluginsHubOpen,
    pluginsHubTab,
    closePluginsHub,
    workspacePath,
    hasWorkspace,
    mcpServers,
    skills,
    plugins,
    refreshExtensions,
    notify,
  } = useWorkbench();

  const dialogRef = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<PluginsHubTab>(pluginsHubTab);

  // MCP form state
  const [mcpName, setMcpName] = useState("");
  const [mcpTransport, setMcpTransport] = useState<"stdio" | "streamable_http">("stdio");
  const [mcpCommand, setMcpCommand] = useState("npx");
  const [mcpArgs, setMcpArgs] = useState("");
  const [mcpUrl, setMcpUrl] = useState("http://127.0.0.1:3000/mcp");
  const [mcpEnvText, setMcpEnvText] = useState("");
  const [probingId, setProbingId] = useState<string | null>(null);
  const [confirmDelMcp, setConfirmDelMcp] = useState<string | null>(null);

  // Skill form state
  const [skillName, setSkillName] = useState("");
  const [skillDesc, setSkillDesc] = useState("");
  const [skillScope, setSkillScope] = useState<"workspace" | "global">(hasWorkspace ? "workspace" : "global");
  const [skillBody, setSkillBody] = useState("");

  // Custom Plugin form state
  const [plugName, setPlugName] = useState("");
  const [plugDesc, setPlugDesc] = useState("");
  const [plugKind, setPlugKind] = useState<"command" | "webhook">("command");
  const [plugExe, setPlugExe] = useState("");
  const [plugArgs, setPlugArgs] = useState("");
  const [plugUrl, setPlugUrl] = useState("https://");
  const [plugMethod, setPlugMethod] = useState("POST");
  const [plugSchema, setPlugSchema] = useState('{\n  "type": "object",\n  "properties": {}\n}');
  const [plugApproval, setPlugApproval] = useState(true);
  const [confirmDelPlug, setConfirmDelPlug] = useState<string | null>(null);

  useEffect(() => {
    setTab(pluginsHubTab);
  }, [pluginsHubTab]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (pluginsHubOpen && !dialog.open) {
      setSkillScope(hasWorkspace ? "workspace" : "global");
      dialog.showModal();
      void refreshExtensions();
    } else if (!pluginsHubOpen && dialog.open) {
      dialog.close();
    }
  }, [hasWorkspace, pluginsHubOpen, refreshExtensions]);

  useEffect(() => {
    if (!hasWorkspace && skillScope === "workspace") {
      setSkillScope("global");
    }
  }, [hasWorkspace, skillScope]);

  const parseKvLines = (raw: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const line of raw.split("\n")) {
      const idx = line.indexOf("=");
      if (idx > 0) {
        const k = line.slice(0, idx).trim();
        const v = line.slice(idx + 1).trim();
        if (k) out[k] = v;
      }
    }
    return out;
  };

  const applyMcpPreset = (preset: McpPreset) => {
    setMcpName(preset.name);
    setMcpTransport(preset.transport);
    setMcpCommand(preset.command ?? "npx");
    setMcpArgs((preset.args ?? []).join(" "));
    setMcpUrl(preset.url ?? "https://");
    setMcpEnvText("");
    notify(
      "info",
      tr(`已载入 ${preset.label} 模板`, `Loaded ${preset.labelEn} template`),
      tr("点击「保存 MCP 连接器」后即可实时探测工具。", "Click \"Save MCP Connector\" to probe available tools.")
    );
  };

  const handleSaveMcp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mcpName.trim()) return;
    const argsList = splitShellArgs(mcpArgs);
    const cfg: McpServerConfigDto = {
      id: `mcp-${mcpName.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_")}`,
      name: mcpName.trim(),
      enabled: true,
      timeoutMs: 30000,
      transport:
        mcpTransport === "stdio"
          ? {
              kind: "stdio",
              command: mcpCommand.trim(),
              args: argsList,
              env: parseKvLines(mcpEnvText),
            }
          : {
              kind: "streamable_http",
              url: mcpUrl.trim(),
              headers: parseKvLines(mcpEnvText),
            },
    };
    try {
      await riffwaveApi.upsertMcpServer(cfg);
      await refreshExtensions();
      setMcpName("");
      setMcpArgs("");
      setMcpEnvText("");
      notify("success", tr("已保存 MCP 连接器", "Saved MCP connector"), cfg.name);
    } catch (err) {
      notify("error", tr("保存 MCP 失败", "Failed to save MCP"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleProbeMcp = async (serverId: string) => {
    setProbingId(serverId);
    try {
      const status = await riffwaveApi.probeMcpServer(serverId, workspacePath || undefined);
      await refreshExtensions();
      if (status.state === "connected") {
        notify(
          "success",
          tr("MCP 连接成功", "MCP connected"),
          tr(
            `已发现 ${status.tools.length} 个工具（${status.lastLatencyMs ?? 0} ms）`,
            `Discovered ${status.tools.length} tools (${status.lastLatencyMs ?? 0} ms)`
          )
        );
      } else {
        notify("error", tr("MCP 探测失败", "MCP probe failed"), status.lastError || tr("无法建立连接", "Unable to establish connection"));
      }
    } catch (err) {
      notify("error", tr("MCP 探测异常", "MCP probe error"), err instanceof Error ? err.message : String(err));
    } finally {
      setProbingId(null);
    }
  };

  const handleSaveSkill = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!skillName.trim() || !skillBody.trim()) {
      notify("warn", tr("请填写 Skill 名称与指令正文", "Enter both a skill name and instruction body"));
      return;
    }
    try {
      await riffwaveApi.saveSkill({
        workspacePath: workspacePath || undefined,
        scope: skillScope,
        name: skillName.trim(),
        description: skillDesc.trim() || skillName.trim(),
        body: skillBody.trim(),
      });
      await refreshExtensions();
      setSkillName("");
      setSkillDesc("");
      setSkillBody("");
      notify("success", tr("已写入 SKILL.md", "Saved SKILL.md"), tr("Agent 将在下次任务自动加载技能目录。", "Agent will auto-load skills on the next run."));
    } catch (err) {
      notify("error", tr("保存 Skill 失败", "Failed to save skill"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleSavePlugin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!plugName.trim() || !plugDesc.trim()) {
      notify("warn", tr("请填写插件名称和用途描述", "Enter plugin name and description"));
      return;
    }
    let parsedSchema: Record<string, unknown> = { type: "object", properties: {} };
    try {
      parsedSchema = JSON.parse(plugSchema) as Record<string, unknown>;
    } catch {
      notify("error", tr("输入参数 JSON Schema 格式无效", "Invalid input JSON Schema"));
      return;
    }
    const plugin: CustomToolPluginDto = {
      id: `plug-${Date.now()}`,
      name: plugName.trim(),
      description: plugDesc.trim(),
      enabled: true,
      inputSchema: parsedSchema,
      requiresApproval: plugApproval,
      timeoutMs: 30000,
      execution:
        plugKind === "command"
          ? {
              kind: "command",
              executable: plugExe.trim(),
              args: splitShellArgs(plugArgs),
            }
          : {
              kind: "webhook",
              url: plugUrl.trim(),
              method: plugMethod,
            },
    };
    try {
      await riffwaveApi.upsertPlugin(plugin);
      await refreshExtensions();
      setPlugName("");
      setPlugDesc("");
      setPlugExe("");
      setPlugArgs("");
      notify("success", tr("已添加自定义工具插件", "Added custom tool plugin"), `plugin__${plugin.name}`);
    } catch (err) {
      notify("error", tr("保存插件失败", "Failed to save plugin"), err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="rw-dialog w-[900px] h-[660px]"
      aria-labelledby="plugins-hub-title"
      onCancel={(e) => {
        e.preventDefault();
        closePluginsHub();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) closePluginsHub();
      }}
    >
      {/* Header */}
      <div
        className="px-5 py-3.5 border-b flex items-center justify-between gap-4 shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-3 min-w-0">
          <div
            className="w-8 h-8 rounded-[var(--radius-sm)] flex items-center justify-center border shrink-0"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)" }}
          >
            <Plug className="w-4 h-4 text-[var(--accent-primary)]" />
          </div>
          <div className="min-w-0">
            <h1 id="plugins-hub-title" className="text-reading font-semibold m-0 text-[var(--text-primary)]">
              {tr("插件、MCP 连接器与 Skills 技能中心", "Plugins, MCP Connectors & Skills Hub")}
            </h1>
            <p className="text-footnote text-[var(--text-muted)] m-0">
              {tr(
                "对标 DeepSeek Harness 插件架构，将外部 MCP 工具、SKILL.md 工作流与自定义命令/Webhook 注入内置 Agent",
                "Extend the built-in agent with external MCP tools, SKILL.md workflows, and custom command/webhook plugins"
              )}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={closePluginsHub}
          className="rw-btn rw-btn-ghost p-1.5"
          aria-label={tr("关闭插件中心", "Close plugins hub")}
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Tabs */}
      <div
        className="px-5 py-2 border-b flex items-center justify-between gap-2 shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-1.5" role="tablist">
          {HUB_TABS.map((t) => {
            const active = tab === t.id;
            const count =
              t.id === "mcp"
                ? mcpServers.length
                : t.id === "skills"
                  ? skills.length
                  : plugins.length;
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setTab(t.id)}
                className="px-3 py-1.5 rounded-[var(--radius-sm)] text-body-sm font-medium transition-colors cursor-pointer border flex items-center gap-1.5"
                style={
                  active
                    ? {
                        backgroundColor: "var(--bg-selected)",
                        borderColor: "var(--border-default)",
                        color: "var(--text-primary)",
                      }
                    : {
                        backgroundColor: "transparent",
                        borderColor: "transparent",
                        color: "var(--text-muted)",
                      }
                }
              >
                <span>{tr(t.label, t.labelEn)}</span>
                <span className="font-mono-code text-caption opacity-75">{count}</span>
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={() => void refreshExtensions()}
          className="rw-btn rw-btn-ghost text-footnote py-1 px-2"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          {tr("刷新", "Refresh")}
        </button>
      </div>

      {/* TAB 1: MCP CONNECTORS */}
      {tab === "mcp" && (
        <div className="flex-1 overflow-y-auto rw-scroll p-5 space-y-5">
          {/* Quick Presets */}
          <div className="space-y-2">
            <div className="text-footnote font-semibold text-[var(--text-secondary)]">
              {tr("常用 MCP 预设模板", "Popular MCP Presets")}
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {MCP_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => applyMcpPreset(p)}
                  className="rounded-[var(--radius-sm)] border p-2.5 text-left hover:bg-[var(--bg-hover)] transition-colors cursor-pointer space-y-0.5"
                  style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
                >
                  <div className="text-body-sm font-medium text-[var(--text-primary)]">{tr(p.label, p.labelEn)}</div>
                  <div className="text-caption text-[var(--text-muted)] line-clamp-2">{tr(p.desc, p.descEn)}</div>
                </button>
              ))}
            </div>
          </div>

          {/* Add MCP Form */}
          <form
            onSubmit={(e) => void handleSaveMcp(e)}
            className="rounded-[var(--radius-md)] border p-4 space-y-3"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div className="text-body-sm font-semibold text-[var(--text-primary)]">
              {tr("添加 / 更新 MCP 服务器", "Add / Update MCP Server")}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block space-y-1">
                <span className="text-footnote text-[var(--text-secondary)]">{tr("命名空间名称 *", "Namespace Name *")}</span>
                <input
                  required
                  value={mcpName}
                  onChange={(e) => setMcpName(e.target.value)}
                  placeholder={tr("例如：github / context7", "e.g., github / context7")}
                  className="rw-input w-full font-mono-code"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-footnote text-[var(--text-secondary)]">{tr("传输方式", "Transport")}</span>
                <select
                  value={mcpTransport}
                  onChange={(e) => setMcpTransport(e.target.value as "stdio" | "streamable_http")}
                  className="rw-input w-full"
                >
                  <option value="stdio">{tr("Stdio（本地子进程）", "Stdio (Local Subprocess)")}</option>
                  <option value="streamable_http">{tr("Streamable HTTP（远程服务）", "Streamable HTTP (Remote)")}</option>
                </select>
              </label>
            </div>

            {mcpTransport === "stdio" ? (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <label className="block space-y-1">
                  <span className="text-footnote text-[var(--text-secondary)]">{tr("启动命令", "Command")}</span>
                  <input
                    required
                    value={mcpCommand}
                    onChange={(e) => setMcpCommand(e.target.value)}
                    placeholder="npx / node / uvx"
                    className="rw-input w-full font-mono-code"
                  />
                </label>
                <label className="block space-y-1 sm:col-span-2">
                  <span className="text-footnote text-[var(--text-secondary)]">{tr("参数（空格分隔）", "Arguments (space-separated)")}</span>
                  <input
                    value={mcpArgs}
                    onChange={(e) => setMcpArgs(e.target.value)}
                    placeholder="-y @upstash/context7-mcp"
                    className="rw-input w-full font-mono-code"
                  />
                </label>
              </div>
            ) : (
              <label className="block space-y-1">
                <span className="text-footnote text-[var(--text-secondary)]">MCP Endpoint URL</span>
                <input
                  required
                  value={mcpUrl}
                  onChange={(e) => setMcpUrl(e.target.value)}
                  placeholder="https://mcp.example.com/mcp"
                  className="rw-input w-full font-mono-code"
                />
              </label>
            )}

            <label className="block space-y-1">
              <span className="text-footnote text-[var(--text-secondary)]">
                {mcpTransport === "stdio"
                  ? tr("环境变量（每行 KEY=VALUE，可选）", "Environment Variables (KEY=VALUE per line, optional)")
                  : tr("请求头（每行 Header=Value，可选）", "Headers (Header=Value per line, optional)")}
              </span>
              <textarea
                rows={2}
                value={mcpEnvText}
                onChange={(e) => setMcpEnvText(e.target.value)}
                placeholder={mcpTransport === "stdio" ? "GITHUB_TOKEN=ghp_..." : "Authorization=Bearer ..."}
                className="rw-input w-full font-mono-code text-footnote resize-y"
              />
            </label>

            <div className="flex justify-end">
              <button type="submit" className="rw-btn rw-btn-primary">
                <Plus className="w-3.5 h-3.5" />
                {tr("保存 MCP 连接器", "Save MCP Connector")}
              </button>
            </div>
          </form>

          {/* Configured MCP Servers */}
          <div className="space-y-2.5">
            {mcpServers.length === 0 ? (
              <div className="py-6 text-center text-footnote text-[var(--text-muted)]">
                {tr("暂无已配置的 MCP 服务器。从上方选一个模板即可开始。", "No MCP servers configured. Pick a preset above to get started.")}
              </div>
            ) : (
              mcpServers.map((st) => (
                <div
                  key={st.config.id}
                  className="rounded-[var(--radius-md)] border p-3.5 space-y-2"
                  style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
                >
                  <div className="flex items-center justify-between gap-3 flex-wrap">
                    <div className="flex items-center gap-2 min-w-0">
                      <Server className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
                      <span className="text-body-sm font-semibold font-mono-code text-[var(--text-primary)]">
                        {st.config.name}
                      </span>
                      <span
                        className="rw-badge font-mono-code text-micro"
                        style={
                          st.state === "connected"
                            ? { backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }
                            : st.state === "error"
                              ? { backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }
                              : { backgroundColor: "var(--bg-inset)", color: "var(--text-muted)" }
                        }
                      >
                        {st.state === "connected"
                          ? tr(`已连接 · ${st.tools.length} 工具`, `Connected · ${st.tools.length} tools`)
                          : st.state === "error"
                            ? tr("连接失败", "Failed")
                            : tr("未连接", "Disconnected")}
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={probingId === st.config.id}
                        onClick={() => void handleProbeMcp(st.config.id)}
                        className="rw-btn text-footnote py-1 px-2.5"
                      >
                        <RefreshCw className={`w-3 h-3 ${probingId === st.config.id ? "animate-spin" : ""}`} />
                        {probingId === st.config.id ? tr("探测中...", "Probing...") : tr("探测连接", "Probe")}
                      </button>
                      {confirmDelMcp === st.config.id ? (
                        <>
                          <button
                            type="button"
                            onClick={async () => {
                              await riffwaveApi.deleteMcpServer(st.config.id);
                              setConfirmDelMcp(null);
                              await refreshExtensions();
                            }}
                            className="rw-btn rw-btn-danger text-caption py-1 px-2"
                          >
                            {tr("确认删除", "Confirm delete")}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDelMcp(null)}
                            className="rw-btn rw-btn-ghost text-caption py-1 px-2"
                          >
                            {tr("取消", "Cancel")}
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDelMcp(st.config.id)}
                          className="rw-btn rw-btn-ghost p-1.5 text-[var(--status-err)]"
                          aria-label={tr("删除 MCP 服务器", "Delete MCP server")}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="text-caption font-mono-code text-[var(--text-muted)] truncate">
                    {st.config.transport.kind === "stdio"
                      ? `${st.config.transport.command} ${(st.config.transport.args ?? []).join(" ")}`
                      : st.config.transport.url}
                  </div>
                  {st.lastError && (
                    <div className="text-footnote text-[var(--status-err)] break-words">{st.lastError}</div>
                  )}
                  {st.tools.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {st.tools.map((t) => (
                        <span
                          key={t.qualifiedName}
                          title={t.description}
                          className="px-2 py-0.5 rounded-[var(--radius-xs)] text-caption font-mono-code border"
                          style={{
                            backgroundColor: "var(--bg-elevated)",
                            borderColor: "var(--border-subtle)",
                            color: "var(--text-secondary)",
                          }}
                        >
                          {t.toolName}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* TAB 2: SKILLS (SKILL.md) */}
      {tab === "skills" && (
        <div className="flex-1 overflow-y-auto rw-scroll p-5 space-y-5">
          <form
            onSubmit={(e) => void handleSaveSkill(e)}
            className="rounded-[var(--radius-md)] border p-4 space-y-3"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div className="text-body-sm font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
              <Sparkles className="w-4 h-4 text-[var(--accent-primary)]" />
              {tr("新建 / 更新 Skill（写入真实 SKILL.md）", "New / Update Skill (writes SKILL.md)")}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <label className="block space-y-1">
                <span className="text-footnote text-[var(--text-secondary)]">{tr("英文标识符 *", "Identifier *")}</span>
                <input
                  required
                  value={skillName}
                  onChange={(e) => setSkillName(e.target.value)}
                  placeholder="code-reviewer"
                  className="rw-input w-full font-mono-code"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-footnote text-[var(--text-secondary)]">{tr("保存作用域", "Scope")}</span>
                <select
                  value={skillScope}
                  onChange={(e) => setSkillScope(e.target.value as "workspace" | "global")}
                  className="rw-input w-full"
                >
                  <option value="workspace" disabled={!hasWorkspace}>
                    {tr("工作区（.riffwave/skills）", "Workspace (.riffwave/skills)")}
                  </option>
                  <option value="global">{tr("全局（用户目录）", "Global (User Home)")}</option>
                </select>
              </label>
              <label className="block space-y-1">
                <span className="text-footnote text-[var(--text-secondary)]">{tr("简要描述", "Description")}</span>
                <input
                  value={skillDesc}
                  onChange={(e) => setSkillDesc(e.target.value)}
                  placeholder={tr("审查并发安全与错误处理规范", "Review concurrency safety and error handling")}
                  className="rw-input w-full"
                />
              </label>
            </div>
            <label className="block space-y-1">
              <span className="text-footnote text-[var(--text-secondary)]">{tr("技能指令正文（Markdown）*", "Skill Instructions (Markdown) *")}</span>
              <textarea
                required
                rows={4}
                value={skillBody}
                onChange={(e) => setSkillBody(e.target.value)}
                placeholder={tr("当用户请求代码审查时，依次执行以下检查...", "When asked to review code, perform the following checks...")}
                className="rw-input w-full font-mono-code text-footnote resize-y"
              />
            </label>
            <div className="flex justify-end">
              <button type="submit" className="rw-btn rw-btn-primary">
                <Check className="w-3.5 h-3.5" />
                {tr("保存 SKILL.md", "Save SKILL.md")}
              </button>
            </div>
          </form>

          <div className="space-y-2">
            <div className="text-footnote font-semibold text-[var(--text-secondary)]">
              {tr(
                "已发现的 Skills（自动扫描 `.riffwave/skills`、`.claude/skills`、`.agents/skills` 与全局目录）",
                "Discovered Skills (auto-scanned from `.riffwave/skills`, `.claude/skills`, `.agents/skills`, and global dir)"
              )}
            </div>
            {skills.length === 0 ? (
              <div className="py-6 text-center text-footnote text-[var(--text-muted)]">
                {tr(
                  "当前未发现任何 SKILL.md 文件。在上方创建或在项目 `.riffwave/skills/<name>/SKILL.md` 添加。",
                  "No SKILL.md files found. Create one above or add `.riffwave/skills/<name>/SKILL.md`."
                )}
              </div>
            ) : (
              skills.map((s) => (
                <div
                  key={s.path}
                  className="rounded-[var(--radius-sm)] border p-3 flex items-start justify-between gap-3"
                  style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
                >
                  <div className="space-y-0.5 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <FileText className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
                      <span className="text-body-sm font-mono-code font-semibold text-[var(--text-primary)]">
                        {s.name}
                      </span>
                      <span
                        className="rw-badge font-mono-code text-micro"
                        style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-muted)" }}
                      >
                        {s.source}
                      </span>
                    </div>
                    <div className="text-footnote text-[var(--text-secondary)]">{s.description}</div>
                    <div className="text-caption font-mono-code text-[var(--text-muted)] truncate">{s.path}</div>
                  </div>
                  <label className="flex items-center gap-1.5 text-footnote text-[var(--text-secondary)] shrink-0 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={s.enabled}
                      onChange={async (e) => {
                        await riffwaveApi.toggleSkill(s.name, e.target.checked);
                        await refreshExtensions();
                      }}
                    />
                    {tr("启用", "Enabled")}
                  </label>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* TAB 3: CUSTOM TOOL PLUGINS */}
      {tab === "plugins" && (
        <div className="flex-1 overflow-y-auto rw-scroll p-5 space-y-5">
          <form
            onSubmit={(e) => void handleSavePlugin(e)}
            className="rounded-[var(--radius-md)] border p-4 space-y-3"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div className="text-body-sm font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
              <Wrench className="w-4 h-4 text-[var(--accent-primary)]" />
              {tr("创建自定义工具插件（向 Agent 暴露为 `plugin__<name>`）", "Create Custom Tool Plugin (exposed as `plugin__<name>`)")}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <label className="block space-y-1">
                <span className="text-footnote text-[var(--text-secondary)]">{tr("工具名称 *", "Tool Name *")}</span>
                <input
                  required
                  value={plugName}
                  onChange={(e) => setPlugName(e.target.value)}
                  placeholder="run_linter"
                  className="rw-input w-full font-mono-code"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-footnote text-[var(--text-secondary)]">{tr("执行方式", "Execution")}</span>
                <select
                  value={plugKind}
                  onChange={(e) => setPlugKind(e.target.value as "command" | "webhook")}
                  className="rw-input w-full"
                >
                  <option value="command">{tr("本地命令（Shell Command）", "Local Command (Shell)")}</option>
                  <option value="webhook">HTTP Webhook</option>
                </select>
              </label>
              <label className="block space-y-1">
                <span className="text-footnote text-[var(--text-secondary)]">{tr("用途描述 *", "Description *")}</span>
                <input
                  required
                  value={plugDesc}
                  onChange={(e) => setPlugDesc(e.target.value)}
                  placeholder={tr("运行项目静态检查并返回诊断", "Run static checks and return diagnostics")}
                  className="rw-input w-full"
                />
              </label>
            </div>

            {plugKind === "command" ? (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <label className="block space-y-1">
                  <span className="text-footnote text-[var(--text-secondary)]">{tr("可执行文件 *", "Executable *")}</span>
                  <input
                    required
                    value={plugExe}
                    onChange={(e) => setPlugExe(e.target.value)}
                    placeholder="node / python / cargo"
                    className="rw-input w-full font-mono-code"
                  />
                </label>
                <label className="block space-y-1 sm:col-span-2">
                  <span className="text-footnote text-[var(--text-secondary)]">{tr("默认参数", "Default Arguments")}</span>
                  <input
                    value={plugArgs}
                    onChange={(e) => setPlugArgs(e.target.value)}
                    placeholder="scripts/check.mjs"
                    className="rw-input w-full font-mono-code"
                  />
                </label>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <label className="block space-y-1 sm:col-span-2">
                  <span className="text-footnote text-[var(--text-secondary)]">Webhook URL *</span>
                  <input
                    required
                    value={plugUrl}
                    onChange={(e) => setPlugUrl(e.target.value)}
                    placeholder="https://api.example.com/hook"
                    className="rw-input w-full font-mono-code"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-footnote text-[var(--text-secondary)]">{tr("HTTP 方法", "HTTP Method")}</span>
                  <select
                    value={plugMethod}
                    onChange={(e) => setPlugMethod(e.target.value)}
                    className="rw-input w-full font-mono-code"
                  >
                    <option value="POST">POST</option>
                    <option value="GET">GET</option>
                    <option value="PUT">PUT</option>
                  </select>
                </label>
              </div>
            )}

            <label className="block space-y-1">
              <span className="text-footnote text-[var(--text-secondary)]">{tr("参数 JSON Schema", "Input JSON Schema")}</span>
              <textarea
                rows={3}
                value={plugSchema}
                onChange={(e) => setPlugSchema(e.target.value)}
                className="rw-input w-full font-mono-code text-footnote resize-y"
              />
            </label>

            <div className="flex items-center justify-between">
              <label className="flex items-center gap-2 text-footnote text-[var(--text-secondary)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={plugApproval}
                  onChange={(e) => setPlugApproval(e.target.checked)}
                />
                {tr("执行前弹出人工确认", "Require approval before execution")}
              </label>
              <button type="submit" className="rw-btn rw-btn-primary">
                <Plus className="w-3.5 h-3.5" />
                {tr("保存自定义工具", "Save Custom Tool")}
              </button>
            </div>
          </form>

          <div className="space-y-2">
            {plugins.length === 0 ? (
              <div className="py-6 text-center text-footnote text-[var(--text-muted)]">
                {tr("暂无自定义工具插件。可在此挂载内部脚本、CI 触发器或 Webhook。", "No custom tool plugins yet. Attach local scripts, CI triggers, or webhooks.")}
              </div>
            ) : (
              plugins.map((p) => (
                <div
                  key={p.id}
                  className="rounded-[var(--radius-sm)] border p-3 flex items-center justify-between gap-3"
                  style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-2">
                      {p.execution.kind === "webhook" ? (
                        <Webhook className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                      ) : (
                        <Wrench className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                      )}
                      <span className="text-body-sm font-mono-code font-semibold text-[var(--text-primary)]">
                        plugin__{p.name}
                      </span>
                    </div>
                    <div className="text-footnote text-[var(--text-secondary)] truncate">{p.description}</div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <label className="flex items-center gap-1 text-footnote text-[var(--text-secondary)] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={p.enabled}
                        onChange={async (e) => {
                          await riffwaveApi.togglePlugin(p.id, e.target.checked);
                          await refreshExtensions();
                        }}
                      />
                      {tr("启用", "Enabled")}
                    </label>
                    {confirmDelPlug === p.id ? (
                      <>
                        <button
                          type="button"
                          onClick={async () => {
                            await riffwaveApi.deletePlugin(p.id);
                            setConfirmDelPlug(null);
                            await refreshExtensions();
                          }}
                          className="rw-btn rw-btn-danger text-caption py-1 px-2"
                        >
                          {tr("确认删除", "Confirm delete")}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDelPlug(null)}
                          className="rw-btn rw-btn-ghost text-caption py-1 px-2"
                        >
                          {tr("取消", "Cancel")}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDelPlug(p.id)}
                        className="rw-btn rw-btn-ghost p-1 text-[var(--status-err)]"
                        aria-label={tr("删除插件", "Delete plugin")}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </dialog>
  );
}
