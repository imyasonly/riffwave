import { GitFileList } from "../git-pro/GitFileList";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Code2,
  FileCode2,
  GitBranch,
  GitFork,
  History,
  Plug,
  RefreshCw,
  ShieldCheck,
  Square,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
import { riffwaveApi } from "@/lib/riffwave-api";
import type { BackgroundJobDto, GitFileDiff, UsageRecordDto, WorktreeInfoDto } from "@/types/riffwave";

interface InspectorDrawerProps {
  onClose: () => void;
  width?: number;
}

type InspectorTab = "changes" | "runtime" | "worktrees" | "usage";

export function InspectorDrawer({ onClose, width = 320 }: InspectorDrawerProps) {
  const {
    workspacePath,
    activeGitRepoPath,
    hasWorkspace,
    isTauri,
    gitStatus,
    refreshGitStatus,
    createQuickCheckpoint,
    setCheckpointDrawerOpen,
    setActiveTab,
    mcpServers,
    skills,
    plugins,
    openPluginsHub,
    notify,
  } = useWorkbench();
  const { tr } = useI18n();

  const repoPath = activeGitRepoPath || gitStatus?.repoRoot || workspacePath;

  const [tab, setTab] = useState<InspectorTab>("changes");
  const [expandedFile, setExpandedFile] = useState<string | null>(null);
  const [diffCache, setDiffCache] = useState<Record<string, GitFileDiff>>({});
  const [loadingDiff, setLoadingDiff] = useState<string | null>(null);

  const [jobs, setJobs] = useState<BackgroundJobDto[]>([]);
  const [worktrees, setWorktrees] = useState<WorktreeInfoDto[]>([]);
  const [confirmRemoveWt, setConfirmRemoveWt] = useState<string | null>(null);
  const [usageList, setUsageList] = useState<UsageRecordDto[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const tabReqSeqRef = useRef(0);

  // Invalidate cached diffs & worktrees whenever repo or Git status changes
  useEffect(() => {
    setDiffCache({});
    setExpandedFile(null);
  }, [repoPath, gitStatus]);

  useEffect(() => {
    setWorktrees([]);
  }, [workspacePath]);

  const loadTabData = useCallback(async () => {
    const seq = ++tabReqSeqRef.current;
    setRefreshing(true);
    try {
      if (tab === "changes") {
        await refreshGitStatus();
      } else if (tab === "runtime") {
        const list = await riffwaveApi.listJobs().catch(() => []);
        if (seq === tabReqSeqRef.current) setJobs(list);
      } else if (tab === "worktrees" && hasWorkspace) {
        const list = await riffwaveApi.listWorktrees(workspacePath).catch(() => []);
        if (seq === tabReqSeqRef.current) setWorktrees(list);
      } else if (tab === "usage") {
        const logs = await riffwaveApi.listUsage(30).catch(() => []);
        if (seq === tabReqSeqRef.current) setUsageList(logs);
      }
    } finally {
      if (seq === tabReqSeqRef.current) setRefreshing(false);
    }
  }, [hasWorkspace, refreshGitStatus, tab, workspacePath]);

  useEffect(() => {
    void loadTabData();
  }, [loadTabData]);

  const toggleFileDiff = async (filePath: string, isStaged: boolean) => {
    if (expandedFile === filePath) {
      setExpandedFile(null);
      return;
    }
    setExpandedFile(filePath);
    if (diffCache[filePath]) return;
    setLoadingDiff(filePath);
    try {
      const diff = await riffwaveApi.gitFileDiff(repoPath, filePath, isStaged);
      setDiffCache((prev) => ({ ...prev, [filePath]: diff }));
    } catch {
      // keep clean empty diff
    } finally {
      setLoadingDiff(null);
    }
  };

  const handleRemoveWorktree = async (wt: WorktreeInfoDto) => {
    try {
      const next = await riffwaveApi.removeWorktree(workspacePath, wt.worktreePath, wt.branchName, true);
      setWorktrees(next);
      setConfirmRemoveWt(null);
      notify("success", tr("已清理 Worktree 隔离目录", "Worktree removed"), wt.branchName);
    } catch (err) {
      notify("error", tr("清理 Worktree 失败", "Failed to remove worktree"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleStopJob = async (jobId: string) => {
    try {
      await riffwaveApi.stopJob(jobId);
      const next = await riffwaveApi.listJobs().catch(() => []);
      setJobs(next);
      notify("info", tr("已停止后台任务", "Background job stopped"), jobId);
    } catch (err) {
      notify("error", tr("停止后台任务失败", "Failed to stop job"), err instanceof Error ? err.message : String(err));
    }
  };

  const changedFiles = gitStatus?.files ?? [];
  const connectedMcpCount = mcpServers.filter((m) => m.state === "connected").length;
  const connectedMcpTools = mcpServers
    .filter((m) => m.state === "connected")
    .reduce((acc, m) => acc + m.tools.length, 0);
  const enabledSkillsCount = skills.filter((s) => s.enabled).length;
  const enabledPluginsCount = plugins.filter((p) => p.enabled).length;

  return (
    <aside
      className="shrink-0 border-l flex flex-col min-h-0"
      style={{
        width: `${width}px`,
        backgroundColor: "var(--bg-panel)",
        borderColor: "var(--border-subtle)",
      }}
      aria-label={tr("工作区变更与运行检视抽屉", "Workspace Changes & Runtime Inspector")}
    >
      {/* Header */}
      <div
        className="h-10 px-3 border-b flex items-center justify-between gap-2 shrink-0"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <span className="text-body-sm font-semibold text-[var(--text-primary)]">
          {tr("检视器", "Inspector")}
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void loadTabData()}
            className="rw-btn rw-btn-ghost p-1"
            title={tr("刷新", "Refresh")}
            aria-label={tr("刷新检视数据", "Refresh inspector data")}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? "animate-spin" : ""}`} />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rw-btn rw-btn-ghost p-1"
            title={tr("收起检视抽屉 (Ctrl+I)", "Close Inspector (Ctrl+I)")}
            aria-label={tr("收起检视抽屉", "Close Inspector")}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* 4-Tab Switcher */}
      <div className="px-3 py-2 border-b shrink-0" style={{ borderColor: "var(--border-subtle)" }}>
        <div className="grid grid-cols-4 gap-1 p-0.5 rounded-[var(--radius-sm)]" style={{ backgroundColor: "var(--bg-inset)" }}>
          {[
            { id: "changes" as const, label: tr(`变更 ${changedFiles.length}`, `Changes ${changedFiles.length}`) },
            { id: "runtime" as const, label: tr("运行任务", "Jobs") },
            { id: "worktrees" as const, label: "Worktree" },
            { id: "usage" as const, label: tr("日志", "Logs") },
          ].map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className="py-1 rounded-[var(--radius-xs)] text-caption font-medium transition-colors cursor-pointer"
              style={
                tab === item.id
                  ? { backgroundColor: "var(--bg-elevated)", color: "var(--text-primary)" }
                  : { color: "var(--text-muted)" }
              }
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {/* TAB: REAL GIT CHANGES */}
      {tab === "changes" && (
        <>
          <div className="flex-1 overflow-y-auto rw-scroll p-3 space-y-2">
            {!hasWorkspace ? (
              <div className="py-10 px-4 text-center space-y-1.5 text-footnote text-[var(--text-muted)]">
                <div className="font-medium text-[var(--text-secondary)]">{tr("未关联本地项目", "No Workspace Linked")}</div>
                <div>
                  {tr(
                    "当前处于无项目快速对话模式，打开本地 Git 仓库后此处会实时同步文件变更。",
                    "Running in scratchpad mode. Open a local Git repository to track file changes in real time."
                  )}
                </div>
              </div>
            ) : changedFiles.length === 0 ? (
              <div className="py-10 px-4 text-center space-y-1.5 text-footnote text-[var(--text-muted)]">
                <div className="font-medium text-[var(--text-secondary)]">
                  {isTauri
                    ? tr("工作区干净，暂无未提交改动", "Working tree clean")
                    : tr("暂无可读取的本地 Git 变更", "No local Git changes available")}
                </div>
                <div>
                  {isTauri
                    ? tr(
                        "当 AI 或你修改仓库文件后，这里会自动展示可点击展开的实时 Diff。",
                        "Live expandable diffs will appear here whenever you or the AI modify repository files."
                      )
                    : tr(
                        "浏览器预览无法直接读取本地 .git 索引，运行 `pnpm tauri dev` 后实时联动 Rust core-git 引擎。",
                        "Browser preview cannot read local .git index. Run `pnpm tauri dev` for live Rust core-git integration."
                      )}
                </div>
              </div>
            ) : (
              <GitFileList files={changedFiles} activePath={expandedFile}>
                {(file, tree) => {
                  const isOpen = expandedFile === file.path;
                  const diff = diffCache[file.path];
                  const badge = file.isConflicted
                    ? tr("冲突", "Conflict")
                    : file.isUntracked
                      ? tr("新增", "New")
                      : file.stagedStatus || file.unstagedStatus || "M";
                  return (
                    <div
                      key={file.path}
                      className="rounded-[var(--radius-sm)] border overflow-hidden"
                      style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                    >
                      <button
                        type="button"
                        onClick={() => void toggleFileDiff(file.path, Boolean(file.stagedStatus && !file.unstagedStatus))}
                        className="w-full px-2.5 py-2 flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          {isOpen ? (
                            <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                          ) : (
                            <ChevronRight className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                          )}
                          <FileCode2 className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
                          <span className="text-footnote font-mono-code text-[var(--text-primary)] truncate">
                            {tree ? file.path.split("/").pop() : file.path}
                          </span>
                        </div>
                        <span
                          className="rw-badge font-mono-code text-micro"
                          style={
                            file.isConflicted
                              ? { backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }
                              : { backgroundColor: "var(--bg-inset)", color: "var(--text-secondary)" }
                          }
                        >
                          {badge}
                        </span>
                      </button>

                      {isOpen && (
                        <div className="border-t" style={{ borderColor: "var(--border-subtle)" }}>
                          <div className="px-2.5 py-1 text-caption font-mono-code text-[var(--text-muted)] truncate">
                            {file.path}
                          </div>
                          {loadingDiff === file.path ? (
                            <div className="px-3 py-3 text-footnote text-[var(--text-muted)]">{tr("正在加载差异...", "Loading diff...")}</div>
                          ) : diff && diff.hunks.length > 0 ? (
                            <pre
                              className="p-2.5 m-0 text-caption font-mono-code overflow-x-auto max-h-[200px] leading-relaxed"
                              style={{ backgroundColor: "var(--code-bg)" }}
                            >
                              {diff.hunks.slice(0, 2).flatMap((h) =>
                                h.lines.slice(0, 24).map((l, idx) => (
                                  <div
                                    key={`${h.index}-${idx}`}
                                    style={{
                                      backgroundColor:
                                        l.kind === "add"
                                          ? "var(--diff-add-bg)"
                                          : l.kind === "del"
                                            ? "var(--diff-del-bg)"
                                            : undefined,
                                      color:
                                        l.kind === "add"
                                          ? "var(--status-ok)"
                                          : l.kind === "del"
                                            ? "var(--status-err)"
                                            : "var(--code-text)",
                                    }}
                                  >
                                    {l.kind === "add" ? "+ " : l.kind === "del" ? "- " : "  "}
                                    {l.content}
                                  </div>
                                ))
                              )}
                            </pre>
                          ) : (
                            <div className="px-3 py-2 text-footnote text-[var(--text-muted)]">{tr("暂无文本差异预览", "No text diff preview")}</div>
                          )}
                          <div className="px-2.5 py-1.5 border-t flex items-center gap-1.5" style={{ borderColor: "var(--border-subtle)" }}>
                            <button
                              type="button"
                              onClick={() => setActiveTab("code")}
                              className="rw-btn rw-btn-ghost text-caption py-0.5 px-2"
                            >
                              <Code2 className="w-3 h-3" /> {tr("Code 查看", "View in Code")}
                            </button>
                            <button
                              type="button"
                              onClick={() => setActiveTab("git")}
                              className="rw-btn rw-btn-ghost text-caption py-0.5 px-2"
                            >
                              <GitBranch className="w-3 h-3" /> {tr("Git 暂存", "Stage in Git")}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                }}
              </GitFileList>
            )}
          </div>

          {hasWorkspace && (
            <div className="p-3 border-t flex gap-2 shrink-0" style={{ borderColor: "var(--border-subtle)" }}>
              <button
                type="button"
                onClick={() => void createQuickCheckpoint(tr("AI Studio 节点存档", "AI Studio Snapshot"))}
                className="rw-btn flex-1 text-footnote"
              >
                <ShieldCheck className="w-3.5 h-3.5 text-[var(--status-ok)]" />
                {tr("创建存档", "Snapshot")}
              </button>
              <button
                type="button"
                onClick={() => setCheckpointDrawerOpen(true)}
                className="rw-btn rw-btn-ghost text-footnote"
              >
                <History className="w-3.5 h-3.5" />
                {tr("时光机", "History")}
              </button>
            </div>
          )}
        </>
      )}

      {/* TAB: BACKGROUND JOBS & EXTENSIONS OVERVIEW (Pro) */}
      {tab === "runtime" && (
        <div className="flex-1 overflow-y-auto rw-scroll p-3 space-y-3">
          <div className="space-y-2">
            <div className="flex items-center justify-between text-footnote font-medium text-[var(--text-secondary)]">
              <span className="flex items-center gap-1.5">
                <Terminal className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                {tr("后台 Shell 任务", "Background Shell Jobs")}
              </span>
              <span className="font-mono-code text-caption text-[var(--text-muted)]">{jobs.length}</span>
            </div>

            {jobs.length === 0 ? (
              <div
                className="rounded-[var(--radius-sm)] border p-4 text-center space-y-1 text-footnote text-[var(--text-muted)]"
                style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
              >
                <div className="font-medium text-[var(--text-secondary)]">{tr("暂无运行中的后台任务", "No active background jobs")}</div>
                <div>
                  {tr(
                    "Agent 启动异步命令（如构建监听或测试任务）后，会在此处实时展示输出与停止控制。",
                    "Async commands started by the Agent (watchers, test runs) appear here with live output and stop controls."
                  )}
                </div>
              </div>
            ) : (
              jobs.map((job) => {
                const running = job.status === "running";
                return (
                  <div
                    key={job.id}
                    className="rounded-[var(--radius-sm)] border p-2.5 space-y-1.5"
                    style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-caption font-mono-code text-[var(--text-muted)] truncate" title={job.id}>
                        {job.id}
                      </span>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <span
                          className="rw-badge font-mono-code text-micro"
                          style={
                            running
                              ? { backgroundColor: "var(--accent-primary-soft)", color: "var(--accent-primary)" }
                              : job.exitCode === 0
                                ? { backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }
                                : { backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }
                          }
                        >
                          {running
                            ? tr("运行中", "Running")
                            : job.exitCode != null
                              ? tr(`退出 ${job.exitCode}`, `Exit ${job.exitCode}`)
                              : job.status}
                        </span>
                        {running && (
                          <button
                            type="button"
                            onClick={() => void handleStopJob(job.id)}
                            className="rw-btn rw-btn-danger py-0.5 px-1.5 text-caption"
                            title={tr("停止后台任务", "Stop background job")}
                          >
                            <Square className="w-2.5 h-2.5 fill-current" />
                            {tr("停止", "Stop")}
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="text-footnote font-mono-code text-[var(--text-primary)] break-all">
                      {job.command}
                    </div>
                    <div className="text-caption font-mono-code text-[var(--text-muted)] truncate" title={job.cwd}>
                      {job.cwd}
                    </div>
                    {job.outputPreview && (
                      <pre
                        className="m-0 p-2 rounded-[var(--radius-xs)] text-caption font-mono-code overflow-x-auto max-h-[100px] whitespace-pre-wrap break-all"
                        style={{ backgroundColor: "var(--code-bg)", color: "var(--code-text)" }}
                      >
                        {job.outputPreview.slice(-600)}
                      </pre>
                    )}
                  </div>
                );
              })
            )}
          </div>

          <div
            className="rounded-[var(--radius-sm)] border p-3 space-y-2.5"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-footnote font-medium text-[var(--text-primary)]">
                <Plug className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                {tr("扩展与连接器概览", "Extensions & Connectors")}
              </span>
              <button
                type="button"
                onClick={() => openPluginsHub("mcp")}
                className="text-caption text-[var(--accent-primary)] hover:underline cursor-pointer"
              >
                {tr("管理", "Manage")}
              </button>
            </div>
            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="rounded-[var(--radius-xs)] py-2 px-1" style={{ backgroundColor: "var(--bg-inset)" }}>
                <div className="text-body font-semibold font-mono-code text-[var(--text-primary)]">
                  {connectedMcpCount}
                </div>
                <div className="text-caption text-[var(--text-muted)]">
                  {tr(`MCP (${connectedMcpTools} 工具)`, `MCP (${connectedMcpTools} tools)`)}
                </div>
              </div>
              <div className="rounded-[var(--radius-xs)] py-2 px-1" style={{ backgroundColor: "var(--bg-inset)" }}>
                <div className="text-body font-semibold font-mono-code text-[var(--text-primary)]">
                  {enabledSkillsCount}
                </div>
                <div className="text-caption text-[var(--text-muted)]">{tr("启用技能", "Active Skills")}</div>
              </div>
              <div className="rounded-[var(--radius-xs)] py-2 px-1" style={{ backgroundColor: "var(--bg-inset)" }}>
                <div className="text-body font-semibold font-mono-code text-[var(--text-primary)]">
                  {enabledPluginsCount}
                </div>
                <div className="text-caption text-[var(--text-muted)]">{tr("工具插件", "Plugins")}</div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB: REAL GIT WORKTREES (Pro) */}
      {tab === "worktrees" && (
        <div className="flex-1 overflow-y-auto rw-scroll p-3 space-y-2.5">
          {!hasWorkspace ? (
            <div className="py-10 text-center text-footnote text-[var(--text-muted)]">
              {tr("打开本地 Git 项目后可管理并发 Agent Worktree。", "Open a local Git project to manage concurrent Agent worktrees.")}
            </div>
          ) : worktrees.length === 0 ? (
            <div className="py-10 px-3 text-center space-y-1.5 text-footnote text-[var(--text-muted)]">
              <GitFork className="w-5 h-5 mx-auto text-[var(--text-muted)]" />
              <div className="font-medium text-[var(--text-secondary)]">{tr("当前没有活跃的隔离 Worktree", "No active isolated worktrees")}</div>
              <div>
                {tr(
                  "在 Pro 指令舱开启 `Worktree` 并通过本机 CLI 运行任务时，会自动在 `.riffwave/worktrees` 下创建隔离工作树。",
                  "When Worktree isolation is enabled with a local CLI engine, isolated trees are created automatically under `.riffwave/worktrees`."
                )}
              </div>
            </div>
          ) : (
            worktrees.map((wt) => (
              <div
                key={wt.id}
                className="rounded-[var(--radius-sm)] border p-3 space-y-1.5"
                style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-footnote font-mono-code font-medium text-[var(--text-primary)] truncate">
                    {wt.branchName}
                  </span>
                  {confirmRemoveWt === wt.id ? (
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => void handleRemoveWorktree(wt)}
                        className="px-1.5 py-0.5 rounded text-caption cursor-pointer"
                        style={{ backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }}
                      >
                        {tr("确认清理", "Confirm")}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmRemoveWt(null)}
                        className="text-caption text-[var(--text-muted)] cursor-pointer"
                      >
                        {tr("取消", "Cancel")}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmRemoveWt(wt.id)}
                      className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--status-err)] cursor-pointer"
                      title={tr("清理此 Worktree", "Remove this worktree")}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
                <div className="text-caption font-mono-code text-[var(--text-muted)] truncate" title={wt.worktreePath}>
                  {wt.worktreePath}
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* TAB: REAL GATEWAY / DIRECT USAGE LOG (Pro) */}
      {tab === "usage" && (
        <div className="flex-1 overflow-y-auto rw-scroll p-3 space-y-2">
          {usageList.length === 0 ? (
            <div className="py-10 px-3 text-center space-y-1.5 text-footnote text-[var(--text-muted)]">
              <Activity className="w-5 h-5 mx-auto text-[var(--text-muted)]" />
              <div className="font-medium text-[var(--text-secondary)]">{tr("暂无调用记录", "No request logs yet")}</div>
              <div>
                {tr(
                  "发起真实 AI 对话或经由本地网关路由后，每次调用的延迟、Token 与故障切换记录会实时呈现在这里。",
                  "Latency, token counts, and failover attempts for each AI call or gateway-routed request will appear here."
                )}
              </div>
            </div>
          ) : (
            usageList.map((u) => (
              <div
                key={u.id}
                className="rounded-[var(--radius-sm)] border p-2.5 space-y-1 text-footnote"
                style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-[var(--text-primary)] truncate">{u.providerLabel}</span>
                  <span
                    className="rw-badge font-mono-code text-micro"
                    style={
                      u.succeeded
                        ? { backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }
                        : { backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }
                    }
                  >
                    {u.succeeded ? `${u.latencyMs} ms` : tr("失败", "Failed")}
                  </span>
                </div>
                <div className="font-mono-code text-caption text-[var(--text-muted)] truncate">
                  {u.upstreamModel} · {u.totalTokens.toLocaleString()} tok
                  {u.failoverAttempt > 0 ? tr(` · 重试 #${u.failoverAttempt}`, ` · retry #${u.failoverAttempt}`) : ""}
                </div>
                {u.errorMessage && (
                  <div className="text-caption text-[var(--status-err)] break-words">{u.errorMessage}</div>
                )}
              </div>
            ))
          )}
        </div>
      )}
    </aside>
  );
}
