import { useEffect, useMemo, useState } from "react";
import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  Edit3,
  FileCode2,
  Folder,
  FolderOpen,
  FolderPlus,
  HardDrive,
  RefreshCw,
  Search,
  Upload,
  X,
} from "lucide-react";
import { formatBytes } from "@/lib/syntax";
import type { FileTreeNode, HostProfileDto, SftpEntry } from "@/types/riffwave";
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
  remoteFiles: SftpEntry[];
  loadingRemote: boolean;
  busyPath: string | null;
  onNavigateRemote: (nextPath: string) => void;
  onRefreshRemote: () => void;
  onMkdirRemote: (folderName: string) => Promise<void>;
  onUploadFile: (file: FileTreeNode) => Promise<void>;
  onDownloadEntry: (entry: SftpEntry) => Promise<void>;
  onGoToDeploy: () => void;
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

interface LocalTreeRowProps {
  node: FileTreeNode;
  depth: number;
  expanded: Record<string, boolean>;
  forceExpand: boolean;
  busyPath: string | null;
  onToggleDir: (path: string) => void;
  onUpload: (file: FileTreeNode) => void;
}

function LocalTreeRow({
  node,
  depth,
  expanded,
  forceExpand,
  busyPath,
  onToggleDir,
  onUpload,
}: LocalTreeRowProps) {
  const isOpen = forceExpand || Boolean(expanded[node.path]);
  const isBusy = busyPath === node.path;

  return (
    <>
      <div
        className="group rounded-[var(--radius-sm)] px-2 py-1.5 flex items-center justify-between gap-2 hover:bg-[var(--bg-hover)] transition-colors"
        style={{ paddingLeft: `${8 + depth * 14}px` }}
      >
        {node.isDir ? (
          <button
            type="button"
            onClick={() => onToggleDir(node.path)}
            className="flex items-center gap-1.5 min-w-0 flex-1 text-left cursor-pointer"
          >
            {isOpen ? (
              <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
            )}
            <Folder className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
            <span className="font-mono-code text-footnote text-[var(--text-primary)] truncate">
              {node.name}
            </span>
          </button>
        ) : (
          <>
            <div className="flex items-center gap-1.5 min-w-0 flex-1 pl-[18px]">
              <FileCode2 className="w-3.5 h-3.5 text-[var(--accent-cyan)] shrink-0" />
              <span className="font-mono-code text-footnote text-[var(--text-secondary)] truncate">
                {node.name}
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <span className="font-mono-code tabular-nums text-caption text-[var(--text-muted)]">
                {formatBytes(node.size)}
              </span>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => onUpload(node)}
                className="rw-btn py-0.5 px-2 text-caption"
                title={`上传 ${node.name} 到当前远程目录`}
              >
                <Upload className="w-3 h-3" />
                {isBusy ? "上传中" : "上传"}
              </button>
            </div>
          </>
        )}
      </div>
      {node.isDir &&
        isOpen &&
        node.children?.map((child) => (
          <LocalTreeRow
            key={child.path}
            node={child}
            depth={depth + 1}
            expanded={expanded}
            forceExpand={forceExpand}
            busyPath={busyPath}
            onToggleDir={onToggleDir}
            onUpload={onUpload}
          />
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
  remoteFiles,
  loadingRemote,
  busyPath,
  onNavigateRemote,
  onRefreshRemote,
  onMkdirRemote,
  onUploadFile,
  onDownloadEntry,
  onGoToDeploy,
}: SftpViewProps) {
  const [localFilter, setLocalFilter] = useState("");
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});

  // Remote path inline edit & new folder inline form
  const [editingPath, setEditingPath] = useState(false);
  const [pathDraft, setPathDraft] = useState(remotePath);
  const [creatingDir, setCreatingDir] = useState(false);
  const [newDirName, setNewDirName] = useState("");
  const [submittingDir, setSubmittingDir] = useState(false);

  useEffect(() => {
    setEditingPath(false);
    setCreatingDir(false);
    setPathDraft(remotePath);
  }, [host.id, remotePath]);

  const workspaceLabel = useMemo(() => {
    const parts = workspacePath.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || workspacePath;
  }, [workspacePath]);

  const visibleLocalFiles = useMemo(
    () => filterTree(localFiles, localFilter.trim()),
    [localFiles, localFilter]
  );

  const normalizedRemote = normalizeRemotePath(remotePath);
  const breadcrumbs = useMemo(() => {
    if (normalizedRemote === "/") return [];
    const parts = normalizedRemote.split("/").filter(Boolean);
    return parts.map((seg, idx) => ({
      label: seg,
      path: `/${parts.slice(0, idx + 1).join("/")}`,
    }));
  }, [normalizedRemote]);

  const sortedRemoteEntries = useMemo(() => {
    return [...remoteFiles].sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }, [remoteFiles]);

  const handleSubmitPath = (e: React.FormEvent) => {
    e.preventDefault();
    const target = normalizeRemotePath(pathDraft);
    setEditingPath(false);
    onNavigateRemote(target);
  };

  const handleSubmitMkdir = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = newDirName.trim().replace(/^\/+|\/+$/g, "");
    if (!clean) return;
    setSubmittingDir(true);
    try {
      await onMkdirRemote(clean);
      setNewDirName("");
      setCreatingDir(false);
    } finally {
      setSubmittingDir(false);
    }
  };

  return (
    <div className="flex-1 grid grid-cols-1 lg:grid-cols-2 min-h-0 overflow-hidden">
      {/* LEFT PANE: Local Workspace */}
      <div
        className="flex flex-col min-h-0 min-w-0 border-b lg:border-b-0 lg:border-r"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div
          className="px-3 py-2 border-b flex items-center justify-between gap-2 shrink-0"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <HardDrive className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
            <span className="text-footnote font-semibold text-[var(--text-primary)] whitespace-nowrap">
              本地工作区
            </span>
            {hasWorkspace && (
              <span
                className="font-mono-code text-caption text-[var(--text-muted)] truncate"
                title={workspacePath}
              >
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
              <button
                type="button"
                onClick={onRefreshLocal}
                className="rw-btn rw-btn-ghost p-1"
                title="刷新本地文件树"
                aria-label="刷新本地文件树"
              >
                <RefreshCw className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>

        {!hasWorkspace ? (
          <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-6 flex items-center justify-center">
            <div
              className="w-full max-w-[360px] rounded-[var(--radius-md)] border p-5 text-center space-y-3.5"
              style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
            >
              <div
                className="w-9 h-9 rounded-[var(--radius-sm)] border mx-auto flex items-center justify-center"
                style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-default)" }}
              >
                <FolderOpen className="w-4 h-4 text-[var(--accent-primary)]" />
              </div>
              <div className="space-y-1">
                <h3 className="text-body-sm font-semibold text-[var(--text-primary)] m-0">
                  尚未打开本地工作区
                </h3>
                <p className="text-footnote text-[var(--text-muted)] m-0 leading-relaxed">
                  打开一个本地项目目录后，即可在此向远程服务器上传文件或将远程文件下载至本地。
                </p>
              </div>
              <button
                type="button"
                onClick={onOpenWorkspace}
                className="rw-btn rw-btn-primary text-footnote"
              >
                <FolderOpen className="w-3.5 h-3.5" />
                打开本地工作区
              </button>
            </div>
          </div>
        ) : (
          <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-2 space-y-0.5">
            {visibleLocalFiles.length === 0 ? (
              <div className="py-12 px-4 text-center space-y-2">
                <Folder className="w-5 h-5 mx-auto text-[var(--text-muted)]" />
                <div className="text-footnote text-[var(--text-muted)]">
                  {localFilter
                    ? "没有匹配的本地文件"
                    : !isTauri
                      ? "浏览器预览模式无法读取本机磁盘目录"
                      : "当前工作区目录为空"}
                </div>
                {!isTauri && !localFilter && (
                  <div className="text-caption text-[var(--text-muted)]">
                    请运行 <code className="font-mono-code">pnpm tauri dev</code> 启用原生文件系统与 SFTP 传输。
                  </div>
                )}
              </div>
            ) : (
              visibleLocalFiles.map((node) => (
                <LocalTreeRow
                  key={node.path}
                  node={node}
                  depth={0}
                  expanded={expandedDirs}
                  forceExpand={localFilter.trim().length > 0}
                  busyPath={busyPath}
                  onToggleDir={(p) =>
                    setExpandedDirs((prev) => ({ ...prev, [p]: !prev[p] }))
                  }
                  onUpload={(f) => void onUploadFile(f)}
                />
              ))
            )}
          </div>
        )}
      </div>

      {/* RIGHT PANE: Remote Server SFTP */}
      <div className="flex flex-col min-h-0 min-w-0" style={{ backgroundColor: "var(--bg-panel)" }}>
        {/* Header with Breadcrumb Bar & Actions */}
        <div
          className="px-3 py-2 border-b flex items-center justify-between gap-2 shrink-0"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          {/* Breadcrumb or Direct Path Editor */}
          <div className="flex items-center gap-1.5 min-w-0 flex-1">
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
              <form onSubmit={handleSubmitPath} className="flex items-center gap-1 flex-1 min-w-0">
                <input
                  type="text"
                  autoFocus
                  value={pathDraft}
                  onChange={(e) => setPathDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") setEditingPath(false);
                  }}
                  className="rw-input flex-1 py-0.5 px-2 font-mono-code text-footnote min-w-0"
                  placeholder="/srv/app"
                />
                <button
                  type="submit"
                  className="rw-btn rw-btn-ghost p-1 text-[var(--status-ok)]"
                  title="跳转到该路径"
                  aria-label="跳转到该路径"
                >
                  <Check className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setEditingPath(false)}
                  className="rw-btn rw-btn-ghost p-1"
                  aria-label="取消编辑路径"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </form>
            ) : (
              <div
                className="flex items-center gap-0.5 min-w-0 flex-1 overflow-x-auto font-mono-code text-footnote px-1.5 py-0.5 rounded-[var(--radius-sm)] border"
                style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
              >
                <button
                  type="button"
                  onClick={() => onNavigateRemote("/")}
                  className="px-1 py-0.5 rounded hover:bg-[var(--bg-hover)] text-[var(--accent-cyan)] cursor-pointer shrink-0"
                >
                  /
                </button>
                {breadcrumbs.map((seg, idx) => (
                  <span key={seg.path} className="inline-flex items-center gap-0.5 shrink-0">
                    {idx > 0 && <span className="text-[var(--text-muted)]">/</span>}
                    <button
                      type="button"
                      onClick={() => onNavigateRemote(seg.path)}
                      className="px-1 py-0.5 rounded hover:bg-[var(--bg-hover)] cursor-pointer transition-colors"
                      style={{
                        color:
                          idx === breadcrumbs.length - 1
                            ? "var(--text-primary)"
                            : "var(--text-secondary)",
                        fontWeight: idx === breadcrumbs.length - 1 ? 600 : 400,
                      }}
                    >
                      {seg.label}
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {!editingPath && (
              <button
                type="button"
                onClick={() => {
                  setPathDraft(normalizedRemote);
                  setEditingPath(true);
                }}
                className="rw-btn rw-btn-ghost p-1"
                title="手动输入远程路径"
                aria-label="手动输入远程路径"
              >
                <Edit3 className="w-3.5 h-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setCreatingDir((v) => !v);
                setNewDirName("");
              }}
              className="rw-btn rw-btn-ghost p-1"
              style={creatingDir ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)" } : undefined}
              title="新建远程目录"
              aria-label="新建远程目录"
            >
              <FolderPlus className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={loadingRemote}
              onClick={onRefreshRemote}
              className="rw-btn rw-btn-ghost p-1"
              title="刷新远程目录"
              aria-label="刷新远程目录"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingRemote ? "animate-spin" : ""}`} />
            </button>
          </div>
        </div>

        {/* Inline New Folder Form */}
        {creatingDir && (
          <form
            onSubmit={(e) => void handleSubmitMkdir(e)}
            className="px-3 py-2 border-b flex items-center gap-2 shrink-0"
            style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
          >
            <FolderPlus className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
            <input
              type="text"
              autoFocus
              value={newDirName}
              onChange={(e) => setNewDirName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") setCreatingDir(false);
              }}
              placeholder="输入新文件夹名称（如 releases）..."
              className="rw-input flex-1 py-1 text-footnote font-mono-code"
            />
            <button
              type="submit"
              disabled={submittingDir || !newDirName.trim()}
              className="rw-btn rw-btn-primary py-1 px-2.5 text-footnote"
            >
              {submittingDir ? "创建中..." : "创建"}
            </button>
            <button
              type="button"
              onClick={() => setCreatingDir(false)}
              className="rw-btn rw-btn-ghost py-1 px-2 text-footnote"
            >
              取消
            </button>
          </form>
        )}

        {/* Remote Directory Entries */}
        <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-2 space-y-0.5">
          {sortedRemoteEntries.length === 0 ? (
            !isTauri ? (
              <div className="p-2">
                <WebPreviewNoticeCard
                  compact
                  featureTitle="纯 Rust russh-sftp 双栏传输"
                  featureDescription={`远程目录浏览、创建目录与双向断点安全传输通过 russh-sftp 在 Tauri 桌面端原生执行。`}
                  hostLabel={`${host.username}@${host.host}:${host.port}`}
                  onGoToDeploy={onGoToDeploy}
                />
              </div>
            ) : (
              <div className="py-12 px-4 text-center space-y-2">
                <Folder className="w-5 h-5 mx-auto text-[var(--text-muted)]" />
                <div className="text-footnote text-[var(--text-muted)]">
                  {loadingRemote ? "正在读取远程 SFTP 目录..." : "当前远程目录为空或尚未连接"}
                </div>
                {!loadingRemote && (
                  <button type="button" onClick={onRefreshRemote} className="rw-btn text-footnote py-1">
                    <RefreshCw className="w-3 h-3" />
                    重新加载目录
                  </button>
                )}
              </div>
            )
          ) : (
            sortedRemoteEntries.map((entry) => {
              const isBusy = busyPath === entry.path;
              return (
                <div
                  key={entry.path}
                  className="rounded-[var(--radius-sm)] px-2.5 py-1.5 flex items-center justify-between gap-2 hover:bg-[var(--bg-hover)] transition-colors font-mono-code text-footnote"
                >
                  {entry.isDir ? (
                    <button
                      type="button"
                      onClick={() => onNavigateRemote(entry.path)}
                      className="flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer"
                    >
                      <Folder className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
                      <span className="text-[var(--text-primary)] font-medium truncate">
                        {entry.name}
                      </span>
                      <span className="text-micro text-[var(--text-muted)] shrink-0">
                        {entry.permissions}
                      </span>
                    </button>
                  ) : (
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      <FileCode2 className="w-3.5 h-3.5 text-[var(--accent-cyan)] shrink-0" />
                      <span className="text-[var(--text-secondary)] truncate">{entry.name}</span>
                      <span className="text-micro text-[var(--text-muted)] shrink-0 hidden xl:inline">
                        {entry.permissions}
                      </span>
                    </div>
                  )}

                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-caption tabular-nums text-[var(--text-muted)]">
                      {entry.isDir ? entry.modifiedAt : formatBytes(entry.size)}
                    </span>
                    {!entry.isDir && (
                      <button
                        type="button"
                        disabled={isBusy || !hasWorkspace}
                        onClick={() => void onDownloadEntry(entry)}
                        className="rw-btn py-0.5 px-2 text-caption"
                        title={
                          hasWorkspace
                            ? `下载 ${entry.name} 到本地工作区`
                            : "请先打开本地工作区以接收下载文件"
                        }
                      >
                        <Download className="w-3 h-3" />
                        {isBusy ? "下载中" : "下载"}
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
