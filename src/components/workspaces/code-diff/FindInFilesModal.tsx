import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  CornerDownLeft,
  Filter,
  List,
  Loader2,
  Replace,
  Search,
  TreePine,
  X,
} from "lucide-react";
import { isImeComposing } from "@/lib/keyboard";
import { riffwaveApi } from "@/lib/riffwave-api";
import { tokenizeCodeLine } from "@/lib/syntax";
import type {
  ReplaceInWorkspaceResult,
  SearchMatchItem,
  SearchWorkspaceResult,
  WindowedFileContent,
} from "@/types/riffwave";
import {
  getFileName,
  getLanguageDotColor,
  getParentDir,
  groupSearchMatches,
  inferLanguageTag,
  parseGlobList,
  sanitizeTokenClass,
} from "./types";

export interface FindInFilesModalProps {
  open: boolean;
  mode: "search" | "replace";
  workspacePath: string;
  isTauri: boolean;
  initialQuery?: string;
  initialScopePath?: string | null;
  activeFilePath?: string | null;
  respectGitignore: boolean;
  onClose: () => void;
  onOpenMatch: (path: string, lineNumber: number, matchRange?: [number, number]) => void;
  onFilesReplaced?: (changedPaths: string[]) => void;
  onNotify?: (
    kind: "info" | "success" | "warn" | "error",
    title: string,
    detail?: string
  ) => void;
}

type SearchScopeMode = "workspace" | "folder" | "file";
type ResultsViewMode = "list" | "tree";

const PREVIEW_RADIUS = 8;
const PREVIEW_LIMIT = 22;

function renderHighlightedSnippet(
  lineText: string,
  ranges: Array<[number, number]>,
  fallbackQuery: string,
  caseSensitive: boolean,
  trimLeading: boolean
) {
  const leadingTrim = trimLeading ? lineText.length - lineText.trimStart().length : 0;
  const text = trimLeading ? lineText.trim() : lineText;
  if (!text) return <span>&nbsp;</span>;

  const normalized = ranges
    .map(([start, end]) => [Math.max(0, start - leadingTrim), Math.max(0, end - leadingTrim)] as [number, number])
    .filter(([s, e]) => e > s && s < text.length)
    .sort((a, b) => a[0] - b[0]);

  if (normalized.length === 0 && fallbackQuery.trim()) {
    const q = fallbackQuery.trim();
    const hay = caseSensitive ? text : text.toLowerCase();
    const needle = caseSensitive ? q : q.toLowerCase();
    const idx = hay.indexOf(needle);
    if (idx >= 0) normalized.push([idx, idx + needle.length]);
  }

  if (normalized.length === 0) return <span>{text}</span>;

  const parts: Array<{ text: string; hit: boolean }> = [];
  let cursor = 0;
  for (const [s, e] of normalized) {
    const start = Math.max(cursor, s);
    const end = Math.min(text.length, e);
    if (start > cursor) {
      parts.push({ text: text.slice(cursor, start), hit: false });
    }
    if (end > start) {
      parts.push({ text: text.slice(start, end), hit: true });
      cursor = end;
    }
  }
  if (cursor < text.length) {
    parts.push({ text: text.slice(cursor), hit: false });
  }

  return (
    <>
      {parts.map((part, idx) =>
        part.hit ? (
          <mark
            key={idx}
            className="rounded-[var(--radius-xs)] px-0.5 font-medium"
            style={{
              backgroundColor: "var(--accent-primary-soft)",
              color: "var(--accent-primary)",
            }}
          >
            {part.text}
          </mark>
        ) : (
          <span key={idx}>{part.text}</span>
        )
      )}
    </>
  );
}

/** Render a syntax-highlighted preview line with exact UTF-16 match range overlays */
function renderHighlightedCodeLine(
  lineText: string,
  language: string,
  ranges: Array<[number, number]>
) {
  if (!lineText) return <span>&nbsp;</span>;
  const tokens = tokenizeCodeLine(lineText, language);

  if (ranges.length === 0) {
    return (
      <>
        {tokens.map((tok, idx) => (
          <span key={idx} className={sanitizeTokenClass(tok.cls)}>
            {tok.text}
          </span>
        ))}
      </>
    );
  }

  const sorted = [...ranges]
    .filter(([s, e]) => e > s && s < lineText.length)
    .sort((a, b) => a[0] - b[0]);

  const segments: Array<{ text: string; cls?: string; hit: boolean }> = [];
  let offset = 0;
  for (const tok of tokens) {
    const tokStart = offset;
    const tokEnd = offset + tok.text.length;
    offset = tokEnd;
    const cls = sanitizeTokenClass(tok.cls);

    let cursor = tokStart;
    for (const [ms, me] of sorted) {
      const hitStart = Math.max(tokStart, ms);
      const hitEnd = Math.min(tokEnd, me);
      if (hitEnd <= cursor || hitStart >= tokEnd) continue;
      if (hitStart > cursor) {
        segments.push({
          text: lineText.slice(cursor, hitStart),
          cls,
          hit: false,
        });
      }
      segments.push({
        text: lineText.slice(hitStart, hitEnd),
        cls,
        hit: true,
      });
      cursor = hitEnd;
    }
    if (cursor < tokEnd) {
      segments.push({
        text: lineText.slice(cursor, tokEnd),
        cls,
        hit: false,
      });
    }
  }

  return (
    <>
      {segments.map((seg, idx) =>
        seg.hit ? (
          <mark
            key={idx}
            className="rounded-[2px]"
            style={{
              backgroundColor: "var(--accent-primary-soft)",
              color: "var(--text-primary)",
              boxShadow: "0 0 0 1px var(--accent-primary)",
            }}
          >
            {seg.text}
          </mark>
        ) : (
          <span key={idx} className={seg.cls}>
            {seg.text}
          </span>
        )
      )}
    </>
  );
}

export function FindInFilesModal({
  open,
  mode: initialMode,
  workspacePath,
  isTauri,
  initialQuery = "",
  initialScopePath = null,
  activeFilePath = null,
  respectGitignore,
  onClose,
  onOpenMatch,
  onFilesReplaced,
  onNotify,
}: FindInFilesModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const queryInputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const includeGlobInputRef = useRef<HTMLInputElement>(null);
  const excludeGlobInputRef = useRef<HTMLInputElement>(null);
  const activeRowRef = useRef<HTMLButtonElement>(null);
  const searchSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const previewCacheRef = useRef<Map<string, WindowedFileContent>>(new Map());

  const [mode, setMode] = useState<"search" | "replace">(initialMode);
  const [query, setQuery] = useState(initialQuery);
  const [replacement, setReplacement] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [isRegex, setIsRegex] = useState(false);
  const [showFilters, setShowFilters] = useState(false);
  const [includeGlobRaw, setIncludeGlobRaw] = useState("");
  const [excludeGlobRaw, setExcludeGlobRaw] = useState("");
  const [scopeMode, setScopeMode] = useState<SearchScopeMode>(
    initialScopePath ? "folder" : "workspace"
  );
  const [scopePath, setScopePath] = useState<string | null>(initialScopePath);
  const [viewMode, setViewMode] = useState<ResultsViewMode>("list");
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SearchWorkspaceResult | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);

  const [previewWindow, setPreviewWindow] = useState<WindowedFileContent | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [replacePreview, setReplacePreview] = useState<ReplaceInWorkspaceResult | null>(null);
  const [replaceBusy, setReplaceBusy] = useState(false);
  const [confirmReplace, setConfirmReplace] = useState(false);

  // Sync dialog open/close and reset transient state when opening
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      setMode(initialMode);
      if (initialQuery) setQuery(initialQuery);
      setScopePath(initialScopePath);
      setScopeMode(initialScopePath ? "folder" : "workspace");
      setShowFilters(Boolean(initialScopePath));
      setConfirmReplace(false);
      setReplacePreview(null);
      previewCacheRef.current.clear();
      requestAnimationFrame(() => {
        queryInputRef.current?.focus();
        queryInputRef.current?.select();
      });
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open, initialMode, initialQuery, initialScopePath]);

  // Clear preview cache on workspace switch
  useEffect(() => {
    previewCacheRef.current.clear();
    setResult(null);
    setError(null);
    setPreviewWindow(null);
    setReplacePreview(null);
    setConfirmReplace(false);
  }, [workspacePath]);

  const effectiveScopePath = useMemo<string | null>(() => {
    if (scopeMode === "folder" && scopePath?.trim()) return scopePath.trim();
    if (scopeMode === "file" && activeFilePath?.trim()) return activeFilePath.trim();
    return null;
  }, [scopeMode, scopePath, activeFilePath]);

  const buildSearchOptions = useCallback(
    () => ({
      query,
      isRegex,
      caseSensitive,
      wholeWord,
      includeGlobs: parseGlobList(includeGlobRaw),
      excludeGlobs: parseGlobList(excludeGlobRaw),
      scopePath: effectiveScopePath,
      respectGitignore,
      includeHidden: false,
      maxResults: 2000,
    }),
    [query, isRegex, caseSensitive, wholeWord, includeGlobRaw, excludeGlobRaw, effectiveScopePath, respectGitignore]
  );

  const runSearch = useCallback(async () => {
    if (!open) return;
    const seq = ++searchSeqRef.current;
    setConfirmReplace(false);
    setReplacePreview(null);

    if (!query.trim()) {
      setResult(null);
      setError(null);
      setLoading(false);
      setSelectedIndex(0);
      return;
    }

    if (!isTauri || !workspacePath.trim()) {
      setResult(null);
      setError(null);
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const res = await riffwaveApi.searchWorkspaceV2(workspacePath, buildSearchOptions());
      if (seq === searchSeqRef.current) {
        setResult(res);
        setSelectedIndex(0);
      }
    } catch (err) {
      if (seq === searchSeqRef.current) {
        setResult(null);
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seq === searchSeqRef.current) {
        setLoading(false);
      }
    }
  }, [open, query, isTauri, workspacePath, buildSearchOptions]);

  // Debounced live search when modal is open
  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => {
      void runSearch();
    }, 200);
    return () => window.clearTimeout(timer);
  }, [open, runSearch]);

  const matches = useMemo(() => result?.matches ?? [], [result]);
  const grouped = useMemo(() => groupSearchMatches(matches), [matches]);

  // Flat list of matches in display order (matches tree grouping when in tree mode)
  const orderedMatches = useMemo<SearchMatchItem[]>(() => {
    if (viewMode === "list") return matches;
    const items: SearchMatchItem[] = [];
    for (const g of grouped) {
      if (!collapsedDirs[g.path]) {
        items.push(...g.matches);
      }
    }
    return items;
  }, [viewMode, matches, grouped, collapsedDirs]);

  const activeMatch = orderedMatches[selectedIndex] ?? null;

  useEffect(() => {
    if (selectedIndex >= orderedMatches.length && orderedMatches.length > 0) {
      setSelectedIndex(0);
    }
  }, [selectedIndex, orderedMatches.length]);

  useEffect(() => {
    activeRowRef.current?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex]);

  // Live syntax-highlighted code preview loader with per-window cache
  useEffect(() => {
    if (!open || !isTauri || !workspacePath.trim() || !activeMatch) {
      setPreviewWindow(null);
      setPreviewError(null);
      setPreviewLoading(false);
      return;
    }

    const startLine = Math.max(1, activeMatch.lineNumber - PREVIEW_RADIUS);
    const cacheKey = `${workspacePath}::${activeMatch.path}::${startLine}`;
    const cached = previewCacheRef.current.get(cacheKey);
    if (cached) {
      setPreviewWindow(cached);
      setPreviewError(null);
      setPreviewLoading(false);
      return;
    }

    const seq = ++previewSeqRef.current;
    setPreviewLoading(true);
    setPreviewError(null);
    riffwaveApi
      .readFileWindow(workspacePath, activeMatch.path, startLine, PREVIEW_LIMIT)
      .then((win) => {
        previewCacheRef.current.set(cacheKey, win);
        if (seq === previewSeqRef.current) {
          setPreviewWindow(win);
        }
      })
      .catch((err) => {
        if (seq === previewSeqRef.current) {
          setPreviewWindow(null);
          setPreviewError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (seq === previewSeqRef.current) {
          setPreviewLoading(false);
        }
      });
  }, [open, isTauri, workspacePath, activeMatch]);

  const openMatchAndClose = useCallback(
    (match: SearchMatchItem) => {
      onOpenMatch(match.path, match.lineNumber, match.matchRanges[0]);
      onClose();
    },
    [onOpenMatch, onClose]
  );

  const handleDryRunReplace = async () => {
    if (!isTauri || !workspacePath.trim() || !query.trim()) return;
    setReplaceBusy(true);
    setError(null);
    try {
      const preview = await riffwaveApi.replaceInWorkspace(
        workspacePath,
        buildSearchOptions(),
        replacement,
        true
      );
      setReplacePreview(preview);
      setConfirmReplace(preview.replacements > 0);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setReplaceBusy(false);
    }
  };

  const handleApplyReplace = async () => {
    if (!isTauri || !workspacePath.trim() || !query.trim()) return;
    setReplaceBusy(true);
    setError(null);
    try {
      const applied = await riffwaveApi.replaceInWorkspace(
        workspacePath,
        buildSearchOptions(),
        replacement,
        false
      );
      setReplacePreview(applied);
      setConfirmReplace(false);
      previewCacheRef.current.clear();
      onFilesReplaced?.(applied.changedPaths);
      onNotify?.(
        applied.filesChanged > 0 ? "success" : "info",
        applied.filesChanged > 0
          ? `已替换 ${applied.filesChanged} 个文件中的 ${applied.replacements} 处匹配`
          : "未替换任何文件",
        applied.skippedFiles.length > 0
          ? `已跳过 ${applied.skippedFiles.length} 个文件`
          : undefined
      );
      void runSearch();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      onNotify?.("error", "批量替换失败", msg);
    } finally {
      setReplaceBusy(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedIndex((i) => (orderedMatches.length ? (i + 1) % orderedMatches.length : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIndex((i) =>
        orderedMatches.length ? (i - 1 + orderedMatches.length) % orderedMatches.length : 0
      );
    } else if (e.key === "Enter" && !e.shiftKey && !isImeComposing(e)) {
      const target = e.target as HTMLElement | null;
      if (target?.closest("button")) {
        return;
      }
      if (target === replaceInputRef.current) {
        e.preventDefault();
        if (!replaceBusy && query.trim() && isTauri) {
          void handleDryRunReplace();
        }
      } else if (target === includeGlobInputRef.current || target === excludeGlobInputRef.current) {
        e.preventDefault();
        void runSearch();
      } else if (target === queryInputRef.current) {
        if (orderedMatches.length === 0) {
          e.preventDefault();
          void runSearch();
        } else if (activeMatch) {
          e.preventDefault();
          openMatchAndClose(activeMatch);
        }
      } else if (activeMatch) {
        e.preventDefault();
        openMatchAndClose(activeMatch);
      }
    }
  };

  const previewLang = activeMatch
    ? inferLanguageTag(activeMatch.path, previewWindow?.language)
    : "text";

  const hasActiveFilter =
    includeGlobRaw.trim().length > 0 ||
    excludeGlobRaw.trim().length > 0 ||
    Boolean(scopeMode === "folder" && scopePath);

  return (
    <dialog
      ref={dialogRef}
      className="rw-dialog w-[min(1040px,calc(100vw-32px))] h-[min(700px,calc(100vh-48px))]"
      aria-label="在文件中查找与替换"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
      onKeyDown={handleKeyDown}
    >
      {/* Top Header Bar (RiffWave search_dialog style) */}
      <div
        className="h-11 px-4 border-b flex items-center justify-between gap-3 shrink-0"
        style={{
          backgroundColor: "var(--bg-panel)",
          borderColor: "var(--border-subtle)",
        }}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <div
            className="flex items-center p-0.5 rounded-[var(--radius-sm)] border shrink-0"
            style={{
              backgroundColor: "var(--bg-inset)",
              borderColor: "var(--border-subtle)",
            }}
            role="tablist"
            aria-label="查找与替换模式"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === "search"}
              onClick={() => {
                setMode("search");
                setConfirmReplace(false);
              }}
              className="px-2.5 py-0.5 rounded-[var(--radius-xs)] text-footnote font-medium cursor-pointer transition-colors"
              style={
                mode === "search"
                  ? {
                      backgroundColor: "var(--bg-elevated)",
                      color: "var(--text-primary)",
                    }
                  : { color: "var(--text-muted)" }
              }
            >
              查找
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "replace"}
              onClick={() => setMode("replace")}
              className="px-2.5 py-0.5 rounded-[var(--radius-xs)] text-footnote font-medium cursor-pointer transition-colors"
              style={
                mode === "replace"
                  ? {
                      backgroundColor: "var(--bg-elevated)",
                      color: "var(--text-primary)",
                    }
                  : { color: "var(--text-muted)" }
              }
            >
              替换
            </button>
          </div>

          <span className="text-body-sm font-semibold text-[var(--text-primary)] truncate">
            {mode === "replace" ? "在文件中替换" : "在文件中查找"}
          </span>

          {result && query.trim() && (
            <span className="text-caption font-mono-code tabular-nums text-[var(--text-muted)] truncate">
              {result.filesWithMatches} 个文件 · {result.totalMatches} 处匹配 · {result.elapsedMs} ms
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {/* Scope Segmented Switcher */}
          <div
            className="flex items-center p-0.5 rounded-[var(--radius-sm)] border"
            style={{
              backgroundColor: "var(--bg-inset)",
              borderColor: "var(--border-subtle)",
            }}
            role="group"
            aria-label="搜索范围"
          >
            <ScopeButton
              label="项目"
              active={scopeMode === "workspace"}
              onClick={() => setScopeMode("workspace")}
            />
            {scopePath && (
              <ScopeButton
                label="目录"
                title={scopePath}
                active={scopeMode === "folder"}
                onClick={() => setScopeMode("folder")}
              />
            )}
            <ScopeButton
              label="当前文件"
              title={activeFilePath || "未打开文件"}
              disabled={!activeFilePath}
              active={scopeMode === "file"}
              onClick={() => setScopeMode("file")}
            />
          </div>

          <button
            type="button"
            onClick={onClose}
            className="rw-btn rw-btn-ghost p-1.5"
            title="关闭 (Esc)"
            aria-label="关闭窗口"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Two-row Search & Replace Header */}
      <div
        className="px-4 py-2.5 border-b space-y-2 shrink-0"
        style={{
          backgroundColor: "var(--bg-canvas)",
          borderColor: "var(--border-subtle)",
        }}
      >
        <div className="flex items-center gap-2">
          <div className="relative flex-1 min-w-0">
            <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              ref={queryInputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={isRegex ? "输入正则表达式..." : "输入搜索关键词..."}
              className="rw-input w-full pl-8 pr-7 py-1.5 font-mono-code text-body-sm"
              aria-label="搜索关键词"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                aria-label="清空搜索词"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <OptionToggle
              label="Aa"
              title="区分大小写"
              active={caseSensitive}
              onClick={() => setCaseSensitive((v) => !v)}
            />
            <OptionToggle
              label="W"
              title="全词匹配"
              active={wholeWord}
              onClick={() => setWholeWord((v) => !v)}
            />
            <OptionToggle
              label=".*"
              title="正则表达式"
              active={isRegex}
              onClick={() => setIsRegex((v) => !v)}
            />
            <button
              type="button"
              onClick={() => setShowFilters((v) => !v)}
              className="h-[30px] px-2 rounded-[var(--radius-sm)] border flex items-center gap-1 text-footnote cursor-pointer transition-colors"
              style={
                showFilters || hasActiveFilter
                  ? {
                      backgroundColor: "var(--accent-primary-soft)",
                      borderColor: "var(--accent-primary)",
                      color: "var(--accent-primary)",
                    }
                  : {
                      backgroundColor: "var(--bg-inset)",
                      borderColor: "var(--border-default)",
                      color: "var(--text-muted)",
                    }
              }
              title="文件过滤条件（Include / Exclude Glob）"
              aria-pressed={showFilters}
            >
              <Filter className="w-3.5 h-3.5" />
              过滤
            </button>
          </div>
        </div>

        {/* Replace Row */}
        {mode === "replace" && (
          <div className="flex items-center gap-2">
            <div className="relative flex-1 min-w-0">
              <Replace className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                ref={replaceInputRef}
                type="text"
                value={replacement}
                onChange={(e) => {
                  setReplacement(e.target.value);
                  setConfirmReplace(false);
                  setReplacePreview(null);
                }}
                placeholder="替换为..."
                className="rw-input w-full pl-8 pr-3 py-1.5 font-mono-code text-body-sm"
                aria-label="替换文本"
              />
            </div>

            {!confirmReplace ? (
              <button
                type="button"
                onClick={() => void handleDryRunReplace()}
                disabled={!isTauri || !query.trim() || replaceBusy}
                className="rw-btn h-[30px] text-footnote shrink-0"
              >
                {replaceBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
                预览替换
              </button>
            ) : (
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => void handleApplyReplace()}
                  disabled={replaceBusy}
                  className="rw-btn rw-btn-primary h-[30px] text-footnote"
                >
                  {replaceBusy ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Check className="w-3.5 h-3.5" />
                  )}
                  确认替换 {replacePreview?.filesChanged ?? 0} 个文件（{replacePreview?.replacements ?? 0} 处）
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmReplace(false)}
                  className="rw-btn h-[30px] text-footnote"
                >
                  取消
                </button>
              </div>
            )}
          </div>
        )}

        {/* Replace dry-run / result summary banner */}
        {mode === "replace" && replacePreview && (
          <div
            className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] border text-footnote"
            style={{
              backgroundColor: "var(--bg-inset)",
              borderColor: "var(--border-subtle)",
              color: "var(--text-secondary)",
            }}
          >
            <span className="font-mono-code tabular-nums">
              {replacePreview.dryRun ? "演练预览" : "已执行替换"}：{replacePreview.filesChanged} 个文件 ·{" "}
              {replacePreview.replacements} 处匹配 · {replacePreview.elapsedMs} ms
            </span>
            {replacePreview.skippedFiles.length > 0 && (
              <span
                className="font-mono-code text-caption"
                style={{ color: "var(--status-warn)" }}
                title={replacePreview.skippedFiles
                  .map((s) => `${s.path}: ${s.reason}`)
                  .join("\n")}
              >
                跳过 {replacePreview.skippedFiles.length} 个文件
              </span>
            )}
          </div>
        )}

        {/* Expandable Include / Exclude Glob & Scope Pill Row */}
        {showFilters && (
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <label className="flex items-center gap-1.5 text-caption text-[var(--text-muted)] flex-1 min-w-[200px]">
              <span className="shrink-0">包含</span>
              <input
                ref={includeGlobInputRef}
                type="text"
                value={includeGlobRaw}
                onChange={(e) => setIncludeGlobRaw(e.target.value)}
                placeholder="*.rs, *.ts, src/**"
                className="rw-input flex-1 min-w-0 py-1 font-mono-code text-footnote"
              />
            </label>
            <label className="flex items-center gap-1.5 text-caption text-[var(--text-muted)] flex-1 min-w-[200px]">
              <span className="shrink-0">排除</span>
              <input
                ref={excludeGlobInputRef}
                type="text"
                value={excludeGlobRaw}
                onChange={(e) => setExcludeGlobRaw(e.target.value)}
                placeholder="*.min.js, dist/**"
                className="rw-input flex-1 min-w-0 py-1 font-mono-code text-footnote"
              />
            </label>
            {scopeMode === "folder" && scopePath && (
              <span
                className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border text-caption font-mono-code"
                style={{
                  backgroundColor: "var(--accent-primary-soft)",
                  borderColor: "var(--accent-primary)",
                  color: "var(--accent-primary)",
                }}
              >
                <span className="truncate max-w-[200px]">范围：{scopePath}</span>
                <button
                  type="button"
                  onClick={() => {
                    setScopePath(null);
                    setScopeMode("workspace");
                  }}
                  className="cursor-pointer hover:opacity-80"
                  aria-label="清除目录范围"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            )}
          </div>
        )}
      </div>

      {/* Stats & View Toggle Bar */}
      <div
        className="h-8 px-4 border-b flex items-center justify-between gap-2 text-caption shrink-0"
        style={{
          backgroundColor: "var(--bg-panel)",
          borderColor: "var(--border-subtle)",
          color: "var(--text-muted)",
        }}
      >
        <div className="flex items-center gap-2 min-w-0 font-mono-code tabular-nums">
          {loading ? (
            <span className="flex items-center gap-1.5 text-[var(--text-secondary)]">
              <Loader2 className="w-3 h-3 animate-spin text-[var(--accent-primary)]" />
              正在检索工作区...
            </span>
          ) : error ? (
            <span className="truncate" style={{ color: "var(--status-err)" }}>
              {error}
            </span>
          ) : result ? (
            <>
              <span>已扫描 {result.filesSearched.toLocaleString()} 个文件</span>
              {result.truncated && (
                <span
                  className="inline-flex items-center gap-1 px-1.5 py-0 rounded-[var(--radius-xs)]"
                  style={{
                    backgroundColor: "var(--status-warn-soft)",
                    color: "var(--status-warn)",
                  }}
                >
                  <AlertTriangle className="w-3 h-3" />
                  结果已截断，请缩小范围
                </span>
              )}
            </>
          ) : (
            <span>
              {isTauri ? "输入关键词开始检索（↑↓ 切换，Enter 打开）" : "浏览器预览模式"}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => setViewMode("list")}
            className="px-2 py-0.5 rounded-[var(--radius-xs)] flex items-center gap-1 cursor-pointer transition-colors"
            style={
              viewMode === "list"
                ? {
                    backgroundColor: "var(--bg-selected)",
                    color: "var(--text-primary)",
                  }
                : { color: "var(--text-muted)" }
            }
            title="列表视图"
          >
            <List className="w-3 h-3" />
            列表
          </button>
          <button
            type="button"
            onClick={() => setViewMode("tree")}
            className="px-2 py-0.5 rounded-[var(--radius-xs)] flex items-center gap-1 cursor-pointer transition-colors"
            style={
              viewMode === "tree"
                ? {
                    backgroundColor: "var(--bg-selected)",
                    color: "var(--text-primary)",
                  }
                : { color: "var(--text-muted)" }
            }
            title="树形分组视图"
          >
            <TreePine className="w-3 h-3" />
            分组
          </button>
        </div>
      </div>

      {/* Main Split Body: Results (Left) + Live Code Preview (Right) */}
      <div className="flex-1 min-h-0 flex flex-col md:flex-row overflow-hidden">
        {!isTauri ? (
          <div className="flex-1 flex items-center justify-center p-8 text-center">
            <div className="max-w-[420px] space-y-2">
              <div className="text-body-sm font-semibold text-[var(--text-primary)]">
                全文查找与批量替换需桌面端运行
              </div>
              <p className="m-0 text-footnote text-[var(--text-muted)] leading-relaxed">
                多线程正则检索与原子批量替换由 Rust core-code 在本地执行。请运行 pnpm tauri dev 启动桌面端后使用此功能。
              </p>
            </div>
          </div>
        ) : !query.trim() ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-2 p-8 text-[var(--text-muted)]">
            <Search className="w-5 h-5 text-[var(--text-muted)]" />
            <div className="text-body-sm">输入关键词或正则表达式开始检索</div>
            <div className="flex items-center gap-3 text-caption font-mono-code pt-1">
              <span>↑↓ 选择</span>
              <span>Enter 打开</span>
              <span>Esc 关闭</span>
            </div>
          </div>
        ) : !loading && orderedMatches.length === 0 && !error ? (
          <div className="flex-1 flex items-center justify-center p-8 text-body-sm text-[var(--text-muted)]">
            未找到与「{query}」匹配的文本
          </div>
        ) : (
          <>
            {/* Left Results List / Tree */}
            <div
              className="w-full md:w-[44%] min-w-0 min-h-0 border-b md:border-b-0 md:border-r overflow-y-auto rw-scroll p-1.5 space-y-0.5"
              style={{
                backgroundColor: "var(--bg-canvas)",
                borderColor: "var(--border-subtle)",
              }}
            >
              {viewMode === "list"
                ? orderedMatches.map((match, idx) => {
                    const isSelected = idx === selectedIndex;
                    const dir = getParentDir(match.path);
                    return (
                      <button
                        key={`${match.path}-${match.lineNumber}-${idx}`}
                        ref={isSelected ? activeRowRef : undefined}
                        type="button"
                        onClick={() => setSelectedIndex(idx)}
                        onDoubleClick={() => openMatchAndClose(match)}
                        className="w-full px-2.5 py-1.5 rounded-[var(--radius-sm)] border text-left transition-colors cursor-pointer space-y-0.5"
                        style={
                          isSelected
                            ? {
                                backgroundColor: "var(--bg-selected)",
                                borderColor: "var(--border-default)",
                              }
                            : {
                                backgroundColor: "transparent",
                                borderColor: "transparent",
                              }
                        }
                      >
                        <div className="flex items-center justify-between gap-2 min-w-0">
                          <span className="flex items-center gap-1.5 min-w-0">
                            <span
                              className="w-[7px] h-[7px] rounded-full shrink-0"
                              style={{ backgroundColor: getLanguageDotColor(match.path) }}
                            />
                            <span className="text-footnote font-mono-code font-medium text-[var(--text-primary)] truncate">
                              {getFileName(match.path)}
                            </span>
                            {dir && (
                              <span className="text-caption font-mono-code text-[var(--text-muted)] truncate">
                                {dir}
                              </span>
                            )}
                          </span>
                          <span className="text-caption font-mono-code tabular-nums text-[var(--text-muted)] shrink-0">
                            :{match.lineNumber}
                          </span>
                        </div>
                        <div className="text-caption font-mono-code text-[var(--text-secondary)] truncate pl-3">
                          {renderHighlightedSnippet(
                            match.lineText,
                            match.matchRanges,
                            query,
                            caseSensitive,
                            true
                          )}
                        </div>
                      </button>
                    );
                  })
                : (() => {
                    let flatCursor = 0;
                    return grouped.map((group) => {
                      const isCollapsed = Boolean(collapsedDirs[group.path]);
                      return (
                        <div
                          key={group.path}
                          className="rounded-[var(--radius-sm)] border overflow-hidden mb-1"
                          style={{
                            backgroundColor: "var(--bg-panel)",
                            borderColor: "var(--border-subtle)",
                          }}
                        >
                          <button
                            type="button"
                            onClick={() =>
                              setCollapsedDirs((prev) => ({
                                ...prev,
                                [group.path]: !isCollapsed,
                              }))
                            }
                            className="w-full px-2 py-1.5 flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
                            title={group.path}
                          >
                            <span className="flex items-center gap-1.5 min-w-0">
                              {isCollapsed ? (
                                <ChevronRight className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                              ) : (
                                <ChevronDown className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                              )}
                              <span
                                className="w-[7px] h-[7px] rounded-full shrink-0"
                                style={{ backgroundColor: getLanguageDotColor(group.path) }}
                              />
                              <span className="text-footnote font-mono-code font-medium text-[var(--text-primary)] truncate">
                                {group.name}
                              </span>
                              {group.dir && (
                                <span className="text-micro font-mono-code text-[var(--text-muted)] truncate">
                                  {group.dir}
                                </span>
                              )}
                            </span>
                            <span
                              className="rw-badge py-0 px-1.5 font-mono-code tabular-nums text-micro shrink-0"
                              style={{
                                backgroundColor: "var(--bg-inset)",
                                color: "var(--text-secondary)",
                              }}
                            >
                              {group.matches.length}
                            </span>
                          </button>

                          {!isCollapsed && (
                            <div
                              className="border-t"
                              style={{ borderColor: "var(--border-subtle)" }}
                            >
                              {group.matches.map((match, innerIdx) => {
                                const idx = flatCursor++;
                                const isSelected = idx === selectedIndex;
                                return (
                                  <button
                                    key={`${match.path}-${match.lineNumber}-${innerIdx}`}
                                    ref={isSelected ? activeRowRef : undefined}
                                    type="button"
                                    onClick={() => setSelectedIndex(idx)}
                                    onDoubleClick={() => openMatchAndClose(match)}
                                    className={`w-full px-2.5 py-1.5 flex items-start gap-2 text-left cursor-pointer transition-colors ${
                                      innerIdx > 0 ? "border-t" : ""
                                    }`}
                                    style={{
                                      borderColor: "var(--border-subtle)",
                                      backgroundColor: isSelected
                                        ? "var(--bg-selected)"
                                        : "transparent",
                                    }}
                                  >
                                    <span className="text-caption font-mono-code tabular-nums text-[var(--text-muted)] shrink-0 min-w-[30px] text-right">
                                      {match.lineNumber}
                                    </span>
                                    <span className="text-caption font-mono-code text-[var(--text-secondary)] truncate flex-1">
                                      {renderHighlightedSnippet(
                                        match.lineText,
                                        match.matchRanges,
                                        query,
                                        caseSensitive,
                                        true
                                      )}
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    });
                  })()}
            </div>

            {/* Right Live Syntax-Highlighted Code Preview Pane */}
            <div
              className="flex-1 min-w-0 min-h-0 flex flex-col"
              style={{ backgroundColor: "var(--code-bg)" }}
            >
              {activeMatch ? (
                <>
                  <div
                    className="h-9 px-3 border-b flex items-center justify-between gap-2 shrink-0"
                    style={{
                      backgroundColor: "var(--code-header-bg)",
                      borderColor: "var(--code-border)",
                    }}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className="w-[7px] h-[7px] rounded-full shrink-0"
                        style={{ backgroundColor: getLanguageDotColor(activeMatch.path) }}
                      />
                      <span className="text-footnote font-mono-code font-medium text-[var(--code-text)] truncate">
                        {getFileName(activeMatch.path)}
                      </span>
                      <span className="text-caption font-mono-code text-[var(--code-muted)] truncate">
                        {getParentDir(activeMatch.path)}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => openMatchAndClose(activeMatch)}
                      className="rw-btn py-1 px-2 text-caption shrink-0"
                    >
                      <CornerDownLeft className="w-3 h-3" />
                      打开第 {activeMatch.lineNumber} 行
                    </button>
                  </div>

                  <div className="flex-1 min-h-0 overflow-auto rw-scroll py-2">
                    {previewLoading ? (
                      <div className="py-10 flex items-center justify-center gap-2 text-footnote text-[var(--code-muted)]">
                        <Loader2 className="w-4 h-4 animate-spin text-[var(--accent-primary)]" />
                        <span>加载代码预览...</span>
                      </div>
                    ) : previewError ? (
                      <div
                        className="px-4 py-6 text-footnote"
                        style={{ color: "var(--status-err)" }}
                      >
                        无法预览该文件：{previewError}
                      </div>
                    ) : previewWindow?.isBinary ? (
                      <div className="px-4 py-6 text-footnote text-[var(--code-muted)]">
                        二进制文件暂不支持代码预览
                      </div>
                    ) : previewWindow ? (
                      <div className="font-mono-code text-footnote leading-[1.65] min-w-max">
                        {previewWindow.lines.map((line, idx) => {
                          const lineNo = previewWindow.startLine + idx;
                          const isHitLine = lineNo === activeMatch.lineNumber;
                          return (
                            <div
                              key={lineNo}
                              className="flex items-start px-3"
                              style={{
                                backgroundColor: isHitLine
                                  ? "var(--bg-selected)"
                                  : "transparent",
                              }}
                            >
                              <span
                                className="w-10 pr-3 text-right select-none tabular-nums shrink-0 text-caption"
                                style={{
                                  color: isHitLine
                                    ? "var(--accent-primary)"
                                    : "var(--text-muted)",
                                }}
                              >
                                {lineNo}
                              </span>
                              <span
                                className="whitespace-pre"
                                style={{ color: "var(--code-text)" }}
                              >
                                {renderHighlightedCodeLine(
                                  line,
                                  previewLang,
                                  isHitLine ? activeMatch.matchRanges : []
                                )}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                </>
              ) : (
                <div className="flex-1 flex items-center justify-center text-footnote text-[var(--text-muted)]">
                  选择左侧匹配项以预览代码上下文
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </dialog>
  );
}

function ScopeButton({
  label,
  title,
  active,
  disabled,
  onClick,
}: {
  label: string;
  title?: string;
  active: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      title={title}
      onClick={onClick}
      className="px-2 py-0.5 rounded-[var(--radius-xs)] text-caption font-medium cursor-pointer transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
      style={
        active
          ? {
              backgroundColor: "var(--bg-elevated)",
              color: "var(--text-primary)",
            }
          : { color: "var(--text-muted)" }
      }
    >
      {label}
    </button>
  );
}

function OptionToggle({
  label,
  title,
  active,
  onClick,
}: {
  label: string;
  title: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-pressed={active}
      className="h-[30px] px-2 rounded-[var(--radius-sm)] border font-mono-code text-footnote font-medium cursor-pointer transition-colors"
      style={
        active
          ? {
              backgroundColor: "var(--accent-primary-soft)",
              borderColor: "var(--accent-primary)",
              color: "var(--accent-primary)",
            }
          : {
              backgroundColor: "var(--bg-inset)",
              borderColor: "var(--border-default)",
              color: "var(--text-muted)",
            }
      }
    >
      {label}
    </button>
  );
}
