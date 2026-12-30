import { GitFileList, GitTreeToggle, useGitFileOrder } from "./GitFileList";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Skeleton } from "@/components/ui";
import { useI18n } from "@/lib/i18n";
import type { RiffDiffViewHandle } from "../code-diff/RiffDiffView";

const LazyRiffDiffView = lazy(() =>
  import("../code-diff/RiffDiffView").then((m) => ({ default: m.RiffDiffView }))
);
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Calendar,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  CloudUpload,
  Columns2,
  Copy,
  Crosshair,
  FileCode2,
  FileDiff,
  Filter,
  Folder,
  FolderTree,
  GitBranch,
  GitCommitHorizontal,
  GitCompareArrows,
  GitMerge,
  Globe,
  History,
  Layers,
  ListOrdered,
  ListTree,
  Maximize2,
  MoreHorizontal,
  Pencil,
  Plus,
  RotateCcw,
  Rows2,
  Search,
  Star,
  Tag,
  Trash2,
  Undo2,
  User,
  WrapText,
  Wrench,
  X,
} from "lucide-react";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  CommitFileChange,
  GitBranchInfo,
  GitFileDiff,
  GitRepoStatus,
  GitTagInfo,
  GraphCommitNode,
} from "@/types/riffwave";
import { type DiffBlockNavInfo } from "./DiffViewerCanvas";
import {
  GRAPH_LANE_COLORS,
  splitFilePath,
  statusBadgeStyle,
  type DiffDisplayOptions,
  type DiffViewMode,
} from "./types";

export interface CommitGraphFilterState {
  search: string;
  author: string;
  path: string;
  branch: string | null;
  since: string;
  until: string;
  firstParent: boolean;
  noMerges: boolean;
  regexSearch: boolean;
  caseSensitive: boolean;
}

interface CommitGraphViewProps {
  workspacePath: string;
  gitStatus: GitRepoStatus;
  leftPaneOpen: boolean;
  commits: GraphCommitNode[];
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  filters: CommitGraphFilterState;
  onFiltersChange: (next: CommitGraphFilterState) => void;
  diffOptions: DiffDisplayOptions;
  onDiffOptionsChange: (opts: DiffDisplayOptions) => void;
  onLoadMore: () => Promise<void>;
  selectedCommit: GraphCommitNode | null;
  onSelectCommit: (commit: GraphCommitNode) => void;
  onCheckoutBranch: (branchName: string, createNew: boolean) => Promise<void>;
  onCreateBranchAt: (branchName: string, startPoint: string, checkout: boolean) => Promise<void>;
  onCheckoutDetached: (target: string) => Promise<void>;
  onCheckoutRemoteBranch: (remoteBranch: string) => Promise<void>;
  onDeleteBranch: (branchName: string, force: boolean) => Promise<void>;
  onDeleteRemoteBranch: (remote: string, branch: string) => Promise<void>;
  onRenameBranch: (oldName: string, newName: string) => Promise<void>;
  onMergeBranch: (branchName: string) => Promise<void>;
  onRebaseOntoBranch: (upstreamRef: string) => Promise<void>;
  onCreateTag: (name: string, target: string, message?: string) => Promise<void>;
  onDeleteTag: (name: string) => Promise<void>;
  onPushTag: (tagName?: string) => Promise<void>;
  onCherryPick: (oid: string) => Promise<void>;
  onRevertCommit: (oid: string) => Promise<void>;
  onResetTo: (target: string, mode: "soft" | "mixed" | "hard") => Promise<void>;
  onUncommitHead: () => Promise<void>;
  onRewordCommit: (oid: string, newMessage: string) => Promise<void>;
  onDropCommits: (oids: string[]) => Promise<void>;
  onSquashCommits: (oids: string[], combinedMessage: string) => Promise<void>;
  onCommitFixup: (targetOid: string, squashMode: boolean) => Promise<void>;
  onPushUpToCommit: (oid: string) => Promise<void>;
  onExportCommitPatch: (oid: string) => Promise<void>;
  onStartInteractiveRebase: (baseRef: string) => void;
  onOpenFileHistory: (filePath: string, tab: "history" | "blame") => void;
  onOpenChanges?: () => void;
  isVisible?: boolean;
}

const ROW_HEIGHT = 42;
const LANE_STEP = 14;
const PAD_LEFT = 12;
const FAV_BRANCHES_KEY = "rw.git.favBranches.v1";

type ContextMenuState =
  | { kind: "commit"; commit: GraphCommitNode; x: number; y: number }
  | { kind: "branch"; branch: GitBranchInfo; x: number; y: number }
  | { kind: "tag"; tag: GitTagInfo; x: number; y: number };

type InlineActionDialog =
  | { kind: "create_branch"; startPoint: string; label: string }
  | { kind: "rename_branch"; oldName: string }
  | { kind: "create_tag"; target: string; label: string }
  | { kind: "reset_commit"; commit: GraphCommitNode }
  | { kind: "delete_branch"; branchName: string }
  | { kind: "delete_remote_branch"; remote: string; branch: string; fullName: string }
  | { kind: "reword_commit"; commit: GraphCommitNode }
  | { kind: "squash_commits"; commits: GraphCommitNode[] }
  | { kind: "drop_commits"; commits: GraphCommitNode[] };

interface CompareState {
  title: string;
  baseRef: string;
  targetRef: string | null;
}

interface BranchGroup {
  prefix: string | null;
  items: GitBranchInfo[];
}

function groupBranchesByPrefix(branches: GitBranchInfo[], enabled: boolean): BranchGroup[] {
  if (!enabled) return [{ prefix: null, items: branches }];
  const map = new Map<string, GitBranchInfo[]>();
  const root: GitBranchInfo[] = [];
  for (const b of branches) {
    const slash = b.name.indexOf("/");
    if (slash > 0) {
      const prefix = b.name.slice(0, slash);
      const list = map.get(prefix) ?? [];
      list.push(b);
      map.set(prefix, list);
    } else {
      root.push(b);
    }
  }
  const out: BranchGroup[] = [];
  if (root.length > 0) out.push({ prefix: null, items: root });
  for (const [prefix, items] of Array.from(map.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    out.push({ prefix, items });
  }
  return out;
}

function loadFavBranches(workspacePath: string): string[] {
  try {
    const raw = localStorage.getItem(`${FAV_BRANCHES_KEY}:${workspacePath}`);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function CommitGraphView({
  workspacePath,
  gitStatus,
  leftPaneOpen,
  commits,
  hasMore,
  loading,
  loadingMore,
  filters,
  onFiltersChange,
  diffOptions,
  onDiffOptionsChange,
  onLoadMore,
  selectedCommit,
  onSelectCommit,
  onCheckoutBranch,
  onCreateBranchAt,
  onCheckoutDetached,
  onCheckoutRemoteBranch,
  onDeleteBranch,
  onDeleteRemoteBranch,
  onRenameBranch,
  onMergeBranch,
  onRebaseOntoBranch,
  onCreateTag,
  onDeleteTag,
  onPushTag,
  onCherryPick,
  onRevertCommit,
  onResetTo,
  onUncommitHead,
  onRewordCommit,
  onDropCommits,
  onSquashCommits,
  onCommitFixup,
  onPushUpToCommit,
  onExportCommitPatch,
  onStartInteractiveRebase,
  onOpenFileHistory,
  onOpenChanges,
  isVisible = true,
}: CommitGraphViewProps) {
  const { tr } = useI18n();
  // Pure-Diff 2-Column Layout:
  // Left Column = Top Branch Switcher + Upper Commit Graph + Lower Changed Files List (vertically resizable)
  // Right Workspace = 100% Full-Height Side-by-Side Diff with ↑/↓ Change Block Navigation!
  const [leftColWidth, setLeftColWidth] = useState(372);
  const [filesDrawerHeight, setFilesDrawerHeight] = useState(210);
  const [filesDrawerOpen, setFilesDrawerOpen] = useState(true);
  const [resizing, setResizing] = useState<"leftCol" | "filesH" | null>(null);
  const resizeStartRef = useRef<{ x: number; y: number; size: number } | null>(null);

  const monacoDiffRef = useRef<RiffDiffViewHandle>(null);
  const [diffBlockNav, setDiffBlockNav] = useState<DiffBlockNavInfo>({
    total: 0,
    activeIndex: 0,
    activeLine: null,
  });
  const [monacoLeftText, setMonacoLeftText] = useState("");
  const [monacoRightText, setMonacoRightText] = useState("");
  const [loadingMonacoTexts, setLoadingMonacoTexts] = useState(false);
  const loadedMonacoKeyRef = useRef("");

  // Branch/Ref Dropdown Popover inside Left Column Header
  const [refDropdownOpen, setRefDropdownOpen] = useState(false);
  const [refSearch, setRefSearch] = useState("");
  const refDropdownWrapRef = useRef<HTMLDivElement>(null);

  const [bodyExpanded, setBodyExpanded] = useState(false);
  const [fileSearch, setFileSearch] = useState("");
  const [fullscreenDiffOpen, setFullscreenDiffOpen] = useState(false);
  const [copiedOid, setCopiedOid] = useState<string | null>(null);
  const [showAdvancedFilters, setShowAdvancedFilters] = useState(false);
  const [softWrap, setSoftWrap] = useState(true);

  // Branch tree grouping & favorites inside the dropdown
  const [groupBranchesByDir, setGroupBranchesByDir] = useState(true);
  const [favBranches, setFavBranches] = useState<string[]>(() => loadFavBranches(workspacePath));
  const [treeCollapsed, setTreeCollapsed] = useState<Record<string, boolean>>({});

  // Multi-select commits (`Ctrl+Click` / `Shift+Click`)
  const [selectedOids, setSelectedOids] = useState<string[]>([]);
  const graphScrollRef = useRef<HTMLDivElement>(null);

  // Context Menu & Dialogs
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const [inlineDialog, setInlineDialog] = useState<InlineActionDialog | null>(null);
  const [dialogInput1, setDialogInput1] = useState("");
  const [dialogInput2, setDialogInput2] = useState("");
  const [dialogChecked, setDialogChecked] = useState(true);
  const [dialogBusy, setDialogBusy] = useState(false);

  // Changed Files & Right Side-by-Side Diff (Default = Side-by-Side Split!)
  const [compareState, setCompareState] = useState<CompareState | null>(null);
  const [changedFiles, setChangedFiles] = useState<CommitFileChange[]>([]);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [selectedDiffFile, setSelectedDiffFile] = useState<string>("");
  const [selectedFileDiff, setSelectedFileDiff] = useState<GitFileDiff | null>(null);
  const [, setLoadingDiff] = useState(false);
  const [diffMode, setDiffMode] = useState<DiffViewMode>("split");

  const actionDialogRef = useRef<HTMLDialogElement>(null);
  const fullscreenDialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    setFavBranches(loadFavBranches(workspacePath));
    setSelectedOids([]);
    setCompareState(null);
    setInlineDialog(null);
    setCtxMenu(null);
    setFullscreenDiffOpen(false);
    setRefDropdownOpen(false);
    setFileSearch("");
    setMonacoLeftText("");
    setMonacoRightText("");
    loadedMonacoKeyRef.current = "";
  }, [workspacePath]);

  useEffect(() => {
    setBodyExpanded(false);
    setFileSearch("");
  }, [selectedCommit?.oid]);

  const toggleFavBranch = (name: string) => {
    setFavBranches((prev) => {
      const next = prev.includes(name) ? prev.filter((x) => x !== name) : [...prev, name];
      try {
        localStorage.setItem(`${FAV_BRANCHES_KEY}:${workspacePath}`, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  };

  // Drag resize handlers
  useEffect(() => {
    if (!resizing) return;
    const onMove = (e: PointerEvent) => {
      const start = resizeStartRef.current;
      if (!start) return;
      if (resizing === "leftCol") {
        setLeftColWidth(Math.min(580, Math.max(290, start.size + (e.clientX - start.x))));
      } else if (resizing === "filesH") {
        // Bottom section of Left Column: dragging upward increases files list height
        setFilesDrawerHeight(Math.min(440, Math.max(96, start.size - (e.clientY - start.y))));
      }
    };
    const onUp = () => {
      setResizing(null);
      resizeStartRef.current = null;
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, [resizing]);

  // Dismiss Ref Dropdown on click-outside / Esc
  useEffect(() => {
    if (!refDropdownOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setRefDropdownOpen(false);
      }
    };
    const onDown = (e: PointerEvent) => {
      if (
        refDropdownWrapRef.current &&
        !refDropdownWrapRef.current.contains(e.target as Node) &&
        !ctxMenu
      ) {
        setRefDropdownOpen(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onDown, true);
    };
  }, [ctxMenu, refDropdownOpen]);

  useEffect(() => {
    const dlg = actionDialogRef.current;
    if (!dlg) return;
    if (inlineDialog && !dlg.open) dlg.showModal();
    else if (!inlineDialog && dlg.open) dlg.close();
  }, [inlineDialog]);

  useEffect(() => {
    const dlg = fullscreenDialogRef.current;
    if (!dlg) return;
    if (fullscreenDiffOpen && !dlg.open) dlg.showModal();
    else if (!fullscreenDiffOpen && dlg.open) dlg.close();
  }, [fullscreenDiffOpen]);

  useEffect(() => {
    if (!ctxMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCtxMenu(null);
    };
    const onPointerDown = () => setCtxMenu(null);
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [ctxMenu]);

  // Keyboard Up/Down commit navigation
  useEffect(() => {
    if (!isVisible || commits.length === 0 || inlineDialog || fullscreenDiffOpen || refDropdownOpen) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      const curIdx = selectedCommit ? commits.findIndex((c) => c.oid === selectedCommit.oid) : -1;
      const nextIdx =
        e.key === "ArrowDown"
          ? Math.min(commits.length - 1, curIdx + 1)
          : Math.max(0, curIdx <= 0 ? 0 : curIdx - 1);
      if (nextIdx >= 0 && commits[nextIdx] && commits[nextIdx].oid !== selectedCommit?.oid) {
        e.preventDefault();
        setCompareState(null);
        setSelectedOids([commits[nextIdx].oid]);
        onSelectCommit(commits[nextIdx]);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    commits,
    fullscreenDiffOpen,
    inlineDialog,
    isVisible,
    onSelectCommit,
    refDropdownOpen,
    selectedCommit,
  ]);

  const multiSelectedCommits = useMemo(() => {
    if (selectedOids.length < 2) return [];
    const set = new Set(selectedOids);
    return commits.filter((c) => set.has(c.oid));
  }, [commits, selectedOids]);

  const effectiveCompare: CompareState | null = useMemo(() => {
    if (compareState) return compareState;
    if (multiSelectedCommits.length === 2) {
      const newer = multiSelectedCommits[0];
      const older = multiSelectedCommits[1];
      return {
        title: tr(`双提交对比 ${older.shortOid} → ${newer.shortOid}`, `Compare ${older.shortOid} → ${newer.shortOid}`),
        baseRef: older.oid,
        targetRef: newer.oid,
      };
    }
    return null;
  }, [compareState, multiSelectedCommits, tr]);

  // Fetch real changed files
  useEffect(() => {
    if (!workspacePath) {
      setChangedFiles([]);
      setSelectedDiffFile("");
      setSelectedFileDiff(null);
      return;
    }

    let cancelled = false;
    setLoadingFiles(true);
    setSelectedDiffFile("");
    setSelectedFileDiff(null);

    const promise = effectiveCompare
      ? riffwaveApi.gitCompareRefsFiles(
          workspacePath,
          effectiveCompare.baseRef,
          effectiveCompare.targetRef
        )
      : selectedCommit
        ? riffwaveApi.gitCommitFiles(workspacePath, selectedCommit.oid)
        : Promise.resolve([]);

    promise
      .then((files) => {
        if (cancelled) return;
        setChangedFiles(files);
        if (files.length > 0) setSelectedDiffFile(files[0].path);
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
  }, [effectiveCompare, selectedCommit, workspacePath]);

  // Fetch real file diff with options
  useEffect(() => {
    if (!workspacePath || !selectedDiffFile) {
      setSelectedFileDiff(null);
      return;
    }
    let cancelled = false;
    setLoadingDiff(true);

    const promise = effectiveCompare
      ? riffwaveApi.gitCompareRefsFileDiff(
          workspacePath,
          effectiveCompare.baseRef,
          effectiveCompare.targetRef,
          selectedDiffFile
        )
      : selectedCommit
        ? riffwaveApi.gitCommitFileDiff(
            workspacePath,
            selectedCommit.oid,
            selectedDiffFile,
            diffOptions
          )
        : Promise.resolve(null);

    promise
      .then((diff) => {
        if (!cancelled) setSelectedFileDiff(diff);
      })
      .catch(() => {
        if (!cancelled) setSelectedFileDiff(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingDiff(false);
      });

    return () => {
      cancelled = true;
    };
  }, [diffOptions, effectiveCompare, selectedCommit, selectedDiffFile, workspacePath]);

  const repoRoot = gitStatus.repoRoot || workspacePath;
  const monacoModelKey = effectiveCompare
    ? `${repoRoot}::cmp::${effectiveCompare.baseRef}::${effectiveCompare.targetRef ?? "WT"}::${selectedDiffFile}`
    : `${repoRoot}::commit::${selectedCommit?.oid ?? ""}::${selectedDiffFile}`;

  // Load real left & right full texts when Monaco diff mode is active
  useEffect(() => {
    if (
      !repoRoot ||
      !selectedDiffFile ||
      (!effectiveCompare && !selectedCommit) ||
      selectedFileDiff?.isBinary
    ) {
      return;
    }

    let cancelled = false;
    setLoadingMonacoTexts(true);

    const run = async () => {
      if (effectiveCompare) {
        const [leftRes, rightRes] = await Promise.allSettled([
          riffwaveApi.gitShowFile(repoRoot, effectiveCompare.baseRef, selectedDiffFile),
          effectiveCompare.targetRef
            ? riffwaveApi.gitShowFile(repoRoot, effectiveCompare.targetRef, selectedDiffFile)
            : riffwaveApi
                .readFullFileText(repoRoot, selectedDiffFile)
                .then((r) => r.content ?? ""),
        ]);
        if (cancelled) return;
        setMonacoLeftText(
          leftRes.status === "fulfilled" && leftRes.value !== null ? leftRes.value : ""
        );
        setMonacoRightText(
          rightRes.status === "fulfilled" && rightRes.value !== null ? rightRes.value : ""
        );
      } else if (selectedCommit) {
        const parentOid = selectedCommit.parents[0];
        const [leftRes, rightRes] = await Promise.allSettled([
          parentOid
            ? riffwaveApi.gitShowFile(repoRoot, parentOid, selectedDiffFile)
            : Promise.resolve(null),
          riffwaveApi.gitShowFile(repoRoot, selectedCommit.oid, selectedDiffFile),
        ]);
        if (cancelled) return;
        setMonacoLeftText(
          leftRes.status === "fulfilled" && leftRes.value !== null ? leftRes.value : ""
        );
        setMonacoRightText(
          rightRes.status === "fulfilled" && rightRes.value !== null ? rightRes.value : ""
        );
      }
      loadedMonacoKeyRef.current = monacoModelKey;
    };

    void run().finally(() => {
      if (!cancelled) setLoadingMonacoTexts(false);
    });

    return () => {
      cancelled = true;
    };
  }, [effectiveCompare, monacoModelKey, repoRoot, selectedCommit, selectedDiffFile, selectedFileDiff?.isBinary]);

  const { maxLane, indexByKey } = useMemo(() => {
    let max = 0;
    const map = new Map<string, number>();
    commits.forEach((c, idx) => {
      if (c.lane > max) max = c.lane;
      c.parentEdges.forEach((e) => {
        if (e.fromLane > max) max = e.fromLane;
        if (e.toLane > max) max = e.toLane;
      });
      map.set(c.oid, idx);
      map.set(c.shortOid, idx);
      map.set(c.oid.slice(0, 7), idx);
    });
    return { maxLane: max, indexByKey: map };
  }, [commits]);

  const visibleChangedFiles = useMemo(() => {
    const q = fileSearch.trim().toLowerCase();
    if (!q) return changedFiles;
    return changedFiles.filter((f) => f.path.toLowerCase().includes(q));
  }, [changedFiles, fileSearch]);

  const navigableFiles = useGitFileOrder(visibleChangedFiles, "commit");
  const currentFileIdx = navigableFiles.findIndex((f) => f.path === selectedDiffFile);
  const stepSelectedFile = (delta: -1 | 1) => {
    const count = navigableFiles.length;
    if (!count) return;
    const start = currentFileIdx < 0 && delta < 0 ? 0 : currentFileIdx;
    setSelectedDiffFile(navigableFiles[(start + delta + count) % count].path);
  };

  const refQuery = refSearch.trim().toLowerCase();
  const localBranches = useMemo(
    () =>
      gitStatus.branches.filter(
        (b) => !b.isRemote && (!refQuery || b.name.toLowerCase().includes(refQuery))
      ),
    [gitStatus.branches, refQuery]
  );
  const remoteBranches = useMemo(
    () =>
      gitStatus.branches.filter(
        (b) => b.isRemote && (!refQuery || b.name.toLowerCase().includes(refQuery))
      ),
    [gitStatus.branches, refQuery]
  );
  const tags = useMemo(
    () =>
      (gitStatus.tags ?? []).filter(
        (t) => !refQuery || t.name.toLowerCase().includes(refQuery)
      ),
    [gitStatus.tags, refQuery]
  );
  const headCommitOid = commits.find((c) => c.refs.some((r) => r.kind === "head"))?.oid ?? null;

  const favoriteBranchItems = useMemo(
    () =>
      gitStatus.branches.filter(
        (b) => favBranches.includes(b.name) && (!refQuery || b.name.toLowerCase().includes(refQuery))
      ),
    [favBranches, gitStatus.branches, refQuery]
  );
  const localBranchGroups = useMemo(
    () => groupBranchesByPrefix(localBranches, groupBranchesByDir),
    [groupBranchesByDir, localBranches]
  );
  const remoteBranchGroups = useMemo(
    () => groupBranchesByPrefix(remoteBranches, groupBranchesByDir),
    [groupBranchesByDir, remoteBranches]
  );

  const svgWidth = Math.max(42, PAD_LEFT + (maxLane + 1) * LANE_STEP + 8);
  const svgHeight = Math.max(ROW_HEIGHT, commits.length * ROW_HEIGHT);

  const openMenuAt = useCallback((state: ContextMenuState) => {
    const clampedX = Math.min(state.x, window.innerWidth - 252);
    const clampedY = Math.min(state.y, window.innerHeight - 380);
    setCtxMenu({ ...state, x: Math.max(8, clampedX), y: Math.max(8, clampedY) });
  }, []);

  const handleCopyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedOid(text);
      window.setTimeout(() => setCopiedOid(null), 1500);
    } catch {
      // ignore
    }
  };

  const scrollToCommitIndex = (idx: number) => {
    const el = graphScrollRef.current;
    if (!el) return;
    const targetTop = Math.max(0, idx * ROW_HEIGHT - el.clientHeight / 3);
    el.scrollTo({ top: targetTop, behavior: "smooth" });
  };

  const jumpToCommitByOid = (oid: string) => {
    const idx =
      indexByKey.get(oid) ??
      indexByKey.get(oid.slice(0, 8)) ??
      indexByKey.get(oid.slice(0, 7));
    if (idx !== undefined && commits[idx]) {
      setCompareState(null);
      setSelectedOids([commits[idx].oid]);
      onSelectCommit(commits[idx]);
      scrollToCommitIndex(idx);
    }
  };

  const handleCommitRowClick = (c: GraphCommitNode, idx: number, e: React.MouseEvent) => {
    setCompareState(null);
    if (e.shiftKey && selectedCommit) {
      const anchorIdx = commits.findIndex((x) => x.oid === selectedCommit.oid);
      if (anchorIdx >= 0) {
        const [lo, hi] = anchorIdx < idx ? [anchorIdx, idx] : [idx, anchorIdx];
        setSelectedOids(commits.slice(lo, hi + 1).map((x) => x.oid));
        return;
      }
    }
    if (e.ctrlKey || e.metaKey) {
      setSelectedOids((prev) => {
        const base = prev.length > 0 ? prev : selectedCommit ? [selectedCommit.oid] : [];
        return base.includes(c.oid) ? base.filter((x) => x !== c.oid) : [...base, c.oid];
      });
      return;
    }
    setSelectedOids([c.oid]);
    onSelectCommit(c);
  };

  const openInlineDialog = (dlg: InlineActionDialog) => {
    setCtxMenu(null);
    setRefDropdownOpen(false);
    setInlineDialog(dlg);
    setDialogBusy(false);
    if (dlg.kind === "create_branch") {
      setDialogInput1("");
      setDialogChecked(true);
    } else if (dlg.kind === "rename_branch") {
      setDialogInput1(dlg.oldName);
    } else if (dlg.kind === "create_tag") {
      setDialogInput1("");
      setDialogInput2("");
    } else if (dlg.kind === "delete_branch") {
      setDialogChecked(false);
    } else if (dlg.kind === "reword_commit") {
      setDialogInput1(
        dlg.commit.body ? `${dlg.commit.subject}\n\n${dlg.commit.body}` : dlg.commit.subject
      );
    } else if (dlg.kind === "squash_commits") {
      setDialogInput1(
        dlg.commits
          .slice()
          .reverse()
          .map((c) => c.subject)
          .join("\n\n")
      );
    }
  };

  const handleSubmitInlineDialog = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inlineDialog || dialogBusy) return;
    setDialogBusy(true);
    try {
      if (inlineDialog.kind === "create_branch") {
        const name = dialogInput1.trim();
        if (!name) return;
        await onCreateBranchAt(name, inlineDialog.startPoint, dialogChecked);
      } else if (inlineDialog.kind === "rename_branch") {
        const name = dialogInput1.trim();
        if (!name || name === inlineDialog.oldName) return;
        await onRenameBranch(inlineDialog.oldName, name);
      } else if (inlineDialog.kind === "create_tag") {
        const name = dialogInput1.trim();
        if (!name) return;
        await onCreateTag(name, inlineDialog.target, dialogInput2.trim() || undefined);
      } else if (inlineDialog.kind === "delete_branch") {
        await onDeleteBranch(inlineDialog.branchName, dialogChecked);
      } else if (inlineDialog.kind === "delete_remote_branch") {
        await onDeleteRemoteBranch(inlineDialog.remote, inlineDialog.branch);
      } else if (inlineDialog.kind === "reword_commit") {
        const msg = dialogInput1.trim();
        if (!msg) return;
        await onRewordCommit(inlineDialog.commit.oid, msg);
      } else if (inlineDialog.kind === "squash_commits") {
        const msg = dialogInput1.trim();
        if (!msg) return;
        await onSquashCommits(
          inlineDialog.commits.map((c) => c.oid),
          msg
        );
        setSelectedOids([]);
      } else if (inlineDialog.kind === "drop_commits") {
        await onDropCommits(inlineDialog.commits.map((c) => c.oid));
        setSelectedOids([]);
      }
      setInlineDialog(null);
    } finally {
      setDialogBusy(false);
    }
  };

  const hasActiveFilters = Boolean(
    filters.search.trim() ||
      filters.author.trim() ||
      filters.path.trim() ||
      filters.branch ||
      filters.since.trim() ||
      filters.until.trim() ||
      filters.firstParent ||
      filters.noMerges ||
      filters.regexSearch ||
      filters.caseSensitive
  );

  const resetFilters = () => {
    onFiltersChange({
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
    });
  };

  const renderBranchItem = (b: GitBranchInfo, stripPrefix?: string) => {
    const active = filters.branch === b.name;
    const isFav = favBranches.includes(b.name);
    const displayName =
      stripPrefix && b.name.startsWith(`${stripPrefix}/`)
        ? b.name.slice(stripPrefix.length + 1)
        : b.name;

    return (
      <div
        key={b.name}
        onContextMenu={(e) => {
          e.preventDefault();
          openMenuAt({ kind: "branch", branch: b, x: e.clientX, y: e.clientY });
        }}
        className="group flex items-center gap-0.5 rounded-[var(--radius-sm)] border transition-colors hover:bg-[var(--bg-hover)]"
        style={{
          backgroundColor: active ? "var(--bg-selected)" : "transparent",
          borderColor: active ? "var(--border-default)" : "transparent",
        }}
      >
        <button
          type="button"
          onClick={() => {
            onFiltersChange({ ...filters, branch: active ? null : b.name });
            setRefDropdownOpen(false);
          }}
          onDoubleClick={() => {
            setRefDropdownOpen(false);
            if (b.isRemote) void onCheckoutRemoteBranch(b.name);
            else if (!b.isCurrent) void onCheckoutBranch(b.name, false);
          }}
          className="flex-1 min-w-0 flex items-center justify-between gap-1.5 px-2 py-1 text-left cursor-pointer"
          title={tr(
            `单击切换图谱筛选；双击检出；右键/⋯ 更多操作\n${b.name} (${b.tipOid})`,
            `Click to filter · Double-click to checkout · Right-click/⋯ for more\n${b.name} (${b.tipOid})`
          )}
        >
          <span className="flex items-center gap-1.5 min-w-0">
            {b.isRemote ? (
              <Globe className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
            ) : (
              <GitBranch
                className="w-3 h-3 shrink-0"
                style={{ color: b.isCurrent ? "var(--accent-primary)" : "var(--text-muted)" }}
              />
            )}
            <span
              className="font-mono-code text-footnote truncate"
              style={{
                color: b.isCurrent ? "var(--text-primary)" : "var(--text-secondary)",
                fontWeight: b.isCurrent ? 600 : 400,
              }}
            >
              {displayName}
            </span>
          </span>
          <span className="flex items-center gap-1 font-mono-code text-micro text-[var(--text-muted)] shrink-0 tabular-nums">
            {b.ahead > 0 && <span className="text-[var(--accent-primary)]">↑{b.ahead}</span>}
            {b.behind > 0 && <span className="text-[var(--accent-cyan)]">↓{b.behind}</span>}
            {b.isCurrent && <Check className="w-3 h-3 text-[var(--accent-primary)]" />}
          </span>
        </button>

        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            toggleFavBranch(b.name);
          }}
          className={`p-0.5 rounded text-[var(--status-warn)] cursor-pointer ${
            isFav ? "opacity-100" : "opacity-0 group-hover:opacity-70"
          }`}
          title={isFav ? tr("取消收藏", "Remove favorite") : tr("收藏分支", "Star branch")}
        >
          <Star className="w-2.5 h-2.5" fill={isFav ? "currentColor" : "none"} />
        </button>

        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            openMenuAt({ kind: "branch", branch: b, x: rect.right + 4, y: rect.top });
          }}
          className="p-1 mr-0.5 rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-[var(--text-primary)] opacity-0 group-hover:opacity-100 cursor-pointer"
          title={tr("分支操作（检出 / 合并 / 变基 / 对比 / 重命名 / 删除）", "Branch actions (checkout / merge / rebase / compare / rename / delete)")}
        >
          <MoreHorizontal className="w-3 h-3" />
        </button>
      </div>
    );
  };

  const renderBranchGroups = (groups: BranchGroup[], scope: string) =>
    groups.map((g) => {
      if (!g.prefix) {
        return <div key={`${scope}-root`} className="space-y-0.5">{g.items.map((b) => renderBranchItem(b))}</div>;
      }
      const key = `${scope}:${g.prefix}`;
      const collapsed = Boolean(treeCollapsed[key]);
      return (
        <div key={key} className="space-y-0.5">
          <button
            type="button"
            onClick={() => setTreeCollapsed((s) => ({ ...s, [key]: !s[key] }))}
            className="w-full px-1.5 py-0.5 rounded-[var(--radius-xs)] flex items-center justify-between text-caption font-mono-code text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            <span className="flex items-center gap-1 min-w-0">
              {collapsed ? <ChevronRight className="w-3 h-3 shrink-0" /> : <ChevronDown className="w-3 h-3 shrink-0" />}
              <Folder className="w-3 h-3 text-[var(--accent-cyan)] shrink-0" />
              <span className="truncate">{g.prefix}/</span>
            </span>
            <span className="text-micro tabular-nums">{g.items.length}</span>
          </button>
          {!collapsed && (
            <div className="pl-3 space-y-0.5">{g.items.map((b) => renderBranchItem(b, g.prefix!))}</div>
          )}
        </div>
      );
    });

  const activeDiffFileMeta = changedFiles.find((f) => f.path === selectedDiffFile) ?? null;
  const activeDiffPathParts = selectedDiffFile ? splitFilePath(selectedDiffFile) : null;
  const leftDiffLabel = effectiveCompare
    ? tr(`${effectiveCompare.baseRef.slice(0, 12)}（旧）`, `${effectiveCompare.baseRef.slice(0, 12)} (Before)`)
    : selectedCommit?.parents[0]
      ? tr(`父提交 ${selectedCommit.parents[0].slice(0, 7)}（修改前）`, `Parent ${selectedCommit.parents[0].slice(0, 7)} (Before)`)
      : tr("修改前 (Before)", "Before");
  const rightDiffLabel = effectiveCompare
    ? effectiveCompare.targetRef
      ? tr(`${effectiveCompare.targetRef.slice(0, 12)}（新）`, `${effectiveCompare.targetRef.slice(0, 12)} (After)`)
      : tr("本地工作区（新）", "Working Tree (After)")
    : selectedCommit
      ? tr(`提交 ${selectedCommit.shortOid}（修改后）`, `Commit ${selectedCommit.shortOid} (After)`)
      : tr("修改后 (After)", "After");

  const activeRefDisplay =
    filters.branch === null
      ? tr("全部提交 (All Refs)", "All Refs")
      : filters.branch === "HEAD"
        ? `HEAD (${gitStatus.branch})`
        : filters.branch;

  return (
    <div className="flex-1 flex min-h-0 min-w-0 overflow-hidden relative">
      {/* ==================== LEFT MASTER COLUMN (Branch Switcher Top + Commit Graph List) ==================== */}
      {leftPaneOpen && (
        <aside
          className="relative shrink-0 border-r flex flex-col min-h-0"
          style={{
            width: leftColWidth,
            backgroundColor: "var(--bg-panel)",
            borderColor: "var(--border-subtle)",
          }}
          aria-label={tr("分支筛选与提交记录列表", "Branch filter and commit history")}
        >
          {/* TOP OF LEFT COLUMN: BRANCH / REF SWITCHER BAR (Replaces permanent 216px sidebar!) */}
          <div
            ref={refDropdownWrapRef}
            className="px-2.5 py-2 border-b space-y-1.5 shrink-0 relative z-30"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div className="flex items-center gap-1.5">
              {/* Branch / Remote / Tag Dropdown Trigger */}
              <button
                type="button"
                onClick={() => {
                  setRefSearch("");
                  setRefDropdownOpen((v) => !v);
                }}
                className="flex-1 min-w-0 flex items-center justify-between gap-1.5 h-7 px-2.5 rounded-[var(--radius-sm)] border text-footnote font-medium transition-colors cursor-pointer hover:bg-[var(--bg-hover)]"
                style={{
                  backgroundColor: refDropdownOpen ? "var(--bg-selected)" : "var(--bg-elevated)",
                  borderColor: refDropdownOpen ? "var(--border-strong)" : "var(--border-default)",
                  color: "var(--text-primary)",
                }}
                title={tr(
                  "点击切换分支 / 远端 / 标签筛选，或在菜单中直接检出、合并、变基、对比分支",
                  "Filter by branch / remote / tag, or checkout, merge, rebase & compare"
                )}
              >
                <span className="flex items-center gap-1.5 min-w-0">
                  <GitBranch className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
                  <span className="font-mono-code truncate">{activeRefDisplay}</span>
                </span>
                <ChevronDown
                  className={`w-3.5 h-3.5 text-[var(--text-muted)] shrink-0 transition-transform ${
                    refDropdownOpen ? "rotate-180" : ""
                  }`}
                />
              </button>

              {/* Instant All / HEAD quick pills */}
              <div
                className="flex items-center p-0.5 rounded-[var(--radius-sm)] border shrink-0"
                style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
              >
                <button
                  type="button"
                  onClick={() => onFiltersChange({ ...filters, branch: null })}
                  className="px-2 py-0.5 rounded-[var(--radius-xs)] text-caption cursor-pointer"
                  style={
                    filters.branch === null
                      ? { backgroundColor: "var(--bg-elevated)", color: "var(--text-primary)", fontWeight: 600 }
                      : { color: "var(--text-muted)" }
                  }
                  title={tr("显示全部分支与标签的提交拓扑", "Show commits from all branches and tags")}
                >
                  {tr("全部", "All")}
                </button>
                <button
                  type="button"
                  onClick={() => onFiltersChange({ ...filters, branch: "HEAD" })}
                  className="px-2 py-0.5 rounded-[var(--radius-xs)] text-caption cursor-pointer"
                  style={
                    filters.branch === "HEAD"
                      ? { backgroundColor: "var(--bg-elevated)", color: "var(--text-primary)", fontWeight: 600 }
                      : { color: "var(--text-muted)" }
                  }
                  title={tr(`仅显示当前分支 (${gitStatus.branch})`, `Show current branch only (${gitStatus.branch})`)}
                >
                  HEAD
                </button>
              </div>

              <button
                type="button"
                onClick={() =>
                  openInlineDialog({
                    kind: "create_branch",
                    startPoint: "HEAD",
                    label: `HEAD (${gitStatus.branch})`,
                  })
                }
                className="rw-btn p-1 shrink-0"
                title={tr("基于当前 HEAD 新建分支", "New branch from HEAD")}
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* BRANCH / REMOTE / TAG POPOVER */}
            {refDropdownOpen && (
              <div
                className="absolute left-2.5 right-2.5 top-[42px] rounded-[var(--radius-md)] border p-2 z-50 rw-popover space-y-2"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  borderColor: "var(--border-default)",
                  boxShadow: "var(--shadow-popover)",
                }}
              >
                <div className="flex items-center gap-1.5">
                  <div className="relative flex-1">
                    <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      autoFocus
                      type="text"
                      value={refSearch}
                      onChange={(e) => setRefSearch(e.target.value)}
                      placeholder={tr("搜索本地分支、远程分支或标签...", "Search branches or tags...")}
                      className="rw-input w-full pl-7 pr-6 py-1 text-footnote"
                    />
                    {refSearch && (
                      <button
                        type="button"
                        onClick={() => setRefSearch("")}
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] cursor-pointer"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => setGroupBranchesByDir((v) => !v)}
                    className="rw-btn p-1"
                    style={
                      groupBranchesByDir
                        ? { backgroundColor: "var(--bg-selected)", color: "var(--accent-primary)" }
                        : undefined
                    }
                    title={groupBranchesByDir ? tr("已按目录分组", "Grouped by prefix") : tr("按分支前缀目录分组", "Group by prefix")}
                  >
                    <FolderTree className="w-3.5 h-3.5" />
                  </button>
                </div>

                <div className="max-h-[360px] overflow-y-auto rw-scroll space-y-2 text-footnote pr-0.5">
                  {favoriteBranchItems.length > 0 && (
                    <div className="space-y-0.5">
                      <div className="px-1.5 py-0.5 text-caption font-semibold text-[var(--status-warn)] flex items-center gap-1">
                        <Star className="w-3 h-3" fill="currentColor" />
                        <span>{tr("收藏分支", "Starred")}</span>
                      </div>
                      {favoriteBranchItems.map((b) => renderBranchItem(b))}
                    </div>
                  )}

                  <div className="space-y-0.5">
                    <div className="px-1.5 py-0.5 flex items-center justify-between text-caption font-semibold text-[var(--text-muted)]">
                      <span>{tr("本地分支 Local（单击筛选 · 双击检出 · ⋯ 操作）", "Local branches (click filter · 2x checkout · ⋯)")}</span>
                      <span className="font-mono-code tabular-nums">{localBranches.length}</span>
                    </div>
                    {renderBranchGroups(localBranchGroups, "local")}
                  </div>

                  {remoteBranches.length > 0 && (
                    <div className="space-y-0.5 pt-1.5 border-t" style={{ borderColor: "var(--border-subtle)" }}>
                      <div className="px-1.5 py-0.5 flex items-center justify-between text-caption font-semibold text-[var(--text-muted)]">
                        <span>{tr("远程分支 Remote", "Remote branches")}</span>
                        <span className="font-mono-code tabular-nums">{remoteBranches.length}</span>
                      </div>
                      {renderBranchGroups(remoteBranchGroups, "remote")}
                    </div>
                  )}

                  <div className="space-y-0.5 pt-1.5 border-t" style={{ borderColor: "var(--border-subtle)" }}>
                    <div className="px-1.5 py-0.5 flex items-center justify-between text-caption font-semibold text-[var(--text-muted)]">
                      <span>{tr(`标签 Tags (${tags.length})`, `Tags (${tags.length})`)}</span>
                      {tags.length > 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            setRefDropdownOpen(false);
                            void onPushTag(undefined);
                          }}
                          className="text-micro text-[var(--accent-primary)] hover:underline cursor-pointer"
                        >
                          {tr("推送全部标签", "Push all tags")}
                        </button>
                      )}
                    </div>
                    {tags.length === 0 ? (
                      <div className="px-2 py-1 text-caption text-[var(--text-muted)]">{tr("暂无标签", "No tags")}</div>
                    ) : (
                      tags.map((t) => {
                        const active = filters.branch === t.name;
                        return (
                          <div
                            key={t.name}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              openMenuAt({ kind: "tag", tag: t, x: e.clientX, y: e.clientY });
                            }}
                            className="group flex items-center gap-1 rounded-[var(--radius-sm)] border hover:bg-[var(--bg-hover)]"
                            style={{
                              backgroundColor: active ? "var(--bg-selected)" : "transparent",
                              borderColor: active ? "var(--border-default)" : "transparent",
                            }}
                          >
                            <button
                              type="button"
                              onClick={() => {
                                onFiltersChange({ ...filters, branch: active ? null : t.name });
                                setRefDropdownOpen(false);
                              }}
                              className="flex-1 min-w-0 flex items-center justify-between gap-1.5 px-2 py-1 text-left cursor-pointer"
                            >
                              <span className="flex items-center gap-1.5 min-w-0">
                                <Tag className="w-3 h-3 text-[var(--status-warn)] shrink-0" />
                                <span className="font-mono-code text-caption text-[var(--text-secondary)] truncate">
                                  {t.name}
                                </span>
                              </span>
                              <span className="font-mono-code text-micro text-[var(--text-muted)] shrink-0 tabular-nums">
                                {t.shortOid}
                              </span>
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                const rect = e.currentTarget.getBoundingClientRect();
                                openMenuAt({ kind: "tag", tag: t, x: rect.right + 4, y: rect.top });
                              }}
                              className="p-1 mr-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] opacity-0 group-hover:opacity-100 cursor-pointer"
                            >
                              <MoreHorizontal className="w-3 h-3" />
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* Search & Advanced Filters Row */}
            <div className="flex items-center gap-1">
              <div className="relative flex-1 min-w-0">
                <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={filters.search}
                  onChange={(e) => onFiltersChange({ ...filters, search: e.target.value })}
                  placeholder={tr("搜索提交信息、SHA...", "Search commits, SHA...")}
                  className="rw-input w-full pl-7 pr-6 py-1 text-footnote"
                />
                {filters.search && (
                  <button
                    type="button"
                    onClick={() => onFiltersChange({ ...filters, search: "" })}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>

              <button
                type="button"
                onClick={() => onFiltersChange({ ...filters, regexSearch: !filters.regexSearch })}
                className="rw-btn py-1 px-1.5 font-mono-code text-caption shrink-0"
                style={
                  filters.regexSearch
                    ? { backgroundColor: "var(--bg-selected)", color: "var(--accent-primary)" }
                    : undefined
                }
                title={tr("正则匹配", "Regex")}
              >
                .*
              </button>
              <button
                type="button"
                onClick={() =>
                  onFiltersChange({ ...filters, caseSensitive: !filters.caseSensitive })
                }
                className="rw-btn py-1 px-1.5 font-mono-code text-caption shrink-0"
                style={
                  filters.caseSensitive
                    ? { backgroundColor: "var(--bg-selected)", color: "var(--accent-primary)" }
                    : undefined
                }
                title={tr("区分大小写", "Match case")}
              >
                Aa
              </button>
              <button
                type="button"
                onClick={() => setShowAdvancedFilters((v) => !v)}
                className="rw-btn p-1 shrink-0"
                style={
                  showAdvancedFilters ||
                  filters.author ||
                  filters.path ||
                  filters.since ||
                  filters.until ||
                  filters.firstParent ||
                  filters.noMerges
                    ? { backgroundColor: "var(--bg-selected)", color: "var(--accent-primary)" }
                    : undefined
                }
                title={tr("高级筛选（作者 / 文件路径 / 日期 / 拓扑）", "Advanced filters (author / path / date / topology)")}
              >
                <Filter className="w-3.5 h-3.5" />
              </button>
              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={resetFilters}
                  className="rw-btn rw-btn-ghost py-1 px-1.5 text-caption shrink-0"
                  title={tr("清除所有筛选", "Clear all filters")}
                >
                  {tr("重置", "Reset")}
                </button>
              )}
            </div>

            {showAdvancedFilters && (
              <div className="space-y-1.5 pt-1 border-t" style={{ borderColor: "var(--border-subtle)" }}>
                <div className="grid grid-cols-2 gap-1.5">
                  <div className="relative">
                    <User className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={filters.author}
                      onChange={(e) => onFiltersChange({ ...filters, author: e.target.value })}
                      placeholder={tr("作者...", "Author...")}
                      className="rw-input w-full pl-6 py-0.5 text-caption"
                    />
                  </div>
                  <div className="relative">
                    <FileCode2 className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={filters.path}
                      onChange={(e) => onFiltersChange({ ...filters, path: e.target.value })}
                      placeholder={tr("文件路径...", "File path...")}
                      className="rw-input w-full pl-6 py-0.5 text-caption font-mono-code"
                    />
                  </div>
                  <div className="relative">
                    <Calendar className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={filters.since}
                      onChange={(e) => onFiltersChange({ ...filters, since: e.target.value })}
                      placeholder={tr("起始 (7 days ago)", "Since (7 days ago)")}
                      className="rw-input w-full pl-6 py-0.5 text-caption"
                    />
                  </div>
                  <div className="relative">
                    <Calendar className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={filters.until}
                      onChange={(e) => onFiltersChange({ ...filters, until: e.target.value })}
                      placeholder={tr("截止 (YYYY-MM-DD)", "Until (YYYY-MM-DD)")}
                      className="rw-input w-full pl-6 py-0.5 text-caption"
                    />
                  </div>
                </div>
                <div className="flex items-center gap-3 text-caption text-[var(--text-secondary)]">
                  <label className="flex items-center gap-1 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={filters.firstParent}
                      onChange={(e) => onFiltersChange({ ...filters, firstParent: e.target.checked })}
                    />
                    <span>--first-parent</span>
                  </label>
                  <label className="flex items-center gap-1 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={filters.noMerges}
                      onChange={(e) => onFiltersChange({ ...filters, noMerges: e.target.checked })}
                    />
                    <span>--no-merges</span>
                  </label>
                  <span className="ml-auto font-mono-code text-caption text-[var(--text-muted)] tabular-nums">
                    {tr(`${commits.length}${hasMore ? "+" : ""} 条`, `${commits.length}${hasMore ? "+" : ""} commits`)}
                  </span>
                </div>
              </div>
            )}

            {/* Multi-select Commit Bar */}
            {multiSelectedCommits.length >= 2 && (
              <div
                className="px-2 py-1.5 rounded-[var(--radius-sm)] border flex items-center justify-between gap-1.5 flex-wrap"
                style={{
                  backgroundColor: "var(--accent-primary-soft)",
                  borderColor: "var(--border-default)",
                }}
              >
                <span className="text-caption font-medium text-[var(--text-primary)]">
                  {tr(
                    `已选 ${multiSelectedCommits.length} 条${multiSelectedCommits.length === 2 ? " · 右侧对比中" : ""}`,
                    `${multiSelectedCommits.length} selected${multiSelectedCommits.length === 2 ? " · Comparing" : ""}`
                  )}
                </span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() =>
                      openInlineDialog({ kind: "squash_commits", commits: multiSelectedCommits })
                    }
                    className="rw-btn rw-btn-primary py-0.5 px-1.5 text-caption"
                  >
                    Squash
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      openInlineDialog({ kind: "drop_commits", commits: multiSelectedCommits })
                    }
                    className="rw-btn rw-btn-danger py-0.5 px-1.5 text-caption"
                  >
                    Drop
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedOids(selectedCommit ? [selectedCommit.oid] : [])}
                    className="rw-btn rw-btn-ghost py-0.5 px-1 text-caption"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* PINNED UNCOMMITTED CHANGES ENTRY (Always 1-click access to working diff & commit!) */}
          {gitStatus.files.length > 0 && onOpenChanges && (
            <button
              type="button"
              onClick={onOpenChanges}
              className="mx-2 mt-1.5 px-2.5 py-1.5 rounded-[var(--radius-sm)] border flex items-center justify-between gap-2 text-left transition-colors cursor-pointer hover:brightness-98 shrink-0"
              style={{
                backgroundColor: "var(--accent-primary-soft)",
                borderColor: "var(--border-default)",
              }}
              title={tr("查看当前未提交的修改文件、进行左右差异替换并提交代码", "View uncommitted changes and commit")}
            >
              <span className="flex items-center gap-1.5 min-w-0">
                <span
                  className="w-2 h-2 rounded-full shrink-0"
                  style={{ backgroundColor: "var(--accent-primary)" }}
                />
                <span className="text-footnote font-semibold text-[var(--text-primary)] truncate">
                  {tr(
                    `未提交的更改 (${gitStatus.files.length} 个文件)`,
                    `Uncommitted changes (${gitStatus.files.length} ${gitStatus.files.length === 1 ? "file" : "files"})`
                  )}
                </span>
              </span>
              <span className="flex items-center gap-0.5 text-caption font-medium text-[var(--accent-primary)] shrink-0">
                <span>{tr("去提交", "Commit")}</span>
                <ArrowRight className="w-3 h-3" />
              </span>
            </button>
          )}

          {/* LEFT COLUMN UPPER BODY: SVG COMMIT GRAPH LIST */}
          <div ref={graphScrollRef} className="flex-1 min-h-[150px] overflow-y-auto rw-scroll">
            {loading ? (
              <div className="py-12 text-center text-footnote text-[var(--text-muted)]">
                {tr("正在加载提交拓扑图...", "Loading commit graph...")}
              </div>
            ) : commits.length === 0 ? (
              <div className="py-12 text-center space-y-2 px-4">
                <GitBranch className="w-5 h-5 mx-auto text-[var(--text-muted)]" />
                <div className="text-footnote text-[var(--text-secondary)]">
                  {hasActiveFilters ? tr("未找到符合条件的提交", "No matching commits") : tr("当前仓库暂无提交记录", "No commits in repository")}
                </div>
                {hasActiveFilters && (
                  <button type="button" onClick={resetFilters} className="rw-btn text-caption">
                    {tr("清除筛选", "Clear filters")}
                  </button>
                )}
              </div>
            ) : (
              <div className="px-1.5 py-1">
                <div className="relative" style={{ minHeight: svgHeight }}>
                  <svg
                    width={svgWidth}
                    height={svgHeight}
                    className="absolute left-0 top-0 pointer-events-none"
                    aria-hidden="true"
                  >
                    {commits.map((c, idx) => {
                      const x1 = PAD_LEFT + c.lane * LANE_STEP;
                      const y1 = idx * ROW_HEIGHT + ROW_HEIGHT / 2;
                      return c.parentEdges.map((edge, ei) => {
                        const targetIdx =
                          indexByKey.get(edge.parentOid) ??
                          indexByKey.get(edge.parentOid.slice(0, 8)) ??
                          indexByKey.get(edge.parentOid.slice(0, 7));
                        const isOffscreen = targetIdx === undefined;
                        const x2 = isOffscreen ? x1 : PAD_LEFT + edge.toLane * LANE_STEP;
                        const y2 = isOffscreen
                          ? Math.min(svgHeight - 4, y1 + ROW_HEIGHT * 0.72)
                          : targetIdx * ROW_HEIGHT + ROW_HEIGHT / 2;
                        const stroke = GRAPH_LANE_COLORS[edge.colorIndex % GRAPH_LANE_COLORS.length];

                        if (x1 === x2) {
                          return (
                            <line
                              key={`${c.oid}-${ei}`}
                              x1={x1}
                              y1={y1}
                              x2={x2}
                              y2={y2}
                              stroke={stroke}
                              strokeWidth={1.8}
                              strokeOpacity={isOffscreen ? 0.35 : 0.78}
                              strokeDasharray={isOffscreen ? "3 3" : undefined}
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
                            strokeWidth={1.8}
                            strokeOpacity={0.78}
                          />
                        );
                      });
                    })}

                    {commits.map((c, idx) => {
                      const cx = PAD_LEFT + c.lane * LANE_STEP;
                      const cy = idx * ROW_HEIGHT + ROW_HEIGHT / 2;
                      const color = GRAPH_LANE_COLORS[c.colorIndex % GRAPH_LANE_COLORS.length];
                      const isSelected =
                        selectedOids.includes(c.oid) || c.oid === selectedCommit?.oid;
                      const isHead = c.refs.some((r) => r.kind === "head");

                      return (
                        <g key={`node-${c.oid}`}>
                          {isSelected && <circle cx={cx} cy={cy} r={6.5} fill={color} fillOpacity={0.22} />}
                          <circle
                            cx={cx}
                            cy={cy}
                            r={isHead ? 4.2 : 3.5}
                            fill={isHead ? color : "var(--bg-panel)"}
                            stroke={color}
                            strokeWidth={2}
                          />
                        </g>
                      );
                    })}
                  </svg>

                  {commits.map((c, idx) => {
                    const isMultiSelected = selectedOids.includes(c.oid);
                    const isSelected = isMultiSelected || c.oid === selectedCommit?.oid;
                    return (
                      <div
                        key={c.oid}
                        onClick={(e) => handleCommitRowClick(c, idx, e)}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setCompareState(null);
                          if (!selectedOids.includes(c.oid)) {
                            setSelectedOids([c.oid]);
                            onSelectCommit(c);
                          }
                          openMenuAt({ kind: "commit", commit: c, x: e.clientX, y: e.clientY });
                        }}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setCompareState(null);
                            setSelectedOids([c.oid]);
                            onSelectCommit(c);
                          }
                        }}
                        className="group w-full text-left flex items-center pr-2 rounded-[var(--radius-sm)] border transition-colors cursor-pointer hover:bg-[var(--bg-hover)]"
                        style={{
                          height: ROW_HEIGHT,
                          paddingLeft: svgWidth + 4,
                          backgroundColor: isSelected ? "var(--bg-selected)" : "transparent",
                          borderColor: isSelected ? "var(--border-default)" : "transparent",
                        }}
                        title={`${c.subject}\n${c.shortOid} · ${c.author} · ${c.timestamp}\n${tr("（Ctrl/Shift+点击多选对比/合并；右键操作）", "(Ctrl/Shift+Click to multi-select; right-click for actions)")}`}
                      >
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span
                              className="text-footnote truncate leading-tight"
                              style={{
                                color: "var(--text-primary)",
                                fontWeight: isSelected ? 600 : 500,
                              }}
                            >
                              {c.subject}
                            </span>
                          </div>

                          <div className="mt-0.5 flex items-center gap-1.5 min-w-0 text-caption">
                            <span className="font-mono-code text-[var(--accent-cyan)] shrink-0 tabular-nums">
                              {c.shortOid}
                            </span>
                            {c.refs.slice(0, 2).map((ref) => {
                              const badgeStyle =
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
                                    : ref.kind === "remote"
                                      ? {
                                          backgroundColor: "var(--bg-inset)",
                                          color: "var(--text-muted)",
                                        }
                                      : {
                                          backgroundColor: "var(--accent-cyan-soft)",
                                          color: "var(--accent-cyan)",
                                        };
                              return (
                                <span
                                  key={`${ref.kind}-${ref.name}`}
                                  className="rw-badge font-mono-code text-micro py-0 px-1 max-w-[96px] truncate shrink-0"
                                  style={badgeStyle}
                                  title={ref.name}
                                >
                                  <span className="truncate">{ref.name}</span>
                                </span>
                              );
                            })}
                            {c.refs.length > 2 && (
                              <span
                                className="rw-badge font-mono-code text-micro py-0 px-1 shrink-0"
                                style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-muted)" }}
                              >
                                +{c.refs.length - 2}
                              </span>
                            )}
                            <span className="text-[var(--text-muted)] truncate">{c.author}</span>
                            <span className="text-[var(--text-muted)] ml-auto shrink-0 tabular-nums">
                              {c.relativeTime}
                            </span>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {hasMore && (
                  <div className="py-2.5 text-center">
                    <button
                      type="button"
                      disabled={loadingMore}
                      onClick={() => void onLoadMore()}
                      className="rw-btn py-1 px-3.5 text-footnote"
                    >
                      {loadingMore ? tr("加载中...", "Loading...") : tr("加载更多提交 (+100)", "Load more (+100)")}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* LEFT COLUMN LOWER SECTION: SELECTED COMMIT'S CHANGED FILES (Zero height stolen from Right Diff!) */}
          {(effectiveCompare || selectedCommit) && (
            <>
              {filesDrawerOpen && (
                <div
                  onPointerDown={(e) => {
                    e.preventDefault();
                    resizeStartRef.current = { x: e.clientX, y: e.clientY, size: filesDrawerHeight };
                    setResizing("filesH");
                  }}
                  className="h-[5px] shrink-0 cursor-row-resize flex items-center justify-center border-y z-10"
                  style={{
                    borderColor: resizing === "filesH" ? "var(--accent-primary)" : "var(--border-subtle)",
                    backgroundColor: "var(--bg-inset)",
                  }}
                  title={tr("上下拖拽调整提交记录与变更文件列表高度比例", "Drag to resize commit list and changed files")}
                >
                  <div
                    className="w-8 h-[2px] rounded-full"
                    style={{
                      backgroundColor:
                        resizing === "filesH" ? "var(--accent-primary)" : "var(--border-strong)",
                    }}
                  />
                </div>
              )}

              <div
                className="shrink-0 flex flex-col min-h-0 border-t"
                style={{
                  height: filesDrawerOpen ? filesDrawerHeight : undefined,
                  backgroundColor: "var(--bg-elevated)",
                  borderColor: "var(--border-subtle)",
                }}
              >
                <div
                  className="h-7 px-2.5 border-b flex items-center justify-between gap-1.5 shrink-0 select-none"
                  style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-inset)" }}
                >
                  <button
                    type="button"
                    onClick={() => setFilesDrawerOpen((v) => !v)}
                    className="flex items-center gap-1 text-caption font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    {filesDrawerOpen ? (
                      <ChevronDown className="w-3 h-3" />
                    ) : (
                      <ChevronUp className="w-3 h-3" />
                    )}
                    <span>{tr(`本次修改的文件 (${changedFiles.length})`, `Changed files (${changedFiles.length})`)}</span>
                  </button>
                  {filesDrawerOpen && <GitTreeToggle scope="commit" />}
                  {filesDrawerOpen && changedFiles.length > 5 && (
                    <input
                      type="text"
                      value={fileSearch}
                      onChange={(e) => setFileSearch(e.target.value)}
                      placeholder={tr("筛选文件...", "Filter files...")}
                      className="rw-input py-0 px-1.5 text-caption w-[112px] h-5"
                    />
                  )}
                </div>

                {filesDrawerOpen && (
                  <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-1 space-y-0.5">
                    {loadingFiles ? (
                      <div className="py-4 text-center text-caption text-[var(--text-muted)]">
                        {tr("正在加载变更文件...", "Loading changed files...")}
                      </div>
                    ) : visibleChangedFiles.length === 0 ? (
                      <div className="py-4 text-center text-caption text-[var(--text-muted)]">
                        {fileSearch ? tr("无匹配文件", "No matching files") : tr("无变更文件", "No changed files")}
                      </div>
                    ) : (
                      <GitFileList files={visibleChangedFiles} scope="commit" controls={false} filter={fileSearch} activePath={selectedDiffFile}>
                        {(cf, tree) => {
                          const active = selectedDiffFile === cf.path;
                          const badge = statusBadgeStyle(cf.status);
                          const { dir, name } = splitFilePath(cf.path);
                          return (
                            <button
                              key={cf.path}
                              type="button"
                              data-git-selected={active ? "true" : undefined}
                              onClick={() => setSelectedDiffFile(cf.path)}
                              onDoubleClick={() => {
                                setSelectedDiffFile(cf.path);
                                setFullscreenDiffOpen(true);
                              }}
                              className="w-full text-left px-2 py-1 rounded-[var(--radius-sm)] border flex items-center justify-between gap-1.5 cursor-pointer hover:bg-[var(--bg-hover)]"
                              style={{
                                backgroundColor: active ? "var(--bg-selected)" : undefined,
                                borderColor: active ? "var(--border-default)" : "transparent",
                              }}
                              aria-label={cf.path}
                            >
                              <div className="flex items-center gap-1.5 min-w-0 flex-1">
                                <span
                                  className="w-[16px] h-[16px] rounded-[var(--radius-xs)] flex items-center justify-center font-mono-code text-micro font-semibold shrink-0"
                                  style={{ backgroundColor: badge.bg, color: badge.fg }}
                                >
                                  {badge.label}
                                </span>
                                <div className="min-w-0 flex-1">
                                  <div
                                    data-git-label=""
                                    className="font-mono-code text-footnote truncate leading-tight"
                                    style={{
                                      color: "var(--text-primary)",
                                      fontWeight: active ? 600 : 500,
                                    }}
                                  >
                                    {name}
                                  </div>
                                  {!tree && dir && (
                                    <div data-git-dir="" className="font-mono-code text-micro text-[var(--text-muted)] truncate leading-tight">
                                      {dir}
                                    </div>
                                  )}
                                </div>
                              </div>
                              <div data-git-row-tail="" className="flex items-center gap-1 font-mono-code text-micro shrink-0 tabular-nums">
                                {cf.isBinary ? (
                                  <span className="text-[var(--text-muted)]">BIN</span>
                                ) : (
                                  <>
                                    {cf.additions > 0 && (
                                      <span style={{ color: "var(--status-ok)" }}>+{cf.additions}</span>
                                    )}
                                    {cf.deletions > 0 && (
                                      <span style={{ color: "var(--status-err)" }}>-{cf.deletions}</span>
                                    )}
                                  </>
                                )}
                              </div>
                            </button>
                          );
                        }}
                      </GitFileList>
                    )}
                  </div>
                )}
              </div>
            </>
          )}

          {/* Left Column Right-Edge Drag Resizer */}
          <div
            onPointerDown={(e) => {
              e.preventDefault();
              resizeStartRef.current = { x: e.clientX, y: e.clientY, size: leftColWidth };
              setResizing("leftCol");
            }}
            className="absolute top-0 right-[-3px] bottom-0 w-[6px] cursor-col-resize z-20"
            title={tr("左右拖拽调整提交列表与右侧 Diff 宽度比例", "Drag to resize sidebar and diff pane")}
          >
            <div
              className="mx-auto w-[2px] h-full"
              style={{ backgroundColor: resizing === "leftCol" ? "var(--accent-primary)" : "transparent" }}
            />
          </div>
        </aside>
      )}

      {/* ==================== RIGHT 100% FULL-HEIGHT DIFF WORKBENCH ==================== */}
      <section
        className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden"
        style={{ backgroundColor: "var(--bg-canvas)" }}
        aria-label={tr("左右分栏代码差异对比主视图", "Commit diff workbench")}
      >
        {effectiveCompare || selectedCommit ? (
          <>
            {/* 1. ULTRA-SLIM 1-LINE COMMIT BANNER */}
            <div
              className="px-3 py-1.5 border-b shrink-0 space-y-1.5"
              style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
            >
              {effectiveCompare ? (
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <GitCompareArrows className="w-3.5 h-3.5 text-[var(--accent-cyan)] shrink-0" />
                    <span className="text-body-sm font-semibold text-[var(--text-primary)] truncate">
                      {effectiveCompare.title}
                    </span>
                    <span className="font-mono-code text-caption text-[var(--text-muted)] shrink-0">
                      {tr(
                        `共 ${changedFiles.length} 个文件`,
                        `${changedFiles.length} ${changedFiles.length === 1 ? "file" : "files"}`
                      )}
                    </span>
                  </div>
                  {compareState && (
                    <button
                      type="button"
                      onClick={() => setCompareState(null)}
                      className="rw-btn py-0.5 px-2 text-caption"
                    >
                      {tr("退出对比", "Exit compare")}
                    </button>
                  )}
                </div>
              ) : (
                selectedCommit && (
                  <>
                    <div className="flex items-center justify-between gap-2 min-w-0">
                      <div className="flex items-center gap-2 min-w-0 flex-1">
                        <span
                          className="rw-badge font-mono-code text-caption py-0 px-1.5 tabular-nums selectable shrink-0"
                          style={{ backgroundColor: "var(--bg-inset)", color: "var(--accent-cyan)" }}
                          title={selectedCommit.oid}
                        >
                          {selectedCommit.shortOid}
                        </span>
                        <span
                          className="text-body-sm font-semibold text-[var(--text-primary)] truncate selectable"
                          title={selectedCommit.subject}
                        >
                          {selectedCommit.subject}
                        </span>
                        <span className="hidden xl:inline text-caption text-[var(--text-muted)] shrink-0 truncate">
                          {selectedCommit.author} · {selectedCommit.relativeTime}
                        </span>
                        {selectedCommit.body && (
                          <button
                            type="button"
                            onClick={() => setBodyExpanded((v) => !v)}
                            className="text-caption text-[var(--accent-primary)] hover:underline shrink-0 cursor-pointer"
                          >
                            {bodyExpanded ? tr("收起详情", "Hide details") : tr("详情", "Details")}
                          </button>
                        )}
                      </div>

                      {/* Clean Action Menu (Tucks Cherry-Pick/Reword/Revert/Reset cleanly without crowding!) */}
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => void handleCopyText(selectedCommit.oid)}
                          className="rw-btn rw-btn-ghost p-1"
                          title={tr(`复制完整 SHA (${selectedCommit.shortOid})`, `Copy full SHA (${selectedCommit.shortOid})`)}
                        >
                          {copiedOid === selectedCommit.oid ? (
                            <Check className="w-3.5 h-3.5 text-[var(--status-ok)]" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            const rect = e.currentTarget.getBoundingClientRect();
                            openMenuAt({
                              kind: "commit",
                              commit: selectedCommit,
                              x: rect.left - 200,
                              y: rect.bottom + 4,
                            });
                          }}
                          className="rw-btn py-0.5 px-2 text-caption"
                          title={tr(
                            "更多操作：撤销此提交 / 重置到此版本 / 修改说明 / Cherry-Pick / 建分支 / 打标签",
                            "More actions: Uncommit / Reset / Reword / Cherry-Pick / Branch / Tag"
                          )}
                        >
                          <MoreHorizontal className="w-3.5 h-3.5" />
                          <span>{tr("操作", "Actions")}</span>
                        </button>
                      </div>
                    </div>

                    {bodyExpanded && selectedCommit.body && (
                      <div
                        className="rounded-[var(--radius-sm)] border px-3 py-2 text-footnote text-[var(--text-secondary)] whitespace-pre-wrap leading-[1.6] max-h-[140px] overflow-y-auto rw-scroll selectable"
                        style={{
                          backgroundColor: "var(--bg-inset)",
                          borderColor: "var(--border-subtle)",
                        }}
                      >
                        <div className="text-caption text-[var(--text-muted)] mb-1 flex items-center gap-2">
                          <span>{selectedCommit.author}</span>
                          <span className="font-mono-code">{selectedCommit.timestamp}</span>
                          {selectedCommit.parents.length > 0 && (
                            <span>
                              {tr("父提交", "Parents")} {selectedCommit.parents.map((p) => p.slice(0, 7)).join(", ")}
                            </span>
                          )}
                        </div>
                        {selectedCommit.body}
                      </div>
                    )}
                  </>
                )
              )}
            </div>

            {/* 2. DIFF TOOLBAR (With ↑/↓ Change Block Jump + File Stepper + Split/Wrap Controls) */}
            <div
              className="h-9 px-3 border-b flex items-center justify-between gap-2 shrink-0 select-none"
              style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
            >
              <div className="flex items-center gap-2 min-w-0">
                {navigableFiles.length > 1 && (
                  <div
                    className="flex items-center rounded-[var(--radius-xs)] border overflow-hidden shrink-0"
                    style={{ borderColor: "var(--border-default)", backgroundColor: "var(--bg-panel)" }}
                  >
                    <button
                      type="button"
                      onClick={() => stepSelectedFile(-1)}
                      className="p-1 hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
                      title={tr("上一个文件", "Previous file")}
                    >
                      <ChevronLeft className="w-3.5 h-3.5" />
                    </button>
                    <span
                      className="px-1.5 font-mono-code text-caption text-[var(--text-muted)] tabular-nums border-x"
                      style={{ borderColor: "var(--border-subtle)" }}
                    >
                      {currentFileIdx >= 0 ? currentFileIdx + 1 : 0}/{navigableFiles.length}
                    </span>
                    <button
                      type="button"
                      onClick={() => stepSelectedFile(1)}
                      className="p-1 hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
                      title={tr("下一个文件", "Next file")}
                    >
                      <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}

                {activeDiffFileMeta && (
                  <span
                    className="w-[18px] h-[18px] rounded-[var(--radius-xs)] flex items-center justify-center font-mono-code text-micro font-semibold shrink-0"
                    style={{
                      backgroundColor: statusBadgeStyle(activeDiffFileMeta.status).bg,
                      color: statusBadgeStyle(activeDiffFileMeta.status).fg,
                    }}
                  >
                    {statusBadgeStyle(activeDiffFileMeta.status).label}
                  </span>
                )}

                <div className="font-mono-code text-footnote truncate selectable" title={selectedDiffFile}>
                  {activeDiffPathParts ? (
                    <>
                      {activeDiffPathParts.dir && (
                        <span className="text-[var(--text-muted)]">{activeDiffPathParts.dir}/</span>
                      )}
                      <span className="font-semibold text-[var(--text-primary)]">
                        {activeDiffPathParts.name}
                      </span>
                    </>
                  ) : (
                    <span className="text-[var(--text-muted)]">{tr("选择左侧文件查看差异", "Select a file on the left to view diff")}</span>
                  )}
                </div>

                {selectedFileDiff && !selectedFileDiff.isBinary && (
                  <div className="flex items-center gap-1.5 font-mono-code text-caption tabular-nums shrink-0">
                    <span className="text-[var(--status-ok)]">+{selectedFileDiff.additions}</span>
                    <span className="text-[var(--status-err)]">-{selectedFileDiff.deletions}</span>
                  </div>
                )}
              </div>

              {/* Right Diff Controls: ↑/↓ Diff Jump + Wrap + -w + Context + Split/Unified + History/Blame/Fullscreen */}
              <div className="flex items-center gap-1.5 shrink-0">
                {/* ↑ ↓ Jump to Previous / Next Diff Change Block */}
                {diffBlockNav.total > 0 && (
                  <div
                    className="flex items-center rounded-[var(--radius-xs)] border overflow-hidden shrink-0"
                    style={{ borderColor: "var(--border-default)", backgroundColor: "var(--bg-panel)" }}
                    title={tr("跳转上一处/下一处差异 (Alt+↑ / Alt+↓ 或 F7)", "Previous/Next diff (Alt+↑ / Alt+↓ or F7)")}
                  >
                    <button
                      type="button"
                      onClick={() => monacoDiffRef.current?.jumpPrev()}
                      className="p-1 hover:bg-[var(--bg-hover)] text-[var(--text-primary)] cursor-pointer"
                      title={tr("跳到上一处不同 (Alt+↑ / Shift+F7)", "Previous diff (Alt+↑ / Shift+F7)")}
                    >
                      <ArrowUp className="w-3.5 h-3.5" />
                    </button>
                    <span
                      className="px-1.5 font-mono-code text-caption font-medium text-[var(--accent-primary)] tabular-nums border-x"
                      style={{ borderColor: "var(--border-subtle)" }}
                    >
                      {diffBlockNav.activeIndex + 1}/{diffBlockNav.total}
                    </span>
                    <button
                      type="button"
                      onClick={() => monacoDiffRef.current?.jumpNext()}
                      className="p-1 hover:bg-[var(--bg-hover)] text-[var(--text-primary)] cursor-pointer"
                      title={tr("跳到下一处不同 (Alt+↓ / F7)", "Next diff (Alt+↓ / F7)")}
                    >
                      <ArrowDown className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => setSoftWrap((v) => !v)}
                  className="rw-btn py-0.5 px-1.5 text-caption"
                  style={
                    softWrap
                      ? { backgroundColor: "var(--bg-selected)", color: "var(--accent-primary)" }
                      : undefined
                  }
                  title={
                    softWrap
                      ? tr("已开启自动换行（完整显示长行）", "Word wrap on (click for horizontal scroll)")
                      : tr("当前水平滚动，点击开启自动换行", "Horizontal scroll (click for word wrap)")
                  }
                >
                  <WrapText className="w-3 h-3" />
                </button>

                <button
                  type="button"
                  onClick={() =>
                    onDiffOptionsChange({
                      ...diffOptions,
                      ignoreWhitespace: !diffOptions.ignoreWhitespace,
                    })
                  }
                  className="rw-btn py-0.5 px-1.5 text-caption font-mono-code"
                  style={
                    diffOptions.ignoreWhitespace
                      ? { backgroundColor: "var(--bg-selected)", color: "var(--accent-primary)" }
                      : undefined
                  }
                  title={tr("忽略空白符差异 (git diff -w)", "Ignore whitespace (git diff -w)")}
                >
                  -w
                </button>

                <select
                  value={diffOptions.contextLines}
                  onChange={(e) =>
                    onDiffOptionsChange({ ...diffOptions, contextLines: Number(e.target.value) })
                  }
                  className="rw-input py-0.5 px-1.5 text-caption"
                  title={tr("上下文行数（3行折叠未改动代码 / 全文件完整对比）", "Diff context lines (3 lines folded / full file)")}
                >
                  <option value={3}>{tr("折叠未改动", "Fold unchanged")}</option>
                  <option value={10}>{tr("10行上下文", "10 context lines")}</option>
                  <option value={5000}>{tr("全文件", "Full file")}</option>
                </select>

                <div
                  className="flex items-center p-0.5 rounded-[var(--radius-sm)] border"
                  style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
                >
                  <button
                    type="button"
                    onClick={() => setDiffMode("split")}
                    className="flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-xs)] text-caption cursor-pointer"
                    style={
                      diffMode === "split"
                        ? { backgroundColor: "var(--bg-elevated)", color: "var(--text-primary)", fontWeight: 600 }
                        : { color: "var(--text-muted)" }
                    }
                    title={tr("左右并排对比", "Side-by-side diff")}
                  >
                    <Columns2 className="w-3 h-3" />
                    <span className="hidden lg:inline">{tr("左右", "Split")}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setDiffMode("unified")}
                    className="flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-xs)] text-caption cursor-pointer"
                    style={
                      diffMode === "unified"
                        ? { backgroundColor: "var(--bg-elevated)", color: "var(--text-primary)", fontWeight: 600 }
                        : { color: "var(--text-muted)" }
                    }
                    title={tr("单栏视图", "Unified view")}
                  >
                    <Rows2 className="w-3 h-3" />
                    <span className="hidden lg:inline">{tr("单栏", "Unified")}</span>
                  </button>
                </div>

                {selectedDiffFile && (
                  <>
                    <button
                      type="button"
                      onClick={() => onOpenFileHistory(selectedDiffFile, "history")}
                      className="rw-btn py-0.5 px-1.5 text-caption"
                      title={tr("文件历史", "File history")}
                    >
                      <History className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onOpenFileHistory(selectedDiffFile, "blame")}
                      className="rw-btn py-0.5 px-1.5 text-caption"
                      title={tr("逐行追溯 (Blame)", "Git Blame")}
                    >
                      <ListTree className="w-3 h-3" />
                    </button>
                  </>
                )}

                <button
                  type="button"
                  onClick={() => setFullscreenDiffOpen(true)}
                  disabled={!selectedDiffFile}
                  className="rw-btn py-0.5 px-1.5 text-caption"
                  title={tr("全屏查看对比", "Fullscreen diff")}
                >
                  <Maximize2 className="w-3 h-3" />
                </button>
              </div>
            </div>

            {/* 3. PURE FULL-HEIGHT UNIFIED MONACO DIFF CANVAS */}
            {selectedDiffFile && !selectedFileDiff?.isBinary ? (
              <div className="flex-1 min-h-0 min-w-0 flex overflow-hidden">
                {loadingMonacoTexts && loadedMonacoKeyRef.current !== monacoModelKey ? (
                  <div className="flex-1 p-4 space-y-2">
                    <Skeleton height={14} width="50%" />
                    <Skeleton height={14} width="76%" />
                    <Skeleton height={14} width="64%" />
                  </div>
                ) : (
                  <Suspense
                    fallback={
                      <div className="flex-1 p-4 space-y-2">
                        <Skeleton height={14} width="50%" />
                        <Skeleton height={14} width="76%" />
                      </div>
                    }
                  >
                    <LazyRiffDiffView
                      ref={monacoDiffRef}
                      modelKey={monacoModelKey}
                      filePath={selectedDiffFile}
                      original={monacoLeftText}
                      modified={monacoRightText}
                      sideBySide={diffMode === "split"}
                      wordWrap={softWrap}
                      ignoreTrimWhitespace={diffOptions.ignoreWhitespace}
                      contextLines={diffOptions.contextLines}
                      readOnly
                      leftTitle={leftDiffLabel}
                      rightTitle={rightDiffLabel}
                      onDiffStatsChange={setDiffBlockNav}
                    />
                  </Suspense>
                )}
              </div>
            ) : (
              <div className="flex-1 flex items-center justify-center p-6 text-footnote text-[var(--text-muted)]">
                {selectedFileDiff?.isBinary
                  ? tr("二进制文件，无法进行文本行级对比。", "Binary file — text diff unavailable.")
                  : tr("选择左侧提交及修改文件，即可在此主视野进行左右并排对比。", "Select a commit and file on the left to view the diff.")}
              </div>
            )}
          </>
        ) : (
          <div className="flex-1 flex items-center justify-center p-8 text-center">
            <div className="space-y-1.5">
              <GitCommitHorizontal className="w-6 h-6 mx-auto text-[var(--text-muted)]" />
              <div className="text-body-sm font-medium text-[var(--text-secondary)]">
                {tr("选择左侧任意提交记录", "Select a commit on the left")}
              </div>
              <div className="text-footnote text-[var(--text-muted)]">
                {tr(
                  "右侧将展示完整变更文件与左右并排词级高亮 Diff；按住 Ctrl 点击两条提交可直接对比。",
                  "Changed files and side-by-side diff appear here. Ctrl+Click two commits to compare them."
                )}
              </div>
            </div>
          </div>
        )}
      </section>

      {/* IMMERSIVE FULLSCREEN DIFF MODAL */}
      <dialog
        ref={fullscreenDialogRef}
        onCancel={(e) => {
          e.preventDefault();
          setFullscreenDiffOpen(false);
        }}
        onClick={(e) => {
          if (e.target === fullscreenDialogRef.current) setFullscreenDiffOpen(false);
        }}
        className="rw-dialog w-[95vw] h-[90vh] p-0 rounded-[var(--radius-lg)] border overflow-hidden"
        style={{
          backgroundColor: "var(--bg-panel)",
          borderColor: "var(--border-default)",
          color: "var(--text-primary)",
        }}
      >
        <div className="h-full flex flex-col min-h-0">
          <div
            className="h-11 px-4 border-b flex items-center justify-between gap-3 shrink-0"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
          >
            <div className="flex items-center gap-2 min-w-0">
              <GitCommitHorizontal className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
              <span className="font-mono-code text-footnote text-[var(--accent-cyan)] shrink-0">
                {effectiveCompare ? effectiveCompare.title : selectedCommit?.shortOid}
              </span>
              {!effectiveCompare && selectedCommit && (
                <span className="text-body-sm font-semibold truncate">{selectedCommit.subject}</span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setFullscreenDiffOpen(false)}
              className="rw-btn py-1 px-2.5 text-footnote"
            >
              <X className="w-3.5 h-3.5" />
              <span>{tr("关闭全屏 (Esc)", "Close (Esc)")}</span>
            </button>
          </div>

          {fullscreenDiffOpen && (
          <div className="flex-1 flex min-h-0 overflow-hidden">
            <aside
              className="w-[270px] shrink-0 border-r flex flex-col min-h-0"
              style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
            >
              <div
                className="px-3 py-2 border-b text-footnote font-semibold text-[var(--text-secondary)] shrink-0"
                style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-inset)" }}
              >
                {tr(`变更文件 (${changedFiles.length})`, `Changed files (${changedFiles.length})`)}
              </div>
              <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-1.5 space-y-0.5">
                <GitFileList files={changedFiles} scope="commit" activePath={selectedDiffFile}>
                  {(cf, tree) => {
                    const active = selectedDiffFile === cf.path;
                    const badge = statusBadgeStyle(cf.status);
                    const { dir, name } = splitFilePath(cf.path);
                    return (
                      <button
                        key={cf.path}
                        type="button"
                        data-git-selected={active ? "true" : undefined}
                        onClick={() => setSelectedDiffFile(cf.path)}
                        className="w-full text-left px-2 py-1.5 rounded-[var(--radius-sm)] border flex items-center justify-between gap-2 cursor-pointer hover:bg-[var(--bg-hover)]"
                        style={{
                          backgroundColor: active ? "var(--bg-selected)" : undefined,
                          borderColor: active ? "var(--border-default)" : "transparent",
                        }}
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span
                            className="w-[17px] h-[17px] rounded-[var(--radius-xs)] flex items-center justify-center font-mono-code text-micro font-semibold shrink-0"
                            style={{ backgroundColor: badge.bg, color: badge.fg }}
                          >
                            {badge.label}
                          </span>
                          <div className="min-w-0">
                            <div
                              data-git-label=""
                              className="font-mono-code text-footnote text-[var(--text-primary)] truncate"
                              style={{ fontWeight: active ? 600 : 500 }}
                            >
                              {name}
                            </div>
                            {!tree && dir && (
                              <div data-git-dir="" className="font-mono-code text-micro text-[var(--text-muted)] truncate">
                                {dir}
                              </div>
                            )}
                          </div>
                        </div>
                        <span data-git-row-tail="" className="font-mono-code text-micro tabular-nums shrink-0 text-[var(--text-muted)]">
                          +{cf.additions}/-{cf.deletions}
                        </span>
                      </button>
                    );
                  }}
                </GitFileList>
              </div>
            </aside>

            {selectedDiffFile && !selectedFileDiff?.isBinary ? (
              <div className="flex-1 min-h-0 min-w-0 flex overflow-hidden" style={{ backgroundColor: "var(--bg-canvas)" }}>
                <Suspense
                  fallback={
                    <div className="flex-1 p-4 space-y-2">
                      <Skeleton height={14} width="50%" />
                      <Skeleton height={14} width="76%" />
                    </div>
                  }
                >
                  <LazyRiffDiffView
                    modelKey={`${monacoModelKey}::fullscreen`}
                    filePath={selectedDiffFile}
                    original={monacoLeftText}
                    modified={monacoRightText}
                    sideBySide={diffMode === "split"}
                    wordWrap={softWrap}
                    ignoreTrimWhitespace={diffOptions.ignoreWhitespace}
                    contextLines={diffOptions.contextLines}
                    readOnly
                    leftTitle={leftDiffLabel}
                    rightTitle={rightDiffLabel}
                  />
                </Suspense>
              </div>
            ) : (
              <div className="flex-1 flex items-center justify-center p-6 text-footnote text-[var(--text-muted)]" style={{ backgroundColor: "var(--bg-canvas)" }}>
                {tr("二进制文件或暂无文本差异。", "Binary file or no text diff available.")}
              </div>
            )}
          </div>
          )}
        </div>
      </dialog>

      {/* COMMIT / BRANCH / TAG CONTEXT MENU */}
      {ctxMenu && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          className="fixed z-50 w-[244px] rounded-[var(--radius-md)] border p-1.5 space-y-0.5 rw-popover text-footnote max-h-[80vh] overflow-y-auto rw-scroll"
          style={{
            left: ctxMenu.x,
            top: ctxMenu.y,
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-default)",
            boxShadow: "var(--shadow-popover)",
          }}
        >
          {ctxMenu.kind === "commit" && (
            <>
              <div className="px-2 py-1 text-caption font-mono-code text-[var(--text-muted)] truncate border-b mb-1" style={{ borderColor: "var(--border-subtle)" }}>
                {ctxMenu.commit.shortOid} · {ctxMenu.commit.subject}
              </div>

              {ctxMenu.commit.oid === headCommitOid && (
                <button
                  type="button"
                  onClick={() => {
                    setCtxMenu(null);
                    void onUncommitHead();
                  }}
                  className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
                >
                  <Undo2 className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                  <span>{tr("Uncommit 撤回最近提交", "Uncommit latest commit")}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => openInlineDialog({ kind: "reword_commit", commit: ctxMenu.commit })}
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <Pencil className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />
                <span>{tr("Reword 改写提交说明...", "Reword commit message...")}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const oid = ctxMenu.commit.oid;
                  setCtxMenu(null);
                  void onCherryPick(oid);
                }}
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <GitCommitHorizontal className="w-3.5 h-3.5 text-[var(--status-ok)]" />
                <span>{tr("Cherry-Pick 到当前分支", "Cherry-pick to current branch")}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const oid = ctxMenu.commit.oid;
                  setCtxMenu(null);
                  void onRevertCommit(oid);
                }}
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <Undo2 className="w-3.5 h-3.5 text-[var(--status-warn)]" />
                <span>{tr("Revert 反向提交撤销", "Revert commit")}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const oid = ctxMenu.commit.oid;
                  setCtxMenu(null);
                  void onCommitFixup(oid, false);
                }}
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <Wrench className="w-3.5 h-3.5 text-[var(--accent-violet)]" />
                <span>{tr("Fixup 暂存区到此提交", "Fixup staged changes into commit")}</span>
              </button>
              <button
                type="button"
                onClick={() => openInlineDialog({ kind: "reset_commit", commit: ctxMenu.commit })}
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                <span>{tr("Reset 当前分支到此...", "Reset current branch here...")}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const base = ctxMenu.commit.parents[0] ?? ctxMenu.commit.oid;
                  setCtxMenu(null);
                  onStartInteractiveRebase(base);
                }}
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <ListOrdered className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />
                <span>{tr("从此提交交互式 Rebase", "Interactive rebase from here")}</span>
              </button>
              {multiSelectedCommits.length >= 2 ? (
                <>
                  <button
                    type="button"
                    onClick={() =>
                      openInlineDialog({ kind: "squash_commits", commits: multiSelectedCommits })
                    }
                    className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
                  >
                    <Layers className="w-3.5 h-3.5 text-[var(--accent-violet)]" />
                    <span>{tr(`Squash 合并已选 ${multiSelectedCommits.length} 条`, `Squash ${multiSelectedCommits.length} selected`)}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      openInlineDialog({ kind: "drop_commits", commits: multiSelectedCommits })
                    }
                    className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--status-err-soft)] text-[var(--status-err)] flex items-center gap-2 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>{tr(`Drop 丢弃已选 ${multiSelectedCommits.length} 条`, `Drop ${multiSelectedCommits.length} selected`)}</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => openInlineDialog({ kind: "drop_commits", commits: [ctxMenu.commit] })}
                  className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--status-err-soft)] text-[var(--status-err)] flex items-center gap-2 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>{tr("Drop 丢弃此提交...", "Drop commit...")}</span>
                </button>
              )}

              <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />
              <button
                type="button"
                onClick={() => {
                  const oid = ctxMenu.commit.oid;
                  setCtxMenu(null);
                  void onPushUpToCommit(oid);
                }}
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <CloudUpload className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                <span>{tr("Push 仅推送到此提交", "Push up to this commit")}</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  openInlineDialog({
                    kind: "create_branch",
                    startPoint: ctxMenu.commit.oid,
                    label: ctxMenu.commit.shortOid,
                  })
                }
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <GitBranch className="w-3.5 h-3.5" />
                <span>{tr("基于此提交新建分支...", "Create branch here...")}</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  openInlineDialog({
                    kind: "create_tag",
                    target: ctxMenu.commit.oid,
                    label: ctxMenu.commit.shortOid,
                  })
                }
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <Tag className="w-3.5 h-3.5" />
                <span>{tr("在此提交创建标签 Tag...", "Create tag here...")}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const oid = ctxMenu.commit.oid;
                  setCtxMenu(null);
                  void onCheckoutDetached(oid);
                }}
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <Clock className="w-3.5 h-3.5" />
                <span>{tr("检出此版本 (Detached HEAD)", "Checkout (Detached HEAD)")}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const c = ctxMenu.commit;
                  setCtxMenu(null);
                  setCompareState({
                    title: tr(`对比 ${c.shortOid} ↔ 本地工作区`, `Compare ${c.shortOid} ↔ Working Tree`),
                    baseRef: c.oid,
                    targetRef: null,
                  });
                }}
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <GitCompareArrows className="w-3.5 h-3.5" />
                <span>{tr("与当前本地工作区对比", "Compare with working tree")}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const oid = ctxMenu.commit.oid;
                  setCtxMenu(null);
                  void onExportCommitPatch(oid);
                }}
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <FileDiff className="w-3.5 h-3.5" />
                <span>{tr("复制为 .patch 补丁", "Copy as .patch")}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const oid = ctxMenu.commit.oid;
                  setCtxMenu(null);
                  void handleCopyText(oid);
                }}
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <Copy className="w-3.5 h-3.5" />
                <span>{tr("复制完整 SHA", "Copy full SHA")}</span>
              </button>
            </>
          )}

          {ctxMenu.kind === "branch" && (
            <>
              <div className="px-2 py-1 text-caption font-mono-code text-[var(--text-muted)] truncate border-b mb-1" style={{ borderColor: "var(--border-subtle)" }}>
                {ctxMenu.branch.name}
              </div>
              <button
                type="button"
                onClick={() => {
                  const tip = ctxMenu.branch.tipOid;
                  setCtxMenu(null);
                  setRefDropdownOpen(false);
                  jumpToCommitByOid(tip);
                }}
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <Crosshair className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />
                <span>{tr("定位图谱到此分支", "Reveal in commit graph")}</span>
              </button>
              {!ctxMenu.branch.isCurrent && (
                <button
                  type="button"
                  onClick={() => {
                    const br = ctxMenu.branch;
                    setCtxMenu(null);
                    setRefDropdownOpen(false);
                    if (br.isRemote) void onCheckoutRemoteBranch(br.name);
                    else void onCheckoutBranch(br.name, false);
                  }}
                  className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
                >
                  <Check className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                  <span>{ctxMenu.branch.isRemote ? tr("检出为本地追踪分支", "Checkout as local branch") : tr("切换到此分支", "Checkout branch")}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() =>
                  openInlineDialog({
                    kind: "create_branch",
                    startPoint: ctxMenu.branch.name,
                    label: ctxMenu.branch.name,
                  })
                }
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{tr("基于此创建新分支...", "New branch from here...")}</span>
              </button>
              {!ctxMenu.branch.isCurrent && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      const name = ctxMenu.branch.name;
                      setCtxMenu(null);
                      setRefDropdownOpen(false);
                      void onMergeBranch(name);
                    }}
                    className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
                  >
                    <GitMerge className="w-3.5 h-3.5 text-[var(--status-ok)]" />
                    <span>{tr(`合并到当前分支 (${gitStatus.branch})`, `Merge into ${gitStatus.branch}`)}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const name = ctxMenu.branch.name;
                      setCtxMenu(null);
                      setRefDropdownOpen(false);
                      void onRebaseOntoBranch(name);
                    }}
                    className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
                  >
                    <ListOrdered className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />
                    <span>{tr("将当前分支变基到此", `Rebase ${gitStatus.branch} onto this`)}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const name = ctxMenu.branch.name;
                      setCtxMenu(null);
                      setRefDropdownOpen(false);
                      setCompareState({
                        title: tr(`对比 ${gitStatus.branch} ↔ ${name}`, `Compare ${gitStatus.branch} ↔ ${name}`),
                        baseRef: "HEAD",
                        targetRef: name,
                      });
                    }}
                    className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
                  >
                    <GitCompareArrows className="w-3.5 h-3.5" />
                    <span>{tr("与当前分支对比差异", "Compare with current branch")}</span>
                  </button>
                </>
              )}
              <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />
              {!ctxMenu.branch.isRemote ? (
                <>
                  <button
                    type="button"
                    onClick={() =>
                      openInlineDialog({ kind: "rename_branch", oldName: ctxMenu.branch.name })
                    }
                    className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
                  >
                    <Pencil className="w-3.5 h-3.5" />
                    <span>{tr("重命名分支...", "Rename branch...")}</span>
                  </button>
                  {!ctxMenu.branch.isCurrent && (
                    <button
                      type="button"
                      onClick={() =>
                        openInlineDialog({ kind: "delete_branch", branchName: ctxMenu.branch.name })
                      }
                      className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--status-err-soft)] text-[var(--status-err)] flex items-center gap-2 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>{tr("删除本地分支...", "Delete local branch...")}</span>
                    </button>
                  )}
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    const slash = ctxMenu.branch.name.indexOf("/");
                    const remote = slash > 0 ? ctxMenu.branch.name.slice(0, slash) : "origin";
                    const br = slash > 0 ? ctxMenu.branch.name.slice(slash + 1) : ctxMenu.branch.name;
                    openInlineDialog({
                      kind: "delete_remote_branch",
                      remote,
                      branch: br,
                      fullName: ctxMenu.branch.name,
                    });
                  }}
                  className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--status-err-soft)] text-[var(--status-err)] flex items-center gap-2 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>{tr("删除远程分支...", "Delete remote branch...")}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  const name = ctxMenu.branch.name;
                  setCtxMenu(null);
                  void handleCopyText(name);
                }}
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <Copy className="w-3.5 h-3.5" />
                <span>{tr("复制分支名", "Copy branch name")}</span>
              </button>
            </>
          )}

          {ctxMenu.kind === "tag" && (
            <>
              <div className="px-2 py-1 text-caption font-mono-code text-[var(--text-muted)] truncate border-b mb-1" style={{ borderColor: "var(--border-subtle)" }}>
                Tag: {ctxMenu.tag.name}
              </div>
              <button
                type="button"
                onClick={() => {
                  const oid = ctxMenu.tag.targetOid;
                  setCtxMenu(null);
                  setRefDropdownOpen(false);
                  jumpToCommitByOid(oid);
                }}
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <Crosshair className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />
                <span>{tr("定位图谱到此标签", "Reveal in commit graph")}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const name = ctxMenu.tag.name;
                  setCtxMenu(null);
                  setRefDropdownOpen(false);
                  void onPushTag(name);
                }}
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <CloudUpload className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                <span>{tr("推送此标签到远端", "Push tag to remote")}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const name = ctxMenu.tag.name;
                  setCtxMenu(null);
                  setRefDropdownOpen(false);
                  void onCheckoutDetached(name);
                }}
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <Check className="w-3.5 h-3.5" />
                <span>{tr("检出此标签 (Detached HEAD)", "Checkout tag (Detached HEAD)")}</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  openInlineDialog({
                    kind: "create_branch",
                    startPoint: ctxMenu.tag.name,
                    label: ctxMenu.tag.name,
                  })
                }
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <GitBranch className="w-3.5 h-3.5" />
                <span>{tr("基于此标签创建分支...", "Create branch from tag...")}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const name = ctxMenu.tag.name;
                  setCtxMenu(null);
                  setRefDropdownOpen(false);
                  void onDeleteTag(name);
                }}
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--status-err-soft)] text-[var(--status-err)] flex items-center gap-2 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>{tr("删除本地标签", "Delete local tag")}</span>
              </button>
            </>
          )}
        </div>
      )}

      {/* NATIVE <dialog> FOR ALL COMMIT & BRANCH SURGERY */}
      <dialog
        ref={actionDialogRef}
        onCancel={(e) => {
          e.preventDefault();
          setInlineDialog(null);
        }}
        onClick={(e) => {
          if (e.target === actionDialogRef.current) setInlineDialog(null);
        }}
        className="rw-dialog w-[min(480px,92vw)] p-0 rounded-[var(--radius-lg)] border overflow-hidden"
        style={{
          backgroundColor: "var(--bg-elevated)",
          borderColor: "var(--border-default)",
          color: "var(--text-primary)",
        }}
      >
        {inlineDialog && (
          <form onSubmit={(e) => void handleSubmitInlineDialog(e)} className="p-4 space-y-3.5">
            {inlineDialog.kind === "create_branch" && (
              <>
                <div className="space-y-1">
                  <h3 className="text-body font-semibold m-0">{tr("新建分支", "Create branch")}</h3>
                  <p className="text-footnote text-[var(--text-muted)] m-0">
                    {tr("基于", "Create local branch from")}{" "}
                    <code className="font-mono-code text-[var(--accent-cyan)]">{inlineDialog.label}</code>
                    {tr(" 创建本地分支", "")}
                  </p>
                </div>
                <input
                  autoFocus
                  type="text"
                  value={dialogInput1}
                  onChange={(e) => setDialogInput1(e.target.value)}
                  placeholder="feat/my-branch"
                  className="rw-input w-full font-mono-code text-footnote"
                />
                <label className="flex items-center gap-2 text-footnote text-[var(--text-secondary)] cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={dialogChecked}
                    onChange={(e) => setDialogChecked(e.target.checked)}
                  />
                  <span>{tr("创建后立即检出该分支", "Checkout branch after creating")}</span>
                </label>
                <div className="flex justify-end gap-2 pt-1">
                  <button type="button" onClick={() => setInlineDialog(null)} className="rw-btn">{tr("取消", "Cancel")}</button>
                  <button type="submit" disabled={!dialogInput1.trim() || dialogBusy} className="rw-btn rw-btn-primary">
                    {dialogBusy ? tr("创建中...", "Creating...") : tr("创建分支", "Create branch")}
                  </button>
                </div>
              </>
            )}

            {inlineDialog.kind === "rename_branch" && (
              <>
                <div className="space-y-1">
                  <h3 className="text-body font-semibold m-0">{tr("重命名分支", "Rename branch")}</h3>
                  <p className="text-footnote text-[var(--text-muted)] m-0">
                    {tr("原分支名：", "Current name: ")}<code className="font-mono-code">{inlineDialog.oldName}</code>
                  </p>
                </div>
                <input
                  autoFocus
                  type="text"
                  value={dialogInput1}
                  onChange={(e) => setDialogInput1(e.target.value)}
                  className="rw-input w-full font-mono-code text-footnote"
                />
                <div className="flex justify-end gap-2 pt-1">
                  <button type="button" onClick={() => setInlineDialog(null)} className="rw-btn">{tr("取消", "Cancel")}</button>
                  <button
                    type="submit"
                    disabled={!dialogInput1.trim() || dialogInput1.trim() === inlineDialog.oldName || dialogBusy}
                    className="rw-btn rw-btn-primary"
                  >
                    {dialogBusy ? tr("重命名中...", "Renaming...") : tr("确认重命名", "Rename")}
                  </button>
                </div>
              </>
            )}

            {inlineDialog.kind === "create_tag" && (
              <>
                <div className="space-y-1">
                  <h3 className="text-body font-semibold m-0">{tr("创建标签 Tag", "Create tag")}</h3>
                  <p className="text-footnote text-[var(--text-muted)] m-0">
                    {tr("目标提交：", "Target commit: ")}<code className="font-mono-code text-[var(--accent-cyan)]">{inlineDialog.label}</code>
                  </p>
                </div>
                <input
                  autoFocus
                  type="text"
                  value={dialogInput1}
                  onChange={(e) => setDialogInput1(e.target.value)}
                  placeholder={tr("标签名（如 v1.2.0）", "Tag name (e.g. v1.2.0)")}
                  className="rw-input w-full font-mono-code text-footnote"
                />
                <textarea
                  rows={2}
                  value={dialogInput2}
                  onChange={(e) => setDialogInput2(e.target.value)}
                  placeholder={tr("附注说明（可选，留空则创建轻量标签）", "Annotation message (optional; leave empty for lightweight tag)")}
                  className="rw-input w-full resize-none text-footnote"
                />
                <div className="flex justify-end gap-2 pt-1">
                  <button type="button" onClick={() => setInlineDialog(null)} className="rw-btn">{tr("取消", "Cancel")}</button>
                  <button type="submit" disabled={!dialogInput1.trim() || dialogBusy} className="rw-btn rw-btn-primary">
                    {dialogBusy ? tr("创建中...", "Creating...") : tr("创建标签", "Create tag")}
                  </button>
                </div>
              </>
            )}

            {inlineDialog.kind === "reword_commit" && (
              <>
                <div className="space-y-1">
                  <h3 className="text-body font-semibold m-0">{tr("改写提交说明 (Reword)", "Reword commit message")}</h3>
                  <p className="text-footnote text-[var(--text-muted)] m-0">
                    {tr("提交", "Commit")}{" "}
                    <code className="font-mono-code text-[var(--accent-cyan)]">{inlineDialog.commit.shortOid}</code>
                    {tr("（执行前将自动创建安全存档）", " (auto checkpoint created before running)")}
                  </p>
                </div>
                <textarea
                  autoFocus
                  rows={5}
                  value={dialogInput1}
                  onChange={(e) => setDialogInput1(e.target.value)}
                  className="rw-input w-full text-footnote leading-relaxed"
                />
                <div className="flex justify-end gap-2 pt-1">
                  <button type="button" onClick={() => setInlineDialog(null)} className="rw-btn">{tr("取消", "Cancel")}</button>
                  <button type="submit" disabled={!dialogInput1.trim() || dialogBusy} className="rw-btn rw-btn-primary">
                    {dialogBusy ? tr("改写中...", "Updating...") : tr("确认改写", "Save")}
                  </button>
                </div>
              </>
            )}

            {inlineDialog.kind === "squash_commits" && (
              <>
                <div className="space-y-1">
                  <h3 className="text-body font-semibold m-0">
                    {tr(`Squash 合并 ${inlineDialog.commits.length} 条提交`, `Squash ${inlineDialog.commits.length} commits`)}
                  </h3>
                  <p className="text-footnote text-[var(--text-muted)] m-0">
                    {tr(
                      `将选中的 ${inlineDialog.commits.length} 条提交压缩为一条干净提交（执行前自动创建安全存档）：`,
                      `Combine ${inlineDialog.commits.length} selected commits into one (auto checkpoint created before running):`
                    )}
                  </p>
                </div>
                <textarea
                  autoFocus
                  rows={5}
                  value={dialogInput1}
                  onChange={(e) => setDialogInput1(e.target.value)}
                  className="rw-input w-full text-footnote leading-relaxed"
                />
                <div className="flex justify-end gap-2 pt-1">
                  <button type="button" onClick={() => setInlineDialog(null)} className="rw-btn">{tr("取消", "Cancel")}</button>
                  <button type="submit" disabled={!dialogInput1.trim() || dialogBusy} className="rw-btn rw-btn-primary">
                    {dialogBusy ? tr("合并中...", "Squashing...") : tr("确认 Squash", "Squash")}
                  </button>
                </div>
              </>
            )}

            {inlineDialog.kind === "drop_commits" && (
              <>
                <div className="space-y-1">
                  <h3 className="text-body font-semibold m-0 text-[var(--status-err)]">
                    {tr(
                      `Drop 丢弃 ${inlineDialog.commits.length} 条提交`,
                      `Drop ${inlineDialog.commits.length} ${inlineDialog.commits.length === 1 ? "commit" : "commits"}`
                    )}
                  </h3>
                  <p className="text-footnote text-[var(--text-muted)] m-0">
                    {tr("将从当前分支历史中移除以下提交（执行前自动创建安全存档）：", "These commits will be removed from the current branch (auto checkpoint created first):")}
                  </p>
                </div>
                <div
                  className="rounded-[var(--radius-sm)] border p-2 max-h-[150px] overflow-y-auto rw-scroll space-y-1 font-mono-code text-footnote"
                  style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-inset)" }}
                >
                  {inlineDialog.commits.map((c) => (
                    <div key={c.oid} className="truncate">
                      <span className="text-[var(--accent-cyan)] mr-1.5">{c.shortOid}</span>
                      <span>{c.subject}</span>
                    </div>
                  ))}
                </div>
                <div className="flex justify-end gap-2 pt-1">
                  <button type="button" onClick={() => setInlineDialog(null)} className="rw-btn">{tr("取消", "Cancel")}</button>
                  <button type="submit" disabled={dialogBusy} className="rw-btn rw-btn-danger">
                    {dialogBusy ? tr("执行中...", "Dropping...") : tr("确认丢弃", "Drop")}
                  </button>
                </div>
              </>
            )}

            {inlineDialog.kind === "delete_branch" && (
              <>
                <div className="space-y-1">
                  <h3 className="text-body font-semibold m-0 text-[var(--status-err)]">{tr("删除本地分支", "Delete local branch")}</h3>
                  <p className="text-footnote text-[var(--text-muted)] m-0">
                    {tr("即将删除本地分支", "Delete local branch")}{" "}
                    <code className="font-mono-code text-[var(--text-primary)]">{inlineDialog.branchName}</code>
                    {tr("。", ".")}
                  </p>
                </div>
                <label className="flex items-center gap-2 text-footnote text-[var(--status-warn)] cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={dialogChecked}
                    onChange={(e) => setDialogChecked(e.target.checked)}
                  />
                  <span>{tr("强制删除 (-D)", "Force delete (-D)")}</span>
                </label>
                <div className="flex justify-end gap-2 pt-1">
                  <button type="button" onClick={() => setInlineDialog(null)} className="rw-btn">{tr("取消", "Cancel")}</button>
                  <button type="submit" disabled={dialogBusy} className="rw-btn rw-btn-danger">
                    {dialogBusy ? tr("删除中...", "Deleting...") : tr("确认删除", "Delete")}
                  </button>
                </div>
              </>
            )}

            {inlineDialog.kind === "delete_remote_branch" && (
              <>
                <div className="space-y-1">
                  <h3 className="text-body font-semibold m-0 text-[var(--status-err)]">{tr("删除远程分支", "Delete remote branch")}</h3>
                  <p className="text-footnote text-[var(--text-muted)] m-0">
                    {tr("即将执行", "Run")}{" "}
                    <code className="font-mono-code text-[var(--text-primary)]">git push {inlineDialog.remote} --delete {inlineDialog.branch}</code>
                    {tr("。", ".")}
                  </p>
                </div>
                <div className="flex justify-end gap-2 pt-1">
                  <button type="button" onClick={() => setInlineDialog(null)} className="rw-btn">{tr("取消", "Cancel")}</button>
                  <button type="submit" disabled={dialogBusy} className="rw-btn rw-btn-danger">
                    {dialogBusy ? tr("删除中...", "Deleting...") : tr("确认删除", "Delete")}
                  </button>
                </div>
              </>
            )}

            {inlineDialog.kind === "reset_commit" && (
              <>
                <div className="space-y-1">
                  <h3 className="text-body font-semibold m-0">{tr(`重置当前分支 (${gitStatus.branch})`, `Reset current branch (${gitStatus.branch})`)}</h3>
                  <p className="text-footnote text-[var(--text-muted)] m-0">
                    {tr("目标提交：", "Target: ")}<code className="font-mono-code text-[var(--accent-cyan)]">{inlineDialog.commit.shortOid}</code> — {inlineDialog.commit.subject}
                  </p>
                </div>
                <div className="space-y-2">
                  <button
                    type="button"
                    disabled={dialogBusy}
                    onClick={() => {
                      const oid = inlineDialog.commit.oid;
                      setDialogBusy(true);
                      void onResetTo(oid, "soft").finally(() => {
                        setDialogBusy(false);
                        setInlineDialog(null);
                      });
                    }}
                    className="w-full text-left p-2.5 rounded-[var(--radius-sm)] border hover:bg-[var(--bg-hover)] cursor-pointer space-y-0.5"
                    style={{ borderColor: "var(--border-subtle)" }}
                  >
                    <div className="text-footnote font-semibold text-[var(--status-ok)]">{tr("Soft (--soft) · 最安全", "Soft (--soft) · Safest")}</div>
                    <div className="text-caption text-[var(--text-muted)]">{tr("仅移动 HEAD，保留暂存区和工作区代码。", "Move HEAD only; keep index and working tree.")}</div>
                  </button>
                  <button
                    type="button"
                    disabled={dialogBusy}
                    onClick={() => {
                      const oid = inlineDialog.commit.oid;
                      setDialogBusy(true);
                      void onResetTo(oid, "mixed").finally(() => {
                        setDialogBusy(false);
                        setInlineDialog(null);
                      });
                    }}
                    className="w-full text-left p-2.5 rounded-[var(--radius-sm)] border hover:bg-[var(--bg-hover)] cursor-pointer space-y-0.5"
                    style={{ borderColor: "var(--border-subtle)" }}
                  >
                    <div className="text-footnote font-semibold text-[var(--accent-cyan)]">{tr("Mixed (--mixed) · 默认", "Mixed (--mixed) · Default")}</div>
                    <div className="text-caption text-[var(--text-muted)]">{tr("移动 HEAD 并清空暂存区，改动保留在工作区。", "Move HEAD and reset index; keep working tree changes.")}</div>
                  </button>
                  <button
                    type="button"
                    disabled={dialogBusy}
                    onClick={() => {
                      const oid = inlineDialog.commit.oid;
                      setDialogBusy(true);
                      void onResetTo(oid, "hard").finally(() => {
                        setDialogBusy(false);
                        setInlineDialog(null);
                      });
                    }}
                    className="w-full text-left p-2.5 rounded-[var(--radius-sm)] border hover:bg-[var(--status-err-soft)] cursor-pointer space-y-0.5"
                    style={{ borderColor: "var(--border-default)" }}
                  >
                    <div className="text-footnote font-semibold text-[var(--status-err)]">
                      {tr("Hard (--hard) · 高危（自动先建安全存档）", "Hard (--hard) · Destructive (auto checkpoint first)")}
                    </div>
                    <div className="text-caption text-[var(--text-muted)]">{tr("丢弃未提交改动并完全重置到此提交。", "Discard all uncommitted changes and reset to this commit.")}</div>
                  </button>
                </div>
                <div className="flex justify-end pt-1">
                  <button type="button" onClick={() => setInlineDialog(null)} className="rw-btn">{tr("取消", "Cancel")}</button>
                </div>
              </>
            )}
          </form>
        )}
      </dialog>
    </div>
  );
}
