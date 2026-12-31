import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { editor as MonacoEditor } from "monaco-editor";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Bookmark,
  Braces,
  Check,
  Copy,
  Download,
  FileCode2,
  History,
  ListChecks,
  Loader2,
  Maximize2,
  Minimize2,
  PanelRightOpen,
  Play,
  Plus,
  Search,
  Sparkles,
  Table2,
  Trash2,
  Wand2,
  X,
} from "lucide-react";
import { Resizable } from "@/components/ui";
import { useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
import { t } from "@/lib/i18n-core";
import { isImeComposing } from "@/lib/keyboard";
import {
  initMonaco,
  monaco as monacoNs,
  resolveComputedMonoFont,
  syncMonacoTheme,
} from "@/lib/monaco";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  DbConnectionProfileDto,
  DbExplainResultDto,
  DbExportFormat,
  DbQueryResultDto,
  DbSchemaTreeDto,
  DbTableStructureDto,
  QueryHistoryEntryDto,
  SavedQueryDto,
} from "@/types/riffwave";
import { DataGridCellInspector, type InspectedCell } from "./DataGridCellInspector";
import { formatCellPreview, getEngineMeta, isDestructiveSqlClient } from "./engineMeta";
import { ExplainPlanView } from "./ExplainPlanView";
import { SqlFileRunnerModal } from "./SqlFileRunnerModal";
import {
  downloadTextFile,
  extractSqlTableAliases,
  extractStatementAtOffset,
  formatRowAsCsv,
  formatRowAsInsert,
  formatRowAsJson,
  formatSql,
  inferPrimaryTableFromSql,
  splitSqlStatements,
} from "./sqlUtils";

interface QueryTab {
  id: string;
  title: string;
  sql: string;
  database: string;
}

interface BatchStatementResult {
  index: number;
  sql: string;
  result?: DbQueryResultDto;
  error?: string;
}

interface QueryConsoleViewProps {
  connection: DbConnectionProfileDto;
  schemaTree: DbSchemaTreeDto | null;
  tableStructureCache?: Record<string, DbTableStructureDto>;
  savedQueries: SavedQueryDto[];
  history: QueryHistoryEntryDto[];
  initialBottomTab?: "result" | "explain" | "history" | "saved";
  seedQueryNonce?: number;
  seedQueryText?: string;
  seedQueryTitle?: string;
  seedQueryDatabase?: string;
  onStructureLoaded?: (structure: DbTableStructureDto) => void;
  onRefreshSavedAndHistory: () => void;
  onNotify: (kind: "success" | "info" | "warn" | "error", title: string, detail?: string) => void;
}

const EDITOR_HEIGHT_KEY = "rw.db.queryEditorHeight.v1";

function loadEditorHeight(): number {
  try {
    const n = Number(localStorage.getItem(EDITOR_HEIGHT_KEY));
    if (Number.isFinite(n) && n >= 120 && n <= 620) return n;
  } catch {
    // ignore
  }
  return 240;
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
      title: t("查询 1", "Query 1"),
      sql: getEngineMeta(conn.engine).starterQuery,
      database: conn.database || "",
    },
  ];
}

function stripSqlFences(raw: string): string {
  const trimmed = raw.trim();
  const m = trimmed.match(/^```[\w-]*\r?\n([\s\S]*?)\r?\n```$/);
  return m ? m[1].trim() : trimmed;
}

const SQL_SNIPPETS: Array<{ label: string; labelEn?: string; insertText: string }> = [
  { label: "SELECT * LIMIT 100", insertText: "SELECT *\nFROM ${1:table_name}\nLIMIT 100;" },
  { label: "SELECT COUNT(*)", insertText: "SELECT COUNT(*) AS total\nFROM ${1:table_name};" },
  { label: "GROUP BY COUNT", insertText: "SELECT ${1:col}, COUNT(*) AS cnt\nFROM ${2:table_name}\nGROUP BY ${1:col}\nORDER BY cnt DESC\nLIMIT 50;" },
  { label: "LEFT JOIN", insertText: "SELECT a.*, b.*\nFROM ${1:table_a} a\nLEFT JOIN ${2:table_b} b\n  ON a.${3:id} = b.${4:a_id}\nLIMIT 100;" },
  { label: "WITH CTE", insertText: "WITH cte AS (\n  SELECT *\n  FROM ${1:table_name}\n  LIMIT 100\n)\nSELECT * FROM cte;" },
  { label: "ROW_NUMBER 窗口函数", labelEn: "ROW_NUMBER Window Function", insertText: "SELECT *,\n  ROW_NUMBER() OVER (PARTITION BY ${1:group_col} ORDER BY ${2:created_at} DESC) AS rn\nFROM ${3:table_name};" },
];

const TOOLBAR_SNIPPET_TEMPLATES = [
  { label: "基础查询 (SELECT)", labelEn: "Basic SELECT", sql: "SELECT *\nFROM table_name\nWHERE 1 = 1\nLIMIT 100;\n" },
  { label: "分组统计 (GROUP BY)", labelEn: "GROUP BY Aggregation", sql: "SELECT col, COUNT(*) AS cnt\nFROM table_name\nGROUP BY col\nORDER BY cnt DESC\nLIMIT 50;\n" },
  { label: "关联查询 (LEFT JOIN)", labelEn: "LEFT JOIN", sql: "SELECT a.*, b.*\nFROM table_a a\nLEFT JOIN table_b b ON a.id = b.a_id\nLIMIT 100;\n" },
  { label: "公共表表达式 (WITH CTE)", labelEn: "WITH CTE", sql: "WITH summary AS (\n  SELECT col, COUNT(*) AS cnt\n  FROM table_name\n  GROUP BY col\n)\nSELECT * FROM summary\nORDER BY cnt DESC;\n" },
  { label: "窗口函数 (ROW_NUMBER)", labelEn: "ROW_NUMBER Window", sql: "SELECT *,\n  ROW_NUMBER() OVER (PARTITION BY group_col ORDER BY created_at DESC) AS rn\nFROM table_name\nLIMIT 100;\n" },
  { label: "条件更新 (UPDATE)", labelEn: "Conditional UPDATE", sql: "UPDATE table_name\nSET col = 'value'\nWHERE id = 1;\n" },
  { label: "安全删除 (DELETE)", labelEn: "Safe DELETE", sql: "DELETE FROM table_name\nWHERE id = 1;\n" },
];

export function QueryConsoleView({
  connection,
  schemaTree,
  tableStructureCache = {},
  savedQueries,
  history,
  initialBottomTab = "result",
  seedQueryNonce = 0,
  seedQueryText = "",
  seedQueryTitle = "",
  seedQueryDatabase = "",
  onStructureLoaded,
  onRefreshSavedAndHistory,
  onNotify,
}: QueryConsoleViewProps) {
  const { theme, themePreset, preferences, providers, openSettings, handoffToAi, notify } = useWorkbench();
  const { tr } = useI18n();
  const meta = getEngineMeta(connection.engine);
  const monacoLang =
    connection.engine === "mongodb" ? "json" : connection.engine === "redis" ? "plaintext" : "sql";

  const [tabs, setTabs] = useState<QueryTab[]>(() => readTabs(connection));
  const [activeTabId, setActiveTabId] = useState<string>(() => readTabs(connection)[0].id);
  const [renamingTabId, setRenamingTabId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [bottomTab, setBottomTab] = useState<"result" | "explain" | "messages" | "history" | "saved">(initialBottomTab);
  const [showSnippetsMenu, setShowSnippetsMenu] = useState(false);

  const [editorHeight, setEditorHeight] = useState<number>(loadEditorHeight);
  const [splitMode, setSplitMode] = useState<"split" | "editor" | "result">("split");
  const [maxRows, setMaxRows] = useState<number>(500);
  const [resultViewMode, setResultViewMode] = useState<"table" | "json">("table");
  const [running, setRunning] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [explaining, setExplaining] = useState(false);
  const [hasSelection, setHasSelection] = useState(false);
  const [batchResults, setBatchResults] = useState<BatchStatementResult[]>([]);
  const [activeBatchIdx, setActiveBatchIdx] = useState(0);
  const [explainResult, setExplainResult] = useState<DbExplainResultDto | null>(null);
  const [pendingConfirmAction, setPendingConfirmAction] = useState<{ kind: "single" | "all"; statements: string[] } | null>(null);
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [colOrder, setColOrder] = useState<number[]>([]);
  const [colWidths, setColWidths] = useState<Record<number, number>>({});
  const [draggingCol, setDraggingCol] = useState<{ origIdx: number; label: string; x: number; y: number } | null>(null);
  const [dragOverCol, setDragOverCol] = useState<{ idx: number; side: "left" | "right" } | null>(null);
  const resizingRef = useRef<{ colIdx: number; startX: number; startW: number } | null>(null);
  const suppressNextSortClickRef = useRef(false);
  const thMapRef = useRef<Map<number, HTMLTableCellElement>>(new Map());
  const [resultSearch, setResultSearch] = useState("");
  const [historySearch, setHistorySearch] = useState("");
  const [savedSearch, setSavedSearch] = useState("");
  const [inspectedCell, setInspectedCell] = useState<InspectedCell | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    rowIdx: number;
    colIdx: number;
    value: unknown;
  } | null>(null);
  const [saveName, setSaveName] = useState("");
  const [showSaveBar, setShowSaveBar] = useState(false);
  const [showFileRunner, setShowFileRunner] = useState(false);
  const [showExportMenu, setShowExportMenu] = useState(false);

  // Inline AI SQL Generator (Ctrl+I)
  const [aiOpen, setAiOpen] = useState(false);
  const [aiPrompt, setAiPrompt] = useState("");
  const [aiBusy, setAiBusy] = useState(false);
  const [aiProposal, setAiProposal] = useState<string | null>(null);
  const aiInputRef = useRef<HTMLInputElement>(null);

  const editorContainerRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<MonacoEditor.IStandaloneCodeEditor | null>(null);
  const suppressEditorEmitRef = useRef(false);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const snippetsMenuRef = useRef<HTMLDivElement>(null);
  const schemaRef = useRef<DbSchemaTreeDto | null>(schemaTree);
  const structCacheRef = useRef<Record<string, DbTableStructureDto>>(tableStructureCache);
  const prefetchedTablesRef = useRef<Set<string>>(new Set());
  schemaRef.current = schemaTree;
  structCacheRef.current = tableStructureCache;
  const runCurrentRef = useRef<() => void>(() => undefined);
  const runAllRef = useRef<() => void>(() => undefined);

  const readyProvider = useMemo(
    () =>
      providers.find(
        (p) => p.enabled && (p.hasApiKey || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(p.baseUrl))
      ),
    [providers]
  );

  const activeBatch = batchResults[activeBatchIdx] ?? null;
  const result = activeBatch?.result ?? null;
  const queryError = activeBatch?.error ?? null;

  // Reset temporary column order & widths whenever a new result set arrives
  useEffect(() => {
    if (!result) {
      setColOrder([]);
      setColWidths({});
      return;
    }
    setColOrder(result.columns.map((_, i) => i));
    setColWidths({});
  }, [result]);

  const displayedColIndices = useMemo(() => {
    if (!result) return [];
    if (colOrder.length === result.columns.length) return colOrder;
    return result.columns.map((_, i) => i);
  }, [colOrder, result]);

  const hasCustomColumns = useMemo(() => {
    if (Object.keys(colWidths).length > 0) return true;
    return displayedColIndices.some((origIdx, pos) => origIdx !== pos);
  }, [colWidths, displayedColIndices]);

  const resetColumns = useCallback(() => {
    if (!result) return;
    setColOrder(result.columns.map((_, i) => i));
    setColWidths({});
  }, [result]);

  const startResizeColumn = useCallback((origColIdx: number, e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const th = e.currentTarget.closest("th");
    const startW = th ? th.getBoundingClientRect().width : 140;
    resizingRef.current = { colIdx: origColIdx, startX: e.clientX, startW };

    const onMove = (ev: PointerEvent) => {
      const r = resizingRef.current;
      if (!r) return;
      const nextW = Math.min(960, Math.max(64, Math.round(r.startW + (ev.clientX - r.startX))));
      setColWidths((prev) => (prev[r.colIdx] === nextW ? prev : { ...prev, [r.colIdx]: nextW }));
    };
    const onUp = () => {
      resizingRef.current = null;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }, []);

  const reorderColumns = useCallback((fromOrigIdx: number, toOrigIdx: number, side: "left" | "right") => {
    if (fromOrigIdx === toOrigIdx) return;
    setColOrder((prev) => {
      const base = prev.length > 0 ? [...prev] : (result?.columns.map((_, i) => i) ?? []);
      const fromPos = base.indexOf(fromOrigIdx);
      if (fromPos < 0) return base;
      base.splice(fromPos, 1);
      const targetPos = base.indexOf(toOrigIdx);
      if (targetPos < 0) return prev;
      base.splice(side === "right" ? targetPos + 1 : targetPos, 0, fromOrigIdx);
      return base;
    });
  }, [result]);

  // Pointer-based column header drag-reorder (works reliably in Windows WebView2 where HTML5 draggable is intercepted)
  const startDragColumn = useCallback(
    (origColIdx: number, colLabel: string, e: React.PointerEvent<HTMLElement>) => {
      if (e.button !== 0 || resizingRef.current) return;
      const startX = e.clientX;
      const startY = e.clientY;
      let active = false;
      let latestTarget: { idx: number; side: "left" | "right" } | null = null;

      const onMove = (ev: PointerEvent) => {
        if (!active) {
          if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
          active = true;
          suppressNextSortClickRef.current = true;
        }
        setDraggingCol({ origIdx: origColIdx, label: colLabel, x: ev.clientX, y: ev.clientY });

        let hit: { idx: number; side: "left" | "right" } | null = null;
        for (const [idx, el] of thMapRef.current.entries()) {
          if (idx === origColIdx) continue;
          const rect = el.getBoundingClientRect();
          if (ev.clientX >= rect.left && ev.clientX <= rect.right) {
            hit = { idx, side: ev.clientX - rect.left > rect.width / 2 ? "right" : "left" };
            break;
          }
        }
        latestTarget = hit;
        setDragOverCol((prev) =>
          prev?.idx === hit?.idx && prev?.side === hit?.side ? prev : hit
        );
      };

      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        if (active && latestTarget) {
          reorderColumns(origColIdx, latestTarget.idx, latestTarget.side);
        }
        setDraggingCol(null);
        setDragOverCol(null);
        if (active) {
          window.setTimeout(() => {
            suppressNextSortClickRef.current = false;
          }, 0);
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [reorderColumns]
  );

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? tabs[0],
    [tabs, activeTabId]
  );

  useEffect(() => {
    try {
      localStorage.setItem(EDITOR_HEIGHT_KEY, String(Math.round(editorHeight)));
    } catch {
      // ignore
    }
  }, [editorHeight]);

  // Elapsed timer while running query
  useEffect(() => {
    if (!running) {
      setElapsedMs(0);
      return;
    }
    const started = performance.now();
    const id = window.setInterval(() => {
      setElapsedMs(Math.round(performance.now() - started));
    }, 100);
    return () => window.clearInterval(id);
  }, [running]);

  useEffect(() => {
    const nextTabs = readTabs(connection);
    setTabs(nextTabs);
    setActiveTabId(nextTabs[0].id);
    setBatchResults([]);
    setActiveBatchIdx(0);
    setExplainResult(null);
    setPendingConfirmAction(null);
    setSortCol(null);
    setResultSearch("");
    setInspectedCell(null);
    setAiProposal(null);
    prefetchedTablesRef.current.clear();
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
    if (seedQueryNonce > 0) {
      const id = `qtab-${Date.now()}`;
      setTabs((prev) => [
        ...prev,
        {
          id,
          title: seedQueryTitle.trim() || tr(`查询 ${prev.length + 1}`, `Query ${prev.length + 1}`),
          sql: seedQueryText,
          database: seedQueryDatabase || connection.database || "",
        },
      ]);
      setActiveTabId(id);
    }
  }, [seedQueryNonce, seedQueryText, seedQueryTitle, seedQueryDatabase, connection.database, tr]);

  useEffect(() => {
    initMonaco();
    syncMonacoTheme(theme, themePreset);
  }, [theme, themePreset]);

  // Sync editor font options when appearance preferences change
  useEffect(() => {
    editorRef.current?.updateOptions({
      fontFamily: resolveComputedMonoFont(),
      fontSize: preferences.codeFontSize,
      lineHeight: Math.round(preferences.codeFontSize * preferences.codeLineHeight),
      fontLigatures: preferences.codeLigatures,
      tabSize: preferences.tabSize,
      insertSpaces: preferences.insertSpaces,
    });
  }, [
    preferences.codeFont,
    preferences.cjkFont,
    preferences.codeFontSize,
    preferences.codeLineHeight,
    preferences.codeLigatures,
    preferences.tabSize,
    preferences.insertSpaces,
  ]);

  // Lazily prefetch column metadata for tables referenced in active SQL so autocomplete works out of the box
  useEffect(() => {
    if (meta.paradigm !== "sql" || !schemaTree || !onStructureLoaded) return;
    const timer = window.setTimeout(() => {
      const aliasMap = extractSqlTableAliases(activeTab.sql);
      const referenced = new Set(Object.values(aliasMap).map((n) => n.toLowerCase()));
      if (referenced.size === 0) return;

      for (const db of schemaTree.databases) {
        for (const sc of db.schemas) {
          for (const tbl of [...sc.tables, ...sc.views]) {
            if (!referenced.has(tbl.name.toLowerCase())) continue;
            const cacheKey = `${tbl.database ?? ""}:${tbl.schema ?? ""}:${tbl.name}`;
            if (structCacheRef.current[cacheKey] || prefetchedTablesRef.current.has(cacheKey)) {
              continue;
            }
            prefetchedTablesRef.current.add(cacheKey);
            void riffwaveApi
              .dbDescribeTable(connection.id, tbl.name, {
                database: tbl.database ?? connection.database ?? null,
                schema: tbl.schema ?? null,
              })
              .then((st) => onStructureLoaded(st))
              .catch(() => {
                prefetchedTablesRef.current.delete(cacheKey);
              });
          }
        }
      }
    }, 350);
    return () => window.clearTimeout(timer);
  }, [activeTab.sql, connection.database, connection.id, meta.paradigm, onStructureLoaded, schemaTree]);

  useEffect(() => {
    if (!contextMenu && !showExportMenu && !showSnippetsMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setContextMenu(null);
        setShowExportMenu(false);
        setShowSnippetsMenu(false);
      }
    };
    const onDown = (e: PointerEvent) => {
      if (contextMenu) setContextMenu(null);
      if (showExportMenu && exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setShowExportMenu(false);
      }
      if (showSnippetsMenu && snippetsMenuRef.current && !snippetsMenuRef.current.contains(e.target as Node)) {
        setShowSnippetsMenu(false);
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [contextMenu, showExportMenu, showSnippetsMenu]);

  // Register alias-aware & column-aware SQL completion provider
  useEffect(() => {
    if (monacoLang !== "sql") return;
    initMonaco();
    const provider = monacoNs.languages.registerCompletionItemProvider("sql", {
      triggerCharacters: ["."],
      provideCompletionItems(model, position) {
        const word = model.getWordUntilPosition(position);
        const range = {
          startLineNumber: position.lineNumber,
          endLineNumber: position.lineNumber,
          startColumn: word.startColumn,
          endColumn: word.endColumn,
        };
        const linePrefix = model.getValueInRange({
          startLineNumber: position.lineNumber,
          startColumn: 1,
          endLineNumber: position.lineNumber,
          endColumn: word.startColumn,
        });
        const dotMatch = linePrefix.match(/([A-Za-z0-9_]+)\.$/);
        const cache = structCacheRef.current;
        const aliases = extractSqlTableAliases(model.getValue());
        const items: Array<{
          label: string;
          kind: number;
          insertText: string;
          insertTextRules?: number;
          detail?: string;
          sortText?: string;
          range: typeof range;
        }> = [];

        if (dotMatch) {
          const prefixKey = dotMatch[1].toLowerCase();
          const resolvedTable = (aliases[prefixKey] ?? dotMatch[1]).toLowerCase();
          for (const st of Object.values(cache)) {
            if (st.table.toLowerCase() === resolvedTable) {
              for (const col of st.columns) {
                items.push({
                  label: col.name,
                  kind: monacoNs.languages.CompletionItemKind.Field,
                  insertText: col.name,
                  detail: `${st.table}.${col.dataType}${col.isPrimaryKey ? " PK" : ""}`,
                  sortText: `0_${col.name}`,
                  range,
                });
              }
            }
          }
          if (items.length > 0) return { suggestions: items };
        }

        // Useful snippets
        for (const sn of SQL_SNIPPETS) {
          const snLabel = sn.labelEn ? t(sn.label, sn.labelEn) : sn.label;
          items.push({
            label: snLabel,
            kind: monacoNs.languages.CompletionItemKind.Snippet,
            insertText: sn.insertText,
            insertTextRules: monacoNs.languages.CompletionItemInsertTextRule.InsertAsSnippet,
            detail: t("SQL 模板", "SQL Snippet"),
            sortText: `4_${snLabel}`,
            range,
          });
        }

        const keywords = [
          "SELECT", "FROM", "WHERE", "JOIN", "LEFT JOIN", "INNER JOIN", "RIGHT JOIN", "ON",
          "GROUP BY", "ORDER BY", "HAVING", "LIMIT", "OFFSET", "INSERT INTO",
          "VALUES", "UPDATE", "SET", "DELETE FROM", "CREATE TABLE", "ALTER TABLE",
          "EXPLAIN", "DISTINCT", "COUNT(*)", "AS", "AND", "OR", "IN", "LIKE",
          "NOT NULL", "IS NULL", "IS NOT NULL", "RETURNING",
        ];
        for (const kw of keywords) {
          items.push({
            label: kw,
            kind: monacoNs.languages.CompletionItemKind.Keyword,
            insertText: kw,
            sortText: `2_${kw}`,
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
                  sortText: `1_${obj.name}`,
                  range,
                });
              }
            }
          }
        }
        const seenCols = new Set<string>();
        for (const st of Object.values(cache)) {
          for (const col of st.columns) {
            if (seenCols.has(`${st.table}:${col.name}`)) continue;
            seenCols.add(`${st.table}:${col.name}`);
            items.push({
              label: col.name,
              kind: monacoNs.languages.CompletionItemKind.Field,
              insertText: col.name,
              detail: `${st.table} · ${col.dataType}`,
              sortText: `3_${col.name}`,
              range,
            });
          }
        }
        return { suggestions: items };
      },
    });
    return () => provider.dispose();
  }, [monacoLang]);

  const updateActiveTab = useCallback(
    (patch: Partial<QueryTab>) => {
      setTabs((prev) => prev.map((t) => (t.id === activeTab.id ? { ...t, ...patch } : t)));
    },
    [activeTab.id]
  );

  const runStatements = useCallback(
    async (statements: string[], kind: "single" | "all", skipConfirm = false) => {
      const cleaned = statements.map((s) => s.trim()).filter(Boolean);
      if (cleaned.length === 0) {
        onNotify("warn", tr("请先输入查询语句或命令", "Please enter a query or command"));
        return;
      }
      if (
        !skipConfirm &&
        connection.environment === "production" &&
        cleaned.some((s) => isDestructiveSqlClient(s))
      ) {
        setPendingConfirmAction({ kind, statements: cleaned });
        return;
      }
      setPendingConfirmAction(null);
      setRunning(true);
      setSortCol(null);
      setResultSearch("");
      setInspectedCell(null);

      const collected: BatchStatementResult[] = [];
      for (let i = 0; i < cleaned.length; i++) {
        const stmt = cleaned[i];
        try {
          const res = await riffwaveApi.dbExecuteQuery(connection.id, stmt, {
            database: activeTab.database || connection.database || null,
            maxRows,
          });
          collected.push({ index: i + 1, sql: stmt, result: res });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          collected.push({ index: i + 1, sql: stmt, error: msg });
        }
      }
      setBatchResults(collected);
      setActiveBatchIdx(0);
      setBottomTab("result");
      onRefreshSavedAndHistory();
      setRunning(false);
    },
    [activeTab.database, connection.database, connection.environment, connection.id, maxRows, onNotify, onRefreshSavedAndHistory, tr]
  );

  const resolveCurrentStatement = useCallback((): string => {
    const ed = editorRef.current;
    const model = ed?.getModel();
    if (ed && model) {
      const sel = ed.getSelection();
      if (sel && !sel.isEmpty()) {
        const selected = model.getValueInRange(sel).trim();
        if (selected) return selected;
      }
      if (meta.paradigm === "sql") {
        const pos = ed.getPosition();
        if (pos) {
          const offset = model.getOffsetAt(pos);
          const span = extractStatementAtOffset(model.getValue(), offset);
          if (span) return span.text;
        }
      }
    }
    return activeTab.sql.trim();
  }, [activeTab.sql, meta.paradigm]);

  runCurrentRef.current = () => {
    const stmt = resolveCurrentStatement();
    void runStatements([stmt], "single");
  };

  runAllRef.current = () => {
    if (meta.paradigm !== "sql") {
      void runStatements([activeTab.sql], "all");
      return;
    }
    const spans = splitSqlStatements(activeTab.sql);
    void runStatements(spans.length > 0 ? spans.map((s) => s.text) : [activeTab.sql], "all");
  };

  const openAiBar = useCallback(() => {
    setAiOpen(true);
    setAiProposal(null);
    requestAnimationFrame(() => aiInputRef.current?.focus());
  }, []);

  const updateActiveTabRef = useRef(updateActiveTab);
  updateActiveTabRef.current = updateActiveTab;
  const activeTabTitleRef = useRef(activeTab.title);
  activeTabTitleRef.current = activeTab.title;
  const openAiBarRef = useRef(openAiBar);
  openAiBarRef.current = openAiBar;

  // Mount standalone Monaco Editor directly (avoids @monaco-editor/react CDN loader race / eternal "Loading...")
  useEffect(() => {
    if (splitMode === "result") {
      editorRef.current?.dispose();
      editorRef.current = null;
      return;
    }
    const container = editorContainerRef.current;
    if (!container) return;

    const m = initMonaco();
    const themeName = syncMonacoTheme(theme, themePreset);
    const editor = m.editor.create(container, {
      value: activeTab.sql,
      language: monacoLang,
      theme: themeName,
      minimap: { enabled: false },
      scrollbar: {
        vertical: "visible",
        horizontal: "auto",
        verticalScrollbarSize: 10,
        horizontalScrollbarSize: 10,
        verticalSliderSize: 8,
        horizontalSliderSize: 8,
        useShadows: false,
      },
      fontSize: preferences.codeFontSize,
      fontFamily: resolveComputedMonoFont(),
      lineHeight: Math.round(preferences.codeFontSize * preferences.codeLineHeight),
      fontLigatures: preferences.codeLigatures,
      padding: { top: 10, bottom: 10 },
      scrollBeyondLastLine: false,
      wordWrap: "on",
      automaticLayout: false,
      tabSize: preferences.tabSize,
      insertSpaces: preferences.insertSpaces,
    });
    editorRef.current = editor;

    const contentSub = editor.onDidChangeModelContent(() => {
      if (suppressEditorEmitRef.current) return;
      updateActiveTabRef.current({ sql: editor.getValue() });
    });
    const selSub = editor.onDidChangeCursorSelection(() => {
      const sel = editor.getSelection();
      setHasSelection(Boolean(sel && !sel.isEmpty()));
    });

    editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.Enter, () => {
      runCurrentRef.current();
    });
    editor.addCommand(
      m.KeyMod.CtrlCmd | m.KeyMod.Shift | m.KeyCode.Enter,
      () => {
        runAllRef.current();
      }
    );
    editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyS, () => {
      setSaveName(activeTabTitleRef.current);
      setShowSaveBar(true);
    });
    editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyI, () => {
      openAiBarRef.current();
    });

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        editor.layout();
      });
      ro.observe(container);
    }
    requestAnimationFrame(() => editor.layout());

    return () => {
      ro?.disconnect();
      contentSub.dispose();
      selSub.dispose();
      editor.dispose();
      if (editorRef.current === editor) editorRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [splitMode]);

  // Sync Monaco language when switching connection engines
  useEffect(() => {
    const model = editorRef.current?.getModel();
    if (model && model.getLanguageId() !== monacoLang) {
      monacoNs.editor.setModelLanguage(model, monacoLang);
    }
  }, [monacoLang]);

  // Sync external SQL changes (tab switch, format, AI insert, snippet insert, load from history)
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    if (editor.getValue() !== activeTab.sql) {
      suppressEditorEmitRef.current = true;
      try {
        editor.setValue(activeTab.sql);
      } finally {
        suppressEditorEmitRef.current = false;
      }
    }
  }, [activeTab.id, activeTab.sql]);

  // Re-layout when editor height changes
  useEffect(() => {
    editorRef.current?.layout();
  }, [editorHeight]);

  const handleGenerateAiSql = async () => {
    const instruction = aiPrompt.trim();
    if (!instruction || aiBusy) return;
    if (!readyProvider) {
      notify("warn", tr("尚未配置可用模型", "No model provider configured"), tr("请先在「设置 → 模型与路由」配置 API Key。", "Configure an API key in Settings -> Models & Routing first."), {
        action: { label: tr("打开设置", "Open Settings"), run: () => openSettings("models") },
      });
      return;
    }
    const schemaSummaryLines: string[] = [];
    if (schemaTree) {
      for (const db of schemaTree.databases.slice(0, 3)) {
        for (const sc of db.schemas) {
          for (const tbl of sc.tables.slice(0, 40)) {
            const cacheKey = `${tbl.database ?? ""}:${tbl.schema ?? ""}:${tbl.name}`;
            const st = tableStructureCache[cacheKey];
            if (st) {
              const cols = st.columns.map((c) => `${c.name}:${c.dataType}${c.isPrimaryKey ? " PK" : ""}`).join(", ");
              schemaSummaryLines.push(`- ${sc.name}.${tbl.name}(${cols})`);
            } else {
              schemaSummaryLines.push(`- ${sc.name}.${tbl.name}`);
            }
          }
        }
      }
    }
    setAiBusy(true);
    try {
      const res = await riffwaveApi.sendAiPrompt({
        workspacePath: "",
        sessionId: `db-sql-${crypto.randomUUID()}`,
        engineId: "direct_chat",
        providerId: readyProvider.id,
        model: readyProvider.defaultModel,
        useWorktree: false,
        permissionMode: "read_only",
        maxSteps: 1,
        systemPrompt: `You are an expert ${meta.name} database query generator. Return ONLY the executable ${meta.paradigm === "sql" ? "SQL query" : "command/JSON"} with NO markdown code fences and NO explanation.`,
        prompt: `Database Engine: ${meta.name}\nDatabase: ${activeTab.database || connection.database || "default"}\nTables:\n${schemaSummaryLines.join("\n") || "(none loaded)"}\n\nRequest: ${instruction}`,
      });
      const sql = stripSqlFences(res.reply);
      if (!sql) {
        onNotify("warn", tr("AI 未返回有效语句", "AI did not return a valid statement"));
        return;
      }
      setAiProposal(sql);
    } catch (err) {
      onNotify("error", tr("AI 生成 SQL 失败", "AI SQL generation failed"), err instanceof Error ? err.message : String(err));
    } finally {
      setAiBusy(false);
    }
  };

  const handleExplain = async () => {
    const stmt = resolveCurrentStatement();
    if (!stmt) return;
    setExplaining(true);
    try {
      const res = await riffwaveApi.dbExplainQuery(
        connection.id,
        stmt,
        activeTab.database || connection.database || null
      );
      setExplainResult(res);
      setBottomTab("explain");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setBatchResults([{ index: 1, sql: stmt, error: msg }]);
      setActiveBatchIdx(0);
    } finally {
      setExplaining(false);
    }
  };

  const handleFormat = () => {
    if (connection.engine === "mongodb") {
      try {
        updateActiveTab({ sql: JSON.stringify(JSON.parse(activeTab.sql), null, 2) });
      } catch {
        onNotify("warn", tr("JSON 语法无效，无法格式化", "Invalid JSON syntax, cannot format"));
      }
      return;
    }
    if (meta.paradigm !== "sql") return;
    updateActiveTab({ sql: formatSql(activeTab.sql) });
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
      onNotify("success", tr("已保存查询片段", "Query saved"), label);
    } catch (err) {
      onNotify("error", tr("保存查询失败", "Failed to save query"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleExport = async (format: DbExportFormat, mode: "copy" | "download") => {
    if (!result) return;
    setShowExportMenu(false);
    try {
      const inferredTable = activeBatch?.sql ? inferPrimaryTableFromSql(activeBatch.sql) : null;
      const text = await riffwaveApi.dbExportResult(result, format, connection.engine, inferredTable);
      if (mode === "copy") {
        await navigator.clipboard.writeText(text);
        onNotify("success", tr(`已导出为 ${format.toUpperCase()} 并复制到剪贴板`, `Exported as ${format.toUpperCase()} and copied`));
      } else {
        const ext = format === "sql_insert" ? "sql" : format === "markdown" ? "md" : format;
        downloadTextFile(`${inferredTable || "query-result"}.${ext}`, text);
        onNotify("success", tr(`已下载 ${inferredTable || "query-result"}.${ext}`, `Downloaded ${inferredTable || "query-result"}.${ext}`));
      }
    } catch (err) {
      onNotify("error", tr("导出失败", "Export failed"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleSendToAi = async (overrideSql?: string, overrideErr?: string) => {
    const diag = await riffwaveApi.dbErrorToDiagnostic({
      connectionName: connection.name,
      engine: connection.engine,
      database: activeTab.database || connection.database || null,
      query: overrideSql ?? activeTab.sql,
      errorMessage: overrideErr ?? (queryError || tr("请协助审查并优化此查询语句。", "Please review and optimize this query.")),
      schemaHint: explainResult?.planText || undefined,
    });
    handoffToAi(diag);
  };

  const sortedAndFilteredRows = useMemo(() => {
    if (!result) return [];
    const q = resultSearch.trim().toLowerCase();
    const list = result.rows
      .map((row, origIdx) => ({ row, origIdx }))
      .filter(({ row }) => {
        if (!q) return true;
        return row.some((cell) => formatCellPreview(cell).toLowerCase().includes(q));
      });
    if (sortCol === null) return list;
    const factor = sortDir === "asc" ? 1 : -1;
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
    return [...list].sort((a, b) => {
      const va = a.row[sortCol];
      const vb = b.row[sortCol];
      if (va === vb) return 0;
      if (va === null || va === undefined) return 1;
      if (vb === null || vb === undefined) return -1;
      if (typeof va === "number" && typeof vb === "number") return factor * (va - vb);
      return factor * collator.compare(formatCellPreview(va), formatCellPreview(vb));
    });
  }, [result, resultSearch, sortCol, sortDir]);

  const jsonResultText = useMemo(() => {
    if (!result) return "";
    return JSON.stringify(
      sortedAndFilteredRows.map(({ row }) =>
        Object.fromEntries(result.columns.map((c, i) => [c.name, row[i] ?? null]))
      ),
      null,
      2
    );
  }, [result, sortedAndFilteredRows]);

  const filteredHistory = useMemo(() => {
    const q = historySearch.trim().toLowerCase();
    if (!q) return history;
    return history.filter((h) => h.query.toLowerCase().includes(q) || (h.errorMessage ?? "").toLowerCase().includes(q));
  }, [history, historySearch]);

  const filteredSaved = useMemo(() => {
    const q = savedSearch.trim().toLowerCase();
    if (!q) return savedQueries;
    return savedQueries.filter((sq) => sq.name.toLowerCase().includes(q) || sq.query.toLowerCase().includes(q));
  }, [savedQueries, savedSearch]);

  const handleSortHeader = (colIdx: number) => {
    if (sortCol === colIdx) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSortCol(colIdx);
      setSortDir("asc");
    }
  };

  const openInspector = (rowIdx: number, colIdx: number) => {
    if (!result) return;
    const col = result.columns[colIdx];
    setInspectedCell({
      rowIdx,
      column: col?.name || String(colIdx),
      dataType: col?.dataType || "",
      value: result.rows[rowIdx]?.[colIdx] ?? null,
    });
  };

  const openInNewTab = (sql: string, title: string) => {
    const id = `qtab-${Date.now()}`;
    setTabs((prev) => [...prev, { id, title, sql, database: activeTab.database }]);
    setActiveTabId(id);
    setBottomTab("result");
  };

  const inferredTableName = activeBatch?.sql ? inferPrimaryTableFromSql(activeBatch.sql) || "table_name" : "table_name";

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* Query Tabs Strip (double-click to rename) */}
      <div
        className="h-[36px] px-2 border-b flex items-center gap-1 overflow-x-auto rw-scroll-x shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        {tabs.map((tab) => {
          const active = tab.id === activeTab.id;
          const renaming = renamingTabId === tab.id;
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
              {renaming ? (
                <input
                  autoFocus
                  type="text"
                  value={renameDraft}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !isImeComposing(e)) {
                      const next = renameDraft.trim();
                      if (next) setTabs((prev) => prev.map((t) => (t.id === tab.id ? { ...t, title: next } : t)));
                      setRenamingTabId(null);
                    } else if (e.key === "Escape") {
                      setRenamingTabId(null);
                    }
                  }}
                  onBlur={() => {
                    const next = renameDraft.trim();
                    if (next) setTabs((prev) => prev.map((t) => (t.id === tab.id ? { ...t, title: next } : t)));
                    setRenamingTabId(null);
                  }}
                  className="rw-input py-0 px-1 text-caption w-[110px]"
                />
              ) : (
                <button
                  type="button"
                  onClick={() => setActiveTabId(tab.id)}
                  onDoubleClick={() => {
                    setRenamingTabId(tab.id);
                    setRenameDraft(tab.title);
                  }}
                  title={tr("双击重命名标签", "Double-click to rename tab")}
                  className="cursor-pointer whitespace-nowrap"
                  style={{ fontWeight: active ? 600 : 500 }}
                >
                  {tab.title}
                </button>
              )}
              {tabs.length > 1 && (
                <button
                  type="button"
                  onClick={() => {
                    const next = tabs.filter((t) => t.id !== tab.id);
                    setTabs(next);
                    if (activeTabId === tab.id) setActiveTabId(next[0].id);
                  }}
                  className="p-0.5 rounded hover:bg-[var(--bg-hover)] cursor-pointer"
                  aria-label={tr(`关闭 ${tab.title}`, `Close ${tab.title}`)}
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          );
        })}
        <button
          type="button"
          onClick={() => openInNewTab("", tr(`查询 ${tabs.length + 1}`, `Query ${tabs.length + 1}`))}
          className="rw-btn rw-btn-ghost p-1 shrink-0"
          aria-label={tr("新建查询标签", "New Query Tab")}
        >
          <Plus className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Action Toolbar */}
      <div
        className="px-3 py-2 border-b flex items-center justify-between gap-2 flex-wrap shrink-0"
        style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            disabled={running}
            onClick={() => runCurrentRef.current()}
            className="rw-btn rw-btn-primary py-1 px-3 text-footnote"
          >
            {running ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
            {running
              ? tr(`执行中 ${(elapsedMs / 1000).toFixed(1)}s`, `Running ${(elapsedMs / 1000).toFixed(1)}s`)
              : `${hasSelection ? tr("运行选中", "Run Selection") : tr("运行语句", "Run")} (Ctrl+Enter)`}
          </button>

          {meta.paradigm === "sql" && (
            <>
              <button
                type="button"
                disabled={running}
                onClick={() => runAllRef.current()}
                className="rw-btn py-1 px-2.5 text-footnote"
                title={tr("按分号拆分并依次执行全部语句 (Ctrl+Shift+Enter)", "Split by semicolon and run all statements (Ctrl+Shift+Enter)")}
              >
                <ListChecks className="w-3.5 h-3.5" />
                {tr("全部", "Run All")}
              </button>
              <button type="button" disabled={explaining} onClick={() => void handleExplain()} className="rw-btn py-1 px-2.5 text-footnote">
                {explaining && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                EXPLAIN
              </button>
              <button type="button" onClick={() => setShowFileRunner(true)} className="rw-btn py-1 px-2.5 text-footnote">
                <FileCode2 className="w-3.5 h-3.5" />
                {tr("脚本", "Script")}
              </button>
            </>
          )}

          <button type="button" onClick={handleFormat} className="rw-btn py-1 px-2.5 text-footnote">
            <Wand2 className="w-3.5 h-3.5" />
            {tr("格式化", "Format")}
          </button>

          {meta.paradigm === "sql" && (
            <div className="relative" ref={snippetsMenuRef}>
              <button
                type="button"
                onClick={() => setShowSnippetsMenu((v) => !v)}
                className="rw-btn py-1 px-2.5 text-footnote"
                title={tr("插入常用 SQL 代码片段", "Insert common SQL snippet")}
              >
                {tr("片段", "Snippets")}
              </button>
              {showSnippetsMenu && (
                <div
                  className="absolute left-0 top-8 w-[220px] rounded-[var(--radius-md)] border p-1 z-30 space-y-0.5 text-caption"
                  style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)", boxShadow: "var(--shadow-popover)" }}
                >
                  {TOOLBAR_SNIPPET_TEMPLATES.map((tpl) => (
                    <button
                      key={tpl.label}
                      type="button"
                      onClick={() => {
                        updateActiveTab({ sql: activeTab.sql.trim() ? `${activeTab.sql.trimEnd()}\n\n${tpl.sql}` : tpl.sql });
                        setShowSnippetsMenu(false);
                      }}
                      className="w-full text-left px-2.5 py-1.5 rounded hover:bg-[var(--bg-hover)] cursor-pointer"
                    >
                      {tr(tpl.label, tpl.labelEn)}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            onClick={() => {
              setSaveName(activeTab.title);
              setShowSaveBar((v) => !v);
            }}
            className="rw-btn py-1 px-2.5 text-footnote"
          >
            <Bookmark className="w-3.5 h-3.5" />
            {tr("保存", "Save")}
          </button>

          <select
            value={maxRows}
            onChange={(e) => setMaxRows(Number(e.target.value))}
            className="rw-input py-1 px-1.5 text-caption font-mono-code"
            title={tr("最大返回行数上限", "Max rows limit")}
          >
            {[100, 500, 1000, 2000, 5000].map((n) => (
              <option key={n} value={n}>
                {tr(`≤${n} 行`, `≤${n} rows`)}
              </option>
            ))}
          </select>

          {schemaTree && schemaTree.databases.length > 0 && (
            <select
              value={activeTab.database || connection.database || ""}
              onChange={(e) => updateActiveTab({ database: e.target.value })}
              className="rw-input py-1 px-2 text-caption font-mono-code"
              aria-label={tr("选择目标数据库", "Select target database")}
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
          <button
            type="button"
            onClick={openAiBar}
            className="rw-btn py-1 px-2.5 text-footnote text-[var(--accent-primary)]"
            title={tr("用自然语言生成 SQL (Ctrl+I)", "Generate SQL from natural language (Ctrl+I)")}
          >
            <Sparkles className="w-3.5 h-3.5" />
            {tr("AI 写 SQL", "AI SQL")}
          </button>
          {result && (
            <div className="relative" ref={exportMenuRef}>
              <button type="button" onClick={() => setShowExportMenu((v) => !v)} className="rw-btn py-1 px-2.5 text-caption">
                <Download className="w-3 h-3" />
                {tr("导出", "Export")}
              </button>
              {showExportMenu && (
                <div
                  className="absolute right-0 top-8 w-[184px] rounded-[var(--radius-md)] border p-1.5 z-30 space-y-0.5 text-caption"
                  style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)", boxShadow: "var(--shadow-popover)" }}
                >
                  {(["csv", "json", "sql_insert", "markdown"] as DbExportFormat[])
                    .filter((f) => meta.paradigm === "sql" || f !== "sql_insert")
                    .map((fmt) => {
                      const label = fmt === "sql_insert" ? "SQL INSERT" : fmt.toUpperCase();
                      return (
                        <div key={fmt} className="flex items-center justify-between gap-1 px-2 py-1 rounded hover:bg-[var(--bg-hover)]">
                          <span className="font-mono-code text-micro">{label}</span>
                          <div className="flex items-center gap-1">
                            <button type="button" onClick={() => void handleExport(fmt, "copy")} className="px-1.5 py-0.5 rounded text-micro hover:bg-[var(--bg-active)] cursor-pointer">
                              {tr("复制", "Copy")}
                            </button>
                            <button type="button" onClick={() => void handleExport(fmt, "download")} className="px-1.5 py-0.5 rounded text-micro text-[var(--accent-primary)] hover:bg-[var(--bg-active)] cursor-pointer">
                              {tr("下载", "Save")}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                </div>
              )}
            </div>
          )}
          <button type="button" onClick={() => void handleSendToAi()} className="rw-btn py-1 px-2.5 text-footnote">
            {tr("交给 AI", "Ask AI")}
          </button>
        </div>
      </div>

      {/* Inline AI SQL Generator Bar */}
      {aiOpen && (
        <div
          className="px-3.5 py-2 border-b space-y-2 shrink-0"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--accent-primary)" }}
        >
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
            <input
              ref={aiInputRef}
              type="text"
              value={aiPrompt}
              disabled={aiBusy}
              onChange={(e) => setAiPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setAiOpen(false);
                  setAiProposal(null);
                } else if (e.key === "Enter" && !isImeComposing(e)) {
                  e.preventDefault();
                  void handleGenerateAiSql();
                }
              }}
              placeholder={tr("描述想查询的内容，如「统计近 7 天每天新增订单数与金额」…", "Describe what you want to query, e.g. daily orders & revenue for last 7 days…")}
              className="rw-input flex-1 py-1 px-2.5 text-footnote"
            />
            <button
              type="button"
              disabled={aiBusy || !aiPrompt.trim()}
              onClick={() => void handleGenerateAiSql()}
              className="rw-btn rw-btn-primary py-1 px-3 text-caption shrink-0"
            >
              {aiBusy ? <Loader2 className="w-3 h-3 animate-spin" /> : tr("生成", "Generate")}
            </button>
            <button
              type="button"
              onClick={() => {
                setAiOpen(false);
                setAiProposal(null);
              }}
              className="p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              aria-label={tr("关闭 AI 写 SQL", "Close AI SQL bar")}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          {aiProposal && (
            <div className="space-y-2">
              <pre
                className="m-0 p-2.5 rounded-[var(--radius-xs)] border font-mono-code text-caption max-h-[140px] overflow-auto selectable"
                style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--code-border)", color: "var(--code-text)" }}
              >
                {aiProposal}
              </pre>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    updateActiveTab({ sql: activeTab.sql.trim() ? `${activeTab.sql.trimEnd()}\n\n${aiProposal}\n` : `${aiProposal}\n` });
                    setAiProposal(null);
                    setAiOpen(false);
                  }}
                  className="rw-btn py-1 px-2.5 text-caption"
                >
                  {tr("插入编辑器", "Insert")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    updateActiveTab({ sql: `${aiProposal}\n` });
                    setAiProposal(null);
                    setAiOpen(false);
                    void runStatements([aiProposal], "single");
                  }}
                  className="rw-btn rw-btn-primary py-1 px-2.5 text-caption"
                >
                  <Play className="w-3 h-3" />
                  {tr("替换并运行", "Replace & Run")}
                </button>
                <button type="button" onClick={() => setAiProposal(null)} className="rw-btn py-1 px-2 text-caption">
                  {tr("丢弃", "Discard")}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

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
            placeholder={tr("查询名称...", "Query name...")}
            className="rw-input flex-1 max-w-[300px] py-1 text-footnote"
          />
          <button type="button" onClick={() => void handleSaveQuery()} className="rw-btn rw-btn-primary py-1 px-2.5 text-footnote">
            {tr("确认保存", "Save")}
          </button>
          <button type="button" onClick={() => setShowSaveBar(false)} className="rw-btn py-1 px-2 text-footnote">
            {tr("取消", "Cancel")}
          </button>
        </div>
      )}

      {/* Destructive Production Confirmation Bar */}
      {pendingConfirmAction && (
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
            <span>{tr("检测到高危破坏性语句（目标为生产环境 PROD），确认继续执行吗？", "Destructive statement detected on PRODUCTION. Continue execution?")}</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void runStatements(pendingConfirmAction.statements, pendingConfirmAction.kind, true)}
              className="rw-btn rw-btn-danger py-1 px-2.5 text-footnote"
            >
              {tr("确认执行", "Execute Anyway")}
            </button>
            <button type="button" onClick={() => setPendingConfirmAction(null)} className="rw-btn py-1 px-2.5 text-footnote">
              {tr("取消", "Cancel")}
            </button>
          </div>
        </div>
      )}

      {/* Resizable Monaco Editor Pane */}
      {splitMode !== "result" && (
        <div
          ref={editorContainerRef}
          className={splitMode === "editor" ? "flex-1 min-h-[160px] w-full overflow-hidden" : "shrink-0 w-full overflow-hidden"}
          style={splitMode === "split" ? { height: `${editorHeight}px` } : undefined}
        />
      )}

      {splitMode === "split" && (
        <Resizable
          orientation="horizontal"
          value={editorHeight}
          min={120}
          max={620}
          defaultValue={240}
          onChange={setEditorHeight}
          ariaLabel={tr("调整 SQL 编辑器与结果区高度", "Resize SQL editor and results pane")}
        />
      )}

      {/* Bottom Results / Explain / History / Saved Tabs */}
      {splitMode !== "editor" && (
        <>
          <div
            className="px-3 h-[34px] border-b flex items-center justify-between gap-2 shrink-0 overflow-x-auto rw-scroll-x"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div className="flex items-center gap-1" role="tablist" aria-label={tr("查询输出切换", "Query Output Tabs")}>
              {(
                [
                  ["result", tr("结果网格", "Results")],
                  ["messages", tr(`消息${batchResults.length ? ` (${batchResults.length})` : ""}`, `Messages${batchResults.length ? ` (${batchResults.length})` : ""}`)],
                  ["explain", tr("执行计划", "Explain")],
                  ["history", tr(`历史 (${history.length})`, `History (${history.length})`)],
                  ["saved", tr(`已保存 (${savedQueries.length})`, `Saved (${savedQueries.length})`)],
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
                    className="px-2.5 py-1 text-caption rounded-[var(--radius-xs)] cursor-pointer transition-colors whitespace-nowrap"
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

            <div className="flex items-center gap-2 shrink-0">
              {result && bottomTab === "result" && (
                <>
                  <div
                    className="inline-flex items-center gap-0.5 p-0.5 rounded-[var(--radius-xs)] border"
                    style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
                  >
                    <button
                      type="button"
                      onClick={() => setResultViewMode("table")}
                      className="px-1.5 py-0.5 rounded-[var(--radius-xs)] text-micro inline-flex items-center gap-0.5 cursor-pointer"
                      style={{
                        backgroundColor: resultViewMode === "table" ? "var(--bg-selected)" : "transparent",
                        color: resultViewMode === "table" ? "var(--text-primary)" : "var(--text-muted)",
                      }}
                    >
                      <Table2 className="w-2.5 h-2.5" />
                      {tr("表格", "Table")}
                    </button>
                    <button
                      type="button"
                      onClick={() => setResultViewMode("json")}
                      className="px-1.5 py-0.5 rounded-[var(--radius-xs)] text-micro inline-flex items-center gap-0.5 cursor-pointer"
                      style={{
                        backgroundColor: resultViewMode === "json" ? "var(--bg-selected)" : "transparent",
                        color: resultViewMode === "json" ? "var(--text-primary)" : "var(--text-muted)",
                      }}
                    >
                      <Braces className="w-2.5 h-2.5" />
                      JSON
                    </button>
                  </div>
                  <div className="relative">
                    <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={resultSearch}
                      onChange={(e) => setResultSearch(e.target.value)}
                      placeholder={tr("筛选结果...", "Filter results...")}
                      className="rw-input py-0.5 pl-6 pr-2 text-micro w-[124px]"
                    />
                  </div>
                  <span className="text-caption font-mono-code tabular-nums text-[var(--text-muted)] whitespace-nowrap">
                    {tr(
                      `${sortedAndFilteredRows.length}/${result.rows.length} 行${result.truncated ? "（已截断）" : ""} · ${result.durationMs} ms`,
                      `${sortedAndFilteredRows.length}/${result.rows.length} rows${result.truncated ? " (truncated)" : ""} · ${result.durationMs} ms`
                    )}
                  </span>
                  {resultViewMode === "table" && hasCustomColumns && (
                    <button
                      type="button"
                      onClick={resetColumns}
                      className="rw-btn py-0.5 px-1.5 text-micro"
                      title={tr("恢复原始列顺序与默认列宽", "Reset column order and widths")}
                    >
                      {tr("重置列", "Reset Cols")}
                    </button>
                  )}
                </>
              )}
              <button
                type="button"
                onClick={() => setSplitMode((m) => (m === "result" ? "split" : "result"))}
                className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                title={splitMode === "result" ? tr("恢复分栏", "Restore split view") : tr("最大化结果区", "Maximize results")}
              >
                {splitMode === "result" ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
              </button>
            </div>
          </div>

          {/* Multi-Statement Result Tabs Strip */}
          {bottomTab === "result" && batchResults.length > 1 && (
            <div
              className="px-3 py-1 border-b flex items-center gap-1 overflow-x-auto rw-scroll-x shrink-0"
              style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
            >
              {batchResults.map((br, idx) => {
                const active = idx === activeBatchIdx;
                const summary = br.error
                  ? "ERR"
                  : br.result && br.result.columns.length > 0
                    ? tr(`${br.result.rows.length} 行`, `${br.result.rows.length} rows`)
                    : "OK";
                return (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => {
                      setActiveBatchIdx(idx);
                      setSortCol(null);
                      setInspectedCell(null);
                    }}
                    className="px-2 py-0.5 rounded-[var(--radius-xs)] border text-micro font-mono-code tabular-nums cursor-pointer shrink-0"
                    style={{
                      backgroundColor: active ? "var(--bg-selected)" : "transparent",
                      borderColor: active ? "var(--border-default)" : "transparent",
                      color: br.error ? "var(--status-err)" : active ? "var(--text-primary)" : "var(--text-muted)",
                    }}
                    title={br.sql}
                  >
                    #{br.index} · {summary}
                  </button>
                );
              })}
            </div>
          )}

          {/* Bottom Content */}
          <div className="flex-1 min-h-0 overflow-hidden flex flex-col">
            {queryError && bottomTab === "result" && (
              <div
                className="px-4 py-2.5 border-b flex items-start justify-between gap-3 text-footnote shrink-0"
                style={{
                  backgroundColor: "var(--status-err-soft)",
                  borderColor: "var(--status-err)",
                  color: "var(--status-err)",
                }}
              >
                <div className="font-mono-code text-caption break-words selectable min-w-0">{queryError}</div>
                <button type="button" onClick={() => void handleSendToAi(activeBatch?.sql, queryError)} className="rw-btn py-1 px-2 text-caption shrink-0">
                  <Sparkles className="w-3 h-3" />
                  {tr("AI 诊断", "AI Diagnose")}
                </button>
              </div>
            )}

            {bottomTab === "messages" && (
              <div className="flex-1 min-h-0 overflow-auto rw-scroll p-3 space-y-1.5 font-mono-code text-caption">
                {batchResults.length === 0 ? (
                  <div className="py-10 text-center font-sans text-footnote text-[var(--text-muted)]">{tr("暂无执行消息", "No execution messages")}</div>
                ) : (
                  batchResults.map((br) => (
                    <div
                      key={br.index}
                      className="rounded-[var(--radius-sm)] border px-3 py-2 flex items-start justify-between gap-3"
                      style={{
                        backgroundColor: br.error ? "var(--status-err-soft)" : "var(--bg-elevated)",
                        borderColor: br.error ? "var(--status-err)" : "var(--border-subtle)",
                      }}
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-2">
                          <span className="font-semibold" style={{ color: br.error ? "var(--status-err)" : "var(--status-ok)" }}>
                            #{br.index} {br.error ? "FAILED" : "OK"}
                          </span>
                          {br.result && (
                            <span className="text-[var(--text-muted)] tabular-nums">
                              {br.result.columns.length > 0
                                ? tr(`${br.result.rows.length} 行`, `${br.result.rows.length} rows`)
                                : tr(`${br.result.affectedRows ?? 0} 行受影响`, `${br.result.affectedRows ?? 0} rows affected`)} · {br.result.durationMs} ms
                            </span>
                          )}
                        </div>
                        <div className="text-micro text-[var(--text-secondary)] truncate max-w-[680px]">{br.sql}</div>
                        {br.error && <div className="text-micro text-[var(--status-err)] break-words">{br.error}</div>}
                      </div>
                      <button
                        type="button"
                        onClick={() => { setActiveBatchIdx(br.index - 1); setBottomTab("result"); }}
                        className="rw-btn py-0.5 px-2 text-micro shrink-0 font-sans"
                      >
                        {tr("查看", "View")}
                      </button>
                    </div>
                  ))
                )}
              </div>
            )}

            {bottomTab === "result" && (
              <div className="flex-1 flex min-h-0 overflow-hidden">
                <div className="flex-1 min-w-0 min-h-0 overflow-auto rw-scroll" style={{ overscrollBehavior: "contain" }}>
                  {!result ? (
                    <div className="py-12 text-center text-footnote text-[var(--text-muted)]">
                      {tr(
                        "按下 Ctrl+Enter 执行当前语句，Ctrl+Shift+Enter 执行全部，Ctrl+I 使用 AI 写 SQL",
                        "Press Ctrl+Enter to run current statement, Ctrl+Shift+Enter to run all, Ctrl+I for AI SQL"
                      )}
                    </div>
                  ) : result.columns.length === 0 ? (
                    <div className="py-10 text-center text-footnote text-[var(--text-secondary)]">
                      {result.message || tr("执行成功，无返回列。", "Executed successfully with no returned columns.")}
                    </div>
                  ) : resultViewMode === "json" ? (
                    <div className="p-3 space-y-2">
                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={() => {
                            void navigator.clipboard.writeText(jsonResultText);
                            setCopiedKey("json");
                            window.setTimeout(() => setCopiedKey(null), 1300);
                          }}
                          className="rw-btn py-0.5 px-2 text-micro"
                        >
                          {copiedKey === "json" ? <Check className="w-3 h-3 text-[var(--status-ok)]" /> : <Copy className="w-3 h-3" />}
                          {tr("复制 JSON", "Copy JSON")}
                        </button>
                      </div>
                      <pre
                        className="m-0 p-3 rounded-[var(--radius-sm)] border font-mono-code text-caption selectable overflow-auto"
                        style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--code-border)", color: "var(--code-text)" }}
                      >
                        {jsonResultText}
                      </pre>
                    </div>
                  ) : (
                    <div role="region" aria-label={tr("查询结果表格", "Query Results Table")} tabIndex={0}>
                      <table className="w-full border-collapse text-left min-w-max">
                        <caption className="sr-only">{tr("查询结果数据", "Query Results Data")}</caption>
                        <thead>
                          <tr
                            className="border-b text-caption text-[var(--text-muted)] sticky top-0 z-10"
                            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                          >
                            <th scope="col" className="py-1.5 px-2.5 font-medium text-right w-10">#</th>
                            {displayedColIndices.map((origColIdx) => {
                              const col = result.columns[origColIdx];
                              if (!col) return null;
                              const isSorted = sortCol === origColIdx;
                              const customW = colWidths[origColIdx];
                              const isDragOver = dragOverCol?.idx === origColIdx;
                              return (
                                <th
                                  key={`${col.name}-${origColIdx}`}
                                  ref={(el) => {
                                    if (el) thMapRef.current.set(origColIdx, el);
                                    else thMapRef.current.delete(origColIdx);
                                  }}
                                  scope="col"
                                  aria-sort={isSorted ? (sortDir === "asc" ? "ascending" : "descending") : undefined}
                                  className="relative p-0 font-medium border-l select-none"
                                  style={{
                                    borderColor: "var(--border-subtle)",
                                    width: customW ? `${customW}px` : undefined,
                                    minWidth: customW ? `${customW}px` : undefined,
                                    maxWidth: customW ? `${customW}px` : undefined,
                                    opacity: draggingCol?.origIdx === origColIdx ? 0.45 : 1,
                                    boxShadow: isDragOver
                                      ? dragOverCol.side === "left"
                                        ? "inset 2px 0 0 0 var(--accent-primary)"
                                        : "inset -2px 0 0 0 var(--accent-primary)"
                                      : undefined,
                                  }}
                                >
                                  <button
                                    type="button"
                                    aria-description="Sortable"
                                    onPointerDown={(e) => startDragColumn(origColIdx, col.name, e)}
                                    onClick={() => {
                                      if (suppressNextSortClickRef.current) return;
                                      handleSortHeader(origColIdx);
                                    }}
                                    title={tr("点击排序 · 按住拖动表头可临时调换列顺序 · 拖动右边框可调整列宽", "Click to sort · Drag header to reorder · Drag right edge to resize")}
                                    className="w-full px-2.5 pr-3.5 py-1.5 flex items-center justify-between gap-2 text-left cursor-grab active:cursor-grabbing hover:bg-[var(--bg-hover)] overflow-hidden"
                                  >
                                    <span className="font-mono-code text-[var(--text-primary)] truncate">{col.name}</span>
                                    <span className="flex items-center gap-1 text-micro text-[var(--text-muted)] shrink-0">
                                      <span>{col.dataType}</span>
                                      {isSorted && (sortDir === "asc" ? <ArrowUp className="w-3 h-3" /> : <ArrowDown className="w-3 h-3" />)}
                                    </span>
                                  </button>
                                  <div
                                    role="separator"
                                    aria-orientation="vertical"
                                    onPointerDown={(e) => startResizeColumn(origColIdx, e)}
                                    onDoubleClick={(e) => {
                                      e.stopPropagation();
                                      setColWidths((prev) => {
                                        if (!(origColIdx in prev)) return prev;
                                        const next = { ...prev };
                                        delete next[origColIdx];
                                        return next;
                                      });
                                    }}
                                    title={tr("拖动调整列宽（双击重置）", "Drag to resize column (double-click to reset)")}
                                    className="absolute top-0 right-0 bottom-0 w-[6px] cursor-col-resize hover:bg-[var(--accent-primary)]/40 active:bg-[var(--accent-primary)] z-10"
                                  />
                                </th>
                              );
                            })}
                          </tr>
                        </thead>
                        <tbody>
                          {sortedAndFilteredRows.map(({ row, origIdx }, dispIdx) => (
                            <tr
                              key={origIdx}
                              className="border-b last:border-b-0 hover:bg-[var(--bg-hover)] text-caption"
                              style={{
                                borderColor: "var(--border-subtle)",
                                backgroundColor: dispIdx % 2 === 1 ? "var(--bg-panel)" : undefined,
                              }}
                            >
                              <td className="py-1 px-2.5 font-mono-code tabular-nums text-[var(--text-muted)] text-right">
                                {origIdx + 1}
                              </td>
                              {displayedColIndices.map((origColIdx) => {
                                const cell = row[origColIdx];
                                const isNull = cell === null || cell === undefined;
                                const preview = formatCellPreview(cell);
                                const isInspected = inspectedCell?.rowIdx === origIdx && inspectedCell?.column === result.columns[origColIdx]?.name;
                                const customW = colWidths[origColIdx];
                                return (
                                  <td
                                    key={origColIdx}
                                    onClick={() => openInspector(origIdx, origColIdx)}
                                    onContextMenu={(e) => {
                                      e.preventDefault();
                                      setContextMenu({
                                        x: Math.max(8, Math.min(e.clientX, window.innerWidth - 216)),
                                        y: Math.max(8, Math.min(e.clientY, window.innerHeight - 200)),
                                        rowIdx: origIdx,
                                        colIdx: origColIdx,
                                        value: cell,
                                      });
                                    }}
                                    className={`py-1 px-2.5 font-mono-code tabular-nums border-l truncate cursor-pointer selectable ${customW ? "" : "max-w-[280px]"}`}
                                    style={{
                                      borderColor: "var(--border-subtle)",
                                      backgroundColor: isInspected ? "var(--bg-selected)" : undefined,
                                      color: isNull ? "var(--text-muted)" : "var(--text-primary)",
                                      width: customW ? `${customW}px` : undefined,
                                      minWidth: customW ? `${customW}px` : undefined,
                                      maxWidth: customW ? `${customW}px` : undefined,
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

                {inspectedCell && (
                  <DataGridCellInspector
                    cell={inspectedCell}
                    engine={connection.engine}
                    onClose={() => setInspectedCell(null)}
                  />
                )}
              </div>
            )}

            {bottomTab === "explain" && (
              <ExplainPlanView
                engine={connection.engine}
                explain={explainResult}
                onSendToAi={() => void handleSendToAi()}
              />
            )}

            {bottomTab === "history" && (
              <div className="flex-1 min-h-0 overflow-auto rw-scroll p-3 space-y-2">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="relative flex-1 max-w-[300px]">
                    <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={historySearch}
                      onChange={(e) => setHistorySearch(e.target.value)}
                      placeholder={tr("搜索历史 SQL 或报错...", "Search history SQL or errors...")}
                      className="rw-input w-full py-1 pl-6 pr-2 text-caption"
                    />
                  </div>
                  {history.length > 0 && (
                    <button
                      type="button"
                      onClick={() => void riffwaveApi.dbClearHistory(connection.id).then(onRefreshSavedAndHistory)}
                      className="rw-btn rw-btn-ghost py-0.5 px-2 text-caption text-[var(--text-muted)]"
                    >
                      <Trash2 className="w-3 h-3" />
                      {tr("清空当前连接历史", "Clear Connection History")}
                    </button>
                  )}
                </div>
                {filteredHistory.length === 0 ? (
                  <div className="py-10 text-center text-footnote text-[var(--text-muted)] flex flex-col items-center gap-1.5">
                    <History className="w-4 h-4" />
                    {historySearch ? tr("无匹配历史记录", "No matching history") : tr("暂无查询历史", "No query history")}
                  </div>
                ) : (
                  filteredHistory.map((h) => (
                    <div
                      key={h.id}
                      className="rounded-[var(--radius-sm)] border px-3 py-2 flex items-start justify-between gap-2 hover:bg-[var(--bg-hover)]"
                      style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                    >
                      <button
                        type="button"
                        onClick={() => openInNewTab(h.query, tr(`历史 ${h.executedAt.slice(11, 16)}`, `History ${h.executedAt.slice(11, 16)}`))}
                        className="flex-1 min-w-0 text-left cursor-pointer space-y-1"
                        title={tr("在新标签页打开（不覆盖当前编辑）", "Open in new tab")}
                      >
                        <div className="flex items-center justify-between gap-2 text-micro font-mono-code tabular-nums">
                          <span style={{ color: h.ok ? "var(--status-ok)" : "var(--status-err)" }}>
                            {h.ok ? "OK" : "ERR"} · {h.durationMs} ms
                            {typeof h.rowCount === "number" ? tr(` · ${h.rowCount} 行`, ` · ${h.rowCount} rows`) : ""}
                          </span>
                          <span className="text-[var(--text-muted)]">{h.executedAt}</span>
                        </div>
                        <div className="text-caption font-mono-code text-[var(--text-primary)] truncate">
                          {h.query}
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          updateActiveTab({ sql: h.query });
                          setBottomTab("result");
                        }}
                        className="rw-btn py-0.5 px-2 text-micro shrink-0"
                        title={tr("替换当前编辑器内容", "Replace active editor")}
                      >
                        {tr("载入", "Load")}
                      </button>
                    </div>
                  ))
                )}
              </div>
            )}

            {bottomTab === "saved" && (
              <div className="flex-1 min-h-0 overflow-auto rw-scroll p-3 space-y-2">
                <div className="relative max-w-[300px]">
                  <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={savedSearch}
                    onChange={(e) => setSavedSearch(e.target.value)}
                    placeholder={tr("搜索已保存查询名称或 SQL...", "Search saved query name or SQL...")}
                    className="rw-input w-full py-1 pl-6 pr-2 text-caption"
                  />
                </div>
                {filteredSaved.length === 0 ? (
                  <div className="py-10 text-center text-footnote text-[var(--text-muted)] flex flex-col items-center gap-1.5">
                    <Bookmark className="w-4 h-4" />
                    {savedSearch ? tr("无匹配保存查询", "No matching saved queries") : tr("暂无已保存查询（按 Ctrl+S 保存当前语句）", "No saved queries yet (Ctrl+S to save)")}
                  </div>
                ) : (
                  filteredSaved.map((sq) => (
                    <div
                      key={sq.id}
                      className="rounded-[var(--radius-sm)] border px-3 py-2 flex items-start justify-between gap-2 hover:bg-[var(--bg-hover)]"
                      style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                    >
                      <button
                        type="button"
                        onClick={() => openInNewTab(sq.query, sq.name)}
                        className="flex-1 min-w-0 text-left cursor-pointer space-y-0.5"
                        title={tr("在新标签页打开（不覆盖当前编辑）", "Open in new tab")}
                      >
                        <div className="text-footnote font-medium text-[var(--text-primary)] truncate">
                          {sq.name}
                        </div>
                        <div className="text-caption font-mono-code text-[var(--text-muted)] truncate">
                          {sq.query}
                        </div>
                      </button>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => {
                            updateActiveTab({ sql: sq.query, title: sq.name });
                            setBottomTab("result");
                          }}
                          className="rw-btn py-0.5 px-2 text-micro"
                        >
                          {tr("载入", "Load")}
                        </button>
                        <button
                          type="button"
                          onClick={() => void riffwaveApi.dbDeleteQuery(sq.id).then(onRefreshSavedAndHistory)}
                          className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--status-err)] cursor-pointer"
                          aria-label={tr(`删除保存查询 ${sq.name}`, `Delete saved query ${sq.name}`)}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </>
      )}

      {/* Cell Right-Click Context Menu (portaled to document.body for exact viewport coordinates) */}
      {contextMenu &&
        result &&
        typeof document !== "undefined" &&
        createPortal(
        <div
          className="fixed w-[208px] rounded-[var(--radius-md)] border p-1.5 z-[120] space-y-0.5 text-caption"
          style={{
            left: `${contextMenu.x}px`,
            top: `${contextMenu.y}px`,
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-default)",
            boxShadow: "var(--shadow-popover)",
          }}
          onPointerDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          <button
            type="button"
            onClick={() => {
              openInspector(contextMenu.rowIdx, contextMenu.colIdx);
              setContextMenu(null);
            }}
            className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer flex items-center gap-2"
          >
            <PanelRightOpen className="w-3 h-3 text-[var(--accent-primary)]" />
            {tr("查看单元格详情", "Inspect Cell")}
          </button>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(formatCellPreview(contextMenu.value));
              setContextMenu(null);
            }}
            className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            {tr("复制单元格值", "Copy Cell Value")}
          </button>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(formatRowAsJson(result.columns, result.rows[contextMenu.rowIdx]));
              setContextMenu(null);
            }}
            className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            {tr("复制整行 (JSON)", "Copy Row (JSON)")}
          </button>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(formatRowAsCsv(result.rows[contextMenu.rowIdx]));
              setContextMenu(null);
            }}
            className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            {tr("复制整行 (CSV)", "Copy Row (CSV)")}
          </button>
          {meta.paradigm === "sql" && (
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard.writeText(
                  formatRowAsInsert(connection.engine, activeTab.database || null, inferredTableName, result.columns, result.rows[contextMenu.rowIdx])
                );
                setContextMenu(null);
              }}
              className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              {tr(`复制 INSERT (${inferredTableName})`, `Copy INSERT (${inferredTableName})`)}
            </button>
          )}
        </div>,
        document.body
      )}

      {/* Floating Dragging Column Ghost Pill */}
      {draggingCol &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className="fixed z-[130] pointer-events-none px-2.5 py-1 rounded-[var(--radius-sm)] border font-mono-code text-caption font-semibold"
            style={{
              left: `${draggingCol.x + 12}px`,
              top: `${draggingCol.y + 12}px`,
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--accent-primary)",
              color: "var(--text-primary)",
              boxShadow: "var(--shadow-popover)",
            }}
          >
            {draggingCol.label}
          </div>,
          document.body
        )}

      {/* .sql Script Runner Modal */}
      <SqlFileRunnerModal
        open={showFileRunner}
        connection={connection}
        database={activeTab.database || connection.database || ""}
        onClose={() => setShowFileRunner(false)}
        onLoadIntoEditor={(sql, title) => openInNewTab(sql, title || tr("脚本片段", "Script Snippet"))}
        onSendErrorToAi={(sql, errMsg) => void handleSendToAi(sql, errMsg)}
        onFinished={onRefreshSavedAndHistory}
      />
    </div>
  );
}
