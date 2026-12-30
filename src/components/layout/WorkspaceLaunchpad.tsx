import { useMemo, useState } from "react";
import {
  ArrowRight,
  Cpu,
  FileText,
  FolderOpen,
  FolderPlus,
  GitBranch,
  MessageSquarePlus,
  Pin,
  Search,
  Server,
  SlidersHorizontal,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { getAppIconPreset } from "@/lib/app-icons";
import { getThemePresetCopy, useI18n } from "@/lib/i18n";
import { getRailModuleMeta } from "@/lib/modules";
import { THEME_PRESETS } from "@/types/riffwave";

function formatRelativeDate(iso: string, en = false): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(diffMs) || diffMs < 60_000) return en ? "Just now" : "刚刚";
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return en ? `${mins}m ago` : `${mins} 分钟前`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return en ? `${hrs}h ago` : `${hrs} 小时前`;
  const days = Math.floor(hrs / 24);
  return en ? `${days}d ago` : `${days} 天前`;
}

export function WorkspaceLaunchpad() {
  const {
    workspacePath,
    hasWorkspace,
    requestOpenWorkspace,
    pickWorkspace,
    pickAndOpenFiles,
    recentWorkspaces,
    togglePinWorkspace,
    removeRecentWorkspace,
    setLaunchpadOpen,
    enterScratchpad,
    enabledModules,
    themePreset,
    setThemePreset,
    preferences,
    isTauri,
    providers,
    clis,
    gatewayStatus,
    openModelHub,
    notify,
  } = useWorkbench();

  const [manualOpen, setManualOpen] = useState(false);
  const [pathDraft, setPathDraft] = useState("");
  const [search, setSearch] = useState("");
  const { lang, isEn, tr } = useI18n();
  const activeAppIcon = getAppIconPreset(preferences.appIcon);
  const aiEnabled = enabledModules.includes("ai");
  const fallbackModule = getRailModuleMeta(enabledModules[0] ?? "ai");
  const FallbackIcon = fallbackModule.icon;

  const readyProviders = useMemo(
    () =>
      providers.filter(
        (p) => p.enabled && (p.hasApiKey || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(p.baseUrl))
      ),
    [providers]
  );

  const installedClis = useMemo(() => clis.filter((c) => c.installed), [clis]);

  const sortedRecent = useMemo(() => {
    const q = search.trim().toLowerCase();
    return [...recentWorkspaces]
      .filter((w) => !q || w.name.toLowerCase().includes(q) || w.path.toLowerCase().includes(q))
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
  }, [recentWorkspaces, search]);

  const handleOpenFolder = async () => {
    const picked = await pickWorkspace();
    if (!picked && !isTauri) {
      setManualOpen(true);
    }
  };

  const handleSubmitManualPath = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = pathDraft.trim();
    if (!trimmed) {
      notify("warn", tr("请输入有效的本地项目路径", "Enter a valid local project path"));
      return;
    }
    void requestOpenWorkspace(trimmed);
    setPathDraft("");
    setManualOpen(false);
  };

  return (
    <div
      className="flex-1 min-h-0 overflow-y-auto rw-scroll px-6 py-8 md:px-12 md:py-10"
      style={{ backgroundColor: "var(--bg-canvas)" }}
    >
      <div className="max-w-[1060px] mx-auto space-y-8">
        {/* Top Row: Brand Identity + Back to Active Project if any */}
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div className="space-y-1.5">
            <div className="flex items-center gap-2.5">
              <img
                src={activeAppIcon.png}
                alt="RiffWave"
                className="w-9 h-9 shrink-0"
                style={{ filter: "drop-shadow(0 2px 6px rgba(0,0,0,0.10))" }}
              />
              <h1 className="font-display text-display font-semibold tracking-tight text-[var(--text-primary)] m-0">
                RiffWave
              </h1>
              <span
                className="rw-badge font-mono-code text-caption"
                style={{
                  backgroundColor: isTauri ? "var(--status-ok-soft)" : "var(--bg-elevated)",
                  color: isTauri ? "var(--status-ok)" : "var(--text-muted)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                {isTauri ? tr("Rust 原生桌面端", "Rust Native Desktop") : tr("浏览器预览模式", "Web Preview")}
              </span>
            </div>
            <p className="text-body-sm text-[var(--text-secondary)] m-0 max-w-[56ch]">
              {tr(
                "面向 Vibe Coder 与现代开发者的原生轻量工作台。先打开一个本地项目，或直接进入无项目对话模式。",
                "A lightweight native workbench for vibe coders and modern developers. Open a local project or jump straight into scratchpad chat."
              )}
            </p>
          </div>

          {hasWorkspace && (
            <button
              type="button"
              onClick={() => setLaunchpadOpen(false)}
              className="rw-btn"
            >
              {tr("返回当前项目：", "Back to project: ")}
              {workspacePath.split(/[\\/]/).filter(Boolean).pop()}
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {/* Asymmetric 2-Column Main Hub */}
        <div className="grid grid-cols-1 lg:grid-cols-[1.35fr_1fr] gap-6 items-start">
          {/* LEFT: Primary Actions + Real Recent Workspaces */}
          <div className="space-y-5 min-w-0">
            {/* Primary Launch Actions */}
            <div
              className="rounded-[var(--radius-lg)] border p-5 space-y-4"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
                boxShadow: "var(--shadow-card)",
              }}
            >
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => void handleOpenFolder()}
                  className="rw-btn rw-btn-primary h-9 px-4 text-body-sm"
                >
                  <FolderOpen className="w-4 h-4" />
                  {tr("打开本地项目目录", "Open Local Project")}
                </button>
                {isTauri && (
                  <button
                    type="button"
                    onClick={() => void pickAndOpenFiles()}
                    className="rw-btn h-9 px-3.5 text-body-sm"
                  >
                    <FileText className="w-4 h-4 text-[var(--accent-primary)]" />
                    {tr("打开本地文件", "Open File")}
                  </button>
                )}
                <button
                  type="button"
                  onClick={enterScratchpad}
                  className="rw-btn h-9 px-3.5 text-body-sm"
                >
                  {aiEnabled ? (
                    <>
                      <MessageSquarePlus className="w-4 h-4 text-[var(--accent-primary)]" />
                      {tr("无项目快速对话", "Quick Chat")}
                    </>
                  ) : (
                    <>
                      <FallbackIcon className="w-4 h-4 text-[var(--accent-primary)]" />
                      {tr(`进入 ${fallbackModule.nameZh}`, `Open ${fallbackModule.nameEn}`)}
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => openModelHub("providers")}
                  className="rw-btn h-9 px-3.5 text-body-sm"
                >
                  <SlidersHorizontal className="w-4 h-4" />
                  {tr("配置模型与网关", "Models & Gateway")}
                </button>
              </div>

              {/* Manual path input drawer (instant, no fake path prefill) */}
              {manualOpen && (
                <form
                  onSubmit={handleSubmitManualPath}
                  className="pt-3 border-t space-y-2 rw-msg-enter"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="launchpad-path-input"
                      className="text-footnote font-medium text-[var(--text-secondary)]"
                    >
                      {tr(
                        "输入本机项目绝对路径（浏览器模式不支持原生目录弹窗，Tauri 桌面端会自动拉起系统选择器）",
                        "Enter an absolute local project path (browser preview cannot open the native folder picker; Tauri desktop opens it automatically)"
                      )}
                    </label>
                    <button
                      type="button"
                      onClick={() => setManualOpen(false)}
                      className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer p-0.5"
                      aria-label={tr("收起路径输入", "Collapse path input")}
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <div className="flex gap-2">
                    <input
                      id="launchpad-path-input"
                      autoFocus
                      type="text"
                      value={pathDraft}
                      onChange={(e) => setPathDraft(e.target.value)}
                      placeholder={tr(
                        "例如：D:\\Desktop\\riffwave 或 /Users/you/projects/app",
                        "e.g. D:\\Projects\\app or /Users/you/projects/app"
                      )}
                      className="rw-input flex-1 font-mono-code text-footnote"
                    />
                    <button type="submit" className="rw-btn rw-btn-primary">
                      {tr("打开", "Open")}
                    </button>
                  </div>
                </form>
              )}

              {!manualOpen && !isTauri && (
                <div className="text-footnote text-[var(--text-muted)] flex items-center justify-between gap-2 pt-1">
                  <span>
                    {tr(
                      "当前运行于浏览器预览环境；点击「打开本地项目目录」可手动绑定路径，或运行 `pnpm tauri dev` 连接本机文件系统。",
                      "Running in browser preview; click Open Local Project to enter a path, or run `pnpm tauri dev` for native filesystem access."
                    )}
                  </span>
                  <button
                    type="button"
                    onClick={() => setManualOpen(true)}
                    className="text-[var(--accent-primary)] font-medium hover:underline shrink-0 cursor-pointer"
                  >
                    {tr("手动输入路径", "Enter Path")}
                  </button>
                </div>
              )}
            </div>

            {/* Real Recent Projects */}
            <section
              className="rounded-[var(--radius-lg)] border overflow-hidden"
              style={{
                backgroundColor: "var(--bg-panel)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div
                className="px-4 py-3 border-b flex items-center justify-between gap-3"
                style={{ borderColor: "var(--border-subtle)" }}
              >
                <div className="flex items-center gap-2">
                  <span className="text-body-sm font-semibold text-[var(--text-primary)]">
                    {tr("最近打开的项目", "Recent Projects")}
                  </span>
                  <span className="text-footnote font-mono-code text-[var(--text-muted)]">
                    {recentWorkspaces.length}
                  </span>
                </div>
                {recentWorkspaces.length > 3 && (
                  <div className="relative w-[190px]">
                    <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      placeholder={tr("筛选最近项目...", "Filter recent projects...")}
                      className="rw-input w-full pl-7 py-1 text-footnote"
                    />
                  </div>
                )}
              </div>

              {sortedRecent.length === 0 ? (
                <div className="px-5 py-10 text-center space-y-2">
                  <div
                    className="w-10 h-10 rounded-[10px] mx-auto flex items-center justify-center border"
                    style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                  >
                    <FolderPlus className="w-5 h-5 text-[var(--text-muted)]" />
                  </div>
                  <div className="text-body-sm font-medium text-[var(--text-primary)]">
                    {recentWorkspaces.length === 0
                      ? tr("还没有最近项目记录", "No recent projects yet")
                      : tr("未找到匹配的最近项目", "No matching recent projects")}
                  </div>
                  <p className="text-footnote text-[var(--text-muted)] m-0 max-w-[38ch] mx-auto">
                    {recentWorkspaces.length === 0
                      ? tr(
                          "点击上方「打开本地项目目录」选择你的代码仓库；或者直接进入「无项目快速对话」随时与模型协作。",
                          "Click Open Local Project above to choose a repository, or start a Quick Chat without opening a folder."
                        )
                      : tr("请清空搜索关键词，或打开新的本地目录。", "Clear your search filter or open a new local folder.")}
                  </p>
                </div>
              ) : (
                <div className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
                  {sortedRecent.map((ws) => (
                    <div
                      key={ws.path}
                      className="group flex items-center justify-between gap-3 px-4 py-2.5 transition-colors hover:bg-[var(--bg-hover)]"
                    >
                      <button
                        type="button"
                        onClick={() => void requestOpenWorkspace(ws.path)}
                        className="flex-1 min-w-0 text-left flex items-center gap-3 cursor-pointer"
                      >
                        <div
                          className="w-8 h-8 rounded-[7px] shrink-0 flex items-center justify-center border"
                          style={{
                            backgroundColor: "var(--bg-elevated)",
                            borderColor: "var(--border-subtle)",
                          }}
                        >
                          <FolderOpen className="w-4 h-4 text-[var(--accent-primary)]" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="text-body-sm font-medium text-[var(--text-primary)] truncate">
                              {ws.name}
                            </span>
                            {ws.branch && (
                              <span
                                className="rw-badge font-mono-code text-caption"
                                style={{
                                  backgroundColor: "var(--bg-inset)",
                                  color: "var(--text-muted)",
                                }}
                              >
                                <GitBranch className="w-2.5 h-2.5" />
                                {ws.branch}
                              </span>
                            )}
                          </div>
                          <div className="text-footnote font-mono-code text-[var(--text-muted)] truncate">
                            {ws.path}
                          </div>
                        </div>
                      </button>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <span className="text-caption text-[var(--text-muted)] mr-1">
                          {formatRelativeDate(ws.lastOpenedAt, isEn)}
                        </span>
                        <button
                          type="button"
                          onClick={() => togglePinWorkspace(ws.path)}
                          className={`p-1.5 rounded-[6px] transition-colors cursor-pointer ${
                            ws.pinned
                              ? "text-[var(--accent-primary)] bg-[var(--accent-primary-soft)]"
                              : "text-[var(--text-muted)] opacity-0 group-hover:opacity-100 hover:bg-[var(--bg-active)]"
                          }`}
                          title={ws.pinned ? tr("取消置顶", "Unpin project") : tr("置顶项目", "Pin project")}
                          aria-label={ws.pinned ? tr("取消置顶", "Unpin project") : tr("置顶项目", "Pin project")}
                        >
                          <Pin className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => removeRecentWorkspace(ws.path)}
                          className="p-1.5 rounded-[6px] text-[var(--text-muted)] opacity-0 group-hover:opacity-100 hover:text-[var(--status-err)] hover:bg-[var(--status-err-soft)] transition-colors cursor-pointer"
                          title={tr("从最近记录移除", "Remove from recent")}
                          aria-label={tr("从最近记录移除", "Remove from recent")}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          {/* RIGHT: Real Readiness + 4-Theme Live Switcher */}
          <div className="space-y-5 min-w-0">
            {/* Real Environment Readiness */}
            <section
              className="rounded-[var(--radius-lg)] border p-4 space-y-3"
              style={{
                backgroundColor: "var(--bg-panel)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div className="flex items-center justify-between">
                <span className="text-body-sm font-semibold text-[var(--text-primary)]">
                  {tr("模型与引擎就绪状态", "Models & Engine Readiness")}
                </span>
                <button
                  type="button"
                  onClick={() => openModelHub("providers")}
                  className="text-footnote font-medium text-[var(--accent-primary)] hover:underline cursor-pointer"
                >
                  {tr("管理配置", "Configure")}
                </button>
              </div>

              <div className="space-y-2">
                <button
                  type="button"
                  onClick={() => openModelHub("providers")}
                  className="w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-[var(--radius-sm)] border text-left transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
                  style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Cpu className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
                    <div className="min-w-0">
                      <div className="text-body-sm font-medium text-[var(--text-primary)]">
                        {tr("模型供应商", "Model Providers")}
                      </div>
                      <div className="text-footnote text-[var(--text-muted)] truncate">
                        {readyProviders.length > 0
                          ? tr(
                              `已就绪 ${readyProviders.length} 个（主模型 ${readyProviders[0].defaultModel}）`,
                              `${readyProviders.length} ready (${readyProviders[0].defaultModel})`
                            )
                          : tr("尚未配置 API Key 或本地模型端点", "No API key or local endpoint configured")}
                      </div>
                    </div>
                  </div>
                  <span
                    className="rw-badge font-mono-code"
                    style={
                      readyProviders.length > 0
                        ? { backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }
                        : { backgroundColor: "var(--status-warn-soft)", color: "var(--status-warn)" }
                    }
                  >
                    {readyProviders.length > 0 ? tr("就绪", "Ready") : tr("待配置", "Setup")}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => openModelHub("gateway")}
                  className="w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-[var(--radius-sm)] border text-left transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
                  style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Server className="w-4 h-4 text-[var(--text-secondary)] shrink-0" />
                    <div className="min-w-0">
                      <div className="text-body-sm font-medium text-[var(--text-primary)]">
                        {tr("本地多协议网关", "Local Protocol Gateway")}
                      </div>
                      <div className="text-footnote font-mono-code text-[var(--text-muted)] truncate">
                        {gatewayStatus?.endpointUrl ?? "http://127.0.0.1:17425"}
                      </div>
                    </div>
                  </div>
                  <span
                    className="rw-badge font-mono-code border"
                    style={
                      gatewayStatus?.running
                        ? { backgroundColor: "var(--status-ok-soft)", borderColor: "transparent", color: "var(--status-ok)" }
                        : { backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)", color: "var(--text-secondary)" }
                    }
                  >
                    {gatewayStatus?.running
                      ? tr("运行中", "Running")
                      : isTauri
                        ? tr("已停止", "Stopped")
                        : tr("需桌面端", "Desktop")}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => openModelHub("clis")}
                  className="w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-[var(--radius-sm)] border text-left transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
                  style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Terminal className="w-4 h-4 text-[var(--text-secondary)] shrink-0" />
                    <div className="min-w-0">
                      <div className="text-body-sm font-medium text-[var(--text-primary)]">
                        {tr("本机编码 CLI", "Local Coding CLIs")}
                      </div>
                      <div className="text-footnote text-[var(--text-muted)] truncate">
                        {installedClis.length > 0
                          ? installedClis.map((c) => c.name).join(" · ")
                          : isTauri
                            ? tr(
                                "未检测到 claude / codex / codebuddy，可直连 API 使用",
                                "No claude / codex / codebuddy detected — direct APIs still work"
                              )
                            : tr(
                                "在 Tauri 桌面端自动探测本机 Claude Code / Codex",
                                "Auto-detects local Claude Code / Codex in Tauri Desktop"
                              )}
                      </div>
                    </div>
                  </div>
                  <span
                    className="rw-badge font-mono-code"
                    style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-muted)" }}
                  >
                    {installedClis.length} / {clis.length || 3}
                  </span>
                </button>
              </div>
            </section>

            {/* Four Built-in Switchable Theme Presets */}
            <section
              className="rounded-[var(--radius-lg)] border p-4 space-y-2.5"
              style={{
                backgroundColor: "var(--bg-panel)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div className="text-body-sm font-semibold text-[var(--text-primary)]">
                {tr("外观主题（4 套内置预设）", "Appearance (4 Built-in Presets)")}
              </div>
              <div className="grid grid-cols-2 gap-2">
                {THEME_PRESETS.map((preset) => {
                  const active = themePreset === preset.id;
                  const copy = getThemePresetCopy(preset.id, lang);
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => setThemePreset(preset.id)}
                      className="rounded-[var(--radius-sm)] border px-2.5 py-2 text-left transition-colors cursor-pointer flex items-center justify-between gap-2"
                      style={{
                        backgroundColor: active ? "var(--bg-selected)" : "var(--bg-elevated)",
                        borderColor: active ? "var(--accent-primary)" : "var(--border-subtle)",
                      }}
                    >
                      <div className="min-w-0">
                        <div className="text-footnote font-medium text-[var(--text-primary)] truncate">
                          {copy.name}
                        </div>
                        <div className="text-caption text-[var(--text-muted)] truncate">
                          {copy.subtitle}
                        </div>
                      </div>
                      <div className="flex items-center gap-0.5 shrink-0">
                        {preset.swatches.map((hex, i) => (
                          <span
                            key={i}
                            className="w-3 h-3 rounded-full border"
                            style={{
                              backgroundColor: hex,
                              borderColor: "rgba(128,128,128,0.35)",
                            }}
                          />
                        ))}
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}
