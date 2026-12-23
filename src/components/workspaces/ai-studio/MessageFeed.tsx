import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  AlertCircle,
  ArrowDown,
  Check,
  ChevronDown,
  ChevronUp,
  Code2,
  Copy,
  Edit3,
  FileCode2,
  FileDiff,
  FolderOpen,
  Paperclip,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Undo2,
  WrapText,
  X,
} from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { highlightCodeTokens, type HighlightedToken } from "@/lib/highlight";
import { riffwaveApi } from "@/lib/riffwave-api";
import { tokenizeCodeLine } from "@/lib/syntax";
import { AgentStepTimeline } from "./AgentStepTimeline";
import type { ChatMessage, DiagnosticContext } from "@/types/riffwave";

export interface LiveActiveToolCall {
  callId: string;
  name: string;
  category: string;
  summary: string;
  liveOutput?: string;
}

interface MessageFeedProps {
  messages: ChatMessage[];
  sending: boolean;
  streamPreview: string;
  thinkingPreview?: string;
  thinkingDurationMs?: number;
  activeToolCalls?: LiveActiveToolCall[];
  completedLiveCalls?: ChatMessage["toolCalls"];
  liveCheckpointRef?: string | null;
  activeDiagnostic: DiagnosticContext | null;
  onClearDiagnostic: () => void;
  onRegenerate: (assistantMessageId: string) => void;
  onEditMessage: (userMessageId: string) => void;
  onDeleteMessage: (messageId: string) => void;
  onOpenInspector?: () => void;
}

const COLLAPSE_THRESHOLD = 25;
const COLLAPSED_PREVIEW_LINES = 18;

const CodeBlockCard = memo(function CodeBlockCard({
  lang,
  code,
  streaming = false,
  onCopy,
  onOpenCode,
  canOpenCode,
}: {
  lang: string;
  code: string;
  streaming?: boolean;
  onCopy: (text: string) => void;
  onOpenCode: () => void;
  canOpenCode: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [shikiLines, setShikiLines] = useState<HighlightedToken[][] | null>(null);

  const lines = useMemo(() => code.split("\n"), [code]);
  const isLong = !streaming && lines.length > COLLAPSE_THRESHOLD;
  const visibleLines = isLong && !expanded ? lines.slice(0, COLLAPSED_PREVIEW_LINES) : lines;

  useEffect(() => {
    if (streaming) {
      setShikiLines(null);
      return;
    }
    let active = true;
    void highlightCodeTokens(code, lang).then((tokens) => {
      if (active) setShikiLines(tokens);
    });
    return () => {
      active = false;
    };
  }, [code, lang, streaming]);

  const handleCopy = () => {
    onCopy(code);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div
      className="my-2.5 rounded-[var(--radius-md)] border overflow-hidden"
      style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--code-border)" }}
    >
      <div
        className="flex items-center justify-between px-3 py-1.5 border-b text-caption font-mono-code"
        style={{ backgroundColor: "var(--code-header-bg)", borderColor: "var(--code-border)" }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-[var(--text-secondary)]">{lang || "text"}</span>
          {streaming && (
            <span className="text-micro text-[var(--accent-primary)]">生成中…</span>
          )}
          {!streaming && (
            <span className="text-micro text-[var(--text-muted)] tabular-nums">
              {lines.length} 行
            </span>
          )}
        </div>
        <div className="flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => setWrap((v) => !v)}
            className="flex items-center gap-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
            title={wrap ? "切换为横向滚动" : "切换为自动换行"}
          >
            <WrapText className="w-3 h-3" />
            <span>{wrap ? "不换行" : "自动换行"}</span>
          </button>
          {canOpenCode && (
            <button
              type="button"
              onClick={onOpenCode}
              className="flex items-center gap-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
            >
              <Code2 className="w-3 h-3" />
              <span>Code 审阅</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleCopy}
            className="flex items-center gap-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
          >
            {copied ? (
              <>
                <Check className="w-3 h-3 text-[var(--status-ok)]" />
                <span className="text-[var(--status-ok)]">已复制</span>
              </>
            ) : (
              <>
                <Copy className="w-3 h-3" />
                <span>复制</span>
              </>
            )}
          </button>
        </div>
      </div>

      <div className="relative">
        <pre
          className={`p-3.5 m-0 font-mono-code selectable ${
            wrap ? "whitespace-pre-wrap break-words" : "overflow-x-auto"
          }`}
          style={{
            color: "var(--code-text)",
            fontSize: "var(--code-font-size)",
            lineHeight: "var(--code-line-height)",
          }}
        >
          {visibleLines.map((line, li) => {
            const sTokens = shikiLines?.[li];
            return (
              <div key={li} className="min-h-[1.55em]">
                {sTokens
                  ? sTokens.map((tok, ti) => (
                      <span key={ti} style={tok.color ? { color: tok.color } : undefined}>
                        {tok.content}
                      </span>
                    ))
                  : tokenizeCodeLine(line, lang).map((tok, ti) => (
                      <span key={ti} className={tok.cls}>
                        {tok.text}
                      </span>
                    ))}
                {streaming && li === visibleLines.length - 1 && (
                  <span className="rw-stream-caret" aria-hidden="true" />
                )}
              </div>
            );
          })}
        </pre>

        {isLong && !expanded && (
          <div
            className="pointer-events-none absolute inset-x-0 bottom-0 h-14"
            style={{
              background: "linear-gradient(to bottom, transparent, var(--code-bg))",
            }}
          />
        )}
      </div>

      {isLong && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="w-full py-1.5 border-t flex items-center justify-center gap-1 text-caption text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
          style={{
            backgroundColor: "var(--code-header-bg)",
            borderColor: "var(--code-border)",
          }}
        >
          {expanded ? (
            <>
              <ChevronUp className="w-3.5 h-3.5" />
              <span>收起代码</span>
            </>
          ) : (
            <>
              <ChevronDown className="w-3.5 h-3.5" />
              <span>展开全部 {lines.length} 行</span>
            </>
          )}
        </button>
      )}
    </div>
  );
});

/**
 * Splits markdown into top-level blocks outside fenced code blocks so completed
 * blocks remain memoized while only the trailing block re-parses during streaming.
 */
function splitMarkdownBlocks(content: string, streaming: boolean): { blocks: string[]; unclosedFence: boolean } {
  const lines = content.split("\n");
  const blocks: string[] = [];
  let current: string[] = [];
  let inFence = false;
  let fenceChar = "";

  const flush = () => {
    if (current.length > 0) {
      const joined = current.join("\n").trimEnd();
      if (joined.trim().length > 0) blocks.push(joined);
      current = [];
    }
  };

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        current.push(line);
      } else if (marker[0] === fenceChar && line.trim().length === marker.length) {
        current.push(line);
        inFence = false;
        fenceChar = "";
        flush();
      } else {
        current.push(line);
      }
      continue;
    }

    if (!inFence && line.trim() === "") {
      flush();
    } else {
      current.push(line);
    }
  }

  let unclosedFence = false;
  if (inFence && streaming) {
    unclosedFence = true;
    current.push(fenceChar.repeat(3));
  }
  flush();

  return { blocks, unclosedFence };
}

const REMARK_PLUGINS = [remarkGfm];

const MarkdownBlock = memo(function MarkdownBlock({
  text,
  streaming,
  onCopy,
  onOpenCode,
  canOpenCode,
}: {
  text: string;
  streaming: boolean;
  onCopy: (text: string) => void;
  onOpenCode: () => void;
  canOpenCode: boolean;
}) {
  const components = useMemo<Components>(
    () => ({
      pre({ children }) {
        return <>{children}</>;
      },
      code({ className, children, ...props }) {
        const match = /language-([\w#+.-]+)/.exec(className || "");
        const raw = String(children ?? "").replace(/\n$/, "");
        const isBlock = Boolean(match) || raw.includes("\n");
        if (!isBlock) {
          return (
            <code
              className="px-1.5 py-0.5 rounded-[var(--radius-xs)] font-mono-code text-footnote"
              style={{ backgroundColor: "var(--inline-code-bg)", color: "var(--inline-code-fg)" }}
              {...props}
            >
              {children}
            </code>
          );
        }
        return (
          <CodeBlockCard
            lang={match?.[1] ?? "text"}
            code={raw}
            streaming={streaming}
            onCopy={onCopy}
            onOpenCode={onOpenCode}
            canOpenCode={canOpenCode}
          />
        );
      },
      a({ href, children }) {
        return (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => {
              if (!href) return;
              e.preventDefault();
              window.open(href, "_blank", "noopener,noreferrer");
            }}
          >
            {children}
          </a>
        );
      },
      table({ children }) {
        return (
          <div
            className="overflow-x-auto my-2.5 rounded-[var(--radius-sm)] border"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            <table>{children}</table>
          </div>
        );
      },
    }),
    [canOpenCode, onCopy, onOpenCode, streaming]
  );

  return (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components}>
      {text}
    </ReactMarkdown>
  );
});

const MessageMarkdown = memo(function MessageMarkdown({
  content,
  streaming = false,
  onCopy,
  onOpenCode,
  canOpenCode,
}: {
  content: string;
  streaming?: boolean;
  onCopy: (text: string) => void;
  onOpenCode: () => void;
  canOpenCode: boolean;
}) {
  const { blocks, unclosedFence } = useMemo(
    () => splitMarkdownBlocks(content, streaming),
    [content, streaming]
  );

  return (
    <div className="rw-md selectable">
      {blocks.map((block, idx) => {
        const isLast = idx === blocks.length - 1;
        return (
          <MarkdownBlock
            key={idx}
            text={block}
            streaming={streaming && isLast && unclosedFence}
            onCopy={onCopy}
            onOpenCode={onOpenCode}
            canOpenCode={canOpenCode}
          />
        );
      })}
      {streaming && !unclosedFence && (
        <span className="rw-stream-caret" aria-hidden="true" />
      )}
    </div>
  );
});

const WRITE_TOOL_NAMES = new Set(["write", "edit", "apply_patch", "delete_file"]);

function TurnSummaryCard({
  msg,
  hasWorkspace,
  onOpenCode,
  onOpenCheckpoints,
  onRestoreCheckpoint,
}: {
  msg: ChatMessage;
  hasWorkspace: boolean;
  onOpenCode: () => void;
  onOpenCheckpoints: () => void;
  onRestoreCheckpoint: (refName: string) => Promise<void>;
}) {
  const [confirmUndo, setConfirmUndo] = useState(false);
  const [restoring, setRestoring] = useState(false);

  const summary = useMemo(() => {
    const fileSet = new Set<string>();
    let additions = 0;
    let deletions = 0;
    for (const c of msg.toolCalls ?? []) {
      if (c.diffPreview) {
        fileSet.add(c.diffPreview.filePath);
        additions += c.diffPreview.additions;
        deletions += c.diffPreview.deletions;
      } else if (WRITE_TOOL_NAMES.has(c.name) && c.summary) {
        fileSet.add(c.summary);
      }
    }
    return { files: [...fileSet], additions, deletions };
  }, [msg.toolCalls]);

  if (summary.files.length === 0 && !msg.checkpointRef) return null;

  const handleRestore = async () => {
    if (!msg.checkpointRef || restoring) return;
    setRestoring(true);
    try {
      await onRestoreCheckpoint(msg.checkpointRef);
      setConfirmUndo(false);
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div
      className="mt-2.5 rounded-[var(--radius-md)] border px-3 py-2 flex items-center justify-between gap-3 flex-wrap"
      style={{
        backgroundColor: "var(--bg-panel)",
        borderColor: "var(--border-subtle)",
      }}
    >
      <div className="flex items-center gap-2 min-w-0 flex-wrap text-footnote">
        {summary.files.length > 0 ? (
          <>
            <FileDiff className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
            <span className="font-medium text-[var(--text-primary)]">
              修改 {summary.files.length} 个文件
            </span>
            {(summary.additions > 0 || summary.deletions > 0) && (
              <span className="font-mono-code text-caption flex items-center gap-1">
                <span className="text-[var(--status-ok)]">+{summary.additions}</span>
                <span className="text-[var(--status-err)]">-{summary.deletions}</span>
              </span>
            )}
          </>
        ) : (
          <ShieldCheck className="w-3.5 h-3.5 text-[var(--status-ok)] shrink-0" />
        )}
        {msg.checkpointRef && (
          <button
            type="button"
            onClick={onOpenCheckpoints}
            className="inline-flex items-center gap-1 text-caption font-mono-code text-[var(--status-ok)] hover:underline cursor-pointer"
            title="打开时光机查看安全快照"
          >
            <ShieldCheck className="w-3 h-3" />
            <span>已存档</span>
          </button>
        )}
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        {hasWorkspace && summary.files.length > 0 && (
          <button type="button" onClick={onOpenCode} className="rw-btn text-footnote py-1 px-2.5">
            <Code2 className="w-3 h-3" />
            <span>查看改动</span>
          </button>
        )}
        {hasWorkspace && msg.checkpointRef && (
          confirmUndo ? (
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={restoring}
                onClick={() => void handleRestore()}
                className="rw-btn rw-btn-danger text-footnote py-1 px-2"
              >
                {restoring ? "还原中…" : "确认还原？"}
              </button>
              <button
                type="button"
                onClick={() => setConfirmUndo(false)}
                className="rw-btn rw-btn-ghost text-footnote py-1 px-2"
              >
                取消
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmUndo(true)}
              className="rw-btn rw-btn-ghost text-footnote py-1 px-2 text-[var(--text-secondary)] hover:text-[var(--status-warn)]"
            >
              <Undo2 className="w-3 h-3" />
              <span>全部撤销</span>
            </button>
          )
        )}
      </div>
    </div>
  );
}

function diagnoseAiError(raw: string): {
  badge: string;
  tone: "err" | "warn";
  title: string;
  hint: string;
  showRouting?: boolean;
} {
  const lower = raw.toLowerCase();
  if (
    lower.includes("401") ||
    lower.includes("invalid_api_key") ||
    lower.includes("authentication_error") ||
    lower.includes("x-api-key") ||
    lower.includes("unauthorized") ||
    raw.includes("密钥或认证凭据失效")
  ) {
    return {
      badge: "认证失败 · 401",
      tone: "err",
      title: "API Key 无效、已过期或未正确配置",
      hint: "智能护盾已暂停优先调用该失效密钥；请前往供应商设置更新密钥，或配置备用线路。",
      showRouting: true,
    };
  }
  if (
    lower.includes("402") ||
    lower.includes("insufficient_quota") ||
    lower.includes("insufficient_balance") ||
    lower.includes("credit balance") ||
    raw.includes("余额不足") ||
    raw.includes("额度不足")
  ) {
    return {
      badge: "额度不足 · 402",
      tone: "warn",
      title: "当前供应商账户余额或套餐额度已耗尽",
      hint: "护盾已自动冷却该线路（5 分钟），建议充值或启用故障转移组切换备用供应商。",
      showRouting: true,
    };
  }
  if (
    lower.includes("429") ||
    lower.includes("rate_limit") ||
    lower.includes("too many requests") ||
    raw.includes("触发限流") ||
    raw.includes("限流")
  ) {
    return {
      badge: "触发限流 · 429",
      tone: "warn",
      title: "请求频率超过上游限制",
      hint: "已按 Retry-After 自动冷却当前密钥并切换备用线路，也可稍后重试或添加多个备用 Key 轮换。",
      showRouting: true,
    };
  }
  if (
    lower.includes("404") ||
    lower.includes("model_not_found") ||
    lower.includes("does not exist")
  ) {
    return {
      badge: "模型不可用 · 404",
      tone: "warn",
      title: "请求的模型 ID 在当前线路不可用",
      hint: "请前往供应商编辑页点击「拉取上游模型」核对并选择可用模型。",
    };
  }
  if (
    lower.includes("context_length") ||
    lower.includes("maximum context") ||
    lower.includes("too many tokens")
  ) {
    return {
      badge: "上下文超限 · 400",
      tone: "warn",
      title: "当前会话超出模型上下文窗口上限",
      hint: "可在输入框输入 /compact 压缩历史上下文，或切换到长上下文模型后重试。",
    };
  }
  if (
    lower.includes("500") ||
    lower.includes("502") ||
    lower.includes("503") ||
    lower.includes("504") ||
    lower.includes("529") ||
    lower.includes("overloaded")
  ) {
    return {
      badge: "上游繁忙 · 5xx",
      tone: "warn",
      title: "上游服务暂时抖动或过载",
      hint: "护盾已短时熔断该线路，建议重试或配置多供应商故障转移组自动接力。",
      showRouting: true,
    };
  }
  if (
    lower.includes("connection refused") ||
    lower.includes("timed out") ||
    lower.includes("timeout") ||
    lower.includes("network error") ||
    lower.includes("failed to lookup")
  ) {
    return {
      badge: "网络异常",
      tone: "warn",
      title: "无法正常连接上游服务或请求超时",
      hint: "请检查网络/代理设置；若使用本机 Ollama / Magpie，请确认对应端口已启动。",
      showRouting: true,
    };
  }
  return {
    badge: "调用失败",
    tone: "err",
    title: "请求未能正常完成",
    hint: "可展开下方原始详情查看原因，或前往供应商/路由中心检查配置。",
    showRouting: true,
  };
}

interface MessageItemProps {
  msg: ChatMessage;
  isCopied: boolean;
  sending: boolean;
  hasWorkspace: boolean;
  onCopyText: (text: string, id?: string) => void;
  onCopyCode: (code: string) => void;
  onEditMessage: (id: string) => void;
  onDeleteMessage: (id: string) => void;
  onRegenerate: (id: string) => void;
  onOpenCode: () => void;
  onOpenCheckpoints: () => void;
  onOpenProviders: () => void;
  onOpenRouting: () => void;
  onRestoreCheckpoint: (refName: string) => Promise<void>;
}

const MessageItem = memo(function MessageItem({
  msg,
  isCopied,
  sending,
  hasWorkspace,
  onCopyText,
  onCopyCode,
  onEditMessage,
  onDeleteMessage,
  onRegenerate,
  onOpenCode,
  onOpenCheckpoints,
  onOpenProviders,
  onOpenRouting,
  onRestoreCheckpoint,
}: MessageItemProps) {
  if (msg.role === "user") {
    return (
      <article className="group flex flex-col items-end rw-msg-enter">
        <div
          className="max-w-[85%] rounded-[var(--radius-lg)] border px-4 py-3 space-y-2"
          style={{
            backgroundColor: "var(--bubble-user-bg)",
            borderColor: "var(--bubble-user-border)",
          }}
        >
          {msg.attachments && msg.attachments.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {msg.attachments.map((att) => (
                <span
                  key={att.id}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-xs)] text-caption font-mono-code border"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    borderColor: "var(--border-subtle)",
                    color: "var(--text-secondary)",
                  }}
                >
                  {att.kind === "file" ? (
                    <FileCode2 className="w-3 h-3 text-[var(--accent-primary)]" />
                  ) : (
                    <Paperclip className="w-3 h-3" />
                  )}
                  {att.label}
                </span>
              ))}
            </div>
          )}

          <div className="whitespace-pre-wrap text-body leading-[1.62] text-[var(--text-primary)] selectable">
            {msg.content}
          </div>
        </div>

        <div className="mt-1 flex items-center gap-1.5 text-caption text-[var(--text-muted)] opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
          <span className="font-mono-code">{msg.timestamp}</span>
          <button
            type="button"
            onClick={() => onCopyText(msg.content, msg.id)}
            className="p-1 rounded hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            title="复制提问"
            aria-label="复制提问"
          >
            {isCopied ? <Check className="w-3 h-3 text-[var(--status-ok)]" /> : <Copy className="w-3 h-3" />}
          </button>
          <button
            type="button"
            onClick={() => onEditMessage(msg.id)}
            className="p-1 rounded hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            title="编辑并重发"
            aria-label="编辑并重发"
          >
            <Edit3 className="w-3 h-3" />
          </button>
          <button
            type="button"
            onClick={() => onDeleteMessage(msg.id)}
            className="p-1 rounded hover:bg-[var(--status-err-soft)] hover:text-[var(--status-err)] cursor-pointer"
            title="删除消息"
            aria-label="删除消息"
          >
            <Trash2 className="w-3 h-3" />
          </button>
        </div>
      </article>
    );
  }

  return (
    <article className="group space-y-2 rw-msg-enter">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className="w-5 h-5 rounded-[6px] flex items-center justify-center text-micro font-mono-code font-semibold shrink-0 border"
            style={{
              backgroundColor: msg.error ? "var(--status-err-soft)" : "var(--bg-elevated)",
              borderColor: msg.error ? "var(--status-err)" : "var(--border-default)",
              color: msg.error ? "var(--status-err)" : "var(--accent-primary)",
            }}
          >
            RW
          </span>
          <span className="text-body-sm font-semibold text-[var(--text-primary)] truncate">
            {msg.providerName || "RiffWave AI"}
          </span>
          {msg.model && (
            <span className="text-footnote font-mono-code text-[var(--text-muted)] truncate">
              {msg.model}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 text-caption font-mono-code text-[var(--text-muted)]">
          {msg.cliTarget && <span>{msg.cliTarget}</span>}
          {msg.latencyMs ? <span>{msg.latencyMs} ms</span> : null}
          {msg.tokensUsed ? <span>{msg.tokensUsed.toLocaleString()} tok</span> : null}
          <span>{msg.timestamp}</span>
        </div>
      </div>

      {msg.error ? (
        (() => {
          const diag = diagnoseAiError(msg.content);
          const colorVar = diag.tone === "warn" ? "var(--status-warn)" : "var(--status-err)";
          const bgVar = diag.tone === "warn" ? "var(--status-warn-soft)" : "var(--status-err-soft)";
          return (
            <div
              className="rounded-[var(--radius-md)] border p-3.5 space-y-2.5"
              style={{
                backgroundColor: bgVar,
                borderColor: colorVar,
              }}
            >
              <div className="space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span
                    className="px-1.5 py-0.5 rounded-[var(--radius-xs)] text-micro font-mono-code font-semibold"
                    style={{ backgroundColor: "var(--bg-elevated)", color: colorVar }}
                  >
                    {diag.badge}
                  </span>
                  <span className="text-body-sm font-semibold text-[var(--text-primary)]">
                    {diag.title}
                  </span>
                </div>
                <div className="text-footnote text-[var(--text-secondary)] leading-relaxed">
                  {diag.hint}
                </div>
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <button type="button" onClick={onOpenProviders} className="rw-btn text-footnote">
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  <span>检查模型与密钥</span>
                </button>
                {diag.showRouting && (
                  <button type="button" onClick={onOpenRouting} className="rw-btn text-footnote">
                    <ShieldCheck className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                    <span>故障转移与护盾</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onRegenerate(msg.id)}
                  className="rw-btn rw-btn-ghost text-footnote"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>重试发送</span>
                </button>
              </div>

              <details className="pt-1 border-t" style={{ borderColor: "var(--border-subtle)" }}>
                <summary className="text-caption text-[var(--text-muted)] cursor-pointer select-none hover:text-[var(--text-primary)]">
                  查看原始报错详情
                </summary>
                <div className="mt-1.5 text-caption font-mono-code text-[var(--text-secondary)] break-words whitespace-pre-wrap selectable">
                  {msg.content}
                </div>
              </details>
            </div>
          );
        })()
      ) : (
        <div className="pl-7">
          <AgentStepTimeline
            thinking={msg.thinking}
            thinkingDurationMs={msg.thinkingDurationMs}
            hasReplyText={Boolean(msg.content)}
            toolCalls={msg.toolCalls}
            checkpointRef={msg.checkpointRef}
            stepsUsed={msg.stepsUsed}
            canOpenCode={hasWorkspace}
            onOpenCode={onOpenCode}
            onOpenCheckpoints={onOpenCheckpoints}
          />
          <MessageMarkdown
            content={msg.content}
            onCopy={onCopyCode}
            onOpenCode={onOpenCode}
            canOpenCode={hasWorkspace}
          />
          <TurnSummaryCard
            msg={msg}
            hasWorkspace={hasWorkspace}
            onOpenCode={onOpenCode}
            onOpenCheckpoints={onOpenCheckpoints}
            onRestoreCheckpoint={onRestoreCheckpoint}
          />
        </div>
      )}

      <div className="pl-7 flex items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
        <button type="button" onClick={() => onCopyText(msg.content, msg.id)} className="rw-btn rw-btn-ghost py-1 px-2 text-footnote">
          {isCopied ? (
            <>
              <Check className="w-3 h-3 text-[var(--status-ok)]" />
              <span className="text-[var(--status-ok)]">已复制</span>
            </>
          ) : (
            <>
              <Copy className="w-3 h-3" />
              <span>复制</span>
            </>
          )}
        </button>
        <button type="button" disabled={sending} onClick={() => onRegenerate(msg.id)} className="rw-btn rw-btn-ghost py-1 px-2 text-footnote">
          <RotateCcw className="w-3 h-3" />
          重新生成
        </button>
        <button type="button" onClick={() => onDeleteMessage(msg.id)} className="rw-btn rw-btn-ghost py-1 px-2 text-footnote hover:text-[var(--status-err)]">
          <Trash2 className="w-3 h-3" />
          删除
        </button>
      </div>
    </article>
  );
});

export function MessageFeed({
  messages,
  sending,
  streamPreview,
  thinkingPreview = "",
  thinkingDurationMs,
  activeToolCalls = [],
  completedLiveCalls = [],
  liveCheckpointRef = null,
  activeDiagnostic,
  onClearDiagnostic,
  onRegenerate,
  onEditMessage,
  onDeleteMessage,
  onOpenInspector,
}: MessageFeedProps) {
  const {
    workspacePath,
    hasWorkspace,
    setActiveTab,
    openModelHub,
    setCheckpointDrawerOpen,
    refreshGitStatus,
    refreshCheckpoints,
    notify,
  } = useWorkbench();

  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [showJump, setShowJump] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const prevMsgCountRef = useRef(messages.length);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isNearBottom = distance < 80;
    atBottomRef.current = isNearBottom;
    setShowJump((prev) => (prev === !isNearBottom ? prev : !isNearBottom));
  }, []);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const prevCount = prevMsgCountRef.current;
    prevMsgCountRef.current = messages.length;
    if (messages.length > prevCount && messages[messages.length - 1]?.role === "user") {
      atBottomRef.current = true;
      setShowJump(false);
    }
    if (atBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, streamPreview, thinkingPreview, activeToolCalls.length, completedLiveCalls?.length, sending]);

  const jumpToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    atBottomRef.current = true;
    setShowJump(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, []);

  const handleCopyText = useCallback(
    (text: string, id?: string) => {
      void navigator.clipboard?.writeText(text);
      if (id) {
        setCopiedMsgId(id);
        window.setTimeout(() => setCopiedMsgId((prev) => (prev === id ? null : prev)), 1600);
      }
      notify("info", "已复制到剪贴板");
    },
    [notify]
  );

  const handleCopyCode = useCallback((code: string) => handleCopyText(code), [handleCopyText]);
  const handleOpenCode = useCallback(() => {
    if (hasWorkspace) {
      setActiveTab("code");
    } else {
      onOpenInspector?.();
    }
  }, [hasWorkspace, onOpenInspector, setActiveTab]);
  const handleOpenCheckpoints = useCallback(() => setCheckpointDrawerOpen(true), [setCheckpointDrawerOpen]);
  const handleOpenProviders = useCallback(() => openModelHub("providers"), [openModelHub]);
  const handleOpenRouting = useCallback(() => openModelHub("routing"), [openModelHub]);

  const handleRestoreCheckpoint = useCallback(
    async (refName: string) => {
      if (!hasWorkspace) return;
      try {
        await riffwaveApi.gitRestoreCheckpoint(workspacePath, refName);
        await Promise.all([refreshGitStatus(), refreshCheckpoints()]);
        notify("success", "已还原到安全快照状态", refName.split("/").pop());
      } catch (err) {
        notify("error", "还原快照失败", err instanceof Error ? err.message : String(err));
      }
    },
    [hasWorkspace, notify, refreshCheckpoints, refreshGitStatus, workspacePath]
  );

  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="flex-1 min-h-0 overflow-y-auto rw-scroll px-4 sm:px-8 py-6"
      >
        <div className="max-w-[740px] mx-auto space-y-6">
          {/* Cross-Module Diagnostic Context Handoff Card */}
          {activeDiagnostic && (
            <div
              className="rounded-[var(--radius-md)] border p-3.5 space-y-2.5 rw-msg-enter"
              style={{
                backgroundColor: "var(--accent-primary-soft)",
                borderColor: "var(--accent-primary)",
              }}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-start gap-2 min-w-0">
                  <AlertCircle className="w-4 h-4 text-[var(--accent-primary)] shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-body-sm font-semibold text-[var(--text-primary)]">
                        诊断上下文已接入：{activeDiagnostic.title}
                      </span>
                      <span
                        className="rw-badge font-mono-code uppercase text-micro"
                        style={{ backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }}
                      >
                        {activeDiagnostic.source}
                      </span>
                    </div>
                    <p className="text-footnote text-[var(--text-secondary)] mt-0.5 mb-0">
                      {activeDiagnostic.summary}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={onClearDiagnostic}
                  className="p-1 rounded hover:bg-[var(--bg-hover)] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
                  aria-label="移除诊断上下文"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              {activeDiagnostic.filePath && (
                <div className="flex items-center gap-1.5 text-caption font-mono-code text-[var(--text-secondary)]">
                  <FolderOpen className="w-3 h-3 text-[var(--accent-primary)]" />
                  <span>{activeDiagnostic.filePath}</span>
                </div>
              )}
              {activeDiagnostic.rawExcerpt && (
                <pre
                  className="p-2.5 m-0 rounded-[var(--radius-sm)] text-caption font-mono-code max-h-[140px] overflow-auto selectable border"
                  style={{
                    backgroundColor: "var(--code-bg)",
                    borderColor: "var(--code-border)",
                    color: "var(--code-text)",
                  }}
                >
                  {activeDiagnostic.rawExcerpt}
                </pre>
              )}
            </div>
          )}

          {messages.map((msg) => (
            <MessageItem
              key={msg.id}
              msg={msg}
              isCopied={copiedMsgId === msg.id}
              sending={sending}
              hasWorkspace={hasWorkspace}
              onCopyText={handleCopyText}
              onCopyCode={handleCopyCode}
              onEditMessage={onEditMessage}
              onDeleteMessage={onDeleteMessage}
              onRegenerate={onRegenerate}
              onOpenCode={handleOpenCode}
              onOpenCheckpoints={handleOpenCheckpoints}
              onOpenProviders={handleOpenProviders}
              onOpenRouting={handleOpenRouting}
              onRestoreCheckpoint={handleRestoreCheckpoint}
            />
          ))}

          {/* Live Streaming Assistant Response */}
          {sending && (
            <div className="space-y-2.5 rw-msg-enter" aria-live="polite" aria-busy={sending}>
              <div
                className="relative h-[2px] w-full rounded-full overflow-hidden rw-stream-bar"
                style={{ backgroundColor: "var(--border-subtle)" }}
              />
              <div className="pl-7 space-y-2">
                <AgentStepTimeline
                  thinking={thinkingPreview}
                  thinkingDurationMs={thinkingDurationMs}
                  hasReplyText={Boolean(streamPreview)}
                  toolCalls={completedLiveCalls}
                  activeCalls={activeToolCalls}
                  checkpointRef={liveCheckpointRef ?? undefined}
                  streaming
                  canOpenCode={hasWorkspace}
                  onOpenCode={handleOpenCode}
                  onOpenCheckpoints={handleOpenCheckpoints}
                />

                {streamPreview ? (
                  <MessageMarkdown
                    content={streamPreview}
                    streaming
                    onCopy={handleCopyCode}
                    onOpenCode={handleOpenCode}
                    canOpenCode={hasWorkspace}
                  />
                ) : (
                  <div className="flex items-center gap-2 text-footnote text-[var(--text-muted)]">
                    <span className="w-1.5 h-1.5 rounded-full rw-pulse" style={{ backgroundColor: "var(--accent-primary)" }} />
                    <span>正在等待回复…</span>
                  </div>
                )}
              </div>
            </div>
          )}

          <div ref={bottomRef} className="h-2" />
        </div>
      </div>

      {showJump && (
        <button
          type="button"
          onClick={jumpToBottom}
          className="rw-btn rw-popover-up absolute bottom-3 left-1/2 -translate-x-1/2 z-20 rounded-full px-3 py-1 text-footnote"
          style={{
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-default)",
            boxShadow: "var(--shadow-popover)",
          }}
        >
          <ArrowDown className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
          <span>回到最新</span>
        </button>
      )}
    </div>
  );
}
