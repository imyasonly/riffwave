// 变更列表和差异预览共用相同的排序、筛选和文件身份。
import { buildGitRows, orderedGitFiles } from "../git-pro/gitTreeModel.ts";
import type { FileStatusEntry, GitDiffLine } from "@/types/riffwave";
import type { GitDiffTabMeta, PaneTab } from "./types";

export type ReviewSource =
  | { kind: "working" }
  | { kind: "commit"; oid: string; parent?: string; subject: string }
  | { kind: "compare"; base: string; target: string; label: string }
  | { kind: "checkpoint"; refName: string };

export function reviewGroups(files: FileStatusEntry[], filter: string, tree = false) {
  const query = filter.trim().toLowerCase();
  const stagedFiles: FileStatusEntry[] = [];
  const unstagedFiles: FileStatusEntry[] = [];
  let totalStaged = 0;
  let totalUnstaged = 0;
  let conflicts = 0;
  for (const file of files) {
    if (file.isConflicted) {
      conflicts++;
      continue;
    }
    const visible = file.path.toLowerCase().includes(query);
    if (file.stagedStatus) {
      totalStaged++;
      if (visible) stagedFiles.push(file);
    }
    if (file.unstagedStatus || file.isUntracked) {
      totalUnstaged++;
      if (visible) unstagedFiles.push(file);
    }
  }
  // 上一项、下一项和连续审阅沿用侧栏顺序，折叠只控制显示，不从审阅范围移除文件。
  const stagedRows = buildGitRows(stagedFiles, tree);
  const workingRows = buildGitRows(unstagedFiles, tree);
  const queue = [
    ...orderedGitFiles(stagedRows).map(({ path }) => ({ filePath: path, staged: true })),
    ...orderedGitFiles(workingRows).map(({ path }) => ({ filePath: path, staged: false })),
  ];
  return { stagedFiles, unstagedFiles, stagedRows, workingRows, totalStaged, totalUnstaged, conflicts, queue };
}

export type ReviewGroups = ReturnType<typeof reviewGroups>;

export function editableTabPath(tab: PaneTab) {
  if (tab.kind === "file" || (tab.gitDiff?.mode === "working" && !tab.gitDiff.staged)) {
    return tab.path;
  }
  return null;
}

// 同一文件的索引与工作区是两个版本，固定或正在编辑的标签不能被后续预览替换。
export function previewSlot(tabs: PaneTab[], meta: GitDiffTabMeta, dirtyPaths: Set<string>) {
  const exact = tabs.findIndex(({ gitDiff: d }) =>
    d?.mode === meta.mode &&
    d.filePath === meta.filePath &&
    (d.repoRoot ?? "") === (meta.repoRoot ?? "") &&
    d.commitOid === meta.commitOid &&
    Boolean(d.staged) === Boolean(meta.staged)
  );
  if (exact >= 0) return exact;
  return tabs.findIndex((tab) =>
    tab.gitDiff?.mode === meta.mode && !tab.pinned && !dirtyPaths.has(editableTabPath(tab) ?? "")
  );
}

// 编辑器和 Git 对相邻行的分块方式不同。只有行号能唯一定位时才提供按块操作。
export function findMatchingHunkIndex(
  change: {
    modifiedStartLineNumber: number;
    modifiedEndLineNumber: number;
    originalStartLineNumber: number;
    originalEndLineNumber: number;
  },
  hunks: ReadonlyArray<{
    index: number;
    lines?: ReadonlyArray<{ kind: string; oldLine?: number | null; newLine?: number | null }>;
  }>
): number | null {
  let match: number | null = null;
  for (const hunk of hunks) {
    const overlaps = hunk.lines?.some(({ kind, oldLine, newLine }) =>
      kind !== "context" && (
        (newLine != null && newLine > 0 && newLine >= change.modifiedStartLineNumber && newLine <= change.modifiedEndLineNumber) ||
        (oldLine != null && oldLine > 0 && oldLine >= change.originalStartLineNumber && oldLine <= change.originalEndLineNumber)
      )
    );
    if (!overlaps) continue;
    if (match !== null) return null;
    match = hunk.index;
  }
  return match;
}

// 文件高度根据补丁动态变化，滚动时只扫描可视区附近的文件。
export function reviewWindow<T extends { top: number; bottom: number }>(items: T[], top: number, bottom: number) {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (items[mid].bottom <= top) lo = mid + 1;
    else hi = mid;
  }
  let end = lo;
  while (end < items.length && items[end].top < bottom) end++;
  return items.slice(lo, end);
}

// 原始索引包括上下文行和文件尾标记，提交时只选真实的增删行。
export function selectLines(lines: GitDiffLine[], previous: Set<number>, from: number, to: number) {
  const result = new Set(previous);
  const remove = previous.has(to);
  for (let i = Math.min(from, to); i <= Math.max(from, to); i++) {
    if (lines[i]?.kind !== "add" && lines[i]?.kind !== "del") continue;
    if (remove) result.delete(i);
    else result.add(i);
  }
  return result;
}

// 匹配同一替换段内的对应行，避免把纯新增行和远处的删除行配对。
const pairs = new WeakMap<GitDiffLine[], Map<number, number>>();
export function pairedLine(lines: GitDiffLine[], index: number) {
  let map = pairs.get(lines);
  if (!map) {
    map = new Map();
    for (let i = 0; i < lines.length;) {
      if (lines[i].kind !== "del") { i++; continue; }
      const start = i;
      while (lines[i]?.kind === "del") i++;
      const middle = i;
      while (lines[i]?.kind === "add") i++;
      for (let n = 0; n < Math.min(middle - start, i - middle); n++) {
        map.set(start + n, middle + n);
        map.set(middle + n, start + n);
      }
    }
    pairs.set(lines, map);
  }
  const other = map.get(index);
  return other == null ? undefined : lines[other].content;
}

// 对可视行按 Unicode 码点找公共子序列。长行只比较首尾，避免二次方开销。
export function changedSpans(text: string, other?: string) {
  if (!other || text === other || text.length + other.length > 16000) return [{ text, changed: false }];
  const a = Array.from(text);
  const b = Array.from(other);
  const common = new Uint8Array(a.length);
  let start = 0;
  while (start < a.length && a[start] === b[start]) common[start++] = 1;
  let end = a.length;
  let last = b.length;
  while (end > start && last > start && a[end - 1] === b[last - 1]) {
    common[--end] = 1;
    last--;
  }
  if ((end - start) * (last - start) <= 32768 && end > start && last > start) {
    const width = last - start + 1;
    const dp = new Uint16Array((end - start + 1) * width);
    for (let i = end - 1; i >= start; i--) {
      for (let j = last - 1; j >= start; j--) {
        const k = (i - start) * width + j - start;
        dp[k] = a[i] === b[j] ? dp[k + width + 1] + 1 : Math.max(dp[k + 1], dp[k + width]);
      }
    }
    let i = start;
    let j = start;
    while (i < end && j < last) {
      const k = (i - start) * width + j - start;
      if (a[i] === b[j]) { common[i++] = 1; j++; }
      else if (dp[k + 1] > dp[k + width]) j++;
      else i++;
    }
  }
  const parts: { text: string; changed: boolean }[] = [];
  for (let i = 0; i < a.length;) {
    let j = i + 1;
    while (j < a.length && common[j] === common[i]) j++;
    parts.push({ text: a.slice(i, j).join(""), changed: !common[i] });
    i = j;
  }
  return parts;
}
