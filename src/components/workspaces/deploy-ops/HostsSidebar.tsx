import { useMemo, useState } from "react";
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Copy,
  Edit3,
  FileCode2,
  Fingerprint,
  KeyRound,
  Loader2,
  Lock,
  Plus,
  Rocket,
  Search,
  Server,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import type { HostProfileDto } from "@/types/riffwave";

interface HostsSidebarProps {
  width?: number;
  hosts: HostProfileDto[];
  selectedHostId: string;
  testingHostId?: string | null;
  recipeCount: number;
  onSelectHost: (hostId: string) => void;
  onOpenAddHost: () => void;
  onOpenEditHost: (host: HostProfileDto) => void;
  onDuplicateHost?: (host: HostProfileDto) => void;
  onTestHost?: (host: HostProfileDto) => void;
  onDeleteHost: (hostId: string) => Promise<void>;
  onOpenImportSshConfig: () => void;
  onOpenAuditLog: () => void;
  onJumpToDeploy: () => void;
}

function statusDotColor(status: HostProfileDto["status"]): string {
  if (status === "online") return "var(--status-ok)";
  if (status === "degraded") return "var(--status-warn)";
  if (status === "offline") return "var(--status-err)";
  return "var(--text-muted)";
}

function statusLabel(status: HostProfileDto["status"]): string {
  if (status === "online") return "在线";
  if (status === "degraded") return "降级";
  if (status === "offline") return "离线";
  return "未测试";
}

export function HostsSidebar({
  width = 256,
  hosts,
  selectedHostId,
  testingHostId = null,
  recipeCount,
  onSelectHost,
  onOpenAddHost,
  onOpenEditHost,
  onDuplicateHost,
  onTestHost,
  onDeleteHost,
  onOpenImportSshConfig,
  onOpenAuditLog,
  onJumpToDeploy,
}: HostsSidebarProps) {
  const [search, setSearch] = useState("");
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const filteredHosts = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return hosts;
    return hosts.filter(
      (h) =>
        h.name.toLowerCase().includes(q) ||
        h.host.toLowerCase().includes(q) ||
        h.username.toLowerCase().includes(q) ||
        (h.group ?? "").toLowerCase().includes(q) ||
        (h.regionTag ?? "").toLowerCase().includes(q)
    );
  }, [hosts, search]);

  const groupedHosts = useMemo(() => {
    const map = new Map<string, HostProfileDto[]>();
    for (const h of filteredHosts) {
      const key = h.group?.trim() || "未分组";
      const list = map.get(key) ?? [];
      list.push(h);
      map.set(key, list);
    }
    return Array.from(map.entries()).sort(([a], [b]) => {
      if (a === "未分组") return 1;
      if (b === "未分组") return -1;
      return a.localeCompare(b, "zh-CN");
    });
  }, [filteredHosts]);

  const showGroupHeaders = groupedHosts.length > 1 || (groupedHosts.length === 1 && groupedHosts[0][0] !== "未分组");

  const handleConfirmDelete = async (hostId: string) => {
    setDeletingId(hostId);
    try {
      await onDeleteHost(hostId);
    } finally {
      setDeletingId(null);
      setConfirmDeleteId(null);
    }
  };

  const renderHostRow = (h: HostProfileDto) => {
    const active = h.id === selectedHostId;
    const confirming = confirmDeleteId === h.id;
    const isDeleting = deletingId === h.id;

    return (
      <div
        key={h.id}
        className="group rounded-[var(--radius-sm)] border transition-colors"
        style={{
          backgroundColor: active ? "var(--bg-selected)" : "transparent",
          borderColor: active ? "var(--border-default)" : "transparent",
        }}
      >
        <div className="px-2.5 py-2 space-y-1">
          <div className="flex items-center justify-between gap-1.5">
            <button
              type="button"
              onClick={() => {
                setConfirmDeleteId(null);
                onSelectHost(h.id);
              }}
              className="flex-1 min-w-0 flex items-center gap-1.5 text-left cursor-pointer"
            >
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{ backgroundColor: statusDotColor(h.status) }}
                title={statusLabel(h.status)}
              />
              <span
                className="text-body-sm truncate"
                style={{
                  color: active ? "var(--text-primary)" : "var(--text-secondary)",
                  fontWeight: active ? 600 : 500,
                }}
              >
                {h.name}
              </span>
            </button>

            {confirming ? (
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  disabled={isDeleting}
                  onClick={() => void handleConfirmDelete(h.id)}
                  className="px-1.5 py-0.5 rounded text-caption font-medium cursor-pointer"
                  style={{
                    backgroundColor: "var(--status-err-soft)",
                    color: "var(--status-err)",
                  }}
                >
                  {isDeleting ? "..." : "确认删"}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDeleteId(null)}
                  className="px-1 py-0.5 rounded text-caption text-[var(--text-muted)] cursor-pointer hover:text-[var(--text-primary)]"
                >
                  取消
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-0.5 shrink-0">
                {typeof h.latencyMs === "number" && h.status === "online" ? (
                  <span
                    className="px-1 py-0.5 rounded text-micro font-mono-code tabular-nums group-hover:hidden group-focus-within:hidden"
                    style={{ backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }}
                  >
                    {h.latencyMs}ms
                  </span>
                ) : (
                  h.regionTag && (
                    <span
                      className="px-1.5 py-0.5 rounded text-micro font-mono-code group-hover:hidden group-focus-within:hidden"
                      style={{
                        backgroundColor: "var(--bg-inset)",
                        color: "var(--text-muted)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      {h.regionTag}
                    </span>
                  )
                )}
                <div className="hidden group-hover:flex group-focus-within:flex items-center gap-0.5">
                  {onTestHost && (
                    <button
                      type="button"
                      disabled={testingHostId === h.id}
                      onClick={() => onTestHost(h)}
                      className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--status-ok)] hover:bg-[var(--status-ok-soft)] cursor-pointer"
                      title="测试连通性"
                      aria-label={`测试主机 ${h.name}`}
                    >
                      {testingHostId === h.id ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Activity className="w-3 h-3" />
                      )}
                    </button>
                  )}
                  {onDuplicateHost && (
                    <button
                      type="button"
                      onClick={() => onDuplicateHost(h)}
                      className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                      title="复制主机"
                      aria-label={`复制主机 ${h.name}`}
                    >
                      <Copy className="w-3 h-3" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onOpenEditHost(h)}
                    className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                    title="编辑主机"
                    aria-label={`编辑主机 ${h.name}`}
                  >
                    <Edit3 className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteId(h.id)}
                    className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--status-err)] hover:bg-[var(--status-err-soft)] cursor-pointer"
                    title="删除主机"
                    aria-label={`删除主机 ${h.name}`}
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => {
              setConfirmDeleteId(null);
              onSelectHost(h.id);
            }}
            className="w-full text-left flex items-center justify-between gap-2 pl-3.5 cursor-pointer"
          >
            <span className="text-caption font-mono-code tabular-nums text-[var(--text-muted)] truncate">
              {h.username}@{h.host}:{h.port}
            </span>
            <span
              className="text-[var(--text-muted)] shrink-0 flex items-center gap-1"
              title={
                h.authKind === "password" || h.authKind === "keyboard_interactive"
                  ? "密码认证"
                  : h.authKind === "agent"
                    ? "SSH Agent 认证"
                    : "SSH 私钥认证"
              }
            >
              {(h.jumpHostIds?.length ?? 0) > 0 && (
                <span
                  className="text-micro font-mono-code tabular-nums text-[var(--accent-cyan)]"
                  title={`经由 ${h.jumpHostIds?.length} 级跳板机跳转`}
                >
                  {(h.jumpHostIds?.length ?? 0) > 1 ? `J×${h.jumpHostIds?.length}` : "J"}
                </span>
              )}
              {h.authKind === "password" || h.authKind === "keyboard_interactive" ? (
                <Lock className="w-3 h-3" />
              ) : h.authKind === "agent" ? (
                <Fingerprint className="w-3 h-3" />
              ) : (
                <KeyRound className="w-3 h-3" />
              )}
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
      aria-label="远程服务器列表"
    >
      {/* Top Action + Import + Search */}
      <div
        className="p-2.5 border-b space-y-2 shrink-0"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onOpenAddHost}
            className="rw-btn flex-1 justify-between px-2.5 py-1.5"
            style={{ backgroundColor: "var(--bg-elevated)" }}
          >
            <span className="flex items-center gap-1.5 font-medium">
              <Plus className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
              添加主机
            </span>
            <span className="text-caption font-mono-code tabular-nums text-[var(--text-muted)]">
              {hosts.filter((h) => h.status === "online").length}/{hosts.length}
            </span>
          </button>
          <button
            type="button"
            onClick={onOpenImportSshConfig}
            className="rw-btn p-1.5 shrink-0"
            style={{ backgroundColor: "var(--bg-elevated)" }}
            title="从 ~/.ssh/config 导入主机"
            aria-label="从 SSH Config 导入主机"
          >
            <FileCode2 className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />
          </button>
        </div>

        <div className="relative">
          <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="筛选主机名、分组或 IP..."
            className="rw-input w-full pl-7 pr-7 py-1 text-footnote"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              aria-label="清空搜索"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Grouped Host List */}
      <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-2 space-y-2">
        {filteredHosts.length === 0 ? (
          <div className="px-3 py-8 text-center space-y-2">
            <Server className="w-5 h-5 mx-auto text-[var(--text-muted)]" />
            <div className="text-footnote text-[var(--text-muted)]">
              {search ? "没有匹配的服务器节点" : "尚未添加远程服务器"}
            </div>
            <div className="text-caption text-[var(--text-muted)]">
              {search ? "尝试更换搜索关键词" : "点击上方「添加主机」或导入 ~/.ssh/config"}
            </div>
          </div>
        ) : showGroupHeaders ? (
          groupedHosts.map(([groupName, items]) => {
            const collapsed = Boolean(collapsedGroups[groupName]) && !search.trim();
            return (
              <div key={groupName} className="space-y-1">
                <button
                  type="button"
                  onClick={() =>
                    setCollapsedGroups((prev) => ({ ...prev, [groupName]: !prev[groupName] }))
                  }
                  className="w-full px-1.5 py-1 flex items-center justify-between text-caption font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <span className="flex items-center gap-1 truncate">
                    {collapsed ? (
                      <ChevronRight className="w-3 h-3 shrink-0" />
                    ) : (
                      <ChevronDown className="w-3 h-3 shrink-0" />
                    )}
                    <span className="truncate">{groupName}</span>
                  </span>
                  <span className="font-mono-code tabular-nums text-micro">{items.length}</span>
                </button>
                {!collapsed && <div className="space-y-1">{items.map(renderHostRow)}</div>}
              </div>
            );
          })
        ) : (
          <div className="space-y-1">{filteredHosts.map(renderHostRow)}</div>
        )}
      </div>

      {/* Bottom Quick Entries: Deploy Recipes + Audit Log */}
      <div
        className="p-2.5 border-t space-y-1.5 shrink-0"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <button
          type="button"
          onClick={onJumpToDeploy}
          className="w-full rounded-[var(--radius-sm)] border px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)] cursor-pointer flex items-center justify-between gap-2"
          style={{
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <span className="flex items-center gap-1.5 text-footnote font-medium text-[var(--text-primary)] truncate">
            <Rocket className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
            发布配方流水线
          </span>
          <span
            className="text-caption font-mono-code tabular-nums px-1.5 py-0.5 rounded shrink-0"
            style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-secondary)" }}
          >
            {recipeCount}
          </span>
        </button>

        <button
          type="button"
          onClick={onOpenAuditLog}
          className="w-full rounded-[var(--radius-sm)] border px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)] cursor-pointer flex items-center justify-between gap-2"
          style={{
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-subtle)",
          }}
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
