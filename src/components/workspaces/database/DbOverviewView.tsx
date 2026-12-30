import { Fragment, useEffect, useMemo, useState } from "react";
import {
  Activity,
  Check,
  Clock,
  Copy,
  Database,
  HardDrive,
  Play,
  Plus,
  RefreshCw,
  Search,
  Table2,
  TerminalSquare,
} from "lucide-react";
import { WebPreviewNoticeCard } from "@/components/workspaces/deploy-ops/OpsEmptyStates";
import type {
  DbConnectionProfileDto,
  DbObjectSummaryDto,
  DbSchemaTreeDto,
  DbServerMetricsDto,
} from "@/types/riffwave";
import { formatDbBytes, formatUptime, getEngineMeta } from "./engineMeta";
import { buildKillSessionSql, formatCompactCount } from "./sqlUtils";
import { riffwaveApi } from "@/lib/riffwave-api";

interface DbOverviewViewProps {
  connection: DbConnectionProfileDto;
  isTauri: boolean;
  isVisible?: boolean;
  metrics: DbServerMetricsDto | null;
  loadingMetrics: boolean;
  metricsError: string | null;
  schemaTree: DbSchemaTreeDto | null;
  onRefresh: () => void;
  onTestConnection?: () => void;
  onOpenQuery: () => void;
  onOpenQueryWithSql?: (sql: string, title?: string) => void;
  onOpenBrowser: () => void;
  onOpenObject?: (obj: DbObjectSummaryDto, mode?: "data" | "structure") => void;
  onOpenCreateTable?: () => void;
  onEditConnection: () => void;
}

export function DbOverviewView({
  connection,
  isTauri,
  isVisible = true,
  metrics,
  loadingMetrics,
  metricsError,
  schemaTree,
  onRefresh,
  onTestConnection,
  onOpenQuery,
  onOpenQueryWithSql,
  onOpenBrowser,
  onOpenObject,
  onOpenCreateTable,
  onEditConnection,
}: DbOverviewViewProps) {
  const meta = getEngineMeta(connection.engine);
  const isSql = meta.paradigm === "sql";

  const [sessionSearch, setSessionSearch] = useState("");
  const [autoRefreshSec, setAutoRefreshSec] = useState(0);
  const [expandedSessionId, setExpandedSessionId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [confirmKillId, setConfirmKillId] = useState<string | null>(null);
  const [killingId, setKillingId] = useState<string | null>(null);

  const handleKillSession = async (sessionId: string) => {
    const sql = buildKillSessionSql(connection.engine, sessionId);
    if (!sql || connection.readOnly) return;
    setKillingId(sessionId);
    try {
      await riffwaveApi.dbExecuteQuery(connection.id, sql, { maxRows: 1 });
      setConfirmKillId(null);
      onRefresh();
    } finally {
      setKillingId(null);
    }
  };

  useEffect(() => {
    if (!isVisible || autoRefreshSec <= 0 || !isTauri) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) onRefresh();
    }, autoRefreshSec * 1000);
    return () => window.clearInterval(timer);
  }, [autoRefreshSec, isTauri, isVisible, onRefresh]);

  const allObjects = useMemo(() => {
    const out: DbObjectSummaryDto[] = [];
    if (!schemaTree) return out;
    for (const db of schemaTree.databases) {
      for (const sc of db.schemas) {
        out.push(...sc.tables, ...sc.views);
      }
    }
    return out;
  }, [schemaTree]);

  const totalTables = allObjects.length;

  const topObjects = useMemo(() => {
    return [...allObjects]
      .sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0) || (b.rowEstimate ?? 0) - (a.rowEstimate ?? 0))
      .slice(0, 8);
  }, [allObjects]);

  const filteredSessions = useMemo(() => {
    const list = metrics?.activeSessions ?? [];
    const q = sessionSearch.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (s) =>
        s.user.toLowerCase().includes(q) ||
        s.database.toLowerCase().includes(q) ||
        s.state.toLowerCase().includes(q) ||
        s.query.toLowerCase().includes(q) ||
        s.id.toLowerCase().includes(q)
    );
  }, [metrics?.activeSessions, sessionSearch]);

  const copySql = (id: string, sql: string) => {
    void navigator.clipboard.writeText(sql);
    setCopiedId(id);
    window.setTimeout(() => setCopiedId(null), 1300);
  };

  return (
    <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-5 space-y-5">
      {!isTauri && (
        <WebPreviewNoticeCard
          compact
          featureTitle={`${meta.name} 实时连接与监控`}
          featureDescription="数据库连接池、Schema 探测、SQL 查询与 inline 数据编辑均由纯 Rust 异步驱动执行。当前浏览器预览支持管理连接配置与保存查询，启动 Tauri 桌面端即可直连真实数据库。"
          hostLabel={connection.name}
          onEditHost={onEditConnection}
        />
      )}

      {metricsError && isTauri && (
        <div
          className="rounded-[var(--radius-md)] border px-4 py-3 flex items-center justify-between gap-3 flex-wrap text-footnote"
          style={{
            backgroundColor: "var(--status-err-soft)",
            borderColor: "var(--status-err)",
            color: "var(--status-err)",
          }}
        >
          <span className="min-w-0 break-words">{metricsError}</span>
          <div className="flex items-center gap-2 shrink-0">
            {onTestConnection && (
              <button type="button" onClick={onTestConnection} className="rw-btn py-1 px-2.5 text-caption">
                测试连接
              </button>
            )}
            <button type="button" onClick={onEditConnection} className="rw-btn py-1 px-2.5 text-caption">
              编辑连接
            </button>
            <button type="button" onClick={onRefresh} className="rw-btn py-1 px-2.5 text-caption">
              重试
            </button>
          </div>
        </div>
      )}

      {/* KPI Row */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div
          className="rounded-[var(--radius-md)] border p-4 space-y-1.5"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center justify-between text-caption text-[var(--text-muted)]">
            <span>引擎版本</span>
            <Database className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
          </div>
          <div className="text-body font-semibold text-[var(--text-primary)] truncate" title={metrics?.version}>
            {metrics?.version || (loadingMetrics ? "探测中..." : meta.name)}
          </div>
          <div className="text-micro font-mono-code text-[var(--text-muted)] truncate">
            {connection.latencyMs ? `RTT ${connection.latencyMs} ms` : meta.subtitle}
          </div>
        </div>

        <div
          className="rounded-[var(--radius-md)] border p-4 space-y-1.5"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center justify-between text-caption text-[var(--text-muted)]">
            <span>运行时间</span>
            <Clock className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />
          </div>
          <div className="text-title font-semibold font-mono-code tabular-nums text-[var(--text-primary)]">
            {formatUptime(metrics?.uptimeSeconds)}
          </div>
          <div className="text-micro text-[var(--text-muted)]">
            {metrics?.collectedAt ? `采集于 ${metrics.collectedAt.slice(11, 19)}` : "尚未采集"}
          </div>
        </div>

        <div
          className="rounded-[var(--radius-md)] border p-4 space-y-1.5"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center justify-between text-caption text-[var(--text-muted)]">
            <span>活跃连接数</span>
            <Activity className="w-3.5 h-3.5 text-[var(--status-ok)]" />
          </div>
          <div className="text-title font-semibold font-mono-code tabular-nums text-[var(--text-primary)]">
            {metrics?.activeConnections ?? "—"}
            {metrics?.maxConnections ? (
              <span className="text-footnote font-normal text-[var(--text-muted)]">
                {" "}
                / {metrics.maxConnections}
              </span>
            ) : null}
          </div>
          <div className="text-micro text-[var(--text-muted)]">
            {typeof metrics?.cacheHitRatio === "number"
              ? `缓存命中率 ${metrics.cacheHitRatio}%`
              : `库数 ${metrics?.databaseCount ?? schemaTree?.databases.length ?? "—"}`}
          </div>
        </div>

        <div
          className="rounded-[var(--radius-md)] border p-4 space-y-1.5"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center justify-between text-caption text-[var(--text-muted)]">
            <span>内存 / 存储规模</span>
            <HardDrive className="w-3.5 h-3.5 text-[var(--accent-violet)]" />
          </div>
          <div className="text-title font-semibold font-mono-code tabular-nums text-[var(--text-primary)]">
            {metrics?.memoryUsedBytes ? formatDbBytes(metrics.memoryUsedBytes) : `${totalTables} 对象`}
          </div>
          <div className="text-micro font-mono-code tabular-nums text-[var(--text-muted)]">
            {schemaTree?.databases.length ?? 0} 个数据库 · {totalTables} 个表/集合
          </div>
        </div>
      </div>

      {/* Quick Launchers */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <button
          type="button"
          onClick={onOpenQuery}
          className="rounded-[var(--radius-md)] border p-4 text-left hover:bg-[var(--bg-hover)] transition-colors cursor-pointer space-y-1"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-2 text-body-sm font-semibold text-[var(--text-primary)]">
            <TerminalSquare className="w-4 h-4 text-[var(--accent-primary)]" />
            打开查询控制台
          </div>
          <div className="text-caption text-[var(--text-muted)]">
            可拖拽分栏 · 别名/列自动补全 · AI 写 SQL · 可视化 EXPLAIN
          </div>
        </button>

        <button
          type="button"
          onClick={onOpenBrowser}
          className="rounded-[var(--radius-md)] border p-4 text-left hover:bg-[var(--bg-hover)] transition-colors cursor-pointer space-y-1"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-2 text-body-sm font-semibold text-[var(--text-primary)]">
            <Table2 className="w-4 h-4 text-[var(--accent-cyan)]" />
            {connection.engine === "redis"
              ? "浏览 Redis Keys"
              : connection.engine === "mongodb"
                ? "浏览 MongoDB 集合"
                : "浏览表数据与结构"}
          </div>
          <div className="text-caption text-[var(--text-muted)]">
            {connection.engine === "redis"
              ? "命名空间树、TTL 预设、Hash/List/Set/ZSet 可视化编辑"
              : connection.engine === "mongodb"
                ? "Find/Aggregate 查询、文档增删改克隆与索引查看"
                : "多标签切换、键盘导航、外键跳转、批量删除与克隆"}
          </div>
        </button>

        {isSql && !connection.readOnly && onOpenCreateTable ? (
          <button
            type="button"
            onClick={onOpenCreateTable}
            className="rounded-[var(--radius-md)] border p-4 text-left hover:bg-[var(--bg-hover)] transition-colors cursor-pointer space-y-1"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
          >
            <div className="flex items-center gap-2 text-body-sm font-semibold text-[var(--text-primary)]">
              <Plus className="w-4 h-4 text-[var(--status-ok)]" />
              可视化新建表
            </div>
            <div className="text-caption text-[var(--text-muted)]">
              配置字段、主键、自增与默认值，实时预览方言 DDL 一键建表
            </div>
          </button>
        ) : (
          <button
            type="button"
            onClick={onRefresh}
            disabled={loadingMetrics}
            className="rounded-[var(--radius-md)] border p-4 text-left hover:bg-[var(--bg-hover)] transition-colors cursor-pointer space-y-1"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
          >
            <div className="flex items-center gap-2 text-body-sm font-semibold text-[var(--text-primary)]">
              <RefreshCw className={`w-4 h-4 text-[var(--status-ok)] ${loadingMetrics ? "animate-spin" : ""}`} />
              刷新监控与 Schema
            </div>
            <div className="text-caption text-[var(--text-muted)]">
              重新采集连接池状态、活跃会话与对象统计
            </div>
          </button>
        )}
      </div>

      {/* Top Tables / Collections Quick Access */}
      {topObjects.length > 0 && onOpenObject && (
        <section
          className="rounded-[var(--radius-md)] border p-4 space-y-3"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-body-sm font-semibold text-[var(--text-primary)] m-0">
              {connection.engine === "mongodb" ? "集合速览" : "表与视图速览"}
            </h3>
            <span className="text-micro font-mono-code tabular-nums text-[var(--text-muted)]">
              显示 Top {topObjects.length} / {totalTables}
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
            {topObjects.map((obj) => (
              <button
                key={`${obj.database}:${obj.schema}:${obj.name}`}
                type="button"
                onClick={() => onOpenObject(obj, "data")}
                className="rounded-[var(--radius-sm)] border px-3 py-2 text-left hover:bg-[var(--bg-hover)] transition-colors cursor-pointer space-y-0.5 min-w-0"
                style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono-code text-caption font-medium text-[var(--text-primary)] truncate">
                    {obj.name}
                  </span>
                  {typeof obj.rowEstimate === "number" && (
                    <span className="text-micro font-mono-code tabular-nums text-[var(--text-muted)] shrink-0">
                      {formatCompactCount(obj.rowEstimate)}
                    </span>
                  )}
                </div>
                <div className="text-micro font-mono-code text-[var(--text-muted)] truncate flex items-center justify-between gap-1">
                  <span className="truncate">{obj.schema || obj.database || obj.objectType}</span>
                  {obj.sizeBytes ? <span className="shrink-0">{formatDbBytes(obj.sizeBytes)}</span> : null}
                </div>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* Extra Server Metrics */}
      {metrics?.extra && metrics.extra.length > 0 && (
        <section
          className="rounded-[var(--radius-md)] border p-4 space-y-3"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <h3 className="text-body-sm font-semibold text-[var(--text-primary)] m-0">
            引擎核心状态指标
          </h3>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5">
            {metrics.extra.map(([k, v]) => (
              <div
                key={k}
                className="rounded-[var(--radius-sm)] border px-3 py-2"
                style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
              >
                <div className="text-micro text-[var(--text-muted)]">{k}</div>
                <div className="text-footnote font-mono-code tabular-nums text-[var(--text-primary)] truncate">
                  {v || "—"}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Active Sessions */}
      <section
        className="rounded-[var(--radius-md)] border overflow-hidden"
        style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
      >
        <div
          className="px-4 py-2.5 border-b flex items-center justify-between gap-2 flex-wrap"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <h3 className="text-body-sm font-semibold text-[var(--text-primary)] m-0 flex items-center gap-2">
            <Play className="w-3.5 h-3.5 text-[var(--status-ok)]" />
            活跃会话 / Processlist
            <span className="text-caption font-normal font-mono-code tabular-nums text-[var(--text-muted)]">
              ({filteredSessions.length})
            </span>
          </h3>
          <div className="flex items-center gap-2">
            <div className="relative">
              <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={sessionSearch}
                onChange={(e) => setSessionSearch(e.target.value)}
                placeholder="筛选用户/库/语句..."
                className="rw-input py-0.5 pl-6 pr-2 text-caption w-[160px]"
              />
            </div>
            <select
              value={autoRefreshSec}
              onChange={(e) => setAutoRefreshSec(Number(e.target.value))}
              className="rw-input py-0.5 px-1.5 text-micro font-mono-code"
              title="监控自动刷新"
            >
              <option value={0}>关闭刷新</option>
              <option value={5}>5s</option>
              <option value={15}>15s</option>
            </select>
          </div>
        </div>

        {!filteredSessions.length ? (
          <div className="py-8 text-center text-footnote text-[var(--text-muted)]">
            {sessionSearch ? "没有匹配的活跃会话" : "暂无其他活跃会话"}
          </div>
        ) : (
          <div className="overflow-x-auto rw-scroll">
            <table className="w-full border-collapse text-left min-w-[600px]">
              <caption className="sr-only">当前数据库活跃会话列表</caption>
              <thead>
                <tr
                  className="border-b text-caption text-[var(--text-muted)]"
                  style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
                >
                  <th scope="col" className="py-2 px-3 font-medium">ID</th>
                  <th scope="col" className="py-2 px-3 font-medium">用户</th>
                  <th scope="col" className="py-2 px-3 font-medium">数据库</th>
                  <th scope="col" className="py-2 px-3 font-medium">状态</th>
                  <th scope="col" className="py-2 px-3 font-medium text-right">耗时</th>
                  <th scope="col" className="py-2 px-3 font-medium">当前语句（点击展开）</th>
                </tr>
              </thead>
              <tbody>
                {filteredSessions.map((s) => {
                  const expanded = expandedSessionId === s.id;
                  return (
                    <Fragment key={s.id}>
                      <tr
                        onClick={() => setExpandedSessionId(expanded ? null : s.id)}
                        className="border-b last:border-b-0 text-footnote hover:bg-[var(--bg-hover)] cursor-pointer"
                        style={{ borderColor: "var(--border-subtle)" }}
                      >
                        <td className="py-2 px-3 font-mono-code tabular-nums text-caption text-[var(--text-muted)]">
                          {s.id}
                        </td>
                        <td className="py-2 px-3 font-mono-code text-caption text-[var(--text-primary)]">
                          {s.user || "—"}
                        </td>
                        <td className="py-2 px-3 font-mono-code text-caption text-[var(--text-secondary)]">
                          {s.database || "—"}
                        </td>
                        <td className="py-2 px-3">
                          <span
                            className="rw-badge text-micro font-mono-code"
                            style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-secondary)" }}
                          >
                            {s.state || "active"}
                          </span>
                        </td>
                        <td className="py-2 px-3 font-mono-code tabular-nums text-caption text-[var(--text-muted)] text-right whitespace-nowrap">
                          {typeof s.durationMs === "number" ? `${s.durationMs} ms` : "—"}
                        </td>
                        <td className="py-2 px-3 font-mono-code text-caption text-[var(--text-secondary)] max-w-[340px] truncate selectable">
                          {s.query || "—"}
                        </td>
                      </tr>
                      {expanded && s.query && (
                        <tr className="border-b" style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}>
                          <td colSpan={6} className="p-3 space-y-2">
                            <pre
                              className="m-0 p-2.5 rounded-[var(--radius-xs)] border font-mono-code text-caption whitespace-pre-wrap break-all selectable"
                              style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--code-border)", color: "var(--code-text)" }}
                            >
                              {s.query}
                            </pre>
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  copySql(s.id, s.query);
                                }}
                                className="rw-btn py-0.5 px-2 text-micro"
                              >
                                {copiedId === s.id ? <Check className="w-3 h-3 text-[var(--status-ok)]" /> : <Copy className="w-3 h-3" />}
                                {copiedId === s.id ? "已复制" : "复制 SQL"}
                              </button>
                              {onOpenQueryWithSql && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onOpenQueryWithSql(s.query, `会话 ${s.id}`);
                                  }}
                                  className="rw-btn py-0.5 px-2 text-micro"
                                >
                                  <TerminalSquare className="w-3 h-3" />
                                  在查询台打开
                                </button>
                              )}
                              {!connection.readOnly && buildKillSessionSql(connection.engine, s.id) && (
                                confirmKillId === s.id ? (
                                  <span className="inline-flex items-center gap-1 ml-auto">
                                    <button
                                      type="button"
                                      disabled={killingId === s.id}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void handleKillSession(s.id);
                                      }}
                                      className="rw-btn rw-btn-danger py-0.5 px-2 text-micro"
                                    >
                                      {killingId === s.id ? "终止中..." : "确认终止会话"}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setConfirmKillId(null);
                                      }}
                                      className="rw-btn py-0.5 px-2 text-micro"
                                    >
                                      取消
                                    </button>
                                  </span>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setConfirmKillId(s.id);
                                    }}
                                    className="rw-btn rw-btn-danger py-0.5 px-2 text-micro ml-auto"
                                  >
                                    终止会话 (KILL)
                                  </button>
                                )
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
