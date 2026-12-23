import { useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Clock,
  CopyPlus,
  FolderOpen,
  Plus,
  Radar,
  RefreshCw,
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
  isTauri: boolean;
  hasWorkspace: boolean;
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
  isTauri,
  hasWorkspace,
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
  const [filterQuery, setFilterQuery] = useState("");
  const [routeFilter, setRouteFilter] = useState("");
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

  const filteredRoutes = useMemo(() => {
    const q = routeFilter.trim().toLowerCase();
    if (!q) return discoveredRoutes;
    return discoveredRoutes.filter(
      (r) =>
        r.path.toLowerCase().includes(q) ||
        r.method.toLowerCase().includes(q) ||
        r.handlerName.toLowerCase().includes(q) ||
        r.sourceFile.toLowerCase().includes(q) ||
        r.framework.toLowerCase().includes(q)
    );
  }, [discoveredRoutes, routeFilter]);

  const toggleGroup = (col: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [col]: !prev[col] }));
  };

  return (
    <aside
      className="w-[256px] shrink-0 border-r flex flex-col min-h-0"
      style={{
        backgroundColor: "var(--bg-panel)",
        borderColor: "var(--border-subtle)",
      }}
      aria-label="API Lab 导航侧栏"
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
          aria-label="侧栏视图切换"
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
            请求集合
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
            项目路由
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
            历史记录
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
                新建请求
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
                placeholder="筛选请求名称、方法或 URL..."
                className="rw-input w-full pl-7 pr-7 py-1 text-footnote"
              />
              {filterQuery && (
                <button
                  type="button"
                  onClick={() => setFilterQuery("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                  aria-label="清空筛选"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-2 space-y-2.5">
            {groupedRequests.length === 0 ? (
              <div className="px-3 py-10 text-center space-y-1.5">
                <div className="text-body-sm font-medium text-[var(--text-secondary)]">
                  {filterQuery ? "没有匹配的请求" : "尚未保存任何请求"}
                </div>
                <div className="text-footnote text-[var(--text-muted)] leading-relaxed">
                  {filterQuery
                    ? "尝试修改关键词或清空筛选条件"
                    : "点击上方「新建请求」创建并发送真实 HTTP 调试"}
                </div>
              </div>
            ) : (
              groupedRequests.map(([collection, items]) => {
                const collapsed = Boolean(collapsedGroups[collection]);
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
                                      删
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeleteId(null)}
                                      className="px-1 py-0.5 rounded text-caption text-[var(--text-muted)] cursor-pointer"
                                    >
                                      取消
                                    </button>
                                  </div>
                                ) : (
                                  <div className="flex items-center gap-0.5 shrink-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                                    <button
                                      type="button"
                                      onClick={() => onDuplicateRequest(req)}
                                      className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                                      title="复制请求"
                                      aria-label={`复制请求 ${req.name}`}
                                    >
                                      <CopyPlus className="w-3 h-3" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeleteId(req.id)}
                                      className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--status-err)] hover:bg-[var(--status-err-soft)] cursor-pointer"
                                      title="删除请求"
                                      aria-label={`删除请求 ${req.name}`}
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
        <>
          <div
            className="p-2.5 border-b space-y-2 shrink-0"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            <button
              type="button"
              onClick={onScanRoutes}
              disabled={scanning}
              className="rw-btn w-full justify-center py-1.5"
              style={{
                backgroundColor: "var(--bg-elevated)",
              }}
            >
              {scanning ? (
                <RefreshCw className="w-3.5 h-3.5 animate-spin text-[var(--accent-primary)]" />
              ) : (
                <Radar className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
              )}
              <span>{scanning ? "正在扫描代码..." : "扫描代码路由"}</span>
            </button>

            {discoveredRoutes.length > 0 && (
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={routeFilter}
                  onChange={(e) => setRouteFilter(e.target.value)}
                  placeholder="筛选路径、框架或文件..."
                  className="rw-input w-full pl-7 pr-7 py-1 text-footnote"
                />
                {routeFilter && (
                  <button
                    type="button"
                    onClick={() => setRouteFilter("")}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                    aria-label="清空路由筛选"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-2 space-y-1.5">
            {discoveredRoutes.length === 0 ? (
              <div
                className="m-1 rounded-[var(--radius-md)] border p-3.5 space-y-2"
                style={{
                  backgroundColor: "var(--bg-inset)",
                  borderColor: "var(--border-subtle)",
                }}
              >
                <div className="text-footnote font-semibold text-[var(--text-primary)]">
                  {!isTauri
                    ? "桌面端解锁代码路由扫描"
                    : !hasWorkspace
                      ? "请先打开本地项目"
                      : hasScannedRoutes
                        ? "未在当前项目中发现接口路由"
                        : "自动提取后端 API 路由"}
                </div>
                <p className="text-footnote text-[var(--text-muted)] leading-relaxed m-0">
                  {!isTauri
                    ? "当前处于 Web 预览模式，浏览器无法遍历本地磁盘代码。运行 pnpm tauri dev 启动桌面端后，内置 Rust AST / 正则扫描器将自动识别 Axum、Actix、Express、FastAPI、Next.js 与 Gin 路由。"
                    : !hasWorkspace
                      ? "在顶部项目切换器中打开包含后端代码的工作区目录后，即可扫描所有接口定义。"
                      : hasScannedRoutes
                        ? "暂未匹配到标准框架路由声明，你可以直接切换回「请求集合」手动创建 HTTP 请求。"
                        : "点击上方「扫描代码路由」，提取后端代码中的 HTTP 路由并一键打开调试。"}
                </p>
              </div>
            ) : filteredRoutes.length === 0 ? (
              <div className="px-3 py-8 text-center text-footnote text-[var(--text-muted)]">
                没有匹配「{routeFilter}」的路由
              </div>
            ) : (
              filteredRoutes.map((route, idx) => {
                const mStyle = methodStyle(route.method);
                return (
                  <button
                    key={`${route.method}-${route.path}-${route.sourceFile}-${idx}`}
                    type="button"
                    onClick={() => onSelectRoute(route)}
                    className="w-full text-left rounded-[var(--radius-sm)] p-2 border transition-colors hover:bg-[var(--bg-hover)] cursor-pointer space-y-1"
                    style={{
                      backgroundColor: "var(--bg-inset)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        className="inline-flex items-center justify-center rounded px-1.5 py-0.5 text-micro font-mono-code font-semibold shrink-0 min-w-[42px]"
                        style={{ color: mStyle.color, backgroundColor: mStyle.bg }}
                      >
                        {route.method}
                      </span>
                      <span className="text-footnote font-mono-code text-[var(--text-primary)] truncate">
                        {route.path}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 text-caption font-mono-code text-[var(--text-muted)]">
                      <span className="truncate">
                        {route.sourceFile}:{route.lineNumber}
                      </span>
                      <span
                        className="px-1.5 py-0.5 rounded text-micro shrink-0"
                        style={{
                          backgroundColor: "var(--bg-elevated)",
                          color: "var(--text-secondary)",
                        }}
                      >
                        {route.framework}
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </>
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
              <span>最近调用 ({history.length})</span>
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
                    确认清空
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClearHistory(false)}
                    className="px-1 py-0.5 rounded text-caption text-[var(--text-muted)] cursor-pointer"
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmClearHistory(true)}
                  className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-caption hover:text-[var(--status-err)]"
                >
                  清空历史
                </button>
              ))}
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-2 space-y-1">
            {history.length === 0 ? (
              <div className="px-3 py-10 text-center space-y-1.5">
                <div className="text-body-sm font-medium text-[var(--text-secondary)]">
                  暂无调用历史
                </div>
                <div className="text-footnote text-[var(--text-muted)] leading-relaxed">
                  每次发送真实 HTTP 请求后，状态码与耗时都会记录在此，点击可快速回填重放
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
