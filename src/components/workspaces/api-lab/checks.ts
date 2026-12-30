// 认证仅用于当前环境的同源请求，报告不写入请求内容、环境变量和响应正文。
import type { EnvironmentProfile, HttpRequestSpec, HttpResponseSnapshot, RouteField } from "@/types/riffwave";

export type Rules = { status: string; maxMs: string; path: string; expected: string };
export type Result = { method: string; status: number; ms: number; failures: string[] };
export function withSessionAuth(
  spec: HttpRequestSpec,
  env: EnvironmentProfile,
  token: string,
  resolved: string,
) {
  const cleaned = token.trim().replace(/^Bearer\s+/i, "");
  if (!cleaned || spec.headers.some((h) => h.enabled && h.key.trim().toLowerCase() === "authorization")) {
    return spec;
  }
  const rawBase = (env.variables.BASE_URL ?? "").trim();
  if (!rawBase) {
    throw new Error("请先在当前环境变量中配置 BASE_URL 后再使用会话认证");
  }
  let base: URL;
  let target: URL;
  try {
    base = new URL(rawBase);
    target = new URL(resolved);
  } catch {
    throw new Error("BASE_URL 或请求地址格式无效，无法校验同源认证");
  }
  if (!/^https?:$/.test(base.protocol) || base.origin !== target.origin) {
    throw new Error("认证仅限当前环境 BASE_URL 同源地址");
  }
  return {
    ...spec,
    followRedirects: false,
    headers: [...spec.headers, { enabled: true, key: "Authorization", value: `Bearer ${cleaned}` }],
  };
}

export function checkResult(method: string, snap: HttpResponseSnapshot, rules: Rules): Result {
  const failures: string[] = [];
  if (snap.errorMessage || !snap.status) failures.push("请求失败");
  if (rules.status ? snap.status !== Number(rules.status) : snap.status < 200 || snap.status >= 300)
    failures.push("状态码不匹配");
  if (rules.maxMs && snap.durationMs > Number(rules.maxMs)) failures.push("响应超时");
  if (rules.path.trim()) {
    try {
      let v: unknown = JSON.parse(snap.bodyRaw);
      for (const k of rules.path
        .trim()
        .replace(/^\$\.?/, "")
        .split(".")
        .filter(Boolean)) {
        if (v === null || typeof v !== "object" || !Object.hasOwn(v, k)) throw Error();
        v = (v as Record<string, unknown>)[k];
      }
      if (rules.expected !== "" && String(v) !== rules.expected) failures.push("字段值不匹配");
    } catch {
      failures.push("JSON 字段不存在");
    }
  }
  return { method, status: snap.status, ms: snap.durationMs, failures };
}

export function jsonTemplate(fields: RouteField[]) {
  return JSON.stringify(
    Object.fromEntries(
      fields.map((f) => [
        f.name,
        /(\[\]|list|array|set<)/i.test(f.ty)
          ? []
          : /bool/i.test(f.ty)
            ? false
            : /^(?:u?int\d*|float\d*|long|integer|double|decimal|number|short|bigdecimal)$/i.test(f.ty)
              ? 0
              : "",
      ]),
    ),
    null,
    2,
  );
}
