import { useEffect, useRef, useState } from "react";
import {
  Check,
  Clock,
  Copy,
  FileCode2,
  GitCommitHorizontal,
  History,
  ListTree,
  User,
  X,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { riffwaveApi } from "@/lib/riffwave-api";
import type { BlameLine, FileHistoryEntry, GitFileDiff } from "@/types/riffwave";
import { DiffViewerCanvas } from "./DiffViewerCanvas";
import { tokenizeSafeCodeLine } from "./types";

interface FileHistoryBlameModalProps {
  open: boolean;
  workspacePath: string;
  filePath: string;
  initialTab?: "history" | "blame";
  onClose: () => void;
  onJumpToCommit?: (oid: string) => void;
}

export function FileHistoryBlameModal({
  open,
  workspacePath,
  filePath,
  initialTab = "history",
  onClose,
  onJumpToCommit,
}: FileHistoryBlameModalProps) {
  const { tr } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<"history" | "blame">(initialTab);

  const [history, setHistory] = useState<FileHistoryEntry[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [selectedEntry, setSelectedEntry] = useState<FileHistoryEntry | null>(null);
  const [revisionDiff, setRevisionDiff] = useState<GitFileDiff | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);

  const [blameLines, setBlameLines] = useState<BlameLine[]>([]);
  const [loadingBlame, setLoadingBlame] = useState(false);
  const [blameError, setBlameError] = useState<string | null>(null);
  const [copiedOid, setCopiedOid] = useState<string | null>(null);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab, open]);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open && !dlg.open) {
      dlg.showModal();
    } else if (!open && dlg.open) {
      dlg.close();
    }
  }, [open]);

  // Load File History when open
  useEffect(() => {
    if (!open || !workspacePath || !filePath) return;
    let cancelled = false;
    setLoadingHistory(true);
    setSelectedEntry(null);
    setRevisionDiff(null);
    riffwaveApi
      .gitFileHistory(workspacePath, filePath, 100)
      .then((entries) => {
        if (cancelled) return;
        setHistory(entries);
        if (entries.length > 0) {
          setSelectedEntry(entries[0]);
        }
      })
      .catch(() => {
        if (!cancelled) setHistory([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingHistory(false);
      });
    return () => {
      cancelled = true;
    };
  }, [filePath, open, workspacePath]);

  // Load Revision Diff for selected history entry
  useEffect(() => {
    if (!open || tab !== "history" || !selectedEntry || !workspacePath || !filePath) {
      setRevisionDiff(null);
      return;
    }
    let cancelled = false;
    setLoadingDiff(true);
    riffwaveApi
      .gitCommitFileDiff(workspacePath, selectedEntry.oid, filePath)
      .then((d) => {
        if (!cancelled) setRevisionDiff(d);
      })
      .catch(() => {
        if (!cancelled) setRevisionDiff(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingDiff(false);
      });
    return () => {
      cancelled = true;
    };
  }, [filePath, open, selectedEntry, tab, workspacePath]);

  // Load Git Blame when switching to blame tab
  useEffect(() => {
    if (!open || tab !== "blame" || !workspacePath || !filePath) return;
    let cancelled = false;
    setLoadingBlame(true);
    setBlameError(null);
    riffwaveApi
      .gitBlameFile(workspacePath, filePath)
      .then((lines) => {
        if (!cancelled) setBlameLines(lines);
      })
      .catch((err) => {
        if (!cancelled) {
          setBlameLines([]);
          setBlameError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingBlame(false);
      });
    return () => {
      cancelled = true;
    };
  }, [filePath, open, tab, workspacePath]);

  const handleCopyOid = async (oid: string) => {
    try {
      await navigator.clipboard.writeText(oid);
      setCopiedOid(oid);
      window.setTimeout(() => setCopiedOid(null), 1500);
    } catch {
      // ignore clipboard restrictions
    }
  };

  return (
    <dialog
      ref={dialogRef}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
      className="rw-dialog w-[min(1120px,94vw)] h-[min(82vh,760px)] p-0 rounded-[var(--radius-lg)] border overflow-hidden"
      style={{
        backgroundColor: "var(--bg-panel)",
        borderColor: "var(--border-default)",
        color: "var(--text-primary)",
      }}
      aria-label={tr(`文件历史与 Blame：${filePath}`, `File History & Blame: ${filePath}`)}
    >
      <div className="h-full flex flex-col min-h-0">
        {/* Top Modal Bar */}
        <div
          className="h-12 px-4 border-b flex items-center justify-between gap-3 shrink-0"
          style={{
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <FileCode2 className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
            <span className="font-mono-code text-body-sm font-semibold truncate selectable" title={filePath}>
              {filePath}
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <div
              className="flex items-center p-0.5 rounded-[var(--radius-sm)] border"
              style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
            >
              <button
                type="button"
                onClick={() => setTab("history")}
                className="flex items-center gap-1.5 px-2.5 py-1 rounded-[var(--radius-xs)] text-footnote cursor-pointer"
                style={
                  tab === "history"
                    ? { backgroundColor: "var(--bg-elevated)", color: "var(--text-primary)", fontWeight: 600 }
                    : { color: "var(--text-muted)" }
                }
              >
                <History className="w-3.5 h-3.5" />
                <span>{tr(`文件历史 (${history.length})`, `History (${history.length})`)}</span>
              </button>
              <button
                type="button"
                onClick={() => setTab("blame")}
                className="flex items-center gap-1.5 px-2.5 py-1 rounded-[var(--radius-xs)] text-footnote cursor-pointer"
                style={
                  tab === "blame"
                    ? { backgroundColor: "var(--bg-elevated)", color: "var(--text-primary)", fontWeight: 600 }
                    : { color: "var(--text-muted)" }
                }
              >
                <ListTree className="w-3.5 h-3.5" />
                <span>{tr("逐行 Blame", "Blame")}</span>
              </button>
            </div>

            <button
              type="button"
              onClick={onClose}
              className="rw-btn rw-btn-ghost p-1.5"
              aria-label={tr("关闭窗口", "Close dialog")}
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        {tab === "history" ? (
          <div className="flex-1 flex min-h-0 overflow-hidden">
            {/* Left Commit List */}
            <aside
              className="w-[330px] shrink-0 border-r overflow-y-auto rw-scroll p-2 space-y-1"
              style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-panel)" }}
            >
              {loadingHistory ? (
                <div className="py-12 text-center text-footnote text-[var(--text-muted)]">
                  {tr("正在追溯文件提交历史 (--follow)...", "Tracing file history (--follow)...")}
                </div>
              ) : history.length === 0 ? (
                <div className="py-12 px-4 text-center text-footnote text-[var(--text-muted)]">
                  {tr("该文件尚无已提交历史（可能是新建未追踪文件）。", "No commit history for this file (it may be newly created or untracked).")}
                </div>
              ) : (
                history.map((entry) => {
                  const active = selectedEntry?.oid === entry.oid;
                  return (
                    <button
                      key={entry.oid}
                      type="button"
                      onClick={() => setSelectedEntry(entry)}
                      className="w-full text-left px-2.5 py-2 rounded-[var(--radius-sm)] border transition-colors cursor-pointer hover:bg-[var(--bg-hover)] space-y-1"
                      style={{
                        backgroundColor: active ? "var(--bg-selected)" : "transparent",
                        borderColor: active ? "var(--border-default)" : "transparent",
                      }}
                    >
                      <div className="text-footnote font-medium text-[var(--text-primary)] line-clamp-2 leading-snug">
                        {entry.subject}
                      </div>
                      <div className="flex items-center justify-between gap-2 text-caption text-[var(--text-muted)]">
                        <span className="font-mono-code text-[var(--accent-cyan)] tabular-nums">
                          {entry.shortOid}
                        </span>
                        <span className="truncate">
                          {entry.author} · {entry.relativeTime}
                        </span>
                      </div>
                    </button>
                  );
                })
              )}
            </aside>

            {/* Right Revision Diff */}
            <section
              className="flex-1 min-w-0 flex flex-col min-h-0"
              style={{ backgroundColor: "var(--bg-canvas)" }}
            >
              {selectedEntry ? (
                <>
                  <div
                    className="px-4 py-2.5 border-b flex items-center justify-between gap-3 flex-wrap shrink-0"
                    style={{
                      backgroundColor: "var(--bg-panel)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-body-sm font-semibold text-[var(--text-primary)] truncate">
                        {selectedEntry.subject}
                      </div>
                      <div className="flex items-center gap-3 text-caption text-[var(--text-muted)] flex-wrap">
                        <span className="inline-flex items-center gap-1 font-mono-code text-[var(--accent-cyan)]">
                          <GitCommitHorizontal className="w-3 h-3" />
                          {selectedEntry.shortOid}
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <User className="w-3 h-3" />
                          {selectedEntry.author}
                        </span>
                        <span className="inline-flex items-center gap-1 font-mono-code tabular-nums">
                          <Clock className="w-3 h-3" />
                          {selectedEntry.timestamp}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => void handleCopyOid(selectedEntry.oid)}
                        className="rw-btn py-1 px-2 text-caption"
                      >
                        {copiedOid === selectedEntry.oid ? (
                          <>
                            <Check className="w-3 h-3 text-[var(--status-ok)]" />
                            <span>{tr("已复制", "Copied")}</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3 h-3" />
                            <span>{tr("复制 SHA", "Copy SHA")}</span>
                          </>
                        )}
                      </button>
                      {onJumpToCommit && (
                        <button
                          type="button"
                          onClick={() => {
                            onJumpToCommit(selectedEntry.oid);
                            onClose();
                          }}
                          className="rw-btn rw-btn-primary py-1 px-2.5 text-caption"
                        >
                          {tr("在图谱中定位", "Locate in Graph")}
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="flex-1 min-h-0 overflow-auto rw-scroll p-4">
                    <DiffViewerCanvas
                      diff={revisionDiff}
                      loading={loadingDiff}
                      emptyHint={tr(
                        "该提交中此文件无文本行变化（可能是重命名或模式变更）。",
                        "No text line changes in this commit (possibly a rename or mode change)."
                      )}
                    />
                  </div>
                </>
              ) : (
                <div className="flex-1 flex items-center justify-center text-footnote text-[var(--text-muted)]">
                  {tr("选择左侧任意版本以查看该次提交对此文件的具体改动", "Select a revision on the left to view changes in that commit")}
                </div>
              )}
            </section>
          </div>
        ) : (
          /* BLAME VIEW */
          <div
            className="flex-1 min-h-0 overflow-auto rw-scroll"
            style={{ backgroundColor: "var(--code-bg)" }}
          >
            {loadingBlame ? (
              <div className="py-16 text-center text-footnote text-[var(--code-muted)]">
                {tr("正在计算逐行 Git Blame 注解...", "Computing line-by-line Git blame...")}
              </div>
            ) : blameError ? (
              <div className="p-8 text-center text-footnote text-[var(--status-warn)]">
                {tr(`无法获取 Blame 信息：${blameError}`, `Failed to load blame: ${blameError}`)}
              </div>
            ) : blameLines.length === 0 ? (
              <div className="py-16 text-center text-footnote text-[var(--code-muted)]">
                {tr("暂无 Blame 数据（文件为空或尚未被 Git 追踪）。", "No blame data (file is empty or untracked).")}
              </div>
            ) : (
              <div
                className="font-mono-code text-footnote leading-[1.62] min-w-max py-1.5 selectable"
                style={{ color: "var(--code-text)" }}
              >
                {blameLines.map((line, idx) => {
                  const prevSame = idx > 0 && blameLines[idx - 1].oid === line.oid;
                  const tokens = tokenizeSafeCodeLine(line.content, filePath);
                  return (
                    <div
                      key={line.lineno}
                      className="flex items-stretch hover:bg-[var(--code-hover)]"
                      style={{
                        borderTop:
                          !prevSame && idx > 0 ? "1px solid var(--code-border)" : undefined,
                      }}
                    >
                      {/* Blame Gutter */}
                      <div
                        className="w-[310px] shrink-0 px-2.5 flex items-center gap-2 border-r select-none text-caption"
                        style={{
                          backgroundColor: "var(--bg-panel)",
                          borderColor: "var(--code-border)",
                        }}
                        title={`${line.oid}\n${line.author} <${line.email}>\n${line.timestamp}\n${line.summary}`}
                      >
                        {!prevSame ? (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                if (onJumpToCommit) {
                                  onJumpToCommit(line.oid);
                                  onClose();
                                } else {
                                  void handleCopyOid(line.oid);
                                }
                              }}
                              className="text-[var(--accent-cyan)] hover:underline shrink-0 tabular-nums cursor-pointer"
                            >
                              {line.shortOid}
                            </button>
                            <span className="text-[var(--text-secondary)] truncate w-[86px] shrink-0">
                              {line.author}
                            </span>
                            <span className="text-[var(--text-muted)] truncate flex-1">
                              {line.summary}
                            </span>
                            <span className="text-[var(--text-muted)] shrink-0 tabular-nums">
                              {line.relativeTime}
                            </span>
                          </>
                        ) : (
                          <span className="text-[var(--text-muted)]"> </span>
                        )}
                      </div>

                      {/* Line Number */}
                      <span className="w-11 shrink-0 text-right pr-2.5 select-none text-[var(--code-gutter)] text-caption tabular-nums">
                        {line.lineno}
                      </span>

                      {/* Syntax-highlighted Code */}
                      <span className="whitespace-pre pr-6">
                        {tokens.length > 0
                          ? tokens.map((tok, ti) => (
                              <span key={ti} className={tok.cls}>
                                {tok.text}
                              </span>
                            ))
                          : line.content || " "}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </dialog>
  );
}
