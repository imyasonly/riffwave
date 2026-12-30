import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  ConflictFileDto,
  GeneratedCommitMessage,
  GitFileDiff,
  GitWorktreeEntry,
  GraphCommitNode,
  RebaseTodoItem,
  ReflogEntry,
} from "@/types/riffwave";
import { CheckpointsView } from "./git-pro/CheckpointsView";
import { CommitGraphView, type CommitGraphFilterState } from "./git-pro/CommitGraphView";
import { ConflictSolverView } from "./git-pro/ConflictSolverView";
import { FileHistoryBlameModal } from "./git-pro/FileHistoryBlameModal";
import { GitEmptyState } from "./git-pro/GitEmptyState";
import { GitToolbar, type RemoteActionOptions } from "./git-pro/GitToolbar";
import { InteractiveRebaseView } from "./git-pro/InteractiveRebaseView";
import { RepoSettingsModal } from "./git-pro/RepoSettingsModal";
import { StashShelfView } from "./git-pro/StashShelfView";
import type { DiffDisplayOptions, GitSubView } from "./git-pro/types";
import { WorkingChangesView } from "./git-pro/WorkingChangesView";
import { WorktreesView } from "./git-pro/WorktreesView";

interface GitProWorkspaceProps {
  isVisible?: boolean;
  initialSubView?: GitSubView;
  initialRebaseBase?: string;
  embeddedSubView?: GitSubView;
  hideToolbar?: boolean;
}

const DEFAULT_FILTERS: CommitGraphFilterState = {
  search: "",
  author: "",
  path: "",
  branch: null,
  since: "",
  until: "",
  firstParent: false,
  noMerges: false,
  regexSearch: false,
  caseSensitive: false,
};

export function GitProWorkspace({
  isVisible = true,
  initialSubView,
  initialRebaseBase,
  embeddedSubView,
  hideToolbar = false,
}: GitProWorkspaceProps) {
  const {
    workspacePath: openedWorkspacePath,
    setActiveTab,
    setPendingReview,
    setWorkspacePath,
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
    refreshGitStatus,
    checkpoints,
    refreshCheckpoints,
    createQuickCheckpoint,
    handoffToAi,
    openBottomPanel,
    notify,
  } = useWorkbench();
  const { tr } = useI18n();

  // Target the active repository for all Git operations; keep openedWorkspacePath for git init.
  const workspacePath = activeGitRepoPath || gitStatus?.repoRoot || openedWorkspacePath;

  const [subView, setSubView] = useState<GitSubView>(embeddedSubView ?? initialSubView ?? "changes");

  useEffect(() => {
    if (embeddedSubView) {
      setSubView(embeddedSubView);
    }
  }, [embeddedSubView]);
  const [leftPaneOpen, setLeftPaneOpen] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [remoteBusy, setRemoteBusy] = useState<"fetch" | "pull" | "push" | null>(null);
  const [operationBusy, setOperationBusy] = useState(false);

  // Diff Display Options (`-w`, context lines) shared smoothly
  const [diffOptions, setDiffOptions] = useState<DiffDisplayOptions>({
    ignoreWhitespace: false,
    contextLines: 3,
  });

  // Working Changes state
  const [selectedFile, setSelectedFile] = useState<string>("");
  const [selectedStaged, setSelectedStaged] = useState(false);
  const [fileDiff, setFileDiff] = useState<GitFileDiff | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [diffNonce, setDiffNonce] = useState(0);
  const [draftPrefill, setDraftPrefill] = useState<{ text: string; nonce: number } | null>(null);

  // Commit Graph state
  const [commits, setCommits] = useState<GraphCommitNode[]>([]);
  const [graphHasMore, setGraphHasMore] = useState(false);
  const [loadingGraph, setLoadingGraph] = useState(false);
  const [loadingMoreGraph, setLoadingMoreGraph] = useState(false);
  const [graphFilters, setGraphFilters] = useState<CommitGraphFilterState>(DEFAULT_FILTERS);
  const [selectedCommit, setSelectedCommit] = useState<GraphCommitNode | null>(null);

  // Conflict Solver state
  const [selectedConflictPath, setSelectedConflictPath] = useState<string>("");
  const [conflictFile, setConflictFile] = useState<ConflictFileDto | null>(null);
  const [loadingConflict, setLoadingConflict] = useState(false);

  // Interactive Rebase state
  const [ontoRef, setOntoRef] = useState<string>(initialRebaseBase ?? "HEAD~5");
  const [rebaseItems, setRebaseItems] = useState<RebaseTodoItem[]>([]);
  const [loadingRebase, setLoadingRebase] = useState(false);

  // Worktrees & Reflog state
  const [worktrees, setWorktrees] = useState<GitWorktreeEntry[]>([]);
  const [loadingWorktrees, setLoadingWorktrees] = useState(false);
  const [reflogEntries, setReflogEntries] = useState<ReflogEntry[]>([]);
  const [loadingReflog, setLoadingReflog] = useState(false);

  // Modals
  const [historyModal, setHistoryModal] = useState<{
    open: boolean;
    filePath: string;
    tab: "history" | "blame";
  }>({ open: false, filePath: "", tab: "history" });
  const [settingsModal, setSettingsModal] = useState<{
    open: boolean;
    tab: "remotes" | "config" | "cleanup" | "patch";
  }>({ open: false, tab: "remotes" });

  const graphReqRef = useRef(0);
  const worktreesReqRef = useRef(0);
  const reflogReqRef = useRef(0);

  useEffect(() => {
    graphReqRef.current += 1;
    worktreesReqRef.current += 1;
    reflogReqRef.current += 1;
    setSelectedFile("");
    setSelectedStaged(false);
    setFileDiff(null);
    setCommits([]);
    setSelectedCommit(null);
    setGraphFilters(DEFAULT_FILTERS);
    setSelectedConflictPath("");
    setConflictFile(null);
    setRebaseItems([]);
    setWorktrees([]);
    setReflogEntries([]);
    setHistoryModal({ open: false, filePath: "", tab: "history" });
    setSettingsModal({ open: false, tab: "remotes" });
  }, [workspacePath]);

  const conflictedFiles = useMemo(
    () => (gitStatus?.files ?? []).filter((f) => f.isConflicted),
    [gitStatus?.files]
  );

  // Keep Working Changes file selection valid
  useEffect(() => {
    if (!gitStatus || gitStatus.files.length === 0) {
      setSelectedFile("");
      setFileDiff(null);
      return;
    }
    const match = gitStatus.files.find((f) => f.path === selectedFile);
    if (match) {
      const hasStaged = Boolean(match.stagedStatus);
      const hasUnstaged = Boolean(match.unstagedStatus) || match.isUntracked;
      if (selectedStaged && !hasStaged && hasUnstaged) setSelectedStaged(false);
      else if (!selectedStaged && !hasUnstaged && hasStaged) setSelectedStaged(true);
      return;
    }
    const firstNormal = gitStatus.files.find((f) => !f.isConflicted) ?? gitStatus.files[0];
    if (firstNormal) {
      setSelectedFile(firstNormal.path);
      setSelectedStaged(Boolean(firstNormal.stagedStatus && !firstNormal.unstagedStatus));
    }
  }, [gitStatus, selectedFile, selectedStaged]);

  // Load real Working Changes Diff with options
  useEffect(() => {
    if (subView !== "changes" || !selectedFile || !gitStatus || !workspacePath.trim()) return;
    let cancelled = false;
    setLoadingDiff(true);
    riffwaveApi
      .gitFileDiff(workspacePath, selectedFile, selectedStaged, diffOptions)
      .then((diff) => {
        if (!cancelled) setFileDiff(diff);
      })
      .catch((err) => {
        if (!cancelled) {
          setFileDiff(null);
          notify("warn", tr("读取文件 Diff 失败", "Failed to load file diff"), err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingDiff(false);
      });
    return () => {
      cancelled = true;
    };
  }, [diffNonce, diffOptions, gitStatus, notify, selectedFile, selectedStaged, subView, tr, workspacePath]);

  // Load Commit Graph Page
  const loadGraph = useCallback(
    async (append = false) => {
      if (!gitStatus || !workspacePath.trim()) {
        setCommits([]);
        setGraphHasMore(false);
        return;
      }
      const seq = ++graphReqRef.current;
      if (append) setLoadingMoreGraph(true);
      else setLoadingGraph(true);
      try {
        const skip = append ? commits.length : 0;
        const page = await riffwaveApi.gitCommitGraphPage(workspacePath, {
          limit: 100,
          skip,
          search: graphFilters.search.trim() || undefined,
          author: graphFilters.author.trim() || undefined,
          path: graphFilters.path.trim() || undefined,
          branch: graphFilters.branch || undefined,
          allRefs: !graphFilters.branch,
          since: graphFilters.since.trim() || undefined,
          until: graphFilters.until.trim() || undefined,
          firstParent: graphFilters.firstParent,
          noMerges: graphFilters.noMerges,
          regexSearch: graphFilters.regexSearch,
          caseSensitive: graphFilters.caseSensitive,
        });
        if (seq !== graphReqRef.current) return;
        setGraphHasMore(page.hasMore);
        if (append) {
          setCommits((prev) => {
            const seen = new Set(prev.map((c) => c.oid));
            const merged = [...prev];
            for (const c of page.commits) {
              if (!seen.has(c.oid)) merged.push(c);
            }
            return merged;
          });
        } else {
          setCommits(page.commits);
          setSelectedCommit((prev) => {
            if (prev) {
              const found = page.commits.find((c) => c.oid === prev.oid);
              if (found) return found;
            }
            return page.commits[0] ?? null;
          });
        }
      } catch (err) {
        if (seq !== graphReqRef.current) return;
        if (!append) setCommits([]);
        notify("warn", tr("加载提交图谱失败", "Failed to load commit graph"), err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === graphReqRef.current) {
          setLoadingGraph(false);
          setLoadingMoreGraph(false);
        }
      }
    },
    [commits.length, gitStatus, graphFilters, notify, tr, workspacePath]
  );

  const loadGraphResetRef = useRef(loadGraph);
  loadGraphResetRef.current = loadGraph;

  useEffect(() => {
    if (subView !== "graph" || !gitStatus) return;
    const timer = window.setTimeout(() => {
      void loadGraphResetRef.current(false);
    }, 140);
    return () => window.clearTimeout(timer);
  }, [
    workspacePath,
    gitStatus?.repoRoot,
    gitStatus?.ahead,
    gitStatus?.behind,
    gitStatus?.branch,
    graphFilters,
    subView,
  ]);

  // Load Worktrees when repo connects or switching to Worktrees view
  const loadWorktrees = useCallback(async () => {
    if (!workspacePath.trim() || !gitStatus) return;
    const seq = ++worktreesReqRef.current;
    setLoadingWorktrees(true);
    try {
      const list = await riffwaveApi.gitListWorktrees(workspacePath);
      if (seq === worktreesReqRef.current) setWorktrees(list);
    } catch {
      if (seq === worktreesReqRef.current) setWorktrees([]);
    } finally {
      if (seq === worktreesReqRef.current) setLoadingWorktrees(false);
    }
  }, [gitStatus, workspacePath]);

  useEffect(() => {
    if (!gitStatus) return;
    if (subView === "worktrees" || worktrees.length === 0) {
      void loadWorktrees();
    }
  }, [gitStatus?.repoRoot, loadWorktrees, subView]);

  // Conflicts
  useEffect(() => {
    if (conflictedFiles.length === 0) {
      setSelectedConflictPath("");
      setConflictFile(null);
      return;
    }
    if (!conflictedFiles.some((f) => f.path === selectedConflictPath)) {
      setSelectedConflictPath(conflictedFiles[0].path);
    }
  }, [conflictedFiles, selectedConflictPath]);

  const conflictRequest = useRef(0);
  const loadConflict = useCallback(
    async (filePath: string) => {
      const request = ++conflictRequest.current;
      if (!filePath || !workspacePath.trim()) {
        setConflictFile(null);
        return;
      }
      setLoadingConflict(true);
      try {
        const cf = await riffwaveApi.gitGetConflict(workspacePath, filePath);
        if (request === conflictRequest.current) setConflictFile(cf);
      } catch (err) {
        if (request !== conflictRequest.current) return;
        setConflictFile(null);
        notify("error", tr("加载三方冲突失败", "Failed to load 3-way conflict"), err instanceof Error ? err.message : String(err));
      } finally {
        if (request === conflictRequest.current) setLoadingConflict(false);
      }
    },
    [notify, tr, workspacePath]
  );

  useEffect(() => {
    if (subView !== "conflicts" || !selectedConflictPath || !gitStatus) return;
    void loadConflict(selectedConflictPath);
    return () => { conflictRequest.current++; };
  }, [gitStatus, loadConflict, selectedConflictPath, subView]);

  const planRequest = useRef(0);
  const originalQueue = useRef<string[]>([]);
  const ontoRefLatest = useRef(ontoRef);
  ontoRefLatest.current = ontoRef;
  const rebaseLoadedForRef = useRef<string | null>(null);

  const loadRebasePlan = useCallback(
    async (explicitRef?: string) => {
      const generation = ++planRequest.current;
      if (!gitStatus || !workspacePath.trim()) {
        setRebaseItems([]);
        return;
      }
      const target = (explicitRef ?? ontoRefLatest.current).trim();
      if (!target) {
        setRebaseItems([]);
        return;
      }
      setLoadingRebase(true);
      try {
        const items = await riffwaveApi.gitRebasePlan(workspacePath, target);
        if (generation !== planRequest.current) return;
        originalQueue.current = items.map((item) => item.oid);
        setRebaseItems(items);
        rebaseLoadedForRef.current = `${workspacePath}::${target}`;
      } catch (err) {
        if (generation !== planRequest.current) return;
        setRebaseItems([]);
        notify("warn", tr("加载 Rebase 计划失败", "Failed to load rebase plan"), err instanceof Error ? err.message : String(err));
      } finally {
        if (generation === planRequest.current) setLoadingRebase(false);
      }
    },
    [gitStatus, notify, tr, workspacePath]
  );

  const hasOntoRef = ontoRef.trim().length > 0;
  useEffect(() => {
    if (subView !== "rebase" || !gitStatus) {
      rebaseLoadedForRef.current = null;
      return;
    }
    if (!hasOntoRef) return;
    const target = ontoRefLatest.current.trim();
    const key = `${workspacePath}::${target}`;
    if (rebaseLoadedForRef.current === key) return;
    void loadRebasePlan(target);
  }, [gitStatus, hasOntoRef, loadRebasePlan, subView, workspacePath]);

  const loadReflog = useCallback(async () => {
    if (!workspacePath.trim()) return;
    const seq = ++reflogReqRef.current;
    setLoadingReflog(true);
    try {
      const list = await riffwaveApi.gitListReflog(workspacePath, 80);
      if (seq === reflogReqRef.current) setReflogEntries(list);
    } catch {
      if (seq === reflogReqRef.current) setReflogEntries([]);
    } finally {
      if (seq === reflogReqRef.current) setLoadingReflog(false);
    }
  }, [workspacePath]);

  const refreshAfterMutation = useCallback(async () => {
    await refreshGitStatus();
    setDiffNonce((n) => n + 1);
    if (subView === "graph") await loadGraphResetRef.current(false);
    else if (subView === "worktrees") await loadWorktrees();
    else if (subView === "checkpoints") await Promise.all([refreshCheckpoints(), loadReflog()]);
  }, [loadReflog, loadWorktrees, refreshCheckpoints, refreshGitStatus, subView]);

  const handleAfterFileSaved = useCallback(
    async (savedPath: string) => {
      await refreshGitStatus();
      setDiffNonce((n) => n + 1);
      window.dispatchEvent(
        new CustomEvent("riffwave:file-saved", {
          detail: {
            workspacePath: gitStatus?.repoRoot || workspacePath,
            path: savedPath,
          },
        })
      );
    },
    [gitStatus?.repoRoot, refreshGitStatus, workspacePath]
  );

  const handleRefreshAll = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([refreshGitStatus(), refreshCheckpoints()]);
      setDiffNonce((n) => n + 1);
      if (subView === "graph") await loadGraphResetRef.current(false);
      else if (subView === "conflicts" && selectedConflictPath) await loadConflict(selectedConflictPath);
      else if (subView === "rebase" && ontoRef) await loadRebasePlan(ontoRef);
      else if (subView === "worktrees") await loadWorktrees();
      else if (subView === "checkpoints") await loadReflog();
    } finally {
      setRefreshing(false);
    }
  }, [
    loadConflict,
    loadRebasePlan,
    loadReflog,
    loadWorktrees,
    ontoRef,
    refreshCheckpoints,
    refreshGitStatus,
    selectedConflictPath,
    subView,
  ]);

  /* ==================== Handlers ==================== */

  const handleInitRepo = async () => {
    try {
      await riffwaveApi.gitInitRepo(openedWorkspacePath, "main");
      await handleRefreshAll();
      notify("success", tr("已初始化 Git 仓库", "Git repository initialized"), openedWorkspacePath);
    } catch (err) {
      notify("error", tr("初始化 Git 仓库失败", "Failed to initialize Git repository"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleCheckoutBranch = async (branchName: string, createNew: boolean) => {
    try {
      await riffwaveApi.gitCheckoutBranch(workspacePath, branchName, createNew);
      await refreshAfterMutation();
      notify(
        "success",
        createNew ? tr("已创建并切换分支", "Created and switched to branch") : tr("已切换分支", "Switched to branch"),
        branchName
      );
    } catch (err) {
      notify(
        "error",
        createNew ? tr("创建分支失败", "Failed to create branch") : tr("切换分支失败", "Failed to switch branch"),
        err instanceof Error ? err.message : String(err)
      );
    }
  };

  const handleCreateBranchAt = async (branchName: string, startPoint: string, checkout: boolean) => {
    try {
      await riffwaveApi.gitCreateBranch(workspacePath, branchName, startPoint, checkout);
      await refreshAfterMutation();
      notify(
        "success",
        checkout ? tr("已创建并检出分支", "Created and checked out branch") : tr("已创建分支", "Branch created"),
        branchName
      );
    } catch (err) {
      notify("error", tr("创建分支失败", "Failed to create branch"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleCheckoutDetached = async (target: string) => {
    try {
      await riffwaveApi.gitCheckoutDetached(workspacePath, target);
      await refreshAfterMutation();
      notify("info", tr("已以游离 HEAD 检出版本", "Checked out detached HEAD"), target.slice(0, 12));
    } catch (err) {
      notify("error", tr("检出版本失败", "Checkout failed"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleCheckoutRemoteBranch = async (remoteBranch: string) => {
    try {
      await riffwaveApi.gitCheckoutRemoteBranch(workspacePath, remoteBranch);
      await refreshAfterMutation();
      notify("success", tr("已检出远程追踪分支", "Checked out remote tracking branch"), remoteBranch);
    } catch (err) {
      notify("error", tr("检出远程分支失败", "Failed to checkout remote branch"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteBranch = async (branchName: string, force: boolean) => {
    try {
      await riffwaveApi.gitDeleteBranch(workspacePath, branchName, force);
      if (graphFilters.branch === branchName) {
        setGraphFilters((f) => ({ ...f, branch: null }));
      }
      await refreshAfterMutation();
      notify("warn", tr("已删除本地分支", "Deleted local branch"), branchName);
    } catch (err) {
      notify("error", tr("删除分支失败", "Failed to delete branch"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteRemoteBranch = async (remote: string, branch: string) => {
    try {
      const msg = await riffwaveApi.gitDeleteRemoteBranch(workspacePath, remote, branch);
      await refreshAfterMutation();
      notify("warn", tr(`已删除远程分支 ${remote}/${branch}`, `Deleted remote branch ${remote}/${branch}`), msg);
    } catch (err) {
      notify("error", tr("删除远程分支失败", "Failed to delete remote branch"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleRenameBranch = async (oldName: string, newName: string) => {
    try {
      await riffwaveApi.gitRenameBranch(workspacePath, oldName, newName);
      if (graphFilters.branch === oldName) {
        setGraphFilters((f) => ({ ...f, branch: newName }));
      }
      await refreshAfterMutation();
      notify("success", tr("已重命名分支", "Branch renamed"), `${oldName} → ${newName}`);
    } catch (err) {
      notify("error", tr("重命名分支失败", "Failed to rename branch"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleMergeBranch = async (branchName: string) => {
    try {
      const res = await riffwaveApi.gitMergeBranch(workspacePath, branchName);
      await refreshAfterMutation();
      if (res.status === "conflicted") {
        notify(
          "warn",
          tr(
            `合并 ${branchName} 存在 ${res.conflictedFiles.length} 个冲突`,
            `Merging ${branchName} produced ${res.conflictedFiles.length} ${res.conflictedFiles.length === 1 ? "conflict" : "conflicts"}`
          ),
          tr("请前往 3-Way 冲突面板解决", "Resolve in the 3-Way Conflicts view")
        );
        setSubView("conflicts");
      } else {
        notify("success", tr(`已合并分支 ${branchName}`, `Merged branch ${branchName}`), res.message || tr("合并完成", "Merge completed"));
      }
    } catch (err) {
      notify("error", tr("合并分支失败", "Merge failed"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleRebaseOntoBranch = async (upstreamRef: string) => {
    try {
      await createQuickCheckpoint(tr(`Rebase onto ${upstreamRef} 前自动存档`, `Auto checkpoint before rebase onto ${upstreamRef}`));
      const res = await riffwaveApi.gitRebaseOntoBranch(workspacePath, upstreamRef);
      await refreshAfterMutation();
      if (res.status === "conflicted") {
        notify(
          "warn",
          tr(`变基到 ${upstreamRef} 时出现冲突`, `Conflicts occurred while rebasing onto ${upstreamRef}`),
          tr("解决后点击顶部「继续 Continue」", "Resolve conflicts, then click Continue at the top")
        );
        setSubView("conflicts");
      } else {
        notify(
          "success",
          tr(`已将当前分支变基至 ${upstreamRef}`, `Rebased current branch onto ${upstreamRef}`),
          res.message || tr("变基完成", "Rebase completed")
        );
      }
    } catch (err) {
      notify("error", tr("变基失败", "Rebase failed"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleCherryPick = async (oid: string) => {
    try {
      const res = await riffwaveApi.gitCherryPick(workspacePath, oid);
      await refreshAfterMutation();
      if (res.status === "conflicted") {
        notify(
          "warn",
          tr(`Cherry-Pick ${oid.slice(0, 7)} 发生冲突`, `Cherry-pick ${oid.slice(0, 7)} hit conflicts`),
          tr("解决冲突后点击顶部「继续 Continue」", "Resolve conflicts, then click Continue at the top")
        );
        setSubView("conflicts");
      } else {
        notify("success", tr("Cherry-Pick 成功", "Cherry-pick succeeded"), oid.slice(0, 7));
      }
    } catch (err) {
      notify("error", tr("Cherry-Pick 失败", "Cherry-pick failed"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleRevertCommit = async (oid: string) => {
    try {
      const res = await riffwaveApi.gitRevertCommit(workspacePath, oid);
      await refreshAfterMutation();
      if (res.status === "conflicted") {
        notify(
          "warn",
          tr(`Revert ${oid.slice(0, 7)} 发生冲突`, `Revert ${oid.slice(0, 7)} hit conflicts`),
          tr("解决冲突后点击顶部「继续 Continue」", "Resolve conflicts, then click Continue at the top")
        );
        setSubView("conflicts");
      } else {
        notify("success", tr("Revert 提交成功", "Commit reverted"), oid.slice(0, 7));
      }
    } catch (err) {
      notify("error", tr("Revert 失败", "Revert failed"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleResetTo = async (target: string, mode: "soft" | "mixed" | "hard") => {
    try {
      if (mode === "hard") {
        await createQuickCheckpoint(tr(`Hard Reset (${target.slice(0, 7)}) 前自动存档`, `Auto checkpoint before hard reset (${target.slice(0, 7)})`));
      }
      await riffwaveApi.gitResetTo(workspacePath, target, mode);
      await refreshAfterMutation();
      notify("success", tr(`Reset --${mode} 完成`, `Reset --${mode} completed`), target.slice(0, 12));
    } catch (err) {
      notify("error", tr(`Reset --${mode} 失败`, `Reset --${mode} failed`), err instanceof Error ? err.message : String(err));
    }
  };

  const handleUncommitHead = async () => {
    try {
      const prevMsg = await riffwaveApi.gitUncommitHead(workspacePath);
      await refreshAfterMutation();
      setDraftPrefill({ text: prevMsg, nonce: Date.now() });
      setSubView("changes");
      notify(
        "success",
        tr("已撤回最近提交 (Uncommit)", "Uncommitted latest commit"),
        tr("改动已保留在暂存区，原提交说明已自动回填", "Changes kept staged and original commit message restored")
      );
    } catch (err) {
      notify("error", tr("Uncommit 失败", "Uncommit failed"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleRewordCommit = async (oid: string, newMessage: string) => {
    try {
      await createQuickCheckpoint(tr(`Reword (${oid.slice(0, 7)}) 前自动存档`, `Auto checkpoint before reword (${oid.slice(0, 7)})`));
      const res = await riffwaveApi.gitRewordCommit(workspacePath, oid, newMessage);
      await refreshAfterMutation();
      if (res.status === "conflicted") {
        notify(
          "warn",
          tr("Reword 过程中出现冲突", "Conflicts occurred during reword"),
          tr("请解决冲突后点击顶部「继续 Continue」", "Resolve conflicts, then click Continue at the top")
        );
        setSubView("conflicts");
      } else {
        notify("success", tr("已改写提交说明 (Reword)", "Commit message updated"), oid.slice(0, 7));
      }
    } catch (err) {
      notify("error", tr("Reword 失败", "Reword failed"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleDropCommits = async (oids: string[]) => {
    try {
      await createQuickCheckpoint(tr(`Drop ${oids.length} commits 前自动存档`, `Auto checkpoint before dropping ${oids.length} commits`));
      const res = await riffwaveApi.gitDropCommits(workspacePath, oids);
      await refreshAfterMutation();
      if (res.status === "conflicted") {
        notify(
          "warn",
          tr("丢弃提交过程中发生冲突", "Conflicts occurred while dropping commits"),
          tr("解决冲突后点击顶部「继续 Continue」", "Resolve conflicts, then click Continue at the top")
        );
        setSubView("conflicts");
      } else {
        notify("success", tr(`已丢弃 ${oids.length} 条提交`, `Dropped ${oids.length} ${oids.length === 1 ? "commit" : "commits"}`));
      }
    } catch (err) {
      notify("error", tr("Drop 提交失败", "Failed to drop commits"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleSquashCommits = async (oids: string[], combinedMessage: string) => {
    try {
      await createQuickCheckpoint(tr(`Squash ${oids.length} commits 前自动存档`, `Auto checkpoint before squashing ${oids.length} commits`));
      const res = await riffwaveApi.gitSquashCommits(workspacePath, oids, combinedMessage);
      await refreshAfterMutation();
      if (res.status === "conflicted") {
        notify(
          "warn",
          tr("Squash 合并时发生冲突", "Conflicts occurred while squashing"),
          tr("解决冲突后点击顶部「继续 Continue」", "Resolve conflicts, then click Continue at the top")
        );
        setSubView("conflicts");
      } else {
        notify("success", tr(`已将 ${oids.length} 条提交合并为 1 条`, `Squashed ${oids.length} commits into 1`));
      }
    } catch (err) {
      notify("error", tr("Squash 失败", "Squash failed"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleCommitFixup = async (targetOid: string, squashMode: boolean) => {
    try {
      const res = await riffwaveApi.gitCommitFixup(workspacePath, targetOid, squashMode);
      await refreshAfterMutation();
      notify("success", squashMode ? tr("已创建 squash! 提交", "Created squash! commit") : tr("已创建 fixup! 提交", "Created fixup! commit"), res);
    } catch (err) {
      notify("error", tr("创建 Fixup 提交失败（请确保暂存区有更改）", "Failed to create fixup commit (ensure changes are staged)"), err instanceof Error ? err.message : String(err));
    }
  };

  const handlePushUpToCommit = async (oid: string) => {
    setRemoteBusy("push");
    try {
      const msg = await riffwaveApi.gitPushUpToCommit(workspacePath, oid);
      await refreshAfterMutation();
      notify("success", tr(`已推送至提交 ${oid.slice(0, 7)}`, `Pushed up to commit ${oid.slice(0, 7)}`), msg);
    } catch (err) {
      notify("error", tr("推送至指定提交失败", "Failed to push up to commit"), err instanceof Error ? err.message : String(err));
    } finally {
      setRemoteBusy(null);
    }
  };

  const handleExportCommitPatch = async (oid: string) => {
    try {
      const patch = await riffwaveApi.gitExportCommitPatch(workspacePath, oid);
      if (!patch.trim()) {
        notify("info", tr("该提交无补丁文本", "No patch content for this commit"));
        return;
      }
      await navigator.clipboard.writeText(patch);
      notify(
        "success",
        tr("已复制提交补丁 (.patch) 到剪贴板", "Copied commit patch (.patch) to clipboard"),
        tr(`${oid.slice(0, 7)} (${patch.length} 字符)`, `${oid.slice(0, 7)} (${patch.length} chars)`)
      );
    } catch (err) {
      notify("error", tr("导出提交补丁失败", "Failed to export commit patch"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleExportWorkingPatch = async (staged: boolean) => {
    try {
      const patch = await riffwaveApi.gitExportWorkingPatch(workspacePath, staged);
      if (!patch.trim()) {
        notify(
          "info",
          staged
            ? tr("暂存区暂无可导出的文本补丁", "No staged text patch to export")
            : tr("工作区暂无可导出的文本补丁", "No unstaged text patch to export")
        );
        return;
      }
      await navigator.clipboard.writeText(patch);
      notify("success", tr("已复制统一补丁 (.patch) 到剪贴板", "Copied unified patch (.patch) to clipboard"), tr(`${patch.length} 字符`, `${patch.length} chars`));
    } catch (err) {
      notify("error", tr("导出补丁失败", "Failed to export patch"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleContinueOperation = async () => {
    setOperationBusy(true);
    try {
      const res = await riffwaveApi.gitContinueOperation(workspacePath);
      await refreshAfterMutation();
      if (res.status === "conflicted") {
        notify(
          "warn",
          tr("仍有后续冲突需要处理", "More conflicts remaining"),
          tr(`${res.conflictedFiles.length} 个文件`, `${res.conflictedFiles.length} ${res.conflictedFiles.length === 1 ? "file" : "files"}`)
        );
        setSubView("conflicts");
      } else {
        notify("success", tr("操作已继续并完成", "Operation continued and completed"), res.message || tr("工作区已恢复正常状态", "Working tree is clean"));
      }
    } catch (err) {
      notify("error", tr("继续操作失败", "Failed to continue operation"), err instanceof Error ? err.message : String(err));
    } finally {
      setOperationBusy(false);
    }
  };

  const handleAbortOperation = async () => {
    setOperationBusy(true);
    try {
      const msg = await riffwaveApi.gitAbortOperation(workspacePath);
      await refreshAfterMutation();
      notify("info", tr("已中止进行中的操作", "Aborted in-progress operation"), msg);
    } catch (err) {
      notify("error", tr("中止操作失败", "Failed to abort operation"), err instanceof Error ? err.message : String(err));
    } finally {
      setOperationBusy(false);
    }
  };

  const handleRebaseSkip = async () => {
    setOperationBusy(true);
    try {
      const res = await riffwaveApi.gitRebaseSkip(workspacePath);
      await refreshAfterMutation();
      if (res.status === "conflicted") notify("warn", tr("已跳过当前提交，下一条存在冲突", "Skipped commit; next commit has conflicts"));
      else notify("success", tr("已跳过并完成 Rebase", "Skipped commit and finished rebase"));
    } catch (err) {
      notify("error", tr("跳过提交失败", "Failed to skip commit"), err instanceof Error ? err.message : String(err));
    } finally {
      setOperationBusy(false);
    }
  };

  const handleCreateTag = async (name: string, target: string, message?: string) => {
    try {
      await riffwaveApi.gitCreateTag(workspacePath, name, target, message);
      await refreshAfterMutation();
      notify("success", tr("已创建标签 Tag", "Tag created"), name);
    } catch (err) {
      notify("error", tr("创建标签失败", "Failed to create tag"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteTag = async (name: string) => {
    try {
      await riffwaveApi.gitDeleteTag(workspacePath, name);
      if (graphFilters.branch === name) setGraphFilters((f) => ({ ...f, branch: null }));
      await refreshAfterMutation();
      notify("warn", tr("已删除本地标签", "Deleted local tag"), name);
    } catch (err) {
      notify("error", tr("删除标签失败", "Failed to delete tag"), err instanceof Error ? err.message : String(err));
    }
  };

  const handlePushTag = async (tagName?: string) => {
    setRemoteBusy("push");
    try {
      const msg = await riffwaveApi.gitPushTag(workspacePath, null, tagName ?? null);
      notify("success", tagName ? tr(`已推送标签 ${tagName}`, `Pushed tag ${tagName}`) : tr("已推送全部标签", "Pushed all tags"), msg);
    } catch (err) {
      notify("error", tr("推送标签失败", "Failed to push tags"), err instanceof Error ? err.message : String(err));
    } finally {
      setRemoteBusy(null);
    }
  };

  const handleRemoteAction = async (opts: RemoteActionOptions) => {
    setRemoteBusy(opts.action);
    try {
      const msg = await riffwaveApi.gitRemoteActionV2(workspacePath, opts);
      await refreshAfterMutation();
      notify("success", tr(`Git ${opts.action.toUpperCase()} 完成`, `Git ${opts.action.toUpperCase()} completed`), msg, {
        action: { label: tr("查看日志", "View log"), run: () => openBottomPanel("git-console") },
      });
    } catch (err) {
      notify("error", tr(`Git ${opts.action.toUpperCase()} 失败`, `Git ${opts.action.toUpperCase()} failed`), err instanceof Error ? err.message : String(err), {
        action: { label: tr("查看日志", "View log"), run: () => openBottomPanel("git-console") },
      });
    } finally {
      setRemoteBusy(null);
    }
  };

  /* ==================== Working Changes & Stash & Worktrees ==================== */

  const handleStageFile = async (path: string) => {
    try {
      await riffwaveApi.gitStageFile(workspacePath, path);
      await refreshGitStatus();
      setDiffNonce((n) => n + 1);
    } catch (err) {
      notify("error", tr("暂存失败", "Stage failed"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleUnstageFile = async (path: string) => {
    try {
      await riffwaveApi.gitUnstageFile(workspacePath, path);
      await refreshGitStatus();
      setDiffNonce((n) => n + 1);
    } catch (err) {
      notify("error", tr("取消暂存失败", "Unstage failed"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleStageAll = async () => {
    try {
      await riffwaveApi.gitStageAll(workspacePath);
      await refreshGitStatus();
      setDiffNonce((n) => n + 1);
      notify("success", tr("已暂存全部更改", "Staged all changes"));
    } catch (err) {
      notify("error", tr("全部暂存失败", "Failed to stage all"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleUnstageAll = async () => {
    try {
      await riffwaveApi.gitUnstageAll(workspacePath);
      await refreshGitStatus();
      setDiffNonce((n) => n + 1);
      notify("info", tr("已全部取消暂存", "Unstaged all changes"));
    } catch (err) {
      notify("error", tr("全部取消暂存失败", "Failed to unstage all"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleDiscardFile = async (path: string) => {
    try {
      await riffwaveApi.gitDiscardFile(workspacePath, path);
      await refreshGitStatus();
      setDiffNonce((n) => n + 1);
      notify("warn", tr("已丢弃工作区修改", "Discarded working changes"), path);
    } catch (err) {
      notify("error", tr("丢弃修改失败", "Failed to discard changes"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleStashFiles = async (paths: string[]) => {
    try {
      await riffwaveApi.gitStashPushPaths(workspacePath, paths, `stash ${paths.join(", ")}`, true);
      await refreshAfterMutation();
      notify("success", tr(`已贮藏 ${paths.length} 个选中文件`, `Stashed ${paths.length} selected ${paths.length === 1 ? "file" : "files"}`));
    } catch (err) {
      notify("error", tr("贮藏文件失败", "Failed to stash files"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleAddIgnoreRule = async (pattern: string, localExclude: boolean) => {
    try {
      const msg = await riffwaveApi.gitAddIgnoreRule(workspacePath, pattern, localExclude);
      await refreshGitStatus();
      notify("success", msg);
    } catch (err) {
      notify("error", tr("添加忽略规则失败", "Failed to add ignore rule"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleAcceptConflictSide = async (filePath: string, theirs: boolean) => {
    try {
      await riffwaveApi.gitAcceptConflictSide(workspacePath, filePath, theirs);
      await refreshGitStatus();
      setDiffNonce((n) => n + 1);
      notify(
        "success",
        theirs ? tr("已采用 Theirs 并标记解决", "Accepted Theirs and marked resolved") : tr("已采用 Ours 并标记解决", "Accepted Ours and marked resolved"),
        filePath
      );
    } catch (err) {
      notify("error", tr("冲突快速处理失败", "Failed to resolve conflict"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleStageHunk = async (filePath: string, hunkIndex: number, currentlyStaged: boolean) => {
    try {
      await riffwaveApi.gitStageHunk(workspacePath, filePath, hunkIndex, currentlyStaged, diffOptions);
      await refreshGitStatus();
      setDiffNonce((n) => n + 1);
      notify("success", currentlyStaged ? tr("已移出待提交区", "Unstaged hunk") : tr("已加入待提交区", "Staged hunk"), `${filePath} #${hunkIndex + 1}`);
    } catch (err) {
      notify("error", tr("区块暂存操作失败", "Failed to update hunk"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleStageLines = async (
    filePath: string,
    hunkIndex: number,
    lineIndices: number[],
    currentlyStaged: boolean
  ) => {
    try {
      await riffwaveApi.gitStageLines(
        workspacePath,
        filePath,
        hunkIndex,
        lineIndices,
        currentlyStaged,
        diffOptions
      );
      await refreshGitStatus();
      setDiffNonce((n) => n + 1);
      notify(
        "success",
        currentlyStaged
          ? tr(`已移出 ${lineIndices.length} 行`, `Unstaged ${lineIndices.length} ${lineIndices.length === 1 ? "line" : "lines"}`)
          : tr(`已加入待提交 ${lineIndices.length} 行`, `Staged ${lineIndices.length} ${lineIndices.length === 1 ? "line" : "lines"}`),
        filePath
      );
    } catch (err) {
      notify("error", tr("行级暂存失败", "Line staging failed"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleDiscardHunk = async (filePath: string, hunkIndex: number) => {
    try {
      await riffwaveApi.gitDiscardHunk(workspacePath, filePath, hunkIndex, diffOptions);
      await refreshGitStatus();
      setDiffNonce((n) => n + 1);
      notify("warn", tr("已还原此差异块修改", "Reverted hunk changes"), `${filePath} #${hunkIndex + 1}`);
    } catch (err) {
      notify("error", tr("还原差异块失败", "Failed to revert hunk"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleDiscardBlock = async (filePath: string, hunkIndex: number, lineIndices: number[]) => {
    try {
      await riffwaveApi.gitDiscardLines(workspacePath, filePath, hunkIndex, lineIndices, diffOptions);
      await refreshGitStatus();
      setDiffNonce((n) => n + 1);
      notify(
        "warn",
        tr("已用旧版本替换右侧改动块", "Reverted selected block to base version"),
        tr(`${filePath}（${lineIndices.length} 行）`, `${filePath} (${lineIndices.length} ${lineIndices.length === 1 ? "line" : "lines"})`)
      );
    } catch (err) {
      notify("error", tr("替换差异块失败", "Failed to revert block"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleCommit = async (message: string, amend: boolean, andPush = false): Promise<boolean> => {
    try {
      const res = await riffwaveApi.gitCommit(workspacePath, message, amend);
      await refreshAfterMutation();
      notify("success", amend ? tr("Amend 追加提交成功", "Commit amended") : tr("提交成功", "Committed"), res);
      if (andPush) {
        await handleRemoteAction({ action: "push", setUpstream: !gitStatus?.upstream });
      }
      return true;
    } catch (err) {
      notify("error", tr("提交失败", "Commit failed"), err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  const handleCommitChangelist = async (changelistId: string, message: string): Promise<boolean> => {
    try {
      const res = await riffwaveApi.gitCommitChangelist(workspacePath, changelistId, message);
      await refreshAfterMutation();
      notify("success", tr("变更集提交成功", "Changelist committed"), res);
      return true;
    } catch (err) {
      notify("error", tr("提交变更集失败", "Failed to commit changelist"), err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  const handleCreateChangelist = async (title: string) => {
    try {
      await riffwaveApi.gitCreateChangelist(workspacePath, title);
      await refreshGitStatus();
      notify("success", tr("已创建变更集", "Changelist created"), title);
    } catch (err) {
      notify("error", tr("创建变更集失败", "Failed to create changelist"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteChangelist = async (id: string) => {
    try {
      await riffwaveApi.gitDeleteChangelist(workspacePath, id);
      await refreshGitStatus();
      notify("info", tr("已删除变更集（文件已归并至默认变更集）", "Changelist deleted (files moved to default)"));
    } catch (err) {
      notify("error", tr("删除变更集失败", "Failed to delete changelist"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleMoveFileToChangelist = async (filePath: string, targetId: string) => {
    try {
      await riffwaveApi.gitMoveFileChangelist(workspacePath, filePath, targetId);
      await refreshGitStatus();
    } catch (err) {
      notify("error", tr("移动文件失败", "Failed to move file"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleGenerateCommitMessage = async (): Promise<GeneratedCommitMessage | null> => {
    try {
      const res = await riffwaveApi.gitGenerateCommitMessage(workspacePath);
      notify(
        "success",
        res.source === "ai"
          ? tr(`AI 已生成提交说明 (${res.model ?? "LLM"})`, `AI generated commit message (${res.model ?? "LLM"})`)
          : tr("已根据 Diff 摘要生成提交说明", "Generated commit message from diff summary")
      );
      return res;
    } catch (err) {
      notify("warn", tr("生成提交说明失败", "Failed to generate commit message"), err instanceof Error ? err.message : String(err));
      return null;
    }
  };

  const handleStashPush = async (message: string, includeUntracked: boolean) => {
    try {
      await riffwaveApi.gitStashPush(workspacePath, message || null, includeUntracked);
      await refreshAfterMutation();
      notify("success", tr("已将工作区推入 Stash 栈", "Saved changes to stash"));
    } catch (err) {
      notify("error", tr("创建 Stash 失败", "Failed to create stash"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleStashApply = async (index: number) => {
    try {
      await riffwaveApi.gitStashApply(workspacePath, index);
      await refreshAfterMutation();
      notify("success", tr(`已应用 stash@{${index}}`, `Applied stash@{${index}}`));
    } catch (err) {
      notify("error", tr("应用 Stash 失败", "Failed to apply stash"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleStashPop = async (index: number) => {
    try {
      await riffwaveApi.gitStashPop(workspacePath, index);
      await refreshAfterMutation();
      notify("success", tr(`已弹出并应用 stash@{${index}}`, `Popped stash@{${index}}`));
    } catch (err) {
      notify("error", tr("弹出 Stash 失败", "Failed to pop stash"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleStashDrop = async (index: number) => {
    try {
      await riffwaveApi.gitStashDrop(workspacePath, index);
      await refreshGitStatus();
      notify("warn", tr(`已删除 stash@{${index}}`, `Dropped stash@{${index}}`));
    } catch (err) {
      notify("error", tr("删除 Stash 失败", "Failed to drop stash"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleStashBranch = async (index: number, branchName: string) => {
    try {
      await riffwaveApi.gitStashBranch(workspacePath, index, branchName);
      await refreshAfterMutation();
      notify("success", tr(`已基于 stash@{${index}} 创建并切换到分支 ${branchName}`, `Created and checked out branch ${branchName} from stash@{${index}}`));
    } catch (err) {
      notify("error", tr("从 Stash 创建分支失败", "Failed to create branch from stash"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleClearStashes = async () => {
    try {
      await riffwaveApi.gitClearStashes(workspacePath);
      await refreshGitStatus();
      notify("warn", tr("已清空全部 Stash 贮藏记录", "Cleared all stashes"));
    } catch (err) {
      notify("error", tr("清空 Stash 失败", "Failed to clear stashes"), err instanceof Error ? err.message : String(err));
    }
  };

  // Worktrees handlers
  const handleAddWorktree = async (
    targetPath: string,
    opts: { createBranch?: string; baseRef?: string; detach?: boolean }
  ) => {
    try {
      const list = await riffwaveApi.gitAddWorktree(workspacePath, targetPath, opts);
      setWorktrees(list);
      await refreshGitStatus();
      notify("success", tr("已创建新 Git Worktree", "Worktree created"), targetPath);
    } catch (err) {
      notify("error", tr("创建 Worktree 失败", "Failed to create worktree"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleRemoveWorktree = async (targetPath: string, force: boolean) => {
    try {
      const list = await riffwaveApi.gitRemoveWorktree(workspacePath, targetPath, force);
      setWorktrees(list);
      await refreshGitStatus();
      notify("warn", tr("已移除 Worktree", "Worktree removed"), targetPath);
    } catch (err) {
      notify("error", tr("移除 Worktree 失败", "Failed to remove worktree"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleWorktreeLock = async (targetPath: string, lock: boolean, reason?: string) => {
    try {
      const list = await riffwaveApi.gitToggleWorktreeLock(workspacePath, targetPath, lock, reason);
      setWorktrees(list);
      notify("info", lock ? tr("已锁定 Worktree", "Worktree locked") : tr("已解锁 Worktree", "Worktree unlocked"), targetPath);
    } catch (err) {
      notify("error", tr("操作 Worktree 锁失败", "Failed to toggle worktree lock"), err instanceof Error ? err.message : String(err));
    }
  };

  const handlePruneWorktrees = async () => {
    try {
      const msg = await riffwaveApi.gitPruneWorktrees(workspacePath);
      await loadWorktrees();
      notify("success", tr("已清理失效 Worktree", "Pruned stale worktrees"), msg || tr("无失效条目", "No stale entries"));
    } catch (err) {
      notify("error", tr("清理 Worktree 失败", "Failed to prune worktrees"), err instanceof Error ? err.message : String(err));
    }
  };

  // Conflicts / Rebase / Checkpoints
  const handleAiResolveConflict = async (filePath: string) => {
    try {
      const diag = await riffwaveApi.gitConflictDiagnostic(workspacePath, filePath);
      handoffToAi(diag);
    } catch (err) {
      notify("error", tr("构建冲突诊断上下文失败", "Failed to build conflict diagnostic"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleMarkConflictResolved = async (filePath: string, mergedContent: string): Promise<boolean> => {
    try {
      const current = await riffwaveApi.gitGetConflict(workspacePath, filePath);
      if (!conflictFile || current.path !== conflictFile.path || current.mergedText !== conflictFile.mergedText ||
          current.oursText !== conflictFile.oursText || current.baseText !== conflictFile.baseText || current.theirsText !== conflictFile.theirsText) {
        await loadConflict(selectedConflictPath);
        throw new Error(tr("冲突内容已经变化，请重新检查后再保存", "Conflict contents have changed; please review before saving"));
      }
      await riffwaveApi.gitResolveConflict(workspacePath, filePath, mergedContent, conflictFile.mergedText);
      await refreshGitStatus();
      setDiffNonce((n) => n + 1);
      notify("success", tr("冲突已解决并暂存", "Conflict resolved and staged"), filePath);
      return true;
    } catch (err) {
      notify("error", tr("标记解决失败", "Failed to mark resolved"), err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  const handleExecuteRebase = async () => {
    try {
      if (loadingRebase || !rebaseItems.length || rebaseLoadedForRef.current !== `${workspacePath}::${ontoRef.trim()}`) {
        throw new Error(tr("目标基线已变化，请重新加载计划", "Target base has changed; please reload the plan"));
      }
      const fresh = await riffwaveApi.gitRebasePlan(workspacePath, ontoRef);
      if (fresh.length !== originalQueue.current.length || fresh.some((item, i) => item.oid !== originalQueue.current[i])) {
        throw new Error(tr("提交历史已变化，请重新加载计划", "Commit history has changed; please reload the plan"));
      }
      await riffwaveApi.gitCreateCheckpoint(workspacePath, tr(`交互式 Rebase (${ontoRef}) 前自动存档`, `Auto checkpoint before interactive rebase (${ontoRef})`));
      const msg = await riffwaveApi.gitRunInteractiveRebase(workspacePath, ontoRef, rebaseItems);
      await Promise.all([refreshGitStatus(), refreshCheckpoints()]);
      await loadRebasePlan(ontoRef);
      notify("success", tr("交互式 Rebase 完成", "Interactive rebase completed"), msg);
    } catch (err) {
      notify("error", tr("Rebase 执行失败", "Rebase failed"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleStartInteractiveRebaseFromCommit = (baseRef: string) => {
    setOntoRef(baseRef);
    rebaseLoadedForRef.current = null;
    setSubView("rebase");
    void loadRebasePlan(baseRef);
  };

  const handleJumpToCommit = (oid: string) => {
    setSubView("graph");
    const found = commits.find((c) => c.oid === oid || c.oid.startsWith(oid));
    if (found) setSelectedCommit(found);
    else setGraphFilters((f) => ({ ...f, search: oid.slice(0, 10) }));
  };

  const handleLoadCheckpointDiff = async (refName: string): Promise<string> => {
    return riffwaveApi.gitDiffCheckpoint(workspacePath, refName);
  };

  const handleRestoreCheckpoint = (refName: string) => {
    setPendingReview({ workspace: workspacePath, refName });
    setActiveTab("code");
  };

  const handleDeleteCheckpoint = async (refName: string) => {
    try {
      await riffwaveApi.gitDeleteCheckpoint(workspacePath, refName);
      await refreshCheckpoints();
      notify("warn", tr("已删除安全快照", "Checkpoint deleted"));
    } catch (err) {
      notify("error", tr("删除安全快照失败", "Failed to delete checkpoint"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleClearCheckpoints = async () => {
    try {
      const count = await riffwaveApi.gitClearCheckpoints(workspacePath);
      await refreshCheckpoints();
      notify("warn", tr(`已清空全部 ${count} 个安全快照`, `Cleared all ${count} checkpoints`));
    } catch (err) {
      notify("error", tr("清空安全快照失败", "Failed to clear checkpoints"), err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 min-w-0 overflow-hidden">
      {!hideToolbar && (
        <GitToolbar
          gitStatus={gitStatus}
          gitRepositories={gitRepositories}
          gitReposScanning={gitReposScanning}
          activeRepoRoot={workspacePath}
          hiddenRepoCount={hiddenGitRepoCount}
          onSelectRepo={selectGitRepo}
          onAddRepo={() => void addGitRepository()}
          onHideRepo={hideGitRepository}
          onRestoreHiddenRepos={restoreHiddenGitRepositories}
          onRescanRepos={() => void refreshGitRepositories()}
          checkpointsCount={checkpoints.length}
          worktreesCount={worktrees.length}
          subView={subView}
          onChangeSubView={setSubView}
          leftPaneOpen={leftPaneOpen}
          onToggleLeftPane={() => setLeftPaneOpen((v) => !v)}
          showLeftToggle={subView === "changes" || subView === "graph"}
          onCheckoutBranch={handleCheckoutBranch}
          onCheckoutRemoteBranch={handleCheckoutRemoteBranch}
          onRemoteAction={handleRemoteAction}
          onContinueOperation={handleContinueOperation}
          onAbortOperation={handleAbortOperation}
          onRebaseSkip={handleRebaseSkip}
          onOpenRepoSettings={(tab = "remotes") => setSettingsModal({ open: true, tab })}
          remoteBusy={remoteBusy}
          operationBusy={operationBusy}
          refreshing={refreshing}
          onRefresh={() => void handleRefreshAll()}
          isVisible={isVisible}
        />
      )}

      {!gitStatus ? (
        <GitEmptyState
          refreshing={refreshing}
          onRefresh={() => void handleRefreshAll()}
          onInitRepo={handleInitRepo}
        />
      ) : (
        <>
          {subView === "graph" && (
            <CommitGraphView
              workspacePath={workspacePath}
              gitStatus={gitStatus}
              leftPaneOpen={leftPaneOpen}
              commits={commits}
              hasMore={graphHasMore}
              loading={loadingGraph}
              loadingMore={loadingMoreGraph}
              filters={graphFilters}
              onFiltersChange={setGraphFilters}
              diffOptions={diffOptions}
              onDiffOptionsChange={setDiffOptions}
              onLoadMore={() => loadGraph(true)}
              selectedCommit={selectedCommit}
              onSelectCommit={setSelectedCommit}
              onCheckoutBranch={handleCheckoutBranch}
              onCreateBranchAt={handleCreateBranchAt}
              onCheckoutDetached={handleCheckoutDetached}
              onCheckoutRemoteBranch={handleCheckoutRemoteBranch}
              onDeleteBranch={handleDeleteBranch}
              onDeleteRemoteBranch={handleDeleteRemoteBranch}
              onRenameBranch={handleRenameBranch}
              onMergeBranch={handleMergeBranch}
              onRebaseOntoBranch={handleRebaseOntoBranch}
              onCreateTag={handleCreateTag}
              onDeleteTag={handleDeleteTag}
              onPushTag={handlePushTag}
              onCherryPick={handleCherryPick}
              onRevertCommit={handleRevertCommit}
              onResetTo={handleResetTo}
              onUncommitHead={handleUncommitHead}
              onRewordCommit={handleRewordCommit}
              onDropCommits={handleDropCommits}
              onSquashCommits={handleSquashCommits}
              onCommitFixup={handleCommitFixup}
              onPushUpToCommit={handlePushUpToCommit}
              onExportCommitPatch={handleExportCommitPatch}
              onStartInteractiveRebase={handleStartInteractiveRebaseFromCommit}
              onOpenFileHistory={(fp, tab) => setHistoryModal({ open: true, filePath: fp, tab })}
              onOpenChanges={() => setSubView("changes")}
              isVisible={isVisible && subView === "graph"}
            />
          )}

          {subView === "changes" && (
            <WorkingChangesView
              key={workspacePath}
              workspacePath={workspacePath}
              gitStatus={gitStatus}
              leftPaneOpen={leftPaneOpen}
              selectedFile={selectedFile}
              selectedStaged={selectedStaged}
              onSelectFile={(path, staged) => {
                setSelectedFile(path);
                setSelectedStaged(staged);
              }}
              fileDiff={fileDiff}
              loadingDiff={loadingDiff}
              diffOptions={diffOptions}
              onDiffOptionsChange={setDiffOptions}
              draftPrefill={draftPrefill}
              onAfterFileSaved={handleAfterFileSaved}
              onStageFile={handleStageFile}
              onUnstageFile={handleUnstageFile}
              onStageAll={handleStageAll}
              onUnstageAll={handleUnstageAll}
              onDiscardFile={handleDiscardFile}
              onStashFiles={handleStashFiles}
              onAddIgnoreRule={handleAddIgnoreRule}
              onAcceptConflictSide={handleAcceptConflictSide}
              onExportWorkingPatch={handleExportWorkingPatch}
              onStageHunk={handleStageHunk}
              onStageLines={handleStageLines}
              onDiscardHunk={handleDiscardHunk}
              onDiscardBlock={handleDiscardBlock}
              onCommit={handleCommit}
              onCommitChangelist={handleCommitChangelist}
              onCreateChangelist={handleCreateChangelist}
              onDeleteChangelist={handleDeleteChangelist}
              onMoveFileToChangelist={handleMoveFileToChangelist}
              onGenerateCommitMessage={handleGenerateCommitMessage}
              onOpenFileHistory={(fp, tab) => setHistoryModal({ open: true, filePath: fp, tab })}
              onHandoffDiffToAi={handoffToAi}
              onOpenConflicts={(filePath) => {
                if (filePath) setSelectedConflictPath(filePath);
                setSubView("conflicts");
              }}
              isVisible={isVisible && subView === "changes"}
            />
          )}

          {subView === "conflicts" && (
            <ConflictSolverView key={workspacePath}
              conflictedFiles={conflictedFiles}
              selectedConflictPath={selectedConflictPath}
              onSelectConflictPath={setSelectedConflictPath}
              conflictFile={conflictFile?.path === selectedConflictPath ? conflictFile : null}
              loading={loadingConflict}
              onAiResolve={handleAiResolveConflict}
              onMarkResolved={handleMarkConflictResolved}
              onBackToChanges={() => setSubView("changes")}
            />
          )}

          {subView === "rebase" && (
            <InteractiveRebaseView
              key={workspacePath}
              workspacePath={workspacePath}
              gitStatus={gitStatus}
              ontoRef={ontoRef}
              onOntoRefChange={(value) => {
                planRequest.current++;
                rebaseLoadedForRef.current = null;
                setLoadingRebase(false);
                setRebaseItems([]);
                setOntoRef(value);
              }}
              items={rebaseItems}
              onItemsChange={setRebaseItems}
              loading={loadingRebase}
              onReloadPlan={loadRebasePlan}
              onExecuteRebase={handleExecuteRebase}
            />
          )}

          {subView === "stash" && (
            <StashShelfView
              key={workspacePath}
              workspacePath={workspacePath}
              gitStatus={gitStatus}
              onStashPush={handleStashPush}
              onStashApply={handleStashApply}
              onStashPop={handleStashPop}
              onStashDrop={handleStashDrop}
              onStashBranch={handleStashBranch}
              onClearStashes={handleClearStashes}
            />
          )}

          {subView === "worktrees" && (
            <WorktreesView
              key={workspacePath}
              workspacePath={workspacePath}
              gitStatus={gitStatus}
              worktrees={worktrees}
              loading={loadingWorktrees}
              onRefresh={loadWorktrees}
              onAddWorktree={handleAddWorktree}
              onRemoveWorktree={handleRemoveWorktree}
              onToggleLock={handleToggleWorktreeLock}
              onPruneWorktrees={handlePruneWorktrees}
              onOpenWorktree={(targetPath) => {
                setWorkspacePath(targetPath);
                notify("success", tr("已切换至 Worktree 工作区", "Switched to worktree workspace"), targetPath);
              }}
            />
          )}

          {subView === "checkpoints" && (
            <CheckpointsView
              key={workspacePath}
              checkpoints={checkpoints}
              reflogEntries={reflogEntries}
              loadingReflog={loadingReflog}
              onReloadReflog={loadReflog}
              onResetToRef={handleResetTo}
              onCheckoutDetached={handleCheckoutDetached}
              onCreateCheckpoint={createQuickCheckpoint}
              onLoadCheckpointDiff={handleLoadCheckpointDiff}
              onRestoreCheckpoint={handleRestoreCheckpoint}
              onDeleteCheckpoint={handleDeleteCheckpoint}
              onClearCheckpoints={handleClearCheckpoints}
            />
          )}

          <RepoSettingsModal
            open={settingsModal.open}
            workspacePath={workspacePath}
            gitStatus={gitStatus}
            initialTab={settingsModal.tab}
            onClose={() => setSettingsModal((prev) => ({ ...prev, open: false }))}
            onRefreshAll={handleRefreshAll}
            onNotify={notify}
          />
        </>
      )}

      <FileHistoryBlameModal
        open={historyModal.open}
        workspacePath={workspacePath}
        filePath={historyModal.filePath}
        initialTab={historyModal.tab}
        onClose={() => setHistoryModal((prev) => ({ ...prev, open: false }))}
        onJumpToCommit={handleJumpToCommit}
      />
    </div>
  );
}
