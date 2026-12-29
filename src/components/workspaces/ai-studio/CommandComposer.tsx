import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  AtSign,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Cpu,
  FileCode2,
  GitFork,
  ListTodo,
  Map,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Shield,
  Sliders,
  SlidersHorizontal,
  Slash,
  Sparkles,
  Square,
  Terminal,
  X,
} from "lucide-react";
import { HighlightedText, ListBox, Switch, fuzzyMatch } from "@/components/ui";
import { useWorkbench } from "@/context/WorkbenchContext";
import { isImeComposing } from "@/lib/keyboard";
import { riffwaveApi } from "@/lib/riffwave-api";
import { SLASH_COMMANDS, loadRecentModels, pushRecentModel } from "./storage";
import { parseCodeLink } from "@/lib/code-location";
import type { DiagnosticContext, AgentTodoItem, AttachedContextChip, FileTreeNode, PermissionMode } from "@/types/riffwave";

const PERMISSION_OPTIONS: Array<{ id: PermissionMode; label: string; desc: string }> = [
  { id: "read_only", label: "只读", desc: "仅允许浏览/搜索/只读命令，禁止改写文件" },
  { id: "workspace_write", label: "安全写入", desc: "工作区改动自动存档护航；危险命令/删除需确认" },
  { id: "auto_edit", label: "自动编辑", desc: "文件读写与删除免确认；非只读命令需确认" },
  { id: "danger_full_access", label: "全权限", desc: "所有工具与命令直接执行（谨慎使用）" },
];

interface CommandComposerProps {
  diagnostic?: DiagnosticContext;
  onClearDiagnostic: () => void;
  prompt: string;
  onPromptChange: (val: string) => void;
  sending: boolean;
  onSend: () => void;
  onStop: () => void;
  onClearThread: () => void;
  onCompactThread?: () => void;
  onEditLastUserMessage?: () => void;
  centered?: boolean;

  selectedProviderId: string;
  selectedModel: string;
  onSelectProviderModel: (providerId: string, model: string) => void;

  selectedCliId: string;
  onSelectCli: (cliId: string) => void;

  acpModel?: string;
  acpEffort?: string;
  acpMode?: string;
  acpSessionLive?: boolean;
  onChangeAcpModel?: (value: string) => void;
  onChangeAcpEffort?: (value: string) => void;
  onChangeAcpMode?: (value: string) => void;

  permissionMode: PermissionMode;
  onChangePermissionMode: (mode: PermissionMode) => void;
  planMode: boolean;
  onTogglePlanMode: (val: boolean) => void;
  routeViaGateway: boolean;
  onToggleRouteViaGateway: (val: boolean) => void;
  todos?: AgentTodoItem[];

  useWorktree: boolean;
  onToggleWorktree: (val: boolean) => void;

  systemPrompt: string;
  temperature: number;
  maxTokens: number;
  onUpdateParams: (next: { systemPrompt: string; temperature: number; maxTokens: number }) => void;

  attachments: AttachedContextChip[];
  onAddAttachment: (chip: AttachedContextChip) => void;
  onRemoveAttachment: (id: string) => void;
}

type ComposerMenu = null | "plus" | "model_engine" | "permission" | "params" | "files" | "slash";

function flattenFiles(nodes: FileTreeNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    if (n.isDir) {
      if (n.children) flattenFiles(n.children, out);
    } else {
      out.push(n.path);
    }
  }
  return out;
}

export function CommandComposer({
  diagnostic,
  onClearDiagnostic,
  prompt,
  onPromptChange,
  sending,
  onSend,
  onStop,
  onClearThread,
  onCompactThread,
  onEditLastUserMessage,
  centered = false,
  selectedProviderId,
  selectedModel,
  onSelectProviderModel,
  selectedCliId,
  onSelectCli,
  acpModel,
  acpEffort,
  acpMode,
  acpSessionLive = false,
  onChangeAcpModel,
  onChangeAcpEffort,
  onChangeAcpMode,
  permissionMode,
  onChangePermissionMode,
  planMode,
  onTogglePlanMode,
  routeViaGateway,
  onToggleRouteViaGateway,
  todos = [],
  useWorktree,
  onToggleWorktree,
  systemPrompt,
  temperature,
  maxTokens,
  onUpdateParams,
  attachments,
  onAddAttachment,
  onRemoveAttachment,
}: CommandComposerProps) {
  const {
    workspacePath,
    openCodeLocation,
    hasWorkspace,
    providers,
    clis,
    acpAgents,
    acpOptionsMap,
    probingAcpId,
    probeAcpAgent,
    mcpServers,
    skills,
    plugins,
    openModelHub,
    openPluginsHub,
    notify,
  } = useWorkbench();

  const [openMenu, setOpenMenu] = useState<ComposerMenu>(null);
  const [fileList, setFileList] = useState<string[]>([]);
  const [fileFilter, setFileFilter] = useState("");
  const [fileIndex, setFileIndex] = useState(0);
  const [modelSearch, setModelSearch] = useState("");
  const [recentModels, setRecentModels] = useState<string[]>(loadRecentModels);
  const [slashIndex, setSlashIndex] = useState(0);

  const dockRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileLoadSeqRef = useRef(0);

  useEffect(() => {
    fileLoadSeqRef.current += 1;
    setFileList([]);
    setFileFilter("");
  }, [workspacePath]);

  const source = diagnostic?.filePath && parseCodeLink(diagnostic.filePath, workspacePath);
  const sourceLine = Number(diagnostic?.metadata?.startLine);
  const appendSuggestion = (text: string) => {
    if (!prompt.trimEnd().endsWith(text)) onPromptChange([prompt.trimEnd(), text].filter(Boolean).join("\n"));
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  // Auto-grow textarea smoothly
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 44), 196)}px`;
  }, [prompt]);

  // Dismiss any composer popover cleanly on Escape or outside pointerdown
  useEffect(() => {
    if (!openMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpenMenu(null);
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      if (dockRef.current && !dockRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [openMenu]);

  const ensureFilesLoaded = async () => {
    if (!hasWorkspace) {
      notify("info", "当前为无项目快速对话模式", "打开本地项目后即可使用 @ 引用仓库文件上下文。");
      return false;
    }
    const seq = ++fileLoadSeqRef.current;
    try {
      const tree = await riffwaveApi.buildFileTree(workspacePath, false);
      if (seq === fileLoadSeqRef.current) {
        setFileList(flattenFiles(tree));
      }
    } catch {
      // ignore
    }
    return true;
  };

  const openFilePicker = async () => {
    const ok = await ensureFilesLoaded();
    if (!ok) return;
    setFileIndex(0);
    setOpenMenu((prev) => (prev === "files" ? null : "files"));
  };

  const allSlashCommands = useMemo(() => {
    const dynamicSkills = skills
      .filter((s) => s.enabled)
      .map((s) => ({
        command: `/${s.name}`,
        label: `技能 · ${s.name}`,
        description: s.description || "已启用的 SKILL.md 技能",
        template: `请使用技能 ${s.name} 处理以下任务：`,
      }));
    return [...SLASH_COMMANDS, ...dynamicSkills];
  }, [skills]);

  const filteredSlashCommands = useMemo(() => {
    const trimmed = prompt.trimStart();
    if (!trimmed.startsWith("/")) return allSlashCommands;
    const q = trimmed.toLowerCase();
    const matched = allSlashCommands.filter(
      (c) =>
        c.command.toLowerCase().includes(q) ||
        c.label.toLowerCase().includes(q) ||
        c.description.toLowerCase().includes(q)
    );
    return matched.length > 0 ? matched : allSlashCommands;
  }, [allSlashCommands, prompt]);

  const fileMatches = useMemo(() => {
    const q = fileFilter.trim();
    if (!q) {
      return fileList.slice(0, 40).map((f) => ({
        id: f,
        path: f,
        indices: undefined as number[] | undefined,
      }));
    }
    return fileList
      .map((f) => {
        const m = fuzzyMatch(q, f);
        if (!m) return null;
        return { id: f, path: f, score: m.score, indices: m.indices };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => b.score - a.score)
      .slice(0, 40);
  }, [fileFilter, fileList]);

  const activeProvider = useMemo(
    () => providers.find((p) => p.id === selectedProviderId) ?? providers.find((p) => p.enabled),
    [providers, selectedProviderId]
  );

  const activeCli = useMemo(
    () => clis.find((c) => c.id === selectedCliId),
    [clis, selectedCliId]
  );

  const activeAcpAgent = useMemo(
    () => acpAgents.find((a) => a.id === selectedCliId),
    [acpAgents, selectedCliId]
  );

  const isNativeAgent = selectedCliId === "native_agent" || !selectedCliId;
  const isDirectOnly = selectedCliId === "direct" || selectedCliId === "direct_chat";
  const isAcpEngine = Boolean(activeAcpAgent) || selectedCliId.startsWith("acp:");
  const isExternalCli = !isNativeAgent && !isDirectOnly;

  const activeAcpOptions = isAcpEngine ? acpOptionsMap[selectedCliId] : undefined;
  const activeAcpModels = activeAcpOptions?.models;
  const activeAcpModes = activeAcpOptions?.modes;
  const activeAcpEfforts = activeAcpOptions?.currentEffort;

  const legacyClis = useMemo(
    () => clis.filter((c) => !acpAgents.some((a) => a.id === c.id)),
    [acpAgents, clis]
  );

  const modelButtonText = isAcpEngine
    ? (() => {
        const currentVal = acpModel || activeAcpModels?.current;
        const found = activeAcpModels?.options.find((o) => o.value === currentVal);
        return found?.name || currentVal || activeAcpAgent?.name || "CLI 默认模型";
      })()
    : activeProvider
      ? selectedModel || activeProvider.defaultModel
      : "配置模型";

  const activeEffortLabel = isAcpEngine && activeAcpEfforts
    ? activeAcpEfforts.options.find((o) => o.value === (acpEffort || activeAcpEfforts.current))?.name ||
      acpEffort ||
      activeAcpEfforts.current
    : null;

  const filteredProviderModels = useMemo(() => {
    const q = modelSearch.trim();
    const entries: Array<{
      key: string;
      providerId: string;
      providerName: string;
      model: string;
      recent: boolean;
      score: number;
      indices?: number[];
    }> = [];
    for (const p of providers.filter((x) => x.enabled)) {
      const models = p.models.length > 0 ? p.models : [p.defaultModel];
      for (const m of models) {
        const key = `${p.id}:${m}`;
        const isRecent = recentModels.includes(key);
        if (!q) {
          entries.push({
            key,
            providerId: p.id,
            providerName: p.name,
            model: m,
            recent: isRecent,
            score: isRecent ? 100 - recentModels.indexOf(key) : 0,
          });
          continue;
        }
        const matchModel = fuzzyMatch(q, m);
        const matchProv = fuzzyMatch(q, p.name);
        if (!matchModel && !matchProv) continue;
        entries.push({
          key,
          providerId: p.id,
          providerName: p.name,
          model: m,
          recent: isRecent,
          score:
            (matchModel?.score ?? -50) * 1.6 +
            (matchProv?.score ?? -50) * 0.5 +
            (isRecent ? 15 : 0),
          indices: matchModel?.indices,
        });
      }
    }
    return entries.sort((a, b) => b.score - a.score);
  }, [modelSearch, providers, recentModels]);

  const filteredAcpModels = useMemo(() => {
    const opts = activeAcpModels?.options ?? [];
    const q = modelSearch.trim();
    return opts
      .map((o) => {
        const key = `acp:${o.value}`;
        const isRecent = recentModels.includes(key);
        if (!q) {
          return {
            ...o,
            recent: isRecent,
            score: isRecent ? 100 - recentModels.indexOf(key) : 0,
            indices: undefined as number[] | undefined,
          };
        }
        const m = fuzzyMatch(q, o.name) ?? fuzzyMatch(q, o.value);
        if (!m) return null;
        return { ...o, recent: isRecent, score: m.score + (isRecent ? 12 : 0), indices: m.indices };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => b.score - a.score);
  }, [activeAcpModels?.options, modelSearch, recentModels]);

  const attachFile = async (relPath: string) => {
    setOpenMenu(null);
    setFileFilter("");
    if (attachments.some((a) => a.path === relPath)) return;
    if (/(^|\s)@$/.test(prompt)) onPromptChange(prompt.slice(0, -1));
    let snippet = "";
    try {
      const win = await riffwaveApi.readFileWindow(workspacePath, relPath, 1, 80);
      if (win.isBinary || !win.lines.length) {
        notify("warn", "无法引用二进制或空文件", relPath);
        return;
      }
      snippet = win.lines.join("\n");
    } catch {
      notify("warn", "引用文件失败", relPath);
      return;
    }
    onAddAttachment({
      id: `file-${relPath}`,
      kind: "file",
      label: relPath.split("/").pop() || relPath,
      path: relPath,
      content: snippet,
    });
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const applySlashCommand = (cmd: (typeof SLASH_COMMANDS)[number]) => {
    setOpenMenu(null);
    if (cmd.command === "/clear") {
      onClearThread();
      onPromptChange("");
      return;
    }
    if (cmd.command === "/plan") {
      onTogglePlanMode(!planMode);
      onPromptChange("");
      notify("info", !planMode ? "已进入规划模式（Plan Mode）" : "已退出规划模式");
      return;
    }
    if (cmd.command === "/compact") {
      onPromptChange("");
      onCompactThread?.();
      return;
    }
    if (cmd.command === "/plugins") {
      onPromptChange("");
      openPluginsHub("mcp");
      return;
    }
    onPromptChange(cmd.template);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const engineLabel = isNativeAgent
    ? "RiffWave Agent"
    : isDirectOnly
      ? "纯对话 API"
      : activeAcpAgent?.name || activeCli?.name || selectedCliId;

  const activePerm = PERMISSION_OPTIONS.find((p) => p.id === permissionMode) ?? PERMISSION_OPTIONS[1];
  const extCount =
    mcpServers.filter((m) => m.state === "connected").length +
    skills.filter((s) => s.enabled).length +
    plugins.filter((p) => p.enabled).length;
  const completedTodos = todos.filter((t) => t.status === "completed").length;

  const popoverPositionClass = centered
    ? "absolute left-0 top-full mt-2 z-40 rw-popover"
    : "absolute left-0 bottom-full mb-2 z-40 rw-popover-up";

  return (
    <div
      className={centered ? "w-full max-w-[740px] mx-auto" : "shrink-0 px-4 sm:px-8 pb-4 pt-2"}
      style={centered ? undefined : { backgroundColor: "var(--bg-canvas)" }}
    >
      {/* Standing Todo Checklist Bar */}
      {todos.length > 0 && !centered && (
        <details
          className="group/todo max-w-[760px] mx-auto mb-2 rounded-[var(--radius-md)] border overflow-hidden"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <summary className="list-none flex items-center gap-2 px-3 py-1.5 text-footnote font-medium text-[var(--text-secondary)] cursor-pointer select-none hover:bg-[var(--bg-hover)]">
            <ChevronRight className="w-3.5 h-3.5 text-[var(--text-muted)] transition-transform duration-150 group-open/todo:rotate-90" />
            <ListTodo className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
            <span>任务清单</span>
            <span className="font-mono-code text-caption text-[var(--text-muted)] ml-auto">
              {completedTodos}/{todos.length}
            </span>
          </summary>
          <div className="px-3 py-2 border-t space-y-1 max-h-[160px] overflow-y-auto rw-scroll" style={{ borderColor: "var(--border-subtle)" }}>
            {todos.map((item) => (
              <div key={item.id} className="flex items-start gap-2 text-footnote">
                {item.status === "completed" ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-[var(--status-ok)] shrink-0 mt-0.5" />
                ) : item.status === "in_progress" ? (
                  <span className="w-2 h-2 rounded-full rw-pulse shrink-0 mt-1.5 mx-0.5" style={{ backgroundColor: "var(--accent-primary)" }} />
                ) : (
                  <Circle className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0 mt-0.5" />
                )}
                <span
                  className={
                    item.status === "completed"
                      ? "line-through text-[var(--text-muted)]"
                      : "text-[var(--text-primary)]"
                  }
                >
                  {item.content}
                </span>
              </div>
            ))}
          </div>
        </details>
      )}

      <div
        ref={dockRef}
        className="max-w-[760px] mx-auto relative rounded-[var(--radius-lg)] border transition-colors"
        style={{
          backgroundColor: "var(--bg-elevated)",
          borderColor: "var(--border-default)",
          boxShadow: "var(--shadow-card)",
        }}
      >
        {/* SLASH COMMAND POPOVER */}
        {openMenu === "slash" && (
          <div
            className={`${popoverPositionClass} w-[380px] max-w-[92vw] rounded-[var(--radius-md)] border p-2`}
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-default)",
              boxShadow: "var(--shadow-popover)",
            }}
          >
            <div className="px-2 py-1 text-caption font-semibold text-[var(--text-muted)] flex items-center justify-between">
              <span>快捷指令与技能</span>
              <span className="font-mono-code">↑↓ · Enter</span>
            </div>
            <div className="max-h-[240px] overflow-y-auto rw-scroll">
              <ListBox
                items={filteredSlashCommands.map((c) => ({ ...c, id: c.command }))}
                selectedIndex={slashIndex}
                onSelectIndex={setSlashIndex}
                onActivate={(item) => applySlashCommand(item)}
                ariaLabel="快捷指令列表"
                idPrefix="slash"
                renderItem={(item) => (
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="font-mono-code text-footnote font-semibold text-[var(--accent-primary)]">
                        {item.command}
                      </span>
                      <span className="text-footnote text-[var(--text-primary)] truncate">{item.label}</span>
                    </div>
                    <div className="text-caption text-[var(--text-muted)] truncate mt-0.5">
                      {item.description}
                    </div>
                  </div>
                )}
              />
            </div>
          </div>
        )}

        {/* @ FILE CONTEXT POPOVER */}
        {openMenu === "files" && (
          <div
            className={`${popoverPositionClass} w-[420px] max-w-[92vw] rounded-[var(--radius-md)] border p-2.5 space-y-2`}
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-default)",
              boxShadow: "var(--shadow-popover)",
            }}
          >
            <div className="flex items-center gap-2">
              <Search className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
              <input
                autoFocus
                type="text"
                value={fileFilter}
                onChange={(e) => {
                  setFileFilter(e.target.value);
                  setFileIndex(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setFileIndex((i) => (fileMatches.length ? (i + 1) % fileMatches.length : 0));
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setFileIndex((i) => (fileMatches.length ? (i - 1 + fileMatches.length) % fileMatches.length : 0));
                  } else if (e.key === "Enter" && !isImeComposing(e) && fileMatches[fileIndex]) {
                    e.preventDefault();
                    void attachFile(fileMatches[fileIndex].path);
                  }
                }}
                placeholder="模糊搜索工作区文件..."
                className="rw-input flex-1 py-1 text-footnote font-mono-code"
              />
            </div>
            <div className="max-h-[240px] overflow-y-auto rw-scroll">
              <ListBox
                items={fileMatches}
                selectedIndex={fileIndex}
                onSelectIndex={setFileIndex}
                onActivate={(item) => void attachFile(item.path)}
                ariaLabel="工作区文件列表"
                idPrefix="ctxfile"
                renderItem={(item) => (
                  <span className="flex items-center gap-2 min-w-0 font-mono-code text-caption">
                    <FileCode2 className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
                    <span className="truncate">
                      <HighlightedText text={item.path} indices={item.indices} />
                    </span>
                  </span>
                )}
                empty={
                  <div className="py-6 text-center text-footnote text-[var(--text-muted)]">
                    没有匹配的文件
                  </div>
                }
              />
            </div>
          </div>
        )}

        {/* UNIFIED TWO-COLUMN MODEL & ENGINE POPOVER */}
        {openMenu === "model_engine" && (
          <div
            className={`${popoverPositionClass} w-[540px] max-w-[94vw] rounded-[var(--radius-md)] border overflow-hidden grid grid-cols-[196px_1fr]`}
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-default)",
              boxShadow: "var(--shadow-popover)",
            }}
          >
            {/* Left Column: Engines */}
            <div
              className="border-r p-2 space-y-0.5 max-h-[380px] overflow-y-auto rw-scroll"
              style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
            >
              <div className="px-2 py-1 text-caption font-semibold text-[var(--text-muted)]">
                执行引擎
              </div>
              <button
                type="button"
                onClick={() => onSelectCli("native_agent")}
                className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-[var(--radius-sm)] text-left text-footnote cursor-pointer transition-colors hover:bg-[var(--bg-hover)]"
                style={isNativeAgent ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)", fontWeight: 600 } : { color: "var(--text-secondary)" }}
              >
                <span className="flex items-center gap-1.5 min-w-0">
                  <Bot className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
                  <span className="truncate">RiffWave Agent</span>
                </span>
                {isNativeAgent && <Check className="w-3 h-3 text-[var(--accent-primary)] shrink-0" />}
              </button>

              <button
                type="button"
                onClick={() => onSelectCli("direct_chat")}
                className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-[var(--radius-sm)] text-left text-footnote cursor-pointer transition-colors hover:bg-[var(--bg-hover)]"
                style={isDirectOnly ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)", fontWeight: 600 } : { color: "var(--text-secondary)" }}
              >
                <span className="flex items-center gap-1.5 min-w-0">
                  <Cpu className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">纯对话 API</span>
                </span>
                {isDirectOnly && <Check className="w-3 h-3 text-[var(--accent-primary)] shrink-0" />}
              </button>

              {(acpAgents.length > 0 || legacyClis.length > 0) && (
                <div className="px-2 pt-2.5 pb-1 text-caption font-semibold text-[var(--text-muted)]">
                  本机官方 CLI 订阅
                </div>
              )}

              {acpAgents.map((agent) => {
                const selected = selectedCliId === agent.id;
                return (
                  <button
                    key={agent.id}
                    type="button"
                    disabled={!agent.installed}
                    onClick={() => onSelectCli(agent.id)}
                    className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-[var(--radius-sm)] text-left text-footnote cursor-pointer transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-45 disabled:cursor-not-allowed"
                    style={selected ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)", fontWeight: 600 } : { color: "var(--text-secondary)" }}
                    title={agent.installed ? "官方 CLI 订阅驱动 · 免 API Key" : agent.installHint}
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      <Terminal className="w-3.5 h-3.5 shrink-0 text-[var(--accent-primary)]" />
                      <span className="truncate">{agent.name}</span>
                    </span>
                    {!agent.installed ? (
                      <span className="text-micro text-[var(--text-muted)] shrink-0">未装</span>
                    ) : selected ? (
                      <Check className="w-3 h-3 text-[var(--accent-primary)] shrink-0" />
                    ) : (
                      <span className="text-micro text-[var(--status-ok)] shrink-0">免Key</span>
                    )}
                  </button>
                );
              })}

              {legacyClis.map((cli) => {
                const selected = selectedCliId === cli.id;
                return (
                  <button
                    key={cli.id}
                    type="button"
                    disabled={!cli.installed}
                    onClick={() => onSelectCli(cli.id)}
                    className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-[var(--radius-sm)] text-left text-footnote cursor-pointer transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-45 disabled:cursor-not-allowed"
                    style={selected ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)", fontWeight: 600 } : { color: "var(--text-secondary)" }}
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      <Terminal className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">{cli.name}</span>
                    </span>
                    {!cli.installed ? (
                      <span className="text-micro text-[var(--text-muted)] shrink-0">未装</span>
                    ) : selected ? (
                      <Check className="w-3 h-3 text-[var(--accent-primary)] shrink-0" />
                    ) : null}
                  </button>
                );
              })}
            </div>

            {/* Right Column: Models + Effort/Mode */}
            <div className="p-2.5 flex flex-col max-h-[380px] min-w-0 space-y-2">
              <div className="flex items-center gap-1.5">
                <div className="relative flex-1 min-w-0">
                  <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    autoFocus
                    type="text"
                    value={modelSearch}
                    onChange={(e) => setModelSearch(e.target.value)}
                    placeholder={isAcpEngine ? "搜索 CLI 可用模型..." : "搜索供应商或模型..."}
                    className="rw-input w-full pl-7 py-1 text-footnote"
                  />
                </div>
                {isAcpEngine && activeAcpAgent?.installed && (
                  <button
                    type="button"
                    disabled={probingAcpId === selectedCliId}
                    onClick={() => void probeAcpAgent(selectedCliId)}
                    className="rw-btn rw-btn-ghost p-1.5 shrink-0"
                    title="重新探测 CLI 模型列表"
                    aria-label="重新探测 CLI 模型列表"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${probingAcpId === selectedCliId ? "animate-spin" : ""}`} />
                  </button>
                )}
              </div>

              <div className="flex-1 overflow-y-auto rw-scroll space-y-0.5 pr-0.5">
                {isAcpEngine ? (
                  filteredAcpModels.length > 0 ? (
                    filteredAcpModels.map((opt) => {
                      const current = acpModel || activeAcpModels?.current;
                      const active = current === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => {
                            onChangeAcpModel?.(opt.value);
                            setRecentModels(pushRecentModel(`acp:${opt.value}`));
                            setOpenMenu(null);
                          }}
                          className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] text-left text-footnote transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
                          style={active ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)" } : { color: "var(--text-secondary)" }}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="truncate font-medium">
                              <HighlightedText text={opt.name} indices={opt.indices} />
                              {opt.recent && <span className="ml-1.5 text-micro text-[var(--accent-primary)]">最近</span>}
                            </div>
                          </div>
                          {active && <Check className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />}
                        </button>
                      );
                    })
                  ) : (
                    <div className="py-6 text-center text-footnote text-[var(--text-muted)]">
                      {probingAcpId === selectedCliId ? "正在探测可用模型…" : "CLI 未返回可选模型，使用默认配置"}
                    </div>
                  )
                ) : filteredProviderModels.length > 0 ? (
                  filteredProviderModels.map((entry) => {
                    const active = entry.providerId === activeProvider?.id && entry.model === (selectedModel || activeProvider.defaultModel);
                    return (
                      <button
                        key={entry.key}
                        type="button"
                        onClick={() => {
                          onSelectProviderModel(entry.providerId, entry.model);
                          setRecentModels(pushRecentModel(entry.key));
                          setOpenMenu(null);
                        }}
                        className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] text-left transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
                        style={active ? { backgroundColor: "var(--bg-selected)" } : undefined}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="text-footnote font-mono-code text-[var(--text-primary)] truncate">
                            <HighlightedText text={entry.model} indices={entry.indices} />
                            {entry.recent && <span className="ml-1.5 font-sans text-micro text-[var(--accent-primary)]">最近</span>}
                          </div>
                          <div className="text-micro text-[var(--text-muted)] truncate">{entry.providerName}</div>
                        </div>
                        {active && <Check className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />}
                      </button>
                    );
                  })
                ) : (
                  <div className="py-6 text-center text-footnote text-[var(--text-muted)]">
                    未找到匹配的模型
                  </div>
                )}
              </div>

              {/* Inline ACP Mode & Effort controls */}
              {isAcpEngine && (activeAcpModes || activeAcpEfforts) && (
                <div className="pt-2 border-t space-y-1.5" style={{ borderColor: "var(--border-subtle)" }}>
                  {activeAcpModes && (
                    <label className="flex items-center justify-between gap-2 text-caption text-[var(--text-secondary)]">
                      <span>模式{acpSessionLive ? "（即时）" : ""}</span>
                      <select
                        value={acpMode || activeAcpModes.current}
                        onChange={(e) => onChangeAcpMode?.(e.target.value)}
                        className="rw-input py-0.5 px-2 text-caption max-w-[180px]"
                      >
                        {activeAcpModes.options.map((o) => (
                          <option key={o.value} value={o.value}>{o.name}</option>
                        ))}
                      </select>
                    </label>
                  )}
                  {activeAcpEfforts && (
                    <label className="flex items-center justify-between gap-2 text-caption text-[var(--text-secondary)]">
                      <span>推理强度</span>
                      <select
                        value={acpEffort || activeAcpEfforts.current}
                        onChange={(e) => onChangeAcpEffort?.(e.target.value)}
                        className="rw-input py-0.5 px-2 text-caption max-w-[180px]"
                      >
                        {activeAcpEfforts.options.map((o) => (
                          <option key={o.value} value={o.value}>{o.name}</option>
                        ))}
                      </select>
                    </label>
                  )}
                </div>
              )}

              {/* Footer: Gateway toggle + Manage Providers */}
              {!isAcpEngine && (
                <div
                  className="pt-2 border-t flex items-center justify-between gap-2"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  <label className="flex items-center gap-1.5 text-caption text-[var(--text-secondary)] cursor-pointer select-none">
                    <Switch
                      ariaLabel="通过本地网关路由"
                      checked={routeViaGateway}
                      onChange={onToggleRouteViaGateway}
                    />
                    <span>本地网关</span>
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      setOpenMenu(null);
                      openModelHub("providers");
                    }}
                    className="inline-flex items-center gap-1 text-caption text-[var(--accent-primary)] hover:underline cursor-pointer"
                  >
                    <SlidersHorizontal className="w-3 h-3" />
                    管理供应商与密钥
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {/* PERMISSION POPOVER */}
        {openMenu === "permission" && (
          <div
            className={`${popoverPositionClass} w-[300px] max-w-[92vw] rounded-[var(--radius-md)] border p-2 space-y-0.5`}
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-default)",
              boxShadow: "var(--shadow-popover)",
            }}
          >
            <div className="px-2 py-1 text-caption font-semibold text-[var(--text-muted)]">
              执行权限策略
            </div>
            {PERMISSION_OPTIONS.map((opt) => {
              const active = permissionMode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    onChangePermissionMode(opt.id);
                    setOpenMenu(null);
                  }}
                  className="w-full flex items-start justify-between gap-2 px-2.5 py-2 rounded-[var(--radius-sm)] text-left transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
                  style={active ? { backgroundColor: "var(--bg-selected)" } : undefined}
                >
                  <div className="min-w-0">
                    <div
                      className="text-footnote font-medium"
                      style={{ color: opt.id === "danger_full_access" ? "var(--status-warn)" : "var(--text-primary)" }}
                    >
                      {opt.label}
                    </div>
                    <div className="text-caption text-[var(--text-muted)] leading-snug mt-0.5">
                      {opt.desc}
                    </div>
                  </div>
                  {active && <Check className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0 mt-0.5" />}
                </button>
              );
            })}
          </div>
        )}

        {/* UNIFIED + MENU POPOVER */}
        {openMenu === "plus" && (
          <div
            className={`${popoverPositionClass} w-[280px] max-w-[92vw] rounded-[var(--radius-md)] border p-2 space-y-1`}
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-default)",
              boxShadow: "var(--shadow-popover)",
            }}
          >
            <button
              type="button"
              onClick={() => void openFilePicker()}
              className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-[var(--radius-sm)] text-left text-footnote text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              <AtSign className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
              <span className="flex-1">引用工作区文件</span>
              <span className="text-micro font-mono-code text-[var(--text-muted)]">@</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setSlashIndex(0);
                setOpenMenu("slash");
              }}
              className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-[var(--radius-sm)] text-left text-footnote text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              <Slash className="w-4 h-4 text-[var(--text-secondary)] shrink-0" />
              <span className="flex-1">快捷指令与技能</span>
              <span className="text-micro font-mono-code text-[var(--text-muted)]">/</span>
            </button>

            <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />

            {isNativeAgent && (
              <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)]">
                <span className="flex items-center gap-2.5 text-footnote text-[var(--text-primary)]">
                  <Map className="w-4 h-4 text-[var(--text-secondary)] shrink-0" />
                  <span>规划模式 (Plan)</span>
                </span>
                <Switch ariaLabel="规划模式" checked={planMode} onChange={onTogglePlanMode} />
              </div>
            )}

            {hasWorkspace && !isDirectOnly && (
              <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)]">
                <span className="flex items-center gap-2.5 text-footnote text-[var(--text-primary)]">
                  <GitFork className="w-4 h-4 text-[var(--text-secondary)] shrink-0" />
                  <span>Git Worktree 隔离</span>
                </span>
                <Switch ariaLabel="Git Worktree 隔离" checked={useWorktree} onChange={onToggleWorktree} />
              </div>
            )}

            <div className="my-1 border-t" style={{ borderColor: "var(--border-subtle)" }} />

            <button
              type="button"
              onClick={() => {
                setOpenMenu(null);
                openPluginsHub("mcp");
              }}
              className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-[var(--radius-sm)] text-left text-footnote text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              <Plug className="w-4 h-4 text-[var(--text-secondary)] shrink-0" />
              <span className="flex-1">插件 / MCP / Skills</span>
              {extCount > 0 && (
                <span className="rw-badge text-micro font-mono-code" style={{ backgroundColor: "var(--accent-primary-soft)", color: "var(--accent-primary)" }}>
                  {extCount}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setOpenMenu("params")}
              className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-[var(--radius-sm)] text-left text-footnote text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              <Sliders className="w-4 h-4 text-[var(--text-secondary)] shrink-0" />
              <span className="flex-1">高级推理参数</span>
            </button>
          </div>
        )}

        {/* ADVANCED PARAMS POPOVER */}
        {openMenu === "params" && (
          <div
            className={`${popoverPositionClass} w-[340px] max-w-[92vw] rounded-[var(--radius-md)] border p-3.5 space-y-3`}
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-default)",
              boxShadow: "var(--shadow-popover)",
            }}
          >
            <div className="flex items-center justify-between">
              <span className="text-footnote font-semibold text-[var(--text-primary)]">高级推理参数</span>
              <button type="button" onClick={() => setOpenMenu(null)} className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer" aria-label="关闭">
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            <label className="block space-y-1">
              <span className="text-footnote text-[var(--text-secondary)]">System Prompt</span>
              <textarea
                rows={3}
                value={systemPrompt}
                onChange={(e) => onUpdateParams({ systemPrompt: e.target.value, temperature, maxTokens })}
                placeholder="留空则使用 RiffWave 默认工程助手指令..."
                className="rw-input w-full resize-none text-footnote"
              />
            </label>

            <label className="block space-y-1">
              <div className="flex items-center justify-between text-footnote text-[var(--text-secondary)]">
                <span>Temperature</span>
                <span className="font-mono-code tabular-nums">{temperature.toFixed(2)}</span>
              </div>
              <input
                type="range"
                min={0}
                max={1.5}
                step={0.05}
                value={temperature}
                onChange={(e) => onUpdateParams({ systemPrompt, temperature: Number(e.target.value), maxTokens })}
                className="w-full cursor-pointer"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-footnote text-[var(--text-secondary)]">Max Tokens（输出上限）</span>
              <input
                type="number"
                min={256}
                max={32768}
                step={256}
                value={maxTokens}
                onChange={(e) => onUpdateParams({ systemPrompt, temperature, maxTokens: Number(e.target.value) || 4096 })}
                className="rw-input w-full font-mono-code"
              />
            </label>
          </div>
        )}

        {/* Active Chips Row: Attachments + Active Flags (Plan / Worktree / Gateway) */}
        {(attachments.length > 0 || planMode || (hasWorkspace && !isDirectOnly && useWorktree) || routeViaGateway) && (
          <div className="px-3 pt-2.5 flex flex-wrap gap-1.5">
            {attachments.map((chip) => (
              <span
                key={chip.id}
                className="inline-flex items-center gap-1.5 pl-2 pr-1 py-0.5 rounded-[var(--radius-xs)] text-caption font-mono-code border"
                style={{
                  backgroundColor: "var(--bg-inset)",
                  borderColor: "var(--border-subtle)",
                  color: "var(--text-secondary)",
                }}
              >
                <FileCode2 className="w-3 h-3 text-[var(--accent-primary)]" />
                <span className="max-w-[180px] truncate" title={chip.path || chip.label}>
                  {chip.label}
                </span>
                <button
                  type="button"
                  onClick={() => onRemoveAttachment(chip.id)}
                  className="p-0.5 rounded hover:bg-[var(--bg-hover)] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                  aria-label={`移除 ${chip.label}`}
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            ))}

            {planMode && isNativeAgent && (
              <button
                type="button"
                onClick={() => onTogglePlanMode(false)}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-xs)] text-caption border cursor-pointer"
                style={{
                  backgroundColor: "var(--accent-primary-soft)",
                  borderColor: "var(--accent-primary)",
                  color: "var(--accent-primary)",
                }}
                title="点击关闭规划模式"
              >
                <Map className="w-3 h-3" />
                <span>规划模式</span>
                <X className="w-2.5 h-2.5" />
              </button>
            )}

            {hasWorkspace && !isDirectOnly && useWorktree && (
              <button
                type="button"
                onClick={() => onToggleWorktree(false)}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-xs)] text-caption border cursor-pointer"
                style={{
                  backgroundColor: "var(--accent-primary-soft)",
                  borderColor: "var(--border-subtle)",
                  color: "var(--accent-primary)",
                }}
                title="点击关闭 Worktree 隔离"
              >
                <GitFork className="w-3 h-3" />
                <span>Worktree</span>
                <X className="w-2.5 h-2.5" />
              </button>
            )}

            {routeViaGateway && !isAcpEngine && (
              <button
                type="button"
                onClick={() => onToggleRouteViaGateway(false)}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-xs)] text-caption border cursor-pointer text-[var(--text-secondary)]"
                style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
                title="点击关闭本地网关路由"
              >
                <Sparkles className="w-3 h-3 text-[var(--accent-primary)]" />
                <span>本地网关</span>
                <X className="w-2.5 h-2.5" />
              </button>
            )}
          </div>
        )}

        {diagnostic && (
          <div key={diagnostic.id} className="mx-2.5 mt-2 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-inset)] text-footnote">
            <div className="flex items-center gap-2 px-2.5 py-1.5">
              <Sparkles className="w-3.5 h-3.5 shrink-0 text-[var(--accent-primary)]" />
              <strong className="truncate flex-1" title={diagnostic.title}>{diagnostic.title}</strong>
              {source && <button type="button" className="rw-btn shrink-0 text-caption"
                title="定位到当前工作区文件，历史版本行号可能不同"
                onClick={() => openCodeLocation({ ...source, line: Number.isSafeInteger(sourceLine) && sourceLine > 0 ? sourceLine : source.line })}>
                回到源码
              </button>}
              <button type="button" className="rw-btn p-1" aria-label="移除上下文" title="移除上下文" onClick={onClearDiagnostic}>
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <details className="px-2.5 pb-1 text-[var(--text-secondary)]">
              <summary className="truncate cursor-pointer" title={diagnostic.summary}>预览 · {diagnostic.summary}</summary>
              <pre className="mt-1 max-h-[18vh] overflow-auto rw-scroll font-mono-code text-caption whitespace-pre-wrap break-all">{diagnostic.rawExcerpt}</pre>
            </details>
            <div className="flex flex-wrap gap-1 px-2 pb-1.5">
              {diagnostic.suggestedPromptZh && (
                <button type="button" className="rw-btn text-caption text-[var(--accent-primary)]"
                  title={diagnostic.suggestedPromptZh} onClick={() => appendSuggestion(diagnostic.suggestedPromptZh)}>
                  使用建议
                </button>
              )}
              {diagnostic.source === "code_snippet" && <>
                <button type="button" className="rw-btn text-caption"
                  onClick={() => appendSuggestion("请只给出可预览的修改建议，不要写文件。把涉及的现有文件合并在一个 diff 代码块中，使用标准 unified diff，包含 --- a/路径、+++ b/路径、准确的 @@ 行号和上下文。")}>
                  建议补丁
                </button>
                <button type="button" className="rw-btn text-caption"
                  onClick={() => appendSuggestion("请解释这段代码的执行流程、关键约束和边界情况。")}>解释代码</button>
                <button type="button" className="rw-btn text-caption"
                  onClick={() => appendSuggestion("请针对这段代码给出覆盖正常流程、边界和失败场景的测试用例及断言。")}>设计测试</button>
              </>}
            </div>
          </div>
        )}

        {/* Auto-Growing Prompt Input */}
        <div className="px-3.5 pt-3 pb-1.5">
          <textarea
            ref={textareaRef}
            rows={1}
            value={prompt}
            onChange={(e) => {
              const val = e.target.value;
              onPromptChange(val);
              const trimmed = val.trimStart();
              if (trimmed.startsWith("/") && !trimmed.includes(" ") && !trimmed.includes("\n")) {
                setOpenMenu("slash");
                setSlashIndex(0);
              } else if (openMenu === "slash") {
                setOpenMenu(null);
              }
              const caret = e.target.selectionStart ?? val.length;
              const before = val.slice(0, caret);
              if (hasWorkspace && /(^|\s)@$/.test(before)) {
                void ensureFilesLoaded().then((ok) => {
                  if (ok) {
                    setFileFilter("");
                    setFileIndex(0);
                    setOpenMenu("files");
                  }
                });
              }
            }}
            onPaste={(e) => {
              const text = e.clipboardData?.getData("text/plain") ?? "";
              if (!text) return;
              const lineCount = text.split("\n").length;
              if (lineCount > 30) {
                e.preventDefault();
                onAddAttachment({
                  id: `paste-${Date.now()}`,
                  kind: "snippet",
                  label: `粘贴内容 (${lineCount} 行)`,
                  content: text,
                });
                notify("info", `已折叠粘贴内容（${lineCount} 行）为上下文附件`);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !openMenu && sending) {
                e.preventDefault();
                onStop();
                return;
              }
              if (
                e.key === "ArrowUp" &&
                !openMenu &&
                prompt === "" &&
                e.currentTarget.selectionStart === 0 &&
                onEditLastUserMessage
              ) {
                e.preventDefault();
                onEditLastUserMessage();
                return;
              }
              if (openMenu === "slash") {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSlashIndex((i) => (i + 1) % filteredSlashCommands.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSlashIndex((i) => (i - 1 + filteredSlashCommands.length) % filteredSlashCommands.length);
                  return;
                }
                if (e.key === "Enter" && !isImeComposing(e) && filteredSlashCommands[slashIndex]) {
                  e.preventDefault();
                  applySlashCommand(filteredSlashCommands[slashIndex]);
                  return;
                }
              }
              if (e.key === "Enter" && !e.shiftKey && !isImeComposing(e)) {
                e.preventDefault();
                if (!sending && prompt.trim()) onSend();
              }
            }}
            placeholder={
              hasWorkspace
                ? "描述你想做什么，输入 / 调用指令，输入 @ 引用文件（Enter 发送）…"
                : "输入问题、代码或报错日志（Enter 发送，Shift+Enter 换行）…"
            }
            className="w-full bg-transparent border-0 resize-none outline-none text-body-sm leading-[1.55] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
          />
        </div>

        {/* Minimal 4-Slot Bottom Control Bar */}
        <div className="px-2.5 pb-2.5 pt-1 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            {/* Slot 1: Unified + Menu */}
            <button
              type="button"
              onClick={() => setOpenMenu((m) => (m === "plus" ? null : "plus"))}
              className="w-7 h-7 rounded-[var(--radius-sm)] border flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer shrink-0"
              style={{
                borderColor: openMenu === "plus" ? "var(--border-strong)" : "var(--border-subtle)",
                backgroundColor: openMenu === "plus" ? "var(--bg-hover)" : "transparent",
              }}
              title="附件、模式、插件与高级参数"
              aria-label="更多输入选项"
            >
              <Plus className="w-4 h-4" />
            </button>

            {/* Slot 2: Unified Model & Engine Pill */}
            <button
              type="button"
              onClick={() => {
                setModelSearch("");
                setOpenMenu((m) => (m === "model_engine" ? null : "model_engine"));
              }}
              className="flex items-center gap-1.5 h-7 px-2.5 rounded-[var(--radius-sm)] border text-footnote font-medium transition-colors cursor-pointer hover:bg-[var(--bg-hover)] min-w-0"
              style={{
                backgroundColor: openMenu === "model_engine" ? "var(--bg-hover)" : "var(--bg-inset)",
                borderColor: isExternalCli ? "var(--accent-primary)" : "var(--border-subtle)",
                color: "var(--text-primary)",
              }}
              title={`引擎：${engineLabel} · 点击切换引擎或模型`}
            >
              {isExternalCli ? (
                <Terminal className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
              ) : (
                <Bot className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
              )}
              <span className="truncate max-w-[180px] font-mono-code text-caption">{modelButtonText}</span>
              {activeEffortLabel && (
                <span className="hidden sm:inline text-micro text-[var(--text-muted)] shrink-0">
                  · {activeEffortLabel}
                </span>
              )}
              <ChevronDown className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
            </button>

            {/* Slot 3: Permission Pill */}
            {!isDirectOnly && (
              <button
                type="button"
                onClick={() => setOpenMenu((m) => (m === "permission" ? null : "permission"))}
                className="flex items-center gap-1 h-7 px-2 rounded-[var(--radius-sm)] text-footnote transition-colors cursor-pointer hover:bg-[var(--bg-hover)] border shrink-0"
                style={{
                  borderColor: permissionMode === "danger_full_access" ? "var(--status-warn)" : "var(--border-subtle)",
                  color: permissionMode === "danger_full_access" ? "var(--status-warn)" : "var(--text-secondary)",
                }}
                title={activePerm.desc}
              >
                <Shield className="w-3 h-3 shrink-0" />
                <span>{activePerm.label}</span>
              </button>
            )}
          </div>

          {/* Slot 4: Morphing Send / Stop Button */}
          <button
            type="button"
            onClick={sending ? onStop : onSend}
            disabled={!sending && !prompt.trim()}
            className={`rw-btn h-8 min-w-[76px] px-3 shrink-0 ${sending ? "rw-btn-danger" : "rw-btn-primary"}`}
            style={{
              transition:
                "background-color var(--dur-base) var(--ease-out), color var(--dur-base) var(--ease-out), transform var(--dur-fast) var(--ease-out), opacity var(--dur-fast) var(--ease-out)",
            }}
            title={sending ? "停止当前生成（Esc）" : prompt.trim() ? "发送（Enter）" : "请先输入指令"}
          >
            {sending ? (
              <>
                <Square className="w-3 h-3 fill-current" />
                <span>停止</span>
              </>
            ) : (
              <>
                <ArrowUp className="w-3.5 h-3.5" />
                <span>发送</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
