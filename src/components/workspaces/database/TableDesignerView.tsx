import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  KeyRound,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
} from "lucide-react";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  DbConnectionProfileDto,
  DbEngine,
  DbObjectSummaryDto,
  DbSchemaTreeDto,
  DbTableStructureDto,
} from "@/types/riffwave";
import {
  buildAddColumnSql,
  buildAddForeignKeySql,
  buildCreateIndexSql,
  buildDropColumnSql,
  buildDropForeignKeySql,
  buildDropIndexSql,
  buildDropTableSql,
  buildModifyColumnSql,
  buildRenameTableSql,
  buildTableCommentSql,
  buildTruncateTableSql,
} from "./sqlUtils";

interface TableDesignerViewProps {
  connection: DbConnectionProfileDto;
  schemaTree: DbSchemaTreeDto | null;
  target: DbObjectSummaryDto;
  onSaved: () => void;
  onDuplicateTable?: (obj: DbObjectSummaryDto) => void;
  onDropped?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onNotify: (kind: "success" | "info" | "warn" | "error", title: string, detail?: string) => void;
}

type DesignerTab = "fields" | "indexes" | "fks" | "options" | "sql";

interface DraftField {
  id: string;
  origName: string | null;
  name: string;
  dataType: string;
  nullable: boolean;
  isPrimaryKey: boolean;
  isUnique: boolean;
  defaultValue: string;
  comment: string;
  deleted: boolean;
}

interface DraftIndex {
  id: string;
  isNew: boolean;
  isPrimary: boolean;
  origName: string | null;
  name: string;
  columns: string[];
  isUnique: boolean;
  indexType: string;
  deleted: boolean;
}

interface DraftFk {
  id: string;
  isNew: boolean;
  origName: string | null;
  name: string;
  columns: string[];
  referencedTable: string;
  referencedColumns: string[];
  onDelete: string;
  onUpdate: string;
  deleted: boolean;
}

function getCommonTypes(engine: DbEngine): string[] {
  if (engine === "sqlite") return ["INTEGER", "TEXT", "REAL", "BLOB", "NUMERIC", "BOOLEAN", "DATETIME"];
  if (engine === "mysql" || engine === "mariadb") {
    return ["BIGINT", "INT", "VARCHAR(255)", "VARCHAR(64)", "TEXT", "LONGTEXT", "TINYINT(1)", "DECIMAL(12,2)", "DATETIME", "TIMESTAMP", "DATE", "JSON", "BLOB"];
  }
  if (engine === "mssql") {
    return ["BIGINT", "INT", "NVARCHAR(255)", "NVARCHAR(MAX)", "BIT", "DECIMAL(12,2)", "DATETIME2", "DATE", "UNIQUEIDENTIFIER", "VARBINARY(MAX)"];
  }
  if (engine === "clickhouse") {
    return ["UInt64", "Int64", "Int32", "String", "Float64", "Bool", "DateTime", "Date", "UUID"];
  }
  return ["BIGINT", "INTEGER", "TEXT", "VARCHAR(255)", "BOOLEAN", "NUMERIC(12,2)", "TIMESTAMPTZ", "TIMESTAMP", "DATE", "JSONB", "UUID", "BYTEA"];
}

export function TableDesignerView({
  connection,
  schemaTree,
  target,
  onSaved,
  onDuplicateTable,
  onDropped,
  onDirtyChange,
  onNotify,
}: TableDesignerViewProps) {
  const [subTab, setSubTab] = useState<DesignerTab>("fields");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [orig, setOrig] = useState<DbTableStructureDto | null>(null);
  const [fields, setFields] = useState<DraftField[]>([]);
  const [indexes, setIndexes] = useState<DraftIndex[]>([]);
  const [fks, setFks] = useState<DraftFk[]>([]);
  const [tableNameDraft, setTableNameDraft] = useState(target.name);
  const [tableCommentDraft, setTableCommentDraft] = useState("");
  const [refColsCache, setRefColsCache] = useState<Record<string, string[]>>({});
  const [copiedSql, setCopiedSql] = useState(false);
  const [dropConfirm, setDropConfirm] = useState("");
  const [showDropBox, setShowDropBox] = useState(false);

  const typeList = useMemo(() => getCommonTypes(connection.engine), [connection.engine]);

  const availableTables = useMemo(() => {
    const out: string[] = [];
    if (!schemaTree) return out;
    for (const db of schemaTree.databases) {
      for (const sc of db.schemas) {
        for (const t of sc.tables) {
          if (!out.includes(t.name)) out.push(t.name);
        }
      }
    }
    return out;
  }, [schemaTree]);

  const hydrateFromStructure = useCallback((st: DbTableStructureDto) => {
    setOrig(st);
    setTableNameDraft(st.table);
    setTableCommentDraft("");
    setFields(
      st.columns.map((c, idx) => ({
        id: `f-${idx}-${c.name}`,
        origName: c.name,
        name: c.name,
        dataType: c.dataType,
        nullable: c.nullable,
        isPrimaryKey: c.isPrimaryKey,
        isUnique: c.isUnique,
        defaultValue: c.defaultValue ?? "",
        comment: c.comment ?? "",
        deleted: false,
      }))
    );
    setIndexes(
      st.indexes.map((ix, idx) => ({
        id: `ix-${idx}-${ix.name}`,
        isNew: false,
        isPrimary: ix.isPrimary,
        origName: ix.name,
        name: ix.name,
        columns: [...ix.columns],
        isUnique: ix.isUnique,
        indexType: ix.indexType ?? "BTREE",
        deleted: false,
      }))
    );
    setFks(
      st.foreignKeys.map((fk, idx) => ({
        id: `fk-${idx}-${fk.name}`,
        isNew: false,
        origName: fk.name,
        name: fk.name,
        columns: [...fk.columns],
        referencedTable: fk.referencedTable,
        referencedColumns: [...fk.referencedColumns],
        onDelete: fk.onDelete ?? "NO ACTION",
        onUpdate: fk.onUpdate ?? "NO ACTION",
        deleted: false,
      }))
    );
  }, []);

  const loadStructure = useCallback(async () => {
    setLoading(true);
    try {
      const st = await riffwaveApi.dbDescribeTable(connection.id, target.name, {
        database: target.database ?? connection.database ?? null,
        schema: target.schema ?? null,
      });
      hydrateFromStructure(st);
    } catch (err) {
      onNotify("error", "加载表设计结构失败", err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [connection.database, connection.id, hydrateFromStructure, onNotify, target.database, target.name, target.schema]);

  useEffect(() => {
    void loadStructure();
  }, [loadStructure]);

  const loadRefCols = useCallback(
    async (tableName: string) => {
      if (!tableName || refColsCache[tableName]) return;
      try {
        const st = await riffwaveApi.dbDescribeTable(connection.id, tableName, {
          database: target.database ?? connection.database ?? null,
          schema: target.schema ?? null,
        });
        setRefColsCache((prev) => ({ ...prev, [tableName]: st.columns.map((c) => c.name) }));
      } catch {
        // ignore
      }
    },
    [connection.database, connection.id, refColsCache, target.database, target.schema]
  );

  // Compute live diff SQL statements
  const pendingStatements = useMemo(() => {
    if (!orig) return [];
    const stmts: string[] = [];
    const schema = target.schema ?? orig.schema ?? null;
    const baseTable = orig.table;

    // 1. Dropped FKs first
    for (const fk of fks) {
      if (!fk.isNew && fk.deleted && fk.origName) {
        stmts.push(buildDropForeignKeySql(connection.engine, schema, baseTable, fk.origName));
      }
    }
    // 2. Dropped / modified indexes
    for (const ix of indexes) {
      if (!ix.isNew && ix.deleted && !ix.isPrimary && ix.origName) {
        stmts.push(buildDropIndexSql(connection.engine, schema, baseTable, ix.origName));
      }
    }
    // 3. Dropped columns
    for (const f of fields) {
      if (f.origName && f.deleted) {
        stmts.push(buildDropColumnSql(connection.engine, schema, baseTable, f.origName));
      }
    }
    // 4. Modified columns
    for (const f of fields) {
      if (!f.origName || f.deleted) continue;
      const prevCol = orig.columns.find((c) => c.name === f.origName);
      if (!prevCol) continue;
      const changed =
        prevCol.name !== f.name.trim() ||
        prevCol.dataType !== f.dataType.trim() ||
        prevCol.nullable !== f.nullable ||
        (prevCol.defaultValue ?? "").trim() !== f.defaultValue.trim() ||
        (prevCol.comment ?? "").trim() !== f.comment.trim();
      if (changed) {
        stmts.push(
          ...buildModifyColumnSql(connection.engine, schema, baseTable, prevCol, {
            name: f.name.trim(),
            dataType: f.dataType.trim(),
            nullable: f.nullable,
            defaultValue: f.defaultValue.trim() || null,
            comment: f.comment.trim() || null,
          })
        );
      }
    }
    // 5. Added columns
    for (const f of fields) {
      if (!f.origName && !f.deleted && f.name.trim()) {
        stmts.push(
          buildAddColumnSql(connection.engine, schema, baseTable, {
            name: f.name.trim(),
            dataType: f.dataType.trim() || "TEXT",
            nullable: f.nullable,
            defaultValue: f.defaultValue.trim(),
          })
        );
      }
    }
    // 6. Added indexes
    for (const ix of indexes) {
      if (ix.isNew && !ix.deleted && ix.name.trim() && ix.columns.length > 0) {
        stmts.push(
          buildCreateIndexSql(connection.engine, schema, baseTable, {
            name: ix.name.trim(),
            columns: ix.columns,
            unique: ix.isUnique,
          })
        );
      }
    }
    // 7. Added foreign keys
    for (const fk of fks) {
      if (fk.isNew && !fk.deleted && fk.columns.length > 0 && fk.referencedTable && fk.referencedColumns.length > 0) {
        stmts.push(
          buildAddForeignKeySql(connection.engine, schema, baseTable, {
            name: fk.name.trim() || `fk_${baseTable}_${fk.columns[0]}`,
            columns: fk.columns,
            referencedTable: fk.referencedTable,
            referencedColumns: fk.referencedColumns,
            onDelete: fk.onDelete,
            onUpdate: fk.onUpdate,
          })
        );
      }
    }
    // 8. Table comment
    if (tableCommentDraft.trim()) {
      stmts.push(buildTableCommentSql(connection.engine, schema, baseTable, tableCommentDraft));
    }
    // 9. Table rename (always last!)
    if (tableNameDraft.trim() && tableNameDraft.trim() !== orig.table) {
      stmts.push(buildRenameTableSql(connection.engine, schema, baseTable, tableNameDraft.trim()));
    }
    return stmts;
  }, [connection.engine, fields, fks, indexes, orig, tableCommentDraft, tableNameDraft, target.schema]);

  const isDirty = pendingStatements.length > 0;
  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  const handleSave = useCallback(async () => {
    if (connection.readOnly || pendingStatements.length === 0 || saving) return;
    setSaving(true);
    try {
      for (const sql of pendingStatements) {
        await riffwaveApi.dbExecuteQuery(connection.id, sql, {
          database: target.database ?? connection.database ?? null,
          maxRows: 1,
        });
      }
      onNotify("success", `已保存表设计 (${pendingStatements.length} 条 DDL)`);
      onSaved();
      await loadStructure();
    } catch (err) {
      onNotify("error", "保存表设计失败", err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [connection.database, connection.id, connection.readOnly, loadStructure, onNotify, onSaved, pendingStatements, saving, target.database]);

  // Ctrl+S shortcut
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && isDirty) {
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleSave, isDirty]);

  const moveField = (idx: number, dir: -1 | 1) => {
    setFields((prev) => {
      const next = [...prev];
      const to = idx + dir;
      if (to < 0 || to >= next.length) return prev;
      [next[idx], next[to]] = [next[to], next[idx]];
      return next;
    });
  };

  const runDangerSql = async (label: string, sql: string, isDrop = false) => {
    if (connection.readOnly) return;
    try {
      await riffwaveApi.dbExecuteQuery(connection.id, sql, {
        database: target.database ?? connection.database ?? null,
        maxRows: 1,
      });
      onNotify("success", `${label}成功`);
      onSaved();
      if (isDrop) onDropped?.();
      else await loadStructure();
    } catch (err) {
      onNotify("error", `${label}失败`, err instanceof Error ? err.message : String(err));
    }
  };

  if (loading && !orig) {
    return (
      <div className="flex-1 flex items-center justify-center gap-2 text-footnote text-[var(--text-muted)]">
        <Loader2 className="w-4 h-4 animate-spin text-[var(--accent-primary)]" />
        <span>正在读取表结构设计…</span>
      </div>
    );
  }

  const activeColNames = fields.filter((f) => !f.deleted && f.name.trim()).map((f) => f.name.trim());

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* Designer Top Bar */}
      <div
        className="px-3.5 py-2 border-b flex items-center justify-between gap-2 flex-wrap shrink-0"
        style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-1 p-0.5 rounded-[var(--radius-xs)] border" style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}>
          {(
            [
              { id: "fields", label: `字段 (${fields.filter((f) => !f.deleted).length})` },
              { id: "indexes", label: `索引 (${indexes.filter((i) => !i.deleted).length})` },
              { id: "fks", label: `外键 (${fks.filter((f) => !f.deleted).length})` },
              { id: "options", label: "选项" },
              { id: "sql", label: `SQL 预览${pendingStatements.length ? ` (${pendingStatements.length})` : ""}` },
            ] as Array<{ id: DesignerTab; label: string }>
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setSubTab(t.id)}
              className="px-2.5 py-1 rounded-[var(--radius-xs)] text-caption cursor-pointer"
              style={{
                backgroundColor: subTab === t.id ? "var(--bg-selected)" : "transparent",
                color: subTab === t.id ? "var(--text-primary)" : "var(--text-muted)",
                fontWeight: subTab === t.id ? 600 : 500,
              }}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1.5">
          {!connection.readOnly && isDirty && (
            <>
              <button type="button" onClick={() => orig && hydrateFromStructure(orig)} className="rw-btn py-1 px-2 text-caption">
                <RotateCcw className="w-3 h-3" />
                放弃修改
              </button>
              <button type="button" disabled={saving} onClick={() => void handleSave()} className="rw-btn rw-btn-primary py-1 px-3 text-caption">
                {saving ? <Loader2 className="w-3 h-3 animate-spin" /> : <Save className="w-3 h-3" />}
                保存设计 ({pendingStatements.length})
              </button>
            </>
          )}
          <button type="button" onClick={() => void loadStructure()} disabled={loading} className="rw-btn py-1 px-2 text-caption" title="重新读取表结构">
            <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {/* Tab Body */}
      <div className="flex-1 min-h-0 overflow-auto rw-scroll p-4 space-y-3">
        {subTab === "fields" && (
          <section className="rounded-[var(--radius-md)] border overflow-hidden" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}>
            <div className="px-3.5 py-2 border-b flex items-center justify-between" style={{ borderColor: "var(--border-subtle)" }}>
              <span className="text-caption font-semibold text-[var(--text-primary)]">
                字段列表 · {target.schema ? `${target.schema}.` : ""}{target.name}
              </span>
              {!connection.readOnly && (
                <button
                  type="button"
                  onClick={() =>
                    setFields((prev) => [
                      ...prev,
                      {
                        id: `new-${Date.now()}`,
                        origName: null,
                        name: "",
                        dataType: typeList[2] ?? "TEXT",
                        nullable: true,
                        isPrimaryKey: false,
                        isUnique: false,
                        defaultValue: "",
                        comment: "",
                        deleted: false,
                      },
                    ])
                  }
                  className="rw-btn py-1 px-2.5 text-caption"
                >
                  <Plus className="w-3 h-3" />
                  添加字段
                </button>
              )}
            </div>
            <div className="overflow-x-auto rw-scroll-x">
              <table className="w-full border-collapse text-left text-caption min-w-[780px]">
                <thead>
                  <tr className="border-b text-[var(--text-muted)]" style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}>
                    <th className="py-2 px-2 w-14">状态</th>
                    <th className="py-2 px-2 w-12">排序</th>
                    <th className="py-2 px-2">字段名</th>
                    <th className="py-2 px-2 w-[156px]">数据类型</th>
                    <th className="py-2 px-2 text-center w-12">非空</th>
                    <th className="py-2 px-2 text-center w-10">主键</th>
                    <th className="py-2 px-2 w-[140px]">默认值</th>
                    <th className="py-2 px-2 w-[180px]">注释</th>
                    {!connection.readOnly && <th className="py-2 px-2 w-12 text-center">操作</th>}
                  </tr>
                </thead>
                <tbody>
                  {fields.map((f, idx) => {
                    const prevCol = f.origName ? orig?.columns.find((c) => c.name === f.origName) : null;
                    const modified =
                      prevCol &&
                      !f.deleted &&
                      (prevCol.name !== f.name.trim() ||
                        prevCol.dataType !== f.dataType.trim() ||
                        prevCol.nullable !== f.nullable ||
                        (prevCol.defaultValue ?? "").trim() !== f.defaultValue.trim() ||
                        (prevCol.comment ?? "").trim() !== f.comment.trim());
                    return (
                      <tr
                        key={f.id}
                        className="border-b last:border-b-0"
                        style={{
                          borderColor: "var(--border-subtle)",
                          backgroundColor: f.deleted
                            ? "var(--status-err-soft)"
                            : !f.origName
                              ? "var(--status-ok-soft)"
                              : modified
                                ? "var(--accent-primary-soft)"
                                : undefined,
                          opacity: f.deleted ? 0.65 : 1,
                        }}
                      >
                        <td className="py-1.5 px-2 text-micro font-mono-code">
                          {f.deleted ? (
                            <span style={{ color: "var(--status-err)" }}>删除</span>
                          ) : !f.origName ? (
                            <span style={{ color: "var(--status-ok)" }}>新增</span>
                          ) : modified ? (
                            <span style={{ color: "var(--accent-primary)" }}>修改</span>
                          ) : (
                            <span className="text-[var(--text-muted)]">—</span>
                          )}
                        </td>
                        <td className="py-1.5 px-2">
                          <div className="inline-flex items-center gap-0.5">
                            <button type="button" disabled={idx === 0} onClick={() => moveField(idx, -1)} className="p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] disabled:opacity-30 cursor-pointer">
                              <ArrowUp className="w-3 h-3" />
                            </button>
                            <button type="button" disabled={idx === fields.length - 1} onClick={() => moveField(idx, 1)} className="p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] disabled:opacity-30 cursor-pointer">
                              <ArrowDown className="w-3 h-3" />
                            </button>
                          </div>
                        </td>
                        <td className="py-1.5 px-2">
                          <input
                            type="text"
                            disabled={connection.readOnly || f.deleted}
                            value={f.name}
                            onChange={(e) => setFields((prev) => prev.map((x) => (x.id === f.id ? { ...x, name: e.target.value } : x)))}
                            className="rw-input w-full py-1 px-2 text-caption font-mono-code"
                          />
                        </td>
                        <td className="py-1.5 px-2">
                          <input
                            list={`rw-des-types-${connection.engine}`}
                            disabled={connection.readOnly || f.deleted}
                            value={f.dataType}
                            onChange={(e) => setFields((prev) => prev.map((x) => (x.id === f.id ? { ...x, dataType: e.target.value } : x)))}
                            className="rw-input w-full py-1 px-2 text-caption font-mono-code"
                          />
                        </td>
                        <td className="py-1.5 px-2 text-center">
                          <input
                            type="checkbox"
                            disabled={connection.readOnly || f.deleted || f.isPrimaryKey}
                            checked={!f.nullable}
                            onChange={(e) => setFields((prev) => prev.map((x) => (x.id === f.id ? { ...x, nullable: !e.target.checked } : x)))}
                          />
                        </td>
                        <td className="py-1.5 px-2 text-center">
                          {f.isPrimaryKey ? <KeyRound className="w-3.5 h-3.5 text-[var(--accent-primary)] mx-auto" /> : <span className="text-[var(--text-muted)]">—</span>}
                        </td>
                        <td className="py-1.5 px-2">
                          <input
                            type="text"
                            disabled={connection.readOnly || f.deleted}
                            value={f.defaultValue}
                            placeholder="NULL"
                            onChange={(e) => setFields((prev) => prev.map((x) => (x.id === f.id ? { ...x, defaultValue: e.target.value } : x)))}
                            className="rw-input w-full py-1 px-2 text-caption font-mono-code"
                          />
                        </td>
                        <td className="py-1.5 px-2">
                          <input
                            type="text"
                            disabled={connection.readOnly || f.deleted}
                            value={f.comment}
                            placeholder="字段注释"
                            onChange={(e) => setFields((prev) => prev.map((x) => (x.id === f.id ? { ...x, comment: e.target.value } : x)))}
                            className="rw-input w-full py-1 px-2 text-caption"
                          />
                        </td>
                        {!connection.readOnly && (
                          <td className="py-1.5 px-2 text-center">
                            {!f.isPrimaryKey && (
                              <button
                                type="button"
                                onClick={() =>
                                  setFields((prev) =>
                                    f.origName
                                      ? prev.map((x) => (x.id === f.id ? { ...x, deleted: !x.deleted } : x))
                                      : prev.filter((x) => x.id !== f.id)
                                  )
                                }
                                className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--status-err)] cursor-pointer"
                                title={f.deleted ? "恢复字段" : "删除字段"}
                              >
                                {f.deleted ? <RotateCcw className="w-3.5 h-3.5" /> : <Trash2 className="w-3.5 h-3.5" />}
                              </button>
                            )}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <datalist id={`rw-des-types-${connection.engine}`}>
                {typeList.map((t) => <option key={t} value={t} />)}
              </datalist>
            </div>
          </section>
        )}

        {subTab === "indexes" && (
          <section className="rounded-[var(--radius-md)] border overflow-hidden" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}>
            <div className="px-3.5 py-2 border-b flex items-center justify-between" style={{ borderColor: "var(--border-subtle)" }}>
              <span className="text-caption font-semibold">索引设计</span>
              {!connection.readOnly && (
                <button
                  type="button"
                  onClick={() =>
                    setIndexes((prev) => [
                      ...prev,
                      {
                        id: `ix-new-${Date.now()}`,
                        isNew: true,
                        isPrimary: false,
                        origName: null,
                        name: `idx_${target.name}_${prev.length + 1}`,
                        columns: activeColNames.slice(0, 1),
                        isUnique: false,
                        indexType: "BTREE",
                        deleted: false,
                      },
                    ])
                  }
                  className="rw-btn py-1 px-2.5 text-caption"
                >
                  <Plus className="w-3 h-3" />
                  新建索引
                </button>
              )}
            </div>
            <div className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
              {indexes.length === 0 ? (
                <div className="py-8 text-center text-caption text-[var(--text-muted)]">暂无索引</div>
              ) : (
                indexes.map((ix) => (
                  <div
                    key={ix.id}
                    className="p-3 flex items-center gap-3 flex-wrap text-caption"
                    style={{
                      backgroundColor: ix.deleted ? "var(--status-err-soft)" : ix.isNew ? "var(--status-ok-soft)" : undefined,
                      opacity: ix.deleted ? 0.65 : 1,
                    }}
                  >
                    <input
                      type="text"
                      disabled={!ix.isNew || connection.readOnly}
                      value={ix.name}
                      onChange={(e) => setIndexes((prev) => prev.map((x) => (x.id === ix.id ? { ...x, name: e.target.value } : x)))}
                      className="rw-input py-1 px-2 font-mono-code w-[200px]"
                    />
                    <div className="flex items-center gap-1 flex-wrap flex-1 min-w-[200px]">
                      {ix.isNew ? (
                        activeColNames.map((cn) => {
                          const checked = ix.columns.includes(cn);
                          return (
                            <label
                              key={cn}
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-micro font-mono-code cursor-pointer"
                              style={{
                                borderColor: checked ? "var(--accent-primary)" : "var(--border-subtle)",
                                backgroundColor: checked ? "var(--accent-primary-soft)" : "var(--bg-inset)",
                              }}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) =>
                                  setIndexes((prev) =>
                                    prev.map((x) =>
                                      x.id === ix.id
                                        ? { ...x, columns: e.target.checked ? [...x.columns, cn] : x.columns.filter((c) => c !== cn) }
                                        : x
                                    )
                                  )
                                }
                              />
                              {cn}
                            </label>
                          );
                        })
                      ) : (
                        <span className="font-mono-code text-[var(--text-secondary)]">({ix.columns.join(", ")})</span>
                      )}
                    </div>
                    <label className="inline-flex items-center gap-1 text-micro cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={!ix.isNew || connection.readOnly}
                        checked={ix.isUnique}
                        onChange={(e) => setIndexes((prev) => prev.map((x) => (x.id === ix.id ? { ...x, isUnique: e.target.checked } : x)))}
                      />
                      UNIQUE
                    </label>
                    <span className="text-micro font-mono-code text-[var(--text-muted)]">
                      {ix.isPrimary ? "PRIMARY" : ix.indexType || "BTREE"}
                    </span>
                    {!connection.readOnly && !ix.isPrimary && (
                      <button
                        type="button"
                        onClick={() =>
                          setIndexes((prev) =>
                            ix.isNew
                              ? prev.filter((x) => x.id !== ix.id)
                              : prev.map((x) => (x.id === ix.id ? { ...x, deleted: !x.deleted } : x))
                          )
                        }
                        className="p-1 text-[var(--text-muted)] hover:text-[var(--status-err)] cursor-pointer"
                      >
                        {ix.deleted ? <RotateCcw className="w-3.5 h-3.5" /> : <Trash2 className="w-3.5 h-3.5" />}
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
          </section>
        )}

        {subTab === "fks" && (
          <section className="rounded-[var(--radius-md)] border overflow-hidden" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}>
            <div className="px-3.5 py-2 border-b flex items-center justify-between" style={{ borderColor: "var(--border-subtle)" }}>
              <span className="text-caption font-semibold flex items-center gap-1.5">
                <Link2 className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />
                外键约束设计
              </span>
              {!connection.readOnly && (
                <button
                  type="button"
                  onClick={() => {
                    const refTable = availableTables.find((t) => t !== target.name) ?? "";
                    if (refTable) void loadRefCols(refTable);
                    setFks((prev) => [
                      ...prev,
                      {
                        id: `fk-new-${Date.now()}`,
                        isNew: true,
                        origName: null,
                        name: `fk_${target.name}_${prev.length + 1}`,
                        columns: activeColNames.slice(0, 1),
                        referencedTable: refTable,
                        referencedColumns: ["id"],
                        onDelete: "NO ACTION",
                        onUpdate: "NO ACTION",
                        deleted: false,
                      },
                    ]);
                  }}
                  className="rw-btn py-1 px-2.5 text-caption"
                >
                  <Plus className="w-3 h-3" />
                  新建外键
                </button>
              )}
            </div>
            <div className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
              {fks.length === 0 ? (
                <div className="py-8 text-center text-caption text-[var(--text-muted)]">暂无外键约束</div>
              ) : (
                fks.map((fk) => (
                  <div
                    key={fk.id}
                    className="p-3 flex items-center gap-2 flex-wrap text-caption"
                    style={{
                      backgroundColor: fk.deleted ? "var(--status-err-soft)" : fk.isNew ? "var(--status-ok-soft)" : undefined,
                      opacity: fk.deleted ? 0.65 : 1,
                    }}
                  >
                    <input
                      type="text"
                      disabled={!fk.isNew || connection.readOnly}
                      value={fk.name}
                      onChange={(e) => setFks((prev) => prev.map((x) => (x.id === fk.id ? { ...x, name: e.target.value } : x)))}
                      className="rw-input py-1 px-2 font-mono-code w-[160px]"
                    />
                    <select
                      disabled={!fk.isNew || connection.readOnly}
                      value={fk.columns[0] ?? ""}
                      onChange={(e) => setFks((prev) => prev.map((x) => (x.id === fk.id ? { ...x, columns: [e.target.value] } : x)))}
                      className="rw-input py-1 px-2 font-mono-code"
                    >
                      {activeColNames.map((cn) => <option key={cn} value={cn}>{cn}</option>)}
                    </select>
                    <span className="text-[var(--text-muted)]">→</span>
                    <select
                      disabled={!fk.isNew || connection.readOnly}
                      value={fk.referencedTable}
                      onChange={(e) => {
                        const nt = e.target.value;
                        void loadRefCols(nt);
                        setFks((prev) => prev.map((x) => (x.id === fk.id ? { ...x, referencedTable: nt } : x)));
                      }}
                      className="rw-input py-1 px-2 font-mono-code"
                    >
                      {availableTables.map((t) => <option key={t} value={t}>{t}</option>)}
                    </select>
                    <select
                      disabled={!fk.isNew || connection.readOnly}
                      value={fk.referencedColumns[0] ?? ""}
                      onChange={(e) => setFks((prev) => prev.map((x) => (x.id === fk.id ? { ...x, referencedColumns: [e.target.value] } : x)))}
                      className="rw-input py-1 px-2 font-mono-code"
                    >
                      {(refColsCache[fk.referencedTable] ?? fk.referencedColumns).map((c) => (
                        <option key={c} value={c}>{c}</option>
                      ))}
                    </select>
                    <select
                      disabled={!fk.isNew || connection.readOnly}
                      value={fk.onDelete}
                      onChange={(e) => setFks((prev) => prev.map((x) => (x.id === fk.id ? { ...x, onDelete: e.target.value } : x)))}
                      className="rw-input py-1 px-1.5 text-micro font-mono-code"
                    >
                      <option value="NO ACTION">DEL: NO ACTION</option>
                      <option value="CASCADE">DEL: CASCADE</option>
                      <option value="SET NULL">DEL: SET NULL</option>
                      <option value="RESTRICT">DEL: RESTRICT</option>
                    </select>
                    {!connection.readOnly && (
                      <button
                        type="button"
                        onClick={() =>
                          setFks((prev) =>
                            fk.isNew
                              ? prev.filter((x) => x.id !== fk.id)
                              : prev.map((x) => (x.id === fk.id ? { ...x, deleted: !x.deleted } : x))
                          )
                        }
                        className="p-1 text-[var(--text-muted)] hover:text-[var(--status-err)] cursor-pointer ml-auto"
                      >
                        {fk.deleted ? <RotateCcw className="w-3.5 h-3.5" /> : <Trash2 className="w-3.5 h-3.5" />}
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
          </section>
        )}

        {subTab === "options" && (
          <div className="space-y-4 max-w-[680px]">
            <section className="rounded-[var(--radius-md)] border p-4 space-y-3" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}>
              <div className="text-body-sm font-semibold">表属性与维护</div>
              <label className="block space-y-1">
                <span className="text-caption text-[var(--text-muted)]">表名（修改后将在保存时执行 RENAME）</span>
                <input
                  type="text"
                  disabled={connection.readOnly}
                  value={tableNameDraft}
                  onChange={(e) => setTableNameDraft(e.target.value)}
                  className="rw-input w-full py-1.5 px-2.5 font-mono-code text-footnote"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-caption text-[var(--text-muted)]">表注释（保存时更新 COMMENT）</span>
                <input
                  type="text"
                  disabled={connection.readOnly}
                  value={tableCommentDraft}
                  onChange={(e) => setTableCommentDraft(e.target.value)}
                  placeholder="可选：填写表用途说明"
                  className="rw-input w-full py-1.5 px-2.5 text-footnote"
                />
              </label>
              <div className="text-caption text-[var(--text-muted)] font-mono-code">
                预估行数：{orig?.rowEstimate ?? "—"} · 字段数：{orig?.columns.length ?? 0} · 索引数：{orig?.indexes.length ?? 0}
              </div>
            </section>

            {!connection.readOnly && (
              <section className="rounded-[var(--radius-md)] border p-4 space-y-3" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--status-err-soft)" }}>
                <div className="text-body-sm font-semibold text-[var(--status-err)]">危险操作</div>
                <div className="flex items-center gap-2 flex-wrap">
                  {onDuplicateTable && (
                    <button type="button" onClick={() => onDuplicateTable(target)} className="rw-btn py-1 px-2.5 text-caption">
                      <Copy className="w-3 h-3" />
                      复制表
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void runDangerSql("清空表", buildTruncateTableSql(connection.engine, target.schema, target.name))}
                    className="rw-btn py-1 px-2.5 text-caption text-[var(--status-warn)]"
                  >
                    清空表 (TRUNCATE)
                  </button>
                  <button type="button" onClick={() => setShowDropBox((v) => !v)} className="rw-btn rw-btn-danger py-1 px-2.5 text-caption">
                    删除表 (DROP TABLE)
                  </button>
                </div>
                {showDropBox && (
                  <div className="flex items-center gap-2 pt-2 border-t" style={{ borderColor: "var(--border-subtle)" }}>
                    <input
                      type="text"
                      value={dropConfirm}
                      onChange={(e) => setDropConfirm(e.target.value)}
                      placeholder={`输入 ${target.name} 确认永久删除`}
                      className="rw-input py-1 px-2 font-mono-code text-caption flex-1"
                    />
                    <button
                      type="button"
                      disabled={dropConfirm.trim() !== target.name}
                      onClick={() => void runDangerSql("删除表", buildDropTableSql(connection.engine, target.schema, target.name), true)}
                      className="rw-btn rw-btn-danger py-1 px-3 text-caption"
                    >
                      确认删除
                    </button>
                  </div>
                )}
              </section>
            )}
          </div>
        )}

        {subTab === "sql" && (
          <section className="rounded-[var(--radius-md)] border p-4 space-y-3" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}>
            <div className="flex items-center justify-between gap-2">
              <span className="text-body-sm font-semibold">
                {pendingStatements.length > 0 ? `待执行变更 DDL (${pendingStatements.length} 条)` : "当前完整建表 DDL"}
              </span>
              <button
                type="button"
                onClick={() => {
                  const text = pendingStatements.length > 0 ? pendingStatements.join("\n\n") : orig?.ddl ?? "";
                  void navigator.clipboard.writeText(text);
                  setCopiedSql(true);
                  window.setTimeout(() => setCopiedSql(false), 1400);
                }}
                className="rw-btn py-1 px-2 text-caption"
              >
                {copiedSql ? <Check className="w-3 h-3 text-[var(--status-ok)]" /> : <Copy className="w-3 h-3" />}
                复制 SQL
              </button>
            </div>
            <pre
              className="m-0 p-3 rounded-[var(--radius-sm)] border font-mono-code text-caption whitespace-pre-wrap selectable overflow-auto"
              style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--code-border)", color: "var(--code-text)" }}
            >
              {pendingStatements.length > 0
                ? pendingStatements.join("\n\n")
                : orig?.ddl || "-- 暂无变更，亦无返回的建表 DDL"}
            </pre>
          </section>
        )}
      </div>
    </div>
  );
}
