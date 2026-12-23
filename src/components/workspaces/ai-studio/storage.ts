import type { AiSessionThread } from "@/types/riffwave";
export {
  PROVIDER_CATALOG as PROVIDER_PRESETS,
  PROTOCOL_LABELS,
  type ProviderPresetTemplate,
} from "./model-hub/providerCatalog";

const STORAGE_THREADS = "rw.ai.threads.v2";
const STORAGE_DRAFTS = "rw.ai.drafts.v1";
const STORAGE_RECENT_MODELS = "rw.ai.recentModels.v1";
const STORAGE_INSPECTOR_WIDTH = "rw.ai.inspectorWidth.v1";

export interface SlashCommandItem {
  command: string;
  label: string;
  description: string;
  template: string;
}

export const SLASH_COMMANDS: SlashCommandItem[] = [
  {
    command: "/plan",
    label: "切换规划模式（Plan Mode）",
    description: "先只读探索并输出可执行方案，确认后再动手改代码",
    template: "",
  },
  {
    command: "/compact",
    label: "压缩历史上下文",
    description: "总结过往对话与工具输出，释放上下文窗口",
    template: "",
  },
  {
    command: "/plugins",
    label: "打开插件与连接器中心",
    description: "管理 MCP 服务器、SKILL.md 技能与自定义工具插件",
    template: "",
  },
  {
    command: "/review",
    label: "代码与 Diff 审查",
    description: "检查潜在并发问题、边界异常、安全漏洞与性能隐患",
    template: "请审查当前引用的代码或未提交改动，按严重程度列出潜在 Bug、并发与安全风险，并给出可直接应用的最小修复方案：",
  },
  {
    command: "/fix",
    label: "定位并修复报错",
    description: "基于报错日志或调用栈快速定位根因并输出补丁",
    template: "请根据以下现象与上下文分析根因，给出安全、可验证的修复代码：",
  },
  {
    command: "/test",
    label: "生成单元与集成测试",
    description: "覆盖正常路径、边界输入和失败回退",
    template: "请为目标模块编写高覆盖率的单元测试与边界用例，确保不引入脆弱假数据：",
  },
  {
    command: "/explain",
    label: "拆解模块架构",
    description: "用清晰结构解释数据流、核心状态与依赖关系",
    template: "请清晰拆解当前模块的核心架构、关键数据流与状态边界：",
  },
  {
    command: "/commit",
    label: "生成规范 Commit 说明",
    description: "基于当前变更提炼 Conventional Commits 摘要",
    template: "请根据本次改动总结一份简洁专业的 Conventional Commits 提交说明（含标题与关键改动要点）：",
  },
  {
    command: "/clear",
    label: "清空当前会话消息",
    description: "保留模型设置，清空当前对话流重新开始",
    template: "",
  },
];

export function loadThreads(): AiSessionThread[] {
  try {
    const raw = localStorage.getItem(STORAGE_THREADS);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as AiSessionThread[]) : [];
  } catch {
    return [];
  }
}

export function saveThreads(threads: AiSessionThread[]) {
  try {
    localStorage.setItem(STORAGE_THREADS, JSON.stringify(threads));
  } catch {
    // ignore storage quota
  }
}

export function loadDrafts(): Record<string, string> {
  try {
    const raw = localStorage.getItem(STORAGE_DRAFTS);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export function saveDraft(threadId: string, text: string) {
  if (!threadId) return;
  try {
    const drafts = loadDrafts();
    if (!text) {
      delete drafts[threadId];
    } else {
      drafts[threadId] = text;
    }
    localStorage.setItem(STORAGE_DRAFTS, JSON.stringify(drafts));
  } catch {
    // ignore
  }
}

export function loadRecentModels(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_RECENT_MODELS);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string").slice(0, 8) : [];
  } catch {
    return [];
  }
}

export function pushRecentModel(key: string): string[] {
  const next = [key, ...loadRecentModels().filter((x) => x !== key)].slice(0, 8);
  try {
    localStorage.setItem(STORAGE_RECENT_MODELS, JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}

export function loadInspectorWidth(): number {
  try {
    const raw = Number(localStorage.getItem(STORAGE_INSPECTOR_WIDTH));
    if (Number.isFinite(raw)) return Math.min(520, Math.max(280, Math.round(raw)));
  } catch {
    // ignore
  }
  return 320;
}

export function saveInspectorWidth(width: number) {
  try {
    localStorage.setItem(STORAGE_INSPECTOR_WIDTH, String(Math.min(520, Math.max(280, Math.round(width)))));
  } catch {
    // ignore
  }
}

export function createEmptyThread(
  workspacePath: string | null,
  defaults?: Partial<
    Pick<
      AiSessionThread,
      | "providerId"
      | "model"
      | "cliId"
      | "engineId"
      | "permissionMode"
      | "planMode"
      | "routeViaGateway"
      | "useWorktree"
    >
  >
): AiSessionThread {
  const now = new Date().toISOString();
  const engineId = defaults?.engineId ?? defaults?.cliId ?? "native_agent";
  return {
    id: `thread-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
    title: "新会话",
    workspacePath: workspacePath?.trim() ? workspacePath.trim() : null,
    createdAt: now,
    updatedAt: now,
    pinned: false,
    providerId: defaults?.providerId,
    model: defaults?.model,
    cliId: engineId,
    engineId,
    permissionMode: defaults?.permissionMode ?? "workspace_write",
    planMode: defaults?.planMode ?? false,
    routeViaGateway: defaults?.routeViaGateway ?? false,
    autoCheckpoint: true,
    todos: [],
    useWorktree: defaults?.useWorktree ?? Boolean(workspacePath?.trim()),
    systemPrompt: "",
    temperature: 0.2,
    maxTokens: 8192,
    messages: [],
  };
}

export function deriveThreadTitle(prompt: string): string {
  const cleaned = prompt.replace(/\s+/g, " ").trim();
  if (!cleaned) return "新会话";
  return cleaned.length > 26 ? `${cleaned.slice(0, 26)}…` : cleaned;
}
