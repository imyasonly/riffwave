import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, FileCode2, Folder, Radar, RefreshCw, Search, X } from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import type { DiscoveredRoute } from "@/types/riffwave";
import { methodStyle } from "./utils";
import { routeGroups, routeTitle, type GroupMode } from "./routeGroups";

interface Props {
  stats?: import("@/types/riffwave").ScanStats;
  routes: DiscoveredRoute[];
  scanned: boolean;
  scanning: boolean;
  onScan: () => void;
  onSelect: (route: DiscoveredRoute) => void;
  selected?: DiscoveredRoute;
}

type Row = { top: number; name: string; total: number; folded: boolean; route?: DiscoveredRoute };

export function RouteCatalog({ stats, routes, scanned, scanning, onScan, onSelect, selected }: Props) {
  const { hasWorkspace, isTauri, openCodeLocation } = useWorkbench();
  const [query, setQuery] = useState("");
  const [method, setMethod] = useState("");
  const [mode, setMode] = useState<GroupMode>("business");
  const [folds, setFolds] = useState(new Map<string, boolean>());
  const [top, setTop] = useState(0);
  const [height, setHeight] = useState(680);
  const list = useRef<HTMLDivElement>(null);
  const methods = useMemo(() => [...new Set(routes.map((r) => r.method))].sort(), [routes]);
  const { count, groups } = useMemo(
    () => routeGroups(routes, query, method, mode),
    [routes, query, method, mode],
  );
  useEffect(() => {
    setFolds(new Map());
    if (list.current) list.current.scrollTop = 0;
    setTop(0);
  }, [mode, query, method, routes]);
  useEffect(() => {
    const node = list.current;
    if (!node) return;
    const resize = new ResizeObserver(() => setHeight(node.clientHeight));
    resize.observe(node);
    return () => resize.disconnect();
  }, []);
  const layout = useMemo(() => {
    let size = 0;
    let opened = 0;
    const rows: Row[] = [];
    groups.forEach(([name, items], index) => {
      const folded = folds.get(name) ?? (!query && !method && groups.length > 12 && index > 1);
      const group = { name, total: items.length, folded };
      rows.push({ ...group, top: size });
      size += 32;
      if (!folded) {
        opened++;
        for (const route of items) {
          rows.push({ ...group, top: size, route });
          size += 54;
        }
      }
    });
    return { rows, size, opened };
  }, [groups, folds, query, method]);

  return (
    <>
      <div className="p-2.5 border-b border-[var(--border-subtle)] space-y-2 shrink-0">
        <button
          type="button"
          disabled={scanning}
          onClick={onScan}
          className="rw-btn rw-scan w-full justify-center py-1.5"
        >
          {scanning ? (
            <RefreshCw className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Radar className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
          )}
          {scanning ? "正在扫描代码…" : scanned ? "重新扫描路由" : "扫描代码路由"}
        </button>
        {stats && (
          <details className="rw-stats">
            <summary title="扫描诊断">
              {stats.files} 文件 · 复用 {stats.reused} · {stats.elapsedMs} ms
              {stats.warnings ? ` · ${stats.warnings} 提醒` : ""}
            </summary>
            <div className="rw-scroll">
              语法树分析 {stats.parsed} 个文件，跳过 {stats.skipped} 个。
              {stats.issues.map((msg, i) => (
                <p key={i}>{msg}</p>
              ))}
            </div>
          </details>
        )}
        {!!routes.length && (
          <>
            <div className="relative">
              <Search className="absolute w-3.5 h-3.5 left-2 top-2 text-[var(--text-muted)]" />
              <input
                value={query}
                placeholder="搜索注释、路径、方法名或框架"
                className="rw-input w-full pl-7 pr-6 py-1.5 text-footnote"
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setQuery("");
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && groups.length)
                    onSelect(groups[0][1][0]);
                }}
              />
              {query && (
                <button
                  aria-label="清空路由筛选"
                  onClick={() => setQuery("")}
                  className="absolute right-2 top-2"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            <div className="flex gap-1.5 text-caption">
              <select
                aria-label="路由分组"
                className="rw-input flex-1 px-1.5 py-1"
                value={mode}
                onChange={(e) => setMode(e.target.value as GroupMode)}
              >
                <option value="business">业务分组</option>
                <option value="action">注释操作类型</option>
                <option value="path">路径前缀</option>
                <option value="framework">开发框架</option>
                <option value="source">源文件</option>
              </select>
              <select
                aria-label="请求方法筛选"
                className="rw-input flex-1 px-1.5 py-1"
                value={method}
                onChange={(e) => setMethod(e.target.value)}
              >
                <option value="">全部方法</option>
                {methods.map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </select>
            </div>
            <div className="flex items-center justify-between text-caption text-[var(--text-muted)]">
              <span>
                {count === routes.length ? count : `${count} / ${routes.length}`} 个接口 · {groups.length} 组
              </span>
              <button
                disabled={!groups.length}
                className="cursor-pointer hover:text-[var(--text-primary)]"
                onClick={() => setFolds(new Map(groups.map(([key]) => [key, layout.opened > 0])))}
              >
                {layout.opened ? "全部折叠" : "全部展开"}
              </button>
            </div>
          </>
        )}
      </div>
      <div
        className="flex-1 overflow-y-auto rw-scroll min-h-0"
        ref={list}
        onScroll={(e) => setTop(e.currentTarget.scrollTop)}
      >
        {!count && (
          <div className="p-4 text-footnote leading-relaxed text-[var(--text-secondary)]">
            {routes.length
              ? "没有匹配的接口，请调整关键词或请求方法。"
              : scanning
                ? "正在提取路由与注释…"
                : !isTauri
                  ? "请在桌面端打开项目目录，扫描本地代码。"
                  : !hasWorkspace
                    ? "请先打开本地项目。"
                    : scanned
                      ? "未找到支持的静态路由。请检查项目目录、忽略规则及动态注册方式。"
                      : "从 Spring、ASP.NET、Node.js、Python、Go、PHP、Rust 和 OpenAPI JSON 中提取接口，按注释分组。"}
          </div>
        )}
        <div className="relative" style={{ height: layout.size }}>
          {layout.rows
            .filter((row) => row.top + 240 >= top && row.top <= top + height + 180)
            .map(({ route, name, total, folded, top: y }) => {
              if (!route)
                return (
                  <button
                    key={name}
                    style={{ top: y }}
                    title={name}
                    aria-expanded={!folded}
                    className="absolute w-full h-8 px-2 flex items-center gap-1.5 text-footnote hover:bg-[var(--bg-hover)] cursor-pointer"
                    onClick={() => setFolds((prev) => new Map(prev).set(name, !folded))}
                  >
                    {folded ? (
                      <ChevronRight className="w-3 h-3 shrink-0" />
                    ) : (
                      <ChevronDown className="w-3 h-3 shrink-0" />
                    )}
                    <Folder className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
                    <span className="truncate font-medium" dir={mode === "source" ? "rtl" : undefined}>
                      <bdi dir="ltr">{name}</bdi>
                    </span>
                    <span className="ml-auto font-mono-code text-caption text-[var(--text-muted)]">
                      {total}
                    </span>
                  </button>
                );
              const style = methodStyle(route.method);
              const current =
                selected?.path === route.path &&
                selected.method === route.method &&
                selected.sourceFile === route.sourceFile &&
                selected.lineNumber === route.lineNumber;
              return (
                <div
                  key={JSON.stringify([route.sourceFile, route.lineNumber, route.method, route.path])}
                  style={{ top: y, height: 54 }}
                  className={`rw-route absolute inset-x-1 flex items-center group rounded-[var(--radius-sm)] ${current ? "bg-[var(--bg-selected)]" : "hover:bg-[var(--bg-hover)]"}`}
                >
                  <button
                    type="button"
                    onClick={() => onSelect(route)}
                    aria-current={current}
                    className="min-w-0 flex-1 text-left pl-4 py-1.5 cursor-pointer"
                    title={`${routeTitle(route)}\n${route.method} ${route.path}\n${route.framework} · ${route.handlerName}\n${route.sourceFile}:${route.lineNumber}`}
                  >
                    <span className="flex items-center gap-1.5">
                      <span
                        className="text-micro font-mono-code font-semibold px-1 rounded shrink-0"
                        style={{ backgroundColor: style.bg, color: style.color }}
                      >
                        {route.method}
                      </span>
                      <span className="truncate text-footnote">{routeTitle(route)}</span>
                    </span>
                    <span
                      className="block truncate text-caption text-[var(--text-muted)] font-mono-code mt-1"
                      dir="rtl"
                    >
                      <bdi dir="ltr">{route.path}</bdi>
                    </span>
                  </button>
                  <button
                    className="rw-btn rw-btn-ghost p-1.5 shrink-0 text-[var(--text-muted)] hover:text-[var(--accent-primary)]"
                    title={`定位源码 ${route.sourceFile}:${route.lineNumber}`}
                    onClick={() => openCodeLocation({ path: route.sourceFile, line: route.lineNumber })}
                  >
                    <FileCode2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              );
            })}
        </div>
      </div>
    </>
  );
}
