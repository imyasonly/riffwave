import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Columns2,
  Download,
  Edit3,
  Eye,
  EyeOff,
  FileCode2,
  FilePlus2,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderSync,
  HardDrive,
  Maximize2,
  Minimize2,
  RefreshCw,
  ScrollText,
  Search,
  Shield,
  Star,
  Terminal,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { formatBytes } from "@/lib/syntax";
import type { FileTreeNode, HostProfileDto, SftpEntry, SftpTransferItem } from "@/types/riffwave";
import { WebPreviewNoticeCard } from "./OpsEmptyStates";

interface SftpViewProps {
  host: HostProfileDto;
  isTauri: boolean;
  hasWorkspace: boolean;
  workspacePath: string;
  localFiles: FileTreeNode[];
  onOpenWorkspace: () => void;
  onRefreshLocal: () => void;
  remotePath: string;
  terminalCwd: string | null;
  remoteFiles: SftpEntry[];
  loadingRemote: boolean;
  busyPath: string | null;
  transfers: SftpTransferItem[];
  onCancelTransfer: (transferId: string) => void;
  onNavigateRemote: (nextPath: string) => void;
  onRefreshRemote: () => void;
  onToggleBookmark: (path: string) => Promise<void>;
  onMkdirRemote: (folderName: string) => Promise<void>;
  onTouchRemote: (fileName: string) => Promise<void>;
  onRenameRemote: (oldPath: string, newName: string) => Promise<void>;
  onDeleteRemote: (entry: SftpEntry) => Promise<void>;
  onOpenChmod: (entry: SftpEntry) => void;
  onOpenEditRemote: (entry: SftpEntry) => void;
  onUploadFile: (file: FileTreeNode) => Promise<void>;
  onDownloadEntry: (entry: SftpEntry) => Promise<void>;
  onTailRemoteFile?: (remoteFilePath: string) => void;
  onGoToDeploy: () => void;
  // Docked SFTP panel props
  docked?: boolean;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  maximized?: boolean;
  onToggleMaximized?: () => void;
  followTerminalCwd?: boolean;
  onToggleFollowTerminalCwd?: () => void;
  onSyncSftpToTerminal?: (remotePath: string) => void;
}

function normalizeRemotePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "/") return "/";
  const prefixed = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return prefixed.replace(/\/+/g, "/").replace(/\/$/, "") || "/";
}

function parentRemotePath(current: string): string {
  const norm = normalizeRemotePath(current);
  if (norm === "/") return "/";
  const parts = norm.split("/").filter(Boolean);
  parts.pop();
  return parts.length === 0 ? "/" : `/${parts.join("/")}`;
}

function filterTree(nodes: FileTreeNode[], query: string): FileTreeNode[] {
  if (!query) return nodes;
  const q = query.toLowerCase();
  const result: FileTreeNode[] = [];
  for (const node of nodes) {
    if (node.isDir) {
      const matchedChildren = filterTree(node.children ?? [], query);
      if (node.name.toLowerCase().includes(q) || matchedChildren.length > 0) {
        result.push({ ...node, children: matchedChildren });
      }
    } else if (node.name.toLowerCase().includes(q) || node.path.toLowerCase().includes(q)) {
      result.push(node);
    }
  }
  return result;
}

function LocalTreeRow({
  node,
  depth,
  expanded,
  forceExpand,
  busyPath,
  onToggleDir,
  onUpload,
}: {
  node: FileTreeNode;
  depth: number;
  expanded: Record<string, boolean>;
  forceExpand: boolean;
  busyPath: string | null;
  onToggleDir: (path: string) => void;
  onUpload: (file: FileTreeNode) => void;
}) {
  const isOpen = forceExpand || Boolean(expanded[node.path]);
  const isBusy = busyPath === node.path;

  return (
    <>
      <div
        className="group rounded-[var(--radius-sm)] px-2 py-1.5 flex items-center justify-between gap-2 hover:bg-[var(--bg-hover)] transition-colors"
        style={{ paddingLeft: `${8 + depth * 14}px` }}
      >
        {node.isDir ? (
          <button type="button" onClick={() => onToggleDir(node.path)} className="flex items-center gap-1.5 min-w-0 flex-1 text-left cursor-pointer">
            {isOpen ? <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" /> : <ChevronRight className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />}
            <Folder className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
            <span className="font-mono-code text-footnote text-[var(--text-primary)] truncate">{node.name}</span>
          </button>
        ) : (
          <>
            <div className="flex items-center gap-1.5 min-w-0 flex-1 pl-[18px]">
              <FileCode2 className="w-3.5 h-3.5 text-[var(--accent-cyan)] shrink-0" />
              <span className="font-mono-code text-footnote text-[var(--text-secondary)] truncate">{node.name}</span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <span className="font-mono-code tabular-nums text-caption text-[var(--text-muted)]">{formatBytes(node.size)}</span>
              <button type="button" disabled={isBusy} onClick={() => onUpload(node)} className="rw-btn py-0.5 px-2 text-caption" title={`上传 ${node.name}`}>
                <Upload className="w-3 h-3" />
                {isBusy ? "上传中" : "上传"}
              </button>
            </div>
          </>
        )}
      </div>
      {node.isDir && isOpen && node.children?.map((child) => (
        <LocalTreeRow key={child.path} node={child} depth={depth + 1} expanded={expanded} forceExpand={forceExpand} busyPath={busyPath} onToggleDir={onToggleDir} onUpload={onUpload} />
      ))}
    </>
  );
}

export function SftpView({
  host,
  isTauri,
  hasWorkspace,
  workspacePath,
  localFiles,
  onOpenWorkspace,
  onRefreshLocal,
  remotePath,
  terminalCwd,
  remoteFiles,
  loadingRemote,
  busyPath,
  transfers,
  onCancelTransfer,
  onNavigateRemote,
  onRefreshRemote,
  onToggleBookmark,
  onMkdirRemote,
  onTouchRemote,
  onRenameRemote,
  onDeleteRemote,
  onOpenChmod,
  onOpenEditRemote,
  onUploadFile,
  onDownloadEntry,
  onTailRemoteFile,
  onGoToDeploy,
  docked = false,
  collapsed = false,
  onToggleCollapsed,
  maximized = false,
  onToggleMaximized,
  followTerminalCwd = true,
  onToggleFollowTerminalCwd,
  onSyncSftpToTerminal,
}: SftpViewProps) {
  const [localFilter, setLocalFilter] = useState("");
  const [remoteFilter, setRemoteFilter] = useState("");
  const [dualPane, setDualPane] = useState(!docked);
  const [bookmarksOpen, setBookmarksOpen] = useState(false);
  const bookmarksRef = useRef<HTMLDivElement>(null);
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [showHidden, setShowHidden] = useState(true);

  const [editingPath, setEditingPath] = useState(false);
  const [pathDraft, setPathDraft] = useState(remotePath);
  const [createMode, setCreateMode] = useState<null | "dir" | "file">(null);
  const [createName, setCreateName] = useState("");
  const [submittingCreate, setSubmittingCreate] = useState(false);

  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmDeletePath, setConfirmDeletePath] = useState<string | null>(null);

  const [sortBy, setSortBy] = useState<{ key: "name" | "size" | "mtime"; dir: "asc" | "desc" }>({
    key: "name",
    dir: "asc",
  });

  useEffect(() => {
    setEditingPath(false);
    setCreateMode(null);
    setRenamingPath(null);
    setConfirmDeletePath(null);
    setPathDraft(remotePath);
  }, [host.id, remotePath]);

  useEffect(() => {
    if (!bookmarksOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (bookmarksRef.current && !bookmarksRef.current.contains(e.target as Node)) {
        setBookmarksOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setBookmarksOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [bookmarksOpen]);

  const workspaceLabel = useMemo(() => {
    const parts = workspacePath.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || workspacePath;
  }, [workspacePath]);

  const visibleLocalFiles = useMemo(() => filterTree(localFiles, localFilter.trim()), [localFiles, localFilter]);
  const normalizedRemote = normalizeRemotePath(remotePath);
  const isBookmarked = Boolean(host.sftpBookmarks?.includes(normalizedRemote));

  const breadcrumbs = useMemo(() => {
    if (normalizedRemote === "/") return [];
    const parts = normalizedRemote.split("/").filter(Boolean);
    return parts.map((seg, idx) => ({ label: seg, path: `/${parts.slice(0, idx + 1).join("/")}` }));
  }, [normalizedRemote]);

  const hiddenCount = useMemo(
    () => remoteFiles.filter((e) => e.name.startsWith(".")).length,
    [remoteFiles]
  );

  const sortedRemoteEntries = useMemo(() => {
    const rq = remoteFilter.trim().toLowerCase();
    const filtered = remoteFiles.filter((e) => {
      if (!showHidden && e.name.startsWith(".")) return false;
      if (rq && !e.name.toLowerCase().includes(rq)) return false;
      return true;
    });
    const factor = sortBy.dir === "asc" ? 1 : -1;
    return [...filtered].sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      if (sortBy.key === "size") return factor * (a.size - b.size);
      if (sortBy.key === "mtime") return factor * a.modifiedAt.localeCompare(b.modifiedAt);
      return factor * a.name.localeCompare(b.name);
    });
  }, [remoteFiles, remoteFilter, showHidden, sortBy]);

  const toggleSort = (key: "name" | "size" | "mtime") => {
    setSortBy((prev) => (prev.key === key ? { key, dir: prev.dir === "asc" ? "desc" : "asc" } : { key, dir: "asc" }));
  };

  const handleSubmitPath = (e: React.FormEvent) => {
    e.preventDefault();
    setEditingPath(false);
    onNavigateRemote(normalizeRemotePath(pathDraft));
  };

  const handleSubmitCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = createName.trim().replace(/^\/+|\/+$/g, "");
    if (!clean) return;
    setSubmittingCreate(true);
    try {
      if (createMode === "dir") await onMkdirRemote(clean);
      else if (createMode === "file") await onTouchRemote(clean);
      setCreateName("");
      setCreateMode(null);
    } finally {
      setSubmittingCreate(false);
    }
  };

  const handleSubmitRename = async (entry: SftpEntry) => {
    const clean = renameDraft.trim();
    if (!clean || clean === entry.name) {
      setRenamingPath(null);
      return;
    }
    await onRenameRemote(entry.path, clean);
    setRenamingPath(null);
  };

  const visibleTransfers = transfers.filter((t) => t.hostId === host.id).slice(0, 5);
  const runningTransfersCount = visibleTransfers.filter((t) => t.status === "running").length;

  const remoteToolbar = (
    <div
      className={`${docked ? "h-9 px-2.5" : "px-3 py-2"} border-b flex items-center justify-between gap-2 shrink-0`}
      style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
    >
      <div className="flex items-center gap-1 min-w-0 flex-1">
        {docked && (
          <button
            type="button"
            onClick={onToggleCollapsed}
            className="inline-flex items-center gap-1.5 px-1.5 py-0.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] text-caption font-semibold text-[var(--text-primary)] cursor-pointer shrink-0"
            title={collapsed ? "展开 SFTP 文件管理面板" : "收起 SFTP 文件管理面板"}
          >
            <Folder className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
            <span>文件管理</span>
            {runningTransfersCount > 0 && (
              <span
                className="px-1.5 rounded-full text-micro font-mono-code tabular-nums"
                style={{ backgroundColor: "var(--accent-primary-soft)", color: "var(--accent-primary)" }}
              >
                {runningTransfersCount}
              </span>
            )}
          </button>
        )}

        <button
          type="button"
          disabled={normalizedRemote === "/"}
          onClick={() => onNavigateRemote(parentRemotePath(normalizedRemote))}
          className="rw-btn rw-btn-ghost p-1 shrink-0"
          title="返回上级目录"
          aria-label="返回上级目录"
        >
          <ArrowUp className="w-3.5 h-3.5" />
        </button>

        {editingPath ? (
          <form onSubmit={handleSubmitPath} className="flex items-center gap-1 flex-1 min-w-0 max-w-[360px]">
            <input
              type="text"
              autoFocus
              value={pathDraft}
              onChange={(e) => setPathDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") setEditingPath(false);
              }}
              className="rw-input flex-1 py-0.5 px-2 font-mono-code text-caption min-w-0"
            />
            <button type="submit" className="rw-btn rw-btn-ghost p-1 text-[var(--status-ok)]" aria-label="跳转">
              <Check className="w-3.5 h-3.5" />
            </button>
            <button type="button" onClick={() => setEditingPath(false)} className="rw-btn rw-btn-ghost p-1" aria-label="取消">
              <X className="w-3.5 h-3.5" />
            </button>
          </form>
        ) : (
          <div
            className="flex items-center gap-0.5 min-w-0 flex-1 overflow-x-auto rw-scroll-x font-mono-code text-caption px-1.5 py-0.5 rounded-[var(--radius-sm)] border"
            style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
            onDoubleClick={() => {
              setPathDraft(normalizedRemote);
              setEditingPath(true);
            }}
          >
            <button type="button" onClick={() => onNavigateRemote("/")} className="px-1 py-0 rounded hover:bg-[var(--bg-hover)] text-[var(--accent-cyan)] cursor-pointer shrink-0">/</button>
            {breadcrumbs.map((seg, idx) => (
              <span key={seg.path} className="inline-flex items-center gap-0.5 shrink-0">
                {idx > 0 && <span className="text-[var(--text-muted)]">/</span>}
                <button
                  type="button"
                  onClick={() => onNavigateRemote(seg.path)}
                  className="px-1 py-0 rounded hover:bg-[var(--bg-hover)] cursor-pointer"
                  style={{
                    color: idx === breadcrumbs.length - 1 ? "var(--text-primary)" : "var(--text-secondary)",
                    fontWeight: idx === breadcrumbs.length - 1 ? 600 : 400,
                  }}
                >
                  {seg.label}
                </button>
              </span>
            ))}
          </div>
        )}

        {docked && !collapsed && (
          <div className="relative hidden md:block shrink-0">
            <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={remoteFilter}
              onChange={(e) => setRemoteFilter(e.target.value)}
              placeholder="筛选文件名..."
              className="rw-input py-0.5 pl-6 pr-2 w-[128px] text-caption"
            />
          </div>
        )}
      </div>

      <div className="flex items-center gap-0.5 shrink-0">
        {docked && onToggleFollowTerminalCwd ? (
          <>
            {onSyncSftpToTerminal && (
              <button
                type="button"
                onClick={() => onSyncSftpToTerminal(normalizedRemote)}
                className="rw-btn rw-btn-ghost p-1 shrink-0"
                title={`让终端立即进入 ${normalizedRemote}`}
                aria-label="终端进入当前目录"
              >
                <Terminal className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
              </button>
            )}
            <button
              type="button"
              onClick={onToggleFollowTerminalCwd}
              className="rw-btn py-0.5 px-2 text-caption"
              style={
                followTerminalCwd
                  ? {
                      backgroundColor: "var(--bg-selected)",
                      borderColor: "var(--border-default)",
                      color: "var(--accent-cyan)",
                      fontWeight: 600,
                    }
                  : {
                      backgroundColor: "transparent",
                      borderColor: "transparent",
                      color: "var(--text-muted)",
                    }
              }
              title={
                followTerminalCwd
                  ? "已开启双向跟随：终端 cd 与文件目录切换自动同步（vim/运行中命令自动跳过）"
                  : "已关闭双向跟随：点击开启，终端与文件目录自动同步"
              }
            >
              <FolderSync className="w-3.5 h-3.5" />
              <span className="hidden xl:inline">跟随目录</span>
            </button>
          </>
        ) : (
          terminalCwd &&
          terminalCwd !== normalizedRemote && (
            <button
              type="button"
              onClick={() => onNavigateRemote(terminalCwd)}
              className="rw-btn rw-btn-ghost p-1 text-[var(--accent-cyan)]"
              title={`同步终端当前目录：${terminalCwd}`}
              aria-label="同步终端目录"
            >
              <FolderSync className="w-3.5 h-3.5" />
            </button>
          )
        )}

        {/* Bookmarks & Recent Popover (replaces extra horizontal strip in docked mode) */}
        <div ref={bookmarksRef} className="relative">
          <button
            type="button"
            onClick={() => {
              if (docked) setBookmarksOpen((v) => !v);
              else void onToggleBookmark(normalizedRemote);
            }}
            className="rw-btn rw-btn-ghost p-1"
            title={docked ? "书签与最近目录" : isBookmarked ? "取消收藏此目录" : "收藏此目录"}
            aria-label={docked ? "书签与最近目录" : "收藏目录"}
          >
            <Star
              className="w-3.5 h-3.5"
              style={{
                color: isBookmarked ? "var(--status-warn)" : "var(--text-muted)",
                fill: isBookmarked ? "var(--status-warn)" : "none",
              }}
            />
          </button>

          {docked && bookmarksOpen && (
            <div
              className="absolute right-0 bottom-full mb-1.5 z-30 w-[260px] rounded-[var(--radius-md)] border overflow-hidden rw-popover-right"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-default)",
                boxShadow: "var(--shadow-popover)",
              }}
            >
              <div className="p-1.5 border-b" style={{ borderColor: "var(--border-subtle)" }}>
                <button
                  type="button"
                  onClick={() => void onToggleBookmark(normalizedRemote)}
                  className="w-full rw-btn py-1 px-2 text-caption justify-center"
                >
                  <Star
                    className="w-3 h-3"
                    style={{
                      color: isBookmarked ? "var(--status-warn)" : "var(--text-muted)",
                      fill: isBookmarked ? "var(--status-warn)" : "none",
                    }}
                  />
                  {isBookmarked ? "取消收藏当前目录" : "收藏当前目录"}
                </button>
              </div>
              <div className="max-h-[200px] overflow-y-auto rw-scroll p-1.5 space-y-1">
                {(host.sftpBookmarks?.length ?? 0) > 0 && (
                  <div className="space-y-0.5">
                    <div className="px-1.5 text-micro font-semibold text-[var(--text-muted)]">已收藏</div>
                    {host.sftpBookmarks!.map((bm) => (
                      <button
                        key={`pop-bm-${bm}`}
                        type="button"
                        onClick={() => {
                          onNavigateRemote(bm);
                          setBookmarksOpen(false);
                        }}
                        className="w-full text-left px-2 py-1 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-1.5 font-mono-code text-caption text-[var(--text-primary)] cursor-pointer truncate"
                      >
                        <Star className="w-2.5 h-2.5 shrink-0" style={{ color: "var(--status-warn)", fill: "var(--status-warn)" }} />
                        <span className="truncate">{bm}</span>
                      </button>
                    ))}
                  </div>
                )}
                {(host.sftpRecentPaths?.length ?? 0) > 0 && (
                  <div className="space-y-0.5">
                    <div className="px-1.5 text-micro font-semibold text-[var(--text-muted)]">最近访问</div>
                    {host.sftpRecentPaths!
                      .filter((r) => !host.sftpBookmarks?.includes(r))
                      .slice(0, 6)
                      .map((rp) => (
                        <button
                          key={`pop-rec-${rp}`}
                          type="button"
                          onClick={() => {
                            onNavigateRemote(rp);
                            setBookmarksOpen(false);
                          }}
                          className="w-full text-left px-2 py-1 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] font-mono-code text-caption text-[var(--text-secondary)] cursor-pointer truncate"
                        >
                          {rp}
                        </button>
                      ))}
                  </div>
                )}
                {(host.sftpBookmarks?.length ?? 0) === 0 && (host.sftpRecentPaths?.length ?? 0) === 0 && (
                  <div className="py-4 text-center text-caption text-[var(--text-muted)]">暂无书签或历史目录</div>
                )}
              </div>
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={() => {
            setPathDraft(normalizedRemote);
            setEditingPath(true);
          }}
          className="rw-btn rw-btn-ghost p-1"
          title="手动输入路径"
          aria-label="手动输入路径"
        >
          <Edit3 className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={() => setShowHidden((v) => !v)}
          className="rw-btn relative py-0.5 px-1.5 gap-1"
          style={
            showHidden
              ? {
                  backgroundColor: "var(--bg-selected)",
                  borderColor: "var(--border-default)",
                  color: "var(--text-primary)",
                }
              : {
                  backgroundColor: "transparent",
                  borderColor: "transparent",
                  color: "var(--text-muted)",
                }
          }
          title={
            showHidden
              ? hiddenCount > 0
                ? `显示隐藏文件（以 . 开头，当前目录 ${hiddenCount} 个），点击隐藏`
                : "显示隐藏文件（以 . 开头，当前目录暂无隐藏文件），点击隐藏"
              : hiddenCount > 0
                ? `已隐藏 ${hiddenCount} 个以 . 开头的隐藏文件，点击显示`
                : "已隐藏以 . 开头的隐藏文件（当前目录暂无隐藏文件），点击显示"
          }
          aria-label="切换显示隐藏文件"
          aria-pressed={showHidden}
        >
          {showHidden ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
          {!showHidden && hiddenCount > 0 && (
            <span className="text-micro font-mono-code tabular-nums leading-none">
              {hiddenCount}
            </span>
          )}
        </button>
        <button
          type="button"
          onClick={() => {
            if (collapsed && onToggleCollapsed) onToggleCollapsed();
            setCreateMode((m) => (m === "file" ? null : "file"));
            setCreateName("");
          }}
          className="rw-btn rw-btn-ghost p-1"
          title="新建空文件"
          aria-label="新建空文件"
        >
          <FilePlus2 className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={() => {
            if (collapsed && onToggleCollapsed) onToggleCollapsed();
            setCreateMode((m) => (m === "dir" ? null : "dir"));
            setCreateName("");
          }}
          className="rw-btn rw-btn-ghost p-1"
          title="新建目录"
          aria-label="新建目录"
        >
          <FolderPlus className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          disabled={loadingRemote}
          onClick={onRefreshRemote}
          className="rw-btn rw-btn-ghost p-1"
          title="刷新目录"
          aria-label="刷新远程目录"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loadingRemote ? "animate-spin" : ""}`} />
        </button>

        {docked && !dualPane && (
          <button
            type="button"
            onClick={() => {
              if (collapsed && onToggleCollapsed) onToggleCollapsed();
              setDualPane(true);
              if (!hasWorkspace) onOpenWorkspace();
            }}
            className="rw-btn rw-btn-primary py-0.5 px-2 text-caption ml-1 shrink-0"
            title="打开本地工作区双栏上传"
          >
            <Upload className="w-3 h-3" />
            <span>上传</span>
          </button>
        )}

        {docked && (
          <>
            <button
              type="button"
              onClick={() => {
                if (collapsed && onToggleCollapsed) onToggleCollapsed();
                setDualPane((v) => !v);
              }}
              className="rw-btn py-0.5 px-2 text-caption ml-0.5 shrink-0"
              style={
                dualPane
                  ? {
                      backgroundColor: "var(--bg-selected)",
                      borderColor: "var(--border-default)",
                      color: "var(--accent-primary)",
                    }
                  : undefined
              }
              title={dualPane ? "切换为单栏远程文件列表" : "切换为本地+远程双栏模式"}
            >
              <Columns2 className="w-3 h-3" />
              <span>双栏</span>
            </button>

            {onToggleMaximized && (
              <button
                type="button"
                onClick={onToggleMaximized}
                className="rw-btn rw-btn-ghost p-1"
                title={maximized ? "还原面板高度" : "放大文件管理面板"}
                aria-label={maximized ? "还原面板高度" : "放大文件管理面板"}
              >
                {maximized ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
              </button>
            )}
            {onToggleCollapsed && (
              <button
                type="button"
                onClick={onToggleCollapsed}
                className="rw-btn rw-btn-ghost p-1"
                title={collapsed ? "展开文件管理面板" : "收起文件管理面板"}
                aria-label={collapsed ? "展开文件管理面板" : "收起文件管理面板"}
              >
                {collapsed ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );

  const localPane = (
    <div
      className="flex flex-col min-h-0 min-w-0 border-b lg:border-b-0 lg:border-r"
      style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
    >
      <div
        className="px-3 py-1.5 border-b flex items-center justify-between gap-2 shrink-0"
        style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <HardDrive className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
          <span className="text-caption font-semibold text-[var(--text-primary)] whitespace-nowrap">本地工作区</span>
          {hasWorkspace && (
            <span className="font-mono-code text-caption text-[var(--text-muted)] truncate" title={workspacePath}>
              {workspaceLabel}
            </span>
          )}
        </div>
        {hasWorkspace && (
          <div className="flex items-center gap-1.5 shrink-0">
            <div className="relative">
              <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={localFilter}
                onChange={(e) => setLocalFilter(e.target.value)}
                placeholder="筛选文件..."
                className="rw-input py-0.5 pl-6 pr-2 w-[124px] text-caption"
              />
            </div>
            <button type="button" onClick={onRefreshLocal} className="rw-btn rw-btn-ghost p-1" title="刷新本地文件树" aria-label="刷新本地文件树">
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>

      {!hasWorkspace ? (
        <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-5 flex items-center justify-center">
          <div className="w-full max-w-[340px] rounded-[var(--radius-md)] border p-4 text-center space-y-3" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}>
            <FolderOpen className="w-5 h-5 mx-auto text-[var(--accent-primary)]" />
            <div className="space-y-1">
              <h3 className="text-body-sm font-semibold text-[var(--text-primary)] m-0">尚未打开本地工作区</h3>
              <p className="text-footnote text-[var(--text-muted)] m-0">打开本地项目目录后即可双向传输文件。</p>
            </div>
            <button type="button" onClick={onOpenWorkspace} className="rw-btn rw-btn-primary text-footnote">打开本地工作区</button>
          </div>
        </div>
      ) : (
        <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-2 space-y-0.5">
          {visibleLocalFiles.map((node) => (
            <LocalTreeRow
              key={node.path}
              node={node}
              depth={0}
              expanded={expandedDirs}
              forceExpand={localFilter.trim().length > 0}
              busyPath={busyPath}
              onToggleDir={(p) => setExpandedDirs((prev) => ({ ...prev, [p]: !prev[p] }))}
              onUpload={(f) => void onUploadFile(f)}
            />
          ))}
        </div>
      )}
    </div>
  );

  const remoteBody = (
    <>
      {!docked && ((host.sftpBookmarks?.length ?? 0) > 0 || (host.sftpRecentPaths?.length ?? 0) > 0) && (
        <div className="px-3 py-1 border-b flex items-center gap-1.5 overflow-x-auto rw-scroll-x shrink-0" style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}>
          {host.sftpBookmarks?.map((bm) => (
            <button key={`bm-${bm}`} type="button" onClick={() => onNavigateRemote(bm)} className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-micro font-mono-code shrink-0 cursor-pointer hover:bg-[var(--bg-hover)]" style={{ backgroundColor: "var(--bg-elevated)", color: "var(--text-primary)", border: "1px solid var(--border-subtle)" }}>
              <Star className="w-2.5 h-2.5" style={{ color: "var(--status-warn)", fill: "var(--status-warn)" }} />
              {bm}
            </button>
          ))}
          {host.sftpRecentPaths?.filter((r) => !host.sftpBookmarks?.includes(r)).slice(0, 4).map((rp) => (
            <button key={`rec-${rp}`} type="button" onClick={() => onNavigateRemote(rp)} className="px-1.5 py-0.5 rounded text-micro font-mono-code text-[var(--text-muted)] hover:text-[var(--text-primary)] shrink-0 cursor-pointer hover:bg-[var(--bg-hover)]">
              {rp}
            </button>
          ))}
        </div>
      )}

      {/* Inline Create Form */}
      {createMode && (
        <form onSubmit={(e) => void handleSubmitCreate(e)} className="px-3 py-2 border-b flex items-center gap-2 shrink-0" style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}>
          <input type="text" autoFocus value={createName} onChange={(e) => setCreateName(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") setCreateMode(null); }} placeholder={createMode === "dir" ? "新文件夹名称..." : "新文件名（如 .env）..."} className="rw-input flex-1 py-1 text-footnote font-mono-code" />
          <button type="submit" disabled={submittingCreate || !createName.trim()} className="rw-btn rw-btn-primary py-1 px-2.5 text-footnote">{submittingCreate ? "创建中" : "创建"}</button>
          <button type="button" onClick={() => setCreateMode(null)} className="rw-btn rw-btn-ghost py-1 px-2 text-footnote">取消</button>
        </form>
      )}

      {/* Remote Entries Table */}
      <div className="flex-1 min-h-0 overflow-auto rw-scroll">
        {sortedRemoteEntries.length === 0 ? (
          !isTauri ? (
            <div className="p-3">
              <WebPreviewNoticeCard compact featureTitle="纯 Rust russh-sftp 文件管理" featureDescription="支持目录书签、在线编辑、权限修改、进度条与取消传输，需在 Tauri 桌面端运行。" hostLabel={`${host.username}@${host.host}:${host.port}`} onGoToDeploy={onGoToDeploy} />
            </div>
          ) : (
            <div className="py-10 text-center text-footnote text-[var(--text-muted)]">
              {loadingRemote ? "正在读取远程目录..." : remoteFilter.trim() ? "当前筛选无匹配文件" : "目录为空或尚未连接"}
            </div>
          )
        ) : (
          <table className="w-full border-collapse text-left font-mono-code text-caption">
            <caption className="sr-only">远程目录内容</caption>
            <thead>
              <tr className="border-b text-[var(--text-muted)] sticky top-0 z-10" style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}>
                <th scope="col" aria-sort={sortBy.key === "name" ? (sortBy.dir === "asc" ? "ascending" : "descending") : undefined} className="py-1.5 px-3">
                  <button type="button" onClick={() => toggleSort("name")} className="cursor-pointer font-medium hover:text-[var(--text-primary)]">名称</button>
                </th>
                <th scope="col" className="py-1.5 px-2 font-medium hidden xl:table-cell">权限</th>
                <th scope="col" aria-sort={sortBy.key === "size" ? (sortBy.dir === "asc" ? "ascending" : "descending") : undefined} className="py-1.5 px-2 text-right">
                  <button type="button" onClick={() => toggleSort("size")} className="cursor-pointer font-medium hover:text-[var(--text-primary)]">大小</button>
                </th>
                <th scope="col" aria-sort={sortBy.key === "mtime" ? (sortBy.dir === "asc" ? "ascending" : "descending") : undefined} className="py-1.5 px-2 hidden md:table-cell">
                  <button type="button" onClick={() => toggleSort("mtime")} className="cursor-pointer font-medium hover:text-[var(--text-primary)]">修改时间</button>
                </th>
                <th scope="col" className="py-1.5 px-2 text-right font-medium">操作</th>
              </tr>
            </thead>
            <tbody>
              {sortedRemoteEntries.map((entry) => {
                const isBusy = busyPath === entry.path;
                const isRenaming = renamingPath === entry.path;
                const isConfirmDel = confirmDeletePath === entry.path;

                return (
                  <tr key={entry.path} className="group border-b last:border-b-0 hover:bg-[var(--bg-hover)]" style={{ borderColor: "var(--border-subtle)" }}>
                    <td className="py-1.5 px-3 max-w-[260px]">
                      {isRenaming ? (
                        <form onSubmit={(e) => { e.preventDefault(); void handleSubmitRename(entry); }} className="flex items-center gap-1">
                          <input type="text" autoFocus value={renameDraft} onChange={(e) => setRenameDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") setRenamingPath(null); }} className="rw-input py-0.5 px-1.5 text-caption flex-1 min-w-0" />
                          <button type="submit" className="text-[var(--status-ok)] cursor-pointer"><Check className="w-3 h-3" /></button>
                        </form>
                      ) : entry.isDir ? (
                        <button type="button" onClick={() => onNavigateRemote(entry.path)} className="flex items-center gap-1.5 text-[var(--text-primary)] font-medium truncate cursor-pointer">
                          <Folder className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
                          <span className="truncate">{entry.name}</span>
                        </button>
                      ) : (
                        <button type="button" onClick={() => onOpenEditRemote(entry)} className="flex items-center gap-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)] truncate cursor-pointer" title="点击在线编辑文本文件">
                          <FileCode2 className="w-3.5 h-3.5 text-[var(--accent-cyan)] shrink-0" />
                          <span className="truncate">{entry.name}</span>
                        </button>
                      )}
                    </td>
                    <td className="py-1.5 px-2 text-[var(--text-muted)] whitespace-nowrap hidden xl:table-cell">{entry.permissions}</td>
                    <td className="py-1.5 px-2 text-right tabular-nums text-[var(--text-muted)] whitespace-nowrap">{entry.isDir ? "—" : formatBytes(entry.size)}</td>
                    <td className="py-1.5 px-2 tabular-nums text-[var(--text-muted)] whitespace-nowrap hidden md:table-cell">{entry.modifiedAt}</td>
                    <td className="py-1.5 px-2 text-right whitespace-nowrap font-sans">
                      {isConfirmDel ? (
                        <div className="inline-flex items-center gap-1">
                          <button type="button" onClick={() => { setConfirmDeletePath(null); void onDeleteRemote(entry); }} className="rw-btn rw-btn-danger py-0.5 px-1.5 text-micro">删除</button>
                          <button type="button" onClick={() => setConfirmDeletePath(null)} className="rw-btn rw-btn-ghost py-0.5 px-1 text-micro">取消</button>
                        </div>
                      ) : (
                        <div className="inline-flex items-center gap-0.5">
                          {!entry.isDir && onTailRemoteFile && (
                            <button
                              type="button"
                              onClick={() => onTailRemoteFile(entry.path)}
                              className="rw-btn rw-btn-ghost p-1"
                              title="在日志中心实时查看 (Tail)"
                              aria-label={`查看日志 ${entry.name}`}
                            >
                              <ScrollText className="w-3 h-3 text-[var(--accent-cyan)]" />
                            </button>
                          )}
                          {!entry.isDir && (
                            <button type="button" disabled={isBusy || !hasWorkspace} onClick={() => void onDownloadEntry(entry)} className="rw-btn rw-btn-ghost p-1" title="下载至本地工作区" aria-label={`下载 ${entry.name}`}>
                              <Download className="w-3 h-3" />
                            </button>
                          )}
                          <button type="button" onClick={() => onOpenChmod(entry)} className="rw-btn rw-btn-ghost p-1" title="修改权限" aria-label="修改权限">
                            <Shield className="w-3 h-3" />
                          </button>
                          <button type="button" onClick={() => { setRenamingPath(entry.path); setRenameDraft(entry.name); }} className="rw-btn rw-btn-ghost p-1" title="重命名" aria-label="重命名">
                            <Edit3 className="w-3 h-3" />
                          </button>
                          <button type="button" onClick={() => setConfirmDeletePath(entry.path)} className="rw-btn rw-btn-ghost p-1 hover:text-[var(--status-err)]" title="删除" aria-label="删除">
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </>
  );

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden" style={{ backgroundColor: "var(--bg-panel)" }}>
      {docked ? (
        <>
          {remoteToolbar}
          {!collapsed && (
            dualPane ? (
              <div className="flex-1 grid grid-cols-1 lg:grid-cols-2 min-h-0 overflow-hidden">
                {localPane}
                <div className="flex flex-col min-h-0 min-w-0" style={{ backgroundColor: "var(--bg-panel)" }}>
                  {remoteBody}
                </div>
              </div>
            ) : (
              <div className="flex-1 flex flex-col min-h-0 min-w-0 overflow-hidden">
                {remoteBody}
              </div>
            )
          )}
        </>
      ) : (
        <div className="flex-1 grid grid-cols-1 lg:grid-cols-2 min-h-0 overflow-hidden">
          {localPane}
          <div className="flex flex-col min-h-0 min-w-0" style={{ backgroundColor: "var(--bg-panel)" }}>
            {remoteToolbar}
            {remoteBody}
          </div>
        </div>
      )}

      {/* Live SFTP Transfer Queue Strip */}
      {visibleTransfers.length > 0 && (!collapsed || runningTransfersCount > 0) && (
        <div className="border-t px-3 py-2 space-y-1.5 shrink-0" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}>
          {visibleTransfers.map((tx) => {
            const pct = tx.totalBytes > 0 ? Math.min(100, Math.round((tx.bytesDone / tx.totalBytes) * 100)) : tx.status === "done" ? 100 : 0;
            return (
              <div key={tx.transferId} className="flex items-center gap-3 text-caption font-mono-code">
                <span className="shrink-0 font-sans font-medium" style={{ color: tx.direction === "upload" ? "var(--accent-primary)" : "var(--accent-cyan)" }}>
                  {tx.direction === "upload" ? "上传" : "下载"}
                </span>
                <span className="truncate max-w-[180px] text-[var(--text-primary)]">{tx.name}</span>
                <div className="flex-1 h-1.5 rounded-full overflow-hidden" style={{ backgroundColor: "var(--bg-hover)" }}>
                  <div className="h-full rounded-full" style={{ width: `${pct}%`, backgroundColor: tx.status === "failed" || tx.status === "cancelled" ? "var(--status-err)" : tx.status === "done" ? "var(--status-ok)" : "var(--accent-primary)", transition: "width 120ms linear" }} />
                </div>
                <span className="tabular-nums text-[var(--text-muted)] shrink-0">
                  {tx.status === "running" ? `${pct}% · ${formatBytes(tx.speedBps)}/s` : tx.status === "done" ? "完成" : tx.status === "cancelled" ? "已取消" : "失败"}
                </span>
                {tx.status === "running" && (
                  <button type="button" onClick={() => onCancelTransfer(tx.transferId)} className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-micro font-sans text-[var(--status-err)]">
                    取消
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
