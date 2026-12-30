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
import { useI18n } from "@/lib/i18n";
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
  const { tr } = useI18n();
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
              <button type="button" disabled={isBusy} onClick={() => onUpload(node)} className="rw-btn py-0.5 px-2 text-caption" title={tr(`上传 ${node.name}`, `Upload ${node.name}`)}>
                <Upload className="w-3 h-3" />
                {isBusy ? tr("上传中", "Uploading") : tr("上传", "Upload")}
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
  const { tr } = useI18n();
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
    if (clean === "." || clean === ".." || clean.includes("/") || clean.includes("\\")) {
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
            title={collapsed ? tr("展开 SFTP 文件管理面板", "Expand SFTP file manager") : tr("收起 SFTP 文件管理面板", "Collapse SFTP file manager")}
          >
            <Folder className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
            <span>{tr("文件管理", "Files")}</span>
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
          title={tr("返回上级目录", "Parent directory")}
          aria-label={tr("返回上级目录", "Parent directory")}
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
            <button type="submit" className="rw-btn rw-btn-ghost p-1 text-[var(--status-ok)]" aria-label={tr("跳转", "Go")}>
              <Check className="w-3.5 h-3.5" />
            </button>
            <button type="button" onClick={() => setEditingPath(false)} className="rw-btn rw-btn-ghost p-1" aria-label={tr("取消", "Cancel")}>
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
              placeholder={tr("筛选文件名...", "Filter files...")}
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
                title={tr(`让终端立即进入 ${normalizedRemote}`, `cd terminal to ${normalizedRemote}`)}
                aria-label={tr("终端进入当前目录", "cd terminal here")}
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
                  ? tr(
                      "已开启双向跟随：终端 cd 与文件目录切换自动同步（vim/运行中命令自动跳过）",
                      "Directory sync enabled: terminal cd & SFTP stay in sync (skipped in vim/running commands)"
                    )
                  : tr(
                      "已关闭双向跟随：点击开启，终端与文件目录自动同步",
                      "Directory sync disabled: click to sync terminal and SFTP paths"
                    )
              }
            >
              <FolderSync className="w-3.5 h-3.5" />
              <span className="hidden xl:inline">{tr("跟随目录", "Sync CWD")}</span>
            </button>
          </>
        ) : (
          terminalCwd &&
          terminalCwd !== normalizedRemote && (
            <button
              type="button"
              onClick={() => onNavigateRemote(terminalCwd)}
              className="rw-btn rw-btn-ghost p-1 text-[var(--accent-cyan)]"
              title={tr(`同步终端当前目录：${terminalCwd}`, `Sync to terminal CWD: ${terminalCwd}`)}
              aria-label={tr("同步终端目录", "Sync terminal CWD")}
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
            title={
              docked
                ? tr("书签与最近目录", "Bookmarks & recent")
                : isBookmarked
                  ? tr("取消收藏此目录", "Remove bookmark")
                  : tr("收藏此目录", "Bookmark directory")
            }
            aria-label={docked ? tr("书签与最近目录", "Bookmarks & recent") : tr("收藏目录", "Bookmark directory")}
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
                  {isBookmarked ? tr("取消收藏当前目录", "Remove Bookmark") : tr("收藏当前目录", "Bookmark Current Path")}
                </button>
              </div>
              <div className="max-h-[200px] overflow-y-auto rw-scroll p-1.5 space-y-1">
                {(host.sftpBookmarks?.length ?? 0) > 0 && (
                  <div className="space-y-0.5">
                    <div className="px-1.5 text-micro font-semibold text-[var(--text-muted)]">
                      {tr("已收藏", "Bookmarked")}
                    </div>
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
                    <div className="px-1.5 text-micro font-semibold text-[var(--text-muted)]">
                      {tr("最近访问", "Recent")}
                    </div>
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
                  <div className="py-4 text-center text-caption text-[var(--text-muted)]">
                    {tr("暂无书签或历史目录", "No bookmarks or recent paths")}
                  </div>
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
          title={tr("手动输入路径", "Enter path")}
          aria-label={tr("手动输入路径", "Enter path")}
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
                ? tr(
                    `显示隐藏文件（以 . 开头，当前目录 ${hiddenCount} 个），点击隐藏`,
                    `Showing dotfiles (${hiddenCount} here); click to hide`
                  )
                : tr(
                    "显示隐藏文件（以 . 开头，当前目录暂无隐藏文件），点击隐藏",
                    "Showing dotfiles (none here); click to hide"
                  )
              : hiddenCount > 0
                ? tr(
                    `已隐藏 ${hiddenCount} 个以 . 开头的隐藏文件，点击显示`,
                    `Hiding ${hiddenCount} dotfiles; click to show`
                  )
                : tr(
                    "已隐藏以 . 开头的隐藏文件（当前目录暂无隐藏文件），点击显示",
                    "Hiding dotfiles (none here); click to show"
                  )
          }
          aria-label={tr("切换显示隐藏文件", "Toggle hidden files")}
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
          title={tr("新建空文件", "New file")}
          aria-label={tr("新建空文件", "New file")}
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
          title={tr("新建目录", "New folder")}
          aria-label={tr("新建目录", "New folder")}
        >
          <FolderPlus className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          disabled={loadingRemote}
          onClick={onRefreshRemote}
          className="rw-btn rw-btn-ghost p-1"
          title={tr("刷新目录", "Refresh")}
          aria-label={tr("刷新远程目录", "Refresh remote directory")}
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
            title={tr("打开本地工作区双栏上传", "Open dual-pane upload")}
          >
            <Upload className="w-3 h-3" />
            <span>{tr("上传", "Upload")}</span>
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
              title={
                dualPane
                  ? tr("切换为单栏远程文件列表", "Switch to single remote pane")
                  : tr("切换为本地+远程双栏模式", "Switch to dual-pane mode")
              }
            >
              <Columns2 className="w-3 h-3" />
              <span>{tr("双栏", "Dual")}</span>
            </button>

            {onToggleMaximized && (
              <button
                type="button"
                onClick={onToggleMaximized}
                className="rw-btn rw-btn-ghost p-1"
                title={maximized ? tr("还原面板高度", "Restore height") : tr("放大文件管理面板", "Maximize panel")}
                aria-label={maximized ? tr("还原面板高度", "Restore height") : tr("放大文件管理面板", "Maximize panel")}
              >
                {maximized ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
              </button>
            )}
            {onToggleCollapsed && (
              <button
                type="button"
                onClick={onToggleCollapsed}
                className="rw-btn rw-btn-ghost p-1"
                title={collapsed ? tr("展开文件管理面板", "Expand panel") : tr("收起文件管理面板", "Collapse panel")}
                aria-label={collapsed ? tr("展开文件管理面板", "Expand panel") : tr("收起文件管理面板", "Collapse panel")}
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
          <span className="text-caption font-semibold text-[var(--text-primary)] whitespace-nowrap">
            {tr("本地工作区", "Local Workspace")}
          </span>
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
                placeholder={tr("筛选文件...", "Filter files...")}
                className="rw-input py-0.5 pl-6 pr-2 w-[124px] text-caption"
              />
            </div>
            <button type="button" onClick={onRefreshLocal} className="rw-btn rw-btn-ghost p-1" title={tr("刷新本地文件树", "Refresh local tree")} aria-label={tr("刷新本地文件树", "Refresh local tree")}>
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
              <h3 className="text-body-sm font-semibold text-[var(--text-primary)] m-0">
                {tr("尚未打开本地工作区", "No Local Workspace Open")}
              </h3>
              <p className="text-footnote text-[var(--text-muted)] m-0">
                {tr("打开本地项目目录后即可双向传输文件。", "Open a local folder to transfer files.")}
              </p>
            </div>
            <button type="button" onClick={onOpenWorkspace} className="rw-btn rw-btn-primary text-footnote">
              {tr("打开本地工作区", "Open Workspace")}
            </button>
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
          <input type="text" autoFocus value={createName} onChange={(e) => setCreateName(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") setCreateMode(null); }} placeholder={createMode === "dir" ? tr("新文件夹名称...", "New folder name...") : tr("新文件名（如 .env）...", "New file name (e.g. .env)...")} className="rw-input flex-1 py-1 text-footnote font-mono-code" />
          <button type="submit" disabled={submittingCreate || !createName.trim()} className="rw-btn rw-btn-primary py-1 px-2.5 text-footnote">{submittingCreate ? tr("创建中", "Creating...") : tr("创建", "Create")}</button>
          <button type="button" onClick={() => setCreateMode(null)} className="rw-btn rw-btn-ghost py-1 px-2 text-footnote">{tr("取消", "Cancel")}</button>
        </form>
      )}

      {/* Remote Entries Table */}
      <div className="flex-1 min-h-0 overflow-auto rw-scroll">
        {sortedRemoteEntries.length === 0 ? (
          !isTauri ? (
            <div className="p-3">
              <WebPreviewNoticeCard
                compact
                featureTitle={tr("纯 Rust russh-sftp 文件管理", "Pure Rust russh-sftp File Manager")}
                featureDescription={tr(
                  "支持目录书签、在线编辑、权限修改、进度条与取消传输，需在 Tauri 桌面端运行。",
                  "Bookmarks, inline editor, chmod, transfer progress & cancel — requires Tauri desktop app."
                )}
                hostLabel={`${host.username}@${host.host}:${host.port}`}
                onGoToDeploy={onGoToDeploy}
              />
            </div>
          ) : (
            <div className="py-10 text-center text-footnote text-[var(--text-muted)]">
              {loadingRemote
                ? tr("正在读取远程目录...", "Loading remote directory...")
                : remoteFilter.trim()
                  ? tr("当前筛选无匹配文件", "No matching files")
                  : tr("目录为空或尚未连接", "Empty directory or disconnected")}
            </div>
          )
        ) : (
          <table className="w-full border-collapse text-left font-mono-code text-caption">
            <caption className="sr-only">{tr("远程目录内容", "Remote directory contents")}</caption>
            <thead>
              <tr className="border-b text-[var(--text-muted)] sticky top-0 z-10" style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}>
                <th scope="col" aria-sort={sortBy.key === "name" ? (sortBy.dir === "asc" ? "ascending" : "descending") : undefined} className="py-1.5 px-3">
                  <button type="button" onClick={() => toggleSort("name")} className="cursor-pointer font-medium hover:text-[var(--text-primary)]">{tr("名称", "Name")}</button>
                </th>
                <th scope="col" className="py-1.5 px-2 font-medium hidden xl:table-cell">{tr("权限", "Perms")}</th>
                <th scope="col" aria-sort={sortBy.key === "size" ? (sortBy.dir === "asc" ? "ascending" : "descending") : undefined} className="py-1.5 px-2 text-right">
                  <button type="button" onClick={() => toggleSort("size")} className="cursor-pointer font-medium hover:text-[var(--text-primary)]">{tr("大小", "Size")}</button>
                </th>
                <th scope="col" aria-sort={sortBy.key === "mtime" ? (sortBy.dir === "asc" ? "ascending" : "descending") : undefined} className="py-1.5 px-2 hidden md:table-cell">
                  <button type="button" onClick={() => toggleSort("mtime")} className="cursor-pointer font-medium hover:text-[var(--text-primary)]">{tr("修改时间", "Modified")}</button>
                </th>
                <th scope="col" className="py-1.5 px-2 text-right font-medium">{tr("操作", "Actions")}</th>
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
                        <button type="button" onClick={() => onOpenEditRemote(entry)} className="flex items-center gap-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)] truncate cursor-pointer" title={tr("点击在线编辑文本文件", "Click to inspect/edit remote file")}>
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
                          <button type="button" onClick={() => { setConfirmDeletePath(null); void onDeleteRemote(entry); }} className="rw-btn rw-btn-danger py-0.5 px-1.5 text-micro">{tr("删除", "Delete")}</button>
                          <button type="button" onClick={() => setConfirmDeletePath(null)} className="rw-btn rw-btn-ghost py-0.5 px-1 text-micro">{tr("取消", "Cancel")}</button>
                        </div>
                      ) : (
                        <div className="inline-flex items-center gap-0.5">
                          {!entry.isDir && onTailRemoteFile && (
                            <button
                              type="button"
                              onClick={() => onTailRemoteFile(entry.path)}
                              className="rw-btn rw-btn-ghost p-1"
                              title={tr("在日志中心实时查看 (Tail)", "Tail in Log Center")}
                              aria-label={tr(`查看日志 ${entry.name}`, `Tail ${entry.name}`)}
                            >
                              <ScrollText className="w-3 h-3 text-[var(--accent-cyan)]" />
                            </button>
                          )}
                          {!entry.isDir && (
                            <button type="button" disabled={isBusy || !hasWorkspace} onClick={() => void onDownloadEntry(entry)} className="rw-btn rw-btn-ghost p-1" title={tr("下载至本地工作区", "Download to workspace")} aria-label={tr(`下载 ${entry.name}`, `Download ${entry.name}`)}>
                              <Download className="w-3 h-3" />
                            </button>
                          )}
                          <button type="button" onClick={() => onOpenChmod(entry)} className="rw-btn rw-btn-ghost p-1" title={tr("修改权限", "Permissions")} aria-label={tr("修改权限", "Permissions")}>
                            <Shield className="w-3 h-3" />
                          </button>
                          <button type="button" onClick={() => { setRenamingPath(entry.path); setRenameDraft(entry.name); }} className="rw-btn rw-btn-ghost p-1" title={tr("重命名", "Rename")} aria-label={tr("重命名", "Rename")}>
                            <Edit3 className="w-3 h-3" />
                          </button>
                          <button type="button" onClick={() => setConfirmDeletePath(entry.path)} className="rw-btn rw-btn-ghost p-1 hover:text-[var(--status-err)]" title={tr("删除", "Delete")} aria-label={tr("删除", "Delete")}>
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
                  {tx.direction === "upload" ? tr("上传", "Upload") : tr("下载", "Download")}
                </span>
                <span className="truncate max-w-[180px] text-[var(--text-primary)]">{tx.name}</span>
                <div className="flex-1 h-1.5 rounded-full overflow-hidden" style={{ backgroundColor: "var(--bg-hover)" }}>
                  <div className="h-full rounded-full" style={{ width: `${pct}%`, backgroundColor: tx.status === "failed" || tx.status === "cancelled" ? "var(--status-err)" : tx.status === "done" ? "var(--status-ok)" : "var(--accent-primary)", transition: "width 120ms linear" }} />
                </div>
                <span className="tabular-nums text-[var(--text-muted)] shrink-0">
                  {tx.status === "running"
                    ? `${pct}% · ${formatBytes(tx.speedBps)}/s`
                    : tx.status === "done"
                      ? tr("完成", "Done")
                      : tx.status === "cancelled"
                        ? tr("已取消", "Cancelled")
                        : tr("失败", "Failed")}
                </span>
                {tx.status === "running" && (
                  <button type="button" onClick={() => onCancelTransfer(tx.transferId)} className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-micro font-sans text-[var(--status-err)]">
                    {tr("取消", "Cancel")}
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
