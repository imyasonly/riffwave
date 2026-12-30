import { useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  GitFork,
  KeyRound,
  Sparkles,
  Table2,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { DbEngine, DbExplainResultDto } from "@/types/riffwave";
import { parseExplainPlan, type ExplainPlanNode } from "./explainPlanParser";

interface ExplainPlanViewProps {
  engine: DbEngine;
  explain: DbExplainResultDto | null;
  onSendToAi: () => void;
}

function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

function PlanNodeCard({
  node,
  depth,
  maxCost,
  maxRows,
}: {
  node: ExplainPlanNode;
  depth: number;
  maxCost: number;
  maxRows: number;
}) {
  const { tr } = useI18n();
  const [expanded, setExpanded] = useState(depth < 3);
  const heatRatio =
    typeof node.cost === "number" && maxCost > 0
      ? Math.min(1, node.cost / maxCost)
      : typeof node.rows === "number" && maxRows > 0
        ? Math.min(1, node.rows / maxRows)
        : 0;
  const heatColor =
    node.warning || heatRatio >= 0.75
      ? "var(--status-warn)"
      : heatRatio >= 0.4
        ? "var(--accent-primary)"
        : "var(--accent-cyan)";

  return (
    <div className={depth > 0 ? "pl-5 relative" : ""}>
      <div
        className="rounded-[var(--radius-sm)] border overflow-hidden mb-1.5"
        style={{
          backgroundColor: "var(--bg-elevated)",
          borderColor: node.warning ? "var(--status-warn)" : "var(--border-subtle)",
        }}
      >
        <div className="px-3 py-2 flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 min-w-0 flex-wrap">
            {node.children.length > 0 || node.details.length > 0 ? (
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                aria-label={expanded ? tr("折叠节点", "Collapse node") : tr("展开节点", "Expand node")}
              >
                {expanded ? (
                  <ChevronDown className="w-3.5 h-3.5" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5" />
                )}
              </button>
            ) : (
              <span className="w-4 inline-block shrink-0" />
            )}

            <span className="font-mono-code text-caption font-semibold text-[var(--text-primary)]">
              {node.operation}
            </span>

            {node.relation && (
              <span
                className="rw-badge text-micro font-mono-code"
                style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-secondary)" }}
              >
                <Table2 className="w-2.5 h-2.5" />
                {node.relation}
              </span>
            )}

            {node.index && (
              <span
                className="rw-badge text-micro font-mono-code"
                style={{ backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }}
              >
                <KeyRound className="w-2.5 h-2.5" />
                {node.index}
              </span>
            )}

            {node.warning && (
              <span
                className="rw-badge text-micro"
                style={{ backgroundColor: "var(--status-warn-soft)", color: "var(--status-warn)" }}
              >
                <AlertTriangle className="w-2.5 h-2.5" />
                {node.warning}
              </span>
            )}
          </div>

          <div className="flex items-center gap-3 text-micro font-mono-code tabular-nums text-[var(--text-muted)] shrink-0">
            {typeof node.cost === "number" && (
              <span>Cost {formatNumber(node.cost)}</span>
            )}
            {typeof node.rows === "number" && (
              <span>{tr(`Est ${formatNumber(node.rows)} 行`, `Est ${formatNumber(node.rows)} rows`)}</span>
            )}
            {typeof node.actualRows === "number" && (
              <span style={{ color: "var(--accent-cyan)" }}>
                {tr(`Act ${formatNumber(node.actualRows)} 行`, `Act ${formatNumber(node.actualRows)} rows`)}
              </span>
            )}
            {typeof node.actualTimeMs === "number" && (
              <span>{node.actualTimeMs.toFixed(2)} ms</span>
            )}
          </div>
        </div>

        {/* Relative Cost / Rows heat bar */}
        {heatRatio > 0 && (
          <div className="h-[2px] w-full" style={{ backgroundColor: "var(--bg-inset)" }}>
            <div
              className="h-full"
              style={{
                width: `${Math.max(4, Math.round(heatRatio * 100))}%`,
                backgroundColor: heatColor,
              }}
            />
          </div>
        )}

        {expanded && node.details.length > 0 && (
          <div
            className="px-3 py-1.5 border-t space-y-0.5 text-micro font-mono-code text-[var(--text-secondary)]"
            style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
          >
            {node.details.map((line, i) => (
              <div key={i} className="break-all selectable">
                {line}
              </div>
            ))}
          </div>
        )}
      </div>

      {expanded && node.children.length > 0 && (
        <div className="space-y-0.5">
          {node.children.map((child) => (
            <PlanNodeCard
              key={child.id}
              node={child}
              depth={depth + 1}
              maxCost={maxCost}
              maxRows={maxRows}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function ExplainPlanView({ engine, explain, onSendToAi }: ExplainPlanViewProps) {
  const { tr, lang } = useI18n();
  const [mode, setMode] = useState<"visual" | "raw">("visual");
  const [copied, setCopied] = useState(false);

  const parsed = useMemo(
    () => (explain ? parseExplainPlan(engine, explain.planText, lang) : null),
    [engine, explain, lang]
  );

  if (!explain || !parsed) {
    return (
      <div className="py-10 text-center text-footnote text-[var(--text-muted)]">
        {tr("点击工具栏「EXPLAIN」查看当前查询的可视化执行计划", "Click \"EXPLAIN\" in the toolbar to view the visual execution plan")}
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
      {/* Header Summary Strip */}
      <div
        className="px-3.5 py-2 border-b flex items-center justify-between gap-2 flex-wrap shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2 flex-wrap">
          <div
            className="inline-flex items-center gap-0.5 p-0.5 rounded-[var(--radius-xs)] border"
            style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
          >
            <button
              type="button"
              onClick={() => setMode("visual")}
              className="px-2 py-0.5 rounded-[var(--radius-xs)] text-caption flex items-center gap-1 cursor-pointer"
              style={{
                backgroundColor: mode === "visual" ? "var(--bg-selected)" : "transparent",
                color: mode === "visual" ? "var(--text-primary)" : "var(--text-muted)",
                fontWeight: mode === "visual" ? 600 : 500,
              }}
            >
              <GitFork className="w-3 h-3" />
              {tr("可视化树", "Visual Tree")}
            </button>
            <button
              type="button"
              onClick={() => setMode("raw")}
              className="px-2 py-0.5 rounded-[var(--radius-xs)] text-caption flex items-center gap-1 cursor-pointer"
              style={{
                backgroundColor: mode === "raw" ? "var(--bg-selected)" : "transparent",
                color: mode === "raw" ? "var(--text-primary)" : "var(--text-muted)",
                fontWeight: mode === "raw" ? 600 : 500,
              }}
            >
              <FileText className="w-3 h-3" />
              {tr("原始计划", "Raw Plan")}
            </button>
          </div>

          <span className="text-micro font-mono-code tabular-nums text-[var(--text-muted)]">
            {explain.format.toUpperCase()} · {tr(`${parsed.totalNodes} 节点`, `${parsed.totalNodes} nodes`)} · {explain.durationMs} ms
          </span>

          {parsed.warnings.length > 0 && (
            <span
              className="rw-badge text-micro font-mono-code tabular-nums"
              style={{ backgroundColor: "var(--status-warn-soft)", color: "var(--status-warn)" }}
            >
              <AlertTriangle className="w-2.5 h-2.5" />
              {tr(`${parsed.warnings.length} 项性能提示`, `${parsed.warnings.length} warnings`)}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(explain.planText);
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1400);
            }}
            className="rw-btn py-1 px-2 text-caption"
          >
            {copied ? <Check className="w-3 h-3 text-[var(--status-ok)]" /> : <Copy className="w-3 h-3" />}
            {tr("复制", "Copy")}
          </button>
          <button type="button" onClick={onSendToAi} className="rw-btn py-1 px-2.5 text-caption">
            <Sparkles className="w-3 h-3 text-[var(--accent-primary)]" />
            {tr("AI 优化分析", "AI Optimize")}
          </button>
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-auto rw-scroll p-3.5" style={{ overscrollBehavior: "contain" }}>
        {mode === "visual" ? (
          parsed.nodes.length === 0 ? (
            <div className="py-8 text-center text-footnote text-[var(--text-muted)]">
              {tr("未能解析为树形结构，请切换「原始计划」查看完整输出。", "Unable to parse as a tree; switch to \"Raw Plan\" to view full output.")}
            </div>
          ) : (
            parsed.nodes.map((node) => (
              <PlanNodeCard
                key={node.id}
                node={node}
                depth={0}
                maxCost={parsed.maxCost}
                maxRows={parsed.maxRows}
              />
            ))
          )
        ) : (
          <pre
            className="m-0 p-3 rounded-[var(--radius-sm)] border font-mono-code text-caption text-[var(--text-primary)] whitespace-pre-wrap selectable overflow-auto"
            style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--code-border)" }}
          >
            {explain.planText}
          </pre>
        )}
      </div>
    </div>
  );
}
