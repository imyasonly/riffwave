import { RouteCatalog } from "./RouteCatalog";
import { useMemo, useState } from "react";
import { useI18n } from "@/lib/i18n";
import {
  ChevronDown,
  ChevronRight,
  Clock,
  CopyPlus,
  FolderOpen,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import type {
  DiscoveredRoute,
  HttpHistoryItem,
  HttpRequestSpec,
} from "@/types/riffwave";
import { displayCollectionName, methodStyle, statusStyle } from "./utils";

export type SidebarTabId = "collections" | "routes" | "history";

interface CollectionSidebarProps {
  stats?:import("@/types/riffwave").ScanStats;
  selectedRoute?: DiscoveredRoute;
  activeTab: SidebarTabId;
  onTabChange: (tab: SidebarTabId) => void;
  requests: HttpRequestSpec[];
  activeRequestId: string | null;
  discoveredRoutes: DiscoveredRoute[];
  hasScannedRoutes: boolean;
  scanning: boolean;
  history: HttpHistoryItem[];
  onSelectRequest: (req: HttpRequestSpec) => void;
  onCreateRequest: () => void;
  onDuplicateRequest: (req: HttpRequestSpec) => void;
  onDeleteRequest: (requestId: string) => void;
  onScanRoutes: () => void;
  onSelectRoute: (route: DiscoveredRoute) => void;
  onSelectHistoryItem: (item: HttpHistoryItem) => void;
  onClearHistory: () => void;
}

export function CollectionSidebar({
  stats,selectedRoute,
  activeTab,
  onTabChange,
  requests,
  activeRequestId,
  discoveredRoutes,
  hasScannedRoutes,
  scanning,
  history,
  onSelectRequest,
  onCreateRequest,
  onDuplicateRequest,
  onDeleteRequest,
  onScanRoutes,
  onSelectRoute,
  onSelectHistoryItem,
  onClearHistory,
}: CollectionSidebarProps) {
  const { tr } = useI18n();
  const [filterQuery, setFilterQuery] = useState("");
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmClearHistory, setConfirmClearHistory] = useState(false);

  const groupedRequests = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    const filtered = q
      ? requests.filter(
          (r) =>
            r.name.toLowerCase().includes(q) ||
            r.url.toLowerCase().includes(q) ||
            r.method.toLowerCase().includes(q) ||
            r.collection.toLowerCase().includes(q)
        )
      : requests;

    const groups = new Map<string, HttpRequestSpec[]>();
    for (const req of filtered) {
      const col = req.collection.trim() || "default.toml";
      const list = groups.get(col) ?? [];
      list.push(req);
      groups.set(col, list);
    }
    return Array.from(groups.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [requests, filterQuery]);

  const toggleGroup = (col: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [col]: !prev[col] }));
  };

  return (
    <aside
      className={`${activeTab === "routes" ? "w-[clamp(284px,24vw,400px)]" : "w-[256px]"} shrink-0 border-r flex flex-col min-h-0`}
      style={{
        backgroundColor: "var(--bg-panel)",
        borderColor: "var(--border-subtle)",
      }}
      aria-label={tr("API Lab 导航侧栏", "API Lab sidebar")}
    >
      {/* Segmented Tabs */}
      <div
        className="p-2 border-b shrink-0"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <div
          className="grid grid-cols-3 gap-1 p-0.5 rounded-[var(--radius-sm)]"
          style={{ backgroundColor: "var(--bg-inset)" }}
          role="tablist"
          aria-label={tr("侧栏视图切换", "Sidebar view")}
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "collections"}
            onClick={() => onTabChange("collections")}
            className="py-1.5 px-1 rounded-[var(--radius-xs)] text-footnote font-medium transition-colors cursor-pointer truncate"
            style={
              activeTab === "collections"
                ? {
                    backgroundColor: "var(--bg-elevated)",
                    color: "var(--text-primary)",
                    boxShadow: "var(--shadow-card)",
                  }
                : { color: "var(--text-muted)" }
            }
          >
            {tr("请求集合", "Collections")}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "routes"}
            onClick={() => onTabChange("routes")}
            className="py-1.5 px-1 rounded-[var(--radius-xs)] text-footnote font-medium transition-colors cursor-pointer truncate"
            style={
              activeTab === "routes"
                ? {
                    backgroundColor: "var(--bg-elevated)",
                    color: "var(--text-primary)",
                    boxShadow: "var(--shadow-card)",
                  }
                : { color: "var(--text-muted)" }
            }
          >
            {tr("项目路由", "Routes")}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "history"}
            onClick={() => onTabChange("history")}
            className="py-1.5 px-1 rounded-[var(--radius-xs)] text-footnote font-medium transition-colors cursor-pointer truncate"
            style={
              activeTab === "history"
                ? {
                    backgroundColor: "var(--bg-elevated)",
                    color: "var(--text-primary)",
                    boxShadow: "var(--shadow-card)",
                  }
                : { color: "var(--text-muted)" }
            }
          >
            {tr("历史记录", "History")}
          </button>
        </div>
      </div>

      {/* TAB 1: REQUEST COLLECTIONS */}
      {activeTab === "collections" && (
        <>
          <div
            className="p-2.5 border-b space-y-2 shrink-0"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            <button
              type="button"
              onClick={onCreateRequest}
              className="rw-btn w-full justify-between px-3 py-1.5"
              style={{ backgroundColor: "var(--bg-elevated)" }}
            >
              <span className="flex items-center gap-1.5 font-medium">
                <Plus className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                {tr("新建请求", "New Request")}
              </span>
              <span className="text-caption font-mono-code text-[var(--text-muted)]">
                {requests.length}
              </span>
            </button>

            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={filterQuery}
                onChange={(e) => setFilterQuery(e.target.value)}
                placeholder={tr("筛选请求名称、方法或 URL...", "Filter by name, method, or URL...")}
                className="rw-input w-full pl-7 pr-7 py-1 text-footnote"
              />
              {filterQuery && (
                <button
                  type="button"
                  onClick={() => setFilterQuery("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                  aria-label={tr("清空筛选", "Clear filter")}
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-2 space-y-2.5">
            {groupedRequests.length > 1 && !filterQuery.trim() && (
              <div className="flex justify-end px-1">
                <button
                  type="button"
                  onClick={() => {
                    const allCollapsed = groupedRequests.every(([col]) => Boolean(collapsedGroups[col]));
                    if (allCollapsed) {
                      setCollapsedGroups({});
                    } else {
                      const next: Record<string, boolean> = {};
                      for (const [col] of groupedRequests) next[col] = true;
                      setCollapsedGroups(next);
                    }
                  }}
                  className="text-micro text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  {groupedRequests.every(([col]) => Boolean(collapsedGroups[col]))
                    ? tr("全部展开", "Expand All")
                    : tr("全部折叠", "Collapse All")}
                </button>
              </div>
            )}
            {groupedRequests.length === 0 ? (
              <div className="px-3 py-10 text-center space-y-1.5">
                <div className="text-body-sm font-medium text-[var(--text-secondary)]">
                  {filterQuery ? tr("没有匹配的请求", "No matching requests") : tr("尚未保存任何请求", "No saved requests")}
                </div>
                <div className="text-footnote text-[var(--text-muted)] leading-relaxed">
                  {filterQuery
                    ? tr("尝试修改关键词或清空筛选条件", "Try a different keyword or clear the filter")
                    : tr(
                        "点击上方「新建请求」创建并发送真实 HTTP 调试",
                        "Click \"New Request\" above to create and send a real HTTP request"
                      )}
                </div>
              </div>
            ) : (
              groupedRequests.map(([collection, items]) => {
                const collapsed = !filterQuery.trim() && Boolean(collapsedGroups[collection]);
                return (
                  <div key={collection} className="space-y-1">
                    <button
                      type="button"
                      onClick={() => toggleGroup(collection)}
                      className="w-full px-1.5 py-1 rounded-[var(--radius-sm)] flex items-center justify-between gap-1.5 text-caption font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                    >
                      <span className="flex items-center gap-1 min-w-0">
                        {collapsed ? (
                          <ChevronRight className="w-3 h-3 shrink-0" />
                        ) : (
                          <ChevronDown className="w-3 h-3 shrink-0" />
                        )}
                        <FolderOpen className="w-3 h-3 shrink-0 text-[var(--text-muted)]" />
                        <span className="truncate font-mono-code">
                          {displayCollectionName(collection)}
                        </span>
                      </span>
                      <span className="text-micro font-mono-code text-[var(--text-muted)] shrink-0">
                        {items.length}
                      </span>
                    </button>

                    {!collapsed && (
                      <div className="space-y-0.5">
                        {items.map((req) => {
                          const active = req.id === activeRequestId;
                          const confirmingDel = confirmDeleteId === req.id;
                          const mStyle = methodStyle(req.method);

                          return (
                            <div
                              key={req.id}
                              className="group rounded-[var(--radius-sm)] border transition-colors"
                              style={{
                                backgroundColor: active
                                  ? "var(--bg-selected)"
                                  : "transparent",
                                borderColor: active
                                  ? "var(--border-default)"
                                  : "transparent",
                              }}
                            >
                              <div className="flex items-center gap-1.5 px-2 py-1.5">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setConfirmDeleteId(null);
                                    onSelectRequest(req);
                                  }}
                                  className="flex-1 min-w-0 text-left cursor-pointer space-y-0.5"
                                >
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    <span
                                      className="inline-flex items-center justify-center rounded px-1.5 py-0.5 text-micro font-mono-code font-semibold shrink-0 min-w-[42px]"
                                      style={{
                                        color: mStyle.color,
                                        backgroundColor: mStyle.bg,
                                      }}
                                    >
                                      {req.method}
                                    </span>
                                    <span
                                      className="text-footnote truncate"
                                      style={{
                                        color: active
                                          ? "var(--text-primary)"
                                          : "var(--text-secondary)",
                                        fontWeight: active ? 600 : 400,
                                      }}
                                    >
                                      {req.name}
                                    </span>
                                  </div>
                                  {req.url && (
                                    <div className="text-caption font-mono-code text-[var(--text-muted)] truncate pl-[48px]">
                                      {req.url}
                                    </div>
                                  )}
                                </button>

                                {/* Hover Duplicate + Inline 2-Step Delete */}
                                {confirmingDel ? (
                                  <div className="flex items-center gap-1 shrink-0">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setConfirmDeleteId(null);
                                        onDeleteRequest(req.id);
                                      }}
                                      className="px-1.5 py-0.5 rounded text-caption font-medium cursor-pointer"
                                      style={{
                                        backgroundColor: "var(--status-err-soft)",
                                        color: "var(--status-err)",
                                      }}
                                    >
                                      {tr("删", "Delete")}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeleteId(null)}
                                      className="px-1 py-0.5 rounded text-caption text-[var(--text-muted)] cursor-pointer"
                                    >
                                      {tr("取消", "Cancel")}
                                    </button>
                                  </div>
                                ) : (
                                  <div className="flex items-center gap-0.5 shrink-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                                    <button
                                      type="button"
                                      onClick={() => onDuplicateRequest(req)}
                                      className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                                      title={tr("复制请求", "Duplicate request")}
                                      aria-label={tr(`复制请求 ${req.name}`, `Duplicate request ${req.name}`)}
                                    >
                                      <CopyPlus className="w-3 h-3" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeleteId(req.id)}
                                      className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--status-err)] hover:bg-[var(--status-err-soft)] cursor-pointer"
                                      title={tr("删除请求", "Delete request")}
                                      aria-label={tr(`删除请求 ${req.name}`, `Delete request ${req.name}`)}
                                    >
                                      <Trash2 className="w-3 h-3" />
                                    </button>
                                  </div>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </>
      )}

      {/* TAB 2: PROJECT ROUTES */}
      {activeTab === "routes" && (
        <RouteCatalog stats={stats} routes={discoveredRoutes} scanning={scanning} scanned={hasScannedRoutes}
          onScan={onScanRoutes} onSelect={onSelectRoute} selected={selectedRoute} />
      )}

      {/* TAB 3: EXECUTION HISTORY */}
      {activeTab === "history" && (
        <>
          <div
            className="px-2.5 py-2 border-b flex items-center justify-between gap-2 shrink-0"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            <span className="text-footnote font-medium text-[var(--text-secondary)] flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5 text-[var(--text-muted)]" />
              <span>{tr("最近调用", "Recent")} ({history.length})</span>
            </span>

            {history.length > 0 &&
              (confirmClearHistory ? (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmClearHistory(false);
                      onClearHistory();
                    }}
                    className="px-1.5 py-0.5 rounded text-caption font-medium cursor-pointer"
                    style={{
                      backgroundColor: "var(--status-err-soft)",
                      color: "var(--status-err)",
                    }}
                  >
                    {tr("确认清空", "Confirm Clear")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClearHistory(false)}
                    className="px-1 py-0.5 rounded text-caption text-[var(--text-muted)] cursor-pointer"
                  >
                    {tr("取消", "Cancel")}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmClearHistory(true)}
                  className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-caption hover:text-[var(--status-err)]"
                >
                  {tr("清空历史", "Clear History")}
                </button>
              ))}
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-2 space-y-1">
            {history.length === 0 ? (
              <div className="px-3 py-10 text-center space-y-1.5">
                <div className="text-body-sm font-medium text-[var(--text-secondary)]">
                  {tr("暂无调用历史", "No request history")}
                </div>
                <div className="text-footnote text-[var(--text-muted)] leading-relaxed">
                  {tr(
                    "每次发送真实 HTTP 请求后，状态码与耗时都会记录在此，点击可快速回填重放",
                    "Status codes and latencies are recorded here after each request. Click any entry to replay."
                  )}
                </div>
              </div>
            ) : (
              history.map((item) => {
                const mStyle = methodStyle(item.method);
                const sStyle = statusStyle(item.status);
                const shortUrl = item.url.replace(/^https?:\/\//i, "");
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onSelectHistoryItem(item)}
                    title={`${item.method} ${item.url}`}
                    className="w-full text-left rounded-[var(--radius-sm)] px-2 py-2 border transition-colors hover:bg-[var(--bg-hover)] cursor-pointer space-y-1"
                    style={{
                      backgroundColor: "var(--bg-inset)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span
                        className="inline-flex items-center justify-center rounded px-1.5 py-0.5 text-micro font-mono-code font-semibold shrink-0"
                        style={{ color: mStyle.color, backgroundColor: mStyle.bg }}
                      >
                        {item.method}
                      </span>
                      <div className="flex items-center gap-1.5 shrink-0 font-mono-code text-caption">
                        <span
                          className="px-1.5 py-0.5 rounded font-semibold"
                          style={{ color: sStyle.color, backgroundColor: sStyle.bg }}
                        >
                          {item.status || "ERR"}
                        </span>
                        <span className="text-[var(--text-muted)]">
                          {item.durationMs} ms
                        </span>
                      </div>
                    </div>
                    <div className="text-footnote font-mono-code text-[var(--text-primary)] truncate">
                      {shortUrl}
                    </div>
                    <div className="text-micro font-mono-code text-[var(--text-muted)]">
                      {item.timestamp}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </>
      )}
    </aside>
  );
}
