import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

export interface SegmentedOption<T extends string> {
  id: T;
  label: ReactNode;
  disabled?: boolean;
}

export interface SegmentedControlProps<T extends string> {
  options: readonly SegmentedOption<T>[];
  value: T;
  onChange: (next: T) => void;
  ariaLabel?: string;
  className?: string;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  className = "",
}: SegmentedControlProps<T>) {
  const containerRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [thumb, setThumb] = useState<{ left: number; width: number } | null>(null);

  const activeIdx = Math.max(
    0,
    options.findIndex((o) => o.id === value)
  );

  const measure = useCallback(() => {
    const el = itemRefs.current[activeIdx];
    const container = containerRef.current;
    if (!el || !container) return;
    setThumb({ left: el.offsetLeft, width: el.offsetWidth });
  }, [activeIdx]);

  useLayoutEffect(() => {
    measure();
  }, [measure, options.length, value]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(container);
    return () => ro.disconnect();
  }, [measure]);

  const moveFocus = (delta: number) => {
    if (options.length === 0) return;
    let nextIdx = (activeIdx + delta + options.length) % options.length;
    let guard = 0;
    while (options[nextIdx]?.disabled && guard < options.length) {
      nextIdx = (nextIdx + delta + options.length) % options.length;
      guard++;
    }
    const target = options[nextIdx];
    if (target && !target.disabled) {
      onChange(target.id);
      itemRefs.current[nextIdx]?.focus();
    }
  };

  return (
    <div
      ref={containerRef}
      role="radiogroup"
      aria-label={ariaLabel}
      className={`rw-segmented ${className}`.trim()}
    >
      {thumb && (
        <span
          aria-hidden="true"
          className="rw-segmented-thumb"
          style={{
            transform: `translateX(${thumb.left}px)`,
            width: `${thumb.width}px`,
          }}
        />
      )}
      {options.map((opt, idx) => {
        const active = opt.id === value;
        return (
          <button
            key={opt.id}
            ref={(el) => {
              itemRefs.current[idx] = el;
            }}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={active ? 0 : -1}
            disabled={opt.disabled}
            data-active={active ? "true" : undefined}
            className="rw-segmented-item"
            onClick={() => onChange(opt.id)}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight" || e.key === "ArrowDown") {
                e.preventDefault();
                moveFocus(1);
              } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
                e.preventDefault();
                moveFocus(-1);
              }
            }}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
