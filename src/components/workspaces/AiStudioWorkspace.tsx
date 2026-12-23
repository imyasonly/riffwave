import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Check, Copy, HelpCircle, PanelLeft, PanelRight, ShieldAlert, SlidersHorizontal, Unplug, Upload } from "lucide-react";
import { Kbd, Presence, Resizable } from "@/components/ui";
import { useWorkbench } from "@/context/WorkbenchContext";
import { isTauriRuntime, riffwaveApi } from "@/lib/riffwave-api";
import { CommandComposer } from "./ai-studio/CommandComposer";
import { InspectorDrawer } from "./ai-studio/InspectorDrawer";
import { MessageFeed, type LiveActiveToolCall } from "./ai-studio/MessageFeed";
import {
  createEmptyThread,
  deriveThreadTitle,
  loadDrafts,
  loadInspectorWidth,
  loadThreads,
  saveDraft,
  saveInspectorWidth,
  saveThreads,
} from "./ai-studio/storage";
import { ThreadSidebar } from "./ai-studio/ThreadSidebar";
import type {
  AcpAgentOptionsDto,
  AgentTodoItem,
  AiSessionThread,
  AttachedContextChip,
  ChatMessage,
  PendingApprovalDto,
  PendingQuestionDto,
  ToolCallRecord,
} from "@/types/riffwave";

interface StreamEventPayload {
  session_id?: string;
  text?: string;
  line?: string;
  step?: number;
  max_steps?: number;
  phase?: string;
  call_id?: string;
  name?: string;
  category?: string;
  summary?: string;
  chunk?: string;
  record?: ToolCallRecord;
  request_id?: string;
  tool_name?: string;
  args_preview?: string;
  risk_level?: string;
  question_id?: string;
  question?: string;
  options?: string[] | AcpAgentOptionsDto;
  allow_freeform?: boolean;
  todos?: AgentTodoItem[];
  ref_name?: string;
  label?: string;
  external_session_id?: string;
  agent_id?: string;
}

export function AiStudioWorkspace() {
  const {
    workspacePath,
    hasWorkspace,
    providers,
    clis,
    acpAgents,
    acpOptionsMap,
    probeAcpAgent,
    updateAcpOptionsCache,
    gitStatus,
    refreshGatewayStatus,
    refreshGitStatus,
    refreshCheckpoints,
    activeDiagnostic,
    clearActiveDiagnostic,
    markAgentEditing,
    clearAgentEditing,
    openModelHub,
    sidebarOpen,
    setSidebarOpen,
    inspectorOpen,
    setInspectorOpen,
    notify,
  } = useWorkbench();

  const [threads, setThreads] = useState<AiSessionThread[]>(() => {
    const existing = loadThreads();
    if (existing.length > 0) return existing;
    return [createEmptyThread(workspacePath || null)];
  });

  const [activeThreadId, setActiveThreadId] = useState<string>(() => {
    const initial = loadThreads();
    const match = initial.find((t) =>
      workspacePath ? t.workspacePath === workspacePath : t.workspacePath === null
    );
    return match?.id ?? initial[0]?.id ?? "";
  });

  const [prompt, setPrompt] = useState(() => {
    const initial = loadThreads();
    const match = initial.find((t) =>
      workspacePath ? t.workspacePath === workspacePath : t.workspacePath === null
    );
    const tid = match?.id ?? initial[0]?.id ?? "";
    return loadDrafts()[tid] ?? "";
  });
  const [attachments, setAttachments] = useState<AttachedContextChip[]>([]);
  const [sendingThreadId, setSendingThreadId] = useState<string | null>(null);
  const sendingThreadRef = useRef<string | null>(null);
  sendingThreadRef.current = sendingThreadId;
  const [streamPreview, setStreamPreview] = useState("");
  const [thinkingPreview, setThinkingPreview] = useState("");
  const [thinkingDurationMs, setThinkingDurationMs] = useState<number | undefined>(undefined);
  const thinkingStartRef = useRef<number | null>(null);
  const thinkingEndRef = useRef<number | null>(null);
  const [stepStatus, setStepStatus] = useState("");
  const [activeToolCalls, setActiveToolCalls] = useState<LiveActiveToolCall[]>([]);
  const [completedLiveCalls, setCompletedLiveCalls] = useState<ToolCallRecord[]>([]);
  const [liveCheckpointRef, setLiveCheckpointRef] = useState<string | null>(null);
  const [pendingApproval, setPendingApproval] = useState<PendingApprovalDto | null>(null);
  const [pendingQuestion, setPendingQuestion] = useState<PendingQuestionDto | null>(null);
  const [rejectDraft, setRejectDraft] = useState("");
  const [questionDraft, setQuestionDraft] = useState("");
  const [copiedArgs, setCopiedArgs] = useState(false);
  const [dragOverStage, setDragOverStage] = useState(false);
  const dragDepthRef = useRef(0);
  const [inspectorWidth, setInspectorWidth] = useState<number>(loadInspectorWidth);

  const activeThreadIdRef = useRef(activeThreadId);
  activeThreadIdRef.current = activeThreadId;
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const refreshCheckpointsRef = useRef(refreshCheckpoints);
  refreshCheckpointsRef.current = refreshCheckpoints;
  const updateAcpOptionsCacheRef = useRef(updateAcpOptionsCache);
  updateAcpOptionsCacheRef.current = updateAcpOptionsCache;
  const markAgentEditingRef = useRef(markAgentEditing);
  markAgentEditingRef.current = markAgentEditing;
  const clearAgentEditingRef = useRef(clearAgentEditing);
  clearAgentEditingRef.current = clearAgentEditing;

  // Batched streaming buffers (flushed at most once per animation frame)
  const pendingStreamChunksRef = useRef<Array<{ kind: "text" | "line"; v: string }>>([]);
  const pendingThinkingRef = useRef("");
  const pendingToolOutRef = useRef<Map<string, string>>(new Map());
  const flushRafRef = useRef<number | null>(null);

  const flushStreamBuffers = useCallback(() => {
    if (flushRafRef.current !== null) {
      cancelAnimationFrame(flushRafRef.current);
      flushRafRef.current = null;
    }
    const chunks = pendingStreamChunksRef.current;
    if (chunks.length > 0) {
      pendingStreamChunksRef.current = [];
      setStreamPreview((prev) => {
        let next = prev;
        for (const c of chunks) {
          if (c.kind === "text") {
            next += c.v;
          } else {
            next = next ? `${next}\n${c.v}` : c.v;
          }
        }
        return next;
      });
    }
    const think = pendingThinkingRef.current;
    if (think) {
      pendingThinkingRef.current = "";
      setThinkingPreview((prev) => prev + think);
      if (thinkingStartRef.current !== null && thinkingEndRef.current !== null) {
        setThinkingDurationMs(Math.max(100, thinkingEndRef.current - thinkingStartRef.current));
      }
    }
    if (pendingToolOutRef.current.size > 0) {
      const updates = new Map(pendingToolOutRef.current);
      pendingToolOutRef.current.clear();
      setActiveToolCalls((prev) =>
        prev.map((c) => {
          const extra = updates.get(c.callId);
          if (!extra) return c;
          const nextOut = `${c.liveOutput ?? ""}${extra}`;
          return { ...c, liveOutput: nextOut.slice(-4000) };
        })
      );
    }
  }, []);

  const scheduleFlush = useCallback(() => {
    if (flushRafRef.current !== null) return;
    flushRafRef.current = requestAnimationFrame(() => {
      flushRafRef.current = null;
      flushStreamBuffers();
    });
  }, [flushStreamBuffers]);

  const resetLiveRunState = useCallback(() => {
    if (flushRafRef.current !== null) {
      cancelAnimationFrame(flushRafRef.current);
      flushRafRef.current = null;
    }
    pendingStreamChunksRef.current = [];
    pendingThinkingRef.current = "";
    pendingToolOutRef.current.clear();
    setStreamPreview("");
    setThinkingPreview("");
    setThinkingDurationMs(undefined);
    thinkingStartRef.current = null;
    thinkingEndRef.current = null;
    setStepStatus("");
    setActiveToolCalls([]);
    setCompletedLiveCalls([]);
    setLiveCheckpointRef(null);
    setPendingApproval(null);
    setPendingQuestion(null);
    setRejectDraft("");
    setQuestionDraft("");
  }, []);

  const prevWorkspaceRef = useRef<string>(workspacePath.trim());

  // Sync activeThreadId cleanly whenever the user switches workspaces (still allowing browsing "All" threads)
  useEffect(() => {
    const targetWs = workspacePath.trim() || null;
    const workspaceChanged = prevWorkspaceRef.current !== (targetWs ?? "");
    prevWorkspaceRef.current = targetWs ?? "";

    setThreads((prev) => {
      const current = prev.find((t) => t.id === activeThreadId);
      if (current && !workspaceChanged) return prev;
      if (current && current.workspacePath === targetWs) return prev;
      const existingForWs = prev.find((t) => t.workspacePath === targetWs);
      if (existingForWs) {
        setActiveThreadId(existingForWs.id);
        return prev;
      }
      const created = createEmptyThread(targetWs);
      setActiveThreadId(created.id);
      return [created, ...prev];
    });
  }, [activeThreadId, workspacePath]);

  // Persist real threads to localStorage
  useEffect(() => {
    saveThreads(threads);
  }, [threads]);

  // Listen to Tauri real streaming events (subscribe once; read latest refs)
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let mounted = true;
    let unlisten: (() => void) | undefined;
    void listen<{ kind: string; payload?: StreamEventPayload }>(
      "riffwave:ai-stream",
      (event) => {
        if (!mounted) return;
        const { kind, payload } = event.payload;
        const liveSid = sendingThreadRef.current ?? activeThreadIdRef.current;
        if (payload?.session_id && payload.session_id !== liveSid) return;
        const targetSid = payload?.session_id || liveSid;

        switch (kind) {
          case "step_progress":
            if (payload?.step != null && payload?.max_steps != null) {
              setStepStatus(`步骤 ${payload.step}/${payload.max_steps}${payload.phase ? ` · ${payload.phase}` : ""}`);
            }
            break;
          case "thinking_delta":
            if (payload?.text) {
              const now = Date.now();
              if (thinkingStartRef.current === null) thinkingStartRef.current = now;
              thinkingEndRef.current = now;
              pendingThinkingRef.current += payload.text;
              scheduleFlush();
            }
            break;
          case "text_delta":
            if (payload?.text) {
              if (thinkingStartRef.current !== null && thinkingEndRef.current === null) {
                thinkingEndRef.current = Date.now();
              }
              pendingStreamChunksRef.current.push({ kind: "text", v: payload.text });
              scheduleFlush();
            }
            break;
          case "stdout_line":
          case "stderr_line":
            if (payload?.line) {
              pendingStreamChunksRef.current.push({ kind: "line", v: payload.line });
              scheduleFlush();
            }
            break;
          case "tool_call_started":
            if (payload?.call_id && payload?.name) {
              const isWrite =
                payload.name === "write" ||
                payload.name === "edit" ||
                payload.name === "apply_patch" ||
                payload.name === "delete_file" ||
                payload.category === "write";
              if (isWrite && payload.summary && (payload.summary.includes("/") || payload.summary.includes("\\") || payload.summary.includes("."))) {
                markAgentEditingRef.current(payload.summary);
              }
              setActiveToolCalls((prev) => {
                if (prev.some((c) => c.callId === payload.call_id)) return prev;
                return [
                  ...prev,
                  {
                    callId: payload.call_id!,
                    name: payload.name!,
                    category: payload.category ?? "tool",
                    summary: payload.summary ?? "",
                  },
                ];
              });
            }
            break;
          case "tool_output_delta":
            if (payload?.call_id && payload?.chunk) {
              const prev = pendingToolOutRef.current.get(payload.call_id) ?? "";
              pendingToolOutRef.current.set(payload.call_id, (prev + payload.chunk).slice(-4000));
              scheduleFlush();
            }
            break;
          case "tool_call_completed":
            flushStreamBuffers();
            if (payload?.record) {
              const rec = payload.record;
              if (rec.diffPreview?.filePath) {
                clearAgentEditingRef.current(rec.diffPreview.filePath);
              } else if (rec.summary) {
                clearAgentEditingRef.current(rec.summary);
              }
              setActiveToolCalls((prev) => prev.filter((c) => c.callId !== rec.id));
              setCompletedLiveCalls((prev) =>
                prev.some((r) => r.id === rec.id) ? prev : [...prev, rec]
              );
            }
            break;
          case "approval_required":
            if (payload?.request_id && payload?.tool_name) {
              setPendingApproval({
                requestId: payload.request_id,
                toolName: payload.tool_name,
                category: payload.category ?? "tool",
                summary: payload.summary ?? "",
                argsPreview: payload.args_preview ?? "",
                riskLevel: payload.risk_level ?? "medium",
              });
            }
            break;
          case "user_question":
            if (payload?.question_id && payload?.question) {
              setPendingQuestion({
                questionId: payload.question_id,
                question: payload.question,
                options: Array.isArray(payload.options) ? payload.options : [],
                allowFreeform: payload.allow_freeform ?? true,
              });
            }
            break;
          case "todo_updated":
            if (Array.isArray(payload?.todos)) {
              const nextTodos = payload.todos;
              setThreads((prev) =>
                prev.map((t) =>
                  t.id === targetSid ? { ...t, todos: nextTodos, updatedAt: new Date().toISOString() } : t
                )
              );
            }
            break;
          case "checkpoint_created":
            if (payload?.ref_name) {
              setLiveCheckpointRef(payload.ref_name);
              void refreshCheckpointsRef.current();
            }
            break;
          case "external_session_bound":
            if (payload?.external_session_id) {
              const extId = payload.external_session_id;
              setThreads((prev) =>
                prev.map((t) => (t.id === targetSid ? { ...t, externalSessionId: extId } : t))
              );
            }
            break;
          case "acp_config_updated":
            if (payload?.agent_id && payload?.options && !Array.isArray(payload.options)) {
              updateAcpOptionsCacheRef.current(payload.agent_id, payload.options);
            }
            break;
          case "compacted":
            notifyRef.current("info", "会话历史已压缩");
            break;
          case "completed":
          case "cancelled":
          case "error":
            flushStreamBuffers();
            clearAgentEditingRef.current();
            setPendingApproval(null);
            setPendingQuestion(null);
            break;
          default:
            break;
        }
      }
    ).then((fn) => {
      unlisten = fn;
    });
    return () => {
      mounted = false;
      unlisten?.();
      if (flushRafRef.current !== null) {
        cancelAnimationFrame(flushRafRef.current);
        flushRafRef.current = null;
      }
    };
  }, [flushStreamBuffers, scheduleFlush]);

  const activeThread = useMemo(
    () => threads.find((t) => t.id === activeThreadId) ?? threads[0],
    [activeThreadId, threads]
  );

  // Live generation state is strictly scoped to the thread that is actually running
  const sending = sendingThreadId !== null && sendingThreadId === activeThread?.id;

  const readyProviders = useMemo(
    () =>
      providers.filter(
        (p) => p.enabled && (p.hasApiKey || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(p.baseUrl))
      ),
    [providers]
  );

  const effectiveProvider = useMemo(() => {
    if (activeThread?.providerId) {
      const found = providers.find((p) => p.id === activeThread.providerId && p.enabled);
      if (found) return found;
    }
    return readyProviders[0] ?? providers[0];
  }, [activeThread?.providerId, providers, readyProviders]);

  const effectiveModel = activeThread?.model || effectiveProvider?.defaultModel || "";
  const activeEngineId =
    activeThread?.engineId ??
    (activeThread?.cliId === "direct" ? "native_agent" : activeThread?.cliId) ??
    "native_agent";

  const updateActiveThread = useCallback(
    (updater: (t: AiSessionThread) => AiSessionThread) => {
      if (!activeThread) return;
      setThreads((prev) =>
        prev.map((t) => (t.id === activeThread.id ? updater({ ...t, updatedAt: new Date().toISOString() }) : t))
      );
    },
    [activeThread]
  );

  // Allow Model & Routing Hub's CLI subscription pool to activate an engine directly
  useEffect(() => {
    const onSelectEngine = (ev: Event) => {
      const detail = (ev as CustomEvent<{ engineId?: string; name?: string }>).detail;
      const engineId = detail?.engineId?.trim();
      if (!engineId) return;
      updateActiveThread((t) => ({
        ...t,
        engineId,
        cliId: engineId,
      }));
      notify("success", `已切换为「${detail.name || engineId}」官方订阅引擎`);
    };
    window.addEventListener("riffwave:select-ai-engine", onSelectEngine);
    return () => window.removeEventListener("riffwave:select-ai-engine", onSelectEngine);
  }, [notify, updateActiveThread]);

  const handleCreateThread = useCallback(() => {
    const fresh = createEmptyThread(workspacePath || null, {
      providerId: effectiveProvider?.id,
      model: effectiveModel || undefined,
      engineId: activeEngineId,
      cliId: activeEngineId,
      permissionMode: activeThread?.permissionMode ?? "workspace_write",
      routeViaGateway: activeThread?.routeViaGateway ?? false,
      useWorktree: hasWorkspace,
    });
    setThreads((prev) => [fresh, ...prev]);
    setActiveThreadId(fresh.id);
    setPrompt("");
    setAttachments([]);
    resetLiveRunState();
  }, [
    activeEngineId,
    activeThread?.permissionMode,
    activeThread?.routeViaGateway,
    effectiveModel,
    effectiveProvider?.id,
    hasWorkspace,
    resetLiveRunState,
    workspacePath,
  ]);

  // Persist per-thread draft text
  useEffect(() => {
    if (activeThreadId) saveDraft(activeThreadId, prompt);
  }, [activeThreadId, prompt]);

  // Listen for Omnibar thread selection events
  useEffect(() => {
    const onSelect = (ev: Event) => {
      const detail = (ev as CustomEvent<{ threadId?: string }>).detail;
      if (detail?.threadId) {
        setActiveThreadId(detail.threadId);
        setPrompt(loadDrafts()[detail.threadId] ?? "");
      }
    };
    window.addEventListener("riffwave:select-thread", onSelect);
    return () => window.removeEventListener("riffwave:select-thread", onSelect);
  }, []);

  // Persist inspector width
  useEffect(() => {
    saveInspectorWidth(inspectorWidth);
  }, [inspectorWidth]);

  // Ctrl+N for instant New Thread inside AI Studio
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n") {
        e.preventDefault();
        handleCreateThread();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleCreateThread]);

  const sendPromptInternal = useCallback(
    async (textToSend: string, priorMessages: ChatMessage[], chips: AttachedContextChip[]) => {
      if (!activeThread || !textToSend.trim()) return;
      if (sendingThreadId) {
        if (sendingThreadId !== activeThread.id) {
          notify("warn", "另一个会话正在生成中", "请等待其完成或先切回该会话点击停止。");
        }
        return;
      }
      const runThreadId = activeThread.id;

      const userMsg: ChatMessage = {
        id: `u-${Date.now()}`,
        role: "user",
        content: textToSend.trim(),
        timestamp: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
        diagnosticId: activeDiagnostic?.id,
        attachments: chips.length > 0 ? chips : undefined,
      };

      const nextMessages = [...priorMessages, userMsg];
      const nextTitle =
        priorMessages.length === 0 || activeThread.title === "新会话"
          ? deriveThreadTitle(textToSend)
          : activeThread.title;

      updateActiveThread((t) => ({
        ...t,
        title: nextTitle,
        messages: nextMessages,
      }));
      setPrompt("");
      setAttachments([]);
      setSendingThreadId(runThreadId);
      resetLiveRunState();

      // Assemble prompt with attached file contexts
      const contextPrefix = chips
        .filter((c) => c.content)
        .map((c) => `[引用文件 ${c.path || c.label}]\n\`\`\`\n${c.content}\n\`\`\``)
        .join("\n\n");
      const fullUserPrompt = contextPrefix ? `${contextPrefix}\n\n${textToSend.trim()}` : textToSend.trim();

      const history = priorMessages
        .filter((m) => !m.error && (m.role === "user" || m.role === "assistant"))
        .slice(-14)
        .map((m) => ({ role: m.role, content: m.content }));

      const useWt = hasWorkspace && activeThread.useWorktree;

      // Resolve the REAL execution target label so errors/replies never show a misleading provider
      const isAcpEngine =
        activeEngineId.startsWith("acp:") || acpAgents.some((a) => a.id === activeEngineId);
      const isNativeOrDirect = ["native_agent", "direct", "direct_chat"].includes(activeEngineId);
      const baseTarget =
        activeEngineId === "native_agent"
          ? "RiffWave Agent"
          : activeEngineId === "direct" || activeEngineId === "direct_chat"
            ? "Direct API"
            : acpAgents.find((a) => a.id === activeEngineId)?.name ??
              clis.find((c) => c.id === activeEngineId)?.name ??
              activeEngineId;
      const errorProviderName = isNativeOrDirect
        ? effectiveProvider?.name || "RiffWave"
        : baseTarget;
      const errorModelLabel = isNativeOrDirect
        ? effectiveModel || undefined
        : isAcpEngine
          ? activeThread.acpModel || acpOptionsMap[activeEngineId]?.models?.current || undefined
          : effectiveModel || undefined;

      try {
        const res = await riffwaveApi.sendAiPrompt({
          workspacePath: hasWorkspace ? workspacePath : "",
          prompt: fullUserPrompt,
          sessionId: activeThread.id,
          history,
          providerId: effectiveProvider?.id,
          model: effectiveModel || undefined,
          engineId: activeEngineId,
          cliId: activeEngineId,
          useWorktree: useWt,
          systemPrompt: activeThread.systemPrompt || undefined,
          temperature: activeThread.temperature,
          maxTokens: activeThread.maxTokens,
          permissionMode: activeThread.permissionMode ?? "workspace_write",
          planMode: Boolean(activeThread.planMode),
          autoCheckpoint: activeThread.autoCheckpoint ?? true,
          routeViaGateway: Boolean(activeThread.routeViaGateway),
          externalSessionId: activeThread.externalSessionId,
          acpModel: activeThread.acpModel,
          acpEffort: activeThread.acpEffort,
          acpMode: activeThread.acpMode,
          diagnostic: activeDiagnostic,
        });

        const assistantMsg: ChatMessage = {
          id: `a-${Date.now()}`,
          role: "assistant",
          content: res.reply,
          timestamp: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
          providerName: res.providerName,
          model: res.model,
          cliTarget: useWt ? `${baseTarget} · Worktree` : baseTarget,
          latencyMs: res.latencyMs,
          tokensUsed: res.tokensUsed,
          thinking: res.thinking ?? undefined,
          thinkingDurationMs:
            thinkingStartRef.current !== null
              ? Math.max(100, (thinkingEndRef.current ?? Date.now()) - thinkingStartRef.current)
              : undefined,
          toolCalls: res.toolCalls && res.toolCalls.length > 0 ? res.toolCalls : undefined,
          checkpointRef: res.checkpointRef ?? undefined,
          stepsUsed: res.stepsUsed,
        };

        updateActiveThread((t) => ({
          ...t,
          messages: [...nextMessages, assistantMsg],
          todos: res.todos && res.todos.length > 0 ? res.todos : t.todos,
          externalSessionId: res.externalSessionId ?? t.externalSessionId,
        }));

        if (activeDiagnostic) clearActiveDiagnostic();
        void refreshGatewayStatus();
        if (hasWorkspace) {
          void refreshGitStatus();
          void refreshCheckpoints();
        }
      } catch (err) {
        const errText = err instanceof Error ? err.message : String(err);
        if (errText.includes("已停止生成")) {
          // User-initiated cancel: keep the prompt in history without an alarming red error bubble.
          updateActiveThread((t) => ({ ...t, messages: nextMessages }));
        } else {
          const errorMsg: ChatMessage = {
            id: `e-${Date.now()}`,
            role: "assistant",
            content: errText,
            timestamp: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
            providerName: errorProviderName,
            model: errorModelLabel,
            cliTarget: useWt ? `${baseTarget} · Worktree` : undefined,
            error: true,
          };
          updateActiveThread((t) => ({
            ...t,
            messages: [...nextMessages, errorMsg],
          }));
        }
      } finally {
        setSendingThreadId((cur) => (cur === runThreadId ? null : cur));
        resetLiveRunState();
      }
    },
    [
      acpAgents,
      acpOptionsMap,
      activeDiagnostic,
      activeEngineId,
      activeThread,
      clearActiveDiagnostic,
      clis,
      effectiveModel,
      effectiveProvider?.id,
      effectiveProvider?.name,
      hasWorkspace,
      notify,
      refreshCheckpoints,
      refreshGatewayStatus,
      refreshGitStatus,
      resetLiveRunState,
      sendingThreadId,
      updateActiveThread,
      workspacePath,
    ]
  );

  const handleStop = async () => {
    if (!activeThread) return;
    await riffwaveApi.cancelAiSession(activeThread.id).catch(() => false);
    resetLiveRunState();
    notify("info", "已停止生成");
  };

  const handleResolveApproval = useCallback(async (
    decision: "allow_once" | "allow_session" | "reject",
    reason?: string
  ) => {
    if (!pendingApproval) return;
    const reqId = pendingApproval.requestId;
    setPendingApproval(null);
    await riffwaveApi.resolveApproval(reqId, decision, reason).catch(() => false);
  }, [pendingApproval]);

  // Approval card keyboard shortcuts (Y: allow once, A: allow session, N: reject)
  useEffect(() => {
    if (!pendingApproval) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select" || target?.isContentEditable) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === "y") {
        e.preventDefault();
        void handleResolveApproval("allow_once");
      } else if (k === "a") {
        e.preventDefault();
        void handleResolveApproval("allow_session");
      } else if (k === "n") {
        e.preventDefault();
        void handleResolveApproval("reject", rejectDraft.trim() || undefined);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleResolveApproval, pendingApproval, rejectDraft]);

  const handleAnswerQuestion = useCallback(async (answer: string) => {
    if (!pendingQuestion) return;
    const qId = pendingQuestion.questionId;
    setPendingQuestion(null);
    await riffwaveApi.answerQuestion(qId, answer).catch(() => false);
  }, [pendingQuestion]);

  const handleCompactThread = async () => {
    if (!activeThread || sending) return;
    try {
      const summary = await riffwaveApi.compactSession(
        activeThread.id,
        effectiveProvider?.id,
        effectiveModel || undefined
      );
      const noticeMsg: ChatMessage = {
        id: `sys-${Date.now()}`,
        role: "system",
        content: summary ? `历史上下文已压缩：\n${summary}` : "历史上下文已压缩。",
        timestamp: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
      };
      updateActiveThread((t) => ({
        ...t,
        messages: [...t.messages, noticeMsg],
      }));
      notify("success", "已完成上下文压缩");
    } catch (err) {
      notify("error", "压缩上下文失败", err instanceof Error ? err.message : String(err));
    }
  };

  const handleRegenerate = useCallback((assistantMsgId: string) => {
    if (!activeThread || sending) return;
    const idx = activeThread.messages.findIndex((m) => m.id === assistantMsgId);
    if (idx <= 0) return;
    // Find nearest preceding user message
    let userIdx = idx - 1;
    while (userIdx >= 0 && activeThread.messages[userIdx].role !== "user") userIdx--;
    if (userIdx < 0) return;
    const targetUser = activeThread.messages[userIdx];
    const prior = activeThread.messages.slice(0, userIdx);
    void sendPromptInternal(targetUser.content, prior, targetUser.attachments ?? []);
  }, [activeThread, sendPromptInternal, sending]);

  const handleEditMessage = useCallback((userMsgId: string) => {
    if (!activeThread || sending) return;
    const idx = activeThread.messages.findIndex((m) => m.id === userMsgId);
    if (idx < 0) return;
    const target = activeThread.messages[idx];
    setPrompt(target.content);
    setAttachments(target.attachments ?? []);
    updateActiveThread((t) => ({
      ...t,
      messages: t.messages.slice(0, idx),
    }));
  }, [activeThread, sending, updateActiveThread]);

  const handleDeleteMessage = useCallback((msgId: string) => {
    updateActiveThread((t) => ({
      ...t,
      messages: t.messages.filter((m) => m.id !== msgId),
    }));
  }, [updateActiveThread]);

  const handleFeedResolveApproval = useCallback(
    (decision: "allow_once" | "allow_session" | "reject", reason?: string) => {
      void handleResolveApproval(decision, reason);
    },
    [handleResolveApproval]
  );

  const handleFeedAnswerQuestion = useCallback(
    (answer: string) => {
      void handleAnswerQuestion(answer);
    },
    [handleAnswerQuestion]
  );

  const handleSendQuickPrompt = useCallback(
    (text: string) => {
      if (!activeThread) return;
      if (text.endsWith("：") || text.endsWith("\n")) {
        setPrompt(text);
      } else {
        void sendPromptInternal(text, activeThread.messages, attachments);
      }
    },
    [activeThread, attachments, sendPromptInternal]
  );

  const handleDeleteThread = useCallback(
    (id: string) => {
      const idx = threads.findIndex((t) => t.id === id);
      const target = idx >= 0 ? threads[idx] : undefined;
      if (!target) return;

      if (sendingThreadRef.current === id) {
        void riffwaveApi.cancelAiSession(id).catch(() => false);
      }
      void riffwaveApi.closeAcpSession(id).catch(() => false);

      setThreads((prev) => {
        const remaining = prev.filter((t) => t.id !== id);
        if (remaining.length === 0) {
          const fresh = createEmptyThread(workspacePath || null);
          setActiveThreadId(fresh.id);
          return [fresh];
        }
        if (id === activeThreadId) {
          setActiveThreadId(remaining[0].id);
        }
        return remaining;
      });

      notify("info", `已删除会话「${target.title}」`, undefined, {
        durationMs: 5200,
        action: {
          label: "撤销",
          run: () => {
            setThreads((prev) => {
              if (prev.some((t) => t.id === target.id)) return prev;
              const next = [...prev];
              next.splice(Math.min(idx, next.length), 0, target);
              return next;
            });
            setActiveThreadId(target.id);
          },
        },
      });
    },
    [activeThreadId, notify, threads, workspacePath]
  );

  const handleEditLastUserMessage = useCallback(() => {
    if (!activeThread || sending) return;
    for (let i = activeThread.messages.length - 1; i >= 0; i--) {
      if (activeThread.messages[i].role === "user") {
        handleEditMessage(activeThread.messages[i].id);
        return;
      }
    }
  }, [activeThread, handleEditMessage, sending]);

  const handleStageDragEnter = (e: React.DragEvent) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragOverStage(true);
  };

  const handleStageDragLeave = (e: React.DragEvent) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragOverStage(false);
  };

  const handleStageDrop = (e: React.DragEvent) => {
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setDragOverStage(false);
    const files = Array.from(e.dataTransfer.files).slice(0, 6);
    for (const file of files) {
      if (file.size > 200 * 1024) {
        notify("warn", `文件过大，已跳过：${file.name}`, "单文件上限 200 KB");
        continue;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const content = typeof reader.result === "string" ? reader.result : "";
        setAttachments((prev) => [
          ...prev,
          {
            id: `drop-${file.name}-${Date.now()}`,
            kind: "file",
            label: file.name,
            content,
          },
        ]);
      };
      reader.readAsText(file);
    }
  };

  if (!activeThread) return null;

  const isFreshEmpty =
    activeThread.messages.length === 0 && !sending && !activeDiagnostic;
  const projectName = hasWorkspace
    ? workspacePath.split(/[\\/]/).filter(Boolean).pop() || workspacePath
    : null;
  const starters = hasWorkspace
    ? [
        { title: "梳理项目结构与入口", prompt: "请用清晰简洁的中文介绍当前项目的目录结构、核心入口以及数据流向。" },
        { title: "排查并修复一个报错", prompt: "我遇到了一个报错，请帮我分析原因并给出一步步的修复方案：" },
        { title: "审查当前工作区改动", prompt: "请结合当前工作区代码，审查最近的改动并指出潜在的并发安全或错误处理问题。" },
        { title: "设计新功能并补测试", prompt: "我想在当前项目里新增一个功能，请先给出简洁实现方案和需要修改的文件列表：" },
      ]
    : [
        { title: "架构选型与方案评审", prompt: "请帮我做一次架构方案评审，对比不同实现路径的优缺点并给出推荐落地步骤：" },
        { title: "编写或重构代码片段", prompt: "请帮我编写一段生产级、带清晰错误处理的示例代码：" },
        { title: "解析报错堆栈定位根因", prompt: "以下是一段报错日志，请分析最可能的根因并给出排查顺序与修复代码：\n\n" },
        { title: "设计 API 契约与类型", prompt: "请帮我设计一套清晰可扩展的 API 契约与类型定义：" },
      ];

  const changedCount = gitStatus?.files.length ?? 0;

  const composerElement = (centered: boolean) => (
    <CommandComposer
      centered={centered}
      prompt={prompt}
      onPromptChange={setPrompt}
      sending={sending}
      onSend={() => void sendPromptInternal(prompt, activeThread.messages, attachments)}
      onStop={() => void handleStop()}
      onClearThread={() => {
        void riffwaveApi.closeAcpSession(activeThread.id).catch(() => false);
        saveDraft(activeThread.id, "");
        updateActiveThread((t) => ({
          ...t,
          messages: [],
          todos: [],
          externalSessionId: undefined,
          title: "新会话",
        }));
      }}
      onCompactThread={() => void handleCompactThread()}
      onEditLastUserMessage={handleEditLastUserMessage}
      selectedProviderId={effectiveProvider?.id ?? ""}
      selectedModel={effectiveModel}
      onSelectProviderModel={(providerId, model) =>
        updateActiveThread((t) => ({ ...t, providerId, model }))
      }
      selectedCliId={activeEngineId}
      onSelectCli={(cliId) => {
        updateActiveThread((t) => ({
          ...t,
          engineId: cliId,
          cliId,
          externalSessionId: t.engineId === cliId ? t.externalSessionId : undefined,
          acpModel: t.engineId === cliId ? t.acpModel : undefined,
          acpEffort: t.engineId === cliId ? t.acpEffort : undefined,
          acpMode: t.engineId === cliId ? t.acpMode : undefined,
        }));
        const targetAcp = acpAgents.find((a) => a.id === cliId);
        if (targetAcp?.installed && !acpOptionsMap[cliId]) {
          void probeAcpAgent(cliId);
        }
      }}
      acpModel={activeThread.acpModel}
      acpEffort={activeThread.acpEffort}
      acpMode={activeThread.acpMode}
      acpSessionLive={Boolean(activeThread.externalSessionId)}
      onChangeAcpModel={(val) => {
        updateActiveThread((t) => ({ ...t, acpModel: val }));
        const configId = acpOptionsMap[activeEngineId]?.models?.configId;
        if (configId && activeThread.externalSessionId) {
          void riffwaveApi
            .setAcpConfigOption(activeThread.id, configId, val)
            .then((opts) => {
              if (opts) updateAcpOptionsCache(activeEngineId, opts);
            })
            .catch(() => undefined);
        }
      }}
      onChangeAcpEffort={(val) => {
        updateActiveThread((t) => ({ ...t, acpEffort: val }));
        const configId = acpOptionsMap[activeEngineId]?.currentEffort?.configId;
        if (configId && activeThread.externalSessionId) {
          void riffwaveApi
            .setAcpConfigOption(activeThread.id, configId, val)
            .then((opts) => {
              if (opts) updateAcpOptionsCache(activeEngineId, opts);
            })
            .catch(() => undefined);
        }
      }}
      onChangeAcpMode={(val) => {
        updateActiveThread((t) => ({ ...t, acpMode: val }));
        const configId = acpOptionsMap[activeEngineId]?.modes?.configId;
        if (configId && activeThread.externalSessionId) {
          void riffwaveApi
            .setAcpConfigOption(activeThread.id, configId, val)
            .then((opts) => {
              if (opts) updateAcpOptionsCache(activeEngineId, opts);
            })
            .catch((err) => {
              notify("warn", "切换 CLI 模式失败", err instanceof Error ? err.message : String(err));
            });
        }
      }}
      permissionMode={activeThread.permissionMode ?? "workspace_write"}
      onChangePermissionMode={(permissionMode) =>
        updateActiveThread((t) => ({ ...t, permissionMode }))
      }
      planMode={Boolean(activeThread.planMode)}
      onTogglePlanMode={(planMode) => updateActiveThread((t) => ({ ...t, planMode }))}
      routeViaGateway={Boolean(activeThread.routeViaGateway)}
      onToggleRouteViaGateway={(routeViaGateway) =>
        updateActiveThread((t) => ({ ...t, routeViaGateway }))
      }
      todos={activeThread.todos ?? []}
      useWorktree={activeThread.useWorktree}
      onToggleWorktree={(val) => updateActiveThread((t) => ({ ...t, useWorktree: val }))}
      systemPrompt={activeThread.systemPrompt ?? ""}
      temperature={activeThread.temperature}
      maxTokens={activeThread.maxTokens}
      onUpdateParams={(next) => updateActiveThread((t) => ({ ...t, ...next }))}
      attachments={attachments}
      onAddAttachment={(chip) => setAttachments((prev) => [...prev, chip])}
      onRemoveAttachment={(id) => setAttachments((prev) => prev.filter((c) => c.id !== id))}
    />
  );

  return (
    <div className="flex-1 flex min-h-0 min-w-0 overflow-hidden">
      {/* LEFT COLLAPSIBLE THREADS SIDEBAR (Ctrl+B) */}
      <Presence present={sidebarOpen} className="flex min-h-0 shrink-0 rw-presence-drawer-left" timeoutMs={200}>
        <ThreadSidebar
          threads={threads}
          activeThreadId={activeThread.id}
          runningThreadId={sendingThreadId}
          onSelectThread={(id) => {
            setActiveThreadId(id);
            setPrompt(loadDrafts()[id] ?? "");
            if (sendingThreadRef.current === null) resetLiveRunState();
          }}
          onCreateThread={handleCreateThread}
          onRenameThread={(id, title) =>
            setThreads((prev) => prev.map((t) => (t.id === id ? { ...t, title } : t)))
          }
          onTogglePinThread={(id) =>
            setThreads((prev) => prev.map((t) => (t.id === id ? { ...t, pinned: !t.pinned } : t)))
          }
          onDeleteThread={handleDeleteThread}
        />
      </Presence>

      {/* CENTER CONVERSATION STAGE */}
      <section
        className="relative flex-1 flex flex-col min-w-0 min-h-0"
        style={{ backgroundColor: "var(--bg-canvas)" }}
        onDragEnter={handleStageDragEnter}
        onDragOver={(e) => {
          if (e.dataTransfer?.types?.includes("Files")) e.preventDefault();
        }}
        onDragLeave={handleStageDragLeave}
        onDrop={handleStageDrop}
      >
        {/* Drag & Drop File Overlay */}
        {dragOverStage && (
          <div
            className="absolute inset-3 z-50 rounded-[var(--radius-lg)] border-2 border-dashed flex flex-col items-center justify-center gap-2 pointer-events-none rw-popover"
            style={{
              backgroundColor: "color-mix(in srgb, var(--bg-elevated) 88%, transparent)",
              borderColor: "var(--accent-primary)",
              backdropFilter: "blur(6px)",
            }}
          >
            <Upload className="w-7 h-7 text-[var(--accent-primary)]" />
            <div className="text-title font-semibold text-[var(--text-primary)]">
              松开以附加文件到上下文
            </div>
            <div className="text-footnote text-[var(--text-muted)]">
              支持文本与代码文件（单文件上限 200 KB）
            </div>
          </div>
        )}

        {/* Quiet Sub-Header */}
        <div
          className="h-10 px-3.5 border-b flex items-center justify-between gap-2 shrink-0"
          style={{ backgroundColor: "var(--bg-canvas)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={() => {
                setSidebarOpen((v) => {
                  const next = !v;
                  if (next && window.innerWidth < 1280) setInspectorOpen(false);
                  return next;
                });
              }}
              className="rw-btn rw-btn-ghost p-1.5"
              title={sidebarOpen ? "收起会话栏 (Ctrl+B)" : "展开会话栏 (Ctrl+B)"}
              aria-label="切换会话栏"
            >
              <PanelLeft className="w-4 h-4" />
            </button>
            <h2 className="text-body-sm font-semibold text-[var(--text-primary)] truncate m-0">
              {activeThread.title}
            </h2>
            {sending && stepStatus && (
              <span
                className="hidden sm:inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-caption font-mono-code border shrink-0"
                style={{
                  backgroundColor: "var(--bg-inset)",
                  borderColor: "var(--border-subtle)",
                  color: "var(--text-secondary)",
                }}
              >
                <span className="w-1.5 h-1.5 rounded-full rw-pulse" style={{ backgroundColor: "var(--accent-primary)" }} />
                {stepStatus}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {(activeEngineId.startsWith("acp:") || acpAgents.some((a) => a.id === activeEngineId)) &&
              activeThread.externalSessionId && (
                <button
                  type="button"
                  onClick={async () => {
                    await riffwaveApi.closeAcpSession(activeThread.id).catch(() => false);
                    updateActiveThread((t) => ({ ...t, externalSessionId: undefined }));
                    notify("info", "已断开持久 ACP CLI 进程");
                  }}
                  className="rw-btn rw-btn-ghost text-caption py-1 px-2 text-[var(--text-muted)] hover:text-[var(--status-warn)]"
                  title="断开并回收当前会话的持久 ACP 子进程"
                >
                  <Unplug className="w-3.5 h-3.5" />
                  <span className="hidden md:inline">断开 CLI</span>
                </button>
              )}
            <button
              type="button"
              onClick={() => {
                setInspectorOpen((v) => {
                  const next = !v;
                  if (next && window.innerWidth < 1280) setSidebarOpen(false);
                  return next;
                });
              }}
              className="rw-btn text-footnote py-1 px-2.5"
              style={
                inspectorOpen
                  ? { backgroundColor: "var(--bg-selected)", borderColor: "var(--border-strong)" }
                  : undefined
              }
              title="展开或收起右侧变更与日志检视器 (Ctrl+I)"
            >
              <PanelRight className="w-3.5 h-3.5" />
              <span>检视器</span>
              {changedCount > 0 && (
                <span
                  className="px-1.5 rounded-full text-micro font-mono-code font-semibold"
                  style={{ backgroundColor: "var(--accent-primary-soft)", color: "var(--accent-primary)" }}
                >
                  {changedCount}
                </span>
              )}
            </button>
          </div>
        </div>

        {/* Main Stage: Centered Hero Empty State OR Conversation Feed + Bottom Composer */}
        {isFreshEmpty ? (
          <div className="flex-1 min-h-0 overflow-y-auto rw-scroll flex flex-col items-center justify-center px-4 sm:px-8 py-10">
            <div className="w-full max-w-[740px] space-y-6 rw-msg-enter">
              <div className="text-center space-y-2">
                {projectName && (
                  <span
                    className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border text-caption font-mono-code text-[var(--text-secondary)]"
                    style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
                  >
                    {projectName}
                  </span>
                )}
                <h1 className="text-display font-semibold text-[var(--text-primary)] m-0 tracking-tight">
                  今天想构建什么？
                </h1>
              </div>

              {composerElement(true)}

              {readyProviders.length === 0 && (
                <div
                  className="rounded-[var(--radius-md)] border px-4 py-3 flex items-center justify-between gap-3 flex-wrap"
                  style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
                >
                  <div className="text-footnote text-[var(--text-secondary)]">
                    尚未检测到已就绪的模型线路。配置 API Key 或启动本地 Ollama 后即可开始对话。
                  </div>
                  <button
                    type="button"
                    onClick={() => openModelHub("providers")}
                    className="rw-btn rw-btn-primary text-footnote"
                  >
                    <SlidersHorizontal className="w-3.5 h-3.5" />
                    配置模型供应商
                  </button>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-center gap-2">
                {starters.map((s) => (
                  <button
                    key={s.title}
                    type="button"
                    onClick={() => handleSendQuickPrompt(s.prompt)}
                    className="rw-btn rounded-full px-3.5 py-1.5 text-footnote text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
                  >
                    {s.title}
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <>
            <MessageFeed
              messages={activeThread.messages}
              sending={sending}
              streamPreview={streamPreview}
              thinkingPreview={thinkingPreview}
              thinkingDurationMs={thinkingDurationMs}
              activeToolCalls={activeToolCalls}
              completedLiveCalls={completedLiveCalls}
              liveCheckpointRef={liveCheckpointRef}
              activeDiagnostic={activeDiagnostic}
              onClearDiagnostic={clearActiveDiagnostic}
              onRegenerate={handleRegenerate}
              onEditMessage={handleEditMessage}
              onDeleteMessage={handleDeleteMessage}
              onOpenInspector={() => setInspectorOpen(true)}
            />

            {/* Pinned Approval & Question Slot (never scrolls out of sight!) */}
            {(pendingApproval || pendingQuestion) && (
              <div className="shrink-0 px-4 sm:px-8 pb-2">
                <div className="max-w-[760px] mx-auto space-y-2">
                  {pendingApproval && (
                    <div
                      className="rounded-[var(--radius-md)] border p-3.5 space-y-2.5 rw-popover-up"
                      style={{
                        backgroundColor: "var(--bg-elevated)",
                        borderColor:
                          pendingApproval.riskLevel === "high"
                            ? "var(--status-err)"
                            : "var(--status-warn)",
                        boxShadow: "var(--shadow-popover)",
                      }}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <ShieldAlert
                            className="w-4 h-4 shrink-0"
                            style={{
                              color:
                                pendingApproval.riskLevel === "high"
                                  ? "var(--status-err)"
                                  : "var(--status-warn)",
                            }}
                          />
                          <span className="text-body-sm font-semibold text-[var(--text-primary)] truncate">
                            需要确认：{pendingApproval.summary}
                          </span>
                        </div>
                        <span
                          className="rw-badge font-mono-code text-micro shrink-0"
                          style={{
                            backgroundColor:
                              pendingApproval.riskLevel === "high"
                                ? "var(--status-err-soft)"
                                : "var(--status-warn-soft)",
                            color:
                              pendingApproval.riskLevel === "high"
                                ? "var(--status-err)"
                                : "var(--status-warn)",
                          }}
                        >
                          {pendingApproval.toolName} · {pendingApproval.riskLevel}
                        </span>
                      </div>

                      {pendingApproval.argsPreview && (
                        <div className="relative">
                          <pre
                            className="p-2.5 pr-9 m-0 rounded-[var(--radius-sm)] text-caption font-mono-code max-h-[140px] overflow-auto selectable border"
                            style={{
                              backgroundColor: "var(--code-bg)",
                              borderColor: "var(--code-border)",
                              color: "var(--code-text)",
                            }}
                          >
                            {pendingApproval.argsPreview}
                          </pre>
                          <button
                            type="button"
                            onClick={() => {
                              void navigator.clipboard?.writeText(pendingApproval.argsPreview);
                              setCopiedArgs(true);
                              window.setTimeout(() => setCopiedArgs(false), 1500);
                            }}
                            className="absolute right-2 top-2 p-1 rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                            title="复制命令参数"
                            aria-label="复制命令参数"
                          >
                            {copiedArgs ? <Check className="w-3.5 h-3.5 text-[var(--status-ok)]" /> : <Copy className="w-3.5 h-3.5" />}
                          </button>
                        </div>
                      )}

                      <div className="flex items-center gap-2 flex-wrap">
                        <button
                          type="button"
                          onClick={() => {
                            handleFeedResolveApproval("allow_once");
                            setRejectDraft("");
                          }}
                          className="rw-btn rw-btn-primary text-footnote"
                        >
                          <span>允许本次</span>
                          <Kbd>Y</Kbd>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            handleFeedResolveApproval("allow_session");
                            setRejectDraft("");
                          }}
                          className="rw-btn text-footnote"
                        >
                          <span>本会话始终允许</span>
                          <Kbd>A</Kbd>
                        </button>
                        <input
                          type="text"
                          value={rejectDraft}
                          onChange={(e) => setRejectDraft(e.target.value)}
                          placeholder="拒绝原因（可选）"
                          className="rw-input text-footnote py-1 flex-1 min-w-[140px]"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            handleFeedResolveApproval("reject", rejectDraft.trim() || undefined);
                            setRejectDraft("");
                          }}
                          className="rw-btn rw-btn-danger text-footnote"
                        >
                          <span>拒绝</span>
                          <Kbd>N</Kbd>
                        </button>
                      </div>
                    </div>
                  )}

                  {pendingQuestion && (
                    <div
                      className="rounded-[var(--radius-md)] border p-3.5 space-y-2.5 rw-popover-up"
                      style={{
                        backgroundColor: "var(--bg-elevated)",
                        borderColor: "var(--accent-primary)",
                        boxShadow: "var(--shadow-popover)",
                      }}
                    >
                      <div className="flex items-center gap-2">
                        <HelpCircle className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
                        <span className="text-body-sm font-semibold text-[var(--text-primary)]">
                          {pendingQuestion.question}
                        </span>
                      </div>
                      {pendingQuestion.options.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {pendingQuestion.options.map((opt) => (
                            <button
                              key={opt}
                              type="button"
                              onClick={() => {
                                handleFeedAnswerQuestion(opt);
                                setQuestionDraft("");
                              }}
                              className="rw-btn text-footnote"
                            >
                              {opt}
                            </button>
                          ))}
                        </div>
                      )}
                      {pendingQuestion.allowFreeform && (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            if (!questionDraft.trim()) return;
                            handleFeedAnswerQuestion(questionDraft.trim());
                            setQuestionDraft("");
                          }}
                          className="flex items-center gap-2"
                        >
                          <input
                            type="text"
                            value={questionDraft}
                            onChange={(e) => setQuestionDraft(e.target.value)}
                            placeholder="输入你的回复以继续执行..."
                            className="rw-input flex-1 text-footnote"
                          />
                          <button type="submit" disabled={!questionDraft.trim()} className="rw-btn rw-btn-primary text-footnote">
                            回复继续
                          </button>
                        </form>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}

            {composerElement(false)}
          </>
        )}
      </section>

      {/* RIGHT COLLAPSIBLE & RESIZABLE INSPECTOR DRAWER (Ctrl+I) */}
      <Presence present={inspectorOpen} className="flex min-h-0 shrink-0 rw-presence-drawer-right" timeoutMs={200}>
        <Resizable
          orientation="vertical"
          direction={-1}
          value={inspectorWidth}
          min={280}
          max={520}
          defaultValue={320}
          onChange={setInspectorWidth}
          ariaLabel="调整检视器宽度"
        />
        <InspectorDrawer width={inspectorWidth} onClose={() => setInspectorOpen(false)} />
      </Presence>
    </div>
  );
}
