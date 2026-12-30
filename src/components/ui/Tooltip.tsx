import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Kbd } from "./Kbd";

let lastTooltipClosedAt = 0;

export interface TooltipProps {
  label: string;
  shortcut?: string;
  side?: "top" | "bottom" | "left" | "right";
  delayMs?: number;
  children: ReactNode;
  className?: string;
}

export function Tooltip({
  label,
  shortcut,
  side = "top",
  delayMs = 500,
  children,
  className = "",
}: TooltipProps) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number } | null>(null);
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);
  const triggerRef = useRef<HTMLSpanElement>(null);
  const timerRef = useRef<number | null>(null);
  const tooltipId = useId();

  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const computePosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const gap = 8;
    const estWidth = Math.min(260, label.length * 10 + (shortcut ? 48 : 20));
    const estHeight = 28;

    let resolvedSide = side;
    if (side === "top" && rect.top < estHeight + gap + 4) resolvedSide = "bottom";
    if (side === "bottom" && window.innerHeight - rect.bottom < estHeight + gap + 4) resolvedSide = "top";
    if (side === "left" && rect.left < estWidth + gap + 4) resolvedSide = "right";
    if (side === "right" && window.innerWidth - rect.right < estWidth + gap + 4) resolvedSide = "left";

    let top = rect.top;
    let left = rect.left;
    if (resolvedSide === "top") {
      top = Math.max(6, rect.top - estHeight - gap);
      left = Math.min(
        window.innerWidth - estWidth - 8,
        Math.max(8, rect.left + rect.width / 2 - estWidth / 2)
      );
    } else if (resolvedSide === "bottom") {
      top = Math.min(window.innerHeight - estHeight - 6, rect.bottom + gap);
      left = Math.min(
        window.innerWidth - estWidth - 8,
        Math.max(8, rect.left + rect.width / 2 - estWidth / 2)
      );
    } else if (resolvedSide === "left") {
      top = Math.max(6, rect.top + rect.height / 2 - estHeight / 2);
      left = Math.max(8, rect.left - estWidth - gap);
    } else {
      top = Math.max(6, rect.top + rect.height / 2 - estHeight / 2);
      left = Math.min(window.innerWidth - estWidth - 8, rect.right + gap);
    }
    return { top, left };
  }, [label.length, shortcut, side]);

  const show = () => {
    clearTimer();
    const warm = Date.now() - lastTooltipClosedAt < 300;
    const wait = warm ? 0 : delayMs;
    timerRef.current = window.setTimeout(() => {
      const pos = computePosition();
      if (pos) {
        // Portal inside the nearest open <dialog> so tooltips stay visible above Top-Layer modals
        const parentDialog = triggerRef.current?.closest("dialog[open]") as HTMLElement | null;
        setPortalTarget(parentDialog ?? document.body);
        setCoords(pos);
        setOpen(true);
      }
    }, wait);
  };

  const hide = useCallback(() => {
    clearTimer();
    setOpen((prev) => {
      if (prev) lastTooltipClosedAt = Date.now();
      return false;
    });
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") hide();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, hide]);

  useEffect(() => clearTimer, []);

  return (
    <span
      ref={triggerRef}
      className={`inline-flex ${className}`.trim()}
      aria-describedby={open ? tooltipId : undefined}
      onMouseEnter={show}
      onMouseLeave={hide}
      onFocus={show}
      onBlur={hide}
      onPointerDown={hide}
    >
      {children}
      {open &&
        coords &&
        portalTarget &&
        createPortal(
          <span
            id={tooltipId}
            role="tooltip"
            className="rw-tooltip"
            style={{ top: coords.top, left: coords.left }}
          >
            <span>{label}</span>
            {shortcut && <Kbd>{shortcut}</Kbd>}
          </span>,
          portalTarget
        )}
    </span>
  );
}
