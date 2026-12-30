import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, Copy, ShieldCheck, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { HostKeyPromptPayload } from "@/types/riffwave";

interface HostKeyTrustModalProps {
  prompt: HostKeyPromptPayload | null;
  onCancel: () => void;
  onTrust: (prompt: HostKeyPromptPayload) => Promise<void>;
}

export function HostKeyTrustModal({ prompt, onCancel, onTrust }: HostKeyTrustModalProps) {
  const { tr } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const [trusting, setTrusting] = useState(false);
  const [copied, setCopied] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (prompt) {
      setErrorMsg("");
      setTrusting(false);
      if (!dialog.open) dialog.showModal();
      requestAnimationFrame(() => cancelBtnRef.current?.focus());
    } else if (dialog.open) {
      dialog.close();
    }
  }, [prompt]);

  const isChanged = prompt?.kind === "changed";

  const handleCopy = async () => {
    if (!prompt) return;
    try {
      await navigator.clipboard.writeText(prompt.fingerprint);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore
    }
  };

  const handleTrust = async () => {
    if (!prompt) return;
    setTrusting(true);
    setErrorMsg("");
    try {
      await onTrust(prompt);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setTrusting(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="rw-dialog w-[520px]"
      aria-labelledby="host-key-trust-title"
      onCancel={(e) => {
        e.preventDefault();
        onCancel();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onCancel();
      }}
    >
      <div
        className="px-5 py-3.5 border-b flex items-center justify-between gap-3 shrink-0"
        style={{
          backgroundColor: isChanged ? "var(--status-err-soft)" : "var(--bg-panel)",
          borderColor: isChanged ? "var(--status-err)" : "var(--border-subtle)",
        }}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <div
            className="w-8 h-8 rounded-[var(--radius-sm)] border flex items-center justify-center shrink-0"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: isChanged ? "var(--status-err)" : "var(--border-default)",
            }}
          >
            {isChanged ? (
              <AlertTriangle className="w-4 h-4 text-[var(--status-err)]" />
            ) : (
              <ShieldCheck className="w-4 h-4 text-[var(--accent-primary)]" />
            )}
          </div>
          <div className="min-w-0">
            <h1
              id="host-key-trust-title"
              className="text-body font-semibold m-0"
              style={{ color: isChanged ? "var(--status-err)" : "var(--text-primary)" }}
            >
              {isChanged
                ? tr("警告：远程主机密钥已变更", "Warning: Remote Host Key Changed")
                : tr("首次连接主机密钥确认", "Verify Host Key")}
            </h1>
            {prompt && (
              <p className="text-footnote font-mono-code tabular-nums text-[var(--text-muted)] m-0">
                {prompt.host}:{prompt.port} · {prompt.algorithm}
              </p>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={onCancel}
          className="rw-btn rw-btn-ghost p-1.5"
          aria-label={tr("关闭主机密钥确认窗口", "Close host key verification dialog")}
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {prompt && (
        <div className="p-5 space-y-4">
          <p className="text-body-sm text-[var(--text-secondary)] leading-relaxed m-0">
            {isChanged
              ? tr(
                  "服务器当前提供的 SSH 公钥与本地 known_hosts 中保存的记录不一致。这可能是服务器重装了系统，也可能存在中间人劫持风险。请核对指纹后再决定是否替换。",
                  "The SSH public key presented by this server differs from the record in your local known_hosts. This may mean the server was reinstalled, or could indicate a man-in-the-middle attack. Verify the fingerprint before replacing it."
                )
              : tr(
                  "这是你第一次连接该服务器，本地 known_hosts 尚无其公钥记录。确认指纹无误后，RiffWave 将会记住该主机密钥以便后续自动校验。",
                  "This is your first time connecting to this server and no public key is recorded in local known_hosts. Once verified, RiffWave will remember this host key for future connections."
                )}
          </p>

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

          <div className="space-y-2.5">
            {isChanged && prompt.expectedFingerprint && (
              <div
                className="rounded-[var(--radius-sm)] border px-3.5 py-2.5 space-y-1"
                style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
              >
                <div className="text-caption text-[var(--text-muted)]">
                  {tr("本地已保存指纹（旧）", "Saved Local Fingerprint (Old)")}
                </div>
                <code className="text-footnote font-mono-code text-[var(--text-secondary)] break-all selectable">
                  {prompt.expectedFingerprint}
                </code>
              </div>
            )}

            <div
              className="rounded-[var(--radius-sm)] border px-3.5 py-2.5 flex items-start justify-between gap-3"
              style={{
                backgroundColor: isChanged ? "var(--status-err-soft)" : "var(--bg-inset)",
                borderColor: isChanged ? "var(--status-err)" : "var(--border-default)",
              }}
            >
              <div className="min-w-0 space-y-1">
                <div className="text-caption text-[var(--text-muted)]">
                  {isChanged
                    ? tr("服务器当前指纹（新）", "Current Server Fingerprint (New)")
                    : tr("SHA-256 指纹", "SHA-256 Fingerprint")}
                </div>
                <code
                  className="text-footnote font-mono-code font-medium break-all selectable"
                  style={{ color: isChanged ? "var(--status-err)" : "var(--text-primary)" }}
                >
                  {prompt.fingerprint}
                </code>
              </div>
              <button
                type="button"
                onClick={() => void handleCopy()}
                className="rw-btn rw-btn-ghost p-1.5 shrink-0"
                title={tr("复制指纹", "Copy fingerprint")}
                aria-label={tr("复制指纹", "Copy fingerprint")}
              >
                {copied ? (
                  <Check className="w-3.5 h-3.5 text-[var(--status-ok)]" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
              </button>
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button ref={cancelBtnRef} type="button" onClick={onCancel} className="rw-btn">
              {tr("取消连接", "Cancel")}
            </button>
            <button
              type="button"
              disabled={trusting}
              onClick={() => void handleTrust()}
              className={`rw-btn ${isChanged ? "rw-btn-danger" : "rw-btn-primary"}`}
            >
              {trusting
                ? tr("保存并重连中...", "Saving & reconnecting...")
                : isChanged
                  ? tr("确认替换并继续连接", "Replace & Connect")
                  : tr("信任指纹并继续", "Trust & Connect")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
