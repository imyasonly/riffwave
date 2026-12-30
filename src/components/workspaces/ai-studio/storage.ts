import { t } from "@/lib/i18n-core";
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
  labelEn: string;
  description: string;
  descriptionEn: string;
  template: string;
  templateEn: string;
}

export const SLASH_COMMANDS: SlashCommandItem[] = [
  {
    command: "/plan",
    label: "切换规划模式（Plan Mode）",
    labelEn: "Toggle Plan Mode",
    description: "先只读探索并输出可执行方案，确认后再动手改代码",
    descriptionEn: "Explore read-only and output an actionable plan before editing code",
    template: "",
    templateEn: "",
  },
  {
    command: "/compact",
    label: "压缩历史上下文",
    labelEn: "Compact Conversation History",
    description: "总结过往对话与工具输出，释放上下文窗口",
    descriptionEn: "Summarize prior messages and tool outputs to free context window",
    template: "",
    templateEn: "",
  },
  {
    command: "/plugins",
    label: "打开插件与连接器中心",
    labelEn: "Open Plugins & Connectors Hub",
    description: "管理 MCP 服务器、SKILL.md 技能与自定义工具插件",
    descriptionEn: "Manage MCP servers, SKILL.md skills, and custom tool plugins",
    template: "",
    templateEn: "",
  },
  {
    command: "/review",
    label: "代码与 Diff 审查",
    labelEn: "Code & Diff Review",
    description: "检查潜在并发问题、边界异常、安全漏洞与性能隐患",
    descriptionEn: "Check for concurrency bugs, edge cases, security risks, and performance issues",
    template: "请审查当前引用的代码或未提交改动，按严重程度列出潜在 Bug、并发与安全风险，并给出可直接应用的最小修复方案：",
    templateEn: "Review the referenced code or uncommitted changes, list potential bugs, concurrency, and security risks by severity, and propose minimal actionable fixes:",
  },
  {
    command: "/fix",
    label: "定位并修复报错",
    labelEn: "Diagnose & Fix Error",
    description: "基于报错日志或调用栈快速定位根因并输出补丁",
    descriptionEn: "Pinpoint root cause from error logs or stack traces and output a patch",
    template: "请根据以下现象与上下文分析根因，给出安全、可验证的修复代码：",
    templateEn: "Analyze the root cause based on the following symptoms and context, and provide a safe, verifiable fix:",
  },
  {
    command: "/test",
    label: "生成单元与集成测试",
    labelEn: "Generate Unit & Integration Tests",
    description: "覆盖正常路径、边界输入和失败回退",
    descriptionEn: "Cover happy paths, edge-case inputs, and failure fallbacks",
    template: "请为目标模块编写高覆盖率的单元测试与边界用例，确保不引入脆弱假数据：",
    templateEn: "Write thorough unit and edge-case tests for the target module without introducing brittle mocks:",
  },
  {
    command: "/explain",
    label: "拆解模块架构",
    labelEn: "Explain Module Architecture",
    description: "用清晰结构解释数据流、核心状态与依赖关系",
    descriptionEn: "Clearly explain data flow, core state, and dependencies",
    template: "请清晰拆解当前模块的核心架构、关键数据流与状态边界：",
    templateEn: "Break down the core architecture, key data flows, and state boundaries of this module:",
  },
  {
    command: "/commit",
    label: "生成规范 Commit 说明",
    labelEn: "Generate Conventional Commit",
    description: "基于当前变更提炼 Conventional Commits 摘要",
    descriptionEn: "Summarize current changes into a Conventional Commits message",
    template: "请根据本次改动总结一份简洁专业的 Conventional Commits 提交说明（含标题与关键改动要点）：",
    templateEn: "Summarize these changes into a concise Conventional Commits message (subject and key bullet points):",
  },
  {
    command: "/clear",
    label: "清空当前会话消息",
    labelEn: "Clear Current Thread",
    description: "保留模型设置，清空当前对话流重新开始",
    descriptionEn: "Keep model settings and clear messages to start fresh",
    template: "",
    templateEn: "",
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
    title: t("新会话", "New Thread"),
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
  if (!cleaned) return t("新会话", "New Thread");
  return cleaned.length > 26 ? `${cleaned.slice(0, 26)}…` : cleaned;
}
