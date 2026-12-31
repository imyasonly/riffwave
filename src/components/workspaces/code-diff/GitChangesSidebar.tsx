import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Archive,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  CloudUpload,
  ExternalLink,
  EyeOff,
  FileDiff,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GitCommitHorizontal,
  History,
  Layers,
  ListTree,
  Loader2,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  SplitSquareHorizontal,
  Undo2,
  X,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/keyboard";
import { riffwaveApi } from "@/lib/riffwave-api";
import type { FileStatusEntry, GitRepoStatus, GitRepoSummary } from "@/types/riffwave";
import { splitFilePath, statusBadgeStyle } from "../git-pro/types";
import { buildGitRows, visibleGitRows } from "../git-pro/gitTreeModel";
import { GitFoldToggle, GitFolderRow, GitIndentGuides, GitTreeToggle, gitFileIndent, useGitRows } from "../git-pro/GitFileList";
import { GitPathSurface, PathCopyActions } from "../git-pro/GitPathSurface";
import { GitRepoPicker } from "../git-pro/GitRepoPicker";
import { normalizeRepoKey, partitionReposForChangesView } from "../git-pro/multiRepo";
import { FileTypeIcon } from "./fileIcons";
import { commitSelection, matchesIndex, toggleSelection } from "./commitSelection";
import type { ReviewGroups } from "./review";

function CommitCheckbox({ label, title, checked, mixed, disabled, onChange, text }: {
  label: string;
  title?: string;
  checked: boolean;
  mixed?: boolean;
  disabled: boolean;
  onChange: (include: boolean) => void;
  text?: string;
}) {
  return (
    <label title={title}
      className="flex items-center justify-center h-[28px] min-w-[34px] px-[9px] gap-2 rounded-[var(--radius-sm)] shrink-0 text-caption cursor-pointer hover:bg-[var(--bg-selected)] has-[:disabled]:cursor-not-allowed">
      <input type="checkbox" aria-label={label} checked={checked} disabled={disabled}
        className="size-[16px] cursor-[inherit] accent-[var(--accent-primary)]"
        ref={(node) => { if (node) node.indeterminate = !!mixed; }}
        onChange={(event) => onChange(event.target.checked)} />
      {text}
    </label>
  );
}

interface GitChangesSidebarProps {
  workspacePath: string;
  activeRepoPath?: string;
  gitRepositories?: GitRepoSummary[];
  gitReposScanning?: boolean;
  hiddenRepoCount?: number;
  onSelectRepo?: (repoRoot: string) => void;
  onAddRepo?: () => void;
  onHideRepo?: (repoRoot: string) => void;
  onRestoreHiddenRepos?: () => void;
  onRescanRepos?: () => void;
  filterText: string;
  setFilterText: (filter: string) => void;
  review: ReviewGroups;
  onReview: () => void;
  dirtyPaths: Set<string>;
  gitStatus: GitRepoStatus | null;
  activeDiffPath?: string;
  activeDiffStaged?: boolean;
  activeDiffRepoRoot?: string;
  onOpenWorkingDiff: (filePath: string, staged: boolean, repoRoot?: string) => void;
  onOpenSourceFile: (filePath: string, opts?: { splitRight?: boolean }, repoRoot?: string) => void;
  onOpenFileHistory?: (filePath: string, tab: "history" | "blame", repoRoot?: string) => void;
  onOpenConflicts: () => void;
  onAfterGitMutation: (changedPaths?: string[]) => Promise<void>;
  onNotify: (tone: "info" | "success" | "warn" | "error", title: string, detail?: string) => void;
}

const KEY_SHOW_ALL_REPOS = "riffwave.git.changesShowAllRepos";

function readShowAllRepos(): boolean {
  try {
    const saved = localStorage.getItem(KEY_SHOW_ALL_REPOS);
    if (saved === "0") return false;
    if (saved === "1") return true;
  } catch {
    // ignore storage errors
  }
  return true;
}

function OtherRepoSection({
  repo,
  filterQuery,
  tree,
  rowHeight,
  activeDiffPath,
  activeDiffStaged,
  activeDiffRepoRoot,
  onSelectRepo,
  onOpenFile,
}: {
  repo: GitRepoSummary;
  filterQuery: string;
  tree: boolean;
  rowHeight: number;
  activeDiffPath?: string;
  activeDiffStaged?: boolean;
  activeDiffRepoRoot?: string;
  onSelectRepo?: (repoRoot: string) => void;
  onOpenFile: (filePath: string, staged: boolean, repoRoot: string) => void;
}) {
  const { tr } = useI18n();
  const [expanded, setExpanded] = useState(true);
  const [folded, setFolded] = useState<Set<string>>(() => new Set());

  const filteredFiles = useMemo(() => {
    if (!filterQuery) return repo.files;
    return repo.files.filter((f) => f.path.toLowerCase().includes(filterQuery));
  }, [repo.files, filterQuery]);

  const allRows = useMemo(() => buildGitRows(filteredFiles, tree), [filteredFiles, tree]);
  const rows = useMemo(() => visibleGitRows(allRows, folded), [allRows, folded]);

  if (filterQuery && filteredFiles.length === 0) return null;

  const isRepoActiveInDiff =
    Boolean(activeDiffRepoRoot) &&
    normalizeRepoKey(activeDiffRepoRoot || "") === normalizeRepoKey(repo.repoRoot);

  const toggleFolder = (path: string) => {
    setFolded((prev) => {
      const next = new Set(prev);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  };

  return (
    <section
      className="mt-2 rounded-[var(--radius-sm)] border overflow-hidden"
      style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-panel)" }}
    >
      <div className="flex items-center gap-1 h-[30px] px-1.5 hover:bg-[var(--bg-hover)]">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          className="flex flex-1 min-w-0 items-center gap-1.5 text-left cursor-pointer"
        >
          {expanded ? (
            <ChevronDown className="w-3 h-3 shrink-0 text-[var(--text-muted)]" />
          ) : (
            <ChevronRight className="w-3 h-3 shrink-0 text-[var(--text-muted)]" />
          )}
          <FolderGit2 className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" />
          <span className="truncate text-caption font-semibold text-[var(--text-primary)]">
            {repo.name}
          </span>
          <span className="truncate font-mono-code text-micro text-[var(--text-muted)]">
            {repo.branch}
          </span>
          {(repo.ahead > 0 || repo.behind > 0) && (
            <span className="shrink-0 font-mono-code text-micro text-[var(--text-muted)] tabular-nums">
              ↑{repo.ahead}↓{repo.behind}
            </span>
          )}
        </button>
        {repo.conflictCount > 0 && (
          <span
            className="shrink-0 rounded-full px-1.5 text-micro font-semibold leading-[15px] tabular-nums"
            style={{ backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }}
          >
            {repo.conflictCount}
          </span>
        )}
        <span className="shrink-0 rounded-full bg-[var(--bg-elevated)] px-1.5 text-micro font-medium leading-[15px] text-[var(--text-secondary)] tabular-nums">
          {filteredFiles.length}
        </span>
        {onSelectRepo && (
          <button
            type="button"
            onClick={() => onSelectRepo(repo.repoRoot)}
            title={tr(`切换到 ${repo.name} 进行暂存和提交`, `Switch to ${repo.name} to stage and commit`)}
            className="shrink-0 rounded px-1.5 py-0.5 text-micro text-[var(--accent-primary)] hover:bg-[var(--accent-primary-soft)] cursor-pointer"
          >
            {tr("切换", "Switch")}
          </button>
        )}
      </div>

      {expanded && (
        <div className="px-1 pb-1">
          {rows.map((row) => {
            if (row.kind === "dir") {
              return (
                <GitFolderRow
                  key={`${repo.repoRoot}:d:${row.path}`}
                  row={row}
                  folded={folded.has(row.path)}
                  toggle={toggleFolder}
                  leading={<span className="w-[10px] shrink-0" />}
                />
              );
            }
            const file = row.file;
            const staged = Boolean(file.stagedStatus) && !file.unstagedStatus && !file.isUntracked;
            const code = staged
              ? file.stagedStatus || "M"
              : file.isUntracked
                ? "U"
                : file.unstagedStatus || file.stagedStatus || "M";
            const badge = statusBadgeStyle(code);
            const { dir, name } = splitFilePath(file.path);
            const isSelected =
              isRepoActiveInDiff &&
              activeDiffPath === file.path &&
              Boolean(activeDiffStaged) === staged;
            return (
              <div
                key={`${repo.repoRoot}:f:${file.path}`}
                data-git-path={file.path}
                data-git-other-repo="true"
                data-git-selected={isSelected ? "true" : undefined}
                data-git-staged={staged ? "true" : undefined}
                className="group flex items-center rounded-[var(--radius-sm)] transition-colors hover:bg-[var(--bg-hover)]"
                style={{
                  height: rowHeight,
                  backgroundColor: isSelected ? "var(--bg-selected)" : undefined,
                  boxShadow: isSelected ? "inset 0 0 0 1px var(--border-default)" : undefined,
                }}
              >
                <button
                  type="button"
                  onClick={() => onOpenFile(file.path, staged, repo.repoRoot)}
                  className="relative flex-1 min-w-0 h-full flex items-center gap-1.5 text-left cursor-pointer overflow-hidden pl-2.5 pr-1.5"
                  style={{ paddingLeft: tree ? gitFileIndent(row.depth, -10) : 10 }}
                  aria-label={tr(`打开 ${repo.name}/${file.path} 差异`, `Open diff for ${repo.name}/${file.path}`)}
                >
                  {tree && <GitIndentGuides depth={row.depth} offset={10} />}
                  <FileTypeIcon path={file.path} />
                  <span
                    data-git-label=""
                    className={`font-mono-code text-footnote truncate ${tree ? "" : "shrink-0 max-w-[66%]"} ${
                      code === "D" ? "line-through opacity-75" : ""
                    }`}
                    style={{
                      color: "var(--text-primary)",
                      fontWeight: isSelected ? 600 : 500,
                    }}
                  >
                    {name}
                  </span>
                  {!tree && dir && (
                    <span
                      data-git-dir=""
                      className="font-mono-code text-micro text-[var(--text-muted)] truncate flex-1 min-w-0"
                    >
                      {dir}
                    </span>
                  )}
                  <span
                    data-git-row-tail=""
                    className="ml-auto w-[16px] text-center font-mono-code text-caption font-semibold shrink-0"
                    style={{ color: badge.fg }}
                    title={tr(`Git 状态：${badge.label}`, `Git status: ${badge.label}`)}
                  >
                    {badge.label}
                  </span>
                </button>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

interface FileContextMenuState {
  file: FileStatusEntry;
  isStaged: boolean;
  x: number;
  y: number;
}

type PendingIgnoredPrompt =
  | { kind: "commit"; andPush: boolean; ignoredPaths: string[]; selectedPaths: string[] }
  | { kind: "stage-file"; path: string; ignoredPaths: string[] };

/** Detect Git's `.gitignore` refusal error and extract the ignored path entries. */
function parseGitIgnoredPaths(errMsg: string): string[] | null {
  const lower = errMsg.toLowerCase();
  if (
    !lower.includes("ignored by one of your .gitignore files") &&
    !lower.includes("use -f if you really want to add them")
  ) {
    return null;
  }
  const lines = errMsg.split(/\r?\n/);
  const out: string[] = [];
  let collecting = false;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!collecting) {
      if (trimmed.toLowerCase().includes("ignored by one of your .gitignore files")) {
        collecting = true;
      }
      continue;
    }
    if (!trimmed) continue;
    if (
      trimmed.startsWith("hint:") ||
      trimmed.startsWith("fatal:") ||
      trimmed.startsWith("error:") ||
      trimmed.startsWith("warning:")
    ) {
      break;
    }
    out.push(trimmed);
  }
  return out;
}

function isPathCoveredByIgnored(filePath: string, ignoredPaths: string[]): boolean {
  const normFile = filePath.replace(/\\/g, "/");
  return ignoredPaths.some((ig) => {
    const normIg = ig.replace(/\\/g, "/").replace(/\/+$/, "");
    if (!normIg) return false;
    return normFile === normIg || normFile.startsWith(`${normIg}/`);
  });
}

export function GitChangesSidebar({
  workspacePath,
  activeRepoPath,
  gitRepositories = [],
  gitReposScanning = false,
  hiddenRepoCount = 0,
  onSelectRepo,
  onAddRepo,
  onHideRepo,
  onRestoreHiddenRepos,
  onRescanRepos,
  review,
  onReview,
  filterText,
  setFilterText,
  dirtyPaths,
  gitStatus,
  activeDiffPath,
  activeDiffStaged,
  activeDiffRepoRoot,
  onOpenWorkingDiff,
  onOpenSourceFile,
  onOpenFileHistory,
  onOpenConflicts,
  onAfterGitMutation,
  onNotify,
}: GitChangesSidebarProps) {
  const { tr } = useI18n();
  const repoPath = activeRepoPath || gitStatus?.repoRoot || workspacePath;
  const multiRepoMode = gitRepositories.length >= 2;
  const [showAllRepos, setShowAllRepos] = useState<boolean>(readShowAllRepos);
  const [activeRepoCardExpanded, setActiveRepoCardExpanded] = useState(true);
  const [quietReposExpanded, setQuietReposExpanded] = useState(false);

  const toggleShowAllRepos = () => {
    setShowAllRepos((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(KEY_SHOW_ALL_REPOS, next ? "1" : "0");
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  const repoPartitions = useMemo(
    () => partitionReposForChangesView(gitRepositories, repoPath),
    [gitRepositories, repoPath]
  );

  useEffect(() => {
    if (multiRepoMode && !repoPartitions.anyChanged) {
      setQuietReposExpanded(true);
    }
  }, [multiRepoMode, repoPartitions.anyChanged]);

  const [collapsed, setCollapsed] = useState({ staged: false, working: false });
  const [scrollTop, setScrollTop] = useState(0);
  const [pendingIgnoredPrompt, setPendingIgnoredPrompt] = useState<PendingIgnoredPrompt | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [confirmDiscardPath, setConfirmDiscardPath] = useState<string | null>(null);
  const [initializing, setInitializing] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<FileContextMenuState | null>(null);

  const [subject, setSubject] = useState("");
  const [description, setDescription] = useState("");
  const [amendMode, setAmendMode] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [generatingAi, setGeneratingAi] = useState(false);

  useEffect(() => {
    setChecked(new Set());
    setConfirmDiscardPath(null);
    setCtxMenu(null);
    setAmendMode(false);
  }, [repoPath]);

  useEffect(() => {
    if (!ctxMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCtxMenu(null);
    };
    const onDown = () => setCtxMenu(null);
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [ctxMenu]);

  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  const files = useMemo(() => gitStatus?.files ?? [], [gitStatus?.files]);
  const fileByPath = useMemo(() => new Map(files.map((f) => [f.path, f])), [files]);
  const q = filterText.trim().toLowerCase();

  const { stagedFiles, unstagedFiles, totalStaged, totalUnstaged, conflicts } = review;
  const selection = useMemo(() => commitSelection(files, unstagedFiles, checked, dirtyPaths),
    [files, unstagedFiles, checked, dirtyPaths]);
  useEffect(() => {
    if (selection.selected.length !== checked.size) setChecked(new Set(selection.selected));
  }, [selection, checked]);
  const rowHeight = 28;
  const stagedView = useGitRows(review.stagedRows, activeDiffStaged ? activeDiffPath : null, q, "changes");
  const workingView = useGitRows(review.workingRows, activeDiffStaged ? null : activeDiffPath, q, "changes");
  const { tree } = workingView;
  const virtual = stagedView.rows.length + workingView.rows.length > 120;
  // 定位时读取目录展开后的行号，避免后台刷新或用户折叠目录时抢走滚动位置。
  const layout = { staged: stagedView.rows, working: workingView.rows, virtual, collapsed };
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const [listHeight, setListHeight] = useState(700);
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const observer = new ResizeObserver(() => setListHeight(list.clientHeight));
    observer.observe(list);
    return () => observer.disconnect();
  }, [!!gitStatus]);

  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
    setScrollTop(0);
  }, [filterText, tree]);

  const busy = batchBusy || committing || !!busyPath || generatingAi;
  const hiddenStaged = totalStaged - stagedFiles.length;
  const dirtyWorking = files.some((f) => (f.unstagedStatus || f.isUntracked) && dirtyPaths.has(f.path));

  useEffect(() => {
    if (!activeDiffPath) return;
    const group = activeDiffStaged ? "staged" : "working";
    setCollapsed((prev) => prev[group] ? { ...prev, [group]: false } : prev);
    const frame = requestAnimationFrame(() => {
      const list = listRef.current;
      if (!list) return;
      const state = layoutRef.current;
      const idx = state[group].findIndex(
        (row) => row.kind === "file" && row.file.path === activeDiffPath
      );
      if (idx < 0) return;
      if (state.virtual) {
        const before = activeDiffStaged || !state.staged.length ? 0
          : rowHeight * (1 + (state.collapsed.staged ? 0 : state.staged.length)) + 4;
        const top = before + (idx + 1) * rowHeight + 4;
        if (top < list.scrollTop + rowHeight) list.scrollTop = top - rowHeight;
        if (top + rowHeight > list.scrollTop + list.clientHeight) list.scrollTop = top + rowHeight - list.clientHeight;
      } else {
        list.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [activeDiffPath, activeDiffStaged, filterText, tree]);

  const guardWorkingFile = (path: string) => {
    if (busy) return false;
    if (!dirtyPaths.has(path)) return true;
    onNotify("warn", tr("请先保存或撤销此文件的编辑", "Save or discard edits to this file first"), path);
    return false;
  };

  const handleInitRepo = async () => {
    if (initializing) return;
    setInitializing(true);
    try {
      await riffwaveApi.gitInitRepo(workspacePath, "main");
      await onAfterGitMutation();
      onNotify("success", tr("已初始化 Git 仓库", "Initialized Git repository"), workspacePath);
    } catch (err) {
      onNotify("error", tr("初始化 Git 失败", "Failed to initialize Git"), err instanceof Error ? err.message : String(err));
    } finally {
      setInitializing(false);
    }
  };

  const handleToggleStage = async (path: string, currentlyStaged: boolean, forceIgnored = false) => {
    if (busy || (!currentlyStaged && !guardWorkingFile(path))) return;
    setBusyPath(path);
    setPendingIgnoredPrompt(null);
    try {
      if (currentlyStaged) {
        await riffwaveApi.gitUnstageFile(repoPath, path);
      } else {
        await riffwaveApi.gitStageFile(repoPath, path, forceIgnored);
      }
      await onAfterGitMutation([path]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const ignored = !currentlyStaged && !forceIgnored ? parseGitIgnoredPaths(msg) : null;
      if (ignored !== null) {
        setPendingIgnoredPrompt({
          kind: "stage-file",
          path,
          ignoredPaths: ignored.length > 0 ? ignored : [path],
        });
      } else {
        onNotify("error", tr("暂存操作失败", "Staging failed"), msg);
      }
    } finally {
      setBusyPath(null);
    }
  };

  const handleDiscardFile = async (path: string) => {
    if (!guardWorkingFile(path)) return;
    setBusyPath(path);
    setConfirmDiscardPath(null);
    try {
      await riffwaveApi.gitDiscardFile(repoPath, path);
      await onAfterGitMutation([path]);
      onNotify("warn", tr("已还原文件改动", "Discarded file changes"), path);
    } catch (err) {
      onNotify("error", tr("还原文件失败", "Failed to discard changes"), err instanceof Error ? err.message : String(err));
    } finally {
      setBusyPath(null);
    }
  };

  const handleStashSingleFile = async (path: string) => {
    if (!guardWorkingFile(path)) return;
    setBusyPath(path);
    try {
      await riffwaveApi.gitStashPushPaths(repoPath, [path], `stash ${path}`, true);
      await onAfterGitMutation([path]);
      onNotify("success", tr("已单独贮藏此文件", "Stashed file"), path);
    } catch (err) {
      onNotify("error", tr("贮藏文件失败", "Failed to stash file"), err instanceof Error ? err.message : String(err));
    } finally {
      setBusyPath(null);
    }
  };

  const handleAddIgnore = async (path: string, localExclude: boolean) => {
    try {
      const msg = await riffwaveApi.gitAddIgnoreRule(repoPath, path, localExclude);
      await onAfterGitMutation();
      onNotify("success", msg);
    } catch (err) {
      onNotify("error", tr("添加忽略规则失败", "Failed to add ignore rule"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleStageAll = async () => {
    setBatchBusy(true);
    try {
      await riffwaveApi.gitStageAll(repoPath);
      await onAfterGitMutation();
    } catch (err) {
      onNotify("error", tr("全部暂存失败", "Failed to stage all"), err instanceof Error ? err.message : String(err));
    } finally {
      setBatchBusy(false);
    }
  };

  const handleUnstageAll = async () => {
    setBatchBusy(true);
    try {
      await riffwaveApi.gitUnstageAll(repoPath);
      await onAfterGitMutation();
    } catch (err) {
      onNotify("error", tr("全部移出失败", "Failed to unstage all"), err instanceof Error ? err.message : String(err));
    } finally {
      setBatchBusy(false);
    }
  };

  const handleToggleAmend = (checked: boolean) => {
    setAmendMode(checked);
    if (checked && !subject.trim() && gitStatus?.headMessage) {
      const lines = gitStatus.headMessage.split(/\r?\n/);
      setSubject(lines[0] ?? "");
      const body = lines.slice(1).join("\n").trim();
      if (body && !description.trim()) setDescription(body);
    }
  };

  const handleGenerateAiMessage = async () => {
    if (generatingAi) return;
    setGeneratingAi(true);
    try {
      const res = await riffwaveApi.gitGenerateCommitMessage(repoPath);
      if (res) {
        setSubject(res.subject);
        setDescription(res.body);
        onNotify("success", tr("已生成提交信息", "Commit message generated"), res.model ? tr(`模型：${res.model}`, `Model: ${res.model}`) : tr("智能分析生成", "Generated by AI"));
      }
    } catch (err) {
      onNotify("warn", tr("生成提交信息失败", "Failed to generate commit message"), err instanceof Error ? err.message : String(err));
    } finally {
      setGeneratingAi(false);
    }
  };

  const canCommit = Boolean(gitStatus) && !!subject.trim() && !busy &&
    conflicts === 0 && !hiddenStaged && !selection.hidden && !selection.blocked && (selection.count > 0 || amendMode);
  const commitLock = useRef(false);

  const handleCommit = async (andPush = false, forceIgnored = false) => {
    if (!canCommit || commitLock.current) return;
    commitLock.current = true;
    setCommitting(true);
    setPendingIgnoredPrompt(null);
    let stagedSelection = false;
    let oid = "";
    try {
      const fullMessage = description.trim()
        ? `${subject.trim()}\n\n${description.trim()}`
        : subject.trim();
      // 防止在其他窗口切换分支或增加暂存文件后，提交超出用户刚才看到的范围。
      const snapshot = await riffwaveApi.gitStatus(repoPath);
      const matchesRepo = (status: GitRepoStatus) =>
        status.branch === gitStatus?.branch && status.repoRoot === gitStatus?.repoRoot;
      const pending = new Set(snapshot?.files.filter((f) => f.unstagedStatus || f.isUntracked).map((f) => f.path));
      if (!snapshot || !matchesRepo(snapshot) || !matchesIndex(snapshot.files, selection.staged) ||
          selection.selected.some((path) => !pending.has(path))) {
        await onAfterGitMutation();
        onNotify("warn", tr("分支或文件状态已变化，请重新检查提交范围", "Branch or file status changed; please re-check commit selection"));
        return;
      }
      if (selection.selected.length) {
        const updated = await riffwaveApi.gitStageFiles(repoPath, selection.selected, forceIgnored);
        stagedSelection = true;
        setChecked(new Set());
        const expected = new Set([...selection.staged, ...selection.selected]);
        if (!matchesRepo(updated) || !matchesIndex(updated.files, expected)) {
          await onAfterGitMutation();
          onNotify("warn", tr("暂存结果与选择不一致，已停止提交，请检查已暂存文件", "Staged files do not match selection; commit aborted, please inspect staged files"));
          return;
        }
      }
      const summary = await riffwaveApi.gitCommit(repoPath, fullMessage, amendMode);
      oid = summary.split(" ")[0];
      setChecked(new Set());
      setSubject("");
      setDescription("");
      setAmendMode(false);
      await onAfterGitMutation();
      if (andPush) {
        await riffwaveApi.gitRemoteActionV2(repoPath, { action: "push" });
        await onAfterGitMutation();
      }
      onNotify("success", andPush ? tr("已提交并推送到远端", "Committed and pushed") : amendMode ? tr("已修订上次提交", "Amended last commit") : tr("提交成功", "Committed"), oid.slice(0, 8));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const ignored = !oid && !stagedSelection && !forceIgnored ? parseGitIgnoredPaths(msg) : null;
      if (ignored !== null) {
        setPendingIgnoredPrompt({
          kind: "commit",
          andPush,
          ignoredPaths: ignored.length > 0 ? ignored : selection.selected,
          selectedPaths: selection.selected,
        });
      } else {
        if (!oid && selection.selected.length) await onAfterGitMutation().catch(() => undefined);
        onNotify(
          "error",
          oid
            ? tr(`本地已提交 ${oid.slice(0, 8)}，后续操作失败，请勿重复提交`, `Committed locally (${oid.slice(0, 8)}), but follow-up action failed; do not re-commit`)
            : stagedSelection
              ? tr("提交失败，所选文件已暂存", "Commit failed; selected files remain staged")
              : tr("提交失败", "Commit failed"),
          msg
        );
      }
    } finally {
      commitLock.current = false;
      setCommitting(false);
    }
  };

  useEffect(() => {
    setPendingIgnoredPrompt(null);
  }, [repoPath, checked]);

  if (!gitStatus) {
    if (gitReposScanning && gitRepositories.length === 0) {
      return (
        <div className="flex-1 flex flex-col items-center justify-center p-5 text-center space-y-2.5">
          <Loader2 className="w-6 h-6 animate-spin text-[var(--accent-primary)]" />
          <div className="text-body-sm font-medium text-[var(--text-secondary)]">
            {tr("正在扫描 Git 仓库...", "Scanning Git repositories...")}
          </div>
          <div className="text-caption text-[var(--text-muted)]">
            {tr("正在自动识别当前目录及子目录中的全部仓库", "Detecting repositories in workspace and subdirectories")}
          </div>
        </div>
      );
    }

    if (gitRepositories.length > 0) {
      return (
        <div className="flex-1 flex flex-col items-center justify-center p-5 text-center space-y-2.5">
          <Loader2 className="w-6 h-6 animate-spin text-[var(--accent-primary)]" />
          <div className="text-body-sm font-medium text-[var(--text-secondary)]">
            {tr("正在加载仓库状态...", "Loading repository status...")}
          </div>
        </div>
      );
    }

    return (
      <div className="flex-1 flex flex-col items-center justify-center p-5 text-center space-y-3">
        <FolderGit2 className="w-7 h-7 text-[var(--text-muted)]" />
        <div className="text-body-sm font-medium text-[var(--text-secondary)]">
          {tr("当前目录及子目录未发现 Git 仓库", "No Git repository found")}
        </div>
        <div className="text-caption text-[var(--text-muted)] leading-relaxed">
          {tr(
            "你可以初始化当前目录、手动添加外部或深层子目录中的 Git 仓库，或重新扫描。",
            "Initialize this folder, add an existing repository, or rescan."
          )}
        </div>
        <div className="flex flex-col items-stretch gap-1.5 w-full max-w-[200px]">
          <button
            type="button"
            disabled={initializing}
            onClick={() => void handleInitRepo()}
            className="rw-btn rw-btn-primary justify-center text-footnote"
          >
            <GitBranch className="w-3.5 h-3.5" />
            <span>{initializing ? tr("初始化中...", "Initializing...") : tr("初始化 Git 仓库", "Initialize Repository")}</span>
          </button>
          {onAddRepo && (
            <button
              type="button"
              onClick={onAddRepo}
              className="rw-btn justify-center text-footnote"
            >
              <FolderPlus className="w-3.5 h-3.5" />
              <span>{tr("添加已有仓库", "Add Repository")}</span>
            </button>
          )}
          {onRescanRepos && (
            <button
              type="button"
              onClick={onRescanRepos}
              className="rw-btn rw-btn-ghost justify-center text-footnote"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>{tr("重新扫描", "Rescan")}</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  const openFileContextMenu = (e: React.MouseEvent, file: FileStatusEntry, isStaged: boolean) => {
    e.preventDefault();
    const menuW = 224;
    const menuH = 340;
    const x = Math.min(e.clientX, Math.max(8, window.innerWidth - menuW - 8));
    const y = Math.min(e.clientY, Math.max(8, window.innerHeight - menuH - 8));
    setCtxMenu({ file, isStaged, x, y });
  };

  const renderFolderCheckbox = (path: string, entries: FileStatusEntry[]) => {
    const paths = entries.filter(f => !dirtyPaths.has(f.path)).map(f => f.path);
    const count = paths.reduce((sum, p) => sum + Number(checked.has(p)), 0);
    return (
      <CommitCheckbox label={tr(`选择目录 ${path}`, `Select folder ${path}`)}
        title={tr(
          `选择此目录中${q ? "匹配的" : ""} ${paths.length} 个可提交文件`,
          `Select ${paths.length}${q ? " matching" : ""} committable files in this folder`
        )}
        checked={count > 0 && count === paths.length} mixed={count > 0 && count < paths.length}
        disabled={busy || !paths.length}
        onChange={(include) => setChecked(prev => toggleSelection(prev, paths, include))} />
    );
  };

  const renderFileRow = (file: FileStatusEntry, isStagedRow: boolean, depth: number) => {
    const isDiffRepoActive =
      !activeDiffRepoRoot ||
      normalizeRepoKey(activeDiffRepoRoot) === normalizeRepoKey(repoPath);
    const isSelected = isDiffRepoActive && activeDiffPath === file.path && activeDiffStaged === isStagedRow;
    const code = isStagedRow
      ? file.stagedStatus || "M"
      : file.isUntracked
        ? "U"
        : file.unstagedStatus || "M";
    const badge = statusBadgeStyle(code);
    const { dir, name } = splitFilePath(file.path);
    const isBusy = busy || (!isStagedRow && dirtyPaths.has(file.path));
    const confirmingDiscard = !isStagedRow && confirmDiscardPath === file.path;

    return (
      <div
        key={`${isStagedRow ? "s" : "u"}-${file.path}`}
        data-git-path={file.path}
        data-git-selected={isSelected ? "true" : undefined}
        data-git-staged={isStagedRow ? "true" : undefined}
        data-git-no-expand={confirmingDiscard ? "" : undefined}
        onContextMenu={(e) => openFileContextMenu(e, file, isStagedRow)}
        className="group flex items-center pr-1.5 rounded-[var(--radius-sm)] transition-colors hover:bg-[var(--bg-hover)]"
        style={{
          height: rowHeight,
          backgroundColor: isSelected ? "var(--bg-selected)" : undefined,
          boxShadow: isSelected ? "inset 0 0 0 1px var(--border-default)" : undefined,
        }}
      >
        {isStagedRow ? (
          <button type="button" data-git-action="" disabled={isBusy} title={tr("取消暂存", "Unstage")} aria-label={tr(`移出待提交 ${file.path}`, `Unstage ${file.path}`)}
            className="w-[34px] h-[28px] grid place-items-center shrink-0 text-[var(--status-ok)] cursor-pointer hover:bg-[var(--bg-selected)]"
            onClick={() => void handleToggleStage(file.path, true)}>
            <Minus className="w-3.5 h-3.5" />
          </button>
        ) : (
          <CommitCheckbox label={tr(`纳入待提交 ${file.path}`, `Include ${file.path} in commit`)}
            title={file.stagedStatus ? tr("勾选将包含此文件剩余改动", "Check to include remaining changes in this file") : tr("仅选择文件，点击底部提交按钮后才暂存并提交", "Select file to stage and commit when committing")}
            disabled={busy || (dirtyPaths.has(file.path) && !checked.has(file.path))}
            checked={checked.has(file.path)}
            onChange={(include) => setChecked(prev => toggleSelection(prev, [file.path], include))} />
        )}

        <button
          type="button"
          data-review-file=""
          aria-current={isSelected}
          onClick={() => onOpenWorkingDiff(file.path, isStagedRow, repoPath)}
          onKeyDown={(event) => {
            if (event.key === "Escape") return filterRef.current?.focus();
            if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
            event.preventDefault();
            const rows = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>("[data-review-file]") ?? []);
            const row = rows[rows.indexOf(event.currentTarget) + (event.key === "ArrowUp" ? -1 : 1)];
            row?.focus();
            row?.click();
          }}
          className="relative flex-1 min-w-0 h-full flex items-center gap-1.5 text-left cursor-pointer overflow-hidden"
          aria-label={tr(`对比 ${file.path}`, `Diff ${file.path}`)}
          style={{ paddingLeft: tree ? gitFileIndent(depth, 0) : 2 }}
        >
          {tree && <GitIndentGuides depth={depth} />}
          <FileTypeIcon path={file.path} />
          {dirtyPaths.has(file.path) && !isStagedRow && (
            <span className="self-center text-[var(--status-warn)]" title={tr("有未保存的编辑", "Unsaved edits")}>●</span>
          )}
          <span
            data-git-label=""
            className={`font-mono-code text-footnote truncate ${tree ? "" : "shrink-0 max-w-[66%]"} ${
              code === "D" ? "line-through opacity-75" : ""
            }`}
            style={{
              color: "var(--text-primary)",
              fontWeight: isSelected ? 600 : 500,
            }}
          >
            {name}
          </span>
          {!tree && dir && (
            <span data-git-dir="" className="font-mono-code text-micro text-[var(--text-muted)] truncate flex-1 min-w-0">
              {dir}
            </span>
          )}
        </button>

        {/* Right Side: Status Letter Normally, Swaps to [↩ 还原] [📄 打开源文件] on Hover */}
        {confirmingDiscard ? (
          <div className="flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleDiscardFile(file.path)}
              className="px-1.5 py-0.5 rounded text-micro font-medium cursor-pointer"
              style={{ backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }}
            >
              {file.isUntracked ? tr("确认删除", "Delete") : tr("确认还原", "Discard")}
            </button>
            <button
              type="button"
              onClick={() => setConfirmDiscardPath(null)}
              className="p-0.5 text-[var(--text-muted)] cursor-pointer"
            >
              <X className="w-3 h-3" />
            </button>
          </div>
        ) : (
          <div data-git-row-tail="" className="flex items-center gap-0.5 shrink-0">
            <div className="hidden group-hover:flex items-center gap-0.5">
              {!isStagedRow && (
                <button
                  type="button"
                  data-git-action=""
                  disabled={isBusy}
                  onClick={() => setConfirmDiscardPath(file.path)}
                  className="p-0.5 rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-[var(--status-err)] hover:bg-[var(--bg-elevated)] cursor-pointer"
                  title={file.isUntracked ? tr("永久删除未跟踪的文件", "Permanently delete untracked file") : tr("还原此文件的本地修改", "Discard local changes")}
                >
                  <Undo2 className="w-3 h-3" />
                </button>
              )}
              <button
                type="button"
                data-git-action=""
                onClick={() => onOpenSourceFile(file.path, undefined, repoPath)}
                className="p-0.5 rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-[var(--accent-primary)] hover:bg-[var(--bg-elevated)] cursor-pointer"
                title={tr("打开源文件编辑", "Open source file")}
              >
                <ExternalLink className="w-3 h-3" />
              </button>
            </div>
            <span
              className="group-hover:hidden w-[16px] text-center font-mono-code text-caption font-semibold"
              style={{ color: badge.fg }}
              title={tr(`Git 状态：${badge.label}`, `Git status: ${badge.label}`)}
            >
              {badge.label}
            </span>
          </div>
        )}
      </div>
    );
  };

  const activeRepo = repoPartitions.activeRepo;
  const activeRepoLabel = activeRepo?.name || gitStatus.repoRoot.split(/[\\/]/).filter(Boolean).pop() || "repo";
  const otherChangedRepos = repoPartitions.changedRepos;
  const quietRepos = repoPartitions.quietRepos;

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      <div className="flex items-center gap-1.5 px-2.5 h-9 shrink-0 border-b border-[var(--border-subtle)] text-footnote">
        {multiRepoMode && onSelectRepo ? (
          <>
            <div className="min-w-0 flex-1 flex items-center gap-1">
              <GitRepoPicker
                repos={gitRepositories}
                activeRepoRoot={repoPath}
                scanning={gitReposScanning}
                hiddenCount={hiddenRepoCount}
                onSelect={onSelectRepo}
                onAddRepo={onAddRepo}
                onHideRepo={onHideRepo}
                onRestoreHidden={onRestoreHiddenRepos}
                onRescan={onRescanRepos}
              />
              <button
                type="button"
                onClick={toggleShowAllRepos}
                title={showAllRepos ? tr("当前：显示全部仓库变更（点击切换为仅当前仓库）", "Showing all repositories (click to show active repo only)") : tr("当前：仅显示当前仓库（点击切换为全部仓库）", "Showing active repo only (click to show all repositories)")}
                className={`rw-btn rw-btn-ghost p-1 shrink-0 ${
                  showAllRepos ? "text-[var(--accent-primary)] bg-[var(--accent-primary-soft)]" : ""
                }`}
              >
                <Layers className="w-3.5 h-3.5" />
              </button>
            </div>
            <button
              className="rw-btn shrink-0 text-caption px-2 py-1"
              disabled={!review.queue.length}
              onClick={onReview}
              title={tr("连续滚动审阅当前仓库筛选范围内的差异", "Review filtered changes in continuous stream")}
            >
              <FileDiff className="w-3 h-3" />{review.queue.length}
            </button>
          </>
        ) : (
          <>
            <GitBranch className="w-3.5 h-3.5 shrink-0 text-[var(--accent-primary)]" />
            <span className="truncate font-mono-code font-semibold" title={gitStatus.repoRoot}>{gitStatus.branch || "HEAD"}</span>
            {gitStatus.upstream && (
              <span className="font-mono-code text-caption text-[var(--text-muted)] shrink-0" title={gitStatus.upstream}>
                ↑{gitStatus.ahead} ↓{gitStatus.behind}
              </span>
            )}
            <button className="rw-btn ml-auto shrink-0 text-caption px-2 py-1" disabled={!review.queue.length}
              onClick={onReview} title={tr("连续滚动审阅筛选范围内的差异", "Review filtered changes in continuous stream")}>
              <FileDiff className="w-3 h-3" />{tr(`连续审阅 · ${review.queue.length}`, `Review · ${review.queue.length}`)}
            </button>
          </>
        )}
      </div>
      <div
        className="px-2 py-1.5 border-b flex items-center gap-1 shrink-0"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <div className="relative flex-1 min-w-0">
          <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            ref={filterRef}
            value={filterText}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Escape") setFilterText("");
              if (e.key === "Enter" || e.key === "ArrowDown") {
                e.preventDefault();
                const first = listRef.current?.querySelector<HTMLButtonElement>("[data-review-file]");
                first?.focus();
                first?.click();
              }
            }}
            onChange={(e) => setFilterText(e.target.value)}
            placeholder={tr("按文件名或路径筛选", "Filter by file or path")}
            className="rw-input w-full pl-6 pr-5 py-1 text-caption"
          />
          {filterText && (
            <button
              type="button"
              onClick={() => setFilterText("")}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] cursor-pointer"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>
        {(stagedView.hasFolders || workingView.hasFolders) && (
          <GitFoldToggle folded={!!(stagedView.folded.size || workingView.folded.size)}
            onChange={(collapse) => { stagedView.foldAll(collapse); workingView.foldAll(collapse); }} />
        )}
        <GitTreeToggle scope="changes" />
        <button
          type="button"
          disabled={busy || !!q || !!conflicts || dirtyWorking || totalUnstaged === 0}
          onClick={() => void handleStageAll()}
          className="rw-btn rw-btn-ghost p-1"
          title={q ? tr("清除筛选后可全部暂存", "Clear filter to stage all") : dirtyWorking ? tr("请先保存文件", "Save files first") : tr("全部暂存", "Stage All")}
        >
          <CheckCheck className="w-3.5 h-3.5 text-[var(--status-ok)]" />
        </button>
        <button
          type="button"
          disabled={busy || !!q || !!conflicts || totalStaged === 0}
          onClick={() => void handleUnstageAll()}
          className="rw-btn rw-btn-ghost p-1"
          title={q ? tr("清除筛选后可全部取消暂存", "Clear filter to unstage all") : tr("全部取消暂存", "Unstage All")}
        >
          <RotateCcw className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={() => void onAfterGitMutation()}
          className="rw-btn rw-btn-ghost p-1"
          title={tr("刷新工作区变更状态", "Refresh status")}
        >
          <RefreshCw className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Conflict Alert Banner (Only when conflicts exist) */}
      {conflicts > 0 && (
        <button
          type="button"
          onClick={onOpenConflicts}
          className="mx-2 mt-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] border flex items-center justify-between gap-1.5 text-left cursor-pointer shrink-0"
          style={{
            backgroundColor: "var(--status-err-soft)",
            borderColor: "var(--status-err)",
            color: "var(--status-err)",
          }}
        >
          <span className="flex items-center gap-1.5 text-footnote font-semibold">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span>{tr(`${conflicts} 个合并冲突待解决`, `${conflicts} merge ${conflicts === 1 ? "conflict" : "conflicts"}`)}</span>
          </span>
          <span className="text-caption underline shrink-0">{tr("去解决", "Resolve")}</span>
        </button>
      )}

      {/* Scrollable File Lists */}
      <div ref={listRef} onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)} className="flex-1 min-h-0 overflow-y-auto rw-scroll rw-tree-surface px-1.5 py-[4px]">
        <GitPathSurface
          renderActions={({ path, isFolder, isStaged, anchor, close }) => {
            if (isFolder || anchor.dataset.gitOtherRepo === "true") return null;
            const file = fileByPath.get(path);
            if (!file) return null;
            const isBusy = busy || (!isStaged && dirtyPaths.has(file.path));
            return (
              <>
                {!isStaged && (
                  <button
                    type="button"
                    data-git-action=""
                    disabled={isBusy}
                    onClick={() => {
                      close();
                      setConfirmDiscardPath(file.path);
                    }}
                    className="p-0.5 rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-[var(--status-err)] hover:bg-[var(--bg-elevated)] cursor-pointer disabled:opacity-40"
                    title={file.isUntracked ? tr("永久删除未跟踪的文件", "Permanently delete untracked file") : tr("还原此文件的本地修改", "Discard local changes")}
                  >
                    <Undo2 className="w-3 h-3" />
                  </button>
                )}
                <button
                  type="button"
                  data-git-action=""
                  onClick={() => {
                    close();
                    onOpenSourceFile(file.path, undefined, repoPath);
                  }}
                  className="p-0.5 rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-[var(--accent-primary)] hover:bg-[var(--bg-elevated)] cursor-pointer"
                  title={tr("打开源文件编辑", "Open source file")}
                >
                  <ExternalLink className="w-3 h-3" />
                </button>
              </>
            );
          }}
        >
          {multiRepoMode && showAllRepos ? (
            <>
              <section
                className="rounded-[var(--radius-sm)] border overflow-hidden"
                style={{
                  borderColor: "color-mix(in srgb, var(--accent-primary) 28%, var(--border-subtle))",
                  backgroundColor: "color-mix(in srgb, var(--accent-primary) 4%, var(--bg-panel))",
                }}
              >
                <button
                  type="button"
                  onClick={() => setActiveRepoCardExpanded((v) => !v)}
                  aria-expanded={activeRepoCardExpanded}
                  className="flex items-center w-full h-[30px] gap-1.5 px-2 text-left cursor-pointer hover:bg-[var(--bg-hover)]"
                >
                  {activeRepoCardExpanded ? (
                    <ChevronDown className="w-3 h-3 shrink-0 text-[var(--accent-primary)]" />
                  ) : (
                    <ChevronRight className="w-3 h-3 shrink-0 text-[var(--accent-primary)]" />
                  )}
                  <FolderGit2 className="w-3.5 h-3.5 shrink-0 text-[var(--accent-primary)]" />
                  <span className="truncate text-caption font-semibold text-[var(--text-primary)]">
                    {activeRepoLabel}
                  </span>
                  <span className="truncate font-mono-code text-micro text-[var(--text-muted)]">
                    {gitStatus.branch || "HEAD"}
                  </span>
                  {gitStatus.upstream && (
                    <span className="shrink-0 font-mono-code text-micro text-[var(--text-muted)] tabular-nums">
                      ↑{gitStatus.ahead}↓{gitStatus.behind}
                    </span>
                  )}
                  <span className="ml-auto shrink-0 rounded-full bg-[var(--accent-primary-soft)] px-1.5 text-micro font-semibold leading-[15px] text-[var(--accent-primary)] tabular-nums">
                    {files.length}
                  </span>
                </button>
                {activeRepoCardExpanded && (
                  <div className="px-1 pb-1">
                    {files.length === 0 ? (
                      <div className="py-4 px-2 text-center text-caption text-[var(--text-muted)]">
                        {tr("当前仓库干净，暂无未提交改动", "Clean working tree")}
                      </div>
                    ) : (
                      <>
                        {q && !review.queue.length && (
                          <div className="text-center text-caption text-[var(--text-muted)] py-3">
                            {tr("当前仓库无匹配变更", "No matching changes in this repo")}
                          </div>
                        )}
                        {(["staged", "working"] as const).map((group) => {
                          const staged = group === "staged";
                          const view = staged ? stagedView : workingView;
                          const rows = view.rows;
                          const count = staged ? stagedFiles.length : unstagedFiles.length;
                          const total = staged ? totalStaged : totalUnstaged;
                          if (!rows.length) return null;
                          const before = staged || !stagedFiles.length ? 0 : rowHeight * (1 + (collapsed.staged ? 0 : stagedView.rows.length)) + 4;
                          const start = virtual ? Math.min(rows.length, Math.max(0, Math.floor((scrollTop - before) / rowHeight) - 9)) : 0;
                          const end = virtual ? Math.min(rows.length, start + Math.ceil(listHeight / rowHeight) + 18) : rows.length;
                          const Chevron = collapsed[group] ? ChevronRight : ChevronDown;
                          return (
                            <div key={group} className="mb-[2px]">
                              <div className="sticky top-0 z-[1] flex items-center h-[28px] bg-[var(--bg-panel)] rounded-[var(--radius-sm)]">
                                {!staged && (
                                  <CommitCheckbox label={q ? tr("全选匹配项", "Select matching") : tr("全选", "Select all")} text={q ? tr("全选匹配项", "Matching") : tr("全选", "All")}
                                    checked={selection.all} mixed={selection.mixed} disabled={busy || !selection.available.length}
                                    onChange={(include) => setChecked(prev => toggleSelection(prev, selection.available, include))} />
                                )}
                                <button
                                  type="button"
                                  className="flex items-center flex-1 h-[28px] gap-1.5 px-1 text-caption font-semibold cursor-pointer hover:bg-[var(--bg-hover)] rounded-[var(--radius-sm)]"
                                  aria-expanded={!collapsed[group]}
                                  onClick={() => setCollapsed((prev) => ({ ...prev, [group]: !prev[group] }))}
                                >
                                  <Chevron className="w-3 h-3" />
                                  <span className={staged ? "text-[var(--status-ok)]" : "text-[var(--text-secondary)]"}>{staged ? tr("已暂存", "Staged") : tr("工作区", "Changes")}</span>
                                  <span className="font-mono-code text-[var(--text-muted)] ml-auto pr-1">{count}{count !== total && ` / ${total}`}</span>
                                </button>
                              </div>
                              {!collapsed[group] && (
                                <div style={{ paddingTop: start * rowHeight, paddingBottom: (rows.length - end) * rowHeight }}>
                                  {rows.slice(start, end).map((row) => row.kind === "file"
                                    ? renderFileRow(row.file, staged, row.depth)
                                    : <GitFolderRow key={row.path} row={row} folded={view.folded.has(row.path)}
                                        toggle={view.toggle}
                                        leading={staged ? <span className="w-[34px] shrink-0" /> : renderFolderCheckbox(row.path, row.files)} />
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </>
                    )}
                  </div>
                )}
              </section>

              {otherChangedRepos.map((repo) => (
                <OtherRepoSection
                  key={repo.repoRoot}
                  repo={repo}
                  filterQuery={q}
                  tree={tree}
                  rowHeight={rowHeight}
                  activeDiffPath={activeDiffPath}
                  activeDiffStaged={activeDiffStaged}
                  activeDiffRepoRoot={activeDiffRepoRoot}
                  onSelectRepo={onSelectRepo}
                  onOpenFile={(filePath, staged, targetRepo) => {
                    onSelectRepo?.(targetRepo);
                    onOpenWorkingDiff(filePath, staged, targetRepo);
                  }}
                />
              ))}

              {quietRepos.length > 0 && (
                <section className="mt-2">
                  <button
                    type="button"
                    onClick={() => setQuietReposExpanded((v) => !v)}
                    aria-expanded={quietReposExpanded}
                    className="flex items-center w-full h-[26px] gap-1.5 px-1.5 rounded-[var(--radius-sm)] text-caption text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)] cursor-pointer"
                  >
                    {quietReposExpanded ? (
                      <ChevronDown className="w-3 h-3 shrink-0" />
                    ) : (
                      <ChevronRight className="w-3 h-3 shrink-0" />
                    )}
                    <span>{tr(`无变更的仓库 (${quietRepos.length})`, `Clean repositories (${quietRepos.length})`)}</span>
                  </button>
                  {quietReposExpanded && (
                    <div className="mt-0.5 space-y-0.5 pl-1">
                      {quietRepos.map((repo) => (
                        <button
                          key={repo.repoRoot}
                          type="button"
                          onClick={() => onSelectRepo?.(repo.repoRoot)}
                          className="flex items-center w-full h-[26px] gap-1.5 px-2 rounded-[var(--radius-sm)] text-left hover:bg-[var(--bg-hover)] cursor-pointer"
                          title={tr(`${repo.repoRoot}\n点击切换到此仓库`, `${repo.repoRoot}\nClick to switch to this repository`)}
                        >
                          <FolderGit2 className="w-3 h-3 shrink-0 text-[var(--text-muted)]" />
                          <span className="truncate text-caption text-[var(--text-secondary)]">{repo.name}</span>
                          <span className="ml-auto shrink-0 font-mono-code text-micro text-[var(--text-muted)] truncate max-w-[90px]">
                            {repo.branch}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </section>
              )}
            </>
          ) : files.length === 0 ? (
            <div className="py-10 px-3 text-center space-y-2">
              <GitCommitHorizontal className="w-5 h-5 mx-auto text-[var(--text-muted)]" />
              <div className="text-footnote font-medium text-[var(--text-secondary)]">
                {tr("工作区干净，暂无未提交改动", "Clean working tree")}
              </div>
              {multiRepoMode && !showAllRepos && otherChangedRepos.length > 0 ? (
                <div className="space-y-2">
                  <div className="text-caption text-[var(--text-muted)]">
                    {tr(`其他 ${otherChangedRepos.length} 个仓库有待提交变更`, `${otherChangedRepos.length} other ${otherChangedRepos.length === 1 ? "repository has" : "repositories have"} pending changes`)}
                  </div>
                  <button
                    type="button"
                    onClick={toggleShowAllRepos}
                    className="rw-btn text-caption mx-auto"
                  >
                    <Layers className="w-3 h-3" />
                    {tr("显示全部仓库", "Show All Repositories")}
                  </button>
                </div>
              ) : (
                <div className="text-caption text-[var(--text-muted)]">
                  {tr(
                    "编辑保存代码后，修改的文件会自动出现在这里；右键任意文件可查看历史、Blame、贮藏或复制路径。",
                    "Saved changes appear here automatically. Right-click any file for history, Blame, stash, or path actions."
                  )}
                </div>
              )}
            </div>
          ) : (
            <>
              {q && !review.queue.length && (
                <div className="text-center text-footnote text-[var(--text-muted)] py-8">
                  {tr("没有匹配的变更", "No matching changes")}
                  <button className="block mx-auto mt-2 text-[var(--accent-primary)] cursor-pointer" onClick={() => setFilterText("")}>{tr("清除筛选", "Clear Filter")}</button>
                </div>
              )}
              {(["staged", "working"] as const).map((group) => {
                const staged = group === "staged";
                const view = staged ? stagedView : workingView;
                const rows = view.rows;
                const count = staged ? stagedFiles.length : unstagedFiles.length;
                const total = staged ? totalStaged : totalUnstaged;
                if (!rows.length) return null;
                // 两个分组共享滚动条，首组折叠时要同步扣除其占用高度。
                const before = staged || !stagedFiles.length ? 0 : rowHeight * (1 + (collapsed.staged ? 0 : stagedView.rows.length)) + 4;
                const start = virtual ? Math.min(rows.length, Math.max(0, Math.floor((scrollTop - before) / rowHeight) - 9)) : 0;
                const end = virtual ? Math.min(rows.length, start + Math.ceil(listHeight / rowHeight) + 18) : rows.length;
                const Chevron = collapsed[group] ? ChevronRight : ChevronDown;
                return (
                  <section key={group} className="mb-[4px]">
                    <div className="sticky top-0 z-[1] flex items-center h-[28px] bg-[var(--bg-panel)]">
                      {!staged && (
                        <CommitCheckbox label={q ? tr("全选匹配项", "Select matching") : tr("全选", "Select all")} text={q ? tr("全选匹配项", "Matching") : tr("全选", "All")}
                          checked={selection.all} mixed={selection.mixed} disabled={busy || !selection.available.length}
                          onChange={(include) => setChecked(prev => toggleSelection(prev, selection.available, include))} />
                      )}
                    <button
                      type="button"
                      className="flex items-center flex-1 h-[28px] gap-1.5 px-1 text-caption font-semibold cursor-pointer bg-[var(--bg-panel)] hover:bg-[var(--bg-hover)]"
                      aria-expanded={!collapsed[group]}
                      onClick={() => setCollapsed((prev) => ({ ...prev, [group]: !prev[group] }))}
                    >
                      <Chevron className="w-3 h-3" />
                      <span className={staged ? "text-[var(--status-ok)]" : "text-[var(--text-secondary)]"}>{staged ? tr("已暂存", "Staged") : tr("工作区", "Changes")}</span>
                      <span className="font-mono-code text-[var(--text-muted)] ml-auto pr-1">{count}{count !== total && ` / ${total}`}</span>
                    </button>
                    </div>
                    {!collapsed[group] && (
                      <div style={{ paddingTop: start * rowHeight, paddingBottom: (rows.length - end) * rowHeight }}>
                        {rows.slice(start, end).map((row) => row.kind === "file"
                          ? renderFileRow(row.file, staged, row.depth)
                          : <GitFolderRow key={row.path} row={row} folded={view.folded.has(row.path)}
                              toggle={view.toggle}
                              leading={staged ? <span className="w-[34px] shrink-0" /> : renderFolderCheckbox(row.path, row.files)} />
                        )}
                      </div>
                    )}
                  </section>
                );
              })}
            </>
          )}
        </GitPathSurface>
      </div>

      {/* Fixed Bottom Commit Box */}
      <div
        className="p-2.5 border-t space-y-2 shrink-0"
        style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
      >
        {multiRepoMode && (
          <div className="flex items-center gap-1.5 text-micro text-[var(--text-muted)]">
            <FolderGit2 className="w-3 h-3 shrink-0 text-[var(--accent-primary)]" />
            <span className="truncate">
              {tr("提交到：", "Commit to: ")}<span className="font-medium text-[var(--text-secondary)]">{activeRepoLabel}</span> · <span className="font-mono-code">{gitStatus.branch || "HEAD"}</span>
            </span>
          </div>
        )}
        {hiddenStaged || selection.hidden ? (
          <button type="button" className="text-caption text-[var(--status-warn)] cursor-pointer" onClick={() => setFilterText("")}>
            {tr(
              `筛选隐藏了 ${hiddenStaged} 个已暂存、${selection.hidden} 个已勾选文件，清除筛选后提交`,
              `Filter hides ${hiddenStaged} staged and ${selection.hidden} selected files; clear filter to commit`
            )}
          </button>
        ) : (
          <div className="flex items-center gap-2 text-caption text-[var(--text-secondary)]">
            <span>{selection.blocked ? tr("请保存已勾选文件或取消勾选", "Save selected files or uncheck them") : tr(`已暂存 ${totalStaged} · 已勾选 ${selection.selected.length}`, `Staged ${totalStaged} · Selected ${selection.selected.length}`)}</span>
            {checked.size > 0 && <button type="button" disabled={busy} onClick={() => setChecked(new Set())}
              className="ml-auto text-[var(--accent-primary)] cursor-pointer">{tr("清空勾选", "Clear")}</button>}
          </div>
        )}
        {pendingIgnoredPrompt && (
          <div
            role="alert"
            className="rounded-[var(--radius-sm)] border p-2 space-y-1.5 text-caption"
            style={{
              backgroundColor: "var(--status-warn-soft)",
              borderColor: "var(--status-warn)",
              color: "var(--text-primary)",
            }}
          >
            <div className="flex items-start gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" style={{ color: "var(--status-warn)" }} />
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="font-medium leading-snug">
                  {tr("所选路径命中 .gitignore 忽略规则", "Selected path is ignored by .gitignore")}
                </div>
                <div className="font-mono-code text-micro text-[var(--text-secondary)] break-all">
                  {pendingIgnoredPrompt.ignoredPaths.slice(0, 4).join(", ")}
                  {pendingIgnoredPrompt.ignoredPaths.length > 4
                    ? tr(` 等 ${pendingIgnoredPrompt.ignoredPaths.length} 项`, ` (+${pendingIgnoredPrompt.ignoredPaths.length - 4} more)`)
                    : ""}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  const p = pendingIgnoredPrompt;
                  setPendingIgnoredPrompt(null);
                  if (p.kind === "commit") {
                    void handleCommit(p.andPush, true);
                  } else {
                    void handleToggleStage(p.path, false, true);
                  }
                }}
                className="rw-btn rw-btn-primary py-0.5 px-2 text-micro"
              >
                {tr("强制继续 (git add -f)", "Force Continue (git add -f)")}
              </button>
              {pendingIgnoredPrompt.kind === "commit" &&
                pendingIgnoredPrompt.selectedPaths.some((fp) =>
                  isPathCoveredByIgnored(fp, pendingIgnoredPrompt.ignoredPaths)
                ) &&
                pendingIgnoredPrompt.selectedPaths.some(
                  (fp) => !isPathCoveredByIgnored(fp, pendingIgnoredPrompt.ignoredPaths)
                ) && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      const ig = pendingIgnoredPrompt.ignoredPaths;
                      setChecked((prev) => {
                        const next = new Set(prev);
                        for (const fp of prev) {
                          if (isPathCoveredByIgnored(fp, ig)) next.delete(fp);
                        }
                        return next;
                      });
                      setPendingIgnoredPrompt(null);
                    }}
                    className="rw-btn py-0.5 px-2 text-micro"
                    title={tr("取消勾选被 .gitignore 忽略的文件，保留其余已选文件", "Uncheck ignored files and keep other selected files")}
                  >
                    {tr("取消勾选忽略项", "Uncheck Ignored")}
                  </button>
                )}
              <button
                type="button"
                disabled={busy}
                onClick={() => setPendingIgnoredPrompt(null)}
                className="rw-btn rw-btn-ghost py-0.5 px-2 text-micro ml-auto"
              >
                {tr("取消", "Cancel")}
              </button>
            </div>
          </div>
        )}
        <div className="flex items-center justify-between gap-1.5">
          <label className="flex items-center gap-1.5 text-caption text-[var(--text-muted)] cursor-pointer select-none">
            <input
              type="checkbox"
              disabled={busy || !gitStatus.headMessage}
              checked={amendMode}
              onChange={(e) => handleToggleAmend(e.target.checked)}
            />
            <span>{tr("修改上次提交 (Amend)", "Amend last commit")}</span>
          </label>
          <button
            type="button"
            disabled={busy || files.length === 0}
            onClick={() => void handleGenerateAiMessage()}
            className="rw-btn py-0.5 px-2 text-caption"
            title={tr("根据当前代码改动用 AI 自动生成规范提交信息", "Generate commit message with AI")}
          >
            <Sparkles className="w-3 h-3 text-[var(--accent-primary)]" />
            <span>{generatingAi ? tr("生成中...", "Generating...") : tr("AI 写说明", "AI Message")}</span>
          </button>
        </div>

        <input
          type="text"
          disabled={committing || generatingAi}
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
          placeholder={tr("提交信息", "Commit message")}
          className="rw-input w-full py-1.5 px-2 text-footnote"
        />

        <textarea
          disabled={committing || generatingAi}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={2}
          placeholder={tr("可选：补充详细改动说明...", "Optional: extended description...")}
          className="rw-input w-full py-1 px-2 text-footnote resize-none leading-relaxed"
        />

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={!canCommit}
            title={tr("提交已有暂存内容和本次勾选的工作区文件", "Commit staged changes and selected files")}
            onClick={() => void handleCommit(false)}
            className="rw-btn rw-btn-primary flex-1 justify-center py-1.5 text-footnote"
          >
            <GitCommitHorizontal className="w-3.5 h-3.5" />
            <span>
              {committing
                ? tr("提交中...", "Committing...")
                : amendMode
                  ? tr("修改上次提交", "Amend Commit")
                  : tr(`提交已暂存 (${selection.count})`, `Commit (${selection.count})`)}
            </span>
          </button>

          <button
            type="button"
            disabled={!canCommit}
            onClick={() => void handleCommit(true)}
            className="rw-btn py-1.5 px-2.5 text-footnote"
            title={tr("提交后立即推送到远端分支", "Commit and push to remote")}
          >
            <CloudUpload className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
            <span>{tr("提交并推送", "Commit & Push")}</span>
          </button>
        </div>
      </div>

      {/* RICH RIGHT-CLICK CONTEXT MENU ON CHANGED FILES */}
      {ctxMenu &&
        typeof document !== "undefined" &&
        createPortal(
        <div
          onPointerDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
          className="fixed z-[120] w-[224px] max-h-[min(340px,calc(100vh-16px))] overflow-y-auto rw-scroll rounded-[var(--radius-md)] border p-1.5 space-y-0.5 rw-popover text-footnote"
          style={{
            left: Math.max(8, Math.min(ctxMenu.x, window.innerWidth - 232)),
            top: Math.max(8, Math.min(ctxMenu.y, window.innerHeight - 356)),
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-default)",
            boxShadow: "var(--shadow-popover)",
          }}
        >
          <div
            className="px-2 py-1 border-b mb-1 font-mono-code text-micro text-[var(--text-muted)] truncate"
            style={{ borderColor: "var(--border-subtle)" }}
            title={ctxMenu.file.path}
          >
            {ctxMenu.file.path}
          </div>
          <PathCopyActions path={ctxMenu.file.path} close={() => setCtxMenu(null)} />
          <div className="border-t border-[var(--border-subtle)]" />

          <button
            type="button"
            onClick={() => {
              const { file, isStaged } = ctxMenu;
              setCtxMenu(null);
              onOpenWorkingDiff(file.path, isStaged, repoPath);
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <FileDiff className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />
            <span>{tr("查看差异 (Diff)", "Open Changes (Diff)")}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              const p = ctxMenu.file.path;
              setCtxMenu(null);
              onOpenSourceFile(p, undefined, repoPath);
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <ExternalLink className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
            <span>{tr("打开源文件", "Open File")}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              const p = ctxMenu.file.path;
              setCtxMenu(null);
              onOpenSourceFile(p, { splitRight: true }, repoPath);
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <SplitSquareHorizontal className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
            <span>{tr("在右侧分栏打开源文件", "Open File to the Side")}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              const p = ctxMenu.file.path;
              setCtxMenu(null);
              void riffwaveApi.revealInExplorer(repoPath, p).catch((err) => {
                onNotify(
                  "error",
                  tr("无法打开资源管理器", "Failed to reveal in explorer"),
                  err instanceof Error ? err.message : String(err)
                );
              });
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <FolderOpen className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
            <span>{tr("在资源管理器中显示", "Reveal in Explorer")}</span>
          </button>

          <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />

          <button
            type="button"
            onClick={() => {
              const { file, isStaged } = ctxMenu;
              setCtxMenu(null);
              void handleToggleStage(file.path, isStaged);
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            {ctxMenu.isStaged ? (
              <Minus className="w-3.5 h-3.5 text-[var(--status-warn)]" />
            ) : (
              <Plus className="w-3.5 h-3.5 text-[var(--status-ok)]" />
            )}
            <span>{ctxMenu.isStaged ? tr("移出待提交区 (Unstage)", "Unstage Changes") : tr("加入待提交区 (Stage)", "Stage Changes")}</span>
          </button>

          {!ctxMenu.isStaged && (
            <button
              type="button"
              onClick={() => {
                const p = ctxMenu.file.path;
                setCtxMenu(null);
                setConfirmDiscardPath(p);
              }}
              className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--status-err-soft)] text-[var(--status-err)] flex items-center gap-2 cursor-pointer"
            >
              <Undo2 className="w-3.5 h-3.5" />
              <span>{ctxMenu.file.isUntracked ? tr("永久删除未跟踪文件", "Delete Untracked File") : tr("还原此文件修改", "Discard Changes")}</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              const p = ctxMenu.file.path;
              setCtxMenu(null);
              void handleStashSingleFile(p);
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <Archive className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
            <span>{tr("仅贮藏此文件 (Stash)", "Stash File")}</span>
          </button>

          {onOpenFileHistory && (
            <>
              <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />
              <button
                type="button"
                onClick={() => {
                  const p = ctxMenu.file.path;
                  setCtxMenu(null);
                  onOpenFileHistory(p, "history", repoPath);
                }}
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <History className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
                <span>{tr("查看文件提交历史", "File History")}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const p = ctxMenu.file.path;
                  setCtxMenu(null);
                  onOpenFileHistory(p, "blame", repoPath);
                }}
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <ListTree className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
                <span>{tr("逐行追溯 (Blame)", "Git Blame")}</span>
              </button>
            </>
          )}

          <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />

          <button
            type="button"
            onClick={() => {
              const p = ctxMenu.file.path;
              setCtxMenu(null);
              void handleAddIgnore(p, false);
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <EyeOff className="w-3.5 h-3.5 text-[var(--text-muted)]" />
            <span>{tr("添加到 .gitignore", "Add to .gitignore")}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              const p = ctxMenu.file.path;
              setCtxMenu(null);
              void handleAddIgnore(p, true);
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <EyeOff className="w-3.5 h-3.5 text-[var(--text-muted)]" />
            <span>{tr("添加到本地排除 (exclude)", "Add to Local Exclude")}</span>
          </button>
        </div>,
        document.body
      )}
    </div>
  );
}
