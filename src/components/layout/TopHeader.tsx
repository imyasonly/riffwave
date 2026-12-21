import { useState } from "react";
import {
  ChevronDown,
  FolderOpen,
  History,
  Moon,
  Search,
  ShieldCheck,
  Sparkles,
  Sun,
  Terminal,
} from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";

export function TopHeader() {
  const {
    workspacePath,
    setWorkspacePath,
    pickWorkspace,
    mode,
    setMode,
    theme,
    toggleTheme,
    gatewayStatus,
    checkpoints,
    createQuickCheckpoint,
    setCheckpointDrawerOpen,
    setCommandPaletteOpen,
    setActiveTab,
  } = useWorkbench();

  const [pathPopoverOpen, setPathPopoverOpen] = useState(false);
  const [draftPath, setDraftPath] = useState(workspacePath);
  const [savingSnap, setSavingSnap] = useState(false);

  const projectName = workspacePath.split(/[\\/]/).filter(Boolean).pop() || "riffwave-desktop";

  const handleQuickSnapshot = async () => {
    setSavingSnap(true);
    try {
      await createQuickCheckpoint();
    } finally {
      setSavingSnap(false);
    }
  };

  return (
    <header
      className="h-[46px] shrink-0 flex items-center justify-between px-3 border-b select-none relative z-30"
      style={{
        backgroundColor: "var(--bg-rail)",
        borderColor: "var(--border-subtle)",
      }}
      data-tauri-drag-region
    >
      {/* Left: Brand Emblem + Project Picker */}
      <div className="flex items-center gap-2.5 min-w-0">
        <div className="flex items-center gap-2 pr-1">
          <img
            src="/riffwave-icon.png"
            alt="RiffWave Logo"
            className="w-6 h-6 rounded-[6px] shrink-0 shadow-sm"
          />
          <span className="font-semibold text-[13.5px] tracking-tight text-[var(--text-primary)]">
            RiffWave
          </span>
        </div>

        <div className="relative">
          <button
            type="button"
            onClick={() => {
              setDraftPath(workspacePath);
              setPathPopoverOpen((v) => !v);
            }}
            className="flex items-center gap-1.5 h-7 px-2.5 rounded-[7px] border text-[12px] font-medium transition-colors cursor-pointer"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-default)",
              color: "var(--text-primary)",
            }}
            title={workspacePath}
            aria-label="切换项目目录"
          >
            <FolderOpen className="w-3.5 h-3.5 text-[var(--accent-cyan)] shrink-0" />
            <span className="max-w-[170px] truncate">{projectName}</span>
            <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
          </button>

          {pathPopoverOpen && (
            <div
              className="absolute left-0 top-9 w-[380px] rounded-xl p-3 border z-50"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-default)",
                boxShadow: "var(--shadow-popover)",
              }}
            >
              <div className="flex items-center justify-between mb-2">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  当前工作区路径
                </span>
                <button
                  type="button"
                  onClick={async () => {
                    await pickWorkspace();
                    setPathPopoverOpen(false);
                  }}
                  className="rw-btn text-[11px] py-1 px-2"
                >
                  <FolderOpen className="w-3 h-3" />
                  浏览文件夹
                </button>
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  setWorkspacePath(draftPath);
                  setPathPopoverOpen(false);
                }}
                className="flex gap-1.5"
              >
                <input
                  type="text"
                  value={draftPath}
                  onChange={(e) => setDraftPath(e.target.value)}
                  className="rw-input flex-1 font-mono-code text-[11.5px]"
                  placeholder="输入本地项目路径..."
                  aria-label="工作区路径输入框"
                />
                <button type="submit" className="rw-btn rw-btn-primary text-[11.5px]">
                  切换
                </button>
              </form>
            </div>
          )}
        </div>
      </div>

      {/* Center: Vibe / Pro Mode Segmented Switch */}
      <div
        className="flex items-center p-0.5 rounded-[8px] border"
        style={{
          backgroundColor: "var(--bg-inset)",
          borderColor: "var(--border-default)",
        }}
        role="group"
        aria-label="工作台模式切换"
      >
        <button
          type="button"
          onClick={() => setMode("vibe")}
          className="flex items-center gap-1.5 px-3 py-1 rounded-[6px] text-[12px] font-medium transition-all cursor-pointer"
          style={
            mode === "vibe"
              ? {
                  backgroundColor: "var(--accent-cyan-soft)",
                  color: "var(--accent-cyan)",
                  boxShadow: "inset 0 0 0 1px rgba(56, 189, 248, 0.35)",
                }
              : { color: "var(--text-muted)" }
          }
          title="Vibe 模式：聚焦安全一键操作、隐藏复杂 Git 底层参数"
        >
          <Sparkles className="w-3 h-3" />
          Vibe
        </button>
        <button
          type="button"
          onClick={() => setMode("pro")}
          className="flex items-center gap-1.5 px-3 py-1 rounded-[6px] text-[12px] font-semibold transition-all cursor-pointer"
          style={
            mode === "pro"
              ? {
                  backgroundColor: "var(--accent-orange-soft)",
                  color: "var(--accent-orange)",
                  boxShadow: "inset 0 0 0 1px rgba(249, 115, 22, 0.38)",
                }
              : { color: "var(--text-muted)" }
          }
          title="Pro 模式：解锁 Rebased 级提交图谱、Hunk 级暂存、交互式 Rebase 与全量调试"
        >
          <Terminal className="w-3 h-3" />
          Pro
        </button>
      </div>

      {/* Right: Shadow Checkpoint + Harness Gateway Pill + Quick Search + Theme Toggle */}
      <div className="flex items-center gap-2">
        {/* Split Shadow Checkpoint Button */}
        <div className="flex items-center rounded-[7px] overflow-hidden border" style={{ borderColor: "rgba(16, 185, 129, 0.36)" }}>
          <button
            type="button"
            onClick={handleQuickSnapshot}
            disabled={savingSnap}
            className="flex items-center gap-1.5 h-7 px-2.5 text-[12px] font-medium transition-colors cursor-pointer"
            style={{
              backgroundColor: "var(--accent-teal-soft)",
              color: "var(--accent-teal)",
            }}
            title="一键创建零污染 Shadow Checkpoint 安全存档（不修改 HEAD 与暂存区）"
          >
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
            <span>{savingSnap ? "存档中..." : "安全存档"}</span>
          </button>
          <button
            type="button"
            onClick={() => setCheckpointDrawerOpen(true)}
            className="flex items-center gap-1 h-7 px-2 border-l text-[11px] font-mono-code transition-colors cursor-pointer hover:brightness-110"
            style={{
              backgroundColor: "var(--accent-teal-soft)",
              borderColor: "rgba(16, 185, 129, 0.25)",
              color: "var(--accent-teal)",
            }}
            title="打开 Shadow Checkpoint 时光机抽屉"
            aria-label="打开安全存档时光机"
          >
            <History className="w-3 h-3" />
            <span>{checkpoints.length}</span>
          </button>
        </div>

        {/* Active AI Harness Gateway Pill */}
        <button
          type="button"
          onClick={() => setActiveTab("ai")}
          className="flex items-center gap-1.5 h-7 px-2.5 rounded-[7px] border text-[11.5px] font-mono-code transition-colors cursor-pointer"
          style={{
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-default)",
            color: "var(--text-secondary)",
          }}
          title="查看本地多协议 AI Harness 网关状态"
        >
          <span
            className={`w-2 h-2 rounded-full ${gatewayStatus?.running ? "rw-pulse" : ""}`}
            style={{
              backgroundColor: gatewayStatus?.running ? "var(--status-ok)" : "var(--status-warn)",
            }}
          />
          <span>Harness :{gatewayStatus?.port ?? 17425}</span>
        </button>

        {/* Quick Command Palette Trigger */}
        <button
          type="button"
          onClick={() => setCommandPaletteOpen(true)}
          className="hidden md:flex items-center justify-between gap-4 h-7 px-2.5 rounded-[7px] border text-[11.5px] transition-colors cursor-pointer"
          style={{
            backgroundColor: "var(--bg-inset)",
            borderColor: "var(--border-subtle)",
            color: "var(--text-muted)",
          }}
          aria-label="打开命令面板"
        >
          <span className="flex items-center gap-1.5">
            <Search className="w-3 h-3" />
            <span>命令 / 搜索</span>
          </span>
          <kbd
            className="text-[10px] font-mono-code px-1 rounded"
            style={{
              backgroundColor: "var(--bg-hover)",
              color: "var(--text-secondary)",
            }}
          >
            Ctrl K
          </kbd>
        </button>

        {/* Light / Dark Theme Toggle */}
        <button
          type="button"
          onClick={toggleTheme}
          className="w-7 h-7 flex items-center justify-center rounded-[7px] border transition-colors cursor-pointer"
          style={{
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-default)",
            color: "var(--text-secondary)",
          }}
          title={theme === "dark" ? "切换为浅色主题" : "切换为黑曜石深色主题"}
          aria-label="切换明暗主题"
        >
          {theme === "dark" ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
        </button>
      </div>
    </header>
  );
}
