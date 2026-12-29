import { GitFileList } from "./GitFileList";
import { useMemo, useRef, useState } from "react";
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
import { splitFilePath } from "./types";
import { parseDraft, resolveDraft } from "./conflictDraft";
import { isImeComposing } from "@/lib/keyboard";

interface Draft {
  original: string;
  text: string;
  undo?: string;
}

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
  const [drafts, setDrafts] = useState<Map<string, Draft>>(new Map());
  const editor = useRef<HTMLTextAreaElement>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [resolving, setResolving] = useState(false);
  const original = conflictFile?.mergedText ?? "";
  const diskText = useMemo(() => original.replace(/\r\n/g, "\n"), [original]);
  const draft = drafts.get(selectedConflictPath);
  const mergedDraft = draft?.text ?? diskText;
  const stale = !!draft && draft.original !== original;
  const { blocks, broken } = useMemo(() => parseDraft(mergedDraft), [mergedDraft]);
  const remainingMarkers = blocks.length + Number(broken);
  const blocked = !conflictFile || resolving || loading || stale;
  const update = (text: string, undo?: string) => {
    setDrafts((prev) => new Map(prev).set(selectedConflictPath, { original, text, undo }));
  };
  const locate = (start: number, end: number) => {
    const el = editor.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(start, end);
    const row = mergedDraft.slice(0, start).split("\n").length;
    el.scrollTop = Math.max(0, row - 3) * parseFloat(getComputedStyle(el).lineHeight);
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

  const handleResolveClick = async () => {
    if (!conflictFile || blocked || remainingMarkers) return;
    setResolving(true);
    try {
      const content = original.includes("\r\n") ? mergedDraft.replace(/\n/g, "\r\n") : mergedDraft;
      if (await onMarkResolved(conflictFile.path, content)) {
        setDrafts((prev) => {
          const next = new Map(prev);
          next.delete(conflictFile.path);
          return next;
        });
      }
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
        className="px-3 py-1.5 border-b flex flex-col gap-1 shrink-0 max-h-[55%] overflow-y-auto rw-scroll"
        style={{
          backgroundColor: "var(--bg-panel)",
          borderColor: "var(--border-subtle)",
        }}
      >
        {/* 限制文件区高度，保留三方合并编辑空间。 */}
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="min-w-0 flex-1 max-h-40 overflow-y-auto rw-scroll space-y-0.5">
            <span className="inline-flex items-center gap-1.5 text-footnote font-semibold text-[var(--status-err)] mr-1 shrink-0">
              <GitMerge className="w-3.5 h-3.5" />
              冲突文件 ({conflictedFiles.length})
            </span>
            <GitFileList files={conflictedFiles} activePath={selectedConflictPath}>
              {(f, tree) => {
                const active = f.path === selectedConflictPath;
                const { name } = splitFilePath(f.path);
                return (
                  <button
                    key={f.path}
                    type="button"
                    onClick={() => onSelectConflictPath(f.path)}
                    className="max-w-full truncate px-2.5 py-1 rounded-[var(--radius-sm)] border font-mono-code text-footnote transition-colors cursor-pointer hover:bg-[var(--bg-hover)]"
                    style={{
                      backgroundColor: active ? "var(--bg-selected)" : "var(--bg-inset)",
                      borderColor: active ? "var(--border-strong)" : "var(--border-subtle)",
                      color: active ? "var(--text-primary)" : "var(--text-secondary)",
                      fontWeight: active ? 600 : 400,
                    }}
                    aria-label={f.path}
                  >
                    {tree ? name : f.path}
                  </button>
                );
              }}
            </GitFileList>
          </div>

          {/* Primary Action Buttons */}
          <div className="flex items-center gap-1.5 flex-wrap shrink-0">
            <button
              type="button"
              disabled={blocked || broken || !blocks.length}
              onClick={() => update(resolveDraft(mergedDraft, "ours"), mergedDraft)}
              className="rw-btn py-1 px-2 text-footnote"
            >
              全部采用 Ours
            </button>
            <button
              type="button"
              disabled={blocked || broken || !blocks.length}
              onClick={() => update(resolveDraft(mergedDraft, "theirs"), mergedDraft)}
              className="rw-btn py-1 px-2 text-footnote"
            >
              全部采用 Theirs
            </button>
            <button
              type="button"
              disabled={!conflictFile || resolving || !draft}
              onClick={() => update(diskText, mergedDraft)}
              className="rw-btn rw-btn-ghost py-1 px-2 text-footnote"
              title="重置融合区为磁盘当前冲突内容"
            >
              <RotateCcw className="w-3 h-3" />
              {stale ? "载入磁盘版本" : "重置"}
            </button>
            <button className="rw-btn py-1 px-2 text-footnote" disabled={blocked || draft?.undo == null}
              onClick={() => draft?.undo != null && update(draft.undo)}>撤销选择</button>

            <button
              type="button"
              disabled={!conflictFile || aiBusy}
              onClick={() => void handleAiClick()}
              className="rw-btn rw-btn-primary py-1 px-2.5 text-footnote"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>{aiBusy ? "整理上下文..." : "交给 AI 解释并融合冲突"}</span>
            </button>

            <button disabled={blocked || !!remainingMarkers}
              onClick={() => void handleResolveClick()} className="rw-btn rw-btn-teal py-1 px-2.5 text-footnote">
              <Check className="w-3.5 h-3.5" />
              {resolving ? "保存中…" : "标记已解决并暂存"}
            </button>
          </div>
        </div>
        {stale || broken ? (
          <div role="alert" className="text-footnote text-[var(--status-warn)]">
            {stale ? "磁盘版本已变化，已保留草稿。请复制需要的内容，再载入磁盘版本。" : "冲突标记不完整，请在下方手动修正后暂存。"}
          </div>
        ) : !!blocks.length && (
          <div className="flex gap-2 overflow-x-auto shrink-0 rw-scroll-x text-caption">
            {blocks.map(({ start, end, base }, i) => (
              <div key={start} className="flex items-center gap-1 shrink-0 rounded border border-[var(--border-subtle)] p-1">
                <button className="rw-btn px-2 py-0" onClick={() => locate(start, end)}>定位 #{i + 1}</button>
                {([["ours", "采用 Ours"], ["base", "采用 Base"], ["theirs", "采用 Theirs"], ["both", "保留双方"]] as const)
                  .map(([choice, label]) => choice === "base" && base == null ? null : (
                    <button key={choice} className="rw-btn px-2 py-0" disabled={blocked}
                      onClick={() => update(resolveDraft(mergedDraft, choice, i), mergedDraft)}>{label}</button>
                  ))}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Main Split Body: Top 3-Pane Comparison + Bottom Editable Merged Result */}
      <div className="flex-1 min-h-0 flex flex-col gap-2.5 p-3 overflow-y-auto rw-scroll">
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
                ref={editor}
                wrap="off"
                readOnly={blocked}
                value={mergedDraft}
                onChange={(e) => update(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
                    e.preventDefault();
                    if (!blocked && remainingMarkers === 0) {
                      void handleResolveClick();
                    }
                    return;
                  }
                  if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey && !blocked) {
                    e.preventDefault();
                    const el = e.currentTarget;
                    const start = el.selectionStart ?? mergedDraft.length;
                    const end = el.selectionEnd ?? mergedDraft.length;
                    const next = `${mergedDraft.slice(0, start)}  ${mergedDraft.slice(end)}`;
                    update(next);
                    requestAnimationFrame(() => {
                      el.setSelectionRange(start + 2, start + 2);
                    });
                  }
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
