import { useEffect, useRef, useState } from "react";
import { useWorkbench } from "@/context/WorkbenchContext";

export function OpenWorkspaceConfirmModal() {
  const { pendingWorkspaceOpen, resolvePendingWorkspaceOpen } = useWorkbench();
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
        className="rw-dialog w-[440px] max-w-[92vw] p-5"
        aria-label="打开项目窗口选择"
      />
    );
  }

  return (
    <dialog
      ref={dialogRef}
      className="rw-dialog w-[440px] max-w-[92vw] p-5"
      aria-label="打开项目窗口选择"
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
      <div className="space-y-4">
        <div className="space-y-1.5">
          <h2 className="text-title font-semibold text-[var(--text-primary)] m-0 leading-snug">
            要在何处打开「{pendingWorkspaceOpen.targetName}」?
          </h2>
          <p className="text-body-sm text-[var(--text-secondary)] m-0 leading-relaxed">
            在此窗口中打开将关闭「{pendingWorkspaceOpen.currentName}」及其标签页和终端。
          </p>
          <p
            className="text-caption font-mono-code text-[var(--text-muted)] m-0 truncate pt-0.5 selectable"
            title={pendingWorkspaceOpen.targetPath}
          >
            {pendingWorkspaceOpen.targetPath}
          </p>
        </div>

        <label className="inline-flex items-center gap-2 text-body-sm text-[var(--text-secondary)] cursor-pointer select-none">
          <input
            type="checkbox"
            checked={dontAskAgain}
            onChange={(e) => setDontAskAgain(e.target.checked)}
            className="w-3.5 h-3.5 rounded accent-[var(--accent-primary)] cursor-pointer"
          />
          <span>不再询问</span>
        </label>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={() => resolvePendingWorkspaceOpen("cancel", false)}
            className="rw-btn"
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => resolvePendingWorkspaceOpen("new", dontAskAgain)}
            className="rw-btn"
          >
            新窗口
          </button>
          <button
            ref={currentBtnRef}
            type="button"
            onClick={() => resolvePendingWorkspaceOpen("current", dontAskAgain)}
            className="rw-btn rw-btn-primary"
          >
            此窗口
          </button>
        </div>
      </div>
    </dialog>
  );
}
