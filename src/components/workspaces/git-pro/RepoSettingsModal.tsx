import { useEffect, useRef, useState } from "react";
import {
  Check,
  FileDiff,
  Globe,
  Plus,
  Save,
  Settings2,
  Trash2,
  X,
} from "lucide-react";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  GitPatchApplyResult,
  GitRepoConfigSnapshot,
  GitRepoStatus,
} from "@/types/riffwave";

interface RepoSettingsModalProps {
  open: boolean;
  workspacePath: string;
  gitStatus: GitRepoStatus;
  initialTab?: "remotes" | "config" | "cleanup" | "patch";
  onClose: () => void;
  onRefreshAll: () => Promise<void>;
  onNotify: (level: "info" | "success" | "warn" | "error", title: string, detail?: string) => void;
}

export function RepoSettingsModal({
  open,
  workspacePath,
  gitStatus,
  initialTab = "remotes",
  onClose,
  onRefreshAll,
  onNotify,
}: RepoSettingsModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<"remotes" | "config" | "cleanup" | "patch">(initialTab);

  // Remotes state
  const [newRemoteName, setNewRemoteName] = useState("");
  const [newRemoteUrl, setNewRemoteUrl] = useState("");
  const [editingRemote, setEditingRemote] = useState<{ name: string; url: string } | null>(null);
  const [confirmRemoveRemote, setConfirmRemoveRemote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Repo Config state
  const [config, setConfig] = useState<GitRepoConfigSnapshot>({});
  const [userName, setUserName] = useState("");
  const [userEmail, setUserEmail] = useState("");
  const [pullRebase, setPullRebase] = useState("");
  const [autocrlf, setAutocrlf] = useState("");
  const [gpgSign, setGpgSign] = useState("");

  // Merged branch cleanup state
  const [mergedBranches, setMergedBranches] = useState<string[]>([]);
  const [selectedMerged, setSelectedMerged] = useState<string[]>([]);

  // Patch Apply state
  const [patchText, setPatchText] = useState("");
  const [applyToIndex, setApplyToIndex] = useState(false);
  const [patchResult, setPatchResult] = useState<GitPatchApplyResult | null>(null);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab, open]);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open && !dlg.open) dlg.showModal();
    else if (!open && dlg.open) dlg.close();
  }, [open]);

  useEffect(() => {
    setEditingRemote(null);
    setConfirmRemoveRemote(null);
    setPatchResult(null);
    setNewRemoteName("");
    setNewRemoteUrl("");
  }, [workspacePath]);

  useEffect(() => {
    if (!open || !workspacePath) return;
    let cancelled = false;
    if (tab === "config") {
      riffwaveApi
        .gitGetRepoConfig(workspacePath)
        .then((cfg) => {
          if (cancelled) return;
          setConfig(cfg);
          setUserName(cfg.userName ?? "");
          setUserEmail(cfg.userEmail ?? "");
          setPullRebase(cfg.pullRebase ?? "");
          setAutocrlf(cfg.coreAutocrlf ?? "");
          setGpgSign(cfg.commitGpgsign ?? "");
        })
        .catch(() => {});
    } else if (tab === "cleanup") {
      riffwaveApi
        .gitListMergedBranches(workspacePath)
        .then((list) => {
          if (cancelled) return;
          setMergedBranches(list);
          setSelectedMerged(list);
        })
        .catch(() => {
          if (!cancelled) setMergedBranches([]);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [open, tab, workspacePath]);

  const remotes = gitStatus.remotes ?? [];

  const handleAddRemote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newRemoteName.trim() || !newRemoteUrl.trim() || busy) return;
    setBusy(true);
    try {
      await riffwaveApi.gitAddRemote(workspacePath, newRemoteName.trim(), newRemoteUrl.trim());
      setNewRemoteName("");
      setNewRemoteUrl("");
      await onRefreshAll();
      onNotify("success", "已添加远端仓库", newRemoteName.trim());
    } catch (err) {
      onNotify("error", "添加远端失败", err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveRemoteUrl = async () => {
    if (!editingRemote || !editingRemote.url.trim() || busy) return;
    setBusy(true);
    try {
      await riffwaveApi.gitSetRemoteUrl(workspacePath, editingRemote.name, editingRemote.url.trim());
      setEditingRemote(null);
      await onRefreshAll();
      onNotify("success", "已更新远端地址", editingRemote.name);
    } catch (err) {
      onNotify("error", "更新远端地址失败", err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveRemote = async (name: string) => {
    setBusy(true);
    try {
      await riffwaveApi.gitRemoveRemote(workspacePath, name);
      await onRefreshAll();
      onNotify("warn", "已移除远端仓库", name);
    } catch (err) {
      onNotify("error", "移除远端失败", err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const pairs: Array<[string, string, string | null | undefined]> = [
        ["user.name", userName, config.userName],
        ["user.email", userEmail, config.userEmail],
        ["pull.rebase", pullRebase, config.pullRebase],
        ["core.autocrlf", autocrlf, config.coreAutocrlf],
        ["commit.gpgsign", gpgSign, config.commitGpgsign],
      ];
      let latest = config;
      for (const [k, nextVal, prevVal] of pairs) {
        if (nextVal.trim() !== (prevVal ?? "").trim()) {
          latest = await riffwaveApi.gitSetRepoConfig(workspacePath, k, nextVal.trim());
        }
      }
      setConfig(latest);
      onNotify("success", "已保存仓库本地 Git 配置 (.git/config)");
    } catch (err) {
      onNotify("error", "保存 Git 配置失败", err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteMergedSelected = async () => {
    if (selectedMerged.length === 0 || busy) return;
    setBusy(true);
    try {
      let deleted = 0;
      for (const b of selectedMerged) {
        await riffwaveApi.gitDeleteBranch(workspacePath, b, false);
        deleted += 1;
      }
      await onRefreshAll();
      const remaining = await riffwaveApi.gitListMergedBranches(workspacePath);
      setMergedBranches(remaining);
      setSelectedMerged(remaining);
      onNotify("success", `已安全清理 ${deleted} 个已合并本地分支`);
    } catch (err) {
      onNotify("error", "批量清理分支失败", err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRunPatch = async (checkOnly: boolean) => {
    if (!patchText.trim() || busy) return;
    setBusy(true);
    try {
      const res = await riffwaveApi.gitApplyPatch(workspacePath, patchText, checkOnly, applyToIndex);
      setPatchResult(res);
      if (res.ok && !checkOnly) {
        await onRefreshAll();
        onNotify("success", "补丁已成功应用", res.message);
      }
    } catch (err) {
      setPatchResult({
        ok: false,
        checkOnly,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
      className="rw-dialog w-[min(760px,94vw)] max-h-[84vh] p-0 rounded-[var(--radius-lg)] border overflow-hidden"
      style={{
        backgroundColor: "var(--bg-panel)",
        borderColor: "var(--border-default)",
        color: "var(--text-primary)",
      }}
      aria-label="仓库设置、远端、清理与补丁工具"
    >
      <div className="flex flex-col max-h-[84vh]">
        {/* Header */}
        <div
          className="h-12 px-4 border-b flex items-center justify-between gap-2 shrink-0"
          style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-2">
            <Settings2 className="w-4 h-4 text-[var(--accent-primary)]" />
            <span className="text-body-sm font-semibold">仓库管理中心</span>
          </div>

          <div className="flex items-center gap-2">
            <div
              className="flex items-center p-0.5 rounded-[var(--radius-sm)] border"
              style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
            >
              {(
                [
                  { id: "remotes", label: `远端 (${remotes.length})` },
                  { id: "config", label: "仓库配置" },
                  { id: "cleanup", label: "清理分支" },
                  { id: "patch", label: "应用补丁" },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTab(item.id)}
                  className="px-2.5 py-1 rounded-[var(--radius-xs)] text-footnote cursor-pointer"
                  style={
                    tab === item.id
                      ? { backgroundColor: "var(--bg-elevated)", color: "var(--text-primary)", fontWeight: 600 }
                      : { color: "var(--text-muted)" }
                  }
                >
                  {item.label}
                </button>
              ))}
            </div>
            <button type="button" onClick={onClose} className="rw-btn rw-btn-ghost p-1">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-y-auto rw-scroll p-4 space-y-4">
          {tab === "remotes" && (
            <>
              <div className="space-y-2">
                {remotes.length === 0 ? (
                  <div className="py-6 text-center text-footnote text-[var(--text-muted)]">
                    尚未配置任何远端仓库 (Remote)。
                  </div>
                ) : (
                  remotes.map((r) => {
                    const isEditing = editingRemote?.name === r.name;
                    return (
                      <div
                        key={r.name}
                        className="rounded-[var(--radius-sm)] border p-3 space-y-2"
                        style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <Globe className="w-3.5 h-3.5 text-[var(--accent-cyan)] shrink-0" />
                            <span className="font-mono-code text-body-sm font-semibold">{r.name}</span>
                          </div>
                          <div className="flex items-center gap-1">
                            {!isEditing && confirmRemoveRemote !== r.name && (
                              <button
                                type="button"
                                onClick={() => {
                                  setConfirmRemoveRemote(null);
                                  setEditingRemote({ name: r.name, url: r.fetchUrl ?? r.pushUrl ?? "" });
                                }}
                                className="rw-btn py-0.5 px-2 text-caption"
                              >
                                修改 URL
                              </button>
                            )}
                            {confirmRemoveRemote === r.name ? (
                              <>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => {
                                    setConfirmRemoveRemote(null);
                                    void handleRemoveRemote(r.name);
                                  }}
                                  className="rw-btn rw-btn-danger py-0.5 px-2 text-caption"
                                >
                                  确认移除
                                </button>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => setConfirmRemoveRemote(null)}
                                  className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-caption"
                                >
                                  取消
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  setEditingRemote(null);
                                  setConfirmRemoveRemote(r.name);
                                }}
                                className="rw-btn rw-btn-ghost py-0.5 px-1.5 text-caption hover:text-[var(--status-err)]"
                                title="移除此远端仓库"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </div>

                        {isEditing ? (
                          <div className="flex items-center gap-1.5">
                            <input
                              autoFocus
                              type="text"
                              value={editingRemote.url}
                              onChange={(e) =>
                                setEditingRemote({ ...editingRemote, url: e.target.value })
                              }
                              className="rw-input flex-1 font-mono-code text-footnote"
                            />
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleSaveRemoteUrl()}
                              className="rw-btn rw-btn-primary py-1 px-2.5 text-caption"
                            >
                              <Check className="w-3 h-3" />
                              保存
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingRemote(null)}
                              className="rw-btn rw-btn-ghost py-1 px-2 text-caption"
                            >
                              取消
                            </button>
                          </div>
                        ) : (
                          <div className="font-mono-code text-footnote text-[var(--text-secondary)] break-all selectable">
                            {r.fetchUrl || r.pushUrl || "(未设置 URL)"}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>

              <form
                onSubmit={(e) => void handleAddRemote(e)}
                className="rounded-[var(--radius-sm)] border p-3 space-y-2"
                style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
              >
                <div className="text-footnote font-semibold text-[var(--text-secondary)]">
                  添加新远端仓库
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  <input
                    type="text"
                    value={newRemoteName}
                    onChange={(e) => setNewRemoteName(e.target.value)}
                    placeholder="名称（如 origin / upstream）"
                    className="rw-input w-40 font-mono-code text-footnote"
                  />
                  <input
                    type="text"
                    value={newRemoteUrl}
                    onChange={(e) => setNewRemoteUrl(e.target.value)}
                    placeholder="https://github.com/org/repo.git 或 git@..."
                    className="rw-input flex-1 min-w-[220px] font-mono-code text-footnote"
                  />
                  <button
                    type="submit"
                    disabled={!newRemoteName.trim() || !newRemoteUrl.trim() || busy}
                    className="rw-btn rw-btn-primary"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    添加
                  </button>
                </div>
              </form>
            </>
          )}

          {tab === "config" && (
            <form onSubmit={(e) => void handleSaveConfig(e)} className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="space-y-1 block">
                  <span className="text-footnote font-medium text-[var(--text-secondary)]">
                    user.name（提交作者名）
                  </span>
                  <input
                    type="text"
                    value={userName}
                    onChange={(e) => setUserName(e.target.value)}
                    className="rw-input w-full text-footnote"
                  />
                </label>
                <label className="space-y-1 block">
                  <span className="text-footnote font-medium text-[var(--text-secondary)]">
                    user.email（提交邮箱）
                  </span>
                  <input
                    type="text"
                    value={userEmail}
                    onChange={(e) => setUserEmail(e.target.value)}
                    className="rw-input w-full font-mono-code text-footnote"
                  />
                </label>
                <label className="space-y-1 block">
                  <span className="text-footnote font-medium text-[var(--text-secondary)]">
                    pull.rebase（Pull 策略）
                  </span>
                  <select
                    value={pullRebase}
                    onChange={(e) => setPullRebase(e.target.value)}
                    className="rw-input w-full text-footnote"
                  >
                    <option value="">跟随全局默认</option>
                    <option value="false">false（Merge 合并）</option>
                    <option value="true">true（Rebase 线性变基）</option>
                    <option value="merges">merges（保留合并拓扑变基）</option>
                  </select>
                </label>
                <label className="space-y-1 block">
                  <span className="text-footnote font-medium text-[var(--text-secondary)]">
                    core.autocrlf（换行符策略）
                  </span>
                  <select
                    value={autocrlf}
                    onChange={(e) => setAutocrlf(e.target.value)}
                    className="rw-input w-full text-footnote"
                  >
                    <option value="">跟随全局默认</option>
                    <option value="true">true（Windows 推荐）</option>
                    <option value="input">input（提交转 LF）</option>
                    <option value="false">false（保持原样）</option>
                  </select>
                </label>
                <label className="space-y-1 block">
                  <span className="text-footnote font-medium text-[var(--text-secondary)]">
                    commit.gpgsign（GPG 提交签名）
                  </span>
                  <select
                    value={gpgSign}
                    onChange={(e) => setGpgSign(e.target.value)}
                    className="rw-input w-full text-footnote"
                  >
                    <option value="">跟随全局默认</option>
                    <option value="true">true（开启签名）</option>
                    <option value="false">false（关闭签名）</option>
                  </select>
                </label>
              </div>
              <div className="flex justify-end pt-2">
                <button type="submit" disabled={busy} className="rw-btn rw-btn-primary">
                  <Save className="w-3.5 h-3.5" />
                  <span>{busy ? "保存中..." : "保存到仓库 .git/config"}</span>
                </button>
              </div>
            </form>
          )}

          {tab === "cleanup" && (
            <div className="space-y-3">
              <p className="text-footnote text-[var(--text-muted)] m-0">
                以下本地分支的所有提交均已完整合并到当前分支 <code className="font-mono-code text-[var(--text-primary)]">{gitStatus.branch}</code>（自动保护 main / master / develop），可安全批量清理：
              </p>

              {mergedBranches.length === 0 ? (
                <div
                  className="rounded-[var(--radius-sm)] border p-6 text-center text-footnote text-[var(--text-muted)]"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  当前没有可安全清理的已合并多余分支。
                </div>
              ) : (
                <>
                  <div
                    className="rounded-[var(--radius-sm)] border divide-y max-h-[260px] overflow-y-auto rw-scroll"
                    style={{ borderColor: "var(--border-subtle)" }}
                  >
                    {mergedBranches.map((b) => {
                      const checked = selectedMerged.includes(b);
                      return (
                        <label
                          key={b}
                          className="flex items-center gap-2.5 px-3 py-2 hover:bg-[var(--bg-hover)] cursor-pointer"
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) =>
                              setSelectedMerged((prev) =>
                                e.target.checked ? [...prev, b] : prev.filter((x) => x !== b)
                              )
                            }
                          />
                          <span className="font-mono-code text-footnote">{b}</span>
                        </label>
                      );
                    })}
                  </div>
                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={selectedMerged.length === 0 || busy}
                      onClick={() => void handleDeleteMergedSelected()}
                      className="rw-btn rw-btn-danger"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>安全删除选中的 {selectedMerged.length} 个分支 (-d)</span>
                    </button>
                  </div>
                </>
              )}
            </div>
          )}

          {tab === "patch" && (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="text-footnote text-[var(--text-secondary)] flex items-center gap-1.5">
                  <FileDiff className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />
                  粘贴标准 Unified Diff / `git format-patch` 补丁文本
                </span>
                <label className="flex items-center gap-1.5 text-footnote text-[var(--text-secondary)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={applyToIndex}
                    onChange={(e) => setApplyToIndex(e.target.checked)}
                  />
                  <span>直接应用到暂存区 (--cached)</span>
                </label>
              </div>

              <textarea
                rows={10}
                value={patchText}
                onChange={(e) => {
                  setPatchText(e.target.value);
                  setPatchResult(null);
                }}
                placeholder="diff --git a/src/app.ts b/src/app.ts&#10;--- a/src/app.ts&#10;+++ b/src/app.ts&#10;@@ -1,3 +1,4 @@ ..."
                className="rw-input w-full font-mono-code text-footnote leading-relaxed"
              />

              {patchResult && (
                <div
                  className="rounded-[var(--radius-sm)] border px-3 py-2 text-footnote font-mono-code whitespace-pre-wrap"
                  style={{
                    backgroundColor: patchResult.ok
                      ? "var(--status-ok-soft)"
                      : "var(--status-err-soft)",
                    borderColor: "var(--border-default)",
                    color: patchResult.ok ? "var(--status-ok)" : "var(--status-err)",
                  }}
                >
                  {patchResult.message}
                </div>
              )}

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={!patchText.trim() || busy}
                  onClick={() => void handleRunPatch(true)}
                  className="rw-btn"
                >
                  干跑校验 (--check)
                </button>
                <button
                  type="button"
                  disabled={!patchText.trim() || busy}
                  onClick={() => void handleRunPatch(false)}
                  className="rw-btn rw-btn-primary"
                >
                  应用补丁 (git apply)
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </dialog>
  );
}
