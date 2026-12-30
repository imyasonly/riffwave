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
import { useI18n } from "@/lib/i18n";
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
  const { tr } = useI18n();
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
      onNotify("error", tr("加载表设计结构失败", "Failed to load table design"), err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [connection.database, connection.id, hydrateFromStructure, onNotify, target.database, target.name, target.schema, tr]);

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
    // 8. Table comment (skip unsupported engines)
    if (tableCommentDraft.trim()) {
      const cmtSql = buildTableCommentSql(connection.engine, schema, baseTable, tableCommentDraft);
      if (cmtSql) stmts.push(cmtSql);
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

  const [confirmTruncate, setConfirmTruncate] = useState(false);

  const handleSave = useCallback(async () => {
    if (connection.readOnly || pendingStatements.length === 0 || saving) return;
    setSaving(true);
    let executedCount = 0;
    const renamedTo =
      orig && tableNameDraft.trim() && tableNameDraft.trim() !== orig.table
        ? tableNameDraft.trim()
        : null;
    try {
      for (const sql of pendingStatements) {
        await riffwaveApi.dbExecuteQuery(connection.id, sql, {
          database: target.database ?? connection.database ?? null,
          maxRows: 1,
        });
        executedCount += 1;
      }
      onNotify("success", tr(`已保存表设计 (${pendingStatements.length} 条 DDL)`, `Table design saved (${pendingStatements.length} DDL)`));
      onSaved();
      if (renamedTo) {
        // Reload using the new renamed table name instead of stale target.name
        const st = await riffwaveApi.dbDescribeTable(connection.id, renamedTo, {
          database: target.database ?? connection.database ?? null,
          schema: target.schema ?? null,
        });
        hydrateFromStructure(st);
      } else {
        await loadStructure();
      }
    } catch (err) {
      onNotify(
        "error",
        executedCount > 0
          ? tr(`保存部分中断（前 ${executedCount}/${pendingStatements.length} 条已执行）`, `Save partially failed (${executedCount}/${pendingStatements.length} executed)`)
          : tr("保存表设计失败", "Failed to save table design"),
        err instanceof Error ? err.message : String(err)
      );
      if (executedCount > 0) {
        await loadStructure();
      }
    } finally {
      setSaving(false);
    }
  }, [connection.database, connection.id, connection.readOnly, hydrateFromStructure, loadStructure, onNotify, onSaved, orig, pendingStatements, saving, tableNameDraft, target.database, target.schema, tr]);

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
      onNotify("success", tr(`${label}成功`, `${label} succeeded`));
      onSaved();
      if (isDrop) onDropped?.();
      else await loadStructure();
    } catch (err) {
      onNotify("error", tr(`${label}失败`, `${label} failed`), err instanceof Error ? err.message : String(err));
    }
  };

  if (loading && !orig) {
    return (
      <div className="flex-1 flex items-center justify-center gap-2 text-footnote text-[var(--text-muted)]">
        <Loader2 className="w-4 h-4 animate-spin text-[var(--accent-primary)]" />
        <span>{tr("正在读取表结构设计…", "Loading table designer…")}</span>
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
              { id: "fields", label: tr(`字段 (${fields.filter((f) => !f.deleted).length})`, `Fields (${fields.filter((f) => !f.deleted).length})`) },
              { id: "indexes", label: tr(`索引 (${indexes.filter((i) => !i.deleted).length})`, `Indexes (${indexes.filter((i) => !i.deleted).length})`) },
              { id: "fks", label: tr(`外键 (${fks.filter((f) => !f.deleted).length})`, `Foreign Keys (${fks.filter((f) => !f.deleted).length})`) },
              { id: "options", label: tr("选项", "Options") },
              { id: "sql", label: tr(`SQL 预览${pendingStatements.length ? ` (${pendingStatements.length})` : ""}`, `SQL Preview${pendingStatements.length ? ` (${pendingStatements.length})` : ""}`) },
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
                {tr("放弃修改", "Discard")}
              </button>
              <button type="button" disabled={saving} onClick={() => void handleSave()} className="rw-btn rw-btn-primary py-1 px-3 text-caption">
                {saving ? <Loader2 className="w-3 h-3 animate-spin" /> : <Save className="w-3 h-3" />}
                {tr(`保存设计 (${pendingStatements.length})`, `Save (${pendingStatements.length})`)}
              </button>
            </>
          )}
          <button type="button" onClick={() => void loadStructure()} disabled={loading} className="rw-btn py-1 px-2 text-caption" title={tr("重新读取表结构", "Reload table structure")}>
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
                {tr("字段列表", "Fields")} · {target.schema ? `${target.schema}.` : ""}{target.name}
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
                  {tr("添加字段", "Add Field")}
                </button>
              )}
            </div>
            <div className="overflow-x-auto rw-scroll-x">
              <table className="w-full border-collapse text-left text-caption min-w-[780px]">
                <thead>
                  <tr className="border-b text-[var(--text-muted)]" style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}>
                    <th className="py-2 px-2 w-14">{tr("状态", "State")}</th>
                    <th className="py-2 px-2 w-12">{tr("排序", "Order")}</th>
                    <th className="py-2 px-2">{tr("字段名", "Field Name")}</th>
                    <th className="py-2 px-2 w-[156px]">{tr("数据类型", "Data Type")}</th>
                    <th className="py-2 px-2 text-center w-12">{tr("非空", "Not Null")}</th>
                    <th className="py-2 px-2 text-center w-10">{tr("主键", "PK")}</th>
                    <th className="py-2 px-2 w-[140px]">{tr("默认值", "Default")}</th>
                    <th className="py-2 px-2 w-[180px]">{tr("注释", "Comment")}</th>
                    {!connection.readOnly && <th className="py-2 px-2 w-12 text-center">{tr("操作", "Action")}</th>}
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
                            <span style={{ color: "var(--status-err)" }}>{tr("删除", "Drop")}</span>
                          ) : !f.origName ? (
                            <span style={{ color: "var(--status-ok)" }}>{tr("新增", "Add")}</span>
                          ) : modified ? (
                            <span style={{ color: "var(--accent-primary)" }}>{tr("修改", "Edit")}</span>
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
                            placeholder={tr("字段注释", "Comment")}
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
                                title={f.deleted ? tr("恢复字段", "Restore field") : tr("删除字段", "Drop field")}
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
              <span className="text-caption font-semibold">{tr("索引设计", "Indexes")}</span>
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
                  {tr("新建索引", "New Index")}
                </button>
              )}
            </div>
            <div className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
              {indexes.length === 0 ? (
                <div className="py-8 text-center text-caption text-[var(--text-muted)]">{tr("暂无索引", "No indexes")}</div>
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
                {tr("外键约束设计", "Foreign Keys")}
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
                  {tr("新建外键", "New Foreign Key")}
                </button>
              )}
            </div>
            <div className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
              {fks.length === 0 ? (
                <div className="py-8 text-center text-caption text-[var(--text-muted)]">{tr("暂无外键约束", "No foreign keys")}</div>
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
              <div className="text-body-sm font-semibold">{tr("表属性与维护", "Table Properties & Maintenance")}</div>
              <label className="block space-y-1">
                <span className="text-caption text-[var(--text-muted)]">{tr("表名（修改后将在保存时执行 RENAME）", "Table Name (executes RENAME on save)")}</span>
                <input
                  type="text"
                  disabled={connection.readOnly}
                  value={tableNameDraft}
                  onChange={(e) => setTableNameDraft(e.target.value)}
                  className="rw-input w-full py-1.5 px-2.5 font-mono-code text-footnote"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-caption text-[var(--text-muted)]">{tr("表注释（保存时更新 COMMENT）", "Table Comment (updates COMMENT on save)")}</span>
                <input
                  type="text"
                  disabled={connection.readOnly}
                  value={tableCommentDraft}
                  onChange={(e) => setTableCommentDraft(e.target.value)}
                  placeholder={tr("可选：填写表用途说明", "Optional: describe table purpose")}
                  className="rw-input w-full py-1.5 px-2.5 text-footnote"
                />
              </label>
              <div className="text-caption text-[var(--text-muted)] font-mono-code">
                {tr(
                  `预估行数：${orig?.rowEstimate ?? "—"} · 字段数：${orig?.columns.length ?? 0} · 索引数：${orig?.indexes.length ?? 0}`,
                  `Est. Rows: ${orig?.rowEstimate ?? "—"} · Fields: ${orig?.columns.length ?? 0} · Indexes: ${orig?.indexes.length ?? 0}`
                )}
              </div>
            </section>

            {!connection.readOnly && (
              <section className="rounded-[var(--radius-md)] border p-4 space-y-3" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--status-err-soft)" }}>
                <div className="text-body-sm font-semibold text-[var(--status-err)]">{tr("危险操作", "Danger Zone")}</div>
                <div className="flex items-center gap-2 flex-wrap">
                  {onDuplicateTable && (
                    <button type="button" onClick={() => onDuplicateTable(target)} className="rw-btn py-1 px-2.5 text-caption">
                      <Copy className="w-3 h-3" />
                      {tr("复制表", "Duplicate Table")}
                    </button>
                  )}
                  {confirmTruncate ? (
                    <span className="inline-flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          setConfirmTruncate(false);
                          void runDangerSql(tr("清空表", "Truncate table"), buildTruncateTableSql(connection.engine, target.schema, target.name));
                        }}
                        className="rw-btn rw-btn-danger py-1 px-2.5 text-caption"
                      >
                        {tr("确认清空全部数据？", "Confirm truncate all rows?")}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmTruncate(false)}
                        className="rw-btn py-1 px-2 text-caption"
                      >
                        {tr("取消", "Cancel")}
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmTruncate(true)}
                      className="rw-btn py-1 px-2.5 text-caption text-[var(--status-warn)]"
                    >
                      {tr("清空表 (TRUNCATE)", "Truncate Table")}
                    </button>
                  )}
                  <button type="button" onClick={() => setShowDropBox((v) => !v)} className="rw-btn rw-btn-danger py-1 px-2.5 text-caption">
                    {tr("删除表 (DROP TABLE)", "Drop Table")}
                  </button>
                </div>
                {showDropBox && (
                  <div className="flex items-center gap-2 pt-2 border-t" style={{ borderColor: "var(--border-subtle)" }}>
                    <input
                      type="text"
                      value={dropConfirm}
                      onChange={(e) => setDropConfirm(e.target.value)}
                      placeholder={tr(`输入 ${target.name} 确认永久删除`, `Type ${target.name} to confirm permanent drop`)}
                      className="rw-input py-1 px-2 font-mono-code text-caption flex-1"
                    />
                    <button
                      type="button"
                      disabled={dropConfirm.trim() !== target.name}
                      onClick={() => void runDangerSql(tr("删除表", "Drop table"), buildDropTableSql(connection.engine, target.schema, target.name), true)}
                      className="rw-btn rw-btn-danger py-1 px-3 text-caption"
                    >
                      {tr("确认删除", "Confirm Drop")}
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
                {pendingStatements.length > 0
                  ? tr(`待执行变更 DDL (${pendingStatements.length} 条)`, `Pending DDL Changes (${pendingStatements.length})`)
                  : tr("当前完整建表 DDL", "Current Full Table DDL")}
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
                {tr("复制 SQL", "Copy SQL")}
              </button>
            </div>
            <pre
              className="m-0 p-3 rounded-[var(--radius-sm)] border font-mono-code text-caption whitespace-pre-wrap selectable overflow-auto"
              style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--code-border)", color: "var(--code-text)" }}
            >
              {pendingStatements.length > 0
                ? pendingStatements.join("\n\n")
                : orig?.ddl || tr("-- 暂无变更，亦无返回的建表 DDL", "-- No pending changes and no CREATE TABLE DDL returned")}
            </pre>
          </section>
        )}
      </div>
    </div>
  );
}
