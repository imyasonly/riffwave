import {
  Code2,
  MessageSquare,
  Rocket,
  Settings,
  TerminalSquare,
} from "lucide-react";
import { Tooltip } from "@/components/ui";
import { useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
import type { WorkspaceId } from "@/types/riffwave";

interface NavItem {
  id: WorkspaceId;
  labelZh: string;
  labelEn: string;
  shortLabel: string;
  shortcut: string;
  icon: typeof MessageSquare;
}

const NAV_ITEMS: NavItem[] = [
  { id: "ai", labelZh: "AI Studio · 多会话与路由", labelEn: "AI Studio · Threads & Routing", shortLabel: "AI", shortcut: "Alt+1", icon: MessageSquare },
  { id: "code", labelZh: "Code & Git · 文件、Diff 与版本管理", labelEn: "Code & Git · Files, Diff & History", shortLabel: "Code", shortcut: "Alt+2", icon: Code2 },
  { id: "api", labelZh: "API Lab · 原生接口调试", labelEn: "API Lab · Native HTTP Client", shortLabel: "API", shortcut: "Alt+3", icon: TerminalSquare },
  { id: "ops", labelZh: "Deploy & Ops · 发布监控", labelEn: "Deploy & Ops · Servers & Logs", shortLabel: "Ops", shortcut: "Alt+4", icon: Rocket },
];

export function IconRail() {
  const {
    activeTab,
    setActiveTab,
    launchpadOpen,
    gitStatus,
    activeDiagnostic,
    openSettings,
    settingsOpen,
  } = useWorkbench();
  const { tr } = useI18n();

  const activeIndex = launchpadOpen
    ? -1
    : NAV_ITEMS.findIndex(
        (item) => activeTab === item.id || (item.id === "code" && activeTab === "git")
      );

  const ITEM_HEIGHT = 48;
  const ITEM_GAP = 4;

  return (
    <aside
      className="w-[56px] shrink-0 flex flex-col items-center justify-between py-2.5 border-r select-none"
      style={{
        backgroundColor: "var(--bg-rail)",
        borderColor: "var(--border-subtle)",
      }}
      aria-label="主模块导航"
    >
      <nav className="relative flex flex-col items-center gap-1 w-full px-1.5">
        {/* Single sliding spring indicator */}
        <span
          aria-hidden="true"
          className="rw-rail-indicator"
          style={{
            height: `${ITEM_HEIGHT}px`,
            transform: `translateY(${Math.max(0, activeIndex) * (ITEM_HEIGHT + ITEM_GAP)}px)`,
            opacity: activeIndex >= 0 ? 1 : 0,
          }}
        />
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const isActive =
            !launchpadOpen &&
            (activeTab === item.id || (item.id === "code" && activeTab === "git"));
          const badgeCount =
            item.id === "code"
              ? gitStatus?.files.length ?? 0
              : item.id === "ai" && activeDiagnostic
                ? 1
                : 0;
          const hasConflict = item.id === "code" && (gitStatus?.conflictCount ?? 0) > 0;

          const label = tr(item.labelZh, item.labelEn);
          return (
            <Tooltip key={item.id} label={label} shortcut={item.shortcut} side="right" className="w-full">
              <button
                type="button"
                onClick={() => setActiveTab(item.id)}
                aria-label={label}
                aria-current={isActive ? "page" : undefined}
                className="relative z-10 w-full h-[48px] rounded-[var(--radius-sm)] flex flex-col items-center justify-center gap-1 transition-colors cursor-pointer"
                style={{
                  color: isActive ? "var(--text-primary)" : "var(--text-muted)",
                }}
              >
                <div className="relative">
                  <Icon
                    className="w-[17px] h-[17px] transition-colors"
                    style={{ color: isActive ? "var(--accent-primary)" : "currentColor" }}
                  />
                  {badgeCount > 0 && (
                    <span
                      className="absolute -top-1.5 -right-2 min-w-[14px] h-[14px] px-1 rounded-full flex items-center justify-center text-micro font-semibold font-mono-code leading-none"
                      style={{
                        backgroundColor:
                          hasConflict || item.id === "ai" ? "var(--accent-primary)" : "var(--bg-active)",
                        color:
                          hasConflict || item.id === "ai" ? "var(--accent-fg)" : "var(--text-primary)",
                      }}
                    >
                      {badgeCount > 99 ? "99" : badgeCount}
                    </span>
                  )}
                </div>
                <span
                  className="text-micro leading-none tracking-tight"
                  style={{ fontWeight: isActive ? 600 : 500 }}
                >
                  {item.shortLabel}
                </span>
              </button>
            </Tooltip>
          );
        })}
      </nav>

      {/* Bottom Utility: Settings (Launchpad lives in TopHeader brand button to avoid duplication) */}
      <div className="flex flex-col items-center gap-1 w-full px-1.5">
        <Tooltip label={tr("设置中心 · 主题、语言、字体与快捷键", "Settings · Theme, language, fonts & keymap")} shortcut="Ctrl+," side="right" className="w-full">
          <button
            type="button"
            onClick={() => openSettings("appearance")}
            aria-label={tr("打开设置中心", "Open Settings")}
            className="w-full h-[46px] rounded-[var(--radius-sm)] flex flex-col items-center justify-center gap-1 transition-colors cursor-pointer border"
            style={
              settingsOpen
                ? {
                    backgroundColor: "var(--bg-selected)",
                    borderColor: "var(--border-default)",
                    color: "var(--accent-primary)",
                  }
                : {
                    backgroundColor: "transparent",
                    borderColor: "transparent",
                    color: "var(--text-muted)",
                  }
            }
          >
            <Settings className="w-[16px] h-[16px]" />
            <span className="text-micro font-medium leading-none">{tr("设置", "Settings")}</span>
          </button>
        </Tooltip>
      </div>
    </aside>
  );
}
