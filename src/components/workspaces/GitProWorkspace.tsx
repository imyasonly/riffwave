import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Archive,
  ArrowDown,
  ArrowUp,
  Check,
  CloudDownload,
  CloudUpload,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  History,
  Layers,
  ListOrdered,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  ConflictFileDto,
  GitFileDiff,
  GraphCommitNode,
  RebaseAction,
  RebaseTodoItem,
} from "@/types/riffwave";

type GitSubView = "graph" | "changes" | "conflicts" | "rebase" | "checkpoints";

const LANE_COLORS = ["#f97316", "#38bdf8", "#10b981", "#a78bfa", "#f59e0b"];

function CommitGraphSvg({
  commits,
  selectedOid,
  onSelect,
}: {
  commits: GraphCommitNode[];
  selectedOid: string;
  onSelect: (commit: GraphCommitNode) => void;
}) {
  const rowHeight = 58;
  const laneStep = 18;
  const padLeft = 18;
  const maxLane = Math.max(2, ...commits.map((c) => c.lane));
  const svgWidth = padLeft * 2 + maxLane * laneStep + 14;
  const svgHeight = Math.max(rowHeight, commits.length * rowHeight);

  const indexByShort = new Map<string, number>();
  commits.forEach((c, idx) => {
    indexByShort.set(c.oid, idx);
    indexByShort.set(c.shortOid, idx);
    indexByShort.set(c.oid.slice(0, 8), idx);
  });

  return (
    <div className="relative flex-1 overflow-y-auto">
      <div className="relative" style={{ minHeight: svgHeight }}>
        {/* SVG Rail Layer */}
        <svg
          width={svgWidth}
          height={svgHeight}
          className="absolute left-0 top-0 pointer-events-none"
          aria-hidden="true"
        >
          {commits.map((c, idx) => {
            const x1 = padLeft + c.lane * laneStep;
            const y1 = idx * rowHeight + rowHeight / 2;

            return c.parentEdges.map((edge, ei) => {
              const targetIdx =
                indexByShort.get(edge.parentOid) ??
                indexByShort.get(edge.parentOid.slice(0, 8)) ??
                indexByShort.get(edge.parentOid.slice(0, 7)) ??
                Math.min(commits.length - 1, idx + 1);
              const x2 = padLeft + edge.toLane * laneStep;
              const y2 = targetIdx * rowHeight + rowHeight / 2;
              const stroke = LANE_COLORS[edge.colorIndex % LANE_COLORS.length];

              if (x1 === x2) {
                return (
                  <line
                    key={`${c.oid}-${ei}`}
                    x1={x1}
                    y1={y1}
                    x2={x2}
                    y2={y2}
                    stroke={stroke}
                    strokeWidth={2.2}
                    strokeOpacity={0.85}
                  />
                );
              }

              const midY = y1 + (y2 - y1) * 0.45;
              const d = `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
              return (
                <path
                  key={`${c.oid}-${ei}`}
                  d={d}
                  fill="none"
                  stroke={stroke}
                  strokeWidth={2.2}
                  strokeOpacity={0.85}
                />
              );
            });
          })}

          {commits.map((c, idx) => {
            const cx = padLeft + c.lane * laneStep;
            const cy = idx * rowHeight + rowHeight / 2;
            const color = LANE_COLORS[c.colorIndex % LANE_COLORS.length];
            const isSelected = c.oid === selectedOid;
            const isHead = c.refs.some((r) => r.kind === "head");

            return (
              <g key={`node-${c.oid}`}>
                {isSelected && (
                  <circle cx={cx} cy={cy} r={8.5} fill={color} fillOpacity={0.22} />
                )}
                <circle
                  cx={cx}
                  cy={cy}
                  r={isHead ? 5.2 : 4.2}
                  fill={isHead ? color : "var(--bg-panel)"}
                  stroke={color}
                  strokeWidth={2.4}
                />
              </g>
            );
          })}
        </svg>

        {/* Interactive Commit Rows */}
        {commits.map((c) => {
          const isSelected = c.oid === selectedOid;
          return (
            <button
              key={c.oid}
              type="button"
              onClick={() => onSelect(c)}
              className="w-full text-left flex items-center pr-3 border-b transition-colors cursor-pointer"
              style={{
                height: rowHeight,
                paddingLeft: svgWidth + 6,
                borderColor: "var(--border-subtle)",
                backgroundColor: isSelected ? "var(--bg-selected)" : "transparent",
              }}
            >
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="text-[12.5px] font-medium text-[var(--text-primary)] truncate">
                    {c.subject}
                  </span>
                </div>
                <div className="mt-1 flex items-center gap-1.5 flex-nowrap overflow-hidden">
                  <span className="font-mono-code text-[10.5px] text-[var(--text-muted)] shrink-0">
                    {c.shortOid}
                  </span>
                  <div className="flex items-center gap-1 min-w-0 overflow-hidden">
                    {c.refs.map((ref) => {
                      const style =
                        ref.kind === "head"
                          ? { backgroundColor: "var(--accent-orange-soft)", color: "var(--accent-orange)" }
                          : ref.kind === "tag"
                            ? { backgroundColor: "var(--status-warn-soft)", color: "var(--status-warn)" }
                            : ref.kind === "remote"
                              ? { backgroundColor: "var(--bg-hover)", color: "var(--text-secondary)" }
                              : { backgroundColor: "var(--accent-cyan-soft)", color: "var(--accent-cyan)" };
                      return (
                        <span
                          key={`${ref.kind}-${ref.name}`}
                          className="rw-badge font-mono-code text-[10px] shrink-0"
                          style={style}
                        >
                          {ref.name}
                        </span>
                      );
                    })}
                  </div>
                  <span className="text-[10.5px] text-[var(--text-faint)] ml-auto shrink-0">
                    {c.author} · {c.relativeTime}
                  </span>
                </div>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function GitProWorkspace() {
  const {
    workspacePath,
    mode,
    gitStatus,
    refreshGitStatus,
    checkpoints,
    refreshCheckpoints,
    createQuickCheckpoint,
    handoffToAi,
    notify,
  } = useWorkbench();

  const [subView, setSubView] = useState<GitSubView>(() => {
    const q = new URLSearchParams(window.location.search).get("subview");
    if (q === "graph" || q === "changes" || q === "conflicts" || q === "rebase" || q === "checkpoints") {
      return q;
    }
    return "graph";
  });
  const [commits, setCommits] = useState<GraphCommitNode[]>([]);
  const [commitSearch, setCommitSearch] = useState("");
  const [selectedCommit, setSelectedCommit] = useState<GraphCommitNode | null>(null);

  // Changes & Hunk staging
  const [selectedFile, setSelectedFile] = useState<string>("");
  const [selectedStaged, setSelectedStaged] = useState(false);
  const [fileDiff, setFileDiff] = useState<GitFileDiff | null>(null);
  const [commitMessage, setCommitMessage] = useState("");
  const [amendMode, setAmendMode] = useState(false);
  const [newBranchName, setNewBranchName] = useState("");
  const [creatingBranch, setCreatingBranch] = useState(false);

  // 3-Way Merge Conflict Resolver
  const [conflictFile, setConflictFile] = useState<ConflictFileDto | null>(null);
  const [mergedDraft, setMergedDraft] = useState("");

  // Interactive Rebase Planner
  const [ontoRef, setOntoRef] = useState("main");
  const [rebaseItems, setRebaseItems] = useState<RebaseTodoItem[]>([]);

  const loadGraph = useCallback(async () => {
    try {
      const list = await riffwaveApi.gitCommitGraph(workspacePath, 40, commitSearch || undefined);
      setCommits(list);
      if (list.length > 0 && !selectedCommit) {
        setSelectedCommit(list[0]);
      }
    } catch (err) {
      notify("error", "加载提交图谱失败", String(err));
    }
  }, [workspacePath, commitSearch, notify, selectedCommit]);

  useEffect(() => {
    void loadGraph();
  }, [workspacePath, commitSearch]);

  useEffect(() => {
    if (gitStatus && gitStatus.files.length > 0 && !selectedFile) {
      const first = gitStatus.files.find((f) => !f.isConflicted) ?? gitStatus.files[0];
      setSelectedFile(first.path);
      setSelectedStaged(Boolean(first.stagedStatus && !first.unstagedStatus));
    }
  }, [gitStatus, selectedFile]);

  useEffect(() => {
    if (!selectedFile) return;
    void (async () => {
      try {
        const diff = await riffwaveApi.gitFileDiff(workspacePath, selectedFile, selectedStaged);
        setFileDiff(diff);
      } catch {
        setFileDiff(null);
      }
    })();
  }, [workspacePath, selectedFile, selectedStaged]);

  useEffect(() => {
    if (subView === "conflicts") {
      const conflicted = gitStatus?.files.find((f) => f.isConflicted)?.path ?? "crates/core-ops/src/deploy.rs";
      void (async () => {
        try {
          const cf = await riffwaveApi.gitGetConflict(workspacePath, conflicted);
          setConflictFile(cf);
          setMergedDraft(cf.mergedText);
        } catch (err) {
          notify("warn", "读取冲突文件失败", String(err));
        }
      })();
    } else if (subView === "rebase") {
      void (async () => {
        const items = await riffwaveApi.gitRebasePlan(workspacePath, ontoRef);
        setRebaseItems(items);
      })();
    }
  }, [subView, workspacePath, gitStatus, ontoRef, notify]);

  const handleStageToggle = async (path: string, currentlyStaged: boolean) => {
    try {
      if (currentlyStaged) {
        await riffwaveApi.gitUnstageFile(workspacePath, path);
      } else {
        await riffwaveApi.gitStageFile(workspacePath, path);
      }
      await refreshGitStatus();
      notify("info", currentlyStaged ? "已取消暂存" : "已暂存文件", path);
    } catch (err) {
      notify("error", "暂存操作失败", String(err));
    }
  };

  const handleHunkStage = async (hunkIndex: number) => {
    if (!selectedFile) return;
    try {
      await riffwaveApi.gitStageHunk(workspacePath, selectedFile, hunkIndex, selectedStaged);
      await refreshGitStatus();
      notify("success", selectedStaged ? "已取消暂存 Hunk" : "已暂存单个 Hunk", `${selectedFile} #${hunkIndex + 1}`);
    } catch (err) {
      notify("error", "Hunk 操作失败", String(err));
    }
  };

  const handleCommit = async () => {
    if (!commitMessage.trim()) {
      notify("warn", "请输入提交说明");
      return;
    }
    try {
      const res = await riffwaveApi.gitCommit(workspacePath, commitMessage.trim(), amendMode);
      setCommitMessage("");
      await refreshGitStatus();
      await loadGraph();
      notify("success", "提交成功", res);
    } catch (err) {
      notify("error", "提交失败", String(err));
    }
  };

  const handleRemote = async (action: "fetch" | "pull" | "push") => {
    try {
      const msg = await riffwaveApi.gitRemoteAction(workspacePath, action);
      await refreshGitStatus();
      await loadGraph();
      notify("success", `Git ${action.toUpperCase()} 完成`, msg);
    } catch (err) {
      notify("error", `Git ${action} 失败`, String(err));
    }
  };

  const handleAiSuggestMerge = async () => {
    if (!conflictFile) return;
    try {
      const diag = await riffwaveApi.gitConflictDiagnostic(workspacePath, conflictFile.path);
      handoffToAi(diag);
    } catch (err) {
      notify("error", "构建冲突诊断上下文失败", String(err));
    }
  };

  const handleMarkResolved = async () => {
    if (!conflictFile) return;
    try {
      await riffwaveApi.gitResolveConflict(workspacePath, conflictFile.path, mergedDraft);
      await refreshGitStatus();
      notify("success", "冲突已解决并自动暂存", conflictFile.path);
    } catch (err) {
      notify("error", "标记解决失败", String(err));
    }
  };

  const moveRebaseItem = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= rebaseItems.length) return;
    const copy = [...rebaseItems];
    const [removed] = copy.splice(idx, 1);
    copy.splice(target, 0, removed);
    setRebaseItems(copy);
  };

  const handleExecuteRebase = async () => {
    try {
      await createQuickCheckpoint(`交互式 Rebase (${ontoRef}) 前自动存档`);
      const msg = await riffwaveApi.gitRunInteractiveRebase(workspacePath, ontoRef, rebaseItems);
      await loadGraph();
      notify("success", "交互式 Rebase 完成", msg);
    } catch (err) {
      notify("error", "Rebase 执行失败", String(err));
    }
  };

  const tabs: Array<{ id: GitSubView; label: string; icon: typeof GitBranch; proOnly?: boolean; badge?: number }> = [
    { id: "graph", label: "提交图谱", icon: GitBranch },
    { id: "changes", label: "变更与 Hunk", icon: Layers, badge: gitStatus?.files.length },
    { id: "conflicts", label: "3-Way 冲突合并", icon: GitMerge, badge: gitStatus?.conflictCount },
    { id: "rebase", label: "交互式 Rebase", icon: ListOrdered, proOnly: true },
    { id: "checkpoints", label: "Shadow 时光机", icon: History, badge: checkpoints.length },
  ];

  const visibleTabs = mode === "vibe" ? tabs.filter((t) => !t.proOnly) : tabs;

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* Git Pro Top Toolbar */}
      <div
        className="h-11 px-3.5 border-b flex items-center justify-between gap-2 shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        {/* Sub-view Switcher */}
        <div className="flex items-center gap-1">
          {visibleTabs.map((t) => {
            const Icon = t.icon;
            const active = subView === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setSubView(t.id)}
                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[12px] font-medium transition-colors cursor-pointer"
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
                {t.badge !== undefined && t.badge > 0 && (
                  <span
                    className="rw-badge font-mono-code text-[10px] py-0 px-1.5"
                    style={
                      t.id === "conflicts"
                        ? { backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }
                        : { backgroundColor: "var(--bg-hover)", color: "var(--text-primary)" }
                    }
                  >
                    {t.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* Branch Switcher + Remote Sync Actions */}
        <div className="flex items-center gap-1.5">
          <div className="relative flex items-center gap-1">
            <select
              value={gitStatus?.branch ?? "main"}
              onChange={(e) => {
                void riffwaveApi.gitCheckoutBranch(workspacePath, e.target.value, false).then(() => {
                  void refreshGitStatus();
                  void loadGraph();
                  notify("success", "已切换分支", e.target.value);
                });
              }}
              className="rw-input font-mono-code text-[11.5px] py-1 pr-6"
              aria-label="切换 Git 分支"
            >
              {(gitStatus?.branches ?? []).filter((b) => !b.isRemote).map((b) => (
                <option key={b.name} value={b.name}>
                  {b.name}
                </option>
              ))}
            </select>
            {mode === "pro" && (
              <button
                type="button"
                onClick={() => setCreatingBranch((v) => !v)}
                className="rw-btn p-1.5"
                title="新建分支"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {creatingBranch && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!newBranchName.trim()) return;
                void riffwaveApi.gitCheckoutBranch(workspacePath, newBranchName.trim(), true).then(() => {
                  setNewBranchName("");
                  setCreatingBranch(false);
                  void refreshGitStatus();
                  notify("success", "已创建并切至新分支", newBranchName.trim());
                });
              }}
              className="flex items-center gap-1"
            >
              <input
                type="text"
                value={newBranchName}
                onChange={(e) => setNewBranchName(e.target.value)}
                placeholder="feat/new-branch"
                className="rw-input w-36 py-1 font-mono-code text-[11px]"
                autoFocus
              />
              <button type="submit" className="rw-btn rw-btn-primary py-1 text-[11px]">
                创建
              </button>
            </form>
          )}

          <button type="button" onClick={() => void handleRemote("fetch")} className="rw-btn text-[11.5px] py-1">
            <RefreshCw className="w-3 h-3" /> Fetch
          </button>
          <button type="button" onClick={() => void handleRemote("pull")} className="rw-btn text-[11.5px] py-1">
            <CloudDownload className="w-3 h-3 text-[var(--accent-cyan)]" />
            Pull{gitStatus?.behind ? ` (${gitStatus.behind})` : ""}
          </button>
          <button type="button" onClick={() => void handleRemote("push")} className="rw-btn text-[11.5px] py-1">
            <CloudUpload className="w-3 h-3 text-[var(--accent-orange)]" />
            Push{gitStatus?.ahead ? ` (${gitStatus.ahead})` : ""}
          </button>
        </div>
      </div>

      {/* SUB-VIEW 1: COMMIT GRAPH + INSPECTOR */}
      {subView === "graph" && (
        <div className="flex-1 flex min-h-0 overflow-hidden">
          <div
            className="w-[460px] shrink-0 border-r flex flex-col min-h-0"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div className="p-2.5 border-b flex items-center gap-2" style={{ borderColor: "var(--border-subtle)" }}>
              <div className="relative flex-1">
                <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-2" />
                <input
                  type="text"
                  value={commitSearch}
                  onChange={(e) => setCommitSearch(e.target.value)}
                  placeholder="按提交说明、OID 或作者筛选..."
                  className="rw-input w-full pl-8"
                />
              </div>
              <span className="text-[11px] font-mono-code text-[var(--text-muted)]">{commits.length} 条</span>
            </div>

            {/* Inline Auto-Checkpoint Banner like Mockup */}
            {checkpoints.length > 0 && (
              <div
                className="mx-2.5 my-2 px-2.5 py-1.5 rounded-lg border flex items-center justify-between text-[11px]"
                style={{
                  backgroundColor: "var(--accent-cyan-soft)",
                  borderColor: "rgba(56, 189, 248, 0.35)",
                  color: "var(--accent-cyan)",
                }}
              >
                <span className="flex items-center gap-1.5 font-medium truncate">
                  <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                  Shadow Checkpoint · {checkpoints[0].label}
                </span>
                <button
                  type="button"
                  onClick={() => setSubView("checkpoints")}
                  className="underline cursor-pointer shrink-0 ml-2"
                >
                  时光机
                </button>
              </div>
            )}

            <CommitGraphSvg
              commits={commits}
              selectedOid={selectedCommit?.oid ?? ""}
              onSelect={setSelectedCommit}
            />
          </div>

          {/* Right Commit Inspector */}
          <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-y-auto p-4 space-y-4">
            {selectedCommit ? (
              <>
                <div
                  className="rounded-xl border p-4 space-y-2.5"
                  style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
                >
                  <div className="flex items-start justify-between gap-3">
                    <h3 className="text-[14.5px] font-semibold text-[var(--text-primary)] leading-snug">
                      {selectedCommit.subject}
                    </h3>
                    <span
                      className="rw-badge font-mono-code"
                      style={{ backgroundColor: "var(--bg-hover)", color: "var(--accent-cyan)" }}
                    >
                      {selectedCommit.shortOid}
                    </span>
                  </div>
                  {selectedCommit.body && (
                    <p className="text-[12px] text-[var(--text-secondary)] whitespace-pre-wrap">
                      {selectedCommit.body}
                    </p>
                  )}
                  <div className="flex items-center gap-4 text-[11.5px] font-mono-code text-[var(--text-muted)] pt-1 border-t" style={{ borderColor: "var(--border-subtle)" }}>
                    <span>作者：{selectedCommit.author} &lt;{selectedCommit.email}&gt;</span>
                    <span>时间：{selectedCommit.timestamp}</span>
                    {selectedCommit.parents.length > 0 && (
                      <span>父节点：{selectedCommit.parents.map((p) => p.slice(0, 7)).join(", ")}</span>
                    )}
                  </div>
                </div>

                {/* Changed Files in Commit */}
                <div
                  className="rounded-xl border overflow-hidden"
                  style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
                >
                  <div
                    className="px-3.5 py-2 border-b text-[12px] font-semibold flex items-center justify-between"
                    style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-elevated)" }}
                  >
                    <span>本次提交变更文件</span>
                    <span className="font-mono-code text-[11px] text-[var(--text-muted)]">
                      {selectedCommit.changedFiles?.length ?? 0} 个文件
                    </span>
                  </div>
                  <div className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
                    {(selectedCommit.changedFiles ?? []).map((cf) => (
                      <div key={cf.path} className="px-3.5 py-2 flex items-center justify-between text-[12px] font-mono-code">
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className="w-5 h-5 rounded flex items-center justify-center text-[10.5px] font-bold shrink-0"
                            style={{
                              backgroundColor: cf.status === "A" ? "var(--status-ok-soft)" : "var(--accent-orange-soft)",
                              color: cf.status === "A" ? "var(--status-ok)" : "var(--accent-orange)",
                            }}
                          >
                            {cf.status}
                          </span>
                          <span className="truncate">{cf.path}</span>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="text-[var(--status-ok)]">+{cf.additions}</span>
                          <span className="text-[var(--status-err)]">-{cf.deletions}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Stash quick overview in Pro mode */}
                {mode === "pro" && (gitStatus?.stashes.length ?? 0) > 0 && (
                  <div
                    className="rounded-xl border overflow-hidden"
                    style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
                  >
                    <div
                      className="px-3.5 py-2 border-b text-[12px] font-semibold flex items-center gap-1.5"
                      style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-elevated)" }}
                    >
                      <Archive className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />
                      <span>储藏区 (Stash Stack)</span>
                    </div>
                    <div className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
                      {gitStatus?.stashes.map((s) => (
                        <div key={s.index} className="px-3.5 py-2 flex items-center justify-between text-[11.5px]">
                          <div className="min-w-0">
                            <span className="font-mono-code text-[var(--accent-cyan)] mr-2">stash@{"{"}{s.index}{"}"}</span>
                            <span className="text-[var(--text-primary)]">{s.message}</span>
                          </div>
                          <span className="text-[11px] text-[var(--text-muted)] shrink-0">{s.timestamp}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </>
            ) : (
              <div className="text-center py-12 text-[var(--text-muted)]">选择左侧提交节点以查看详情</div>
            )}
          </div>
        </div>
      )}

      {/* SUB-VIEW 2: CHANGELIST & HUNK-LEVEL STAGING */}
      {subView === "changes" && (
        <div className="flex-1 flex min-h-0 overflow-hidden">
          {/* Left Changelist & Commit Box */}
          <div
            className="w-[330px] shrink-0 border-r flex flex-col min-h-0"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div className="flex-1 overflow-y-auto p-3 space-y-3">
              {/* Staged Section */}
              <div className="space-y-1">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--status-ok)] flex items-center justify-between">
                  <span>已暂存变更 (Staged)</span>
                  <span className="font-mono-code">
                    {gitStatus?.files.filter((f) => f.stagedStatus && !f.isConflicted).length ?? 0}
                  </span>
                </div>
                {(gitStatus?.files ?? [])
                  .filter((f) => f.stagedStatus && !f.isConflicted)
                  .map((f) => (
                    <div
                      key={`staged-${f.path}`}
                      onClick={() => {
                        setSelectedFile(f.path);
                        setSelectedStaged(true);
                      }}
                      className="flex items-center justify-between gap-1.5 px-2 py-1.5 rounded-lg border cursor-pointer transition-colors"
                      style={{
                        backgroundColor:
                          selectedFile === f.path && selectedStaged ? "var(--bg-selected)" : "var(--bg-inset)",
                        borderColor:
                          selectedFile === f.path && selectedStaged ? "var(--accent-orange)" : "var(--border-subtle)",
                      }}
                    >
                      <div className="min-w-0 flex items-center gap-1.5">
                        <span className="font-mono-code text-[10.5px] font-bold text-[var(--status-ok)]">
                          {f.stagedStatus}
                        </span>
                        <span className="font-mono-code text-[11.5px] truncate">{f.path}</span>
                      </div>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleStageToggle(f.path, true);
                        }}
                        className="rw-btn rw-btn-ghost p-1"
                        title="取消暂存"
                      >
                        <Minus className="w-3 h-3" />
                      </button>
                    </div>
                  ))}
              </div>

              {/* Unstaged / Untracked Changelists */}
              <div className="space-y-1 pt-2 border-t" style={{ borderColor: "var(--border-subtle)" }}>
                <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--accent-orange)] flex items-center justify-between">
                  <span>工作区变更 (Unstaged)</span>
                  <span className="font-mono-code">
                    {gitStatus?.files.filter((f) => f.unstagedStatus || f.isUntracked).length ?? 0}
                  </span>
                </div>
                {(gitStatus?.files ?? [])
                  .filter((f) => (f.unstagedStatus || f.isUntracked) && !f.isConflicted)
                  .map((f) => (
                    <div
                      key={`unstaged-${f.path}`}
                      onClick={() => {
                        setSelectedFile(f.path);
                        setSelectedStaged(false);
                      }}
                      className="flex items-center justify-between gap-1.5 px-2 py-1.5 rounded-lg border cursor-pointer transition-colors"
                      style={{
                        backgroundColor:
                          selectedFile === f.path && !selectedStaged ? "var(--bg-selected)" : "var(--bg-inset)",
                        borderColor:
                          selectedFile === f.path && !selectedStaged ? "var(--accent-orange)" : "var(--border-subtle)",
                      }}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono-code text-[10.5px] font-bold text-[var(--accent-orange)]">
                            {f.isUntracked ? "U" : f.unstagedStatus}
                          </span>
                          <span className="font-mono-code text-[11.5px] truncate">{f.path}</span>
                        </div>
                        {f.changelist && (
                          <span className="text-[10px] text-[var(--text-muted)] ml-4">
                            变更集：{f.changelist}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleStageToggle(f.path, false);
                          }}
                          className="rw-btn rw-btn-ghost p-1"
                          title="暂存整个文件"
                        >
                          <Plus className="w-3 h-3 text-[var(--status-ok)]" />
                        </button>
                        {mode === "pro" && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void riffwaveApi.gitDiscardFile(workspacePath, f.path).then(() => {
                                void refreshGitStatus();
                                notify("warn", "已丢弃工作区修改", f.path);
                              });
                            }}
                            className="rw-btn rw-btn-ghost p-1"
                            title="丢弃此文件修改"
                          >
                            <Trash2 className="w-3 h-3 text-[var(--status-err)]" />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
              </div>
            </div>

            {/* Commit Composer */}
            <div className="p-3 border-t space-y-2 shrink-0" style={{ borderColor: "var(--border-subtle)" }}>
              <textarea
                rows={3}
                value={commitMessage}
                onChange={(e) => setCommitMessage(e.target.value)}
                placeholder="输入提交说明（例如：feat(harness): 修复流式关闭边界）..."
                className="rw-input w-full resize-none"
              />
              <div className="flex items-center justify-between">
                {mode === "pro" ? (
                  <label className="flex items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={amendMode}
                      onChange={(e) => setAmendMode(e.target.checked)}
                      className="accent-[var(--accent-orange)]"
                    />
                    Amend 追加上一次提交
                  </label>
                ) : (
                  <span className="text-[11px] text-[var(--accent-teal)]">安全提交模式</span>
                )}
                <button type="button" onClick={() => void handleCommit()} className="rw-btn rw-btn-primary">
                  <GitCommitHorizontal className="w-3.5 h-3.5" />
                  提交变更
                </button>
              </div>
            </div>
          </div>

          {/* Right Hunk-Level Diff Inspector */}
          <div className="flex-1 overflow-y-auto p-4 space-y-3" style={{ backgroundColor: "var(--bg-canvas)" }}>
            {fileDiff ? (
              <>
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 font-mono-code">
                    <span className="text-[12.5px] font-semibold">{fileDiff.path}</span>
                    <span
                      className="rw-badge"
                      style={{ backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }}
                    >
                      +{fileDiff.additions}
                    </span>
                    <span
                      className="rw-badge"
                      style={{ backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }}
                    >
                      -{fileDiff.deletions}
                    </span>
                  </div>
                  <span className="text-[11px] text-[var(--text-muted)]">
                    支持逐个 Hunk 精细暂存 / 取消暂存
                  </span>
                </div>

                {fileDiff.hunks.map((hunk) => (
                  <div
                    key={hunk.index}
                    className="rounded-xl border overflow-hidden"
                    style={{ borderColor: "var(--border-default)", backgroundColor: "var(--bg-panel)" }}
                  >
                    <div
                      className="px-3 py-1.5 border-b flex items-center justify-between gap-2"
                      style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                    >
                      <span className="font-mono-code text-[11px] text-[var(--accent-cyan)] truncate">
                        {hunk.header}
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleHunkStage(hunk.index)}
                        className="rw-btn rw-btn-teal py-0.5 px-2 text-[11px]"
                      >
                        {selectedStaged ? "取消暂存此 Hunk" : "暂存此 Hunk"}
                      </button>
                    </div>
                    <div className="font-mono-code text-[12px] leading-[1.6] selectable">
                      {hunk.lines.map((line, li) => (
                        <div
                          key={li}
                          className="flex px-2"
                          style={{
                            backgroundColor:
                              line.kind === "add"
                                ? "var(--diff-add-bg)"
                                : line.kind === "del"
                                  ? "var(--diff-del-bg)"
                                  : "transparent",
                          }}
                        >
                          <span className="w-10 text-right pr-2 text-[var(--text-faint)] select-none">
                            {line.oldLine ?? ""}
                          </span>
                          <span className="w-10 text-right pr-2 text-[var(--text-faint)] select-none">
                            {line.newLine ?? ""}
                          </span>
                          <span className="w-4 text-center font-bold select-none">
                            {line.kind === "add" ? (
                              <span className="text-[var(--status-ok)]">+</span>
                            ) : line.kind === "del" ? (
                              <span className="text-[var(--status-err)]">-</span>
                            ) : (
                              " "
                            )}
                          </span>
                          <span className="whitespace-pre-wrap flex-1">{line.content}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </>
            ) : (
              <div className="h-full flex items-center justify-center text-[var(--text-muted)]">
                选择左侧文件以查看 Hunk 级结构化差异
              </div>
            )}
          </div>
        </div>
      )}

      {/* SUB-VIEW 3: VISUAL 3-WAY MERGE CONFLICT RESOLVER */}
      {subView === "conflicts" && (
        <div className="flex-1 flex flex-col min-h-0 overflow-hidden p-3.5 gap-3" style={{ backgroundColor: "var(--bg-canvas)" }}>
          {/* Conflict Action Header */}
          <div
            className="rounded-xl border px-4 py-2.5 flex items-center justify-between gap-3 shrink-0"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-default)" }}
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <AlertTriangle className="w-4 h-4 text-[var(--status-warn)] shrink-0" />
              <div className="min-w-0">
                <div className="text-[12.5px] font-semibold font-mono-code truncate">
                  {conflictFile?.path ?? "crates/core-ops/src/deploy.rs"}
                </div>
                <div className="text-[11px] text-[var(--text-muted)]">
                  3-Way 合并审阅：左侧当前分支 (Ours) · 中间共同祖先 (Base) · 右侧传入分支 (Theirs)
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => conflictFile && setMergedDraft(conflictFile.oursText)}
                className="rw-btn text-[11.5px]"
              >
                采用 Ours
              </button>
              <button
                type="button"
                onClick={() => conflictFile && setMergedDraft(conflictFile.theirsText)}
                className="rw-btn text-[11.5px]"
              >
                采用 Theirs
              </button>
              <button
                type="button"
                onClick={() => void handleAiSuggestMerge()}
                className="rw-btn rw-btn-primary text-[11.5px]"
              >
                <Sparkles className="w-3.5 h-3.5" />
                AI 一键解释并建议合并
              </button>
              <button
                type="button"
                onClick={() => void handleMarkResolved()}
                className="rw-btn rw-btn-teal text-[11.5px]"
              >
                <Check className="w-3.5 h-3.5" />
                标记已解决并暂存
              </button>
            </div>
          </div>

          {/* 3-Column Comparison Grid */}
          <div className="grid grid-cols-3 gap-2.5 flex-1 min-h-0">
            {[
              { title: "Ours · 当前分支 (HEAD)", text: conflictFile?.oursText ?? "", accent: "var(--accent-orange)" },
              { title: "Base · 共同祖先 (:1)", text: conflictFile?.baseText ?? "", accent: "var(--text-muted)" },
              { title: "Theirs · 传入分支 (origin/main)", text: conflictFile?.theirsText ?? "", accent: "var(--accent-cyan)" },
            ].map((col) => (
              <div
                key={col.title}
                className="rounded-xl border flex flex-col min-h-0 overflow-hidden"
                style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
              >
                <div
                  className="px-3 py-1.5 border-b text-[11.5px] font-semibold flex items-center gap-2 shrink-0"
                  style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                >
                  <span className="w-2 h-2 rounded-full" style={{ backgroundColor: col.accent }} />
                  <span>{col.title}</span>
                </div>
                <pre className="flex-1 overflow-auto p-3 font-mono-code text-[11.5px] leading-[1.6] text-[var(--text-secondary)] selectable">
                  {col.text}
                </pre>
              </div>
            ))}
          </div>

          {/* Bottom Editable Result Pane */}
          <div
            className="h-[210px] shrink-0 rounded-xl border flex flex-col overflow-hidden"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--accent-teal)" }}
          >
            <div
              className="px-3 py-1.5 border-b flex items-center justify-between text-[11.5px]"
              style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
            >
              <span className="font-semibold text-[var(--accent-teal)]">
                Result · 最终合并结果（可直接编辑后保存）
              </span>
              <span className="font-mono-code text-[11px] text-[var(--text-muted)]">
                将写入 {conflictFile?.path} 并执行 git add
              </span>
            </div>
            <textarea
              value={mergedDraft}
              onChange={(e) => setMergedDraft(e.target.value)}
              spellCheck={false}
              className="flex-1 w-full p-3 bg-transparent border-0 outline-none resize-none font-mono-code text-[12px] leading-[1.6] text-[var(--text-primary)]"
            />
          </div>
        </div>
      )}

      {/* SUB-VIEW 4: INTERACTIVE REBASE PLANNER (Pro Mode) */}
      {subView === "rebase" && (
        <div className="flex-1 overflow-y-auto p-4 space-y-4" style={{ backgroundColor: "var(--bg-canvas)" }}>
          <div
            className="rounded-xl border p-4 flex items-center justify-between gap-4"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div>
              <h3 className="text-[13.5px] font-semibold">交互式变基编排器 (Interactive Rebase)</h3>
              <p className="text-[11.5px] text-[var(--text-muted)] mt-0.5">
                自由调整提交顺序与指令（Pick / Reword / Squash / Fixup / Drop）；执行前自动生成 Shadow Checkpoint 安全存档。
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <span className="text-[11.5px] text-[var(--text-muted)]">基线分支：</span>
              <input
                type="text"
                value={ontoRef}
                onChange={(e) => setOntoRef(e.target.value)}
                className="rw-input w-28 font-mono-code"
              />
              <button type="button" onClick={() => void handleExecuteRebase()} className="rw-btn rw-btn-primary">
                执行安全变基
              </button>
            </div>
          </div>

          <div className="space-y-2">
            {rebaseItems.map((item, idx) => (
              <div
                key={`${item.oid}-${idx}`}
                className="rounded-xl border p-3 flex items-center gap-3"
                style={{
                  backgroundColor: "var(--bg-panel)",
                  borderColor: item.action === "drop" ? "rgba(248, 113, 113, 0.35)" : "var(--border-subtle)",
                  opacity: item.action === "drop" ? 0.65 : 1,
                }}
              >
                <div className="flex flex-col gap-0.5">
                  <button
                    type="button"
                    onClick={() => moveRebaseItem(idx, -1)}
                    disabled={idx === 0}
                    className="rw-btn rw-btn-ghost p-0.5"
                    aria-label="上移提交"
                  >
                    <ArrowUp className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => moveRebaseItem(idx, 1)}
                    disabled={idx === rebaseItems.length - 1}
                    className="rw-btn rw-btn-ghost p-0.5"
                    aria-label="下移提交"
                  >
                    <ArrowDown className="w-3 h-3" />
                  </button>
                </div>

                <select
                  value={item.action}
                  onChange={(e) => {
                    const nextAction = e.target.value as RebaseAction;
                    setRebaseItems((prev) =>
                      prev.map((it, i) => (i === idx ? { ...it, action: nextAction } : it))
                    );
                  }}
                  className="rw-input font-mono-code font-semibold w-28"
                >
                  <option value="pick">pick</option>
                  <option value="reword">reword</option>
                  <option value="squash">squash</option>
                  <option value="fixup">fixup</option>
                  <option value="drop">drop</option>
                </select>

                <span className="font-mono-code text-[11.5px] text-[var(--accent-cyan)] w-20 shrink-0">
                  {item.shortOid}
                </span>

                <div className="flex-1 min-w-0 space-y-1">
                  <div className={`text-[12.5px] truncate ${item.action === "drop" ? "line-through text-[var(--text-muted)]" : ""}`}>
                    {item.subject}
                  </div>
                  {item.action === "reword" && (
                    <input
                      type="text"
                      value={item.newMessage ?? item.subject}
                      onChange={(e) =>
                        setRebaseItems((prev) =>
                          prev.map((it, i) => (i === idx ? { ...it, newMessage: e.target.value } : it))
                        )
                      }
                      placeholder="输入新的提交信息..."
                      className="rw-input w-full text-[11.5px]"
                    />
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* SUB-VIEW 5: SHADOW CHECKPOINTS TIME MACHINE */}
      {subView === "checkpoints" && (
        <div className="flex-1 overflow-y-auto p-4 space-y-4" style={{ backgroundColor: "var(--bg-canvas)" }}>
          <div
            className="rounded-xl border p-4 flex items-center justify-between gap-4"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div>
              <h3 className="text-[13.5px] font-semibold flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-[var(--accent-teal)]" />
                AI Shadow Checkpoints 时光机
              </h3>
              <p className="text-[11.5px] text-[var(--text-muted)] mt-0.5">
                独立存储于 <code className="font-mono-code text-[var(--accent-cyan)]">refs/riffwave/checkpoints/*</code>，可随时无损回退至任意节点而不污染主提交树。
              </p>
            </div>
            <button
              type="button"
              onClick={() => void createQuickCheckpoint()}
              className="rw-btn rw-btn-teal"
            >
              <Plus className="w-3.5 h-3.5" />
              创建新安全存档
            </button>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {checkpoints.map((chk) => (
              <div
                key={chk.refName}
                className="rounded-xl border p-3.5 space-y-2"
                style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-[13px]">{chk.label}</span>
                  <span
                    className="rw-badge font-mono-code"
                    style={{ backgroundColor: "var(--accent-teal-soft)", color: "var(--accent-teal)" }}
                  >
                    {chk.treeOid.slice(0, 7)}
                  </span>
                </div>
                <div className="text-[11px] font-mono-code text-[var(--text-muted)]">
                  分支 {chk.branch} · {chk.createdAt} ({chk.relativeTime})
                </div>
                <p className="text-[12px] text-[var(--text-secondary)]">{chk.summary}</p>
                <div className="pt-1 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={async () => {
                      const msg = await riffwaveApi.gitRestoreCheckpoint(workspacePath, chk.refName);
                      await refreshGitStatus();
                      await refreshCheckpoints();
                      notify("success", "工作区已无损恢复", msg);
                    }}
                    className="rw-btn rw-btn-teal text-[11.5px]"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    一键无损恢复
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
