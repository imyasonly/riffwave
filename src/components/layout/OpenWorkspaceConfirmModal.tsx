import { useEffect, useRef, useState } from "react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";

export function OpenWorkspaceConfirmModal() {
  const { pendingWorkspaceOpen, resolvePendingWorkspaceOpen } = useWorkbench();
  const { tr } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const currentBtnRef = useRef<HTMLButtonElement>(null);
  const [dontAskAgain, setDontAskAgain] = useState(false);

  const isOpen = pendingWorkspaceOpen !== null;

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (isOpen && !dlg.open) {
      setDontAskAgain(false);
      dlg.showModal();
      requestAnimationFrame(() => currentBtnRef.current?.focus());
    } else if (!isOpen && dlg.open) {
      dlg.close();
    }
  }, [isOpen]);

  if (!pendingWorkspaceOpen) {
    return (
      <dialog
        ref={dialogRef}
        className="rw-dialog w-[460px] max-w-[92vw]"
        aria-label={tr("打开项目窗口选择", "Open project window choice")}
      />
    );
  }

  return (
    <dialog
      ref={dialogRef}
      className="rw-dialog w-[460px] max-w-[92vw]"
      aria-label={tr("打开项目窗口选择", "Open project window choice")}
      onCancel={(e) => {
        e.preventDefault();
        resolvePendingWorkspaceOpen("cancel", false);
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) {
          resolvePendingWorkspaceOpen("cancel", false);
        }
      }}
    >
      <div className="p-6 space-y-4">
        <div className="space-y-2">
          <h2 className="text-title font-semibold text-[var(--text-primary)] m-0 leading-snug">
            {tr(
              `要在何处打开「${pendingWorkspaceOpen.targetName}」?`,
              `Where would you like to open "${pendingWorkspaceOpen.targetName}"?`
            )}
          </h2>
          <p className="text-body-sm text-[var(--text-secondary)] m-0 leading-relaxed">
            {tr(
              `在此窗口中打开将关闭「${pendingWorkspaceOpen.currentName}」及其标签页和终端。`,
              `Opening in this window will close "${pendingWorkspaceOpen.currentName}", its tabs, and terminals.`
            )}
          </p>
          <p
            className="px-2.5 py-1.5 rounded-[var(--radius-sm)] border text-caption font-mono-code text-[var(--text-muted)] m-0 truncate selectable"
            style={{
              backgroundColor: "var(--bg-inset)",
              borderColor: "var(--border-subtle)",
            }}
            title={pendingWorkspaceOpen.targetPath}
          >
            {pendingWorkspaceOpen.targetPath}
          </p>
        </div>

        <div
          className="pt-3 border-t flex items-center justify-between gap-3 flex-wrap"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <label className="inline-flex items-center gap-2 text-footnote text-[var(--text-secondary)] cursor-pointer select-none">
            <input
              type="checkbox"
              checked={dontAskAgain}
              onChange={(e) => setDontAskAgain(e.target.checked)}
              className="w-3.5 h-3.5 rounded accent-[var(--accent-primary)] cursor-pointer"
            />
            <span>{tr("不再询问", "Don't ask again")}</span>
          </label>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => resolvePendingWorkspaceOpen("cancel", false)}
              className="rw-btn"
            >
              {tr("取消", "Cancel")}
            </button>
            <button
              type="button"
              onClick={() => resolvePendingWorkspaceOpen("new", dontAskAgain)}
              className="rw-btn"
            >
              {tr("新窗口", "New Window")}
            </button>
            <button
              ref={currentBtnRef}
              type="button"
              onClick={() => resolvePendingWorkspaceOpen("current", dontAskAgain)}
              className="rw-btn rw-btn-primary"
            >
              {tr("此窗口", "This Window")}
            </button>
          </div>
        </div>
      </div>
    </dialog>
  );
}
