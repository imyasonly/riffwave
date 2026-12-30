import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from "lucide-react";
import { Presence } from "@/components/ui";
import { useToasts, type ToastNotice } from "@/context/ToastContext";
import { useI18n } from "@/lib/i18n";

const SUPPORTS_POPOVER =
  typeof HTMLElement !== "undefined" && "showPopover" in HTMLElement.prototype;

interface RenderedToast {
  notice: ToastNotice;
  present: boolean;
}

export function ToastStack() {
  const { toasts, dismissToast, pauseToast, resumeToast } = useToasts();
  const { tr } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [items, setItems] = useState<RenderedToast[]>([]);
  const containerRef = useRef<HTMLDivElement>(null);
  const lastPromotedIdRef = useRef<string | null>(null);

  // Diff incoming toasts so removed ones stay mounted with present=false for exit animation
  useEffect(() => {
    const activeIds = new Set(toasts.map((t) => t.id));
    setItems((prev) => {
      const next: RenderedToast[] = [];
      const seen = new Set<string>();
      for (const existing of prev) {
        if (activeIds.has(existing.notice.id)) {
          const fresh = toasts.find((t) => t.id === existing.notice.id)!;
          next.push({ notice: fresh, present: true });
          seen.add(existing.notice.id);
        } else if (existing.present) {
          next.push({ ...existing, present: false });
          seen.add(existing.notice.id);
        } else {
          next.push(existing);
          seen.add(existing.notice.id);
        }
      }
      for (const t of toasts) {
        if (!seen.has(t.id)) {
          next.push({ notice: t, present: true });
        }
      }
      return next.slice(-5);
    });
  }, [toasts]);

  // Clean up closed items after their exit animation completes
  useEffect(() => {
    if (!items.some((it) => !it.present)) return;
    const timer = window.setTimeout(() => {
      setItems((prev) => prev.filter((it) => it.present));
    }, 220);
    return () => window.clearTimeout(timer);
  }, [items]);

  const visible = items.slice(-3);
  const newestId = visible[visible.length - 1]?.notice.id ?? null;

  // Promote toast container into the browser Top Layer above any active <dialog>.showModal().
  // Re-promoting only when opening or when a new toast arrives avoids flickering on dismiss.
  useLayoutEffect(() => {
    if (!SUPPORTS_POPOVER) return;
    const el = containerRef.current;
    if (!el) return;
    try {
      if (visible.length > 0) {
        const isOpen = el.matches(":popover-open");
        if (!isOpen || newestId !== lastPromotedIdRef.current) {
          if (isOpen) el.hidePopover();
          el.showPopover();
          lastPromotedIdRef.current = newestId;
        }
      } else {
        if (el.matches(":popover-open")) el.hidePopover();
        lastPromotedIdRef.current = null;
      }
    } catch {
      // Ignore transient invalid state errors during unmount/HMR.
    }
  }, [visible.length, newestId]);

  return (
    /* Positioned cleanly below TopHeader (42px) + workspace SubHeader (44px) + 8px via --toast-top */
    <div
      ref={containerRef}
      className="rw-toast-layer"
      role="region"
      aria-label={tr("应用通知", "Notifications")}
      aria-live="polite"
      {...(SUPPORTS_POPOVER
        ? ({ popover: "manual" } as Record<string, string>)
        : { hidden: visible.length === 0 })}
      onMouseEnter={() => setExpanded(true)}
      onMouseLeave={() => setExpanded(false)}
    >
      {visible.length > 0 && (
        <div className="relative flex flex-col gap-2">
          {visible.map(({ notice: t, present }, i) => {
            const depth = visible.length - 1 - i; // 0 = newest (front)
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
                    : "var(--accent-primary)";

            const collapsedTransform =
              !expanded && depth > 0
                ? `translateY(${depth * -10}px) scale(${1 - depth * 0.04})`
                : "translateY(0) scale(1)";

            return (
              <Presence
                key={t.id}
                present={present}
                className="rw-presence-toast pointer-events-auto"
                timeoutMs={200}
              >
                <div
                  onMouseEnter={() => pauseToast(t.id)}
                  onMouseLeave={() => resumeToast(t.id)}
                  onFocus={() => pauseToast(t.id)}
                  onBlur={() => resumeToast(t.id)}
                  className="rounded-[var(--radius-md)] border px-3 py-2.5 flex items-start gap-2.5"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    borderColor: "var(--border-default)",
                    boxShadow: "var(--shadow-popover)",
                    transform: collapsedTransform,
                    opacity: !expanded && depth > 1 ? 0.72 : 1,
                    position: !expanded && depth > 0 ? "absolute" : "relative",
                    insetInline: !expanded && depth > 0 ? 0 : undefined,
                    top: !expanded && depth > 0 ? 0 : undefined,
                    zIndex: 10 - depth,
                    transition:
                      "transform var(--dur-base) var(--ease-out), opacity var(--dur-fast) var(--ease-out)",
                  }}
                  role="status"
                >
                  <Icon className="w-4 h-4 shrink-0 mt-0.5" style={{ color: accent }} />
                  <div className="flex-1 min-w-0">
                    <div className="text-body-sm font-medium text-[var(--text-primary)]">
                      {t.title}
                    </div>
                    {t.detail && (
                      <div className="text-footnote text-[var(--text-muted)] mt-0.5 break-words leading-relaxed">
                        {t.detail}
                      </div>
                    )}
                    {t.action && (
                      <button
                        type="button"
                        onClick={() => {
                          t.action?.run();
                          dismissToast(t.id);
                        }}
                        className="mt-1.5 text-footnote font-semibold text-[var(--accent-primary)] hover:underline cursor-pointer"
                      >
                        {t.action.label}
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => dismissToast(t.id)}
                    className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer p-0.5 rounded"
                    aria-label={tr("关闭通知", "Dismiss notification")}
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </Presence>
            );
          })}
        </div>
      )}
    </div>
  );
}
