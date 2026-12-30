import { Database, Lock, Plus, ShieldCheck } from "lucide-react";
import { useI18n } from "@/lib/i18n";

interface NoConnectionsEmptyStateProps {
  onAddConnection: () => void;
  onQuickAddSqlite: () => void;
}

export function NoConnectionsEmptyState({
  onAddConnection,
  onQuickAddSqlite,
}: NoConnectionsEmptyStateProps) {
  const { tr } = useI18n();
  return (
    <div className="flex-1 flex items-center justify-center p-6 min-h-0 overflow-y-auto rw-scroll">
      <div
        className="w-full max-w-[480px] rounded-[var(--radius-lg)] border p-6 text-center space-y-5"
        style={{
          backgroundColor: "var(--bg-elevated)",
          borderColor: "var(--border-subtle)",
          boxShadow: "var(--shadow-card)",
        }}
      >
        <div
          className="w-11 h-11 rounded-[var(--radius-md)] border mx-auto flex items-center justify-center"
          style={{
            backgroundColor: "var(--bg-inset)",
            borderColor: "var(--border-default)",
          }}
        >
          <Database className="w-5 h-5 text-[var(--accent-primary)]" />
        </div>

        <div className="space-y-1.5">
          <h2 className="text-title font-semibold text-[var(--text-primary)] m-0">
            {tr("添加第一个数据库连接", "Add Your First Database Connection")}
          </h2>
          <p className="text-body-sm text-[var(--text-secondary)] leading-relaxed m-0">
            {tr(
              "基于纯 Rust 异步驱动直连 PostgreSQL、MySQL、MariaDB、SQLite、SQL Server、ClickHouse、Redis 与 MongoDB，零 OpenSSL 依赖、秒开低内存。",
              "Connect directly to PostgreSQL, MySQL, MariaDB, SQLite, SQL Server, ClickHouse, Redis, and MongoDB via pure-Rust async drivers—zero OpenSSL dependencies, instant startup, low memory."
            )}
          </p>
        </div>

        <div
          className="rounded-[var(--radius-sm)] border px-3.5 py-2.5 text-left space-y-1.5 text-footnote text-[var(--text-muted)]"
          style={{
            backgroundColor: "var(--bg-inset)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <div className="flex items-center gap-2">
            <Lock className="w-3.5 h-3.5 text-[var(--status-ok)] shrink-0" />
            <span>
              {tr(
                "连接密码 AES-256-GCM 加密落盘，支持直接复用 Ops SSH 隧道",
                "Credentials encrypted at rest with AES-256-GCM; reuses Ops SSH tunnels"
              )}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-3.5 h-3.5 text-[var(--accent-cyan)] shrink-0" />
            <span>
              {tr(
                "内置只读安全闸门、防误删护航、SQL 审计链与 DB MCP Server",
                "Built-in read-only safety gate, destructive-query guard, SQL audit chain & DB MCP Server"
              )}
            </span>
          </div>
        </div>

        <div className="flex items-center justify-center gap-2.5 flex-wrap pt-1">
          <button
            type="button"
            onClick={onAddConnection}
            className="rw-btn rw-btn-primary px-4 py-2 text-body-sm"
          >
            <Plus className="w-4 h-4" />
            {tr("添加数据库连接", "Add Connection")}
          </button>
          <button
            type="button"
            onClick={onQuickAddSqlite}
            className="rw-btn px-3.5 py-2 text-body-sm"
          >
            <Database className="w-3.5 h-3.5" />
            {tr("打开本地 SQLite", "Open Local SQLite")}
          </button>
        </div>
      </div>
    </div>
  );
}
