import { useEffect, useRef, useState } from "react";
import { FileCode2, Save, X } from "lucide-react";

interface RemoteFileEditorModalProps {
  open: boolean;
  remotePath: string;
  initialContent: string;
  loading: boolean;
  onClose: () => void;
  onSave: (remotePath: string, content: string) => Promise<void>;
}

export function RemoteFileEditorModal({
  open,
  remotePath,
  initialContent,
  loading,
  onClose,
  onSave,
}: RemoteFileEditorModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [content, setContent] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      setContent(initialContent);
      setConfirmDiscard(false);
      setErrorMsg("");
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open, initialContent, remotePath]);

  const dirty = content !== initialContent;
  const lineCount = content ? content.split("\n").length : 0;

  const requestClose = () => {
    if (dirty && !confirmDiscard) {
      setConfirmDiscard(true);
      return;
    }
    setConfirmDiscard(false);
    onClose();
  };

  const handleSave = async () => {
    if (saving || loading) return;
    setSaving(true);
    setErrorMsg("");
    try {
      await onSave(remotePath, content);
      setConfirmDiscard(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="rw-dialog w-[780px] max-w-[94vw] h-[78vh]"
      aria-labelledby="remote-editor-title"
      onCancel={(e) => {
        e.preventDefault();
        requestClose();
      }}
    >
      <div
        className="px-5 py-3 border-b flex items-center justify-between gap-3 shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <FileCode2 className="w-4 h-4 text-[var(--accent-cyan)] shrink-0" />
          <h1
            id="remote-editor-title"
            className="text-body-sm font-mono-code font-semibold text-[var(--text-primary)] truncate m-0"
          >
            {remotePath}
          </h1>
          {dirty && (
            <span
              className="rw-badge text-micro shrink-0"
              style={{ backgroundColor: "var(--status-warn-soft)", color: "var(--status-warn)" }}
            >
              未保存
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={saving || loading || !dirty}
            onClick={() => void handleSave()}
            className="rw-btn rw-btn-primary py-1 px-3 text-footnote"
          >
            <Save className="w-3.5 h-3.5" />
            {saving ? "保存中..." : "保存 (Ctrl+S)"}
          </button>
          <button
            type="button"
            onClick={requestClose}
            className="rw-btn rw-btn-ghost p-1.5"
            aria-label="关闭远程编辑器"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {errorMsg && (
        <div
          className="px-5 py-2 border-b text-footnote shrink-0"
          style={{
            backgroundColor: "var(--status-err-soft)",
            borderColor: "var(--status-err)",
            color: "var(--status-err)",
          }}
        >
          {errorMsg}
        </div>
      )}

      <div className="flex-1 min-h-0 flex flex-col" style={{ backgroundColor: "var(--code-bg)" }}>
        {loading ? (
          <div className="flex-1 flex items-center justify-center text-footnote text-[var(--text-muted)]">
            正在读取远程文件内容...
          </div>
        ) : (
          <textarea
            value={content}
            onChange={(e) => {
              setContent(e.target.value);
              if (confirmDiscard) setConfirmDiscard(false);
            }}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
                e.preventDefault();
                void handleSave();
              } else if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
                e.preventDefault();
                const el = e.currentTarget;
                const start = el.selectionStart;
                const end = el.selectionEnd;
                const next = content.slice(0, start) + "  " + content.slice(end);
                setContent(next);
                if (confirmDiscard) setConfirmDiscard(false);
                requestAnimationFrame(() => {
                  el.selectionStart = el.selectionEnd = start + 2;
                });
              }
            }}
            spellCheck={false}
            className="flex-1 w-full h-full resize-none border-0 outline-none p-4 font-mono-code text-footnote leading-relaxed rw-scroll"
            style={{ backgroundColor: "var(--code-bg)", color: "var(--code-text)" }}
          />
        )}
      </div>

      <div
        className="px-5 py-2 border-t flex items-center justify-between gap-3 text-caption font-mono-code tabular-nums shrink-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)", color: "var(--text-muted)" }}
      >
        <span>
          UTF-8 · {lineCount} 行 · {content.length} 字符
        </span>
        {confirmDiscard ? (
          <div className="flex items-center gap-2 font-sans">
            <span className="text-[var(--status-warn)]">存在未保存修改，确定放弃并关闭？</span>
            <button type="button" onClick={onClose} className="rw-btn rw-btn-danger py-0.5 px-2 text-caption">
              放弃修改
            </button>
            <button type="button" onClick={() => setConfirmDiscard(false)} className="rw-btn py-0.5 px-2 text-caption">
              继续编辑
            </button>
          </div>
        ) : (
          <span className="font-sans">按 Ctrl+S 直接通过 SFTP 写回远程服务器</span>
        )}
      </div>
    </dialog>
  );
}
