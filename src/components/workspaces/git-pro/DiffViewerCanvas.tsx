import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronsRight,
  Columns2,
  Rows2,
  Trash2,
  WrapText,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { GitDiffHunk, GitDiffLine, GitFileDiff } from "@/types/riffwave";
import { tokenizeSafeCodeLine, type DiffViewMode } from "./types";

export interface DiffViewerHandle {
  jumpPrev: () => void;
  jumpNext: () => void;
  jumpTo: (blockIndex: number) => void;
}

export interface DiffBlockNavInfo {
  total: number;
  activeIndex: number;
  activeLine: number | null;
}

interface DiffViewerCanvasProps {
  diff: GitFileDiff | null;
  loading?: boolean;
  interactive?: boolean;
  selectedStaged?: boolean;
  viewMode?: DiffViewMode;
  onViewModeChange?: (mode: DiffViewMode) => void;
  softWrap?: boolean;
  onSoftWrapChange?: (wrap: boolean) => void;
  leftTitle?: string;
  rightTitle?: string;
  onStageHunk?: (hunkIndex: number) => Promise<void>;
  onStageLines?: (hunkIndex: number, lineIndices: number[]) => Promise<void>;
  onDiscardHunk?: (hunkIndex: number) => Promise<void>;
  onDiscardBlock?: (hunkIndex: number, lineIndices: number[]) => Promise<void>;
  onDiffBlocksChange?: (info: DiffBlockNavInfo) => void;
  onDoubleClickLine?: (lineNumber: number) => void;
  enableHotkeys?: boolean;
  compact?: boolean;
  emptyHint?: string;
}

interface IntraLineSpan {
  text: string;
  emphasized: boolean;
}

interface ChangeBlock {
  blockIndex: number;
  hunkIndex: number;
  lineIndices: number[];
  firstLineIdx: number;
  targetLine: number | null;
  hasDel: boolean;
  hasAdd: boolean;
}

interface SplitRow {
  left?: { line: GitDiffLine; idx: number };
  right?: { line: GitDiffLine; idx: number };
  blockIndex?: number;
  isBlockStart?: boolean;
  isBlockEnd?: boolean;
}

const WORD_SPLIT_RE = /(\s+|[A-Za-z0-9_]+|[\u4e00-\u9fff]|[^\sA-Za-z0-9_\u4e00-\u9fff])/gu;

function splitWordTokens(line: string): string[] {
  if (!line) return [];
  return line.match(WORD_SPLIT_RE) ?? [line];
}

function mergeSpans(spans: IntraLineSpan[]): IntraLineSpan[] {
  const out: IntraLineSpan[] = [];
  for (const s of spans) {
    if (!s.text) continue;
    const prev = out[out.length - 1];
    if (prev && prev.emphasized === s.emphasized) {
      prev.text += s.text;
    } else {
      out.push({ text: s.text, emphasized: s.emphasized });
    }
  }
  return out.length > 0 ? out : [{ text: "", emphasized: false }];
}

function computeIntraLineSpans(
  oldLine: string,
  newLine: string
): { oldSpans: IntraLineSpan[]; newSpans: IntraLineSpan[] } {
  if (oldLine === newLine) {
    return {
      oldSpans: [{ text: oldLine, emphasized: false }],
      newSpans: [{ text: newLine, emphasized: false }],
    };
  }
  const a = splitWordTokens(oldLine);
  const b = splitWordTokens(newLine);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  const oldRaw: IntraLineSpan[] = [];
  const newRaw: IntraLineSpan[] = [];

  if (prefix > 0) {
    const p = a.slice(0, prefix).join("");
    oldRaw.push({ text: p, emphasized: false });
    newRaw.push({ text: p, emphasized: false });
  }

  if (aMid.length > 0 && bMid.length > 0 && aMid.length * bMid.length <= 20_000) {
    const m = aMid.length;
    const n = bMid.length;
    const cols = n + 1;
    const dp = new Int32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (aMid[i] === bMid[j]) {
          dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)] + 1;
        } else {
          const down = dp[(i + 1) * cols + j];
          const right = dp[i * cols + (j + 1)];
          dp[i * cols + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        oldRaw.push({ text: aMid[i], emphasized: false });
        newRaw.push({ text: bMid[j], emphasized: false });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
        oldRaw.push({ text: aMid[i], emphasized: true });
        i += 1;
      } else {
        newRaw.push({ text: bMid[j], emphasized: true });
        j += 1;
      }
    }
    while (i < m) {
      oldRaw.push({ text: aMid[i], emphasized: true });
      i += 1;
    }
    while (j < n) {
      newRaw.push({ text: bMid[j], emphasized: true });
      j += 1;
    }
  } else {
    if (aMid.length > 0) oldRaw.push({ text: aMid.join(""), emphasized: true });
    if (bMid.length > 0) newRaw.push({ text: bMid.join(""), emphasized: true });
  }

  if (suffix > 0) {
    const s = a.slice(a.length - suffix).join("");
    oldRaw.push({ text: s, emphasized: false });
    newRaw.push({ text: s, emphasized: false });
  }

  return { oldSpans: mergeSpans(oldRaw), newSpans: mergeSpans(newRaw) };
}

function buildHunkWordHighlightMap(lines: GitDiffLine[]): Map<number, IntraLineSpan[]> {
  const map = new Map<number, IntraLineSpan[]>();
  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind === "context") {
      i += 1;
      continue;
    }
    const dels: number[] = [];
    while (i < lines.length && lines[i].kind === "del") {
      dels.push(i);
      i += 1;
    }
    const adds: number[] = [];
    while (i < lines.length && lines[i].kind === "add") {
      adds.push(i);
      i += 1;
    }
    const paired = Math.min(dels.length, adds.length);
    for (let k = 0; k < paired; k++) {
      const di = dels[k];
      const ai = adds[k];
      const { oldSpans, newSpans } = computeIntraLineSpans(lines[di].content, lines[ai].content);
      map.set(di, oldSpans);
      map.set(ai, newSpans);
    }
  }
  return map;
}

/**
 * Extracts all contiguous changed blocks (works in both folded `-U3` and full-file `-U5000` modes)
 * plus aligned Split rows tagged with their `blockIndex` for gutter controls & ↑/↓ jump.
 */
function analyzeDiffBlocks(hunks: GitDiffHunk[]): {
  blocks: ChangeBlock[];
  splitRowsByHunk: Map<number, SplitRow[]>;
  lineBlockStartByHunk: Map<number, Map<number, ChangeBlock>>;
  lineBlockIndexByHunk: Map<number, Map<number, number>>;
} {
  const blocks: ChangeBlock[] = [];
  const splitRowsByHunk = new Map<number, SplitRow[]>();
  const lineBlockStartByHunk = new Map<number, Map<number, ChangeBlock>>();
  const lineBlockIndexByHunk = new Map<number, Map<number, number>>();

  for (const hunk of hunks) {
    const rows: SplitRow[] = [];
    const startMap = new Map<number, ChangeBlock>();
    const idxMap = new Map<number, number>();
    let i = 0;

    while (i < hunk.lines.length) {
      const line = hunk.lines[i];
      if (line.kind === "context") {
        rows.push({
          left: { line, idx: i },
          right: { line, idx: i },
        });
        i += 1;
        continue;
      }

      const firstLineIdx = i;
      const dels: Array<{ line: GitDiffLine; idx: number }> = [];
      const adds: Array<{ line: GitDiffLine; idx: number }> = [];
      const lineIndices: number[] = [];

      while (i < hunk.lines.length && hunk.lines[i].kind !== "context") {
        if (hunk.lines[i].kind === "del") {
          dels.push({ line: hunk.lines[i], idx: i });
        } else {
          adds.push({ line: hunk.lines[i], idx: i });
        }
        lineIndices.push(i);
        i += 1;
      }

      const blockIndex = blocks.length;
      const targetLine =
        adds[0]?.line.newLine ??
        dels[0]?.line.oldLine ??
        hunk.newStart ??
        hunk.oldStart ??
        null;
      const block: ChangeBlock = {
        blockIndex,
        hunkIndex: hunk.index,
        lineIndices,
        firstLineIdx,
        targetLine,
        hasDel: dels.length > 0,
        hasAdd: adds.length > 0,
      };
      blocks.push(block);
      startMap.set(firstLineIdx, block);
      for (const li of lineIndices) {
        idxMap.set(li, blockIndex);
      }

      const maxLen = Math.max(dels.length, adds.length);
      for (let k = 0; k < maxLen; k++) {
        rows.push({
          left: dels[k],
          right: adds[k],
          blockIndex,
          isBlockStart: k === 0,
          isBlockEnd: k === maxLen - 1,
        });
      }
    }

    splitRowsByHunk.set(hunk.index, rows);
    lineBlockStartByHunk.set(hunk.index, startMap);
    lineBlockIndexByHunk.set(hunk.index, idxMap);
  }

  return { blocks, splitRowsByHunk, lineBlockStartByHunk, lineBlockIndexByHunk };
}

function scrollElementIntoDirectScroller(el: HTMLElement, behavior: ScrollBehavior) {
  let parent = el.parentElement;
  while (parent) {
    const oy = getComputedStyle(parent).overflowY;
    if ((oy === "auto" || oy === "scroll") && parent.scrollHeight > parent.clientHeight) {
      const parentRect = parent.getBoundingClientRect();
      const elRect = el.getBoundingClientRect();
      const targetTop =
        parent.scrollTop + (elRect.top - parentRect.top) - (parent.clientHeight - elRect.height) / 2;
      parent.scrollTo({ top: Math.max(0, targetTop), behavior });
      return;
    }
    parent = parent.parentElement;
  }
}

export const DiffViewerCanvas = forwardRef<DiffViewerHandle, DiffViewerCanvasProps>(function DiffViewerCanvas(
  {
    diff,
    loading = false,
    interactive = false,
    selectedStaged = false,
    viewMode: controlledMode,
    onViewModeChange,
    softWrap: controlledWrap,
    onSoftWrapChange,
    leftTitle,
    rightTitle,
    onStageHunk,
    onStageLines,
    onDiscardHunk,
    onDiscardBlock,
    onDiffBlocksChange,
    onDoubleClickLine,
    enableHotkeys = false,
    compact = false,
    emptyHint,
  },
  ref
) {
  const { tr } = useI18n();
  const resolvedLeftTitle = leftTitle ?? tr("旧版本 (Before)", "Before");
  const resolvedRightTitle = rightTitle ?? tr("新版本 (After)", "After");
  const resolvedEmptyHint = emptyHint ?? tr("暂无可显示的文本差异块。", "No text diff hunks to display.");
  const [internalMode, setInternalMode] = useState<DiffViewMode>("split");
  const mode = controlledMode ?? internalMode;
  const setMode = onViewModeChange ?? setInternalMode;

  const [internalWrap, setInternalWrap] = useState(true);
  const softWrap = controlledWrap ?? internalWrap;
  const setSoftWrap = onSoftWrapChange ?? setInternalWrap;

  const [selectedLinesByHunk, setSelectedLinesByHunk] = useState<Record<number, number[]>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [confirmDiscardHunk, setConfirmDiscardHunk] = useState<number | null>(null);
  const [activeBlockIdx, setActiveBlockIdx] = useState<number>(0);

  const blockAnchorRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const lastAutoScrolledDiffRef = useRef<string>("");

  const diffKey = diff
    ? `${diff.path}:${diff.staged}:${diff.additions}:${diff.deletions}:${diff.hunks.length}:${diff.hunks[0]?.lines.length ?? 0}`
    : "";

  const { blocks, splitRowsByHunk, lineBlockStartByHunk, lineBlockIndexByHunk } = useMemo(
    () => (diff ? analyzeDiffBlocks(diff.hunks) : analyzeDiffBlocks([])),
    [diff]
  );

  const wordMapsByHunk = useMemo(() => {
    const out = new Map<number, Map<number, IntraLineSpan[]>>();
    if (!diff) return out;
    for (const h of diff.hunks) {
      out.set(h.index, buildHunkWordHighlightMap(h.lines));
    }
    return out;
  }, [diff]);

  const scrollToBlock = useCallback(
    (targetIdx: number, behavior: ScrollBehavior = "smooth") => {
      if (blocks.length === 0) return;
      const clamped = ((targetIdx % blocks.length) + blocks.length) % blocks.length;
      setActiveBlockIdx(clamped);
      const el = blockAnchorRefs.current.get(clamped);
      if (el) {
        scrollElementIntoDirectScroller(el, behavior);
      }
    },
    [blocks.length]
  );

  const jumpNext = useCallback(() => {
    if (blocks.length === 0) return;
    scrollToBlock(activeBlockIdx + 1, "smooth");
  }, [activeBlockIdx, blocks.length, scrollToBlock]);

  const jumpPrev = useCallback(() => {
    if (blocks.length === 0) return;
    scrollToBlock(activeBlockIdx - 1, "smooth");
  }, [activeBlockIdx, blocks.length, scrollToBlock]);

  useImperativeHandle(
    ref,
    () => ({
      jumpPrev,
      jumpNext,
      jumpTo: (idx: number) => scrollToBlock(idx, "smooth"),
    }),
    [jumpNext, jumpPrev, scrollToBlock]
  );

  // Notify parent toolbar about total blocks, active index, and target source line
  useEffect(() => {
    const safeIdx = blocks.length > 0 ? Math.min(activeBlockIdx, blocks.length - 1) : 0;
    onDiffBlocksChange?.({
      total: blocks.length,
      activeIndex: safeIdx,
      activeLine: blocks[safeIdx]?.targetLine ?? null,
    });
  }, [activeBlockIdx, blocks, onDiffBlocksChange]);

  // Reset active block and auto-scroll to the 1st change block when opening a full-file diff
  useEffect(() => {
    if (!diffKey || blocks.length === 0) {
      setActiveBlockIdx(0);
      return;
    }
    setActiveBlockIdx(0);
    setSelectedLinesByHunk({});
    setConfirmDiscardHunk(null);

    if (lastAutoScrolledDiffRef.current === diffKey) return;
    lastAutoScrolledDiffRef.current = diffKey;

    const firstHunk = diff?.hunks[0];
    const leadingContextLines = blocks[0]?.firstLineIdx ?? 0;
    // In full-file mode (or large context), automatically jump straight to the first real diff!
    if (firstHunk && leadingContextLines >= 10) {
      const raf = requestAnimationFrame(() => {
        const el = blockAnchorRefs.current.get(0);
        if (el) scrollElementIntoDirectScroller(el, "auto");
      });
      return () => cancelAnimationFrame(raf);
    }
  }, [blocks, diff?.hunks, diffKey]);

  // Keyboard shortcuts: Alt+Up / Alt+Down or F7 / Shift+F7
  useEffect(() => {
    if (!enableHotkeys || blocks.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")) {
        return;
      }
      if ((e.altKey && e.key === "ArrowDown") || (e.key === "F7" && !e.shiftKey)) {
        e.preventDefault();
        jumpNext();
      } else if ((e.altKey && e.key === "ArrowUp") || (e.key === "F7" && e.shiftKey)) {
        e.preventDefault();
        jumpPrev();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [blocks.length, enableHotkeys, jumpNext, jumpPrev]);

  const toggleLineSelection = (hunkIdx: number, lineIdx: number, kind: GitDiffLine["kind"]) => {
    if (!interactive || kind === "context" || !onStageLines) return;
    setSelectedLinesByHunk((prev) => {
      const cur = prev[hunkIdx] ?? [];
      const next = cur.includes(lineIdx)
        ? cur.filter((x) => x !== lineIdx)
        : [...cur, lineIdx].sort((a, b) => a - b);
      return { ...prev, [hunkIdx]: next };
    });
  };

  const handleStageSelectedLines = async (hunkIdx: number) => {
    if (!onStageLines) return;
    const indices = selectedLinesByHunk[hunkIdx] ?? [];
    if (indices.length === 0) return;
    const key = `hunk-${hunkIdx}`;
    setBusyKey(key);
    try {
      await onStageLines(hunkIdx, indices);
      setSelectedLinesByHunk((prev) => ({ ...prev, [hunkIdx]: [] }));
    } finally {
      setBusyKey(null);
    }
  };

  const handleHunkStageClick = async (hunkIdx: number) => {
    if (!onStageHunk) return;
    setBusyKey(`hunk-${hunkIdx}`);
    try {
      await onStageHunk(hunkIdx);
      setSelectedLinesByHunk((prev) => ({ ...prev, [hunkIdx]: [] }));
    } finally {
      setBusyKey(null);
    }
  };

  const handleHunkDiscardClick = async (hunkIdx: number) => {
    if (!onDiscardHunk) return;
    setBusyKey(`hunk-${hunkIdx}`);
    setConfirmDiscardHunk(null);
    try {
      await onDiscardHunk(hunkIdx);
      setSelectedLinesByHunk((prev) => ({ ...prev, [hunkIdx]: [] }));
    } finally {
      setBusyKey(null);
    }
  };

  const handleBlockStageClick = async (block: ChangeBlock) => {
    if (!onStageLines) return;
    setBusyKey(`block-${block.blockIndex}`);
    try {
      await onStageLines(block.hunkIndex, block.lineIndices);
    } finally {
      setBusyKey(null);
    }
  };

  const handleBlockDiscardClick = async (block: ChangeBlock) => {
    const handler = onDiscardBlock;
    if (!handler) return;
    setBusyKey(`block-${block.blockIndex}`);
    try {
      await handler(block.hunkIndex, block.lineIndices);
    } finally {
      setBusyKey(null);
    }
  };

  if (loading) {
    return (
      <div className="py-14 text-center text-footnote text-[var(--text-muted)]">
        {tr("正在加载差异内容...", "Loading diff...")}
      </div>
    );
  }

  if (!diff) {
    return (
      <div className="py-12 text-center text-footnote text-[var(--text-muted)]">{resolvedEmptyHint}</div>
    );
  }

  if (diff.isBinary) {
    return (
      <div
        className="rounded-[var(--radius-md)] border p-6 text-center space-y-1.5"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="text-body-sm font-medium text-[var(--text-primary)]">
          {tr("二进制文件变更", "Binary File Changed")}
        </div>
        <div className="text-footnote text-[var(--text-muted)]">
          <code className="font-mono-code">{diff.path}</code>{" "}
          {tr("为二进制文件，无法进行文本行级对比。", "is a binary file and cannot be diffed line-by-line.")}
        </div>
      </div>
    );
  }

  if (diff.hunks.length === 0) {
    return (
      <div
        className="rounded-[var(--radius-md)] border p-6 text-center space-y-1.5"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="text-body-sm font-medium text-[var(--text-primary)]">
          {tr("暂无文本差异块", "No Text Diff Hunks")}
        </div>
        <div className="text-footnote text-[var(--text-muted)]">{resolvedEmptyHint}</div>
      </div>
    );
  }

  const showCenterGutter = interactive && Boolean(onDiscardBlock || onStageLines);

  const renderSyntaxWithEmphasis = (
    content: string,
    kind: GitDiffLine["kind"],
    spans?: IntraLineSpan[]
  ) => {
    if (!spans || spans.every((s) => !s.emphasized)) {
      const tokens = tokenizeSafeCodeLine(content, diff.path);
      return tokens.length > 0 ? (
        tokens.map((tok, ti) => (
          <span key={ti} className={tok.cls}>
            {tok.text}
          </span>
        ))
      ) : (
        <span>{content || " "}</span>
      );
    }

    const wordBg = kind === "add" ? "var(--diff-add-word)" : "var(--diff-del-word)";
    return spans.map((sp, si) => {
      const tokens = tokenizeSafeCodeLine(sp.text, diff.path);
      return (
        <span
          key={si}
          className={sp.emphasized ? "rounded-[2px]" : undefined}
          style={sp.emphasized ? { backgroundColor: wordBg } : undefined}
        >
          {tokens.length > 0
            ? tokens.map((tok, ti) => (
                <span key={ti} className={tok.cls}>
                  {tok.text}
                </span>
              ))
            : sp.text}
        </span>
      );
    });
  };

  const renderHunk = (hunk: GitDiffHunk) => {
    const isBusy = busyKey !== null;
    const selectedLineList = selectedLinesByHunk[hunk.index] ?? [];
    const selectedSet = new Set(selectedLineList);
    const isConfirmingDiscard = confirmDiscardHunk === hunk.index;
    const splitRows = mode === "split" ? splitRowsByHunk.get(hunk.index) ?? [] : [];
    const startMap = lineBlockStartByHunk.get(hunk.index);
    const lineBlockMap = lineBlockIndexByHunk.get(hunk.index);
    const wordMap = wordMapsByHunk.get(hunk.index);

    return (
      <div
        key={`${diffKey}-${hunk.index}`}
        className={`rounded-[var(--radius-md)] border overflow-clip ${softWrap ? "" : "min-w-max"}`}
        style={{ borderColor: "var(--code-border)", backgroundColor: "var(--code-bg)" }}
      >
        {/* Hunk Header */}
        <div
          className="px-3 py-1 border-b flex items-center justify-between gap-2 flex-wrap"
          style={{
            backgroundColor: "var(--code-header-bg)",
            borderColor: "var(--code-border)",
          }}
        >
          <span className="font-mono-code text-caption text-[var(--syn-fn)] truncate tabular-nums">
            {hunk.header}
          </span>

          <div className="flex items-center gap-1.5 shrink-0">
            {interactive && selectedLineList.length > 0 && onStageLines && (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleStageSelectedLines(hunk.index)}
                className="rw-btn rw-btn-primary py-0.5 px-2 text-caption"
              >
                <Check className="w-3 h-3" />
                <span>
                  {selectedStaged
                    ? tr(
                        `移出已选 ${selectedLineList.length} 行`,
                        `Unstage ${selectedLineList.length} ${selectedLineList.length === 1 ? "line" : "lines"}`
                      )
                    : tr(
                        `暂存已选 ${selectedLineList.length} 行`,
                        `Stage ${selectedLineList.length} ${selectedLineList.length === 1 ? "line" : "lines"}`
                      )}
                </span>
              </button>
            )}

            {interactive && !selectedStaged && onDiscardHunk && (
              isConfirmingDiscard ? (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void handleHunkDiscardClick(hunk.index)}
                    className="rw-btn rw-btn-danger py-0.5 px-2 text-caption"
                  >
                    {tr("确认还原整块", "Confirm Discard")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDiscardHunk(null)}
                    className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-caption"
                  >
                    {tr("取消", "Cancel")}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => setConfirmDiscardHunk(hunk.index)}
                  className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-caption hover:text-[var(--status-err)]"
                  title={tr("还原整个差异区块为修改前内容", "Discard all changes in this hunk")}
                >
                  <Trash2 className="w-3 h-3" />
                  <span>{tr("还原整块", "Discard Hunk")}</span>
                </button>
              )
            )}

            {interactive && onStageHunk && (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleHunkStageClick(hunk.index)}
                className="rw-btn rw-btn-teal py-0.5 px-2 text-caption"
              >
                {busyKey === `hunk-${hunk.index}`
                  ? tr("处理中...", "Working...")
                  : selectedStaged
                    ? tr("整块移出待提交", "Unstage Hunk")
                    : tr("整块加入待提交", "Stage Hunk")}
              </button>
            )}
          </div>
        </div>

        {/* Unified vs Side-by-Side Split Body */}
        {mode === "unified" ? (
          <div
            className={`${softWrap ? "overflow-x-clip" : ""} font-mono-code ${compact ? "text-footnote leading-[1.55]" : "text-footnote leading-[1.62]"} selectable py-1`}
            style={{ color: "var(--code-text)" }}
          >
            {hunk.lines.map((line, li) => {
              const isAdd = line.kind === "add";
              const isDel = line.kind === "del";
              const isSelected = selectedSet.has(li);
              const canPickLine = interactive && Boolean(onStageLines) && (isAdd || isDel);
              const startBlock = startMap?.get(li);
              const blkIdx = lineBlockMap?.get(li);
              const isActiveBlock = blkIdx !== undefined && blkIdx === activeBlockIdx;

              return (
                <div
                  key={li}
                  ref={
                    startBlock
                      ? (el) => {
                          if (el) blockAnchorRefs.current.set(startBlock.blockIndex, el);
                          else blockAnchorRefs.current.delete(startBlock.blockIndex);
                        }
                      : undefined
                  }
                  onClick={canPickLine ? () => toggleLineSelection(hunk.index, li, line.kind) : undefined}
                  onDoubleClick={() => {
                    const target = line.newLine ?? line.oldLine;
                    if (target && onDoubleClickLine) onDoubleClickLine(target);
                  }}
                  className={`flex items-start px-2 ${softWrap ? "w-full" : "min-w-max"} ${canPickLine ? "cursor-pointer hover:brightness-105" : ""}`}
                  style={{
                    backgroundColor: isSelected
                      ? "var(--accent-primary-soft)"
                      : isAdd
                        ? "var(--diff-add-bg)"
                        : isDel
                          ? "var(--diff-del-bg)"
                          : "transparent",
                    boxShadow:
                      startBlock && isActiveBlock
                        ? "inset 0 1px 0 var(--accent-primary)"
                        : undefined,
                  }}
                >
                  {interactive && onStageLines && (
                    <span className="w-4 shrink-0 select-none flex items-center justify-center pt-[3px]">
                      {canPickLine ? (
                        <span
                          className="w-2.5 h-2.5 rounded-[2px] border inline-flex items-center justify-center"
                          style={{
                            borderColor: isSelected ? "var(--accent-primary)" : "var(--border-strong)",
                            backgroundColor: isSelected ? "var(--accent-primary)" : "transparent",
                          }}
                        />
                      ) : null}
                    </span>
                  )}
                  <span className="w-10 shrink-0 text-right pr-2 select-none text-[var(--code-gutter)] text-caption tabular-nums">
                    {line.oldLine ?? ""}
                  </span>
                  <span className="w-10 shrink-0 text-right pr-2 select-none text-[var(--code-gutter)] text-caption tabular-nums">
                    {line.newLine ?? ""}
                  </span>
                  <span
                    className="w-4 shrink-0 select-none font-semibold"
                    style={{
                      color: isAdd
                        ? "var(--status-ok)"
                        : isDel
                          ? "var(--status-err)"
                          : "var(--code-gutter)",
                    }}
                  >
                    {isAdd ? "+" : isDel ? "-" : " "}
                  </span>
                  <span
                    className={`flex-1 min-w-0 pr-3 ${
                      softWrap ? "whitespace-pre-wrap break-words" : "whitespace-pre"
                    }`}
                  >
                    {renderSyntaxWithEmphasis(line.content, line.kind, wordMap?.get(li))}
                  </span>

                  {/* Per-block quick actions in unified mode */}
                  {interactive && startBlock && (
                    <span
                      className="shrink-0 flex items-center gap-1 pl-2 select-none"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {!selectedStaged && onDiscardBlock && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleBlockDiscardClick(startBlock)}
                          className="px-1 py-0.5 rounded-[var(--radius-xs)] text-micro font-sans hover:bg-[var(--status-err-soft)] text-[var(--text-muted)] hover:text-[var(--status-err)] cursor-pointer flex items-center gap-0.5"
                          title={tr("用旧版本替换此处（还原此改动块）", "Revert this change block to old version")}
                        >
                          <ChevronsRight className="w-3 h-3" />
                          <span>{tr("还原", "Revert")}</span>
                        </button>
                      )}
                      {onStageLines && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleBlockStageClick(startBlock)}
                          className="px-1 py-0.5 rounded-[var(--radius-xs)] text-micro font-sans hover:bg-[var(--status-ok-soft)] text-[var(--text-muted)] hover:text-[var(--status-ok)] cursor-pointer flex items-center gap-0.5"
                          title={selectedStaged ? tr("移出待提交区", "Unstage this block") : tr("将此改动块加入待提交", "Stage this block")}
                        >
                          {selectedStaged ? (
                            <>
                              <ChevronsRight className="w-3 h-3" />
                              <span>{tr("移出", "Unstage")}</span>
                            </>
                          ) : (
                            <>
                              <Check className="w-3 h-3" />
                              <span>{tr("暂存", "Stage")}</span>
                            </>
                          )}
                        </button>
                      )}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <div
            className={`${softWrap ? "overflow-x-clip" : ""} font-mono-code ${compact ? "text-footnote leading-[1.56]" : "text-footnote leading-[1.6]"} selectable`}
            style={{ color: "var(--code-text)" }}
          >
            {/* Left / Center-Gutter / Right Column Headers */}
            {hunk.index === 0 && (
              <div
                className={`grid border-b text-caption font-sans font-medium select-none ${
                  showCenterGutter ? "grid-cols-[minmax(0,1fr)_42px_minmax(0,1fr)]" : "grid-cols-2"
                } ${softWrap ? "w-full" : "min-w-[840px]"}`}
                style={{
                  borderColor: "var(--code-border)",
                  backgroundColor: "var(--bg-inset)",
                  color: "var(--text-muted)",
                }}
              >
                <div className="px-3 py-1 border-r truncate" style={{ borderColor: "var(--code-border)" }}>
                  {resolvedLeftTitle}
                </div>
                {showCenterGutter && (
                  <div
                    className="py-1 text-center text-micro border-r"
                    style={{ borderColor: "var(--code-border)" }}
                    title={tr(
                      "点击 » 用左侧旧代码替换右侧（还原该块）；点击 ✓/« 暂存或移出该块",
                      "Click » to revert block to left side; click ✓/» to stage or unstage block"
                    )}
                  >
                    {tr("操作", "Act")}
                  </div>
                )}
                <div className="px-3 py-1 truncate">{resolvedRightTitle}</div>
              </div>
            )}

            <div className={softWrap ? "w-full py-1" : "min-w-[840px] py-1"}>
              {splitRows.map((row, ri) => {
                const leftDel = row.left?.line.kind === "del";
                const rightAdd = row.right?.line.kind === "add";
                const leftSelected = row.left ? selectedSet.has(row.left.idx) : false;
                const rightSelected = row.right ? selectedSet.has(row.right.idx) : false;
                const block =
                  row.blockIndex !== undefined ? blocks[row.blockIndex] : undefined;
                const isActiveBlock =
                  row.blockIndex !== undefined && row.blockIndex === activeBlockIdx;

                const rowBoundaryShadow = isActiveBlock
                  ? [
                      row.isBlockStart ? "inset 0 1px 0 var(--accent-primary)" : "",
                      row.isBlockEnd ? "inset 0 -1px 0 var(--accent-primary)" : "",
                    ]
                      .filter(Boolean)
                      .join(", ") || undefined
                  : undefined;

                return (
                  <div
                    key={ri}
                    ref={
                      row.isBlockStart && row.blockIndex !== undefined
                        ? (el) => {
                            if (el) blockAnchorRefs.current.set(row.blockIndex!, el);
                            else blockAnchorRefs.current.delete(row.blockIndex!);
                          }
                        : undefined
                    }
                    className={`grid ${
                      showCenterGutter ? "grid-cols-[minmax(0,1fr)_42px_minmax(0,1fr)]" : "grid-cols-2"
                    }`}
                    style={rowBoundaryShadow ? { boxShadow: rowBoundaryShadow } : undefined}
                  >
                    {/* LEFT (BEFORE / OLD) */}
                    <div
                      onClick={
                        interactive && onStageLines && row.left && leftDel
                          ? () => toggleLineSelection(hunk.index, row.left!.idx, "del")
                          : undefined
                      }
                      onDoubleClick={() => {
                        const target = row.right?.line.newLine ?? row.left?.line.oldLine;
                        if (target && onDoubleClickLine) onDoubleClickLine(target);
                      }}
                      className={`flex items-start px-2 border-r min-w-0 ${
                        interactive && onStageLines && leftDel ? "cursor-pointer" : ""
                      }`}
                      style={{
                        borderColor: "var(--code-border)",
                        backgroundColor: leftSelected
                          ? "var(--accent-primary-soft)"
                          : leftDel
                            ? "var(--diff-del-bg)"
                            : !row.left
                              ? "var(--bg-inset)"
                              : "transparent",
                      }}
                    >
                      <span className="w-9 shrink-0 text-right pr-2 select-none text-[var(--code-gutter)] text-caption tabular-nums">
                        {row.left?.line.oldLine ?? ""}
                      </span>
                      <span
                        className="w-3.5 shrink-0 select-none font-semibold"
                        style={{ color: leftDel ? "var(--status-err)" : "var(--code-gutter)" }}
                      >
                        {leftDel ? "-" : " "}
                      </span>
                      <span
                        className={`flex-1 min-w-0 pr-2 ${
                          softWrap ? "whitespace-pre-wrap break-words" : "whitespace-pre"
                        }`}
                      >
                        {row.left
                          ? renderSyntaxWithEmphasis(
                              row.left.line.content,
                              row.left.line.kind,
                              wordMap?.get(row.left.idx)
                            )
                          : " "}
                      </span>
                    </div>

                    {/* CENTER GUTTER: » Replace Right with Left (Revert Block) & ✓/« Stage Block */}
                    {showCenterGutter && (
                      <div
                        className="border-r flex items-center justify-center gap-0.5 px-0.5 select-none"
                        style={{
                          borderColor: "var(--code-border)",
                          backgroundColor: block
                            ? isActiveBlock
                              ? "var(--accent-primary-soft)"
                              : block.hasDel && block.hasAdd
                                ? "var(--bg-selected)"
                                : block.hasAdd
                                  ? "var(--diff-add-bg)"
                                  : "var(--diff-del-bg)"
                            : "var(--bg-inset)",
                        }}
                      >
                        {row.isBlockStart && block && (
                          <>
                            {!selectedStaged && onDiscardBlock && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void handleBlockDiscardClick(block)}
                                className="w-[18px] h-[18px] rounded-[var(--radius-xs)] inline-flex items-center justify-center transition-colors cursor-pointer hover:bg-[var(--bg-elevated)] disabled:opacity-40"
                                style={{ color: "var(--accent-primary)" }}
                                title={tr("用左侧旧代码替换右侧（还原此改动块）", "Revert block to left version")}
                                aria-label={tr("用左侧替换右侧还原此块", "Revert block to left version")}
                              >
                                <ChevronsRight className="w-3.5 h-3.5" />
                              </button>
                            )}
                            {onStageLines && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void handleBlockStageClick(block)}
                                className="w-[18px] h-[18px] rounded-[var(--radius-xs)] inline-flex items-center justify-center transition-colors cursor-pointer hover:bg-[var(--bg-elevated)] disabled:opacity-40"
                                style={{
                                  color: selectedStaged ? "var(--status-warn)" : "var(--status-ok)",
                                }}
                                title={
                                  selectedStaged
                                    ? tr("将此改动块移出待提交区（取消暂存）", "Unstage this block")
                                    : tr("将此改动块加入待提交区（暂存）", "Stage this block")
                                }
                                aria-label={selectedStaged ? tr("移出暂存区", "Unstage block") : tr("暂存此块", "Stage block")}
                              >
                                {selectedStaged ? (
                                  <ChevronsRight className="w-3.5 h-3.5" />
                                ) : (
                                  <Check className="w-3 h-3" />
                                )}
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    )}

                    {/* RIGHT (AFTER / NEW) */}
                    <div
                      onClick={
                        interactive && onStageLines && row.right && rightAdd
                          ? () => toggleLineSelection(hunk.index, row.right!.idx, "add")
                          : undefined
                      }
                      onDoubleClick={() => {
                        const target = row.right?.line.newLine ?? row.left?.line.oldLine;
                        if (target && onDoubleClickLine) onDoubleClickLine(target);
                      }}
                      className={`flex items-start px-2 min-w-0 ${
                        interactive && onStageLines && rightAdd ? "cursor-pointer" : ""
                      }`}
                      style={{
                        backgroundColor: rightSelected
                          ? "var(--accent-primary-soft)"
                          : rightAdd
                            ? "var(--diff-add-bg)"
                            : !row.right
                              ? "var(--bg-inset)"
                              : "transparent",
                      }}
                    >
                      <span className="w-9 shrink-0 text-right pr-2 select-none text-[var(--code-gutter)] text-caption tabular-nums">
                        {row.right?.line.newLine ?? ""}
                      </span>
                      <span
                        className="w-3.5 shrink-0 select-none font-semibold"
                        style={{ color: rightAdd ? "var(--status-ok)" : "var(--code-gutter)" }}
                      >
                        {rightAdd ? "+" : " "}
                      </span>
                      <span
                        className={`flex-1 min-w-0 pr-2 ${
                          softWrap ? "whitespace-pre-wrap break-words" : "whitespace-pre"
                        }`}
                      >
                        {row.right
                          ? renderSyntaxWithEmphasis(
                              row.right.line.content,
                              row.right.line.kind,
                              wordMap?.get(row.right.idx)
                            )
                          : " "}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className={softWrap ? "space-y-3" : "space-y-3 min-w-max"}>
      {!controlledMode && (
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 text-caption text-[var(--text-muted)]">
            {blocks.length > 0 && (
              <div
                className="flex items-center rounded-[var(--radius-sm)] border overflow-hidden"
                style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)" }}
              >
                <button
                  type="button"
                  onClick={jumpPrev}
                  className="p-1 hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
                  title={tr("上一处差异 (Alt+↑ / Shift+F7)", "Previous change (Alt+↑ / Shift+F7)")}
                >
                  <ArrowUp className="w-3 h-3" />
                </button>
                <span className="px-1.5 font-mono-code text-caption tabular-nums text-[var(--text-primary)]">
                  {activeBlockIdx + 1}/{blocks.length}
                </span>
                <button
                  type="button"
                  onClick={jumpNext}
                  className="p-1 hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
                  title={tr("下一处差异 (Alt+↓ / F7)", "Next change (Alt+↓ / F7)")}
                >
                  <ArrowDown className="w-3 h-3" />
                </button>
              </div>
            )}
            <span>
              {interactive && onDiscardBlock
                ? tr("中间列 » 用左侧旧版替换右侧（还原），✓ 单独暂存该块", "Center gutter: » reverts block, ✓ stages block")
                : tr(
                    `共 ${blocks.length} 处改动`,
                    `${blocks.length} ${blocks.length === 1 ? "change" : "changes"}`
                  )}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setSoftWrap(!softWrap)}
              className="rw-btn py-0.5 px-2 text-caption"
              style={
                softWrap ? { backgroundColor: "var(--bg-selected)", color: "var(--accent-primary)" } : undefined
              }
              title={tr("切换长行自动换行", "Toggle word wrap")}
            >
              <WrapText className="w-3 h-3" />
              <span>{tr("换行", "Wrap")}</span>
            </button>
            <div
              className="flex items-center p-0.5 rounded-[var(--radius-sm)] border"
              style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
            >
              <button
                type="button"
                onClick={() => setMode("split")}
                className="flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-xs)] text-caption cursor-pointer"
                style={
                  mode === "split"
                    ? { backgroundColor: "var(--bg-elevated)", color: "var(--text-primary)", fontWeight: 600 }
                    : { color: "var(--text-muted)" }
                }
              >
                <Columns2 className="w-3 h-3" />
                <span>{tr("左右对比", "Split")}</span>
              </button>
              <button
                type="button"
                onClick={() => setMode("unified")}
                className="flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-xs)] text-caption cursor-pointer"
                style={
                  mode === "unified"
                    ? { backgroundColor: "var(--bg-elevated)", color: "var(--text-primary)", fontWeight: 600 }
                    : { color: "var(--text-muted)" }
                }
              >
                <Rows2 className="w-3 h-3" />
                <span>{tr("单栏", "Unified")}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {diff.hunks.map(renderHunk)}
    </div>
  );
});
