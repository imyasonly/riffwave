import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Edit3,
  Loader2,
  Play,
  Plus,
  Save,
  Trash2,
  X,
} from "lucide-react";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  DbConnectionProfileDto,
  DbObjectSummaryDto,
  DbQueryResultDto,
  DbTableStructureDto,
} from "@/types/riffwave";
import { formatCellPreview } from "./engineMeta";

interface MongoBrowserViewProps {
  connection: DbConnectionProfileDto;
  selectedObject: DbObjectSummaryDto | null;
  onNotify: (kind: "success" | "info" | "warn" | "error", title: string, detail?: string) => void;
}

export function MongoBrowserView({
  connection,
  selectedObject,
  onNotify,
}: MongoBrowserViewProps) {
  const [mode, setMode] = useState<"find" | "aggregate" | "structure">("find");
  const [filterJson, setFilterJson] = useState("{}");
  const [sortJson, setSortJson] = useState("{}");
  const [projJson, setProjJson] = useState("{}");
  const [pipelineJson, setPipelineJson] = useState('[\n  { "$match": {} },\n  { "$limit": 50 }\n]');
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(50);
  const [totalCount, setTotalCount] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<DbQueryResultDto | null>(null);
  const [structure, setStructure] = useState<DbTableStructureDto | null>(null);
  const [viewMode, setViewMode] = useState<"json" | "table">("json");

  // Document CRUD modal/drawer state
  const [docEditor, setDocEditor] = useState<{
    mode: "insert" | "update";
    filter?: Record<string, unknown>;
    text: string;
  } | null>(null);
  const [savingDoc, setSavingDoc] = useState(false);
  const [confirmDelIdx, setConfirmDelIdx] = useState<number | null>(null);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const reqSeqRef = useRef(0);

  const dbName = selectedObject?.database || connection.database || "test";

  useEffect(() => {
    reqSeqRef.current += 1;
    setData(null);
    setStructure(null);
    setTotalCount(null);
    setConfirmDelIdx(null);
    setDocEditor(null);
    setPage(0);
  }, [connection.id]);

  const runFind = useCallback(async () => {
    if (!selectedObject) return;
    let filter: Record<string, unknown> = {};
    let sort: Record<string, unknown> = {};
    let projection: Record<string, unknown> | undefined;
    try {
      filter = JSON.parse(filterJson || "{}");
      sort = JSON.parse(sortJson || "{}");
      const rawProj = projJson.trim();
      if (rawProj && rawProj !== "{}") {
        projection = JSON.parse(rawProj);
      }
    } catch {
      onNotify("warn", "Filter / Sort / Projection 必须是合法 JSON 对象");
      return;
    }
    const seq = ++reqSeqRef.current;
    setLoading(true);
    try {
      const [res, cntRes] = await Promise.all([
        riffwaveApi.dbMongoQuery(connection.id, {
          database: dbName,
          collection: selectedObject.name,
          operation: "find",
          filter,
          sort,
          projection,
          limit: pageSize,
          skip: page * pageSize,
        }),
        riffwaveApi
          .dbMongoQuery(connection.id, {
            database: dbName,
            collection: selectedObject.name,
            operation: "count",
            filter,
            limit: 1,
            skip: 0,
          })
          .catch(() => null),
      ]);
      if (seq !== reqSeqRef.current) return;
      setData(res);
      if (cntRes?.rows[0]?.[0] !== undefined) {
        setTotalCount(Number(cntRes.rows[0][0]));
      }
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      onNotify("error", "MongoDB 查询失败", err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [connection.id, dbName, filterJson, onNotify, page, pageSize, projJson, selectedObject, sortJson]);

  const runAggregate = useCallback(async () => {
    if (!selectedObject) return;
    let pipeline: Record<string, unknown>[];
    try {
      const parsed = JSON.parse(pipelineJson);
      if (!Array.isArray(parsed)) throw new Error("Pipeline 必须是 JSON 数组");
      pipeline = parsed as Record<string, unknown>[];
    } catch (err) {
      onNotify("warn", "Aggregate 管道 JSON 无效", err instanceof Error ? err.message : String(err));
      return;
    }
    const seq = ++reqSeqRef.current;
    setLoading(true);
    try {
      const res = await riffwaveApi.dbMongoQuery(connection.id, {
        database: dbName,
        collection: selectedObject.name,
        operation: "aggregate",
        pipeline,
        limit: pageSize,
        skip: 0,
      });
      if (seq !== reqSeqRef.current) return;
      setData(res);
      setTotalCount(null);
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      onNotify("error", "MongoDB 聚合执行失败", err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [connection.id, dbName, onNotify, pageSize, pipelineJson, selectedObject]);

  const loadStructure = useCallback(async () => {
    if (!selectedObject) return;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    try {
      const st = await riffwaveApi.dbDescribeTable(connection.id, selectedObject.name, {
        database: dbName,
      });
      if (seq !== reqSeqRef.current) return;
      setStructure(st);
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      onNotify("error", "读取集合结构失败", err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [connection.id, dbName, onNotify, selectedObject]);

  useEffect(() => {
    setPage(0);
    setConfirmDelIdx(null);
    setDocEditor(null);
  }, [selectedObject?.name, selectedObject?.database]);

  useEffect(() => {
    if (!selectedObject) return;
    if (mode === "find") void runFind();
    else if (mode === "structure") void loadStructure();
  }, [loadStructure, mode, runFind, selectedObject]);

  const docObjFromRow = (rowIdx: number): Record<string, unknown> => {
    if (!data) return {};
    const row = data.rows[rowIdx] ?? [];
    return Object.fromEntries(data.columns.map((c, i) => [c.name, row[i] ?? null]));
  };

  const handleSaveDoc = async () => {
    if (!docEditor || !selectedObject) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(docEditor.text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("必须是 JSON 对象");
      }
    } catch (err) {
      onNotify("warn", "文档 JSON 无效", err instanceof Error ? err.message : String(err));
      return;
    }
    setSavingDoc(true);
    try {
      if (docEditor.mode === "insert") {
        await riffwaveApi.dbMongoMutate(connection.id, {
          database: dbName,
          collection: selectedObject.name,
          operation: "insert_one",
          document: parsed,
        });
        onNotify("success", "已插入 1 篇文档");
      } else {
        const { _id: _ignoredId, ...rest } = parsed;
        await riffwaveApi.dbMongoMutate(connection.id, {
          database: dbName,
          collection: selectedObject.name,
          operation: "update_one",
          filter: docEditor.filter,
          document: rest,
        });
        onNotify("success", "已更新 1 篇文档");
      }
      setDocEditor(null);
      await runFind();
    } catch (err) {
      onNotify("error", "写入文档失败", err instanceof Error ? err.message : String(err));
    } finally {
      setSavingDoc(false);
    }
  };

  const handleDeleteDoc = async (rowIdx: number) => {
    if (!selectedObject) return;
    const obj = docObjFromRow(rowIdx);
    if (obj._id === undefined) {
      onNotify("warn", "文档缺少 _id，无法安全删除");
      return;
    }
    try {
      await riffwaveApi.dbMongoMutate(connection.id, {
        database: dbName,
        collection: selectedObject.name,
        operation: "delete_one",
        filter: { _id: obj._id },
      });
      setConfirmDelIdx(null);
      onNotify("info", "已删除 1 篇文档");
      await runFind();
    } catch (err) {
      onNotify("error", "删除文档失败", err instanceof Error ? err.message : String(err));
    }
  };

  if (!selectedObject) {
    return (
      <div className="flex-1 flex items-center justify-center text-footnote text-[var(--text-muted)]">
        从左侧对象浏览器选择一个集合 (Collection)
      </div>
    );
  }

  const totalPages = totalCount !== null ? Math.max(1, Math.ceil(totalCount / pageSize)) : null;

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* Header Toolbar */}
      <div
        className="px-3.5 py-2 border-b flex items-center justify-between gap-2 flex-wrap shrink-0"
        style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2 flex-wrap">
          <span className="font-mono-code text-body-sm font-semibold text-[var(--text-primary)]">
            {dbName}.{selectedObject.name}
          </span>
          <div
            className="inline-flex items-center gap-0.5 p-0.5 rounded-[var(--radius-xs)] border"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            {(
              [
                ["find", "Find 查询"],
                ["aggregate", "Aggregate 管道"],
                ["structure", "结构与索引"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setMode(id)}
                className="px-2 py-0.5 rounded-[var(--radius-xs)] text-caption cursor-pointer"
                style={{
                  backgroundColor: mode === id ? "var(--bg-selected)" : "transparent",
                  color: mode === id ? "var(--text-primary)" : "var(--text-muted)",
                  fontWeight: mode === id ? 600 : 500,
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          {mode !== "structure" && (
            <button
              type="button"
              onClick={() => setViewMode((m) => (m === "json" ? "table" : "json"))}
              className="rw-btn py-1 px-2 text-caption"
            >
              {viewMode === "json" ? "表格视图" : "JSON 视图"}
            </button>
          )}
          {!connection.readOnly && mode === "find" && (
            <button
              type="button"
              onClick={() => setDocEditor({ mode: "insert", text: "{\n  \n}" })}
              className="rw-btn rw-btn-primary py-1 px-2.5 text-caption"
            >
              <Plus className="w-3 h-3" />
              新增文档
            </button>
          )}
        </div>
      </div>

      {/* Find / Aggregate Bar */}
      {mode === "find" && (
        <div
          className="px-3.5 py-2 border-b flex items-center gap-2 flex-wrap shrink-0"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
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
            placeholder='Sort, 如 {"_id":-1}'
            className="rw-input py-1 px-2 text-caption font-mono-code w-[135px]"
          />
          <input
            type="text"
            value={projJson}
            onChange={(e) => setProjJson(e.target.value)}
            placeholder="Projection"
            className="rw-input py-1 px-2 text-caption font-mono-code w-[125px]"
          />
          <button
            type="button"
            onClick={() => {
              setPage(0);
              void runFind();
            }}
            disabled={loading}
            className="rw-btn rw-btn-primary py-1 px-2.5 text-caption"
          >
            {loading ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
            查询
          </button>
        </div>
      )}

      {mode === "aggregate" && (
        <div
          className="px-3.5 py-2.5 border-b space-y-2 shrink-0"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <textarea
            value={pipelineJson}
            onChange={(e) => setPipelineJson(e.target.value)}
            className="rw-input w-full h-[92px] p-2 font-mono-code text-caption"
          />
          <div className="flex justify-end">
            <button
              type="button"
              disabled={loading}
              onClick={() => void runAggregate()}
              className="rw-btn rw-btn-primary py-1 px-3 text-caption"
            >
              {loading ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
              执行管道
            </button>
          </div>
        </div>
      )}

      {/* Inline Document Editor */}
      {docEditor && (
        <div
          className="p-3.5 border-b space-y-2 shrink-0"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--accent-primary)" }}
        >
          <div className="flex items-center justify-between text-caption">
            <span className="font-semibold">
              {docEditor.mode === "insert" ? "新增文档 (insert_one)" : "编辑文档 (update_one)"}
            </span>
            <button type="button" onClick={() => setDocEditor(null)} className="rw-btn rw-btn-ghost p-1">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <textarea
            value={docEditor.text}
            onChange={(e) => setDocEditor({ ...docEditor, text: e.target.value })}
            className="rw-input w-full h-[140px] p-2.5 font-mono-code text-caption"
          />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setDocEditor(null)} className="rw-btn py-1 px-2.5 text-caption">
              取消
            </button>
            <button
              type="button"
              disabled={savingDoc}
              onClick={() => void handleSaveDoc()}
              className="rw-btn rw-btn-primary py-1 px-3 text-caption"
            >
              {savingDoc ? <Loader2 className="w-3 h-3 animate-spin" /> : <Save className="w-3 h-3" />}
              保存文档
            </button>
          </div>
        </div>
      )}

      {/* Content */}
      <div className="flex-1 min-h-0 overflow-auto rw-scroll p-4 space-y-2.5" style={{ overscrollBehavior: "contain" }}>
        {mode === "structure" ? (
          !structure ? (
            <div className="py-10 text-center text-footnote text-[var(--text-muted)]">
              {loading ? "正在采样集合结构..." : "暂无结构信息"}
            </div>
          ) : (
            <div className="space-y-4">
              <section className="rounded-[var(--radius-md)] border overflow-hidden" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}>
                <div className="px-4 py-2 border-b text-body-sm font-semibold" style={{ borderColor: "var(--border-subtle)" }}>
                  推断字段 ({structure.columns.length})
                </div>
                <table className="w-full border-collapse text-left text-caption">
                  <thead>
                    <tr className="border-b text-[var(--text-muted)]" style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}>
                      <th scope="col" className="py-1.5 px-3">字段名</th>
                      <th scope="col" className="py-1.5 px-3">推断类型</th>
                    </tr>
                  </thead>
                  <tbody>
                    {structure.columns.map((c) => (
                      <tr key={c.name} className="border-b last:border-b-0" style={{ borderColor: "var(--border-subtle)" }}>
                        <td className="py-1.5 px-3 font-mono-code text-[var(--text-primary)]">{c.name}</td>
                        <td className="py-1.5 px-3 font-mono-code text-[var(--accent-cyan)]">{c.dataType}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
              <section className="rounded-[var(--radius-md)] border overflow-hidden" style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}>
                <div className="px-4 py-2 border-b text-body-sm font-semibold" style={{ borderColor: "var(--border-subtle)" }}>
                  索引 ({structure.indexes.length})
                </div>
                <div className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
                  {structure.indexes.map((idx) => (
                    <div key={idx.name} className="px-4 py-2 flex items-center justify-between text-caption font-mono-code">
                      <span>{idx.name}</span>
                      <span className="text-[var(--text-muted)]">({idx.columns.join(", ")}) {idx.isUnique ? "UNIQUE" : ""}</span>
                    </div>
                  ))}
                </div>
              </section>
            </div>
          )
        ) : !data || data.rows.length === 0 ? (
          <div className="py-10 text-center text-footnote text-[var(--text-muted)]">
            {loading ? "正在查询文档..." : "无匹配文档"}
          </div>
        ) : viewMode === "json" ? (
          data.rows.map((_, idx) => {
            const obj = docObjFromRow(idx);
            const raw = JSON.stringify(obj, null, 2);
            return (
              <div
                key={idx}
                className="rounded-[var(--radius-sm)] border overflow-hidden"
                style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--code-border)" }}
              >
                <div
                  className="px-3 py-1 border-b flex items-center justify-between gap-2 text-micro"
                  style={{ backgroundColor: "var(--code-header-bg)", borderColor: "var(--code-border)" }}
                >
                  <span className="font-mono-code text-[var(--text-muted)] truncate">
                    #{page * pageSize + idx + 1} · _id: {formatCellPreview(obj._id)}
                  </span>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard.writeText(raw);
                        setCopiedIdx(idx);
                        window.setTimeout(() => setCopiedIdx(null), 1200);
                      }}
                      className="px-1.5 py-0.5 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer inline-flex items-center gap-1"
                    >
                      {copiedIdx === idx ? <Check className="w-2.5 h-2.5 text-[var(--status-ok)]" /> : <Copy className="w-2.5 h-2.5" />}
                      复制
                    </button>
                    {!connection.readOnly && (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            const { _id: _omit, ...cloned } = obj;
                            setDocEditor({ mode: "insert", text: JSON.stringify(cloned, null, 2) });
                          }}
                          className="px-1.5 py-0.5 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
                        >
                          克隆
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setDocEditor({
                              mode: "update",
                              filter: { _id: obj._id },
                              text: raw,
                            })
                          }
                          className="px-1.5 py-0.5 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer inline-flex items-center gap-1"
                        >
                          <Edit3 className="w-2.5 h-2.5" />
                          编辑
                        </button>
                        {confirmDelIdx === idx ? (
                          <button
                            type="button"
                            onClick={() => void handleDeleteDoc(idx)}
                            className="px-1.5 py-0.5 rounded text-[var(--status-err)] cursor-pointer"
                            style={{ backgroundColor: "var(--status-err-soft)" }}
                          >
                            确认删除
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDelIdx(idx)}
                            className="px-1.5 py-0.5 rounded hover:bg-[var(--status-err-soft)] text-[var(--text-muted)] hover:text-[var(--status-err)] cursor-pointer"
                          >
                            <Trash2 className="w-2.5 h-2.5" />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
                <pre
                  className="m-0 p-3 font-mono-code text-caption selectable overflow-auto"
                  style={{ color: "var(--code-text)" }}
                >
                  {raw}
                </pre>
              </div>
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
                <tr key={rIdx} className="border-b last:border-b-0 hover:bg-[var(--bg-hover)]" style={{ borderColor: "var(--border-subtle)" }}>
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

      {/* Pagination Footer */}
      {mode === "find" && (
        <div
          className="px-3.5 py-1.5 border-t flex items-center justify-between gap-2 text-caption shrink-0"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <span className="font-mono-code tabular-nums text-[var(--text-muted)]">
            第 {page * pageSize + 1}–{page * pageSize + (data?.rows.length ?? 0)} 条
            {totalCount !== null ? ` / 共 ${totalCount}` : ""}
            {data ? ` · ${data.durationMs} ms` : ""}
          </span>
          <div className="flex items-center gap-1.5">
            <select
              value={pageSize}
              onChange={(e) => {
                setPageSize(Number(e.target.value));
                setPage(0);
              }}
              className="rw-input py-0.5 px-1.5 text-caption font-mono-code"
            >
              {[20, 50, 100].map((n) => (
                <option key={n} value={n}>
                  {n}/页
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={page === 0}
              onClick={() => setPage((p) => Math.max(0, p - 1))}
              className="rw-btn py-0.5 px-2 text-caption"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <span className="font-mono-code tabular-nums text-micro text-[var(--text-secondary)]">
              {page + 1}{totalPages ? ` / ${totalPages}` : ""}
            </span>
            <button
              type="button"
              disabled={!data?.truncated}
              onClick={() => setPage((p) => p + 1)}
              className="rw-btn py-0.5 px-2 text-caption"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
