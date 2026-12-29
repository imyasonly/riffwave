// Pure Winc × Rebased diff, word-highlight, compact layout, and scroll-sync engine.
// Kept strictly free of DOM, React, and path-alias imports so `node --test` can run it directly.

export type DiffHunkKind = "added" | "deleted" | "modified";

export interface SplitText {
  lines: string[];
  eol: "\n" | "\r\n";
  trailingNewline: boolean;
}

export interface LineHunk {
  index: number;
  kind: DiffHunkKind;
  oldStart: number; // 0-based inclusive
  oldEnd: number;   // 0-based exclusive
  newStart: number; // 0-based inclusive
  newEnd: number;   // 0-based exclusive
}

export interface IntraLineSpan {
  text: string;
  emphasized: boolean;
}

export interface RenderToken {
  text: string;
  color?: string;
  cls?: string;
}

export interface EmphasizedToken extends RenderToken {
  emphasized: boolean;
}

export interface GapExpansion {
  topExtra?: number;
  bottomExtra?: number;
  all?: boolean;
}

export interface LineRange {
  start: number; // 0-based inclusive
  end: number;   // 0-based exclusive
}

export type SideRow =
  | {
      kind: "line";
      line: number;
      hunkIndex: number | null;
      hunkKind: DiffHunkKind | null;
      isHunkFirst: boolean;
      isHunkLast: boolean;
    }
  | {
      kind: "fold";
      foldId: string;
      gapIndex: number;
      startLine: number;
      endLine: number;
      hiddenCount: number;
      canExpandTop: boolean;
      canExpandBottom: boolean;
    }
  | {
      kind: "spacer";
      hunkIndex: number;
      hunkKind: DiffHunkKind;
      rowCount: number;
    };

export interface ContiguousSegment {
  id: string;
  rowStart: number;  // index in sideRows (inclusive)
  rowEnd: number;    // index in sideRows (exclusive)
  lineStart: number; // 0-based source line (inclusive)
  lineEnd: number;   // 0-based source line (exclusive)
}

export interface HunkRowRange {
  hunkIndex: number;
  kind: DiffHunkKind;
  leftStart: number;
  leftEnd: number;
  rightStart: number;
  rightEnd: number;
}

export interface FoldRowPair {
  gapIndex: number;
  leftRow: number;
  rightRow: number;
  hiddenCount: number;
}

export interface ScrollKnot {
  pos: number;
  left: number;
  right: number;
}

export interface PixelKnot {
  pos: number;
  left: number;
  right: number;
}

export type UnifiedRow =
  | {
      kind: "line";
      side: "context" | "del" | "add";
      oldLine: number | null; // 0-based
      newLine: number | null; // 0-based
      text: string;
      hunkIndex: number | null;
      hunkKind: DiffHunkKind | null;
      isHunkStart: boolean;
    }
  | {
      kind: "fold";
      foldId: string;
      gapIndex: number;
      oldStart: number;
      newStart: number;
      hiddenCount: number;
      canExpandTop: boolean;
      canExpandBottom: boolean;
    };

export interface OpenFoldMarker {
  gapIndex: number;
  leftLine: number;
  rightLine: number;
  hiddenCount: number;
}

export interface DiffLayout {
  leftRows: SideRow[];
  rightRows: SideRow[];
  leftSegments: ContiguousSegment[];
  rightSegments: ContiguousSegment[];
  hunkRowRanges: HunkRowRange[];
  foldRowPairs: FoldRowPair[];
  openFolds: OpenFoldMarker[];
  knots: ScrollKnot[];
  totalScrollRows: number;
  unifiedRows: UnifiedRow[];
}

export interface GitDiffHunkLineLike {
  kind: string;
  oldLine?: number | null;
  newLine?: number | null;
}

export interface GitDiffHunkSummaryLike {
  index: number;
  lines?: ReadonlyArray<GitDiffHunkLineLike>;
}

export interface GitLineRef {
  hunkIndex: number;
  lineIdx: number;
}

export interface GitLineLookup {
  byNewLine: Map<number, GitLineRef>; // 1-based newLine -> ref
  byOldLine: Map<number, GitLineRef>; // 1-based oldLine -> ref
}

export function splitTextLines(text: string): SplitText {
  const eol: "\n" | "\r\n" = text.includes("\r\n") ? "\r\n" : "\n";
  if (text.length === 0) {
    return { lines: [], eol, trailingNewline: false };
  }
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const trailingNewline = normalized.endsWith("\n");
  const body = trailingNewline ? normalized.slice(0, -1) : normalized;
  return {
    lines: body.split("\n"),
    eol,
    trailingNewline,
  };
}

export function joinTextLines(
  lines: string[],
  eol: "\n" | "\r\n" = "\n",
  trailingNewline = false,
): string {
  if (lines.length === 0) {
    return trailingNewline ? eol : "";
  }
  const joined = lines.join(eol);
  return trailingNewline ? `${joined}${eol}` : joined;
}

function classifyHunkKind(
  oldStart: number,
  oldEnd: number,
  newStart: number,
  newEnd: number,
): DiffHunkKind {
  if (oldStart === oldEnd) return "added";
  if (newStart === newEnd) return "deleted";
  return "modified";
}

function lineKey(line: string, ignoreTrimWhitespace: boolean): string {
  return ignoreTrimWhitespace ? line.trim() : line;
}

function scoreShiftBoundary(lines: string[], boundary: number): number {
  let score = 0;
  const prev = boundary > 0 ? lines[boundary - 1] : null;
  const next = boundary < lines.length ? lines[boundary] : null;
  if (prev === null || next === null) score += 2;
  if (prev !== null && prev.trim() === "") score += 4;
  if (next !== null && next.trim() === "") score += 3;
  if (next !== null && /^[\t ]*[}\])>]/.test(next)) score -= 2;
  if (prev !== null && /[\{\(\[]\s*$/.test(prev)) score -= 1;
  return score;
}

/**
 * Git/Winc-style slide heuristic for pure insertion or deletion hunks so that
 * blank lines and closing braces sit at the cleanest syntactic boundary.
 */
function applyIndentHeuristic(
  oldLines: string[],
  newLines: string[],
  hunk: { oldStart: number; oldEnd: number; newStart: number; newEnd: number },
  prevOldEnd: number,
  nextOldStart: number,
  prevNewEnd: number,
  nextNewStart: number,
  ignoreTrimWhitespace: boolean,
): void {
  const isAdd = hunk.oldStart === hunk.oldEnd && hunk.newEnd > hunk.newStart;
  const isDel = hunk.newStart === hunk.newEnd && hunk.oldEnd > hunk.oldStart;
  if (!isAdd && !isDel) return;

  const lines = isAdd ? newLines : oldLines;
  let start = isAdd ? hunk.newStart : hunk.oldStart;
  let end = isAdd ? hunk.newEnd : hunk.oldEnd;
  const minStart = isAdd ? prevNewEnd : prevOldEnd;
  const maxEnd = isAdd ? nextNewStart : nextOldStart;
  const eq = (a: number, b: number) =>
    lineKey(lines[a], ignoreTrimWhitespace) === lineKey(lines[b], ignoreTrimWhitespace);

  // Slide upward to earliest equivalent start
  let earliestStart = start;
  let earliestEnd = end;
  while (earliestStart > minStart && eq(earliestStart - 1, earliestEnd - 1)) {
    earliestStart -= 1;
    earliestEnd -= 1;
  }

  // Slide downward to latest equivalent start
  let latestStart = start;
  let latestEnd = end;
  while (latestEnd < maxEnd && eq(latestStart, latestEnd)) {
    latestStart += 1;
    latestEnd += 1;
  }

  if (earliestStart === latestStart) return;

  let bestStart = start;
  let bestScore = -Infinity;
  const span = end - start;
  for (let cand = earliestStart; cand <= latestStart; cand++) {
    const score =
      scoreShiftBoundary(lines, cand) + scoreShiftBoundary(lines, cand + span);
    // Slight preference for sliding downward (matches Git `diff.indentHeuristic`)
    if (score >= bestScore) {
      bestScore = score;
      bestStart = cand;
    }
  }

  const delta = bestStart - start;
  if (delta !== 0) {
    hunk.oldStart += delta;
    hunk.oldEnd += delta;
    hunk.newStart += delta;
    hunk.newEnd += delta;
  }
}

interface EditOp {
  oldIdx: number;
  newIdx: number;
  kind: "del" | "add";
}

function myersDiff(
  a: string[],
  b: string[],
  maxD: number,
): EditOp[] | null {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const limit = Math.min(max, maxD);
  const offset = limit + 1;
  const v = new Int32Array(2 * offset + 1);
  const trace: Int32Array[] = [];

  for (let d = 0; d <= limit; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        // Backtrack to build edit ops
        const ops: EditOp[] = [];
        let cx = n;
        let cy = m;
        for (let step = d; step > 0; step--) {
          const prevV = trace[step];
          const ck = cx - cy;
          let prevK: number;
          if (
            ck === -step ||
            (ck !== step && prevV[offset + ck - 1] < prevV[offset + ck + 1])
          ) {
            prevK = ck + 1;
          } else {
            prevK = ck - 1;
          }
          const prevX = prevV[offset + prevK];
          const prevY = prevX - prevK;
          while (cx > prevX && cy > prevY) {
            cx -= 1;
            cy -= 1;
          }
          if (cx === prevX) {
            cy -= 1;
            ops.push({ oldIdx: cx, newIdx: cy, kind: "add" });
          } else {
            cx -= 1;
            ops.push({ oldIdx: cx, newIdx: cy, kind: "del" });
          }
        }
        ops.reverse();
        return ops;
      }
    }
  }
  return null;
}

export function computeLineHunks(
  origLines: string[],
  modLines: string[],
  opts?: { ignoreTrimWhitespace?: boolean },
): LineHunk[] {
  const ignoreTrim = Boolean(opts?.ignoreTrimWhitespace);
  const aKeys = ignoreTrim ? origLines.map((l) => l.trim()) : origLines;
  const bKeys = ignoreTrim ? modLines.map((l) => l.trim()) : modLines;

  let prefix = 0;
  const minLen = Math.min(aKeys.length, bKeys.length);
  while (prefix < minLen && aKeys[prefix] === bKeys[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < aKeys.length - prefix &&
    suffix < bKeys.length - prefix &&
    aKeys[aKeys.length - 1 - suffix] === bKeys[bKeys.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const aEnd = aKeys.length - suffix;
  const bEnd = bKeys.length - suffix;
  if (prefix === aEnd && prefix === bEnd) {
    return [];
  }

  const aMid = aKeys.slice(prefix, aEnd);
  const bMid = bKeys.slice(prefix, bEnd);

  const ops = myersDiff(aMid, bMid, 3000);
  if (ops === null) {
    return [
      {
        index: 0,
        kind: classifyHunkKind(prefix, aEnd, prefix, bEnd),
        oldStart: prefix,
        oldEnd: aEnd,
        newStart: prefix,
        newEnd: bEnd,
      },
    ];
  }

  // Group contiguous edit operations into hunks
  const raw: Array<{ oldStart: number; oldEnd: number; newStart: number; newEnd: number }> = [];
  for (const op of ops) {
    const absOld = prefix + op.oldIdx;
    const absNew = prefix + op.newIdx;
    const prev = raw[raw.length - 1];
    if (prev) {
      const touchesOld = op.kind === "del" && absOld === prev.oldEnd && absNew === prev.newEnd;
      const touchesNew = op.kind === "add" && absOld === prev.oldEnd && absNew === prev.newEnd;
      if (touchesOld || touchesNew) {
        if (op.kind === "del") prev.oldEnd += 1;
        else prev.newEnd += 1;
        continue;
      }
    }
    if (op.kind === "del") {
      raw.push({ oldStart: absOld, oldEnd: absOld + 1, newStart: absNew, newEnd: absNew });
    } else {
      raw.push({ oldStart: absOld, oldEnd: absOld, newStart: absNew, newEnd: absNew + 1 });
    }
  }

  // Apply Winc/Git indent heuristic to slide pure insertions/deletions to clean boundaries
  for (let i = 0; i < raw.length; i++) {
    const prevOldEnd = i > 0 ? raw[i - 1].oldEnd : 0;
    const nextOldStart = i + 1 < raw.length ? raw[i + 1].oldStart : origLines.length;
    const prevNewEnd = i > 0 ? raw[i - 1].newEnd : 0;
    const nextNewStart = i + 1 < raw.length ? raw[i + 1].newStart : modLines.length;
    applyIndentHeuristic(
      origLines,
      modLines,
      raw[i],
      prevOldEnd,
      nextOldStart,
      prevNewEnd,
      nextNewStart,
      ignoreTrim,
    );
  }

  // Merge adjacent hunks that touched after sliding
  const merged: LineHunk[] = [];
  for (const r of raw) {
    const prev = merged[merged.length - 1];
    if (prev && r.oldStart <= prev.oldEnd && r.newStart <= prev.newEnd) {
      prev.oldEnd = Math.max(prev.oldEnd, r.oldEnd);
      prev.newEnd = Math.max(prev.newEnd, r.newEnd);
      prev.kind = classifyHunkKind(prev.oldStart, prev.oldEnd, prev.newStart, prev.newEnd);
    } else {
      merged.push({
        index: merged.length,
        kind: classifyHunkKind(r.oldStart, r.oldEnd, r.newStart, r.newEnd),
        oldStart: r.oldStart,
        oldEnd: r.oldEnd,
        newStart: r.newStart,
        newEnd: r.newEnd,
      });
    }
  }

  return merged;
}

const WORD_SPLIT_RE =
  /(\s+|[A-Za-z0-9_]+|[\u4e00-\u9fff]|[^\sA-Za-z0-9_\u4e00-\u9fff])/gu;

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

export function computeIntraLineDiff(
  oldLine: string,
  newLine: string,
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

export function computeHunkWordHighlights(
  origLines: string[],
  modLines: string[],
  hunks: LineHunk[],
): {
  leftByLine: Map<number, IntraLineSpan[]>;
  rightByLine: Map<number, IntraLineSpan[]>;
} {
  const leftByLine = new Map<number, IntraLineSpan[]>();
  const rightByLine = new Map<number, IntraLineSpan[]>();

  for (const h of hunks) {
    if (h.kind !== "modified") continue;
    const oldCount = h.oldEnd - h.oldStart;
    const newCount = h.newEnd - h.newStart;
    const paired = Math.min(oldCount, newCount);
    for (let k = 0; k < paired; k++) {
      const oi = h.oldStart + k;
      const ni = h.newStart + k;
      const { oldSpans, newSpans } = computeIntraLineDiff(
        origLines[oi] ?? "",
        modLines[ni] ?? "",
      );
      if (oldSpans.some((s) => s.emphasized)) {
        leftByLine.set(oi, oldSpans);
      }
      if (newSpans.some((s) => s.emphasized)) {
        rightByLine.set(ni, newSpans);
      }
    }
  }

  return { leftByLine, rightByLine };
}

function mergeRanges(ranges: LineRange[]): LineRange[] {
  const nonEmpty = ranges.filter((r) => r.end > r.start);
  if (nonEmpty.length === 0) return [];
  nonEmpty.sort((a, b) => a.start - b.start);
  const out: LineRange[] = [{ start: nonEmpty[0].start, end: nonEmpty[0].end }];
  for (let i = 1; i < nonEmpty.length; i++) {
    const prev = out[out.length - 1];
    const cur = nonEmpty[i];
    if (cur.start <= prev.end) {
      prev.end = Math.max(prev.end, cur.end);
    } else {
      out.push({ start: cur.start, end: cur.end });
    }
  }
  return out;
}

function buildSegments(rows: SideRow[], prefix: string): ContiguousSegment[] {
  const segs: ContiguousSegment[] = [];
  let start = -1;
  let lineStart = 0;
  let lastLine = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.kind === "line") {
      if (start === -1) {
        start = i;
        lineStart = row.line;
        lastLine = row.line;
      } else {
        lastLine = row.line;
      }
    } else if (start !== -1) {
      segs.push({
        id: `${prefix}-seg-${segs.length}`,
        rowStart: start,
        rowEnd: i,
        lineStart,
        lineEnd: lastLine + 1,
      });
      start = -1;
    }
  }
  if (start !== -1) {
    segs.push({
      id: `${prefix}-seg-${segs.length}`,
      rowStart: start,
      rowEnd: rows.length,
      lineStart,
      lineEnd: lastLine + 1,
    });
  }
  return segs;
}

export function buildDiffLayout(
  origLines: string[],
  modLines: string[],
  hunks: LineHunk[],
  opts: {
    collapseUnchanged: boolean;
    contextLines: number;
    expandedGaps?: Record<number, GapExpansion>;
    pinnedNewRange?: LineRange | null;
    aligned?: boolean;
  },
): DiffLayout {
  const collapse = opts.collapseUnchanged && hunks.length > 0;
  const ctx = Math.max(0, opts.contextLines);
  const expanded = opts.expandedGaps ?? {};
  const pinned = opts.pinnedNewRange ?? null;
  const useAligned =
    (opts.aligned ?? true) && origLines.length > 0 && modLines.length > 0;

  const leftRows: SideRow[] = [];
  const rightRows: SideRow[] = [];
  const unifiedRows: UnifiedRow[] = [];
  const hunkRowRanges: HunkRowRange[] = [];
  const foldRowPairs: FoldRowPair[] = [];
  const openFolds: OpenFoldMarker[] = [];
  const knots: ScrollKnot[] = [];

  let a = 0;
  let b = 0;
  let pos = 0;

  const pushSame = (offsetStart: number, offsetEnd: number) => {
    for (let i = offsetStart; i < offsetEnd; i++) {
      leftRows.push({
        kind: "line",
        line: a + i,
        hunkIndex: null,
        hunkKind: null,
        isHunkFirst: false,
        isHunkLast: false,
      });
      rightRows.push({
        kind: "line",
        line: b + i,
        hunkIndex: null,
        hunkKind: null,
        isHunkFirst: false,
        isHunkLast: false,
      });
      unifiedRows.push({
        kind: "line",
        side: "context",
        oldLine: a + i,
        newLine: b + i,
        text: modLines[b + i] ?? origLines[a + i] ?? "",
        hunkIndex: null,
        hunkKind: null,
        isHunkStart: false,
      });
    }
    pos += Math.max(0, offsetEnd - offsetStart);
  };

  for (let gap = 0; gap <= hunks.length; gap++) {
    const h = gap < hunks.length ? hunks[gap] : null;
    const aEnd = h ? h.oldStart : origLines.length;
    const bEnd = h ? h.newStart : modLines.length;
    const len = aEnd - a;

    if (len > 0) {
      const exp = expanded[gap];
      const isFirst = gap === 0;
      const isLast = gap === hunks.length;
      const baseHead = isFirst ? 0 : ctx;
      const baseTail = isLast ? 0 : ctx;
      const head = isFirst ? (exp?.topExtra ?? 0) : ctx + (exp?.topExtra ?? 0);
      const tail = isLast ? (exp?.bottomExtra ?? 0) : ctx + (exp?.bottomExtra ?? 0);

      let foldSubIdx = 0;
      const shouldFold = collapse && !exp?.all && len > head + tail + 1;
      if (shouldFold) {
        const shown: LineRange[] = [
          { start: 0, end: Math.min(len, head) },
          { start: Math.max(0, len - tail), end: len },
        ];
        if (pinned && pinned.end > b && pinned.start < bEnd) {
          const pFrom = Math.max(0, pinned.start - b - ctx);
          const pTo = Math.min(len, pinned.end - b + ctx);
          shown.push({ start: pFrom, end: pTo });
        }
        const mergedShown = mergeRanges(shown);
        let at = 0;
        for (const r of mergedShown) {
          if (r.start > at + 1) {
            const hiddenCount = r.start - at;
            const foldId = `gap-${gap}-${foldSubIdx++}`;
            const foldLeftIdx = leftRows.length;
            const foldRightIdx = rightRows.length;
            const canExpandTop = at > 0 || isFirst;
            const canExpandBottom = true;
            leftRows.push({
              kind: "fold",
              foldId,
              gapIndex: gap,
              startLine: a + at,
              endLine: a + r.start,
              hiddenCount,
              canExpandTop,
              canExpandBottom,
            });
            rightRows.push({
              kind: "fold",
              foldId,
              gapIndex: gap,
              startLine: b + at,
              endLine: b + r.start,
              hiddenCount,
              canExpandTop,
              canExpandBottom,
            });
            unifiedRows.push({
              kind: "fold",
              foldId,
              gapIndex: gap,
              oldStart: a + at,
              newStart: b + at,
              hiddenCount,
              canExpandTop,
              canExpandBottom,
            });
            foldRowPairs.push({
              gapIndex: gap,
              leftRow: foldLeftIdx,
              rightRow: foldRightIdx,
              hiddenCount,
            });
            pos += 1;
          } else {
            pushSame(at, r.start);
          }
          pushSame(r.start, r.end);
          at = Math.max(at, r.end);
        }
        if (at < len) {
          if (len - at > 1) {
            const hiddenCount = len - at;
            const foldId = `gap-${gap}-${foldSubIdx++}`;
            const foldLeftIdx = leftRows.length;
            const foldRightIdx = rightRows.length;
            const canExpandTop = at > 0 || isFirst;
            const canExpandBottom = true;
            leftRows.push({
              kind: "fold",
              foldId,
              gapIndex: gap,
              startLine: a + at,
              endLine: aEnd,
              hiddenCount,
              canExpandTop,
              canExpandBottom,
            });
            rightRows.push({
              kind: "fold",
              foldId,
              gapIndex: gap,
              startLine: b + at,
              endLine: bEnd,
              hiddenCount,
              canExpandTop,
              canExpandBottom,
            });
            unifiedRows.push({
              kind: "fold",
              foldId,
              gapIndex: gap,
              oldStart: a + at,
              newStart: b + at,
              hiddenCount,
              canExpandTop,
              canExpandBottom,
            });
            foldRowPairs.push({
              gapIndex: gap,
              leftRow: foldLeftIdx,
              rightRow: foldRightIdx,
              hiddenCount,
            });
            pos += 1;
          } else {
            pushSame(at, len);
          }
        }
      } else {
        if (collapse && exp?.all && len > baseHead + baseTail + 1) {
          openFolds.push({
            gapIndex: gap,
            leftLine: a + baseHead,
            rightLine: b + baseHead,
            hiddenCount: len - baseHead - baseTail,
          });
        }
        pushSame(0, len);
      }
    }

    if (!h) break;

    const lStart = leftRows.length;
    const rStart = rightRows.length;
    knots.push({ pos, left: lStart, right: rStart });

    let emittedStart = false;
    for (let oi = h.oldStart; oi < h.oldEnd; oi++) {
      leftRows.push({
        kind: "line",
        line: oi,
        hunkIndex: h.index,
        hunkKind: h.kind,
        isHunkFirst: oi === h.oldStart,
        isHunkLast: oi === h.oldEnd - 1,
      });
      unifiedRows.push({
        kind: "line",
        side: "del",
        oldLine: oi,
        newLine: null,
        text: origLines[oi] ?? "",
        hunkIndex: h.index,
        hunkKind: h.kind,
        isHunkStart: !emittedStart,
      });
      emittedStart = true;
    }
    for (let ni = h.newStart; ni < h.newEnd; ni++) {
      rightRows.push({
        kind: "line",
        line: ni,
        hunkIndex: h.index,
        hunkKind: h.kind,
        isHunkFirst: ni === h.newStart,
        isHunkLast: ni === h.newEnd - 1,
      });
      unifiedRows.push({
        kind: "line",
        side: "add",
        oldLine: null,
        newLine: ni,
        text: modLines[ni] ?? "",
        hunkIndex: h.index,
        hunkKind: h.kind,
        isHunkStart: !emittedStart,
      });
      emittedStart = true;
    }

    const lCodeEnd = leftRows.length;
    const rCodeEnd = rightRows.length;
    const oldCount = h.oldEnd - h.oldStart;
    const newCount = h.newEnd - h.newStart;

    if (useAligned) {
      if (oldCount < newCount) {
        leftRows.push({
          kind: "spacer",
          hunkIndex: h.index,
          hunkKind: h.kind,
          rowCount: newCount - oldCount,
        });
      } else if (newCount < oldCount) {
        rightRows.push({
          kind: "spacer",
          hunkIndex: h.index,
          hunkKind: h.kind,
          rowCount: oldCount - newCount,
        });
      }
    }

    pos += Math.max(oldCount, newCount);
    knots.push({ pos, left: leftRows.length, right: rightRows.length });

    hunkRowRanges.push({
      hunkIndex: h.index,
      kind: h.kind,
      leftStart: lStart,
      leftEnd: lCodeEnd,
      rightStart: rStart,
      rightEnd: rCodeEnd,
    });

    a = h.oldEnd;
    b = h.newEnd;
  }

  return {
    leftRows,
    rightRows,
    leftSegments: buildSegments(leftRows, "L"),
    rightSegments: buildSegments(rightRows, "R"),
    hunkRowRanges,
    foldRowPairs,
    openFolds,
    knots,
    totalScrollRows: pos,
    unifiedRows,
  };
}

/**
 * Piecewise-linear mapping from shared scroll coordinate `pos` to one side's
 * coordinate (works identically on row indices or measured pixel offsets).
 */
export function interpolateSideScroll(
  knots: PixelKnot[],
  side: "left" | "right",
  pos: number,
): number {
  if (knots.length === 0) return Math.max(0, pos);
  if (pos <= knots[0].pos) {
    return Math.max(0, knots[0][side] - (knots[0].pos - pos));
  }
  const last = knots[knots.length - 1];
  if (pos >= last.pos) {
    return last[side] + (pos - last.pos);
  }
  let lo = 0;
  let hi = knots.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (knots[mid].pos <= pos) lo = mid;
    else hi = mid;
  }
  const k0 = knots[lo];
  const k1 = knots[hi];
  const span = k1.pos - k0.pos;
  if (span <= 0) return k0[side];
  const t = (pos - k0.pos) / span;
  return k0[side] + (k1[side] - k0[side]) * t;
}

/**
 * Inverse piecewise-linear mapping from a target offset on one side back to
 * the shared scroll coordinate `pos`.
 */
export function scrollPosForTarget(
  knots: PixelKnot[],
  side: "left" | "right",
  target: number,
): number {
  if (knots.length === 0) return Math.max(0, target);
  if (target <= knots[0][side]) {
    return Math.max(0, knots[0].pos - (knots[0][side] - target));
  }
  const last = knots[knots.length - 1];
  if (target >= last[side]) {
    return last.pos + (target - last[side]);
  }
  let lo = 0;
  let hi = knots.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (knots[mid][side] <= target) lo = mid;
    else hi = mid;
  }
  const k0 = knots[lo];
  const k1 = knots[hi];
  const span = k1[side] - k0[side];
  if (span <= 0) return k0.pos;
  const t = (target - k0[side]) / span;
  return k0.pos + (k1.pos - k0.pos) * t;
}

export function applyHunkLines(
  origLines: string[],
  modLines: string[],
  hunk: LineHunk,
  eol: "\n" | "\r\n",
  trailingNewline: boolean,
): string {
  const next = modLines.slice();
  const replacement = origLines.slice(hunk.oldStart, hunk.oldEnd);
  next.splice(hunk.newStart, hunk.newEnd - hunk.newStart, ...replacement);
  const nextTrailing =
    next.length === 0 ? false : trailingNewline || origLines.length > 0 && next.length > 0 && trailingNewline;
  return joinTextLines(next, eol, nextTrailing);
}

/**
 * Splits syntax tokens strictly along intra-line emphasis boundaries so
 * characters are never lost, duplicated, or stripped of syntax colors.
 */
export function mergeTokensWithEmphasis(
  tokens: RenderToken[],
  spans?: IntraLineSpan[],
): EmphasizedToken[] {
  if (!spans || spans.length === 0 || spans.every((s) => !s.emphasized)) {
    return tokens.map((tok) => ({ ...tok, emphasized: false }));
  }

  // Build emphasized character interval list
  const ranges: Array<{ start: number; end: number; emphasized: boolean }> = [];
  let cursor = 0;
  for (const s of spans) {
    if (!s.text) continue;
    ranges.push({ start: cursor, end: cursor + s.text.length, emphasized: s.emphasized });
    cursor += s.text.length;
  }

  const out: EmphasizedToken[] = [];
  let tStart = 0;
  let ri = 0;

  for (const tok of tokens) {
    if (!tok.text) continue;
    const tEnd = tStart + tok.text.length;
    while (ri < ranges.length && ranges[ri].end <= tStart) {
      ri += 1;
    }
    let pos = tStart;
    while (pos < tEnd) {
      const range = ranges[ri];
      if (!range || range.start >= tEnd) {
        out.push({
          text: tok.text.slice(pos - tStart),
          color: tok.color,
          cls: tok.cls,
          emphasized: false,
        });
        break;
      }
      if (pos < range.start) {
        const cut = Math.min(range.start, tEnd);
        out.push({
          text: tok.text.slice(pos - tStart, cut - tStart),
          color: tok.color,
          cls: tok.cls,
          emphasized: false,
        });
        pos = cut;
      } else {
        const cut = Math.min(range.end, tEnd);
        out.push({
          text: tok.text.slice(pos - tStart, cut - tStart),
          color: tok.color,
          cls: tok.cls,
          emphasized: range.emphasized,
        });
        pos = cut;
        if (pos >= range.end) ri += 1;
      }
    }
    tStart = tEnd;
  }

  return out;
}

export function buildGitLineLookup(
  hunks: ReadonlyArray<GitDiffHunkSummaryLike>,
): GitLineLookup {
  const byNewLine = new Map<number, GitLineRef>();
  const byOldLine = new Map<number, GitLineRef>();

  for (const hunk of hunks) {
    const lines = hunk.lines;
    if (!lines) continue;
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      if (ln.kind === "add" || ln.kind === "added") {
        if (typeof ln.newLine === "number" && ln.newLine > 0) {
          byNewLine.set(ln.newLine, { hunkIndex: hunk.index, lineIdx: i });
        }
      } else if (ln.kind === "del" || ln.kind === "removed") {
        if (typeof ln.oldLine === "number" && ln.oldLine > 0) {
          byOldLine.set(ln.oldLine, { hunkIndex: hunk.index, lineIdx: i });
        }
      }
    }
  }

  return { byNewLine, byOldLine };
}

export function mapOrigToModLine(
  hunks: ReadonlyArray<LineHunk>,
  origLine1Based: number,
): number {
  const orig0 = Math.max(0, origLine1Based - 1);
  let delta = 0;
  for (const h of hunks) {
    if (orig0 < h.oldStart) break;
    if (orig0 >= h.oldStart && orig0 < h.oldEnd) {
      const offset = orig0 - h.oldStart;
      const modCount = h.newEnd - h.newStart;
      if (modCount > 0) {
        return Math.max(1, h.newStart + Math.min(offset, modCount - 1) + 1);
      }
      return Math.max(1, h.newStart + 1);
    }
    delta += (h.newEnd - h.newStart) - (h.oldEnd - h.oldStart);
  }
  return Math.max(1, origLine1Based + delta);
}

/**
 * Computes smart Enter auto-indentation preserving leading whitespace,
 * increasing indent after `{`, `(`, `[`, or `:`, and splitting matching
 * bracket pairs (`{|} `, `(|)`, `[|]`) onto three cleanly indented lines.
 */
export function computeSmartEnterIndent(
  value: string,
  selStart: number,
  selEnd: number,
  indentUnit = "  ",
): { nextValue: string; nextCaret: number } {
  const lineStart = value.lastIndexOf("\n", Math.max(0, selStart - 1)) + 1;
  const before = value.slice(lineStart, selStart);
  const indentMatch = before.match(/^[\t ]*/);
  const baseIndent = indentMatch ? indentMatch[0] : "";
  const trimmedBefore = before.trimEnd();
  const prevChar = trimmedBefore.length > 0 ? trimmedBefore[trimmedBefore.length - 1] : "";
  const nextChar = value[selEnd] ?? "";

  const isOpen = prevChar === "{" || prevChar === "(" || prevChar === "[" || prevChar === ":";
  const matchesPair =
    (prevChar === "{" && nextChar === "}") ||
    (prevChar === "(" && nextChar === ")") ||
    (prevChar === "[" && nextChar === "]");

  if (matchesPair) {
    const inner = baseIndent + indentUnit;
    const inserted = `\n${inner}\n${baseIndent}`;
    return {
      nextValue: value.slice(0, selStart) + inserted + value.slice(selEnd),
      nextCaret: selStart + 1 + inner.length,
    };
  }

  const nextIndent = isOpen ? baseIndent + indentUnit : baseIndent;
  const inserted = `\n${nextIndent}`;
  return {
    nextValue: value.slice(0, selStart) + inserted + value.slice(selEnd),
    nextCaret: selStart + inserted.length,
  };
}

export interface GlobalCaret {
  line: number;
  col: number;
}

/**
 * Converts a segment-local `<textarea>` character offset into a file-global
 * 0-based `(line, col)` coordinate that survives segment splits/merges.
 */
export function globalCaretFromSegOffset(
  segLineStart: number,
  sliceText: string,
  offset: number,
): GlobalCaret {
  const clamped = Math.max(0, Math.min(sliceText.length, offset));
  let localLine = 0;
  for (let i = 0; i < clamped; i++) {
    if (sliceText.charCodeAt(i) === 10) localLine += 1;
  }
  const lastNl = clamped > 0 ? sliceText.lastIndexOf("\n", clamped - 1) : -1;
  return {
    line: segLineStart + localLine,
    col: clamped - (lastNl + 1),
  };
}

/**
 * Finds the contiguous editable segment owning `targetLine`, falling back to
 * the nearest preceding/following segment if `targetLine` was deleted.
 */
export function findSegmentForLine(
  segments: ReadonlyArray<ContiguousSegment>,
  targetLine: number,
): ContiguousSegment | null {
  if (segments.length === 0) return null;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (targetLine >= seg.lineStart && targetLine < seg.lineEnd) {
      return seg;
    }
  }
  let bestBefore: ContiguousSegment | null = null;
  for (let i = 0; i < segments.length; i++) {
    if (segments[i].lineStart <= targetLine) {
      bestBefore = segments[i];
    } else {
      break;
    }
  }
  return bestBefore ?? segments[0];
}

/**
 * Converts a file-global 0-based `(line, col)` back into a segment-local
 * `<textarea>` character offset, clamped cleanly to the segment's bounds.
 */
export function segOffsetFromGlobalCaret(
  seg: ContiguousSegment,
  lines: ReadonlyArray<string>,
  targetLine: number,
  targetCol: number,
): number {
  const maxLine = Math.max(seg.lineStart, seg.lineEnd - 1);
  const clampedLine = Math.max(seg.lineStart, Math.min(maxLine, targetLine));
  let offset = 0;
  for (let i = seg.lineStart; i < clampedLine; i++) {
    offset += (lines[i]?.length ?? 0) + 1;
  }
  const lineLen = lines[clampedLine]?.length ?? 0;
  return offset + Math.max(0, Math.min(lineLen, targetCol));
}
