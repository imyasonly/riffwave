import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useWorkbench } from "@/context/WorkbenchContext";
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
          notify("warn", "读取文件 Diff 失败", err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingDiff(false);
      });
    return () => {
      cancelled = true;
    };
  }, [diffNonce, diffOptions, gitStatus, notify, selectedFile, selectedStaged, subView, workspacePath]);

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
        notify("warn", "加载提交图谱失败", err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === graphReqRef.current) {
          setLoadingGraph(false);
          setLoadingMoreGraph(false);
        }
      }
    },
    [commits.length, gitStatus, graphFilters, notify, workspacePath]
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
        notify("error", "加载三方冲突失败", err instanceof Error ? err.message : String(err));
      } finally {
        if (request === conflictRequest.current) setLoadingConflict(false);
      }
    },
    [notify, workspacePath]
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
        notify("warn", "加载 Rebase 计划失败", err instanceof Error ? err.message : String(err));
      } finally {
        if (generation === planRequest.current) setLoadingRebase(false);
      }
    },
    [gitStatus, notify, workspacePath]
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
      notify("success", "已初始化 Git 仓库", openedWorkspacePath);
    } catch (err) {
      notify("error", "初始化 Git 仓库失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleCheckoutBranch = async (branchName: string, createNew: boolean) => {
    try {
      await riffwaveApi.gitCheckoutBranch(workspacePath, branchName, createNew);
      await refreshAfterMutation();
      notify("success", createNew ? "已创建并切换分支" : "已切换分支", branchName);
    } catch (err) {
      notify("error", createNew ? "创建分支失败" : "切换分支失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateBranchAt = async (branchName: string, startPoint: string, checkout: boolean) => {
    try {
      await riffwaveApi.gitCreateBranch(workspacePath, branchName, startPoint, checkout);
      await refreshAfterMutation();
      notify("success", checkout ? "已创建并检出分支" : "已创建分支", branchName);
    } catch (err) {
      notify("error", "创建分支失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleCheckoutDetached = async (target: string) => {
    try {
      await riffwaveApi.gitCheckoutDetached(workspacePath, target);
      await refreshAfterMutation();
      notify("info", "已以游离 HEAD 检出版本", target.slice(0, 12));
    } catch (err) {
      notify("error", "检出版本失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleCheckoutRemoteBranch = async (remoteBranch: string) => {
    try {
      await riffwaveApi.gitCheckoutRemoteBranch(workspacePath, remoteBranch);
      await refreshAfterMutation();
      notify("success", "已检出远程追踪分支", remoteBranch);
    } catch (err) {
      notify("error", "检出远程分支失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteBranch = async (branchName: string, force: boolean) => {
    try {
      await riffwaveApi.gitDeleteBranch(workspacePath, branchName, force);
      if (graphFilters.branch === branchName) {
        setGraphFilters((f) => ({ ...f, branch: null }));
      }
      await refreshAfterMutation();
      notify("warn", "已删除本地分支", branchName);
    } catch (err) {
      notify("error", "删除分支失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteRemoteBranch = async (remote: string, branch: string) => {
    try {
      const msg = await riffwaveApi.gitDeleteRemoteBranch(workspacePath, remote, branch);
      await refreshAfterMutation();
      notify("warn", `已删除远程分支 ${remote}/${branch}`, msg);
    } catch (err) {
      notify("error", "删除远程分支失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleRenameBranch = async (oldName: string, newName: string) => {
    try {
      await riffwaveApi.gitRenameBranch(workspacePath, oldName, newName);
      if (graphFilters.branch === oldName) {
        setGraphFilters((f) => ({ ...f, branch: newName }));
      }
      await refreshAfterMutation();
      notify("success", "已重命名分支", `${oldName} → ${newName}`);
    } catch (err) {
      notify("error", "重命名分支失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleMergeBranch = async (branchName: string) => {
    try {
      const res = await riffwaveApi.gitMergeBranch(workspacePath, branchName);
      await refreshAfterMutation();
      if (res.status === "conflicted") {
        notify("warn", `合并 ${branchName} 存在 ${res.conflictedFiles.length} 个冲突`, "请前往 3-Way 冲突面板解决");
        setSubView("conflicts");
      } else {
        notify("success", `已合并分支 ${branchName}`, res.message || "合并完成");
      }
    } catch (err) {
      notify("error", "合并分支失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleRebaseOntoBranch = async (upstreamRef: string) => {
    try {
      await createQuickCheckpoint(`Rebase onto ${upstreamRef} 前自动存档`);
      const res = await riffwaveApi.gitRebaseOntoBranch(workspacePath, upstreamRef);
      await refreshAfterMutation();
      if (res.status === "conflicted") {
        notify("warn", `变基到 ${upstreamRef} 时出现冲突`, "解决后点击顶部「继续 Continue」");
        setSubView("conflicts");
      } else {
        notify("success", `已将当前分支变基至 ${upstreamRef}`, res.message || "变基完成");
      }
    } catch (err) {
      notify("error", "变基失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleCherryPick = async (oid: string) => {
    try {
      const res = await riffwaveApi.gitCherryPick(workspacePath, oid);
      await refreshAfterMutation();
      if (res.status === "conflicted") {
        notify("warn", `Cherry-Pick ${oid.slice(0, 7)} 发生冲突`, "解决冲突后点击顶部「继续 Continue」");
        setSubView("conflicts");
      } else {
        notify("success", "Cherry-Pick 成功", oid.slice(0, 7));
      }
    } catch (err) {
      notify("error", "Cherry-Pick 失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleRevertCommit = async (oid: string) => {
    try {
      const res = await riffwaveApi.gitRevertCommit(workspacePath, oid);
      await refreshAfterMutation();
      if (res.status === "conflicted") {
        notify("warn", `Revert ${oid.slice(0, 7)} 发生冲突`, "解决冲突后点击顶部「继续 Continue」");
        setSubView("conflicts");
      } else {
        notify("success", "Revert 提交成功", oid.slice(0, 7));
      }
    } catch (err) {
      notify("error", "Revert 失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleResetTo = async (target: string, mode: "soft" | "mixed" | "hard") => {
    try {
      if (mode === "hard") {
        await createQuickCheckpoint(`Hard Reset (${target.slice(0, 7)}) 前自动存档`);
      }
      await riffwaveApi.gitResetTo(workspacePath, target, mode);
      await refreshAfterMutation();
      notify("success", `Reset --${mode} 完成`, target.slice(0, 12));
    } catch (err) {
      notify("error", `Reset --${mode} 失败`, err instanceof Error ? err.message : String(err));
    }
  };

  const handleUncommitHead = async () => {
    try {
      const prevMsg = await riffwaveApi.gitUncommitHead(workspacePath);
      await refreshAfterMutation();
      setDraftPrefill({ text: prevMsg, nonce: Date.now() });
      setSubView("changes");
      notify("success", "已撤回最近提交 (Uncommit)", "改动已保留在暂存区，原提交说明已自动回填");
    } catch (err) {
      notify("error", "Uncommit 失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleRewordCommit = async (oid: string, newMessage: string) => {
    try {
      await createQuickCheckpoint(`Reword (${oid.slice(0, 7)}) 前自动存档`);
      const res = await riffwaveApi.gitRewordCommit(workspacePath, oid, newMessage);
      await refreshAfterMutation();
      if (res.status === "conflicted") {
        notify("warn", "Reword 过程中出现冲突", "请解决冲突后点击顶部「继续 Continue」");
        setSubView("conflicts");
      } else {
        notify("success", "已改写提交说明 (Reword)", oid.slice(0, 7));
      }
    } catch (err) {
      notify("error", "Reword 失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleDropCommits = async (oids: string[]) => {
    try {
      await createQuickCheckpoint(`Drop ${oids.length} commits 前自动存档`);
      const res = await riffwaveApi.gitDropCommits(workspacePath, oids);
      await refreshAfterMutation();
      if (res.status === "conflicted") {
        notify("warn", "丢弃提交过程中发生冲突", "解决冲突后点击顶部「继续 Continue」");
        setSubView("conflicts");
      } else {
        notify("success", `已丢弃 ${oids.length} 条提交`);
      }
    } catch (err) {
      notify("error", "Drop 提交失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleSquashCommits = async (oids: string[], combinedMessage: string) => {
    try {
      await createQuickCheckpoint(`Squash ${oids.length} commits 前自动存档`);
      const res = await riffwaveApi.gitSquashCommits(workspacePath, oids, combinedMessage);
      await refreshAfterMutation();
      if (res.status === "conflicted") {
        notify("warn", "Squash 合并时发生冲突", "解决冲突后点击顶部「继续 Continue」");
        setSubView("conflicts");
      } else {
        notify("success", `已将 ${oids.length} 条提交合并为 1 条`);
      }
    } catch (err) {
      notify("error", "Squash 失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleCommitFixup = async (targetOid: string, squashMode: boolean) => {
    try {
      const res = await riffwaveApi.gitCommitFixup(workspacePath, targetOid, squashMode);
      await refreshAfterMutation();
      notify("success", squashMode ? "已创建 squash! 提交" : "已创建 fixup! 提交", res);
    } catch (err) {
      notify("error", "创建 Fixup 提交失败（请确保暂存区有更改）", err instanceof Error ? err.message : String(err));
    }
  };

  const handlePushUpToCommit = async (oid: string) => {
    setRemoteBusy("push");
    try {
      const msg = await riffwaveApi.gitPushUpToCommit(workspacePath, oid);
      await refreshAfterMutation();
      notify("success", `已推送至提交 ${oid.slice(0, 7)}`, msg);
    } catch (err) {
      notify("error", "推送至指定提交失败", err instanceof Error ? err.message : String(err));
    } finally {
      setRemoteBusy(null);
    }
  };

  const handleExportCommitPatch = async (oid: string) => {
    try {
      const patch = await riffwaveApi.gitExportCommitPatch(workspacePath, oid);
      if (!patch.trim()) {
        notify("info", "该提交无补丁文本");
        return;
      }
      await navigator.clipboard.writeText(patch);
      notify("success", "已复制提交补丁 (.patch) 到剪贴板", `${oid.slice(0, 7)} (${patch.length} 字符)`);
    } catch (err) {
      notify("error", "导出提交补丁失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleExportWorkingPatch = async (staged: boolean) => {
    try {
      const patch = await riffwaveApi.gitExportWorkingPatch(workspacePath, staged);
      if (!patch.trim()) {
        notify("info", staged ? "暂存区暂无可导出的文本补丁" : "工作区暂无可导出的文本补丁");
        return;
      }
      await navigator.clipboard.writeText(patch);
      notify("success", "已复制统一补丁 (.patch) 到剪贴板", `${patch.length} 字符`);
    } catch (err) {
      notify("error", "导出补丁失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleContinueOperation = async () => {
    setOperationBusy(true);
    try {
      const res = await riffwaveApi.gitContinueOperation(workspacePath);
      await refreshAfterMutation();
      if (res.status === "conflicted") {
        notify("warn", "仍有后续冲突需要处理", `${res.conflictedFiles.length} 个文件`);
        setSubView("conflicts");
      } else {
        notify("success", "操作已继续并完成", res.message || "工作区已恢复正常状态");
      }
    } catch (err) {
      notify("error", "继续操作失败", err instanceof Error ? err.message : String(err));
    } finally {
      setOperationBusy(false);
    }
  };

  const handleAbortOperation = async () => {
    setOperationBusy(true);
    try {
      const msg = await riffwaveApi.gitAbortOperation(workspacePath);
      await refreshAfterMutation();
      notify("info", "已中止进行中的操作", msg);
    } catch (err) {
      notify("error", "中止操作失败", err instanceof Error ? err.message : String(err));
    } finally {
      setOperationBusy(false);
    }
  };

  const handleRebaseSkip = async () => {
    setOperationBusy(true);
    try {
      const res = await riffwaveApi.gitRebaseSkip(workspacePath);
      await refreshAfterMutation();
      if (res.status === "conflicted") notify("warn", "已跳过当前提交，下一条存在冲突");
      else notify("success", "已跳过并完成 Rebase");
    } catch (err) {
      notify("error", "跳过提交失败", err instanceof Error ? err.message : String(err));
    } finally {
      setOperationBusy(false);
    }
  };

  const handleCreateTag = async (name: string, target: string, message?: string) => {
    try {
      await riffwaveApi.gitCreateTag(workspacePath, name, target, message);
      await refreshAfterMutation();
      notify("success", "已创建标签 Tag", name);
    } catch (err) {
      notify("error", "创建标签失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteTag = async (name: string) => {
    try {
      await riffwaveApi.gitDeleteTag(workspacePath, name);
      if (graphFilters.branch === name) setGraphFilters((f) => ({ ...f, branch: null }));
      await refreshAfterMutation();
      notify("warn", "已删除本地标签", name);
    } catch (err) {
      notify("error", "删除标签失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handlePushTag = async (tagName?: string) => {
    setRemoteBusy("push");
    try {
      const msg = await riffwaveApi.gitPushTag(workspacePath, null, tagName ?? null);
      notify("success", tagName ? `已推送标签 ${tagName}` : "已推送全部标签", msg);
    } catch (err) {
      notify("error", "推送标签失败", err instanceof Error ? err.message : String(err));
    } finally {
      setRemoteBusy(null);
    }
  };

  const handleRemoteAction = async (opts: RemoteActionOptions) => {
    setRemoteBusy(opts.action);
    try {
      const msg = await riffwaveApi.gitRemoteActionV2(workspacePath, opts);
      await refreshAfterMutation();
      notify("success", `Git ${opts.action.toUpperCase()} 完成`, msg, {
        action: { label: "查看日志", run: () => openBottomPanel("git-console") },
      });
    } catch (err) {
      notify("error", `Git ${opts.action.toUpperCase()} 失败`, err instanceof Error ? err.message : String(err), {
        action: { label: "查看日志", run: () => openBottomPanel("git-console") },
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
      notify("error", "暂存失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleUnstageFile = async (path: string) => {
    try {
      await riffwaveApi.gitUnstageFile(workspacePath, path);
      await refreshGitStatus();
      setDiffNonce((n) => n + 1);
    } catch (err) {
      notify("error", "取消暂存失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleStageAll = async () => {
    try {
      await riffwaveApi.gitStageAll(workspacePath);
      await refreshGitStatus();
      setDiffNonce((n) => n + 1);
      notify("success", "已暂存全部更改");
    } catch (err) {
      notify("error", "全部暂存失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleUnstageAll = async () => {
    try {
      await riffwaveApi.gitUnstageAll(workspacePath);
      await refreshGitStatus();
      setDiffNonce((n) => n + 1);
      notify("info", "已全部取消暂存");
    } catch (err) {
      notify("error", "全部取消暂存失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleDiscardFile = async (path: string) => {
    try {
      await riffwaveApi.gitDiscardFile(workspacePath, path);
      await refreshGitStatus();
      setDiffNonce((n) => n + 1);
      notify("warn", "已丢弃工作区修改", path);
    } catch (err) {
      notify("error", "丢弃修改失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleStashFiles = async (paths: string[]) => {
    try {
      await riffwaveApi.gitStashPushPaths(workspacePath, paths, `stash ${paths.join(", ")}`, true);
      await refreshAfterMutation();
      notify("success", `已贮藏 ${paths.length} 个选中文件`);
    } catch (err) {
      notify("error", "贮藏文件失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleAddIgnoreRule = async (pattern: string, localExclude: boolean) => {
    try {
      const msg = await riffwaveApi.gitAddIgnoreRule(workspacePath, pattern, localExclude);
      await refreshGitStatus();
      notify("success", msg);
    } catch (err) {
      notify("error", "添加忽略规则失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleAcceptConflictSide = async (filePath: string, theirs: boolean) => {
    try {
      await riffwaveApi.gitAcceptConflictSide(workspacePath, filePath, theirs);
      await refreshGitStatus();
      setDiffNonce((n) => n + 1);
      notify("success", theirs ? "已采用 Theirs 并标记解决" : "已采用 Ours 并标记解决", filePath);
    } catch (err) {
      notify("error", "冲突快速处理失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleStageHunk = async (filePath: string, hunkIndex: number, currentlyStaged: boolean) => {
    try {
      await riffwaveApi.gitStageHunk(workspacePath, filePath, hunkIndex, currentlyStaged, diffOptions);
      await refreshGitStatus();
      setDiffNonce((n) => n + 1);
      notify("success", currentlyStaged ? "已移出待提交区" : "已加入待提交区", `${filePath} #${hunkIndex + 1}`);
    } catch (err) {
      notify("error", "区块暂存操作失败", err instanceof Error ? err.message : String(err));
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
        currentlyStaged ? `已移出 ${lineIndices.length} 行` : `已加入待提交 ${lineIndices.length} 行`,
        filePath
      );
    } catch (err) {
      notify("error", "行级暂存失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleDiscardHunk = async (filePath: string, hunkIndex: number) => {
    try {
      await riffwaveApi.gitDiscardHunk(workspacePath, filePath, hunkIndex, diffOptions);
      await refreshGitStatus();
      setDiffNonce((n) => n + 1);
      notify("warn", "已还原此差异块修改", `${filePath} #${hunkIndex + 1}`);
    } catch (err) {
      notify("error", "还原差异块失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleDiscardBlock = async (filePath: string, hunkIndex: number, lineIndices: number[]) => {
    try {
      await riffwaveApi.gitDiscardLines(workspacePath, filePath, hunkIndex, lineIndices, diffOptions);
      await refreshGitStatus();
      setDiffNonce((n) => n + 1);
      notify("warn", "已用旧版本替换右侧改动块", `${filePath}（${lineIndices.length} 行）`);
    } catch (err) {
      notify("error", "替换差异块失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleCommit = async (message: string, amend: boolean, andPush = false): Promise<boolean> => {
    try {
      const res = await riffwaveApi.gitCommit(workspacePath, message, amend);
      await refreshAfterMutation();
      notify("success", amend ? "Amend 追加提交成功" : "提交成功", res);
      if (andPush) {
        await handleRemoteAction({ action: "push", setUpstream: !gitStatus?.upstream });
      }
      return true;
    } catch (err) {
      notify("error", "提交失败", err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  const handleCommitChangelist = async (changelistId: string, message: string): Promise<boolean> => {
    try {
      const res = await riffwaveApi.gitCommitChangelist(workspacePath, changelistId, message);
      await refreshAfterMutation();
      notify("success", "变更集提交成功", res);
      return true;
    } catch (err) {
      notify("error", "提交变更集失败", err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  const handleCreateChangelist = async (title: string) => {
    try {
      await riffwaveApi.gitCreateChangelist(workspacePath, title);
      await refreshGitStatus();
      notify("success", "已创建变更集", title);
    } catch (err) {
      notify("error", "创建变更集失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteChangelist = async (id: string) => {
    try {
      await riffwaveApi.gitDeleteChangelist(workspacePath, id);
      await refreshGitStatus();
      notify("info", "已删除变更集（文件已归并至默认变更集）");
    } catch (err) {
      notify("error", "删除变更集失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleMoveFileToChangelist = async (filePath: string, targetId: string) => {
    try {
      await riffwaveApi.gitMoveFileChangelist(workspacePath, filePath, targetId);
      await refreshGitStatus();
    } catch (err) {
      notify("error", "移动文件失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleGenerateCommitMessage = async (): Promise<GeneratedCommitMessage | null> => {
    try {
      const res = await riffwaveApi.gitGenerateCommitMessage(workspacePath);
      notify(
        "success",
        res.source === "ai" ? `AI 已生成提交说明 (${res.model ?? "LLM"})` : "已根据 Diff 摘要生成提交说明"
      );
      return res;
    } catch (err) {
      notify("warn", "生成提交说明失败", err instanceof Error ? err.message : String(err));
      return null;
    }
  };

  const handleStashPush = async (message: string, includeUntracked: boolean) => {
    try {
      await riffwaveApi.gitStashPush(workspacePath, message || null, includeUntracked);
      await refreshAfterMutation();
      notify("success", "已将工作区推入 Stash 栈");
    } catch (err) {
      notify("error", "创建 Stash 失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleStashApply = async (index: number) => {
    try {
      await riffwaveApi.gitStashApply(workspacePath, index);
      await refreshAfterMutation();
      notify("success", `已应用 stash@{${index}}`);
    } catch (err) {
      notify("error", "应用 Stash 失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleStashPop = async (index: number) => {
    try {
      await riffwaveApi.gitStashPop(workspacePath, index);
      await refreshAfterMutation();
      notify("success", `已弹出并应用 stash@{${index}}`);
    } catch (err) {
      notify("error", "弹出 Stash 失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleStashDrop = async (index: number) => {
    try {
      await riffwaveApi.gitStashDrop(workspacePath, index);
      await refreshGitStatus();
      notify("warn", `已删除 stash@{${index}}`);
    } catch (err) {
      notify("error", "删除 Stash 失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleStashBranch = async (index: number, branchName: string) => {
    try {
      await riffwaveApi.gitStashBranch(workspacePath, index, branchName);
      await refreshAfterMutation();
      notify("success", `已基于 stash@{${index}} 创建并切换到分支 ${branchName}`);
    } catch (err) {
      notify("error", "从 Stash 创建分支失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleClearStashes = async () => {
    try {
      await riffwaveApi.gitClearStashes(workspacePath);
      await refreshGitStatus();
      notify("warn", "已清空全部 Stash 贮藏记录");
    } catch (err) {
      notify("error", "清空 Stash 失败", err instanceof Error ? err.message : String(err));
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
      notify("success", "已创建新 Git Worktree", targetPath);
    } catch (err) {
      notify("error", "创建 Worktree 失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleRemoveWorktree = async (targetPath: string, force: boolean) => {
    try {
      const list = await riffwaveApi.gitRemoveWorktree(workspacePath, targetPath, force);
      setWorktrees(list);
      await refreshGitStatus();
      notify("warn", "已移除 Worktree", targetPath);
    } catch (err) {
      notify("error", "移除 Worktree 失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleWorktreeLock = async (targetPath: string, lock: boolean, reason?: string) => {
    try {
      const list = await riffwaveApi.gitToggleWorktreeLock(workspacePath, targetPath, lock, reason);
      setWorktrees(list);
      notify("info", lock ? "已锁定 Worktree" : "已解锁 Worktree", targetPath);
    } catch (err) {
      notify("error", "操作 Worktree 锁失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handlePruneWorktrees = async () => {
    try {
      const msg = await riffwaveApi.gitPruneWorktrees(workspacePath);
      await loadWorktrees();
      notify("success", "已清理失效 Worktree", msg || "无失效条目");
    } catch (err) {
      notify("error", "清理 Worktree 失败", err instanceof Error ? err.message : String(err));
    }
  };

  // Conflicts / Rebase / Checkpoints
  const handleAiResolveConflict = async (filePath: string) => {
    try {
      const diag = await riffwaveApi.gitConflictDiagnostic(workspacePath, filePath);
      handoffToAi(diag);
    } catch (err) {
      notify("error", "构建冲突诊断上下文失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleMarkConflictResolved = async (filePath: string, mergedContent: string): Promise<boolean> => {
    try {
      const current = await riffwaveApi.gitGetConflict(workspacePath, filePath);
      if (!conflictFile || current.path !== conflictFile.path || current.mergedText !== conflictFile.mergedText ||
          current.oursText !== conflictFile.oursText || current.baseText !== conflictFile.baseText || current.theirsText !== conflictFile.theirsText) {
        await loadConflict(selectedConflictPath);
        throw new Error("冲突内容已经变化，请重新检查后再保存");
      }
      await riffwaveApi.gitResolveConflict(workspacePath, filePath, mergedContent, conflictFile.mergedText);
      await refreshGitStatus();
      setDiffNonce((n) => n + 1);
      notify("success", "冲突已解决并暂存", filePath);
      return true;
    } catch (err) {
      notify("error", "标记解决失败", err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  const handleExecuteRebase = async () => {
    try {
      if (loadingRebase || !rebaseItems.length || rebaseLoadedForRef.current !== `${workspacePath}::${ontoRef.trim()}`) {
        throw new Error("目标基线已变化，请重新加载计划");
      }
      const fresh = await riffwaveApi.gitRebasePlan(workspacePath, ontoRef);
      if (fresh.length !== originalQueue.current.length || fresh.some((item, i) => item.oid !== originalQueue.current[i])) {
        throw new Error("提交历史已变化，请重新加载计划");
      }
      await riffwaveApi.gitCreateCheckpoint(workspacePath, `交互式 Rebase (${ontoRef}) 前自动存档`);
      const msg = await riffwaveApi.gitRunInteractiveRebase(workspacePath, ontoRef, rebaseItems);
      await Promise.all([refreshGitStatus(), refreshCheckpoints()]);
      await loadRebasePlan(ontoRef);
      notify("success", "交互式 Rebase 完成", msg);
    } catch (err) {
      notify("error", "Rebase 执行失败", err instanceof Error ? err.message : String(err));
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
      notify("warn", "已删除安全快照");
    } catch (err) {
      notify("error", "删除安全快照失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleClearCheckpoints = async () => {
    try {
      const count = await riffwaveApi.gitClearCheckpoints(workspacePath);
      await refreshCheckpoints();
      notify("warn", `已清空全部 ${count} 个安全快照`);
    } catch (err) {
      notify("error", "清空安全快照失败", err instanceof Error ? err.message : String(err));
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
                notify("success", "已切换至 Worktree 工作区", targetPath);
              }}
            />
          )}

          {subView === "checkpoints" && (
            <CheckpointsView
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
