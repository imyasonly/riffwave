import type { AppLanguage } from "@/lib/i18n-core";

export interface FontPreset {
  id: string;
  label: string;
  labelEn?: string;
  /** CSS font-family token value; null means follow theme preset, "custom" means user input. */
  family: string | null;
  /** Single primary family name used to probe OS installation. */
  probe?: string;
}

export function getFontPresetLabel(preset: FontPreset, lang: AppLanguage): string {
  return lang === "en" ? (preset.labelEn ?? preset.label) : preset.label;
}

export const UI_FONT_PRESETS: FontPreset[] = [
  { id: "theme", label: "跟随主题预设", labelEn: "Follow Theme Preset", family: null },
  {
    id: "system",
    label: "系统原生（SF / Segoe UI Variable）",
    labelEn: "System Native (SF / Segoe UI Variable)",
    family: `-apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI"`,
  },
  { id: "Inter", label: "Inter", family: `"Inter"`, probe: "Inter" },
  { id: "Plus Jakarta Sans", label: "Plus Jakarta Sans", family: `"Plus Jakarta Sans"`, probe: "Plus Jakarta Sans" },
  { id: "Geist", label: "Geist", family: `"Geist"`, probe: "Geist" },
  { id: "SF Pro Text", label: "SF Pro Text", family: `"SF Pro Text"`, probe: "SF Pro Text" },
  { id: "HarmonyOS Sans SC", label: "HarmonyOS Sans SC", family: `"HarmonyOS Sans SC"`, probe: "HarmonyOS Sans SC" },
  { id: "MiSans", label: "MiSans", family: `"MiSans"`, probe: "MiSans" },
  { id: "custom", label: "自定义字体...", labelEn: "Custom Font...", family: "custom" },
];

export const CJK_FONT_PRESETS: FontPreset[] = [
  {
    id: "system",
    label: "系统默认中文（苹方 / 雅黑）",
    labelEn: "System Default CJK (PingFang / YaHei)",
    family: `"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei"`,
  },
  { id: "PingFang SC", label: "苹方 (PingFang SC)", labelEn: "PingFang SC", family: `"PingFang SC"`, probe: "PingFang SC" },
  { id: "HarmonyOS Sans SC", label: "鸿蒙黑体 (HarmonyOS Sans SC)", labelEn: "HarmonyOS Sans SC", family: `"HarmonyOS Sans SC"`, probe: "HarmonyOS Sans SC" },
  { id: "MiSans", label: "MiSans", family: `"MiSans"`, probe: "MiSans" },
  { id: "Source Han Sans SC", label: "思源黑体 (Source Han Sans SC)", labelEn: "Source Han Sans SC", family: `"Source Han Sans SC"`, probe: "Source Han Sans SC" },
  { id: "Noto Sans SC", label: "Noto Sans SC", family: `"Noto Sans SC"`, probe: "Noto Sans SC" },
  { id: "Microsoft YaHei UI", label: "微软雅黑 UI (Microsoft YaHei UI)", labelEn: "Microsoft YaHei UI", family: `"Microsoft YaHei UI"`, probe: "Microsoft YaHei UI" },
  { id: "custom", label: "自定义中文字体...", labelEn: "Custom CJK Font...", family: "custom" },
];

export const CODE_FONT_PRESETS: FontPreset[] = [
  { id: "theme", label: "跟随主题预设", labelEn: "Follow Theme Preset", family: null },
  { id: "JetBrains Mono", label: "JetBrains Mono", family: `"JetBrains Mono"`, probe: "JetBrains Mono" },
  { id: "Cascadia Code", label: "Cascadia Code", family: `"Cascadia Code"`, probe: "Cascadia Code" },
  { id: "Fira Code", label: "Fira Code", family: `"Fira Code"`, probe: "Fira Code" },
  { id: "Maple Mono", label: "Maple Mono", family: `"Maple Mono"`, probe: "Maple Mono" },
  { id: "SF Mono", label: "SF Mono", family: `"SF Mono"`, probe: "SF Mono" },
  { id: "Menlo", label: "Menlo", family: `"Menlo"`, probe: "Menlo" },
  { id: "Consolas", label: "Consolas", family: `"Consolas"`, probe: "Consolas" },
  { id: "IBM Plex Mono", label: "IBM Plex Mono", family: `"IBM Plex Mono"`, probe: "IBM Plex Mono" },
  { id: "Geist Mono", label: "Geist Mono", family: `"Geist Mono"`, probe: "Geist Mono" },
  { id: "custom", label: "自定义等宽字体...", labelEn: "Custom Monospace Font...", family: "custom" },
];

export const DENSITY_SCALE = {
  compact: 0.92,
  standard: 1,
  comfortable: 1.08,
} as const;

export type UiDensity = keyof typeof DENSITY_SCALE;
export type AutoSaveMode = "off" | "afterDelay" | "onFocusChange" | "onWindowChange";
export type CodeFontWeight = 300 | 400 | 500;

export interface AppearancePrefsInput {
  uiFont: string;
  cjkFont: string;
  uiDensity: UiDensity;
  codeFont: string;
  codeFontSize: number;
  codeLineHeight: number;
  codeFontWeight: CodeFontWeight;
  codeLigatures: boolean;
}

const installCache = new Map<string, boolean>();
let measureCanvas: HTMLCanvasElement | null = null;

/**
 * Probes whether a font family is installed locally via canvas width comparison
 * against monospace, serif, and sans-serif fallbacks. Memoized.
 */
export function isFontInstalled(family: string): boolean {
  const key = family.trim().replace(/^["']|["']$/g, "");
  if (!key) return false;
  const cached = installCache.get(key);
  if (cached !== undefined) return cached;
  if (typeof document === "undefined") return true;

  try {
    if (!measureCanvas) measureCanvas = document.createElement("canvas");
    const ctx = measureCanvas.getContext("2d");
    if (!ctx) return true;
    const sample = "mmmmmmmmmmlli1230WW永中";
    const bases = ["monospace", "serif", "sans-serif"] as const;
    const installed = bases.some((base) => {
      ctx.font = `72px ${base}`;
      const baseWidth = ctx.measureText(sample).width;
      ctx.font = `72px "${key}", ${base}`;
      const testWidth = ctx.measureText(sample).width;
      return Math.abs(testWidth - baseWidth) > 0.5;
    });
    installCache.set(key, installed);
    return installed;
  } catch {
    return true;
  }
}

function quoteFamily(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.includes(",") || trimmed.startsWith("\"") || trimmed.startsWith("'")) {
    return trimmed;
  }
  return `"${trimmed}"`;
}

function resolveCjkStack(cjkFont: string): string {
  const preset = CJK_FONT_PRESETS.find((p) => p.id === cjkFont);
  if (preset && preset.family && preset.family !== "custom") {
    return `${preset.family}, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei"`;
  }
  if (cjkFont && cjkFont !== "system" && cjkFont !== "custom") {
    return `${quoteFamily(cjkFont)}, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei"`;
  }
  return `"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI"`;
}

export function applyAppearancePreferences(prefs: AppearancePrefsInput): void {
  const root = document.documentElement.style;
  const cjkStack = resolveCjkStack(prefs.cjkFont);

  if (prefs.uiFont && prefs.uiFont !== "theme" && prefs.uiFont !== "custom") {
    const preset = UI_FONT_PRESETS.find((p) => p.id === prefs.uiFont);
    const primary = preset?.family && preset.family !== "custom" ? preset.family : quoteFamily(prefs.uiFont);
    const stack = `${primary}, ${cjkStack}, sans-serif`;
    root.setProperty("--font-sans", stack);
    root.setProperty("--font-display", stack);
  } else if (prefs.cjkFont && prefs.cjkFont !== "system") {
    const stack = `"Inter", -apple-system, BlinkMacSystemFont, ${cjkStack}, sans-serif`;
    root.setProperty("--font-sans", stack);
    root.setProperty("--font-display", stack);
  } else {
    root.removeProperty("--font-sans");
    root.removeProperty("--font-display");
  }

  if (prefs.codeFont && prefs.codeFont !== "theme" && prefs.codeFont !== "custom") {
    const preset = CODE_FONT_PRESETS.find((p) => p.id === prefs.codeFont);
    const primary = preset?.family && preset.family !== "custom" ? preset.family : quoteFamily(prefs.codeFont);
    root.setProperty("--font-mono", `${primary}, ${cjkStack}, monospace`);
  } else {
    root.removeProperty("--font-mono");
  }

  root.setProperty("--code-font-size", `${prefs.codeFontSize}px`);
  root.setProperty("--code-line-height", String(prefs.codeLineHeight));
  root.setProperty("--code-font-weight", String(prefs.codeFontWeight));
  root.setProperty(
    "--code-ligatures",
    prefs.codeLigatures ? `"liga" 1, "calt" 1` : `"liga" 0, "calt" 0`
  );
  root.setProperty("--ui-scale", String(DENSITY_SCALE[prefs.uiDensity] ?? 1));
}
