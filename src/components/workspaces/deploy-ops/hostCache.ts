import type {
  DiscoveredLogSourcesDto,
  HostMetricsDto,
  LogStreamLine,
  RemoteProcessDto,
  SftpEntry,
  TunnelRuntimeDto,
} from "@/types/riffwave";

export interface HostViewSnapshot {
  metrics: HostMetricsDto | null;
  metricsError: string | null;
  metricsUpdatedAt: number;
  containerStatsLoadedAt: number;
  processes: RemoteProcessDto[];
  processesUpdatedAt: number;
  logs: LogStreamLine[];
  logService: string;
  logsUpdatedAt: number;
  discoveredLogSources: DiscoveredLogSourcesDto | null;
  remotePath: string;
  loadedRemotePath: string | null;
  remoteFiles: SftpEntry[];
  remoteUpdatedAt: number;
  tunnels: TunnelRuntimeDto[];
  tunnelsUpdatedAt: number;
}

export function emptyHostSnapshot(): HostViewSnapshot {
  return {
    metrics: null,
    metricsError: null,
    metricsUpdatedAt: 0,
    containerStatsLoadedAt: 0,
    processes: [],
    processesUpdatedAt: 0,
    logs: [],
    logService: "all",
    logsUpdatedAt: 0,
    discoveredLogSources: null,
    remotePath: "/",
    loadedRemotePath: null,
    remoteFiles: [],
    remoteUpdatedAt: 0,
    tunnels: [],
    tunnelsUpdatedAt: 0,
  };
}

export function isSnapshotFresh(
  updatedAt: number,
  ttlMs: number,
  now = Date.now()
): boolean {
  if (!updatedAt || updatedAt <= 0 || ttlMs <= 0) return false;
  return now - updatedAt < ttlMs;
}

export function mergeContainerStats(
  metrics: HostMetricsDto | null,
  stats: Record<string, { cpuPercent: string; memUsage: string }>
): HostMetricsDto | null {
  if (!metrics || metrics.containers.length === 0) return metrics;
  let changed = false;
  const containers = metrics.containers.map((c) => {
    const stat = stats[c.name];
    if (!stat) return c;
    if (c.cpuPercent === stat.cpuPercent && c.memUsage === stat.memUsage) return c;
    changed = true;
    return {
      ...c,
      cpuPercent: stat.cpuPercent,
      memUsage: stat.memUsage,
    };
  });
  return changed ? { ...metrics, containers } : metrics;
}
