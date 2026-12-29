import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  Activity,
  GitFork,
  Loader2,
  Lock,
  PanelLeft,
  PlugZap,
  RefreshCw,
  Search,
  Table2,
  TerminalSquare,
} from "lucide-react";
import { Resizable } from "@/components/ui";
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
  DbTableStructureDto,
  QueryHistoryEntryDto,
  SavedQueryDto,
} from "@/types/riffwave";
import { ConnectionEditorModal } from "./database/ConnectionEditorModal";
import { ConnectionsSidebar, objectKeyOf } from "./database/ConnectionsSidebar";
import { CreateTableModal } from "./database/CreateTableModal";
import { DataBrowserView } from "./database/DataBrowserView";
import { DbAuditLogModal } from "./database/DbAuditLogModal";
import { NoConnectionsEmptyState } from "./database/DbEmptyStates";
import { DbMcpServerView } from "./database/DbMcpServerView";
import { DbOverviewView } from "./database/DbOverviewView";
import { DbQuickOpenModal } from "./database/DbQuickOpenModal";
import { envBadgeStyle, getEngineMeta } from "./database/engineMeta";
import { ErDiagramView } from "./database/ErDiagramView";
import { SqlPreviewModal } from "./database/SqlPreviewModal";
import { buildDropTableSql, buildTruncateTableSql } from "./database/sqlUtils";

const LazyQueryConsoleView = lazy(() =>
  import("./database/QueryConsoleView").then((m) => ({ default: m.QueryConsoleView }))
);

type DbSubTab = "overview" | "browser" | "query" | "er" | "mcp";

const SIDEBAR_WIDTH_KEY = "rw.db.sidebarWidth.v1";

function loadSidebarWidth(): number {
  try {
    const raw = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
    if (Number.isFinite(raw) && raw >= 210 && raw <= 440) return raw;
  } catch {
    // ignore
  }
  return 276;
}

interface DbConnSnapshot {
  schemaTree: DbSchemaTreeDto | null;
  metrics: DbServerMetricsDto | null;
  metricsError: string | null;
  selectedObject: DbObjectSummaryDto | null;
  updatedAt: number;
}

export interface OpenObjectTab {
  key: string;
  obj: DbObjectSummaryDto;
  initialFilter?: string;
  filterNonce?: number;
}

export function DatabaseWorkspace() {
  const { isTauri, activeTab, launchpadOpen, sidebarOpen, setSidebarOpen, notify } = useWorkbench();
  const isWorkspaceVisible = !launchpadOpen && activeTab === "db";

  const [subTab, setSubTab] = useState<DbSubTab>("overview");
  const [sidebarWidth, setSidebarWidth] = useState<number>(loadSidebarWidth);
  const [browserSubMode, setBrowserSubMode] = useState<"data" | "structure">("data");
  const [importNonce, setImportNonce] = useState(0);
  const [connections, setConnections] = useState<DbConnectionProfileDto[]>([]);
  const [selectedConnId, setSelectedConnId] = useState("");
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingConn, setEditingConn] = useState<DbConnectionProfileDto | null>(null);
  const [initialEngine, setInitialEngine] = useState<DbEngine>("postgres");
  const [createTableOpen, setCreateTableOpen] = useState(false);
  const [auditOpen, setAuditOpen] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [testingConnId, setTestingConnId] = useState<string | null>(null);
  const [expandingDb, setExpandingDb] = useState<string | null>(null);

  const [schemaTree, setSchemaTree] = useState<DbSchemaTreeDto | null>(null);
  const [loadingSchema, setLoadingSchema] = useState(false);
  const [metrics, setMetrics] = useState<DbServerMetricsDto | null>(null);
  const [loadingMetrics, setLoadingMetrics] = useState(false);
  const [metricsError, setMetricsError] = useState<string | null>(null);

  const [openObjectsByConn, setOpenObjectsByConn] = useState<Record<string, OpenObjectTab[]>>({});
  const [selectedObjectByConn, setSelectedObjectByConn] = useState<Record<string, string>>({});
  const [dirtyObjectKeys, setDirtyObjectKeys] = useState<Set<string>>(() => new Set());
  const [structCacheByConn, setStructCacheByConn] = useState<Record<string, Record<string, DbTableStructureDto>>>({});

  const [pendingTableAction, setPendingTableAction] = useState<{
    obj: DbObjectSummaryDto;
    action: "truncate" | "drop";
    sql: string;
  } | null>(null);
  const [runningTableAction, setRunningTableAction] = useState(false);

  const [savedQueries, setSavedQueries] = useState<SavedQueryDto[]>([]);
  const [history, setHistory] = useState<QueryHistoryEntryDto[]>([]);
  const [queryBottomTab, setQueryBottomTab] = useState<"result" | "explain" | "history" | "saved">("result");
  const [seedQuery, setSeedQuery] = useState<{ nonce: number; text: string; title: string }>({ nonce: 0, text: "", title: "" });
  const [mcpEvents, setMcpEvents] = useState<DbMcpCallEventDto[]>([]);

  const cacheRef = useRef<Map<string, DbConnSnapshot>>(new Map());
  const activeConnIdRef = useRef("");
  const filterNonceRef = useRef(0);

  const selectedConn = useMemo(
    () => connections.find((c) => c.id === selectedConnId) ?? connections[0] ?? null,
    [connections, selectedConnId]
  );
  activeConnIdRef.current = selectedConn?.id ?? "";
  const isSqlEngine = selectedConn ? getEngineMeta(selectedConn.engine).paradigm === "sql" : false;

  const openObjectTabs = useMemo(
    () => (selectedConn ? openObjectsByConn[selectedConn.id] ?? [] : []),
    [openObjectsByConn, selectedConn]
  );

  const selectedObjectKey = selectedConn ? selectedObjectByConn[selectedConn.id] ?? "" : "";
  const selectedObject = useMemo(
    () => openObjectTabs.find((t) => t.key === selectedObjectKey)?.obj ?? openObjectTabs[0]?.obj ?? null,
    [openObjectTabs, selectedObjectKey]
  );

  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(Math.round(sidebarWidth)));
    } catch {
      // ignore
    }
  }, [sidebarWidth]);

  // Fallback out of ER tab when switching to Redis / MongoDB
  useEffect(() => {
    if (subTab === "er" && selectedConn && !isSqlEngine) {
      setSubTab("overview");
    }
  }, [isSqlEngine, selectedConn, subTab]);

  // Ctrl+Shift+O opens DB Quick-Open when DB Studio is active
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (activeTab !== "db") return;
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "o") {
        e.preventDefault();
        setQuickOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeTab]);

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

  // Lazy-load schemas/tables when user expands an unloaded database (e.g. PostgreSQL)
  const handleExpandDatabase = useCallback(
    async (dbName: string) => {
      const cid = activeConnIdRef.current;
      if (!cid || !isTauri) return;
      setExpandingDb(dbName);
      try {
        const partialTree = await riffwaveApi.dbGetSchemaTree(cid, dbName);
        const targetNode = partialTree.databases.find((d) => d.name === dbName);
        if (!targetNode) return;
        const prevSnap = cacheRef.current.get(cid);
        if (prevSnap?.schemaTree) {
          cacheRef.current.set(cid, {
            ...prevSnap,
            schemaTree: {
              ...prevSnap.schemaTree,
              databases: prevSnap.schemaTree.databases.map((db) =>
                db.name === dbName ? { ...db, schemas: targetNode.schemas } : db
              ),
            },
          });
        }
        if (activeConnIdRef.current !== cid) return;
        setSchemaTree((prev) => {
          if (!prev) return partialTree;
          const nextTree: DbSchemaTreeDto = {
            ...prev,
            databases: prev.databases.map((db) =>
              db.name === dbName ? { ...db, schemas: targetNode.schemas } : db
            ),
          };
          const snap = cacheRef.current.get(cid);
          if (snap) cacheRef.current.set(cid, { ...snap, schemaTree: nextTree });
          return nextTree;
        });
      } catch (err) {
        notify("warn", `展开数据库 ${dbName} 失败`, err instanceof Error ? err.message : String(err));
      } finally {
        setExpandingDb((cur) => (cur === dbName ? null : cur));
      }
    },
    [isTauri, notify]
  );

  // Hydrate SWR snapshot on connection change
  useEffect(() => {
    const cid = selectedConn?.id ?? "";
    if (!cid) {
      setSchemaTree(null);
      setMetrics(null);
      setMetricsError(null);
      return;
    }
    const snap = cacheRef.current.get(cid);
    setSchemaTree(snap?.schemaTree ?? null);
    setMetrics(snap?.metrics ?? null);
    setMetricsError(snap?.metricsError ?? null);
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

  const handleDuplicateConnection = async (conn: DbConnectionProfileDto) => {
    const copy: DbConnectionProfileDto = {
      ...conn,
      id: `db-${Date.now()}`,
      name: `${conn.name} (副本)`,
      lastConnectedAt: null,
      status: "unknown",
    };
    await handleSaveConnection(copy, { select: true, silent: true });
    notify("success", "已复制数据库连接", copy.name);
  };

  const handleQuickTestConnection = async (conn: DbConnectionProfileDto) => {
    setTestingConnId(conn.id);
    try {
      const res = await riffwaveApi.dbTestConnection(conn.id);
      if (res.ok) {
        notify("success", `连接成功 (${res.latencyMs} ms)`, res.serverVersion || conn.name);
      } else {
        notify("error", `连接失败：${conn.name}`, res.error || "请检查网络或认证信息");
      }
      await refreshConnections();
    } catch (err) {
      notify("error", "测试连接失败", err instanceof Error ? err.message : String(err));
    } finally {
      setTestingConnId(null);
    }
  };

  const handleDisconnectConnection = async (conn: DbConnectionProfileDto) => {
    try {
      await riffwaveApi.dbDisconnect(conn.id);
      notify("info", `已断开连接：${conn.name}`);
      await refreshConnections();
    } catch (err) {
      notify("error", "断开连接失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteConnection = async (id: string) => {
    const target = connections.find((c) => c.id === id);
    const updated = await riffwaveApi.dbDeleteConnection(id);
    cacheRef.current.delete(id);
    setConnections(updated);
    setOpenObjectsByConn((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setSelectedConnId((prev) => (prev === id ? (updated[0]?.id ?? "") : prev));
    notify("info", "已删除数据库连接", target?.name);
  };

  const handleSelectObject = useCallback(
    (
      obj: DbObjectSummaryDto,
      mode: "data" | "structure" = "data",
      opts?: { initialFilter?: string; switchToBrowser?: boolean }
    ) => {
      const cid = activeConnIdRef.current;
      if (!cid) return;
      const key = objectKeyOf(obj);
      const nextNonce = opts?.initialFilter !== undefined ? ++filterNonceRef.current : undefined;
      setOpenObjectsByConn((prev) => {
        const list = prev[cid] ?? [];
        const exists = list.some((t) => t.key === key);
        const updatedList = exists
          ? list.map((t) =>
              t.key === key
                ? {
                    ...t,
                    obj,
                    ...(opts?.initialFilter !== undefined
                      ? { initialFilter: opts.initialFilter, filterNonce: nextNonce }
                      : {}),
                  }
                : t
            )
          : [
              ...list,
              {
                key,
                obj,
                initialFilter: opts?.initialFilter,
                filterNonce: nextNonce,
              },
            ];
        return { ...prev, [cid]: updatedList };
      });
      setSelectedObjectByConn((prev) => ({ ...prev, [cid]: key }));
      setBrowserSubMode(mode);
      if (opts?.switchToBrowser !== false) {
        setSubTab("browser");
      }
    },
    []
  );

  const handleCloseObjectTab = useCallback((key: string) => {
    const cid = activeConnIdRef.current;
    if (!cid) return;
    setOpenObjectsByConn((prev) => {
      const list = prev[cid] ?? [];
      const next = list.filter((t) => t.key !== key);
      setSelectedObjectByConn((selPrev) => {
        if (selPrev[cid] !== key) return selPrev;
        return { ...selPrev, [cid]: next[next.length - 1]?.key ?? "" };
      });
      return { ...prev, [cid]: next };
    });
    setDirtyObjectKeys((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }, []);

  const handleCloseOtherObjectTabs = useCallback((keepKey: string) => {
    const cid = activeConnIdRef.current;
    if (!cid) return;
    setOpenObjectsByConn((prev) => {
      const list = prev[cid] ?? [];
      return { ...prev, [cid]: list.filter((t) => t.key === keepKey) };
    });
    setSelectedObjectByConn((prev) => ({ ...prev, [cid]: keepKey }));
  }, []);

  const handleObjectDirtyChange = useCallback((key: string, dirty: boolean) => {
    setDirtyObjectKeys((prev) => {
      if (prev.has(key) === dirty) return prev;
      const next = new Set(prev);
      if (dirty) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  const handleOpenQueryWithSql = (sql: string, title = "") => {
    setSeedQuery((prev) => ({ nonce: prev.nonce + 1, text: sql, title }));
    setQueryBottomTab("result");
    setSubTab("query");
  };

  const handleOpenImportTable = (obj: DbObjectSummaryDto) => {
    handleSelectObject(obj, "data");
    setImportNonce((n) => n + 1);
  };

  const handleStructureLoaded = useCallback((structure: DbTableStructureDto) => {
    const cid = activeConnIdRef.current;
    if (!cid) return;
    const key = `${structure.database ?? ""}:${structure.schema ?? ""}:${structure.table}`;
    setStructCacheByConn((prev) => ({
      ...prev,
      [cid]: { ...(prev[cid] ?? {}), [key]: structure },
    }));
  }, []);

  const handleRequestTableAction = (obj: DbObjectSummaryDto, action: "truncate" | "drop") => {
    if (!selectedConn) return;
    const sql =
      action === "truncate"
        ? buildTruncateTableSql(selectedConn.engine, obj.schema, obj.name)
        : buildDropTableSql(selectedConn.engine, obj.schema, obj.name);
    setPendingTableAction({ obj, action, sql });
  };

  const handleConfirmTableAction = async () => {
    if (!pendingTableAction || !selectedConn) return;
    setRunningTableAction(true);
    try {
      await riffwaveApi.dbExecuteQuery(selectedConn.id, pendingTableAction.sql, {
        database: pendingTableAction.obj.database ?? selectedConn.database ?? null,
        maxRows: 1,
      });
      const label = pendingTableAction.action === "truncate" ? "已清空表" : "已删除表";
      notify("success", `${label}：${pendingTableAction.obj.name}`);
      if (pendingTableAction.action === "drop") {
        handleCloseObjectTab(objectKeyOf(pendingTableAction.obj));
      }
      setPendingTableAction(null);
      await loadSchemaAndMetrics(selectedConn.id, false);
    } catch (err) {
      notify("error", "执行表操作失败", err instanceof Error ? err.message : String(err));
    } finally {
      setRunningTableAction(false);
    }
  };

  const availableSchemas = useMemo(() => {
    if (!schemaTree) return [];
    const set = new Set<string>();
    for (const db of schemaTree.databases) {
      for (const sc of db.schemas) {
        if (sc.name) set.add(sc.name);
      }
    }
    return Array.from(set);
  }, [schemaTree]);

  const tabItems: ReadonlyArray<SegmentedTabItem<DbSubTab>> = useMemo(
    () => [
      { id: "overview", label: "概览监控", icon: Activity },
      { id: "browser", label: "数据与结构", icon: Table2, badge: openObjectTabs.length || undefined, badgeTone: "neutral" },
      { id: "query", label: "查询控制台", icon: TerminalSquare },
      ...(isSqlEngine ? ([{ id: "er", label: "ER 关系图", icon: GitFork }] as const) : []),
      { id: "mcp", label: "MCP 服务", icon: PlugZap },
    ],
    [isSqlEngine, openObjectTabs.length]
  );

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
        <>
          <ConnectionsSidebar
            width={sidebarWidth}
            connections={connections}
            selectedConnectionId={selectedConn?.id ?? ""}
            schemaTree={schemaTree}
            loadingSchema={loadingSchema}
            expandingDb={expandingDb}
            savedQueryCount={savedQueries.length}
            selectedObjectKey={selectedObjectKey}
            dirtyObjectKeys={dirtyObjectKeys}
            testingConnId={testingConnId}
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
            onDuplicateConnection={(c) => void handleDuplicateConnection(c)}
            onTestConnection={(c) => void handleQuickTestConnection(c)}
            onDisconnectConnection={(c) => void handleDisconnectConnection(c)}
            onDeleteConnection={handleDeleteConnection}
            onRefreshSchema={() => {
              if (selectedConn) void loadSchemaAndMetrics(selectedConn.id, true);
            }}
            onExpandDatabase={(dbName) => void handleExpandDatabase(dbName)}
            onOpenCreateTable={() => setCreateTableOpen(true)}
            onSelectObject={(obj, mode) => handleSelectObject(obj, mode)}
            onOpenObjectInNewTab={(obj, mode) => handleSelectObject(obj, mode)}
            onOpenQueryWithSql={handleOpenQueryWithSql}
            onOpenImportTable={handleOpenImportTable}
            onRunTableAction={handleRequestTableAction}
            onOpenSavedQueries={() => {
              setQueryBottomTab("saved");
              setSubTab("query");
            }}
            onOpenAuditLog={() => setAuditOpen(true)}
          />
          <Resizable
            orientation="vertical"
            value={sidebarWidth}
            min={210}
            max={440}
            defaultValue={276}
            onChange={setSidebarWidth}
            ariaLabel="调整数据库连接栏宽度"
          />
        </>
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
            <button
              type="button"
              onClick={() => setQuickOpen(true)}
              className="rw-btn py-1 px-2 text-footnote shrink-0"
              title="快速跳转表、视图、查询与连接 (Ctrl+Shift+O)"
            >
              <Search className="w-3.5 h-3.5" />
              <span className="hidden lg:inline">跳转</span>
            </button>
            {selectedConn && subTab !== "mcp" && subTab !== "er" && (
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
            schemaTree={schemaTree}
            liveEvents={mcpEvents}
            onConnectionsUpdated={setConnections}
            onOpenAuditLog={() => setAuditOpen(true)}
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
            isVisible={isWorkspaceVisible}
            metrics={metrics}
            loadingMetrics={loadingMetrics}
            metricsError={metricsError}
            schemaTree={schemaTree}
            onRefresh={() => void loadSchemaAndMetrics(selectedConn.id, true)}
            onTestConnection={() => void handleQuickTestConnection(selectedConn)}
            onOpenQuery={() => setSubTab("query")}
            onOpenQueryWithSql={handleOpenQueryWithSql}
            onOpenBrowser={() => setSubTab("browser")}
            onOpenObject={(obj, mode) => handleSelectObject(obj, mode)}
            onOpenCreateTable={() => setCreateTableOpen(true)}
            onEditConnection={() => {
              setEditingConn(selectedConn);
              setEditorOpen(true);
            }}
          />
        )}

        {subTab === "browser" && selectedConn && (
          <DataBrowserView
            connection={selectedConn}
            isVisible={isWorkspaceVisible}
            schemaTree={schemaTree}
            selectedObject={selectedObject}
            openTabs={openObjectTabs}
            dirtyObjectKeys={dirtyObjectKeys}
            initialSubMode={browserSubMode}
            openImportNonce={importNonce}
            onStructureLoaded={handleStructureLoaded}
            onSelectObject={(obj, mode, opts) => handleSelectObject(obj, mode ?? "data", opts)}
            onCloseTab={handleCloseObjectTab}
            onCloseOtherTabs={handleCloseOtherObjectTabs}
            onDirtyChange={handleObjectDirtyChange}
            onSchemaChanged={() => void loadSchemaAndMetrics(selectedConn.id, false)}
            onOpenCreateTable={() => setCreateTableOpen(true)}
            onNotify={notify}
          />
        )}

        {subTab === "query" && selectedConn && (
          <Suspense
            fallback={
              <div
                className="flex-1 flex items-center justify-center gap-2 text-footnote text-[var(--text-muted)]"
                style={{ backgroundColor: "var(--bg-canvas)" }}
              >
                <Loader2 className="w-4 h-4 animate-spin text-[var(--accent-primary)]" />
                <span>加载 SQL 控制台…</span>
              </div>
            }
          >
            <LazyQueryConsoleView
              connection={selectedConn}
              schemaTree={schemaTree}
              tableStructureCache={structCacheByConn[selectedConn.id] ?? {}}
              savedQueries={savedQueries}
              history={history}
              initialBottomTab={queryBottomTab}
              seedQueryNonce={seedQuery.nonce}
              seedQueryText={seedQuery.text}
              seedQueryTitle={seedQuery.title}
              onStructureLoaded={handleStructureLoaded}
              onRefreshSavedAndHistory={() => void refreshSavedAndHistory(selectedConn.id)}
              onNotify={notify}
            />
          </Suspense>
        )}

        {subTab === "er" && selectedConn && isSqlEngine && (
          <ErDiagramView
            connection={selectedConn}
            schemaTree={schemaTree}
            onStructureLoaded={handleStructureLoaded}
            onOpenTable={(obj, mode) => handleSelectObject(obj, mode)}
            onOpenQueryWithSql={handleOpenQueryWithSql}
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

      {selectedConn && isSqlEngine && (
        <CreateTableModal
          open={createTableOpen}
          connection={selectedConn}
          schemas={availableSchemas}
          defaultDatabase={selectedConn.database}
          onClose={() => setCreateTableOpen(false)}
          onCreated={(obj) => {
            void loadSchemaAndMetrics(selectedConn.id, false);
            handleSelectObject(obj, "data");
          }}
          onNotify={notify}
        />
      )}

      <SqlPreviewModal
        open={Boolean(pendingTableAction)}
        title={
          pendingTableAction?.action === "truncate"
            ? `确认清空表 ${pendingTableAction.obj.name}`
            : `确认删除表 ${pendingTableAction?.obj.name ?? ""}`
        }
        statements={pendingTableAction ? [pendingTableAction.sql] : []}
        busy={runningTableAction}
        onClose={() => setPendingTableAction(null)}
        onConfirm={() => void handleConfirmTableAction()}
      />

      <DbAuditLogModal
        open={auditOpen}
        connections={connections}
        onClose={() => setAuditOpen(false)}
      />

      <DbQuickOpenModal
        open={quickOpen}
        connections={connections}
        schemaTree={schemaTree}
        savedQueries={savedQueries}
        onClose={() => setQuickOpen(false)}
        onSelectObject={(obj, mode) => handleSelectObject(obj, mode)}
        onSelectSavedQuery={(q) => handleOpenQueryWithSql(q.query, q.name)}
        onSelectConnection={(id) => {
          activeConnIdRef.current = id;
          setSelectedConnId(id);
        }}
      />
    </div>
  );
}
