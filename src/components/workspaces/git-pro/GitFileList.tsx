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
import { useI18n } from "@/lib/i18n";

export type GitFileViewScope = "default" | "changes" | "commit";

const SCOPE_CONFIG: Record<GitFileViewScope, { key: string; defaultTree: boolean }> = {
  default: { key: "riffwave.git.fileView", defaultTree: true },
  changes: { key: "riffwave.git.fileView.changes", defaultTree: false },
  commit: { key: "riffwave.git.fileView.commit", defaultTree: true },
};

function readScopePreference(scope: GitFileViewScope): boolean {
  const { key, defaultTree } = SCOPE_CONFIG[scope];
  try {
    const saved = localStorage.getItem(key);
    if (saved === "tree") return true;
    if (saved === "list") return false;
  } catch {
    /* 存储不可用时仅保留当前会话的偏好。 */
  }
  return defaultTree;
}

const treeModes: Record<GitFileViewScope, boolean> = {
  default: readScopePreference("default"),
  changes: readScopePreference("changes"),
  commit: readScopePreference("commit"),
};

const scopeListeners: Record<GitFileViewScope, Set<() => void>> = {
  default: new Set(),
  changes: new Set(),
  commit: new Set(),
};

function subscribe(scope: GitFileViewScope, fn: () => void) {
  const listeners = scopeListeners[scope];
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function toggleScope(scope: GitFileViewScope) {
  treeModes[scope] = !treeModes[scope];
  try {
    localStorage.setItem(SCOPE_CONFIG[scope].key, treeModes[scope] ? "tree" : "list");
  } catch {
    /* 仍可切换当前会话的视图。 */
  }
  scopeListeners[scope].forEach((fn) => fn());
}

export function useGitTreeMode(scope: GitFileViewScope = "default") {
  return useSyncExternalStore(
    (fn) => subscribe(scope, fn),
    () => treeModes[scope],
  );
}

export function GitTreeToggle({ scope = "default" }: { scope?: GitFileViewScope }) {
  const { tr } = useI18n();
  const tree = useGitTreeMode(scope);
  const title = tree ? tr("切换为平铺列表", "Switch to flat list") : tr("切换为文件树", "Switch to file tree");
  const Icon = tree ? List : FolderTree;
  return (
    <button
      type="button"
      aria-label={title}
      title={title}
      className="rw-btn rw-btn-ghost p-1 shrink-0"
      onClick={() => toggleScope(scope)}
    >
      <Icon className="w-3.5 h-3.5" />
    </button>
  );
}

export function useGitFileOrder<T extends GitPath>(
  files: T[],
  scope: GitFileViewScope = "default",
) {
  const tree = useGitTreeMode(scope);
  return useMemo(() => (tree ? orderedGitFiles(buildGitRows(files, tree)) : files), [files, tree]);
}

export function useGitRows<T extends GitPath>(
  all: GitRow<T>[],
  activePath?: string | null,
  filter = "",
  scope: GitFileViewScope = "default",
) {
  const tree = useGitTreeMode(scope);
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
  const { tr } = useI18n();
  const Icon = folded ? UnfoldVertical : FoldVertical;
  const title = folded ? tr("展开所有文件夹", "Expand all folders") : tr("折叠所有文件夹", "Collapse all folders");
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

export const GIT_TREE_STEP = 14;
export const GIT_TREE_MAX_DEPTH = 6;
export const GIT_TREE_BASE = 4;
export const GIT_TREE_CHEVRON = 14;

export function gitIndent(depth: number, maxDepth = GIT_TREE_MAX_DEPTH) {
  return Math.min(depth, maxDepth) * GIT_TREE_STEP;
}

export function gitFileIndent(depth: number, innerPad = 0, maxDepth = GIT_TREE_MAX_DEPTH) {
  return Math.max(0, gitIndent(depth, maxDepth) + GIT_TREE_BASE + GIT_TREE_CHEVRON + 2 - innerPad);
}

export function GitIndentGuides({
  depth,
  offset = 0,
  maxDepth = GIT_TREE_MAX_DEPTH,
}: {
  depth: number;
  offset?: number;
  maxDepth?: number;
}) {
  const count = Math.min(depth, maxDepth);
  if (count <= 0) return null;
  return (
    <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-0">
      {Array.from({ length: count }, (_, level) => (
        <span
          key={level}
          className="rw-tree-guide absolute inset-y-0 w-px"
          style={{ left: offset + GIT_TREE_BASE + level * GIT_TREE_STEP + GIT_TREE_CHEVRON / 2 }}
        />
      ))}
    </span>
  );
}

export function GitFolderLabel({ label, className = "" }: { label: string; className?: string }) {
  const segments = label.split("/");
  const lastIndex = segments.length - 1;
  return (
    <span data-git-label="" className={className}>
      {segments.map((seg, idx) => (
        <span key={idx}>
          {idx > 0 && <span className="text-[var(--text-faint)] mx-[1px]">/</span>}
          <span
            className={
              idx === lastIndex
                ? "text-[var(--folder-leaf-fg)]"
                : "text-[var(--folder-path-fg)]"
            }
          >
            {seg}
          </span>
        </span>
      ))}
    </span>
  );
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
      className="group relative flex items-center h-[28px] rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
      data-git-path={row.path}
      data-git-folder=""
      data-git-folder-label={row.label}
    >
      {leading}
      <button
        type="button"
        aria-expanded={!folded}
        aria-label={row.path}
        onClick={() => toggle(row.path)}
        style={{ paddingLeft: gitIndent(row.depth) + GIT_TREE_BASE }}
        className="relative min-w-0 h-full flex items-center pr-2 flex-1 cursor-pointer text-left"
      >
        <GitIndentGuides depth={row.depth} />
        <span className="w-[14px] shrink-0 inline-flex items-center justify-center">
          <Arrow className="size-3 text-[var(--text-faint)] group-hover:text-[var(--text-muted)] transition-colors" />
        </span>
        <Icon
          className="size-3.5 shrink-0 ml-[2px] mr-[6px]"
          style={{ color: "var(--folder-icon)" }}
          fill="currentColor"
          fillOpacity={folded ? 0.16 : 0.24}
          strokeWidth={1.7}
        />
        <GitFolderLabel
          label={row.label}
          className="truncate font-sans text-caption font-normal leading-none"
        />
        <span data-git-row-tail="" className="ml-auto pl-1.5 shrink-0">
          <span
            className={`inline-flex items-center justify-center min-w-[18px] h-[16px] px-1 rounded-full border font-mono-code text-micro tabular-nums leading-none ${
              folded
                ? "bg-[var(--bg-elevated)] border-[var(--border-default)] text-[var(--text-secondary)]"
                : "bg-[var(--bg-inset)] border-[var(--border-subtle)] text-[var(--text-muted)]"
            }`}
          >
            {row.files.length}
          </span>
        </span>
      </button>
      {action && (
        <span data-git-row-tail="" data-git-action="" className="shrink-0 flex items-center">
          {action}
        </span>
      )}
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
  scope = "default",
}: {
  files: T[];
  activePath?: string | null;
  filter?: string;
  children: (file: T, tree: boolean) => ReactNode;
  controls?: boolean;
  folderAction?: (items: T[]) => ReactNode;
  scope?: GitFileViewScope;
}) {
  const { tr } = useI18n();
  const tree = useGitTreeMode(scope);
  const all = useMemo(() => buildGitRows(files, tree), [files, tree]);
  const view = useGitRows(all, activePath, filter, scope);
  return (
    <GitPathSurface>
      <div className="rw-tree-surface">
        {controls && (
          <div className="flex gap-1 items-center px-1 py-0.5 text-caption text-[var(--text-muted)]">
            <span className="mr-auto">{tree ? tr("文件树", "File Tree") : tr("平铺列表", "Flat List")}</span>
            {view.hasFolders && <GitFoldToggle folded={!!view.folded.size} onChange={view.foldAll} />}
            <GitTreeToggle scope={scope} />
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
              className="relative"
              style={{ paddingLeft: view.tree ? gitFileIndent(row.depth, 8) : 0 }}
            >
              {view.tree && <GitIndentGuides depth={row.depth} />}
              <div data-git-path={row.file.path} data-old-path={row.file.oldPath}>
                {children(row.file, view.tree)}
              </div>
            </div>
          ),
        )}
      </div>
    </GitPathSurface>
  );
}
