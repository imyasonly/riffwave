import { useCallback, useEffect, useMemo, useState } from "react";
import { RefreshCw, Trash2 } from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { riffwaveApi } from "@/lib/riffwave-api";
import type { UsageRecordDto } from "@/types/riffwave";

type RangeKey = "today" | "7d" | "30d" | "all";

const RANGE_OPTIONS: Array<{ id: RangeKey; label: string }> = [
  { id: "today", label: "今天" },
  { id: "7d", label: "7 天" },
  { id: "30d", label: "30 天" },
  { id: "all", label: "全部" },
];

export function UsageTelemetryTab() {
  const { notify } = useWorkbench();
  const [records, setRecords] = useState<UsageRecordDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [range, setRange] = useState<RangeKey>("7d");
  const [statusFilter, setStatusFilter] = useState<"all" | "ok" | "fail">("all");
  const [confirmClear, setConfirmClear] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const list = await riffwaveApi.listUsage(300);
      setRecords(list);
    } catch {
      setRecords([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const filtered = useMemo(() => {
    const now = Date.now();
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    return records.filter((r) => {
      if (statusFilter === "ok" && !r.succeeded) return false;
      if (statusFilter === "fail" && r.succeeded) return false;
      if (range === "all") return true;
      const ts = Date.parse(r.timestamp);
      if (Number.isNaN(ts)) return true;
      if (range === "today") return ts >= startOfToday.getTime();
      const days = range === "7d" ? 7 : 30;
      return ts >= now - days * 86_400_000;
    });
  }, [records, range, statusFilter]);

  const stats = useMemo(() => {
    const total = filtered.length;
    const ok = filtered.filter((r) => r.succeeded).length;
    const totalTokens = filtered.reduce((sum, r) => sum + (r.totalTokens || 0), 0);
    const inputTokens = filtered.reduce((sum, r) => sum + (r.inputTokens || 0), 0);
    const outputTokens = filtered.reduce((sum, r) => sum + (r.outputTokens || 0), 0);
    const avgLatency =
      total > 0 ? Math.round(filtered.reduce((sum, r) => sum + (r.latencyMs || 0), 0) / total) : 0;
    const failovers = filtered.filter((r) => r.failoverAttempt > 0).length;
    const successRate = total > 0 ? Math.round((ok / total) * 100) : 0;

    const byProvider = new Map<string, { label: string; tokens: number; count: number; fails: number }>();
    for (const r of filtered) {
      const key = r.providerId || r.providerLabel || "unknown";
      const cur = byProvider.get(key) ?? {
        label: r.providerLabel || r.providerId || "未知",
        tokens: 0,
        count: 0,
        fails: 0,
      };
      cur.tokens += r.totalTokens || 0;
      cur.count += 1;
      if (!r.succeeded) cur.fails += 1;
      byProvider.set(key, cur);
    }
    const breakdown = Array.from(byProvider.entries())
      .map(([id, v]) => ({ id, ...v }))
      .sort((a, b) => b.tokens - a.tokens || b.count - a.count);

    return { total, ok, totalTokens, inputTokens, outputTokens, avgLatency, failovers, successRate, breakdown };
  }, [filtered]);

  const handleClear = async () => {
    try {
      await riffwaveApi.clearUsage();
      setRecords([]);
      setConfirmClear(false);
      notify("info", "已清空调用用量记录");
    } catch (err) {
      notify("error", "清空失败", err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex-1 overflow-y-auto rw-scroll p-5 space-y-4">
      {/* Toolbar */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div
          className="inline-flex items-center p-0.5 rounded-[var(--radius-sm)] border"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          {RANGE_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => setRange(opt.id)}
              className="px-2.5 py-1 rounded-[var(--radius-xs)] text-footnote cursor-pointer transition-colors"
              style={
                range === opt.id
                  ? {
                      backgroundColor: "var(--bg-elevated)",
                      color: "var(--text-primary)",
                      fontWeight: 600,
                    }
                  : { color: "var(--text-muted)" }
              }
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as "all" | "ok" | "fail")}
            className="rw-input py-1 text-footnote"
            aria-label="状态筛选"
          >
            <option value="all">全部状态</option>
            <option value="ok">仅成功</option>
            <option value="fail">仅失败</option>
          </select>

          <button
            type="button"
            disabled={loading}
            onClick={() => void load()}
            className="rw-btn py-1 px-2.5 text-footnote"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
            刷新
          </button>

          {records.length > 0 &&
            (confirmClear ? (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => void handleClear()}
                  className="rw-btn rw-btn-danger py-1 px-2.5 text-footnote"
                >
                  确认清空
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmClear(false)}
                  className="rw-btn rw-btn-ghost py-1 px-2 text-footnote"
                >
                  取消
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmClear(true)}
                className="rw-btn rw-btn-ghost py-1 px-2 text-footnote text-[var(--status-err)]"
              >
                <Trash2 className="w-3.5 h-3.5" />
                清空
              </button>
            ))}
        </div>
      </div>

      {/* KPI Row (Magpie Usage Style) */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {[
          {
            label: "调用次数",
            value: stats.total.toLocaleString(),
            sub: stats.failovers > 0 ? `含 ${stats.failovers} 次自动切换` : "本地直连与网关合计",
          },
          {
            label: "成功率",
            value: stats.total > 0 ? `${stats.successRate}%` : "—",
            sub: `${stats.ok} 成功 · ${stats.total - stats.ok} 失败`,
          },
          {
            label: "累计 TOKEN",
            value: stats.totalTokens.toLocaleString(),
            sub: `输入 ${stats.inputTokens.toLocaleString()} · 输出 ${stats.outputTokens.toLocaleString()}`,
          },
          {
            label: "平均延迟",
            value: stats.total > 0 ? `${stats.avgLatency} ms` : "—",
            sub: "端到端响应耗时",
          },
        ].map((card) => (
          <div
            key={card.label}
            className="rounded-[var(--radius-md)] border p-3.5"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div className="text-micro font-semibold text-[var(--text-muted)] tracking-wide">
              {card.label}
            </div>
            <div className="mt-1.5 text-display font-semibold font-mono-code tabular-nums text-[var(--text-primary)] leading-tight">
              {card.value}
            </div>
            <div className="mt-1 text-caption text-[var(--text-muted)] truncate">{card.sub}</div>
          </div>
        ))}
      </div>

      {/* Provider Share Bars */}
      {stats.breakdown.length > 0 && (
        <div
          className="rounded-[var(--radius-md)] border p-4 space-y-2.5"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <div className="text-footnote font-semibold text-[var(--text-secondary)]">
            各供应商消耗分布
          </div>
          <div className="space-y-2">
            {stats.breakdown.slice(0, 8).map((row) => {
              const pct =
                stats.totalTokens > 0
                  ? Math.max(2, Math.round((row.tokens / stats.totalTokens) * 100))
                  : stats.total > 0
                    ? Math.max(2, Math.round((row.count / stats.total) * 100))
                    : 0;
              return (
                <div key={row.id} className="space-y-1">
                  <div className="flex items-center justify-between gap-2 text-footnote">
                    <span className="font-medium text-[var(--text-primary)] truncate">{row.label}</span>
                    <span className="font-mono-code text-caption text-[var(--text-muted)] tabular-nums shrink-0">
                      {row.tokens.toLocaleString()} tok · {row.count} 次
                      {row.fails > 0 ? ` · ${row.fails} 失败` : ""}
                    </span>
                  </div>
                  <div
                    className="h-1.5 rounded-full overflow-hidden"
                    style={{ backgroundColor: "var(--bg-inset)" }}
                  >
                    <div
                      className="h-full rounded-full"
                      style={{
                        width: `${pct}%`,
                        backgroundColor: "var(--accent-primary)",
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Request Table */}
      <div
        className="rounded-[var(--radius-md)] border overflow-hidden"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div
          className="px-3.5 py-2 border-b text-footnote font-semibold text-[var(--text-secondary)] flex items-center justify-between"
          style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-elevated)" }}
        >
          <span>最近请求明细</span>
          <span className="font-mono-code text-caption text-[var(--text-muted)]">
            {filtered.length} 条
          </span>
        </div>

        {filtered.length === 0 ? (
          <div className="py-10 px-4 text-center text-footnote text-[var(--text-muted)]">
            当前时间范围内暂无调用记录。在 AI Studio 对话或通过本地网关发起请求后，用量会自动汇总在这里。
          </div>
        ) : (
          <div className="overflow-x-auto rw-scroll">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr
                  className="border-b text-micro text-[var(--text-muted)]"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  <th className="py-2 px-3 font-medium">时间</th>
                  <th className="py-2 px-3 font-medium">供应商</th>
                  <th className="py-2 px-3 font-medium">模型</th>
                  <th className="py-2 px-3 font-medium">协议</th>
                  <th className="py-2 px-3 font-medium text-right">Tokens</th>
                  <th className="py-2 px-3 font-medium text-right">耗时</th>
                  <th className="py-2 px-3 font-medium text-right">状态</th>
                </tr>
              </thead>
              <tbody>
                {filtered.slice(0, 80).map((r) => {
                  const timeStr = (() => {
                    const d = new Date(r.timestamp);
                    if (Number.isNaN(d.getTime())) return r.timestamp;
                    return d.toLocaleString([], {
                      month: "2-digit",
                      day: "2-digit",
                      hour: "2-digit",
                      minute: "2-digit",
                      second: "2-digit",
                      hour12: false,
                    });
                  })();
                  return (
                    <tr
                      key={r.id}
                      className="border-b last:border-b-0 text-caption hover:bg-[var(--bg-hover)]"
                      style={{ borderColor: "var(--border-subtle)" }}
                      title={r.errorMessage || undefined}
                    >
                      <td className="py-2 px-3 font-mono-code text-[var(--text-muted)] whitespace-nowrap">
                        {timeStr}
                      </td>
                      <td className="py-2 px-3 text-[var(--text-primary)] whitespace-nowrap">
                        {r.providerLabel || r.providerId}
                        {r.failoverAttempt > 0 && (
                          <span
                            className="ml-1.5 px-1 rounded-[var(--radius-xs)] text-micro"
                            style={{
                              backgroundColor: "var(--status-warn-soft)",
                              color: "var(--status-warn)",
                            }}
                          >
                            切换#{r.failoverAttempt}
                          </span>
                        )}
                      </td>
                      <td className="py-2 px-3 font-mono-code text-[var(--text-secondary)] max-w-[200px] truncate">
                        {r.upstreamModel || r.requestedModel}
                      </td>
                      <td className="py-2 px-3 font-mono-code text-[var(--text-muted)] whitespace-nowrap">
                        {r.clientProtocol.replace("_messages", "").replace("_chat", "")}
                        {" → "}
                        {r.upstreamProtocol.replace("_messages", "").replace("_chat", "")}
                      </td>
                      <td className="py-2 px-3 font-mono-code text-right tabular-nums text-[var(--text-primary)]">
                        {r.totalTokens.toLocaleString()}
                      </td>
                      <td className="py-2 px-3 font-mono-code text-right tabular-nums text-[var(--text-muted)]">
                        {r.latencyMs} ms
                      </td>
                      <td className="py-2 px-3 font-mono-code text-right whitespace-nowrap">
                        <span
                          className="px-1.5 py-0.5 rounded-[var(--radius-xs)] text-micro"
                          style={
                            r.succeeded
                              ? {
                                  backgroundColor: "var(--status-ok-soft)",
                                  color: "var(--status-ok)",
                                }
                              : {
                                  backgroundColor: "var(--status-err-soft)",
                                  color: "var(--status-err)",
                                }
                          }
                        >
                          {r.succeeded ? r.statusCode ?? "OK" : r.statusCode ?? "ERR"}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
