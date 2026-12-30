import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  Folder,
  Loader2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";
import { t, useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/keyboard";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  LaunchScriptItem,
  SuggestedLaunchScriptDto,
  TerminalProfile,
} from "@/types/riffwave";

interface RunConfigsWidgetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const KEY_PREFIX = "rw.launchScripts.v1:";
const KEY_ACTIVE_PREFIX = "rw.launchScripts.active.v1:";

function loadScripts(workspacePath: string): LaunchScriptItem[] {
  try {
    const raw = localStorage.getItem(`${KEY_PREFIX}${workspacePath}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as LaunchScriptItem[]) : [];
  } catch {
    return [];
  }
}

function saveScripts(workspacePath: string, scripts: LaunchScriptItem[]) {
  try {
    localStorage.setItem(`${KEY_PREFIX}${workspacePath}`, JSON.stringify(scripts));
  } catch {
    // ignore storage quota errors
  }
}

function loadActiveId(workspacePath: string): string | null {
  try {
    return localStorage.getItem(`${KEY_ACTIVE_PREFIX}${workspacePath}`);
  } catch {
    return null;
  }
}

function saveActiveId(workspacePath: string, id: string | null) {
  try {
    if (id) localStorage.setItem(`${KEY_ACTIVE_PREFIX}${workspacePath}`, id);
    else localStorage.removeItem(`${KEY_ACTIVE_PREFIX}${workspacePath}`);
  } catch {
    // ignore
  }
}

function scriptDisplayName(item: LaunchScriptItem): string {
  const n = item.name.trim();
  if (n) return n;
  return item.command.split(/\r?\n/)[0].trim() || t("未命名服务", "Untitled Service");
}

function existingKeyForScript(item: LaunchScriptItem): string {
  const cwd = (item.cwd ?? "").trim().toLowerCase();
  const cmd = item.command.trim().toLowerCase();
  return cwd ? `${cwd}::${cmd}` : cmd;
}

export function RunConfigsWidget({ open, onOpenChange }: RunConfigsWidgetProps) {
  const {
    workspacePath,
    providers,
    runningScripts,
    runLaunchScript,
    stopLaunchScript,
    stopAllLaunchScripts,
    focusLaunchScript,
    notify,
  } = useWorkbench();
  const { tr } = useI18n();

  const [scripts, setScripts] = useState<LaunchScriptItem[]>(() => loadScripts(workspacePath));
  const [selectedId, setSelectedId] = useState<string | null>(() => loadActiveId(workspacePath));
  const [profiles, setProfiles] = useState<TerminalProfile[]>([]);

  // Inline create form
  const [addExpanded, setAddExpanded] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [draftCommand, setDraftCommand] = useState("");
  const [draftCwd, setDraftCwd] = useState("");
  const [draftProfileId, setDraftProfileId] = useState("");

  // Inline edit state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editCommand, setEditCommand] = useState("");
  const [editCwd, setEditCwd] = useState("");
  const [editProfileId, setEditProfileId] = useState("");

  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // AI / manifest suggestion state
  const [aiHint, setAiHint] = useState("");
  const [suggesting, setSuggesting] = useState(false);
  const [suggestions, setSuggestions] = useState<SuggestedLaunchScriptDto[]>([]);
  const [selectedIdx, setSelectedIdx] = useState<Set<number>>(new Set());
  const [suggestMeta, setSuggestMeta] = useState<{
    source: string;
    model?: string | null;
    note?: string | null;
  } | null>(null);
  const suggestSeqRef = useRef(0);
  const startAllTimersRef = useRef<number[]>([]);

  useEffect(() => {
    return () => {
      for (const id of startAllTimersRef.current) window.clearTimeout(id);
      startAllTimersRef.current = [];
    };
  }, []);

  // Load shell profiles once
  useEffect(() => {
    let mounted = true;
    void riffwaveApi
      .terminalListProfiles()
      .then((list) => {
        if (mounted) setProfiles(list);
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, []);

  // Reload per-workspace scripts when workspace changes
  useEffect(() => {
    suggestSeqRef.current += 1;
    setSuggesting(false);
    for (const id of startAllTimersRef.current) window.clearTimeout(id);
    startAllTimersRef.current = [];
    const nextScripts = loadScripts(workspacePath);
    const savedActive = loadActiveId(workspacePath);
    setScripts(nextScripts);
    setSelectedId(
      savedActive && nextScripts.some((s) => s.id === savedActive)
        ? savedActive
        : nextScripts[0]?.id ?? null
    );
    setSuggestions([]);
    setSuggestMeta(null);
    setEditingId(null);
    setConfirmDeleteId(null);
    setAddExpanded(false);
  }, [workspacePath]);

  // Allow Command Palette to open this popover cleanly
  useEffect(() => {
    const onOpen = () => onOpenChange(true);
    window.addEventListener("riffwave:open-run-configs", onOpen);
    return () => window.removeEventListener("riffwave:open-run-configs", onOpen);
  }, [onOpenChange]);

  const persist = (next: LaunchScriptItem[], nextSelectedId?: string | null) => {
    setScripts(next);
    saveScripts(workspacePath, next);
    if (nextSelectedId !== undefined) {
      setSelectedId(nextSelectedId);
      saveActiveId(workspacePath, nextSelectedId);
    } else if (next.length > 0 && (!selectedId || !next.some((s) => s.id === selectedId))) {
      setSelectedId(next[0].id);
      saveActiveId(workspacePath, next[0].id);
    } else if (next.length === 0) {
      setSelectedId(null);
      saveActiveId(workspacePath, null);
    }
  };

  const selectScript = (id: string) => {
    setSelectedId(id);
    saveActiveId(workspacePath, id);
  };

  const selectedScript = useMemo(
    () => scripts.find((s) => s.id === selectedId) ?? scripts[0] ?? null,
    [scripts, selectedId]
  );

  const runningCount = useMemo(
    () => Object.values(runningScripts).filter((r) => r.status === "running").length,
    [runningScripts]
  );

  const selectedState = selectedScript ? runningScripts[selectedScript.id] : undefined;
  const isSelectedRunning = selectedState?.status === "running";

  const bestProvider = useMemo(() => {
    return (
      providers.find(
        (p) =>
          p.enabled &&
          (p.hasApiKey ||
            (p.baseUrl || "").includes("127.0.0.1") ||
            (p.baseUrl || "").includes("localhost"))
      ) ?? null
    );
  }, [providers]);

  const profileLabel = (profileId?: string): string | null => {
    if (!profileId) return null;
    return profiles.find((p) => p.id === profileId)?.label ?? profileId;
  };

  const handleRunOne = (item: LaunchScriptItem, opts?: { close?: boolean; focus?: boolean }) => {
    selectScript(item.id);
    runLaunchScript(item, { focus: opts?.focus ?? true });
    if (opts?.close) onOpenChange(false);
  };

  const handleStartAll = () => {
    const toStart = scripts.filter((s) => runningScripts[s.id]?.status !== "running");
    if (toStart.length === 0) {
      notify("info", tr("所有已配置服务均已在运行中", "All configured services are already running"));
      return;
    }
    toStart.forEach((item, idx) => {
      const tid = window.setTimeout(() => {
        startAllTimersRef.current = startAllTimersRef.current.filter((id) => id !== tid);
        runLaunchScript(item, { focus: idx === 0 });
      }, idx * 140);
      startAllTimersRef.current.push(tid);
    });
    notify("success", tr(`正在终端中启动 ${toStart.length} 个服务`, `Starting ${toStart.length} service(s) in terminal`));
    onOpenChange(false);
  };

  const handleAdd = (runImmediately: boolean) => {
    const cmd = draftCommand.trim();
    if (!cmd) return;
    const item: LaunchScriptItem = {
      id: `ls-${Date.now()}`,
      name: draftName.trim(),
      command: cmd,
      cwd: draftCwd.trim() || undefined,
      profileId: draftProfileId || undefined,
    };
    persist([...scripts, item], item.id);
    setDraftName("");
    setDraftCommand("");
    setDraftCwd("");
    setDraftProfileId("");
    setAddExpanded(false);
    if (runImmediately) {
      runLaunchScript(item, { focus: true });
      onOpenChange(false);
    } else {
      notify("success", tr(`已添加启动配置：${scriptDisplayName(item)}`, `Added run config: ${scriptDisplayName(item)}`));
    }
  };

  const beginEdit = (item: LaunchScriptItem) => {
    setEditingId(item.id);
    setEditName(item.name);
    setEditCommand(item.command);
    setEditCwd(item.cwd ?? "");
    setEditProfileId(item.profileId ?? "");
    setConfirmDeleteId(null);
  };

  const saveEdit = () => {
    if (!editingId) return;
    const cmd = editCommand.trim();
    if (!cmd) return;
    const next = scripts.map((s) =>
      s.id === editingId
        ? {
            ...s,
            name: editName.trim(),
            command: cmd,
            cwd: editCwd.trim() || undefined,
            profileId: editProfileId || undefined,
          }
        : s
    );
    persist(next);
    setEditingId(null);
    notify("success", tr("已更新启动配置", "Updated run configuration"));
  };

  const handleAiSuggest = async () => {
    if (suggesting) return;
    const seq = ++suggestSeqRef.current;
    setSuggesting(true);
    try {
      const res = await riffwaveApi.suggestLaunchScripts({
        workspacePath,
        providerId: bestProvider?.id,
        model: bestProvider?.defaultModel || undefined,
        userHint: aiHint.trim() || undefined,
        existingCommands: scripts.map(existingKeyForScript),
      });
      if (seq !== suggestSeqRef.current) return;
      setSuggestions(res.scripts);
      setSelectedIdx(new Set(res.scripts.map((_, i) => i)));
      setSuggestMeta({ source: res.source, model: res.model, note: res.note });
      if (res.scripts.length === 0) {
        notify("info", tr("没有发现新的可添加启动脚本", "No new launch scripts detected"), res.note || undefined);
      }
    } catch (err) {
      if (seq !== suggestSeqRef.current) return;
      notify("error", tr("识别启动脚本失败", "Failed to detect launch scripts"), err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === suggestSeqRef.current) {
        setSuggesting(false);
      }
    }
  };

  const handleAddSelected = () => {
    const picked = suggestions.filter((_, idx) => selectedIdx.has(idx));
    if (picked.length === 0) return;
    const now = Date.now();
    const additions: LaunchScriptItem[] = picked.map((s, i) => ({
      id: `ls-${now}-${i}`,
      name: s.name.trim(),
      command: s.command.trim(),
      cwd: s.cwd?.trim() || undefined,
    }));
    const next = [...scripts, ...additions];
    persist(next, selectedId ?? additions[0]?.id ?? null);
    setSuggestions([]);
    setSelectedIdx(new Set());
    setSuggestMeta(null);
    setAiHint("");
    notify("success", tr(`已添加 ${additions.length} 条启动配置`, `Added ${additions.length} run config(s)`));
  };

  const toggleSuggestion = (idx: number) => {
    setSelectedIdx((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  return (
    <div className="relative flex items-center">
      {/* Compact IDEA-style Segmented Run/Services Control */}
      <div
        className="flex items-center h-7 rounded-[var(--radius-sm)] border overflow-hidden"
        style={{
          backgroundColor: open ? "var(--bg-hover)" : "var(--bg-elevated)",
          borderColor: open
            ? "var(--border-strong)"
            : runningCount > 0
              ? "var(--status-ok)"
              : "var(--border-subtle)",
        }}
      >
        <button
          type="button"
          onClick={() => onOpenChange(!open)}
          className="h-full px-2 flex items-center gap-1.5 text-footnote font-medium transition-colors cursor-pointer hover:bg-[var(--bg-hover)] min-w-0"
          style={{ color: "var(--text-primary)" }}
          title={tr("运行与服务配置（在底部集成终端中运行前后端服务）", "Run & Services (run frontend/backend services in the bottom terminal)")}
          aria-expanded={open}
          aria-label={tr("运行与服务配置", "Run & Services configuration")}
        >
          {isSelectedRunning || runningCount > 0 ? (
            <span
              className="w-2 h-2 rounded-full shrink-0 rw-pulse"
              style={{ backgroundColor: "var(--status-ok)" }}
            />
          ) : (
            <Terminal className="w-3.5 h-3.5 shrink-0 text-[var(--accent-primary)]" />
          )}
          <span className="max-w-[120px] lg:max-w-[165px] truncate">
            {selectedScript ? scriptDisplayName(selectedScript) : tr("启动脚本", "Run Configs")}
          </span>
          {runningCount > 1 && (
            <span
              className="px-1.5 rounded-full text-micro font-mono-code font-semibold tabular-nums shrink-0"
              style={{ backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }}
            >
              {runningCount}
            </span>
          )}
          <ChevronDown
            className={`w-3 h-3 text-[var(--text-muted)] shrink-0 transition-transform duration-150 ${
              open ? "rotate-180" : ""
            }`}
          />
        </button>

        {selectedScript && (
          <div
            className="flex items-center h-full border-l"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            {isSelectedRunning ? (
              <>
                <button
                  type="button"
                  onClick={() => handleRunOne(selectedScript, { focus: true })}
                  className="h-full w-6 flex items-center justify-center cursor-pointer transition-colors hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  title={tr(`重启 ${scriptDisplayName(selectedScript)}`, `Restart ${scriptDisplayName(selectedScript)}`)}
                  aria-label={tr(`重启 ${scriptDisplayName(selectedScript)}`, `Restart ${scriptDisplayName(selectedScript)}`)}
                >
                  <RefreshCw className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  onClick={() => stopLaunchScript(selectedScript.id)}
                  className="h-full w-6 flex items-center justify-center cursor-pointer transition-colors hover:bg-[var(--status-err-soft)] text-[var(--status-err)]"
                  title={tr(`停止 ${scriptDisplayName(selectedScript)} (Ctrl+C)`, `Stop ${scriptDisplayName(selectedScript)} (Ctrl+C)`)}
                  aria-label={tr(`停止 ${scriptDisplayName(selectedScript)}`, `Stop ${scriptDisplayName(selectedScript)}`)}
                >
                  <Square className="w-2.5 h-2.5 fill-current" />
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => handleRunOne(selectedScript, { focus: true })}
                className="h-full w-7 flex items-center justify-center cursor-pointer transition-colors hover:bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                title={tr(`运行 ${scriptDisplayName(selectedScript)}（在底部终端打开）`, `Run ${scriptDisplayName(selectedScript)} in bottom terminal`)}
                aria-label={tr(`运行 ${scriptDisplayName(selectedScript)}`, `Run ${scriptDisplayName(selectedScript)}`)}
              >
                <Play className="w-3 h-3 fill-current" />
              </button>
            )}
          </div>
        )}
      </div>

      {/* Popover Panel */}
      {open && (
        <div
          role="dialog"
          aria-label={tr("运行与服务配置", "Run & Services configuration")}
          className="absolute right-0 top-9 w-[440px] max-w-[92vw] rounded-[var(--radius-md)] border p-3 z-50 rw-popover space-y-2.5"
          style={{
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-default)",
            boxShadow: "var(--shadow-popover)",
          }}
        >
          {/* Header */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-footnote font-semibold text-[var(--text-primary)]">
                {tr("运行与服务", "Run & Services")}
              </span>
              {runningCount > 0 ? (
                <span
                  className="px-1.5 py-0.5 rounded-full text-micro font-mono-code font-medium tabular-nums"
                  style={{ backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }}
                >
                  {tr(`${runningCount} 运行中`, `${runningCount} running`)}
                </span>
              ) : (
                <span className="text-caption text-[var(--text-muted)]">
                  {tr("联动底部终端", "Integrated terminal")}
                </span>
              )}
            </div>

            <div className="flex items-center gap-1 shrink-0">
              {scripts.length >= 2 && (
                <button
                  type="button"
                  onClick={handleStartAll}
                  className="rw-btn text-caption py-0.5 px-2"
                  title={tr("在底部终端独立标签中启动全部未运行服务", "Start all stopped services in separate terminal tabs")}
                >
                  <Play className="w-2.5 h-2.5 fill-current text-[var(--status-ok)]" />
                  <span>{tr("全部启动", "Start All")}</span>
                </button>
              )}
              {runningCount > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    stopAllLaunchScripts();
                    notify("info", tr("已向所有运行中服务发送停止信号", "Sent stop signal to all running services"));
                  }}
                  className="rw-btn rw-btn-danger text-caption py-0.5 px-2"
                  title={tr("向所有运行中的服务发送 Ctrl+C 停止", "Send Ctrl+C to stop all running services")}
                >
                  <Square className="w-2.5 h-2.5 fill-current" />
                  <span>{tr("全部停止", "Stop All")}</span>
                </button>
              )}
            </div>
          </div>

          {/* Configured Services List */}
          {scripts.length === 0 ? (
            <div
              className="rounded-[var(--radius-sm)] border py-4 px-3 text-center space-y-2"
              style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
            >
              <div className="text-footnote text-[var(--text-secondary)]">
                {tr("尚未配置启动服务", "No run configurations yet")}
              </div>
              <div className="text-caption text-[var(--text-muted)]">
                {tr(
                  "自动识别 package.json / Maven pom.xml / Gradle / Cargo / IntelliJ .run 配置",
                  "Auto-detects package.json, Maven pom.xml, Gradle, Cargo, and IntelliJ .run configs"
                )}
              </div>
              <button
                type="button"
                disabled={suggesting}
                onClick={() => void handleAiSuggest()}
                className="rw-btn rw-btn-primary text-footnote py-1 px-3"
              >
                {suggesting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Sparkles className="w-3.5 h-3.5" />
                )}
                <span>{suggesting ? tr("扫描中…", "Scanning…") : tr("一键扫描项目启动脚本", "Scan Project Scripts")}</span>
              </button>
            </div>
          ) : (
            <div className="space-y-1.5 max-h-[240px] overflow-y-auto rw-scroll pr-0.5">
              {scripts.map((item) => {
                const state = runningScripts[item.id];
                const isRunning = state?.status === "running";
                const hasExitedTab = state?.status === "exited";
                const isSelected = selectedScript?.id === item.id;
                const label = scriptDisplayName(item);
                const shLabel = profileLabel(item.profileId);

                if (editingId === item.id) {
                  return (
                    <div
                      key={item.id}
                      className="rounded-[var(--radius-sm)] border p-2.5 space-y-1.5"
                      style={{
                        backgroundColor: "var(--bg-panel)",
                        borderColor: "var(--accent-primary)",
                      }}
                    >
                      <div className="grid grid-cols-2 gap-1.5">
                        <input
                          type="text"
                          value={editName}
                          onChange={(e) => setEditName(e.target.value)}
                          placeholder={tr("名称（如：baitong 前端）", "Name (e.g. Web Dev)")}
                          className="rw-input text-caption py-1"
                        />
                        <input
                          type="text"
                          value={editCwd}
                          onChange={(e) => setEditCwd(e.target.value)}
                          placeholder={tr("子目录 cwd（可选）", "Subdirectory cwd (optional)")}
                          className="rw-input text-caption font-mono-code py-1"
                        />
                      </div>
                      <input
                        type="text"
                        value={editCommand}
                        onChange={(e) => setEditCommand(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !isImeComposing(e)) {
                            e.preventDefault();
                            saveEdit();
                          } else if (e.key === "Escape") {
                            setEditingId(null);
                          }
                        }}
                        placeholder={tr("启动命令", "Launch command")}
                        className="rw-input w-full text-caption font-mono-code py-1"
                      />
                      <div className="flex items-center justify-between gap-1.5">
                        <select
                          value={editProfileId}
                          onChange={(e) => setEditProfileId(e.target.value)}
                          className="rw-input text-caption py-1 max-w-[180px]"
                          aria-label={tr("Shell 环境", "Shell profile")}
                        >
                          <option value="">{tr("默认 Shell", "Default Shell")}</option>
                          {profiles.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.label}
                            </option>
                          ))}
                        </select>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => setEditingId(null)}
                            className="rw-btn rw-btn-ghost text-caption py-0.5 px-2"
                          >
                            {tr("取消", "Cancel")}
                          </button>
                          <button
                            type="button"
                            onClick={saveEdit}
                            className="rw-btn rw-btn-primary text-caption py-0.5 px-2.5"
                          >
                            {tr("保存", "Save")}
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                }

                return (
                  <div
                    key={item.id}
                    onClick={() => selectScript(item.id)}
                    className="rounded-[var(--radius-sm)] border p-2 space-y-1 cursor-pointer transition-colors hover:bg-[var(--bg-hover)]"
                    style={{
                      backgroundColor: isSelected ? "var(--bg-selected)" : "var(--bg-panel)",
                      borderColor: isRunning
                        ? "var(--status-ok)"
                        : isSelected
                          ? "var(--border-strong)"
                          : "var(--border-subtle)",
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          className={`w-2 h-2 rounded-full shrink-0 ${isRunning ? "rw-pulse" : ""}`}
                          style={{
                            backgroundColor: isRunning
                              ? "var(--status-ok)"
                              : hasExitedTab
                                ? "var(--status-warn)"
                                : "var(--border-strong)",
                          }}
                          title={
                            isRunning
                              ? tr("运行中", "Running")
                              : hasExitedTab
                                ? tr(`已退出（code ${state?.exitCode ?? "?"}）`, `Exited (code ${state?.exitCode ?? "?"})`)
                                : tr("未启动", "Idle")
                          }
                        />
                        <span className="text-footnote font-medium text-[var(--text-primary)] truncate">
                          {label}
                        </span>
                      </div>

                      <div
                        className="flex items-center gap-1 shrink-0"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {(isRunning || hasExitedTab) && (
                          <button
                            type="button"
                            onClick={() => {
                              focusLaunchScript(item.id);
                              onOpenChange(false);
                            }}
                            className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-caption"
                            title={tr("聚焦该服务的终端输出标签", "Focus terminal tab for this service")}
                          >
                            <Terminal className="w-3 h-3 text-[var(--accent-primary)]" />
                            <span>{tr("终端", "Terminal")}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => handleRunOne(item, { close: true, focus: true })}
                          className={
                            isRunning
                              ? "rw-btn py-0.5 px-1.5 text-caption"
                              : "rw-btn rw-btn-primary py-0.5 px-2 text-caption"
                          }
                          title={isRunning ? tr("重启服务", "Restart service") : tr("在底部终端运行", "Run in bottom terminal")}
                        >
                          {isRunning ? (
                            <RefreshCw className="w-2.5 h-2.5" />
                          ) : (
                            <Play className="w-2.5 h-2.5 fill-current" />
                          )}
                          <span>{isRunning ? tr("重启", "Restart") : tr("运行", "Run")}</span>
                        </button>
                        {isRunning && (
                          <button
                            type="button"
                            onClick={() => stopLaunchScript(item.id)}
                            className="rw-btn rw-btn-danger py-0.5 px-1.5 text-caption"
                            title={tr("停止服务 (Ctrl+C)", "Stop service (Ctrl+C)")}
                          >
                            <Square className="w-2.5 h-2.5 fill-current" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => beginEdit(item)}
                          className="p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                          title={tr("编辑配置", "Edit config")}
                        >
                          <Pencil className="w-3 h-3" />
                        </button>
                        {confirmDeleteId === item.id ? (
                          <button
                            type="button"
                            onClick={() => {
                              persist(scripts.filter((s) => s.id !== item.id));
                              setConfirmDeleteId(null);
                            }}
                            className="rw-btn rw-btn-danger py-0.5 px-1.5 text-caption"
                          >
                            {tr("删", "Del")}
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(item.id)}
                            className="p-1 text-[var(--text-muted)] hover:text-[var(--status-err)] cursor-pointer"
                            title={tr("删除配置", "Delete config")}
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                      {item.cwd && (
                        <span
                          className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded-[var(--radius-xs)] text-micro font-mono-code shrink-0 border"
                          style={{
                            backgroundColor: "var(--bg-inset)",
                            borderColor: "var(--border-subtle)",
                            color: "var(--text-secondary)",
                          }}
                          title={tr(`工作目录：${item.cwd}`, `Working directory: ${item.cwd}`)}
                        >
                          <Folder className="w-2.5 h-2.5 text-[var(--accent-primary)]" />
                          {item.cwd}
                        </span>
                      )}
                      {shLabel && (
                        <span
                          className="px-1.5 rounded-[var(--radius-xs)] text-micro shrink-0 border"
                          style={{
                            backgroundColor: "var(--bg-inset)",
                            borderColor: "var(--border-subtle)",
                            color: "var(--text-muted)",
                          }}
                        >
                          {shLabel}
                        </span>
                      )}
                      <span className="text-caption font-mono-code text-[var(--text-muted)] truncate flex-1 min-w-[120px]">
                        {item.command}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* AI / Manifest Smart Scanner */}
          <div
            className="rounded-[var(--radius-sm)] border p-2 space-y-2"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={aiHint}
                onChange={(e) => setAiHint(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !isImeComposing(e)) {
                    e.preventDefault();
                    void handleAiSuggest();
                  }
                }}
                placeholder={tr("补充需求（留空自动扫描前后端配置）", "Optional hint (leave blank to auto-scan project)")}
                className="rw-input flex-1 text-caption py-1"
              />
              <button
                type="button"
                disabled={suggesting}
                onClick={() => void handleAiSuggest()}
                className="rw-btn py-1 px-2.5 text-caption shrink-0"
                title={
                  bestProvider
                    ? tr(`使用 ${bestProvider.name} 智能识别`, `Detect using ${bestProvider.name}`)
                    : tr(
                        "基于本地配置文件解析（配置 AI 模型后可智能推荐）",
                        "Parsed from local config files (configure an AI model for smart suggestions)"
                      )
                }
              >
                {suggesting ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Sparkles className="w-3 h-3 text-[var(--accent-primary)]" />
                )}
                <span>{suggesting ? tr("识别中", "Scanning") : tr("智能识别", "Auto-Detect")}</span>
              </button>
            </div>

            {suggestMeta?.note && (
              <div className="text-caption text-[var(--text-muted)] leading-relaxed">
                {suggestMeta.note}
              </div>
            )}

            {suggestions.length > 0 && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-caption text-[var(--text-muted)]">
                  <span>
                    {suggestMeta?.source === "ai"
                      ? tr(
                          `AI 推荐${suggestMeta.model ? ` · ${suggestMeta.model}` : ""}`,
                          `AI Suggestions${suggestMeta.model ? ` · ${suggestMeta.model}` : ""}`
                        )
                      : tr("配置文件扫描结果", "Detected from Project Configs")}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setSuggestions([]);
                      setSuggestMeta(null);
                    }}
                    className="hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    {tr("收起", "Collapse")}
                  </button>
                </div>

                <div className="space-y-1 max-h-[165px] overflow-y-auto rw-scroll pr-0.5">
                  {suggestions.map((s, idx) => {
                    const checked = selectedIdx.has(idx);
                    return (
                      <button
                        key={`${s.cwd ?? ""}.${s.command}-${idx}`}
                        type="button"
                        onClick={() => toggleSuggestion(idx)}
                        className="w-full rounded-[var(--radius-xs)] border p-2 text-left flex items-start gap-2 cursor-pointer transition-colors hover:bg-[var(--bg-hover)]"
                        style={{
                          backgroundColor: checked ? "var(--bg-selected)" : "var(--bg-elevated)",
                          borderColor: checked ? "var(--accent-primary)" : "var(--border-subtle)",
                        }}
                      >
                        <span
                          className="w-3.5 h-3.5 rounded-[var(--radius-xs)] border mt-0.5 flex items-center justify-center shrink-0"
                          style={{
                            borderColor: checked ? "var(--accent-primary)" : "var(--border-default)",
                            backgroundColor: checked ? "var(--accent-primary)" : "transparent",
                            color: "var(--accent-fg)",
                          }}
                        >
                          {checked && <Check className="w-2.5 h-2.5" />}
                        </span>
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="text-footnote font-medium text-[var(--text-primary)] truncate">
                              {s.name}
                            </span>
                            {s.cwd && (
                              <span
                                className="px-1 rounded-[var(--radius-xs)] text-micro font-mono-code shrink-0 border"
                                style={{
                                  backgroundColor: "var(--bg-inset)",
                                  borderColor: "var(--border-subtle)",
                                  color: "var(--text-secondary)",
                                }}
                              >
                                {s.cwd}
                              </span>
                            )}
                          </div>
                          <div className="text-caption font-mono-code text-[var(--accent-primary)] truncate">
                            {s.command}
                          </div>
                          {s.description && (
                            <div className="text-caption text-[var(--text-muted)] truncate">
                              {s.description}
                            </div>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>

                <button
                  type="button"
                  disabled={selectedIdx.size === 0}
                  onClick={handleAddSelected}
                  className="rw-btn rw-btn-primary w-full py-1 text-footnote"
                >
                  <Plus className="w-3 h-3" />
                  <span>{tr(`一键添加所选 (${selectedIdx.size})`, `Add Selected (${selectedIdx.size})`)}</span>
                </button>
              </div>
            )}
          </div>

          {/* Manual Add Form (collapsible to keep popover clean) */}
          <div className="pt-2 border-t" style={{ borderColor: "var(--border-subtle)" }}>
            {!addExpanded ? (
              <button
                type="button"
                onClick={() => setAddExpanded(true)}
                className="rw-btn rw-btn-ghost w-full justify-center py-1 text-footnote"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{tr("新建启动配置", "New Run Configuration")}</span>
              </button>
            ) : (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  handleAdd(false);
                }}
                className="space-y-1.5"
              >
                <div className="flex items-center justify-between">
                  <span className="text-caption font-medium text-[var(--text-secondary)]">
                    {tr("新建启动配置", "New Run Configuration")}
                  </span>
                  <button
                    type="button"
                    onClick={() => setAddExpanded(false)}
                    className="p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                    aria-label={tr("收起新建表单", "Close new config form")}
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <input
                    type="text"
                    value={draftName}
                    onChange={(e) => setDraftName(e.target.value)}
                    placeholder={tr("名称（如：前端 Dev）", "Name (e.g. Web Dev)")}
                    className="rw-input text-caption py-1"
                  />
                  <input
                    type="text"
                    value={draftCwd}
                    onChange={(e) => setDraftCwd(e.target.value)}
                    placeholder={tr("子目录 cwd（如：baitong）", "Subdirectory cwd (e.g. web)")}
                    className="rw-input text-caption font-mono-code py-1"
                  />
                </div>
                <input
                  type="text"
                  required
                  value={draftCommand}
                  onChange={(e) => setDraftCommand(e.target.value)}
                  placeholder={tr(
                    "启动命令（如：pnpm dev 或 mvn -pl ruoyi-admin spring-boot:run）",
                    "Command (e.g. pnpm dev or cargo run)"
                  )}
                  className="rw-input w-full text-caption font-mono-code py-1"
                />
                <div className="flex items-center justify-between gap-1.5">
                  <select
                    value={draftProfileId}
                    onChange={(e) => setDraftProfileId(e.target.value)}
                    className="rw-input text-caption py-1 max-w-[170px]"
                    aria-label={tr("Shell 环境", "Shell profile")}
                  >
                    <option value="">{tr("默认 Shell", "Default Shell")}</option>
                    {profiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                  <div className="flex items-center gap-1">
                    <button type="submit" className="rw-btn py-1 px-2.5 text-caption">
                      {tr("添加", "Add")}
                    </button>
                    <button
                      type="button"
                      disabled={!draftCommand.trim()}
                      onClick={() => handleAdd(true)}
                      className="rw-btn rw-btn-primary py-1 px-2.5 text-caption"
                    >
                      <Play className="w-2.5 h-2.5 fill-current" />
                      <span>{tr("添加并运行", "Add & Run")}</span>
                    </button>
                  </div>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
