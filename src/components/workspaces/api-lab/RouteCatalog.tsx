import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, FileCode2, Folder, Radar, RefreshCw, Search, X } from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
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

function translateGroupName(
  name: string,
  mode: GroupMode,
  tr: (zh: string, en: string) => string,
): string {
  if (mode !== "action") return name;
  switch (name) {
    case "导出与下载":
      return tr("导出与下载", "Export & Download");
    case "导入与上传":
      return tr("导入与上传", "Import & Upload");
    case "删除与清理":
      return tr("删除与清理", "Delete & Cleanup");
    case "新增与创建":
      return tr("新增与创建", "Create & Add");
    case "编辑与更新":
      return tr("编辑与更新", "Edit & Update");
    case "查询与读取":
      return tr("查询与读取", "Query & Read");
    default:
      return name.endsWith(" · 其他") ? tr(name, name.replace(/ · 其他$/, " · Other")) : name;
  }
}

export function RouteCatalog({ stats, routes, scanned, scanning, onScan, onSelect, selected }: Props) {
  const { hasWorkspace, isTauri, openCodeLocation } = useWorkbench();
  const { tr } = useI18n();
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
          {scanning ? tr("正在扫描代码…", "Scanning code…") : scanned ? tr("重新扫描路由", "Rescan Routes") : tr("扫描代码路由", "Scan Code Routes")}
        </button>
        {stats && (
          <details className="rw-stats">
            <summary title={tr("扫描诊断", "Scan diagnostics")}>
              {tr(
                `${stats.files} 文件 · 复用 ${stats.reused} · ${stats.elapsedMs} ms`,
                `${stats.files} files · ${stats.reused} cached · ${stats.elapsedMs} ms`,
              )}
              {stats.warnings ? tr(` · ${stats.warnings} 提醒`, ` · ${stats.warnings} warnings`) : ""}
            </summary>
            <div className="rw-scroll">
              {tr(
                `语法树分析 ${stats.parsed} 个文件，跳过 ${stats.skipped} 个。`,
                `AST parsed ${stats.parsed} files, skipped ${stats.skipped}.`,
              )}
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
                placeholder={tr("搜索注释、路径、方法名或框架", "Search comments, path, handler, or framework")}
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
                  aria-label={tr("清空路由筛选", "Clear route filter")}
                  onClick={() => setQuery("")}
                  className="absolute right-2 top-2"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            <div className="flex gap-1.5 text-caption">
              <select
                aria-label={tr("路由分组", "Group routes by")}
                className="rw-input flex-1 px-1.5 py-1"
                value={mode}
                onChange={(e) => setMode(e.target.value as GroupMode)}
              >
                <option value="business">{tr("业务分组", "Business Group")}</option>
                <option value="action">{tr("注释操作类型", "Action Type")}</option>
                <option value="path">{tr("路径前缀", "Path Prefix")}</option>
                <option value="framework">{tr("开发框架", "Framework")}</option>
                <option value="source">{tr("源文件", "Source File")}</option>
              </select>
              <select
                aria-label={tr("请求方法筛选", "Filter by HTTP method")}
                className="rw-input flex-1 px-1.5 py-1"
                value={method}
                onChange={(e) => setMethod(e.target.value)}
              >
                <option value="">{tr("全部方法", "All Methods")}</option>
                {methods.map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </select>
            </div>
            <div className="flex items-center justify-between text-caption text-[var(--text-muted)]">
              <span>
                {tr(
                  `${count === routes.length ? count : `${count} / ${routes.length}`} 个接口 · ${groups.length} 组`,
                  `${count === routes.length ? count : `${count} / ${routes.length}`} routes · ${groups.length} groups`,
                )}
              </span>
              <button
                disabled={!groups.length}
                className="cursor-pointer hover:text-[var(--text-primary)]"
                onClick={() => setFolds(new Map(groups.map(([key]) => [key, layout.opened > 0])))}
              >
                {layout.opened ? tr("全部折叠", "Collapse All") : tr("全部展开", "Expand All")}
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
              ? tr("没有匹配的接口，请调整关键词或请求方法。", "No matching routes. Try adjusting the filter or HTTP method.")
              : scanning
                ? tr("正在提取路由与注释…", "Extracting routes and comments…")
                : !isTauri
                  ? tr("请在桌面端打开项目目录，扫描本地代码。", "Open a project folder in the desktop app to scan local code.")
                  : !hasWorkspace
                    ? tr("请先打开本地项目。", "Open a local project first.")
                    : scanned
                      ? tr(
                          "未找到支持的静态路由。请检查项目目录、忽略规则及动态注册方式。",
                          "No supported static routes found. Check project directory, ignore rules, or dynamic route registration.",
                        )
                      : tr(
                          "从 Spring、ASP.NET、Node.js、Python、Go、PHP、Rust 和 OpenAPI JSON 中提取接口，按注释分组。",
                          "Extract endpoints from Spring, ASP.NET, Node.js, Python, Go, PHP, Rust, and OpenAPI JSON, grouped by annotations.",
                        )}
          </div>
        )}
        <div className="relative" style={{ height: layout.size }}>
          {layout.rows
            .filter((row) => row.top + 240 >= top && row.top <= top + height + 180)
            .map(({ route, name, total, folded, top: y }) => {
              if (!route) {
                const displayName = translateGroupName(name, mode, tr);
                return (
                  <button
                    key={name}
                    style={{ top: y }}
                    title={displayName}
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
                      <bdi dir="ltr">{displayName}</bdi>
                    </span>
                    <span className="ml-auto font-mono-code text-caption text-[var(--text-muted)]">
                      {total}
                    </span>
                  </button>
                );
              }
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
                    title={tr(
                      `定位源码 ${route.sourceFile}:${route.lineNumber}`,
                      `Go to source ${route.sourceFile}:${route.lineNumber}`,
                    )}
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
