import { useState } from "react";
import { FileDiff, History, Plus, RotateCcw, ShieldCheck, Trash2, X } from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { isImeComposing } from "@/lib/keyboard";
import { riffwaveApi } from "@/lib/riffwave-api";
import type { ShadowCheckpointDto } from "@/types/riffwave";

export function CheckpointDrawer() {
  const {
    workspacePath,
    hasWorkspace,
    checkpoints,
    refreshCheckpoints,
    checkpointDrawerOpen,
    setCheckpointDrawerOpen,
    createQuickCheckpoint,
    refreshGitStatus,
    notify,
  } = useWorkbench();

  const [label, setLabel] = useState("");
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<ShadowCheckpointDto | null>(null);
  const [diffText, setDiffText] = useState<string | null>(null);
  const [restoringRef, setRestoringRef] = useState<string | null>(null);
  const [confirmRestoreRef, setConfirmRestoreRef] = useState<string | null>(null);
  const [deletingRef, setDeletingRef] = useState<string | null>(null);
  const [confirmDeleteRef, setConfirmDeleteRef] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [clearingAll, setClearingAll] = useState(false);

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
    setSelected(chk);
    try {
      const diff = await riffwaveApi.gitDiffCheckpoint(workspacePath, chk.refName);
      setDiffText(diff || "与当前工作区完全一致，无差异。");
    } catch (err) {
      setDiffText(`无法读取差异：${String(err)}`);
    }
  };

  const handleRestore = async (chk: ShadowCheckpointDto) => {
    setRestoringRef(chk.refName);
    setConfirmRestoreRef(null);
    try {
      const msg = await riffwaveApi.gitRestoreCheckpoint(workspacePath, chk.refName);
      await refreshGitStatus();
      notify("success", "已恢复至安全存档", msg);
    } catch (err) {
      notify("error", "恢复存档失败", err instanceof Error ? err.message : String(err));
    } finally {
      setRestoringRef(null);
    }
  };

  const handleDelete = async (chk: ShadowCheckpointDto) => {
    setDeletingRef(chk.refName);
    setConfirmDeleteRef(null);
    try {
      await riffwaveApi.gitDeleteCheckpoint(workspacePath, chk.refName);
      if (selected?.refName === chk.refName) {
        setSelected(null);
        setDiffText(null);
      }
      await refreshCheckpoints();
      notify("warn", "已删除安全快照", chk.label);
    } catch (err) {
      notify("error", "删除快照失败", err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingRef(null);
    }
  };

  const handleClearAll = async () => {
    setClearingAll(true);
    setConfirmClearAll(false);
    try {
      const count = await riffwaveApi.gitClearCheckpoints(workspacePath);
      setSelected(null);
      setDiffText(null);
      await refreshCheckpoints();
      notify("warn", `已清空全部 ${count} 个安全快照`);
    } catch (err) {
      notify("error", "清空快照失败", err instanceof Error ? err.message : String(err));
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
        aria-label="Shadow Checkpoints 时光机"
      >
        <div
          className="h-12 px-4 flex items-center justify-between border-b shrink-0"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-2">
            <History className="w-4 h-4 text-[var(--status-ok)]" />
            <h2 className="text-body-sm font-semibold m-0">Shadow Checkpoints 时光机</h2>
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
                    {clearingAll ? "清空中..." : "确认清空"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClearAll(false)}
                    className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-caption"
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmClearAll(true)}
                  className="rw-btn rw-btn-ghost py-0.5 px-2 text-caption hover:text-[var(--status-err)]"
                  title="清空全部安全快照"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>清空</span>
                </button>
              )
            )}
            <button
              type="button"
              onClick={() => setCheckpointDrawerOpen(false)}
              className="rw-btn rw-btn-ghost p-1"
              aria-label="关闭时光机抽屉"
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
            通过独立临时索引捕获整个工作区快照，不修改 Git HEAD、提交历史或暂存区。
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
              placeholder={hasWorkspace ? "输入存档备注（如：AI 重构前）..." : "请先打开本地项目后再创建存档"}
              className="rw-input flex-1"
            />
            <button
              type="button"
              onClick={() => void handleCreate()}
              disabled={creating || !hasWorkspace}
              className="rw-btn rw-btn-primary"
            >
              <Plus className="w-3.5 h-3.5" />
              {creating ? "创建中..." : "立即存档"}
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto rw-scroll p-3.5 space-y-2.5">
          {checkpoints.length === 0 ? (
            <div className="text-center py-12 space-y-1.5 text-[var(--text-muted)] text-body-sm">
              <div className="font-medium text-[var(--text-secondary)]">暂无安全存档</div>
              <div>
                {hasWorkspace
                  ? "点击上方「立即存档」创建首个工作区快照（需 Tauri 桌面端连接本地 Git 仓库）。"
                  : "请先打开一个本地 Git 项目工作区。"}
              </div>
            </div>
          ) : (
            checkpoints.map((chk) => {
              const isSelected = selected?.refName === chk.refName;
              const confirming = confirmRestoreRef === chk.refName;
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
                      比对差异
                    </button>
                    {confirming ? (
                      <>
                        <button
                          type="button"
                          onClick={() => void handleRestore(chk)}
                          disabled={restoringRef === chk.refName}
                          className="rw-btn rw-btn-danger text-footnote py-1 px-2.5"
                        >
                          确认覆盖工作区
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmRestoreRef(null)}
                          className="rw-btn rw-btn-ghost text-footnote py-1 px-2"
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmRestoreRef(chk.refName)}
                        disabled={restoringRef === chk.refName}
                        className="rw-btn rw-btn-teal text-footnote py-1 px-2"
                      >
                        <RotateCcw className="w-3 h-3" />
                        {restoringRef === chk.refName ? "恢复中..." : "无损恢复"}
                      </button>
                    )}

                    {confirmDeleteRef === chk.refName ? (
                      <div className="flex items-center gap-1 ml-auto">
                        <button
                          type="button"
                          disabled={deletingRef === chk.refName}
                          onClick={() => void handleDelete(chk)}
                          className="rw-btn rw-btn-danger text-caption py-0.5 px-2"
                        >
                          确认删除
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteRef(null)}
                          className="rw-btn rw-btn-ghost text-caption py-0.5 px-1.5"
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={deletingRef === chk.refName}
                        onClick={() => setConfirmDeleteRef(chk.refName)}
                        className="rw-btn rw-btn-ghost p-1 ml-auto hover:text-[var(--status-err)]"
                        title="删除此安全快照"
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
                <span className="font-mono-code text-[var(--text-secondary)] truncate">
                  Diff vs {selected.label}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setSelected(null);
                    setDiffText(null);
                  }}
                  className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  关闭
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
                        : "text-[var(--text-secondary)]";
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
