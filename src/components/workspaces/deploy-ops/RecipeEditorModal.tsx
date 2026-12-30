import { useEffect, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Plus,
  Rocket,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { DeployRecipeDto, DeployRecipeStep, HostProfileDto } from "@/types/riffwave";

interface RecipeEditorModalProps {
  open: boolean;
  editingRecipe: DeployRecipeDto | null;
  hosts: HostProfileDto[];
  defaultHostId: string;
  onClose: () => void;
  onSave: (recipe: DeployRecipeDto) => Promise<void>;
  onDelete: (recipeId: string) => Promise<void>;
}

interface RecipeStarterBlueprint {
  label: string;
  labelEn: string;
  name: string;
  nameEn: string;
  description: string;
  descriptionEn: string;
  targetDir: string;
  steps: Array<{ name: string; nameEn: string; command: string }>;
}

const RECIPE_BLUEPRINTS: RecipeStarterBlueprint[] = [
  {
    label: "Docker Compose 发布",
    labelEn: "Docker Compose",
    name: "生产 Docker Compose 滚动发布",
    nameEn: "Production Docker Compose Rolling Deploy",
    description: "拉取最新代码并重建启动容器服务，发布后校验健康状态。",
    descriptionEn: "Pull latest code, rebuild and restart containers, and verify health.",
    targetDir: "/srv/app",
    steps: [
      { name: "拉取最新代码", nameEn: "Pull latest code", command: "git pull --ff-only" },
      { name: "构建并滚动重启容器", nameEn: "Build & restart containers", command: "docker compose up -d --build --remove-orphans" },
      { name: "检查容器运行状态", nameEn: "Check container status", command: "docker compose ps" },
    ],
  },
  {
    label: "Systemd 服务重启",
    labelEn: "Systemd Service",
    name: "后端二进制构建与服务热重启",
    nameEn: "Backend Release Build & Service Restart",
    description: "拉取仓库、执行发布构建并重启 systemd 守护进程。",
    descriptionEn: "Sync repo, build release binary, and restart systemd service.",
    targetDir: "/opt/service",
    steps: [
      { name: "同步远端分支", nameEn: "Sync remote branch", command: "git pull --ff-only" },
      { name: "构建 Release 产物", nameEn: "Build release binary", command: "cargo build --release" },
      { name: "重启 systemd 服务", nameEn: "Restart systemd service", command: "sudo systemctl restart app.service && sudo systemctl is-active app.service" },
    ],
  },
  {
    label: "前端静态站点部署",
    labelEn: "Static Frontend",
    name: "前端构建并刷新 Nginx",
    nameEn: "Frontend Build & Nginx Reload",
    description: "安装依赖、构建生产静态资源并校验重载 Nginx。",
    descriptionEn: "Install dependencies, build static assets, validate and reload Nginx.",
    targetDir: "/var/www/site",
    steps: [
      { name: "安装依赖并构建", nameEn: "Install & build", command: "pnpm install --frozen-lockfile && pnpm build" },
      { name: "校验并重载 Nginx", nameEn: "Test & reload Nginx", command: "sudo nginx -t && sudo systemctl reload nginx" },
    ],
  },
];

interface DraftStep {
  uid: string;
  name: string;
  command: string;
}

function makeStepUid(): string {
  return `step-${Date.now()}-${Math.random().toString(16).slice(2, 7)}`;
}

export function RecipeEditorModal({
  open,
  editingRecipe,
  hosts,
  defaultHostId,
  onClose,
  onSave,
  onDelete,
}: RecipeEditorModalProps) {
  const { tr } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [hostId, setHostId] = useState("");
  const [targetDir, setTargetDir] = useState("/srv/app");
  const [createCheckpoint, setCreateCheckpoint] = useState(true);
  const [steps, setSteps] = useState<DraftStep[]>([]);

  const [errorMsg, setErrorMsg] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const hostsRef = useRef(hosts);
  hostsRef.current = hosts;
  const defaultHostIdRef = useRef(defaultHostId);
  defaultHostIdRef.current = defaultHostId;
  const wasOpenRef = useRef(false);
  const editingIdRef = useRef<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open) {
      const nextEditingId = editingRecipe?.id ?? null;
      const shouldInitForm = !wasOpenRef.current || editingIdRef.current !== nextEditingId;
      wasOpenRef.current = true;
      editingIdRef.current = nextEditingId;

      if (shouldInitForm) {
        const latestHosts = hostsRef.current;
        const latestDefaultHostId = defaultHostIdRef.current;
        if (editingRecipe) {
          setName(editingRecipe.name);
          setDescription(editingRecipe.description);
          setHostId(editingRecipe.hostId || latestDefaultHostId || latestHosts[0]?.id || "");
          setTargetDir(editingRecipe.targetDir || "/srv/app");
          setCreateCheckpoint(editingRecipe.createCheckpointBeforeDeploy);
          setSteps(
            editingRecipe.steps.length > 0
              ? editingRecipe.steps.map((s) => ({
                  uid: makeStepUid(),
                  name: s.name,
                  command: s.command,
                }))
              : [{ uid: makeStepUid(), name: "", command: "" }]
          );
        } else {
          setName("");
          setDescription("");
          setHostId(latestDefaultHostId || latestHosts[0]?.id || "");
          setTargetDir("/srv/app");
          setCreateCheckpoint(true);
          setSteps([{ uid: makeStepUid(), name: "", command: "" }]);
        }
        setErrorMsg("");
        setConfirmDelete(false);
      }
      if (!dialog.open) {
        dialog.showModal();
      }
      if (shouldInitForm) {
        requestAnimationFrame(() => nameInputRef.current?.focus());
      }
    } else {
      wasOpenRef.current = false;
      editingIdRef.current = null;
      if (dialog.open) {
        dialog.close();
      }
    }
  }, [open, editingRecipe]);

  useEffect(() => {
    if (!open || hostId) return;
    const fallback = defaultHostId || hosts[0]?.id || "";
    if (fallback) setHostId(fallback);
  }, [open, hostId, defaultHostId, hosts]);

  const applyBlueprint = (bp: RecipeStarterBlueprint) => {
    setName(tr(bp.name, bp.nameEn));
    setDescription(tr(bp.description, bp.descriptionEn));
    setTargetDir(bp.targetDir);
    setSteps(bp.steps.map((s) => ({ uid: makeStepUid(), name: tr(s.name, s.nameEn), command: s.command })));
    setErrorMsg("");
  };

  const addStep = () => {
    setSteps((prev) => [...prev, { uid: makeStepUid(), name: "", command: "" }]);
  };

  const updateStep = (uid: string, patch: Partial<Pick<DraftStep, "name" | "command">>) => {
    setSteps((prev) => prev.map((s) => (s.uid === uid ? { ...s, ...patch } : s)));
  };

  const removeStep = (uid: string) => {
    setSteps((prev) => {
      if (prev.length <= 1) return prev;
      return prev.filter((s) => s.uid !== uid);
    });
  };

  const moveStep = (index: number, delta: -1 | 1) => {
    setSteps((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved);
      return next;
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg("");

    const trimmedName = name.trim();
    const trimmedDir = targetDir.trim() || "/";
    if (!trimmedName) {
      setErrorMsg(tr("请填写发布配方名称。", "Please enter a recipe name."));
      return;
    }

    const validSteps: DeployRecipeStep[] = steps
      .map((s, i) => ({
        name: s.name.trim() || tr(`步骤 ${i + 1}`, `Step ${i + 1}`),
        command: s.command.trim(),
        status: "pending" as const,
      }))
      .filter((s) => s.command.length > 0);

    if (validSteps.length === 0) {
      setErrorMsg(tr("请至少填写一条要执行的远端 Shell 命令步骤。", "Please add at least one remote shell command step."));
      return;
    }

    const dto: DeployRecipeDto = {
      id: editingRecipe?.id ?? `recipe-${Date.now()}`,
      name: trimmedName,
      description:
        description.trim() ||
        tr(
          `在 ${trimmedDir} 顺序执行 ${validSteps.length} 个发布步骤`,
          `Run ${validSteps.length} deploy step(s) sequentially in ${trimmedDir}`
        ),
      hostId: hostId.trim(),
      targetDir: trimmedDir,
      createCheckpointBeforeDeploy: createCheckpoint,
      steps: validSteps,
    };

    setSaving(true);
    try {
      await onSave(dto);
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!editingRecipe) return;
    setDeleting(true);
    try {
      await onDelete(editingRecipe.id);
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="rw-dialog w-[640px]"
      aria-labelledby="recipe-editor-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      {/* Header */}
      <div
        className="px-5 py-3.5 border-b flex items-center justify-between gap-3 shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <div
            className="w-8 h-8 rounded-[var(--radius-sm)] border flex items-center justify-center shrink-0"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)" }}
          >
            <Rocket className="w-4 h-4 text-[var(--accent-primary)]" />
          </div>
          <div className="min-w-0">
            <h2 id="recipe-editor-title" className="text-body font-semibold text-[var(--text-primary)] m-0">
              {editingRecipe ? tr("编辑发布配方", "Edit Deploy Recipe") : tr("新建发布配方", "New Deploy Recipe")}
            </h2>
            <p className="text-footnote text-[var(--text-muted)] m-0">
              {tr(
                "编排可复用的远端 SSH 发布步骤，可选发布前自动创建 Shadow Checkpoint",
                "Orchestrate reusable remote SSH deploy steps with an optional pre-deploy Shadow Checkpoint"
              )}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rw-btn rw-btn-ghost p-1.5"
          aria-label={tr("关闭发布配方弹窗", "Close recipe editor")}
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col min-h-0 flex-1">
        <div className="p-5 space-y-4 overflow-y-auto rw-scroll flex-1 min-h-0">
          {/* Optional starter templates when creating */}
          {!editingRecipe && (
            <div className="space-y-1.5">
              <span className="text-footnote text-[var(--text-muted)] block">
                {tr("快速套用常见发布蓝图（可自由修改）：", "Quick-start from a blueprint (editable):")}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {RECIPE_BLUEPRINTS.map((bp) => (
                  <button
                    key={bp.label}
                    type="button"
                    onClick={() => applyBlueprint(bp)}
                    className="rw-btn text-footnote py-1 px-2.5"
                  >
                    {tr(bp.label, bp.labelEn)}
                  </button>
                ))}
              </div>
            </div>
          )}

          {errorMsg && (
            <div
              className="rounded-[var(--radius-sm)] border px-3 py-2 text-footnote"
              style={{
                backgroundColor: "var(--status-err-soft)",
                borderColor: "var(--status-err)",
                color: "var(--status-err)",
              }}
            >
              {errorMsg}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="space-y-1.5 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                {tr("配方名称", "Recipe Name")} <span className="text-[var(--status-err)]">*</span>
              </span>
              <input
                ref={nameInputRef}
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={tr("例如：生产 API 滚动发布", "e.g. Production API Rolling Deploy")}
                className="rw-input w-full"
              />
            </label>

            <label className="space-y-1.5 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                {tr("目标服务器", "Target Server")}
              </span>
              <select
                value={hostId}
                onChange={(e) => setHostId(e.target.value)}
                className="rw-input w-full"
              >
                {hosts.length === 0 && (
                  <option value="">{tr("暂未添加主机（保存后可绑定）", "No hosts yet (bind after saving)")}</option>
                )}
                {hosts.length > 0 && !hostId && (
                  <option value="">{tr("选择目标服务器...", "Select target server...")}</option>
                )}
                {hosts.map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.name} ({h.username}@{h.host}:{h.port})
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-[1.2fr_1fr] gap-3">
            <label className="space-y-1.5 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                {tr("说明备注", "Description")}
              </span>
              <input
                type="text"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={tr("简述本次发布流水线的用途与影响范围", "Briefly describe this deploy pipeline's purpose and scope")}
                className="rw-input w-full"
              />
            </label>

            <label className="space-y-1.5 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                {tr("远程工作目录", "Remote Working Dir")}
              </span>
              <input
                type="text"
                value={targetDir}
                onChange={(e) => setTargetDir(e.target.value)}
                placeholder="/srv/app"
                className="rw-input w-full font-mono-code"
              />
            </label>
          </div>

          {/* Checkpoint Safety Toggle */}
          <label
            className="flex items-center justify-between gap-3 rounded-[var(--radius-sm)] border px-3.5 py-2.5 cursor-pointer"
            style={{
              backgroundColor: "var(--bg-inset)",
              borderColor: createCheckpoint ? "var(--border-default)" : "var(--border-subtle)",
            }}
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <ShieldCheck
                className="w-4 h-4 shrink-0"
                style={{ color: createCheckpoint ? "var(--status-ok)" : "var(--text-muted)" }}
              />
              <div className="min-w-0">
                <div className="text-body-sm font-medium text-[var(--text-primary)]">
                  {tr("发布前自动创建 Shadow Checkpoint 安全存档", "Create Shadow Checkpoint before deploy")}
                </div>
                <div className="text-caption text-[var(--text-muted)]">
                  {tr(
                    "零污染 Git 提交历史，线上异常时可随时回滚本地工作区代码",
                    "Zero Git history pollution; roll back local workspace anytime if deployment fails"
                  )}
                </div>
              </div>
            </div>
            <input
              type="checkbox"
              checked={createCheckpoint}
              onChange={(e) => setCreateCheckpoint(e.target.checked)}
              className="w-4 h-4 shrink-0 cursor-pointer"
            />
          </label>

          {/* Dynamic Steps List */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-footnote font-semibold text-[var(--text-primary)]">
                {tr(
                  `远端执行步骤（按序执行，共 ${steps.length} 步）`,
                  `Remote Steps (sequential, ${steps.length} total)`
                )}
              </span>
              <button type="button" onClick={addStep} className="rw-btn text-footnote py-1 px-2.5">
                <Plus className="w-3.5 h-3.5" />
                {tr("添加步骤", "Add Step")}
              </button>
            </div>

            <div className="space-y-2">
              {steps.map((step, idx) => (
                <div
                  key={step.uid}
                  className="rounded-[var(--radius-sm)] border p-2.5 space-y-2"
                  style={{
                    backgroundColor: "var(--bg-inset)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 flex-1 min-w-0">
                      <span
                        className="text-caption font-mono-code tabular-nums font-semibold px-1.5 py-0.5 rounded shrink-0"
                        style={{
                          backgroundColor: "var(--bg-elevated)",
                          color: "var(--text-secondary)",
                        }}
                      >
                        #{idx + 1}
                      </span>
                      <input
                        type="text"
                        value={step.name}
                        onChange={(e) => updateStep(step.uid, { name: e.target.value })}
                        placeholder={tr(`步骤 ${idx + 1} 名称（如：构建镜像）`, `Step ${idx + 1} name (e.g. Build image)`)}
                        className="rw-input flex-1 py-1 text-footnote"
                      />
                    </div>

                    <div className="flex items-center gap-0.5 shrink-0">
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => moveStep(idx, -1)}
                        className="rw-btn rw-btn-ghost p-1"
                        title={tr("上移步骤", "Move step up")}
                        aria-label={tr("上移步骤", "Move step up")}
                      >
                        <ArrowUp className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={idx === steps.length - 1}
                        onClick={() => moveStep(idx, 1)}
                        className="rw-btn rw-btn-ghost p-1"
                        title={tr("下移步骤", "Move step down")}
                        aria-label={tr("下移步骤", "Move step down")}
                      >
                        <ArrowDown className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={steps.length <= 1}
                        onClick={() => removeStep(step.uid)}
                        className="rw-btn rw-btn-ghost p-1 text-[var(--status-err)]"
                        title={tr("删除此步骤", "Remove step")}
                        aria-label={tr("删除此步骤", "Remove step")}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <span className="font-mono-code text-footnote text-[var(--accent-primary)] font-semibold pl-1">
                      $
                    </span>
                    <input
                      type="text"
                      value={step.command}
                      onChange={(e) => updateStep(step.uid, { command: e.target.value })}
                      placeholder={tr(
                        "输入将在目标目录执行的 Shell 命令，如 docker compose up -d --build",
                        "Shell command to run in target dir, e.g. docker compose up -d --build"
                      )}
                      className="rw-input flex-1 py-1 font-mono-code text-footnote"
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div
          className="px-5 py-3 border-t flex items-center justify-between gap-3 shrink-0"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <div>
            {editingRecipe &&
              (confirmDelete ? (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={() => void handleConfirmDelete()}
                    className="rw-btn rw-btn-danger py-1 px-2.5 text-footnote"
                  >
                    {deleting ? tr("删除中...", "Deleting...") : tr("确认删除配方", "Confirm Delete")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(false)}
                    className="rw-btn rw-btn-ghost py-1 px-2 text-footnote"
                  >
                    {tr("取消", "Cancel")}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  className="rw-btn rw-btn-ghost text-[var(--status-err)] py-1 px-2 text-footnote"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  {tr("删除配方", "Delete Recipe")}
                </button>
              ))}
          </div>

          <div className="flex items-center gap-2">
            <button type="button" onClick={onClose} className="rw-btn">
              {tr("取消", "Cancel")}
            </button>
            <button type="submit" disabled={saving} className="rw-btn rw-btn-primary">
              {saving
                ? tr("保存中...", "Saving...")
                : editingRecipe
                  ? tr("保存修改", "Save Changes")
                  : tr("创建发布配方", "Create Recipe")}
            </button>
          </div>
        </div>
      </form>
    </dialog>
  );
}
