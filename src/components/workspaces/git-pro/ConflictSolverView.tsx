import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  GitMerge,
  Layers,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import type {
  ConflictFileDto,
  FileStatusEntry,
} from "@/types/riffwave";
import {
  applyHunkChoicesToText,
  countConflictMarkers,
  splitFilePath,
  type ConflictChoice,
} from "./types";

interface ConflictSolverViewProps {
  conflictedFiles: FileStatusEntry[];
  selectedConflictPath: string;
  onSelectConflictPath: (path: string) => void;
  conflictFile: ConflictFileDto | null;
  loading: boolean;
  onAiResolve: (filePath: string) => Promise<void>;
  onMarkResolved: (filePath: string, mergedContent: string) => Promise<boolean>;
  onBackToChanges: () => void;
}

export function ConflictSolverView({
  conflictedFiles,
  selectedConflictPath,
  onSelectConflictPath,
  conflictFile,
  loading,
  onAiResolve,
  onMarkResolved,
  onBackToChanges,
}: ConflictSolverViewProps) {
  const [mergedDraft, setMergedDraft] = useState("");
  const [hunkChoices, setHunkChoices] = useState<Record<number, ConflictChoice>>({});
  const [aiBusy, setAiBusy] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [confirmWithMarkers, setConfirmWithMarkers] = useState(false);

  // Sync draft whenever a new conflict file is loaded
  useEffect(() => {
    setMergedDraft(conflictFile?.mergedText ?? "");
    setHunkChoices({});
    setConfirmWithMarkers(false);
  }, [conflictFile]);

  const remainingMarkers = useMemo(() => countConflictMarkers(mergedDraft), [mergedDraft]);

  const handleHunkChoice = (hunkIndex: number, choice: ConflictChoice) => {
    if (!conflictFile) return;
    const nextChoices = { ...hunkChoices, [hunkIndex]: choice };
    setHunkChoices(nextChoices);
    const rebuilt = applyHunkChoicesToText(
      conflictFile.mergedText,
      conflictFile.hunks,
      nextChoices
    );
    setMergedDraft(rebuilt);
    setConfirmWithMarkers(false);
  };

  const handleApplyAll = (choice: ConflictChoice) => {
    if (!conflictFile) return;
    if (conflictFile.hunks.length > 0 && countConflictMarkers(conflictFile.mergedText) > 0) {
      const next: Record<number, ConflictChoice> = {};
      for (const h of conflictFile.hunks) {
        next[h.index] = choice;
      }
      setHunkChoices(next);
      setMergedDraft(applyHunkChoicesToText(conflictFile.mergedText, conflictFile.hunks, next));
    } else if (choice === "ours") {
      setMergedDraft(conflictFile.oursText);
    } else if (choice === "theirs") {
      setMergedDraft(conflictFile.theirsText);
    } else {
      setMergedDraft(`${conflictFile.oursText}\n${conflictFile.theirsText}`);
    }
    setConfirmWithMarkers(false);
  };

  const handleResetDraft = () => {
    if (!conflictFile) return;
    setHunkChoices({});
    setMergedDraft(conflictFile.mergedText);
    setConfirmWithMarkers(false);
  };

  const handleAiClick = async () => {
    if (!conflictFile || aiBusy) return;
    setAiBusy(true);
    try {
      await onAiResolve(conflictFile.path);
    } finally {
      setAiBusy(false);
    }
  };

  const handleResolveClick = async (force = false) => {
    if (!conflictFile || resolving) return;
    if (remainingMarkers > 0 && !force) {
      setConfirmWithMarkers(true);
      return;
    }
    setResolving(true);
    setConfirmWithMarkers(false);
    try {
      await onMarkResolved(conflictFile.path, mergedDraft);
    } finally {
      setResolving(false);
    }
  };

  // Honest serene empty state when zero conflicted files exist
  if (conflictedFiles.length === 0) {
    return (
      <div
        className="flex-1 min-h-0 overflow-y-auto rw-scroll flex items-center justify-center p-6"
        style={{ backgroundColor: "var(--bg-canvas)" }}
      >
        <div
          className="max-w-[440px] w-full rounded-[var(--radius-lg)] border p-6 text-center space-y-3.5"
          style={{
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-subtle)",
            boxShadow: "var(--shadow-card)",
          }}
        >
          <div
            className="w-11 h-11 rounded-[var(--radius-md)] mx-auto flex items-center justify-center border"
            style={{
              backgroundColor: "var(--status-ok-soft)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <CheckCircle2 className="w-5 h-5 text-[var(--status-ok)]" />
          </div>
          <div className="space-y-1">
            <h3 className="text-reading font-semibold text-[var(--text-primary)] m-0">
              当前工作区没有合并冲突
            </h3>
            <p className="text-footnote text-[var(--text-muted)] leading-relaxed m-0">
              当执行 Merge、Pull 或 Rebase 出现冲突文件时，这里会自动呈现 Ours / Base / Theirs 三方对照与 AI 辅助融合面板。
            </p>
          </div>
          <div className="pt-1">
            <button type="button" onClick={onBackToChanges} className="rw-btn">
              <Layers className="w-3.5 h-3.5" />
              返回工作区变更
            </button>
          </div>
        </div>
      </div>
    );
  }

  const comparisonColumns = [
    {
      id: "ours",
      title: "Ours · 当前分支 (HEAD)",
      text: conflictFile?.oursText ?? "",
      dot: "var(--accent-primary)",
    },
    {
      id: "base",
      title: "Base · 共同祖先 (:1)",
      text: conflictFile?.baseText ?? "",
      dot: "var(--text-muted)",
    },
    {
      id: "theirs",
      title: "Theirs · 传入分支",
      text: conflictFile?.theirsText ?? "",
      dot: "var(--accent-cyan)",
    },
  ];

  return (
    <div
      className="flex-1 flex flex-col min-h-0 min-w-0 overflow-hidden"
      style={{ backgroundColor: "var(--bg-canvas)" }}
    >
      {/* Top Conflict File Selector Strip + Primary Actions */}
      <div
        className="px-3.5 py-2.5 border-b flex flex-col gap-2 shrink-0"
        style={{
          backgroundColor: "var(--bg-panel)",
          borderColor: "var(--border-subtle)",
        }}
      >
        {/* Row 1: Conflicted file selector pills */}
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
            <span className="inline-flex items-center gap-1.5 text-footnote font-semibold text-[var(--status-err)] mr-1 shrink-0">
              <GitMerge className="w-3.5 h-3.5" />
              冲突文件 ({conflictedFiles.length})
            </span>
            {conflictedFiles.map((f) => {
              const active = f.path === selectedConflictPath;
              const { name } = splitFilePath(f.path);
              return (
                <button
                  key={f.path}
                  type="button"
                  onClick={() => onSelectConflictPath(f.path)}
                  className="px-2.5 py-1 rounded-[var(--radius-sm)] border font-mono-code text-footnote transition-colors cursor-pointer hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: active ? "var(--bg-selected)" : "var(--bg-inset)",
                    borderColor: active ? "var(--border-strong)" : "var(--border-subtle)",
                    color: active ? "var(--text-primary)" : "var(--text-secondary)",
                    fontWeight: active ? 600 : 400,
                  }}
                  title={f.path}
                >
                  {name}
                </button>
              );
            })}
          </div>

          {/* Primary Action Buttons */}
          <div className="flex items-center gap-1.5 flex-wrap shrink-0">
            <button
              type="button"
              disabled={!conflictFile}
              onClick={() => handleApplyAll("ours")}
              className="rw-btn py-1 px-2 text-footnote"
            >
              全部采用 Ours
            </button>
            <button
              type="button"
              disabled={!conflictFile}
              onClick={() => handleApplyAll("theirs")}
              className="rw-btn py-1 px-2 text-footnote"
            >
              全部采用 Theirs
            </button>
            <button
              type="button"
              disabled={!conflictFile}
              onClick={handleResetDraft}
              className="rw-btn rw-btn-ghost py-1 px-2 text-footnote"
              title="重置融合区为磁盘当前冲突内容"
            >
              <RotateCcw className="w-3 h-3" />
              重置
            </button>

            <button
              type="button"
              disabled={!conflictFile || aiBusy}
              onClick={() => void handleAiClick()}
              className="rw-btn rw-btn-primary py-1 px-2.5 text-footnote"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>{aiBusy ? "整理上下文..." : "交给 AI 解释并融合冲突"}</span>
            </button>

            {confirmWithMarkers ? (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={resolving}
                  onClick={() => void handleResolveClick(true)}
                  className="rw-btn rw-btn-danger py-1 px-2 text-footnote"
                >
                  仍有 {remainingMarkers} 处标记，确认暂存
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmWithMarkers(false)}
                  className="rw-btn rw-btn-ghost py-1 px-2 text-footnote"
                >
                  取消
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={!conflictFile || resolving}
                onClick={() => void handleResolveClick(false)}
                className="rw-btn rw-btn-teal py-1 px-2.5 text-footnote"
              >
                <Check className="w-3.5 h-3.5" />
                <span>{resolving ? "保存中..." : "标记已解决并暂存"}</span>
              </button>
            )}
          </div>
        </div>

        {/* Row 2: Per-Hunk Quick One-Click Resolver Strip */}
        {conflictFile && conflictFile.hunks.length > 0 && (
          <div
            className="pt-2 border-t flex items-center gap-2 rw-scroll-x"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            <span className="text-caption font-medium text-[var(--text-muted)] shrink-0">
              逐块快速决策 ({conflictFile.hunks.length})：
            </span>
            {conflictFile.hunks.map((hunk, i) => {
              const picked = hunkChoices[hunk.index];
              return (
                <div
                  key={hunk.index}
                  className="flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border shrink-0"
                  style={{
                    backgroundColor: "var(--bg-inset)",
                    borderColor: picked ? "var(--status-ok)" : "var(--border-subtle)",
                  }}
                >
                  <span className="font-mono-code text-caption font-semibold text-[var(--text-secondary)] mr-0.5 tabular-nums">
                    #{i + 1}
                  </span>
                  {(
                    [
                      { id: "ours", label: "采用 Ours" },
                      { id: "theirs", label: "采用 Theirs" },
                      { id: "both", label: "保留双方" },
                    ] as const
                  ).map((opt) => {
                    const isPicked = picked === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => handleHunkChoice(hunk.index, opt.id)}
                        className="px-1.5 py-0.5 rounded-[var(--radius-xs)] text-caption font-medium transition-colors cursor-pointer"
                        style={
                          isPicked
                            ? {
                                backgroundColor: "var(--accent-primary)",
                                color: "var(--accent-fg)",
                              }
                            : {
                                backgroundColor: "var(--bg-elevated)",
                                color: "var(--text-secondary)",
                              }
                        }
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Main Split Body: Top 3-Pane Comparison + Bottom Editable Merged Result */}
      <div className="flex-1 min-h-0 flex flex-col gap-2.5 p-3 overflow-hidden">
        {loading ? (
          <div className="flex-1 flex items-center justify-center text-body-sm text-[var(--text-muted)]">
            正在读取三方冲突快照...
          </div>
        ) : (
          <>
            {/* Ours / Base / Theirs Comparison Grid */}
            <div
              className="grid grid-cols-3 gap-2.5 flex-1 min-h-[160px] overflow-hidden"
            >
              {comparisonColumns.map((col) => (
                <div
                  key={col.id}
                  className="rounded-[var(--radius-md)] border flex flex-col min-h-0 overflow-hidden"
                  style={{
                    backgroundColor: "var(--code-bg)",
                    borderColor: "var(--code-border)",
                  }}
                >
                  <div
                    className="px-3 py-1.5 border-b text-footnote font-semibold flex items-center gap-2 shrink-0"
                    style={{
                      backgroundColor: "var(--code-header-bg)",
                      borderColor: "var(--code-border)",
                      color: "var(--code-text)",
                    }}
                  >
                    <span
                      className="w-2 h-2 rounded-full shrink-0"
                      style={{ backgroundColor: col.dot }}
                    />
                    <span className="truncate">{col.title}</span>
                  </div>
                  <pre
                    className="flex-1 min-h-0 overflow-auto rw-scroll p-3 m-0 font-mono-code text-footnote leading-[1.6] selectable"
                    style={{ color: "var(--code-text)" }}
                  >
                    {col.text || "（此阶段无文本内容）"}
                  </pre>
                </div>
              ))}
            </div>

            {/* Bottom Editable Merged Result Pane */}
            <div
              className="h-[220px] shrink-0 rounded-[var(--radius-md)] border flex flex-col overflow-hidden"
              style={{
                backgroundColor: "var(--code-bg)",
                borderColor: remainingMarkers === 0 ? "var(--status-ok)" : "var(--border-strong)",
              }}
            >
              <div
                className="px-3 py-1.5 border-b flex items-center justify-between gap-2 text-footnote shrink-0"
                style={{
                  backgroundColor: "var(--code-header-bg)",
                  borderColor: "var(--code-border)",
                }}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className="font-semibold truncate"
                    style={{ color: "var(--code-text)" }}
                  >
                    最终融合结果（可编辑）
                  </span>
                  <span
                    className="rw-badge text-micro font-mono-code tabular-nums"
                    style={
                      remainingMarkers > 0
                        ? { backgroundColor: "var(--status-warn-soft)", color: "var(--status-warn)" }
                        : { backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }
                    }
                  >
                    {remainingMarkers > 0 ? (
                      <>
                        <AlertTriangle className="w-2.5 h-2.5" />
                        剩余 {remainingMarkers} 处冲突标记
                      </>
                    ) : (
                      <>
                        <Check className="w-2.5 h-2.5" />
                        已无冲突标记
                      </>
                    )}
                  </span>
                </div>
                <span className="font-mono-code text-caption text-[var(--syn-comment)] truncate">
                  保存后将写入 {selectedConflictPath} 并执行 git add
                </span>
              </div>

              <textarea
                value={mergedDraft}
                onChange={(e) => {
                  setMergedDraft(e.target.value);
                  setConfirmWithMarkers(false);
                }}
                spellCheck={false}
                className="flex-1 min-h-0 w-full p-3 bg-transparent border-0 outline-none resize-none overflow-y-auto rw-scroll font-mono-code text-footnote leading-[1.6]"
                style={{ color: "var(--code-text)" }}
                aria-label="合并冲突最终融合结果编辑器"
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
}
