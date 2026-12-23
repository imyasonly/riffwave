import { useEffect, useRef, useState } from "react";
import { Eye, EyeOff, KeyRound, Lock, Server, Trash2, X } from "lucide-react";
import type { HostProfileDto } from "@/types/riffwave";

interface HostEditorModalProps {
  open: boolean;
  editingHost: HostProfileDto | null;
  onClose: () => void;
  onSave: (host: HostProfileDto) => Promise<void>;
  onDelete: (hostId: string) => Promise<void>;
}

export function HostEditorModal({
  open,
  editingHost,
  onClose,
  onSave,
  onDelete,
}: HostEditorModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);

  const [name, setName] = useState("");
  const [regionTag, setRegionTag] = useState("");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("22");
  const [username, setUsername] = useState("root");
  const [authKind, setAuthKind] = useState<"key" | "password">("key");
  const [keyPath, setKeyPath] = useState("~/.ssh/id_ed25519");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  const [errorMsg, setErrorMsg] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open) {
      if (editingHost) {
        setName(editingHost.name);
        setRegionTag(editingHost.regionTag ?? "");
        setHost(editingHost.host);
        setPort(String(editingHost.port || 22));
        setUsername(editingHost.username || "root");
        setAuthKind(editingHost.authKind);
        setKeyPath(editingHost.keyPath ?? "~/.ssh/id_ed25519");
        setPassword(editingHost.password ?? "");
      } else {
        setName("");
        setRegionTag("");
        setHost("");
        setPort("22");
        setUsername("root");
        setAuthKind("key");
        setKeyPath("~/.ssh/id_ed25519");
        setPassword("");
      }
      setShowPassword(false);
      setErrorMsg("");
      setConfirmDelete(false);
      if (!dialog.open) {
        dialog.showModal();
      }
      requestAnimationFrame(() => nameInputRef.current?.focus());
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open, editingHost]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg("");

    const trimmedName = name.trim();
    const trimmedHost = host.trim();
    const trimmedUser = username.trim() || "root";
    const parsedPort = Number.parseInt(port, 10);

    if (!trimmedName) {
      setErrorMsg("请填写服务器名称，方便在左侧列表中识别。");
      return;
    }
    if (!trimmedHost) {
      setErrorMsg("请填写远程主机 IP 地址或域名。");
      return;
    }
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setErrorMsg("SSH 端口号需为 1 – 65535 之间的整数。");
      return;
    }
    if (authKind === "key" && !keyPath.trim()) {
      setErrorMsg("请填写本机 SSH 私钥文件路径，例如 ~/.ssh/id_ed25519。");
      return;
    }
    if (authKind === "password" && !password && !editingHost?.password) {
      setErrorMsg("请输入 SSH 登录密码。");
      return;
    }

    const dto: HostProfileDto = {
      id: editingHost?.id ?? `host-${Date.now()}`,
      name: trimmedName,
      host: trimmedHost,
      port: parsedPort,
      username: trimmedUser,
      authKind,
      keyPath: authKind === "key" ? keyPath.trim() : undefined,
      password: authKind === "password" ? (password || editingHost?.password) : undefined,
      regionTag: regionTag.trim() || undefined,
      status: editingHost?.status ?? "offline",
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
    if (!editingHost) return;
    setDeleting(true);
    try {
      await onDelete(editingHost.id);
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
      className="rw-dialog w-[500px]"
      aria-labelledby="host-editor-title"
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
            <Server className="w-4 h-4 text-[var(--accent-primary)]" />
          </div>
          <div className="min-w-0">
            <h2 id="host-editor-title" className="text-body font-semibold text-[var(--text-primary)] m-0">
              {editingHost ? "编辑远程服务器" : "添加远程服务器 / VPS"}
            </h2>
            <p className="text-footnote text-[var(--text-muted)] m-0">
              通过纯 Rust russh 通道直连，配置仅存储在本机
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rw-btn rw-btn-ghost p-1.5"
          aria-label="关闭主机配置弹窗"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Form Body */}
      <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col min-h-0">
        <div className="p-5 space-y-4 overflow-y-auto rw-scroll">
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

          {/* Row 1: Name + Region Tag */}
          <div className="grid grid-cols-1 sm:grid-cols-[1.5fr_1fr] gap-3">
            <label className="space-y-1.5 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                服务器名称 <span className="text-[var(--status-err)]">*</span>
              </span>
              <input
                ref={nameInputRef}
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：新加坡生产主节点"
                className="rw-input w-full"
              />
            </label>

            <label className="space-y-1.5 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                区域 / 环境标签
              </span>
              <input
                type="text"
                value={regionTag}
                onChange={(e) => setRegionTag(e.target.value)}
                placeholder="例如：SG-Prod / HK"
                className="rw-input w-full font-mono-code"
              />
            </label>
          </div>

          {/* Row 2: Host + Port */}
          <div className="grid grid-cols-[1fr_104px] gap-3">
            <label className="space-y-1.5 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                主机地址（IP 或域名） <span className="text-[var(--status-err)]">*</span>
              </span>
              <input
                type="text"
                value={host}
                onChange={(e) => setHost(e.target.value)}
                placeholder="例如：203.0.113.10 或 prod.example.com"
                className="rw-input w-full font-mono-code"
              />
            </label>

            <label className="space-y-1.5 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                端口
              </span>
              <input
                type="number"
                min={1}
                max={65535}
                value={port}
                onChange={(e) => setPort(e.target.value)}
                className="rw-input w-full font-mono-code tabular-nums"
              />
            </label>
          </div>

          {/* Row 3: Username + Auth Kind */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="space-y-1.5 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                SSH 用户名
              </span>
              <input
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="root / ubuntu / deploy"
                className="rw-input w-full font-mono-code"
              />
            </label>

            <div className="space-y-1.5">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                认证方式
              </span>
              <div
                className="grid grid-cols-2 gap-1 p-0.5 rounded-[var(--radius-sm)] border"
                style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
              >
                <button
                  type="button"
                  onClick={() => setAuthKind("key")}
                  className="py-1.5 px-2 rounded-[var(--radius-xs)] text-footnote font-medium flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                  style={
                    authKind === "key"
                      ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)" }
                      : { color: "var(--text-muted)" }
                  }
                >
                  <KeyRound className="w-3.5 h-3.5" />
                  SSH 私钥
                </button>
                <button
                  type="button"
                  onClick={() => setAuthKind("password")}
                  className="py-1.5 px-2 rounded-[var(--radius-xs)] text-footnote font-medium flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                  style={
                    authKind === "password"
                      ? { backgroundColor: "var(--bg-selected)", color: "var(--text-primary)" }
                      : { color: "var(--text-muted)" }
                  }
                >
                  <Lock className="w-3.5 h-3.5" />
                  密码认证
                </button>
              </div>
            </div>
          </div>

          {/* Auth Detail Field */}
          {authKind === "key" ? (
            <label className="space-y-1.5 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                本机私钥路径
              </span>
              <input
                type="text"
                value={keyPath}
                onChange={(e) => setKeyPath(e.target.value)}
                placeholder="~/.ssh/id_ed25519"
                className="rw-input w-full font-mono-code"
              />
              <span className="text-caption text-[var(--text-muted)] block">
                支持 OpenSSH Ed25519 / RSA 私钥文件，建议使用无交互私钥或本机 ssh-agent。
              </span>
            </label>
          ) : (
            <label className="space-y-1.5 block">
              <span className="text-footnote font-medium text-[var(--text-secondary)] block">
                SSH 登录密码
              </span>
              <div className="relative">
                <input
                  type={showPassword ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={editingHost?.password ? "留空保持原密码，或输入新密码覆盖" : "输入远程服务器 SSH 登录密码"}
                  className="rw-input w-full pr-9 font-mono-code"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                  aria-label={showPassword ? "隐藏密码" : "显示密码"}
                >
                  {showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
            </label>
          )}
        </div>

        {/* Footer */}
        <div
          className="px-5 py-3 border-t flex items-center justify-between gap-3 shrink-0"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <div>
            {editingHost &&
              (confirmDelete ? (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={() => void handleConfirmDelete()}
                    className="rw-btn rw-btn-danger py-1 px-2.5 text-footnote"
                  >
                    {deleting ? "删除中..." : "确认删除主机"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(false)}
                    className="rw-btn rw-btn-ghost py-1 px-2 text-footnote"
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  className="rw-btn rw-btn-ghost text-[var(--status-err)] py-1 px-2 text-footnote"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  删除主机
                </button>
              ))}
          </div>

          <div className="flex items-center gap-2">
            <button type="button" onClick={onClose} className="rw-btn">
              取消
            </button>
            <button type="submit" disabled={saving} className="rw-btn rw-btn-primary">
              {saving ? "保存中..." : editingHost ? "保存修改" : "添加服务器"}
            </button>
          </div>
        </div>
      </form>
    </dialog>
  );
}
