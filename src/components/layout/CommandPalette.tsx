import { useMemo, useState } from "react";
import {
  Code2,
  GitBranch,
  History,
  Moon,
  Rocket,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Sun,
  TerminalSquare,
} from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";

export function CommandPalette() {
  const {
    commandPaletteOpen,
    setCommandPaletteOpen,
    setActiveTab,
    mode,
    setMode,
    theme,
    toggleTheme,
    createQuickCheckpoint,
    setCheckpointDrawerOpen,
  } = useWorkbench();

  const [query, setQuery] = useState("");

  const commands = useMemo(
    () => [
      { id: "go-ai", label: "前往 AI Studio（对话与本地多协议网关）", icon: SlidersHorizontal, run: () => setActiveTab("ai") },
      { id: "go-code", label: "前往 Code & Diff（大文件审阅与词级比对）", icon: Code2, run: () => setActiveTab("code") },
      { id: "go-git", label: "前往 Git Pro（提交图谱、3-Way 合并与 Rebase）", icon: GitBranch, run: () => setActiveTab("git") },
      { id: "go-api", label: "前往 API Lab（接口调试与项目路由扫描）", icon: TerminalSquare, run: () => setActiveTab("api") },
      { id: "go-ops", label: "前往 Deploy & Ops（服务器监控、日志与 SFTP）", icon: Rocket, run: () => setActiveTab("ops") },
      { id: "snap", label: "立即创建 Shadow Checkpoint 安全存档", icon: ShieldCheck, run: () => void createQuickCheckpoint() },
      { id: "history", label: "打开 Shadow Checkpoints 时光机抽屉", icon: History, run: () => setCheckpointDrawerOpen(true) },
      {
        id: "mode",
        label: mode === "pro" ? "切换为 Vibe 极简安全模式" : "切换为 Pro 专家模式",
        icon: Sparkles,
        run: () => setMode(mode === "pro" ? "vibe" : "pro"),
      },
      {
        id: "theme",
        label: theme === "dark" ? "切换为浅色主题" : "切换为深色黑曜石主题",
        icon: theme === "dark" ? Sun : Moon,
        run: () => toggleTheme(),
      },
    ],
    [createQuickCheckpoint, mode, setActiveTab, setCheckpointDrawerOpen, setMode, theme, toggleTheme]
  );

  if (!commandPaletteOpen) return null;

  const filtered = commands.filter((c) => c.label.toLowerCase().includes(query.trim().toLowerCase()));

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[14vh] bg-black/55 backdrop-blur-[2px]"
      onClick={() => setCommandPaletteOpen(false)}
    >
      <div
        className="w-[520px] max-w-[92vw] rounded-xl border overflow-hidden"
        style={{
          backgroundColor: "var(--bg-elevated)",
          borderColor: "var(--border-default)",
          boxShadow: "var(--shadow-popover)",
        }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="快捷命令面板"
      >
        <div className="flex items-center gap-2.5 px-3.5 py-2.5 border-b" style={{ borderColor: "var(--border-subtle)" }}>
          <Search className="w-4 h-4 text-[var(--accent-cyan)]" />
          <input
            autoFocus
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="输入工作区、Git 操作、存档或主题切换..."
            className="flex-1 bg-transparent border-0 text-[13px] text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
          />
          <kbd className="text-[10px] font-mono-code px-1.5 py-0.5 rounded bg-[var(--bg-hover)] text-[var(--text-muted)]">
            ESC
          </kbd>
        </div>

        <div className="max-h-[320px] overflow-y-auto p-1.5">
          {filtered.map((cmd) => {
            const Icon = cmd.icon;
            return (
              <button
                key={cmd.id}
                type="button"
                onClick={() => {
                  cmd.run();
                  setCommandPaletteOpen(false);
                  setQuery("");
                }}
                className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-left text-[12.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
              >
                <Icon className="w-3.5 h-3.5 text-[var(--accent-orange)] shrink-0" />
                <span>{cmd.label}</span>
              </button>
            );
          })}
          {filtered.length === 0 && (
            <div className="py-6 text-center text-[12px] text-[var(--text-muted)]">无匹配命令</div>
          )}
        </div>
      </div>
    </div>
  );
}
