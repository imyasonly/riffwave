import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Loader2, Play, Plus, Table2, Trash2, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  DbConnectionProfileDto,
  DbEngine,
  DbObjectSummaryDto,
} from "@/types/riffwave";
import { buildCreateTableSql, type CreateTableColumnDraft } from "./sqlUtils";

interface CreateTableModalProps {
  open: boolean;
  connection: DbConnectionProfileDto;
  schemas: string[];
  defaultDatabase?: string | null;
  onClose: () => void;
  onCreated: (obj: DbObjectSummaryDto) => void;
  onNotify: (kind: "success" | "info" | "warn" | "error", title: string, detail?: string) => void;
}

function getEngineColumnTypes(engine: DbEngine): string[] {
  if (engine === "sqlite") {
    return ["INTEGER", "TEXT", "REAL", "BLOB", "NUMERIC", "BOOLEAN", "DATETIME"];
  }
  if (engine === "mysql" || engine === "mariadb") {
    return [
      "BIGINT",
      "INT",
      "VARCHAR(255)",
      "VARCHAR(64)",
      "TEXT",
      "LONGTEXT",
      "TINYINT(1)",
      "DECIMAL(12,2)",
      "DATETIME",
      "TIMESTAMP",
      "DATE",
      "JSON",
      "BLOB",
    ];
  }
  if (engine === "mssql") {
    return [
      "BIGINT",
      "INT",
      "NVARCHAR(255)",
      "NVARCHAR(MAX)",
      "BIT",
      "DECIMAL(12,2)",
      "DATETIME2",
      "DATE",
      "UNIQUEIDENTIFIER",
      "VARBINARY(MAX)",
    ];
  }
  if (engine === "clickhouse") {
    return ["UInt64", "Int64", "Int32", "String", "Float64", "Bool", "DateTime", "Date", "UUID"];
  }
  return [
    "BIGINT",
    "INTEGER",
    "TEXT",
    "VARCHAR(255)",
    "BOOLEAN",
    "NUMERIC(12,2)",
    "TIMESTAMPTZ",
    "TIMESTAMP",
    "DATE",
    "JSONB",
    "UUID",
    "BYTEA",
  ];
}

function makeDefaultColumns(engine: DbEngine): CreateTableColumnDraft[] {
  const idType =
    engine === "sqlite"
      ? "INTEGER"
      : engine === "clickhouse"
        ? "UInt64"
        : "BIGINT";
  const tsType =
    engine === "postgres"
      ? "TIMESTAMPTZ"
      : engine === "mssql"
        ? "DATETIME2"
        : engine === "clickhouse"
          ? "DateTime"
          : "TIMESTAMP";
  return [
    {
      id: "col-id",
      name: "id",
      dataType: idType,
      primaryKey: true,
      nullable: false,
      unique: true,
      autoIncrement: engine !== "clickhouse",
      defaultValue: "",
    },
    {
      id: "col-name",
      name: "name",
      dataType: engine === "sqlite" ? "TEXT" : engine === "clickhouse" ? "String" : "VARCHAR(255)",
      primaryKey: false,
      nullable: false,
      unique: false,
      autoIncrement: false,
      defaultValue: "",
    },
    {
      id: "col-created",
      name: "created_at",
      dataType: tsType,
      primaryKey: false,
      nullable: false,
      unique: false,
      autoIncrement: false,
      defaultValue: engine === "clickhouse" ? "now()" : "CURRENT_TIMESTAMP",
    },
  ];
}

export function CreateTableModal({
  open,
  connection,
  schemas,
  defaultDatabase,
  onClose,
  onCreated,
  onNotify,
}: CreateTableModalProps) {
  const { tr } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  const [tableName, setTableName] = useState("");
  const [schema, setSchema] = useState("");
  const [columns, setColumns] = useState<CreateTableColumnDraft[]>(() => makeDefaultColumns(connection.engine));
  const [creating, setCreating] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  const typeOptions = useMemo(() => getEngineColumnTypes(connection.engine), [connection.engine]);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open) {
      setTableName("");
      const isDbAsSchema =
        connection.engine === "mysql" ||
        connection.engine === "mariadb" ||
        connection.engine === "clickhouse";
      setSchema(
        (isDbAsSchema && defaultDatabase)
          ? defaultDatabase
          : schemas[0] ??
              (connection.engine === "postgres"
                ? "public"
                : connection.engine === "sqlite"
                  ? "main"
                  : defaultDatabase ?? connection.database ?? "")
      );
      setColumns(makeDefaultColumns(connection.engine));
      setErrorMsg("");
      if (!dlg.open) dlg.showModal();
      requestAnimationFrame(() => nameRef.current?.focus());
    } else if (dlg.open) {
      dlg.close();
    }
  }, [connection.database, connection.engine, defaultDatabase, open, schemas]);

  const ddlPreview = useMemo(
    () => buildCreateTableSql(connection.engine, schema || null, tableName, columns),
    [columns, connection.engine, schema, tableName]
  );

  const moveColumn = (idx: number, dir: -1 | 1) => {
    setColumns((prev) => {
      const next = [...prev];
      const target = idx + dir;
      if (target < 0 || target >= next.length) return prev;
      [next[idx], next[target]] = [next[target], next[idx]];
      return next;
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    const cleanName = tableName.trim();
    if (!cleanName) {
      setErrorMsg(tr("请填写表名", "Table name is required"));
      return;
    }
    if (!columns.some((c) => c.name.trim())) {
      setErrorMsg(tr("请至少定义一个有效字段", "Define at least one valid column"));
      return;
    }
    setCreating(true);
    try {
      await riffwaveApi.dbExecuteQuery(connection.id, ddlPreview, {
        database: defaultDatabase ?? connection.database ?? null,
        maxRows: 1,
      });
      onNotify("success", tr(`已创建表 ${cleanName}`, `Table created: ${cleanName}`));
      onCreated({
        name: cleanName,
        objectType: "table",
        schema: schema || null,
        database: defaultDatabase ?? connection.database ?? null,
        rowEstimate: 0,
      });
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      onCancel={(e) => {
        e.preventDefault();
        if (!creating) onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current && !creating) onClose();
      }}
      className="rw-dialog w-[820px] max-w-[95vw] max-h-[86vh] p-0 rounded-[var(--radius-lg)] border overflow-hidden"
      style={{
        backgroundColor: "var(--bg-panel)",
        borderColor: "var(--border-default)",
        color: "var(--text-primary)",
      }}
    >
      <div
        className="px-5 py-3 border-b flex items-center justify-between gap-2 shrink-0"
        style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2">
          <Table2 className="w-4 h-4 text-[var(--accent-primary)]" />
          <span className="text-body-sm font-semibold">{tr("可视化新建数据表", "Create Table Visually")}</span>
          <span className="text-caption font-mono-code text-[var(--text-muted)]">
            {connection.name}
          </span>
        </div>
        <button
          type="button"
          disabled={creating}
          onClick={onClose}
          className="rw-btn rw-btn-ghost p-1"
          aria-label={tr("关闭新建表弹窗", "Close create table dialog")}
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col flex-1 min-h-0">
        <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-5 space-y-4">
          {errorMsg && (
            <div
              className="rounded-[var(--radius-sm)] border px-3 py-2 text-footnote"
              style={{
                backgroundColor: "var(--status-err-soft)",
                borderColor: "var(--status-err)",
                color: "var(--status-err)",
              }}
            >
              {errorMsg}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-[1fr_200px] gap-3">
            <label className="space-y-1 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                {tr("表名", "Table Name")} <span className="text-[var(--status-err)]">*</span>
              </span>
              <input
                ref={nameRef}
                type="text"
                value={tableName}
                onChange={(e) => setTableName(e.target.value)}
                placeholder={tr("例如：orders 或 user_profiles", "e.g., orders or user_profiles")}
                className="rw-input w-full font-mono-code"
              />
            </label>
            <label className="space-y-1 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                {tr("Schema / 库", "Schema / Database")}
              </span>
              {schemas.length > 0 ? (
                <select
                  value={schema}
                  onChange={(e) => setSchema(e.target.value)}
                  className="rw-input w-full font-mono-code"
                >
                  {schemas.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  value={schema}
                  onChange={(e) => setSchema(e.target.value)}
                  className="rw-input w-full font-mono-code"
                />
              )}
            </label>
          </div>

          <section
            className="rounded-[var(--radius-md)] border overflow-hidden"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
          >
            <div
              className="px-3.5 py-2 border-b flex items-center justify-between"
              style={{ borderColor: "var(--border-subtle)" }}
            >
              <span className="text-footnote font-semibold">{tr(`字段定义 (${columns.length})`, `Columns (${columns.length})`)}</span>
              <button
                type="button"
                onClick={() =>
                  setColumns((prev) => [
                    ...prev,
                    {
                      id: `col-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
                      name: "",
                      dataType: typeOptions[2] || "TEXT",
                      primaryKey: false,
                      nullable: true,
                      unique: false,
                      autoIncrement: false,
                      defaultValue: "",
                    },
                  ])
                }
                className="rw-btn py-1 px-2 text-caption"
              >
                <Plus className="w-3 h-3" />
                {tr("添加字段", "Add Column")}
              </button>
            </div>

            <div className="overflow-x-auto rw-scroll-x">
              <table className="w-full border-collapse text-left text-caption min-w-[680px]">
                <thead>
                  <tr
                    className="border-b text-[var(--text-muted)]"
                    style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
                  >
                    <th className="py-1.5 px-2 w-12">{tr("排序", "Order")}</th>
                    <th className="py-1.5 px-2">{tr("字段名", "Column")}</th>
                    <th className="py-1.5 px-2 w-[150px]">{tr("数据类型", "Data Type")}</th>
                    <th className="py-1.5 px-2 text-center w-12">PK</th>
                    <th className="py-1.5 px-2 text-center w-12">{tr("自增", "Auto")}</th>
                    <th className="py-1.5 px-2 text-center w-12">{tr("可空", "Null")}</th>
                    <th className="py-1.5 px-2 text-center w-12">{tr("唯一", "Unique")}</th>
                    <th className="py-1.5 px-2 w-[140px]">{tr("默认值", "Default")}</th>
                    <th className="py-1.5 px-2 w-10" />
                  </tr>
                </thead>
                <tbody>
                  {columns.map((col, idx) => (
                    <tr
                      key={col.id}
                      className="border-b last:border-b-0"
                      style={{ borderColor: "var(--border-subtle)" }}
                    >
                      <td className="py-1.5 px-2">
                        <div className="inline-flex items-center gap-0.5">
                          <button
                            type="button"
                            disabled={idx === 0}
                            onClick={() => moveColumn(idx, -1)}
                            className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] disabled:opacity-30 cursor-pointer"
                            aria-label={tr("上移字段", "Move column up")}
                          >
                            <ArrowUp className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            disabled={idx === columns.length - 1}
                            onClick={() => moveColumn(idx, 1)}
                            className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] disabled:opacity-30 cursor-pointer"
                            aria-label={tr("下移字段", "Move column down")}
                          >
                            <ArrowDown className="w-3 h-3" />
                          </button>
                        </div>
                      </td>
                      <td className="py-1.5 px-2">
                        <input
                          type="text"
                          value={col.name}
                          onChange={(e) =>
                            setColumns((prev) =>
                              prev.map((c) => (c.id === col.id ? { ...c, name: e.target.value } : c))
                            )
                          }
                          placeholder="column_name"
                          className="rw-input w-full py-1 px-2 text-caption font-mono-code"
                        />
                      </td>
                      <td className="py-1.5 px-2">
                        <input
                          list={`rw-new-tbl-types-${connection.engine}`}
                          value={col.dataType}
                          onChange={(e) =>
                            setColumns((prev) =>
                              prev.map((c) => (c.id === col.id ? { ...c, dataType: e.target.value } : c))
                            )
                          }
                          className="rw-input w-full py-1 px-2 text-caption font-mono-code"
                        />
                      </td>
                      <td className="py-1.5 px-2 text-center">
                        <input
                          type="checkbox"
                          checked={col.primaryKey}
                          onChange={(e) =>
                            setColumns((prev) =>
                              prev.map((c) =>
                                c.id === col.id
                                  ? {
                                      ...c,
                                      primaryKey: e.target.checked,
                                      nullable: e.target.checked ? false : c.nullable,
                                    }
                                  : c
                              )
                            )
                          }
                        />
                      </td>
                      <td className="py-1.5 px-2 text-center">
                        <input
                          type="checkbox"
                          checked={col.autoIncrement}
                          disabled={!col.primaryKey && connection.engine === "sqlite"}
                          onChange={(e) =>
                            setColumns((prev) =>
                              prev.map((c) => (c.id === col.id ? { ...c, autoIncrement: e.target.checked } : c))
                            )
                          }
                        />
                      </td>
                      <td className="py-1.5 px-2 text-center">
                        <input
                          type="checkbox"
                          checked={col.nullable}
                          disabled={col.primaryKey}
                          onChange={(e) =>
                            setColumns((prev) =>
                              prev.map((c) => (c.id === col.id ? { ...c, nullable: e.target.checked } : c))
                            )
                          }
                        />
                      </td>
                      <td className="py-1.5 px-2 text-center">
                        <input
                          type="checkbox"
                          checked={col.unique}
                          disabled={col.primaryKey}
                          onChange={(e) =>
                            setColumns((prev) =>
                              prev.map((c) => (c.id === col.id ? { ...c, unique: e.target.checked } : c))
                            )
                          }
                        />
                      </td>
                      <td className="py-1.5 px-2">
                        <input
                          type="text"
                          value={col.defaultValue}
                          onChange={(e) =>
                            setColumns((prev) =>
                              prev.map((c) => (c.id === col.id ? { ...c, defaultValue: e.target.value } : c))
                            )
                          }
                          placeholder={tr("可选", "Optional")}
                          className="rw-input w-full py-1 px-2 text-caption font-mono-code"
                        />
                      </td>
                      <td className="py-1.5 px-2 text-center">
                        <button
                          type="button"
                          disabled={columns.length <= 1}
                          onClick={() => setColumns((prev) => prev.filter((c) => c.id !== col.id))}
                          className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--status-err)] disabled:opacity-30 cursor-pointer"
                          aria-label={tr("删除字段", "Remove column")}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <datalist id={`rw-new-tbl-types-${connection.engine}`}>
                {typeOptions.map((t) => (
                  <option key={t} value={t} />
                ))}
              </datalist>
            </div>
          </section>

          <section className="space-y-1.5">
            <span className="text-caption font-medium text-[var(--text-secondary)] block">
              {tr("实时 DDL 预览", "Live DDL Preview")}
            </span>
            <pre
              className="m-0 p-3 rounded-[var(--radius-sm)] border font-mono-code text-caption whitespace-pre-wrap selectable overflow-auto"
              style={{
                backgroundColor: "var(--code-bg)",
                borderColor: "var(--code-border)",
                color: "var(--code-text)",
              }}
            >
              {ddlPreview || tr("-- 请填写表名与至少一个字段", "-- Enter table name and at least one column")}
            </pre>
          </section>
        </div>

        <div
          className="px-5 py-3 border-t flex items-center justify-end gap-2 shrink-0"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <button
            type="button"
            disabled={creating}
            onClick={onClose}
            className="rw-btn py-1.5 px-3 text-footnote"
          >
            {tr("取消", "Cancel")}
          </button>
          <button
            type="submit"
            disabled={creating || !ddlPreview}
            className="rw-btn rw-btn-primary py-1.5 px-4 text-footnote"
          >
            {creating ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
            {tr("创建数据表", "Create Table")}
          </button>
        </div>
      </form>
    </dialog>
  );
}
