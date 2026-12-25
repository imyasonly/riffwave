import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  Activity,
  Lock,
  PanelLeft,
  PlugZap,
  RefreshCw,
  Table2,
  TerminalSquare,
} from "lucide-react";
import { SegmentedTabs, type SegmentedTabItem } from "@/components/workspaces/deploy-ops/OpsEmptyStates";
import { useWorkbench } from "@/context/WorkbenchContext";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  DbConnectionProfileDto,
  DbEngine,
  DbMcpCallEventDto,
  DbObjectSummaryDto,
  DbSchemaTreeDto,
  DbServerMetricsDto,
  QueryHistoryEntryDto,
  SavedQueryDto,
} from "@/types/riffwave";
import { ConnectionEditorModal } from "./database/ConnectionEditorModal";
import { ConnectionsSidebar } from "./database/ConnectionsSidebar";
import { DataBrowserView } from "./database/DataBrowserView";
import { DbAuditLogModal } from "./database/DbAuditLogModal";
import { NoConnectionsEmptyState } from "./database/DbEmptyStates";
import { DbMcpServerView } from "./database/DbMcpServerView";
import { DbOverviewView } from "./database/DbOverviewView";
import { envBadgeStyle, getEngineMeta } from "./database/engineMeta";
import { QueryConsoleView } from "./database/QueryConsoleView";

type DbSubTab = "overview" | "browser" | "query" | "mcp";

interface DbConnSnapshot {
  schemaTree: DbSchemaTreeDto | null;
  metrics: DbServerMetricsDto | null;
  metricsError: string | null;
  selectedObject: DbObjectSummaryDto | null;
  updatedAt: number;
}

export function DatabaseWorkspace() {
  const { isTauri, sidebarOpen, setSidebarOpen, notify } = useWorkbench();

  const [subTab, setSubTab] = useState<DbSubTab>("overview");
  const [connections, setConnections] = useState<DbConnectionProfileDto[]>([]);
  const [selectedConnId, setSelectedConnId] = useState("");
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingConn, setEditingConn] = useState<DbConnectionProfileDto | null>(null);
  const [initialEngine, setInitialEngine] = useState<DbEngine>("postgres");
  const [auditOpen, setAuditOpen] = useState(false);

  const [schemaTree, setSchemaTree] = useState<DbSchemaTreeDto | null>(null);
  const [loadingSchema, setLoadingSchema] = useState(false);
  const [metrics, setMetrics] = useState<DbServerMetricsDto | null>(null);
  const [loadingMetrics, setLoadingMetrics] = useState(false);
  const [metricsError, setMetricsError] = useState<string | null>(null);
  const [selectedObject, setSelectedObject] = useState<DbObjectSummaryDto | null>(null);

  const [savedQueries, setSavedQueries] = useState<SavedQueryDto[]>([]);
  const [history, setHistory] = useState<QueryHistoryEntryDto[]>([]);
  const [queryBottomTab, setQueryBottomTab] = useState<"result" | "explain" | "history" | "saved">("result");
  const [mcpEvents, setMcpEvents] = useState<DbMcpCallEventDto[]>([]);

  const cacheRef = useRef<Map<string, DbConnSnapshot>>(new Map());
  const activeConnIdRef = useRef("");

  const selectedConn = useMemo(
    () => connections.find((c) => c.id === selectedConnId) ?? connections[0] ?? null,
    [connections, selectedConnId]
  );
  activeConnIdRef.current = selectedConn?.id ?? "";

  const refreshConnections = useCallback(async () => {
    const list = await riffwaveApi.dbListConnections().catch(() => []);
    setConnections(list);
    setSelectedConnId((prev) =>
      prev && list.some((c) => c.id === prev) ? prev : (list[0]?.id ?? "")
    );
  }, []);

  const refreshSavedAndHistory = useCallback(async (connId?: string) => {
    const targetId = connId ?? activeConnIdRef.current;
    const [sq, hist] = await Promise.all([
      riffwaveApi.dbListSavedQueries().catch(() => []),
      targetId ? riffwaveApi.dbListHistory(targetId).catch(() => []) : Promise.resolve([]),
    ]);
    setSavedQueries(sq);
    setHistory(hist);
  }, []);

  useEffect(() => {
    void refreshConnections();
    void refreshSavedAndHistory("");
  }, [refreshConnections, refreshSavedAndHistory]);

  useEffect(() => {
    if (!isTauri) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void listen<DbMcpCallEventDto>("riffwave:db-mcp-call", (ev) => {
      if (!active) return;
      setMcpEvents((prev) => [ev.payload, ...prev].slice(0, 50));
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [isTauri]);

  const loadSchemaAndMetrics = useCallback(
    async (connId: string, showErrToast = false) => {
      if (!connId || !isTauri) return;
      if (activeConnIdRef.current === connId) {
        setLoadingSchema(true);
        setLoadingMetrics(true);
        setMetricsError(null);
      }
      const [schemaRes, metricsRes] = await Promise.allSettled([
        riffwaveApi.dbGetSchemaTree(connId),
        riffwaveApi.dbFetchMetrics(connId),
      ]);
      const prev = cacheRef.current.get(connId) ?? {
        schemaTree: null,
        metrics: null,
        metricsError: null,
        selectedObject: null,
        updatedAt: 0,
      };
      const next: DbConnSnapshot = { ...prev, updatedAt: Date.now() };
      if (schemaRes.status === "fulfilled") {
        next.schemaTree = schemaRes.value;
      }
      if (metricsRes.status === "fulfilled") {
        next.metrics = metricsRes.value;
        next.metricsError = null;
      } else {
        const msg = metricsRes.reason instanceof Error ? metricsRes.reason.message : String(metricsRes.reason);
        next.metricsError = msg;
        if (showErrToast && activeConnIdRef.current === connId) {
          notify("warn", "采集数据库状态失败", msg);
        }
      }
      cacheRef.current.set(connId, next);
      if (activeConnIdRef.current === connId) {
        setSchemaTree(next.schemaTree);
        setMetrics(next.metrics);
        setMetricsError(next.metricsError);
        setLoadingSchema(false);
        setLoadingMetrics(false);
        void refreshConnections();
      }
    },
    [isTauri, notify, refreshConnections]
  );

  // Hydrate SWR snapshot on connection change
  useEffect(() => {
    const cid = selectedConn?.id ?? "";
    if (!cid) {
      setSchemaTree(null);
      setMetrics(null);
      setMetricsError(null);
      setSelectedObject(null);
      return;
    }
    const snap = cacheRef.current.get(cid);
    setSchemaTree(snap?.schemaTree ?? null);
    setMetrics(snap?.metrics ?? null);
    setMetricsError(snap?.metricsError ?? null);
    setSelectedObject(snap?.selectedObject ?? null);
    void refreshSavedAndHistory(cid);
    if (isTauri && (!snap || Date.now() - snap.updatedAt > 20_000)) {
      void loadSchemaAndMetrics(cid, false);
    }
  }, [selectedConn?.id, isTauri, loadSchemaAndMetrics, refreshSavedAndHistory]);

  const handleSaveConnection = async (
    dto: DbConnectionProfileDto,
    opts?: { select?: boolean; silent?: boolean }
  ) => {
    const updated = await riffwaveApi.dbSaveConnection(dto);
    setConnections(updated);
    if (opts?.select !== false) {
      setSelectedConnId(dto.id);
    }
    if (!opts?.silent) {
      notify("success", editingConn ? "已更新数据库连接" : "已添加数据库连接", dto.name);
    }
  };

  const handleDeleteConnection = async (id: string) => {
    const target = connections.find((c) => c.id === id);
    const updated = await riffwaveApi.dbDeleteConnection(id);
    cacheRef.current.delete(id);
    setConnections(updated);
    setSelectedConnId((prev) => (prev === id ? (updated[0]?.id ?? "") : prev));
    notify("info", "已删除数据库连接", target?.name);
  };

  const handleSelectObject = (obj: DbObjectSummaryDto) => {
    setSelectedObject(obj);
    if (selectedConn) {
      const prev = cacheRef.current.get(selectedConn.id) ?? {
        schemaTree,
        metrics,
        metricsError,
        selectedObject: null,
        updatedAt: Date.now(),
      };
      cacheRef.current.set(selectedConn.id, { ...prev, selectedObject: obj });
    }
    setSubTab("browser");
  };

  const tabItems: ReadonlyArray<SegmentedTabItem<DbSubTab>> = useMemo(
    () => [
      { id: "overview", label: "概览监控", icon: Activity },
      { id: "browser", label: "数据与结构", icon: Table2 },
      { id: "query", label: "查询控制台", icon: TerminalSquare },
      { id: "mcp", label: "MCP 服务", icon: PlugZap },
    ],
    []
  );

  const selectedObjectKey = selectedObject
    ? `${selectedObject.database ?? ""}:${selectedObject.schema ?? ""}:${selectedObject.name}`
    : "";

  const envBadge = selectedConn ? envBadgeStyle(selectedConn.environment) : null;
  const connDot =
    selectedConn?.status === "online"
      ? "var(--status-ok)"
      : selectedConn?.status === "offline"
        ? "var(--status-err)"
        : "var(--text-muted)";

  return (
    <div className="flex-1 flex min-h-0 min-w-0 overflow-hidden">
      {sidebarOpen && (
        <ConnectionsSidebar
          connections={connections}
          selectedConnectionId={selectedConn?.id ?? ""}
          schemaTree={schemaTree}
          loadingSchema={loadingSchema}
          savedQueryCount={savedQueries.length}
          selectedObjectKey={selectedObjectKey}
          onSelectConnection={(id) => {
            activeConnIdRef.current = id;
            setSelectedConnId(id);
          }}
          onOpenAddConnection={() => {
            setEditingConn(null);
            setInitialEngine("postgres");
            setEditorOpen(true);
          }}
          onOpenEditConnection={(c) => {
            setEditingConn(c);
            setEditorOpen(true);
          }}
          onDeleteConnection={handleDeleteConnection}
          onRefreshSchema={() => {
            if (selectedConn) void loadSchemaAndMetrics(selectedConn.id, true);
          }}
          onSelectObject={handleSelectObject}
          onOpenSavedQueries={() => {
            setQueryBottomTab("saved");
            setSubTab("query");
          }}
          onOpenAuditLog={() => setAuditOpen(true)}
        />
      )}

      <section className="flex-1 flex flex-col min-w-0 min-h-0" style={{ backgroundColor: "var(--bg-canvas)" }}>
        {/* Top Bar */}
        <header
          className="h-[42px] px-3.5 border-b flex items-center justify-between gap-2.5 shrink-0"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={() => setSidebarOpen((v) => !v)}
              className="rw-btn rw-btn-ghost p-1.5 shrink-0"
              title={sidebarOpen ? "收起连接栏" : "展开连接栏"}
              aria-label="切换数据库连接侧边栏"
            >
              <PanelLeft className="w-4 h-4" />
            </button>

            {selectedConn ? (
              <button
                type="button"
                onClick={() => {
                  setEditingConn(selectedConn);
                  setEditorOpen(true);
                }}
                className="flex items-center gap-2 min-w-0 px-2 py-1 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: connDot }} />
                <span className="text-body-sm font-semibold text-[var(--text-primary)] truncate max-w-[150px]">
                  {selectedConn.name}
                </span>
                <span className="rw-badge text-micro font-mono-code shrink-0" style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-secondary)" }}>
                  {getEngineMeta(selectedConn.engine).shortName}
                </span>
                {envBadge && (
                  <span className="rw-badge text-micro font-mono-code font-semibold shrink-0" style={{ backgroundColor: envBadge.bg, color: envBadge.fg }}>
                    {envBadge.short}
                  </span>
                )}
                {selectedConn.readOnly && <Lock className="w-3 h-3 text-[var(--status-warn)] shrink-0" />}
                {selectedConn.sshHostId && (
                  <span className="text-micro font-mono-code text-[var(--accent-cyan)] hidden xl:inline">SSH</span>
                )}
              </button>
            ) : (
              <span className="text-body-sm font-medium text-[var(--text-muted)]">DB Studio</span>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0 overflow-x-auto rw-scroll-x">
            <SegmentedTabs items={tabItems} activeId={subTab} onChange={setSubTab} ariaLabel="数据库管理视图切换" />
            {selectedConn && subTab !== "mcp" && (
              <button
                type="button"
                disabled={loadingSchema || loadingMetrics}
                onClick={() => void loadSchemaAndMetrics(selectedConn.id, true)}
                className="rw-btn py-1 px-2.5 text-footnote shrink-0"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingSchema || loadingMetrics ? "animate-spin" : ""}`} />
                <span className="hidden sm:inline">刷新</span>
              </button>
            )}
          </div>
        </header>

        {subTab === "mcp" && (
          <DbMcpServerView
            isTauri={isTauri}
            connections={connections}
            liveEvents={mcpEvents}
            onConnectionsUpdated={setConnections}
            onNotify={notify}
          />
        )}

        {subTab !== "mcp" && !selectedConn && (
          <NoConnectionsEmptyState
            onAddConnection={() => {
              setEditingConn(null);
              setInitialEngine("postgres");
              setEditorOpen(true);
            }}
            onQuickAddSqlite={() => {
              setEditingConn(null);
              setInitialEngine("sqlite");
              setEditorOpen(true);
            }}
          />
        )}

        {subTab === "overview" && selectedConn && (
          <DbOverviewView
            connection={selectedConn}
            isTauri={isTauri}
            metrics={metrics}
            loadingMetrics={loadingMetrics}
            metricsError={metricsError}
            schemaTree={schemaTree}
            onRefresh={() => void loadSchemaAndMetrics(selectedConn.id, true)}
            onOpenQuery={() => setSubTab("query")}
            onOpenBrowser={() => setSubTab("browser")}
            onEditConnection={() => {
              setEditingConn(selectedConn);
              setEditorOpen(true);
            }}
          />
        )}

        {subTab === "browser" && selectedConn && (
          <DataBrowserView
            connection={selectedConn}
            schemaTree={schemaTree}
            selectedObject={selectedObject}
            onSelectObject={handleSelectObject}
            onNotify={notify}
          />
        )}

        {subTab === "query" && selectedConn && (
          <QueryConsoleView
            connection={selectedConn}
            schemaTree={schemaTree}
            savedQueries={savedQueries}
            history={history}
            initialBottomTab={queryBottomTab}
            onRefreshSavedAndHistory={() => void refreshSavedAndHistory(selectedConn.id)}
            onNotify={notify}
          />
        )}
      </section>

      <ConnectionEditorModal
        open={editorOpen}
        editingConnection={editingConn}
        initialEngine={initialEngine}
        isTauri={isTauri}
        onClose={() => {
          setEditorOpen(false);
          setEditingConn(null);
        }}
        onSave={handleSaveConnection}
        onDelete={handleDeleteConnection}
      />

      <DbAuditLogModal
        open={auditOpen}
        connections={connections}
        onClose={() => setAuditOpen(false)}
      />
    </div>
  );
}
