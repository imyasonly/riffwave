import { PathCopyActions } from "./GitPathSurface";
import { GitFileList, GitTreeToggle, useGitFileOrder } from "./GitFileList";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Skeleton } from "@/components/ui";
import { useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/keyboard";
import { riffwaveApi } from "@/lib/riffwave-api";
import type { RiffDiffViewHandle } from "../code-diff/RiffDiffView";

const LazyRiffDiffView = lazy(() =>
  import("../code-diff/RiffDiffView").then((m) => ({ default: m.RiffDiffView }))
);
import {
  AlertTriangle,
  Archive,
  ArrowDown,
  ArrowUp,
  Check,
  CheckCheck,
  ChevronLeft,
  ChevronRight,
  CloudUpload,
  Columns2,
  EyeOff,
  FileCode2,
  FileDiff,
  FolderKanban,
  GitCommitHorizontal,
  GitMerge,
  History,
  ListTree,
  Maximize2,
  Minus,
  Plus,
  RotateCcw,
  Rows2,
  Save,
  Search,
  Sparkles,
  Trash2,
  Undo2,
  Wand2,
  WrapText,
  X,
} from "lucide-react";
import type {
  DiagnosticContext,
  FileStatusEntry,
  GeneratedCommitMessage,
  GitFileDiff,
  GitRepoStatus,
} from "@/types/riffwave";
import { type DiffBlockNavInfo } from "./DiffViewerCanvas";
import {
  splitFilePath,
  statusBadgeStyle,
  type DiffDisplayOptions,
  type DiffViewMode,
} from "./types";

interface WorkingChangesViewProps {
  workspacePath: string;
  gitStatus: GitRepoStatus;
  leftPaneOpen: boolean;
  selectedFile: string;
  selectedStaged: boolean;
  onSelectFile: (path: string, staged: boolean) => void;
  fileDiff: GitFileDiff | null;
  loadingDiff: boolean;
  diffOptions: DiffDisplayOptions;
  onDiffOptionsChange: (opts: DiffDisplayOptions) => void;
  draftPrefill?: { text: string; nonce: number } | null;
  onAfterFileSaved?: (filePath: string) => Promise<void>;
  onStageFile: (path: string) => Promise<void>;
  onUnstageFile: (path: string) => Promise<void>;
  onStageAll: () => Promise<void>;
  onUnstageAll: () => Promise<void>;
  onDiscardFile: (path: string) => Promise<void>;
  onStashFiles: (paths: string[]) => Promise<void>;
  onAddIgnoreRule: (pattern: string, localExclude: boolean) => Promise<void>;
  onAcceptConflictSide: (path: string, theirs: boolean) => Promise<void>;
  onExportWorkingPatch: (staged: boolean) => Promise<void>;
  onStageHunk: (filePath: string, hunkIndex: number, currentlyStaged: boolean) => Promise<void>;
  onStageLines: (
    filePath: string,
    hunkIndex: number,
    lineIndices: number[],
    currentlyStaged: boolean
  ) => Promise<void>;
  onDiscardHunk: (filePath: string, hunkIndex: number) => Promise<void>;
  onDiscardBlock?: (filePath: string, hunkIndex: number, lineIndices: number[]) => Promise<void>;
  onCommit: (message: string, amend: boolean, andPush?: boolean) => Promise<boolean>;
  onCommitChangelist: (changelistId: string, message: string) => Promise<boolean>;
  onCreateChangelist: (title: string) => Promise<void>;
  onDeleteChangelist: (id: string) => Promise<void>;
  onMoveFileToChangelist: (filePath: string, targetId: string) => Promise<void>;
  onGenerateCommitMessage: () => Promise<GeneratedCommitMessage | null>;
  onOpenFileHistory: (filePath: string, tab: "history" | "blame") => void;
  onHandoffDiffToAi: (diagnostic: DiagnosticContext) => void;
  onOpenConflicts: (filePath?: string) => void;
  isVisible?: boolean;
}

export function WorkingChangesView({
  workspacePath,
  gitStatus,
  leftPaneOpen,
  selectedFile,
  selectedStaged,
  onSelectFile,
  fileDiff,
  loadingDiff: _loadingDiff,
  diffOptions,
  onDiffOptionsChange,
  draftPrefill,
  onAfterFileSaved,
  onStageFile,
  onUnstageFile,
  onStageAll,
  onUnstageAll,
  onDiscardFile,
  onStashFiles,
  onAddIgnoreRule,
  onAcceptConflictSide,
  onExportWorkingPatch,
  onStageHunk,
  onStageLines,
  onDiscardHunk: _onDiscardHunk,
  onDiscardBlock: _onDiscardBlock,
  onCommit,
  onCommitChangelist,
  onCreateChangelist,
  onDeleteChangelist,
  onMoveFileToChangelist,
  onGenerateCommitMessage,
  onOpenFileHistory,
  onHandoffDiffToAi,
  onOpenConflicts,
  isVisible = true,
}: WorkingChangesViewProps) {
  const { preferences, notify } = useWorkbench();
  const { tr, lang } = useI18n();
  const [paneWidth, setPaneWidth] = useState(312);
  const [resizing, setResizing] = useState(false);
  const dragStartRef = useRef<{ x: number; width: number } | null>(null);
  const monacoDiffRef = useRef<RiffDiffViewHandle>(null);
  const [diffBlockNav, setDiffBlockNav] = useState<DiffBlockNavInfo>({
    total: 0,
    activeIndex: 0,
    activeLine: null,
  });

  const [origContent, setOrigContent] = useState("");
  const [savedDiskContent, setSavedDiskContent] = useState("");
  const [draftContent, setDraftContent] = useState("");
  const [loadingTexts, setLoadingTexts] = useState(false);
  const [fileDeletedOnDisk, setFileDeletedOnDisk] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const loadedTargetKeyRef = useRef<string>("");
  const draftStateRef = useRef({
    filePath: "",
    staged: false,
    content: "",
    saved: "",
    deleted: false,
    saving: false,
    repoRoot: "",
  });
  const justSavedTimerRef = useRef<number | null>(null);
  const autoSaveTimerRef = useRef<number | null>(null);
  const handleSelectFileSafeRef = useRef<(path: string, staged: boolean) => void>(onSelectFile);

  const [listMode, setListMode] = useState<"staging" | "changelists">("staging");
  const [diffMode, setDiffMode] = useState<DiffViewMode>("split");
  const [softWrap, setSoftWrap] = useState(true);
  const [fullscreenDiffOpen, setFullscreenDiffOpen] = useState(false);
  const fullscreenDialogRef = useRef<HTMLDialogElement>(null);
  const [fileFilter, setFileFilter] = useState("");
  const [confirmDiscardPath, setConfirmDiscardPath] = useState<string | null>(null);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState<"stage" | "unstage" | null>(null);
  const [fileCtxMenu, setFileCtxMenu] = useState<{
    file: FileStatusEntry;
    isStaged: boolean;
    x: number;
    y: number;
  } | null>(null);

  // Changelist creation state
  const [addingCl, setAddingCl] = useState(false);
  const [newClTitle, setNewClTitle] = useState("");
  const [activeClCommitId, setActiveClCommitId] = useState<string | null>(null);

  // Commit Composer state
  const [subject, setSubject] = useState("");
  const [description, setDescription] = useState("");
  const [amendMode, setAmendMode] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [generatingMsg, setGeneratingMsg] = useState(false);

  // Apply external prefill (e.g. after Uncommit HEAD)
  useEffect(() => {
    if (!draftPrefill?.text) return;
    const lines = draftPrefill.text.split(/\r?\n/);
    setSubject(lines[0] ?? "");
    setDescription(lines.slice(1).join("\n").trim());
  }, [draftPrefill]);

  useEffect(() => {
    const dlg = fullscreenDialogRef.current;
    if (!dlg) return;
    if (fullscreenDiffOpen && !dlg.open) dlg.showModal();
    else if (!fullscreenDiffOpen && dlg.open) dlg.close();
  }, [fullscreenDiffOpen]);

  // Dismiss file context menu
  useEffect(() => {
    if (!fileCtxMenu) return;
    const close = () => setFileCtxMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setFileCtxMenu(null);
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [fileCtxMenu]);

  useEffect(() => {
    if (!resizing) return;
    const onMove = (e: PointerEvent) => {
      if (!dragStartRef.current) return;
      const delta = e.clientX - dragStartRef.current.x;
      const next = Math.min(460, Math.max(248, dragStartRef.current.width + delta));
      setPaneWidth(next);
    };
    const onUp = () => {
      setResizing(false);
      dragStartRef.current = null;
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, [resizing]);

  const changelists = gitStatus.changelists ?? [];
  const fileByPath = useMemo(() => {
    const map = new Map<string, FileStatusEntry>();
    for (const f of gitStatus.files) map.set(f.path, f);
    return map;
  }, [gitStatus.files]);

  const conflictedFiles = useMemo(
    () => gitStatus.files.filter((f) => f.isConflicted),
    [gitStatus.files]
  );

  const stagedFiles = useMemo(
    () => gitStatus.files.filter((f) => Boolean(f.stagedStatus) && !f.isConflicted),
    [gitStatus.files]
  );

  const unstagedFiles = useMemo(
    () =>
      gitStatus.files.filter(
        (f) => (Boolean(f.unstagedStatus) || f.isUntracked) && !f.isConflicted
      ),
    [gitStatus.files]
  );

  const filterQuery = fileFilter.trim().toLowerCase();
  const visibleStaged = useMemo(
    () =>
      filterQuery
        ? stagedFiles.filter((f) => f.path.toLowerCase().includes(filterQuery))
        : stagedFiles,
    [filterQuery, stagedFiles]
  );
  const visibleUnstaged = useMemo(
    () =>
      filterQuery
        ? unstagedFiles.filter((f) => f.path.toLowerCase().includes(filterQuery))
        : unstagedFiles,
    [filterQuery, unstagedFiles]
  );

  const handleToggleAmend = (checked: boolean) => {
    setAmendMode(checked);
    if (checked && !subject.trim() && gitStatus.headMessage) {
      const lines = gitStatus.headMessage.split(/\r?\n/);
      setSubject(lines[0] ?? "");
      const body = lines.slice(1).join("\n").trim();
      if (body && !description.trim()) setDescription(body);
    }
  };

  const handleSingleStage = useCallback(
    async (path: string, currentlyStaged: boolean) => {
      setBusyPath(path);
      try {
        if (currentlyStaged) await onUnstageFile(path);
        else await onStageFile(path);
      } finally {
        setBusyPath(null);
      }
    },
    [onStageFile, onUnstageFile]
  );

  const handleFolderStageToggle = async (files: FileStatusEntry[], currentlyStaged: boolean) => {
    for (const f of files) {
      if (currentlyStaged) await onUnstageFile(f.path);
      else await onStageFile(f.path);
    }
  };

  const handleConfirmDiscard = useCallback(
    async (path: string) => {
      setBusyPath(path);
      setConfirmDiscardPath(null);
      try {
        await onDiscardFile(path);
      } finally {
        setBusyPath(null);
      }
    },
    [onDiscardFile]
  );

  const handleBatchAction = async (kind: "stage" | "unstage") => {
    setBatchBusy(kind);
    try {
      if (kind === "stage") await onStageAll();
      else await onUnstageAll();
    } finally {
      setBatchBusy(null);
    }
  };

  const handleGenerateAiMessage = async () => {
    if (generatingMsg) return;
    setGeneratingMsg(true);
    try {
      const generated = await onGenerateCommitMessage();
      if (generated) {
        setSubject(generated.subject);
        setDescription(generated.body);
      }
    } finally {
      setGeneratingMsg(false);
    }
  };

  const activeCl = activeClCommitId
    ? changelists.find((c) => c.id === activeClCommitId) ?? null
    : null;

  const canCommit =
    subject.trim().length > 0 &&
    !committing &&
    (activeCl ? activeCl.files.length > 0 : stagedFiles.length > 0 || amendMode);

  const handleSubmitCommit = async (andPush = false) => {
    if (!canCommit) return;
    setCommitting(true);
    try {
      const fullMessage = description.trim()
        ? `${subject.trim()}\n\n${description.trim()}`
        : subject.trim();
      const ok = activeCl
        ? await onCommitChangelist(activeCl.id, fullMessage)
        : await onCommit(fullMessage, amendMode, andPush);
      if (ok) {
        setSubject("");
        setDescription("");
        setAmendMode(false);
        setActiveClCommitId(null);
      }
    } finally {
      setCommitting(false);
    }
  };

  const handleReviewDiffWithAi = () => {
    if (!fileDiff) return;
    const patchBody = fileDiff.hunks
      .map((h) => {
        const lines = h.lines
          .map((l) => `${l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}${l.content}`)
          .join("\n");
        return `${h.header}\n${lines}`;
      })
      .join("\n\n");

    const excerpt =
      patchBody.length > 8000 ? `${patchBody.slice(0, 8000)}\n${tr("...（差异过长已截断）", "... (diff truncated)")}` : patchBody;

    const diag: DiagnosticContext = {
      id: `diag-diff-${Date.now()}`,
      source: "code_snippet",
      severity: "info",
      title: tr(`Diff 审查：${fileDiff.path}`, `Diff review: ${fileDiff.path}`),
      summary: tr(
        `${fileDiff.staged ? "已暂存" : "工作区未暂存"}变更 · +${fileDiff.additions} / -${fileDiff.deletions} 行 · 共 ${fileDiff.hunks.length} 个 Hunk`,
        `${fileDiff.staged ? "Staged" : "Unstaged"} changes · +${fileDiff.additions} / -${fileDiff.deletions} lines · ${fileDiff.hunks.length} ${fileDiff.hunks.length === 1 ? "hunk" : "hunks"}`
      ),
      createdAt: new Date().toLocaleTimeString(lang === "en" ? "en-US" : "zh-CN", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }),
      filePath: fileDiff.path,
      metadata: {
        branch: gitStatus.branch,
        scope: fileDiff.staged ? "staged" : "unstaged",
        additions: String(fileDiff.additions),
        deletions: String(fileDiff.deletions),
      },
      rawExcerpt: excerpt || tr(`（文件 ${fileDiff.path} 暂无文本 Diff 内容）`, `(No text diff available for ${fileDiff.path})`),
      suggestedPromptZh: tr(
        `请审查以下位于分支 \`${gitStatus.branch}\` 的文件 \`${fileDiff.path}\` 的 Diff 变更，重点指出潜在 Bug、边界条件、性能或类型安全隐患，并给出改进建议。`,
        `Please review the diff for \`${fileDiff.path}\` on branch \`${gitStatus.branch}\`, highlighting potential bugs, edge cases, performance issues, or type-safety concerns with concrete suggestions.`
      ),
    };
    onHandoffDiffToAi(diag);
  };

  const renderFileRow = (
    file: FileStatusEntry,
    isStagedRow: boolean,
    showClPicker = false,
    hideDir = false
  ) => {
    const isSelected = selectedFile === file.path && selectedStaged === isStagedRow;
    const code = isStagedRow
      ? file.stagedStatus || "M"
      : file.isUntracked
        ? "U"
        : file.unstagedStatus || "M";
    const badge = statusBadgeStyle(code);
    const { dir, name } = splitFilePath(file.path);
    const confirmingDiscard = !isStagedRow && confirmDiscardPath === file.path;
    const isBusy = busyPath === file.path;

    return (
      <div
        key={`${isStagedRow ? "s" : "u"}-${file.path}`}
        data-git-selected={isSelected ? "true" : undefined}
        data-git-no-expand={confirmingDiscard ? "" : undefined}
        onContextMenu={(e) => {
          e.preventDefault();
          setFileCtxMenu({
            file,
            isStaged: isStagedRow,
            x: Math.min(e.clientX, Math.max(6, window.innerWidth - 222)),
            y: Math.min(e.clientY, Math.max(6, window.innerHeight - 356)),
          });
        }}
        className="group rounded-[var(--radius-sm)] border transition-colors hover:bg-[var(--bg-hover)]"
        style={{
          backgroundColor: isSelected ? "var(--bg-selected)" : undefined,
          borderColor: isSelected ? "var(--border-default)" : "transparent",
        }}
      >
        <div className="flex items-center justify-between gap-1.5 px-2 py-1.5">
          <button
            type="button"
            onClick={() => {
              setConfirmDiscardPath(null);
              handleSelectFileSafeRef.current(file.path, isStagedRow);
            }}
            className="flex-1 min-w-0 text-left flex items-center gap-2 cursor-pointer"
            aria-label={file.path}
          >
            <span
              className="w-[18px] h-[18px] rounded-[var(--radius-xs)] flex items-center justify-center font-mono-code text-micro font-semibold shrink-0"
              style={{ backgroundColor: badge.bg, color: badge.fg }}
            >
              {badge.label}
            </span>
            <div className="min-w-0 flex-1">
              <div
                data-git-label=""
                className="font-mono-code text-footnote truncate leading-tight"
                style={{
                  color: "var(--text-primary)",
                  fontWeight: isSelected ? 600 : 500,
                }}
              >
                {name}
              </div>
              {!hideDir && dir && (
                <div data-git-dir="" className="text-caption font-mono-code text-[var(--text-muted)] truncate mt-0.5">
                  {dir}
                </div>
              )}
            </div>
          </button>

          {confirmingDiscard ? (
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleConfirmDiscard(file.path)}
                className="px-1.5 py-0.5 rounded-[var(--radius-xs)] text-caption font-medium cursor-pointer"
                style={{ backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }}
              >
                {tr("确认丢弃", "Discard")}
              </button>
              <button
                type="button"
                onClick={() => setConfirmDiscardPath(null)}
                className="px-1 py-0.5 rounded-[var(--radius-xs)] text-caption text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                {tr("取消", "Cancel")}
              </button>
            </div>
          ) : (
            <div
              data-git-row-tail=""
              className={`flex items-center gap-0.5 shrink-0 transition-opacity ${
                isSelected ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"
              }`}
            >
              {showClPicker && changelists.length > 1 && (
                <select
                  data-git-action=""
                  value={file.changelistId ?? "default"}
                  onChange={(e) => void onMoveFileToChangelist(file.path, e.target.value)}
                  className="rw-input py-0 px-1 text-micro max-w-[82px]"
                  title={tr("移动到其他变更集", "Move to changelist")}
                >
                  {changelists.map((cl) => (
                    <option key={cl.id} value={cl.id}>
                      {cl.title}
                    </option>
                  ))}
                </select>
              )}

              <button
                type="button"
                data-git-action=""
                disabled={isBusy}
                onClick={() => void handleSingleStage(file.path, isStagedRow)}
                className="p-1 rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-40"
                title={isStagedRow ? tr("取消暂存此文件", "Unstage file") : tr("暂存此文件", "Stage file")}
              >
                {isStagedRow ? (
                  <Minus className="w-3.5 h-3.5" />
                ) : (
                  <Plus className="w-3.5 h-3.5 text-[var(--status-ok)]" />
                )}
              </button>

              {!isStagedRow && (
                <button
                  type="button"
                  data-git-action=""
                  disabled={isBusy}
                  onClick={() => setConfirmDiscardPath(file.path)}
                  className="p-1 rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-[var(--status-err)] hover:bg-[var(--status-err-soft)] cursor-pointer disabled:opacity-40"
                  title={tr("丢弃此文件修改", "Discard changes")}
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    );
  };

  const renderFileCollection = (files: FileStatusEntry[], isStagedRow: boolean) => (
    <GitFileList files={files} controls={false} filter={filterQuery}
      activePath={selectedStaged === isStagedRow ? selectedFile : null}
      folderAction={(items) => (
        <button type="button" onClick={() => void handleFolderStageToggle(items, isStagedRow)}
          className="p-1.5 rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-[var(--text-primary)] opacity-0 group-hover:opacity-100 focus:opacity-100 cursor-pointer"
          title={isStagedRow ? tr("取消暂存目录中可见的文件", "Unstage visible files in folder") : tr("暂存目录中可见的文件", "Stage visible files in folder")}>
          {isStagedRow ? <Minus className="w-3 h-3" /> : <Plus className="w-3 h-3 text-[var(--status-ok)]" />}
        </button>
      )}>
      {(file, tree) => renderFileRow(file, isStagedRow, false, tree)}
    </GitFileList>
  );

  const activeFilePathParts = fileDiff ? splitFilePath(fileDiff.path) : null;

  const repoRoot = gitStatus.repoRoot || workspacePath;
  const targetKey = `${repoRoot}::${selectedFile}::${selectedStaged ? "staged" : "working"}`;
  const canEdit =
    !selectedStaged &&
    Boolean(selectedFile) &&
    !fileDiff?.isBinary &&
    !fileDeletedOnDisk;
  const isDirty = canEdit && draftContent !== savedDiskContent;

  draftStateRef.current = {
    filePath: selectedFile,
    staged: selectedStaged,
    content: draftContent,
    saved: savedDiskContent,
    deleted: fileDeletedOnDisk,
    saving: savingDraft,
    repoRoot,
  };

  useEffect(() => {
    return () => {
      if (justSavedTimerRef.current !== null) window.clearTimeout(justSavedTimerRef.current);
      if (autoSaveTimerRef.current !== null) window.clearTimeout(autoSaveTimerRef.current);
    };
  }, []);

  const handleSaveDraft = useCallback(
    async (opts?: { path?: string; content?: string; silent?: boolean }) => {
      const snap = draftStateRef.current;
      const targetPath = opts?.path ?? snap.filePath;
      const contentToWrite = opts?.content ?? snap.content;
      const root = snap.repoRoot;
      if (!targetPath || !root || snap.saving) return;
      if (opts?.silent && contentToWrite === snap.saved && targetPath === snap.filePath) return;

      if (autoSaveTimerRef.current !== null) {
        window.clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }

      setSavingDraft(true);
      try {
        await riffwaveApi.writeFileAtomic(root, targetPath, contentToWrite);
        if (draftStateRef.current.filePath === targetPath) {
          setSavedDiskContent(contentToWrite);
          setJustSaved(true);
          if (justSavedTimerRef.current !== null) window.clearTimeout(justSavedTimerRef.current);
          justSavedTimerRef.current = window.setTimeout(() => setJustSaved(false), 1200);
        }
        await onAfterFileSaved?.(targetPath);
        if (!opts?.silent) {
          notify("success", tr("已保存修改", "Changes saved"), targetPath);
        }
      } catch (err) {
        notify("error", tr("保存文件失败", "Failed to save file"), err instanceof Error ? err.message : String(err));
      } finally {
        setSavingDraft(false);
      }
    },
    [notify, onAfterFileSaved, tr]
  );

  // Load real full-file contents for Monaco inline editable Diff
  useEffect(() => {
    if (!selectedFile || !repoRoot || fileDiff?.isBinary) {
      loadedTargetKeyRef.current = "";
      setOrigContent("");
      setSavedDiskContent("");
      setDraftContent("");
      setFileDeletedOnDisk(false);
      return;
    }

    const sameTarget = loadedTargetKeyRef.current === targetKey;
    // Never overwrite user's active dirty draft when background refresh triggers
    if (
      sameTarget &&
      !draftStateRef.current.staged &&
      draftStateRef.current.content !== draftStateRef.current.saved
    ) {
      return;
    }

    let cancelled = false;
    if (!sameTarget) setLoadingTexts(true);

    const run = async () => {
      if (!selectedStaged) {
        const [origRes, diskRes] = await Promise.allSettled([
          riffwaveApi.gitShowFile(repoRoot, "", selectedFile),
          riffwaveApi.readFullFileText(repoRoot, selectedFile),
        ]);
        if (cancelled) return;
        const orig = origRes.status === "fulfilled" && origRes.value !== null ? origRes.value : "";
        if (diskRes.status === "fulfilled") {
          const text = diskRes.value.content ?? "";
          setOrigContent((prev) => (prev === orig ? prev : orig));
          if (
            !sameTarget ||
            draftStateRef.current.content === draftStateRef.current.saved
          ) {
            setSavedDiskContent((prev) => (prev === text ? prev : text));
            setDraftContent((prev) => (prev === text ? prev : text));
          }
          setFileDeletedOnDisk(false);
        } else {
          setOrigContent((prev) => (prev === orig ? prev : orig));
          setSavedDiskContent((prev) => (prev === "" ? prev : ""));
          setDraftContent((prev) => (prev === "" ? prev : ""));
          setFileDeletedOnDisk(true);
        }
      } else {
        const [headRes, indexRes] = await Promise.allSettled([
          riffwaveApi.gitShowFile(repoRoot, "HEAD", selectedFile),
          riffwaveApi.gitShowFile(repoRoot, "", selectedFile),
        ]);
        if (cancelled) return;
        const headText = headRes.status === "fulfilled" && headRes.value !== null ? headRes.value : "";
        const indexText = indexRes.status === "fulfilled" && indexRes.value !== null ? indexRes.value : "";
        setOrigContent((prev) => (prev === headText ? prev : headText));
        setSavedDiskContent((prev) => (prev === indexText ? prev : indexText));
        setDraftContent((prev) => (prev === indexText ? prev : indexText));
        setFileDeletedOnDisk(false);
      }
      loadedTargetKeyRef.current = targetKey;
    };

    void run().finally(() => {
      if (!cancelled && !sameTarget) setLoadingTexts(false);
    });

    return () => {
      cancelled = true;
    };
  }, [fileDiff?.additions, fileDiff?.deletions, fileDiff?.isBinary, repoRoot, selectedFile, selectedStaged, targetKey]);

  // Real-time external disk sync on focus/visibility (eliminates wasteful 1.5s full-file polling)
  const origContentRef = useRef(origContent);
  origContentRef.current = origContent;
  useEffect(() => {
    if (!isVisible || selectedStaged || !selectedFile || !repoRoot || fileDiff?.isBinary) return;
    let cancelled = false;
    let checking = false;

    const syncFromDisk = async () => {
      if (checking || cancelled || draftStateRef.current.saving) return;
      if (draftStateRef.current.content !== draftStateRef.current.saved) return;
      checking = true;
      try {
        const [origRes, diskRes] = await Promise.allSettled([
          riffwaveApi.gitShowFile(repoRoot, "", selectedFile),
          riffwaveApi.readFullFileText(repoRoot, selectedFile),
        ]);
        if (cancelled) return;
        const nextOrig = origRes.status === "fulfilled" && origRes.value !== null ? origRes.value : "";
        if (diskRes.status === "fulfilled") {
          const nextDisk = diskRes.value.content ?? "";
          if (nextOrig !== origContentRef.current) setOrigContent(nextOrig);
          if (nextDisk !== draftStateRef.current.saved) {
            setSavedDiskContent(nextDisk);
            setDraftContent(nextDisk);
            setFileDeletedOnDisk(false);
          }
        }
      } finally {
        checking = false;
      }
    };

    const onFocus = () => void syncFromDisk();
    const onVis = () => {
      if (!document.hidden) void syncFromDisk();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVis);

    return () => {
      cancelled = true;
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [fileDiff?.isBinary, isVisible, repoRoot, selectedFile, selectedStaged]);

  // Auto-save: afterDelay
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

  // Auto-save: onWindowChange
  useEffect(() => {
    if (preferences.autoSave !== "onWindowChange") return;
    const onBlur = () => {
      const snap = draftStateRef.current;
      if (!snap.staged && !snap.deleted && snap.content !== snap.saved) {
        void handleSaveDraft({ silent: true });
      }
    };
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [handleSaveDraft, preferences.autoSave]);

  const handleSelectFileSafe = useCallback(
    (nextPath: string, nextStaged: boolean) => {
      const snap = draftStateRef.current;
      if (
        preferences.autoSave !== "off" &&
        !snap.staged &&
        !snap.deleted &&
        snap.content !== snap.saved &&
        (nextPath !== snap.filePath || nextStaged !== snap.staged)
      ) {
        void handleSaveDraft({ path: snap.filePath, content: snap.content, silent: true });
      }
      onSelectFile(nextPath, nextStaged);
    },
    [handleSaveDraft, onSelectFile, preferences.autoSave]
  );
  handleSelectFileSafeRef.current = handleSelectFileSafe;

  const unifiedHunkActions = useMemo(
    () =>
      fileDiff && !fileDiff.isBinary && fileDiff.hunks.length > 0
        ? {
            hunks: fileDiff.hunks,
            staged: selectedStaged,
            disabled: isDirty || savingDraft,
            onStageHunk: (hunkIdx: number) => onStageHunk(fileDiff.path, hunkIdx, selectedStaged),
            onStageSelectedLines: (hunkIdx: number, lineIndices: number[]) =>
              onStageLines(fileDiff.path, hunkIdx, lineIndices, selectedStaged),
          }
        : undefined,
    [fileDiff, isDirty, onStageHunk, onStageLines, savingDraft, selectedStaged]
  );

  // Keyboard shortcuts: Alt+Up / Alt+Down or F7 / Shift+F7
  useEffect(() => {
    if (!isVisible || fullscreenDiffOpen || diffBlockNav.total === 0) return;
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
  }, [diffBlockNav.total, fullscreenDiffOpen, isVisible]);

  const activeScopeList = useGitFileOrder(selectedStaged ? visibleStaged : visibleUnstaged);
  const activeScopeIdx = activeScopeList.findIndex((f) => f.path === selectedFile);
  const stepScopeFile = (delta: -1 | 1) => {
    if (activeScopeList.length === 0) return;
    const start = activeScopeIdx < 0 && delta < 0 ? 0 : activeScopeIdx;
    const next = (start + delta + activeScopeList.length) % activeScopeList.length;
    handleSelectFileSafe(activeScopeList[next].path, selectedStaged);
  };

  return (
    <div className="flex-1 flex min-h-0 min-w-0 overflow-hidden relative">
      {leftPaneOpen && (
        <aside
          className="relative shrink-0 border-r flex flex-col min-h-0"
          style={{
            width: paneWidth,
            backgroundColor: "var(--bg-panel)",
            borderColor: "var(--border-subtle)",
          }}
          aria-label={tr("工作区变更文件与提交面板", "Working changes and commit panel")}
        >
          {/* Mode Switcher + Tree/Flat Toggle */}
          <div
            className="px-2.5 py-2 border-b flex items-center justify-between gap-1.5 shrink-0"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            <div
              className="flex items-center p-0.5 rounded-[var(--radius-sm)] border flex-1"
              style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
            >
              <button
                type="button"
                onClick={() => {
                  setListMode("staging");
                  setActiveClCommitId(null);
                }}
                className="flex-1 py-1 rounded-[var(--radius-xs)] text-caption text-center cursor-pointer"
                style={
                  listMode === "staging"
                    ? { backgroundColor: "var(--bg-elevated)", color: "var(--text-primary)", fontWeight: 600 }
                    : { color: "var(--text-muted)" }
                }
              >
                {tr("暂存分区", "Staging")}
              </button>
              <button
                type="button"
                onClick={() => setListMode("changelists")}
                className="flex-1 py-1 rounded-[var(--radius-xs)] text-caption text-center cursor-pointer flex items-center justify-center gap-1"
                style={
                  listMode === "changelists"
                    ? { backgroundColor: "var(--bg-elevated)", color: "var(--text-primary)", fontWeight: 600 }
                    : { color: "var(--text-muted)" }
                }
              >
                <FolderKanban className="w-3 h-3" />
                <span>{tr(`变更集 (${changelists.length})`, `Changelists (${changelists.length})`)}</span>
              </button>
            </div>

            <GitTreeToggle />
            {listMode === "changelists" && (
              <button
                type="button"
                onClick={() => setAddingCl((v) => !v)}
                className="rw-btn p-1"
                title={tr("新建变更集 (Changelist)", "New changelist")}
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {listMode === "changelists" && addingCl && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const title = newClTitle.trim();
                if (!title) return;
                setNewClTitle("");
                setAddingCl(false);
                void onCreateChangelist(title);
              }}
              className="px-2.5 py-2 border-b flex items-center gap-1.5 shrink-0"
              style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-inset)" }}
            >
              <input
                autoFocus
                type="text"
                value={newClTitle}
                onChange={(e) => setNewClTitle(e.target.value)}
                placeholder={tr("新变更集名称（如：Auth 重构）", "Changelist name (e.g. Auth refactor)")}
                className="rw-input flex-1 py-1 text-footnote"
              />
              <button type="submit" disabled={!newClTitle.trim()} className="rw-btn rw-btn-primary py-1 px-2 text-caption">
                {tr("创建", "Create")}
              </button>
            </form>
          )}

          {gitStatus.files.length > 4 && (
            <div className="px-2.5 pt-2 pb-1 shrink-0">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={fileFilter}
                  onChange={(e) => setFileFilter(e.target.value)}
                  placeholder={tr(`筛选 ${gitStatus.files.length} 个变更文件...`, `Filter ${gitStatus.files.length} changed files...`)}
                  className="rw-input w-full pl-7 pr-7 py-1 text-footnote"
                />
                {fileFilter && (
                  <button
                    type="button"
                    onClick={() => setFileFilter("")}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
            </div>
          )}

          {/* File List */}
          <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-2.5 space-y-3">
            {conflictedFiles.length > 0 && (
              <div
                className="rounded-[var(--radius-sm)] border p-2.5 space-y-2"
                style={{
                  backgroundColor: "var(--status-err-soft)",
                  borderColor: "var(--border-default)",
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-footnote font-semibold text-[var(--status-err)] flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    {tr(
                      `${conflictedFiles.length} 个合并冲突`,
                      `${conflictedFiles.length} merge ${conflictedFiles.length === 1 ? "conflict" : "conflicts"}`
                    )}
                  </span>
                  <button
                    type="button"
                    onClick={() => onOpenConflicts(conflictedFiles[0]?.path)}
                    className="rw-btn text-caption py-0.5 px-2"
                  >
                    <GitMerge className="w-3 h-3" />
                    {tr("3-Way 合并", "3-Way Merge")}
                  </button>
                </div>
                <div className="space-y-1">
                  <GitFileList files={conflictedFiles} controls={false}>
                  {(cf, tree) => (
                    <div
                      key={cf.path}
                      className="rounded-[var(--radius-xs)] px-1.5 py-1 flex items-center justify-between gap-1 hover:bg-[var(--bg-hover)]"
                    >
                      <button
                        type="button"
                        onClick={() => onOpenConflicts(cf.path)}
                        className="flex-1 min-w-0 text-left font-mono-code text-caption text-[var(--text-primary)] truncate cursor-pointer"
                        aria-label={cf.path}
                      >
                        {tree ? splitFilePath(cf.path).name : cf.path}
                      </button>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => void onAcceptConflictSide(cf.path, false)}
                          className="px-1.5 py-0.5 rounded text-micro font-medium cursor-pointer"
                          style={{ backgroundColor: "var(--bg-elevated)", color: "var(--accent-cyan)" }}
                          title={tr("直接采用本地分支 (Ours) 版本并标记已解决", "Accept Ours and mark resolved")}
                        >
                          Ours
                        </button>
                        <button
                          type="button"
                          onClick={() => void onAcceptConflictSide(cf.path, true)}
                          className="px-1.5 py-0.5 rounded text-micro font-medium cursor-pointer"
                          style={{ backgroundColor: "var(--bg-elevated)", color: "var(--accent-violet)" }}
                          title={tr("直接采用远端/合入 (Theirs) 版本并标记已解决", "Accept Theirs and mark resolved")}
                        >
                          Theirs
                        </button>
                      </div>
                    </div>
                  )}
                  </GitFileList>
                </div>
              </div>
            )}

            {gitStatus.files.length === 0 ? (
              <div className="py-10 px-3 text-center space-y-1.5">
                <CheckCheck className="w-6 h-6 mx-auto text-[var(--status-ok)] opacity-85" />
                <div className="text-body-sm font-medium text-[var(--text-secondary)]">
                  {tr("工作区干净", "Working tree clean")}
                </div>
                <div className="text-footnote text-[var(--text-muted)] leading-relaxed">
                  {tr("当前分支", "No uncommitted changes on")}{" "}
                  <code className="font-mono-code text-[var(--text-secondary)]">{gitStatus.branch}</code>
                  {tr(" 暂无未提交改动。", ".")}
                </div>
              </div>
            ) : listMode === "staging" ? (
              <>
                <section className="space-y-1">
                  <div className="px-1.5 py-0.5 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <span className="text-caption font-semibold text-[var(--text-secondary)]">{tr("已暂存", "Staged")}</span>
                      <span
                        className="px-1.5 py-0 rounded-full text-micro font-mono-code font-semibold tabular-nums leading-[16px]"
                        style={{
                          backgroundColor: stagedFiles.length > 0 ? "var(--status-ok-soft)" : "var(--bg-inset)",
                          color: stagedFiles.length > 0 ? "var(--status-ok)" : "var(--text-muted)",
                        }}
                      >
                        {visibleStaged.length}
                      </span>
                    </div>
                    {stagedFiles.length > 0 && (
                      <button
                        type="button"
                        disabled={batchBusy !== null}
                        onClick={() => void handleBatchAction("unstage")}
                        className="text-caption text-[var(--text-muted)] hover:text-[var(--text-primary)] flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-45"
                      >
                        <Undo2 className="w-3 h-3" />
                        <span>{batchBusy === "unstage" ? tr("处理中...", "Working...") : tr("全部取消", "Unstage all")}</span>
                      </button>
                    )}
                  </div>

                  {visibleStaged.length === 0 ? (
                    <div className="px-2 py-1.5 text-caption text-[var(--text-muted)]">
                      {filterQuery ? tr("无匹配的已暂存文件", "No matching staged files") : tr("暂无已暂存文件", "No staged files")}
                    </div>
                  ) : (
                    renderFileCollection(visibleStaged, true)
                  )}
                </section>

                <section
                  className="space-y-1 pt-2.5 border-t"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  <div className="px-1.5 py-0.5 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <span className="text-caption font-semibold text-[var(--text-secondary)]">{tr("未暂存", "Unstaged")}</span>
                      <span
                        className="px-1.5 py-0 rounded-full text-micro font-mono-code font-semibold tabular-nums leading-[16px]"
                        style={{
                          backgroundColor: unstagedFiles.length > 0 ? "var(--status-warn-soft)" : "var(--bg-inset)",
                          color: unstagedFiles.length > 0 ? "var(--status-warn)" : "var(--text-muted)",
                        }}
                      >
                        {visibleUnstaged.length}
                      </span>
                    </div>
                    {unstagedFiles.length > 0 && (
                      <button
                        type="button"
                        disabled={batchBusy !== null}
                        onClick={() => void handleBatchAction("stage")}
                        className="text-caption text-[var(--text-muted)] hover:text-[var(--status-ok)] flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-45"
                      >
                        <Plus className="w-3 h-3" />
                        <span>{batchBusy === "stage" ? tr("处理中...", "Working...") : tr("全部暂存", "Stage all")}</span>
                      </button>
                    )}
                  </div>

                  {visibleUnstaged.length === 0 ? (
                    <div className="px-2 py-1.5 text-caption text-[var(--text-muted)]">
                      {filterQuery ? tr("无匹配的未暂存文件", "No matching unstaged files") : tr("暂无未暂存改动", "No unstaged changes")}
                    </div>
                  ) : (
                    renderFileCollection(visibleUnstaged, false)
                  )}
                </section>
              </>
            ) : (
              <div className="space-y-3">
                {changelists.map((cl) => {
                  const entries = cl.files
                    .map((p) => fileByPath.get(p))
                    .filter((f): f is FileStatusEntry => Boolean(f))
                    .filter((f) => !filterQuery || f.path.toLowerCase().includes(filterQuery));
                  const isCommitTarget = activeClCommitId === cl.id;

                  return (
                    <section
                      key={cl.id}
                      className="rounded-[var(--radius-sm)] border p-1.5 space-y-1"
                      style={{
                        borderColor: isCommitTarget ? "var(--accent-primary)" : "var(--border-subtle)",
                        backgroundColor: isCommitTarget ? "var(--bg-selected)" : "var(--bg-elevated)",
                      }}
                    >
                      <div className="px-1 py-0.5 flex items-center justify-between gap-1.5">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-footnote font-semibold text-[var(--text-primary)] truncate">
                            {cl.title}
                          </span>
                          <span className="font-mono-code text-micro text-[var(--text-muted)] tabular-nums">
                            {entries.length}
                          </span>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => setActiveClCommitId((cur) => (cur === cl.id ? null : cl.id))}
                            className="px-1.5 py-0.5 rounded-[var(--radius-xs)] text-micro cursor-pointer"
                            style={
                              isCommitTarget
                                ? { backgroundColor: "var(--accent-primary-soft)", color: "var(--accent-primary)", fontWeight: 600 }
                                : { backgroundColor: "var(--bg-inset)", color: "var(--text-secondary)" }
                            }
                          >
                            {isCommitTarget ? tr("已选为提交目标", "Commit target") : tr("仅提交此集", "Commit only")}
                          </button>
                          {!cl.isDefault && (
                            <button
                              type="button"
                              onClick={() => void onDeleteChangelist(cl.id)}
                              className="p-0.5 text-[var(--text-muted)] hover:text-[var(--status-err)] cursor-pointer"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                      </div>

                      {entries.length === 0 ? (
                        <div className="px-2 py-1 text-caption text-[var(--text-muted)]">{tr("暂无文件", "No files")}</div>
                      ) : (
                        <div className="space-y-0.5">
                          <GitFileList files={entries} activePath={selectedFile} controls={false}>
                            {(f, tree) => renderFileRow(f, Boolean(f.stagedStatus && !f.unstagedStatus), true, tree)}
                          </GitFileList>
                        </div>
                      )}
                    </section>
                  );
                })}
              </div>
            )}
          </div>

          {/* BOTTOM ANCHORED COMMIT COMPOSER */}
          <div
            className="p-2.5 border-t space-y-2 shrink-0"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-caption font-medium text-[var(--text-muted)] truncate">
                {activeCl
                  ? tr(`仅提交变更集：${activeCl.title}`, `Commit changelist: ${activeCl.title}`)
                  : tr("提交暂存区变更", "Commit staged changes")}
              </span>
              <button
                type="button"
                disabled={generatingMsg || gitStatus.files.length === 0}
                onClick={() => void handleGenerateAiMessage()}
                className="flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-caption font-medium text-[var(--accent-primary)] hover:bg-[var(--accent-primary-soft)] cursor-pointer disabled:opacity-45"
              >
                <Wand2 className={`w-3 h-3 ${generatingMsg ? "animate-spin" : ""}`} />
                <span>{generatingMsg ? tr("生成中...", "Generating...") : tr("AI 生成说明", "AI message")}</span>
              </button>
            </div>

            <div className="relative">
              <input
                type="text"
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !isImeComposing(e)) {
                    e.preventDefault();
                    void handleSubmitCommit(false);
                  }
                }}
                placeholder={tr("提交标题（如 feat: 优化 Diff 渲染）", "Commit summary (e.g. feat: improve diff rendering)")}
                className="rw-input w-full pr-9 text-footnote"
              />
              {subject.length > 0 && (
                <span
                  className="absolute right-2 top-1/2 -translate-y-1/2 font-mono-code text-micro tabular-nums pointer-events-none"
                  style={{ color: subject.length > 72 ? "var(--status-warn)" : "var(--text-muted)" }}
                >
                  {subject.length}
                </span>
              )}
            </div>

            <textarea
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !isImeComposing(e)) {
                  e.preventDefault();
                  void handleSubmitCommit(false);
                }
              }}
              placeholder={tr("补充说明（可选，Ctrl + Enter 提交）...", "Description (optional, Ctrl + Enter to commit)...")}
              className="rw-input w-full resize-none text-footnote leading-snug"
            />

            <div className="flex items-center justify-between gap-1.5 flex-wrap">
              {!activeCl ? (
                <label className="flex items-center gap-1.5 text-footnote text-[var(--text-secondary)] cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={amendMode}
                    onChange={(e) => handleToggleAmend(e.target.checked)}
                    className="rounded cursor-pointer"
                  />
                  <span>Amend</span>
                </label>
              ) : (
                <button
                  type="button"
                  onClick={() => setActiveClCommitId(null)}
                  className="text-caption text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  {tr("取消变更集限定", "Clear changelist")}
                </button>
              )}

              <div className="flex items-center gap-1 ml-auto">
                <button
                  type="button"
                  disabled={!canCommit}
                  onClick={() => void handleSubmitCommit(false)}
                  className="rw-btn rw-btn-primary py-1 px-2.5 text-footnote"
                >
                  <GitCommitHorizontal className="w-3.5 h-3.5" />
                  <span>
                    {committing
                      ? tr("提交中...", "Committing...")
                      : activeCl
                        ? tr(`提交集 (${activeCl.files.length})`, `Commit (${activeCl.files.length})`)
                        : amendMode
                          ? `Amend (${stagedFiles.length})`
                          : tr(`提交 (${stagedFiles.length})`, `Commit (${stagedFiles.length})`)}
                  </span>
                </button>
                {!activeCl && (
                  <button
                    type="button"
                    disabled={!canCommit}
                    onClick={() => void handleSubmitCommit(true)}
                    className="rw-btn py-1 px-2 text-footnote"
                    title={tr("提交并立即 Push 推送至远端", "Commit and push")}
                  >
                    <CloudUpload className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                  </button>
                )}
              </div>
            </div>
          </div>

          <div
            onPointerDown={(e) => {
              e.preventDefault();
              dragStartRef.current = { x: e.clientX, width: paneWidth };
              setResizing(true);
            }}
            className="absolute top-0 right-[-3px] bottom-0 w-[6px] cursor-col-resize z-20"
            aria-hidden="true"
          >
            <div
              className="mx-auto w-[2px] h-full transition-colors"
              style={{ backgroundColor: resizing ? "var(--accent-primary)" : "transparent" }}
            />
          </div>
        </aside>
      )}

      {/* RIGHT WIDE DIFF CANVAS */}
      <section
        className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden"
        style={{ backgroundColor: "var(--bg-canvas)" }}
      >
        {selectedFile && fileDiff ? (
          <>
            <div
              className="h-10 px-4 border-b flex items-center justify-between gap-2 shrink-0 rw-scroll-x"
              style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
            >
              <div className="flex items-center gap-2 min-w-0">
                {activeScopeList.length > 1 && (
                  <div
                    className="flex items-center rounded-[var(--radius-xs)] border overflow-hidden shrink-0"
                    style={{ borderColor: "var(--border-default)", backgroundColor: "var(--bg-elevated)" }}
                  >
                    <button
                      type="button"
                      onClick={() => stepScopeFile(-1)}
                      className="p-1 hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
                      title={tr("上一个变更文件", "Previous file")}
                    >
                      <ChevronLeft className="w-3.5 h-3.5" />
                    </button>
                    <span
                      className="px-1.5 font-mono-code text-caption text-[var(--text-muted)] tabular-nums border-x"
                      style={{ borderColor: "var(--border-subtle)" }}
                    >
                      {activeScopeIdx >= 0 ? activeScopeIdx + 1 : 0}/{activeScopeList.length}
                    </span>
                    <button
                      type="button"
                      onClick={() => stepScopeFile(1)}
                      className="p-1 hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
                      title={tr("下一个变更文件", "Next file")}
                    >
                      <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
                <FileCode2 className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
                <div className="font-mono-code text-body-sm truncate selectable" title={fileDiff.path}>
                  {activeFilePathParts?.dir && (
                    <span className="text-[var(--text-muted)]">{activeFilePathParts.dir}/</span>
                  )}
                  <span className="font-semibold text-[var(--text-primary)]">
                    {activeFilePathParts?.name}
                  </span>
                </div>
                <span
                  className="rw-badge text-caption shrink-0"
                  style={
                    fileDiff.staged
                      ? { backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }
                      : { backgroundColor: "var(--status-warn-soft)", color: "var(--status-warn)" }
                  }
                >
                  {fileDiff.staged ? tr("已暂存", "Staged") : tr("未暂存", "Unstaged")}
                </span>
                <div className="flex items-center gap-1.5 font-mono-code text-caption tabular-nums shrink-0">
                  <span className="text-[var(--status-ok)]">+{fileDiff.additions}</span>
                  <span className="text-[var(--status-err)]">-{fileDiff.deletions}</span>
                </div>

                {!fileDiff.isBinary && (
                  selectedStaged ? (
                    <span
                      className="rw-badge text-micro shrink-0"
                      style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-muted)" }}
                      title={tr("暂存区快照只读；如需编辑请切换至未暂存视图", "Staged snapshot is read-only; switch to Unstaged to edit")}
                    >
                      {tr("暂存区只读", "Staged (read-only)")}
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
                        onClick={() => void handleSaveDraft()}
                        className="rw-btn rw-btn-primary py-0.5 px-2 text-caption"
                        title={tr("保存修改到磁盘 (Ctrl+S)", "Save changes to disk (Ctrl+S)")}
                      >
                        <Save className="w-3 h-3" />
                        <span>{savingDraft ? tr("保存中", "Saving") : tr("保存", "Save")}</span>
                      </button>
                      <button
                        type="button"
                        disabled={savingDraft}
                        onClick={() => setDraftContent(savedDiskContent)}
                        className="rw-btn py-0.5 px-2 text-caption"
                        title={tr("放弃当前未保存编辑，恢复磁盘内容", "Discard unsaved edits and reload from disk")}
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>{tr("撤销", "Revert")}</span>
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
                  ) : canEdit ? (
                    <span className="hidden 2xl:inline text-caption text-[var(--text-muted)] shrink-0">
                      {tr("点击右侧直接编辑", "Click right pane to edit")}
                    </span>
                  ) : null
                )}
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                {/* ↑ ↓ Jump to Previous / Next Diff Change Block */}
                {diffBlockNav.total > 0 && (
                  <div
                    className="flex items-center rounded-[var(--radius-xs)] border overflow-hidden shrink-0"
                    style={{ borderColor: "var(--border-default)", backgroundColor: "var(--bg-elevated)" }}
                    title={tr("跳转上一处/下一处差异 (Alt+↑ / Alt+↓ 或 F7)", "Previous/Next diff (Alt+↑ / Alt+↓ or F7)")}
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

                {/* Ignore Whitespace (-w) & Context Lines */}
                <button
                  type="button"
                  onClick={() =>
                    onDiffOptionsChange({
                      ...diffOptions,
                      ignoreWhitespace: !diffOptions.ignoreWhitespace,
                    })
                  }
                  className="rw-btn py-1 px-2 text-caption font-mono-code"
                  style={
                    diffOptions.ignoreWhitespace
                      ? { backgroundColor: "var(--bg-selected)", color: "var(--accent-primary)" }
                      : undefined
                  }
                  title={tr("忽略空白符差异 (git diff -w)", "Ignore whitespace (git diff -w)")}
                >
                  -w
                </button>

                <select
                  value={diffOptions.contextLines}
                  onChange={(e) =>
                    onDiffOptionsChange({
                      ...diffOptions,
                      contextLines: Number(e.target.value),
                    })
                  }
                  className="rw-input py-0.5 px-1.5 text-caption"
                  title={tr("Diff 上下文行数", "Diff context lines")}
                >
                  <option value={3}>{tr("折叠未改动", "Fold unchanged")}</option>
                  <option value={10}>{tr("10行上下文", "10 context lines")}</option>
                  <option value={5000}>{tr("全文件", "Full file")}</option>
                </select>

                <div
                  className="flex items-center p-0.5 rounded-[var(--radius-sm)] border"
                  style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
                >
                  <button
                    type="button"
                    onClick={() => setDiffMode("unified")}
                    className="p-1 rounded-[var(--radius-xs)] cursor-pointer"
                    style={
                      diffMode === "unified"
                        ? { backgroundColor: "var(--bg-elevated)", color: "var(--text-primary)" }
                        : { color: "var(--text-muted)" }
                    }
                    title={tr("单栏 Unified 视图", "Unified view")}
                  >
                    <Rows2 className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setDiffMode("split")}
                    className="p-1 rounded-[var(--radius-xs)] cursor-pointer"
                    style={
                      diffMode === "split"
                        ? { backgroundColor: "var(--bg-elevated)", color: "var(--text-primary)" }
                        : { color: "var(--text-muted)" }
                    }
                    title={tr("左右并排对比 (Split)", "Side-by-side diff")}
                  >
                    <Columns2 className="w-3.5 h-3.5" />
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => setSoftWrap((v) => !v)}
                  className="rw-btn py-1 px-2 text-caption"
                  style={
                    softWrap
                      ? { backgroundColor: "var(--bg-selected)", color: "var(--accent-primary)" }
                      : undefined
                  }
                  title={
                    softWrap
                      ? tr("已开启自动换行（点击切换为单行横向滚动）", "Word wrap on (click for horizontal scroll)")
                      : tr("单行横向滚动（点击开启自动换行）", "Horizontal scroll (click for word wrap)")
                  }
                >
                  <WrapText className="w-3.5 h-3.5" />
                </button>

                <button
                  type="button"
                  onClick={() => void onExportWorkingPatch(selectedStaged)}
                  className="rw-btn py-1 px-2 text-caption"
                  title={tr("复制当前暂存区/工作区统一补丁 (.patch)", "Copy patch (.patch)")}
                >
                  <FileDiff className="w-3 h-3" />
                  <span className="hidden 2xl:inline">{tr("复制补丁", "Copy patch")}</span>
                </button>

                <button
                  type="button"
                  onClick={() => onOpenFileHistory(fileDiff.path, "history")}
                  className="rw-btn py-1 px-2 text-caption"
                  title={tr("查看文件提交历史", "File history")}
                >
                  <History className="w-3 h-3" />
                </button>

                <button
                  type="button"
                  onClick={() => onOpenFileHistory(fileDiff.path, "blame")}
                  className="rw-btn py-1 px-2 text-caption"
                  title={tr("逐行 Blame 追溯", "Git Blame")}
                >
                  <ListTree className="w-3 h-3" />
                </button>

                <button
                  type="button"
                  disabled={busyPath === fileDiff.path}
                  onClick={() => void handleSingleStage(fileDiff.path, selectedStaged)}
                  className="rw-btn py-1 px-2.5 text-footnote"
                >
                  {selectedStaged ? (
                    <>
                      <RotateCcw className="w-3 h-3" />
                      <span>{tr("取消暂存", "Unstage")}</span>
                    </>
                  ) : (
                    <>
                      <Check className="w-3 h-3 text-[var(--status-ok)]" />
                      <span>{tr("暂存", "Stage")}</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => setFullscreenDiffOpen(true)}
                  className="rw-btn py-1 px-2 text-caption"
                  title={tr("全屏窗口沉浸式查看/暂存此 Diff", "Fullscreen diff")}
                >
                  <Maximize2 className="w-3 h-3" />
                </button>

                <button
                  type="button"
                  onClick={handleReviewDiffWithAi}
                  disabled={fileDiff.isBinary || fileDiff.hunks.length === 0}
                  className="rw-btn rw-btn-primary py-1 px-2.5 text-footnote"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span className="hidden xl:inline">{tr("AI 审查", "AI Review")}</span>
                </button>
              </div>
            </div>

            {!fileDiff.isBinary ? (
              <div className="flex-1 min-h-0 min-w-0 flex overflow-hidden">
                {loadingTexts && loadedTargetKeyRef.current !== targetKey ? (
                  <div className="flex-1 p-5 space-y-2.5">
                    <Skeleton height={14} width="45%" />
                    <Skeleton height={14} width="72%" />
                    <Skeleton height={14} width="60%" />
                    <Skeleton height={14} width="80%" />
                  </div>
                ) : (
                  <Suspense
                    fallback={
                      <div className="flex-1 p-5 space-y-2.5">
                        <Skeleton height={14} width="45%" />
                        <Skeleton height={14} width="72%" />
                        <Skeleton height={14} width="60%" />
                      </div>
                    }
                  >
                    <LazyRiffDiffView
                      ref={monacoDiffRef}
                      modelKey={targetKey}
                      filePath={fileDiff.path}
                      original={origContent}
                      modified={draftContent}
                      sideBySide={diffMode === "split"}
                      wordWrap={softWrap}
                      ignoreTrimWhitespace={diffOptions.ignoreWhitespace}
                      contextLines={diffOptions.contextLines}
                      readOnly={!canEdit}
                      leftTitle={selectedStaged ? tr("HEAD（上次提交）", "HEAD (Last commit)") : tr("暂存区 / HEAD（旧）", "Index / HEAD (Before)")}
                      rightTitle={selectedStaged ? tr("待提交（暂存区）", "Staged (Index)") : tr("工作区（当前修改）", "Working Tree (After)")}
                      hunkActions={unifiedHunkActions}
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
                    <code className="font-mono-code">{fileDiff.path}</code>{" "}
                    {tr("为二进制文件，无法进行文本行级对比。", "is a binary file and cannot be diffed as text.")}
                  </div>
                </div>
              </div>
            )}
          </>
        ) : (
          <div className="flex-1 flex items-center justify-center p-8 text-center">
            <div className="space-y-2 max-w-[360px]">
              <FileCode2 className="w-7 h-7 mx-auto text-[var(--text-muted)]" />
              <div className="text-body-sm font-medium text-[var(--text-secondary)]">
                {gitStatus.files.length === 0
                  ? tr("工作区干净，暂无待审查差异", "Working tree clean — no diff to review")
                  : tr("选择左侧任意文件查看词级高亮 Diff", "Select a file on the left to inspect its diff")}
              </div>
              <div className="text-footnote text-[var(--text-muted)] leading-relaxed">
                {tr(
                  "支持目录树/变更集视图、行级与块级暂存、词级内联差异高亮、-w 忽略空白、单文件贮藏与右键快速忽略。",
                  "Supports tree/changelist views, hunk & line staging, word-level diff, -w whitespace ignore, per-file stash, and quick ignore."
                )}
              </div>
            </div>
          </div>
        )}
      </section>

      {/* FULLSCREEN WORKING DIFF MODAL */}
      <dialog
        ref={fullscreenDialogRef}
        onCancel={(e) => {
          e.preventDefault();
          setFullscreenDiffOpen(false);
        }}
        onClick={(e) => {
          if (e.target === fullscreenDialogRef.current) setFullscreenDiffOpen(false);
        }}
        className="rw-dialog w-[95vw] h-[90vh] p-0 rounded-[var(--radius-lg)] border overflow-hidden"
        style={{
          backgroundColor: "var(--bg-panel)",
          borderColor: "var(--border-default)",
          color: "var(--text-primary)",
        }}
      >
        <div className="h-full flex flex-col min-h-0">
          <div
            className="h-11 px-4 border-b flex items-center justify-between gap-2 shrink-0"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
          >
            <div className="flex items-center gap-2 min-w-0">
              <FileCode2 className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
              <span className="font-mono-code text-body-sm font-semibold truncate">
                {fileDiff?.path}
              </span>
              {fileDiff && (
                <span className="font-mono-code text-caption tabular-nums">
                  <span className="text-[var(--status-ok)]">+{fileDiff.additions}</span>{" "}
                  <span className="text-[var(--status-err)]">-{fileDiff.deletions}</span>
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setFullscreenDiffOpen(false)}
              className="rw-btn py-1 px-2.5 text-footnote"
            >
              <X className="w-3.5 h-3.5" />
              <span>{tr("关闭全屏 (Esc)", "Close (Esc)")}</span>
            </button>
          </div>
          {fullscreenDiffOpen && (
            fileDiff && !fileDiff.isBinary ? (
              <div className="flex-1 min-h-0 min-w-0 flex overflow-hidden" style={{ backgroundColor: "var(--bg-canvas)" }}>
                <Suspense
                  fallback={
                    <div className="flex-1 p-5 space-y-2.5">
                      <Skeleton height={14} width="45%" />
                      <Skeleton height={14} width="72%" />
                    </div>
                  }
                >
                  <LazyRiffDiffView
                    modelKey={`${targetKey}::fullscreen`}
                    filePath={fileDiff.path}
                    original={origContent}
                    modified={draftContent}
                    sideBySide={diffMode === "split"}
                    wordWrap={softWrap}
                    ignoreTrimWhitespace={diffOptions.ignoreWhitespace}
                    contextLines={diffOptions.contextLines}
                  readOnly={!canEdit}
                  leftTitle={selectedStaged ? tr("HEAD（上次提交）", "HEAD (Last commit)") : tr("暂存区 / HEAD（旧）", "Index / HEAD (Before)")}
                  rightTitle={selectedStaged ? tr("待提交（暂存区）", "Staged (Index)") : tr("工作区（当前修改）", "Working Tree (After)")}
                  hunkActions={unifiedHunkActions}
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
                />
              </Suspense>
            </div>
          ) : (
            <div className="flex-1 flex items-center justify-center p-6 text-footnote text-[var(--text-muted)]">
              {tr("二进制文件或暂无可对比差异。", "Binary file or no text diff available.")}
            </div>
          ))}
        </div>
      </dialog>

      {/* FILE ROW CONTEXT MENU */}
      {fileCtxMenu && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          className="fixed z-50 w-[216px] max-h-[min(350px,90vh)] overflow-y-auto rw-scroll rounded-[var(--radius-md)] border p-1.5 space-y-0.5 rw-popover text-footnote"
          style={{
            left: fileCtxMenu.x,
            top: fileCtxMenu.y,
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-default)",
            boxShadow: "var(--shadow-popover)",
          }}
        >
          <div className="px-2 py-1 text-caption font-mono-code text-[var(--text-muted)] truncate border-b mb-1" style={{ borderColor: "var(--border-subtle)" }}>
            {fileCtxMenu.file.path}
          </div>
          <PathCopyActions path={fileCtxMenu.file.path} close={() => setFileCtxMenu(null)} />
          <div className="border-t border-[var(--border-subtle)]" />
          <button
            type="button"
            onClick={() => {
              const { file, isStaged } = fileCtxMenu;
              setFileCtxMenu(null);
              void handleSingleStage(file.path, isStaged);
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            {fileCtxMenu.isStaged ? <Minus className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5 text-[var(--status-ok)]" />}
            <span>{fileCtxMenu.isStaged ? tr("取消暂存此文件", "Unstage file") : tr("暂存此文件", "Stage file")}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              const p = fileCtxMenu.file.path;
              setFileCtxMenu(null);
              void onStashFiles([p]);
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <Archive className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />
            <span>{tr("仅贮藏此文件 (Stash)", "Stash this file")}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              const p = fileCtxMenu.file.path;
              setFileCtxMenu(null);
              onOpenFileHistory(p, "history");
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <History className="w-3.5 h-3.5" />
            <span>{tr("查看文件历史", "File history")}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              const p = fileCtxMenu.file.path;
              setFileCtxMenu(null);
              onOpenFileHistory(p, "blame");
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <ListTree className="w-3.5 h-3.5" />
            <span>{tr("逐行 Git Blame", "Git Blame")}</span>
          </button>
          <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />
          <button
            type="button"
            onClick={() => {
              const p = fileCtxMenu.file.path;
              setFileCtxMenu(null);
              void onAddIgnoreRule(p, false);
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <EyeOff className="w-3.5 h-3.5" />
            <span>{tr("添加到 .gitignore", "Add to .gitignore")}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              const p = fileCtxMenu.file.path;
              setFileCtxMenu(null);
              void onAddIgnoreRule(p, true);
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <EyeOff className="w-3.5 h-3.5 text-[var(--text-muted)]" />
            <span>{tr("添加到本地 .git/info/exclude", "Add to .git/info/exclude")}</span>
          </button>
        </div>
      )}
    </div>
  );
}
