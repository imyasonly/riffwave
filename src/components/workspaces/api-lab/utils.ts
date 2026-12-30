import { t } from "@/lib/i18n-core";
import type {
  EnvironmentProfile,
  HttpMethod,
  HttpRequestSpec,
  KeyValuePair,
} from "@/types/riffwave";

export const HTTP_METHODS: HttpMethod[] = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
];

export interface MethodBadgeStyle {
  color: string;
  bg: string;
}

export function methodStyle(method: HttpMethod): MethodBadgeStyle {
  switch (method) {
    case "GET":
      return { color: "var(--accent-cyan)", bg: "var(--accent-cyan-soft)" };
    case "POST":
      return { color: "var(--status-ok)", bg: "var(--status-ok-soft)" };
    case "PUT":
      return { color: "var(--status-warn)", bg: "var(--status-warn-soft)" };
    case "PATCH":
      return { color: "var(--accent-orange)", bg: "var(--accent-orange-soft)" };
    case "DELETE":
      return { color: "var(--status-err)", bg: "var(--status-err-soft)" };
    case "HEAD":
    case "OPTIONS":
      return { color: "var(--accent-violet)", bg: "var(--accent-violet-soft)" };
    default:
      return { color: "var(--text-secondary)", bg: "var(--bg-inset)" };
  }
}

export function statusStyle(status: number): { color: string; bg: string } {
  if (status >= 200 && status < 300) {
    return { color: "var(--status-ok)", bg: "var(--status-ok-soft)" };
  }
  if (status >= 300 && status < 400) {
    return { color: "var(--accent-cyan)", bg: "var(--accent-cyan-soft)" };
  }
  if (status >= 400 && status < 500) {
    return { color: "var(--status-warn)", bg: "var(--status-warn-soft)" };
  }
  return { color: "var(--status-err)", bg: "var(--status-err-soft)" };
}

const TEMPLATE_VAR_REGEX = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;

export function extractTemplateVars(input: string): string[] {
  const found = new Set<string>();
  TEMPLATE_VAR_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TEMPLATE_VAR_REGEX.exec(input)) !== null) {
    if (match[1]) found.add(match[1]);
  }
  return Array.from(found);
}

export function interpolateTemplate(
  input: string,
  variables: Record<string, string>
): string {
  if (!input) return "";
  return input.replace(TEMPLATE_VAR_REGEX, (full, key: string) => {
    if (Object.prototype.hasOwnProperty.call(variables, key)) {
      return variables[key];
    }
    return full;
  });
}

export function buildResolvedUrl(
  rawUrl: string,
  params: KeyValuePair[],
  variables: Record<string, string>
): { resolved: string; unresolvedVars: string[]; hasInterpolation: boolean } {
  const varsInUrl = extractTemplateVars(rawUrl);
  const enabledParams = params.filter((p) => p.enabled && p.key.trim().length > 0);
  const varsInParams = enabledParams.flatMap((p) => [
    ...extractTemplateVars(p.key),
    ...extractTemplateVars(p.value),
  ]);
  const allVars = Array.from(new Set([...varsInUrl, ...varsInParams]));
  const unresolvedVars = allVars.filter(
    (k) => !Object.prototype.hasOwnProperty.call(variables, k) || variables[k] === ""
  );

  let resolved = interpolateTemplate(rawUrl.trim(), variables);

  if (enabledParams.length > 0 && resolved) {
    const queryPairs = enabledParams.map((p) => {
      const k = interpolateTemplate(p.key.trim(), variables);
      const v = interpolateTemplate(p.value, variables);
      return `${encodeURIComponent(k)}=${encodeURIComponent(v)}`;
    });
    const sep = resolved.includes("?") ? (resolved.endsWith("?") || resolved.endsWith("&") ? "" : "&") : "?";
    resolved = `${resolved}${sep}${queryPairs.join("&")}`;
  }

  return {
    resolved,
    unresolvedVars,
    hasInterpolation: allVars.length > 0 || enabledParams.length > 0,
  };
}

function shellEscapeSingleQuote(val: string): string {
  return `'${val.replace(/'/g, "'\\''")}'`;
}

export function generateCurlCommand(
  spec: HttpRequestSpec,
  env: EnvironmentProfile
): string {
  const { resolved } = buildResolvedUrl(spec.url, spec.params, env.variables);
  const parts: string[] = ["curl"];

  if (spec.method !== "GET") {
    parts.push(`-X ${spec.method}`);
  }
  if (spec.followRedirects) {
    parts.push("-L");
  }
  if (spec.timeoutMs && spec.timeoutMs > 0 && spec.timeoutMs !== 10000 && spec.timeoutMs !== 15000) {
    parts.push(`--max-time ${Math.max(1, Math.round(spec.timeoutMs / 1000))}`);
  }

  parts.push(shellEscapeSingleQuote(resolved || "https://example.com"));

  const enabledHeaders = spec.headers.filter((h) => h.enabled && h.key.trim().length > 0);
  for (const h of enabledHeaders) {
    const k = interpolateTemplate(h.key.trim(), env.variables);
    const v = interpolateTemplate(h.value, env.variables);
    parts.push(`-H ${shellEscapeSingleQuote(`${k}: ${v}`)}`);
  }

  const canHaveBody = spec.method !== "GET" && spec.method !== "HEAD";
  if (canHaveBody && spec.bodyType !== "none" && spec.body.trim().length > 0) {
    const interpolatedBody = interpolateTemplate(spec.body, env.variables);
    const flag = spec.bodyType === "form" ? "--data-urlencode" : "--data-raw";
    if (spec.bodyType === "form") {
      parts.push(`-d ${shellEscapeSingleQuote(interpolatedBody)}`);
    } else {
      parts.push(`${flag} ${shellEscapeSingleQuote(interpolatedBody)}`);
    }
  }

  return parts.join(" \\\n  ");
}

export function createBlankRequest(
  overrides: Partial<HttpRequestSpec> = {}
): HttpRequestSpec {
  const method = overrides.method ?? "GET";
  return {
    id: `req-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
    name: overrides.name ?? t("新建 HTTP 请求", "New HTTP Request"),
    collection: overrides.collection ?? "default.toml",
    method,
    url: overrides.url ?? "",
    params: overrides.params ?? [],
    headers: overrides.headers ?? [
      { key: "Accept", value: "application/json", enabled: true },
    ],
    bodyType:
      overrides.bodyType ??
      (method === "POST" || method === "PUT" || method === "PATCH" ? "json" : "none"),
    body: overrides.body ?? "",
    timeoutMs: overrides.timeoutMs ?? 15000,
    followRedirects: overrides.followRedirects ?? true,
  };
}

export function deriveRequestName(method: HttpMethod, url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return t("未命名请求", "Untitled Request");
  try {
    const normalized = /^https?:\/\//i.test(trimmed)
      ? trimmed
      : `http://placeholder.local${trimmed.startsWith("/") ? "" : "/"}${trimmed}`;
    const parsed = new URL(normalized);
    const pathPart = parsed.pathname === "/" ? parsed.hostname : parsed.pathname;
    return `${method} ${pathPart}`.slice(0, 48);
  } catch {
    const clean = trimmed.replace(/\{\{[^}]+\}\}/g, "").replace(/^https?:\/\/[^/]+/i, "");
    return `${method} ${clean || trimmed}`.slice(0, 48);
  }
}

export function normalizeCollectionFilename(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[\\/]+/g, "-")
    .replace(/\s+/g, "-");
  if (!cleaned) return "default.toml";
  return cleaned.endsWith(".toml") ? cleaned : `${cleaned}.toml`;
}

export function displayCollectionName(collection: string): string {
  return collection.trim() || "default.toml";
}

export function validateJsonBody(raw: string): {
  valid: boolean;
  empty: boolean;
  formatted?: string;
  error?: string;
} {
  if (!raw.trim()) {
    return { valid: true, empty: true, formatted: "" };
  }
  try {
    const parsed = JSON.parse(raw);
    return {
      valid: true,
      empty: false,
      formatted: JSON.stringify(parsed, null, 2),
    };
  } catch (err) {
    return {
      valid: false,
      empty: false,
      error: err instanceof Error ? err.message : t("JSON 语法错误", "Invalid JSON syntax"),
    };
  }
}

export function isJsonResponse(contentType: string, body: string): boolean {
  if (/json|\+json/i.test(contentType)) return true;
  const trimmed = body.trim();
  if (!trimmed) return false;
  return (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  );
}

export function isRequestEqual(a: HttpRequestSpec | null, b: HttpRequestSpec | null): boolean {
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.collection === b.collection &&
    a.method === b.method &&
    a.url === b.url &&
    a.bodyType === b.bodyType &&
    a.body === b.body &&
    a.timeoutMs === b.timeoutMs &&
    a.followRedirects === b.followRedirects &&
    JSON.stringify(a.params) === JSON.stringify(b.params) &&
    JSON.stringify(a.headers) === JSON.stringify(b.headers)
  );
}

export interface HeaderPreset {
  label: string;
  key: string;
  value: string;
}

export const HEADER_PRESETS: HeaderPreset[] = [
  { label: "JSON Content-Type", key: "Content-Type", value: "application/json" },
  { label: "Accept JSON", key: "Accept", value: "application/json" },
  { label: "Bearer Token", key: "Authorization", value: "Bearer {{TOKEN}}" },
  { label: "No-Cache", key: "Cache-Control", value: "no-cache" },
];

export const TIMEOUT_PRESETS_MS = [5000, 15000, 30000, 60000];
