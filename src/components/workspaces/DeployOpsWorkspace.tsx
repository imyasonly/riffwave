import { useCallback, useEffect, useState } from "react";
import {
  Activity,
  Box,
  CheckCircle2,
  Cpu,
  Download,
  Folder,
  FolderPlus,
  HardDrive,
  MemoryStick,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  Server,
  ShieldCheck,
  Sparkles,
  Terminal,
  Upload,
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

type OpsSubTab = "metrics" | "terminal" | "sftp" | "deploy";

function MiniSparkline({ values, color }: { values: number[]; color: string }) {
  if (values.length < 2) return null;
  const max = Math.max(100, ...values);
  const w = 110;
  const h = 28;
  const pts = values
    .map((v, i) => {
      const x = (i / (values.length - 1)) * w;
      const y = h - (v / max) * (h - 4) - 2;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");

  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
      <polyline fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" points={pts} />
    </svg>
  );
}

export function DeployOpsWorkspace() {
  const { workspacePath, createQuickCheckpoint, handoffToAi, notify } = useWorkbench();

  const [subTab, setSubTab] = useState<OpsSubTab>("metrics");
  const [hosts, setHosts] = useState<HostProfileDto[]>([]);
  const [selectedHostId, setSelectedHostId] = useState("host-sg-prod");
  const [metrics, setMetrics] = useState<HostMetricsDto | null>(null);

  // Add Host form
  const [addingHost, setAddingHost] = useState(false);
  const [hostForm, setHostForm] = useState({
    name: "",
    host: "",
    port: 22,
    username: "deploy",
    authKind: "key" as "key" | "password",
    keyPath: "~/.ssh/id_ed25519",
    password: "",
  });
  const [sftpBusyPath, setSftpBusyPath] = useState<string | null>(null);

  // SSH Terminal + Live Log Stream
  const [sshCmd, setSshCmd] = useState("docker ps --format 'table {{.Names}}\\t{{.Status}}\\t{{.Ports}}'");
  const [sshHistory, setSshHistory] = useState<SshExecResult[]>([]);
  const [runningCmd, setRunningCmd] = useState(false);
  const [logService, setLogService] = useState("all");
  const [logs, setLogs] = useState<LogStreamLine[]>([]);
  const [selectedLogIds, setSelectedLogIds] = useState<string[]>(["log-4", "log-5", "log-6"]);

  // Dual-Pane SFTP
  const [localFiles, setLocalFiles] = useState<FileTreeNode[]>([]);
  const [remotePath, setRemotePath] = useState("/srv/riffwave");
  const [remoteFiles, setRemoteFiles] = useState<SftpEntry[]>([]);

  // One-Click Deploy Recipes
  const [recipes, setRecipes] = useState<DeployRecipeDto[]>([]);
  const [runningRecipeId, setRunningRecipeId] = useState<string | null>(null);

  const selectedHost = hosts.find((h) => h.id === selectedHostId) ?? hosts[0] ?? null;

  const loadMetrics = useCallback(async (hostId: string) => {
    try {
      const m = await riffwaveApi.opsFetchMetrics(hostId);
      setMetrics(m);
    } catch (err) {
      notify("warn", "采集服务器指标失败", String(err));
    }
  }, [notify]);

  const loadLogs = useCallback(async (hostId: string, svc: string) => {
    try {
      const list = await riffwaveApi.opsTailLogs(hostId, svc, 50);
      setLogs(list);
    } catch (err) {
      setLogs([]);
      notify("warn", "读取服务器日志流失败", String(err));
    }
  }, [notify]);

  useEffect(() => {
    void (async () => {
      const [hList, rList, localTree] = await Promise.all([
        riffwaveApi.opsListHosts(),
        riffwaveApi.opsListRecipes(),
        riffwaveApi.buildFileTree(workspacePath, false),
      ]);
      setHosts(hList);
      setRecipes(rList);
      setLocalFiles(localTree);
      if (hList.length > 0) {
        setSelectedHostId(hList[0].id);
      }
    })();
  }, [workspacePath]);

  useEffect(() => {
    if (!selectedHostId) return;
    void loadMetrics(selectedHostId);
    void loadLogs(selectedHostId, logService);
    void (async () => {
      try {
        const entries = await riffwaveApi.opsListRemoteDir(selectedHostId, remotePath);
        setRemoteFiles(entries);
      } catch (err) {
        setRemoteFiles([]);
        notify("warn", "加载远程 SFTP 目录失败", String(err));
      }
    })();
  }, [selectedHostId, logService, remotePath, loadMetrics, loadLogs, notify]);

  const handleSaveHost = async () => {
    if (!hostForm.name.trim() || !hostForm.host.trim()) return;
    if (hostForm.authKind === "password" && !hostForm.password) {
      notify("warn", "请输入 SSH 登录密码");
      return;
    }
    try {
      const saved = await riffwaveApi.opsSaveHost({
        id: `host-${Date.now()}`,
        name: hostForm.name.trim(),
        host: hostForm.host.trim(),
        port: hostForm.port,
        username: hostForm.username.trim() || "root",
        authKind: hostForm.authKind,
        keyPath: hostForm.authKind === "key" ? hostForm.keyPath.trim() : undefined,
        password: hostForm.authKind === "password" ? hostForm.password : undefined,
        status: "online",
      });
      setHosts(saved);
      setAddingHost(false);
      setHostForm({
        name: "",
        host: "",
        port: 22,
        username: "deploy",
        authKind: "key",
        keyPath: "~/.ssh/id_ed25519",
        password: "",
      });
      notify("success", "已保存服务器连接配置", hostForm.name);
    } catch (err) {
      notify("error", "保存服务器配置失败", String(err));
    }
  };

  const handleSftpUpload = async (file: FileTreeNode) => {
    if (!selectedHost) return;
    const targetRemote = `${remotePath.replace(/\/+$/, "")}/${file.name}`;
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
        `${file.name} → ${summary.remotePath} (${formatBytes(summary.bytesTransferred)}, ${summary.durationMs}ms)`
      );
    } catch (err) {
      notify("error", "SFTP 上传失败", String(err));
    } finally {
      setSftpBusyPath(null);
    }
  };

  const handleSftpDownload = async (entry: SftpEntry) => {
    if (!selectedHost) return;
    const localRel = entry.name;
    setSftpBusyPath(entry.path);
    try {
      const summary = await riffwaveApi.opsSftpDownload(
        selectedHost.id,
        entry.path,
        workspacePath,
        localRel
      );
      const updatedLocal = await riffwaveApi.buildFileTree(workspacePath, false);
      setLocalFiles(updatedLocal);
      notify(
        "success",
        "SFTP 文件下载完成",
        `${entry.name} (${formatBytes(summary.bytesTransferred)}, ${summary.durationMs}ms)`
      );
    } catch (err) {
      notify("error", "SFTP 下载失败", String(err));
    } finally {
      setSftpBusyPath(null);
    }
  };

  const handleRunSsh = async () => {
    if (!sshCmd.trim() || !selectedHost || runningCmd) return;
    setRunningCmd(true);
    try {
      const res = await riffwaveApi.opsExecSsh(selectedHost.id, sshCmd.trim());
      setSshHistory((prev) => [res, ...prev]);
      setSshCmd("");
    } catch (err) {
      notify("error", "SSH 命令执行失败", String(err));
    } finally {
      setRunningCmd(false);
    }
  };

  const toggleLogSelection = (id: string) => {
    setSelectedLogIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleSendSelectedLogsToAi = async () => {
    if (!selectedHost) return;
    const browserSelection = window.getSelection()?.toString().trim();
    const chosenLines = logs.filter((l) => selectedLogIds.includes(l.id));
    const excerpt =
      browserSelection ||
      chosenLines.map((l) => `[${l.timestamp}] [${l.service}] ${l.text}`).join("\n") ||
      logs
        .filter((l) => l.level === "error")
        .map((l) => `[${l.timestamp}] [${l.service}] ${l.text}`)
        .join("\n");

    if (!excerpt) {
      notify("warn", "请先框选或点选报错日志行");
      return;
    }

    const serviceName = chosenLines[0]?.service || (logService === "all" ? "billing-worker" : logService);
    const diag = await riffwaveApi.opsLogToDiagnostic(selectedHost.name, serviceName, excerpt);
    handoffToAi(diag);
  };

  const handleRunDeploy = async (recipe: DeployRecipeDto) => {
    setRunningRecipeId(recipe.id);
    try {
      if (recipe.createCheckpointBeforeDeploy) {
        await createQuickCheckpoint(`发布「${recipe.name}」前自动安全存档`);
      }
      const updated = await riffwaveApi.opsRunRecipe(recipe.id);
      setRecipes((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
      notify("success", "一键发布配方执行成功", recipe.name);
    } catch (err) {
      notify("error", "发布执行失败", String(err));
    } finally {
      setRunningRecipeId(null);
    }
  };

  const memPct = metrics ? Math.round((metrics.memUsedMb / Math.max(1, metrics.memTotalMb)) * 100) : 0;
  const diskPct = metrics ? Math.round((metrics.diskUsedGb / Math.max(1, metrics.diskTotalGb)) * 100) : 0;

  return (
    <div className="flex-1 flex min-h-0 overflow-hidden">
      {/* LEFT SIDEBAR: Server Host Profiles + Quick Deploy Recipes */}
      <section
        className="w-[290px] shrink-0 border-r flex flex-col min-h-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div
          className="h-10 px-3 border-b flex items-center justify-between shrink-0"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <span className="text-[12px] font-semibold flex items-center gap-1.5">
            <Server className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />
            服务器节点清单
          </span>
          <button
            type="button"
            onClick={() => setAddingHost((v) => !v)}
            className="rw-btn rw-btn-ghost p-1 text-[var(--accent-cyan)]"
            title="新增服务器节点"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-3 space-y-3">
          {addingHost && (
            <div
              className="rounded-lg p-2.5 border space-y-2"
              style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--accent-cyan)" }}
            >
              <input
                type="text"
                placeholder="服务器名称（如：香港主节点）"
                value={hostForm.name}
                onChange={(e) => setHostForm({ ...hostForm, name: e.target.value })}
                className="rw-input w-full"
              />
              <div className="grid grid-cols-3 gap-1.5">
                <input
                  type="text"
                  placeholder="IP / 域名"
                  value={hostForm.host}
                  onChange={(e) => setHostForm({ ...hostForm, host: e.target.value })}
                  className="rw-input col-span-2 font-mono-code text-[11px]"
                />
                <input
                  type="number"
                  value={hostForm.port}
                  onChange={(e) => setHostForm({ ...hostForm, port: Number(e.target.value) || 22 })}
                  className="rw-input font-mono-code text-[11px]"
                />
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <input
                  type="text"
                  placeholder="用户名"
                  value={hostForm.username}
                  onChange={(e) => setHostForm({ ...hostForm, username: e.target.value })}
                  className="rw-input font-mono-code text-[11px]"
                />
                <select
                  value={hostForm.authKind}
                  onChange={(e) => setHostForm({ ...hostForm, authKind: e.target.value as "key" | "password" })}
                  className="rw-input text-[11px]"
                >
                  <option value="key">SSH 密钥</option>
                  <option value="password">密码认证</option>
                </select>
              </div>
              {hostForm.authKind === "key" ? (
                <input
                  type="text"
                  placeholder="私钥路径（如 ~/.ssh/id_ed25519）"
                  value={hostForm.keyPath}
                  onChange={(e) => setHostForm({ ...hostForm, keyPath: e.target.value })}
                  className="rw-input w-full font-mono-code text-[11px]"
                />
              ) : (
                <input
                  type="password"
                  placeholder="SSH 登录密码（本地加密脱敏存储）"
                  value={hostForm.password}
                  onChange={(e) => setHostForm({ ...hostForm, password: e.target.value })}
                  className="rw-input w-full font-mono-code text-[11px]"
                />
              )}
              <div className="flex justify-end gap-1.5">
                <button type="button" onClick={() => setAddingHost(false)} className="rw-btn text-[11px] py-1">
                  取消
                </button>
                <button type="button" onClick={() => void handleSaveHost()} className="rw-btn rw-btn-primary text-[11px] py-1">
                  保存服务器
                </button>
              </div>
            </div>
          )}

          {/* Hosts List */}
          <div className="space-y-1.5">
            {hosts.map((h) => {
              const active = selectedHost?.id === h.id;
              const dotColor =
                h.status === "online"
                  ? "var(--status-ok)"
                  : h.status === "degraded"
                    ? "var(--status-warn)"
                    : "var(--status-err)";
              return (
                <button
                  key={h.id}
                  type="button"
                  onClick={() => setSelectedHostId(h.id)}
                  className="w-full text-left rounded-lg p-2.5 border transition-colors cursor-pointer"
                  style={{
                    backgroundColor: active ? "var(--bg-selected)" : "var(--bg-inset)",
                    borderColor: active ? "var(--accent-orange)" : "var(--border-subtle)",
                  }}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: dotColor }} />
                      <span className="text-[12.5px] font-medium truncate">{h.name}</span>
                    </div>
                    {h.regionTag && (
                      <span className="text-[10px] font-mono-code text-[var(--text-muted)] shrink-0">
                        {h.regionTag}
                      </span>
                    )}
                  </div>
                  <div className="mt-1 text-[11px] font-mono-code text-[var(--text-muted)]">
                    {h.username}@{h.host}:{h.port}
                  </div>
                </button>
              );
            })}
          </div>

          {/* Quick Deploy Recipes Summary */}
          <div className="pt-3 border-t space-y-2" style={{ borderColor: "var(--border-subtle)" }}>
            <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              一键发布配方
            </div>
            {recipes.map((recipe) => (
              <div
                key={recipe.id}
                className="rounded-lg p-2.5 border space-y-2"
                style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="text-[12px] font-medium truncate">{recipe.name}</span>
                  <button
                    type="button"
                    onClick={() => {
                      setSubTab("deploy");
                      void handleRunDeploy(recipe);
                    }}
                    disabled={runningRecipeId === recipe.id}
                    className="rw-btn rw-btn-primary py-0.5 px-2 text-[11px]"
                  >
                    <Rocket className="w-3 h-3" />
                    发布
                  </button>
                </div>
                <p className="text-[11px] text-[var(--text-muted)]">{recipe.description}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* RIGHT MAIN: Sub-Tabs for Metrics / SSH + Logs / SFTP / Deploy */}
      <section className="flex-1 flex flex-col min-w-0 min-h-0" style={{ backgroundColor: "var(--bg-canvas)" }}>
        {/* Sub-Header */}
        <div
          className="h-11 px-3.5 border-b flex items-center justify-between gap-2 shrink-0"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-1">
            {(
              [
                { id: "metrics", label: "实时监控与容器", icon: Activity },
                { id: "terminal", label: "SSH 终端与实时日志", icon: Terminal },
                { id: "sftp", label: "双栏 SFTP 文件管理", icon: Folder },
                { id: "deploy", label: "一键发布配方", icon: Rocket },
              ] as const
            ).map((t) => {
              const Icon = t.icon;
              const active = subTab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setSubTab(t.id)}
                  className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[12px] font-medium cursor-pointer transition-colors"
                  style={
                    active
                      ? {
                          backgroundColor: "var(--accent-orange-soft)",
                          color: "var(--accent-orange)",
                          boxShadow: "inset 0 0 0 1px rgba(249, 115, 22, 0.32)",
                        }
                      : { color: "var(--text-secondary)" }
                  }
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{t.label}</span>
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2">
            {selectedHost && (
              <span className="text-[11.5px] font-mono-code text-[var(--text-muted)]">
                纯 Rust russh 无侵入探针 · {selectedHost.host}
              </span>
            )}
            <button
              type="button"
              onClick={() => selectedHost && void loadMetrics(selectedHost.id)}
              className="rw-btn text-[11.5px] py-1"
            >
              <RefreshCw className="w-3 h-3" />
              刷新指标
            </button>
          </div>
        </div>

        {/* SUB-TAB 1: REAL-TIME SERVER METRICS + DOCKER CONTAINERS + LIVE ERROR CARD */}
        {subTab === "metrics" && metrics && (
          <div className="flex-1 overflow-y-auto p-4 space-y-4">
            {/* Metric Telemetry Cards */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {/* CPU Card */}
              <div
                className="rounded-xl border p-3.5 space-y-2"
                style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
              >
                <div className="flex items-center justify-between">
                  <span className="text-[11.5px] text-[var(--text-muted)] flex items-center gap-1.5">
                    <Cpu className="w-3.5 h-3.5 text-[var(--accent-orange)]" /> CPU 负载
                  </span>
                  <span className="text-[10.5px] font-mono-code text-[var(--text-faint)]">
                    Load {metrics.loadAvg.join(" / ")}
                  </span>
                </div>
                <div className="flex items-end justify-between">
                  <span className="text-[22px] font-bold font-mono-code text-[var(--text-primary)]">
                    {metrics.cpuUsagePercent}%
                  </span>
                  <MiniSparkline values={metrics.cpuHistory} color="#f97316" />
                </div>
                <div className="text-[11px] text-[var(--text-muted)]">运行时间：{metrics.uptimeHuman}</div>
              </div>

              {/* Memory Card */}
              <div
                className="rounded-xl border p-3.5 space-y-2.5"
                style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
              >
                <div className="flex items-center justify-between">
                  <span className="text-[11.5px] text-[var(--text-muted)] flex items-center gap-1.5">
                    <MemoryStick className="w-3.5 h-3.5 text-[var(--accent-cyan)]" /> 内存占用
                  </span>
                  <span className="text-[11px] font-mono-code text-[var(--accent-cyan)]">{memPct}%</span>
                </div>
                <div className="text-[20px] font-bold font-mono-code">
                  {(metrics.memUsedMb / 1024).toFixed(1)} <span className="text-[12px] font-normal text-[var(--text-muted)]">/ {(metrics.memTotalMb / 1024).toFixed(0)} GB</span>
                </div>
                <div className="h-1.5 rounded-full overflow-hidden" style={{ backgroundColor: "var(--bg-hover)" }}>
                  <div className="h-full rounded-full" style={{ width: `${memPct}%`, backgroundColor: "var(--accent-cyan)" }} />
                </div>
              </div>

              {/* Disk Card */}
              <div
                className="rounded-xl border p-3.5 space-y-2.5"
                style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
              >
                <div className="flex items-center justify-between">
                  <span className="text-[11.5px] text-[var(--text-muted)] flex items-center gap-1.5">
                    <HardDrive className="w-3.5 h-3.5 text-[var(--accent-teal)]" /> 磁盘空间 ({metrics.diskMount})
                  </span>
                  <span className="text-[11px] font-mono-code text-[var(--accent-teal)]">{diskPct}%</span>
                </div>
                <div className="text-[20px] font-bold font-mono-code">
                  {metrics.diskUsedGb} <span className="text-[12px] font-normal text-[var(--text-muted)]">/ {metrics.diskTotalGb} GB</span>
                </div>
                <div className="h-1.5 rounded-full overflow-hidden" style={{ backgroundColor: "var(--bg-hover)" }}>
                  <div className="h-full rounded-full" style={{ width: `${diskPct}%`, backgroundColor: "var(--accent-teal)" }} />
                </div>
              </div>
            </div>

            {/* Docker Containers Table */}
            <div
              className="rounded-xl border overflow-hidden"
              style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
            >
              <div
                className="px-4 py-2.5 border-b flex items-center justify-between"
                style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
              >
                <span className="text-[12.5px] font-semibold flex items-center gap-1.5">
                  <Box className="w-4 h-4 text-[var(--accent-cyan)]" />
                  Docker 容器实例 ({metrics.containers.length})
                </span>
                <span className="text-[11px] font-mono-code text-[var(--text-muted)]">
                  采集时间 {metrics.collectedAt}
                </span>
              </div>
              <div className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
                {metrics.containers.map((c) => (
                  <div key={c.id} className="px-4 py-2.5 flex items-center justify-between gap-3 text-[12px]">
                    <div className="min-w-0 flex items-center gap-2.5">
                      <span
                        className="w-2 h-2 rounded-full shrink-0"
                        style={{
                          backgroundColor:
                            c.state === "running"
                              ? "var(--status-ok)"
                              : c.state === "restarting"
                                ? "var(--status-err)"
                                : "var(--text-faint)",
                        }}
                      />
                      <div className="min-w-0">
                        <div className="font-mono-code font-semibold truncate">{c.name}</div>
                        <div className="text-[11px] font-mono-code text-[var(--text-muted)] truncate">{c.image}</div>
                      </div>
                    </div>
                    <div className="flex items-center gap-4 shrink-0 font-mono-code text-[11px]">
                      <span className="text-[var(--text-secondary)] hidden xl:inline">{c.ports}</span>
                      <span
                        className="rw-badge"
                        style={
                          c.state === "running"
                            ? { backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }
                            : { backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }
                        }
                      >
                        {c.status}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setLogService(c.name);
                          setSubTab("terminal");
                        }}
                        className="rw-btn py-1 px-2 text-[11px]"
                      >
                        查看日志
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Live Server Error Callout Card (matching Nano Banana mockup!) */}
            <div
              className="rounded-xl border p-3.5 space-y-2.5"
              style={{
                backgroundColor: "light-dark(rgba(220, 38, 38, 0.05), rgba(239, 68, 68, 0.08))",
                borderColor: "rgba(248, 113, 113, 0.38)",
              }}
            >
              <div className="flex items-center justify-between">
                <span className="text-[12.5px] font-semibold text-[var(--status-err)]">
                  实时服务器日志告警 · billing-worker
                </span>
                <button
                  type="button"
                  onClick={() => void handleSendSelectedLogsToAi()}
                  className="rw-btn rw-btn-cyan text-[11.5px]"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  框选红字报错 → 一键喂给 AI 修
                </button>
              </div>
              <pre className="p-2.5 rounded-lg font-mono-code text-[11.5px] leading-relaxed overflow-x-auto selectable" style={{ backgroundColor: "var(--bg-canvas)", color: "var(--status-err)" }}>
                {logs
                  .filter((l) => l.level === "error")
                  .map((l) => `[${l.timestamp}] ${l.text}`)
                  .join("\n")}
              </pre>
            </div>
          </div>
        )}

        {/* SUB-TAB 2: INTERACTIVE SSH TERMINAL + LIVE LOG STREAM */}
        {subTab === "terminal" && (
          <div className="flex-1 grid grid-cols-1 lg:grid-cols-2 min-h-0 divide-x" style={{ borderColor: "var(--border-subtle)" }}>
            {/* Left: Interactive SSH Command Terminal */}
            <div className="flex flex-col min-h-0" style={{ backgroundColor: "var(--bg-canvas)" }}>
              <div
                className="h-9 px-3 border-b flex items-center justify-between text-[12px] shrink-0"
                style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
              >
                <span className="font-semibold flex items-center gap-1.5">
                  <Terminal className="w-3.5 h-3.5 text-[var(--accent-orange)]" />
                  交互式 SSH 命令终端
                </span>
                <span className="font-mono-code text-[11px] text-[var(--text-muted)]">
                  {selectedHost?.username}@{selectedHost?.host}
                </span>
              </div>

              <div className="flex-1 overflow-y-auto p-3 space-y-2.5 font-mono-code text-[11.5px] selectable">
                {sshHistory.length === 0 && (
                  <div className="text-[var(--text-muted)]">
                    输入任意 Linux / Docker 命令即可通过纯 Rust `russh` 通道在目标服务器执行。
                  </div>
                )}
                {sshHistory.map((item, idx) => (
                  <div
                    key={idx}
                    className="rounded-lg border p-2.5 space-y-1.5"
                    style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
                  >
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-[var(--accent-cyan)]">$ {item.command}</span>
                      <span
                        className="rw-badge"
                        style={
                          item.exitCode === 0
                            ? { backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }
                            : { backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }
                        }
                      >
                        exit {item.exitCode} · {item.durationMs}ms
                      </span>
                    </div>
                    {item.stdout && (
                      <pre className="whitespace-pre-wrap text-[var(--text-secondary)]">{item.stdout}</pre>
                    )}
                    {item.stderr && (
                      <pre className="whitespace-pre-wrap text-[var(--status-err)]">{item.stderr}</pre>
                    )}
                  </div>
                ))}
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleRunSsh();
                }}
                className="p-2.5 border-t flex items-center gap-2 shrink-0"
                style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
              >
                <span className="font-mono-code text-[var(--accent-orange)] font-bold">$</span>
                <input
                  type="text"
                  value={sshCmd}
                  onChange={(e) => setSshCmd(e.target.value)}
                  placeholder="输入远程服务器命令，如 uptime / docker ps / df -h..."
                  className="rw-input flex-1 font-mono-code"
                />
                <button type="submit" disabled={runningCmd} className="rw-btn rw-btn-primary">
                  <Play className="w-3 h-3 fill-current" /> 执行
                </button>
              </form>
            </div>

            {/* Right: Live Log Stream with Red-Line Select -> Send to AI Fix */}
            <div className="flex flex-col min-h-0" style={{ backgroundColor: "var(--bg-canvas)" }}>
              <div
                className="h-9 px-3 border-b flex items-center justify-between gap-2 shrink-0"
                style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
              >
                <div className="flex items-center gap-2">
                  <span className="text-[12px] font-semibold">实时日志流</span>
                  <select
                    value={logService}
                    onChange={(e) => setLogService(e.target.value)}
                    className="rw-input py-0.5 text-[11px] font-mono-code"
                  >
                    <option value="all">全部服务</option>
                    <option value="billing-worker">billing-worker</option>
                    <option value="riffwave-api">riffwave-api</option>
                    <option value="riffwave-gateway">riffwave-gateway</option>
                  </select>
                </div>
                <button
                  type="button"
                  onClick={() => void handleSendSelectedLogsToAi()}
                  className="rw-btn rw-btn-cyan py-1 px-2.5 text-[11px]"
                >
                  <Sparkles className="w-3 h-3" />
                  框选红字报错 → 一键喂给 AI 修
                </button>
              </div>

              <div className="px-3 py-1.5 border-b text-[11px] text-[var(--text-muted)]" style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-inset)" }}>
                提示：可鼠标拖拽框选任意日志片段，或点击左侧勾选多条红字异常日志，再点击右上角按钮直送 AI Studio。
              </div>

              <div className="flex-1 overflow-y-auto p-2.5 space-y-1 font-mono-code text-[11.5px] selectable">
                {logs.map((line) => {
                  const selected = selectedLogIds.includes(line.id);
                  const isErr = line.level === "error";
                  const isWarn = line.level === "warn";
                  return (
                    <div
                      key={line.id}
                      onClick={() => toggleLogSelection(line.id)}
                      className="rounded-md px-2 py-1.5 border flex items-start gap-2 cursor-pointer transition-colors"
                      style={{
                        backgroundColor: selected
                          ? "var(--status-err-soft)"
                          : isErr
                            ? "light-dark(rgba(220,38,38,0.05), rgba(248,113,113,0.07))"
                            : isWarn
                              ? "var(--status-warn-soft)"
                              : "transparent",
                        borderColor: selected ? "var(--status-err)" : "transparent",
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={selected}
                        onChange={() => undefined}
                        className="mt-1 accent-[var(--status-err)] shrink-0"
                        aria-label={`选择日志 ${line.id}`}
                      />
                      <div className="min-w-0 flex-1">
                        <span className="text-[var(--text-faint)] mr-2">[{line.timestamp}]</span>
                        <span className="text-[var(--accent-cyan)] mr-2">{line.service}</span>
                        <span
                          style={{
                            color: isErr
                              ? "var(--status-err)"
                              : isWarn
                                ? "var(--status-warn)"
                                : "var(--text-secondary)",
                          }}
                        >
                          {line.text}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        {/* SUB-TAB 3: DUAL-PANE SFTP BROWSER */}
        {subTab === "sftp" && (
          <div className="flex-1 grid grid-cols-2 min-h-0 divide-x" style={{ borderColor: "var(--border-subtle)" }}>
            {/* Local Workspace Pane */}
            <div className="flex flex-col min-h-0" style={{ backgroundColor: "var(--bg-panel)" }}>
              <div
                className="h-9 px-3 border-b flex items-center justify-between text-[12px] shrink-0"
                style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-elevated)" }}
              >
                <span className="font-semibold">本地工作区</span>
                <span className="font-mono-code text-[11px] text-[var(--text-muted)] truncate max-w-[220px]">
                  {workspacePath}
                </span>
              </div>
              <div className="flex-1 overflow-y-auto p-2 space-y-1 font-mono-code text-[11.5px]">
                {localFiles.map((f) => (
                  <div
                    key={f.path}
                    className="px-2.5 py-1.5 rounded-md flex items-center justify-between hover:bg-[var(--bg-hover)]"
                  >
                    <span className="flex items-center gap-2 truncate">
                      <Folder className={`w-3.5 h-3.5 shrink-0 ${f.isDir ? "text-[var(--accent-orange)]" : "text-[var(--accent-cyan)]"}`} />
                      <span className="truncate">{f.name}</span>
                    </span>
                    {!f.isDir && (
                      <button
                        type="button"
                        disabled={sftpBusyPath === f.path}
                        onClick={() => void handleSftpUpload(f)}
                        className="rw-btn py-0.5 px-2 text-[10.5px]"
                      >
                        <Upload className="w-3 h-3" /> {sftpBusyPath === f.path ? "上传中..." : "上传"}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>

            {/* Remote Server SFTP Pane */}
            <div className="flex flex-col min-h-0" style={{ backgroundColor: "var(--bg-panel)" }}>
              <div
                className="h-9 px-3 border-b flex items-center justify-between gap-2 text-[12px] shrink-0"
                style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-elevated)" }}
              >
                <span className="font-semibold text-[var(--accent-cyan)]">远程服务器 SFTP</span>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={remotePath}
                    onChange={(e) => setRemotePath(e.target.value)}
                    className="rw-input py-0.5 w-44 font-mono-code text-[11px]"
                  />
                  <button
                    type="button"
                    onClick={async () => {
                      if (!selectedHost) return;
                      const next = await riffwaveApi.opsSftpMkdir(
                        selectedHost.id,
                        `${remotePath.replace(/\/$/, "")}/release-${Date.now().toString().slice(-4)}`
                      );
                      setRemoteFiles(next);
                      notify("success", "已在远程服务器创建目录");
                    }}
                    className="rw-btn py-0.5 px-2 text-[11px]"
                    title="新建远程目录"
                  >
                    <FolderPlus className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
              <div className="flex-1 overflow-y-auto p-2 space-y-1 font-mono-code text-[11.5px]">
                {remoteFiles.map((entry) => (
                  <div
                    key={entry.path}
                    className="px-2.5 py-1.5 rounded-md flex items-center justify-between gap-2 hover:bg-[var(--bg-hover)]"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <Folder className={`w-3.5 h-3.5 shrink-0 ${entry.isDir ? "text-[var(--accent-orange)]" : "text-[var(--accent-cyan)]"}`} />
                      <span className="truncate">{entry.name}</span>
                      <span className="text-[10px] text-[var(--text-faint)] shrink-0">{entry.permissions}</span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-[10.5px] text-[var(--text-muted)]">{formatBytes(entry.size)}</span>
                      {!entry.isDir && (
                        <button
                          type="button"
                          disabled={sftpBusyPath === entry.path}
                          onClick={() => void handleSftpDownload(entry)}
                          className="rw-btn py-0.5 px-2 text-[10.5px]"
                        >
                          <Download className="w-3 h-3" /> {sftpBusyPath === entry.path ? "下载中..." : "下载"}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* SUB-TAB 4: ONE-CLICK DEPLOY RECIPE RUNNER */}
        {subTab === "deploy" && (
          <div className="flex-1 overflow-y-auto p-4 space-y-4">
            {recipes.map((recipe) => {
              const isRunning = runningRecipeId === recipe.id;
              return (
                <div
                  key={recipe.id}
                  className="rounded-xl border overflow-hidden"
                  style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
                >
                  <div
                    className="px-4 py-3 border-b flex items-center justify-between gap-3"
                    style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                  >
                    <div>
                      <div className="flex items-center gap-2">
                        <h3 className="text-[13.5px] font-semibold">{recipe.name}</h3>
                        {recipe.createCheckpointBeforeDeploy && (
                          <span
                            className="rw-badge text-[10.5px]"
                            style={{ backgroundColor: "var(--accent-teal-soft)", color: "var(--accent-teal)" }}
                          >
                            <ShieldCheck className="w-3 h-3" /> 发布前自动存档
                          </span>
                        )}
                      </div>
                      <p className="text-[11.5px] text-[var(--text-muted)] mt-0.5">
                        目标目录：<span className="font-mono-code">{recipe.targetDir}</span> · {recipe.description}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={() => void handleRunDeploy(recipe)}
                      className="rw-btn rw-btn-primary"
                    >
                      <Rocket className="w-3.5 h-3.5" />
                      {isRunning ? "正在执行发布..." : "一键执行发布"}
                    </button>
                  </div>

                  <div className="p-3.5 space-y-2">
                    {recipe.steps.map((step, idx) => (
                      <div
                        key={idx}
                        className="rounded-lg border p-2.5 flex items-start justify-between gap-3"
                        style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex items-center gap-2 text-[12px] font-medium">
                            <span className="font-mono-code text-[11px] text-[var(--accent-cyan)]">#{idx + 1}</span>
                            <span>{step.name}</span>
                          </div>
                          <div className="font-mono-code text-[11px] text-[var(--text-muted)] truncate">
                            $ {step.command}
                          </div>
                          {step.output && (
                            <div className="font-mono-code text-[11px] text-[var(--status-ok)]">
                              {step.output}
                            </div>
                          )}
                        </div>
                        <div className="shrink-0">
                          {step.status === "success" ? (
                            <CheckCircle2 className="w-4 h-4 text-[var(--status-ok)]" />
                          ) : (
                            <span className="text-[10.5px] font-mono-code text-[var(--text-faint)]">待执行</span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
