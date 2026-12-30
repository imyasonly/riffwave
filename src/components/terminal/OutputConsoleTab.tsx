import { useMemo, useState } from "react";
import { AlertTriangle, Check, CheckCircle2, Copy, Info, Sparkles, Trash2, XCircle } from "lucide-react";
import { SegmentedControl } from "@/components/ui";
import { useToasts, type ToastHistoryEntry } from "@/context/ToastContext";
import { useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";

export function OutputConsoleTab() {
  const { toastHistory, clearToastHistory } = useToasts();
  const { handoffToAi } = useWorkbench();
  const { tr } = useI18n();
  const [filter, setFilter] = useState<"all" | "alerts">("all");
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const visible = useMemo(() => {
    if (filter === "alerts") {
      return toastHistory.filter((t) => t.tone === "error" || t.tone === "warn");
    }
    return toastHistory;
  }, [filter, toastHistory]);

  const alertCount = useMemo(
    () => toastHistory.filter((t) => t.tone === "error" || t.tone === "warn").length,
    [toastHistory]
  );

  const handleCopy = (item: ToastHistoryEntry) => {
    const text = `[${item.timestamp}] [${item.tone.toUpperCase()}] ${item.title}${item.detail ? `\n${item.detail}` : ""}`;
    void navigator.clipboard.writeText(text).catch(() => {});
    setCopiedId(item.id);
    window.setTimeout(() => setCopiedId((cur) => (cur === item.id ? null : cur)), 1400);
  };

  const handleAskAi = (item: ToastHistoryEntry) => {
    handoffToAi({
      id: `diag-output-${Date.now()}`,
      source: "code_snippet",
      severity: item.tone === "error" ? "error" : "warning",
      title: tr(`运行日志排查：${item.title}`, `Output log diagnostics: ${item.title}`),
      summary: item.timestamp,
      createdAt: item.timestamp,
      metadata: { tone: item.tone },
      rawExcerpt: `${item.title}\n${item.detail ?? ""}`.trim().slice(0, 8000),
      suggestedPromptZh: tr(
        `请分析这条工作台运行日志或错误信息，说明原因并给出解决方案。`,
        `Please analyze this workbench output log or error message, explain the cause, and suggest a fix.`
      ),
    });
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 min-w-0 overflow-hidden">
      <div
        className="px-3 py-1.5 border-b flex items-center justify-between gap-2 shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <SegmentedControl<"all" | "alerts">
          ariaLabel={tr("输出日志筛选", "Filter output logs")}
          value={filter}
          onChange={setFilter}
          options={[
            { id: "all", label: tr(`全部 (${toastHistory.length})`, `All (${toastHistory.length})`) },
            {
              id: "alerts",
              label:
                alertCount > 0
                  ? tr(`错误与警告 (${alertCount})`, `Errors & Warnings (${alertCount})`)
                  : tr("错误与警告", "Errors & Warnings"),
            },
          ]}
        />

        <button
          type="button"
          disabled={toastHistory.length === 0}
          onClick={clearToastHistory}
          className="rw-btn rw-btn-ghost py-0.5 px-2 text-caption"
        >
          <Trash2 className="w-3 h-3" />
          <span>{tr("清空", "Clear")}</span>
        </button>
      </div>

      <div
        className="flex-1 min-h-0 overflow-auto rw-scroll p-2.5 space-y-1.5 font-mono-code text-caption selectable"
        style={{ backgroundColor: "var(--bg-canvas)" }}
      >
        {visible.length === 0 ? (
          <div className="h-full min-h-[120px] flex flex-col items-center justify-center gap-1 font-sans text-[var(--text-muted)]">
            <Info className="w-5 h-5 opacity-60" />
            <div className="text-footnote text-[var(--text-secondary)]">{tr("暂无输出日志", "No output logs yet")}</div>
            <div className="text-caption">
              {tr(
                "工作台的所有通知、警告与完整报错信息会自动保留在这里，方便随时复制和排查。",
                "All workbench notifications, warnings, and full error details are kept here for easy copying and troubleshooting."
              )}
            </div>
          </div>
        ) : (
          [...visible].reverse().map((item) => {
            const Icon =
              item.tone === "error"
                ? XCircle
                : item.tone === "warn"
                  ? AlertTriangle
                  : item.tone === "success"
                    ? CheckCircle2
                    : Info;
            const color =
              item.tone === "error"
                ? "var(--status-err)"
                : item.tone === "warn"
                  ? "var(--status-warn)"
                  : item.tone === "success"
                    ? "var(--status-ok)"
                    : "var(--accent-cyan)";
            return (
              <div
                key={item.id}
                className="rounded-[var(--radius-sm)] border px-2.5 py-1.5 space-y-1"
                style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-[var(--text-muted)] tabular-nums shrink-0">{item.timestamp}</span>
                    <Icon className="w-3.5 h-3.5 shrink-0" style={{ color }} />
                    <span className="font-semibold text-[var(--text-primary)] truncate font-sans">
                      {item.title}
                    </span>
                  </div>
                  <div className="flex items-center gap-1 shrink-0 font-sans">
                    <button
                      type="button"
                      onClick={() => handleCopy(item)}
                      className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-micro"
                      title={tr("复制此条日志", "Copy log entry")}
                    >
                      {copiedId === item.id ? (
                        <Check className="w-3 h-3 text-[var(--status-ok)]" />
                      ) : (
                        <Copy className="w-3 h-3" />
                      )}
                    </button>
                    {(item.tone === "error" || item.tone === "warn") && (
                      <button
                        type="button"
                        onClick={() => handleAskAi(item)}
                        className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-micro text-[var(--accent-primary)]"
                        title={tr("发送给 AI 分析", "Ask AI to analyze")}
                      >
                        <Sparkles className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                </div>
                {item.detail && (
                  <pre className="m-0 pl-[72px] whitespace-pre-wrap break-words text-[var(--text-secondary)] leading-[1.5]">
                    {item.detail}
                  </pre>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
