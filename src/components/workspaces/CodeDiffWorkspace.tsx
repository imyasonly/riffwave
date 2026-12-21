import { useCallback, useEffect, useState } from "react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Eye,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  GitCompareArrows,
  RefreshCw,
  Save,
  Search,
} from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { riffwaveApi } from "@/lib/riffwave-api";
import { formatBytes, tokenizeCodeLine } from "@/lib/syntax";
import type {
  FileTreeNode,
  SearchMatchItem,
  WindowedFileContent,
  WordDiffResult,
} from "@/types/riffwave";

const DEFAULT_OLD_DIFF = `    let candidates = state.router.ordered_candidates(&payload.model);
    for provider in candidates.take(1) {
        match forward_with_translation(&provider, &payload).await {
            Ok(res) => return (StatusCode::OK, Json(res)).into_response(),
            Err(err) => return (StatusCode::INTERNAL_SERVER_ERROR, err.to_string()).into_response(),
        }
    }`;

const DEFAULT_NEW_DIFF = `    let candidates = state.router.ordered_candidates(&payload.model);
    for provider in candidates.into_iter().filter(|p| p.enabled) {
        match forward_with_translation(&provider, &payload).await {
            Ok(res) => {
                state.metrics.record_success(&provider.id, res.latency_ms, res.tokens);
                return (StatusCode::OK, res.into_axum_body()).into_response();
            }
            Err(err) if err.is_retryable_status() => { state.metrics.record_failover(&provider.id); continue; }
        }
    }`;

export function CodeDiffWorkspace() {
  const { workspacePath, notify } = useWorkbench();

  const [leftTab, setLeftTab] = useState<"tree" | "search">("tree");
  const [includeIgnored, setIncludeIgnored] = useState(false);
  const [tree, setTree] = useState<FileTreeNode[]>([]);
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({
    crates: true,
    "crates/core-harness": true,
    "crates/core-git": true,
    logs: true,
  });

  // Search state
  const [searchQuery, setSearchQuery] = useState("failover");
  const [isRegex, setIsRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [globFilter, setGlobFilter] = useState("");
  const [matches, setMatches] = useState<SearchMatchItem[]>([]);

  // Active file & windowed reader
  const [activePath, setActivePath] = useState("crates/core-harness/src/gateway.rs");
  const [startLine, setStartLine] = useState(1);
  const [windowLimit, setWindowLimit] = useState(120);
  const [jumpInput, setJumpInput] = useState("1");
  const [windowData, setWindowData] = useState<WindowedFileContent | null>(null);

  // View mode
  const [viewMode, setViewMode] = useState<"viewer" | "editor" | "diff">("viewer");
  const [diffLayout, setDiffLayout] = useState<"inline" | "split">("split");
  const [editorText, setEditorText] = useState("");
  const [editorLoadedPath, setEditorLoadedPath] = useState<string | null>(null);
  const [editorBlockedReason, setEditorBlockedReason] = useState<string | null>(null);
  const [loadingEditor, setLoadingEditor] = useState(false);
  const [saving, setSaving] = useState(false);

  // Word-level diff state
  const [wordDiff, setWordDiff] = useState<WordDiffResult | null>(null);

  const loadTree = useCallback(async () => {
    try {
      const nodes = await riffwaveApi.buildFileTree(workspacePath, includeIgnored);
      setTree(nodes);
    } catch (err) {
      notify("error", "加载文件树失败", String(err));
    }
  }, [workspacePath, includeIgnored, notify]);

  const loadFileWindow = useCallback(
    async (path: string, start: number, limit: number) => {
      try {
        const data = await riffwaveApi.readFileWindow(workspacePath, path, start, limit);
        setWindowData(data);
        setJumpInput(String(data.startLine));
      } catch (err) {
        notify("error", "读取文件窗口失败", String(err));
      }
    },
    [workspacePath, notify]
  );

  const loadFullForEditor = useCallback(
    async (path: string) => {
      setLoadingEditor(true);
      setEditorBlockedReason(null);
      setEditorLoadedPath(null);
      try {
        const full = await riffwaveApi.readFullFileText(workspacePath, path);
        setEditorText(full.content);
        setEditorLoadedPath(path);
      } catch (err) {
        setEditorText("");
        setEditorBlockedReason(
          `大文件分片审阅模式为只读，避免截断保存（${String(err)}）`
        );
      } finally {
        setLoadingEditor(false);
      }
    },
    [workspacePath]
  );

  useEffect(() => {
    void loadTree();
  }, [loadTree]);

  useEffect(() => {
    void loadFileWindow(activePath, startLine, windowLimit);
  }, [activePath, startLine, windowLimit, loadFileWindow]);

  useEffect(() => {
    if (viewMode === "editor") {
      void loadFullForEditor(activePath);
    }
  }, [viewMode, activePath, loadFullForEditor]);

  useEffect(() => {
    void (async () => {
      const res = await riffwaveApi.computeWordDiff(DEFAULT_OLD_DIFF, DEFAULT_NEW_DIFF);
      setWordDiff(res);
    })();
  }, []);

  const handleSearch = async () => {
    try {
      const res = await riffwaveApi.searchWorkspace(
        workspacePath,
        searchQuery,
        isRegex,
        caseSensitive,
        globFilter.trim() || undefined
      );
      setMatches(res);
    } catch (err) {
      notify("error", "工作区搜索失败", String(err));
    }
  };

  useEffect(() => {
    if (leftTab === "search") {
      void handleSearch();
    }
  }, [leftTab]);

  const handleSaveEditor = async () => {
    if (editorBlockedReason || editorLoadedPath !== activePath) {
      notify("warn", "当前文件不可保存", editorBlockedReason || "请等待完整文件加载完成");
      return;
    }
    setSaving(true);
    try {
      await riffwaveApi.writeFileAtomic(workspacePath, activePath, editorText);
      notify("success", "文件已原子写入保存", activePath);
      await loadFileWindow(activePath, startLine, windowLimit);
    } catch (err) {
      notify("error", "保存失败", String(err));
    } finally {
      setSaving(false);
    }
  };

  const renderTreeNodes = (nodes: FileTreeNode[], depth = 0) => {
    return nodes.map((node) => {
      const isOpen = expandedDirs[node.path] ?? depth < 1;
      const isSelected = !node.isDir && activePath === node.path;

      return (
        <div key={node.path}>
          <button
            type="button"
            onClick={() => {
              if (node.isDir) {
                setExpandedDirs((prev) => ({ ...prev, [node.path]: !isOpen }));
              } else {
                setActivePath(node.path);
                setStartLine(1);
                if (viewMode === "diff") setViewMode("viewer");
              }
            }}
            className="w-full flex items-center justify-between gap-1.5 py-1 pr-2 rounded-md text-left text-[12px] transition-colors cursor-pointer"
            style={{
              paddingLeft: `${depth * 14 + 8}px`,
              backgroundColor: isSelected ? "var(--bg-selected)" : "transparent",
              color: isSelected ? "var(--text-primary)" : "var(--text-secondary)",
            }}
          >
            <span className="flex items-center gap-1.5 min-w-0">
              {node.isDir ? (
                <>
                  {isOpen ? (
                    <ChevronDown className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                  ) : (
                    <ChevronRight className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                  )}
                  {isOpen ? (
                    <FolderOpen className="w-3.5 h-3.5 text-[var(--accent-orange)] shrink-0" />
                  ) : (
                    <Folder className="w-3.5 h-3.5 text-[var(--accent-orange)] shrink-0" />
                  )}
                </>
              ) : (
                <>
                  <span className="w-3 shrink-0" />
                  {node.path.endsWith(".log") ? (
                    <FileText className="w-3.5 h-3.5 text-[var(--status-warn)] shrink-0" />
                  ) : (
                    <FileCode2 className="w-3.5 h-3.5 text-[var(--accent-cyan)] shrink-0" />
                  )}
                </>
              )}
              <span className="truncate font-mono-code text-[11.5px]">{node.name}</span>
            </span>
            {!node.isDir && node.size > 1024 * 1024 && (
              <span
                className="rw-badge font-mono-code text-[9.5px]"
                style={{ backgroundColor: "var(--status-warn-soft)", color: "var(--status-warn)" }}
              >
                {formatBytes(node.size)}
              </span>
            )}
          </button>
          {node.isDir && isOpen && node.children && renderTreeNodes(node.children, depth + 1)}
        </div>
      );
    });
  };

  const totalLines = windowData?.totalLines ?? 0;
  const endLine = windowData ? Math.min(totalLines, windowData.startLine + windowData.lines.length - 1) : 0;

  return (
    <div className="flex-1 flex min-h-0 overflow-hidden">
      {/* LEFT SIDEBAR: File Tree & Regex Search */}
      <section
        className="w-[290px] shrink-0 border-r flex flex-col min-h-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div
          className="h-10 px-2 border-b flex items-center justify-between gap-1 shrink-0"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setLeftTab("tree")}
              className="px-2.5 py-1 rounded-md text-[12px] font-medium cursor-pointer"
              style={
                leftTab === "tree"
                  ? { backgroundColor: "var(--bg-hover)", color: "var(--text-primary)" }
                  : { color: "var(--text-muted)" }
              }
            >
              文件树
            </button>
            <button
              type="button"
              onClick={() => setLeftTab("search")}
              className="px-2.5 py-1 rounded-md text-[12px] font-medium cursor-pointer flex items-center gap-1"
              style={
                leftTab === "search"
                  ? { backgroundColor: "var(--bg-hover)", color: "var(--text-primary)" }
                  : { color: "var(--text-muted)" }
              }
            >
              <Search className="w-3 h-3" />
              全局搜索
            </button>
          </div>
          <button
            type="button"
            onClick={() => void loadTree()}
            className="rw-btn rw-btn-ghost p-1"
            title="刷新工作区索引"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        </div>

        {leftTab === "tree" ? (
          <>
            <div
              className="px-3 py-1.5 border-b flex items-center justify-between text-[11px] text-[var(--text-muted)]"
              style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-inset)" }}
            >
              <span>.gitignore 感知索引</span>
              <label className="flex items-center gap-1 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeIgnored}
                  onChange={(e) => setIncludeIgnored(e.target.checked)}
                  className="accent-[var(--accent-cyan)]"
                />
                含忽略文件
              </label>
            </div>
            <div className="flex-1 overflow-y-auto p-1.5">{renderTreeNodes(tree)}</div>
          </>
        ) : (
          <div className="flex-1 flex flex-col min-h-0">
            <div className="p-2.5 border-b space-y-2" style={{ borderColor: "var(--border-subtle)" }}>
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleSearch();
                  }}
                  placeholder="输入关键词或正则表达式..."
                  className="rw-input flex-1 font-mono-code"
                />
                <button type="button" onClick={() => void handleSearch()} className="rw-btn rw-btn-primary px-2.5">
                  搜索
                </button>
              </div>
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <div className="flex items-center gap-2">
                  <label className="flex items-center gap-1 cursor-pointer text-[var(--text-secondary)]">
                    <input
                      type="checkbox"
                      checked={isRegex}
                      onChange={(e) => setIsRegex(e.target.checked)}
                      className="accent-[var(--accent-orange)]"
                    />
                    Regex
                  </label>
                  <label className="flex items-center gap-1 cursor-pointer text-[var(--text-secondary)]">
                    <input
                      type="checkbox"
                      checked={caseSensitive}
                      onChange={(e) => setCaseSensitive(e.target.checked)}
                      className="accent-[var(--accent-orange)]"
                    />
                    区分大小写
                  </label>
                </div>
                <input
                  type="text"
                  value={globFilter}
                  onChange={(e) => setGlobFilter(e.target.value)}
                  placeholder="*.rs"
                  className="rw-input w-20 py-0.5 text-[11px] font-mono-code"
                />
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
              {matches.map((m, idx) => (
                <button
                  key={`${m.path}-${m.lineNumber}-${idx}`}
                  type="button"
                  onClick={() => {
                    setActivePath(m.path);
                    setStartLine(Math.max(1, m.lineNumber - 10));
                    setViewMode("viewer");
                  }}
                  className="w-full text-left rounded-lg p-2 border hover:border-[var(--accent-cyan)] transition-colors cursor-pointer"
                  style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
                >
                  <div className="flex items-center justify-between text-[11px] font-mono-code">
                    <span className="text-[var(--accent-cyan)] truncate">{m.path}</span>
                    <span className="text-[var(--text-muted)] shrink-0">:{m.lineNumber}</span>
                  </div>
                  <div className="mt-1 text-[11px] font-mono-code text-[var(--text-secondary)] truncate">
                    {m.lineText.trim()}
                  </div>
                </button>
              ))}
              {matches.length === 0 && (
                <div className="py-8 text-center text-[12px] text-[var(--text-muted)]">无匹配结果</div>
              )}
            </div>
          </div>
        )}
      </section>

      {/* MAIN CODE & DIFF VIEWPORT */}
      <section className="flex-1 flex flex-col min-w-0 min-h-0" style={{ backgroundColor: "var(--bg-canvas)" }}>
        {/* File Header & Mode Tabs */}
        <div
          className="h-10 px-3.5 border-b flex items-center justify-between gap-3 shrink-0"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <FileCode2 className="w-4 h-4 text-[var(--accent-orange)] shrink-0" />
            <span className="font-mono-code text-[12px] font-medium truncate">{activePath}</span>
            {windowData && (
              <>
                <span
                  className="rw-badge font-mono-code"
                  style={{ backgroundColor: "var(--bg-hover)", color: "var(--text-secondary)" }}
                >
                  {windowData.language}
                </span>
                <span className="text-[11px] font-mono-code text-[var(--text-muted)]">
                  {formatBytes(windowData.fileSize)} · {windowData.totalLines.toLocaleString()} 行
                </span>
              </>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            <div
              className="flex items-center p-0.5 rounded-lg border"
              style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
            >
              <button
                type="button"
                onClick={() => setViewMode("viewer")}
                className="flex items-center gap-1 px-2.5 py-1 rounded-md text-[11.5px] cursor-pointer"
                style={
                  viewMode === "viewer"
                    ? { backgroundColor: "var(--bg-hover)", color: "var(--text-primary)", fontWeight: 600 }
                    : { color: "var(--text-muted)" }
                }
              >
                <Eye className="w-3 h-3" /> 窗口审阅
              </button>
              <button
                type="button"
                onClick={() => setViewMode("diff")}
                className="flex items-center gap-1 px-2.5 py-1 rounded-md text-[11.5px] cursor-pointer"
                style={
                  viewMode === "diff"
                    ? { backgroundColor: "var(--accent-orange-soft)", color: "var(--accent-orange)", fontWeight: 600 }
                    : { color: "var(--text-muted)" }
                }
              >
                <GitCompareArrows className="w-3 h-3" /> 词级 Diff
              </button>
              <button
                type="button"
                onClick={() => setViewMode("editor")}
                className="flex items-center gap-1 px-2.5 py-1 rounded-md text-[11.5px] cursor-pointer"
                style={
                  viewMode === "editor"
                    ? { backgroundColor: "var(--bg-hover)", color: "var(--text-primary)", fontWeight: 600 }
                    : { color: "var(--text-muted)" }
                }
              >
                编辑模式
              </button>
            </div>

            {viewMode === "editor" && (
              <button
                type="button"
                onClick={() => void handleSaveEditor()}
                disabled={saving || loadingEditor || Boolean(editorBlockedReason) || editorLoadedPath !== activePath}
                className="rw-btn rw-btn-primary text-[11.5px]"
              >
                <Save className="w-3.5 h-3.5" />
                {saving ? "保存中..." : "原子保存"}
              </button>
            )}
            {viewMode === "diff" && (
              <button
                type="button"
                onClick={() => setDiffLayout((l) => (l === "split" ? "inline" : "split"))}
                className="rw-btn text-[11.5px]"
              >
                <Columns2 className="w-3.5 h-3.5" />
                {diffLayout === "split" ? "双栏并排" : "行内视图"}
              </button>
            )}
          </div>
        </div>

        {/* Large-File Windowed Pagination Bar (viewer mode only) */}
        {viewMode === "viewer" && windowData && (
          <div
            className="h-9 px-3.5 border-b flex items-center justify-between gap-3 text-[11.5px] shrink-0"
            style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
          >
            <div className="flex items-center gap-2 font-mono-code text-[var(--text-secondary)]">
              <span>
                安全窗口分片：第 <strong className="text-[var(--accent-cyan)]">{windowData.startLine.toLocaleString()}</strong> –{" "}
                <strong className="text-[var(--accent-cyan)]">{endLine.toLocaleString()}</strong> 行 / 共{" "}
                {totalLines.toLocaleString()} 行
              </span>
              {windowData.fileSize > 10 * 1024 * 1024 && (
                <span
                  className="rw-badge"
                  style={{ backgroundColor: "var(--accent-teal-soft)", color: "var(--accent-teal)" }}
                >
                  大文件零拷贝索引模式
                </span>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <span className="text-[var(--text-muted)]">跳转行</span>
              <input
                type="number"
                min={1}
                max={Math.max(1, totalLines)}
                value={jumpInput}
                onChange={(e) => setJumpInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    const n = Number(jumpInput) || 1;
                    setStartLine(Math.max(1, Math.min(n, Math.max(1, totalLines))));
                  }
                }}
                className="rw-input w-20 py-0.5 font-mono-code text-[11px]"
              />
              <select
                value={windowLimit}
                onChange={(e) => setWindowLimit(Number(e.target.value))}
                className="rw-input py-0.5 font-mono-code text-[11px]"
              >
                <option value={120}>120 行/页</option>
                <option value={300}>300 行/页</option>
                <option value={800}>800 行/页</option>
              </select>
              <button
                type="button"
                disabled={startLine <= 1}
                onClick={() => setStartLine((s) => Math.max(1, s - windowLimit))}
                className="rw-btn p-1"
                aria-label="上一页"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                disabled={endLine >= totalLines}
                onClick={() => setStartLine((s) => Math.min(totalLines, s + windowLimit))}
                className="rw-btn p-1"
                aria-label="下一页"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Viewport Body */}
        {viewMode === "viewer" && windowData && (
          <div className="flex-1 overflow-auto font-mono-code text-[12px] leading-[1.6] py-2 selectable">
            {windowData.isBinary ? (
              <div className="h-full flex items-center justify-center text-[var(--text-muted)]">
                检测到二进制文件（{formatBytes(windowData.fileSize)}），已自动跳过文本渲染。
              </div>
            ) : (
              windowData.lines.map((line, i) => {
                const ln = windowData.startLine + i;
                const isLogErr = windowData.language === "log" && line.includes("ERROR");
                const isLogWarn = windowData.language === "log" && line.includes("WARN");
                return (
                  <div
                    key={ln}
                    className="flex hover:bg-[var(--bg-hover)] px-3"
                    style={
                      isLogErr
                        ? { backgroundColor: "var(--status-err-soft)" }
                        : isLogWarn
                          ? { backgroundColor: "var(--status-warn-soft)" }
                          : undefined
                    }
                  >
                    <span className="w-14 shrink-0 pr-3 text-right select-none text-[var(--text-faint)]">
                      {ln}
                    </span>
                    <span className="whitespace-pre flex-1">
                      {tokenizeCodeLine(line, windowData.language).map((tok, ti) => (
                        <span key={ti} className={tok.cls}>
                          {tok.text}
                        </span>
                      ))}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        )}

        {viewMode === "editor" && (
          loadingEditor ? (
            <div className="flex-1 flex items-center justify-center text-[12.5px] text-[var(--text-muted)]">
              正在安全加载完整文件内容...
            </div>
          ) : editorBlockedReason ? (
            <div className="flex-1 flex flex-col items-center justify-center gap-2 p-6 text-center">
              <div
                className="max-w-[520px] rounded-xl border px-4 py-3 text-[12.5px]"
                style={{
                  backgroundColor: "var(--status-warn-soft)",
                  borderColor: "rgba(245, 158, 11, 0.38)",
                  color: "var(--status-warn)",
                }}
              >
                {editorBlockedReason}
              </div>
              <button
                type="button"
                onClick={() => setViewMode("viewer")}
                className="rw-btn mt-1"
              >
                返回分片窗口审阅
              </button>
            </div>
          ) : (
            <textarea
              value={editorText}
              onChange={(e) => setEditorText(e.target.value)}
              spellCheck={false}
              className="flex-1 w-full p-4 bg-transparent border-0 outline-none resize-none font-mono-code text-[12.5px] leading-[1.6] text-[var(--text-primary)]"
            />
          )
        )}

        {viewMode === "diff" && wordDiff && (
          <div className="flex-1 overflow-auto p-4 space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="text-[12.5px] font-semibold">词级精确比对（Word-Level Diff）</span>
                <span
                  className="rw-badge font-mono-code"
                  style={{ backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }}
                >
                  +{wordDiff.additions}
                </span>
                <span
                  className="rw-badge font-mono-code"
                  style={{ backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }}
                >
                  -{wordDiff.deletions}
                </span>
              </div>
              <span className="text-[11px] font-mono-code text-[var(--text-muted)]">
                由 Rust core-code (similar) 实时驱动
              </span>
            </div>

            {wordDiff.hunks.map((hunk, hi) => (
              <div
                key={hi}
                className="rounded-xl border overflow-hidden"
                style={{ borderColor: "var(--border-default)", backgroundColor: "var(--bg-panel)" }}
              >
                <div
                  className="px-3 py-1.5 border-b font-mono-code text-[11px] text-[var(--accent-cyan)]"
                  style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                >
                  {hunk.header}
                </div>

                {diffLayout === "inline" ? (
                  <div className="font-mono-code text-[12px] leading-[1.65] selectable">
                    {hunk.lines.map((line, li) => (
                      <div
                        key={li}
                        className="flex px-2"
                        style={{
                          backgroundColor:
                            line.kind === "added"
                              ? "var(--diff-add-bg)"
                              : line.kind === "removed"
                                ? "var(--diff-del-bg)"
                                : "transparent",
                        }}
                      >
                        <span className="w-10 text-right pr-2 text-[var(--text-faint)] select-none">
                          {line.oldLine ?? ""}
                        </span>
                        <span className="w-10 text-right pr-2 text-[var(--text-faint)] select-none">
                          {line.newLine ?? ""}
                        </span>
                        <span className="w-5 text-center select-none font-bold">
                          {line.kind === "added" ? (
                            <span className="text-[var(--status-ok)]">+</span>
                          ) : line.kind === "removed" ? (
                            <span className="text-[var(--status-err)]">-</span>
                          ) : (
                            " "
                          )}
                        </span>
                        <span className="whitespace-pre-wrap flex-1">
                          {line.spans.map((sp, si) => (
                            <span
                              key={si}
                              className="rounded-[3px]"
                              style={
                                sp.emphasized
                                  ? {
                                      backgroundColor:
                                        line.kind === "added"
                                          ? "var(--diff-add-word)"
                                          : "var(--diff-del-word)",
                                    }
                                  : undefined
                              }
                            >
                              {sp.text}
                            </span>
                          ))}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="grid grid-cols-2 divide-x font-mono-code text-[11.5px] leading-[1.65] selectable" style={{ borderColor: "var(--border-subtle)" }}>
                    {/* Left: Old */}
                    <div>
                      {hunk.lines
                        .filter((l) => l.kind !== "added")
                        .map((line, li) => (
                          <div
                            key={li}
                            className="flex px-2"
                            style={{
                              backgroundColor: line.kind === "removed" ? "var(--diff-del-bg)" : "transparent",
                            }}
                          >
                            <span className="w-9 text-right pr-2 text-[var(--text-faint)] select-none">
                              {line.oldLine ?? ""}
                            </span>
                            <span className="whitespace-pre-wrap flex-1">
                              {line.spans.map((sp, si) => (
                                <span
                                  key={si}
                                  className="rounded-[3px]"
                                  style={sp.emphasized ? { backgroundColor: "var(--diff-del-word)" } : undefined}
                                >
                                  {sp.text}
                                </span>
                              ))}
                            </span>
                          </div>
                        ))}
                    </div>
                    {/* Right: New */}
                    <div>
                      {hunk.lines
                        .filter((l) => l.kind !== "removed")
                        .map((line, li) => (
                          <div
                            key={li}
                            className="flex px-2"
                            style={{
                              backgroundColor: line.kind === "added" ? "var(--diff-add-bg)" : "transparent",
                            }}
                          >
                            <span className="w-9 text-right pr-2 text-[var(--text-faint)] select-none">
                              {line.newLine ?? ""}
                            </span>
                            <span className="whitespace-pre-wrap flex-1">
                              {line.spans.map((sp, si) => (
                                <span
                                  key={si}
                                  className="rounded-[3px]"
                                  style={sp.emphasized ? { backgroundColor: "var(--diff-add-word)" } : undefined}
                                >
                                  {sp.text}
                                </span>
                              ))}
                            </span>
                          </div>
                        ))}
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
