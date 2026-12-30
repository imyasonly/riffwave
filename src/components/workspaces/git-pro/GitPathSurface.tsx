// 文件列表共享原地水平展开长路径和复制菜单，避免为每一个虚拟行注册全局事件。
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Copy, FileText, FolderOpen } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { useWorkbench } from "@/context/WorkbenchContext";
import { gitAbsolutePath } from "./gitTreeModel";
import {
  computeOverflowPlacement,
  isRowVerticallyVisible,
  isTextTruncated,
} from "./pathOverflow";

export function PathCopyActions({
  path,
  folder,
  close,
}: {
  path: string;
  folder?: boolean;
  close: () => void;
}) {
  const { gitStatus, workspacePath, notify } = useWorkbench();
  const { tr } = useI18n();
  const root = gitStatus?.repoRoot || workspacePath;
  const actions = [
    {
      label: tr("复制相对路径", "Copy Relative Path"),
      toast: tr("已复制相对路径", "Copied relative path"),
      value: path,
      Icon: Copy,
    },
    {
      label: tr("复制绝对路径", "Copy Absolute Path"),
      toast: tr("已复制绝对路径", "Copied absolute path"),
      value: gitAbsolutePath(root, path),
      Icon: FolderOpen,
    },
    {
      label: folder ? tr("复制文件夹名", "Copy Folder Name") : tr("复制文件名", "Copy File Name"),
      toast: folder ? tr("已复制文件夹名", "Copied folder name") : tr("已复制文件名", "Copied file name"),
      value: path.split(/[\\/]/).pop()!,
      Icon: FileText,
    },
  ];
  return (
    <>
      {actions.map(({ label, toast, value, Icon }) => (
        <button
          type="button"
          key={label}
          className="w-full flex items-center gap-2 px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] cursor-pointer"
          onClick={async () => {
            close();
            try {
              await navigator.clipboard.writeText(value);
              notify("info", toast, value);
            } catch {
              notify("warn", tr("无法写入剪贴板", "Failed to write to clipboard"), value);
            }
          }}
        >
          <Icon className="w-3.5 h-3.5 text-[var(--text-muted)]" />
          {label}
        </button>
      ))}
    </>
  );
}

export interface GitPathOverflowInfo {
  path: string;
  isFolder: boolean;
  isStaged: boolean;
  anchor: HTMLElement;
  close: () => void;
}

interface MenuPopup {
  anchor: HTMLElement;
  path: string;
  x: number;
  y: number;
}

interface SnapshotTextItem {
  text: string;
  role: "folder" | "label" | "dir";
  fontFamily: string;
  fontSize: string;
  fontWeight: string;
  lineHeight: string;
  color: string;
}

interface ExpandedState {
  anchor: HTMLElement;
  path: string;
  oldPath?: string;
  folderLabel?: string;
  isFolder: boolean;
  isStaged: boolean;
  isSelected: boolean;
  stacked: boolean;
  items: SnapshotTextItem[];
  textLeft: number;
  rowRect: { top: number; height: number; right: number };
  interactiveRight: number;
  scrollContainer: HTMLElement | null;
  scrollRight: number;
  cold: boolean;
}

const WARM_SWEEP_MS = 180;

const SUPPORTS_POPOVER =
  typeof HTMLElement !== "undefined" && "showPopover" in HTMLElement.prototype;

function findVerticalScrollContainer(el: HTMLElement): HTMLElement | null {
  let node: HTMLElement | null = el.parentElement;
  while (node && node !== document.body && node !== document.documentElement) {
    const style = getComputedStyle(node);
    const overflowY = style.overflowY;
    if (overflowY === "auto" || overflowY === "scroll") {
      return node;
    }
    node = node.parentElement;
  }
  return null;
}

function findPrimaryTarget(anchor: HTMLElement): HTMLElement {
  return (
    anchor.querySelector<HTMLElement>(
      "[data-review-file], button:not([data-git-action])",
    ) ?? anchor
  );
}

function isRowSelected(anchor: HTMLElement): boolean {
  return (
    anchor.dataset.gitSelected === "true" ||
    anchor.getAttribute("aria-current") === "true" ||
    Boolean(anchor.querySelector('[aria-current="true"]')) ||
    Boolean(anchor.querySelector('[data-git-selected="true"]'))
  );
}

function isExcludedTextNode(el: Element, anchor: HTMLElement): boolean {
  let cur: Element | null = el;
  while (cur && cur !== anchor) {
    if (
      cur.hasAttribute("data-git-row-tail") ||
      cur.tagName === "PRE" ||
      cur.tagName === "TABLE"
    ) {
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

function measureTruncatedRow(anchor: HTMLElement, cold: boolean): ExpandedState | null {
  if (!anchor.isConnected || anchor.hasAttribute("data-git-no-expand")) {
    return null;
  }
  const path = anchor.dataset.gitPath;
  if (!path) return null;

  const isFolder = anchor.dataset.gitFolder !== undefined;
  const isStaged = anchor.dataset.gitStaged === "true";
  const oldPath = anchor.dataset.oldPath || undefined;
  const hasRename = Boolean(oldPath && oldPath !== path);

  let candidates = Array.from(
    anchor.querySelectorAll<HTMLElement>("[data-git-label], [data-git-dir]"),
  ).filter((el) => !isExcludedTextNode(el, anchor));

  if (candidates.length === 0) {
    const fallbacks: HTMLElement[] = [];
    if (anchor.classList.contains("truncate")) {
      fallbacks.push(anchor);
    }
    for (const el of anchor.querySelectorAll<HTMLElement>(".truncate")) {
      if (!isExcludedTextNode(el, anchor)) {
        fallbacks.push(el);
      }
    }
    candidates = fallbacks;
  }

  const visible: Array<{ el: HTMLElement; rect: DOMRect }> = [];
  for (const el of candidates) {
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      visible.push({ el, rect });
    }
  }
  if (visible.length === 0) return null;

  const truncated =
    hasRename ||
    visible.some(({ el }) => isTextTruncated(el.scrollWidth, el.clientWidth));
  if (!truncated) return null;

  const anchorRect = anchor.getBoundingClientRect();
  let rowRect = anchorRect;
  if (anchorRect.height > 64) {
    const headerBtn = visible[0].el.closest("button");
    rowRect = headerBtn ? headerBtn.getBoundingClientRect() : visible[0].rect;
  }

  const scrollContainer = findVerticalScrollContainer(anchor);
  if (scrollContainer) {
    const cRect = scrollContainer.getBoundingClientRect();
    let effectiveTop = cRect.top;
    const stickies = scrollContainer.querySelectorAll<HTMLElement>(".sticky");
    for (const sticky of stickies) {
      if (sticky.contains(anchor)) continue;
      const sRect = sticky.getBoundingClientRect();
      if (sRect.height > 0 && sRect.top <= cRect.top + 4 && sRect.bottom > effectiveTop) {
        effectiveTop = sRect.bottom;
      }
    }
    if (!isRowVerticallyVisible(rowRect.top, rowRect.bottom, effectiveTop, cRect.bottom)) {
      return null;
    }
  }

  const items: SnapshotTextItem[] = visible.map(({ el }) => {
    const cs = getComputedStyle(el);
    const role: SnapshotTextItem["role"] = isFolder
      ? "folder"
      : el.hasAttribute("data-git-dir")
        ? "dir"
        : "label";
    return {
      text: el.textContent ?? "",
      role,
      fontFamily: cs.fontFamily,
      fontSize: cs.fontSize,
      fontWeight: cs.fontWeight,
      lineHeight: cs.lineHeight,
      color: cs.color,
    };
  });

  const stacked =
    visible.length >= 2 && Math.abs(visible[1].rect.top - visible[0].rect.top) >= 8;
  const textLeft = Math.min(...visible.map(({ rect }) => rect.left));
  const primaryTarget = findPrimaryTarget(anchor);
  const interactiveRight =
    primaryTarget !== anchor
      ? Math.min(rowRect.right, primaryTarget.getBoundingClientRect().right)
      : rowRect.right;
  const scrollRight = scrollContainer
    ? scrollContainer.getBoundingClientRect().right
    : rowRect.right;

  return {
    anchor,
    path,
    oldPath,
    folderLabel: isFolder ? anchor.dataset.gitFolderLabel || items[0]?.text : undefined,
    isFolder,
    isStaged,
    isSelected: isRowSelected(anchor),
    stacked,
    items,
    textLeft,
    rowRect: {
      top: rowRect.top,
      height: rowRect.height,
      right: rowRect.right,
    },
    interactiveRight,
    scrollContainer,
    scrollRight,
    cold,
  };
}

function SegmentedFolderText({ label }: { label: string }) {
  const segments = label.split("/");
  const lastIndex = segments.length - 1;
  return (
    <>
      {segments.map((seg, idx) => (
        <span key={idx}>
          {idx > 0 && <span className="text-[var(--text-muted)] mx-[1px]">/</span>}
          <span
            className={
              idx === lastIndex
                ? "text-[var(--text-primary)] font-medium"
                : "text-[var(--overflow-dir-fg)]"
            }
          >
            {seg}
          </span>
        </span>
      ))}
    </>
  );
}

function PathMenuPopup({ popup, close }: { popup: MenuPopup; close: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const { anchor, path, x, y } = popup;
  const { gitFolder } = anchor.dataset;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const top = y + rect.height < innerHeight - 6 ? y : y - rect.height;
    el.style.left = Math.max(6, Math.min(innerWidth - rect.width - 6, x)) + "px";
    el.style.top = Math.max(6, top) + "px";
  }, [popup]);
  return createPortal(
    <div
      ref={ref}
      role="menu"
      onPointerDown={(e) => e.stopPropagation()}
      className="fixed z-[9999] w-48 p-1 rounded-[var(--radius-md)] border bg-[var(--bg-elevated)] border-[var(--border-default)] text-[var(--text-primary)] text-footnote"
      style={{ boxShadow: "var(--shadow-popover)" }}
    >
      <PathCopyActions path={path} folder={gitFolder !== undefined} close={close} />
    </div>,
    anchor.closest("dialog[open]") ?? document.body,
  );
}

function PathOverflowStrip({
  expanded,
  overlayRef,
  surfaceRef,
  close,
  renderActions,
}: {
  expanded: ExpandedState;
  overlayRef: MutableRefObject<HTMLDivElement | null>;
  surfaceRef: MutableRefObject<HTMLDivElement | null>;
  close: () => void;
  renderActions?: (info: GitPathOverflowInfo) => ReactNode;
}) {
  const contentRef = useRef<HTMLDivElement>(null);
  const innerBgRef = useRef<HTMLDivElement>(null);
  const bridgeBgRef = useRef<HTMLDivElement>(null);
  const outerBgRef = useRef<HTMLDivElement>(null);
  const shiftedBgRef = useRef<HTMLDivElement>(null);

  const actionsNode = renderActions
    ? renderActions({
        path: expanded.path,
        isFolder: expanded.isFolder,
        isStaged: expanded.isStaged,
        anchor: expanded.anchor,
        close,
      })
    : null;

  const hasActions = actionsNode !== null && actionsNode !== undefined && actionsNode !== false;

  useLayoutEffect(() => {
    const el = overlayRef.current;
    const content = contentRef.current;
    if (!el || !content) return;

    if (SUPPORTS_POPOVER) {
      try {
        if (!el.matches(":popover-open")) {
          el.showPopover();
        }
      } catch {
        /* ignore if detached or unsupported state */
      }
    }

    // Measure natural unwrapped content width with zero artificial inflation
    el.style.minWidth = "0px";
    el.style.maxWidth = "none";
    el.style.width = "max-content";
    const measured = Math.ceil(content.scrollWidth) || Math.ceil(content.getBoundingClientRect().width);

    const placement = computeOverflowPlacement({
      textLeft: expanded.textLeft,
      rowTop: expanded.rowRect.top,
      rowHeight: expanded.rowRect.height,
      rowRight: expanded.rowRect.right,
      interactiveRight: expanded.interactiveRight,
      scrollRight: expanded.scrollRight,
      contentWidth: measured,
      viewportWidth: window.innerWidth,
    });

    el.style.top = `${placement.top}px`;
    el.style.left = `${placement.left}px`;
    el.style.height = `${placement.height}px`;
    el.style.width = `${placement.actualWidth}px`;
    el.style.minWidth = `${placement.minWidth}px`;
    el.style.maxWidth = `${placement.maxWidth}px`;

    const innerBg = innerBgRef.current;
    const bridgeBg = bridgeBgRef.current;
    const outerBg = outerBgRef.current;
    const shiftedBg = shiftedBgRef.current;
    const showUnifiedBorder = expanded.isSelected || placement.hasSpill;
    const borderColor = showUnifiedBorder ? "var(--overflow-row-border)" : "transparent";

    if (!placement.shiftedLeft && placement.hasSpill) {
      expanded.anchor.setAttribute("data-git-spilled", "true");
    } else {
      expanded.anchor.removeAttribute("data-git-spilled");
    }

    if (placement.shiftedLeft) {
      if (innerBg) innerBg.style.display = "none";
      if (bridgeBg) bridgeBg.style.display = "none";
      if (outerBg) outerBg.style.display = "none";
      if (shiftedBg) shiftedBg.style.display = "block";
      return () => {
        expanded.anchor.removeAttribute("data-git-spilled");
      };
    }

    if (shiftedBg) shiftedBg.style.display = "none";

    if (placement.hasSpill) {
      // Three-segment continuous surface: inner (pointer-events-none) + bridge (padding/scrollbar gap) + outer spill
      if (innerBg) {
        innerBg.style.display = "block";
        innerBg.style.width = `${placement.bridgeStart + 1}px`;
        innerBg.style.borderTopWidth = "1px";
        innerBg.style.borderBottomWidth = "1px";
        innerBg.style.borderRightWidth = "0px";
        innerBg.style.borderColor = borderColor;
        innerBg.style.borderTopRightRadius = "0px";
        innerBg.style.borderBottomRightRadius = "0px";
      }
      if (bridgeBg) {
        bridgeBg.style.display = "block";
        bridgeBg.style.left = `${placement.bridgeStart}px`;
        bridgeBg.style.width = `${Math.max(0, placement.spillOffset - placement.bridgeStart + 1)}px`;
        bridgeBg.style.right = "auto";
        bridgeBg.style.borderTopWidth = "1px";
        bridgeBg.style.borderBottomWidth = "1px";
        bridgeBg.style.borderRightWidth = "0px";
        bridgeBg.style.borderColor = borderColor;
        bridgeBg.style.borderTopRightRadius = "0px";
        bridgeBg.style.borderBottomRightRadius = "0px";
      }
      if (outerBg) {
        outerBg.style.display = "block";
        outerBg.style.left = `${placement.spillOffset}px`;
      }
    } else if (placement.hasBridge) {
      // Barely crosses rowRight into padding/scrollbar, stops inside sidebar edge (no dangling right border/shadow)
      if (innerBg) {
        innerBg.style.display = "block";
        innerBg.style.width = `${placement.bridgeStart}px`;
        innerBg.style.borderTopWidth = expanded.isSelected ? "1px" : "0px";
        innerBg.style.borderBottomWidth = expanded.isSelected ? "1px" : "0px";
        innerBg.style.borderRightWidth = "0px";
        innerBg.style.borderColor = borderColor;
        innerBg.style.borderTopRightRadius = "0px";
        innerBg.style.borderBottomRightRadius = "0px";
      }
      if (bridgeBg) {
        bridgeBg.style.display = "block";
        bridgeBg.style.left = `${placement.bridgeStart}px`;
        bridgeBg.style.width = "auto";
        bridgeBg.style.right = "0px";
        bridgeBg.style.borderTopWidth = expanded.isSelected ? "1px" : "0px";
        bridgeBg.style.borderBottomWidth = expanded.isSelected ? "1px" : "0px";
        bridgeBg.style.borderRightWidth = expanded.isSelected ? "1px" : "0px";
        bridgeBg.style.borderColor = borderColor;
        bridgeBg.style.borderTopRightRadius = "var(--radius-sm)";
        bridgeBg.style.borderBottomRightRadius = "var(--radius-sm)";
      }
      if (outerBg) outerBg.style.display = "none";
    } else {
      // Entire expanded text fits inside rowRight (only reclaiming hidden tail icon space)
      if (innerBg) {
        innerBg.style.display = "block";
        innerBg.style.width = "100%";
        innerBg.style.borderTopWidth = expanded.isSelected ? "1px" : "0px";
        innerBg.style.borderBottomWidth = expanded.isSelected ? "1px" : "0px";
        innerBg.style.borderRightWidth = expanded.isSelected ? "1px" : "0px";
        innerBg.style.borderColor = borderColor;
        innerBg.style.borderTopRightRadius = "var(--radius-sm)";
        innerBg.style.borderBottomRightRadius = "var(--radius-sm)";
      }
      if (bridgeBg) bridgeBg.style.display = "none";
      if (outerBg) outerBg.style.display = "none";
    }

    return () => {
      expanded.anchor.removeAttribute("data-git-spilled");
    };
  }, [expanded, overlayRef, hasActions]);

  const bgColor = expanded.isSelected
    ? "var(--overflow-row-selected-bg)"
    : "var(--overflow-row-bg)";
  const popoverProps = SUPPORTS_POPOVER
    ? ({ popover: "manual" } as Record<string, string>)
    : {};

  const getPrimaryTarget = () => findPrimaryTarget(expanded.anchor);

  const handleSurfaceClick = () => {
    getPrimaryTarget().click();
  };

  const handleSurfaceDoubleClick = () => {
    getPrimaryTarget().dispatchEvent(
      new MouseEvent("dblclick", {
        bubbles: true,
        cancelable: true,
      }),
    );
  };

  const handleSurfaceContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    const { anchor } = expanded;
    const { clientX, clientY } = e;
    close();
    anchor.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX,
        clientY,
      }),
    );
  };

  const handleSurfaceWheel = (e: React.WheelEvent) => {
    if (expanded.scrollContainer) {
      expanded.scrollContainer.scrollTop += e.deltaY;
    }
    close();
  };

  const handleMouseLeave = (e: React.MouseEvent) => {
    const related = e.relatedTarget;
    if (related instanceof Node) {
      if (expanded.anchor.contains(related)) {
        return;
      }
      if (
        related instanceof Element &&
        surfaceRef.current?.contains(related) &&
        related.closest("[data-git-path]")
      ) {
        return;
      }
    }
    close();
  };

  const portalTarget = expanded.anchor.closest("dialog[open]") ?? document.body;
  const hasPairedLabelAndDir = !expanded.stacked && expanded.items.length >= 2;

  return createPortal(
    <div
      ref={overlayRef}
      {...popoverProps}
      className="rw-path-overflow"
      data-cold={expanded.cold ? "true" : undefined}
      onMouseLeave={handleMouseLeave}
    >
      {/* Layer 1: Opaque in-sidebar cover (pointer-events-none so native row events & wheel work seamlessly) */}
      <div
        ref={innerBgRef}
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 left-0 border-solid"
        style={{ backgroundColor: bgColor }}
      />

      {/* Layer 1b: Interactive bridge across the rowRight..scrollRight padding/scrollbar gap */}
      <div
        ref={bridgeBgRef}
        aria-hidden="true"
        onClick={handleSurfaceClick}
        onDoubleClick={handleSurfaceDoubleClick}
        onContextMenu={handleSurfaceContextMenu}
        onWheel={handleSurfaceWheel}
        className="hidden pointer-events-auto absolute inset-y-0 cursor-pointer border-solid"
        style={{ backgroundColor: bgColor }}
      />

      {/* Layer 2: Spilled surface outside sidebar (receives click, dblclick, contextmenu, wheel forwarding) */}
      <div
        ref={outerBgRef}
        aria-hidden="true"
        onClick={handleSurfaceClick}
        onDoubleClick={handleSurfaceDoubleClick}
        onContextMenu={handleSurfaceContextMenu}
        onWheel={handleSurfaceWheel}
        className="pointer-events-auto absolute inset-y-0 right-0 cursor-pointer border-y border-r border-[var(--overflow-row-border)] rounded-r-[var(--radius-sm)]"
        style={{
          backgroundColor: bgColor,
          boxShadow: "var(--shadow-row-overflow)",
          clipPath: "inset(-18px -28px -18px 0px)",
        }}
      />

      {/* Fallback unified pill for right-docked panels */}
      <div
        ref={shiftedBgRef}
        aria-hidden="true"
        onClick={handleSurfaceClick}
        onDoubleClick={handleSurfaceDoubleClick}
        onContextMenu={handleSurfaceContextMenu}
        onWheel={handleSurfaceWheel}
        className="hidden pointer-events-auto cursor-pointer absolute inset-0 rounded-[var(--radius-sm)] border border-[var(--overflow-row-border)]"
        style={{
          backgroundColor: bgColor,
          boxShadow: "var(--shadow-row-overflow)",
        }}
      />

      {/* Layer 3: Foreground full path label + optional trailing actions */}
      <div
        ref={contentRef}
        className="relative z-[1] h-full flex items-center pl-[2px] pr-2 pointer-events-none"
      >
        <div
          className={`min-w-0 flex-1 overflow-hidden ${
            expanded.stacked
              ? "flex flex-col justify-center"
              : "flex items-center gap-1.5"
          }`}
        >
          {expanded.isFolder && expanded.folderLabel !== undefined ? (
            <span
              className="whitespace-nowrap truncate"
              style={{
                fontFamily: expanded.items[0]?.fontFamily,
                fontSize: expanded.items[0]?.fontSize,
                fontWeight: expanded.items[0]?.fontWeight,
                lineHeight: expanded.items[0]?.lineHeight,
              }}
            >
              <SegmentedFolderText label={expanded.folderLabel} />
            </span>
          ) : (
            expanded.items.map((item, idx) => {
              const isDir = item.role === "dir";
              const widthClass = hasPairedLabelAndDir
                ? item.role === "label"
                  ? "shrink-0"
                  : isDir
                    ? "min-w-0 flex-1"
                    : ""
                : "";
              const resolvedFontSize =
                isDir && parseFloat(item.fontSize) < 11
                  ? "var(--text-caption)"
                  : item.fontSize;
              return (
                <span
                  key={idx}
                  className={`whitespace-nowrap truncate ${widthClass}`.trim()}
                  style={{
                    fontFamily: item.fontFamily,
                    fontSize: resolvedFontSize,
                    fontWeight: item.fontWeight,
                    lineHeight: item.lineHeight,
                    color: isDir ? "var(--overflow-dir-fg)" : item.color,
                  }}
                >
                  {item.text}
                </span>
              );
            })
          )}
          {expanded.oldPath && expanded.oldPath !== expanded.path && (
            <span className="whitespace-nowrap font-mono-code text-micro text-[var(--text-muted)] shrink-0">
              ← {expanded.oldPath}
            </span>
          )}
        </div>
        {hasActions && (
          <div
            className="pointer-events-none flex items-center gap-0.5 ml-2 shrink-0 [&>*]:pointer-events-auto"
            onPointerDown={(e) => e.stopPropagation()}
          >
            {actionsNode}
          </div>
        )}
      </div>
    </div>,
    portalTarget,
  );
}

export function GitPathSurface({
  children,
  renderActions,
}: {
  children: ReactNode;
  renderActions?: (info: GitPathOverflowInfo) => ReactNode;
}) {
  const [menu, setMenu] = useState<MenuPopup | null>(null);
  const [expanded, setExpanded] = useState<ExpandedState | null>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const currentRef = useRef<HTMLElement | null>(null);
  const expandedAnchorRef = useRef<HTMLElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastExpandedAtRef = useRef<number>(0);

  const clearExpanded = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (expandedAnchorRef.current) {
      lastExpandedAtRef.current = performance.now();
    }
    currentRef.current = null;
    expandedAnchorRef.current = null;
    setExpanded(null);
  }, []);

  const clearMenu = useCallback(() => {
    setMenu(null);
  }, []);

  const clearAll = useCallback(() => {
    clearExpanded();
    clearMenu();
  }, [clearExpanded, clearMenu]);

  const scheduleRefresh = useCallback((anchor: HTMLElement) => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      if (currentRef.current !== anchor) return;
      if (!anchor.isConnected) {
        clearExpanded();
        return;
      }
      const next = measureTruncatedRow(anchor, false);
      setExpanded(next);
    });
  }, [clearExpanded]);

  // Keep data-git-expanded="true" and anchor ref synchronized before first paint
  useLayoutEffect(() => {
    const anchor = expanded?.anchor ?? null;
    expandedAnchorRef.current = anchor;
    if (!anchor) return;
    anchor.setAttribute("data-git-expanded", "true");
    return () => {
      anchor.removeAttribute("data-git-expanded");
    };
  }, [expanded?.anchor]);

  // Sync warm-sweep timestamp
  useEffect(() => {
    if (expanded) {
      lastExpandedAtRef.current = performance.now();
    }
  }, [expanded]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  // Context menu dismissal listeners
  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") clearMenu();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", clearMenu);
    window.addEventListener("blur", clearMenu);
    window.addEventListener("scroll", clearMenu, true);
    window.addEventListener("resize", clearMenu);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", clearMenu);
      window.removeEventListener("blur", clearMenu);
      window.removeEventListener("scroll", clearMenu, true);
      window.removeEventListener("resize", clearMenu);
    };
  }, [menu, clearMenu]);

  // Expanded overflow dismissal, resize, contextmenu, and DOM mutation listeners
  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") clearExpanded();
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        (expanded.anchor.contains(target) || overlayRef.current?.contains(target))
      ) {
        return;
      }
      clearExpanded();
    };
    const sc = expanded.scrollContainer;
    const onScroll = (e: Event) => {
      const target = e.target;
      if (
        target === window ||
        target === document ||
        target === sc ||
        (target instanceof Node && (!sc || target.contains(sc)))
      ) {
        clearExpanded();
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("contextmenu", clearExpanded, true);
    window.addEventListener("blur", clearExpanded);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", clearExpanded);

    const initScrollW = sc?.clientWidth ?? 0;
    const initScrollH = sc?.clientHeight ?? 0;
    const ro =
      sc && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            if (sc.clientWidth !== initScrollW || sc.clientHeight !== initScrollH) {
              clearExpanded();
            }
          })
        : null;
    if (ro && sc) ro.observe(sc);

    const observeTarget = sc ?? surfaceRef.current;
    const mo =
      observeTarget && typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => {
            if (
              !expanded.anchor.isConnected ||
              expanded.anchor.hasAttribute("data-git-no-expand") ||
              expanded.anchor.dataset.gitPath !== expanded.path
            ) {
              clearExpanded();
            } else if (isRowSelected(expanded.anchor) !== expanded.isSelected) {
              scheduleRefresh(expanded.anchor);
            }
          })
        : null;
    if (mo && observeTarget) {
      mo.observe(observeTarget, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-git-path", "data-git-no-expand", "data-git-selected", "aria-current"],
      });
    }

    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("contextmenu", clearExpanded, true);
      window.removeEventListener("blur", clearExpanded);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", clearExpanded);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [expanded, clearExpanded, scheduleRefresh]);

  const isWarm = () =>
    expandedAnchorRef.current !== null ||
    performance.now() - lastExpandedAtRef.current < WARM_SWEEP_MS;

  return (
    <div
      ref={surfaceRef}
      className="contents"
      onMouseOver={(e) => {
        if (menu) return;
        const target = e.target as HTMLElement;
        const anchor = target.closest<HTMLElement>("[data-git-path]");
        if (!anchor || target.closest("label, input, select, textarea, pre, [data-git-action]")) {
          if (currentRef.current) clearExpanded();
          return;
        }
        const titled = target.closest<HTMLElement>("[title]");
        if (titled && titled !== anchor && anchor.contains(titled) && !target.closest("[data-git-label]")) {
          if (currentRef.current) clearExpanded();
          return;
        }

        if (currentRef.current !== anchor) {
          const cold = !isWarm();
          currentRef.current = anchor;
          const next = measureTruncatedRow(anchor, cold);
          setExpanded(next);
          return;
        }
        // Same anchor, check once if :hover-revealed controls caused truncation
        if (!expandedAnchorRef.current) {
          const next = measureTruncatedRow(anchor, !isWarm());
          if (next) setExpanded(next);
        }
      }}
      onMouseOut={(e) => {
        if (!currentRef.current || menu) return;
        const related = e.relatedTarget;
        if (related instanceof Node) {
          if (currentRef.current.contains(related) || overlayRef.current?.contains(related)) {
            return;
          }
          // Hand off directly to the next row on rapid vertical sweep without cold fade flicker
          if (
            related instanceof Element &&
            surfaceRef.current?.contains(related) &&
            related.closest("[data-git-path]")
          ) {
            return;
          }
        }
        clearExpanded();
      }}
      onFocusCapture={(e) => {
        if (menu) return;
        const target = e.target as HTMLElement;
        if (target.closest("input, label, select, textarea, [data-git-action]")) return;
        const anchor = target.closest<HTMLElement>("[data-git-path]");
        if (!anchor) return;
        try {
          if (!target.matches(":focus-visible")) return;
        } catch {
          return;
        }
        const cold = !isWarm();
        currentRef.current = anchor;
        setExpanded(measureTruncatedRow(anchor, cold));
      }}
      onBlurCapture={(e) => {
        const anchor = currentRef.current;
        if (!anchor || menu) return;
        const related = e.relatedTarget;
        if (related instanceof Node && (anchor.contains(related) || overlayRef.current?.contains(related))) {
          return;
        }
        // Only close on blur if pointer isn't still hovering the row
        try {
          if (anchor.matches(":hover")) return;
        } catch {
          /* ignore */
        }
        clearExpanded();
      }}
      onClickCapture={(e) => {
        const target = e.target as HTMLElement;
        const anchor = currentRef.current;
        if (anchor && anchor.contains(target)) {
          scheduleRefresh(anchor);
        }
      }}
      onContextMenuCapture={() => {
        clearExpanded();
      }}
      onContextMenu={(e) => {
        if (e.defaultPrevented || (e.target as HTMLElement).closest("pre, input, select, textarea")) {
          return;
        }
        const anchor = (e.target as HTMLElement).closest<HTMLElement>("[data-git-path]");
        if (!anchor) return;
        e.preventDefault();
        clearExpanded();
        setMenu({ anchor, path: anchor.dataset.gitPath!, x: e.clientX, y: e.clientY });
      }}
    >
      {children}
      {expanded && !menu && (
        <PathOverflowStrip
          expanded={expanded}
          overlayRef={overlayRef}
          surfaceRef={surfaceRef}
          close={clearExpanded}
          renderActions={renderActions}
        />
      )}
      {menu && <PathMenuPopup popup={menu} close={clearAll} />}
    </div>
  );
}
