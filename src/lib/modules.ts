import {
  Code2,
  Database,
  MessageSquare,
  Rocket,
  TerminalSquare,
  type LucideIcon,
} from "lucide-react";
import type { KeymapActionId } from "@/lib/keymap";
import type { WorkspaceId } from "@/types/riffwave";

export type RailModuleId = "ai" | "code" | "api" | "ops" | "db";

export const ALL_RAIL_MODULES: readonly RailModuleId[] = [
  "ai",
  "code",
  "api",
  "ops",
  "db",
] as const;

export interface RailModuleMeta {
  id: RailModuleId;
  shortLabel: string;
  nameZh: string;
  nameEn: string;
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
  shortcut: string;
  keymapAction: KeymapActionId;
  icon: LucideIcon;
}

export const RAIL_MODULES: readonly RailModuleMeta[] = [
  {
    id: "ai",
    shortLabel: "AI",
    nameZh: "AI Studio",
    nameEn: "AI Studio",
    labelZh: "AI Studio · 多会话与路由",
    labelEn: "AI Studio · Threads & Routing",
    descZh: "多会话对话、模型路由与 Agent 协作",
    descEn: "Multi-thread chat, routing & agent workflows",
    shortcut: "Ctrl+Alt+1",
    keymapAction: "workbench.navAi",
    icon: MessageSquare,
  },
  {
    id: "code",
    shortLabel: "Code",
    nameZh: "Code & Git",
    nameEn: "Code & Git",
    labelZh: "Code & Git · 文件、Diff 与版本管理",
    labelEn: "Code & Git · Files, Diff & History",
    descZh: "代码编辑、词级 Diff 与 Git 提交图谱",
    descEn: "Editor, word-level diff & Git history",
    shortcut: "Ctrl+Alt+2",
    keymapAction: "workbench.navCode",
    icon: Code2,
  },
  {
    id: "api",
    shortLabel: "API",
    nameZh: "API Lab",
    nameEn: "API Lab",
    labelZh: "API Lab · 原生接口调试",
    labelEn: "API Lab · Native HTTP Client",
    descZh: "本地 HTTP 接口调试与路由自动发现",
    descEn: "Native HTTP testing & route discovery",
    shortcut: "Ctrl+Alt+4",
    keymapAction: "workbench.navApi",
    icon: TerminalSquare,
  },
  {
    id: "ops",
    shortLabel: "Ops",
    nameZh: "Deploy & Ops",
    nameEn: "Deploy & Ops",
    labelZh: "Deploy & Ops · 发布监控",
    labelEn: "Deploy & Ops · Servers & Logs",
    descZh: "SSH 主机、SFTP 文件、隧道与日志监控",
    descEn: "SSH hosts, SFTP, tunnels & log tailing",
    shortcut: "Ctrl+Alt+5",
    keymapAction: "workbench.navOps",
    icon: Rocket,
  },
  {
    id: "db",
    shortLabel: "DB",
    nameZh: "DB Studio",
    nameEn: "DB Studio",
    labelZh: "DB Studio · 主流数据库管理",
    labelEn: "DB Studio · Database Manager",
    descZh: "8 大主流数据库查询、浏览与 DB MCP",
    descEn: "8 database engines, browser & DB MCP",
    shortcut: "Ctrl+Alt+6",
    keymapAction: "workbench.navDb",
    icon: Database,
  },
] as const;

const RAIL_MODULE_MAP: Record<RailModuleId, RailModuleMeta> = Object.fromEntries(
  RAIL_MODULES.map((m) => [m.id, m])
) as Record<RailModuleId, RailModuleMeta>;

export function isRailModuleId(value: unknown): value is RailModuleId {
  return (
    value === "ai" ||
    value === "code" ||
    value === "api" ||
    value === "ops" ||
    value === "db"
  );
}

export function workspaceToRailModule(tab: WorkspaceId): RailModuleId {
  return tab === "git" ? "code" : tab;
}

export function normalizeEnabledModules(raw: unknown): RailModuleId[] {
  if (!Array.isArray(raw)) return [...ALL_RAIL_MODULES];
  const validSet = new Set<RailModuleId>();
  for (const item of raw) {
    if (isRailModuleId(item)) validSet.add(item);
  }
  const ordered = ALL_RAIL_MODULES.filter((id) => validSet.has(id));
  return ordered.length > 0 ? ordered : [...ALL_RAIL_MODULES];
}

export function isTabEnabled(
  tab: WorkspaceId,
  enabledModules: readonly RailModuleId[]
): boolean {
  const railId = workspaceToRailModule(tab);
  return enabledModules.includes(railId);
}

export function getRailModuleMeta(id: RailModuleId): RailModuleMeta {
  return RAIL_MODULE_MAP[id];
}
