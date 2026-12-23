import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  Folder,
  PanelLeft,
  RefreshCw,
  Rocket,
  Terminal,
} from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { riffwaveApi } from "@/lib/riffwave-api";
import { formatBytes } from "@/lib/syntax";
import type {
  DeployRecipeDto,
  FileTreeNode,
  HostMetricsDto,
  HostProfileDto,
  LogStreamLine,
  SftpEntry,
  SshExecResult,
} from "@/types/riffwave";
import { DeployRecipesView } from "./deploy-ops/DeployRecipesView";
import { HostEditorModal } from "./deploy-ops/HostEditorModal";
import { HostsSidebar } from "./deploy-ops/HostsSidebar";
import { MetricsView } from "./deploy-ops/MetricsView";
import {
  NoHostsEmptyState,
  SegmentedTabs,
  type SegmentedTabItem,
} from "./deploy-ops/OpsEmptyStates";
import { RecipeEditorModal } from "./deploy-ops/RecipeEditorModal";
import { SftpView } from "./deploy-ops/SftpView";
import { TerminalLogsView } from "./deploy-ops/TerminalLogsView";

type OpsSubTab = "metrics" | "terminal" | "sftp" | "deploy";

export function DeployOpsWorkspace() {
  const {
    workspacePath,
    hasWorkspace,
    pickWorkspace,
    setLaunchpadOpen,
    isTauri,
    sidebarOpen,
    setSidebarOpen,
    createQuickCheckpoint,
    handoffToAi,
    notify,
  } = useWorkbench();

  const [subTab, setSubTab] = useState<OpsSubTab>("metrics");

  // Hosts & Modals (ZERO fake pre-seeded hosts!)
  const [hosts, setHosts] = useState<HostProfileDto[]>([]);
  const [selectedHostId, setSelectedHostId] = useState("");
  const [hostModalOpen, setHostModalOpen] = useState(false);
  const [editingHost, setEditingHost] = useState<HostProfileDto | null>(null);

  // Telemetry Metrics
  const [metrics, setMetrics] = useState<HostMetricsDto | null>(null);
  const [loadingMetrics, setLoadingMetrics] = useState(false);
  const [metricsError, setMetricsError] = useState<string | null>(null);

  // SSH Terminal & Live Logs (ZERO fake pre-selected logs!)
  const [sshHistoryByHost, setSshHistoryByHost] = useState<Record<string, SshExecResult[]>>({});
  const [runningCmd, setRunningCmd] = useState(false);
  const [logService, setLogService] = useState("all");
  const [logs, setLogs] = useState<LogStreamLine[]>([]);
  const [loadingLogs, setLoadingLogs] = useState(false);
  const [selectedLogIds, setSelectedLogIds] = useState<string[]>([]);

  // Dual-Pane SFTP
  const [localFiles, setLocalFiles] = useState<FileTreeNode[]>([]);
  const [remotePath, setRemotePath] = useState("/");
  const [remoteFiles, setRemoteFiles] = useState<SftpEntry[]>([]);
  const [loadingRemote, setLoadingRemote] = useState(false);
  const [sftpBusyPath, setSftpBusyPath] = useState<string | null>(null);

  // Deploy Recipes & Modal (Full CRUD!)
  const [recipes, setRecipes] = useState<DeployRecipeDto[]>([]);
  const [recipeModalOpen, setRecipeModalOpen] = useState(false);
  const [editingRecipe, setEditingRecipe] = useState<DeployRecipeDto | null>(null);
  const [runningRecipeId, setRunningRecipeId] = useState<string | null>(null);

  const selectedHost = useMemo(
    () => hosts.find((h) => h.id === selectedHostId) ?? hosts[0] ?? null,
    [hosts, selectedHostId]
  );

  // Initial load: real persisted hosts, recipes, and workspace file tree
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
      const [hList, rList] = await Promise.all([
        riffwaveApi.opsListHosts().catch(() => []),
        riffwaveApi.opsListRecipes().catch(() => []),
      ]);
      if (!active) return;
      setHosts(hList);
      setRecipes(rList);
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

  // Real Host Probe Loaders
  const loadMetrics = useCallback(
    async (hostId: string, showErrorToast = false) => {
      if (!hostId) {
        setMetrics(null);
        setMetricsError(null);
        return;
      }
      setLoadingMetrics(true);
      setMetricsError(null);
      try {
        const res = await riffwaveApi.opsFetchMetrics(hostId);
        setMetrics(res);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setMetrics(null);
        setMetricsError(msg);
        if (showErrorToast) {
          notify("warn", "采集服务器指标失败", msg);
        }
      } finally {
        setLoadingMetrics(false);
      }
    },
    [notify]
  );

  const loadLogs = useCallback(
    async (hostId: string, svc: string, showErrorToast = false) => {
      if (!hostId) {
        setLogs([]);
        return;
      }
      setLoadingLogs(true);
      try {
        const list = await riffwaveApi.opsTailLogs(hostId, svc, 60);
        setLogs(list);
        setSelectedLogIds((prev) => prev.filter((id) => list.some((l) => l.id === id)));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setLogs([]);
        if (showErrorToast) {
          notify("warn", "读取服务器日志流失败", msg);
        }
      } finally {
        setLoadingLogs(false);
      }
    },
    [notify]
  );

  const loadRemoteDir = useCallback(
    async (hostId: string, targetPath: string, showErrorToast = false) => {
      if (!hostId) {
        setRemoteFiles([]);
        return;
      }
      setLoadingRemote(true);
      try {
        const entries = await riffwaveApi.opsListRemoteDir(hostId, targetPath);
        setRemoteFiles(entries);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setRemoteFiles([]);
        if (showErrorToast) {
          notify("warn", "加载远程 SFTP 目录失败", msg);
        }
      } finally {
        setLoadingRemote(false);
      }
    },
    [notify]
  );

  // Trigger host probes when selectedHost changes
  useEffect(() => {
    const hostId = selectedHost?.id ?? "";
    if (!hostId) {
      setMetrics(null);
      setMetricsError(null);
      setLogs([]);
      setSelectedLogIds([]);
      setRemoteFiles([]);
      return;
    }
    void loadMetrics(hostId, false);
    void loadLogs(hostId, logService, false);
  }, [selectedHost?.id, logService, loadMetrics, loadLogs]);

  // Trigger SFTP directory listing when host or remotePath changes in Pro SFTP tab
  useEffect(() => {
    const hostId = selectedHost?.id ?? "";
    if (!hostId || subTab !== "sftp") return;
    void loadRemoteDir(hostId, remotePath, false);
  }, [selectedHost?.id, remotePath, subTab, loadRemoteDir]);

  // Derived real services list (ZERO fake hardcoded services)
  const availableServices = useMemo(() => {
    const set = new Set<string>();
    if (metrics) {
      for (const c of metrics.containers) {
        if (c.name) set.add(c.name);
      }
    }
    for (const l of logs) {
      if (l.service) set.add(l.service);
    }
    if (logService !== "all" && logService.trim()) {
      set.add(logService);
    }
    return Array.from(set).sort();
  }, [metrics, logs, logService]);

  const errorCount = useMemo(
    () => logs.filter((l) => l.level === "error").length,
    [logs]
  );

  /* ==================== Host CRUD ==================== */
  const handleSaveHost = async (dto: HostProfileDto) => {
    const updated = await riffwaveApi.opsSaveHost(dto);
    setHosts(updated);
    setSelectedHostId(dto.id);
    notify("success", editingHost ? "已更新服务器配置" : "已添加远程服务器", dto.name);
  };

  const handleDeleteHost = async (hostId: string) => {
    const target = hosts.find((h) => h.id === hostId);
    const updated = await riffwaveApi.opsDeleteHost(hostId);
    setHosts(updated);
    setSelectedHostId((prev) => (prev === hostId ? (updated[0]?.id ?? "") : prev));
    notify("info", "已删除服务器节点", target?.name);
  };

  /* ==================== SSH & Logs ==================== */
  const currentSshHistory = selectedHost ? sshHistoryByHost[selectedHost.id] ?? [] : [];

  const handleRunSsh = async (command: string) => {
    if (!selectedHost || runningCmd) return;
    setRunningCmd(true);
    const started = performance.now();
    try {
      const res = await riffwaveApi.opsExecSsh(selectedHost.id, command);
      setSshHistoryByHost((prev) => ({
        ...prev,
        [selectedHost.id]: [res, ...(prev[selectedHost.id] ?? [])],
      }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const fallbackResult: SshExecResult = {
        command,
        stdout: "",
        stderr: msg,
        exitCode: 1,
        durationMs: Math.round(performance.now() - started),
        timestamp: new Date().toLocaleTimeString(),
      };
      setSshHistoryByHost((prev) => ({
        ...prev,
        [selectedHost.id]: [fallbackResult, ...(prev[selectedHost.id] ?? [])],
      }));
      notify("warn", "SSH 命令未能执行", msg);
    } finally {
      setRunningCmd(false);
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
      candidateLogs
        .slice(-15)
        .map((l) => `[${l.timestamp}] [${l.service}] ${l.text}`)
        .join("\n");

    if (!excerpt) {
      notify("warn", "暂无可回传的日志内容", "请先采集日志并勾选或划选报错片段。");
      return;
    }

    const serviceName =
      chosenLines[0]?.service ||
      errorLines[0]?.service ||
      (logService !== "all" ? logService : candidateLogs[0]?.service || "system");

    try {
      const diag = await riffwaveApi.opsLogToDiagnostic(selectedHost.name, serviceName, excerpt);
      handoffToAi(diag);
    } catch (err) {
      notify("error", "生成诊断上下文失败", err instanceof Error ? err.message : String(err));
    }
  };

  /* ==================== SFTP ==================== */
  const handleOpenWorkspace = async () => {
    const picked = await pickWorkspace();
    if (!picked && !isTauri) {
      setLaunchpadOpen(true);
    }
  };

  const handleSftpMkdir = async (folderName: string) => {
    if (!selectedHost) return;
    const base = remotePath === "/" ? "" : remotePath.replace(/\/+$/, "");
    const target = `${base}/${folderName}`;
    try {
      const updated = await riffwaveApi.opsSftpMkdir(selectedHost.id, target);
      setRemoteFiles(updated);
      notify("success", "已在远程服务器创建目录", target);
    } catch (err) {
      notify("error", "创建远程目录失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleSftpUpload = async (file: FileTreeNode) => {
    if (!selectedHost || !hasWorkspace) return;
    const base = remotePath === "/" ? "" : remotePath.replace(/\/+$/, "");
    const targetRemote = `${base}/${file.name}`;
    setSftpBusyPath(file.path);
    try {
      const summary = await riffwaveApi.opsSftpUpload(
        selectedHost.id,
        workspacePath,
        file.path,
        targetRemote
      );
      const updatedRemote = await riffwaveApi.opsListRemoteDir(selectedHost.id, remotePath);
      setRemoteFiles(updatedRemote);
      notify(
        "success",
        "SFTP 文件上传完成",
        `${file.name} → ${summary.remotePath} (${formatBytes(summary.bytesTransferred)}, ${summary.durationMs} ms)`
      );
    } catch (err) {
      notify("error", "SFTP 上传失败", err instanceof Error ? err.message : String(err));
    } finally {
      setSftpBusyPath(null);
    }
  };

  const handleSftpDownload = async (entry: SftpEntry) => {
    if (!selectedHost || !hasWorkspace) return;
    setSftpBusyPath(entry.path);
    try {
      const summary = await riffwaveApi.opsSftpDownload(
        selectedHost.id,
        entry.path,
        workspacePath,
        entry.name
      );
      await refreshLocalTree();
      notify(
        "success",
        "SFTP 文件下载完成",
        `${entry.name} (${formatBytes(summary.bytesTransferred)}, ${summary.durationMs} ms)`
      );
    } catch (err) {
      notify("error", "SFTP 下载失败", err instanceof Error ? err.message : String(err));
    } finally {
      setSftpBusyPath(null);
    }
  };

  /* ==================== Deploy Recipes CRUD & Execution ==================== */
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
      notify("success", "发布配方执行完成", recipe.name);
    } catch (err) {
      notify("error", "发布执行失败", err instanceof Error ? err.message : String(err));
    } finally {
      setRunningRecipeId(null);
    }
  };

  /* ==================== Navigation Tabs ==================== */
  const tabItems: ReadonlyArray<SegmentedTabItem<OpsSubTab>> = useMemo(
    () => [
      { id: "metrics", label: "服务器监控", icon: Activity },
      { id: "terminal", label: "SSH 终端与日志", icon: Terminal, badge: errorCount },
      { id: "sftp", label: "双栏 SFTP", icon: Folder },
      { id: "deploy", label: "发布配方", icon: Rocket },
    ],
    [errorCount]
  );

  const activeTabId: OpsSubTab = tabItems.some((t) => t.id === subTab)
    ? subTab
    : tabItems[0].id;

  const hostDotColor =
    selectedHost?.status === "online"
      ? "var(--status-ok)"
      : selectedHost?.status === "degraded"
        ? "var(--status-warn)"
        : "var(--text-muted)";

  return (
    <div className="flex-1 flex min-h-0 min-w-0 overflow-hidden">
      {/* Collapsible Left Hosts Sidebar (248px, Ctrl+B) */}
      {sidebarOpen && (
        <HostsSidebar
          hosts={hosts}
          selectedHostId={selectedHost?.id ?? ""}
          recipeCount={recipes.length}
          onSelectHost={(id) => {
            setSelectedHostId(id);
            setLogService("all");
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
          onDeleteHost={handleDeleteHost}
          onJumpToDeploy={() => setSubTab("deploy")}
        />
      )}

      {/* Main Content Area */}
      <section
        className="flex-1 flex flex-col min-w-0 min-h-0"
        style={{ backgroundColor: "var(--bg-canvas)" }}
      >
        {/* Top Sub-Navigation Toolbar (42px) */}
        <header
          className="h-[42px] px-3.5 border-b flex items-center justify-between gap-2.5 shrink-0"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          {/* Left: Sidebar Toggle + Selected Host Summary */}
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
                className="flex items-center gap-2 min-w-0 px-2 py-1 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                title="点击编辑当前服务器配置"
              >
                <span
                  className="w-2 h-2 rounded-full shrink-0"
                  style={{ backgroundColor: hostDotColor }}
                />
                <span className="text-body-sm font-semibold text-[var(--text-primary)] truncate max-w-[140px]">
                  {selectedHost.name}
                </span>
                <span className="text-caption font-mono-code tabular-nums text-[var(--text-muted)] truncate hidden xl:inline max-w-[200px]">
                  · {selectedHost.username}@{selectedHost.host}:{selectedHost.port}
                </span>
              </button>
            ) : (
              <span className="text-body-sm font-medium text-[var(--text-muted)] truncate">
                Deploy &amp; Ops
              </span>
            )}
          </div>

          {/* Center / Right: Sliding Segmented Sub-Tabs */}
          <div className="flex items-center gap-2 shrink-0">
            <SegmentedTabs
              items={tabItems}
              activeId={activeTabId}
              onChange={(next) => setSubTab(next)}
              ariaLabel="运维与发布视图切换"
            />

            {activeTabId === "metrics" && selectedHost && (
              <button
                type="button"
                disabled={loadingMetrics || loadingLogs}
                onClick={() => {
                  void loadMetrics(selectedHost.id, true);
                  void loadLogs(selectedHost.id, logService, false);
                }}
                className="rw-btn py-1 px-2.5 text-footnote shrink-0"
                title="刷新服务器实时指标与日志"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${loadingMetrics || loadingLogs ? "animate-spin" : ""}`}
                />
                <span className="hidden sm:inline">刷新</span>
              </button>
            )}
          </div>
        </header>

        {/* SUB-VIEW: DEPLOY RECIPES (Accessible with or without hosts!) */}
        {activeTabId === "deploy" && (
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
            onAddHost={() => {
              setEditingHost(null);
              setHostModalOpen(true);
            }}
          />
        )}

        {/* HOST-DEPENDENT VIEWS: Show welcoming empty state if no hosts exist */}
        {activeTabId !== "deploy" && !selectedHost && (
          <NoHostsEmptyState
            onAddHost={() => {
              setEditingHost(null);
              setHostModalOpen(true);
            }}
            onGoToDeploy={() => setSubTab("deploy")}
            recipeCount={recipes.length}
          />
        )}

        {/* PRO SUB-VIEW: METRICS & CONTAINERS */}
        {activeTabId === "metrics" && selectedHost && (
          <MetricsView
            host={selectedHost}
            isTauri={isTauri}
            metrics={metrics}
            loadingMetrics={loadingMetrics}
            metricsError={metricsError}
            logs={logs}
            onRefreshMetrics={() => void loadMetrics(selectedHost.id, true)}
            onInspectContainerLogs={(containerName) => {
              setLogService(containerName);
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

        {/* PRO SUB-VIEW: SSH TERMINAL & LIVE LOG STREAM */}
        {activeTabId === "terminal" && selectedHost && (
          <TerminalLogsView
            host={selectedHost}
            isTauri={isTauri}
            sshHistory={currentSshHistory}
            runningCmd={runningCmd}
            onRunSsh={handleRunSsh}
            onClearSshHistory={() =>
              setSshHistoryByHost((prev) => ({ ...prev, [selectedHost.id]: [] }))
            }
            logs={logs}
            loadingLogs={loadingLogs}
            logService={logService}
            onChangeLogService={setLogService}
            availableServices={availableServices}
            selectedLogIds={selectedLogIds}
            onToggleLogId={(id) =>
              setSelectedLogIds((prev) =>
                prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
              )
            }
            onSetSelectedLogIds={setSelectedLogIds}
            onRefreshLogs={() => void loadLogs(selectedHost.id, logService, true)}
            onSendSelectedToAi={handleSendLogsToAi}
            onGoToDeploy={() => setSubTab("deploy")}
          />
        )}

        {/* PRO SUB-VIEW: DUAL-PANE SFTP */}
        {activeTabId === "sftp" && selectedHost && (
          <SftpView
            host={selectedHost}
            isTauri={isTauri}
            hasWorkspace={hasWorkspace}
            workspacePath={workspacePath}
            localFiles={localFiles}
            onOpenWorkspace={() => void handleOpenWorkspace()}
            onRefreshLocal={() => void refreshLocalTree()}
            remotePath={remotePath}
            remoteFiles={remoteFiles}
            loadingRemote={loadingRemote}
            busyPath={sftpBusyPath}
            onNavigateRemote={setRemotePath}
            onRefreshRemote={() => void loadRemoteDir(selectedHost.id, remotePath, true)}
            onMkdirRemote={handleSftpMkdir}
            onUploadFile={handleSftpUpload}
            onDownloadEntry={handleSftpDownload}
            onGoToDeploy={() => setSubTab("deploy")}
          />
        )}
      </section>

      {/* Native <dialog> Modals */}
      <HostEditorModal
        open={hostModalOpen}
        editingHost={editingHost}
        onClose={() => {
          setHostModalOpen(false);
          setEditingHost(null);
        }}
        onSave={handleSaveHost}
        onDelete={handleDeleteHost}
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
    </div>
  );
}
