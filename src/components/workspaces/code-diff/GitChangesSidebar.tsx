import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Archive,
  Check,
  CheckCheck,
  CloudUpload,
  Copy,
  ExternalLink,
  EyeOff,
  FileDiff,
  GitBranch,
  GitCommitHorizontal,
  History,
  ListTree,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  SplitSquareHorizontal,
  Undo2,
  X,
} from "lucide-react";
import { isImeComposing } from "@/lib/keyboard";
import { riffwaveApi } from "@/lib/riffwave-api";
import type { FileStatusEntry, GitRepoStatus } from "@/types/riffwave";
import { splitFilePath, statusBadgeStyle } from "../git-pro/types";
import { getLanguageDotColor } from "./types";

interface GitChangesSidebarProps {
  workspacePath: string;
  gitStatus: GitRepoStatus | null;
  activeDiffPath?: string;
  activeDiffStaged?: boolean;
  onOpenWorkingDiff: (filePath: string, staged: boolean) => void;
  onOpenSourceFile: (filePath: string, opts?: { splitRight?: boolean }) => void;
  onOpenFileHistory?: (filePath: string, tab: "history" | "blame") => void;
  onOpenConflicts: () => void;
  onAfterGitMutation: (changedPaths?: string[]) => Promise<void>;
  onNotify: (tone: "info" | "success" | "warn" | "error", title: string, detail?: string) => void;
}

interface FileContextMenuState {
  file: FileStatusEntry;
  isStaged: boolean;
  x: number;
  y: number;
}

export function GitChangesSidebar({
  workspacePath,
  gitStatus,
  activeDiffPath,
  activeDiffStaged,
  onOpenWorkingDiff,
  onOpenSourceFile,
  onOpenFileHistory,
  onOpenConflicts,
  onAfterGitMutation,
  onNotify,
}: GitChangesSidebarProps) {
  const [filterText, setFilterText] = useState("");
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [confirmDiscardPath, setConfirmDiscardPath] = useState<string | null>(null);
  const [initializing, setInitializing] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<FileContextMenuState | null>(null);

  const [subject, setSubject] = useState("");
  const [description, setDescription] = useState("");
  const [amendMode, setAmendMode] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [generatingAi, setGeneratingAi] = useState(false);

  useEffect(() => {
    if (!ctxMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCtxMenu(null);
    };
    const onDown = () => setCtxMenu(null);
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [ctxMenu]);

  const files = gitStatus?.files ?? [];
  const q = filterText.trim().toLowerCase();

  const { stagedFiles, unstagedFiles, conflictedFiles } = useMemo(() => {
    const filtered = q ? files.filter((f) => f.path.toLowerCase().includes(q)) : files;
    return {
      stagedFiles: filtered.filter((f) => Boolean(f.stagedStatus) && !f.isConflicted),
      unstagedFiles: filtered.filter(
        (f) => (Boolean(f.unstagedStatus) || f.isUntracked) && !f.isConflicted
      ),
      conflictedFiles: filtered.filter((f) => f.isConflicted),
    };
  }, [files, q]);

  const totalStaged = useMemo(
    () => files.filter((f) => Boolean(f.stagedStatus) && !f.isConflicted).length,
    [files]
  );
  const totalUnstaged = useMemo(
    () => files.filter((f) => (Boolean(f.unstagedStatus) || f.isUntracked) && !f.isConflicted).length,
    [files]
  );

  const handleInitRepo = async () => {
    if (initializing) return;
    setInitializing(true);
    try {
      await riffwaveApi.gitInitRepo(workspacePath, "main");
      await onAfterGitMutation();
      onNotify("success", "已初始化 Git 仓库", workspacePath);
    } catch (err) {
      onNotify("error", "初始化 Git 失败", err instanceof Error ? err.message : String(err));
    } finally {
      setInitializing(false);
    }
  };

  const handleToggleStage = async (path: string, currentlyStaged: boolean) => {
    setBusyPath(path);
    try {
      if (currentlyStaged) {
        await riffwaveApi.gitUnstageFile(workspacePath, path);
      } else {
        await riffwaveApi.gitStageFile(workspacePath, path);
      }
      await onAfterGitMutation([path]);
    } catch (err) {
      onNotify("error", "暂存操作失败", err instanceof Error ? err.message : String(err));
    } finally {
      setBusyPath(null);
    }
  };

  const handleDiscardFile = async (path: string) => {
    setBusyPath(path);
    setConfirmDiscardPath(null);
    try {
      await riffwaveApi.gitDiscardFile(workspacePath, path);
      await onAfterGitMutation([path]);
      onNotify("warn", "已还原文件改动", path);
    } catch (err) {
      onNotify("error", "还原文件失败", err instanceof Error ? err.message : String(err));
    } finally {
      setBusyPath(null);
    }
  };

  const handleStashSingleFile = async (path: string) => {
    setBusyPath(path);
    try {
      await riffwaveApi.gitStashPushPaths(workspacePath, [path], `stash ${path}`, true);
      await onAfterGitMutation([path]);
      onNotify("success", "已单独贮藏此文件", path);
    } catch (err) {
      onNotify("error", "贮藏文件失败", err instanceof Error ? err.message : String(err));
    } finally {
      setBusyPath(null);
    }
  };

  const handleAddIgnore = async (path: string, localExclude: boolean) => {
    try {
      const msg = await riffwaveApi.gitAddIgnoreRule(workspacePath, path, localExclude);
      await onAfterGitMutation();
      onNotify("success", msg);
    } catch (err) {
      onNotify("error", "添加忽略规则失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleStageAll = async () => {
    setBatchBusy(true);
    try {
      await riffwaveApi.gitStageAll(workspacePath);
      await onAfterGitMutation();
    } catch (err) {
      onNotify("error", "全部暂存失败", err instanceof Error ? err.message : String(err));
    } finally {
      setBatchBusy(false);
    }
  };

  const handleUnstageAll = async () => {
    setBatchBusy(true);
    try {
      await riffwaveApi.gitUnstageAll(workspacePath);
      await onAfterGitMutation();
    } catch (err) {
      onNotify("error", "全部移出失败", err instanceof Error ? err.message : String(err));
    } finally {
      setBatchBusy(false);
    }
  };

  const handleToggleAmend = (checked: boolean) => {
    setAmendMode(checked);
    if (checked && !subject.trim() && gitStatus?.headMessage) {
      const lines = gitStatus.headMessage.split(/\r?\n/);
      setSubject(lines[0] ?? "");
      const body = lines.slice(1).join("\n").trim();
      if (body && !description.trim()) setDescription(body);
    }
  };

  const handleGenerateAiMessage = async () => {
    if (generatingAi) return;
    setGeneratingAi(true);
    try {
      const res = await riffwaveApi.gitGenerateCommitMessage(workspacePath);
      if (res) {
        setSubject(res.subject);
        setDescription(res.body);
        onNotify("success", "已生成提交信息", res.model ? `模型：${res.model}` : "智能分析生成");
      }
    } catch (err) {
      onNotify("warn", "生成提交信息失败", err instanceof Error ? err.message : String(err));
    } finally {
      setGeneratingAi(false);
    }
  };

  const autoStageAllOnCommit = totalStaged === 0 && totalUnstaged > 0 && !amendMode;
  const canCommit =
    Boolean(gitStatus) &&
    subject.trim().length > 0 &&
    !committing &&
    (totalStaged > 0 || totalUnstaged > 0 || amendMode);

  const handleCommit = async (andPush = false) => {
    if (!canCommit) return;
    setCommitting(true);
    try {
      if (autoStageAllOnCommit) {
        await riffwaveApi.gitStageAll(workspacePath);
      }
      const fullMessage = description.trim()
        ? `${subject.trim()}\n\n${description.trim()}`
        : subject.trim();
      const oid = await riffwaveApi.gitCommit(workspacePath, fullMessage, amendMode);
      if (andPush) {
        await riffwaveApi.gitRemoteActionV2(workspacePath, { action: "push" });
      }
      setSubject("");
      setDescription("");
      setAmendMode(false);
      await onAfterGitMutation();
      onNotify(
        "success",
        andPush ? "已提交并推送到远端" : amendMode ? "已修订上次提交" : "提交成功",
        oid.slice(0, 8)
      );
    } catch (err) {
      onNotify("error", "提交失败", err instanceof Error ? err.message : String(err));
    } finally {
      setCommitting(false);
    }
  };

  if (!gitStatus) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-5 text-center space-y-3">
        <GitBranch className="w-7 h-7 text-[var(--text-muted)]" />
        <div className="text-body-sm font-medium text-[var(--text-secondary)]">
          当前目录还不是 Git 仓库
        </div>
        <div className="text-caption text-[var(--text-muted)] leading-relaxed">
          初始化后即可查看文件差异、按块还原、一键 AI 生成提交信息与管理历史版本。
        </div>
        <button
          type="button"
          disabled={initializing}
          onClick={() => void handleInitRepo()}
          className="rw-btn rw-btn-primary text-footnote"
        >
          <GitBranch className="w-3.5 h-3.5" />
          <span>{initializing ? "初始化中..." : "初始化 Git 仓库"}</span>
        </button>
      </div>
    );
  }

  const openFileContextMenu = (e: React.MouseEvent, file: FileStatusEntry, isStaged: boolean) => {
    e.preventDefault();
    const menuW = 224;
    const menuH = 340;
    const x = Math.min(e.clientX, Math.max(8, window.innerWidth - menuW - 8));
    const y = Math.min(e.clientY, Math.max(8, window.innerHeight - menuH - 8));
    setCtxMenu({ file, isStaged, x, y });
  };

  const renderFileRow = (file: FileStatusEntry, isStagedRow: boolean) => {
    const isSelected = activeDiffPath === file.path && activeDiffStaged === isStagedRow;
    const code = isStagedRow
      ? file.stagedStatus || "M"
      : file.isUntracked
        ? "U"
        : file.unstagedStatus || "M";
    const badge = statusBadgeStyle(code);
    const { dir, name } = splitFilePath(file.path);
    const isBusy = busyPath === file.path;
    const confirmingDiscard = !isStagedRow && confirmDiscardPath === file.path;

    return (
      <div
        key={`${isStagedRow ? "s" : "u"}-${file.path}`}
        onContextMenu={(e) => openFileContextMenu(e, file, isStagedRow)}
        className="group flex items-center gap-1.5 px-1.5 py-1 rounded-[var(--radius-sm)] border transition-colors hover:bg-[var(--bg-hover)]"
        style={{
          backgroundColor: isSelected ? "var(--bg-selected)" : "transparent",
          borderColor: isSelected ? "var(--border-default)" : "transparent",
        }}
      >
        {/* Winc-Style Commit Include Checkbox (Checked = Staged, Unchecked = Unstaged) */}
        <button
          type="button"
          disabled={isBusy}
          onClick={(e) => {
            e.stopPropagation();
            void handleToggleStage(file.path, isStagedRow);
          }}
          className="w-[14px] h-[14px] rounded-[var(--radius-xs)] border flex items-center justify-center shrink-0 transition-colors cursor-pointer"
          style={
            isStagedRow
              ? {
                  backgroundColor: "var(--accent-primary)",
                  borderColor: "var(--accent-primary)",
                  color: "var(--accent-fg)",
                }
              : {
                  backgroundColor: "transparent",
                  borderColor: "var(--border-strong)",
                }
          }
          title={isStagedRow ? "取消勾选（移出待提交区）" : "勾选以纳入本次提交（暂存）"}
          aria-label={isStagedRow ? `移出待提交 ${file.path}` : `纳入待提交 ${file.path}`}
        >
          {isStagedRow && <Check className="w-2.5 h-2.5 stroke-[3]" />}
        </button>

        {/* Filename + Inline Relative Path (Winc Style!) */}
        <button
          type="button"
          onClick={() => onOpenWorkingDiff(file.path, isStagedRow)}
          className="flex-1 min-w-0 flex items-baseline gap-1.5 text-left cursor-pointer overflow-hidden"
          title={`单击对比 Diff · 右键更多操作\n${file.path}`}
        >
          <span
            className="w-[6px] h-[6px] rounded-full shrink-0 self-center"
            style={{ backgroundColor: getLanguageDotColor(file.path) }}
          />
          <span
            className="font-mono-code text-footnote shrink-0 max-w-[66%] truncate"
            style={{
              color: isSelected ? "var(--text-primary)" : "var(--text-secondary)",
              fontWeight: isSelected ? 600 : 500,
            }}
          >
            {name}
          </span>
          {dir && (
            <span className="font-mono-code text-micro text-[var(--text-muted)] truncate flex-1 min-w-0">
              {dir}
            </span>
          )}
        </button>

        {/* Right Side: Status Letter Normally, Swaps to Winc [↩ 还原] [📄 打开源文件] on Hover */}
        {confirmingDiscard ? (
          <div className="flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleDiscardFile(file.path)}
              className="px-1.5 py-0.5 rounded text-micro font-medium cursor-pointer"
              style={{ backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }}
            >
              确认
            </button>
            <button
              type="button"
              onClick={() => setConfirmDiscardPath(null)}
              className="p-0.5 text-[var(--text-muted)] cursor-pointer"
            >
              <X className="w-3 h-3" />
            </button>
          </div>
        ) : (
          <div className="flex items-center gap-0.5 shrink-0">
            <div className="hidden group-hover:flex items-center gap-0.5">
              {!isStagedRow && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => setConfirmDiscardPath(file.path)}
                  className="p-0.5 rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-[var(--status-err)] hover:bg-[var(--bg-elevated)] cursor-pointer"
                  title="还原此文件的本地修改"
                >
                  <Undo2 className="w-3 h-3" />
                </button>
              )}
              <button
                type="button"
                onClick={() => onOpenSourceFile(file.path)}
                className="p-0.5 rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-[var(--accent-primary)] hover:bg-[var(--bg-elevated)] cursor-pointer"
                title="打开源文件编辑"
              >
                <ExternalLink className="w-3 h-3" />
              </button>
            </div>
            <span
              className="group-hover:hidden w-[16px] text-center font-mono-code text-caption font-semibold"
              style={{ color: badge.fg }}
              title={`Git 状态：${badge.label}`}
            >
              {badge.label}
            </span>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* Search + Quick Stage/Refresh */}
      <div
        className="px-2 py-1.5 border-b flex items-center gap-1 shrink-0"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <div className="relative flex-1 min-w-0">
          <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            placeholder="筛选修改文件..."
            className="rw-input w-full pl-6 pr-5 py-1 text-caption"
          />
          {filterText && (
            <button
              type="button"
              onClick={() => setFilterText("")}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] cursor-pointer"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>
        <button
          type="button"
          disabled={batchBusy || totalUnstaged === 0}
          onClick={() => void handleStageAll()}
          className="rw-btn rw-btn-ghost p-1"
          title="全部勾选加入待提交"
        >
          <CheckCheck className="w-3.5 h-3.5 text-[var(--status-ok)]" />
        </button>
        <button
          type="button"
          disabled={batchBusy || totalStaged === 0}
          onClick={() => void handleUnstageAll()}
          className="rw-btn rw-btn-ghost p-1"
          title="全部取消勾选"
        >
          <RotateCcw className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={() => void onAfterGitMutation()}
          className="rw-btn rw-btn-ghost p-1"
          title="刷新工作区变更状态"
        >
          <RefreshCw className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Conflict Alert Banner (Only when conflicts exist) */}
      {conflictedFiles.length > 0 && (
        <button
          type="button"
          onClick={onOpenConflicts}
          className="mx-2 mt-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] border flex items-center justify-between gap-1.5 text-left cursor-pointer shrink-0"
          style={{
            backgroundColor: "var(--status-err-soft)",
            borderColor: "var(--status-err)",
            color: "var(--status-err)",
          }}
        >
          <span className="flex items-center gap-1.5 text-footnote font-semibold">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span>{conflictedFiles.length} 个合并冲突待解决</span>
          </span>
          <span className="text-caption underline shrink-0">去解决</span>
        </button>
      )}

      {/* Scrollable File Lists */}
      <div className="flex-1 min-h-0 overflow-y-auto rw-scroll px-1.5 py-2 space-y-3">
        {files.length === 0 ? (
          <div className="py-10 px-3 text-center space-y-1.5">
            <GitCommitHorizontal className="w-5 h-5 mx-auto text-[var(--text-muted)]" />
            <div className="text-footnote font-medium text-[var(--text-secondary)]">
              工作区干净，暂无未提交改动
            </div>
            <div className="text-caption text-[var(--text-muted)]">
              编辑保存代码后，修改的文件会自动出现在这里；右键任意文件可查看历史、Blame、贮藏或复制路径。
            </div>
          </div>
        ) : (
          <>
            {stagedFiles.length > 0 && (
              <div className="space-y-0.5">
                <div className="px-1.5 py-0.5 flex items-center justify-between text-caption font-semibold text-[var(--status-ok)]">
                  <span>待提交（已勾选）</span>
                  <span className="font-mono-code tabular-nums">{stagedFiles.length}</span>
                </div>
                {stagedFiles.map((f) => renderFileRow(f, true))}
              </div>
            )}

            {unstagedFiles.length > 0 && (
              <div className="space-y-0.5">
                <div className="px-1.5 py-0.5 flex items-center justify-between text-caption font-semibold text-[var(--text-muted)]">
                  <span>更改（未暂存）</span>
                  <span className="font-mono-code tabular-nums">{unstagedFiles.length}</span>
                </div>
                {unstagedFiles.map((f) => renderFileRow(f, false))}
              </div>
            )}
          </>
        )}
      </div>

      {/* Fixed Bottom Commit Box */}
      <div
        className="p-2.5 border-t space-y-2 shrink-0"
        style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center justify-between gap-1.5">
          <label className="flex items-center gap-1.5 text-caption text-[var(--text-muted)] cursor-pointer select-none">
            <input
              type="checkbox"
              checked={amendMode}
              onChange={(e) => handleToggleAmend(e.target.checked)}
            />
            <span>修改上次提交 (Amend)</span>
          </label>
          <button
            type="button"
            disabled={generatingAi || files.length === 0}
            onClick={() => void handleGenerateAiMessage()}
            className="rw-btn py-0.5 px-2 text-caption"
            title="根据当前代码改动用 AI 自动生成规范提交信息"
          >
            <Sparkles className="w-3 h-3 text-[var(--accent-primary)]" />
            <span>{generatingAi ? "生成中..." : "AI 写说明"}</span>
          </button>
        </div>

        <input
          type="text"
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !isImeComposing(e) && canCommit) {
              e.preventDefault();
              void handleCommit(false);
            }
          }}
          placeholder="提交信息（Ctrl+Enter 提交）"
          className="rw-input w-full py-1.5 px-2 text-footnote"
        />

        <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={2}
          placeholder="可选：补充详细改动说明..."
          className="rw-input w-full py-1 px-2 text-footnote resize-none leading-relaxed"
        />

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={!canCommit}
            onClick={() => void handleCommit(false)}
            className="rw-btn rw-btn-primary flex-1 justify-center py-1.5 text-footnote"
          >
            <GitCommitHorizontal className="w-3.5 h-3.5" />
            <span>
              {committing
                ? "提交中..."
                : amendMode
                  ? "修改上次提交"
                  : autoStageAllOnCommit
                    ? `提交 ${totalUnstaged} 个文件`
                    : `提交 ${totalStaged} 个文件`}
            </span>
          </button>

          <button
            type="button"
            disabled={!canCommit}
            onClick={() => void handleCommit(true)}
            className="rw-btn py-1.5 px-2.5 text-footnote"
            title="提交后立即推送到远端分支"
          >
            <CloudUpload className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
            <span>提交并推送</span>
          </button>
        </div>
      </div>

      {/* WINC-STYLE RICH RIGHT-CLICK CONTEXT MENU ON CHANGED FILES */}
      {ctxMenu && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          className="fixed z-50 w-[224px] rounded-[var(--radius-md)] border p-1.5 space-y-0.5 rw-popover text-footnote"
          style={{
            left: ctxMenu.x,
            top: ctxMenu.y,
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-default)",
            boxShadow: "var(--shadow-popover)",
          }}
        >
          <div
            className="px-2 py-1 border-b mb-1 font-mono-code text-micro text-[var(--text-muted)] truncate"
            style={{ borderColor: "var(--border-subtle)" }}
            title={ctxMenu.file.path}
          >
            {ctxMenu.file.path}
          </div>

          <button
            type="button"
            onClick={() => {
              const { file, isStaged } = ctxMenu;
              setCtxMenu(null);
              onOpenWorkingDiff(file.path, isStaged);
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <FileDiff className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />
            <span>查看差异 (Diff)</span>
          </button>

          <button
            type="button"
            onClick={() => {
              const p = ctxMenu.file.path;
              setCtxMenu(null);
              onOpenSourceFile(p);
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <ExternalLink className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
            <span>打开源文件</span>
          </button>

          <button
            type="button"
            onClick={() => {
              const p = ctxMenu.file.path;
              setCtxMenu(null);
              onOpenSourceFile(p, { splitRight: true });
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <SplitSquareHorizontal className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
            <span>在右侧分栏打开源文件</span>
          </button>

          <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />

          <button
            type="button"
            onClick={() => {
              const { file, isStaged } = ctxMenu;
              setCtxMenu(null);
              void handleToggleStage(file.path, isStaged);
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            {ctxMenu.isStaged ? (
              <Minus className="w-3.5 h-3.5 text-[var(--status-warn)]" />
            ) : (
              <Plus className="w-3.5 h-3.5 text-[var(--status-ok)]" />
            )}
            <span>{ctxMenu.isStaged ? "移出待提交区 (Unstage)" : "加入待提交区 (Stage)"}</span>
          </button>

          {!ctxMenu.isStaged && (
            <button
              type="button"
              onClick={() => {
                const p = ctxMenu.file.path;
                setCtxMenu(null);
                setConfirmDiscardPath(p);
              }}
              className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--status-err-soft)] text-[var(--status-err)] flex items-center gap-2 cursor-pointer"
            >
              <Undo2 className="w-3.5 h-3.5" />
              <span>还原此文件修改 (Discard)</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              const p = ctxMenu.file.path;
              setCtxMenu(null);
              void handleStashSingleFile(p);
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <Archive className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
            <span>仅贮藏此文件 (Stash)</span>
          </button>

          {onOpenFileHistory && (
            <>
              <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />
              <button
                type="button"
                onClick={() => {
                  const p = ctxMenu.file.path;
                  setCtxMenu(null);
                  onOpenFileHistory(p, "history");
                }}
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <History className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
                <span>查看文件提交历史</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const p = ctxMenu.file.path;
                  setCtxMenu(null);
                  onOpenFileHistory(p, "blame");
                }}
                className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
              >
                <ListTree className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
                <span>逐行追溯 (Blame)</span>
              </button>
            </>
          )}

          <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />

          <button
            type="button"
            onClick={() => {
              const p = ctxMenu.file.path;
              setCtxMenu(null);
              void handleAddIgnore(p, false);
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <EyeOff className="w-3.5 h-3.5 text-[var(--text-muted)]" />
            <span>添加到 .gitignore</span>
          </button>

          <button
            type="button"
            onClick={() => {
              const p = ctxMenu.file.path;
              setCtxMenu(null);
              void handleAddIgnore(p, true);
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <EyeOff className="w-3.5 h-3.5 text-[var(--text-muted)]" />
            <span>添加到本地排除 (exclude)</span>
          </button>

          <button
            type="button"
            onClick={() => {
              const p = ctxMenu.file.path;
              setCtxMenu(null);
              void navigator.clipboard.writeText(p).catch(() => {});
              onNotify("info", "已复制相对路径", p);
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <Copy className="w-3.5 h-3.5 text-[var(--text-muted)]" />
            <span>复制相对路径</span>
          </button>

          <button
            type="button"
            onClick={() => {
              const sep = workspacePath.includes("\\") ? "\\" : "/";
              const abs = `${workspacePath.replace(/[\\/]+$/, "")}${sep}${ctxMenu.file.path.replace(/[\\/]/g, sep)}`;
              setCtxMenu(null);
              void navigator.clipboard.writeText(abs).catch(() => {});
              onNotify("info", "已复制绝对路径", abs);
            }}
            className="w-full text-left px-2 py-1.5 rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
          >
            <Copy className="w-3.5 h-3.5 text-[var(--text-muted)]" />
            <span>复制绝对路径</span>
          </button>
        </div>
      )}
    </div>
  );
}
