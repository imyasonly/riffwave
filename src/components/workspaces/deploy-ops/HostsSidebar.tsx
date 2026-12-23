import { useMemo, useState } from "react";
import {
  Edit3,
  KeyRound,
  Lock,
  Plus,
  Rocket,
  Search,
  Server,
  Trash2,
  X,
} from "lucide-react";
import type { HostProfileDto } from "@/types/riffwave";

interface HostsSidebarProps {
  hosts: HostProfileDto[];
  selectedHostId: string;
  recipeCount: number;
  onSelectHost: (hostId: string) => void;
  onOpenAddHost: () => void;
  onOpenEditHost: (host: HostProfileDto) => void;
  onDeleteHost: (hostId: string) => Promise<void>;
  onJumpToDeploy: () => void;
}

export function HostsSidebar({
  hosts,
  selectedHostId,
  recipeCount,
  onSelectHost,
  onOpenAddHost,
  onOpenEditHost,
  onDeleteHost,
  onJumpToDeploy,
}: HostsSidebarProps) {
  const [search, setSearch] = useState("");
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
        (h.regionTag ?? "").toLowerCase().includes(q)
    );
  }, [hosts, search]);

  const handleConfirmDelete = async (hostId: string) => {
    setDeletingId(hostId);
    try {
      await onDeleteHost(hostId);
    } finally {
      setDeletingId(null);
      setConfirmDeleteId(null);
    }
  };

  return (
    <aside
      className="w-[248px] shrink-0 border-r flex flex-col min-h-0"
      style={{
        backgroundColor: "var(--bg-panel)",
        borderColor: "var(--border-subtle)",
      }}
      aria-label="远程服务器列表"
    >
      {/* Top Action + Search */}
      <div
        className="p-2.5 border-b space-y-2 shrink-0"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <button
          type="button"
          onClick={onOpenAddHost}
          className="rw-btn w-full justify-between px-3 py-1.5"
          style={{ backgroundColor: "var(--bg-elevated)" }}
        >
          <span className="flex items-center gap-1.5 font-medium">
            <Plus className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
            添加主机
          </span>
          <span className="text-caption font-mono-code tabular-nums text-[var(--text-muted)]">
            {hosts.length} 台
          </span>
        </button>

        <div className="relative">
          <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="筛选主机名、IP 或区域..."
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

      {/* Scrollable Host List (isolated scroll chain, zero border-left stripes) */}
      <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-2 space-y-1">
        {filteredHosts.length === 0 ? (
          <div className="px-3 py-8 text-center space-y-2">
            <Server className="w-5 h-5 mx-auto text-[var(--text-muted)]" />
            <div className="text-footnote text-[var(--text-muted)]">
              {search ? "没有匹配的服务器节点" : "尚未添加远程服务器"}
            </div>
            <div className="text-caption text-[var(--text-muted)]">
              {search ? "尝试更换搜索关键词" : "点击上方「添加主机」配置第一台 SSH 节点"}
            </div>
          </div>
        ) : (
          filteredHosts.map((h) => {
            const active = h.id === selectedHostId;
            const confirming = confirmDeleteId === h.id;
            const isDeleting = deletingId === h.id;
            const dotColor =
              h.status === "online"
                ? "var(--status-ok)"
                : h.status === "degraded"
                  ? "var(--status-warn)"
                  : "var(--text-muted)";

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
                        style={{ backgroundColor: dotColor }}
                        title={
                          h.status === "online"
                            ? "在线"
                            : h.status === "degraded"
                              ? "降级"
                              : "未连接"
                        }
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
                        {h.regionTag && (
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
                        )}
                        <div className="hidden group-hover:flex group-focus-within:flex items-center gap-0.5">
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
                      className="text-[var(--text-muted)] shrink-0"
                      title={h.authKind === "key" ? "SSH 私钥认证" : "密码认证"}
                    >
                      {h.authKind === "key" ? (
                        <KeyRound className="w-3 h-3" />
                      ) : (
                        <Lock className="w-3 h-3" />
                      )}
                    </span>
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Bottom Quick Entry to Deploy Recipes */}
      <div
        className="p-2.5 border-t shrink-0"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <button
          type="button"
          onClick={onJumpToDeploy}
          className="w-full rounded-[var(--radius-sm)] border px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)] cursor-pointer flex items-center justify-between gap-2"
          style={{
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <Rocket className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
              <span className="text-footnote font-medium text-[var(--text-primary)] truncate">
                发布配方流水线
              </span>
            </div>
            <div className="mt-0.5 text-caption font-mono-code tabular-nums text-[var(--text-muted)] truncate">
              {recipeCount > 0 ? `已配置 ${recipeCount} 个发布配方` : "点击创建一键发布流程"}
            </div>
          </div>
          <span
            className="text-caption font-mono-code tabular-nums px-1.5 py-0.5 rounded shrink-0"
            style={{
              backgroundColor: "var(--bg-inset)",
              color: "var(--text-secondary)",
            }}
          >
            {recipeCount}
          </span>
        </button>
      </div>
    </aside>
  );
}
