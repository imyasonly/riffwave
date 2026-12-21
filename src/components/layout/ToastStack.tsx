import { AlertTriangle, CheckCircle2, Info, X, XCircle } from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";

export function ToastStack() {
  const { toasts, dismissToast } = useWorkbench();

  if (toasts.length === 0) return null;

  return (
    <div className="fixed bottom-9 right-4 z-50 flex flex-col gap-2 w-[340px] max-w-[90vw] pointer-events-none">
      {toasts.map((t) => {
        const Icon =
          t.tone === "success"
            ? CheckCircle2
            : t.tone === "error"
              ? XCircle
              : t.tone === "warn"
                ? AlertTriangle
                : Info;
        const accent =
          t.tone === "success"
            ? "var(--status-ok)"
            : t.tone === "error"
              ? "var(--status-err)"
              : t.tone === "warn"
                ? "var(--status-warn)"
                : "var(--accent-cyan)";

        return (
          <div
            key={t.id}
            className="pointer-events-auto rounded-lg border px-3 py-2.5 flex items-start gap-2.5 rw-drawer-enter"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-default)",
              boxShadow: "var(--shadow-popover)",
            }}
            role="status"
          >
            <Icon className="w-4 h-4 shrink-0 mt-0.5" style={{ color: accent }} />
            <div className="flex-1 min-w-0">
              <div className="text-[12.5px] font-medium text-[var(--text-primary)]">{t.title}</div>
              {t.detail && (
                <div className="text-[11.5px] text-[var(--text-muted)] mt-0.5 break-words">{t.detail}</div>
              )}
            </div>
            <button
              type="button"
              onClick={() => dismissToast(t.id)}
              className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              aria-label="关闭通知"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
