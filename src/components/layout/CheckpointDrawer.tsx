import { useEffect, useRef, useState } from "react";
import { FileDiff, History, Plus, RotateCcw, ShieldCheck, Trash2, X } from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/keyboard";
import { riffwaveApi } from "@/lib/riffwave-api";
import type { ShadowCheckpointDto } from "@/types/riffwave";

export function CheckpointDrawer() {
  const {
    workspacePath,
    activeGitRepoPath,
    gitStatus,
    hasWorkspace,
    checkpoints,
    refreshCheckpoints,
    checkpointDrawerOpen,
    setCheckpointDrawerOpen,
    createQuickCheckpoint,
    setPendingReview,
    setActiveTab,
    notify,
  } = useWorkbench();
  const { tr } = useI18n();

  const repoPath = activeGitRepoPath || gitStatus?.repoRoot || workspacePath;

  const [label, setLabel] = useState("");
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<ShadowCheckpointDto | null>(null)
  const [diffText, setDiffText] = useState<string | null>(null);
  const [deletingRef, setDeletingRef] = useState<string | null>(null);
  const [confirmDeleteRef, setConfirmDeleteRef] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [clearingAll, setClearingAll] = useState(false);
  const diffSeqRef = useRef(0);

  useEffect(() => {
    diffSeqRef.current += 1;
    setSelected(null);
    setDiffText(null);
    setConfirmDeleteRef(null);
    setConfirmClearAll(false);
  }, [repoPath, checkpointDrawerOpen]);

  if (!checkpointDrawerOpen) return null;

  const handleCreate = async () => {
    setCreating(true);
    try {
      await createQuickCheckpoint(label.trim() || undefined);
      setLabel("");
    } finally {
      setCreating(false);
    }
  };

  const handleInspectDiff = async (chk: ShadowCheckpointDto) => {
    const seq = ++diffSeqRef.current;
    setSelected(chk);
    setConfirmDeleteRef(null);
    try {
      const diff = await riffwaveApi.gitDiffCheckpoint(repoPath, chk.refName);
      if (seq !== diffSeqRef.current) return;
      setDiffText(diff || tr("与当前工作区完全一致，无差异。", "Identical to current working tree — no diff."));
    } catch (err) {
      if (seq !== diffSeqRef.current) return;
      setDiffText(tr(`无法读取差异：${String(err)}`, `Failed to read diff: ${String(err)}`));
    }
  };

  const handleReview = (refName: string) => {
    setPendingReview({ workspace: repoPath, refName });
    setActiveTab("code");
    setCheckpointDrawerOpen(false);
  };

  const handleDelete = async (chk: ShadowCheckpointDto) => {
    setDeletingRef(chk.refName);
    setConfirmDeleteRef(null);
    try {
      await riffwaveApi.gitDeleteCheckpoint(repoPath, chk.refName);
      if (selected?.refName === chk.refName) {
        setSelected(null);
        setDiffText(null);
      }
      await refreshCheckpoints();
      notify("warn", tr("已删除安全快照", "Checkpoint deleted"), chk.label);
    } catch (err) {
      notify("error", tr("删除快照失败", "Failed to delete checkpoint"), err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingRef(null);
    }
  };

  const handleClearAll = async () => {
    setClearingAll(true);
    setConfirmClearAll(false);
    try {
      const count = await riffwaveApi.gitClearCheckpoints(repoPath);
      setSelected(null);
      setDiffText(null);
      await refreshCheckpoints();
      notify("warn", tr(`已清空全部 ${count} 个安全快照`, `Cleared all ${count} checkpoints`));
    } catch (err) {
      notify("error", tr("清空快照失败", "Failed to clear checkpoints"), err instanceof Error ? err.message : String(err));
    } finally {
      setClearingAll(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end"
      style={{ backgroundColor: "var(--backdrop-color)", backdropFilter: "blur(3px)" }}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) setCheckpointDrawerOpen(false);
      }}
    >
      <div
        className="w-[460px] max-w-[92vw] h-full flex flex-col border-l rw-drawer-enter"
        style={{
          backgroundColor: "var(--bg-panel)",
          borderColor: "var(--border-default)",
          boxShadow: "var(--shadow-popover)",
        }}
        role="dialog"
        aria-modal="true"
        aria-label={tr("Shadow Checkpoints 时光机", "Shadow Checkpoints")}
      >
        <div
          className="h-12 px-4 flex items-center justify-between border-b shrink-0"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-2">
            <History className="w-4 h-4 text-[var(--status-ok)]" />
            <h2 className="text-body-sm font-semibold m-0">
              {tr("Shadow Checkpoints 时光机", "Shadow Checkpoints")}
            </h2>
            <span
              className="rw-badge font-mono-code"
              style={{ backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }}
            >
              refs/riffwave/*
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            {checkpoints.length > 0 && (
              confirmClearAll ? (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={clearingAll}
                    onClick={() => void handleClearAll()}
                    className="rw-btn rw-btn-danger py-0.5 px-2 text-caption"
                  >
                    {clearingAll ? tr("清空中...", "Clearing...") : tr("确认清空", "Confirm Clear")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClearAll(false)}
                    className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-caption"
                  >
                    {tr("取消", "Cancel")}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmClearAll(true)}
                  className="rw-btn rw-btn-ghost py-0.5 px-2 text-caption hover:text-[var(--status-err)]"
                  title={tr("清空全部安全快照", "Clear all checkpoints")}
                >
                  <Trash2 className="w-3 h-3" />
                  <span>{tr("清空", "Clear All")}</span>
                </button>
              )
            )}
            <button
              type="button"
              onClick={() => setCheckpointDrawerOpen(false)}
              className="rw-btn rw-btn-ghost p-1"
              aria-label={tr("关闭时光机抽屉", "Close checkpoints drawer")}
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div
          className="p-3.5 border-b space-y-2 shrink-0"
          style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-inset)" }}
        >
          <p className="text-footnote text-[var(--text-muted)] m-0">
            {tr(
              "通过独立临时索引捕获整个工作区快照，不修改 Git HEAD、提交历史或暂存区。",
              "Captures a full workspace snapshot via an isolated temporary index without touching Git HEAD, commit history, or the staging area."
            )}
          </p>
          <div className="flex gap-2">
            <input
              type="text"
              value={label}
              disabled={!hasWorkspace}
              onChange={(e) => setLabel(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isImeComposing(e) && hasWorkspace) void handleCreate();
              }}
              placeholder={
                hasWorkspace
                  ? tr("输入存档备注（如：AI 重构前）...", "Checkpoint label (e.g. Before AI refactor)...")
                  : tr("请先打开本地项目后再创建存档", "Open a local project before creating a checkpoint")
              }
              className="rw-input flex-1"
            />
            <button
              type="button"
              onClick={() => void handleCreate()}
              disabled={creating || !hasWorkspace}
              className="rw-btn rw-btn-primary"
            >
              <Plus className="w-3.5 h-3.5" />
              {creating ? tr("创建中...", "Saving...") : tr("立即存档", "Save Checkpoint")}
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto rw-scroll p-3.5 space-y-2.5">
          {checkpoints.length === 0 ? (
            <div className="text-center py-12 space-y-1.5 text-[var(--text-muted)] text-body-sm">
              <div className="font-medium text-[var(--text-secondary)]">
                {tr("暂无安全存档", "No checkpoints yet")}
              </div>
              <div>
                {hasWorkspace
                  ? tr(
                      "点击上方「立即存档」创建首个工作区快照（需 Tauri 桌面端连接本地 Git 仓库）。",
                      "Click Save Checkpoint above to capture your first workspace snapshot (requires local Git repository in Desktop app)."
                    )
                  : tr("请先打开一个本地 Git 项目工作区。", "Open a local Git project workspace first.")}
              </div>
            </div>
          ) : (
            checkpoints.map((chk) => {
              const isSelected = selected?.refName === chk.refName;
              return (
                <div
                  key={chk.refName}
                  className="rounded-[var(--radius-md)] border p-3 transition-colors"
                  style={{
                    backgroundColor: isSelected ? "var(--bg-selected)" : "var(--bg-elevated)",
                    borderColor: isSelected ? "var(--status-ok)" : "var(--border-subtle)",
                  }}
                >
                  <div className="flex items-center gap-1.5">
                    <ShieldCheck className="w-3.5 h-3.5 text-[var(--status-ok)] shrink-0" />
                    <span className="font-medium text-body-sm text-[var(--text-primary)] truncate">
                      {chk.label}
                    </span>
                  </div>
                  <div className="mt-1 flex items-center gap-2 text-caption font-mono-code text-[var(--text-muted)]">
                    <span>{chk.branch}</span>
                    <span>·</span>
                    <span>{chk.relativeTime}</span>
                    <span>·</span>
                    <span>tree {chk.treeOid.slice(0, 7)}</span>
                  </div>
                  <p className="mt-1.5 mb-0 text-footnote text-[var(--text-secondary)]">{chk.summary}</p>
                  <div className="mt-2.5 flex items-center gap-2 flex-wrap">
                    <button
                      type="button"
                      onClick={() => void handleInspectDiff(chk)}
                      className="rw-btn text-footnote py-1 px-2"
                    >
                      <FileDiff className="w-3 h-3" />
                      {tr("比对差异", "Inspect Diff")}
                    </button>
                    <button type="button" onClick={() => handleReview(chk.refName)}
                      className="rw-btn rw-btn-teal text-footnote py-1 px-2">
                      <RotateCcw className="w-3 h-3" />{tr("审阅与恢复", "Review & Restore")}
                    </button>

                    {confirmDeleteRef === chk.refName ? (
                      <div className="flex items-center gap-1 ml-auto">
                        <button
                          type="button"
                          disabled={deletingRef === chk.refName}
                          onClick={() => void handleDelete(chk)}
                          className="rw-btn rw-btn-danger text-caption py-0.5 px-2"
                        >
                          {tr("确认删除", "Delete")}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteRef(null)}
                          className="rw-btn rw-btn-ghost text-caption py-0.5 px-1.5"
                        >
                          {tr("取消", "Cancel")}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={deletingRef === chk.refName}
                        onClick={() => setConfirmDeleteRef(chk.refName)}
                        className="rw-btn rw-btn-ghost p-1 ml-auto hover:text-[var(--status-err)]"
                        title={tr("删除此安全快照", "Delete checkpoint")}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}

          {selected && diffText !== null && (
            <div
              className="rounded-[var(--radius-md)] border overflow-hidden mt-3"
              style={{ borderColor: "var(--border-default)", backgroundColor: "var(--code-bg)" }}
            >
              <div
                className="px-3 py-1.5 border-b flex items-center justify-between text-footnote"
                style={{ borderColor: "var(--code-border)", backgroundColor: "var(--code-header-bg)" }}
              >
                <span className="font-mono-code text-[var(--code-text)] truncate">
                  Diff vs {selected.label}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setSelected(null);
                    setDiffText(null);
                  }}
                  className="text-[var(--code-muted)] hover:text-[var(--code-text)] cursor-pointer"
                >
                  {tr("关闭", "Close")}
                </button>
              </div>
              <pre className="p-2.5 text-footnote font-mono-code overflow-x-auto max-h-[220px] leading-relaxed m-0">
                {diffText.split("\n").map((line, i) => {
                  const color = line.startsWith("+")
                    ? "text-[var(--status-ok)]"
                    : line.startsWith("-")
                      ? "text-[var(--status-err)]"
                      : line.startsWith("@@")
                        ? "text-[var(--accent-cyan)]"
                        : "text-[var(--code-muted)]";
                  return (
                    <div key={i} className={color}>
                      {line}
                    </div>
                  );
                })}
              </pre>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
