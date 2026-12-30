import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import type {
  FileTreeNode,
  HostProfileDto,
  QuickCommandDto,
  SftpEntry,
  SftpTransferItem,
} from "@/types/riffwave";
import { SftpView } from "./SftpView";
import { SshTerminalPane, type SshTerminalPaneHandle } from "./SshTerminalPane";

function normPosix(raw: string): string {
  const t = raw.trim();
  if (!t || t === "/") return "/";
  const p = t.startsWith("/") ? t : `/${t}`;
  return p.replace(/\/+/g, "/").replace(/\/$/, "") || "/";
}

const SFTP_HEIGHT_KEY = "rw.ops.sftpDrawerHeight.v1";
const SFTP_FOLLOW_CWD_KEY = "rw.ops.sftpFollowCwd.v1";
const DEFAULT_SFTP_HEIGHT = 280;
const MIN_SFTP_HEIGHT = 180;
const MIN_TERMINAL_HEIGHT = 160;

function readStoredHeight(): number {
  try {
    const raw = Number(localStorage.getItem(SFTP_HEIGHT_KEY));
    if (Number.isFinite(raw) && raw >= MIN_SFTP_HEIGHT && raw <= 900) {
      return raw;
    }
  } catch {
    // ignore storage errors
  }
  return DEFAULT_SFTP_HEIGHT;
}

function readStoredFollowCwd(): boolean {
  try {
    const raw = localStorage.getItem(SFTP_FOLLOW_CWD_KEY);
    if (raw === "false") return false;
  } catch {
    // ignore storage errors
  }
  return true;
}

interface TerminalSftpWorkspaceProps {
  host: HostProfileDto;
  validHostIds?: string[];
  isTauri: boolean;
  quickCommands: QuickCommandDto[];
  onSaveQuickCommand: (item: QuickCommandDto) => Promise<void>;
  onDeleteQuickCommand: (id: string) => Promise<void>;
  onSendTerminalExcerptToAi: (excerpt: string) => Promise<void>;
  onMaybeHostKeyError: (err: unknown, retry: () => Promise<void>) => boolean;
  // Docked SFTP panel props
  sftpDrawerOpen: boolean;
  onChangeSftpDrawerOpen: (open: boolean) => void;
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
}

export function TerminalSftpWorkspace({
  host,
  validHostIds,
  isTauri,
  quickCommands,
  onSaveQuickCommand,
  onDeleteQuickCommand,
  onSendTerminalExcerptToAi,
  onMaybeHostKeyError,
  sftpDrawerOpen,
  onChangeSftpDrawerOpen,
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
}: TerminalSftpWorkspaceProps) {
  const { tr } = useI18n();
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<SshTerminalPaneHandle | null>(null);
  const lastSftpSentCdRef = useRef<{ path: string; ts: number } | null>(null);
  const [sftpHeight, setSftpHeight] = useState<number>(() => readStoredHeight());
  const [sftpMaximized, setSftpMaximized] = useState(false);
  const [followTerminalCwd, setFollowTerminalCwd] = useState<boolean>(() => readStoredFollowCwd());
  const [dragging, setDragging] = useState(false);
  const dragHeightRef = useRef(sftpHeight);
  const [containerHeight, setContainerHeight] = useState(640);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const h = entries[0]?.contentRect.height;
      if (h && h > 0) setContainerHeight(h);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const toggleFollowTerminalCwd = () => {
    setFollowTerminalCwd((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(SFTP_FOLLOW_CWD_KEY, String(next));
      } catch {
        // ignore storage errors
      }
      if (next && terminalCwd && normPosix(terminalCwd) !== normPosix(remotePath)) {
        onNavigateRemote(normPosix(terminalCwd));
      }
      return next;
    });
  };

  const handleCwdDetected = (cwd: string) => {
    if (!followTerminalCwd || !cwd) return;
    const norm = normPosix(cwd);
    const guard = lastSftpSentCdRef.current;
    if (guard && guard.path === norm && Date.now() - guard.ts < 1200) {
      return;
    }
    if (norm !== normPosix(remotePath)) {
      onNavigateRemote(norm);
    }
  };

  const handleUserNavigateRemote = (nextPath: string) => {
    const norm = normPosix(nextPath);
    onNavigateRemote(norm);
    if (followTerminalCwd && terminalRef.current?.hasLiveShell()) {
      const curTermCwd = terminalRef.current.getActiveCwd();
      if (!curTermCwd || normPosix(curTermCwd) !== norm) {
        lastSftpSentCdRef.current = { path: norm, ts: Date.now() };
        void terminalRef.current.syncCd(norm, false);
      }
    }
  };

  const handleSyncSftpToTerminal = (targetPath: string) => {
    const norm = normPosix(targetPath);
    lastSftpSentCdRef.current = { path: norm, ts: Date.now() };
    void terminalRef.current?.syncCd(norm, true);
  };

  const handleSyncCwdToSftp = (cwd: string) => {
    onNavigateRemote(normPosix(cwd));
    if (!sftpDrawerOpen) onChangeSftpDrawerOpen(true);
  };

  const handleDividerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    setDragging(true);
    setSftpMaximized(false);
  };

  const handleDividerPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging || !containerRef.current) return;
    const rect = containerRef.current.getBoundingClientRect();
    const maxHeight = Math.max(MIN_SFTP_HEIGHT, rect.height - MIN_TERMINAL_HEIGHT);
    const nextHeight = Math.round(Math.min(maxHeight, Math.max(MIN_SFTP_HEIGHT, rect.bottom - e.clientY)));
    dragHeightRef.current = nextHeight;
    setSftpHeight(nextHeight);
  };

  const handleDividerPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore release errors
    }
    setDragging(false);
    try {
      localStorage.setItem(SFTP_HEIGHT_KEY, String(dragHeightRef.current));
    } catch {
      // ignore storage errors
    }
  };

  const effectiveHeight = sftpMaximized
    ? Math.max(MIN_SFTP_HEIGHT, Math.round(containerHeight * 0.68))
    : Math.min(Math.max(MIN_SFTP_HEIGHT, sftpHeight), Math.max(MIN_SFTP_HEIGHT, containerHeight - MIN_TERMINAL_HEIGHT));

  return (
    <div ref={containerRef} className="flex-1 flex flex-col min-h-0 min-w-0 overflow-hidden">
      {/* Top: Full-width Interactive SSH Terminal + bottom command bar */}
      <div className="flex-1 min-h-0 min-w-0 flex flex-col overflow-hidden">
        <SshTerminalPane
          ref={terminalRef}
          host={host}
          validHostIds={validHostIds}
          isTauri={isTauri}
          quickCommands={quickCommands}
          onSaveQuickCommand={onSaveQuickCommand}
          onDeleteQuickCommand={onDeleteQuickCommand}
          onSyncCwdToSftp={handleSyncCwdToSftp}
          onCwdDetected={handleCwdDetected}
          onSendExcerptToAi={onSendTerminalExcerptToAi}
          onMaybeHostKeyError={onMaybeHostKeyError}
        />
      </div>

      {/* Horizontal Splitter (shown only when SFTP drawer is expanded) */}
      {sftpDrawerOpen && (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label={tr("调整 SFTP 文件管理面板高度", "Resize SFTP file manager panel")}
          onPointerDown={handleDividerPointerDown}
          onPointerMove={handleDividerPointerMove}
          onPointerUp={handleDividerPointerUp}
          onPointerCancel={handleDividerPointerUp}
          className="relative h-1 shrink-0 cursor-ns-resize select-none z-10 group"
          style={{
            backgroundColor: dragging ? "var(--accent-primary)" : "var(--border-subtle)",
          }}
        >
          <div
            className="absolute -inset-y-1 inset-x-0 group-hover:opacity-100 opacity-0 transition-opacity"
            style={{ backgroundColor: "color-mix(in srgb, var(--accent-primary) 28%, transparent)" }}
          />
        </div>
      )}

      {/* Bottom: Docked SFTP Panel (collapsible to 36px header bar) */}
      <div
        className="shrink-0 flex flex-col min-h-0 min-w-0 overflow-hidden border-t"
        style={{
          height: sftpDrawerOpen ? `${effectiveHeight}px` : "auto",
          borderColor: sftpDrawerOpen ? "transparent" : "var(--border-subtle)",
          backgroundColor: "var(--bg-panel)",
        }}
      >
        <SftpView
          host={host}
          isTauri={isTauri}
          hasWorkspace={hasWorkspace}
          workspacePath={workspacePath}
          localFiles={localFiles}
          onOpenWorkspace={onOpenWorkspace}
          onRefreshLocal={onRefreshLocal}
          remotePath={remotePath}
          terminalCwd={terminalCwd}
          remoteFiles={remoteFiles}
          loadingRemote={loadingRemote}
          busyPath={busyPath}
          transfers={transfers}
          onCancelTransfer={onCancelTransfer}
          onNavigateRemote={handleUserNavigateRemote}
          onRefreshRemote={onRefreshRemote}
          onToggleBookmark={onToggleBookmark}
          onMkdirRemote={onMkdirRemote}
          onTouchRemote={onTouchRemote}
          onRenameRemote={onRenameRemote}
          onDeleteRemote={onDeleteRemote}
          onOpenChmod={onOpenChmod}
          onOpenEditRemote={onOpenEditRemote}
          onUploadFile={onUploadFile}
          onDownloadEntry={onDownloadEntry}
          onTailRemoteFile={onTailRemoteFile}
          onGoToDeploy={onGoToDeploy}
          docked
          collapsed={!sftpDrawerOpen}
          onToggleCollapsed={() => {
            if (sftpDrawerOpen) setSftpMaximized(false);
            onChangeSftpDrawerOpen(!sftpDrawerOpen);
          }}
          maximized={sftpMaximized}
          onToggleMaximized={() => {
            if (!sftpDrawerOpen) {
              onChangeSftpDrawerOpen(true);
              setSftpMaximized(true);
            } else {
              setSftpMaximized((v) => !v);
            }
          }}
          followTerminalCwd={followTerminalCwd}
          onToggleFollowTerminalCwd={toggleFollowTerminalCwd}
          onSyncSftpToTerminal={handleSyncSftpToTerminal}
        />
      </div>
    </div>
  );
}
