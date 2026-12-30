import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  EyeOff,
  FolderGit2,
  FolderPlus,
  GitBranch,
  RefreshCw,
  RotateCcw,
  Search,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { GitRepoSummary } from "@/types/riffwave";
import { normalizeRepoKey } from "./multiRepo";

export interface GitRepoPickerProps {
  repos: readonly GitRepoSummary[];
  activeRepoRoot: string;
  scanning?: boolean;
  hiddenCount?: number;
  compact?: boolean;
  placement?: "down" | "up";
  onSelect: (repoRoot: string) => void;
  onAddRepo?: () => void;
  onHideRepo?: (repoRoot: string) => void;
  onRestoreHidden?: () => void;
  onRescan?: () => void;
}

export function GitRepoPicker({
  repos,
  activeRepoRoot,
  scanning = false,
  hiddenCount = 0,
  compact = false,
  placement = "down",
  onSelect,
  onAddRepo,
  onHideRepo,
  onRestoreHidden,
  onRescan,
}: GitRepoPickerProps) {
  const { tr } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const activeKey = normalizeRepoKey(activeRepoRoot);
  const activeRepo =
    repos.find((r) => normalizeRepoKey(r.repoRoot) === activeKey) ?? repos[0] ?? null;

  const totalChanges = useMemo(
    () => repos.reduce((sum, r) => sum + (r.changeCount || 0), 0),
    [repos]
  );

  const filteredRepos = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return repos;
    return repos.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        r.relPath.toLowerCase().includes(q) ||
        r.branch.toLowerCase().includes(q)
    );
  }, [repos, query]);

  useEffect(() => {
    if (!open) return;
    if (repos.length >= 4) {
      requestAnimationFrame(() => searchRef.current?.focus());
    }
    const onPointerDown = (e: MouseEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, repos.length]);

  useEffect(() => {
    if (!open && query) setQuery("");
  }, [open, query]);

  const showPopoverUp = placement === "up";
  const hasFooter = Boolean(onAddRepo || onRescan || (onRestoreHidden && hiddenCount > 0));

  return (
    <div ref={containerRef} className="relative inline-flex min-w-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={
          activeRepo
            ? `${activeRepo.name} (${activeRepo.branch})\n${activeRepo.repoRoot}\n${tr("点击切换 Git 仓库", "Click to switch Git repository")}`
            : tr("选择 Git 仓库", "Select Git repository")
        }
        className={`group flex min-w-0 items-center gap-1.5 rounded-[var(--radius-sm)] border transition-colors cursor-pointer ${
          compact
            ? "h-[20px] max-w-[200px] border-transparent px-1.5 text-[11px] hover:border-[var(--border-default)] hover:bg-[var(--bg-hover)]"
            : "h-[24px] max-w-full border-[var(--border-default)] bg-[var(--bg-elevated)] px-2 text-[11.5px] hover:border-[var(--accent-primary)]/40 hover:bg-[var(--bg-hover)]"
        } ${open ? "border-[var(--accent-primary)]/50 bg-[var(--bg-hover)]" : ""}`}
      >
        <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
        <span className="truncate font-medium text-[var(--text-primary)]">
          {activeRepo ? activeRepo.name : tr("选择仓库", "Select repo")}
        </span>
        {activeRepo && !compact && (
          <span className="hidden truncate text-[10.5px] text-[var(--text-muted)] sm:inline">
            · {activeRepo.branch}
          </span>
        )}
        {activeRepo && compact && (
          <span className="shrink-0 truncate text-[10.5px] text-[var(--text-muted)]">
            · {activeRepo.branch}
          </span>
        )}
        {totalChanges > 0 ? (
          <span
            className="shrink-0 rounded-full bg-[var(--accent-primary-soft)] px-1.5 text-[10px] font-semibold leading-[15px] text-[var(--accent-primary)] tabular-nums"
            title={tr(
              `全部 ${repos.length} 个仓库共 ${totalChanges} 处变更`,
              `${totalChanges} changes across ${repos.length} repositories`
            )}
          >
            {totalChanges}
          </span>
        ) : (
          repos.length > 1 && (
            <span className="shrink-0 rounded-full bg-[var(--bg-panel)] px-1.5 text-[10px] font-medium leading-[15px] text-[var(--text-muted)] tabular-nums">
              {repos.length}
            </span>
          )
        )}
        <ChevronDown
          className={`h-3 w-3 shrink-0 text-[var(--text-muted)] transition-transform ${
            open ? "rotate-180" : ""
          }`}
        />
      </button>

      {open && (
        <div
          role="listbox"
          aria-label={tr("Git 仓库列表", "Git repositories")}
          className={`absolute left-0 z-[120] w-[300px] overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-elevated)] rw-popover ${
            showPopoverUp ? "bottom-[calc(100%+6px)]" : "top-[calc(100%+6px)]"
          }`}
          style={{ boxShadow: "var(--shadow-popover)" }}
        >
          {repos.length >= 4 && (
            <div className="border-b border-[var(--border-subtle)] p-1.5">
              <div className="flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-[var(--bg-panel)] px-2 py-1">
                <Search className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                <input
                  ref={searchRef}
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={tr("搜索仓库名、路径或分支...", "Search repos, paths, or branches...")}
                  className="w-full bg-transparent text-[11.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                />
              </div>
            </div>
          )}

          <div className="max-h-[280px] overflow-y-auto p-1">
            {filteredRepos.length === 0 ? (
              <div className="px-2.5 py-4 text-center text-[11.5px] text-[var(--text-muted)]">
                {tr("未找到匹配的 Git 仓库", "No matching Git repositories")}
              </div>
            ) : (
              filteredRepos.map((repo) => {
                const isActive = normalizeRepoKey(repo.repoRoot) === activeKey;
                return (
                  <div
                    key={repo.repoRoot}
                    className={`group flex items-center gap-1.5 rounded-[var(--radius-sm)] px-2 py-1.5 transition-colors ${
                      isActive
                        ? "bg-[var(--accent-primary-soft)] text-[var(--text-primary)]"
                        : "hover:bg-[var(--bg-hover)] text-[var(--text-primary)]"
                    }`}
                  >
                    <button
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      onClick={() => {
                        onSelect(repo.repoRoot);
                        setOpen(false);
                      }}
                      className="flex min-w-0 flex-1 items-start gap-2 text-left"
                    >
                      <span className="mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                        {isActive ? (
                          <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                        ) : (
                          <FolderGit2 className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                        )}
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate text-[12px] font-medium text-[var(--text-primary)]">
                            {repo.name}
                          </span>
                          {repo.isRoot && (
                            <span className="shrink-0 rounded bg-[var(--bg-panel)] px-1 text-[9.5px] text-[var(--text-muted)]">
                              {tr("根", "root")}
                            </span>
                          )}
                        </span>
                        <span className="flex min-w-0 items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
                          <GitBranch className="h-2.5 w-2.5 shrink-0" />
                          <span className="truncate font-mono">{repo.branch}</span>
                          {(repo.ahead > 0 || repo.behind > 0) && (
                            <span className="shrink-0 font-mono tabular-nums text-[var(--text-secondary)]">
                              ↑{repo.ahead} ↓{repo.behind}
                            </span>
                          )}
                        </span>
                        {repo.relPath && (
                          <span
                            className="truncate font-mono text-[10px] text-[var(--text-muted)]"
                            title={repo.repoRoot}
                          >
                            {repo.relPath}
                          </span>
                        )}
                      </span>
                    </button>

                    <div className="flex shrink-0 items-center gap-1">
                      {repo.conflictCount > 0 && (
                        <span
                          className="rounded-full px-1.5 text-[10px] font-semibold leading-[15px] tabular-nums"
                          style={{
                            backgroundColor: "var(--status-err-soft)",
                            color: "var(--status-err)",
                          }}
                          title={tr(
                            `${repo.conflictCount} 个冲突`,
                            `${repo.conflictCount} ${repo.conflictCount === 1 ? "conflict" : "conflicts"}`
                          )}
                        >
                          {repo.conflictCount}
                        </span>
                      )}
                      {repo.changeCount > 0 && (
                        <span
                          className="rounded-full bg-[var(--accent-primary-soft)] px-1.5 text-[10px] font-semibold leading-[15px] text-[var(--accent-primary)] tabular-nums"
                          title={tr(
                            `${repo.changeCount} 个变更文件`,
                            `${repo.changeCount} changed ${repo.changeCount === 1 ? "file" : "files"}`
                          )}
                        >
                          {repo.changeCount}
                        </span>
                      )}
                      {onHideRepo && repos.length > 1 && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onHideRepo(repo.repoRoot);
                          }}
                          title={tr("从此工作区隐藏该仓库", "Hide repository from this workspace")}
                          aria-label={tr(`隐藏仓库 ${repo.name}`, `Hide repository ${repo.name}`)}
                          className="rounded p-0.5 text-[var(--text-muted)] opacity-0 transition-opacity hover:bg-[var(--bg-panel)] hover:text-[var(--text-primary)] group-hover:opacity-100 focus:opacity-100"
                        >
                          <EyeOff className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {hasFooter && (
            <div className="flex items-center justify-between gap-1 border-t border-[var(--border-subtle)] bg-[var(--bg-panel)]/70 px-1.5 py-1">
              <div className="flex items-center gap-1">
                {onAddRepo && (
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      onAddRepo();
                    }}
                    className="inline-flex items-center gap-1 rounded-[var(--radius-sm)] px-1.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <FolderPlus className="h-3 w-3" />
                    {tr("添加仓库", "Add Repo")}
                  </button>
                )}
                {onRestoreHidden && hiddenCount > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      onRestoreHidden();
                    }}
                    className="inline-flex items-center gap-1 rounded-[var(--radius-sm)] px-1.5 py-1 text-[11px] text-[var(--accent-primary)] hover:bg-[var(--accent-primary-soft)] cursor-pointer"
                  >
                    <RotateCcw className="h-3 w-3" />
                    {tr(`恢复隐藏 (${hiddenCount})`, `Restore Hidden (${hiddenCount})`)}
                  </button>
                )}
              </div>
              {onRescan && (
                <button
                  type="button"
                  onClick={() => onRescan()}
                  disabled={scanning}
                  title={tr("重新扫描子目录中的 Git 仓库", "Rescan subdirectories for Git repositories")}
                  className="inline-flex items-center gap-1 rounded-[var(--radius-sm)] px-1.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50 cursor-pointer"
                >
                  <RefreshCw className={`h-3 w-3 ${scanning ? "animate-spin" : ""}`} />
                  {tr("重新扫描", "Rescan")}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
