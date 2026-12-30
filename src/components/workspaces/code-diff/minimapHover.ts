export interface MinimapHoverMathInput {
  mouseY: number;
  sliderTop: number;
  sliderHeight: number;
  visibleStartLine: number;
  visibleEndLine: number;
  scrollTop: number;
  firstVisibleLineTop: number;
  lineHeight: number;
  minimapLineHeight: number;
  canvasInnerHeight: number;
  canvasOuterHeight: number;
  totalLines: number;
  wordWrap: boolean;
}

export interface MinimapHoverResult {
  lineNumber: number;
  startLine: number;
  endLine: number;
}

/**
 * Maps a pointer Y coordinate relative to Monaco's `.minimap` top edge to the exact
 * document line under the cursor, matching Monaco's own proportional minimap layout.
 * Returns null if the cursor is past the bottom of the rendered document lines.
 */
export function computeMinimapHoverLine(
  input: MinimapHoverMathInput,
  windowRadius = 7
): MinimapHoverResult | null {
  const {
    mouseY,
    sliderTop,
    sliderHeight,
    visibleStartLine,
    visibleEndLine,
    scrollTop,
    firstVisibleLineTop,
    lineHeight,
    minimapLineHeight,
    canvasInnerHeight,
    canvasOuterHeight,
    totalLines,
    wordWrap,
  } = input;

  if (totalLines <= 0 || !Number.isFinite(mouseY) || mouseY < 0) {
    return null;
  }

  let cssLineHeight: number;
  if (!wordWrap && minimapLineHeight > 0 && canvasInnerHeight > 0 && canvasOuterHeight > 0) {
    cssLineHeight = minimapLineHeight * (canvasOuterHeight / canvasInnerHeight);
  } else {
    const visibleSpan = Math.max(1, visibleEndLine - visibleStartLine + 1);
    cssLineHeight = sliderHeight > 0 ? sliderHeight / visibleSpan : 3;
  }
  cssLineHeight = Math.max(0.25, cssLineHeight);

  const partialLine =
    lineHeight > 0
      ? Math.min(1, Math.max(0, (scrollTop - firstVisibleLineTop) / lineHeight))
      : 0;
  const anchorLine = Math.max(1, visibleStartLine) + partialLine;

  // Hide loupe when hovering empty whitespace well below the last line of a short file
  const bottomY = sliderTop + (totalLines - anchorLine + 1) * cssLineHeight;
  if (mouseY > bottomY + 14) {
    return null;
  }

  const rawLine = Math.round(anchorLine + (mouseY - sliderTop) / cssLineHeight);
  const lineNumber = Math.min(totalLines, Math.max(1, rawLine));

  const windowSize = windowRadius * 2 + 1;
  let startLine = Math.max(1, lineNumber - windowRadius);
  let endLine = Math.min(totalLines, startLine + windowSize - 1);
  if (endLine - startLine + 1 < windowSize) {
    startLine = Math.max(1, endLine - windowSize + 1);
  }

  return { lineNumber, startLine, endLine };
}
