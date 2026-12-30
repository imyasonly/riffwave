import { useState } from "react";
import {
  FolderOpen,
  GitBranch,
  GitMerge,
  Layers,
  ListOrdered,
  Plus,
  RefreshCw,
  Terminal,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { useWorkbench } from "@/context/WorkbenchContext";

interface GitEmptyStateProps {
  refreshing: boolean;
  onRefresh: () => void;
  onInitRepo?: () => Promise<void>;
}

export function GitEmptyState({ refreshing, onRefresh, onInitRepo }: GitEmptyStateProps) {
  const { workspacePath, isTauri, pickWorkspace, setLaunchpadOpen } = useWorkbench();
  const { tr } = useI18n();
  const [initializing, setInitializing] = useState(false);

  const capabilities = [
    {
      icon: Layers,
      title: tr("工作区与 Hunk 级暂存", "Working Tree & Hunk Staging"),
      desc: tr("精准拆分代码块暂存、Amend 追加提交与 AI Diff 审查", "Stage individual hunks or lines, amend commits, and review diffs with AI"),
    },
    {
      icon: GitBranch,
      title: tr("多轨 SVG 提交图谱", "Multi-Lane Commit Graph"),
      desc: tr("按 SHA、作者或说明检索提交历史与检视变更文件", "Search commit history by SHA, author, or message and inspect changed files"),
    },
    {
      icon: GitMerge,
      title: tr("3-Way 冲突消解", "3-Way Conflict Solver"),
      desc: tr("Ours / Base / Theirs 三方对照，一键移交 AI 辅助融合", "Compare Ours, Base, and Theirs side-by-side with one-click AI merge help"),
    },
    {
      icon: ListOrdered,
      title: tr("交互式 Rebase 与安全存档", "Interactive Rebase & Checkpoints"),
      desc: tr("可视化编排 Pick / Reword / Squash / Drop，自动存档护航", "Visually reorder Pick / Reword / Squash / Drop protected by auto-checkpoints"),
    },
  ];

  return (
    <div
      className="flex-1 min-h-0 overflow-y-auto rw-scroll flex items-center justify-center p-6"
      style={{ backgroundColor: "var(--bg-canvas)" }}
    >
      <div
        className="w-full max-w-[600px] rounded-[var(--radius-lg)] border p-6 space-y-5"
        style={{
          backgroundColor: "var(--bg-elevated)",
          borderColor: "var(--border-subtle)",
          boxShadow: "var(--shadow-card)",
        }}
      >
        {/* Top Status Header */}
        <div className="flex items-start gap-3.5">
          <div
            className="w-11 h-11 rounded-[var(--radius-md)] border flex items-center justify-center shrink-0"
            style={{
              backgroundColor: "var(--bg-panel)",
              borderColor: "var(--border-default)",
            }}
          >
            <GitBranch className="w-5 h-5 text-[var(--accent-primary)]" />
          </div>

          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-title font-semibold text-[var(--text-primary)] m-0">
                {isTauri
                  ? tr("当前目录未检测到 Git 仓库", "No Git Repository Detected")
                  : tr("Git Pro 需要 Tauri 原生桌面端引擎", "Git Pro Requires the Tauri Desktop Engine")}
              </h2>
              <span
                className="rw-badge font-mono-code"
                style={{
                  backgroundColor: isTauri ? "var(--status-warn-soft)" : "var(--bg-inset)",
                  color: isTauri ? "var(--status-warn)" : "var(--text-secondary)",
                }}
              >
                {isTauri ? tr("非 Git 目录", "Not a Git Repo") : "Web Preview"}
              </span>
            </div>

            <p className="text-body-sm text-[var(--text-secondary)] leading-relaxed m-0">
              {isTauri ? (
                <>
                  RiffWave <code className="font-mono-code px-1 py-0.5 rounded bg-[var(--inline-code-bg)] text-[var(--inline-code-fg)]">core-git</code>
                  {tr("（混合 ", " (hybrid ")}
                  <code className="font-mono-code px-1 py-0.5 rounded bg-[var(--inline-code-bg)] text-[var(--inline-code-fg)]">gix</code>
                  {tr(" + 系统 ", " + system ")}
                  <code className="font-mono-code px-1 py-0.5 rounded bg-[var(--inline-code-bg)] text-[var(--inline-code-fg)]">git</code>
                  {tr(" CLI）未在当前工作区发现 ", " CLI) found no ")}
                  <code className="font-mono-code px-1 py-0.5 rounded bg-[var(--inline-code-bg)] text-[var(--inline-code-fg)]">.git</code>
                  {tr(" 元数据。请打开一个本地 Git 仓库，或在终端初始化仓库后点击刷新。", " metadata in the current workspace. Open a local Git repository, or initialize one in your terminal and refresh.")}
                </>
              ) : (
                <>
                  {tr("浏览器预览环境无法直接访问本地磁盘与 ", "Browser preview cannot access local disks or ")}
                  <code className="font-mono-code px-1 py-0.5 rounded bg-[var(--inline-code-bg)] text-[var(--inline-code-fg)]">.git</code>
                  {tr(" 索引。请在桌面端通过 ", " indexes. Launch the Rust ")}
                  <code className="font-mono-code px-1.5 py-0.5 rounded bg-[var(--inline-code-bg)] text-[var(--inline-code-fg)]">
                    pnpm tauri dev
                  </code>
                  {tr(" 启动 Rust ", " desktop app with ")}
                  <code className="font-mono-code px-1 py-0.5 rounded bg-[var(--inline-code-bg)] text-[var(--inline-code-fg)]">core-git</code>
                  {tr(" 引擎（混合 ", " (hybrid ")}
                  <code className="font-mono-code px-1 py-0.5 rounded bg-[var(--inline-code-bg)] text-[var(--inline-code-fg)]">gix</code>
                  {tr(" + 系统 ", " + system ")}
                  <code className="font-mono-code px-1 py-0.5 rounded bg-[var(--inline-code-bg)] text-[var(--inline-code-fg)]">git</code>
                  {tr(" CLI），并打开本地 Git 仓库。", " CLI) and open a local Git repository.")}
                </>
              )}
            </p>
          </div>
        </div>

        {/* Workspace Path Pill */}
        {workspacePath && (
          <div
            className="rounded-[var(--radius-sm)] border px-3 py-2 flex items-center justify-between gap-2 text-footnote"
            style={{
              backgroundColor: "var(--bg-inset)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <span className="text-[var(--text-muted)] shrink-0">{tr("当前工作区", "Workspace")}</span>
            <span
              className="font-mono-code text-[var(--text-primary)] truncate selectable"
              title={workspacePath}
            >
              {workspacePath}
            </span>
          </div>
        )}

        {/* Action Row */}
        <div className="flex items-center gap-2 flex-wrap">
          {isTauri && workspacePath && onInitRepo && (
            <button
              type="button"
              disabled={initializing}
              onClick={() => {
                setInitializing(true);
                void onInitRepo().finally(() => setInitializing(false));
              }}
              className="rw-btn rw-btn-primary"
            >
              <Plus className="w-3.5 h-3.5" />
              {initializing
                ? tr("初始化中...", "Initializing...")
                : tr("在此目录初始化 Git 仓库 (git init)", "Initialize Git Repository (git init)")}
            </button>
          )}

          <button
            type="button"
            onClick={onRefresh}
            disabled={refreshing}
            className={isTauri && workspacePath && onInitRepo ? "rw-btn" : "rw-btn rw-btn-primary"}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? "animate-spin" : ""}`} />
            {refreshing ? tr("检测中...", "Checking...") : tr("重新检测仓库", "Rescan Repository")}
          </button>

          {isTauri ? (
            <button
              type="button"
              onClick={() => void pickWorkspace()}
              className="rw-btn"
            >
              <FolderOpen className="w-3.5 h-3.5" />
              {tr("切换其他本地仓库", "Open Another Repository")}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setLaunchpadOpen(true)}
              className="rw-btn"
            >
              <FolderOpen className="w-3.5 h-3.5" />
              {tr("管理工作区目录", "Manage Workspaces")}
            </button>
          )}
        </div>

        {/* Mode Capability Summary */}
        <div
          className="pt-4 border-t space-y-2.5"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-footnote font-semibold text-[var(--text-secondary)] flex items-center gap-1.5">
              <Terminal className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
              {tr("Git 工作台已就绪能力", "Git Pro Capabilities")}
            </span>
            <span className="text-caption font-mono-code text-[var(--text-muted)]">
              core-git · gix + git CLI
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {capabilities.map((cap) => {
              const Icon = cap.icon;
              return (
                <div
                  key={cap.title}
                  className="rounded-[var(--radius-sm)] border p-2.5 flex items-start gap-2.5"
                  style={{
                    backgroundColor: "var(--bg-panel)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <Icon className="w-3.5 h-3.5 text-[var(--accent-primary)] mt-0.5 shrink-0" />
                  <div className="min-w-0 space-y-0.5">
                    <div className="text-footnote font-medium text-[var(--text-primary)]">
                      {cap.title}
                    </div>
                    <div className="text-caption text-[var(--text-muted)] leading-snug">
                      {cap.desc}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
