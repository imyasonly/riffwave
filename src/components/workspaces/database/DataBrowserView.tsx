import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  KeyRound,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Save,
  Table2,
  Trash2,
} from "lucide-react";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  DbConnectionProfileDto,
  DbExportFormat,
  DbObjectSummaryDto,
  DbQueryResultDto,
  DbSchemaTreeDto,
  DbTableStructureDto,
  RedisKeyDetailDto,
  RedisScanResultDto,
} from "@/types/riffwave";
import { formatCellPreview } from "./engineMeta";

interface DataBrowserViewProps {
  connection: DbConnectionProfileDto;
  schemaTree: DbSchemaTreeDto | null;
  selectedObject: DbObjectSummaryDto | null;
  onSelectObject: (obj: DbObjectSummaryDto) => void;
  onNotify: (kind: "success" | "info" | "warn" | "error", title: string, detail?: string) => void;
}

export function DataBrowserView(props: DataBrowserViewProps) {
  if (props.connection.engine === "redis") {
    return <RedisBrowserView {...props} />;
  }
  if (props.connection.engine === "mongodb") {
    return <MongoBrowserView {...props} />;
  }
  return <SqlTableBrowserView {...props} />;
}

/* ==================== 1. SQL Table Data & Structure Browser ==================== */

function SqlTableBrowserView({
  connection,
  schemaTree,
  selectedObject,
  onSelectObject,
  onNotify,
}: DataBrowserViewProps) {
  const [subMode, setSubMode] = useState<"data" | "structure">("data");
  const [pageSize, setPageSize] = useState(100);
  const [offset, setOffset] = useState(0);
  const [orderBy, setOrderBy] = useState<string | null>(null);
  const [orderDir, setOrderDir] = useState<"asc" | "desc">("asc");
  const [filterDraft, setFilterDraft] = useState("");
  const [activeFilter, setActiveFilter] = useState("");
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<DbQueryResultDto | null>(null);
  const [structure, setStructure] = useState<DbTableStructureDto | null>(null);
  const [editingCell, setEditingCell] = useState<{ rowIdx: number; colIdx: number; value: string } | null>(null);
  const [pendingEdits, setPendingEdits] = useState<Record<string, { rowIdx: number; col: string; value: string }>>({});
  const [savingEdits, setSavingEdits] = useState(false);
  const [confirmDeleteRowIdx, setConfirmDeleteRowIdx] = useState<number | null>(null);
  const [copiedDdl, setCopiedDdl] = useState(false);
  const [addingRow, setAddingRow] = useState(false);
  const [newRowDraft, setNewRowDraft] = useState<Record<string, string>>({});

  // Auto-select first table if none picked yet
  useEffect(() => {
    if (selectedObject || !schemaTree) return;
    for (const db of schemaTree.databases) {
      for (const sc of db.schemas) {
        if (sc.tables.length > 0) {
          onSelectObject(sc.tables[0]);
          return;
        }
      }
    }
  }, [schemaTree, selectedObject, onSelectObject]);

  const loadTable = useCallback(async () => {
    if (!selectedObject) return;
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
      setData(rowsRes);
      if (structRes) setStructure(structRes);
      setPendingEdits({});
      setEditingCell(null);
      setConfirmDeleteRowIdx(null);
    } catch (err) {
      onNotify("error", "加载表数据失败", err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [activeFilter, connection.database, connection.id, offset, onNotify, orderBy, orderDir, pageSize, selectedObject]);

  useEffect(() => {
    void loadTable();
  }, [loadTable]);

  useEffect(() => {
    setOffset(0);
    setOrderBy(null);
    setFilterDraft("");
    setActiveFilter("");
  }, [selectedObject?.name, selectedObject?.database, selectedObject?.schema]);

  const pkCols = useMemo(
    () => structure?.columns.filter((c) => c.isPrimaryKey).map((c) => c.name) ?? [],
    [structure]
  );

  const rowPkObject = (rowIdx: number): Record<string, unknown> | null => {
    if (!data || pkCols.length === 0) return null;
    const row = data.rows[rowIdx];
    const pk: Record<string, unknown> = {};
    for (const colName of pkCols) {
      const idx = data.columns.findIndex((c) => c.name === colName);
      if (idx === -1) return null;
      pk[colName] = row[idx];
    }
    return pk;
  };

  const handleSaveEdits = async () => {
    if (!selectedObject || !data) return;
    const editsByRow = new Map<number, Record<string, unknown>>();
    for (const item of Object.values(pendingEdits)) {
      const map = editsByRow.get(item.rowIdx) ?? {};
      map[item.col] = item.value === "NULL" ? null : item.value;
      editsByRow.set(item.rowIdx, map);
    }
    setSavingEdits(true);
    try {
      for (const [rIdx, changes] of editsByRow.entries()) {
        const pk = rowPkObject(rIdx);
        if (!pk) {
          throw new Error("当前表无主键，无法执行安全行级更新，请改用 SQL 控制台。");
        }
        await riffwaveApi.dbMutateRow(
          connection.id,
          selectedObject.name,
          { op: "update", primary_key: pk, changes },
          { database: selectedObject.database ?? null, schema: selectedObject.schema ?? null }
        );
      }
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

  const handleExport = async (format: DbExportFormat) => {
    if (!data || !selectedObject) return;
    const text = await riffwaveApi.dbExportResult(data, format, connection.engine, selectedObject.name);
    await navigator.clipboard.writeText(text);
    onNotify("success", `已导出 ${selectedObject.name} 为 ${format.toUpperCase()} 并复制到剪贴板`);
  };

  if (!selectedObject) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-2">
        <Table2 className="w-6 h-6 text-[var(--text-muted)]" />
        <div className="text-body-sm font-medium text-[var(--text-primary)]">
          从左侧对象浏览器选择一张表或视图
        </div>
        <div className="text-caption text-[var(--text-muted)]">
          支持分页浏览、WHERE 过滤、双击内联编辑、索引/外键结构与 DDL 复制
        </div>
      </div>
    );
  }

  const editCount = Object.keys(pendingEdits).length;

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* Header Toolbar */}
      <div
        className="px-3.5 py-2 border-b flex items-center justify-between gap-2 flex-wrap shrink-0"
        style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          <span className="font-mono-code text-body-sm font-semibold text-[var(--text-primary)] truncate">
            {selectedObject.schema ? `${selectedObject.schema}.` : ""}
            {selectedObject.name}
          </span>
          <div className="inline-flex items-center gap-0.5 p-0.5 rounded-[var(--radius-xs)] border" style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}>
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
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          {subMode === "data" && (
            <>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  setOffset(0);
                  setActiveFilter(filterDraft);
                }}
                className="flex items-center gap-1"
              >
                <input
                  type="text"
                  value={filterDraft}
                  onChange={(e) => setFilterDraft(e.target.value)}
                  placeholder="WHERE 条件，如 id > 10"
                  className="rw-input py-1 px-2 text-caption font-mono-code w-[180px]"
                />
                <button type="submit" className="rw-btn py-1 px-2 text-caption">
                  筛选
                </button>
              </form>
              {!connection.readOnly && (
                <button
                  type="button"
                  onClick={() => setAddingRow((v) => !v)}
                  className="rw-btn py-1 px-2 text-caption"
                >
                  <Plus className="w-3 h-3" />
                  新增行
                </button>
              )}
              {data && (
                <button type="button" onClick={() => void handleExport("csv")} className="rw-btn py-1 px-2 text-caption">
                  <Download className="w-3 h-3" />
                  CSV
                </button>
              )}
            </>
          )}
          <button type="button" onClick={() => void loadTable()} disabled={loading} className="rw-btn py-1 px-2 text-caption">
            <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {/* Pending Inline Edit Bar */}
      {editCount > 0 && (
        <div
          className="px-3.5 py-2 border-b flex items-center justify-between gap-2 shrink-0"
          style={{ backgroundColor: "var(--accent-primary-soft)", borderColor: "var(--accent-primary)" }}
        >
          <span className="text-footnote font-medium text-[var(--text-primary)]">
            已暂存 {editCount} 处单元格修改
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={savingEdits}
              onClick={() => void handleSaveEdits()}
              className="rw-btn rw-btn-primary py-1 px-2.5 text-caption"
            >
              {savingEdits ? <Loader2 className="w-3 h-3 animate-spin" /> : <Save className="w-3 h-3" />}
              提交修改
            </button>
            <button type="button" onClick={() => setPendingEdits({})} className="rw-btn py-1 px-2 text-caption">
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
                <span className="text-micro font-mono-code text-[var(--text-muted)] block">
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
          <div className="flex-1 min-h-0 overflow-auto rw-scroll" style={{ overscrollBehavior: "contain" }}>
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
                    <th scope="col" className="py-1.5 px-2 w-10 text-center">#</th>
                    {data.columns.map((col) => {
                      const isPk = pkCols.includes(col.name);
                      const sorted = orderBy === col.name;
                      return (
                        <th
                          key={col.name}
                          scope="col"
                          aria-sort={sorted ? (orderDir === "asc" ? "ascending" : "descending") : undefined}
                          className="p-0 border-l font-medium"
                          style={{ borderColor: "var(--border-subtle)" }}
                        >
                          <button
                            type="button"
                            aria-description="Sortable"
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
                            <span className="font-mono-code text-[var(--text-primary)] flex items-center gap-1">
                              {isPk && <KeyRound className="w-3 h-3 text-[var(--accent-primary)]" />}
                              {col.name}
                            </span>
                            {sorted && (orderDir === "asc" ? <ArrowUp className="w-3 h-3" /> : <ArrowDown className="w-3 h-3" />)}
                          </button>
                        </th>
                      );
                    })}
                    {!connection.readOnly && pkCols.length > 0 && (
                      <th scope="col" className="py-1.5 px-2.5 border-l font-medium" style={{ borderColor: "var(--border-subtle)" }}>
                        操作
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {data.rows.map((row, rIdx) => (
                    <tr
                      key={rIdx}
                      className="border-b last:border-b-0 hover:bg-[var(--bg-hover)] text-caption"
                      style={{ borderColor: "var(--border-subtle)" }}
                    >
                      <td className="py-1 px-2 text-center font-mono-code tabular-nums text-[var(--text-muted)]">
                        {offset + rIdx + 1}
                      </td>
                      {row.map((cell, cIdx) => {
                        const colName = data.columns[cIdx]?.name || "";
                        const editKey = `${rIdx}:${colName}`;
                        const staged = pendingEdits[editKey];
                        const isEditing = editingCell?.rowIdx === rIdx && editingCell?.colIdx === cIdx;
                        const displayVal = staged ? staged.value : formatCellPreview(cell);
                        const isNull = !staged && (cell === null || cell === undefined);
                        return (
                          <td
                            key={cIdx}
                            onDoubleClick={() => {
                              if (connection.readOnly || pkCols.length === 0) return;
                              setEditingCell({
                                rowIdx: rIdx,
                                colIdx: cIdx,
                                value: staged ? staged.value : isNull ? "NULL" : displayVal,
                              });
                            }}
                            className="py-1 px-2.5 border-l font-mono-code tabular-nums max-w-[260px] truncate selectable"
                            style={{
                              borderColor: "var(--border-subtle)",
                              backgroundColor: staged ? "var(--accent-primary-soft)" : undefined,
                              color: isNull ? "var(--text-muted)" : "var(--text-primary)",
                            }}
                          >
                            {isEditing ? (
                              <input
                                autoFocus
                                type="text"
                                value={editingCell.value}
                                onChange={(e) => setEditingCell({ ...editingCell, value: e.target.value })}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") {
                                    setPendingEdits((prev) => ({
                                      ...prev,
                                      [editKey]: { rowIdx: rIdx, col: colName, value: editingCell.value },
                                    }));
                                    setEditingCell(null);
                                  } else if (e.key === "Escape") {
                                    setEditingCell(null);
                                  }
                                }}
                                onBlur={() => {
                                  setPendingEdits((prev) => ({
                                    ...prev,
                                    [editKey]: { rowIdx: rIdx, col: colName, value: editingCell.value },
                                  }));
                                  setEditingCell(null);
                                }}
                                className="rw-input py-0 px-1 text-caption w-full font-mono-code"
                              />
                            ) : isNull ? (
                              <span className="px-1 rounded text-micro" style={{ backgroundColor: "var(--bg-inset)" }}>
                                NULL
                              </span>
                            ) : (
                              displayVal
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
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteRowIdx(rIdx)}
                              className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--status-err)] cursor-pointer"
                              aria-label="删除当前行"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          {/* Pagination Footer */}
          <div
            className="px-3.5 py-1.5 border-t flex items-center justify-between gap-2 text-caption shrink-0"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div className="flex items-center gap-2 font-mono-code tabular-nums text-[var(--text-muted)]">
              <span>
                第 {offset + 1}–{offset + (data?.rows.length ?? 0)} 行
                {typeof data?.totalEstimate === "number" ? ` / 共 ${data.totalEstimate}` : ""}
              </span>
              {data && <span>· {data.durationMs} ms</span>}
            </div>
            <div className="flex items-center gap-1.5">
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
              <button
                type="button"
                disabled={offset === 0}
                onClick={() => setOffset((o) => Math.max(0, o - pageSize))}
                className="rw-btn py-0.5 px-2 text-caption"
                aria-label="上一页"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                disabled={!data?.truncated}
                onClick={() => setOffset((o) => o + pageSize)}
                className="rw-btn py-0.5 px-2 text-caption"
                aria-label="下一页"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </>
      ) : (
        <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-4 space-y-4">
          {!structure ? (
            <div className="py-10 text-center text-footnote text-[var(--text-muted)]">暂无结构信息</div>
          ) : (
            <>
              <section
                className="rounded-[var(--radius-md)] border overflow-hidden"
                style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
              >
                <div className="px-4 py-2 border-b text-body-sm font-semibold" style={{ borderColor: "var(--border-subtle)" }}>
                  字段定义 ({structure.columns.length})
                </div>
                <table className="w-full border-collapse text-left text-caption">
                  <thead>
                    <tr className="border-b text-[var(--text-muted)]" style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}>
                      <th scope="col" className="py-2 px-3">字段名</th>
                      <th scope="col" className="py-2 px-3">类型</th>
                      <th scope="col" className="py-2 px-3">键 / 约束</th>
                      <th scope="col" className="py-2 px-3">可空</th>
                      <th scope="col" className="py-2 px-3">默认值</th>
                      <th scope="col" className="py-2 px-3">注释</th>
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
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>

              {structure.indexes.length > 0 && (
                <section
                  className="rounded-[var(--radius-md)] border overflow-hidden"
                  style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                >
                  <div className="px-4 py-2 border-b text-body-sm font-semibold" style={{ borderColor: "var(--border-subtle)" }}>
                    索引 ({structure.indexes.length})
                  </div>
                  <div className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
                    {structure.indexes.map((idx) => (
                      <div key={idx.name} className="px-4 py-2 flex items-center justify-between text-caption">
                        <span className="font-mono-code font-medium text-[var(--text-primary)]">{idx.name}</span>
                        <span className="font-mono-code text-[var(--text-muted)]">
                          ({idx.columns.join(", ")}) · {idx.isPrimary ? "PRIMARY" : idx.isUnique ? "UNIQUE" : idx.indexType || "INDEX"}
                        </span>
                      </div>
                    ))}
                  </div>
                </section>
              )}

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
                      <div key={fk.name} className="px-4 py-2 flex items-center justify-between text-caption font-mono-code">
                        <span className="text-[var(--text-primary)]">{fk.name}</span>
                        <span className="text-[var(--text-muted)]">
                          ({fk.columns.join(", ")}) → {fk.referencedTable}({fk.referencedColumns.join(", ")})
                        </span>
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
                        setCopiedDdl(true);
                        window.setTimeout(() => setCopiedDdl(false), 1400);
                      }}
                      className="rw-btn py-1 px-2 text-caption"
                    >
                      {copiedDdl ? <Check className="w-3 h-3 text-[var(--status-ok)]" /> : <Copy className="w-3 h-3" />}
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
            </>
          )}
        </div>
      )}
    </div>
  );
}

/* ==================== 2. Redis Key Browser ==================== */

function RedisBrowserView({ connection, onNotify }: DataBrowserViewProps) {
  const [dbIndex, setDbIndex] = useState(0);
  const [pattern, setPattern] = useState("*");
  const [scanRes, setScanRes] = useState<RedisScanResultDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedKey, setSelectedKey] = useState<RedisKeyDetailDto | null>(null);
  const [editorVal, setEditorVal] = useState("");
  const [ttlDraft, setTtlDraft] = useState("-1");
  const [cmdDraft, setCmdDraft] = useState("");
  const [cmdOutput, setCmdOutput] = useState<string | null>(null);
  const [confirmDel, setConfirmDel] = useState(false);

  const scan = useCallback(async (cursor = "0", append = false) => {
    setLoading(true);
    try {
      const res = await riffwaveApi.dbRedisScanKeys(connection.id, dbIndex, pattern || "*", cursor, 100);
      setScanRes((prev) =>
        append && prev ? { ...res, keys: [...prev.keys, ...res.keys] } : res
      );
    } catch (err) {
      onNotify("error", "Redis SCAN 失败", err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [connection.id, dbIndex, onNotify, pattern]);

  useEffect(() => {
    void scan("0", false);
  }, [scan]);

  const openKey = async (key: string) => {
    setConfirmDel(false);
    try {
      const detail = await riffwaveApi.dbRedisGetKey(connection.id, dbIndex, key);
      setSelectedKey(detail);
      setEditorVal(
        typeof detail.value === "string" ? detail.value : JSON.stringify(detail.value, null, 2)
      );
      setTtlDraft(String(detail.ttl));
    } catch (err) {
      onNotify("error", "读取 Key 详情失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveKey = async () => {
    if (!selectedKey) return;
    try {
      const parsedVal =
        selectedKey.keyType === "string" ? editorVal : JSON.parse(editorVal);
      const ttlNum = Number.parseInt(ttlDraft, 10);
      await riffwaveApi.dbRedisSetKey(connection.id, {
        dbIndex,
        key: selectedKey.key,
        keyType: selectedKey.keyType as "string" | "hash" | "list" | "set" | "zset",
        value: parsedVal,
        ttl: Number.isFinite(ttlNum) && ttlNum > 0 ? ttlNum : null,
      });
      onNotify("success", `已保存 Redis Key: ${selectedKey.key}`);
      await openKey(selectedKey.key);
    } catch (err) {
      onNotify("error", "保存 Redis Key 失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleRunCmd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cmdDraft.trim()) return;
    try {
      const res = await riffwaveApi.dbRedisExec(connection.id, dbIndex, cmdDraft.trim());
      setCmdOutput(typeof res === "string" ? res : JSON.stringify(res, null, 2));
    } catch (err) {
      setCmdOutput(`ERR: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      <div
        className="px-3.5 py-2 border-b flex items-center gap-2 flex-wrap shrink-0"
        style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
      >
        <select
          value={dbIndex}
          onChange={(e) => setDbIndex(Number(e.target.value))}
          className="rw-input py-1 px-2 text-caption font-mono-code"
        >
          {Array.from({ length: 16 }, (_, i) => (
            <option key={i} value={i}>
              db{i}
            </option>
          ))}
        </select>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void scan("0", false);
          }}
          className="flex items-center gap-1.5 flex-1 max-w-[360px]"
        >
          <input
            type="text"
            value={pattern}
            onChange={(e) => setPattern(e.target.value)}
            placeholder="MATCH 模式，如 user:*"
            className="rw-input flex-1 py-1 px-2 text-caption font-mono-code"
          />
          <button type="submit" disabled={loading} className="rw-btn py-1 px-2.5 text-caption">
            <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
            SCAN
          </button>
        </form>
        {typeof scanRes?.totalDbKeys === "number" && (
          <span className="text-caption font-mono-code tabular-nums text-[var(--text-muted)]">
            共 {scanRes.totalDbKeys} 个 Key
          </span>
        )}
      </div>

      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* Keys List */}
        <div className="w-[300px] border-r overflow-y-auto rw-scroll p-2 space-y-1 shrink-0" style={{ borderColor: "var(--border-subtle)" }}>
          {(scanRes?.keys ?? []).map((k) => {
            const active = selectedKey?.key === k.key;
            return (
              <button
                key={k.key}
                type="button"
                onClick={() => void openKey(k.key)}
                className="w-full text-left px-2.5 py-1.5 rounded-[var(--radius-xs)] border hover:bg-[var(--bg-hover)] cursor-pointer flex items-center justify-between gap-2"
                style={{
                  backgroundColor: active ? "var(--bg-selected)" : "transparent",
                  borderColor: active ? "var(--border-default)" : "transparent",
                }}
              >
                <span className="font-mono-code text-caption text-[var(--text-primary)] truncate">{k.key}</span>
                <span className="flex items-center gap-1 shrink-0">
                  <span className="rw-badge text-micro font-mono-code uppercase" style={{ backgroundColor: "var(--bg-inset)", color: "var(--accent-cyan)" }}>
                    {k.keyType}
                  </span>
                </span>
              </button>
            );
          })}
          {scanRes && !scanRes.finished && (
            <button
              type="button"
              onClick={() => void scan(scanRes.cursor, true)}
              className="rw-btn w-full justify-center py-1 text-caption mt-2"
            >
              继续加载更多
            </button>
          )}
        </div>

        {/* Inspector + Quick Command */}
        <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
          <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-4 space-y-3">
            {!selectedKey ? (
              <div className="py-12 text-center text-footnote text-[var(--text-muted)]">
                选择左侧 Key 查看或编辑内容
              </div>
            ) : (
              <>
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="min-w-0">
                    <div className="font-mono-code text-body-sm font-semibold text-[var(--text-primary)] truncate selectable">
                      {selectedKey.key}
                    </div>
                    <div className="text-micro font-mono-code text-[var(--text-muted)]">
                      type={selectedKey.keyType} · encoding={selectedKey.encoding || "—"}
                      {selectedKey.memoryBytes ? ` · ${selectedKey.memoryBytes} B` : ""}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      value={ttlDraft}
                      onChange={(e) => setTtlDraft(e.target.value)}
                      className="rw-input w-[84px] py-1 px-2 text-caption font-mono-code tabular-nums"
                      title="TTL 秒（-1 永不过期）"
                    />
                    {!connection.readOnly && (
                      <>
                        <button type="button" onClick={() => void handleSaveKey()} className="rw-btn rw-btn-primary py-1 px-2.5 text-caption">
                          <Save className="w-3 h-3" />
                          保存
                        </button>
                        {confirmDel ? (
                          <button
                            type="button"
                            onClick={() => {
                              void riffwaveApi
                                .dbRedisDeleteKey(connection.id, dbIndex, selectedKey.key)
                                .then(() => {
                                  setSelectedKey(null);
                                  void scan("0", false);
                                });
                            }}
                            className="rw-btn rw-btn-danger py-1 px-2 text-caption"
                          >
                            确认删除
                          </button>
                        ) : (
                          <button type="button" onClick={() => setConfirmDel(true)} className="rw-btn py-1 px-2 text-caption text-[var(--status-err)]">
                            <Trash2 className="w-3 h-3" />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
                <textarea
                  value={editorVal}
                  onChange={(e) => setEditorVal(e.target.value)}
                  readOnly={connection.readOnly}
                  className="rw-input w-full min-h-[260px] font-mono-code text-caption p-3 leading-relaxed"
                />
              </>
            )}
          </div>

          {/* Quick Redis Command Bar */}
          <div className="p-3 border-t space-y-2 shrink-0" style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}>
            <form onSubmit={(e) => void handleRunCmd(e)} className="flex items-center gap-2">
              <input
                type="text"
                value={cmdDraft}
                onChange={(e) => setCmdDraft(e.target.value)}
                placeholder="输入 Redis 命令，如 GET mykey 或 PING"
                className="rw-input flex-1 py-1.5 px-2.5 text-caption font-mono-code"
              />
              <button type="submit" className="rw-btn rw-btn-primary py-1.5 px-3 text-caption">
                <Play className="w-3 h-3" />
                执行
              </button>
            </form>
            {cmdOutput && (
              <pre
                className="m-0 p-2 rounded-[var(--radius-xs)] border font-mono-code text-caption max-h-[100px] overflow-auto rw-scroll selectable"
                style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--code-border)", color: "var(--code-text)" }}
              >
                {cmdOutput}
              </pre>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ==================== 3. MongoDB Collection Browser ==================== */

function MongoBrowserView({ connection, selectedObject, onNotify }: DataBrowserViewProps) {
  const [filterJson, setFilterJson] = useState("{}");
  const [sortJson, setSortJson] = useState("{}");
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<DbQueryResultDto | null>(null);
  const [viewMode, setViewMode] = useState<"json" | "table">("json");

  const runFind = useCallback(async () => {
    if (!selectedObject) return;
    let filter: Record<string, unknown> = {};
    let sort: Record<string, unknown> = {};
    try {
      filter = JSON.parse(filterJson || "{}");
      sort = JSON.parse(sortJson || "{}");
    } catch {
      onNotify("warn", "Filter / Sort 必须是合法 JSON 对象");
      return;
    }
    setLoading(true);
    try {
      const res = await riffwaveApi.dbMongoQuery(connection.id, {
        database: selectedObject.database || connection.database || "test",
        collection: selectedObject.name,
        operation: "find",
        filter,
        sort,
        limit: 50,
        skip: 0,
      });
      setData(res);
    } catch (err) {
      onNotify("error", "MongoDB 查询失败", err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [connection.database, connection.id, filterJson, onNotify, selectedObject, sortJson]);

  useEffect(() => {
    void runFind();
  }, [runFind]);

  if (!selectedObject) {
    return (
      <div className="flex-1 flex items-center justify-center text-footnote text-[var(--text-muted)]">
        从左侧对象浏览器选择一个集合 (Collection)
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      <div
        className="px-3.5 py-2 border-b flex items-center gap-2 flex-wrap shrink-0"
        style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
      >
        <span className="font-mono-code text-body-sm font-semibold text-[var(--text-primary)]">
          {selectedObject.database}.{selectedObject.name}
        </span>
        <input
          type="text"
          value={filterJson}
          onChange={(e) => setFilterJson(e.target.value)}
          placeholder='Filter JSON, 如 {"status":"active"}'
          className="rw-input py-1 px-2 text-caption font-mono-code flex-1 min-w-[160px]"
        />
        <input
          type="text"
          value={sortJson}
          onChange={(e) => setSortJson(e.target.value)}
          placeholder='Sort JSON, 如 {"_id":-1}'
          className="rw-input py-1 px-2 text-caption font-mono-code w-[140px]"
        />
        <button type="button" onClick={() => void runFind()} disabled={loading} className="rw-btn rw-btn-primary py-1 px-2.5 text-caption">
          {loading ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
          查询
        </button>
        <button
          type="button"
          onClick={() => setViewMode((m) => (m === "json" ? "table" : "json"))}
          className="rw-btn py-1 px-2 text-caption"
        >
          {viewMode === "json" ? "表格视图" : "JSON 视图"}
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-auto rw-scroll p-4 space-y-2.5">
        {!data || data.rows.length === 0 ? (
          <div className="py-10 text-center text-footnote text-[var(--text-muted)]">无匹配文档</div>
        ) : viewMode === "json" ? (
          data.rows.map((row, idx) => {
            const obj = Object.fromEntries(data.columns.map((c, i) => [c.name, row[i] ?? null]));
            return (
              <pre
                key={idx}
                className="m-0 p-3 rounded-[var(--radius-sm)] border font-mono-code text-caption selectable overflow-auto"
                style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--code-border)", color: "var(--code-text)" }}
              >
                {JSON.stringify(obj, null, 2)}
              </pre>
            );
          })
        ) : (
          <table className="w-full border-collapse text-left text-caption min-w-max">
            <thead>
              <tr className="border-b text-[var(--text-muted)]" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}>
                {data.columns.map((c) => (
                  <th key={c.name} scope="col" className="py-1.5 px-2.5 font-mono-code">
                    {c.name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.rows.map((row, rIdx) => (
                <tr key={rIdx} className="border-b last:border-b-0" style={{ borderColor: "var(--border-subtle)" }}>
                  {row.map((val, cIdx) => (
                    <td key={cIdx} className="py-1 px-2.5 font-mono-code max-w-[260px] truncate selectable">
                      {formatCellPreview(val)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
