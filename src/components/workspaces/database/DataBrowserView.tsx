import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  Check,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Columns3,
  Copy,
  Download,
  Eye,
  Filter,
  KeyRound,
  Link2,
  Loader2,
  PanelRightOpen,
  Plus,
  RefreshCw,
  Save,
  Search,
  Table2,
  Trash2,
  Upload,
  Wrench,
  X,
} from "lucide-react";
import { isImeComposing } from "@/lib/keyboard";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  DbConnectionProfileDto,
  DbExportFormat,
  DbObjectSummaryDto,
  DbQueryResultDto,
  DbSchemaTreeDto,
  DbTableStructureDto,
} from "@/types/riffwave";
import type { OpenObjectTab } from "../DatabaseWorkspace";
import { objectKeyOf } from "./ConnectionsSidebar";
import { DataGridCellInspector, type InspectedCell, type RowFormColumnMeta } from "./DataGridCellInspector";
import { formatCellPreview } from "./engineMeta";
import { MongoBrowserView } from "./MongoBrowserView";
import { RedisBrowserView } from "./RedisBrowserView";
import { SqlPreviewModal } from "./SqlPreviewModal";
import {
  buildAddColumnSql,
  buildCreateIndexSql,
  buildDeletePreviewSql,
  buildDropColumnSql,
  buildDropIndexSql,
  buildDropTableSql,
  buildFilterCondition,
  buildRenameTableSql,
  buildTruncateTableSql,
  buildUpdatePreviewSql,
  buildWhereFromRules,
  downloadTextFile,
  FILTER_OPERATORS,
  formatCompactCount,
  formatRowAsCsv,
  formatRowAsInsert,
  formatRowAsJson,
  type FilterOperator,
  type VisualFilterRule,
} from "./sqlUtils";
import { TableImportModal } from "./TableImportModal";

interface DataBrowserViewProps {
  connection: DbConnectionProfileDto;
  isVisible?: boolean;
  schemaTree: DbSchemaTreeDto | null;
  selectedObject: DbObjectSummaryDto | null;
  openTabs?: OpenObjectTab[];
  dirtyObjectKeys?: Set<string>;
  onSelectObject: (
    obj: DbObjectSummaryDto,
    mode?: "data" | "structure",
    opts?: { initialFilter?: string; switchToBrowser?: boolean }
  ) => void;
  onCloseTab?: (key: string) => void;
  onCloseOtherTabs?: (keepKey: string) => void;
  onDirtyChange?: (key: string, dirty: boolean) => void;
  onSchemaChanged?: () => void;
  onOpenCreateTable?: () => void;
  onNotify: (kind: "success" | "info" | "warn" | "error", title: string, detail?: string) => void;
  initialSubMode?: "data" | "structure";
  openImportNonce?: number;
  onStructureLoaded?: (structure: DbTableStructureDto) => void;
  onOpenDesignTable?: (obj: DbObjectSummaryDto) => void;
  onOpenQueryWithSql?: (sql: string, title?: string) => void;
  hideInternalTabs?: boolean;
}

export function DataBrowserView(props: DataBrowserViewProps) {
  if (props.connection.engine === "redis") {
    return <RedisBrowserView connection={props.connection} onNotify={props.onNotify} />;
  }
  if (props.connection.engine === "mongodb") {
    return (
      <MongoBrowserView
        connection={props.connection}
        selectedObject={props.selectedObject}
        onNotify={props.onNotify}
      />
    );
  }
  return <SqlTableBrowserView {...props} />;
}

/* ==================== SQL Table Data & Structure Browser ==================== */

interface ContextMenuState {
  x: number;
  y: number;
  rowIdx: number;
  colIdx: number;
  colName: string;
  value: unknown;
}

interface PerTabViewState {
  subMode: "data" | "structure";
  pageSize: number;
  offset: number;
  orderBy: string | null;
  orderDir: "asc" | "desc";
  filterDraft: string;
  activeFilter: string;
  hiddenCols: Record<string, boolean>;
  colWidths: Record<string, number>;
}

const COMMON_TYPES = [
  "INTEGER",
  "BIGINT",
  "TEXT",
  "VARCHAR(255)",
  "BOOLEAN",
  "NUMERIC(12,2)",
  "TIMESTAMP",
  "TIMESTAMPTZ",
  "DATE",
  "JSON",
  "JSONB",
  "UUID",
];

function rawCellToEditString(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

function valuesEqual(original: unknown, edited: string | null): boolean {
  if (original === null || original === undefined) return edited === null;
  if (edited === null) return false;
  return rawCellToEditString(original) === edited;
}

function SqlTableBrowserView({
  connection,
  isVisible = true,
  schemaTree,
  selectedObject,
  openTabs = [],
  dirtyObjectKeys,
  onSelectObject,
  onCloseTab,
  onCloseOtherTabs,
  onDirtyChange,
  onSchemaChanged,
  onOpenCreateTable,
  onNotify,
  initialSubMode = "data",
  openImportNonce = 0,
  onStructureLoaded,
  onOpenDesignTable,
  onOpenQueryWithSql,
  hideInternalTabs = false,
}: DataBrowserViewProps) {
  const [subMode, setSubMode] = useState<"data" | "structure">(initialSubMode);
  const [pageSize, setPageSize] = useState(100);
  const [offset, setOffset] = useState(0);
  const [pageInput, setPageInput] = useState("1");
  const [orderBy, setOrderBy] = useState<string | null>(null);
  const [orderDir, setOrderDir] = useState<"asc" | "desc">("asc");
  const [filterDraft, setFilterDraft] = useState("");
  const [activeFilter, setActiveFilter] = useState("");
  const [showFilterBuilder, setShowFilterBuilder] = useState(false);
  const [filterCombinator, setFilterCombinator] = useState<"AND" | "OR">("AND");
  const [filterRules, setFilterRules] = useState<VisualFilterRule[]>([]);

  const [localSearch, setLocalSearch] = useState("");
  const [hiddenCols, setHiddenCols] = useState<Record<string, boolean>>({});
  const [colWidths, setColWidths] = useState<Record<string, number>>({});
  const [showColsPopover, setShowColsPopover] = useState(false);
  const [showExportMenu, setShowExportMenu] = useState(false);
  const [zebra, setZebra] = useState(true);
  const [autoRefreshSec, setAutoRefreshSec] = useState(0);
  const [showLiveSql, setShowLiveSql] = useState(false);

  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<DbQueryResultDto | null>(null);
  const [structure, setStructure] = useState<DbTableStructureDto | null>(null);
  const [activeCell, setActiveCell] = useState<{ rowIdx: number; colIdx: number } | null>(null);
  const [selectedRows, setSelectedRows] = useState<Set<number>>(() => new Set());
  const lastClickedRowRef = useRef<number | null>(null);

  const [editingCell, setEditingCell] = useState<{
    rowIdx: number;
    colIdx: number;
    value: string;
    isNull: boolean;
  } | null>(null);
  const [pendingEdits, setPendingEdits] = useState<
    Record<string, { rowIdx: number; col: string; value: string | null }>
  >({});
  const editHistoryRef = useRef<string[]>([]);
  const [savingEdits, setSavingEdits] = useState(false);
  const [showSqlPreview, setShowSqlPreview] = useState(false);
  const [batchDeletePreview, setBatchDeletePreview] = useState<number[] | null>(null);
  const [showImport, setShowImport] = useState(false);
  const [confirmDeleteRowIdx, setConfirmDeleteRowIdx] = useState<number | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [addingRow, setAddingRow] = useState(false);
  const [newRowDraft, setNewRowDraft] = useState<Record<string, string>>({});
  const [inspectedCell, setInspectedCell] = useState<InspectedCell | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);

  // Structure Editor State
  const [showAddCol, setShowAddCol] = useState(false);
  const [colDraft, setColDraft] = useState({ name: "", dataType: "VARCHAR(255)", nullable: true, defaultValue: "" });
  const [showAddIdx, setShowAddIdx] = useState(false);
  const [idxDraft, setIdxDraft] = useState<{ name: string; columns: string[]; unique: boolean }>({ name: "", columns: [], unique: false });
  const [renameDraft, setRenameDraft] = useState("");
  const [dropConfirmText, setDropConfirmText] = useState("");
  const [pendingDdl, setPendingDdl] = useState<{ label: string; sql: string; kind?: "ddl" | "drop" | "rename" } | null>(null);
  const [runningDdl, setRunningDdl] = useState(false);

  const colsPopoverRef = useRef<HTMLDivElement>(null);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const gridWrapperRef = useRef<HTMLDivElement>(null);
  const tabStateRef = useRef<Map<string, PerTabViewState>>(new Map());
  const prevObjKeyRef = useRef<string>("");
  const appliedFilterNonceRef = useRef<number>(0);
  const loadSeqRef = useRef<number>(0);

  const currentObjKey = selectedObject ? objectKeyOf(selectedObject) : "";
  const activeTabMeta = useMemo(
    () => openTabs.find((t) => t.key === currentObjKey) ?? null,
    [currentObjKey, openTabs]
  );

  // Save/restore per-tab view state when switching table tabs
  useEffect(() => {
    const prevKey = prevObjKeyRef.current;
    if (prevKey && prevKey !== currentObjKey) {
      tabStateRef.current.set(prevKey, {
        subMode,
        pageSize,
        offset,
        orderBy,
        orderDir,
        filterDraft,
        activeFilter,
        hiddenCols,
        colWidths,
      });
    }
    if (currentObjKey && prevKey !== currentObjKey) {
      const saved = tabStateRef.current.get(currentObjKey);
      if (saved) {
        setSubMode(initialSubMode !== "data" ? initialSubMode : saved.subMode);
        setPageSize(saved.pageSize);
        setOffset(saved.offset);
        setOrderBy(saved.orderBy);
        setOrderDir(saved.orderDir);
        setFilterDraft(saved.filterDraft);
        setActiveFilter(saved.activeFilter);
        setHiddenCols(saved.hiddenCols);
        setColWidths(saved.colWidths);
      } else {
        setSubMode(initialSubMode);
        setPageSize(100);
        setOffset(0);
        setOrderBy(null);
        setOrderDir("asc");
        setFilterDraft("");
        setActiveFilter("");
        setHiddenCols({});
        setColWidths({});
      }
      setFilterRules([]);
      setLocalSearch("");
      setSelectedRows(new Set());
      setActiveCell(null);
      setInspectedCell(null);
      setPendingDdl(null);
      setAddingRow(false);
      setRenameDraft(selectedObject?.name ?? "");
      setDropConfirmText("");
    }
    prevObjKeyRef.current = currentObjKey;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentObjKey]);

  // Apply external initialFilter (e.g. from Foreign Key click)
  useEffect(() => {
    if (
      activeTabMeta?.initialFilter !== undefined &&
      activeTabMeta.filterNonce &&
      activeTabMeta.filterNonce !== appliedFilterNonceRef.current
    ) {
      appliedFilterNonceRef.current = activeTabMeta.filterNonce;
      setFilterDraft(activeTabMeta.initialFilter);
      setActiveFilter(activeTabMeta.initialFilter);
      setOffset(0);
      setSubMode("data");
    }
  }, [activeTabMeta?.filterNonce, activeTabMeta?.initialFilter]);

  useEffect(() => {
    setSubMode(initialSubMode);
  }, [initialSubMode]);

  useEffect(() => {
    if (openImportNonce > 0 && selectedObject && !connection.readOnly) {
      setShowImport(true);
    }
  }, [connection.readOnly, openImportNonce, selectedObject]);

  useEffect(() => {
    if (currentObjKey && onDirtyChange) {
      onDirtyChange(currentObjKey, Object.keys(pendingEdits).length > 0);
    }
  }, [currentObjKey, onDirtyChange, pendingEdits]);

  useEffect(() => {
    setPageInput(String(Math.floor(offset / pageSize) + 1));
  }, [offset, pageSize]);

  // Dismiss menus on Escape / outside pointerdown
  useEffect(() => {
    if (!contextMenu && !showColsPopover && !showExportMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setContextMenu(null);
        setShowColsPopover(false);
        setShowExportMenu(false);
      }
    };
    const onDown = (e: PointerEvent) => {
      if (contextMenu) setContextMenu(null);
      if (showColsPopover && colsPopoverRef.current && !colsPopoverRef.current.contains(e.target as Node)) {
        setShowColsPopover(false);
      }
      if (showExportMenu && exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setShowExportMenu(false);
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [contextMenu, showColsPopover, showExportMenu]);

  // Auto-select first table if none picked yet
  useEffect(() => {
    if (selectedObject || !schemaTree) return;
    for (const db of schemaTree.databases) {
      for (const sc of db.schemas) {
        if (sc.tables.length > 0) {
          onSelectObject(sc.tables[0], "data");
          return;
        }
      }
    }
  }, [schemaTree, selectedObject, onSelectObject]);

  const loadTable = useCallback(async () => {
    if (!selectedObject) return;
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const [rowsRes, structRes] = await Promise.all([
        riffwaveApi.dbFetchTableData(connection.id, {
          database: selectedObject.database ?? connection.database ?? null,
          schema: selectedObject.schema ?? null,
          table: selectedObject.name,
          limit: pageSize,
          offset,
          orderBy,
          orderDir,
          filterWhere: activeFilter || null,
        }),
        riffwaveApi
          .dbDescribeTable(connection.id, selectedObject.name, {
            database: selectedObject.database ?? connection.database ?? null,
            schema: selectedObject.schema ?? null,
          })
          .catch(() => null),
      ]);
      if (seq !== loadSeqRef.current) return;
      setData(rowsRes);
      if (structRes) {
        setStructure(structRes);
        onStructureLoaded?.(structRes);
      }
      setPendingEdits({});
      editHistoryRef.current = [];
      setEditingCell(null);
      setSelectedRows(new Set());
      setConfirmDeleteRowIdx(null);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      onNotify("error", "加载表数据失败", err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [activeFilter, connection.database, connection.id, offset, onNotify, onStructureLoaded, orderBy, orderDir, pageSize, selectedObject]);

  useEffect(() => {
    void loadTable();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [loadTable]);

  // Auto-refresh interval
  useEffect(() => {
    if (!isVisible || autoRefreshSec <= 0 || subMode !== "data" || !selectedObject) return;
    const id = window.setInterval(() => {
      if (!document.hidden && Object.keys(pendingEdits).length === 0 && !editingCell) {
        void loadTable();
      }
    }, autoRefreshSec * 1000);
    return () => window.clearInterval(id);
  }, [autoRefreshSec, editingCell, isVisible, loadTable, pendingEdits, selectedObject, subMode]);

  const pkCols = useMemo(
    () => structure?.columns.filter((c) => c.isPrimaryKey).map((c) => c.name) ?? [],
    [structure]
  );

  const fkMap = useMemo(() => {
    const map = new Map<string, { table: string; column: string }>();
    for (const fk of structure?.foreignKeys ?? []) {
      fk.columns.forEach((col, i) => {
        map.set(col, {
          table: fk.referencedTable,
          column: fk.referencedColumns[i] || fk.referencedColumns[0] || "id",
        });
      });
    }
    return map;
  }, [structure]);

  const colCommentMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of structure?.columns ?? []) {
      const text = c.comment?.trim();
      if (text) {
        map.set(c.name, text);
        map.set(c.name.toLowerCase(), text);
      }
    }
    return map;
  }, [structure]);

  const displayColumns = useMemo(() => {
    if (data && data.columns.length > 0) return data.columns;
    if (structure && structure.columns.length > 0) {
      return structure.columns.map((c) => ({ name: c.name, dataType: c.dataType }));
    }
    return [];
  }, [data, structure]);

  const visibleColIndices = useMemo(
    () =>
      displayColumns
        .map((c, idx) => ({ name: c.name, idx }))
        .filter((c) => !hiddenCols[c.name])
        .map((c) => c.idx),
    [displayColumns, hiddenCols]
  );

  const filteredRowEntries = useMemo(() => {
    if (!data) return [];
    const q = localSearch.trim().toLowerCase();
    return data.rows
      .map((row, origIdx) => ({ row, origIdx }))
      .filter(({ row }) => {
        if (!q) return true;
        return row.some((cell) => formatCellPreview(cell).toLowerCase().includes(q));
      });
  }, [data, localSearch]);

  const rowPkObject = useCallback(
    (rowIdx: number): Record<string, unknown> | null => {
      if (!data || pkCols.length === 0) return null;
      const row = data.rows[rowIdx];
      if (!row) return null;
      const pk: Record<string, unknown> = {};
      for (const colName of pkCols) {
        const idx = data.columns.findIndex((c) => c.name === colName);
        if (idx === -1) return null;
        pk[colName] = row[idx];
      }
      return pk;
    },
    [data, pkCols]
  );

  const stageCellEdit = useCallback(
    (rowIdx: number, colName: string, nextVal: string | null) => {
      if (!data) return;
      const colIdx = data.columns.findIndex((c) => c.name === colName);
      const original = colIdx >= 0 ? data.rows[rowIdx]?.[colIdx] : undefined;
      const key = `${rowIdx}:${colName}`;

      setPendingEdits((prev) => {
        if (valuesEqual(original, nextVal)) {
          if (!(key in prev)) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        }
        editHistoryRef.current.push(key);
        return { ...prev, [key]: { rowIdx, col: colName, value: nextVal } };
      });
      setInspectedCell((cur) =>
        cur && cur.rowIdx === rowIdx && cur.column === colName
          ? { ...cur, stagedValue: valuesEqual(original, nextVal) ? undefined : nextVal }
          : cur
      );
    },
    [data]
  );

  const revertCellEdit = useCallback((rowIdx: number, colName: string) => {
    const key = `${rowIdx}:${colName}`;
    setPendingEdits((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setInspectedCell((cur) =>
      cur && cur.rowIdx === rowIdx && cur.column === colName
        ? { ...cur, stagedValue: undefined }
        : cur
    );
  }, []);

  const undoLastEdit = useCallback(() => {
    const lastKey = editHistoryRef.current.pop();
    if (!lastKey) return;
    setPendingEdits((prev) => {
      if (!(lastKey in prev)) return prev;
      const next = { ...prev };
      delete next[lastKey];
      return next;
    });
  }, []);

  const previewUpdateStatements = useMemo(() => {
    if (!selectedObject || !data || Object.keys(pendingEdits).length === 0) return [];
    const editsByRow = new Map<number, Record<string, unknown>>();
    for (const item of Object.values(pendingEdits)) {
      const map = editsByRow.get(item.rowIdx) ?? {};
      map[item.col] = item.value;
      editsByRow.set(item.rowIdx, map);
    }
    const list: string[] = [];
    for (const [rIdx, changes] of editsByRow.entries()) {
      const pk = rowPkObject(rIdx);
      if (pk) {
        list.push(
          buildUpdatePreviewSql(
            connection.engine,
            selectedObject.schema ?? null,
            selectedObject.name,
            pk,
            changes
          )
        );
      }
    }
    return list;
  }, [connection.engine, data, pendingEdits, rowPkObject, selectedObject]);

  const batchDeleteStatements = useMemo(() => {
    if (!batchDeletePreview || !selectedObject) return [];
    return batchDeletePreview
      .map((rIdx) => {
        const pk = rowPkObject(rIdx);
        return pk
          ? buildDeletePreviewSql(connection.engine, selectedObject.schema, selectedObject.name, pk)
          : null;
      })
      .filter((s): s is string => s !== null);
  }, [batchDeletePreview, connection.engine, rowPkObject, selectedObject]);

  const handleSaveEdits = async () => {
    if (!selectedObject || !data) return;
    const editsByRow = new Map<number, Record<string, unknown>>();
    for (const item of Object.values(pendingEdits)) {
      const map = editsByRow.get(item.rowIdx) ?? {};
      map[item.col] = item.value;
      editsByRow.set(item.rowIdx, map);
    }
    setSavingEdits(true);
    try {
      for (const [rIdx, changes] of editsByRow.entries()) {
        const pk = rowPkObject(rIdx);
        if (!pk) throw new Error("当前表无主键，无法执行安全行级更新，请改用 SQL 控制台。");
        await riffwaveApi.dbMutateRow(
          connection.id,
          selectedObject.name,
          { op: "update", primary_key: pk, changes },
          { database: selectedObject.database ?? null, schema: selectedObject.schema ?? null }
        );
      }
      setShowSqlPreview(false);
      onNotify("success", `已保存 ${editsByRow.size} 行修改`);
      await loadTable();
    } catch (err) {
      onNotify("error", "保存修改失败", err instanceof Error ? err.message : String(err));
    } finally {
      setSavingEdits(false);
    }
  };

  const handleDeleteRow = async (rowIdx: number) => {
    if (!selectedObject) return;
    const pk = rowPkObject(rowIdx);
    if (!pk) {
      onNotify("warn", "当前表无主键，请改用 SQL 控制台删除");
      return;
    }
    try {
      await riffwaveApi.dbMutateRow(
        connection.id,
        selectedObject.name,
        { op: "delete", primary_key: pk },
        { database: selectedObject.database ?? null, schema: selectedObject.schema ?? null }
      );
      onNotify("info", "已删除 1 行记录");
      await loadTable();
    } catch (err) {
      onNotify("error", "删除行失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleConfirmBatchDelete = async () => {
    if (!batchDeletePreview || !selectedObject) return;
    setSavingEdits(true);
    try {
      let okCount = 0;
      for (const rIdx of batchDeletePreview) {
        const pk = rowPkObject(rIdx);
        if (!pk) continue;
        await riffwaveApi.dbMutateRow(
          connection.id,
          selectedObject.name,
          { op: "delete", primary_key: pk },
          { database: selectedObject.database ?? null, schema: selectedObject.schema ?? null }
        );
        okCount += 1;
      }
      setBatchDeletePreview(null);
      setSelectedRows(new Set());
      onNotify("info", `已批量删除 ${okCount} 行记录`);
      await loadTable();
    } catch (err) {
      onNotify("error", "批量删除失败", err instanceof Error ? err.message : String(err));
    } finally {
      setSavingEdits(false);
    }
  };

  const handleCloneRowToDraft = (rowIdx: number) => {
    if (!data || !structure) return;
    const row = data.rows[rowIdx];
    if (!row) return;
    const draft: Record<string, string> = {};
    structure.columns.forEach((col) => {
      if (col.isPrimaryKey) return;
      const idx = data.columns.findIndex((dc) => dc.name === col.name);
      if (idx >= 0 && row[idx] !== null && row[idx] !== undefined) {
        draft[col.name] = rawCellToEditString(row[idx]);
      }
    });
    setNewRowDraft(draft);
    setAddingRow(true);
    setSubMode("data");
  };

  const handleInsertRow = async () => {
    if (!selectedObject) return;
    const values: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(newRowDraft)) {
      if (v !== "") values[k] = v === "NULL" ? null : v;
    }
    try {
      await riffwaveApi.dbMutateRow(
        connection.id,
        selectedObject.name,
        { op: "insert", values },
        { database: selectedObject.database ?? null, schema: selectedObject.schema ?? null }
      );
      setAddingRow(false);
      setNewRowDraft({});
      onNotify("success", "已新增 1 行记录");
      await loadTable();
    } catch (err) {
      onNotify("error", "新增行失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleExport = async (format: DbExportFormat, mode: "copy" | "download") => {
    if (!data || !selectedObject) return;
    setShowExportMenu(false);
    const text = await riffwaveApi.dbExportResult(data, format, connection.engine, selectedObject.name);
    if (mode === "copy") {
      await navigator.clipboard.writeText(text);
      onNotify("success", `已导出 ${selectedObject.name} 为 ${format.toUpperCase()} 并复制到剪贴板`);
    } else {
      const ext = format === "sql_insert" ? "sql" : format === "markdown" ? "md" : format;
      downloadTextFile(`${selectedObject.name}.${ext}`, text);
      onNotify("success", `已下载 ${selectedObject.name}.${ext}`);
    }
  };

  const handleCopySelectedRows = (format: "json" | "csv" | "insert") => {
    if (!data || !selectedObject || selectedRows.size === 0) return;
    const indices = Array.from(selectedRows).sort((a, b) => a - b);
    let out = "";
    if (format === "json") {
      out = JSON.stringify(
        indices.map((idx) =>
          Object.fromEntries(data.columns.map((c, i) => [c.name, data.rows[idx]?.[i] ?? null]))
        ),
        null,
        2
      );
    } else if (format === "csv") {
      out = [
        data.columns.map((c) => c.name).join(","),
        ...indices.map((idx) => formatRowAsCsv(data.rows[idx] ?? [])),
      ].join("\n");
    } else {
      out = indices
        .map((idx) =>
          formatRowAsInsert(connection.engine, selectedObject.schema, selectedObject.name, data.columns, data.rows[idx] ?? [])
        )
        .join("\n");
    }
    void navigator.clipboard.writeText(out);
    onNotify("success", `已复制 ${indices.length} 行 (${format.toUpperCase()})`);
  };

  const applyQuickFilter = (col: string, operator: FilterOperator, rawVal: string) => {
    const cond = buildFilterCondition({ column: col, operator, value: rawVal }, connection.engine);
    if (!cond) return;
    const next = activeFilter.trim() ? `(${activeFilter.trim()}) AND ${cond}` : cond;
    setFilterDraft(next);
    setActiveFilter(next);
    setOffset(0);
    setContextMenu(null);
  };

  const jumpForeignKey = (colName: string, value: unknown) => {
    const fk = fkMap.get(colName);
    if (!fk || value === null || value === undefined || !schemaTree) return;
    let targetObj: DbObjectSummaryDto | null = null;
    for (const db of schemaTree.databases) {
      for (const sc of db.schemas) {
        const hit = sc.tables.find((t) => t.name.toLowerCase() === fk.table.toLowerCase());
        if (hit) {
          targetObj = hit;
          break;
        }
      }
      if (targetObj) break;
    }
    if (!targetObj) {
      targetObj = {
        name: fk.table,
        objectType: "table",
        schema: selectedObject?.schema ?? null,
        database: selectedObject?.database ?? connection.database ?? null,
      };
    }
    const cond = buildFilterCondition(
      { column: fk.column, operator: "=", value: String(value) },
      connection.engine
    );
    onSelectObject(targetObj, "data", { initialFilter: cond, switchToBrowser: true });
  };

  const handleExecuteDdl = async () => {
    if (!pendingDdl || !selectedObject) return;
    setRunningDdl(true);
    try {
      await riffwaveApi.dbExecuteQuery(connection.id, pendingDdl.sql, {
        database: selectedObject.database ?? connection.database ?? null,
        maxRows: 1,
      });
      onNotify("success", `已执行：${pendingDdl.label}`);
      const kind = pendingDdl.kind;
      setPendingDdl(null);
      setShowAddCol(false);
      setShowAddIdx(false);
      setColDraft({ name: "", dataType: "VARCHAR(255)", nullable: true, defaultValue: "" });
      setIdxDraft({ name: "", columns: [], unique: false });
      setDropConfirmText("");
      if (kind === "drop") {
        onCloseTab?.(currentObjKey);
        onSchemaChanged?.();
      } else if (kind === "rename") {
        onSchemaChanged?.();
        await loadTable();
      } else {
        await loadTable();
      }
    } catch (err) {
      onNotify("error", "执行结构变更失败", err instanceof Error ? err.message : String(err));
    } finally {
      setRunningDdl(false);
    }
  };

  const openInspectorForCell = (rowIdx: number, colIdx: number) => {
    if (!data) return;
    const colMeta = data.columns[colIdx];
    const stCol = structure?.columns.find((c) => c.name === colMeta?.name);
    const editKey = `${rowIdx}:${colMeta?.name}`;
    setActiveCell({ rowIdx, colIdx });
    setInspectedCell({
      rowIdx,
      column: colMeta?.name || String(colIdx),
      dataType: stCol?.dataType || colMeta?.dataType || "",
      isPrimaryKey: stCol?.isPrimaryKey,
      nullable: stCol?.nullable,
      value: data.rows[rowIdx]?.[colIdx] ?? null,
      stagedValue: editKey in pendingEdits ? pendingEdits[editKey].value : undefined,
    });
  };

  const rowFormColumns = useMemo<RowFormColumnMeta[] | undefined>(() => {
    if (!inspectedCell || !data || !structure) return undefined;
    const row = data.rows[inspectedCell.rowIdx];
    if (!row) return undefined;
    return structure.columns.map((col) => {
      const cIdx = data.columns.findIndex((dc) => dc.name === col.name);
      const key = `${inspectedCell.rowIdx}:${col.name}`;
      return {
        column: col,
        value: cIdx >= 0 ? row[cIdx] : null,
        stagedValue: key in pendingEdits ? pendingEdits[key].value : undefined,
      };
    });
  }, [data, inspectedCell, pendingEdits, structure]);

  const activeColStats = useMemo(() => {
    if (!activeCell || !data || data.rows.length === 0) return null;
    const colName = data.columns[activeCell.colIdx]?.name;
    if (!colName) return null;
    let nonNull = 0;
    const nums: number[] = [];
    for (const row of data.rows) {
      const v = row[activeCell.colIdx];
      if (v !== null && v !== undefined) {
        nonNull += 1;
        const n = typeof v === "number" ? v : typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : NaN;
        if (Number.isFinite(n)) nums.push(n);
      }
    }
    if (nums.length > 0 && nums.length === nonNull) {
      const sum = nums.reduce((a, b) => a + b, 0);
      return {
        label: colName,
        nonNull,
        sum: Number(sum.toFixed(2)),
        avg: Number((sum / nums.length).toFixed(2)),
        min: Math.min(...nums),
        max: Math.max(...nums),
      };
    }
    return { label: colName, nonNull };
  }, [activeCell, data]);

  const startResizeColumn = (e: React.PointerEvent, colName: string) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const th = (e.currentTarget as HTMLElement).parentElement;
    const startW = colWidths[colName] ?? th?.getBoundingClientRect().width ?? 150;
    const onMove = (ev: PointerEvent) => {
      const next = Math.min(520, Math.max(72, Math.round(startW + (ev.clientX - startX))));
      setColWidths((prev) => ({ ...prev, [colName]: next }));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const handleGridKeyDown = (e: React.KeyboardEvent) => {
    if (editingCell || subMode !== "data" || !data) return;
    if ((e.target as HTMLElement)?.tagName === "INPUT" || (e.target as HTMLElement)?.tagName === "TEXTAREA") {
      return;
    }
    const maxRow = filteredRowEntries.length - 1;
    const maxCol = visibleColIndices.length - 1;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      if (Object.keys(pendingEdits).length > 0) {
        e.preventDefault();
        setShowSqlPreview(true);
      }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
      if (editHistoryRef.current.length > 0) {
        e.preventDefault();
        undoLastEdit();
      }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c" && activeCell) {
      const val = data.rows[activeCell.rowIdx]?.[activeCell.colIdx];
      void navigator.clipboard.writeText(formatCellPreview(val));
      onNotify("info", "已复制单元格值");
      return;
    }
    if (e.key === "Escape") {
      setInspectedCell(null);
      setSelectedRows(new Set());
      return;
    }
    if (maxRow < 0 || maxCol < 0) return;

    const curDispRow = activeCell
      ? Math.max(0, filteredRowEntries.findIndex((r) => r.origIdx === activeCell.rowIdx))
      : 0;
    const curVisCol = activeCell
      ? Math.max(0, visibleColIndices.indexOf(activeCell.colIdx))
      : 0;

    let nextDispRow = curDispRow;
    let nextVisCol = curVisCol;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      nextDispRow = Math.min(maxRow, curDispRow + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      nextDispRow = Math.max(0, curDispRow - 1);
    } else if (e.key === "ArrowRight" || (e.key === "Tab" && !e.shiftKey)) {
      e.preventDefault();
      nextVisCol = Math.min(maxCol, curVisCol + 1);
    } else if (e.key === "ArrowLeft" || (e.key === "Tab" && e.shiftKey)) {
      e.preventDefault();
      nextVisCol = Math.max(0, curVisCol - 1);
    } else if ((e.key === "Enter" || e.key === "F2") && activeCell) {
      e.preventDefault();
      if (connection.readOnly || pkCols.length === 0) {
        openInspectorForCell(activeCell.rowIdx, activeCell.colIdx);
      } else {
        const colName = data.columns[activeCell.colIdx]?.name || "";
        const key = `${activeCell.rowIdx}:${colName}`;
        const origVal = data.rows[activeCell.rowIdx]?.[activeCell.colIdx];
        const hasStaged = key in pendingEdits;
        const isNull = hasStaged ? pendingEdits[key].value === null : origVal === null || origVal === undefined;
        setEditingCell({
          rowIdx: activeCell.rowIdx,
          colIdx: activeCell.colIdx,
          value: hasStaged ? (pendingEdits[key].value ?? "") : rawCellToEditString(origVal),
          isNull,
        });
      }
      return;
    } else {
      return;
    }

    const targetRow = filteredRowEntries[nextDispRow];
    const targetColIdx = visibleColIndices[nextVisCol];
    if (targetRow && targetColIdx !== undefined) {
      setActiveCell({ rowIdx: targetRow.origIdx, colIdx: targetColIdx });
      if (inspectedCell) {
        openInspectorForCell(targetRow.origIdx, targetColIdx);
      }
    }
  };

  if (!selectedObject) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-3">
        <Table2 className="w-7 h-7 text-[var(--text-muted)]" />
        <div className="text-body-sm font-medium text-[var(--text-primary)]">
          从左侧对象浏览器选择一张表或视图
        </div>
        <div className="text-caption text-[var(--text-muted)]">
          支持多标签切换、键盘导航、外键一键跳转、整行表单检视、批量删除与可视化建表
        </div>
        {!connection.readOnly && onOpenCreateTable && (
          <button type="button" onClick={onOpenCreateTable} className="rw-btn rw-btn-primary py-1.5 px-3 text-footnote">
            <Plus className="w-3.5 h-3.5" />
            可视化新建表
          </button>
        )}
      </div>
    );
  }

  const editCount = Object.keys(pendingEdits).length;
  const hiddenCount = Object.values(hiddenCols).filter(Boolean).length;
  const totalCount = data?.totalEstimate;
  const currentPage = Math.floor(offset / pageSize) + 1;
  const totalPages = typeof totalCount === "number" ? Math.max(1, Math.ceil(totalCount / pageSize)) : null;
  const allPageSelected =
    filteredRowEntries.length > 0 &&
    filteredRowEntries.every(({ origIdx }) => selectedRows.has(origIdx));

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* Multi-Table Open Tabs Strip (hidden when DatabaseWorkspace renders unified MDI tabs) */}
      {!hideInternalTabs && openTabs.length > 0 && (
        <div
          className="h-[34px] px-2 border-b flex items-center gap-1 overflow-x-auto rw-scroll-x shrink-0"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          {openTabs.map((t) => {
            const active = t.key === currentObjKey;
            const dirty = dirtyObjectKeys?.has(t.key);
            return (
              <div
                key={t.key}
                onMouseDown={(e) => {
                  if (e.button === 1 && onCloseTab) {
                    e.preventDefault();
                    onCloseTab(t.key);
                  }
                }}
                onContextMenu={(e) => {
                  if (!onCloseOtherTabs) return;
                  e.preventDefault();
                  onCloseOtherTabs(t.key);
                }}
                title={`${t.obj.schema ? `${t.obj.schema}.` : ""}${t.obj.name}（中键关闭，右键仅保留此标签）`}
                className="inline-flex items-center gap-1.5 h-[26px] px-2.5 rounded-[var(--radius-xs)] border text-caption shrink-0"
                style={{
                  backgroundColor: active ? "var(--bg-selected)" : "transparent",
                  borderColor: active ? "var(--border-default)" : "transparent",
                  color: active ? "var(--text-primary)" : "var(--text-muted)",
                }}
              >
                <button
                  type="button"
                  onClick={() => onSelectObject(t.obj, subMode)}
                  className="inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap font-mono-code"
                  style={{ fontWeight: active ? 600 : 500 }}
                >
                  {t.obj.objectType === "view" ? (
                    <Eye className="w-3 h-3 text-[var(--accent-violet)]" />
                  ) : (
                    <Table2 className="w-3 h-3 text-[var(--text-muted)]" />
                  )}
                  <span>{t.obj.name}</span>
                  {dirty && (
                    <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: "var(--accent-primary)" }} />
                  )}
                </button>
                {onCloseTab && (
                  <button
                    type="button"
                    onClick={() => onCloseTab(t.key)}
                    className="p-0.5 rounded hover:bg-[var(--bg-hover)] cursor-pointer"
                    aria-label={`关闭 ${t.obj.name}`}
                  >
                    <X className="w-2.5 h-2.5" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Header Toolbar */}
      <div
        className="px-3.5 py-2 border-b flex items-center justify-between gap-2 flex-wrap shrink-0"
        style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          <div
            className="inline-flex items-center gap-0.5 p-0.5 rounded-[var(--radius-xs)] border"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <button
              type="button"
              onClick={() => setSubMode("data")}
              className="px-2 py-0.5 rounded-[var(--radius-xs)] text-caption cursor-pointer"
              style={{
                backgroundColor: subMode === "data" ? "var(--bg-selected)" : "transparent",
                color: subMode === "data" ? "var(--text-primary)" : "var(--text-muted)",
                fontWeight: subMode === "data" ? 600 : 500,
              }}
            >
              数据
            </button>
            <button
              type="button"
              onClick={() => setSubMode("structure")}
              className="px-2 py-0.5 rounded-[var(--radius-xs)] text-caption cursor-pointer"
              style={{
                backgroundColor: subMode === "structure" ? "var(--bg-selected)" : "transparent",
                color: subMode === "structure" ? "var(--text-primary)" : "var(--text-muted)",
                fontWeight: subMode === "structure" ? 600 : 500,
              }}
            >
              结构与 DDL
            </button>
          </div>

          {subMode === "data" && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setOffset(0);
                setActiveFilter(filterDraft);
              }}
              className="flex items-center gap-1"
            >
              <div className="relative">
                <input
                  type="text"
                  value={filterDraft}
                  onChange={(e) => setFilterDraft(e.target.value)}
                  placeholder="WHERE 条件，如 status = 'active' AND id > 10"
                  className="rw-input py-1 pl-2.5 pr-6 text-caption font-mono-code w-[240px] md:w-[300px]"
                />
                {filterDraft && (
                  <button
                    type="button"
                    onClick={() => {
                      setFilterDraft("");
                      setActiveFilter("");
                      setOffset(0);
                    }}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                    aria-label="清空筛选"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
              <button type="submit" className="rw-btn py-1 px-2 text-caption">
                筛选
              </button>
            </form>
          )}
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          {subMode === "data" && (
            <>
              {onOpenDesignTable && (
                <button
                  type="button"
                  onClick={() => onOpenDesignTable(selectedObject)}
                  className="rw-btn py-1 px-2 text-caption"
                  title="打开可视化表设计器"
                >
                  <Wrench className="w-3 h-3" />
                  设计表
                </button>
              )}
              <button
                type="button"
                onClick={() => setShowLiveSql((v) => !v)}
                className="rw-btn py-1 px-2 text-caption"
                style={showLiveSql ? { backgroundColor: "var(--bg-selected)", borderColor: "var(--border-default)", color: "var(--accent-cyan)" } : undefined}
                title="查看当前执行的 SQL 语句"
              >
                SQL
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowFilterBuilder((v) => !v);
                  if (!showFilterBuilder && filterRules.length === 0 && displayColumns[0]) {
                    setFilterRules([
                      {
                        id: `f-${Date.now()}`,
                        column: displayColumns[0].name,
                        operator: "=",
                        value: "",
                        enabled: true,
                      },
                    ]);
                  }
                }}
                className="rw-btn py-1 px-2 text-caption"
                style={
                  showFilterBuilder
                    ? { backgroundColor: "var(--accent-primary-soft)", borderColor: "var(--accent-primary)", color: "var(--accent-primary)" }
                    : undefined
                }
              >
                <Filter className="w-3 h-3" />
                构建
              </button>

              <div className="relative" ref={colsPopoverRef}>
                <button
                  type="button"
                  onClick={() => setShowColsPopover((v) => !v)}
                  className="rw-btn py-1 px-2 text-caption"
                  title="显示 / 隐藏列"
                >
                  <Columns3 className="w-3 h-3" />
                  列{hiddenCount > 0 ? ` (-${hiddenCount})` : ""}
                </button>
                {showColsPopover && displayColumns.length > 0 && (
                  <div
                    className="absolute right-0 top-8 w-[220px] rounded-[var(--radius-md)] border p-2 z-30 space-y-1 max-h-[280px] overflow-y-auto rw-scroll"
                    style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)", boxShadow: "var(--shadow-popover)" }}
                  >
                    <div className="flex items-center justify-between px-1 pb-1 border-b text-micro text-[var(--text-muted)]" style={{ borderColor: "var(--border-subtle)" }}>
                      <span>可见列 ({visibleColIndices.length}/{displayColumns.length})</span>
                      <button type="button" onClick={() => setHiddenCols({})} className="text-[var(--accent-primary)] cursor-pointer">
                        全部显示
                      </button>
                    </div>
                    {displayColumns.map((c) => {
                      const comment = colCommentMap.get(c.name) ?? colCommentMap.get(c.name.toLowerCase());
                      return (
                        <label
                          key={c.name}
                          title={comment ? `${c.name} — ${comment}` : c.name}
                          className="flex items-start gap-2 px-1.5 py-1 rounded hover:bg-[var(--bg-hover)] text-caption cursor-pointer"
                        >
                          <input
                            type="checkbox"
                            className="mt-0.5"
                            checked={!hiddenCols[c.name]}
                            onChange={(e) => setHiddenCols((prev) => ({ ...prev, [c.name]: !e.target.checked }))}
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-mono-code">{c.name}</span>
                            {comment && (
                              <span className="block truncate text-micro text-[var(--text-muted)] leading-tight">
                                {comment}
                              </span>
                            )}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>

              {!connection.readOnly && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setNewRowDraft({});
                      setAddingRow((v) => !v);
                    }}
                    className="rw-btn py-1 px-2 text-caption"
                  >
                    <Plus className="w-3 h-3" />
                    新增
                  </button>
                  <button type="button" onClick={() => setShowImport(true)} className="rw-btn py-1 px-2 text-caption">
                    <Upload className="w-3 h-3" />
                    导入
                  </button>
                </>
              )}

              {data && (
                <div className="relative" ref={exportMenuRef}>
                  <button type="button" onClick={() => setShowExportMenu((v) => !v)} className="rw-btn py-1 px-2 text-caption">
                    <Download className="w-3 h-3" />
                    导出
                  </button>
                  {showExportMenu && (
                    <div
                      className="absolute right-0 top-8 w-[184px] rounded-[var(--radius-md)] border p-1.5 z-30 space-y-0.5 text-caption"
                      style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)", boxShadow: "var(--shadow-popover)" }}
                    >
                      {(["csv", "json", "sql_insert", "markdown"] as DbExportFormat[]).map((fmt) => {
                        const label = fmt === "sql_insert" ? "SQL INSERT" : fmt.toUpperCase();
                        return (
                          <div key={fmt} className="flex items-center justify-between gap-1 px-2 py-1 rounded hover:bg-[var(--bg-hover)]">
                            <span className="font-mono-code text-micro">{label}</span>
                            <div className="flex items-center gap-1">
                              <button type="button" onClick={() => void handleExport(fmt, "copy")} className="px-1.5 py-0.5 rounded text-micro hover:bg-[var(--bg-active)] cursor-pointer">
                                复制
                              </button>
                              <button type="button" onClick={() => void handleExport(fmt, "download")} className="px-1.5 py-0.5 rounded text-micro text-[var(--accent-primary)] hover:bg-[var(--bg-active)] cursor-pointer">
                                下载
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              <select
                value={autoRefreshSec}
                onChange={(e) => setAutoRefreshSec(Number(e.target.value))}
                className="rw-input py-1 px-1.5 text-micro font-mono-code"
                title="定时自动刷新"
              >
                <option value={0}>手动</option>
                <option value={5}>5s</option>
                <option value={10}>10s</option>
                <option value={30}>30s</option>
                <option value={60}>60s</option>
              </select>
            </>
          )}

          <button type="button" onClick={() => void loadTable()} disabled={loading} className="rw-btn py-1 px-2 text-caption" aria-label="刷新表">
            <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {/* Live SQL Preview Banner */}
      {showLiveSql && subMode === "data" && selectedObject && (
        <div
          className="px-3.5 py-2 border-b flex items-center justify-between gap-2 shrink-0"
          style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--border-subtle)" }}
        >
          <code className="font-mono-code text-micro text-[var(--code-text)] truncate selectable">
            {`SELECT * FROM ${selectedObject.schema ? `${selectedObject.schema}.` : ""}${selectedObject.name}${activeFilter ? ` WHERE ${activeFilter}` : ""}${orderBy ? ` ORDER BY ${orderBy} ${orderDir.toUpperCase()}` : ""} LIMIT ${pageSize} OFFSET ${offset};`}
          </code>
          {onOpenQueryWithSql && (
            <button
              type="button"
              onClick={() =>
                onOpenQueryWithSql(
                  `SELECT *\nFROM ${selectedObject.schema ? `${selectedObject.schema}.` : ""}${selectedObject.name}${activeFilter ? `\nWHERE ${activeFilter}` : ""}${orderBy ? `\nORDER BY ${orderBy} ${orderDir.toUpperCase()}` : ""}\nLIMIT ${pageSize} OFFSET ${offset};\n`,
                  selectedObject.name
                )
              }
              className="rw-btn py-0.5 px-2 text-micro shrink-0"
            >
              在查询台打开
            </button>
          )}
        </div>
      )}

      {/* Active Filter / Sort Chips */}
      {subMode === "data" && (activeFilter || orderBy) && (
        <div
          className="px-3.5 py-1 border-b flex items-center gap-1.5 flex-wrap text-micro shrink-0"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          {activeFilter && (
            <span
              className="rw-badge font-mono-code gap-1.5"
              style={{ backgroundColor: "var(--accent-cyan-soft)", color: "var(--accent-cyan)" }}
            >
              WHERE {activeFilter}
              <button
                type="button"
                onClick={() => {
                  setFilterDraft("");
                  setActiveFilter("");
                  setOffset(0);
                }}
                className="cursor-pointer hover:opacity-75"
                aria-label="移除筛选条件"
              >
                <X className="w-2.5 h-2.5" />
              </button>
            </span>
          )}
          {orderBy && (
            <span
              className="rw-badge font-mono-code gap-1.5"
              style={{ backgroundColor: "var(--bg-elevated)", color: "var(--text-secondary)" }}
            >
              ORDER BY {orderBy} {orderDir.toUpperCase()}
              <button
                type="button"
                onClick={() => {
                  setOrderBy(null);
                  setOffset(0);
                }}
                className="cursor-pointer hover:opacity-75"
                aria-label="清除排序"
              >
                <X className="w-2.5 h-2.5" />
              </button>
            </span>
          )}
        </div>
      )}

      {/* Visual Filter Builder Panel */}
      {showFilterBuilder && subMode === "data" && displayColumns.length > 0 && (
        <div
          className="px-3.5 py-2.5 border-b space-y-2 shrink-0"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2 text-caption">
              <span className="font-semibold text-[var(--text-primary)]">可视化筛选构建器</span>
              <select
                value={filterCombinator}
                onChange={(e) => setFilterCombinator(e.target.value as "AND" | "OR")}
                className="rw-input py-0.5 px-1.5 text-micro font-mono-code"
              >
                <option value="AND">满足全部 (AND)</option>
                <option value="OR">满足任一 (OR)</option>
              </select>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() =>
                  setFilterRules((prev) => [
                    ...prev,
                    {
                      id: `f-${Date.now()}-${Math.random()}`,
                      column: displayColumns[0]?.name || "",
                      operator: "=",
                      value: "",
                      enabled: true,
                    },
                  ])
                }
                className="rw-btn py-0.5 px-2 text-micro"
              >
                <Plus className="w-3 h-3" />
                添加条件
              </button>
              <button
                type="button"
                onClick={() => {
                  const sql = buildWhereFromRules(filterRules, filterCombinator, connection.engine);
                  setFilterDraft(sql);
                  setActiveFilter(sql);
                  setOffset(0);
                }}
                className="rw-btn rw-btn-primary py-0.5 px-2.5 text-micro"
              >
                应用筛选
              </button>
              <button
                type="button"
                onClick={() => {
                  setFilterRules([]);
                  setFilterDraft("");
                  setActiveFilter("");
                  setOffset(0);
                }}
                className="rw-btn py-0.5 px-2 text-micro"
              >
                清空
              </button>
            </div>
          </div>

          <div className="space-y-1.5">
            {filterRules.map((rule) => {
              const needsVal = rule.operator !== "IS NULL" && rule.operator !== "IS NOT NULL";
              return (
                <div key={rule.id} className="flex items-center gap-1.5 flex-wrap">
                  <input
                    type="checkbox"
                    checked={rule.enabled}
                    onChange={(e) =>
                      setFilterRules((prev) =>
                        prev.map((r) => (r.id === rule.id ? { ...r, enabled: e.target.checked } : r))
                      )
                    }
                  />
                  <select
                    value={rule.column}
                    onChange={(e) =>
                      setFilterRules((prev) =>
                        prev.map((r) => (r.id === rule.id ? { ...r, column: e.target.value } : r))
                      )
                    }
                    className="rw-input py-0.5 px-2 text-caption font-mono-code min-w-[130px]"
                  >
                    {displayColumns.map((c) => {
                      const comment = colCommentMap.get(c.name) ?? colCommentMap.get(c.name.toLowerCase());
                      return (
                        <option key={c.name} value={c.name}>
                          {comment ? `${c.name} · ${comment}` : c.name}
                        </option>
                      );
                    })}
                  </select>
                  <select
                    value={rule.operator}
                    onChange={(e) =>
                      setFilterRules((prev) =>
                        prev.map((r) => (r.id === rule.id ? { ...r, operator: e.target.value as FilterOperator } : r))
                      )
                    }
                    className="rw-input py-0.5 px-2 text-caption font-mono-code"
                  >
                    {FILTER_OPERATORS.map((op) => (
                      <option key={op} value={op}>
                        {op}
                      </option>
                    ))}
                  </select>
                  {needsVal && (
                    <input
                      type="text"
                      value={rule.value}
                      onChange={(e) =>
                        setFilterRules((prev) =>
                          prev.map((r) => (r.id === rule.id ? { ...r, value: e.target.value } : r))
                        )
                      }
                      placeholder={rule.operator === "IN" ? "a, b, c" : "值"}
                      className="rw-input py-0.5 px-2 text-caption font-mono-code flex-1 min-w-[140px]"
                    />
                  )}
                  <button
                    type="button"
                    onClick={() => setFilterRules((prev) => prev.filter((r) => r.id !== rule.id))}
                    className="p-1 text-[var(--text-muted)] hover:text-[var(--status-err)] cursor-pointer"
                    aria-label="删除条件"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Batch Row Selection Action Bar */}
      {subMode === "data" && selectedRows.size > 0 && (
        <div
          className="px-3.5 py-1.5 border-b flex items-center justify-between gap-2 flex-wrap shrink-0"
          style={{ backgroundColor: "var(--accent-cyan-soft)", borderColor: "var(--accent-cyan)" }}
        >
          <span className="text-caption font-medium text-[var(--text-primary)]">
            已选中 {selectedRows.size} 行
          </span>
          <div className="flex items-center gap-1.5 flex-wrap">
            {selectedRows.size === 1 && !connection.readOnly && (
              <button
                type="button"
                onClick={() => handleCloneRowToDraft(Array.from(selectedRows)[0])}
                className="rw-btn py-0.5 px-2 text-micro"
              >
                <Copy className="w-3 h-3" />
                克隆为新行
              </button>
            )}
            <button type="button" onClick={() => handleCopySelectedRows("json")} className="rw-btn py-0.5 px-2 text-micro">
              复制 JSON
            </button>
            <button type="button" onClick={() => handleCopySelectedRows("csv")} className="rw-btn py-0.5 px-2 text-micro">
              复制 CSV
            </button>
            <button type="button" onClick={() => handleCopySelectedRows("insert")} className="rw-btn py-0.5 px-2 text-micro">
              复制 INSERT
            </button>
            {!connection.readOnly && pkCols.length > 0 && (
              <button
                type="button"
                onClick={() => setBatchDeletePreview(Array.from(selectedRows).sort((a, b) => a - b))}
                className="rw-btn rw-btn-danger py-0.5 px-2 text-micro"
              >
                <Trash2 className="w-3 h-3" />
                批量删除 ({selectedRows.size})
              </button>
            )}
            <button type="button" onClick={() => setSelectedRows(new Set())} className="rw-btn py-0.5 px-2 text-micro">
              取消选择
            </button>
          </div>
        </div>
      )}

      {/* Pending Inline Edit Bar */}
      {editCount > 0 && (
        <div
          className="px-3.5 py-2 border-b flex items-center justify-between gap-2 shrink-0"
          style={{ backgroundColor: "var(--accent-primary-soft)", borderColor: "var(--accent-primary)" }}
        >
          <span className="text-footnote font-medium text-[var(--text-primary)]">
            已暂存 {editCount} 处单元格修改（Ctrl+S 预览提交 · Ctrl+Z 撤销）
          </span>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => setShowSqlPreview(true)} className="rw-btn py-1 px-2.5 text-caption">
              <Eye className="w-3 h-3" />
              预览 SQL
            </button>
            <button
              type="button"
              disabled={savingEdits}
              onClick={() => void handleSaveEdits()}
              className="rw-btn rw-btn-primary py-1 px-2.5 text-caption"
            >
              {savingEdits ? <Loader2 className="w-3 h-3 animate-spin" /> : <Save className="w-3 h-3" />}
              提交修改
            </button>
            <button
              type="button"
              onClick={() => {
                setPendingEdits({});
                editHistoryRef.current = [];
              }}
              className="rw-btn py-1 px-2 text-caption"
            >
              放弃
            </button>
          </div>
        </div>
      )}

      {/* Inline Insert Row Form */}
      {addingRow && structure && subMode === "data" && (
        <div
          className="p-3 border-b space-y-2 shrink-0"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
            {structure.columns.map((c) => (
              <label key={c.name} className="space-y-0.5 block">
                <span className="text-micro font-mono-code text-[var(--text-muted)] block truncate">
                  {c.name} ({c.dataType})
                </span>
                <input
                  type="text"
                  value={newRowDraft[c.name] ?? ""}
                  onChange={(e) => setNewRowDraft((prev) => ({ ...prev, [c.name]: e.target.value }))}
                  placeholder={c.defaultValue ?? (c.nullable ? "NULL" : "必填")}
                  className="rw-input w-full py-1 px-2 text-caption font-mono-code"
                />
              </label>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => void handleInsertRow()} className="rw-btn rw-btn-primary py-1 px-2.5 text-caption">
              确认插入
            </button>
            <button type="button" onClick={() => setAddingRow(false)} className="rw-btn py-1 px-2 text-caption">
              取消
            </button>
          </div>
        </div>
      )}

      {subMode === "data" ? (
        <>
          <div className="flex-1 flex min-h-0 overflow-hidden">
            <div
              ref={gridWrapperRef}
              tabIndex={0}
              onKeyDown={handleGridKeyDown}
              className="flex-1 min-w-0 min-h-0 overflow-auto rw-scroll outline-none"
              style={{ overscrollBehavior: "contain" }}
            >
              {!data ? (
                <div className="py-12 text-center text-footnote text-[var(--text-muted)]">
                  {loading ? "正在加载表数据..." : "暂无数据"}
                </div>
              ) : (
                <table className="w-full border-collapse text-left min-w-max">
                  <caption className="sr-only">{selectedObject.name} 表数据</caption>
                  <thead>
                    <tr
                      className="border-b text-caption text-[var(--text-muted)] sticky top-0 z-10"
                      style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                    >
                      <th scope="col" className="py-1.5 px-2 w-8 text-center">
                        <input
                          type="checkbox"
                          checked={allPageSelected}
                          aria-label="全选当前页"
                          onChange={(e) => {
                            if (e.target.checked) {
                              setSelectedRows(new Set(filteredRowEntries.map((r) => r.origIdx)));
                            } else {
                              setSelectedRows(new Set());
                            }
                          }}
                        />
                      </th>
                      <th scope="col" className="py-1.5 px-2 w-10 text-center border-l" style={{ borderColor: "var(--border-subtle)" }}>
                        #
                      </th>
                      {visibleColIndices.map((cIdx) => {
                        const col = displayColumns[cIdx];
                        const isPk = pkCols.includes(col.name);
                        const isFk = fkMap.has(col.name);
                        const sorted = orderBy === col.name;
                        const w = colWidths[col.name];
                        const colComment =
                          colCommentMap.get(col.name) ?? colCommentMap.get(col.name.toLowerCase()) ?? "";
                        const colTitle = [
                          `${col.name}${col.dataType ? ` (${col.dataType})` : ""}`,
                          colComment,
                        ]
                          .filter(Boolean)
                          .join("\n");
                        return (
                          <th
                            key={col.name}
                            scope="col"
                            aria-sort={sorted ? (orderDir === "asc" ? "ascending" : "descending") : undefined}
                            className="p-0 border-l font-medium relative select-none align-top"
                            style={{
                              borderColor: "var(--border-subtle)",
                              width: w ? `${w}px` : undefined,
                              minWidth: w ? `${w}px` : "110px",
                              maxWidth: w ? `${w}px` : "320px",
                            }}
                          >
                            <button
                              type="button"
                              aria-description="Sortable"
                              title={colTitle}
                              onClick={() => {
                                if (orderBy === col.name) {
                                  setOrderDir((d) => (d === "asc" ? "desc" : "asc"));
                                } else {
                                  setOrderBy(col.name);
                                  setOrderDir("asc");
                                }
                                setOffset(0);
                              }}
                              className="w-full px-2.5 py-1.5 flex items-center justify-between gap-2 text-left cursor-pointer hover:bg-[var(--bg-hover)]"
                            >
                              <div className="min-w-0">
                                <div className="font-mono-code text-[var(--text-primary)] flex items-center gap-1 truncate">
                                  {isPk && <KeyRound className="w-3 h-3 text-[var(--accent-primary)] shrink-0" />}
                                  {isFk && !isPk && <Link2 className="w-3 h-3 text-[var(--accent-cyan)] shrink-0" />}
                                  <span className="truncate">{col.name}</span>
                                </div>
                                {col.dataType && (
                                  <div className="text-micro font-mono-code font-normal text-[var(--text-muted)] truncate leading-tight">
                                    {col.dataType}
                                  </div>
                                )}
                                {colComment && (
                                  <div className="text-micro font-normal text-[var(--text-secondary)] truncate leading-tight mt-0.5">
                                    {colComment}
                                  </div>
                                )}
                              </div>
                              {sorted && (orderDir === "asc" ? <ArrowUp className="w-3 h-3 shrink-0" /> : <ArrowDown className="w-3 h-3 shrink-0" />)}
                            </button>
                            <span
                              role="separator"
                              aria-orientation="vertical"
                              onPointerDown={(e) => startResizeColumn(e, col.name)}
                              onDoubleClick={() =>
                                setColWidths((prev) => {
                                  const next = { ...prev };
                                  delete next[col.name];
                                  return next;
                                })
                              }
                              className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-[var(--accent-primary)] opacity-0 hover:opacity-100"
                              title="拖拽调整列宽（双击重置）"
                            />
                          </th>
                        );
                      })}
                      {!connection.readOnly && pkCols.length > 0 && (
                        <th scope="col" className="py-1.5 px-2.5 border-l font-medium w-[76px]" style={{ borderColor: "var(--border-subtle)" }}>
                          操作
                        </th>
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {filteredRowEntries.length === 0 ? (
                      <tr>
                        <td
                          colSpan={visibleColIndices.length + (pkCols.length > 0 && !connection.readOnly ? 3 : 2)}
                          className="py-12 px-4 text-center"
                        >
                          <div className="space-y-2.5 text-footnote text-[var(--text-muted)]">
                            <div>
                              {activeFilter
                                ? "当前筛选条件下没有匹配记录"
                                : localSearch
                                  ? "当前页搜索无匹配结果"
                                  : "该表暂无数据记录"}
                            </div>
                            <div className="flex items-center justify-center gap-2 flex-wrap">
                              {activeFilter && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setFilterDraft("");
                                    setActiveFilter("");
                                    setOffset(0);
                                  }}
                                  className="rw-btn py-1 px-2.5 text-caption"
                                >
                                  清空筛选
                                </button>
                              )}
                              {!connection.readOnly && (
                                <>
                                  <button type="button" onClick={() => setAddingRow(true)} className="rw-btn rw-btn-primary py-1 px-2.5 text-caption">
                                    <Plus className="w-3 h-3" />
                                    新增第一行
                                  </button>
                                  <button type="button" onClick={() => setShowImport(true)} className="rw-btn py-1 px-2.5 text-caption">
                                    <Upload className="w-3 h-3" />
                                    导入 CSV / JSON
                                  </button>
                                </>
                              )}
                            </div>
                          </div>
                        </td>
                      </tr>
                    ) : (
                      filteredRowEntries.map(({ row, origIdx: rIdx }, displayIdx) => {
                        const rowSelected = selectedRows.has(rIdx);
                        return (
                          <tr
                            key={rIdx}
                            className="border-b last:border-b-0 hover:bg-[var(--bg-hover)] text-caption"
                            style={{
                              borderColor: "var(--border-subtle)",
                              backgroundColor: rowSelected
                                ? "var(--accent-cyan-soft)"
                                : zebra && displayIdx % 2 === 1
                                  ? "var(--bg-panel)"
                                  : undefined,
                            }}
                          >
                            <td className="py-1 px-2 text-center">
                              <input
                                type="checkbox"
                                checked={rowSelected}
                                onChange={(e) => {
                                  const nativeEv = e.nativeEvent as MouseEvent;
                                  setSelectedRows((prev) => {
                                    const next = new Set(prev);
                                    if (nativeEv.shiftKey && lastClickedRowRef.current !== null) {
                                      const start = Math.min(lastClickedRowRef.current, displayIdx);
                                      const end = Math.max(lastClickedRowRef.current, displayIdx);
                                      for (let i = start; i <= end; i++) {
                                        const entry = filteredRowEntries[i];
                                        if (entry) next.add(entry.origIdx);
                                      }
                                    } else {
                                      if (next.has(rIdx)) next.delete(rIdx);
                                      else next.add(rIdx);
                                    }
                                    lastClickedRowRef.current = displayIdx;
                                    return next;
                                  });
                                }}
                                aria-label={`选中第 ${offset + rIdx + 1} 行`}
                              />
                            </td>
                            <td
                              className="py-1 px-2 text-center font-mono-code tabular-nums text-[var(--text-muted)] border-l"
                              style={{ borderColor: "var(--border-subtle)" }}
                            >
                              {offset + rIdx + 1}
                            </td>
                            {visibleColIndices.map((cIdx) => {
                              const cell = row[cIdx];
                              const colName = displayColumns[cIdx]?.name || "";
                              const editKey = `${rIdx}:${colName}`;
                              const hasStaged = editKey in pendingEdits;
                              const stagedVal = hasStaged ? pendingEdits[editKey].value : undefined;
                              const isEditing = editingCell?.rowIdx === rIdx && editingCell?.colIdx === cIdx;
                              const isNull = hasStaged ? stagedVal === null : cell === null || cell === undefined;
                              const displayVal = hasStaged
                                ? (stagedVal === null ? "NULL" : stagedVal)
                                : formatCellPreview(cell);
                              const isActive = activeCell?.rowIdx === rIdx && activeCell?.colIdx === cIdx;
                              const fkRef = fkMap.get(colName);
                              const w = colWidths[colName];

                              return (
                                <td
                                  key={cIdx}
                                  onClick={() => {
                                    setActiveCell({ rowIdx: rIdx, colIdx: cIdx });
                                    if (inspectedCell) openInspectorForCell(rIdx, cIdx);
                                  }}
                                  onDoubleClick={() => {
                                    if (connection.readOnly || pkCols.length === 0) {
                                      openInspectorForCell(rIdx, cIdx);
                                      return;
                                    }
                                    setEditingCell({
                                      rowIdx: rIdx,
                                      colIdx: cIdx,
                                      value: hasStaged ? (stagedVal ?? "") : rawCellToEditString(cell),
                                      isNull,
                                    });
                                  }}
                                  onContextMenu={(e) => {
                                    e.preventDefault();
                                    setActiveCell({ rowIdx: rIdx, colIdx: cIdx });
                                    setContextMenu({
                                      x: Math.min(e.clientX, window.innerWidth - 220),
                                      y: Math.min(e.clientY, window.innerHeight - 300),
                                      rowIdx: rIdx,
                                      colIdx: cIdx,
                                      colName,
                                      value: cell,
                                    });
                                  }}
                                  className="group/cell py-1 px-2.5 border-l font-mono-code tabular-nums truncate selectable relative"
                                  style={{
                                    borderColor: "var(--border-subtle)",
                                    width: w ? `${w}px` : undefined,
                                    maxWidth: w ? `${w}px` : "320px",
                                    backgroundColor: hasStaged
                                      ? "var(--accent-primary-soft)"
                                      : isActive
                                        ? "var(--bg-selected)"
                                        : undefined,
                                    boxShadow: isActive
                                      ? "inset 0 0 0 1px var(--accent-primary)"
                                      : undefined,
                                    color: isNull ? "var(--text-muted)" : "var(--text-primary)",
                                  }}
                                >
                                  {isEditing ? (
                                    <div className="flex items-center gap-1">
                                      <input
                                        autoFocus
                                        type="text"
                                        disabled={editingCell.isNull}
                                        value={editingCell.isNull ? "" : editingCell.value}
                                        placeholder={editingCell.isNull ? "NULL" : ""}
                                        onChange={(e) =>
                                          setEditingCell({ ...editingCell, value: e.target.value, isNull: false })
                                        }
                                        onKeyDown={(e) => {
                                          if (e.key === "Enter" && !isImeComposing(e)) {
                                            stageCellEdit(
                                              rIdx,
                                              colName,
                                              editingCell.isNull ? null : editingCell.value
                                            );
                                            setEditingCell(null);
                                          } else if (e.key === "Escape") {
                                            setEditingCell(null);
                                          }
                                        }}
                                        onBlur={(e) => {
                                          if ((e.relatedTarget as HTMLElement)?.dataset?.nullBtn === "1") return;
                                          stageCellEdit(
                                            rIdx,
                                            colName,
                                            editingCell.isNull ? null : editingCell.value
                                          );
                                          setEditingCell(null);
                                        }}
                                        className="rw-input py-0 px-1 text-caption flex-1 min-w-0 font-mono-code"
                                      />
                                      <button
                                        type="button"
                                        data-null-btn="1"
                                        onClick={() => {
                                          const nextNull = !editingCell.isNull;
                                          stageCellEdit(rIdx, colName, nextNull ? null : editingCell.value);
                                          setEditingCell(null);
                                        }}
                                        className="px-1 py-0.5 rounded border text-micro shrink-0 cursor-pointer"
                                        style={{
                                          borderColor: editingCell.isNull ? "var(--accent-primary)" : "var(--border-default)",
                                          color: editingCell.isNull ? "var(--accent-primary)" : "var(--text-muted)",
                                        }}
                                        title="切换 NULL"
                                      >
                                        N
                                      </button>
                                    </div>
                                  ) : (
                                    <div className="flex items-center justify-between gap-1.5 min-w-0">
                                      <span className="truncate">
                                        {isNull ? (
                                          <span className="px-1 rounded text-micro" style={{ backgroundColor: "var(--bg-inset)" }}>
                                            NULL
                                          </span>
                                        ) : (
                                          displayVal
                                        )}
                                      </span>
                                      {fkRef && !isNull && (
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            jumpForeignKey(colName, cell);
                                          }}
                                          className="opacity-0 group-hover/cell:opacity-100 p-0.5 rounded text-[var(--accent-cyan)] hover:bg-[var(--bg-active)] shrink-0 cursor-pointer"
                                          title={`跳转到 ${fkRef.table}.${fkRef.column} = ${displayVal}`}
                                        >
                                          <ArrowUpRight className="w-3 h-3" />
                                        </button>
                                      )}
                                    </div>
                                  )}
                                </td>
                              );
                            })}
                            {!connection.readOnly && pkCols.length > 0 && (
                              <td className="py-1 px-2 border-l whitespace-nowrap" style={{ borderColor: "var(--border-subtle)" }}>
                                {confirmDeleteRowIdx === rIdx ? (
                                  <span className="inline-flex items-center gap-1">
                                    <button
                                      type="button"
                                      onClick={() => void handleDeleteRow(rIdx)}
                                      className="px-1.5 py-0.5 rounded text-micro cursor-pointer"
                                      style={{ backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }}
                                    >
                                      确认
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeleteRowIdx(null)}
                                      className="px-1 text-micro text-[var(--text-muted)] cursor-pointer"
                                    >
                                      取消
                                    </button>
                                  </span>
                                ) : (
                                  <div className="inline-flex items-center gap-0.5">
                                    <button
                                      type="button"
                                      onClick={() => openInspectorForCell(rIdx, visibleColIndices[0] ?? 0)}
                                      className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                                      aria-label="检视整行详情"
                                      title="整行表单检视"
                                    >
                                      <PanelRightOpen className="w-3 h-3" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handleCloneRowToDraft(rIdx)}
                                      className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--accent-cyan)] cursor-pointer"
                                      aria-label="克隆当前行"
                                      title="克隆为新行"
                                    >
                                      <Copy className="w-3 h-3" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeleteRowIdx(rIdx)}
                                      className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--status-err)] cursor-pointer"
                                      aria-label="删除当前行"
                                      title="删除行"
                                    >
                                      <Trash2 className="w-3 h-3" />
                                    </button>
                                  </div>
                                )}
                              </td>
                            )}
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              )}
            </div>

            {inspectedCell && (
              <DataGridCellInspector
                cell={inspectedCell}
                rowColumns={rowFormColumns}
                engine={connection.engine}
                editable={!connection.readOnly && pkCols.length > 0}
                onClose={() => setInspectedCell(null)}
                onStageEdit={(nextVal) => stageCellEdit(inspectedCell.rowIdx, inspectedCell.column, nextVal)}
                onRevertEdit={() => revertCellEdit(inspectedCell.rowIdx, inspectedCell.column)}
                onStageColumnEdit={(col, nextVal) => stageCellEdit(inspectedCell.rowIdx, col, nextVal)}
                onRevertColumnEdit={(col) => revertCellEdit(inspectedCell.rowIdx, col)}
              />
            )}
          </div>

          {/* Pagination & Quick Stats Footer */}
          <div
            className="px-3.5 py-1.5 border-t flex items-center justify-between gap-2 text-caption shrink-0 flex-wrap"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div className="flex items-center gap-2.5 font-mono-code tabular-nums text-[var(--text-muted)] flex-wrap min-w-0">
              <span>
                第 {data?.rows.length ? offset + 1 : 0}–{offset + (data?.rows.length ?? 0)} 行
                {typeof totalCount === "number" ? ` / 共 ${formatCompactCount(totalCount) || totalCount}` : ""}
              </span>
              {data && <span>· {data.durationMs} ms</span>}
              {selectedObject.comment && (
                <span
                  className="font-sans text-[var(--text-secondary)] truncate max-w-[320px]"
                  title={selectedObject.comment}
                >
                  · {selectedObject.comment}
                </span>
              )}
              {activeColStats && (
                <span className="hidden xl:inline text-micro px-1.5 py-0.5 rounded" style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-secondary)" }}>
                  {activeColStats.label}: 非空 {activeColStats.nonNull}
                  {"sum" in activeColStats
                    ? ` · 合计 ${activeColStats.sum} · 均值 ${activeColStats.avg} · [${activeColStats.min}, ${activeColStats.max}]`
                    : ""}
                </span>
              )}
              <label className="inline-flex items-center gap-1 font-sans cursor-pointer">
                <input type="checkbox" checked={zebra} onChange={(e) => setZebra(e.target.checked)} />
                <span className="text-micro">斑马纹</span>
              </label>
            </div>

            <div className="flex items-center gap-1.5">
              <div className="relative">
                <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={localSearch}
                  onChange={(e) => setLocalSearch(e.target.value)}
                  placeholder="当前页搜索..."
                  className="rw-input py-0.5 pl-6 pr-5 text-caption w-[130px]"
                />
                {localSearch && (
                  <button
                    type="button"
                    onClick={() => setLocalSearch("")}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] cursor-pointer"
                  >
                    <X className="w-2.5 h-2.5" />
                  </button>
                )}
              </div>
              <select
                value={pageSize}
                onChange={(e) => {
                  setPageSize(Number(e.target.value));
                  setOffset(0);
                }}
                className="rw-input py-0.5 px-1.5 text-caption font-mono-code"
              >
                {[50, 100, 200, 500].map((n) => (
                  <option key={n} value={n}>
                    {n}/页
                  </option>
                ))}
              </select>
              <button type="button" disabled={offset === 0} onClick={() => setOffset(0)} className="rw-btn py-0.5 px-1.5 text-caption" aria-label="首页">
                <ChevronsLeft className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                disabled={offset === 0}
                onClick={() => setOffset((o) => Math.max(0, o - pageSize))}
                className="rw-btn py-0.5 px-1.5 text-caption"
                aria-label="上一页"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const p = Number.parseInt(pageInput, 10);
                  if (Number.isFinite(p) && p >= 1) {
                    const maxP = totalPages ?? 99999;
                    setOffset((Math.min(p, maxP) - 1) * pageSize);
                  }
                }}
                className="inline-flex items-center gap-1 text-micro font-mono-code tabular-nums"
              >
                <input
                  type="text"
                  value={pageInput}
                  onChange={(e) => setPageInput(e.target.value)}
                  className="rw-input py-0.5 px-1 text-center w-9 text-micro font-mono-code"
                  aria-label="当前页码"
                />
                <span className="text-[var(--text-muted)]">/ {totalPages ?? "?"}</span>
              </form>
              <button
                type="button"
                disabled={!data?.truncated}
                onClick={() => setOffset((o) => o + pageSize)}
                className="rw-btn py-0.5 px-1.5 text-caption"
                aria-label="下一页"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
              {totalPages !== null && (
                <button
                  type="button"
                  disabled={currentPage >= totalPages}
                  onClick={() => setOffset((totalPages - 1) * pageSize)}
                  className="rw-btn py-0.5 px-1.5 text-caption"
                  aria-label="末页"
                >
                  <ChevronsRight className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
        </>
      ) : (
        /* ==================== STRUCTURE & VISUAL DDL EDITOR ==================== */
        <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-4 space-y-4">
          {!structure ? (
            <div className="py-10 text-center text-footnote text-[var(--text-muted)]">暂无结构信息</div>
          ) : (
            <>
              {/* Pending DDL Confirm Banner */}
              {pendingDdl && (
                <div
                  className="rounded-[var(--radius-md)] border p-3.5 space-y-2.5"
                  style={{
                    backgroundColor: pendingDdl.kind === "drop" ? "var(--status-err-soft)" : "var(--status-warn-soft)",
                    borderColor: pendingDdl.kind === "drop" ? "var(--status-err)" : "var(--status-warn)",
                  }}
                >
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-footnote font-semibold text-[var(--text-primary)]">
                      确认执行结构变更：{pendingDdl.label}
                    </span>
                    <div className="flex items-center gap-2">
                      {pendingDdl.kind === "drop" && connection.environment === "production" && (
                        <input
                          type="text"
                          value={dropConfirmText}
                          onChange={(e) => setDropConfirmText(e.target.value)}
                          placeholder={`输入 ${selectedObject.name} 确认`}
                          className="rw-input py-1 px-2 text-caption font-mono-code w-[170px]"
                        />
                      )}
                      <button
                        type="button"
                        disabled={
                          runningDdl ||
                          (pendingDdl.kind === "drop" &&
                            connection.environment === "production" &&
                            dropConfirmText.trim() !== selectedObject.name)
                        }
                        onClick={() => void handleExecuteDdl()}
                        className={`rw-btn py-1 px-2.5 text-caption ${pendingDdl.kind === "drop" ? "rw-btn-danger" : "rw-btn-primary"}`}
                      >
                        {runningDdl && <Loader2 className="w-3 h-3 animate-spin" />}
                        确认执行 DDL
                      </button>
                      <button type="button" onClick={() => setPendingDdl(null)} className="rw-btn py-1 px-2 text-caption">
                        取消
                      </button>
                    </div>
                  </div>
                  <pre
                    className="m-0 p-2 rounded-[var(--radius-xs)] border font-mono-code text-caption selectable"
                    style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--code-border)", color: "var(--code-text)" }}
                  >
                    {pendingDdl.sql}
                  </pre>
                </div>
              )}

              {/* Columns Table */}
              <section
                className="rounded-[var(--radius-md)] border overflow-hidden"
                style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
              >
                <div className="px-4 py-2 border-b flex items-center justify-between gap-2 flex-wrap" style={{ borderColor: "var(--border-subtle)" }}>
                  <span className="text-body-sm font-semibold">字段定义 ({structure.columns.length})</span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard.writeText(structure.columns.map((c) => c.name).join(", "));
                        setCopiedKey("cols");
                        window.setTimeout(() => setCopiedKey(null), 1300);
                      }}
                      className="rw-btn py-1 px-2 text-caption"
                    >
                      {copiedKey === "cols" ? <Check className="w-3 h-3 text-[var(--status-ok)]" /> : <Copy className="w-3 h-3" />}
                      复制全部列名
                    </button>
                    {!connection.readOnly && (
                      <button type="button" onClick={() => setShowAddCol((v) => !v)} className="rw-btn py-1 px-2.5 text-caption">
                        <Plus className="w-3 h-3" />
                        添加字段
                      </button>
                    )}
                  </div>
                </div>

                {showAddCol && !connection.readOnly && (
                  <div className="p-3 border-b space-y-2" style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}>
                    <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
                      <input
                        type="text"
                        value={colDraft.name}
                        onChange={(e) => setColDraft((d) => ({ ...d, name: e.target.value }))}
                        placeholder="字段名，如 status"
                        className="rw-input py-1 px-2 text-caption font-mono-code"
                      />
                      <input
                        list="rw-db-col-types"
                        value={colDraft.dataType}
                        onChange={(e) => setColDraft((d) => ({ ...d, dataType: e.target.value }))}
                        placeholder="数据类型"
                        className="rw-input py-1 px-2 text-caption font-mono-code"
                      />
                      <datalist id="rw-db-col-types">
                        {COMMON_TYPES.map((t) => (
                          <option key={t} value={t} />
                        ))}
                      </datalist>
                      <input
                        type="text"
                        value={colDraft.defaultValue}
                        onChange={(e) => setColDraft((d) => ({ ...d, defaultValue: e.target.value }))}
                        placeholder="默认值（可选）"
                        className="rw-input py-1 px-2 text-caption font-mono-code"
                      />
                      <div className="flex items-center justify-between gap-2">
                        <label className="inline-flex items-center gap-1.5 text-caption cursor-pointer">
                          <input
                            type="checkbox"
                            checked={colDraft.nullable}
                            onChange={(e) => setColDraft((d) => ({ ...d, nullable: e.target.checked }))}
                          />
                          可空
                        </label>
                        <button
                          type="button"
                          disabled={!colDraft.name.trim()}
                          onClick={() =>
                            setPendingDdl({
                              label: `添加字段 ${colDraft.name.trim()}`,
                              sql: buildAddColumnSql(connection.engine, selectedObject.schema, selectedObject.name, colDraft),
                              kind: "ddl",
                            })
                          }
                          className="rw-btn rw-btn-primary py-1 px-2.5 text-caption"
                        >
                          预览 DDL
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                <table className="w-full border-collapse text-left text-caption">
                  <thead>
                    <tr className="border-b text-[var(--text-muted)]" style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}>
                      <th scope="col" className="py-2 px-3">字段名</th>
                      <th scope="col" className="py-2 px-3">类型</th>
                      <th scope="col" className="py-2 px-3">键 / 约束</th>
                      <th scope="col" className="py-2 px-3">可空</th>
                      <th scope="col" className="py-2 px-3">默认值</th>
                      <th scope="col" className="py-2 px-3">注释</th>
                      {!connection.readOnly && <th scope="col" className="py-2 px-3 w-12">操作</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {structure.columns.map((c) => (
                      <tr key={c.name} className="border-b last:border-b-0" style={{ borderColor: "var(--border-subtle)" }}>
                        <td className="py-1.5 px-3 font-mono-code font-medium text-[var(--text-primary)]">{c.name}</td>
                        <td className="py-1.5 px-3 font-mono-code text-[var(--accent-cyan)]">{c.dataType}</td>
                        <td className="py-1.5 px-3 space-x-1">
                          {c.isPrimaryKey && (
                            <span className="rw-badge text-micro" style={{ backgroundColor: "var(--accent-primary-soft)", color: "var(--accent-primary)" }}>PK</span>
                          )}
                          {c.isUnique && !c.isPrimaryKey && (
                            <span className="rw-badge text-micro" style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-secondary)" }}>UQ</span>
                          )}
                        </td>
                        <td className="py-1.5 px-3">{c.nullable ? "YES" : "NO"}</td>
                        <td className="py-1.5 px-3 font-mono-code text-[var(--text-muted)]">{c.defaultValue ?? "—"}</td>
                        <td className="py-1.5 px-3 text-[var(--text-muted)]">{c.comment ?? "—"}</td>
                        {!connection.readOnly && (
                          <td className="py-1.5 px-3">
                            {!c.isPrimaryKey && (
                              <button
                                type="button"
                                onClick={() =>
                                  setPendingDdl({
                                    label: `删除字段 ${c.name}`,
                                    sql: buildDropColumnSql(connection.engine, selectedObject.schema, selectedObject.name, c.name),
                                    kind: "ddl",
                                  })
                                }
                                className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--status-err)] cursor-pointer"
                                aria-label={`删除字段 ${c.name}`}
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>

              {/* Indexes Section */}
              <section
                className="rounded-[var(--radius-md)] border overflow-hidden"
                style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
              >
                <div className="px-4 py-2 border-b flex items-center justify-between gap-2" style={{ borderColor: "var(--border-subtle)" }}>
                  <span className="text-body-sm font-semibold">索引 ({structure.indexes.length})</span>
                  {!connection.readOnly && (
                    <button type="button" onClick={() => setShowAddIdx((v) => !v)} className="rw-btn py-1 px-2.5 text-caption">
                      <Plus className="w-3 h-3" />
                      新建索引
                    </button>
                  )}
                </div>

                {showAddIdx && !connection.readOnly && (
                  <div className="p-3 border-b space-y-2" style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}>
                    <div className="flex items-center gap-2 flex-wrap">
                      <input
                        type="text"
                        value={idxDraft.name}
                        onChange={(e) => setIdxDraft((d) => ({ ...d, name: e.target.value }))}
                        placeholder={`索引名，如 idx_${selectedObject.name}_col`}
                        className="rw-input py-1 px-2 text-caption font-mono-code flex-1 min-w-[200px]"
                      />
                      <label className="inline-flex items-center gap-1.5 text-caption cursor-pointer">
                        <input
                          type="checkbox"
                          checked={idxDraft.unique}
                          onChange={(e) => setIdxDraft((d) => ({ ...d, unique: e.target.checked }))}
                        />
                        唯一索引 (UNIQUE)
                      </label>
                      <button
                        type="button"
                        disabled={!idxDraft.name.trim() || idxDraft.columns.length === 0}
                        onClick={() =>
                          setPendingDdl({
                            label: `创建索引 ${idxDraft.name.trim()}`,
                            sql: buildCreateIndexSql(connection.engine, selectedObject.schema, selectedObject.name, idxDraft),
                            kind: "ddl",
                          })
                        }
                        className="rw-btn rw-btn-primary py-1 px-2.5 text-caption"
                      >
                        预览 DDL
                      </button>
                    </div>
                    <div className="flex items-center gap-2 flex-wrap">
                      {structure.columns.map((c) => {
                        const checked = idxDraft.columns.includes(c.name);
                        return (
                          <label
                            key={c.name}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-micro font-mono-code cursor-pointer"
                            style={{
                              borderColor: checked ? "var(--accent-primary)" : "var(--border-subtle)",
                              backgroundColor: checked ? "var(--accent-primary-soft)" : "var(--bg-elevated)",
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) =>
                                setIdxDraft((d) => ({
                                  ...d,
                                  columns: e.target.checked
                                    ? [...d.columns, c.name]
                                    : d.columns.filter((x) => x !== c.name),
                                }))
                              }
                            />
                            {c.name}
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}

                {structure.indexes.length === 0 ? (
                  <div className="px-4 py-4 text-caption text-[var(--text-muted)]">暂无索引</div>
                ) : (
                  <div className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
                    {structure.indexes.map((idx) => (
                      <div key={idx.name} className="px-4 py-2 flex items-center justify-between gap-2 text-caption">
                        <span className="font-mono-code font-medium text-[var(--text-primary)]">{idx.name}</span>
                        <div className="flex items-center gap-2">
                          <span className="font-mono-code text-[var(--text-muted)]">
                            ({idx.columns.join(", ")}) · {idx.isPrimary ? "PRIMARY" : idx.isUnique ? "UNIQUE" : idx.indexType || "INDEX"}
                          </span>
                          {!connection.readOnly && !idx.isPrimary && (
                            <button
                              type="button"
                              onClick={() =>
                                setPendingDdl({
                                  label: `删除索引 ${idx.name}`,
                                  sql: buildDropIndexSql(connection.engine, selectedObject.schema, selectedObject.name, idx.name),
                                  kind: "ddl",
                                })
                              }
                              className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--status-err)] cursor-pointer"
                              aria-label={`删除索引 ${idx.name}`}
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {structure.foreignKeys.length > 0 && (
                <section
                  className="rounded-[var(--radius-md)] border overflow-hidden"
                  style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                >
                  <div className="px-4 py-2 border-b text-body-sm font-semibold" style={{ borderColor: "var(--border-subtle)" }}>
                    外键 ({structure.foreignKeys.length})
                  </div>
                  <div className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
                    {structure.foreignKeys.map((fk) => (
                      <div key={fk.name} className="px-4 py-2 flex items-center justify-between gap-2 text-caption font-mono-code">
                        <span className="text-[var(--text-primary)]">{fk.name}</span>
                        <button
                          type="button"
                          onClick={() =>
                            onSelectObject(
                              {
                                name: fk.referencedTable,
                                objectType: "table",
                                schema: selectedObject.schema ?? null,
                                database: selectedObject.database ?? connection.database ?? null,
                              },
                              "structure"
                            )
                          }
                          className="text-[var(--accent-cyan)] hover:underline inline-flex items-center gap-1 cursor-pointer"
                        >
                          ({fk.columns.join(", ")}) → {fk.referencedTable}({fk.referencedColumns.join(", ")})
                          <ArrowUpRight className="w-3 h-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {structure.ddl && (
                <section
                  className="rounded-[var(--radius-md)] border p-4 space-y-2"
                  style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-body-sm font-semibold">建表 DDL</span>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard.writeText(structure.ddl || "");
                        setCopiedKey("ddl");
                        window.setTimeout(() => setCopiedKey(null), 1400);
                      }}
                      className="rw-btn py-1 px-2 text-caption"
                    >
                      {copiedKey === "ddl" ? <Check className="w-3 h-3 text-[var(--status-ok)]" /> : <Copy className="w-3 h-3" />}
                      复制 DDL
                    </button>
                  </div>
                  <pre
                    className="p-3 rounded-[var(--radius-sm)] border font-mono-code text-caption whitespace-pre-wrap selectable overflow-auto"
                    style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--code-border)", color: "var(--code-text)" }}
                  >
                    {structure.ddl}
                  </pre>
                </section>
              )}

              {/* Danger Zone */}
              {!connection.readOnly && selectedObject.objectType === "table" && (
                <section
                  className="rounded-[var(--radius-md)] border p-4 space-y-3"
                  style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--status-err-soft)" }}
                >
                  <div className="text-body-sm font-semibold text-[var(--status-err)]">表维护与危险操作</div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <input
                      type="text"
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      placeholder="新表名"
                      className="rw-input py-1 px-2.5 text-caption font-mono-code w-[200px]"
                    />
                    <button
                      type="button"
                      disabled={!renameDraft.trim() || renameDraft.trim() === selectedObject.name}
                      onClick={() =>
                        setPendingDdl({
                          label: `重命名表 ${selectedObject.name} → ${renameDraft.trim()}`,
                          sql: buildRenameTableSql(connection.engine, selectedObject.schema, selectedObject.name, renameDraft),
                          kind: "rename",
                        })
                      }
                      className="rw-btn py-1 px-2.5 text-caption"
                    >
                      重命名表
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setPendingDdl({
                          label: `清空表 ${selectedObject.name}`,
                          sql: buildTruncateTableSql(connection.engine, selectedObject.schema, selectedObject.name),
                          kind: "ddl",
                        })
                      }
                      className="rw-btn py-1 px-2.5 text-caption text-[var(--status-warn)]"
                    >
                      清空表 (TRUNCATE)
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setPendingDdl({
                          label: `删除表 ${selectedObject.name}`,
                          sql: buildDropTableSql(connection.engine, selectedObject.schema, selectedObject.name),
                          kind: "drop",
                        })
                      }
                      className="rw-btn rw-btn-danger py-1 px-2.5 text-caption"
                    >
                      删除表 (DROP TABLE)
                    </button>
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      )}

      {/* Cell Right-Click Context Menu */}
      {contextMenu && data && (
        <div
          className="fixed w-[216px] rounded-[var(--radius-md)] border p-1.5 z-50 space-y-0.5 text-caption"
          style={{
            left: `${contextMenu.x}px`,
            top: `${contextMenu.y}px`,
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-default)",
            boxShadow: "var(--shadow-popover)",
          }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={() => {
              openInspectorForCell(contextMenu.rowIdx, contextMenu.colIdx);
              setContextMenu(null);
            }}
            className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer flex items-center gap-2"
          >
            <PanelRightOpen className="w-3 h-3 text-[var(--accent-primary)]" />
            查看单元格 / 整行详情
          </button>
          {fkMap.has(contextMenu.colName) && contextMenu.value !== null && contextMenu.value !== undefined && (
            <button
              type="button"
              onClick={() => {
                jumpForeignKey(contextMenu.colName, contextMenu.value);
                setContextMenu(null);
              }}
              className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] text-[var(--accent-cyan)] cursor-pointer flex items-center gap-2"
            >
              <ArrowUpRight className="w-3 h-3" />
              跳转关联外键行
            </button>
          )}
          <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />
          {contextMenu.value === null || contextMenu.value === undefined ? (
            <button
              type="button"
              onClick={() => applyQuickFilter(contextMenu.colName, "IS NULL", "")}
              className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              筛选 {contextMenu.colName} IS NULL
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={() => applyQuickFilter(contextMenu.colName, "=", String(contextMenu.value))}
                className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer truncate"
              >
                筛选 = {formatCellPreview(contextMenu.value)}
              </button>
              <button
                type="button"
                onClick={() => applyQuickFilter(contextMenu.colName, "!=", String(contextMenu.value))}
                className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer truncate"
              >
                筛选 != {formatCellPreview(contextMenu.value)}
              </button>
              <button
                type="button"
                onClick={() => applyQuickFilter(contextMenu.colName, "LIKE", String(contextMenu.value))}
                className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer truncate"
              >
                筛选 LIKE %{formatCellPreview(contextMenu.value)}%
              </button>
            </>
          )}
          <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(formatCellPreview(contextMenu.value));
              setContextMenu(null);
            }}
            className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            复制单元格值
          </button>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(formatRowAsJson(data.columns, data.rows[contextMenu.rowIdx]));
              setContextMenu(null);
            }}
            className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            复制整行 (JSON)
          </button>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(
                formatRowAsInsert(connection.engine, selectedObject.schema, selectedObject.name, data.columns, data.rows[contextMenu.rowIdx])
              );
              setContextMenu(null);
            }}
            className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            复制整行 (SQL INSERT)
          </button>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(formatRowAsCsv(data.rows[contextMenu.rowIdx]));
              setContextMenu(null);
            }}
            className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            复制整行 (CSV)
          </button>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(displayColumns.map((c) => c.name).join(", "));
              setContextMenu(null);
            }}
            className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            复制全部列名
          </button>
          {!connection.readOnly && pkCols.length > 0 && (
            <>
              <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />
              <button
                type="button"
                onClick={() => {
                  handleCloneRowToDraft(contextMenu.rowIdx);
                  setContextMenu(null);
                }}
                className="w-full px-2 py-1 rounded text-left hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                克隆为新行
              </button>
              <button
                type="button"
                onClick={() => {
                  stageCellEdit(contextMenu.rowIdx, contextMenu.colName, null);
                  setContextMenu(null);
                }}
                className="w-full px-2 py-1 rounded text-left hover:bg-[var(--status-warn-soft)] text-[var(--status-warn)] cursor-pointer"
              >
                设为 NULL
              </button>
            </>
          )}
        </div>
      )}

      {/* SQL Update Preview Modal */}
      <SqlPreviewModal
        open={showSqlPreview}
        statements={previewUpdateStatements}
        busy={savingEdits}
        onClose={() => setShowSqlPreview(false)}
        onConfirm={() => void handleSaveEdits()}
      />

      {/* Batch Delete Confirmation Modal */}
      <SqlPreviewModal
        open={Boolean(batchDeletePreview)}
        title={`确认批量删除 ${batchDeletePreview?.length ?? 0} 行记录`}
        statements={batchDeleteStatements}
        busy={savingEdits}
        onClose={() => setBatchDeletePreview(null)}
        onConfirm={() => void handleConfirmBatchDelete()}
      />

      {/* Import CSV / TSV / JSON Modal */}
      <TableImportModal
        open={showImport}
        connection={connection}
        targetObject={selectedObject}
        structure={structure}
        onClose={() => setShowImport(false)}
        onImported={() => void loadTable()}
      />
    </div>
  );
}
