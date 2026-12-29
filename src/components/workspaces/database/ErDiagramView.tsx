import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Copy,
  Download,
  KeyRound,
  LayoutGrid,
  Link2,
  ListFilter,
  Loader2,
  Maximize2,
  Minus,
  Plus,
  RefreshCw,
  Search,
  Table2,
  TerminalSquare,
} from "lucide-react";
import { isImeComposing } from "@/lib/keyboard";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  DbConnectionProfileDto,
  DbObjectSummaryDto,
  DbSchemaTreeDto,
  DbTableStructureDto,
} from "@/types/riffwave";
import { downloadTextFile, formatQualifiedTable, quoteSqlIdent } from "./sqlUtils";

interface ErDiagramViewProps {
  connection: DbConnectionProfileDto;
  schemaTree: DbSchemaTreeDto | null;
  onStructureLoaded?: (structure: DbTableStructureDto) => void;
  onOpenTable: (obj: DbObjectSummaryDto, mode: "data" | "structure") => void;
  onOpenQueryWithSql: (sql: string, title?: string) => void;
  onNotify: (kind: "success" | "info" | "warn" | "error", title: string, detail?: string) => void;
}

interface ErEdge {
  id: string;
  sourceTable: string;
  sourceColumn: string;
  targetTable: string;
  targetColumn: string;
  inferred: boolean;
}

interface NodePos {
  x: number;
  y: number;
}

const CARD_W = 240;
const HEADER_H = 34;
const ROW_H = 22;
const MAX_VISIBLE_COLS = 14;
const MAX_INITIAL_TABLES = 40;

function posStorageKey(connId: string): string {
  return `rw.db.erPos.v1:${connId}`;
}

function loadPositions(connId: string): Record<string, NodePos> {
  try {
    const raw = localStorage.getItem(posStorageKey(connId));
    return raw ? (JSON.parse(raw) as Record<string, NodePos>) : {};
  } catch {
    return {};
  }
}

function savePositions(connId: string, pos: Record<string, NodePos>) {
  try {
    localStorage.setItem(posStorageKey(connId), JSON.stringify(pos));
  } catch {
    // ignore quota errors
  }
}

function cardHeight(st: DbTableStructureDto): number {
  const shown = Math.min(st.columns.length, MAX_VISIBLE_COLS);
  const extra = st.columns.length > MAX_VISIBLE_COLS ? 18 : 0;
  return HEADER_H + Math.max(1, shown) * ROW_H + extra + 8;
}

function autoLayout(tables: DbTableStructureDto[], edges: ErEdge[]): Record<string, NodePos> {
  const parents = new Map<string, Set<string>>();
  const children = new Map<string, Set<string>>();
  for (const t of tables) {
    parents.set(t.table, new Set());
    children.set(t.table, new Set());
  }
  for (const e of edges) {
    if (parents.has(e.sourceTable) && children.has(e.targetTable)) {
      // Child table (sourceTable has FK) -> Parent table (targetTable is referenced)
      parents.get(e.sourceTable)!.add(e.targetTable);
      children.get(e.targetTable)!.add(e.sourceTable);
    }
  }

  // Assign layered column depth: roots (referenced parents with no outgoing FKs) on the left
  const byName = new Map(tables.map((t) => [t.table, t]));
  const depth = new Map<string, number>();
  const connected = tables.filter((t) => (parents.get(t.table)?.size ?? 0) > 0 || (children.get(t.table)?.size ?? 0) > 0);
  const isolated = tables.filter((t) => !connected.includes(t));

  const roots = connected.filter((t) => (parents.get(t.table)?.size ?? 0) === 0);
  const queue: string[] = (roots.length > 0 ? roots : connected.slice(0, 1)).map((t) => t.table);
  for (const r of queue) depth.set(r, 0);

  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    const curD = depth.get(cur) ?? 0;
    for (const ch of children.get(cur) ?? []) {
      if (!depth.has(ch)) {
        depth.set(ch, Math.min(4, curD + 1));
        queue.push(ch);
      }
    }
  }
  for (const t of connected) {
    if (!depth.has(t.table)) depth.set(t.table, 1);
  }

  const layers = new Map<number, DbTableStructureDto[]>();
  for (const t of connected) {
    const d = depth.get(t.table) ?? 0;
    const arr = layers.get(d) ?? [];
    arr.push(t);
    layers.set(d, arr);
  }

  const pos: Record<string, NodePos> = {};
  let maxY = 40;
  const sortedLayerKeys = Array.from(layers.keys()).sort((a, b) => a - b);
  for (const lk of sortedLayerKeys) {
    const colTables = layers.get(lk) ?? [];
    let y = 40;
    const x = 40 + lk * (CARD_W + 96);
    for (const t of colTables) {
      pos[t.table] = { x, y };
      y += cardHeight(t) + 38;
      maxY = Math.max(maxY, y);
    }
  }

  // Lay out isolated tables cleanly in a 4-column grid underneath
  let colIdx = 0;
  let rowMaxH = 0;
  let ix = 40;
  let iy = connected.length > 0 ? maxY + 32 : 40;
  for (const t of isolated) {
    const st = byName.get(t.table)!;
    pos[t.table] = { x: ix, y: iy };
    rowMaxH = Math.max(rowMaxH, cardHeight(st));
    colIdx += 1;
    if (colIdx >= 4) {
      colIdx = 0;
      ix = 40;
      iy += rowMaxH + 44;
      rowMaxH = 0;
    } else {
      ix += CARD_W + 64;
    }
  }
  return pos;
}

function inferForeignKeys(tables: DbTableStructureDto[], explicit: ErEdge[]): ErEdge[] {
  const byLower = new Map<string, DbTableStructureDto>();
  for (const t of tables) byLower.set(t.table.toLowerCase(), t);
  const existingKeys = new Set(
    explicit.map((e) => `${e.sourceTable}.${e.sourceColumn}->${e.targetTable}.${e.targetColumn}`.toLowerCase())
  );
  const out: ErEdge[] = [];

  for (const t of tables) {
    for (const c of t.columns) {
      const colLow = c.name.toLowerCase();
      if (!colLow.endsWith("_id") || colLow === "id") continue;
      const stem = colLow.slice(0, -3);
      const target =
        byLower.get(stem) ?? byLower.get(`${stem}s`) ?? byLower.get(`${stem}es`);
      if (!target || target.table === t.table) continue;
      const pkCol = target.columns.find((tc) => tc.isPrimaryKey)?.name ?? "id";
      const sig = `${t.table}.${c.name}->${target.table}.${pkCol}`.toLowerCase();
      if (existingKeys.has(sig)) continue;
      existingKeys.add(sig);
      out.push({
        id: `inf:${sig}`,
        sourceTable: t.table,
        sourceColumn: c.name,
        targetTable: target.table,
        targetColumn: pkCol,
        inferred: true,
      });
    }
  }
  return out;
}

function buildMermaid(tables: DbTableStructureDto[], edges: ErEdge[]): string {
  const lines = ["erDiagram"];
  for (const t of tables) {
    lines.push(`  ${t.table} {`);
    for (const c of t.columns) {
      const safeType = c.dataType.replace(/\s+/g, "_").replace(/[(),]/g, "");
      const mark = c.isPrimaryKey ? " PK" : c.isUnique ? " UK" : "";
      lines.push(`    ${safeType || "TEXT"} ${c.name}${mark}`);
    }
    lines.push("  }");
  }
  for (const e of edges) {
    const rel = e.inferred ? "}o..||" : "}o--||";
    lines.push(`  ${e.sourceTable} ${rel} ${e.targetTable} : "${e.sourceColumn} -> ${e.targetColumn}"`);
  }
  return lines.join("\n");
}

function buildDbml(tables: DbTableStructureDto[], edges: ErEdge[]): string {
  const lines: string[] = [];
  for (const t of tables) {
    lines.push(`Table ${t.table} {`);
    for (const c of t.columns) {
      const attrs: string[] = [];
      if (c.isPrimaryKey) attrs.push("pk");
      if (!c.nullable) attrs.push("not null");
      if (c.isUnique && !c.isPrimaryKey) attrs.push("unique");
      lines.push(`  ${c.name} ${c.dataType}${attrs.length ? ` [${attrs.join(", ")}]` : ""}`);
    }
    lines.push("}\n");
  }
  for (const e of edges) {
    lines.push(`Ref: ${e.sourceTable}.${e.sourceColumn} > ${e.targetTable}.${e.targetColumn}`);
  }
  return lines.join("\n");
}

export function ErDiagramView({
  connection,
  schemaTree,
  onStructureLoaded,
  onOpenTable,
  onOpenQueryWithSql,
  onNotify,
}: ErDiagramViewProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      loadSeqRef.current += 1;
    };
  }, []);

  const allTableObjects = useMemo<DbObjectSummaryDto[]>(() => {
    if (!schemaTree) return [];
    const list: DbObjectSummaryDto[] = [];
    for (const db of schemaTree.databases) {
      for (const sc of db.schemas) {
        list.push(...sc.tables);
      }
    }
    return list;
  }, [schemaTree]);

  const schemaNames = useMemo(() => {
    const set = new Set<string>();
    for (const t of allTableObjects) {
      if (t.schema) set.add(t.schema);
    }
    return Array.from(set);
  }, [allTableObjects]);

  const [schemaFilter, setSchemaFilter] = useState<string>("");
  const [tableSearch, setTableSearch] = useState("");
  const [showTablePicker, setShowTablePicker] = useState(false);
  const [selectedTableNames, setSelectedTableNames] = useState<Set<string> | null>(null);
  const [copiedDdl, setCopiedDdl] = useState(false);

  const [structures, setStructures] = useState<DbTableStructureDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [inferFk, setInferFk] = useState(true);
  const [positions, setPositions] = useState<Record<string, NodePos>>(() => loadPositions(connection.id));
  const [pan, setPan] = useState({ x: 24, y: 24 });
  const [zoom, setZoom] = useState(0.95);
  const [selectedTable, setSelectedTable] = useState<string | null>(null);
  const [dragState, setDragState] = useState<
    | null
    | { kind: "pan"; startX: number; startY: number; origX: number; origY: number }
    | { kind: "node"; table: string; startX: number; startY: number; origX: number; origY: number }
  >(null);

  const filteredTableObjects = useMemo(() => {
    return allTableObjects.filter((obj) => {
      if (schemaFilter && obj.schema !== schemaFilter) return false;
      if (selectedTableNames && !selectedTableNames.has(obj.name)) return false;
      return true;
    });
  }, [allTableObjects, schemaFilter, selectedTableNames]);

  const loadAll = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const targets = selectedTableNames ? filteredTableObjects : filteredTableObjects.slice(0, MAX_INITIAL_TABLES);
    if (targets.length === 0) {
      setStructures([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setProgress({ done: 0, total: targets.length });
    const loaded: DbTableStructureDto[] = [];
    for (let i = 0; i < targets.length; i++) {
      if (seq !== loadSeqRef.current) return;
      const obj = targets[i];
      try {
        const st = await riffwaveApi.dbDescribeTable(connection.id, obj.name, {
          database: obj.database ?? connection.database ?? null,
          schema: obj.schema ?? null,
        });
        if (seq !== loadSeqRef.current) return;
        loaded.push(st);
        onStructureLoaded?.(st);
      } catch {
        // skip unreadable table
      }
      if (seq !== loadSeqRef.current) return;
      setProgress({ done: i + 1, total: targets.length });
    }
    if (seq !== loadSeqRef.current) return;
    setStructures(loaded);
    setLoading(false);
  }, [connection.database, connection.id, filteredTableObjects, onStructureLoaded, selectedTableNames]);

  useEffect(() => {
    setPositions(loadPositions(connection.id));
    setSelectedTable(null);
    void loadAll();
  }, [connection.id, loadAll]);

  const edges = useMemo<ErEdge[]>(() => {
    const explicit: ErEdge[] = [];
    const nameSet = new Set(structures.map((s) => s.table));
    for (const s of structures) {
      for (const fk of s.foreignKeys) {
        if (!nameSet.has(fk.referencedTable)) continue;
        explicit.push({
          id: `fk:${s.table}:${fk.name}`,
          sourceTable: s.table,
          sourceColumn: fk.columns[0] ?? "",
          targetTable: fk.referencedTable,
          targetColumn: fk.referencedColumns[0] ?? "",
          inferred: false,
        });
      }
    }
    return inferFk ? [...explicit, ...inferForeignKeys(structures, explicit)] : explicit;
  }, [inferFk, structures]);

  // Populate initial positions if missing
  useEffect(() => {
    if (structures.length === 0) return;
    setPositions((prev) => {
      const missing = structures.some((s) => !prev[s.table]);
      if (!missing) return prev;
      const auto = autoLayout(structures, edges);
      const next = { ...auto, ...prev };
      savePositions(connection.id, next);
      return next;
    });
  }, [connection.id, edges, structures]);

  const connectedTables = useMemo(() => {
    if (!selectedTable) return null;
    const set = new Set<string>([selectedTable]);
    for (const e of edges) {
      if (e.sourceTable === selectedTable) set.add(e.targetTable);
      if (e.targetTable === selectedTable) set.add(e.sourceTable);
    }
    return set;
  }, [edges, selectedTable]);

  const canvasBounds = useMemo(() => {
    let maxX = 960;
    let maxY = 640;
    for (const st of structures) {
      const p = positions[st.table] ?? { x: 40, y: 40 };
      maxX = Math.max(maxX, p.x + CARD_W + 120);
      maxY = Math.max(maxY, p.y + cardHeight(st) + 120);
    }
    return { w: maxX, h: maxY };
  }, [positions, structures]);

  const fitView = () => {
    const vp = viewportRef.current;
    if (!vp) return;
    const z = Math.min(1.1, Math.max(0.35, Math.min((vp.clientWidth - 40) / canvasBounds.w, (vp.clientHeight - 40) / canvasBounds.h)));
    setZoom(Number(z.toFixed(2)));
    setPan({ x: 20, y: 20 });
  };

  const handleAutoLayout = () => {
    const next = autoLayout(structures, edges);
    setPositions(next);
    savePositions(connection.id, next);
    setPan({ x: 24, y: 24 });
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (!dragState) return;
    const dx = e.clientX - dragState.startX;
    const dy = e.clientY - dragState.startY;
    if (dragState.kind === "pan") {
      setPan({ x: dragState.origX + dx, y: dragState.origY + dy });
    } else {
      const nx = Math.max(10, Math.round(dragState.origX + dx / zoom));
      const ny = Math.max(10, Math.round(dragState.origY + dy / zoom));
      setPositions((prev) => ({ ...prev, [dragState.table]: { x: nx, y: ny } }));
    }
  };

  const handlePointerUp = () => {
    if (dragState?.kind === "node") {
      savePositions(connection.id, positions);
    }
    setDragState(null);
  };

  const generateJoinSql = () => {
    if (!selectedTable) return;
    const rels = edges.filter((e) => e.sourceTable === selectedTable || e.targetTable === selectedTable);
    const st = structures.find((s) => s.table === selectedTable);
    const fqMain = formatQualifiedTable(connection.engine, st?.schema, selectedTable);
    if (rels.length === 0) {
      onOpenQueryWithSql(`SELECT *\nFROM ${fqMain}\nLIMIT 100;`, `查询 ${selectedTable}`);
      return;
    }
    const joins = rels.map((r) => {
      const other = r.sourceTable === selectedTable ? r.targetTable : r.sourceTable;
      const otherSt = structures.find((s) => s.table === other);
      const fqOther = formatQualifiedTable(connection.engine, otherSt?.schema, other);
      return `LEFT JOIN ${fqOther}\n  ON ${quoteSqlIdent(connection.engine, r.sourceTable)}.${quoteSqlIdent(connection.engine, r.sourceColumn)} = ${quoteSqlIdent(connection.engine, r.targetTable)}.${quoteSqlIdent(connection.engine, r.targetColumn)}`;
    });
    onOpenQueryWithSql(`SELECT *\nFROM ${fqMain}\n${joins.join("\n")}\nLIMIT 100;`, `JOIN ${selectedTable}`);
  };

  const focusTable = (name: string) => {
    const pos = positions[name];
    const vp = viewportRef.current;
    if (!pos || !vp) return;
    setSelectedTable(name);
    setPan({
      x: Math.round(vp.clientWidth / 2 - (pos.x + CARD_W / 2) * zoom),
      y: Math.round(vp.clientHeight / 2 - (pos.y + 80) * zoom),
    });
  };

  const exportSvg = () => {
    const cs = getComputedStyle(document.documentElement);
    const bgCanvas = cs.getPropertyValue("--bg-canvas").trim() || "#111215";
    const bgCard = cs.getPropertyValue("--bg-elevated").trim() || "#17191e";
    const border = cs.getPropertyValue("--border-default").trim() || "#2c313b";
    const fgPrimary = cs.getPropertyValue("--text-primary").trim() || "#f1f2f4";
    const fgSecondary = cs.getPropertyValue("--text-secondary").trim() || "#a8aeb8";
    const accent = cs.getPropertyValue("--accent-primary").trim() || "#e56b24";
    const cyan = cs.getPropertyValue("--accent-cyan").trim() || "#58a6ff";

    const svgLines = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${canvasBounds.w}" height="${canvasBounds.h}" viewBox="0 0 ${canvasBounds.w} ${canvasBounds.h}">`,
      `<rect width="100%" height="100%" fill="${bgCanvas}"/>`,
    ];
    for (const e of edges) {
      const src = positions[e.sourceTable];
      const dst = positions[e.targetTable];
      if (!src || !dst) continue;
      const x1 = src.x + CARD_W;
      const y1 = src.y + HEADER_H + 14;
      const x2 = dst.x;
      const y2 = dst.y + HEADER_H + 14;
      const cx = (x1 + x2) / 2;
      svgLines.push(
        `<path d="M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}" fill="none" stroke="${e.inferred ? cyan : accent}" stroke-width="1.6" ${e.inferred ? 'stroke-dasharray="5 4"' : ""}/>`
      );
    }
    for (const st of structures) {
      const p = positions[st.table] ?? { x: 40, y: 40 };
      const h = cardHeight(st);
      svgLines.push(`<rect x="${p.x}" y="${p.y}" width="${CARD_W}" height="${h}" rx="8" fill="${bgCard}" stroke="${border}"/>`);
      svgLines.push(`<text x="${p.x + 12}" y="${p.y + 22}" fill="${fgPrimary}" font-family="monospace" font-size="12" font-weight="600">${st.table}</text>`);
      st.columns.slice(0, MAX_VISIBLE_COLS).forEach((c, idx) => {
        svgLines.push(
          `<text x="${p.x + 12}" y="${p.y + HEADER_H + 15 + idx * ROW_H}" fill="${fgSecondary}" font-family="monospace" font-size="11">${c.isPrimaryKey ? "PK " : ""}${c.name}: ${c.dataType}</text>`
        );
      });
    }
    svgLines.push("</svg>");
    downloadTextFile(`${connection.name}-er.svg`, svgLines.join("\n"), "image/svg+xml;charset=utf-8");
    onNotify("success", "已下载 ER 关系图 SVG");
  };

  const selectedStruct = structures.find((s) => s.table === selectedTable) ?? null;

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* Toolbar */}
      <div
        className="px-3.5 py-2 border-b flex items-center justify-between gap-2 flex-wrap shrink-0"
        style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadAll()}
            className="rw-btn py-1 px-2.5 text-caption"
          >
            {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
            {loading ? `读取结构 ${progress.done}/${progress.total}` : "刷新 ER"}
          </button>

          <label className="inline-flex items-center gap-1.5 text-caption cursor-pointer px-1.5">
            <input
              type="checkbox"
              checked={inferFk}
              onChange={(e) => setInferFk(e.target.checked)}
            />
            <Link2 className="w-3 h-3 text-[var(--accent-cyan)]" />
            推断隐式外键
          </label>

          <button type="button" onClick={handleAutoLayout} className="rw-btn py-1 px-2.5 text-caption">
            <LayoutGrid className="w-3 h-3" />
            自动排版
          </button>

          <button type="button" onClick={fitView} className="rw-btn py-1 px-2 text-caption">
            <Maximize2 className="w-3 h-3" />
            适配
          </button>

          {schemaNames.length > 1 && (
            <select
              value={schemaFilter}
              onChange={(e) => setSchemaFilter(e.target.value)}
              className="rw-input py-1 px-2 text-caption font-mono-code"
              aria-label="按 Schema 筛选"
            >
              <option value="">全部 Schema</option>
              {schemaNames.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          )}

          <div className="relative">
            <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={tableSearch}
              onChange={(e) => setTableSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isImeComposing(e) && tableSearch.trim()) {
                  const q = tableSearch.trim().toLowerCase();
                  const hit = structures.find((s) => s.table.toLowerCase().includes(q));
                  if (hit) focusTable(hit.table);
                }
              }}
              placeholder="定位表..."
              className="rw-input py-1 pl-6 pr-2 text-caption w-[116px]"
            />
          </div>

          <div className="relative">
            <button
              type="button"
              onClick={() => setShowTablePicker((v) => !v)}
              className="rw-btn py-1 px-2 text-caption"
            >
              <ListFilter className="w-3 h-3" />
              选表 ({structures.length}/{allTableObjects.length})
            </button>
            {showTablePicker && (
              <div
                className="absolute left-0 top-8 w-[240px] max-h-[280px] overflow-y-auto rw-scroll rounded-[var(--radius-md)] border p-2 z-30 space-y-1"
                style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)", boxShadow: "var(--shadow-popover)" }}
              >
                <div className="flex items-center justify-between pb-1 border-b text-micro" style={{ borderColor: "var(--border-subtle)" }}>
                  <button
                    type="button"
                    onClick={() => setSelectedTableNames(null)}
                    className="text-[var(--accent-primary)] cursor-pointer"
                  >
                    默认前 {MAX_INITIAL_TABLES} 张
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowTablePicker(false)}
                    className="text-[var(--text-muted)] cursor-pointer"
                  >
                    完成
                  </button>
                </div>
                {allTableObjects.map((t) => {
                  const checked = selectedTableNames ? selectedTableNames.has(t.name) : structures.some((s) => s.table === t.name);
                  return (
                    <label key={`${t.schema}:${t.name}`} className="flex items-center gap-2 px-1.5 py-0.5 rounded hover:bg-[var(--bg-hover)] text-caption font-mono-code cursor-pointer">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => {
                          setSelectedTableNames((prev) => {
                            const base = prev ? new Set(prev) : new Set(structures.map((s) => s.table));
                            if (e.target.checked) base.add(t.name);
                            else base.delete(t.name);
                            return base;
                          });
                        }}
                      />
                      <span className="truncate">{t.name}</span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          <div className="inline-flex items-center gap-1 text-micro font-mono-code tabular-nums">
            <button
              type="button"
              onClick={() => setZoom((z) => Math.max(0.35, Number((z - 0.1).toFixed(2))))}
              className="rw-btn p-1"
              aria-label="缩小"
            >
              <Minus className="w-3 h-3" />
            </button>
            <span className="w-10 text-center">{Math.round(zoom * 100)}%</span>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.min(1.8, Number((z + 0.1).toFixed(2))))}
              className="rw-btn p-1"
              aria-label="放大"
            >
              <Plus className="w-3 h-3" />
            </button>
          </div>
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-micro font-mono-code tabular-nums text-[var(--text-muted)] mr-1">
            {structures.length} 表 · {edges.length} 关系
          </span>
          <button
            type="button"
            disabled={structures.length === 0}
            onClick={() => {
              void navigator.clipboard.writeText(buildMermaid(structures, edges));
              onNotify("success", "已复制 Mermaid erDiagram 到剪贴板");
            }}
            className="rw-btn py-1 px-2 text-caption"
          >
            Mermaid
          </button>
          <button
            type="button"
            disabled={structures.length === 0}
            onClick={() => {
              void navigator.clipboard.writeText(buildDbml(structures, edges));
              onNotify("success", "已复制 DBML 到剪贴板");
            }}
            className="rw-btn py-1 px-2 text-caption"
          >
            DBML
          </button>
          <button
            type="button"
            disabled={structures.length === 0}
            onClick={() => {
              const allDdl = structures.map((s) => s.ddl).filter(Boolean).join("\n\n");
              if (!allDdl) {
                onNotify("info", "当前表暂未返回 DDL 文本");
                return;
              }
              void navigator.clipboard.writeText(allDdl);
              setCopiedDdl(true);
              window.setTimeout(() => setCopiedDdl(false), 1400);
              onNotify("success", `已复制 ${structures.length} 张表的 DDL`);
            }}
            className="rw-btn py-1 px-2 text-caption"
          >
            {copiedDdl ? <Check className="w-3 h-3 text-[var(--status-ok)]" /> : <Copy className="w-3 h-3" />}
            DDL
          </button>
          <button
            type="button"
            disabled={structures.length === 0}
            onClick={exportSvg}
            className="rw-btn py-1 px-2 text-caption"
          >
            <Download className="w-3 h-3" />
            SVG
          </button>
        </div>
      </div>

      {/* Interactive Pan/Zoom Canvas */}
      <div
        ref={viewportRef}
        className="flex-1 min-h-0 overflow-hidden relative select-none"
        style={{
          backgroundColor: "var(--bg-canvas)",
          backgroundImage: "radial-gradient(var(--border-default) 1px, transparent 1px)",
          backgroundSize: "20px 20px",
          cursor: dragState ? "grabbing" : "grab",
        }}
        onPointerDown={(e) => {
          if (e.target === viewportRef.current || e.target === svgRef.current) {
            setSelectedTable(null);
            setDragState({ kind: "pan", startX: e.clientX, startY: e.clientY, origX: pan.x, origY: pan.y });
          }
        }}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerLeave={handlePointerUp}
        onDoubleClick={(e) => {
          if (e.target === viewportRef.current || e.target === svgRef.current) {
            fitView();
          }
        }}
        onWheel={(e) => {
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            const vp = viewportRef.current;
            const delta = e.deltaY > 0 ? -0.08 : 0.08;
            const nextZoom = Math.min(1.8, Math.max(0.35, Number((zoom + delta).toFixed(2))));
            if (vp) {
              const rect = vp.getBoundingClientRect();
              const cx = e.clientX - rect.left;
              const cy = e.clientY - rect.top;
              const ratio = nextZoom / zoom;
              setPan((p) => ({
                x: Math.round(cx - (cx - p.x) * ratio),
                y: Math.round(cy - (cy - p.y) * ratio),
              }));
            }
            setZoom(nextZoom);
          } else {
            setPan((p) => ({ x: p.x - e.deltaX, y: p.y - e.deltaY }));
          }
        }}
      >
        {structures.length === 0 && !loading ? (
          <div className="h-full flex flex-col items-center justify-center gap-2 text-footnote text-[var(--text-muted)]">
            <Table2 className="w-6 h-6" />
            <span>当前连接暂无可绘制的数据表</span>
          </div>
        ) : (
          <div
            style={{
              width: `${canvasBounds.w}px`,
              height: `${canvasBounds.h}px`,
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transformOrigin: "0 0",
              position: "relative",
            }}
          >
            {/* Relationship Edge Layer */}
            <svg
              ref={svgRef}
              width={canvasBounds.w}
              height={canvasBounds.h}
              className="absolute inset-0 pointer-events-none"
            >
              {edges.map((e) => {
                const srcSt = structures.find((s) => s.table === e.sourceTable);
                const dstSt = structures.find((s) => s.table === e.targetTable);
                const srcPos = positions[e.sourceTable];
                const dstPos = positions[e.targetTable];
                if (!srcSt || !dstSt || !srcPos || !dstPos) return null;

                const srcColIdx = Math.max(0, srcSt.columns.findIndex((c) => c.name === e.sourceColumn));
                const dstColIdx = Math.max(0, dstSt.columns.findIndex((c) => c.name === e.targetColumn));
                const y1 = srcPos.y + HEADER_H + Math.min(srcColIdx, MAX_VISIBLE_COLS - 1) * ROW_H + ROW_H / 2;
                const y2 = dstPos.y + HEADER_H + Math.min(dstColIdx, MAX_VISIBLE_COLS - 1) * ROW_H + ROW_H / 2;

                const srcRight = srcPos.x + CARD_W;
                const dstRight = dstPos.x + CARD_W;
                const x1 = srcPos.x < dstPos.x ? srcRight : srcPos.x;
                const x2 = srcPos.x < dstPos.x ? dstPos.x : dstRight;
                const ctrlOffset = Math.max(48, Math.abs(x2 - x1) * 0.45);
                const cx1 = x1 + (srcPos.x < dstPos.x ? ctrlOffset : -ctrlOffset);
                const cx2 = x2 + (srcPos.x < dstPos.x ? -ctrlOffset : ctrlOffset);

                const isHighlighted =
                  !selectedTable || e.sourceTable === selectedTable || e.targetTable === selectedTable;
                const stroke = e.inferred ? "var(--accent-cyan)" : "var(--accent-primary)";

                return (
                  <g key={e.id} opacity={isHighlighted ? 0.92 : 0.18}>
                    <path
                      d={`M ${x1} ${y1} C ${cx1} ${y1}, ${cx2} ${y2}, ${x2} ${y2}`}
                      fill="none"
                      stroke={stroke}
                      strokeWidth={isHighlighted && selectedTable ? 2.2 : 1.5}
                      strokeDasharray={e.inferred ? "5 4" : undefined}
                    />
                    <circle cx={x1} cy={y1} r={3} fill={stroke} />
                    <circle cx={x2} cy={y2} r={3.5} fill="var(--bg-canvas)" stroke={stroke} strokeWidth={1.6} />
                  </g>
                );
              })}
            </svg>

            {/* Table Cards */}
            {structures.map((st) => {
              const p = positions[st.table] ?? { x: 40, y: 40 };
              const active = selectedTable === st.table;
              const dimmed = connectedTables !== null && !connectedTables.has(st.table);
              const extraCount = Math.max(0, st.columns.length - MAX_VISIBLE_COLS);
              return (
                <div
                  key={st.table}
                  style={{
                    position: "absolute",
                    left: `${p.x}px`,
                    top: `${p.y}px`,
                    width: `${CARD_W}px`,
                    backgroundColor: "var(--bg-elevated)",
                    borderColor: active ? "var(--accent-primary)" : "var(--border-default)",
                    opacity: dimmed ? 0.35 : 1,
                    boxShadow: "var(--shadow-card)",
                  }}
                  className="rounded-[var(--radius-md)] border overflow-hidden transition-opacity"
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    setSelectedTable(st.table);
                  }}
                >
                  <div
                    className="h-[34px] px-2.5 border-b flex items-center justify-between gap-2 cursor-move"
                    style={{ backgroundColor: active ? "var(--accent-primary-soft)" : "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      setSelectedTable(st.table);
                      setDragState({
                        kind: "node",
                        table: st.table,
                        startX: e.clientX,
                        startY: e.clientY,
                        origX: p.x,
                        origY: p.y,
                      });
                    }}
                  >
                    <span className="flex items-center gap-1.5 min-w-0 font-mono-code text-caption font-semibold text-[var(--text-primary)]">
                      <Table2 className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
                      <span className="truncate">{st.table}</span>
                    </span>
                    <span className="text-micro font-mono-code tabular-nums text-[var(--text-muted)] shrink-0">
                      {st.columns.length}
                    </span>
                  </div>

                  <div className="py-1">
                    {st.columns.slice(0, MAX_VISIBLE_COLS).map((col) => {
                      const isFk = edges.some((e) => e.sourceTable === st.table && e.sourceColumn === col.name);
                      return (
                        <div
                          key={col.name}
                          className="h-[22px] px-2.5 flex items-center justify-between gap-2 text-micro font-mono-code"
                        >
                          <span className="flex items-center gap-1 min-w-0 truncate text-[var(--text-primary)]">
                            {col.isPrimaryKey ? (
                              <KeyRound className="w-2.5 h-2.5 text-[var(--accent-primary)] shrink-0" />
                            ) : isFk ? (
                              <Link2 className="w-2.5 h-2.5 text-[var(--accent-cyan)] shrink-0" />
                            ) : (
                              <span className="w-2.5 shrink-0" />
                            )}
                            <span className="truncate">{col.name}</span>
                          </span>
                          <span className="text-[var(--text-muted)] truncate max-w-[82px] shrink-0">
                            {col.dataType}
                          </span>
                        </div>
                      );
                    })}
                    {extraCount > 0 && (
                      <div className="px-2.5 pt-0.5 text-micro text-[var(--text-muted)] font-mono-code">
                        +{extraCount} 更多字段
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Selected Table Floating Action Strip */}
        {selectedStruct && (
          <div
            className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-[var(--radius-md)] border px-3 py-2 flex items-center gap-2 z-20"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-default)",
              boxShadow: "var(--shadow-popover)",
            }}
          >
            <span className="font-mono-code text-caption font-semibold text-[var(--text-primary)] mr-1">
              {selectedStruct.table}
            </span>
            <button
              type="button"
              onClick={() =>
                onOpenTable(
                  {
                    database: selectedStruct.database ?? connection.database ?? null,
                    schema: selectedStruct.schema ?? null,
                    name: selectedStruct.table,
                    objectType: "table",
                    rowEstimate: selectedStruct.rowEstimate ?? null,
                  },
                  "data"
                )
              }
              className="rw-btn py-1 px-2 text-caption"
            >
              <Table2 className="w-3 h-3" />
              数据
            </button>
            <button
              type="button"
              onClick={() =>
                onOpenTable(
                  {
                    database: selectedStruct.database ?? connection.database ?? null,
                    schema: selectedStruct.schema ?? null,
                    name: selectedStruct.table,
                    objectType: "table",
                    rowEstimate: selectedStruct.rowEstimate ?? null,
                  },
                  "structure"
                )
              }
              className="rw-btn py-1 px-2 text-caption"
            >
              结构
            </button>
            <button
              type="button"
              onClick={generateJoinSql}
              className="rw-btn rw-btn-primary py-1 px-2.5 text-caption"
            >
              <TerminalSquare className="w-3 h-3" />
              生成 JOIN 查询
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
