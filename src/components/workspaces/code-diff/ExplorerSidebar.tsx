import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  ClipboardPaste,
  Copy,
  FilePlus,
  FileSearch,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GitCommitHorizontal,
  GitCompareArrows,
  History,
  Loader2,
  LocateFixed,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Scissors,
  Search,
  SplitSquareHorizontal,
  Terminal,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import { useKeymap } from "@/context/KeymapContext";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/keyboard";
import { riffwaveApi } from "@/lib/riffwave-api";
import { formatBytes } from "@/lib/syntax";
import type { FileTreeNode } from "@/types/riffwave";
import { FileTypeIcon } from "./fileIcons";
import { GIT_TREE_BASE, GitIndentGuides, gitFileIndent, gitIndent } from "../git-pro/GitFileList";
import { GitPathSurface } from "../git-pro/GitPathSurface";
import {
  EXPLORER_ROW_HEIGHT,
  computeVirtualWindow,
  findExplorerRowIndex,
  findInlineCreateRowIndex,
  flattenExplorerTree,
  normalizeExplorerPath,
  type ExplorerInlineCreate,
  type FlatExplorerRow,
} from "./explorerTreeModel";
import {
  buildGitStatusColor,
  countTreeFiles,
  filterFileTree,
  getFileName,
  getLanguageDotColor,
  getParentDir,
  joinRelativePath,
} from "./types";

export interface ExplorerSidebarProps {
  workspaceName: string;
  workspacePath: string;
  isTauri: boolean;
  tree: FileTreeNode[];
  totalFileCount?: number;
  treeLoading: boolean;
  onRefreshTree: () => void;
  expandedDirs: Record<string, boolean>;
  onToggleDir: (path: string, currentOpen: boolean) => void;
  onCollapseAll: () => void;
  onExpandAll?: () => void;
  activePath: string | null;
  locateTargetPath?: string | null;
  onLocateActiveFile?: (path: string) => Promise<void> | void;
  dirtyPaths: Set<string>;
  gitStatusMap?: Record<string, string>;
  onOpenFile: (path: string, options?: { splitRight?: boolean }) => void;
  onOpenFindInFiles: (scopePath?: string | null) => void;
  onOpenQuickOpen: () => void;
  onOpenDiffPlayground: () => void;
  onCreateFile: (relativePath: string) => Promise<void> | void;
  onCreateDir: (relativePath: string) => Promise<void> | void;
  onRenamePath: (oldPath: string, newPath: string) => Promise<void> | void;
  onCopyEntry?: (srcPath: string, destPath: string) => Promise<void> | void;
  onDeletePath: (relativePath: string) => Promise<void> | void;
  onOpenInTerminal?: (absDirPath: string, label?: string) => void;
  onGitFileHistory?: (relativePath: string, tab: "history" | "blame") => void;
  onGitCompareHead?: (relativePath: string) => void;
  onGitStageFile?: (relativePath: string) => Promise<void> | void;
  onGitUnstageFile?: (relativePath: string) => Promise<void> | void;
  onGitDiscardFile?: (relativePath: string) => Promise<void> | void;
  agentEditingPaths?: string[];
  onSetDiffLeft?: (path: string) => void;
  onCompareWithActive?: (path: string) => void;
  onCopyPath?: (text: string, label: string) => void;
}

type InlineActionState =
  | { kind: "create-file" | "create-dir"; parentDir: string }
  | { kind: "rename"; targetPath: string; currentName: string; parentDir: string; isDir: boolean }
  | null;

interface ContextMenuState {
  node: FileTreeNode | null;
  x: number;
  y: number;
}

function buildAbsolutePath(workspacePath: string, relativePath: string): string {
  const sep = workspacePath.includes("\\") ? "\\" : "/";
  const base = workspacePath.replace(/[\\/]+$/, "");
  const rel = relativePath.replace(/^[\\/]+/, "").replace(/[\\/]/g, sep);
  return rel ? `${base}${sep}${rel}` : base;
}

function normalizeRelPath(path: string): string {
  return normalizeExplorerPath(path);
}

export function ExplorerSidebar({
  workspaceName,
  workspacePath,
  isTauri,
  tree,
  totalFileCount: totalFileCountProp,
  treeLoading,
  onRefreshTree,
  expandedDirs,
  onToggleDir,
  onCollapseAll,
  onExpandAll,
  activePath,
  locateTargetPath,
  onLocateActiveFile,
  dirtyPaths,
  gitStatusMap,
  onOpenFile,
  onOpenFindInFiles,
  onOpenQuickOpen,
  onOpenDiffPlayground,
  onCreateFile,
  onCreateDir,
  onRenamePath,
  onCopyEntry,
  onDeletePath,
  onOpenInTerminal,
  onGitFileHistory,
  onGitCompareHead,
  onGitStageFile,
  onGitUnstageFile,
  onGitDiscardFile,
  agentEditingPaths = [],
  onSetDiffLeft,
  onCompareWithActive,
  onCopyPath,
}: ExplorerSidebarProps) {
  const { formatShortcut } = useKeymap();
  const { tr } = useI18n();
  const findShortcut = formatShortcut("code.findInFiles");
  const quickOpenShortcut = formatShortcut("code.quickOpen");

  const [treeFilter, setTreeFilter] = useState("");
  const [inlineAction, setInlineAction] = useState<InlineActionState>(null);
  const [inlineValue, setInlineValue] = useState("");
  const [inlineBusy, setInlineBusy] = useState(false);
  const [confirmDeletePath, setConfirmDeletePath] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);
  const [clipboardEntry, setClipboardEntry] = useState<{
    mode: "copy" | "cut";
    path: string;
    name: string;
    isDir: boolean;
  } | null>(null);
  const [gitSubmenuPos, setGitSubmenuPos] = useState<{ left: number; top: number } | null>(null);
  const [confirmGitDiscard, setConfirmGitDiscard] = useState(false);
  const [locatePulsePath, setLocatePulsePath] = useState<string | null>(null);
  const [locateTick, setLocateTick] = useState(0);
  const typeAheadRef = useRef<{ buf: string; timer: number | null }>({ buf: "", timer: null });

  const treeScrollRef = useRef<HTMLDivElement>(null);
  const pendingLocateRef = useRef<{ path: string; reqId: number } | null>(null);
  const locateReqIdRef = useRef(0);
  const locatePulseTimerRef = useRef<number | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const inlineInputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const gitSubmenuRef = useRef<HTMLDivElement>(null);
  const gitSubmenuCloseTimerRef = useRef<number | null>(null);

  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(640);

  const effectiveLocatePath = locateTargetPath ?? activePath;
  const deferredFilter = useDeferredValue(treeFilter);
  const isFiltering = deferredFilter.trim().length > 0;

  useEffect(() => {
    const typeAhead = typeAheadRef.current;
    return () => {
      if (locatePulseTimerRef.current !== null) window.clearTimeout(locatePulseTimerRef.current);
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
      if (typeAhead.timer !== null) window.clearTimeout(typeAhead.timer);
      if (gitSubmenuCloseTimerRef.current !== null) window.clearTimeout(gitSubmenuCloseTimerRef.current);
    };
  }, []);

  useEffect(() => {
    setTreeFilter("");
    setInlineAction(null);
    setInlineValue("");
    setConfirmDeletePath(null);
    setContextMenu(null);
    setClipboardEntry(null);
    setGitSubmenuPos(null);
    setConfirmGitDiscard(false);
    setLocatePulsePath(null);
    pendingLocateRef.current = null;
  }, [workspacePath]);

  useEffect(() => {
    const el = treeScrollRef.current;
    if (!el) return;
    const sync = () => setViewportHeight(el.clientHeight || 640);
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const filteredTree = useMemo(
    () => filterFileTree(tree, deferredFilter),
    [tree, deferredFilter]
  );

  const inlineCreate: ExplorerInlineCreate = useMemo(() => {
    if (!inlineAction || inlineAction.kind === "rename") return null;
    return { kind: inlineAction.kind, parentDir: inlineAction.parentDir };
  }, [inlineAction]);

  const flatRows = useMemo(
    () => flattenExplorerTree(filteredTree, expandedDirs, isFiltering, inlineCreate),
    [filteredTree, expandedDirs, isFiltering, inlineCreate]
  );

  const virtualWindow = useMemo(
    () => computeVirtualWindow(flatRows.length, scrollTop, viewportHeight, EXPLORER_ROW_HEIGHT, 16),
    [flatRows.length, scrollTop, viewportHeight]
  );

  // Reset scroll position when filter query changes
  useEffect(() => {
    const el = treeScrollRef.current;
    if (el) el.scrollTop = 0;
    setScrollTop(0);
  }, [deferredFilter]);

  // Clamp scrollTop only when list size or viewport changes (never fight user scroll at bottom)
  useEffect(() => {
    const el = treeScrollRef.current;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    if (el.scrollTop > maxScroll) {
      el.scrollTop = maxScroll;
      setScrollTop(maxScroll);
    }
  }, [flatRows.length, viewportHeight]);

  // Virtual-aware Locate Active File (works even when the row is not currently mounted)
  useEffect(() => {
    const pending = pendingLocateRef.current;
    if (!pending) return;
    const container = treeScrollRef.current;
    if (!container) return;
    const idx = findExplorerRowIndex(flatRows, pending.path);
    if (idx < 0) return;

    const matchedPath = pending.path;
    pendingLocateRef.current = null;
    const maxScroll = Math.max(0, flatRows.length * EXPLORER_ROW_HEIGHT - container.clientHeight);
    const targetTop = Math.min(
      maxScroll,
      Math.max(
        0,
        idx * EXPLORER_ROW_HEIGHT - Math.floor(container.clientHeight / 2) + Math.floor(EXPLORER_ROW_HEIGHT / 2)
      )
    );
    container.scrollTop = targetTop;
    setScrollTop(targetTop);

    setLocatePulsePath(matchedPath);
    if (locatePulseTimerRef.current !== null) window.clearTimeout(locatePulseTimerRef.current);
    locatePulseTimerRef.current = window.setTimeout(() => {
      setLocatePulsePath((cur) => (cur === matchedPath ? null : cur));
      locatePulseTimerRef.current = null;
    }, 1200);
  }, [flatRows, locateTick]);

  const handleLocateClick = async () => {
    if (!effectiveLocatePath || !onLocateActiveFile) return;
    const normalized = normalizeRelPath(effectiveLocatePath);
    if (!normalized) return;
    const reqId = ++locateReqIdRef.current;
    pendingLocateRef.current = { path: normalized, reqId };
    setTreeFilter("");
    await onLocateActiveFile(normalized);
    if (pendingLocateRef.current?.reqId === reqId) {
      setLocateTick((t) => t + 1);
    }
  };

  const agentEditingNorm = useMemo(
    () => agentEditingPaths.map((p) => normalizeRelPath(p)).filter(Boolean),
    [agentEditingPaths]
  );

  const totalFileCount = useMemo(
    () => (typeof totalFileCountProp === "number" ? totalFileCountProp : countTreeFiles(tree)),
    [totalFileCountProp, tree]
  );
  const hasAnyExpanded = useMemo(
    () => Object.values(expandedDirs).some(Boolean),
    [expandedDirs]
  );

  // Normalized lookup for git status badges + directory dirty dots
  const { statusByPath, dirtyGitDirs } = useMemo(() => {
    const byPath = new Map<string, string>();
    const dirs = new Set<string>();
    if (gitStatusMap) {
      for (const [rawPath, status] of Object.entries(gitStatusMap)) {
        const key = normalizeRelPath(rawPath);
        if (!key || !status) continue;
        byPath.set(key, status);
        let parent = getParentDir(key);
        while (parent) {
          dirs.add(parent);
          parent = getParentDir(parent);
        }
      }
    }
    return { statusByPath: byPath, dirtyGitDirs: dirs };
  }, [gitStatusMap]);

  useEffect(() => {
    if (!inlineAction) return;
    let cancelled = false;
    let raf1 = 0;
    let raf2 = 0;

    const focusInput = () => {
      if (cancelled) return;
      const el = inlineInputRef.current;
      if (!el) return;
      el.focus();
      if (inlineAction.kind === "rename") {
        const dotIdx = !inlineAction.isDir ? inlineAction.currentName.lastIndexOf(".") : -1;
        if (dotIdx > 0) {
          el.setSelectionRange(0, dotIdx);
        } else {
          el.select();
        }
      } else {
        el.select();
      }
    };

    const container = treeScrollRef.current;
    const rowIdx =
      inlineAction.kind === "rename"
        ? findExplorerRowIndex(flatRows, inlineAction.targetPath)
        : findInlineCreateRowIndex(flatRows);

    let scrolled = false;
    if (container && rowIdx >= 0) {
      const rowTop = rowIdx * EXPLORER_ROW_HEIGHT;
      const viewTop = container.scrollTop;
      const viewBottom = viewTop + container.clientHeight;
      if (rowTop < viewTop || rowTop + EXPLORER_ROW_HEIGHT > viewBottom) {
        const nextTop = Math.max(0, rowTop - Math.floor(container.clientHeight / 2));
        container.scrollTop = nextTop;
        setScrollTop(nextTop);
        scrolled = true;
      }
    }

    raf1 = requestAnimationFrame(() => {
      if (scrolled) {
        raf2 = requestAnimationFrame(focusInput);
      } else {
        focusInput();
      }
    });

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [inlineAction]);

  useLayoutEffect(() => {
    if (!contextMenu) {
      setMenuPos(null);
      return;
    }
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    const left = Math.min(
      Math.max(pad, contextMenu.x),
      Math.max(pad, window.innerWidth - rect.width - pad)
    );
    const fitsBelow = contextMenu.y + rect.height + pad <= window.innerHeight;
    const rawTop = fitsBelow ? contextMenu.y : contextMenu.y - rect.height;
    const top = Math.min(
      Math.max(pad, rawTop),
      Math.max(pad, window.innerHeight - rect.height - pad)
    );
    setMenuPos({ left, top });
  }, [contextMenu]);

  useEffect(() => {
    if (!contextMenu) {
      setGitSubmenuPos(null);
      setConfirmGitDiscard(false);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setContextMenu(null);
    };
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      const inMain = Boolean(menuRef.current?.contains(target));
      const inSub = Boolean(gitSubmenuRef.current?.contains(target));
      if (!inMain && !inSub) {
        setContextMenu(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onPointerDown);
    };
  }, [contextMenu]);

  const openGitSubmenuFromEl = (el: HTMLElement) => {
    if (gitSubmenuCloseTimerRef.current !== null) {
      window.clearTimeout(gitSubmenuCloseTimerRef.current);
      gitSubmenuCloseTimerRef.current = null;
    }
    const rect = el.getBoundingClientRect();
    const subW = 210;
    const subH = 230;
    const pad = 8;
    const fitsRight = rect.right + subW + pad <= window.innerWidth;
    const left = fitsRight
      ? rect.right + 2
      : Math.max(pad, rect.left - subW - 2);
    const top = Math.min(
      Math.max(pad, rect.top - 4),
      Math.max(pad, window.innerHeight - subH - pad)
    );
    setGitSubmenuPos({ left, top });
  };

  const scheduleCloseGitSubmenu = () => {
    if (gitSubmenuCloseTimerRef.current !== null) {
      window.clearTimeout(gitSubmenuCloseTimerRef.current);
    }
    gitSubmenuCloseTimerRef.current = window.setTimeout(() => {
      setGitSubmenuPos(null);
      setConfirmGitDiscard(false);
      gitSubmenuCloseTimerRef.current = null;
    }, 140);
  };

  const cancelCloseGitSubmenu = () => {
    if (gitSubmenuCloseTimerRef.current !== null) {
      window.clearTimeout(gitSubmenuCloseTimerRef.current);
      gitSubmenuCloseTimerRef.current = null;
    }
  };

  const handlePasteIntoDir = async (targetDir: string) => {
    if (!clipboardEntry) return;
    const destRel = joinRelativePath(targetDir, clipboardEntry.name);
    setContextMenu(null);
    if (clipboardEntry.mode === "copy") {
      await onCopyEntry?.(clipboardEntry.path, destRel);
    } else {
      if (normalizeRelPath(clipboardEntry.path) === normalizeRelPath(destRel)) {
        setClipboardEntry(null);
        return;
      }
      await onRenamePath(clipboardEntry.path, destRel);
      setClipboardEntry(null);
    }
  };

  const defaultTargetDir = useMemo(() => {
    if (activePath) return getParentDir(activePath);
    return "";
  }, [activePath]);

  const beginCreate = (kind: "create-file" | "create-dir", parentDir: string) => {
    setConfirmDeletePath(null);
    setContextMenu(null);
    const normParent = normalizeRelPath(parentDir);
    if (normParent && !(expandedDirs[normParent] ?? expandedDirs[parentDir])) {
      onToggleDir(normParent, false);
    }
    setInlineAction({ kind, parentDir: normParent });
    setInlineValue("");
  };

  const beginRename = (node: FileTreeNode) => {
    setConfirmDeletePath(null);
    setContextMenu(null);
    setInlineAction({
      kind: "rename",
      targetPath: node.path,
      currentName: node.name,
      parentDir: getParentDir(node.path),
      isDir: node.isDir,
    });
    setInlineValue(node.name);
  };

  const cancelInline = () => {
    setInlineAction(null);
    setInlineValue("");
  };

  const commitInline = async () => {
    if (!inlineAction || inlineBusy) return;
    const trimmed = inlineValue.trim();
    if (!trimmed) {
      cancelInline();
      return;
    }

    setInlineBusy(true);
    try {
      if (inlineAction.kind === "rename") {
        if (trimmed === inlineAction.currentName) {
          cancelInline();
          return;
        }
        const nextRel = joinRelativePath(inlineAction.parentDir, trimmed);
        await onRenamePath(inlineAction.targetPath, nextRel);
      } else if (inlineAction.kind === "create-file") {
        const rel = joinRelativePath(inlineAction.parentDir, trimmed);
        await onCreateFile(rel);
      } else {
        const rel = joinRelativePath(inlineAction.parentDir, trimmed);
        await onCreateDir(rel);
      }
      cancelInline();
    } catch {
      // Parent handler reports error honestly via notify; keep row open for retry/cancel
    } finally {
      setInlineBusy(false);
    }
  };

  const handleConfirmDelete = async (targetPath: string) => {
    if (deleteBusy) return;
    setDeleteBusy(true);
    try {
      await onDeletePath(targetPath);
      setConfirmDeletePath(null);
    } catch {
      // Parent reports error
    } finally {
      setDeleteBusy(false);
    }
  };

  const copyText = (text: string, label: string) => {
    if (onCopyPath) {
      onCopyPath(text, label);
      return;
    }
    void navigator.clipboard?.writeText(text);
  };

  const openContextMenu = (e: React.MouseEvent, node: FileTreeNode | null) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({ node, x: e.clientX, y: e.clientY });
  };

  const renderInlineCreateRow = (depth: number, key: string, createKind: "create-file" | "create-dir") => {
    const isDir = createKind === "create-dir";
    return (
      <div
        key={key}
        className="h-[26px] box-border shrink-0 flex items-center gap-1.5 pr-1.5 rounded-[var(--radius-sm)] border"
        style={{
          marginLeft: `${depth * 14 + 6}px`,
          backgroundColor: "var(--bg-elevated)",
          borderColor: "var(--accent-primary)",
        }}
      >
        {isDir ? (
          <Folder className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0 ml-1" />
        ) : (
          <FilePlus className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0 ml-1" />
        )}
        <input
          ref={inlineInputRef}
          type="text"
          value={inlineValue}
          disabled={inlineBusy}
          onChange={(e) => setInlineValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !isImeComposing(e)) {
              e.preventDefault();
              void commitInline();
            } else if (e.key === "Escape") {
              e.preventDefault();
              cancelInline();
            }
          }}
          onBlur={() => {
            if (!inlineBusy && !inlineValue.trim()) cancelInline();
          }}
          placeholder={isDir ? tr("新文件夹名称...", "New folder name...") : tr("新文件名（如 utils.ts）...", "New file name (e.g. utils.ts)...")}
          className="flex-1 min-w-0 bg-transparent border-0 outline-none font-mono-code text-footnote text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
        />
        <button
          type="button"
          onClick={() => void commitInline()}
          disabled={inlineBusy}
          className="p-0.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] text-[var(--status-ok)] cursor-pointer shrink-0"
          title={tr("确认", "Confirm")}
          aria-label={tr("确认", "Confirm")}
        >
          <Check className="w-3 h-3" />
        </button>
        <button
          type="button"
          onClick={cancelInline}
          className="p-0.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] text-[var(--text-muted)] cursor-pointer shrink-0"
          title={tr("取消", "Cancel")}
          aria-label={tr("取消", "Cancel")}
        >
          <X className="w-3 h-3" />
        </button>
      </div>
    );
  };

  const renderFlatRow = (row: FlatExplorerRow) => {
    if (row.kind === "create") {
      return renderInlineCreateRow(row.depth, row.key, row.createKind);
    }

    const { node, normalizedPath: normalized, depth, isOpen } = row;
    const isSelected = !node.isDir && activePath === node.path;
    const isDirty = !node.isDir && dirtyPaths.has(node.path);
    const isLargeFile = !node.isDir && node.size > 2 * 1024 * 1024;
    const gitStatus = !node.isDir ? statusByPath.get(normalized) : undefined;
    const dirHasGitChange = node.isDir && dirtyGitDirs.has(normalized);
    const isRenaming =
      inlineAction?.kind === "rename" && inlineAction.targetPath === node.path;
    const isConfirmingDelete = confirmDeletePath === node.path;
    const isAgentEditing =
      !node.isDir &&
      agentEditingNorm.length > 0 &&
      agentEditingNorm.some(
        (p) => p === normalized || p.endsWith(`/${normalized}`) || normalized.endsWith(`/${p}`)
      );

    if (isRenaming) {
      return (
        <div
          key={row.key}
          className="h-[26px] box-border shrink-0 flex items-center gap-1.5 pr-1.5 rounded-[var(--radius-sm)] border"
          style={{
            marginLeft: `${depth * 14 + 6}px`,
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--accent-primary)",
          }}
        >
          {node.isDir ? (
            <Folder className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0 ml-1" />
          ) : (
            <span
              className="w-[7px] h-[7px] rounded-full shrink-0 ml-1.5"
              style={{
                backgroundColor: getLanguageDotColor(node.path, node.language),
              }}
            />
          )}
          <input
            ref={inlineInputRef}
            type="text"
            value={inlineValue}
            disabled={inlineBusy}
            onChange={(e) => setInlineValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !isImeComposing(e)) {
                e.preventDefault();
                void commitInline();
              } else if (e.key === "Escape") {
                e.preventDefault();
                cancelInline();
              }
            }}
            className="flex-1 min-w-0 bg-transparent border-0 outline-none font-mono-code text-footnote text-[var(--text-primary)]"
          />
          <button
            type="button"
            onClick={() => void commitInline()}
            disabled={inlineBusy}
            className="p-0.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] text-[var(--status-ok)] cursor-pointer shrink-0"
            title={tr("确认重命名", "Confirm rename")}
          >
            <Check className="w-3 h-3" />
          </button>
          <button
            type="button"
            onClick={cancelInline}
            className="p-0.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] text-[var(--text-muted)] cursor-pointer shrink-0"
            title={tr("取消", "Cancel")}
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      );
    }

    if (isConfirmingDelete) {
      return (
        <div
          key={row.key}
          className="h-[26px] box-border shrink-0 flex items-center justify-between gap-1.5 px-2 rounded-[var(--radius-sm)] border"
          style={{
            marginLeft: `${depth * 14 + 4}px`,
            backgroundColor: "var(--status-err-soft)",
            borderColor: "var(--status-err)",
          }}
        >
          <span
            className="truncate text-caption font-mono-code"
            style={{ color: "var(--status-err)" }}
            title={tr(`确认删除 ${node.path}`, `Confirm delete ${node.path}`)}
          >
            {tr(`删除 ${node.name}？`, `Delete ${node.name}?`)}
          </span>
          <span className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              disabled={deleteBusy}
              onClick={() => void handleConfirmDelete(node.path)}
              className="px-1.5 py-0.5 rounded-[var(--radius-xs)] text-micro font-medium cursor-pointer"
              style={{
                backgroundColor: "var(--status-err)",
                color: "var(--accent-fg)",
              }}
            >
              {deleteBusy ? tr("删除中", "Deleting") : tr("确认", "Confirm")}
            </button>
            <button
              type="button"
              onClick={() => setConfirmDeletePath(null)}
              className="px-1 py-0.5 rounded-[var(--radius-xs)] text-micro cursor-pointer text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              {tr("取消", "Cancel")}
            </button>
          </span>
        </div>
      );
    }

    return (
      <button
        key={row.key}
        type="button"
        data-tree-path={normalized}
        data-git-path={normalized}
        data-git-folder={node.isDir ? "" : undefined}
        data-git-folder-label={node.isDir ? node.name : undefined}
        data-git-selected={isSelected ? "true" : undefined}
        onClick={() => {
          if (node.isDir) {
            onToggleDir(normalized, isOpen);
          } else {
            onOpenFile(node.path);
          }
        }}
        onContextMenu={(e) => openContextMenu(e, node)}
        className="group relative w-full h-[26px] box-border shrink-0 flex items-center justify-between gap-1.5 pr-2 rounded-[var(--radius-sm)] text-left transition-colors cursor-pointer hover:bg-[var(--bg-hover)]"
        style={{
          paddingLeft: `${node.isDir ? gitIndent(depth, 10) + GIT_TREE_BASE : gitFileIndent(depth, 0, 10)}px`,
          backgroundColor:
            isSelected || locatePulsePath === normalized
              ? "var(--bg-selected)"
              : undefined,
          boxShadow:
            locatePulsePath === normalized
              ? "inset 0 0 0 1px var(--accent-primary)"
              : isSelected
                ? "inset 0 0 0 1px var(--border-default)"
                : undefined,
          opacity:
            clipboardEntry?.mode === "cut" && normalizeRelPath(clipboardEntry.path) === normalized
              ? 0.45
              : node.ignored && !isSelected
                ? 0.72
                : 1,
          fontWeight: isSelected ? 600 : undefined,
        }}
        aria-label={
          node.isDir
            ? `${node.path}${node.ignored ? " · gitignored" : ""}`
            : `${node.path} (${formatBytes(node.size)})${gitStatus ? ` · Git ${gitStatus}` : ""}${node.ignored ? " · gitignored" : ""}`
        }
      >
        <GitIndentGuides depth={depth} maxDepth={10} />
        <span className={`flex items-center min-w-0 ${node.isDir ? "" : "gap-1.5"}`}>
          {node.isDir ? (
            <>
              <span className="w-[14px] shrink-0 inline-flex items-center justify-center">
                {isOpen ? (
                  <ChevronDown className="w-3 h-3 text-[var(--text-faint)] group-hover:text-[var(--text-muted)] transition-colors" />
                ) : (
                  <ChevronRight className="w-3 h-3 text-[var(--text-faint)] group-hover:text-[var(--text-muted)] transition-colors" />
                )}
              </span>
              {isOpen ? (
                <FolderOpen
                  className="w-3.5 h-3.5 shrink-0 ml-[2px] mr-[6px]"
                  style={{ color: "var(--folder-icon)" }}
                  fill="currentColor"
                  fillOpacity={0.24}
                  strokeWidth={1.7}
                />
              ) : (
                <Folder
                  className="w-3.5 h-3.5 shrink-0 ml-[2px] mr-[6px]"
                  style={{ color: "var(--folder-icon)" }}
                  fill="currentColor"
                  fillOpacity={0.16}
                  strokeWidth={1.7}
                />
              )}
              <span
                data-git-label=""
                className="truncate font-sans text-caption font-normal leading-none"
                style={{
                  color: node.ignored ? "var(--text-muted)" : "var(--folder-leaf-fg)",
                }}
              >
                {node.name}
              </span>
            </>
          ) : (
            <>
              <FileTypeIcon path={node.path} language={node.language} className="w-3.5 h-3.5 shrink-0" />
              <span
                data-git-label=""
                className="truncate font-mono-code text-footnote leading-none"
                style={{
                  color: isSelected
                    ? "var(--text-primary)"
                    : gitStatus
                      ? buildGitStatusColor(gitStatus)
                      : node.ignored
                        ? "var(--text-muted)"
                        : "var(--text-primary)",
                  fontWeight: isSelected ? 600 : 500,
                }}
              >
                {node.name}
              </span>
            </>
          )}
        </span>

        <span data-git-row-tail="" className="flex items-center gap-1.5 shrink-0">
          {isAgentEditing && (
            <span
              className="w-1.5 h-1.5 rounded-full rw-pulse shrink-0"
              style={{ backgroundColor: "var(--accent-primary)" }}
              title={tr("Agent 正在编辑此文件", "Agent is editing this file")}
            />
          )}
          {node.isDir && dirHasGitChange && (
            <span
              className="w-1.5 h-1.5 rounded-full shrink-0"
              style={{ backgroundColor: "var(--status-warn)" }}
              title={tr("目录内存在 Git 变更", "Folder contains Git changes")}
            />
          )}
          {!node.isDir && isDirty && (
            <span
              className="w-1.5 h-1.5 rounded-full shrink-0"
              style={{ backgroundColor: "var(--accent-primary)" }}
              title={tr("存在未保存修改", "Unsaved changes")}
            />
          )}
          {!node.isDir && gitStatus && (
            <span
              className="font-mono-code text-micro font-semibold shrink-0"
              style={{ color: buildGitStatusColor(gitStatus) }}
              title={tr(`Git 状态：${gitStatus}`, `Git status: ${gitStatus}`)}
            >
              {gitStatus}
            </span>
          )}
          {!node.isDir && isLargeFile ? (
            <span
              className="rw-badge font-mono-code text-micro py-0 px-1"
              style={{
                backgroundColor: "var(--status-warn-soft)",
                color: "var(--status-warn)",
              }}
            >
              {formatBytes(node.size)}
            </span>
          ) : !node.isDir && !gitStatus ? (
            <span className="text-micro font-mono-code tabular-nums text-[var(--text-muted)] opacity-0 group-hover:opacity-100 transition-opacity">
              {formatBytes(node.size)}
            </span>
          ) : null}
        </span>
      </button>
    );
  };

  const menuNode = contextMenu?.node ?? null;
  const menuTargetDir = menuNode
    ? menuNode.isDir
      ? menuNode.path
      : getParentDir(menuNode.path)
    : "";

  return (
    <div
      className="flex-1 w-full flex flex-col min-h-0"
      style={{
        backgroundColor: "var(--bg-panel)",
      }}
      aria-label={tr("项目资源管理器", "Project Explorer")}
    >
      {/* Compact Action Toolbar (project name omitted — already shown in TopHeader) */}
      <div
        className="h-8 px-2 border-b flex items-center justify-between gap-1 shrink-0"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-0.5 shrink-0">
          <ToolbarIconButton
            title={tr("新建文件", "New File")}
            disabled={!isTauri}
            onClick={() => beginCreate("create-file", defaultTargetDir)}
          >
            <FilePlus className="w-3.5 h-3.5" />
          </ToolbarIconButton>
          <ToolbarIconButton
            title={tr("新建文件夹", "New Folder")}
            disabled={!isTauri}
            onClick={() => beginCreate("create-dir", defaultTargetDir)}
          >
            <FolderPlus className="w-3.5 h-3.5" />
          </ToolbarIconButton>
          <ToolbarIconButton
            title={tr("定位当前打开文件", "Locate active file in explorer")}
            disabled={!effectiveLocatePath || !onLocateActiveFile}
            onClick={() => void handleLocateClick()}
          >
            <LocateFixed className="w-3.5 h-3.5" />
          </ToolbarIconButton>
          {hasAnyExpanded ? (
            <ToolbarIconButton title={tr("全部折叠", "Collapse All")} onClick={onCollapseAll}>
              <ChevronsDownUp className="w-3.5 h-3.5" />
            </ToolbarIconButton>
          ) : (
            <ToolbarIconButton
              title={tr("全部展开", "Expand All")}
              disabled={!onExpandAll || tree.length === 0}
              onClick={() => onExpandAll?.()}
            >
              <ChevronsUpDown className="w-3.5 h-3.5" />
            </ToolbarIconButton>
          )}
          <ToolbarIconButton
            title={tr(`在文件中搜索 (${findShortcut})`, `Find in Files (${findShortcut})`)}
            onClick={() => onOpenFindInFiles(null)}
          >
            <Search className="w-3.5 h-3.5" />
          </ToolbarIconButton>
          <ToolbarIconButton
            title={tr(`快速打开 (${quickOpenShortcut})`, `Quick Open (${quickOpenShortcut})`)}
            onClick={onOpenQuickOpen}
          >
            <FileSearch className="w-3.5 h-3.5" />
          </ToolbarIconButton>
          <ToolbarIconButton
            title={tr("刷新工作区索引", "Refresh Explorer")}
            disabled={treeLoading}
            onClick={onRefreshTree}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${treeLoading ? "animate-spin" : ""}`} />
          </ToolbarIconButton>
        </div>

        {totalFileCount > 0 && (
          <span
            className="text-micro font-mono-code tabular-nums text-[var(--text-muted)] truncate pr-0.5"
            title={tr(`共 ${totalFileCount.toLocaleString()} 个文件`, `${totalFileCount.toLocaleString()} files total`)}
          >
            {totalFileCount.toLocaleString()}
          </span>
        )}
      </div>

      {/* Inline Quick Filename Filter */}
      <div
        className="px-2.5 py-2 border-b shrink-0"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={treeFilter}
            onChange={(e) => setTreeFilter(e.target.value)}
            placeholder={tr("过滤文件名...", "Filter files...")}
            className="rw-input w-full pl-7 pr-7 py-1 text-footnote"
            aria-label={tr("快速过滤文件名", "Quick filter files")}
          />
          {treeFilter && (
            <button
              type="button"
              onClick={() => setTreeFilter("")}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              aria-label={tr("清空过滤", "Clear filter")}
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Virtualized Project Tree */}
      <div
        ref={treeScrollRef}
        tabIndex={0}
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden rw-scroll rw-tree-surface p-1.5 outline-none"
        onScroll={() => {
          if (scrollRafRef.current !== null) return;
          scrollRafRef.current = requestAnimationFrame(() => {
            scrollRafRef.current = null;
            const el = treeScrollRef.current;
            if (el) setScrollTop(el.scrollTop);
          });
        }}
        onContextMenu={(e) => openContextMenu(e, null)}
        onKeyDown={(e) => {
          const target = e.target as HTMLElement | null;
          if (target?.tagName?.toLowerCase() === "input") return;
          if (e.key === "F2" && activePath) {
            e.preventDefault();
            const currentName = getFileName(activePath);
            setInlineAction({
              kind: "rename",
              targetPath: activePath,
              currentName,
              parentDir: getParentDir(activePath),
              isDir: false,
            });
            setInlineValue(currentName);
            return;
          }
          if (e.key === "Delete" && activePath) {
            e.preventDefault();
            setConfirmDeletePath(activePath);
            return;
          }
          if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && /^[\w.\-]$/.test(e.key)) {
            const ta = typeAheadRef.current;
            ta.buf = (ta.buf + e.key).toLowerCase();
            if (ta.timer !== null) window.clearTimeout(ta.timer);
            ta.timer = window.setTimeout(() => {
              ta.buf = "";
              ta.timer = null;
            }, 700);
            const findMatch = (nodes: FileTreeNode[]): FileTreeNode | null => {
              for (const n of nodes) {
                if (!n.isDir && n.name.toLowerCase().startsWith(ta.buf)) return n;
                if (n.isDir && n.children) {
                  const found = findMatch(n.children);
                  if (found) return found;
                }
              }
              return null;
            };
            const hit = findMatch(tree);
            if (hit) {
              onOpenFile(hit.path);
              const hitIdx = findExplorerRowIndex(flatRows, hit.path);
              const container = treeScrollRef.current;
              if (hitIdx >= 0 && container) {
                const top = Math.max(0, hitIdx * EXPLORER_ROW_HEIGHT - Math.floor(container.clientHeight / 2));
                container.scrollTop = top;
                setScrollTop(top);
              }
            }
          }
        }}
      >

        {treeLoading && tree.length === 0 ? (
          <div className="py-10 flex flex-col items-center justify-center gap-2 text-footnote text-[var(--text-muted)]">
            <Loader2 className="w-4 h-4 animate-spin text-[var(--accent-primary)]" />
            <span>{tr("正在扫描项目目录...", "Scanning workspace...")}</span>
          </div>
        ) : tree.length === 0 ? (
          <div className="p-3 mt-1">
            <div
              className="rounded-[var(--radius-md)] border p-3.5 space-y-3 text-left"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div className="flex items-center gap-2">
                <div
                  className="w-7 h-7 rounded-[var(--radius-sm)] border flex items-center justify-center shrink-0"
                  style={{
                    backgroundColor: "var(--bg-inset)",
                    borderColor: "var(--border-default)",
                  }}
                >
                  <Terminal className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                </div>
                <div className="text-body-sm font-semibold text-[var(--text-primary)] leading-snug">
                  {isTauri ? tr("目录暂无可索引文件", "No indexable files found") : tr("本地磁盘索引需桌面端运行", "Local indexing requires desktop app")}
                </div>
              </div>

              <p className="m-0 text-footnote text-[var(--text-muted)] leading-relaxed">
                {isTauri
                  ? tr(
                      "当前目录未扫描到文本或源码文件，可以点击下方按钮重新扫描或打开差异对比工作台。",
                      "No text or source files were found in this directory. Rescan below or open the Diff Workbench."
                    )
                  : tr(
                      "当前处于浏览器预览模式，无法直接访问本地文件系统。通过 pnpm tauri dev 启动桌面端后，将自动启用 Rust core-code 毫秒级文件索引。",
                      "Local filesystem access is unavailable in browser preview mode. Launch the desktop app via `pnpm tauri dev` to enable Rust core-code indexing."
                    )}
              </p>

              <div className="flex flex-col gap-1.5 pt-0.5">
                <button
                  type="button"
                  onClick={onOpenDiffPlayground}
                  className="rw-btn rw-btn-primary w-full text-footnote py-1.5"
                >
                  <GitCompareArrows className="w-3.5 h-3.5" />
                  {tr("打开差异对比工作台", "Open Diff Workbench")}
                </button>
                {isTauri && (
                  <button
                    type="button"
                    onClick={onRefreshTree}
                    className="rw-btn w-full text-footnote py-1.5"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    {tr("重新扫描目录", "Rescan Directory")}
                  </button>
                )}
              </div>
            </div>
          </div>
        ) : flatRows.length === 0 ? (
          <div className="py-10 px-3 text-center space-y-2 text-footnote text-[var(--text-muted)]">
            <div>{tr(`未找到匹配「${treeFilter}」的文件`, `No files matching "${treeFilter}"`)}</div>
            <button
              type="button"
              onClick={() => setTreeFilter("")}
              className="rw-btn rw-btn-ghost text-footnote py-1 px-2.5"
            >
              {tr("清空过滤条件", "Clear Filter")}
            </button>
          </div>
        ) : (
          <GitPathSurface>
            <div
              className="w-full min-w-0"
              style={{
                paddingTop: virtualWindow.paddingTop,
                paddingBottom: virtualWindow.paddingBottom + 12,
              }}
            >
              {flatRows.slice(virtualWindow.start, virtualWindow.end).map(renderFlatRow)}
            </div>
          </GitPathSurface>
        )}
      </div>

      {/* Tree Context Menu (portaled to document.body so bottom terminal/panels never clip it) */}
      {contextMenu &&
        typeof document !== "undefined" &&
        createPortal(
        <div
          ref={menuRef}
          className="fixed z-[120] w-[208px] max-h-[calc(100vh-16px)] overflow-y-auto rw-scroll rounded-[var(--radius-md)] border py-1 rw-popover"
          style={{
            left: menuPos?.left ?? contextMenu.x,
            top: menuPos?.top ?? contextMenu.y,
            visibility: menuPos ? "visible" : "hidden",
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-default)",
            boxShadow: "var(--shadow-popover)",
          }}
          role="menu"
          aria-label={tr("文件树操作菜单", "Explorer Context Menu")}
        >
          {menuNode && !menuNode.isDir && (
            <>
              <MenuItem
                label={tr("打开", "Open")}
                onClick={() => {
                  setContextMenu(null);
                  onOpenFile(menuNode.path);
                }}
              />
              <MenuItem
                label={tr("在右侧分栏打开", "Open to the Side")}
                icon={<SplitSquareHorizontal className="w-3.5 h-3.5" />}
                onClick={() => {
                  setContextMenu(null);
                  onOpenFile(menuNode.path, { splitRight: true });
                }}
              />
              <MenuDivider />
            </>
          )}

          <MenuItem
            label={tr("新建文件", "New File")}
            disabled={!isTauri}
            icon={<FilePlus className="w-3.5 h-3.5" />}
            onClick={() => beginCreate("create-file", menuTargetDir)}
          />
          <MenuItem
            label={tr("新建文件夹", "New Folder")}
            disabled={!isTauri}
            icon={<FolderPlus className="w-3.5 h-3.5" />}
            onClick={() => beginCreate("create-dir", menuTargetDir)}
          />
          {(!menuNode || menuNode.isDir) && (
            <>
              <MenuDivider />
              {onExpandAll && (
                <MenuItem
                  label={tr("全部展开", "Expand All")}
                  disabled={tree.length === 0}
                  icon={<ChevronsUpDown className="w-3.5 h-3.5" />}
                  onClick={() => {
                    setContextMenu(null);
                    onExpandAll();
                  }}
                />
              )}
              <MenuItem
                label={tr("全部折叠", "Collapse All")}
                disabled={!hasAnyExpanded}
                icon={<ChevronsDownUp className="w-3.5 h-3.5" />}
                onClick={() => {
                  setContextMenu(null);
                  onCollapseAll();
                }}
              />
            </>
          )}

          {menuNode && (
            <>
              <MenuDivider />
              <MenuItem
                label={tr("复制", "Copy")}
                disabled={!isTauri || !onCopyEntry}
                icon={<Copy className="w-3.5 h-3.5" />}
                onClick={() => {
                  setClipboardEntry({
                    mode: "copy",
                    path: menuNode.path,
                    name: menuNode.name,
                    isDir: menuNode.isDir,
                  });
                  setContextMenu(null);
                  onCopyPath?.(menuNode.name, tr("已复制文件（可右键目标目录粘贴）", "Copied (right-click a folder to paste)"));
                }}
              />
              <MenuItem
                label={tr("剪切", "Cut")}
                disabled={!isTauri}
                icon={<Scissors className="w-3.5 h-3.5" />}
                onClick={() => {
                  setClipboardEntry({
                    mode: "cut",
                    path: menuNode.path,
                    name: menuNode.name,
                    isDir: menuNode.isDir,
                  });
                  setContextMenu(null);
                  onCopyPath?.(menuNode.name, tr("已剪切文件（可右键目标目录粘贴）", "Cut (right-click a folder to paste)"));
                }}
              />
              {clipboardEntry && (
                <MenuItem
                  label={tr(`粘贴「${clipboardEntry.name}」`, `Paste "${clipboardEntry.name}"`)}
                  disabled={!isTauri}
                  icon={<ClipboardPaste className="w-3.5 h-3.5" />}
                  onClick={() => void handlePasteIntoDir(menuTargetDir)}
                />
              )}
              <MenuItem
                label={tr("重命名", "Rename")}
                disabled={!isTauri}
                icon={<Pencil className="w-3.5 h-3.5" />}
                onClick={() => beginRename(menuNode)}
              />
              <MenuItem
                label={tr("删除", "Delete")}
                disabled={!isTauri}
                danger
                icon={<Trash2 className="w-3.5 h-3.5" />}
                onClick={() => {
                  setContextMenu(null);
                  setConfirmDeletePath(menuNode.path);
                }}
              />

              {/* Git Cascading Submenu */}
              {(onGitFileHistory || onGitCompareHead || onGitStageFile) && (
                <>
                  <MenuDivider />
                  <button
                    type="button"
                    role="menuitem"
                    aria-haspopup="menu"
                    aria-expanded={Boolean(gitSubmenuPos)}
                    onMouseEnter={(e) => openGitSubmenuFromEl(e.currentTarget)}
                    onMouseLeave={scheduleCloseGitSubmenu}
                    onClick={(e) => {
                      if (gitSubmenuPos) {
                        setGitSubmenuPos(null);
                      } else {
                        openGitSubmenuFromEl(e.currentTarget);
                      }
                    }}
                    className="w-full px-3 py-1.5 flex items-center justify-between gap-2 text-left text-footnote transition-colors cursor-pointer hover:bg-[var(--bg-hover)]"
                    style={{
                      color: "var(--text-primary)",
                      backgroundColor: gitSubmenuPos ? "var(--bg-hover)" : undefined,
                    }}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <span className="w-3.5 h-3.5 flex items-center justify-center shrink-0 text-[var(--accent-primary)]">
                        <GitBranch className="w-3.5 h-3.5" />
                      </span>
                      <span className="truncate">Git</span>
                    </span>
                    <ChevronRight className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                  </button>
                </>
              )}

              <MenuDivider />
              {onOpenInTerminal && (
                <MenuItem
                  label={tr("在终端中打开", "Open in Terminal")}
                  disabled={!isTauri}
                  title={tr(`在 ${buildAbsolutePath(workspacePath, menuTargetDir)} 中打开集成终端`, `Open integrated terminal in ${buildAbsolutePath(workspacePath, menuTargetDir)}`)}
                  icon={<Terminal className="w-3.5 h-3.5" />}
                  onClick={() => {
                    const absDir = buildAbsolutePath(workspacePath, menuTargetDir);
                    const label = menuTargetDir ? getFileName(menuTargetDir) : workspaceName;
                    setContextMenu(null);
                    onOpenInTerminal(absDir, label);
                  }}
                />
              )}
              <MenuItem
                label={tr("在资源管理器中显示", "Reveal in Explorer")}
                disabled={!isTauri}
                icon={<FolderOpen className="w-3.5 h-3.5" />}
                onClick={() => {
                  const target = menuNode.path;
                  setContextMenu(null);
                  void riffwaveApi.revealInExplorer(workspacePath, target).catch(() => undefined);
                }}
              />
              <MenuItem
                label={menuNode.isDir ? tr("在此目录中搜索", "Find in Folder") : tr("在所在目录中搜索", "Find in Containing Folder")}
                title={
                  menuNode.isDir
                    ? tr(`在 ${menuNode.path} 中搜索`, `Search in ${menuNode.path}`)
                    : tr(`在 ${menuTargetDir || workspaceName} 中搜索`, `Search in ${menuTargetDir || workspaceName}`)
                }
                icon={<Search className="w-3.5 h-3.5" />}
                onClick={() => {
                  setContextMenu(null);
                  onOpenFindInFiles(menuTargetDir || null);
                }}
              />
              <MenuItem
                label={tr("复制相对路径", "Copy Relative Path")}
                icon={<Copy className="w-3.5 h-3.5" />}
                onClick={() => {
                  setContextMenu(null);
                  copyText(menuNode.path, tr("已复制相对路径", "Copied relative path"));
                }}
              />
              <MenuItem
                label={tr("复制绝对路径", "Copy Absolute Path")}
                icon={<Copy className="w-3.5 h-3.5" />}
                onClick={() => {
                  setContextMenu(null);
                  copyText(
                    buildAbsolutePath(workspacePath, menuNode.path),
                    tr("已复制绝对路径", "Copied absolute path")
                  );
                }}
              />
            </>
          )}

          {!menuNode && (
            <>
              {clipboardEntry && (
                <>
                  <MenuDivider />
                  <MenuItem
                    label={tr(`粘贴「${clipboardEntry.name}」`, `Paste "${clipboardEntry.name}"`)}
                    disabled={!isTauri}
                    icon={<ClipboardPaste className="w-3.5 h-3.5" />}
                    onClick={() => void handlePasteIntoDir("")}
                  />
                </>
              )}
              <MenuDivider />
              {onOpenInTerminal && (
                <MenuItem
                  label={tr("在终端中打开", "Open in Terminal")}
                  disabled={!isTauri}
                  icon={<Terminal className="w-3.5 h-3.5" />}
                  onClick={() => {
                    setContextMenu(null);
                    onOpenInTerminal(workspacePath, workspaceName);
                  }}
                />
              )}
              <MenuItem
                label={tr("在资源管理器中显示", "Reveal in Explorer")}
                disabled={!isTauri}
                icon={<FolderOpen className="w-3.5 h-3.5" />}
                onClick={() => {
                  setContextMenu(null);
                  void riffwaveApi.revealInExplorer(workspacePath).catch(() => undefined);
                }}
              />
            </>
          )}

          {menuNode && !menuNode.isDir && (onSetDiffLeft || onCompareWithActive) && (
            <>
              <MenuDivider />
              {onSetDiffLeft && (
                <MenuItem
                  label={tr("设为差异对比左侧", "Select for Compare")}
                  icon={<GitCompareArrows className="w-3.5 h-3.5" />}
                  onClick={() => {
                    setContextMenu(null);
                    onSetDiffLeft(menuNode.path);
                  }}
                />
              )}
              {onCompareWithActive && activePath && activePath !== menuNode.path && (
                <MenuItem
                  label={tr("与当前文件比对", "Compare with Active File")}
                  title={tr(`与 ${activePath} 比对`, `Compare with ${activePath}`)}
                  icon={<GitCompareArrows className="w-3.5 h-3.5" />}
                  onClick={() => {
                    setContextMenu(null);
                    onCompareWithActive(menuNode.path);
                  }}
                />
              )}
            </>
          )}
        </div>,
        document.body
      )}

      {/* Fixed Git Submenu Popover (portaled to document.body so it never clips) */}
      {contextMenu &&
        menuNode &&
        gitSubmenuPos &&
        typeof document !== "undefined" &&
        createPortal(
        <div
          ref={gitSubmenuRef}
          onMouseEnter={cancelCloseGitSubmenu}
          onMouseLeave={scheduleCloseGitSubmenu}
          className="fixed z-[130] w-[212px] rounded-[var(--radius-md)] border py-1 rw-popover"
          style={{
            left: gitSubmenuPos.left,
            top: gitSubmenuPos.top,
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-default)",
            boxShadow: "var(--shadow-popover)",
          }}
          role="menu"
          aria-label={tr("Git 文件操作子菜单", "Git File Actions Submenu")}
        >
          {onGitFileHistory && (
            <MenuItem
              label={menuNode.isDir ? tr("查看目录提交历史", "Folder History") : tr("查看当前文件提交历史", "File History")}
              icon={<History className="w-3.5 h-3.5" />}
              onClick={() => {
                const target = menuNode.path;
                setContextMenu(null);
                onGitFileHistory(target, "history");
              }}
            />
          )}
          {!menuNode.isDir && onGitFileHistory && (
            <MenuItem
              label={tr("逐行追溯 (Git Blame)", "Git Blame")}
              icon={<GitCommitHorizontal className="w-3.5 h-3.5" />}
              onClick={() => {
                const target = menuNode.path;
                setContextMenu(null);
                onGitFileHistory(target, "blame");
              }}
            />
          )}
          {!menuNode.isDir && onGitCompareHead && (
            <MenuItem
              label={tr("与 Git HEAD 对比", "Compare with HEAD")}
              icon={<GitCompareArrows className="w-3.5 h-3.5" />}
              onClick={() => {
                const target = menuNode.path;
                setContextMenu(null);
                onGitCompareHead(target);
              }}
            />
          )}
          {!menuNode.isDir && (onGitStageFile || onGitUnstageFile || onGitDiscardFile) && (
            <>
              <MenuDivider />
              {onGitStageFile && (
                <MenuItem
                  label={tr("暂存修改 (git add)", "Stage Changes (git add)")}
                  disabled={!isTauri}
                  icon={<Plus className="w-3.5 h-3.5" />}
                  onClick={() => {
                    const target = menuNode.path;
                    setContextMenu(null);
                    void onGitStageFile(target);
                  }}
                />
              )}
              {onGitUnstageFile && (
                <MenuItem
                  label={tr("取消暂存 (Unstage)", "Unstage Changes")}
                  disabled={!isTauri}
                  icon={<Undo2 className="w-3.5 h-3.5" />}
                  onClick={() => {
                    const target = menuNode.path;
                    setContextMenu(null);
                    void onGitUnstageFile(target);
                  }}
                />
              )}
              {onGitDiscardFile &&
                (confirmGitDiscard ? (
                  <div className="px-2.5 py-1.5 flex items-center justify-between gap-1.5 text-caption">
                    <span className="text-[var(--status-err)] font-medium">{tr("确认撤销修改？", "Discard changes?")}</span>
                    <span className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          const target = menuNode.path;
                          setContextMenu(null);
                          void onGitDiscardFile(target);
                        }}
                        className="px-1.5 py-0.5 rounded-[var(--radius-xs)] text-micro font-medium cursor-pointer"
                        style={{
                          backgroundColor: "var(--status-err)",
                          color: "var(--accent-fg)",
                        }}
                      >
                        {tr("确定", "Discard")}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmGitDiscard(false)}
                        className="px-1 py-0.5 rounded-[var(--radius-xs)] text-micro text-[var(--text-muted)] hover:bg-[var(--bg-hover)] cursor-pointer"
                      >
                        {tr("取消", "Cancel")}
                      </button>
                    </span>
                  </div>
                ) : (
                  <MenuItem
                    label={tr("撤销未暂存修改", "Discard Changes")}
                    disabled={!isTauri}
                    danger
                    icon={<RotateCcw className="w-3.5 h-3.5" />}
                    onClick={() => setConfirmGitDiscard(true)}
                  />
                ))}
            </>
          )}
        </div>,
        document.body
      )}
    </div>
  );
}

function ToolbarIconButton({
  title,
  disabled,
  onClick,
  children,
}: {
  title: string;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={title}
      className="rw-btn rw-btn-ghost p-1 shrink-0"
    >
      {children}
    </button>
  );
}

function MenuDivider() {
  return (
    <div
      className="my-1 border-t"
      style={{ borderColor: "var(--border-subtle)" }}
    />
  );
}

function MenuItem({
  label,
  title,
  icon,
  disabled,
  danger,
  onClick,
}: {
  label: string;
  title?: string;
  icon?: React.ReactNode;
  disabled?: boolean;
  danger?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      title={title}
      onClick={onClick}
      className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-footnote transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed hover:bg-[var(--bg-hover)]"
      style={{ color: danger ? "var(--status-err)" : "var(--text-primary)" }}
    >
      <span
        className="w-3.5 h-3.5 flex items-center justify-center shrink-0"
        style={{ color: danger ? "var(--status-err)" : "var(--text-muted)" }}
      >
        {icon}
      </span>
      <span className="truncate">{label}</span>
    </button>
  );
}
