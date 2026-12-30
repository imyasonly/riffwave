import { useEffect, useRef, useState } from "react";
import {
  Check,
  Eye,
  EyeOff,
  Layers,
  Plus,
  Save,
  Trash2,
  Variable,
  X,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/keyboard";
import type { EnvironmentProfile } from "@/types/riffwave";

interface VarRow {
  id: string;
  key: string;
  value: string;
}

interface EditableEnv {
  id: string;
  name: string;
  rows: VarRow[];
}

interface EnvironmentModalProps {
  open: boolean;
  environments: EnvironmentProfile[];
  activeEnvName: string;
  onClose: () => void;
  onSave: (
    nextEnvs: EnvironmentProfile[],
    nextActiveName: string
  ) => Promise<void>;
}

function toEditable(envs: EnvironmentProfile[]): EditableEnv[] {
  const source =
    envs.length > 0 ? envs : [{ name: "dev", variables: {} }];
  return source.map((env, idx) => ({
    id: `env-${idx}-${env.name}`,
    name: env.name,
    rows: Object.entries(env.variables).map(([key, value], rIdx) => ({
      id: `row-${idx}-${rIdx}-${key}`,
      key,
      value,
    })),
  }));
}

function isSensitiveKey(key: string): boolean {
  return /(token|secret|key|password|passwd|auth|cookie)/i.test(key);
}

export function EnvironmentModal({
  open,
  environments,
  activeEnvName,
  onClose,
  onSave,
}: EnvironmentModalProps) {
  const { tr } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [drafts, setDrafts] = useState<EditableEnv[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [newEnvName, setNewEnvName] = useState("");
  const [addingEnv, setAddingEnv] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [revealedKeys, setRevealedKeys] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      const editable = toEditable(environments);
      setDrafts(editable);
      const match =
        editable.find((e) => e.name === activeEnvName) ?? editable[0];
      setSelectedId(match?.id ?? "");
      setAddingEnv(false);
      setNewEnvName("");
      setConfirmDeleteId(null);
      setRevealedKeys({});
      setErrorText(null);
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open, environments, activeEnvName]);

  const activeDraft =
    drafts.find((d) => d.id === selectedId) ?? drafts[0] ?? null;

  const updateActiveDraft = (updater: (env: EditableEnv) => EditableEnv) => {
    if (!activeDraft) return;
    setErrorText(null);
    setDrafts((prev) =>
      prev.map((d) => (d.id === activeDraft.id ? updater(d) : d))
    );
  };

  const handleAddEnv = () => {
    const trimmed = newEnvName.trim();
    if (!trimmed) {
      setErrorText(tr("请输入环境名称（例如 staging 或 prod）", "Enter an environment name (e.g., staging or prod)"));
      return;
    }
    if (drafts.some((d) => d.name.toLowerCase() === trimmed.toLowerCase())) {
      setErrorText(tr(`环境「${trimmed}」已存在`, `Environment "${trimmed}" already exists`));
      return;
    }
    const created: EditableEnv = {
      id: `env-${Date.now()}`,
      name: trimmed,
      rows: [{ id: `row-${Date.now()}`, key: "BASE_URL", value: "" }],
    };
    setDrafts((prev) => [...prev, created]);
    setSelectedId(created.id);
    setNewEnvName("");
    setAddingEnv(false);
    setErrorText(null);
  };

  const handleDeleteEnv = (id: string) => {
    if (drafts.length <= 1) {
      setErrorText(tr("至少保留 1 个环境配置", "At least 1 environment profile is required"));
      setConfirmDeleteId(null);
      return;
    }
    const remaining = drafts.filter((d) => d.id !== id);
    setDrafts(remaining);
    if (selectedId === id) {
      setSelectedId(remaining[0]?.id ?? "");
    }
    setConfirmDeleteId(null);
    setErrorText(null);
  };

  const handleSaveAll = async () => {
    const names = new Set<string>();
    const normalized: EnvironmentProfile[] = [];

    for (const d of drafts) {
      const cleanName = d.name.trim();
      if (!cleanName) {
        setErrorText(tr("环境名称不能为空", "Environment name cannot be empty"));
        return;
      }
      const lower = cleanName.toLowerCase();
      if (names.has(lower)) {
        setErrorText(tr(`存在重复的环境名称：${cleanName}`, `Duplicate environment name: ${cleanName}`));
        return;
      }
      names.add(lower);

      const variables: Record<string, string> = {};
      for (const row of d.rows) {
        const k = row.key.trim();
        if (k) {
          variables[k] = row.value;
        }
      }
      normalized.push({ name: cleanName, variables });
    }

    const nextActive =
      drafts.find((d) => d.id === selectedId)?.name.trim() ||
      normalized[0]?.name ||
      "dev";

    setSaving(true);
    try {
      await onSave(normalized, nextActive);
      onClose();
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="rw-dialog w-[780px] h-[540px]"
      aria-labelledby="api-env-modal-title"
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
        className="px-5 py-3.5 border-b flex items-center justify-between gap-4 shrink-0"
        style={{
          backgroundColor: "var(--bg-panel)",
          borderColor: "var(--border-subtle)",
        }}
      >
        <div className="flex items-center gap-3 min-w-0">
          <div
            className="w-8 h-8 rounded-[var(--radius-sm)] flex items-center justify-center border shrink-0"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-default)",
            }}
          >
            <Variable className="w-4 h-4 text-[var(--accent-primary)]" />
          </div>
          <div className="min-w-0">
            <h2
              id="api-env-modal-title"
              className="text-body font-semibold text-[var(--text-primary)] m-0"
            >
              {tr("管理环境变量", "Manage Environments")}
            </h2>
            <p className="text-footnote text-[var(--text-muted)] m-0">
              {tr("在 URL、请求头或请求体中使用", "Use")}{" "}
              <code
                className="font-mono-code px-1 py-0.5 rounded text-caption"
                style={{
                  backgroundColor: "var(--inline-code-bg)",
                  color: "var(--inline-code-fg)",
                }}
              >
                {"{{VAR}}"}
              </code>{" "}
              {tr("动态替换当前环境变量", "in URLs, headers, or body to interpolate active environment variables")}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={onClose}
          className="rw-btn rw-btn-ghost p-1.5"
          aria-label={tr("关闭环境变量窗口", "Close environments dialog")}
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Body */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* Left: Environment Profile List */}
        <div
          className="w-[216px] shrink-0 border-r flex flex-col min-h-0"
          style={{
            backgroundColor: "var(--bg-panel)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <div
            className="p-2.5 border-b flex items-center justify-between shrink-0"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            <span className="text-footnote font-medium text-[var(--text-secondary)] flex items-center gap-1.5">
              <Layers className="w-3.5 h-3.5 text-[var(--text-muted)]" />
              {tr("环境列表", "Environments")} ({drafts.length})
            </span>
            <button
              type="button"
              onClick={() => {
                setAddingEnv(true);
                setErrorText(null);
              }}
              className="rw-btn rw-btn-ghost p-1 text-[var(--accent-primary)]"
              title={tr("新建环境", "New environment")}
              aria-label={tr("新建环境", "New environment")}
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto rw-scroll p-2 space-y-1">
            {addingEnv && (
              <div
                className="p-1.5 rounded-[var(--radius-sm)] border space-y-1.5"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  borderColor: "var(--border-default)",
                }}
              >
                <input
                  autoFocus
                  type="text"
                  value={newEnvName}
                  onChange={(e) => setNewEnvName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !isImeComposing(e)) handleAddEnv();
                    if (e.key === "Escape") {
                      e.stopPropagation();
                      setAddingEnv(false);
                      setNewEnvName("");
                    }
                  }}
                  placeholder={tr("例如 staging / prod", "e.g., staging / prod")}
                  className="rw-input w-full py-1 text-footnote font-mono-code"
                />
                <div className="flex items-center justify-end gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      setAddingEnv(false);
                      setNewEnvName("");
                    }}
                    className="rw-btn rw-btn-ghost py-0.5 px-2 text-caption"
                  >
                    {tr("取消", "Cancel")}
                  </button>
                  <button
                    type="button"
                    onClick={handleAddEnv}
                    className="rw-btn rw-btn-primary py-0.5 px-2 text-caption"
                  >
                    <Check className="w-3 h-3" />
                    {tr("创建", "Create")}
                  </button>
                </div>
              </div>
            )}

            {drafts.map((env) => {
              const selected = env.id === activeDraft?.id;
              const confirming = confirmDeleteId === env.id;
              const varCount = env.rows.filter((r) => r.key.trim()).length;

              return (
                <div
                  key={env.id}
                  className="group rounded-[var(--radius-sm)] border transition-colors"
                  style={{
                    backgroundColor: selected
                      ? "var(--bg-selected)"
                      : "transparent",
                    borderColor: selected
                      ? "var(--border-default)"
                      : "transparent",
                  }}
                >
                  <div className="flex items-center justify-between gap-1 px-2.5 py-2">
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedId(env.id);
                        setConfirmDeleteId(null);
                      }}
                      className="flex-1 min-w-0 text-left cursor-pointer"
                    >
                      <div
                        className="text-body-sm font-mono-code truncate"
                        style={{
                          color: selected
                            ? "var(--text-primary)"
                            : "var(--text-secondary)",
                          fontWeight: selected ? 600 : 400,
                        }}
                      >
                        {env.name || tr("未命名环境", "Untitled environment")}
                      </div>
                      <div className="text-caption font-mono-code text-[var(--text-muted)]">
                        {tr(`${varCount} 项变量`, `${varCount} ${varCount === 1 ? "variable" : "variables"}`)}
                      </div>
                    </button>

                    {drafts.length > 1 &&
                      (confirming ? (
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => handleDeleteEnv(env.id)}
                            className="px-1.5 py-0.5 rounded text-caption font-medium cursor-pointer"
                            style={{
                              backgroundColor: "var(--status-err-soft)",
                              color: "var(--status-err)",
                            }}
                          >
                            {tr("删", "Delete")}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="px-1 py-0.5 rounded text-caption text-[var(--text-muted)] cursor-pointer"
                          >
                            {tr("取消", "Cancel")}
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(env.id)}
                          className="p-1 rounded text-[var(--text-muted)] opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:text-[var(--status-err)] hover:bg-[var(--status-err-soft)] transition-opacity cursor-pointer"
                          title={tr("删除环境", "Delete environment")}
                          aria-label={tr(`删除环境 ${env.name}`, `Delete environment ${env.name}`)}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      ))}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Right: Variable Key-Value Editor */}
        <div
          className="flex-1 flex flex-col min-w-0 min-h-0"
          style={{ backgroundColor: "var(--bg-canvas)" }}
        >
          {activeDraft ? (
            <>
              <div
                className="px-4 py-3 border-b flex items-center justify-between gap-3 shrink-0"
                style={{ borderColor: "var(--border-subtle)" }}
              >
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <label
                    htmlFor="env-profile-name-input"
                    className="text-footnote text-[var(--text-muted)] shrink-0"
                  >
                    {tr("环境名称", "Environment Name")}
                  </label>
                  <input
                    id="env-profile-name-input"
                    type="text"
                    value={activeDraft.name}
                    onChange={(e) =>
                      updateActiveDraft((env) => ({
                        ...env,
                        name: e.target.value,
                      }))
                    }
                    className="rw-input w-[180px] py-1 text-body-sm font-mono-code font-medium"
                    placeholder="dev"
                  />
                </div>

                <button
                  type="button"
                  onClick={() =>
                    updateActiveDraft((env) => ({
                      ...env,
                      rows: [
                        ...env.rows,
                        { id: `row-${Date.now()}`, key: "", value: "" },
                      ],
                    }))
                  }
                  className="rw-btn text-footnote py-1 px-2.5"
                >
                  <Plus className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                  {tr("添加变量", "Add Variable")}
                </button>
              </div>

              <div className="flex-1 overflow-y-auto rw-scroll p-4 space-y-2">
                {activeDraft.rows.length === 0 ? (
                  <div
                    className="rounded-[var(--radius-md)] border border-dashed p-6 text-center space-y-2"
                    style={{
                      borderColor: "var(--border-default)",
                      backgroundColor: "var(--bg-inset)",
                    }}
                  >
                    <div className="text-body-sm font-medium text-[var(--text-secondary)]">
                      {tr("当前环境尚未定义变量", "No variables defined in this environment")}
                    </div>
                    <div className="text-footnote text-[var(--text-muted)]">
                      {tr("常见变量如", "Common variables like")} <code className="font-mono-code">BASE_URL</code> {tr("或", "or")}{" "}
                      <code className="font-mono-code">TOKEN</code>{tr("，可在 URL 与请求头中用", " can be referenced in URLs and headers via")}{" "}
                      <code className="font-mono-code">{"{{BASE_URL}}"}</code>{tr(" 引用", "")}
                    </div>
                    <div className="pt-1 flex items-center justify-center gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          updateActiveDraft((env) => ({
                            ...env,
                            rows: [
                              {
                                id: `row-${Date.now()}-1`,
                                key: "BASE_URL",
                                value: "http://127.0.0.1:8080",
                              },
                            ],
                          }))
                        }
                        className="rw-btn text-footnote"
                      >
                        <Plus className="w-3 h-3" />
                        {tr("添加 BASE_URL", "Add BASE_URL")}
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          updateActiveDraft((env) => ({
                            ...env,
                            rows: [
                              {
                                id: `row-${Date.now()}-2`,
                                key: "TOKEN",
                                value: "",
                              },
                            ],
                          }))
                        }
                        className="rw-btn text-footnote"
                      >
                        <Plus className="w-3 h-3" />
                        {tr("添加 TOKEN", "Add TOKEN")}
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="grid grid-cols-[1fr_1.4fr_auto] gap-2 px-1 text-caption font-medium text-[var(--text-muted)]">
                      <span>{tr("变量名 (Key)", "Variable (Key)")}</span>
                      <span>{tr("变量值 (Value)", "Value")}</span>
                      <span className="w-14 text-right">{tr("操作", "Actions")}</span>
                    </div>

                    {activeDraft.rows.map((row) => {
                      const sensitive = isSensitiveKey(row.key);
                      const revealed = Boolean(revealedKeys[row.id]);
                      return (
                        <div
                          key={row.id}
                          className="grid grid-cols-[1fr_1.4fr_auto] gap-2 items-center"
                        >
                          <input
                            type="text"
                            value={row.key}
                            onChange={(e) =>
                              updateActiveDraft((env) => ({
                                ...env,
                                rows: env.rows.map((r) =>
                                  r.id === row.id
                                    ? { ...r, key: e.target.value }
                                    : r
                                ),
                              }))
                            }
                            placeholder="BASE_URL"
                            className="rw-input font-mono-code text-footnote"
                          />
                          <input
                            type={sensitive && !revealed ? "password" : "text"}
                            value={row.value}
                            onChange={(e) =>
                              updateActiveDraft((env) => ({
                                ...env,
                                rows: env.rows.map((r) =>
                                  r.id === row.id
                                    ? { ...r, value: e.target.value }
                                    : r
                                ),
                              }))
                            }
                            placeholder="https://api.example.com"
                            className="rw-input font-mono-code text-footnote"
                          />
                          <div className="flex items-center justify-end gap-0.5 w-14">
                            {sensitive && (
                              <button
                                type="button"
                                onClick={() =>
                                  setRevealedKeys((prev) => ({
                                    ...prev,
                                    [row.id]: !prev[row.id],
                                  }))
                                }
                                className="rw-btn rw-btn-ghost p-1"
                                title={revealed ? tr("隐藏值", "Hide value") : tr("显示值", "Show value")}
                                aria-label={revealed ? tr("隐藏敏感值", "Hide sensitive value") : tr("显示敏感值", "Show sensitive value")}
                              >
                                {revealed ? (
                                  <EyeOff className="w-3.5 h-3.5" />
                                ) : (
                                  <Eye className="w-3.5 h-3.5" />
                                )}
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() =>
                                updateActiveDraft((env) => ({
                                  ...env,
                                  rows: env.rows.filter((r) => r.id !== row.id),
                                }))
                              }
                              className="rw-btn rw-btn-ghost p-1 hover:text-[var(--status-err)]"
                              title={tr("移除变量", "Remove variable")}
                              aria-label={tr("移除变量", "Remove variable")}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </>
                )}
              </div>
            </>
          ) : null}
        </div>
      </div>

      {/* Footer */}
      <div
        className="px-5 py-3 border-t flex items-center justify-between gap-3 shrink-0"
        style={{
          backgroundColor: "var(--bg-panel)",
          borderColor: "var(--border-subtle)",
        }}
      >
        <div className="text-footnote min-w-0 truncate">
          {errorText ? (
            <span className="text-[var(--status-err)] font-medium">
              {errorText}
            </span>
          ) : (
            <span className="text-[var(--text-muted)]">
              {tr("环境变量仅保存在本地，零云端同步", "Stored locally only — never synced to the cloud")}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button type="button" onClick={onClose} className="rw-btn">
            {tr("取消", "Cancel")}
          </button>
          <button
            type="button"
            onClick={() => void handleSaveAll()}
            disabled={saving}
            className="rw-btn rw-btn-primary px-4"
          >
            <Save className="w-3.5 h-3.5" />
            {saving ? tr("保存中...", "Saving...") : tr("保存环境变量", "Save Environments")}
          </button>
        </div>
      </div>
    </dialog>
  );
}
