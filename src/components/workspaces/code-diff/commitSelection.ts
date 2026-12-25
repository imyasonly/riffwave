// 文件勾选是提交前的本地草稿，已有的按行、按块暂存仍由 Git 管理。
import type { FileStatusEntry } from "@/types/riffwave";

export function commitSelection(files: FileStatusEntry[], visible: FileStatusEntry[], checked: Set<string>, dirty: Set<string>) {
  const staged = new Set<string>();
  const selected: string[] = [];
  for (const file of files) {
    if (file.isConflicted) continue;
    if (file.stagedStatus) staged.add(file.path);
    if ((file.unstagedStatus || file.isUntracked) && checked.has(file.path)) selected.push(file.path);
  }
  const available = visible.filter((f) => !dirty.has(f.path)).map((f) => f.path);
  const visibleChecked = available.filter((path) => checked.has(path)).length;
  return {
    staged, selected, available,
    count: new Set([...staged, ...selected]).size,
    blocked: selected.some((path) => dirty.has(path)),
    hidden: selected.filter((path) => !dirty.has(path)).length - visibleChecked,
    all: available.length > 0 && visibleChecked === available.length,
    mixed: visibleChecked > 0 && visibleChecked < available.length,
  };
}

export function toggleSelection(prev: Set<string>, paths: string[], include: boolean) {
  const next = new Set(prev);
  for (const path of paths) {
    if (include) next.add(path);
    else next.delete(path);
  }
  return next;
}

export function matchesIndex(files: FileStatusEntry[], expected: Set<string>) {
  const actual = files.filter((f) => f.stagedStatus);
  return !files.some((f) => f.isConflicted) && actual.length === expected.size &&
    actual.every((f) => expected.has(f.path));
}
