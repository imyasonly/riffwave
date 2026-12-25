import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Editor, { type OnMount } from "@monaco-editor/react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Bookmark,
  Check,
  Copy,
  Download,
  History,
  Loader2,
  Play,
  Plus,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { initMonaco, monaco as monacoNs, resolveComputedMonoFont, syncMonacoTheme } from "@/lib/monaco";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  DbConnectionProfileDto,
  DbExplainResultDto,
  DbExportFormat,
  DbQueryResultDto,
  DbSchemaTreeDto,
  QueryHistoryEntryDto,
  SavedQueryDto,
} from "@/types/riffwave";
import { formatCellPreview, getEngineMeta, isDestructiveSqlClient } from "./engineMeta";

interface QueryTab {
  id: string;
  title: string;
  sql: string;
  database: string;
}

interface QueryConsoleViewProps {
  connection: DbConnectionProfileDto;
  schemaTree: DbSchemaTreeDto | null;
  savedQueries: SavedQueryDto[];
  history: QueryHistoryEntryDto[];
  initialBottomTab?: "result" | "explain" | "history" | "saved";
  seedQueryNonce?: number;
  seedQueryText?: string;
  onRefreshSavedAndHistory: () => void;
  onNotify: (kind: "success" | "info" | "warn" | "error", title: string, detail?: string) => void;
}

function tabsStorageKey(connId: string): string {
  return `rw.db.queryTabs.v1:${connId}`;
}

function readTabs(conn: DbConnectionProfileDto): QueryTab[] {
  try {
    const raw = localStorage.getItem(tabsStorageKey(conn.id));
    if (raw) {
      const parsed = JSON.parse(raw) as QueryTab[];
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch {
    // ignore storage errors
  }
  return [
    {
      id: `qtab-${conn.id}-1`,
      title: "查询 1",
      sql: getEngineMeta(conn.engine).starterQuery,
      database: conn.database || "",
    },
  ];
}

export function QueryConsoleView({
  connection,
  schemaTree,
  savedQueries,
  history,
  initialBottomTab = "result",
  seedQueryNonce = 0,
  seedQueryText = "",
  onRefreshSavedAndHistory,
  onNotify,
}: QueryConsoleViewProps) {
  const { theme, handoffToAi } = useWorkbench();
  const meta = getEngineMeta(connection.engine);
  const monacoLang =
    connection.engine === "mongodb" ? "json" : connection.engine === "redis" ? "plaintext" : "sql";

  const [tabs, setTabs] = useState<QueryTab[]>(() => readTabs(connection));
  const [activeTabId, setActiveTabId] = useState<string>(() => readTabs(connection)[0].id);
  const [bottomTab, setBottomTab] = useState<"result" | "explain" | "history" | "saved">(initialBottomTab);

  const [running, setRunning] = useState(false);
  const [explaining, setExplaining] = useState(false);
  const [result, setResult] = useState<DbQueryResultDto | null>(null);
  const [explainResult, setExplainResult] = useState<DbExplainResultDto | null>(null);
  const [queryError, setQueryError] = useState<string | null>(null);
  const [pendingConfirmSql, setPendingConfirmSql] = useState<string | null>(null);
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [previewCell, setPreviewCell] = useState<{ col: string; text: string } | null>(null);
  const [saveName, setSaveName] = useState("");
  const [showSaveBar, setShowSaveBar] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const schemaRef = useRef<DbSchemaTreeDto | null>(schemaTree);
  schemaRef.current = schemaTree;
  const runHandlerRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    const nextTabs = readTabs(connection);
    setTabs(nextTabs);
    setActiveTabId(nextTabs[0].id);
    setResult(null);
    setExplainResult(null);
    setQueryError(null);
    setPendingConfirmSql(null);
    setSortCol(null);
  }, [connection.id]);

  useEffect(() => {
    try {
      localStorage.setItem(tabsStorageKey(connection.id), JSON.stringify(tabs));
    } catch {
      // ignore storage errors
    }
  }, [connection.id, tabs]);

  useEffect(() => {
    if (initialBottomTab) setBottomTab(initialBottomTab);
  }, [initialBottomTab]);

  useEffect(() => {
    if (seedQueryNonce > 0 && seedQueryText.trim()) {
      const id = `qtab-${Date.now()}`;
      setTabs((prev) => [
        ...prev,
        { id, title: `查询 ${prev.length + 1}`, sql: seedQueryText, database: connection.database || "" },
      ]);
      setActiveTabId(id);
    }
  }, [seedQueryNonce, seedQueryText, connection.database]);

  useEffect(() => {
    initMonaco();
    syncMonacoTheme(theme);
  }, [theme]);

  // Register a single schema-aware SQL completion provider fed via schemaRef
  useEffect(() => {
    if (monacoLang !== "sql") return;
    initMonaco();
    const provider = monacoNs.languages.registerCompletionItemProvider("sql", {
      provideCompletionItems(model, position) {
        const word = model.getWordUntilPosition(position);
        const range = {
          startLineNumber: position.lineNumber,
          endLineNumber: position.lineNumber,
          startColumn: word.startColumn,
          endColumn: word.endColumn,
        };
        const items: Array<{
          label: string;
          kind: number;
          insertText: string;
          detail?: string;
          range: typeof range;
        }> = [];
        const keywords = [
          "SELECT", "FROM", "WHERE", "JOIN", "LEFT JOIN", "INNER JOIN", "ON",
          "GROUP BY", "ORDER BY", "HAVING", "LIMIT", "OFFSET", "INSERT INTO",
          "VALUES", "UPDATE", "SET", "DELETE FROM", "CREATE TABLE", "EXPLAIN",
          "DISTINCT", "COUNT(*)", "AS", "AND", "OR", "NOT NULL", "IS NULL",
        ];
        for (const kw of keywords) {
          items.push({
            label: kw,
            kind: monacoNs.languages.CompletionItemKind.Keyword,
            insertText: kw,
            range,
          });
        }
        const tree = schemaRef.current;
        if (tree) {
          for (const db of tree.databases) {
            for (const sc of db.schemas) {
              for (const obj of [...sc.tables, ...sc.views]) {
                items.push({
                  label: obj.name,
                  kind: monacoNs.languages.CompletionItemKind.Class,
                  insertText: obj.name,
                  detail: `${sc.name}.${obj.objectType}`,
                  range,
                });
              }
            }
          }
        }
        return { suggestions: items };
      },
    });
    return () => provider.dispose();
  }, [monacoLang]);

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? tabs[0],
    [tabs, activeTabId]
  );

  const updateActiveTab = useCallback(
    (patch: Partial<QueryTab>) => {
      setTabs((prev) => prev.map((t) => (t.id === activeTab.id ? { ...t, ...patch } : t)));
    },
    [activeTab.id]
  );

  const executeSql = useCallback(
    async (sqlToRun: string, skipConfirm = false) => {
      const trimmed = sqlToRun.trim();
      if (!trimmed) {
        onNotify("warn", "请先输入查询语句或命令");
        return;
      }
      if (!skipConfirm && connection.environment === "production" && isDestructiveSqlClient(trimmed)) {
        setPendingConfirmSql(trimmed);
        return;
      }
      setPendingConfirmSql(null);
      setRunning(true);
      setQueryError(null);
      setSortCol(null);
      try {
        const res = await riffwaveApi.dbExecuteQuery(connection.id, trimmed, {
          database: activeTab.database || connection.database || null,
          maxRows: 500,
        });
        setResult(res);
        setBottomTab("result");
        onRefreshSavedAndHistory();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setQueryError(msg);
        onRefreshSavedAndHistory();
      } finally {
        setRunning(false);
      }
    },
    [activeTab.database, connection.database, connection.environment, connection.id, onNotify, onRefreshSavedAndHistory]
  );

  runHandlerRef.current = () => {
    void executeSql(activeTab.sql);
  };

  const handleMount: OnMount = (editor, monacoInstance) => {
    syncMonacoTheme(theme);
    editor.addCommand(monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyCode.Enter, () => {
      runHandlerRef.current();
    });
    editor.addCommand(monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyCode.KeyS, () => {
      setSaveName(activeTab.title);
      setShowSaveBar(true);
    });
  };

  const handleExplain = async () => {
    const trimmed = activeTab.sql.trim();
    if (!trimmed) return;
    setExplaining(true);
    setQueryError(null);
    try {
      const res = await riffwaveApi.dbExplainQuery(
        connection.id,
        trimmed,
        activeTab.database || connection.database || null
      );
      setExplainResult(res);
      setBottomTab("explain");
    } catch (err) {
      setQueryError(err instanceof Error ? err.message : String(err));
    } finally {
      setExplaining(false);
    }
  };

  const handleFormat = () => {
    if (connection.engine === "mongodb") {
      try {
        updateActiveTab({ sql: JSON.stringify(JSON.parse(activeTab.sql), null, 2) });
      } catch {
        onNotify("warn", "JSON 语法无效，无法格式化");
      }
      return;
    }
    const formatted = activeTab.sql
      .replace(/\s+(FROM|WHERE|GROUP BY|ORDER BY|HAVING|LIMIT|LEFT JOIN|RIGHT JOIN|INNER JOIN|JOIN|UNION|SET|VALUES)\b/gi, "\n$1")
      .replace(/^\s+/gm, (m) => (m.length > 0 ? "" : m))
      .trim();
    updateActiveTab({ sql: formatted });
  };

  const handleSaveQuery = async () => {
    const label = saveName.trim() || activeTab.title;
    try {
      await riffwaveApi.dbSaveQuery({
        id: "",
        name: label,
        connectionId: connection.id,
        engine: connection.engine,
        database: activeTab.database || connection.database || null,
        query: activeTab.sql,
        updatedAt: "",
      });
      setShowSaveBar(false);
      setSaveName("");
      onRefreshSavedAndHistory();
      onNotify("success", "已保存查询片段", label);
    } catch (err) {
      onNotify("error", "保存查询失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleExport = async (format: DbExportFormat) => {
    if (!result) return;
    try {
      const text = await riffwaveApi.dbExportResult(result, format, connection.engine);
      await navigator.clipboard.writeText(text);
      onNotify("success", `已导出为 ${format.toUpperCase()} 并复制到剪贴板`);
    } catch (err) {
      onNotify("error", "导出失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleSendToAi = async () => {
    const diag = await riffwaveApi.dbErrorToDiagnostic({
      connectionName: connection.name,
      engine: connection.engine,
      database: activeTab.database || connection.database || null,
      query: activeTab.sql,
      errorMessage: queryError || "请协助审查并优化此查询语句。",
      schemaHint: explainResult?.planText || undefined,
    });
    handoffToAi(diag);
  };

  const sortedRows = useMemo(() => {
    if (!result) return [];
    if (sortCol === null) return result.rows;
    const factor = sortDir === "asc" ? 1 : -1;
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
    return [...result.rows].sort((a, b) => {
      const va = a[sortCol];
      const vb = b[sortCol];
      if (va === vb) return 0;
      if (va === null || va === undefined) return 1;
      if (vb === null || vb === undefined) return -1;
      if (typeof va === "number" && typeof vb === "number") return factor * (va - vb);
      return factor * collator.compare(formatCellPreview(va), formatCellPreview(vb));
    });
  }, [result, sortCol, sortDir]);

  const handleSortHeader = (colIdx: number) => {
    if (sortCol === colIdx) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortCol(colIdx);
      setSortDir("asc");
    }
  };

  const copyText = async (key: string, text: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedId(key);
    window.setTimeout(() => setCopiedId(null), 1400);
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* Query Tabs Strip */}
      <div
        className="h-[36px] px-2 border-b flex items-center gap-1 overflow-x-auto rw-scroll-x shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        {tabs.map((tab) => {
          const active = tab.id === activeTab.id;
          return (
            <div
              key={tab.id}
              className="inline-flex items-center gap-1.5 h-[28px] px-2.5 rounded-[var(--radius-xs)] border text-caption shrink-0"
              style={{
                backgroundColor: active ? "var(--bg-selected)" : "transparent",
                borderColor: active ? "var(--border-default)" : "transparent",
                color: active ? "var(--text-primary)" : "var(--text-muted)",
              }}
            >
              <button
                type="button"
                onClick={() => setActiveTabId(tab.id)}
                className="cursor-pointer whitespace-nowrap"
                style={{ fontWeight: active ? 600 : 500 }}
              >
                {tab.title}
              </button>
              {tabs.length > 1 && (
                <button
                  type="button"
                  onClick={() => {
                    const next = tabs.filter((t) => t.id !== tab.id);
                    setTabs(next);
                    if (activeTabId === tab.id) setActiveTabId(next[0].id);
                  }}
                  className="p-0.5 rounded hover:bg-[var(--bg-hover)] cursor-pointer"
                  aria-label={`关闭 ${tab.title}`}
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          );
        })}
        <button
          type="button"
          onClick={() => {
            const id = `qtab-${Date.now()}`;
            setTabs((prev) => [
              ...prev,
              { id, title: `查询 ${prev.length + 1}`, sql: "", database: activeTab.database },
            ]);
            setActiveTabId(id);
          }}
          className="rw-btn rw-btn-ghost p-1 shrink-0"
          aria-label="新建查询标签"
        >
          <Plus className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Action Toolbar */}
      <div
        className="px-3 py-2 border-b flex items-center justify-between gap-2 flex-wrap shrink-0"
        style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            disabled={running}
            onClick={() => void executeSql(activeTab.sql)}
            className="rw-btn rw-btn-primary py-1 px-3 text-footnote"
          >
            {running ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
            运行 (Ctrl+Enter)
          </button>

          {meta.paradigm === "sql" && (
            <button
              type="button"
              disabled={explaining}
              onClick={() => void handleExplain()}
              className="rw-btn py-1 px-2.5 text-footnote"
            >
              {explaining && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              EXPLAIN
            </button>
          )}

          <button type="button" onClick={handleFormat} className="rw-btn py-1 px-2.5 text-footnote">
            <Wand2 className="w-3.5 h-3.5" />
            格式化
          </button>

          <button
            type="button"
            onClick={() => {
              setSaveName(activeTab.title);
              setShowSaveBar((v) => !v);
            }}
            className="rw-btn py-1 px-2.5 text-footnote"
          >
            <Bookmark className="w-3.5 h-3.5" />
            保存
          </button>

          {schemaTree && schemaTree.databases.length > 0 && (
            <select
              value={activeTab.database || connection.database || ""}
              onChange={(e) => updateActiveTab({ database: e.target.value })}
              className="rw-input py-1 px-2 text-caption font-mono-code"
              aria-label="选择目标数据库"
            >
              {schemaTree.databases.map((db) => (
                <option key={db.name} value={db.name}>
                  {db.name}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          {result && (
            <>
              <button type="button" onClick={() => void handleExport("csv")} className="rw-btn py-1 px-2 text-caption">
                <Download className="w-3 h-3" />
                CSV
              </button>
              <button type="button" onClick={() => void handleExport("json")} className="rw-btn py-1 px-2 text-caption">
                JSON
              </button>
              {meta.paradigm === "sql" && (
                <button type="button" onClick={() => void handleExport("sql_insert")} className="rw-btn py-1 px-2 text-caption">
                  SQL
                </button>
              )}
              <button type="button" onClick={() => void handleExport("markdown")} className="rw-btn py-1 px-2 text-caption">
                MD
              </button>
            </>
          )}
          <button type="button" onClick={() => void handleSendToAi()} className="rw-btn py-1 px-2.5 text-footnote">
            <Sparkles className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
            交给 AI
          </button>
        </div>
      </div>

      {/* Inline Save Query Bar */}
      {showSaveBar && (
        <div
          className="px-3 py-2 border-b flex items-center gap-2 shrink-0"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <input
            type="text"
            value={saveName}
            onChange={(e) => setSaveName(e.target.value)}
            placeholder="查询名称..."
            className="rw-input flex-1 max-w-[300px] py-1 text-footnote"
          />
          <button type="button" onClick={() => void handleSaveQuery()} className="rw-btn rw-btn-primary py-1 px-2.5 text-footnote">
            确认保存
          </button>
          <button type="button" onClick={() => setShowSaveBar(false)} className="rw-btn py-1 px-2 text-footnote">
            取消
          </button>
        </div>
      )}

      {/* Destructive Production Confirmation Bar */}
      {pendingConfirmSql && (
        <div
          className="px-3.5 py-2.5 border-b flex items-center justify-between gap-3 flex-wrap shrink-0"
          style={{
            backgroundColor: "var(--status-err-soft)",
            borderColor: "var(--status-err)",
            color: "var(--status-err)",
          }}
        >
          <div className="flex items-center gap-2 text-footnote font-medium">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>检测到高危破坏性语句（目标为生产环境 PROD），确认继续执行吗？</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void executeSql(pendingConfirmSql, true)}
              className="rw-btn rw-btn-danger py-1 px-2.5 text-footnote"
            >
              确认执行
            </button>
            <button
              type="button"
              onClick={() => setPendingConfirmSql(null)}
              className="rw-btn py-1 px-2.5 text-footnote"
            >
              取消
            </button>
          </div>
        </div>
      )}

      {/* Monaco Editor Pane */}
      <div className="h-[44%] min-h-[160px] shrink-0 border-b" style={{ borderColor: "var(--border-subtle)" }}>
        <Editor
          language={monacoLang}
          value={activeTab.sql}
          onChange={(v) => updateActiveTab({ sql: v ?? "" })}
          onMount={handleMount}
          theme="rw"
          options={{
            minimap: { enabled: false },
            fontSize: 13,
            fontFamily: resolveComputedMonoFont(),
            lineHeight: 21,
            padding: { top: 10, bottom: 10 },
            scrollBeyondLastLine: false,
            wordWrap: "on",
            automaticLayout: true,
            tabSize: 2,
          }}
        />
      </div>

      {/* Bottom Results / Explain / History / Saved Tabs */}
      <div
        className="px-3 h-[34px] border-b flex items-center justify-between gap-2 shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-1" role="tablist" aria-label="查询输出切换">
          {(
            [
              ["result", "结果网格"],
              ["explain", "执行计划"],
              ["history", `历史 (${history.length})`],
              ["saved", `已保存 (${savedQueries.length})`],
            ] as const
          ).map(([id, label]) => {
            const active = bottomTab === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setBottomTab(id)}
                className="px-2.5 py-1 text-caption rounded-[var(--radius-xs)] cursor-pointer transition-colors"
                style={{
                  backgroundColor: active ? "var(--bg-selected)" : "transparent",
                  color: active ? "var(--text-primary)" : "var(--text-muted)",
                  fontWeight: active ? 600 : 500,
                }}
              >
                {label}
              </button>
            );
          })}
        </div>

        {result && bottomTab === "result" && (
          <div className="flex items-center gap-2 text-caption font-mono-code tabular-nums text-[var(--text-muted)]">
            <span>{result.rows.length} 行{result.truncated ? "（已截断）" : ""}</span>
            <span>·</span>
            <span>{result.durationMs} ms</span>
            {result.statementKind && (
              <span className="rw-badge text-micro" style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-secondary)" }}>
                {result.statementKind}
              </span>
            )}
          </div>
        )}
      </div>

      {/* Bottom Content */}
      <div className="flex-1 min-h-0 overflow-hidden flex flex-col">
        {queryError && (
          <div
            className="px-4 py-2.5 border-b flex items-start justify-between gap-3 text-footnote shrink-0"
            style={{
              backgroundColor: "var(--status-err-soft)",
              borderColor: "var(--status-err)",
              color: "var(--status-err)",
            }}
          >
            <div className="font-mono-code text-caption break-words selectable min-w-0">{queryError}</div>
            <button type="button" onClick={() => void handleSendToAi()} className="rw-btn py-1 px-2 text-caption shrink-0">
              <Sparkles className="w-3 h-3" />
              AI 诊断
            </button>
          </div>
        )}

        {bottomTab === "result" && (
          <div className="flex-1 min-h-0 overflow-auto rw-scroll" style={{ overscrollBehavior: "contain" }}>
            {!result ? (
              <div className="py-12 text-center text-footnote text-[var(--text-muted)]">
                按下 Ctrl+Enter 或点击「运行」执行查询
              </div>
            ) : result.columns.length === 0 ? (
              <div className="py-10 text-center text-footnote text-[var(--text-secondary)]">
                {result.message || "执行成功，无返回列。"}
              </div>
            ) : (
              <div role="region" aria-label="查询结果表格" tabIndex={0}>
                <table className="w-full border-collapse text-left min-w-max">
                  <caption className="sr-only">查询结果数据</caption>
                  <thead>
                    <tr
                      className="border-b text-caption text-[var(--text-muted)] sticky top-0 z-10"
                      style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                    >
                      <th scope="col" className="py-1.5 px-2.5 font-medium text-right w-10">#</th>
                      {result.columns.map((col, idx) => {
                        const isSorted = sortCol === idx;
                        return (
                          <th
                            key={`${col.name}-${idx}`}
                            scope="col"
                            aria-sort={isSorted ? (sortDir === "asc" ? "ascending" : "descending") : undefined}
                            className="p-0 font-medium border-l"
                            style={{ borderColor: "var(--border-subtle)" }}
                          >
                            <button
                              type="button"
                              aria-description="Sortable"
                              onClick={() => handleSortHeader(idx)}
                              className="w-full px-2.5 py-1.5 flex items-center justify-between gap-2 text-left cursor-pointer hover:bg-[var(--bg-hover)]"
                            >
                              <span className="font-mono-code text-[var(--text-primary)]">{col.name}</span>
                              <span className="flex items-center gap-1 text-micro text-[var(--text-muted)]">
                                <span>{col.dataType}</span>
                                {isSorted && (sortDir === "asc" ? <ArrowUp className="w-3 h-3" /> : <ArrowDown className="w-3 h-3" />)}
                              </span>
                            </button>
                          </th>
                        );
                      })}
                    </tr>
                  </thead>
                  <tbody>
                    {sortedRows.map((row, rIdx) => (
                      <tr
                        key={rIdx}
                        className="border-b last:border-b-0 hover:bg-[var(--bg-hover)] text-caption"
                        style={{ borderColor: "var(--border-subtle)" }}
                      >
                        <td className="py-1 px-2.5 font-mono-code tabular-nums text-[var(--text-muted)] text-right">
                          {rIdx + 1}
                        </td>
                        {row.map((cell, cIdx) => {
                          const isNull = cell === null || cell === undefined;
                          const preview = formatCellPreview(cell);
                          return (
                            <td
                              key={cIdx}
                              onClick={() =>
                                setPreviewCell({
                                  col: result.columns[cIdx]?.name || String(cIdx),
                                  text: typeof cell === "object" && cell !== null ? JSON.stringify(cell, null, 2) : preview,
                                })
                              }
                              className="py-1 px-2.5 font-mono-code tabular-nums border-l max-w-[280px] truncate cursor-pointer selectable"
                              style={{
                                borderColor: "var(--border-subtle)",
                                color: isNull ? "var(--text-muted)" : "var(--text-primary)",
                              }}
                              title={preview}
                            >
                              {isNull ? (
                                <span
                                  className="px-1 rounded text-micro"
                                  style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-muted)" }}
                                >
                                  NULL
                                </span>
                              ) : (
                                preview
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {bottomTab === "explain" && (
          <div className="flex-1 min-h-0 overflow-auto rw-scroll p-4 space-y-2">
            {!explainResult ? (
              <div className="py-8 text-center text-footnote text-[var(--text-muted)]">
                点击工具栏「EXPLAIN」查看当前查询的执行计划
              </div>
            ) : (
              <>
                <div className="flex items-center justify-between">
                  <span className="text-caption font-mono-code tabular-nums text-[var(--text-muted)]">
                    格式：{explainResult.format.toUpperCase()} · {explainResult.durationMs} ms
                  </span>
                  <button type="button" onClick={() => void handleSendToAi()} className="rw-btn py-1 px-2.5 text-caption">
                    <Sparkles className="w-3 h-3 text-[var(--accent-primary)]" />
                    交给 AI 分析索引优化
                  </button>
                </div>
                <pre
                  className="p-3 rounded-[var(--radius-sm)] border font-mono-code text-caption text-[var(--text-primary)] whitespace-pre-wrap selectable overflow-auto"
                  style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--code-border)" }}
                >
                  {explainResult.planText}
                </pre>
              </>
            )}
          </div>
        )}

        {bottomTab === "history" && (
          <div className="flex-1 min-h-0 overflow-auto rw-scroll p-3 space-y-1.5">
            {history.length > 0 && (
              <div className="flex justify-end pb-1">
                <button
                  type="button"
                  onClick={() => {
                    void riffwaveApi.dbClearHistory(connection.id).then(onRefreshSavedAndHistory);
                  }}
                  className="rw-btn rw-btn-ghost py-0.5 px-2 text-caption text-[var(--text-muted)]"
                >
                  <Trash2 className="w-3 h-3" />
                  清空当前连接历史
                </button>
              </div>
            )}
            {history.length === 0 ? (
              <div className="py-10 text-center text-footnote text-[var(--text-muted)] flex flex-col items-center gap-1.5">
                <History className="w-4 h-4" />
                暂无查询历史
              </div>
            ) : (
              history.map((h) => (
                <button
                  key={h.id}
                  type="button"
                  onClick={() => {
                    updateActiveTab({ sql: h.query });
                    setBottomTab("result");
                  }}
                  className="w-full text-left rounded-[var(--radius-sm)] border px-3 py-2 hover:bg-[var(--bg-hover)] cursor-pointer space-y-1"
                  style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                >
                  <div className="flex items-center justify-between gap-2 text-micro font-mono-code tabular-nums">
                    <span style={{ color: h.ok ? "var(--status-ok)" : "var(--status-err)" }}>
                      {h.ok ? "OK" : "ERR"} · {h.durationMs} ms
                      {typeof h.rowCount === "number" ? ` · ${h.rowCount} 行` : ""}
                    </span>
                    <span className="text-[var(--text-muted)]">{h.executedAt}</span>
                  </div>
                  <div className="text-caption font-mono-code text-[var(--text-primary)] truncate">
                    {h.query}
                  </div>
                </button>
              ))
            )}
          </div>
        )}

        {bottomTab === "saved" && (
          <div className="flex-1 min-h-0 overflow-auto rw-scroll p-3 space-y-1.5">
            {savedQueries.length === 0 ? (
              <div className="py-10 text-center text-footnote text-[var(--text-muted)] flex flex-col items-center gap-1.5">
                <Bookmark className="w-4 h-4" />
                暂无已保存查询（按 Ctrl+S 保存当前语句）
              </div>
            ) : (
              savedQueries.map((sq) => (
                <div
                  key={sq.id}
                  className="rounded-[var(--radius-sm)] border px-3 py-2 flex items-start justify-between gap-2 hover:bg-[var(--bg-hover)]"
                  style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                >
                  <button
                    type="button"
                    onClick={() => {
                      updateActiveTab({ sql: sq.query, title: sq.name });
                      setBottomTab("result");
                    }}
                    className="flex-1 min-w-0 text-left cursor-pointer space-y-0.5"
                  >
                    <div className="text-footnote font-medium text-[var(--text-primary)] truncate">
                      {sq.name}
                    </div>
                    <div className="text-caption font-mono-code text-[var(--text-muted)] truncate">
                      {sq.query}
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void riffwaveApi.dbDeleteQuery(sq.id).then(onRefreshSavedAndHistory);
                    }}
                    className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--status-err)] cursor-pointer shrink-0"
                    aria-label={`删除保存查询 ${sq.name}`}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))
            )}
          </div>
        )}

        {/* Cell Preview Strip */}
        {previewCell && bottomTab === "result" && (
          <div
            className="border-t px-3 py-2 flex items-start justify-between gap-3 max-h-[120px] shrink-0"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="text-micro font-mono-code font-semibold text-[var(--accent-cyan)]">
                {previewCell.col}
              </div>
              <pre className="m-0 font-mono-code text-caption text-[var(--text-primary)] whitespace-pre-wrap break-all max-h-[76px] overflow-auto rw-scroll selectable">
                {previewCell.text}
              </pre>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => void copyText("cell", previewCell.text)}
                className="rw-btn py-0.5 px-2 text-caption"
              >
                {copiedId === "cell" ? <Check className="w-3 h-3 text-[var(--status-ok)]" /> : <Copy className="w-3 h-3" />}
                复制
              </button>
              <button type="button" onClick={() => setPreviewCell(null)} className="rw-btn rw-btn-ghost p-1" aria-label="关闭预览">
                <X className="w-3 h-3" />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
