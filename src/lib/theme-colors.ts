import type { ITheme } from "@xterm/xterm";
import type { ThemePresetId } from "@/types/riffwave";

let canvasCtx: CanvasRenderingContext2D | null | undefined;

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function toHex2(n: number): string {
  return clampByte(n).toString(16).padStart(2, "0");
}

function parseColorViaCanvas(raw: string): string | null {
  if (typeof document === "undefined") return null;
  if (canvasCtx === undefined) {
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      canvasCtx = canvas.getContext("2d", { willReadFrequently: true });
    } catch {
      canvasCtx = null;
    }
  }
  if (!canvasCtx) return null;
  try {
    canvasCtx.clearRect(0, 0, 1, 1);
    canvasCtx.fillStyle = "rgba(0,0,0,0)";
    canvasCtx.fillStyle = raw;
    canvasCtx.fillRect(0, 0, 1, 1);
    const data = canvasCtx.getImageData(0, 0, 1, 1).data;
    const [r, g, b, a] = data;
    if (a === 0 && raw.toLowerCase() !== "transparent" && !raw.includes("0)")) {
      return null;
    }
    if (a >= 255) return `#${toHex2(r)}${toHex2(g)}${toHex2(b)}`;
    return `#${toHex2(r)}${toHex2(g)}${toHex2(b)}${toHex2(a)}`;
  } catch {
    return null;
  }
}

/**
 * Converts CSS #RGB / #RGBA / #RRGGBB / #RRGGBBAA / rgb() / rgba() (comma or space/slash)
 * and complex CSS color functions (color-mix(), oklch(), etc.) into #RRGGBB or #RRGGBBAA
 * because Monaco's defineTheme and xterm reject non-hex strings.
 */
export function resolveCssColorToHex(raw: string | undefined, fallback: string): string {
  const s = (raw ?? "").trim();
  if (!s) return fallback;
  if (/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(s)) return s;
  if (/^#[0-9a-fA-F]{3}$/.test(s)) {
    return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  }
  if (/^#[0-9a-fA-F]{4}$/.test(s)) {
    return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}${s[4]}${s[4]}`;
  }
  const rgbaComma = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i);
  if (rgbaComma) {
    const r = Number(rgbaComma[1]);
    const g = Number(rgbaComma[2]);
    const b = Number(rgbaComma[3]);
    const a = rgbaComma[4] !== undefined ? Number(rgbaComma[4]) : 1;
    if (a >= 0.999) return `#${toHex2(r)}${toHex2(g)}${toHex2(b)}`;
    return `#${toHex2(r)}${toHex2(g)}${toHex2(b)}${toHex2(a * 255)}`;
  }
  const rgbaSpace = s.match(/^rgba?\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/i);
  if (rgbaSpace) {
    const r = Number(rgbaSpace[1]);
    const g = Number(rgbaSpace[2]);
    const b = Number(rgbaSpace[3]);
    let a = 1;
    if (rgbaSpace[4] !== undefined) {
      a = rgbaSpace[4].endsWith("%") ? Number(rgbaSpace[4].slice(0, -1)) / 100 : Number(rgbaSpace[4]);
    }
    if (a >= 0.999) return `#${toHex2(r)}${toHex2(g)}${toHex2(b)}`;
    return `#${toHex2(r)}${toHex2(g)}${toHex2(b)}${toHex2(a * 255)}`;
  }
  return parseColorViaCanvas(s) ?? fallback;
}

export function toHexColor(raw: string | undefined, fallback: string): string {
  return resolveCssColorToHex(raw, fallback);
}

export function hexLuminance(hex: string): number | null {
  const m = hex.trim().match(/^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})/);
  if (!m) return null;
  const r = parseInt(m[1], 16) / 255;
  const g = parseInt(m[2], 16) / 255;
  const b = parseInt(m[3], 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function hexAlpha(hex: string): number {
  const m = hex.trim().match(/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})$/);
  if (!m) return 1;
  return parseInt(m[1], 16) / 255;
}

export function readCssVar(name: string, fallback: string): string {
  if (typeof document === "undefined") return fallback;
  const val = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return val || fallback;
}

export function resolveComputedMonoFont(): string {
  const val = readCssVar("--font-mono", `"JetBrains Mono", "Cascadia Code", Consolas, monospace`);
  return val || `"JetBrains Mono", "Cascadia Code", Consolas, monospace`;
}

export function buildXtermTheme(mode: "dark" | "light", preset?: ThemePresetId): ITheme {
  const effectivePreset: ThemePresetId | undefined =
    preset ??
    (typeof document !== "undefined"
      ? (document.documentElement.getAttribute("data-theme-preset") as ThemePresetId | null) ?? undefined
      : undefined);

  const fallbackDark = mode === "dark";
  const bg = resolveCssColorToHex(
    readCssVar("--code-bg", fallbackDark ? "#0d0e11" : "#faf9f5"),
    fallbackDark ? "#0d0e11" : "#faf9f5"
  );
  const bgLum = hexLuminance(bg);
  // Determine actual terminal surface polarity from --code-bg luminance so presets like
  // Porcelain (light chrome, dark #111113 code/terminal surface) stay crisp and readable.
  const surfaceIsDark = bgLum !== null ? bgLum < 0.45 : fallbackDark;

  const fg = resolveCssColorToHex(
    readCssVar("--code-text", surfaceIsDark ? "#e6e8ec" : "#22211d"),
    surfaceIsDark ? "#e6e8ec" : "#22211d"
  );
  const rawAccent = resolveCssColorToHex(readCssVar("--accent-primary", "#e56b24"), "#e56b24");
  const cyan = resolveCssColorToHex(
    readCssVar("--accent-cyan", surfaceIsDark ? "#58a6ff" : "#2a6ea6"),
    surfaceIsDark ? "#58a6ff" : "#2a6ea6"
  );
  const ok = resolveCssColorToHex(
    readCssVar("--status-ok", surfaceIsDark ? "#34c77b" : "#247854"),
    surfaceIsDark ? "#34c77b" : "#247854"
  );
  const warn = resolveCssColorToHex(
    readCssVar("--status-warn", surfaceIsDark ? "#e5a534" : "#b67218"),
    surfaceIsDark ? "#e5a534" : "#b67218"
  );
  const err = resolveCssColorToHex(
    readCssVar("--status-err", surfaceIsDark ? "#ef6461" : "#b83333"),
    surfaceIsDark ? "#ef6461" : "#b83333"
  );
  const kw = resolveCssColorToHex(
    readCssVar("--syn-kw", surfaceIsDark ? "#c792ea" : "#8b3e82"),
    surfaceIsDark ? "#c792ea" : "#8b3e82"
  );
  const muted = resolveCssColorToHex(
    readCssVar("--text-muted", surfaceIsDark ? "#727885" : "#76736a"),
    surfaceIsDark ? "#727885" : "#76736a"
  );
  const rawSelection = resolveCssColorToHex(
    readCssVar("--accent-primary-soft", surfaceIsDark ? "#e56b2440" : "#c85a3230"),
    surfaceIsDark ? "#e56b2440" : "#c85a3230"
  );

  // Guard cursor contrast (e.g. Porcelain uses #171717 accent on #111113 dark terminal bg)
  const accentLum = hexLuminance(rawAccent);
  let cursor = rawAccent;
  if (surfaceIsDark && accentLum !== null && accentLum < 0.25) {
    cursor = effectivePreset === "porcelain" ? "#60a5fa" : cyan;
  } else if (!surfaceIsDark && accentLum !== null && accentLum > 0.78) {
    cursor = fg;
  }

  // Guard selection contrast on both light and dark terminal surfaces
  const selLum = hexLuminance(rawSelection);
  const selAlpha = hexAlpha(rawSelection);
  let selection = rawSelection;
  if (effectivePreset === "porcelain") {
    selection = surfaceIsDark ? "#60a5fa44" : "#0070f32b";
  } else if (surfaceIsDark && selLum !== null && selLum < 0.2 && selAlpha < 0.35) {
    selection = "#60a5fa44";
  } else if (!surfaceIsDark && selLum !== null && selLum > 0.85 && selAlpha < 0.35) {
    selection = "#2a6ea630";
  }

  const brightBlack = effectivePreset === "porcelain" && surfaceIsDark ? "#9ca3af" : muted;

  return {
    background: bg,
    foreground: fg,
    cursor,
    cursorAccent: bg,
    selectionBackground: selection,
    black: surfaceIsDark ? "#1a1c22" : "#2b2924",
    red: err,
    green: ok,
    yellow: warn,
    blue: cyan,
    magenta: kw,
    cyan,
    white: surfaceIsDark ? "#d8dce3" : "#e5e3db",
    brightBlack,
    brightRed: err,
    brightGreen: ok,
    brightYellow: warn,
    brightBlue: cyan,
    brightMagenta: kw,
    brightCyan: cyan,
    brightWhite: surfaceIsDark ? "#f4f5f7" : "#1e1d1a",
  };
}
