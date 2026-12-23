import { useMemo, useRef, useState } from "react";
import {
  Check,
  Copy,
  Eraser,
  Play,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Sparkles,
  Terminal,
} from "lucide-react";
import type { HostProfileDto, LogStreamLine, SshExecResult } from "@/types/riffwave";
import { WebPreviewNoticeCard } from "./OpsEmptyStates";

const QUICK_SSH_CHIPS = [
  { label: "uptime", cmd: "uptime" },
  { label: "df -h", cmd: "df -h" },
  { label: "free -h", cmd: "free -h" },
  { label: "docker ps", cmd: "docker ps --format 'table {{.Names}}\\t{{.Status}}\\t{{.Ports}}'" },
  { label: "uname -a", cmd: "uname -a" },
] as const;

type LogLevelFilter = "all" | "warn" | "error";

export interface LiveLogStreamPanelProps {
  host: HostProfileDto;
  isTauri: boolean;
  logs: LogStreamLine[];
  loadingLogs: boolean;
  logService: string;
  onChangeLogService: (svc: string) => void;
  availableServices: string[];
  selectedLogIds: string[];
  onToggleLogId: (id: string) => void;
  onSetSelectedLogIds: (ids: string[]) => void;
  onRefreshLogs: () => void;
  onSendSelectedToAi: (filteredLogs: LogStreamLine[]) => Promise<void>;
  onGoToDeploy?: () => void;
}

export function LiveLogStreamPanel({
  host,
  isTauri,
  logs,
  loadingLogs,
  logService,
  onChangeLogService,
  availableServices,
  selectedLogIds,
  onToggleLogId,
  onSetSelectedLogIds,
  onRefreshLogs,
  onSendSelectedToAi,
  onGoToDeploy,
}: LiveLogStreamPanelProps) {
  const [levelFilter, setLevelFilter] = useState<LogLevelFilter>("all");
  const [sendingAi, setSendingAi] = useState(false);

  const counts = useMemo(() => {
    let warn = 0;
    let error = 0;
    for (const l of logs) {
      if (l.level === "warn") warn++;
      else if (l.level === "error") error++;
    }
    return { total: logs.length, warn, error };
  }, [logs]);

  const filteredLogs = useMemo(() => {
    if (levelFilter === "all") return logs;
    return logs.filter((l) => l.level === levelFilter);
  }, [logs, levelFilter]);

  const selectedInViewCount = useMemo(
    () => filteredLogs.filter((l) => selectedLogIds.includes(l.id)).length,
    [filteredLogs, selectedLogIds]
  );

  const handleSelectAllErrors = () => {
    const errIds = logs.filter((l) => l.level === "error").map((l) => l.id);
    onSetSelectedLogIds(errIds);
  };

  const handleAiHandoff = async () => {
    setSendingAi(true);
    try {
      await onSendSelectedToAi(filteredLogs);
    } finally {
      setSendingAi(false);
    }
  };

  const hasSendableLogs = selectedLogIds.length > 0 || counts.error > 0 || filteredLogs.length > 0;

  return (
    <div className="flex flex-col min-h-0 min-w-0 h-full" style={{ backgroundColor: "var(--bg-canvas)" }}>
      {/* Header */}
      <div
        className="px-3 py-2 border-b flex items-center justify-between gap-2 flex-wrap shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <ScrollText className="w-3.5 h-3.5 text-[var(--accent-cyan)] shrink-0" />
          <span className="text-footnote font-semibold text-[var(--text-primary)] whitespace-nowrap">
            实时日志流
          </span>
          <select
            value={logService}
            onChange={(e) => onChangeLogService(e.target.value)}
            className="rw-input py-0.5 px-2 text-footnote font-mono-code max-w-[160px]"
            aria-label="筛选服务"
          >
            <option value="all">全部服务</option>
            {availableServices.map((svc) => (
              <option key={svc} value={svc}>
                {svc}
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {/* Level Filter Segmented Pills */}
          <div
            className="inline-flex items-center p-0.5 rounded-[var(--radius-sm)] border"
            style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
            role="group"
            aria-label="日志级别过滤"
          >
            {(
              [
                { id: "all", label: "全部", count: counts.total },
                { id: "warn", label: "警告", count: counts.warn },
                { id: "error", label: "报错", count: counts.error },
              ] as const
            ).map((lvl) => {
              const active = levelFilter === lvl.id;
              return (
                <button
                  key={lvl.id}
                  type="button"
                  onClick={() => setLevelFilter(lvl.id)}
                  className="px-2 py-0.5 rounded-[var(--radius-xs)] text-caption font-medium cursor-pointer transition-colors inline-flex items-center gap-1"
                  style={
                    active
                      ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)" }
                      : { color: "var(--text-muted)" }
                  }
                >
                  <span>{lvl.label}</span>
                  {lvl.id !== "all" && lvl.count > 0 && (
                    <span
                      className="font-mono-code tabular-nums text-micro"
                      style={{
                        color: lvl.id === "error" ? "var(--status-err)" : "var(--status-warn)",
                      }}
                    >
                      {lvl.count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            disabled={loadingLogs}
            onClick={onRefreshLogs}
            className="rw-btn rw-btn-ghost p-1.5"
            title="刷新日志流"
            aria-label="刷新日志流"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingLogs ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {/* Selection & AI Fix Handoff Action Bar */}
      <div
        className="px-3 py-2 border-b flex items-center justify-between gap-2 flex-wrap shrink-0"
        style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2 text-caption text-[var(--text-muted)]">
          {selectedLogIds.length > 0 ? (
            <>
              <span className="font-mono-code tabular-nums text-[var(--text-primary)] font-medium">
                已选 {selectedLogIds.length} 行
              </span>
              <button
                type="button"
                onClick={() => onSetSelectedLogIds([])}
                className="text-caption text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer underline-offset-2 hover:underline"
              >
                取消选择
              </button>
            </>
          ) : (
            <span>勾选异常日志行或鼠标划选片段，一键移交诊断</span>
          )}
          {counts.error > 0 && selectedInViewCount < counts.error && (
            <button
              type="button"
              onClick={handleSelectAllErrors}
              className="px-1.5 py-0.5 rounded text-caption font-medium cursor-pointer transition-colors"
              style={{ backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }}
            >
              全选报错 ({counts.error})
            </button>
          )}
        </div>

        <button
          type="button"
          disabled={sendingAi || !hasSendableLogs}
          onClick={() => void handleAiHandoff()}
          className={`rw-btn py-1 px-2.5 text-footnote shrink-0 ${
            selectedLogIds.length > 0 || counts.error > 0 ? "rw-btn-primary" : ""
          }`}
        >
          <Sparkles className="w-3.5 h-3.5" />
          <span>
            {sendingAi
              ? "正在打包上下文..."
              : selectedLogIds.length > 0
                ? `选定报错回传 AI 修复 (${selectedLogIds.length})`
                : "选定报错回传 AI 修复"}
          </span>
        </button>
      </div>

      {/* Scrollable Log Feed */}
      <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-2.5 space-y-1 font-mono-code text-footnote selectable">
        {filteredLogs.length === 0 ? (
          !isTauri && logs.length === 0 ? (
            <div className="p-2">
              <WebPreviewNoticeCard
                compact
                featureTitle="实时服务器日志流"
                featureDescription={`在 Tauri 桌面端启动后，将通过纯 Rust russh 通道实时拉取 ${host.name} 的系统与容器日志，支持勾选红字报错直接移交 AI Studio 诊断修复。`}
                hostLabel={`${host.username}@${host.host}:${host.port}`}
                onGoToDeploy={onGoToDeploy}
              />
            </div>
          ) : (
            <div className="py-12 text-center space-y-2">
              <ScrollText className="w-5 h-5 mx-auto text-[var(--text-muted)]" />
              <div className="text-footnote text-[var(--text-muted)] font-sans">
                {logs.length === 0
                  ? "暂未采集到远程服务日志"
                  : "当前筛选条件下没有匹配的日志行"}
              </div>
              {levelFilter !== "all" && (
                <button
                  type="button"
                  onClick={() => setLevelFilter("all")}
                  className="rw-btn text-footnote py-1 font-sans"
                >
                  显示全部级别日志
                </button>
              )}
            </div>
          )
        ) : (
          filteredLogs.map((line) => {
            const selected = selectedLogIds.includes(line.id);
            const isErr = line.level === "error";
            const isWarn = line.level === "warn";

            return (
              <div
                key={line.id}
                onClick={() => {
                  const sel = window.getSelection()?.toString().trim();
                  if (sel) return;
                  onToggleLogId(line.id);
                }}
                className="rounded-[var(--radius-sm)] px-2.5 py-1.5 border flex items-start gap-2 cursor-pointer transition-colors"
                style={{
                  backgroundColor: selected
                    ? "var(--status-err-soft)"
                    : isErr
                      ? "var(--bg-elevated)"
                      : isWarn
                        ? "var(--status-warn-soft)"
                        : "transparent",
                  borderColor: selected
                    ? "var(--status-err)"
                    : isErr
                      ? "var(--border-default)"
                      : "transparent",
                }}
              >
                <input
                  type="checkbox"
                  checked={selected}
                  onChange={() => onToggleLogId(line.id)}
                  onClick={(e) => e.stopPropagation()}
                  className="mt-1 shrink-0 cursor-pointer"
                  aria-label={`选择日志行 ${line.id}`}
                />
                <div className="min-w-0 flex-1 leading-relaxed break-words">
                  <span className="text-[var(--text-muted)] tabular-nums mr-2">
                    {line.timestamp}
                  </span>
                  <span
                    className="px-1.5 py-0.5 rounded text-micro mr-2"
                    style={{
                      backgroundColor: isErr
                        ? "var(--status-err-soft)"
                        : isWarn
                          ? "var(--status-warn-soft)"
                          : "var(--bg-inset)",
                      color: isErr
                        ? "var(--status-err)"
                        : isWarn
                          ? "var(--status-warn)"
                          : "var(--text-muted)",
                    }}
                  >
                    {line.level.toUpperCase()}
                  </span>
                  <span className="text-[var(--accent-cyan)] mr-2">{line.service}</span>
                  <span
                    style={{
                      color: isErr
                        ? "var(--status-err)"
                        : isWarn
                          ? "var(--status-warn)"
                          : "var(--text-secondary)",
                    }}
                  >
                    {line.text}
                  </span>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

interface TerminalLogsViewProps {
  host: HostProfileDto;
  isTauri: boolean;
  sshHistory: SshExecResult[];
  runningCmd: boolean;
  onRunSsh: (command: string) => Promise<void>;
  onClearSshHistory: () => void;
  logs: LogStreamLine[];
  loadingLogs: boolean;
  logService: string;
  onChangeLogService: (svc: string) => void;
  availableServices: string[];
  selectedLogIds: string[];
  onToggleLogId: (id: string) => void;
  onSetSelectedLogIds: (ids: string[]) => void;
  onRefreshLogs: () => void;
  onSendSelectedToAi: (filteredLogs: LogStreamLine[]) => Promise<void>;
  onGoToDeploy: () => void;
}

export function TerminalLogsView({
  host,
  isTauri,
  sshHistory,
  runningCmd,
  onRunSsh,
  onClearSshHistory,
  logs,
  loadingLogs,
  logService,
  onChangeLogService,
  availableServices,
  selectedLogIds,
  onToggleLogId,
  onSetSelectedLogIds,
  onRefreshLogs,
  onSendSelectedToAi,
  onGoToDeploy,
}: TerminalLogsViewProps) {
  const [cmdInput, setCmdInput] = useState("");
  const [cmdLog, setCmdLog] = useState<string[]>([]);
  const [historyCursor, setHistoryCursor] = useState<number>(-1);
  const draftRef = useRef("");
  const inputRef = useRef<HTMLInputElement>(null);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);

  const executeCommand = async (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || runningCmd) return;
    setCmdLog((prev) => (prev[prev.length - 1] === trimmed ? prev : [...prev.slice(-49), trimmed]));
    setHistoryCursor(-1);
    draftRef.current = "";
    setCmdInput("");
    await onRunSsh(trimmed);
    inputRef.current?.focus();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowUp") {
      if (cmdLog.length === 0) return;
      e.preventDefault();
      if (historyCursor === -1) {
        draftRef.current = cmdInput;
        const nextIdx = cmdLog.length - 1;
        setHistoryCursor(nextIdx);
        setCmdInput(cmdLog[nextIdx]);
      } else if (historyCursor > 0) {
        const nextIdx = historyCursor - 1;
        setHistoryCursor(nextIdx);
        setCmdInput(cmdLog[nextIdx]);
      }
    } else if (e.key === "ArrowDown") {
      if (historyCursor === -1) return;
      e.preventDefault();
      if (historyCursor < cmdLog.length - 1) {
        const nextIdx = historyCursor + 1;
        setHistoryCursor(nextIdx);
        setCmdInput(cmdLog[nextIdx]);
      } else {
        setHistoryCursor(-1);
        setCmdInput(draftRef.current);
      }
    }
  };

  const handleCopyBlock = async (idx: number, item: SshExecResult) => {
    const content = [item.stdout, item.stderr].filter(Boolean).join("\n") || item.command;
    try {
      await navigator.clipboard.writeText(content);
      setCopiedIdx(idx);
      window.setTimeout(() => setCopiedIdx(null), 1500);
    } catch {
      // ignore
    }
  };

  return (
    <div className="flex-1 grid grid-cols-1 lg:grid-cols-2 min-h-0 overflow-hidden">
      {/* LEFT / TOP: Interactive SSH Command Runner */}
      <div
        className="flex flex-col min-h-0 min-w-0 border-b lg:border-b-0 lg:border-r"
        style={{ backgroundColor: "var(--bg-canvas)", borderColor: "var(--border-subtle)" }}
      >
        <div
          className="px-3 py-2 border-b flex items-center justify-between gap-2 shrink-0"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <Terminal className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
            <span className="text-footnote font-semibold text-[var(--text-primary)] whitespace-nowrap">
              SSH 命令执行器
            </span>
            <span className="font-mono-code tabular-nums text-caption text-[var(--text-muted)] truncate">
              {host.username}@{host.host}:{host.port}
            </span>
          </div>

          {sshHistory.length > 0 && (
            <button
              type="button"
              onClick={onClearSshHistory}
              className="rw-btn rw-btn-ghost py-1 px-2 text-caption shrink-0"
              title="清空输出历史"
            >
              <Eraser className="w-3 h-3" />
              清屏
            </button>
          )}
        </div>

        {/* Quick Diagnostic Chips */}
        <div
          className="px-3 py-1.5 border-b flex items-center gap-1.5 overflow-x-auto shrink-0"
          style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
        >
          <span className="text-caption text-[var(--text-muted)] shrink-0">快捷诊断：</span>
          {QUICK_SSH_CHIPS.map((chip) => (
            <button
              key={chip.label}
              type="button"
              disabled={runningCmd}
              onClick={() => void executeCommand(chip.cmd)}
              className="px-2 py-0.5 rounded-[var(--radius-sm)] border text-caption font-mono-code text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-colors shrink-0 disabled:opacity-50"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
              }}
              title={`执行 ${chip.cmd}`}
            >
              {chip.label}
            </button>
          ))}
        </div>

        {/* Command Output Stream */}
        <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-3 space-y-2.5 font-mono-code text-footnote selectable">
          {sshHistory.length === 0 ? (
            !isTauri ? (
              <WebPreviewNoticeCard
                compact
                featureTitle="纯 Rust russh 交互命令通道"
                featureDescription="在 Tauri 桌面端中可直接执行任意 Linux / Docker 诊断命令，支持上下键回溯历史与退出码、耗时遥测。"
                hostLabel={`${host.username}@${host.host}:${host.port}`}
                onGoToDeploy={onGoToDeploy}
              />
            ) : (
              <div className="py-12 text-center space-y-1.5 font-sans">
                <Terminal className="w-5 h-5 mx-auto text-[var(--text-muted)]" />
                <div className="text-body-sm text-[var(--text-muted)]">
                  点击上方快捷诊断命令，或在底部输入任意 Shell 命令执行
                </div>
                <div className="text-caption text-[var(--text-muted)]">
                  支持方向键 ↑ / ↓ 切换命令历史 · 纯 Rust russh 通道直连
                </div>
              </div>
            )
          ) : (
            sshHistory.map((item, idx) => {
              const ok = item.exitCode === 0;
              return (
                <div
                  key={`${item.timestamp}-${idx}`}
                  className="rounded-[var(--radius-md)] border overflow-hidden"
                  style={{
                    backgroundColor: "var(--code-bg)",
                    borderColor: ok ? "var(--code-border)" : "var(--status-err)",
                  }}
                >
                  <div
                    className="px-3 py-1.5 border-b flex items-center justify-between gap-2 text-caption"
                    style={{
                      backgroundColor: "var(--code-header-bg)",
                      borderColor: "var(--code-border)",
                      color: "var(--code-text)",
                    }}
                  >
                    <span className="truncate font-medium" style={{ color: "var(--syn-fn)" }}>
                      $ {item.command}
                    </span>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <span
                        className="rw-badge font-mono-code tabular-nums text-micro border"
                        style={
                          ok
                            ? {
                                backgroundColor: "var(--code-bg)",
                                borderColor: "var(--code-border)",
                                color: "var(--syn-str)",
                              }
                            : {
                                backgroundColor: "var(--code-bg)",
                                borderColor: "var(--code-border)",
                                color: "var(--syn-num)",
                              }
                        }
                      >
                        exit {item.exitCode}
                      </span>
                      <span
                        className="rw-badge font-mono-code tabular-nums text-micro border"
                        style={{
                          backgroundColor: "var(--code-bg)",
                          borderColor: "var(--code-border)",
                          color: "var(--code-text)",
                          opacity: 0.82,
                        }}
                      >
                        {item.durationMs} ms
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleCopyBlock(idx, item)}
                        className="p-1 rounded cursor-pointer transition-opacity opacity-70 hover:opacity-100"
                        style={{ color: "var(--code-text)" }}
                        title="复制输出"
                        aria-label="复制输出"
                      >
                        {copiedIdx === idx ? (
                          <Check className="w-3 h-3" style={{ color: "var(--syn-str)" }} />
                        ) : (
                          <Copy className="w-3 h-3" />
                        )}
                      </button>
                      <button
                        type="button"
                        disabled={runningCmd}
                        onClick={() => void executeCommand(item.command)}
                        className="p-1 rounded cursor-pointer transition-opacity opacity-70 hover:opacity-100 disabled:opacity-35"
                        style={{ color: "var(--code-text)" }}
                        title="重新执行此命令"
                        aria-label="重新执行此命令"
                      >
                        <RotateCcw className="w-3 h-3" />
                      </button>
                    </div>
                  </div>

                  <div className="p-3 space-y-2">
                    {item.stdout && (
                      <pre
                        className="whitespace-pre-wrap break-words leading-relaxed m-0"
                        style={{ color: "var(--code-text)" }}
                      >
                        {item.stdout}
                      </pre>
                    )}
                    {item.stderr && (
                      <pre
                        className="whitespace-pre-wrap break-words leading-relaxed m-0"
                        style={{ color: "var(--syn-num)" }}
                      >
                        {item.stderr}
                      </pre>
                    )}
                    {!item.stdout && !item.stderr && (
                      <span className="text-caption" style={{ color: "var(--syn-comment)" }}>
                        （命令无标准输出）
                      </span>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Command Input Form */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void executeCommand(cmdInput);
          }}
          className="p-2.5 border-t flex items-center gap-2 shrink-0"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <span className="font-mono-code font-semibold text-[var(--accent-primary)] pl-1">$</span>
          <input
            ref={inputRef}
            type="text"
            value={cmdInput}
            onChange={(e) => {
              setCmdInput(e.target.value);
              if (historyCursor !== -1) setHistoryCursor(-1);
            }}
            onKeyDown={handleKeyDown}
            placeholder="输入远程 Linux / Docker 命令（↑ ↓ 切换历史）..."
            className="rw-input flex-1 font-mono-code text-footnote"
          />
          <button
            type="submit"
            disabled={runningCmd || !cmdInput.trim()}
            className="rw-btn rw-btn-primary py-1.5 px-3"
          >
            <Play className="w-3 h-3 fill-current" />
            {runningCmd ? "执行中" : "执行"}
          </button>
        </form>
      </div>

      {/* RIGHT / BOTTOM: Live Log Stream */}
      <LiveLogStreamPanel
        host={host}
        isTauri={isTauri}
        logs={logs}
        loadingLogs={loadingLogs}
        logService={logService}
        onChangeLogService={onChangeLogService}
        availableServices={availableServices}
        selectedLogIds={selectedLogIds}
        onToggleLogId={onToggleLogId}
        onSetSelectedLogIds={onSetSelectedLogIds}
        onRefreshLogs={onRefreshLogs}
        onSendSelectedToAi={onSendSelectedToAi}
        onGoToDeploy={onGoToDeploy}
      />
    </div>
  );
}
