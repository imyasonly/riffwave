import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  FilePlus,
  FileSearch,
  Folder,
  FolderOpen,
  FolderPlus,
  GitCompareArrows,
  Loader2,
  LocateFixed,
  Pencil,
  RefreshCw,
  Search,
  SplitSquareHorizontal,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { useKeymap } from "@/context/KeymapContext";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/keyboard";
import { formatBytes } from "@/lib/syntax";
import type { FileTreeNode } from "@/types/riffwave";
import { FileTypeIcon } from "./fileIcons";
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
  onDeletePath: (relativePath: string) => Promise<void> | void;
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
  return path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

export function ExplorerSidebar({
  workspaceName,
  workspacePath,
  isTauri,
  tree,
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
  onDeletePath,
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
  const [locatePulsePath, setLocatePulsePath] = useState<string | null>(null);
  const [locateTick, setLocateTick] = useState(0);
  const typeAheadRef = useRef<{ buf: string; timer: number | null }>({ buf: "", timer: null });

  const treeScrollRef = useRef<HTMLDivElement>(null);
  const pendingLocateRef = useRef<{ path: string; reqId: number } | null>(null);
  const locateReqIdRef = useRef(0);
  const locatePulseTimerRef = useRef<number | null>(null);
  const inlineInputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const effectiveLocatePath = locateTargetPath ?? activePath;

  useEffect(() => {
    return () => {
      if (locatePulseTimerRef.current !== null) window.clearTimeout(locatePulseTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const pending = pendingLocateRef.current;
    if (!pending) return;
    const container = treeScrollRef.current;
    if (!container) return;
    const nodes = container.querySelectorAll<HTMLElement>("[data-tree-path]");
    let targetEl: HTMLElement | null = null;
    for (const el of nodes) {
      if (el.dataset.treePath === pending.path) {
        targetEl = el;
        break;
      }
    }
    if (!targetEl) return;

    const matchedPath = pending.path;
    pendingLocateRef.current = null;
    setLocatePulsePath(matchedPath);
    if (locatePulseTimerRef.current !== null) window.clearTimeout(locatePulseTimerRef.current);
    locatePulseTimerRef.current = window.setTimeout(() => {
      setLocatePulsePath((cur) => (cur === matchedPath ? null : cur));
      locatePulseTimerRef.current = null;
    }, 1200);

    const elToScroll = targetEl;
    const rafId = requestAnimationFrame(() => {
      elToScroll.scrollIntoView({ block: "center", behavior: "smooth" });
    });
    const timerId = window.setTimeout(() => {
      elToScroll.scrollIntoView({ block: "center", behavior: "smooth" });
    }, 220);

    return () => {
      cancelAnimationFrame(rafId);
      window.clearTimeout(timerId);
    };
  }, [tree, expandedDirs, treeFilter, locateTick]);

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

  const filteredTree = useMemo(
    () => filterFileTree(tree, treeFilter),
    [tree, treeFilter]
  );

  const totalFileCount = useMemo(() => countTreeFiles(tree), [tree]);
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
    requestAnimationFrame(() => {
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
    });
  }, [inlineAction]);

  useEffect(() => {
    if (!contextMenu) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setContextMenu(null);
    };
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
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
    const menuWidth = 212;
    const menuHeight = node ? 340 : 140;
    const x = Math.min(e.clientX, Math.max(8, window.innerWidth - menuWidth - 8));
    const y = Math.min(e.clientY, Math.max(8, window.innerHeight - menuHeight - 8));
    setContextMenu({ node, x, y });
  };

  const renderInlineCreateRow = (depth: number) => {
    if (!inlineAction || inlineAction.kind === "rename") return null;
    const isDir = inlineAction.kind === "create-dir";
    return (
      <div
        className="flex items-center gap-1.5 py-[3px] pr-1.5 rounded-[var(--radius-sm)] border"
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
          placeholder={isDir ? "新文件夹名称..." : "新文件名（如 utils.ts）..."}
          className="flex-1 min-w-0 bg-transparent border-0 outline-none font-mono-code text-footnote text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
        />
        <button
          type="button"
          onClick={() => void commitInline()}
          disabled={inlineBusy}
          className="p-0.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] text-[var(--status-ok)] cursor-pointer shrink-0"
          title="确认"
          aria-label="确认"
        >
          <Check className="w-3 h-3" />
        </button>
        <button
          type="button"
          onClick={cancelInline}
          className="p-0.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] text-[var(--text-muted)] cursor-pointer shrink-0"
          title="取消"
          aria-label="取消"
        >
          <X className="w-3 h-3" />
        </button>
      </div>
    );
  };

  const renderTreeNodes = (nodes: FileTreeNode[], depth = 0) => {
    const filtering = treeFilter.trim().length > 0;

    return nodes.map((node) => {
      const normalized = normalizeRelPath(node.path);
      const isOpen = filtering
        ? true
        : Boolean(expandedDirs[normalized] ?? expandedDirs[node.path]);
      const isSelected = !node.isDir && activePath === node.path;
      const isDirty = !node.isDir && dirtyPaths.has(node.path);
      const isLargeFile = !node.isDir && node.size > 2 * 1024 * 1024;
      const gitStatus = !node.isDir ? statusByPath.get(normalized) : undefined;
      const dirHasGitChange = node.isDir && dirtyGitDirs.has(normalized);
      const isRenaming =
        inlineAction?.kind === "rename" && inlineAction.targetPath === node.path;
      const isConfirmingDelete = confirmDeletePath === node.path;
      const showCreateInside =
        node.isDir &&
        inlineAction &&
        inlineAction.kind !== "rename" &&
        normalizeRelPath(inlineAction.parentDir) === normalized;

      return (
        <div key={node.path}>
          {isRenaming ? (
            <div
              className="flex items-center gap-1.5 py-[3px] pr-1.5 rounded-[var(--radius-sm)] border"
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
                title="确认重命名"
              >
                <Check className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={cancelInline}
                className="p-0.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] text-[var(--text-muted)] cursor-pointer shrink-0"
                title="取消"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          ) : isConfirmingDelete ? (
            <div
              className="flex items-center justify-between gap-1.5 py-[4px] px-2 rounded-[var(--radius-sm)] border"
              style={{
                marginLeft: `${depth * 14 + 4}px`,
                backgroundColor: "var(--status-err-soft)",
                borderColor: "var(--status-err)",
              }}
            >
              <span
                className="truncate text-caption font-mono-code"
                style={{ color: "var(--status-err)" }}
                title={`确认删除 ${node.path}`}
              >
                删除 {node.name}？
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
                  {deleteBusy ? "删除中" : "确认"}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDeletePath(null)}
                  className="px-1 py-0.5 rounded-[var(--radius-xs)] text-micro cursor-pointer text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                >
                  取消
                </button>
              </span>
            </div>
          ) : (
            <button
              type="button"
              data-tree-path={normalized}
              onClick={() => {
                if (node.isDir) {
                  onToggleDir(normalized, isOpen);
                } else {
                  onOpenFile(node.path);
                }
              }}
              onContextMenu={(e) => openContextMenu(e, node)}
              className="group w-full flex items-center justify-between gap-1.5 py-[4px] pr-2 rounded-[var(--radius-sm)] border text-left transition-colors cursor-pointer hover:bg-[var(--bg-hover)]"
              style={{
                paddingLeft: `${depth * 12 + 8}px`,
                backgroundColor:
                  isSelected || locatePulsePath === normalized
                    ? "var(--bg-selected)"
                    : "transparent",
                borderColor: isSelected ? "var(--border-default)" : "transparent",
                boxShadow:
                  locatePulsePath === normalized
                    ? "inset 0 0 0 1px var(--accent-primary)"
                    : undefined,
                color: isSelected
                  ? "var(--text-primary)"
                  : gitStatus
                    ? buildGitStatusColor(gitStatus)
                    : node.ignored
                      ? "var(--text-muted)"
                      : "var(--text-secondary)",
                opacity: node.ignored && !isSelected ? 0.72 : 1,
                fontWeight: isSelected ? 500 : 400,
              }}
              title={
                node.isDir
                  ? `${node.path}${node.ignored ? " · gitignored" : ""}`
                  : `${node.path} (${formatBytes(node.size)})${gitStatus ? ` · Git ${gitStatus}` : ""}${node.ignored ? " · gitignored" : ""}`
              }
            >
              <span className="flex items-center gap-1.5 min-w-0">
                {node.isDir ? (
                  <>
                    {isOpen ? (
                      <ChevronDown className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                    ) : (
                      <ChevronRight className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                    )}
                    {isOpen ? (
                      <FolderOpen className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
                    ) : (
                      <Folder className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                    )}
                  </>
                ) : (
                  <FileTypeIcon path={node.path} language={node.language} className="w-3.5 h-3.5 shrink-0" />
                )}
                <span className="truncate font-mono-code text-footnote leading-[1.35]">
                  {node.name}
                </span>
              </span>

              <span className="flex items-center gap-1.5 shrink-0">
                {!node.isDir &&
                  agentEditingPaths.some(
                    (p) => p === normalized || p.endsWith(`/${normalized}`) || normalized.endsWith(`/${p}`)
                  ) && (
                    <span
                      className="w-1.5 h-1.5 rounded-full rw-pulse shrink-0"
                      style={{ backgroundColor: "var(--accent-primary)" }}
                      title="Agent 正在编辑此文件"
                    />
                  )}
                {node.isDir && dirHasGitChange && (
                  <span
                    className="w-1.5 h-1.5 rounded-full shrink-0"
                    style={{ backgroundColor: "var(--status-warn)" }}
                    title="目录内存在 Git 变更"
                  />
                )}
                {!node.isDir && isDirty && (
                  <span
                    className="w-1.5 h-1.5 rounded-full shrink-0"
                    style={{ backgroundColor: "var(--accent-primary)" }}
                    title="存在未保存修改"
                  />
                )}
                {!node.isDir && gitStatus && (
                  <span
                    className="font-mono-code text-micro font-semibold shrink-0"
                    style={{ color: buildGitStatusColor(gitStatus) }}
                    title={`Git 状态：${gitStatus}`}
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
          )}

          {node.isDir && (
            <div className="rw-tree-children" data-open={isOpen || showCreateInside ? "true" : "false"}>
              <div className="rw-tree-children-inner">
                {(isOpen || showCreateInside) && (
                  <div className="mt-0.5 space-y-0.5">
                    {showCreateInside && renderInlineCreateRow(depth + 1)}
                    {node.children && node.children.length > 0 && renderTreeNodes(node.children, depth + 1)}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      );
    });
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
      aria-label="项目资源管理器"
    >
      {/* Unified IDEA/Winc Header Toolbar */}
      <div
        className="h-10 px-2.5 border-b flex items-center justify-between gap-1.5 shrink-0"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <div
          className="flex items-center gap-1.5 min-w-0"
          title={workspacePath || workspaceName}
        >
          <span
            className="w-5 h-5 rounded-[var(--radius-xs)] border flex items-center justify-center text-micro font-semibold shrink-0"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-default)",
              color: "var(--accent-primary)",
            }}
          >
            {(workspaceName || "P").slice(0, 1).toUpperCase()}
          </span>
          <span className="text-body-sm font-semibold text-[var(--text-primary)] truncate">
            {workspaceName}
          </span>
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          <ToolbarIconButton
            title="新建文件"
            disabled={!isTauri}
            onClick={() => beginCreate("create-file", defaultTargetDir)}
          >
            <FilePlus className="w-3.5 h-3.5" />
          </ToolbarIconButton>
          <ToolbarIconButton
            title="新建文件夹"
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
            <ToolbarIconButton title="全部折叠" onClick={onCollapseAll}>
              <ChevronsDownUp className="w-3.5 h-3.5" />
            </ToolbarIconButton>
          ) : (
            <ToolbarIconButton
              title="全部展开"
              disabled={!onExpandAll || tree.length === 0}
              onClick={() => onExpandAll?.()}
            >
              <ChevronsUpDown className="w-3.5 h-3.5" />
            </ToolbarIconButton>
          )}
          <ToolbarIconButton
            title={`在文件中搜索 (${findShortcut})`}
            onClick={() => onOpenFindInFiles(null)}
          >
            <Search className="w-3.5 h-3.5" />
          </ToolbarIconButton>
          <ToolbarIconButton
            title={`快速打开 (${quickOpenShortcut})`}
            onClick={onOpenQuickOpen}
          >
            <FileSearch className="w-3.5 h-3.5" />
          </ToolbarIconButton>
          <ToolbarIconButton
            title="刷新工作区索引"
            disabled={treeLoading}
            onClick={onRefreshTree}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${treeLoading ? "animate-spin" : ""}`} />
          </ToolbarIconButton>
        </div>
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
            placeholder="过滤文件名..."
            className="rw-input w-full pl-7 pr-7 py-1 text-footnote"
            aria-label="快速过滤文件名"
          />
          {treeFilter && (
            <button
              type="button"
              onClick={() => setTreeFilter("")}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              aria-label="清空过滤"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Project Tree */}
      <div
        ref={treeScrollRef}
        tabIndex={0}
        className="flex-1 min-h-0 overflow-auto rw-scroll p-1.5 space-y-0.5 outline-none"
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
            if (hit) onOpenFile(hit.path);
          }
        }}
      >
        {inlineAction &&
          inlineAction.kind !== "rename" &&
          normalizeRelPath(inlineAction.parentDir) === "" &&
          renderInlineCreateRow(0)}

        {treeLoading && tree.length === 0 ? (
          <div className="py-10 flex flex-col items-center justify-center gap-2 text-footnote text-[var(--text-muted)]">
            <Loader2 className="w-4 h-4 animate-spin text-[var(--accent-primary)]" />
            <span>正在扫描项目目录...</span>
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
                  {isTauri ? "目录暂无可索引文件" : "本地磁盘索引需桌面端运行"}
                </div>
              </div>

              <p className="m-0 text-footnote text-[var(--text-muted)] leading-relaxed">
                {isTauri
                  ? "当前目录未扫描到文本或源码文件，可以点击下方按钮重新扫描或打开差异对比工作台。"
                  : "当前处于浏览器预览模式，无法直接访问本地文件系统。通过 pnpm tauri dev 启动桌面端后，将自动启用 Rust core-code 毫秒级文件索引。"}
              </p>

              <div className="flex flex-col gap-1.5 pt-0.5">
                <button
                  type="button"
                  onClick={onOpenDiffPlayground}
                  className="rw-btn rw-btn-primary w-full text-footnote py-1.5"
                >
                  <GitCompareArrows className="w-3.5 h-3.5" />
                  打开差异对比工作台
                </button>
                {isTauri && (
                  <button
                    type="button"
                    onClick={onRefreshTree}
                    className="rw-btn w-full text-footnote py-1.5"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    重新扫描目录
                  </button>
                )}
              </div>
            </div>
          </div>
        ) : filteredTree.length === 0 ? (
          <div className="py-10 px-3 text-center space-y-2 text-footnote text-[var(--text-muted)]">
            <div>未找到匹配「{treeFilter}」的文件</div>
            <button
              type="button"
              onClick={() => setTreeFilter("")}
              className="rw-btn rw-btn-ghost text-footnote py-1 px-2.5"
            >
              清空过滤条件
            </button>
          </div>
        ) : (
          <div className="min-w-full w-max space-y-0.5">
            {renderTreeNodes(filteredTree)}
          </div>
        )}
      </div>

      {/* Compact Footer Sub-bar: File Count, .gitignore Toggle, Find in Files Launcher */}
      <div
        className="border-t p-2 space-y-1.5 shrink-0"
        style={{
          backgroundColor: "var(--bg-inset)",
          borderColor: "var(--border-subtle)",
        }}
      >
        <button
          type="button"
          onClick={() => onOpenFindInFiles(null)}
          className="w-full px-2.5 py-1.5 rounded-[var(--radius-sm)] border flex items-center justify-between gap-2 text-footnote cursor-pointer transition-colors hover:bg-[var(--bg-hover)]"
          style={{
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-default)",
            color: "var(--text-secondary)",
          }}
        >
          <span className="flex items-center gap-1.5 truncate">
            <Search className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
            <span className="truncate">在文件中搜索…</span>
          </span>
          {findShortcut && (
            <kbd
              className="text-micro font-mono-code px-1.5 py-0.5 rounded-[var(--radius-xs)] shrink-0"
              style={{
                backgroundColor: "var(--bg-inset)",
                color: "var(--text-muted)",
              }}
            >
              {findShortcut}
            </kbd>
          )}
        </button>

        <div className="flex items-center justify-between gap-2 px-0.5 text-caption text-[var(--text-muted)]">
          <span className="truncate font-mono-code tabular-nums">
            {totalFileCount.toLocaleString()} 个文件
          </span>
        </div>
      </div>

      {/* Tree Context Menu */}
      {contextMenu && (
        <div
          ref={menuRef}
          className="fixed z-50 w-[208px] rounded-[var(--radius-md)] border py-1 rw-popover"
          style={{
            left: contextMenu.x,
            top: contextMenu.y,
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-default)",
            boxShadow: "var(--shadow-popover)",
          }}
          role="menu"
          aria-label="文件树操作菜单"
        >
          {menuNode && !menuNode.isDir && (
            <>
              <MenuItem
                label="打开"
                onClick={() => {
                  setContextMenu(null);
                  onOpenFile(menuNode.path);
                }}
              />
              <MenuItem
                label="在右侧分栏打开"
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
            label="新建文件"
            disabled={!isTauri}
            icon={<FilePlus className="w-3.5 h-3.5" />}
            onClick={() => beginCreate("create-file", menuTargetDir)}
          />
          <MenuItem
            label="新建文件夹"
            disabled={!isTauri}
            icon={<FolderPlus className="w-3.5 h-3.5" />}
            onClick={() => beginCreate("create-dir", menuTargetDir)}
          />
          {(!menuNode || menuNode.isDir) && (
            <>
              <MenuDivider />
              {onExpandAll && (
                <MenuItem
                  label="全部展开"
                  disabled={tree.length === 0}
                  icon={<ChevronsUpDown className="w-3.5 h-3.5" />}
                  onClick={() => {
                    setContextMenu(null);
                    onExpandAll();
                  }}
                />
              )}
              <MenuItem
                label="全部折叠"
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
                label="重命名"
                disabled={!isTauri}
                icon={<Pencil className="w-3.5 h-3.5" />}
                onClick={() => beginRename(menuNode)}
              />
              <MenuItem
                label="删除"
                disabled={!isTauri}
                danger
                icon={<Trash2 className="w-3.5 h-3.5" />}
                onClick={() => {
                  setContextMenu(null);
                  setConfirmDeletePath(menuNode.path);
                }}
              />
              <MenuDivider />
              <MenuItem
                label="复制相对路径"
                icon={<Copy className="w-3.5 h-3.5" />}
                onClick={() => {
                  setContextMenu(null);
                  copyText(menuNode.path, "已复制相对路径");
                }}
              />
              <MenuItem
                label="复制绝对路径"
                icon={<Copy className="w-3.5 h-3.5" />}
                onClick={() => {
                  setContextMenu(null);
                  copyText(
                    buildAbsolutePath(workspacePath, menuNode.path),
                    "已复制绝对路径"
                  );
                }}
              />
              <MenuItem
                label={
                  menuNode.isDir
                    ? "在此目录中搜索"
                    : `在 ${getFileName(menuTargetDir || workspaceName)} 中搜索`
                }
                icon={<Search className="w-3.5 h-3.5" />}
                onClick={() => {
                  setContextMenu(null);
                  onOpenFindInFiles(menuTargetDir || null);
                }}
              />
            </>
          )}

          {menuNode && !menuNode.isDir && (onSetDiffLeft || onCompareWithActive) && (
            <>
              <MenuDivider />
              {onSetDiffLeft && (
                <MenuItem
                  label="设为差异对比左侧"
                  icon={<GitCompareArrows className="w-3.5 h-3.5" />}
                  onClick={() => {
                    setContextMenu(null);
                    onSetDiffLeft(menuNode.path);
                  }}
                />
              )}
              {onCompareWithActive && activePath && activePath !== menuNode.path && (
                <MenuItem
                  label={`与 ${getFileName(activePath)} 比对`}
                  icon={<GitCompareArrows className="w-3.5 h-3.5" />}
                  onClick={() => {
                    setContextMenu(null);
                    onCompareWithActive(menuNode.path);
                  }}
                />
              )}
            </>
          )}
        </div>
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
  icon,
  disabled,
  danger,
  onClick,
}: {
  label: string;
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
