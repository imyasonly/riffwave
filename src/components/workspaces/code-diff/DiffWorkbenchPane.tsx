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
import { SegmentedControl, Skeleton } from "@/components/ui";

const LazyMonacoDiffView = lazy(() =>
  import("./MonacoDiffView").then((m) => ({ default: m.MonacoDiffView }))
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
  UnfoldVertical,
  WrapText,
} from "lucide-react";
import { splitFileForFs } from "@/lib/file-path";
import { riffwaveApi } from "@/lib/riffwave-api";
import { tokenizeCodeLine } from "@/lib/syntax";
import type {
  WordDiffHunk,
  WordDiffLine,
  WordDiffResult,
  WorkspaceFileEntry,
} from "@/types/riffwave";
import {
  alignSplitRows,
  getFileName,
  inferLanguageTag,
  sanitizeTokenClass,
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

const SOURCE_LABELS: Record<DiffSourceKind, string> = {
  git_head: "Git HEAD",
  disk: "已保存版本",
  buffer: "当前缓冲区",
  file: "工作区文件",
  paste: "自定义粘贴",
};

function formatSourceCaption(spec: DiffSourceSpec): string {
  if (spec.label) return spec.label;
  const name = spec.path ? getFileName(spec.path) : "";
  switch (spec.kind) {
    case "git_head":
      return name ? `${name} (HEAD)` : "Git HEAD";
    case "disk":
      return name ? `${name} (磁盘)` : "已保存版本";
    case "buffer":
      return name ? `${name} (缓冲区)` : "当前缓冲区";
    case "file":
      return name || "选择文件...";
    case "paste":
      return "粘贴文本";
  }
}

function renderDiffLineContent(
  line: WordDiffLine,
  language: string,
  emphasizeBgVar: string
) {
  const fullText = line.spans.map((s) => s.text).join("");
  if (fullText.length === 0) return "\u00A0";

  // Context lines get clean syntax highlighting (no italics)
  if (line.kind === "context") {
    return tokenizeCodeLine(fullText, language).map((tok, ti) => (
      <span
        key={ti}
        className={sanitizeTokenClass(tok.cls)}
        style={{ fontStyle: "normal" }}
      >
        {tok.text}
      </span>
    ));
  }

  // Changed lines preserve syntax coloring while layering word-level emphasis spans
  const tokens = tokenizeCodeLine(fullText, language);
  const emphasizedRanges: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  for (const sp of line.spans) {
    if (sp.emphasized && sp.text.length > 0) {
      emphasizedRanges.push({ start: cursor, end: cursor + sp.text.length });
    }
    cursor += sp.text.length;
  }

  const out: React.ReactNode[] = [];
  let pos = 0;
  let rIdx = 0;
  let k = 0;

  for (const tok of tokens) {
    const tStart = pos;
    const tEnd = pos + tok.text.length;
    const cls = sanitizeTokenClass(tok.cls);

    while (rIdx < emphasizedRanges.length && emphasizedRanges[rIdx].end <= tStart) {
      rIdx += 1;
    }

    let c = tStart;
    let scan = rIdx;
    while (scan < emphasizedRanges.length && emphasizedRanges[scan].start < tEnd) {
      const r = emphasizedRanges[scan];
      const hs = Math.max(c, r.start);
      const he = Math.min(tEnd, r.end);
      if (hs > c) {
        out.push(
          <span key={k++} className={cls} style={{ fontStyle: "normal" }}>
            {fullText.slice(c, hs)}
          </span>
        );
      }
      if (he > hs) {
        out.push(
          <span
            key={k++}
            className={`${cls ?? ""} rounded-[2px]`}
            style={{
              fontStyle: "normal",
              backgroundColor: emphasizeBgVar,
            }}
          >
            {fullText.slice(hs, he)}
          </span>
        );
        c = he;
      }
      if (r.end <= tEnd) scan += 1;
      else break;
    }
    if (c < tEnd) {
      out.push(
        <span key={k++} className={cls} style={{ fontStyle: "normal" }}>
          {fullText.slice(c, tEnd)}
        </span>
      );
    }
    pos = tEnd;
  }

  return out;
}

function applyHunkLeftToRight(rightText: string, hunk: WordDiffHunk): string {
  const rightLines = rightText.replace(/\r\n/g, "\n").split("\n");
  const removedLines: string[] = [];
  const addedLines: string[] = [];
  let minNewLine = Infinity;
  let maxNewLine = 0;

  for (const line of hunk.lines) {
    const text = line.spans.map((s) => s.text).join("");
    if (line.kind === "removed") {
      removedLines.push(text);
    } else if (line.kind === "added") {
      addedLines.push(text);
      if (typeof line.newLine === "number") {
        minNewLine = Math.min(minNewLine, line.newLine);
        maxNewLine = Math.max(maxNewLine, line.newLine);
      }
    }
  }

  // Build full hunk replacement anchored accurately by new-side context lines when possible
  const hunkNewFull: string[] = [];
  const hunkOldFull: string[] = [];
  let anchorNewLine: number | null = null;
  for (const line of hunk.lines) {
    const text = line.spans.map((s) => s.text).join("");
    if (line.kind === "context") {
      if (anchorNewLine === null && typeof line.newLine === "number") {
        anchorNewLine = line.newLine;
      }
      hunkNewFull.push(text);
      hunkOldFull.push(text);
    } else if (line.kind === "added") {
      if (anchorNewLine === null && typeof line.newLine === "number") {
        anchorNewLine = line.newLine;
      }
      hunkNewFull.push(text);
    } else {
      hunkOldFull.push(text);
    }
  }

  if (anchorNewLine !== null) {
    const startIdx = Math.max(0, anchorNewLine - 1);
    const deleteCount = hunkNewFull.length;
    rightLines.splice(startIdx, deleteCount, ...hunkOldFull);
    return rightLines.join("\n");
  }

  // Pure deletion hunk (insert removed lines at hunk.newStart)
  if (removedLines.length > 0 && addedLines.length === 0) {
    const insertAt = Math.max(0, Math.min(rightLines.length, hunk.newStart - 1));
    rightLines.splice(insertAt, 0, ...removedLines);
    return rightLines.join("\n");
  }

  if (maxNewLine >= minNewLine && Number.isFinite(minNewLine)) {
    rightLines.splice(minNewLine - 1, maxNewLine - minNewLine + 1, ...removedLines);
  }
  return rightLines.join("\n");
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
        title={spec.path || formatSourceCaption(spec)}
      >
        <span className="flex items-center gap-1.5 min-w-0">
          <FileCode2 className="w-3 h-3 text-[var(--accent-primary)] shrink-0" />
          <span className="font-mono-code truncate">{formatSourceCaption(spec)}</span>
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
                <span className="text-[var(--text-primary)]">{SOURCE_LABELS[kind]}</span>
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
              placeholder={isTauri ? "选择工作区任意文件..." : "桌面端支持选择文件"}
              className="rw-input flex-1 py-0.5 px-1.5 text-caption font-mono-code"
              autoFocus
            />
          </div>

          <div className="flex-1 overflow-y-auto rw-scroll p-1 space-y-0.5">
            {loadingFiles ? (
              <div className="py-5 flex items-center justify-center gap-1.5 text-caption text-[var(--text-muted)]">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent-primary)]" />
                加载文件列表...
              </div>
            ) : filteredFiles.length === 0 ? (
              <div className="py-4 text-center text-caption text-[var(--text-muted)]">
                {isTauri ? "无匹配文件" : "浏览器预览模式请使用粘贴文本比对"}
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
    const [diffLayout, setDiffLayout] = useState<"split" | "inline">("split");
    const [diffRenderer, setDiffRenderer] = useState<"monaco" | "hunks">("monaco");
    const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
    const [collapseContext, setCollapseContext] = useState(true);
    const [wordWrap, setWordWrap] = useState(false);
    const [expandedGaps, setExpandedGaps] = useState<Record<number, boolean>>({});
    const [activeHunkIdx, setActiveHunkIdx] = useState(0);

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

    const leftScrollRef = useRef<HTMLDivElement | null>(null);
    const rightScrollRef = useRef<HTMLDivElement | null>(null);
    const syncingScrollRef = useRef<"left" | "right" | null>(null);
    const hunkRefs = useRef<Array<HTMLDivElement | null>>([]);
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

    const leftLabel = formatSourceCaption(leftSource);
    const rightLabel = formatSourceCaption(rightSource);

    // Resolve text from a DiffSourceSpec
    const resolveSource = useCallback(
      async (spec: DiffSourceSpec): Promise<string> => {
        if (spec.kind === "paste") {
          return spec.text ?? "";
        }
        const path = spec.path;
        if (!path) {
          throw new Error("尚未选择要比对的文件路径");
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
            throw new Error("外部独立文件不支持与 Git HEAD 对比");
          }
          return await riffwaveApi.gitFileHead(root, rel);
        }
        const { root, rel } = splitFileForFs(workspacePath, path);
        const full = await riffwaveApi.readFullFileText(root, rel);
        return full.content;
      },
      [buffers, workspacePath]
    );

    // Load left & right source text whenever specs or explicit reload change
    useEffect(() => {
      let cancelled = false;
      setStagedRightText(null);
      setExpandedGaps({});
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
      // Keep live buffer reactive when comparing buffer
      leftSource.kind === "buffer" && leftSource.path ? buffers[leftSource.path]?.draftContent : null,
      rightSource.kind === "buffer" && rightSource.path ? buffers[rightSource.path]?.draftContent : null,
    ]);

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

    const hunkCount = diffResult?.hunks.length ?? 0;

    const jumpToHunk = useCallback(
      (idx: number) => {
        if (hunkCount === 0) return;
        const wrapped = ((idx % hunkCount) + hunkCount) % hunkCount;
        setActiveHunkIdx(wrapped);
        const node = hunkRefs.current[wrapped];
        node?.scrollIntoView({ block: "center", behavior: "smooth" });
      },
      [hunkCount]
    );

    useImperativeHandle(
      ref,
      () => ({
        nextDiff: () => jumpToHunk(activeHunkIdx + 1),
        prevDiff: () => jumpToHunk(activeHunkIdx - 1),
        refresh: () => setReloadTick((t) => t + 1),
        focus: () => containerRef.current?.focus(),
      }),
      [jumpToHunk, activeHunkIdx]
    );

    const handleSyncScroll = (side: "left" | "right") => {
      if (syncingScrollRef.current && syncingScrollRef.current !== side) return;
      const source = side === "left" ? leftScrollRef.current : rightScrollRef.current;
      const target = side === "left" ? rightScrollRef.current : leftScrollRef.current;
      if (!source || !target) return;
      syncingScrollRef.current = side;
      target.scrollTop = source.scrollTop;
      target.scrollLeft = source.scrollLeft;
      window.requestAnimationFrame(() => {
        if (syncingScrollRef.current === side) syncingScrollRef.current = null;
      });
    };

    const handleApplyHunk = useCallback(
      (hunk: WordDiffHunk) => {
        if (!rightEditablePath) return;
        const next = applyHunkLeftToRight(effectiveRightText, hunk);
        setStagedRightText(next);
        onApplyRightContent(rightEditablePath, next, false);
        onNotify("info", "已将左侧差异块应用到右侧", "点击「保存合并结果」原子写入磁盘");
      },
      [rightEditablePath, effectiveRightText, onApplyRightContent, onNotify]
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
        onNotify("success", "合并结果已原子保存", rightEditablePath);
      } catch (err) {
        onNotify("error", "保存合并结果失败", err instanceof Error ? err.message : String(err));
      } finally {
        setSavingMerge(false);
      }
    }, [rightEditablePath, stagedRightText, workspacePath, onApplyRightContent, onNotify]);

    const leftLinesAll = useMemo(() => leftText.replace(/\r\n/g, "\n").split("\n"), [leftText]);
    const rightLinesAll = useMemo(
      () => effectiveRightText.replace(/\r\n/g, "\n").split("\n"),
      [effectiveRightText]
    );

    const renderGapSeparator = (gapKey: number, oldFrom: number, oldTo: number, newFrom: number) => {
      const hiddenCount = oldTo - oldFrom;
      if (hiddenCount <= 0) return null;
      if (expandedGaps[gapKey]) {
        const gapRows = [];
        for (let i = 0; i < hiddenCount; i += 1) {
          const text = leftLinesAll[oldFrom + i] ?? "";
          gapRows.push(
            <div
              key={`gap-ln-${gapKey}-${i}`}
              className="flex px-2 font-mono-code text-footnote leading-[1.6]"
              style={{ color: "var(--code-text)" }}
            >
              <span className="w-10 shrink-0 text-right pr-2 select-none tabular-nums text-[var(--syn-comment)]">
                {oldFrom + i + 1}
              </span>
              <span className="w-10 shrink-0 text-right pr-2 select-none tabular-nums text-[var(--syn-comment)]">
                {newFrom + i + 1}
              </span>
              <span className="w-4 shrink-0" />
              <span className={wordWrap ? "whitespace-pre-wrap break-all flex-1" : "whitespace-pre flex-1"}>
                {text.length === 0
                  ? "\u00A0"
                  : tokenizeCodeLine(text, language).map((tok, ti) => (
                      <span
                        key={ti}
                        className={sanitizeTokenClass(tok.cls)}
                        style={{ fontStyle: "normal" }}
                      >
                        {tok.text}
                      </span>
                    ))}
              </span>
            </div>
          );
        }
        return <div key={`gap-exp-${gapKey}`}>{gapRows}</div>;
      }

      return (
        <button
          key={`gap-btn-${gapKey}`}
          type="button"
          onClick={() => setExpandedGaps((prev) => ({ ...prev, [gapKey]: true }))}
          className="w-full py-1 px-3 flex items-center justify-center gap-1.5 text-caption font-mono-code border-y cursor-pointer hover:bg-[var(--bg-hover)] transition-colors"
          style={{
            backgroundColor: "var(--bg-inset)",
            borderColor: "var(--border-subtle)",
            color: "var(--text-muted)",
          }}
        >
          <UnfoldVertical className="w-3 h-3" />
          <span>… 折叠 {hiddenCount} 行未变更 …</span>
        </button>
      );
    };

    const splitFlatRows = useMemo(() => {
      if (!diffResult) return [];
      const items: Array<
        | { kind: "hunkHeader"; hunkIdx: number; hunk: WordDiffHunk }
        | { kind: "line"; hunkIdx: number; left: WordDiffLine | null; right: WordDiffLine | null }
        | { kind: "gap"; gapKey: number; oldFrom: number; oldTo: number; newFrom: number; newTo: number }
      > = [];

      let prevOldEnd = 0;
      let prevNewEnd = 0;

      diffResult.hunks.forEach((hunk, hi) => {
        const oldStart0 = Math.max(0, hunk.oldStart - 1);
        const newStart0 = Math.max(0, hunk.newStart - 1);
        if (collapseContext && oldStart0 > prevOldEnd) {
          items.push({
            kind: "gap",
            gapKey: hi,
            oldFrom: prevOldEnd,
            oldTo: oldStart0,
            newFrom: prevNewEnd,
            newTo: newStart0,
          });
        }
        items.push({ kind: "hunkHeader", hunkIdx: hi, hunk });
        const rows = alignSplitRows(hunk.lines);
        for (const r of rows) {
          items.push({ kind: "line", hunkIdx: hi, left: r.left, right: r.right });
        }
        let maxOld = hunk.oldStart;
        let maxNew = hunk.newStart;
        for (const l of hunk.lines) {
          if (typeof l.oldLine === "number") maxOld = Math.max(maxOld, l.oldLine);
          if (typeof l.newLine === "number") maxNew = Math.max(maxNew, l.newLine);
        }
        prevOldEnd = maxOld;
        prevNewEnd = maxNew;
      });

      if (collapseContext && diffResult.hunks.length > 0 && leftLinesAll.length > prevOldEnd) {
        items.push({
          kind: "gap",
          gapKey: diffResult.hunks.length,
          oldFrom: prevOldEnd,
          oldTo: leftLinesAll.length,
          newFrom: prevNewEnd,
          newTo: rightLinesAll.length,
        });
      }

      return items;
    }, [diffResult, collapseContext, leftLinesAll.length, rightLinesAll.length]);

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
              title="交换左右来源"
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
              title="刷新比对"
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
                粘贴文本比对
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
                    {activeHunkIdx + 1}/{hunkCount} 处差异
                  </span>
                )}
              </div>
            )}

            <button
              type="button"
              disabled={hunkCount === 0}
              onClick={() => jumpToHunk(activeHunkIdx - 1)}
              className="rw-btn rw-btn-ghost p-1"
              title="上一处差异 (Shift+F7)"
            >
              <ChevronUp className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={hunkCount === 0}
              onClick={() => jumpToHunk(activeHunkIdx + 1)}
              className="rw-btn rw-btn-ghost p-1"
              title="下一处差异 (F7)"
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
                双栏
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
                行内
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
              title="忽略空白差异"
            >
              忽略空白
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
              title="折叠未变更上下文"
            >
              折叠未变更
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
              title="自动换行"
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
                  撤销合并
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
                  保存合并结果
                </button>
              </>
            )}

            {diffResult && (diffResult.additions > 0 || diffResult.deletions > 0) && (
              <button
                type="button"
                onClick={() => onHandoffDiffToAi(diffResult, leftLabel, rightLabel)}
                className="rw-btn text-caption py-0.5 px-2"
                title="移交 AI 分析此差异"
              >
                <Sparkles className="w-3 h-3 text-[var(--accent-primary)]" />
                <span>AI 分析</span>
              </button>
            )}

            <SegmentedControl<"monaco" | "hunks">
              ariaLabel="对比渲染方式"
              value={diffRenderer}
              onChange={setDiffRenderer}
              options={[
                { id: "monaco", label: "Monaco" },
                { id: "hunks", label: "块合并" },
              ]}
            />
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
              placeholder="在此粘贴左侧原文本..."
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
              placeholder="在此粘贴右侧新文本..."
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
                  无法计算差异
                </div>
                {leftError && (
                  <div className="text-footnote text-[var(--status-err)] break-words">
                    左侧（{leftLabel}）：{leftError}
                  </div>
                )}
                {rightError && (
                  <div className="text-footnote text-[var(--status-err)] break-words">
                    右侧（{rightLabel}）：{rightError}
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
              正在加载比对来源...
            </div>
          ) : diffResult && diffResult.hunks.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center gap-1.5 text-center p-6">
              <div className="text-body-sm font-semibold text-[var(--status-ok)]">
                {!leftText && !effectiveRightText ? "请选择来源或粘贴文本开始比对" : "两侧内容完全一致"}
              </div>
              <div className="text-footnote text-[var(--text-muted)]">
                {leftLabel} ↔ {rightLabel}
              </div>
            </div>
          ) : diffRenderer === "monaco" ? (
            <Suspense
              fallback={
                <div className="flex-1 p-4 space-y-2">
                  <Skeleton height={14} width="60%" />
                  <Skeleton height={14} width="80%" />
                  <Skeleton height={14} width="45%" />
                </div>
              }
            >
              <LazyMonacoDiffView
                filePath={rightEditablePath || leftLabel || "diff.txt"}
                language={language}
                original={leftText}
                modified={effectiveRightText}
                sideBySide={diffLayout === "split"}
                wordWrap={wordWrap}
                ignoreTrimWhitespace={ignoreWhitespace}
                readOnly={!rightEditablePath}
                onChangeModified={
                  rightEditablePath ? (next) => setStagedRightText(next) : undefined
                }
              />
            </Suspense>
          ) : diffLayout === "split" ? (
            /* Synchronized-Scroll Split Side-by-Side */
            <div className="flex-1 grid grid-cols-2 min-h-0 overflow-hidden">
              {/* Left Column */}
              <div
                ref={leftScrollRef}
                onScroll={() => handleSyncScroll("left")}
                className="min-w-0 min-h-0 overflow-auto rw-scroll border-r selectable font-mono-code text-footnote leading-[1.65]"
                style={{
                  borderColor: "var(--code-border)",
                  color: "var(--code-text)",
                }}
              >
                <div className={wordWrap ? "w-full" : "min-w-max"}>
                  {splitFlatRows.map((item, idx) => {
                    if (item.kind === "gap") {
                      return renderGapSeparator(
                        item.gapKey,
                        item.oldFrom,
                        item.oldTo,
                        item.newFrom
                      );
                    }
                    if (item.kind === "hunkHeader") {
                      const isActive = item.hunkIdx === activeHunkIdx;
                      return (
                        <div
                          key={`lh-${item.hunkIdx}`}
                          ref={(el) => {
                            hunkRefs.current[item.hunkIdx] = el;
                          }}
                          className="h-7 px-3 flex items-center justify-between border-y text-caption tabular-nums"
                          style={{
                            backgroundColor: isActive
                              ? "color-mix(in srgb, var(--accent-cyan) 14%, var(--code-header-bg))"
                              : "var(--code-header-bg)",
                            borderColor: "var(--code-border)",
                            color: "var(--accent-cyan)",
                          }}
                        >
                          <span className="truncate">{item.hunk.header}</span>
                          {rightEditablePath && (
                            <button
                              type="button"
                              onClick={() => handleApplyHunk(item.hunk)}
                              className="px-1.5 py-0.5 rounded-[var(--radius-xs)] border text-micro cursor-pointer hover:bg-[var(--bg-hover)] shrink-0 ml-2"
                              style={{
                                borderColor: "var(--border-default)",
                                color: "var(--text-primary)",
                              }}
                              title="采纳左侧此差异块到右侧"
                            >
                              &gt;&gt; 采纳
                            </button>
                          )}
                        </div>
                      );
                    }
                    const l = item.left;
                    return (
                      <div
                        key={`ll-${idx}`}
                        className="flex px-2 min-h-[20px]"
                        style={{
                          backgroundColor:
                            l?.kind === "removed"
                              ? "var(--diff-del-bg)"
                              : l === null
                                ? "color-mix(in srgb, var(--bg-inset) 70%, transparent)"
                                : "transparent",
                        }}
                      >
                        <span className="w-10 shrink-0 pr-2 text-right select-none tabular-nums text-[var(--syn-comment)]">
                          {l?.oldLine ?? ""}
                        </span>
                        <span className="w-4 shrink-0 text-center select-none font-semibold">
                          {l?.kind === "removed" ? (
                            <span style={{ color: "var(--status-err)" }}>-</span>
                          ) : (
                            " "
                          )}
                        </span>
                        <span className={`flex-1 ${wordWrap ? "whitespace-pre-wrap break-all" : "whitespace-pre"}`}>
                          {l
                            ? renderDiffLineContent(l, language, "var(--diff-del-word)")
                            : "\u00A0"}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Right Column */}
              <div
                ref={rightScrollRef}
                onScroll={() => handleSyncScroll("right")}
                className="min-w-0 min-h-0 overflow-auto rw-scroll selectable font-mono-code text-footnote leading-[1.65]"
                style={{ color: "var(--code-text)" }}
              >
                <div className={wordWrap ? "w-full" : "min-w-max"}>
                  {splitFlatRows.map((item, idx) => {
                    if (item.kind === "gap") {
                      return renderGapSeparator(
                        item.gapKey,
                        item.oldFrom,
                        item.oldTo,
                        item.newFrom
                      );
                    }
                    if (item.kind === "hunkHeader") {
                      const isActive = item.hunkIdx === activeHunkIdx;
                      return (
                        <div
                          key={`rh-${item.hunkIdx}`}
                          className="h-7 px-3 flex items-center justify-between border-y text-caption tabular-nums"
                          style={{
                            backgroundColor: isActive
                              ? "color-mix(in srgb, var(--accent-cyan) 14%, var(--code-header-bg))"
                              : "var(--code-header-bg)",
                            borderColor: "var(--code-border)",
                            color: "var(--accent-cyan)",
                          }}
                        >
                          <span className="truncate">{rightLabel}</span>
                          {rightEditablePath && (
                            <button
                              type="button"
                              onClick={() => handleApplyHunk(item.hunk)}
                              className="px-1.5 py-0.5 rounded-[var(--radius-xs)] border text-micro cursor-pointer hover:bg-[var(--bg-hover)] shrink-0 ml-2"
                              style={{
                                borderColor: "var(--border-default)",
                                color: "var(--text-primary)",
                              }}
                              title="用左侧内容还原右侧此块"
                            >
                              &lt;&lt; 还原
                            </button>
                          )}
                        </div>
                      );
                    }
                    const r = item.right;
                    return (
                      <div
                        key={`rl-${idx}`}
                        className="flex px-2 min-h-[20px]"
                        style={{
                          backgroundColor:
                            r?.kind === "added"
                              ? "var(--diff-add-bg)"
                              : r === null
                                ? "color-mix(in srgb, var(--bg-inset) 70%, transparent)"
                                : "transparent",
                        }}
                      >
                        <span className="w-10 shrink-0 pr-2 text-right select-none tabular-nums text-[var(--syn-comment)]">
                          {r?.newLine ?? ""}
                        </span>
                        <span className="w-4 shrink-0 text-center select-none font-semibold">
                          {r?.kind === "added" ? (
                            <span style={{ color: "var(--status-ok)" }}>+</span>
                          ) : (
                            " "
                          )}
                        </span>
                        <span className={`flex-1 ${wordWrap ? "whitespace-pre-wrap break-all" : "whitespace-pre"}`}>
                          {r
                            ? renderDiffLineContent(r, language, "var(--diff-add-word)")
                            : "\u00A0"}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          ) : (
            /* Unified Inline View */
            <div
              className="flex-1 min-h-0 overflow-auto rw-scroll selectable font-mono-code text-footnote leading-[1.65]"
              style={{ color: "var(--code-text)" }}
            >
              <div className={wordWrap ? "w-full" : "min-w-max"}>
                {diffResult?.hunks.map((hunk, hi) => {
                  const prevOldEnd =
                    hi > 0
                      ? (() => {
                          let mx = diffResult.hunks[hi - 1].oldStart;
                          for (const l of diffResult.hunks[hi - 1].lines) {
                            if (typeof l.oldLine === "number") mx = Math.max(mx, l.oldLine);
                          }
                          return mx;
                        })()
                      : 0;
                  const prevNewEnd =
                    hi > 0
                      ? (() => {
                          let mx = diffResult.hunks[hi - 1].newStart;
                          for (const l of diffResult.hunks[hi - 1].lines) {
                            if (typeof l.newLine === "number") mx = Math.max(mx, l.newLine);
                          }
                          return mx;
                        })()
                      : 0;
                  const oldStart0 = Math.max(0, hunk.oldStart - 1);
                  const isActive = hi === activeHunkIdx;

                  return (
                    <div key={`ih-${hi}`}>
                      {collapseContext &&
                        oldStart0 > prevOldEnd &&
                        renderGapSeparator(hi, prevOldEnd, oldStart0, prevNewEnd)}
                      <div
                        ref={(el) => {
                          hunkRefs.current[hi] = el;
                        }}
                        className="h-7 px-3 flex items-center justify-between border-y text-caption tabular-nums"
                        style={{
                          backgroundColor: isActive
                            ? "color-mix(in srgb, var(--accent-cyan) 14%, var(--code-header-bg))"
                            : "var(--code-header-bg)",
                          borderColor: "var(--code-border)",
                          color: "var(--accent-cyan)",
                        }}
                      >
                        <span>{hunk.header}</span>
                        {rightEditablePath && (
                          <button
                            type="button"
                            onClick={() => handleApplyHunk(hunk)}
                            className="px-1.5 py-0.5 rounded-[var(--radius-xs)] border text-micro cursor-pointer hover:bg-[var(--bg-hover)]"
                            style={{
                              borderColor: "var(--border-default)",
                              color: "var(--text-primary)",
                            }}
                          >
                            &gt;&gt; 采纳左侧
                          </button>
                        )}
                      </div>
                      {hunk.lines.map((line, li) => (
                        <div
                          key={`il-${hi}-${li}`}
                          className="flex px-2"
                          style={{
                            backgroundColor:
                              line.kind === "added"
                                ? "var(--diff-add-bg)"
                                : line.kind === "removed"
                                  ? "var(--diff-del-bg)"
                                  : "transparent",
                          }}
                        >
                          <span className="w-10 shrink-0 text-right pr-2 select-none tabular-nums text-[var(--syn-comment)]">
                            {line.oldLine ?? ""}
                          </span>
                          <span className="w-10 shrink-0 text-right pr-2 select-none tabular-nums text-[var(--syn-comment)]">
                            {line.newLine ?? ""}
                          </span>
                          <span className="w-4 shrink-0 text-center select-none font-semibold">
                            {line.kind === "added" ? (
                              <span style={{ color: "var(--status-ok)" }}>+</span>
                            ) : line.kind === "removed" ? (
                              <span style={{ color: "var(--status-err)" }}>-</span>
                            ) : (
                              " "
                            )}
                          </span>
                          <span className={`flex-1 ${wordWrap ? "whitespace-pre-wrap break-all" : "whitespace-pre"}`}>
                            {renderDiffLineContent(
                              line,
                              language,
                              line.kind === "added"
                                ? "var(--diff-add-word)"
                                : "var(--diff-del-word)"
                            )}
                          </span>
                        </div>
                      ))}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }
);
