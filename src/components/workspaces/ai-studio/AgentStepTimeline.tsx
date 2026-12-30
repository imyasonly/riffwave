import {
  AlertCircle,
  Brain,
  CheckCircle2,
  ChevronRight,
  Code2,
  FileCode2,
  FileDiff,
  Globe,
  Loader2,
  Plug,
  Search,
  ShieldCheck,
  Sparkles,
  Terminal,
  Wrench,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { trLang, type AppLanguage } from "@/lib/i18n-core";
import type { ToolCallRecord } from "@/types/riffwave";

interface AgentStepTimelineProps {
  thinking?: string;
  thinkingDurationMs?: number;
  hasReplyText?: boolean;
  toolCalls?: ToolCallRecord[];
  activeCalls?: Array<{
    callId: string;
    name: string;
    category: string;
    summary: string;
    liveOutput?: string;
  }>;
  checkpointRef?: string;
  stepsUsed?: number;
  streaming?: boolean;
  canOpenCode?: boolean;
  onOpenCode?: () => void;
  onOpenCheckpoints?: () => void;
}

const TOOL_LABELS: Record<string, { zh: string; en: string }> = {
  read: { zh: "读文件", en: "Read" },
  write: { zh: "写文件", en: "Write" },
  edit: { zh: "编辑", en: "Edit" },
  apply_patch: { zh: "补丁", en: "Patch" },
  delete_file: { zh: "删除", en: "Delete" },
  list_dir: { zh: "目录", en: "List Dir" },
  glob: { zh: "查找文件", en: "Find Files" },
  grep: { zh: "搜索", en: "Search" },
  run_command: { zh: "终端命令", en: "Command" },
  job_output: { zh: "任务输出", en: "Job Output" },
  job_stop: { zh: "停止任务", en: "Stop Job" },
  job_list: { zh: "任务列表", en: "Job List" },
  todo_write: { zh: "任务清单", en: "Todo List" },
  ask_user_question: { zh: "向你提问", en: "Ask User" },
  web_fetch: { zh: "网页抓取", en: "Web Fetch" },
  skill: { zh: "加载技能", en: "Load Skill" },
};

const READ_SEARCH_NAMES = new Set(["read", "list_dir", "glob", "grep"]);
const WRITE_NAMES = new Set(["write", "edit", "apply_patch", "delete_file"]);

function toolLabel(name: string, lang: AppLanguage): string {
  const entry = TOOL_LABELS[name];
  if (entry) return trLang(lang, entry.zh, entry.en);
  if (name.startsWith("mcp__")) return `MCP · ${name.split("__").slice(2).join("_") || name}`;
  if (name.startsWith("plugin__")) return `${trLang(lang, "插件", "Plugin")} · ${name.slice(8)}`;
  return name;
}

function isReadSearchCall(call: ToolCallRecord): boolean {
  if (call.isError || call.diffPreview) return false;
  return (
    READ_SEARCH_NAMES.has(call.name) ||
    call.category === "read" ||
    call.category === "search"
  );
}

function isWriteCall(call: ToolCallRecord): boolean {
  return WRITE_NAMES.has(call.name) || Boolean(call.diffPreview);
}

function isCommandCall(call: ToolCallRecord): boolean {
  return call.name === "run_command" || call.category === "execution";
}

function formatDuration(ms?: number): string {
  if (ms === undefined || ms <= 0) return "";
  if (ms < 1000) return "<1s";
  const sec = Math.round(ms / 100) / 10;
  return Number.isInteger(sec) ? `${sec}s` : `${sec.toFixed(1)}s`;
}

function ToolIcon({ name, category }: { name: string; category: string }) {
  if (name === "run_command" || category === "execution") return <Terminal className="w-3.5 h-3.5 shrink-0" />;
  if (name === "grep" || name === "glob" || name === "list_dir") return <Search className="w-3.5 h-3.5 shrink-0" />;
  if (name === "write" || name === "edit" || name === "apply_patch") return <FileDiff className="w-3.5 h-3.5 shrink-0" />;
  if (name === "read") return <FileCode2 className="w-3.5 h-3.5 shrink-0" />;
  if (name === "web_fetch") return <Globe className="w-3.5 h-3.5 shrink-0" />;
  if (name === "skill") return <Sparkles className="w-3.5 h-3.5 shrink-0" />;
  if (name.startsWith("mcp__") || name.startsWith("plugin__") || category === "mcp" || category === "plugin") {
    return <Plug className="w-3.5 h-3.5 shrink-0" />;
  }
  return <Wrench className="w-3.5 h-3.5 shrink-0" />;
}

type TimelineGroup =
  | { kind: "read_batch"; calls: ToolCallRecord[] }
  | { kind: "single"; call: ToolCallRecord };

function groupToolCalls(calls: ToolCallRecord[]): TimelineGroup[] {
  const groups: TimelineGroup[] = [];
  for (const call of calls) {
    if (isReadSearchCall(call)) {
      const prev = groups[groups.length - 1];
      if (prev && prev.kind === "read_batch") {
        prev.calls.push(call);
      } else {
        groups.push({ kind: "read_batch", calls: [call] });
      }
    } else {
      groups.push({ kind: "single", call });
    }
  }
  return groups;
}

function summarizeReadBatch(calls: ToolCallRecord[], lang: AppLanguage): string {
  const readCount = calls.filter((c) => c.name === "read" || c.category === "read").length;
  const searchCount = calls.length - readCount;
  const parts: string[] = [];
  if (readCount > 0) {
    parts.push(
      trLang(
        lang,
        `已读取 ${readCount} 个文件`,
        `Read ${readCount} ${readCount === 1 ? "file" : "files"}`
      )
    );
  }
  if (searchCount > 0) {
    parts.push(
      trLang(
        lang,
        `搜索 ${searchCount} 次`,
        `${searchCount} ${searchCount === 1 ? "search" : "searches"}`
      )
    );
  }
  return (
    parts.join(" · ") ||
    trLang(lang, `已探索 ${calls.length} 次`, `${calls.length} ${calls.length === 1 ? "lookup" : "lookups"}`)
  );
}

function DiffLines({ text, maxLines }: { text: string; maxLines?: number }) {
  const { tr } = useI18n();
  const all = text.split("\n");
  const lines = maxLines ? all.slice(0, maxLines) : all;
  return (
    <>
      {lines.map((line, i) => (
        <div
          key={i}
          className="px-1.5"
          style={{
            backgroundColor: line.startsWith("+")
              ? "var(--diff-add-bg)"
              : line.startsWith("-")
                ? "var(--diff-del-bg)"
                : undefined,
            color: line.startsWith("+")
              ? "var(--status-ok)"
              : line.startsWith("-")
                ? "var(--status-err)"
                : "var(--text-secondary)",
          }}
        >
          {line || " "}
        </div>
      ))}
      {maxLines && all.length > maxLines && (
        <div className="px-1.5 pt-1 text-micro text-[var(--text-muted)]">
          {tr(
            `… 另有 ${all.length - maxLines} 行，点击展开查看完整改动`,
            `… ${all.length - maxLines} more lines, expand to view full diff`
          )}
        </div>
      )}
    </>
  );
}

export function AgentStepTimeline({
  thinking,
  thinkingDurationMs,
  hasReplyText = false,
  toolCalls = [],
  activeCalls = [],
  checkpointRef,
  stepsUsed,
  streaming = false,
  canOpenCode = false,
  onOpenCode,
  onOpenCheckpoints,
}: AgentStepTimelineProps) {
  const { tr, lang } = useI18n();
  const hasAny =
    Boolean(thinking?.trim()) ||
    toolCalls.length > 0 ||
    activeCalls.length > 0 ||
    Boolean(checkpointRef);

  if (!hasAny) return null;

  const groups = groupToolCalls(toolCalls);
  const latestThinkingLine = thinking
    ? thinking
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .pop() ?? ""
    : "";
  const formattedThinkDur = formatDuration(thinkingDurationMs);

  return (
    <div className="space-y-1.5 mb-2.5">
      {/* Auto Shadow Checkpoint Pill (compact inline pill during streaming; full summary card renders at turn end) */}
      {checkpointRef && streaming && (
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={onOpenCheckpoints}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[var(--radius-sm)] border text-caption font-medium transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
            style={{
              backgroundColor: "var(--status-ok-soft)",
              borderColor: "var(--border-subtle)",
              color: "var(--status-ok)",
            }}
            title={tr("打开时光机查看或一键还原改动前状态", "Open Time Machine to inspect or restore pre-edit snapshot")}
          >
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
            <span>{tr("已自动创建修改前安全快照", "Pre-edit safety snapshot created")}</span>
            <span className="font-mono-code opacity-80 truncate max-w-[140px]">
              {checkpointRef.split("/").pop()}
            </span>
          </button>
          {stepsUsed && stepsUsed > 1 && (
            <span className="text-caption font-mono-code text-[var(--text-muted)]">
              {tr(
                `执行 ${stepsUsed} 步 · ${toolCalls.length} 次工具调用`,
                `${stepsUsed} steps · ${toolCalls.length} tool calls`
              )}
            </span>
          )}
        </div>
      )}

      {/* Collapsible Thinking / Reasoning Block */}
      {thinking?.trim() && (
        <details
          className="group/det rounded-[var(--radius-sm)] border overflow-hidden"
          style={{
            backgroundColor: "var(--bg-inset)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <summary className="list-none flex items-center gap-1.5 px-2.5 py-1.5 text-footnote font-medium text-[var(--text-secondary)] cursor-pointer select-none hover:bg-[var(--bg-hover)] transition-colors min-w-0">
            <ChevronRight className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0 transition-transform duration-150 group-open/det:rotate-90" />
            <Brain className={`w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0 ${streaming && !hasReplyText ? "rw-pulse" : ""}`} />
            {streaming && !hasReplyText ? (
              <>
                <span className="shrink-0 text-[var(--text-secondary)]">{tr("正在思考…", "Thinking…")}</span>
                <span className="truncate text-caption text-[var(--text-muted)] font-normal flex-1 min-w-0">
                  {latestThinkingLine}
                </span>
              </>
            ) : (
              <>
                <span>
                  {formattedThinkDur
                    ? tr(`思考了 ${formattedThinkDur}`, `Thought for ${formattedThinkDur}`)
                    : tr("思考过程", "Reasoning")}
                </span>
                <span className="text-caption font-mono-code text-[var(--text-muted)] ml-auto shrink-0">
                  {tr(`${thinking.length} 字`, `${thinking.length} chars`)}
                </span>
              </>
            )}
          </summary>
          <div
            className="px-3 py-2 border-t text-footnote leading-[1.6] text-[var(--text-secondary)] whitespace-pre-wrap max-h-[240px] overflow-y-auto rw-scroll selectable"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            {thinking}
          </div>
        </details>
      )}

      {/* Grouped Completed Tool Calls */}
      {groups.length > 0 && (
        <div className="space-y-1">
          {groups.map((group, gi) => {
            if (group.kind === "read_batch") {
              if (group.calls.length === 1) {
                const call = group.calls[0];
                return (
                  <details
                    key={call.id}
                    className="group/tool rounded-[var(--radius-sm)] border overflow-hidden"
                    style={{
                      backgroundColor: "var(--bg-panel)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    <summary className="list-none flex items-center gap-2 px-2.5 py-1.5 text-footnote cursor-pointer select-none hover:bg-[var(--bg-hover)] transition-colors">
                      <ChevronRight className="w-3 h-3 text-[var(--text-muted)] shrink-0 transition-transform duration-150 group-open/tool:rotate-90" />
                      <span className="inline-flex items-center gap-1 font-medium text-[var(--text-secondary)] shrink-0">
                        <ToolIcon name={call.name} category={call.category} />
                        <span>{toolLabel(call.name, lang)}</span>
                      </span>
                      <span className="font-mono-code text-caption text-[var(--text-muted)] truncate flex-1">
                        {call.summary}
                      </span>
                      {call.durationMs > 0 && (
                        <span className="font-mono-code text-caption text-[var(--text-muted)] shrink-0">
                          {call.durationMs} ms
                        </span>
                      )}
                    </summary>
                    {call.outputPreview && (
                      <pre
                        className="m-0 border-t p-2.5 text-caption font-mono-code overflow-x-auto max-h-[220px] whitespace-pre-wrap break-words leading-[1.55] selectable"
                        style={{
                          borderColor: "var(--border-subtle)",
                          backgroundColor: "var(--code-bg)",
                          color: "var(--code-text)",
                        }}
                      >
                        {call.outputPreview}
                      </pre>
                    )}
                  </details>
                );
              }

              const totalMs = group.calls.reduce((sum, c) => sum + (c.durationMs || 0), 0);
              return (
                <details
                  key={`batch-${gi}-${group.calls[0].id}`}
                  className="group/batch rounded-[var(--radius-sm)] border overflow-hidden"
                  style={{
                    backgroundColor: "var(--bg-panel)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <summary className="list-none flex items-center gap-2 px-2.5 py-1.5 text-footnote cursor-pointer select-none hover:bg-[var(--bg-hover)] transition-colors">
                    <ChevronRight className="w-3 h-3 text-[var(--text-muted)] shrink-0 transition-transform duration-150 group-open/batch:rotate-90" />
                    <Search className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                    <span className="font-medium text-[var(--text-secondary)]">
                      {summarizeReadBatch(group.calls, lang)}
                    </span>
                    {totalMs > 0 && (
                      <span className="ml-auto font-mono-code text-caption text-[var(--text-muted)] shrink-0">
                        {totalMs} ms
                      </span>
                    )}
                  </summary>
                  <div
                    className="border-t divide-y"
                    style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-inset)" }}
                  >
                    {group.calls.map((c) => (
                      <div
                        key={c.id}
                        className="px-3 py-1.5 flex items-center gap-2 text-caption"
                        style={{ borderColor: "var(--border-subtle)" }}
                      >
                        <ToolIcon name={c.name} category={c.category} />
                        <span className="text-[var(--text-secondary)] shrink-0">{toolLabel(c.name, lang)}</span>
                        <span className="font-mono-code text-[var(--text-muted)] truncate flex-1">{c.summary}</span>
                        {c.durationMs > 0 && (
                          <span className="font-mono-code text-[var(--text-muted)] shrink-0">{c.durationMs} ms</span>
                        )}
                      </div>
                    ))}
                  </div>
                </details>
              );
            }

            const call = group.call;
            const writeCard = isWriteCall(call);
            const commandCard = isCommandCall(call);
            const outputLines = call.outputPreview ? call.outputPreview.split("\n") : [];
            const cmdTail = outputLines.slice(-5).join("\n");

            if (writeCard && call.diffPreview) {
              const fileName = call.diffPreview.filePath.split(/[\\/]/).pop() || call.diffPreview.filePath;
              return (
                <details
                  key={call.id}
                  className="group/tool rounded-[var(--radius-sm)] border overflow-hidden"
                  style={{
                    backgroundColor: "var(--bg-panel)",
                    borderColor: call.isError ? "var(--status-err)" : "var(--border-subtle)",
                  }}
                >
                  <summary className="list-none flex items-center gap-2 px-2.5 py-1.5 text-footnote cursor-pointer select-none hover:bg-[var(--bg-hover)] transition-colors">
                    <ChevronRight className="w-3 h-3 text-[var(--text-muted)] shrink-0 transition-transform duration-150 group-open/tool:rotate-90" />
                    <FileDiff className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
                    <span className="font-medium text-[var(--text-primary)] truncate">{fileName}</span>
                    <span className="font-mono-code text-caption text-[var(--text-muted)] truncate hidden sm:inline flex-1">
                      {call.diffPreview.filePath}
                    </span>
                    <span className="font-mono-code text-caption shrink-0 flex items-center gap-1 ml-auto">
                      <span className="text-[var(--status-ok)]">+{call.diffPreview.additions}</span>
                      <span className="text-[var(--status-err)]">-{call.diffPreview.deletions}</span>
                    </span>
                    {canOpenCode && onOpenCode && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          onOpenCode();
                        }}
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-caption text-[var(--accent-primary)] hover:bg-[var(--bg-hover)] cursor-pointer shrink-0"
                      >
                        <Code2 className="w-3 h-3" />
                        Code
                      </button>
                    )}
                  </summary>

                  {/* Compact inline 6-line mini-diff preview visible without expanding */}
                  {call.diffPreview.hunksText && (
                    <pre
                      className="m-0 py-1.5 border-t text-caption font-mono-code overflow-x-auto leading-[1.5] selectable group-open/tool:hidden"
                      style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--code-bg)" }}
                    >
                      <DiffLines text={call.diffPreview.hunksText} maxLines={6} />
                    </pre>
                  )}

                  {/* Full diff when expanded */}
                  <div
                    className="border-t p-2 space-y-2 text-footnote"
                    style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--code-bg)" }}
                  >
                    {call.diffPreview.hunksText && (
                      <pre className="py-1 m-0 rounded-[var(--radius-xs)] text-caption font-mono-code overflow-x-auto max-h-[260px] leading-[1.55] selectable border" style={{ borderColor: "var(--code-border)" }}>
                        <DiffLines text={call.diffPreview.hunksText} />
                      </pre>
                    )}
                    {call.spilledPath && (
                      <div className="text-caption font-mono-code text-[var(--text-muted)]">
                        {tr("完整输出已落盘：", "Full output saved to: ")}{call.spilledPath}
                      </div>
                    )}
                  </div>
                </details>
              );
            }

            if (commandCard) {
              return (
                <details
                  key={call.id}
                  className="group/tool rounded-[var(--radius-sm)] border overflow-hidden"
                  style={{
                    backgroundColor: "var(--code-bg)",
                    borderColor: call.isError ? "var(--status-err)" : "var(--code-border)",
                  }}
                >
                  <summary className="list-none flex items-center gap-2 px-2.5 py-1.5 text-footnote cursor-pointer select-none hover:bg-[var(--code-hover)] transition-colors" style={{ backgroundColor: "var(--code-header-bg)" }}>
                    <ChevronRight className="w-3 h-3 text-[var(--code-muted)] shrink-0 transition-transform duration-150 group-open/tool:rotate-90" />
                    <Terminal className="w-3.5 h-3.5 text-[var(--code-muted)] shrink-0" />
                    <span className="font-mono-code text-caption text-[var(--code-text)] truncate flex-1">
                      {call.summary || "run_command"}
                    </span>
                    <span
                      className="rw-badge text-micro shrink-0"
                      style={{
                        backgroundColor: call.isError ? "var(--status-err-soft)" : "var(--status-ok-soft)",
                        color: call.isError ? "var(--status-err)" : "var(--status-ok)",
                      }}
                    >
                      {call.isError ? tr("失败", "Failed") : tr("成功", "OK")}
                    </span>
                    {call.durationMs > 0 && (
                      <span className="font-mono-code text-caption text-[var(--code-muted)] shrink-0">
                        {call.durationMs} ms
                      </span>
                    )}
                  </summary>

                  {cmdTail && (
                    <pre
                      className="m-0 px-2.5 py-1.5 border-t text-caption font-mono-code overflow-x-auto whitespace-pre-wrap break-words leading-[1.5] selectable group-open/tool:hidden"
                      style={{ borderColor: "var(--code-border)", color: call.isError ? "var(--status-err)" : "var(--code-text)" }}
                    >
                      {outputLines.length > 5
                        ? `${tr(`… ${outputLines.length - 5} 行已折叠`, `… ${outputLines.length - 5} lines collapsed`)}\n${cmdTail}`
                        : cmdTail}
                    </pre>
                  )}

                  {call.outputPreview && (
                    <pre
                      className="m-0 px-2.5 py-2 border-t text-caption font-mono-code overflow-x-auto max-h-[260px] whitespace-pre-wrap break-words leading-[1.55] selectable"
                      style={{ borderColor: "var(--code-border)", color: call.isError ? "var(--status-err)" : "var(--code-text)" }}
                    >
                      {call.outputPreview}
                    </pre>
                  )}
                </details>
              );
            }

            return (
              <details
                key={call.id}
                className="group/tool rounded-[var(--radius-sm)] border overflow-hidden"
                style={{
                  backgroundColor: "var(--bg-panel)",
                  borderColor: call.isError ? "var(--status-err)" : "var(--border-subtle)",
                }}
              >
                <summary className="list-none flex items-center gap-2 px-2.5 py-1.5 text-footnote cursor-pointer select-none hover:bg-[var(--bg-hover)] transition-colors">
                  <ChevronRight className="w-3 h-3 text-[var(--text-muted)] shrink-0 transition-transform duration-150 group-open/tool:rotate-90" />
                  {call.isError ? (
                    <AlertCircle className="w-3.5 h-3.5 text-[var(--status-err)] shrink-0" />
                  ) : (
                    <CheckCircle2 className="w-3.5 h-3.5 text-[var(--status-ok)] shrink-0" />
                  )}
                  <span className="inline-flex items-center gap-1 font-medium text-[var(--text-primary)] shrink-0">
                    <ToolIcon name={call.name} category={call.category} />
                    <span>{toolLabel(call.name, lang)}</span>
                  </span>
                  <span className="font-mono-code text-caption text-[var(--text-muted)] truncate flex-1">
                    {call.summary}
                  </span>
                  {call.durationMs > 0 && (
                    <span className="font-mono-code text-caption text-[var(--text-muted)] shrink-0">
                      {call.durationMs} ms
                    </span>
                  )}
                </summary>
                {(call.outputPreview || call.spilledPath) && (
                  <div
                    className="border-t p-2.5 space-y-2 text-footnote"
                    style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--code-bg)" }}
                  >
                    {call.outputPreview && (
                      <pre
                        className="p-2 m-0 rounded-[var(--radius-xs)] text-caption font-mono-code overflow-x-auto max-h-[220px] whitespace-pre-wrap break-words leading-[1.55] selectable"
                        style={{ color: call.isError ? "var(--status-err)" : "var(--code-text)" }}
                      >
                        {call.outputPreview}
                      </pre>
                    )}
                    {call.spilledPath && (
                      <div className="text-caption font-mono-code text-[var(--text-muted)]">
                        {tr("完整输出已落盘：", "Full output saved to: ")}{call.spilledPath}
                      </div>
                    )}
                  </div>
                )}
              </details>
            );
          })}
        </div>
      )}

      {/* Currently Running Tool Calls */}
      {activeCalls.map((ac) => (
        <div
          key={ac.callId}
          className="rounded-[var(--radius-sm)] border overflow-hidden"
          style={{
            backgroundColor: "var(--bg-panel)",
            borderColor: "var(--border-default)",
          }}
        >
          <div className="flex items-center gap-2 px-2.5 py-1.5 text-footnote">
            <Loader2 className="w-3.5 h-3.5 text-[var(--accent-primary)] animate-spin shrink-0" />
            <span className="inline-flex items-center gap-1 font-medium text-[var(--text-primary)] shrink-0">
              <ToolIcon name={ac.name} category={ac.category} />
              <span>{toolLabel(ac.name, lang)}</span>
            </span>
            <span className="font-mono-code text-caption text-[var(--text-muted)] truncate flex-1">
              {ac.summary || tr("执行中...", "Running...")}
            </span>
          </div>
          {ac.liveOutput && (
            <pre
              className="px-2.5 py-2 m-0 border-t text-caption font-mono-code max-h-[140px] overflow-y-auto rw-scroll whitespace-pre-wrap break-words selectable"
              style={{
                borderColor: "var(--border-subtle)",
                backgroundColor: "var(--code-bg)",
                color: "var(--code-text)",
              }}
            >
              {ac.liveOutput.slice(-2400)}
            </pre>
          )}
        </div>
      ))}
    </div>
  );
}
