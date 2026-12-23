import * as monaco from "monaco-editor";
import { loader } from "@monaco-editor/react";
import editorWorker from "monaco-editor/editor/editor.worker?worker";
import cssWorker from "monaco-editor/language/css/css.worker?worker";
import htmlWorker from "monaco-editor/language/html/html.worker?worker";
import jsonWorker from "monaco-editor/language/json/json.worker?worker";
import tsWorker from "monaco-editor/language/typescript/ts.worker?worker";

let initialized = false;

export function initMonaco(): typeof monaco {
  if (initialized) return monaco;
  initialized = true;

  const globalSelf = self as typeof globalThis & {
    MonacoEnvironment?: {
      getWorker: (_workerId: string, label: string) => Worker;
    };
  };

  globalSelf.MonacoEnvironment = {
    getWorker(_workerId: string, label: string) {
      if (label === "json") return new jsonWorker();
      if (label === "css" || label === "scss" || label === "less") return new cssWorker();
      if (label === "html" || label === "handlebars" || label === "razor") return new htmlWorker();
      if (label === "typescript" || label === "javascript") return new tsWorker();
      return new editorWorker();
    },
  };

  loader.config({ monaco });
  return monaco;
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function toHex2(n: number): string {
  return clampByte(n).toString(16).padStart(2, "0");
}

/**
 * Converts CSS #RGB / #RRGGBB / #RRGGBBAA / rgb() / rgba() values into #RRGGBB or #RRGGBBAA
 * because Monaco's defineTheme rejects rgb()/rgba() strings.
 */
export function toHexColor(raw: string | undefined, fallback: string): string {
  const s = (raw ?? "").trim();
  if (!s) return fallback;
  if (/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(s)) return s;
  if (/^#[0-9a-fA-F]{3}$/.test(s)) {
    return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  }
  const rgba = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i);
  if (rgba) {
    const r = Number(rgba[1]);
    const g = Number(rgba[2]);
    const b = Number(rgba[3]);
    const a = rgba[4] !== undefined ? Number(rgba[4]) : 1;
    if (a >= 0.999) return `#${toHex2(r)}${toHex2(g)}${toHex2(b)}`;
    return `#${toHex2(r)}${toHex2(g)}${toHex2(b)}${toHex2(a * 255)}`;
  }
  return fallback;
}

function cssVar(name: string, fallback: string): string {
  if (typeof document === "undefined") return fallback;
  const val = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return val || fallback;
}

function tokenHex(name: string, fallback: string): string {
  return toHexColor(cssVar(name, fallback), fallback).replace(/^#/, "");
}

export function syncMonacoTheme(mode: "dark" | "light"): void {
  const m = initMonaco();
  const isDark = mode === "dark";

  const bgCanvas = toHexColor(cssVar("--bg-canvas", isDark ? "#0b0c0e" : "#ffffff"), isDark ? "#0b0c0e" : "#ffffff");
  const bgPanel = toHexColor(cssVar("--bg-panel", isDark ? "#111215" : "#fafafa"), isDark ? "#111215" : "#fafafa");
  const bgElevated = toHexColor(cssVar("--bg-elevated", isDark ? "#17191e" : "#ffffff"), isDark ? "#17191e" : "#ffffff");
  const bgHover = toHexColor(cssVar("--bg-hover", isDark ? "#1d2026" : "#f0f0f2"), isDark ? "#1d2026" : "#f0f0f2");
  const borderSubtle = toHexColor(cssVar("--border-subtle", isDark ? "#22242a" : "#e6e6e9"), isDark ? "#22242a" : "#e6e6e9");
  const borderDefault = toHexColor(cssVar("--border-default", isDark ? "#2f333b" : "#d4d4d8"), isDark ? "#2f333b" : "#d4d4d8");
  const textPrimary = toHexColor(cssVar("--text-primary", isDark ? "#f1f2f4" : "#171717"), isDark ? "#f1f2f4" : "#171717");
  const textMuted = toHexColor(cssVar("--text-muted", isDark ? "#727885" : "#6e6e77"), isDark ? "#727885" : "#6e6e77");
  const accent = toHexColor(cssVar("--accent-primary", "#e56b24"), "#e56b24");
  const accentSoft = toHexColor(cssVar("--accent-primary-soft", isDark ? "#e56b2424" : "#e56b2420"), isDark ? "#e56b2424" : "#e56b2420");
  const diffAdd = toHexColor(cssVar("--diff-add-bg", isDark ? "#34c77b20" : "#15803d1a"), isDark ? "#34c77b20" : "#15803d1a");
  const diffAddWord = toHexColor(cssVar("--diff-add-word", isDark ? "#34c77b47" : "#15803d38"), isDark ? "#34c77b47" : "#15803d38");
  const diffDel = toHexColor(cssVar("--diff-del-bg", isDark ? "#ef646120" : "#dc26261a"), isDark ? "#ef646120" : "#dc26261a");
  const diffDelWord = toHexColor(cssVar("--diff-del-word", isDark ? "#ef64614d" : "#dc262633"), isDark ? "#ef64614d" : "#dc262633");
  const scrollbarThumb = toHexColor(cssVar("--scrollbar-thumb", isDark ? "#ffffff2e" : "#00000038"), isDark ? "#ffffff2e" : "#00000038");
  const scrollbarThumbHover = toHexColor(cssVar("--scrollbar-thumb-hover", isDark ? "#ffffff52" : "#00000061"), isDark ? "#ffffff52" : "#00000061");

  m.editor.defineTheme("rw", {
    base: isDark ? "vs-dark" : "vs",
    inherit: true,
    rules: [
      { token: "comment", foreground: tokenHex("--syn-comment", isDark ? "#666d7a" : "#8c887d"), fontStyle: "" },
      { token: "keyword", foreground: tokenHex("--syn-kw", isDark ? "#c792ea" : "#8b3e82"), fontStyle: "" },
      { token: "string", foreground: tokenHex("--syn-str", isDark ? "#85d49e" : "#2a734f") },
      { token: "number", foreground: tokenHex("--syn-num", isDark ? "#f5a97f" : "#b85226") },
      { token: "type", foreground: tokenHex("--syn-type", isDark ? "#7dc4e4" : "#1f6b7a") },
      { token: "class", foreground: tokenHex("--syn-type", isDark ? "#7dc4e4" : "#1f6b7a") },
      { token: "function", foreground: tokenHex("--syn-fn", isDark ? "#79b8ff" : "#235d96") },
      { token: "identifier", foreground: tokenHex("--code-text", isDark ? "#e6e8ec" : "#22211d") },
      { token: "attribute.name", foreground: tokenHex("--syn-key", isDark ? "#9ecbff" : "#2c5b8c") },
      { token: "tag", foreground: tokenHex("--syn-kw", isDark ? "#c792ea" : "#8b3e82") },
    ],
    colors: {
      "editor.background": bgCanvas,
      "editor.foreground": textPrimary,
      "editor.lineHighlightBackground": bgHover,
      "editor.selectionBackground": accentSoft,
      "editor.inactiveSelectionBackground": borderSubtle,
      "editorCursor.foreground": accent,
      "editorLineNumber.foreground": textMuted,
      "editorLineNumber.activeForeground": textPrimary,
      "editorGutter.background": bgCanvas,
      "editorIndentGuide.background": borderSubtle,
      "editorIndentGuide.activeBackground": borderDefault,
      "editorWidget.background": bgElevated,
      "editorWidget.border": borderDefault,
      "editorSuggestWidget.background": bgElevated,
      "editorSuggestWidget.border": borderDefault,
      "editorSuggestWidget.selectedBackground": bgHover,
      "editorStickyScroll.background": bgPanel,
      "editorStickyScrollHover.background": bgHover,
      "diffEditor.insertedTextBackground": diffAddWord,
      "diffEditor.removedTextBackground": diffDelWord,
      "diffEditor.insertedLineBackground": diffAdd,
      "diffEditor.removedLineBackground": diffDel,
      "diffEditor.unchangedRegionBackground": bgPanel,
      "diffEditor.unchangedRegionForeground": textMuted,
      "diffEditor.border": borderSubtle,
      "scrollbarSlider.background": scrollbarThumb,
      "scrollbarSlider.hoverBackground": scrollbarThumbHover,
      "minimap.background": bgCanvas,
    },
  });
  m.editor.setTheme("rw");
}

export function resolveComputedMonoFont(): string {
  const val = cssVar("--font-mono", `"JetBrains Mono", "Cascadia Code", Consolas, monospace`);
  return val || `"JetBrains Mono", "Cascadia Code", Consolas, monospace`;
}

const EXT_TO_LANG: Record<string, string> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "typescript",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  rs: "rust",
  py: "python",
  go: "go",
  json: "json",
  jsonc: "json",
  css: "css",
  scss: "scss",
  less: "less",
  html: "html",
  htm: "html",
  vue: "html",
  svelte: "html",
  md: "markdown",
  mdx: "markdown",
  yml: "yaml",
  yaml: "yaml",
  toml: "ini",
  ini: "ini",
  conf: "ini",
  env: "ini",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  ps1: "powershell",
  psm1: "powershell",
  sql: "sql",
  xml: "xml",
  svg: "xml",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  cs: "csharp",
  java: "java",
  kt: "kotlin",
  rb: "ruby",
  php: "php",
  swift: "swift",
  dockerfile: "dockerfile",
};

export function mapToMonacoLanguage(filePath: string, langHint?: string): string {
  const base = (filePath.split(/[\\/]/).pop() ?? filePath).toLowerCase();
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "dockerfile";
  const dot = base.lastIndexOf(".");
  if (dot >= 0) {
    const ext = base.slice(dot + 1);
    if (EXT_TO_LANG[ext]) return EXT_TO_LANG[ext];
  }
  const hint = (langHint ?? "").toLowerCase();
  if (EXT_TO_LANG[hint]) return EXT_TO_LANG[hint];
  if (["typescript", "javascript", "rust", "python", "go", "json", "css", "scss", "less", "html", "markdown", "yaml", "ini", "shell", "powershell", "sql", "xml", "c", "cpp", "csharp", "java", "kotlin", "ruby", "php", "swift", "dockerfile"].includes(hint)) {
    return hint;
  }
  return "plaintext";
}

export { monaco };
