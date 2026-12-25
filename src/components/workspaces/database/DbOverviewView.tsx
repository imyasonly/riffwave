import {
  Activity,
  Clock,
  Database,
  HardDrive,
  Play,
  RefreshCw,
  Table2,
  TerminalSquare,
} from "lucide-react";
import { WebPreviewNoticeCard } from "@/components/workspaces/deploy-ops/OpsEmptyStates";
import type {
  DbConnectionProfileDto,
  DbSchemaTreeDto,
  DbServerMetricsDto,
} from "@/types/riffwave";
import { formatDbBytes, formatUptime, getEngineMeta } from "./engineMeta";

interface DbOverviewViewProps {
  connection: DbConnectionProfileDto;
  isTauri: boolean;
  metrics: DbServerMetricsDto | null;
  loadingMetrics: boolean;
  metricsError: string | null;
  schemaTree: DbSchemaTreeDto | null;
  onRefresh: () => void;
  onOpenQuery: () => void;
  onOpenBrowser: () => void;
  onEditConnection: () => void;
}

export function DbOverviewView({
  connection,
  isTauri,
  metrics,
  loadingMetrics,
  metricsError,
  schemaTree,
  onRefresh,
  onOpenQuery,
  onOpenBrowser,
  onEditConnection,
}: DbOverviewViewProps) {
  const meta = getEngineMeta(connection.engine);
  const totalTables =
    schemaTree?.databases.reduce(
      (sum, db) =>
        sum + db.schemas.reduce((s, sc) => s + sc.tables.length + sc.views.length, 0),
      0
    ) ?? 0;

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
          className="rounded-[var(--radius-md)] border px-4 py-3 flex items-center justify-between gap-3 text-footnote"
          style={{
            backgroundColor: "var(--status-err-soft)",
            borderColor: "var(--status-err)",
            color: "var(--status-err)",
          }}
        >
          <span className="min-w-0 break-words">{metricsError}</span>
          <div className="flex items-center gap-2 shrink-0">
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
            多标签 Monaco 编辑器 · Schema 自动补全 · EXPLAIN · 报错一键回传 AI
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
              ? "SCAN 模式搜索、TTL 管理与 String/Hash/List/Set 编辑"
              : connection.engine === "mongodb"
                ? "Filter/Sort 文档查询、JSON 卡片与 CRUD"
                : "分页过滤排序、单元格内联编辑、索引/外键与 DDL"}
          </div>
        </button>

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
      </div>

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
          className="px-4 py-2.5 border-b flex items-center justify-between gap-2"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <h3 className="text-body-sm font-semibold text-[var(--text-primary)] m-0 flex items-center gap-2">
            <Play className="w-3.5 h-3.5 text-[var(--status-ok)]" />
            活跃会话 / Processlist
          </h3>
          <span className="text-caption font-mono-code tabular-nums text-[var(--text-muted)]">
            {metrics?.activeSessions.length ?? 0} 条
          </span>
        </div>

        {!metrics?.activeSessions.length ? (
          <div className="py-8 text-center text-footnote text-[var(--text-muted)]">
            暂无其他活跃会话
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
                  <th scope="col" className="py-2 px-3 font-medium">当前语句</th>
                </tr>
              </thead>
              <tbody>
                {metrics.activeSessions.map((s) => (
                  <tr
                    key={s.id}
                    className="border-b last:border-b-0 text-footnote hover:bg-[var(--bg-hover)]"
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
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
