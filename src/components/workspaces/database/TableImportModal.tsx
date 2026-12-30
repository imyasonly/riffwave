import { useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  Loader2,
  Play,
  Upload,
  X,
  XCircle,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  DbConnectionProfileDto,
  DbObjectSummaryDto,
  DbTableStructureDto,
} from "@/types/riffwave";
import {
  buildBatchInsertSql,
  detectDelimiter,
  parseImportFile,
  type ParsedImportData,
} from "./sqlUtils";

interface TableImportModalProps {
  open: boolean;
  connection: DbConnectionProfileDto;
  targetObject: DbObjectSummaryDto;
  structure: DbTableStructureDto | null;
  onClose: () => void;
  onImported: () => void;
}

export function TableImportModal({
  open,
  connection,
  targetObject,
  structure,
  onClose,
  onImported,
}: TableImportModalProps) {
  const { tr } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [fileName, setFileName] = useState("");
  const [rawText, setRawText] = useState("");
  const [delimiter, setDelimiter] = useState<"," | "\t" | ";">(",");
  const [hasHeader, setHasHeader] = useState(true);
  const [batchSize, setBatchSize] = useState(50);
  const [mapping, setMapping] = useState<Record<number, string>>({});
  const [dragging, setDragging] = useState(false);

  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState(0);
  const [doneCount, setDoneCount] = useState(0);
  const [errorCount, setErrorCount] = useState(0);
  const [lastError, setLastError] = useState<string | null>(null);
  const [finished, setFinished] = useState(false);

  const targetCols = useMemo(
    () => structure?.columns.map((c) => c.name) ?? [],
    [structure]
  );

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open && !dlg.open) {
      setFileName("");
      setRawText("");
      setMapping({});
      setRunning(false);
      setProgress(0);
      setDoneCount(0);
      setErrorCount(0);
      setLastError(null);
      setFinished(false);
      dlg.showModal();
    } else if (!open && dlg.open) {
      dlg.close();
    }
  }, [open]);

  const parsed: ParsedImportData | null = useMemo(() => {
    if (!rawText.trim()) return null;
    try {
      return parseImportFile(fileName || "data.csv", rawText, {
        delimiter,
        hasHeader,
      });
    } catch {
      return null;
    }
  }, [delimiter, fileName, hasHeader, rawText]);

  // Auto-match source columns to target table columns by case-insensitive name
  useEffect(() => {
    if (!parsed) return;
    const next: Record<number, string> = {};
    parsed.columns.forEach((srcCol, idx) => {
      const exact = targetCols.find(
        (t) => t.toLowerCase() === srcCol.trim().toLowerCase()
      );
      if (exact) next[idx] = exact;
    });
    setMapping(next);
  }, [parsed, targetCols]);

  const handleFile = (file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === "string" ? reader.result : "";
      setFileName(file.name);
      setDelimiter(file.name.toLowerCase().endsWith(".tsv") ? "\t" : detectDelimiter(text));
      setRawText(text);
      setFinished(false);
      setLastError(null);
      setDoneCount(0);
      setErrorCount(0);
      setProgress(0);
    };
    reader.readAsText(file, "utf-8");
  };

  const mappedPairs = useMemo(
    () =>
      Object.entries(mapping)
        .filter(([, target]) => Boolean(target))
        .map(([srcIdx, target]) => ({ srcIdx: Number(srcIdx), target })),
    [mapping]
  );

  const handleRunImport = async () => {
    if (!parsed || mappedPairs.length === 0 || parsed.rows.length === 0) return;
    setRunning(true);
    setFinished(false);
    setLastError(null);
    setDoneCount(0);
    setErrorCount(0);
    setProgress(0);

    const cols = mappedPairs.map((p) => p.target);
    const total = parsed.rows.length;
    let okRows = 0;
    let errRows = 0;

    for (let offset = 0; offset < total; offset += batchSize) {
      const chunk = parsed.rows.slice(offset, offset + batchSize);
      const tuples = chunk.map((row) =>
        mappedPairs.map((p) => {
          const val = row[p.srcIdx];
          if (val === undefined || val === "" || val === "NULL") return null;
          return val;
        })
      );
      const sql = buildBatchInsertSql(
        connection.engine,
        targetObject.schema ?? null,
        targetObject.name,
        cols,
        tuples
      );
      try {
        await riffwaveApi.dbExecuteQuery(connection.id, sql, {
          database: targetObject.database ?? connection.database ?? null,
          maxRows: 1,
        });
        okRows += chunk.length;
      } catch (err) {
        errRows += chunk.length;
        setLastError(err instanceof Error ? err.message : String(err));
      }
      setDoneCount(okRows);
      setErrorCount(errRows);
      setProgress(Math.min(100, Math.round(((offset + chunk.length) / total) * 100)));
    }

    setRunning(false);
    setFinished(true);
    if (okRows > 0) onImported();
  };

  return (
    <dialog
      ref={dialogRef}
      onCancel={(e) => {
        e.preventDefault();
        if (!running) onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current && !running) onClose();
      }}
      className="rw-dialog w-[840px] max-w-[95vw] max-h-[85vh] p-0 rounded-[var(--radius-lg)] border overflow-hidden"
      style={{
        backgroundColor: "var(--bg-panel)",
        borderColor: "var(--border-default)",
        color: "var(--text-primary)",
      }}
    >
      <div className="flex flex-col max-h-[85vh]">
        <div
          className="px-4 py-3 border-b flex items-center justify-between gap-2 shrink-0"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <Upload className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
            <span className="text-body-sm font-semibold truncate">
              {tr("导入数据到", "Import Data into")}{" "}
              <span className="font-mono-code">
                {targetObject.schema ? `${targetObject.schema}.` : ""}
                {targetObject.name}
              </span>
            </span>
          </div>
          <button
            type="button"
            disabled={running}
            onClick={onClose}
            className="rw-btn rw-btn-ghost p-1"
            aria-label={tr("关闭导入弹窗", "Close import modal")}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-4 space-y-4">
          {/* File Dropzone */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              const f = e.dataTransfer.files?.[0];
              if (f) handleFile(f);
            }}
            className="rounded-[var(--radius-md)] border border-dashed p-5 text-center space-y-2 transition-colors"
            style={{
              backgroundColor: dragging ? "var(--accent-primary-soft)" : "var(--bg-elevated)",
              borderColor: dragging ? "var(--accent-primary)" : "var(--border-default)",
            }}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept=".csv,.tsv,.json,.txt"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) handleFile(f);
              }}
            />
            <div className="text-footnote font-medium text-[var(--text-primary)]">
              {fileName
                ? tr(`已选择：${fileName}`, `Selected: ${fileName}`)
                : tr("拖入 CSV / TSV / JSON 文件，或点击选择本地文件", "Drop a CSV / TSV / JSON file here, or click to browse")}
            </div>
            <div className="flex items-center justify-center gap-2 flex-wrap">
              <button
                type="button"
                disabled={running}
                onClick={() => fileInputRef.current?.click()}
                className="rw-btn py-1 px-3 text-caption"
              >
                <Upload className="w-3.5 h-3.5" />
                {tr("选择文件", "Choose File")}
              </button>
              {parsed && (
                <span className="text-micro font-mono-code tabular-nums text-[var(--text-muted)]">
                  {parsed.format.toUpperCase()} · {tr(`${parsed.columns.length} 列 · ${parsed.rows.length} 行`, `${parsed.columns.length} cols · ${parsed.rows.length} rows`)}
                </span>
              )}
            </div>
          </div>

          {/* Parser Options */}
          {rawText && (
            <div className="flex items-center gap-4 flex-wrap text-caption">
              {parsed?.format !== "json" && (
                <>
                  <label className="flex items-center gap-1.5">
                    <span className="text-[var(--text-muted)]">{tr("分隔符", "Delimiter")}</span>
                    <select
                      value={delimiter}
                      onChange={(e) => setDelimiter(e.target.value as "," | "\t" | ";")}
                      className="rw-input py-0.5 px-2 text-caption"
                    >
                      <option value=",">{tr("逗号 (,)", "Comma (,)")}</option>
                      <option value={"\t"}>{tr("制表符 (Tab)", "Tab (\\t)")}</option>
                      <option value=";">{tr("分号 (;)", "Semicolon (;)")}</option>
                    </select>
                  </label>
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={hasHeader}
                      onChange={(e) => setHasHeader(e.target.checked)}
                    />
                    <span>{tr("首行为表头", "First row as header")}</span>
                  </label>
                </>
              )}
              <label className="flex items-center gap-1.5">
                <span className="text-[var(--text-muted)]">{tr("每批插入", "Batch Size")}</span>
                <select
                  value={batchSize}
                  onChange={(e) => setBatchSize(Number(e.target.value))}
                  className="rw-input py-0.5 px-2 text-caption font-mono-code"
                >
                  {[20, 50, 100, 200].map((n) => (
                    <option key={n} value={n}>
                      {tr(`${n} 行`, `${n} rows`)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}

          {/* Column Mapping & Preview */}
          {parsed && parsed.columns.length > 0 && (
            <section
              className="rounded-[var(--radius-md)] border overflow-hidden"
              style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
            >
              <div
                className="px-3 py-2 border-b flex items-center justify-between text-caption"
                style={{ borderColor: "var(--border-subtle)" }}
              >
                <span className="font-semibold">{tr("字段映射与前 8 行预览", "Column Mapping & Preview (First 8 Rows)")}</span>
                <span className="font-mono-code tabular-nums text-[var(--text-muted)]">
                  {tr(`已映射 ${mappedPairs.length} / ${parsed.columns.length} 列`, `Mapped ${mappedPairs.length} / ${parsed.columns.length} cols`)}
                </span>
              </div>
              <div className="overflow-x-auto rw-scroll-x">
                <table className="w-full border-collapse text-left text-caption min-w-max">
                  <thead>
                    <tr
                      className="border-b"
                      style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
                    >
                      {parsed.columns.map((col, idx) => (
                        <th key={idx} className="p-2 border-r last:border-r-0 align-top" style={{ borderColor: "var(--border-subtle)" }}>
                          <div className="font-mono-code text-micro text-[var(--text-muted)] mb-1">
                            {col}
                          </div>
                          <select
                            value={mapping[idx] ?? ""}
                            onChange={(e) =>
                              setMapping((prev) => ({ ...prev, [idx]: e.target.value }))
                            }
                            className="rw-input py-0.5 px-1.5 text-micro font-mono-code min-w-[110px]"
                          >
                            <option value="">{tr("（跳过）", "(Skip)")}</option>
                            {targetCols.map((tc) => (
                              <option key={tc} value={tc}>
                                → {tc}
                              </option>
                            ))}
                          </select>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {parsed.rows.slice(0, 8).map((row, rIdx) => (
                      <tr
                        key={rIdx}
                        className="border-b last:border-b-0"
                        style={{ borderColor: "var(--border-subtle)" }}
                      >
                        {parsed.columns.map((_, cIdx) => (
                          <td
                            key={cIdx}
                            className="px-2 py-1 border-r last:border-r-0 font-mono-code text-micro max-w-[180px] truncate"
                            style={{
                              borderColor: "var(--border-subtle)",
                              opacity: mapping[cIdx] ? 1 : 0.4,
                            }}
                          >
                            {row[cIdx] || <span className="text-[var(--text-muted)]">NULL</span>}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {/* Progress */}
          {(running || finished) && (
            <div
              className="rounded-[var(--radius-sm)] border p-3 space-y-2 text-caption"
              style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
            >
              <div className="flex items-center justify-between font-mono-code tabular-nums">
                <span className="flex items-center gap-1.5">
                  {running ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent-primary)]" />
                  ) : errorCount > 0 ? (
                    <XCircle className="w-3.5 h-3.5 text-[var(--status-err)]" />
                  ) : (
                    <CheckCircle2 className="w-3.5 h-3.5 text-[var(--status-ok)]" />
                  )}
                  {tr(`成功 ${doneCount} 行`, `Imported ${doneCount} rows`)}
                  {errorCount > 0 ? tr(` · 失败 ${errorCount} 行`, ` · Failed ${errorCount} rows`) : ""}
                </span>
                <span>{progress}%</span>
              </div>
              <div className="h-1.5 rounded-full overflow-hidden" style={{ backgroundColor: "var(--bg-inset)" }}>
                <div
                  className="h-full transition-[width]"
                  style={{
                    width: `${progress}%`,
                    backgroundColor: errorCount > 0 ? "var(--status-warn)" : "var(--status-ok)",
                  }}
                />
              </div>
              {lastError && (
                <div className="text-micro font-mono-code text-[var(--status-err)] break-all">
                  {lastError}
                </div>
              )}
            </div>
          )}
        </div>

        <div
          className="px-4 py-3 border-t flex items-center justify-end gap-2 shrink-0"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <button type="button" disabled={running} onClick={onClose} className="rw-btn py-1.5 px-3 text-footnote">
            {finished ? tr("关闭", "Close") : tr("取消", "Cancel")}
          </button>
          <button
            type="button"
            disabled={running || !parsed || mappedPairs.length === 0 || parsed.rows.length === 0}
            onClick={() => void handleRunImport()}
            className="rw-btn rw-btn-primary py-1.5 px-3.5 text-footnote"
          >
            {running ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
            {tr("开始导入", "Start Import")}{parsed ? tr(` (${parsed.rows.length} 行)`, ` (${parsed.rows.length} rows)`) : ""}
          </button>
        </div>
      </div>
    </dialog>
  );
}
