import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Archive,
  Check,
  ChevronDown,
  CloudDownload,
  CloudUpload,
  FastForward,
  FolderGit2,
  GitBranch,
  GitMerge,
  History,
  Layers,
  ListOrdered,
  MoreHorizontal,
  PanelLeft,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  X,
  XCircle,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { GitRepoStatus, GitRepoSummary } from "@/types/riffwave";
import { GitRepoPicker } from "./GitRepoPicker";
import type { GitSubView } from "./types";

interface TabDef {
  id: GitSubView;
  label: string;
  icon: typeof GitBranch;
  badge?: number;
  dangerBadge?: boolean;
}

export interface RemoteActionOptions {
  action: "fetch" | "pull" | "push";
  rebase?: boolean;
  forceWithLease?: boolean;
  setUpstream?: boolean;
}

interface GitToolbarProps {
  gitStatus: GitRepoStatus | null;
  gitRepositories?: GitRepoSummary[];
  gitReposScanning?: boolean;
  activeRepoRoot?: string;
  hiddenRepoCount?: number;
  onSelectRepo?: (repoRoot: string) => void;
  onAddRepo?: () => void;
  onHideRepo?: (repoRoot: string) => void;
  onRestoreHiddenRepos?: () => void;
  onRescanRepos?: () => void;
  checkpointsCount: number;
  worktreesCount: number;
  subView: GitSubView;
  onChangeSubView: (view: GitSubView) => void;
  leftPaneOpen: boolean;
  onToggleLeftPane: () => void;
  showLeftToggle: boolean;
  onCheckoutBranch: (branchName: string, createNew: boolean) => Promise<void>;
  onCheckoutRemoteBranch: (remoteBranch: string) => Promise<void>;
  onRemoteAction: (opts: RemoteActionOptions) => Promise<void>;
  onContinueOperation: () => Promise<void>;
  onAbortOperation: () => Promise<void>;
  onRebaseSkip: () => Promise<void>;
  onOpenRepoSettings: (tab?: "remotes" | "config" | "cleanup" | "patch") => void;
  remoteBusy: "fetch" | "pull" | "push" | null;
  operationBusy: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  isVisible?: boolean;
}

export function GitToolbar({
  gitStatus,
  gitRepositories = [],
  gitReposScanning = false,
  activeRepoRoot,
  hiddenRepoCount = 0,
  onSelectRepo,
  onAddRepo,
  onHideRepo,
  onRestoreHiddenRepos,
  onRescanRepos,
  checkpointsCount,
  worktreesCount,
  subView,
  onChangeSubView,
  leftPaneOpen,
  onToggleLeftPane,
  showLeftToggle,
  onCheckoutBranch,
  onCheckoutRemoteBranch,
  onRemoteAction,
  onContinueOperation,
  onAbortOperation,
  onRebaseSkip,
  onOpenRepoSettings,
  remoteBusy,
  operationBusy,
  refreshing,
  onRefresh,
  isVisible = true,
}: GitToolbarProps) {
  const { tr } = useI18n();
  const opLabels = useMemo<Record<string, string>>(
    () => ({
      merging: tr("正在合并 (Merge)", "Merging"),
      rebasing: tr("正在变基 (Rebase)", "Rebasing"),
      cherry_picking: tr("正在拣选 (Cherry-Pick)", "Cherry-picking"),
      reverting: tr("正在回滚 (Revert)", "Reverting"),
      bisecting: tr("正在二分查找 (Bisect)", "Bisecting"),
    }),
    [tr]
  );
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const [branchQuery, setBranchQuery] = useState("");
  const [newBranchName, setNewBranchName] = useState("");
  const [branchSubmitting, setBranchSubmitting] = useState(false);
  const [remoteOptionsOpen, setRemoteOptionsOpen] = useState<"pull" | "push" | null>(null);
  const [confirmForcePush, setConfirmForcePush] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [confirmAbort, setConfirmAbort] = useState(false);

  useEffect(() => {
    if (remoteOptionsOpen !== "push") setConfirmForcePush(false);
  }, [remoteOptionsOpen]);

  const branchPopoverRef = useRef<HTMLDivElement>(null);
  const remotePopoverRef = useRef<HTMLDivElement>(null);
  const morePopoverRef = useRef<HTMLDivElement>(null);
  const tabListRef = useRef<HTMLDivElement>(null);
  const tabButtonRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [pillStyle, setPillStyle] = useState<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  });

  const changedCount = gitStatus?.files.length ?? 0;
  const conflictCount = gitStatus?.conflictCount ?? 0;
  const stashCount = gitStatus?.stashes.length ?? 0;

  // Keep the top bar ultra-clean: only core daily views ("提交变更" & "提交历史"),
  // plus "解决冲突" dynamically when conflicts exist. Advanced Git tools live cleanly under "更多 ▾".
  const tabs: TabDef[] = useMemo(() => {
    const list: TabDef[] = [
      { id: "changes", label: tr("提交变更", "Changes"), icon: Layers, badge: changedCount },
      { id: "graph", label: tr("提交历史", "History"), icon: GitBranch },
    ];
    if (conflictCount > 0 || subView === "conflicts") {
      list.push({
        id: "conflicts",
        label: tr("解决冲突", "Conflicts"),
        icon: GitMerge,
        badge: conflictCount,
        dangerBadge: true,
      });
    }
    return list;
  }, [changedCount, conflictCount, subView, tr]);

  const advancedTools = useMemo(
    () => [
      {
        id: "stash" as GitSubView,
        label: tr("临时贮藏 (Stash)", "Stash"),
        shortLabel: tr("临时贮藏", "Stash"),
        desc: tr("暂存未提交改动，方便切分支或拉取代码", "Shelve uncommitted changes before switching branches"),
        icon: Archive,
        badge: stashCount,
      },
      {
        id: "checkpoints" as GitSubView,
        label: tr("安全存档 / Reflog", "Checkpoints / Reflog"),
        shortLabel: tr("安全存档", "Checkpoints"),
        desc: tr("查看历史操作快照，随时回溯防止误操作", "Browse snapshots and reflog to recover from mistakes"),
        icon: History,
        badge: checkpointsCount,
      },
      {
        id: "rebase" as GitSubView,
        label: tr("整理提交 (Rebase)", "Interactive Rebase"),
        shortLabel: tr("整理提交", "Rebase"),
        desc: tr("合并、改写或重排最近几次提交记录", "Squash, reword, or reorder recent commits"),
        icon: ListOrdered,
        badge: 0,
      },
      {
        id: "worktrees" as GitSubView,
        label: tr("多工作树 (Worktrees)", "Worktrees"),
        shortLabel: tr("多工作树", "Worktrees"),
        desc: tr("同一仓库多目录并行开发不同分支", "Work on multiple branches in parallel directories"),
        icon: FolderGit2,
        badge: worktreesCount > 1 ? worktreesCount : 0,
      },
    ],
    [checkpointsCount, stashCount, tr, worktreesCount]
  );

  const activeAdvancedTool = advancedTools.find((t) => t.id === subView) ?? null;

  useLayoutEffect(() => {
    if (!isVisible) return;
    const updatePill = () => {
      const container = tabListRef.current;
      const activeBtn = tabButtonRefs.current[subView];
      if (!container || !activeBtn) {
        setPillStyle((prev) => (prev.ready ? { ...prev, ready: false } : prev));
        return;
      }
      setPillStyle({
        left: activeBtn.offsetLeft,
        width: activeBtn.offsetWidth,
        ready: true,
      });
    };
    updatePill();
    const ro = new ResizeObserver(updatePill);
    if (tabListRef.current) ro.observe(tabListRef.current);
    return () => ro.disconnect();
  }, [isVisible, subView, tabs]);

  // Esc + click-outside dismissal for popovers (scoped to visibility)
  useEffect(() => {
    if (!isVisible || (!branchMenuOpen && !remoteOptionsOpen && !moreMenuOpen)) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setBranchMenuOpen(false);
        setRemoteOptionsOpen(null);
        setMoreMenuOpen(false);
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      if (
        branchMenuOpen &&
        branchPopoverRef.current &&
        !branchPopoverRef.current.contains(e.target as Node)
      ) {
        setBranchMenuOpen(false);
      }
      if (
        remoteOptionsOpen &&
        remotePopoverRef.current &&
        !remotePopoverRef.current.contains(e.target as Node)
      ) {
        setRemoteOptionsOpen(null);
      }
      if (
        moreMenuOpen &&
        morePopoverRef.current &&
        !morePopoverRef.current.contains(e.target as Node)
      ) {
        setMoreMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [branchMenuOpen, isVisible, moreMenuOpen, remoteOptionsOpen]);

  const { localBranches, remoteBranches } = useMemo(() => {
    const all = gitStatus?.branches ?? [];
    const q = branchQuery.trim().toLowerCase();
    const filtered = q ? all.filter((b) => b.name.toLowerCase().includes(q)) : all;
    return {
      localBranches: filtered.filter((b) => !b.isRemote),
      remoteBranches: filtered.filter((b) => b.isRemote),
    };
  }, [branchQuery, gitStatus?.branches]);

  const handleSelectBranch = async (branchName: string, isRemote: boolean) => {
    if (!gitStatus || branchSubmitting) {
      setBranchMenuOpen(false);
      return;
    }
    if (!isRemote && branchName === gitStatus.branch) {
      setBranchMenuOpen(false);
      return;
    }
    setBranchSubmitting(true);
    try {
      if (isRemote) {
        await onCheckoutRemoteBranch(branchName);
      } else {
        await onCheckoutBranch(branchName, false);
      }
      setBranchMenuOpen(false);
    } finally {
      setBranchSubmitting(false);
    }
  };

  const handleCreateBranch = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newBranchName.trim();
    if (!trimmed || branchSubmitting) return;
    setBranchSubmitting(true);
    try {
      await onCheckoutBranch(trimmed, true);
      setNewBranchName("");
      setBranchMenuOpen(false);
    } finally {
      setBranchSubmitting(false);
    }
  };

  const hasRepo = Boolean(gitStatus);
  const ahead = gitStatus?.ahead ?? 0;
  const behind = gitStatus?.behind ?? 0;
  const opState = gitStatus?.operationState ?? "clean";
  const hasActiveOp = hasRepo && opState !== "clean";
  const noRepoTooltip = tr("请先在 Tauri 桌面端打开本地 Git 仓库", "Open a local Git repository in the desktop app first");

  return (
    <>
      {(branchMenuOpen || remoteOptionsOpen || moreMenuOpen) && (
        <div
          className="fixed inset-0 z-30"
          aria-hidden="true"
          onPointerDown={() => {
            setBranchMenuOpen(false);
            setRemoteOptionsOpen(null);
            setMoreMenuOpen(false);
          }}
        />
      )}

      <div
        className="h-[42px] px-3 border-b flex items-center justify-between gap-2 shrink-0 select-none relative z-40"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        {/* LEFT: Collapsible Sidebar Toggle + Branch Switcher Dropdown */}
        <div className="flex items-center gap-1.5 min-w-0 shrink-0">
          <button
            type="button"
            onClick={onToggleLeftPane}
            disabled={!hasRepo || !showLeftToggle}
            className="rw-btn rw-btn-ghost p-1.5"
            style={
              leftPaneOpen && hasRepo && showLeftToggle
                ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)" }
                : undefined
            }
            title={
              !hasRepo
                ? noRepoTooltip
                : !showLeftToggle
                  ? tr("当前视图无左侧栏", "No sidebar in current view")
                  : leftPaneOpen
                    ? tr("收起左侧栏", "Collapse sidebar")
                    : tr("展开左侧栏", "Expand sidebar")
            }
            aria-label={tr("切换左侧栏", "Toggle sidebar")}
          >
            <PanelLeft className="w-3.5 h-3.5" />
          </button>

          <div ref={branchPopoverRef} className="relative">
            {gitRepositories.length >= 2 && onSelectRepo && (
              <div className="mr-1 inline-flex align-middle">
                <GitRepoPicker
                  repos={gitRepositories}
                  activeRepoRoot={activeRepoRoot || gitStatus?.repoRoot || ""}
                  scanning={gitReposScanning}
                  hiddenCount={hiddenRepoCount}
                  compact
                  onSelect={onSelectRepo}
                  onAddRepo={onAddRepo}
                  onHideRepo={onHideRepo}
                  onRestoreHidden={onRestoreHiddenRepos}
                  onRescan={onRescanRepos}
                />
              </div>
            )}
            <button
              type="button"
              disabled={!hasRepo}
              onClick={() => {
                setBranchQuery("");
                setBranchMenuOpen((v) => !v);
                setRemoteOptionsOpen(null);
              }}
              className="flex items-center gap-1.5 h-7 px-2.5 rounded-[var(--radius-sm)] border text-footnote font-medium transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              style={{
                backgroundColor: branchMenuOpen ? "var(--bg-hover)" : "var(--bg-elevated)",
                borderColor: branchMenuOpen ? "var(--border-strong)" : "var(--border-default)",
                color: "var(--text-primary)",
              }}
              title={hasRepo ? tr(`当前分支：${gitStatus?.branch}`, `Current branch: ${gitStatus?.branch}`) : noRepoTooltip}
              aria-expanded={branchMenuOpen}
              aria-label={tr("切换或新建 Git 分支", "Switch or create Git branch")}
            >
              <GitBranch className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
              <span className="font-mono-code max-w-[136px] truncate">
                {gitStatus ? gitStatus.branch : tr("未连接仓库", "No repository")}
              </span>
              {gitStatus?.detached && (
                <span
                  className="rw-badge text-micro py-0 px-1"
                  style={{ backgroundColor: "var(--status-warn-soft)", color: "var(--status-warn)" }}
                >
                  detached
                </span>
              )}
              <ChevronDown
                className={`w-3.5 h-3.5 text-[var(--text-muted)] shrink-0 transition-transform duration-150 ${
                  branchMenuOpen ? "rotate-180" : ""
                }`}
              />
            </button>

            {branchMenuOpen && gitStatus && (
              <div
                className="absolute left-0 top-9 w-[320px] max-w-[88vw] rounded-[var(--radius-md)] border p-2.5 z-50 rw-popover space-y-2.5"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  borderColor: "var(--border-default)",
                  boxShadow: "var(--shadow-popover)",
                }}
              >
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    autoFocus
                    type="text"
                    value={branchQuery}
                    onChange={(e) => setBranchQuery(e.target.value)}
                    placeholder={tr("搜索本地/远端分支...", "Search local/remote branches...")}
                    className="rw-input w-full pl-7 pr-7 py-1 text-footnote"
                    aria-label={tr("搜索 Git 分支", "Search Git branches")}
                  />
                  {branchQuery && (
                    <button
                      type="button"
                      onClick={() => setBranchQuery("")}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                      aria-label={tr("清空分支搜索", "Clear branch search")}
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>

                <div className="max-h-[240px] overflow-y-auto rw-scroll space-y-2">
                  <div className="space-y-0.5">
                    <div className="px-2 py-0.5 text-caption font-semibold text-[var(--text-muted)] flex items-center justify-between">
                      <span>{tr("本地分支", "Local branches")}</span>
                      <span className="font-mono-code tabular-nums">{localBranches.length}</span>
                    </div>
                    {localBranches.length === 0 ? (
                      <div className="px-2 py-3 text-center text-footnote text-[var(--text-muted)]">
                        {tr("未找到匹配的本地分支", "No matching local branches")}
                      </div>
                    ) : (
                      localBranches.map((b) => {
                        const isCur = b.isCurrent || b.name === gitStatus.branch;
                        return (
                          <button
                            key={b.name}
                            type="button"
                            disabled={branchSubmitting}
                            onClick={() => void handleSelectBranch(b.name, false)}
                            className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-[var(--radius-sm)] border text-left transition-colors cursor-pointer hover:bg-[var(--bg-hover)]"
                            style={{
                              backgroundColor: isCur ? "var(--bg-selected)" : "transparent",
                              borderColor: isCur ? "var(--border-default)" : "transparent",
                            }}
                          >
                            <div className="flex items-center gap-1.5 min-w-0">
                              <GitBranch
                                className="w-3 h-3 shrink-0"
                                style={{ color: isCur ? "var(--accent-primary)" : "var(--text-muted)" }}
                              />
                              <span
                                className="font-mono-code text-footnote truncate"
                                style={{
                                  color: isCur ? "var(--text-primary)" : "var(--text-secondary)",
                                  fontWeight: isCur ? 600 : 400,
                                }}
                              >
                                {b.name}
                              </span>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0 font-mono-code text-caption tabular-nums">
                              {(b.ahead > 0 || b.behind > 0) && (
                                <span className="text-[var(--text-muted)]">
                                  {b.ahead > 0 ? `↑${b.ahead}` : ""}
                                  {b.ahead > 0 && b.behind > 0 ? " " : ""}
                                  {b.behind > 0 ? `↓${b.behind}` : ""}
                                </span>
                              )}
                              {b.tipOid && (
                                <span className="text-[var(--text-muted)]">{b.tipOid.slice(0, 7)}</span>
                              )}
                              {isCur && <Check className="w-3.5 h-3.5 text-[var(--accent-primary)]" />}
                            </div>
                          </button>
                        );
                      })
                    )}
                  </div>

                  {remoteBranches.length > 0 && (
                    <div
                      className="space-y-0.5 pt-1.5 border-t"
                      style={{ borderColor: "var(--border-subtle)" }}
                    >
                      <div className="px-2 py-0.5 text-caption font-semibold text-[var(--text-muted)] flex items-center justify-between">
                        <span>{tr("远端分支（点击检出为本地分支）", "Remote branches (click to checkout)")}</span>
                        <span className="font-mono-code tabular-nums">{remoteBranches.length}</span>
                      </div>
                      {remoteBranches.slice(0, 16).map((b) => (
                        <button
                          key={b.name}
                          type="button"
                          disabled={branchSubmitting}
                          onClick={() => void handleSelectBranch(b.name, true)}
                          className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-[var(--radius-sm)] text-left transition-colors cursor-pointer hover:bg-[var(--bg-hover)]"
                        >
                          <span className="font-mono-code text-footnote text-[var(--text-secondary)] truncate">
                            {b.name}
                          </span>
                          {b.tipOid && (
                            <span className="font-mono-code text-caption text-[var(--text-muted)] shrink-0 tabular-nums">
                              {b.tipOid.slice(0, 7)}
                            </span>
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <form
                  onSubmit={(e) => void handleCreateBranch(e)}
                  className="pt-2 border-t space-y-1.5"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  <div className="text-caption font-medium text-[var(--text-muted)] px-0.5">
                    {tr("基于当前 HEAD 创建新分支", "Create new branch from HEAD")}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      value={newBranchName}
                      onChange={(e) => setNewBranchName(e.target.value)}
                      placeholder="feat/new-branch"
                      className="rw-input flex-1 py-1 font-mono-code text-footnote"
                      aria-label={tr("新分支名称", "New branch name")}
                    />
                    <button
                      type="submit"
                      disabled={!newBranchName.trim() || branchSubmitting}
                      className="rw-btn rw-btn-primary py-1 px-2.5 text-footnote"
                    >
                      <Plus className="w-3 h-3" />
                      {tr("创建", "Create")}
                    </button>
                  </div>
                </form>
              </div>
            )}
          </div>
        </div>

        {/* CENTER: Ultra-Clean Core Tabs (提交变更 + 提交历史) + More Tools Dropdown */}
        <div className="flex items-center gap-1.5 min-w-0">
          <div
            ref={tabListRef}
            className="relative flex items-center p-0.5 rounded-[var(--radius-sm)] border overflow-x-auto max-w-full"
            style={{
              backgroundColor: "var(--bg-inset)",
              borderColor: "var(--border-subtle)",
            }}
            role="tablist"
            aria-label={tr("Git 工作台视图切换", "Git workspace views")}
          >
            {pillStyle.ready && (
              <span
                aria-hidden="true"
                className="absolute top-0.5 bottom-0.5 left-0 rounded-[var(--radius-xs)] border pointer-events-none"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  borderColor: "var(--border-default)",
                  width: pillStyle.width,
                  transform: `translateX(${pillStyle.left}px)`,
                  transition: "transform 200ms var(--ease-out), width 200ms var(--ease-out)",
                }}
              />
            )}

            {tabs.map((tab) => {
              const Icon = tab.icon;
              const active = subView === tab.id;
              return (
                <button
                  key={tab.id}
                  ref={(el) => {
                    tabButtonRefs.current[tab.id] = el;
                  }}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => onChangeSubView(tab.id)}
                  className="relative z-10 flex items-center gap-1.5 h-[26px] px-3 rounded-[var(--radius-xs)] text-footnote whitespace-nowrap transition-colors cursor-pointer"
                  style={{
                    color: active ? "var(--text-primary)" : "var(--text-muted)",
                    fontWeight: active ? 600 : 500,
                  }}
                >
                  <Icon
                    className="w-3.5 h-3.5 shrink-0"
                    style={{
                      color: active
                        ? tab.dangerBadge && (tab.badge ?? 0) > 0
                          ? "var(--status-err)"
                          : "var(--accent-primary)"
                        : "currentColor",
                    }}
                  />
                  <span>{tab.label}</span>
                  {tab.badge !== undefined && tab.badge > 0 && (
                    <span
                      className="px-1.5 py-0 rounded-full text-micro font-mono-code font-semibold tabular-nums leading-[16px]"
                      style={
                        tab.dangerBadge
                          ? { backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }
                          : active
                            ? { backgroundColor: "var(--accent-primary-soft)", color: "var(--accent-primary)" }
                            : { backgroundColor: "var(--bg-hover)", color: "var(--text-secondary)" }
                      }
                    >
                      {tab.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div ref={morePopoverRef} className="relative">
            <button
              type="button"
              disabled={!hasRepo}
              onClick={() => {
                setMoreMenuOpen((v) => !v);
                setBranchMenuOpen(false);
                setRemoteOptionsOpen(null);
              }}
              className="flex items-center gap-1 h-[30px] px-2.5 rounded-[var(--radius-sm)] border text-footnote font-medium transition-colors cursor-pointer disabled:opacity-45"
              style={
                activeAdvancedTool
                  ? {
                      backgroundColor: "var(--bg-selected)",
                      borderColor: "var(--accent-primary)",
                      color: "var(--accent-primary)",
                    }
                  : {
                      backgroundColor: moreMenuOpen ? "var(--bg-hover)" : "transparent",
                      borderColor: moreMenuOpen ? "var(--border-default)" : "var(--border-subtle)",
                      color: "var(--text-secondary)",
                    }
              }
              title={tr("高级 Git 工具（临时贮藏、安全存档、整理提交、多工作树、仓库设置）", "More Git tools (Stash, Checkpoints, Rebase, Worktrees, Settings)")}
            >
              {activeAdvancedTool ? (
                <>
                  <activeAdvancedTool.icon className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate max-w-[120px]">{activeAdvancedTool.shortLabel}</span>
                </>
              ) : (
                <>
                  <MoreHorizontal className="w-3.5 h-3.5 shrink-0" />
                  <span>{tr("更多工具", "More")}</span>
                </>
              )}
              <ChevronDown
                className={`w-3 h-3 shrink-0 transition-transform duration-150 ${moreMenuOpen ? "rotate-180" : ""}`}
              />
            </button>

            {moreMenuOpen && (
              <div
                className="absolute right-0 top-9 w-[288px] rounded-[var(--radius-md)] border p-1.5 z-50 rw-popover space-y-0.5"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  borderColor: "var(--border-default)",
                  boxShadow: "var(--shadow-popover)",
                }}
              >
                <div className="px-2 py-1 text-caption font-semibold text-[var(--text-muted)]">
                  {tr("进阶版本管理工具", "Advanced Git tools")}
                </div>
                {advancedTools.map((tool) => {
                  const Icon = tool.icon;
                  const active = subView === tool.id;
                  return (
                    <button
                      key={tool.id}
                      type="button"
                      onClick={() => {
                        onChangeSubView(tool.id);
                        setMoreMenuOpen(false);
                      }}
                      className="w-full text-left px-2.5 py-2 rounded-[var(--radius-sm)] transition-colors cursor-pointer hover:bg-[var(--bg-hover)] flex items-start gap-2.5"
                      style={active ? { backgroundColor: "var(--bg-selected)" } : undefined}
                    >
                      <Icon
                        className="w-4 h-4 shrink-0 mt-0.5"
                        style={{ color: active ? "var(--accent-primary)" : "var(--text-secondary)" }}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span
                            className="text-footnote font-medium truncate"
                            style={{ color: active ? "var(--accent-primary)" : "var(--text-primary)" }}
                          >
                            {tool.label}
                          </span>
                          {tool.badge > 0 && (
                            <span
                              className="px-1.5 py-0 rounded-full text-micro font-mono-code tabular-nums"
                              style={{ backgroundColor: "var(--bg-hover)", color: "var(--text-secondary)" }}
                            >
                              {tool.badge}
                            </span>
                          )}
                        </div>
                        <div className="text-caption text-[var(--text-muted)] leading-snug mt-0.5">
                          {tool.desc}
                        </div>
                      </div>
                    </button>
                  );
                })}
                <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />
                <button
                  type="button"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    onOpenRepoSettings("remotes");
                  }}
                  className="w-full text-left px-2.5 py-1.5 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] flex items-center gap-2.5 cursor-pointer"
                >
                  <Settings2 className="w-3.5 h-3.5 text-[var(--text-secondary)] shrink-0" />
                  <div className="min-w-0">
                    <div className="text-footnote font-medium text-[var(--text-primary)]">
                      {tr("仓库设置与补丁", "Repository settings & patches")}
                    </div>
                    <div className="text-caption text-[var(--text-muted)]">
                      {tr("远端地址、Git 配置、批量清理分支与 .patch 导入", "Remotes, Git config, branch cleanup & .patch import")}
                    </div>
                  </div>
                </button>
              </div>
            )}
          </div>
        </div>

        {/* RIGHT: Fetch / Pull (Merge|Rebase) / Push (Normal|Force-with-Lease|-u) + Refresh */}
        <div ref={remotePopoverRef} className="flex items-center gap-1.5 shrink-0 relative">
          <div
            className="flex items-center rounded-[var(--radius-sm)] border overflow-hidden"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-default)",
              opacity: hasRepo ? 1 : 0.48,
            }}
            title={
              hasRepo
                ? tr(
                    `远端同步：领先 ↑${ahead} · 落后 ↓${behind}${gitStatus?.upstream ? ` (${gitStatus.upstream})` : ""}`,
                    `Remote sync: ↑${ahead} ahead · ↓${behind} behind${gitStatus?.upstream ? ` (${gitStatus.upstream})` : ""}`
                  )
                : noRepoTooltip
            }
          >
            <button
              type="button"
              disabled={!hasRepo || remoteBusy !== null}
              onClick={() => void onRemoteAction({ action: "fetch" })}
              className="flex items-center gap-1 h-7 px-2 text-footnote font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:cursor-not-allowed"
              title={hasRepo ? tr("Fetch --all --prune 拉取远端最新引用", "Fetch --all --prune from remotes") : noRepoTooltip}
            >
              <RefreshCw className={`w-3 h-3 ${remoteBusy === "fetch" ? "animate-spin" : ""}`} />
              <span className="hidden xl:inline">Fetch</span>
            </button>

            <div className="flex items-center border-l" style={{ borderColor: "var(--border-subtle)" }}>
              <button
                type="button"
                disabled={!hasRepo || remoteBusy !== null}
                onClick={() => void onRemoteAction({ action: "pull" })}
                className="flex items-center gap-1 h-7 pl-2 pr-1 text-footnote font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:cursor-not-allowed"
                title={hasRepo ? tr(`Pull 拉取并合并（落后 ${behind}）`, `Pull and merge (${behind} behind)`) : noRepoTooltip}
              >
                <CloudDownload className="w-3 h-3 text-[var(--accent-cyan)]" />
                <span>Pull</span>
                <span
                  className="font-mono-code text-caption tabular-nums"
                  style={{ color: behind > 0 ? "var(--accent-cyan)" : "var(--text-muted)" }}
                >
                  ↓{behind}
                </span>
              </button>
              <button
                type="button"
                disabled={!hasRepo || remoteBusy !== null}
                onClick={() => setRemoteOptionsOpen((v) => (v === "pull" ? null : "pull"))}
                className="h-7 px-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:cursor-not-allowed"
                aria-label={tr("更多 Pull 选项", "More Pull options")}
              >
                <ChevronDown className="w-3 h-3" />
              </button>
            </div>

            <div className="flex items-center border-l" style={{ borderColor: "var(--border-subtle)" }}>
              <button
                type="button"
                disabled={!hasRepo || remoteBusy !== null}
                onClick={() =>
                  void onRemoteAction({
                    action: "push",
                    setUpstream: !gitStatus?.upstream,
                  })
                }
                className="flex items-center gap-1 h-7 pl-2 pr-1 text-footnote font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:cursor-not-allowed"
                title={hasRepo ? tr(`Push 推送本地提交（领先 ${ahead}）`, `Push local commits (${ahead} ahead)`) : noRepoTooltip}
              >
                <CloudUpload className="w-3 h-3 text-[var(--accent-primary)]" />
                <span>Push</span>
                <span
                  className="font-mono-code text-caption tabular-nums"
                  style={{ color: ahead > 0 ? "var(--accent-primary)" : "var(--text-muted)" }}
                >
                  ↑{ahead}
                </span>
              </button>
              <button
                type="button"
                disabled={!hasRepo || remoteBusy !== null}
                onClick={() => setRemoteOptionsOpen((v) => (v === "push" ? null : "push"))}
                className="h-7 px-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:cursor-not-allowed"
                aria-label={tr("更多 Push 选项", "More Push options")}
              >
                <ChevronDown className="w-3 h-3" />
              </button>
            </div>
          </div>

          {remoteOptionsOpen && (
            <div
              className="absolute right-8 top-9 w-[220px] rounded-[var(--radius-md)] border p-1.5 z-50 rw-popover space-y-0.5"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-default)",
                boxShadow: "var(--shadow-popover)",
              }}
            >
              {remoteOptionsOpen === "pull" ? (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setRemoteOptionsOpen(null);
                      void onRemoteAction({ action: "pull", rebase: false });
                    }}
                    className="w-full text-left px-2.5 py-1.5 rounded-[var(--radius-xs)] text-footnote hover:bg-[var(--bg-hover)] cursor-pointer"
                  >
                    {tr("Pull (默认合并 Merge)", "Pull (Merge)")}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setRemoteOptionsOpen(null);
                      void onRemoteAction({ action: "pull", rebase: true });
                    }}
                    className="w-full text-left px-2.5 py-1.5 rounded-[var(--radius-xs)] text-footnote hover:bg-[var(--bg-hover)] cursor-pointer"
                  >
                    {tr("Pull --rebase (线性变基)", "Pull --rebase")}
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setRemoteOptionsOpen(null);
                      void onRemoteAction({ action: "push" });
                    }}
                    className="w-full text-left px-2.5 py-1.5 rounded-[var(--radius-xs)] text-footnote hover:bg-[var(--bg-hover)] cursor-pointer"
                  >
                    {tr("Push 常规推送", "Push")}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setRemoteOptionsOpen(null);
                      void onRemoteAction({ action: "push", setUpstream: true });
                    }}
                    className="w-full text-left px-2.5 py-1.5 rounded-[var(--radius-xs)] text-footnote hover:bg-[var(--bg-hover)] cursor-pointer"
                  >
                    {tr("Push -u (绑定上游分支)", "Push -u (Set upstream)")}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (!confirmForcePush) {
                        setConfirmForcePush(true);
                        return;
                      }
                      setConfirmForcePush(false);
                      setRemoteOptionsOpen(null);
                      void onRemoteAction({ action: "push", forceWithLease: true });
                    }}
                    className={`w-full text-left px-2.5 py-1.5 rounded-[var(--radius-xs)] text-footnote cursor-pointer ${
                      confirmForcePush
                        ? "bg-[var(--status-err-soft)] text-[var(--status-err)] font-semibold"
                        : "text-[var(--status-warn)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    {confirmForcePush
                      ? tr("再次点击确认执行 --force-with-lease", "Click again to confirm --force-with-lease")
                      : tr("Push --force-with-lease (安全强推)", "Push --force-with-lease")}
                  </button>
                </>
              )}
            </div>
          )}

          <button
            type="button"
            disabled={!hasRepo}
            onClick={() => onOpenRepoSettings("remotes")}
            className="rw-btn p-1.5"
            title={hasRepo ? tr("仓库设置（远端管理 / Git 配置 / 清理分支 / 应用补丁）", "Repository settings (Remotes / Config / Cleanup / Patch)") : noRepoTooltip}
            aria-label={tr("打开仓库管理中心", "Open repository settings")}
          >
            <Settings2 className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={onRefresh}
            disabled={refreshing}
            className="rw-btn p-1.5"
            title={tr("刷新仓库状态与视图数据", "Refresh repository status")}
            aria-label={tr("刷新 Git 状态", "Refresh Git status")}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {/* IN-PROGRESS OPERATION STATE BANNER (Rebase / Merge / Cherry-Pick / Revert) */}
      {hasActiveOp && (
        <div
          className="px-4 py-2 border-b flex items-center justify-between gap-3 flex-wrap shrink-0"
          style={{
            backgroundColor: "var(--status-warn-soft)",
            borderColor: "var(--border-default)",
          }}
        >
          <div className="flex items-center gap-2 text-footnote font-medium text-[var(--status-warn)]">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{opLabels[opState] ?? opState}</span>
            {(gitStatus?.conflictCount ?? 0) > 0 && (
              <span
                className="rw-badge text-caption"
                style={{ backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }}
              >
                {tr(
                  `${gitStatus?.conflictCount} 个文件存在冲突`,
                  `${gitStatus?.conflictCount} conflicted ${gitStatus?.conflictCount === 1 ? "file" : "files"}`
                )}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {(gitStatus?.conflictCount ?? 0) > 0 && (
              <button
                type="button"
                onClick={() => onChangeSubView("conflicts")}
                className="rw-btn py-1 px-2.5 text-footnote"
              >
                <GitMerge className="w-3 h-3" />
                <span>{tr("3-Way 解决冲突", "Resolve conflicts")}</span>
              </button>
            )}

            <button
              type="button"
              disabled={operationBusy || (gitStatus?.conflictCount ?? 0) > 0}
              onClick={() => void onContinueOperation()}
              className="rw-btn rw-btn-primary py-1 px-2.5 text-footnote"
              title={
                (gitStatus?.conflictCount ?? 0) > 0
                  ? tr("请先解决全部冲突并暂存，再点击继续", "Resolve and stage all conflicts before continuing")
                  : tr("继续完成当前 Git 操作", "Continue current Git operation")
              }
            >
              <Play className="w-3 h-3" />
              <span>{tr("继续 Continue", "Continue")}</span>
            </button>

            {opState === "rebasing" && (
              <button
                type="button"
                disabled={operationBusy}
                onClick={() => void onRebaseSkip()}
                className="rw-btn py-1 px-2.5 text-footnote"
              >
                <FastForward className="w-3 h-3" />
                <span>{tr("跳过 Skip", "Skip")}</span>
              </button>
            )}

            {confirmAbort ? (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={operationBusy}
                  onClick={() => {
                    setConfirmAbort(false);
                    void onAbortOperation();
                  }}
                  className="rw-btn rw-btn-danger py-1 px-2.5 text-footnote"
                >
                  {tr("确认中止", "Confirm abort")}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmAbort(false)}
                  className="rw-btn rw-btn-ghost py-1 px-2 text-footnote"
                >
                  {tr("取消", "Cancel")}
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={operationBusy}
                onClick={() => setConfirmAbort(true)}
                className="rw-btn rw-btn-danger py-1 px-2.5 text-footnote"
              >
                <XCircle className="w-3 h-3" />
                <span>{tr("中止 Abort", "Abort")}</span>
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
}
