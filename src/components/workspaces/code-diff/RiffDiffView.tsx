import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  Check,
  ChevronDown,
  ChevronUp,
  ChevronsDown,
  ChevronsRight,
  ChevronsUp,
  FoldVertical,
  RotateCcw,
  Search,
  UnfoldVertical,
  X,
} from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { highlightCodeTokens, type HighlightedToken } from "@/lib/highlight";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/keyboard";
import { resolveComputedMonoFont } from "@/lib/theme-colors";
import { inferLanguageFromPath, tokenizeSafeCodeLine } from "../git-pro/types";
import { findMatchingHunkIndex } from "./review";
import {
  applyHunkLines,
  buildDiffLayout,
  buildGitLineLookup,
  computeHunkWordHighlights,
  computeLineHunks,
  computeSmartEnterIndent,
  findSegmentForLine,
  globalCaretFromSegOffset,
  interpolateSideScroll,
  joinTextLines,
  mapOrigToModLine,
  mergeTokensWithEmphasis,
  scrollPosForTarget,
  segOffsetFromGlobalCaret,
  splitTextLines,
  type ContiguousSegment,
  type DiffHunkKind,
  type GapExpansion,
  type GitLineRef,
  type GlobalCaret,
  type IntraLineSpan,
  type LineRange,
  type PixelKnot,
  type RenderToken,
  type SideRow,
  type UnifiedRow,
} from "./riffDiffEngine";

export interface RiffDiffStats {
  total: number;
  activeIndex: number;
  activeLine: number | null;
}

export interface RiffDiffHunkLine {
  kind: string;
  oldLine?: number | null;
  newLine?: number | null;
}

export interface RiffDiffHunkSummary {
  index: number;
  header: string;
  oldStart: number;
  newStart: number;
  lines?: RiffDiffHunkLine[];
}

export interface RiffDiffHunkActions {
  hunks: RiffDiffHunkSummary[];
  staged?: boolean;
  disabled?: boolean;
  onStageHunk?: (hunkIndex: number) => Promise<void>;
  onStageSelectedLines?: (hunkIndex: number, lineIndices: number[]) => Promise<void>;
}

export interface RiffDiffViewHandle {
  jumpPrev: () => void;
  jumpNext: () => void;
  revealFirstDiff: () => void;
  focusModified: () => void;
  getModifiedValue: () => string;
}

export interface RiffDiffViewProps {
  modelKey?: string;
  filePath?: string;
  language?: string;
  original: string;
  modified: string;
  sideBySide: boolean;
  wordWrap: boolean;
  ignoreTrimWhitespace: boolean;
  contextLines?: number;
  readOnly?: boolean;
  leftTitle?: string;
  rightTitle?: string;
  hunkActions?: RiffDiffHunkActions;
  onChangeModified?: (next: string) => void;
  onSave?: () => void;
  onBlurEditor?: () => void;
  onDiffStatsChange?: (stats: RiffDiffStats) => void;
  onDoubleClickLine?: (lineNumber: number) => void;
}

interface UndoEntry {
  text: string;
  line?: number;
  col?: number;
  at: number;
}

interface MeasuredHunk {
  hunkIndex: number;
  kind: DiffHunkKind;
  leftY0: number;
  leftY1: number;
  rightY0: number;
  rightY1: number;
  leftBlockY0: number;
  leftBlockY1: number;
  rightBlockY0: number;
  rightBlockY1: number;
}

interface MeasuredFold {
  gapIndex: number;
  leftY0: number;
  leftY1: number;
  rightY0: number;
  rightY1: number;
}

interface MeasurementSnapshot {
  knots: PixelKnot[];
  totalPos: number;
  leftHeight: number;
  rightHeight: number;
  hunks: MeasuredHunk[];
  folds: MeasuredFold[];
}

interface FindMatch {
  side: "left" | "right";
  line: number; // 0-based
  start: number;
  end: number;
}

const MAX_UNDO_ENTRIES = 100;
const UNDO_COALESCE_MS = 350;
const INLINE_EDIT_SEG_LIMIT = 12000;
const WINDOW_EDIT_RADIUS = 150;
const FOLD_BAR_HEIGHT = 28;
const REVEAL_STEP = 20;
const OVERVIEW_WIDTH = 14;
const DEFAULT_SPLIT_RATIO = 0.5;
const SPLIT_MIN = 0.25;
const SPLIT_MAX = 0.75;

function hunkPalette(kind: DiffHunkKind): {
  bg: string;
  word: string;
  edge: string;
  tick: string;
} {
  switch (kind) {
    case "added":
      return {
        bg: "var(--diff-add-bg)",
        word: "var(--diff-add-word)",
        edge: "var(--diff-add-edge)",
        tick: "var(--status-ok)",
      };
    case "deleted":
      return {
        bg: "var(--diff-del-bg)",
        word: "var(--diff-del-word)",
        edge: "var(--diff-del-edge)",
        tick: "var(--status-err)",
      };
    case "modified":
      return {
        bg: "var(--diff-mod-bg)",
        word: "var(--diff-mod-word)",
        edge: "var(--diff-mod-edge)",
        tick: "var(--syn-fn)",
      };
  }
}

function buildRenderTokens(
  line: string,
  shikiLine: HighlightedToken[] | undefined,
  filePath: string,
): RenderToken[] {
  if (shikiLine && shikiLine.length > 0) {
    let text = "";
    for (let i = 0; i < shikiLine.length; i++) text += shikiLine[i].content;
    if (text === line) {
      return shikiLine.map((t) => ({ text: t.content, color: t.color }));
    }
  }
  const safe = tokenizeSafeCodeLine(line, filePath);
  return safe.map((t) => ({ text: t.text, cls: t.cls }));
}

function renderCodeLine(
  line: string,
  shikiLine: HighlightedToken[] | undefined,
  filePath: string,
  wordSpans: IntraLineSpan[] | undefined,
  hunkKind: DiffHunkKind | null,
  findMatches?: Array<{ start: number; end: number; active: boolean }>,
) {
  if (!line) {
    return "\u200b";
  }

  const baseTokens = buildRenderTokens(line, shikiLine, filePath);
  const wordBg = hunkKind ? hunkPalette(hunkKind).word : "var(--diff-mod-word)";
  const emphasized = mergeTokensWithEmphasis(baseTokens, wordSpans);

  if (!findMatches || findMatches.length === 0) {
    return emphasized.map((tok, i) =>
      tok.emphasized ? (
        <span
          key={i}
          className={tok.cls}
          style={{
            color: tok.color,
            backgroundColor: wordBg,
            borderRadius: 2,
          }}
        >
          {tok.text}
        </span>
      ) : (
        <span key={i} className={tok.cls} style={tok.color ? { color: tok.color } : undefined}>
          {tok.text}
        </span>
      ),
    );
  }

  // Split tokens around find matches so active/inactive search highlights layer cleanly
  const out: React.ReactNode[] = [];
  let cursor = 0;
  let mi = 0;
  for (let i = 0; i < emphasized.length; i++) {
    const tok = emphasized[i];
    const tEnd = cursor + tok.text.length;
    while (mi < findMatches.length && findMatches[mi].end <= cursor) mi += 1;
    let pos = cursor;
    while (pos < tEnd) {
      const m = findMatches[mi];
      if (!m || m.start >= tEnd) {
        const piece = tok.text.slice(pos - cursor);
        out.push(
          <span
            key={`${i}-${pos}`}
            className={tok.cls}
            style={{
              color: tok.color,
              ...(tok.emphasized ? { backgroundColor: wordBg, borderRadius: 2 } : undefined),
            }}
          >
            {piece}
          </span>,
        );
        break;
      }
      if (pos < m.start) {
        const cut = Math.min(m.start, tEnd);
        out.push(
          <span
            key={`${i}-${pos}`}
            className={tok.cls}
            style={{
              color: tok.color,
              ...(tok.emphasized ? { backgroundColor: wordBg, borderRadius: 2 } : undefined),
            }}
          >
            {tok.text.slice(pos - cursor, cut - cursor)}
          </span>,
        );
        pos = cut;
      } else {
        const cut = Math.min(m.end, tEnd);
        out.push(
          <span
            key={`${i}-${pos}`}
            className={tok.cls}
            style={{
              color: tok.color,
              backgroundColor: m.active
                ? "color-mix(in srgb, var(--accent-primary) 55%, transparent)"
                : "color-mix(in srgb, var(--status-warn) 38%, transparent)",
              borderRadius: 2,
              boxShadow: m.active ? "0 0 0 1px var(--accent-primary)" : undefined,
            }}
          >
            {tok.text.slice(pos - cursor, cut - cursor)}
          </span>,
        );
        pos = cut;
        if (pos >= m.end) mi += 1;
      }
    }
    cursor = tEnd;
  }
  return out;
}

function ribbonPath3Lane(
  leftRailW: number,
  ribbonW: number,
  rightRailW: number,
  ly0: number,
  ly1: number,
  ry0: number,
  ry1: number,
): string {
  const x1 = leftRailW;
  const x2 = leftRailW + ribbonW;
  const totalW = x2 + rightRailW;
  const c1 = x1 + ribbonW * 0.44;
  const c2 = x1 + ribbonW * 0.56;
  return `M 0 ${ly0} L ${x1} ${ly0} C ${c1} ${ly0}, ${c2} ${ry0}, ${x2} ${ry0} L ${totalW} ${ry0} L ${totalW} ${ry1} L ${x2} ${ry1} C ${c2} ${ry1}, ${c1} ${ly1}, ${x1} ${ly1} L 0 ${ly1} Z`;
}

function ribbonEdge3Lane(
  leftRailW: number,
  ribbonW: number,
  rightRailW: number,
  ly: number,
  ry: number,
): string {
  const x1 = leftRailW;
  const x2 = leftRailW + ribbonW;
  const totalW = x2 + rightRailW;
  const c1 = x1 + ribbonW * 0.44;
  const c2 = x1 + ribbonW * 0.56;
  return `M 0 ${ly} L ${x1} ${ly} C ${c1} ${ly}, ${c2} ${ry}, ${x2} ${ry} L ${totalW} ${ry}`;
}

function lineNumberAtOffset(text: string, offset: number): number {
  let count = 0;
  const end = Math.min(text.length, Math.max(0, offset));
  for (let i = 0; i < end; i++) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

function offsetAtLine(text: string, targetLine: number): number {
  if (targetLine <= 0) return 0;
  let line = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      if (line === targetLine) return i + 1;
    }
  }
  return text.length;
}

export const RiffDiffView = forwardRef<RiffDiffViewHandle, RiffDiffViewProps>(
  function RiffDiffView(
    {
      modelKey,
      filePath = "diff.txt",
      language,
      original,
      modified,
      sideBySide,
      wordWrap,
      ignoreTrimWhitespace,
      contextLines,
      readOnly = true,
      leftTitle,
      rightTitle,
      hunkActions,
      onChangeModified,
      onSave,
      onBlurEditor,
      onDiffStatsChange,
      onDoubleClickLine,
    },
    ref,
  ) {
    const { preferences } = useWorkbench();
    const { tr } = useI18n();

    const effectiveModelKey = modelKey ?? filePath;
    const collapseUnchanged = contextLines === undefined || contextLines < 1000;
    const effectiveContextLines = collapseUnchanged ? (contextLines ?? 3) : 5000;

    const [localModified, setLocalModified] = useState(modified);
    const localModifiedRef = useRef(localModified);
    localModifiedRef.current = localModified;
    const pendingEmittedRef = useRef<string[]>([]);

    const [expandedGaps, setExpandedGaps] = useState<Record<number, GapExpansion>>({});
    const [pinnedNewRange, setPinnedNewRange] = useState<LineRange | null>(null);
    const [alignedMode, setAlignedMode] = useState(true);
    const [splitRatio, setSplitRatio] = useState(DEFAULT_SPLIT_RATIO);
    const [splitting, setSplitting] = useState(false);
    const splitDragStartXRef = useRef<number | null>(null);

    const [activeHunkIndex, setActiveHunkIndex] = useState(0);
    const activeHunkIdxRef = useRef(0);
    activeHunkIdxRef.current = activeHunkIndex;
    const hoveredHunkRef = useRef<number | null>(null);
    const [pulseInfo, setPulseInfo] = useState<{ hunkIndex: number; nonce: number } | null>(null);
    const [busyAction, setBusyAction] = useState(false);

    // Selected Git lines for per-line checkbox staging: key = `${hunkIndex}:${lineIdx}`
    const [selectedLines, setSelectedLines] = useState<Set<string>>(() => new Set());
    const lastCheckedRef = useRef<GitLineRef | null>(null);

    // For large segments (> INLINE_EDIT_SEG_LIMIT), edit a focused window on click
    const [activeWindowEdit, setActiveWindowEdit] = useState<{
      segId: string;
      lineStart: number;
      lineEnd: number;
      focusLine: number;
    } | null>(null);

    // Active right-side editing line (0-based) for highlight, source-jump & caret scroll-sync
    const [activeEditLine, setActiveEditLine] = useState<number | null>(null);
    const activeEditLineRef = useRef<number | null>(null);
    const lastReportedLineRef = useRef<number | null>(null);
    const caretPosRef = useRef<GlobalCaret | null>(null);
    const isComposingRef = useRef(false);

    // Unified inline edit target
    const [unifiedEditRange, setUnifiedEditRange] = useState<{
      lineStart: number;
      lineEnd: number;
      focusLine: number;
    } | null>(null);

    // Find bar state
    const [findOpen, setFindOpen] = useState(false);
    const [findQuery, setFindQuery] = useState("");
    const [findIndex, setFindIndex] = useState(0);
    const findInputRef = useRef<HTMLInputElement>(null);

    // Progressive Shiki tokens
    const [origShiki, setOrigShiki] = useState<HighlightedToken[][] | null>(null);
    const [modShiki, setModShiki] = useState<HighlightedToken[][] | null>(null);

    // Undo / Redo stacks shared across typing & `»` hunk apply
    const undoStackRef = useRef<UndoEntry[]>([]);
    const redoStackRef = useRef<UndoEntry[]>([]);
    const pendingGlobalCaretRef = useRef<{
      line: number;
      col: number;
      endLine?: number;
      endCol?: number;
      focus: boolean;
    } | null>(null);
    const editRecoveryRef = useRef<{
      segId: string;
      prevLineStart: number;
      prevLineEnd: number;
      line: number;
      col: number;
    } | null>(null);
    const textareaRefs = useRef<Map<string, HTMLTextAreaElement>>(new Map());
    const lastFocusedSegRef = useRef<string | null>(null);
    const expectedLeftScrollTopRef = useRef(0);
    const expectedRightScrollTopRef = useRef(0);

    // Scroll & DOM measurement refs
    const rootRef = useRef<HTMLDivElement>(null);
    const bodyRef = useRef<HTMLDivElement>(null);
    const leftPaneRef = useRef<HTMLDivElement>(null);
    const rightPaneRef = useRef<HTMLDivElement>(null);
    const leftInnerRef = useRef<HTMLDivElement>(null);
    const rightInnerRef = useRef<HTMLDivElement>(null);
    const centerStripRef = useRef<HTMLDivElement>(null);
    const ribbonSvgRef = useRef<SVGSVGElement>(null);
    const leftRailBtnsRef = useRef<HTMLDivElement>(null);
    const rightRailBtnsRef = useRef<HTMLDivElement>(null);
    const overviewRailRef = useRef<HTMLDivElement>(null);
    const overviewThumbRef = useRef<HTMLDivElement>(null);
    const hScrollTrackRef = useRef<HTMLDivElement>(null);
    const hScrollThumbRef = useRef<HTMLDivElement>(null);
    const unifiedScrollRef = useRef<HTMLDivElement>(null);

    const scrollPosRef = useRef(0);
    const scrollLeftRef = useRef(0);
    const maxScrollPosRef = useRef(0);
    const maxScrollLeftRef = useRef(0);
    const measurementRef = useRef<MeasurementSnapshot>({
      knots: [],
      totalPos: 0,
      leftHeight: 0,
      rightHeight: 0,
      hunks: [],
      folds: [],
    });
    const scrollRafRef = useRef<number | null>(null);
    const pendingRevealKeyRef = useRef<string | null>(effectiveModelKey);
    const pulseTimerRef = useRef<number | null>(null);

    const onChangeRef = useRef(onChangeModified);
    onChangeRef.current = onChangeModified;
    const onSaveRef = useRef(onSave);
    onSaveRef.current = onSave;
    const onBlurRef = useRef(onBlurEditor);
    onBlurRef.current = onBlurEditor;
    const onStatsRef = useRef(onDiffStatsChange);
    onStatsRef.current = onDiffStatsChange;
    const onDoubleClickRef = useRef(onDoubleClickLine);
    onDoubleClickRef.current = onDoubleClickLine;
    const hunkActionsRef = useRef(hunkActions);
    hunkActionsRef.current = hunkActions;

    // Reset per-file state when switching files/versions
    const prevModelKeyRef = useRef(effectiveModelKey);
    useEffect(() => {
      if (prevModelKeyRef.current !== effectiveModelKey) {
        prevModelKeyRef.current = effectiveModelKey;
        undoStackRef.current = [];
        redoStackRef.current = [];
        pendingEmittedRef.current = [];
        pendingGlobalCaretRef.current = null;
        editRecoveryRef.current = null;
        caretPosRef.current = null;
        activeEditLineRef.current = null;
        lastReportedLineRef.current = null;
        setLocalModified(modified);
        setExpandedGaps({});
        setPinnedNewRange(null);
        setActiveHunkIndex(0);
        setSelectedLines(new Set());
        lastCheckedRef.current = null;
        setActiveWindowEdit(null);
        setUnifiedEditRange(null);
        setActiveEditLine(null);
        setPulseInfo(null);
        scrollPosRef.current = 0;
        scrollLeftRef.current = 0;
        expectedLeftScrollTopRef.current = 0;
        expectedRightScrollTopRef.current = 0;
        pendingRevealKeyRef.current = effectiveModelKey;
      }
    }, [effectiveModelKey, modified]);

    // Sync external modified prop updates (e.g. reload, revert, disk sync) using FIFO echo queue
    useEffect(() => {
      const queue = pendingEmittedRef.current;
      if (modified === localModifiedRef.current) {
        const idx = queue.lastIndexOf(modified);
        if (idx !== -1) queue.splice(0, idx + 1);
        return;
      }
      const echoIdx = queue.indexOf(modified);
      if (echoIdx !== -1) {
        // Stale in-flight echo of our own faster typing — drop echo without clobbering newer state
        queue.splice(0, echoIdx + 1);
        return;
      }
      queue.length = 0;
      const prevText = localModifiedRef.current;
      if (prevText !== modified) {
        undoStackRef.current.push({
          text: prevText,
          line: caretPosRef.current?.line,
          col: caretPosRef.current?.col,
          at: performance.now(),
        });
        if (undoStackRef.current.length > MAX_UNDO_ENTRIES) {
          undoStackRef.current.shift();
        }
        redoStackRef.current = [];
      }
      localModifiedRef.current = modified;
      setLocalModified(modified);
      setSelectedLines(new Set());
      lastCheckedRef.current = null;
    }, [modified]);

    // Clear checkbox selection when Git hunk summary changes
    useEffect(() => {
      setSelectedLines(new Set());
      lastCheckedRef.current = null;
    }, [hunkActions?.hunks, hunkActions?.staged]);

    // Clear pulse timer on unmount
    useEffect(() => {
      return () => {
        if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
        if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
      };
    }, []);

    // Typography synchronized with user appearance preferences
    const fontFamily = useMemo(
      () => resolveComputedMonoFont(),
      [preferences.codeFont, preferences.cjkFont],
    );
    const fontSize = preferences.codeFontSize;
    const rowHeight = Math.max(18, Math.round(preferences.codeFontSize * preferences.codeLineHeight));
    const fontWeight = String(preferences.codeFontWeight);
    const fontLigatures = preferences.codeLigatures ? '"liga" 1, "calt" 1' : '"liga" 0, "calt" 0';
    const resolvedLang = useMemo(
      () => language || inferLanguageFromPath(filePath) || "plaintext",
      [filePath, language],
    );

    const codeStyle = useMemo<CSSProperties>(
      () => ({
        fontFamily,
        fontSize,
        lineHeight: `${rowHeight}px`,
        fontWeight,
        fontVariantLigatures: preferences.codeLigatures ? "normal" : "none",
        fontFeatureSettings: fontLigatures,
        tabSize: 4,
      }),
      [fontFamily, fontLigatures, fontSize, fontWeight, preferences.codeLigatures, rowHeight],
    );

    // Deterministic ligature-off metrics on the editable right side so syntax spans
    // and the transparent `<textarea>` share exact character advance width & wrap points.
    const editableCodeStyle = useMemo<CSSProperties>(
      () => ({
        fontFamily,
        fontSize,
        lineHeight: `${rowHeight}px`,
        fontWeight,
        fontVariantLigatures: "none",
        fontFeatureSettings: '"liga" 0, "calt" 0',
        fontKerning: "none",
        letterSpacing: "0px",
        tabSize: 4,
      }),
      [fontFamily, fontSize, fontWeight, rowHeight],
    );

    // Core diff computation
    const origSplit = useMemo(() => splitTextLines(original), [original]);
    const modSplit = useMemo(() => splitTextLines(localModified), [localModified]);

    const hunks = useMemo(
      () =>
        computeLineHunks(origSplit.lines, modSplit.lines, {
          ignoreTrimWhitespace,
        }),
      [ignoreTrimWhitespace, modSplit.lines, origSplit.lines],
    );

    const wordHighlights = useMemo(
      () => computeHunkWordHighlights(origSplit.lines, modSplit.lines, hunks),
      [hunks, modSplit.lines, origSplit.lines],
    );

    const layout = useMemo(
      () =>
        buildDiffLayout(origSplit.lines, modSplit.lines, hunks, {
          collapseUnchanged,
          contextLines: effectiveContextLines,
          expandedGaps,
          pinnedNewRange,
          aligned: alignedMode,
        }),
      [
        alignedMode,
        collapseUnchanged,
        effectiveContextLines,
        expandedGaps,
        hunks,
        modSplit.lines,
        origSplit.lines,
        pinnedNewRange,
      ],
    );

    // Diff line stats (+N -M) & one-side-empty guard (skip giant ribbon triangle)
    const lineStats = useMemo(() => {
      let adds = 0;
      let dels = 0;
      for (const h of hunks) {
        dels += h.oldEnd - h.oldStart;
        adds += h.newEnd - h.newStart;
      }
      return { adds, dels };
    }, [hunks]);

    const oneSideEmpty = origSplit.lines.length === 0 || modSplit.lines.length === 0;
    const oneSideEmptyRef = useRef(oneSideEmpty);
    oneSideEmptyRef.current = oneSideEmpty;

    const hasAnyExpandedGap = useMemo(
      () => Object.keys(expandedGaps).length > 0,
      [expandedGaps],
    );

    const openFoldByRightLine = useMemo(() => {
      const map = new Map<number, { gapIndex: number; hiddenCount: number }>();
      for (const f of layout.openFolds) {
        map.set(f.rightLine, { gapIndex: f.gapIndex, hiddenCount: f.hiddenCount });
      }
      return map;
    }, [layout.openFolds]);

    const checkedHunkSet = useMemo(() => {
      const s = new Set<number>();
      for (const key of selectedLines) {
        const hi = Number(key.split(":")[0]);
        if (Number.isFinite(hi)) s.add(hi);
      }
      return s;
    }, [selectedLines]);

    // Map each diff hunk to its matching backend Git hunk index (for ✓ stage / unstage)
    const matchedGitHunkByIdx = useMemo(() => {
      const map = new Map<number, number>();
      const gitHunks = hunkActions?.hunks;
      if (!gitHunks || gitHunks.length === 0) return map;
      for (const h of hunks) {
        const changeLike = {
          originalStartLineNumber: h.oldEnd > h.oldStart ? h.oldStart + 1 : h.oldStart,
          originalEndLineNumber: h.oldEnd > h.oldStart ? h.oldEnd : 0,
          modifiedStartLineNumber: h.newEnd > h.newStart ? h.newStart + 1 : h.newStart,
          modifiedEndLineNumber: h.newEnd > h.newStart ? h.newEnd : 0,
        };
        const idx = findMatchingHunkIndex(changeLike, gitHunks);
        if (idx !== null) map.set(h.index, idx);
      }
      return map;
    }, [hunkActions?.hunks, hunks]);

    // Map 1-based line numbers to Git hunk line refs for per-line checkboxes
    const gitLineLookup = useMemo(() => {
      if (!hunkActions?.onStageSelectedLines || !hunkActions.hunks.length) {
        return { byNewLine: new Map<number, GitLineRef>(), byOldLine: new Map<number, GitLineRef>() };
      }
      return buildGitLineLookup(hunkActions.hunks);
    }, [hunkActions?.hunks, hunkActions?.onStageSelectedLines]);

    const actionsDisabled = Boolean(hunkActions?.disabled);
    const showCheckboxes = Boolean(hunkActions?.onStageSelectedLines && hunkActions.hunks.length > 0);
    const hasApplyArrows = !readOnly;
    const hasStageBtn = Boolean(!readOnly && hunkActions?.onStageHunk);
    const hasUnstageArrows = Boolean(readOnly && hunkActions?.staged && hunkActions?.onStageHunk);
    const hasRightRail = hasStageBtn || hasUnstageArrows;
    const showAnyHunkBtn = hasApplyArrows || hasUnstageArrows;
    const leftRailW = hasApplyArrows ? 18 : 0;
    const ribbonW = 22;
    const rightRailW = hasRightRail ? 18 : 0;
    const centerWidth = leftRailW + ribbonW + rightRailW;

    // Progressive Shiki highlighting for original side
    useEffect(() => {
      if (original.length === 0 || original.length > 80_000 || resolvedLang === "plaintext") {
        setOrigShiki(null);
        return;
      }
      let cancelled = false;
      void highlightCodeTokens(original, resolvedLang).then((tokens) => {
        if (!cancelled) setOrigShiki(tokens);
      });
      return () => {
        cancelled = true;
      };
    }, [original, resolvedLang]);

    // Progressive Shiki highlighting for modified side (debounced while typing)
    useEffect(() => {
      if (localModified.length === 0 || localModified.length > 80_000 || resolvedLang === "plaintext") {
        setModShiki(null);
        return;
      }
      let cancelled = false;
      const delay = readOnly ? 0 : 120;
      const timer = window.setTimeout(() => {
        void highlightCodeTokens(localModified, resolvedLang).then((tokens) => {
          if (!cancelled) setModShiki(tokens);
        });
      }, delay);
      return () => {
        cancelled = true;
        window.clearTimeout(timer);
      };
    }, [localModified, readOnly, resolvedLang]);

    // Inline find matches
    const findMatches = useMemo<FindMatch[]>(() => {
      const q = findQuery.toLowerCase();
      if (!findOpen || !q) return [];
      const matches: FindMatch[] = [];
      const maxMatches = 1000;
      const scan = (side: "left" | "right", lines: string[]) => {
        for (let i = 0; i < lines.length && matches.length < maxMatches; i++) {
          const lower = lines[i].toLowerCase();
          let from = 0;
          while (matches.length < maxMatches) {
            const idx = lower.indexOf(q, from);
            if (idx === -1) break;
            matches.push({ side, line: i, start: idx, end: idx + q.length });
            from = idx + Math.max(1, q.length);
          }
        }
      };
      if (sideBySide) scan("left", origSplit.lines);
      scan("right", modSplit.lines);
      return matches;
    }, [findOpen, findQuery, modSplit.lines, origSplit.lines, sideBySide]);

    const activeFindMatch = findMatches.length > 0 ? findMatches[findIndex % findMatches.length] : null;

    const findMatchesByLine = useMemo(() => {
      const left = new Map<number, Array<{ start: number; end: number; active: boolean }>>();
      const right = new Map<number, Array<{ start: number; end: number; active: boolean }>>();
      const clampedIdx = findMatches.length > 0 ? findIndex % findMatches.length : -1;
      for (let i = 0; i < findMatches.length; i++) {
        const m = findMatches[i];
        const map = m.side === "left" ? left : right;
        const arr = map.get(m.line) ?? [];
        arr.push({ start: m.start, end: m.end, active: i === clampedIdx });
        map.set(m.line, arr);
      }
      return { left, right };
    }, [findIndex, findMatches]);

    useEffect(() => {
      if (findMatches.length === 0) setFindIndex(0);
      else if (findIndex >= findMatches.length) setFindIndex(0);
    }, [findIndex, findMatches.length]);

    // Emit diff stats whenever hunks or activeIndex change
    const emitStats = useCallback(
      (idx: number) => {
        if (hunks.length === 0) {
          onStatsRef.current?.({ total: 0, activeIndex: 0, activeLine: null });
          return;
        }
        const clamped = Math.min(Math.max(0, idx), hunks.length - 1);
        const h = hunks[clamped];
        const line = h.newEnd > h.newStart ? h.newStart + 1 : Math.max(1, h.newStart + 1);
        onStatsRef.current?.({
          total: hunks.length,
          activeIndex: clamped,
          activeLine: line,
        });
      },
      [hunks],
    );

    useEffect(() => {
      const clamped = hunks.length > 0 ? Math.min(activeHunkIndex, hunks.length - 1) : 0;
      if (clamped !== activeHunkIndex) setActiveHunkIndex(clamped);
      emitStats(clamped);
    }, [activeHunkIndex, emitStats, hunks.length]);

    // Apply edits with shared file-global Undo/Redo stack
    const commitModified = useCallback(
      (
        nextText: string,
        opts?: {
          coalesce?: boolean;
          prevLine?: number;
          prevCol?: number;
          nextCaret?: { line: number; col: number; endLine?: number; endCol?: number; focus?: boolean };
          pinLine?: number;
        },
      ) => {
        const prev = localModifiedRef.current;
        if (nextText === prev) return;

        // Editing immediately cancels any pending initial first-diff reveal jump
        pendingRevealKeyRef.current = null;

        const now = performance.now();
        const top = undoStackRef.current[undoStackRef.current.length - 1];
        const shouldCoalesce = Boolean(
          opts?.coalesce &&
            top &&
            now - top.at < UNDO_COALESCE_MS,
        );

        if (!shouldCoalesce) {
          undoStackRef.current.push({
            text: prev,
            line: opts?.prevLine ?? caretPosRef.current?.line,
            col: opts?.prevCol ?? caretPosRef.current?.col,
            at: now,
          });
          if (undoStackRef.current.length > MAX_UNDO_ENTRIES) {
            undoStackRef.current.shift();
          }
        } else if (top) {
          top.at = now;
        }
        redoStackRef.current = [];

        if (opts?.nextCaret) {
          pendingGlobalCaretRef.current = {
            line: opts.nextCaret.line,
            col: opts.nextCaret.col,
            endLine: opts.nextCaret.endLine,
            endCol: opts.nextCaret.endCol,
            focus: opts.nextCaret.focus ?? true,
          };
        }

        if (opts?.pinLine !== undefined && collapseUnchanged) {
          const pStart = Math.max(0, opts.pinLine - 2);
          const pEnd = opts.pinLine + 3;
          setPinnedNewRange((cur) =>
            cur
              ? { start: Math.min(cur.start, pStart), end: Math.max(cur.end, pEnd) }
              : { start: pStart, end: pEnd },
          );
        }

        const queue = pendingEmittedRef.current;
        queue.push(nextText);
        if (queue.length > 32) queue.splice(0, queue.length - 32);

        localModifiedRef.current = nextText;
        setLocalModified(nextText);
        onChangeRef.current?.(nextText);
      },
      [collapseUnchanged],
    );

    const handleUndo = useCallback(() => {
      if (readOnly) return;
      const entry = undoStackRef.current.pop();
      if (!entry) return;
      pendingRevealKeyRef.current = null;
      const cur = localModifiedRef.current;
      redoStackRef.current.push({
        text: cur,
        line: caretPosRef.current?.line,
        col: caretPosRef.current?.col,
        at: performance.now(),
      });
      if (entry.line !== undefined && entry.col !== undefined) {
        pendingGlobalCaretRef.current = {
          line: entry.line,
          col: entry.col,
          focus: true,
        };
      }
      const queue = pendingEmittedRef.current;
      queue.push(entry.text);
      if (queue.length > 32) queue.splice(0, queue.length - 32);
      localModifiedRef.current = entry.text;
      setLocalModified(entry.text);
      onChangeRef.current?.(entry.text);
    }, [readOnly]);

    const handleRedo = useCallback(() => {
      if (readOnly) return;
      const entry = redoStackRef.current.pop();
      if (!entry) return;
      pendingRevealKeyRef.current = null;
      const cur = localModifiedRef.current;
      undoStackRef.current.push({
        text: cur,
        line: caretPosRef.current?.line,
        col: caretPosRef.current?.col,
        at: performance.now(),
      });
      if (entry.line !== undefined && entry.col !== undefined) {
        pendingGlobalCaretRef.current = {
          line: entry.line,
          col: entry.col,
          focus: true,
        };
      }
      const queue = pendingEmittedRef.current;
      queue.push(entry.text);
      if (queue.length > 32) queue.splice(0, queue.length - 32);
      localModifiedRef.current = entry.text;
      setLocalModified(entry.text);
      onChangeRef.current?.(entry.text);
    }, [readOnly]);

    // Restore textarea caret strictly after programmatic edits / undo / redo,
    // or recover focus + global (line, col) ONLY if a segment split/merge/shift broke DOM focus.
    useLayoutEffect(() => {
      if (isComposingRef.current) return;
      const pending = pendingGlobalCaretRef.current;
      if (pending) {
        pendingGlobalCaretRef.current = null;
        editRecoveryRef.current = null;
        const seg = findSegmentForLine(layout.rightSegments, pending.line);
        if (!seg) return;
        const ta = textareaRefs.current.get(seg.id);
        if (!ta) return;
        const startOff = segOffsetFromGlobalCaret(seg, modSplit.lines, pending.line, pending.col);
        const endOff =
          pending.endLine !== undefined && pending.endCol !== undefined
            ? segOffsetFromGlobalCaret(seg, modSplit.lines, pending.endLine, pending.endCol)
            : startOff;
        if (pending.focus && document.activeElement !== ta) {
          ta.focus({ preventScroll: true });
        }
        ta.setSelectionRange(startOff, endOff);
        if (ta.scrollTop !== 0) ta.scrollTop = 0;
        if (ta.scrollLeft !== 0) ta.scrollLeft = 0;
        caretPosRef.current = { line: pending.line, col: pending.col };
        lastFocusedSegRef.current = seg.id;
        return;
      }

      const rec = editRecoveryRef.current;
      if (rec) {
        editRecoveryRef.current = null;
        const sameSeg = layout.rightSegments.find((s) => s.id === rec.segId);
        const sameTa = sameSeg ? textareaRefs.current.get(sameSeg.id) : undefined;
        const intact =
          sameSeg &&
          sameSeg.lineStart === rec.prevLineStart &&
          sameTa &&
          document.activeElement === sameTa;
        if (!intact) {
          const targetSeg = findSegmentForLine(layout.rightSegments, rec.line);
          if (!targetSeg) return;
          const targetTa = textareaRefs.current.get(targetSeg.id);
          if (!targetTa) return;
          const off = segOffsetFromGlobalCaret(targetSeg, modSplit.lines, rec.line, rec.col);
          if (document.activeElement !== targetTa) {
            targetTa.focus({ preventScroll: true });
          }
          targetTa.setSelectionRange(off, off);
          if (targetTa.scrollTop !== 0) targetTa.scrollTop = 0;
          if (targetTa.scrollLeft !== 0) targetTa.scrollLeft = 0;
          caretPosRef.current = { line: rec.line, col: rec.col };
          lastFocusedSegRef.current = targetSeg.id;
        }
      }
    }, [layout.rightSegments, localModified, modSplit.lines]);

    const handleApplyHunk = useCallback(
      (hunkIdx: number) => {
        if (readOnly) return;
        const h = hunks[hunkIdx];
        if (!h) return;
        const nextText = applyHunkLines(
          origSplit.lines,
          modSplit.lines,
          h,
          modSplit.eol,
          modSplit.trailingNewline,
        );
        commitModified(nextText, { pinLine: h.newStart });
      },
      [commitModified, hunks, modSplit.eol, modSplit.lines, modSplit.trailingNewline, origSplit.lines, readOnly],
    );

    const handleStageHunk = useCallback(
      async (hunkIdx: number) => {
        const gitIdx = matchedGitHunkByIdx.get(hunkIdx);
        const handler = hunkActionsRef.current?.onStageHunk;
        if (gitIdx === undefined || !handler || busyAction || hunkActionsRef.current?.disabled) return;
        setBusyAction(true);
        try {
          await handler(gitIdx);
        } finally {
          setBusyAction(false);
        }
      },
      [busyAction, matchedGitHunkByIdx],
    );

    const handleStageSelectedLines = useCallback(async () => {
      const handler = hunkActionsRef.current?.onStageSelectedLines;
      if (!handler || selectedLines.size === 0 || busyAction || hunkActionsRef.current?.disabled) return;
      const byHunk = new Map<number, number[]>();
      for (const key of selectedLines) {
        const [hStr, lStr] = key.split(":");
        const hi = Number(hStr);
        const li = Number(lStr);
        if (!Number.isFinite(hi) || !Number.isFinite(li)) continue;
        const arr = byHunk.get(hi) ?? [];
        arr.push(li);
        byHunk.set(hi, arr);
      }
      setBusyAction(true);
      try {
        // Apply in descending hunk order to minimize line-shift drift if multiple hunks picked
        const ordered = Array.from(byHunk.entries()).sort((a, b) => b[0] - a[0]);
        for (const [hi, lineIndices] of ordered) {
          await handler(hi, lineIndices.sort((a, b) => a - b));
        }
        setSelectedLines(new Set());
        lastCheckedRef.current = null;
      } finally {
        setBusyAction(false);
      }
    }, [busyAction, selectedLines]);

    const toggleLineCheckbox = useCallback(
      (ref: GitLineRef, shiftKey: boolean) => {
        if (hunkActionsRef.current?.disabled) return;
        const key = `${ref.hunkIndex}:${ref.lineIdx}`;
        setSelectedLines((prev) => {
          const next = new Set(prev);
          const last = lastCheckedRef.current;
          if (shiftKey && last && last.hunkIndex === ref.hunkIndex) {
            const hunk = hunkActionsRef.current?.hunks.find((h) => h.index === ref.hunkIndex);
            const lo = Math.min(last.lineIdx, ref.lineIdx);
            const hi = Math.max(last.lineIdx, ref.lineIdx);
            const shouldRemove = prev.has(key);
            for (let i = lo; i <= hi; i++) {
              const ln = hunk?.lines?.[i];
              if (ln && ln.kind === "context") continue;
              const k = `${ref.hunkIndex}:${i}`;
              if (shouldRemove) next.delete(k);
              else next.add(k);
            }
          } else {
            if (!next.delete(key)) next.add(key);
          }
          return next;
        });
        lastCheckedRef.current = ref;
      },
      [],
    );

    // Imperative 60fps painting of scrollTop, SVG Bezier ribbons, center action buttons & overview thumb
    const paintFrame = useCallback(() => {
      if (!sideBySide) return;
      const body = bodyRef.current;
      const leftPane = leftPaneRef.current;
      const rightPane = rightPaneRef.current;
      const svg = ribbonSvgRef.current;
      const leftBtnLayer = leftRailBtnsRef.current;
      const rightBtnLayer = rightRailBtnsRef.current;
      const m = measurementRef.current;
      if (!body || !leftPane || !rightPane) return;

      const viewH = body.clientHeight;
      const maxPos = Math.max(0, m.totalPos - viewH);
      maxScrollPosRef.current = maxPos;
      const pos = Math.max(0, Math.min(maxPos, scrollPosRef.current));
      scrollPosRef.current = pos;

      const leftScroll = interpolateSideScroll(m.knots, "left", pos);
      const rightScroll = interpolateSideScroll(m.knots, "right", pos);
      expectedLeftScrollTopRef.current = leftScroll;
      expectedRightScrollTopRef.current = rightScroll;
      leftPane.scrollTop = leftScroll;
      rightPane.scrollTop = rightScroll;

      // Sync horizontal scroll
      const maxLeft = Math.max(
        0,
        leftPane.scrollWidth - leftPane.clientWidth,
        rightPane.scrollWidth - rightPane.clientWidth,
      );
      maxScrollLeftRef.current = maxLeft;
      const sLeft = Math.max(0, Math.min(maxLeft, scrollLeftRef.current));
      scrollLeftRef.current = sLeft;
      if (!wordWrap) {
        leftPane.scrollLeft = sLeft;
        rightPane.scrollLeft = sLeft;
      }

      // Sync horizontal scrollbar thumb
      const hTrack = hScrollTrackRef.current;
      const hThumb = hScrollThumbRef.current;
      if (hTrack && hThumb) {
        if (maxLeft > 1 && !wordWrap) {
          hTrack.style.opacity = "1";
          hTrack.style.pointerEvents = "auto";
          const trackW = hTrack.clientWidth;
          const visibleRatio = Math.max(0.08, Math.min(1, rightPane.clientWidth / Math.max(1, rightPane.scrollWidth)));
          const thumbW = Math.max(28, Math.round(trackW * visibleRatio));
          const thumbX = Math.round(((sLeft / maxLeft) * Math.max(0, trackW - thumbW)));
          hThumb.style.width = `${thumbW}px`;
          hThumb.style.transform = `translateX(${thumbX}px)`;
        } else {
          hTrack.style.opacity = "0";
          hTrack.style.pointerEvents = "none";
        }
      }

      // Sync overview scrollbar thumb
      const rail = overviewRailRef.current;
      const thumb = overviewThumbRef.current;
      if (rail && thumb) {
        const railH = rail.clientHeight;
        if (m.totalPos <= viewH || railH <= 0) {
          thumb.style.height = `${railH}px`;
          thumb.style.transform = "translateY(0px)";
        } else {
          const thumbH = Math.max(24, Math.round((viewH / m.totalPos) * railH));
          const thumbY = Math.round((pos / maxPos) * Math.max(0, railH - thumbH));
          thumb.style.height = `${thumbH}px`;
          thumb.style.transform = `translateY(${thumbY}px)`;
        }
      }

      // Draw 3-lane SVG Bezier ribbons & position borderless edge-rail action buttons
      const svgW = centerWidth;
      if (svg) {
        svg.setAttribute("viewBox", `0 0 ${svgW} ${Math.max(1, viewH)}`);
        const parts: string[] = [];

        // Soft neutral ribbons across matching fold bars
        for (const f of m.folds) {
          const ly0 = f.leftY0 - leftScroll;
          const ly1 = f.leftY1 - leftScroll;
          const ry0 = f.rightY0 - rightScroll;
          const ry1 = f.rightY1 - rightScroll;
          if (Math.max(ly1, ry1) < -8 || Math.min(ly0, ry0) > viewH + 8) continue;
          parts.push(
            `<path d="${ribbonPath3Lane(leftRailW, ribbonW, rightRailW, ly0, ly1, ry0, ry1)}" fill="var(--bg-inset)" />`,
            `<path d="${ribbonEdge3Lane(leftRailW, ribbonW, rightRailW, ly0, ry0)}" fill="none" stroke="var(--border-subtle)" stroke-width="1" />`,
            `<path d="${ribbonEdge3Lane(leftRailW, ribbonW, rightRailW, ly1, ry1)}" fill="none" stroke="var(--border-subtle)" stroke-width="1" />`,
          );
        }

        // Semantic diff ribbons across visible hunks (skip giant triangle for whole-file add/delete)
        if (!oneSideEmptyRef.current) {
          for (const h of m.hunks) {
            const ly0 = h.leftY0 - leftScroll;
            const ly1 = h.leftY1 - leftScroll;
            const ry0 = h.rightY0 - rightScroll;
            const ry1 = h.rightY1 - rightScroll;
            if (Math.max(ly1, ry1) < -24 || Math.min(ly0, ry0) > viewH + 24) continue;
            const pal = hunkPalette(h.kind);
            const emphasize =
              h.hunkIndex === activeHunkIdxRef.current ||
              h.hunkIndex === hoveredHunkRef.current;
            const strokeColor = emphasize ? "var(--accent-primary)" : pal.edge;
            const strokeW = emphasize ? 1.5 : 1;
            parts.push(
              `<path d="${ribbonPath3Lane(leftRailW, ribbonW, rightRailW, ly0, ly1, ry0, ry1)}" fill="${pal.bg}" />`,
              `<path d="${ribbonEdge3Lane(leftRailW, ribbonW, rightRailW, ly0, ry0)}" fill="none" stroke="${strokeColor}" stroke-width="${strokeW}" />`,
              `<path d="${ribbonEdge3Lane(leftRailW, ribbonW, rightRailW, ly1, ry1)}" fill="none" stroke="${strokeColor}" stroke-width="${strokeW}" />`,
            );
          }
        }

        svg.innerHTML = parts.join("");
      }

      const btnPadTop = Math.max(0, Math.floor((rowHeight - 18) / 2));
      if (leftBtnLayer) {
        const nodes = leftBtnLayer.children;
        let prevBottom = -Infinity;
        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i] as HTMLElement;
          const idx = Number(el.dataset.hunkLeftBtn);
          const h = m.hunks[idx];
          if (!h) {
            el.style.display = "none";
            continue;
          }
          const ly0 = h.leftY0 - leftScroll;
          const blockBot = h.leftBlockY1 - leftScroll;
          if (Math.max(blockBot, ly0 + 18) < 2 || ly0 > viewH - 2) {
            el.style.display = "none";
            continue;
          }
          const desired = Math.round(ly0 + btnPadTop);
          const y = Math.max(prevBottom + 1, Math.max(1, Math.min(viewH - 19, desired)));
          prevBottom = y + 18;
          el.style.display = "flex";
          el.style.transform = `translateY(${y}px)`;
        }
      }

      if (rightBtnLayer) {
        const nodes = rightBtnLayer.children;
        let prevBottom = -Infinity;
        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i] as HTMLElement;
          const idx = Number(el.dataset.hunkRightBtn);
          const h = m.hunks[idx];
          if (!h) {
            el.style.display = "none";
            continue;
          }
          const ry0 = h.rightY0 - rightScroll;
          const blockBot = h.rightBlockY1 - rightScroll;
          if (Math.max(blockBot, ry0 + 18) < 2 || ry0 > viewH - 2) {
            el.style.display = "none";
            continue;
          }
          const desired = Math.round(ry0 + btnPadTop);
          const y = Math.max(prevBottom + 1, Math.max(1, Math.min(viewH - 19, desired)));
          prevBottom = y + 18;
          el.style.display = "flex";
          el.style.transform = `translateY(${y}px)`;
        }
      }
    }, [centerWidth, leftRailW, ribbonW, rightRailW, rowHeight, sideBySide, wordWrap]);

    const schedulePaint = useCallback(() => {
      if (scrollRafRef.current !== null) return;
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = null;
        paintFrame();
      });
    }, [paintFrame]);

    // Measure exact DOM pixel coordinates for both panes & sync wrapped gutter heights
    const measureAndPaint = useCallback(() => {
      if (!sideBySide) return;
      const leftInner = leftInnerRef.current;
      const rightInner = rightInnerRef.current;
      const body = bodyRef.current;
      if (!leftInner || !rightInner || !body) return;

      // Sync wrapped line heights between backdrop code lines & gutter line numbers
      if (wordWrap) {
        const syncSide = (root: HTMLElement) => {
          const segs = root.querySelectorAll<HTMLElement>("[data-seg-root]");
          for (const seg of segs) {
            const codeLines = seg.querySelectorAll<HTMLElement>("[data-code-line]");
            const gutterLines = seg.querySelectorAll<HTMLElement>("[data-gutter-line]");
            const count = Math.min(codeLines.length, gutterLines.length);
            for (let i = 0; i < count; i++) {
              const h = codeLines[i].offsetHeight;
              gutterLines[i].style.height = `${h}px`;
            }
          }
        };
        syncSide(leftInner);
        syncSide(rightInner);
      }

      const measureOffset = (el: HTMLElement, stopAt: HTMLElement): number => {
        let top = 0;
        let cur: HTMLElement | null = el;
        while (cur && cur !== stopAt) {
          top += cur.offsetTop;
          cur = cur.offsetParent as HTMLElement | null;
        }
        return top;
      };

      const findRangeBounds = (
        root: HTMLElement,
        side: "left" | "right",
        startLine: number,
        endLine: number,
        fallbackRowLine: number,
      ): [number, number] => {
        if (endLine > startLine) {
          const first = root.querySelector<HTMLElement>(`[data-${side}-line="${startLine}"]`);
          const last = root.querySelector<HTMLElement>(`[data-${side}-line="${endLine - 1}"]`);
          if (first && last) {
            const y0 = measureOffset(first, root);
            const y1 = measureOffset(last, root) + last.offsetHeight;
            return [y0, y1];
          }
        }
        // Pure insertion/deletion seam: anchor right at the boundary line
        const after = root.querySelector<HTMLElement>(`[data-${side}-line="${fallbackRowLine}"]`);
        if (after) {
          const y = measureOffset(after, root);
          return [y, y];
        }
        const before =
          fallbackRowLine > 0
            ? root.querySelector<HTMLElement>(`[data-${side}-line="${fallbackRowLine - 1}"]`)
            : null;
        if (before) {
          const y = measureOffset(before, root) + before.offsetHeight;
          return [y, y];
        }
        const totalH = root.scrollHeight;
        return [totalH, totalH];
      };

      // Sync exact wrapped-line spacer heights before measuring hunk & fold coordinates
      if (alignedMode && !oneSideEmptyRef.current) {
        for (const h of hunks) {
          const [lY0, lY1] = findRangeBounds(leftInner, "left", h.oldStart, h.oldEnd, h.oldStart);
          const [rY0, rY1] = findRangeBounds(rightInner, "right", h.newStart, h.newEnd, h.newStart);
          const leftCodeH = h.oldEnd > h.oldStart ? lY1 - lY0 : 0;
          const rightCodeH = h.newEnd > h.newStart ? rY1 - rY0 : 0;
          const leftSpacer = leftInner.querySelector<HTMLElement>(`[data-hunk-spacer="left-${h.index}"]`);
          if (leftSpacer) {
            const targetH = Math.max(0, rightCodeH - leftCodeH);
            leftSpacer.style.height = `${targetH}px`;
          }
          const rightSpacer = rightInner.querySelector<HTMLElement>(`[data-hunk-spacer="right-${h.index}"]`);
          if (rightSpacer) {
            const targetH = Math.max(0, leftCodeH - rightCodeH);
            rightSpacer.style.height = `${targetH}px`;
          }
        }
      }

      const measuredHunks: MeasuredHunk[] = [];
      for (const h of hunks) {
        const leftSpacer =
          alignedMode && !oneSideEmptyRef.current
            ? leftInner.querySelector<HTMLElement>(`[data-hunk-spacer="left-${h.index}"]`)
            : null;
        const rightSpacer =
          alignedMode && !oneSideEmptyRef.current
            ? rightInner.querySelector<HTMLElement>(`[data-hunk-spacer="right-${h.index}"]`)
            : null;

        let ly0: number;
        let ly1: number;
        let leftBlockY0: number;
        let leftBlockY1: number;
        if (h.oldStart === h.oldEnd && leftSpacer) {
          ly0 = measureOffset(leftSpacer, leftInner);
          ly1 = ly0;
          leftBlockY0 = ly0;
          leftBlockY1 = ly0 + leftSpacer.offsetHeight;
        } else {
          [ly0, ly1] = findRangeBounds(leftInner, "left", h.oldStart, h.oldEnd, h.oldStart);
          leftBlockY0 = ly0;
          leftBlockY1 = leftSpacer
            ? measureOffset(leftSpacer, leftInner) + leftSpacer.offsetHeight
            : ly1;
        }

        let ry0: number;
        let ry1: number;
        let rightBlockY0: number;
        let rightBlockY1: number;
        if (h.newStart === h.newEnd && rightSpacer) {
          ry0 = measureOffset(rightSpacer, rightInner);
          ry1 = ry0;
          rightBlockY0 = ry0;
          rightBlockY1 = ry0 + rightSpacer.offsetHeight;
        } else {
          [ry0, ry1] = findRangeBounds(rightInner, "right", h.newStart, h.newEnd, h.newStart);
          rightBlockY0 = ry0;
          rightBlockY1 = rightSpacer
            ? measureOffset(rightSpacer, rightInner) + rightSpacer.offsetHeight
            : ry1;
        }

        measuredHunks.push({
          hunkIndex: h.index,
          kind: h.kind,
          leftY0: ly0,
          leftY1: ly1,
          rightY0: ry0,
          rightY1: ry1,
          leftBlockY0,
          leftBlockY1,
          rightBlockY0,
          rightBlockY1,
        });
      }

      const measuredFolds: MeasuredFold[] = [];
      const foldLeftNodes = leftInner.querySelectorAll<HTMLElement>("[data-fold-gap]");
      for (const lNode of foldLeftNodes) {
        const key = lNode.dataset.foldKey;
        const rNode = key
          ? rightInner.querySelector<HTMLElement>(`[data-fold-key="${key}"]`)
          : null;
        if (!rNode) continue;
        const ly0 = measureOffset(lNode, leftInner);
        const ry0 = measureOffset(rNode, rightInner);
        measuredFolds.push({
          gapIndex: Number(lNode.dataset.foldGap),
          leftY0: ly0,
          leftY1: ly0 + lNode.offsetHeight,
          rightY0: ry0,
          rightY1: ry0 + rNode.offsetHeight,
        });
      }

      const leftHeight = leftInner.scrollHeight;
      const rightHeight = rightInner.scrollHeight;

      // Build exact piecewise-linear pixel knots (including fold bars + aligned hunk blocks)
      type Anchor = { ly0: number; ly1: number; ry0: number; ry1: number };
      const anchors: Anchor[] = [
        ...measuredHunks.map((h) => ({
          ly0: h.leftBlockY0,
          ly1: h.leftBlockY1,
          ry0: h.rightBlockY0,
          ry1: h.rightBlockY1,
        })),
        ...measuredFolds.map((f) => ({ ly0: f.leftY0, ly1: f.leftY1, ry0: f.rightY0, ry1: f.rightY1 })),
      ].sort((a, b) => a.ly0 - b.ly0 || a.ry0 - b.ry0);

      const knots: PixelKnot[] = [];
      let pos = 0;
      let prevL = 0;
      let prevR = 0;
      for (const a of anchors) {
        const dL = Math.max(0, a.ly0 - prevL);
        const dR = Math.max(0, a.ry0 - prevR);
        if (dL > 0 || dR > 0) {
          pos += Math.max(dL, dR);
        }
        knots.push({ pos, left: a.ly0, right: a.ry0 });
        const spanL = Math.max(0, a.ly1 - a.ly0);
        const spanR = Math.max(0, a.ry1 - a.ry0);
        pos += Math.max(spanL, spanR);
        knots.push({ pos, left: a.ly1, right: a.ry1 });
        prevL = Math.max(prevL, a.ly1);
        prevR = Math.max(prevR, a.ry1);
      }
      const tailL = Math.max(0, leftHeight - prevL);
      const tailR = Math.max(0, rightHeight - prevR);
      pos += Math.max(tailL, tailR);
      knots.push({ pos, left: leftHeight, right: rightHeight });

      measurementRef.current = {
        knots,
        totalPos: pos,
        leftHeight,
        rightHeight,
        hunks: measuredHunks,
        folds: measuredFolds,
      };
      paintFrame();
    }, [alignedMode, hunks, paintFrame, sideBySide, wordWrap]);

    useLayoutEffect(() => {
      measureAndPaint();
    }, [alignedMode, layout, measureAndPaint, splitRatio, rowHeight, activeHunkIndex, busyAction, selectedLines]);

    // Re-measure when container resizes
    useEffect(() => {
      const body = bodyRef.current;
      if (!body || typeof ResizeObserver === "undefined") return;
      const ro = new ResizeObserver(() => measureAndPaint());
      ro.observe(body);
      return () => ro.disconnect();
    }, [measureAndPaint, sideBySide]);

    // Jump to hunk with subtle pulse animation
    const scrollToHunk = useCallback(
      (idx: number, pulse = true) => {
        if (hunks.length === 0) return;
        const clamped = ((idx % hunks.length) + hunks.length) % hunks.length;
        setActiveHunkIndex(clamped);
        activeHunkIdxRef.current = clamped;
        emitStats(clamped);

        if (pulse) {
          if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
          setPulseInfo({ hunkIndex: clamped, nonce: Date.now() });
          pulseTimerRef.current = window.setTimeout(() => {
            setPulseInfo(null);
            pulseTimerRef.current = null;
          }, 700);
        }

        if (sideBySide) {
          const body = bodyRef.current;
          const m = measurementRef.current;
          const mh = m.hunks[clamped];
          if (body && mh) {
            const viewH = body.clientHeight;
            const targetPos = scrollPosForTarget(m.knots, "right", mh.rightY0);
            scrollPosRef.current = Math.max(0, targetPos - Math.round(viewH * 0.24));
            paintFrame();
          }
        } else {
          const sc = unifiedScrollRef.current;
          const el = sc?.querySelector<HTMLElement>(`[data-unified-hunk="${clamped}"]`);
          if (sc && el) {
            sc.scrollTop = Math.max(0, el.offsetTop - Math.round(sc.clientHeight * 0.22));
          }
        }
      },
      [emitStats, hunks.length, paintFrame, sideBySide],
    );

    const jumpNext = useCallback(() => {
      if (hunks.length === 0) return;
      scrollToHunk((activeHunkIdxRef.current + 1) % hunks.length, true);
    }, [hunks.length, scrollToHunk]);

    const jumpPrev = useCallback(() => {
      if (hunks.length === 0) return;
      scrollToHunk((activeHunkIdxRef.current - 1 + hunks.length) % hunks.length, true);
    }, [hunks.length, scrollToHunk]);

    // Auto-reveal first diff on initial file open
    useEffect(() => {
      if (pendingRevealKeyRef.current !== effectiveModelKey) return;
      if (hunks.length === 0) return;
      pendingRevealKeyRef.current = null;
      const raf = requestAnimationFrame(() => {
        measureAndPaint();
        scrollToHunk(0, false);
      });
      return () => cancelAnimationFrame(raf);
    }, [effectiveModelKey, hunks.length, measureAndPaint, scrollToHunk]);

    // Imperative handle for parent toolbars
    useImperativeHandle(
      ref,
      () => ({
        jumpPrev,
        jumpNext,
        revealFirstDiff: () => scrollToHunk(0, false),
        focusModified: () => {
          const key = lastFocusedSegRef.current;
          const ta = (key ? textareaRefs.current.get(key) : null) ?? textareaRefs.current.values().next().value;
          ta?.focus();
        },
        getModifiedValue: () => localModifiedRef.current,
      }),
      [jumpNext, jumpPrev, scrollToHunk],
    );

    // Wheel scrolling (shared single source of truth across both panes)
    useEffect(() => {
      if (!sideBySide) return;
      const body = bodyRef.current;
      if (!body) return;
      const onWheel = (e: WheelEvent) => {
        const deltaY = e.deltaMode === 1 ? e.deltaY * rowHeight : e.deltaMode === 2 ? e.deltaY * body.clientHeight : e.deltaY;
        const deltaX = e.deltaMode === 1 ? e.deltaX * 16 : e.deltaX;
        const wantHoriz = !wordWrap && (Math.abs(deltaX) > Math.abs(deltaY) || (e.shiftKey && deltaY !== 0));
        if (wantHoriz) {
          e.preventDefault();
          const dx = deltaX !== 0 ? deltaX : deltaY;
          scrollLeftRef.current = Math.max(0, Math.min(maxScrollLeftRef.current, scrollLeftRef.current + dx));
          schedulePaint();
          return;
        }
        if (deltaY !== 0) {
          e.preventDefault();
          scrollPosRef.current = Math.max(0, Math.min(maxScrollPosRef.current, scrollPosRef.current + deltaY));
          schedulePaint();
        }
      };
      body.addEventListener("wheel", onWheel, { passive: false });
      return () => body.removeEventListener("wheel", onWheel);
    }, [rowHeight, schedulePaint, sideBySide, wordWrap]);

    // Split divider drag handling (ignore tiny accidental movements < 3px)
    useEffect(() => {
      if (!splitting) return;
      let dragActive = false;
      const onMove = (e: PointerEvent) => {
        if (!dragActive) {
          const startX = splitDragStartXRef.current;
          if (startX !== null && Math.abs(e.clientX - startX) < 3) return;
          dragActive = true;
        }
        const body = bodyRef.current;
        if (!body) return;
        const rect = body.getBoundingClientRect();
        const usableW = Math.max(120, rect.width - centerWidth - OVERVIEW_WIDTH);
        const rel = (e.clientX - rect.left - centerWidth / 2) / usableW;
        setSplitRatio(Math.max(SPLIT_MIN, Math.min(SPLIT_MAX, rel)));
      };
      const onUp = () => {
        splitDragStartXRef.current = null;
        setSplitting(false);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      return () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };
    }, [centerWidth, splitting]);

    // Navigate to find match
    const scrollToFindMatch = useCallback(
      (idx: number) => {
        if (findMatches.length === 0) return;
        const clamped = ((idx % findMatches.length) + findMatches.length) % findMatches.length;
        setFindIndex(clamped);
        const m = findMatches[clamped];
        if (!sideBySide) {
          const sc = unifiedScrollRef.current;
          const attr = m.side === "left" ? `data-u-old="${m.line}"` : `data-u-new="${m.line}"`;
          const el = sc?.querySelector<HTMLElement>(`[${attr}]`);
          if (sc && el) {
            sc.scrollTop = Math.max(0, el.offsetTop - Math.round(sc.clientHeight * 0.35));
          }
          return;
        }
        const root = m.side === "left" ? leftInnerRef.current : rightInnerRef.current;
        const body = bodyRef.current;
        const lineEl = root?.querySelector<HTMLElement>(`[data-${m.side}-line="${m.line}"]`);
        if (root && body && lineEl) {
          let top = 0;
          let cur: HTMLElement | null = lineEl;
          while (cur && cur !== root) {
            top += cur.offsetTop;
            cur = cur.offsetParent as HTMLElement | null;
          }
          const targetPos = scrollPosForTarget(measurementRef.current.knots, m.side, top);
          scrollPosRef.current = Math.max(0, targetPos - Math.round(body.clientHeight * 0.35));
          paintFrame();
        }
      },
      [findMatches, paintFrame, sideBySide],
    );

    // Keyboard handler scoped to the diff surface
    const handleSurfaceKeyDown = (e: ReactKeyboardEvent) => {
      const targetEl = e.target as HTMLElement | null;
      const inInput = targetEl?.tagName === "INPUT" || targetEl?.tagName === "SELECT";
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "z" && !e.shiftKey) {
        if (!readOnly && !inInput && !isImeComposing(e) && !isComposingRef.current) {
          e.preventDefault();
          handleUndo();
        }
        return;
      }
      if ((mod && e.key.toLowerCase() === "z" && e.shiftKey) || (mod && e.key.toLowerCase() === "y")) {
        if (!readOnly && !inInput && !isImeComposing(e) && !isComposingRef.current) {
          e.preventDefault();
          handleRedo();
        }
        return;
      }
      if (mod && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setFindOpen(true);
        requestAnimationFrame(() => {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        });
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        if (!readOnly) {
          e.preventDefault();
          onSaveRef.current?.();
        }
        return;
      }
      if (e.key === "Escape" && findOpen) {
        e.preventDefault();
        setFindOpen(false);
        return;
      }
      if ((e.altKey && e.key === "ArrowDown") || (e.key === "F7" && !e.shiftKey)) {
        e.preventDefault();
        jumpNext();
        return;
      }
      if ((e.altKey && e.key === "ArrowUp") || (e.key === "F7" && e.shiftKey)) {
        e.preventDefault();
        jumpPrev();
        return;
      }
      // PageUp / PageDown scrolling when focus is on the diff container (not a textarea)
      const inTextarea = (e.target as HTMLElement | null)?.tagName === "TEXTAREA";
      if (sideBySide && !inTextarea && (e.key === "PageDown" || e.key === "PageUp")) {
        const viewH = bodyRef.current?.clientHeight ?? 360;
        const step = Math.round(viewH * 0.85) * (e.key === "PageDown" ? 1 : -1);
        e.preventDefault();
        scrollPosRef.current = Math.max(0, Math.min(maxScrollPosRef.current, scrollPosRef.current + step));
        schedulePaint();
      }
    };

    // Fold expansion & re-collapse actions
    const expandGap = useCallback(
      (gapIndex: number, mode: "top" | "bottom" | "all") => {
        setExpandedGaps((prev) => {
          const cur = prev[gapIndex] ?? {};
          if (mode === "all") {
            return { ...prev, [gapIndex]: { ...cur, all: true } };
          }
          if (mode === "top") {
            return { ...prev, [gapIndex]: { ...cur, topExtra: (cur.topExtra ?? 0) + REVEAL_STEP } };
          }
          return { ...prev, [gapIndex]: { ...cur, bottomExtra: (cur.bottomExtra ?? 0) + REVEAL_STEP } };
        });
      },
      [],
    );

    const refoldGap = useCallback((gapIndex: number) => {
      setExpandedGaps((prev) => {
        if (!(gapIndex in prev)) return prev;
        const next = { ...prev };
        delete next[gapIndex];
        return next;
      });
    }, []);

    const refoldAll = useCallback(() => {
      setExpandedGaps({});
      setPinnedNewRange(null);
    }, []);

    // Track active cursor line, report to parent toolbar, and optionally scroll caret into view
    const syncCaretState = useCallback(
      (segLineStart: number, ta: HTMLTextAreaElement, allowScroll = false) => {
        const gCaret = globalCaretFromSegOffset(segLineStart, ta.value, ta.selectionStart);
        caretPosRef.current = gCaret;
        const absLine = gCaret.line;
        if (activeEditLineRef.current !== absLine) {
          activeEditLineRef.current = absLine;
          setActiveEditLine(absLine);
        }
        if (hunks.length > 0 && lastReportedLineRef.current !== absLine) {
          lastReportedLineRef.current = absLine;
          onStatsRef.current?.({
            total: hunks.length,
            activeIndex: Math.min(activeHunkIdxRef.current, hunks.length - 1),
            activeLine: absLine + 1,
          });
        }
        if (!allowScroll || !sideBySide) return;
        const body = bodyRef.current;
        const rightInner = rightInnerRef.current;
        const rightPane = rightPaneRef.current;
        if (!body || !rightInner || !rightPane) return;
        const lineEl = rightInner.querySelector<HTMLElement>(`[data-right-line="${absLine}"]`);
        if (!lineEl) return;
        let top = 0;
        let cur: HTMLElement | null = lineEl;
        while (cur && cur !== rightInner) {
          top += cur.offsetTop;
          cur = cur.offsetParent as HTMLElement | null;
        }
        const viewH = body.clientHeight;
        const curScroll = rightPane.scrollTop;
        const padTop = rowHeight;
        const padBot = rowHeight * 2;
        if (top < curScroll + padTop) {
          scrollPosRef.current = Math.max(
            0,
            scrollPosForTarget(measurementRef.current.knots, "right", top - padTop),
          );
          paintFrame();
        } else if (top + lineEl.offsetHeight > curScroll + viewH - padBot) {
          scrollPosRef.current = Math.min(
            maxScrollPosRef.current,
            scrollPosForTarget(
              measurementRef.current.knots,
              "right",
              top + lineEl.offsetHeight - viewH + padBot,
            ),
          );
          paintFrame();
        }
      },
      [hunks.length, paintFrame, rowHeight, sideBySide],
    );

    // Build replacement text from editing a contiguous slice `[lineStart, lineEnd)` of `modSplit.lines`
    // Never write `nextCaret` here so browser native caret & IME composition are never disrupted
    // during same-segment typing; `editRecoveryRef` only restores focus/caret if a segment split/merge occurred.
    const handleSegmentEdit = useCallback(
      (segId: string, lineStart: number, lineEnd: number, nextSliceText: string, ta: HTMLTextAreaElement) => {
        const prevCaret = caretPosRef.current;
        const normalized = nextSliceText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        const replacement = normalized.split("\n");
        const nextLines = modSplit.lines.slice();
        nextLines.splice(lineStart, lineEnd - lineStart, ...replacement);
        const nextFull = joinTextLines(nextLines, modSplit.eol, modSplit.trailingNewline);
        const postCaret = globalCaretFromSegOffset(lineStart, normalized, ta.selectionStart);
        caretPosRef.current = postCaret;
        if (activeEditLineRef.current !== postCaret.line) {
          activeEditLineRef.current = postCaret.line;
          setActiveEditLine(postCaret.line);
        }
        editRecoveryRef.current = {
          segId,
          prevLineStart: lineStart,
          prevLineEnd: lineEnd,
          line: postCaret.line,
          col: postCaret.col,
        };
        commitModified(nextFull, {
          coalesce: true,
          prevLine: prevCaret?.line ?? postCaret.line,
          prevCol: prevCaret?.col ?? postCaret.col,
          pinLine: postCaret.line,
        });
      },
      [commitModified, modSplit.eol, modSplit.lines, modSplit.trailingNewline],
    );

    // Handle Enter auto-indent / Tab / Shift+Tab / Arrow cross-segment / Undo / Redo / Save
    const handleTextareaKeyDown = useCallback(
      (
        e: ReactKeyboardEvent<HTMLTextAreaElement>,
        segId: string,
        lineStart: number,
        lineEnd: number,
      ) => {
        if (isImeComposing(e) || isComposingRef.current) return;
        const mod = e.ctrlKey || e.metaKey;

        if (mod && e.key.toLowerCase() === "s") {
          e.preventDefault();
          onSaveRef.current?.();
          return;
        }
        if (mod && e.key.toLowerCase() === "z" && !e.shiftKey) {
          e.preventDefault();
          handleUndo();
          return;
        }
        if ((mod && e.key.toLowerCase() === "z" && e.shiftKey) || (mod && e.key.toLowerCase() === "y")) {
          e.preventDefault();
          handleRedo();
          return;
        }
        if (
          sideBySide &&
          !mod &&
          !e.altKey &&
          !e.shiftKey &&
          (e.key === "ArrowUp" || e.key === "ArrowDown")
        ) {
          const ta = e.currentTarget;
          if (ta.selectionStart === ta.selectionEnd) {
            const gCaret = globalCaretFromSegOffset(lineStart, ta.value, ta.selectionStart);
            const segIdx = layout.rightSegments.findIndex((s) => s.id === segId);
            if (e.key === "ArrowUp" && gCaret.line === lineStart && segIdx > 0) {
              const prevSeg = layout.rightSegments[segIdx - 1];
              const prevTa = textareaRefs.current.get(prevSeg.id);
              if (prevTa) {
                e.preventDefault();
                const targetLine = Math.max(prevSeg.lineStart, prevSeg.lineEnd - 1);
                const off = segOffsetFromGlobalCaret(prevSeg, modSplit.lines, targetLine, gCaret.col);
                prevTa.focus({ preventScroll: true });
                prevTa.setSelectionRange(off, off);
                syncCaretState(prevSeg.lineStart, prevTa, true);
              }
              return;
            }
            if (
              e.key === "ArrowDown" &&
              gCaret.line >= lineEnd - 1 &&
              segIdx >= 0 &&
              segIdx + 1 < layout.rightSegments.length
            ) {
              const nextSeg = layout.rightSegments[segIdx + 1];
              const nextTa = textareaRefs.current.get(nextSeg.id);
              if (nextTa) {
                e.preventDefault();
                const off = segOffsetFromGlobalCaret(nextSeg, modSplit.lines, nextSeg.lineStart, gCaret.col);
                nextTa.focus({ preventScroll: true });
                nextTa.setSelectionRange(off, off);
                syncCaretState(nextSeg.lineStart, nextTa, true);
              }
              return;
            }
          }
        }
        if (e.key === "Enter" && !mod && !e.altKey) {
          e.preventDefault();
          const ta = e.currentTarget;
          const start = ta.selectionStart;
          const end = ta.selectionEnd;
          const prevCaret = globalCaretFromSegOffset(lineStart, ta.value, start);
          const { nextValue, nextCaret } = computeSmartEnterIndent(ta.value, start, end, "  ");
          const normalized = nextValue.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
          const postCaret = globalCaretFromSegOffset(lineStart, normalized, nextCaret);
          const nextLines = modSplit.lines.slice();
          nextLines.splice(lineStart, lineEnd - lineStart, ...normalized.split("\n"));
          commitModified(joinTextLines(nextLines, modSplit.eol, modSplit.trailingNewline), {
            prevLine: prevCaret.line,
            prevCol: prevCaret.col,
            nextCaret: { line: postCaret.line, col: postCaret.col, focus: true },
            pinLine: postCaret.line,
          });
          requestAnimationFrame(() => {
            const targetSeg = findSegmentForLine(layout.rightSegments, postCaret.line);
            const targetTa = (targetSeg ? textareaRefs.current.get(targetSeg.id) : undefined) ?? ta;
            syncCaretState(targetSeg?.lineStart ?? lineStart, targetTa, true);
          });
          return;
        }
        if (e.key === "Tab") {
          e.preventDefault();
          const ta = e.currentTarget;
          const val = ta.value;
          const start = ta.selectionStart;
          const end = ta.selectionEnd;
          const prevCaret = globalCaretFromSegOffset(lineStart, val, start);
          const indentUnit = "  ";
          if (!e.shiftKey && start === end) {
            const nextVal = val.slice(0, start) + indentUnit + val.slice(end);
            const nextPos = start + indentUnit.length;
            const normalized = nextVal.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
            const postCaret = globalCaretFromSegOffset(lineStart, normalized, nextPos);
            const nextLines = modSplit.lines.slice();
            nextLines.splice(lineStart, lineEnd - lineStart, ...normalized.split("\n"));
            commitModified(joinTextLines(nextLines, modSplit.eol, modSplit.trailingNewline), {
              prevLine: prevCaret.line,
              prevCol: prevCaret.col,
              nextCaret: { line: postCaret.line, col: postCaret.col, focus: true },
              pinLine: postCaret.line,
            });
            return;
          }
          // Multi-line indent / outdent
          const blockStart = val.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
          const nextNl = val.indexOf("\n", end > start && val[end - 1] === "\n" ? end - 1 : end);
          const blockEnd = nextNl === -1 ? val.length : nextNl;
          const blockLines = val.slice(blockStart, blockEnd).split("\n");
          let startDelta = 0;
          let totalDelta = 0;
          const updated = blockLines.map((ln, idx) => {
            if (!e.shiftKey) {
              if (idx === 0) startDelta = indentUnit.length;
              totalDelta += indentUnit.length;
              return indentUnit + ln;
            }
            const remove = ln.startsWith("\t")
              ? 1
              : ln.startsWith("  ")
                ? 2
                : ln.startsWith(" ")
                  ? 1
                  : 0;
            if (idx === 0) startDelta = -remove;
            totalDelta -= remove;
            return ln.slice(remove);
          });
          const nextVal = val.slice(0, blockStart) + updated.join("\n") + val.slice(blockEnd);
          const nextStart = Math.max(blockStart, start + startDelta);
          const nextEnd = Math.max(blockStart, end + totalDelta);
          const postStart = globalCaretFromSegOffset(lineStart, nextVal, nextStart);
          const postEnd = globalCaretFromSegOffset(lineStart, nextVal, nextEnd);
          const nextLines = modSplit.lines.slice();
          nextLines.splice(lineStart, lineEnd - lineStart, ...nextVal.split("\n"));
          commitModified(joinTextLines(nextLines, modSplit.eol, modSplit.trailingNewline), {
            prevLine: prevCaret.line,
            prevCol: prevCaret.col,
            nextCaret: {
              line: postStart.line,
              col: postStart.col,
              endLine: postEnd.line,
              endCol: postEnd.col,
              focus: true,
            },
            pinLine: postStart.line,
          });
        }
      },
      [
        commitModified,
        handleRedo,
        handleUndo,
        layout.rightSegments,
        modSplit.eol,
        modSplit.lines,
        modSplit.trailingNewline,
        sideBySide,
        syncCaretState,
      ],
    );

    const handleOverviewPointer = useCallback(
      (e: ReactMouseEvent<HTMLDivElement>) => {
        const rail = overviewRailRef.current;
        const body = bodyRef.current;
        if (!rail || !body) return;
        const rect = rail.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
        scrollPosRef.current = Math.max(
          0,
          Math.min(maxScrollPosRef.current, ratio * measurementRef.current.totalPos - body.clientHeight * 0.5),
        );
        paintFrame();
      },
      [paintFrame],
    );

    const dragCleanupRef = useRef<(() => void) | null>(null);
    useEffect(() => {
      return () => {
        dragCleanupRef.current?.();
        dragCleanupRef.current = null;
      };
    }, []);

    const handleOverviewThumbMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
      e.stopPropagation();
      e.preventDefault();
      const rail = overviewRailRef.current;
      const body = bodyRef.current;
      if (!rail || !body) return;
      const startY = e.clientY;
      const startPos = scrollPosRef.current;
      const railH = rail.clientHeight;
      const thumbH = overviewThumbRef.current?.offsetHeight ?? 24;
      const travel = Math.max(1, railH - thumbH);
      const onMove = (ev: MouseEvent) => {
        const delta = ev.clientY - startY;
        const nextPos = startPos + (delta / travel) * maxScrollPosRef.current;
        scrollPosRef.current = Math.max(0, Math.min(maxScrollPosRef.current, nextPos));
        paintFrame();
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        if (dragCleanupRef.current === onUp) dragCleanupRef.current = null;
      };
      dragCleanupRef.current?.();
      dragCleanupRef.current = onUp;
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    };

    const handleHScrollThumbMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
      e.stopPropagation();
      e.preventDefault();
      const track = hScrollTrackRef.current;
      const thumb = hScrollThumbRef.current;
      if (!track || !thumb) return;
      const startX = e.clientX;
      const startLeft = scrollLeftRef.current;
      const travel = Math.max(1, track.clientWidth - thumb.offsetWidth);
      const onMove = (ev: MouseEvent) => {
        const delta = ev.clientX - startX;
        scrollLeftRef.current = Math.max(
          0,
          Math.min(maxScrollLeftRef.current, startLeft + (delta / travel) * maxScrollLeftRef.current),
        );
        paintFrame();
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        if (dragCleanupRef.current === onUp) dragCleanupRef.current = null;
      };
      dragCleanupRef.current?.();
      dragCleanupRef.current = onUp;
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    };

    const handleLineDoubleClick = (e: ReactMouseEvent, line1Based: number, isGutter: boolean) => {
      if (!onDoubleClickRef.current) return;
      if (readOnly || isGutter || e.ctrlKey || e.metaKey) {
        onDoubleClickRef.current(Math.max(1, line1Based));
      }
    };

    const renderFoldBar = (
      side: "left" | "right" | "unified",
      gapIndex: number,
      hiddenCount: number,
      canExpandTop: boolean,
      canExpandBottom: boolean,
      foldKey: string,
    ) => (
      <div
        key={foldKey}
        data-fold-gap={gapIndex}
        data-fold-key={foldKey}
        className="flex items-center justify-between gap-2 px-3 select-none border-y shrink-0"
        style={{
          height: FOLD_BAR_HEIGHT,
          backgroundColor: "var(--bg-inset)",
          borderColor: "var(--border-subtle)",
          color: "var(--text-muted)",
          fontFamily: "var(--font-sans)",
          fontSize: 11.5,
        }}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <button
            type="button"
            onClick={() => expandGap(gapIndex, "all")}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer transition-colors"
            title={tr("展开全部未改动行", "Show all unchanged lines")}
          >
            <UnfoldVertical className="w-3 h-3 shrink-0" />
            <span className="truncate tabular-nums">
              {tr(`已隐藏 ${hiddenCount} 行未改动`, `${hiddenCount} unchanged lines hidden`)}
            </span>
          </button>
        </div>
        {side !== "left" && (
          <div className="flex items-center gap-1 shrink-0">
            {canExpandTop && (
              <button
                type="button"
                onClick={() => expandGap(gapIndex, "top")}
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer transition-colors"
                title={tr(`向上展开 ${REVEAL_STEP} 行`, `Show ${REVEAL_STEP} more lines above`)}
              >
                <ChevronsUp className="w-3 h-3" />
                <span>{REVEAL_STEP}</span>
              </button>
            )}
            {canExpandBottom && (
              <button
                type="button"
                onClick={() => expandGap(gapIndex, "bottom")}
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer transition-colors"
                title={tr(`向下展开 ${REVEAL_STEP} 行`, `Show ${REVEAL_STEP} more lines below`)}
              >
                <ChevronsDown className="w-3 h-3" />
                <span>{REVEAL_STEP}</span>
              </button>
            )}
          </div>
        )}
      </div>
    );

    // Pure insertion/deletion seam lookup by boundary line
    const leftSeams = useMemo(() => {
      const map = new Map<number, DiffHunkKind[]>();
      for (const h of hunks) {
        if (h.oldStart === h.oldEnd) {
          const arr = map.get(h.oldStart) ?? [];
          arr.push(h.kind);
          map.set(h.oldStart, arr);
        }
      }
      return map;
    }, [hunks]);

    const rightSeams = useMemo(() => {
      const map = new Map<number, DiffHunkKind[]>();
      for (const h of hunks) {
        if (h.newStart === h.newEnd) {
          const arr = map.get(h.newStart) ?? [];
          arr.push(h.kind);
          map.set(h.newStart, arr);
        }
      }
      return map;
    }, [hunks]);

    // Render one contiguous segment on left or right side
    const renderSideSegment = (
      side: "left" | "right",
      seg: ContiguousSegment,
      rows: SideRow[],
    ) => {
      const lines = side === "left" ? origSplit.lines : modSplit.lines;
      const shikiLines = side === "left" ? origShiki : modShiki;
      const wordMap = side === "left" ? wordHighlights.leftByLine : wordHighlights.rightByLine;
      const seamMap = side === "left" ? leftSeams : rightSeams;
      const lineLookup = side === "left" ? gitLineLookup.byOldLine : gitLineLookup.byNewLine;
      const findMap = side === "left" ? findMatchesByLine.left : findMatchesByLine.right;
      const isRightEditable = side === "right" && !readOnly;
      const segLen = seg.lineEnd - seg.lineStart;
      const isDirectMount = isRightEditable && segLen <= INLINE_EDIT_SEG_LIMIT;
      const windowEdit =
        isRightEditable && !isDirectMount && activeWindowEdit?.segId === seg.id
          ? activeWindowEdit
          : null;

      const sliceText = isDirectMount ? lines.slice(seg.lineStart, seg.lineEnd).join("\n") : "";
      const windowText = windowEdit ? lines.slice(windowEdit.lineStart, windowEdit.lineEnd).join("\n") : "";

      const segRows = rows.slice(seg.rowStart, seg.rowEnd);
      const gutterWidth = showCheckboxes ? 64 : 46;

      return (
        <div
          key={seg.id}
          data-seg-root={seg.id}
          className="relative flex items-stretch"
          style={{ minWidth: wordWrap ? undefined : "max-content" }}
        >
          {/* Gutter Column (sticky left so horizontal scrolling never loses line numbers!) */}
          <div
            className="shrink-0 select-none border-r sticky left-0 z-10"
            style={{
              width: gutterWidth,
              backgroundColor: "var(--bg-panel)",
              borderColor: "var(--border-subtle)",
            }}
          >
            {segRows.map((row) => {
              if (row.kind !== "line") return null;
              const lineNum = row.line + 1;
              const gitRef = showCheckboxes && row.hunkKind ? lineLookup.get(lineNum) : undefined;
              const checked = gitRef ? selectedLines.has(`${gitRef.hunkIndex}:${gitRef.lineIdx}`) : false;
              const hunkChecked = gitRef ? checkedHunkSet.has(gitRef.hunkIndex) : false;
              const isCursorLine = side === "right" && !readOnly && activeEditLine === row.line;
              const refoldMeta = side === "right" ? openFoldByRightLine.get(row.line) : undefined;
              const tint = row.hunkKind
                ? hunkPalette(row.hunkKind).bg
                : isCursorLine
                  ? "color-mix(in srgb, var(--bg-hover) 55%, transparent)"
                  : undefined;
              const isPulsing = pulseInfo !== null && row.hunkIndex === pulseInfo.hunkIndex;
              const edgeColor = row.hunkKind
                ? row.hunkIndex === activeHunkIndex
                  ? "var(--accent-primary)"
                  : hunkPalette(row.hunkKind).edge
                : undefined;
              const shadows: string[] = [];
              if (row.hunkKind) {
                shadows.push(
                  row.hunkIndex === activeHunkIndex
                    ? "inset 3px 0 0 var(--accent-primary)"
                    : `inset 2px 0 0 ${hunkPalette(row.hunkKind).edge}`,
                );
                if (row.isHunkFirst && edgeColor) shadows.push(`inset 0 1px 0 ${edgeColor}`);
                if (row.isHunkLast && edgeColor) shadows.push(`inset 0 -1px 0 ${edgeColor}`);
              }
              return (
                <div
                  key={`${side}-g-${row.line}`}
                  data-gutter-line={row.line}
                  onDoubleClick={(e) =>
                    handleLineDoubleClick(
                      e,
                      side === "left" ? mapOrigToModLine(hunks, lineNum) : lineNum,
                      true,
                    )
                  }
                  className={`group/line flex items-center justify-end pr-2 tabular-nums ${isPulsing ? "rw-diff-pulse-overlay" : ""}`}
                  style={{
                    height: wordWrap ? undefined : rowHeight,
                    minHeight: rowHeight,
                    lineHeight: `${rowHeight}px`,
                    fontFamily,
                    fontSize: Math.max(10.5, fontSize - 1.5),
                    color: isCursorLine
                      ? "var(--text-primary)"
                      : row.hunkKind
                        ? "var(--text-secondary)"
                        : "var(--text-muted)",
                    fontWeight: isCursorLine ? 600 : undefined,
                    backgroundColor: tint,
                    boxShadow: shadows.length > 0 ? shadows.join(", ") : undefined,
                  }}
                >
                  {refoldMeta && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        refoldGap(refoldMeta.gapIndex);
                      }}
                      className="mr-auto ml-0.5 p-0.5 rounded-[3px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] cursor-pointer transition-colors"
                      title={tr(`重新折叠此段 (${refoldMeta.hiddenCount} 行)`, `Collapse unchanged (${refoldMeta.hiddenCount} lines)`)}
                      aria-label={tr("重新折叠此段", "Collapse unchanged region")}
                    >
                      <FoldVertical className="w-2.5 h-2.5" />
                    </button>
                  )}
                  {showCheckboxes && (
                    <span className="w-[18px] shrink-0 flex items-center justify-center mr-0.5">
                      {gitRef && (
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={checked}
                          disabled={busyAction || actionsDisabled}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleLineCheckbox(gitRef, e.shiftKey);
                          }}
                          className={`w-[12px] h-[12px] rounded-[3px] border inline-flex items-center justify-center transition-colors disabled:opacity-30 disabled:cursor-not-allowed ${
                            checked
                              ? "border-[var(--accent-primary)] bg-[var(--accent-primary)] text-[var(--accent-fg)] opacity-100 cursor-pointer"
                              : hunkChecked
                                ? "border-[var(--border-strong)] bg-transparent hover:border-[var(--accent-primary)] opacity-100 cursor-pointer"
                                : "border-[var(--border-strong)] bg-transparent hover:border-[var(--accent-primary)] opacity-45 group-hover/line:opacity-100 focus:opacity-100 cursor-pointer"
                          }`}
                          title={
                            actionsDisabled
                              ? tr("保存修改后即可按行暂存", "Save changes to stage lines")
                              : tr("勾选以按行暂存（Shift 连选同块）", "Select line to stage (Shift-click range)")
                          }
                        >
                          {checked && <Check className="w-[9px] h-[9px]" strokeWidth={3} />}
                        </button>
                      )}
                    </span>
                  )}
                  <span className="cursor-pointer" title={tr("双击定位到源文件此行", "Double-click to open source line")}>
                    {lineNum}
                  </span>
                </div>
              );
            })}
          </div>

          {/* Code Column + Transparent Aligned Editable Textarea Overlay */}
          <div
            className="relative flex-1 min-w-0"
            style={{
              ...(isRightEditable ? editableCodeStyle : codeStyle),
              width: wordWrap ? undefined : "100%",
            }}
          >
            {/* Syntax & Semantic Diff Backdrop */}
            <div
              className={isRightEditable && isDirectMount ? "pointer-events-none select-none" : "selectable"}
              aria-hidden={isDirectMount ? "true" : undefined}
            >
              {segRows.map((row) => {
                if (row.kind !== "line") return null;
                const lineText = lines[row.line] ?? "";
                const isCursorLine = side === "right" && !readOnly && activeEditLine === row.line;
                const tint = row.hunkKind
                  ? hunkPalette(row.hunkKind).bg
                  : isCursorLine
                    ? "color-mix(in srgb, var(--bg-hover) 48%, transparent)"
                    : undefined;
                const edgeColor = row.hunkKind
                  ? row.hunkIndex === activeHunkIndex
                    ? "var(--accent-primary)"
                    : hunkPalette(row.hunkKind).edge
                  : undefined;
                const lineShadows: string[] = [];
                if (row.hunkKind && edgeColor) {
                  if (row.isHunkFirst) lineShadows.push(`inset 0 1px 0 ${edgeColor}`);
                  if (row.isHunkLast) lineShadows.push(`inset 0 -1px 0 ${edgeColor}`);
                }
                const isPulsing = pulseInfo !== null && row.hunkIndex === pulseInfo.hunkIndex;
                const showCompactSeams = !alignedMode || oneSideEmpty;
                const seamsBefore = showCompactSeams ? seamMap.get(row.line) : undefined;
                const seamsAfter =
                  showCompactSeams && row.line === lines.length - 1
                    ? seamMap.get(lines.length)
                    : undefined;
                return (
                  <div
                    key={`${side}-c-${row.line}`}
                    data-code-line={row.line}
                    data-left-line={side === "left" ? row.line : undefined}
                    data-right-line={side === "right" ? row.line : undefined}
                    onClick={
                      isRightEditable && !isDirectMount
                        ? () => {
                            const start = Math.max(seg.lineStart, row.line - WINDOW_EDIT_RADIUS);
                            const end = Math.min(seg.lineEnd, row.line + WINDOW_EDIT_RADIUS);
                            setActiveWindowEdit({
                              segId: seg.id,
                              lineStart: start,
                              lineEnd: end,
                              focusLine: row.line,
                            });
                            requestAnimationFrame(() => {
                              const ta = textareaRefs.current.get(seg.id);
                              if (ta) {
                                const text = lines.slice(start, end).join("\n");
                                const offset = offsetAtLine(text, row.line - start);
                                ta.focus();
                                ta.setSelectionRange(offset, offset);
                              }
                            });
                          }
                        : undefined
                    }
                    onDoubleClick={(e) => {
                      const lineNum = row.line + 1;
                      handleLineDoubleClick(
                        e,
                        side === "left" ? mapOrigToModLine(hunks, lineNum) : lineNum,
                        false,
                      );
                    }}
                    className={`relative px-[10px] ${wordWrap ? "whitespace-pre-wrap break-words" : "whitespace-pre"} ${
                      isPulsing ? "rw-diff-pulse-overlay" : ""
                    }`}
                    style={{
                      minHeight: rowHeight,
                      overflowWrap: wordWrap ? "anywhere" : "normal",
                      backgroundColor: tint,
                      boxShadow: lineShadows.length > 0 ? lineShadows.join(", ") : undefined,
                    }}
                  >
                    {seamsBefore && (
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute left-0 right-0 top-0 h-[1px] z-[2]"
                        style={{ backgroundColor: hunkPalette(seamsBefore[0]).edge }}
                      />
                    )}
                    {renderCodeLine(
                      lineText,
                      shikiLines?.[row.line],
                      filePath,
                      wordMap.get(row.line),
                      row.hunkKind,
                      findMap.get(row.line),
                    )}
                    {seamsAfter && (
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute left-0 right-0 bottom-0 h-[1px] z-[2]"
                        style={{ backgroundColor: hunkPalette(seamsAfter[0]).edge }}
                      />
                    )}
                  </div>
                );
              })}
            </div>

            {/* Direct Editable Native Textarea (for segments <= 1200 lines) */}
            {isDirectMount && (
              <textarea
                ref={(node) => {
                  if (node) textareaRefs.current.set(seg.id, node);
                  else textareaRefs.current.delete(seg.id);
                }}
                value={sliceText}
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                autoCorrect="off"
                onFocus={(e) => {
                  lastFocusedSegRef.current = seg.id;
                  syncCaretState(seg.lineStart, e.currentTarget, false);
                }}
                onBlur={() => {
                  onBlurRef.current?.();
                }}
                onScroll={(e) => {
                  if (e.currentTarget.scrollTop !== 0) e.currentTarget.scrollTop = 0;
                  if (e.currentTarget.scrollLeft !== 0) e.currentTarget.scrollLeft = 0;
                }}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={(e) => {
                  isComposingRef.current = false;
                  syncCaretState(seg.lineStart, e.currentTarget, false);
                }}
                onClick={(e) => syncCaretState(seg.lineStart, e.currentTarget, false)}
                onKeyUp={(e) => syncCaretState(seg.lineStart, e.currentTarget, true)}
                onSelect={(e) => syncCaretState(seg.lineStart, e.currentTarget, false)}
                onChange={(e) =>
                  handleSegmentEdit(seg.id, seg.lineStart, seg.lineEnd, e.target.value, e.currentTarget)
                }
                onKeyDown={(e) => handleTextareaKeyDown(e, seg.id, seg.lineStart, seg.lineEnd)}
                onDoubleClick={(e) => {
                  if (e.ctrlKey || e.metaKey) {
                    const localLine = lineNumberAtOffset(e.currentTarget.value, e.currentTarget.selectionStart);
                    onDoubleClickRef.current?.(seg.lineStart + localLine + 1);
                  }
                }}
                aria-label={tr(`编辑 ${filePath}`, `Edit ${filePath}`)}
                className={`rw-diff-textarea absolute inset-0 w-full h-full px-[10px] py-0 m-0 ${
                  wordWrap ? "whitespace-pre-wrap break-words" : "whitespace-pre"
                }`}
                style={{
                  ...editableCodeStyle,
                  overflowWrap: wordWrap ? "anywhere" : "normal",
                }}
              />
            )}

            {/* Focused Window Editable Textarea for huge full-file segments (> 1200 lines) */}
            {windowEdit && (
              <textarea
                ref={(node) => {
                  if (node) textareaRefs.current.set(seg.id, node);
                  else textareaRefs.current.delete(seg.id);
                }}
                value={windowText}
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                autoCorrect="off"
                onFocus={(e) => {
                  lastFocusedSegRef.current = seg.id;
                  syncCaretState(windowEdit.lineStart, e.currentTarget, false);
                }}
                onBlur={() => {
                  onBlurRef.current?.();
                  setActiveWindowEdit(null);
                }}
                onScroll={(e) => {
                  if (e.currentTarget.scrollTop !== 0) e.currentTarget.scrollTop = 0;
                  if (e.currentTarget.scrollLeft !== 0) e.currentTarget.scrollLeft = 0;
                }}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={(e) => {
                  isComposingRef.current = false;
                  syncCaretState(windowEdit.lineStart, e.currentTarget, false);
                }}
                onKeyUp={(e) => syncCaretState(windowEdit.lineStart, e.currentTarget, true)}
                onChange={(e) => {
                  const ta = e.currentTarget;
                  const normalized = ta.value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
                  const rep = normalized.split("\n");
                  const newEnd = windowEdit.lineStart + rep.length;
                  setActiveWindowEdit((prev) =>
                    prev && prev.segId === seg.id ? { ...prev, lineEnd: newEnd } : prev,
                  );
                  handleSegmentEdit(seg.id, windowEdit.lineStart, windowEdit.lineEnd, ta.value, ta);
                }}
                onKeyDown={(e) =>
                  handleTextareaKeyDown(e, seg.id, windowEdit.lineStart, windowEdit.lineEnd)
                }
                aria-label={tr(`编辑 ${filePath}`, `Edit ${filePath}`)}
                className={`rw-diff-textarea absolute left-0 right-0 px-[10px] py-0 m-0 ${
                  wordWrap ? "whitespace-pre-wrap break-words" : "whitespace-pre"
                }`}
                style={{
                  ...editableCodeStyle,
                  top: (windowEdit.lineStart - seg.lineStart) * rowHeight,
                  height: Math.max(rowHeight, (windowEdit.lineEnd - windowEdit.lineStart) * rowHeight),
                  overflowWrap: wordWrap ? "anywhere" : "normal",
                }}
              />
            )}
          </div>
        </div>
      );
    };

    const renderPaneRows = (side: "left" | "right", rows: SideRow[], segs: ContiguousSegment[]) => {
      if (rows.length === 0) {
        if (side === "right" && !readOnly) {
          return (
            <div className="relative flex items-stretch min-h-[240px]">
              <div
                className="shrink-0 w-[46px] pr-2 text-right select-none border-r tabular-nums text-[var(--text-muted)]"
                style={{
                  borderColor: "var(--border-subtle)",
                  backgroundColor: "var(--bg-panel)",
                  fontFamily,
                  fontSize: Math.max(10.5, fontSize - 1.5),
                  lineHeight: `${rowHeight}px`,
                }}
              >
                1
              </div>
              <textarea
                value={localModified}
                spellCheck={false}
                placeholder={tr("开始输入代码...", "Start typing...")}
                onBlur={() => onBlurRef.current?.()}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  isComposingRef.current = false;
                }}
                onChange={(e) => {
                  const prevCaret = caretPosRef.current;
                  const postCaret = globalCaretFromSegOffset(0, e.target.value, e.currentTarget.selectionStart);
                  caretPosRef.current = postCaret;
                  commitModified(e.target.value, {
                    coalesce: true,
                    prevLine: prevCaret?.line ?? 0,
                    prevCol: prevCaret?.col ?? 0,
                  });
                }}
                className="flex-1 min-w-0 min-h-[240px] px-[10px] py-0 bg-transparent border-0 outline-none resize-none text-[var(--text-primary)]"
                style={codeStyle}
              />
            </div>
          );
        }
        const isPureEmptyHunk =
          hunks.length === 1 &&
          ((side === "left" && hunks[0].oldStart === hunks[0].oldEnd) ||
            (side === "right" && hunks[0].newStart === hunks[0].newEnd));
        return (
          <div
            className="px-4 py-6 text-caption select-none"
            style={{ color: "var(--text-muted)" }}
          >
            {isPureEmptyHunk
              ? side === "left"
                ? tr("（新增文件，左侧为空）", "(New file — empty on left)")
                : tr("（已删除文件，右侧为空）", "(Deleted file — empty on right)")
              : tr("（空文件）", "(Empty file)")}
          </div>
        );
      }

      const gutterWidth = showCheckboxes ? 64 : 46;
      const nodes: React.ReactNode[] = [];
      let segIdx = 0;
      let i = 0;
      while (i < rows.length) {
        const row = rows[i];
        if (row.kind === "fold") {
          nodes.push(
            renderFoldBar(
              side,
              row.gapIndex,
              row.hiddenCount,
              row.canExpandTop,
              row.canExpandBottom,
              row.foldId,
            ),
          );
          i += 1;
        } else if (row.kind === "spacer") {
          const pal = hunkPalette(row.hunkKind);
          const hunk = hunks[row.hunkIndex];
          const isPureSeam = hunk
            ? side === "left"
              ? hunk.oldStart === hunk.oldEnd
              : hunk.newStart === hunk.newEnd
            : false;
          const bottomEdge = `color-mix(in srgb, ${pal.edge} 45%, transparent)`;
          const topEdge = isPureSeam ? pal.edge : "transparent";
          const spacerBg = `color-mix(in srgb, ${pal.bg} 28%, transparent)`;
          const gutterWash = `color-mix(in srgb, ${pal.bg} 32%, transparent)`;
          nodes.push(
            <div
              key={`${side}-sp-${row.hunkIndex}`}
              data-hunk-spacer={`${side}-${row.hunkIndex}`}
              onClick={
                side === "right" && !readOnly
                  ? () => {
                      const prevSeg = segIdx > 0 ? segs[segIdx - 1] : undefined;
                      const nextSeg = segs[segIdx];
                      const target =
                        (nextSeg ? textareaRefs.current.get(nextSeg.id) : undefined) ??
                        (prevSeg ? textareaRefs.current.get(prevSeg.id) : undefined) ??
                        textareaRefs.current.values().next().value;
                      target?.focus();
                    }
                  : undefined
              }
              className={`flex items-stretch select-none overflow-hidden ${
                side === "right" && !readOnly ? "cursor-text" : ""
              }`}
              style={{ height: row.rowCount * rowHeight }}
            >
              <div
                className="shrink-0 sticky left-0 z-10 border-r"
                style={{
                  width: gutterWidth,
                  backgroundColor: "var(--bg-panel)",
                  borderColor: "var(--border-subtle)",
                }}
              >
                <div
                  className="w-full h-full"
                  style={{
                    backgroundColor: gutterWash,
                    boxShadow: `inset 0 1px 0 ${topEdge}, inset 0 -1px 0 color-mix(in srgb, ${pal.edge} 40%, transparent)`,
                  }}
                />
              </div>
              <div
                className="flex-1 min-w-0"
                style={{
                  backgroundColor: spacerBg,
                  boxShadow: `inset 0 1px 0 ${topEdge}, inset 0 -1px 0 ${bottomEdge}`,
                }}
              />
            </div>,
          );
          i += 1;
        } else {
          const seg = segs[segIdx++];
          if (seg && seg.rowStart === i) {
            nodes.push(renderSideSegment(side, seg, rows));
            i = seg.rowEnd;
          } else {
            i += 1;
          }
        }
      }
      return nodes;
    };

    // Unified single-column rendering
    const renderUnifiedView = () => {
      const uRows: UnifiedRow[] = layout.unifiedRows;
      if (uRows.length === 0) {
        return (
          <div className="p-6 text-center text-caption text-[var(--text-muted)]">
            {tr("（无差异内容）", "(No diff content)")}
          </div>
        );
      }

      // Compute contiguous new-file line run for inline unified editing
      const nodes: React.ReactNode[] = [];
      let i = 0;
      while (i < uRows.length) {
        const r = uRows[i];
        if (r.kind === "fold") {
          nodes.push(
            renderFoldBar(
              "unified",
              r.gapIndex,
              r.hiddenCount,
              r.canExpandTop,
              r.canExpandBottom,
              `u-${r.gapIndex}-${r.newStart}`,
            ),
          );
          i += 1;
          continue;
        }

        const isHunkStart = r.isHunkStart && r.hunkIndex !== null;
        if (isHunkStart && showAnyHunkBtn && r.hunkIndex !== null) {
          const hIdx = r.hunkIndex;
          const gitIdx = matchedGitHunkByIdx.get(hIdx);
          const pal = r.hunkKind ? hunkPalette(r.hunkKind) : hunkPalette("modified");
          nodes.push(
            <div
              key={`uh-${hIdx}`}
              data-unified-hunk={hIdx}
              className="flex items-center gap-1.5 px-2.5 h-[22px] border-y text-micro select-none"
              style={{
                backgroundColor: pal.bg,
                borderColor: pal.edge,
                color: "var(--text-secondary)",
              }}
            >
              {hasApplyArrows && (
                <button
                  type="button"
                  onClick={() => handleApplyHunk(hIdx)}
                  className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-[3px] hover:bg-[var(--bg-elevated)] cursor-pointer font-medium"
                  style={{ color: "var(--accent-primary)" }}
                  title={tr("用左侧内容替换右侧 (Ctrl+Z 可撤销)", "Apply left change to right (Ctrl+Z to undo)")}
                >
                  <ChevronsRight className="w-3 h-3" />
                  <span>{tr("还原此块", "Apply left")}</span>
                </button>
              )}
              {hasStageBtn && gitIdx !== undefined && (
                <button
                  type="button"
                  disabled={busyAction || actionsDisabled}
                  onClick={() => void handleStageHunk(hIdx)}
                  className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-[3px] hover:bg-[var(--bg-elevated)] cursor-pointer font-medium disabled:opacity-35 disabled:cursor-not-allowed"
                  style={{ color: "var(--status-ok)" }}
                  title={actionsDisabled ? tr("保存修改后即可暂存此块", "Save changes to stage hunk") : undefined}
                >
                  <Check className="w-3 h-3" />
                  <span>{tr("暂存此块", "Stage hunk")}</span>
                </button>
              )}
              {hasUnstageArrows && gitIdx !== undefined && (
                <button
                  type="button"
                  disabled={busyAction || actionsDisabled}
                  onClick={() => void handleStageHunk(hIdx)}
                  className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-[3px] hover:bg-[var(--bg-elevated)] cursor-pointer font-medium disabled:opacity-35 disabled:cursor-not-allowed"
                  style={{ color: "var(--status-warn)" }}
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>{tr("移出此块", "Unstage hunk")}</span>
                </button>
              )}
            </div>,
          );
        }

        // Inline editable block in unified view when user clicks a non-deleted run
        if (
          !readOnly &&
          unifiedEditRange &&
          r.newLine !== null &&
          r.newLine === unifiedEditRange.lineStart
        ) {
          const endLine = Math.min(modSplit.lines.length, unifiedEditRange.lineEnd);
          const editVal = modSplit.lines.slice(unifiedEditRange.lineStart, endLine).join("\n");
          const editId = `u-edit-${unifiedEditRange.lineStart}`;
          let skip = i;
          while (
            skip < uRows.length &&
            uRows[skip].kind === "line" &&
            (uRows[skip] as Extract<UnifiedRow, { kind: "line" }>).newLine !== null &&
            ((uRows[skip] as Extract<UnifiedRow, { kind: "line" }>).newLine ?? -1) < endLine
          ) {
            skip += 1;
          }
          nodes.push(
            <div key={editId} className="relative flex border-y" style={{ borderColor: "var(--accent-primary)", backgroundColor: "var(--bg-panel)" }}>
              <div
                className="shrink-0 w-[92px] px-2 py-0.5 text-right text-micro select-none border-r flex flex-col justify-between"
                style={{ borderColor: "var(--border-subtle)", color: "var(--accent-primary)" }}
              >
                <span>{tr("编辑中", "Editing")}</span>
                <span>L{unifiedEditRange.lineStart + 1}–{endLine}</span>
              </div>
              <div className="relative flex-1 min-w-0" style={codeStyle}>
                <textarea
                  ref={(node) => {
                    if (node) textareaRefs.current.set(editId, node);
                    else textareaRefs.current.delete(editId);
                  }}
                  autoFocus
                  value={editVal}
                  spellCheck={false}
                  onBlur={() => {
                    onBlurRef.current?.();
                    setUnifiedEditRange(null);
                  }}
                  onChange={(e) => {
                    const ta = e.currentTarget;
                    const normalized = ta.value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
                    const rep = normalized.split("\n");
                    setUnifiedEditRange((prev) =>
                      prev ? { ...prev, lineEnd: prev.lineStart + rep.length } : null,
                    );
                    handleSegmentEdit(editId, unifiedEditRange.lineStart, endLine, ta.value, ta);
                  }}
                  onKeyDown={(e) =>
                    handleTextareaKeyDown(e, editId, unifiedEditRange.lineStart, endLine)
                  }
                  className={`w-full px-[10px] py-0 m-0 outline-none border-0 bg-transparent text-[var(--text-primary)] ${
                    wordWrap ? "whitespace-pre-wrap" : "whitespace-pre"
                  }`}
                  style={{
                    ...codeStyle,
                    minHeight: Math.max(rowHeight, (endLine - unifiedEditRange.lineStart) * rowHeight),
                    height: Math.max(rowHeight, editVal.split("\n").length * rowHeight),
                    resize: "none",
                  }}
                />
              </div>
            </div>,
          );
          i = Math.max(i + 1, skip);
          continue;
        }

        const isAdd = r.side === "add";
        const isDel = r.side === "del";
        const lineBg = isAdd
          ? r.hunkKind === "modified"
            ? "var(--diff-mod-bg)"
            : "var(--diff-add-bg)"
          : isDel
            ? r.hunkKind === "modified"
              ? "var(--diff-mod-bg)"
              : "var(--diff-del-bg)"
            : undefined;
        const wordSpans = isAdd
          ? wordHighlights.rightByLine.get(r.newLine ?? -1)
          : isDel
            ? wordHighlights.leftByLine.get(r.oldLine ?? -1)
            : undefined;
        const shikiLine =
          r.newLine !== null
            ? modShiki?.[r.newLine]
            : r.oldLine !== null
              ? origShiki?.[r.oldLine]
              : undefined;
        const findLineMatches =
          r.newLine !== null
            ? findMatchesByLine.right.get(r.newLine)
            : r.oldLine !== null
              ? findMatchesByLine.left.get(r.oldLine)
              : undefined;
        const gitRef = showCheckboxes
          ? isAdd && r.newLine !== null
            ? gitLineLookup.byNewLine.get(r.newLine + 1)
            : isDel && r.oldLine !== null
              ? gitLineLookup.byOldLine.get(r.oldLine + 1)
              : undefined
          : undefined;
        const checked = gitRef ? selectedLines.has(`${gitRef.hunkIndex}:${gitRef.lineIdx}`) : false;
        const isPulsing = pulseInfo !== null && r.hunkIndex === pulseInfo.hunkIndex;

        nodes.push(
          <div
            key={`u-${i}`}
            data-unified-hunk={isHunkStart && !showAnyHunkBtn ? r.hunkIndex : undefined}
            data-u-old={r.oldLine !== null ? r.oldLine : undefined}
            data-u-new={r.newLine !== null ? r.newLine : undefined}
            onClick={
              !readOnly && r.newLine !== null
                ? () => {
                    // Expand editable range to contiguous non-deleted lines around click
                    let start = r.newLine!;
                    let end = r.newLine! + 1;
                    let back = i - 1;
                    while (back >= 0 && start > r.newLine! - 30) {
                      const prev = uRows[back];
                      if (prev.kind !== "line" || prev.newLine === null) break;
                      start = prev.newLine;
                      back -= 1;
                    }
                    let fwd = i + 1;
                    while (fwd < uRows.length && end < r.newLine! + 30) {
                      const nxt = uRows[fwd];
                      if (nxt.kind !== "line" || nxt.newLine === null) break;
                      end = nxt.newLine + 1;
                      fwd += 1;
                    }
                    setUnifiedEditRange({ lineStart: start, lineEnd: end, focusLine: r.newLine! });
                  }
                : undefined
            }
            onDoubleClick={(e) => {
              const target = r.newLine !== null ? r.newLine + 1 : mapOrigToModLine(hunks, (r.oldLine ?? 0) + 1);
              handleLineDoubleClick(e, target, false);
            }}
            className={`flex items-stretch ${isPulsing ? "rw-diff-pulse-overlay" : ""}`}
            style={{
              backgroundColor: lineBg,
              minHeight: rowHeight,
            }}
          >
            <div
              className="shrink-0 flex items-center select-none border-r tabular-nums text-[var(--text-muted)]"
              style={{
                width: showCheckboxes ? 104 : 86,
                borderColor: "var(--border-subtle)",
                fontFamily,
                fontSize: Math.max(10.5, fontSize - 1.5),
                backgroundColor: "var(--bg-panel)",
              }}
            >
              {showCheckboxes && (
                <span className="w-[18px] shrink-0 flex items-center justify-center">
                  {gitRef && (
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={checked}
                      disabled={busyAction || actionsDisabled}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleLineCheckbox(gitRef, e.shiftKey);
                      }}
                      className={`w-[12px] h-[12px] rounded-[3px] border inline-flex items-center justify-center transition-colors disabled:opacity-30 disabled:cursor-not-allowed ${
                        checked
                          ? "border-[var(--accent-primary)] bg-[var(--accent-primary)] text-[var(--accent-fg)] cursor-pointer"
                          : "border-[var(--border-strong)] bg-transparent hover:border-[var(--accent-primary)] cursor-pointer"
                      }`}
                      title={
                        actionsDisabled
                          ? tr("保存修改后即可按行暂存", "Save changes to stage lines")
                          : tr("勾选以按行暂存（Shift 连选同块）", "Select line to stage (Shift-click range)")
                      }
                    >
                      {checked && <Check className="w-[9px] h-[9px]" strokeWidth={3} />}
                    </button>
                  )}
                </span>
              )}
              <span className="w-[38px] pr-1.5 text-right">{r.oldLine !== null ? r.oldLine + 1 : ""}</span>
              <span className="w-[38px] pr-1.5 text-right">{r.newLine !== null ? r.newLine + 1 : ""}</span>
            </div>
            <span
              className="w-[18px] shrink-0 text-center select-none"
              style={{
                lineHeight: `${rowHeight}px`,
                color: isAdd ? "var(--status-ok)" : isDel ? "var(--status-err)" : "transparent",
                fontFamily,
                fontSize,
              }}
            >
              {isAdd ? "+" : isDel ? "−" : " "}
            </span>
            <div
              className={`flex-1 min-w-0 pr-3 selectable ${wordWrap ? "whitespace-pre-wrap break-words" : "whitespace-pre"}`}
              style={{
                ...codeStyle,
                overflowWrap: wordWrap ? "anywhere" : "normal",
              }}
            >
              {renderCodeLine(
                r.text,
                shikiLine,
                filePath,
                wordSpans,
                r.hunkKind,
                findLineMatches,
              )}
            </div>
          </div>,
        );
        i += 1;
      }
      return nodes;
    };

    const showHeader = Boolean(leftTitle || rightTitle);

    return (
      <div
        ref={rootRef}
        tabIndex={-1}
        onKeyDown={handleSurfaceKeyDown}
        className="rw-diff-surface relative flex-1 flex flex-col min-h-0 min-w-0 w-full h-full overflow-hidden outline-none"
      >
        {/* Header Bar */}
        {showHeader && (
          <div
            className="h-[26px] shrink-0 border-b text-caption font-mono-code select-none flex items-center"
            style={{
              backgroundColor: "var(--code-header-bg)",
              borderColor: "var(--code-border)",
              color: "var(--code-muted)",
            }}
          >
            {sideBySide ? (
              <>
                <div
                  className="min-w-0 px-3 truncate border-r flex items-center justify-between gap-2"
                  style={{
                    flexGrow: splitRatio,
                    flexShrink: 1,
                    flexBasis: 0,
                    borderColor: "var(--code-border)",
                  }}
                  title={leftTitle}
                >
                  <span className="truncate">{leftTitle || tr("旧版本", "Before")}</span>
                </div>
                <div
                  className="shrink-0 border-r h-full"
                  style={{ width: centerWidth, borderColor: "var(--code-border)" }}
                />
                <div
                  className="min-w-0 px-3 truncate flex items-center justify-between gap-2"
                  style={{
                    flexGrow: 1 - splitRatio,
                    flexShrink: 1,
                    flexBasis: 0,
                  }}
                  title={rightTitle}
                >
                  <span className="truncate">{rightTitle || tr("新版本", "After")}</span>
                  <div className="flex items-center gap-2 shrink-0 text-micro font-sans">
                    <button
                      type="button"
                      onClick={() => setAlignedMode((v) => !v)}
                      className={`inline-flex items-center gap-1 px-1.5 py-[1px] rounded-[var(--radius-xs)] cursor-pointer transition-colors ${
                        alignedMode
                          ? "bg-[var(--code-hover)] text-[var(--code-text)]"
                          : "text-[var(--code-muted)] hover:text-[var(--code-text)] hover:bg-[var(--code-hover)]"
                      }`}
                      title={
                        alignedMode
                          ? tr("当前已按差异块水平对齐，点击切换为紧凑流式", "Hunks aligned horizontally — click for compact flow")
                          : tr("当前为紧凑流式，点击切换为左右水平对齐", "Compact flow — click to align hunks horizontally")
                      }
                    >
                      <svg
                        width="11"
                        height="11"
                        viewBox="0 0 12 12"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.25"
                        strokeLinecap="round"
                        aria-hidden="true"
                      >
                        <path d="M1.5 3.5h9M1.5 8.5h9" />
                      </svg>
                      <span>{alignedMode ? tr("对齐", "Aligned") : tr("紧凑", "Compact")}</span>
                    </button>
                    {collapseUnchanged && hasAnyExpandedGap && (
                      <button
                        type="button"
                        onClick={refoldAll}
                        className="inline-flex items-center gap-1 px-1.5 py-[1px] rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-colors"
                        title={tr("重新折叠所有已展开的未改动行", "Collapse all expanded unchanged regions")}
                      >
                        <FoldVertical className="w-2.5 h-2.5" />
                        <span>{tr("恢复折叠", "Refold")}</span>
                      </button>
                    )}
                    {(lineStats.adds > 0 || lineStats.dels > 0) && (
                      <span className="font-mono-code tabular-nums flex items-center gap-1">
                        <span className="text-[var(--status-ok)]">+{lineStats.adds}</span>
                        <span className="text-[var(--status-err)]">−{lineStats.dels}</span>
                      </span>
                    )}
                    <span
                      className="px-1.5 py-[1px] rounded-[var(--radius-xs)]"
                      style={{
                        backgroundColor: readOnly ? "var(--bg-inset)" : "var(--accent-primary-soft)",
                        color: readOnly ? "var(--text-muted)" : "var(--accent-primary)",
                      }}
                    >
                      {readOnly ? tr("只读", "Read-only") : tr("可直接编辑", "Editable")}
                    </span>
                  </div>
                </div>
                <div className="shrink-0" style={{ width: OVERVIEW_WIDTH }} />
              </>
            ) : (
              <div className="flex-1 min-w-0 px-3 truncate flex items-center justify-between gap-2">
                <span className="truncate">
                  {leftTitle || tr("旧版本", "Before")} → {rightTitle || tr("新版本", "After")}
                </span>
                <span className="text-micro font-sans shrink-0 text-[var(--text-muted)]">
                  {readOnly ? tr("只读", "Read-only") : tr("点击任意代码行编辑", "Click any line to edit")}
                </span>
              </div>
            )}
          </div>
        )}

        {/* Inline Find Bar (Ctrl+F) */}
        {findOpen && (
          <div
            className="rw-popover absolute top-[32px] right-[22px] z-30 flex items-center gap-1 px-2 py-1 rounded-[var(--radius-md)] border"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-default)",
              boxShadow: "var(--shadow-popover)",
            }}
          >
            <Search className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
            <input
              ref={findInputRef}
              type="text"
              value={findQuery}
              onChange={(e) => {
                setFindQuery(e.target.value);
                setFindIndex(0);
              }}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  scrollToFindMatch(e.shiftKey ? findIndex - 1 : findIndex + 1);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setFindOpen(false);
                }
              }}
              placeholder={tr("查找...", "Find...")}
              className="w-[150px] bg-transparent outline-none text-footnote text-[var(--text-primary)]"
            />
            <span className="text-micro font-mono-code tabular-nums text-[var(--text-muted)] min-w-[36px] text-right">
              {findMatches.length > 0 ? `${(findIndex % findMatches.length) + 1}/${findMatches.length}` : "0/0"}
            </span>
            <button
              type="button"
              disabled={!activeFindMatch}
              onClick={() => scrollToFindMatch(findIndex - 1)}
              className="p-0.5 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] disabled:opacity-35 cursor-pointer"
              title={tr("上一处 (Shift+Enter)", "Previous match (Shift+Enter)")}
            >
              <ChevronUp className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={!activeFindMatch}
              onClick={() => scrollToFindMatch(findIndex + 1)}
              className="p-0.5 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] disabled:opacity-35 cursor-pointer"
              title={tr("下一处 (Enter)", "Next match (Enter)")}
            >
              <ChevronDown className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setFindOpen(false)}
              className="p-0.5 rounded hover:bg-[var(--bg-hover)] text-[var(--text-muted)] cursor-pointer"
              title={tr("关闭 (Esc)", "Close (Esc)")}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Floating Per-Line Checkbox Staging Pill */}
        {selectedLines.size > 0 && hunkActions?.onStageSelectedLines && (
          <div
            className="rw-popover absolute top-[34px] right-[24px] z-30 flex items-center gap-1.5 px-2 py-1 rounded-[var(--radius-md)] border"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--accent-primary)",
              boxShadow: "var(--shadow-popover)",
            }}
          >
            <button
              type="button"
              disabled={busyAction}
              onClick={() => void handleStageSelectedLines()}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-xs)] text-caption font-semibold cursor-pointer disabled:opacity-50"
              style={{
                backgroundColor: "var(--accent-primary)",
                color: "var(--accent-fg)",
              }}
            >
              <Check className="w-3 h-3" />
              <span>
                {hunkActions.staged
                  ? tr(`移出选中 ${selectedLines.size} 行`, `Unstage ${selectedLines.size} lines`)
                  : tr(`暂存选中 ${selectedLines.size} 行`, `Stage ${selectedLines.size} lines`)}
              </span>
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectedLines(new Set());
                lastCheckedRef.current = null;
              }}
              className="text-caption px-1.5 py-0.5 rounded hover:bg-[var(--bg-hover)] text-[var(--text-muted)] cursor-pointer"
            >
              {tr("清空", "Clear")}
            </button>
          </div>
        )}

        {/* Main Body */}
        {sideBySide ? (
          <div className="relative flex-1 flex flex-col min-h-0 min-w-0 overflow-hidden">
            <div ref={bodyRef} className="relative flex-1 flex min-h-0 min-w-0 overflow-hidden">
              {/* Left Pane */}
              <div
                ref={leftPaneRef}
                className={`rw-diff-hide-scroll min-w-0 h-full overflow-hidden ${
                  wordWrap ? "" : "overflow-x-auto"
                }`}
                style={{
                  flexGrow: splitRatio,
                  flexShrink: 1,
                  flexBasis: 0,
                }}
                onScroll={
                  wordWrap
                    ? undefined
                    : (e) => {
                        const target = e.currentTarget;
                        if (Math.abs(target.scrollLeft - scrollLeftRef.current) > 1) {
                          scrollLeftRef.current = target.scrollLeft;
                          schedulePaint();
                        }
                      }
                }
              >
                <div ref={leftInnerRef} className={`relative min-h-full pb-8 ${wordWrap ? "" : "min-w-full w-max"}`}>
                  {renderPaneRows("left", layout.leftRows, layout.leftSegments)}
                </div>
              </div>

              {/* 3-Lane Center Connector Strip: [18px Left » rail] | [22px Unobstructed SVG Ribbon] | [18px Right ✓/↩ rail] */}
              <div
                ref={centerStripRef}
                onPointerDown={(e) => {
                  if ((e.target as HTMLElement).closest("button")) return;
                  e.preventDefault();
                  splitDragStartXRef.current = e.clientX;
                  setSplitting(true);
                }}
                onDoubleClick={(e) => {
                  if ((e.target as HTMLElement).closest("button")) return;
                  setSplitRatio(DEFAULT_SPLIT_RATIO);
                }}
                className="relative shrink-0 h-full border-x select-none cursor-col-resize"
                style={{
                  width: centerWidth,
                  backgroundColor: "var(--bg-panel)",
                  borderColor: "var(--border-subtle)",
                }}
                title={tr("拖动调整左右比例，双击恢复平分", "Drag to resize split, double-click to reset")}
              >
                <svg
                  ref={ribbonSvgRef}
                  className="pointer-events-none absolute inset-0 w-full h-full"
                  preserveAspectRatio="none"
                />
                {hasApplyArrows && (
                  <div
                    ref={leftRailBtnsRef}
                    className="pointer-events-none absolute inset-y-0 left-0 overflow-hidden"
                    style={{ width: leftRailW }}
                  >
                    {hunks.map((h, arrIdx) => (
                      <button
                        key={`l-${h.index}`}
                        type="button"
                        data-hunk-left-btn={arrIdx}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleApplyHunk(h.index);
                        }}
                        onMouseEnter={() => {
                          hoveredHunkRef.current = h.index;
                          schedulePaint();
                        }}
                        onMouseLeave={() => {
                          if (hoveredHunkRef.current === h.index) {
                            hoveredHunkRef.current = null;
                            schedulePaint();
                          }
                        }}
                        className="pointer-events-auto absolute left-[1px] top-0 w-[16px] h-[18px] rounded-[3px] items-center justify-center cursor-pointer text-[var(--text-secondary)] opacity-75 hover:opacity-100 hover:bg-[var(--bg-elevated)] hover:text-[var(--accent-primary)] hover:shadow-[var(--shadow-card)] transition-colors"
                        style={{ display: "none" }}
                        title={tr("用左侧内容替换右侧 (Ctrl+Z 可撤销)", "Apply left change to right (Ctrl+Z to undo)")}
                        aria-label={tr("应用左侧更改到右侧", "Apply left change to right")}
                      >
                        <ChevronsRight className="w-3.5 h-3.5" />
                      </button>
                    ))}
                  </div>
                )}
                {hasRightRail && (
                  <div
                    ref={rightRailBtnsRef}
                    className="pointer-events-none absolute inset-y-0 right-0 overflow-hidden"
                    style={{ width: rightRailW }}
                  >
                    {hunks.map((h, arrIdx) => {
                      const gitIdx = matchedGitHunkByIdx.get(h.index);
                      const showStage = hasStageBtn && gitIdx !== undefined;
                      const showUnstage = hasUnstageArrows && gitIdx !== undefined;
                      if (!showStage && !showUnstage) {
                        return (
                          <span
                            key={`r-${h.index}`}
                            data-hunk-right-btn={arrIdx}
                            className="hidden"
                          />
                        );
                      }
                      return (
                        <button
                          key={`r-${h.index}`}
                          type="button"
                          data-hunk-right-btn={arrIdx}
                          disabled={busyAction || actionsDisabled}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleStageHunk(h.index);
                          }}
                          onMouseEnter={() => {
                            hoveredHunkRef.current = h.index;
                            schedulePaint();
                          }}
                          onMouseLeave={() => {
                            if (hoveredHunkRef.current === h.index) {
                              hoveredHunkRef.current = null;
                              schedulePaint();
                            }
                          }}
                          className="pointer-events-auto absolute right-[1px] top-0 w-[16px] h-[18px] rounded-[3px] items-center justify-center cursor-pointer opacity-75 hover:opacity-100 hover:bg-[var(--bg-elevated)] hover:shadow-[var(--shadow-card)] disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                          style={{
                            display: "none",
                            color: showUnstage ? "var(--status-warn)" : "var(--status-ok)",
                          }}
                          title={
                            actionsDisabled
                              ? tr("保存修改后即可按块暂存", "Save changes to stage hunks")
                              : showUnstage
                                ? tr("移出待提交区", "Unstage this hunk")
                                : tr("暂存此改动块", "Stage this hunk")
                          }
                          aria-label={
                            showUnstage
                              ? tr("移出暂存区", "Unstage this hunk")
                              : tr("暂存此块", "Stage this hunk")
                          }
                        >
                          {showUnstage ? (
                            <RotateCcw className="w-3 h-3" />
                          ) : (
                            <Check className="w-3 h-3" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Right Pane (Directly Editable!) */}
              <div
                ref={rightPaneRef}
                className={`rw-diff-hide-scroll min-w-0 h-full overflow-hidden ${
                  wordWrap ? "" : "overflow-x-auto"
                }`}
                style={{
                  flexGrow: 1 - splitRatio,
                  flexShrink: 1,
                  flexBasis: 0,
                }}
                onScroll={(e) => {
                  const target = e.currentTarget;
                  let changed = false;
                  if (Math.abs(target.scrollTop - expectedRightScrollTopRef.current) > 2) {
                    expectedRightScrollTopRef.current = target.scrollTop;
                    scrollPosRef.current = Math.max(
                      0,
                      Math.min(
                        maxScrollPosRef.current,
                        scrollPosForTarget(measurementRef.current.knots, "right", target.scrollTop),
                      ),
                    );
                    changed = true;
                  }
                  if (!wordWrap && Math.abs(target.scrollLeft - scrollLeftRef.current) > 1) {
                    scrollLeftRef.current = target.scrollLeft;
                    changed = true;
                  }
                  if (changed) schedulePaint();
                }}
              >
                <div ref={rightInnerRef} className={`relative min-h-full pb-8 ${wordWrap ? "" : "min-w-full w-max"}`}>
                  {renderPaneRows("right", layout.rightRows, layout.rightSegments)}
                </div>
              </div>

              {/* Overview Ruler & Custom Vertical Scrollbar */}
              <div
                ref={overviewRailRef}
                onClick={handleOverviewPointer}
                className="relative shrink-0 h-full border-l select-none cursor-pointer"
                style={{
                  width: OVERVIEW_WIDTH,
                  backgroundColor: "var(--bg-panel)",
                  borderColor: "var(--border-subtle)",
                }}
              >
                {!oneSideEmpty &&
                  measurementRef.current.totalPos > 0 &&
                  hunks.map((h) => {
                    const mh = measurementRef.current.hunks[h.index];
                    if (!mh) return null;
                    const ratio =
                      scrollPosForTarget(measurementRef.current.knots, "right", mh.rightY0) /
                      Math.max(1, measurementRef.current.totalPos);
                    const pal = hunkPalette(h.kind);
                    return (
                      <span
                        key={h.index}
                        className="pointer-events-none absolute left-[2px] right-[2px] h-[3px] rounded-[1px]"
                        style={{
                          top: `${Math.min(99, Math.max(0, ratio * 100))}%`,
                          backgroundColor: pal.tick,
                        }}
                      />
                    );
                  })}
                <div
                  ref={overviewThumbRef}
                  onMouseDown={handleOverviewThumbMouseDown}
                  className="absolute left-[2px] right-[2px] top-0 rounded-full opacity-85 hover:opacity-100 transition-opacity"
                  style={{ backgroundColor: "var(--scrollbar-thumb)" }}
                />
              </div>
            </div>

            {/* Shared Synced Horizontal Scrollbar Track (shown when !wordWrap & overflowing) */}
            <div
              ref={hScrollTrackRef}
              className="absolute bottom-[2px] left-[46px] right-[18px] h-[8px] rounded-full transition-opacity"
              style={{ opacity: 0, pointerEvents: "none" }}
            >
              <div
                ref={hScrollThumbRef}
                onMouseDown={handleHScrollThumbMouseDown}
                className="h-full rounded-full cursor-pointer"
                style={{ backgroundColor: "var(--scrollbar-thumb)" }}
              />
            </div>
          </div>
        ) : (
          /* Unified Single-Column View */
          <div
            ref={unifiedScrollRef}
            className="flex-1 min-h-0 overflow-auto rw-scroll pb-8"
          >
            {renderUnifiedView()}
          </div>
        )}
      </div>
    );
  },
);
