// Git 文件树只改变展示顺序，保留传给 Git 的原始路径与对象。
export interface GitPath {
  path: string;
  oldPath?: string | null;
}

export type GitFolder<T> = {
  kind: "dir";
  path: string;
  label: string;
  depth: number;
  files: T[];
};

export type GitRow<T> = GitFolder<T> | { kind: "file"; depth: number; file: T };
interface Branch<T> {
  children: Map<string, Branch<T>>;
  direct: T[];
  files: T[];
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
function branch<T>(): Branch<T> {
  return { children: new Map(), direct: [], files: [] };
}

export function buildGitRows<T extends GitPath>(files: T[], tree: boolean): GitRow<T>[] {
  if (!tree) return files.map((file) => ({ kind: "file", file, depth: 0 }));
  const root = branch<T>();
  for (const file of files) {
    const parts = file.path.split(/[\\/]/);
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node.children.has(part)) node.children.set(part, branch<T>());
      node = node.children.get(part)!;
      node.files.push(file);
    }
    node.direct.push(file);
  }
  const rows: GitRow<T>[] = [];
  function visit(parent: Branch<T>, prefix: string, depth: number) {
    for (const [name, child] of [...parent.children].sort(([a], [b]) => collator.compare(a, b))) {
      let node = child;
      let label = name;
      // 沿着没有直属文件的单分支向下合并，避免包名挤占整个侧栏。
      while (!node.direct.length && node.children.size === 1) {
        const [part, next] = node.children.entries().next().value!;
        label += "/" + part;
        node = next;
      }
      const path = prefix + label;
      rows.push({ kind: "dir", path, depth, label, files: node.files });
      visit(node, path + "/", depth + 1);
    }
    for (const file of parent.direct.sort((a, b) => collator.compare(a.path, b.path))) {
      rows.push({ kind: "file", depth, file });
    }
  }
  visit(root, "", 0);
  return rows;
}

export function orderedGitFiles<T>(rows: GitRow<T>[]): T[] {
  const result: T[] = [];
  for (const row of rows) if (row.kind === "file") result.push(row.file);
  return result;
}

export function visibleGitRows<T>(rows: GitRow<T>[], folded: ReadonlySet<string>): GitRow<T>[] {
  if (!folded.size) return rows;
  let hiddenBelow = Infinity;
  return rows.filter((row) => {
    if (row.depth > hiddenBelow) return false;
    hiddenBelow = row.kind === "dir" && folded.has(row.path) ? row.depth : Infinity;
    return true;
  });
}

export function gitAbsolutePath(root: string, path: string) {
  if (!root || /^(?:[a-z]:[\\/]|[\\/])/i.test(path)) return path;
  const sep = /^(?:[a-z]:|\\\\|\/\/)/i.test(root) ? "\\" : "/";
  return (root.replace(/[\\/]+$/, "") + sep + path).replace(/[\\/]/g, sep);
}
