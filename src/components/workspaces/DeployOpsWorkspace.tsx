import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  Activity,
  ArrowLeftRight,
  PanelLeft,
  PlugZap,
  RefreshCw,
  Rocket,
  ScrollText,
  Terminal,
} from "lucide-react";
import { Resizable } from "@/components/ui";
import { useWorkbench } from "@/context/WorkbenchContext";
import { parseHostKeyPromptError, riffwaveApi } from "@/lib/riffwave-api";
import { formatBytes } from "@/lib/syntax";
import type {
  DeployRecipeDto,
  DiscoveredLogSourcesDto,
  FileTreeNode,
  HostKeyPromptPayload,
  HostMetricsDto,
  HostProfileDto,
  LogStreamLine,
  OpsMcpCallEventDto,
  QuickCommandDto,
  RemoteFilePreviewDto,
  RemoteProcessDto,
  SftpEntry,
  SftpTransferItem,
  TunnelRuleDto,
  TunnelRuntimeDto,
} from "@/types/riffwave";
import { AuditLogModal } from "./deploy-ops/AuditLogModal";
import { ChmodModal } from "./deploy-ops/ChmodModal";
import { DeployRecipesView } from "./deploy-ops/DeployRecipesView";
import { HostEditorModal } from "./deploy-ops/HostEditorModal";
import { HostKeyTrustModal } from "./deploy-ops/HostKeyTrustModal";
import {
  emptyHostSnapshot,
  isSnapshotFresh,
  mergeContainerStats,
  type HostViewSnapshot,
} from "./deploy-ops/hostCache";
import { HostsSidebar } from "./deploy-ops/HostsSidebar";
import { LogsViewerView } from "./deploy-ops/LogsViewerView";
import { McpServerView } from "./deploy-ops/McpServerView";
import { MetricsView } from "./deploy-ops/MetricsView";
import {
  NoHostsEmptyState,
  SegmentedTabs,
  type SegmentedTabItem,
} from "./deploy-ops/OpsEmptyStates";
import { RecipeEditorModal } from "./deploy-ops/RecipeEditorModal";
import { RemoteFileEditorModal } from "./deploy-ops/RemoteFileEditorModal";
import { SshConfigImportModal } from "./deploy-ops/SshConfigImportModal";
import { TerminalSftpWorkspace } from "./deploy-ops/TerminalSftpWorkspace";
import { TunnelsView } from "./deploy-ops/TunnelsView";

type OpsSubTab = "metrics" | "terminal" | "logs" | "tunnels" | "deploy" | "mcp";

const SFTP_DRAWER_OPEN_KEY = "rw.ops.sftpDrawerOpen.v1";
const OPS_SIDEBAR_WIDTH_KEY = "rw.ops.sidebarWidth.v1";

function loadOpsSidebarWidth(): number {
  try {
    const raw = Number(localStorage.getItem(OPS_SIDEBAR_WIDTH_KEY));
    if (Number.isFinite(raw) && raw >= 210 && raw <= 400) return raw;
  } catch {
    // ignore storage errors
  }
  return 256;
}

function readStoredSftpDrawerOpen(): boolean {
  try {
    const raw = localStorage.getItem(SFTP_DRAWER_OPEN_KEY);
    if (raw === "false") return false;
  } catch {
    // ignore storage errors
  }
  return true;
}

export function DeployOpsWorkspace() {
  const {
    workspacePath,
    hasWorkspace,
    pickWorkspace,
    activeTab,
    launchpadOpen,
    setLaunchpadOpen,
    isTauri,
    sidebarOpen,
    setSidebarOpen,
    createQuickCheckpoint,
    handoffToAi,
    notify,
  } = useWorkbench();
  const isWorkspaceVisible = !launchpadOpen && activeTab === "ops";

  const [subTab, setSubTab] = useState<OpsSubTab>("metrics");
  const [sidebarWidth, setSidebarWidth] = useState<number>(loadOpsSidebarWidth);
  const [testingHostId, setTestingHostId] = useState<string | null>(null);
  const [sftpDrawerOpen, setSftpDrawerOpen] = useState<boolean>(() => readStoredSftpDrawerOpen());

  useEffect(() => {
    try {
      localStorage.setItem(OPS_SIDEBAR_WIDTH_KEY, String(Math.round(sidebarWidth)));
    } catch {
      // ignore storage errors
    }
  }, [sidebarWidth]);

  const handleChangeSftpDrawerOpen = useCallback((open: boolean) => {
    setSftpDrawerOpen(open);
    try {
      localStorage.setItem(SFTP_DRAWER_OPEN_KEY, String(open));
    } catch {
      // ignore storage errors
    }
  }, []);

  // Hosts, Modals & Enterprise Dialogs
  const [hosts, setHosts] = useState<HostProfileDto[]>([]);
  const [selectedHostId, setSelectedHostId] = useState("");
  const [hostModalOpen, setHostModalOpen] = useState(false);
  const [editingHost, setEditingHost] = useState<HostProfileDto | null>(null);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [auditModalOpen, setAuditModalOpen] = useState(false);

  // TOFU Host Key Confirmation + Coalesced Pending Retries
  const [hostKeyPrompt, setHostKeyPrompt] = useState<HostKeyPromptPayload | null>(null);
  const pendingRetriesRef = useRef<Array<() => Promise<void>>>([]);
  const activePromptKeyRef = useRef<string>("");

  // Per-host stale-while-revalidate snapshot cache + active-host race guard
  const hostCacheRef = useRef<Map<string, HostViewSnapshot>>(new Map());
  const activeHostIdRef = useRef<string>("");
  const remoteDirReqSeqRef = useRef<number>(0);
  const remoteDirCacheRef = useRef<Map<string, SftpEntry[]>>(new Map());

  // Telemetry & Processes
  const [metrics, setMetrics] = useState<HostMetricsDto | null>(null);
  const [loadingMetrics, setLoadingMetrics] = useState(false);
  const [metricsError, setMetricsError] = useState<string | null>(null);
  const [processes, setProcesses] = useState<RemoteProcessDto[]>([]);
  const [loadingProcesses, setLoadingProcesses] = useState(false);
  const [pollIntervalMs, setPollIntervalMs] = useState(0);

  // Live Logs & Quick Commands
  const [quickCommands, setQuickCommands] = useState<QuickCommandDto[]>([]);
  const [logService, setLogService] = useState("all");
  const [logLinesCount, setLogLinesCount] = useState(300);
  const [logSince, setLogSince] = useState("");
  const [logPollIntervalMs, setLogPollIntervalMs] = useState(0);
  const [logs, setLogs] = useState<LogStreamLine[]>([]);
  const [loadingLogs, setLoadingLogs] = useState(false);
  const [selectedLogIds, setSelectedLogIds] = useState<string[]>([]);
  const [discoveredLogSources, setDiscoveredLogSources] = useState<DiscoveredLogSourcesDto | null>(null);
  const [discoveringLogSources, setDiscoveringLogSources] = useState(false);

  // Terminal -> SFTP CWD sync
  const [terminalCwdByHost, setTerminalCwdByHost] = useState<Record<string, string>>({});

  // Dual-Pane SFTP & Inline Modals
  const [localFiles, setLocalFiles] = useState<FileTreeNode[]>([]);
  const [remotePath, setRemotePath] = useState("/");
  const [remoteFiles, setRemoteFiles] = useState<SftpEntry[]>([]);
  const [loadingRemote, setLoadingRemote] = useState(false);
  const [sftpBusyPath, setSftpBusyPath] = useState<string | null>(null);
  const [transfers, setTransfers] = useState<SftpTransferItem[]>([]);
  const [chmodTarget, setChmodTarget] = useState<SftpEntry | null>(null);
  const [editTarget, setEditTarget] = useState<SftpEntry | null>(null);
  const [editPreview, setEditPreview] = useState<RemoteFilePreviewDto | null>(null);
  const [editLoading, setEditLoading] = useState(false);

  // SSH Port Forwarding Tunnels
  const [tunnels, setTunnels] = useState<TunnelRuntimeDto[]>([]);
  const [loadingTunnels, setLoadingTunnels] = useState(false);

  // Deploy Recipes
  const [recipes, setRecipes] = useState<DeployRecipeDto[]>([]);
  const [recipeModalOpen, setRecipeModalOpen] = useState(false);
  const [editingRecipe, setEditingRecipe] = useState<DeployRecipeDto | null>(null);
  const [runningRecipeId, setRunningRecipeId] = useState<string | null>(null);
  const [mcpEvents, setMcpEvents] = useState<OpsMcpCallEventDto[]>([]);

  const selectedHost = useMemo(
    () => hosts.find((h) => h.id === selectedHostId) ?? hosts[0] ?? null,
    [hosts, selectedHostId]
  );
  activeHostIdRef.current = selectedHost?.id ?? "";

  const getHostSnapshot = useCallback((hostId: string): HostViewSnapshot => {
    let snap = hostCacheRef.current.get(hostId);
    if (!snap) {
      snap = emptyHostSnapshot();
      hostCacheRef.current.set(hostId, snap);
    }
    return snap;
  }, []);

  const updateHostSnapshot = useCallback(
    (hostId: string, updater: (cur: HostViewSnapshot) => HostViewSnapshot) => {
      const cur = getHostSnapshot(hostId);
      const next = updater(cur);
      hostCacheRef.current.set(hostId, next);
      return next;
    },
    [getHostSnapshot]
  );

  const maybeHandleHostKeyError = useCallback((err: unknown, retry: () => Promise<void>): boolean => {
    const parsed = parseHostKeyPromptError(err);
    if (!parsed) return false;
    const key = `${parsed.kind}:${parsed.host}:${parsed.port}:${parsed.fingerprint}`;
    pendingRetriesRef.current.push(retry);
    if (activePromptKeyRef.current !== key) {
      activePromptKeyRef.current = key;
      setHostKeyPrompt(parsed);
    }
    return true;
  }, []);

  const handleTrustHostKey = async (prompt: HostKeyPromptPayload) => {
    await riffwaveApi.opsTrustHostKey(
      prompt.host,
      prompt.port,
      prompt.opensshKey,
      selectedHost?.id
    );
    const retries = pendingRetriesRef.current;
    pendingRetriesRef.current = [];
    activePromptKeyRef.current = "";
    setHostKeyPrompt(null);
    notify("success", "已信任服务器主机密钥", `${prompt.host}:${prompt.port}`);
    if (retries.length > 0) {
      await Promise.allSettled(retries.map((fn) => fn()));
    }
  };

  const refreshHosts = useCallback(async () => {
    const hList = await riffwaveApi.opsListHosts().catch(() => []);
    setHosts(hList);
    setSelectedHostId((prev) =>
      prev && hList.some((h) => h.id === prev) ? prev : (hList[0]?.id ?? "")
    );
  }, []);

  const refreshLocalTree = useCallback(async () => {
    if (!hasWorkspace) {
      setLocalFiles([]);
      return;
    }
    try {
      const tree = await riffwaveApi.buildFileTree(workspacePath, false);
      setLocalFiles(tree);
    } catch {
      setLocalFiles([]);
    }
  }, [hasWorkspace, workspacePath]);

  useEffect(() => {
    let active = true;
    void (async () => {
      const [hList, rList, qList] = await Promise.all([
        riffwaveApi.opsListHosts().catch(() => []),
        riffwaveApi.opsListRecipes().catch(() => []),
        riffwaveApi.opsListQuickCommands().catch(() => []),
      ]);
      if (!active) return;
      setHosts(hList);
      setRecipes(rList);
      setQuickCommands(qList);
      setSelectedHostId((prev) =>
        prev && hList.some((h) => h.id === prev) ? prev : (hList[0]?.id ?? "")
      );
    })();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    void refreshLocalTree();
  }, [refreshLocalTree]);

  // Global Tauri event listeners for SFTP transfer progress, Deploy step progress, and terminal CWD
  useEffect(() => {
    if (!isTauri) return;
    let active = true;
    const unlisteners: Array<() => void> = [];
    void (async () => {
      const [u1, u2, u3, u4] = await Promise.all([
        listen<SftpTransferItem>("riffwave:ops-sftp-progress", (ev) => {
          if (!active) return;
          const item = ev.payload;
          setTransfers((prev) => {
            const exists = prev.some((x) => x.transferId === item.transferId);
            const next = exists
              ? prev.map((x) => (x.transferId === item.transferId ? item : x))
              : [item, ...prev];
            return next.slice(0, 12);
          });
        }),
        listen<{ recipeId: string; stepIndex: number; status: "running" | "success" | "failed" | "pending"; output: string; durationMs: number }>(
          "riffwave:ops-deploy-progress",
          (ev) => {
            if (!active) return;
            const p = ev.payload;
            setRecipes((prev) =>
              prev.map((r) => {
                if (r.id !== p.recipeId) return r;
                const steps = r.steps.map((s, idx) =>
                  idx === p.stepIndex
                    ? { ...s, status: p.status, output: p.output || s.output, durationMs: p.durationMs }
                    : s
                );
                return { ...r, steps };
              })
            );
          }
        ),
        listen<{ sessionId: string; hostId: string; cwd: string }>(
          "riffwave:ops-shell-cwd",
          (ev) => {
            if (!active) return;
            setTerminalCwdByHost((prev) => ({ ...prev, [ev.payload.hostId]: ev.payload.cwd }));
          }
        ),
        listen<OpsMcpCallEventDto>("riffwave:ops-mcp-call", (ev) => {
          if (!active) return;
          setMcpEvents((prev) => [ev.payload, ...prev].slice(0, 50));
        }),
      ]);
      if (!active) {
        u1();
        u2();
        u3();
        u4();
        return;
      }
      unlisteners.push(u1, u2, u3, u4);
    })();
    return () => {
      active = false;
      for (const u of unlisteners) u();
    };
  }, [isTauri]);

  // Real Host Probe Loaders (with per-host SWR cache + active-host race guard)
  const loadMetrics = useCallback(
    async (hostId: string, showErrorToast = false) => {
      if (!hostId) {
        setMetrics(null);
        setMetricsError(null);
        return;
      }
      if (activeHostIdRef.current === hostId) {
        setLoadingMetrics(true);
        setMetricsError(null);
      }
      try {
        const res = await riffwaveApi.opsFetchMetrics(hostId);
        updateHostSnapshot(hostId, (cur) => ({
          ...cur,
          metrics: res,
          metricsError: null,
          metricsUpdatedAt: Date.now(),
        }));
        if (activeHostIdRef.current === hostId) {
          setMetrics(res);
          setMetricsError(null);
        }
        void refreshHosts();
      } catch (err) {
        if (maybeHandleHostKeyError(err, () => loadMetrics(hostId, showErrorToast))) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        updateHostSnapshot(hostId, (cur) => ({
          ...cur,
          metrics: cur.metrics,
          metricsError: msg,
        }));
        if (activeHostIdRef.current === hostId) {
          setMetrics((cur) => cur);
          setMetricsError(msg);
        }
        if (showErrorToast) notify("warn", "采集服务器指标失败", msg);
      } finally {
        if (activeHostIdRef.current === hostId) {
          setLoadingMetrics(false);
        }
      }
    },
    [notify, maybeHandleHostKeyError, refreshHosts, updateHostSnapshot]
  );

  const loadContainerStats = useCallback(
    async (hostId: string) => {
      if (!hostId || !isTauri) return;
      try {
        const stats = await riffwaveApi.opsFetchContainerStats(hostId);
        const updated = updateHostSnapshot(hostId, (cur) => ({
          ...cur,
          metrics: mergeContainerStats(cur.metrics, stats),
          containerStatsLoadedAt: Date.now(),
        }));
        if (activeHostIdRef.current === hostId && updated.metrics) {
          setMetrics(updated.metrics);
        }
      } catch {
        // Non-fatal: container list remains usable without live CPU/Mem stats
      }
    },
    [isTauri, updateHostSnapshot]
  );

  const loadProcesses = useCallback(
    async (hostId: string) => {
      if (!hostId) return;
      if (activeHostIdRef.current === hostId) {
        setLoadingProcesses(true);
      }
      try {
        const list = await riffwaveApi.opsListProcesses(hostId);
        updateHostSnapshot(hostId, (cur) => ({
          ...cur,
          processes: list,
          processesUpdatedAt: Date.now(),
        }));
        if (activeHostIdRef.current === hostId) {
          setProcesses(list);
        }
      } catch (err) {
        if (maybeHandleHostKeyError(err, () => loadProcesses(hostId))) {
          return;
        }
        if (activeHostIdRef.current === hostId) {
          notify("warn", "读取进程列表失败", err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (activeHostIdRef.current === hostId) {
          setLoadingProcesses(false);
        }
      }
    },
    [notify, maybeHandleHostKeyError, updateHostSnapshot]
  );

  const loadLogs = useCallback(
    async (
      hostId: string,
      svc: string,
      opts?: { lines?: number; since?: string; showErrorToast?: boolean }
    ) => {
      if (!hostId) {
        setLogs([]);
        return;
      }
      const lineLimit = opts?.lines ?? logLinesCount;
      const sinceVal = opts?.since !== undefined ? opts.since : logSince;
      if (activeHostIdRef.current === hostId) {
        setLoadingLogs(true);
      }
      try {
        const list = await riffwaveApi.opsTailLogs(hostId, svc, lineLimit, {
          since: svc.startsWith("/") ? undefined : sinceVal || undefined,
        });
        updateHostSnapshot(hostId, (cur) => ({
          ...cur,
          logs: list,
          logService: svc,
          logsUpdatedAt: Date.now(),
        }));
        if (activeHostIdRef.current === hostId) {
          setLogs(list);
          setSelectedLogIds((prev) => prev.filter((id) => list.some((l) => l.id === id)));
        }
      } catch (err) {
        if (maybeHandleHostKeyError(err, () => loadLogs(hostId, svc, opts))) {
          return;
        }
        if (activeHostIdRef.current === hostId) {
          if (opts?.showErrorToast) {
            notify("warn", "读取服务器日志流失败", err instanceof Error ? err.message : String(err));
          }
        }
      } finally {
        if (activeHostIdRef.current === hostId) {
          setLoadingLogs(false);
        }
      }
    },
    [notify, maybeHandleHostKeyError, logLinesCount, logSince, updateHostSnapshot]
  );

  const discoverLogSources = useCallback(
    async (hostId: string) => {
      if (!hostId || !isTauri) return;
      if (activeHostIdRef.current === hostId) {
        setDiscoveringLogSources(true);
      }
      try {
        const res = await riffwaveApi.opsDiscoverLogSources(hostId);
        updateHostSnapshot(hostId, (cur) => ({
          ...cur,
          discoveredLogSources: res,
        }));
        if (activeHostIdRef.current === hostId) {
          setDiscoveredLogSources(res);
        }
      } catch (err) {
        if (maybeHandleHostKeyError(err, () => discoverLogSources(hostId))) {
          return;
        }
        if (activeHostIdRef.current === hostId) {
          setDiscoveredLogSources({ systemdUnits: [], logFiles: [] });
        }
      } finally {
        if (activeHostIdRef.current === hostId) {
          setDiscoveringLogSources(false);
        }
      }
    },
    [isTauri, maybeHandleHostKeyError, updateHostSnapshot]
  );

  const loadRemoteDir = useCallback(
    async (hostId: string, targetPath: string, showErrorToast = false) => {
      if (!hostId) {
        setRemoteFiles([]);
        return;
      }
      const seq = ++remoteDirReqSeqRef.current;
      const cacheKey = `${hostId}::${targetPath}`;
      const cachedEntries = remoteDirCacheRef.current.get(cacheKey);
      if (activeHostIdRef.current === hostId) {
        if (cachedEntries) {
          // Show cached entries instantaneously while refreshing silently in background
          setRemotePath(targetPath);
          setRemoteFiles(cachedEntries);
          setLoadingRemote(false);
        } else {
          setLoadingRemote(true);
        }
      }
      try {
        const entries = await riffwaveApi.opsListRemoteDir(hostId, targetPath);
        if (seq !== remoteDirReqSeqRef.current) return;
        const cache = remoteDirCacheRef.current;
        cache.delete(cacheKey);
        cache.set(cacheKey, entries);
        if (cache.size > 80) {
          const oldest = cache.keys().next().value;
          if (oldest) cache.delete(oldest);
        }
        updateHostSnapshot(hostId, (cur) => ({
          ...cur,
          remotePath: targetPath,
          loadedRemotePath: targetPath,
          remoteFiles: entries,
          remoteUpdatedAt: Date.now(),
        }));
        if (activeHostIdRef.current === hostId) {
          setRemotePath(targetPath);
          setRemoteFiles(entries);
        }
      } catch (err) {
        if (seq !== remoteDirReqSeqRef.current) return;
        if (maybeHandleHostKeyError(err, () => loadRemoteDir(hostId, targetPath, showErrorToast))) {
          return;
        }
        if (activeHostIdRef.current === hostId && showErrorToast) {
          notify("warn", "加载远程 SFTP 目录失败", err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (seq === remoteDirReqSeqRef.current && activeHostIdRef.current === hostId) {
          setLoadingRemote(false);
        }
      }
    },
    [notify, maybeHandleHostKeyError, updateHostSnapshot]
  );

  const loadTunnels = useCallback(
    async (hostId: string) => {
      if (!hostId) {
        setTunnels([]);
        return;
      }
      if (activeHostIdRef.current === hostId) {
        setLoadingTunnels(true);
      }
      try {
        const list = await riffwaveApi.opsTunnelList(hostId);
        updateHostSnapshot(hostId, (cur) => ({
          ...cur,
          tunnels: list,
          tunnelsUpdatedAt: Date.now(),
        }));
        if (activeHostIdRef.current === hostId) {
          setTunnels(list);
        }
      } finally {
        if (activeHostIdRef.current === hostId) {
          setLoadingTunnels(false);
        }
      }
    },
    [updateHostSnapshot]
  );

  // Instant UI hydration from per-host snapshot cache when switching hosts
  useEffect(() => {
    const hostId = selectedHost?.id ?? "";
    setSelectedLogIds([]);
    if (!hostId) {
      setMetrics(null);
      setMetricsError(null);
      setProcesses([]);
      setLogs([]);
      setLogService("all");
      setDiscoveredLogSources(null);
      setRemotePath("/");
      setRemoteFiles([]);
      setTunnels([]);
      return;
    }
    const snap = getHostSnapshot(hostId);
    setMetrics(snap.metrics);
    setMetricsError(snap.metricsError);
    setProcesses(snap.processes);
    setLogs(snap.logs);
    setLogService(snap.logService);
    setDiscoveredLogSources(snap.discoveredLogSources);
    setRemotePath(snap.remotePath);
    setRemoteFiles(snap.remoteFiles);
    setTunnels(snap.tunnels);
    setLoadingMetrics(false);
    setLoadingProcesses(false);
    setLoadingLogs(false);
    setDiscoveringLogSources(false);
    setLoadingRemote(false);
    setLoadingTunnels(false);
  }, [selectedHost?.id, getHostSnapshot]);

  const validHostIds = useMemo(() => hosts.map((h) => h.id), [hosts]);

  // Tab-aware parallel background refresh (all calls share ONE SSH session via Rust singleflight)
  useEffect(() => {
    const hostId = selectedHost?.id ?? "";
    if (!isWorkspaceVisible || !hostId) return;
    const snap = getHostSnapshot(hostId);

    if (subTab === "metrics") {
      if (!isSnapshotFresh(snap.metricsUpdatedAt, 15_000)) {
        void loadMetrics(hostId, false);
      }
      if (!isSnapshotFresh(snap.processesUpdatedAt, 15_000)) {
        void loadProcesses(hostId);
      }
    } else if (subTab === "logs") {
      if (!isSnapshotFresh(snap.logsUpdatedAt, 10_000)) {
        void loadLogs(hostId, snap.logService, { showErrorToast: false });
      }
      if (isTauri && !snap.discoveredLogSources) {
        void discoverLogSources(hostId);
      }
      if (!snap.metrics) {
        void loadMetrics(hostId, false);
      }
    } else if (subTab === "terminal" && sftpDrawerOpen) {
      if (
        snap.loadedRemotePath !== snap.remotePath ||
        !isSnapshotFresh(snap.remoteUpdatedAt, 10_000) ||
        snap.remoteFiles.length === 0
      ) {
        void loadRemoteDir(hostId, snap.remotePath, false);
      }
    } else if (subTab === "tunnels") {
      void loadTunnels(hostId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isWorkspaceVisible, selectedHost?.id, subTab, sftpDrawerOpen, isTauri]);

  // Live Tail polling when enabled in the Log Center
  useEffect(() => {
    if (!isWorkspaceVisible || !isTauri || !selectedHost?.id || subTab !== "logs" || logPollIntervalMs <= 0) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        void loadLogs(selectedHost.id, logService, { showErrorToast: false });
      }
    }, logPollIntervalMs);
    return () => window.clearInterval(timer);
  }, [isWorkspaceVisible, isTauri, selectedHost?.id, subTab, logPollIntervalMs, logService, loadLogs]);

  // Auto-poll metrics when enabled on the Metrics tab
  useEffect(() => {
    if (!isWorkspaceVisible || !isTauri || !selectedHost?.id || subTab !== "metrics" || pollIntervalMs <= 0) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        void loadMetrics(selectedHost.id, false);
      }
    }, pollIntervalMs);
    return () => window.clearInterval(timer);
  }, [isWorkspaceVisible, isTauri, selectedHost?.id, subTab, pollIntervalMs, loadMetrics]);

  // Trigger SFTP reload immediately when user navigates path on the active host
  const navigateRemotePath = useCallback(
    (nextPath: string) => {
      const hostId = selectedHost?.id ?? "";
      setRemotePath(nextPath);
      if (!hostId) return;
      updateHostSnapshot(hostId, (cur) => ({ ...cur, remotePath: nextPath }));
      if (subTab === "terminal" && sftpDrawerOpen) {
        void loadRemoteDir(hostId, nextPath, false);
      }
    },
    [selectedHost?.id, subTab, sftpDrawerOpen, updateHostSnapshot, loadRemoteDir]
  );

  const errorCount = useMemo(() => logs.filter((l) => l.level === "error").length, [logs]);

  /* ==================== Host CRUD ==================== */
  const handleSaveHost = async (
    dto: HostProfileDto,
    opts?: { select?: boolean; silent?: boolean }
  ) => {
    const updated = await riffwaveApi.opsSaveHost(dto);
    setHosts(updated);
    if (opts?.select !== false) {
      setSelectedHostId(dto.id);
    }
    if (!opts?.silent) {
      notify("success", editingHost ? "已更新服务器配置" : "已添加远程服务器", dto.name);
    }
  };

  const handleDeleteHost = async (hostId: string) => {
    const target = hosts.find((h) => h.id === hostId);
    const updated = await riffwaveApi.opsDeleteHost(hostId);
    hostCacheRef.current.delete(hostId);
    setHosts(updated);
    setSelectedHostId((prev) => (prev === hostId ? (updated[0]?.id ?? "") : prev));
    notify("info", "已删除服务器节点", target?.name);
  };

  const handleDuplicateHost = async (host: HostProfileDto) => {
    const copy: HostProfileDto = {
      ...host,
      id: `host-${Date.now()}`,
      name: `${host.name} (副本)`,
      status: "untested",
      latencyMs: undefined,
    };
    await handleSaveHost(copy, { select: true, silent: true });
    notify("success", "已复制服务器节点", copy.name);
  };

  const handleQuickTestHost = async (host: HostProfileDto) => {
    setTestingHostId(host.id);
    try {
      const res = await riffwaveApi.opsTestConnection(host.id);
      if (res.ok) {
        notify("success", `连接成功 (${res.latencyMs} ms)`, res.hostname || host.name);
      } else {
        notify("error", `连接失败：${host.name}`, res.error || "请检查网络或认证信息");
      }
      await refreshHosts();
    } catch (err) {
      if (maybeHandleHostKeyError(err, () => handleQuickTestHost(host))) return;
      notify("error", `测试连接失败：${host.name}`, err instanceof Error ? err.message : String(err));
    } finally {
      setTestingHostId(null);
    }
  };

  /* ==================== Process / Container / AI Handoff ==================== */
  const handleKillProcess = async (pid: number, force: boolean) => {
    if (!selectedHost) return;
    try {
      await riffwaveApi.opsKillProcess(selectedHost.id, pid, force);
      notify("success", `已向 PID ${pid} 发送 ${force ? "SIGKILL" : "SIGTERM"}`);
      await loadProcesses(selectedHost.id);
    } catch (err) {
      notify("error", `结束进程 ${pid} 失败`, err instanceof Error ? err.message : String(err));
    }
  };

  const handleContainerAction = async (name: string, action: "restart" | "start" | "stop") => {
    if (!selectedHost) return;
    try {
      await riffwaveApi.opsContainerAction(selectedHost.id, name, action);
      notify("success", `容器 ${name} ${action} 完成`);
      await loadMetrics(selectedHost.id, false);
    } catch (err) {
      notify("error", `容器 ${name} 操作失败`, err instanceof Error ? err.message : String(err));
    }
  };

  const handleSendLogsToAi = async (candidateLogs: LogStreamLine[]) => {
    if (!selectedHost) return;
    const browserSelection = window.getSelection()?.toString().trim() ?? "";
    const chosenLines = logs.filter((l) => selectedLogIds.includes(l.id));
    const errorLines = candidateLogs.filter((l) => l.level === "error");
    const excerpt =
      browserSelection ||
      chosenLines.map((l) => `[${l.timestamp}] [${l.service}] ${l.text}`).join("\n") ||
      errorLines.map((l) => `[${l.timestamp}] [${l.service}] ${l.text}`).join("\n") ||
      candidateLogs.slice(-15).map((l) => `[${l.timestamp}] [${l.service}] ${l.text}`).join("\n");
    if (!excerpt) {
      notify("warn", "暂无可回传的日志内容");
      return;
    }
    const serviceName =
      chosenLines[0]?.service ||
      errorLines[0]?.service ||
      (logService !== "all" ? logService : candidateLogs[0]?.service || "system");
    const diag = await riffwaveApi.opsLogToDiagnostic(selectedHost.name, serviceName, excerpt);
    handoffToAi(diag);
  };

  const handleSendTerminalExcerptToAi = async (excerpt: string) => {
    if (!selectedHost) return;
    const diag = await riffwaveApi.opsLogToDiagnostic(selectedHost.name, "ssh-terminal", excerpt);
    handoffToAi(diag);
  };

  /* ==================== SFTP Handlers ==================== */
  const handleOpenWorkspace = async () => {
    const picked = await pickWorkspace();
    if (!picked && !isTauri) setLaunchpadOpen(true);
  };

  const joinRemote = (name: string) => `${remotePath === "/" ? "" : remotePath.replace(/\/+$/, "")}/${name}`;

  const handleSftpMkdir = async (folderName: string) => {
    if (!selectedHost) return;
    const target = joinRemote(folderName);
    const updated = await riffwaveApi.opsSftpMkdir(selectedHost.id, target);
    setRemoteFiles(updated);
    notify("success", "已创建远程目录", target);
  };

  const handleSftpTouch = async (fileName: string) => {
    if (!selectedHost) return;
    const target = joinRemote(fileName);
    const updated = await riffwaveApi.opsSftpTouch(selectedHost.id, target);
    setRemoteFiles(updated);
    notify("success", "已创建远程文件", target);
  };

  const handleSftpRename = async (oldPath: string, newName: string) => {
    if (!selectedHost) return;
    const parent = oldPath.slice(0, Math.max(1, oldPath.lastIndexOf("/")));
    const nextPath = `${parent === "/" ? "" : parent}/${newName}`;
    const updated = await riffwaveApi.opsSftpRename(selectedHost.id, oldPath, nextPath);
    setRemoteFiles(updated);
    notify("success", "已重命名", newName);
  };

  const handleSftpDelete = async (entry: SftpEntry) => {
    if (!selectedHost) return;
    try {
      const updated = await riffwaveApi.opsSftpDelete(selectedHost.id, entry.path, entry.isDir);
      setRemoteFiles(updated);
      notify("info", "已删除远程路径", entry.path);
    } catch (err) {
      notify("error", "删除失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleSftpChmodConfirm = async (path: string, mode: number) => {
    if (!selectedHost) return;
    const updated = await riffwaveApi.opsSftpChmod(selectedHost.id, path, mode);
    setRemoteFiles(updated);
    notify("success", "权限已更新", `${path} → ${mode.toString(8).padStart(4, "0")}`);
  };

  const handleOpenEditRemote = async (entry: SftpEntry) => {
    if (!selectedHost) return;
    setEditTarget(entry);
    setEditPreview(null);
    setEditLoading(true);
    try {
      const preview = await riffwaveApi.opsSftpPreviewFile(selectedHost.id, entry.path);
      setEditPreview(preview);
    } catch (err) {
      notify("warn", "无法预览此远程文件", err instanceof Error ? err.message : String(err));
      setEditTarget(null);
    } finally {
      setEditLoading(false);
    }
  };

  const handleSaveEditRemote = async (path: string, content: string) => {
    if (!selectedHost) return;
    await riffwaveApi.opsSftpWriteText(selectedHost.id, path, content);
    setEditPreview((prev) =>
      prev && prev.mode === "text"
        ? { ...prev, content, fileSize: new TextEncoder().encode(content).length }
        : prev
    );
    notify("success", "已保存远程文件", path);
    void loadRemoteDir(selectedHost.id, remotePath, false);
  };

  const handleToggleBookmark = async (path: string) => {
    if (!selectedHost) return;
    const updated = await riffwaveApi.opsSftpToggleBookmark(selectedHost.id, path);
    setHosts((prev) => prev.map((h) => (h.id === selectedHost.id ? { ...h, sftpBookmarks: updated } : h)));
  };

  const handleSftpUpload = async (file: FileTreeNode) => {
    if (!selectedHost || !hasWorkspace) return;
    const targetRemote = joinRemote(file.name);
    const tid = `tx-up-${Date.now()}`;
    setSftpBusyPath(file.path);
    try {
      const summary = await riffwaveApi.opsSftpUpload(selectedHost.id, workspacePath, file.path, targetRemote, tid);
      const updatedRemote = await riffwaveApi.opsListRemoteDir(selectedHost.id, remotePath);
      setRemoteFiles(updatedRemote);
      notify("success", "SFTP 上传完成", `${file.name} (${formatBytes(summary.bytesTransferred)}, ${summary.durationMs} ms)`);
    } catch (err) {
      notify("error", "SFTP 上传失败", err instanceof Error ? err.message : String(err));
    } finally {
      setSftpBusyPath(null);
    }
  };

  const handleSftpDownload = async (entry: SftpEntry) => {
    if (!selectedHost || !hasWorkspace) return;
    const tid = `tx-dl-${Date.now()}`;
    setSftpBusyPath(entry.path);
    try {
      const summary = await riffwaveApi.opsSftpDownload(selectedHost.id, entry.path, workspacePath, entry.name, tid);
      await refreshLocalTree();
      notify("success", "SFTP 下载完成", `${entry.name} (${formatBytes(summary.bytesTransferred)}, ${summary.durationMs} ms)`);
    } catch (err) {
      notify("error", "SFTP 下载失败", err instanceof Error ? err.message : String(err));
    } finally {
      setSftpBusyPath(null);
    }
  };

  /* ==================== Tunnels Handlers ==================== */
  const handleSaveTunnelRule = async (rule: TunnelRuleDto) => {
    if (!selectedHost) return;
    const next = await riffwaveApi.opsTunnelSaveRule(selectedHost.id, rule);
    setTunnels(next);
    notify("success", "已保存端口转发规则", rule.name);
  };

  const handleDeleteTunnelRule = async (ruleId: string) => {
    if (!selectedHost) return;
    const next = await riffwaveApi.opsTunnelDeleteRule(selectedHost.id, ruleId);
    setTunnels(next);
    notify("info", "已删除端口转发规则");
  };

  const handleStartTunnel = async (ruleId: string) => {
    if (!selectedHost) return;
    try {
      const next = await riffwaveApi.opsTunnelStart(selectedHost.id, ruleId);
      setTunnels(next);
      notify("success", "SSH 隧道已启动");
    } catch (err) {
      if (maybeHandleHostKeyError(err, () => handleStartTunnel(ruleId))) return;
      notify("error", "启动隧道失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleStopTunnel = async (ruleId: string) => {
    if (!selectedHost) return;
    const next = await riffwaveApi.opsTunnelStop(selectedHost.id, ruleId);
    setTunnels(next);
    notify("info", "SSH 隧道已停止");
  };

  /* ==================== Deploy Recipes ==================== */
  const handleSaveRecipe = async (dto: DeployRecipeDto) => {
    const updated = await riffwaveApi.opsSaveRecipe(dto);
    setRecipes(updated);
    notify("success", editingRecipe ? "已更新发布配方" : "已创建发布配方", dto.name);
  };

  const handleDeleteRecipe = async (recipeId: string) => {
    const target = recipes.find((r) => r.id === recipeId);
    const updated = await riffwaveApi.opsDeleteRecipe(recipeId);
    setRecipes(updated);
    notify("info", "已删除发布配方", target?.name);
  };

  const handleRunRecipe = async (recipe: DeployRecipeDto) => {
    setRunningRecipeId(recipe.id);
    try {
      if (recipe.createCheckpointBeforeDeploy && hasWorkspace && isTauri) {
        await createQuickCheckpoint(`发布「${recipe.name}」前自动安全存档`);
      }
      const updated = await riffwaveApi.opsRunRecipe(recipe.id);
      setRecipes((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
      if (updated.failureDiagnostic) {
        notify("warn", "发布配方部分步骤失败", "可点击失败横幅一键交给 AI Studio 诊断修复");
      } else {
        notify("success", "发布配方执行完成", recipe.name);
      }
    } catch (err) {
      if (maybeHandleHostKeyError(err, () => handleRunRecipe(recipe))) return;
      notify("error", "发布执行失败", err instanceof Error ? err.message : String(err));
    } finally {
      setRunningRecipeId(null);
    }
  };

  /* ==================== Navigation Tabs ==================== */
  const tabItems: ReadonlyArray<SegmentedTabItem<OpsSubTab>> = useMemo(
    () => [
      { id: "metrics", label: "概览监控", icon: Activity },
      { id: "terminal", label: "终端与文件", icon: Terminal },
      { id: "logs", label: "日志中心", icon: ScrollText, badge: errorCount },
      { id: "tunnels", label: "端口转发", icon: ArrowLeftRight },
      { id: "deploy", label: "发布配方", icon: Rocket },
      { id: "mcp", label: "MCP 服务", icon: PlugZap },
    ],
    [errorCount]
  );

  const hostDotColor =
    selectedHost?.status === "online"
      ? "var(--status-ok)"
      : selectedHost?.status === "degraded"
        ? "var(--status-warn)"
        : selectedHost?.status === "offline"
          ? "var(--status-err)"
          : "var(--text-muted)";

  return (
    <div className="flex-1 flex min-h-0 min-w-0 overflow-hidden">
      {sidebarOpen && (
        <>
          <HostsSidebar
            width={sidebarWidth}
            hosts={hosts}
            selectedHostId={selectedHost?.id ?? ""}
            testingHostId={testingHostId}
            recipeCount={recipes.length}
            onSelectHost={(id) => {
              activeHostIdRef.current = id;
              setSelectedHostId(id);
              setSelectedLogIds([]);
            }}
            onOpenAddHost={() => {
              setEditingHost(null);
              setHostModalOpen(true);
            }}
            onOpenEditHost={(h) => {
              setEditingHost(h);
              setHostModalOpen(true);
            }}
            onDuplicateHost={(h) => void handleDuplicateHost(h)}
            onTestHost={(h) => void handleQuickTestHost(h)}
            onDeleteHost={handleDeleteHost}
            onOpenImportSshConfig={() => setImportModalOpen(true)}
            onOpenAuditLog={() => setAuditModalOpen(true)}
            onJumpToDeploy={() => setSubTab("deploy")}
          />
          <Resizable
            orientation="vertical"
            ariaLabel="调整主机侧边栏宽度"
            value={sidebarWidth}
            min={210}
            max={400}
            onChange={setSidebarWidth}
          />
        </>
      )}

      <section className="flex-1 flex flex-col min-w-0 min-h-0 relative overflow-hidden" style={{ backgroundColor: "var(--bg-canvas)" }}>
        <header
          className="h-[42px] px-3.5 border-b flex items-center justify-between gap-2.5 shrink-0"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={() => setSidebarOpen((v) => !v)}
              className="rw-btn rw-btn-ghost p-1.5 shrink-0"
              title={sidebarOpen ? "收起主机栏 (Ctrl+B)" : "展开主机栏 (Ctrl+B)"}
              aria-label="切换主机侧边栏"
            >
              <PanelLeft className="w-4 h-4" />
            </button>

            {selectedHost ? (
              <button
                type="button"
                onClick={() => {
                  setEditingHost(selectedHost);
                  setHostModalOpen(true);
                }}
                className="flex items-center gap-2 min-w-0 px-2 py-1 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: hostDotColor }} />
                <span className="text-body-sm font-semibold text-[var(--text-primary)] truncate max-w-[140px]">{selectedHost.name}</span>
                <span className="text-caption font-mono-code tabular-nums text-[var(--text-muted)] truncate hidden xl:inline max-w-[200px]">
                  · {selectedHost.username}@{selectedHost.host}:{selectedHost.port}
                </span>
              </button>
            ) : (
              <span className="text-body-sm font-medium text-[var(--text-muted)]">Deploy &amp; Ops</span>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0 overflow-x-auto rw-scroll-x">
            <SegmentedTabs items={tabItems} activeId={subTab} onChange={setSubTab} ariaLabel="运维与发布视图切换" />
            {subTab === "metrics" && selectedHost && (
              <button
                type="button"
                disabled={loadingMetrics || loadingLogs}
                onClick={() => {
                  void loadMetrics(selectedHost.id, true);
                  void loadLogs(selectedHost.id, logService, { showErrorToast: false });
                }}
                className="rw-btn py-1 px-2.5 text-footnote shrink-0"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingMetrics || loadingLogs ? "animate-spin" : ""}`} />
                <span className="hidden sm:inline">刷新</span>
              </button>
            )}
          </div>
        </header>

        {subTab === "deploy" && (
          <DeployRecipesView
            isTauri={isTauri}
            hosts={hosts}
            selectedHost={selectedHost}
            recipes={recipes}
            runningRecipeId={runningRecipeId}
            onCreateRecipe={() => {
              setEditingRecipe(null);
              setRecipeModalOpen(true);
            }}
            onEditRecipe={(r) => {
              setEditingRecipe(r);
              setRecipeModalOpen(true);
            }}
            onDeleteRecipe={handleDeleteRecipe}
            onRunRecipe={handleRunRecipe}
            onSendFailureToAi={(diag) => handoffToAi(diag)}
            onAddHost={() => {
              setEditingHost(null);
              setHostModalOpen(true);
            }}
          />
        )}

        {subTab === "mcp" && (
          <McpServerView
            isTauri={isTauri}
            hosts={hosts}
            liveEvents={mcpEvents}
            onHostsUpdated={setHosts}
            onMaybeHostKeyError={maybeHandleHostKeyError}
            onNotify={notify}
          />
        )}

        {subTab !== "deploy" && subTab !== "mcp" && !selectedHost && (
          <NoHostsEmptyState
            onAddHost={() => {
              setEditingHost(null);
              setHostModalOpen(true);
            }}
            onGoToDeploy={() => setSubTab("deploy")}
            recipeCount={recipes.length}
          />
        )}

        {subTab === "metrics" && selectedHost && (
          <MetricsView
            host={selectedHost}
            isTauri={isTauri}
            metrics={metrics}
            loadingMetrics={loadingMetrics}
            metricsError={metricsError}
            processes={processes}
            loadingProcesses={loadingProcesses}
            pollIntervalMs={pollIntervalMs}
            onChangePollInterval={setPollIntervalMs}
            logs={logs}
            onRefreshMetrics={() => void loadMetrics(selectedHost.id, true)}
            onRefreshProcesses={() => void loadProcesses(selectedHost.id)}
            onLoadContainerStats={() => void loadContainerStats(selectedHost.id)}
            onKillProcess={handleKillProcess}
            onContainerAction={handleContainerAction}
            onInspectContainerLogs={(containerName) => {
              setLogService(containerName);
              setSubTab("logs");
              void loadLogs(selectedHost.id, containerName, { showErrorToast: true });
            }}
            onOpenTerminal={() => setSubTab("terminal")}
            onOpenLogs={() => setSubTab("logs")}
            onOpenSftp={() => {
              handleChangeSftpDrawerOpen(true);
              setSubTab("terminal");
            }}
            onSendErrorsToAi={() => void handleSendLogsToAi(logs)}
            onGoToDeploy={() => setSubTab("deploy")}
            onEditHost={() => {
              setEditingHost(selectedHost);
              setHostModalOpen(true);
            }}
          />
        )}

        {subTab === "logs" && selectedHost && (
          <LogsViewerView
            host={selectedHost}
            isTauri={isTauri}
            containers={metrics?.containers ?? []}
            discoveredSources={discoveredLogSources}
            discoveringSources={discoveringLogSources}
            onDiscoverSources={() => void discoverLogSources(selectedHost.id)}
            logs={logs}
            loadingLogs={loadingLogs}
            logService={logService}
            onChangeLogService={(svc) => {
              setLogService(svc);
              setSelectedLogIds([]);
              void loadLogs(selectedHost.id, svc, { showErrorToast: true });
            }}
            logLinesCount={logLinesCount}
            onChangeLogLinesCount={(lines) => {
              setLogLinesCount(lines);
              void loadLogs(selectedHost.id, logService, { lines, showErrorToast: false });
            }}
            logSince={logSince}
            onChangeLogSince={(since) => {
              setLogSince(since);
              void loadLogs(selectedHost.id, logService, { since, showErrorToast: false });
            }}
            logPollIntervalMs={logPollIntervalMs}
            onChangeLogPollInterval={setLogPollIntervalMs}
            selectedLogIds={selectedLogIds}
            onSetSelectedLogIds={setSelectedLogIds}
            onRefreshLogs={() => void loadLogs(selectedHost.id, logService, { showErrorToast: true })}
            onSendSelectedToAi={handleSendLogsToAi}
            onGoToDeploy={() => setSubTab("deploy")}
          />
        )}

        {selectedHost && (
          <div
            className={subTab === "terminal" ? "rw-workspace-pane" : "rw-workspace-pane rw-workspace-pane--inactive"}
            aria-hidden={subTab !== "terminal" || undefined}
          >
            <TerminalSftpWorkspace
              host={selectedHost}
              validHostIds={validHostIds}
              isTauri={isTauri}
              quickCommands={quickCommands}
              onSaveQuickCommand={async (item) => {
                const updated = await riffwaveApi.opsSaveQuickCommand(item);
                setQuickCommands(updated);
              }}
              onDeleteQuickCommand={async (id) => {
                const updated = await riffwaveApi.opsDeleteQuickCommand(id);
                setQuickCommands(updated);
              }}
              onSendTerminalExcerptToAi={handleSendTerminalExcerptToAi}
              onMaybeHostKeyError={maybeHandleHostKeyError}
              sftpDrawerOpen={sftpDrawerOpen}
              onChangeSftpDrawerOpen={handleChangeSftpDrawerOpen}
              hasWorkspace={hasWorkspace}
              workspacePath={workspacePath}
              localFiles={localFiles}
              onOpenWorkspace={() => void handleOpenWorkspace()}
              onRefreshLocal={() => void refreshLocalTree()}
              remotePath={remotePath}
              terminalCwd={terminalCwdByHost[selectedHost.id] ?? null}
              remoteFiles={remoteFiles}
              loadingRemote={loadingRemote}
              busyPath={sftpBusyPath}
              transfers={transfers}
              onCancelTransfer={(tid) => void riffwaveApi.opsSftpCancelTransfer(tid)}
              onNavigateRemote={navigateRemotePath}
              onRefreshRemote={() => void loadRemoteDir(selectedHost.id, remotePath, true)}
              onToggleBookmark={handleToggleBookmark}
              onMkdirRemote={handleSftpMkdir}
              onTouchRemote={handleSftpTouch}
              onRenameRemote={handleSftpRename}
              onDeleteRemote={handleSftpDelete}
              onOpenChmod={setChmodTarget}
              onOpenEditRemote={(e) => void handleOpenEditRemote(e)}
              onUploadFile={handleSftpUpload}
              onDownloadEntry={handleSftpDownload}
              onTailRemoteFile={(filePath) => {
                setLogService(filePath);
                setSelectedLogIds([]);
                setSubTab("logs");
                void loadLogs(selectedHost.id, filePath, { showErrorToast: true });
              }}
              onGoToDeploy={() => setSubTab("deploy")}
            />
          </div>
        )}

        {subTab === "tunnels" && selectedHost && (
          <TunnelsView
            host={selectedHost}
            isTauri={isTauri}
            tunnels={tunnels}
            loading={loadingTunnels}
            onSaveRule={handleSaveTunnelRule}
            onDeleteRule={handleDeleteTunnelRule}
            onStart={handleStartTunnel}
            onStop={handleStopTunnel}
            onGoToDeploy={() => setSubTab("deploy")}
          />
        )}
      </section>

      {/* Modals */}
      <HostEditorModal
        open={hostModalOpen}
        editingHost={editingHost}
        allHosts={hosts}
        isTauri={isTauri}
        onClose={() => {
          setHostModalOpen(false);
          setEditingHost(null);
        }}
        onSave={handleSaveHost}
        onDelete={handleDeleteHost}
        onMaybeHostKeyError={maybeHandleHostKeyError}
      />

      <RecipeEditorModal
        open={recipeModalOpen}
        editingRecipe={editingRecipe}
        hosts={hosts}
        defaultHostId={selectedHost?.id ?? ""}
        onClose={() => {
          setRecipeModalOpen(false);
          setEditingRecipe(null);
        }}
        onSave={handleSaveRecipe}
        onDelete={handleDeleteRecipe}
      />

      <HostKeyTrustModal
        prompt={hostKeyPrompt}
        onCancel={() => {
          pendingRetriesRef.current = [];
          activePromptKeyRef.current = "";
          setHostKeyPrompt(null);
        }}
        onTrust={handleTrustHostKey}
      />

      <SshConfigImportModal
        open={importModalOpen}
        onClose={() => setImportModalOpen(false)}
        onImported={(updated, count) => {
          setHosts(updated);
          notify("success", `已导入 ${count} 台 SSH 主机配置`);
        }}
      />

      <AuditLogModal
        open={auditModalOpen}
        hosts={hosts}
        onClose={() => setAuditModalOpen(false)}
      />

      <ChmodModal
        open={Boolean(chmodTarget)}
        remotePath={chmodTarget?.path ?? ""}
        initialOctal={chmodTarget?.permissionsOctal}
        onClose={() => setChmodTarget(null)}
        onConfirm={handleSftpChmodConfirm}
      />

      <RemoteFileEditorModal
        open={Boolean(editTarget)}
        remotePath={editTarget?.path ?? ""}
        preview={editPreview}
        loading={editLoading}
        onClose={() => setEditTarget(null)}
        onSave={handleSaveEditRemote}
        onDownload={
          editTarget && hasWorkspace
            ? () => void handleSftpDownload(editTarget)
            : undefined
        }
        onNotify={notify}
      />
    </div>
  );
}
