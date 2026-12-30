import { GitFileList } from "./GitFileList";
import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  GitBranch,
  GripVertical,
  ListOrdered,
  Play,
  RefreshCw,
  ShieldCheck,
  Wand2,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  CommitFileChange,
  GitFileDiff,
  GitRepoStatus,
  RebaseAction,
  RebaseTodoItem,
} from "@/types/riffwave";
import { DiffViewerCanvas } from "./DiffViewerCanvas";
import { statusBadgeStyle } from "./types";

interface InteractiveRebaseViewProps {
  workspacePath: string;
  gitStatus: GitRepoStatus;
  ontoRef: string;
  onOntoRefChange: (ref: string) => void;
  items: RebaseTodoItem[];
  onItemsChange: (items: RebaseTodoItem[]) => void;
  loading: boolean;
  onReloadPlan: (targetRef?: string) => Promise<void>;
  onExecuteRebase: () => Promise<void>;
}

const ACTION_OPTIONS: Array<{
  id: RebaseAction;
  label: string;
  desc: string;
  descEn: string;
  bg: string;
  fg: string;
}> = [
  { id: "pick", label: "pick", desc: "保留提交", descEn: "Keep commit", bg: "var(--bg-selected)", fg: "var(--text-primary)" },
  { id: "reword", label: "reword", desc: "改写提交说明", descEn: "Edit commit message", bg: "var(--accent-cyan-soft)", fg: "var(--accent-cyan)" },
  { id: "squash", label: "squash", desc: "合并至上一条并编辑说明", descEn: "Meld into previous & edit message", bg: "var(--accent-violet-soft)", fg: "var(--accent-violet)" },
  { id: "fixup", label: "fixup", desc: "静默合入上一条提交", descEn: "Meld into previous (discard message)", bg: "var(--status-warn-soft)", fg: "var(--status-warn)" },
  { id: "drop", label: "drop", desc: "丢弃此提交", descEn: "Drop commit", bg: "var(--status-err-soft)", fg: "var(--status-err)" },
];

export function InteractiveRebaseView({
  workspacePath,
  gitStatus,
  ontoRef,
  onOntoRefChange,
  items,
  onItemsChange,
  loading,
  onReloadPlan,
  onExecuteRebase,
}: InteractiveRebaseViewProps) {
  const { tr } = useI18n();
  const [confirmExecute, setConfirmExecute] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);

  // Inline commit files & diff preview inside rebase planner
  const [previewOid, setPreviewOid] = useState<string | null>(null);
  const [previewFiles, setPreviewFiles] = useState<CommitFileChange[]>([]);
  const [previewSelectedFile, setPreviewSelectedFile] = useState<string>("");
  const [previewDiff, setPreviewDiff] = useState<GitFileDiff | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);

  useEffect(() => {
    setPreviewOid(null);
    setPreviewFiles([]);
    setPreviewSelectedFile("");
    setPreviewDiff(null);
    setConfirmExecute(false);
  }, [workspacePath]);

  useEffect(() => {
    if (!previewOid || !workspacePath) {
      setPreviewFiles([]);
      setPreviewSelectedFile("");
      setPreviewDiff(null);
      return;
    }
    let cancelled = false;
    setLoadingPreview(true);
    riffwaveApi
      .gitCommitFiles(workspacePath, previewOid)
      .then((files) => {
        if (cancelled) return;
        setPreviewFiles(files);
        setPreviewSelectedFile(files[0]?.path ?? "");
      })
      .catch(() => {
        if (!cancelled) setPreviewFiles([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingPreview(false);
      });
    return () => {
      cancelled = true;
    };
  }, [previewOid, workspacePath]);

  useEffect(() => {
    if (!previewOid || !previewSelectedFile || !workspacePath) {
      setPreviewDiff(null);
      return;
    }
    let cancelled = false;
    riffwaveApi
      .gitCommitFileDiff(workspacePath, previewOid, previewSelectedFile)
      .then((d) => {
        if (!cancelled) setPreviewDiff(d);
      })
      .catch(() => {
        if (!cancelled) setPreviewDiff(null);
      });
    return () => {
      cancelled = true;
    };
  }, [previewOid, previewSelectedFile, workspacePath]);

  const suggestedRefs = useMemo(() => {
    const candidates: string[] = [];
    const localOthers = gitStatus.branches
      .filter((b) => !b.isRemote && b.name !== gitStatus.branch)
      .map((b) => b.name);
    for (const b of localOthers.slice(0, 4)) {
      candidates.push(b);
    }
    if (gitStatus.upstream && !candidates.includes(gitStatus.upstream)) {
      candidates.push(gitStatus.upstream);
    }
    if (!candidates.includes("HEAD~5")) candidates.push("HEAD~5");
    if (!candidates.includes("HEAD~10")) candidates.push("HEAD~10");
    return candidates;
  }, [gitStatus.branch, gitStatus.branches, gitStatus.upstream]);

  const stats = useMemo(() => {
    const counts: Record<RebaseAction, number> = {
      pick: 0,
      reword: 0,
      squash: 0,
      fixup: 0,
      drop: 0,
    };
    for (const item of items) {
      counts[item.action] = (counts[item.action] ?? 0) + 1;
    }
    return counts;
  }, [items]);

  const hasAutosquashCandidates = useMemo(
    () =>
      items.some(
        (it) => it.subject.startsWith("fixup! ") || it.subject.startsWith("squash! ")
      ),
    [items]
  );

  const firstActiveIdx = items.findIndex((it) => it.action !== "drop");
  const invalidLeadSquash =
    firstActiveIdx >= 0 &&
    (items[firstActiveIdx].action === "squash" || items[firstActiveIdx].action === "fixup");

  const hasDirtyWorktree = gitStatus.files.length > 0;

  const moveItem = (fromIdx: number, toIdx: number) => {
    if (fromIdx === toIdx || toIdx < 0 || toIdx >= items.length) return;
    const copy = [...items];
    const [removed] = copy.splice(fromIdx, 1);
    copy.splice(toIdx, 0, removed);
    onItemsChange(copy);
    setConfirmExecute(false);
  };

  /** Groups `fixup! <target>` and `squash! <target>` commits immediately below their target commit. */
  const handleAutosquash = () => {
    const baseItems: RebaseTodoItem[] = [];
    const autoItems: Array<{ targetSubject: string; item: RebaseTodoItem }> = [];

    for (const it of items) {
      if (it.subject.startsWith("fixup! ")) {
        autoItems.push({
          targetSubject: it.subject.slice("fixup! ".length).trim(),
          item: { ...it, action: "fixup" },
        });
      } else if (it.subject.startsWith("squash! ")) {
        autoItems.push({
          targetSubject: it.subject.slice("squash! ".length).trim(),
          item: { ...it, action: "squash" },
        });
      } else {
        baseItems.push(it);
      }
    }

    const result: RebaseTodoItem[] = [...baseItems];
    for (const auto of autoItems) {
      const targetIdx = result.findIndex(
        (r) => r.subject === auto.targetSubject || r.subject.startsWith(auto.targetSubject)
      );
      if (targetIdx >= 0) {
        let insertAt = targetIdx + 1;
        while (
          insertAt < result.length &&
          (result[insertAt].action === "fixup" || result[insertAt].action === "squash")
        ) {
          insertAt += 1;
        }
        result.splice(insertAt, 0, auto.item);
      } else {
        result.push(auto.item);
      }
    }

    onItemsChange(result);
    setConfirmExecute(false);
  };

  const updateAction = (idx: number, action: RebaseAction) => {
    onItemsChange(
      items.map((it, i) =>
        i === idx
          ? {
              ...it,
              action,
              newMessage: action === "reword" ? (it.newMessage ?? it.subject) : it.newMessage,
            }
          : it
      )
    );
    setConfirmExecute(false);
  };

  const updateReword = (idx: number, newMessage: string) => {
    onItemsChange(items.map((it, i) => (i === idx ? { ...it, newMessage } : it)));
  };

  const handleRunConfirmed = async () => {
    setExecuting(true);
    setConfirmExecute(false);
    try {
      await onExecuteRebase();
    } finally {
      setExecuting(false);
    }
  };

  return (
    <div
      className="flex-1 min-h-0 overflow-y-auto rw-scroll p-4"
      style={{ backgroundColor: "var(--bg-canvas)" }}
    >
      <div className="max-w-[960px] mx-auto space-y-4">
        {/* Top Control Card */}
        <div
          className="rounded-[var(--radius-md)] border p-4 space-y-3.5"
          style={{
            backgroundColor: "var(--bg-panel)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <div className="flex items-start justify-between gap-4 flex-wrap">
            <div className="space-y-1 min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <ListOrdered className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
                <h3 className="text-body font-semibold text-[var(--text-primary)] m-0">
                  {tr("交互式 Rebase 编排器", "Interactive Rebase Planner")}
                </h3>
                <span
                  className="rw-badge text-caption"
                  style={{ backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }}
                >
                  <ShieldCheck className="w-3 h-3" />
                  {tr("执行前自动创建安全存档", "Auto-checkpoint before rebase")}
                </span>
              </div>
              <p className="text-footnote text-[var(--text-muted)] m-0">
                {tr(
                  "支持拖拽重排提交顺序、点击展开预览每次提交的变更 Diff、以及一键 Autosquash 归并 ",
                  "Drag to reorder commits, click any row to preview its diff, or autosquash "
                )}
                <code className="font-mono-code">fixup!</code> / <code className="font-mono-code">squash!</code>
                {tr(" 提交。", " commits in one click.")}
              </p>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {hasAutosquashCandidates && (
                <button
                  type="button"
                  onClick={handleAutosquash}
                  className="rw-btn rw-btn-teal"
                  title={tr(
                    "自动将 fixup!/squash! 提交归位到目标提交下方",
                    "Move fixup!/squash! commits directly after their target commits"
                  )}
                >
                  <Wand2 className="w-3.5 h-3.5" />
                  <span>Autosquash</span>
                </button>
              )}

              {confirmExecute ? (
                <div
                  className="flex items-center gap-1.5 px-2.5 py-1 rounded-[var(--radius-sm)] border"
                  style={{
                    backgroundColor: "var(--status-warn-soft)",
                    borderColor: "var(--status-warn)",
                  }}
                >
                  <span className="text-footnote font-medium text-[var(--status-warn)]">
                    {tr(`确认重写 ${items.length} 条提交？`, `Rewrite ${items.length} commits?`)}
                  </span>
                  <button
                    type="button"
                    disabled={executing}
                    onClick={() => void handleRunConfirmed()}
                    className="rw-btn rw-btn-primary py-0.5 px-2.5 text-footnote"
                  >
                    {executing ? tr("变基中...", "Rebasing...") : tr("确认执行", "Confirm Rebase")}
                  </button>
                  <button
                    type="button"
                    disabled={executing}
                    onClick={() => setConfirmExecute(false)}
                    className="rw-btn rw-btn-ghost py-0.5 px-2 text-footnote"
                  >
                    {tr("取消", "Cancel")}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={items.length === 0 || invalidLeadSquash || executing}
                  onClick={() => setConfirmExecute(true)}
                  className="rw-btn rw-btn-primary"
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>{tr("执行交互式 Rebase", "Start Interactive Rebase")}</span>
                </button>
              )}
            </div>
          </div>

          <div
            className="pt-3 border-t flex items-center justify-between gap-3 flex-wrap"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setConfirmExecute(false);
                void onReloadPlan(ontoRef);
              }}
              className="flex items-center gap-2 flex-wrap"
            >
              <span className="text-footnote text-[var(--text-secondary)] flex items-center gap-1.5 shrink-0">
                <GitBranch className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                {tr("目标基线 Ref", "Onto Ref")}
              </span>
              <input
                type="text"
                value={ontoRef}
                onChange={(e) => {
                  onOntoRefChange(e.target.value);
                  setConfirmExecute(false);
                }}
                placeholder={tr("main 或 HEAD~5", "main or HEAD~5")}
                className="rw-input w-44 py-1 font-mono-code text-footnote"
              />
              <button type="submit" disabled={loading} className="rw-btn py-1 px-2.5 text-footnote">
                <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
                {tr("加载提交计划", "Load Plan")}
              </button>
            </form>

            <div className="flex items-center gap-1 flex-wrap">
              <span className="text-caption text-[var(--text-muted)] mr-0.5">
                {tr("快捷选择：", "Quick pick:")}
              </span>
              {suggestedRefs.map((ref) => {
                const active = ontoRef === ref;
                return (
                  <button
                    key={ref}
                    type="button"
                    onClick={() => {
                      onOntoRefChange(ref);
                      setConfirmExecute(false);
                      void onReloadPlan(ref);
                    }}
                    className="px-2 py-0.5 rounded-[var(--radius-xs)] border font-mono-code text-caption transition-colors cursor-pointer hover:bg-[var(--bg-hover)]"
                    style={{
                      backgroundColor: active ? "var(--bg-selected)" : "var(--bg-inset)",
                      borderColor: active ? "var(--border-strong)" : "var(--border-subtle)",
                      color: active ? "var(--text-primary)" : "var(--text-secondary)",
                    }}
                  >
                    {ref}
                  </button>
                );
              })}
            </div>
          </div>

          {(hasDirtyWorktree || invalidLeadSquash) && (
            <div className="space-y-1.5">
              {hasDirtyWorktree && (
                <div
                  className="px-3 py-2 rounded-[var(--radius-sm)] border flex items-center gap-2 text-footnote"
                  style={{
                    backgroundColor: "var(--status-warn-soft)",
                    borderColor: "var(--border-default)",
                    color: "var(--status-warn)",
                  }}
                >
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    {tr(
                      `当前工作区存在 ${gitStatus.files.length} 个未提交变更；建议先提交或贮藏工作区再执行 Rebase。`,
                      `Working tree has ${gitStatus.files.length} uncommitted ${gitStatus.files.length === 1 ? "change" : "changes"}; commit or stash before rebasing.`
                    )}
                  </span>
                </div>
              )}
              {invalidLeadSquash && (
                <div
                  className="px-3 py-2 rounded-[var(--radius-sm)] border flex items-center gap-2 text-footnote"
                  style={{
                    backgroundColor: "var(--status-err-soft)",
                    borderColor: "var(--border-default)",
                    color: "var(--status-err)",
                  }}
                >
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    {tr(
                      `首条有效提交（#${firstActiveIdx + 1}）无法设为 squash 或 fixup，请先调整顺序或设为 pick / reword。`,
                      `First active commit (#${firstActiveIdx + 1}) cannot be squash or fixup; reorder it or set to pick / reword.`
                    )}
                  </span>
                </div>
              )}
            </div>
          )}
        </div>

        {items.length > 0 && (
          <div className="flex items-center justify-between gap-2 px-1 text-footnote text-[var(--text-muted)]">
            <span>
              {tr(
                "按时间从早到晚依次重放（可拖拽左侧手柄重排，点击提交行可预览 Diff）",
                "Commits replay oldest-to-newest (drag handle to reorder, click row to preview diff)"
              )}
            </span>
            <div className="flex items-center gap-2 font-mono-code tabular-nums">
              {ACTION_OPTIONS.filter((opt) => stats[opt.id] > 0).map((opt) => (
                <span
                  key={opt.id}
                  className="rw-badge text-caption"
                  style={{ backgroundColor: opt.bg, color: opt.fg }}
                >
                  {opt.label} {stats[opt.id]}
                </span>
              ))}
            </div>
          </div>
        )}

        {loading ? (
          <div className="py-12 text-center text-body-sm text-[var(--text-muted)]">
            {tr(`正在计算相对 ${ontoRef} 的提交队列...`, `Computing commit plan onto ${ontoRef}...`)}
          </div>
        ) : items.length === 0 ? (
          <div
            className="rounded-[var(--radius-md)] border p-10 text-center space-y-2"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div className="text-body-sm font-medium text-[var(--text-primary)]">
              {tr("当前基线 ", "No commits to rebase onto ")}
              <code className="font-mono-code text-[var(--accent-cyan)]">{ontoRef || tr("(空)", "(empty)")}</code>
              {tr(" 下没有可编排提交", "")}
            </div>
            <div className="text-footnote text-[var(--text-muted)]">
              {tr("可以点击上方快捷基线（如 ", "Pick a quick ref above (such as ")}
              <code className="font-mono-code">HEAD~5</code>
              {tr("）或从提交图谱右键任意提交发起交互式 Rebase。", ") or right-click a commit in the graph to start an interactive rebase.")}
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            {items.map((item, idx) => {
              const isDrop = item.action === "drop";
              const isSquashOrFixup = item.action === "squash" || item.action === "fixup";
              const isPreviewOpen = previewOid === item.oid;
              const isDragTarget = dragOverIdx === idx && dragIdx !== null && dragIdx !== idx;

              return (
                <div
                  key={`${item.oid}-${idx}`}
                  draggable
                  onDragStart={() => setDragIdx(idx)}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragOverIdx(idx);
                  }}
                  onDragLeave={() => {
                    if (dragOverIdx === idx) setDragOverIdx(null);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (dragIdx !== null) moveItem(dragIdx, idx);
                    setDragIdx(null);
                    setDragOverIdx(null);
                  }}
                  onDragEnd={() => {
                    setDragIdx(null);
                    setDragOverIdx(null);
                  }}
                  className="rounded-[var(--radius-md)] border transition-colors overflow-hidden"
                  style={{
                    backgroundColor: isDrop ? "var(--bg-inset)" : "var(--bg-panel)",
                    borderColor: isDragTarget
                      ? "var(--accent-primary)"
                      : isDrop
                        ? "var(--border-subtle)"
                        : "var(--border-default)",
                    opacity: isDrop ? 0.68 : 1,
                  }}
                >
                  <div className="p-3 flex items-center gap-2.5 flex-wrap sm:flex-nowrap">
                    {/* Drag Grip + Order Controls */}
                    <div className="flex items-center gap-1 shrink-0">
                      <span
                        className="cursor-grab active:cursor-grabbing text-[var(--text-muted)] hover:text-[var(--text-secondary)] p-0.5"
                        title={tr("拖拽调整提交顺序", "Drag to reorder commit")}
                      >
                        <GripVertical className="w-3.5 h-3.5" />
                      </span>
                      <span className="w-5 text-right font-mono-code text-caption text-[var(--text-muted)] tabular-nums">
                        #{idx + 1}
                      </span>
                      <div className="flex flex-col gap-0.5">
                        <button
                          type="button"
                          onClick={() => moveItem(idx, idx - 1)}
                          disabled={idx === 0}
                          className="rw-btn rw-btn-ghost p-0.5"
                          title={tr("上移（更早应用）", "Move up (apply earlier)")}
                        >
                          <ArrowUp className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => moveItem(idx, idx + 1)}
                          disabled={idx === items.length - 1}
                          className="rw-btn rw-btn-ghost p-0.5"
                          title={tr("下移（更晚应用）", "Move down (apply later)")}
                        >
                          <ArrowDown className="w-3 h-3" />
                        </button>
                      </div>
                    </div>

                    {/* Action Pill Selector */}
                    <div
                      className="flex items-center p-0.5 rounded-[var(--radius-sm)] border shrink-0"
                      style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
                      role="radiogroup"
                    >
                      {ACTION_OPTIONS.map((opt) => {
                        const active = item.action === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            onClick={() => updateAction(idx, opt.id)}
                            className="px-2 py-1 rounded-[var(--radius-xs)] font-mono-code text-caption transition-colors cursor-pointer"
                            style={
                              active
                                ? { backgroundColor: opt.bg, color: opt.fg, fontWeight: 600 }
                                : { backgroundColor: "transparent", color: "var(--text-muted)" }
                            }
                            title={tr(opt.desc, opt.descEn)}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>

                    {/* Clickable Commit Info to expand inline Diff preview */}
                    <button
                      type="button"
                      onClick={() => setPreviewOid((cur) => (cur === item.oid ? null : item.oid))}
                      className="flex-1 min-w-0 flex items-center gap-2 text-left cursor-pointer hover:opacity-90"
                      title={tr("点击展开/收起该提交的变更文件与 Diff 预览", "Toggle changed files and diff preview")}
                    >
                      {isPreviewOpen ? (
                        <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                      )}
                      <span className="font-mono-code text-footnote text-[var(--accent-cyan)] shrink-0 tabular-nums">
                        {item.shortOid}
                      </span>
                      <span
                        className={`text-body-sm truncate ${
                          isDrop
                            ? "line-through text-[var(--text-muted)]"
                            : "text-[var(--text-primary)] font-medium"
                        }`}
                      >
                        {item.subject}
                      </span>
                      {isSquashOrFixup && (
                        <span className="text-caption text-[var(--text-muted)] shrink-0 hidden lg:inline">
                          {tr("↑ 合并至上一条", "↑ meld into previous")}
                        </span>
                      )}
                    </button>
                  </div>

                  {/* Inline Reword / Squash Message Input */}
                  {(item.action === "reword" || item.action === "squash") && (
                    <div className="px-3 pb-3 pl-[52px]">
                      <input
                        type="text"
                        value={item.newMessage ?? item.subject}
                        onChange={(e) => updateReword(idx, e.target.value)}
                        placeholder={
                          item.action === "reword"
                            ? tr("输入改写后的提交说明...", "Enter new commit message...")
                            : tr("输入合并 (Squash) 后的新提交说明（可选）...", "Enter squashed commit message (optional)...")
                        }
                        className="rw-input w-full py-1.5 text-footnote"
                      />
                    </div>
                  )}

                  {/* Inline Commit Files & Diff Preview */}
                  {isPreviewOpen && (
                    <div
                      className="border-t p-3 space-y-2.5"
                      style={{
                        borderColor: "var(--border-subtle)",
                        backgroundColor: "var(--bg-canvas)",
                      }}
                    >
                      {loadingPreview ? (
                        <div className="py-4 text-center text-footnote text-[var(--text-muted)]">
                          {tr("正在加载提交差异...", "Loading commit diff...")}
                        </div>
                      ) : (
                        <>
                          <div className="max-h-44 overflow-y-auto rw-scroll space-y-0.5">
                            <GitFileList files={previewFiles} activePath={previewSelectedFile}>
                              {(f, tree) => {
                                const badge = statusBadgeStyle(f.status);
                                const active = previewSelectedFile === f.path;
                                return (
                                  <button
                                    key={f.path}
                                    type="button"
                                    onClick={() => setPreviewSelectedFile(f.path)}
                                    className="max-w-full px-2 py-1 rounded-[var(--radius-sm)] border font-mono-code text-caption flex items-center gap-1.5 cursor-pointer"
                                    style={{
                                      backgroundColor: active ? "var(--bg-selected)" : "var(--bg-panel)",
                                      borderColor: active ? "var(--border-strong)" : "var(--border-subtle)",
                                    }}
                                  >
                                    <span
                                      className="px-1 rounded text-micro font-semibold"
                                      style={{ backgroundColor: badge.bg, color: badge.fg }}
                                    >
                                      {badge.label}
                                    </span>
                                    <span className="truncate">{tree ? f.path.split(/[\\/]/).pop() : f.path}</span>
                                    <span className="text-[var(--status-ok)]">+{f.additions}</span>
                                    <span className="text-[var(--status-err)]">-{f.deletions}</span>
                                  </button>
                                );
                              }}
                            </GitFileList>
                          </div>
                          {previewDiff && (
                            <div className="max-h-[320px] overflow-auto rw-scroll">
                              <DiffViewerCanvas diff={previewDiff} compact />
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
