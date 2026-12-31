import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  Activity,
  Copy,
  Database,
  Download,
  Eye,
  FileCode2,
  GitCompareArrows,
  GitFork,
  Loader2,
  Lock,
  PanelLeft,
  PlugZap,
  Plus,
  RefreshCw,
  Search,
  Table2,
  TerminalSquare,
  Wrench,
  X,
} from "lucide-react";
import { Resizable } from "@/components/ui";
import { useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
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
import { CreateDatabaseModal } from "./database/CreateDatabaseModal";
import { CreateTableModal } from "./database/CreateTableModal";
import { DataBrowserView } from "./database/DataBrowserView";
import { DbAuditLogModal } from "./database/DbAuditLogModal";
import { NoConnectionsEmptyState } from "./database/DbEmptyStates";
import { DbMcpServerView } from "./database/DbMcpServerView";
import { DbObjectsGridView } from "./database/DbObjectsGridView";
import { DbOverviewView } from "./database/DbOverviewView";
import { DbQuickOpenModal } from "./database/DbQuickOpenModal";
import { envBadgeStyle, getEngineMeta } from "./database/engineMeta";
import { ErDiagramView } from "./database/ErDiagramView";
import { SchemaCompareModal } from "./database/SchemaCompareModal";
import { SqlDumpModal } from "./database/SqlDumpModal";
import { SqlFileRunnerModal } from "./database/SqlFileRunnerModal";
import { SqlPreviewModal } from "./database/SqlPreviewModal";
import {
  buildDropTableSql,
  buildDuplicateTableSql,
  buildTruncateTableSql,
} from "./database/sqlUtils";
import { TableDesignerView } from "./database/TableDesignerView";

const LazyQueryConsoleView = lazy(() =>
  import("./database/QueryConsoleView").then((m) => ({ default: m.QueryConsoleView }))
);

type ActiveViewKind =
  | { kind: "objects" }
  | { kind: "overview" }
  | { kind: "query" }
  | { kind: "er" }
  | { kind: "mcp" }
  | { kind: "table"; key: string }
  | { kind: "design"; key: string };

const SIDEBAR_WIDTH_KEY = "rw.db.sidebarWidth.v1";

function loadSidebarWidth(): number {
  try {
    const raw = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
    if (Number.isFinite(raw) && raw >= 210 && raw <= 440) return raw;
  } catch {
    // ignore
  }
  return 280;
}

interface DbConnSnapshot {
  schemaTree: DbSchemaTreeDto | null;
  metrics: DbServerMetricsDto | null;
  metricsError: string | null;
  updatedAt: number;
}

export interface OpenObjectTab {
  key: string;
  obj: DbObjectSummaryDto;
  initialFilter?: string;
  filterNonce?: number;
}

export function DatabaseWorkspace() {
  const { isTauri, activeTab, launchpadOpen, sidebarOpen, setSidebarOpen, handoffToAi, notify } = useWorkbench();
  const { tr } = useI18n();
  const isWorkspaceVisible = !launchpadOpen && activeTab === "db";

  const [activeView, setActiveView] = useState<ActiveViewKind>({ kind: "overview" });
  const [objectsDbFilter, setObjectsDbFilter] = useState<string | null>(null);
  const [activeDatabase, setActiveDatabase] = useState<string | null>(null);
  const [erDatabaseNonce, setErDatabaseNonce] = useState(0);
  const [sidebarWidth, setSidebarWidth] = useState<number>(loadSidebarWidth);
  const [browserSubMode, setBrowserSubMode] = useState<"data" | "structure">("data");
  const [importNonce, setImportNonce] = useState(0);
  const [queryMounted, setQueryMounted] = useState(false);
  const [erMounted, setErMounted] = useState(false);

  const [connections, setConnections] = useState<DbConnectionProfileDto[]>([]);
  const [selectedConnId, setSelectedConnId] = useState("");
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingConn, setEditingConn] = useState<DbConnectionProfileDto | null>(null);
  const [initialEngine, setInitialEngine] = useState<DbEngine>("postgres");
  const [createTableOpen, setCreateTableOpen] = useState(false);
  const [createTableDb, setCreateTableDb] = useState<string | null>(null);
  const [createDbOpen, setCreateDbOpen] = useState(false);
  const [dumpModalOpen, setDumpModalOpen] = useState(false);
  const [dumpInitialDatabase, setDumpInitialDatabase] = useState<string | null>(null);
  const [dumpInitialTables, setDumpInitialTables] = useState<DbObjectSummaryDto[] | undefined>(undefined);
  const [sqlRunnerOpen, setSqlRunnerOpen] = useState(false);
  const [sqlRunnerDb, setSqlRunnerDb] = useState("");
  const [compareOpen, setCompareOpen] = useState(false);
  const [auditOpen, setAuditOpen] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [testingConnId, setTestingConnId] = useState<string | null>(null);
  const [expandingDb, setExpandingDb] = useState<string | null>(null);

  const [dupTarget, setDupTarget] = useState<DbObjectSummaryDto | null>(null);
  const [dupName, setDupName] = useState("");
  const [dupIncludeData, setDupIncludeData] = useState(false);
  const [dupBusy, setDupBusy] = useState(false);

  const [schemaTree, setSchemaTree] = useState<DbSchemaTreeDto | null>(null);
  const [loadingSchema, setLoadingSchema] = useState(false);
  const [metrics, setMetrics] = useState<DbServerMetricsDto | null>(null);
  const [loadingMetrics, setLoadingMetrics] = useState(false);
  const [metricsError, setMetricsError] = useState<string | null>(null);

  const [openObjectsByConn, setOpenObjectsByConn] = useState<Record<string, OpenObjectTab[]>>({});
  const [openDesignsByConn, setOpenDesignsByConn] = useState<Record<string, DbObjectSummaryDto[]>>({});
  const [dirtyObjectKeys, setDirtyObjectKeys] = useState<Set<string>>(() => new Set());
  const [dirtyDesignKeys, setDirtyDesignKeys] = useState<Set<string>>(() => new Set());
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
  const [seedQuery, setSeedQuery] = useState<{ nonce: number; text: string; title: string; database?: string }>({ nonce: 0, text: "", title: "" });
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
  const openDesignTabs = useMemo(
    () => (selectedConn ? openDesignsByConn[selectedConn.id] ?? [] : []),
    [openDesignsByConn, selectedConn]
  );

  const activeTableKey = activeView.kind === "table" ? activeView.key : "";
  const selectedObject = useMemo(
    () =>
      activeTableKey
        ? openObjectTabs.find((t) => t.key === activeTableKey)?.obj ?? null
        : openObjectTabs[0]?.obj ?? null,
    [activeTableKey, openObjectTabs]
  );

  useEffect(() => {
    if (activeView.kind === "query") setQueryMounted(true);
    if (activeView.kind === "er" && isSqlEngine) setErMounted(true);
  }, [activeView.kind, isSqlEngine]);

  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(Math.round(sidebarWidth)));
    } catch {
      // ignore
    }
  }, [sidebarWidth]);

  useEffect(() => {
    if (activeView.kind === "er" && selectedConn && !isSqlEngine) {
      setActiveView({ kind: "overview" });
    }
  }, [activeView.kind, isSqlEngine, selectedConn]);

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
        updatedAt: 0,
      };
      const next: DbConnSnapshot = { ...prev, updatedAt: Date.now() };
      if (schemaRes.status === "fulfilled") next.schemaTree = schemaRes.value;
      if (metricsRes.status === "fulfilled") {
        next.metrics = metricsRes.value;
        next.metricsError = null;
      } else {
        const msg = metricsRes.reason instanceof Error ? metricsRes.reason.message : String(metricsRes.reason);
        next.metricsError = msg;
        if (showErrToast && activeConnIdRef.current === connId) {
          notify("warn", tr("采集数据库状态失败", "Failed to fetch database status"), msg);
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
    [isTauri, notify, refreshConnections, tr]
  );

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
        notify("warn", tr(`展开数据库 ${dbName} 失败`, `Failed to expand database ${dbName}`), err instanceof Error ? err.message : String(err));
      } finally {
        setExpandingDb((cur) => (cur === dbName ? null : cur));
      }
    },
    [isTauri, notify, tr]
  );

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
    setObjectsDbFilter(null);
    setActiveDatabase(selectedConn?.database || null);
    // Reset connection-scoped table/design view when switching connections to prevent blank canvas
    setActiveView((cur) =>
      cur.kind === "table" || cur.kind === "design" ? { kind: "overview" } : cur
    );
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
    if (opts?.select !== false) setSelectedConnId(dto.id);
    if (!opts?.silent) {
      notify(
        "success",
        editingConn ? tr("已更新数据库连接", "Database connection updated") : tr("已添加数据库连接", "Database connection added"),
        dto.name
      );
    }
  };

  const handleDuplicateConnection = async (conn: DbConnectionProfileDto) => {
    const copy: DbConnectionProfileDto = {
      ...conn,
      id: `db-${Date.now()}`,
      name: tr(`${conn.name} (副本)`, `${conn.name} (Copy)`),
      lastConnectedAt: null,
      status: "unknown",
    };
    await handleSaveConnection(copy, { select: true, silent: true });
    notify("success", tr("已复制数据库连接", "Database connection duplicated"), copy.name);
  };

  const handleQuickTestConnection = async (conn: DbConnectionProfileDto) => {
    setTestingConnId(conn.id);
    try {
      const res = await riffwaveApi.dbTestConnection(conn.id);
      if (res.ok) notify("success", tr(`连接成功 (${res.latencyMs} ms)`, `Connected (${res.latencyMs} ms)`), res.serverVersion || conn.name);
      else notify("error", tr(`连接失败：${conn.name}`, `Connection failed: ${conn.name}`), res.error || tr("请检查网络或认证信息", "Check network or credentials"));
      await refreshConnections();
    } catch (err) {
      notify("error", tr("测试连接失败", "Connection test failed"), err instanceof Error ? err.message : String(err));
    } finally {
      setTestingConnId(null);
    }
  };

  const handleDisconnectConnection = async (conn: DbConnectionProfileDto) => {
    try {
      await riffwaveApi.dbDisconnect(conn.id);
      notify("info", tr(`已断开连接：${conn.name}`, `Disconnected: ${conn.name}`));
      await refreshConnections();
    } catch (err) {
      notify("error", tr("断开连接失败", "Disconnect failed"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteConnection = async (id: string) => {
    const target = connections.find((c) => c.id === id);
    const updated = await riffwaveApi.dbDeleteConnection(id);
    cacheRef.current.delete(id);
    setConnections(updated);
    setOpenObjectsByConn((prev) => { const n = { ...prev }; delete n[id]; return n; });
    setOpenDesignsByConn((prev) => { const n = { ...prev }; delete n[id]; return n; });
    setSelectedConnId((prev) => (prev === id ? (updated[0]?.id ?? "") : prev));
    notify("info", tr("已删除数据库连接", "Database connection deleted"), target?.name);
  };

  const handleSelectObject = useCallback(
    (
      obj: DbObjectSummaryDto,
      mode: "data" | "structure" = "data",
      opts?: { initialFilter?: string; switchToBrowser?: boolean }
    ) => {
      const cid = activeConnIdRef.current;
      if (!cid) return;
      if (obj.database) setActiveDatabase(obj.database);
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
          : [...list, { key, obj, initialFilter: opts?.initialFilter, filterNonce: nextNonce }];
        return { ...prev, [cid]: updatedList };
      });
      setBrowserSubMode(mode);
      if (opts?.switchToBrowser !== false) {
        setActiveView({ kind: "table", key });
      }
    },
    []
  );

  const handleOpenDesignTable = useCallback((obj: DbObjectSummaryDto) => {
    const cid = activeConnIdRef.current;
    if (!cid) return;
    if (obj.database) setActiveDatabase(obj.database);
    const key = objectKeyOf(obj);
    setOpenDesignsByConn((prev) => {
      const list = prev[cid] ?? [];
      if (list.some((o) => objectKeyOf(o) === key)) return prev;
      return { ...prev, [cid]: [...list, obj] };
    });
    setActiveView({ kind: "design", key });
  }, []);

  const handleCloseObjectTab = useCallback((key: string) => {
    const cid = activeConnIdRef.current;
    if (!cid) return;
    setOpenObjectsByConn((prev) => {
      const list = prev[cid] ?? [];
      const next = list.filter((t) => t.key !== key);
      setActiveView((cur) =>
        cur.kind === "table" && cur.key === key
          ? next.length > 0
            ? { kind: "table", key: next[next.length - 1].key }
            : { kind: "objects" }
          : cur
      );
      return { ...prev, [cid]: next };
    });
    setDirtyObjectKeys((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }, []);

  const handleCloseDesignTab = useCallback((key: string) => {
    const cid = activeConnIdRef.current;
    if (!cid) return;
    setOpenDesignsByConn((prev) => {
      const list = prev[cid] ?? [];
      const next = list.filter((o) => objectKeyOf(o) !== key);
      setActiveView((cur) =>
        cur.kind === "design" && cur.key === key ? { kind: "objects" } : cur
      );
      return { ...prev, [cid]: next };
    });
    setDirtyDesignKeys((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }, []);

  const handleCloseAllDocTabs = useCallback(() => {
    const cid = activeConnIdRef.current;
    if (!cid) return;
    setOpenObjectsByConn((prev) => ({ ...prev, [cid]: [] }));
    setOpenDesignsByConn((prev) => ({ ...prev, [cid]: [] }));
    setActiveView({ kind: "objects" });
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

  const handleDesignDirtyChange = useCallback((key: string, dirty: boolean) => {
    setDirtyDesignKeys((prev) => {
      if (prev.has(key) === dirty) return prev;
      const next = new Set(prev);
      if (dirty) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  const handleOpenQueryWithSql = (sql: string, title = "", database?: string) => {
    const targetDb = database ?? activeDatabase ?? selectedConn?.database ?? undefined;
    if (database) setActiveDatabase(database);
    setSeedQuery((prev) => ({ nonce: prev.nonce + 1, text: sql, title, database: targetDb }));
    setQueryBottomTab("result");
    setActiveView({ kind: "query" });
  };

  const handleOpenDumpModal = useCallback(
    (scope?: { database?: string; tables?: DbObjectSummaryDto[] }) => {
      const targetDb =
        scope?.database ??
        scope?.tables?.[0]?.database ??
        activeDatabase ??
        selectedConn?.database ??
        null;
      if (targetDb) {
        setActiveDatabase(targetDb);
        const node = schemaTree?.databases.find((d) => d.name === targetDb);
        if (node && node.schemas.length === 0) {
          void handleExpandDatabase(targetDb);
        }
      }
      setDumpInitialDatabase(targetDb);
      setDumpInitialTables(scope?.tables);
      setDumpModalOpen(true);
    },
    [activeDatabase, handleExpandDatabase, schemaTree, selectedConn?.database]
  );

  const handleOpenErView = useCallback(
    (dbName?: string) => {
      const targetDb = dbName ?? activeDatabase ?? selectedConn?.database ?? null;
      if (targetDb) {
        setActiveDatabase(targetDb);
        setErDatabaseNonce((n) => n + 1);
        const node = schemaTree?.databases.find((d) => d.name === targetDb);
        if (node && node.schemas.length === 0) {
          void handleExpandDatabase(targetDb);
        }
      }
      setActiveView({ kind: "er" });
    },
    [activeDatabase, handleExpandDatabase, schemaTree, selectedConn?.database]
  );

  const handleOpenCreateTableModal = useCallback(
    (dbName?: string) => {
      const targetDb = dbName ?? activeDatabase ?? selectedConn?.database ?? null;
      if (targetDb) setActiveDatabase(targetDb);
      setCreateTableDb(targetDb);
      setCreateTableOpen(true);
    },
    [activeDatabase, selectedConn?.database]
  );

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
      notify(
        "success",
        pendingTableAction.action === "truncate"
          ? tr(`已清空表：${pendingTableAction.obj.name}`, `Table truncated: ${pendingTableAction.obj.name}`)
          : tr(`已删除表：${pendingTableAction.obj.name}`, `Table dropped: ${pendingTableAction.obj.name}`)
      );
      if (pendingTableAction.action === "drop") {
        handleCloseObjectTab(objectKeyOf(pendingTableAction.obj));
        handleCloseDesignTab(objectKeyOf(pendingTableAction.obj));
      }
      setPendingTableAction(null);
      await loadSchemaAndMetrics(selectedConn.id, false);
    } catch (err) {
      notify("error", tr("执行表操作失败", "Table action failed"), err instanceof Error ? err.message : String(err));
    } finally {
      setRunningTableAction(false);
    }
  };

  const handleOpenDuplicate = (obj: DbObjectSummaryDto) => {
    setDupTarget(obj);
    setDupName(`${obj.name}_copy`);
    setDupIncludeData(false);
  };

  const handleConfirmDuplicate = async () => {
    if (!dupTarget || !selectedConn || !dupName.trim()) return;
    setDupBusy(true);
    try {
      const stmts = buildDuplicateTableSql(selectedConn.engine, dupTarget.schema, dupTarget.name, dupName.trim(), dupIncludeData);
      for (const sql of stmts) {
        await riffwaveApi.dbExecuteQuery(selectedConn.id, sql, {
          database: dupTarget.database ?? selectedConn.database ?? null,
          maxRows: 1,
        });
      }
      notify("success", tr(`已复制表：${dupName.trim()}`, `Table duplicated: ${dupName.trim()}`));
      setDupTarget(null);
      await loadSchemaAndMetrics(selectedConn.id, false);
    } catch (err) {
      notify("error", tr("复制表失败", "Failed to duplicate table"), err instanceof Error ? err.message : String(err));
    } finally {
      setDupBusy(false);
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
            selectedObjectKey={activeTableKey || (activeView.kind === "design" ? activeView.key : "")}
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
            onExpandDatabase={(dbName) => {
              setActiveDatabase(dbName);
              void handleExpandDatabase(dbName);
            }}
            onOpenCreateTable={(dbName) => handleOpenCreateTableModal(dbName)}
            onSelectObject={(obj, mode) => handleSelectObject(obj, mode)}
            onOpenObjectInNewTab={(obj, mode) => handleSelectObject(obj, mode)}
            onOpenDesignTable={handleOpenDesignTable}
            onDuplicateTable={handleOpenDuplicate}
            onDumpSql={handleOpenDumpModal}
            onOpenObjectsGrid={(dbName) => {
              setObjectsDbFilter(dbName ?? null);
              if (dbName) setActiveDatabase(dbName);
              setActiveView({ kind: "objects" });
            }}
            onOpenCreateDatabase={() => setCreateDbOpen(true)}
            onOpenSqlFileRunner={(dbName) => {
              const target = dbName ?? activeDatabase ?? selectedConn?.database ?? "";
              if (target) setActiveDatabase(target);
              setSqlRunnerDb(target);
              setSqlRunnerOpen(true);
            }}
            onOpenEr={(dbName) => handleOpenErView(dbName)}
            onOpenQueryWithSql={handleOpenQueryWithSql}
            onOpenImportTable={handleOpenImportTable}
            onRunTableAction={handleRequestTableAction}
            onOpenSavedQueries={() => {
              setQueryBottomTab("saved");
              setActiveView({ kind: "query" });
            }}
            onOpenAuditLog={() => setAuditOpen(true)}
          />
          <Resizable
            orientation="vertical"
            value={sidebarWidth}
            min={210}
            max={440}
            defaultValue={280}
            onChange={setSidebarWidth}
            ariaLabel={tr("调整数据库连接栏宽度", "Resize connections sidebar")}
          />
        </>
      )}

      <section className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden" style={{ backgroundColor: "var(--bg-canvas)" }}>
        {/* Navicat Main Action Ribbon */}
        <header
          className="h-[42px] px-3 border-b flex items-center justify-between gap-2 shrink-0 overflow-x-auto rw-scroll-x"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-1.5 min-w-0 shrink-0">
            <button
              type="button"
              onClick={() => setSidebarOpen((v) => !v)}
              className="rw-btn rw-btn-ghost p-1.5 shrink-0"
              title={sidebarOpen ? tr("收起连接栏", "Collapse sidebar") : tr("展开连接栏", "Expand sidebar")}
              aria-label={tr("切换数据库连接侧边栏", "Toggle connections sidebar")}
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
                className="flex items-center gap-1.5 min-w-0 px-2 py-1 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] cursor-pointer shrink-0"
              >
                <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: connDot }} />
                <span className="text-body-sm font-semibold text-[var(--text-primary)] truncate max-w-[140px]">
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
              </button>
            ) : (
              <span className="text-body-sm font-medium text-[var(--text-muted)]">DB Studio</span>
            )}
          </div>

          {selectedConn && (
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => setActiveView({ kind: "query" })}
                className="rw-btn py-1 px-2 text-caption shrink-0"
                style={activeView.kind === "query" ? { backgroundColor: "var(--bg-selected)", borderColor: "var(--border-default)", color: "var(--accent-primary)" } : undefined}
              >
                <TerminalSquare className="w-3.5 h-3.5" />
                <span>{tr("查询", "Query")}</span>
              </button>
              {isSqlEngine && !selectedConn.readOnly && (
                <button type="button" onClick={() => handleOpenCreateTableModal()} className="rw-btn py-1 px-2 text-caption shrink-0">
                  <Plus className="w-3.5 h-3.5 text-[var(--status-ok)]" />
                  <span>{tr("新建表", "New Table")}</span>
                </button>
              )}
              {isSqlEngine && (
                <>
                  <button
                    type="button"
                    onClick={() => handleOpenErView()}
                    className="rw-btn py-1 px-2 text-caption shrink-0"
                    style={activeView.kind === "er" ? { backgroundColor: "var(--bg-selected)", borderColor: "var(--border-default)", color: "var(--accent-primary)" } : undefined}
                  >
                    <GitFork className="w-3.5 h-3.5" />
                    <span>{tr("ER 模型", "ER Model")}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleOpenDumpModal()}
                    className="rw-btn py-1 px-2 text-caption shrink-0 hidden md:inline-flex"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>{tr("转储", "Dump")}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => { setSqlRunnerDb(activeDatabase ?? selectedConn.database ?? ""); setSqlRunnerOpen(true); }}
                    className="rw-btn py-1 px-2 text-caption shrink-0 hidden lg:inline-flex"
                  >
                    <FileCode2 className="w-3.5 h-3.5" />
                    <span>{tr("运行 SQL", "Run SQL")}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setCompareOpen(true)}
                    className="rw-btn py-1 px-2 text-caption shrink-0 hidden xl:inline-flex"
                  >
                    <GitCompareArrows className="w-3.5 h-3.5" />
                    <span>{tr("对比", "Compare")}</span>
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => setActiveView({ kind: "overview" })}
                className="rw-btn py-1 px-2 text-caption shrink-0"
                style={activeView.kind === "overview" ? { backgroundColor: "var(--bg-selected)", borderColor: "var(--border-default)", color: "var(--accent-primary)" } : undefined}
              >
                <Activity className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">{tr("监控", "Monitor")}</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveView({ kind: "mcp" })}
                className="rw-btn py-1 px-2 text-caption shrink-0"
                style={activeView.kind === "mcp" ? { backgroundColor: "var(--bg-selected)", borderColor: "var(--border-default)", color: "var(--accent-primary)" } : undefined}
              >
                <PlugZap className="w-3.5 h-3.5" />
                <span className="hidden md:inline">MCP</span>
              </button>
              <button
                type="button"
                onClick={() => setQuickOpen(true)}
                className="rw-btn rw-btn-ghost p-1.5 shrink-0"
                title={tr("快速跳转 (Ctrl+Shift+O)", "Quick Open (Ctrl+Shift+O)")}
                aria-label={tr("快速跳转", "Quick Open")}
              >
                <Search className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                disabled={loadingSchema || loadingMetrics}
                onClick={() => void loadSchemaAndMetrics(selectedConn.id, true)}
                className="rw-btn rw-btn-ghost p-1.5 shrink-0"
                title={tr("刷新连接与 Schema", "Refresh Connection & Schema")}
                aria-label={tr("刷新", "Refresh")}
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingSchema || loadingMetrics ? "animate-spin" : ""}`} />
              </button>
            </div>
          )}
        </header>

        {/* Unified Navicat Multi-Document Tab Strip */}
        {selectedConn && activeView.kind !== "mcp" && (
          <div
            className="h-[32px] px-2 border-b flex items-center justify-between gap-2 shrink-0"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
          >
            <div className="flex items-center gap-1 overflow-x-auto rw-scroll-x min-w-0 flex-1">
              <button
                type="button"
                onClick={() => setActiveView({ kind: "objects" })}
                className="inline-flex items-center gap-1.5 h-[24px] px-2 rounded-[var(--radius-xs)] border text-caption shrink-0 cursor-pointer"
                style={{
                  backgroundColor: activeView.kind === "objects" ? "var(--bg-selected)" : "transparent",
                  borderColor: activeView.kind === "objects" ? "var(--border-default)" : "transparent",
                  color: activeView.kind === "objects" ? "var(--text-primary)" : "var(--text-muted)",
                  fontWeight: activeView.kind === "objects" ? 600 : 500,
                }}
              >
                <Database className="w-3 h-3 text-[var(--accent-primary)]" />
                <span>{tr("对象", "Objects")}{objectsDbFilter ? ` · ${objectsDbFilter}` : ""}</span>
              </button>

              {openObjectTabs.map((t) => {
                const active = activeView.kind === "table" && activeView.key === t.key;
                const dirty = dirtyObjectKeys.has(t.key);
                return (
                  <div
                    key={`tbl-${t.key}`}
                    onMouseDown={(e) => {
                      if (e.button === 1) { e.preventDefault(); handleCloseObjectTab(t.key); }
                    }}
                    className="inline-flex items-center gap-1 h-[24px] px-2 rounded-[var(--radius-xs)] border text-caption shrink-0"
                    style={{
                      backgroundColor: active ? "var(--bg-selected)" : "transparent",
                      borderColor: active ? "var(--border-default)" : "transparent",
                      color: active ? "var(--text-primary)" : "var(--text-muted)",
                    }}
                  >
                    <button
                      type="button"
                      title={t.obj.comment ? `${t.obj.name} — ${t.obj.comment}` : t.obj.name}
                      onClick={() => setActiveView({ kind: "table", key: t.key })}
                      className="inline-flex items-center gap-1.5 cursor-pointer font-mono-code whitespace-nowrap"
                      style={{ fontWeight: active ? 600 : 500 }}
                    >
                      {t.obj.objectType === "view" ? <Eye className="w-3 h-3 text-[var(--accent-violet)]" /> : <Table2 className="w-3 h-3 text-[var(--accent-cyan)]" />}
                      <span>{t.obj.name}</span>
                      {dirty && <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: "var(--accent-primary)" }} />}
                    </button>
                    <button type="button" onClick={() => handleCloseObjectTab(t.key)} className="p-0.5 rounded hover:bg-[var(--bg-hover)] cursor-pointer" aria-label={tr(`关闭 ${t.obj.name}`, `Close ${t.obj.name}`)}>
                      <X className="w-2.5 h-2.5" />
                    </button>
                  </div>
                );
              })}

              {openDesignTabs.map((o) => {
                const key = objectKeyOf(o);
                const active = activeView.kind === "design" && activeView.key === key;
                const dirty = dirtyDesignKeys.has(key);
                return (
                  <div
                    key={`des-${key}`}
                    onMouseDown={(e) => {
                      if (e.button === 1) { e.preventDefault(); handleCloseDesignTab(key); }
                    }}
                    className="inline-flex items-center gap-1 h-[24px] px-2 rounded-[var(--radius-xs)] border text-caption shrink-0"
                    style={{
                      backgroundColor: active ? "var(--bg-selected)" : "transparent",
                      borderColor: active ? "var(--border-default)" : "transparent",
                      color: active ? "var(--text-primary)" : "var(--text-muted)",
                    }}
                  >
                    <button
                      type="button"
                      title={o.comment ? tr(`设计表：${o.name} — ${o.comment}`, `Design: ${o.name} — ${o.comment}`) : tr(`设计表：${o.name}`, `Design: ${o.name}`)}
                      onClick={() => setActiveView({ kind: "design", key })}
                      className="inline-flex items-center gap-1.5 cursor-pointer font-mono-code whitespace-nowrap"
                      style={{ fontWeight: active ? 600 : 500 }}
                    >
                      <Wrench className="w-3 h-3 text-[var(--accent-primary)]" />
                      <span>{tr("设计", "Design")} · {o.name}</span>
                      {dirty && <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: "var(--accent-primary)" }} />}
                    </button>
                    <button type="button" onClick={() => handleCloseDesignTab(key)} className="p-0.5 rounded hover:bg-[var(--bg-hover)] cursor-pointer" aria-label={tr(`关闭设计 ${o.name}`, `Close designer ${o.name}`)}>
                      <X className="w-2.5 h-2.5" />
                    </button>
                  </div>
                );
              })}

              {queryMounted && (
                <button
                  type="button"
                  onClick={() => setActiveView({ kind: "query" })}
                  className="inline-flex items-center gap-1.5 h-[24px] px-2 rounded-[var(--radius-xs)] border text-caption shrink-0 cursor-pointer"
                  style={{
                    backgroundColor: activeView.kind === "query" ? "var(--bg-selected)" : "transparent",
                    borderColor: activeView.kind === "query" ? "var(--border-default)" : "transparent",
                    color: activeView.kind === "query" ? "var(--text-primary)" : "var(--text-muted)",
                    fontWeight: activeView.kind === "query" ? 600 : 500,
                  }}
                >
                  <TerminalSquare className="w-3 h-3 text-[var(--accent-primary)]" />
                  <span>{tr("查询台", "Query Console")}</span>
                </button>
              )}

              {erMounted && isSqlEngine && (
                <button
                  type="button"
                  onClick={() => setActiveView({ kind: "er" })}
                  className="inline-flex items-center gap-1.5 h-[24px] px-2 rounded-[var(--radius-xs)] border text-caption shrink-0 cursor-pointer"
                  style={{
                    backgroundColor: activeView.kind === "er" ? "var(--bg-selected)" : "transparent",
                    borderColor: activeView.kind === "er" ? "var(--border-default)" : "transparent",
                    color: activeView.kind === "er" ? "var(--text-primary)" : "var(--text-muted)",
                    fontWeight: activeView.kind === "er" ? 600 : 500,
                  }}
                >
                  <GitFork className="w-3 h-3 text-[var(--accent-cyan)]" />
                  <span>{tr("ER 模型", "ER Diagram")}</span>
                </button>
              )}
            </div>

            {(openObjectTabs.length > 0 || openDesignTabs.length > 0) && (
              <button
                type="button"
                onClick={handleCloseAllDocTabs}
                className="text-micro text-[var(--text-muted)] hover:text-[var(--text-primary)] px-1.5 py-0.5 rounded hover:bg-[var(--bg-hover)] cursor-pointer shrink-0"
                title={tr("关闭所有表与设计标签", "Close all table & designer tabs")}
              >
                {tr("关闭全部", "Close All")}
              </button>
            )}
          </div>
        )}

        {/* Main Workspace Stage (preserves QueryConsole & ER Canvas state via rw-workspace-pane) */}
        <div className="flex-1 flex flex-col min-h-0 min-w-0 overflow-hidden relative">
          {activeView.kind === "mcp" && (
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

          {activeView.kind !== "mcp" && !selectedConn && (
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

          {activeView.kind === "overview" && selectedConn && (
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
              onOpenQuery={() => setActiveView({ kind: "query" })}
              onOpenQueryWithSql={handleOpenQueryWithSql}
              onOpenBrowser={() => setActiveView({ kind: "objects" })}
              onOpenObject={(obj, mode) => handleSelectObject(obj, mode)}
              onOpenCreateTable={() => setCreateTableOpen(true)}
              onEditConnection={() => {
                setEditingConn(selectedConn);
                setEditorOpen(true);
              }}
            />
          )}

          {activeView.kind === "objects" && selectedConn && (
            <DbObjectsGridView
              connection={selectedConn}
              schemaTree={schemaTree}
              databaseFilter={objectsDbFilter}
              onOpenTable={(obj) => handleSelectObject(obj, "data")}
              onDesignTable={handleOpenDesignTable}
              onDuplicateTable={handleOpenDuplicate}
              onDumpSql={handleOpenDumpModal}
              onTableAction={handleRequestTableAction}
              onCreateTable={(dbName) => handleOpenCreateTableModal(dbName)}
              onOpenEr={(dbName) => handleOpenErView(dbName)}
            />
          )}

          {selectedConn && openObjectTabs.length > 0 && (
            <div
              className={activeView.kind === "table" ? "rw-workspace-pane" : "rw-workspace-pane rw-workspace-pane--inactive"}
              aria-hidden={activeView.kind !== "table" || undefined}
            >
              <DataBrowserView
                connection={selectedConn}
                isVisible={isWorkspaceVisible && activeView.kind === "table"}
                schemaTree={schemaTree}
                selectedObject={selectedObject}
                openTabs={openObjectTabs}
                dirtyObjectKeys={dirtyObjectKeys}
                initialSubMode={browserSubMode}
                openImportNonce={importNonce}
                hideInternalTabs
                onStructureLoaded={handleStructureLoaded}
                onSelectObject={(obj, mode, opts) => handleSelectObject(obj, mode ?? "data", opts)}
                onOpenDesignTable={handleOpenDesignTable}
                onOpenQueryWithSql={handleOpenQueryWithSql}
                onCloseTab={handleCloseObjectTab}
                onDirtyChange={handleObjectDirtyChange}
                onSchemaChanged={() => void loadSchemaAndMetrics(selectedConn.id, false)}
                onOpenCreateTable={() => setCreateTableOpen(true)}
                onNotify={notify}
              />
            </div>
          )}

          {selectedConn &&
            openDesignTabs.map((designObj) => {
              const designKey = objectKeyOf(designObj);
              const isActiveDesign = activeView.kind === "design" && activeView.key === designKey;
              return (
                <div
                  key={`${selectedConn.id}:${designKey}`}
                  className={isActiveDesign ? "rw-workspace-pane" : "rw-workspace-pane rw-workspace-pane--inactive"}
                  aria-hidden={!isActiveDesign || undefined}
                >
                  <TableDesignerView
                    connection={selectedConn}
                    schemaTree={schemaTree}
                    target={designObj}
                    onSaved={() => void loadSchemaAndMetrics(selectedConn.id, false)}
                    onDuplicateTable={handleOpenDuplicate}
                    onDropped={() => {
                      handleCloseObjectTab(designKey);
                      handleCloseDesignTab(designKey);
                    }}
                    onDirtyChange={(dirty) => handleDesignDirtyChange(designKey, dirty)}
                    onNotify={notify}
                  />
                </div>
              );
            })}

          {queryMounted && selectedConn && (
            <div className={activeView.kind === "query" ? "rw-workspace-pane" : "rw-workspace-pane rw-workspace-pane--inactive"} aria-hidden={activeView.kind !== "query" || undefined}>
              <Suspense
                fallback={
                  <div className="flex-1 flex items-center justify-center gap-2 text-footnote text-[var(--text-muted)]" style={{ backgroundColor: "var(--bg-canvas)" }}>
                    <Loader2 className="w-4 h-4 animate-spin text-[var(--accent-primary)]" />
                    <span>{tr("加载 SQL 控制台…", "Loading SQL Console…")}</span>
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
                  seedQueryDatabase={seedQuery.database}
                  onStructureLoaded={handleStructureLoaded}
                  onRefreshSavedAndHistory={() => void refreshSavedAndHistory(selectedConn.id)}
                  onNotify={notify}
                />
              </Suspense>
            </div>
          )}

          {erMounted && selectedConn && isSqlEngine && (
            <div className={activeView.kind === "er" ? "rw-workspace-pane" : "rw-workspace-pane rw-workspace-pane--inactive"} aria-hidden={activeView.kind !== "er" || undefined}>
              <ErDiagramView
                connection={selectedConn}
                schemaTree={schemaTree}
                activeDatabase={activeDatabase}
                databaseNonce={erDatabaseNonce}
                onExpandDatabase={(dbName) => void handleExpandDatabase(dbName)}
                onStructureLoaded={handleStructureLoaded}
                onOpenTable={(obj, mode) => handleSelectObject(obj, mode)}
                onOpenDesignTable={handleOpenDesignTable}
                onOpenQueryWithSql={handleOpenQueryWithSql}
                onNotify={notify}
              />
            </div>
          )}
        </div>
      </section>

      {/* Modals */}
      <ConnectionEditorModal
        open={editorOpen}
        editingConnection={editingConn}
        initialEngine={initialEngine}
        isTauri={isTauri}
        onClose={() => { setEditorOpen(false); setEditingConn(null); }}
        onSave={handleSaveConnection}
        onDelete={handleDeleteConnection}
      />

      {selectedConn && isSqlEngine && (
        <>
          <CreateTableModal
            open={createTableOpen}
            connection={selectedConn}
            schemas={availableSchemas}
            defaultDatabase={createTableDb ?? activeDatabase ?? selectedConn.database}
            onClose={() => setCreateTableOpen(false)}
            onCreated={(obj) => {
              void loadSchemaAndMetrics(selectedConn.id, false);
              handleSelectObject(obj, "data");
            }}
            onNotify={notify}
          />
          <CreateDatabaseModal
            open={createDbOpen}
            connection={selectedConn}
            onClose={() => setCreateDbOpen(false)}
            onCreated={() => void loadSchemaAndMetrics(selectedConn.id, false)}
            onNotify={notify}
          />
          <SqlDumpModal
            open={dumpModalOpen}
            connection={selectedConn}
            schemaTree={schemaTree}
            initialDatabase={dumpInitialDatabase}
            initialTables={dumpInitialTables}
            onClose={() => setDumpModalOpen(false)}
            onNotify={notify}
          />
          <SqlFileRunnerModal
            open={sqlRunnerOpen}
            connection={selectedConn}
            database={sqlRunnerDb || selectedConn.database || ""}
            onClose={() => setSqlRunnerOpen(false)}
            onLoadIntoEditor={(sql, title) => handleOpenQueryWithSql(sql, title)}
            onSendErrorToAi={(sql, errMsg) => {
              handoffToAi({
                id: `diag-db-sql-${Date.now()}`,
                source: "db_query_error",
                severity: "error",
                title: tr(`SQL 脚本执行失败：${selectedConn.name}`, `SQL script failed: ${selectedConn.name}`),
                summary: errMsg,
                createdAt: new Date().toLocaleTimeString(),
                metadata: { engine: selectedConn.engine, database: sqlRunnerDb },
                rawExcerpt: `${sql}\n\nERROR:\n${errMsg}`,
                suggestedPromptZh: tr(
                  "请分析这条 SQL 脚本执行失败的原因并给出修复后的 SQL。",
                  "Analyze why this SQL script failed and provide the fixed SQL."
                ),
              });
            }}
            onFinished={() => void loadSchemaAndMetrics(selectedConn.id, false)}
          />
          <SchemaCompareModal
            open={compareOpen}
            connection={selectedConn}
            schemaTree={schemaTree}
            onOpenQueryWithSql={handleOpenQueryWithSql}
            onClose={() => setCompareOpen(false)}
            onNotify={notify}
          />
        </>
      )}

      {/* Duplicate Table Dialog */}
      {dupTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ backgroundColor: "var(--backdrop-color)" }}
          onPointerDown={() => !dupBusy && setDupTarget(null)}
        >
          <div
            className="w-[420px] max-w-[92vw] rounded-[var(--radius-lg)] border p-4 space-y-3"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)", boxShadow: "var(--shadow-popover)" }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-body-sm font-semibold">
                <Copy className="w-4 h-4 text-[var(--accent-primary)]" />
                {tr(`复制表：${dupTarget.name}`, `Duplicate Table: ${dupTarget.name}`)}
              </div>
              <button type="button" onClick={() => setDupTarget(null)} className="rw-btn rw-btn-ghost p-1"><X className="w-4 h-4" /></button>
            </div>
            <label className="block space-y-1">
              <span className="text-caption text-[var(--text-muted)]">{tr("新表名", "New Table Name")}</span>
              <input autoFocus type="text" value={dupName} onChange={(e) => setDupName(e.target.value)} className="rw-input w-full py-1.5 px-2.5 font-mono-code text-footnote" />
            </label>
            <label className="inline-flex items-center gap-2 text-footnote cursor-pointer">
              <input type="checkbox" checked={dupIncludeData} onChange={(e) => setDupIncludeData(e.target.checked)} />
              {tr("同时复制表内数据（结构 + 数据）", "Copy table data as well (structure + data)")}
            </label>
            <div className="flex justify-end gap-2 pt-2 border-t" style={{ borderColor: "var(--border-subtle)" }}>
              <button type="button" disabled={dupBusy} onClick={() => setDupTarget(null)} className="rw-btn py-1 px-3 text-footnote">{tr("取消", "Cancel")}</button>
              <button type="button" disabled={dupBusy || !dupName.trim()} onClick={() => void handleConfirmDuplicate()} className="rw-btn rw-btn-primary py-1 px-4 text-footnote">
                {dupBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                {tr("确认复制", "Duplicate")}
              </button>
            </div>
          </div>
        </div>
      )}

      <SqlPreviewModal
        open={Boolean(pendingTableAction)}
        title={
          pendingTableAction?.action === "truncate"
            ? tr(`确认清空表 ${pendingTableAction.obj.name}`, `Confirm Truncate ${pendingTableAction.obj.name}`)
            : tr(`确认删除表 ${pendingTableAction?.obj.name ?? ""}`, `Confirm Drop ${pendingTableAction?.obj.name ?? ""}`)
        }
        statements={pendingTableAction ? [pendingTableAction.sql] : []}
        busy={runningTableAction}
        onClose={() => setPendingTableAction(null)}
        onConfirm={() => void handleConfirmTableAction()}
      />

      <DbAuditLogModal open={auditOpen} connections={connections} onClose={() => setAuditOpen(false)} />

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
