import { useEffect, useRef, useState } from "react";
import {
  FolderGit2,
  FolderOpen,
  GitBranch,
  Lock,
  Plus,
  RefreshCw,
  Scissors,
  Trash2,
  Unlock,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { GitRepoStatus, GitWorktreeEntry } from "@/types/riffwave";

interface WorktreesViewProps {
  workspacePath: string;
  gitStatus: GitRepoStatus;
  worktrees: GitWorktreeEntry[];
  loading: boolean;
  onRefresh: () => Promise<void>;
  onAddWorktree: (
    targetPath: string,
    opts: { createBranch?: string; baseRef?: string; detach?: boolean }
  ) => Promise<void>;
  onRemoveWorktree: (targetPath: string, force: boolean) => Promise<void>;
  onToggleLock: (targetPath: string, lock: boolean, reason?: string) => Promise<void>;
  onPruneWorktrees: () => Promise<void>;
  onOpenWorktree: (path: string) => void;
}

export function WorktreesView({
  workspacePath,
  gitStatus,
  worktrees,
  loading,
  onRefresh,
  onAddWorktree,
  onRemoveWorktree,
  onToggleLock,
  onPruneWorktrees,
  onOpenWorktree,
}: WorktreesViewProps) {
  const { tr } = useI18n();
  const [newPath, setNewPath] = useState("");
  const [newBranch, setNewBranch] = useState("");
  const [baseRef, setBaseRef] = useState(gitStatus.branch || "HEAD");
  const baseRefTouchedRef = useRef(false);
  const [detach, setDetach] = useState(false);
  const [creating, setCreating] = useState(false);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [confirmRemovePath, setConfirmRemovePath] = useState<string | null>(null);
  const [forceRemove, setForceRemove] = useState(false);

  useEffect(() => {
    baseRefTouchedRef.current = false;
    setBaseRef(gitStatus.branch || "HEAD");
    setConfirmRemovePath(null);
  }, [workspacePath]);

  useEffect(() => {
    if (!baseRefTouchedRef.current) {
      setBaseRef(gitStatus.branch || "HEAD");
    }
  }, [gitStatus.branch]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const target = newPath.trim();
    if (!target || creating) return;
    setCreating(true);
    try {
      await onAddWorktree(target, {
        createBranch: detach ? undefined : newBranch.trim() || undefined,
        baseRef: baseRef.trim() || undefined,
        detach,
      });
      setNewPath("");
      setNewBranch("");
    } finally {
      setCreating(false);
    }
  };

  const normalizedCurrent = workspacePath.replace(/\\/g, "/").toLowerCase();

  return (
    <div
      className="flex-1 min-h-0 overflow-y-auto rw-scroll p-4"
      style={{ backgroundColor: "var(--bg-canvas)" }}
    >
      <div className="max-w-[960px] mx-auto space-y-4">
        {/* Top Create Worktree Card */}
        <div
          className="rounded-[var(--radius-md)] border p-4 space-y-3"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2">
              <FolderGit2 className="w-4 h-4 text-[var(--accent-primary)]" />
              <h3 className="text-body font-semibold text-[var(--text-primary)] m-0">
                {tr("Git Worktrees 并行工作树管理", "Git Worktrees")}
              </h3>
              <span
                className="rw-badge font-mono-code text-caption tabular-nums"
                style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-secondary)" }}
              >
                {tr(
                  `${worktrees.length} 个工作树`,
                  `${worktrees.length} ${worktrees.length === 1 ? "worktree" : "worktrees"}`
                )}
              </span>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void onPruneWorktrees()}
                className="rw-btn py-1 px-2.5 text-footnote"
                title={tr("清理已删除目录遗留的无效 worktree 元数据", "Prune stale metadata for deleted worktree directories")}
              >
                <Scissors className="w-3 h-3" />
                <span>{tr("清理失效 Prune", "Prune Stale")}</span>
              </button>
              <button
                type="button"
                disabled={loading}
                onClick={() => void onRefresh()}
                className="rw-btn py-1 px-2.5 text-footnote"
              >
                <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
                <span>{tr("刷新", "Refresh")}</span>
              </button>
            </div>
          </div>

          <p className="text-footnote text-[var(--text-muted)] m-0 leading-relaxed">
            {tr(
              "无需反复 stash 或切换分支，同一仓库可同时检出多个独立分支目录并行开发、评审 PR 或运行 AI Agent 任务，支持一键切换工作区直达。",
              "Check out multiple branches into separate directories simultaneously for parallel development, PR reviews, or AI agent tasks without stashing."
            )}
          </p>

          <form onSubmit={(e) => void handleCreate(e)} className="grid grid-cols-1 md:grid-cols-12 gap-2">
            <input
              type="text"
              value={newPath}
              onChange={(e) => setNewPath(e.target.value)}
              placeholder={tr("目标路径（如 ../my-repo-hotfix 或绝对路径）", "Target path (e.g. ../my-repo-hotfix or absolute path)")}
              className="rw-input md:col-span-5 font-mono-code text-footnote"
              aria-label={tr("Worktree 目录路径", "Worktree path")}
            />
            <input
              type="text"
              value={newBranch}
              disabled={detach}
              onChange={(e) => setNewBranch(e.target.value)}
              placeholder={tr("新建分支名（留空则直接检出基线）", "New branch name (blank to checkout base)")}
              className="rw-input md:col-span-3 font-mono-code text-footnote"
              aria-label={tr("新分支名", "New branch name")}
            />
            <input
              type="text"
              value={baseRef}
              onChange={(e) => {
                baseRefTouchedRef.current = true;
                setBaseRef(e.target.value);
              }}
              placeholder={tr("基线分支/SHA (HEAD)", "Base ref / SHA (HEAD)")}
              className="rw-input md:col-span-2 font-mono-code text-footnote"
              aria-label={tr("基线分支或提交", "Base ref or commit")}
            />
            <button
              type="submit"
              disabled={!newPath.trim() || creating}
              className="rw-btn rw-btn-primary md:col-span-2 justify-center"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{creating ? tr("创建中...", "Creating...") : tr("创建工作树", "Add Worktree")}</span>
            </button>
          </form>

          <label className="inline-flex items-center gap-1.5 text-footnote text-[var(--text-secondary)] cursor-pointer select-none">
            <input
              type="checkbox"
              checked={detach}
              onChange={(e) => setDetach(e.target.checked)}
              className="rounded cursor-pointer"
            />
            <span>
              {tr(
                "以游离 HEAD (--detach) 模式创建（不新建本地分支）",
                "Create with detached HEAD (--detach, no new local branch)"
              )}
            </span>
          </label>
        </div>

        {/* Worktrees List */}
        <div className="space-y-2">
          {loading && worktrees.length === 0 ? (
            <div className="py-12 text-center text-footnote text-[var(--text-muted)]">
              {tr("正在读取 Git Worktrees 列表...", "Loading Git worktrees...")}
            </div>
          ) : (
            worktrees.map((wt) => {
              const isCurrentOpen =
                wt.path.replace(/\\/g, "/").toLowerCase() === normalizedCurrent;
              const isBusy = busyPath === wt.path;
              const isConfirmingRemove = confirmRemovePath === wt.path;

              return (
                <div
                  key={wt.path}
                  className="rounded-[var(--radius-md)] border p-3.5 flex items-center justify-between gap-3 flex-wrap"
                  style={{
                    backgroundColor: isCurrentOpen ? "var(--bg-selected)" : "var(--bg-panel)",
                    borderColor: isCurrentOpen ? "var(--border-strong)" : "var(--border-subtle)",
                  }}
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-mono-code text-body-sm font-semibold text-[var(--text-primary)] truncate selectable">
                        {wt.path}
                      </span>
                      {wt.isMain && (
                        <span
                          className="rw-badge text-micro"
                          style={{
                            backgroundColor: "var(--accent-primary-soft)",
                            color: "var(--accent-primary)",
                          }}
                        >
                          {tr("主工作树", "Main")}
                        </span>
                      )}
                      {isCurrentOpen && (
                        <span
                          className="rw-badge text-micro"
                          style={{
                            backgroundColor: "var(--status-ok-soft)",
                            color: "var(--status-ok)",
                          }}
                        >
                          {tr("当前打开", "Active")}
                        </span>
                      )}
                      {wt.isLocked && (
                        <span
                          className="rw-badge text-micro"
                          style={{
                            backgroundColor: "var(--status-warn-soft)",
                            color: "var(--status-warn)",
                          }}
                          title={wt.lockReason || tr("已锁定防止误清理", "Locked to prevent accidental pruning")}
                        >
                          <Lock className="w-2.5 h-2.5" />
                          {tr("已锁定", "Locked")}{wt.lockReason ? `: ${wt.lockReason}` : ""}
                        </span>
                      )}
                      {wt.isPrunable && (
                        <span
                          className="rw-badge text-micro"
                          style={{
                            backgroundColor: "var(--status-err-soft)",
                            color: "var(--status-err)",
                          }}
                        >
                          {tr("目录已失效（可清理）", "Missing (prunable)")}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-3 text-footnote font-mono-code text-[var(--text-muted)]">
                      <span className="inline-flex items-center gap-1 text-[var(--text-secondary)]">
                        <GitBranch className="w-3 h-3 text-[var(--accent-cyan)]" />
                        {wt.branch ?? (wt.isDetached ? "(detached HEAD)" : "(bare)")}
                      </span>
                      {wt.shortOid && (
                        <span className="text-[var(--accent-cyan)] tabular-nums">
                          {wt.shortOid}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {!isCurrentOpen && !wt.isBare && !wt.isPrunable && (
                      <button
                        type="button"
                        onClick={() => onOpenWorktree(wt.path)}
                        className="rw-btn rw-btn-primary py-1 px-2.5 text-footnote"
                      >
                        <FolderOpen className="w-3.5 h-3.5" />
                        <span>{tr("切换打开", "Open")}</span>
                      </button>
                    )}

                    {!wt.isMain && (
                      <>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => {
                            setBusyPath(wt.path);
                            void onToggleLock(wt.path, !wt.isLocked).finally(() =>
                              setBusyPath(null)
                            );
                          }}
                          className="rw-btn py-1 px-2 text-footnote"
                          title={wt.isLocked ? tr("解锁此工作树", "Unlock worktree") : tr("锁定工作树以防止误清理", "Lock worktree to prevent pruning")}
                        >
                          {wt.isLocked ? (
                            <>
                              <Unlock className="w-3 h-3" />
                              <span>{tr("解锁", "Unlock")}</span>
                            </>
                          ) : (
                            <>
                              <Lock className="w-3 h-3" />
                              <span>{tr("锁定", "Lock")}</span>
                            </>
                          )}
                        </button>

                        {isConfirmingRemove ? (
                          <div className="flex items-center gap-1.5">
                            <label className="flex items-center gap-1 text-caption text-[var(--status-warn)] cursor-pointer">
                              <input
                                type="checkbox"
                                checked={forceRemove}
                                onChange={(e) => setForceRemove(e.target.checked)}
                              />
                              <span>--force</span>
                            </label>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => {
                                setConfirmRemovePath(null);
                                setBusyPath(wt.path);
                                void onRemoveWorktree(wt.path, forceRemove).finally(() =>
                                  setBusyPath(null)
                                );
                              }}
                              className="rw-btn rw-btn-danger py-1 px-2 text-caption"
                            >
                              {tr("确认移除", "Remove")}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmRemovePath(null)}
                              className="rw-btn rw-btn-ghost py-1 px-1.5 text-caption"
                            >
                              {tr("取消", "Cancel")}
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => {
                              setForceRemove(false);
                              setConfirmRemovePath(wt.path);
                            }}
                            className="rw-btn rw-btn-ghost py-1 px-2 text-footnote hover:text-[var(--status-err)]"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>{tr("移除", "Remove")}</span>
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
