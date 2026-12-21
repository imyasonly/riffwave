import { useEffect, useMemo, useState } from "react";
import {
  AlertOctagon,
  Clock,
  FileCode2,
  FolderCode,
  Play,
  Plus,
  Radar,
  Save,
  Sparkles,
  Trash2,
  Zap,
} from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { riffwaveApi } from "@/lib/riffwave-api";
import { formatBytes, tokenizeCodeLine } from "@/lib/syntax";
import type {
  DiscoveredRoute,
  EnvironmentProfile,
  HttpHistoryItem,
  HttpMethod,
  HttpRequestSpec,
  HttpResponseSnapshot,
} from "@/types/riffwave";

const METHODS: HttpMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

function methodColor(method: HttpMethod): string {
  switch (method) {
    case "GET":
      return "var(--accent-cyan)";
    case "POST":
      return "var(--status-ok)";
    case "PUT":
    case "PATCH":
      return "var(--accent-orange)";
    case "DELETE":
      return "var(--status-err)";
    default:
      return "var(--text-secondary)";
  }
}

export function ApiLabWorkspace() {
  const { workspacePath, mode, handoffToAi, notify } = useWorkbench();

  const [requests, setRequests] = useState<HttpRequestSpec[]>([]);
  const [environments, setEnvironments] = useState<EnvironmentProfile[]>([]);
  const [activeEnvName, setActiveEnvName] = useState("dev");
  const [history, setHistory] = useState<HttpHistoryItem[]>([]);
  const [discoveredRoutes, setDiscoveredRoutes] = useState<DiscoveredRoute[]>([]);
  const [scanning, setScanning] = useState(false);

  const [activeReq, setActiveReq] = useState<HttpRequestSpec | null>(null);
  const [reqTab, setReqTab] = useState<"params" | "headers" | "body" | "env">("body");
  const [resTab, setResTab] = useState<"pretty" | "raw" | "headers">("pretty");
  const [sending, setSending] = useState(false);
  const [response, setResponse] = useState<HttpResponseSnapshot | null>(null);

  useEffect(() => {
    void (async () => {
      const data = await riffwaveApi.httpLoadCollections(workspacePath);
      setRequests(data.requests);
      setEnvironments(data.environments);
      setHistory(data.history);
      if (data.requests.length > 0) {
        setActiveReq(data.requests[0]);
      }
    })();
  }, [workspacePath]);

  const activeEnv = useMemo(
    () => environments.find((e) => e.name === activeEnvName) ?? environments[0] ?? { name: "dev", variables: {} },
    [environments, activeEnvName]
  );

  const resolvedPreviewUrl = useMemo(() => {
    if (!activeReq) return "";
    let out = activeReq.url;
    for (const [k, v] of Object.entries(activeEnv.variables)) {
      out = out.replaceAll(`{{${k}}}`, v);
    }
    return out;
  }, [activeReq, activeEnv]);

  const handleScanRoutes = async () => {
    setScanning(true);
    try {
      const found = await riffwaveApi.httpDiscoverRoutes(workspacePath);
      setDiscoveredRoutes(found);
      notify("success", `已自动扫描发现 ${found.length} 条项目接口路由`, "点击任意路由即可立即发起调试");
    } catch (err) {
      notify("error", "扫描路由失败", String(err));
    } finally {
      setScanning(false);
    }
  };

  const handleSelectRoute = (route: DiscoveredRoute) => {
    const newSpec: HttpRequestSpec = {
      id: `route-${Date.now()}`,
      name: `${route.handlerName} (${route.framework})`,
      collection: "discovered.toml",
      method: route.method,
      url: `{{BASE_URL}}${route.path}`,
      params: [],
      headers: [{ key: "Content-Type", value: "application/json", enabled: true }],
      bodyType: route.method === "GET" || route.method === "HEAD" ? "none" : "json",
      body: route.method === "GET" ? "" : "{\n  \n}",
      timeoutMs: 10000,
      followRedirects: true,
    };
    setActiveReq(newSpec);
    setResponse(null);
  };

  const handleSend = async () => {
    if (!activeReq || sending) return;
    setSending(true);
    try {
      const snap = await riffwaveApi.httpExecuteRequest(activeReq, activeEnv);
      setResponse(snap);
      setHistory((prev) => [
        {
          id: `h-${Date.now()}`,
          timestamp: new Date().toLocaleTimeString(),
          method: activeReq.method,
          url: resolvedPreviewUrl,
          status: snap.status,
          durationMs: snap.durationMs,
        },
        ...prev.slice(0, 19),
      ]);
      if (snap.status >= 400 || snap.status === 0) {
        notify("warn", `接口返回异常 (${snap.status || "网络错误"})`, "可一键移交 AI Studio 诊断修复");
      }
    } catch (err) {
      notify("error", "发送请求失败", String(err));
    } finally {
      setSending(false);
    }
  };

  const handleSave = async () => {
    if (!activeReq) return;
    try {
      const saved = await riffwaveApi.httpSaveRequest(workspacePath, activeReq);
      setRequests((prev) => {
        const exists = prev.some((r) => r.id === saved.id);
        return exists ? prev.map((r) => (r.id === saved.id ? saved : r)) : [...prev, saved];
      });
      notify("success", "已保存到 Git 友好 TOML 集合", `.riffwave/api/${saved.collection}`);
    } catch (err) {
      notify("error", "保存请求失败", String(err));
    }
  };

  const handleAiFixError = () => {
    if (!activeReq || !response) return;
    const diag = response.diagnostic ?? {
      id: `diag-http-${Date.now()}`,
      source: "http_failure" as const,
      severity: "error" as const,
      title: `HTTP ${response.status} 失败：${activeReq.method} ${resolvedPreviewUrl}`,
      summary: response.errorMessage || `接口返回状态码 ${response.status} ${response.statusText}，需要定位后端处理逻辑。`,
      createdAt: new Date().toLocaleTimeString(),
      metadata: {
        method: activeReq.method,
        url: resolvedPreviewUrl,
        status: String(response.status),
      },
      rawExcerpt: response.bodyPretty || response.bodyRaw || response.errorMessage || "",
      suggestedPromptZh: `API 调试请求 ${activeReq.method} ${resolvedPreviewUrl} 返回状态码 ${response.status}，请根据响应内容定位根因并给出修复方案：\n\n${response.bodyPretty || response.bodyRaw}`,
    };
    handoffToAi(diag);
  };

  const isErrorResponse = Boolean(response && (response.status >= 400 || response.status === 0 || response.errorMessage));

  return (
    <div className="flex-1 flex min-h-0 overflow-hidden">
      {/* LEFT SIDEBAR: Collections (.riffwave/api/*.toml) + Route Auto-Discovery + History */}
      <section
        className="w-[300px] shrink-0 border-r flex flex-col min-h-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        {/* Environment Switcher + Route Discovery CTA */}
        <div className="p-3 border-b space-y-2.5 shrink-0" style={{ borderColor: "var(--border-subtle)" }}>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              运行环境
            </span>
            <div
              className="flex items-center p-0.5 rounded-lg border"
              style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
            >
              {environments.map((env) => (
                <button
                  key={env.name}
                  type="button"
                  onClick={() => setActiveEnvName(env.name)}
                  className="px-2 py-0.5 rounded-md text-[11px] font-mono-code cursor-pointer transition-colors"
                  style={
                    activeEnvName === env.name
                      ? { backgroundColor: "var(--accent-cyan-soft)", color: "var(--accent-cyan)", fontWeight: 600 }
                      : { color: "var(--text-muted)" }
                  }
                >
                  {env.name}
                </button>
              ))}
            </div>
          </div>

          <button
            type="button"
            onClick={() => void handleScanRoutes()}
            disabled={scanning}
            className="rw-btn rw-btn-cyan w-full"
          >
            <Radar className="w-3.5 h-3.5" />
            {scanning ? "正在扫描项目代码..." : "一键扫描项目路由"}
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-3 space-y-4">
          {/* Discovered Routes */}
          {discoveredRoutes.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[var(--accent-cyan)]">
                <span>自动发现路由 ({discoveredRoutes.length})</span>
              </div>
              {discoveredRoutes.map((route, idx) => (
                <button
                  key={`${route.method}-${route.path}-${idx}`}
                  type="button"
                  onClick={() => handleSelectRoute(route)}
                  className="w-full text-left rounded-lg p-2 border hover:border-[var(--accent-cyan)] transition-colors cursor-pointer"
                  style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
                >
                  <div className="flex items-center gap-1.5 font-mono-code text-[11.5px]">
                    <span className="font-bold w-11 shrink-0" style={{ color: methodColor(route.method) }}>
                      {route.method}
                    </span>
                    <span className="truncate text-[var(--text-primary)]">{route.path}</span>
                  </div>
                  <div className="mt-1 flex items-center justify-between text-[10px] font-mono-code text-[var(--text-muted)]">
                    <span className="truncate">{route.sourceFile}:{route.lineNumber}</span>
                    <span className="shrink-0 ml-1">{route.framework}</span>
                  </div>
                </button>
              ))}
            </div>
          )}

          {/* Git-Friendly TOML Collections */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)] flex items-center gap-1">
                <FolderCode className="w-3 h-3" /> .riffwave/api/*.toml
              </span>
              <button
                type="button"
                onClick={() => {
                  const created: HttpRequestSpec = {
                    id: `req-${Date.now()}`,
                    name: "新建接口请求",
                    collection: "custom.toml",
                    method: "GET",
                    url: "{{BASE_URL}}/health",
                    params: [],
                    headers: [{ key: "Accept", value: "application/json", enabled: true }],
                    bodyType: "none",
                    body: "",
                    timeoutMs: 10000,
                    followRedirects: true,
                  };
                  setActiveReq(created);
                }}
                className="rw-btn rw-btn-ghost p-0.5 text-[var(--accent-cyan)]"
                title="新建请求"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </div>

            {requests.map((req) => {
              const selected = activeReq?.id === req.id;
              return (
                <button
                  key={req.id}
                  type="button"
                  onClick={() => {
                    setActiveReq(structuredClone(req));
                    setResponse(null);
                  }}
                  className="w-full text-left rounded-lg px-2.5 py-2 border transition-colors cursor-pointer"
                  style={{
                    backgroundColor: selected ? "var(--bg-selected)" : "var(--bg-inset)",
                    borderColor: selected ? "var(--accent-orange)" : "var(--border-subtle)",
                  }}
                >
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono-code text-[10.5px] font-bold w-10 shrink-0" style={{ color: methodColor(req.method) }}>
                      {req.method}
                    </span>
                    <span className="text-[12px] font-medium truncate">{req.name}</span>
                  </div>
                  <div className="mt-0.5 text-[10.5px] font-mono-code text-[var(--text-muted)] truncate pl-[46px]">
                    {req.collection} · {req.url}
                  </div>
                </button>
              );
            })}
          </div>

          {/* Request History */}
          {mode === "pro" && history.length > 0 && (
            <div className="space-y-1.5 pt-2 border-t" style={{ borderColor: "var(--border-subtle)" }}>
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)] flex items-center gap-1">
                <Clock className="w-3 h-3" /> 最近调用记录
              </span>
              {history.slice(0, 6).map((h) => (
                <div
                  key={h.id}
                  className="px-2 py-1.5 rounded-md flex items-center justify-between gap-2 text-[11px] font-mono-code"
                  style={{ backgroundColor: "var(--bg-inset)" }}
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span style={{ color: methodColor(h.method) }}>{h.method}</span>
                    <span className="truncate text-[var(--text-secondary)]">{h.url.replace(/^https?:\/\/[^/]+/, "")}</span>
                  </div>
                  <span
                    className="shrink-0 font-semibold"
                    style={{ color: h.status >= 400 ? "var(--status-err)" : "var(--status-ok)" }}
                  >
                    {h.status}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* RIGHT MAIN: Request Builder + Response Viewer */}
      <section className="flex-1 flex flex-col min-w-0 min-h-0" style={{ backgroundColor: "var(--bg-canvas)" }}>
        {activeReq ? (
          <>
            {/* URL Bar */}
            <div
              className="p-3 border-b space-y-2 shrink-0"
              style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
            >
              <div className="flex items-center gap-2">
                <select
                  value={activeReq.method}
                  onChange={(e) => setActiveReq({ ...activeReq, method: e.target.value as HttpMethod })}
                  className="rw-input font-mono-code font-bold w-[104px]"
                  style={{ color: methodColor(activeReq.method) }}
                  aria-label="HTTP 请求方法"
                >
                  {METHODS.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  value={activeReq.url}
                  onChange={(e) => setActiveReq({ ...activeReq, url: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleSend();
                  }}
                  placeholder="{{API_URL}}/api/v1/..."
                  className="rw-input flex-1 font-mono-code text-[12.5px]"
                />
                <button
                  type="button"
                  onClick={() => void handleSend()}
                  disabled={sending}
                  className="rw-btn rw-btn-primary px-4"
                >
                  <Play className="w-3.5 h-3.5 fill-current" />
                  {sending ? "请求中..." : "发送"}
                </button>
                <button type="button" onClick={() => void handleSave()} className="rw-btn">
                  <Save className="w-3.5 h-3.5" />
                  存 TOML
                </button>
              </div>
              <div className="flex items-center justify-between text-[11px] font-mono-code text-[var(--text-muted)]">
                <span className="truncate">
                  变量展开预览：<span className="text-[var(--accent-cyan)]">{resolvedPreviewUrl}</span>
                </span>
                <span className="shrink-0 ml-2">环境：{activeEnv.name}</span>
              </div>
            </div>

            {/* Split Request Config / Response Viewer */}
            <div className="flex-1 grid grid-rows-2 min-h-0 divide-y" style={{ borderColor: "var(--border-subtle)" }}>
              {/* Top Half: Request Tabs */}
              <div className="flex flex-col min-h-0" style={{ backgroundColor: "var(--bg-panel)" }}>
                <div
                  className="h-9 px-3 border-b flex items-center justify-between shrink-0"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  <div className="flex items-center gap-1">
                    {(
                      [
                        { id: "params", label: `Params (${activeReq.params.length})` },
                        { id: "headers", label: `Headers (${activeReq.headers.length})` },
                        { id: "body", label: "Body" },
                        { id: "env", label: `环境变量 (${activeEnv.name})` },
                      ] as const
                    ).map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => setReqTab(t.id)}
                        className="px-2.5 py-1 rounded-md text-[11.5px] font-medium cursor-pointer"
                        style={
                          reqTab === t.id
                            ? { backgroundColor: "var(--bg-hover)", color: "var(--text-primary)" }
                            : { color: "var(--text-muted)" }
                        }
                      >
                        {t.label}
                      </button>
                    ))}
                  </div>
                  {reqTab === "body" && (
                    <div className="flex items-center gap-1 text-[11px]">
                      {(["none", "json", "raw", "form"] as const).map((bt) => (
                        <button
                          key={bt}
                          type="button"
                          onClick={() => setActiveReq({ ...activeReq, bodyType: bt })}
                          className="px-2 py-0.5 rounded font-mono-code uppercase cursor-pointer"
                          style={
                            activeReq.bodyType === bt
                              ? { backgroundColor: "var(--accent-orange-soft)", color: "var(--accent-orange)" }
                              : { color: "var(--text-muted)" }
                          }
                        >
                          {bt}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="flex-1 overflow-y-auto p-3">
                  {reqTab === "body" && (
                    activeReq.bodyType === "none" ? (
                      <div className="h-full flex items-center justify-center text-[12px] text-[var(--text-muted)]">
                        当前请求不包含请求体（可在右上角切换 JSON / Raw / Form）
                      </div>
                    ) : (
                      <textarea
                        value={activeReq.body}
                        onChange={(e) => setActiveReq({ ...activeReq, body: e.target.value })}
                        spellCheck={false}
                        className="w-full h-full min-h-[120px] rw-input font-mono-code text-[12px] resize-none leading-relaxed"
                      />
                    )
                  )}

                  {(reqTab === "params" || reqTab === "headers") && (
                    <div className="space-y-1.5">
                      {(reqTab === "params" ? activeReq.params : activeReq.headers).map((kv, idx) => (
                        <div key={idx} className="flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={kv.enabled}
                            onChange={(e) => {
                              const list = [...(reqTab === "params" ? activeReq.params : activeReq.headers)];
                              list[idx] = { ...kv, enabled: e.target.checked };
                              setActiveReq(
                                reqTab === "params"
                                  ? { ...activeReq, params: list }
                                  : { ...activeReq, headers: list }
                              );
                            }}
                            className="accent-[var(--accent-cyan)]"
                          />
                          <input
                            type="text"
                            value={kv.key}
                            onChange={(e) => {
                              const list = [...(reqTab === "params" ? activeReq.params : activeReq.headers)];
                              list[idx] = { ...kv, key: e.target.value };
                              setActiveReq(
                                reqTab === "params"
                                  ? { ...activeReq, params: list }
                                  : { ...activeReq, headers: list }
                              );
                            }}
                            placeholder="Key"
                            className="rw-input flex-1 font-mono-code"
                          />
                          <input
                            type="text"
                            value={kv.value}
                            onChange={(e) => {
                              const list = [...(reqTab === "params" ? activeReq.params : activeReq.headers)];
                              list[idx] = { ...kv, value: e.target.value };
                              setActiveReq(
                                reqTab === "params"
                                  ? { ...activeReq, params: list }
                                  : { ...activeReq, headers: list }
                              );
                            }}
                            placeholder="Value"
                            className="rw-input flex-1 font-mono-code"
                          />
                          <button
                            type="button"
                            onClick={() => {
                              const list = (reqTab === "params" ? activeReq.params : activeReq.headers).filter(
                                (_, i) => i !== idx
                              );
                              setActiveReq(
                                reqTab === "params"
                                  ? { ...activeReq, params: list }
                                  : { ...activeReq, headers: list }
                              );
                            }}
                            className="rw-btn rw-btn-ghost p-1"
                          >
                            <Trash2 className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                          </button>
                        </div>
                      ))}
                      <button
                        type="button"
                        onClick={() => {
                          const list = [
                            ...(reqTab === "params" ? activeReq.params : activeReq.headers),
                            { key: "", value: "", enabled: true },
                          ];
                          setActiveReq(
                            reqTab === "params"
                              ? { ...activeReq, params: list }
                              : { ...activeReq, headers: list }
                          );
                        }}
                        className="rw-btn text-[11px] mt-1"
                      >
                        <Plus className="w-3 h-3" /> 添加一项
                      </button>
                    </div>
                  )}

                  {reqTab === "env" && (
                    <div className="space-y-1.5">
                      {Object.entries(activeEnv.variables).map(([k, v]) => (
                        <div key={k} className="grid grid-cols-3 gap-2 items-center font-mono-code text-[12px]">
                          <span className="text-[var(--accent-cyan)]">{`{{${k}}}`}</span>
                          <input
                            type="text"
                            value={v}
                            onChange={(e) => {
                              const val = e.target.value;
                              setEnvironments((prev) =>
                                prev.map((env) =>
                                  env.name === activeEnv.name
                                    ? { ...env, variables: { ...env.variables, [k]: val } }
                                    : env
                                )
                              );
                            }}
                            className="rw-input col-span-2 font-mono-code"
                          />
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Bottom Half: Response Viewer + 1-Click AI Error Fix */}
              <div className="flex flex-col min-h-0" style={{ backgroundColor: "var(--bg-canvas)" }}>
                <div
                  className="h-10 px-3.5 border-b flex items-center justify-between gap-2 shrink-0"
                  style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
                >
                  <div className="flex items-center gap-2.5">
                    <span className="text-[12px] font-semibold">响应结果</span>
                    {response && (
                      <>
                        <span
                          className="rw-badge font-mono-code font-bold"
                          style={
                            isErrorResponse
                              ? { backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }
                              : { backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }
                          }
                        >
                          {response.status} {response.statusText}
                        </span>
                        <span className="text-[11px] font-mono-code text-[var(--text-muted)]">
                          {response.durationMs} ms · {formatBytes(response.sizeBytes)}
                        </span>
                      </>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    {isErrorResponse && (
                      <button
                        type="button"
                        onClick={handleAiFixError}
                        className="rw-btn rw-btn-primary text-[11.5px]"
                      >
                        <Sparkles className="w-3.5 h-3.5" />
                        报错一键交给 AI 修
                      </button>
                    )}

                    {response && (
                      <div className="flex items-center gap-1">
                        {(["pretty", "raw", "headers"] as const).map((t) => (
                          <button
                            key={t}
                            type="button"
                            onClick={() => setResTab(t)}
                            className="px-2 py-0.5 rounded text-[11px] font-medium cursor-pointer"
                            style={
                              resTab === t
                                ? { backgroundColor: "var(--bg-hover)", color: "var(--text-primary)" }
                                : { color: "var(--text-muted)" }
                            }
                          >
                            {t === "pretty" ? "格式化" : t === "raw" ? "原始" : `Headers (${response.headers.length})`}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                {/* Error Diagnostic Callout Banner */}
                {isErrorResponse && response && (
                  <div
                    className="mx-3.5 mt-2.5 px-3 py-2 rounded-lg border flex items-center justify-between gap-2 shrink-0"
                    style={{
                      backgroundColor: "var(--status-err-soft)",
                      borderColor: "rgba(248, 113, 113, 0.35)",
                    }}
                  >
                    <div className="flex items-center gap-2 text-[11.5px] text-[var(--status-err)]">
                      <AlertOctagon className="w-4 h-4 shrink-0" />
                      <span>
                        已捕获 HTTP {response.status} 诊断上下文，点击右侧按钮可直接携带请求参数与报错堆栈交由 AI Studio 修复代码。
                      </span>
                    </div>
                  </div>
                )}

                <div className="flex-1 overflow-auto p-3.5 font-mono-code text-[12px] leading-[1.6] selectable">
                  {!response ? (
                    <div className="h-full flex flex-col items-center justify-center gap-2 text-[var(--text-muted)]">
                      <Zap className="w-6 h-6 text-[var(--accent-cyan)] opacity-70" />
                      <div className="text-[12.5px]">点击「发送」测试接口（推荐尝试「创建订单并校验库存」体验 500 报错一键交 AI 修复闭环）</div>
                    </div>
                  ) : resTab === "headers" ? (
                    <div className="space-y-1">
                      {response.headers.map((h, i) => (
                        <div key={i} className="flex gap-3">
                          <span className="text-[var(--accent-cyan)] min-w-[180px]">{h.key}:</span>
                          <span className="text-[var(--text-secondary)]">{h.value}</span>
                        </div>
                      ))}
                    </div>
                  ) : resTab === "raw" ? (
                    <pre className="whitespace-pre-wrap break-all text-[var(--text-secondary)]">{response.bodyRaw}</pre>
                  ) : (
                    <div>
                      {(response.bodyPretty || response.bodyRaw).split("\n").map((line, i) => (
                        <div key={i} className="flex">
                          <span className="w-9 text-right pr-3 text-[var(--text-faint)] select-none">{i + 1}</span>
                          <span className="whitespace-pre-wrap flex-1">
                            {tokenizeCodeLine(line, "json").map((tok, ti) => (
                              <span key={ti} className={tok.cls}>
                                {tok.text}
                              </span>
                            ))}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </>
        ) : (
          <div className="flex-1 flex items-center justify-center text-[var(--text-muted)]">
            <FileCode2 className="w-5 h-5 mr-2" /> 请选择或新建一个接口请求
          </div>
        )}
      </section>
    </div>
  );
}
