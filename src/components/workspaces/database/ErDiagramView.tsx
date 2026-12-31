import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlignHorizontalJustifyStart,
  AlignVerticalJustifyStart,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Grid,
  KeyRound,
  LayoutGrid,
  Link2,
  ListFilter,
  Loader2,
  Magnet,
  Maximize2,
  Minus,
  Plus,
  RefreshCw,
  Search,
  Table2,
  TerminalSquare,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/keyboard";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  DbConnectionProfileDto,
  DbObjectSummaryDto,
  DbSchemaTreeDto,
  DbTableStructureDto,
} from "@/types/riffwave";
import {
  buildAddForeignKeySql,
  buildDropForeignKeySql,
  downloadTextFile,
  formatQualifiedTable,
  quoteSqlIdent,
} from "./sqlUtils";

interface ErDiagramViewProps {
  connection: DbConnectionProfileDto;
  schemaTree: DbSchemaTreeDto | null;
  activeDatabase?: string | null;
  databaseNonce?: number;
  onExpandDatabase?: (dbName: string) => void;
  onStructureLoaded?: (structure: DbTableStructureDto) => void;
  onOpenTable: (obj: DbObjectSummaryDto, mode: "data" | "structure") => void;
  onOpenDesignTable?: (obj: DbObjectSummaryDto) => void;
  onOpenQueryWithSql: (sql: string, title?: string, database?: string) => void;
  onNotify: (kind: "success" | "info" | "warn" | "error", title: string, detail?: string) => void;
}

interface ErEdge {
  id: string;
  name: string;
  sourceKey: string;
  targetKey: string;
  sourceTable: string;
  sourceSchema?: string | null;
  sourceColumn: string;
  targetTable: string;
  targetSchema?: string | null;
  targetColumn: string;
  onDelete?: string | null;
  onUpdate?: string | null;
  inferred: boolean;
}

interface NodePos {
  x: number;
  y: number;
}

type DragSession =
  | {
      kind: "pan";
      pointerId: number;
      startX: number;
      startY: number;
      origX: number;
      origY: number;
    }
  | {
      kind: "node";
      pointerId: number;
      primaryKey: string;
      startX: number;
      startY: number;
      origPositions: Record<string, NodePos>;
      moved: boolean;
    }
  | {
      kind: "marquee";
      pointerId: number;
      startWorldX: number;
      startWorldY: number;
      curWorldX: number;
      curWorldY: number;
    }
  | {
      kind: "minimap";
      pointerId: number;
    };

const CARD_W = 248;
const HEADER_H = 34;
const ROW_H = 22;
const COLLAPSED_MAX_COLS = 14;
const MAX_INITIAL_TABLES = 60;
const GRID_STEP = 20;
const LOAD_BATCH_SIZE = 6;
const MINIMAP_W = 168;
const MINIMAP_H = 112;

function nodeKeyOf(st: Pick<DbTableStructureDto, "database" | "schema" | "table">): string {
  return `${st.database?.trim() || ""}.${st.schema?.trim() || ""}.${st.table}`;
}

function tableObjKey(obj: Pick<DbObjectSummaryDto, "database" | "schema" | "name">): string {
  return `${obj.database?.trim() || ""}.${obj.schema?.trim() || ""}.${obj.name}`;
}

function posStorageKey(connId: string): string {
  return `rw.db.erPos.v2:${connId}`;
}

function loadPositions(connId: string): Record<string, NodePos> {
  try {
    const raw = localStorage.getItem(posStorageKey(connId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, NodePos>;
    return parsed && typeof parsed === "object" ? parsed : {};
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

function snapCoord(v: number, enabled: boolean): number {
  return enabled ? Math.round(v / GRID_STEP) * GRID_STEP : Math.round(v);
}

function getVisibleColumns(
  st: DbTableStructureDto,
  fkCols: Set<string>,
  compactMode: boolean,
  expanded: boolean
) {
  const filtered = compactMode
    ? st.columns.filter((c) => c.isPrimaryKey || fkCols.has(c.name))
    : st.columns;
  const base = filtered.length > 0 ? filtered : st.columns.slice(0, 3);
  if (expanded || compactMode || base.length <= COLLAPSED_MAX_COLS) {
    return { list: base, hiddenCount: 0 };
  }
  return { list: base.slice(0, COLLAPSED_MAX_COLS), hiddenCount: base.length - COLLAPSED_MAX_COLS };
}

function calcCardHeight(
  st: DbTableStructureDto,
  fkCols: Set<string>,
  compactMode: boolean,
  expanded: boolean
): number {
  const { list, hiddenCount } = getVisibleColumns(st, fkCols, compactMode, expanded);
  const extraH = hiddenCount > 0 || (expanded && st.columns.length > COLLAPSED_MAX_COLS) ? 24 : 0;
  return HEADER_H + Math.max(1, list.length) * ROW_H + extraH + 8;
}

function autoLayoutHierarchical(
  tables: DbTableStructureDto[],
  edges: ErEdge[],
  fkColMap: Map<string, Set<string>>,
  compactMode: boolean
): Record<string, NodePos> {
  const parents = new Map<string, Set<string>>();
  const children = new Map<string, Set<string>>();
  for (const t of tables) {
    const k = nodeKeyOf(t);
    parents.set(k, new Set());
    children.set(k, new Set());
  }
  for (const e of edges) {
    if (parents.has(e.sourceKey) && children.has(e.targetKey) && e.sourceKey !== e.targetKey) {
      parents.get(e.sourceKey)!.add(e.targetKey);
      children.get(e.targetKey)!.add(e.sourceKey);
    }
  }

  const byKey = new Map(tables.map((t) => [nodeKeyOf(t), t]));
  const depth = new Map<string, number>();
  const connected = tables.filter((t) => {
    const k = nodeKeyOf(t);
    return (parents.get(k)?.size ?? 0) > 0 || (children.get(k)?.size ?? 0) > 0;
  });
  const isolated = tables.filter((t) => !connected.includes(t));

  const roots = connected.filter((t) => (parents.get(nodeKeyOf(t))?.size ?? 0) === 0);
  const queue = (roots.length > 0 ? roots : connected.slice(0, 1)).map(nodeKeyOf);
  for (const r of queue) depth.set(r, 0);

  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    const curD = depth.get(cur) ?? 0;
    for (const ch of children.get(cur) ?? []) {
      if (!depth.has(ch)) {
        depth.set(ch, Math.min(5, curD + 1));
        queue.push(ch);
      }
    }
  }
  for (const t of connected) {
    const k = nodeKeyOf(t);
    if (!depth.has(k)) depth.set(k, 1);
  }

  const layers = new Map<number, DbTableStructureDto[]>();
  for (const t of connected) {
    const d = depth.get(nodeKeyOf(t)) ?? 0;
    const arr = layers.get(d) ?? [];
    arr.push(t);
    layers.set(d, arr);
  }

  const pos: Record<string, NodePos> = {};
  let maxY = 40;
  for (const lk of Array.from(layers.keys()).sort((a, b) => a - b)) {
    const colTables = layers.get(lk) ?? [];
    let y = 40;
    const x = 40 + lk * (CARD_W + 100);
    for (const t of colTables) {
      const k = nodeKeyOf(t);
      pos[k] = { x, y };
      y += calcCardHeight(t, fkColMap.get(k) ?? new Set(), compactMode, false) + 40;
      maxY = Math.max(maxY, y);
    }
  }

  // Isolated tables in a clean 4-column grid underneath
  let colIdx = 0;
  let rowMaxH = 0;
  let ix = 40;
  let iy = connected.length > 0 ? maxY + 40 : 40;
  for (const t of isolated) {
    const k = nodeKeyOf(t);
    const st = byKey.get(k)!;
    pos[k] = { x: ix, y: iy };
    rowMaxH = Math.max(rowMaxH, calcCardHeight(st, fkColMap.get(k) ?? new Set(), compactMode, false));
    colIdx += 1;
    if (colIdx >= 4) {
      colIdx = 0;
      ix = 40;
      iy += rowMaxH + 40;
      rowMaxH = 0;
    } else {
      ix += CARD_W + 60;
    }
  }
  return pos;
}

function autoLayoutGrid(
  tables: DbTableStructureDto[],
  fkColMap: Map<string, Set<string>>,
  compactMode: boolean
): Record<string, NodePos> {
  const cols = Math.max(2, Math.ceil(Math.sqrt(tables.length)));
  const pos: Record<string, NodePos> = {};
  let colIdx = 0;
  let x = 40;
  let y = 40;
  let rowMaxH = 0;
  for (const t of tables) {
    const k = nodeKeyOf(t);
    pos[k] = { x, y };
    rowMaxH = Math.max(rowMaxH, calcCardHeight(t, fkColMap.get(k) ?? new Set(), compactMode, false));
    colIdx += 1;
    if (colIdx >= cols) {
      colIdx = 0;
      x = 40;
      y += rowMaxH + 40;
      rowMaxH = 0;
    } else {
      x += CARD_W + 60;
    }
  }
  return pos;
}

function inferForeignKeys(tables: DbTableStructureDto[], explicit: ErEdge[]): ErEdge[] {
  const byLower = new Map<string, DbTableStructureDto[]>();
  for (const t of tables) {
    const k = t.table.toLowerCase();
    const list = byLower.get(k) ?? [];
    list.push(t);
    byLower.set(k, list);
  }
  const existingKeys = new Set(
    explicit.map(
      (e) =>
        `${e.sourceKey}.${e.sourceColumn}->${e.targetKey}.${e.targetColumn}`.toLowerCase()
    )
  );
  const out: ErEdge[] = [];

  for (const t of tables) {
    const srcKey = nodeKeyOf(t);
    for (const c of t.columns) {
      const colLow = c.name.toLowerCase();
      if (!colLow.endsWith("_id") || colLow === "id") continue;
      const stem = colLow.slice(0, -3);
      const candidates = [
        ...(byLower.get(stem) ?? []),
        ...(byLower.get(`${stem}s`) ?? []),
        ...(byLower.get(`${stem}es`) ?? []),
      ];
      const target =
        candidates.find((cand) => cand.schema === t.schema && nodeKeyOf(cand) !== srcKey) ??
        candidates.find((cand) => nodeKeyOf(cand) !== srcKey);
      if (!target) continue;
      const dstKey = nodeKeyOf(target);
      const pkCol = target.columns.find((tc) => tc.isPrimaryKey)?.name ?? "id";
      const sig = `${srcKey}.${c.name}->${dstKey}.${pkCol}`.toLowerCase();
      if (existingKeys.has(sig)) continue;
      existingKeys.add(sig);
      out.push({
        id: `inf:${sig}`,
        name: `inferred_${t.table}_${c.name}`,
        sourceKey: srcKey,
        targetKey: dstKey,
        sourceTable: t.table,
        sourceSchema: t.schema,
        sourceColumn: c.name,
        targetTable: target.table,
        targetSchema: target.schema,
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

function computeEdgeGeometry(
  edge: ErEdge,
  srcSt: DbTableStructureDto,
  dstSt: DbTableStructureDto,
  srcPos: NodePos,
  dstPos: NodePos,
  fkColMap: Map<string, Set<string>>,
  compactMode: boolean,
  expandedCards: Record<string, boolean>
) {
  const srcVis = getVisibleColumns(srcSt, fkColMap.get(edge.sourceKey) ?? new Set(), compactMode, Boolean(expandedCards[edge.sourceKey])).list;
  const dstVis = getVisibleColumns(dstSt, fkColMap.get(edge.targetKey) ?? new Set(), compactMode, Boolean(expandedCards[edge.targetKey])).list;
  const srcColIdx = Math.max(0, srcVis.findIndex((c) => c.name === edge.sourceColumn));
  const dstColIdx = Math.max(0, dstVis.findIndex((c) => c.name === edge.targetColumn));

  const y1 = srcPos.y + HEADER_H + srcColIdx * ROW_H + ROW_H / 2 + 2;
  const y2 = dstPos.y + HEADER_H + dstColIdx * ROW_H + ROW_H / 2 + 2;

  const srcCenter = srcPos.x + CARD_W / 2;
  const dstCenter = dstPos.x + CARD_W / 2;
  const srcToRight = srcCenter <= dstCenter;
  const x1 = srcToRight ? srcPos.x + CARD_W : srcPos.x;
  const x2 = srcToRight ? dstPos.x : dstPos.x + CARD_W;
  const dir1 = srcToRight ? 1 : -1;
  const dir2 = srcToRight ? -1 : 1;
  const handle = Math.max(52, Math.abs(x2 - x1) * 0.45);
  const path = `M ${x1} ${y1} C ${x1 + dir1 * handle} ${y1}, ${x2 + dir2 * handle} ${y2}, ${x2} ${y2}`;

  // Crow's foot N on source (FK) side
  const fx = x1 + dir1 * 12;
  const crowPath = `M ${fx} ${y1} L ${x1} ${y1 - 5.5} M ${fx} ${y1} L ${x1} ${y1} M ${fx} ${y1} L ${x1} ${y1 + 5.5}`;
  // One-bar "||" on target (PK) side
  const tx1 = x2 + dir2 * 8;
  const tx2 = x2 + dir2 * 13;
  const onePath = `M ${tx1} ${y2 - 5.5} L ${tx1} ${y2 + 5.5} M ${tx2} ${y2 - 5.5} L ${tx2} ${y2 + 5.5}`;

  return { x1, y1, x2, y2, path, crowPath, onePath, midX: (x1 + x2) / 2, midY: (y1 + y2) / 2 };
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function ErDiagramView({
  connection,
  schemaTree,
  activeDatabase,
  databaseNonce = 0,
  onExpandDatabase,
  onStructureLoaded,
  onOpenTable,
  onOpenDesignTable,
  onOpenQueryWithSql,
  onNotify,
}: ErDiagramViewProps) {
  const { tr } = useI18n();
  const viewportRef = useRef<HTMLDivElement>(null);
  const minimapRef = useRef<SVGSVGElement>(null);
  const loadSeqRef = useRef(0);
  const dragRef = useRef<DragSession | null>(null);
  const spaceDownRef = useRef(false);

  const [isDragging, setIsDragging] = useState(false);
  const [marqueeRect, setMarqueeRect] = useState<{ x: number; y: number; w: number; h: number } | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Space" && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) {
        spaceDownRef.current = true;
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") spaceDownRef.current = false;
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      loadSeqRef.current += 1;
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, []);

  const databaseNames = useMemo<string[]>(() => {
    if (!schemaTree) return [];
    return schemaTree.databases.map((d) => d.name);
  }, [schemaTree]);

  const resolveDefaultDatabase = useCallback((): string => {
    if (activeDatabase && databaseNames.includes(activeDatabase)) return activeDatabase;
    if (connection.database && databaseNames.includes(connection.database)) return connection.database;
    const currentDb = schemaTree?.databases.find((d) => d.isCurrent);
    if (currentDb) return currentDb.name;
    const firstWithTables = schemaTree?.databases.find((d) =>
      d.schemas.some((s) => s.tables.length > 0)
    );
    if (firstWithTables) return firstWithTables.name;
    return databaseNames[0] ?? connection.database ?? "";
  }, [activeDatabase, connection.database, databaseNames, schemaTree]);

  const [selectedDatabase, setSelectedDatabase] = useState<string>(() => resolveDefaultDatabase());
  const [schemaFilter, setSchemaFilter] = useState<string>("");
  const [tableSearch, setTableSearch] = useState("");
  const [pickerSearch, setPickerSearch] = useState("");
  const [showTablePicker, setShowTablePicker] = useState(false);
  const [selectedTableKeysFilter, setSelectedTableKeysFilter] = useState<Set<string> | null>(null);

  // Sync database when switching connection or explicitly opening ER for a specific database
  useEffect(() => {
    setSelectedDatabase(resolveDefaultDatabase());
    setSchemaFilter("");
    setSelectedTableKeysFilter(null);
    setPickerSearch("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection.id]);

  useEffect(() => {
    if (databaseNonce > 0 && activeDatabase && databaseNames.includes(activeDatabase)) {
      setSelectedDatabase(activeDatabase);
      setSchemaFilter("");
      setSelectedTableKeysFilter(null);
      setPickerSearch("");
    }
  }, [activeDatabase, databaseNames, databaseNonce]);

  // If schemaTree arrives asynchronously after mount, ensure selectedDatabase is valid
  useEffect(() => {
    if (databaseNames.length === 0) return;
    if (!selectedDatabase || !databaseNames.includes(selectedDatabase)) {
      setSelectedDatabase(resolveDefaultDatabase());
    }
  }, [databaseNames, resolveDefaultDatabase, selectedDatabase]);

  // Lazily load schemas if the user selects an unloaded database in ER diagram
  useEffect(() => {
    if (!selectedDatabase || !schemaTree || !onExpandDatabase) return;
    const node = schemaTree.databases.find((d) => d.name === selectedDatabase);
    if (node && node.schemas.length === 0) {
      onExpandDatabase(selectedDatabase);
    }
  }, [onExpandDatabase, schemaTree, selectedDatabase]);

  const dbTableObjects = useMemo<DbObjectSummaryDto[]>(() => {
    if (!schemaTree) return [];
    const list: DbObjectSummaryDto[] = [];
    for (const db of schemaTree.databases) {
      if (selectedDatabase && db.name !== selectedDatabase) continue;
      for (const sc of db.schemas) {
        for (const tbl of sc.tables) {
          list.push(tbl.database ? tbl : { ...tbl, database: db.name });
        }
      }
    }
    return list;
  }, [schemaTree, selectedDatabase]);

  const schemaNames = useMemo(() => {
    const set = new Set<string>();
    for (const t of dbTableObjects) {
      if (t.schema) set.add(t.schema);
    }
    return Array.from(set);
  }, [dbTableObjects]);
  const [copiedDdl, setCopiedDdl] = useState(false);
  const [showExportMenu, setShowExportMenu] = useState(false);
  const [showCreateFk, setShowCreateFk] = useState(false);
  const [fkDraft, setFkDraft] = useState({
    name: "",
    sourceKey: "",
    sourceCol: "",
    targetKey: "",
    targetCol: "",
    onDelete: "NO ACTION",
    onUpdate: "NO ACTION",
  });
  const [fkBusy, setFkBusy] = useState(false);

  // Display options
  const [inferFk, setInferFk] = useState(true);
  const [compactMode, setCompactMode] = useState(false);
  const [showTypes, setShowTypes] = useState(true);
  const [showNullability, setShowNullability] = useState(false);
  const [showGrid, setShowGrid] = useState(true);
  const [snapToGrid, setSnapToGrid] = useState(true);
  const [expandedCards, setExpandedCards] = useState<Record<string, boolean>>({});

  const [structures, setStructures] = useState<DbTableStructureDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [positions, setPositions] = useState<Record<string, NodePos>>(() => loadPositions(connection.id));
  const positionsRef = useRef<Record<string, NodePos>>(positions);
  positionsRef.current = positions;

  const [pan, setPan] = useState({ x: 24, y: 24 });
  const [zoom, setZoom] = useState(0.95);
  const [vpSize, setVpSize] = useState({ w: 960, h: 640 });
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const selectedKeysRef = useRef<Set<string>>(selectedKeys);
  selectedKeysRef.current = selectedKeys;
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);

  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp || typeof ResizeObserver === "undefined") return;
    const sync = () => setVpSize({ w: vp.clientWidth || 960, h: vp.clientHeight || 640 });
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(vp);
    return () => ro.disconnect();
  }, []);

  const scopeTableObjects = useMemo(() => {
    return dbTableObjects.filter((obj) => {
      if (schemaFilter && obj.schema !== schemaFilter) return false;
      return true;
    });
  }, [dbTableObjects, schemaFilter]);

  const pickerFilteredTables = useMemo(() => {
    const q = pickerSearch.trim().toLowerCase();
    if (!q) return scopeTableObjects;
    return scopeTableObjects.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        (t.comment ?? "").toLowerCase().includes(q)
    );
  }, [pickerSearch, scopeTableObjects]);

  const filteredTableObjects = useMemo(() => {
    return scopeTableObjects.filter((obj) => {
      const key = tableObjKey(obj);
      if (selectedTableKeysFilter && !selectedTableKeysFilter.has(key)) return false;
      return true;
    });
  }, [scopeTableObjects, selectedTableKeysFilter]);

  const loadAll = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const targets = selectedTableKeysFilter
      ? filteredTableObjects
      : filteredTableObjects.slice(0, MAX_INITIAL_TABLES);
    if (targets.length === 0) {
      setStructures([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setProgress({ done: 0, total: targets.length });
    const loaded: DbTableStructureDto[] = [];
    let done = 0;

    for (let i = 0; i < targets.length; i += LOAD_BATCH_SIZE) {
      if (seq !== loadSeqRef.current) return;
      const chunk = targets.slice(i, i + LOAD_BATCH_SIZE);
      const results = await Promise.allSettled(
        chunk.map((obj) =>
          riffwaveApi.dbDescribeTable(connection.id, obj.name, {
            database: obj.database ?? connection.database ?? null,
            schema: obj.schema ?? null,
          })
        )
      );
      if (seq !== loadSeqRef.current) return;
      for (const r of results) {
        if (r.status === "fulfilled") {
          loaded.push(r.value);
          onStructureLoaded?.(r.value);
        }
      }
      done += chunk.length;
      setProgress({ done, total: targets.length });
    }
    if (seq !== loadSeqRef.current) return;
    setStructures(loaded);
    setLoading(false);
  }, [connection.database, connection.id, filteredTableObjects, onStructureLoaded, selectedTableKeysFilter]);

  useEffect(() => {
    setPositions(loadPositions(connection.id));
    setSelectedKeys(new Set());
    setSelectedEdgeId(null);
    void loadAll();
  }, [connection.id, loadAll]);

  const structByKey = useMemo(() => {
    const m = new Map<string, DbTableStructureDto>();
    for (const s of structures) m.set(nodeKeyOf(s), s);
    return m;
  }, [structures]);

  const edges = useMemo<ErEdge[]>(() => {
    const explicit: ErEdge[] = [];
    for (const s of structures) {
      const srcKey = nodeKeyOf(s);
      for (const fk of s.foreignKeys) {
        // Match target table within same schema first, then across schemas
        const target =
          structures.find((x) => x.schema === s.schema && x.table === fk.referencedTable) ??
          structures.find((x) => x.table === fk.referencedTable);
        if (!target) continue;
        const dstKey = nodeKeyOf(target);
        explicit.push({
          id: `fk:${srcKey}:${fk.name}`,
          name: fk.name,
          sourceKey: srcKey,
          targetKey: dstKey,
          sourceTable: s.table,
          sourceSchema: s.schema,
          sourceColumn: fk.columns[0] ?? "",
          targetTable: target.table,
          targetSchema: target.schema,
          targetColumn: fk.referencedColumns[0] ?? "",
          onDelete: fk.onDelete,
          onUpdate: fk.onUpdate,
          inferred: false,
        });
      }
    }
    return inferFk ? [...explicit, ...inferForeignKeys(structures, explicit)] : explicit;
  }, [inferFk, structures]);

  const fkColMap = useMemo(() => {
    const m = new Map<string, Set<string>>();
    for (const e of edges) {
      const set = m.get(e.sourceKey) ?? new Set<string>();
      set.add(e.sourceColumn);
      m.set(e.sourceKey, set);
    }
    return m;
  }, [edges]);

  // Populate missing node positions automatically without overwriting user dragged positions
  useEffect(() => {
    if (structures.length === 0) return;
    setPositions((prev) => {
      const missing = structures.some((s) => !prev[nodeKeyOf(s)]);
      if (!missing) return prev;
      const auto = autoLayoutHierarchical(structures, edges, fkColMap, compactMode);
      const next = { ...auto, ...prev };
      savePositions(connection.id, next);
      return next;
    });
  }, [compactMode, connection.id, edges, fkColMap, structures]);

  const connectedKeys = useMemo(() => {
    if (selectedKeys.size === 0) return null;
    const set = new Set<string>(selectedKeys);
    for (const e of edges) {
      if (selectedKeys.has(e.sourceKey)) set.add(e.targetKey);
      if (selectedKeys.has(e.targetKey)) set.add(e.sourceKey);
    }
    return set;
  }, [edges, selectedKeys]);

  const canvasBounds = useMemo(() => {
    let maxX = 960;
    let maxY = 640;
    for (const st of structures) {
      const k = nodeKeyOf(st);
      const p = positions[k] ?? { x: 40, y: 40 };
      const h = calcCardHeight(st, fkColMap.get(k) ?? new Set(), compactMode, Boolean(expandedCards[k]));
      maxX = Math.max(maxX, p.x + CARD_W + 140);
      maxY = Math.max(maxY, p.y + h + 140);
    }
    return { w: maxX, h: maxY };
  }, [compactMode, expandedCards, fkColMap, positions, structures]);

  const fitView = useCallback(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const z = Math.min(
      1.15,
      Math.max(0.28, Math.min((vp.clientWidth - 48) / canvasBounds.w, (vp.clientHeight - 48) / canvasBounds.h))
    );
    setZoom(Number(z.toFixed(2)));
    setPan({ x: 24, y: 24 });
  }, [canvasBounds.h, canvasBounds.w]);

  const handleLayout = (kind: "hierarchical" | "grid") => {
    const next =
      kind === "hierarchical"
        ? autoLayoutHierarchical(structures, edges, fkColMap, compactMode)
        : autoLayoutGrid(structures, fkColMap, compactMode);
    setPositions(next);
    savePositions(connection.id, next);
    setPan({ x: 24, y: 24 });
  };

  const alignSelected = (mode: "left" | "top") => {
    if (selectedKeys.size < 2) return;
    const keys = Array.from(selectedKeys);
    setPositions((prev) => {
      const next = { ...prev };
      if (mode === "left") {
        const minX = Math.min(...keys.map((k) => prev[k]?.x ?? 40));
        for (const k of keys) {
          if (next[k]) next[k] = { ...next[k], x: snapCoord(minX, snapToGrid) };
        }
      } else {
        const minY = Math.min(...keys.map((k) => prev[k]?.y ?? 40));
        for (const k of keys) {
          if (next[k]) next[k] = { ...next[k], y: snapCoord(minY, snapToGrid) };
        }
      }
      savePositions(connection.id, next);
      return next;
    });
  };

  const focusTable = (key: string) => {
    const pos = positionsRef.current[key];
    const vp = viewportRef.current;
    if (!pos || !vp) return;
    setSelectedKeys(new Set([key]));
    setSelectedEdgeId(null);
    setPan({
      x: Math.round(vp.clientWidth / 2 - (pos.x + CARD_W / 2) * zoom),
      y: Math.round(vp.clientHeight / 2 - (pos.y + 80) * zoom),
    });
  };

  // Unified Pointer Handling with Pointer Capture (zero stuck/broken drags!)
  const handleViewportPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest("[data-er-floating]")) return;

    // Middle-click or Space+click ALWAYS pans canvas
    if (e.button === 1 || spaceDownRef.current) {
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      dragRef.current = {
        kind: "pan",
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        origX: pan.x,
        origY: pan.y,
      };
      setIsDragging(true);
      return;
    }

    if (e.button !== 0) return;

    // Click inside a card -> handled by card pointerDown (unless interactive button)
    const cardEl = target.closest("[data-er-card]") as HTMLElement | null;
    if (cardEl) {
      if (target.closest("button")) return;
      const key = cardEl.dataset.erCard;
      if (!key) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);

      let nextSel: Set<string>;
      if (e.ctrlKey || e.metaKey || e.shiftKey) {
        nextSel = new Set(selectedKeysRef.current);
        if (nextSel.has(key)) nextSel.delete(key);
        else nextSel.add(key);
      } else if (selectedKeysRef.current.has(key)) {
        nextSel = new Set(selectedKeysRef.current);
      } else {
        nextSel = new Set([key]);
      }
      setSelectedKeys(nextSel);
      setSelectedEdgeId(null);

      const dragSet = nextSel.has(key) ? nextSel : new Set([key]);
      const origPositions: Record<string, NodePos> = {};
      for (const k of dragSet) {
        const p = positionsRef.current[k] ?? { x: 40, y: 40 };
        origPositions[k] = { x: p.x, y: p.y };
      }

      dragRef.current = {
        kind: "node",
        pointerId: e.pointerId,
        primaryKey: key,
        startX: e.clientX,
        startY: e.clientY,
        origPositions,
        moved: false,
      };
      setIsDragging(true);
      return;
    }

    // Click on edge hit path -> select edge
    if (target.closest("[data-er-edge]")) {
      return;
    }

    // Shift+drag empty canvas -> marquee selection
    const rect = e.currentTarget.getBoundingClientRect();
    if (e.shiftKey) {
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      const wx = (e.clientX - rect.left - pan.x) / zoom;
      const wy = (e.clientY - rect.top - pan.y) / zoom;
      dragRef.current = {
        kind: "marquee",
        pointerId: e.pointerId,
        startWorldX: wx,
        startWorldY: wy,
        curWorldX: wx,
        curWorldY: wy,
      };
      setMarqueeRect({ x: wx, y: wy, w: 0, h: 0 });
      setIsDragging(true);
      return;
    }

    // Left-drag anywhere on empty canvas -> smooth pan!
    e.currentTarget.setPointerCapture(e.pointerId);
    setSelectedKeys(new Set());
    setSelectedEdgeId(null);
    dragRef.current = {
      kind: "pan",
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origX: pan.x,
      origY: pan.y,
    };
    setIsDragging(true);
  };

  const handleViewportPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;

    if (d.kind === "pan") {
      setPan({
        x: Math.round(d.origX + (e.clientX - d.startX)),
        y: Math.round(d.origY + (e.clientY - d.startY)),
      });
      return;
    }

    if (d.kind === "node") {
      const dx = e.clientX - d.startX;
      const dy = e.clientY - d.startY;
      if (!d.moved && Math.hypot(dx, dy) < 3) return;
      d.moved = true;
      const worldDx = dx / zoom;
      const worldDy = dy / zoom;
      setPositions((prev) => {
        const next = { ...prev };
        for (const [k, orig] of Object.entries(d.origPositions)) {
          next[k] = {
            x: Math.max(10, snapCoord(orig.x + worldDx, snapToGrid)),
            y: Math.max(10, snapCoord(orig.y + worldDy, snapToGrid)),
          };
        }
        return next;
      });
      return;
    }

    if (d.kind === "marquee") {
      const rect = e.currentTarget.getBoundingClientRect();
      const wx = (e.clientX - rect.left - pan.x) / zoom;
      const wy = (e.clientY - rect.top - pan.y) / zoom;
      d.curWorldX = wx;
      d.curWorldY = wy;
      setMarqueeRect({
        x: Math.min(d.startWorldX, wx),
        y: Math.min(d.startWorldY, wy),
        w: Math.abs(wx - d.startWorldX),
        h: Math.abs(wy - d.startWorldY),
      });
    }
  };

  const handleViewportPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    try {
      e.currentTarget.releasePointerCapture(d.pointerId);
    } catch {
      // ignore if already released
    }
    if (d.kind === "node" && d.moved) {
      savePositions(connection.id, positionsRef.current);
    } else if (d.kind === "marquee") {
      const x1 = Math.min(d.startWorldX, d.curWorldX);
      const x2 = Math.max(d.startWorldX, d.curWorldX);
      const y1 = Math.min(d.startWorldY, d.curWorldY);
      const y2 = Math.max(d.startWorldY, d.curWorldY);
      const hits = new Set<string>();
      for (const st of structures) {
        const k = nodeKeyOf(st);
        const p = positionsRef.current[k] ?? { x: 40, y: 40 };
        const h = calcCardHeight(st, fkColMap.get(k) ?? new Set(), compactMode, Boolean(expandedCards[k]));
        if (p.x + CARD_W >= x1 && p.x <= x2 && p.y + h >= y1 && p.y <= y2) {
          hits.add(k);
        }
      }
      setSelectedKeys(hits);
      setMarqueeRect(null);
    }
    dragRef.current = null;
    setIsDragging(false);
  };

  const panFromMinimap = (e: React.PointerEvent<SVGSVGElement>) => {
    const svg = minimapRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    const scale = Math.min(MINIMAP_W / canvasBounds.w, MINIMAP_H / canvasBounds.h);
    const wx = (e.clientX - rect.left) / scale;
    const wy = (e.clientY - rect.top) / scale;
    setPan({
      x: Math.round(vpSize.w / 2 - wx * zoom),
      y: Math.round(vpSize.h / 2 - wy * zoom),
    });
  };

  const generateJoinSql = (targetKey: string) => {
    const rels = edges.filter((e) => e.sourceKey === targetKey || e.targetKey === targetKey);
    const st = structByKey.get(targetKey);
    if (!st) return;
    const fqMain = formatQualifiedTable(connection.engine, st.schema, st.table);
    if (rels.length === 0) {
      onOpenQueryWithSql(
        `SELECT *\nFROM ${fqMain}\nLIMIT 100;`,
        tr(`查询 ${st.table}`, `Query ${st.table}`),
        st.database ?? selectedDatabase ?? undefined
      );
      return;
    }
    const joins = rels.map((r) => {
      const otherKey = r.sourceKey === targetKey ? r.targetKey : r.sourceKey;
      const otherSt = structByKey.get(otherKey);
      const fqOther = formatQualifiedTable(connection.engine, otherSt?.schema, otherSt?.table ?? r.targetTable);
      return `LEFT JOIN ${fqOther}\n  ON ${quoteSqlIdent(connection.engine, r.sourceTable)}.${quoteSqlIdent(connection.engine, r.sourceColumn)} = ${quoteSqlIdent(connection.engine, r.targetTable)}.${quoteSqlIdent(connection.engine, r.targetColumn)}`;
    });
    onOpenQueryWithSql(
      `SELECT *\nFROM ${fqMain}\n${joins.join("\n")}\nLIMIT 100;`,
      `JOIN ${st.table}`,
      st.database ?? selectedDatabase ?? undefined
    );
  };

  const buildSvgDocument = useCallback(() => {
    const cs = getComputedStyle(document.documentElement);
    const bgCanvas = cs.getPropertyValue("--bg-canvas").trim() || "#111215";
    const bgCard = cs.getPropertyValue("--bg-elevated").trim() || "#17191e";
    const bgHead = cs.getPropertyValue("--bg-panel").trim() || "#13151a";
    const border = cs.getPropertyValue("--border-default").trim() || "#2c313b";
    const fgPrimary = cs.getPropertyValue("--text-primary").trim() || "#f1f2f4";
    const fgSecondary = cs.getPropertyValue("--text-secondary").trim() || "#a8aeb8";
    const fgMuted = cs.getPropertyValue("--text-muted").trim() || "#727885";
    const accent = cs.getPropertyValue("--accent-primary").trim() || "#e56b24";
    const cyan = cs.getPropertyValue("--accent-cyan").trim() || "#58a6ff";

    const lines = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${canvasBounds.w}" height="${canvasBounds.h}" viewBox="0 0 ${canvasBounds.w} ${canvasBounds.h}">`,
      `<rect width="100%" height="100%" fill="${bgCanvas}"/>`,
    ];
    for (const e of edges) {
      const srcSt = structByKey.get(e.sourceKey);
      const dstSt = structByKey.get(e.targetKey);
      const srcPos = positionsRef.current[e.sourceKey];
      const dstPos = positionsRef.current[e.targetKey];
      if (!srcSt || !dstSt || !srcPos || !dstPos) continue;
      const g = computeEdgeGeometry(e, srcSt, dstSt, srcPos, dstPos, fkColMap, compactMode, expandedCards);
      const stroke = e.inferred ? cyan : accent;
      lines.push(
        `<path d="${g.path}" fill="none" stroke="${stroke}" stroke-width="1.6"${e.inferred ? ' stroke-dasharray="5 4"' : ""}/>`
      );
      lines.push(`<path d="${g.crowPath}" fill="none" stroke="${stroke}" stroke-width="1.5"/>`);
      lines.push(`<path d="${g.onePath}" fill="none" stroke="${stroke}" stroke-width="1.5"/>`);
    }
    for (const st of structures) {
      const k = nodeKeyOf(st);
      const p = positionsRef.current[k] ?? { x: 40, y: 40 };
      const fks = fkColMap.get(k) ?? new Set();
      const vis = getVisibleColumns(st, fks, compactMode, Boolean(expandedCards[k])).list;
      const h = calcCardHeight(st, fks, compactMode, Boolean(expandedCards[k]));
      lines.push(`<rect x="${p.x}" y="${p.y}" width="${CARD_W}" height="${h}" rx="8" fill="${bgCard}" stroke="${border}"/>`);
      lines.push(`<rect x="${p.x}" y="${p.y}" width="${CARD_W}" height="${HEADER_H}" rx="8" fill="${bgHead}"/>`);
      lines.push(`<text x="${p.x + 12}" y="${p.y + 22}" fill="${fgPrimary}" font-family="monospace" font-size="12" font-weight="600">${escapeXml(st.table)}</text>`);
      vis.forEach((c, idx) => {
        const mark = c.isPrimaryKey ? "PK " : fks.has(c.name) ? "FK " : "";
        const ty = showTypes ? `  ${c.dataType}` : "";
        lines.push(
          `<text x="${p.x + 12}" y="${p.y + HEADER_H + 15 + idx * ROW_H}" fill="${c.isPrimaryKey ? fgPrimary : fgSecondary}" font-family="monospace" font-size="10.5">${escapeXml(mark + c.name)}</text>`
        );
        if (ty) {
          lines.push(
            `<text x="${p.x + CARD_W - 10}" y="${p.y + HEADER_H + 15 + idx * ROW_H}" text-anchor="end" fill="${fgMuted}" font-family="monospace" font-size="10">${escapeXml(c.dataType)}</text>`
          );
        }
      });
    }
    lines.push("</svg>");
    return lines.join("\n");
  }, [canvasBounds.h, canvasBounds.w, compactMode, edges, expandedCards, fkColMap, showTypes, structByKey, structures]);

  const exportSvg = () => {
    downloadTextFile(`${selectedDatabase || connection.name}-er.svg`, buildSvgDocument(), "image/svg+xml;charset=utf-8");
    setShowExportMenu(false);
    onNotify("success", tr("已下载 ER 关系图 SVG", "ER diagram SVG downloaded"));
  };

  const exportPng = () => {
    const svgText = buildSvgDocument();
    const img = new Image();
    const svgBlob = new Blob([svgText], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(svgBlob);
    img.onload = () => {
      const scale = 2;
      const canvas = document.createElement("canvas");
      canvas.width = canvasBounds.w * scale;
      canvas.height = canvasBounds.h * scale;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.scale(scale, scale);
        ctx.drawImage(img, 0, 0);
        canvas.toBlob((blob) => {
          if (blob) {
            const pngUrl = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = pngUrl;
            a.download = `${selectedDatabase || connection.name}-er.png`;
            a.click();
            window.setTimeout(() => URL.revokeObjectURL(pngUrl), 1000);
            onNotify("success", tr("已导出 2x 高清 PNG", "Exported 2x PNG"));
          }
          URL.revokeObjectURL(url);
        }, "image/png");
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      onNotify("error", tr("PNG 导出失败，请改用 SVG 导出", "PNG export failed, please export as SVG"));
    };
    img.src = url;
    setShowExportMenu(false);
  };

  const handleCreateForeignKey = async () => {
    const src = structByKey.get(fkDraft.sourceKey);
    const dst = structByKey.get(fkDraft.targetKey);
    if (!src || !dst || !fkDraft.sourceCol || !fkDraft.targetCol) {
      onNotify("warn", tr("请选择完整的源表字段与目标表字段", "Select both source and target tables and columns"));
      return;
    }
    const sql = buildAddForeignKeySql(connection.engine, src.schema, src.table, {
      name: fkDraft.name.trim() || `fk_${src.table}_${fkDraft.sourceCol}`,
      columns: [fkDraft.sourceCol],
      referencedTable: dst.table,
      referencedColumns: [fkDraft.targetCol],
      onDelete: fkDraft.onDelete,
      onUpdate: fkDraft.onUpdate,
    });
    setFkBusy(true);
    try {
      await riffwaveApi.dbExecuteQuery(connection.id, sql, {
        database: src.database ?? connection.database ?? null,
        maxRows: 1,
      });
      onNotify("success", tr("外键约束已创建", "Foreign key created"), `${src.table}.${fkDraft.sourceCol} → ${dst.table}.${fkDraft.targetCol}`);
      setShowCreateFk(false);
      void loadAll();
    } catch (err) {
      onNotify("error", tr("创建外键失败", "Failed to create foreign key"), err instanceof Error ? err.message : String(err));
    } finally {
      setFkBusy(false);
    }
  };

  const handleDropEdgeFk = async (edge: ErEdge) => {
    if (edge.inferred || connection.readOnly) return;
    const sql = buildDropForeignKeySql(connection.engine, edge.sourceSchema, edge.sourceTable, edge.name);
    try {
      await riffwaveApi.dbExecuteQuery(connection.id, sql, {
        database: structByKey.get(edge.sourceKey)?.database ?? connection.database ?? null,
        maxRows: 1,
      });
      onNotify("success", tr(`已删除外键 ${edge.name}`, `Foreign key ${edge.name} dropped`));
      setSelectedEdgeId(null);
      void loadAll();
    } catch (err) {
      onNotify("error", tr("删除外键失败", "Failed to drop foreign key"), err instanceof Error ? err.message : String(err));
    }
  };

  const singleSelectedKey = selectedKeys.size === 1 ? Array.from(selectedKeys)[0] : null;
  const selectedStruct = singleSelectedKey ? structByKey.get(singleSelectedKey) ?? null : null;
  const selectedEdge = selectedEdgeId ? edges.find((e) => e.id === selectedEdgeId) ?? null : null;
  const [confirmDropEdgeId, setConfirmDropEdgeId] = useState<string | null>(null);

  const miniScale = Math.min(MINIMAP_W / canvasBounds.w, MINIMAP_H / canvasBounds.h);
  const miniVpX = (-pan.x / zoom) * miniScale;
  const miniVpY = (-pan.y / zoom) * miniScale;
  const miniVpW = (vpSize.w / zoom) * miniScale;
  const miniVpH = (vpSize.h / zoom) * miniScale;

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* Navicat Modeler Toolbar */}
      <div
        className="px-3 py-1.5 border-b flex items-center justify-between gap-2 flex-wrap shrink-0"
        style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-1.5 flex-wrap">
          <button type="button" disabled={loading} onClick={() => void loadAll()} className="rw-btn py-1 px-2 text-caption">
            {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
            {loading ? `${progress.done}/${progress.total}` : tr("刷新", "Refresh")}
          </button>

          {!connection.readOnly && structures.length >= 2 && (
            <button
              type="button"
              onClick={() => {
                const first = structures[0];
                const second = structures[1];
                setFkDraft({
                  name: "",
                  sourceKey: nodeKeyOf(first),
                  sourceCol: first.columns[0]?.name ?? "",
                  targetKey: nodeKeyOf(second),
                  targetCol: second.columns.find((c) => c.isPrimaryKey)?.name ?? second.columns[0]?.name ?? "",
                  onDelete: "NO ACTION",
                  onUpdate: "NO ACTION",
                });
                setShowCreateFk(true);
              }}
              className="rw-btn py-1 px-2 text-caption"
            >
              <Link2 className="w-3 h-3 text-[var(--accent-primary)]" />
              {tr("新建外键", "New FK")}
            </button>
          )}

          <button type="button" onClick={() => handleLayout("hierarchical")} className="rw-btn py-1 px-2 text-caption" title={tr("按主外键依赖分层排版", "Hierarchical layout by FK dependencies")}>
            <LayoutGrid className="w-3 h-3" />
            {tr("层级排版", "Hierarchy")}
          </button>

          <button type="button" onClick={() => handleLayout("grid")} className="rw-btn py-1 px-2 text-caption" title={tr("紧凑网格排版", "Compact grid layout")}>
            {tr("网格", "Grid")}
          </button>

          {selectedKeys.size >= 2 && (
            <>
              <button type="button" onClick={() => alignSelected("left")} className="rw-btn p-1" title={tr("左对齐选中表", "Align left")}>
                <AlignHorizontalJustifyStart className="w-3.5 h-3.5" />
              </button>
              <button type="button" onClick={() => alignSelected("top")} className="rw-btn p-1" title={tr("顶对齐选中表", "Align top")}>
                <AlignVerticalJustifyStart className="w-3.5 h-3.5" />
              </button>
            </>
          )}

          <button type="button" onClick={fitView} className="rw-btn py-1 px-2 text-caption" title={tr("适配全图", "Fit to View")}>
            <Maximize2 className="w-3 h-3" />
            {tr("适配", "Fit")}
          </button>

          <div className="inline-flex items-center gap-0.5 text-micro font-mono-code tabular-nums">
            <button type="button" onClick={() => setZoom((z) => Math.max(0.28, Number((z - 0.1).toFixed(2))))} className="rw-btn p-1" aria-label={tr("缩小", "Zoom out")}>
              <Minus className="w-3 h-3" />
            </button>
            <span className="w-10 text-center">{Math.round(zoom * 100)}%</span>
            <button type="button" onClick={() => setZoom((z) => Math.min(1.8, Number((z + 0.1).toFixed(2))))} className="rw-btn p-1" aria-label={tr("放大", "Zoom in")}>
              <Plus className="w-3 h-3" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => setCompactMode((v) => !v)}
            className="rw-btn py-1 px-2 text-caption"
            style={compactMode ? { backgroundColor: "var(--bg-selected)", borderColor: "var(--border-default)", color: "var(--accent-primary)" } : undefined}
            title={tr("切换紧凑模式（仅显示主键和外键）", "Toggle compact mode (PK/FK only)")}
          >
            {compactMode ? tr("仅键", "Keys") : tr("全列", "All")}
          </button>

          <button
            type="button"
            onClick={() => setInferFk((v) => !v)}
            className="rw-btn py-1 px-2 text-caption"
            style={inferFk ? { backgroundColor: "var(--accent-cyan-soft)", borderColor: "var(--accent-cyan)", color: "var(--accent-cyan)" } : undefined}
            title={tr("基于 *_id 命名自动推断虚线隐式外键", "Infer dashed implicit FKs from *_id columns")}
          >
            {tr("隐式 FK", "Inferred FK")}
          </button>

          <button
            type="button"
            onClick={() => setSnapToGrid((v) => !v)}
            className="rw-btn p-1"
            style={snapToGrid ? { color: "var(--accent-primary)" } : { color: "var(--text-muted)" }}
            title={snapToGrid ? tr("已开启吸附网格 (20px)", "Snap to grid on (20px)") : tr("已关闭吸附网格", "Snap to grid off")}
          >
            <Magnet className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={() => setShowGrid((v) => !v)}
            className="rw-btn p-1"
            style={showGrid ? { color: "var(--text-primary)" } : { color: "var(--text-muted)" }}
            title={tr("显示/隐藏背景网格点", "Show/hide grid dots")}
          >
            <Grid className="w-3.5 h-3.5" />
          </button>

          {databaseNames.length > 1 && (
            <select
              value={selectedDatabase}
              onChange={(e) => {
                setSelectedDatabase(e.target.value);
                setSchemaFilter("");
                setSelectedTableKeysFilter(null);
                setPickerSearch("");
                setSelectedKeys(new Set());
                setSelectedEdgeId(null);
              }}
              className="rw-input py-1 px-1.5 text-caption font-mono-code"
              aria-label={tr("选择数据库", "Select database")}
              title={tr("选择要绘制 ER 模型的数据库", "Select database for ER diagram")}
            >
              {databaseNames.map((db) => (
                <option key={db} value={db}>{db}</option>
              ))}
            </select>
          )}

          {schemaNames.length > 1 && (
            <select
              value={schemaFilter}
              onChange={(e) => {
                setSchemaFilter(e.target.value);
                setSelectedTableKeysFilter(null);
              }}
              className="rw-input py-1 px-1.5 text-caption font-mono-code"
              aria-label={tr("按 Schema 筛选", "Filter by schema")}
            >
              <option value="">{tr("全部 Schema", "All Schemas")}</option>
              {schemaNames.map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
          )}
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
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
                  if (hit) focusTable(nodeKeyOf(hit));
                }
              }}
              placeholder={tr("定位表...", "Find table...")}
              className="rw-input py-1 pl-6 pr-2 text-caption w-[108px]"
            />
          </div>

          <div className="relative">
            <button type="button" onClick={() => setShowTablePicker((v) => !v)} className="rw-btn py-1 px-2 text-caption">
              <ListFilter className="w-3 h-3" />
              {tr(`${structures.length}/${scopeTableObjects.length} 表`, `${structures.length}/${scopeTableObjects.length} tables`)}
            </button>
            {showTablePicker && (
              <div
                className="absolute right-0 top-8 w-[276px] max-h-[340px] flex flex-col rounded-[var(--radius-md)] border p-2 z-40 space-y-1.5"
                style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)", boxShadow: "var(--shadow-popover)" }}
              >
                <div className="flex items-center justify-between gap-1 pb-1 border-b text-micro shrink-0" style={{ borderColor: "var(--border-subtle)" }}>
                  <span className="font-mono-code font-semibold text-[var(--text-primary)] truncate">
                    {selectedDatabase || connection.name}
                  </span>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => setShowTypes((v) => !v)}
                      className="text-[var(--text-secondary)] cursor-pointer"
                    >
                      {tr(`类型:${showTypes ? "显" : "隐"}`, `Types:${showTypes ? "On" : "Off"}`)}
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowNullability((v) => !v)}
                      className="text-[var(--text-secondary)] cursor-pointer"
                    >
                      {tr(`可空:${showNullability ? "显" : "隐"}`, `Null:${showNullability ? "On" : "Off"}`)}
                    </button>
                    <button type="button" onClick={() => setShowTablePicker(false)} className="text-[var(--text-muted)] cursor-pointer">
                      {tr("关", "Close")}
                    </button>
                  </div>
                </div>
                <div className="flex items-center justify-between gap-1 text-micro shrink-0">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setSelectedTableKeysFilter(new Set(scopeTableObjects.map(tableObjKey)))}
                      className="text-[var(--accent-primary)] cursor-pointer"
                    >
                      {tr("全选本库", "Select All")}
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedTableKeysFilter(null)}
                      className="text-[var(--text-secondary)] cursor-pointer"
                    >
                      {tr(`前 ${MAX_INITIAL_TABLES}`, `Top ${MAX_INITIAL_TABLES}`)}
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedTableKeysFilter(new Set())}
                      className="text-[var(--text-muted)] cursor-pointer"
                    >
                      {tr("清空", "Clear")}
                    </button>
                  </div>
                </div>
                <div className="relative shrink-0">
                  <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={pickerSearch}
                    onChange={(e) => setPickerSearch(e.target.value)}
                    placeholder={tr("筛选本库表名...", "Filter tables in database...")}
                    className="rw-input w-full py-1 pl-6 pr-2 text-caption"
                  />
                </div>
                <div className="flex-1 min-h-0 overflow-y-auto rw-scroll space-y-0.5">
                  {pickerFilteredTables.length === 0 ? (
                    <div className="py-3 text-center text-micro text-[var(--text-muted)]">
                      {tr("无匹配数据表", "No matching tables")}
                    </div>
                  ) : (
                    pickerFilteredTables.map((t) => {
                      const key = tableObjKey(t);
                      const checked = selectedTableKeysFilter ? selectedTableKeysFilter.has(key) : structByKey.has(key);
                      const showSchemaPrefix = schemaNames.length > 1 && t.schema;
                      return (
                        <label key={key} title={t.comment ? `${t.name} — ${t.comment}` : t.name} className="flex items-center gap-2 px-1.5 py-0.5 rounded hover:bg-[var(--bg-hover)] text-caption font-mono-code cursor-pointer">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => {
                              setSelectedTableKeysFilter((prev) => {
                                const base = prev ? new Set(prev) : new Set(structures.map(nodeKeyOf));
                                if (e.target.checked) base.add(key);
                                else base.delete(key);
                                return base;
                              });
                            }}
                          />
                          <span className="truncate">{showSchemaPrefix ? `${t.schema}.${t.name}` : t.name}</span>
                        </label>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </div>

          <div className="relative">
            <button type="button" disabled={structures.length === 0} onClick={() => setShowExportMenu((v) => !v)} className="rw-btn py-1 px-2 text-caption">
              <Download className="w-3 h-3" />
              {tr("导出", "Export")}
            </button>
            {showExportMenu && (
              <div
                className="absolute right-0 top-8 w-[164px] rounded-[var(--radius-md)] border p-1 z-40 space-y-0.5 text-caption"
                style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)", boxShadow: "var(--shadow-popover)" }}
              >
                <button type="button" onClick={exportPng} className="w-full text-left px-2.5 py-1.5 rounded hover:bg-[var(--bg-hover)] cursor-pointer">
                  {tr("导出 PNG (2x 高清)", "Export PNG (2x)")}
                </button>
                <button type="button" onClick={exportSvg} className="w-full text-left px-2.5 py-1.5 rounded hover:bg-[var(--bg-hover)] cursor-pointer">
                  {tr("导出 SVG 矢量图", "Export SVG")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(buildMermaid(structures, edges));
                    setShowExportMenu(false);
                    onNotify("success", tr("已复制 Mermaid erDiagram", "Mermaid erDiagram copied"));
                  }}
                  className="w-full text-left px-2.5 py-1.5 rounded hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  {tr("复制 Mermaid", "Copy Mermaid")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(buildDbml(structures, edges));
                    setShowExportMenu(false);
                    onNotify("success", tr("已复制 DBML", "DBML copied"));
                  }}
                  className="w-full text-left px-2.5 py-1.5 rounded hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  {tr("复制 DBML", "Copy DBML")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const allDdl = structures.map((s) => s.ddl).filter(Boolean).join("\n\n");
                    if (!allDdl) {
                      onNotify("info", tr("当前表暂未返回 DDL 文本", "No DDL returned for current tables"));
                    } else {
                      void navigator.clipboard.writeText(allDdl);
                      setCopiedDdl(true);
                      window.setTimeout(() => setCopiedDdl(false), 1400);
                      onNotify("success", tr(`已复制 ${structures.length} 张表 DDL`, `Copied DDL for ${structures.length} tables`));
                    }
                    setShowExportMenu(false);
                  }}
                  className="w-full text-left px-2.5 py-1.5 rounded hover:bg-[var(--bg-hover)] flex items-center gap-1.5 cursor-pointer"
                >
                  {copiedDdl ? <Check className="w-3 h-3 text-[var(--status-ok)]" /> : <Copy className="w-3 h-3" />}
                  {tr("复制全部 DDL", "Copy All DDL")}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Create Foreign Key Inline Panel */}
      {showCreateFk && (
        <div
          className="px-3.5 py-2.5 border-b flex items-end gap-2 flex-wrap shrink-0 text-caption"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--accent-primary)" }}
        >
          <label className="space-y-0.5">
            <span className="text-micro text-[var(--text-muted)] block">{tr("外键约束名", "FK Name")}</span>
            <input
              type="text"
              value={fkDraft.name}
              onChange={(e) => setFkDraft((d) => ({ ...d, name: e.target.value }))}
              placeholder={tr("可选自动生成", "Auto if blank")}
              className="rw-input py-1 px-2 text-caption font-mono-code w-[140px]"
            />
          </label>
          <label className="space-y-0.5">
            <span className="text-micro text-[var(--text-muted)] block">{tr("源表 (子表)", "Source Table")}</span>
            <select
              value={fkDraft.sourceKey}
              onChange={(e) => {
                const k = e.target.value;
                const st = structByKey.get(k);
                setFkDraft((d) => ({ ...d, sourceKey: k, sourceCol: st?.columns[0]?.name ?? "" }));
              }}
              className="rw-input py-1 px-2 text-caption font-mono-code"
            >
              {structures.map((s) => (
                <option key={nodeKeyOf(s)} value={nodeKeyOf(s)}>{s.table}</option>
              ))}
            </select>
          </label>
          <label className="space-y-0.5">
            <span className="text-micro text-[var(--text-muted)] block">{tr("源字段", "Source Column")}</span>
            <select
              value={fkDraft.sourceCol}
              onChange={(e) => setFkDraft((d) => ({ ...d, sourceCol: e.target.value }))}
              className="rw-input py-1 px-2 text-caption font-mono-code"
            >
              {(structByKey.get(fkDraft.sourceKey)?.columns ?? []).map((c) => (
                <option key={c.name} value={c.name}>{c.name}</option>
              ))}
            </select>
          </label>
          <span className="pb-1.5 font-mono-code text-[var(--accent-primary)]">→</span>
          <label className="space-y-0.5">
            <span className="text-micro text-[var(--text-muted)] block">{tr("目标表 (父表)", "Target Table")}</span>
            <select
              value={fkDraft.targetKey}
              onChange={(e) => {
                const k = e.target.value;
                const st = structByKey.get(k);
                setFkDraft((d) => ({
                  ...d,
                  targetKey: k,
                  targetCol: st?.columns.find((c) => c.isPrimaryKey)?.name ?? st?.columns[0]?.name ?? "",
                }));
              }}
              className="rw-input py-1 px-2 text-caption font-mono-code"
            >
              {structures.map((s) => (
                <option key={nodeKeyOf(s)} value={nodeKeyOf(s)}>{s.table}</option>
              ))}
            </select>
          </label>
          <label className="space-y-0.5">
            <span className="text-micro text-[var(--text-muted)] block">{tr("引用字段", "Target Column")}</span>
            <select
              value={fkDraft.targetCol}
              onChange={(e) => setFkDraft((d) => ({ ...d, targetCol: e.target.value }))}
              className="rw-input py-1 px-2 text-caption font-mono-code"
            >
              {(structByKey.get(fkDraft.targetKey)?.columns ?? []).map((c) => (
                <option key={c.name} value={c.name}>{c.name}</option>
              ))}
            </select>
          </label>
          <label className="space-y-0.5">
            <span className="text-micro text-[var(--text-muted)] block">ON DELETE</span>
            <select
              value={fkDraft.onDelete}
              onChange={(e) => setFkDraft((d) => ({ ...d, onDelete: e.target.value }))}
              className="rw-input py-1 px-1.5 text-caption font-mono-code"
            >
              <option value="NO ACTION">NO ACTION</option>
              <option value="CASCADE">CASCADE</option>
              <option value="SET NULL">SET NULL</option>
              <option value="RESTRICT">RESTRICT</option>
            </select>
          </label>
          <button
            type="button"
            disabled={fkBusy}
            onClick={() => void handleCreateForeignKey()}
            className="rw-btn rw-btn-primary py-1 px-3 text-caption"
          >
            {fkBusy && <Loader2 className="w-3 h-3 animate-spin" />}
            {tr("创建外键", "Create FK")}
          </button>
          <button type="button" onClick={() => setShowCreateFk(false)} className="rw-btn rw-btn-ghost p-1" aria-label={tr("关闭", "Close")}>
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Interactive Pan/Zoom/Drag/Marquee Canvas */}
      <div
        ref={viewportRef}
        className="flex-1 min-h-0 overflow-hidden relative select-none"
        style={{
          backgroundColor: "var(--bg-canvas)",
          backgroundImage: showGrid
            ? "radial-gradient(var(--border-default) 1px, transparent 1px)"
            : undefined,
          backgroundSize: `${Math.max(10, GRID_STEP * zoom)}px ${Math.max(10, GRID_STEP * zoom)}px`,
          backgroundPosition: `${pan.x}px ${pan.y}px`,
          cursor: isDragging ? "grabbing" : "grab",
          touchAction: "none",
        }}
        onPointerDown={handleViewportPointerDown}
        onPointerMove={handleViewportPointerMove}
        onPointerUp={handleViewportPointerUp}
        onPointerCancel={handleViewportPointerUp}
        onDoubleClick={(e) => {
          const target = e.target as HTMLElement;
          if (!target.closest("[data-er-card]") && !target.closest("[data-er-floating]")) {
            fitView();
          }
        }}
        onWheel={(e) => {
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            const vp = viewportRef.current;
            const delta = e.deltaY > 0 ? -0.08 : 0.08;
            const nextZoom = Math.min(1.8, Math.max(0.28, Number((zoom + delta).toFixed(2))));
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
            setPan((p) => ({ x: Math.round(p.x - e.deltaX), y: Math.round(p.y - e.deltaY) }));
          }
        }}
      >
        {structures.length === 0 && !loading ? (
          <div className="h-full flex flex-col items-center justify-center gap-2 text-footnote text-[var(--text-muted)]">
            <Table2 className="w-6 h-6" />
            <span>{tr("当前连接暂无可绘制的数据表", "No tables to render for this connection")}</span>
          </div>
        ) : (
          <div
            style={{
              width: `${canvasBounds.w}px`,
              height: `${canvasBounds.h}px`,
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transformOrigin: "0 0",
              position: "relative",
              pointerEvents: "none",
            }}
          >
            {/* Relationship Edge Layer (Crow's Foot Notation + Clickable Hit Paths) */}
            <svg
              width={canvasBounds.w}
              height={canvasBounds.h}
              className="absolute inset-0 overflow-visible"
              style={{ pointerEvents: "none" }}
            >
              {edges.map((e) => {
                const srcSt = structByKey.get(e.sourceKey);
                const dstSt = structByKey.get(e.targetKey);
                const srcPos = positions[e.sourceKey];
                const dstPos = positions[e.targetKey];
                if (!srcSt || !dstSt || !srcPos || !dstPos) return null;
                const g = computeEdgeGeometry(e, srcSt, dstSt, srcPos, dstPos, fkColMap, compactMode, expandedCards);
                const isSelected = selectedEdgeId === e.id;
                const isHighlighted =
                  isSelected ||
                  selectedKeys.size === 0 ||
                  selectedKeys.has(e.sourceKey) ||
                  selectedKeys.has(e.targetKey);
                const stroke = e.inferred ? "var(--accent-cyan)" : "var(--accent-primary)";

                return (
                  <g key={e.id} opacity={isHighlighted ? 0.96 : 0.16}>
                    {/* Invisible wide click hit area */}
                    <path
                      data-er-edge={e.id}
                      d={g.path}
                      fill="none"
                      stroke="transparent"
                      strokeWidth={14}
                      style={{ pointerEvents: "stroke", cursor: "pointer" }}
                      onPointerDown={(ev) => {
                        ev.stopPropagation();
                        setSelectedEdgeId(e.id);
                        setSelectedKeys(new Set([e.sourceKey, e.targetKey]));
                      }}
                    />
                    <path
                      d={g.path}
                      fill="none"
                      stroke={stroke}
                      strokeWidth={isSelected ? 2.8 : isHighlighted && selectedKeys.size > 0 ? 2.2 : 1.5}
                      strokeDasharray={e.inferred ? "5 4" : undefined}
                      style={{ pointerEvents: "none" }}
                    />
                    <path d={g.crowPath} fill="none" stroke={stroke} strokeWidth={1.6} style={{ pointerEvents: "none" }} />
                    <path d={g.onePath} fill="none" stroke={stroke} strokeWidth={1.6} style={{ pointerEvents: "none" }} />
                  </g>
                );
              })}

              {marqueeRect && (
                <rect
                  x={marqueeRect.x}
                  y={marqueeRect.y}
                  width={marqueeRect.w}
                  height={marqueeRect.h}
                  fill="var(--accent-primary-soft)"
                  stroke="var(--accent-primary)"
                  strokeWidth={1.2}
                  strokeDasharray="4 3"
                />
              )}
            </svg>

            {/* Draggable Table Cards */}
            {structures.map((st) => {
              const key = nodeKeyOf(st);
              const p = positions[key] ?? { x: 40, y: 40 };
              const fks = fkColMap.get(key) ?? new Set();
              const isCardExpanded = Boolean(expandedCards[key]);
              const { list: visCols, hiddenCount } = getVisibleColumns(st, fks, compactMode, isCardExpanded);
              const active = selectedKeys.has(key);
              const dimmed = connectedKeys !== null && !connectedKeys.has(key);

              return (
                <div
                  key={key}
                  data-er-card={key}
                  style={{
                    position: "absolute",
                    left: `${p.x}px`,
                    top: `${p.y}px`,
                    width: `${CARD_W}px`,
                    backgroundColor: "var(--bg-elevated)",
                    borderColor: active ? "var(--accent-primary)" : "var(--border-default)",
                    opacity: dimmed ? 0.34 : 1,
                    boxShadow: active ? "0 0 0 2px var(--accent-primary-soft), var(--shadow-card)" : "var(--shadow-card)",
                    pointerEvents: "auto",
                    cursor: isDragging ? "grabbing" : "move",
                  }}
                  className="rounded-[var(--radius-md)] border overflow-hidden transition-opacity"
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    onOpenTable(
                      {
                        database: st.database ?? connection.database ?? null,
                        schema: st.schema ?? null,
                        name: st.table,
                        objectType: "table",
                        rowEstimate: st.rowEstimate ?? null,
                      },
                      "data"
                    );
                  }}
                >
                  <div
                    className="h-[34px] px-2.5 border-b flex items-center justify-between gap-2"
                    style={{
                      backgroundColor: active ? "var(--accent-primary-soft)" : "var(--bg-panel)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    <span className="flex items-center gap-1.5 min-w-0 font-mono-code text-caption font-semibold text-[var(--text-primary)]">
                      <Table2 className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
                      <span className="truncate" title={st.schema ? `${st.schema}.${st.table}` : st.table}>
                        {st.table}
                      </span>
                    </span>
                    <span className="text-micro font-mono-code tabular-nums text-[var(--text-muted)] shrink-0">
                      {st.columns.length}
                    </span>
                  </div>

                  <div className="py-1">
                    {visCols.map((col) => {
                      const isFk = fks.has(col.name);
                      return (
                        <div
                          key={col.name}
                          title={col.comment ? `${col.name} (${col.dataType}) — ${col.comment}` : `${col.name} (${col.dataType})`}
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
                            {showNullability && !col.nullable && (
                              <span className="text-[var(--status-warn)] shrink-0">*</span>
                            )}
                          </span>
                          {showTypes && (
                            <span className="text-[var(--text-muted)] truncate max-w-[84px] shrink-0">
                              {col.dataType}
                            </span>
                          )}
                        </div>
                      );
                    })}
                    {(hiddenCount > 0 || (isCardExpanded && st.columns.length > COLLAPSED_MAX_COLS)) && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setExpandedCards((prev) => ({ ...prev, [key]: !prev[key] }));
                        }}
                        className="w-full h-[22px] px-2.5 flex items-center justify-center gap-1 text-micro font-mono-code text-[var(--accent-cyan)] hover:bg-[var(--bg-hover)] cursor-pointer"
                      >
                        {isCardExpanded ? (
                          <>
                            <ChevronUp className="w-3 h-3" /> {tr("收起字段", "Collapse")}
                          </>
                        ) : (
                          <>
                            <ChevronDown className="w-3 h-3" /> {tr(`展开 +${hiddenCount} 字段`, `+${hiddenCount} more`)}
                          </>
                        )}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Hint Pill Top-Left */}
        <div
          data-er-floating="1"
          className="absolute top-2.5 left-2.5 px-2 py-1 rounded-[var(--radius-sm)] border text-micro text-[var(--text-muted)] font-mono-code pointer-events-none"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)", opacity: 0.88 }}
        >
          {tr(
            "拖拽卡片移动 · 拖拽空白平移 · Shift+框选 · Ctrl+滚轮缩放 · 双击打开表",
            "Drag cards · Drag canvas to pan · Shift+drag to select · Ctrl+wheel to zoom · Double-click to open"
          )}
        </div>

        {/* Selected Relationship Edge Popover */}
        {selectedEdge && (
          <div
            data-er-floating="1"
            className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-[var(--radius-md)] border px-3 py-2 flex items-center gap-2.5 z-30 flex-wrap max-w-[92%]"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: selectedEdge.inferred ? "var(--accent-cyan)" : "var(--accent-primary)",
              boxShadow: "var(--shadow-popover)",
            }}
          >
            <div className="text-caption font-mono-code flex items-center gap-1.5">
              <Link2 className="w-3.5 h-3.5 shrink-0" style={{ color: selectedEdge.inferred ? "var(--accent-cyan)" : "var(--accent-primary)" }} />
              <span className="font-semibold text-[var(--text-primary)]">{selectedEdge.sourceTable}.{selectedEdge.sourceColumn}</span>
              <span className="text-[var(--text-muted)]">→</span>
              <span className="font-semibold text-[var(--text-primary)]">{selectedEdge.targetTable}.{selectedEdge.targetColumn}</span>
              <span className="rw-badge text-micro" style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-muted)" }}>
                {selectedEdge.inferred ? tr("隐式推断", "Inferred") : selectedEdge.name}
              </span>
              {selectedEdge.onDelete && (
                <span className="text-micro text-[var(--text-muted)]">ON DELETE {selectedEdge.onDelete}</span>
              )}
            </div>
            <button
              type="button"
              onClick={() => generateJoinSql(selectedEdge.sourceKey)}
              className="rw-btn rw-btn-primary py-1 px-2 text-caption"
            >
              <TerminalSquare className="w-3 h-3" />
              JOIN SQL
            </button>
            {!selectedEdge.inferred && !connection.readOnly && (
              confirmDropEdgeId === selectedEdge.id ? (
                <span className="inline-flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmDropEdgeId(null);
                      void handleDropEdgeFk(selectedEdge);
                    }}
                    className="rw-btn rw-btn-danger py-1 px-2 text-caption"
                  >
                    {tr("确认删除外键？", "Drop FK?")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDropEdgeId(null)}
                    className="rw-btn py-1 px-1.5 text-caption"
                  >
                    {tr("取消", "Cancel")}
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDropEdgeId(selectedEdge.id)}
                  className="rw-btn rw-btn-danger py-1 px-2 text-caption"
                >
                  <Trash2 className="w-3 h-3" />
                  {tr("删除外键", "Drop FK")}
                </button>
              )
            )}
            <button type="button" onClick={() => setSelectedEdgeId(null)} className="rw-btn rw-btn-ghost p-1">
              <X className="w-3 h-3" />
            </button>
          </div>
        )}

        {/* Selected Table Floating Action Strip */}
        {!selectedEdge && selectedStruct && singleSelectedKey && (
          <div
            data-er-floating="1"
            className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-[var(--radius-md)] border px-3 py-2 flex items-center gap-2 z-30"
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
              {tr("数据", "Data")}
            </button>
            {onOpenDesignTable ? (
              <button
                type="button"
                onClick={() =>
                  onOpenDesignTable({
                    database: selectedStruct.database ?? connection.database ?? null,
                    schema: selectedStruct.schema ?? null,
                    name: selectedStruct.table,
                    objectType: "table",
                    rowEstimate: selectedStruct.rowEstimate ?? null,
                  })
                }
                className="rw-btn py-1 px-2 text-caption"
              >
                <Wrench className="w-3 h-3" />
                {tr("设计表", "Design")}
              </button>
            ) : (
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
                {tr("结构", "Structure")}
              </button>
            )}
            <button
              type="button"
              onClick={() => generateJoinSql(singleSelectedKey)}
              className="rw-btn rw-btn-primary py-1 px-2.5 text-caption"
            >
              <TerminalSquare className="w-3 h-3" />
              {tr("生成 JOIN", "Generate JOIN")}
            </button>
          </div>
        )}

        {/* Interactive Minimap */}
        {structures.length > 0 && (
          <div
            data-er-floating="1"
            className="absolute right-3 bottom-3 rounded-[var(--radius-sm)] border overflow-hidden z-20"
            style={{
              backgroundColor: "var(--bg-panel)",
              borderColor: "var(--border-default)",
              boxShadow: "var(--shadow-card)",
              width: `${MINIMAP_W}px`,
              height: `${MINIMAP_H}px`,
              opacity: 0.92,
            }}
          >
            <svg
              ref={minimapRef}
              width={MINIMAP_W}
              height={MINIMAP_H}
              className="cursor-crosshair block"
              onPointerDown={(e) => {
                e.stopPropagation();
                e.currentTarget.setPointerCapture(e.pointerId);
                dragRef.current = { kind: "minimap", pointerId: e.pointerId };
                panFromMinimap(e);
              }}
              onPointerMove={(e) => {
                if (dragRef.current?.kind === "minimap") panFromMinimap(e);
              }}
              onPointerUp={(e) => {
                if (dragRef.current?.kind === "minimap") {
                  try { e.currentTarget.releasePointerCapture(e.pointerId); } catch {}
                  dragRef.current = null;
                }
              }}
            >
              {structures.map((st) => {
                const k = nodeKeyOf(st);
                const p = positions[k] ?? { x: 40, y: 40 };
                const h = calcCardHeight(st, fkColMap.get(k) ?? new Set(), compactMode, Boolean(expandedCards[k]));
                return (
                  <rect
                    key={`mm-${k}`}
                    x={p.x * miniScale}
                    y={p.y * miniScale}
                    width={Math.max(4, CARD_W * miniScale)}
                    height={Math.max(3, h * miniScale)}
                    rx={1}
                    fill={selectedKeys.has(k) ? "var(--accent-primary)" : "var(--text-muted)"}
                    opacity={selectedKeys.has(k) ? 0.9 : 0.45}
                  />
                );
              })}
              <rect
                x={miniVpX}
                y={miniVpY}
                width={Math.max(8, miniVpW)}
                height={Math.max(8, miniVpH)}
                fill="var(--accent-primary-soft)"
                stroke="var(--accent-primary)"
                strokeWidth={1}
              />
            </svg>
          </div>
        )}
      </div>
    </div>
  );
}
