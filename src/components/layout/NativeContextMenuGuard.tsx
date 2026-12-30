import { useEffect, useRef, useState } from "react";
import { Copy } from "lucide-react";
import { useI18n } from "@/lib/i18n";

const NON_TEXT_INPUT_TYPES = new Set([
  "checkbox",
  "radio",
  "button",
  "submit",
  "reset",
  "range",
  "color",
  "file",
  "image",
  "hidden",
]);

function isEditableTextTarget(target: EventTarget | null): boolean {
  if (target instanceof HTMLTextAreaElement) {
    return !target.disabled;
  }
  if (target instanceof HTMLInputElement) {
    return !target.disabled && !NON_TEXT_INPUT_TYPES.has((target.type || "text").toLowerCase());
  }
  if (target instanceof HTMLElement && target.isContentEditable) {
    return true;
  }
  return false;
}

interface CopyMenuState {
  x: number;
  y: number;
  text: string;
}

export function NativeContextMenuGuard() {
  const { tr } = useI18n();
  const [copyMenu, setCopyMenu] = useState<CopyMenuState | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Bubble phase so component-level custom context menus run first and set e.defaultPrevented.
    const onContextMenu = (e: MouseEvent) => {
      if (e.defaultPrevented) {
        setCopyMenu(null);
        return;
      }
      if (import.meta.env.DEV && e.shiftKey) {
        setCopyMenu(null);
        return;
      }
      if (e.target instanceof Element && e.target.closest(".xterm")) {
        setCopyMenu(null);
        return;
      }
      if (isEditableTextTarget(e.target)) {
        setCopyMenu(null);
        return;
      }

      e.preventDefault();

      const hasOpenDialog = Boolean(document.querySelector("dialog[open]"));
      const selectedText = window.getSelection()?.toString() ?? "";
      if (!hasOpenDialog && selectedText.trim().length > 0) {
        setCopyMenu({
          x: Math.max(8, Math.min(e.clientX, window.innerWidth - 150)),
          y: Math.max(8, Math.min(e.clientY, window.innerHeight - 48)),
          text: selectedText,
        });
      } else {
        setCopyMenu(null);
      }
    };

    window.addEventListener("contextmenu", onContextMenu);
    return () => {
      window.removeEventListener("contextmenu", onContextMenu);
    };
  }, []);

  useEffect(() => {
    if (!copyMenu) return;

    const close = () => setCopyMenu(null);
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        close();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };

    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", close, true);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("blur", close);
    };
  }, [copyMenu]);

  if (!copyMenu) return null;

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={tr("文本操作", "Text actions")}
      className="fixed z-50 min-w-[136px] rounded-[var(--radius-sm)] border p-1 rw-popover"
      style={{
        left: copyMenu.x,
        top: copyMenu.y,
        backgroundColor: "var(--bg-elevated)",
        borderColor: "var(--border-default)",
        boxShadow: "var(--shadow-popover)",
      }}
    >
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          void navigator.clipboard?.writeText(copyMenu.text).catch(() => {});
          setCopyMenu(null);
        }}
        className="w-full px-2.5 py-1.5 rounded-[var(--radius-xs)] flex items-center justify-between gap-3 text-footnote text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
      >
        <span className="flex items-center gap-2">
          <Copy className="w-3.5 h-3.5 text-[var(--text-muted)]" />
          <span>{tr("复制", "Copy")}</span>
        </span>
        <span className="text-micro font-mono-code text-[var(--text-muted)]">Ctrl+C</span>
      </button>
    </div>
  );
}
