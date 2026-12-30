import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  Box,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FileText,
  PanelLeft,
  RefreshCw,
  ScrollText,
  Search,
  Server,
  Sparkles,
  Star,
  Trash2,
  WrapText,
  X,
} from "lucide-react";
import { formatBytes } from "@/lib/syntax";
import { useI18n } from "@/lib/i18n";
import type {
  ContainerSummary,
  DiscoveredLogSourcesDto,
  HostProfileDto,
  LogStreamLine,
} from "@/types/riffwave";
import {
  filterLogs,
  formatLogsForExport,
  highlightLogMessage,
  parseLogLines,
  type LogSeverity,
  type ParsedLogLine,
} from "./logViewerModel";
import { WebPreviewNoticeCard } from "./OpsEmptyStates";

const ROW_HEIGHT = 24;
const OVERSCAN = 20;
const KEY_LOG_BOOKMARKS = "rw.ops.logBookmarks.v1";

function loadLogBookmarks(hostId: string): string[] {
  if (!hostId) return [];
  try {
    const raw = localStorage.getItem(KEY_LOG_BOOKMARKS);
    if (!raw) return [];
    const map = JSON.parse(raw) as Record<string, string[]>;
    return Array.isArray(map?.[hostId]) ? map[hostId].filter((s) => typeof s === "string") : [];
  } catch {
    return [];
  }
}

function saveLogBookmarks(hostId: string, list: string[]) {
  if (!hostId) return;
  try {
    const raw = localStorage.getItem(KEY_LOG_BOOKMARKS);
    const map = raw ? (JSON.parse(raw) as Record<string, string[]>) : {};
    map[hostId] = list.slice(0, 30);
    localStorage.setItem(KEY_LOG_BOOKMARKS, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

function levelStyle(level: LogSeverity): { label: string; fg: string; bg: string; rowBg?: string } {
  switch (level) {
    case "error":
      return {
        label: "ERR",
        fg: "var(--status-err)",
        bg: "var(--status-err-soft)",
        rowBg: "color-mix(in srgb, var(--status-err) 9%, transparent)",
      };
    case "warn":
      return {
        label: "WRN",
        fg: "var(--status-warn)",
        bg: "var(--status-warn-soft)",
        rowBg: "color-mix(in srgb, var(--status-warn) 7%, transparent)",
      };
    case "debug":
      return {
        label: "DBG",
        fg: "var(--text-muted)",
        bg: "var(--bg-inset)",
      };
    default:
      return {
        label: "INF",
        fg: "var(--accent-cyan)",
        bg: "var(--accent-cyan-soft)",
      };
  }
}

function sourceDisplayLabel(service: string, tr: (zh: string, en: string) => string): string {
  if (!service || service === "all" || service === "__system__") {
    return tr("系统日志 (Journald / syslog)", "System Logs (Journald / syslog)");
  }
  if (service.startsWith("/")) return service;
  if (service.endsWith(".service")) return `systemd:${service}`;
  return `docker:${service}`;
}

function sourceBasename(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts[parts.length - 1] || path;
}

interface LogsViewerViewProps {
  host: HostProfileDto;
  isTauri: boolean;
  containers: ContainerSummary[];
  discoveredSources: DiscoveredLogSourcesDto | null;
  discoveringSources: boolean;
  onDiscoverSources: () => void;
  logs: LogStreamLine[];
  loadingLogs: boolean;
  logService: string;
  onChangeLogService: (svc: string) => void;
  logLinesCount: number;
  onChangeLogLinesCount: (lines: number) => void;
  logSince: string;
  onChangeLogSince: (since: string) => void;
  logPollIntervalMs: number;
  onChangeLogPollInterval: (ms: number) => void;
  selectedLogIds: string[];
  onSetSelectedLogIds: (ids: string[]) => void;
  onRefreshLogs: () => void;
  onSendSelectedToAi: (filteredLogs: LogStreamLine[]) => Promise<void>;
  onGoToDeploy: () => void;
}

export function LogsViewerView({
  host,
  isTauri,
  containers,
  discoveredSources,
  discoveringSources,
  onDiscoverSources,
  logs,
  loadingLogs,
  logService,
  onChangeLogService,
  logLinesCount,
  onChangeLogLinesCount,
  logSince,
  onChangeLogSince,
  logPollIntervalMs,
  onChangeLogPollInterval,
  selectedLogIds,
  onSetSelectedLogIds,
  onRefreshLogs,
  onSendSelectedToAi,
  onGoToDeploy,
}: LogsViewerViewProps) {
  const { tr } = useI18n();
  const [sourceRailOpen, setSourceRailOpen] = useState(true);
  const [sourceFilter, setSourceFilter] = useState("");
  const [customSource, setCustomSource] = useState("");
  const [bookmarks, setBookmarks] = useState<string[]>(() => loadLogBookmarks(host.id));

  const [levelFilter, setLevelFilter] = useState<"all" | LogSeverity>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [useRegex, setUseRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wrapLines, setWrapLines] = useState(false);
  const [followBottom, setFollowBottom] = useState(true);

  const [inspectedId, setInspectedId] = useState<string | null>(null);
  const [lastClickedIdx, setLastClickedIdx] = useState<number | null>(null);
  const [errorCursor, setErrorCursor] = useState(-1);
  const [matchCursor, setMatchCursor] = useState(-1);
  const [sendingAi, setSendingAi] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollRafRef = useRef<number | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(500);
  const [atBottom, setAtBottom] = useState(true);

  useEffect(() => {
    setBookmarks(loadLogBookmarks(host.id));
    setInspectedId(null);
    setLastClickedIdx(null);
    setErrorCursor(-1);
    setMatchCursor(-1);
  }, [host.id]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const sync = () => setViewportHeight(el.clientHeight || 500);
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
    };
  }, []);

  // Dismiss line inspector on Escape
  useEffect(() => {
    if (!inspectedId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !(e.target as HTMLElement)?.closest("input, textarea, select")) {
        setInspectedId(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [inspectedId]);

  const parsedLines = useMemo(() => parseLogLines(logs), [logs]);
  const hasAnyTimestamp = useMemo(
    () => parsedLines.some((l) => Boolean(l.timestamp)),
    [parsedLines]
  );

  const filteredResult = useMemo(
    () =>
      filterLogs(parsedLines, {
        level: levelFilter,
        query: searchQuery,
        useRegex,
        caseSensitive,
      }),
    [parsedLines, levelFilter, searchQuery, useRegex, caseSensitive]
  );

  const items = filteredResult.items;
  const counts = filteredResult.counts;
  const errorRowIndices = filteredResult.errorRowIndices;

  const selectedSet = useMemo(() => new Set(selectedLogIds), [selectedLogIds]);

  const inspectedIndex = useMemo(
    () => (inspectedId ? items.findIndex((l) => l.id === inspectedId) : -1),
    [items, inspectedId]
  );
  const inspectedRow: ParsedLogLine | null = inspectedIndex >= 0 ? items[inspectedIndex] : null;

  const isFileSource = logService.startsWith("/");
  const isBookmarked = logService !== "all" && bookmarks.includes(logService);

  // Auto-follow bottom when logs refresh (works for both virtualized and wrapped modes)
  useEffect(() => {
    if (!followBottom) return;
    const el = scrollRef.current;
    if (!el) return;
    if (wrapLines) {
      const raf = requestAnimationFrame(() => {
        el.scrollTop = el.scrollHeight;
        setAtBottom(true);
      });
      return () => cancelAnimationFrame(raf);
    }
    const targetTop = Math.max(0, items.length * ROW_HEIGHT + 28 - el.clientHeight);
    el.scrollTop = targetTop;
    setScrollTop(targetTop);
    setAtBottom(true);
  }, [items.length, followBottom, wrapLines]);

  const virtualized = !wrapLines && items.length > 100;
  const startIdx = virtualized
    ? Math.min(items.length, Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN))
    : 0;
  const endIdx = virtualized
    ? Math.min(items.length, startIdx + Math.ceil(viewportHeight / ROW_HEIGHT) + OVERSCAN * 2)
    : items.length;
  const padTop = virtualized ? startIdx * ROW_HEIGHT : 0;
  const padBottom = virtualized ? Math.max(0, items.length - endIdx) * ROW_HEIGHT : 0;

  const flashCopied = (key: string) => {
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
  };

  const copyText = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      flashCopied(key);
    } catch {
      // ignore clipboard errors
    }
  };

  const toggleBookmark = (src: string) => {
    const clean = src.trim();
    if (!clean || clean === "all") return;
    setBookmarks((prev) => {
      const next = prev.includes(clean) ? prev.filter((x) => x !== clean) : [clean, ...prev];
      saveLogBookmarks(host.id, next);
      return next;
    });
  };

  const handleOpenCustomSource = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = customSource.trim();
    if (!trimmed) return;
    onChangeLogService(trimmed);
  };

  const scrollToRow = (rowIndex: number) => {
    const el = scrollRef.current;
    if (!el || rowIndex < 0 || rowIndex >= items.length) return;
    setFollowBottom(false);
    if (!wrapLines) {
      const top = Math.max(0, rowIndex * ROW_HEIGHT - Math.floor(el.clientHeight / 2) + ROW_HEIGHT);
      el.scrollTop = top;
      setScrollTop(top);
    } else {
      const rowEl = el.querySelector<HTMLElement>(`[data-log-idx="${rowIndex}"]`);
      rowEl?.scrollIntoView({ block: "center" });
    }
    setInspectedId(items[rowIndex].id);
  };

  const jumpError = (delta: 1 | -1) => {
    if (errorRowIndices.length === 0) return;
    const nextPos =
      errorCursor < 0
        ? delta > 0
          ? 0
          : errorRowIndices.length - 1
        : (errorCursor + delta + errorRowIndices.length) % errorRowIndices.length;
    setErrorCursor(nextPos);
    scrollToRow(errorRowIndices[nextPos]);
  };

  const jumpMatch = (delta: 1 | -1) => {
    if (items.length === 0) return;
    const nextPos =
      matchCursor < 0
        ? delta > 0
          ? 0
          : items.length - 1
        : (matchCursor + delta + items.length) % items.length;
    setMatchCursor(nextPos);
    scrollToRow(nextPos);
  };

  const handleRowCheck = (rowIdx: number, id: string, shiftKey: boolean) => {
    if (shiftKey && lastClickedIdx !== null) {
      const lo = Math.min(lastClickedIdx, rowIdx);
      const hi = Math.max(lastClickedIdx, rowIdx);
      const next = new Set(selectedLogIds);
      for (let i = lo; i <= hi; i++) {
        next.add(items[i].id);
      }
      onSetSelectedLogIds(Array.from(next));
    } else {
      const next = new Set(selectedLogIds);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      onSetSelectedLogIds(Array.from(next));
    }
    setLastClickedIdx(rowIdx);
  };

  const handleExportLog = () => {
    const payload = formatLogsForExport(items);
    const blob = new Blob([payload], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const safeName = (host.name + "_" + (logService === "all" ? "system" : sourceBasename(logService)))
      .replace(/[^a-zA-Z0-9._-]+/g, "_");
    a.href = url;
    a.download = `${safeName}.log`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleCopyLogs = async () => {
    const targetLines =
      selectedLogIds.length > 0 ? items.filter((l) => selectedSet.has(l.id)) : items;
    await copyText(formatLogsForExport(targetLines), "toolbar-copy");
  };

  const handleAiHandoff = async (customLines?: ParsedLogLine[]) => {
    setSendingAi(true);
    try {
      const rawMap = new Map(logs.map((l) => [l.id, l]));
      const chosen = customLines
        ? customLines.map((p) => rawMap.get(p.id)).filter((x): x is LogStreamLine => Boolean(x))
        : items.map((p) => rawMap.get(p.id)).filter((x): x is LogStreamLine => Boolean(x));
      await onSendSelectedToAi(chosen.length > 0 ? chosen : logs);
    } finally {
      setSendingAi(false);
    }
  };

  const sf = sourceFilter.trim().toLowerCase();
  const filteredContainers = useMemo(
    () => (sf ? containers.filter((c) => c.name.toLowerCase().includes(sf)) : containers),
    [containers, sf]
  );
  const filteredUnits = useMemo(() => {
    const units = discoveredSources?.systemdUnits ?? [];
    return sf ? units.filter((u) => u.toLowerCase().includes(sf)) : units;
  }, [discoveredSources, sf]);
  const filteredFiles = useMemo(() => {
    const files = discoveredSources?.logFiles ?? [];
    return sf ? files.filter((f) => f.path.toLowerCase().includes(sf)) : files;
  }, [discoveredSources, sf]);
  const filteredBookmarks = useMemo(
    () => (sf ? bookmarks.filter((b) => b.toLowerCase().includes(sf)) : bookmarks),
    [bookmarks, sf]
  );

  const hasSendableLogs = selectedLogIds.length > 0 || counts.error > 0 || items.length > 0;
  const gridCols = hasAnyTimestamp
    ? "26px 46px 146px 42px minmax(0, 1fr)"
    : "26px 46px 42px minmax(0, 1fr)";

  return (
    <div className="flex-1 flex min-h-0 min-w-0 overflow-hidden" style={{ backgroundColor: "var(--bg-canvas)" }}>
      {/* Left Log Source Navigator */}
      {sourceRailOpen && (
        <aside
          className="w-[240px] shrink-0 border-r flex flex-col min-h-0"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          aria-label={tr("日志源导航", "Log Source Navigator")}
        >
          <div className="p-2.5 border-b space-y-2 shrink-0" style={{ borderColor: "var(--border-subtle)" }}>
            <form onSubmit={handleOpenCustomSource} className="flex items-center gap-1">
              <input
                type="text"
                value={customSource}
                onChange={(e) => setCustomSource(e.target.value)}
                placeholder={tr("/var/log/app.log 或服务名", "/var/log/app.log or service name")}
                className="rw-input flex-1 min-w-0 py-1 px-2 text-caption font-mono-code"
                title={tr(
                  "输入远端日志文件路径、systemd 服务名（如 nginx.service）或 Docker 容器名，按回车查看",
                  "Enter a remote log file path, systemd unit (e.g. nginx.service), or Docker container name and press Enter"
                )}
              />
              <button
                type="button"
                disabled={!customSource.trim()}
                onClick={() => toggleBookmark(customSource.trim())}
                className="rw-btn rw-btn-ghost p-1.5 shrink-0"
                title={tr("收藏此日志路径", "Bookmark this log source")}
              >
                <Star
                  className="w-3.5 h-3.5"
                  style={
                    bookmarks.includes(customSource.trim())
                      ? { color: "var(--status-warn)", fill: "var(--status-warn)" }
                      : undefined
                  }
                />
              </button>
            </form>

            <div className="flex items-center gap-1">
              <div className="relative flex-1 min-w-0">
                <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={sourceFilter}
                  onChange={(e) => setSourceFilter(e.target.value)}
                  placeholder={tr("筛选日志源...", "Filter sources...")}
                  className="rw-input w-full pl-6 pr-2 py-0.5 text-caption"
                />
              </div>
              <button
                type="button"
                disabled={discoveringSources || !isTauri}
                onClick={onDiscoverSources}
                className="rw-btn rw-btn-ghost p-1 shrink-0"
                title={tr("重新扫描服务器上的 systemd 服务与 /var/log 文件", "Rescan systemd units and /var/log files on server")}
                aria-label={tr("扫描日志源", "Scan log sources")}
              >
                <RefreshCw className={`w-3.5 h-3.5 ${discoveringSources ? "animate-spin" : ""}`} />
              </button>
            </div>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-2 space-y-3 text-caption">
            {/* 1. System Log */}
            <div className="space-y-0.5">
              <div className="px-2 py-0.5 text-micro font-medium text-[var(--text-muted)]">
                {tr("系统", "System")}
              </div>
              <button
                type="button"
                onClick={() => onChangeLogService("all")}
                className="w-full px-2 py-1.5 rounded-[var(--radius-sm)] flex items-center gap-2 text-left cursor-pointer transition-colors hover:bg-[var(--bg-hover)]"
                style={
                  logService === "all"
                    ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)", fontWeight: 600 }
                    : { color: "var(--text-secondary)" }
                }
              >
                <Server className="w-3.5 h-3.5 shrink-0 text-[var(--accent-primary)]" />
                <span className="truncate">{tr("系统日志 (Journald)", "System Logs (Journald)")}</span>
              </button>
            </div>

            {/* 2. Bookmarked Custom Sources */}
            {filteredBookmarks.length > 0 && (
              <div className="space-y-0.5">
                <div className="px-2 py-0.5 text-micro font-medium text-[var(--text-muted)]">
                  {tr(`收藏路径 (${filteredBookmarks.length})`, `Bookmarks (${filteredBookmarks.length})`)}
                </div>
                {filteredBookmarks.map((bm) => (
                  <div
                    key={bm}
                    className="group flex items-center gap-1 rounded-[var(--radius-sm)] px-2 py-1 hover:bg-[var(--bg-hover)]"
                    style={
                      logService === bm
                        ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)", fontWeight: 600 }
                        : { color: "var(--text-secondary)" }
                    }
                  >
                    <button
                      type="button"
                      onClick={() => onChangeLogService(bm)}
                      className="flex-1 min-w-0 flex items-center gap-1.5 text-left cursor-pointer"
                      title={bm}
                    >
                      <Star
                        className="w-3 h-3 shrink-0"
                        style={{ color: "var(--status-warn)", fill: "var(--status-warn)" }}
                      />
                      <span className="truncate font-mono-code">{bm.startsWith("/") ? sourceBasename(bm) : bm}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleBookmark(bm)}
                      className="opacity-0 group-hover:opacity-100 p-0.5 text-[var(--text-muted)] hover:text-[var(--status-err)] cursor-pointer"
                      title={tr("取消收藏", "Remove bookmark")}
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* 3. Docker Containers */}
            <div className="space-y-0.5">
              <div className="px-2 py-0.5 text-micro font-medium text-[var(--text-muted)]">
                {tr(`Docker 容器 (${filteredContainers.length})`, `Docker Containers (${filteredContainers.length})`)}
              </div>
              {filteredContainers.length === 0 ? (
                <div className="px-2 py-1 text-micro text-[var(--text-muted)]">
                  {tr("暂无运行容器", "No running containers")}
                </div>
              ) : (
                filteredContainers.map((c) => {
                  const active = logService === c.name;
                  const running = c.state === "running";
                  return (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => onChangeLogService(c.name)}
                      className="w-full px-2 py-1 rounded-[var(--radius-sm)] flex items-center gap-2 text-left cursor-pointer hover:bg-[var(--bg-hover)]"
                      style={
                        active
                          ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)", fontWeight: 600 }
                          : { color: "var(--text-secondary)" }
                      }
                      title={`${c.name}\n${c.image}\n${c.status}`}
                    >
                      <span
                        className="w-1.5 h-1.5 rounded-full shrink-0"
                        style={{ backgroundColor: running ? "var(--status-ok)" : "var(--text-muted)" }}
                      />
                      <Box className="w-3 h-3 shrink-0 text-[var(--accent-cyan)]" />
                      <span className="truncate font-mono-code">{c.name}</span>
                    </button>
                  );
                })
              )}
            </div>

            {/* 4. Systemd Units */}
            <div className="space-y-0.5">
              <div className="px-2 py-0.5 text-micro font-medium text-[var(--text-muted)]">
                {tr(`Systemd 服务 (${filteredUnits.length})`, `Systemd Units (${filteredUnits.length})`)}
              </div>
              {filteredUnits.length === 0 ? (
                <div className="px-2 py-1 text-micro text-[var(--text-muted)]">
                  {discoveringSources
                    ? tr("正在扫描...", "Scanning...")
                    : tr("点击上方刷新扫描服务", "Click refresh above to scan units")}
                </div>
              ) : (
                filteredUnits.map((unit) => (
                  <button
                    key={unit}
                    type="button"
                    onClick={() => onChangeLogService(unit)}
                    className="w-full px-2 py-1 rounded-[var(--radius-sm)] flex items-center gap-2 text-left cursor-pointer hover:bg-[var(--bg-hover)]"
                    style={
                      logService === unit
                        ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)", fontWeight: 600 }
                        : { color: "var(--text-secondary)" }
                    }
                    title={unit}
                  >
                    <ScrollText className="w-3 h-3 shrink-0 text-[var(--text-muted)]" />
                    <span className="truncate font-mono-code">{unit.replace(/\.service$/, "")}</span>
                  </button>
                ))
              )}
            </div>

            {/* 5. Log Files under /var/log */}
            <div className="space-y-0.5">
              <div className="px-2 py-0.5 text-micro font-medium text-[var(--text-muted)]">
                {tr(`日志文件 (${filteredFiles.length})`, `Log Files (${filteredFiles.length})`)}
              </div>
              {filteredFiles.length === 0 ? (
                <div className="px-2 py-1 text-micro text-[var(--text-muted)]">
                  {discoveringSources
                    ? tr("正在扫描...", "Scanning...")
                    : tr("可从「文件传输」右键或直接输入路径", "Open via Files right-click or enter path above")}
                </div>
              ) : (
                filteredFiles.map((f) => (
                  <button
                    key={f.path}
                    type="button"
                    onClick={() => onChangeLogService(f.path)}
                    className="w-full px-2 py-1 rounded-[var(--radius-sm)] flex items-center justify-between gap-1.5 text-left cursor-pointer hover:bg-[var(--bg-hover)]"
                    style={
                      logService === f.path
                        ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)", fontWeight: 600 }
                        : { color: "var(--text-secondary)" }
                    }
                    title={f.path}
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      <FileText className="w-3 h-3 shrink-0 text-[var(--text-muted)]" />
                      <span className="truncate font-mono-code">{sourceBasename(f.path)}</span>
                    </span>
                    <span className="text-micro font-mono-code tabular-nums text-[var(--text-muted)] shrink-0">
                      {formatBytes(f.sizeBytes)}
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>
        </aside>
      )}

      {/* Main Full-Width Log Console */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0">
        {/* Toolbar Row 1: Source & Live Tail Controls */}
        <div
          className="px-3 py-2 border-b flex items-center justify-between gap-2 flex-wrap shrink-0"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={() => setSourceRailOpen((v) => !v)}
              className="rw-btn rw-btn-ghost p-1 shrink-0"
              title={sourceRailOpen ? tr("收起日志源列表", "Collapse source navigator") : tr("展开日志源列表", "Expand source navigator")}
            >
              <PanelLeft className="w-3.5 h-3.5" />
            </button>
            <div
              className="flex items-center gap-1.5 px-2 py-0.5 rounded-[var(--radius-sm)] border min-w-0 max-w-[360px]"
              style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)" }}
            >
              <ScrollText className="w-3.5 h-3.5 text-[var(--accent-cyan)] shrink-0" />
              <span className="font-mono-code text-caption font-medium text-[var(--text-primary)] truncate" title={logService}>
                {sourceDisplayLabel(logService, tr)}
              </span>
              {logService !== "all" && (
                <button
                  type="button"
                  onClick={() => toggleBookmark(logService)}
                  className="p-0.5 shrink-0 cursor-pointer text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  title={isBookmarked ? tr("取消收藏", "Remove bookmark") : tr("收藏此日志源", "Bookmark this log source")}
                >
                  <Star
                    className="w-3 h-3"
                    style={
                      isBookmarked
                        ? { color: "var(--status-warn)", fill: "var(--status-warn)" }
                        : undefined
                    }
                  />
                </button>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1.5 flex-wrap shrink-0 text-caption">
            <select
              value={logLinesCount}
              onChange={(e) => onChangeLogLinesCount(Number(e.target.value))}
              className="rw-input py-0.5 px-2 text-caption font-mono-code"
              title={tr("读取末尾行数", "Tail line count")}
            >
              <option value={100}>{tr("100 行", "100 lines")}</option>
              <option value={300}>{tr("300 行", "300 lines")}</option>
              <option value={500}>{tr("500 行", "500 lines")}</option>
              <option value={1000}>{tr("1000 行", "1000 lines")}</option>
              <option value={2000}>{tr("2000 行", "2000 lines")}</option>
            </select>

            {!isFileSource && (
              <select
                value={logSince}
                onChange={(e) => onChangeLogSince(e.target.value)}
                className="rw-input py-0.5 px-2 text-caption font-mono-code"
                title={tr("时间范围 (--since)", "Time range (--since)")}
              >
                <option value="">{tr("不限时间", "All time")}</option>
                <option value="15m">{tr("最近 15m", "Last 15m")}</option>
                <option value="1h">{tr("最近 1h", "Last 1h")}</option>
                <option value="6h">{tr("最近 6h", "Last 6h")}</option>
                <option value="24h">{tr("最近 24h", "Last 24h")}</option>
              </select>
            )}

            <label
              className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[var(--radius-sm)] border"
              style={{
                backgroundColor: logPollIntervalMs > 0 ? "var(--status-ok-soft)" : "var(--bg-elevated)",
                borderColor: logPollIntervalMs > 0 ? "var(--status-ok)" : "var(--border-subtle)",
              }}
              title={tr("实时追踪 (Live Tail) 自动刷新间隔", "Live Tail auto-refresh interval")}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${logPollIntervalMs > 0 ? "rw-pulse" : ""}`}
                style={{
                  backgroundColor: logPollIntervalMs > 0 ? "var(--status-ok)" : "var(--text-muted)",
                }}
              />
              <select
                value={logPollIntervalMs}
                onChange={(e) => onChangeLogPollInterval(Number(e.target.value))}
                className="bg-transparent text-caption font-mono-code text-[var(--text-primary)] outline-none cursor-pointer"
              >
                <option value={0}>{tr("实时: 关", "Live: Off")}</option>
                <option value={2000}>{tr("实时: 2s", "Live: 2s")}</option>
                <option value={5000}>{tr("实时: 5s", "Live: 5s")}</option>
                <option value={10000}>{tr("实时: 10s", "Live: 10s")}</option>
              </select>
            </label>

            <button
              type="button"
              onClick={() => setFollowBottom((v) => !v)}
              className="rw-btn py-1 px-2 text-caption"
              style={
                followBottom
                  ? { backgroundColor: "var(--accent-primary-soft)", color: "var(--accent-primary)" }
                  : undefined
              }
              title={tr("自动滚动到底部锁定最新日志", "Auto-scroll and pin to bottom")}
            >
              <ArrowDown className="w-3 h-3" />
              {tr("锁定底部", "Follow")}
            </button>

            <button
              type="button"
              disabled={loadingLogs}
              onClick={onRefreshLogs}
              className="rw-btn py-1 px-2 text-caption"
              title={tr("立即刷新日志", "Refresh logs now")}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingLogs ? "animate-spin" : ""}`} />
              {tr("刷新", "Refresh")}
            </button>
          </div>
        </div>

        {/* Toolbar Row 2: Search, Level Filter Pills, View & Actions */}
        <div
          className="px-3 py-1.5 border-b flex items-center justify-between gap-2 flex-wrap shrink-0"
          style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-1.5 flex-wrap min-w-0">
            <div className="relative flex items-center">
              <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setMatchCursor(-1);
                }}
                placeholder={tr("搜索关键词或正则...", "Search keyword or regex...")}
                className="rw-input pl-6 pr-16 py-0.5 w-[210px] text-caption font-mono-code"
              />
              <div className="absolute right-1 flex items-center gap-0.5">
                <button
                  type="button"
                  onClick={() => setCaseSensitive((v) => !v)}
                  className="px-1 py-0.2 rounded text-micro font-mono-code cursor-pointer"
                  style={
                    caseSensitive
                      ? { backgroundColor: "var(--accent-primary-soft)", color: "var(--accent-primary)" }
                      : { color: "var(--text-muted)" }
                  }
                  title={tr("区分大小写", "Match Case")}
                >
                  Aa
                </button>
                <button
                  type="button"
                  onClick={() => setUseRegex((v) => !v)}
                  className="px-1 py-0.2 rounded text-micro font-mono-code cursor-pointer"
                  style={
                    useRegex
                      ? { backgroundColor: "var(--accent-primary-soft)", color: "var(--accent-primary)" }
                      : { color: "var(--text-muted)" }
                  }
                  title={tr("启用正则表达式", "Use Regular Expression")}
                >
                  .*
                </button>
              </div>
            </div>

            {filteredResult.regexError && (
              <span className="text-micro text-[var(--status-err)] truncate max-w-[160px]" title={filteredResult.regexError}>
                {tr("正则无效", "Invalid regex")}
              </span>
            )}

            {searchQuery.trim() && !filteredResult.regexError && (
              <div className="inline-flex items-center gap-0.5 text-micro font-mono-code tabular-nums text-[var(--text-muted)]">
                <span>{tr(`${items.length} 条`, `${items.length} hits`)}</span>
                <button type="button" onClick={() => jumpMatch(-1)} className="rw-btn rw-btn-ghost p-0.5" title={tr("上一条匹配", "Previous match")}>
                  <ChevronUp className="w-3 h-3" />
                </button>
                <button type="button" onClick={() => jumpMatch(1)} className="rw-btn rw-btn-ghost p-0.5" title={tr("下一条匹配", "Next match")}>
                  <ChevronDown className="w-3 h-3" />
                </button>
              </div>
            )}

            {/* Level Filter Pills */}
            <div
              className="inline-flex items-center p-0.5 rounded-[var(--radius-sm)] border"
              style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
            >
              {(
                [
                  { id: "all", label: tr("全部", "ALL"), count: counts.total, color: "var(--text-secondary)" },
                  { id: "error", label: "ERROR", count: counts.error, color: "var(--status-err)" },
                  { id: "warn", label: "WARN", count: counts.warn, color: "var(--status-warn)" },
                  { id: "info", label: "INFO", count: counts.info, color: "var(--accent-cyan)" },
                  { id: "debug", label: "DEBUG", count: counts.debug, color: "var(--text-muted)" },
                ] as const
              ).map((lvl) => {
                const active = levelFilter === lvl.id;
                return (
                  <button
                    key={lvl.id}
                    type="button"
                    onClick={() => setLevelFilter(lvl.id)}
                    className="px-2 py-0.5 rounded-[var(--radius-xs)] text-micro font-medium cursor-pointer inline-flex items-center gap-1"
                    style={
                      active
                        ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)" }
                        : { color: "var(--text-muted)" }
                    }
                  >
                    <span>{lvl.label}</span>
                    {lvl.count > 0 && (
                      <span className="font-mono-code tabular-nums" style={{ color: lvl.color }}>
                        {lvl.count}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            {errorRowIndices.length > 0 && (
              <div className="inline-flex items-center gap-0.5">
                <button
                  type="button"
                  onClick={() => jumpError(-1)}
                  className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-micro text-[var(--status-err)]"
                  title={tr("跳转到上一条报错", "Previous error")}
                >
                  <ChevronUp className="w-3 h-3" />{tr("报错", "Error")}
                </button>
                <button
                  type="button"
                  onClick={() => jumpError(1)}
                  className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-micro text-[var(--status-err)]"
                  title={tr("跳转到下一条报错", "Next error")}
                >
                  <ChevronDown className="w-3 h-3" />{tr("报错", "Error")}
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setWrapLines((v) => !v)}
              className="rw-btn rw-btn-ghost py-0.5 px-2 text-caption"
              style={
                wrapLines
                  ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)" }
                  : undefined
              }
              title={
                wrapLines
                  ? tr("切换为不换行（横向滚动，适合对齐长日志）", "Disable word wrap (horizontal scroll)")
                  : tr("切换为自动换行", "Enable word wrap")
              }
            >
              <WrapText className="w-3 h-3" />
              {wrapLines ? tr("换行", "Wrap") : tr("不换行", "No Wrap")}
            </button>

            <button
              type="button"
              disabled={items.length === 0}
              onClick={() => void handleCopyLogs()}
              className="rw-btn rw-btn-ghost py-0.5 px-2 text-caption"
              title={
                selectedLogIds.length > 0
                  ? tr(`复制选中的 ${selectedLogIds.length} 行`, `Copy ${selectedLogIds.length} selected lines`)
                  : tr("复制当前筛选结果", "Copy filtered logs")
              }
            >
              {copiedKey === "toolbar-copy" ? (
                <Check className="w-3 h-3 text-[var(--status-ok)]" />
              ) : (
                <Copy className="w-3 h-3" />
              )}
              {selectedLogIds.length > 0 ? tr(`复制 (${selectedLogIds.length})`, `Copy (${selectedLogIds.length})`) : tr("复制", "Copy")}
            </button>

            <button
              type="button"
              disabled={items.length === 0}
              onClick={handleExportLog}
              className="rw-btn rw-btn-ghost py-0.5 px-2 text-caption"
              title={tr("导出当前筛选日志为 .log 文件", "Export filtered logs as .log file")}
            >
              <Download className="w-3 h-3" />
              {tr("导出", "Export")}
            </button>

            {counts.error > 0 && (
              <button
                type="button"
                onClick={() => onSetSelectedLogIds(items.filter((l) => l.level === "error").map((l) => l.id))}
                className="px-2 py-0.5 rounded-[var(--radius-sm)] text-caption font-medium cursor-pointer"
                style={{ backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }}
              >
                {tr("全选报错", "Select Errors")}
              </button>
            )}

            <button
              type="button"
              disabled={sendingAi || !hasSendableLogs}
              onClick={() => void handleAiHandoff()}
              className={`rw-btn py-0.5 px-2.5 text-caption ${selectedLogIds.length > 0 || counts.error > 0 ? "rw-btn-primary" : ""}`}
            >
              <Sparkles className="w-3 h-3" />
              {sendingAi ? tr("打包中...", "Packing...") : tr("回传 AI 诊断", "Send to AI")}
            </button>
          </div>
        </div>

        {/* High-Density Log Console Body */}
        <div className="relative flex-1 min-h-0 flex flex-col" style={{ backgroundColor: "var(--code-bg)" }}>
          <div
            ref={scrollRef}
            onScroll={() => {
              if (scrollRafRef.current !== null) return;
              scrollRafRef.current = requestAnimationFrame(() => {
                scrollRafRef.current = null;
                const el = scrollRef.current;
                if (!el) return;
                setScrollTop(el.scrollTop);
                const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 36;
                setAtBottom(nearBottom);
                if (!nearBottom && followBottom) setFollowBottom(false);
              });
            }}
            className={`flex-1 min-h-0 overflow-y-auto rw-scroll selectable ${wrapLines ? "overflow-x-hidden" : "overflow-x-auto"}`}
          >
            {items.length === 0 ? (
              !isTauri && logs.length === 0 ? (
                <div className="p-8 flex items-center justify-center">
                  <WebPreviewNoticeCard
                    compact
                    featureTitle={tr("日志中心 (Live Tail)", "Log Center (Live Tail)")}
                    featureDescription={tr(
                      `桌面端启动后将直接连接 ${host.name}，支持系统日志 (Journald/syslog)、Docker 容器、systemd 服务及任意远程日志文件实时追踪、正则高亮与结构化 JSON 检视。`,
                      `Connects directly to ${host.name} in the desktop app with Live Tail, regex highlighting, and structured JSON inspection for Journald/syslog, Docker containers, systemd units, and remote log files.`
                    )}
                    hostLabel={`${host.username}@${host.host}:${host.port}`}
                    onGoToDeploy={onGoToDeploy}
                  />
                </div>
              ) : (
                <div className="py-16 text-center space-y-1.5 text-footnote text-[var(--text-muted)]">
                  <ScrollText className="w-6 h-6 mx-auto opacity-50" />
                  <div>
                    {logs.length === 0
                      ? tr("暂未读取到日志内容", "No log output loaded yet")
                      : tr("当前筛选条件下无匹配日志", "No logs match the current filters")}
                  </div>
                  {logs.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setLevelFilter("all");
                        setSearchQuery("");
                      }}
                      className="text-caption text-[var(--accent-primary)] hover:underline cursor-pointer"
                    >
                      {tr("重置筛选条件", "Reset Filters")}
                    </button>
                  )}
                </div>
              )
            ) : (
              <div className={wrapLines ? "w-full" : "min-w-full w-max"}>
                {/* Sticky Column Header */}
                <div
                  className="sticky top-0 z-10 grid items-center h-[26px] px-2 border-b text-micro font-mono-code font-medium text-[var(--text-muted)] select-none"
                  style={{
                    gridTemplateColumns: gridCols,
                    backgroundColor: "var(--bg-panel)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <span className="flex items-center justify-center">
                    <input
                      type="checkbox"
                      aria-label={tr("全选当前显示日志", "Select all visible log lines")}
                      checked={items.length > 0 && selectedLogIds.length === items.length}
                      onChange={(e) =>
                        onSetSelectedLogIds(e.target.checked ? items.map((l) => l.id) : [])
                      }
                      className="cursor-pointer"
                    />
                  </span>
                  <span className="text-right pr-2">#</span>
                  {hasAnyTimestamp && <span className="pr-2">{tr("时间", "Time")}</span>}
                  <span>{tr("级别", "Level")}</span>
                  <span className="pl-2">{tr("日志内容", "Message")}</span>
                </div>

                <div style={{ paddingTop: padTop, paddingBottom: padBottom + 16 }}>
                  {items.slice(startIdx, endIdx).map((line, localIdx) => {
                    const rowIdx = startIdx + localIdx;
                    const checked = selectedSet.has(line.id);
                    const inspected = inspectedId === line.id;
                    const st = levelStyle(line.level);
                    const segments = searchQuery.trim()
                      ? highlightLogMessage(line.message, searchQuery, useRegex, caseSensitive)
                      : null;

                    return (
                      <div
                        key={line.id}
                        data-log-idx={rowIdx}
                        onClick={() => {
                          if (window.getSelection()?.toString().trim()) return;
                          setInspectedId((cur) => (cur === line.id ? null : line.id));
                        }}
                        className={`grid items-start px-2 font-mono-code text-[12px] cursor-pointer transition-colors hover:bg-[var(--code-hover)] ${
                          wrapLines ? "py-[3px] min-h-[24px]" : "h-[24px] leading-[24px] whitespace-nowrap"
                        }`}
                        style={{
                          gridTemplateColumns: gridCols,
                          backgroundColor: inspected
                            ? "color-mix(in srgb, var(--accent-primary) 16%, transparent)"
                            : checked
                              ? "var(--status-err-soft)"
                              : st.rowBg,
                          boxShadow: inspected ? "inset 0 0 0 1px var(--accent-primary)" : undefined,
                        }}
                      >
                        <span
                          className="flex items-center justify-center h-[24px]"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) =>
                              handleRowCheck(rowIdx, line.id, (e.nativeEvent as MouseEvent).shiftKey)
                            }
                            className="cursor-pointer"
                          />
                        </span>
                        <span className="text-right pr-2 text-micro tabular-nums text-[var(--code-muted)] opacity-70 select-none">
                          {line.lineNumber}
                        </span>
                        {hasAnyTimestamp && (
                          <span className="pr-2 text-[11px] tabular-nums text-[var(--code-muted)] truncate">
                            {line.timestamp || "—"}
                          </span>
                        )}
                        <span className="flex items-center h-[24px]">
                          <span
                            className="px-1 rounded text-[10px] font-semibold leading-[16px] tracking-tight"
                            style={{ color: st.fg, backgroundColor: st.bg }}
                          >
                            {st.label}
                          </span>
                        </span>
                        <span
                          className={`pl-2 ${wrapLines ? "break-all whitespace-pre-wrap" : "whitespace-pre"}`}
                          style={{
                            color:
                              line.level === "error"
                                ? "var(--status-err)"
                                : line.level === "warn"
                                  ? "var(--status-warn)"
                                  : line.level === "debug"
                                    ? "var(--text-muted)"
                                    : "var(--code-text)",
                          }}
                        >
                          {segments
                            ? segments.map((seg, i) =>
                                seg.hit ? (
                                  <mark
                                    key={i}
                                    className="rounded-[2px] px-[1px]"
                                    style={{
                                      backgroundColor: "var(--accent-primary)",
                                      color: "var(--accent-fg)",
                                    }}
                                  >
                                    {seg.text}
                                  </mark>
                                ) : (
                                  <span key={i}>{seg.text}</span>
                                )
                              )
                            : line.message}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Floating jump-to-bottom button */}
          {!atBottom && items.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setFollowBottom(true);
                const el = scrollRef.current;
                if (el) {
                  el.scrollTop = el.scrollHeight;
                  setScrollTop(el.scrollTop);
                  setAtBottom(true);
                }
              }}
              className="rw-btn absolute bottom-3 right-4 z-20 py-1 px-2.5 text-caption shadow-lg"
              style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)" }}
            >
              <ArrowDown className="w-3 h-3 text-[var(--accent-primary)]" />
              {tr("回到底部", "Jump to bottom")}
            </button>
          )}
        </div>

        {/* Collapsible Bottom Line Inspector Drawer */}
        {inspectedRow && (
          <div
            className="h-[210px] shrink-0 border-t flex flex-col min-h-0"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-default)" }}
          >
            <div
              className="px-3 py-1.5 border-b flex items-center justify-between gap-2 shrink-0 text-caption"
              style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
            >
              <div className="flex items-center gap-2 min-w-0">
                <span className="font-mono-code tabular-nums font-semibold text-[var(--text-primary)]">
                  {tr(`行 #${inspectedRow.lineNumber}`, `Line #${inspectedRow.lineNumber}`)}
                </span>
                <span
                  className="px-1.5 py-0.5 rounded text-micro font-semibold"
                  style={{
                    color: levelStyle(inspectedRow.level).fg,
                    backgroundColor: levelStyle(inspectedRow.level).bg,
                  }}
                >
                  {inspectedRow.level.toUpperCase()}
                </span>
                {inspectedRow.timestamp && (
                  <span className="font-mono-code tabular-nums text-[var(--text-muted)]">
                    {inspectedRow.timestamp}
                  </span>
                )}
                <span className="font-mono-code text-[var(--text-muted)] truncate">
                  {inspectedRow.service}
                </span>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => void copyText(inspectedRow.cleanText, "insp-line")}
                  className="rw-btn rw-btn-ghost py-0.5 px-2 text-micro"
                >
                  {copiedKey === "insp-line" ? <Check className="w-3 h-3 text-[var(--status-ok)]" /> : <Copy className="w-3 h-3" />}
                  {tr("复制本行", "Copy Line")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const lo = Math.max(0, inspectedIndex - 10);
                    const hi = Math.min(items.length, inspectedIndex + 11);
                    void copyText(formatLogsForExport(items.slice(lo, hi)), "insp-ctx");
                  }}
                  className="rw-btn rw-btn-ghost py-0.5 px-2 text-micro"
                >
                  {copiedKey === "insp-ctx" ? <Check className="w-3 h-3 text-[var(--status-ok)]" /> : <Copy className="w-3 h-3" />}
                  {tr("复制前后 10 行", "Copy ±10 Lines")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const lo = Math.max(0, inspectedIndex - 10);
                    const hi = Math.min(items.length, inspectedIndex + 11);
                    void handleAiHandoff(items.slice(lo, hi));
                  }}
                  className="rw-btn py-0.5 px-2 text-micro"
                >
                  <Sparkles className="w-3 h-3 text-[var(--accent-primary)]" />
                  {tr("发送上下文给 AI", "Send Context to AI")}
                </button>
                <button
                  type="button"
                  onClick={() => setInspectedId(null)}
                  className="rw-btn rw-btn-ghost p-1"
                  title={tr("关闭详情面板 (Esc)", "Close inspector (Esc)")}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-3 grid grid-cols-1 lg:grid-cols-2 gap-3">
              <div className="min-w-0 space-y-1">
                <div className="text-micro font-medium text-[var(--text-muted)]">
                  {tr("原始日志内容", "Raw Log Line")}
                </div>
                <pre
                  className="m-0 p-2.5 rounded-[var(--radius-sm)] border font-mono-code text-[12px] leading-relaxed whitespace-pre-wrap break-words selectable"
                  style={{
                    backgroundColor: "var(--code-bg)",
                    borderColor: "var(--border-subtle)",
                    color: inspectedRow.level === "error" ? "var(--status-err)" : "var(--code-text)",
                  }}
                >
                  {inspectedRow.cleanText}
                </pre>
              </div>
              {inspectedRow.jsonPretty && (
                <div className="min-w-0 space-y-1">
                  <div className="text-micro font-medium text-[var(--text-muted)] flex items-center gap-1">
                    <AlertTriangle className="w-3 h-3 text-[var(--accent-cyan)]" />
                    {tr("结构化 JSON 视图", "Formatted JSON")}
                  </div>
                  <pre
                    className="m-0 p-2.5 rounded-[var(--radius-sm)] border font-mono-code text-[12px] leading-relaxed overflow-x-auto selectable"
                    style={{
                      backgroundColor: "var(--code-bg)",
                      borderColor: "var(--border-subtle)",
                      color: "var(--code-text)",
                    }}
                  >
                    {inspectedRow.jsonPretty}
                  </pre>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
