import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Box,
  Check,
  Clock,
  Copy,
  Cpu,
  Folder,
  HardDrive,
  MemoryStick,
  Network,
  Play,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Search,
  Sparkles,
  Square,
  Terminal,
  Trash2,
} from "lucide-react";
import { formatBytes } from "@/lib/syntax";
import { useI18n } from "@/lib/i18n";
import type {
  HostMetricsDto,
  HostProfileDto,
  LogStreamLine,
  RemoteProcessDto,
} from "@/types/riffwave";
import {
  SegmentedTabs,
  WebPreviewNoticeCard,
  type SegmentedTabItem,
} from "./OpsEmptyStates";
import {
  resolveAvailableOverviewTabs,
  sanitizeOverviewDetailTab,
  type OverviewDetailTab,
} from "./overviewTabs";

interface SmoothSparklineProps {
  values: number[];
  color?: string;
  fixedMax?: number;
}

function SmoothSparkline({ values, color = "var(--accent-primary)", fixedMax }: SmoothSparklineProps) {
  const gradId = useId();
  if (values.length < 2) return null;

  const width = 112;
  const height = 32;
  const padX = 2;
  const padY = 4;
  const maxVal = Math.max(fixedMax ?? 1, ...values);
  const innerW = width - padX * 2;
  const innerH = height - padY * 2;

  const coords = values.map((v, i) => ({
    x: padX + (i / (values.length - 1)) * innerW,
    y: padY + innerH - (Math.max(0, v) / maxVal) * innerH,
  }));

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
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="shrink-0 overflow-visible" aria-hidden="true">
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.24" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={areaPath} fill={`url(#${gradId})`} />
      <path d={linePath} fill="none" stroke={color} strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={last.x} cy={last.y} r="2.4" fill={color} />
    </svg>
  );
}

function usageColor(pct: number, normalToken: string): string {
  if (pct >= 90) return "var(--status-err)";
  if (pct >= 78) return "var(--status-warn)";
  return normalToken;
}

type ProcSortKey = "cpu" | "mem" | "rss" | "pid";

interface MetricsViewProps {
  host: HostProfileDto;
  isTauri: boolean;
  metrics: HostMetricsDto | null;
  loadingMetrics: boolean;
  metricsError: string | null;
  processes: RemoteProcessDto[];
  loadingProcesses: boolean;
  pollIntervalMs: number;
  onChangePollInterval: (ms: number) => void;
  logs: LogStreamLine[];
  onRefreshMetrics: () => void;
  onRefreshProcesses: () => void;
  onLoadContainerStats?: () => void;
  onKillProcess: (pid: number, force: boolean) => Promise<void>;
  onContainerAction: (containerName: string, action: "restart" | "start" | "stop") => Promise<void>;
  onInspectContainerLogs: (containerName: string) => void;
  onOpenTerminal?: () => void;
  onOpenLogs?: () => void;
  onOpenSftp?: () => void;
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
  processes,
  loadingProcesses,
  pollIntervalMs,
  onChangePollInterval,
  logs,
  onRefreshMetrics,
  onRefreshProcesses,
  onLoadContainerStats,
  onKillProcess,
  onContainerAction,
  onInspectContainerLogs,
  onOpenTerminal,
  onOpenLogs,
  onOpenSftp,
  onSendErrorsToAi,
  onGoToDeploy,
  onEditHost,
}: MetricsViewProps) {
  const { tr } = useI18n();
  const [procSort, setProcSort] = useState<{ key: ProcSortKey; dir: "asc" | "desc" }>({
    key: "cpu",
    dir: "desc",
  });
  const [procFilter, setProcFilter] = useState("");
  const [containerFilter, setContainerFilter] = useState("");
  const [confirmKillPid, setConfirmKillPid] = useState<number | null>(null);
  const [busyContainer, setBusyContainer] = useState<string | null>(null);
  const [copiedPid, setCopiedPid] = useState<number | null>(null);
  const [detailTab, setDetailTab] = useState<OverviewDetailTab>("processes");
  const loadedStatsKeyRef = useRef<string>("");

  const containerCount = metrics?.containers.length ?? 0;

  useEffect(() => {
    setConfirmKillPid(null);
    setProcFilter("");
    setContainerFilter("");
    setCopiedPid(null);
    setBusyContainer(null);
  }, [host.id]);

  useEffect(() => {
    setDetailTab((cur) => sanitizeOverviewDetailTab(cur, containerCount));
  }, [host.id, containerCount]);

  const activeDetailTab = sanitizeOverviewDetailTab(detailTab, containerCount);

  // Lazy-load blocking `docker stats --no-stream` only when user views the Docker tab.
  useEffect(() => {
    if (!isTauri || !metrics || activeDetailTab !== "containers" || metrics.containers.length === 0) {
      return;
    }
    const key = `${host.id}:${metrics.collectedAt}`;
    if (loadedStatsKeyRef.current === key) return;
    const hasAnyStat = metrics.containers.some((c) => Boolean(c.cpuPercent || c.memUsage));
    if (hasAnyStat) {
      loadedStatsKeyRef.current = key;
      return;
    }
    loadedStatsKeyRef.current = key;
    onLoadContainerStats?.();
  }, [isTauri, host.id, metrics, activeDetailTab, onLoadContainerStats]);

  const errorLogs = logs.filter((l) => l.level === "error");

  const filteredContainers = useMemo(() => {
    const list = metrics?.containers ?? [];
    const q = containerFilter.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.image.toLowerCase().includes(q) ||
        (c.ports ?? "").toLowerCase().includes(q)
    );
  }, [metrics?.containers, containerFilter]);

  const runningContainerCount = useMemo(
    () => (metrics?.containers ?? []).filter((c) => c.state === "running").length,
    [metrics?.containers]
  );

  const maxProcCpu = useMemo(
    () => Math.max(10, ...processes.map((p) => p.cpuPercent)),
    [processes]
  );
  const maxProcRss = useMemo(
    () => Math.max(1024, ...processes.map((p) => p.rssKb)),
    [processes]
  );

  const sortedProcesses = useMemo(() => {
    const q = procFilter.trim().toLowerCase();
    const list = q
      ? processes.filter(
          (p) =>
            String(p.pid).includes(q) ||
            p.user.toLowerCase().includes(q) ||
            p.command.toLowerCase().includes(q) ||
            p.ports.some((pt) => pt.includes(q))
        )
      : processes;
    const factor = procSort.dir === "asc" ? 1 : -1;
    return [...list].sort((a, b) => {
      switch (procSort.key) {
        case "pid":
          return factor * (a.pid - b.pid);
        case "mem":
          return factor * (a.memPercent - b.memPercent);
        case "rss":
          return factor * (a.rssKb - b.rssKb);
        default:
          return factor * (a.cpuPercent - b.cpuPercent);
      }
    });
  }, [processes, procFilter, procSort]);

  const toggleSort = (key: ProcSortKey) => {
    setProcSort((prev) =>
      prev.key === key ? { key, dir: prev.dir === "asc" ? "desc" : "asc" } : { key, dir: "desc" }
    );
  };

  if (!metrics) {
    if (!isTauri) {
      return (
        <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-6 flex items-center justify-center">
          <WebPreviewNoticeCard
            featureTitle={tr("纯 Rust 无侵入服务器探针", "Agentless Rust Server Telemetry")}
            featureDescription={tr(
              "实时 CPU / 内存 / Swap / 网络吞吐 / 多磁盘 / 进程与端口 / Docker 实时统计均通过纯 Rust russh 通道无侵入采集，需在 Tauri 桌面端运行。",
              "Live CPU, memory, swap, network throughput, disk mounts, processes/ports, and Docker stats are collected agentlessly over native Rust russh. Run in the Tauri desktop app."
            )}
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
              {loadingMetrics
                ? tr("正在通过 russh 采集服务器指标...", "Collecting server metrics via russh...")
                : tr("暂未获取到服务器实时指标", "No live server metrics yet")}
            </h3>
            <p className="text-footnote text-[var(--text-muted)] m-0 leading-relaxed">
              {metricsError ||
                tr(
                  `目标节点 ${host.username}@${host.host}:${host.port} 当前无可用探针快照。`,
                  `No telemetry snapshot available yet for ${host.username}@${host.host}:${host.port}.`
                )}
            </p>
          </div>
          <div className="flex items-center justify-center gap-2">
            <button type="button" disabled={loadingMetrics} onClick={onRefreshMetrics} className="rw-btn rw-btn-primary">
              <RefreshCw className={`w-3.5 h-3.5 ${loadingMetrics ? "animate-spin" : ""}`} />
              {loadingMetrics ? tr("采集中...", "Collecting...") : tr("采集实时指标", "Collect Metrics")}
            </button>
            <button type="button" onClick={onEditHost} className="rw-btn">
              {tr("检查连接配置", "Check Connection")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const memPct = Math.min(100, Math.round((metrics.memUsedMb / Math.max(1, metrics.memTotalMb)) * 100));
  const swapPct = metrics.swapTotalMb
    ? Math.min(100, Math.round(((metrics.swapUsedMb ?? 0) / Math.max(1, metrics.swapTotalMb)) * 100))
    : 0;
  const cpuPct = Math.round(metrics.cpuUsagePercent);
  const cpuColor = usageColor(cpuPct, "var(--accent-primary)");
  const memColor = usageColor(memPct, "var(--accent-cyan)");
  const disks = metrics.disks?.length
    ? metrics.disks
    : [{ filesystem: "", mountPoint: metrics.diskMount, usedGb: metrics.diskUsedGb, totalGb: metrics.diskTotalGb, usedPercent: Math.round((metrics.diskUsedGb / Math.max(1, metrics.diskTotalGb)) * 100) }];
  const rootDisk = disks.find((d) => d.mountPoint === "/") ?? disks[0];

  const detailTabItems: SegmentedTabItem<OverviewDetailTab>[] = resolveAvailableOverviewTabs(
    metrics.containers.length
  ).map((tabId) => {
    if (tabId === "containers") {
      return {
        id: "containers",
        label: tr("Docker 容器", "Docker Containers"),
        icon: Box,
        badge: metrics.containers.length,
        badgeTone: "neutral",
      };
    }
    if (tabId === "disks") {
      return {
        id: "disks",
        label: tr("磁盘挂载", "Disk Mounts"),
        icon: HardDrive,
        badge: disks.length,
        badgeTone: "neutral",
      };
    }
    return {
      id: "processes",
      label: tr("进程与端口", "Processes & Ports"),
      icon: Activity,
      badge: processes.length,
      badgeTone: "neutral",
    };
  });

  const handleContainer = async (name: string, action: "restart" | "start" | "stop") => {
    setBusyContainer(`${name}:${action}`);
    try {
      await onContainerAction(name, action);
    } finally {
      setBusyContainer(null);
    }
  };

  return (
    <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-4 flex flex-col">
      <div className="w-full flex-1 flex flex-col min-h-0 gap-3.5">
        {/* Unified Server Hero Header */}
        <div
          className="rounded-[var(--radius-md)] border p-3.5 flex items-center justify-between gap-3 flex-wrap shrink-0"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <div className="space-y-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span
                className="w-2.5 h-2.5 rounded-full shrink-0"
                style={{
                  backgroundColor:
                    host.status === "online"
                      ? "var(--status-ok)"
                      : host.status === "degraded"
                        ? "var(--status-warn)"
                        : "var(--status-err)",
                }}
              />
              <span className="text-body font-semibold text-[var(--text-primary)]">{host.name}</span>
              <span className="text-caption font-mono-code text-[var(--text-muted)]">
                {host.username}@{host.host}:{host.port}
              </span>
              {typeof host.latencyMs === "number" && (
                <span
                  className="px-1.5 py-0.5 rounded text-micro font-mono-code tabular-nums"
                  style={{ backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }}
                >
                  {host.latencyMs}ms
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 flex-wrap text-caption font-mono-code text-[var(--text-muted)]">
              {metrics.systemInfo ? (
                <>
                  <span className="font-sans text-[var(--text-secondary)]">
                    {metrics.systemInfo.osName || metrics.systemInfo.kernel}
                  </span>
                  {metrics.systemInfo.cpuCores > 0 && <span>· {metrics.systemInfo.cpuCores} Cores</span>}
                  {metrics.systemInfo.arch && <span>· {metrics.systemInfo.arch}</span>}
                  {metrics.systemInfo.ipAddresses && (
                    <span>· {metrics.systemInfo.ipAddresses.split(/\s+/)[0]}</span>
                  )}
                </>
              ) : (
                <span>{tr(`采样时间 ${metrics.collectedAt}`, `Sampled at ${metrics.collectedAt}`)}</span>
              )}
              <span>· {tr(`运行 ${metrics.uptimeHuman}`, `Up ${metrics.uptimeHuman}`)}</span>
              {rootDisk && (
                <span className="tabular-nums">
                  · {tr(`根磁盘 ${Math.round(rootDisk.usedPercent)}%`, `Root disk ${Math.round(rootDisk.usedPercent)}%`)}
                </span>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1.5 flex-wrap shrink-0">
            {onOpenTerminal && (
              <button type="button" onClick={onOpenTerminal} className="rw-btn py-1 px-2.5 text-caption">
                <Terminal className="w-3.5 h-3.5" />
                {tr("SSH 终端", "SSH Terminal")}
              </button>
            )}
            {onOpenSftp && (
              <button type="button" onClick={onOpenSftp} className="rw-btn py-1 px-2.5 text-caption">
                <Folder className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                {tr("SFTP 文件", "SFTP Files")}
              </button>
            )}
            {onOpenLogs && (
              <button type="button" onClick={onOpenLogs} className="rw-btn py-1 px-2.5 text-caption">
                <ScrollText className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />
                {tr("日志中心", "Logs")}
              </button>
            )}
            <label className="flex items-center gap-1.5 text-caption text-[var(--text-muted)] pl-1">
              <span>{tr("自动采样", "Auto-poll")}</span>
              <select
                value={pollIntervalMs}
                onChange={(e) => onChangePollInterval(Number(e.target.value))}
                className="rw-input py-0.5 px-2 text-caption font-mono-code"
              >
                <option value={0}>{tr("关闭", "Off")}</option>
                <option value={3000}>3s</option>
                <option value={5000}>5s</option>
                <option value={10000}>10s</option>
              </select>
            </label>
          </div>
        </div>

        {/* 4 Telemetry Cards */}
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
          {/* CPU */}
          <div className="rounded-[var(--radius-md)] border p-3.5 flex flex-col justify-between gap-2.5" style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}>
            <div className="flex items-center justify-between gap-2">
              <span className="text-footnote font-medium text-[var(--text-muted)] flex items-center gap-1.5">
                <Cpu className="w-3.5 h-3.5" style={{ color: cpuColor }} />
                {tr("CPU 负载", "CPU Load")}
              </span>
              <span className="rw-badge text-micro font-mono-code" style={{ backgroundColor: cpuPct >= 90 ? "var(--status-err-soft)" : cpuPct >= 78 ? "var(--status-warn-soft)" : "var(--status-ok-soft)", color: cpuPct >= 90 ? "var(--status-err)" : cpuPct >= 78 ? "var(--status-warn)" : "var(--status-ok)" }}>
                {cpuPct >= 90 ? tr("高负载", "High") : cpuPct >= 78 ? tr("偏高", "Elevated") : tr("正常", "Normal")}
              </span>
            </div>
            <div className="flex items-end justify-between gap-2">
              <div className="text-display font-semibold font-mono-code tabular-nums leading-none text-[var(--text-primary)]">
                {metrics.cpuUsagePercent.toFixed(1)}<span className="text-footnote font-normal text-[var(--text-muted)] ml-0.5">%</span>
              </div>
              <SmoothSparkline values={metrics.cpuHistory} color={cpuColor} fixedMax={100} />
            </div>
          </div>

          {/* RAM + Swap */}
          <div className="rounded-[var(--radius-md)] border p-3.5 flex flex-col justify-between gap-2" style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}>
            <div className="flex items-center justify-between gap-2">
              <span className="text-footnote font-medium text-[var(--text-muted)] flex items-center gap-1.5">
                <MemoryStick className="w-3.5 h-3.5" style={{ color: memColor }} />
                {tr("内存 / Swap", "Memory / Swap")}
              </span>
              <span className="text-caption font-mono-code tabular-nums font-medium" style={{ color: memColor }}>{memPct}%</span>
            </div>
            <div className="space-y-1.5">
              <div className="flex items-end justify-between gap-2">
                <div className="text-display font-semibold font-mono-code tabular-nums leading-none text-[var(--text-primary)]">
                  {(metrics.memUsedMb / 1024).toFixed(1)}
                  <span className="text-footnote font-normal text-[var(--text-muted)] ml-1">/ {(metrics.memTotalMb / 1024).toFixed(1)} GB</span>
                </div>
                {metrics.memHistory && metrics.memHistory.length >= 2 && (
                  <SmoothSparkline values={metrics.memHistory} color={memColor} fixedMax={100} />
                )}
              </div>
              <div className="h-1.5 rounded-full overflow-hidden" style={{ backgroundColor: "var(--bg-hover)" }}>
                <div className="h-full rounded-full" style={{ width: `${memPct}%`, backgroundColor: memColor, transition: "width 240ms var(--ease-out)" }} />
              </div>
              {(metrics.swapTotalMb ?? 0) > 0 && (
                <div className="text-micro font-mono-code tabular-nums text-[var(--text-muted)]">
                  Swap {metrics.swapUsedMb ?? 0} / {metrics.swapTotalMb} MB ({swapPct}%)
                </div>
              )}
            </div>
          </div>

          {/* Network RX/TX */}
          <div className="rounded-[var(--radius-md)] border p-3.5 flex flex-col justify-between gap-2" style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}>
            <div className="flex items-center justify-between gap-2">
              <span className="text-footnote font-medium text-[var(--text-muted)] flex items-center gap-1.5">
                <Network className="w-3.5 h-3.5 text-[var(--accent-teal)]" />
                {tr("网络实时吞吐", "Network Throughput")}
              </span>
            </div>
            <div className="flex items-end justify-between gap-2">
              <div className="space-y-0.5 font-mono-code tabular-nums text-footnote">
                <div className="flex items-center gap-1 text-[var(--status-ok)]">
                  <ArrowDown className="w-3 h-3" />
                  <span>{formatBytes(metrics.netRxBps ?? 0)}/s</span>
                </div>
                <div className="flex items-center gap-1 text-[var(--accent-cyan)]">
                  <ArrowUp className="w-3 h-3" />
                  <span>{formatBytes(metrics.netTxBps ?? 0)}/s</span>
                </div>
              </div>
              <SmoothSparkline values={metrics.netRxHistory ?? []} color="var(--status-ok)" />
            </div>
          </div>

          {/* Load Avg & Uptime */}
          <div className="rounded-[var(--radius-md)] border p-3.5 flex flex-col justify-between gap-2" style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}>
            <span className="text-footnote font-medium text-[var(--text-muted)] flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
              {tr("系统负载与运行时间", "Load Avg & Uptime")}
            </span>
            <div className="space-y-1">
              <div className="text-title font-semibold font-mono-code tabular-nums text-[var(--text-primary)] truncate">
                {metrics.loadAvg.map((n) => n.toFixed(2)).join(" / ")}
              </div>
              <div className="flex items-center justify-between gap-2 text-caption text-[var(--text-muted)]">
                <span className="truncate">{tr(`运行 ${metrics.uptimeHuman}`, `Up ${metrics.uptimeHuman}`)}</span>
                <span className="font-mono-code tabular-nums shrink-0">{metrics.collectedAt}</span>
              </div>
            </div>
          </div>
        </div>

        {/* Live Error Callout */}
        {errorLogs.length > 0 && (
          <div className="rounded-[var(--radius-md)] border p-3.5 space-y-2.5" style={{ backgroundColor: "var(--status-err-soft)", borderColor: "var(--status-err)" }}>
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div className="flex items-center gap-2 min-w-0">
                <AlertTriangle className="w-4 h-4 text-[var(--status-err)] shrink-0" />
                <span className="text-body-sm font-semibold text-[var(--status-err)] truncate">
                  {tr(`检测到 ${errorLogs.length} 条实时错误日志`, `${errorLogs.length} live error log(s) detected`)}
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {onOpenLogs && (
                  <button type="button" onClick={onOpenLogs} className="rw-btn text-footnote py-1 px-2.5 shrink-0">
                    <ScrollText className="w-3.5 h-3.5" />
                    {tr("打开日志中心", "Open Logs")}
                  </button>
                )}
                <button type="button" onClick={onSendErrorsToAi} className="rw-btn rw-btn-primary text-footnote py-1 px-2.5 shrink-0">
                  <Sparkles className="w-3.5 h-3.5" />
                  {tr("回传 AI 修复", "Fix with AI")}
                </button>
              </div>
            </div>
            <pre className="p-2.5 rounded-[var(--radius-sm)] font-mono-code text-footnote leading-relaxed overflow-x-auto selectable m-0" style={{ backgroundColor: "var(--bg-elevated)", color: "var(--status-err)", border: "1px solid var(--border-subtle)" }}>
              {errorLogs.slice(0, 4).map((l) => `[${l.timestamp}] [${l.service}] ${l.text}`).join("\n")}
            </pre>
          </div>
        )}

        {/* Tabbed Detail Section: Processes & Ports / Docker Containers (conditional) / Disk Mounts */}
        <div className="flex-1 min-h-[320px] flex flex-col rounded-[var(--radius-md)] border overflow-hidden" style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}>
          <div className="px-3.5 py-2 border-b flex items-center justify-between gap-2 flex-wrap shrink-0" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}>
            <SegmentedTabs
              items={detailTabItems}
              activeId={activeDetailTab}
              onChange={setDetailTab}
              ariaLabel={tr("服务器详情标签", "Server detail tabs")}
            />

            {activeDetailTab === "processes" && (
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={procFilter}
                  onChange={(e) => setProcFilter(e.target.value)}
                  placeholder={tr("搜索进程名 / PID / 端口...", "Filter process / PID / port...")}
                  className="rw-input py-0.5 px-2 w-[180px] text-caption"
                />
                <button type="button" disabled={loadingProcesses} onClick={onRefreshProcesses} className="rw-btn py-0.5 px-2 text-caption">
                  <RefreshCw className={`w-3 h-3 ${loadingProcesses ? "animate-spin" : ""}`} />
                  {tr("采集进程", "Refresh")}
                </button>
              </div>
            )}

            {activeDetailTab === "containers" && (
              <div className="flex items-center gap-2.5">
                <span className="text-caption font-mono-code tabular-nums text-[var(--text-muted)]">
                  {tr(
                    `运行 ${runningContainerCount} / 共 ${metrics.containers.length}`,
                    `${runningContainerCount} running / ${metrics.containers.length} total`
                  )}
                </span>
                <div className="relative">
                  <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={containerFilter}
                    onChange={(e) => setContainerFilter(e.target.value)}
                    placeholder={tr("筛选容器名、镜像或端口...", "Filter name, image, or port...")}
                    className="rw-input pl-6 pr-2 py-0.5 w-[180px] text-caption"
                  />
                </div>
              </div>
            )}

            {activeDetailTab === "disks" && (
              <span className="text-caption font-mono-code tabular-nums text-[var(--text-muted)]">
                {tr(`共 ${disks.length} 个挂载点`, `${disks.length} mount(s)`)}
              </span>
            )}
          </div>

          {activeDetailTab === "containers" && metrics.containers.length > 0 && (
            <div className="flex-1 min-h-0 overflow-auto rw-scroll">
              <table className="w-full border-collapse text-left">
                <caption className="sr-only">{tr("Docker 容器列表", "Docker containers")}</caption>
                <thead>
                  <tr className="border-b text-caption font-medium text-[var(--text-muted)] sticky top-0 z-10" style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-inset)" }}>
                    <th scope="col" className="py-2 px-4 font-medium">{tr("容器与镜像", "Container & Image")}</th>
                    <th scope="col" className="py-2 px-3 font-medium">{tr("状态", "Status")}</th>
                    <th scope="col" className="py-2 px-3 font-medium">{tr("CPU / 内存", "CPU / Mem")}</th>
                    <th scope="col" className="py-2 px-3 font-medium hidden lg:table-cell">{tr("端口映射", "Ports")}</th>
                    <th scope="col" className="py-2 px-4 font-medium text-right">{tr("操作", "Actions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredContainers.map((c) => {
                    const isRunning = c.state === "running";
                    const stateDot = isRunning ? "var(--status-ok)" : c.state === "restarting" ? "var(--status-err)" : "var(--text-muted)";
                    return (
                      <tr key={c.id} className="border-b last:border-b-0 hover:bg-[var(--bg-hover)] text-footnote" style={{ borderColor: "var(--border-subtle)" }}>
                        <td className="py-2.5 px-4 max-w-[260px]">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: stateDot }} />
                            <div className="min-w-0">
                              <div className="font-mono-code font-medium text-[var(--text-primary)] truncate">{c.name}</div>
                              <div className="font-mono-code text-caption text-[var(--text-muted)] truncate">{c.image}</div>
                            </div>
                          </div>
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <span className="rw-badge font-mono-code text-caption" style={isRunning ? { backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" } : { backgroundColor: "var(--bg-inset)", color: "var(--text-muted)" }}>
                            {c.status}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap font-mono-code tabular-nums text-[var(--text-secondary)]">
                          {c.cpuPercent || c.memUsage ? `${c.cpuPercent ?? "—"} · ${c.memUsage ?? "—"}` : "—"}
                        </td>
                        <td className="py-2.5 px-3 font-mono-code tabular-nums text-caption text-[var(--text-muted)] hidden lg:table-cell max-w-[180px] truncate">{c.ports || "—"}</td>
                        <td className="py-2.5 px-4 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              disabled={busyContainer !== null}
                              onClick={() => void handleContainer(c.name, isRunning ? "stop" : "start")}
                              className="rw-btn rw-btn-ghost p-1.5"
                              title={isRunning ? tr("停止容器", "Stop container") : tr("启动容器", "Start container")}
                              aria-label={isRunning ? tr(`停止 ${c.name}`, `Stop ${c.name}`) : tr(`启动 ${c.name}`, `Start ${c.name}`)}
                            >
                              {isRunning ? <Square className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                            </button>
                            <button
                              type="button"
                              disabled={busyContainer !== null}
                              onClick={() => void handleContainer(c.name, "restart")}
                              className="rw-btn rw-btn-ghost p-1.5"
                              title={tr("重启容器", "Restart container")}
                              aria-label={tr(`重启 ${c.name}`, `Restart ${c.name}`)}
                            >
                              <RotateCcw className={`w-3 h-3 ${busyContainer === `${c.name}:restart` ? "animate-spin" : ""}`} />
                            </button>
                            <button type="button" onClick={() => onInspectContainerLogs(c.name)} className="rw-btn py-1 px-2 text-caption">
                              <ScrollText className="w-3 h-3" />
                              {tr("日志", "Logs")}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {activeDetailTab === "disks" && (
            <div className="flex-1 min-h-0 overflow-auto rw-scroll">
              <table className="w-full border-collapse text-left">
                <caption className="sr-only">{tr("磁盘挂载点列表", "Disk mounts")}</caption>
                <thead>
                  <tr className="border-b text-caption font-medium text-[var(--text-muted)] sticky top-0 z-10" style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-inset)" }}>
                    <th scope="col" className="py-2 px-4 font-medium">{tr("挂载点", "Mount Point")}</th>
                    <th scope="col" className="py-2 px-3 font-medium">{tr("文件系统", "Filesystem")}</th>
                    <th scope="col" className="py-2 px-3 font-medium text-right">{tr("已用 / 总容量", "Used / Total")}</th>
                    <th scope="col" className="py-2 px-4 font-medium w-[220px]">{tr("使用率", "Usage")}</th>
                  </tr>
                </thead>
                <tbody>
                  {disks.map((d) => {
                    const dColor = usageColor(d.usedPercent, "var(--accent-teal)");
                    return (
                      <tr key={d.mountPoint} className="border-b last:border-b-0 hover:bg-[var(--bg-hover)] text-footnote" style={{ borderColor: "var(--border-subtle)" }}>
                        <td className="py-2.5 px-4 font-mono-code font-medium text-[var(--text-primary)]">
                          <span className="inline-flex items-center gap-1.5">
                            <HardDrive className="w-3.5 h-3.5 shrink-0" style={{ color: dColor }} />
                            {d.mountPoint}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 font-mono-code text-caption text-[var(--text-muted)]">{d.filesystem || "—"}</td>
                        <td className="py-2.5 px-3 font-mono-code tabular-nums text-right text-[var(--text-secondary)]">
                          {d.usedGb} / {d.totalGb} GB
                        </td>
                        <td className="py-2.5 px-4">
                          <div className="flex items-center gap-2.5">
                            <div className="flex-1 h-1.5 rounded-full overflow-hidden" style={{ backgroundColor: "var(--bg-hover)" }}>
                              <div className="h-full rounded-full" style={{ width: `${Math.min(100, d.usedPercent)}%`, backgroundColor: dColor }} />
                            </div>
                            <span className="font-mono-code tabular-nums text-caption w-10 text-right" style={{ color: dColor }}>
                              {Math.round(d.usedPercent)}%
                            </span>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {activeDetailTab === "processes" && (
            sortedProcesses.length === 0 ? (
              <div className="px-4 py-8 text-center text-footnote text-[var(--text-muted)]">
                {loadingProcesses
                  ? tr("正在读取 ps 与监听端口...", "Reading ps and listening ports...")
                  : tr("点击右上角「采集进程」加载实时进程与端口占用表。", "Click \"Refresh\" to load live processes and listening ports.")}
              </div>
            ) : (
              <div className="flex-1 min-h-0 overflow-auto rw-scroll">
              <table className="w-full border-collapse text-left">
                <caption className="sr-only">{tr("远端进程列表", "Remote processes")}</caption>
                <thead>
                  <tr className="border-b text-caption font-medium text-[var(--text-muted)] sticky top-0 z-10" style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-inset)" }}>
                    <th scope="col" aria-sort={procSort.key === "pid" ? (procSort.dir === "asc" ? "ascending" : "descending") : undefined} className="py-1.5 px-3">
                      <button type="button" onClick={() => toggleSort("pid")} className="inline-flex items-center gap-1 cursor-pointer font-medium hover:text-[var(--text-primary)]">
                        PID
                        {procSort.key === "pid" && (procSort.dir === "asc" ? <ArrowUp className="w-2.5 h-2.5" /> : <ArrowDown className="w-2.5 h-2.5" />)}
                      </button>
                    </th>
                    <th scope="col" className="py-1.5 px-3 font-medium">{tr("用户", "User")}</th>
                    <th scope="col" aria-sort={procSort.key === "cpu" ? (procSort.dir === "asc" ? "ascending" : "descending") : undefined} className="py-1.5 px-3 text-right">
                      <button type="button" onClick={() => toggleSort("cpu")} className="inline-flex items-center gap-1 cursor-pointer font-medium hover:text-[var(--text-primary)]">
                        CPU%
                        {procSort.key === "cpu" && (procSort.dir === "asc" ? <ArrowUp className="w-2.5 h-2.5" /> : <ArrowDown className="w-2.5 h-2.5" />)}
                      </button>
                    </th>
                    <th scope="col" aria-sort={procSort.key === "rss" ? (procSort.dir === "asc" ? "ascending" : "descending") : undefined} className="py-1.5 px-3 text-right">
                      <button type="button" onClick={() => toggleSort("rss")} className="inline-flex items-center gap-1 cursor-pointer font-medium hover:text-[var(--text-primary)]">
                        {tr("内存 RSS", "Memory RSS")}
                        {procSort.key === "rss" && (procSort.dir === "asc" ? <ArrowUp className="w-2.5 h-2.5" /> : <ArrowDown className="w-2.5 h-2.5" />)}
                      </button>
                    </th>
                    <th scope="col" className="py-1.5 px-3 font-medium">{tr("监听端口", "Ports")}</th>
                    <th scope="col" className="py-1.5 px-3 font-medium">{tr("命令", "Command")}</th>
                    <th scope="col" className="py-1.5 px-3 text-right font-medium">{tr("操作", "Actions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedProcesses.slice(0, 60).map((p) => {
                    const confirming = confirmKillPid === p.pid;
                    const cpuBarPct = Math.min(100, (p.cpuPercent / maxProcCpu) * 100);
                    const rssBarPct = Math.min(100, (p.rssKb / maxProcRss) * 100);
                    return (
                      <tr key={p.pid} className="group border-b last:border-b-0 hover:bg-[var(--bg-hover)] text-caption font-mono-code" style={{ borderColor: "var(--border-subtle)" }}>
                        <td className="py-1.5 px-3 tabular-nums text-[var(--text-muted)]">{p.pid}</td>
                        <td className="py-1.5 px-3 text-[var(--text-secondary)]">{p.user}</td>
                        <td className="relative py-1.5 px-3 tabular-nums text-right text-[var(--text-primary)]">
                          <span
                            aria-hidden="true"
                            className="absolute inset-y-1 right-1 rounded-sm pointer-events-none"
                            style={{
                              width: `calc(${cpuBarPct}% - 4px)`,
                              backgroundColor: "color-mix(in srgb, var(--accent-primary) 16%, transparent)",
                            }}
                          />
                          <span className="relative">{p.cpuPercent.toFixed(1)}</span>
                        </td>
                        <td className="relative py-1.5 px-3 tabular-nums text-right text-[var(--text-secondary)]">
                          <span
                            aria-hidden="true"
                            className="absolute inset-y-1 right-1 rounded-sm pointer-events-none"
                            style={{
                              width: `calc(${rssBarPct}% - 4px)`,
                              backgroundColor: "color-mix(in srgb, var(--accent-cyan) 14%, transparent)",
                            }}
                          />
                          <span className="relative">{(p.rssKb / 1024).toFixed(1)} MB</span>
                        </td>
                        <td className="py-1.5 px-3">
                          <div className="flex flex-wrap gap-1">
                            {p.ports.map((pt) => (
                              <span key={pt} className="px-1 rounded text-micro" style={{ backgroundColor: "var(--accent-cyan-soft)", color: "var(--accent-cyan)" }}>{pt}</span>
                            ))}
                          </div>
                        </td>
                        <td className="py-1.5 px-3 max-w-[300px] text-[var(--text-secondary)]" title={p.command}>
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="truncate flex-1">{p.command}</span>
                            <button
                              type="button"
                              onClick={() => {
                                void navigator.clipboard?.writeText(p.command);
                                setCopiedPid(p.pid);
                                window.setTimeout(() => setCopiedPid((cur) => (cur === p.pid ? null : cur)), 1400);
                              }}
                              className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-[var(--bg-elevated)] text-[var(--text-muted)] cursor-pointer shrink-0"
                              title={tr("复制完整命令", "Copy full command")}
                            >
                              {copiedPid === p.pid ? <Check className="w-3 h-3 text-[var(--status-ok)]" /> : <Copy className="w-3 h-3" />}
                            </button>
                          </div>
                        </td>
                        <td className="py-1.5 px-3 text-right whitespace-nowrap font-sans">
                          {p.pid <= 1 ? (
                            <span className="text-micro text-[var(--text-muted)]">{tr("保护", "Protected")}</span>
                          ) : confirming ? (
                            <div className="inline-flex items-center gap-1">
                              <button type="button" onClick={() => { setConfirmKillPid(null); void onKillProcess(p.pid, false); }} className="rw-btn rw-btn-danger py-0.5 px-1.5 text-micro">TERM</button>
                              <button type="button" onClick={() => { setConfirmKillPid(null); void onKillProcess(p.pid, true); }} className="rw-btn rw-btn-danger py-0.5 px-1.5 text-micro">KILL</button>
                              <button type="button" onClick={() => setConfirmKillPid(null)} className="rw-btn rw-btn-ghost py-0.5 px-1 text-micro">{tr("取消", "Cancel")}</button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmKillPid(p.pid)}
                              className="rw-btn rw-btn-ghost p-1 text-[var(--text-muted)] hover:text-[var(--status-err)]"
                              title={tr(`结束进程 PID ${p.pid}`, `Kill PID ${p.pid}`)}
                              aria-label={tr(`结束进程 ${p.pid}`, `Kill process ${p.pid}`)}
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
