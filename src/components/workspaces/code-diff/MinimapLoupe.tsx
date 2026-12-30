import { useMemo } from "react";
import { Search } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { tokenizeDocument } from "@/lib/syntax";
import { sanitizeTokenClass } from "./types";

export { computeMinimapHoverLine, type MinimapHoverMathInput, type MinimapHoverResult } from "./minimapHover";

export interface MinimapLoupeProps {
  targetLine: number;
  startLine: number;
  endLine: number;
  lines: string[];
  language: string;
  symbolName: string | null;
  anchorY: number;
  containerHeight: number;
  minimapWidth: number;
  fontSize: number;
}

const LOUPE_LINE_HEIGHT_PX = 20;
const LOUPE_HEADER_HEIGHT_PX = 28;
const LOUPE_BODY_PAD_Y_PX = 12;

export function MinimapLoupe({
  targetLine,
  startLine,
  endLine,
  lines,
  language,
  symbolName,
  anchorY,
  containerHeight,
  minimapWidth,
  fontSize,
}: MinimapLoupeProps) {
  const { tr } = useI18n();
  const tokenized = useMemo(() => {
    const joined = lines.map((l) => (l.length > 260 ? `${l.slice(0, 260)}…` : l)).join("\n");
    return tokenizeDocument(joined, language);
  }, [language, lines]);

  const safeMinimapW = Math.max(56, Math.round(minimapWidth));
  const cardHeight =
    LOUPE_HEADER_HEIGHT_PX + LOUPE_BODY_PAD_Y_PX + lines.length * LOUPE_LINE_HEIGHT_PX;
  const maxTop = Math.max(8, containerHeight - cardHeight - 8);
  const cardTop = Math.min(maxTop, Math.max(8, Math.round(anchorY - cardHeight / 2)));
  const pointerOffsetY = Math.min(cardHeight - 12, Math.max(12, Math.round(anchorY - cardTop)));
  const lineDigits = String(endLine).length;
  const loupeFontSize = Math.min(15, Math.max(12, fontSize));

  return (
    <>
      {/* Subtle horizontal crosshair bar on the minimap marking the exact hovered line */}
      <div
        aria-hidden="true"
        className="pointer-events-none select-none absolute z-30"
        style={{
          top: 0,
          right: 0,
          width: `${safeMinimapW}px`,
          height: "2px",
          transform: `translate3d(0, ${Math.max(0, Math.round(anchorY) - 1)}px, 0)`,
          backgroundColor: "var(--accent-primary)",
          opacity: 0.72,
        }}
      />

      {/* Floating Magnifier Code Preview Card */}
      <div
        aria-hidden="true"
        className="pointer-events-none select-none absolute z-30"
        style={{
          top: 0,
          right: `${safeMinimapW + 12}px`,
          transform: `translate3d(0, ${cardTop}px, 0)`,
          width: `min(540px, calc(100% - ${safeMinimapW + 32}px))`,
        }}
      >
        {/* Connector caret pointing to the exact hovered spot on the minimap */}
        <div
          className="absolute -right-[5px] w-2.5 h-2.5 rotate-45 border-t border-r"
          style={{
            top: `${pointerOffsetY - 5}px`,
            backgroundColor: "var(--bg-canvas)",
            borderColor: "var(--border-strong)",
          }}
        />

        <div
          className="relative rounded-[var(--radius-md)] border overflow-hidden"
          style={{
            backgroundColor: "var(--bg-canvas)",
            borderColor: "var(--border-strong)",
            boxShadow: "var(--shadow-popover)",
          }}
        >
          {/* Header: Line Position + Enclosing Symbol */}
          <div
            className="h-[28px] px-2.5 border-b flex items-center justify-between gap-2 text-caption"
            style={{
              backgroundColor: "var(--bg-panel)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <div className="flex items-center gap-1.5 min-w-0">
              <Search className="w-3 h-3 text-[var(--accent-primary)] shrink-0" />
              <span className="font-mono-code font-semibold text-[var(--accent-primary)] tabular-nums shrink-0">
                L{targetLine}
              </span>
              <span className="font-mono-code text-micro text-[var(--text-muted)] tabular-nums shrink-0">
                ({startLine}–{endLine})
              </span>
              {symbolName && (
                <span className="font-mono-code text-micro text-[var(--text-secondary)] truncate ml-1">
                  · {symbolName}
                </span>
              )}
            </div>
            <span className="text-micro text-[var(--text-muted)] shrink-0">{tr("点击定位", "Click to jump")}</span>
          </div>

          {/* Zoomed Syntax-Highlighted Code Window */}
          <div
            className="py-1.5 font-mono-code overflow-hidden"
            style={{
              fontSize: `${loupeFontSize}px`,
              lineHeight: `${LOUPE_LINE_HEIGHT_PX}px`,
              color: "var(--code-text)",
            }}
          >
            {lines.map((rawLine, idx) => {
              const lineNo = startLine + idx;
              const isTarget = lineNo === targetLine;
              const toks = tokenized[idx];
              return (
                <div
                  key={lineNo}
                  className="flex items-baseline pr-3 overflow-hidden"
                  style={{
                    height: `${LOUPE_LINE_HEIGHT_PX}px`,
                    backgroundColor: isTarget ? "var(--accent-primary-soft)" : "transparent",
                    boxShadow: isTarget ? "inset 2px 0 0 var(--accent-primary)" : undefined,
                  }}
                >
                  <span
                    className="shrink-0 text-right pr-3 pl-2.5 tabular-nums"
                    style={{
                      minWidth: `${Math.max(3, lineDigits) + 2.5}ch`,
                      color: isTarget ? "var(--accent-primary)" : "var(--text-muted)",
                      fontWeight: isTarget ? 600 : 400,
                      fontSize: `${Math.max(11, loupeFontSize - 1)}px`,
                    }}
                  >
                    {lineNo}
                  </span>
                  <span className="whitespace-pre truncate flex-1 min-w-0">
                    {!rawLine ? (
                      "\u00A0"
                    ) : toks && toks.length > 0 ? (
                      toks.map((tok, ti) => (
                        <span key={ti} className={sanitizeTokenClass(tok.cls)}>
                          {tok.text}
                        </span>
                      ))
                    ) : (
                      rawLine
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </>
  );
}
