import { GitFileList, GitTreeToggle } from "../git-pro/GitFileList";
import { GitRepoPicker } from "../git-pro/GitRepoPicker";
import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useStatusBarGitSlot } from "@/lib/editor-status-store";
import {
  AlertTriangle,
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CloudDownload,
  CloudUpload,
  Copy,
  Crosshair,
  ExternalLink,
  FileDiff,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  Globe,
  History,
  ListOrdered,
  Maximize2,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Tag,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  CommitFileChange,
  GitBranchInfo,
  GitRepoStatus,
  GitTagInfo,
  GraphCommitNode,
} from "@/types/riffwave";
import type { ReviewSource } from "./review";
const LazyGitProWorkspace = lazy(() =>
  import("../GitProWorkspace").then((m) => ({ default: m.GitProWorkspace }))
);
import {
  GRAPH_LANE_COLORS,
  splitFilePath,
  statusBadgeStyle,
  type GitSubView,
} from "../git-pro/types";

export type BottomDockPanel =
  | null
  | "history"
  | "conflicts"
  | "stash"
  | "checkpoints"
  | "rebase"
  | "worktrees";

interface GitBottomDockProps {
  workspacePath: string;
  gitStatus: GitRepoStatus | null;
  checkpointsCount: number;
  isWorkspaceVisible?: boolean;
  onReview: (source: ReviewSource) => void;
  activePanel: BottomDockPanel;
  onChangePanel: (panel: BottomDockPanel) => void;
  activeCommitFileKey?: string;
  onOpenCommitFileDiff: (commit: GraphCommitNode, filePath: string) => void;
  onOpenSourceFile: (filePath: string) => void;
  onMaximizeGitView: (initialView: GitSubView, rebaseBase?: string) => void;
  onAfterGitMutation: () => Promise<void>;
  onNotify: (tone: "info" | "success" | "warn" | "error", title: string, detail?: string) => void;
}

type DockDialogState =
  | { kind: "create_branch"; startPoint: string; label: string }
  | { kind: "rename_branch"; oldName: string }
  | { kind: "delete_branch"; branchName: string }
  | { kind: "delete_remote_branch"; remote: string; branch: string; fullName: string }
  | { kind: "create_tag"; target: string; label: string }
  | { kind: "reword_commit"; commit: GraphCommitNode }
  | { kind: "reset_commit"; commit: GraphCommitNode };

interface CommitContextMenu {
  commit: GraphCommitNode;
  x: number;
  y: number;
}

const ROW_H = 34;
const LANE_STEP = 12;
const PAD_L = 10;

export function GitBottomDock({
  workspacePath,
  gitStatus,
  checkpointsCount,
  isWorkspaceVisible = true,
  onReview,
  activePanel,
  onChangePanel,
  activeCommitFileKey,
  onOpenCommitFileDiff,
  onOpenSourceFile,
  onMaximizeGitView,
  onAfterGitMutation,
  onNotify,
}: GitBottomDockProps) {
  const {
    openBottomPanel,
    preferences,
    notify: workbenchNotify,
    gitRepositories,
    gitReposScanning,
    activeGitRepoPath,
    hiddenGitRepoCount,
    selectGitRepo,
    addGitRepository,
    hideGitRepository,
    restoreHiddenGitRepositories,
    refreshGitRepositories,
  } = useWorkbench();
  const { tr, lang } = useI18n();
  const statusBarGitSlot = useStatusBarGitSlot();
  const renderInStatusBar = Boolean(isWorkspaceVisible && preferences.showStatusBar && statusBarGitSlot);
  const [drawerHeight, setDrawerHeight] = useState(276);
  const [resizing, setResizing] = useState(false);
  const dragStartRef = useRef<{ y: number; h: number } | null>(null);

  // Menus anchored to bottom strip
  const [moreOpen, setMoreOpen] = useState(false);
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const [branchPopoverTab, setBranchPopoverTab] = useState<"branches" | "repos">("branches");
  const [repoSearch, setRepoSearch] = useState("");
  const [rangeStart, setRangeStart] = useState<string | null>(null);
  const [branchSearch, setBranchSearch] = useState("");
  const [selectedBranchRow, setSelectedBranchRow] = useState<string | null>(null);
  const [selectedTagRow, setSelectedTagRow] = useState<string | null>(null);
  const [newBranchName, setNewBranchName] = useState("");
  const [branchBusy, setBranchBusy] = useState(false);
  const [remoteBusy, setRemoteBusy] = useState<"fetch" | "pull" | "push" | null>(null);

  const moreWrapRef = useRef<HTMLDivElement>(null);
  const branchWrapRef = useRef<HTMLDivElement>(null);

  // Commit Context Menu & Native Action Dialog
  const [commitMenu, setCommitMenu] = useState<CommitContextMenu | null>(null);
  const commitMenuRef = useRef<HTMLDivElement>(null);
  const [commitMenuPos, setCommitMenuPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!commitMenu) {
      setCommitMenuPos(null);
      return;
    }
    const el = commitMenuRef.current;
    const rect = el?.getBoundingClientRect();
    const w = rect?.width || 244;
    const h = rect?.height || 480;
    const pad = 8;
    const left = Math.max(pad, Math.min(commitMenu.x, window.innerWidth - w - pad));
    const top = Math.max(pad, Math.min(commitMenu.y, window.innerHeight - h - pad));
    setCommitMenuPos({ left, top });
  }, [commitMenu]);
  const [dialogState, setDialogState] = useState<DockDialogState | null>(null);
  const [dialogInput1, setDialogInput1] = useState("");
  const [dialogInput2, setDialogInput2] = useState("");
  const [dialogChecked, setDialogChecked] = useState(true);
  const [resetMode, setResetMode] = useState<"soft" | "mixed" | "hard">("mixed");
  const [dialogBusy, setDialogBusy] = useState(false);
  const actionDialogRef = useRef<HTMLDialogElement>(null);

  // History Drawer state (compact commit log + selected commit files)
  const historyRequest = useRef(0);
  const [branchFilter, setBranchFilter] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [commits, setCommits] = useState<GraphCommitNode[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingCommits, setLoadingCommits] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selectedCommit, setSelectedCommit] = useState<GraphCommitNode | null>(null);
  const [changedFiles, setChangedFiles] = useState<CommitFileChange[]>([]);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [fileFilter, setFileFilter] = useState("");
  const [copiedOid, setCopiedOid] = useState<string | null>(null);

  // Reset on workspace change
  useEffect(() => {
    setRangeStart(null);
    setBranchFilter(null);
    setSearchQuery("");
    setCommits([]);
    setSelectedCommit(null);
    setChangedFiles([]);
    setCommitMenu(null);
    setDialogState(null);
  }, [workspacePath]);

  // Sync native `<dialog>`
  useEffect(() => {
    const dlg = actionDialogRef.current;
    if (!dlg) return;
    if (dialogState && !dlg.open) dlg.showModal();
    else if (!dialogState && dlg.open) dlg.close();
  }, [dialogState]);

  // Dismiss popovers & context menu on outside click / Escape
  useEffect(() => {
    if (!moreOpen && !branchMenuOpen && !commitMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMoreOpen(false);
        setBranchMenuOpen(false);
        setCommitMenu(null);
      }
    };
    const onDown = (e: PointerEvent) => {
      if (moreOpen && moreWrapRef.current && !moreWrapRef.current.contains(e.target as Node)) {
        setMoreOpen(false);
      }
      if (
        branchMenuOpen &&
        branchWrapRef.current &&
        !branchWrapRef.current.contains(e.target as Node)
      ) {
        setBranchMenuOpen(false);
      }
      if (commitMenu) {
        setCommitMenu(null);
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [branchMenuOpen, commitMenu, moreOpen]);

  // Drag-resize drawer height
  useEffect(() => {
    if (!resizing) return;
    const onMove = (e: PointerEvent) => {
      const st = dragStartRef.current;
      if (!st) return;
      setDrawerHeight(Math.min(540, Math.max(170, st.h - (e.clientY - st.y))));
    };
    const onUp = () => {
      setResizing(false);
      dragStartRef.current = null;
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, [resizing]);

  const loadHistory = useCallback(
    async (append = false) => {
      if (!gitStatus || !workspacePath.trim()) {
        setCommits([]);
        setHasMore(false);
        return;
      }
      const request = ++historyRequest.current;
      if (append) setLoadingMore(true);
      else setLoadingCommits(true);
      try {
        const skip = append ? commits.length : 0;
        const page = await riffwaveApi.gitCommitGraphPage(workspacePath, {
          limit: 80,
          skip,
          search: searchQuery.trim() || undefined,
          branch: branchFilter || undefined,
          allRefs: !branchFilter,
        });
        if (request !== historyRequest.current) return;
        setHasMore(page.hasMore);
        if (append) {
          setCommits((prev) => {
            const seen = new Set(prev.map((c) => c.oid));
            const next = [...prev];
            for (const c of page.commits) {
              if (!seen.has(c.oid)) next.push(c);
            }
            return next;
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
        if (request !== historyRequest.current) return;
        if (!append) { setCommits([]); setSelectedCommit(null); }
        onNotify("warn", tr("加载提交历史失败", "Failed to load commit history"), err instanceof Error ? err.message : String(err));
      } finally {
        if (request === historyRequest.current) {
          setLoadingCommits(false);
          setLoadingMore(false);
        }
      }
    },
    [branchFilter, commits.length, gitStatus, onNotify, searchQuery, workspacePath]
  );

  const loadHistoryResetRef = useRef(loadHistory);
  loadHistoryResetRef.current = loadHistory;

  useEffect(() => {
    if (activePanel !== "history" || !gitStatus) return;
    const timer = window.setTimeout(() => {
      void loadHistoryResetRef.current(false);
    }, 120);
    return () => {
      window.clearTimeout(timer);
      historyRequest.current++;
    };
  }, [
    activePanel,
    branchFilter,
    gitStatus?.ahead,
    gitStatus?.behind,
    gitStatus?.branch,
    gitStatus?.headMessage,
    searchQuery,
    workspacePath,
  ]);

  // Load selected commit's changed files
  useEffect(() => {
    if (activePanel !== "history" || !selectedCommit || !workspacePath.trim()) {
      setChangedFiles([]);
      return;
    }
    let cancelled = false;
    setLoadingFiles(true);
    setChangedFiles([]);
    setFileFilter("");
    riffwaveApi
      .gitCommitFiles(workspacePath, selectedCommit.oid)
      .then((files) => {
        if (!cancelled) setChangedFiles(files);
      })
      .catch(() => {
        if (!cancelled) setChangedFiles([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingFiles(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activePanel, selectedCommit?.oid, workspacePath]);

  const headCommitOid = useMemo(
    () => commits.find((c) => c.refs.some((r) => r.kind === "head"))?.oid ?? null,
    [commits]
  );

  const indexByKey = useMemo(() => {
    const map = new Map<string, number>();
    commits.forEach((c, idx) => {
      map.set(c.oid, idx);
      map.set(c.shortOid, idx);
      if (c.oid.length >= 7) map.set(c.oid.slice(0, 7), idx);
    });
    return map;
  }, [commits]);

  const maxLane = useMemo(() => {
    let m = 0;
    for (const c of commits) {
      if (c.lane > m) m = c.lane;
      for (const e of c.parentEdges) {
        if (e.toLane > m) m = e.toLane;
      }
    }
    return m;
  }, [commits]);

  const graphList = useRef<HTMLDivElement>(null);
  const laneStep = Math.min(LANE_STEP, 112 / (maxLane + 1));
  const svgWidth = PAD_L * 2 + (maxLane + 1) * laneStep;
  const svgHeight = Math.max(ROW_H, commits.length * ROW_H);

  const visibleChangedFiles = useMemo(() => {
    const q = fileFilter.trim().toLowerCase();
    return q ? changedFiles.filter((f) => f.path.toLowerCase().includes(q)) : changedFiles;
  }, [changedFiles, fileFilter]);

  const { localBranches, remoteBranches, filteredTags } = useMemo(() => {
    const all = gitStatus?.branches ?? [];
    const q = branchSearch.trim().toLowerCase();
    const filtered = q ? all.filter((b) => b.name.toLowerCase().includes(q)) : all;
    const allTags = gitStatus?.tags ?? [];
    return {
      localBranches: filtered.filter((b) => !b.isRemote),
      remoteBranches: filtered.filter((b) => b.isRemote),
      filteredTags: q ? allTags.filter((t) => t.name.toLowerCase().includes(q)) : allTags,
    };
  }, [branchSearch, gitStatus?.branches, gitStatus?.tags]);

  const openDialog = (next: DockDialogState) => {
    setCommitMenu(null);
    setBranchMenuOpen(false);
    setDialogInput1("");
    setDialogInput2("");
    setDialogChecked(true);
    setResetMode("mixed");
    if (next.kind === "rename_branch") setDialogInput1(next.oldName);
    else if (next.kind === "delete_branch") setDialogChecked(false);
    else if (next.kind === "reword_commit") {
      setDialogInput1(
        next.commit.body ? `${next.commit.subject}\n\n${next.commit.body}` : next.commit.subject
      );
    }
    setDialogState(next);
  };

  const openCommitContextMenu = (commit: GraphCommitNode, rawX: number, rawY: number) => {
    setSelectedCommit(commit);
    setCommitMenu({ commit, x: rawX, y: rawY });
  };

  const refreshAll = useCallback(async () => {
    await onAfterGitMutation();
    if (activePanel === "history") {
      await loadHistoryResetRef.current(false);
    }
  }, [activePanel, onAfterGitMutation]);

  /* ==================== Branch & Tag Actions ==================== */

  const handleCheckout = async (name: string, isRemote: boolean, createNew = false) => {
    if (branchBusy) return;
    setBranchBusy(true);
    try {
      if (isRemote) await riffwaveApi.gitCheckoutRemoteBranch(workspacePath, name);
      else await riffwaveApi.gitCheckoutBranch(workspacePath, name, createNew);
      setBranchMenuOpen(false);
      setSelectedBranchRow(null);
      setNewBranchName("");
      await refreshAll();
      onNotify("success", createNew ? tr("已创建并切换分支", "Branch created & checked out") : tr("已切换分支", "Checked out branch"), name);
    } catch (err) {
      onNotify("error", tr("分支切换失败", "Failed to switch branch"), err instanceof Error ? err.message : String(err));
    } finally {
      setBranchBusy(false);
    }
  };

  const handleMergeBranch = async (branchName: string) => {
    setBranchMenuOpen(false);
    setBranchBusy(true);
    try {
      const res = await riffwaveApi.gitMergeBranch(workspacePath, branchName);
      await refreshAll();
      if (res.status === "conflicted") {
        onNotify("warn", tr(`合并 ${branchName} 存在冲突`, `Merge from ${branchName} has conflicts`), tr(`${res.conflictedFiles.length} 个文件待解决`, `${res.conflictedFiles.length} conflicted files`));
        onChangePanel("conflicts");
      } else {
        onNotify("success", tr(`已合并 ${branchName} 到当前分支`, `Merged ${branchName} into current branch`), res.message || undefined);
      }
    } catch (err) {
      onNotify("error", tr("合并分支失败", "Merge failed"), err instanceof Error ? err.message : String(err));
    } finally {
      setBranchBusy(false);
    }
  };

  const handleRebaseOnto = async (upstreamRef: string) => {
    setBranchMenuOpen(false);
    setBranchBusy(true);
    try {
      const res = await riffwaveApi.gitRebaseOntoBranch(workspacePath, upstreamRef);
      await refreshAll();
      if (res.status === "conflicted") {
        onNotify("warn", tr(`变基到 ${upstreamRef} 产生冲突`, `Rebase onto ${upstreamRef} has conflicts`), tr(`${res.conflictedFiles.length} 个文件`, `${res.conflictedFiles.length} files`));
        onChangePanel("conflicts");
      } else {
        onNotify("success", tr(`已变基到 ${upstreamRef}`, `Rebased onto ${upstreamRef}`), res.message || undefined);
      }
    } catch (err) {
      onNotify("error", tr("变基失败", "Rebase failed"), err instanceof Error ? err.message : String(err));
    } finally {
      setBranchBusy(false);
    }
  };

  const handleTagAction = async (kind: "checkout" | "push" | "delete", tag: GitTagInfo) => {
    setBranchMenuOpen(false);
    try {
      if (kind === "checkout") {
        await riffwaveApi.gitCheckoutDetached(workspacePath, tag.name);
        await refreshAll();
        onNotify("info", tr("已检出标签 (游离 HEAD)", "Checked out tag (detached HEAD)"), tag.name);
      } else if (kind === "push") {
        const msg = await riffwaveApi.gitPushTag(workspacePath, null, tag.name);
        onNotify("success", tr(`已推送标签 ${tag.name}`, `Pushed tag ${tag.name}`), msg || undefined);
      } else {
        await riffwaveApi.gitDeleteTag(workspacePath, tag.name);
        await refreshAll();
        onNotify("warn", tr("已删除本地标签", "Deleted local tag"), tag.name);
      }
    } catch (err) {
      onNotify("error", tr("标签操作失败", "Tag action failed"), err instanceof Error ? err.message : String(err));
    }
  };

  /* ==================== Commit Actions ==================== */

  const handleQuickCommitAction = async (
    kind: "cherry_pick" | "revert" | "checkout_detached" | "uncommit" | "push_up_to" | "export_patch",
    commit: GraphCommitNode
  ) => {
    setCommitMenu(null);
    try {
      if (kind === "cherry_pick") {
        const res = await riffwaveApi.gitCherryPick(workspacePath, commit.oid);
        await refreshAll();
        if (res.status === "conflicted") {
          onNotify("warn", tr("Cherry-Pick 产生冲突", "Cherry-pick has conflicts"), tr(`${res.conflictedFiles.length} 个文件待解决`, `${res.conflictedFiles.length} conflicted files`));
          onChangePanel("conflicts");
        } else {
          onNotify("success", tr("Cherry-Pick 成功", "Cherry-pick succeeded"), commit.shortOid);
        }
      } else if (kind === "revert") {
        const res = await riffwaveApi.gitRevertCommit(workspacePath, commit.oid);
        await refreshAll();
        if (res.status === "conflicted") {
          onNotify("warn", tr("撤销提交产生冲突", "Revert has conflicts"), tr(`${res.conflictedFiles.length} 个文件待解决`, `${res.conflictedFiles.length} conflicted files`));
          onChangePanel("conflicts");
        } else {
          onNotify("success", tr("已生成撤销提交 (Revert)", "Commit reverted"), commit.shortOid);
        }
      } else if (kind === "checkout_detached") {
        await riffwaveApi.gitCheckoutDetached(workspacePath, commit.oid);
        await refreshAll();
        onNotify("info", tr("已以游离 HEAD 检出该提交", "Checked out commit (detached HEAD)"), commit.shortOid);
      } else if (kind === "uncommit") {
        await riffwaveApi.gitUncommitHead(workspacePath);
        await refreshAll();
        onNotify("success", tr("已撤回最近一次提交", "Uncommitted HEAD"), tr("改动保留在暂存区", "Changes kept in staged index"));
      } else if (kind === "push_up_to") {
        const msg = await riffwaveApi.gitPushUpToCommit(workspacePath, commit.oid);
        await refreshAll();
        onNotify("success", tr(`已推送至提交 ${commit.shortOid}`, `Pushed up to ${commit.shortOid}`), msg || undefined);
      } else if (kind === "export_patch") {
        const patch = await riffwaveApi.gitExportCommitPatch(workspacePath, commit.oid);
        await navigator.clipboard.writeText(patch);
        onNotify("success", tr("已复制提交补丁 (.patch) 到剪贴板", "Copied commit patch (.patch) to clipboard"), commit.shortOid);
      }
    } catch (err) {
      onNotify("error", tr("提交操作失败", "Commit action failed"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleSubmitDialog = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dialogState || dialogBusy) return;
    setDialogBusy(true);
    try {
      if (dialogState.kind === "create_branch") {
        const name = dialogInput1.trim();
        if (!name) return;
        await riffwaveApi.gitCreateBranch(workspacePath, name, dialogState.startPoint, dialogChecked);
        await refreshAll();
        onNotify("success", dialogChecked ? tr("已创建并切换分支", "Branch created & checked out") : tr("已创建分支", "Branch created"), name);
      } else if (dialogState.kind === "rename_branch") {
        const nextName = dialogInput1.trim();
        if (!nextName || nextName === dialogState.oldName) return;
        await riffwaveApi.gitRenameBranch(workspacePath, dialogState.oldName, nextName);
        await refreshAll();
        onNotify("success", tr("已重命名分支", "Branch renamed"), `${dialogState.oldName} → ${nextName}`);
      } else if (dialogState.kind === "delete_branch") {
        await riffwaveApi.gitDeleteBranch(workspacePath, dialogState.branchName, dialogChecked);
        if (branchFilter === dialogState.branchName) setBranchFilter(null);
        await refreshAll();
        onNotify("warn", tr("已删除本地分支", "Deleted local branch"), dialogState.branchName);
      } else if (dialogState.kind === "delete_remote_branch") {
        await riffwaveApi.gitDeleteRemoteBranch(workspacePath, dialogState.remote, dialogState.branch);
        await refreshAll();
        onNotify("warn", tr("已删除远程分支", "Deleted remote branch"), dialogState.fullName);
      } else if (dialogState.kind === "create_tag") {
        const tag = dialogInput1.trim();
        if (!tag) return;
        await riffwaveApi.gitCreateTag(
          workspacePath,
          tag,
          dialogState.target,
          dialogInput2.trim() || undefined
        );
        await refreshAll();
        onNotify("success", tr("已创建标签 Tag", "Tag created"), tag);
      } else if (dialogState.kind === "reword_commit") {
        const msg = dialogInput1.trim();
        if (!msg) return;
        await riffwaveApi.gitRewordCommit(workspacePath, dialogState.commit.oid, msg);
        await refreshAll();
        onNotify("success", tr("已修改提交说明", "Commit reworded"), dialogState.commit.shortOid);
      } else if (dialogState.kind === "reset_commit") {
        await riffwaveApi.gitResetTo(workspacePath, dialogState.commit.oid, resetMode);
        await refreshAll();
        onNotify(
          "warn",
          tr(`已 Reset (${resetMode}) 至 ${dialogState.commit.shortOid}`, `Reset (${resetMode}) to ${dialogState.commit.shortOid}`),
          dialogState.commit.subject
        );
      }
      setDialogState(null);
    } catch (err) {
      onNotify("error", tr("Git 操作失败", "Git operation failed"), err instanceof Error ? err.message : String(err));
    } finally {
      setDialogBusy(false);
    }
  };

  const handleRemoteSync = async (action: "fetch" | "pull" | "push") => {
    if (remoteBusy || !gitStatus) return;
    setRemoteBusy(action);
    try {
      const msg = await riffwaveApi.gitRemoteActionV2(workspacePath, { action });
      await refreshAll();
      workbenchNotify("success", tr(`Git ${action.toUpperCase()} 完成`, `Git ${action.toUpperCase()} complete`), msg || undefined, {
        action: { label: tr("查看日志", "View Log"), run: () => openBottomPanel("git-console") },
      });
    } catch (err) {
      workbenchNotify("error", tr(`Git ${action.toUpperCase()} 失败`, `Git ${action.toUpperCase()} failed`), err instanceof Error ? err.message : String(err), {
        action: { label: tr("查看日志", "View Log"), run: () => openBottomPanel("git-console") },
      });
    } finally {
      setRemoteBusy(null);
    }
  };

  const conflictCount = gitStatus?.conflictCount ?? 0;
  const stashCount = gitStatus?.stashes.length ?? 0;
  const ahead = gitStatus?.ahead ?? 0;
  const behind = gitStatus?.behind ?? 0;

  const panelMeta: Record<Exclude<BottomDockPanel, null>, { title: string; short: string; fullView: GitSubView }> = {
    history: { title: tr("提交历史 (Git Log)", "Commit History (Git Log)"), short: tr("提交历史", "History"), fullView: "graph" },
    conflicts: { title: tr("解决合并冲突", "Merge Conflicts"), short: tr("冲突", "Conflicts"), fullView: "conflicts" },
    stash: { title: tr("临时贮藏 (Stash)", "Stash"), short: tr("贮藏", "Stash"), fullView: "stash" },
    checkpoints: { title: tr("安全存档 / Reflog", "Checkpoints / Reflog"), short: tr("存档", "Checkpoints"), fullView: "checkpoints" },
    rebase: { title: tr("整理提交 (Rebase)", "Interactive Rebase"), short: tr("整理提交", "Rebase"), fullView: "rebase" },
    worktrees: { title: tr("多工作树 (Worktrees)", "Worktrees"), short: tr("工作树", "Worktrees"), fullView: "worktrees" },
  };

  const renderBranchRow = (b: GitBranchInfo) => {
    const identity = (b.isRemote ? "remote:" : "local:") + b.name;
    const isCur = !b.isRemote && (b.isCurrent || b.name === gitStatus?.branch);
    const expanded = selectedBranchRow === identity;
    const remoteSlash = b.isRemote ? b.name.indexOf("/") : -1;
    const remoteName = remoteSlash > 0 ? b.name.slice(0, remoteSlash) : "origin";
    const remoteBranchShort = remoteSlash > 0 ? b.name.slice(remoteSlash + 1) : b.name;

    return (
      <div
        key={b.name}
        className="rounded-[var(--radius-sm)] border overflow-hidden transition-colors"
        style={{
          backgroundColor: expanded ? "var(--bg-selected)" : "transparent",
          borderColor: expanded ? "var(--border-default)" : "transparent",
        }}
      >
        <button
          type="button"
          onClick={() => setSelectedBranchRow((prev) => (prev === identity ? null : identity))}
          onDoubleClick={() => {
            if (!isCur) void handleCheckout(b.name, b.isRemote, false);
          }}
          className="w-full flex items-center justify-between gap-2 px-2 py-1.5 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
          title={tr(
            "单击展开分支操作菜单（检出 / 新建 / 合并 / 变基 / 重命名 / 删除）；双击快速检出",
            "Click to expand branch actions (checkout / new / merge / rebase / rename / delete); double-click to checkout"
          )}
        >
          <span className="flex items-center gap-1.5 min-w-0">
            {b.isRemote ? (
              <Globe className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
            ) : (
              <GitBranch
                className="w-3 h-3 shrink-0"
                style={{ color: isCur ? "var(--accent-primary)" : "var(--text-muted)" }}
              />
            )}
            <span
              className="font-mono-code text-footnote truncate"
              style={{
                color: isCur ? "var(--text-primary)" : "var(--text-secondary)",
                fontWeight: isCur ? 600 : 400,
              }}
            >
              <span title={b.name}>{b.name.split("/").pop()}</span>
            </span>
          </span>
          <span className="flex items-center gap-1 shrink-0 text-micro font-mono-code text-[var(--text-muted)]">
            {b.ahead > 0 && <span className="text-[var(--accent-primary)]">↑{b.ahead}</span>}
            {b.behind > 0 && <span className="text-[var(--accent-cyan)]">↓{b.behind}</span>}
            {isCur && <Check className="w-3 h-3 text-[var(--accent-primary)]" />}
            <ChevronRight
              className={`w-3 h-3 transition-transform ${expanded ? "rotate-90 text-[var(--text-primary)]" : ""}`}
            />
          </span>
        </button>

        {/* Full IDEA-Style Inline Branch Action Submenu */}
        {expanded && (
          <div
            className="px-2 py-1.5 border-t space-y-0.5 text-caption"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            {!isCur && (
              <button
                type="button"
                disabled={branchBusy}
                onClick={() => void handleCheckout(b.name, b.isRemote, false)}
                className="w-full text-left px-2 py-1 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer text-[var(--text-primary)] font-medium"
              >
                <Check className="w-3 h-3 text-[var(--accent-primary)]" />
                <span>{b.isRemote ? tr("检出为本地追踪分支 (Checkout)", "Checkout as Tracking Branch") : tr("切换到此分支 (Checkout)", "Checkout")}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() =>
                openDialog({
                  kind: "create_branch",
                  startPoint: b.name,
                  label: b.name,
                })
              }
              className="w-full text-left px-2 py-1 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
            >
              <Plus className="w-3 h-3 text-[var(--status-ok)]" />
              <span>{tr(`基于 ${b.name} 新建分支...`, `New Branch from ${b.name}...`)}</span>
            </button>
            {!isCur && (
              <>
                <button
                  type="button"
                  disabled={branchBusy}
                  onClick={() => {
                    setBranchMenuOpen(false);
                    onReview({ kind: "compare", base: "HEAD", target: b.tipOid || b.name, label: `HEAD → ${b.name}` });
                  }}
                  className="w-full text-left px-2 py-1 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
                >
                  <FileDiff className="w-3 h-3" />{tr("与当前分支比较", "Compare with Current")}
                </button>
                <button
                  type="button"
                  disabled={branchBusy}
                  onClick={() => void handleMergeBranch(b.name)}
                  className="w-full text-left px-2 py-1 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
                >
                  <GitMerge className="w-3 h-3 text-[var(--accent-cyan)]" />
                  <span>{tr(`合并到 ${gitStatus?.branch} (Merge)`, `Merge into ${gitStatus?.branch}`)}</span>
                </button>
                <button
                  type="button"
                  disabled={branchBusy}
                  onClick={() => void handleRebaseOnto(b.name)}
                  className="w-full text-left px-2 py-1 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
                >
                  <ListOrdered className="w-3 h-3 text-[var(--status-warn)]" />
                  <span>{tr(`将 ${gitStatus?.branch} 变基到此分支 (Rebase)`, `Rebase ${gitStatus?.branch} onto This`)}</span>
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => {
                setBranchFilter(b.name);
                setBranchMenuOpen(false);
                onChangePanel("history");
              }}
              className="w-full text-left px-2 py-1 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
            >
              <History className="w-3 h-3 text-[var(--text-secondary)]" />
              <span>{tr("查看此分支提交历史", "Show Branch History")}</span>
            </button>
            {!b.isRemote && (
              <button
                type="button"
                onClick={() => openDialog({ kind: "rename_branch", oldName: b.name })}
                className="w-full text-left px-2 py-1 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <Pencil className="w-3 h-3 text-[var(--text-secondary)]" />
                <span>{tr("重命名分支...", "Rename Branch...")}</span>
              </button>
            )}
            {!isCur && (
              <button
                type="button"
                onClick={() =>
                  b.isRemote
                    ? openDialog({
                        kind: "delete_remote_branch",
                        remote: remoteName,
                        branch: remoteBranchShort,
                        fullName: b.name,
                      })
                    : openDialog({ kind: "delete_branch", branchName: b.name })
                }
                className="w-full text-left px-2 py-1 rounded-[var(--radius-xs)] hover:bg-[var(--status-err-soft)] text-[var(--status-err)] flex items-center gap-2 cursor-pointer"
              >
                <Trash2 className="w-3 h-3" />
                <span>{b.isRemote ? tr("删除远程分支...", "Delete Remote Branch...") : tr("删除本地分支...", "Delete Branch...")}</span>
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="shrink-0 flex flex-col min-w-0 relative z-20">
      {/* ==================== RESIZABLE BOTTOM DRAWER ==================== */}
      {activePanel !== null && (
        <div
          className="flex flex-col border-t min-h-0"
          style={{
            height: drawerHeight,
            backgroundColor: "var(--bg-panel)",
            borderColor: "var(--border-default)",
          }}
        >
          {/* Top Drag Resizer */}
          <div
            onPointerDown={(e) => {
              e.preventDefault();
              dragStartRef.current = { y: e.clientY, h: drawerHeight };
              setResizing(true);
            }}
            className="h-[5px] shrink-0 cursor-row-resize flex items-center justify-center hover:bg-[var(--accent-primary-soft)] transition-colors"
            title={tr("上下拖拽调整底部面板高度", "Drag to resize bottom panel")}
          >
            <div
              className="w-10 h-[2px] rounded-full"
              style={{
                backgroundColor: resizing ? "var(--accent-primary)" : "var(--border-strong)",
              }}
            />
          </div>

          {/* Drawer Header Bar */}
          <div
            className="h-8 px-3 border-b flex items-center justify-between gap-2 shrink-0 select-none"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
          >
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-footnote font-semibold text-[var(--text-primary)] shrink-0">
                {panelMeta[activePanel].title}
              </span>
              {gitRepositories.length >= 2 && (
                <GitRepoPicker
                  repos={gitRepositories}
                  activeRepoRoot={activeGitRepoPath || gitStatus?.repoRoot || ""}
                  scanning={gitReposScanning}
                  hiddenCount={hiddenGitRepoCount}
                  compact
                  onSelect={selectGitRepo}
                  onAddRepo={() => void addGitRepository()}
                  onHideRepo={hideGitRepository}
                  onRestoreHidden={restoreHiddenGitRepositories}
                  onRescan={() => void refreshGitRepositories()}
                />
              )}

              {activePanel === "history" && gitStatus && (
                <>
                  <select
                    value={branchFilter ?? "__ALL__"}
                    onChange={(e) =>
                      setBranchFilter(e.target.value === "__ALL__" ? null : e.target.value)
                    }
                    className="rw-input py-0 px-1.5 h-6 text-caption font-mono-code max-w-[160px]"
                    title={tr("按分支或标签筛选提交记录", "Filter commits by branch or tag")}
                  >
                    <option value="__ALL__">{tr("全部分支 (All Refs)", "All Branches & Tags")}</option>
                    <option value="HEAD">{tr(`仅当前分支 (${gitStatus.branch})`, `Current Branch (${gitStatus.branch})`)}</option>
                    {gitStatus.branches
                      .map((b) => (
                        <option key={b.name} value={b.name}>
                          {b.name}
                        </option>
                      ))}
                    {gitStatus.tags?.map((t) => <option key={t.name} value={`refs/tags/${t.name}`}>{tr("标签 · ", "Tag · ")}{t.name}</option>)}
                  </select>

                  <div className="relative w-[190px] hidden md:block">
                    <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder={tr("搜索提交信息或 SHA...", "Search commits or SHA...")}
                      className="rw-input w-full pl-6 pr-5 py-0 h-6 text-caption"
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        onClick={() => setSearchQuery("")}
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] cursor-pointer"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>

            <div className="flex items-center gap-1 shrink-0">
              {activePanel === "history" && (
                <button
                  type="button"
                  onClick={() => void loadHistory(false)}
                  className="rw-btn rw-btn-ghost p-1"
                  title={tr("刷新提交历史", "Refresh commit history")}
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingCommits ? "animate-spin" : ""}`} />
                </button>
              )}
              <button
                type="button"
                onClick={() => onMaximizeGitView(panelMeta[activePanel].fullView)}
                className="rw-btn py-0.5 px-2 text-caption"
                title={tr("在主区域最大化展开完整 Git 工具视图", "Expand full Git view in main area")}
              >
                <Maximize2 className="w-3 h-3" />
                <span>{tr("主区展开", "Expand")}</span>
              </button>
              <button
                type="button"
                onClick={() => onChangePanel(null)}
                className="rw-btn rw-btn-ghost p-1"
                title={tr("收起底部面板", "Collapse panel")}
              >
                <ChevronDown className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {/* Drawer Content */}
          {activePanel === "history" ? (
            !gitStatus ? (
              <div className="flex-1 flex items-center justify-center text-footnote text-[var(--text-muted)]">
                {tr("当前项目未初始化 Git 仓库。", "No Git repository initialized in this project.")}
              </div>
            ) : (
              <div className="flex-1 flex min-h-0 overflow-hidden">
                {/* LEFT 56%: Compact Commit Graph List (With Full Right-Click Context Menu!) */}
                <div
                  ref={graphList}
                  className="w-[56%] min-w-[300px] border-r overflow-y-auto rw-scroll px-1.5 py-1"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  {loadingCommits ? (
                    <div className="py-8 text-center text-footnote text-[var(--text-muted)]">
                      {tr("正在加载提交历史...", "Loading commit history...")}
                    </div>
                  ) : commits.length === 0 ? (
                    <div className="py-8 text-center text-footnote text-[var(--text-muted)]">
                      {tr("暂无匹配的提交记录", "No matching commits")}
                    </div>
                  ) : (
                    <>
                      <div className="relative" style={{ minHeight: svgHeight }}>
                        <svg
                          width={svgWidth}
                          height={svgHeight}
                          className="absolute left-0 top-0 pointer-events-none"
                          aria-hidden="true"
                        >
                          {commits.map((c, idx) => {
                            const x1 = PAD_L + c.lane * laneStep;
                            const y1 = idx * ROW_H + ROW_H / 2;
                            return c.parentEdges.map((edge, ei) => {
                              const targetIdx =
                                indexByKey.get(edge.parentOid) ??
                                indexByKey.get(edge.parentOid.slice(0, 7));
                              const off = targetIdx === undefined;
                              const x2 = off ? x1 : PAD_L + edge.toLane * laneStep;
                              const y2 = off
                                ? Math.min(svgHeight - 4, y1 + ROW_H * 0.7)
                                : targetIdx * ROW_H + ROW_H / 2;
                              const adjacent = c.oid === selectedCommit?.oid ||
                                (targetIdx !== undefined && commits[targetIdx]?.oid === selectedCommit?.oid);
                              const opacity = adjacent ? 1 : selectedCommit ? 0.32 : 0.78;
                              const stroke =
                                GRAPH_LANE_COLORS[edge.colorIndex % GRAPH_LANE_COLORS.length];
                              if (x1 === x2) {
                                return (
                                  <line
                                    key={`${c.oid}-${ei}`}
                                    x1={x1}
                                    y1={y1}
                                    x2={x2}
                                    y2={y2}
                                    stroke={stroke}
                                    strokeWidth={adjacent ? 2.4 : 1.6}
                                    strokeOpacity={off ? 0.35 : opacity}
                                    strokeDasharray={off ? "3 3" : undefined}
                                  />
                                );
                              }
                              const midY = y1 + (y2 - y1) * 0.5;
                              return (
                                <path
                                  key={`${c.oid}-${ei}`}
                                  d={`M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`}
                                  fill="none"
                                  stroke={stroke}
                                  strokeWidth={adjacent ? 2.4 : 1.6}
                                  strokeOpacity={opacity}
                                />
                              );
                            });
                          })}
                          {commits.map((c, idx) => {
                            const cx = PAD_L + c.lane * laneStep;
                            const cy = idx * ROW_H + ROW_H / 2;
                            const color =
                              GRAPH_LANE_COLORS[c.colorIndex % GRAPH_LANE_COLORS.length];
                            const isSel = c.oid === selectedCommit?.oid;
                            const isHead = c.refs.some((r) => r.kind === "head");
                            return (
                              <g key={`n-${c.oid}`}>
                                {isSel && (
                                  <circle cx={cx} cy={cy} r={5.5} fill={color} fillOpacity={0.22} />
                                )}
                                <circle
                                  cx={cx}
                                  cy={cy}
                                  r={isHead ? 3.8 : 3.1}
                                  fill={isHead ? color : "var(--bg-panel)"}
                                  stroke={color}
                                  strokeWidth={1.8}
                                />
                              </g>
                            );
                          })}
                        </svg>

                        {commits.map((c) => {
                          const isSel = c.oid === selectedCommit?.oid;
                          return (
                            <div
                              key={c.oid}
                              data-commit-row=""
                              aria-current={isSel}
                              onClick={() => setSelectedCommit(c)}
                              onDoubleClick={() => onReview({ kind: "commit", oid: c.oid, parent: c.parents[0], subject: c.subject })}
                              onContextMenu={(e) => {
                                e.preventDefault();
                                openCommitContextMenu(c, e.clientX, e.clientY);
                              }}
                              role="button"
                              tabIndex={0}
                              onKeyDown={(e) => {
                                if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                                  e.preventDefault();
                                  const row = e.key === "ArrowUp" ? e.currentTarget.previousElementSibling : e.currentTarget.nextElementSibling;
                                  if (row instanceof HTMLElement && row.hasAttribute("data-commit-row")) {
                                    row.focus();
                                    row.click();
                                  }
                                  return;
                                }
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  setSelectedCommit(c);
                                }
                              }}
                              className="group w-full text-left flex items-center gap-1.5 pr-1.5 rounded-[var(--radius-sm)] border transition-colors cursor-pointer hover:bg-[var(--bg-hover)]"
                              style={{
                                height: ROW_H,
                                paddingLeft: svgWidth + 4,
                                backgroundColor: isSel ? "var(--bg-selected)" : "transparent",
                                borderColor: isSel ? "var(--border-default)" : "transparent",
                              }}
                              title={tr(
                                `${c.subject}\n${c.shortOid} · ${c.author} · ${c.timestamp}\n右键打开完整提交操作菜单`,
                                `${c.subject}\n${c.shortOid} · ${c.author} · ${c.timestamp}\nRight-click for commit actions`
                              )}
                            >
                              <span className="font-mono-code text-caption text-[var(--accent-cyan)] shrink-0 tabular-nums">
                                {c.shortOid}
                              </span>
                              {c.refs.slice(0, 2).map((ref) => (
                                <span
                                  key={`${ref.kind}-${ref.name}`}
                                  className="rw-badge font-mono-code text-micro py-0 px-1 max-w-[92px] truncate shrink-0"
                                  style={
                                    ref.kind === "head"
                                      ? {
                                          backgroundColor: "var(--accent-primary-soft)",
                                          color: "var(--accent-primary)",
                                        }
                                      : ref.kind === "tag"
                                        ? {
                                            backgroundColor: "var(--status-warn-soft)",
                                            color: "var(--status-warn)",
                                          }
                                        : {
                                            backgroundColor: "var(--bg-inset)",
                                            color: "var(--text-secondary)",
                                          }
                                  }
                                >
                                  {ref.name}
                                </span>
                              ))}
                              <span
                                className="text-footnote truncate flex-1 min-w-0"
                                style={{
                                  color: "var(--text-primary)",
                                  fontWeight: isSel ? 600 : 400,
                                }}
                              >
                                {c.subject}
                              </span>
                              <span className="text-caption text-[var(--text-muted)] shrink-0 hidden lg:inline">
                                {c.author}
                              </span>
                              <span className="text-caption text-[var(--text-muted)] shrink-0 tabular-nums">
                                {c.relativeTime}
                              </span>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  const r = e.currentTarget.getBoundingClientRect();
                                  openCommitContextMenu(c, r.left - 180, r.top - 120);
                                }}
                                className="p-0.5 rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-[var(--text-primary)] opacity-0 group-hover:opacity-100 cursor-pointer shrink-0"
                                title={tr("更多提交操作", "More commit actions")}
                              >
                                <MoreHorizontal className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          );
                        })}
                      </div>

                      {hasMore && (
                        <div className="py-2 text-center">
                          <button
                            type="button"
                            disabled={loadingMore}
                            onClick={() => void loadHistory(true)}
                            className="rw-btn py-0.5 px-3 text-caption"
                          >
                            {loadingMore ? tr("加载中...", "Loading...") : tr("加载更多 (+80)", "Load More (+80)")}
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>

                {/* RIGHT 44%: Selected Commit Changed Files (Click → Upper Main Diff, Icon → Upper Source!) */}
                <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
                  {selectedCommit ? (
                    <>
                      <div
                        className="px-2.5 py-1.5 border-b flex items-center justify-between gap-2 shrink-0"
                        style={{
                          backgroundColor: "var(--bg-inset)",
                          borderColor: "var(--border-subtle)",
                        }}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="text-footnote font-semibold text-[var(--text-primary)] truncate">
                            {selectedCommit.subject}
                          </div>
                          <div className="text-caption text-[var(--text-muted)] flex items-center gap-2">
                            <span className="font-mono-code text-[var(--accent-cyan)]">
                              {selectedCommit.shortOid}
                            </span>
                            <span>{selectedCommit.author}</span>
                            <span className="tabular-nums">{selectedCommit.timestamp}</span>
                          </div>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              void navigator.clipboard.writeText(selectedCommit.oid).catch(() => {});
                              setCopiedOid(selectedCommit.oid);
                              setTimeout(() => setCopiedOid(null), 1500);
                            }}
                            className="rw-btn rw-btn-ghost p-1"
                            title={tr("复制完整 SHA", "Copy full SHA")}
                          >
                            {copiedOid === selectedCommit.oid ? (
                              <Check className="w-3 h-3 text-[var(--status-ok)]" />
                            ) : (
                              <Copy className="w-3 h-3" />
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              const r = e.currentTarget.getBoundingClientRect();
                              openCommitContextMenu(selectedCommit, r.left - 190, r.top - 140);
                            }}
                            className="rw-btn py-0.5 px-2 text-caption"
                            title={tr(
                              "更多提交操作（新建分支 / 打标签 / 拣选 / 改写 / 撤销 / 重置 / 导出补丁）",
                              "More commit actions (new branch / tag / cherry-pick / reword / revert / reset / export patch)"
                            )}
                          >
                            <MoreHorizontal className="w-3 h-3" />
                            <span>{tr("操作", "Actions")}</span>
                          </button>
                        </div>
                      </div>

                      <div
                        className="px-2.5 py-1 border-b flex items-center justify-between gap-2 shrink-0 overflow-x-auto rw-scroll-x text-caption text-[var(--text-muted)]"
                        style={{ borderColor: "var(--border-subtle)" }}
                      >
                        <span className="truncate">
                          {tr(`修改文件 (${changedFiles.length})`, `Changed Files (${changedFiles.length})`)}
                        </span>
                        <GitTreeToggle scope="commit" />
                        <button className="rw-btn text-caption shrink-0" onClick={() => onReview({
                          kind: "commit", oid: selectedCommit.oid, parent: selectedCommit.parents[0], subject: selectedCommit.subject
                        })}>{tr("连续审阅", "Review")}</button>
                        <button className="rw-btn text-caption shrink-0" onClick={() => onReview({
                          kind: "compare", base: selectedCommit.oid, target: "HEAD", label: `${selectedCommit.shortOid} → HEAD`
                        })}>{tr("对比 HEAD", "Compare HEAD")}</button>
                        <button className="rw-btn text-caption shrink-0" onClick={() => setRangeStart(selectedCommit.oid)}
                          title={tr("选定起点，再点击另一条提交比较两端的文件内容", "Set start commit, then select another commit to compare")}>{tr("设为起点", "Set Base")}</button>
                        {changedFiles.length > 5 && (
                          <input
                            type="text"
                            value={fileFilter}
                            onChange={(e) => setFileFilter(e.target.value)}
                            placeholder={tr("筛选文件...", "Filter files...")}
                            className="rw-input py-0 px-1.5 h-5 w-[110px] text-caption"
                          />
                        )}
                      </div>

                      {rangeStart && (
                        <div className="px-2.5 py-1 flex gap-2 items-center bg-[var(--bg-selected)] shrink-0 text-caption">
                          <span className="font-mono-code truncate" title={rangeStart}>
                            {rangeStart.slice(0, 7)} → {rangeStart === selectedCommit.oid ? tr("请选择终点", "Select target") : selectedCommit.shortOid}
                          </span>
                          <button className="rw-btn text-caption ml-auto shrink-0" disabled={rangeStart === selectedCommit.oid}
                            onClick={() => onReview({ kind: "compare", base: rangeStart, target: selectedCommit.oid,
                              label: `${rangeStart.slice(0, 7)} → ${selectedCommit.shortOid}` })}>{tr("比较两端", "Compare")}</button>
                          <button className="rw-btn text-caption" onClick={() => setRangeStart(null)}>{tr("取消", "Cancel")}</button>
                        </div>
                      )}
                      {selectedCommit.parents.length > 0 && (
                        <div className="px-2 py-1 flex items-center gap-2 shrink-0 overflow-x-auto rw-scroll-x border-b border-[var(--border-subtle)]">
                          {selectedCommit.parents.map((oid, i) => {
                            const idx = indexByKey.get(oid);
                            return (
                              <div key={oid} className="flex items-center gap-1 shrink-0">
                                <button className="rw-btn text-caption" disabled={idx === undefined}
                                  title={idx === undefined ? tr("该父提交不在当前列表中", "Parent commit is not in current list") : tr("定位父提交 ", "Jump to parent ") + oid}
                                  onClick={() => {
                                    if (idx === undefined) return;
                                    setSelectedCommit(commits[idx]);
                                    graphList.current?.querySelectorAll<HTMLElement>("[data-commit-row]")[idx]?.scrollIntoView({ block: "nearest" });
                                  }}>{tr(`父 ${i + 1}`, `Parent ${i + 1}`)} · {oid.slice(0, 7)}</button>
                                <button className="rw-btn text-caption" title={tr("对比父提交 ", "Compare with parent ") + oid}
                                  onClick={() => onReview({ kind: "compare", base: oid, target: selectedCommit.oid,
                                    label: `${oid.slice(0, 7)} → ${selectedCommit.shortOid}` })}>{tr("对比", "Compare")}</button>
                              </div>
                            );
                          })}
                        </div>
                      )}

                      <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-1.5 space-y-0.5">
                        {loadingFiles ? (
                          <div className="py-6 text-center text-caption text-[var(--text-muted)]">
                            {tr("正在加载变更文件...", "Loading changed files...")}
                          </div>
                        ) : visibleChangedFiles.length === 0 ? (
                          <div className="py-6 text-center text-caption text-[var(--text-muted)]">
                            {tr("无变更文件", "No changed files")}
                          </div>
                        ) : (
                          <GitFileList files={visibleChangedFiles} scope="commit" controls={false} filter={fileFilter} activePath={visibleChangedFiles.find(cf => activeCommitFileKey === `${selectedCommit.oid}:${cf.path}`)?.path}>
                            {(cf, tree) => {
                              const key = `${selectedCommit.oid}:${cf.path}`;
                              const isActive = activeCommitFileKey === key;
                              const badge = statusBadgeStyle(cf.status);
                              const { dir, name } = splitFilePath(cf.path);
                              return (
                                <div
                                  key={cf.path}
                                  data-git-selected={isActive ? "true" : undefined}
                                  className="group flex items-center gap-1 px-1.5 py-1 rounded-[var(--radius-sm)] border transition-colors hover:bg-[var(--bg-hover)]"
                                  style={{
                                    backgroundColor: isActive ? "var(--bg-selected)" : undefined,
                                    borderColor: isActive ? "var(--border-default)" : "transparent",
                                  }}
                                >
                                  <button
                                    type="button"
                                    onClick={() => onOpenCommitFileDiff(selectedCommit, cf.path)}
                                    className="flex-1 min-w-0 flex items-center justify-between gap-2 text-left cursor-pointer"
                                    aria-label={cf.path}
                                  >
                                    <span className="flex items-center gap-1.5 min-w-0">
                                      <span
                                        className="w-[16px] h-[16px] rounded-[var(--radius-xs)] flex items-center justify-center font-mono-code text-micro font-semibold shrink-0"
                                        style={{ backgroundColor: badge.bg, color: badge.fg }}
                                      >
                                        {badge.label}
                                      </span>
                                      <span
                                        data-git-label=""
                                        className="font-mono-code text-footnote truncate"
                                        style={{
                                          color: "var(--text-primary)",
                                          fontWeight: isActive ? 600 : 500,
                                        }}
                                      >
                                        {name}
                                      </span>
                                      {!tree && dir && (
                                        <span data-git-dir="" className="font-mono-code text-micro text-[var(--text-muted)] truncate">
                                          {dir}
                                        </span>
                                      )}
                                    </span>
                                    <span data-git-row-tail="" className="flex items-center gap-1 font-mono-code text-micro shrink-0 tabular-nums">
                                      {cf.isBinary ? (
                                        <span className="text-[var(--text-muted)]">BIN</span>
                                      ) : (
                                        <>
                                          {cf.additions > 0 && (
                                            <span style={{ color: "var(--status-ok)" }}>
                                              +{cf.additions}
                                            </span>
                                          )}
                                          {cf.deletions > 0 && (
                                            <span style={{ color: "var(--status-err)" }}>
                                              -{cf.deletions}
                                            </span>
                                          )}
                                        </>
                                      )}
                                    </span>
                                  </button>
                                  <button
                                    type="button"
                                    data-git-row-tail=""
                                    data-git-action=""
                                    onClick={() => onOpenSourceFile(cf.path)}
                                    className="p-1 rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-[var(--accent-primary)] hover:bg-[var(--bg-elevated)] opacity-0 group-hover:opacity-100 cursor-pointer shrink-0"
                                    title={tr("直接在上方主区打开当前源文件", "Open source file in editor")}
                                  >
                                    <ExternalLink className="w-3 h-3" />
                                  </button>
                                </div>
                              );
                            }}
                          </GitFileList>
                        )}
                      </div>
                    </>
                  ) : (
                    <div className="flex-1 flex items-center justify-center text-footnote text-[var(--text-muted)]">
                      {tr("选择左侧一条提交查看修改的文件（右键提交支持完整 Git 操作）", "Select a commit to view changed files (right-click for Git actions)")}
                    </div>
                  )}
                </div>
              </div>
            )
          ) : (
            <div className="flex-1 flex min-h-0 overflow-hidden">
              <Suspense
                fallback={
                  <div className="flex-1 flex items-center justify-center text-footnote text-[var(--text-muted)]">
                    {tr("正在加载 Git 视图...", "Loading Git view...")}
                  </div>
                }
              >
                <LazyGitProWorkspace
                  embeddedSubView={panelMeta[activePanel].fullView}
                  hideToolbar
                  isVisible={isWorkspaceVisible}
                />
              </Suspense>
            </div>
          )}
        </div>
      )}

      {/* ==================== BOTTOM MENU BAR (portaled into StatusBar when visible) ==================== */}
      {(() => {
        const dockControls = (
          <>
            {/* Core Bottom Drawer Toggles */}
            <div className="flex items-center gap-0.5 min-w-0">
              <button
                type="button"
                onClick={() => onChangePanel(activePanel === "history" ? null : "history")}
                className="flex items-center gap-1 h-[22px] px-1.5 rounded-[var(--radius-xs)] text-caption font-sans font-medium transition-colors cursor-pointer hover:bg-[var(--bg-hover)] whitespace-nowrap"
                style={
                  activePanel === "history"
                    ? { backgroundColor: "var(--bg-selected)", color: "var(--accent-primary)" }
                    : { color: "var(--text-secondary)" }
                }
                title={tr("打开/收起底部提交历史（Git Log），在上方主区随时对比 Diff 并跳转源码", "Toggle bottom Commit History (Git Log)")}
              >
                <GitCommitHorizontal className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden md:inline">{tr("提交历史", "History")}</span>
                {activePanel === "history" ? (
                  <ChevronDown className="w-3 h-3" />
                ) : (
                  <ChevronUp className="w-3 h-3 opacity-60" />
                )}
              </button>

              {conflictCount > 0 && (
                <button
                  type="button"
                  onClick={() => onChangePanel(activePanel === "conflicts" ? null : "conflicts")}
                  className="flex items-center gap-1 h-[22px] px-1.5 rounded-[var(--radius-xs)] text-caption font-sans font-semibold cursor-pointer whitespace-nowrap"
                  style={{
                    backgroundColor: "var(--status-err-soft)",
                    color: "var(--status-err)",
                  }}
                  title={tr("解决当前合并冲突", "Resolve merge conflicts")}
                >
                  <AlertTriangle className="w-3 h-3 shrink-0" />
                  <span>{tr(`冲突 (${conflictCount})`, `Conflicts (${conflictCount})`)}</span>
                </button>
              )}

              {/* Upward Popover for Power Git Tools */}
              <div ref={moreWrapRef} className="relative">
                <button
                  type="button"
                  onClick={() => {
                    setMoreOpen((v) => !v);
                    setBranchMenuOpen(false);
                  }}
                  className="flex items-center gap-1 h-[22px] px-1.5 rounded-[var(--radius-xs)] text-caption font-sans font-medium transition-colors cursor-pointer hover:bg-[var(--bg-hover)] whitespace-nowrap"
                  style={
                    activePanel && activePanel !== "history" && activePanel !== "conflicts"
                      ? { backgroundColor: "var(--bg-selected)", color: "var(--accent-primary)" }
                      : { color: "var(--text-muted)" }
                  }
                  title={tr("更多版本管理工具（贮藏、安全存档、整理提交、多工作树、全屏工作台）", "More Git tools (Stash, Checkpoints, Rebase, Worktrees, Full View)")}
                >
                  <MoreHorizontal className="w-3.5 h-3.5" />
                  <span className={renderInStatusBar ? "hidden xl:inline" : ""}>
                    {activePanel && activePanel !== "history" && activePanel !== "conflicts"
                      ? panelMeta[activePanel].short
                      : tr("Git 工具", "Git Tools")}
                  </span>
                </button>

                {moreOpen && (
                  <div
                    className={`absolute ${renderInStatusBar ? "right-0" : "left-0"} bottom-8 w-[276px] rounded-[var(--radius-md)] border p-1.5 z-50 rw-popover space-y-0.5 font-sans`}
                    style={{
                      backgroundColor: "var(--bg-elevated)",
                      borderColor: "var(--border-default)",
                      boxShadow: "var(--shadow-popover)",
                    }}
                  >
                    <div className="px-2 py-1 text-caption font-semibold text-[var(--text-muted)]">
                      {tr("进阶版本管理工具", "Advanced Git Tools")}
                    </div>
                    {[
                      {
                        id: "stash" as const,
                        label: tr("临时贮藏 (Stash)", "Stash"),
                        desc: tr("暂存手头改动，方便切分支或拉代码", "Shelve changes before switching branches"),
                        icon: Archive,
                        badge: stashCount,
                      },
                      {
                        id: "checkpoints" as const,
                        label: tr("安全存档 / Reflog", "Checkpoints / Reflog"),
                        desc: tr("历史操作快照，随时回溯防误操作", "Snapshot history to safely undo mistakes"),
                        icon: History,
                        badge: checkpointsCount,
                      },
                      {
                        id: "rebase" as const,
                        label: tr("整理提交 (Rebase)", "Interactive Rebase"),
                        desc: tr("合并、改写或重排最近几次提交", "Squash, reword, or reorder recent commits"),
                        icon: ListOrdered,
                        badge: 0,
                      },
                      {
                        id: "worktrees" as const,
                        label: tr("多工作树 (Worktrees)", "Worktrees"),
                        desc: tr("同仓库多目录并行开发不同分支", "Work on multiple branches in parallel directories"),
                        icon: FolderGit2,
                        badge: 0,
                      },
                    ].map((item) => {
                      const Icon = item.icon;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => {
                            onChangePanel(item.id);
                            setMoreOpen(false);
                          }}
                          className="w-full text-left px-2 py-1.5 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] flex items-start gap-2 cursor-pointer"
                        >
                          <Icon className="w-3.5 h-3.5 text-[var(--text-secondary)] shrink-0 mt-0.5" />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-2 text-footnote font-medium text-[var(--text-primary)]">
                              <span>{item.label}</span>
                              {item.badge > 0 && (
                                <span
                                  className="px-1.5 rounded-full text-micro font-mono-code tabular-nums"
                                  style={{ backgroundColor: "var(--bg-hover)", color: "var(--text-secondary)" }}
                                >
                                  {item.badge}
                                </span>
                              )}
                            </div>
                            <div className="text-micro text-[var(--text-muted)]">{item.desc}</div>
                          </div>
                        </button>
                      );
                    })}
                    <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />
                    <button
                      type="button"
                      onClick={() => {
                        setMoreOpen(false);
                        onMaximizeGitView("graph");
                      }}
                      className="w-full text-left px-2 py-1.5 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] flex items-center gap-2 text-footnote font-medium text-[var(--accent-primary)] cursor-pointer"
                    >
                      <Maximize2 className="w-3.5 h-3.5 shrink-0" />
                      <span>{tr("打开全屏 Git 工作台", "Open Full Git Workspace")}</span>
                    </button>
                  </div>
                )}
              </div>
            </div>

            {/* Right: Unified Repo + Branch/Tag Popover + Fetch / Pull / Push */}
            {gitStatus && (() => {
              const hasMultiRepo = gitRepositories.length >= 2;
              const normTarget = (activeGitRepoPath || gitStatus.repoRoot || "").replace(/\\/g, "/").toLowerCase();
              const activeRepo = hasMultiRepo
                ? gitRepositories.find((r) => r.repoRoot.replace(/\\/g, "/").toLowerCase() === normTarget) ?? gitRepositories[0]
                : null;
              const filteredRepos = repoSearch.trim()
                ? gitRepositories.filter((r) => {
                    const q = repoSearch.trim().toLowerCase();
                    return (
                      r.name.toLowerCase().includes(q) ||
                      r.branch.toLowerCase().includes(q) ||
                      (r.relPath ?? "").toLowerCase().includes(q)
                    );
                  })
                : gitRepositories;

              return (
              <div className="flex items-center gap-1 shrink-0">
                <div ref={branchWrapRef} className="relative">
                  <button
                    type="button"
                    onClick={() => {
                      setBranchSearch("");
                      setRepoSearch("");
                      setSelectedBranchRow(null);
                      setSelectedTagRow(null);
                      setBranchMenuOpen((v) => !v);
                      setMoreOpen(false);
                    }}
                    className="flex items-center gap-1 h-[22px] px-1.5 rounded-[var(--radius-xs)] border text-caption font-mono-code transition-colors cursor-pointer hover:bg-[var(--bg-hover)]"
                    style={{
                      backgroundColor: branchMenuOpen ? "var(--bg-selected)" : "var(--bg-elevated)",
                      borderColor: "var(--border-subtle)",
                      color: "var(--text-primary)",
                    }}
                    title={
                      activeRepo
                        ? tr(
                            `${activeRepo.name} · ${gitStatus.branch}（点击切换仓库或管理分支/标签）`,
                            `${activeRepo.name} · ${gitStatus.branch} (Click to switch repository or manage branches/tags)`
                          )
                        : tr(
                            `当前分支：${gitStatus.branch}（点击管理分支：检出 / 新建 / 合并 / 变基 / 重命名 / 删除 / 标签）`,
                            `Current branch: ${gitStatus.branch} (Click to manage branches & tags)`
                          )
                    }
                  >
                    {activeRepo ? (
                      <FolderGit2 className="w-3 h-3 text-[var(--accent-primary)] shrink-0" />
                    ) : (
                      <GitBranch className="w-3 h-3 text-[var(--accent-primary)] shrink-0" />
                    )}
                    {activeRepo && (
                      <>
                        <span className="max-w-[84px] truncate font-medium">{activeRepo.name}</span>
                        <span className="text-[var(--text-muted)]">·</span>
                      </>
                    )}
                    <span className="max-w-[96px] truncate">{gitStatus.branch}</span>
                    {activeRepo && activeRepo.changeCount > 0 && (
                      <span
                        className="px-1 rounded-full text-micro tabular-nums leading-[14px]"
                        style={{
                          backgroundColor:
                            activeRepo.conflictCount > 0
                              ? "var(--status-err-soft)"
                              : "var(--accent-primary-soft)",
                          color:
                            activeRepo.conflictCount > 0
                              ? "var(--status-err)"
                              : "var(--accent-primary)",
                        }}
                      >
                        {activeRepo.changeCount}
                      </span>
                    )}
                    <ChevronDown className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                  </button>

                  {branchMenuOpen && (
                    <div
                      className="absolute right-0 bottom-8 w-[356px] max-w-[92vw] rounded-[var(--radius-md)] border p-2.5 z-50 rw-popover space-y-2 font-sans"
                      style={{
                        backgroundColor: "var(--bg-elevated)",
                        borderColor: "var(--border-default)",
                        boxShadow: "var(--shadow-popover)",
                      }}
                    >
                      {hasMultiRepo ? (
                        <div className="flex items-center justify-between gap-2">
                          <div
                            className="flex items-center p-0.5 rounded-[var(--radius-sm)] border flex-1"
                            style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
                            role="tablist"
                          >
                            <button
                              type="button"
                              role="tab"
                              aria-selected={branchPopoverTab === "branches"}
                              onClick={() => setBranchPopoverTab("branches")}
                              className="flex-1 flex items-center justify-center gap-1 py-1 px-2 rounded-[var(--radius-xs)] text-caption cursor-pointer transition-colors"
                              style={{
                                backgroundColor: branchPopoverTab === "branches" ? "var(--bg-elevated)" : "transparent",
                                color: branchPopoverTab === "branches" ? "var(--text-primary)" : "var(--text-muted)",
                                fontWeight: branchPopoverTab === "branches" ? 600 : 500,
                              }}
                            >
                              <GitBranch className="w-3 h-3" />
                              <span>{tr("分支与标签", "Branches & Tags")}</span>
                            </button>
                            <button
                              type="button"
                              role="tab"
                              aria-selected={branchPopoverTab === "repos"}
                              onClick={() => setBranchPopoverTab("repos")}
                              className="flex-1 flex items-center justify-center gap-1 py-1 px-2 rounded-[var(--radius-xs)] text-caption cursor-pointer transition-colors"
                              style={{
                                backgroundColor: branchPopoverTab === "repos" ? "var(--bg-elevated)" : "transparent",
                                color: branchPopoverTab === "repos" ? "var(--text-primary)" : "var(--text-muted)",
                                fontWeight: branchPopoverTab === "repos" ? 600 : 500,
                              }}
                            >
                              <FolderGit2 className="w-3 h-3" />
                              <span>{tr(`仓库 (${gitRepositories.length})`, `Repos (${gitRepositories.length})`)}</span>
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-caption font-semibold text-[var(--text-secondary)]">
                            {tr("分支与标签管理（单击展开操作 · 双击检出）", "Branches & Tags (Click for actions · Double-click to checkout)")}
                          </span>
                        </div>
                      )}

                      {hasMultiRepo && branchPopoverTab === "repos" ? (
                        <div className="space-y-2">
                          <div className="relative">
                            <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                            <input
                              autoFocus
                              type="text"
                              value={repoSearch}
                              onChange={(e) => setRepoSearch(e.target.value)}
                              placeholder={tr("搜索仓库名、路径或分支...", "Search repos, paths, or branches...")}
                              className="rw-input w-full pl-6 pr-6 py-1 text-footnote"
                            />
                            {repoSearch && (
                              <button
                                type="button"
                                onClick={() => setRepoSearch("")}
                                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] cursor-pointer"
                              >
                                <X className="w-3 h-3" />
                              </button>
                            )}
                          </div>

                          <div className="max-h-[280px] overflow-y-auto rw-scroll space-y-0.5 pr-0.5">
                            {filteredRepos.length === 0 ? (
                              <div className="py-6 text-center text-caption text-[var(--text-muted)]">
                                {tr("无匹配仓库", "No matching repositories")}
                              </div>
                            ) : (
                              filteredRepos.map((repo) => {
                                const isActive =
                                  repo.repoRoot.replace(/\\/g, "/").toLowerCase() === normTarget;
                                return (
                                  <div
                                    key={repo.repoRoot}
                                    className="group flex items-center justify-between gap-2 px-2 py-1.5 rounded-[var(--radius-sm)] transition-colors hover:bg-[var(--bg-hover)]"
                                    style={
                                      isActive
                                        ? { backgroundColor: "var(--bg-selected)" }
                                        : undefined
                                    }
                                  >
                                    <button
                                      type="button"
                                      onClick={() => {
                                        selectGitRepo(repo.repoRoot);
                                        setBranchPopoverTab("branches");
                                      }}
                                      className="flex-1 min-w-0 text-left cursor-pointer space-y-0.5"
                                    >
                                      <div className="flex items-center gap-1.5 min-w-0">
                                        <FolderGit2
                                          className="w-3.5 h-3.5 shrink-0"
                                          style={{
                                            color: isActive
                                              ? "var(--accent-primary)"
                                              : "var(--text-muted)",
                                          }}
                                        />
                                        <span
                                          className="font-mono-code text-footnote truncate text-[var(--text-primary)]"
                                          style={{ fontWeight: isActive ? 600 : 500 }}
                                        >
                                          {repo.name}
                                        </span>
                                        {isActive && (
                                          <Check className="w-3 h-3 text-[var(--accent-primary)] shrink-0" />
                                        )}
                                      </div>
                                      <div className="pl-5 flex items-center gap-2 text-micro font-mono-code text-[var(--text-muted)] truncate">
                                        <span className="truncate">{repo.branch}</span>
                                        {(repo.ahead > 0 || repo.behind > 0) && (
                                          <span className="tabular-nums shrink-0">
                                            ↑{repo.ahead} ↓{repo.behind}
                                          </span>
                                        )}
                                        {repo.relPath && (
                                          <span className="truncate opacity-75">{repo.relPath}</span>
                                        )}
                                      </div>
                                    </button>
                                    <div className="flex items-center gap-1 shrink-0">
                                      {repo.conflictCount > 0 && (
                                        <span
                                          className="px-1.5 rounded-full text-micro font-mono-code tabular-nums"
                                          style={{
                                            backgroundColor: "var(--status-err-soft)",
                                            color: "var(--status-err)",
                                          }}
                                        >
                                          {repo.conflictCount}
                                        </span>
                                      )}
                                      {repo.changeCount > 0 && (
                                        <span
                                          className="px-1.5 rounded-full text-micro font-mono-code tabular-nums"
                                          style={{
                                            backgroundColor: "var(--accent-primary-soft)",
                                            color: "var(--accent-primary)",
                                          }}
                                        >
                                          {repo.changeCount}
                                        </span>
                                      )}
                                      {!isActive && (
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            hideGitRepository(repo.repoRoot);
                                          }}
                                          className="p-0.5 rounded opacity-0 group-hover:opacity-100 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-active)] cursor-pointer"
                                          title={tr("隐藏此仓库", "Hide repository")}
                                        >
                                          <X className="w-3 h-3" />
                                        </button>
                                      )}
                                    </div>
                                  </div>
                                );
                              })
                            )}
                          </div>

                          <div
                            className="pt-2 border-t flex items-center justify-between gap-2 text-caption"
                            style={{ borderColor: "var(--border-subtle)" }}
                          >
                            <button
                              type="button"
                              onClick={() => void addGitRepository()}
                              className="rw-btn rw-btn-ghost py-1 px-2 text-caption"
                            >
                              <Plus className="w-3 h-3" />
                              <span>{tr("添加仓库", "Add Repo")}</span>
                            </button>
                            <div className="flex items-center gap-1">
                              {hiddenGitRepoCount > 0 && (
                                <button
                                  type="button"
                                  onClick={restoreHiddenGitRepositories}
                                  className="rw-btn rw-btn-ghost py-1 px-2 text-caption"
                                >
                                  {tr(`恢复 (${hiddenGitRepoCount})`, `Restore (${hiddenGitRepoCount})`)}
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={gitReposScanning}
                                onClick={() => void refreshGitRepositories()}
                                className="rw-btn rw-btn-ghost py-1 px-2 text-caption"
                              >
                                <RefreshCw className={`w-3 h-3 ${gitReposScanning ? "animate-spin" : ""}`} />
                                <span>{tr("重新扫描", "Rescan")}</span>
                              </button>
                            </div>
                          </div>
                        </div>
                      ) : (
                        <>
                      <div className="relative">
                        <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                          autoFocus
                          type="text"
                          value={branchSearch}
                          onChange={(e) => setBranchSearch(e.target.value)}
                          placeholder={tr("搜索本地分支、远程分支或标签...", "Search local/remote branches or tags...")}
                          className="rw-input w-full pl-6 pr-6 py-1 text-footnote"
                        />
                        {branchSearch && (
                          <button
                            type="button"
                            onClick={() => setBranchSearch("")}
                            className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] cursor-pointer"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        )}
                      </div>

                      <div className="max-h-[300px] overflow-y-auto rw-scroll space-y-2 pr-0.5">
                        <div className="space-y-0.5">
                          <div className="px-1.5 text-caption font-semibold text-[var(--text-muted)] flex items-center justify-between">
                            <span>{tr("本地分支 Local", "Local Branches")}</span>
                            <span className="font-mono-code tabular-nums">{localBranches.length}</span>
                          </div>
                          <BranchTree branches={localBranches} search={branchSearch} render={renderBranchRow} />
                        </div>

                        {remoteBranches.length > 0 && (
                          <div
                            className="pt-1.5 border-t space-y-0.5"
                            style={{ borderColor: "var(--border-subtle)" }}
                          >
                            <div className="px-1.5 text-caption font-semibold text-[var(--text-muted)] flex items-center justify-between">
                              <span>{tr("远程分支 Remote", "Remote Branches")}</span>
                              <span className="font-mono-code tabular-nums">{remoteBranches.length}</span>
                            </div>
                            {remoteBranches.length > 0 && <BranchTree branches={remoteBranches} search={branchSearch} render={renderBranchRow} />}
                          </div>
                        )}

                        {filteredTags.length > 0 && (
                          <div
                            className="pt-1.5 border-t space-y-0.5"
                            style={{ borderColor: "var(--border-subtle)" }}
                          >
                            <div className="px-1.5 text-caption font-semibold text-[var(--text-muted)] flex items-center justify-between">
                              <span>{tr("标签 Tags", "Tags")}</span>
                              <span className="font-mono-code tabular-nums">{filteredTags.length}</span>
                            </div>
                            {filteredTags.map((t) => {
                              const expanded = selectedTagRow === t.name;
                              return (
                                <div
                                  key={t.name}
                                  className="rounded-[var(--radius-sm)] border overflow-hidden"
                                  style={{
                                    backgroundColor: expanded ? "var(--bg-selected)" : "transparent",
                                    borderColor: expanded ? "var(--border-default)" : "transparent",
                                  }}
                                >
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setSelectedTagRow((prev) => (prev === t.name ? null : t.name))
                                    }
                                    className="w-full flex items-center justify-between gap-2 px-2 py-1 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
                                  >
                                    <span className="flex items-center gap-1.5 min-w-0">
                                      <Tag className="w-3 h-3 text-[var(--status-warn)] shrink-0" />
                                      <span className="font-mono-code text-caption truncate">{t.name}</span>
                                    </span>
                                    <span className="font-mono-code text-micro text-[var(--text-muted)]">
                                      {t.shortOid}
                                    </span>
                                  </button>
                                  {expanded && (
                                    <div
                                      className="px-2 py-1 border-t flex items-center gap-1.5 text-caption"
                                      style={{
                                        backgroundColor: "var(--bg-panel)",
                                        borderColor: "var(--border-subtle)",
                                      }}
                                    >
                                      <button
                                        type="button"
                                        onClick={() => void handleTagAction("checkout", t)}
                                        className="rw-btn py-0.5 px-2 text-caption"
                                      >
                                        {tr("检出", "Checkout")}
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => void handleTagAction("push", t)}
                                        className="rw-btn py-0.5 px-2 text-caption"
                                      >
                                        {tr("推送远端", "Push")}
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => void handleTagAction("delete", t)}
                                        className="rw-btn rw-btn-danger py-0.5 px-2 text-caption ml-auto"
                                      >
                                        {tr("删除", "Delete")}
                                      </button>
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>

                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (newBranchName.trim()) {
                            void handleCheckout(newBranchName.trim(), false, true);
                          }
                        }}
                        className="pt-2 border-t flex items-center gap-1.5"
                        style={{ borderColor: "var(--border-subtle)" }}
                      >
                        <input
                          type="text"
                          value={newBranchName}
                          onChange={(e) => setNewBranchName(e.target.value)}
                          placeholder={tr("基于当前 HEAD 新建分支...", "New branch from HEAD...")}
                          className="rw-input flex-1 py-1 text-caption font-mono-code"
                        />
                        <button
                          type="submit"
                          disabled={!newBranchName.trim() || branchBusy}
                          className="rw-btn rw-btn-primary py-1 px-2.5 text-caption"
                        >
                          <Plus className="w-3 h-3" />
                          <span>{tr("新建", "Create")}</span>
                        </button>
                      </form>
                        </>
                      )}
                    </div>
                  )}
                </div>

                <div
                  className="flex items-center rounded-[var(--radius-xs)] border overflow-hidden text-caption"
                  style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-elevated)" }}
                >
                  <button
                    type="button"
                    disabled={remoteBusy !== null}
                    onClick={() => void handleRemoteSync("fetch")}
                    className="flex items-center gap-1 h-[22px] px-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                    title={tr("拉取远端更新信息 (Fetch)", "Fetch from remote")}
                  >
                    <RefreshCw className={`w-3 h-3 ${remoteBusy === "fetch" ? "animate-spin" : ""}`} />
                  </button>
                  <button
                    type="button"
                    disabled={remoteBusy !== null}
                    onClick={() => void handleRemoteSync("pull")}
                    className="flex items-center gap-1 h-[22px] px-1.5 border-l text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                    style={{ borderColor: "var(--border-subtle)" }}
                    title={tr(`拉取远端代码 (Pull，落后 ${behind})`, `Pull from remote (${behind} behind)`)}
                  >
                    <CloudDownload className="w-3 h-3 text-[var(--accent-cyan)]" />
                    <span className="font-mono-code tabular-nums text-caption">↓{behind}</span>
                  </button>
                  <button
                    type="button"
                    disabled={remoteBusy !== null}
                    onClick={() => void handleRemoteSync("push")}
                    className="flex items-center gap-1 h-[22px] px-1.5 border-l text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                    style={{ borderColor: "var(--border-subtle)" }}
                    title={tr(`推送本地提交 (Push，领先 ${ahead})`, `Push to remote (${ahead} ahead)`)}
                  >
                    <CloudUpload className="w-3 h-3 text-[var(--accent-primary)]" />
                    <span className="font-mono-code tabular-nums text-caption">↑{ahead}</span>
                  </button>
                </div>
              </div>
              );
            })()}
          </>
        );

        if (renderInStatusBar && statusBarGitSlot) {
          return createPortal(dockControls, statusBarGitSlot);
        }

        if (preferences.showStatusBar) {
          return null;
        }

        return (
          <div
            className="h-[28px] px-2.5 border-t flex items-center justify-between gap-2 select-none shrink-0"
            style={{
              backgroundColor: "var(--bg-panel)",
              borderColor: "var(--border-subtle)",
            }}
          >
            {dockControls}
          </div>
        );
      })()}

      {/* ==================== COMMIT RIGHT-CLICK CONTEXT MENU ==================== */}
      {commitMenu &&
        typeof document !== "undefined" &&
        createPortal(
        <div
          ref={commitMenuRef}
          onPointerDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
          className="fixed z-[120] w-[244px] max-h-[calc(100vh-16px)] overflow-y-auto rw-scroll rounded-[var(--radius-md)] border p-1.5 space-y-0.5 rw-popover text-footnote"
          style={{
            left: commitMenuPos?.left ?? commitMenu.x,
            top: commitMenuPos?.top ?? commitMenu.y,
            visibility: commitMenuPos ? "visible" : "hidden",
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-default)",
            boxShadow: "var(--shadow-popover)",
          }}
        >
          <div
            className="px-2 py-1 border-b mb-1 flex items-center justify-between gap-2 text-caption"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            <span className="font-mono-code text-[var(--accent-cyan)] font-semibold">
              {commitMenu.commit.shortOid}
            </span>
            <span className="text-[var(--text-muted)] truncate">{commitMenu.commit.subject}</span>
          </div>

          <button
            type="button"
            onClick={() =>
              openDialog({
                kind: "create_branch",
                startPoint: commitMenu.commit.oid,
                label: `${commitMenu.commit.shortOid} (${commitMenu.commit.subject.slice(0, 24)})`,
              })
            }
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <GitBranch className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
            <span>{tr("在此提交新建分支...", "New Branch from Here...")}</span>
          </button>

          <button
            type="button"
            onClick={() =>
              openDialog({
                kind: "create_tag",
                target: commitMenu.commit.oid,
                label: commitMenu.commit.shortOid,
              })
            }
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <Tag className="w-3.5 h-3.5 text-[var(--status-warn)]" />
            <span>{tr("在此提交打标签 (Tag)...", "Create Tag Here...")}</span>
          </button>

          <button
            type="button"
            onClick={() => void handleQuickCommitAction("checkout_detached", commitMenu.commit)}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <Crosshair className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
            <span>{tr("检出此提交 (游离 HEAD)", "Checkout Commit (Detached HEAD)")}</span>
          </button>

          <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />

          <button
            type="button"
            onClick={() => void handleQuickCommitAction("cherry_pick", commitMenu.commit)}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <GitCommitHorizontal className="w-3.5 h-3.5 text-[var(--status-ok)]" />
            <span>{tr("拣选到当前分支 (Cherry-Pick)", "Cherry-Pick to Current Branch")}</span>
          </button>

          <button
            type="button"
            onClick={() => openDialog({ kind: "reword_commit", commit: commitMenu.commit })}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <Pencil className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />
            <span>{tr("修改提交说明 (Reword)...", "Reword Commit...")}</span>
          </button>

          <button
            type="button"
            onClick={() => void handleQuickCommitAction("revert", commitMenu.commit)}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <Undo2 className="w-3.5 h-3.5 text-[var(--status-warn)]" />
            <span>{tr("撤销此提交 (Revert)", "Revert Commit")}</span>
          </button>

          <button
            type="button"
            onClick={() => openDialog({ kind: "reset_commit", commit: commitMenu.commit })}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--status-err-soft)] text-[var(--status-err)] flex items-center gap-2 cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>{tr("重置当前分支到此提交 (Reset)...", "Reset Current Branch to Here...")}</span>
          </button>

          {commitMenu.commit.oid === headCommitOid && (
            <button
              type="button"
              onClick={() => void handleQuickCommitAction("uncommit", commitMenu.commit)}
              className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
            >
              <Undo2 className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
              <span>{tr("撤回最近提交 (Uncommit HEAD)", "Uncommit HEAD")}</span>
            </button>
          )}

          <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />

          <button
            type="button"
            onClick={() => {
              setCommitMenu(null);
              onMaximizeGitView("rebase", commitMenu.commit.oid);
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <ListOrdered className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
            <span>{tr("以此提交为基点整理后续提交 (Rebase)", "Interactive Rebase from Here")}</span>
          </button>

          <button
            type="button"
            onClick={() => void handleQuickCommitAction("push_up_to", commitMenu.commit)}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <CloudUpload className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
            <span>{tr("推送到此次提交 (Push up to)", "Push up to Here")}</span>
          </button>

          <button
            type="button"
            onClick={() => void handleQuickCommitAction("export_patch", commitMenu.commit)}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <FileDiff className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
            <span>{tr("复制补丁 (.patch)", "Copy Patch (.patch)")}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(commitMenu.commit.oid).catch(() => {});
              setCommitMenu(null);
              onNotify("info", tr("已复制完整 SHA", "Copied full SHA"), commitMenu.commit.shortOid);
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <Copy className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
            <span>{tr("复制完整 SHA", "Copy Full SHA")}</span>
          </button>
        </div>,
        document.body
      )}

      {/* ==================== NATIVE <dialog> FOR BRANCH & COMMIT OPERATIONS ==================== */}
      <dialog
        ref={actionDialogRef}
        onCancel={(e) => {
          e.preventDefault();
          if (!dialogBusy) setDialogState(null);
        }}
        onClick={(e) => {
          if (e.target === actionDialogRef.current && !dialogBusy) setDialogState(null);
        }}
        className="rw-dialog w-[440px] max-w-[92vw] p-0 rounded-[var(--radius-lg)] border overflow-hidden"
        style={{
          backgroundColor: "var(--bg-elevated)",
          borderColor: "var(--border-default)",
          color: "var(--text-primary)",
        }}
      >
        {dialogState && (
          <form onSubmit={(e) => void handleSubmitDialog(e)} className="p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-body font-semibold m-0">
                {dialogState.kind === "create_branch" && tr("新建分支", "Create Branch")}
                {dialogState.kind === "rename_branch" && tr("重命名分支", "Rename Branch")}
                {dialogState.kind === "delete_branch" && tr("删除本地分支", "Delete Local Branch")}
                {dialogState.kind === "delete_remote_branch" && tr("删除远程分支", "Delete Remote Branch")}
                {dialogState.kind === "create_tag" && tr("创建标签 (Tag)", "Create Tag")}
                {dialogState.kind === "reword_commit" && tr("修改提交说明 (Reword)", "Reword Commit")}
                {dialogState.kind === "reset_commit" && tr("重置当前分支到此提交 (Reset)", "Reset Branch to Commit")}
              </h3>
              <button
                type="button"
                disabled={dialogBusy}
                onClick={() => setDialogState(null)}
                className="rw-btn rw-btn-ghost p-1"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {dialogState.kind === "create_branch" && (
              <div className="space-y-2.5">
                <div className="text-footnote text-[var(--text-muted)]">
                  {tr("起点：", "Start point: ")}<span className="font-mono-code text-[var(--accent-cyan)]">{dialogState.label}</span>
                </div>
                <input
                  autoFocus
                  type="text"
                  value={dialogInput1}
                  onChange={(e) => setDialogInput1(e.target.value)}
                  placeholder={tr("例如：feat/new-feature", "e.g. feat/new-feature")}
                  className="rw-input w-full py-1.5 px-2.5 font-mono-code text-footnote"
                />
                <label className="flex items-center gap-2 text-footnote cursor-pointer">
                  <input
                    type="checkbox"
                    checked={dialogChecked}
                    onChange={(e) => setDialogChecked(e.target.checked)}
                  />
                  <span>{tr("创建后立即切换到新分支", "Checkout new branch immediately")}</span>
                </label>
              </div>
            )}

            {dialogState.kind === "rename_branch" && (
              <div className="space-y-2">
                <div className="text-footnote text-[var(--text-muted)]">
                  {tr("原名称：", "Current name: ")}<span className="font-mono-code">{dialogState.oldName}</span>
                </div>
                <input
                  autoFocus
                  type="text"
                  value={dialogInput1}
                  onChange={(e) => setDialogInput1(e.target.value)}
                  placeholder={tr("输入新的分支名", "Enter new branch name")}
                  className="rw-input w-full py-1.5 px-2.5 font-mono-code text-footnote"
                />
              </div>
            )}

            {dialogState.kind === "delete_branch" && (
              <div className="space-y-2.5">
                <div className="text-footnote text-[var(--text-secondary)]">
                  {tr("确认删除本地分支 ", "Delete local branch ")}
                  <code className="font-mono-code font-semibold">{dialogState.branchName}</code>
                  {tr("？", "?")}
                </div>
                <label className="flex items-center gap-2 text-footnote text-[var(--status-warn)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={dialogChecked}
                    onChange={(e) => setDialogChecked(e.target.checked)}
                  />
                  <span>{tr("强制删除未合并分支 (-D)", "Force delete unmerged branch (-D)")}</span>
                </label>
              </div>
            )}

            {dialogState.kind === "delete_remote_branch" && (
              <div className="text-footnote text-[var(--status-err)] leading-relaxed">
                {lang === "en" ? (
                  <>
                    Warning: This will permanently delete branch{" "}
                    <code className="font-mono-code font-semibold">{dialogState.branch}</code> from remote{" "}
                    <code className="font-mono-code">{dialogState.remote}</code>. Confirm to proceed.
                  </>
                ) : (
                  <>
                    警告：即将从远端 <code className="font-mono-code">{dialogState.remote}</code> 永久删除分支{" "}
                    <code className="font-mono-code font-semibold">{dialogState.branch}</code>，请确认操作。
                  </>
                )}
              </div>
            )}

            {dialogState.kind === "create_tag" && (
              <div className="space-y-2">
                <div className="text-footnote text-[var(--text-muted)]">
                  {tr("目标提交：", "Target commit: ")}<span className="font-mono-code text-[var(--accent-cyan)]">{dialogState.label}</span>
                </div>
                <input
                  autoFocus
                  type="text"
                  value={dialogInput1}
                  onChange={(e) => setDialogInput1(e.target.value)}
                  placeholder={tr("标签名，如 v1.2.0", "Tag name, e.g. v1.2.0")}
                  className="rw-input w-full py-1.5 px-2.5 font-mono-code text-footnote"
                />
                <textarea
                  value={dialogInput2}
                  onChange={(e) => setDialogInput2(e.target.value)}
                  rows={2}
                  placeholder={tr("可选：附注说明（留空则创建轻量标签）", "Optional: annotation message (leave blank for lightweight tag)")}
                  className="rw-input w-full py-1.5 px-2.5 text-footnote resize-none"
                />
              </div>
            )}

            {dialogState.kind === "reword_commit" && (
              <div className="space-y-2">
                <div className="text-footnote text-[var(--text-muted)]">
                  {tr("提交：", "Commit: ")}<span className="font-mono-code text-[var(--accent-cyan)]">{dialogState.commit.shortOid}</span>
                </div>
                <textarea
                  autoFocus
                  value={dialogInput1}
                  onChange={(e) => setDialogInput1(e.target.value)}
                  rows={4}
                  className="rw-input w-full py-1.5 px-2.5 text-footnote leading-relaxed"
                />
              </div>
            )}

            {dialogState.kind === "reset_commit" && (
              <div className="space-y-2">
                <div className="text-footnote text-[var(--text-muted)]">
                  {tr("目标：", "Target: ")}<span className="font-mono-code text-[var(--accent-cyan)]">{dialogState.commit.shortOid}</span>{" "}
                  · {dialogState.commit.subject}
                </div>
                {(
                  [
                    { id: "soft", label: tr("Soft（最安全）", "Soft (Safest)"), desc: tr("回退指针，改动全部保留在暂存区", "Move HEAD; keep all changes staged") },
                    { id: "mixed", label: tr("Mixed（默认）", "Mixed (Default)"), desc: tr("回退指针，改动保留在工作区未暂存", "Move HEAD; keep changes unstaged in working tree") },
                    { id: "hard", label: tr("Hard（危险）", "Hard (Destructive)"), desc: tr("丢弃之后所有本地修改与未提交代码", "Discard all subsequent local and uncommitted changes") },
                  ] as const
                ).map((opt) => (
                  <label
                    key={opt.id}
                    className="flex items-start gap-2 p-2 rounded-[var(--radius-sm)] border cursor-pointer"
                    style={{
                      backgroundColor: resetMode === opt.id ? "var(--bg-selected)" : "var(--bg-panel)",
                      borderColor:
                        resetMode === opt.id
                          ? opt.id === "hard"
                            ? "var(--status-err)"
                            : "var(--accent-primary)"
                          : "var(--border-subtle)",
                    }}
                  >
                    <input
                      type="radio"
                      name="dockResetMode"
                      checked={resetMode === opt.id}
                      onChange={() => setResetMode(opt.id)}
                      className="mt-0.5"
                    />
                    <div>
                      <div className="text-footnote font-medium">{opt.label}</div>
                      <div className="text-caption text-[var(--text-muted)]">{opt.desc}</div>
                    </div>
                  </label>
                ))}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2 border-t" style={{ borderColor: "var(--border-subtle)" }}>
              <button
                type="button"
                disabled={dialogBusy}
                onClick={() => setDialogState(null)}
                className="rw-btn text-footnote"
              >
                {tr("取消", "Cancel")}
              </button>
              <button
                type="submit"
                disabled={dialogBusy}
                className={`rw-btn text-footnote ${
                  dialogState.kind === "delete_branch" ||
                  dialogState.kind === "delete_remote_branch" ||
                  (dialogState.kind === "reset_commit" && resetMode === "hard")
                    ? "rw-btn-danger"
                    : "rw-btn-primary"
                }`}
              >
                {dialogBusy ? tr("执行中...", "Running...") : tr("确认执行", "Confirm")}
              </button>
            </div>
          </form>
        )}
      </dialog>
    </div>
  );
}

// 目录按完整引用路径分组，搜索时展开所有命中项，当前分支所在目录优先。
interface BranchGroup {
  children: Map<string, BranchGroup>;
  leaves: GitBranchInfo[];
  current: boolean;
  count: number;
}

function BranchTree({ branches, search, render }: {
  branches: GitBranchInfo[];
  search: string;
  render: (branch: GitBranchInfo) => React.ReactNode;
}) {
  const root = useMemo(() => {
    const group = (): BranchGroup => ({ children: new Map(), leaves: [], current: false, count: 0 });
    const tree = group();
    for (const branch of branches) {
      let node = tree;
      for (const segment of branch.name.split("/").slice(0, -1)) {
        if (!node.children.has(segment)) node.children.set(segment, group());
        node = node.children.get(segment)!;
        node.current ||= branch.isCurrent;
        node.count++;
      }
      node.leaves.push(branch);
    }
    return tree;
  }, [branches]);
  const draw = (node: BranchGroup, depth: number): React.ReactNode => (
    <>
      {node.leaves.filter((b) => b.isCurrent).map(render)}
      {[...node.children].sort(([a, x], [b, y]) => Number(y.current) - Number(x.current) || a.localeCompare(b))
        .map(([name, child]) => (
          <details key={name} open={!!search.trim() || child.current || depth === 0}>
            <summary className="cursor-pointer px-2 py-1 text-footnote font-mono-code hover:bg-[var(--bg-hover)]">
              {name}/ <span className="text-[var(--text-muted)]">{child.count}</span>
            </summary>
            <div className="ml-2 pl-1 border-l border-[var(--border-subtle)]">{draw(child, depth + 1)}</div>
          </details>
        ))}
      {node.leaves.filter((b) => !b.isCurrent).map(render)}
    </>
  );
  return <>{draw(root, 0)}</>;
}
