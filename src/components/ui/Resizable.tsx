import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useI18n } from "@/lib/i18n";

export interface ResizableProps {
  orientation: "vertical" | "horizontal";
  value: number;
  min: number;
  max: number;
  defaultValue?: number;
  /** Set to -1 when dragging right/down should shrink the panel (e.g. right-side drawer). */
  direction?: 1 | -1;
  onChange: (next: number) => void;
  ariaLabel?: string;
  className?: string;
}

export function Resizable({
  orientation,
  value,
  min,
  max,
  defaultValue,
  direction = 1,
  onChange,
  ariaLabel,
  className = "",
}: ResizableProps) {
  const { tr } = useI18n();
  const [dragging, setDragging] = useState(false);
  const startPosRef = useRef(0);
  const startValRef = useRef(value);

  const clamp = (n: number) => Math.min(max, Math.max(min, n));

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    (e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId);
    setDragging(true);
    startPosRef.current = orientation === "vertical" ? e.clientX : e.clientY;
    startValRef.current = value;
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    const cur = orientation === "vertical" ? e.clientX : e.clientY;
    const delta = (cur - startPosRef.current) * direction;
    onChange(clamp(startValRef.current + delta));
  };

  const endDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    try {
      (e.currentTarget as HTMLDivElement).releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    setDragging(false);
  };

  return (
    <div
      role="separator"
      aria-orientation={orientation}
      aria-label={ariaLabel ?? tr("调整面板大小", "Resize panel")}
      aria-valuenow={Math.round(value)}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      data-orientation={orientation}
      data-dragging={dragging ? "true" : undefined}
      className={`rw-resizer ${className}`.trim()}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={() => {
        if (defaultValue !== undefined) onChange(clamp(defaultValue));
      }}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 32 : 12;
        if (
          (orientation === "vertical" && e.key === "ArrowLeft") ||
          (orientation === "horizontal" && e.key === "ArrowUp")
        ) {
          e.preventDefault();
          onChange(clamp(value - step * direction));
        } else if (
          (orientation === "vertical" && e.key === "ArrowRight") ||
          (orientation === "horizontal" && e.key === "ArrowDown")
        ) {
          e.preventDefault();
          onChange(clamp(value + step * direction));
        }
      }}
    />
  );
}
