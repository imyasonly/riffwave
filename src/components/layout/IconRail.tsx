import {
  Code2,
  GitBranch,
  History,
  Rocket,
  SlidersHorizontal,
  TerminalSquare,
} from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import type { WorkspaceId } from "@/types/riffwave";

interface NavItem {
  id: WorkspaceId;
  label: string;
  shortLabel: string;
  shortcut: string;
  icon: typeof SlidersHorizontal;
}

const NAV_ITEMS: NavItem[] = [
  { id: "ai", label: "AI 对话与 Harness", shortLabel: "AI Studio", shortcut: "Alt+1", icon: SlidersHorizontal },
  { id: "code", label: "代码与大文件审阅", shortLabel: "Code", shortcut: "Alt+2", icon: Code2 },
  { id: "git", label: "Rebased 级专业 Git", shortLabel: "Git Pro", shortcut: "Alt+3", icon: GitBranch },
  { id: "api", label: "专业接口调试器", shortLabel: "API Lab", shortcut: "Alt+4", icon: TerminalSquare },
  { id: "ops", label: "服务器发布与监控", shortLabel: "Deploy", shortcut: "Alt+5", icon: Rocket },
];

export function IconRail() {
  const { activeTab, setActiveTab, gitStatus, activeDiagnostic, setCheckpointDrawerOpen, checkpoints } =
    useWorkbench();

  return (
    <aside
      className="w-[66px] shrink-0 flex flex-col items-center justify-between py-2.5 border-r select-none"
      style={{
        backgroundColor: "var(--bg-rail)",
        borderColor: "var(--border-subtle)",
      }}
      aria-label="工作区导航"
    >
      <nav className="flex flex-col items-center gap-1.5 w-full px-1">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const isActive = activeTab === item.id;
          const badgeCount =
            item.id === "git"
              ? gitStatus?.files.length ?? 0
              : item.id === "ai" && activeDiagnostic
                ? 1
                : 0;
          const hasConflict = item.id === "git" && (gitStatus?.conflictCount ?? 0) > 0;

          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveTab(item.id)}
              title={`${item.label} (${item.shortcut})`}
              aria-label={item.label}
              aria-current={isActive ? "page" : undefined}
              className="relative w-full py-2 px-1 rounded-[8px] flex flex-col items-center justify-center gap-1 transition-colors cursor-pointer group"
              style={
                isActive
                  ? {
                      backgroundColor: "var(--accent-orange-soft)",
                      color: "var(--accent-orange)",
                    }
                  : { color: "var(--text-muted)" }
              }
            >
              {/* Crisp Warm Rust-Orange Active Edge Indicator */}
              {isActive && (
                <span
                  className="absolute left-0 top-1.5 bottom-1.5 w-[3px] rounded-r-full"
                  style={{ backgroundColor: "var(--accent-orange)" }}
                />
              )}

              <div className="relative">
                <Icon
                  className={`w-[18px] h-[18px] transition-colors ${
                    isActive ? "text-[var(--accent-orange)]" : "group-hover:text-[var(--text-primary)]"
                  }`}
                />
                {badgeCount > 0 && (
                  <span
                    className="absolute -top-1.5 -right-2.5 min-w-[15px] h-[15px] px-1 rounded-full flex items-center justify-center text-[9.5px] font-bold font-mono-code leading-none"
                    style={{
                      backgroundColor:
                        hasConflict || item.id === "ai" ? "var(--accent-orange)" : "var(--accent-cyan)",
                      color: "#090d14",
                    }}
                  >
                    {badgeCount > 99 ? "99" : badgeCount}
                  </span>
                )}
              </div>

              <span
                className={`text-[10px] leading-tight tracking-tight truncate max-w-full ${
                  isActive
                    ? "font-semibold text-[var(--text-primary)]"
                    : "font-medium group-hover:text-[var(--text-secondary)]"
                }`}
              >
                {item.shortLabel}
              </span>
            </button>
          );
        })}
      </nav>

      {/* Bottom Quick Utility: Time Machine */}
      <div className="flex flex-col items-center gap-1.5 w-full px-1">
        <button
          type="button"
          onClick={() => setCheckpointDrawerOpen(true)}
          className="w-full py-2 px-1 rounded-[8px] flex flex-col items-center justify-center gap-1 text-[var(--text-muted)] hover:text-[var(--accent-teal)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
          title={`Shadow Checkpoints 时光机（${checkpoints.length} 个快照）`}
          aria-label="打开安全存档时光机"
        >
          <History className="w-[17px] h-[17px]" />
          <span className="text-[9.5px] font-medium">时光机</span>
        </button>
      </div>
    </aside>
  );
}
