import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Check,
  Copy,
  GitCompareArrows,
  Pin,
  PinOff,
  RotateCcw,
  SplitSquareHorizontal,
  X,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { FileTypeIcon } from "./fileIcons";
import { editableTabPath } from "./review";
import { type PaneTab } from "./types";

export interface OpenTabsStripProps {
  tabs: PaneTab[];
  activeTabId: string | null;
  dirtyPaths: Set<string>;
  justSavedPaths?: Record<string, boolean>;
  agentEditingPaths?: string[];
  activeLanguage?: string;
  activeFileSize?: number;
  activeTotalLines?: number;
  activeReadOnly?: boolean;
  activeSymbol?: string | null;
  isFocusedPane?: boolean;
  isSplit?: boolean;
  canReopenClosed?: boolean;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onCloseOtherTabs: (keepTabId: string) => void;
  onCloseTabsToRight: (tabId: string) => void;
  onTogglePinTab: (tabId: string) => void;
  onSplitRight?: (tab: PaneTab) => void;
  onCompareWithSaved?: (path: string) => void;
  onCompareWithGitHead?: (path: string) => void;
  onCopyRelativePath?: (path: string) => void;
  onReopenClosedTab?: () => void;
  onReorderTabs?: (fromTabId: string, toTabId: string) => void;
  onFocusPane?: () => void;
  leftSlot?: ReactNode;
  rightSlot?: ReactNode;
  actionSlotRef?: (el: HTMLDivElement | null) => void;
  compactCloseOthers?: boolean;
}

interface TabContextMenuState {
  tab: PaneTab;
  x: number;
  y: number;
}

export function OpenTabsStrip({
  tabs,
  activeTabId,
  dirtyPaths,
  justSavedPaths,
  agentEditingPaths,
  isFocusedPane = true,
  isSplit = false,
  canReopenClosed = false,
  onSelectTab,
  onCloseTab,
  onCloseOtherTabs,
  onCloseTabsToRight,
  onTogglePinTab,
  onSplitRight,
  onCompareWithSaved,
  onCompareWithGitHead,
  onCopyRelativePath,
  onReopenClosedTab,
  onReorderTabs,
  onFocusPane,
  leftSlot,
  rightSlot,
  actionSlotRef,
  compactCloseOthers = false,
}: OpenTabsStripProps) {
  const { tr } = useI18n();
  const [confirmCloseId, setConfirmCloseId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<TabContextMenuState | null>(null);
  const [dragTabId, setDragTabId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const tabScrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!contextMenu) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setContextMenu(null);
      }
    };
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setContextMenu(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onPointerDown);
    };
  }, [contextMenu]);

  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of tabs) {
      counts.set(t.name, (counts.get(t.name) ?? 0) + 1);
    }
    const dups = new Set<string>();
    for (const [k, v] of counts.entries()) {
      if (v > 1) dups.add(k);
    }
    return dups;
  }, [tabs]);

  useEffect(() => {
    tabScrollRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ inline: "nearest", block: "nearest" });
    setConfirmCloseId(null);
  }, [activeTabId]);

  if (tabs.length === 0 && !canReopenClosed && !leftSlot && !rightSlot && !actionSlotRef) return null;

  // Keep pinned tabs grouped to the left while preserving relative order inside each group
  const orderedTabs = [
    ...tabs.filter((t) => Boolean(t.pinned)),
    ...tabs.filter((t) => !t.pinned),
  ];

  const isTabDirty = (tab: PaneTab) => dirtyPaths.has(editableTabPath(tab) ?? "");

  const requestClose = (tab: PaneTab) => {
    if (tab.pinned) return;
    if (isTabDirty(tab) && confirmCloseId !== tab.id) {
      setConfirmCloseId(tab.id);
      return;
    }
    setConfirmCloseId(null);
    onCloseTab(tab.id);
  };

  const openContextMenu = (e: React.MouseEvent, tab: PaneTab) => {
    e.preventDefault();
    e.stopPropagation();
    const menuWidth = 200;
    const menuHeight = 280;
    const x = Math.min(e.clientX, Math.max(8, window.innerWidth - menuWidth - 8));
    const y = Math.min(e.clientY, Math.max(8, window.innerHeight - menuHeight - 8));
    setContextMenu({ tab, x, y });
  };

  const menuTab = contextMenu?.tab ?? null;
  const menuTabIndex = menuTab ? orderedTabs.findIndex((t) => t.id === menuTab.id) : -1;
  const hasTabsToRight = menuTabIndex >= 0 && menuTabIndex < orderedTabs.length - 1;

  return (
    <div
      className="shrink-0 border-b select-none"
      style={{
        backgroundColor: "var(--bg-inset)",
        borderColor: "var(--border-subtle)",
      }}
      onMouseDown={() => onFocusPane?.()}
    >
      {/* Unified Single-Row Tab & Editor Action Strip */}
      <div className="flex items-stretch justify-between gap-1 h-[36px] min-w-0">
        {leftSlot && (
          <div
            className="flex items-center px-1.5 border-r shrink-0"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            {leftSlot}
          </div>
        )}

        <div
          ref={tabScrollRef}
          onWheel={(e) => {
            const el = tabScrollRef.current;
            if (!el || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
            if (el.scrollWidth > el.clientWidth) {
              el.scrollLeft += e.deltaY;
            }
          }}
          className="flex items-stretch rw-tabs-scroll flex-1 min-w-0"
          role="tablist"
          aria-label={tr("已打开标签", "Open tabs")}
        >
          {isSplit && (
            <div className="flex items-center px-2 shrink-0">
              <span
                className="w-1.5 h-1.5 rounded-full shrink-0"
                style={{
                  backgroundColor: isFocusedPane
                    ? "var(--accent-primary)"
                    : "var(--border-strong)",
                }}
                title={isFocusedPane ? tr("当前聚焦分栏", "Focused pane") : tr("点击切换聚焦分栏", "Click to focus pane")}
              />
            </div>
          )}

          {orderedTabs.map((tab) => {
            const isActive = tab.id === activeTabId;
            const isDirty = isTabDirty(tab);
            const isJustSaved = Boolean(tab.kind === "file" && justSavedPaths?.[tab.path]);
            const normTabPath = tab.path ? tab.path.replace(/\\/g, "/") : "";
            const isAgentEditing = Boolean(
              tab.kind === "file" &&
                agentEditingPaths?.some(
                  (p) => p === normTabPath || p.endsWith(`/${normTabPath}`) || normTabPath.endsWith(`/${p}`)
                )
            );
            const isPinned = Boolean(tab.pinned);
            const isConfirming = confirmCloseId === tab.id;
            const isDiff = tab.kind !== "file";
            const diffBadgeLabel =
              tab.kind === "git_diff"
                ? tab.gitDiff?.mode === "commit"
                  ? tab.gitDiff.commitShortOid ?? tr("提交", "Commit")
                  : tab.gitDiff?.staged
                    ? tr("待提交", "Staged")
                    : tr("改动", "Changes")
                : tab.kind === "review" ? tr("审阅", "Review") : tr("差异", "Diff");

            // Disambiguate tabs sharing the exact same filename (e.g., `.env.example` in root vs `apps/server`)
            let parentHint = "";
            if (duplicateNames.has(tab.name) && tab.path) {
              const parts = tab.path.replace(/\\/g, "/").split("/").filter(Boolean);
              parts.pop();
              parentHint = parts.length > 0 ? parts.slice(-2).join("/") : tr("根目录", "root");
            }

            return (
              <div
                key={tab.id}
                role="tab"
                aria-selected={isActive}
                draggable={Boolean(onReorderTabs) && !isPinned}
                onDragStart={(e) => {
                  setDragTabId(tab.id);
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", tab.id);
                }}
                onDragOver={(e) => {
                  if (!dragTabId || dragTabId === tab.id || !onReorderTabs) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  if (dropTargetId !== tab.id) setDropTargetId(tab.id);
                }}
                onDragLeave={() => {
                  if (dropTargetId === tab.id) setDropTargetId(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const from = dragTabId || e.dataTransfer.getData("text/plain");
                  setDragTabId(null);
                  setDropTargetId(null);
                  if (from && from !== tab.id && onReorderTabs) {
                    onReorderTabs(from, tab.id);
                  }
                }}
                onDragEnd={() => {
                  setDragTabId(null);
                  setDropTargetId(null);
                }}
                onContextMenu={(e) => openContextMenu(e, tab)}
                onAuxClick={(e) => {
                  if (e.button === 1 && !isPinned) {
                    e.preventDefault();
                    requestClose(tab);
                  }
                }}
                className="group relative flex items-center gap-1.5 pl-3 pr-2 border-r shrink-0 max-w-[248px] transition-colors"
                style={{
                  backgroundColor: isActive ? "var(--bg-canvas)" : "transparent",
                  borderRightColor: isActive ? "var(--border-default)" : "var(--border-subtle)",
                  color: isActive ? "var(--text-primary)" : "var(--text-muted)",
                  boxShadow:
                    dropTargetId === tab.id
                      ? "inset 2px 0 0 var(--accent-primary)"
                      : isActive
                        ? isSplit && !isFocusedPane
                          ? "inset 0 2px 0 var(--border-strong)"
                          : "inset 0 2px 0 var(--accent-primary)"
                        : undefined,
                  opacity: dragTabId === tab.id ? 0.55 : 1,
                  marginBottom: isActive ? "-1px" : undefined,
                  paddingBottom: isActive ? "1px" : undefined,
                }}
                title={
                  isDiff
                    ? `${tab.name}${tab.path ? ` · ${tab.path}` : ""}`
                    : tab.path
                }
              >
                <button
                  type="button"
                  onDoubleClick={() => { if (!tab.pinned) onTogglePinTab(tab.id); }}
                  title={tr("双击固定此标签", "Double-click to pin tab")}
                  onClick={() => {
                    setConfirmCloseId(null);
                    onFocusPane?.();
                    onSelectTab(tab.id);
                  }}
                  className="flex items-center gap-1.5 min-w-0 h-full cursor-pointer text-left"
                >
                  {isPinned && (
                    <Pin
                      className="w-3 h-3 shrink-0"
                      style={{ color: "var(--accent-primary)" }}
                    />
                  )}
                  {isDiff ? (
                    <GitCompareArrows
                      className="w-3.5 h-3.5 shrink-0"
                      style={{
                        color: isActive ? "var(--accent-cyan)" : "var(--text-muted)",
                      }}
                    />
                  ) : (
                    <span className="relative inline-flex items-center">
                      <FileTypeIcon path={tab.path} language={tab.language} className="w-3.5 h-3.5 shrink-0" />
                      {isAgentEditing && (
                        <span
                          className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full rw-pulse"
                          style={{ backgroundColor: "var(--accent-primary)" }}
                          title={tr("Agent 正在编辑此文件", "Agent is editing this file")}
                        />
                      )}
                    </span>
                  )}
                  <span
                    className="font-mono-code text-footnote truncate"
                    style={{ fontWeight: isActive ? 600 : 400 }}
                  >
                    {tab.name}
                  </span>
                  {parentHint && (
                    <span className="font-mono-code text-micro text-[var(--text-muted)] truncate max-w-[78px]">
                      {parentHint}
                    </span>
                  )}
                  {isDiff && (
                    <span
                      className="rw-badge py-0 px-1 text-micro shrink-0"
                      style={{
                        backgroundColor: "var(--accent-cyan-soft)",
                        color: "var(--accent-cyan)",
                      }}
                    >
                      {diffBadgeLabel}
                    </span>
                  )}
                </button>

                {isPinned ? (
                  isDirty ? (
                    <span
                      className="w-1.5 h-1.5 rounded-full shrink-0 mx-0.5"
                      style={{ backgroundColor: "var(--accent-primary)" }}
                      title={tr("已固定 · 存在未保存修改", "Pinned · Unsaved changes")}
                    />
                  ) : null
                ) : isConfirming ? (
                  <div className="flex items-center gap-0.5 shrink-0 ml-0.5">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setConfirmCloseId(null);
                        onCloseTab(tab.id);
                      }}
                      className="px-1.5 py-0.5 rounded-[var(--radius-xs)] text-micro font-medium cursor-pointer"
                      style={{
                        backgroundColor: "var(--status-err-soft)",
                        color: "var(--status-err)",
                      }}
                      title={tr("关闭标签，草稿保留在当前工作区内存中", "Close tab (draft remains in workspace memory)")}
                    >
                      {tr("弃改关闭", "Discard")}
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setConfirmCloseId(null);
                      }}
                      className="px-1 py-0.5 rounded-[var(--radius-xs)] text-micro text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      {tr("留着", "Keep")}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      requestClose(tab);
                    }}
                    className={`w-4 h-4 rounded-[var(--radius-xs)] flex items-center justify-center shrink-0 transition-colors cursor-pointer hover:bg-[var(--bg-hover)] ${
                      isDirty || isJustSaved || isActive ? "opacity-100" : "opacity-0 group-hover:opacity-100"
                    }`}
                    title={isDirty ? tr("存在未保存修改，点击确认关闭", "Unsaved changes — click to confirm close") : tr("关闭标签（中键也可关闭）", "Close tab (or middle-click)")}
                    aria-label={tr(`关闭 ${tab.name}`, `Close ${tab.name}`)}
                  >
                    {isDirty ? (
                      <>
                        <span
                          className="w-1.5 h-1.5 rounded-full group-hover:hidden"
                          style={{ backgroundColor: "var(--accent-primary)" }}
                        />
                        <X className="w-3 h-3 hidden group-hover:block text-[var(--text-secondary)]" />
                      </>
                    ) : isJustSaved ? (
                      <>
                        <Check className="w-3 h-3 text-[var(--status-ok)] rw-saved-check group-hover:hidden" />
                        <X className="w-3 h-3 hidden group-hover:block text-[var(--text-secondary)]" />
                      </>
                    ) : (
                      <X className="w-3 h-3 text-[var(--text-muted)] hover:text-[var(--text-primary)]" />
                    )}
                  </button>
                )}
              </div>
            );
          })}
        </div>

        <div
          className="flex items-center gap-1 px-2 border-l shrink-0 empty:hidden"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          {!compactCloseOthers && canReopenClosed && onReopenClosedTab && (
            <button
              type="button"
              onClick={onReopenClosedTab}
              className="rw-btn rw-btn-ghost p-1"
              title={tr("重新打开已关闭标签", "Reopen closed tab")}
              aria-label={tr("重新打开已关闭标签", "Reopen closed tab")}
            >
              <RotateCcw className="w-3.5 h-3.5" />
            </button>
          )}
          {!compactCloseOthers && tabs.length > 1 && activeTabId && (
            <button
              type="button"
              onClick={() => {
                setConfirmCloseId(null);
                onCloseOtherTabs(activeTabId);
              }}
              className="text-caption text-[var(--text-muted)] hover:text-[var(--text-primary)] px-1.5 py-0.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer shrink-0"
              title={tr("关闭除当前标签与固定标签外的其他标签", "Close other tabs except pinned")}
            >
              {tr("关闭其他", "Close Others")}
            </button>
          )}
          {actionSlotRef && (
            <div ref={actionSlotRef} className="flex items-center gap-1 empty:hidden" />
          )}
          {rightSlot}
        </div>
      </div>

      {/* Tab Context Menu */}
      {contextMenu && menuTab && (
        <div
          ref={menuRef}
          className="fixed z-50 w-[196px] rounded-[var(--radius-md)] border py-1 rw-popover"
          style={{
            left: contextMenu.x,
            top: contextMenu.y,
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-default)",
            boxShadow: "var(--shadow-popover)",
          }}
          role="menu"
          aria-label={tr("标签操作菜单", "Tab actions")}
        >
          <ContextMenuItem
            label={tr("关闭", "Close")}
            disabled={Boolean(menuTab.pinned)}
            onClick={() => {
              setContextMenu(null);
              requestClose(menuTab);
            }}
          />
          <ContextMenuItem
            label={tr("关闭其他", "Close Others")}
            disabled={tabs.length <= 1}
            onClick={() => {
              setContextMenu(null);
              setConfirmCloseId(null);
              onCloseOtherTabs(menuTab.id);
            }}
          />
          <ContextMenuItem
            label={tr("关闭右侧标签", "Close Tabs to the Right")}
            disabled={!hasTabsToRight}
            onClick={() => {
              setContextMenu(null);
              setConfirmCloseId(null);
              onCloseTabsToRight(menuTab.id);
            }}
          />

          <div
            className="my-1 border-t"
            style={{ borderColor: "var(--border-subtle)" }}
          />

          <ContextMenuItem
            label={menuTab.pinned ? tr("取消固定", "Unpin Tab") : tr("固定标签", "Pin Tab")}
            icon={menuTab.pinned ? <PinOff className="w-3.5 h-3.5" /> : <Pin className="w-3.5 h-3.5" />}
            onClick={() => {
              setContextMenu(null);
              onTogglePinTab(menuTab.id);
            }}
          />

          {onSplitRight && (
            <ContextMenuItem
              label={tr("在右侧分栏打开", "Open to the Side")}
              icon={<SplitSquareHorizontal className="w-3.5 h-3.5" />}
              onClick={() => {
                setContextMenu(null);
                onSplitRight(menuTab);
              }}
            />
          )}

          {menuTab.kind === "file" && (onCompareWithSaved || onCompareWithGitHead) && (
            <>
              <div
                className="my-1 border-t"
                style={{ borderColor: "var(--border-subtle)" }}
              />
              {onCompareWithSaved && (
                <ContextMenuItem
                  label={tr("与已保存版本比对", "Compare with Saved")}
                  icon={<GitCompareArrows className="w-3.5 h-3.5" />}
                  onClick={() => {
                    setContextMenu(null);
                    onCompareWithSaved(menuTab.path);
                  }}
                />
              )}
              {onCompareWithGitHead && (
                <ContextMenuItem
                  label={tr("与 Git HEAD 比对", "Compare with Git HEAD")}
                  icon={<GitCompareArrows className="w-3.5 h-3.5" />}
                  onClick={() => {
                    setContextMenu(null);
                    onCompareWithGitHead(menuTab.path);
                  }}
                />
              )}
            </>
          )}

          {menuTab.path && onCopyRelativePath && (
            <>
              <div
                className="my-1 border-t"
                style={{ borderColor: "var(--border-subtle)" }}
              />
              <ContextMenuItem
                label={tr("复制相对路径", "Copy Relative Path")}
                icon={<Copy className="w-3.5 h-3.5" />}
                onClick={() => {
                  setContextMenu(null);
                  onCopyRelativePath(menuTab.path);
                }}
              />
            </>
          )}
        </div>
      )}
    </div>
  );
}

function ContextMenuItem({
  label,
  icon,
  disabled,
  onClick,
}: {
  label: string;
  icon?: React.ReactNode;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-footnote transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed hover:bg-[var(--bg-hover)]"
      style={{ color: "var(--text-primary)" }}
    >
      <span className="w-3.5 h-3.5 flex items-center justify-center text-[var(--text-muted)] shrink-0">
        {icon}
      </span>
      <span className="truncate">{label}</span>
    </button>
  );
}
