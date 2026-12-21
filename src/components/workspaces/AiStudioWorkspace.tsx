import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  Activity,
  AlertCircle,
  Bot,
  Check,
  Copy,
  FileCode2,
  GitFork,
  KeyRound,
  Play,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  Sparkles,
  Square,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { MOCK_CHAT_MESSAGES, MOCK_SESSION_CHANGED_FILES } from "@/lib/mock-data";
import { isTauriRuntime, riffwaveApi } from "@/lib/riffwave-api";
import { tokenizeCodeLine } from "@/lib/syntax";
import type {
  ChatMessage,
  DetectedCliDto,
  ProviderConfigDto,
  ProviderProtocol,
  SessionChangedFile,
} from "@/types/riffwave";

function renderMessageBody(content: string, onCopy: (code: string) => void) {
  const parts = content.split(/(```[\s\S]*?```)/g);
  return parts.map((segment, idx) => {
    if (segment.startsWith("```") && segment.endsWith("```")) {
      const firstNewline = segment.indexOf("\n");
      const lang = firstNewline > 3 ? segment.slice(3, firstNewline).trim() : "text";
      const code = firstNewline > -1 ? segment.slice(firstNewline + 1, -3) : segment.slice(3, -3);
      return (
        <div
          key={idx}
          className="my-2.5 rounded-lg border overflow-hidden"
          style={{ backgroundColor: "var(--bg-canvas)", borderColor: "var(--border-default)" }}
        >
          <div
            className="flex items-center justify-between px-3 py-1 border-b text-[11px] font-mono-code"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
          >
            <span className="text-[var(--accent-cyan)]">{lang || "code"}</span>
            <button
              type="button"
              onClick={() => onCopy(code)}
              className="flex items-center gap-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <Copy className="w-3 h-3" />
              复制
            </button>
          </div>
          <pre className="p-3 text-[12px] font-mono-code overflow-x-auto leading-[1.55] selectable">
            {code.split("\n").map((line, li) => (
              <div key={li}>
                {tokenizeCodeLine(line, lang).map((tok, ti) => (
                  <span key={ti} className={tok.cls}>
                    {tok.text}
                  </span>
                ))}
              </div>
            ))}
          </pre>
        </div>
      );
    }

    return (
      <div key={idx} className="whitespace-pre-wrap leading-[1.6] text-[12.5px] selectable">
        {segment.split("\n").map((line, li) => {
          if (line.startsWith("### ")) {
            return (
              <h4 key={li} className="text-[12.5px] font-semibold text-[var(--text-primary)] mt-2.5 mb-1">
                {line.slice(4)}
              </h4>
            );
          }
          if (line.startsWith("> ")) {
            return (
              <div
                key={li}
                className="my-1.5 pl-2.5 border-l-2 text-[12px] text-[var(--accent-teal)]"
                style={{ borderColor: "var(--accent-teal)" }}
              >
                {line.slice(2)}
              </div>
            );
          }
          return <div key={li}>{renderInlineMarkdown(line)}</div>;
        })}
      </div>
    );
  });
}

function renderInlineMarkdown(line: string) {
  const chunks = line.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return chunks.map((c, i) => {
    if (c.startsWith("`") && c.endsWith("`")) {
      return (
        <code
          key={i}
          className="px-1 py-0.5 rounded font-mono-code text-[11.5px]"
          style={{ backgroundColor: "var(--bg-hover)", color: "var(--accent-cyan)" }}
        >
          {c.slice(1, -1)}
        </code>
      );
    }
    if (c.startsWith("**") && c.endsWith("**")) {
      return (
        <strong key={i} className="font-semibold text-[var(--text-primary)]">
          {c.slice(2, -2)}
        </strong>
      );
    }
    return <span key={i}>{c}</span>;
  });
}

export function AiStudioWorkspace() {
  const {
    workspacePath,
    mode,
    gatewayStatus,
    refreshGatewayStatus,
    activeDiagnostic,
    clearActiveDiagnostic,
    createQuickCheckpoint,
    setActiveTab,
    notify,
  } = useWorkbench();

  const [providers, setProviders] = useState<ProviderConfigDto[]>([]);
  const [clis, setClis] = useState<DetectedCliDto[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>(MOCK_CHAT_MESSAGES);
  const [changedFiles] = useState<SessionChangedFile[]>(MOCK_SESSION_CHANGED_FILES);

  const [selectedProviderId, setSelectedProviderId] = useState<string>("");
  const [selectedCliId, setSelectedCliId] = useState<string>("direct");
  const [useWorktree, setUseWorktree] = useState<boolean>(true);
  const [prompt, setPrompt] = useState("");
  const [sending, setSending] = useState(false);
  const [streamPreview, setStreamPreview] = useState("");

  // Add Provider modal state
  const [addingProvider, setAddingProvider] = useState(false);
  const [newProvName, setNewProvName] = useState("");
  const [newProvProtocol, setNewProvProtocol] = useState<ProviderProtocol>("openai_chat");
  const [newProvBaseUrl, setNewProvBaseUrl] = useState("https://api.openai.com/v1");
  const [newProvModel, setNewProvModel] = useState("gpt-4.1");
  const [newProvKey, setNewProvKey] = useState("");

  const chatEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void (async () => {
      const [provList, cliList] = await Promise.all([
        riffwaveApi.listProviders(),
        riffwaveApi.detectLocalClis(),
      ]);
      setProviders(provList);
      setClis(cliList);
      if (provList.length > 0) setSelectedProviderId(provList[0].id);
    })();
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void listen<{ kind: string; payload?: { text?: string; line?: string } }>(
      "riffwave:ai-stream",
      (event) => {
        if (!active) return;
        const { kind, payload } = event.payload;
        if (kind === "text_delta" && payload?.text) {
          setStreamPreview((prev) => prev + payload.text);
        } else if ((kind === "stdout_line" || kind === "stderr_line") && payload?.line) {
          setStreamPreview((prev) => (prev ? `${prev}\n${payload.line}` : payload.line ?? ""));
        } else if (kind === "completed" || kind === "cancelled" || kind === "error") {
          setStreamPreview("");
        }
      }
    ).then((fn) => {
      unlisten = fn;
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, streamPreview]);

  const handleToggleGateway = async () => {
    const nextState = !(gatewayStatus?.running ?? false);
    await riffwaveApi.toggleGateway(nextState, gatewayStatus?.port ?? 17425);
    await refreshGatewayStatus();
    notify(
      nextState ? "success" : "warn",
      nextState ? "本地 AI 多协议网关已启动" : "本地 AI 网关已停止",
      `127.0.0.1:${gatewayStatus?.port ?? 17425}`
    );
  };

  const handleSaveProvider = async () => {
    if (!newProvName.trim() || !newProvBaseUrl.trim()) return;
    const updated = await riffwaveApi.upsertProvider({
      name: newProvName.trim(),
      protocol: newProvProtocol,
      baseUrl: newProvBaseUrl.trim(),
      apiKey: newProvKey.trim() || undefined,
      defaultModel: newProvModel.trim() || "gpt-4.1",
      priority: providers.length + 1,
      enabled: true,
    });
    setProviders(updated);
    setAddingProvider(false);
    setNewProvName("");
    setNewProvKey("");
    notify("success", "已添加模型路由提供商", newProvName.trim());
  };

  const handleSend = async (customPrompt?: string) => {
    const text = (customPrompt ?? prompt).trim();
    if (!text || sending) return;

    const userMsg: ChatMessage = {
      id: `u-${Date.now()}`,
      role: "user",
      content: text,
      timestamp: new Date().toLocaleTimeString(),
      diagnosticId: activeDiagnostic?.id,
    };

    setMessages((prev) => [...prev, userMsg]);
    setPrompt("");
    setSending(true);

    try {
      const res = await riffwaveApi.sendAiPrompt({
        workspacePath,
        prompt: text,
        providerId: selectedProviderId || undefined,
        cliId: selectedCliId === "direct" ? undefined : selectedCliId,
        useWorktree,
        diagnostic: activeDiagnostic,
      });

      const assistantMsg: ChatMessage = {
        id: `a-${Date.now()}`,
        role: "assistant",
        content: res.reply,
        timestamp: new Date().toLocaleTimeString(),
        providerName: res.providerName,
        model: res.model,
        cliTarget:
          selectedCliId === "direct"
            ? useWorktree
              ? "Direct SSE · Worktree"
              : "Direct SSE"
            : `${clis.find((c) => c.id === selectedCliId)?.name ?? selectedCliId}${useWorktree ? " · Worktree" : ""}`,
        latencyMs: res.latencyMs,
        tokensUsed: res.tokensUsed,
      };
      setMessages((prev) => [...prev, assistantMsg]);
      if (activeDiagnostic) clearActiveDiagnostic();
    } catch (err) {
      notify("error", "AI 调用失败", String(err));
    } finally {
      setSending(false);
    }
  };

  const handleCopyCode = (code: string) => {
    void navigator.clipboard?.writeText(code);
    notify("info", "代码片段已复制");
  };

  const protocolLabel: Record<ProviderProtocol, string> = {
    anthropic_messages: "Anthropic",
    openai_chat: "OpenAI Chat",
    openai_responses: "Responses",
    gemini_generate: "Gemini",
  };

  return (
    <div className="flex-1 flex min-h-0 overflow-hidden">
      {/* LEFT PANEL: Harness Gateway + Provider Routing Table + Local CLIs */}
      <section
        className="w-[300px] shrink-0 border-r flex flex-col min-h-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        {/* Local Multi-Protocol Gateway Status Card */}
        <div className="p-3 border-b space-y-2.5" style={{ borderColor: "var(--border-subtle)" }}>
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <Activity className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />
              <span className="text-[12px] font-semibold">本地多协议路由网关</span>
            </div>
            <button
              type="button"
              onClick={() => void handleToggleGateway()}
              className={`rw-btn text-[11px] py-0.5 px-2 ${gatewayStatus?.running ? "rw-btn-teal" : ""}`}
            >
              {gatewayStatus?.running ? (
                <>
                  <Square className="w-2.5 h-2.5 fill-current" /> 运行中
                </>
              ) : (
                <>
                  <Play className="w-2.5 h-2.5 fill-current" /> 启动
                </>
              )}
            </button>
          </div>

          <div
            className="rounded-lg p-2.5 border space-y-1.5 text-[11px] font-mono-code"
            style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
          >
            <div className="flex items-center justify-between">
              <span className="text-[var(--text-muted)]">监听端点</span>
              <span className="text-[var(--accent-cyan)]">
                {gatewayStatus?.endpointUrl ?? "http://127.0.0.1:17425"}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-[var(--text-muted)]">协议互转</span>
              <span className="text-[var(--text-secondary)]">Anthropic ↔ OpenAI</span>
            </div>
            <div className="grid grid-cols-3 gap-1.5 pt-1 border-t" style={{ borderColor: "var(--border-subtle)" }}>
              <div>
                <div className="text-[10px] text-[var(--text-muted)]">请求数</div>
                <div className="text-[12px] font-semibold text-[var(--text-primary)]">
                  {gatewayStatus?.requestsServed ?? 0}
                </div>
              </div>
              <div>
                <div className="text-[10px] text-[var(--text-muted)]">平均延迟</div>
                <div className="text-[12px] font-semibold text-[var(--accent-teal)]">
                  {gatewayStatus?.avgLatencyMs ?? 0}ms
                </div>
              </div>
              <div>
                <div className="text-[10px] text-[var(--text-muted)]">故障切换</div>
                <div className="text-[12px] font-semibold text-[var(--accent-orange)]">
                  {gatewayStatus?.failoverEvents ?? 0} 次
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Provider Routing Table */}
        <div className="flex-1 overflow-y-auto p-2.5 space-y-3">
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                模型提供商路由表
              </span>
              <button
                type="button"
                onClick={() => setAddingProvider((v) => !v)}
                className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-[11px] text-[var(--accent-cyan)]"
              >
                <Plus className="w-3 h-3" /> 新增
              </button>
            </div>

            {addingProvider && (
              <div
                className="rounded-lg p-2.5 border space-y-2"
                style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--accent-cyan)" }}
              >
                <input
                  type="text"
                  placeholder="名称（如 OpenRouter）"
                  value={newProvName}
                  onChange={(e) => setNewProvName(e.target.value)}
                  className="rw-input w-full"
                />
                <div className="grid grid-cols-2 gap-1.5">
                  <select
                    value={newProvProtocol}
                    onChange={(e) => setNewProvProtocol(e.target.value as ProviderProtocol)}
                    className="rw-input"
                  >
                    <option value="openai_chat">OpenAI Chat</option>
                    <option value="openai_responses">OpenAI Responses</option>
                    <option value="anthropic_messages">Anthropic</option>
                    <option value="gemini_generate">Gemini</option>
                  </select>
                  <input
                    type="text"
                    placeholder="默认模型"
                    value={newProvModel}
                    onChange={(e) => setNewProvModel(e.target.value)}
                    className="rw-input font-mono-code"
                  />
                </div>
                <input
                  type="text"
                  placeholder="Base URL"
                  value={newProvBaseUrl}
                  onChange={(e) => setNewProvBaseUrl(e.target.value)}
                  className="rw-input w-full font-mono-code text-[11px]"
                />
                <input
                  type="password"
                  placeholder="API Key（本地脱敏存储）"
                  value={newProvKey}
                  onChange={(e) => setNewProvKey(e.target.value)}
                  className="rw-input w-full font-mono-code text-[11px]"
                />
                <div className="flex justify-end gap-1.5">
                  <button type="button" onClick={() => setAddingProvider(false)} className="rw-btn text-[11px] py-1">
                    取消
                  </button>
                  <button type="button" onClick={() => void handleSaveProvider()} className="rw-btn rw-btn-primary text-[11px] py-1">
                    保存路由
                  </button>
                </div>
              </div>
            )}

            <div className="space-y-1.5">
              {providers.map((p) => {
                const isSelected = selectedProviderId === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => setSelectedProviderId(p.id)}
                    className="w-full text-left rounded-lg px-2.5 py-2 border transition-colors cursor-pointer"
                    style={{
                      backgroundColor: isSelected ? "var(--bg-selected)" : "var(--bg-inset)",
                      borderColor: isSelected ? "var(--accent-orange)" : "var(--border-subtle)",
                    }}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          className="w-1.5 h-1.5 rounded-full shrink-0"
                          style={{
                            backgroundColor: p.enabled && p.hasApiKey ? "var(--status-ok)" : "var(--text-faint)",
                          }}
                        />
                        <span className="text-[12px] font-medium truncate text-[var(--text-primary)]">
                          {p.name}
                        </span>
                      </div>
                      <span
                        className="rw-badge font-mono-code text-[10px]"
                        style={{ backgroundColor: "var(--bg-hover)", color: "var(--accent-cyan)" }}
                      >
                        P{p.priority} · {protocolLabel[p.protocol]}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center justify-between text-[11px] font-mono-code text-[var(--text-muted)]">
                      <span className="truncate">{p.defaultModel}</span>
                      {p.avgLatencyMs > 0 && <span>{p.avgLatencyMs}ms</span>}
                    </div>
                    <div className="mt-1 flex items-center gap-1 text-[10.5px] font-mono-code text-[var(--text-faint)]">
                      <KeyRound className="w-2.5 h-2.5" />
                      <span>{p.apiKeyMasked}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Detected Local Coding CLIs */}
          <div className="space-y-2 pt-2 border-t" style={{ borderColor: "var(--border-subtle)" }}>
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                本机编码 CLI 自动发现
              </span>
              <button
                type="button"
                onClick={async () => {
                  const found = await riffwaveApi.detectLocalClis();
                  setClis(found);
                  notify("info", "已重新扫描本机编码 CLI");
                }}
                className="rw-btn rw-btn-ghost p-1"
                title="重新检测本机 CLI"
              >
                <RefreshCw className="w-3 h-3" />
              </button>
            </div>

            <div className="space-y-1.5">
              {clis.map((cli) => {
                const active = selectedCliId === cli.id;
                return (
                  <button
                    key={cli.id}
                    type="button"
                    onClick={() => cli.installed && setSelectedCliId(active ? "direct" : cli.id)}
                    className="w-full text-left rounded-lg px-2.5 py-2 border flex items-center justify-between transition-colors cursor-pointer"
                    style={{
                      backgroundColor: active ? "var(--accent-cyan-soft)" : "var(--bg-inset)",
                      borderColor: active ? "var(--accent-cyan)" : "var(--border-subtle)",
                      opacity: cli.installed ? 1 : 0.6,
                    }}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <Terminal className="w-3.5 h-3.5 text-[var(--accent-cyan)] shrink-0" />
                      <div className="min-w-0">
                        <div className="text-[12px] font-medium truncate">{cli.name}</div>
                        <div className="text-[10.5px] font-mono-code text-[var(--text-muted)] truncate">
                          {cli.installed ? `v${cli.version} · ${cli.command}` : "未安装"}
                        </div>
                      </div>
                    </div>
                    <span
                      className="rw-badge text-[10px]"
                      style={
                        cli.installed
                          ? { backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }
                          : { backgroundColor: "var(--bg-hover)", color: "var(--text-muted)" }
                      }
                    >
                      {active ? "已接管" : cli.installed ? "就绪" : "缺失"}
                    </span>
                  </button>
                );
              })}
            </div>

            {/* Git Worktree Isolation Toggle */}
            <label
              className="flex items-center justify-between rounded-lg p-2.5 border cursor-pointer"
              style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
            >
              <div className="flex items-center gap-2">
                <GitFork className="w-3.5 h-3.5 text-[var(--accent-orange)]" />
                <div>
                  <div className="text-[12px] font-medium">Git Worktree 隔离运行</div>
                  <div className="text-[10.5px] text-[var(--text-muted)]">独立工作树防污染主分支</div>
                </div>
              </div>
              <input
                type="checkbox"
                checked={useWorktree}
                onChange={(e) => setUseWorktree(e.target.checked)}
                className="accent-[var(--accent-orange)] w-3.5 h-3.5 cursor-pointer"
              />
            </label>
          </div>
        </div>
      </section>

      {/* CENTER PANEL: Streaming AI Chat & Diagnostic Context Handoff */}
      <section className="flex-1 flex flex-col min-w-0 min-h-0" style={{ backgroundColor: "var(--bg-canvas)" }}>
        {/* Chat Sub-Header */}
        <div
          className="h-10 px-4 border-b flex items-center justify-between shrink-0"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-2">
            <Bot className="w-4 h-4 text-[var(--accent-orange)]" />
            <span className="text-[12.5px] font-semibold">AI Studio 会话</span>
            <span
              className="rw-badge font-mono-code"
              style={{ backgroundColor: "var(--accent-cyan-soft)", color: "var(--accent-cyan)" }}
            >
              {selectedCliId === "direct"
                ? `直连 ${providers.find((p) => p.id === selectedProviderId)?.defaultModel ?? "Claude"}`
                : `CLI: ${clis.find((c) => c.id === selectedCliId)?.name ?? selectedCliId}`}
            </span>
            {useWorktree && (
              <span
                className="rw-badge font-mono-code"
                style={{ backgroundColor: "var(--accent-orange-soft)", color: "var(--accent-orange)" }}
              >
                wt/ai-harness
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {mode === "vibe" && (
              <span className="text-[11px] text-[var(--accent-teal)] flex items-center gap-1">
                <ShieldCheck className="w-3.5 h-3.5" /> 修改前自动护航存档
              </span>
            )}
          </div>
        </div>

        {/* Diagnostic Context Handoff Banner (Cross-Workspace Closed Loop!) */}
        {activeDiagnostic && (
          <div
            className="mx-4 mt-3 rounded-xl border p-3 space-y-2 shrink-0"
            style={{
              backgroundColor: "light-dark(rgba(234, 88, 12, 0.06), rgba(249, 115, 22, 0.09))",
              borderColor: "rgba(249, 115, 22, 0.42)",
            }}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-start gap-2 min-w-0">
                <AlertCircle className="w-4 h-4 text-[var(--accent-orange)] shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                      诊断上下文已接入：{activeDiagnostic.title}
                    </span>
                    <span
                      className="rw-badge font-mono-code uppercase text-[10px]"
                      style={{ backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }}
                    >
                      {activeDiagnostic.source}
                    </span>
                  </div>
                  <p className="text-[11.5px] text-[var(--text-secondary)] mt-0.5">
                    {activeDiagnostic.summary}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={clearActiveDiagnostic}
                className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                aria-label="忽略此诊断上下文"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <pre
              className="p-2 rounded-lg text-[11px] font-mono-code max-h-[84px] overflow-auto selectable"
              style={{ backgroundColor: "var(--bg-canvas)", color: "var(--text-secondary)" }}
            >
              {activeDiagnostic.rawExcerpt}
            </pre>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => void handleSend(activeDiagnostic.suggestedPromptZh)}
                disabled={sending}
                className="rw-btn rw-btn-primary text-[11.5px]"
              >
                <Wrench className="w-3.5 h-3.5" />
                一键诊断并生成修复代码
              </button>
            </div>
          </div>
        )}

        {/* Messages Feed */}
        <div className="flex-1 overflow-y-auto px-4 py-4 space-y-4">
          {messages.map((msg) => (
            <div
              key={msg.id}
              className={`flex flex-col ${msg.role === "user" ? "items-end" : "items-start"}`}
            >
              <div
                className={`max-w-[90%] rounded-xl px-3.5 py-2.5 border ${
                  msg.role === "user" ? "rounded-br-sm" : "rounded-bl-sm"
                }`}
                style={
                  msg.role === "user"
                    ? {
                        backgroundColor: "var(--accent-orange-soft)",
                        borderColor: "rgba(249, 115, 22, 0.30)",
                      }
                    : {
                        backgroundColor: "var(--bg-panel)",
                        borderColor: "var(--border-subtle)",
                      }
                }
              >
                <div className="flex items-center justify-between gap-4 mb-1 text-[10.5px] font-mono-code text-[var(--text-muted)]">
                  <span className="font-semibold text-[var(--text-secondary)]">
                    {msg.role === "user" ? "你" : `${msg.providerName ?? "AI Harness"} · ${msg.model ?? ""}`}
                  </span>
                  <div className="flex items-center gap-2">
                    {msg.cliTarget && (
                      <span className="text-[var(--accent-cyan)]">{msg.cliTarget}</span>
                    )}
                    {msg.latencyMs && <span>{msg.latencyMs}ms</span>}
                    {msg.tokensUsed && <span>{msg.tokensUsed} tok</span>}
                    <span>{msg.timestamp}</span>
                  </div>
                </div>
                {renderMessageBody(msg.content, handleCopyCode)}
              </div>
            </div>
          ))}

          {sending && (
            <div className="space-y-2 px-2">
              <div className="flex items-center gap-2 text-[12px] text-[var(--accent-cyan)] font-mono-code">
                <Sparkles className="w-3.5 h-3.5 rw-pulse" />
                正在通过本地多协议网关流式推理...
              </div>
              {streamPreview && (
                <div
                  className="max-w-[90%] rounded-xl px-3.5 py-2.5 border font-mono-code text-[12px] whitespace-pre-wrap"
                  style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--accent-cyan)" }}
                >
                  {streamPreview}
                </div>
              )}
            </div>
          )}
          <div ref={chatEndRef} />
        </div>

        {/* Prompt Composer */}
        <div
          className="p-3 border-t shrink-0 space-y-2"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          {/* Quick Vibe Chips */}
          <div className="flex items-center gap-1.5 flex-wrap">
            {[
              "审查当前未提交 Diff 的并发安全隐患",
              "为新增接口自动生成集成测试",
              "总结本次分支改动并生成提交说明",
            ].map((chip) => (
              <button
                key={chip}
                type="button"
                onClick={() => setPrompt(chip)}
                className="text-[11px] px-2 py-0.5 rounded-md border transition-colors cursor-pointer hover:border-[var(--accent-cyan)] hover:text-[var(--text-primary)]"
                style={{
                  backgroundColor: "var(--bg-inset)",
                  borderColor: "var(--border-subtle)",
                  color: "var(--text-muted)",
                }}
              >
                {chip}
              </button>
            ))}
          </div>

          <div
            className="flex items-end gap-2 rounded-xl border p-2"
            style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-default)" }}
          >
            <textarea
              rows={2}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
              placeholder="向 AI Studio 下达指令（Enter 发送，Shift+Enter 换行；自动注入本地网关路由）..."
              className="flex-1 bg-transparent border-0 resize-none outline-none text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
            />
            <button
              type="button"
              onClick={() => void handleSend()}
              disabled={sending || !prompt.trim()}
              className="rw-btn rw-btn-primary h-8 px-3"
            >
              <Send className="w-3.5 h-3.5" />
              发送
            </button>
          </div>
        </div>
      </section>

      {/* RIGHT PANEL: Session Changed Files & Diff Summary */}
      <aside
        className="w-[300px] shrink-0 border-l flex flex-col min-h-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div
          className="h-10 px-3.5 border-b flex items-center justify-between shrink-0"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <span className="text-[12px] font-semibold">会话变更文件摘要</span>
          <span
            className="rw-badge font-mono-code"
            style={{ backgroundColor: "var(--bg-hover)", color: "var(--text-secondary)" }}
          >
            {changedFiles.length} 文件
          </span>
        </div>

        <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
          <div
            className="rounded-lg p-2.5 border text-[11.5px] space-y-1.5"
            style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
          >
            <div className="font-medium text-[var(--text-primary)]">AI 会话变更守卫</div>
            <div className="flex items-center gap-1.5 text-[var(--status-ok)] text-[11px]">
              <Check className="w-3.5 h-3.5" /> 自动检测协议转换边界并生成测试
            </div>
            <div className="flex items-center gap-1.5 text-[var(--status-ok)] text-[11px]">
              <Check className="w-3.5 h-3.5" /> 可随时一键回退至 Shadow Checkpoint
            </div>
          </div>

          {changedFiles.map((file) => (
            <div
              key={file.path}
              className="rounded-lg border overflow-hidden"
              style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
            >
              <div className="px-2.5 py-2 flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 min-w-0">
                  <FileCode2 className="w-3.5 h-3.5 text-[var(--accent-cyan)] shrink-0" />
                  <span className="text-[11.5px] font-mono-code truncate" title={file.path}>
                    {file.path.split("/").pop()}
                  </span>
                </div>
                <div className="flex items-center gap-1 text-[11px] font-mono-code shrink-0">
                  <span className="text-[var(--status-ok)]">+{file.additions}</span>
                  <span className="text-[var(--status-err)]">-{file.deletions}</span>
                </div>
              </div>
              <div className="px-2.5 pb-1 text-[10px] font-mono-code text-[var(--text-muted)] truncate">
                {file.path}
              </div>
              <pre
                className="px-2.5 py-2 text-[10.5px] font-mono-code border-t overflow-x-auto leading-relaxed"
                style={{ backgroundColor: "var(--bg-canvas)", borderColor: "var(--border-subtle)" }}
              >
                {file.previewPatch.split("\n").map((line, idx) => (
                  <div
                    key={idx}
                    className={
                      line.startsWith("+")
                        ? "text-[var(--status-ok)]"
                        : line.startsWith("-")
                          ? "text-[var(--status-err)]"
                          : "text-[var(--text-muted)]"
                    }
                  >
                    {line}
                  </div>
                ))}
              </pre>
            </div>
          ))}
        </div>

        <div
          className="p-3 border-t flex flex-col gap-2 shrink-0"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <button
            type="button"
            onClick={() => void createQuickCheckpoint("AI Studio 会话节点安全存档")}
            className="rw-btn rw-btn-teal w-full"
          >
            <ShieldCheck className="w-3.5 h-3.5" />
            保存当前节点安全存档
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("git")}
            className="rw-btn w-full"
          >
            前往 Git Pro 逐块审阅并提交
          </button>
        </div>
      </aside>
    </div>
  );
}
