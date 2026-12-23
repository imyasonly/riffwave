import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import { SegmentedControl, Skeleton } from "@/components/ui";
import type { MonacoDiffViewHandle } from "./MonacoDiffView";

const LazyMonacoDiffView = lazy(() =>
  import("./MonacoDiffView").then((m) => ({ default: m.MonacoDiffView }))
);
import {
  ArrowDown,
  ArrowUp,
  Check,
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
import { riffwaveApi } from "@/lib/riffwave-api";
import type { DiagnosticContext, GitFileDiff } from "@/types/riffwave";
import {
  DiffViewerCanvas,
  type DiffBlockNavInfo,
  type DiffViewerHandle,
} from "../git-pro/DiffViewerCanvas";
import { splitFilePath, type DiffDisplayOptions, type DiffViewMode } from "../git-pro/types";
import type { GitDiffTabMeta } from "./types";

interface GitDiffEditorTabProps {
  workspacePath: string;
  repoRoot?: string;
  branchName?: string;
  meta: GitDiffTabMeta;
  diffNonce: number;
  isActive?: boolean;
  onOpenSourceFile: (path: string, opts?: { line?: number; splitRight?: boolean }) => void;
  onAfterWorkingMutation: (changedFilePath: string) => Promise<void>;
  onOpenFileHistory?: (filePath: string, tab: "history" | "blame") => void;
  onHandoffDiffToAi?: (diag: DiagnosticContext) => void;
  onNotify: (tone: "info" | "success" | "warn" | "error", title: string, detail?: string) => void;
}

export function GitDiffEditorTab({
  workspacePath,
  repoRoot,
  branchName = "HEAD",
  meta,
  diffNonce,
  isActive = true,
  onOpenSourceFile,
  onAfterWorkingMutation,
  onOpenFileHistory,
  onHandoffDiffToAi,
  onNotify,
}: GitDiffEditorTabProps) {
  const { preferences } = useWorkbench();
  const effectiveRoot = repoRoot || workspacePath;
  const [diff, setDiff] = useState<GitFileDiff | null>(null);
  const [loading, setLoading] = useState(false);
  const [localNonce, setLocalNonce] = useState(0);
  const [busyAction, setBusyAction] = useState(false);

  const [diffMode, setDiffMode] = useState<DiffViewMode>(preferences.defaultDiffMode);
  const [softWrap, setSoftWrap] = useState(preferences.defaultDiffWrap);
  const [engineMode, setEngineMode] = useState<"hunks" | "monaco">("monaco");
  const [diffOptions, setDiffOptions] = useState<DiffDisplayOptions>({
    ignoreWhitespace: false,
    contextLines: preferences.defaultDiffContext,
  });

  const [origContent, setOrigContent] = useState("");
  const [savedDiskContent, setSavedDiskContent] = useState("");
  const [draftContent, setDraftContent] = useState("");
  const [loadingTexts, setLoadingTexts] = useState(false);
  const [fileDeletedOnDisk, setFileDeletedOnDisk] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [justSaved, setJustSaved] = useState(false);

  const monacoDiffRef = useRef<MonacoDiffViewHandle>(null);
  const loadedKeyRef = useRef("");
  const justSavedTimerRef = useRef<number | null>(null);
  const autoSaveTimerRef = useRef<number | null>(null);
  const draftRef = useRef({
    content: "",
    saved: "",
    deleted: false,
    saving: false,
    isWorkingEditable: false,
    root: "",
    filePath: "",
  });

  const diffViewerRef = useRef<DiffViewerHandle>(null);
  const [diffBlockNav, setDiffBlockNav] = useState<DiffBlockNavInfo>({
    total: 0,
    activeIndex: 0,
    activeLine: null,
  });

  const isWorking = meta.mode === "working";
  const isStaged = Boolean(meta.staged);
  const modelKey = `${effectiveRoot}::${meta.mode}::${meta.commitOid ?? ""}::${meta.filePath}::${isStaged ? "staged" : "working"}`;
  const canEdit =
    engineMode === "monaco" &&
    isWorking &&
    !isStaged &&
    !diff?.isBinary &&
    !fileDeletedOnDisk;
  const isDirty = canEdit && draftContent !== savedDiskContent;

  draftRef.current = {
    content: draftContent,
    saved: savedDiskContent,
    deleted: fileDeletedOnDisk,
    saving: savingDraft,
    isWorkingEditable: isWorking && !isStaged && !diff?.isBinary && !fileDeletedOnDisk,
    root: effectiveRoot,
    filePath: meta.filePath,
  };

  useEffect(() => {
    return () => {
      if (justSavedTimerRef.current !== null) window.clearTimeout(justSavedTimerRef.current);
      if (autoSaveTimerRef.current !== null) window.clearTimeout(autoSaveTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!workspacePath.trim() || !meta.filePath) return;
    let cancelled = false;
    setLoading(true);

    const promise =
      meta.mode === "working"
        ? riffwaveApi.gitFileDiff(workspacePath, meta.filePath, Boolean(meta.staged), diffOptions)
        : riffwaveApi.gitCommitFileDiff(
            workspacePath,
            meta.commitOid ?? "HEAD",
            meta.filePath,
            diffOptions
          );

    promise
      .then((res) => {
        if (!cancelled) setDiff(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setDiff(null);
          onNotify("warn", "读取 Git Diff 失败", err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    diffNonce,
    diffOptions,
    localNonce,
    meta.commitOid,
    meta.filePath,
    meta.mode,
    meta.staged,
    onNotify,
    workspacePath,
  ]);

  const reloadAfterMutation = useCallback(async () => {
    setLocalNonce((n) => n + 1);
    await onAfterWorkingMutation(meta.filePath);
  }, [meta.filePath, onAfterWorkingMutation]);

  const handleSaveDraft = useCallback(
    async (opts?: { silent?: boolean }) => {
      const snap = draftRef.current;
      if (!snap.isWorkingEditable || !snap.root || !snap.filePath || snap.saving) return;
      if (opts?.silent && snap.content === snap.saved) return;

      if (autoSaveTimerRef.current !== null) {
        window.clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }

      setSavingDraft(true);
      try {
        await riffwaveApi.writeFileAtomic(snap.root, snap.filePath, snap.content);
        setSavedDiskContent(snap.content);
        setJustSaved(true);
        if (justSavedTimerRef.current !== null) window.clearTimeout(justSavedTimerRef.current);
        justSavedTimerRef.current = window.setTimeout(() => setJustSaved(false), 1200);
        await reloadAfterMutation();
        if (!opts?.silent) {
          onNotify("success", "已保存修改", snap.filePath);
        }
      } catch (err) {
        onNotify("error", "保存文件失败", err instanceof Error ? err.message : String(err));
      } finally {
        setSavingDraft(false);
      }
    },
    [onNotify, reloadAfterMutation]
  );

  // Load real full-file contents for Monaco Diff view
  useEffect(() => {
    if (!effectiveRoot.trim() || !meta.filePath || diff?.isBinary) {
      loadedKeyRef.current = "";
      setOrigContent("");
      setSavedDiskContent("");
      setDraftContent("");
      setFileDeletedOnDisk(false);
      return;
    }
    // Never overwrite user's active dirty draft when diff reloads in background
    if (
      loadedKeyRef.current === modelKey &&
      draftRef.current.isWorkingEditable &&
      draftRef.current.content !== draftRef.current.saved
    ) {
      return;
    }

    let cancelled = false;
    setLoadingTexts(true);

    const run = async () => {
      if (isWorking && !isStaged) {
        const [origRes, diskRes] = await Promise.allSettled([
          riffwaveApi.gitShowFile(effectiveRoot, "", meta.filePath),
          riffwaveApi.readFullFileText(effectiveRoot, meta.filePath),
        ]);
        if (cancelled) return;
        const orig = origRes.status === "fulfilled" && origRes.value !== null ? origRes.value : "";
        if (diskRes.status === "fulfilled") {
          const text = diskRes.value.content ?? "";
          setOrigContent(orig);
          setSavedDiskContent(text);
          setDraftContent(text);
          setFileDeletedOnDisk(false);
        } else {
          setOrigContent(orig);
          setSavedDiskContent("");
          setDraftContent("");
          setFileDeletedOnDisk(true);
        }
      } else if (isWorking && isStaged) {
        const [headRes, indexRes] = await Promise.allSettled([
          riffwaveApi.gitShowFile(effectiveRoot, "HEAD", meta.filePath),
          riffwaveApi.gitShowFile(effectiveRoot, "", meta.filePath),
        ]);
        if (cancelled) return;
        const headText = headRes.status === "fulfilled" && headRes.value !== null ? headRes.value : "";
        const indexText = indexRes.status === "fulfilled" && indexRes.value !== null ? indexRes.value : "";
        setOrigContent(headText);
        setSavedDiskContent(indexText);
        setDraftContent(indexText);
        setFileDeletedOnDisk(false);
      } else {
        const [origRes, modRes] = await Promise.allSettled([
          meta.parentOid
            ? riffwaveApi.gitShowFile(effectiveRoot, meta.parentOid, meta.filePath)
            : Promise.resolve(null),
          riffwaveApi.gitShowFile(effectiveRoot, meta.commitOid ?? "HEAD", meta.filePath),
        ]);
        if (cancelled) return;
        const orig = origRes.status === "fulfilled" && origRes.value !== null ? origRes.value : "";
        const mod = modRes.status === "fulfilled" && modRes.value !== null ? modRes.value : "";
        setOrigContent(orig);
        setSavedDiskContent(mod);
        setDraftContent(mod);
        setFileDeletedOnDisk(false);
      }
      loadedKeyRef.current = modelKey;
    };

    void run().finally(() => {
      if (!cancelled) setLoadingTexts(false);
    });

    return () => {
      cancelled = true;
    };
  }, [diff?.isBinary, diffNonce, effectiveRoot, isStaged, isWorking, localNonce, meta.commitOid, meta.filePath, meta.parentOid, modelKey]);

  // Winc auto-save: afterDelay
  useEffect(() => {
    if (!isDirty || preferences.autoSave !== "afterDelay") return;
    if (autoSaveTimerRef.current !== null) window.clearTimeout(autoSaveTimerRef.current);
    autoSaveTimerRef.current = window.setTimeout(() => {
      void handleSaveDraft({ silent: true });
    }, Math.max(250, preferences.autoSaveDelay || 1000));
    return () => {
      if (autoSaveTimerRef.current !== null) {
        window.clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }
    };
  }, [draftContent, handleSaveDraft, isDirty, preferences.autoSave, preferences.autoSaveDelay]);

  // Winc auto-save: onWindowChange
  useEffect(() => {
    if (preferences.autoSave !== "onWindowChange") return;
    const onBlur = () => {
      if (draftRef.current.isWorkingEditable && draftRef.current.content !== draftRef.current.saved) {
        void handleSaveDraft({ silent: true });
      }
    };
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [handleSaveDraft, preferences.autoSave]);

  const handleToggleStageFile = async () => {
    if (!isWorking || busyAction) return;
    setBusyAction(true);
    try {
      if (isStaged) {
        await riffwaveApi.gitUnstageFile(workspacePath, meta.filePath);
        onNotify("info", "已移出待提交区", meta.filePath);
      } else {
        await riffwaveApi.gitStageFile(workspacePath, meta.filePath);
        onNotify("success", "已加入待提交区", meta.filePath);
      }
      await reloadAfterMutation();
    } catch (err) {
      onNotify("error", "暂存操作失败", err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleStageHunk = async (hunkIdx: number) => {
    try {
      await riffwaveApi.gitStageHunk(workspacePath, meta.filePath, hunkIdx, isStaged, diffOptions);
      await reloadAfterMutation();
      onNotify("success", isStaged ? "已移出此块" : "已加入待提交区", `${meta.filePath} #${hunkIdx + 1}`);
    } catch (err) {
      onNotify("error", "区块操作失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleStageLines = async (hunkIdx: number, lineIndices: number[]) => {
    try {
      await riffwaveApi.gitStageLines(
        workspacePath,
        meta.filePath,
        hunkIdx,
        lineIndices,
        isStaged,
        diffOptions
      );
      await reloadAfterMutation();
      onNotify(
        "success",
        isStaged ? `已移出 ${lineIndices.length} 行` : `已暂存 ${lineIndices.length} 行`,
        meta.filePath
      );
    } catch (err) {
      onNotify("error", "按块暂存失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleDiscardHunk = async (hunkIdx: number) => {
    try {
      await riffwaveApi.gitDiscardHunk(workspacePath, meta.filePath, hunkIdx, diffOptions);
      await reloadAfterMutation();
      onNotify("warn", "已还原该差异块", `${meta.filePath} #${hunkIdx + 1}`);
    } catch (err) {
      onNotify("error", "还原差异块失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleDiscardBlock = async (hunkIdx: number, lineIndices: number[]) => {
    try {
      await riffwaveApi.gitDiscardLines(
        workspacePath,
        meta.filePath,
        hunkIdx,
        lineIndices,
        diffOptions
      );
      await reloadAfterMutation();
      onNotify("warn", "已用左侧旧代码替换右侧改动块", `${meta.filePath}（${lineIndices.length} 行）`);
    } catch (err) {
      onNotify("error", "替换改动块失败", err instanceof Error ? err.message : String(err));
    }
  };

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
      patchBody.length > 8000 ? `${patchBody.slice(0, 8000)}\n...（已截断）` : patchBody;
    onHandoffDiffToAi({
      id: `diag-gitdiff-${Date.now()}`,
      source: "code_snippet",
      severity: "info",
      title: `Diff 审查：${meta.filePath}`,
      summary: `${isWorking ? (isStaged ? "待提交" : "未暂存") : `提交 ${meta.commitShortOid ?? ""}`} · +${diff.additions} / -${diff.deletions}`,
      createdAt: new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }),
      filePath: meta.filePath,
      metadata: {
        branch: branchName,
        mode: meta.mode,
      },
      rawExcerpt: excerpt || "暂无文本 Diff 内容",
      suggestedPromptZh: `请审查文件 \`${meta.filePath}\` 的以下变更，重点指出潜在 Bug、边界条件和可维护性建议。`,
    });
  };

  const { dir, name } = splitFilePath(meta.filePath);
  const targetSourceLine = diffBlockNav.activeLine ?? 1;

  const leftTitle = isWorking
    ? isStaged
      ? "HEAD（上次提交）"
      : "暂存区 / HEAD（旧）"
    : meta.parentOid
      ? `父提交 ${meta.parentOid.slice(0, 7)}（修改前）`
      : "修改前 (Before)";

  const rightTitle = isWorking
    ? isStaged
      ? "待提交（暂存区）"
      : "工作区（当前修改）"
    : `提交 ${meta.commitShortOid ?? meta.commitOid?.slice(0, 7) ?? ""}（修改后）`;

  return (
    <div className="flex-1 flex flex-col min-h-0 min-w-0 overflow-hidden">
      {/* Compact Unified Diff Toolbar */}
      <div
        className="h-9 px-3 border-b flex items-center justify-between gap-2 shrink-0 select-none"
        style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2 min-w-0">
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
                ? "待提交"
                : "未暂存"
              : `提交 ${meta.commitShortOid ?? meta.commitOid?.slice(0, 7) ?? ""}`}
          </span>

          <div className="font-mono-code text-footnote truncate selectable" title={meta.filePath}>
            {dir && <span className="text-[var(--text-muted)]">{dir}/</span>}
            <span className="font-semibold text-[var(--text-primary)]">{name}</span>
          </div>

          {diff && !diff.isBinary && (
            <div className="flex items-center gap-1.5 font-mono-code text-caption tabular-nums shrink-0">
              <span className="text-[var(--status-ok)]">+{diff.additions}</span>
              <span className="text-[var(--status-err)]">-{diff.deletions}</span>
            </div>
          )}

          {engineMode === "monaco" && isWorking && !diff?.isBinary && (
            isStaged ? (
              <span
                className="rw-badge text-micro shrink-0"
                style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-muted)" }}
              >
                暂存区只读
              </span>
            ) : isDirty ? (
              <div className="flex items-center gap-1 shrink-0">
                <span
                  className="rw-badge text-micro"
                  style={{ backgroundColor: "var(--status-warn-soft)", color: "var(--status-warn)" }}
                >
                  未保存
                </span>
                <button
                  type="button"
                  disabled={savingDraft}
                  onClick={() => void handleSaveDraft()}
                  className="rw-btn rw-btn-primary py-0.5 px-2 text-caption"
                  title="保存修改到磁盘 (Ctrl+S)"
                >
                  <Save className="w-3 h-3" />
                  <span>{savingDraft ? "保存中" : "保存"}</span>
                </button>
                <button
                  type="button"
                  disabled={savingDraft}
                  onClick={() => setDraftContent(savedDiskContent)}
                  className="rw-btn py-0.5 px-1.5 text-caption"
                  title="放弃未保存修改"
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
                已保存
              </span>
            ) : null
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {/* ONE-CLICK LOCATE SOURCE FILE (Current Tab or Split Right!) */}
          <div
            className="flex items-center rounded-[var(--radius-xs)] border overflow-hidden shrink-0"
            style={{ borderColor: "var(--border-default)", backgroundColor: "var(--bg-panel)" }}
          >
            <button
              type="button"
              onClick={() => onOpenSourceFile(meta.filePath, { line: targetSourceLine })}
              className="flex items-center gap-1 px-2 py-0.5 text-caption font-medium text-[var(--accent-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
              title={`在当前编辑器中打开源文件并定位到第 ${targetSourceLine} 行（也可双击任意代码行直接跳转）`}
            >
              <ExternalLink className="w-3 h-3" />
              <span>定位源文件</span>
            </button>
            <button
              type="button"
              onClick={() =>
                onOpenSourceFile(meta.filePath, { line: targetSourceLine, splitRight: true })
              }
              className="p-1 border-l text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
              style={{ borderColor: "var(--border-subtle)" }}
              title="在右侧分栏打开源文件（左看 Diff，右改源码）"
            >
              <SplitSquareHorizontal className="w-3 h-3" />
            </button>
          </div>

          {/* Winc ↑/↓ Jump to Previous / Next Diff Change Block */}
          {diffBlockNav.total > 0 && (
            <div
              className="flex items-center rounded-[var(--radius-xs)] border overflow-hidden shrink-0"
              style={{ borderColor: "var(--border-default)", backgroundColor: "var(--bg-panel)" }}
              title="跳转上一处/下一处不同 (Alt+↑ / Alt+↓ 或 F7)"
            >
              <button
                type="button"
                onClick={() =>
                  engineMode === "monaco"
                    ? monacoDiffRef.current?.jumpPrev()
                    : diffViewerRef.current?.jumpPrev()
                }
                className="p-1 hover:bg-[var(--bg-hover)] text-[var(--text-primary)] cursor-pointer"
                title="跳到上一处不同 (Alt+↑ / Shift+F7)"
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
                onClick={() =>
                  engineMode === "monaco"
                    ? monacoDiffRef.current?.jumpNext()
                    : diffViewerRef.current?.jumpNext()
                }
                className="p-1 hover:bg-[var(--bg-hover)] text-[var(--text-primary)] cursor-pointer"
                title="跳到下一处不同 (Alt+↓ / F7)"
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
            title={softWrap ? "已开启自动换行" : "开启自动换行"}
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
            title="忽略空白符差异 (-w)"
          >
            -w
          </button>

          <select
            value={diffOptions.contextLines}
            onChange={(e) =>
              setDiffOptions((prev) => ({ ...prev, contextLines: Number(e.target.value) }))
            }
            className="rw-input py-0.5 px-1.5 text-caption"
            title="显示上下文行数"
          >
            <option value={3}>折叠未改动</option>
            <option value={10}>10行</option>
            <option value={5000}>全文件</option>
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
              title="左右并排对比"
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
              title="单栏对比"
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
                title="查看此文件提交历史"
              >
                <History className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={() => onOpenFileHistory(meta.filePath, "blame")}
                className="rw-btn py-0.5 px-1.5 text-caption"
                title="逐行 Blame 追溯"
              >
                <ListTree className="w-3 h-3" />
              </button>
            </>
          )}

          {isWorking && (
            <button
              type="button"
              disabled={busyAction}
              onClick={() => void handleToggleStageFile()}
              className="rw-btn py-0.5 px-2 text-caption"
            >
              {isStaged ? (
                <>
                  <RotateCcw className="w-3 h-3" />
                  <span>移出</span>
                </>
              ) : (
                <>
                  <Check className="w-3 h-3 text-[var(--status-ok)]" />
                  <span>暂存</span>
                </>
              )}
            </button>
          )}

          {onHandoffDiffToAi && diff && !diff.isBinary && diff.hunks.length > 0 && (
            <button
              type="button"
              onClick={handleReviewWithAi}
              className="rw-btn rw-btn-primary py-0.5 px-2 text-caption"
              title="将此 Diff 交给 AI 审查"
            >
              <Sparkles className="w-3 h-3" />
              <span className="hidden xl:inline">AI 审查</span>
            </button>
          )}

          <SegmentedControl<"hunks" | "monaco">
            ariaLabel="Diff 渲染引擎"
            value={engineMode}
            onChange={(next) => {
              if (next === "hunks" && isDirty) {
                void handleSaveDraft({ silent: true });
              }
              setEngineMode(next);
            }}
            options={[
              { id: "monaco", label: "Monaco" },
              { id: "hunks", label: "块级" },
            ]}
          />
        </div>
      </div>

      {/* Commit subject slim info line when viewing a historical commit diff */}
      {!isWorking && meta.commitSubject && (
        <div
          className="px-3 py-1 border-b text-caption text-[var(--text-muted)] flex items-center justify-between gap-2 shrink-0"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <span className="truncate">提交说明：{meta.commitSubject}</span>
          <span className="text-caption shrink-0">提示：双击任意代码行可直接跳转到源文件对应行</span>
        </div>
      )}

      {/* Full-Height Diff Canvas */}
      {engineMode === "monaco" && !diff?.isBinary ? (
        <div className="flex-1 min-h-0 min-w-0 flex overflow-hidden">
          {loadingTexts && loadedKeyRef.current !== modelKey ? (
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
              <LazyMonacoDiffView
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
                onChangeModified={(next) => {
                  setDraftContent(next);
                  setJustSaved(false);
                }}
                onSave={() => void handleSaveDraft()}
                onBlurEditor={() => {
                  if (preferences.autoSave === "onFocusChange" && isDirty) {
                    void handleSaveDraft({ silent: true });
                  }
                }}
                onDiffStatsChange={setDiffBlockNav}
                onDoubleClickLine={
                  !canEdit
                    ? (line) => onOpenSourceFile(meta.filePath, { line })
                    : undefined
                }
              />
            </Suspense>
          )}
        </div>
      ) : (
        <div className="flex-1 min-h-0 overflow-auto rw-scroll p-3">
          <DiffViewerCanvas
            ref={diffViewerRef}
            diff={diff}
            loading={loading}
            interactive={isWorking}
            selectedStaged={isStaged}
            viewMode={diffMode}
            onViewModeChange={setDiffMode}
            softWrap={softWrap}
            onSoftWrapChange={setSoftWrap}
            leftTitle={leftTitle}
            rightTitle={rightTitle}
            onStageHunk={isWorking ? handleStageHunk : undefined}
            onStageLines={isWorking ? handleStageLines : undefined}
            onDiscardHunk={isWorking && !isStaged ? handleDiscardHunk : undefined}
            onDiscardBlock={isWorking && !isStaged ? handleDiscardBlock : undefined}
            onDiffBlocksChange={setDiffBlockNav}
            onDoubleClickLine={(line) => onOpenSourceFile(meta.filePath, { line })}
            enableHotkeys={isActive}
            emptyHint={
              isWorking
                ? "当前文件暂无可对比文本差异（或已全部还原/暂存）。"
                : "该提交中此文件无文本差异块。"
            }
          />
        </div>
      )}
    </div>
  );
}
