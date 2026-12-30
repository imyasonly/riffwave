import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownToLine,
  ArrowUpCircle,
  ChevronRight,
  Cpu,
  FileCode2,
  Folder,
  GitBranch,
  Keyboard,
  Palette,
  RefreshCw,
  Search,
  Settings,
  Terminal,
  X,
} from "lucide-react";
import { setStatusBarGitSlot, useActiveEditorStatus } from "@/lib/editor-status-store";
import { useKeymap } from "@/context/KeymapContext";
import { useWorkbench } from "@/context/WorkbenchContext";
import { isAbsoluteFilePath } from "@/lib/file-path";
import { getThemePresetCopy, useI18n } from "@/lib/i18n";
import { riffwaveApi } from "@/lib/riffwave-api";
import { type SymbolItem } from "@/types/riffwave";
import { getLanguageDotColor, getSymbolKindBadge } from "@/components/workspaces/code-diff/types";
import { GitRepoPicker } from "@/components/workspaces/git-pro/GitRepoPicker";

type BreadcrumbPopover =
  | null
  | { kind: "symbols" }
  | { kind: "dir"; dirPrefix: string; label: string };

export function StatusBar() {
  const {
    workspacePath,
    hasWorkspace,
    gitStatus,
    gitRepositories,
    gitReposScanning,
    activeGitRepoPath,
    hiddenGitRepoCount,
    selectGitRepo,
    addGitRepository,
    hideGitRepository,
    restoreHiddenGitRepositories,
    refreshGitRepositories,
    themePreset,
    isTauri,
    providers,
    gatewayStatus,
    setActiveTab,
    openSettings,
    preferences,
    activeTab,
    launchpadOpen,
    bottomPanelOpen,
    toggleBottomPanel,
    activeTerminalCount,
    gitLogUnreadAlerts,
    updateSnapshot,
  } = useWorkbench();
  const { presetShortName, conflicts } = useKeymap();
  const { lang, tr } = useI18n();
  const activeEditorStatus = useActiveEditorStatus();

  const [popover, setPopover] = useState<BreadcrumbPopover>(null);
  const [symbols, setSymbols] = useState<SymbolItem[]>([]);
  const [loadingSymbols, setLoadingSymbols] = useState(false);
  const [popSearch, setPopSearch] = useState("");
  const barRef = useRef<HTMLElement>(null);

  // Dismiss upward popover on outside click / Escape
  useEffect(() => {
    if (!popover) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPopover(null);
    };
    const onDown = (e: PointerEvent) => {
      if (barRef.current && !barRef.current.contains(e.target as Node)) {
        setPopover(null);
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [popover]);

  // Close popover when switching tabs or files
  useEffect(() => {
    setPopover(null);
  }, [activeEditorStatus?.path, activeTab, launchpadOpen]);

  // Load real Rust-extracted symbols when clicking the filename segment
  useEffect(() => {
    if (popover?.kind !== "symbols" || !activeEditorStatus) return;
    let cancelled = false;
    setLoadingSymbols(true);
    setPopSearch("");
    riffwaveApi
      .getFileSymbols(activeEditorStatus.content, activeEditorStatus.language)
      .then((items) => {
        if (!cancelled) setSymbols(items);
      })
      .catch(() => {
        if (!cancelled) setSymbols([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingSymbols(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeEditorStatus, popover]);

  const showCodeBreadcrumb =
    !launchpadOpen && (activeTab === "code" || activeTab === "git") && Boolean(activeEditorStatus?.path);

  const projectName = useMemo(() => {
    if (!hasWorkspace) return "";
    return workspacePath.split(/[\\/]/).filter(Boolean).pop() || workspacePath;
  }, [hasWorkspace, workspacePath]);

  const isExternalActiveFile = Boolean(
    activeEditorStatus?.path && isAbsoluteFilePath(activeEditorStatus.path)
  );

  const pathSegments = useMemo(() => {
    if (!activeEditorStatus?.path) return [];
    return activeEditorStatus.path.replace(/\\/g, "/").split("/").filter(Boolean);
  }, [activeEditorStatus?.path]);

  const filteredSymbols = useMemo(() => {
    const q = popSearch.trim().toLowerCase();
    if (!q) return symbols;
    return symbols.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.kind.toLowerCase().includes(q) ||
        (s.detail ?? "").toLowerCase().includes(q)
    );
  }, [popSearch, symbols]);

  const dirFiles = useMemo(() => {
    if (popover?.kind !== "dir" || !activeEditorStatus) return [];
    if (activeEditorStatus.getSiblingFiles) {
      return activeEditorStatus.getSiblingFiles(popover.dirPrefix, popSearch);
    }
    if (!activeEditorStatus.siblingFiles) return [];
    const prefix = popover.dirPrefix ? `${popover.dirPrefix}/` : "";
    const q = popSearch.trim().toLowerCase();
    const list = activeEditorStatus.siblingFiles.filter((p) => {
      const norm = p.replace(/\\/g, "/");
      if (prefix && !norm.startsWith(prefix)) return false;
      const rest = prefix ? norm.slice(prefix.length) : norm;
      // Direct children first (no nested slash), or match search query across subtree
      if (!q && rest.includes("/")) return false;
      if (q && !rest.toLowerCase().includes(q)) return false;
      return true;
    });
    return list.slice(0, 60);
  }, [activeEditorStatus, popSearch, popover]);

  const showCodeGitSlot =
    !launchpadOpen && (activeTab === "code" || activeTab === "git") && hasWorkspace;

  if (!preferences.showStatusBar) return null;

  const presetName = getThemePresetCopy(themePreset, lang).name;
  const readyCount = providers.filter(
    (p) => p.enabled && (p.hasApiKey || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(p.baseUrl))
  ).length;

  return (
    <footer
      ref={barRef}
      className="h-[28px] shrink-0 flex items-center justify-between gap-2 px-2.5 border-t text-caption font-mono-code select-none relative z-30"
      style={{
        backgroundColor: "var(--bg-rail)",
        borderColor: "var(--border-subtle)",
        color: "var(--text-muted)",
      }}
    >
      {/* ==================== LEFT: INTERACTIVE FILE PATH BREADCRUMB + SYMBOLS POPUP ==================== */}
      <div className="flex items-center gap-0.5 min-w-0 flex-1 rw-scroll-x">
        {showCodeBreadcrumb && activeEditorStatus ? (
          <>
            {projectName && !isExternalActiveFile && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setPopSearch("");
                    setPopover((prev) =>
                      prev?.kind === "dir" && prev.dirPrefix === ""
                        ? null
                        : { kind: "dir", dirPrefix: "", label: projectName }
                    );
                  }}
                  className="px-1 py-0.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer shrink-0"
                  title={tr("查看项目根目录文件", "Browse project root files")}
                >
                  {projectName}
                </button>
                <ChevronRight className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
              </>
            )}

            {pathSegments.map((seg, idx) => {
              const isLast = idx === pathSegments.length - 1;
              const dirPrefix = pathSegments.slice(0, idx + 1).join("/");
              const isDirActive = popover?.kind === "dir" && popover.dirPrefix === dirPrefix;
              const isSymActive = isLast && popover?.kind === "symbols";

              return (
                <span key={`${dirPrefix}-${idx}`} className="flex items-center gap-0.5 shrink-0">
                  {idx > 0 && <ChevronRight className="w-3 h-3 text-[var(--text-muted)] shrink-0" />}
                  {!isLast && isExternalActiveFile ? (
                    <span className="px-1 py-0.5 text-[var(--text-muted)]">{seg}</span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setPopSearch("");
                        if (isLast) {
                          setPopover((prev) => (prev?.kind === "symbols" ? null : { kind: "symbols" }));
                        } else {
                          setPopover((prev) =>
                            prev?.kind === "dir" && prev.dirPrefix === dirPrefix
                              ? null
                              : { kind: "dir", dirPrefix, label: seg }
                          );
                        }
                      }}
                      className="px-1 py-0.5 rounded-[var(--radius-xs)] transition-colors cursor-pointer hover:bg-[var(--bg-hover)]"
                      style={
                        isSymActive || isDirActive
                          ? {
                              backgroundColor: "var(--bg-selected)",
                              color: "var(--accent-primary)",
                              fontWeight: 600,
                            }
                          : isLast
                            ? { color: "var(--text-primary)", fontWeight: 500 }
                            : undefined
                      }
                      title={
                        isLast
                          ? tr(
                              `点击查看 ${seg} 中的类、方法与符号大纲`,
                              `View symbols and outline in ${seg}`
                            )
                          : tr(
                              `点击快速切换目录 ${dirPrefix} 下的文件`,
                              `Browse files in ${dirPrefix}`
                            )
                      }
                    >
                      {seg}
                    </button>
                  )}
                </span>
              );
            })}
          </>
        ) : !hasWorkspace ? (
          <span>{tr("无项目 · Scratchpad 对话模式", "Scratchpad · No project open")}</span>
        ) : null}
      </div>

      {/* ==================== RIGHT: CRISP EDITOR METADATA + MERGED GIT CONTROLS + COMPACT ICON CLUSTER ==================== */}
      <div className="flex items-center gap-2 shrink-0">
        {showCodeBreadcrumb && activeEditorStatus && (
          <div className="hidden lg:flex items-center gap-2 text-caption text-[var(--text-muted)] tabular-nums">
            <button
              type="button"
              onClick={() => setPopover((prev) => (prev?.kind === "symbols" ? null : { kind: "symbols" }))}
              className="hover:text-[var(--text-primary)] cursor-pointer"
              title={tr(
                `当前第 ${activeEditorStatus.line} 行，第 ${activeEditorStatus.col} 列（共 ${activeEditorStatus.totalLines} 行）· 点击打开符号大纲`,
                `Ln ${activeEditorStatus.line}, Col ${activeEditorStatus.col} (${activeEditorStatus.totalLines} lines) · Click for symbol outline`
              )}
            >
              {activeEditorStatus.line}:{activeEditorStatus.col}
            </button>
            <span className="hidden xl:inline">{activeEditorStatus.eol}</span>
            <span className="hidden xl:inline">UTF-8</span>
            <span className="text-[var(--text-secondary)] uppercase">
              {activeEditorStatus.language || "TEXT"}
            </span>
            <button
              type="button"
              onClick={() => openSettings("editor")}
              className="hidden xl:inline hover:text-[var(--text-primary)] px-1 py-0.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
              title={tr("点击调整自动保存设置", "Click to configure Auto Save")}
            >
              {preferences.autoSave === "off"
                ? tr("自动保存 · 关", "Auto Save · Off")
                : preferences.autoSave === "afterDelay"
                  ? tr(
                      `自动保存 · ${Math.round(preferences.autoSaveDelay / 100) / 10}s`,
                      `Auto Save · ${Math.round(preferences.autoSaveDelay / 100) / 10}s`
                    )
                  : preferences.autoSave === "onFocusChange"
                    ? tr("自动保存 · 失焦", "Auto Save · Blur")
                    : tr("自动保存 · 切窗", "Auto Save · Window")}
            </button>
          </div>
        )}

        {hasWorkspace && gitRepositories.length >= 2 && !showCodeGitSlot && (
          <GitRepoPicker
            repos={gitRepositories}
            activeRepoRoot={activeGitRepoPath || gitStatus?.repoRoot || ""}
            scanning={gitReposScanning}
            hiddenCount={hiddenGitRepoCount}
            compact
            placement="up"
            onSelect={selectGitRepo}
            onAddRepo={() => void addGitRepository()}
            onHideRepo={hideGitRepository}
            onRestoreHidden={restoreHiddenGitRepositories}
            onRescan={() => void refreshGitRepositories()}
          />
        )}
        {hasWorkspace && gitRepositories.length < 2 && gitStatus && !showCodeGitSlot && (
          <button
            type="button"
            onClick={() => setActiveTab("git")}
            className="flex items-center gap-1 px-1 py-0.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
            title={tr(
              `当前分支：${gitStatus.branch}（点击切换至变更面板）`,
              `Current branch: ${gitStatus.branch} (click to open Git view)`
            )}
          >
            <GitBranch className="w-3 h-3 text-[var(--accent-primary)]" />
            <span className="max-w-[96px] truncate text-[var(--text-secondary)]">
              {gitStatus.branch}
            </span>
          </button>
        )}

        {/* Merged GitBottomDock controls portal slot when Code/Git workspace is active */}
        {showCodeGitSlot && (
          <div
            ref={setStatusBarGitSlot}
            className="flex items-center gap-1 shrink-0 pl-1.5 border-l empty:hidden"
            style={{ borderColor: "var(--border-subtle)" }}
          />
        )}

        {/* Unified Bottom Drawer Trigger: Terminal + Git Log + Output inside one drawer */}
        <div
          className="flex items-center gap-0.5 pl-1.5 border-l"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <button
            type="button"
            onClick={() => toggleBottomPanel()}
            className="relative flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] transition-colors cursor-pointer hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            style={
              bottomPanelOpen
                ? { backgroundColor: "var(--bg-selected)", color: "var(--accent-primary)", fontWeight: 600 }
                : undefined
            }
            title={tr("打开/折叠底部面板：终端 · Git 日志 · 输出 (Ctrl+`)", "Toggle bottom drawer: Terminal · Git Log · Output (Ctrl+`)")}
            aria-label={tr("打开或折叠终端与日志面板", "Toggle terminal and Git log drawer")}
          >
            <Terminal className="w-3.5 h-3.5" />
            <span>{tr("终端", "Terminal")}</span>
            {activeTerminalCount > 0 && (
              <span
                className="w-1.5 h-1.5 rounded-full shrink-0"
                style={{ backgroundColor: "var(--status-ok)" }}
              />
            )}
            {gitLogUnreadAlerts > 0 && (
              <span
                className="px-1 rounded-full text-micro font-semibold tabular-nums leading-[14px]"
                style={{ backgroundColor: "var(--status-warn-soft)", color: "var(--status-warn)" }}
                title={tr(`${gitLogUnreadAlerts} 条未读 Git 日志告警`, `${gitLogUnreadAlerts} unread Git log alerts`)}
              >
                {gitLogUnreadAlerts}
              </span>
            )}
          </button>
        </div>

        {/* Compact In-App Update Pill (only visible when an update action/progress exists) */}
        {(() => {
          const phase = updateSnapshot?.phase;
          const ver = updateSnapshot?.availableRelease?.version;
          const isSkipped = Boolean(ver && ver === updateSnapshot?.settings.skippedVersion);
          if (phase === "available" && ver && !isSkipped) {
            return (
              <button
                type="button"
                onClick={() => openSettings("about")}
                className="flex items-center gap-1 px-2 py-0.5 rounded-full text-caption font-medium tabular-nums transition-colors cursor-pointer"
                style={{
                  backgroundColor: "var(--accent-primary-soft)",
                  color: "var(--accent-primary)",
                }}
                title={tr(`发现新版本 v${ver}，点击查看更新详情`, `Update v${ver} available — click for details`)}
              >
                <ArrowUpCircle className="w-3 h-3 shrink-0" />
                <span>↑ v{ver}</span>
              </button>
            );
          }
          if (phase === "downloading" || phase === "verifying") {
            const pct = updateSnapshot?.progress?.percent ?? 0;
            return (
              <button
                type="button"
                onClick={() => openSettings("about")}
                className="flex items-center gap-1 px-2 py-0.5 rounded-full text-caption font-medium tabular-nums transition-colors cursor-pointer"
                style={{
                  backgroundColor: "var(--accent-primary-soft)",
                  color: "var(--accent-primary)",
                }}
                title={tr("正在下载更新，点击查看进度", "Downloading update — click for progress")}
              >
                <ArrowDownToLine className="w-3 h-3 shrink-0" />
                <span>↓ {pct}%</span>
              </button>
            );
          }
          if (phase === "ready" && ver) {
            return (
              <button
                type="button"
                onClick={() => openSettings("about")}
                className="flex items-center gap-1 px-2 py-0.5 rounded-full text-caption font-medium tabular-nums transition-colors cursor-pointer"
                style={{
                  backgroundColor: "var(--status-ok-soft)",
                  color: "var(--status-ok)",
                }}
                title={tr(`v${ver} 已就绪，点击安装并重启`, `v${ver} ready — click to install and restart`)}
              >
                <RefreshCw className="w-3 h-3 shrink-0" />
                <span>{tr(`重启更新 v${ver}`, `Restart v${ver}`)}</span>
              </button>
            );
          }
          return null;
        })()}

        {/* Right-Edge Crisp Icon Cluster */}
        <div
          className="flex items-center gap-0.5 pl-1.5 border-l"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <button
            type="button"
            onClick={() => openSettings("models")}
            className="relative p-1 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
            title={
              gatewayStatus?.running
                ? tr(
                    `本地网关运行中 :${gatewayStatus.port} · ${readyCount} 个模型就绪（点击配置）`,
                    `Local gateway running :${gatewayStatus.port} · ${readyCount} provider(s) ready (click to configure)`
                  )
                : readyCount > 0
                  ? tr(
                      `${readyCount} 个模型供应商就绪（点击配置）`,
                      `${readyCount} model provider(s) ready (click to configure)`
                    )
                  : tr("未配置模型供应商（点击设置）", "No model providers configured (click to set up)")
            }
            aria-label={tr("模型与路由设置", "Model & Routing Settings")}
          >
            <Cpu className="w-3.5 h-3.5" />
            <span
              className="absolute top-0.5 right-0.5 w-1.5 h-1.5 rounded-full"
              style={{
                backgroundColor:
                  gatewayStatus?.running || readyCount > 0
                    ? "var(--status-ok)"
                    : "var(--status-warn)",
              }}
            />
          </button>

          <button
            type="button"
            onClick={() => openSettings("keymap")}
            className="relative p-1 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
            title={tr(
              `键位方案：${presetShortName}${conflicts.length > 0 ? `（${conflicts.length} 处冲突）` : ""}（点击设置）`,
              `Keymap: ${presetShortName}${conflicts.length > 0 ? ` (${conflicts.length} conflict(s))` : ""} (click to configure)`
            )}
            aria-label={tr("快捷键设置", "Keymap Settings")}
          >
            <Keyboard className="w-3.5 h-3.5" />
            {conflicts.length > 0 && (
              <span
                className="absolute top-0.5 right-0.5 w-1.5 h-1.5 rounded-full"
                style={{ backgroundColor: "var(--status-warn)" }}
              />
            )}
          </button>

          <button
            type="button"
            onClick={() => openSettings("appearance")}
            className="p-1 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
            title={tr(`当前主题：${presetName}（点击切换）`, `Theme: ${presetName} (click to switch)`)}
            aria-label={tr("外观与主题设置", "Appearance & Theme Settings")}
          >
            <Palette className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={() => openSettings("appearance")}
            className="p-1 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
            title={tr(`设置中心 (Ctrl+,) · ${isTauri ? "Tauri Rust" : "Web Preview"}`, `Settings (Ctrl+,) · ${isTauri ? "Tauri Rust" : "Web Preview"}`)}
            aria-label={tr("打开设置中心", "Open Settings")}
          >
            <Settings className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* ==================== UPWARD POPOVER: CLASS / METHODS OUTLINE OR FOLDER FILES ==================== */}
      {popover && activeEditorStatus && (
        <div
          className="absolute left-2.5 bottom-7 w-[360px] max-w-[92vw] rounded-[var(--radius-md)] border overflow-hidden z-50 rw-popover"
          style={{
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-default)",
            boxShadow: "var(--shadow-popover)",
          }}
        >
          <div
            className="px-2.5 py-2 border-b flex items-center justify-between gap-2"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div className="flex items-center gap-1.5 min-w-0 text-footnote font-sans font-semibold text-[var(--text-primary)]">
              {popover.kind === "symbols" ? (
                <>
                  <FileCode2 className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
                  <span className="truncate">
                    {tr(
                      `${pathSegments[pathSegments.length - 1]} · 类与方法大纲 (${symbols.length})`,
                      `${pathSegments[pathSegments.length - 1]} · Outline (${symbols.length})`
                    )}
                  </span>
                </>
              ) : (
                <>
                  <Folder className="w-3.5 h-3.5 text-[var(--accent-cyan)] shrink-0" />
                  <span className="truncate">
                    {tr(`${popover.label} 目录文件`, `Files in ${popover.label}`)}
                  </span>
                </>
              )}
            </div>
            <button
              type="button"
              onClick={() => setPopover(null)}
              className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="p-2 border-b" style={{ borderColor: "var(--border-subtle)" }}>
            <div className="relative">
              <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                autoFocus
                type="text"
                value={popSearch}
                onChange={(e) => setPopSearch(e.target.value)}
                placeholder={
                  popover.kind === "symbols"
                    ? tr("搜索类、方法、函数或字段...", "Search classes, methods, functions, or fields...")
                    : tr("筛选当前目录文件...", "Filter files in folder...")
                }
                className="rw-input w-full pl-6 pr-5 py-1 text-footnote font-sans"
              />
            </div>
          </div>

          <div className="max-h-[300px] overflow-y-auto rw-scroll p-1.5 space-y-0.5">
            {popover.kind === "symbols" ? (
              loadingSymbols ? (
                <div className="py-6 text-center text-footnote font-sans text-[var(--text-muted)]">
                  {tr("正在解析文件结构符号...", "Parsing file symbols...")}
                </div>
              ) : filteredSymbols.length === 0 ? (
                <div className="py-6 text-center text-footnote font-sans text-[var(--text-muted)]">
                  {symbols.length === 0
                    ? tr("当前文件未解析出类或方法符号", "No symbols found in this file")
                    : tr("无匹配符号", "No matching symbols")}
                </div>
              ) : (
                filteredSymbols.map((sym, idx) => {
                  const badge = getSymbolKindBadge(sym.kind);
                  const isNearLine = Math.abs(sym.line - activeEditorStatus.line) <= 2;
                  return (
                    <button
                      key={`${sym.name}-${sym.line}-${idx}`}
                      type="button"
                      onClick={() => {
                        activeEditorStatus.onJumpLine(sym.line);
                        setPopover(null);
                      }}
                      className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center justify-between gap-2 cursor-pointer transition-colors"
                      style={isNearLine ? { backgroundColor: "var(--bg-selected)" } : undefined}
                      title={tr(
                        `${sym.kind}: ${sym.name}${sym.detail ? ` — ${sym.detail}` : ""} (第 ${sym.line} 行)`,
                        `${sym.kind}: ${sym.name}${sym.detail ? ` — ${sym.detail}` : ""} (Line ${sym.line})`
                      )}
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <span
                          className="w-6 text-center font-mono-code text-micro font-semibold px-1 py-0 rounded shrink-0"
                          style={{
                            backgroundColor: "var(--bg-inset)",
                            color: badge.color,
                          }}
                        >
                          {badge.short}
                        </span>
                        <span className="font-mono-code text-footnote text-[var(--text-primary)] truncate">
                          {sym.name}
                        </span>
                      </span>
                      <span className="font-mono-code text-micro text-[var(--text-muted)] shrink-0 tabular-nums">
                        :{sym.line}
                      </span>
                    </button>
                  );
                })
              )
            ) : dirFiles.length === 0 ? (
              <div className="py-6 text-center text-footnote font-sans text-[var(--text-muted)]">
                {tr("该目录下暂无匹配文件", "No matching files in this folder")}
              </div>
            ) : (
              dirFiles.map((filePath) => {
                const norm = filePath.replace(/\\/g, "/");
                const name = norm.split("/").pop() || norm;
                const isCur = norm === activeEditorStatus.path.replace(/\\/g, "/");
                return (
                  <button
                    key={filePath}
                    type="button"
                    onClick={() => {
                      activeEditorStatus.onOpenFile(filePath);
                      setPopover(null);
                    }}
                    className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
                    style={isCur ? { backgroundColor: "var(--bg-selected)" } : undefined}
                    title={filePath}
                  >
                    <span
                      className="w-2 h-2 rounded-full shrink-0"
                      style={{ backgroundColor: getLanguageDotColor(filePath) }}
                    />
                    <span className="font-mono-code text-footnote text-[var(--text-primary)] truncate">
                      {name}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </footer>
  );
}
