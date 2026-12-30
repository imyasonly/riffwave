import { useEffect, useRef, useState } from "react";
import { CheckCircle2, FileCode2, RefreshCw, Upload, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { riffwaveApi } from "@/lib/riffwave-api";
import type { HostProfileDto, ImportedSshHostDto } from "@/types/riffwave";

interface SshConfigImportModalProps {
  open: boolean;
  onClose: () => void;
  onImported: (hosts: HostProfileDto[], count: number) => void;
}

export function SshConfigImportModal({
  open,
  onClose,
  onImported,
}: SshConfigImportModalProps) {
  const { tr } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [items, setItems] = useState<ImportedSshHostDto[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [targetGroup, setTargetGroup] = useState("SSH Config");
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  const loadPreview = async () => {
    setLoading(true);
    setErrorMsg("");
    try {
      const list = await riffwaveApi.opsImportSshConfigPreview();
      setItems(list);
      setSelected(new Set(list.filter((i) => !i.alreadyExists).map((i) => i.alias)));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) dialog.showModal();
      void loadPreview();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  const toggle = (alias: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(alias)) next.delete(alias);
      else next.add(alias);
      return next;
    });
  };

  const handleApply = async () => {
    const aliases = Array.from(selected);
    if (aliases.length === 0) return;
    setApplying(true);
    setErrorMsg("");
    try {
      const updated = await riffwaveApi.opsImportSshConfigApply(
        aliases,
        targetGroup.trim() || undefined
      );
      onImported(updated, aliases.length);
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setApplying(false);
    }
  };

  const importable = items.filter((i) => !i.alreadyExists);

  return (
    <dialog
      ref={dialogRef}
      className="rw-dialog w-[580px] max-h-[82vh]"
      aria-labelledby="ssh-import-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <div
        className="px-5 py-3.5 border-b flex items-center justify-between gap-3 shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <div
            className="w-8 h-8 rounded-[var(--radius-sm)] border flex items-center justify-center shrink-0"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)" }}
          >
            <FileCode2 className="w-4 h-4 text-[var(--accent-cyan)]" />
          </div>
          <div className="min-w-0">
            <h1 id="ssh-import-title" className="text-body font-semibold text-[var(--text-primary)] m-0">
              {tr("从 ~/.ssh/config 导入主机", "Import Hosts from ~/.ssh/config")}
            </h1>
            <p className="text-footnote text-[var(--text-muted)] m-0">
              {tr(
                "自动展开 Include 通配符与 ProxyJump，跳过通配别名与重复条目",
                "Expands Include globs and ProxyJump; skips wildcards and duplicates"
              )}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rw-btn rw-btn-ghost p-1.5"
          aria-label={tr("关闭导入弹窗", "Close import dialog")}
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="p-5 space-y-4 overflow-y-auto rw-scroll flex-1 min-h-0">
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

        <div className="flex items-center justify-between gap-3 flex-wrap">
          <label className="flex items-center gap-2 text-footnote text-[var(--text-secondary)]">
            <span>{tr("导入分组", "Target Group")}</span>
            <input
              type="text"
              value={targetGroup}
              onChange={(e) => setTargetGroup(e.target.value)}
              placeholder={tr("留空则为未分组", "Leave blank for ungrouped")}
              className="rw-input py-1 px-2.5 w-[160px] text-footnote"
            />
          </label>

          <div className="flex items-center gap-2">
            {importable.length > 0 && (
              <button
                type="button"
                onClick={() =>
                  setSelected(
                    selected.size === importable.length
                      ? new Set()
                      : new Set(importable.map((i) => i.alias))
                  )
                }
                className="rw-btn rw-btn-ghost py-1 px-2 text-caption"
              >
                {selected.size === importable.length ? tr("取消全选", "Deselect All") : tr("全选可导入", "Select All")}
              </button>
            )}
            <button
              type="button"
              disabled={loading}
              onClick={() => void loadPreview()}
              className="rw-btn py-1 px-2.5 text-caption"
            >
              <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
              {tr("重新扫描", "Rescan")}
            </button>
          </div>
        </div>

        {loading ? (
          <div className="py-10 text-center text-footnote text-[var(--text-muted)]">
            {tr("正在解析本机 ~/.ssh/config ...", "Parsing local ~/.ssh/config ...")}
          </div>
        ) : items.length === 0 ? (
          <div
            className="rounded-[var(--radius-md)] border p-6 text-center space-y-1.5"
            style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
          >
            <div className="text-body-sm font-medium text-[var(--text-primary)]">
              {tr("未发现可导入的 SSH 主机配置", "No Importable SSH Hosts Found")}
            </div>
            <div className="text-footnote text-[var(--text-muted)]">
              {tr(
                "请确认本机 ~/.ssh/config 文件存在且包含具体的 Host 块（浏览器预览模式无法读取本机文件）。",
                "Ensure ~/.ssh/config exists with concrete Host blocks (browser preview cannot read local files)."
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-1.5">
            {items.map((item) => {
              const checked = selected.has(item.alias);
              return (
                <label
                  key={item.alias}
                  className={`rounded-[var(--radius-sm)] border px-3 py-2.5 flex items-center justify-between gap-3 transition-colors ${
                    item.alreadyExists ? "opacity-60 cursor-default" : "cursor-pointer hover:bg-[var(--bg-hover)]"
                  }`}
                  style={{
                    backgroundColor: checked ? "var(--bg-selected)" : "var(--bg-inset)",
                    borderColor: checked ? "var(--border-default)" : "var(--border-subtle)",
                  }}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <input
                      type="checkbox"
                      disabled={item.alreadyExists}
                      checked={checked}
                      onChange={() => toggle(item.alias)}
                      className="shrink-0"
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-body-sm font-semibold text-[var(--text-primary)] truncate">
                          {item.alias}
                        </span>
                        {item.proxyJump && (
                          <span
                            className="rw-badge text-micro font-mono-code"
                            style={{ backgroundColor: "var(--accent-cyan-soft)", color: "var(--accent-cyan)" }}
                          >
                            Jump: {item.proxyJump}
                          </span>
                        )}
                      </div>
                      <div className="text-caption font-mono-code tabular-nums text-[var(--text-muted)] truncate">
                        {item.user}@{item.hostname}:{item.port}
                        {item.identityFile ? ` · ${item.identityFile}` : ""}
                      </div>
                    </div>
                  </div>
                  {item.alreadyExists && (
                    <span
                      className="rw-badge text-micro shrink-0"
                      style={{ backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }}
                    >
                      <CheckCircle2 className="w-3 h-3" />
                      {tr("已存在", "Exists")}
                    </span>
                  )}
                </label>
              );
            })}
          </div>
        )}
      </div>

      <div
        className="px-5 py-3 border-t flex items-center justify-between gap-3 shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <span className="text-caption font-mono-code tabular-nums text-[var(--text-muted)]">
          {tr(`已选 ${selected.size} 台`, `${selected.size} selected`)}
        </span>
        <div className="flex items-center gap-2">
          <button type="button" onClick={onClose} className="rw-btn">
            {tr("取消", "Cancel")}
          </button>
          <button
            type="button"
            disabled={applying || selected.size === 0}
            onClick={() => void handleApply()}
            className="rw-btn rw-btn-primary"
          >
            <Upload className="w-3.5 h-3.5" />
            {applying ? tr("导入中...", "Importing...") : tr(`导入所选 (${selected.size})`, `Import (${selected.size})`)}
          </button>
        </div>
      </div>
    </dialog>
  );
}
