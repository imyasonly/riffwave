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
import { riffwaveApi } from "@/lib/riffwave-api";
import type { CustomToolPluginDto, McpServerConfigDto } from "@/types/riffwave";

interface McpPreset {
  id: string;
  name: string;
  label: string;
  desc: string;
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
    desc: "实时检索最新库与框架官方文档",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@upstash/context7-mcp"],
  },
  {
    id: "filesystem",
    name: "filesystem",
    label: "Filesystem 扩展访问",
    desc: "跨目录读写与批量文件操作",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
  },
  {
    id: "fetch",
    name: "fetch",
    label: "Fetch 网页与 API",
    desc: "标准 MCP HTTP/Markdown 网页抓取服务",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-fetch"],
  },
  {
    id: "playwright",
    name: "playwright",
    label: "Playwright 浏览器自动化",
    desc: "驱动无头浏览器进行页面检查与交互测试",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@playwright/mcp@latest"],
  },
  {
    id: "github",
    name: "github",
    label: "GitHub 连接器",
    desc: "管理 Issue、PR、代码检索与仓库操作",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
  },
  {
    id: "linear",
    name: "linear",
    label: "Linear 远程 MCP",
    desc: "通过 Streamable HTTP 连接 Linear 项目看板",
    transport: "streamable_http",
    url: "https://mcp.linear.app/mcp",
  },
];

const HUB_TABS: Array<{ id: PluginsHubTab; label: string }> = [
  { id: "mcp", label: "MCP 连接器" },
  { id: "skills", label: "Skills 技能库" },
  { id: "plugins", label: "自定义工具插件" },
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
    notify("info", `已载入 ${preset.label} 模板`, "点击「保存 MCP 连接器」后即可实时探测工具。");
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
      notify("success", "已保存 MCP 连接器", cfg.name);
    } catch (err) {
      notify("error", "保存 MCP 失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleProbeMcp = async (serverId: string) => {
    setProbingId(serverId);
    try {
      const status = await riffwaveApi.probeMcpServer(serverId, workspacePath || undefined);
      await refreshExtensions();
      if (status.state === "connected") {
        notify("success", "MCP 连接成功", `已发现 ${status.tools.length} 个工具（${status.lastLatencyMs ?? 0} ms）`);
      } else {
        notify("error", "MCP 探测失败", status.lastError || "无法建立连接");
      }
    } catch (err) {
      notify("error", "MCP 探测异常", err instanceof Error ? err.message : String(err));
    } finally {
      setProbingId(null);
    }
  };

  const handleSaveSkill = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!skillName.trim() || !skillBody.trim()) {
      notify("warn", "请填写 Skill 名称与指令正文");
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
      notify("success", "已写入 SKILL.md", "Agent 将在下次任务自动加载技能目录。");
    } catch (err) {
      notify("error", "保存 Skill 失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleSavePlugin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!plugName.trim() || !plugDesc.trim()) {
      notify("warn", "请填写插件名称和用途描述");
      return;
    }
    let parsedSchema: Record<string, unknown> = { type: "object", properties: {} };
    try {
      parsedSchema = JSON.parse(plugSchema) as Record<string, unknown>;
    } catch {
      notify("error", "输入参数 JSON Schema 格式无效");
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
      notify("success", "已添加自定义工具插件", `plugin__${plugin.name}`);
    } catch (err) {
      notify("error", "保存插件失败", err instanceof Error ? err.message : String(err));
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
              插件、MCP 连接器与 Skills 技能中心
            </h1>
            <p className="text-footnote text-[var(--text-muted)] m-0">
              对标 DeepSeek Harness 插件架构，将外部 MCP 工具、SKILL.md 工作流与自定义命令/Webhook 注入内置 Agent
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={closePluginsHub}
          className="rw-btn rw-btn-ghost p-1.5"
          aria-label="关闭插件中心"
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
                <span>{t.label}</span>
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
          刷新
        </button>
      </div>

      {/* TAB 1: MCP CONNECTORS */}
      {tab === "mcp" && (
        <div className="flex-1 overflow-y-auto rw-scroll p-5 space-y-5">
          {/* Quick Presets */}
          <div className="space-y-2">
            <div className="text-footnote font-semibold text-[var(--text-secondary)]">常用 MCP 预设模板</div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {MCP_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => applyMcpPreset(p)}
                  className="rounded-[var(--radius-sm)] border p-2.5 text-left hover:bg-[var(--bg-hover)] transition-colors cursor-pointer space-y-0.5"
                  style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
                >
                  <div className="text-body-sm font-medium text-[var(--text-primary)]">{p.label}</div>
                  <div className="text-caption text-[var(--text-muted)] line-clamp-2">{p.desc}</div>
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
            <div className="text-body-sm font-semibold text-[var(--text-primary)]">添加 / 更新 MCP 服务器</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block space-y-1">
                <span className="text-footnote text-[var(--text-secondary)]">命名空间名称 *</span>
                <input
                  required
                  value={mcpName}
                  onChange={(e) => setMcpName(e.target.value)}
                  placeholder="例如：github / context7"
                  className="rw-input w-full font-mono-code"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-footnote text-[var(--text-secondary)]">传输方式</span>
                <select
                  value={mcpTransport}
                  onChange={(e) => setMcpTransport(e.target.value as "stdio" | "streamable_http")}
                  className="rw-input w-full"
                >
                  <option value="stdio">Stdio（本地子进程）</option>
                  <option value="streamable_http">Streamable HTTP（远程服务）</option>
                </select>
              </label>
            </div>

            {mcpTransport === "stdio" ? (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <label className="block space-y-1">
                  <span className="text-footnote text-[var(--text-secondary)]">启动命令</span>
                  <input
                    required
                    value={mcpCommand}
                    onChange={(e) => setMcpCommand(e.target.value)}
                    placeholder="npx / node / uvx"
                    className="rw-input w-full font-mono-code"
                  />
                </label>
                <label className="block space-y-1 sm:col-span-2">
                  <span className="text-footnote text-[var(--text-secondary)]">参数（空格分隔）</span>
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
                {mcpTransport === "stdio" ? "环境变量（每行 KEY=VALUE，可选）" : "请求头（每行 Header=Value，可选）"}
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
                保存 MCP 连接器
              </button>
            </div>
          </form>

          {/* Configured MCP Servers */}
          <div className="space-y-2.5">
            {mcpServers.length === 0 ? (
              <div className="py-6 text-center text-footnote text-[var(--text-muted)]">
                暂无已配置的 MCP 服务器。从上方选一个模板即可开始。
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
                          ? `已连接 · ${st.tools.length} 工具`
                          : st.state === "error"
                            ? "连接失败"
                            : "未连接"}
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
                        {probingId === st.config.id ? "探测中..." : "探测连接"}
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
                            确认删除
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDelMcp(null)}
                            className="rw-btn rw-btn-ghost text-caption py-1 px-2"
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDelMcp(st.config.id)}
                          className="rw-btn rw-btn-ghost p-1.5 text-[var(--status-err)]"
                          aria-label="删除 MCP 服务器"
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
              新建 / 更新 Skill（写入真实 SKILL.md）
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <label className="block space-y-1">
                <span className="text-footnote text-[var(--text-secondary)]">英文标识符 *</span>
                <input
                  required
                  value={skillName}
                  onChange={(e) => setSkillName(e.target.value)}
                  placeholder="code-reviewer"
                  className="rw-input w-full font-mono-code"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-footnote text-[var(--text-secondary)]">保存作用域</span>
                <select
                  value={skillScope}
                  onChange={(e) => setSkillScope(e.target.value as "workspace" | "global")}
                  className="rw-input w-full"
                >
                  <option value="workspace" disabled={!hasWorkspace}>
                    工作区（.riffwave/skills）
                  </option>
                  <option value="global">全局（用户目录）</option>
                </select>
              </label>
              <label className="block space-y-1">
                <span className="text-footnote text-[var(--text-secondary)]">简要描述</span>
                <input
                  value={skillDesc}
                  onChange={(e) => setSkillDesc(e.target.value)}
                  placeholder="审查并发安全与错误处理规范"
                  className="rw-input w-full"
                />
              </label>
            </div>
            <label className="block space-y-1">
              <span className="text-footnote text-[var(--text-secondary)]">技能指令正文（Markdown）*</span>
              <textarea
                required
                rows={4}
                value={skillBody}
                onChange={(e) => setSkillBody(e.target.value)}
                placeholder="当用户请求代码审查时，依次执行以下检查..."
                className="rw-input w-full font-mono-code text-footnote resize-y"
              />
            </label>
            <div className="flex justify-end">
              <button type="submit" className="rw-btn rw-btn-primary">
                <Check className="w-3.5 h-3.5" />
                保存 SKILL.md
              </button>
            </div>
          </form>

          <div className="space-y-2">
            <div className="text-footnote font-semibold text-[var(--text-secondary)]">
              已发现的 Skills（自动扫描 `.riffwave/skills`、`.claude/skills`、`.agents/skills` 与全局目录）
            </div>
            {skills.length === 0 ? (
              <div className="py-6 text-center text-footnote text-[var(--text-muted)]">
                当前未发现任何 SKILL.md 文件。在上方创建或在项目 `.riffwave/skills/&lt;name&gt;/SKILL.md` 添加。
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
                    启用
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
              创建自定义工具插件（向 Agent 暴露为 `plugin__&lt;name&gt;`）
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <label className="block space-y-1">
                <span className="text-footnote text-[var(--text-secondary)]">工具名称 *</span>
                <input
                  required
                  value={plugName}
                  onChange={(e) => setPlugName(e.target.value)}
                  placeholder="run_linter"
                  className="rw-input w-full font-mono-code"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-footnote text-[var(--text-secondary)]">执行方式</span>
                <select
                  value={plugKind}
                  onChange={(e) => setPlugKind(e.target.value as "command" | "webhook")}
                  className="rw-input w-full"
                >
                  <option value="command">本地命令（Shell Command）</option>
                  <option value="webhook">HTTP Webhook</option>
                </select>
              </label>
              <label className="block space-y-1">
                <span className="text-footnote text-[var(--text-secondary)]">用途描述 *</span>
                <input
                  required
                  value={plugDesc}
                  onChange={(e) => setPlugDesc(e.target.value)}
                  placeholder="运行项目静态检查并返回诊断"
                  className="rw-input w-full"
                />
              </label>
            </div>

            {plugKind === "command" ? (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <label className="block space-y-1">
                  <span className="text-footnote text-[var(--text-secondary)]">可执行文件 *</span>
                  <input
                    required
                    value={plugExe}
                    onChange={(e) => setPlugExe(e.target.value)}
                    placeholder="node / python / cargo"
                    className="rw-input w-full font-mono-code"
                  />
                </label>
                <label className="block space-y-1 sm:col-span-2">
                  <span className="text-footnote text-[var(--text-secondary)]">默认参数</span>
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
                  <span className="text-footnote text-[var(--text-secondary)]">HTTP 方法</span>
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
              <span className="text-footnote text-[var(--text-secondary)]">参数 JSON Schema</span>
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
                执行前弹出人工确认
              </label>
              <button type="submit" className="rw-btn rw-btn-primary">
                <Plus className="w-3.5 h-3.5" />
                保存自定义工具
              </button>
            </div>
          </form>

          <div className="space-y-2">
            {plugins.length === 0 ? (
              <div className="py-6 text-center text-footnote text-[var(--text-muted)]">
                暂无自定义工具插件。可在此挂载内部脚本、CI 触发器或 Webhook。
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
                      启用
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
                          确认删除
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDelPlug(null)}
                          className="rw-btn rw-btn-ghost text-caption py-1 px-2"
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDelPlug(p.id)}
                        className="rw-btn rw-btn-ghost p-1 text-[var(--status-err)]"
                        aria-label="删除插件"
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
