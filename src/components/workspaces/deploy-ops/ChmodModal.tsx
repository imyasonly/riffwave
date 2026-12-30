import { useEffect, useRef, useState } from "react";
import { Shield, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";

interface ChmodModalProps {
  open: boolean;
  remotePath: string;
  initialOctal?: string | null;
  onClose: () => void;
  onConfirm: (remotePath: string, mode: number) => Promise<void>;
}

function octalToSymbolic(mode: number): string {
  const seg = (shift: number) =>
    `${mode & (4 << shift) ? "r" : "-"}${mode & (2 << shift) ? "w" : "-"}${mode & (1 << shift) ? "x" : "-"}`;
  return `${seg(6)}${seg(3)}${seg(0)}`;
}

export function ChmodModal({
  open,
  remotePath,
  initialOctal,
  onClose,
  onConfirm,
}: ChmodModalProps) {
  const { tr } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState(0o644);
  const [octalText, setOctalText] = useState("0644");
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      const parsed = initialOctal ? Number.parseInt(initialOctal, 8) : 0o644;
      const clean = Number.isFinite(parsed) ? parsed & 0o7777 : 0o644;
      setMode(clean);
      setOctalText(clean.toString(8).padStart(4, "0"));
      setErrorMsg("");
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open, initialOctal, remotePath]);

  const toggleBit = (bit: number) => {
    const next = mode ^ bit;
    setMode(next);
    setOctalText(next.toString(8).padStart(4, "0"));
  };

  const handleOctalChange = (val: string) => {
    const clean = val.replace(/[^0-7]/g, "").slice(0, 4);
    setOctalText(clean);
    if (clean.length >= 3) {
      const parsed = Number.parseInt(clean, 8);
      if (Number.isFinite(parsed)) setMode(parsed & 0o7777);
    }
  };

  const handleApply = async () => {
    setSaving(true);
    setErrorMsg("");
    try {
      await onConfirm(remotePath, mode & 0o7777);
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const rows = [
    { label: tr("所有者 (Owner)", "Owner"), shift: 6 },
    { label: tr("用户组 (Group)", "Group"), shift: 3 },
    { label: tr("其他人 (Other)", "Other"), shift: 0 },
  ];

  return (
    <dialog
      ref={dialogRef}
      className="rw-dialog w-[400px]"
      aria-labelledby="chmod-modal-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <div
        className="px-5 py-3.5 border-b flex items-center justify-between gap-3 shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <Shield className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
          <div className="min-w-0">
            <h1 id="chmod-modal-title" className="text-body-sm font-semibold text-[var(--text-primary)] m-0">
              {tr("修改权限 (chmod)", "Change Permissions (chmod)")}
            </h1>
            <p className="text-caption font-mono-code text-[var(--text-muted)] truncate m-0">
              {remotePath}
            </p>
          </div>
        </div>
        <button type="button" onClick={onClose} className="rw-btn rw-btn-ghost p-1.5" aria-label={tr("关闭权限弹窗", "Close permissions dialog")}>
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="p-5 space-y-4">
        {errorMsg && (
          <div
            className="rounded-[var(--radius-sm)] border px-3 py-2 text-footnote"
            style={{ backgroundColor: "var(--status-err-soft)", borderColor: "var(--status-err)", color: "var(--status-err)" }}
          >
            {errorMsg}
          </div>
        )}

        <div
          className="rounded-[var(--radius-md)] border overflow-hidden"
          style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
        >
          <div className="grid grid-cols-[1.5fr_1fr_1fr_1fr] text-caption text-[var(--text-muted)] px-3 py-2 border-b" style={{ borderColor: "var(--border-subtle)" }}>
            <span>{tr("身份", "Role")}</span>
            <span className="text-center">{tr("读取 R", "Read R")}</span>
            <span className="text-center">{tr("写入 W", "Write W")}</span>
            <span className="text-center">{tr("执行 X", "Execute X")}</span>
          </div>
          {rows.map((r) => (
            <div
              key={r.label}
              className="grid grid-cols-[1.5fr_1fr_1fr_1fr] items-center px-3 py-2 border-b last:border-b-0 text-footnote"
              style={{ borderColor: "var(--border-subtle)" }}
            >
              <span className="text-[var(--text-primary)]">{r.label}</span>
              {[4, 2, 1].map((b) => {
                const mask = b << r.shift;
                return (
                  <div key={b} className="flex justify-center">
                    <input
                      type="checkbox"
                      checked={(mode & mask) !== 0}
                      onChange={() => toggleBit(mask)}
                      className="w-4 h-4 cursor-pointer"
                    />
                  </div>
                );
              })}
            </div>
          ))}
        </div>

        <div className="flex items-center justify-between gap-3">
          <label className="flex items-center gap-2 text-footnote text-[var(--text-secondary)]">
            <span>{tr("八进制", "Octal")}</span>
            <input
              type="text"
              value={octalText}
              onChange={(e) => handleOctalChange(e.target.value)}
              className="rw-input py-1 px-2.5 w-[80px] font-mono-code tabular-nums"
            />
          </label>
          <span
            className="rw-badge font-mono-code text-footnote"
            style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-primary)", border: "1px solid var(--border-subtle)" }}
          >
            {octalToSymbolic(mode)}
          </span>
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} className="rw-btn">
            {tr("取消", "Cancel")}
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleApply()}
            className="rw-btn rw-btn-primary"
          >
            {saving ? tr("应用中...", "Applying...") : tr("应用权限", "Apply")}
          </button>
        </div>
      </div>
    </dialog>
  );
}
