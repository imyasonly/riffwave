import { useEffect, useRef, type ReactNode } from "react";

export function HighlightedText({
  text,
  indices,
}: {
  text: string;
  indices?: number[];
}) {
  if (!indices || indices.length === 0) return <>{text}</>;
  const hitSet = new Set(indices);
  const parts: ReactNode[] = [];
  let buf = "";
  let inHit = false;

  const flush = (key: number) => {
    if (!buf) return;
    parts.push(
      inHit ? (
        <mark key={key} className="rw-match">
          {buf}
        </mark>
      ) : (
        <span key={key}>{buf}</span>
      )
    );
    buf = "";
  };

  for (let i = 0; i < text.length; i++) {
    const isHit = hitSet.has(i);
    if (i === 0) {
      inHit = isHit;
      buf = text[i];
    } else if (isHit === inHit) {
      buf += text[i];
    } else {
      flush(i);
      inHit = isHit;
      buf = text[i];
    }
  }
  flush(text.length);
  return <>{parts}</>;
}

export interface ListBoxItemData {
  id: string;
  group?: string;
}

export interface ListBoxProps<T extends ListBoxItemData> {
  items: readonly T[];
  selectedIndex: number;
  onSelectIndex: (idx: number) => void;
  onActivate: (item: T) => void;
  renderItem: (item: T, opts: { selected: boolean; index: number }) => ReactNode;
  empty?: ReactNode;
  ariaLabel?: string;
  idPrefix?: string;
  className?: string;
}

export function ListBox<T extends ListBoxItemData>({
  items,
  selectedIndex,
  onSelectIndex,
  onActivate,
  renderItem,
  empty,
  ariaLabel,
  idPrefix = "rw-lb",
  className = "",
}: ListBoxProps<T>) {
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    const el = itemRefs.current[selectedIndex];
    if (el) {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [selectedIndex, items.length]);

  const activeId = items[selectedIndex] ? `${idPrefix}-${items[selectedIndex].id}` : undefined;

  return (
    <div
      role="listbox"
      aria-label={ariaLabel}
      aria-activedescendant={activeId}
      className={`space-y-0.5 ${className}`.trim()}
    >
      {items.map((item, idx) => {
        const prevGroup = idx > 0 ? items[idx - 1].group : undefined;
        const showGroup = Boolean(item.group && item.group !== prevGroup);
        const selected = idx === selectedIndex;
        return (
          <div key={item.id}>
            {showGroup && (
              <div className="px-2.5 pt-2 pb-1 text-caption font-semibold text-[var(--text-muted)]">
                {item.group}
              </div>
            )}
            <button
              ref={(el) => {
                itemRefs.current[idx] = el;
              }}
              id={`${idPrefix}-${item.id}`}
              type="button"
              role="option"
              aria-selected={selected}
              data-selected={selected ? "true" : undefined}
              className="rw-listbox-item"
              onMouseEnter={() => onSelectIndex(idx)}
              onClick={() => onActivate(item)}
            >
              {renderItem(item, { selected, index: idx })}
            </button>
          </div>
        );
      })}
      {items.length === 0 && empty}
    </div>
  );
}
