import {
  Suspense,
  forwardRef,
  lazy,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { Skeleton } from "@/components/ui";
import { useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
import type { RiffDiffViewHandle } from "./RiffDiffView";

const LazyRiffDiffView = lazy(() =>
  import("./RiffDiffView").then((m) => ({ default: m.RiffDiffView }))
);
import {
  ArrowLeftRight,
  Check,
  ChevronDown,
  ChevronUp,
  Columns2,
  FileCode2,
  GitCompareArrows,
  Loader2,
  RefreshCw,
  Rows2,
  Save,
  Search,
  Sparkles,
  WrapText,
} from "lucide-react";
import { splitFileForFs } from "@/lib/file-path";
import { riffwaveApi } from "@/lib/riffwave-api";
import { resolveOwningRepo } from "../git-pro/multiRepo";
import type {
  WordDiffResult,
  WorkspaceFileEntry,
} from "@/types/riffwave";
import {
  getFileName,
  inferLanguageTag,
  type DiffSourceKind,
  type DiffSourceSpec,
  type EditorBufferState,
} from "./types";

export interface DiffWorkbenchPaneHandle {
  nextDiff: () => void;
  prevDiff: () => void;
  refresh: () => void;
  focus: () => void;
}

interface DiffWorkbenchPaneProps {
  workspacePath: string;
  isTauri: boolean;
  isVisible?: boolean;
  leftSource: DiffSourceSpec;
  rightSource: DiffSourceSpec;
  activeFilePath: string | null;
  buffers: Record<string, EditorBufferState>;
  isFocusedPane: boolean;
  onFocusPane: () => void;
  onUpdateSources: (next: { left: DiffSourceSpec; right: DiffSourceSpec }) => void;
  onApplyRightContent: (path: string, nextContent: string, savedToDisk: boolean) => void;
  onHandoffDiffToAi: (
    diff: WordDiffResult,
    leftLabel: string,
    rightLabel: string
  ) => void;
  onNotify: (
    tone: "info" | "success" | "warn" | "error",
    title: string,
    detail?: string
  ) => void;
}

const SOURCE_LABELS: Record<DiffSourceKind, { zh: string; en: string }> = {
  git_head: { zh: "Git HEAD", en: "Git HEAD" },
  disk: { zh: "已保存版本", en: "Saved on Disk" },
  buffer: { zh: "当前缓冲区", en: "Active Buffer" },
  file: { zh: "工作区文件", en: "Workspace File" },
  paste: { zh: "自定义粘贴", en: "Custom Paste" },
};

function formatSourceCaption(
  spec: DiffSourceSpec,
  tr: (zh: string, en: string) => string
): string {
  if (spec.label) return spec.label;
  const name = spec.path ? getFileName(spec.path) : "";
  switch (spec.kind) {
    case "git_head":
      return name ? `${name} (HEAD)` : "Git HEAD";
    case "disk":
      return name ? tr(`${name} (磁盘)`, `${name} (Disk)`) : tr("已保存版本", "Saved on Disk");
    case "buffer":
      return name ? tr(`${name} (缓冲区)`, `${name} (Buffer)`) : tr("当前缓冲区", "Active Buffer");
    case "file":
      return name || tr("选择文件...", "Select file...");
    case "paste":
      return tr("粘贴文本", "Pasted Text");
  }
}

function FileSourcePicker({
  workspacePath,
  isTauri,
  spec,
  activeFilePath,
  onSelect,
}: {
  workspacePath: string;
  isTauri: boolean;
  spec: DiffSourceSpec;
  activeFilePath: string | null;
  onSelect: (next: DiffSourceSpec) => void;
}) {
  const { tr } = useI18n();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [files, setFiles] = useState<WorkspaceFileEntry[]>([]);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);

  const loadFiles = useCallback(async () => {
    if (!isTauri || !workspacePath.trim()) return;
    setLoadingFiles(true);
    try {
      const list = await riffwaveApi.listWorkspaceFiles(workspacePath, {
        maxFiles: 5000,
      });
      setFiles(list);
    } catch {
      setFiles([]);
    } finally {
      setLoadingFiles(false);
    }
  }, [isTauri, workspacePath]);

  const filteredFiles = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return files.slice(0, 60);
    return files
      .filter((f) => f.path.toLowerCase().includes(q) || f.name.toLowerCase().includes(q))
      .slice(0, 60);
  }, [files, filter]);

  const basePath = spec.path || activeFilePath || undefined;

  return (
    <div ref={wrapRef} className="relative min-w-0">
      <button
        type="button"
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next && files.length === 0) void loadFiles();
        }}
        className="rw-btn py-1 px-2 text-caption max-w-[230px] justify-between gap-1.5"
        title={spec.path || formatSourceCaption(spec, tr)}
      >
        <span className="flex items-center gap-1.5 min-w-0">
          <FileCode2 className="w-3 h-3 text-[var(--accent-primary)] shrink-0" />
          <span className="font-mono-code truncate">{formatSourceCaption(spec, tr)}</span>
        </span>
        <ChevronDown className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
      </button>

      {open && (
        <div
          className="rw-popover absolute left-0 top-full mt-1 w-[300px] max-h-[360px] rounded-[var(--radius-md)] border flex flex-col overflow-hidden z-40"
          style={{
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-default)",
            boxShadow: "var(--shadow-popover)",
          }}
        >
          <div className="p-1.5 border-b space-y-0.5" style={{ borderColor: "var(--border-subtle)" }}>
            {(
              [
                { kind: "git_head", disabled: !basePath },
                { kind: "disk", disabled: !basePath },
                { kind: "buffer", disabled: !basePath },
                { kind: "paste", disabled: false },
              ] as Array<{ kind: DiffSourceKind; disabled: boolean }>
            ).map(({ kind, disabled }) => (
              <button
                key={kind}
                type="button"
                disabled={disabled}
                onClick={() => {
                  onSelect(
                    kind === "paste"
                      ? { kind: "paste", text: spec.text ?? "" }
                      : { kind, path: basePath }
                  );
                  setOpen(false);
                }}
                className="w-full px-2 py-1 rounded-[var(--radius-sm)] text-left text-footnote flex items-center justify-between hover:bg-[var(--bg-hover)] disabled:opacity-40 cursor-pointer transition-colors"
              >
                <span className="text-[var(--text-primary)]">{tr(SOURCE_LABELS[kind].zh, SOURCE_LABELS[kind].en)}</span>
                {spec.kind === kind && (
                  <Check className="w-3 h-3 text-[var(--accent-primary)]" />
                )}
              </button>
            ))}
          </div>

          <div className="p-2 border-b flex items-center gap-1.5" style={{ borderColor: "var(--border-subtle)" }}>
            <Search className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
            <input
              type="text"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder={isTauri ? tr("选择工作区任意文件...", "Choose any workspace file...") : tr("桌面端支持选择文件", "File picker available in desktop app")}
              className="rw-input flex-1 py-0.5 px-1.5 text-caption font-mono-code"
              autoFocus
            />
          </div>

          <div className="flex-1 overflow-y-auto rw-scroll p-1 space-y-0.5">
            {loadingFiles ? (
              <div className="py-5 flex items-center justify-center gap-1.5 text-caption text-[var(--text-muted)]">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent-primary)]" />
                {tr("加载文件列表...", "Loading files...")}
              </div>
            ) : filteredFiles.length === 0 ? (
              <div className="py-4 text-center text-caption text-[var(--text-muted)]">
                {isTauri ? tr("无匹配文件", "No matching files") : tr("浏览器预览模式请使用粘贴文本比对", "Use pasted text comparison in browser preview")}
              </div>
            ) : (
              filteredFiles.map((f) => (
                <button
                  key={f.path}
                  type="button"
                  onClick={() => {
                    onSelect({ kind: "file", path: f.path });
                    setOpen(false);
                  }}
                  className="w-full px-2 py-1 rounded-[var(--radius-sm)] text-left hover:bg-[var(--bg-hover)] cursor-pointer transition-colors"
                  title={f.path}
                >
                  <div className="text-footnote font-mono-code text-[var(--text-primary)] truncate">
                    {f.name}
                  </div>
                  <div className="text-micro font-mono-code text-[var(--text-muted)] truncate">
                    {f.path}
                  </div>
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export const DiffWorkbenchPane = forwardRef<DiffWorkbenchPaneHandle, DiffWorkbenchPaneProps>(
  function DiffWorkbenchPane(
    {
      workspacePath,
      isTauri,
      isVisible = true,
      leftSource,
      rightSource,
      activeFilePath,
      buffers,
      isFocusedPane,
      onFocusPane,
      onUpdateSources,
      onApplyRightContent,
      onHandoffDiffToAi,
      onNotify,
    },
    ref
  ) {
    const { tr } = useI18n();
  const { gitRepositories } = useWorkbench();
    const [diffLayout, setDiffLayout] = useState<"split" | "inline">("split");
    const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
    const [collapseContext, setCollapseContext] = useState(true);
    const [wordWrap, setWordWrap] = useState(false);
    const [activeHunkIdx, setActiveHunkIdx] = useState(0);
    const [monacoDiffCount, setMonacoDiffCount] = useState(0);

    const [leftText, setLeftText] = useState(leftSource.text ?? "");
    const [rightText, setRightText] = useState(rightSource.text ?? "");
    const [leftError, setLeftError] = useState<string | null>(null);
    const [rightError, setRightError] = useState<string | null>(null);
    const [loadingSources, setLoadingSources] = useState(false);
    const [reloadTick, setReloadTick] = useState(0);

    const [diffResult, setDiffResult] = useState<WordDiffResult | null>(null);
    const [computing, setComputing] = useState(false);
    const [computeError, setComputeError] = useState<string | null>(null);

    // Track local staged merge edits on right side
    const [stagedRightText, setStagedRightText] = useState<string | null>(null);
    const [savingMerge, setSavingMerge] = useState(false);

    const monacoDiffRef = useRef<RiffDiffViewHandle | null>(null);
    const containerRef = useRef<HTMLDivElement | null>(null);

    const pasteMode = leftSource.kind === "paste" || rightSource.kind === "paste";
    const rightEditablePath =
      rightSource.kind === "buffer" ||
      rightSource.kind === "disk" ||
      rightSource.kind === "file"
        ? rightSource.path ?? null
        : null;
    const effectiveRightText = stagedRightText ?? rightText;
    const language = inferLanguageTag(rightSource.path || leftSource.path || "text");

    const leftLabel = formatSourceCaption(leftSource, tr);
    const rightLabel = formatSourceCaption(rightSource, tr);

    // Resolve text from a DiffSourceSpec
    const resolveSource = useCallback(
      async (spec: DiffSourceSpec): Promise<string> => {
        if (spec.kind === "paste") {
          return spec.text ?? "";
        }
        const path = spec.path;
        if (!path) {
          throw new Error(tr("尚未选择要比对的文件路径", "No file path selected for comparison"));
        }
        if (spec.kind === "buffer") {
          const buf = buffers[path];
          if (buf?.loaded) return buf.draftContent;
          const { root, rel } = splitFileForFs(workspacePath, path);
          const full = await riffwaveApi.readFullFileText(root, rel);
          return full.content;
        }
        if (spec.kind === "git_head") {
          const { root, rel, isExternal } = splitFileForFs(workspacePath, path);
          if (isExternal || !root) {
            throw new Error(tr("外部独立文件不支持与 Git HEAD 对比", "External standalone files cannot be compared against Git HEAD"));
          }
          const owned = resolveOwningRepo(root, rel, gitRepositories);
          if (owned) {
            return await riffwaveApi.gitFileHead(owned.repo.repoRoot, owned.repoRelPath);
          }
          return await riffwaveApi.gitFileHead(root, rel);
        }
        const { root, rel } = splitFileForFs(workspacePath, path);
        const full = await riffwaveApi.readFullFileText(root, rel);
        return full.content;
      },
      [buffers, workspacePath, gitRepositories, tr]
    );

    // Load left & right source text whenever specs or explicit reload change
    useEffect(() => {
      let cancelled = false;
      setStagedRightText(null);
      setActiveHunkIdx(0);

      const load = async () => {
        setLoadingSources(true);
        setLeftError(null);
        setRightError(null);

        const [lRes, rRes] = await Promise.allSettled([
          resolveSource(leftSource),
          resolveSource(rightSource),
        ]);

        if (cancelled) return;
        if (lRes.status === "fulfilled") {
          setLeftText(lRes.value);
        } else {
          setLeftText("");
          setLeftError(lRes.reason instanceof Error ? lRes.reason.message : String(lRes.reason));
        }

        if (rRes.status === "fulfilled") {
          setRightText(rRes.value);
        } else {
          setRightText("");
          setRightError(rRes.reason instanceof Error ? rRes.reason.message : String(rRes.reason));
        }
        setLoadingSources(false);
      };

      void load();
      return () => {
        cancelled = true;
      };
    }, [
      leftSource.kind,
      leftSource.path,
      leftSource.kind === "paste" ? leftSource.text : null,
      rightSource.kind,
      rightSource.path,
      rightSource.kind === "paste" ? rightSource.text : null,
      reloadTick,
      // Keep live buffer reactive when comparing any workspace file or buffer
      leftSource.path && (leftSource.kind === "buffer" || leftSource.kind === "file")
        ? buffers[leftSource.path]?.draftContent
        : null,
      rightSource.path && (rightSource.kind === "buffer" || rightSource.kind === "file")
        ? buffers[rightSource.path]?.draftContent
        : null,
      leftSource.path && leftSource.kind === "disk" ? buffers[leftSource.path]?.savedContent : null,
      rightSource.path && rightSource.kind === "disk" ? buffers[rightSource.path]?.savedContent : null,
    ]);

    // Real-time external disk polling when comparing files and right side has no unsaved local merge edits
    useEffect(() => {
      if (pasteMode || !isVisible) return;
      let cancelled = false;
      let checking = false;

      const pollDisk = async () => {
        if (checking || cancelled || stagedRightText !== null) return;
        checking = true;
        try {
          if (leftSource.kind !== "paste" && leftSource.path) {
            const leftBuf = buffers[leftSource.path];
            if (!leftBuf || leftBuf.draftContent === leftBuf.savedContent || leftSource.kind === "disk" || leftSource.kind === "git_head") {
              const nextLeft = await resolveSource(leftSource).catch(() => null);
              if (!cancelled && nextLeft !== null && nextLeft !== leftText) {
                setLeftText(nextLeft);
              }
            }
          }
          if (rightSource.kind !== "paste" && rightSource.path) {
            const rightBuf = buffers[rightSource.path];
            if (!rightBuf || rightBuf.draftContent === rightBuf.savedContent || rightSource.kind === "disk" || rightSource.kind === "git_head") {
              const nextRight = await resolveSource(rightSource).catch(() => null);
              if (!cancelled && nextRight !== null && nextRight !== rightText) {
                setRightText(nextRight);
              }
            }
          }
        } finally {
          checking = false;
        }
      };

      const onFocus = () => void pollDisk();
      const onVis = () => {
        if (!document.hidden) void pollDisk();
      };
      window.addEventListener("focus", onFocus);
      document.addEventListener("visibilitychange", onVis);
      const timer = window.setInterval(() => {
        if (!document.hidden) void pollDisk();
      }, 1500);
      return () => {
        cancelled = true;
        window.removeEventListener("focus", onFocus);
        document.removeEventListener("visibilitychange", onVis);
        window.clearInterval(timer);
      };
    }, [buffers, isVisible, leftSource, leftText, pasteMode, resolveSource, rightSource, rightText, stagedRightText]);

    // Mirror live buffer edits made in another tab / split pane immediately
    const liveLeftDraft =
      leftSource.path && (leftSource.kind === "buffer" || leftSource.kind === "file")
        ? buffers[leftSource.path]?.loaded
          ? buffers[leftSource.path].draftContent
          : undefined
        : leftSource.path && leftSource.kind === "disk"
          ? buffers[leftSource.path]?.loaded
            ? buffers[leftSource.path].savedContent
            : undefined
          : undefined;
    const liveRightDraft =
      rightSource.path && (rightSource.kind === "buffer" || rightSource.kind === "file")
        ? buffers[rightSource.path]?.loaded
          ? buffers[rightSource.path].draftContent
          : undefined
        : rightSource.path && rightSource.kind === "disk"
          ? buffers[rightSource.path]?.loaded
            ? buffers[rightSource.path].savedContent
            : undefined
          : undefined;

    useEffect(() => {
      if (liveLeftDraft !== undefined && liveLeftDraft !== leftText) {
        setLeftText(liveLeftDraft);
      }
    }, [liveLeftDraft, leftText]);

    useEffect(() => {
      if (liveRightDraft !== undefined && liveRightDraft !== effectiveRightText) {
        setRightText(liveRightDraft);
        setStagedRightText(null);
      }
    }, [liveRightDraft, effectiveRightText]);

    // Compute real word-level diff via core-code (similar) or honest browser fallback
    useEffect(() => {
      if (leftError || rightError) {
        setDiffResult(null);
        return;
      }
      if (!leftText && !effectiveRightText) {
        setDiffResult({ additions: 0, deletions: 0, hunks: [] });
        setComputeError(null);
        return;
      }

      let cancelled = false;
      setComputing(true);
      setComputeError(null);

      const timer = window.setTimeout(async () => {
        try {
          const res = await riffwaveApi.computeWordDiff(leftText, effectiveRightText, {
            ignoreWhitespace,
            contextLines: collapseContext ? 3 : 999999,
          });
          if (!cancelled) {
            setDiffResult(res);
          }
        } catch (err) {
          if (!cancelled) {
            setComputeError(err instanceof Error ? err.message : String(err));
            setDiffResult(null);
          }
        } finally {
          if (!cancelled) {
            setComputing(false);
          }
        }
      }, 150);

      return () => {
        cancelled = true;
        window.clearTimeout(timer);
      };
    }, [leftText, effectiveRightText, ignoreWhitespace, collapseContext, leftError, rightError]);

    const hunkCount = monacoDiffCount || (diffResult?.hunks.length ?? 0);

    useImperativeHandle(
      ref,
      () => ({
        nextDiff: () => monacoDiffRef.current?.jumpNext(),
        prevDiff: () => monacoDiffRef.current?.jumpPrev(),
        refresh: () => setReloadTick((t) => t + 1),
        focus: () => containerRef.current?.focus(),
      }),
      []
    );

    const handleSaveMerged = useCallback(async () => {
      if (!rightEditablePath || stagedRightText === null) return;
      setSavingMerge(true);
      try {
        const { root, rel } = splitFileForFs(workspacePath, rightEditablePath);
        await riffwaveApi.writeFileAtomic(root, rel, stagedRightText);
        onApplyRightContent(rightEditablePath, stagedRightText, true);
        setRightText(stagedRightText);
        setStagedRightText(null);
        setReloadTick((t) => t + 1);
        onNotify("success", tr("合并结果已原子保存", "Merged result saved"), rightEditablePath);
      } catch (err) {
        onNotify("error", tr("保存合并结果失败", "Failed to save merged result"), err instanceof Error ? err.message : String(err));
      } finally {
        setSavingMerge(false);
      }
    }, [rightEditablePath, stagedRightText, workspacePath, onApplyRightContent, onNotify, tr]);

    return (
      <div
        ref={containerRef}
        tabIndex={-1}
        onMouseDown={onFocusPane}
        className="flex-1 flex flex-col min-h-0 min-w-0 outline-none"
        style={{
          boxShadow: isFocusedPane
            ? "inset 0 1px 0 color-mix(in srgb, var(--accent-primary) 55%, transparent)"
            : undefined,
        }}
      >
        {/* Source Pickers & Swap Bar */}
        <div
          className="min-h-10 px-3 py-1.5 border-b flex flex-wrap items-center justify-between gap-2 shrink-0"
          style={{
            backgroundColor: "var(--bg-panel)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            <FileSourcePicker
              workspacePath={workspacePath}
              isTauri={isTauri}
              spec={leftSource}
              activeFilePath={activeFilePath}
              onSelect={(next) => onUpdateSources({ left: next, right: rightSource })}
            />
            <button
              type="button"
              onClick={() =>
                onUpdateSources({
                  left:
                    rightSource.kind === "paste"
                      ? { kind: "paste", text: rightText }
                      : rightSource,
                  right:
                    leftSource.kind === "paste"
                      ? { kind: "paste", text: leftText }
                      : leftSource,
                })
              }
              className="rw-btn rw-btn-ghost p-1"
              title={tr("交换左右来源", "Swap left and right")}
            >
              <ArrowLeftRight className="w-3.5 h-3.5" />
            </button>
            <FileSourcePicker
              workspacePath={workspacePath}
              isTauri={isTauri}
              spec={rightSource}
              activeFilePath={activeFilePath}
              onSelect={(next) => onUpdateSources({ left: leftSource, right: next })}
            />
            <button
              type="button"
              onClick={() => setReloadTick((t) => t + 1)}
              className="rw-btn rw-btn-ghost p-1"
              title={tr("刷新比对", "Refresh diff")}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingSources ? "animate-spin" : ""}`} />
            </button>

            {!pasteMode && (
              <button
                type="button"
                onClick={() =>
                  onUpdateSources({
                    left: { kind: "paste", text: leftText },
                    right: { kind: "paste", text: effectiveRightText },
                  })
                }
                className="rw-btn rw-btn-ghost text-caption py-0.5 px-2"
              >
                {tr("粘贴文本比对", "Compare Pasted Text")}
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            {computing && (
              <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent-primary)]" />
            )}
            {diffResult && !computing && (
              <div className="flex items-center gap-1 font-mono-code tabular-nums text-caption">
                <span
                  className="rw-badge py-0 px-1.5"
                  style={{
                    backgroundColor: "var(--status-ok-soft)",
                    color: "var(--status-ok)",
                  }}
                >
                  +{diffResult.additions}
                </span>
                <span
                  className="rw-badge py-0 px-1.5"
                  style={{
                    backgroundColor: "var(--status-err-soft)",
                    color: "var(--status-err)",
                  }}
                >
                  -{diffResult.deletions}
                </span>
                {hunkCount > 0 && (
                  <span className="text-[var(--text-muted)] px-1">
                    {tr(`${activeHunkIdx + 1}/${hunkCount} 处差异`, `${activeHunkIdx + 1}/${hunkCount} diffs`)}
                  </span>
                )}
              </div>
            )}

            <button
              type="button"
              disabled={hunkCount === 0}
              onClick={() => monacoDiffRef.current?.jumpPrev()}
              className="rw-btn rw-btn-ghost p-1"
              title={tr("上一处差异 (Shift+F7)", "Previous diff (Shift+F7)")}
            >
              <ChevronUp className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={hunkCount === 0}
              onClick={() => monacoDiffRef.current?.jumpNext()}
              className="rw-btn rw-btn-ghost p-1"
              title={tr("下一处差异 (F7)", "Next diff (F7)")}
            >
              <ChevronDown className="w-3.5 h-3.5" />
            </button>

            <div
              className="flex items-center p-0.5 rounded-[var(--radius-sm)] border"
              style={{
                backgroundColor: "var(--bg-inset)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <button
                type="button"
                onClick={() => setDiffLayout("split")}
                className="flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-caption cursor-pointer"
                style={{
                  backgroundColor: diffLayout === "split" ? "var(--bg-elevated)" : "transparent",
                  color: diffLayout === "split" ? "var(--text-primary)" : "var(--text-muted)",
                }}
              >
                <Columns2 className="w-3 h-3" />
                {tr("双栏", "Split")}
              </button>
              <button
                type="button"
                onClick={() => setDiffLayout("inline")}
                className="flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-caption cursor-pointer"
                style={{
                  backgroundColor: diffLayout === "inline" ? "var(--bg-elevated)" : "transparent",
                  color: diffLayout === "inline" ? "var(--text-primary)" : "var(--text-muted)",
                }}
              >
                <Rows2 className="w-3 h-3" />
                {tr("行内", "Inline")}
              </button>
            </div>

            <button
              type="button"
              onClick={() => setIgnoreWhitespace((v) => !v)}
              className="rw-btn text-caption py-0.5 px-2"
              style={
                ignoreWhitespace
                  ? {
                      backgroundColor: "var(--accent-primary-soft)",
                      borderColor: "var(--accent-primary)",
                      color: "var(--accent-primary)",
                    }
                  : undefined
              }
              title={tr("忽略空白差异", "Ignore whitespace")}
            >
              {tr("忽略空白", "Ignore WS")}
            </button>

            <button
              type="button"
              onClick={() => setCollapseContext((v) => !v)}
              className="rw-btn text-caption py-0.5 px-2"
              style={
                collapseContext
                  ? {
                      backgroundColor: "var(--bg-selected)",
                      borderColor: "var(--border-strong)",
                    }
                  : undefined
              }
              title={tr("折叠未变更上下文", "Collapse unchanged context")}
            >
              {tr("折叠未变更", "Collapse")}
            </button>

            <button
              type="button"
              onClick={() => setWordWrap((v) => !v)}
              className="rw-btn rw-btn-ghost p-1"
              style={
                wordWrap
                  ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)" }
                  : undefined
              }
              title={tr("自动换行", "Word wrap")}
            >
              <WrapText className="w-3.5 h-3.5" />
            </button>

            {stagedRightText !== null && rightEditablePath && (
              <>
                <button
                  type="button"
                  onClick={() => setStagedRightText(null)}
                  className="rw-btn rw-btn-ghost text-caption py-0.5 px-2"
                >
                  {tr("撤销合并", "Discard Merge")}
                </button>
                <button
                  type="button"
                  disabled={savingMerge}
                  onClick={() => void handleSaveMerged()}
                  className="rw-btn rw-btn-primary text-caption py-0.5 px-2"
                >
                  {savingMerge ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <Save className="w-3 h-3" />
                  )}
                  {tr("保存合并结果", "Save Merged")}
                </button>
              </>
            )}

            {diffResult && (diffResult.additions > 0 || diffResult.deletions > 0) && (
              <button
                type="button"
                onClick={() => onHandoffDiffToAi(diffResult, leftLabel, rightLabel)}
                className="rw-btn text-caption py-0.5 px-2"
                title={tr("移交 AI 分析此差异", "Analyze this diff with AI")}
              >
                <Sparkles className="w-3 h-3 text-[var(--accent-primary)]" />
                <span>{tr("AI 分析", "AI Review")}</span>
              </button>
            )}
          </div>
        </div>

        {/* Collapsible Paste Textareas — ONLY shown when user chooses Custom Paste */}
        {pasteMode && (
          <div
            className="border-b p-2.5 grid grid-cols-1 md:grid-cols-2 gap-2.5 shrink-0"
            style={{
              backgroundColor: "var(--bg-inset)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <textarea
              value={leftText}
              onChange={(e) => {
                const v = e.target.value;
                setLeftText(v);
                onUpdateSources({
                  left: { kind: "paste", text: v },
                  right: rightSource,
                });
              }}
              spellCheck={false}
              placeholder={tr("在此粘贴左侧原文本...", "Paste original text here...")}
              className="rw-input w-full h-[110px] p-2 font-mono-code text-footnote resize-y rw-scroll"
              style={{ backgroundColor: "var(--bg-elevated)" }}
            />
            <textarea
              value={rightText}
              onChange={(e) => {
                const v = e.target.value;
                setRightText(v);
                onUpdateSources({
                  left: leftSource,
                  right: { kind: "paste", text: v },
                });
              }}
              spellCheck={false}
              placeholder={tr("在此粘贴右侧新文本...", "Paste modified text here...")}
              className="rw-input w-full h-[110px] p-2 font-mono-code text-footnote resize-y rw-scroll"
              style={{ backgroundColor: "var(--bg-elevated)" }}
            />
          </div>
        )}

        {/* Diff Body */}
        <div
          className="flex-1 flex flex-col min-h-0 overflow-hidden"
          style={{ backgroundColor: "var(--code-bg)" }}
        >
          {leftError || rightError || computeError ? (
            <div className="flex-1 flex items-center justify-center p-6">
              <div
                className="max-w-[500px] w-full rounded-[var(--radius-md)] border p-4 space-y-2 text-center"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  borderColor: "var(--border-default)",
                }}
              >
                <GitCompareArrows className="w-5 h-5 mx-auto text-[var(--status-warn)]" />
                <div className="text-body-sm font-semibold text-[var(--text-primary)]">
                  {tr("无法计算差异", "Unable to compute diff")}
                </div>
                {leftError && (
                  <div className="text-footnote text-[var(--status-err)] break-words">
                    {tr(`左侧（${leftLabel}）：`, `Left (${leftLabel}): `)}{leftError}
                  </div>
                )}
                {rightError && (
                  <div className="text-footnote text-[var(--status-err)] break-words">
                    {tr(`右侧（${rightLabel}）：`, `Right (${rightLabel}): `)}{rightError}
                  </div>
                )}
                {computeError && (
                  <div className="text-footnote text-[var(--status-err)] break-words">
                    {computeError}
                  </div>
                )}
              </div>
            </div>
          ) : loadingSources && !diffResult ? (
            <div className="flex-1 flex flex-col items-center justify-center gap-2 text-footnote text-[var(--syn-comment)]">
              <Loader2 className="w-5 h-5 animate-spin text-[var(--accent-primary)]" />
              {tr("正在加载比对来源...", "Loading sources...")}
            </div>
          ) : diffResult && diffResult.hunks.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center gap-1.5 text-center p-6">
              <div className="text-body-sm font-semibold text-[var(--status-ok)]">
                {!leftText && !effectiveRightText
                  ? tr("请选择来源或粘贴文本开始比对", "Select sources or paste text to compare")
                  : tr("两侧内容完全一致", "Files are identical")}
              </div>
              <div className="text-footnote text-[var(--text-muted)]">
                {leftLabel} ↔ {rightLabel}
              </div>
            </div>
          ) : (
            <Suspense
              fallback={
                <div className="flex-1 p-4 space-y-2">
                  <Skeleton height={14} width="60%" />
                  <Skeleton height={14} width="80%" />
                  <Skeleton height={14} width="45%" />
                </div>
              }
            >
              <LazyRiffDiffView
                ref={monacoDiffRef}
                modelKey={`${leftSource.kind}:${leftSource.path ?? "paste"}::${rightSource.kind}:${rightSource.path ?? "paste"}`}
                filePath={rightEditablePath || leftLabel || "diff.txt"}
                language={language}
                original={leftText}
                modified={effectiveRightText}
                sideBySide={diffLayout === "split"}
                wordWrap={wordWrap}
                ignoreTrimWhitespace={ignoreWhitespace}
                contextLines={collapseContext ? 3 : 5000}
                readOnly={!rightEditablePath}
                leftTitle={leftLabel}
                rightTitle={rightLabel}
                onDiffStatsChange={(st) => {
                  setMonacoDiffCount(st.total);
                  setActiveHunkIdx(st.activeIndex);
                }}
                onChangeModified={
                  rightEditablePath
                    ? (next) => {
                        setStagedRightText(next);
                        onApplyRightContent(rightEditablePath, next, false);
                      }
                    : undefined
                }
              />
            </Suspense>
          )}
        </div>
      </div>
    );
  }
);
