import { useMemo, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Circle,
  Edit3,
  Folder,
  Loader2,
  Plus,
  Rocket,
  Server,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  XCircle,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { DeployRecipeDto, DiagnosticContext, HostProfileDto } from "@/types/riffwave";

interface DeployRecipesViewProps {
  isTauri: boolean;
  hosts: HostProfileDto[];
  selectedHost: HostProfileDto | null;
  recipes: DeployRecipeDto[];
  runningRecipeId: string | null;
  onCreateRecipe: () => void;
  onEditRecipe: (recipe: DeployRecipeDto) => void;
  onDeleteRecipe: (recipeId: string) => Promise<void>;
  onRunRecipe: (recipe: DeployRecipeDto) => Promise<void>;
  onSendFailureToAi: (diagnostic: DiagnosticContext) => void;
  onAddHost: () => void;
}

export function DeployRecipesView({
  isTauri,
  hosts,
  selectedHost,
  recipes,
  runningRecipeId,
  onCreateRecipe,
  onEditRecipe,
  onDeleteRecipe,
  onRunRecipe,
  onSendFailureToAi,
  onAddHost,
}: DeployRecipesViewProps) {
  const { tr, lang } = useI18n();
  const [hostScope, setHostScope] = useState<"all" | "selected">("all");
  const [confirmRunId, setConfirmRunId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const hostMap = useMemo(() => {
    const map = new Map<string, HostProfileDto>();
    for (const h of hosts) map.set(h.id, h);
    return map;
  }, [hosts]);

  const visibleRecipes = useMemo(() => {
    if (hostScope === "selected" && selectedHost) {
      return recipes.filter((r) => r.hostId === selectedHost.id);
    }
    return recipes;
  }, [hostScope, recipes, selectedHost]);

  const handleConfirmDelete = async (id: string) => {
    setDeletingId(id);
    try {
      await onDeleteRecipe(id);
    } finally {
      setDeletingId(null);
      setConfirmDeleteId(null);
    }
  };

  return (
    <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-4 md:p-5">
      <div className="max-w-[960px] mx-auto space-y-4">
        {/* Top Action Header */}
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div className="space-y-1 min-w-0">
            <h2 className="text-title font-semibold text-[var(--text-primary)] m-0 flex items-center gap-2">
              <Rocket className="w-4 h-4 text-[var(--accent-primary)]" />
              {tr("发布配方流水线", "Deploy Recipes")}
            </h2>
            <p className="text-footnote text-[var(--text-muted)] m-0">
              {tr(
                "定义目标服务器、工作目录与有序 Shell 命令，执行前支持 Shadow Checkpoint 安全存档并通过纯 Rust russh 通道执行。",
                "Define target servers, working directories, and ordered shell steps with optional pre-deploy Shadow Checkpoints over native Rust russh."
              )}
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {selectedHost && recipes.length > 0 && (
              <div
                className="inline-flex items-center p-0.5 rounded-[var(--radius-sm)] border"
                style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
              >
                <button
                  type="button"
                  onClick={() => setHostScope("all")}
                  className="px-2.5 py-1 rounded-[var(--radius-xs)] text-footnote font-medium cursor-pointer transition-colors"
                  style={
                    hostScope === "all"
                      ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)" }
                      : { color: "var(--text-muted)" }
                  }
                >
                  {tr(`全部 (${recipes.length})`, `All (${recipes.length})`)}
                </button>
                <button
                  type="button"
                  onClick={() => setHostScope("selected")}
                  className="px-2.5 py-1 rounded-[var(--radius-xs)] text-footnote font-medium cursor-pointer transition-colors"
                  style={
                    hostScope === "selected"
                      ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)" }
                      : { color: "var(--text-muted)" }
                  }
                >
                  {tr("当前主机", "Current Host")}
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={onCreateRecipe}
              className="rw-btn rw-btn-primary"
            >
              <Plus className="w-3.5 h-3.5" />
              {tr("新建发布配方", "New Recipe")}
            </button>
          </div>
        </div>

        {/* Web Preview Honest Status Strip */}
        {!isTauri && (
          <div
            className="rounded-[var(--radius-sm)] border px-3.5 py-2.5 flex items-center justify-between gap-3 flex-wrap text-footnote"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
          >
            <div className="flex items-center gap-2 text-[var(--text-secondary)]">
              <Terminal className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
              {lang === "en" ? (
                <span>
                  Browser preview mode: create, edit, and save deploy recipes anytime. Run{" "}
                  <code
                    className="font-mono-code px-1 py-0.5 rounded text-caption"
                    style={{ backgroundColor: "var(--inline-code-bg)", color: "var(--inline-code-fg)" }}
                  >
                    pnpm tauri dev
                  </code>{" "}
                  in the desktop app to execute live SSH deployments.
                </span>
              ) : (
                <span>
                  当前处于浏览器预览模式：可随时创建、编辑与持久化保存发布配方；真实远端 SSH 发布需运行{" "}
                  <code
                    className="font-mono-code px-1 py-0.5 rounded text-caption"
                    style={{ backgroundColor: "var(--inline-code-bg)", color: "var(--inline-code-fg)" }}
                  >
                    pnpm tauri dev
                  </code>{" "}
                  启动桌面端执行。
                </span>
              )}
            </div>
          </div>
        )}

        {/* Empty State */}
        {visibleRecipes.length === 0 ? (
          <div
            className="rounded-[var(--radius-lg)] border p-8 text-center space-y-4"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-subtle)",
              boxShadow: "var(--shadow-card)",
            }}
          >
            <div
              className="w-11 h-11 rounded-[var(--radius-md)] border mx-auto flex items-center justify-center"
              style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-default)" }}
            >
              <Rocket className="w-5 h-5 text-[var(--accent-primary)]" />
            </div>
            <div className="space-y-1 max-w-[420px] mx-auto">
              <h3 className="text-reading font-semibold text-[var(--text-primary)] m-0">
                {recipes.length === 0
                  ? tr("尚未创建任何发布配方", "No deploy recipes yet")
                  : tr(`主机「${selectedHost?.name}」暂无关联配方`, `No recipes for "${selectedHost?.name}"`)}
              </h3>
              <p className="text-footnote text-[var(--text-muted)] m-0 leading-relaxed">
                {tr(
                  "将拉取代码、构建产物、重启容器与健康检查编排为一份可复用配方，发布前自动创建 Shadow Checkpoint 兜底。",
                  "Bundle git pulls, builds, container restarts, and health checks into a reusable recipe with automatic pre-deploy Shadow Checkpoints."
                )}
              </p>
            </div>
            <div className="flex items-center justify-center gap-2.5 flex-wrap">
              <button
                type="button"
                onClick={onCreateRecipe}
                className="rw-btn rw-btn-primary px-4 py-1.5"
              >
                <Plus className="w-3.5 h-3.5" />
                {tr("新建发布配方", "New Recipe")}
              </button>
              {hosts.length === 0 && (
                <button type="button" onClick={onAddHost} className="rw-btn px-3.5 py-1.5">
                  <Server className="w-3.5 h-3.5" />
                  {tr("先添加远程服务器", "Add Server First")}
                </button>
              )}
              {recipes.length > 0 && hostScope === "selected" && (
                <button
                  type="button"
                  onClick={() => setHostScope("all")}
                  className="rw-btn px-3.5 py-1.5"
                >
                  {tr(`查看全部配方 (${recipes.length})`, `View All Recipes (${recipes.length})`)}
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-3.5">
            {visibleRecipes.map((recipe) => {
              const targetHost = hostMap.get(recipe.hostId) ?? null;
              const isRunning = runningRecipeId === recipe.id;
              const confirmingRun = confirmRunId === recipe.id;
              const confirmingDelete = confirmDeleteId === recipe.id;
              const isDeleting = deletingId === recipe.id;

              return (
                <article
                  key={recipe.id}
                  className="rounded-[var(--radius-md)] border overflow-hidden"
                  style={{
                    backgroundColor: "var(--bg-panel)",
                    borderColor: isRunning ? "var(--accent-primary)" : "var(--border-subtle)",
                  }}
                >
                  {/* Card Header */}
                  <div
                    className="px-4 py-3 border-b flex items-start justify-between gap-3 flex-wrap"
                    style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                  >
                    <div className="space-y-1.5 min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="text-body-sm font-semibold text-[var(--text-primary)] m-0">
                          {recipe.name}
                        </h3>
                        {recipe.createCheckpointBeforeDeploy && (
                          <span
                            className="rw-badge text-caption"
                            style={{
                              backgroundColor: "var(--status-ok-soft)",
                              color: "var(--status-ok)",
                            }}
                          >
                            <ShieldCheck className="w-3 h-3" />
                            {tr("发布前自动存档", "Auto-Checkpoint")}
                          </span>
                        )}
                      </div>

                      <p className="text-footnote text-[var(--text-secondary)] m-0">
                        {recipe.description}
                      </p>

                      <div className="flex items-center gap-2 flex-wrap text-caption font-mono-code">
                        {targetHost ? (
                          <span
                            className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[var(--radius-sm)] border text-[var(--text-secondary)]"
                            style={{
                              backgroundColor: "var(--bg-inset)",
                              borderColor: "var(--border-subtle)",
                            }}
                          >
                            <Server className="w-3 h-3 text-[var(--accent-cyan)]" />
                            <span>{targetHost.name}</span>
                            <span className="text-[var(--text-muted)]">
                              ({targetHost.username}@{targetHost.host}:{targetHost.port})
                            </span>
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => onEditRecipe(recipe)}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-sm)] cursor-pointer"
                            style={{
                              backgroundColor: "var(--status-warn-soft)",
                              color: "var(--status-warn)",
                            }}
                          >
                            <AlertCircle className="w-3 h-3" />
                            {tr("未绑定有效主机（点击编辑绑定）", "No valid host bound (click to edit)")}
                          </button>
                        )}

                        <span
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-sm)] border text-[var(--text-muted)]"
                          style={{
                            backgroundColor: "var(--bg-inset)",
                            borderColor: "var(--border-subtle)",
                          }}
                        >
                          <Folder className="w-3 h-3" />
                          {recipe.targetDir}
                        </span>
                      </div>
                    </div>

                    {/* Action Cluster with Inline 2-Step Confirmations */}
                    <div className="flex items-center gap-1.5 shrink-0">
                      {confirmingDelete ? (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            disabled={isDeleting}
                            onClick={() => void handleConfirmDelete(recipe.id)}
                            className="rw-btn rw-btn-danger py-1 px-2.5 text-footnote"
                          >
                            {isDeleting ? tr("删除中...", "Deleting...") : tr("确认删除", "Confirm Delete")}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="rw-btn rw-btn-ghost py-1 px-2 text-footnote"
                          >
                            {tr("取消", "Cancel")}
                          </button>
                        </div>
                      ) : confirmingRun ? (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={isRunning || !targetHost}
                            onClick={() => {
                              setConfirmRunId(null);
                              void onRunRecipe(recipe);
                            }}
                            className="rw-btn rw-btn-primary py-1 px-3 text-footnote"
                          >
                            <Rocket className="w-3.5 h-3.5" />
                            {tr("确认执行生产发布", "Confirm Production Deploy")}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmRunId(null)}
                            className="rw-btn py-1 px-2.5 text-footnote"
                          >
                            {tr("取消", "Cancel")}
                          </button>
                        </div>
                      ) : (
                        <>
                          <button
                            type="button"
                            disabled={isRunning}
                            onClick={() => onEditRecipe(recipe)}
                            className="rw-btn rw-btn-ghost p-1.5"
                            title={tr("编辑发布配方", "Edit deploy recipe")}
                            aria-label={tr(`编辑配方 ${recipe.name}`, `Edit recipe ${recipe.name}`)}
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={isRunning}
                            onClick={() => {
                              setConfirmRunId(null);
                              setConfirmDeleteId(recipe.id);
                            }}
                            className="rw-btn rw-btn-ghost p-1.5 text-[var(--text-muted)] hover:text-[var(--status-err)]"
                            title={tr("删除发布配方", "Delete deploy recipe")}
                            aria-label={tr(`删除配方 ${recipe.name}`, `Delete recipe ${recipe.name}`)}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={isRunning || !targetHost}
                            onClick={() => {
                              setConfirmDeleteId(null);
                              setConfirmRunId(recipe.id);
                            }}
                            className="rw-btn rw-btn-primary py-1.5 px-3 text-footnote"
                            title={!targetHost ? tr("请先为此配方绑定目标服务器", "Bind a target server first") : tr("执行发布配方", "Run deploy recipe")}
                          >
                            {isRunning ? (
                              <>
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                {tr("正在执行...", "Running...")}
                              </>
                            ) : (
                              <>
                                <Rocket className="w-3.5 h-3.5" />
                                {tr("一键发布", "Deploy")}
                              </>
                            )}
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {/* Failure Diagnostic Callout */}
                  {recipe.failureDiagnostic && (
                    <div
                      className="mx-3.5 mt-3.5 rounded-[var(--radius-sm)] border px-3.5 py-2.5 flex items-center justify-between gap-3 flex-wrap"
                      style={{ backgroundColor: "var(--status-err-soft)", borderColor: "var(--status-err)" }}
                    >
                      <div className="min-w-0">
                        <div className="text-footnote font-semibold text-[var(--status-err)]">
                          {tr(
                            "上次发布失败 — 可将失败日志直接移交 AI Studio 诊断修复",
                            "Last deploy failed — hand off failure logs to AI Studio for diagnosis"
                          )}
                        </div>
                        <div className="text-caption text-[var(--text-secondary)] truncate">
                          {recipe.failureDiagnostic.summary}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => onSendFailureToAi(recipe.failureDiagnostic!)}
                        className="rw-btn rw-btn-primary py-1 px-2.5 text-footnote shrink-0"
                      >
                        <Sparkles className="w-3.5 h-3.5" />
                        {tr("交给 AI 诊断修复", "Diagnose with AI")}
                      </button>
                    </div>
                  )}

                  {/* Step-by-Step Pipeline Visualization */}
                  <div className="p-3.5 space-y-2">
                    {recipe.steps.map((step, idx) => {
                      const status = isRunning && (!step.status || step.status === "pending") && idx === 0
                        ? "running"
                        : step.status ?? "pending";

                      return (
                        <div
                          key={`${recipe.id}-step-${idx}`}
                          className="rounded-[var(--radius-sm)] border px-3 py-2.5 flex items-start justify-between gap-3"
                          style={{
                            backgroundColor: "var(--bg-inset)",
                            borderColor:
                              status === "failed"
                                ? "var(--status-err)"
                                : status === "running"
                                  ? "var(--accent-primary)"
                                  : "var(--border-subtle)",
                          }}
                        >
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex items-center gap-2 text-footnote font-medium text-[var(--text-primary)]">
                              <span
                                className="font-mono-code tabular-nums text-caption px-1.5 py-0.5 rounded"
                                style={{
                                  backgroundColor: "var(--bg-elevated)",
                                  color: "var(--text-muted)",
                                }}
                              >
                                #{idx + 1}
                              </span>
                              <span className="truncate">{step.name}</span>
                            </div>

                            <div className="font-mono-code text-footnote text-[var(--text-muted)] break-all selectable">
                              <span className="text-[var(--accent-primary)] mr-1.5">$</span>
                              {step.command}
                            </div>

                            {step.output && (
                              <pre
                                className="mt-1.5 p-2 rounded-[var(--radius-sm)] font-mono-code text-caption leading-relaxed overflow-x-auto selectable m-0"
                                style={
                                  status === "failed"
                                    ? {
                                        backgroundColor: "var(--bg-elevated)",
                                        border: "1px solid var(--status-err)",
                                        color: "var(--status-err)",
                                      }
                                    : {
                                        backgroundColor: "var(--code-bg)",
                                        border: "1px solid var(--code-border)",
                                        color: "var(--code-text)",
                                      }
                                }
                              >
                                {step.output}
                              </pre>
                            )}
                          </div>

                          <div className="shrink-0 flex items-center gap-1.5 pt-0.5">
                            {typeof step.durationMs === "number" && step.durationMs > 0 && (
                              <span className="font-mono-code tabular-nums text-micro text-[var(--text-muted)]">
                                {step.durationMs} ms
                              </span>
                            )}
                            {status === "success" && (
                              <span
                                className="rw-badge text-caption"
                                style={{
                                  backgroundColor: "var(--status-ok-soft)",
                                  color: "var(--status-ok)",
                                }}
                              >
                                <CheckCircle2 className="w-3 h-3" />
                                {tr("成功", "Success")}
                              </span>
                            )}
                            {status === "failed" && (
                              <span
                                className="rw-badge text-caption"
                                style={{
                                  backgroundColor: "var(--status-err-soft)",
                                  color: "var(--status-err)",
                                }}
                              >
                                <XCircle className="w-3 h-3" />
                                {tr("失败", "Failed")}
                              </span>
                            )}
                            {status === "running" && (
                              <span
                                className="rw-badge text-caption"
                                style={{
                                  backgroundColor: "var(--accent-primary-soft)",
                                  color: "var(--accent-primary)",
                                }}
                              >
                                <Loader2 className="w-3 h-3 animate-spin" />
                                {tr("执行中", "Running")}
                              </span>
                            )}
                            {status === "pending" && (
                              <span className="inline-flex items-center gap-1 text-caption text-[var(--text-muted)]">
                                <Circle className="w-3 h-3" />
                                {tr("待执行", "Pending")}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
