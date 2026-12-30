import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Skeleton } from "@/components/ui";
import {
  ArrowLeft,
  ArrowRight,
  Columns2,
  FileCode2,
  FileText,
  FolderOpen,
  FolderTree,
  GitBranch,
  GitCompareArrows,
  PanelLeft,
  Search,
  X,
} from "lucide-react";
import {
  setActiveEditorStatus,
  useTopHeaderActionsSlot,
  useTopHeaderNavSlot,
} from "@/lib/editor-status-store";
import { useKeymap } from "@/context/KeymapContext";
import { resolveFormatOptionsForLanguage, useWorkbench } from "@/context/WorkbenchContext";
import {
  getPathDirname,
  isAbsoluteFilePath,
  normalizePathForCompare,
  splitFileForFs,
  toWorkspaceRelativePath,
} from "@/lib/file-path";
import { useI18n } from "@/lib/i18n";
import { t } from "@/lib/i18n-core";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  FileStatusEntry,
  FileTreeNode,
  GraphCommitNode,
  WindowedFileContent,
  WordDiffResult,
} from "@/types/riffwave";
import type { DiffWorkbenchPaneHandle } from "./code-diff/DiffWorkbenchPane";
import { ExplorerSidebar } from "./code-diff/ExplorerSidebar";
import { capPersistedExpandedDirs } from "./code-diff/explorerTreeModel";
import { FileTypeIcon } from "./code-diff/fileIcons";
import { GitBottomDock, type BottomDockPanel } from "./code-diff/GitBottomDock";
import { parseUnifiedPatch, applyFilePatch, type FilePatch } from "./code-diff/aiPatch";
import { editableTabPath, previewSlot, reviewGroups, type ReviewSource } from "./code-diff/review";
import { GitChangesSidebar } from "./code-diff/GitChangesSidebar";
import { GitDiffEditorTab } from "./code-diff/GitDiffEditorTab";
import { OpenTabsStrip } from "./code-diff/OpenTabsStrip";
import {
  UnifiedCodeEditor,
  type UnifiedCodeEditorHandle,
} from "./code-diff/UnifiedCodeEditor";

const LazyMonacoCodeEditor = lazy(() =>
  import("./code-diff/MonacoCodeEditor").then((m) => ({ default: m.MonacoCodeEditor }))
);
const LazyGitProWorkspace = lazy(() =>
  import("./GitProWorkspace").then((m) => ({ default: m.GitProWorkspace }))
);
const LazyDiffWorkbenchPane = lazy(() =>
  import("./code-diff/DiffWorkbenchPane").then((m) => ({ default: m.DiffWorkbenchPane }))
);
const LazyFindInFilesModal = lazy(() =>
  import("./code-diff/FindInFilesModal").then((m) => ({ default: m.FindInFilesModal }))
);
const LazyQuickOpenModal = lazy(() =>
  import("./code-diff/QuickOpenModal").then((m) => ({ default: m.QuickOpenModal }))
);
const LazyAiPatchReview = lazy(() =>
  import("./code-diff/AiPatchReview").then((m) => ({ default: m.AiPatchReview }))
);
const LazyReviewStream = lazy(() =>
  import("./code-diff/ReviewStream").then((m) => ({ default: m.ReviewStream }))
);
const LazyFileHistoryBlameModal = lazy(() =>
  import("./git-pro/FileHistoryBlameModal").then((m) => ({ default: m.FileHistoryBlameModal }))
);
import {
  buildCodeDiagnostic,
  countTreeFiles,
  getFileName,
  inferLanguageTag,
  type ClosedTabEntry,
  type DiffSourceSpec,
  type EditorBufferState,
  type EditorPaneId,
  type GitDiffTabMeta,
  type PaneTab,
} from "./code-diff/types";
import { useGitTreeMode } from "./git-pro/GitFileList";
import { normalizeRepoKey } from "./git-pro/multiRepo";
import type { GitSubView } from "./git-pro/types";

interface PaneState {
  tabs: PaneTab[];
  activeTabId: string | null;
  activeSymbol: string | null;
}

interface TabViewportState {
  startLine: number;
  windowLimit: number;
  highlightLine: number | null;
  jumpTarget: { line: number; col?: number; token: number } | null;
}

const DEFAULT_VIEWPORT: TabViewportState = {
  startLine: 1,
  windowLimit: 120,
  highlightLine: null,
  jumpTarget: null,
};

const EMPTY_PANE: PaneState = {
  tabs: [],
  activeTabId: null,
  activeSymbol: null,
};

const KEY_CODE_STATE = "rw.codeWorkspaceState.v1";
const MAX_PERSISTED_WORKSPACES = 20;
const MAX_PERSISTED_PASTE_BYTES = 50_000;
const MAX_RECENT_PATHS = 50;

interface PersistedCodeWorkspaceState {
  expandedDirs: Record<string, boolean>;
  panes: {
    left: { tabs: PaneTab[]; activeTabId: string | null };
    right: { tabs: PaneTab[]; activeTabId: string | null };
  };
  splitEnabled: boolean;
  splitRatio: number;
  focusedPane: EditorPaneId;
  recentPaths: string[];
  updatedAt: number;
}

function workspaceStateKey(workspacePath: string): string {
  return workspacePath.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function sanitizeDiffSourceForStorage(src: DiffSourceSpec): DiffSourceSpec {
  if (src.kind === "paste" && src.text && src.text.length > MAX_PERSISTED_PASTE_BYTES) {
    return { ...src, text: "" };
  }
  return src;
}

function sanitizeTabsForStorage(tabs: PaneTab[]): PaneTab[] {
  return tabs.map((t) =>
    t.kind === "diff" && t.diff
      ? {
          ...t,
          diff: {
            left: sanitizeDiffSourceForStorage(t.diff.left),
            right: sanitizeDiffSourceForStorage(t.diff.right),
          },
        }
      : t
  );
}

function loadPersistedCodeState(workspacePath: string): PersistedCodeWorkspaceState | null {
  if (!workspacePath.trim()) return null;
  try {
    const raw = localStorage.getItem(KEY_CODE_STATE);
    if (!raw) return null;
    const all = JSON.parse(raw) as Record<string, PersistedCodeWorkspaceState>;
    const key = workspaceStateKey(workspacePath);
    const entry = all?.[key];
    if (!entry || typeof entry !== "object") return null;
    return entry;
  } catch {
    return null;
  }
}

function savePersistedCodeState(
  workspacePath: string,
  state: Omit<PersistedCodeWorkspaceState, "updatedAt">
): void {
  if (!workspacePath.trim()) return;
  try {
    const raw = localStorage.getItem(KEY_CODE_STATE);
    const all: Record<string, PersistedCodeWorkspaceState> = raw
      ? (JSON.parse(raw) as Record<string, PersistedCodeWorkspaceState>)
      : {};
    const key = workspaceStateKey(workspacePath);
    const cleanedExpanded = capPersistedExpandedDirs(state.expandedDirs, 400);
    all[key] = {
      expandedDirs: cleanedExpanded,
      panes: {
        left: {
          tabs: sanitizeTabsForStorage(state.panes.left.tabs),
          activeTabId: state.panes.left.activeTabId,
        },
        right: {
          tabs: sanitizeTabsForStorage(state.panes.right.tabs),
          activeTabId: state.panes.right.activeTabId,
        },
      },
      splitEnabled: Boolean(state.splitEnabled),
      splitRatio:
        typeof state.splitRatio === "number" && Number.isFinite(state.splitRatio)
          ? Math.min(0.8, Math.max(0.2, state.splitRatio))
          : 0.5,
      focusedPane: state.focusedPane === "right" ? "right" : "left",
      recentPaths: state.recentPaths.slice(0, MAX_RECENT_PATHS),
      updatedAt: Date.now(),
    };

    const entries = Object.entries(all).sort(
      (a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0)
    );
    const trimmed = Object.fromEntries(entries.slice(0, MAX_PERSISTED_WORKSPACES));
    localStorage.setItem(KEY_CODE_STATE, JSON.stringify(trimmed));
  } catch {
    // ignore storage quota errors
  }
}

function makeFileTab(path: string, language?: string): PaneTab {
  return {
    id: `file:${path}`,
    kind: "file",
    path,
    name: getFileName(path),
    language,
  };
}

let diffTabSeq = 1;

function makeDiffTab(
  left: DiffSourceSpec,
  right: DiffSourceSpec,
  title?: string
): PaneTab {
  const id = `diff:${diffTabSeq++}:${Date.now()}`;
  const targetPath = right.path || left.path || "";
  const defaultTitle =
    title ||
    (targetPath ? t(`差异: ${getFileName(targetPath)}`, `Diff: ${getFileName(targetPath)}`) : t("文本比对", "Text Compare"));
  return {
    id,
    kind: "diff",
    path: targetPath,
    name: defaultTitle,
    language: targetPath ? inferLanguageTag(targetPath) : "text",
    diff: { left, right },
  };
}

function sortPinnedFirst(tabs: PaneTab[]): PaneTab[] {
  const pinned = tabs.filter((t) => t.pinned);
  const normal = tabs.filter((t) => !t.pinned);
  return [...pinned, ...normal];
}

function normSlash(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

function resolveRepoFileToTabPath(
  workspacePath: string,
  repoRoot: string | undefined,
  repoRelPath: string
): string {
  const norm = normSlash(repoRelPath);
  if (!norm) return "";
  if (
    repoRoot &&
    repoRoot.trim() &&
    workspacePath.trim() &&
    normalizePathForCompare(repoRoot) !== normalizePathForCompare(workspacePath)
  ) {
    const abs = `${repoRoot.replace(/[\\/]+$/, "")}/${norm}`;
    return toWorkspaceRelativePath(workspacePath, abs) ?? abs;
  }
  return norm;
}

function findTreeNode(nodes: FileTreeNode[], relPath: string): FileTreeNode | null {
  const target = normSlash(relPath);
  for (const n of nodes) {
    if (normSlash(n.path) === target) return n;
    if (n.isDir && n.children && n.children.length > 0) {
      const hit = findTreeNode(n.children, target);
      if (hit) return hit;
    }
  }
  return null;
}

function patchTreeChildren(
  nodes: FileTreeNode[],
  relPath: string,
  children: FileTreeNode[]
): FileTreeNode[] {
  const target = normSlash(relPath);
  return nodes.map((n) => {
    if (normSlash(n.path) === target) {
      return { ...n, children, hasChildren: children.length > 0 };
    }
    if (n.isDir && n.children && n.children.length > 0) {
      const updated = patchTreeChildren(n.children, target, children);
      if (updated !== n.children) return { ...n, children: updated };
    }
    return n;
  });
}

export function CodeDiffWorkspace() {
  const {
    workspacePath,
    hasWorkspace,
    standaloneFiles,
    pendingReview,
    setPendingReview,
    pendingPatch,
    setPendingPatch,
    queuedOpenFiles,
    ackQueuedOpenFiles,
    removeStandaloneFile,
    requestOpenWorkspace,
    pickAndOpenFiles,
    activeTab,
    launchpadOpen,
    isTauri,
    sidebarOpen,
    setSidebarOpen,
    handoffToAi,
    gitStatus,
    gitRepositories,
    gitReposScanning,
    activeGitRepoPath,
    hiddenGitRepoCount,
    totalGitChangesCount,
    totalGitConflictCount,
    selectGitRepo,
    addGitRepository,
    hideGitRepository,
    restoreHiddenGitRepositories,
    refreshGitRepositories,
    refreshGitStatus,
    checkpoints,
    preferences,
    agentEditingPaths,
    notify,
  } = useWorkbench();
  const { tr } = useI18n();

  const gitRepoPath = activeGitRepoPath || gitStatus?.repoRoot || workspacePath;
  const [justSavedPaths, setJustSavedPaths] = useState<Record<string, boolean>>({});
  const autoSaveTimersRef = useRef<Map<string, number>>(new Map());
  const loadingDirsRef = useRef<Set<string>>(new Set());
  const buffersRef = useRef<Record<string, EditorBufferState>>({});
  const savingPathsRef = useRef<Record<string, boolean>>({});
  const dirtyPathsRef = useRef<Set<string>>(new Set());

  const isWorkspaceVisible = (activeTab === "code" || activeTab === "git") && !launchpadOpen;
  const topHeaderNavSlot = useTopHeaderNavSlot();
  const topHeaderActionsSlot = useTopHeaderActionsSlot();
  const [paneActionSlotEl, setPaneActionSlotEl] = useState<Record<EditorPaneId, HTMLDivElement | null>>({
    left: null,
    right: null,
  });
  const leftActionSlotRef = useCallback((el: HTMLDivElement | null) => {
    setPaneActionSlotEl((prev) => (prev.left === el ? prev : { ...prev, left: el }));
  }, []);
  const rightActionSlotRef = useCallback((el: HTMLDivElement | null) => {
    setPaneActionSlotEl((prev) => (prev.right === el ? prev : { ...prev, right: el }));
  }, []);

  const { subscribeAction, formatShortcut } = useKeymap();

  // Unified Code × Git Sidebar & Bottom Dock state
  const [sidebarMode, setSidebarMode] = useState<"files" | "changes">("files");
  const [bottomDockPanel, setBottomDockPanel] = useState<BottomDockPanel>(null);
  const [rebaseBase, setRebaseBase] = useState<string>();
  const [maximizedGitView, setMaximizedGitView] = useState<GitSubView | null>(null);
  const [reviewFilter, setReviewFilter] = useState("");
  const treeMode = useGitTreeMode("changes");
  const review = useMemo(
    () => reviewGroups(gitStatus?.files ?? [], reviewFilter, treeMode),
    [gitStatus?.files, reviewFilter, treeMode]
  );
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    Math.max(240, Math.min(560, Number(localStorage.getItem("rw.code.sidebarWidth")) || 312))
  );
  const resizeStart = useRef({ x: 0, width: 0 });
  const [gitDiffNonce, setGitDiffNonce] = useState(0);
  const [historyModal, setHistoryModal] = useState<{
    open: boolean;
    filePath: string;
    tab: "history" | "blame";
    repoRoot?: string;
  }>({ open: false, filePath: "", tab: "history" });

  // When a shortcut or command triggers `activeTab === "git"`, smoothly focus the Changes sidebar
  useEffect(() => {
    if (activeTab === "git" && !launchpadOpen) {
      setSidebarOpen(true);
      setSidebarMode("changes");
    }
  }, [activeTab, launchpadOpen, setSidebarOpen]);

  useEffect(() => {
    setReviewFilter("");
    setMaximizedGitView(null);
    setHistoryModal({ open: false, filePath: "", tab: "history" });
  }, [workspacePath]);

  // Explorer state
  const [tree, setTree] = useState<FileTreeNode[]>([]);
  const treeRef = useRef<FileTreeNode[]>(tree);
  treeRef.current = tree;
  const [treeLoading, setTreeLoading] = useState(false);
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const expandedDirsRef = useRef(expandedDirs);
  expandedDirsRef.current = expandedDirs;

  // Split Pane state (1 or 2 independent panes)
  const [splitEnabled, setSplitEnabled] = useState(false);
  const [splitRatio, setSplitRatio] = useState(0.5);
  const [focusedPane, setFocusedPane] = useState<EditorPaneId>("left");
  const [panes, setPanes] = useState<Record<EditorPaneId, PaneState>>({
    left: EMPTY_PANE,
    right: EMPTY_PANE,
  });
  const panesRef = useRef(panes);
  panesRef.current = panes;
  const gitRepoPathRef = useRef(gitRepoPath);
  gitRepoPathRef.current = gitRepoPath;

  const collectReferencedBufferPaths = useCallback(
    (paneMap: Record<EditorPaneId, PaneState>): Set<string> => {
      const refs = new Set<string>();
      for (const pane of [paneMap.left, paneMap.right]) {
        for (const t of pane.tabs) {
          if (t.kind === "file" && t.path) {
            refs.add(t.path);
          } else if (t.kind === "diff" && t.diff) {
            if (t.diff.left.path) refs.add(t.diff.left.path);
            if (t.diff.right.path) refs.add(t.diff.right.path);
          } else if (t.kind === "git_diff" && t.gitDiff) {
            refs.add(
              resolveRepoFileToTabPath(
                workspacePath,
                t.gitDiff.repoRoot || gitRepoPathRef.current,
                t.gitDiff.filePath
              )
            );
          }
        }
      }
      return refs;
    },
    [workspacePath]
  );

  const pruneClosedCleanBuffers = useCallback(
    (nextPanes: Record<EditorPaneId, PaneState>) => {
      const keep = collectReferencedBufferPaths(nextPanes);
      setBuffers((prev) => {
        let changed = false;
        const next: Record<string, EditorBufferState> = {};
        for (const [k, b] of Object.entries(prev)) {
          if (keep.has(k) || b.loading || b.draftContent !== b.savedContent) {
            next[k] = b;
          } else {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      setWindowDataMap((prev) => {
        let changed = false;
        const next: Record<string, WindowedFileContent | null> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (keep.has(k)) {
            next[k] = v;
          } else {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      setWindowErrorMap((prev) => {
        let changed = false;
        const next: Record<string, string | null> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (keep.has(k)) {
            next[k] = v;
          } else {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    },
    [collectReferencedBufferPaths]
  );
  const [closedTabs, setClosedTabs] = useState<ClosedTabEntry[]>([]);
  const [recentPaths, setRecentPaths] = useState<string[]>([]);
  const navBackRef = useRef<Array<{ path: string; line: number; col: number }>>([]);
  const navForwardRef = useRef<Array<{ path: string; line: number; col: number }>>([]);
  const [navVersion, setNavVersion] = useState(0);
  const navHandlersRef = useRef<{ goBack: () => void; goForward: () => void }>({
    goBack: () => {},
    goForward: () => {},
  });

  // Per-tab viewport state (keyed by `${paneId}:${tabId}`)
  const [viewports, setViewports] = useState<Record<string, TabViewportState>>({});

  // Shared file buffers & Mmap windowed reads across panes
  const [buffers, setBuffers] = useState<Record<string, EditorBufferState>>({});
  const [windowDataMap, setWindowDataMap] = useState<
    Record<string, WindowedFileContent | null>
  >({});
  const [windowLoadingMap, setWindowLoadingMap] = useState<Record<string, boolean>>({});
  const [windowErrorMap, setWindowErrorMap] = useState<Record<string, string | null>>({});
  const [savingPaths, setSavingPaths] = useState<Record<string, boolean>>({});

  // Diff candidate set via Explorer context menu
  const [diffLeftCandidate, setDiffLeftCandidate] = useState<DiffSourceSpec | null>(null);

  // Modals
  const [findModal, setFindModal] = useState<{
    open: boolean;
    mode: "search" | "replace";
    initialScopePath: string | null;
    initialQuery?: string;
  }>({ open: false, mode: "search", initialScopePath: null });
  const [quickOpenOpen, setQuickOpenOpen] = useState(false);
  const [historyModalMounted, setHistoryModalMounted] = useState(false);
  const [findModalMounted, setFindModalMounted] = useState(false);
  const [quickOpenMounted, setQuickOpenMounted] = useState(false);

  useEffect(() => {
    if (historyModal.open) setHistoryModalMounted(true);
  }, [historyModal.open]);
  useEffect(() => {
    if (findModal.open) setFindModalMounted(true);
  }, [findModal.open]);
  useEffect(() => {
    if (quickOpenOpen) setQuickOpenMounted(true);
  }, [quickOpenOpen]);

  // Imperative refs per pane
  const editorRefs = useRef<Record<EditorPaneId, UnifiedCodeEditorHandle | null>>({
    left: null,
    right: null,
  });
  const diffRefs = useRef<Record<EditorPaneId, DiffWorkbenchPaneHandle | null>>({
    left: null,
    right: null,
  });
  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const draggingSplitRef = useRef(false);
  const treeReqIdRef = useRef(0);
  const jumpTokenRef = useRef(1);
  const hydratedWorkspaceRef = useRef<string | null>(null);
  const wasWideRef = useRef(
    typeof window !== "undefined" ? window.innerWidth >= 1100 : true
  );

  // Auto-collapse sidebar on narrow viewports
  useEffect(() => {
    if (window.innerWidth < 1100) {
      setSidebarOpen(false);
    }
    const onResize = () => {
      const isWide = window.innerWidth >= 1100;
      if (wasWideRef.current && !isWide) {
        setSidebarOpen(false);
      }
      wasWideRef.current = isWide;
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [setSidebarOpen]);

  // Hydrate persisted state (or preserve standalone external files when no workspace) on workspace switch
  useEffect(() => {
    if (!workspacePath.trim()) {
      hydratedWorkspaceRef.current = workspacePath;
      return;
    }
    const saved = loadPersistedCodeState(workspacePath);
    if (saved) {
      const normExpanded: Record<string, boolean> = {};
      for (const [dir, isOpen] of Object.entries(saved.expandedDirs ?? {})) {
        if (isOpen) {
          const norm = dir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
          if (norm) normExpanded[norm] = true;
        }
      }
      setExpandedDirs(normExpanded);
      setPanes({
        left: {
          tabs: Array.isArray(saved.panes?.left?.tabs) ? saved.panes.left.tabs : [],
          activeTabId: saved.panes?.left?.activeTabId ?? null,
          activeSymbol: null,
        },
        right: {
          tabs: Array.isArray(saved.panes?.right?.tabs) ? saved.panes.right.tabs : [],
          activeTabId: saved.panes?.right?.activeTabId ?? null,
          activeSymbol: null,
        },
      });
      setSplitEnabled(Boolean(saved.splitEnabled));
      setSplitRatio(
        typeof saved.splitRatio === "number" && Number.isFinite(saved.splitRatio)
          ? Math.min(0.8, Math.max(0.2, saved.splitRatio))
          : 0.5
      );
      setFocusedPane(saved.focusedPane === "right" ? "right" : "left");
      setRecentPaths(Array.isArray(saved.recentPaths) ? saved.recentPaths.slice(0, MAX_RECENT_PATHS) : []);
    } else {
      setExpandedDirs({});
      setPanes({ left: EMPTY_PANE, right: EMPTY_PANE });
      setSplitEnabled(false);
      setSplitRatio(0.5);
      setFocusedPane("left");
      setRecentPaths([]);
    }

    setClosedTabs([]);
    setViewports({});
    setBuffers({});
    setWindowDataMap({});
    setWindowLoadingMap({});
    setWindowErrorMap({});
    setSavingPaths({});
    setDiffLeftCandidate(null);
    hydratedWorkspaceRef.current = workspacePath;
  }, [workspacePath]);

  // Persist explorer & tab layout per workspace (debounced so "全部展开" never stalls the main thread)
  useEffect(() => {
    if (!workspacePath.trim()) return;
    if (hydratedWorkspaceRef.current !== workspacePath) return;
    const timer = window.setTimeout(() => {
      savePersistedCodeState(workspacePath, {
        expandedDirs,
        panes: {
          left: { tabs: panes.left.tabs, activeTabId: panes.left.activeTabId },
          right: { tabs: panes.right.tabs, activeTabId: panes.right.activeTabId },
        },
        splitEnabled,
        splitRatio,
        focusedPane,
        recentPaths,
      });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [
    workspacePath,
    expandedDirs,
    panes,
    splitEnabled,
    splitRatio,
    focusedPane,
    recentPaths,
  ]);

  const workspaceName = useMemo(() => {
    const parts = workspacePath.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || workspacePath || tr("工作区", "Workspace");
  }, [workspacePath, tr]);

  const totalTreeFiles = useMemo(() => countTreeFiles(tree), [tree]);

  const dirtyPaths = useMemo(() => {
    const set = new Set<string>();
    for (const [path, buf] of Object.entries(buffers)) {
      if (buf.loaded && !buf.readOnly && buf.draftContent !== buf.savedContent) {
        set.add(path);
      }
    }
    return set;
  }, [buffers]);

  // Build real gitStatusMap across ALL discovered repositories so Explorer badges work in multi-repo workspaces
  const gitStatusMap = useMemo(() => {
    const map: Record<string, string> = {};
    const statusFromEntry = (f: { isConflicted: boolean; isUntracked: boolean; unstagedStatus?: string | null; stagedStatus?: string | null }) => {
      if (f.isConflicted) return "U";
      if (f.isUntracked) return "?";
      const s = (f.unstagedStatus || f.stagedStatus || "").trim();
      return s ? s[0].toUpperCase() : "M";
    };
    for (const repo of gitRepositories) {
      for (const f of repo.files) {
        const key = resolveRepoFileToTabPath(workspacePath, repo.repoRoot, f.path);
        if (key) map[key] = statusFromEntry(f);
      }
    }
    if (gitStatus?.files) {
      for (const f of gitStatus.files) {
        const key = resolveRepoFileToTabPath(workspacePath, gitStatus.repoRoot, f.path);
        if (key) map[key] = statusFromEntry(f);
      }
    }
    return map;
  }, [gitRepositories, gitStatus, workspacePath]);

  const changesByPath = useMemo(() => new Map(
    (gitStatus?.files ?? []).map((file) => [
      resolveRepoFileToTabPath(workspacePath, gitRepoPath, file.path), file
    ])
  ), [gitStatus, gitRepoPath, workspacePath]);

  const allRepoChangesByPath = useMemo(() => {
    const map = new Map<string, { file: FileStatusEntry; repoRoot: string }>();
    for (const repo of gitRepositories) {
      for (const file of repo.files) {
        const key = resolveRepoFileToTabPath(workspacePath, repo.repoRoot, file.path);
        if (key) map.set(key, { file, repoRoot: repo.repoRoot });
      }
    }
    if (gitStatus?.files) {
      for (const file of gitStatus.files) {
        const key = resolveRepoFileToTabPath(workspacePath, gitStatus.repoRoot, file.path);
        if (key) map.set(key, { file, repoRoot: gitStatus.repoRoot });
      }
    }
    return map;
  }, [gitRepositories, gitStatus, workspacePath]);
  const dirtyRepoPaths = useMemo(() => {
    const paths = new Set<string>();
    for (const path of dirtyPaths) {
      const file = changesByPath.get(path);
      if (file) paths.add(file.path);
    }
    return paths;
  }, [dirtyPaths, changesByPath]);

  const getActiveTab = useCallback(
    (paneId: EditorPaneId): PaneTab | null => {
      const p = panes[paneId];
      if (!p.activeTabId) return null;
      return p.tabs.find((t) => t.id === p.activeTabId) ?? null;
    },
    [panes]
  );

  const focusedTab = getActiveTab(focusedPane);
  const activeFilePath = focusedTab?.kind === "file" ? focusedTab.path : null;

  const locatableActivePath = useMemo(() => {
    if (!focusedTab || !workspacePath.trim()) return null;
    let candidate: string | null = null;
    if (focusedTab.kind === "file") {
      candidate = focusedTab.path;
    } else if (focusedTab.kind === "git_diff") {
      candidate = focusedTab.gitDiff?.filePath
        ? resolveRepoFileToTabPath(workspacePath, focusedTab.gitDiff.repoRoot || gitRepoPath, focusedTab.gitDiff.filePath)
        : null;
    } else if (focusedTab.kind === "diff") {
      candidate = focusedTab.diff?.right.path || focusedTab.diff?.left.path || null;
    }
    if (!candidate) return null;
    if (isAbsoluteFilePath(candidate)) {
      const rel = toWorkspaceRelativePath(workspacePath, candidate);
      return rel ? normSlash(rel) : null;
    }
    const norm = normSlash(candidate);
    return norm || null;
  }, [focusedTab, gitRepoPath, workspacePath]);

  const handleLocateActiveFile = useCallback(
    async (targetRelPath: string) => {
      const normTarget = normSlash(targetRelPath);
      if (!normTarget || !workspacePath.trim()) return;
      setSidebarOpen(true);
      setSidebarMode("files");

      const parts = normTarget.split("/").filter(Boolean);
      const ancestorDirs: string[] = [];
      for (let i = 1; i < parts.length; i++) {
        ancestorDirs.push(parts.slice(0, i).join("/"));
      }
      if (ancestorDirs.length > 0) {
        setExpandedDirs((prev) => {
          const next = { ...prev };
          for (const dir of ancestorDirs) {
            next[dir] = true;
          }
          return next;
        });
      }

      let currentTree = treeRef.current;
      for (const dir of ancestorDirs) {
        const node = findTreeNode(currentTree, dir);
        if (
          node?.isDir &&
          (!node.children || node.children.length === 0) &&
          node.hasChildren !== false
        ) {
          if (loadingDirsRef.current.has(dir)) continue;
          loadingDirsRef.current.add(dir);
          try {
            const loaded = await riffwaveApi.listDirectory(workspacePath, dir, true);
            currentTree = patchTreeChildren(currentTree, dir, loaded);
            treeRef.current = currentTree;
            setTree(currentTree);
          } catch {
            // ignore transient fs errors
          } finally {
            loadingDirsRef.current.delete(dir);
          }
        }
      }
    },
    [setSidebarOpen, workspacePath]
  );

  // Load workspace file tree
  const loadTree = useCallback(async () => {
    if (!workspacePath.trim()) {
      setTree([]);
      return;
    }
    const reqId = ++treeReqIdRef.current;
    setTreeLoading(true);
    try {
      const nodes = await riffwaveApi.buildFileTree(workspacePath, true);
      if (reqId === treeReqIdRef.current) {
        setTree(nodes);
        // Hydrate any persisted expanded lazy directories (e.g. target/, node_modules/) in O(N)
        const dirMap = new Map<string, FileTreeNode>();
        const indexDirs = (list: FileTreeNode[]) => {
          for (let i = 0; i < list.length; i++) {
            const n = list[i];
            if (!n.isDir) continue;
            dirMap.set(normSlash(n.path), n);
            if (n.children && n.children.length > 0) indexDirs(n.children);
          }
        };
        indexDirs(nodes);

        const openDirs = Object.entries(expandedDirsRef.current)
          .filter(([, isOpen]) => isOpen)
          .map(([d]) => normSlash(d));
        for (const dir of openDirs) {
          const node = dirMap.get(dir);
          if (
            node?.isDir &&
            (!node.children || node.children.length === 0) &&
            node.hasChildren !== false &&
            !loadingDirsRef.current.has(dir)
          ) {
            loadingDirsRef.current.add(dir);
            void riffwaveApi
              .listDirectory(workspacePath, dir, true)
              .then((loaded) => {
                if (reqId === treeReqIdRef.current) {
                  setTree((prev) => patchTreeChildren(prev, dir, loaded));
                }
              })
              .catch(() => undefined)
              .finally(() => {
                loadingDirsRef.current.delete(dir);
              });
          }
        }
      }
    } catch (err) {
      if (reqId === treeReqIdRef.current) {
        setTree([]);
        notify(
          "error",
          tr("加载文件树失败", "Failed to load file tree"),
          err instanceof Error ? err.message : String(err)
        );
      }
    } finally {
      if (reqId === treeReqIdRef.current) {
        setTreeLoading(false);
      }
    }
  }, [workspacePath, notify]);

  useEffect(() => {
    void loadTree();
  }, [loadTree]);

  // Load file window (used for Mmap read-only large files & binary sniff)
  const loadFileWindow = useCallback(
    async (path: string, start: number, limit: number) => {
      if (!path) return;
      const { root, rel, isExternal } = splitFileForFs(workspacePath, path);
      if (!isExternal && !root.trim()) return;
      setWindowLoadingMap((prev) => ({ ...prev, [path]: true }));
      setWindowErrorMap((prev) => ({ ...prev, [path]: null }));
      try {
        const data = await riffwaveApi.readFileWindow(root, rel, start, limit);
        setWindowDataMap((prev) => ({ ...prev, [path]: data }));
        setPanes((prev) => {
          const patch = (tabs: PaneTab[]) =>
            tabs.map((t) =>
              t.kind === "file" && t.path === path
                ? {
                    ...t,
                    language: data.language,
                    readOnly: data.isBinary || data.fileSize > 2 * 1024 * 1024,
                  }
                : t
            );
          return {
            left: { ...prev.left, tabs: patch(prev.left.tabs) },
            right: { ...prev.right, tabs: patch(prev.right.tabs) },
          };
        });
      } catch (err) {
        setWindowDataMap((prev) => ({ ...prev, [path]: null }));
        setWindowErrorMap((prev) => ({
          ...prev,
          [path]: err instanceof Error ? err.message : String(err),
        }));
      } finally {
        setWindowLoadingMap((prev) => ({ ...prev, [path]: false }));
      }
    },
    [workspacePath]
  );

  // Load full editable buffer (≤ 2 MB) cleanly; sets readOnly/blockedReason honestly if >2MB or binary
  const loadFullBuffer = useCallback(
    async (path: string, forceReload = false) => {
      if (!path) return;
      const { root, rel, isExternal } = splitFileForFs(workspacePath, path);
      if (!isExternal && !root.trim()) return;
      const existing = buffersRef.current[path];
      if (existing?.loading || (existing?.loaded && existing.draftContent !== existing.savedContent)) return;
      if (!forceReload && existing?.loaded) return;

      setBuffers((prev) => ({
        ...prev,
        [path]: {
          path,
          savedContent: prev[path]?.savedContent ?? "",
          draftContent: prev[path]?.draftContent ?? "",
          fileSize: prev[path]?.fileSize ?? 0,
          totalLines: prev[path]?.totalLines ?? 0,
          language: prev[path]?.language ?? inferLanguageTag(path),
          loaded: false,
          loading: true,
          blockedReason: null,
        },
      }));

      try {
        const full = await riffwaveApi.readFullFileText(root, rel);
        if (hydratedWorkspaceRef.current !== workspacePath || dirtyPathsRef.current.has(path)) return;
        setBuffers((prev) => ({
          ...prev,
          [path]: {
            path,
            savedContent: full.content,
            draftContent: full.content,
            fileSize: full.fileSize,
            totalLines: full.totalLines,
            language: full.language,
            loaded: true,
            loading: false,
            readOnly: false,
            isBinary: false,
            blockedReason: null,
          },
        }));
      } catch (err) {
        if (hydratedWorkspaceRef.current !== workspacePath || dirtyPathsRef.current.has(path)) return;
        const reason = err instanceof Error ? err.message : String(err);
        setBuffers((prev) => ({
          ...prev,
          [path]: {
            path,
            savedContent: "",
            draftContent: "",
            fileSize: 0,
            totalLines: 0,
            language: inferLanguageTag(path),
            loaded: false,
            loading: false,
            readOnly: true,
            blockedReason: reason,
          },
        }));
        // Ensure Mmap window is loaded so large/binary files render transparently!
        void loadFileWindow(path, 1, 120);
      }
    },
    [workspacePath, loadFileWindow]
  );

  // Ensure active file tab in each visible pane loads its buffer & sniff window
  const ensureFileLoaded = useCallback(
    (path: string, startLine = 1, limit = 120) => {
      if (!windowDataMap[path] && !windowLoadingMap[path]) {
        void loadFileWindow(path, startLine, limit);
      }
      if (!buffers[path]) {
        void loadFullBuffer(path);
      }
    },
    [windowDataMap, windowLoadingMap, buffers, loadFileWindow, loadFullBuffer]
  );

  useEffect(() => {
    const activeIds: EditorPaneId[] = splitEnabled ? ["left", "right"] : ["left"];
    for (const pid of activeIds) {
      const tab = getActiveTab(pid);
      if (tab?.kind === "file") {
        const vp = viewports[`${pid}:${tab.id}`] ?? DEFAULT_VIEWPORT;
        ensureFileLoaded(tab.path, vp.startLine, vp.windowLimit);
      }
    }
  }, [splitEnabled, panes, viewports, getActiveTab, ensureFileLoaded]);

  // Open a file tab into target pane (defaults to focused pane)
  const openFile = useCallback(
    (
      path: string,
      opts?: { line?: number; col?: number; splitRight?: boolean; paneId?: EditorPaneId; prepared?: boolean }
    ) => {
      const normalized = path.replace(/\\/g, "/");
      const targetPane: EditorPaneId = opts?.splitRight
        ? "right"
        : opts?.paneId ?? focusedPane;

      if (opts?.splitRight) {
        setSplitEnabled(true);
      }
      setFocusedPane(targetPane);
      setRecentPaths((prev) => [
        normalized,
        ...prev.filter((p) => p !== normalized),
      ].slice(0, 30));

      const tabId = `file:${normalized}`;
      setPanes((prev) => {
        const cur = prev[targetPane];
        const exists = cur.tabs.some((t) => t.id === tabId);
        const nextTabs = exists
          ? cur.tabs
          : sortPinnedFirst([...cur.tabs, makeFileTab(normalized)]);
        return {
          ...prev,
          [targetPane]: { ...cur, tabs: nextTabs, activeTabId: tabId },
        };
      });

      const buf = buffersRef.current[normalized];
      if (!opts?.prepared && !buf) {
        ensureFileLoaded(normalized);
      } else if (
        !opts?.prepared && buf?.loaded &&
        !buf.readOnly &&
        buf.draftContent === buf.savedContent &&
        buf.fileSize === 0
      ) {
        void loadFullBuffer(normalized, true);
      }
      if (typeof opts?.line === "number" && opts.line > 0) {
        const token = jumpTokenRef.current++;
        const nextStart = Math.max(1, opts.line - 12);
        setViewports((prev) => {
          const curVp = prev[`${targetPane}:${tabId}`] ?? DEFAULT_VIEWPORT;
          return {
            ...prev,
            [`${targetPane}:${tabId}`]: {
              ...curVp,
              startLine: nextStart,
              highlightLine: opts.line ?? null,
              jumpTarget: { line: opts.line!, col: opts.col, token },
            },
          };
        });
        // If file is large Mmap, reload window at jumped line
        if (buf?.readOnly || (windowDataMap[normalized]?.fileSize ?? 0) > 2 * 1024 * 1024) {
          void loadFileWindow(normalized, nextStart, 120);
        }
      }
    },
    [focusedPane, windowDataMap, loadFileWindow, loadFullBuffer, ensureFileLoaded]
  );

  // Open a Diff tab cleanly alongside file tabs
  const openDiffTab = useCallback(
    (
      left: DiffSourceSpec,
      right: DiffSourceSpec,
      opts?: { title?: string; paneId?: EditorPaneId; splitRight?: boolean }
    ) => {
      const targetPane: EditorPaneId = opts?.splitRight
        ? "right"
        : opts?.paneId ?? focusedPane;
      if (opts?.splitRight) setSplitEnabled(true);
      setFocusedPane(targetPane);
      const tab = makeDiffTab(left, right, opts?.title);
      setPanes((prev) => ({
        ...prev,
        [targetPane]: {
          ...prev[targetPane],
          tabs: sortPinnedFirst([...prev[targetPane].tabs, tab]),
          activeTabId: tab.id,
        },
      }));
    },
    [focusedPane]
  );

  const handleCompareWithSaved = useCallback(
    (path: string, paneId?: EditorPaneId) => {
      openDiffTab(
        { kind: "disk", path, label: `${getFileName(path)} (${tr("已保存", "Saved")})` },
        { kind: "buffer", path, label: `${getFileName(path)} (${tr("编辑中", "Draft")})` },
        { title: `${tr("未保存", "Unsaved")}: ${getFileName(path)}`, paneId }
      );
    },
    [openDiffTab, tr]
  );

  const handleCompareWithGitHead = useCallback(
    (path: string, paneId?: EditorPaneId) => {
      if (!hasWorkspace || isAbsoluteFilePath(path)) {
        notify("info", tr("外部独立文件不支持与 Git HEAD 对比", "External files cannot be compared with Git HEAD"));
        return;
      }
      const hasDirty = dirtyPaths.has(path);
      openDiffTab(
        { kind: "git_head", path, label: `${getFileName(path)} (HEAD)` },
        {
          kind: hasDirty ? "buffer" : "disk",
          path,
          label: `${getFileName(path)} (${hasDirty ? tr("缓冲区", "Buffer") : tr("工作区", "Working Tree")})`,
        },
        { title: `HEAD: ${getFileName(path)}`, paneId }
      );
    },
    [dirtyPaths, hasWorkspace, notify, openDiffTab, tr]
  );

  const preview = useMemo(() => {
    if (!pendingPatch || pendingPatch.workspace !== workspacePath) return null;
    try {
      return { files: parseUnifiedPatch(pendingPatch.text) };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }, [pendingPatch, workspacePath]);
  useEffect(() => {
    if (!preview) return;
    if (preview.error) {
      notify("warn", tr("无法预览补丁", "Cannot preview patch"), preview.error);
      setPendingPatch(null);
      return;
    }
    setMaximizedGitView(null);
  }, [preview, notify, setPendingPatch, tr]);

  const currentPatch = useRef(pendingPatch);
  currentPatch.current = pendingPatch;
  const applyPatch = async (accepted: FilePatch[]) => {
    // 先核对全部文件。任一文件失效时不向任何编辑器写入内容。
    const prepared: Record<string, EditorBufferState> = {};
    for (const { path, blocks } of accepted) {
      if (pendingPatch !== currentPatch.current) throw new Error(tr("预览已关闭", "Preview closed"));
      const prior = buffersRef.current[path];
      if (prior?.readOnly || prior?.loading || savingPathsRef.current[path]) throw new Error(tr(`${path} 正在读写或只读`, `${path} is busy or read-only`));
      const full = await riffwaveApi.readFullFileText(workspacePath, path);
      if (prior?.loaded && prior.savedContent !== full.content) throw new Error(tr(`${path} 的磁盘内容已变化，请刷新`, `${path} changed on disk; please refresh`));
      const original = prior?.loaded ? prior.draftContent : full.content;
      try {
        prepared[path] = {
          path, savedContent: full.content, draftContent: applyFilePatch(original, blocks),
          fileSize: full.fileSize, totalLines: full.totalLines, language: full.language,
          loaded: true, loading: false, readOnly: false, isBinary: false, blockedReason: null,
        };
      } catch (error) {
        throw new Error(`${path} · ${error instanceof Error ? error.message : String(error)}`);
      }
      if (prior !== buffersRef.current[path]) throw new Error(tr(`${path} 的编辑内容已变化，请重试`, `${path} buffer changed; please retry`));
    }
    if (pendingPatch !== currentPatch.current || hydratedWorkspaceRef.current !== workspacePath || accepted.some(({ path }) =>
      buffersRef.current[path] !== buffers[path] || savingPathsRef.current[path])) {
      throw new Error(tr("编辑器已变化，请重新检查补丁", "Editor state changed; please re-check the patch"));
    }
    setBuffers((prev) => ({ ...prev, ...prepared }));
    for (const { path, blocks } of [...accepted].reverse()) {
      openFile(path, { line: blocks[0].start + 1, prepared: true });
      scheduleAutoSave(path);
    }
    notify("success", tr(`已将补丁应用到 ${accepted.length} 个编辑器`, `Applied patch to ${accepted.length} editors`));
  };

  // Drain queued standalone / OS "Open With" files once CodeDiffWorkspace is ready
  useEffect(() => {
    if (queuedOpenFiles.length === 0) return;
    const batch = queuedOpenFiles.filter((item) => !item.workspace || item.workspace === workspacePath);
    if (batch.length) setMaximizedGitView(null);
    for (const item of batch) {
      openFile(item.path, { line: item.line, col: item.col });
    }
    ackQueuedOpenFiles(queuedOpenFiles.map((item) => item.id));
  }, [queuedOpenFiles, ackQueuedOpenFiles, openFile, workspacePath]);

  // Collapse sidebar once when entering standalone-only mode with no workspace
  const autoCollapsedStandaloneRef = useRef(false);
  useEffect(() => {
    if (!hasWorkspace && standaloneFiles.length > 0 && !autoCollapsedStandaloneRef.current) {
      autoCollapsedStandaloneRef.current = true;
      setSidebarOpen(false);
    }
    if (hasWorkspace) {
      autoCollapsedStandaloneRef.current = false;
    }
  }, [hasWorkspace, standaloneFiles.length, setSidebarOpen]);

  // Tab management
  // Listen for Omnibar file open & full-text search handoff events
  useEffect(() => {
    const onOpenFile = (ev: Event) => {
      const detail = (ev as CustomEvent<{ path?: string; splitRight?: boolean }>).detail;
      if (detail?.path) {
        void openFile(detail.path, { splitRight: detail.splitRight });
      }
    };
    const onOpenFind = (ev: Event) => {
      const detail = (ev as CustomEvent<{ query?: string }>).detail;
      setFindModal({
        open: true,
        mode: "search",
        initialScopePath: null,
        initialQuery: detail?.query,
      });
    };
    window.addEventListener("riffwave:open-file", onOpenFile);
    window.addEventListener("riffwave:open-find", onOpenFind);
    return () => {
      window.removeEventListener("riffwave:open-file", onOpenFile);
      window.removeEventListener("riffwave:open-find", onOpenFind);
    };
  }, [openFile]);

  const handleCloseTab = useCallback(
    (paneId: EditorPaneId, tabId: string) => {
      setPanes((prev) => {
        const cur = prev[paneId];
        const idx = cur.tabs.findIndex((t) => t.id === tabId);
        if (idx === -1) return prev;
        const closing = cur.tabs[idx];
        const nextTabs = cur.tabs.filter((t) => t.id !== tabId);
        setClosedTabs((stack) =>
          [{ tab: closing, paneId, index: idx }, ...stack].slice(0, 25)
        );
        let nextActive = cur.activeTabId;
        if (cur.activeTabId === tabId) {
          nextActive = nextTabs[Math.min(idx, nextTabs.length - 1)]?.id ?? null;
        }
        const otherPaneId: EditorPaneId = paneId === "left" ? "right" : "left";
        const stillOpenInOther = prev[otherPaneId].tabs.some((t) => t.id === tabId);
        if (
          closing.kind === "file" &&
          isAbsoluteFilePath(closing.path) &&
          !stillOpenInOther &&
          !nextTabs.some((t) => t.id === tabId)
        ) {
          const closingPath = closing.path;
          window.setTimeout(() => removeStandaloneFile(closingPath), 0);
        }
        const nextPanes = {
          ...prev,
          [paneId]: {
            ...cur,
            tabs: nextTabs,
            activeTabId: nextActive,
            activeSymbol: nextActive === cur.activeTabId ? cur.activeSymbol : null,
          },
        };
        queueMicrotask(() => pruneClosedCleanBuffers(nextPanes));
        return nextPanes;
      });
    },
    [pruneClosedCleanBuffers, removeStandaloneFile]
  );

  const handleReopenClosedTab = useCallback(() => {
    setClosedTabs((stack) => {
      if (stack.length === 0) return stack;
      const [entry, ...rest] = stack;
      const targetPane: EditorPaneId =
        entry.paneId === "right" && !splitEnabled ? "left" : entry.paneId;
      setFocusedPane(targetPane);
      setPanes((prev) => {
        const cur = prev[targetPane];
        if (cur.tabs.some((t) => t.id === entry.tab.id)) {
          return {
            ...prev,
            [targetPane]: { ...cur, activeTabId: entry.tab.id },
          };
        }
        const inserted = [...cur.tabs];
        inserted.splice(Math.min(entry.index, inserted.length), 0, entry.tab);
        return {
          ...prev,
          [targetPane]: {
            ...cur,
            tabs: sortPinnedFirst(inserted),
            activeTabId: entry.tab.id,
          },
        };
      });
      return rest;
    });
  }, [splitEnabled]);

  const handleCloseOtherTabs = useCallback(
    (paneId: EditorPaneId, keepTabId: string) => {
      setPanes((prev) => {
        const cur = prev[paneId];
        const nextTabs = cur.tabs.filter(
          (t) =>
            t.id === keepTabId ||
            t.pinned ||
            dirtyPaths.has(editableTabPath(t) ?? "")
        );
        const nextPanes = {
          ...prev,
          [paneId]: { ...cur, tabs: nextTabs, activeTabId: keepTabId },
        };
        queueMicrotask(() => pruneClosedCleanBuffers(nextPanes));
        return nextPanes;
      });
    },
    [dirtyPaths, pruneClosedCleanBuffers]
  );

  const handleCloseTabsToRight = useCallback(
    (paneId: EditorPaneId, tabId: string) => {
      setPanes((prev) => {
        const cur = prev[paneId];
        const idx = cur.tabs.findIndex((t) => t.id === tabId);
        if (idx === -1) return prev;
        const nextTabs = cur.tabs.filter(
          (t, i) =>
            i <= idx ||
            t.pinned ||
            dirtyPaths.has(editableTabPath(t) ?? "")
        );
        const nextActive = nextTabs.some((t) => t.id === cur.activeTabId)
          ? cur.activeTabId
          : tabId;
        const nextPanes = {
          ...prev,
          [paneId]: { ...cur, tabs: nextTabs, activeTabId: nextActive },
        };
        queueMicrotask(() => pruneClosedCleanBuffers(nextPanes));
        return nextPanes;
      });
    },
    [dirtyPaths, pruneClosedCleanBuffers]
  );

  const handleTogglePinTab = useCallback((paneId: EditorPaneId, tabId: string) => {
    setPanes((prev) => {
      const cur = prev[paneId];
      const nextTabs = sortPinnedFirst(
        cur.tabs.map((t) => (t.id === tabId ? { ...t, pinned: !t.pinned } : t))
      );
      return {
        ...prev,
        [paneId]: { ...cur, tabs: nextTabs },
      };
    });
  }, []);

  const handleReorderTabs = useCallback((paneId: EditorPaneId, fromTabId: string, toTabId: string) => {
    setPanes((prev) => {
      const cur = prev[paneId];
      const fromIdx = cur.tabs.findIndex((t) => t.id === fromTabId);
      const toIdx = cur.tabs.findIndex((t) => t.id === toTabId);
      if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return prev;
      const next = [...cur.tabs];
      const [moved] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, moved);
      return {
        ...prev,
        [paneId]: { ...cur, tabs: sortPinnedFirst(next) },
      };
    });
  }, []);

  const handleSplitRightTab = useCallback((tab: PaneTab) => {
    setSplitEnabled(true);
    setFocusedPane("right");
    setPanes((prev) => {
      const r = prev.right;
      const exists = r.tabs.some((t) => t.id === tab.id);
      return {
        ...prev,
        right: {
          ...r,
          tabs: exists ? r.tabs : sortPinnedFirst([...r.tabs, tab]),
          activeTabId: tab.id,
        },
      };
    });
  }, []);

  const handleToggleSplit = useCallback(() => {
    setSplitEnabled((prev) => {
      if (!prev) {
        // Opening split: clone active left tab into right if right is empty
        setPanes((p) => {
          if (p.right.tabs.length > 0) return p;
          const activeLeft = p.left.tabs.find((t) => t.id === p.left.activeTabId);
          if (!activeLeft) return p;
          return {
            ...p,
            right: {
              tabs: [activeLeft],
              activeTabId: activeLeft.id,
              activeSymbol: null,
            },
          };
        });
        return true;
      }
      setFocusedPane("left");
      return false;
    });
  }, []);

  // IDEA-style Back / Forward navigation (Alt+Left / Alt+Right & Mouse side buttons)
  navHandlersRef.current = {
    goBack: () => {
      const target = navBackRef.current.pop();
      if (!target) return;
      const curTab = panes[focusedPane]?.tabs.find((t) => t.id === panes[focusedPane]?.activeTabId);
      if (curTab?.kind === "file" && curTab.path) {
        const curVp = viewports[`${focusedPane}:${curTab.id}`];
        const curLine = curVp?.highlightLine ?? curVp?.jumpTarget?.line ?? curVp?.startLine ?? 1;
        navForwardRef.current.push({
          path: curTab.path,
          line: curLine,
          col: curVp?.jumpTarget?.col ?? 1,
        });
      }
      setNavVersion((v) => v + 1);
      openFile(target.path, { line: target.line, col: target.col, paneId: focusedPane });
    },
    goForward: () => {
      const target = navForwardRef.current.pop();
      if (!target) return;
      const curTab = panes[focusedPane]?.tabs.find((t) => t.id === panes[focusedPane]?.activeTabId);
      if (curTab?.kind === "file" && curTab.path) {
        const curVp = viewports[`${focusedPane}:${curTab.id}`];
        const curLine = curVp?.highlightLine ?? curVp?.jumpTarget?.line ?? curVp?.startLine ?? 1;
        navBackRef.current.push({
          path: curTab.path,
          line: curLine,
          col: curVp?.jumpTarget?.col ?? 1,
        });
      }
      setNavVersion((v) => v + 1);
      openFile(target.path, { line: target.line, col: target.col, paneId: focusedPane });
    },
  };

  useEffect(() => {
    if (!isWorkspaceVisible || maximizedGitView) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.key === "ArrowLeft") {
        if (navBackRef.current.length > 0) {
          e.preventDefault();
          navHandlersRef.current.goBack();
        }
      } else if (e.key === "ArrowRight") {
        if (navForwardRef.current.length > 0) {
          e.preventDefault();
          navHandlersRef.current.goForward();
        }
      }
    };
    const onMouseUp = (e: MouseEvent) => {
      if (e.button === 3 && navBackRef.current.length > 0) {
        e.preventDefault();
        navHandlersRef.current.goBack();
      } else if (e.button === 4 && navForwardRef.current.length > 0) {
        e.preventDefault();
        navHandlersRef.current.goForward();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [isWorkspaceVisible, maximizedGitView]);

  // Keep refs in sync for auto-save timers and window-blur listeners
  buffersRef.current = buffers;
  savingPathsRef.current = savingPaths;
  dirtyPathsRef.current = dirtyPaths;

  // Keep open non-dirty editor tabs synced when files are edited & saved from Git Pro Diff view
  useEffect(() => {
    const onExternalFileSaved = (e: Event) => {
      const detail = (e as CustomEvent<{ workspacePath?: string; path?: string }>).detail;
      const savedPath = detail?.path;
      if (!savedPath) return;
      if (buffersRef.current[savedPath] && !dirtyPathsRef.current.has(savedPath)) {
        void loadFullBuffer(savedPath, true);
      }
    };
    window.addEventListener("riffwave:file-saved", onExternalFileSaved);
    return () => window.removeEventListener("riffwave:file-saved", onExternalFileSaved);
  }, [loadFullBuffer]);

  // Save buffer atomically (supports silent auto-save and formatOnSave)
  const handleSaveFile = useCallback(
    async (path: string, opts?: { silent?: boolean }) => {
      const buf = buffersRef.current[path];
      if (!buf || !buf.loaded || buf.readOnly || savingPathsRef.current[path]) return;
      if (opts?.silent && buf.draftContent === buf.savedContent) return;

      const pendingTimer = autoSaveTimersRef.current.get(path);
      if (pendingTimer !== undefined) {
        window.clearTimeout(pendingTimer);
        autoSaveTimersRef.current.delete(path);
      }

      setSavingPaths((prev) => ({ ...prev, [path]: true }));
      try {
        const { root, rel, isExternal } = splitFileForFs(workspacePath, path);
        let contentToWrite = buf.draftContent;
        if (preferences.formatOnSave) {
          try {
            const fmt = await riffwaveApi.formatDocument(
              root,
              rel,
              contentToWrite,
              buf.language,
              resolveFormatOptionsForLanguage(preferences, buf.language)
            );
            if (fmt.changed) {
              contentToWrite = fmt.formatted;
            }
          } catch {
            // Soft fallback: still save original draft if formatter is unavailable
          }
        }
        await riffwaveApi.writeFileAtomic(root, rel, contentToWrite);
        if (hydratedWorkspaceRef.current !== workspacePath) return;
        setBuffers((prev) => {
          const cur = prev[path];
          if (!cur) return prev;
          return {
            ...prev,
            [path]: {
              ...cur,
              // 保存期间继续输入的内容仍属于下一次修改。
              draftContent: cur.draftContent === buf.draftContent ? contentToWrite : cur.draftContent,
              savedContent: contentToWrite,
              totalLines: contentToWrite.split("\n").length,
            },
          };
        });
        setJustSavedPaths((prev) => ({ ...prev, [path]: true }));
        window.setTimeout(() => {
          setJustSavedPaths((prev) => {
            if (!prev[path]) return prev;
            const next = { ...prev };
            delete next[path];
            return next;
          });
        }, 1200);
        if (!opts?.silent) {
          notify("success", tr("文件已保存", "File saved"), path);
        }
        void loadFileWindow(path, 1, 120);
        if (hasWorkspace && (!isExternal || changesByPath.has(path))) {
          setGitDiffNonce((n) => n + 1);
          void refreshGitStatus();
        }
      } catch (err) {
        notify(
          "error",
          tr("保存文件失败", "Failed to save file"),
          err instanceof Error ? err.message : String(err)
        );
      } finally {
        setSavingPaths((prev) => ({ ...prev, [path]: false }));
      }
    },
    [workspacePath, hasWorkspace, preferences, notify, loadFileWindow, refreshGitStatus, changesByPath, tr]
  );

  // Clean up pending auto-save timers on unmount or mode change
  useEffect(() => {
    const timers = autoSaveTimersRef.current;
    return () => {
      for (const id of timers.values()) window.clearTimeout(id);
      timers.clear();
    };
  }, [preferences.autoSave, workspacePath]);

  // Re-sync clean open editor buffers from disk when window regains focus
  useEffect(() => {
    if (!isTauri) return;
    const syncCleanOpenBuffers = async () => {
      const openPaths = collectReferencedBufferPaths(panesRef.current);
      const candidates = Object.values(buffersRef.current).filter(
        (b) =>
          openPaths.has(b.path) &&
          b.loaded &&
          !b.readOnly &&
          !b.loading &&
          b.draftContent === b.savedContent
      );
      if (candidates.length === 0) return;
      let anyChanged = false;
      for (const buf of candidates) {
        try {
          const { root, rel } = splitFileForFs(workspacePath, buf.path);
          const fresh = await riffwaveApi.readFullFileText(root, rel);
          if (fresh.content !== buf.savedContent) {
            anyChanged = true;
            setBuffers((prev) => {
              const cur = prev[buf.path];
              if (!cur || cur.draftContent !== cur.savedContent) return prev;
              return {
                ...prev,
                [buf.path]: {
                  ...cur,
                  savedContent: fresh.content,
                  draftContent: fresh.content,
                  fileSize: fresh.fileSize,
                  totalLines: fresh.totalLines,
                },
              };
            });
          }
        } catch {
          // ignore transient fs errors
        }
      }
      if (anyChanged) {
        setGitDiffNonce((n) => n + 1);
        void refreshGitStatus();
      }
    };
    const onFocus = () => void syncCleanOpenBuffers();
    const onVis = () => {
      if (!document.hidden) void syncCleanOpenBuffers();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [collectReferencedBufferPaths, isTauri, refreshGitStatus, workspacePath]);

  // onWindowChange auto-save: save all dirty files on window blur / hidden
  useEffect(() => {
    if (preferences.autoSave !== "onWindowChange") return;
    const flushAllDirty = () => {
      for (const path of dirtyPathsRef.current) {
        void handleSaveFile(path, { silent: true });
      }
    };
    const onVisibility = () => {
      if (document.hidden) flushAllDirty();
    };
    window.addEventListener("blur", flushAllDirty);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", flushAllDirty);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [handleSaveFile, preferences.autoSave]);

  const scheduleAutoSave = useCallback(
    (path: string) => {
      if (preferences.autoSave !== "afterDelay") return;
      const existing = autoSaveTimersRef.current.get(path);
      if (existing !== undefined) window.clearTimeout(existing);
      const timer = window.setTimeout(() => {
        autoSaveTimersRef.current.delete(path);
        void handleSaveFile(path, { silent: true });
      }, preferences.autoSaveDelay);
      autoSaveTimersRef.current.set(path, timer);
    },
    [handleSaveFile, preferences.autoSave, preferences.autoSaveDelay]
  );

  const handleRevertFile = useCallback(
    (path: string) => {
      setBuffers((prev) => {
        const cur = prev[path];
        if (!cur) return prev;
        return {
          ...prev,
          [path]: { ...cur, draftContent: cur.savedContent },
        };
      });
      notify("info", tr("已还原未保存修改", "Reverted unsaved changes"), getFileName(path));
    },
    [notify, tr]
  );

  // Explorer CRUD callbacks
  const handleCreateFile = useCallback(
    async (relativePath: string) => {
      try {
        await riffwaveApi.createFile(workspacePath, relativePath, "");
        await loadTree();
        openFile(relativePath);
        notify("success", tr("已创建文件", "File created"), relativePath);
      } catch (err) {
        notify("error", tr("创建文件失败", "Failed to create file"), err instanceof Error ? err.message : String(err));
      }
    },
    [workspacePath, loadTree, openFile, notify, tr]
  );

  const handleCreateDir = useCallback(
    async (relativePath: string) => {
      try {
        await riffwaveApi.createDir(workspacePath, relativePath);
        await loadTree();
        setExpandedDirs((prev) => ({ ...prev, [relativePath]: true }));
        notify("success", tr("已创建目录", "Folder created"), relativePath);
      } catch (err) {
        notify("error", tr("创建目录失败", "Failed to create folder"), err instanceof Error ? err.message : String(err));
      }
    },
    [workspacePath, loadTree, notify, tr]
  );

  const handleCopyEntry = useCallback(
    async (srcPath: string, destPath: string) => {
      try {
        const res = await riffwaveApi.copyPath(workspacePath, srcPath, destPath);
        await loadTree();
        void refreshGitStatus();
        const destParent = res.path.includes("/") ? res.path.slice(0, res.path.lastIndexOf("/")) : "";
        if (destParent) {
          setExpandedDirs((prev) => ({ ...prev, [destParent]: true }));
        }
        notify("success", res.isDir ? tr("已复制文件夹", "Folder copied") : tr("已复制文件", "File copied"), res.path);
      } catch (err) {
        notify("error", tr("复制失败", "Copy failed"), err instanceof Error ? err.message : String(err));
      }
    },
    [workspacePath, loadTree, refreshGitStatus, notify, tr]
  );

  const handleRenamePath = useCallback(
    async (oldPath: string, newPath: string) => {
      try {
        await riffwaveApi.renamePath(workspacePath, oldPath, newPath);
        await loadTree();
        void refreshGitStatus();
        // Cancel any pending auto-save timer on oldPath to prevent resurrecting the old filename
        const oldNorm = oldPath.replace(/\\/g, "/");
        for (const [k, timerId] of autoSaveTimersRef.current.entries()) {
          if (k === oldPath || k === oldNorm || k.startsWith(`${oldNorm}/`)) {
            window.clearTimeout(timerId);
            autoSaveTimersRef.current.delete(k);
          }
        }
        // Remap open tabs & buffer key
        const oldId = `file:${oldNorm}`;
        const newNorm = newPath.replace(/\\/g, "/");
        const newId = `file:${newNorm}`;
        setPanes((prev) => {
          const remap = (p: PaneState): PaneState => ({
            ...p,
            tabs: p.tabs.map((t) =>
              t.id === oldId ? { ...t, id: newId, path: newNorm, name: getFileName(newNorm) } : t
            ),
            activeTabId: p.activeTabId === oldId ? newId : p.activeTabId,
          });
          return { left: remap(prev.left), right: remap(prev.right) };
        });
        setBuffers((prev) => {
          if (!(oldPath in prev)) return prev;
          const copy = { ...prev };
          copy[newNorm] = { ...copy[oldPath], path: newNorm };
          delete copy[oldPath];
          return copy;
        });
        notify("success", tr("已重命名", "Renamed"), `${oldPath} → ${newPath}`);
      } catch (err) {
        notify("error", tr("重命名失败", "Rename failed"), err instanceof Error ? err.message : String(err));
      }
    },
    [workspacePath, loadTree, refreshGitStatus, notify, tr]
  );

  const handleDeletePath = useCallback(
    async (relativePath: string) => {
      try {
        await riffwaveApi.deletePath(workspacePath, relativePath);
        await loadTree();
        void refreshGitStatus();
        const norm = relativePath.replace(/\\/g, "/");
        // Cancel pending auto-save timers & prune buffers so deleted files are never resurrected
        for (const [k, timerId] of autoSaveTimersRef.current.entries()) {
          const kn = k.replace(/\\/g, "/");
          if (kn === norm || kn.startsWith(`${norm}/`)) {
            window.clearTimeout(timerId);
            autoSaveTimersRef.current.delete(k);
          }
        }
        setBuffers((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const k of Object.keys(next)) {
            const kn = k.replace(/\\/g, "/");
            if (kn === norm || kn.startsWith(`${norm}/`)) {
              delete next[k];
              changed = true;
            }
          }
          return changed ? next : prev;
        });
        setPanes((prev) => {
          const prune = (p: PaneState): PaneState => {
            const nextTabs = p.tabs.filter(
              (t) => !(t.kind === "file" && (t.path === norm || t.path.startsWith(`${norm}/`)))
            );
            const nextActive = nextTabs.some((t) => t.id === p.activeTabId)
              ? p.activeTabId
              : nextTabs[0]?.id ?? null;
            return { ...p, tabs: nextTabs, activeTabId: nextActive };
          };
          return { left: prune(prev.left), right: prune(prev.right) };
        });
        notify("success", tr("已删除", "Deleted"), relativePath);
      } catch (err) {
        notify("error", tr("删除失败", "Delete failed"), err instanceof Error ? err.message : String(err));
      }
    },
    [workspacePath, loadTree, refreshGitStatus, notify, tr]
  );

  // Subscribe cleanly to all KeymapContext `code.*` actions (routed to focused pane, only while visible)
  useEffect(() => {
    if (!isWorkspaceVisible) return;
    const unsubs = [
      subscribeAction("code.findInFiles", () => {
        if (!hasWorkspace) {
          notify("info", tr("跨文件搜索需要先打开本地项目目录", "Open a local project folder to search across files"));
          return true;
        }
        setFindModal({ open: true, mode: "search", initialScopePath: null });
        return true;
      }),
      subscribeAction("code.replaceInFiles", () => {
        if (!hasWorkspace) {
          notify("info", tr("跨文件替换需要先打开本地项目目录", "Open a local project folder to replace across files"));
          return true;
        }
        setFindModal({ open: true, mode: "replace", initialScopePath: null });
        return true;
      }),
      subscribeAction("code.quickOpen", () => {
        if (!hasWorkspace) {
          notify("info", tr("快速打开项目文件需要先打开本地项目目录", "Open a local project folder to quick open files"));
          return true;
        }
        setQuickOpenOpen(true);
        return true;
      }),
      subscribeAction("code.find", () => {
        if (focusedTab?.kind === "file") {
          editorRefs.current[focusedPane]?.openFind();
          return true;
        }
        return false;
      }),
      subscribeAction("code.replace", () => {
        if (focusedTab?.kind === "file") {
          editorRefs.current[focusedPane]?.openReplace();
          return true;
        }
        return false;
      }),
      subscribeAction("code.goToLine", () => {
        if (focusedTab?.kind === "file") {
          editorRefs.current[focusedPane]?.openGoToLine();
          return true;
        }
        return false;
      }),
      subscribeAction("code.goToDefinition", () => {
        if (focusedTab?.kind === "file") {
          editorRefs.current[focusedPane]?.goToDefinition();
          return true;
        }
        return false;
      }),
      subscribeAction("code.findUsages", () => {
        if (focusedTab?.kind === "file") {
          editorRefs.current[focusedPane]?.findUsages();
          return true;
        }
        return false;
      }),
      subscribeAction("code.fileOutline", () => {
        if (focusedTab?.kind === "file") {
          editorRefs.current[focusedPane]?.openOutline();
          return true;
        }
        return false;
      }),
      subscribeAction("code.formatDocument", () => {
        if (focusedTab?.kind === "file") {
          editorRefs.current[focusedPane]?.formatDocument();
          return true;
        }
        return false;
      }),
      subscribeAction("code.save", () => {
        if (focusedTab && editableTabPath(focusedTab)) {
          void handleSaveFile(focusedTab.path);
          return true;
        }
        return false;
      }),
      subscribeAction("code.closeTab", () => {
        if (focusedTab) {
          if (focusedTab.pinned) {
            notify("info", tr("该标签已固定，请先取消固定后再关闭", "Tab is pinned — unpin before closing"));
            return true;
          }
          if (dirtyPaths.has(editableTabPath(focusedTab) ?? "")) {
            notify("warn", tr("有未保存的修改，请先保存或在标签上确认关闭", "Unsaved changes — save or confirm close on the tab"));
            return true;
          }
          handleCloseTab(focusedPane, focusedTab.id);
          return true;
        }
        return false;
      }),
      subscribeAction("code.reopenClosedTab", () => {
        handleReopenClosedTab();
        return true;
      }),
      subscribeAction("code.splitEditor", () => {
        handleToggleSplit();
        return true;
      }),
      subscribeAction("code.compareDiff", () => {
        if (focusedTab?.kind === "file") {
          if (dirtyPaths.has(focusedTab.path)) {
            handleCompareWithSaved(focusedTab.path, focusedPane);
          } else {
            handleCompareWithGitHead(focusedTab.path, focusedPane);
          }
        } else {
          openDiffTab({ kind: "paste", text: "" }, { kind: "paste", text: "" }, { title: tr("文本比对", "Text Compare") });
        }
        return true;
      }),
      subscribeAction("code.nextDiff", () => {
        if (focusedTab?.kind === "diff") {
          diffRefs.current[focusedPane]?.nextDiff();
          return true;
        }
        return false;
      }),
      subscribeAction("code.prevDiff", () => {
        if (focusedTab?.kind === "diff") {
          diffRefs.current[focusedPane]?.prevDiff();
          return true;
        }
        return false;
      }),
    ];
    return () => {
      for (const u of unsubs) u();
    };
  }, [
    isWorkspaceVisible,
    subscribeAction,
    focusedPane,
    focusedTab,
    dirtyPaths,
    handleSaveFile,
    handleCloseTab,
    handleReopenClosedTab,
    handleToggleSplit,
    handleCompareWithSaved,
    handleCompareWithGitHead,
    openDiffTab,
    notify,
  ]);

  // AI handoffs
  const handleHandoffFileToAi = useCallback(
    (path: string) => {
      const buf = buffers[path];
      const win = windowDataMap[path];
      const source = buf?.loaded && !buf.readOnly
        ? { start: 1, language: buf.language, content: buf.draftContent, total: 0 }
        : win && !win.isBinary
          ? { start: win.startLine, language: win.language, content: win.lines.slice(0, 140).join("\n"), total: win.totalLines }
          : null;
      if (!source) return;
      const { start, language, content, total } = source;
      const excerpt = content.slice(0, 6500).replace(/[\uD800-\uDBFF]$/, "");
      const end = start + excerpt.replace(/\r?\n$/, "").split(/\r?\n/).length - 1;
      const clipped = content.length > excerpt.length || start > 1 || end < total;
      const state = dirtyPaths.has(path) ? tr("含未保存修改", "unsaved edits") : tr("磁盘版本", "on disk");
      handoffToAi(buildCodeDiagnostic({
        title: tr(`代码审阅：${getFileName(path)}`, `Code Review: ${getFileName(path)}`),
        summary: `${path} · L${start}–${end} · ${state}${clipped ? tr(" · 仅节选", " · excerpt") : ""}`,
        filePath: path,
        excerpt,
        metadata: { language, startLine: String(start), endLine: String(end) },
        suggestedPromptZh: tr(
          `请审查 ${path} 第 ${start}–${end} 行的潜在缺陷与边界情况，并给出改进建议。`,
          `Please review ${path} lines ${start}–${end} for potential bugs, edge cases, and suggested improvements.`
        ),
      }));
    },
    [buffers, windowDataMap, dirtyPaths, handoffToAi, tr]
  );

  const handleHandoffDiffToAi = useCallback(
    (diff: WordDiffResult, leftLabel: string, rightLabel: string) => {
      const lines: string[] = [];
      for (const hunk of diff.hunks) {
        lines.push(hunk.header);
        for (const l of hunk.lines) {
          const prefix = l.kind === "added" ? "+" : l.kind === "removed" ? "-" : " ";
          lines.push(`${prefix}${l.spans.map((s) => s.text).join("")}`);
        }
      }
      const diag = buildCodeDiagnostic({
        title: tr(`差异分析：${leftLabel} → ${rightLabel}`, `Diff Analysis: ${leftLabel} → ${rightLabel}`),
        summary: tr(
          `共 +${diff.additions} 行新增，-${diff.deletions} 行删除（${diff.hunks.length} 个变更块）`,
          `+${diff.additions} additions, -${diff.deletions} deletions (${diff.hunks.length} hunks)`
        ),
        filePath: activeFilePath ?? undefined,
        excerpt: lines.join("\n").slice(0, 6500),
        metadata: {
          additions: String(diff.additions),
          deletions: String(diff.deletions),
        },
        suggestedPromptZh: tr(
          "请逐块审查这段差异的变更影响、回归风险与边界条件。",
          "Please review each hunk of this diff for change impact, regression risk, and edge cases."
        ),
      });
      handoffToAi(diag);
    },
    [activeFilePath, handoffToAi, tr]
  );

  const openReview = useCallback((source: ReviewSource, target: EditorPaneId) => {
    const id = "review:" + JSON.stringify(source);
    const name = source.kind === "working" ? tr("全部变更", "All Changes") :
      source.kind === "commit" ? source.oid.slice(0, 8) :
      source.kind === "compare" ? source.label : tr("快照 ", "Snapshot ") + source.refName.split("/").pop();
    setMaximizedGitView(null);
    setFocusedPane(target);
    setPanes((prev) => {
      const pane = prev[target];
      const tab: PaneTab = { id, name, path: "", kind: "review", review: source };
      const tabs = pane.tabs.some((t) => t.id === id) ? pane.tabs : [...pane.tabs, tab];
      return { ...prev, [target]: { ...pane, tabs, activeTabId: id, activeSymbol: null } };
    });
  }, [tr]);

  useEffect(() => {
    if (!pendingReview || !isWorkspaceVisible) return;
    setPendingReview(null);
    if (pendingReview.workspace !== workspacePath) return;
    setReviewFilter("");
    setSidebarOpen(true);
    setSidebarMode("changes");
    setBottomDockPanel(null);
    setGitDiffNonce((v) => v + 1);
    openReview(pendingReview.refName ? { kind: "checkpoint", refName: pendingReview.refName } :
      { kind: "working" }, focusedPane);
  }, [pendingReview, isWorkspaceVisible, setPendingReview, workspacePath, setSidebarOpen, openReview, focusedPane]);

  const renderEmptyPaneState = (paneId: EditorPaneId) => {
    const resume = [...new Set([...dirtyPaths, ...recentPaths])].slice(0, 6);
    const first = review.queue[0];
    return (
      <div
        className="flex-1 min-h-0 overflow-y-auto rw-scroll flex p-5"
        onMouseDown={() => setFocusedPane(paneId)}
      >
        <div className="m-auto min-w-0 w-full max-w-[520px] space-y-5">
          <div className="flex items-center gap-3">
            <FileCode2 className="w-7 h-7 shrink-0 text-[var(--accent-primary)]" />
            <div className="min-w-0">
              <h3 className="text-title font-semibold truncate" title={workspacePath}>
                {workspaceName || tr("代码与差异", "Code & Diff")}
              </h3>
              <div className="flex items-center gap-2 mt-1 text-footnote text-[var(--text-muted)]">
                {gitStatus && (
                  <span className="inline-flex items-center gap-1 min-w-0 font-mono-code">
                    <GitBranch className="w-3 h-3 shrink-0" />
                    <span className="truncate">{gitStatus.branch || "HEAD"}</span>
                  </span>
                )}
                {hasWorkspace && isTauri && <span className="shrink-0">{tr(`已载入 ${totalTreeFiles.toLocaleString()} 个文件`, `${totalTreeFiles.toLocaleString()} files loaded`)}</span>}
                {!isTauri && !gitStatus && <span>{tr("浏览器预览支持粘贴文本比对，本地文件请在桌面端打开", "Browser preview supports text compare; open desktop app for local files")}</span>}
              </div>
            </div>
          </div>
          {gitStatus && (
            <div className="flex items-center flex-wrap gap-2 border-y border-[var(--border-subtle)] py-3 text-footnote">
              <span className="text-[var(--status-ok)]">{tr(`${review.totalStaged} 已暂存`, `${review.totalStaged} staged`)}</span>
              <span className="text-[var(--text-secondary)] mr-auto">{tr(`${review.totalUnstaged} 未暂存`, `${review.totalUnstaged} unstaged`)}</span>
              {review.conflicts > 0 && (
                <button className="rw-btn text-[var(--status-err)]" onClick={() => setBottomDockPanel("conflicts")}>
                  {tr(`处理 ${review.conflicts} 个冲突`, `Resolve ${review.conflicts} conflicts`)}
                </button>
              )}
              {first && (
                <button className="rw-btn rw-btn-primary" onClick={() => {
                  setSidebarOpen(true);
                  setSidebarMode("changes");
                  openGitDiffTab({ mode: "working", ...first }, paneId);
                }}>
                  <GitCompareArrows className="w-3.5 h-3.5" />
                  {reviewFilter.trim() ? tr("审阅筛选结果", "Review Filtered") : tr("开始审阅", "Start Review")}
                </button>
              )}
              <button className="rw-btn" onClick={() => setBottomDockPanel("history")}>{tr("提交历史", "History")}</button>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            {isTauri && (
              <>
                <button type="button" onClick={() => setQuickOpenOpen(true)} className="rw-btn text-footnote">
                  <Search className="w-3.5 h-3.5" />
                  {tr("快速打开", "Quick Open")} <kbd className="text-[var(--text-muted)]">{formatShortcut("code.quickOpen")}</kbd>
                </button>
                <button type="button" onClick={() => setFindModal({ open: true, mode: "search", initialScopePath: null })} className="rw-btn text-footnote">
                  {tr("全文搜索", "Find in Files")} <kbd className="text-[var(--text-muted)]">{formatShortcut("code.findInFiles")}</kbd>
                </button>
              </>
            )}
            <button type="button" className="rw-btn text-footnote"
              onClick={() => openDiffTab({ kind: "paste", text: "" }, { kind: "paste", text: "" }, { title: tr("文本比对", "Text Compare"), paneId })}>
              <GitCompareArrows className="w-3.5 h-3.5" />{tr("新建差异比对", "New Diff Compare")}
            </button>
          </div>
          {resume.length > 0 && (
            <section>
              <h4 className="mb-1 text-caption text-[var(--text-muted)] font-medium">{tr("继续编辑", "Resume Editing")}</h4>
              {resume.map((path) => (
                <button key={path} type="button" title={path} onClick={() => openFile(path, { paneId })}
                  className="w-full flex items-center gap-2 text-left h-8 px-2 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] cursor-pointer">
                  <FileTypeIcon path={path} />
                  <span className="text-footnote font-mono-code truncate">{getFileName(path)}</span>
                  <span className="flex-1 min-w-0 truncate text-caption text-[var(--text-muted)]">{getPathDirname(path)}</span>
                  {dirtyPaths.has(path) && <span className="shrink-0 text-caption text-[var(--status-warn)]">{tr("未保存", "Unsaved")}</span>}
                </button>
              ))}
            </section>
          )}
        </div>
      </div>
    );
  };

  const renderPane = (paneId: EditorPaneId) => {
    const pane = panes[paneId];
    const activeTab = getActiveTab(paneId);
    const isFocused = focusedPane === paneId;
    const vpKey = activeTab ? `${paneId}:${activeTab.id}` : "";
    const vp = (vpKey && viewports[vpKey]) || DEFAULT_VIEWPORT;
    const changeEntry = activeTab ? allRepoChangesByPath.get(activeTab.path) : undefined;
    const change = changeEntry?.file;
    const activeBuf = activeTab?.kind === "file" ? buffers[activeTab.path] : undefined;
    const activeWin = activeTab?.kind === "file" ? windowDataMap[activeTab.path] : null;

    const showTabStrip = pane.tabs.length > 0 || closedTabs.length > 0;

    return (
      <div
        className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden"
        onMouseDown={() => setFocusedPane(paneId)}
        style={{
          backgroundColor: "var(--bg-canvas)",
        }}
      >
        {showTabStrip && (
          <OpenTabsStrip
            tabs={pane.tabs}
            activeTabId={pane.activeTabId}
            dirtyPaths={dirtyPaths}
            justSavedPaths={justSavedPaths}
            agentEditingPaths={agentEditingPaths}
            actionSlotRef={paneId === "left" ? leftActionSlotRef : rightActionSlotRef}
            compactCloseOthers={true}
            activeLanguage={
              activeTab?.kind === "file"
                ? activeBuf?.loaded
                  ? activeBuf.language
                  : activeWin?.language
                : undefined
            }
            activeFileSize={
              activeTab?.kind === "file"
                ? activeBuf?.loaded
                  ? activeBuf.fileSize
                  : activeWin?.fileSize
                : undefined
            }
            activeTotalLines={
              activeTab?.kind === "file"
                ? activeBuf?.loaded
                  ? activeBuf.totalLines
                  : activeWin?.totalLines
                : undefined
            }
            activeReadOnly={
              activeTab?.kind === "file"
                ? Boolean(
                    activeBuf?.readOnly ||
                      activeWin?.isBinary ||
                      (activeWin?.fileSize ?? 0) > 2 * 1024 * 1024
                  )
                : false
            }
            activeSymbol={pane.activeSymbol}
            isFocusedPane={isFocused}
            isSplit={splitEnabled}
            canReopenClosed={closedTabs.length > 0}
            onSelectTab={(tabId) => {
              if (
                preferences.autoSave === "onFocusChange" &&
                pane.activeTabId &&
                pane.activeTabId !== tabId
              ) {
                const prevTab = pane.tabs.find((t) => t.id === pane.activeTabId);
                if (prevTab && dirtyPaths.has(editableTabPath(prevTab) ?? "")) {
                  void handleSaveFile(prevTab.path, { silent: true });
                }
              }
              setFocusedPane(paneId);
              setPanes((prev) => ({
                ...prev,
                [paneId]: { ...prev[paneId], activeTabId: tabId },
              }));
            }}
            onCloseTab={(tabId) => handleCloseTab(paneId, tabId)}
            onCloseOtherTabs={(keepTabId) => handleCloseOtherTabs(paneId, keepTabId)}
            onCloseTabsToRight={(tabId) => handleCloseTabsToRight(paneId, tabId)}
            onTogglePinTab={(tabId) => handleTogglePinTab(paneId, tabId)}
            onReorderTabs={(fromId, toId) => handleReorderTabs(paneId, fromId, toId)}
            onSplitRight={handleSplitRightTab}
            onCompareWithSaved={(path) => handleCompareWithSaved(path, paneId)}
            onCompareWithGitHead={(path) => handleCompareWithGitHead(path, paneId)}
            onCopyRelativePath={(path) => {
              void navigator.clipboard.writeText(path).catch(() => {});
              notify("info", tr("已复制相对路径", "Copied relative path"), path);
            }}
            onReopenClosedTab={handleReopenClosedTab}
            onFocusPane={() => setFocusedPane(paneId)}
          />
        )}

        {!activeTab ? (
          renderEmptyPaneState(paneId)
        ) : activeTab.kind === "review" && activeTab.review ? (
          <Suspense
            fallback={
              <div className="flex-1 p-4">
                <Skeleton className="h-full w-full" />
              </div>
            }
          >
            <LazyReviewStream
              paneId={paneId}
              key={`${gitRepoPath}:${activeTab.id}`}
              source={activeTab.review}
              review={review}
              nonce={gitDiffNonce}
              resolvePath={(path) => resolveRepoFileToTabPath(workspacePath, gitRepoPath, path)}
              dirty={dirtyRepoPaths}
              unsaved={dirtyPaths.size > 0 || Object.values(savingPaths).some(Boolean)}
              onOpenDiff={(meta) => openGitDiffTab(meta, paneId)}
              onOpenFile={(path, line) => openFile(
                resolveRepoFileToTabPath(workspacePath, gitRepoPath, path), { paneId, line }
              )}
              onRefresh={handleAfterGitMutation}
            />
          </Suspense>
        ) : activeTab.kind === "git_diff" && activeTab.gitDiff ? (
          (() => {
            const diffMeta = activeTab.gitDiff;
            const targetRepoRoot = diffMeta.repoRoot || gitRepoPath;
            const resolvedDiffPath = resolveRepoFileToTabPath(
              workspacePath,
              targetRepoRoot,
              diffMeta.filePath
            );
            const position = review.queue.findIndex((entry) =>
              entry.filePath === diffMeta.filePath && entry.staged === Boolean(diffMeta.staged)
            );
            const resolvedDiffBranch =
              gitRepositories.find((r) => normalizeRepoKey(r.repoRoot) === normalizeRepoKey(targetRepoRoot))?.branch ||
              gitStatus?.branch;
            return (
              <GitDiffEditorTab
                reviewIndex={position}
                reviewCount={review.queue.length}
                onNavigate={(index) => {
                  const entry = review.queue[index];
                  if (entry) openGitDiffTab({ mode: "working", ...entry, repoRoot: targetRepoRoot }, paneId);
                }}
                savingDraft={Boolean(savingPaths[resolvedDiffPath])}
                justSaved={Boolean(justSavedPaths[resolvedDiffPath])}
                onSaveDraft={(silent) => handleSaveFile(resolvedDiffPath, { silent })}
                deleted={allRepoChangesByPath.get(resolvedDiffPath)?.file.unstagedStatus === "D"}
                workspacePath={workspacePath}
                repoRoot={targetRepoRoot}
                branchName={resolvedDiffBranch}
                meta={diffMeta}
                diffNonce={gitDiffNonce}
                isActive={isWorkspaceVisible && isFocused && !maximizedGitView}
                liveBuffer={buffers[resolvedDiffPath]}
                onLiveBufferChange={(nextContent, diskContent) => {
                  setBuffers((prev) => {
                    // 即便从未打开过源码标签，差异编辑也必须进入工作区共享缓冲区。
                    const cur = prev[resolvedDiffPath];
                    if (cur?.readOnly || cur?.loading) return prev;
                    return {
                      ...prev,
                      [resolvedDiffPath]: {
                        path: resolvedDiffPath,
                        language: inferLanguageTag(resolvedDiffPath),
                        fileSize: cur?.fileSize ?? new Blob([diskContent]).size,
                        totalLines: cur?.totalLines ?? diskContent.split("\n").length,
                        loaded: true,
                        loading: false,
                        blockedReason: null,
                        savedContent: cur && cur.draftContent !== cur.savedContent ? cur.savedContent : diskContent,
                        draftContent: nextContent,
                      },
                    };
                  });
                  scheduleAutoSave(resolvedDiffPath);
                }}
                onOpenSourceFile={(path, opts) =>
                  openFile(resolveRepoFileToTabPath(workspacePath, targetRepoRoot, path), {
                    line: opts?.line,
                    splitRight: opts?.splitRight,
                    paneId: opts?.splitRight ? undefined : paneId,
                  })
                }
                onSwitchToWorkingDiff={() =>
                  openGitDiffTab({
                    mode: "working",
                    filePath: diffMeta.filePath,
                    repoRoot: targetRepoRoot,
                    staged: false,
                  })
                }
                onAfterWorkingMutation={(path) => handleAfterGitMutation([path], false, targetRepoRoot)}
                onOpenFileHistory={(fp, tab) =>
                  setHistoryModal({ open: true, filePath: fp, tab, repoRoot: targetRepoRoot })
                }
                onHandoffDiffToAi={(diagnostic) => handoffToAi({ ...diagnostic, filePath: resolvedDiffPath })}
                onNotify={notify}
              />
            );
          })()
        ) : activeTab.kind === "diff" && activeTab.diff ? (
          <Suspense
            fallback={
              <div className="flex-1 p-4">
                <Skeleton className="h-full w-full" />
              </div>
            }
          >
            <LazyDiffWorkbenchPane
              ref={(el) => {
                diffRefs.current[paneId] = el;
              }}
              workspacePath={workspacePath}
              isTauri={isTauri}
              isVisible={isWorkspaceVisible}
              leftSource={activeTab.diff.left}
              rightSource={activeTab.diff.right}
              activeFilePath={activeFilePath}
              buffers={buffers}
              isFocusedPane={isFocused}
              onFocusPane={() => setFocusedPane(paneId)}
              onUpdateSources={(next) => {
                const titlePath = next.right.path || next.left.path || "";
                setPanes((prev) => ({
                  ...prev,
                  [paneId]: {
                    ...prev[paneId],
                    tabs: prev[paneId].tabs.map((t) =>
                      t.id === activeTab.id
                        ? {
                            ...t,
                            path: titlePath,
                            name: titlePath
                              ? tr(`差异: ${getFileName(titlePath)}`, `Diff: ${getFileName(titlePath)}`)
                              : tr("文本比对", "Text Compare"),
                            diff: next,
                          }
                        : t
                    ),
                  },
                }));
              }}
              onApplyRightContent={(path, nextContent, savedToDisk) => {
                setBuffers((prev) => {
                  const cur = prev[path];
                  if (!cur) return prev;
                  return {
                    ...prev,
                    [path]: {
                      ...cur,
                      draftContent: nextContent,
                      savedContent: savedToDisk ? nextContent : cur.savedContent,
                    },
                  };
                });
                if (savedToDisk) {
                  void refreshGitStatus();
                }
              }}
              onHandoffDiffToAi={handleHandoffDiffToAi}
              onNotify={notify}
            />
          </Suspense>
        ) : Boolean(
            activeBuf?.isBinary ||
              activeWin?.isBinary ||
              (activeBuf?.loaded ? activeBuf.fileSize : activeWin?.fileSize ?? 0) > 2 * 1024 * 1024 ||
              activeBuf?.blockedReason
          ) ? (
          <UnifiedCodeEditor
            ref={(el) => {
              editorRefs.current[paneId] = el;
            }}
            workspacePath={workspacePath}
            isTauri={isTauri}
            filePath={activeTab.path}
            buffer={activeBuf}
            windowData={activeWin ?? null}
            windowLoading={Boolean(windowLoadingMap[activeTab.path])}
            windowError={windowErrorMap[activeTab.path] ?? null}
            startLine={vp.startLine}
            windowLimit={vp.windowLimit}
            highlightLine={vp.highlightLine}
            jumpTarget={vp.jumpTarget}
            saving={Boolean(savingPaths[activeTab.path])}
            isFocusedPane={isFocused}
            onFocusPane={() => setFocusedPane(paneId)}
            onChangeStartLine={(nextStart) => {
              setViewports((prev) => ({
                ...prev,
                [vpKey]: { ...vp, startLine: nextStart, highlightLine: null },
              }));
              void loadFileWindow(activeTab.path, nextStart, vp.windowLimit);
            }}
            onChangeWindowLimit={(nextLimit) => {
              setViewports((prev) => ({
                ...prev,
                [vpKey]: { ...vp, windowLimit: nextLimit, highlightLine: null },
              }));
              void loadFileWindow(activeTab.path, vp.startLine, nextLimit);
            }}
            onChangeDraft={(nextText) => {
              setBuffers((prev) => {
                const cur = prev[activeTab.path];
                if (!cur) return prev;
                return {
                  ...prev,
                  [activeTab.path]: { ...cur, draftContent: nextText },
                };
              });
              scheduleAutoSave(activeTab.path);
            }}
            onSave={() => void handleSaveFile(activeTab.path)}
            onRevert={() => handleRevertFile(activeTab.path)}
            onCompareWithSaved={() => handleCompareWithSaved(activeTab.path, paneId)}
            onCompareWithGitHead={() => handleCompareWithGitHead(activeTab.path, paneId)}
            onOpenLocation={(path, opts) =>
              openFile(path, { line: opts?.line, col: opts?.col, paneId })
            }
            onActiveSymbolChange={(sym) => {
              setPanes((prev) => {
                if (prev[paneId].activeSymbol === sym) return prev;
                return {
                  ...prev,
                  [paneId]: { ...prev[paneId], activeSymbol: sym },
                };
              });
            }}
            onHandoffToAi={() => handleHandoffFileToAi(activeTab.path)}
            onNotify={notify}
          />
        ) : (
          <Suspense
            fallback={
              <div className="flex-1 p-4 space-y-2.5">
                <Skeleton height={14} width="35%" />
                <Skeleton height={14} width="72%" />
                <Skeleton height={14} width="58%" />
                <Skeleton height={14} width="84%" />
                <Skeleton height={14} width="46%" />
              </div>
            }
          >
            <LazyMonacoCodeEditor
              paneId={paneId}
              toolbarSlotEl={paneActionSlotEl[paneId]}
              extraMenuActions={{
                onQuickOpen: () => setQuickOpenOpen(true),
                onNewDiffTab: () =>
                  openDiffTab(
                    activeFilePath
                      ? dirtyPaths.has(activeFilePath)
                        ? { kind: "disk", path: activeFilePath }
                        : { kind: "git_head", path: activeFilePath }
                      : { kind: "paste", text: "" },
                    activeFilePath
                      ? {
                          kind: dirtyPaths.has(activeFilePath) ? "buffer" : "disk",
                          path: activeFilePath,
                        }
                      : { kind: "paste", text: "" }
                  ),
                canReopenClosed: closedTabs.length > 0,
                onReopenClosedTab: handleReopenClosedTab,
                canCloseOthers: pane.tabs.length > 1 && Boolean(pane.activeTabId),
                onCloseOtherTabs: () => {
                  if (pane.activeTabId) handleCloseOtherTabs(paneId, pane.activeTabId);
                },
              }}
              reviewActions={change && changeEntry && !change.isConflicted ? {
                working: !!change.unstagedStatus || change.isUntracked,
                staged: !!change.stagedStatus,
                open: (staged) => {
                  setSidebarMode("changes");
                  setReviewFilter("");
                  setSidebarOpen(true);
                  if (normalizeRepoKey(changeEntry.repoRoot) !== normalizeRepoKey(gitRepoPath)) {
                    selectGitRepo(changeEntry.repoRoot);
                  }
                  openGitDiffTab({ mode: "working", filePath: change.path, staged, repoRoot: changeEntry.repoRoot }, paneId);
                },
              } : undefined}
              ref={(el) => {
                editorRefs.current[paneId] = el;
              }}
              workspacePath={workspacePath}
              filePath={activeTab.path}
              buffer={activeBuf}
              highlightLine={vp.highlightLine}
              jumpTarget={vp.jumpTarget}
              saving={Boolean(savingPaths[activeTab.path])}
              isFocusedPane={isFocused}
              onFocusPane={() => setFocusedPane(paneId)}
              onChangeDraft={(nextText) => {
                setBuffers((prev) => {
                  const cur = prev[activeTab.path];
                  if (!cur || !cur.loaded || cur.readOnly) return prev;
                  return {
                    ...prev,
                    [activeTab.path]: { ...cur, draftContent: nextText },
                  };
                });
                scheduleAutoSave(activeTab.path);
              }}
              onSave={() => void handleSaveFile(activeTab.path)}
              onRevert={() => handleRevertFile(activeTab.path)}
              onCompareWithSaved={() => handleCompareWithSaved(activeTab.path, paneId)}
              onCompareWithGitHead={() => handleCompareWithGitHead(activeTab.path, paneId)}
              onOpenLocation={(path, opts) =>
                openFile(path, { line: opts?.line, col: opts?.col, paneId })
              }
              onBeforeJump={(from) => {
                const back = navBackRef.current;
                const top = back[back.length - 1];
                if (!top || top.path !== from.path || Math.abs(top.line - from.line) > 1) {
                  back.push(from);
                  if (back.length > 60) back.shift();
                }
                navForwardRef.current = [];
                setNavVersion((v) => v + 1);
              }}
              canGoBack={navBackRef.current.length > 0 && navVersion >= 0}
              canGoForward={navForwardRef.current.length > 0 && navVersion >= 0}
              onGoBack={() => {
                const target = navBackRef.current.pop();
                if (!target) return;
                if (activeTab.path) {
                  const curLine = vp.highlightLine ?? vp.jumpTarget?.line ?? vp.startLine ?? 1;
                  navForwardRef.current.push({
                    path: activeTab.path,
                    line: curLine,
                    col: vp.jumpTarget?.col ?? 1,
                  });
                }
                setNavVersion((v) => v + 1);
                openFile(target.path, { line: target.line, col: target.col, paneId });
              }}
              onGoForward={() => {
                const target = navForwardRef.current.pop();
                if (!target) return;
                if (activeTab.path) {
                  const curLine = vp.highlightLine ?? vp.jumpTarget?.line ?? vp.startLine ?? 1;
                  navBackRef.current.push({
                    path: activeTab.path,
                    line: curLine,
                    col: vp.jumpTarget?.col ?? 1,
                  });
                }
                setNavVersion((v) => v + 1);
                openFile(target.path, { line: target.line, col: target.col, paneId });
              }}
              onActiveSymbolChange={(sym) => {
                setPanes((prev) => {
                  if (prev[paneId].activeSymbol === sym) return prev;
                  return {
                    ...prev,
                    [paneId]: { ...prev[paneId], activeSymbol: sym },
                  };
                });
              }}
              onCursorReport={(info) => {
                setActiveEditorStatus({
                  path: activeTab.path,
                  language: activeBuf?.language || "text",
                  content: activeBuf?.draftContent ?? "",
                  line: info.line,
                  col: info.col,
                  totalLines: info.totalLines,
                  eol: info.eol,
                  onOpenFile: (p, ln) => openFile(p, { line: ln, paneId }),
                  onJumpLine: (ln) => editorRefs.current[paneId]?.jumpToLine(ln),
                  getSiblingFiles,
                });
              }}
              onBlurEditor={() => {
                if (preferences.autoSave === "onFocusChange") {
                  void handleSaveFile(activeTab.path, { silent: true });
                }
              }}
              onHandoffToAi={() => handleHandoffFileToAi(activeTab.path)}
              onAskAiSelection={(payload) => {
                const diag = buildCodeDiagnostic({
                  title: tr(
                    `选区询问：${getFileName(payload.path)} (L${payload.startLine}-L${payload.endLine})`,
                    `Ask AI: ${getFileName(payload.path)} (L${payload.startLine}-L${payload.endLine})`
                  ),
                  summary: tr(
                    `${payload.path} · 第 ${payload.startLine}–${payload.endLine} 行（${payload.language}）${payload.truncated ? " · 已截断" : ""}`,
                    `${payload.path} · Lines ${payload.startLine}–${payload.endLine} (${payload.language})${payload.truncated ? " · truncated" : ""}`
                  ),
                  filePath: payload.path,
                  excerpt: payload.excerpt,
                  metadata: {
                    language: payload.language,
                    startLine: String(payload.startLine),
                    endLine: String(payload.endLine),
                  },
                  suggestedPromptZh: tr(
                    `请解释并优化 ${payload.path} 第 ${payload.startLine}–${payload.endLine} 行这段代码：`,
                    `Please explain and optimize ${payload.path} lines ${payload.startLine}–${payload.endLine}:`
                  ),
                });
                handoffToAi(diag);
              }}
              onNotify={notify}
            />
          </Suspense>
        )}
      </div>
    );
  };

  const openGitDiffTab = useCallback(
    (meta: GitDiffTabMeta, targetPane: EditorPaneId = focusedPane) => {
      setMaximizedGitView(null);
      setFocusedPane(targetPane);
      const targetRepoRoot = meta.repoRoot || gitRepoPath;
      const stampedMeta: GitDiffTabMeta = { ...meta, repoRoot: targetRepoRoot };
      const tabPath = resolveRepoFileToTabPath(workspacePath, targetRepoRoot, meta.filePath);
      const tabId = `gitdiff:${targetRepoRoot}:${meta.mode}:${meta.commitOid ?? (meta.staged ? "index" : "disk")}:${meta.filePath}`;
      setPanes((prev) => {
        const cur = prev[targetPane];
        const slot = previewSlot(cur.tabs, stampedMeta, dirtyPaths);
        const existing = cur.tabs[slot];
        const nextTab: PaneTab = {
          id: tabId,
          kind: "git_diff",
          path: tabPath,
          name: getFileName(meta.filePath),
          language: inferLanguageTag(meta.filePath),
          gitDiff: stampedMeta,
          pinned: existing?.pinned,
        };
        const tabs = [...cur.tabs];
        tabs[slot < 0 ? tabs.length : slot] = nextTab;
        return {
          ...prev,
          [targetPane]: { ...cur, tabs, activeTabId: tabId, activeSymbol: null },
        };
      });
    },
    [focusedPane, dirtyPaths, gitRepoPath, workspacePath]
  );

  // 整份文件暂存或取消暂存后，预览跟随到另一组，同一文件的固定版本保持不动。
  useEffect(() => {
    if (!isWorkspaceVisible || maximizedGitView || !gitStatus || focusedTab?.pinned || focusedTab?.gitDiff?.mode !== "working") return;
    const { filePath, staged, repoRoot } = focusedTab.gitDiff;
    if (repoRoot && normalizeRepoKey(repoRoot) !== normalizeRepoKey(gitRepoPath)) return;
    const targetRepoRoot = repoRoot || gitRepoPath;
    const path = resolveRepoFileToTabPath(workspacePath, targetRepoRoot, filePath);
    if (dirtyPaths.has(path)) return;
    const change = changesByPath.get(path);
    if (!change || change.isConflicted) return;
    const working = !!change.unstagedStatus || change.isUntracked;
    if (staged ? (!change.stagedStatus && working) : (!working && change.stagedStatus)) {
      openGitDiffTab({ mode: "working", filePath, staged: !staged, repoRoot: targetRepoRoot });
    }
  }, [changesByPath, dirtyPaths, focusedTab, gitRepoPath, gitStatus, isWorkspaceVisible, maximizedGitView, openGitDiffTab, workspacePath]);

  const handleAfterGitMutation = useCallback(
    async (changedPaths?: string[], refreshTree = false, targetRepoRoot?: string) => {
      await refreshGitStatus();
      setGitDiffNonce((n) => n + 1);
      if (changedPaths && changedPaths.length > 0) {
        if (refreshTree || changedPaths.length > 1) void loadTree();
        for (const p of changedPaths) {
          const tabPath = resolveRepoFileToTabPath(workspacePath, targetRepoRoot || gitRepoPath, p);
          if (buffersRef.current[tabPath]) void loadFullBuffer(tabPath, true);
        }
      } else {
        void loadTree();
      }
    },
    [gitRepoPath, workspacePath, loadFullBuffer, loadTree, refreshGitStatus]
  );

  // Resolve a workspace-relative path to its containing Git repository root & repo-relative path
  const resolveGitTargetForWorkspacePath = useCallback(
    (relPath: string): { repoRoot: string; repoRelPath: string } | null => {
      const normWs = normalizeRepoKey(workspacePath);
      const normRel = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
      const absNorm = normWs ? `${normWs}/${normRel}` : normRel;

      const candidates = [
        ...gitRepositories.map((r) => r.repoRoot),
        ...(gitRepoPath ? [gitRepoPath] : []),
      ];
      let bestRoot = "";
      let bestNorm = "";
      for (const root of candidates) {
        const rNorm = normalizeRepoKey(root);
        if (!rNorm) continue;
        if (absNorm === rNorm || absNorm.startsWith(`${rNorm}/`)) {
          if (rNorm.length > bestNorm.length) {
            bestRoot = root;
            bestNorm = rNorm;
          }
        }
      }
      if (!bestRoot) return null;
      const repoRelPath =
        absNorm === bestNorm ? "" : absNorm.slice(bestNorm.length + 1);
      return { repoRoot: bestRoot, repoRelPath };
    },
    [workspacePath, gitRepositories, gitRepoPath]
  );

  const handleExplorerGitHistory = useCallback(
    (relPath: string, tab: "history" | "blame") => {
      const target = resolveGitTargetForWorkspacePath(relPath);
      if (!target) {
        notify("info", tr("当前路径不在 Git 仓库内", "Path is outside any Git repository"), relPath);
        return;
      }
      setHistoryModal({
        open: true,
        filePath: target.repoRelPath || relPath,
        tab,
        repoRoot: target.repoRoot,
      });
    },
    [resolveGitTargetForWorkspacePath, notify, tr]
  );

  const handleExplorerGitStage = useCallback(
    async (relPath: string) => {
      const target = resolveGitTargetForWorkspacePath(relPath);
      if (!target || !target.repoRelPath) {
        notify("info", tr("当前文件不在 Git 仓库内", "File is outside any Git repository"), relPath);
        return;
      }
      try {
        await riffwaveApi.gitStageFile(target.repoRoot, target.repoRelPath);
        await handleAfterGitMutation([target.repoRelPath], false, target.repoRoot);
        notify("success", tr("已暂存文件", "Staged file"), target.repoRelPath);
      } catch (err) {
        notify("error", tr("暂存失败", "Stage failed"), err instanceof Error ? err.message : String(err));
      }
    },
    [resolveGitTargetForWorkspacePath, handleAfterGitMutation, notify, tr]
  );

  const handleExplorerGitUnstage = useCallback(
    async (relPath: string) => {
      const target = resolveGitTargetForWorkspacePath(relPath);
      if (!target || !target.repoRelPath) {
        notify("info", tr("当前文件不在 Git 仓库内", "File is outside any Git repository"), relPath);
        return;
      }
      try {
        await riffwaveApi.gitUnstageFile(target.repoRoot, target.repoRelPath);
        await handleAfterGitMutation([target.repoRelPath], false, target.repoRoot);
        notify("info", tr("已取消暂存", "Unstaged file"), target.repoRelPath);
      } catch (err) {
        notify("error", tr("取消暂存失败", "Unstage failed"), err instanceof Error ? err.message : String(err));
      }
    },
    [resolveGitTargetForWorkspacePath, handleAfterGitMutation, notify, tr]
  );

  const handleExplorerGitDiscard = useCallback(
    async (relPath: string) => {
      const target = resolveGitTargetForWorkspacePath(relPath);
      if (!target || !target.repoRelPath) {
        notify("info", tr("当前文件不在 Git 仓库内", "File is outside any Git repository"), relPath);
        return;
      }
      try {
        await riffwaveApi.gitDiscardFile(target.repoRoot, target.repoRelPath);
        await handleAfterGitMutation([target.repoRelPath], true, target.repoRoot);
        notify("info", tr("已撤销未暂存修改", "Discarded unstaged changes"), target.repoRelPath);
      } catch (err) {
        notify("error", tr("撤销修改失败", "Discard failed"), err instanceof Error ? err.message : String(err));
      }
    },
    [resolveGitTargetForWorkspacePath, handleAfterGitMutation, notify, tr]
  );

  const activeGitDiffMeta =
    focusedTab?.kind === "git_diff" ? focusedTab.gitDiff ?? null : null;
  const activeCommitFileKey =
    activeGitDiffMeta?.mode === "commit" && activeGitDiffMeta.commitOid
      ? `${activeGitDiffMeta.commitOid}:${activeGitDiffMeta.filePath}`
      : undefined;
  const gitChangedCount = totalGitChangesCount;
  const gitConflictCount = totalGitConflictCount;

  // On-demand directory sibling lookup for bottom breadcrumb popover (avoids cloning 40k file paths)
  const getSiblingFiles = useCallback((dirPrefix: string, query: string): string[] => {
    const q = query.trim().toLowerCase();
    const normPrefix = dirPrefix.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    const out: string[] = [];
    const LIMIT = 60;

    if (!q) {
      let targetNodes = treeRef.current;
      if (normPrefix) {
        const parts = normPrefix.split("/");
        for (const part of parts) {
          const hit = targetNodes.find((n) => n.isDir && n.name === part);
          if (!hit || !hit.children) return [];
          targetNodes = hit.children;
        }
      }
      for (const n of targetNodes) {
        if (!n.isDir) {
          out.push(n.path);
          if (out.length >= LIMIT) break;
        }
      }
      return out;
    }

    const prefixWithSlash = normPrefix ? `${normPrefix}/` : "";
    const walk = (nodes: FileTreeNode[]) => {
      for (const n of nodes) {
        if (out.length >= LIMIT) return;
        const norm = n.path.replace(/\\/g, "/");
        if (n.isDir) {
          if (
            !prefixWithSlash ||
            norm.startsWith(prefixWithSlash) ||
            prefixWithSlash.startsWith(`${norm}/`)
          ) {
            if (n.children) walk(n.children);
          }
          continue;
        }
        if (prefixWithSlash && !norm.startsWith(prefixWithSlash)) continue;
        const rest = prefixWithSlash ? norm.slice(prefixWithSlash.length) : norm;
        if (rest.toLowerCase().includes(q)) {
          out.push(n.path);
        }
      }
    };
    walk(treeRef.current);
    return out;
  }, []);

  // Publish active editor status to bottom StatusBar (breadcrumb + class/method outline + line/EOL/lang)
  useEffect(() => {
    if (!isWorkspaceVisible || !focusedTab || !focusedTab.path || maximizedGitView) {
      setActiveEditorStatus(null);
      return;
    }
    const targetPath = focusedTab.path;
    const buf = buffers[targetPath];
    const win = windowDataMap[targetPath];
    const vpKey = `${focusedPane}:${focusedTab.id}`;
    const vp = viewports[vpKey];
    const content = buf?.draftContent ?? "";
    const lang = inferLanguageTag(targetPath, buf?.language || win?.language || focusedTab.language);
    const eol: "LF" | "CRLF" = content.includes("\r\n") ? "CRLF" : "LF";
    const line = vp?.highlightLine ?? vp?.jumpTarget?.line ?? vp?.startLine ?? 1;
    const col = vp?.jumpTarget?.col ?? 1;
    const totalLines = buf?.loaded ? buf.totalLines : win?.totalLines ?? 0;

    setActiveEditorStatus({
      path: targetPath,
      language: lang,
      content,
      line,
      col,
      totalLines,
      eol,
      getSiblingFiles,
      onOpenFile: (fp, ln) => openFile(fp, { line: ln }),
      onJumpLine: (ln) => openFile(targetPath, { line: ln, paneId: focusedPane }),
    });
  }, [
    buffers,
    focusedPane,
    focusedTab,
    getSiblingFiles,
    isWorkspaceVisible,
    maximizedGitView,
    openFile,
    viewports,
    windowDataMap,
  ]);

  useEffect(() => () => setActiveEditorStatus(null), []);

  return (
    <div className="flex-1 flex min-h-0 min-w-0 overflow-hidden">
      {preview?.files && isWorkspaceVisible && (
        <div className="fixed inset-0 z-[80] flex items-center justify-center" style={{ backgroundColor: "var(--backdrop-color)" }}>
          <Suspense
            fallback={
              <div className="p-4 rounded-[var(--radius-md)] border" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)" }}>
                <Skeleton className="h-40 w-80" />
              </div>
            }
          >
            <LazyAiPatchReview key={pendingPatch?.text} files={preview.files} onClose={() => setPendingPatch(null)} onApply={applyPatch} />
          </Suspense>
        </div>
      )}
      {/* Unified Left Sidebar: Project Explorer/Changes OR Standalone Open Files */}
      <aside
        className="shrink-0 border-r flex flex-col min-h-0 overflow-hidden"
        style={{
          display: sidebarOpen && !maximizedGitView ? "flex" : "none",
          width: sidebarWidth,
          maxWidth: "min(50%, 560px)",
          backgroundColor: "var(--bg-panel)",
          borderColor: "var(--border-subtle)",
        }}
      >
          {!hasWorkspace ? (
            <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
              <div
                className="h-9 px-3 border-b flex items-center justify-between gap-2 shrink-0"
                style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
              >
                <span className="text-footnote font-semibold text-[var(--text-primary)] truncate">
                  {tr("已打开的外部文件", "Open External Files")}
                </span>
                {isTauri && (
                  <button
                    type="button"
                    onClick={() => void pickAndOpenFiles()}
                    className="rw-btn py-0.5 px-2 text-caption"
                  >
                    <FileText className="w-3 h-3" />
                    {tr("打开", "Open")}
                  </button>
                )}
              </div>
              <div className="flex-1 overflow-y-auto rw-scroll p-2 space-y-1">
                {standaloneFiles.length === 0 ? (
                  <div className="py-8 px-3 text-center text-caption text-[var(--text-muted)]">
                    {tr("暂无已打开的外部文件", "No open external files")}
                  </div>
                ) : (
                  standaloneFiles.map((fp) => {
                    const norm = fp.replace(/\\/g, "/");
                    const isCur =
                      Boolean(activeFilePath) &&
                      normalizePathForCompare(activeFilePath!) === normalizePathForCompare(norm);
                    const dir = getPathDirname(norm);
                    return (
                      <div
                        key={norm}
                        className="group rounded-[var(--radius-sm)] border p-2 space-y-1.5 transition-colors"
                        style={{
                          backgroundColor: isCur ? "var(--bg-selected)" : "var(--bg-elevated)",
                          borderColor: isCur ? "var(--border-strong)" : "var(--border-subtle)",
                        }}
                      >
                        <div className="flex items-start justify-between gap-1.5">
                          <button
                            type="button"
                            onClick={() => openFile(norm)}
                            className="min-w-0 flex-1 text-left cursor-pointer"
                            title={norm}
                          >
                            <div className="text-footnote font-medium text-[var(--text-primary)] truncate">
                              {getFileName(norm)}
                            </div>
                            <div className="text-micro font-mono-code text-[var(--text-muted)] truncate">
                              {norm}
                            </div>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleCloseTab(focusedPane, `file:${norm}`)}
                            className="p-0.5 rounded text-[var(--text-muted)] opacity-0 group-hover:opacity-100 hover:text-[var(--text-primary)] cursor-pointer"
                            title={tr("关闭标签页", "Close tab")}
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                        {dir && (
                          <button
                            type="button"
                            onClick={() => void requestOpenWorkspace(dir)}
                            className="inline-flex items-center gap-1 text-micro text-[var(--accent-primary)] hover:underline cursor-pointer"
                          >
                            <FolderOpen className="w-3 h-3" />
                            <span>{tr("打开所在目录为项目", "Open Folder as Project")}</span>
                          </button>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          ) : (
            <>
          {/* 2-Tab Sidebar Mode Switcher */}
          <div
            className="h-9 px-2 border-b flex items-center gap-1 shrink-0 select-none"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
            role="tablist"
            aria-label={tr("左侧栏模式切换", "Sidebar mode switcher")}
          >
            <button
              type="button"
              role="tab"
              aria-selected={sidebarMode === "files"}
              onClick={() => setSidebarMode("files")}
              className="flex-1 h-[26px] rounded-[var(--radius-sm)] flex items-center justify-center gap-1.5 text-footnote transition-colors cursor-pointer border"
              style={
                sidebarMode === "files"
                  ? {
                      backgroundColor: "var(--bg-selected)",
                      borderColor: "var(--border-default)",
                      color: "var(--text-primary)",
                      fontWeight: 600,
                    }
                  : {
                      backgroundColor: "transparent",
                      borderColor: "transparent",
                      color: "var(--text-muted)",
                    }
              }
            >
              <FolderTree className="w-3.5 h-3.5 shrink-0" />
              <span>{tr("文件", "Files")}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sidebarMode === "changes"}
              onClick={() => setSidebarMode("changes")}
              className="flex-1 h-[26px] rounded-[var(--radius-sm)] flex items-center justify-center gap-1.5 text-footnote transition-colors cursor-pointer border"
              style={
                sidebarMode === "changes"
                  ? {
                      backgroundColor: "var(--bg-selected)",
                      borderColor: "var(--border-default)",
                      color: "var(--text-primary)",
                      fontWeight: 600,
                    }
                  : {
                      backgroundColor: "transparent",
                      borderColor: "transparent",
                      color: "var(--text-muted)",
                    }
              }
            >
              <GitBranch
                className="w-3.5 h-3.5 shrink-0"
                style={{
                  color:
                    gitConflictCount > 0
                      ? "var(--status-err)"
                      : sidebarMode === "changes"
                        ? "var(--accent-primary)"
                        : "currentColor",
                }}
              />
              <span>{tr("变更", "Changes")}</span>
              {gitChangedCount > 0 && (
                <span
                  className="px-1.5 py-0 rounded-full text-micro font-mono-code font-semibold tabular-nums leading-[15px]"
                  style={
                    gitConflictCount > 0
                      ? { backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }
                      : {
                          backgroundColor: "var(--accent-primary-soft)",
                          color: "var(--accent-primary)",
                        }
                  }
                >
                  {gitChangedCount > 99 ? "99+" : gitChangedCount}
                </span>
              )}
            </button>
          </div>

          {sidebarMode === "files" ? (
            <ExplorerSidebar
              workspaceName={workspaceName}
              workspacePath={workspacePath}
              isTauri={isTauri}
              tree={tree}
              totalFileCount={totalTreeFiles}
              treeLoading={treeLoading}
              onRefreshTree={() => void loadTree()}
              expandedDirs={expandedDirs}
              onToggleDir={(path, currentOpen) => {
                const norm = path.replace(/\\/g, "/");
                setExpandedDirs((prev) => {
                  const next = { ...prev };
                  if (currentOpen) {
                    delete next[norm];
                    delete next[path];
                  } else {
                    next[norm] = true;
                  }
                  return next;
                });

                if (!currentOpen && !loadingDirsRef.current.has(norm)) {
                  const node = findTreeNode(tree, norm);
                  if (
                    node?.isDir &&
                    (!node.children || node.children.length === 0) &&
                    node.hasChildren !== false
                  ) {
                    loadingDirsRef.current.add(norm);
                    void riffwaveApi
                      .listDirectory(workspacePath, norm, true)
                      .then((loaded) => {
                        setTree((prev) => patchTreeChildren(prev, norm, loaded));
                      })
                      .catch(() => {
                        // ignore transient fs errors
                      })
                      .finally(() => {
                        loadingDirsRef.current.delete(norm);
                      });
                  }
                }
              }}
              onCollapseAll={() => setExpandedDirs({})}
              onExpandAll={() => {
                const next: Record<string, boolean> = {};
                const collectNonIgnored = (nodes: FileTreeNode[]) => {
                  for (const n of nodes) {
                    if (n.isDir && !n.ignored) {
                      next[n.path.replace(/\\/g, "/")] = true;
                      if (n.children) collectNonIgnored(n.children);
                    }
                  }
                };
                collectNonIgnored(tree);
                setExpandedDirs(next);
              }}
              activePath={locatableActivePath}
              locateTargetPath={locatableActivePath}
              onLocateActiveFile={handleLocateActiveFile}
              dirtyPaths={dirtyPaths}
              gitStatusMap={gitStatusMap}
              agentEditingPaths={agentEditingPaths}
              onOpenFile={(path, opts) => openFile(path, { splitRight: opts?.splitRight })}
              onOpenFindInFiles={(scopePath) =>
                setFindModal({
                  open: true,
                  mode: "search",
                  initialScopePath: scopePath ?? null,
                })
              }
              onOpenQuickOpen={() => setQuickOpenOpen(true)}
              onOpenDiffPlayground={() =>
                openDiffTab(
                  { kind: "paste", text: "" },
                  { kind: "paste", text: "" },
                  { title: tr("文本比对", "Text Compare") }
                )
              }
              onCreateFile={handleCreateFile}
              onCreateDir={handleCreateDir}
              onRenamePath={handleRenamePath}
              onCopyEntry={handleCopyEntry}
              onDeletePath={handleDeletePath}
              onOpenInTerminal={(absDirPath, label) => {
                window.dispatchEvent(
                  new CustomEvent("riffwave:open-terminal", {
                    detail: { cwd: absDirPath, title: label },
                  })
                );
              }}
              onGitFileHistory={handleExplorerGitHistory}
              onGitCompareHead={(relPath) => handleCompareWithGitHead(relPath, focusedPane)}
              onGitStageFile={handleExplorerGitStage}
              onGitUnstageFile={handleExplorerGitUnstage}
              onGitDiscardFile={handleExplorerGitDiscard}
              onSetDiffLeft={(path) => {
                setDiffLeftCandidate({ kind: "file", path });
                notify("info", tr("已设为比对左侧基准", "Set as diff left base"), getFileName(path));
              }}
              onCompareWithActive={(path) => {
                const left =
                  diffLeftCandidate ??
                  (activeFilePath
                    ? { kind: "file" as const, path: activeFilePath }
                    : { kind: "git_head" as const, path });
                openDiffTab(left, { kind: "file", path }, {
                  title: `${left.path ? getFileName(left.path) : "Diff"} ↔ ${getFileName(path)}`,
                });
              }}
              onCopyPath={(text, label) => {
                void navigator.clipboard.writeText(text).catch(() => {});
                notify("info", tr(`已复制${label}`, `Copied ${label}`), text);
              }}
            />
          ) : null}
          <div className={sidebarMode === "changes" ? "flex flex-col flex-1 min-h-0" : "hidden"}>
            <GitChangesSidebar
              key={JSON.stringify([workspacePath, gitRepoPath, gitStatus?.branch])}
              review={review}
              onReview={() => openReview({ kind: "working" }, focusedPane)}
              dirtyPaths={dirtyRepoPaths}
              filterText={reviewFilter}
              setFilterText={setReviewFilter}
              workspacePath={workspacePath}
              activeRepoPath={gitRepoPath}
              gitRepositories={gitRepositories}
              gitReposScanning={gitReposScanning}
              hiddenRepoCount={hiddenGitRepoCount}
              onSelectRepo={selectGitRepo}
              onAddRepo={() => void addGitRepository()}
              onHideRepo={hideGitRepository}
              onRestoreHiddenRepos={restoreHiddenGitRepositories}
              onRescanRepos={() => void refreshGitRepositories()}
              gitStatus={gitStatus}
              activeDiffPath={
                activeGitDiffMeta?.mode === "working" ? activeGitDiffMeta.filePath : undefined
              }
              activeDiffStaged={
                activeGitDiffMeta?.mode === "working" ? Boolean(activeGitDiffMeta.staged) : undefined
              }
              activeDiffRepoRoot={activeGitDiffMeta?.repoRoot}
              onOpenWorkingDiff={(filePath, staged, repoRoot) =>
                openGitDiffTab({ mode: "working", filePath, staged, repoRoot: repoRoot || gitRepoPath })
              }
              onOpenSourceFile={(filePath, opts, repoRoot) =>
                openFile(
                  resolveRepoFileToTabPath(workspacePath, repoRoot || gitRepoPath, filePath),
                  { splitRight: opts?.splitRight }
                )
              }
              onOpenFileHistory={(fp, tab, rr) =>
                setHistoryModal({ open: true, filePath: fp, tab, repoRoot: rr || gitRepoPath })
              }
              onOpenConflicts={() => setBottomDockPanel("conflicts")}
              onAfterGitMutation={handleAfterGitMutation}
              onNotify={notify}
            />
          </div>
            </>
          )}
      </aside>
      {sidebarOpen && !maximizedGitView && (
        <div
          role="separator"
          aria-label={tr("调整侧栏宽度", "Resize sidebar")}
          aria-orientation="vertical"
          aria-valuenow={sidebarWidth}
          aria-valuemin={240}
          aria-valuemax={560}
          tabIndex={0}
          title={tr("拖动调整侧栏宽度，双击复位", "Drag to resize sidebar, double-click to reset")}
          className="relative z-10 w-1 -mx-0.5 shrink-0 cursor-col-resize touch-none hover:bg-[var(--accent-primary)] focus-visible:bg-[var(--accent-primary)]"
          onPointerDown={(e) => {
            resizeStart.current = { x: e.clientX, width: sidebarWidth };
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => {
            if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
            const { x, width } = resizeStart.current;
            setSidebarWidth(Math.max(240, Math.min(560, width + e.clientX - x)));
          }}
          onPointerUp={() => localStorage.setItem("rw.code.sidebarWidth", String(sidebarWidth))}
          onDoubleClick={() => {
            setSidebarWidth(312);
            localStorage.removeItem("rw.code.sidebarWidth");
          }}
          onKeyDown={(e) => {
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
            e.preventDefault();
            const next = Math.max(240, Math.min(560, sidebarWidth + (e.key === "ArrowLeft" ? -16 : 16)));
            setSidebarWidth(next);
            localStorage.setItem("rw.code.sidebarWidth", String(next));
          }}
        />
      )}

      {/* Main Unified Code + Diff + Bottom Git Dock Stage */}
      <section
        className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden"
        style={{ backgroundColor: "var(--bg-canvas)" }}
      >
        {maximizedGitView ? (
          <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
            <div
              className="h-9 px-3 border-b flex items-center justify-between gap-2 shrink-0"
              style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
            >
              <button
                type="button"
                onClick={() => setMaximizedGitView(null)}
                className="rw-btn py-0.5 px-2.5 text-footnote"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>{tr("返回代码与 Diff 编辑", "Back to Code & Diff")}</span>
              </button>
              <span className="text-caption text-[var(--text-muted)]">
                {tr("全屏 Git 工作台模式 · 随时可返回代码主视图", "Full-screen Git Workbench · Return to code view anytime")}
              </span>
            </div>
            <Suspense
              fallback={
                <div className="flex-1 p-4">
                  <Skeleton className="h-full w-full" />
                </div>
              }
            >
              <LazyGitProWorkspace initialRebaseBase={rebaseBase} initialSubView={maximizedGitView} isVisible={isWorkspaceVisible} />
            </Suspense>
          </div>
        ) : (
          <>
            {/* 1 or 2 Independent Editor/Diff Panes (Header controls cleanly merged into Tab Well!) */}
            <div
              ref={splitContainerRef}
              className="flex-1 flex min-h-0 min-w-0 overflow-hidden"
            >
              {splitEnabled ? (
                <>
                  <div
                    className="flex min-w-0 min-h-0 overflow-hidden"
                    style={{ width: `${splitRatio * 100}%` }}
                  >
                    {renderPane("left")}
                  </div>
                  <div
                    role="separator"
                    aria-orientation="vertical"
                    onPointerDown={(e) => {
                      draggingSplitRef.current = true;
                      e.currentTarget.setPointerCapture(e.pointerId);
                    }}
                    onPointerMove={(e) => {
                      if (!draggingSplitRef.current || !splitContainerRef.current) return;
                      const rect = splitContainerRef.current.getBoundingClientRect();
                      const next = (e.clientX - rect.left) / Math.max(1, rect.width);
                      setSplitRatio(Math.max(0.25, Math.min(0.75, next)));
                    }}
                    onPointerUp={(e) => {
                      draggingSplitRef.current = false;
                      e.currentTarget.releasePointerCapture(e.pointerId);
                    }}
                    className="w-[4px] shrink-0 cursor-col-resize hover:bg-[var(--accent-primary)] transition-colors"
                    style={{ backgroundColor: "var(--border-subtle)" }}
                    title={tr("拖动调整分栏宽度", "Drag to resize split pane")}
                  />
                  <div
                    className="flex min-w-0 min-h-0 overflow-hidden"
                    style={{ width: `${(1 - splitRatio) * 100}%` }}
                  >
                    {renderPane("right")}
                  </div>
                </>
              ) : (
                renderPane("left")
              )}
            </div>

            {/* BOTTOM MENU BAR & COMMIT HISTORY DRAWER */}
            {hasWorkspace && (
              <GitBottomDock
                workspacePath={gitRepoPath}
                gitStatus={gitStatus}
                checkpointsCount={checkpoints.length}
                isWorkspaceVisible={isWorkspaceVisible}
                onReview={(source) => openReview(source, focusedPane)}
                activePanel={bottomDockPanel}
                onChangePanel={setBottomDockPanel}
                activeCommitFileKey={activeCommitFileKey}
                onOpenCommitFileDiff={(commit: GraphCommitNode, filePath: string) =>
                  openGitDiffTab({
                    mode: "commit",
                    filePath,
                    repoRoot: gitRepoPath,
                    commitOid: commit.oid,
                    commitShortOid: commit.shortOid,
                    commitSubject: commit.subject,
                    parentOid: commit.parents[0],
                  })
                }
                onOpenSourceFile={(filePath) =>
                  openFile(
                    resolveRepoFileToTabPath(workspacePath, gitRepoPath, filePath)
                  )
                }
                onMaximizeGitView={(view, base) => {
                  setRebaseBase(base);
                  setBottomDockPanel(null);
                  setMaximizedGitView(view);
                }}
                onAfterGitMutation={handleAfterGitMutation}
                onNotify={notify}
              />
            )}
          </>
        )}
      </section>

      {/* Portal: Back / Forward Navigation in TopHeader */}
      {isWorkspaceVisible &&
        topHeaderNavSlot &&
        !maximizedGitView &&
        createPortal(
          <>
            <button
              type="button"
              disabled={navBackRef.current.length === 0 && navVersion >= 0}
              onClick={() => {
                const target = navBackRef.current.pop();
                if (!target) return;
                const curTab = getActiveTab(focusedPane);
                const curKey = curTab ? `${focusedPane}:${curTab.id}` : "";
                const curVp = (curKey && viewports[curKey]) || DEFAULT_VIEWPORT;
                if (curTab?.path) {
                  const curLine = curVp.highlightLine ?? curVp.jumpTarget?.line ?? curVp.startLine ?? 1;
                  navForwardRef.current.push({
                    path: curTab.path,
                    line: curLine,
                    col: curVp.jumpTarget?.col ?? 1,
                  });
                }
                setNavVersion((v) => v + 1);
                openFile(target.path, { line: target.line, col: target.col, paneId: focusedPane });
              }}
              className="rw-btn rw-btn-ghost p-1"
              title={tr("后退到上一个位置 (Alt+← 或鼠标侧键)", "Go back (Alt+← or mouse side button)")}
              aria-label={tr("后退", "Back")}
            >
              <ArrowLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={navForwardRef.current.length === 0 && navVersion >= 0}
              onClick={() => {
                const target = navForwardRef.current.pop();
                if (!target) return;
                const curTab = getActiveTab(focusedPane);
                const curKey = curTab ? `${focusedPane}:${curTab.id}` : "";
                const curVp = (curKey && viewports[curKey]) || DEFAULT_VIEWPORT;
                if (curTab?.path) {
                  const curLine = curVp.highlightLine ?? curVp.jumpTarget?.line ?? curVp.startLine ?? 1;
                  navBackRef.current.push({
                    path: curTab.path,
                    line: curLine,
                    col: curVp.jumpTarget?.col ?? 1,
                  });
                }
                setNavVersion((v) => v + 1);
                openFile(target.path, { line: target.line, col: target.col, paneId: focusedPane });
              }}
              className="rw-btn rw-btn-ghost p-1"
              title={tr("前进到下一个位置 (Alt+→ 或鼠标侧键)", "Go forward (Alt+→ or mouse side button)")}
              aria-label={tr("前进", "Forward")}
            >
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </>,
          topHeaderNavSlot
        )}

      {/* Portal: Clean Layout Toggles (Sidebar + Split) in TopHeader */}
      {isWorkspaceVisible &&
        topHeaderActionsSlot &&
        !maximizedGitView &&
        createPortal(
          <>
            <button
              type="button"
              onClick={() => setSidebarOpen((v) => !v)}
              className="rw-btn rw-btn-ghost p-1"
              style={
                sidebarOpen
                  ? {
                      backgroundColor: "var(--bg-selected)",
                      color: "var(--text-primary)",
                    }
                  : undefined
              }
              title={tr(`切换左侧栏 (${formatShortcut("workbench.toggleSidebar")})`, `Toggle Sidebar (${formatShortcut("workbench.toggleSidebar")})`)}
              aria-label={tr("切换左侧栏", "Toggle sidebar")}
              aria-pressed={sidebarOpen}
            >
              <PanelLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={handleToggleSplit}
              className="rw-btn rw-btn-ghost p-1"
              style={
                splitEnabled
                  ? {
                      backgroundColor: "var(--bg-selected)",
                      color: "var(--accent-primary)",
                    }
                  : undefined
              }
              title={tr(`切换左右分栏 (${formatShortcut("code.splitEditor")})`, `Toggle Split Editor (${formatShortcut("code.splitEditor")})`)}
              aria-label={tr("切换左右分栏", "Toggle split editor")}
              aria-pressed={splitEnabled}
            >
              <Columns2 className="w-3.5 h-3.5" />
            </button>
          </>,
          topHeaderActionsSlot
        )}

      {/* File History & Blame Modal (Accessible from any Git Diff Tab!) */}
      {historyModalMounted && (
        <Suspense fallback={null}>
          <LazyFileHistoryBlameModal
            open={historyModal.open}
            workspacePath={historyModal.repoRoot || gitRepoPath}
            filePath={historyModal.filePath}
            initialTab={historyModal.tab}
            onClose={() => setHistoryModal((m) => ({ ...m, open: false }))}
            onJumpToCommit={(oid) => {
              if (!oid || /^0+$/.test(oid)) {
                openReview({ kind: "working" }, focusedPane);
                return;
              }
              openReview({ kind: "commit", oid, parent: oid + "^", subject: historyModal.filePath }, focusedPane);
            }}
          />
        </Suspense>
      )}

      {/* Enterprise Find & Replace in Files Modal */}
      {findModalMounted && (
        <Suspense fallback={null}>
          <LazyFindInFilesModal
            open={findModal.open}
            mode={findModal.mode}
            workspacePath={workspacePath}
            isTauri={isTauri}
            initialQuery={findModal.initialQuery}
            initialScopePath={findModal.initialScopePath}
            activeFilePath={activeFilePath}
            respectGitignore={true}
            onClose={() => setFindModal((prev) => ({ ...prev, open: false }))}
            onOpenMatch={(path, lineNumber) => openFile(path, { line: lineNumber })}
            onFilesReplaced={(changedPaths) => {
              for (const p of changedPaths) {
                if (buffers[p]) void loadFullBuffer(p, true);
              }
              void loadTree();
              void refreshGitStatus();
            }}
            onNotify={(kind, title, detail) => notify(kind, title, detail)}
          />
        </Suspense>
      )}

      {/* Enterprise Quick Open Modal (Files, :line, @symbol) */}
      {quickOpenMounted && (
        <Suspense fallback={null}>
          <LazyQuickOpenModal
            open={quickOpenOpen}
            workspacePath={workspacePath}
            isTauri={isTauri}
            recentPaths={recentPaths}
            activeFilePath={activeFilePath}
            activeFileContent={activeFilePath ? buffers[activeFilePath]?.draftContent : null}
            activeFileLanguage={activeFilePath ? buffers[activeFilePath]?.language : null}
            onClose={() => setQuickOpenOpen(false)}
            onOpenFile={(path, opts) =>
              openFile(path, {
                line: opts?.line,
                col: opts?.col,
                splitRight: opts?.splitRight && focusedPane === "left",
                paneId: opts?.splitRight && focusedPane === "right" ? "left" : focusedPane,
              })
            }
          />
        </Suspense>
      )}
    </div>
  );
}
