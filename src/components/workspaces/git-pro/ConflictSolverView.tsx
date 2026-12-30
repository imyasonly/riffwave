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
import { useI18n } from "@/lib/i18n";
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
  const { tr } = useI18n();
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
              {tr("当前工作区没有合并冲突", "No merge conflicts")}
            </h3>
            <p className="text-footnote text-[var(--text-muted)] leading-relaxed m-0">
              {tr(
                "当执行 Merge、Pull 或 Rebase 出现冲突文件时，这里会自动呈现 Ours / Base / Theirs 三方对照与 AI 辅助融合面板。",
                "When a merge, pull, or rebase hits conflicts, this view shows a 3-way Ours / Base / Theirs comparison and AI merge assistant."
              )}
            </p>
          </div>
          <div className="pt-1">
            <button type="button" onClick={onBackToChanges} className="rw-btn">
              <Layers className="w-3.5 h-3.5" />
              {tr("返回工作区变更", "Back to Changes")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const comparisonColumns = [
    {
      id: "ours",
      title: tr("Ours · 当前分支 (HEAD)", "Ours · Current (HEAD)"),
      text: conflictFile?.oursText ?? "",
      dot: "var(--accent-primary)",
    },
    {
      id: "base",
      title: tr("Base · 共同祖先 (:1)", "Base · Common Ancestor (:1)"),
      text: conflictFile?.baseText ?? "",
      dot: "var(--text-muted)",
    },
    {
      id: "theirs",
      title: tr("Theirs · 传入分支", "Theirs · Incoming"),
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
              {tr(`冲突文件 (${conflictedFiles.length})`, `Conflicts (${conflictedFiles.length})`)}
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
              {tr("全部采用 Ours", "Accept All Ours")}
            </button>
            <button
              type="button"
              disabled={blocked || broken || !blocks.length}
              onClick={() => update(resolveDraft(mergedDraft, "theirs"), mergedDraft)}
              className="rw-btn py-1 px-2 text-footnote"
            >
              {tr("全部采用 Theirs", "Accept All Theirs")}
            </button>
            <button
              type="button"
              disabled={!conflictFile || resolving || !draft}
              onClick={() => update(diskText, mergedDraft)}
              className="rw-btn rw-btn-ghost py-1 px-2 text-footnote"
              title={tr("重置融合区为磁盘当前冲突内容", "Reset merged draft to disk conflict content")}
            >
              <RotateCcw className="w-3 h-3" />
              {stale ? tr("载入磁盘版本", "Load Disk Version") : tr("重置", "Reset")}
            </button>
            <button className="rw-btn py-1 px-2 text-footnote" disabled={blocked || draft?.undo == null}
              onClick={() => draft?.undo != null && update(draft.undo)}>{tr("撤销选择", "Undo")}</button>

            <button
              type="button"
              disabled={!conflictFile || aiBusy}
              onClick={() => void handleAiClick()}
              className="rw-btn rw-btn-primary py-1 px-2.5 text-footnote"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>{aiBusy ? tr("整理上下文...", "Preparing...") : tr("交给 AI 解释并融合冲突", "Explain & Merge with AI")}</span>
            </button>

            <button disabled={blocked || !!remainingMarkers}
              onClick={() => void handleResolveClick()} className="rw-btn rw-btn-teal py-1 px-2.5 text-footnote">
              <Check className="w-3.5 h-3.5" />
              {resolving ? tr("保存中…", "Saving...") : tr("标记已解决并暂存", "Mark Resolved & Stage")}
            </button>
          </div>
        </div>
        {stale || broken ? (
          <div role="alert" className="text-footnote text-[var(--status-warn)]">
            {stale
              ? tr(
                  "磁盘版本已变化，已保留草稿。请复制需要的内容，再载入磁盘版本。",
                  "File changed on disk; your draft is preserved. Copy any needed edits before loading the disk version."
                )
              : tr(
                  "冲突标记不完整，请在下方手动修正后暂存。",
                  "Incomplete conflict markers detected. Fix them manually below before staging."
                )}
          </div>
        ) : !!blocks.length && (
          <div className="flex gap-2 overflow-x-auto shrink-0 rw-scroll-x text-caption">
            {blocks.map(({ start, end, base }, i) => (
              <div key={start} className="flex items-center gap-1 shrink-0 rounded border border-[var(--border-subtle)] p-1">
                <button className="rw-btn px-2 py-0" onClick={() => locate(start, end)}>
                  {tr(`定位 #${i + 1}`, `Jump #${i + 1}`)}
                </button>
                {([
                  ["ours", tr("采用 Ours", "Use Ours")],
                  ["base", tr("采用 Base", "Use Base")],
                  ["theirs", tr("采用 Theirs", "Use Theirs")],
                  ["both", tr("保留双方", "Keep Both")],
                ] as const)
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
            {tr("正在读取三方冲突快照...", "Loading 3-way conflict snapshot...")}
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
                    {col.text || tr("（此阶段无文本内容）", "(empty at this stage)")}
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
                    {tr("最终融合结果（可编辑）", "Merged Result (Editable)")}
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
                        {tr(
                          `剩余 ${remainingMarkers} 处冲突标记`,
                          `${remainingMarkers} ${remainingMarkers === 1 ? "conflict" : "conflicts"} remaining`
                        )}
                      </>
                    ) : (
                      <>
                        <Check className="w-2.5 h-2.5" />
                        {tr("已无冲突标记", "No conflicts remaining")}
                      </>
                    )}
                  </span>
                </div>
                <span className="font-mono-code text-caption text-[var(--syn-comment)] truncate">
                  {tr(
                    `保存后将写入 ${selectedConflictPath} 并执行 git add`,
                    `Saving writes ${selectedConflictPath} and runs git add`
                  )}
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
                aria-label={tr("合并冲突最终融合结果编辑器", "Merged conflict result editor")}
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
}
