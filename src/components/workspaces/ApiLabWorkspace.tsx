import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fillRoute, routeParams, routeTitle } from "./api-lab/routeGroups";
import { RunChecks, ContractView } from "./api-lab/RunChecks";
import { withSessionAuth, jsonTemplate } from "./api-lab/checks";
import type { ScanStats } from "@/types/riffwave";
import "./api-lab/workbench.css";
import { FileCode2, PanelLeft } from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
import { t } from "@/lib/i18n-core";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  DiagnosticContext,
  DiscoveredRoute,
  EnvironmentProfile,
  HttpHistoryItem,
  HttpRequestSpec,
  HttpResponseSnapshot,
} from "@/types/riffwave";
import {
  CollectionSidebar,
  type SidebarTabId,
} from "./api-lab/CollectionSidebar";
import { EmptyRequestStage } from "./api-lab/EmptyRequestStage";
import { EnvironmentModal } from "./api-lab/EnvironmentModal";
import {
  RequestTabsPane,
  RequestTopBar,
  type SplitOrientation,
} from "./api-lab/RequestBuilder";
import { ResponseInspector } from "./api-lab/ResponseInspector";
import {
  buildResolvedUrl,
  createBlankRequest,
  deriveRequestName,
  isRequestEqual,
  normalizeCollectionFilename,
} from "./api-lab/utils";

const SPLIT_STORAGE_KEY = "rw.apilab.split.v1";
const SPLIT_RATIO_KEY = "rw.apilab.splitRatio.v1";

function loadSplitRatio(): number {
  try {
    const n = Number(localStorage.getItem(SPLIT_RATIO_KEY));
    if (Number.isFinite(n) && n >= 20 && n <= 80) return n;
  } catch {
    // ignore
  }
  return 50;
}

function translateSessionAuthError(
  msg: string,
  tr: (zh: string, en: string) => string
): string {
  switch (msg) {
    case "请先在当前环境变量中配置 BASE_URL 后再使用会话认证":
      return tr(msg, "Configure BASE_URL in the active environment before using session auth");
    case "BASE_URL 或请求地址格式无效，无法校验同源认证":
      return tr(msg, "Invalid BASE_URL or request URL; cannot verify same-origin auth");
    case "认证仅限当前环境 BASE_URL 同源地址":
      return tr(msg, "Session auth is restricted to the active BASE_URL origin");
    default:
      return msg;
  }
}

export function ApiLabWorkspace() {
  const { tr, lang } = useI18n();
  const {
    workspacePath,
    activeTab,
    launchpadOpen,
    openCodeLocation,
    hasWorkspace,
    isTauri,
    sidebarOpen,
    setSidebarOpen,
    handoffToAi,
    notify,
  } = useWorkbench();

  const [requests, setRequests] = useState<HttpRequestSpec[]>([]);
  const [environments, setEnvironments] = useState<EnvironmentProfile[]>([
    { name: "dev", variables: {} },
  ]);
  const [activeEnvName, setActiveEnvName] = useState("dev");
  const [history, setHistory] = useState<HttpHistoryItem[]>([]);
  const [discoveredRoutes, setDiscoveredRoutes] = useState<DiscoveredRoute[]>(
    []
  );
  const [hasScannedRoutes, setHasScannedRoutes] = useState(false);
  const [scanning, setScanning] = useState(false);

  const [sidebarTab, setSidebarTab] = useState<SidebarTabId>("collections");
  const [activeReq, setActiveReq] = useState<HttpRequestSpec | null>(null);
  const [stats,setStats] = useState<ScanStats>();
  const [testing,setTesting] = useState(false);
  const [auth,setAuth] = useState(new Map<string,string>());
  const [sending, setSending] = useState(false);
  const [source, setSource] = useState<{ id: string; route: DiscoveredRoute; values: Record<string, string> } | null>(null);
  const selected = source && activeReq?.id === source.id ? source : null;
  const currentRequest = useRef(activeReq);
  currentRequest.current = activeReq;
  const workspacePathRef = useRef(workspacePath);
  workspacePathRef.current = workspacePath;
  const sendSeqRef = useRef(0);
  const scanSeqRef = useRef(0);
  const shown = activeTab === "api" && !launchpadOpen;
  const [response, setResponse] = useState<HttpResponseSnapshot | null>(null);
  const [envModalOpen, setEnvModalOpen] = useState(false);

  const [splitOrientation, setSplitOrientation] = useState<SplitOrientation>(
    () => {
      try {
        const saved = localStorage.getItem(SPLIT_STORAGE_KEY);
        if (saved === "horizontal" || saved === "vertical") return saved;
      } catch {
        // ignore
      }
      return "vertical";
    }
  );

  const [splitRatio, setSplitRatio] = useState<number>(loadSplitRatio);
  const [draggingSplit, setDraggingSplit] = useState(false);
  const splitWrapRef = useRef<HTMLDivElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);

  // Reset workspace-scoped state & load persisted collections/environments/history whenever workspace changes
  useEffect(() => {
    let cancelled = false;
    // Clear project-scoped request, routes, response, and session Bearer tokens immediately to prevent cross-project leaks
    setActiveReq(null);
    setResponse(null);
    setDiscoveredRoutes([]);
    setHasScannedRoutes(false);
    setStats(undefined);
    setSource(null);
    setAuth(new Map());
    setSending(false);
    sendSeqRef.current += 1;
    scanSeqRef.current += 1;

    void (async () => {
      try {
        const data = await riffwaveApi.httpLoadCollections(workspacePath);
        if (cancelled) return;
        const envs =
          data.environments.length > 0
            ? data.environments
            : [{ name: "dev", variables: {} }];
        setRequests(data.requests);
        setEnvironments(envs);
        setActiveEnvName((prev) =>
          envs.some((e) => e.name === prev) ? prev : envs[0].name
        );
        setHistory(data.history);
        setResponse(null);
        setActiveReq(
          data.requests.length > 0 ? structuredClone(data.requests[0]) : null
        );
      } catch (err) {
        if (!cancelled) {
          notify(
            "error",
            t("加载 API Lab 集合失败", "Failed to load API Lab collections"),
            err instanceof Error ? err.message : String(err)
          );
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [workspacePath, notify]);

  // Auto-collapse sidebar gracefully on narrow viewports
  useEffect(() => {
    if (!shown) return;
    const onResize = () => {
      if (window.innerWidth < 900) {
        setSidebarOpen(false);
      }
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [setSidebarOpen, shown]);

  const activeEnv = useMemo<EnvironmentProfile>(
    () =>
      environments.find((e) => e.name === activeEnvName) ??
      environments[0] ?? { name: "dev", variables: {} },
    [environments, activeEnvName]
  );

  const savedMatch = useMemo(
    () =>
      activeReq ? requests.find((r) => r.id === activeReq.id) ?? null : null,
    [activeReq, requests]
  );

  const isDirty = useMemo(
    () => Boolean(activeReq && (!savedMatch || !isRequestEqual(activeReq, savedMatch))),
    [activeReq, savedMatch]
  );

  const focusUrlSoon = useCallback(() => {
    window.requestAnimationFrame(() => {
      urlInputRef.current?.focus();
    });
  }, []);

  const handleCreateRequest = useCallback(
    (overrides?: Partial<HttpRequestSpec>) => {
      const fresh = createBlankRequest(overrides);
      setActiveReq(fresh);
      setResponse(null);
      setSidebarTab("collections");
      focusUrlSoon();
    },
    [focusUrlSoon]
  );

  const handleSelectRequest = useCallback((req: HttpRequestSpec) => {
    setActiveReq(structuredClone(req));
    setResponse(null);
  }, []);

  const handleDuplicateRequest = useCallback(
    async (req: HttpRequestSpec) => {
      const cloned: HttpRequestSpec = {
        ...structuredClone(req),
        id: `req-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
        name: `${req.name} (${tr("副本", "Copy")})`,
      };
      try {
        const saved = await riffwaveApi.httpSaveRequest(workspacePath, cloned);
        setRequests((prev) => [...prev, saved]);
        setActiveReq(structuredClone(saved));
        setResponse(null);
        notify("success", tr("已复制请求", "Request duplicated"), saved.name);
      } catch (err) {
        notify(
          "error",
          tr("复制请求失败", "Failed to duplicate request"),
          err instanceof Error ? err.message : String(err)
        );
      }
    },
    [notify, tr, workspacePath]
  );

  const handleDeleteRequest = useCallback(
    async (requestId: string) => {
      try {
        const remaining = await riffwaveApi.httpDeleteRequest(
          workspacePath,
          requestId
        );
        setRequests(remaining);
        if (activeReq?.id === requestId) {
          setActiveReq(
            remaining.length > 0 ? structuredClone(remaining[0]) : null
          );
          setResponse(null);
        }
        notify("info", tr("已删除请求", "Request deleted"));
      } catch (err) {
        notify(
          "error",
          tr("删除请求失败", "Failed to delete request"),
          err instanceof Error ? err.message : String(err)
        );
      }
    },
    [activeReq?.id, notify, tr, workspacePath]
  );

  const handleScanRoutes = useCallback(async () => {
    if (scanning || !hasWorkspace) return;
    const reqSeq = ++scanSeqRef.current;
    const targetWs = workspacePath;
    setSidebarOpen(true);
    setSidebarTab("routes");
    setScanning(true);
    try {
      const report = await riffwaveApi.httpDiscoverRoutes(targetWs);
      if (reqSeq !== scanSeqRef.current || workspacePathRef.current !== targetWs) return;
      const found = Array.isArray(report) ? report : report.routes;
      setStats(Array.isArray(report) ? undefined : report.stats);
      setDiscoveredRoutes(found);
      setHasScannedRoutes(true);
      if (found.length > 0) return;
      if (!isTauri) {
        notify(
          "info",
          tr("Web 预览模式不支持本地代码扫描", "Local code scanning is unavailable in Web preview"),
          tr("运行 pnpm tauri dev 后可自动提取项目路由", "Run pnpm tauri dev to extract project routes automatically")
        );
      } else {
        notify("info", tr("扫描完成，未发现匹配的框架路由", "Scan complete — no matching framework routes found"));
      }
    } catch (err) {
      if (reqSeq !== scanSeqRef.current) return;
      notify(
        "error",
        tr("扫描路由失败", "Failed to scan routes"),
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      if (reqSeq === scanSeqRef.current) {
        setScanning(false);
      }
    }
  }, [hasWorkspace, isTauri, notify, setSidebarOpen, tr, workspacePath, scanning]);

  const handleSelectRoute = useCallback(
    (route: DiscoveredRoute) => {
      const hasBody = route.bodyKind ? route.bodyKind === "json" : ["POST", "PUT", "PATCH"].includes(route.method);
      const created = createBlankRequest({
        name: routeTitle(route),
        collection: "discovered.toml",
        params: (route.queryParams ?? []).map((key) => ({ key, value: "", enabled: true })),
        method: route.method,
        url: `{{BASE_URL}}${route.path}`,
        headers: hasBody
          ? [{ key: "Content-Type", value: "application/json", enabled: true }]
          : [{ key: "Accept", value: "application/json", enabled: true }],
        bodyType: hasBody ? "json" : "none",
        body: hasBody ? (route.contract?.requestFields.length ? jsonTemplate(route.contract.requestFields) : "{\n  \n}") : "",
      });
      setSource({ id: created.id, route, values: {} });
      setActiveReq(created);
      setResponse(null);
      focusUrlSoon();
    },
    [focusUrlSoon]
  );

  const handleSelectHistoryItem = useCallback(
    (item: HttpHistoryItem) => {
      const existing = requests.find((r) => {
        const { resolved } = buildResolvedUrl(
          r.url,
          r.params,
          activeEnv.variables
        );
        return (
          r.method === item.method &&
          (r.url === item.url || resolved === item.url)
        );
      });

      if (existing) {
        setActiveReq(structuredClone(existing));
      } else {
        setActiveReq(
          createBlankRequest({
            name: deriveRequestName(item.method, item.url),
            method: item.method,
            url: item.url,
          })
        );
      }
      setResponse(null);
    },
    [activeEnv.variables, requests]
  );

  const handleClearHistory = useCallback(async () => {
    try {
      await riffwaveApi.httpClearHistory(workspacePath);
      setHistory([]);
      notify("info", tr("已清空请求历史", "Request history cleared"));
    } catch (err) {
      notify(
        "error",
        tr("清空历史失败", "Failed to clear history"),
        err instanceof Error ? err.message : String(err)
      );
    }
  }, [notify, tr, workspacePath]);

  const handleSave = useCallback(async () => {
    if (!activeReq) return;
    const normalized: HttpRequestSpec = {
      ...activeReq,
      name:
        activeReq.name.trim() ||
        deriveRequestName(activeReq.method, activeReq.url),
      collection: normalizeCollectionFilename(activeReq.collection),
    };
    try {
      const saved = await riffwaveApi.httpSaveRequest(
        workspacePath,
        normalized
      );
      setRequests((prev) => {
        const exists = prev.some((r) => r.id === saved.id);
        return exists
          ? prev.map((r) => (r.id === saved.id ? saved : r))
          : [...prev, saved];
      });
      setActiveReq(structuredClone(saved));
      notify("success", tr("请求已保存", "Request saved"), `.riffwave/api/${saved.collection}`);
    } catch (err) {
      notify(
        "error",
        tr("保存请求失败", "Failed to save request"),
        err instanceof Error ? err.message : String(err)
      );
    }
  }, [activeReq, notify, tr, workspacePath]);

  const handleSend = useCallback(async () => {
    if (!activeReq || sending) return;
    if (!activeReq.url.trim()) {
      notify("warn", tr("请先输入请求 URL", "Please enter a request URL"));
      focusUrlSoon();
      return;
    }

    if (routeParams(activeReq.url).length || /\$\{[^}]+\}/.test(activeReq.url)) {
      notify("warn", tr("请先补全路径参数或配置占位符", "Please fill in path parameters or placeholder variables first"));
      return;
    }
    const { resolved, unresolvedVars } = buildResolvedUrl(
      activeReq.url,
      activeReq.params,
      activeEnv.variables
    );

    const extraUnresolved = new Set<string>(unresolvedVars);
    const scanVars = (text: string) => {
      for (const m of text.matchAll(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g)) {
        const key = m[1];
        if (!activeEnv.variables[key]) extraUnresolved.add(key);
      }
    };
    for (const h of activeReq.headers) {
      if (h.enabled) {
        scanVars(h.key);
        scanVars(h.value);
      }
    }
    if (activeReq.body) scanVars(activeReq.body);

    if (extraUnresolved.size > 0) {
      const varList = Array.from(extraUnresolved).map((v) => `{{${v}}}`).join(", ");
      notify(
        "warn",
        tr(`存在未配置的环境变量：${varList}`, `Undefined environment variables: ${varList}`),
        tr("请点击右上角「环境变量」按钮设置变量值", "Click the Environments button in the top bar to configure values")
      );
      setEnvModalOpen(true);
      return;
    }

    const sendSeq = ++sendSeqRef.current;
    const reqId = activeReq.id;
    const targetWs = workspacePath;
    setSending(true);
    const startedAt = performance.now();
    try {
      const prevTopHistoryId = history[0]?.id;
      const spec = withSessionAuth(activeReq, activeEnv, auth.get(activeEnv.name) ?? "", resolved);
      const snap = await riffwaveApi.httpExecuteRequest(spec, activeEnv, targetWs);
      if (sendSeq !== sendSeqRef.current || workspacePathRef.current !== targetWs) return;
      if (currentRequest.current?.id === reqId) setResponse(snap);

      // Refresh persisted history from backend/localStorage to stay in sync without duplicates
      const refreshed = await riffwaveApi
        .httpLoadCollections(targetWs)
        .catch(() => null);
      if (workspacePathRef.current !== targetWs) return;
      if (
        refreshed &&
        refreshed.history.length > 0 &&
        refreshed.history[0]?.id !== prevTopHistoryId
      ) {
        setHistory(refreshed.history);
      } else {
        setHistory((prev) => [
          {
            id: `h-${Date.now()}`,
            timestamp: new Date().toLocaleTimeString(lang === "en" ? "en-US" : "zh-CN"),
            method: activeReq.method,
            url: resolved || activeReq.url,
            status: snap.status,
            durationMs: snap.durationMs,
          },
          ...prev.slice(0, 49),
        ]);
      }

      if (snap.status >= 400 || snap.status === 0) {
        notify(
          "warn",
          tr(
            `接口返回 HTTP ${snap.status || "异常"}`,
            `Endpoint returned HTTP ${snap.status || "Error"}`
          ),
          tr("可点击「交给 AI 排查后端代码」立即诊断", "Click \"Ask AI to Debug Backend\" to diagnose immediately")
        );
      }
    } catch (err) {
      if (sendSeq !== sendSeqRef.current || workspacePathRef.current !== targetWs) return;
      if (currentRequest.current?.id !== reqId) return;
      const elapsed = Math.round(performance.now() - startedAt);
      const rawErrMsg = err instanceof Error ? err.message : String(err);
      const errMsg = translateSessionAuthError(rawErrMsg, tr);
      setResponse({
        status: 0,
        statusText: tr("请求失败", "Request Failed"),
        durationMs: elapsed,
        sizeBytes: 0,
        contentType: "text/plain",
        headers: [],
        bodyRaw: "",
        bodyPretty: "",
        errorMessage: errMsg,
      });
      notify("error", tr("请求未能完成", "Request failed"), errMsg);
    } finally {
      if (sendSeq === sendSeqRef.current) {
        setSending(false);
      }
    }
  }, [
    auth,
    activeEnv,
    activeReq,
    focusUrlSoon,
    history,
    lang,
    notify,
    sending,
    tr,
    workspacePath,
  ]);

  const handleSaveEnvironments = useCallback(
    async (nextEnvs: EnvironmentProfile[], nextActiveName: string) => {
      const saved = await riffwaveApi.httpSaveEnvironments(
        workspacePath,
        nextEnvs
      );
      setEnvironments(saved);
      setActiveEnvName(
        saved.some((e) => e.name === nextActiveName)
          ? nextActiveName
          : saved[0]?.name ?? "dev"
      );
      notify(
        "success",
        tr("环境变量已保存", "Environments saved"),
        tr(`当前激活环境：${nextActiveName}`, `Active environment: ${nextActiveName}`)
      );
    },
    [notify, tr, workspacePath]
  );

  const handleHandoffToAi = useCallback(() => {
    if (!activeReq || !response) return;
    const { resolved } = buildResolvedUrl(
      activeReq.url,
      activeReq.params,
      activeEnv.variables
    );
    const finalUrl = resolved || activeReq.url;
    const excerpt = (
      response.bodyPretty ||
      response.bodyRaw ||
      response.errorMessage ||
      ""
    );
    const diag: DiagnosticContext = response.diagnostic ?? {
      id: `diag-http-${Date.now()}`,
      source: "http_failure",
      severity:
        response.status >= 500 || response.status === 0 ? "error" : "warning",
      title:
        response.status > 0
          ? `HTTP ${response.status} ${response.statusText} · ${activeReq.method} ${finalUrl}`
          : tr(`HTTP 请求失败 · ${activeReq.method} ${finalUrl}`, `HTTP Request Failed · ${activeReq.method} ${finalUrl}`),
      summary:
        response.errorMessage ||
        tr(
          `请求返回状态码 ${response.status} ${response.statusText}，耗时 ${response.durationMs} ms。`,
          `Request returned status ${response.status} ${response.statusText} in ${response.durationMs} ms.`
        ),
      createdAt: new Date().toLocaleTimeString(lang === "en" ? "en-US" : "zh-CN"),
      metadata: {
        method: activeReq.method,
        url: finalUrl,
        status: String(response.status),
        durationMs: `${response.durationMs} ms`,
      },
      rawExcerpt: excerpt.slice(0, 2000),
      suggestedPromptZh: `API 调试请求 ${activeReq.method} ${finalUrl} 返回状态码 ${response.status || "网络错误"}（耗时 ${response.durationMs} ms），请结合后端代码排查根因并给出修复方案：\n\n${excerpt.slice(0, 1500)}`,
      suggestedPromptEn: `API debug request ${activeReq.method} ${finalUrl} returned status ${response.status || "network error"} (${response.durationMs} ms). Please trace the backend code to identify the root cause and suggest a fix:\n\n${excerpt.slice(0, 1500)}`,
    };
    handoffToAi(diag);
  }, [activeEnv.variables, activeReq, handoffToAi, lang, response, tr]);

  const handleToggleSplit = useCallback(() => {
    setSplitOrientation((prev) => {
      const next: SplitOrientation =
        prev === "vertical" ? "horizontal" : "vertical";
      try {
        localStorage.setItem(SPLIT_STORAGE_KEY, next);
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  // Keyboard shortcuts: Ctrl+Enter to Send, Ctrl+S to Save
  useEffect(() => {
    if (!shown || testing) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (envModalOpen || e.isComposing || e.defaultPrevented || (e.target as HTMLElement)?.closest(".xterm")) return;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key === "Enter" && activeReq) {
        e.preventDefault();
        void handleSend();
      } else if (mod && e.key.toLowerCase() === "s" && activeReq) {
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeReq, envModalOpen, handleSave, handleSend, shown, testing]);

  const effectiveSplit: SplitOrientation = splitOrientation;

  return (
    <div className="rw-lab flex-1 flex min-h-0 min-w-0 overflow-hidden">
      {shown && testing && <RunChecks requests={requests} env={activeEnv} token={auth.get(activeEnv.name)??""}
        workspace={workspacePath} setToken={value=>setAuth(prev=>new Map(prev).set(activeEnv.name,value))}
        close={()=>{
          setTesting(false);
          void riffwaveApi.httpLoadCollections(workspacePath).then(data=>setHistory(data.history)).catch(()=>{});
        }}/>}
      {/* LEFT COLLAPSIBLE COLLECTION / ROUTES / HISTORY SIDEBAR */}
      {sidebarOpen && (
        <CollectionSidebar
          stats={stats}
          selectedRoute={selected?.route}
          activeTab={sidebarTab}
          onTabChange={setSidebarTab}
          requests={requests}
          activeRequestId={activeReq?.id ?? null}
          discoveredRoutes={discoveredRoutes}
          hasScannedRoutes={hasScannedRoutes}
          scanning={scanning}
          history={history}
          onSelectRequest={handleSelectRequest}
          onCreateRequest={() => handleCreateRequest()}
          onDuplicateRequest={(req) => void handleDuplicateRequest(req)}
          onDeleteRequest={(id) => void handleDeleteRequest(id)}
          onScanRoutes={() => void handleScanRoutes()}
          onSelectRoute={handleSelectRoute}
          onSelectHistoryItem={handleSelectHistoryItem}
          onClearHistory={() => void handleClearHistory()}
        />
      )}

      {/* RIGHT MAIN STAGE */}
      <section
        className="flex-1 flex flex-col min-w-0 min-h-0"
        style={{ backgroundColor: "var(--bg-canvas)" }}
      >
        {activeReq ? (
          <>
            <RequestTopBar
              onChecks={()=>setTesting(true)} hasToken={!!auth.get(activeEnv.name)}
              sidebarOpen={sidebarOpen}
              onToggleSidebar={() => setSidebarOpen((v) => !v)}
              splitOrientation={effectiveSplit}
              onToggleSplitOrientation={handleToggleSplit}
              activeReq={activeReq}
              isDirty={isDirty}
              isSavedInCollection={Boolean(savedMatch)}
              environments={environments}
              activeEnv={activeEnv}
              onSelectEnvName={setActiveEnvName}
              onOpenEnvModal={() => setEnvModalOpen(true)}
              onChangeReq={setActiveReq}
              onSend={() => void handleSend()}
              onSave={() => void handleSave()}
              sending={sending}
              urlInputRef={urlInputRef}
              onCopyFeedback={(msg) => notify("success", msg)}
            />

            {selected && (
              <div className="flex flex-wrap gap-2 px-3 py-1.5 items-center text-caption border-b border-[var(--border-subtle)] bg-[var(--bg-panel)]">
                <button className="rw-btn max-w-[50%] text-caption" title={selected.route.sourceFile}
                  onClick={() => openCodeLocation({path: selected.route.sourceFile, line: selected.route.lineNumber})}>
                  <FileCode2 className="w-3.5 h-3.5 shrink-0 text-[var(--accent-primary)]" />
                  <span className="truncate">{selected.route.sourceFile.split("/").pop()}:{selected.route.lineNumber} · {selected.route.handlerName}</span>
                </button>
                <span className="text-[var(--text-muted)]">{selected.route.framework}</span>
                {selected.route.contract && (selected.route.contract.params.length>0 || selected.route.contract.responseType) && <ContractView key={selected.id} data={selected.route.contract}/>}
                {selected.route.framework === "Django" && (
                  <span className="text-[var(--status-warn)]">
                    {tr("URL 声明未指定方法，请核对", "URL pattern does not specify HTTP method — please verify")}
                  </span>
                )}
                {selected.route.bodyKind === "multipart" && (
                  <span className="text-[var(--status-warn)]">
                    {tr("需要 multipart 文件上传", "Requires multipart file upload")}
                  </span>
                )}
                {activeReq.url === "{{BASE_URL}}" + fillRoute(selected.route.path, selected.values) &&
                  routeParams(selected.route.path).map((key) => (
                    <label key={key} className="flex gap-1.5 items-center">
                      {key}
                      <input className="rw-input px-2 py-1 w-[115px] font-mono-code" placeholder={tr("路径参数", "Path param")}
                        value={Object.hasOwn(selected.values, key) ? selected.values[key] : ""}
                        onChange={(e) => {
                          const values = { ...selected.values, [key]: e.target.value };
                          setSource({ ...selected, values });
                          setActiveReq({ ...activeReq, url: "{{BASE_URL}}" + fillRoute(selected.route.path, values) });
                          setResponse(null);
                        }} />
                    </label>
                  ))}
              </div>
            )}

            {/* Resizable Split Request Config / Response Inspector */}
            <div
              ref={splitWrapRef}
              className={`flex-1 min-h-0 flex ${
                effectiveSplit === "horizontal" ? "flex-row" : "flex-col"
              }`}
            >
              <div
                className="min-w-0 min-h-0 flex flex-col"
                style={{
                  flexBasis: `${splitRatio}%`,
                  flexGrow: 0,
                  flexShrink: 0,
                }}
              >
                <RequestTabsPane
                  key={activeReq.id}
                  activeReq={activeReq}
                  onChangeReq={setActiveReq}
                />
              </div>

              <div
                role="separator"
                aria-orientation={effectiveSplit === "horizontal" ? "vertical" : "horizontal"}
                aria-label={tr("调整请求与响应分栏比例", "Resize request and response split")}
                data-orientation={effectiveSplit === "horizontal" ? "vertical" : "horizontal"}
                data-dragging={draggingSplit ? "true" : "false"}
                className="rw-resizer"
                title={tr("拖动调整比例，双击重置为 50%", "Drag to resize, double-click to reset to 50%")}
                onDoubleClick={() => {
                  setSplitRatio(50);
                  try {
                    localStorage.setItem(SPLIT_RATIO_KEY, "50");
                  } catch {
                    // ignore
                  }
                }}
                onPointerDown={(e) => {
                  e.preventDefault();
                  e.currentTarget.setPointerCapture(e.pointerId);
                  setDraggingSplit(true);
                }}
                onPointerMove={(e) => {
                  if (!draggingSplit || !splitWrapRef.current) return;
                  const rect = splitWrapRef.current.getBoundingClientRect();
                  const raw =
                    effectiveSplit === "horizontal"
                      ? ((e.clientX - rect.left) / Math.max(1, rect.width)) * 100
                      : ((e.clientY - rect.top) / Math.max(1, rect.height)) * 100;
                  const clamped = Math.max(20, Math.min(80, Math.round(raw * 10) / 10));
                  setSplitRatio(clamped);
                }}
                onPointerUp={(e) => {
                  if (!draggingSplit) return;
                  try {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  } catch {
                    // ignore
                  }
                  setDraggingSplit(false);
                  try {
                    localStorage.setItem(SPLIT_RATIO_KEY, String(splitRatio));
                  } catch {
                    // ignore
                  }
                }}
                onPointerCancel={() => setDraggingSplit(false)}
              />

              <div className="flex-1 min-w-0 min-h-0 flex flex-col">
                <ResponseInspector
                  isTauri={isTauri}
                  sending={sending}
                  response={response}
                  onHandoffToAi={handleHandoffToAi}
                  onCopyFeedback={(msg) => notify("success", msg)}
                />
              </div>
            </div>
          </>
        ) : (
          <>
            {/* Quiet Sub-Header in Empty State */}
            <div
              className="h-10 px-3 border-b flex items-center gap-2 shrink-0"
              style={{
                backgroundColor: "var(--bg-canvas)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <button
                type="button"
                onClick={() => setSidebarOpen((v) => !v)}
                className="rw-btn rw-btn-ghost p-1.5"
                title={
                  sidebarOpen
                    ? tr("收起集合侧栏 (Ctrl+B)", "Collapse sidebar (Ctrl+B)")
                    : tr("展开集合侧栏 (Ctrl+B)", "Expand sidebar (Ctrl+B)")
                }
                aria-label={tr("切换集合侧栏", "Toggle collections sidebar")}
              >
                <PanelLeft className="w-4 h-4" />
              </button>
              <span className="text-body-sm font-semibold text-[var(--text-primary)]">
                API Lab
              </span>
            </div>

            <EmptyRequestStage
              isTauri={isTauri}
              hasWorkspace={hasWorkspace}
              scanning={scanning}
              onCreateRequest={() => handleCreateRequest()}
              onCreateBlankGet={() =>
                handleCreateRequest({
                  name: tr("空白 GET 请求", "Blank GET Request"),
                  method: "GET",
                  url: "",
                  bodyType: "none",
                })
              }
              onScanRoutes={() => void handleScanRoutes()}
            />
          </>
        )}
      </section>

      {/* NATIVE <dialog> ENVIRONMENT VARIABLE MANAGER */}
      <EnvironmentModal
        open={shown && envModalOpen}
        environments={environments}
        activeEnvName={activeEnv.name}
        onClose={() => setEnvModalOpen(false)}
        onSave={async (...args)=>{await handleSaveEnvironments(...args);setAuth(new Map());}}
      />
    </div>
  );
}
