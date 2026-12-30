import type { ProviderProtocol } from "@/types/riffwave";

export type ProviderCategory = "coding_plan" | "official" | "relay" | "local";
export type GalleryFilterTab = "popular" | ProviderCategory | "all";

export const POPULAR_PRESET_IDS: string[] = [
  "preset-anthropic",
  "preset-openai",
  "preset-gemini",
  "preset-deepseek",
  "preset-zhipu-coding",
  "preset-bailian-coding",
  "preset-openrouter",
  "preset-ollama",
];

export const GALLERY_FILTER_TABS: Array<{ id: GalleryFilterTab; label: string; labelEn: string }> = [
  { id: "popular", label: "常用", labelEn: "Popular" },
  { id: "official", label: "官方 API", labelEn: "Official API" },
  { id: "coding_plan", label: "Coding Plan", labelEn: "Coding Plan" },
  { id: "relay", label: "中转聚合", labelEn: "Relays" },
  { id: "local", label: "本地 / 网关", labelEn: "Local / Gateway" },
  { id: "all", label: "全部", labelEn: "All" },
];

export function isLocalProviderUrl(baseUrl: string): boolean {
  const trimmed = baseUrl.trim().toLowerCase();
  if (!trimmed) return false;
  let host = "";
  try {
    host = new URL(trimmed).hostname.toLowerCase();
  } catch {
    const withoutScheme = trimmed.replace(/^https?:\/\//i, "");
    const authority = withoutScheme.split(/[/?#]/)[0] ?? "";
    const hostPort = authority.includes("@") ? authority.slice(authority.lastIndexOf("@") + 1) : authority;
    host = hostPort.startsWith("[")
      ? (hostPort.slice(1).split("]")[0] ?? "")
      : (hostPort.split(":")[0] ?? "");
  }
  if (!host) return false;
  if (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host === "0.0.0.0" ||
    host.endsWith(".local") ||
    host.endsWith(".lan") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

export interface ProviderPresetTemplate {
  id: string;
  name: string;
  nameEn?: string;
  badge: string;
  domain: string;
  tagline: string;
  taglineEn?: string;
  category: ProviderCategory;
  protocol: ProviderProtocol;
  baseUrl: string;
  defaultModel: string;
  models: string[];
  needsKey: boolean;
}

export const PROTOCOL_LABELS: Record<ProviderProtocol, string> = {
  anthropic_messages: "Anthropic Messages",
  openai_chat: "OpenAI Chat",
  openai_responses: "OpenAI Responses",
  gemini_generate: "Gemini Generate",
};

export const CATEGORY_LABELS: Record<
  ProviderCategory,
  { title: string; titleEn: string; subtitle: string; subtitleEn: string }
> = {
  coding_plan: {
    title: "官方 Coding Plan 套餐",
    titleEn: "Official Coding Plans",
    subtitle: "官方合规 API Key 包月/编码专用端点，低成本且零封号风险",
    subtitleEn: "Compliant official coding subscription endpoints with predictable pricing",
  },
  official: {
    title: "官方直连 API",
    titleEn: "Official Direct APIs",
    subtitle: "直连厂商官方接口，原生支持推理、流式与工具调用",
    subtitleEn: "Direct vendor endpoints with native reasoning, streaming, and tool use",
  },
  relay: {
    title: "中转与聚合平台",
    titleEn: "Relays & Aggregators",
    subtitle: "一个密钥接入多家厂商模型，适合弹性切换与比价",
    subtitleEn: "Access multiple model providers with a single key for flexible routing",
  },
  local: {
    title: "本机模型与网关桥接",
    titleEn: "Local Models & Gateways",
    subtitle: "本地 Ollama / LM Studio 或自建 Magpie / New-API 兼容网关",
    subtitleEn: "Local Ollama / LM Studio or self-hosted Magpie / New-API gateways",
  },
};

export const PROVIDER_CATALOG: ProviderPresetTemplate[] = [
  // Official Coding Plans
  {
    id: "preset-zhipu-coding",
    name: "智谱 GLM Coding Plan",
    nameEn: "Zhipu GLM Coding Plan",
    badge: "ZG",
    domain: "open.bigmodel.cn/api/coding",
    tagline: "智谱官方 Coding Plan 专用端点",
    taglineEn: "Official Zhipu Coding Plan endpoint",
    category: "coding_plan",
    protocol: "openai_chat",
    baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
    defaultModel: "glm-4.5",
    models: ["glm-4.5", "glm-4.5-air"],
    needsKey: true,
  },
  {
    id: "preset-ark-coding",
    name: "火山方舟 Coding Plan",
    nameEn: "Volcengine Ark Coding Plan",
    badge: "AC",
    domain: "ark.cn-beijing.volces.com/api/coding",
    tagline: "豆包 / DeepSeek 官方编码套餐端点",
    taglineEn: "Official Doubao / DeepSeek coding plan endpoint",
    category: "coding_plan",
    protocol: "openai_chat",
    baseUrl: "https://ark.cn-beijing.volces.com/api/coding/v3",
    defaultModel: "doubao-seed-code-preview-latest",
    models: ["doubao-seed-code-preview-latest", "deepseek-v3-250324"],
    needsKey: true,
  },
  {
    id: "preset-bailian-coding",
    name: "阿里百炼 Coding Plan",
    nameEn: "Alibaba Bailian Coding Plan",
    badge: "BC",
    domain: "dashscope.aliyuncs.com",
    tagline: "通义千问 Qwen3 Coder 兼容端点",
    taglineEn: "Qwen3 Coder compatible endpoint",
    category: "coding_plan",
    protocol: "openai_chat",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModel: "qwen3-coder-plus",
    models: ["qwen3-coder-plus", "qwen-plus", "qwen-max"],
    needsKey: true,
  },
  {
    id: "preset-kimi-coding",
    name: "Kimi Code",
    nameEn: "Kimi Code",
    badge: "KC",
    domain: "api.moonshot.cn",
    tagline: "Moonshot Kimi K2 编码专用密钥",
    taglineEn: "Moonshot Kimi K2 coding-specific key",
    category: "coding_plan",
    protocol: "openai_chat",
    baseUrl: "https://api.moonshot.cn/v1",
    defaultModel: "kimi-k2-0711-preview",
    models: ["kimi-k2-0711-preview", "moonshot-v1-128k"],
    needsKey: true,
  },
  {
    id: "preset-tencent-coding",
    name: "腾讯云 TokenHub / 混元",
    nameEn: "Tencent TokenHub / Hunyuan",
    badge: "TX",
    domain: "api.hunyuan.cloud.tencent.com",
    tagline: "腾讯官方 OpenAI 兼容接口",
    taglineEn: "Official Tencent OpenAI-compatible API",
    category: "coding_plan",
    protocol: "openai_chat",
    baseUrl: "https://api.hunyuan.cloud.tencent.com/v1",
    defaultModel: "hunyuan-turbos-latest",
    models: ["hunyuan-turbos-latest", "hunyuan-code"],
    needsKey: true,
  },
  {
    id: "preset-qianfan-coding",
    name: "百度千帆 Coding",
    nameEn: "Baidu Qianfan Coding",
    badge: "QF",
    domain: "qianfan.baidubce.com",
    tagline: "千帆 v2 OpenAI 兼容编码端点",
    taglineEn: "Qianfan v2 OpenAI-compatible coding endpoint",
    category: "coding_plan",
    protocol: "openai_chat",
    baseUrl: "https://qianfan.baidubce.com/v2",
    defaultModel: "ernie-4.5-turbo-128k",
    models: ["ernie-4.5-turbo-128k", "deepseek-v3"],
    needsKey: true,
  },

  // Official
  {
    id: "preset-anthropic",
    name: "Anthropic",
    nameEn: "Anthropic",
    badge: "AN",
    domain: "api.anthropic.com",
    tagline: "Claude Sonnet 4 / Opus 4 官方接口",
    taglineEn: "Official Claude Sonnet 4 / Opus 4 API",
    category: "official",
    protocol: "anthropic_messages",
    baseUrl: "https://api.anthropic.com",
    defaultModel: "claude-sonnet-4-20250514",
    models: ["claude-sonnet-4-20250514", "claude-opus-4-20250514", "claude-3-7-sonnet-latest"],
    needsKey: true,
  },
  {
    id: "preset-openai",
    name: "OpenAI",
    nameEn: "OpenAI",
    badge: "OA",
    domain: "api.openai.com",
    tagline: "GPT-4.1 / o3 / o4-mini 官方 Responses",
    taglineEn: "Official GPT-4.1 / o3 / o4-mini Responses API",
    category: "official",
    protocol: "openai_responses",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1",
    models: ["gpt-4.1", "gpt-4.1-mini", "o3", "o4-mini"],
    needsKey: true,
  },
  {
    id: "preset-gemini",
    name: "Google Gemini",
    nameEn: "Google Gemini",
    badge: "GM",
    domain: "generativelanguage.googleapis.com",
    tagline: "Gemini 2.5 Pro / Flash 原生协议",
    taglineEn: "Native Gemini 2.5 Pro / Flash protocol",
    category: "official",
    protocol: "gemini_generate",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-2.5-pro",
    models: ["gemini-2.5-pro", "gemini-2.5-flash"],
    needsKey: true,
  },
  {
    id: "preset-deepseek",
    name: "DeepSeek",
    nameEn: "DeepSeek",
    badge: "DS",
    domain: "api.deepseek.com",
    tagline: "DeepSeek Chat / Reasoner 高性价比编码",
    taglineEn: "Cost-effective DeepSeek Chat / Reasoner coding API",
    category: "official",
    protocol: "openai_chat",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
    needsKey: true,
  },
  {
    id: "preset-kimi-cn",
    name: "Kimi（国内）",
    nameEn: "Kimi (China)",
    badge: "KM",
    domain: "api.moonshot.cn",
    tagline: "Moonshot Kimi K2 长上下文与编码",
    taglineEn: "Moonshot Kimi K2 long-context & coding",
    category: "official",
    protocol: "openai_chat",
    baseUrl: "https://api.moonshot.cn/v1",
    defaultModel: "kimi-k2-0711-preview",
    models: ["kimi-k2-0711-preview", "moonshot-v1-128k"],
    needsKey: true,
  },
  {
    id: "preset-kimi-intl",
    name: "Kimi（国际）",
    nameEn: "Kimi (Global)",
    badge: "KI",
    domain: "api.moonshot.ai",
    tagline: "Moonshot 国际线路",
    taglineEn: "Moonshot international endpoint",
    category: "official",
    protocol: "openai_chat",
    baseUrl: "https://api.moonshot.ai/v1",
    defaultModel: "kimi-k2-0711-preview",
    models: ["kimi-k2-0711-preview"],
    needsKey: true,
  },
  {
    id: "preset-zhipu",
    name: "智谱 GLM",
    nameEn: "Zhipu GLM",
    badge: "ZP",
    domain: "open.bigmodel.cn",
    tagline: "GLM-4.5 / GLM Coding Plan",
    taglineEn: "GLM-4.5 / GLM Coding Plan",
    category: "official",
    protocol: "openai_chat",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    defaultModel: "glm-4.5",
    models: ["glm-4.5", "glm-4.5-air", "glm-4-plus"],
    needsKey: true,
  },
  {
    id: "preset-qwen-cn",
    name: "通义千问（国内）",
    nameEn: "Qwen (China)",
    badge: "QW",
    domain: "dashscope.aliyuncs.com",
    tagline: "阿里百炼 Qwen3 / Qwen Coder",
    taglineEn: "Alibaba Bailian Qwen3 / Qwen Coder",
    category: "official",
    protocol: "openai_chat",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModel: "qwen-plus",
    models: ["qwen-plus", "qwen-max", "qwen3-coder-plus"],
    needsKey: true,
  },
  {
    id: "preset-qwen-intl",
    name: "Qwen（国际）",
    nameEn: "Qwen (Global)",
    badge: "QI",
    domain: "dashscope-intl.aliyuncs.com",
    tagline: "DashScope 国际版兼容接口",
    taglineEn: "DashScope international compatible API",
    category: "official",
    protocol: "openai_chat",
    baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    defaultModel: "qwen-plus",
    models: ["qwen-plus", "qwen-max"],
    needsKey: true,
  },
  {
    id: "preset-minimax-cn",
    name: "MiniMax（国内）",
    nameEn: "MiniMax (China)",
    badge: "MM",
    domain: "api.minimaxi.com",
    tagline: "MiniMax M1 / M2 高速长文本",
    taglineEn: "MiniMax M1 / M2 fast long-context",
    category: "official",
    protocol: "openai_chat",
    baseUrl: "https://api.minimaxi.com/v1",
    defaultModel: "MiniMax-M1",
    models: ["MiniMax-M1", "MiniMax-Text-01"],
    needsKey: true,
  },
  {
    id: "preset-ark",
    name: "火山方舟 Ark",
    nameEn: "Volcengine Ark",
    badge: "AK",
    domain: "ark.cn-beijing.volces.com",
    tagline: "豆包 / Coding Plan 兼容接口",
    taglineEn: "Doubao / Coding Plan compatible API",
    category: "official",
    protocol: "openai_chat",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    defaultModel: "doubao-1-5-pro-256k-250115",
    models: ["doubao-1-5-pro-256k-250115", "deepseek-v3-250324"],
    needsKey: true,
  },
  {
    id: "preset-stepfun",
    name: "阶跃星辰 StepFun",
    nameEn: "StepFun",
    badge: "SF",
    domain: "api.stepfun.com",
    tagline: "Step 2 / Step R1 推理接口",
    taglineEn: "Step 2 / Step R1 inference API",
    category: "official",
    protocol: "openai_chat",
    baseUrl: "https://api.stepfun.com/v1",
    defaultModel: "step-2-16k",
    models: ["step-2-16k", "step-1-flash"],
    needsKey: true,
  },
  {
    id: "preset-xai",
    name: "xAI Grok",
    nameEn: "xAI Grok",
    badge: "XI",
    domain: "api.x.ai",
    tagline: "Grok 3 / Grok Code 官方 API",
    taglineEn: "Official Grok 3 / Grok Code API",
    category: "official",
    protocol: "openai_chat",
    baseUrl: "https://api.x.ai/v1",
    defaultModel: "grok-3",
    models: ["grok-3", "grok-3-mini"],
    needsKey: true,
  },
  {
    id: "preset-mistral",
    name: "Mistral",
    nameEn: "Mistral",
    badge: "MS",
    domain: "api.mistral.ai",
    tagline: "Codestral / Mistral Large",
    taglineEn: "Codestral / Mistral Large",
    category: "official",
    protocol: "openai_chat",
    baseUrl: "https://api.mistral.ai/v1",
    defaultModel: "codestral-latest",
    models: ["codestral-latest", "mistral-large-latest"],
    needsKey: true,
  },
  {
    id: "preset-groq",
    name: "Groq",
    nameEn: "Groq",
    badge: "GQ",
    domain: "api.groq.com",
    tagline: "超低延迟开源模型推理",
    taglineEn: "Ultra-low-latency open-model inference",
    category: "official",
    protocol: "openai_chat",
    baseUrl: "https://api.groq.com/openai/v1",
    defaultModel: "llama-3.3-70b-versatile",
    models: ["llama-3.3-70b-versatile", "qwen-qwq-32b"],
    needsKey: true,
  },

  // Relays & Aggregators
  {
    id: "preset-openrouter",
    name: "OpenRouter",
    nameEn: "OpenRouter",
    badge: "OR",
    domain: "openrouter.ai",
    tagline: "全球多模型统一聚合中转",
    taglineEn: "Unified multi-model global aggregator",
    category: "relay",
    protocol: "openai_chat",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "anthropic/claude-sonnet-4",
    models: ["anthropic/claude-sonnet-4", "openai/gpt-4.1", "google/gemini-2.5-pro"],
    needsKey: true,
  },
  {
    id: "preset-siliconflow",
    name: "硅基流动 SiliconFlow",
    nameEn: "SiliconFlow",
    badge: "SL",
    domain: "api.siliconflow.cn",
    tagline: "国内高速开源模型云服务",
    taglineEn: "High-speed cloud inference for open models",
    category: "relay",
    protocol: "openai_chat",
    baseUrl: "https://api.siliconflow.cn/v1",
    defaultModel: "deepseek-ai/DeepSeek-V3",
    models: ["deepseek-ai/DeepSeek-V3", "deepseek-ai/DeepSeek-R1", "Qwen/Qwen2.5-Coder-32B-Instruct"],
    needsKey: true,
  },
  {
    id: "preset-modelscope",
    name: "魔搭 ModelScope",
    nameEn: "ModelScope",
    badge: "MD",
    domain: "api-inference.modelscope.cn",
    tagline: "魔搭社区推理 API",
    taglineEn: "ModelScope inference API",
    category: "relay",
    protocol: "openai_chat",
    baseUrl: "https://api-inference.modelscope.cn/v1",
    defaultModel: "Qwen/Qwen2.5-Coder-32B-Instruct",
    models: ["Qwen/Qwen2.5-Coder-32B-Instruct", "deepseek-ai/DeepSeek-V3"],
    needsKey: true,
  },
  {
    id: "preset-together",
    name: "Together AI",
    nameEn: "Together AI",
    badge: "TG",
    domain: "api.together.xyz",
    tagline: "高速开源大模型托管平台",
    taglineEn: "Fast managed open-model hosting",
    category: "relay",
    protocol: "openai_chat",
    baseUrl: "https://api.together.xyz/v1",
    defaultModel: "deepseek-ai/DeepSeek-V3",
    models: ["deepseek-ai/DeepSeek-V3", "meta-llama/Llama-3.3-70B-Instruct-Turbo"],
    needsKey: true,
  },
  {
    id: "preset-fireworks",
    name: "Fireworks",
    nameEn: "Fireworks",
    badge: "FW",
    domain: "api.fireworks.ai",
    tagline: "低延迟 serverless 推理",
    taglineEn: "Low-latency serverless inference",
    category: "relay",
    protocol: "openai_chat",
    baseUrl: "https://api.fireworks.ai/inference/v1",
    defaultModel: "accounts/fireworks/models/deepseek-v3",
    models: ["accounts/fireworks/models/deepseek-v3"],
    needsKey: true,
  },
  {
    id: "preset-aihubmix",
    name: "AiHubMix",
    nameEn: "AiHubMix",
    badge: "AH",
    domain: "aihubmix.com",
    tagline: "多厂模型统一中转接口",
    taglineEn: "Unified multi-vendor relay endpoint",
    category: "relay",
    protocol: "openai_chat",
    baseUrl: "https://aihubmix.com/v1",
    defaultModel: "claude-sonnet-4-20250514",
    models: ["claude-sonnet-4-20250514", "gpt-4.1", "gemini-2.5-pro"],
    needsKey: true,
  },
  {
    id: "preset-302ai",
    name: "302.AI",
    nameEn: "302.AI",
    badge: "30",
    domain: "api.302.ai",
    tagline: "按量付费聚合 API 平台",
    taglineEn: "Pay-as-you-go API aggregator",
    category: "relay",
    protocol: "openai_chat",
    baseUrl: "https://api.302.ai/v1",
    defaultModel: "claude-sonnet-4-20250514",
    models: ["claude-sonnet-4-20250514", "gpt-4.1"],
    needsKey: true,
  },

  // Local
  {
    id: "preset-ollama",
    name: "Ollama",
    nameEn: "Ollama",
    badge: "OL",
    domain: "127.0.0.1:11434",
    tagline: "本机零密钥运行 Qwen / DeepSeek / Llama",
    taglineEn: "Run Qwen / DeepSeek / Llama locally without keys",
    category: "local",
    protocol: "openai_chat",
    baseUrl: "http://127.0.0.1:11434/v1",
    defaultModel: "qwen2.5-coder:14b",
    models: ["qwen2.5-coder:14b", "deepseek-r1:14b", "llama3.3:latest"],
    needsKey: false,
  },
  {
    id: "preset-lmstudio",
    name: "LM Studio",
    nameEn: "LM Studio",
    badge: "LM",
    domain: "127.0.0.1:1234",
    tagline: "本机图形化推理服务器",
    taglineEn: "Local GUI inference server",
    category: "local",
    protocol: "openai_chat",
    baseUrl: "http://127.0.0.1:1234/v1",
    defaultModel: "local-model",
    models: ["local-model"],
    needsKey: false,
  },
  {
    id: "preset-magpie-local",
    name: "Magpie 本地网关",
    nameEn: "Magpie Local Gateway",
    badge: "MG",
    domain: "127.0.0.1:3425",
    tagline: "一键桥接你本机运行的 Magpie 网关（拉取全部已配模型）",
    taglineEn: "Bridge your local Magpie gateway and fetch all configured models",
    category: "local",
    protocol: "openai_chat",
    baseUrl: "http://127.0.0.1:3425/v1",
    defaultModel: "auto",
    models: ["auto"],
    needsKey: false,
  },
  {
    id: "preset-oneapi-local",
    name: "One-API / New-API / LiteLLM",
    nameEn: "One-API / New-API / LiteLLM",
    badge: "GW",
    domain: "127.0.0.1:3000",
    tagline: "接入自建本地或内网兼容聚合网关",
    taglineEn: "Connect self-hosted local or intranet compatible gateways",
    category: "local",
    protocol: "openai_chat",
    baseUrl: "http://127.0.0.1:3000/v1",
    defaultModel: "gpt-4.1",
    models: ["gpt-4.1"],
    needsKey: true,
  },
];

export function extractDomainLabel(baseUrl: string): string {
  try {
    const u = new URL(baseUrl);
    return u.host || baseUrl;
  } catch {
    return baseUrl.replace(/^https?:\/\//i, "").split("/")[0] || baseUrl;
  }
}

export function badgeForProvider(name: string, baseUrl?: string): string {
  const lower = name.trim().toLowerCase();
  const matched = PROVIDER_CATALOG.find(
    (p) =>
      p.name.toLowerCase() === lower ||
      (p.nameEn && p.nameEn.toLowerCase() === lower) ||
      (baseUrl && extractDomainLabel(baseUrl) === p.domain)
  );
  if (matched) return matched.badge;
  const clean = name.trim().replace(/[^a-zA-Z0-9\u4e00-\u9fa5]/g, "");
  if (!clean) return "AI";
  return clean.slice(0, 2).toUpperCase();
}
