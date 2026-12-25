import { GitFileList } from "./GitFileList";
import { useEffect, useState } from "react";
import {
  Archive,
  Check,
  FileCode2,
  GitBranch,
  Play,
  Plus,
  Trash2,
  Undo2,
} from "lucide-react";
import { riffwaveApi } from "@/lib/riffwave-api";
import type { CommitFileChange, GitFileDiff, GitRepoStatus } from "@/types/riffwave";
import { DiffViewerCanvas } from "./DiffViewerCanvas";
import { splitFilePath, statusBadgeStyle } from "./types";

interface StashShelfViewProps {
  workspacePath: string;
  gitStatus: GitRepoStatus;
  onStashPush: (message: string, includeUntracked: boolean) => Promise<void>;
  onStashApply: (index: number) => Promise<void>;
  onStashPop: (index: number) => Promise<void>;
  onStashDrop: (index: number) => Promise<void>;
  onStashBranch: (index: number, branchName: string) => Promise<void>;
  onClearStashes: () => Promise<void>;
}

export function StashShelfView({
  workspacePath,
  gitStatus,
  onStashPush,
  onStashApply,
  onStashPop,
  onStashDrop,
  onStashBranch,
  onClearStashes,
}: StashShelfViewProps) {
  const [message, setMessage] = useState("");
  const [includeUntracked, setIncludeUntracked] = useState(true);
  const [pushing, setPushing] = useState(false);
  const [confirmClearAll, setConfirmClearAll] = useState(false);

  const [selectedIndex, setSelectedIndex] = useState<number | null>(
    gitStatus.stashes[0]?.index ?? null
  );
  const [stashFiles, setStashFiles] = useState<CommitFileChange[]>([]);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [selectedFilePath, setSelectedFilePath] = useState<string>("");
  const [fileDiff, setFileDiff] = useState<GitFileDiff | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);

  const [confirmDropIdx, setConfirmDropIdx] = useState<number | null>(null);
  const [branchFromIdx, setBranchFromIdx] = useState<number | null>(null);
  const [newBranchName, setNewBranchName] = useState("");
  const [busyIndex, setBusyIndex] = useState<number | null>(null);

  // Keep selectedIndex in sync with stashes list
  useEffect(() => {
    if (gitStatus.stashes.length === 0) {
      setSelectedIndex(null);
      setStashFiles([]);
      setSelectedFilePath("");
      setFileDiff(null);
      return;
    }
    if (selectedIndex === null || !gitStatus.stashes.some((s) => s.index === selectedIndex)) {
      setSelectedIndex(gitStatus.stashes[0].index);
    }
  }, [gitStatus.stashes, selectedIndex]);

  // Load files for selected stash
  useEffect(() => {
    if (selectedIndex === null || !workspacePath) {
      setStashFiles([]);
      setSelectedFilePath("");
      setFileDiff(null);
      return;
    }
    let cancelled = false;
    setLoadingFiles(true);
    setSelectedFilePath("");
    setFileDiff(null);
    riffwaveApi
      .gitStashFiles(workspacePath, selectedIndex)
      .then((files) => {
        if (cancelled) return;
        setStashFiles(files);
        if (files.length > 0) {
          setSelectedFilePath(files[0].path);
        }
      })
      .catch(() => {
        if (!cancelled) setStashFiles([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingFiles(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedIndex, workspacePath]);

  // Load diff for selected file in stash
  useEffect(() => {
    if (selectedIndex === null || !selectedFilePath || !workspacePath) {
      setFileDiff(null);
      return;
    }
    let cancelled = false;
    setLoadingDiff(true);
    riffwaveApi
      .gitStashFileDiff(workspacePath, selectedIndex, selectedFilePath)
      .then((d) => {
        if (!cancelled) setFileDiff(d);
      })
      .catch(() => {
        if (!cancelled) setFileDiff(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingDiff(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedFilePath, selectedIndex, workspacePath]);

  const handlePush = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pushing || gitStatus.files.length === 0) return;
    setPushing(true);
    try {
      await onStashPush(message.trim(), includeUntracked);
      setMessage("");
    } finally {
      setPushing(false);
    }
  };

  const runAction = async (idx: number, fn: () => Promise<void>) => {
    setBusyIndex(idx);
    try {
      await fn();
    } finally {
      setBusyIndex(null);
    }
  };

  const selectedStash = gitStatus.stashes.find((s) => s.index === selectedIndex) ?? null;

  return (
    <div className="flex-1 flex flex-col min-h-0 min-w-0 overflow-hidden">
      {/* Top Quick Stash Push Bar */}
      <div
        className="px-4 py-2.5 border-b flex items-center justify-between gap-3 flex-wrap shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2">
          <Archive className="w-4 h-4 text-[var(--accent-cyan)] shrink-0" />
          <span className="text-body-sm font-semibold text-[var(--text-primary)]">
            贮藏栈管理 (Stash / Shelf)
          </span>
          <span
            className="rw-badge font-mono-code text-caption tabular-nums"
            style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-secondary)" }}
          >
            {gitStatus.stashes.length} 条记录
          </span>
          {gitStatus.stashes.length > 0 &&
            (confirmClearAll ? (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => {
                    setConfirmClearAll(false);
                    void onClearStashes();
                  }}
                  className="rw-btn rw-btn-danger py-0.5 px-2 text-caption"
                >
                  确认清空全部
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmClearAll(false)}
                  className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-caption"
                >
                  取消
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmClearAll(true)}
                className="rw-btn rw-btn-ghost py-0.5 px-2 text-caption hover:text-[var(--status-err)]"
                title="永久清空所有 Stash 贮藏记录"
              >
                <Trash2 className="w-3 h-3" />
                <span>清空全部</span>
              </button>
            ))}
        </div>

        <form onSubmit={(e) => void handlePush(e)} className="flex items-center gap-2 flex-wrap">
          <input
            type="text"
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder="贮藏备注（可选，如：切换分支前暂存草稿）..."
            className="rw-input w-[260px] py-1 text-footnote"
            aria-label="贮藏备注"
          />
          <label className="flex items-center gap-1.5 text-footnote text-[var(--text-secondary)] cursor-pointer select-none">
            <input
              type="checkbox"
              checked={includeUntracked}
              onChange={(e) => setIncludeUntracked(e.target.checked)}
              className="rounded cursor-pointer"
            />
            <span>含未追踪文件 (-u)</span>
          </label>
          <button
            type="submit"
            disabled={pushing || gitStatus.files.length === 0}
            className="rw-btn rw-btn-primary py-1 px-2.5 text-footnote"
            title={gitStatus.files.length === 0 ? "当前工作区干净，无需贮藏" : "将工作区修改推入 Stash 栈"}
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{pushing ? "贮藏中..." : `贮藏工作区 (${gitStatus.files.length})`}</span>
          </button>
        </form>
      </div>

      {/* Main Split Area */}
      {gitStatus.stashes.length === 0 ? (
        <div
          className="flex-1 flex items-center justify-center p-8"
          style={{ backgroundColor: "var(--bg-canvas)" }}
        >
          <div
            className="max-w-[420px] w-full rounded-[var(--radius-lg)] border p-6 text-center space-y-2"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <Archive className="w-6 h-6 mx-auto text-[var(--text-muted)]" />
            <div className="text-body-sm font-semibold text-[var(--text-primary)]">
              贮藏栈为空
            </div>
            <div className="text-footnote text-[var(--text-muted)] leading-relaxed">
              当需要临时切换分支或拉取远端更新时，可将未提交的改动一键贮藏，随时预览文件差异、应用、弹出或转为独立分支。
            </div>
          </div>
        </div>
      ) : (
        <div className="flex-1 flex min-h-0 overflow-hidden">
          {/* Left Stash Stack */}
          <aside
            className="w-[310px] shrink-0 border-r overflow-y-auto rw-scroll p-2.5 space-y-2"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            {gitStatus.stashes.map((s) => {
              const active = selectedIndex === s.index;
              const isBusy = busyIndex === s.index;
              const confirmingDrop = confirmDropIdx === s.index;
              const creatingBranch = branchFromIdx === s.index;

              return (
                <div
                  key={s.index}
                  className="rounded-[var(--radius-md)] border p-2.5 space-y-2 transition-colors"
                  style={{
                    backgroundColor: active ? "var(--bg-selected)" : "var(--bg-elevated)",
                    borderColor: active ? "var(--border-strong)" : "var(--border-subtle)",
                  }}
                >
                  <button
                    type="button"
                    onClick={() => setSelectedIndex(s.index)}
                    className="w-full text-left space-y-1 cursor-pointer"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono-code text-caption font-semibold text-[var(--accent-cyan)]">
                        stash@{"{"}{s.index}{"}"}
                      </span>
                      <span className="text-caption text-[var(--text-muted)]">{s.timestamp}</span>
                    </div>
                    <div className="text-footnote font-medium text-[var(--text-primary)] break-words leading-snug">
                      {s.message}
                    </div>
                    <div className="flex items-center gap-1 text-caption font-mono-code text-[var(--text-muted)]">
                      <GitBranch className="w-2.5 h-2.5" />
                      <span>{s.branch}</span>
                    </div>
                  </button>

                  {/* Action Buttons */}
                  {confirmingDrop ? (
                    <div className="flex items-center justify-end gap-1 pt-1 border-t" style={{ borderColor: "var(--border-subtle)" }}>
                      <span className="text-caption text-[var(--status-err)] mr-auto">永久删除此贮藏？</span>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => {
                          setConfirmDropIdx(null);
                          void runAction(s.index, () => onStashDrop(s.index));
                        }}
                        className="rw-btn rw-btn-danger py-0.5 px-2 text-caption"
                      >
                        确认删除
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDropIdx(null)}
                        className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-caption"
                      >
                        取消
                      </button>
                    </div>
                  ) : creatingBranch ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        const name = newBranchName.trim();
                        if (!name) return;
                        setBranchFromIdx(null);
                        setNewBranchName("");
                        void runAction(s.index, () => onStashBranch(s.index, name));
                      }}
                      className="flex items-center gap-1 pt-1 border-t"
                      style={{ borderColor: "var(--border-subtle)" }}
                    >
                      <input
                        autoFocus
                        type="text"
                        value={newBranchName}
                        onChange={(e) => setNewBranchName(e.target.value)}
                        placeholder="新分支名..."
                        className="rw-input flex-1 py-0.5 text-caption font-mono-code"
                      />
                      <button type="submit" disabled={!newBranchName.trim() || isBusy} className="rw-btn rw-btn-primary py-0.5 px-2 text-caption">
                        <Check className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setBranchFromIdx(null);
                          setNewBranchName("");
                        }}
                        className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-caption"
                      >
                        取消
                      </button>
                    </form>
                  ) : (
                    <div
                      className="flex items-center gap-1 pt-1.5 border-t flex-wrap"
                      style={{ borderColor: "var(--border-subtle)" }}
                    >
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void runAction(s.index, () => onStashApply(s.index))}
                        className="rw-btn py-0.5 px-2 text-caption"
                        title="应用到当前工作区（保留 Stash 记录）"
                      >
                        <Play className="w-2.5 h-2.5 text-[var(--status-ok)]" />
                        <span>Apply</span>
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void runAction(s.index, () => onStashPop(s.index))}
                        className="rw-btn rw-btn-teal py-0.5 px-2 text-caption"
                        title="应用并从贮藏栈弹出"
                      >
                        <Undo2 className="w-2.5 h-2.5" />
                        <span>Pop</span>
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => {
                          setBranchFromIdx(s.index);
                          setNewBranchName(`stash-${s.index}`);
                        }}
                        className="rw-btn py-0.5 px-2 text-caption"
                        title="基于此 Stash 创建并检出新分支"
                      >
                        <GitBranch className="w-2.5 h-2.5" />
                        <span>建分支</span>
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => setConfirmDropIdx(s.index)}
                        className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-caption ml-auto hover:text-[var(--status-err)]"
                        title="删除此 Stash"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </aside>

          {/* Center Changed Files in Selected Stash */}
          <aside
            className="w-[240px] shrink-0 border-r flex flex-col min-h-0"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div
              className="h-9 px-3 border-b flex items-center justify-between text-footnote font-semibold shrink-0"
              style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-inset)" }}
            >
              <span className="text-[var(--text-primary)]">包含文件</span>
              <span className="font-mono-code text-caption text-[var(--text-muted)] tabular-nums">
                {stashFiles.length}
              </span>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-1.5 space-y-0.5">
              {loadingFiles ? (
                <div className="py-8 text-center text-footnote text-[var(--text-muted)]">加载中...</div>
              ) : stashFiles.length === 0 ? (
                <div className="py-8 text-center text-footnote text-[var(--text-muted)]">无变更文件</div>
              ) : (
                <GitFileList files={stashFiles} activePath={selectedFilePath}>
                  {(f, tree) => {
                    const active = selectedFilePath === f.path;
                    const badge = statusBadgeStyle(f.status);
                    const { dir, name } = splitFilePath(f.path);
                    return (
                      <button
                        key={f.path}
                        type="button"
                        data-git-selected={active ? "true" : undefined}
                        onClick={() => setSelectedFilePath(f.path)}
                        className="w-full text-left px-2 py-1.5 rounded-[var(--radius-sm)] border flex items-center gap-2 cursor-pointer hover:bg-[var(--bg-hover)]"
                        style={{
                          backgroundColor: active ? "var(--bg-selected)" : undefined,
                          borderColor: active ? "var(--border-default)" : "transparent",
                        }}
                        aria-label={f.path}
                      >
                        <span
                          className="w-[17px] h-[17px] rounded-[var(--radius-xs)] flex items-center justify-center font-mono-code text-micro font-semibold shrink-0"
                          style={{ backgroundColor: badge.bg, color: badge.fg }}
                        >
                          {badge.label}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div data-git-label="" className="font-mono-code text-footnote text-[var(--text-primary)] truncate">
                            {name}
                          </div>
                          {!tree && dir && (
                            <div data-git-dir="" className="font-mono-code text-micro text-[var(--text-muted)] truncate">
                              {dir}
                            </div>
                          )}
                        </div>
                        <span data-git-row-tail="" className="font-mono-code text-micro tabular-nums shrink-0 text-[var(--text-muted)]">
                          +{f.additions}/-{f.deletions}
                        </span>
                      </button>
                    );
                  }}
                </GitFileList>
              )}
            </div>
          </aside>

          {/* Right Diff Preview */}
          <section
            className="flex-1 min-w-0 flex flex-col min-h-0"
            style={{ backgroundColor: "var(--bg-canvas)" }}
          >
            <div
              className="h-9 px-4 border-b flex items-center justify-between gap-2 shrink-0"
              style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
            >
              <div className="flex items-center gap-2 min-w-0">
                <FileCode2 className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
                <span className="font-mono-code text-footnote text-[var(--text-primary)] truncate">
                  {selectedFilePath || (selectedStash ? `stash@{${selectedStash.index}}` : "")}
                </span>
              </div>
              {fileDiff && (
                <div className="font-mono-code text-caption tabular-nums flex items-center gap-1.5 shrink-0">
                  <span className="text-[var(--status-ok)]">+{fileDiff.additions}</span>
                  <span className="text-[var(--status-err)]">-{fileDiff.deletions}</span>
                </div>
              )}
            </div>

            <div className="flex-1 min-h-0 overflow-auto rw-scroll p-4">
              <DiffViewerCanvas
                diff={fileDiff}
                loading={loadingDiff}
                emptyHint="选择左侧 Stash 中的任意文件以预览具体代码差异。"
              />
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
