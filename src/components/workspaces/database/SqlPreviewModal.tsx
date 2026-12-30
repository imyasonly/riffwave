import { useEffect, useRef, useState } from "react";
import { Check, Code2, Copy, Loader2, Play, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";

interface SqlPreviewModalProps {
  open: boolean;
  title?: string;
  statements: string[];
  busy?: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void> | void;
}

export function SqlPreviewModal({
  open,
  title,
  statements,
  busy = false,
  onClose,
  onConfirm,
}: SqlPreviewModalProps) {
  const { tr } = useI18n();
  const displayTitle = title ?? tr("预览待提交 SQL", "Preview Pending SQL");
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open && !dlg.open) dlg.showModal();
    else if (!open && dlg.open) dlg.close();
  }, [open]);

  const combined = statements.join("\n");

  return (
    <dialog
      ref={dialogRef}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current && !busy) onClose();
      }}
      className="rw-dialog w-[720px] max-w-[94vw] max-h-[80vh] p-0 rounded-[var(--radius-lg)] border overflow-hidden"
      style={{
        backgroundColor: "var(--bg-panel)",
        borderColor: "var(--border-default)",
        color: "var(--text-primary)",
      }}
    >
      <div className="flex flex-col max-h-[80vh]">
        <div
          className="px-4 py-3 border-b flex items-center justify-between gap-2 shrink-0"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-2">
            <Code2 className="w-4 h-4 text-[var(--accent-primary)]" />
            <span className="text-body-sm font-semibold">{displayTitle}</span>
            <span
              className="rw-badge text-micro font-mono-code tabular-nums"
              style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-muted)" }}
            >
              {tr(`${statements.length} 条语句`, `${statements.length} statements`)}
            </span>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="rw-btn rw-btn-ghost p-1"
            aria-label={tr("关闭预览", "Close preview")}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-auto rw-scroll p-4">
          <pre
            className="m-0 p-3.5 rounded-[var(--radius-sm)] border font-mono-code text-caption whitespace-pre-wrap break-all selectable leading-relaxed"
            style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--code-border)", color: "var(--code-text)" }}
          >
            {combined || tr("-- 无待执行 SQL", "-- No SQL to execute")}
          </pre>
        </div>

        <div
          className="px-4 py-3 border-t flex items-center justify-between gap-2 shrink-0"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(combined);
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1400);
            }}
            className="rw-btn py-1.5 px-3 text-footnote"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-[var(--status-ok)]" /> : <Copy className="w-3.5 h-3.5" />}
            {tr("复制全部 SQL", "Copy All SQL")}
          </button>

          <div className="flex items-center gap-2">
            <button type="button" disabled={busy} onClick={onClose} className="rw-btn py-1.5 px-3 text-footnote">
              {tr("取消", "Cancel")}
            </button>
            <button
              type="button"
              disabled={busy || statements.length === 0}
              onClick={() => void onConfirm()}
              className="rw-btn rw-btn-primary py-1.5 px-3.5 text-footnote"
            >
              {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
              {tr("确认提交执行", "Confirm & Execute")}
            </button>
          </div>
        </div>
      </div>
    </dialog>
  );
}
