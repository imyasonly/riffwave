import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Skeleton } from "@/components/ui";
import type { RiffDiffViewHandle } from "./RiffDiffView";

const LazyRiffDiffView = lazy(() =>
  import("./RiffDiffView").then((m) => ({ default: m.RiffDiffView }))
);
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronLeft,
  ChevronRight,
  Columns2,
  ExternalLink,
  History,
  ListTree,
  RotateCcw,
  Rows2,
  Save,
  Sparkles,
  SplitSquareHorizontal,
  WrapText,
} from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
import { riffwaveApi } from "@/lib/riffwave-api";
import type { DiagnosticContext, GitFileDiff } from "@/types/riffwave";
import { type DiffBlockNavInfo } from "../git-pro/DiffViewerCanvas";
import { splitFilePath, type DiffDisplayOptions, type DiffViewMode } from "../git-pro/types";
import type { EditorBufferState, GitDiffTabMeta } from "./types";

interface GitDiffEditorTabProps {
  workspacePath: string;
  repoRoot?: string;
  branchName?: string;
  meta: GitDiffTabMeta;
  diffNonce: number;
  isActive?: boolean;
  liveBuffer?: EditorBufferState;
  onLiveBufferChange: (next: string, disk: string) => void;
  savingDraft: boolean;
  justSaved: boolean;
  onSaveDraft: (silent: boolean) => Promise<void>;
  deleted: boolean;
  reviewIndex: number;
  reviewCount: number;
  onNavigate: (index: number) => void;
  onOpenSourceFile: (path: string, opts?: { line?: number; splitRight?: boolean }) => void;
  onSwitchToWorkingDiff?: () => void;
  onAfterWorkingMutation: (changedFilePath: string) => Promise<void>;
  onOpenFileHistory?: (filePath: string, tab: "history" | "blame") => void;
  onHandoffDiffToAi?: (diag: DiagnosticContext) => void;
  onNotify: (tone: "info" | "success" | "warn" | "error", title: string, detail?: string) => void;
}

function useReviewDisplay() {
  const { preferences } = useWorkbench();
  const [diffMode, setDiffMode] = useState<DiffViewMode>(preferences.defaultDiffMode);
  const [softWrap, setSoftWrap] = useState(preferences.defaultDiffWrap);
  const [diffOptions, setDiffOptions] = useState<DiffDisplayOptions>({
    ignoreWhitespace: false,
    contextLines: preferences.defaultDiffContext,
  });
  return { diffMode, setDiffMode, softWrap, setSoftWrap, diffOptions, setDiffOptions };
}

export function GitDiffEditorTab(props: GitDiffEditorTabProps) {
  const display = useReviewDisplay();
  const { meta, workspacePath, repoRoot } = props;
  const effectiveRootKey = repoRoot || meta.repoRoot || workspacePath;
  // 切换文件或仓库时沿用显示偏好，每个版本独立挂载，避免迟到的数据串到下一份差异。
  const version = JSON.stringify([effectiveRootKey, meta.mode, meta.commitOid, meta.filePath, meta.staged]);
  return <GitDiffContent key={version} {...props} display={display} />;
}

function GitDiffContent({
  display,
  workspacePath,
  repoRoot,
  branchName = "HEAD",
  meta,
  diffNonce,
  isActive = true,
  liveBuffer,
  onLiveBufferChange,
  savingDraft,
  justSaved,
  onSaveDraft,
  deleted,
  reviewIndex,
  reviewCount,
  onNavigate,
  onOpenSourceFile,
  onSwitchToWorkingDiff,
  onAfterWorkingMutation,
  onOpenFileHistory,
  onHandoffDiffToAi,
  onNotify,
}: GitDiffEditorTabProps & { display: ReturnType<typeof useReviewDisplay> }) {
  const { preferences } = useWorkbench();
  const { tr } = useI18n();
  const effectiveRoot = repoRoot || workspacePath;
  const [diff, setDiff] = useState<GitFileDiff | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [hasIndex, setHasIndex] = useState(false);
  const [localNonce, setLocalNonce] = useState(0);
  const [busyAction, setBusyAction] = useState(false);
  const { diffMode, setDiffMode, softWrap, setSoftWrap, diffOptions, setDiffOptions } = display;

  const [origContent, setOrigContent] = useState("");
  const [savedDiskContent, setSavedDiskContent] = useState("");
  const [stagedDiskInfo, setStagedDiskInfo] = useState<{
    exists: boolean;
    content: string;
    lineCount: number;
  } | null>(null);
  const [restoringFromStaged, setRestoringFromStaged] = useState(false);
  const monacoDiffRef = useRef<RiffDiffViewHandle>(null);

  const [diffBlockNav, setDiffBlockNav] = useState<DiffBlockNavInfo>({
    total: 0,
    activeIndex: 0,
    activeLine: null,
  });
  const hasLoadedRef = useRef(false);

  const isWorking = meta.mode === "working";
  const isStaged = Boolean(meta.staged);
  const modelKey = `${effectiveRoot}::${meta.mode}::${meta.commitOid ?? ""}::${meta.filePath}::${isStaged ? "staged" : "working"}`;
  const bufferDirty = !!liveBuffer?.loaded && liveBuffer.draftContent !== liveBuffer.savedContent;
  const isDirty = isWorking && !isStaged && bufferDirty;
  const canEdit = isWorking && !isStaged && !!diff && !diff.isBinary && !deleted &&
    !liveBuffer?.loading && !liveBuffer?.readOnly && !error;
  const draftContent = isWorking && !isStaged && liveBuffer?.loaded
    ? liveBuffer.draftContent
    : savedDiskContent;
  const mutationDisabled = busyAction || loading || !!error || isDirty || savingDraft;
  const reloadAfterMutation = useCallback(
    () => onAfterWorkingMutation(meta.filePath),
    [meta.filePath, onAfterWorkingMutation]
  );

  // 先确认二进制状态，再按同一版本读取两侧文本，避免切换文件时显示上一份补丁。
  useEffect(() => {
    let cancelled = false;
    const isInitialLoad = !hasLoadedRef.current;
    const path = meta.filePath;
    const show = (rev: string) => riffwaveApi.gitShowFile(effectiveRoot, rev, path);
    const read = async () => {
      if (isInitialLoad) setLoading(true);
      setError("");
      setConfirmRestore(false);
      const patch = isWorking
        ? await riffwaveApi.gitFileDiff(effectiveRoot, path, isStaged, diffOptions)
        : await riffwaveApi.gitCommitFileDiff(effectiveRoot, meta.commitOid ?? "HEAD", path, diffOptions);
      if (cancelled) return;
      hasLoadedRef.current = true;
      if (patch.isBinary) {
        setDiff(patch);
        setStagedDiskInfo(null);
        return;
      }
      const disk = async () => (await riffwaveApi.readFullFileText(effectiveRoot, path)).content;
      const [original, modified, working] = await Promise.all([
        isWorking ? show(isStaged ? "HEAD" : "") : meta.parentOid ? show(meta.parentOid) : null,
        isWorking ? isStaged ? show("") : deleted ? null : disk() : show(meta.commitOid ?? "HEAD"),
        isWorking && isStaged && !deleted ? disk().catch(() => null) : null,
      ]);
      if (cancelled) return;
      const nextOrig = original ?? "";
      const nextMod = modified ?? "";
      setDiff(patch);
      setOrigContent((prev) => (prev === nextOrig ? prev : nextOrig));
      setSavedDiskContent((prev) => (prev === nextMod ? prev : nextMod));
      setHasIndex(isStaged && modified !== null);
      setStagedDiskInfo(isStaged && (deleted || working !== null) ? {
        exists: !deleted,
        content: working ?? "",
        lineCount: working ? working.split("\n").length : 0,
      } : null);
    };
    void read().catch((err) => {
      if (!cancelled) setError(err instanceof Error ? err.message : String(err));
    }).finally(() => {
      if (!cancelled && isInitialLoad) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [deleted, diffNonce, diffOptions, effectiveRoot, isStaged, isWorking, localNonce,
    meta.commitOid, meta.filePath, meta.parentOid]);

  // 仅对可见的干净工作区检查外部编辑，后台标签不反复读取整份文件。
  useEffect(() => {
    if (!isActive || !isWorking || loading || isDirty || savingDraft || diff?.isBinary || confirmRestore) return;
    let cancelled = false;
    let checking = false;
    const refresh = () => setLocalNonce((n) => n + 1);
    const check = async () => {
      if (checking || document.hidden || error) return;
      checking = true;
      try {
        const [index, disk] = await Promise.all([
          riffwaveApi.gitShowFile(effectiveRoot, "", meta.filePath),
          deleted ? null : riffwaveApi.readFullFileText(effectiveRoot, meta.filePath),
        ]);
        if (!cancelled && ((index ?? "") !== (isStaged ? savedDiskContent : origContent) ||
          disk && disk.content !== (isStaged ? stagedDiskInfo?.content : savedDiskContent))) refresh();
      } catch {
        // 临时读取失败时保留当前内容，下次聚焦时重新获取。
      } finally {
        checking = false;
      }
    };
    const onFocus = () => void check();
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(() => void check(), 5000);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", onFocus);
      window.clearInterval(timer);
    };
  }, [confirmRestore, deleted, diff?.isBinary, effectiveRoot, error, isActive, isDirty, isStaged, isWorking,
    loading, meta.filePath, origContent, savedDiskContent, savingDraft, stagedDiskInfo]);

  const handleToggleStageFile = async () => {
    if (!isWorking || mutationDisabled) return;
    setBusyAction(true);
    try {
      if (isStaged) {
        await riffwaveApi.gitUnstageFile(effectiveRoot, meta.filePath);
        onNotify("info", tr("已移出待提交区", "Unstaged"), meta.filePath);
      } else {
        await riffwaveApi.gitStageFile(effectiveRoot, meta.filePath);
        onNotify("success", tr("已加入待提交区", "Staged"), meta.filePath);
      }
      await reloadAfterMutation();
    } catch (err) {
      onNotify("error", tr("暂存操作失败", "Staging failed"), err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleStageLines = useCallback(async (hunkIdx: number, lineIndices: number[]) => {
    try {
      await riffwaveApi.gitStageLines(
        effectiveRoot,
        meta.filePath,
        hunkIdx,
        lineIndices,
        isStaged,
        diffOptions
      );
      await reloadAfterMutation();
      onNotify(
        "success",
        isStaged
          ? tr(`已移出 ${lineIndices.length} 行`, `Unstaged ${lineIndices.length} lines`)
          : tr(`已暂存 ${lineIndices.length} 行`, `Staged ${lineIndices.length} lines`),
        meta.filePath
      );
    } catch (err) {
      onNotify("error", tr("按块暂存失败", "Line staging failed"), err instanceof Error ? err.message : String(err));
    }
  }, [diffOptions, effectiveRoot, isStaged, meta.filePath, onNotify, reloadAfterMutation, tr]);

  const handleStageHunk = useCallback(async (hunkIdx: number) => {
    try {
      await riffwaveApi.gitStageHunk(effectiveRoot, meta.filePath, hunkIdx, isStaged, diffOptions);
      await reloadAfterMutation();
      onNotify(
        "success",
        isStaged ? tr("已移出待提交区", "Unstaged hunk") : tr("已加入待提交区", "Staged hunk"),
        `${meta.filePath} #${hunkIdx + 1}`
      );
    } catch (err) {
      onNotify("error", tr("区块操作失败", "Hunk action failed"), err instanceof Error ? err.message : String(err));
    }
  }, [diffOptions, effectiveRoot, isStaged, meta.filePath, onNotify, reloadAfterMutation, tr]);

  const unifiedHunkActions = useMemo(
    () =>
      isWorking && reviewIndex >= 0 && !error && diff && !diff.isBinary && diff.hunks.length > 0
        ? {
            hunks: diff.hunks,
            staged: isStaged,
            disabled: mutationDisabled,
            onStageHunk: handleStageHunk,
            onStageSelectedLines: handleStageLines,
          }
        : undefined,
    [diff, error, handleStageHunk, handleStageLines, isStaged, isWorking, mutationDisabled, reviewIndex]
  );

  useEffect(() => {
    if (!isActive || !isWorking || reviewCount < 2) return;
    const onKey = (event: KeyboardEvent) => {
      if (!event.altKey || !event.shiftKey || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
      if ((event.target as HTMLElement)?.closest("input, select, textarea:not(.inputarea)")) return;
      event.preventDefault();
      event.stopPropagation();
      onNavigate(event.key === "ArrowDown" ? reviewIndex + 1 : reviewIndex - 1);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [isActive, isWorking, onNavigate, reviewCount, reviewIndex]);

  // Keyboard shortcuts: Alt+Up / Alt+Down or F7 / Shift+F7
  useEffect(() => {
    if (!isActive || diffBlockNav.total === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")) return;
      if ((e.altKey && e.key === "ArrowDown") || (e.key === "F7" && !e.shiftKey)) {
        e.preventDefault();
        monacoDiffRef.current?.jumpNext();
      } else if ((e.altKey && e.key === "ArrowUp") || (e.key === "F7" && e.shiftKey)) {
        e.preventDefault();
        monacoDiffRef.current?.jumpPrev();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [diffBlockNav.total, isActive]);

  const handleReviewWithAi = () => {
    if (!diff || !onHandoffDiffToAi) return;
    const patchBody = diff.hunks
      .map((h) => {
        const lines = h.lines
          .map((l) => `${l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}${l.content}`)
          .join("\n");
        return `${h.header}\n${lines}`;
      })
      .join("\n\n");
    const excerpt =
      patchBody.length > 8000 ? `${patchBody.slice(0, 8000)}\n${tr("...（已截断）", "... (truncated)")}` : patchBody;
    onHandoffDiffToAi({
      id: `diag-gitdiff-${Date.now()}`,
      source: "code_snippet",
      severity: "info",
      title: tr(`Diff 审查：${meta.filePath}`, `Diff Review: ${meta.filePath}`),
      summary: `${isWorking ? (isStaged ? tr("待提交", "Staged") : tr("未暂存", "Unstaged")) : tr(`提交 ${meta.commitShortOid ?? ""}`, `Commit ${meta.commitShortOid ?? ""}`)} · +${diff.additions} / -${diff.deletions}`,
      createdAt: new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }),
      filePath: meta.filePath,
      metadata: {
        branch: branchName,
        language: "diff",
        mode: meta.mode,
      },
      rawExcerpt: excerpt || tr("暂无文本 Diff 内容", "No text diff available"),
      suggestedPromptZh: tr(
        `请审查文件 \`${meta.filePath}\` 的以下变更，重点指出潜在 Bug、边界条件和可维护性建议。`,
        `Please review the following changes in \`${meta.filePath}\`, focusing on potential bugs, edge cases, and maintainability.`
      ),
    });
  };

  const indexLineCount = draftContent.length === 0 ? 0 : draftContent.split("\n").length;
  const stagedDivergedFromDisk =
    isWorking &&
    isStaged &&
    hasIndex && stagedDiskInfo !== null &&
    (!stagedDiskInfo.exists || stagedDiskInfo.content.replace(/\r\n/g, "\n") !== draftContent.replace(/\r\n/g, "\n"));

  const handleRestoreSourceFromStaged = useCallback(async () => {
    if (!isWorking || !isStaged || restoringFromStaged || bufferDirty || !hasIndex || !stagedDiskInfo) return;
    if (!confirmRestore) {
      setConfirmRestore(true);
      return;
    }
    setConfirmRestore(false);
    setRestoringFromStaged(true);
    try {
      const currentIndex = await riffwaveApi.gitShowFile(effectiveRoot, "", meta.filePath);
      if (currentIndex !== draftContent) throw new Error(tr("暂存区已变化，请刷新后重试", "Staged index changed; please refresh and retry"));
      if (stagedDiskInfo.exists) {
        const current = await riffwaveApi.readFullFileText(effectiveRoot, meta.filePath);
        if (current.content !== stagedDiskInfo.content) throw new Error(tr("源文件已变化，请刷新后重试", "Source file changed; please refresh and retry"));
      }
      await riffwaveApi.writeFileAtomic(effectiveRoot, meta.filePath, draftContent);
      setStagedDiskInfo({
        exists: true,
        content: draftContent,
        lineCount: draftContent.length === 0 ? 0 : draftContent.split("\n").length,
      });
      await reloadAfterMutation();
      onNotify(
        "success",
        tr("已用暂存区恢复源文件", "Restored source file from staged index"),
        meta.filePath
      );
    } catch (err) {
      onNotify(
        "error",
        tr("恢复源文件失败", "Failed to restore source file"),
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setRestoringFromStaged(false);
    }
  }, [
    draftContent,
    effectiveRoot,
    isStaged,
    isWorking,
    meta.filePath,
    bufferDirty,
    confirmRestore,
    hasIndex,
    stagedDiskInfo,
    onNotify,
    reloadAfterMutation,
    restoringFromStaged,
    tr,
  ]);

  const { dir, name } = splitFilePath(meta.filePath);
  const targetSourceLine = diffBlockNav.activeLine ?? 1;

  const leftTitle = isWorking
    ? isStaged
      ? tr("HEAD（上次提交）", "HEAD (Last Commit)")
      : tr("暂存区", "Staged Index")
    : meta.parentOid
      ? tr(`父提交 ${meta.parentOid.slice(0, 7)}（修改前）`, `Parent ${meta.parentOid.slice(0, 7)} (Before)`)
      : tr("修改前 (Before)", "Before");

  const rightTitle = isWorking
    ? isStaged
      ? tr("待提交（暂存区）", "Staged")
      : tr("工作区（当前修改）", "Working Tree (Modified)")
    : tr(
        `提交 ${meta.commitShortOid ?? meta.commitOid?.slice(0, 7) ?? ""}（修改后）`,
        `Commit ${meta.commitShortOid ?? meta.commitOid?.slice(0, 7) ?? ""} (After)`
      );

  return (
    <div className="flex-1 flex flex-col min-h-0 min-w-0 overflow-hidden">
      {/* Compact Unified Diff Toolbar */}
      <div
        className="min-h-9 py-1 px-2 border-b flex items-center flex-wrap justify-between gap-1 shrink-0 select-none"
        style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2 min-w-0 flex-[1_1_280px] overflow-x-auto rw-scroll">
          {isWorking && reviewIndex < 0 && !isDirty && (
            <span className="text-caption shrink-0 text-[var(--text-muted)]">{tr("不在当前列表", "Not in current list")}</span>
          )}
          {isWorking && reviewCount > 0 && (
            <div className="flex items-center gap-1 shrink-0 text-caption font-mono-code text-[var(--text-secondary)]">
              <button type="button" className="rw-btn rw-btn-ghost p-1" disabled={reviewIndex <= 0}
                title={tr("上一个文件 (Alt+Shift+↑)", "Previous file (Alt+Shift+↑)")} onClick={() => onNavigate(reviewIndex - 1)}>
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <span className="tabular-nums" title={tr("当前筛选中的变更", "Changes in current filter")}>{reviewIndex < 0 ? "–" : reviewIndex + 1}/{reviewCount}</span>
              <button type="button" className="rw-btn rw-btn-ghost p-1" disabled={reviewIndex + 1 >= reviewCount}
                title={tr("下一个文件 (Alt+Shift+↓)", "Next file (Alt+Shift+↓)")} onClick={() => onNavigate(reviewIndex + 1)}>
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
          <span
            className="rw-badge text-micro shrink-0 font-mono-code"
            style={
              isWorking
                ? isStaged
                  ? { backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }
                  : { backgroundColor: "var(--status-warn-soft)", color: "var(--status-warn)" }
                : { backgroundColor: "var(--accent-cyan-soft)", color: "var(--accent-cyan)" }
            }
            title={meta.commitSubject ?? meta.filePath}
          >
            {isWorking
              ? isStaged
                ? tr("待提交", "Staged")
                : tr("未暂存", "Unstaged")
              : tr(
                  `提交 ${meta.commitShortOid ?? meta.commitOid?.slice(0, 7) ?? ""}`,
                  `Commit ${meta.commitShortOid ?? meta.commitOid?.slice(0, 7) ?? ""}`
                )}
          </span>

          <div className="font-mono-code text-footnote truncate selectable min-w-12" dir="rtl" title={meta.filePath}>
            <bdi dir="ltr">{dir && <span className="text-[var(--text-muted)]">{dir}/</span>}<span className="font-semibold text-[var(--text-primary)]">{name}</span></bdi>
          </div>

          {diff && !diff.isBinary && !isDirty && !error && (
            <div className="flex items-center gap-1.5 font-mono-code text-caption tabular-nums shrink-0">
              <span className="text-[var(--status-ok)]">+{diff.additions}</span>
              <span className="text-[var(--status-err)]">-{diff.deletions}</span>
            </div>
          )}

          {isWorking && !diff?.isBinary && (
            isStaged ? (
              <span
                className="rw-badge text-micro shrink-0"
                style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-muted)" }}
              >
                {tr("暂存区只读", "Staged (Read-only)")}
              </span>
            ) : isDirty ? (
              <div className="flex items-center gap-1 shrink-0">
                <span
                  className="rw-badge text-micro"
                  style={{ backgroundColor: "var(--status-warn-soft)", color: "var(--status-warn)" }}
                >
                  {tr("未保存", "Unsaved")}
                </span>
                <button
                  type="button"
                  disabled={savingDraft}
                  onClick={() => void onSaveDraft(false)}
                  className="rw-btn rw-btn-primary py-0.5 px-2 text-caption"
                  title={tr("保存修改到磁盘 (Ctrl+S)", "Save to disk (Ctrl+S)")}
                >
                  <Save className="w-3 h-3" />
                  <span>{savingDraft ? tr("保存中", "Saving") : tr("保存", "Save")}</span>
                </button>
                <button
                  type="button"
                  disabled={savingDraft}
                  onClick={() => onLiveBufferChange(savedDiskContent, savedDiskContent)}
                  className="rw-btn py-0.5 px-1.5 text-caption"
                  title={tr("放弃未保存修改", "Discard unsaved changes")}
                >
                  <RotateCcw className="w-3 h-3" />
                </button>
              </div>
            ) : justSaved ? (
              <span
                className="rw-badge text-micro shrink-0 rw-saved-check"
                style={{ backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }}
              >
                <Check className="w-3 h-3" />
                {tr("已保存", "Saved")}
              </span>
            ) : null
          )}
        </div>

        <div className="flex items-center gap-1 max-w-full overflow-x-auto rw-scroll [&>*]:shrink-0">
          {/* ONE-CLICK LOCATE SOURCE FILE (Current Tab or Split Right!) */}
          <div
            className="flex items-center rounded-[var(--radius-xs)] border overflow-hidden shrink-0"
            style={{ borderColor: "var(--border-default)", backgroundColor: "var(--bg-panel)" }}
          >
            <button
              type="button"
              onClick={() => onOpenSourceFile(meta.filePath, { line: targetSourceLine })}
              className="flex items-center gap-1 px-2 py-0.5 text-caption font-medium text-[var(--accent-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
              title={tr(
                `在当前编辑器中打开源文件并定位到第 ${targetSourceLine} 行（只读模式下双击任意行、编辑模式下双击行号或 Ctrl+双击也可跳转）`,
                `Open source file at line ${targetSourceLine} (double-click any line in read-only mode, or line number / Ctrl+double-click in editable mode)`
              )}
            >
              <ExternalLink className="w-3 h-3" />
              <span>{tr("定位源文件", "Locate Source")}</span>
            </button>
            <button
              type="button"
              onClick={() =>
                onOpenSourceFile(meta.filePath, { line: targetSourceLine, splitRight: true })
              }
              className="p-1 border-l text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
              style={{ borderColor: "var(--border-subtle)" }}
              title={tr("在右侧分栏打开源文件（左看 Diff，右改源码）", "Open source file split right (Diff on left, source on right)")}
            >
              <SplitSquareHorizontal className="w-3 h-3" />
            </button>
          </div>

          {/* ↑/↓ Jump to Previous / Next Diff Change Block */}
          {diffBlockNav.total > 0 && (
            <div
              className="flex items-center rounded-[var(--radius-xs)] border overflow-hidden shrink-0"
              style={{ borderColor: "var(--border-default)", backgroundColor: "var(--bg-panel)" }}
              title={tr("跳转上一处/下一处不同 (Alt+↑ / Alt+↓ 或 F7)", "Jump to previous/next diff (Alt+↑ / Alt+↓ or F7)")}
            >
              <button
                type="button"
                onClick={() => monacoDiffRef.current?.jumpPrev()}
                className="p-1 hover:bg-[var(--bg-hover)] text-[var(--text-primary)] cursor-pointer"
                title={tr("跳到上一处不同 (Alt+↑ / Shift+F7)", "Previous diff (Alt+↑ / Shift+F7)")}
              >
                <ArrowUp className="w-3.5 h-3.5" />
              </button>
              <span
                className="px-1.5 font-mono-code text-caption font-medium text-[var(--accent-primary)] tabular-nums border-x"
                style={{ borderColor: "var(--border-subtle)" }}
              >
                {diffBlockNav.activeIndex + 1}/{diffBlockNav.total}
              </span>
              <button
                type="button"
                onClick={() => monacoDiffRef.current?.jumpNext()}
                className="p-1 hover:bg-[var(--bg-hover)] text-[var(--text-primary)] cursor-pointer"
                title={tr("跳到下一处不同 (Alt+↓ / F7)", "Next diff (Alt+↓ / F7)")}
              >
                <ArrowDown className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={() => setSoftWrap((v) => !v)}
            className="rw-btn py-0.5 px-1.5 text-caption"
            style={
              softWrap
                ? { backgroundColor: "var(--bg-selected)", color: "var(--accent-primary)" }
                : undefined
            }
            title={softWrap ? tr("已开启自动换行", "Word wrap enabled") : tr("开启自动换行", "Enable word wrap")}
          >
            <WrapText className="w-3 h-3" />
          </button>

          <button
            type="button"
            onClick={() =>
              setDiffOptions((prev) => ({ ...prev, ignoreWhitespace: !prev.ignoreWhitespace }))
            }
            className="rw-btn py-0.5 px-1.5 text-caption font-mono-code"
            style={
              diffOptions.ignoreWhitespace
                ? { backgroundColor: "var(--bg-selected)", color: "var(--accent-primary)" }
                : undefined
            }
            title={tr("忽略行首尾空白，Git 补丁忽略所有空白 (-w)", "Ignore leading/trailing whitespace; Git patch ignores all whitespace (-w)")}
          >
            -w
          </button>

          <select
            value={diffOptions.contextLines}
            onChange={(e) =>
              setDiffOptions((prev) => ({ ...prev, contextLines: Number(e.target.value) }))
            }
            className="rw-input py-0.5 px-1.5 text-caption"
            title={tr("显示上下文行数", "Context lines")}
          >
            <option value={3}>{tr("折叠未改动", "Collapse unchanged")}</option>
            <option value={10}>{tr("10行", "10 lines")}</option>
            <option value={5000}>{tr("全文件", "Full file")}</option>
          </select>

          <div
            className="flex items-center p-0.5 rounded-[var(--radius-sm)] border"
            style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
          >
            <button
              type="button"
              onClick={() => setDiffMode("split")}
              className="p-1 rounded-[var(--radius-xs)] cursor-pointer"
              style={
                diffMode === "split"
                  ? { backgroundColor: "var(--bg-elevated)", color: "var(--text-primary)" }
                  : { color: "var(--text-muted)" }
              }
              title={tr("左右并排对比", "Side-by-side diff")}
            >
              <Columns2 className="w-3 h-3" />
            </button>
            <button
              type="button"
              onClick={() => setDiffMode("unified")}
              className="p-1 rounded-[var(--radius-xs)] cursor-pointer"
              style={
                diffMode === "unified"
                  ? { backgroundColor: "var(--bg-elevated)", color: "var(--text-primary)" }
                  : { color: "var(--text-muted)" }
              }
              title={tr("单栏对比", "Inline diff")}
            >
              <Rows2 className="w-3 h-3" />
            </button>
          </div>

          {onOpenFileHistory && (
            <>
              <button
                type="button"
                onClick={() => onOpenFileHistory(meta.filePath, "history")}
                className="rw-btn py-0.5 px-1.5 text-caption"
                title={tr("查看此文件提交历史", "View file commit history")}
              >
                <History className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={() => onOpenFileHistory(meta.filePath, "blame")}
                className="rw-btn py-0.5 px-1.5 text-caption"
                title={tr("逐行 Blame 追溯", "Git Blame")}
              >
                <ListTree className="w-3 h-3" />
              </button>
            </>
          )}

          {isWorking && (
            <button
              type="button"
              disabled={mutationDisabled || reviewIndex < 0}
              title={
                reviewIndex < 0
                  ? tr("当前版本不在变更列表内", "Not in current changes list")
                  : isDirty
                    ? tr("请先保存修改，再暂存", "Save changes before staging")
                    : isStaged
                      ? tr("取消暂存", "Unstage file")
                      : tr("暂存文件", "Stage file")
              }
              onClick={() => void handleToggleStageFile()}
              className="rw-btn py-0.5 px-2 text-caption"
            >
              {isStaged ? (
                <>
                  <RotateCcw className="w-3 h-3" />
                  <span>{tr("移出", "Unstage")}</span>
                </>
              ) : (
                <>
                  <Check className="w-3 h-3 text-[var(--status-ok)]" />
                  <span>{tr("暂存", "Stage")}</span>
                </>
              )}
            </button>
          )}

          {onHandoffDiffToAi && !mutationDisabled && diff && !diff.isBinary && diff.hunks.length > 0 && (
            <button
              type="button"
              onClick={handleReviewWithAi}
              className="rw-btn rw-btn-primary py-0.5 px-2 text-caption"
              title={tr("将此 Diff 交给 AI 审查", "Review this diff with AI")}
            >
              <Sparkles className="w-3 h-3" />
              <span className="hidden xl:inline">{tr("AI 审查", "AI Review")}</span>
            </button>
          )}
        </div>
      </div>

      {/* Staged Index vs Working Disk Divergence Banner */}
      {stagedDivergedFromDisk && stagedDiskInfo && (
        <div
          className="px-3 py-1.5 border-b text-caption flex flex-wrap items-center justify-between gap-1 shrink-0"
          style={{
            backgroundColor: "var(--status-warn-soft)",
            borderColor: "var(--border-subtle)",
            color: "var(--status-warn)",
          }}
        >
          <div className="flex items-center gap-1.5 min-w-0">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">
              {!stagedDiskInfo.exists
                ? tr(
                    "工作区源文件在磁盘上不存在，与暂存区内容不一致",
                    "Working file is missing on disk and differs from the staged index"
                  )
                : stagedDiskInfo.content.length === 0 && draftContent.length > 0
                  ? tr(
                      `工作区源文件当前为空（0 行），与暂存区（${indexLineCount} 行）不一致`,
                      `Working file on disk is empty (0 lines), differing from staged index (${indexLineCount} lines)`
                    )
                  : tr(
                      `工作区源文件（${stagedDiskInfo.lineCount} 行）与右侧暂存区（${indexLineCount} 行）内容不一致`,
                      `Working file (${stagedDiskInfo.lineCount} lines) differs from staged index (${indexLineCount} lines)`
                    )}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {stagedDiskInfo.exists && <button
              type="button"
              disabled={restoringFromStaged || mutationDisabled || bufferDirty}
              title={bufferDirty ? tr("请先处理未保存的修改", "Resolve unsaved changes first") : tr("将覆盖工作区中的未暂存修改", "Will overwrite unstaged changes in working tree")}
              onClick={() => void handleRestoreSourceFromStaged()}
              className="rw-btn py-0.5 px-2 text-caption font-medium"
            >
              <RotateCcw className="w-3 h-3" />
              <span>{confirmRestore ? tr("确认覆盖未暂存修改", "Confirm overwrite") : tr("用暂存区恢复源文件", "Restore file from staged")}</span>
            </button>}
            {confirmRestore && <button type="button" className="rw-btn text-caption" onClick={() => setConfirmRestore(false)}>{tr("取消", "Cancel")}</button>}
            {onSwitchToWorkingDiff && (
              <button
                type="button"
                onClick={onSwitchToWorkingDiff}
                className="rw-btn rw-btn-ghost py-0.5 px-2 text-caption"
              >
                <span>{tr("查看工作区对比", "View working diff")}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Commit subject slim info line when viewing a historical commit diff */}
      {!isWorking && meta.commitSubject && (
        <div
          className="px-3 py-1 border-b text-caption text-[var(--text-muted)] flex items-center justify-between gap-2 shrink-0"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <span className="truncate">{tr(`提交说明：${meta.commitSubject}`, `Commit: ${meta.commitSubject}`)}</span>
          <span className="text-caption shrink-0">{tr("提示：双击任意代码行可直接跳转到源文件对应行", "Tip: double-click any line to jump to source")}</span>
        </div>
      )}

      {/* Full-Height Unified Diff Canvas (Monaco + Floating Hunk/Line Actions) */}
      {error ? (
        <div role="alert" className="m-auto p-6 text-center max-w-full space-y-3">
          <p className="text-footnote text-[var(--status-err)] break-all">{tr("无法读取差异", "Failed to load diff")} · {error}</p>
          <button type="button" className="rw-btn" onClick={() => setLocalNonce((n) => n + 1)}>{tr("重新加载", "Reload")}</button>
          <button type="button" className="rw-btn ml-2" onClick={() => onOpenSourceFile(meta.filePath)}>{tr("打开源文件", "Open Source")}</button>
        </div>
      ) : !diff?.isBinary ? (
        <div className="flex-1 min-h-0 min-w-0 flex overflow-hidden">
          {!diff ? (
            <div className="flex-1 p-4 space-y-2">
              <Skeleton height={14} width="60%" />
              <Skeleton height={14} width="80%" />
              <Skeleton height={14} width="50%" />
            </div>
          ) : (
            <Suspense
              fallback={
                <div className="flex-1 p-4 space-y-2">
                  <Skeleton height={14} width="60%" />
                  <Skeleton height={14} width="80%" />
                  <Skeleton height={14} width="50%" />
                </div>
              }
            >
              <LazyRiffDiffView
                ref={monacoDiffRef}
                modelKey={modelKey}
                filePath={meta.filePath}
                original={origContent}
                modified={draftContent}
                sideBySide={diffMode === "split"}
                wordWrap={softWrap}
                ignoreTrimWhitespace={Boolean(diffOptions.ignoreWhitespace)}
                contextLines={diffOptions.contextLines}
                readOnly={!canEdit}
                leftTitle={leftTitle}
                rightTitle={rightTitle}
                hunkActions={unifiedHunkActions}
                onChangeModified={(next) => onLiveBufferChange(next, savedDiskContent)}
                onSave={() => { if (isDirty) void onSaveDraft(false); }}
                onBlurEditor={() => {
                  if (preferences.autoSave === "onFocusChange" && isDirty) void onSaveDraft(true);
                }}
                onDiffStatsChange={setDiffBlockNav}
                onDoubleClickLine={(line) => onOpenSourceFile(meta.filePath, { line })}
              />
            </Suspense>
          )}
        </div>
      ) : (
        <div className="flex-1 flex items-center justify-center p-6">
          <div
            className="rounded-[var(--radius-md)] border p-6 text-center space-y-1.5 max-w-[420px]"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div className="text-body-sm font-medium text-[var(--text-primary)]">
              {tr("二进制文件变更", "Binary file changed")}
            </div>
            <div className="text-footnote text-[var(--text-muted)]">
              <code className="font-mono-code">{meta.filePath}</code>{" "}
              {tr("为二进制文件，无法进行文本行级对比。", "is a binary file and cannot be diffed as text.")}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
