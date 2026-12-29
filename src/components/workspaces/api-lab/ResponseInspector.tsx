import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertOctagon,
  Check,
  Copy,
  Download,
  Loader2,
  Search,
  Send,
  Sparkles,
  WrapText,
  X,
} from "lucide-react";
import { formatBytes, tokenizeCodeLine } from "@/lib/syntax";
import type { HttpResponseSnapshot } from "@/types/riffwave";
import { isJsonResponse, statusStyle } from "./utils";

type ResponseTabId = "pretty" | "raw" | "headers";

interface ResponseInspectorProps {
  isTauri: boolean;
  sending: boolean;
  response: HttpResponseSnapshot | null;
  onHandoffToAi: () => void;
  onCopyFeedback: (message: string) => void;
}

const MAX_HIGHLIGHT_LINES = 2500;

export function ResponseInspector({
  isTauri,
  sending,
  response,
  onHandoffToAi,
  onCopyFeedback,
}: ResponseInspectorProps) {
  const [resTab, setResTab] = useState<ResponseTabId>("pretty");
  const [wrapLines, setWrapLines] = useState(true);
  const [copiedBody, setCopiedBody] = useState(false);
  const [copiedHeaderIdx, setCopiedHeaderIdx] = useState<number | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!response) {
      setSearchOpen(false);
      setSearchQuery("");
    }
  }, [response]);

  const isErrorResponse = Boolean(
    response &&
      (response.status >= 400 ||
        response.status === 0 ||
        Boolean(response.errorMessage) ||
        Boolean(response.diagnostic))
  );

  const isClientWarn = Boolean(
    response && response.status >= 400 && response.status < 500
  );

  const prettyText = useMemo(() => {
    if (!response) return "";
    return response.bodyPretty || response.bodyRaw || response.errorMessage || "";
  }, [response]);

  const jsonDetected = useMemo(() => {
    if (!response) return false;
    return isJsonResponse(response.contentType, prettyText);
  }, [response, prettyText]);

  const prettyLines = useMemo(() => {
    if (!prettyText) return [];
    return prettyText.split("\n");
  }, [prettyText]);

  const rawLines = useMemo(() => {
    if (!response) return [];
    const text = response.bodyRaw || response.errorMessage || "";
    return text ? text.split("\n") : [];
  }, [response]);

  const searchLower = searchQuery.trim().toLowerCase();
  const activeSearchSource = resTab === "raw" ? rawLines : prettyLines;
  const matchingLineEntries = useMemo(() => {
    if (!searchLower) return null;
    const out: Array<{ index: number; line: string }> = [];
    for (let i = 0; i < activeSearchSource.length; i++) {
      if (activeSearchSource[i].toLowerCase().includes(searchLower)) {
        out.push({ index: i, line: activeSearchSource[i] });
      }
    }
    return out;
  }, [activeSearchSource, searchLower]);

  const handleDownloadResponse = () => {
    if (!response) return;
    const body =
      resTab === "headers"
        ? response.headers.map((h) => `${h.key}: ${h.value}`).join("\n")
        : resTab === "raw"
          ? response.bodyRaw
          : prettyText;
    const ext = resTab === "headers" ? "txt" : jsonDetected ? "json" : "txt";
    const mime = ext === "json" ? "application/json;charset=utf-8" : "text/plain;charset=utf-8";
    const blob = new Blob([body], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `response-${response.status || "body"}.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    onCopyFeedback("已下载响应文件");
  };

  const handleCopyResponse = async () => {
    if (!response) return;
    const text =
      resTab === "headers"
        ? response.headers.map((h) => `${h.key}: ${h.value}`).join("\n")
        : resTab === "raw"
          ? response.bodyRaw
          : prettyText;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedBody(true);
      onCopyFeedback("已复制响应内容到剪贴板");
      window.setTimeout(() => setCopiedBody(false), 1600);
    } catch {
      onCopyFeedback("无法访问系统剪贴板");
    }
  };

  const handleCopySingleHeader = async (
    idx: number,
    key: string,
    value: string
  ) => {
    try {
      await navigator.clipboard.writeText(`${key}: ${value}`);
      setCopiedHeaderIdx(idx);
      window.setTimeout(() => setCopiedHeaderIdx(null), 1200);
    } catch {
      // ignore
    }
  };

  const sStyle = response ? statusStyle(response.status) : null;

  const tabs: Array<{ id: ResponseTabId; label: string }> = [
    { id: "pretty", label: "格式化 JSON" },
    { id: "raw", label: "原始响应 Raw" },
    {
      id: "headers",
      label: `响应头 Headers (${response?.headers.length ?? 0})`,
    },
  ];

  return (
    <div
      className="flex flex-col min-w-0 min-h-0 relative"
      style={{ backgroundColor: "var(--bg-canvas)" }}
    >
      {/* Shimmer Indicator while Request In Flight */}
      {sending && (
        <div
          className="h-[2px] w-full relative overflow-hidden shrink-0 rw-stream-bar"
          style={{ backgroundColor: "var(--border-subtle)" }}
        />
      )}

      {/* Response Header Toolbar */}
      <div
        className="min-h-10 px-3 py-1.5 border-b flex flex-wrap items-center justify-between gap-2 shrink-0"
        style={{
          backgroundColor: "var(--bg-panel)",
          borderColor: "var(--border-subtle)",
        }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-footnote font-semibold text-[var(--text-primary)] shrink-0">
            响应检视
          </span>

          {response && sStyle && (
            <>
              <span
                className="rw-badge font-mono-code font-semibold shrink-0"
                style={{ backgroundColor: sStyle.bg, color: sStyle.color }}
              >
                {response.status > 0
                  ? `${response.status} ${response.statusText}`
                  : response.statusText || "网络 / CORS 错误"}
              </span>

              <span className="text-caption font-mono-code text-[var(--text-muted)] shrink-0">
                {response.durationMs} ms
              </span>

              <span className="text-caption font-mono-code text-[var(--text-muted)] shrink-0 hidden sm:inline">
                · {formatBytes(response.sizeBytes)}
              </span>
            </>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {response && (
            <>
              <div className="flex items-center gap-0.5">
                {tabs.map((tab) => {
                  const active = resTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setResTab(tab.id)}
                      className="px-2 py-1 rounded-[var(--radius-sm)] border text-caption font-medium transition-colors cursor-pointer"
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
                      {tab.label}
                    </button>
                  );
                })}
              </div>

              {resTab !== "headers" && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setSearchOpen((v) => {
                        const next = !v;
                        if (next) requestAnimationFrame(() => searchInputRef.current?.focus());
                        else setSearchQuery("");
                        return next;
                      });
                    }}
                    className="rw-btn rw-btn-ghost p-1"
                    style={
                      searchOpen
                        ? {
                            backgroundColor: "var(--bg-selected)",
                            color: "var(--text-primary)",
                          }
                        : undefined
                    }
                    title="搜索响应内容"
                    aria-label="搜索响应内容"
                  >
                    <Search className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setWrapLines((v) => !v)}
                    className="rw-btn rw-btn-ghost p-1"
                    style={
                      wrapLines
                        ? {
                            backgroundColor: "var(--bg-selected)",
                            color: "var(--text-primary)",
                          }
                        : undefined
                    }
                    title={wrapLines ? "关闭自动换行" : "开启自动换行"}
                    aria-label="切换自动换行"
                  >
                    <WrapText className="w-3.5 h-3.5" />
                  </button>
                </>
              )}

              <button
                type="button"
                onClick={handleDownloadResponse}
                className="rw-btn rw-btn-ghost p-1"
                title="下载响应文件"
                aria-label="下载响应文件"
              >
                <Download className="w-3.5 h-3.5" />
              </button>

              <button
                type="button"
                onClick={() => void handleCopyResponse()}
                className="rw-btn py-1 px-2 text-caption"
                title="复制响应内容"
              >
                {copiedBody ? (
                  <>
                    <Check className="w-3 h-3 text-[var(--status-ok)]" />
                    <span className="text-[var(--status-ok)]">已复制</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3 h-3" />
                    <span className="hidden sm:inline">复制</span>
                  </>
                )}
              </button>
            </>
          )}
        </div>
      </div>

      {/* Optional Response Inline Search Bar */}
      {response && resTab !== "headers" && searchOpen && (
        <div
          className="px-3 py-1.5 border-b flex items-center gap-2 shrink-0"
          style={{
            backgroundColor: "var(--bg-inset)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <Search className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setSearchOpen(false);
                setSearchQuery("");
              }
            }}
            placeholder="过滤响应行（支持 JSON 字段名或值）..."
            className="rw-input flex-1 max-w-[360px] py-0.5 px-2 text-caption font-mono-code"
          />
          {matchingLineEntries !== null && (
            <span className="text-caption font-mono-code tabular-nums text-[var(--text-muted)] shrink-0">
              匹配 {matchingLineEntries.length} / 共 {activeSearchSource.length} 行
            </span>
          )}
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery("")}
              className="rw-btn rw-btn-ghost p-0.5"
              aria-label="清空搜索"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>
      )}

      {/* Inline Error / Diagnostic Banner with 1-Click AI Handoff */}
      {isErrorResponse && response && (
        <div
          className="mx-3 mt-2.5 px-3 py-2.5 rounded-[var(--radius-md)] border flex flex-wrap items-center justify-between gap-2.5 shrink-0"
          style={{
            backgroundColor: isClientWarn
              ? "var(--status-warn-soft)"
              : "var(--status-err-soft)",
            borderColor: isClientWarn
              ? "color-mix(in srgb, var(--status-warn) 32%, transparent)"
              : "color-mix(in srgb, var(--status-err) 32%, transparent)",
          }}
        >
          <div className="flex items-start gap-2 min-w-0 flex-1">
            <AlertOctagon
              className="w-4 h-4 shrink-0 mt-0.5"
              style={{
                color: isClientWarn ? "var(--status-warn)" : "var(--status-err)",
              }}
            />
            <div className="min-w-0 space-y-0.5">
              <div
                className="text-footnote font-semibold"
                style={{
                  color: isClientWarn
                    ? "var(--status-warn)"
                    : "var(--status-err)",
                }}
              >
                {response.diagnostic?.title ||
                  (response.status > 0
                    ? `请求返回异常状态码 HTTP ${response.status}`
                    : "请求未能正常完成")}
              </div>
              <div className="text-footnote text-[var(--text-secondary)] leading-relaxed break-words">
                {response.errorMessage ||
                  response.diagnostic?.summary ||
                  "已自动捕获请求与响应详情，可一键移交 AI Studio 结合后端代码定位根因。"}
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={onHandoffToAi}
            className="rw-btn rw-btn-primary text-footnote py-1.5 px-3 shrink-0"
          >
            <Sparkles className="w-3.5 h-3.5" />
            交给 AI 排查后端代码
          </button>
        </div>
      )}

      {/* Main Response Body Area */}
      <div className="flex-1 min-h-0 flex flex-col p-3">
        {!response ? (
          <div
            className="flex-1 rounded-[var(--radius-md)] border border-dashed flex flex-col items-center justify-center gap-2.5 p-6 text-center"
            style={{
              backgroundColor: "var(--bg-inset)",
              borderColor: "var(--border-subtle)",
            }}
          >
            {sending ? (
              <>
                <Loader2 className="w-5 h-5 animate-spin text-[var(--accent-primary)]" />
                <div className="text-body-sm font-medium text-[var(--text-primary)]">
                  正在发起真实 HTTP 请求...
                </div>
                <div className="text-footnote text-[var(--text-muted)]">
                  等待目标服务器响应
                </div>
              </>
            ) : (
              <>
                <Send className="w-5 h-5 text-[var(--text-muted)]" />
                <div className="text-body-sm font-medium text-[var(--text-secondary)]">
                  输入 URL 并按{" "}
                  <kbd
                    className="px-1.5 py-0.5 rounded font-mono-code text-caption border"
                    style={{
                      backgroundColor: "var(--bg-elevated)",
                      borderColor: "var(--border-default)",
                      color: "var(--text-primary)",
                    }}
                  >
                    Ctrl + Enter
                  </kbd>{" "}
                  发起调试请求
                </div>
                <div className="text-footnote text-[var(--text-muted)] max-w-[420px] leading-relaxed">
                  {isTauri
                    ? "Tauri 原生 Rust HTTP 客户端将直接发送请求，不受浏览器跨域 (CORS) 限制。"
                    : "Web 预览模式使用浏览器原生 fetch 发送真实请求；若目标接口未允许 CORS，建议在 Tauri 桌面端调试。"}
                </div>
              </>
            )}
          </div>
        ) : resTab === "headers" ? (
          <div
            className="flex-1 min-h-0 overflow-y-auto rw-scroll rounded-[var(--radius-sm)] border"
            style={{
              backgroundColor: "var(--bg-inset)",
              borderColor: "var(--border-subtle)",
            }}
          >
            {response.headers.length === 0 ? (
              <div className="p-6 text-center text-footnote text-[var(--text-muted)]">
                本次响应未返回可读的响应头（跨域请求下浏览器可能隐藏非 CORS 安全列表 Header）
              </div>
            ) : (
              <div>
                {response.headers.map((h, idx) => (
                  <div
                    key={`${h.key}-${idx}`}
                    className="group px-3 py-2 border-b last:border-b-0 flex items-start justify-between gap-3 font-mono-code text-footnote hover:bg-[var(--bg-hover)] transition-colors"
                    style={{ borderColor: "var(--border-subtle)" }}
                  >
                    <div className="flex flex-col sm:flex-row sm:gap-3 min-w-0 flex-1 selectable">
                      <span className="text-[var(--accent-cyan)] font-medium sm:w-[210px] shrink-0 break-all">
                        {h.key}
                      </span>
                      <span className="text-[var(--text-secondary)] break-all flex-1">
                        {h.value}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        void handleCopySingleHeader(idx, h.key, h.value)
                      }
                      className="p-1 rounded text-[var(--text-muted)] opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:text-[var(--text-primary)] cursor-pointer shrink-0 transition-opacity"
                      title="复制此 Header"
                      aria-label={`复制响应头 ${h.key}`}
                    >
                      {copiedHeaderIdx === idx ? (
                        <Check className="w-3 h-3 text-[var(--status-ok)]" />
                      ) : (
                        <Copy className="w-3 h-3" />
                      )}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          /* Pretty & Raw use --code-bg + --code-text so --syn-* has calibrated contrast across all 4 themes */
          <div
            className="flex-1 min-h-0 overflow-auto rw-scroll rounded-[var(--radius-sm)] border p-3 font-mono-code text-footnote leading-[1.6] selectable"
            style={{
              backgroundColor: "var(--code-bg)",
              borderColor: "var(--code-border)",
              color: "var(--code-text)",
            }}
          >
            {matchingLineEntries !== null ? (
              matchingLineEntries.length === 0 ? (
                <div className="text-[var(--text-muted)]">无匹配行</div>
              ) : (
                <div>
                  {matchingLineEntries.map(({ index, line }) => (
                    <div key={index} className="flex">
                      <span className="w-10 text-right pr-3 text-[var(--syn-comment)] select-none shrink-0 tabular-nums">
                        {index + 1}
                      </span>
                      <span
                        className={`flex-1 min-w-0 ${
                          wrapLines
                            ? "whitespace-pre-wrap break-all"
                            : "whitespace-pre"
                        }`}
                      >
                        {line}
                      </span>
                    </div>
                  ))}
                </div>
              )
            ) : resTab === "raw" ? (
              <pre
                className={`m-0 ${
                  wrapLines ? "whitespace-pre-wrap break-all" : "whitespace-pre"
                }`}
              >
                {response.bodyRaw || response.errorMessage || "（空响应体）"}
              </pre>
            ) : !prettyText ? (
              <div className="text-[var(--text-muted)]">（空响应体）</div>
            ) : prettyLines.length > MAX_HIGHLIGHT_LINES ? (
              <div className="space-y-2">
                <div
                  className="px-2.5 py-1.5 rounded text-caption"
                  style={{
                    backgroundColor: "var(--code-header-bg)",
                    color: "var(--text-muted)",
                  }}
                >
                  响应正文共 {prettyLines.length} 行，为保持流畅已自动切换纯文本高速渲染
                </div>
                <pre
                  className={`m-0 ${
                    wrapLines ? "whitespace-pre-wrap break-all" : "whitespace-pre"
                  }`}
                >
                  {prettyText}
                </pre>
              </div>
            ) : (
              <div>
                {prettyLines.map((line, i) => (
                  <div key={i} className="flex">
                    <span className="w-10 text-right pr-3 text-[var(--syn-comment)] select-none shrink-0">
                      {i + 1}
                    </span>
                    <span
                      className={`flex-1 min-w-0 ${
                        wrapLines
                          ? "whitespace-pre-wrap break-all"
                          : "whitespace-pre"
                      }`}
                    >
                      {tokenizeCodeLine(
                        line,
                        jsonDetected ? "json" : undefined
                      ).map((tok, ti) => (
                        <span
                          key={ti}
                          className={
                            tok.cls
                              ? tok.cls.replace(/\bitalic\b/g, "").trim()
                              : undefined
                          }
                        >
                          {tok.text}
                        </span>
                      ))}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
