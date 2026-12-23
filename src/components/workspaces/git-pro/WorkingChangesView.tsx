import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SegmentedControl, Skeleton } from "@/components/ui";
import { useWorkbench } from "@/context/WorkbenchContext";
import { isImeComposing } from "@/lib/keyboard";
import { riffwaveApi } from "@/lib/riffwave-api";
import type { MonacoDiffViewHandle } from "../code-diff/MonacoDiffView";

const LazyMonacoDiffView = lazy(() =>
  import("../code-diff/MonacoDiffView").then((m) => ({ default: m.MonacoDiffView }))
);
import {
  AlertTriangle,
  Archive,
  ArrowDown,
  ArrowUp,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CloudUpload,
  Columns2,
  EyeOff,
  FileCode2,
  FileDiff,
  Folder,
  FolderKanban,
  FolderTree,
  GitCommitHorizontal,
  GitMerge,
  History,
  List,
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
import { DiffViewerCanvas, type DiffBlockNavInfo, type DiffViewerHandle } from "./DiffViewerCanvas";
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

interface DirGroup {
  dir: string;
  files: FileStatusEntry[];
}

function groupFilesByDirectory(files: FileStatusEntry[]): DirGroup[] {
  const map = new Map<string, FileStatusEntry[]>();
  for (const f of files) {
    const { dir } = splitFilePath(f.path);
    const key = dir || "(根目录)";
    const list = map.get(key) ?? [];
    list.push(f);
    map.set(key, list);
  }
  return Array.from(map.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([dir, list]) => ({ dir, files: list }));
}

export function WorkingChangesView({
  workspacePath,
  gitStatus,
  leftPaneOpen,
  selectedFile,
  selectedStaged,
  onSelectFile,
  fileDiff,
  loadingDiff,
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
  onDiscardHunk,
  onDiscardBlock,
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
  const [paneWidth, setPaneWidth] = useState(312);
  const [resizing, setResizing] = useState(false);
  const dragStartRef = useRef<{ x: number; width: number } | null>(null);
  const diffViewerRef = useRef<DiffViewerHandle>(null);
  const monacoDiffRef = useRef<MonacoDiffViewHandle>(null);
  const [diffBlockNav, setDiffBlockNav] = useState<DiffBlockNavInfo>({
    total: 0,
    activeIndex: 0,
    activeLine: null,
  });

  const [diffEngine, setDiffEngine] = useState<"edit" | "hunks">("edit");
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
  const [treeView, setTreeView] = useState(false);
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});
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
      patchBody.length > 8000 ? `${patchBody.slice(0, 8000)}\n...（差异过长已截断）` : patchBody;

    const diag: DiagnosticContext = {
      id: `diag-diff-${Date.now()}`,
      source: "code_snippet",
      severity: "info",
      title: `Diff 审查：${fileDiff.path}`,
      summary: `${fileDiff.staged ? "已暂存" : "工作区未暂存"}变更 · +${fileDiff.additions} / -${fileDiff.deletions} 行 · 共 ${fileDiff.hunks.length} 个 Hunk`,
      createdAt: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
      filePath: fileDiff.path,
      metadata: {
        branch: gitStatus.branch,
        scope: fileDiff.staged ? "staged" : "unstaged",
        additions: String(fileDiff.additions),
        deletions: String(fileDiff.deletions),
      },
      rawExcerpt: excerpt || `（文件 ${fileDiff.path} 暂无文本 Diff 内容）`,
      suggestedPromptZh: `请审查以下位于分支 \`${gitStatus.branch}\` 的文件 \`${fileDiff.path}\` 的 Diff 变更，重点指出潜在 Bug、边界条件、性能或类型安全隐患，并给出改进建议。`,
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
        onContextMenu={(e) => {
          e.preventDefault();
          setFileCtxMenu({
            file,
            isStaged: isStagedRow,
            x: Math.min(e.clientX, window.innerWidth - 220),
            y: Math.min(e.clientY, window.innerHeight - 240),
          });
        }}
        className="group rounded-[var(--radius-sm)] border transition-colors"
        style={{
          backgroundColor: isSelected ? "var(--bg-selected)" : "transparent",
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
            title={`${file.path}（右键更多操作：贮藏单文件 / 添加至 .gitignore / 历史 / Blame）`}
          >
            <span
              className="w-[18px] h-[18px] rounded-[var(--radius-xs)] flex items-center justify-center font-mono-code text-micro font-semibold shrink-0"
              style={{ backgroundColor: badge.bg, color: badge.fg }}
            >
              {badge.label}
            </span>
            <div className="min-w-0 flex-1">
              <div
                className="font-mono-code text-footnote truncate leading-tight"
                style={{
                  color: isSelected ? "var(--text-primary)" : "var(--text-secondary)",
                  fontWeight: isSelected ? 600 : 400,
                }}
              >
                {name}
              </div>
              {!hideDir && dir && (
                <div className="text-caption font-mono-code text-[var(--text-muted)] truncate mt-0.5">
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
                确认丢弃
              </button>
              <button
                type="button"
                onClick={() => setConfirmDiscardPath(null)}
                className="px-1 py-0.5 rounded-[var(--radius-xs)] text-caption text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                取消
              </button>
            </div>
          ) : (
            <div
              className={`flex items-center gap-0.5 shrink-0 transition-opacity ${
                isSelected ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"
              }`}
            >
              {showClPicker && changelists.length > 1 && (
                <select
                  value={file.changelistId ?? "default"}
                  onChange={(e) => void onMoveFileToChangelist(file.path, e.target.value)}
                  className="rw-input py-0 px-1 text-micro max-w-[82px]"
                  title="移动到其他变更集"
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
                disabled={isBusy}
                onClick={() => void handleSingleStage(file.path, isStagedRow)}
                className="p-1 rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-40"
                title={isStagedRow ? "取消暂存此文件" : "暂存此文件"}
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
                  disabled={isBusy}
                  onClick={() => setConfirmDiscardPath(file.path)}
                  className="p-1 rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-[var(--status-err)] hover:bg-[var(--status-err-soft)] cursor-pointer disabled:opacity-40"
                  title="丢弃此文件修改"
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

  const renderFileCollection = (files: FileStatusEntry[], isStagedRow: boolean) => {
    if (!treeView) {
      return <div className="space-y-0.5">{files.map((f) => renderFileRow(f, isStagedRow))}</div>;
    }
    const groups = groupFilesByDirectory(files);
    return (
      <div className="space-y-1">
        {groups.map((grp) => {
          const key = `${isStagedRow ? "s" : "u"}:${grp.dir}`;
          const collapsed = Boolean(collapsedDirs[key]);
          return (
            <div key={key} className="space-y-0.5">
              <div className="group flex items-center justify-between gap-1 px-1.5 py-1 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)]">
                <button
                  type="button"
                  onClick={() => setCollapsedDirs((prev) => ({ ...prev, [key]: !prev[key] }))}
                  className="flex-1 min-w-0 flex items-center gap-1.5 text-left text-caption font-mono-code text-[var(--text-secondary)] cursor-pointer"
                >
                  {collapsed ? (
                    <ChevronRight className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                  ) : (
                    <ChevronDown className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                  )}
                  <Folder className="w-3 h-3 text-[var(--accent-cyan)] shrink-0" />
                  <span className="truncate">{grp.dir}</span>
                  <span className="text-micro text-[var(--text-muted)] shrink-0 tabular-nums">
                    ({grp.files.length})
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleFolderStageToggle(grp.files, isStagedRow)}
                  className="p-0.5 rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-[var(--text-primary)] opacity-0 group-hover:opacity-100 cursor-pointer"
                  title={isStagedRow ? "取消暂存整个目录" : "暂存整个目录"}
                >
                  {isStagedRow ? <Minus className="w-3 h-3" /> : <Plus className="w-3 h-3 text-[var(--status-ok)]" />}
                </button>
              </div>
              {!collapsed && (
                <div className="pl-3 space-y-0.5">
                  {grp.files.map((f) => renderFileRow(f, isStagedRow, false, true))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  };

  const activeFilePathParts = fileDiff ? splitFilePath(fileDiff.path) : null;

  const repoRoot = gitStatus.repoRoot || workspacePath;
  const targetKey = `${repoRoot}::${selectedFile}::${selectedStaged ? "staged" : "working"}`;
  const canEdit =
    diffEngine === "edit" &&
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
          notify("success", "已保存修改", targetPath);
        }
      } catch (err) {
        notify("error", "保存文件失败", err instanceof Error ? err.message : String(err));
      } finally {
        setSavingDraft(false);
      }
    },
    [notify, onAfterFileSaved]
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
    setLoadingTexts(true);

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
      } else {
        const [headRes, indexRes] = await Promise.allSettled([
          riffwaveApi.gitShowFile(repoRoot, "HEAD", selectedFile),
          riffwaveApi.gitShowFile(repoRoot, "", selectedFile),
        ]);
        if (cancelled) return;
        const headText = headRes.status === "fulfilled" && headRes.value !== null ? headRes.value : "";
        const indexText = indexRes.status === "fulfilled" && indexRes.value !== null ? indexRes.value : "";
        setOrigContent(headText);
        setSavedDiskContent(indexText);
        setDraftContent(indexText);
        setFileDeletedOnDisk(false);
      }
      loadedTargetKeyRef.current = targetKey;
    };

    void run().finally(() => {
      if (!cancelled) setLoadingTexts(false);
    });

    return () => {
      cancelled = true;
    };
  }, [fileDiff?.additions, fileDiff?.deletions, fileDiff?.isBinary, repoRoot, selectedFile, selectedStaged, targetKey]);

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

  const handleSwitchDiffEngine = useCallback(
    async (next: "edit" | "hunks") => {
      if (next === "hunks" && isDirty) {
        await handleSaveDraft({ silent: true });
      }
      setDiffEngine(next);
    },
    [handleSaveDraft, isDirty]
  );

  const activeScopeList = selectedStaged ? stagedFiles : unstagedFiles;
  const activeScopeIdx = activeScopeList.findIndex((f) => f.path === selectedFile);
  const stepScopeFile = (delta: -1 | 1) => {
    if (activeScopeList.length === 0) return;
    const next = (activeScopeIdx + delta + activeScopeList.length) % activeScopeList.length;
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
          aria-label="工作区变更文件与提交面板"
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
                暂存分区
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
                <span>变更集 ({changelists.length})</span>
              </button>
            </div>

            {listMode === "staging" ? (
              <button
                type="button"
                onClick={() => setTreeView((v) => !v)}
                className="rw-btn p-1"
                style={
                  treeView ? { backgroundColor: "var(--bg-selected)", color: "var(--accent-primary)" } : undefined
                }
                title={treeView ? "切换为扁平列表" : "按目录树分组展示"}
              >
                {treeView ? <List className="w-3.5 h-3.5" /> : <FolderTree className="w-3.5 h-3.5" />}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setAddingCl((v) => !v)}
                className="rw-btn p-1"
                title="新建变更集 (Changelist)"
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
                placeholder="新变更集名称（如：Auth 重构）"
                className="rw-input flex-1 py-1 text-footnote"
              />
              <button type="submit" disabled={!newClTitle.trim()} className="rw-btn rw-btn-primary py-1 px-2 text-caption">
                创建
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
                  placeholder={`筛选 ${gitStatus.files.length} 个变更文件...`}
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
                    {conflictedFiles.length} 个合并冲突
                  </span>
                  <button
                    type="button"
                    onClick={() => onOpenConflicts(conflictedFiles[0]?.path)}
                    className="rw-btn text-caption py-0.5 px-2"
                  >
                    <GitMerge className="w-3 h-3" />
                    3-Way 合并
                  </button>
                </div>
                <div className="space-y-1">
                  {conflictedFiles.map((cf) => (
                    <div
                      key={cf.path}
                      className="rounded-[var(--radius-xs)] px-1.5 py-1 flex items-center justify-between gap-1 hover:bg-[var(--bg-hover)]"
                    >
                      <button
                        type="button"
                        onClick={() => onOpenConflicts(cf.path)}
                        className="flex-1 min-w-0 text-left font-mono-code text-caption text-[var(--text-primary)] truncate cursor-pointer"
                        title={cf.path}
                      >
                        {cf.path}
                      </button>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => void onAcceptConflictSide(cf.path, false)}
                          className="px-1.5 py-0.5 rounded text-micro font-medium cursor-pointer"
                          style={{ backgroundColor: "var(--bg-elevated)", color: "var(--accent-cyan)" }}
                          title="直接采用本地分支 (Ours) 版本并标记已解决"
                        >
                          Ours
                        </button>
                        <button
                          type="button"
                          onClick={() => void onAcceptConflictSide(cf.path, true)}
                          className="px-1.5 py-0.5 rounded text-micro font-medium cursor-pointer"
                          style={{ backgroundColor: "var(--bg-elevated)", color: "var(--accent-violet)" }}
                          title="直接采用远端/合入 (Theirs) 版本并标记已解决"
                        >
                          Theirs
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {gitStatus.files.length === 0 ? (
              <div className="py-10 px-3 text-center space-y-1.5">
                <CheckCheck className="w-6 h-6 mx-auto text-[var(--status-ok)] opacity-85" />
                <div className="text-body-sm font-medium text-[var(--text-secondary)]">工作区干净</div>
                <div className="text-footnote text-[var(--text-muted)] leading-relaxed">
                  当前分支 <code className="font-mono-code text-[var(--text-secondary)]">{gitStatus.branch}</code> 暂无未提交改动。
                </div>
              </div>
            ) : listMode === "staging" ? (
              <>
                <section className="space-y-1">
                  <div className="px-1.5 py-0.5 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <span className="text-caption font-semibold text-[var(--text-secondary)]">已暂存</span>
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
                        <span>{batchBusy === "unstage" ? "处理中..." : "全部取消"}</span>
                      </button>
                    )}
                  </div>

                  {visibleStaged.length === 0 ? (
                    <div className="px-2 py-1.5 text-caption text-[var(--text-muted)]">
                      {filterQuery ? "无匹配的已暂存文件" : "暂无已暂存文件"}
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
                      <span className="text-caption font-semibold text-[var(--text-secondary)]">未暂存</span>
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
                        <span>{batchBusy === "stage" ? "处理中..." : "全部暂存"}</span>
                      </button>
                    )}
                  </div>

                  {visibleUnstaged.length === 0 ? (
                    <div className="px-2 py-1.5 text-caption text-[var(--text-muted)]">
                      {filterQuery ? "无匹配的未暂存文件" : "暂无未暂存改动"}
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
                            {isCommitTarget ? "已选为提交目标" : "仅提交此集"}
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
                        <div className="px-2 py-1 text-caption text-[var(--text-muted)]">暂无文件</div>
                      ) : (
                        <div className="space-y-0.5">
                          {entries.map((f) =>
                            renderFileRow(f, Boolean(f.stagedStatus && !f.unstagedStatus), true)
                          )}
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
                {activeCl ? `仅提交变更集：${activeCl.title}` : "提交暂存区变更"}
              </span>
              <button
                type="button"
                disabled={generatingMsg || gitStatus.files.length === 0}
                onClick={() => void handleGenerateAiMessage()}
                className="flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-caption font-medium text-[var(--accent-primary)] hover:bg-[var(--accent-primary-soft)] cursor-pointer disabled:opacity-45"
              >
                <Wand2 className={`w-3 h-3 ${generatingMsg ? "animate-spin" : ""}`} />
                <span>{generatingMsg ? "生成中..." : "AI 生成说明"}</span>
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
                placeholder="提交标题（如 feat: 优化 Diff 渲染）"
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
              placeholder="补充说明（可选，Ctrl + Enter 提交）..."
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
                  取消变更集限定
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
                      ? "提交中..."
                      : activeCl
                        ? `提交集 (${activeCl.files.length})`
                        : amendMode
                          ? `Amend (${stagedFiles.length})`
                          : `提交 (${stagedFiles.length})`}
                  </span>
                </button>
                {!activeCl && (
                  <button
                    type="button"
                    disabled={!canCommit}
                    onClick={() => void handleSubmitCommit(true)}
                    className="rw-btn py-1 px-2 text-footnote"
                    title="提交并立即 Push 推送至远端"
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
                      title="上一个变更文件"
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
                      title="下一个变更文件"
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
                  {fileDiff.staged ? "已暂存" : "未暂存"}
                </span>
                <div className="flex items-center gap-1.5 font-mono-code text-caption tabular-nums shrink-0">
                  <span className="text-[var(--status-ok)]">+{fileDiff.additions}</span>
                  <span className="text-[var(--status-err)]">-{fileDiff.deletions}</span>
                </div>

                {diffEngine === "edit" && !fileDiff.isBinary && (
                  selectedStaged ? (
                    <span
                      className="rw-badge text-micro shrink-0"
                      style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-muted)" }}
                      title="暂存区快照只读；如需编辑请切换至未暂存视图"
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
                        className="rw-btn py-0.5 px-2 text-caption"
                        title="放弃当前未保存编辑，恢复磁盘内容"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>撤销</span>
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
                  ) : canEdit ? (
                    <span className="hidden 2xl:inline text-caption text-[var(--text-muted)] shrink-0">
                      点击右侧直接编辑
                    </span>
                  ) : null
                )}
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <SegmentedControl<"edit" | "hunks">
                  ariaLabel="Diff 视图模式"
                  value={diffEngine}
                  onChange={(v) => void handleSwitchDiffEngine(v)}
                  options={[
                    { id: "edit", label: "编辑 Diff" },
                    { id: "hunks", label: "块级暂存" },
                  ]}
                />

                {/* Winc / Rebased ↑ ↓ Jump to Previous / Next Diff Change Block */}
                {diffBlockNav.total > 0 && (
                  <div
                    className="flex items-center rounded-[var(--radius-xs)] border overflow-hidden shrink-0"
                    style={{ borderColor: "var(--border-default)", backgroundColor: "var(--bg-elevated)" }}
                    title="跳转上一处/下一处差异 (Alt+↑ / Alt+↓ 或 F7)"
                  >
                    <button
                      type="button"
                      onClick={() =>
                        diffEngine === "edit"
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
                        diffEngine === "edit"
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
                  title="忽略空白符差异 (git diff -w)"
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
                  title="Diff 上下文行数"
                >
                  <option value={3}>折叠未改动</option>
                  <option value={10}>10行上下文</option>
                  <option value={5000}>全文件</option>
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
                    title="单栏 Unified 视图"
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
                    title="左右并排对比 (Split)"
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
                  title={softWrap ? "已开启自动换行（点击切换为单行横向滚动）" : "单行横向滚动（点击开启自动换行）"}
                >
                  <WrapText className="w-3.5 h-3.5" />
                </button>

                <button
                  type="button"
                  onClick={() => void onExportWorkingPatch(selectedStaged)}
                  className="rw-btn py-1 px-2 text-caption"
                  title="复制当前暂存区/工作区统一补丁 (.patch)"
                >
                  <FileDiff className="w-3 h-3" />
                  <span className="hidden 2xl:inline">复制补丁</span>
                </button>

                <button
                  type="button"
                  onClick={() => onOpenFileHistory(fileDiff.path, "history")}
                  className="rw-btn py-1 px-2 text-caption"
                  title="查看文件提交历史"
                >
                  <History className="w-3 h-3" />
                </button>

                <button
                  type="button"
                  onClick={() => onOpenFileHistory(fileDiff.path, "blame")}
                  className="rw-btn py-1 px-2 text-caption"
                  title="逐行 Blame 追溯"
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
                      <span>取消暂存</span>
                    </>
                  ) : (
                    <>
                      <Check className="w-3 h-3 text-[var(--status-ok)]" />
                      <span>暂存</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => setFullscreenDiffOpen(true)}
                  className="rw-btn py-1 px-2 text-caption"
                  title="全屏窗口沉浸式查看/暂存此 Diff"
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
                  <span className="hidden xl:inline">AI 审查</span>
                </button>
              </div>
            </div>

            {diffEngine === "edit" && !fileDiff.isBinary ? (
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
                    <LazyMonacoDiffView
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
              <div className="flex-1 min-h-0 overflow-auto rw-scroll p-4">
                <DiffViewerCanvas
                  ref={diffViewerRef}
                  diff={fileDiff}
                  loading={loadingDiff}
                  interactive
                  selectedStaged={selectedStaged}
                  viewMode={diffMode}
                  onViewModeChange={setDiffMode}
                  softWrap={softWrap}
                  onSoftWrapChange={setSoftWrap}
                  leftTitle={selectedStaged ? "HEAD（上次提交）" : "暂存区 / HEAD（旧）"}
                  rightTitle={selectedStaged ? "待提交（暂存区）" : "工作区（当前修改）"}
                  onStageHunk={(hunkIdx) => onStageHunk(fileDiff.path, hunkIdx, selectedStaged)}
                  onStageLines={(hunkIdx, lineIndices) =>
                    onStageLines(fileDiff.path, hunkIdx, lineIndices, selectedStaged)
                  }
                  onDiscardHunk={
                    !selectedStaged ? (hunkIdx) => onDiscardHunk(fileDiff.path, hunkIdx) : undefined
                  }
                  onDiscardBlock={
                    !selectedStaged && onDiscardBlock
                      ? (hunkIdx, lineIndices) => onDiscardBlock(fileDiff.path, hunkIdx, lineIndices)
                      : undefined
                  }
                  onDiffBlocksChange={setDiffBlockNav}
                  enableHotkeys={isVisible && !fullscreenDiffOpen}
                  emptyHint="若为新建未追踪文件或仅空白改动（开启 -w 时），可调整选项或暂存文件后查看。"
                />
              </div>
            )}
          </>
        ) : (
          <div className="flex-1 flex items-center justify-center p-8 text-center">
            <div className="space-y-2 max-w-[360px]">
              <FileCode2 className="w-7 h-7 mx-auto text-[var(--text-muted)]" />
              <div className="text-body-sm font-medium text-[var(--text-secondary)]">
                {gitStatus.files.length === 0
                  ? "工作区干净，暂无待审查差异"
                  : "选择左侧任意文件查看词级高亮 Diff"}
              </div>
              <div className="text-footnote text-[var(--text-muted)] leading-relaxed">
                支持目录树/变更集视图、行级与块级暂存、词级内联差异高亮、-w 忽略空白、单文件贮藏与右键快速忽略。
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
              <span>关闭全屏 (Esc)</span>
            </button>
          </div>
          {diffEngine === "edit" && fileDiff && !fileDiff.isBinary ? (
            <div className="flex-1 min-h-0 min-w-0 flex overflow-hidden" style={{ backgroundColor: "var(--bg-canvas)" }}>
              <Suspense
                fallback={
                  <div className="flex-1 p-5 space-y-2.5">
                    <Skeleton height={14} width="45%" />
                    <Skeleton height={14} width="72%" />
                  </div>
                }
              >
                <LazyMonacoDiffView
                  modelKey={`${targetKey}::fullscreen`}
                  filePath={fileDiff.path}
                  original={origContent}
                  modified={draftContent}
                  sideBySide={diffMode === "split"}
                  wordWrap={softWrap}
                  ignoreTrimWhitespace={diffOptions.ignoreWhitespace}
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
                />
              </Suspense>
            </div>
          ) : (
            <div className="flex-1 min-h-0 overflow-auto rw-scroll p-4" style={{ backgroundColor: "var(--bg-canvas)" }}>
              {fileDiff && (
                <DiffViewerCanvas
                  diff={fileDiff}
                  loading={loadingDiff}
                  interactive
                  selectedStaged={selectedStaged}
                  viewMode={diffMode}
                  onViewModeChange={setDiffMode}
                  softWrap={softWrap}
                  onSoftWrapChange={setSoftWrap}
                  leftTitle={selectedStaged ? "HEAD（上次提交）" : "暂存区 / HEAD（旧）"}
                  rightTitle={selectedStaged ? "待提交（暂存区）" : "工作区（当前修改）"}
                  onStageHunk={(hunkIdx) => onStageHunk(fileDiff.path, hunkIdx, selectedStaged)}
                  onStageLines={(hunkIdx, lineIndices) =>
                    onStageLines(fileDiff.path, hunkIdx, lineIndices, selectedStaged)
                  }
                  onDiscardHunk={
                    !selectedStaged ? (hunkIdx) => onDiscardHunk(fileDiff.path, hunkIdx) : undefined
                  }
                  onDiscardBlock={
                    !selectedStaged && onDiscardBlock
                      ? (hunkIdx, lineIndices) => onDiscardBlock(fileDiff.path, hunkIdx, lineIndices)
                      : undefined
                  }
                />
              )}
            </div>
          )}
        </div>
      </dialog>

      {/* FILE ROW CONTEXT MENU */}
      {fileCtxMenu && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          className="fixed z-50 w-[216px] rounded-[var(--radius-md)] border p-1.5 space-y-0.5 rw-popover text-footnote"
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
            <span>{fileCtxMenu.isStaged ? "取消暂存此文件" : "暂存此文件"}</span>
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
            <span>仅贮藏此文件 (Stash)</span>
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
            <span>查看文件历史</span>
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
            <span>逐行 Git Blame</span>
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
            <span>添加到 .gitignore</span>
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
            <span>添加到本地 .git/info/exclude</span>
          </button>
        </div>
      )}
    </div>
  );
}
