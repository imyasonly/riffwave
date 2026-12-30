import { useMemo, useState } from "react";
import {
  Check,
  Edit3,
  GitFork,
  MessageSquare,
  Pin,
  Plus,
  Search,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/keyboard";
import type { AiSessionThread } from "@/types/riffwave";

interface ThreadSidebarProps {
  threads: AiSessionThread[];
  activeThreadId: string;
  runningThreadId?: string | null;
  onSelectThread: (id: string) => void;
  onCreateThread: () => void;
  onRenameThread: (id: string, title: string) => void;
  onTogglePinThread: (id: string) => void;
  onDeleteThread: (id: string) => void;
}

type DateGroupKey = "pinned" | "today" | "yesterday" | "week" | "older";

const GROUP_LABELS: Record<DateGroupKey, { zh: string; en: string }> = {
  pinned: { zh: "置顶", en: "Pinned" },
  today: { zh: "今天", en: "Today" },
  yesterday: { zh: "昨天", en: "Yesterday" },
  week: { zh: "7 天内", en: "Last 7 Days" },
  older: { zh: "更早", en: "Older" },
};

function classifyDateGroup(t: AiSessionThread, startOfToday: number): DateGroupKey {
  if (t.pinned) return "pinned";
  const ts = new Date(t.updatedAt).getTime();
  const dayMs = 86_400_000;
  if (ts >= startOfToday) return "today";
  if (ts >= startOfToday - dayMs) return "yesterday";
  if (ts >= startOfToday - dayMs * 7) return "week";
  return "older";
}

export function ThreadSidebar({
  threads,
  activeThreadId,
  runningThreadId = null,
  onSelectThread,
  onCreateThread,
  onRenameThread,
  onTogglePinThread,
  onDeleteThread,
}: ThreadSidebarProps) {
  const { workspacePath, hasWorkspace, providers, gatewayStatus, openModelHub } = useWorkbench();
  const { tr } = useI18n();

  const [search, setSearch] = useState("");
  const [scope, setScope] = useState<"workspace" | "all">("workspace");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");

  const readyProviders = useMemo(
    () =>
      providers.filter(
        (p) => p.enabled && (p.hasApiKey || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(p.baseUrl))
      ),
    [providers]
  );

  const groupedThreads = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = threads
      .filter((t) => {
        if (scope === "workspace") {
          const matchesWs = hasWorkspace ? t.workspacePath === workspacePath : t.workspacePath === null;
          if (!matchesWs) return false;
        }
        if (!q) return true;
        return (
          t.title.toLowerCase().includes(q) ||
          t.messages.some((m) => m.content.toLowerCase().includes(q))
        );
      })
      .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());

    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();

    const buckets: Record<DateGroupKey, AiSessionThread[]> = {
      pinned: [],
      today: [],
      yesterday: [],
      week: [],
      older: [],
    };
    for (const t of filtered) {
      buckets[classifyDateGroup(t, startOfToday)].push(t);
    }

    const order: DateGroupKey[] = ["pinned", "today", "yesterday", "week", "older"];
    return order
      .map((key) => ({ key, label: tr(GROUP_LABELS[key].zh, GROUP_LABELS[key].en), items: buckets[key] }))
      .filter((g) => g.items.length > 0);
  }, [hasWorkspace, scope, search, threads, tr, workspacePath]);

  const commitRename = (id: string) => {
    const trimmed = renameDraft.trim();
    if (trimmed) onRenameThread(id, trimmed);
    setRenamingId(null);
  };

  return (
    <aside
      className="w-[244px] shrink-0 border-r flex flex-col min-h-0"
      style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      aria-label={tr("AI 会话线程列表", "AI Session Threads")}
    >
      {/* Top Action + Search */}
      <div className="p-2.5 border-b space-y-2 shrink-0" style={{ borderColor: "var(--border-subtle)" }}>
        <button
          type="button"
          onClick={onCreateThread}
          className="rw-btn w-full justify-between px-3 py-1.5"
          style={{ backgroundColor: "var(--bg-elevated)" }}
        >
          <span className="flex items-center gap-1.5 font-medium">
            <Plus className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
            {tr("新建会话", "New Thread")}
          </span>
          <kbd className="text-micro font-mono-code text-[var(--text-muted)]">Ctrl N</kbd>
        </button>

        <div className="relative">
          <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={tr("搜索会话标题或内容...", "Search threads or messages...")}
            className="rw-input w-full pl-7 pr-7 py-1 text-footnote"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              aria-label={tr("清空搜索", "Clear search")}
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>

        {/* Scope Filter (Current Workspace vs All) */}
        <div className="grid grid-cols-2 gap-1 p-0.5 rounded-[var(--radius-sm)]" style={{ backgroundColor: "var(--bg-inset)" }}>
          <button
            type="button"
            onClick={() => setScope("workspace")}
            className="py-1 rounded-[var(--radius-xs)] text-caption font-medium transition-colors cursor-pointer"
            style={
              scope === "workspace"
                ? { backgroundColor: "var(--bg-elevated)", color: "var(--text-primary)" }
                : { color: "var(--text-muted)" }
            }
          >
            {hasWorkspace ? tr("当前项目", "Workspace") : tr("无项目便签", "Scratchpad")}
          </button>
          <button
            type="button"
            onClick={() => setScope("all")}
            className="py-1 rounded-[var(--radius-xs)] text-caption font-medium transition-colors cursor-pointer"
            style={
              scope === "all"
                ? { backgroundColor: "var(--bg-elevated)", color: "var(--text-primary)" }
                : { color: "var(--text-muted)" }
            }
          >
            {tr(`全部 (${threads.length})`, `All (${threads.length})`)}
          </button>
        </div>
      </div>

      {/* Scrollable Date-Grouped Thread List */}
      <div className="flex-1 overflow-y-auto rw-scroll p-2 space-y-3">
        {groupedThreads.length === 0 ? (
          <div className="px-3 py-8 text-center text-footnote text-[var(--text-muted)] space-y-1">
            <div>{search ? tr("没有匹配的会话", "No matching threads") : tr("暂无历史会话", "No threads yet")}</div>
            <div className="text-caption text-[var(--text-muted)]">
              {search
                ? tr("尝试换一个关键词", "Try a different keyword")
                : tr("点击上方「新建会话」开始协作", "Click New Thread above to get started")}
            </div>
          </div>
        ) : (
          groupedThreads.map((group) => (
            <div key={group.key} className="space-y-0.5">
              <div className="px-2 pb-1 text-caption font-semibold text-[var(--text-muted)]">
                {group.label}
              </div>
              {group.items.map((t) => {
                const active = t.id === activeThreadId;
                const isRenaming = renamingId === t.id;
                const isRunning = runningThreadId === t.id;

                return (
                  <div
                    key={t.id}
                    className="group rounded-[var(--radius-sm)] border transition-colors"
                    style={{
                      backgroundColor: active ? "var(--bg-selected)" : "transparent",
                      borderColor: active ? "var(--border-default)" : "transparent",
                    }}
                  >
                    {isRenaming ? (
                      <div className="p-1.5 flex items-center gap-1">
                        <input
                          autoFocus
                          type="text"
                          value={renameDraft}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !isImeComposing(e)) commitRename(t.id);
                            if (e.key === "Escape") setRenamingId(null);
                          }}
                          className="rw-input flex-1 py-1 text-footnote"
                        />
                        <button
                          type="button"
                          onClick={() => commitRename(t.id)}
                          className="p-1 rounded text-[var(--status-ok)] hover:bg-[var(--bg-hover)] cursor-pointer"
                          aria-label={tr("确认重命名", "Confirm rename")}
                        >
                          <Check className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ) : (
                      <div className="flex items-start justify-between gap-1 px-2.5 py-2">
                        <button
                          type="button"
                          onClick={() => onSelectThread(t.id)}
                          className="flex-1 min-w-0 text-left cursor-pointer space-y-1"
                        >
                          <div className="flex items-center gap-1.5 min-w-0">
                            {isRunning ? (
                              <span
                                className="w-2 h-2 rounded-full rw-pulse shrink-0"
                                style={{ backgroundColor: "var(--accent-primary)" }}
                                aria-label={tr("运行中", "Running")}
                              />
                            ) : t.pinned ? (
                              <Pin className="w-3 h-3 text-[var(--accent-primary)] shrink-0" />
                            ) : (
                              <MessageSquare className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                            )}
                            <span
                              className="text-body-sm truncate"
                              style={{
                                color: active ? "var(--text-primary)" : "var(--text-secondary)",
                                fontWeight: active ? 600 : 400,
                              }}
                            >
                              {t.title}
                            </span>
                          </div>

                          <div className="flex items-center gap-1.5 text-caption text-[var(--text-muted)] font-mono-code pl-[18px]">
                            <span>{tr(`${t.messages.length} 条消息`, `${t.messages.length} msgs`)}</span>
                            {t.useWorktree && t.workspacePath && (
                              <span className="inline-flex items-center gap-0.5 text-[var(--accent-primary)]">
                                <GitFork className="w-2.5 h-2.5" /> wt
                              </span>
                            )}
                            {scope === "all" && (
                              <span className="truncate">
                                ·{" "}
                                {t.workspacePath
                                  ? t.workspacePath.split(/[\\/]/).filter(Boolean).pop()
                                  : tr("无项目", "No project")}
                              </span>
                            )}
                          </div>
                        </button>

                        {/* Hover Actions (Delete triggers immediate removal + 5s Undo Toast) */}
                        <div className="flex items-center gap-0.5 shrink-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                          <button
                            type="button"
                            onClick={() => onTogglePinThread(t.id)}
                            className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                            title={t.pinned ? tr("取消置顶", "Unpin thread") : tr("置顶会话", "Pin thread")}
                            aria-label={t.pinned ? tr("取消置顶", "Unpin thread") : tr("置顶会话", "Pin thread")}
                          >
                            <Pin className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setRenamingId(t.id);
                              setRenameDraft(t.title);
                            }}
                            className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                            title={tr("重命名会话", "Rename thread")}
                            aria-label={tr("重命名会话", "Rename thread")}
                          >
                            <Edit3 className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onDeleteThread(t.id)}
                            className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--status-err)] hover:bg-[var(--status-err-soft)] cursor-pointer"
                            title={tr("删除会话（可撤销）", "Delete thread (undoable)")}
                            aria-label={tr("删除会话", "Delete thread")}
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ))
        )}
      </div>

      {/* Bottom Clean Model & Gateway Hub Entry */}
      <div className="p-2.5 border-t shrink-0" style={{ borderColor: "var(--border-subtle)" }}>
        <button
          type="button"
          onClick={() => openModelHub("providers")}
          className="w-full rounded-[var(--radius-sm)] border px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)] cursor-pointer flex items-center justify-between gap-2"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${gatewayStatus?.running ? "rw-pulse" : ""}`}
                style={{
                  backgroundColor:
                    readyProviders.length > 0 ? "var(--status-ok)" : "var(--status-warn)",
                }}
              />
              <span className="text-footnote font-medium text-[var(--text-primary)] truncate">
                {tr("模型与本地路由", "Models & Local Routing")}
              </span>
            </div>
            <div className="mt-0.5 text-caption font-mono-code text-[var(--text-muted)] truncate">
              {(() => {
                const active =
                  readyProviders.find((p) => p.id === gatewayStatus?.activeProviderId) ??
                  readyProviders[0];
                if (!active) return tr("点击添加预设或导入配置", "Add preset or import config");
                const gwTail = gatewayStatus?.running ? ` · :${gatewayStatus.port}` : "";
                return tr(
                  `${active.name} · ${readyProviders.length} 线路${gwTail}`,
                  `${active.name} · ${readyProviders.length} routes${gwTail}`
                );
              })()}
            </div>
          </div>
          <SlidersHorizontal className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
        </button>
      </div>
    </aside>
  );
}
