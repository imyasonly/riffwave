import { useEffect, useMemo, useRef, useState } from "react";
import {
  Bookmark,
  Database,
  Eye,
  Search,
  Table2,
  X,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/keyboard";
import type {
  DbConnectionProfileDto,
  DbObjectSummaryDto,
  DbSchemaTreeDto,
  SavedQueryDto,
} from "@/types/riffwave";
import { getEngineMeta } from "./engineMeta";

type QuickItem =
  | { kind: "object"; id: string; title: string; subtitle: string; obj: DbObjectSummaryDto }
  | { kind: "saved"; id: string; title: string; subtitle: string; query: SavedQueryDto }
  | { kind: "connection"; id: string; title: string; subtitle: string; conn: DbConnectionProfileDto };

interface DbQuickOpenModalProps {
  open: boolean;
  connections: DbConnectionProfileDto[];
  schemaTree: DbSchemaTreeDto | null;
  savedQueries: SavedQueryDto[];
  onClose: () => void;
  onSelectObject: (obj: DbObjectSummaryDto, mode: "data" | "structure") => void;
  onSelectSavedQuery: (q: SavedQueryDto) => void;
  onSelectConnection: (id: string) => void;
}

export function DbQuickOpenModal({
  open,
  connections,
  schemaTree,
  savedQueries,
  onClose,
  onSelectObject,
  onSelectSavedQuery,
  onSelectConnection,
}: DbQuickOpenModalProps) {
  const { tr } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open && !dlg.open) {
      setQuery("");
      setSelectedIdx(0);
      dlg.showModal();
      window.setTimeout(() => inputRef.current?.focus(), 20);
    } else if (!open && dlg.open) {
      dlg.close();
    }
  }, [open]);

  const allItems = useMemo<QuickItem[]>(() => {
    const list: QuickItem[] = [];
    if (schemaTree) {
      for (const db of schemaTree.databases) {
        for (const sc of db.schemas) {
          for (const obj of [...sc.tables, ...sc.views]) {
            list.push({
              kind: "object",
              id: `obj:${db.name}:${sc.name}:${obj.name}`,
              title: obj.name,
              subtitle: `${db.name}.${sc.name} · ${obj.objectType === "view" ? tr("视图", "View") : tr("表", "Table")}${typeof obj.rowEstimate === "number" ? ` · ${tr(`${obj.rowEstimate} 行`, `${obj.rowEstimate} rows`)}` : ""}`,
              obj,
            });
          }
        }
      }
    }
    for (const sq of savedQueries) {
      list.push({
        kind: "saved",
        id: `sq:${sq.id}`,
        title: sq.name,
        subtitle: sq.query.replace(/\s+/g, " ").slice(0, 72),
        query: sq,
      });
    }
    for (const conn of connections) {
      list.push({
        kind: "connection",
        id: `conn:${conn.id}`,
        title: conn.name,
        subtitle: `${getEngineMeta(conn.engine).shortName} · ${conn.engine === "sqlite" ? conn.filePath || ":memory:" : `${conn.host}:${conn.port}`}`,
        conn,
      });
    }
    return list;
  }, [connections, savedQueries, schemaTree, tr]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allItems.slice(0, 40);
    return allItems
      .filter((item) => {
        const hay = `${item.title} ${item.subtitle}`.toLowerCase();
        return hay.includes(q);
      })
      .slice(0, 50);
  }, [allItems, query]);

  useEffect(() => {
    setSelectedIdx(0);
  }, [query]);

  const activate = (item: QuickItem | undefined, shiftKey = false) => {
    if (!item) return;
    if (item.kind === "object") {
      onSelectObject(item.obj, shiftKey ? "structure" : "data");
    } else if (item.kind === "saved") {
      onSelectSavedQuery(item.query);
    } else {
      onSelectConnection(item.conn.id);
    }
    onClose();
  };

  return (
    <dialog
      ref={dialogRef}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
      className="rw-dialog w-[580px] max-w-[94vw] p-0 rounded-[var(--radius-lg)] border overflow-hidden mt-[10vh]"
      style={{
        backgroundColor: "var(--bg-elevated)",
        borderColor: "var(--border-default)",
        color: "var(--text-primary)",
      }}
    >
      <div className="flex flex-col max-h-[65vh]">
        <div
          className="px-3.5 py-2.5 border-b flex items-center gap-2 shrink-0"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <Search className="w-4 h-4 text-[var(--text-muted)] shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSelectedIdx((i) => Math.min(filtered.length - 1, i + 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSelectedIdx((i) => Math.max(0, i - 1));
              } else if (e.key === "Enter" && !isImeComposing(e)) {
                e.preventDefault();
                activate(filtered[selectedIdx], e.shiftKey);
              }
            }}
            placeholder={tr("快速跳转表、视图、已保存查询或连接...", "Jump to table, view, saved query, or connection...")}
            className="flex-1 bg-transparent border-0 outline-none text-body-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
          />
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            aria-label={tr("关闭快速跳转", "Close quick open")}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-1.5 space-y-0.5">
          {filtered.length === 0 ? (
            <div className="py-10 text-center text-footnote text-[var(--text-muted)]">
              {tr("未找到匹配对象", "No matching items found")}
            </div>
          ) : (
            filtered.map((item, idx) => {
              const active = idx === selectedIdx;
              return (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => setSelectedIdx(idx)}
                  onClick={(e) => activate(item, e.shiftKey)}
                  className="w-full px-2.5 py-2 rounded-[var(--radius-sm)] border flex items-center justify-between gap-2 text-left cursor-pointer"
                  style={{
                    backgroundColor: active ? "var(--bg-selected)" : "transparent",
                    borderColor: active ? "var(--border-default)" : "transparent",
                  }}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    {item.kind === "object" ? (
                      item.obj.objectType === "view" ? (
                        <Eye className="w-3.5 h-3.5 text-[var(--accent-violet)] shrink-0" />
                      ) : (
                        <Table2 className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
                      )
                    ) : item.kind === "saved" ? (
                      <Bookmark className="w-3.5 h-3.5 text-[var(--accent-cyan)] shrink-0" />
                    ) : (
                      <Database className="w-3.5 h-3.5 text-[var(--status-ok)] shrink-0" />
                    )}
                    <div className="min-w-0">
                      <div className="text-footnote font-mono-code font-medium text-[var(--text-primary)] truncate">
                        {item.title}
                      </div>
                      <div className="text-micro text-[var(--text-muted)] truncate">
                        {item.subtitle}
                      </div>
                    </div>
                  </div>
                  <span
                    className="rw-badge text-micro shrink-0"
                    style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-muted)" }}
                  >
                    {item.kind === "object" ? tr("对象", "Object") : item.kind === "saved" ? tr("查询", "Query") : tr("连接", "Conn")}
                  </span>
                </button>
              );
            })
          )}
        </div>

        <div
          className="px-3.5 py-1.5 border-t flex items-center justify-between text-micro text-[var(--text-muted)] shrink-0"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <span>{tr("↑/↓ 选择 · Enter 打开数据 / 执行 · Shift+Enter 打开结构与 DDL", "↑/↓ Select · Enter Open Data / Run · Shift+Enter Structure & DDL")}</span>
          <span className="font-mono-code">{tr("Esc 关闭", "Esc Close")}</span>
        </div>
      </div>
    </dialog>
  );
}
