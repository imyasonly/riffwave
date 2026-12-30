import { useMemo, useState, type RefObject } from "react";
import { Switch } from "@/components/ui";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/keyboard";
import {
  ClipboardCheck,
  AlertTriangle,
  Braces,
  Check,
  Columns2,
  FolderGit2,
  Loader2,
  PanelLeft,
  Play,
  Plus,
  Rows2,
  Save,
  SlidersHorizontal,
  Terminal,
  Trash2,
} from "lucide-react";
import type {
  EnvironmentProfile,
  HttpMethod,
  HttpRequestSpec,
  KeyValuePair,
} from "@/types/riffwave";
import {
  buildResolvedUrl,
  generateCurlCommand,
  HEADER_PRESETS,
  HTTP_METHODS,
  methodStyle,
  normalizeCollectionFilename,
  TIMEOUT_PRESETS_MS,
  validateJsonBody,
} from "./utils";

export type RequestEditorTab = "params" | "headers" | "body" | "settings";
export type SplitOrientation = "vertical" | "horizontal";

interface RequestTopBarProps {
  onChecks:()=>void;
  hasToken:boolean;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  splitOrientation: SplitOrientation;
  onToggleSplitOrientation: () => void;
  activeReq: HttpRequestSpec;
  isDirty: boolean;
  isSavedInCollection: boolean;
  environments: EnvironmentProfile[];
  activeEnv: EnvironmentProfile;
  onSelectEnvName: (name: string) => void;
  onOpenEnvModal: () => void;
  onChangeReq: (next: HttpRequestSpec) => void;
  onSend: () => void;
  onSave: () => void;
  sending: boolean;
  urlInputRef: RefObject<HTMLInputElement | null>;
  onCopyFeedback: (message: string) => void;
}

export function RequestTopBar({
  onChecks,hasToken,
  sidebarOpen,
  onToggleSidebar,
  splitOrientation,
  onToggleSplitOrientation,
  activeReq,
  isDirty,
  isSavedInCollection,
  environments,
  activeEnv,
  onSelectEnvName,
  onOpenEnvModal,
  onChangeReq,
  onSend,
  onSave,
  sending,
  urlInputRef,
  onCopyFeedback,
}: RequestTopBarProps) {
  const { tr } = useI18n();
  const [copiedCurl, setCopiedCurl] = useState(false);

  const resolvedInfo = useMemo(
    () => buildResolvedUrl(activeReq.url, activeReq.params, activeEnv.variables),
    [activeReq.url, activeReq.params, activeEnv.variables]
  );

  const mStyle = methodStyle(activeReq.method);

  const handleCopyCurl = async () => {
    const cmd = generateCurlCommand(activeReq, activeEnv);
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCurl(true);
      onCopyFeedback(tr("已复制 cURL 命令到剪贴板", "cURL command copied to clipboard"));
      window.setTimeout(() => setCopiedCurl(false), 1600);
    } catch {
      onCopyFeedback(tr("无法访问系统剪贴板", "Unable to access system clipboard"));
    }
  };

  return (
    <div className="rw-request shrink-0">
      {/* Quiet Sub-Header: Sidebar Toggle + Editable Request Name + Split Toggle */}
      <div
        className="h-10 px-3 border-b flex items-center justify-between gap-2"
        style={{
          backgroundColor: "var(--bg-canvas)",
          borderColor: "var(--border-subtle)",
        }}
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <button
            type="button"
            onClick={onToggleSidebar}
            className="rw-btn rw-btn-ghost p-1.5 shrink-0"
            title={
              sidebarOpen
                ? tr("收起集合侧栏 (Ctrl+B)", "Collapse sidebar (Ctrl+B)")
                : tr("展开集合侧栏 (Ctrl+B)", "Expand sidebar (Ctrl+B)")
            }
            aria-label={tr("切换集合侧栏", "Toggle collections sidebar")}
          >
            <PanelLeft className="w-4 h-4" />
          </button>

          <input
            type="text"
            value={activeReq.name}
            onChange={(e) =>
              onChangeReq({ ...activeReq, name: e.target.value })
            }
            placeholder={tr("输入请求名称...", "Request name...")}
            aria-label={tr("请求名称", "Request name")}
            className="bg-transparent border border-transparent hover:border-[var(--border-default)] focus:border-[var(--accent-primary)] focus:bg-[var(--bg-inset)] rounded-[var(--radius-sm)] px-2 py-0.5 text-body-sm font-semibold text-[var(--text-primary)] min-w-0 flex-1 max-w-[380px] transition-colors outline-none"
          />

          {(!isSavedInCollection || isDirty) && (
            <span
              className="rw-badge text-caption shrink-0"
              style={{
                backgroundColor: "var(--accent-primary-soft)",
                color: "var(--accent-primary)",
              }}
            >
              {tr("未保存", "Unsaved")}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            className="rw-btn rw-checks"
            onClick={onChecks}
            title={tr("管理会话认证、批量运行与断言", "Manage session auth, batch runs, and assertions")}
          >
            <ClipboardCheck size={14} />
            {hasToken ? tr("令牌已设 · ", "Token Set · ") : ""}
            {tr("批量测试", "Batch Checks")}
          </button>
          <span
            className="hidden lg:inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-sm)] text-caption font-mono-code text-[var(--text-muted)] border"
            style={{
              backgroundColor: "var(--bg-inset)",
              borderColor: "var(--border-subtle)",
            }}
            title={tr(
              `Git 友好配置文件路径：.riffwave/api/${activeReq.collection}`,
              `Git-friendly config path: .riffwave/api/${activeReq.collection}`
            )}
          >
            <FolderGit2 className="w-3 h-3 text-[var(--text-muted)]" />
            .riffwave/api/{activeReq.collection}
          </span>

          <button
            type="button"
            onClick={onToggleSplitOrientation}
            className="rw-btn rw-btn-ghost px-2 py-1 text-footnote"
            title={
              splitOrientation === "vertical"
                ? tr("切换为左右并排分栏", "Switch to side-by-side split")
                : tr("切换为上下分栏", "Switch to top-bottom split")
            }
          >
            {splitOrientation === "vertical" ? (
              <Columns2 className="w-3.5 h-3.5" />
            ) : (
              <Rows2 className="w-3.5 h-3.5" />
            )}
            <span>
              {splitOrientation === "vertical" ? tr("左右分栏", "Split H") : tr("上下分栏", "Split V")}
            </span>
          </button>
        </div>
      </div>

      {/* Full-Width Top URL Bar */}
      <div
        className="px-3 py-2.5 border-b space-y-2"
        style={{
          backgroundColor: "var(--bg-panel)",
          borderColor: "var(--border-subtle)",
        }}
      >
        <div className="flex flex-wrap items-center gap-2">
          {/* Method + URL Combined Group */}
          <div className="rw-endpoint flex items-center flex-1 min-w-[210px]">
            <select
              value={activeReq.method}
              onChange={(e) => {
                const nextMethod = e.target.value as HttpMethod;
                const nextBodyType =
                  (nextMethod === "POST" ||
                    nextMethod === "PUT" ||
                    nextMethod === "PATCH") &&
                  activeReq.bodyType === "none"
                    ? "json"
                    : activeReq.bodyType;
                onChangeReq({
                  ...activeReq,
                  method: nextMethod,
                  bodyType: nextBodyType,
                });
              }}
              aria-label={tr("HTTP 方法", "HTTP method")}
              className="rw-input font-mono-code font-semibold text-footnote w-[96px] shrink-0 cursor-pointer"
              style={{
                color: mStyle.color,
                backgroundColor: mStyle.bg,
                borderColor: "var(--border-default)",
              }}
            >
              {HTTP_METHODS.map((m) => (
                <option
                  key={m}
                  value={m}
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    color: "var(--text-primary)",
                  }}
                >
                  {m}
                </option>
              ))}
            </select>

            <input
              ref={urlInputRef}
              type="text"
              value={activeReq.url}
              onChange={(e) =>
                onChangeReq({ ...activeReq, url: e.target.value })
              }
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !isImeComposing(e)) {
                  e.preventDefault();
                  onSend();
                }
              }}
              placeholder={tr(
                "https://api.example.com/v1/users 或 {{BASE_URL}}/health",
                "https://api.example.com/v1/users or {{BASE_URL}}/health"
              )}
              className="rw-input flex-1 min-w-0 font-mono-code text-body-sm py-1.5"
            />
          </div>

          {/* Right Action Cluster */}
          <div className="rw-actions flex items-center gap-1.5 shrink-0">
            <div
              className="flex items-center rounded-[var(--radius-sm)] border overflow-hidden"
              style={{
                backgroundColor: "var(--bg-inset)",
                borderColor: "var(--border-default)",
              }}
            >
              <select
                value={activeEnv.name}
                onChange={(e) => onSelectEnvName(e.target.value)}
                aria-label={tr("切换运行环境", "Select environment")}
                className="bg-transparent text-footnote font-mono-code text-[var(--text-primary)] px-2 py-1.5 outline-none cursor-pointer"
              >
                {environments.map((env) => (
                  <option
                    key={env.name}
                    value={env.name}
                    style={{
                      backgroundColor: "var(--bg-elevated)",
                      color: "var(--text-primary)",
                    }}
                  >
                    {env.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={onOpenEnvModal}
                className="px-2 py-1.5 border-l text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                style={{ borderColor: "var(--border-subtle)" }}
                title={tr("管理环境变量", "Manage environments")}
                aria-label={tr("管理环境变量", "Manage environments")}
              >
                <SlidersHorizontal className="w-3.5 h-3.5" />
              </button>
            </div>

            <button
              type="button"
              onClick={onSave}
              className="rw-btn py-1.5 px-2.5 text-footnote"
              title={tr("保存请求 (Ctrl+S)", "Save request (Ctrl+S)")}
            >
              <Save className="w-3.5 h-3.5" />
              <span>{tr("保存", "Save")}</span>
            </button>

            <button
              type="button"
              onClick={() => void handleCopyCurl()}
              className="rw-btn py-1.5 px-2.5 text-footnote"
              title={tr("复制为 cURL 命令", "Copy as cURL")}
            >
              {copiedCurl ? (
                <>
                  <Check className="w-3.5 h-3.5 text-[var(--status-ok)]" />
                  <span className="text-[var(--status-ok)]">{tr("已复制", "Copied")}</span>
                </>
              ) : (
                <>
                  <Terminal className="w-3.5 h-3.5" />
                  <span>cURL</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={onSend}
              disabled={sending}
              className="rw-btn rw-btn-primary py-1.5 px-4 text-body-sm"
              title={tr("发送请求 (Ctrl+Enter)", "Send request (Ctrl+Enter)")}
            >
              {sending ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Play className="w-3.5 h-3.5 fill-current" />
              )}
              <span>{sending ? tr("请求中...", "Sending...") : tr("发送", "Send")}</span>
            </button>
          </div>
        </div>

        {/* Smooth Resolved URL Preview Bar (only shown when {{VAR}} or Query Params exist) */}
        {resolvedInfo.hasInterpolation && (
          <div
            className="px-2.5 py-1.5 rounded-[var(--radius-sm)] border flex items-center justify-between gap-2 text-caption font-mono-code"
            style={{
              backgroundColor: "var(--bg-inset)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-[var(--text-muted)] shrink-0">
                {tr("展开 URL", "Resolved URL")}
              </span>
              <span className="text-[var(--accent-cyan)] truncate selectable">
                {resolvedInfo.resolved || tr("（等待输入）", "(waiting for input)")}
              </span>
            </div>

            {resolvedInfo.unresolvedVars.length > 0 && (
              <button
                type="button"
                onClick={onOpenEnvModal}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-caption font-medium shrink-0 cursor-pointer"
                style={{
                  backgroundColor: "var(--status-warn-soft)",
                  color: "var(--status-warn)",
                }}
                title={tr("点击配置缺失的环境变量", "Click to configure missing environment variables")}
              >
                <AlertTriangle className="w-3 h-3" />
                {tr("未定义:", "Undefined:")}{" "}
                {resolvedInfo.unresolvedVars
                  .map((v) => `{{${v}}}`)
                  .join(", ")}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

interface RequestTabsPaneProps {
  activeReq: HttpRequestSpec;
  onChangeReq: (next: HttpRequestSpec) => void;
}

export function RequestTabsPane({
  activeReq,
  onChangeReq,
}: RequestTabsPaneProps) {
  const { tr } = useI18n();
  const [reqTab, setReqTab] = useState<RequestEditorTab>(activeReq.bodyType === "none" || activeReq.params.length ? "params" : "body");

  const jsonCheck = useMemo(() => {
    if (activeReq.bodyType !== "json") return null;
    return validateJsonBody(activeReq.body);
  }, [activeReq.bodyType, activeReq.body]);

  const enabledParamsCount = activeReq.params.filter(
    (p) => p.enabled && p.key.trim()
  ).length;
  const enabledHeadersCount = activeReq.headers.filter(
    (h) => h.enabled && h.key.trim()
  ).length;

  const handleFormatJson = () => {
    const check = validateJsonBody(activeReq.body);
    if (check.valid && check.formatted !== undefined) {
      onChangeReq({ ...activeReq, body: check.formatted });
    }
  };

  const handleUpsertHeaderPreset = (key: string, value: string) => {
    const idx = activeReq.headers.findIndex(
      (h) => h.key.trim().toLowerCase() === key.toLowerCase()
    );
    if (idx >= 0) {
      const next = activeReq.headers.map((h, i) =>
        i === idx ? { ...h, key, value, enabled: true } : h
      );
      onChangeReq({ ...activeReq, headers: next });
    } else {
      onChangeReq({
        ...activeReq,
        headers: [...activeReq.headers, { key, value, enabled: true }],
      });
    }
  };

  const updateKvList = (
    field: "params" | "headers",
    nextList: KeyValuePair[]
  ) => {
    onChangeReq(
      field === "params"
        ? { ...activeReq, params: nextList }
        : { ...activeReq, headers: nextList }
    );
  };

  const tabs: Array<{ id: RequestEditorTab; label: string; count?: number }> = [
    { id: "params", label: tr("Query 参数", "Params"), count: enabledParamsCount },
    {
      id: "headers",
      label: tr("请求头 Headers", "Headers"),
      count: enabledHeadersCount,
    },
    { id: "body", label: tr("请求体 Body", "Body") },
    { id: "settings", label: tr("设置", "Settings") },
  ];

  return (
    <div
      className="flex-1 flex flex-col min-w-0 min-h-0"
      style={{ backgroundColor: "var(--bg-panel)" }}
    >
      {/* Request Config Tabs Bar */}
      <div
        className="h-10 px-3 border-b flex items-center justify-between gap-2 shrink-0"
        style={{
          backgroundColor: "var(--bg-panel)",
          borderColor: "var(--border-subtle)",
        }}
      >
        <div className="flex items-center gap-1 min-w-0 overflow-x-auto">
          {tabs.map((tab) => {
            const active = reqTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setReqTab(tab.id)}
                className="px-2.5 py-1 rounded-[var(--radius-sm)] border text-footnote font-medium transition-colors cursor-pointer flex items-center gap-1.5 shrink-0"
                style={
                  active
                    ? {
                        backgroundColor: "var(--bg-selected)",
                        borderColor: "var(--border-default)",
                        color: "var(--text-primary)",
                      }
                    : {
                        backgroundColor: "transparent",
                        borderColor: "transparent",
                        color: "var(--text-muted)",
                      }
                }
              >
                <span>{tab.label}</span>
                {typeof tab.count === "number" && tab.count > 0 && (
                  <span
                    className="px-1.5 rounded-full text-micro font-mono-code font-semibold"
                    style={{
                      backgroundColor: "var(--accent-primary-soft)",
                      color: "var(--accent-primary)",
                    }}
                  >
                    {tab.count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Request Tab Body (Isolated Scroll) */}
      <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-3">
        {/* QUERY PARAMS */}
        {reqTab === "params" && (
          <KeyValueEditor
            items={activeReq.params}
            keyPlaceholder={tr("参数名（例如 page）", "Key (e.g., page)")}
            valuePlaceholder={tr("参数值（支持 {{VAR}}）", "Value (supports {{VAR}})")}
            addLabel={tr("添加 Query 参数", "Add Param")}
            emptyHint={tr(
              "尚未添加 Query 参数，启用后的参数将自动拼接并编码到请求 URL 中",
              "No query parameters yet. Enabled params are appended and URL-encoded automatically."
            )}
            onChange={(next) => updateKvList("params", next)}
          />
        )}

        {/* HEADERS */}
        {reqTab === "headers" && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-caption text-[var(--text-muted)] mr-1">
                {tr("常用预设：", "Presets:")}
              </span>
              {HEADER_PRESETS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  onClick={() =>
                    handleUpsertHeaderPreset(preset.key, preset.value)
                  }
                  className="px-2 py-0.5 rounded-[var(--radius-sm)] border text-caption font-mono-code text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                  style={{
                    backgroundColor: "var(--bg-inset)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  + {preset.label}
                </button>
              ))}
            </div>

            <KeyValueEditor
              items={activeReq.headers}
              keyPlaceholder={tr("Header 名称（例如 Authorization）", "Header name (e.g., Authorization)")}
              valuePlaceholder={tr("Header 值（例如 Bearer {{TOKEN}}）", "Header value (e.g., Bearer {{TOKEN}})")}
              addLabel={tr("添加请求头", "Add Header")}
              emptyHint={tr(
                "尚未添加自定义请求头，可点击上方常用预设快速填充",
                "No custom headers yet. Click a preset above to insert one quickly."
              )}
              onChange={(next) => updateKvList("headers", next)}
            />
          </div>
        )}

        {/* BODY */}
        {reqTab === "body" && (
          <div className="h-full flex flex-col min-h-[150px] gap-2.5">
            {/* Body Type & JSON Tools Sub-bar */}
            <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
              <div
                className="flex items-center gap-0.5 p-0.5 rounded-[var(--radius-sm)] border"
                style={{
                  backgroundColor: "var(--bg-inset)",
                  borderColor: "var(--border-subtle)",
                }}
              >
                {(["none", "json", "raw", "form"] as const).map((bt) => (
                  <button
                    key={bt}
                    type="button"
                    onClick={() => onChangeReq({ ...activeReq, bodyType: bt })}
                    className="px-2.5 py-0.5 rounded-[var(--radius-xs)] text-caption font-mono-code uppercase transition-colors cursor-pointer"
                    style={
                      activeReq.bodyType === bt
                        ? {
                            backgroundColor: "var(--bg-elevated)",
                            color: "var(--text-primary)",
                            fontWeight: 600,
                          }
                        : { color: "var(--text-muted)" }
                    }
                  >
                    {bt}
                  </button>
                ))}
              </div>

              {activeReq.bodyType === "json" && (
                <div className="flex items-center gap-2">
                  {jsonCheck && !jsonCheck.empty && (
                    <span
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-caption font-medium"
                      style={
                        jsonCheck.valid
                          ? {
                              backgroundColor: "var(--status-ok-soft)",
                              color: "var(--status-ok)",
                            }
                          : {
                              backgroundColor: "var(--status-err-soft)",
                              color: "var(--status-err)",
                            }
                      }
                    >
                      {jsonCheck.valid ? tr("JSON 合法", "Valid JSON") : tr("JSON 语法错误", "Invalid JSON")}
                    </span>
                  )}

                  <button
                    type="button"
                    onClick={handleFormatJson}
                    disabled={!jsonCheck?.valid || jsonCheck.empty}
                    className="rw-btn py-0.5 px-2.5 text-footnote"
                    title={tr("格式化 JSON 请求体", "Format JSON body")}
                  >
                    <Braces className="w-3 h-3" />
                    {tr("格式化", "Format")}
                  </button>
                </div>
              )}
            </div>

            {activeReq.bodyType === "none" ? (
              <div
                className="flex-1 rounded-[var(--radius-md)] border border-dashed flex flex-col items-center justify-center gap-2.5 p-5 text-center"
                style={{
                  borderColor: "var(--border-default)",
                  backgroundColor: "var(--bg-inset)",
                }}
              >
                <div className="text-body-sm text-[var(--text-secondary)]">
                  {tr("当前请求未携带请求体 (Body: none)", "This request has no body (Body: none)")}
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      onChangeReq({
                        ...activeReq,
                        bodyType: "json",
                        body: activeReq.body || "{\n  \n}",
                      })
                    }
                    className="rw-btn text-footnote"
                  >
                    {tr("切换为 JSON 请求体", "Switch to JSON Body")}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      onChangeReq({ ...activeReq, bodyType: "form" })
                    }
                    className="rw-btn text-footnote"
                  >
                    {tr("切换为 Form 表单", "Switch to Form Body")}
                  </button>
                </div>
              </div>
            ) : (
              <>
                <textarea
                  value={activeReq.body}
                  onChange={(e) =>
                    onChangeReq({ ...activeReq, body: e.target.value })
                  }
                  onKeyDown={(e) => {
                    if (e.key === "Tab") {
                      e.preventDefault();
                      const el = e.currentTarget;
                      const start = el.selectionStart;
                      const end = el.selectionEnd;
                      const next =
                        activeReq.body.slice(0, start) +
                        "  " +
                        activeReq.body.slice(end);
                      onChangeReq({ ...activeReq, body: next });
                      window.requestAnimationFrame(() => {
                        el.selectionStart = el.selectionEnd = start + 2;
                      });
                    }
                  }}
                  spellCheck={false}
                  placeholder={
                    activeReq.bodyType === "json"
                      ? '{\n  "key": "value"\n}'
                      : activeReq.bodyType === "form"
                        ? "key1=value1&key2=value2"
                        : tr("输入原始请求体文本...", "Enter raw request body...")
                  }
                  className="flex-1 w-full min-h-[120px] rounded-[var(--radius-sm)] border p-3 font-mono-code text-footnote leading-[1.6] resize-none outline-none focus:border-[var(--accent-primary)] transition-colors"
                  style={{
                    backgroundColor: "var(--code-bg)",
                    borderColor:
                      jsonCheck && !jsonCheck.valid
                        ? "var(--status-err)"
                        : "var(--code-border)",
                    color: "var(--code-text)",
                  }}
                />
                {jsonCheck && !jsonCheck.valid && jsonCheck.error && (
                  <div
                    className="px-2.5 py-1.5 rounded-[var(--radius-sm)] text-footnote font-mono-code flex items-center gap-2 shrink-0"
                    style={{
                      backgroundColor: "var(--status-err-soft)",
                      color: "var(--status-err)",
                    }}
                  >
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">{jsonCheck.error}</span>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* SETTINGS */}
        {reqTab === "settings" && (
          <div className="max-w-[540px] space-y-4">
            {/* Collection File */}
            <div className="space-y-1.5">
              <label
                htmlFor="req-collection-input"
                className="text-footnote font-medium text-[var(--text-primary)] block"
              >
                {tr("所属集合文件 (Git 友好 TOML)", "Collection File (Git-friendly TOML)")}
              </label>
              <div className="flex items-center gap-2">
                <span className="text-footnote font-mono-code text-[var(--text-muted)] shrink-0">
                  .riffwave/api/
                </span>
                <input
                  id="req-collection-input"
                  type="text"
                  value={activeReq.collection}
                  onChange={(e) =>
                    onChangeReq({ ...activeReq, collection: e.target.value })
                  }
                  onBlur={() =>
                    onChangeReq({
                      ...activeReq,
                      collection: normalizeCollectionFilename(
                        activeReq.collection
                      ),
                    })
                  }
                  placeholder="default.toml"
                  className="rw-input flex-1 font-mono-code text-footnote"
                />
              </div>
              <p className="text-caption text-[var(--text-muted)] m-0">
                {tr(
                  "同一集合文件下的请求会归类在左侧同一目录中，便于随代码仓库进行 Diff 审查。",
                  "Requests in the same file are grouped together in the sidebar for clean Git diffs."
                )}
              </p>
            </div>

            {/* Timeout */}
            <div className="space-y-1.5">
              <label
                htmlFor="req-timeout-input"
                className="text-footnote font-medium text-[var(--text-primary)] block"
              >
                {tr("请求超时时间 (ms)", "Request Timeout (ms)")}
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  id="req-timeout-input"
                  type="number"
                  min={500}
                  max={300000}
                  step={500}
                  value={activeReq.timeoutMs}
                  onChange={(e) => {
                    const n = Number(e.target.value);
                    onChangeReq({
                      ...activeReq,
                      timeoutMs: Number.isFinite(n) && n > 0 ? n : 15000,
                    });
                  }}
                  className="rw-input w-[130px] font-mono-code text-footnote"
                />
                <div className="flex items-center gap-1">
                  {TIMEOUT_PRESETS_MS.map((ms) => {
                    const selected = activeReq.timeoutMs === ms;
                    return (
                      <button
                        key={ms}
                        type="button"
                        onClick={() =>
                          onChangeReq({ ...activeReq, timeoutMs: ms })
                        }
                        className="px-2 py-1 rounded-[var(--radius-sm)] border text-caption font-mono-code cursor-pointer transition-colors"
                        style={
                          selected
                            ? {
                                backgroundColor: "var(--bg-selected)",
                                borderColor: "var(--border-strong)",
                                color: "var(--text-primary)",
                                fontWeight: 600,
                              }
                            : {
                                backgroundColor: "var(--bg-inset)",
                                borderColor: "var(--border-subtle)",
                                color: "var(--text-muted)",
                              }
                        }
                      >
                        {ms / 1000} s
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Follow Redirects */}
            <div
              className="rounded-[var(--radius-md)] border p-3 flex items-center justify-between gap-4"
              style={{
                backgroundColor: "var(--bg-inset)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div className="space-y-0.5">
                <div className="text-body-sm font-medium text-[var(--text-primary)]">
                  {tr("自动跟随 HTTP 重定向 (3xx)", "Follow HTTP Redirects (3xx)")}
                </div>
                <div className="text-footnote text-[var(--text-muted)]">
                  {tr(
                    "关闭后将直接返回 301 / 302 响应头与 Location 目标地址",
                    "When disabled, returns 301/302 headers and the Location target directly"
                  )}
                </div>
              </div>
              <Switch
                ariaLabel={tr("自动跟随 HTTP 重定向", "Follow HTTP redirects")}
                checked={activeReq.followRedirects}
                onChange={(checked) =>
                  onChangeReq({
                    ...activeReq,
                    followRedirects: checked,
                  })
                }
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

interface KeyValueEditorProps {
  items: KeyValuePair[];
  keyPlaceholder: string;
  valuePlaceholder: string;
  addLabel: string;
  emptyHint: string;
  onChange: (next: KeyValuePair[]) => void;
}

function KeyValueEditor({
  items,
  keyPlaceholder,
  valuePlaceholder,
  addLabel,
  emptyHint,
  onChange,
}: KeyValueEditorProps) {
  const { tr } = useI18n();
  return (
    <div className="space-y-1.5">
      {items.length === 0 ? (
        <div
          className="rounded-[var(--radius-sm)] border border-dashed px-3 py-4 text-center text-footnote text-[var(--text-muted)]"
          style={{
            borderColor: "var(--border-default)",
            backgroundColor: "var(--bg-inset)",
          }}
        >
          {emptyHint}
        </div>
      ) : (
        <>
          <div className="grid grid-cols-[24px_1fr_1.3fr_28px] gap-2 px-1 text-caption font-medium text-[var(--text-muted)]">
            <span />
            <span>Key</span>
            <span>Value</span>
            <span />
          </div>
          {items.map((kv, idx) => (
            <div
              key={idx}
              className="grid grid-cols-[24px_1fr_1.3fr_28px] gap-2 items-center"
            >
              <div className="flex items-center justify-center">
                <input
                  type="checkbox"
                  checked={kv.enabled}
                  onChange={(e) => {
                    const next = items.map((item, i) =>
                      i === idx ? { ...item, enabled: e.target.checked } : item
                    );
                    onChange(next);
                  }}
                  aria-label={tr(`启用第 ${idx + 1} 项`, `Enable row ${idx + 1}`)}
                  className="w-3.5 h-3.5 cursor-pointer"
                />
              </div>
              <input
                type="text"
                value={kv.key}
                onChange={(e) => {
                  const next = items.map((item, i) =>
                    i === idx ? { ...item, key: e.target.value } : item
                  );
                  onChange(next);
                }}
                placeholder={keyPlaceholder}
                className="rw-input font-mono-code text-footnote py-1"
                style={{ opacity: kv.enabled ? 1 : 0.55 }}
              />
              <input
                type="text"
                value={kv.value}
                onChange={(e) => {
                  const next = items.map((item, i) =>
                    i === idx ? { ...item, value: e.target.value } : item
                  );
                  onChange(next);
                }}
                placeholder={valuePlaceholder}
                className="rw-input font-mono-code text-footnote py-1"
                style={{ opacity: kv.enabled ? 1 : 0.55 }}
              />
              <button
                type="button"
                onClick={() => onChange(items.filter((_, i) => i !== idx))}
                className="rw-btn rw-btn-ghost p-1 hover:text-[var(--status-err)]"
                title={tr("删除此项", "Remove row")}
                aria-label={tr("删除此项", "Remove row")}
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          ))}
        </>
      )}

      <div className="pt-1">
        <button
          type="button"
          onClick={() =>
            onChange([...items, { key: "", value: "", enabled: true }])
          }
          className="rw-btn text-footnote py-1 px-2.5"
        >
          <Plus className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
          {addLabel}
        </button>
      </div>
    </div>
  );
}
