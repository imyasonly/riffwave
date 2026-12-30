import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

export interface ToastAction {
  label: string;
  run: () => void;
}

export interface ToastNotice {
  id: string;
  tone: "info" | "success" | "warn" | "error";
  title: string;
  detail?: string;
  action?: ToastAction;
  durationMs?: number;
}

export interface ToastHistoryEntry {
  id: string;
  timestamp: string;
  tone: ToastNotice["tone"];
  title: string;
  detail?: string;
}

interface ToastContextValue {
  toasts: ToastNotice[];
  toastHistory: ToastHistoryEntry[];
  clearToastHistory: () => void;
  notify: (
    tone: ToastNotice["tone"],
    title: string,
    detail?: string,
    opts?: { action?: ToastAction; durationMs?: number }
  ) => void;
  dismissToast: (id: string) => void;
  pauseToast: (id: string) => void;
  resumeToast: (id: string) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

interface TimerMeta {
  timerId: number | null;
  remainingMs: number;
  startedAt: number;
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<ToastNotice[]>([]);
  const [toastHistory, setToastHistory] = useState<ToastHistoryEntry[]>([]);
  const timersRef = useRef<Map<string, TimerMeta>>(new Map());

  const clearToastHistory = useCallback(() => {
    setToastHistory([]);
  }, []);

  const clearTimer = useCallback((id: string) => {
    const meta = timersRef.current.get(id);
    if (meta && meta.timerId !== null) {
      window.clearTimeout(meta.timerId);
    }
    timersRef.current.delete(id);
  }, []);

  const dismissToast = useCallback(
    (id: string) => {
      clearTimer(id);
      setToasts((prev) => prev.filter((t) => t.id !== id));
    },
    [clearTimer]
  );

  const scheduleDismiss = useCallback(
    (id: string, delayMs: number) => {
      const existing = timersRef.current.get(id);
      if (existing && existing.timerId !== null) {
        window.clearTimeout(existing.timerId);
      }
      const timerId = window.setTimeout(() => {
        timersRef.current.delete(id);
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, delayMs);
      timersRef.current.set(id, {
        timerId,
        remainingMs: delayMs,
        startedAt: Date.now(),
      });
    },
    []
  );

  const pauseToast = useCallback((id: string) => {
    const meta = timersRef.current.get(id);
    if (!meta || meta.timerId === null) return;
    window.clearTimeout(meta.timerId);
    const elapsed = Date.now() - meta.startedAt;
    timersRef.current.set(id, {
      timerId: null,
      remainingMs: Math.max(800, meta.remainingMs - elapsed),
      startedAt: meta.startedAt,
    });
  }, []);

  const resumeToast = useCallback(
    (id: string) => {
      const meta = timersRef.current.get(id);
      if (!meta || meta.timerId !== null) return;
      scheduleDismiss(id, meta.remainingMs);
    },
    [scheduleDismiss]
  );

  const notify = useCallback(
    (
      tone: ToastNotice["tone"],
      title: string,
      detail?: string,
      opts?: { action?: ToastAction; durationMs?: number }
    ) => {
      const id = `toast-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
      const duration = opts?.durationMs ?? (opts?.action ? 5200 : tone === "error" ? 6000 : 3800);
      const timestamp = new Date().toLocaleTimeString([], {
        hour12: false,
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
      setToastHistory((prev) => {
        const next = [...prev, { id, timestamp, tone, title, detail }];
        return next.length > 120 ? next.slice(-120) : next;
      });
      setToasts((prev) => {
        if (prev.length >= 5) {
          const evicted = prev.slice(0, prev.length - 4);
          for (const item of evicted) {
            clearTimer(item.id);
          }
        }
        const trimmed = prev.length >= 5 ? prev.slice(-4) : prev;
        return [...trimmed, { id, tone, title, detail, action: opts?.action, durationMs: duration }];
      });
      scheduleDismiss(id, duration);
    },
    [clearTimer, scheduleDismiss]
  );

  // Clear all active timers on unmount
  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const meta of timers.values()) {
        if (meta.timerId !== null) window.clearTimeout(meta.timerId);
      }
      timers.clear();
    };
  }, []);

  const value = useMemo<ToastContextValue>(
    () => ({ toasts, toastHistory, clearToastHistory, notify, dismissToast, pauseToast, resumeToast }),
    [toasts, toastHistory, clearToastHistory, notify, dismissToast, pauseToast, resumeToast]
  );

  return <ToastContext.Provider value={value}>{children}</ToastContext.Provider>;
}

export function useToasts() {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToasts must be used inside ToastProvider");
  return ctx;
}
