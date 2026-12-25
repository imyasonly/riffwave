import type { FileTreeNode } from "@/types/riffwave";

export const EXPLORER_ROW_HEIGHT = 26;

export type ExplorerInlineCreate = {
  kind: "create-file" | "create-dir";
  parentDir: string;
} | null;

export type FlatExplorerRow =
  | {
      kind: "create";
      key: string;
      parentDir: string;
      createKind: "create-file" | "create-dir";
      depth: number;
    }
  | {
      kind: "node";
      key: string;
      node: FileTreeNode;
      normalizedPath: string;
      depth: number;
      isOpen: boolean;
    };

export interface VirtualWindow {
  start: number;
  end: number;
  paddingTop: number;
  paddingBottom: number;
  virtualized: boolean;
}

export function normalizeExplorerPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

/**
 * Flattens only the currently visible branches of the file tree into a linear
 * array suitable for O(viewport) virtual scrolling. Closed folders are skipped
 * in O(1), and nested inline-create rows are inserted directly beneath their parent.
 */
export function flattenExplorerTree(
  nodes: readonly FileTreeNode[],
  expandedDirs: Readonly<Record<string, boolean>>,
  filtering: boolean,
  inlineCreate: ExplorerInlineCreate = null
): FlatExplorerRow[] {
  const rows: FlatExplorerRow[] = [];
  const createParentNorm = inlineCreate ? normalizeExplorerPath(inlineCreate.parentDir) : null;

  if (inlineCreate && createParentNorm === "") {
    rows.push({
      kind: "create",
      key: "__create__:root",
      parentDir: "",
      createKind: inlineCreate.kind,
      depth: 0,
    });
  }

  const walk = (list: readonly FileTreeNode[], depth: number) => {
    for (let i = 0; i < list.length; i++) {
      const node = list[i];
      const norm = normalizeExplorerPath(node.path);

      if (!node.isDir) {
        rows.push({
          kind: "node",
          key: node.path,
          node,
          normalizedPath: norm,
          depth,
          isOpen: false,
        });
        continue;
      }

      const rawOpen = filtering
        ? true
        : Boolean(expandedDirs[norm] ?? expandedDirs[node.path]);
      const showCreateInside = createParentNorm !== null && createParentNorm === norm;
      const isOpen = rawOpen || showCreateInside;

      rows.push({
        kind: "node",
        key: node.path,
        node,
        normalizedPath: norm,
        depth,
        isOpen,
      });

      if (isOpen) {
        if (showCreateInside && inlineCreate) {
          rows.push({
            kind: "create",
            key: `__create__:${norm}`,
            parentDir: norm,
            createKind: inlineCreate.kind,
            depth: depth + 1,
          });
        }
        if (node.children && node.children.length > 0) {
          walk(node.children, depth + 1);
        }
      }
    }
  };

  walk(nodes, 0);
  return rows;
}

/**
 * Computes the visible row slice and spacer paddings for a fixed-height virtual list.
 * Preserves the exact height invariant:
 *   paddingTop + (end - start) * rowHeight + paddingBottom === totalRows * rowHeight
 */
export function computeVirtualWindow(
  totalRows: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight = EXPLORER_ROW_HEIGHT,
  overscan = 16
): VirtualWindow {
  if (totalRows <= 80) {
    return {
      start: 0,
      end: totalRows,
      paddingTop: 0,
      paddingBottom: 0,
      virtualized: false,
    };
  }

  const safeScrollTop = Math.max(0, scrollTop);
  const safeHeight = Math.max(rowHeight, viewportHeight);
  const start = Math.min(
    totalRows,
    Math.max(0, Math.floor(safeScrollTop / rowHeight) - overscan)
  );
  const end = Math.min(
    totalRows,
    start + Math.ceil(safeHeight / rowHeight) + overscan * 2
  );
  const paddingTop = start * rowHeight;
  const paddingBottom = Math.max(0, totalRows - end) * rowHeight;

  return {
    start,
    end,
    paddingTop,
    paddingBottom,
    virtualized: true,
  };
}

export function findExplorerRowIndex(
  rows: readonly FlatExplorerRow[],
  targetPath: string
): number {
  const norm = normalizeExplorerPath(targetPath);
  if (!norm) return -1;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.kind === "node" && row.normalizedPath === norm) {
      return i;
    }
  }
  return -1;
}

export function findInlineCreateRowIndex(rows: readonly FlatExplorerRow[]): number {
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].kind === "create") return i;
  }
  return -1;
}

/**
 * Caps persisted `expandedDirs` so clicking "全部展开" on massive repositories
 * never stalls the main thread serializing thousands of keys to localStorage.
 * Retains the shallowest directories first.
 */
export function capPersistedExpandedDirs(
  expandedDirs: Readonly<Record<string, boolean>>,
  maxCount = 400
): Record<string, boolean> {
  const unique = new Set<string>();
  for (const [dir, isOpen] of Object.entries(expandedDirs)) {
    if (!isOpen) continue;
    const norm = normalizeExplorerPath(dir);
    if (norm) unique.add(norm);
  }

  let keys = Array.from(unique);
  if (keys.length > maxCount) {
    keys.sort((a, b) => {
      const depthA = a.split("/").length;
      const depthB = b.split("/").length;
      if (depthA !== depthB) return depthA - depthB;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    keys = keys.slice(0, maxCount);
  }

  const out: Record<string, boolean> = {};
  for (const key of keys) {
    out[key] = true;
  }
  return out;
}
