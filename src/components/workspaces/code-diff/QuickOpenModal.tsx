import { useEffect, useMemo, useRef, useState } from "react";
import {
  Clock,
  CornerDownLeft,
  Hash,
  Loader2,
  Search,
  SplitSquareHorizontal,
  X,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/keyboard";
import { riffwaveApi } from "@/lib/riffwave-api";
import type { SymbolItem, WorkspaceFileEntry } from "@/types/riffwave";
import {
  getFileName,
  getLanguageDotColor,
  getParentDir,
  getSymbolKindBadge,
  inferLanguageTag,
} from "./types";

export interface QuickOpenModalProps {
  open: boolean;
  workspacePath: string;
  isTauri: boolean;
  recentPaths: string[];
  activeFilePath: string | null;
  activeFileContent?: string | null;
  activeFileLanguage?: string | null;
  includeIgnored?: boolean;
  onClose: () => void;
  onOpenFile: (
    path: string,
    options?: { line?: number; col?: number; splitRight?: boolean }
  ) => void;
}

interface ParsedQuery {
  mode: "file" | "line" | "symbol" | "workspace" | "definitions" | "usages";
  text: string;
  line?: number;
  col?: number;
}

function parseQuickOpenQuery(raw: string): ParsedQuery {
  const trimmed = raw.trim();
  if (trimmed.startsWith("#")) return { mode: "workspace", text: trimmed.slice(1).trim() };
  if (trimmed.startsWith("=")) return { mode: "definitions", text: trimmed.slice(1).trim() };
  if (trimmed.startsWith("?")) return { mode: "usages", text: trimmed.slice(1).trim() };
  if (trimmed.startsWith("@")) {
    return { mode: "symbol", text: trimmed.slice(1).trim() };
  }
  if (trimmed.startsWith(":")) {
    const m = trimmed.match(/^:(\d+)(?::(\d+))?$/);
    if (m) {
      return {
        mode: "line",
        text: "",
        line: Math.max(1, Number.parseInt(m[1], 10)),
        col: m[2] ? Math.max(1, Number.parseInt(m[2], 10)) : undefined,
      };
    }
    return { mode: "line", text: trimmed.slice(1) };
  }
  const suffix = trimmed.match(/^(.*?):(\d+)(?::(\d+))?$/);
  if (suffix && suffix[1].trim()) {
    return {
      mode: "file",
      text: suffix[1].trim(),
      line: Math.max(1, Number.parseInt(suffix[2], 10)),
      col: suffix[3] ? Math.max(1, Number.parseInt(suffix[3], 10)) : undefined,
    };
  }
  return { mode: "file", text: trimmed };
}

/** Lightweight fuzzy score returning score (>0) and matched character positions in target */
function fuzzyMatch(
  target: string,
  pattern: string
): { score: number; indices: number[] } | null {
  if (!pattern) return { score: 1, indices: [] };
  const tLower = target.toLowerCase();
  const pLower = pattern.toLowerCase();

  // Exact substring bonus
  const subIdx = tLower.indexOf(pLower);
  if (subIdx >= 0) {
    const indices = Array.from({ length: pLower.length }, (_, i) => subIdx + i);
    const startBonus = subIdx === 0 ? 120 : 60;
    const boundaryBonus =
      subIdx > 0 && /[\\/_.\-\s]/.test(target[subIdx - 1]) ? 40 : 0;
    return {
      score: 200 + startBonus + boundaryBonus - subIdx - target.length * 0.1,
      indices,
    };
  }

  let pi = 0;
  let score = 0;
  let consecutive = 0;
  const indices: number[] = [];

  for (let ti = 0; ti < tLower.length && pi < pLower.length; ti++) {
    if (tLower[ti] === pLower[pi]) {
      indices.push(ti);
      consecutive += 1;
      score += 10 + consecutive * 6;
      if (ti === 0 || /[\\/_.\-\s]/.test(target[ti - 1])) {
        score += 15;
      }
      pi += 1;
    } else {
      consecutive = 0;
    }
  }

  if (pi !== pLower.length) return null;
  return { score: score - target.length * 0.15, indices };
}

function renderMatchedText(text: string, indices: number[]) {
  if (indices.length === 0) return <span>{text}</span>;
  const hitSet = new Set(indices);
  return (
    <>
      {Array.from(text).map((ch, idx) =>
        hitSet.has(idx) ? (
          <span
            key={idx}
            className="font-semibold"
            style={{ color: "var(--accent-primary)" }}
          >
            {ch}
          </span>
        ) : (
          <span key={idx}>{ch}</span>
        )
      )}
    </>
  );
}

interface DisplayFileItem {
  path: string;
  name: string;
  dir: string;
  language?: string;
  isRecent: boolean;
  nameIndices: number[];
}

export function QuickOpenModal({
  open,
  workspacePath,
  isTauri,
  recentPaths,
  activeFilePath,
  activeFileContent = null,
  activeFileLanguage = null,
  includeIgnored = false,
  onClose,
  onOpenFile,
}: QuickOpenModalProps) {
  const { tr } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const activeItemRef = useRef<HTMLButtonElement>(null);

  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [files, setFiles] = useState<WorkspaceFileEntry[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState<string | null>(null);

  const [symbols, setSymbols] = useState<SymbolItem[]>([]);
  const [symbolsLoading, setSymbolsLoading] = useState(false);
  const [symbolsError, setSymbolsError] = useState<string | null>(null);
  const symbolsLoadedForRef = useRef<string>("");

  const parsed = useMemo(() => parseQuickOpenQuery(query), [query]);

  useEffect(() => {
    setFiles([]);
    setSymbols([]);
    setLocations([]);
    symbolsLoadedForRef.current = "";
  }, [workspacePath]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      setQuery("");
      setSelectedIndex(0);
      symbolsLoadedForRef.current = "";
      requestAnimationFrame(() => inputRef.current?.focus());
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Fetch flat file list when opening
  useEffect(() => {
    if (!open || !isTauri || !workspacePath.trim()) {
      return;
    }
    let cancelled = false;
    setFilesLoading(true);
    setFilesError(null);
    riffwaveApi
      .listWorkspaceFiles(workspacePath, { maxFiles: 20000, includeIgnored })
      .then((list) => {
        if (!cancelled) setFiles(list);
      })
      .catch((err) => {
        if (!cancelled) {
          setFiles([]);
          setFilesError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setFilesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, isTauri, workspacePath, includeIgnored]);

  // Lazily fetch symbols for active file when query enters `@` mode
  useEffect(() => {
    if (!open || parsed.mode !== "symbol") return;
    if (!activeFilePath) {
      setSymbols([]);
      setSymbolsError(tr("当前未打开文件", "No active file"));
      return;
    }
    const cacheKey = `${workspacePath}::${activeFilePath}::${activeFileContent?.length ?? "disk"}`;
    if (symbolsLoadedForRef.current === cacheKey) return;

    let cancelled = false;
    setSymbolsLoading(true);
    setSymbolsError(null);

    const load = async () => {
      let content = activeFileContent;
      let language = activeFileLanguage || inferLanguageTag(activeFilePath);
      if (content === null || content === undefined) {
        if (!isTauri) {
          throw new Error(tr("浏览器预览模式无法读取当前文件内容", "Browser preview cannot read active file contents"));
        }
        const full = await riffwaveApi.readFullFileText(workspacePath, activeFilePath);
        content = full.content;
        language = full.language || language;
      }
      const list = await riffwaveApi.getFileSymbols(content, language);
      if (!cancelled) {
        symbolsLoadedForRef.current = cacheKey;
        setSymbols(list);
      }
    };

    load()
      .catch((err) => {
        if (!cancelled) {
          setSymbols([]);
          setSymbolsError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setSymbolsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, parsed.mode, activeFilePath, activeFileContent, activeFileLanguage, workspacePath, isTauri, tr]);

  const acrossFiles = parsed.mode === "workspace" || parsed.mode === "definitions" || parsed.mode === "usages";
  const [locations, setLocations] = useState<{ path: string; name: string; line: number; col: number; detail?: string | null }[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");
  useEffect(() => {
    setLocations([]);
    setSearchError("");
    setSearching(false);
    if (!open || !acrossFiles || !parsed.text || !workspacePath) return;
    let disposed = false;
    let running = false;
    const id = crypto.randomUUID();
    setSearching(true);
    const timer = window.setTimeout(async () => {
      running = true;
      try {
        if (parsed.mode === "workspace") {
          const results = await riffwaveApi.workspaceSymbols(workspacePath, parsed.text, id);
          if (!disposed) setLocations(results.map(([path, symbol]) => ({ path, ...symbol })));
        } else {
          const results = parsed.mode === "definitions"
            ? await riffwaveApi.findSymbolDefinitions(workspacePath, parsed.text, activeFilePath ?? undefined)
            : await riffwaveApi.findSymbolUsages(workspacePath, parsed.text);
          if (!disposed) setLocations(results.map((loc) => ({ ...loc, name: parsed.text, detail: loc.lineText.trim() })));
        }
      } catch (err) {
        if (!disposed) setSearchError(err instanceof Error ? err.message : String(err));
      } finally {
        running = false;
        if (!disposed) setSearching(false);
      }
    }, 240);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      if (running && parsed.mode === "workspace") void riffwaveApi.cancelSymbols(id).catch(() => {});
    };
  }, [open, acrossFiles, parsed.mode, parsed.text, workspacePath, activeFilePath]);

  const fileResults = useMemo<DisplayFileItem[]>(() => {
    if (parsed.mode !== "file") return [];
    const recentSet = new Set(recentPaths);
    const byPath = new Map<string, WorkspaceFileEntry>();
    for (const f of files) byPath.set(f.path, f);

    if (!parsed.text) {
      const items: DisplayFileItem[] = [];
      for (const p of recentPaths) {
        const entry = byPath.get(p);
        items.push({
          path: p,
          name: entry?.name || getFileName(p),
          dir: getParentDir(p),
          language: entry?.language,
          isRecent: true,
          nameIndices: [],
        });
      }
      for (const f of files) {
        if (items.length >= 60) break;
        if (recentSet.has(f.path)) continue;
        items.push({
          path: f.path,
          name: f.name,
          dir: getParentDir(f.path),
          language: f.language,
          isRecent: false,
          nameIndices: [],
        });
      }
      return items;
    }

    const scored: Array<{ score: number; item: DisplayFileItem }> = [];
    const seen = new Set<string>();
    const consider = (path: string, name: string, language?: string) => {
      if (seen.has(path)) return;
      seen.add(path);
      const nameHit = fuzzyMatch(name, parsed.text);
      const pathHit = fuzzyMatch(path, parsed.text);
      if (!nameHit && !pathHit) return;
      const baseScore = Math.max(nameHit ? nameHit.score + 150 : 0, pathHit?.score ?? 0);
      scored.push({
        score: baseScore + (recentSet.has(path) ? 25 : 0),
        item: {
          path,
          name,
          dir: getParentDir(path),
          language,
          isRecent: recentSet.has(path),
          nameIndices: nameHit?.indices ?? [],
        },
      });
    };

    for (const p of recentPaths) {
      const entry = byPath.get(p);
      consider(p, entry?.name || getFileName(p), entry?.language);
    }
    for (const f of files) {
      consider(f.path, f.name, f.language);
    }

    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, 60)
      .map((s) => s.item);
  }, [files, recentPaths, parsed.mode, parsed.text]);

  const symbolResults = useMemo(() => {
    if (parsed.mode !== "symbol") return [];
    if (!parsed.text) {
      return symbols.map((sym) => ({ sym, indices: [] as number[] }));
    }
    const scored: Array<{ score: number; sym: SymbolItem; indices: number[] }> = [];
    for (const sym of symbols) {
      const hit = fuzzyMatch(sym.name, parsed.text);
      if (hit) {
        scored.push({ score: hit.score, sym, indices: hit.indices });
      } else if (sym.detail && sym.detail.toLowerCase().includes(parsed.text.toLowerCase())) {
        scored.push({ score: 5, sym, indices: [] });
      }
    }
    return scored.sort((a, b) => b.score - a.score);
  }, [parsed.mode, parsed.text, symbols]);

  const totalCount = acrossFiles ? locations.length :
    parsed.mode === "symbol"
      ? symbolResults.length
      : parsed.mode === "line"
        ? activeFilePath && parsed.line
          ? 1
          : 0
        : fileResults.length;

  useEffect(() => {
    setSelectedIndex(0);
  }, [query, parsed.mode]);

  useEffect(() => {
    activeItemRef.current?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex]);

  const activateSelection = (splitRight: boolean, index = selectedIndex) => {
    if (acrossFiles) {
      const result = locations[index];
      if (result && !searching) {
        onOpenFile(result.path, { line: result.line, col: result.col, splitRight });
        onClose();
      }
      return;
    }
    if (parsed.mode === "line") {
      if (activeFilePath && parsed.line) {
        onOpenFile(activeFilePath, { line: parsed.line, col: parsed.col, splitRight });
        onClose();
      }
      return;
    }
    if (parsed.mode === "symbol") {
      const entry = symbolResults[selectedIndex];
      if (activeFilePath && entry) {
        onOpenFile(activeFilePath, {
          line: entry.sym.line,
          col: entry.sym.col,
          splitRight,
        });
        onClose();
      }
      return;
    }
    const file = fileResults[selectedIndex];
    if (file) {
      onOpenFile(file.path, { line: parsed.line, col: parsed.col, splitRight });
      onClose();
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="rw-dialog w-[min(600px,calc(100vw-32px))]"
      aria-label={tr("快速打开文件与符号", "Quick open files and symbols")}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      {/* Search Header */}
      <div
        className="flex items-center gap-2.5 px-3.5 py-2.5 border-b"
        style={{
          backgroundColor: "var(--bg-panel)",
          borderColor: "var(--border-subtle)",
        }}
      >
        {parsed.mode === "symbol" ? (
          <Hash className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
        ) : (
          <Search className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
        )}
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setSelectedIndex((i) => (totalCount ? (i + 1) % totalCount : 0));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setSelectedIndex((i) => (totalCount ? (i - 1 + totalCount) % totalCount : 0));
            } else if (e.key === "Enter" && !isImeComposing(e)) {
              e.preventDefault();
              activateSelection(e.ctrlKey || e.metaKey);
            }
          }}
          placeholder={tr("输入文件名或 file:42，# 搜索工作区符号", "Type a filename or file:42, # for workspace symbols")}
          className="flex-1 bg-transparent border-0 text-body-sm font-mono-code text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
        />
        {query && (
          <button
            type="button"
            onClick={() => setQuery("")}
            className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            aria-label={tr("清空输入", "Clear input")}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
        <kbd
          className="text-micro font-mono-code px-1.5 py-0.5 rounded-[var(--radius-xs)] shrink-0"
          style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-muted)" }}
        >
          ESC
        </kbd>
      </div>

      {/* Results List */}
      <div className="max-h-[400px] overflow-y-auto rw-scroll p-2 space-y-0.5">
        {acrossFiles ? (
          searching ? <div className="flex items-center justify-center gap-2 py-5 text-footnote"><Loader2 className="w-4 h-4 animate-spin" />{tr("正在搜索工作区…", "Searching workspace…")}</div> :
          !locations.length ? <p className="py-4 text-center text-footnote text-[var(--text-muted)]">{searchError ||
            (parsed.text ? tr("没有找到匹配项", "No matches found") : parsed.mode === "workspace" ? tr("输入部分符号名，搜索磁盘中的声明", "Type a partial symbol name to search declarations on disk") : tr("输入完整符号名", "Enter an exact symbol name"))}</p> :
          locations.map((loc, i) => (
            <button key={i} ref={selectedIndex === i ? activeItemRef : undefined}
              className="flex flex-col w-full px-3 py-1.5 rounded text-left font-mono-code text-footnote hover:bg-[var(--bg-hover)]"
              style={{ background: selectedIndex === i ? "var(--bg-selected)" : undefined }}
              onMouseEnter={() => setSelectedIndex(i)} onClick={(e) => activateSelection(e.ctrlKey || e.metaKey, i)}>
              <span className="flex gap-3 w-full"><strong className="text-[var(--accent-primary)] truncate">{loc.name}</strong>
                <span className="ml-auto truncate" title={loc.path}>{loc.path}:{loc.line}:{loc.col}</span></span>
              {loc.detail && <span className="text-caption text-[var(--text-muted)] truncate w-full">{loc.detail}</span>}
            </button>
          ))
        ) : parsed.mode === "line" ? (
          activeFilePath && parsed.line ? (
            <button
              type="button"
              onClick={() => activateSelection(false)}
              className="w-full px-3 py-2.5 rounded-[var(--radius-sm)] border flex items-center justify-between gap-2 text-left cursor-pointer"
              style={{
                backgroundColor: "var(--bg-selected)",
                borderColor: "var(--border-default)",
              }}
            >
              <span className="text-body-sm font-mono-code text-[var(--text-primary)] truncate">
                {parsed.col
                  ? tr(
                      `跳转到 ${getFileName(activeFilePath)} 第 ${parsed.line} 行 第 ${parsed.col} 列`,
                      `Go to ${getFileName(activeFilePath)} line ${parsed.line}, column ${parsed.col}`
                    )
                  : tr(
                      `跳转到 ${getFileName(activeFilePath)} 第 ${parsed.line} 行`,
                      `Go to ${getFileName(activeFilePath)} line ${parsed.line}`
                    )}
              </span>
              <CornerDownLeft className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
            </button>
          ) : (
            <div className="py-8 text-center text-footnote text-[var(--text-muted)]">
              {activeFilePath
                ? tr("请输入有效行号，如 :42", "Enter a valid line number, e.g. :42")
                : tr("请先打开一个文件后再使用 :行号 跳转", "Open a file first to jump with :line")}
            </div>
          )
        ) : parsed.mode === "symbol" ? (
          symbolsLoading ? (
            <div className="py-8 flex items-center justify-center gap-2 text-footnote text-[var(--text-muted)]">
              <Loader2 className="w-4 h-4 animate-spin text-[var(--accent-primary)]" />
              <span>{tr("正在解析文件符号...", "Parsing file symbols...")}</span>
            </div>
          ) : symbolsError ? (
            <div className="py-8 text-center text-footnote text-[var(--text-muted)]">
              {symbolsError}
            </div>
          ) : symbolResults.length === 0 ? (
            <div className="py-8 text-center text-footnote text-[var(--text-muted)]">
              {tr("当前文件未提取到匹配符号", "No matching symbols in current file")}
            </div>
          ) : (
            symbolResults.map(({ sym, indices }, idx) => {
              const badge = getSymbolKindBadge(sym.kind);
              const isSelected = idx === selectedIndex;
              return (
                <button
                  key={`${sym.name}-${sym.line}-${sym.col}-${idx}`}
                  ref={isSelected ? activeItemRef : undefined}
                  type="button"
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={() => activateSelection(false)}
                  className="w-full px-2.5 py-1.5 rounded-[var(--radius-sm)] border flex items-center justify-between gap-2 text-left cursor-pointer transition-colors"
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
                  <span className="flex items-center gap-2 min-w-0">
                    <span
                      className="w-7 text-center py-0 rounded-[var(--radius-xs)] font-mono-code text-micro font-medium shrink-0"
                      style={{
                        backgroundColor: "var(--bg-inset)",
                        color: badge.color,
                      }}
                    >
                      {badge.short}
                    </span>
                    <span className="font-mono-code text-footnote text-[var(--text-primary)] truncate">
                      {renderMatchedText(sym.name, indices)}
                    </span>
                    {sym.detail && (
                      <span className="font-mono-code text-caption text-[var(--text-muted)] truncate">
                        {sym.detail}
                      </span>
                    )}
                  </span>
                  <span className="text-caption font-mono-code tabular-nums text-[var(--text-muted)] shrink-0">
                    :{sym.line}
                  </span>
                </button>
              );
            })
          )
        ) : !isTauri && fileResults.length === 0 ? (
          <div className="py-8 text-center text-footnote text-[var(--text-muted)]">
            {tr(
              "浏览器预览模式无法索引本地工作区文件，请运行 pnpm tauri dev 启动桌面端。",
              "Browser preview cannot index local workspace files. Run pnpm tauri dev to launch the desktop app."
            )}
          </div>
        ) : filesLoading && fileResults.length === 0 ? (
          <div className="py-8 flex items-center justify-center gap-2 text-footnote text-[var(--text-muted)]">
            <Loader2 className="w-4 h-4 animate-spin text-[var(--accent-primary)]" />
            <span>{tr("正在加载工作区文件索引...", "Indexing workspace files...")}</span>
          </div>
        ) : filesError ? (
          <div className="py-8 text-center text-footnote" style={{ color: "var(--status-err)" }}>
            {filesError}
          </div>
        ) : fileResults.length === 0 ? (
          <div className="py-8 text-center text-footnote text-[var(--text-muted)]">
            {tr(`未找到匹配「${parsed.text}」的文件`, `No files matching "${parsed.text}"`)}
          </div>
        ) : (
          fileResults.map((file, idx) => {
            const isSelected = idx === selectedIndex;
            return (
              <button
                key={file.path}
                ref={isSelected ? activeItemRef : undefined}
                type="button"
                onMouseEnter={() => setSelectedIndex(idx)}
                onClick={(e) => activateSelection(e.ctrlKey || e.metaKey)}
                className="w-full px-2.5 py-1.5 rounded-[var(--radius-sm)] border flex items-center justify-between gap-2 text-left cursor-pointer transition-colors"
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
                <span className="flex items-center gap-2 min-w-0">
                  {file.isRecent ? (
                    <Clock className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                  ) : (
                    <span
                      className="w-[7px] h-[7px] rounded-full shrink-0"
                      style={{
                        backgroundColor: getLanguageDotColor(file.path, file.language),
                      }}
                    />
                  )}
                  <span className="font-mono-code text-footnote text-[var(--text-primary)] truncate">
                    {renderMatchedText(file.name, file.nameIndices)}
                  </span>
                  {file.dir && (
                    <span className="font-mono-code text-caption text-[var(--text-muted)] truncate">
                      {file.dir}
                    </span>
                  )}
                </span>
                <span className="text-caption font-mono-code text-[var(--text-muted)] shrink-0">
                  {parsed.line ? `:${parsed.line}` : file.isRecent ? tr("最近", "Recent") : ""}
                </span>
              </button>
            );
          })
        )}
      </div>

      {/* Footer Shortcut Hints */}
      <div
        className="h-8 px-3.5 border-t flex items-center justify-between text-caption font-mono-code shrink-0"
        style={{
          backgroundColor: "var(--bg-inset)",
          borderColor: "var(--border-subtle)",
          color: "var(--text-muted)",
        }}
      >
        <div className="flex items-center gap-3">
          <span className="flex items-center gap-1">
            <CornerDownLeft className="w-3 h-3" /> {tr("打开", "Open")}
          </span>
          <span className="flex items-center gap-1">
            <SplitSquareHorizontal className="w-3 h-3" /> {tr("Ctrl+Enter 分栏", "Ctrl+Enter Split")}
          </span>
        </div>
        <div className="flex items-center gap-2.5">
          <span>{tr(":行号", ":line")}</span>
          {acrossFiles && (
            <span>
              {tr(
                `${locations.length}${locations.length >= 500 ? "+" : ""} 项`,
                `${locations.length}${locations.length >= 500 ? "+" : ""} items`
              )}
            </span>
          )}
          {(
            [
              ["@", tr("当前", "file")],
              ["#", tr("全局", "workspace")],
              ["=", tr("定义", "defs")],
              ["?", tr("引用", "usages")],
            ] as const
          ).map(([prefix, label]) => (
            <button key={prefix} className="hover:text-[var(--accent-primary)]"
              onClick={() => { setQuery(prefix + parsed.text); inputRef.current?.focus(); }}>{prefix}{label}</button>
          ))}
        </div>
      </div>
    </dialog>
  );
}
