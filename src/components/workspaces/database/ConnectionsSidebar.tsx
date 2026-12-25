import { useMemo, useState } from "react";
import {
  Bookmark,
  ChevronDown,
  ChevronRight,
  Database,
  Edit3,
  Eye,
  FolderKanban,
  Lock,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Table2,
  Trash2,
  X,
} from "lucide-react";
import type {
  DbConnectionProfileDto,
  DbObjectSummaryDto,
  DbSchemaTreeDto,
} from "@/types/riffwave";
import { envBadgeStyle, getEngineMeta } from "./engineMeta";

interface ConnectionsSidebarProps {
  connections: DbConnectionProfileDto[];
  selectedConnectionId: string;
  schemaTree: DbSchemaTreeDto | null;
  loadingSchema: boolean;
  savedQueryCount: number;
  selectedObjectKey: string;
  onSelectConnection: (id: string) => void;
  onOpenAddConnection: () => void;
  onOpenEditConnection: (conn: DbConnectionProfileDto) => void;
  onDeleteConnection: (id: string) => Promise<void>;
  onRefreshSchema: () => void;
  onSelectObject: (obj: DbObjectSummaryDto) => void;
  onOpenSavedQueries: () => void;
  onOpenAuditLog: () => void;
}

function statusDotColor(status: string): string {
  if (status === "online") return "var(--status-ok)";
  if (status === "offline") return "var(--status-err)";
  return "var(--text-muted)";
}

export function ConnectionsSidebar({
  connections,
  selectedConnectionId,
  schemaTree,
  loadingSchema,
  savedQueryCount,
  selectedObjectKey,
  onSelectConnection,
  onOpenAddConnection,
  onOpenEditConnection,
  onDeleteConnection,
  onRefreshSchema,
  onSelectObject,
  onOpenSavedQueries,
  onOpenAuditLog,
}: ConnectionsSidebarProps) {
  const [connSearch, setConnSearch] = useState("");
  const [objectSearch, setObjectSearch] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [collapsedDbs, setCollapsedDbs] = useState<Record<string, boolean>>({});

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

  const activeConn = useMemo(
    () => connections.find((c) => c.id === selectedConnectionId) ?? null,
    [connections, selectedConnectionId]
  );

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
            tables: s.tables.filter((t) => t.name.toLowerCase().includes(q)),
            views: s.views.filter((v) => v.name.toLowerCase().includes(q)),
          }))
          .filter((s) => s.tables.length > 0 || s.views.length > 0);
        if (schemas.length === 0 && !db.name.toLowerCase().includes(q)) return null;
        return { ...db, schemas };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
  }, [schemaTree, objectSearch]);

  return (
    <aside
      className="w-[262px] shrink-0 border-r flex flex-col min-h-0"
      style={{
        backgroundColor: "var(--bg-panel)",
        borderColor: "var(--border-subtle)",
      }}
      aria-label="数据库连接与对象浏览器"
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
            添加连接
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
            placeholder="筛选连接名、引擎或主机..."
            className="rw-input w-full pl-7 pr-7 py-1 text-footnote"
          />
          {connSearch && (
            <button
              type="button"
              onClick={() => setConnSearch("")}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              aria-label="清空连接筛选"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>
      </div>

      {/* Connection List (bounded top pane) */}
      <div
        className="max-h-[40%] overflow-y-auto rw-scroll p-2 space-y-1 border-b shrink-0"
        style={{ borderColor: "var(--border-subtle)", overscrollBehavior: "contain" }}
      >
        {filteredConns.length === 0 ? (
          <div className="px-2 py-5 text-center text-caption text-[var(--text-muted)]">
            {connSearch ? "没有匹配的连接" : "尚未添加数据库连接"}
          </div>
        ) : (
          filteredConns.map((c) => {
            const active = c.id === selectedConnectionId;
            const meta = getEngineMeta(c.engine);
            const env = envBadgeStyle(c.environment);
            const confirming = confirmDeleteId === c.id;
            const isDeleting = deletingId === c.id;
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
                          {isDeleting ? "..." : "删"}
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
                      <div className="flex items-center gap-0.5 shrink-0">
                        <span
                          className="px-1 rounded text-micro font-mono-code font-semibold group-hover:hidden group-focus-within:hidden"
                          style={{ backgroundColor: env.bg, color: env.fg }}
                        >
                          {env.short}
                        </span>
                        <div className="hidden group-hover:flex group-focus-within:flex items-center gap-0.5">
                          <button
                            type="button"
                            onClick={() => onOpenEditConnection(c)}
                            className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                            aria-label={`编辑连接 ${c.name}`}
                          >
                            <Edit3 className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(c.id)}
                            className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--status-err)] hover:bg-[var(--status-err-soft)] cursor-pointer"
                            aria-label={`删除连接 ${c.name}`}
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
            {activeConn ? "对象浏览器" : "Schema"}
          </span>
          {activeConn && (
            <button
              type="button"
              onClick={onRefreshSchema}
              disabled={loadingSchema}
              className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
              aria-label="刷新对象树"
            >
              <RefreshCw className={`w-3 h-3 ${loadingSchema ? "animate-spin" : ""}`} />
            </button>
          )}
        </div>

        {activeConn && (
          <div className="px-2 py-1.5 shrink-0">
            <input
              type="text"
              value={objectSearch}
              onChange={(e) => setObjectSearch(e.target.value)}
              placeholder="过滤表 / 视图 / 集合..."
              className="rw-input w-full py-1 px-2 text-caption"
            />
          </div>
        )}

        <div
          className="flex-1 min-h-0 overflow-y-auto rw-scroll px-1.5 pb-2 space-y-1"
          style={{ overscrollBehavior: "contain" }}
        >
          {!activeConn ? (
            <div className="py-6 text-center text-caption text-[var(--text-muted)]">
              选择连接后查看库表结构
            </div>
          ) : loadingSchema && !schemaTree ? (
            <div className="py-6 text-center text-caption text-[var(--text-muted)]">
              正在读取 Schema...
            </div>
          ) : filteredDatabases.length === 0 ? (
            <div className="py-6 text-center text-caption text-[var(--text-muted)]">
              {schemaTree ? "无匹配对象" : "点击刷新拉取对象树"}
            </div>
          ) : (
            filteredDatabases.map((db) => {
              const collapsed = Boolean(collapsedDbs[db.name]) && !objectSearch.trim();
              const objectCount = db.schemas.reduce(
                (acc, s) => acc + s.tables.length + s.views.length,
                0
              );
              return (
                <div key={db.name} className="space-y-0.5">
                  <button
                    type="button"
                    onClick={() =>
                      setCollapsedDbs((prev) => ({ ...prev, [db.name]: !prev[db.name] }))
                    }
                    className="w-full px-1.5 py-1 rounded-[var(--radius-xs)] flex items-center justify-between gap-1 text-caption hover:bg-[var(--bg-hover)] cursor-pointer"
                    style={{
                      color: db.isCurrent ? "var(--text-primary)" : "var(--text-secondary)",
                      fontWeight: db.isCurrent ? 600 : 500,
                    }}
                  >
                    <span className="flex items-center gap-1 min-w-0 truncate">
                      {collapsed ? (
                        <ChevronRight className="w-3 h-3 shrink-0" />
                      ) : (
                        <ChevronDown className="w-3 h-3 shrink-0" />
                      )}
                      <Database className="w-3 h-3 shrink-0 text-[var(--accent-primary)]" />
                      <span className="truncate font-mono-code">{db.name}</span>
                    </span>
                    <span className="text-micro font-mono-code tabular-nums text-[var(--text-muted)]">
                      {objectCount}
                    </span>
                  </button>

                  {!collapsed && (
                    <div className="pl-3 space-y-0.5">
                      {db.schemas.map((schema) => (
                        <div key={`${db.name}.${schema.name}`} className="space-y-0.5">
                          {db.schemas.length > 1 && (
                            <div className="px-1.5 pt-1 text-micro font-mono-code text-[var(--text-muted)]">
                              {schema.name}
                            </div>
                          )}
                          {[...schema.tables, ...schema.views].map((obj) => {
                            const key = `${obj.database ?? db.name}:${obj.schema ?? schema.name}:${obj.name}`;
                            const activeObj = key === selectedObjectKey;
                            const isView = obj.objectType === "view";
                            return (
                              <button
                                key={key}
                                type="button"
                                onClick={() => onSelectObject(obj)}
                                className="w-full px-2 py-1 rounded-[var(--radius-xs)] flex items-center justify-between gap-1.5 text-left text-caption hover:bg-[var(--bg-hover)] cursor-pointer border"
                                style={{
                                  backgroundColor: activeObj ? "var(--bg-selected)" : "transparent",
                                  borderColor: activeObj ? "var(--border-default)" : "transparent",
                                  color: activeObj ? "var(--text-primary)" : "var(--text-secondary)",
                                  fontWeight: activeObj ? 600 : 400,
                                }}
                              >
                                <span className="flex items-center gap-1.5 min-w-0 truncate">
                                  {isView ? (
                                    <Eye className="w-3 h-3 shrink-0 text-[var(--accent-violet)]" />
                                  ) : (
                                    <Table2 className="w-3 h-3 shrink-0 text-[var(--text-muted)]" />
                                  )}
                                  <span className="truncate font-mono-code">{obj.name}</span>
                                </span>
                                {typeof obj.rowEstimate === "number" && (
                                  <span className="text-micro font-mono-code tabular-nums text-[var(--text-muted)] shrink-0">
                                    {obj.rowEstimate}
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      ))}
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
            已保存查询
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
            操作审计日志
          </span>
          <span className="text-micro font-mono-code text-[var(--text-muted)]">SHA-256</span>
        </button>
      </div>
    </aside>
  );
}
