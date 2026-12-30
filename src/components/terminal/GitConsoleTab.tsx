import { useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Play,
  Search,
  Sparkles,
  Terminal,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { SegmentedControl } from "@/components/ui";
import { useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/keyboard";
import { riffwaveApi } from "@/lib/riffwave-api";
import type { GitCommandLogEntry } from "@/types/riffwave";

type LogFilterMode = "actions" | "remote" | "alerts" | "all";

export function GitConsoleTab() {
  const {
    workspacePath,
    gitStatus,
    isTauri,
    notify,
    handoffToAi,
    runInTerminal,
    clearGitLogAlerts,
  } = useWorkbench();
  const { tr } = useI18n();

  const [entries, setEntries] = useState<GitCommandLogEntry[]>([]);
  const [filterMode, setFilterMode] = useState<LogFilterMode>("actions");
  const [search, setSearch] = useState("");
  const [quickCmd, setQuickCmd] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [stickBottom, setStickBottom] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    clearGitLogAlerts();
  }, [clearGitLogAlerts]);

  // Initial load + live Tauri event stream
  useEffect(() => {
    let mounted = true;
    void riffwaveApi
      .gitListCommandLogs()
      .then((list) => {
        if (mounted) setEntries(list);
      })
      .catch(() => {});

    if (!isTauri) return;
    let unlisten: (() => void) | null = null;
    void listen<GitCommandLogEntry>("riffwave:git-log", (ev) => {
      if (!mounted) return;
      setEntries((prev) => {
        const next = [...prev, ev.payload];
        return next.length > 300 ? next.slice(-300) : next;
      });
    }).then((fn) => {
      if (mounted) unlisten = fn;
      else fn();
    });

    return () => {
      mounted = false;
      unlisten?.();
    };
  }, [isTauri]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return entries.filter((e) => {
      const hasStderr = e.stderr.trim().length > 0;
      const isAlert = e.exitCode !== 0 || hasStderr;
      if (filterMode === "actions" && e.isReadonly && !isAlert) return false;
      if (filterMode === "remote" && e.category !== "remote") return false;
      if (filterMode === "alerts" && !isAlert) return false;
      if (!q) return true;
      return (
        e.command.toLowerCase().includes(q) ||
        e.stdout.toLowerCase().includes(q) ||
        e.stderr.toLowerCase().includes(q) ||
        e.cwd.toLowerCase().includes(q)
      );
    });
  }, [entries, filterMode, search]);

  useEffect(() => {
    if (!stickBottom || !scrollRef.current) return;
    scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [filtered.length, stickBottom]);

  const handleClear = async () => {
    await riffwaveApi.gitClearCommandLogs().catch(() => {});
    setEntries([]);
    clearGitLogAlerts();
    notify("info", tr("已清空 Git 控制台日志", "Git console logs cleared"));
  };

  const handleCopyEntry = (entry: GitCommandLogEntry) => {
    const text = [
      `[${entry.timestamp}] (${entry.exitCode}, ${entry.durationMs}ms) ${entry.command}`,
      `cwd: ${entry.cwd}`,
      entry.stdout.trim() ? `--- stdout ---\n${entry.stdout.trim()}` : "",
      entry.stderr.trim() ? `--- stderr ---\n${entry.stderr.trim()}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    void navigator.clipboard.writeText(text).catch(() => {});
    setCopiedId(entry.id);
    window.setTimeout(() => setCopiedId((cur) => (cur === entry.id ? null : cur)), 1400);
  };

  const handleAskAi = (entry: GitCommandLogEntry) => {
    const excerpt = [
      `${tr("命令：", "Command: ")}${entry.command}`,
      `${tr("工作目录：", "Working dir: ")}${entry.cwd}`,
      tr(`退出码：${entry.exitCode} · 耗时：${entry.durationMs}ms`, `Exit code: ${entry.exitCode} · Duration: ${entry.durationMs}ms`),
      entry.stdout.trim() ? `\nSTDOUT:\n${entry.stdout.trim()}` : "",
      entry.stderr.trim() ? `\nSTDERR:\n${entry.stderr.trim()}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    handoffToAi({
      id: `diag-gitlog-${Date.now()}`,
      source: "code_snippet",
      severity: entry.exitCode !== 0 ? "error" : "warning",
      title: tr(`Git 命令排查：${entry.command.slice(0, 48)}`, `Git command diagnostics: ${entry.command.slice(0, 48)}`),
      summary: `exit ${entry.exitCode} · ${entry.durationMs}ms`,
      createdAt: entry.timestamp,
      metadata: {
        branch: gitStatus?.branch ?? "",
        category: entry.category,
      },
      rawExcerpt: excerpt.slice(0, 8000),
      suggestedPromptZh: tr(
        `请分析这条 Git 命令的输出或警告（例如凭证管理器、合并冲突、拉取失败等），并给出最直接的修复命令和原因说明。`,
        `Please analyze this Git command output or warning (e.g., credential helper, merge conflict, pull failure), explain the cause, and suggest the most direct fix command.`
      ),
    });
  };

  const handleRunQuickGit = () => {
    const raw = quickCmd.trim();
    if (!raw) return;
    const full = raw.startsWith("git ") ? raw : `git ${raw}`;
    const cwd = gitStatus?.repoRoot || workspacePath || undefined;
    runInTerminal(full, { cwd });
    setQuickCmd("");
  };

  const alertCount = useMemo(
    () =>
      entries.filter((e) => e.exitCode !== 0 || (!e.isReadonly && e.stderr.trim().length > 0))
        .length,
    [entries]
  );

  return (
    <div className="flex-1 flex flex-col min-h-0 min-w-0 overflow-hidden">
      {/* Filter Toolbar */}
      <div
        className="px-3 py-1.5 border-b flex items-center justify-between gap-2 shrink-0 flex-wrap"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2 flex-wrap">
          <SegmentedControl<LogFilterMode>
            ariaLabel={tr("Git 日志筛选", "Filter Git logs")}
            value={filterMode}
            onChange={setFilterMode}
            options={[
              { id: "actions", label: tr("操作日志", "Actions") },
              { id: "remote", label: tr("远端同步", "Remote") },
              {
                id: "alerts",
                label:
                  alertCount > 0
                    ? tr(`警告/错误 (${alertCount})`, `Warnings/Errors (${alertCount})`)
                    : tr("警告/错误", "Warnings/Errors"),
              },
              { id: "all", label: tr(`全部 (${entries.length})`, `All (${entries.length})`) },
            ]}
          />

          <div className="relative">
            <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={tr("筛选命令、报错或分支...", "Filter commands, errors, or branch...")}
              className="rw-input pl-6 pr-6 py-0.5 text-caption w-[190px]"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch("")}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() =>
              runInTerminal("git status", {
                cwd: gitStatus?.repoRoot || workspacePath || undefined,
              })
            }
            className="rw-btn py-0.5 px-2 text-caption"
            title={tr("在真实终端中打开仓库目录", "Open repository in integrated terminal")}
          >
            <Terminal className="w-3 h-3 text-[var(--accent-primary)]" />
            <span>{tr("在终端打开", "Open in Terminal")}</span>
          </button>
          <button
            type="button"
            onClick={() => void handleClear()}
            disabled={entries.length === 0}
            className="rw-btn rw-btn-ghost py-0.5 px-2 text-caption"
            title={tr("清空 Git 控制台日志", "Clear Git console logs")}
          >
            <Trash2 className="w-3 h-3" />
            <span>{tr("清空", "Clear")}</span>
          </button>
        </div>
      </div>

      {/* Log Stream */}
      <div
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 36;
          setStickBottom(nearBottom);
        }}
        className="flex-1 min-h-0 overflow-auto rw-scroll p-2.5 space-y-2 font-mono-code text-caption selectable"
        style={{ backgroundColor: "var(--bg-canvas)" }}
      >
        {filtered.length === 0 ? (
          <div className="h-full min-h-[120px] flex flex-col items-center justify-center gap-1.5 text-center font-sans text-[var(--text-muted)]">
            <Terminal className="w-5 h-5 opacity-60" />
            <div className="text-footnote text-[var(--text-secondary)]">
              {entries.length === 0
                ? tr("暂无 Git 命令执行日志", "No Git command logs yet")
                : tr("当前筛选条件下暂无匹配记录", "No matching entries for current filter")}
            </div>
            <div className="text-caption">
              {tr(
                "点击 Fetch / Pull / Push / Commit 等操作后，完整命令、耗时、stdout 与 stderr 会实时记录在此。",
                "Full commands, duration, stdout, and stderr from Fetch, Pull, Push, and Commit actions are logged here in real time."
              )}
            </div>
          </div>
        ) : (
          filtered.map((entry) => {
            const isErr = entry.exitCode !== 0;
            const isWarn = !isErr && entry.stderr.trim().length > 0;
            return (
              <div
                key={entry.id}
                className="rounded-[var(--radius-sm)] border overflow-hidden"
                style={{
                  backgroundColor: "var(--bg-panel)",
                  borderColor: isErr
                    ? "var(--status-err)"
                    : isWarn
                      ? "color-mix(in srgb, var(--status-warn) 45%, var(--border-subtle))"
                      : "var(--border-subtle)",
                }}
              >
                <div
                  className="px-2.5 py-1.5 flex items-center justify-between gap-2 flex-wrap"
                  style={{ backgroundColor: "var(--bg-elevated)" }}
                >
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <span className="text-[var(--text-muted)] tabular-nums shrink-0">
                      {entry.timestamp}
                    </span>
                    {isErr ? (
                      <span
                        className="rw-badge text-micro py-0 px-1.5 shrink-0"
                        style={{ backgroundColor: "var(--status-err-soft)", color: "var(--status-err)" }}
                      >
                        <XCircle className="w-2.5 h-2.5" />
                        ERR {entry.exitCode}
                      </span>
                    ) : isWarn ? (
                      <span
                        className="rw-badge text-micro py-0 px-1.5 shrink-0"
                        style={{ backgroundColor: "var(--status-warn-soft)", color: "var(--status-warn)" }}
                      >
                        <AlertTriangle className="w-2.5 h-2.5" />
                        WARN
                      </span>
                    ) : (
                      <span
                        className="rw-badge text-micro py-0 px-1.5 shrink-0"
                        style={{ backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }}
                      >
                        <CheckCircle2 className="w-2.5 h-2.5" />
                        OK
                      </span>
                    )}
                    <span
                      className="text-[var(--text-primary)] font-semibold truncate"
                      title={`${entry.command}\ncwd: ${entry.cwd}`}
                    >
                      {entry.command}
                    </span>
                    <span className="text-micro text-[var(--text-muted)] tabular-nums shrink-0">
                      {entry.durationMs}ms
                    </span>
                  </div>

                  <div className="flex items-center gap-1 shrink-0 font-sans">
                    <button
                      type="button"
                      onClick={() => handleCopyEntry(entry)}
                      className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-micro"
                      title={tr("复制完整命令与输出", "Copy full command and output")}
                    >
                      {copiedId === entry.id ? (
                        <Check className="w-3 h-3 text-[var(--status-ok)]" />
                      ) : (
                        <Copy className="w-3 h-3" />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => runInTerminal(entry.command, { cwd: entry.cwd })}
                      className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-micro"
                      title={tr("在集成终端中重新运行此命令", "Re-run command in integrated terminal")}
                    >
                      <Play className="w-3 h-3" />
                    </button>
                    {(isErr || isWarn) && (
                      <button
                        type="button"
                        onClick={() => handleAskAi(entry)}
                        className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-micro text-[var(--accent-primary)]"
                        title={tr("发送命令输出与错误给 AI 排查", "Send command output & errors to AI")}
                      >
                        <Sparkles className="w-3 h-3" />
                        <span>{tr("AI 排查", "Ask AI")}</span>
                      </button>
                    )}
                  </div>
                </div>

                {(entry.stdout.trim() || entry.stderr.trim()) && (
                  <div className="px-2.5 py-1.5 space-y-1.5 border-t" style={{ borderColor: "var(--border-subtle)" }}>
                    {entry.stdout.trim() && (
                      <pre
                        className="m-0 whitespace-pre-wrap break-words leading-[1.5] rounded-[var(--radius-xs)] px-2 py-1"
                        style={{ backgroundColor: "var(--code-bg)", color: "var(--code-text)" }}
                      >
                        {entry.stdout.trim()}
                      </pre>
                    )}
                    {entry.stderr.trim() && (
                      <pre
                        className="m-0 whitespace-pre-wrap break-words leading-[1.5] rounded-[var(--radius-xs)] px-2 py-1"
                        style={{
                          backgroundColor: isErr ? "var(--status-err-soft)" : "var(--status-warn-soft)",
                          color: isErr ? "var(--status-err)" : "var(--status-warn)",
                        }}
                      >
                        {entry.stderr.trim()}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Quick Git Command Runner Bar */}
      <div
        className="px-3 py-1.5 border-t flex items-center gap-2 shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <span className="font-mono-code text-caption font-semibold text-[var(--accent-primary)] shrink-0">
          git
        </span>
        <input
          type="text"
          value={quickCmd}
          onChange={(e) => setQuickCmd(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !isImeComposing(e)) {
              e.preventDefault();
              handleRunQuickGit();
            }
          }}
          placeholder={tr(
            "输入命令直接发送到终端运行，如：pull --rebase / config --list --show-origin",
            "Run a git command in terminal, e.g. pull --rebase / config --list --show-origin"
          )}
          className="rw-input flex-1 py-1 px-2 text-caption font-mono-code"
        />
        <button
          type="button"
          disabled={!quickCmd.trim()}
          onClick={handleRunQuickGit}
          className="rw-btn rw-btn-primary py-1 px-2.5 text-caption shrink-0"
        >
          <Play className="w-3 h-3" />
          <span>{tr("在终端执行", "Run in Terminal")}</span>
        </button>
      </div>
    </div>
  );
}
