import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  Check,
  ChevronDown,
  Copy,
  FileText,
  FolderOpen,
  Home,
  Minus,
  Search,
  Settings,
  Square,
  X,
} from "lucide-react";
import { Kbd, Tooltip } from "@/components/ui";
import {
  setTopHeaderActionsSlot,
  setTopHeaderNavSlot,
  useActiveEditorPath,
} from "@/lib/editor-status-store";
import { useKeymap } from "@/context/KeymapContext";
import { useWorkbench } from "@/context/WorkbenchContext";
import { getAppIconPreset } from "@/lib/app-icons";
import { getPathBasename } from "@/lib/file-path";
import { useI18n } from "@/lib/i18n";
import { getRailModuleMeta } from "@/lib/modules";
import { RunConfigsWidget } from "./RunConfigsWidget";

type OpenPopover = null | "workspace" | "run";

export function TopHeader() {
  const {
    workspacePath,
    hasWorkspace,
    hasStandaloneFiles,
    standaloneFiles,
    requestOpenWorkspace,
    pickAndOpenFiles,
    closeWorkspace,
    pickWorkspace,
    recentWorkspaces,
    activeTab,
    launchpadOpen,
    setLaunchpadOpen,
    setCommandPaletteOpen,
    gitStatus,
    gitRepositories,
    activeGitRepoPath,
    preferences,
    splashFlying,
    railHidden,
    enabledModules,
    openSettings,
    settingsOpen,
    totalGitChangesCount,
    totalGitConflictCount,
    activeDiagnostic,
    isTauri,
    notify,
  } = useWorkbench();
  const { tr } = useI18n();
  const activeEditorPath = useActiveEditorPath();
  const activeAppIcon = getAppIconPreset(preferences.appIcon);
  const { formatShortcut } = useKeymap();
  const paletteShortcut = formatShortcut("workbench.commandPalette");
  const soleModule = railHidden && enabledModules[0] ? getRailModuleMeta(enabledModules[0]) : null;
  const SoleModuleIcon = soleModule?.icon ?? null;
  const soleBadgeCount =
    soleModule?.id === "code"
      ? totalGitChangesCount
      : soleModule?.id === "ai" && activeDiagnostic
        ? 1
        : 0;
  const soleHasConflict = soleModule?.id === "code" && totalGitConflictCount > 0;

  const [openMenu, setOpenMenu] = useState<OpenPopover>(null);
  const [draftPath, setDraftPath] = useState("");
  const [isMaximized, setIsMaximized] = useState(false);

  const activeRepoName = useMemo(() => {
    if (gitRepositories.length < 2) return "";
    const target = (activeGitRepoPath || gitStatus?.repoRoot || "").replace(/\\/g, "/").toLowerCase();
    const hit = gitRepositories.find((r) => r.repoRoot.replace(/\\/g, "/").toLowerCase() === target);
    return hit?.name ?? "";
  }, [gitRepositories, activeGitRepoPath, gitStatus?.repoRoot]);

  const headerRef = useRef<HTMLElement>(null);

  // Sync maximized state & handle native custom titlebar controls (decorations: false)
  useEffect(() => {
    if (!isTauri) return;
    let unlisten: (() => void) | undefined;
    let active = true;
    const win = getCurrentWindow();
    void (async () => {
      try {
        const max = await win.isMaximized();
        if (active) setIsMaximized(max);
        const fn = await win.onResized(async () => {
          try {
            const next = await win.isMaximized();
            if (active) setIsMaximized(next);
          } catch {
            // ignore
          }
        });
        if (!active) {
          fn();
        } else {
          unlisten = fn;
        }
      } catch {
        // ignore
      }
    })();
    return () => {
      active = false;
      unlisten?.();
    };
  }, [isTauri]);

  const handleMinimize = useCallback(() => {
    if (!isTauri) return;
    void getCurrentWindow().minimize();
  }, [isTauri]);

  const handleToggleMaximize = useCallback(() => {
    if (!isTauri) return;
    void (async () => {
      const win = getCurrentWindow();
      await win.toggleMaximize();
      try {
        setIsMaximized(await win.isMaximized());
      } catch {
        // ignore
      }
    })();
  }, [isTauri]);

  const handleCloseWindow = useCallback(() => {
    if (!isTauri) return;
    void getCurrentWindow().close();
  }, [isTauri]);

  // Clean Esc + click-outside dismissal with zero click-through bugs
  useEffect(() => {
    if (!openMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // Let inner inputs inside a header popover (e.g. RunConfigsWidget inline editor) handle Escape first
        const t = e.target as HTMLElement | null;
        if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) {
          return;
        }
        e.stopPropagation();
        setOpenMenu(null);
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      if (headerRef.current && !headerRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [openMenu]);

  const projectName = hasWorkspace
    ? workspacePath.split(/[\\/]/).filter(Boolean).pop() || workspacePath
    : hasStandaloneFiles
      ? getPathBasename(activeEditorPath || standaloneFiles[0] || "") || tr("外部文件", "External File")
      : tr("无项目 · 快速对话", "Scratchpad · Quick Chat");

  const isMac =
    typeof navigator !== "undefined" &&
    /mac/i.test(navigator.platform || navigator.userAgent);
  const showCodeHeaderSlots = !launchpadOpen && (activeTab === "code" || activeTab === "git");

  return (
    <>
      {/* Transparent click-shield backdrop when any header popover is open — prevents accidental click-through */}
      {openMenu && (
        <div
          className="fixed inset-0 z-[39]"
          aria-hidden="true"
          onPointerDown={() => setOpenMenu(null)}
        />
      )}

      <header
        ref={headerRef}
        className={`h-[38px] shrink-0 flex items-center justify-between ${
          isTauri ? (isMac ? "pl-[78px] pr-3" : "pl-3 pr-0") : "px-3"
        } border-b select-none relative z-40`}
        style={{
          backgroundColor: "var(--bg-panel)",
          borderColor: "var(--border-subtle)",
        }}
        data-tauri-drag-region
      >
        {/* LEFT: Brand Home Button + Workspace Switcher */}
        <div className="flex items-center gap-2 min-w-0">
          <Tooltip label={launchpadOpen ? tr("关闭启动台", "Close Launchpad") : tr("返回项目启动台", "Open Launchpad")} side="bottom">
            <button
              type="button"
              onClick={() => {
                setOpenMenu(null);
                setLaunchpadOpen(!launchpadOpen);
              }}
              className="flex items-center gap-2 px-1.5 py-1 rounded-[var(--radius-sm)] transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              <img
                data-rw-brand-logo="true"
                src={activeAppIcon.png}
                alt="RiffWave"
                className="w-[22px] h-[22px] shrink-0 transition-opacity duration-150"
                style={{ opacity: splashFlying ? 0 : 1 }}
              />
              <span className="font-display font-semibold text-body-sm tracking-tight text-[var(--text-primary)]">
                RiffWave
              </span>
            </button>
          </Tooltip>

          <span className="text-[var(--border-strong)] text-body-sm select-none">/</span>

          {soleModule && SoleModuleIcon && (
            <>
              <Tooltip
                label={tr(
                  "单模块专注模式（已隐藏侧边栏）· 点击管理模块",
                  "Single-module focus mode (sidebar hidden) · Click to manage modules"
                )}
                side="bottom"
              >
                <button
                  type="button"
                  onClick={() => openSettings("appearance", "modules")}
                  className="rw-focus-pill-enter flex items-center gap-1.5 h-7 px-2 rounded-[var(--radius-sm)] border text-footnote font-medium transition-colors cursor-pointer hover:bg-[var(--bg-hover)] shrink-0"
                  style={{
                    backgroundColor: "var(--bg-selected)",
                    borderColor: "var(--border-default)",
                    color: "var(--text-primary)",
                  }}
                  aria-label={tr("管理工作区模块", "Manage workbench modules")}
                >
                  <SoleModuleIcon className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
                  <span className="whitespace-nowrap">
                    {tr(soleModule.nameZh, soleModule.nameEn)}
                  </span>
                  {soleBadgeCount > 0 && (
                    <span
                      className="min-w-[16px] h-[16px] px-1 rounded-full flex items-center justify-center text-micro font-semibold font-mono-code tabular-nums leading-none"
                      style={{
                        backgroundColor:
                          soleHasConflict || soleModule.id === "ai"
                            ? "var(--accent-primary)"
                            : "var(--bg-active)",
                        color:
                          soleHasConflict || soleModule.id === "ai"
                            ? "var(--accent-fg)"
                            : "var(--text-primary)",
                      }}
                    >
                      {soleBadgeCount > 99 ? "99" : soleBadgeCount}
                    </span>
                  )}
                </button>
              </Tooltip>
              <span className="text-[var(--border-strong)] text-body-sm select-none">/</span>
            </>
          )}

          {/* Workspace Switcher Trigger & Popover */}
          <div className="relative">
            <button
              type="button"
              onClick={() => {
                setDraftPath(workspacePath);
                setOpenMenu((prev) => (prev === "workspace" ? null : "workspace"));
              }}
              className="flex items-center gap-1.5 h-7 px-2.5 rounded-[var(--radius-sm)] border text-footnote font-medium transition-colors cursor-pointer hover:bg-[var(--bg-hover)]"
              style={{
                backgroundColor: openMenu === "workspace" ? "var(--bg-hover)" : "var(--bg-elevated)",
                borderColor: openMenu === "workspace" ? "var(--border-strong)" : "var(--border-subtle)",
                color: "var(--text-primary)",
              }}
              title={hasWorkspace ? workspacePath : tr("切换项目或进入启动台", "Switch project or open Launchpad")}
              aria-expanded={openMenu === "workspace"}
              aria-label={tr("切换项目目录", "Switch project folder")}
            >
              <FolderOpen className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
              <span className="max-w-[160px] truncate">{projectName}</span>
              {hasWorkspace && gitStatus?.branch && (
                <span className="hidden xl:inline text-caption font-mono-code text-[var(--text-muted)]">
                  {gitRepositories.length >= 2 && activeRepoName
                    ? `· ${activeRepoName} · ${gitStatus.branch}`
                    : `· ${gitStatus.branch}`}
                </span>
              )}
              <ChevronDown
                className={`w-3.5 h-3.5 text-[var(--text-muted)] shrink-0 transition-transform duration-150 ${
                  openMenu === "workspace" ? "rotate-180" : ""
                }`}
              />
            </button>

            {openMenu === "workspace" && (
              <div
                role="dialog"
                aria-label={tr("项目工作区切换", "Switch workspace")}
                className="absolute left-0 top-8 w-[390px] max-w-[92vw] rounded-[var(--radius-md)] border p-3 z-50 rw-popover space-y-3"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  borderColor: "var(--border-default)",
                  boxShadow: "var(--shadow-popover)",
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-footnote font-semibold text-[var(--text-secondary)]">
                    {tr("项目工作区", "Workspace")}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setOpenMenu(null);
                        setLaunchpadOpen(true);
                      }}
                      className="rw-btn rw-btn-ghost text-footnote py-1 px-2"
                    >
                      <Home className="w-3 h-3" />
                      {tr("启动台", "Launchpad")}
                    </button>
                    {isTauri && (
                      <>
                        <button
                          type="button"
                          onClick={async () => {
                            await pickAndOpenFiles();
                            setOpenMenu(null);
                          }}
                          className="rw-btn text-footnote py-1 px-2"
                        >
                          <FileText className="w-3 h-3" />
                          {tr("打开文件", "Open File")}
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            await pickWorkspace();
                            setOpenMenu(null);
                          }}
                          className="rw-btn text-footnote py-1 px-2"
                        >
                          <FolderOpen className="w-3 h-3" />
                          {tr("浏览目录", "Browse")}
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {/* Path Input Form */}
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!draftPath.trim()) {
                      notify(
                        "warn",
                        tr("路径不能为空", "Path cannot be empty"),
                        tr(
                          "请输入有效的本地项目路径，或点击「关闭当前项目」。",
                          "Enter a valid local project path, or click Close Project."
                        )
                      );
                      return;
                    }
                    void requestOpenWorkspace(draftPath);
                    setOpenMenu(null);
                  }}
                  className="flex gap-1.5"
                >
                  <input
                    autoFocus
                    type="text"
                    value={draftPath}
                    onChange={(e) => setDraftPath(e.target.value)}
                    className="rw-input flex-1 font-mono-code text-footnote"
                    placeholder={tr("输入本地项目路径（回车切换）...", "Enter local project path (Enter to open)...")}
                    aria-label={tr("工作区路径输入框", "Workspace path input")}
                  />
                  <button type="submit" className="rw-btn rw-btn-primary text-footnote">
                    {tr("打开", "Open")}
                  </button>
                </form>

                {/* Recent Projects */}
                {recentWorkspaces.length > 0 && (
                  <div className="space-y-1 pt-1 border-t" style={{ borderColor: "var(--border-subtle)" }}>
                    <div className="text-caption font-medium text-[var(--text-muted)] px-1 pb-0.5">
                      {tr("最近打开", "Recent Projects")}
                    </div>
                    <div className="max-h-[180px] overflow-y-auto rw-scroll space-y-0.5">
                      {recentWorkspaces.slice(0, 6).map((ws) => {
                        const isCurrent = ws.path === workspacePath;
                        return (
                          <button
                            key={ws.path}
                            type="button"
                            onClick={() => {
                              void requestOpenWorkspace(ws.path);
                              setOpenMenu(null);
                            }}
                            className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-[var(--radius-sm)] text-left transition-colors cursor-pointer hover:bg-[var(--bg-hover)]"
                            style={isCurrent ? { backgroundColor: "var(--bg-selected)" } : undefined}
                          >
                            <div className="min-w-0">
                              <div className="text-footnote font-medium text-[var(--text-primary)] truncate">
                                {ws.name}
                              </div>
                              <div className="text-caption font-mono-code text-[var(--text-muted)] truncate">
                                {ws.path}
                              </div>
                            </div>
                            {isCurrent && <Check className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {hasWorkspace && (
                  <div className="pt-2 border-t flex justify-between items-center" style={{ borderColor: "var(--border-subtle)" }}>
                    <span className="text-caption text-[var(--text-muted)]">
                      {tr("可随时关闭项目进入无项目模式", "Close anytime to enter scratchpad mode")}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        closeWorkspace();
                        setOpenMenu(null);
                      }}
                      className="rw-btn rw-btn-ghost text-footnote py-1 px-2 text-[var(--status-err)]"
                    >
                      <X className="w-3 h-3" />
                      {tr("关闭项目", "Close Project")}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {showCodeHeaderSlots && (
            <div
              ref={setTopHeaderNavSlot}
              className="hidden sm:flex items-center gap-0.5 pl-1.5 border-l shrink-0 empty:hidden"
              style={{ borderColor: "var(--border-subtle)" }}
            />
          )}
        </div>

        {/* CENTER: Frameless Window Drag & Double-Click Maximize Region */}
        <div
          className="flex-1 h-full min-w-[24px]"
          data-tauri-drag-region
          onDoubleClick={handleToggleMaximize}
        />

        {/* RIGHT: Code Layout Slot + IDEA-style Run/Services Widget + Command Palette + Native Window Controls */}
        <div className="flex items-center gap-1.5">
          {showCodeHeaderSlots && (
            <div
              ref={setTopHeaderActionsSlot}
              className="flex items-center gap-0.5 pr-1.5 border-r shrink-0 empty:hidden"
              style={{ borderColor: "var(--border-subtle)" }}
            />
          )}
          {hasWorkspace && !launchpadOpen && (
            <RunConfigsWidget
              open={openMenu === "run"}
              onOpenChange={(next) => setOpenMenu(next ? "run" : null)}
            />
          )}

          {/* Command Palette Trigger */}
          <Tooltip label={tr("打开命令面板", "Open Command Palette")} shortcut={paletteShortcut || undefined} side="bottom">
            <button
              type="button"
              onClick={() => setCommandPaletteOpen(true)}
              className="hidden md:flex items-center gap-2 h-7 px-2.5 rounded-[var(--radius-sm)] border text-footnote transition-colors cursor-pointer hover:bg-[var(--bg-hover)]"
              style={{
                backgroundColor: "var(--bg-inset)",
                borderColor: "var(--border-subtle)",
                color: "var(--text-muted)",
              }}
              aria-label={tr("打开命令面板", "Open Command Palette")}
            >
              <Search className="w-3 h-3" />
              <span className="hidden lg:inline">{tr("命令", "Commands")}</span>
              {paletteShortcut && <Kbd>{paletteShortcut}</Kbd>}
            </button>
          </Tooltip>

          {/* Compact Settings entry when IconRail is collapsed in Single-Module Focus Mode */}
          {railHidden && (
            <Tooltip
              label={tr("设置中心 · 主题、模块、字体与快捷键", "Settings · Theme, modules, fonts & keymap")}
              shortcut="Ctrl+,"
              side="bottom"
            >
              <button
                type="button"
                onClick={() => openSettings("appearance")}
                className="rw-focus-pill-enter w-7 h-7 rounded-[var(--radius-sm)] border flex items-center justify-center transition-colors cursor-pointer hover:bg-[var(--bg-hover)]"
                style={
                  settingsOpen
                    ? {
                        backgroundColor: "var(--bg-selected)",
                        borderColor: "var(--border-default)",
                        color: "var(--accent-primary)",
                      }
                    : {
                        backgroundColor: "var(--bg-inset)",
                        borderColor: "var(--border-subtle)",
                        color: "var(--text-muted)",
                      }
                }
                aria-label={tr("打开设置中心", "Open Settings")}
              >
                <Settings className="w-3.5 h-3.5" />
              </button>
            </Tooltip>
          )}

          {/* Native Frameless Window Controls (Windows / Linux Tauri Desktop; macOS uses native Overlay traffic lights) */}
          {isTauri && !isMac && (
            <div
              className="flex items-center h-[38px] ml-1.5 border-l"
              style={{ borderColor: "var(--border-subtle)" }}
            >
              <button
                type="button"
                onClick={handleMinimize}
                className="w-[40px] h-full flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                title={tr("最小化", "Minimize")}
                aria-label={tr("最小化窗口", "Minimize window")}
              >
                <Minus className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={handleToggleMaximize}
                className="w-[40px] h-full flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                title={isMaximized ? tr("还原窗口", "Restore window") : tr("最大化窗口", "Maximize window")}
                aria-label={isMaximized ? tr("还原窗口", "Restore window") : tr("最大化窗口", "Maximize window")}
              >
                {isMaximized ? (
                  <Copy className="w-3 h-3 rotate-180" />
                ) : (
                  <Square className="w-3 h-3" />
                )}
              </button>
              <button
                type="button"
                onClick={handleCloseWindow}
                className="w-[42px] h-full flex items-center justify-center text-[var(--text-secondary)] hover:text-white hover:bg-[#e81123] transition-colors cursor-pointer"
                title={tr("关闭窗口", "Close window")}
                aria-label={tr("关闭窗口", "Close window")}
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}
        </div>
      </header>
    </>
  );
}
