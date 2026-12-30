// 内联修改和多文件补丁共用审阅界面，选择本身不改变编辑器。
import { useState } from "react";
import { Check, FileDiff, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { FilePatch, PatchBlock } from "./aiPatch";

interface Props {
  files: FilePatch[];
  inline?: boolean;
  onClose: () => void;
  onApply: (files: FilePatch[]) => void | Promise<void>;
}

function BlockPreview({ block }: { block: PatchBlock }) {
  const { before, after } = block;
  const limit = Math.min(before.length, after.length);
  let first = 0;
  let tail = 0;
  while (first < limit && before[first] === after[first]) first++;
  while (tail < limit - first && before[before.length - tail - 1] === after[after.length - tail - 1]) tail++;
  const show = (lines: string[], prefix: string, color: string) => lines.length > 0 && (
    <div style={{ color }}>{lines.map((line) => prefix + line).join("\n")}</div>
  );
  return (
    <pre className="text-footnote font-mono-code px-3 py-2 overflow-x-auto rw-scroll">
      {show(before.slice(0, first), "  ", "var(--text-muted)")}
      {show(before.slice(first, before.length - tail), "- ", "var(--status-err)")}
      {show(after.slice(first, after.length - tail), "+ ", "var(--status-ok)")}
      {show(before.slice(before.length - tail), "  ", "var(--text-muted)")}
    </pre>
  );
}

export function AiPatchReview({ files, inline, onClose, onApply }: Props) {
  const { tr } = useI18n();
  const [decisions, setDecisions] = useState(new Map<PatchBlock, boolean>());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const blocks = files.flatMap((file) => file.blocks);
  const accepted = blocks.filter((block) => decisions.get(block)).length;
  const decide = (items: PatchBlock[], accept: boolean) => {
    setDecisions((prev) => {
      const next = new Map(prev);
      for (const item of items) next.set(item, accept);
      return next;
    });
  };
  const apply = async () => {
    if (busy || !accepted) return;
    setBusy(true);
    try {
      await onApply(files.map((file) => ({
        ...file, blocks: file.blocks.filter((block) => decisions.get(block)),
      })).filter((file) => file.blocks.length));
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div role="dialog" aria-label={tr("AI 修改预览", "AI Patch Preview")}
      className={`flex flex-col rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-elevated)] text-footnote overflow-hidden ${inline ? "absolute z-30 bottom-3 inset-x-3 max-h-[65%]" : "w-[900px] max-w-[94%] max-h-[88%]"}`}
      style={{ boxShadow: "var(--shadow-popover)" }}>
      <div className="flex items-center flex-wrap gap-2 border-b border-[var(--border-subtle)] px-3 py-2">
        <FileDiff className="w-4 h-4 text-[var(--accent-primary)]" />
        <strong className="mr-auto">
          {tr(
            `AI 修改预览 · ${files.length} 文件 · ${blocks.length} 块`,
            `AI Patch Preview · ${files.length} ${files.length === 1 ? "file" : "files"} · ${blocks.length} ${blocks.length === 1 ? "hunk" : "hunks"}`
          )}
        </strong>
        <button className="rw-btn" disabled={busy} onClick={() => decide(blocks, true)}>{tr("全部接受", "Accept All")}</button>
        <button className="rw-btn" disabled={busy} onClick={() => decide(blocks, false)}>{tr("全部拒绝", "Reject All")}</button>
        <button className="rw-btn p-1" aria-label={tr("关闭预览", "Close preview")} disabled={busy} onClick={onClose}><X className="w-4 h-4" /></button>
      </div>
      <div className="min-h-0 overflow-auto rw-scroll">
        {files.map((file) => (
          <section key={file.path}>
            <div className="sticky top-0 flex items-center gap-2 bg-[var(--bg-panel)] px-3 py-2">
              <span className="font-mono-code truncate mr-auto" title={file.path}>{file.path}</span>
              {files.length > 1 && <>
                <button className="rw-btn text-caption" disabled={busy} onClick={() => decide(file.blocks, true)}>{tr("接受文件", "Accept File")}</button>
                <button className="rw-btn text-caption" disabled={busy} onClick={() => decide(file.blocks, false)}>{tr("拒绝文件", "Reject File")}</button>
              </>}
            </div>
            {file.blocks.map((block, i) => {
              const choice = decisions.get(block);
              return (
                <div key={i} className="border-b border-[var(--border-subtle)]">
                  <div className="flex items-center gap-2 px-3 py-1 bg-[var(--bg-inset)]">
                    <span className="mr-auto font-mono-code text-caption">
                      L{(file.firstLine ?? 1) + block.start} · {choice === undefined ? tr("待审阅", "Pending") : choice ? tr("已接受", "Accepted") : tr("已拒绝", "Rejected")}
                    </span>
                    <button className="rw-btn text-caption" aria-pressed={choice === true} disabled={busy} onClick={() => decide([block], true)}>
                      <Check className="w-3 h-3 text-[var(--status-ok)]" />{tr("接受此块", "Accept Hunk")}</button>
                    <button className="rw-btn text-caption" aria-pressed={choice === false} disabled={busy} onClick={() => decide([block], false)}>
                      <X className="w-3 h-3 text-[var(--status-err)]" />{tr("拒绝此块", "Reject Hunk")}</button>
                  </div>
                  <BlockPreview block={block} />
                </div>
              );
            })}
          </section>
        ))}
      </div>
      {error && <div role="alert" className="px-3 py-2 text-[var(--status-err)]">{error}</div>}
      <div className="flex items-center flex-wrap gap-2 border-t border-[var(--border-subtle)] px-3 py-2">
        <span className="mr-auto text-[var(--text-secondary)]">{tr("仅应用已接受部分，遵循编辑器保存设置", "Only accepted hunks will be applied, respecting editor save settings")}</span>
        <button className="rw-btn" disabled={busy} onClick={onClose}>{tr("取消", "Cancel")}</button>
        <button className="rw-btn rw-btn-primary" disabled={busy || !accepted} onClick={() => void apply()}>
          {tr(`应用到编辑器 (${accepted}/${blocks.length})`, `Apply to Editor (${accepted}/${blocks.length})`)}
        </button>
      </div>
    </div>
  );
}
