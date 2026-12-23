import { useId } from "react";
import {
  AlertTriangle,
  Box,
  Clock,
  Cpu,
  HardDrive,
  MemoryStick,
  RefreshCw,
  ScrollText,
  Sparkles,
} from "lucide-react";
import type { HostMetricsDto, HostProfileDto, LogStreamLine } from "@/types/riffwave";
import { WebPreviewNoticeCard } from "./OpsEmptyStates";

interface SmoothSparklineProps {
  values: number[];
  color?: string;
}

function SmoothSparkline({ values, color = "var(--accent-primary)" }: SmoothSparklineProps) {
  const gradId = useId();
  if (values.length < 2) return null;

  const width = 120;
  const height = 34;
  const padX = 3;
  const padY = 4;
  const maxVal = Math.max(100, ...values);
  const innerW = width - padX * 2;
  const innerH = height - padY * 2;

  const coords = values.map((v, i) => ({
    x: padX + (i / (values.length - 1)) * innerW,
    y: padY + innerH - (Math.max(0, v) / maxVal) * innerH,
  }));

  // Smooth cubic bezier path through data points
  let linePath = `M ${coords[0].x.toFixed(1)} ${coords[0].y.toFixed(1)}`;
  for (let i = 0; i < coords.length - 1; i++) {
    const p0 = coords[Math.max(0, i - 1)];
    const p1 = coords[i];
    const p2 = coords[i + 1];
    const p3 = coords[Math.min(coords.length - 1, i + 2)];

    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = Math.min(height - padY, Math.max(padY, p1.y + (p2.y - p0.y) / 6));
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = Math.min(height - padY, Math.max(padY, p2.y - (p3.y - p1.y) / 6));

    linePath += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }

  const last = coords[coords.length - 1];
  const first = coords[0];
  const areaPath = `${linePath} L ${last.x.toFixed(1)} ${(height - padY).toFixed(1)} L ${first.x.toFixed(1)} ${(height - padY).toFixed(1)} Z`;

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className="shrink-0 overflow-visible"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.26" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={areaPath} fill={`url(#${gradId})`} />
      <path
        d={linePath}
        fill="none"
        stroke={color}
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx={last.x} cy={last.y} r="2.6" fill={color} />
    </svg>
  );
}

function usageColor(pct: number, normalToken: string): string {
  if (pct >= 90) return "var(--status-err)";
  if (pct >= 78) return "var(--status-warn)";
  return normalToken;
}

export interface TelemetryCardsProps {
  metrics: HostMetricsDto;
}

export function TelemetryCardsGrid({ metrics }: TelemetryCardsProps) {
  const memPct = Math.min(100, Math.round((metrics.memUsedMb / Math.max(1, metrics.memTotalMb)) * 100));
  const diskPct = Math.min(100, Math.round((metrics.diskUsedGb / Math.max(1, metrics.diskTotalGb)) * 100));
  const cpuPct = Math.round(metrics.cpuUsagePercent);

  const cpuColor = usageColor(cpuPct, "var(--accent-primary)");
  const memColor = usageColor(memPct, "var(--accent-cyan)");
  const diskColor = usageColor(diskPct, "var(--accent-teal)");

  return (
    <div className="grid grid-cols-2 xl:grid-cols-4 gap-3">
      {/* 1. CPU + Smooth SVG Sparkline */}
      <div
        className="rounded-[var(--radius-md)] border p-3.5 flex flex-col justify-between gap-2.5 min-w-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-footnote font-medium text-[var(--text-muted)] flex items-center gap-1.5">
            <Cpu className="w-3.5 h-3.5" style={{ color: cpuColor }} />
            CPU 负载
          </span>
          <span
            className="rw-badge text-micro font-mono-code"
            style={{
              backgroundColor:
                cpuPct >= 90
                  ? "var(--status-err-soft)"
                  : cpuPct >= 78
                    ? "var(--status-warn-soft)"
                    : "var(--status-ok-soft)",
              color:
                cpuPct >= 90
                  ? "var(--status-err)"
                  : cpuPct >= 78
                    ? "var(--status-warn)"
                    : "var(--status-ok)",
            }}
          >
            {cpuPct >= 90 ? "高负载" : cpuPct >= 78 ? "偏高" : "正常"}
          </span>
        </div>

        <div className="flex items-end justify-between gap-2">
          <div className="text-display font-semibold font-mono-code tabular-nums leading-none text-[var(--text-primary)]">
            {metrics.cpuUsagePercent.toFixed(1)}
            <span className="text-footnote font-normal text-[var(--text-muted)] ml-0.5">%</span>
          </div>
          <SmoothSparkline values={metrics.cpuHistory} color={cpuColor} />
        </div>
      </div>

      {/* 2. Memory Progress Bar */}
      <div
        className="rounded-[var(--radius-md)] border p-3.5 flex flex-col justify-between gap-2.5 min-w-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-footnote font-medium text-[var(--text-muted)] flex items-center gap-1.5">
            <MemoryStick className="w-3.5 h-3.5" style={{ color: memColor }} />
            内存占用
          </span>
          <span className="text-caption font-mono-code tabular-nums font-medium" style={{ color: memColor }}>
            {memPct}%
          </span>
        </div>

        <div className="space-y-2">
          <div className="text-display font-semibold font-mono-code tabular-nums leading-none text-[var(--text-primary)]">
            {(metrics.memUsedMb / 1024).toFixed(1)}
            <span className="text-footnote font-normal text-[var(--text-muted)] ml-1">
              / {(metrics.memTotalMb / 1024).toFixed(1)} GB
            </span>
          </div>
          <div className="h-1.5 rounded-full overflow-hidden" style={{ backgroundColor: "var(--bg-hover)" }}>
            <div
              className="h-full rounded-full"
              style={{
                width: `${memPct}%`,
                backgroundColor: memColor,
                transition: "width 240ms var(--ease-out)",
              }}
            />
          </div>
        </div>
      </div>

      {/* 3. Disk Mount Progress Bar */}
      <div
        className="rounded-[var(--radius-md)] border p-3.5 flex flex-col justify-between gap-2.5 min-w-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center justify-between gap-2 min-w-0">
          <span className="text-footnote font-medium text-[var(--text-muted)] flex items-center gap-1.5 truncate">
            <HardDrive className="w-3.5 h-3.5 shrink-0" style={{ color: diskColor }} />
            <span className="truncate">磁盘 ({metrics.diskMount})</span>
          </span>
          <span className="text-caption font-mono-code tabular-nums font-medium shrink-0" style={{ color: diskColor }}>
            {diskPct}%
          </span>
        </div>

        <div className="space-y-2">
          <div className="text-display font-semibold font-mono-code tabular-nums leading-none text-[var(--text-primary)]">
            {metrics.diskUsedGb}
            <span className="text-footnote font-normal text-[var(--text-muted)] ml-1">
              / {metrics.diskTotalGb} GB
            </span>
          </div>
          <div className="h-1.5 rounded-full overflow-hidden" style={{ backgroundColor: "var(--bg-hover)" }}>
            <div
              className="h-full rounded-full"
              style={{
                width: `${diskPct}%`,
                backgroundColor: diskColor,
                transition: "width 240ms var(--ease-out)",
              }}
            />
          </div>
        </div>
      </div>

      {/* 4. Load Avg & Uptime */}
      <div
        className="rounded-[var(--radius-md)] border p-3.5 flex flex-col justify-between gap-2.5 min-w-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-footnote font-medium text-[var(--text-muted)] flex items-center gap-1.5">
            <Clock className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
            系统负载与运行时间
          </span>
        </div>

        <div className="space-y-1">
          <div className="text-title font-semibold font-mono-code tabular-nums text-[var(--text-primary)] truncate">
            {metrics.loadAvg.map((n) => n.toFixed(2)).join(" / ")}
          </div>
          <div className="flex items-center justify-between gap-2 text-caption text-[var(--text-muted)]">
            <span className="truncate">运行 {metrics.uptimeHuman}</span>
            <span className="font-mono-code tabular-nums text-caption text-[var(--text-muted)] shrink-0">
              {metrics.collectedAt}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

interface MetricsViewProps {
  host: HostProfileDto;
  isTauri: boolean;
  metrics: HostMetricsDto | null;
  loadingMetrics: boolean;
  metricsError: string | null;
  logs: LogStreamLine[];
  onRefreshMetrics: () => void;
  onInspectContainerLogs: (containerName: string) => void;
  onSendErrorsToAi: () => void;
  onGoToDeploy: () => void;
  onEditHost: () => void;
}

export function MetricsView({
  host,
  isTauri,
  metrics,
  loadingMetrics,
  metricsError,
  logs,
  onRefreshMetrics,
  onInspectContainerLogs,
  onSendErrorsToAi,
  onGoToDeploy,
  onEditHost,
}: MetricsViewProps) {
  const errorLogs = logs.filter((l) => l.level === "error");

  if (!metrics) {
    if (!isTauri) {
      return (
        <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-6 flex items-center justify-center">
          <WebPreviewNoticeCard
            featureTitle="纯 Rust 无侵入服务器探针"
            featureDescription="实时 CPU / 内存 / 磁盘遥测与 Docker 容器状态通过纯 Rust russh 通道直接从目标服务器采集，需要在 Tauri 桌面端应用中运行。"
            hostLabel={`${host.username}@${host.host}:${host.port}`}
            onGoToDeploy={onGoToDeploy}
            onEditHost={onEditHost}
          />
        </div>
      );
    }

    return (
      <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-6 flex items-center justify-center">
        <div
          className="w-full max-w-[460px] rounded-[var(--radius-lg)] border p-6 text-center space-y-4"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <div
            className="w-10 h-10 rounded-[var(--radius-md)] border mx-auto flex items-center justify-center"
            style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-default)" }}
          >
            <Cpu className="w-5 h-5 text-[var(--text-muted)]" />
          </div>
          <div className="space-y-1">
            <h3 className="text-body font-semibold text-[var(--text-primary)] m-0">
              {loadingMetrics ? "正在通过 russh 采集服务器指标..." : "暂未获取到服务器实时指标"}
            </h3>
            <p className="text-footnote text-[var(--text-muted)] m-0 leading-relaxed">
              {metricsError
                ? metricsError
                : `目标节点 ${host.username}@${host.host}:${host.port} 当前无可用探针快照。`}
            </p>
          </div>
          <div className="flex items-center justify-center gap-2">
            <button
              type="button"
              disabled={loadingMetrics}
              onClick={onRefreshMetrics}
              className="rw-btn rw-btn-primary"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingMetrics ? "animate-spin" : ""}`} />
              {loadingMetrics ? "采集中..." : "重新采集指标"}
            </button>
            <button type="button" onClick={onEditHost} className="rw-btn">
              检查连接配置
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-4 space-y-4">
      <div className="max-w-[1160px] mx-auto space-y-4">
        {/* 4 Telemetry Cards */}
        <TelemetryCardsGrid metrics={metrics} />

        {/* Live Error Callout — ONLY shown when real error logs exist */}
        {errorLogs.length > 0 && (
          <div
            className="rounded-[var(--radius-md)] border p-3.5 space-y-2.5"
            style={{
              backgroundColor: "var(--status-err-soft)",
              borderColor: "var(--status-err)",
            }}
          >
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div className="flex items-center gap-2 min-w-0">
                <AlertTriangle className="w-4 h-4 text-[var(--status-err)] shrink-0" />
                <span className="text-body-sm font-semibold text-[var(--status-err)] truncate">
                  检测到 {errorLogs.length} 条实时错误日志（
                  {Array.from(new Set(errorLogs.map((l) => l.service))).slice(0, 3).join(" / ")}）
                </span>
              </div>
              <button
                type="button"
                onClick={onSendErrorsToAi}
                className="rw-btn rw-btn-primary text-footnote py-1 px-2.5 shrink-0"
              >
                <Sparkles className="w-3.5 h-3.5" />
                选定报错回传 AI 修复
              </button>
            </div>
            <pre
              className="p-2.5 rounded-[var(--radius-sm)] font-mono-code text-footnote leading-relaxed overflow-x-auto selectable m-0"
              style={{
                backgroundColor: "var(--bg-elevated)",
                color: "var(--status-err)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              {errorLogs
                .slice(0, 4)
                .map((l) => `[${l.timestamp}] [${l.service}] ${l.text}`)
                .join("\n")}
            </pre>
          </div>
        )}

        {/* Docker Containers Table */}
        <div
          className="rounded-[var(--radius-md)] border overflow-hidden"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <div
            className="px-4 py-2.5 border-b flex items-center justify-between gap-2"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
          >
            <span className="text-body-sm font-semibold text-[var(--text-primary)] flex items-center gap-2">
              <Box className="w-4 h-4 text-[var(--accent-cyan)]" />
              Docker 容器实例
              <span className="text-caption font-mono-code tabular-nums text-[var(--text-muted)] font-normal">
                ({metrics.containers.length})
              </span>
            </span>
            <span className="text-caption font-mono-code tabular-nums text-[var(--text-muted)]">
              docker ps · {metrics.collectedAt}
            </span>
          </div>

          {metrics.containers.length === 0 ? (
            <div className="px-4 py-8 text-center text-footnote text-[var(--text-muted)]">
              未检测到运行中的 Docker 容器（或当前账户无 Docker 访问权限）。
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr
                    className="border-b text-caption font-medium text-[var(--text-muted)]"
                    style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-inset)" }}
                  >
                    <th className="py-2 px-4 font-medium">容器与镜像</th>
                    <th className="py-2 px-3 font-medium">状态</th>
                    <th className="py-2 px-3 font-medium">CPU / 内存</th>
                    <th className="py-2 px-3 font-medium hidden xl:table-cell">端口映射</th>
                    <th className="py-2 px-4 font-medium text-right">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {metrics.containers.map((c) => {
                    const stateDot =
                      c.state === "running"
                        ? "var(--status-ok)"
                        : c.state === "restarting"
                          ? "var(--status-err)"
                          : "var(--text-muted)";
                    const badgeStyle =
                      c.state === "running"
                        ? { backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }
                        : c.state === "restarting"
                          ? { backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }
                          : { backgroundColor: "var(--bg-inset)", color: "var(--text-muted)" };

                    return (
                      <tr
                        key={c.id}
                        className="border-b last:border-b-0 hover:bg-[var(--bg-hover)] transition-colors text-footnote"
                        style={{ borderColor: "var(--border-subtle)" }}
                      >
                        <td className="py-2.5 px-4 max-w-[260px]">
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              className="w-2 h-2 rounded-full shrink-0"
                              style={{ backgroundColor: stateDot }}
                            />
                            <div className="min-w-0">
                              <div className="font-mono-code font-medium text-[var(--text-primary)] truncate">
                                {c.name}
                              </div>
                              <div className="font-mono-code text-caption text-[var(--text-muted)] truncate">
                                {c.image}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <span className="rw-badge font-mono-code text-caption" style={badgeStyle}>
                            {c.status}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap font-mono-code tabular-nums text-footnote text-[var(--text-secondary)]">
                          {c.cpuPercent || c.memUsage
                            ? `${c.cpuPercent ?? "—"} · ${c.memUsage ?? "—"}`
                            : "—"}
                        </td>
                        <td className="py-2.5 px-3 font-mono-code tabular-nums text-caption text-[var(--text-muted)] hidden xl:table-cell max-w-[200px] truncate">
                          {c.ports || "—"}
                        </td>
                        <td className="py-2.5 px-4 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => onInspectContainerLogs(c.name)}
                            className="rw-btn py-1 px-2.5 text-footnote"
                          >
                            <ScrollText className="w-3 h-3" />
                            查看日志
                          </button>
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
    </div>
  );
}
