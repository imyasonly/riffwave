// Pure geometry helpers for Winc-style in-place horizontal path overflow expansion.
// Kept free of DOM/React imports so `node --test` can verify it directly.

export function isTextTruncated(
  scrollWidth: number,
  clientWidth: number,
  tolerance = 1,
): boolean {
  return scrollWidth > clientWidth + tolerance;
}

export function isRowVerticallyVisible(
  rowTop: number,
  rowBottom: number,
  containerTop: number,
  containerBottom: number,
  tolerance = 2,
): boolean {
  return rowTop >= containerTop - tolerance && rowBottom <= containerBottom + tolerance;
}

export interface OverflowPlacementParams {
  textLeft: number;
  rowTop: number;
  rowHeight: number;
  rowRight: number;
  interactiveRight?: number;
  scrollRight: number;
  contentWidth: number;
  viewportWidth: number;
  edgePad?: number;
}

export interface OverflowPlacement {
  top: number;
  left: number;
  height: number;
  minWidth: number;
  maxWidth: number;
  actualWidth: number;
  bridgeStart: number;
  spillOffset: number;
  hasBridge: boolean;
  hasSpill: boolean;
  shiftedLeft: boolean;
}

export function computeOverflowPlacement(
  params: OverflowPlacementParams,
): OverflowPlacement {
  const edgePad = params.edgePad ?? 8;
  const anchorLeft = Math.max(edgePad, Math.floor(params.textLeft) - 2);
  const availableRight = Math.max(0, params.viewportWidth - anchorLeft - edgePad);
  const rightEdgeTight = params.scrollRight > params.viewportWidth - 64;

  if (rightEdgeTight && params.contentWidth > availableRight) {
    const maxWidth = Math.max(120, params.viewportWidth - edgePad * 2);
    const actualWidth = Math.min(params.contentWidth, maxWidth);
    const left = Math.max(
      edgePad,
      Math.floor(params.viewportWidth - edgePad - actualWidth),
    );
    return {
      top: params.rowTop,
      left,
      height: params.rowHeight,
      minWidth: 0,
      maxWidth,
      actualWidth,
      bridgeStart: 0,
      spillOffset: 0,
      hasBridge: false,
      hasSpill: false,
      shiftedLeft: true,
    };
  }

  const maxWidth = Math.max(120, availableRight);
  const minWidth = Math.max(0, Math.ceil(params.rowRight - anchorLeft));
  const actualWidth = Math.min(Math.max(minWidth, params.contentWidth), maxWidth);
  const effectiveBridgeEdge =
    params.interactiveRight !== undefined
      ? Math.min(params.rowRight, params.interactiveRight)
      : params.rowRight;
  const bridgeStart = Math.max(0, Math.floor(effectiveBridgeEdge - anchorLeft));
  const spillOffset = Math.max(
    Math.max(0, Math.floor(params.rowRight - anchorLeft)),
    Math.round(params.scrollRight - anchorLeft),
  );

  return {
    top: params.rowTop,
    left: anchorLeft,
    height: params.rowHeight,
    minWidth,
    maxWidth,
    actualWidth,
    bridgeStart,
    spillOffset,
    hasBridge: actualWidth > bridgeStart,
    hasSpill: actualWidth > spillOffset,
    shiftedLeft: false,
  };
}
