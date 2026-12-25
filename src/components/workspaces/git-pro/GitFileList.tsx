// 各个 Git 面板共享视图偏好，折叠状态由每个列表独立维护。
import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderTree,
  List,
  FoldVertical,
  UnfoldVertical,
} from "lucide-react";
import { buildGitRows, orderedGitFiles, visibleGitRows, type GitFolder, type GitPath, type GitRow } from "./gitTreeModel";
import { GitPathSurface } from "./GitPathSurface";

const preference = "riffwave.git.fileView";
const listeners = new Set<() => void>();
let treeMode = true;
try {
  treeMode = localStorage.getItem(preference) !== "list";
} catch {
  /* 存储不可用时仅保留当前会话的偏好。 */
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
export function useGitTreeMode() {
  return useSyncExternalStore(subscribe, () => treeMode);
}

export function GitTreeToggle() {
  const tree = useGitTreeMode();
  const title = tree ? "切换为平铺列表" : "切换为文件树";
  const Icon = tree ? List : FolderTree;
  return (
    <button
      type="button"
      aria-label={title}
      title={title}
      className="rw-btn rw-btn-ghost p-1 shrink-0"
      onClick={() => {
        treeMode = !treeMode;
        try {
          localStorage.setItem(preference, treeMode ? "tree" : "list");
        } catch {
          /* 仍可切换当前会话的视图。 */
        }
        listeners.forEach((fn) => fn());
      }}
    >
      <Icon className="w-3.5 h-3.5" />
    </button>
  );
}

export function useGitFileOrder<T extends GitPath>(files: T[]) {
  const tree = useGitTreeMode();
  return useMemo(() => tree ? orderedGitFiles(buildGitRows(files, tree)) : files, [files, tree]);
}

export function useGitRows<T extends GitPath>(all: GitRow<T>[], activePath?: string | null, filter = "") {
  const tree = useGitTreeMode();
  const [folded, setFolded] = useState(() => new Set<string>());
  const rows = useMemo(() => visibleGitRows(all, folded), [all, folded]);
  useEffect(() => {
    if (!activePath || !tree) return;
    const path = activePath.replaceAll("\\", "/");
    setFolded((prev) => {
      const next = new Set([...prev].filter((dir) => !path.startsWith(dir + "/")));
      return next.size === prev.size ? prev : next;
    });
  }, [activePath, tree]);
  useEffect(() => setFolded((prev) => (prev.size ? new Set() : prev)), [filter]);
  function toggle(path: string) {
    setFolded((prev) => {
      const next = new Set(prev);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  }
  function foldAll(collapse: boolean) {
    const next = new Set<string>();
    if (collapse) for (const row of all) if (row.kind === "dir") next.add(row.path);
    setFolded(next);
  }
  return { tree, rows, folded, toggle, foldAll, hasFolders: all[0]?.kind === "dir" };
}

export function GitFoldToggle({
  folded,
  onChange,
}: {
  folded: boolean;
  onChange: (collapse: boolean) => void;
}) {
  const Icon = folded ? UnfoldVertical : FoldVertical;
  const title = folded ? "展开所有文件夹" : "折叠所有文件夹";
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      className="rw-btn rw-btn-ghost p-1 shrink-0"
      onClick={() => onChange(!folded)}
    >
      <Icon className="w-3.5 h-3.5" />
    </button>
  );
}

export function gitIndent(depth: number) {
  return Math.min(depth, 6) * 14;
}

export function GitFolderRow<T>({
  row,
  folded,
  toggle,
  leading,
  action,
}: {
  row: GitFolder<T>;
  folded: boolean;
  toggle: (path: string) => void;
  leading?: ReactNode;
  action?: ReactNode;
}) {
  const Arrow = folded ? ChevronRight : ChevronDown;
  const Icon = folded ? Folder : FolderOpen;
  return (
    <div
      className="group flex items-center h-[28px] rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
      data-git-path={row.path}
      data-git-folder=""
    >
      {leading}
      <button
        type="button"
        aria-expanded={!folded}
        aria-label={row.path}
        onClick={() => toggle(row.path)}
        style={{ paddingLeft: gitIndent(row.depth) + 3 }}
        className="min-w-0 h-full flex items-center gap-1 pr-2 flex-1 text-footnote font-medium cursor-pointer"
      >
        <Arrow className="size-3 shrink-0 text-[var(--text-muted)]" />
        <Icon className="size-3.5 shrink-0 text-[var(--accent-primary)]" />
        <span className="truncate">{row.label}</span>
        <span className="ml-auto pl-1 text-caption text-[var(--text-muted)] tabular-nums">
          {row.files.length}
        </span>
      </button>
      {action}
    </div>
  );
}

export function GitFileList<T extends GitPath>({
  files,
  activePath,
  filter,
  children,
  controls = true,
  folderAction,
}: {
  files: T[];
  activePath?: string | null;
  filter?: string;
  children: (file: T, tree: boolean) => ReactNode;
  controls?: boolean;
  folderAction?: (items: T[]) => ReactNode;
}) {
  const tree = useGitTreeMode();
  const all = useMemo(() => buildGitRows(files, tree), [files, tree]);
  const view = useGitRows(all, activePath, filter);
  return (
    <GitPathSurface>
      {controls && (
        <div className="flex gap-1 items-center px-1 py-0.5 text-caption text-[var(--text-muted)]">
          <span className="mr-auto">{tree ? "文件树" : "平铺列表"}</span>
          {view.hasFolders && <GitFoldToggle folded={!!view.folded.size} onChange={view.foldAll} />}
          <GitTreeToggle />
        </div>
      )}
      {view.rows.map((row) =>
        row.kind === "dir" ? (
          <GitFolderRow
            key={"d:" + row.path}
            row={row}
            folded={view.folded.has(row.path)}
            toggle={view.toggle}
            action={folderAction?.(row.files)}
          />
        ) : (
          <div
            key={"f:" + row.file.path}
            data-git-path={row.file.path}
            data-old-path={row.file.oldPath}
            style={{ paddingLeft: gitIndent(row.depth) }}
          >
            {children(row.file, view.tree)}
          </div>
        ),
      )}
    </GitPathSurface>
  );
}
