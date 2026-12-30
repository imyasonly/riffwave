import { useEffect, useMemo, useState } from "react";
import {
  Braces,
  Check,
  Copy,
  FileCode2,
  List,
  RotateCcw,
  Save,
  X,
} from "lucide-react";
import { Resizable } from "@/components/ui";
import { useI18n } from "@/lib/i18n";
import type { DbColumnInfoDto, DbEngine } from "@/types/riffwave";
import { formatSqlLiteral, quoteSqlIdent } from "./sqlUtils";

export interface InspectedCell {
  rowIdx: number;
  column: string;
  dataType: string;
  isPrimaryKey?: boolean;
  nullable?: boolean;
  value: unknown;
  stagedValue?: string | null;
}

export interface RowFormColumnMeta {
  column: DbColumnInfoDto;
  value: unknown;
  stagedValue?: string | null;
}

interface DataGridCellInspectorProps {
  cell: InspectedCell;
  rowColumns?: RowFormColumnMeta[];
  engine: DbEngine;
  editable?: boolean;
  onClose: () => void;
  onStageEdit?: (nextValue: string | null) => void;
  onRevertEdit?: () => void;
  onStageColumnEdit?: (column: string, nextValue: string | null) => void;
  onRevertColumnEdit?: (column: string) => void;
}

function tryParseJson(text: string): unknown | null {
  const trimmed = text.trim();
  if (!trimmed || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function base64ToHexDump(b64: string, maxBytes = 256): { byteCount: number; hex: string } | null {
  try {
    const raw = atob(b64);
    const limit = Math.min(raw.length, maxBytes);
    const lines: string[] = [];
    for (let offset = 0; offset < limit; offset += 16) {
      const sliceLen = Math.min(16, limit - offset);
      const hexParts: string[] = [];
      let ascii = "";
      for (let j = 0; j < 16; j++) {
        if (j < sliceLen) {
          const code = raw.charCodeAt(offset + j);
          hexParts.push(code.toString(16).padStart(2, "0").toUpperCase());
          ascii += code >= 32 && code <= 126 ? raw[offset + j] : ".";
        } else {
          hexParts.push("  ");
          ascii += " ";
        }
      }
      lines.push(
        `${offset.toString(16).padStart(4, "0")}  ${hexParts.slice(0, 8).join(" ")}  ${hexParts.slice(8).join(" ")}  |${ascii}|`
      );
    }
    return { byteCount: raw.length, hex: lines.join("\n") };
  } catch {
    return null;
  }
}

function formatInitialText(val: unknown, staged?: string | null): string {
  if (staged !== undefined) return staged === null ? "" : staged;
  if (val === null || val === undefined) return "";
  if (typeof val === "object") return JSON.stringify(val, null, 2);
  return String(val);
}

const WIDTH_KEY = "rw.db.inspectorWidth.v1";

function loadInspectorWidth(): number {
  try {
    const n = Number(localStorage.getItem(WIDTH_KEY));
    if (Number.isFinite(n) && n >= 280 && n <= 560) return n;
  } catch {
    // ignore
  }
  return 360;
}

export function DataGridCellInspector({
  cell,
  rowColumns,
  engine,
  editable = false,
  onClose,
  onStageEdit,
  onRevertEdit,
  onStageColumnEdit,
  onRevertColumnEdit,
}: DataGridCellInspectorProps) {
  const { tr } = useI18n();
  const [panelWidth, setPanelWidth] = useState<number>(loadInspectorWidth);
  const [panelTab, setPanelTab] = useState<"cell" | "row">("cell");

  useEffect(() => {
    try {
      localStorage.setItem(WIDTH_KEY, String(Math.round(panelWidth)));
    } catch {
      // ignore
    }
  }, [panelWidth]);

  const isNull =
    cell.stagedValue !== undefined
      ? cell.stagedValue === null
      : cell.value === null || cell.value === undefined;

  const rawText = useMemo(
    () => formatInitialText(cell.value, cell.stagedValue),
    [cell.stagedValue, cell.value]
  );

  const [draft, setDraft] = useState(rawText);
  const [draftNull, setDraftNull] = useState(isNull);
  const [viewMode, setViewMode] = useState<"raw" | "json" | "hex">("raw");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    setDraft(rawText);
    setDraftNull(isNull);
    if (typeof cell.value === "string" && cell.value.startsWith("base64:")) {
      setViewMode("hex");
    } else if (
      (typeof cell.value === "object" && cell.value !== null) ||
      (!isNull && tryParseJson(rawText) !== null)
    ) {
      setViewMode("json");
    } else {
      setViewMode("raw");
    }
  }, [cell.rowIdx, cell.column, rawText, cell.value, isNull]);

  const parsedJson = useMemo(() => {
    if (draftNull) return null;
    if (typeof cell.value === "object" && cell.value !== null && cell.stagedValue === undefined) {
      return cell.value;
    }
    return tryParseJson(draft);
  }, [cell.stagedValue, cell.value, draft, draftNull]);

  const hexInfo = useMemo(() => {
    if (typeof cell.value === "string" && cell.value.startsWith("base64:")) {
      return base64ToHexDump(cell.value.slice(7));
    }
    return null;
  }, [cell.value]);

  const byteLen = useMemo(() => new TextEncoder().encode(draftNull ? "" : draft).length, [draft, draftNull]);

  const copy = async (key: string, text: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey(null), 1300);
  };

  const whereSnippet = useMemo(() => {
    const col = quoteSqlIdent(engine, cell.column);
    if (draftNull) return `${col} IS NULL`;
    return `${col} = ${formatSqlLiteral(cell.stagedValue !== undefined ? cell.stagedValue : cell.value, engine)}`;
  }, [cell.column, cell.stagedValue, cell.value, draftNull, engine]);

  const dirty = draftNull !== isNull || (!draftNull && draft !== rawText);

  return (
    <div className="flex shrink-0 min-h-0">
      <Resizable
        orientation="vertical"
        direction={-1}
        value={panelWidth}
        min={280}
        max={560}
        defaultValue={360}
        onChange={setPanelWidth}
        ariaLabel={tr("调整详情检视栏宽度", "Resize Inspector Panel")}
      />
      <aside
        className="shrink-0 flex flex-col min-h-0 overflow-hidden"
        style={{ width: `${panelWidth}px`, backgroundColor: "var(--bg-panel)" }}
        aria-label={tr("单元格与整行详情检视", "Cell & Row Inspector")}
      >
        {/* Header */}
        <div
          className="px-3 py-2 border-b flex items-center justify-between gap-2 shrink-0"
          style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
        >
          <div className="min-w-0">
            <div className="text-caption font-mono-code font-semibold text-[var(--text-primary)] truncate">
              {panelTab === "row" ? tr(`第 ${cell.rowIdx + 1} 行表单`, `Row ${cell.rowIdx + 1} Form`) : cell.column}
            </div>
            <div className="text-micro font-mono-code tabular-nums text-[var(--text-muted)]">
              {panelTab === "row"
                ? tr(`共 ${rowColumns?.length ?? 0} 个字段`, `${rowColumns?.length ?? 0} fields`)
                : tr(`第 ${cell.rowIdx + 1} 行 · ${cell.dataType || "UNKNOWN"}`, `Row ${cell.rowIdx + 1} · ${cell.dataType || "UNKNOWN"}`)}
            </div>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {rowColumns && rowColumns.length > 0 && (
              <div
                className="inline-flex items-center gap-0.5 p-0.5 rounded-[var(--radius-xs)] border"
                style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
              >
                <button
                  type="button"
                  onClick={() => setPanelTab("cell")}
                  className="px-1.5 py-0.5 rounded-[var(--radius-xs)] text-micro cursor-pointer"
                  style={{
                    backgroundColor: panelTab === "cell" ? "var(--bg-selected)" : "transparent",
                    color: panelTab === "cell" ? "var(--text-primary)" : "var(--text-muted)",
                    fontWeight: panelTab === "cell" ? 600 : 500,
                  }}
                >
                  {tr("单元格", "Cell")}
                </button>
                <button
                  type="button"
                  onClick={() => setPanelTab("row")}
                  className="px-1.5 py-0.5 rounded-[var(--radius-xs)] text-micro inline-flex items-center gap-0.5 cursor-pointer"
                  style={{
                    backgroundColor: panelTab === "row" ? "var(--bg-selected)" : "transparent",
                    color: panelTab === "row" ? "var(--text-primary)" : "var(--text-muted)",
                    fontWeight: panelTab === "row" ? 600 : 500,
                  }}
                >
                  <List className="w-2.5 h-2.5" />
                  {tr("整行", "Row")}
                </button>
              </div>
            )}
            <button
              type="button"
              onClick={onClose}
              className="rw-btn rw-btn-ghost p-1 shrink-0"
              aria-label={tr("关闭详情检视", "Close Inspector")}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {panelTab === "row" && rowColumns ? (
          <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-3 space-y-2.5" style={{ overscrollBehavior: "contain" }}>
            {rowColumns.map(({ column, value, stagedValue }) => {
              const colIsNull =
                stagedValue !== undefined ? stagedValue === null : value === null || value === undefined;
              const colText = formatInitialText(value, stagedValue);
              const isStaged = stagedValue !== undefined;
              return (
                <div
                  key={column.name}
                  className="rounded-[var(--radius-sm)] border p-2 space-y-1"
                  style={{
                    backgroundColor: isStaged ? "var(--accent-primary-soft)" : "var(--bg-elevated)",
                    borderColor: isStaged ? "var(--accent-primary)" : "var(--border-subtle)",
                  }}
                >
                  <div className="flex items-center justify-between gap-2 text-micro font-mono-code">
                    <span className="font-semibold text-[var(--text-primary)] truncate flex items-center gap-1">
                      {column.isPrimaryKey && (
                        <span className="text-[var(--accent-primary)]">PK</span>
                      )}
                      {column.name}
                    </span>
                    <span className="flex items-center gap-1 shrink-0 text-[var(--text-muted)]">
                      <span className="truncate max-w-[90px]">{column.dataType}</span>
                      {editable && onStageColumnEdit && (
                        <button
                          type="button"
                          onClick={() => onStageColumnEdit(column.name, colIsNull ? "" : null)}
                          className="px-1 py-0.2 rounded border text-micro cursor-pointer"
                          style={{
                            borderColor: colIsNull ? "var(--accent-primary)" : "var(--border-default)",
                            color: colIsNull ? "var(--accent-primary)" : "var(--text-muted)",
                          }}
                        >
                          NULL
                        </button>
                      )}
                      {isStaged && onRevertColumnEdit && (
                        <button
                          type="button"
                          onClick={() => onRevertColumnEdit(column.name)}
                          className="p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                          title={tr("撤销该字段修改", "Revert field edit")}
                        >
                          <RotateCcw className="w-2.5 h-2.5" />
                        </button>
                      )}
                    </span>
                  </div>
                  {editable && onStageColumnEdit ? (
                    colText.length > 60 || colText.includes("\n") ? (
                      <textarea
                        value={colIsNull ? "" : colText}
                        disabled={colIsNull}
                        placeholder={colIsNull ? "NULL" : ""}
                        onChange={(e) => onStageColumnEdit(column.name, e.target.value)}
                        className="rw-input w-full py-1 px-2 text-caption font-mono-code min-h-[60px] resize-y"
                      />
                    ) : (
                      <input
                        type="text"
                        value={colIsNull ? "" : colText}
                        disabled={colIsNull}
                        placeholder={colIsNull ? "NULL" : ""}
                        onChange={(e) => onStageColumnEdit(column.name, e.target.value)}
                        className="rw-input w-full py-1 px-2 text-caption font-mono-code"
                      />
                    )
                  ) : (
                    <div className="font-mono-code text-caption text-[var(--text-primary)] break-all selectable">
                      {colIsNull ? <span className="text-[var(--text-muted)]">NULL</span> : colText}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <>
            {/* Metadata Strip */}
            <div
              className="px-3 py-2 border-b grid grid-cols-3 gap-2 text-micro shrink-0"
              style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
            >
              <div>
                <div className="text-[var(--text-muted)]">{tr("约束", "Constraint")}</div>
                <div className="font-mono-code text-[var(--text-primary)] mt-0.5">
                  {cell.isPrimaryKey ? "PK" : cell.nullable === false ? "NOT NULL" : tr("可空", "Nullable")}
                </div>
              </div>
              <div>
                <div className="text-[var(--text-muted)]">{tr("状态", "Status")}</div>
                <div
                  className="font-mono-code mt-0.5"
                  style={{
                    color: cell.stagedValue !== undefined
                      ? "var(--accent-primary)"
                      : draftNull
                        ? "var(--text-muted)"
                        : "var(--status-ok)",
                  }}
                >
                  {cell.stagedValue !== undefined ? tr("待提交", "Staged") : draftNull ? "NULL" : tr("已加载", "Loaded")}
                </div>
              </div>
              <div>
                <div className="text-[var(--text-muted)]">{tr("长度", "Size")}</div>
                <div className="font-mono-code tabular-nums text-[var(--text-primary)] mt-0.5">
                  {hexInfo ? `${hexInfo.byteCount} B` : `${byteLen} B`}
                </div>
              </div>
            </div>

            {/* Format Switcher & Quick Copy */}
            <div
              className="px-3 py-1.5 border-b flex items-center justify-between gap-2 shrink-0 flex-wrap"
              style={{ borderColor: "var(--border-subtle)" }}
            >
              <div
                className="inline-flex items-center gap-0.5 p-0.5 rounded-[var(--radius-xs)] border"
                style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
              >
                <button
                  type="button"
                  onClick={() => setViewMode("raw")}
                  className="px-1.5 py-0.5 rounded-[var(--radius-xs)] text-micro cursor-pointer"
                  style={{
                    backgroundColor: viewMode === "raw" ? "var(--bg-selected)" : "transparent",
                    color: viewMode === "raw" ? "var(--text-primary)" : "var(--text-muted)",
                  }}
                >
                  {tr("文本", "Text")}
                </button>
                {parsedJson !== null && (
                  <button
                    type="button"
                    onClick={() => setViewMode("json")}
                    className="px-1.5 py-0.5 rounded-[var(--radius-xs)] text-micro flex items-center gap-0.5 cursor-pointer"
                    style={{
                      backgroundColor: viewMode === "json" ? "var(--bg-selected)" : "transparent",
                      color: viewMode === "json" ? "var(--text-primary)" : "var(--text-muted)",
                    }}
                  >
                    <Braces className="w-2.5 h-2.5" />
                    JSON
                  </button>
                )}
                {hexInfo !== null && (
                  <button
                    type="button"
                    onClick={() => setViewMode("hex")}
                    className="px-1.5 py-0.5 rounded-[var(--radius-xs)] text-micro flex items-center gap-0.5 cursor-pointer"
                    style={{
                      backgroundColor: viewMode === "hex" ? "var(--bg-selected)" : "transparent",
                      color: viewMode === "hex" ? "var(--text-primary)" : "var(--text-muted)",
                    }}
                  >
                    <FileCode2 className="w-2.5 h-2.5" />
                    HEX
                  </button>
                )}
              </div>

              <div className="flex items-center gap-1">
                {editable && parsedJson !== null && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setDraftNull(false);
                        setDraft(JSON.stringify(parsedJson, null, 2));
                      }}
                      className="rw-btn py-0.5 px-1.5 text-micro"
                    >
                      {tr("格式化", "Format")}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setDraftNull(false);
                        setDraft(JSON.stringify(parsedJson));
                      }}
                      className="rw-btn py-0.5 px-1.5 text-micro"
                    >
                      {tr("压缩", "Minify")}
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => void copy("val", draftNull ? "NULL" : draft)}
                  className="rw-btn py-0.5 px-1.5 text-micro"
                >
                  {copiedKey === "val" ? <Check className="w-2.5 h-2.5 text-[var(--status-ok)]" /> : <Copy className="w-2.5 h-2.5" />}
                  {tr("复制", "Copy")}
                </button>
              </div>
            </div>

            {/* Body */}
            <div className="flex-1 min-h-0 overflow-auto rw-scroll p-3" style={{ overscrollBehavior: "contain" }}>
              {viewMode === "hex" && hexInfo ? (
                <div className="space-y-2">
                  <div className="text-micro text-[var(--text-muted)] font-mono-code tabular-nums">
                    {tr(
                      `BLOB 十六进制预览（共 ${hexInfo.byteCount} 字节，显示前 256 字节）`,
                      `BLOB Hex Preview (${hexInfo.byteCount} bytes total, showing first 256 bytes)`
                    )}
                  </div>
                  <pre
                    className="m-0 p-2.5 rounded-[var(--radius-sm)] border font-mono-code text-micro leading-relaxed overflow-auto selectable"
                    style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--code-border)", color: "var(--code-text)" }}
                  >
                    {hexInfo.hex}
                  </pre>
                </div>
              ) : editable ? (
                <textarea
                  value={draftNull ? "" : draft}
                  disabled={draftNull}
                  placeholder={draftNull ? tr("当前值为 SQL NULL（点击右下角「设 NULL」切换）", "Value is SQL NULL (click 'Set NULL' below to toggle)") : ""}
                  onChange={(e) => {
                    setDraftNull(false);
                    setDraft(e.target.value);
                  }}
                  className="rw-input w-full h-full min-h-[200px] p-2.5 font-mono-code text-caption leading-relaxed resize-none"
                  spellCheck={false}
                  aria-label={tr(`编辑单元格 ${cell.column}`, `Edit cell ${cell.column}`)}
                />
              ) : (
                <pre
                  className="m-0 p-2.5 rounded-[var(--radius-sm)] border font-mono-code text-caption whitespace-pre-wrap break-all selectable leading-relaxed"
                  style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--code-border)", color: "var(--code-text)" }}
                >
                  {draftNull
                    ? "NULL"
                    : viewMode === "json" && parsedJson !== null
                      ? JSON.stringify(parsedJson, null, 2)
                      : draft}
                </pre>
              )}
            </div>

            {/* Footer Actions */}
            <div
              className="px-3 py-2 border-t flex items-center justify-between gap-2 flex-wrap shrink-0"
              style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
            >
              <button
                type="button"
                onClick={() => void copy("where", whereSnippet)}
                className="rw-btn py-1 px-2 text-micro"
              >
                {copiedKey === "where" ? <Check className="w-2.5 h-2.5 text-[var(--status-ok)]" /> : <Copy className="w-2.5 h-2.5" />}
                {tr("复制 WHERE", "Copy WHERE")}
              </button>

              {editable && onStageEdit && (
                <div className="flex items-center gap-1.5">
                  {cell.stagedValue !== undefined && onRevertEdit && (
                    <button type="button" onClick={onRevertEdit} className="rw-btn py-1 px-2 text-micro">
                      <RotateCcw className="w-2.5 h-2.5" />
                      {tr("撤销", "Revert")}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      const nextNull = !draftNull;
                      setDraftNull(nextNull);
                      if (nextNull) onStageEdit(null);
                    }}
                    className="rw-btn py-1 px-2 text-micro"
                    style={
                      draftNull
                        ? { backgroundColor: "var(--accent-primary-soft)", borderColor: "var(--accent-primary)", color: "var(--accent-primary)" }
                        : undefined
                    }
                  >
                    {draftNull ? tr("取消 NULL", "Unset NULL") : tr("设 NULL", "Set NULL")}
                  </button>
                  <button
                    type="button"
                    disabled={!dirty}
                    onClick={() => onStageEdit(draftNull ? null : draft)}
                    className="rw-btn rw-btn-primary py-1 px-2.5 text-micro"
                  >
                    <Save className="w-2.5 h-2.5" />
                    {tr("暂存", "Stage")}
                  </button>
                </div>
              )}
            </div>
          </>
        )}
      </aside>
    </div>
  );
}
