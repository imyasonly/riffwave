import { useState } from "react";
import { FileDiff, History, Plus, RotateCcw, ShieldCheck, X } from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { riffwaveApi } from "@/lib/riffwave-api";
import type { ShadowCheckpointDto } from "@/types/riffwave";

export function CheckpointDrawer() {
  const {
    workspacePath,
    checkpoints,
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
    try {
      const msg = await riffwaveApi.gitRestoreCheckpoint(workspacePath, chk.refName);
      await refreshGitStatus();
      notify("success", "时光机已无损恢复", msg);
    } catch (err) {
      notify("error", "恢复存档失败", String(err));
    } finally {
      setRestoringRef(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/50 backdrop-blur-[2px]">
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
        {/* Header */}
        <div
          className="h-12 px-4 flex items-center justify-between border-b shrink-0"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-2">
            <History className="w-4 h-4 text-[var(--accent-teal)]" />
            <h2 className="text-[13.5px] font-semibold">Shadow Checkpoints 时光机</h2>
            <span
              className="rw-badge font-mono-code"
              style={{ backgroundColor: "var(--accent-teal-soft)", color: "var(--accent-teal)" }}
            >
              refs/riffwave/*
            </span>
          </div>
          <button
            type="button"
            onClick={() => setCheckpointDrawerOpen(false)}
            className="rw-btn rw-btn-ghost p-1"
            aria-label="关闭时光机抽屉"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Create New Snapshot */}
        <div
          className="p-3.5 border-b space-y-2 shrink-0"
          style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-inset)" }}
        >
          <p className="text-[11.5px] text-[var(--text-muted)]">
            通过独立临时索引捕获整个工作区快照，绝不污染 Git HEAD、提交历史或暂存区。
          </p>
          <div className="flex gap-2">
            <input
              type="text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleCreate();
              }}
              placeholder="输入存档说明（如：AI 重构路由前）..."
              className="rw-input flex-1"
            />
            <button
              type="button"
              onClick={handleCreate}
              disabled={creating}
              className="rw-btn rw-btn-teal"
            >
              <Plus className="w-3.5 h-3.5" />
              {creating ? "创建中..." : "立即存档"}
            </button>
          </div>
        </div>

        {/* Snapshot List */}
        <div className="flex-1 overflow-y-auto p-3.5 space-y-2.5">
          {checkpoints.length === 0 ? (
            <div className="text-center py-10 text-[var(--text-muted)] text-[12px]">
              暂无安全存档，点击上方「立即存档」创建首个工作区快照。
            </div>
          ) : (
            checkpoints.map((chk) => {
              const isSelected = selected?.refName === chk.refName;
              return (
                <div
                  key={chk.refName}
                  className="rounded-lg border p-3 transition-colors"
                  style={{
                    backgroundColor: isSelected ? "var(--bg-elevated)" : "var(--bg-inset)",
                    borderColor: isSelected ? "var(--accent-teal)" : "var(--border-subtle)",
                  }}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <ShieldCheck className="w-3.5 h-3.5 text-[var(--accent-teal)] shrink-0" />
                        <span className="font-medium text-[12.5px] text-[var(--text-primary)] truncate">
                          {chk.label}
                        </span>
                      </div>
                      <div className="mt-1 flex items-center gap-2 text-[11px] font-mono-code text-[var(--text-muted)]">
                        <span>{chk.branch}</span>
                        <span>·</span>
                        <span>{chk.relativeTime}</span>
                        <span>·</span>
                        <span>tree {chk.treeOid.slice(0, 7)}</span>
                      </div>
                    </div>
                  </div>
                  <p className="mt-1.5 text-[11.5px] text-[var(--text-secondary)]">{chk.summary}</p>
                  <div className="mt-2.5 flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleInspectDiff(chk)}
                      className="rw-btn text-[11px] py-1 px-2"
                    >
                      <FileDiff className="w-3 h-3" />
                      比对工作区差异
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleRestore(chk)}
                      disabled={restoringRef === chk.refName}
                      className="rw-btn rw-btn-teal text-[11px] py-1 px-2"
                    >
                      <RotateCcw className="w-3 h-3" />
                      {restoringRef === chk.refName ? "恢复中..." : "一键无损恢复"}
                    </button>
                  </div>
                </div>
              );
            })
          )}

          {/* Diff Inspector Box */}
          {selected && diffText !== null && (
            <div
              className="rounded-lg border overflow-hidden mt-3"
              style={{ borderColor: "var(--border-default)", backgroundColor: "var(--bg-canvas)" }}
            >
              <div
                className="px-3 py-1.5 border-b flex items-center justify-between text-[11px]"
                style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-elevated)" }}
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
              <pre className="p-2.5 text-[11px] font-mono-code overflow-x-auto max-h-[220px] leading-relaxed">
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
