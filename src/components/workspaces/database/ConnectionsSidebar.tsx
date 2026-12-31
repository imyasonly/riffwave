import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/lib/i18n";
import {
  Activity,
  Bookmark,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  Database,
  Edit3,
  Eye,
  FolderKanban,
  Loader2,
  Lock,
  Pin,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Table2,
  TerminalSquare,
  Trash2,
  Unplug,
  Upload,
  Wrench,
  X,
} from "lucide-react";
import type {
  DbConnectionProfileDto,
  DbObjectSummaryDto,
  DbSchemaTreeDto,
} from "@/types/riffwave";
import { envBadgeStyle, getEngineMeta } from "./engineMeta";
import { formatCompactCount, formatQualifiedTable } from "./sqlUtils";

interface ConnectionsSidebarProps {
  width?: number;
  connections: DbConnectionProfileDto[];
  selectedConnectionId: string;
  schemaTree: DbSchemaTreeDto | null;
  loadingSchema: boolean;
  expandingDb?: string | null;
  savedQueryCount: number;
  selectedObjectKey: string;
  dirtyObjectKeys?: Set<string>;
  testingConnId?: string | null;
  onSelectConnection: (id: string) => void;
  onOpenAddConnection: () => void;
  onOpenEditConnection: (conn: DbConnectionProfileDto) => void;
  onDuplicateConnection?: (conn: DbConnectionProfileDto) => void;
  onTestConnection?: (conn: DbConnectionProfileDto) => void;
  onDisconnectConnection?: (conn: DbConnectionProfileDto) => void;
  onDeleteConnection: (id: string) => Promise<void>;
  onRefreshSchema: () => void;
  onExpandDatabase?: (dbName: string) => void;
  onOpenCreateTable?: (databaseName?: string) => void;
  onSelectObject: (obj: DbObjectSummaryDto, mode?: "data" | "structure") => void;
  onOpenObjectInNewTab?: (obj: DbObjectSummaryDto, mode?: "data" | "structure") => void;
  onOpenDesignTable?: (obj: DbObjectSummaryDto) => void;
  onDuplicateTable?: (obj: DbObjectSummaryDto) => void;
  onDumpSql?: (scope?: { database?: string; tables?: DbObjectSummaryDto[] }) => void;
  onOpenObjectsGrid?: (databaseName?: string) => void;
  onOpenCreateDatabase?: () => void;
  onOpenSqlFileRunner?: (databaseName?: string) => void;
  onOpenEr?: (databaseName?: string) => void;
  onOpenQueryWithSql?: (sql: string, title?: string, database?: string) => void;
  onOpenImportTable?: (obj: DbObjectSummaryDto) => void;
  onRunTableAction?: (obj: DbObjectSummaryDto, action: "truncate" | "drop") => void;
  onOpenSavedQueries: () => void;
  onOpenAuditLog: () => void;
}

const PINNED_STORAGE_KEY = "rw.db.pinnedTables.v1";
const EXPANDED_DBS_KEY = "rw.db.expandedDbs.v1";

function loadPinnedMap(): Record<string, string[]> {
  try {
    const raw = localStorage.getItem(PINNED_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Record<string, string[]>) : {};
  } catch {
    return {};
  }
}

function savePinnedMap(map: Record<string, string[]>) {
  try {
    localStorage.setItem(PINNED_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

function loadExpandedDbsMap(): Record<string, Record<string, boolean>> {
  try {
    const raw = localStorage.getItem(EXPANDED_DBS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, Record<string, boolean>>)
      : {};
  } catch {
    return {};
  }
}

function saveExpandedDbsMap(map: Record<string, Record<string, boolean>>) {
  try {
    localStorage.setItem(EXPANDED_DBS_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

function statusDotColor(status: string): string {
  if (status === "online") return "var(--status-ok)";
  if (status === "offline") return "var(--status-err)";
  return "var(--text-muted)";
}

export function objectKeyOf(obj: DbObjectSummaryDto, fallbackDb = "", fallbackSchema = ""): string {
  return `${obj.database ?? fallbackDb}:${obj.schema ?? fallbackSchema}:${obj.name}`;
}

export function ConnectionsSidebar({
  width = 276,
  connections,
  selectedConnectionId,
  schemaTree,
  loadingSchema,
  expandingDb = null,
  savedQueryCount,
  selectedObjectKey,
  dirtyObjectKeys,
  testingConnId = null,
  onSelectConnection,
  onOpenAddConnection,
  onOpenEditConnection,
  onDuplicateConnection,
  onTestConnection,
  onDisconnectConnection,
  onDeleteConnection,
  onRefreshSchema,
  onExpandDatabase,
  onOpenCreateTable,
  onSelectObject,
  onOpenObjectInNewTab,
  onOpenDesignTable,
  onDuplicateTable,
  onDumpSql,
  onOpenObjectsGrid,
  onOpenCreateDatabase,
  onOpenSqlFileRunner,
  onOpenEr,
  onOpenQueryWithSql,
  onOpenImportTable,
  onRunTableAction,
  onOpenSavedQueries,
  onOpenAuditLog,
}: ConnectionsSidebarProps) {
  const { tr } = useI18n();
  const [connSearch, setConnSearch] = useState("");
  const [objectSearch, setObjectSearch] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [expandedDbsByConn, setExpandedDbsByConn] = useState<Record<string, Record<string, boolean>>>(
    loadExpandedDbsMap
  );
  const [expandedSchemasByConn, setExpandedSchemasByConn] = useState<Record<string, Record<string, boolean>>>({});
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [pinnedMap, setPinnedMap] = useState<Record<string, string[]>>(loadPinnedMap);
  const [objMenu, setObjMenu] = useState<{ x: number; y: number; obj: DbObjectSummaryDto; key: string } | null>(null);
  const [dbMenu, setDbMenu] = useState<{ x: number; y: number; dbName: string } | null>(null);
  const objMenuRef = useRef<HTMLDivElement>(null);
  const dbMenuRef = useRef<HTMLDivElement>(null);
  const [objMenuPos, setObjMenuPos] = useState<{ left: number; top: number } | null>(null);
  const [dbMenuPos, setDbMenuPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!objMenu) {
      setObjMenuPos(null);
      return;
    }
    const rect = objMenuRef.current?.getBoundingClientRect();
    const w = rect?.width || 216;
    const h = rect?.height || 460;
    const pad = 8;
    setObjMenuPos({
      left: Math.max(pad, Math.min(objMenu.x, window.innerWidth - w - pad)),
      top: Math.max(pad, Math.min(objMenu.y, window.innerHeight - h - pad)),
    });
  }, [objMenu]);

  useLayoutEffect(() => {
    if (!dbMenu) {
      setDbMenuPos(null);
      return;
    }
    const rect = dbMenuRef.current?.getBoundingClientRect();
    const w = rect?.width || 208;
    const h = rect?.height || 300;
    const pad = 8;
    setDbMenuPos({
      left: Math.max(pad, Math.min(dbMenu.x, window.innerWidth - w - pad)),
      top: Math.max(pad, Math.min(dbMenu.y, window.innerHeight - h - pad)),
    });
  }, [dbMenu]);

  useEffect(() => {
    if (!objMenu && !dbMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setObjMenu(null);
        setDbMenu(null);
      }
    };
    const onDown = () => {
      setObjMenu(null);
      setDbMenu(null);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [dbMenu, objMenu]);

  const filteredConns = useMemo(() => {
    const q = connSearch.trim().toLowerCase();
    if (!q) return connections;
    return connections.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.engine.toLowerCase().includes(q) ||
        c.host.toLowerCase().includes(q) ||
        (c.group ?? "").toLowerCase().includes(q)
    );
  }, [connections, connSearch]);

  const hasGroups = useMemo(
    () => filteredConns.some((c) => Boolean(c.group && c.group.trim())),
    [filteredConns]
  );

  const groupedConns = useMemo(() => {
    if (!hasGroups) return [{ group: "", items: filteredConns }];
    const map = new Map<string, DbConnectionProfileDto[]>();
    for (const c of filteredConns) {
      const g = c.group?.trim() || tr("未分组", "Ungrouped");
      const arr = map.get(g) ?? [];
      arr.push(c);
      map.set(g, arr);
    }
    return Array.from(map.entries()).map(([group, items]) => ({ group, items }));
  }, [filteredConns, hasGroups, tr]);

  const activeConn = useMemo(
    () => connections.find((c) => c.id === selectedConnectionId) ?? null,
    [connections, selectedConnectionId]
  );

  const pinnedKeys = useMemo(
    () => (activeConn ? pinnedMap[activeConn.id] ?? [] : []),
    [activeConn, pinnedMap]
  );

  const togglePin = (key: string) => {
    if (!activeConn) return;
    setPinnedMap((prev) => {
      const cur = prev[activeConn.id] ?? [];
      const next = cur.includes(key) ? cur.filter((k) => k !== key) : [key, ...cur];
      const updated = { ...prev, [activeConn.id]: next };
      savePinnedMap(updated);
      return updated;
    });
  };

  const pinnedObjects = useMemo(() => {
    if (!schemaTree || pinnedKeys.length === 0) return [];
    const lookup = new Map<string, DbObjectSummaryDto>();
    for (const db of schemaTree.databases) {
      for (const sc of db.schemas) {
        for (const obj of [...sc.tables, ...sc.views]) {
          lookup.set(objectKeyOf(obj, db.name, sc.name), obj);
        }
      }
    }
    return pinnedKeys
      .map((k) => (lookup.has(k) ? { key: k, obj: lookup.get(k)! } : null))
      .filter((x): x is { key: string; obj: DbObjectSummaryDto } => x !== null);
  }, [pinnedKeys, schemaTree]);

  const handleConfirmDelete = async (id: string) => {
    setDeletingId(id);
    try {
      await onDeleteConnection(id);
    } finally {
      setDeletingId(null);
      setConfirmDeleteId(null);
    }
  };

  const filteredDatabases = useMemo(() => {
    if (!schemaTree) return [];
    const q = objectSearch.trim().toLowerCase();
    return schemaTree.databases
      .map((db) => {
        if (!q) return db;
        const schemas = db.schemas
          .map((s) => ({
            ...s,
            tables: s.tables.filter(
              (t) =>
                t.name.toLowerCase().includes(q) ||
                (t.comment ?? "").toLowerCase().includes(q)
            ),
            views: s.views.filter(
              (v) =>
                v.name.toLowerCase().includes(q) ||
                (v.comment ?? "").toLowerCase().includes(q)
            ),
          }))
          .filter((s) => s.tables.length > 0 || s.views.length > 0);
        if (schemas.length === 0 && !db.name.toLowerCase().includes(q)) return null;
        return { ...db, schemas };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
  }, [schemaTree, objectSearch]);

  const isSqlConn = activeConn ? getEngineMeta(activeConn.engine).paradigm === "sql" : false;
  const activeExpandedDbs = useMemo(
    () => (activeConn ? expandedDbsByConn[activeConn.id] ?? {} : {}),
    [activeConn, expandedDbsByConn]
  );
  const activeExpandedSchemas = useMemo(
    () => (activeConn ? expandedSchemasByConn[activeConn.id] ?? {} : {}),
    [activeConn, expandedSchemasByConn]
  );
  const anyDbExpanded = useMemo(
    () => filteredDatabases.some((db) => Boolean(activeExpandedDbs[db.name])),
    [activeExpandedDbs, filteredDatabases]
  );

  const setDbExpanded = (connId: string, dbName: string, expanded: boolean) => {
    setExpandedDbsByConn((prev) => {
      const cur = prev[connId] ?? {};
      const nextConn = expanded ? { ...cur, [dbName]: true } : { ...cur };
      if (!expanded) delete nextConn[dbName];
      const updated = { ...prev, [connId]: nextConn };
      saveExpandedDbsMap(updated);
      return updated;
    });
  };

  const toggleAllDatabases = () => {
    if (!activeConn) return;
    if (anyDbExpanded) {
      setExpandedDbsByConn((prev) => {
        const updated = { ...prev, [activeConn.id]: {} };
        saveExpandedDbsMap(updated);
        return updated;
      });
      setExpandedSchemasByConn((prev) => ({ ...prev, [activeConn.id]: {} }));
      return;
    }
    const loadedDbs = filteredDatabases.filter((db) => db.schemas.length > 0);
    if (loadedDbs.length > 0) {
      const nextConn: Record<string, boolean> = {};
      for (const db of loadedDbs) nextConn[db.name] = true;
      setExpandedDbsByConn((prev) => {
        const updated = { ...prev, [activeConn.id]: nextConn };
        saveExpandedDbsMap(updated);
        return updated;
      });
    } else if (filteredDatabases.length > 0) {
      const target = filteredDatabases.find((d) => d.isCurrent) ?? filteredDatabases[0];
      setDbExpanded(activeConn.id, target.name, true);
      onExpandDatabase?.(target.name);
    }
  };

  const renderConnRow = (c: DbConnectionProfileDto) => {
    const active = c.id === selectedConnectionId;
    const meta = getEngineMeta(c.engine);
    const env = envBadgeStyle(c.environment);
    const confirming = confirmDeleteId === c.id;
    const isDeleting = deletingId === c.id;
    const isTesting = testingConnId === c.id;
    return (
      <div
        key={c.id}
        className="group rounded-[var(--radius-sm)] border transition-colors"
        style={{
          backgroundColor: active ? "var(--bg-selected)" : "transparent",
          borderColor: active ? "var(--border-default)" : "transparent",
        }}
      >
        <div className="px-2 py-1.5 space-y-0.5">
          <div className="flex items-center justify-between gap-1">
            <button
              type="button"
              onClick={() => {
                setConfirmDeleteId(null);
                onSelectConnection(c.id);
              }}
              className="flex-1 min-w-0 flex items-center gap-1.5 text-left cursor-pointer"
            >
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{ backgroundColor: statusDotColor(c.status) }}
              />
              <span
                className="text-body-sm truncate"
                style={{
                  color: active ? "var(--text-primary)" : "var(--text-secondary)",
                  fontWeight: active ? 600 : 500,
                }}
              >
                {c.name}
              </span>
            </button>

            {confirming ? (
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  disabled={isDeleting}
                  onClick={() => void handleConfirmDelete(c.id)}
                  className="px-1.5 py-0.5 rounded text-caption font-medium cursor-pointer"
                  style={{ backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }}
                >
                  {isDeleting ? "..." : tr("删", "Del")}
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
              <div className="flex items-center gap-0.5 shrink-0">
                <span
                  className="px-1 rounded text-micro font-mono-code font-semibold group-hover:hidden group-focus-within:hidden"
                  style={{ backgroundColor: env.bg, color: env.fg }}
                >
                  {env.short}
                </span>
                <div className="hidden group-hover:flex group-focus-within:flex items-center gap-0.5">
                  {onTestConnection && (
                    <button
                      type="button"
                      disabled={isTesting}
                      onClick={() => onTestConnection(c)}
                      className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--status-ok)] hover:bg-[var(--status-ok-soft)] cursor-pointer"
                      aria-label={tr(`测试连接 ${c.name}`, `Test connection ${c.name}`)}
                      title={tr("测试连通性", "Test Connection")}
                    >
                      {isTesting ? <Loader2 className="w-3 h-3 animate-spin" /> : <Activity className="w-3 h-3" />}
                    </button>
                  )}
                  {onDisconnectConnection && c.status === "online" && (
                    <button
                      type="button"
                      onClick={() => onDisconnectConnection(c)}
                      className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--status-warn)] hover:bg-[var(--status-warn-soft)] cursor-pointer"
                      aria-label={tr(`断开连接 ${c.name}`, `Disconnect ${c.name}`)}
                      title={tr("断开连接", "Disconnect")}
                    >
                      <Unplug className="w-3 h-3" />
                    </button>
                  )}
                  {onDuplicateConnection && (
                    <button
                      type="button"
                      onClick={() => onDuplicateConnection(c)}
                      className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                      aria-label={tr(`复制连接 ${c.name}`, `Duplicate ${c.name}`)}
                      title={tr("复制连接", "Duplicate Connection")}
                    >
                      <Copy className="w-3 h-3" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onOpenEditConnection(c)}
                    className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                    aria-label={tr(`编辑连接 ${c.name}`, `Edit connection ${c.name}`)}
                    title={tr("编辑连接", "Edit Connection")}
                  >
                    <Edit3 className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteId(c.id)}
                    className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--status-err)] hover:bg-[var(--status-err-soft)] cursor-pointer"
                    aria-label={tr(`删除连接 ${c.name}`, `Delete connection ${c.name}`)}
                    title={tr("删除连接", "Delete Connection")}
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => onSelectConnection(c.id)}
            className="w-full text-left flex items-center justify-between gap-1.5 pl-3.5 cursor-pointer"
          >
            <span className="text-micro font-mono-code text-[var(--text-muted)] truncate">
              {meta.shortName} ·{" "}
              {c.engine === "sqlite"
                ? c.filePath?.split(/[\\/]/).pop() || ":memory:"
                : `${c.host}:${c.port}`}
            </span>
            <span className="flex items-center gap-1 shrink-0 text-micro text-[var(--text-muted)]">
              {c.sshHostId && <span className="font-mono-code text-[var(--accent-cyan)]">SSH</span>}
              {c.readOnly && <Lock className="w-2.5 h-2.5 text-[var(--status-warn)]" />}
            </span>
          </button>
        </div>
      </div>
    );
  };

  return (
    <aside
      className="shrink-0 flex flex-col min-h-0"
      style={{
        width: `${width}px`,
        backgroundColor: "var(--bg-panel)",
      }}
      aria-label={tr("数据库连接与对象浏览器", "Database Connections & Object Explorer")}
    >
      {/* Top Action + Search */}
      <div
        className="p-2.5 border-b space-y-2 shrink-0"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <button
          type="button"
          onClick={onOpenAddConnection}
          className="rw-btn w-full justify-between px-2.5 py-1.5"
          style={{ backgroundColor: "var(--bg-elevated)" }}
        >
          <span className="flex items-center gap-1.5 font-medium">
            <Plus className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
            {tr("添加连接", "New Connection")}
          </span>
          <span className="text-caption font-mono-code tabular-nums text-[var(--text-muted)]">
            {connections.filter((c) => c.status === "online").length}/{connections.length}
          </span>
        </button>

        <div className="relative">
          <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={connSearch}
            onChange={(e) => setConnSearch(e.target.value)}
            placeholder={tr("筛选连接名、分组或主机...", "Filter connections, groups or hosts...")}
            className="rw-input w-full pl-7 pr-7 py-1 text-footnote"
          />
          {connSearch && (
            <button
              type="button"
              onClick={() => setConnSearch("")}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              aria-label={tr("清空连接筛选", "Clear connection filter")}
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>
      </div>

      {/* Connection List (bounded top pane) */}
      <div
        className="max-h-[38%] overflow-y-auto rw-scroll p-2 space-y-1 border-b shrink-0"
        style={{ borderColor: "var(--border-subtle)", overscrollBehavior: "contain" }}
      >
        {filteredConns.length === 0 ? (
          <div className="px-2 py-5 text-center text-caption text-[var(--text-muted)]">
            {connSearch ? tr("没有匹配的连接", "No matching connections") : tr("尚未添加数据库连接", "No connections yet")}
          </div>
        ) : (
          groupedConns.map(({ group, items }) => {
            if (!group) return items.map(renderConnRow);
            const gCollapsed = Boolean(collapsedGroups[group]) && !connSearch.trim();
            return (
              <div key={group} className="space-y-0.5">
                <button
                  type="button"
                  onClick={() =>
                    setCollapsedGroups((prev) => ({ ...prev, [group]: !prev[group] }))
                  }
                  className="w-full px-1.5 py-1 rounded flex items-center justify-between text-micro font-semibold text-[var(--text-muted)] hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  <span className="flex items-center gap-1 truncate">
                    {gCollapsed ? <ChevronRight className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                    <span className="truncate">{group}</span>
                  </span>
                  <span className="font-mono-code tabular-nums">{items.length}</span>
                </button>
                {!gCollapsed && <div className="space-y-0.5">{items.map(renderConnRow)}</div>}
              </div>
            );
          })
        )}
      </div>

      {/* Object / Schema Explorer */}
      <div className="flex-1 flex flex-col min-h-0">
        <div
          className="px-2.5 py-2 flex items-center justify-between gap-2 border-b shrink-0"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <span className="text-caption font-semibold text-[var(--text-secondary)] flex items-center gap-1.5 truncate">
            <FolderKanban className="w-3.5 h-3.5 text-[var(--accent-cyan)] shrink-0" />
            {activeConn ? tr("对象浏览器", "Object Explorer") : "Schema"}
          </span>
          {activeConn && (
            <div className="flex items-center gap-0.5 shrink-0">
              {filteredDatabases.length > 0 && (
                <button
                  type="button"
                  onClick={toggleAllDatabases}
                  className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                  aria-label={anyDbExpanded ? tr("折叠全部数据库", "Collapse all databases") : tr("展开已加载数据库", "Expand loaded databases")}
                  title={anyDbExpanded ? tr("折叠全部数据库", "Collapse all databases") : tr("展开已加载数据库", "Expand loaded databases")}
                >
                  {anyDbExpanded ? (
                    <ChevronsDownUp className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronsUpDown className="w-3.5 h-3.5" />
                  )}
                </button>
              )}
              {isSqlConn && !activeConn.readOnly && onOpenCreateTable && (
                <button
                  type="button"
                  onClick={() => onOpenCreateTable()}
                  className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--accent-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                  aria-label={tr("新建数据表", "Create table")}
                  title={tr("可视化新建数据表", "Visual Create Table")}
                >
                  <Plus className="w-3.5 h-3.5" />
                </button>
              )}
              <button
                type="button"
                onClick={onRefreshSchema}
                disabled={loadingSchema}
                className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                aria-label={tr("刷新对象树", "Refresh object tree")}
                title={tr("刷新对象树", "Refresh Object Tree")}
              >
                <RefreshCw className={`w-3 h-3 ${loadingSchema ? "animate-spin" : ""}`} />
              </button>
            </div>
          )}
        </div>

        {activeConn && (
          <div className="px-2 py-1.5 shrink-0">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={objectSearch}
                onChange={(e) => setObjectSearch(e.target.value)}
                placeholder={tr("过滤表 / 视图 / 集合（右键更多）", "Filter tables / views / collections...")}
                className="rw-input w-full py-1 pl-7 pr-7 text-caption"
              />
              {objectSearch && (
                <button
                  type="button"
                  onClick={() => setObjectSearch("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                  aria-label={tr("清空对象筛选", "Clear object filter")}
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          </div>
        )}

        <div
          className="flex-1 min-h-0 overflow-y-auto rw-scroll px-1.5 pb-2 space-y-1"
          style={{ overscrollBehavior: "contain" }}
        >
          {/* Pinned Objects Section */}
          {activeConn && pinnedObjects.length > 0 && !objectSearch.trim() && (
            <div className="pb-1.5 mb-1.5 border-b space-y-0.5" style={{ borderColor: "var(--border-subtle)" }}>
              <div className="px-1.5 py-0.5 text-micro font-semibold text-[var(--text-muted)] flex items-center gap-1">
                <Pin className="w-2.5 h-2.5 text-[var(--accent-primary)]" />
                {tr(`常用置顶 (${pinnedObjects.length})`, `Pinned (${pinnedObjects.length})`)}
              </div>
              {pinnedObjects.map(({ key, obj }) => {
                const activeObj = key === selectedObjectKey;
                const isDirty = dirtyObjectKeys?.has(key);
                return (
                  <button
                    key={`pin-${key}`}
                    type="button"
                    title={obj.comment ? `${obj.name}\n${obj.comment}` : obj.name}
                    onClick={() => onSelectObject(obj, "data")}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setDbMenu(null);
                      setObjMenu({ x: e.clientX, y: e.clientY, obj, key });
                    }}
                    className="w-full px-2 py-1 rounded-[var(--radius-xs)] flex items-center justify-between gap-1.5 text-left text-caption hover:bg-[var(--bg-hover)] cursor-pointer border"
                    style={{
                      backgroundColor: activeObj ? "var(--bg-selected)" : "transparent",
                      borderColor: activeObj ? "var(--border-default)" : "transparent",
                      color: activeObj ? "var(--text-primary)" : "var(--text-secondary)",
                    }}
                  >
                    <span className="flex items-center gap-1.5 min-w-0 flex-1">
                      <Pin className="w-2.5 h-2.5 shrink-0 text-[var(--accent-primary)]" />
                      <span className="truncate font-mono-code shrink-0 max-w-[68%]">{obj.name}</span>
                      {obj.comment && (
                        <span className="truncate text-micro font-normal text-[var(--text-muted)] min-w-0">
                          {obj.comment}
                        </span>
                      )}
                    </span>
                    {isDirty && (
                      <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ backgroundColor: "var(--accent-primary)" }} />
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {!activeConn ? (
            <div className="py-6 text-center text-caption text-[var(--text-muted)]">
              {tr("选择连接后查看库表结构", "Select a connection to browse objects")}
            </div>
          ) : loadingSchema && !schemaTree ? (
            <div className="py-6 text-center text-caption text-[var(--text-muted)]">
              {tr("正在读取 Schema...", "Loading schema...")}
            </div>
          ) : filteredDatabases.length === 0 ? (
            <div className="py-6 text-center text-caption text-[var(--text-muted)]">
              {schemaTree ? tr("无匹配对象", "No matching objects") : tr("点击刷新拉取对象树", "Click refresh to load schema")}
            </div>
          ) : (
            filteredDatabases.map((db) => {
              const hasLoadedSchemas = db.schemas.length > 0;
              const isExpanding = expandingDb === db.name;
              const isSearching = Boolean(objectSearch.trim());
              // Default ALL databases to collapsed so entering a connection never explodes open the tree.
              const isDbExpanded = isSearching || Boolean(activeExpandedDbs[db.name]);
              const collapsed = !isDbExpanded;
              const tableCount = db.schemas.reduce((acc, s) => acc + s.tables.length, 0);
              const viewCount = db.schemas.reduce((acc, s) => acc + s.views.length, 0);
              const objectCount = tableCount + viewCount;
              const countTooltip = hasLoadedSchemas
                ? viewCount > 0
                  ? tr(
                      `共 ${objectCount} 个对象（${tableCount} 张表，${viewCount} 个视图）`,
                      `${objectCount} objects (${tableCount} tables, ${viewCount} views)`
                    )
                  : tr(`共 ${tableCount} 张表`, `${tableCount} tables`)
                : tr("点击展开并加载该库的对象列表", "Click to expand and load objects");
              return (
                <div key={db.name} className="space-y-0.5">
                  <button
                    type="button"
                    aria-expanded={isDbExpanded}
                    title={`${db.name} · ${countTooltip}`}
                    onClick={() => {
                      const nextExpanded = !isDbExpanded;
                      setDbExpanded(activeConn.id, db.name, nextExpanded);
                      if (nextExpanded && !hasLoadedSchemas && onExpandDatabase) {
                        onExpandDatabase(db.name);
                      }
                    }}
                    onDoubleClick={() => onOpenObjectsGrid?.(db.name)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setObjMenu(null);
                      setDbMenu({ x: e.clientX, y: e.clientY, dbName: db.name });
                    }}
                    className="w-full px-1.5 py-1 rounded-[var(--radius-xs)] flex items-center justify-between gap-1 text-caption hover:bg-[var(--bg-hover)] cursor-pointer"
                    style={{
                      color: db.isCurrent ? "var(--text-primary)" : "var(--text-secondary)",
                      fontWeight: db.isCurrent ? 600 : 500,
                    }}
                  >
                    <span className="flex items-center gap-1 min-w-0 truncate">
                      {isExpanding ? (
                        <Loader2 className="w-3 h-3 shrink-0 animate-spin text-[var(--accent-primary)]" />
                      ) : collapsed ? (
                        <ChevronRight className="w-3 h-3 shrink-0" />
                      ) : (
                        <ChevronDown className="w-3 h-3 shrink-0" />
                      )}
                      <Database className="w-3 h-3 shrink-0 text-[var(--accent-primary)]" />
                      <span className="truncate font-mono-code">{db.name}</span>
                    </span>
                    <span
                      title={countTooltip}
                      className="text-micro font-mono-code tabular-nums text-[var(--text-muted)] shrink-0"
                    >
                      {hasLoadedSchemas ? objectCount : tr("点击加载", "Load")}
                    </span>
                  </button>

                  {!collapsed && (
                    <div className="pl-3 space-y-0.5">
                      {!hasLoadedSchemas ? (
                        <div className="px-2 py-1 text-micro text-[var(--text-muted)]">
                          {isExpanding ? tr("正在加载该库对象...", "Loading objects...") : tr("空库或点击展开加载", "Empty or click to load")}
                        </div>
                      ) : (
                        db.schemas.map((schema, schemaIdx) => {
                          const schemaKey = `${db.name}.${schema.name}`;
                          const schemaObjCount = schema.tables.length + schema.views.length;
                          const isMultiSchema = db.schemas.length > 1;
                          const defaultSchemaOpen =
                            !isMultiSchema ||
                            schema.name === "public" ||
                            (db.schemas.length <= 2 && schemaIdx === 0);
                          const isSchemaOpen =
                            isSearching ||
                            !isMultiSchema ||
                            (activeExpandedSchemas[schemaKey] !== undefined
                              ? activeExpandedSchemas[schemaKey]
                              : defaultSchemaOpen);
                          return (
                            <div key={schemaKey} className="space-y-0.5">
                              {isMultiSchema && (
                                <button
                                  type="button"
                                  aria-expanded={isSchemaOpen}
                                  onClick={() =>
                                    setExpandedSchemasByConn((prev) => ({
                                      ...prev,
                                      [activeConn.id]: {
                                        ...(prev[activeConn.id] ?? {}),
                                        [schemaKey]: !isSchemaOpen,
                                      },
                                    }))
                                  }
                                  className="w-full px-1.5 py-0.5 rounded-[var(--radius-xs)] flex items-center justify-between gap-1 text-micro font-mono-code text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)] cursor-pointer"
                                >
                                  <span className="flex items-center gap-1 min-w-0 truncate">
                                    {isSchemaOpen ? (
                                      <ChevronDown className="w-2.5 h-2.5 shrink-0" />
                                    ) : (
                                      <ChevronRight className="w-2.5 h-2.5 shrink-0" />
                                    )}
                                    <span className="truncate">{schema.name}</span>
                                  </span>
                                  <span className="tabular-nums shrink-0">{schemaObjCount}</span>
                                </button>
                              )}
                              {isSchemaOpen &&
                                [...schema.tables, ...schema.views].map((obj) => {
                                  const key = objectKeyOf(obj, db.name, schema.name);
                                  const activeObj = key === selectedObjectKey;
                                  const isView = obj.objectType === "view";
                                  const pinned = pinnedKeys.includes(key);
                                  const isDirty = dirtyObjectKeys?.has(key);
                                  return (
                                    <button
                                      key={key}
                                      type="button"
                                      title={obj.comment ? `${obj.name}\n${obj.comment}` : obj.name}
                                      onClick={() => onSelectObject(obj, "data")}
                                      onContextMenu={(e) => {
                                        e.preventDefault();
                                        setDbMenu(null);
                                        setObjMenu({ x: e.clientX, y: e.clientY, obj, key });
                                      }}
                                      className={`group/obj w-full ${isMultiSchema ? "pl-4 pr-2" : "px-2"} py-1 rounded-[var(--radius-xs)] flex items-center justify-between gap-1.5 text-left text-caption hover:bg-[var(--bg-hover)] cursor-pointer border`}
                                      style={{
                                        backgroundColor: activeObj ? "var(--bg-selected)" : "transparent",
                                        borderColor: activeObj ? "var(--border-default)" : "transparent",
                                        color: activeObj ? "var(--text-primary)" : "var(--text-secondary)",
                                        fontWeight: activeObj ? 600 : 400,
                                      }}
                                    >
                                      <span className="flex items-center gap-1.5 min-w-0 flex-1">
                                        {isView ? (
                                          <Eye className="w-3 h-3 shrink-0 text-[var(--accent-violet)]" />
                                        ) : (
                                          <Table2 className="w-3 h-3 shrink-0 text-[var(--text-muted)]" />
                                        )}
                                        <span
                                          className={`truncate font-mono-code ${obj.comment ? "max-w-[68%] shrink-0" : ""}`}
                                        >
                                          {obj.name}
                                        </span>
                                        {obj.comment && (
                                          <span className="truncate text-micro font-normal text-[var(--text-muted)] min-w-0">
                                            {obj.comment}
                                          </span>
                                        )}
                                      </span>
                                      <span className="flex items-center gap-1 shrink-0">
                                        {isDirty && (
                                          <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: "var(--accent-primary)" }} title={tr("有未提交修改", "Uncommitted changes")} />
                                        )}
                                        {pinned && <Pin className="w-2.5 h-2.5 text-[var(--accent-primary)]" />}
                                        {typeof obj.rowEstimate === "number" && (
                                          <span
                                            title={tr(`估算行数：约 ${obj.rowEstimate.toLocaleString()} 行`, `Estimated rows: ~${obj.rowEstimate.toLocaleString()}`)}
                                            className="text-micro font-mono-code tabular-nums text-[var(--text-muted)]"
                                          >
                                            {formatCompactCount(obj.rowEstimate)}
                                          </span>
                                        )}
                                      </span>
                                    </button>
                                  );
                                })}
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Bottom Quick Entries */}
      <div
        className="p-2.5 border-t space-y-1.5 shrink-0"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <button
          type="button"
          onClick={onOpenSavedQueries}
          className="w-full rounded-[var(--radius-sm)] border px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)] cursor-pointer flex items-center justify-between gap-2"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <span className="flex items-center gap-1.5 text-footnote font-medium text-[var(--text-primary)] truncate">
            <Bookmark className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
            {tr("已保存查询", "Saved Queries")}
          </span>
          <span
            className="text-caption font-mono-code tabular-nums px-1.5 py-0.5 rounded shrink-0"
            style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-secondary)" }}
          >
            {savedQueryCount}
          </span>
        </button>
        <button
          type="button"
          onClick={onOpenAuditLog}
          className="w-full rounded-[var(--radius-sm)] border px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)] cursor-pointer flex items-center justify-between gap-2"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <span className="flex items-center gap-1.5 text-footnote font-medium text-[var(--text-primary)] truncate">
            <ShieldCheck className="w-3.5 h-3.5 text-[var(--status-ok)] shrink-0" />
            {tr("操作审计日志", "Audit Log")}
          </span>
          <span className="text-micro font-mono-code text-[var(--text-muted)]">SHA-256</span>
        </button>
      </div>

      {/* Table / View Right-Click Context Menu (portaled to document.body with dynamic viewport clamping) */}
      {objMenu &&
        activeConn &&
        typeof document !== "undefined" &&
        createPortal(
        <div
          ref={objMenuRef}
          className="fixed w-[212px] max-h-[calc(100vh-16px)] overflow-y-auto rw-scroll rounded-[var(--radius-md)] border p-1.5 z-[120] space-y-0.5 text-caption"
          style={{
            left: `${objMenuPos?.left ?? objMenu.x}px`,
            top: `${objMenuPos?.top ?? objMenu.y}px`,
            visibility: objMenuPos ? "visible" : "hidden",
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-default)",
            boxShadow: "var(--shadow-popover)",
          }}
          onPointerDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          <button
            type="button"
            onClick={() => {
              onSelectObject(objMenu.obj, "data");
              setObjMenu(null);
            }}
            className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer flex items-center gap-2"
          >
            <Table2 className="w-3 h-3 text-[var(--accent-primary)]" />
            {tr("打开数据", "Open Data")}
          </button>
          {onOpenObjectInNewTab && (
            <button
              type="button"
              onClick={() => {
                onOpenObjectInNewTab(objMenu.obj, "data");
                setObjMenu(null);
              }}
              className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              {tr("在新标签打开", "Open in New Tab")}
            </button>
          )}
          {isSqlConn && (
            <>
              {onOpenDesignTable && objMenu.obj.objectType === "table" && (
                <button
                  type="button"
                  onClick={() => {
                    onOpenDesignTable(objMenu.obj);
                    setObjMenu(null);
                  }}
                  className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer flex items-center gap-2 font-medium text-[var(--accent-primary)]"
                >
                  <Wrench className="w-3 h-3" />
                  {tr("设计表", "Design Table")}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  onSelectObject(objMenu.obj, "structure");
                  setObjMenu(null);
                }}
                className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                {tr("查看结构与 DDL", "View Structure & DDL")}
              </button>
              {onDuplicateTable && !activeConn.readOnly && objMenu.obj.objectType === "table" && (
                <button
                  type="button"
                  onClick={() => {
                    onDuplicateTable(objMenu.obj);
                    setObjMenu(null);
                  }}
                  className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer flex items-center gap-2"
                >
                  <Copy className="w-3 h-3" />
                  {tr("复制表...", "Duplicate Table...")}
                </button>
              )}
              {onDumpSql && objMenu.obj.objectType === "table" && (
                <button
                  type="button"
                  onClick={() => {
                    onDumpSql({
                      database: objMenu.obj.database ?? undefined,
                      tables: [objMenu.obj],
                    });
                    setObjMenu(null);
                  }}
                  className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  {tr("转储 SQL 文件...", "Dump SQL File...")}
                </button>
              )}
              {onOpenQueryWithSql && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      const fq = formatQualifiedTable(activeConn.engine, objMenu.obj.schema, objMenu.obj.name);
                      onOpenQueryWithSql(
                        `SELECT *\nFROM ${fq}\nLIMIT 100;\n`,
                        objMenu.obj.name,
                        objMenu.obj.database ?? undefined
                      );
                      setObjMenu(null);
                    }}
                    className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer flex items-center gap-2"
                  >
                    <TerminalSquare className="w-3 h-3 text-[var(--accent-cyan)]" />
                    {tr("生成 SELECT Top 100", "Generate SELECT Top 100")}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const fq = formatQualifiedTable(activeConn.engine, objMenu.obj.schema, objMenu.obj.name);
                      onOpenQueryWithSql(
                        `SELECT COUNT(*) AS total\nFROM ${fq};\n`,
                        `COUNT ${objMenu.obj.name}`,
                        objMenu.obj.database ?? undefined
                      );
                      setObjMenu(null);
                    }}
                    className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer"
                  >
                    {tr("生成 COUNT(*) 查询", "Generate COUNT(*) Query")}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const fq = formatQualifiedTable(activeConn.engine, objMenu.obj.schema, objMenu.obj.name);
                      onOpenQueryWithSql(
                        `INSERT INTO ${fq} () VALUES ();\n`,
                        `INSERT ${objMenu.obj.name}`,
                        objMenu.obj.database ?? undefined
                      );
                      setObjMenu(null);
                    }}
                    className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer"
                  >
                    {tr("生成 INSERT 模板", "Generate INSERT Template")}
                  </button>
                </>
              )}
              {onOpenImportTable && !activeConn.readOnly && objMenu.obj.objectType === "table" && (
                <button
                  type="button"
                  onClick={() => {
                    onOpenImportTable(objMenu.obj);
                    setObjMenu(null);
                  }}
                  className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer flex items-center gap-2"
                >
                  <Upload className="w-3 h-3" />
                  {tr("导入 CSV / JSON", "Import CSV / JSON")}
                </button>
              )}
            </>
          )}
          <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(objMenu.obj.name);
              setObjMenu(null);
            }}
            className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            {tr("复制表名", "Copy Table Name")}
          </button>
          {isSqlConn && (
            <button
              type="button"
              onClick={() => {
                const fq = formatQualifiedTable(activeConn.engine, objMenu.obj.schema, objMenu.obj.name);
                void navigator.clipboard.writeText(fq);
                setObjMenu(null);
              }}
              className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              {tr("复制限定名", "Copy Qualified Name")}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              togglePin(objMenu.key);
              setObjMenu(null);
            }}
            className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer flex items-center gap-2"
          >
            <Pin className="w-3 h-3 text-[var(--accent-primary)]" />
            {pinnedKeys.includes(objMenu.key) ? tr("取消置顶", "Unpin") : tr("置顶常用", "Pin to Top")}
          </button>
          {isSqlConn && !activeConn.readOnly && objMenu.obj.objectType === "table" && onRunTableAction && (
            <>
              <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />
              <button
                type="button"
                onClick={() => {
                  onRunTableAction(objMenu.obj, "truncate");
                  setObjMenu(null);
                }}
                className="w-full px-2 py-1 rounded text-left hover:bg-[var(--status-warn-soft)] text-[var(--status-warn)] cursor-pointer"
              >
                {tr("清空表 (TRUNCATE)", "Truncate Table")}
              </button>
              <button
                type="button"
                onClick={() => {
                  onRunTableAction(objMenu.obj, "drop");
                  setObjMenu(null);
                }}
                className="w-full px-2 py-1 rounded text-left hover:bg-[var(--status-err-soft)] text-[var(--status-err)] cursor-pointer"
              >
                {tr("删除表 (DROP TABLE)", "Drop Table")}
              </button>
            </>
          )}
        </div>,
        document.body
      )}

      {/* Database Right-Click Context Menu (portaled to document.body with dynamic viewport clamping) */}
      {dbMenu &&
        activeConn &&
        typeof document !== "undefined" &&
        createPortal(
        <div
          ref={dbMenuRef}
          className="fixed w-[204px] max-h-[calc(100vh-16px)] overflow-y-auto rw-scroll rounded-[var(--radius-md)] border p-1.5 z-[120] space-y-0.5 text-caption"
          style={{
            left: `${dbMenuPos?.left ?? dbMenu.x}px`,
            top: `${dbMenuPos?.top ?? dbMenu.y}px`,
            visibility: dbMenuPos ? "visible" : "hidden",
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-default)",
            boxShadow: "var(--shadow-popover)",
          }}
          onPointerDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          <div className="px-2 py-1 text-micro font-mono-code font-semibold text-[var(--text-muted)] border-b mb-1 truncate" style={{ borderColor: "var(--border-subtle)" }}>
            {dbMenu.dbName}
          </div>
          {onOpenObjectsGrid && (
            <button type="button" onClick={() => { onOpenObjectsGrid(dbMenu.dbName); setDbMenu(null); }} className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer">
              {tr("查看对象列表", "View Object List")}
            </button>
          )}
          {onOpenQueryWithSql && (
            <button type="button" onClick={() => { onOpenQueryWithSql("", tr(`查询 · ${dbMenu.dbName}`, `Query · ${dbMenu.dbName}`), dbMenu.dbName); setDbMenu(null); }} className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer">
              {tr("新建查询", "New Query")}
            </button>
          )}
          {isSqlConn && !activeConn.readOnly && onOpenCreateTable && (
            <button type="button" onClick={() => { onOpenCreateTable(dbMenu.dbName); setDbMenu(null); }} className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer">
              {tr("新建表...", "New Table...")}
            </button>
          )}
          {isSqlConn && !activeConn.readOnly && onOpenCreateDatabase && (
            <button type="button" onClick={() => { onOpenCreateDatabase(); setDbMenu(null); }} className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer">
              {tr("新建数据库...", "New Database...")}
            </button>
          )}
          {isSqlConn && onOpenEr && (
            <button type="button" onClick={() => { onOpenEr(dbMenu.dbName); setDbMenu(null); }} className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer">
              {tr("逆向 ER 模型", "Reverse ER Diagram")}
            </button>
          )}
          {isSqlConn && onDumpSql && (
            <button type="button" onClick={() => { onDumpSql({ database: dbMenu.dbName }); setDbMenu(null); }} className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer">
              {tr("转储 SQL 文件...", "Dump SQL File...")}
            </button>
          )}
          {isSqlConn && onOpenSqlFileRunner && (
            <button type="button" onClick={() => { onOpenSqlFileRunner(dbMenu.dbName); setDbMenu(null); }} className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer">
              {tr("运行 SQL 文件...", "Run SQL File...")}
            </button>
          )}
          <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />
          <button type="button" onClick={() => { onRefreshSchema(); setDbMenu(null); }} className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer">
            {tr("刷新对象树", "Refresh Object Tree")}
          </button>
        </div>,
        document.body
      )}
    </aside>
  );
}
