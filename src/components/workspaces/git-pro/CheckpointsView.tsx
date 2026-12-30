import { useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Clock,
  FileDiff,
  GitBranch,
  History,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  Undo2,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { ReflogEntry, ShadowCheckpointDto } from "@/types/riffwave";

interface CheckpointsViewProps {
  checkpoints: ShadowCheckpointDto[];
  reflogEntries: ReflogEntry[];
  loadingReflog: boolean;
  onReloadReflog: () => Promise<void>;
  onResetToRef: (target: string, mode: "soft" | "mixed" | "hard") => Promise<void>;
  onCheckoutDetached: (target: string) => Promise<void>;
  onCreateCheckpoint: (label?: string) => Promise<void>;
  onLoadCheckpointDiff: (refName: string) => Promise<string>;
  onRestoreCheckpoint: (refName: string) => void;
  onDeleteCheckpoint: (refName: string) => Promise<void>;
  onClearCheckpoints: () => Promise<void>;
}

export function CheckpointsView({
  checkpoints,
  reflogEntries,
  loadingReflog,
  onReloadReflog,
  onResetToRef,
  onCheckoutDetached,
  onCreateCheckpoint,
  onLoadCheckpointDiff,
  onRestoreCheckpoint,
  onDeleteCheckpoint,
  onClearCheckpoints,
}: CheckpointsViewProps) {
  const { tr } = useI18n();
  const [section, setSection] = useState<"checkpoints" | "reflog">("checkpoints");
  const [label, setLabel] = useState("");
  const [creating, setCreating] = useState(false);

  const [expandedRef, setExpandedRef] = useState<string | null>(null);
  const [diffByRef, setDiffByRef] = useState<Record<string, string>>({});
  const [loadingDiffRef, setLoadingDiffRef] = useState<string | null>(null);

  const [confirmDeleteRef, setConfirmDeleteRef] = useState<string | null>(null);
  const [deletingRef, setDeletingRef] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [clearingAll, setClearingAll] = useState(false);
  const [confirmReflogKey, setConfirmReflogKey] = useState<string | null>(null);
  const [busyReflogKey, setBusyReflogKey] = useState<string | null>(null);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creating) return;
    setCreating(true);
    try {
      await onCreateCheckpoint(label.trim() || undefined);
      setLabel("");
    } finally {
      setCreating(false);
    }
  };

  const handleToggleDiff = async (refName: string) => {
    if (expandedRef === refName) {
      setExpandedRef(null);
      return;
    }
    setExpandedRef(refName);
    setLoadingDiffRef(refName);
    try {
      const text = await onLoadCheckpointDiff(refName);
      setDiffByRef((prev) => ({
        ...prev,
        [refName]: text || tr("当前工作区与该安全存档完全一致，无差异。", "Working tree matches this checkpoint with no differences."),
      }));
    } catch (err) {
      setDiffByRef((prev) => ({
        ...prev,
        [refName]: tr(
          `读取差异失败：${err instanceof Error ? err.message : String(err)}`,
          `Failed to load diff: ${err instanceof Error ? err.message : String(err)}`
        ),
      }));
    } finally {
      setLoadingDiffRef(null);
    }
  };

  const handleConfirmDelete = async (refName: string) => {
    setDeletingRef(refName);
    setConfirmDeleteRef(null);
    try {
      await onDeleteCheckpoint(refName);
      if (expandedRef === refName) setExpandedRef(null);
    } finally {
      setDeletingRef(null);
    }
  };

  const handleConfirmClearAll = async () => {
    setClearingAll(true);
    setConfirmClearAll(false);
    try {
      await onClearCheckpoints();
      setExpandedRef(null);
    } finally {
      setClearingAll(false);
    }
  };

  const runReflogReset = async (key: string, oid: string, mode: "soft" | "mixed") => {
    setBusyReflogKey(key);
    setConfirmReflogKey(null);
    try {
      await onResetToRef(oid, mode);
    } finally {
      setBusyReflogKey(null);
    }
  };

  return (
    <div
      className="flex-1 min-h-0 overflow-y-auto rw-scroll p-4"
      style={{ backgroundColor: "var(--bg-canvas)" }}
    >
      <div className="max-w-[920px] mx-auto space-y-4">
        {/* Sub-mode Toggle: Shadow Checkpoints vs Git Reflog Undo Time Machine */}
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div
            className="flex items-center p-0.5 rounded-[var(--radius-sm)] border"
            style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
          >
            <button
              type="button"
              onClick={() => setSection("checkpoints")}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-[var(--radius-xs)] text-footnote cursor-pointer"
              style={
                section === "checkpoints"
                  ? { backgroundColor: "var(--bg-elevated)", color: "var(--text-primary)", fontWeight: 600 }
                  : { color: "var(--text-muted)" }
              }
            >
              <ShieldCheck className="w-3.5 h-3.5 text-[var(--status-ok)]" />
              <span>{tr(`安全存档 (${checkpoints.length})`, `Checkpoints (${checkpoints.length})`)}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setSection("reflog");
                if (reflogEntries.length === 0) void onReloadReflog();
              }}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-[var(--radius-xs)] text-footnote cursor-pointer"
              style={
                section === "reflog"
                  ? { backgroundColor: "var(--bg-elevated)", color: "var(--text-primary)", fontWeight: 600 }
                  : { color: "var(--text-muted)" }
              }
            >
              <Undo2 className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />
              <span>{tr(`Git Reflog 撤销时光机 (${reflogEntries.length})`, `Reflog Time Machine (${reflogEntries.length})`)}</span>
            </button>
          </div>

          {section === "reflog" && (
            <button
              type="button"
              disabled={loadingReflog}
              onClick={() => void onReloadReflog()}
              className="rw-btn py-1 px-2.5 text-footnote"
            >
              <RefreshCw className={`w-3 h-3 ${loadingReflog ? "animate-spin" : ""}`} />
              <span>{tr("刷新 Reflog", "Refresh Reflog")}</span>
            </button>
          )}
        </div>

        {section === "checkpoints" ? (
          <>
            {/* Compact Quick Create Bar */}
            <div
              className="rounded-[var(--radius-md)] border p-4 space-y-3"
              style={{
                backgroundColor: "var(--bg-panel)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-[var(--status-ok)] shrink-0" />
                  <h3 className="text-body font-semibold text-[var(--text-primary)] m-0">
                    {tr("安全存档时间线", "Checkpoint Timeline")}
                  </h3>
                  <span
                    className="rw-badge font-mono-code text-caption"
                    style={{ backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }}
                  >
                    refs/riffwave/checkpoints/*
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-footnote font-mono-code text-[var(--text-muted)] tabular-nums">
                    {tr(
                      `共 ${checkpoints.length} 个快照`,
                      `${checkpoints.length} ${checkpoints.length === 1 ? "snapshot" : "snapshots"}`
                    )}
                  </span>
                  {checkpoints.length > 0 && (
                    confirmClearAll ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={clearingAll}
                          onClick={() => void handleConfirmClearAll()}
                          className="rw-btn rw-btn-danger py-0.5 px-2 text-caption"
                        >
                          {clearingAll ? tr("清空中...", "Clearing...") : tr("确认清空全部", "Confirm Clear All")}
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
                        className="rw-btn py-0.5 px-2 text-caption hover:text-[var(--status-err)]"
                        title={tr("删除全部后台安全快照并释放 Git 引用", "Delete all shadow checkpoints and release Git refs")}
                      >
                        <Trash2 className="w-3 h-3" />
                        <span>{tr("清空全部", "Clear All")}</span>
                      </button>
                    )
                  )}
                </div>
              </div>

              <p className="text-footnote text-[var(--text-muted)] m-0 leading-relaxed">
                {tr(
                  "复用 Git 对象库内容去重，未改动文件几乎不占空间；可随时删除单条或清空全部快照，不改动 HEAD 与正式提交记录。",
                  "Deduplicates unchanged files via Git object storage with minimal overhead. Delete individual snapshots or clear all anytime without altering HEAD or commit history."
                )}
              </p>

              <form onSubmit={(e) => void handleCreate(e)} className="flex items-center gap-2">
                <input
                  type="text"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder={tr("输入存档备注（如：重构路由前快照）...", "Checkpoint label (e.g. before router refactor)...")}
                  className="rw-input flex-1 text-footnote"
                  aria-label={tr("安全存档备注", "Checkpoint label")}
                />
                <button type="submit" disabled={creating} className="rw-btn rw-btn-primary">
                  <Plus className="w-3.5 h-3.5" />
                  <span>{creating ? tr("创建中...", "Creating...") : tr("创建安全存档", "Create Checkpoint")}</span>
                </button>
              </form>
            </div>

            {checkpoints.length === 0 ? (
              <div
                className="rounded-[var(--radius-md)] border p-10 text-center space-y-2"
                style={{
                  backgroundColor: "var(--bg-panel)",
                  borderColor: "var(--border-subtle)",
                }}
              >
                <History className="w-6 h-6 mx-auto text-[var(--text-muted)]" />
                <div className="text-body-sm font-medium text-[var(--text-secondary)]">
                  {tr("暂无安全存档记录", "No checkpoints yet")}
                </div>
                <div className="text-footnote text-[var(--text-muted)]">
                  {tr(
                    "点击上方「创建安全存档」，即可将当前工作区无污染备份至独立 Shadow Refs。",
                    "Click \"Create Checkpoint\" above to snapshot your working tree cleanly into isolated shadow refs."
                  )}
                </div>
              </div>
            ) : (
              <div className="relative pl-5 space-y-2.5">
                <div
                  className="absolute left-[7px] top-3 bottom-3 w-px"
                  style={{ backgroundColor: "var(--border-default)" }}
                  aria-hidden="true"
                />

                {checkpoints.map((chk, idx) => {
                  const isExpanded = expandedRef === chk.refName;
                  const isLoadingDiff = loadingDiffRef === chk.refName;
                  const diffText = diffByRef[chk.refName];

                  return (
                    <div key={chk.refName} className="relative">
                      <span
                        className="absolute -left-5 top-4 w-[15px] h-[15px] rounded-full border-2 flex items-center justify-center"
                        style={{
                          backgroundColor: idx === 0 ? "var(--status-ok)" : "var(--bg-canvas)",
                          borderColor: idx === 0 ? "var(--status-ok)" : "var(--border-strong)",
                        }}
                        aria-hidden="true"
                      />

                      <div
                        className="rounded-[var(--radius-md)] border overflow-hidden transition-colors"
                        style={{
                          backgroundColor: isExpanded ? "var(--bg-selected)" : "var(--bg-panel)",
                          borderColor: isExpanded ? "var(--border-default)" : "var(--border-subtle)",
                        }}
                      >
                        <div className="px-3.5 py-3 flex items-start justify-between gap-3 flex-wrap">
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-body-sm font-semibold text-[var(--text-primary)] truncate">
                                {chk.label}
                              </span>
                              <span
                                className="rw-badge font-mono-code text-micro"
                                style={{
                                  backgroundColor: "var(--bg-inset)",
                                  color: "var(--text-secondary)",
                                }}
                              >
                                <GitBranch className="w-2.5 h-2.5 text-[var(--accent-primary)]" />
                                {chk.branch}
                              </span>
                              <span
                                className="rw-badge font-mono-code text-micro tabular-nums"
                                style={{
                                  backgroundColor: "var(--bg-inset)",
                                  color: "var(--accent-cyan)",
                                }}
                              >
                                tree {chk.treeOid.slice(0, 7)}
                              </span>
                            </div>

                            <div className="flex items-center gap-2.5 text-footnote text-[var(--text-muted)] flex-wrap">
                              <span className="inline-flex items-center gap-1 font-mono-code tabular-nums">
                                <Clock className="w-3 h-3" />
                                {chk.createdAt} ({chk.relativeTime})
                              </span>
                              <span className="text-[var(--text-secondary)]">{chk.summary}</span>
                            </div>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => void handleToggleDiff(chk.refName)}
                              className="rw-btn py-1 px-2 text-footnote"
                              aria-expanded={isExpanded}
                            >
                              {isExpanded ? (
                                <ChevronDown className="w-3.5 h-3.5" />
                              ) : (
                                <ChevronRight className="w-3.5 h-3.5" />
                              )}
                              <FileDiff className="w-3 h-3" />
                              <span>{tr("差异预览", "Preview Diff")}</span>
                            </button>

                            <button type="button" onClick={() => onRestoreCheckpoint(chk.refName)}
                              className="rw-btn rw-btn-teal py-1 px-2.5 text-footnote">
                              <RotateCcw className="w-3 h-3" />{tr("审阅与恢复", "Review & Restore")}
                            </button>

                            {confirmDeleteRef === chk.refName ? (
                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  disabled={deletingRef === chk.refName}
                                  onClick={() => void handleConfirmDelete(chk.refName)}
                                  className="rw-btn rw-btn-danger py-1 px-2 text-caption"
                                >
                                  {tr("确认删除", "Delete")}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteRef(null)}
                                  className="rw-btn rw-btn-ghost py-1 px-1.5 text-caption"
                                >
                                  {tr("取消", "Cancel")}
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                disabled={deletingRef === chk.refName}
                                onClick={() => setConfirmDeleteRef(chk.refName)}
                                className="rw-btn rw-btn-ghost p-1.5 hover:text-[var(--status-err)]"
                                title={tr("删除此安全快照", "Delete checkpoint")}
                                aria-label={tr("删除此安全快照", "Delete checkpoint")}
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </div>

                        {isExpanded && (
                          <div
                            className="border-t"
                            style={{
                              borderColor: "var(--code-border)",
                              backgroundColor: "var(--code-bg)",
                            }}
                          >
                            {isLoadingDiff ? (
                              <div
                                className="px-3.5 py-4 text-footnote"
                                style={{ color: "var(--syn-comment)" }}
                              >
                                {tr("正在比对当前工作区与该存档的差异...", "Comparing working tree against checkpoint...")}
                              </div>
                            ) : (
                              <pre
                                className="p-3 m-0 max-h-[280px] overflow-auto rw-scroll font-mono-code text-footnote leading-[1.6] selectable"
                                style={{ color: "var(--code-text)" }}
                              >
                                {(diffText ?? "").split("\n").map((line, li) => {
                                  const isAdd = line.startsWith("+") && !line.startsWith("+++");
                                  const isDel = line.startsWith("-") && !line.startsWith("---");
                                  const isHunk = line.startsWith("@@");
                                  const isHeader = line.startsWith("--- ") || line.startsWith("+++ ");
                                  return (
                                    <div
                                      key={li}
                                      className="px-1.5"
                                      style={{
                                        backgroundColor: isAdd
                                          ? "var(--diff-add-bg)"
                                          : isDel
                                            ? "var(--diff-del-bg)"
                                            : "transparent",
                                        color: isAdd
                                          ? "var(--status-ok)"
                                          : isDel
                                            ? "var(--status-err)"
                                            : isHunk
                                              ? "var(--syn-fn)"
                                              : isHeader
                                                ? "var(--syn-comment)"
                                                : "var(--code-text)",
                                      }}
                                    >
                                      {line || " "}
                                    </div>
                                  );
                                })}
                              </pre>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        ) : (
          /* GIT REFLOG TIME MACHINE */
          <div
            className="rounded-[var(--radius-md)] border overflow-hidden"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div
              className="px-4 py-3 border-b space-y-1"
              style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-elevated)" }}
            >
              <div className="flex items-center gap-2">
                <Undo2 className="w-4 h-4 text-[var(--accent-cyan)]" />
                <h3 className="text-body-sm font-semibold text-[var(--text-primary)] m-0">
                  {tr("Git Reflog 撤销时光机", "Git Reflog Time Machine")}
                </h3>
              </div>
              <p className="text-footnote text-[var(--text-muted)] m-0">
                {tr(
                  "记录每一次 HEAD 移动（commit / rebase / reset / checkout / amend）。即使误操作变基或硬重置，也能一键回退至任意历史状态。",
                  "Tracks every HEAD movement (commit, rebase, reset, checkout, amend). Recover from accidental rebases or hard resets in one click."
                )}
              </p>
            </div>

            {loadingReflog ? (
              <div className="py-12 text-center text-footnote text-[var(--text-muted)]">
                {tr("正在读取 Git Reflog...", "Loading Git reflog...")}
              </div>
            ) : reflogEntries.length === 0 ? (
              <div className="py-12 text-center text-footnote text-[var(--text-muted)]">
                {tr("暂无 Reflog 记录。", "No reflog entries found.")}
              </div>
            ) : (
              <div className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
                {reflogEntries.map((entry) => {
                  const key = `${entry.selector}-${entry.oid}`;
                  const confirming = confirmReflogKey === key;
                  const busy = busyReflogKey === key;
                  return (
                    <div
                      key={key}
                      className="px-4 py-2.5 flex items-center justify-between gap-3 flex-wrap hover:bg-[var(--bg-hover)] transition-colors"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span
                            className="rw-badge font-mono-code text-caption shrink-0"
                            style={{ backgroundColor: "var(--bg-inset)", color: "var(--accent-primary)" }}
                          >
                            {entry.selector}
                          </span>
                          <span className="font-mono-code text-caption text-[var(--accent-cyan)] tabular-nums shrink-0">
                            {entry.shortOid}
                          </span>
                          <span
                            className="rw-badge font-mono-code text-micro shrink-0"
                            style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-secondary)" }}
                          >
                            {entry.action}
                          </span>
                          <span className="text-footnote text-[var(--text-primary)] truncate">
                            {entry.message}
                          </span>
                        </div>
                        <div className="text-caption text-[var(--text-muted)] font-mono-code tabular-nums">
                          {entry.timestamp} · {entry.relativeTime}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {confirming ? (
                          <>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void runReflogReset(key, entry.oid, "soft")}
                              className="rw-btn rw-btn-teal py-1 px-2 text-caption"
                              title={tr("仅移动 HEAD，保留暂存区和工作区", "Move HEAD only; keep staged index and working tree")}
                            >
                              Reset Soft
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void runReflogReset(key, entry.oid, "mixed")}
                              className="rw-btn rw-btn-primary py-1 px-2 text-caption"
                              title={tr("移动 HEAD 并重置暂存区，保留工作区代码", "Move HEAD and reset staged index; keep working tree")}
                            >
                              Reset Mixed
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmReflogKey(null)}
                              className="rw-btn rw-btn-ghost py-1 px-1.5 text-caption"
                            >
                              {tr("取消", "Cancel")}
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => setConfirmReflogKey(key)}
                              className="rw-btn py-1 px-2 text-caption"
                            >
                              <RotateCcw className="w-3 h-3" />
                              <span>{tr("回退到此", "Reset Here")}</span>
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void onCheckoutDetached(entry.oid)}
                              className="rw-btn rw-btn-ghost py-1 px-2 text-caption"
                              title={tr("以游离 HEAD 检出查看该节点", "Checkout as detached HEAD to inspect")}
                            >
                              {tr("检出查看", "Checkout")}
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
