import { syncMonacoLanguage } from "@/lib/monaco-nls";
import * as monaco from "monaco-editor";
import { loader } from "@monaco-editor/react";
import editorWorker from "monaco-editor/editor/editor.worker?worker";
import cssWorker from "monaco-editor/language/css/css.worker?worker";
import htmlWorker from "monaco-editor/language/html/html.worker?worker";
import jsonWorker from "monaco-editor/language/json/json.worker?worker";
import tsWorker from "monaco-editor/language/typescript/ts.worker?worker";
import type { ThemePresetId } from "@/types/riffwave";
import {
  hexLuminance,
  readCssVar,
  resolveComputedMonoFont,
  resolveCssColorToHex,
  toHexColor,
} from "@/lib/theme-colors";

export { resolveComputedMonoFont, resolveCssColorToHex, toHexColor };

let initialized = false;
let themeListenerBound = false;

interface MonacoPresetPalette {
  mode: "dark" | "light";
  bgCanvas: string;
  bgPanel: string;
  bgElevated: string;
  bgHover: string;
  borderSubtle: string;
  borderDefault: string;
  textPrimary: string;
  textMuted: string;
  accent: string;
  accentSoft: string;
  diffAdd: string;
  diffAddWord: string;
  diffDel: string;
  diffDelWord: string;
  scrollbarThumb: string;
  scrollbarThumbHover: string;
  synComment: string;
  synKw: string;
  synStr: string;
  synNum: string;
  synType: string;
  synFn: string;
  synIdent: string;
  synKey: string;
}

const PRESET_MONACO_PALETTES: Record<ThemePresetId, MonacoPresetPalette> = {
  obsidian: {
    mode: "dark",
    bgCanvas: "#0b0c0e",
    bgPanel: "#111215",
    bgElevated: "#17191e",
    bgHover: "#1d2026",
    borderSubtle: "#22242a",
    borderDefault: "#2f333b",
    textPrimary: "#f1f2f4",
    textMuted: "#727885",
    accent: "#e56b24",
    accentSoft: "#e56b2424",
    diffAdd: "#34c77b20",
    diffAddWord: "#34c77b47",
    diffDel: "#ef646120",
    diffDelWord: "#ef64614d",
    scrollbarThumb: "#ffffff2e",
    scrollbarThumbHover: "#ffffff52",
    synComment: "#666d7a",
    synKw: "#c792ea",
    synStr: "#85d49e",
    synNum: "#f5a97f",
    synType: "#7dc4e4",
    synFn: "#79b8ff",
    synIdent: "#e6e8ec",
    synKey: "#9ecbff",
  },
  paper: {
    mode: "light",
    bgCanvas: "#f5f4ee",
    bgPanel: "#efede5",
    bgElevated: "#faf9f5",
    bgHover: "#e6e3d8",
    borderSubtle: "#1e1d1a14",
    borderDefault: "#1e1d1a21",
    textPrimary: "#1e1d1a",
    textMuted: "#76736a",
    accent: "#c85a32",
    accentSoft: "#c85a321c",
    diffAdd: "#2478541a",
    diffAddWord: "#24785438",
    diffDel: "#b8333317",
    diffDelWord: "#b8333336",
    scrollbarThumb: "#1e1d1a3d",
    scrollbarThumbHover: "#1e1d1a61",
    synComment: "#8c887d",
    synKw: "#8b3e82",
    synStr: "#2a734f",
    synNum: "#b85226",
    synType: "#1f6b7a",
    synFn: "#235d96",
    synIdent: "#22211d",
    synKey: "#2c5b8c",
  },
  porcelain: {
    mode: "light",
    bgCanvas: "#ffffff",
    bgPanel: "#fafafa",
    bgElevated: "#ffffff",
    bgHover: "#f0f0f2",
    borderSubtle: "#00000013",
    borderDefault: "#0000001f",
    textPrimary: "#171717",
    textMuted: "#6e6e77",
    accent: "#171717",
    accentSoft: "#0070f31f",
    diffAdd: "#15803d17",
    diffAddWord: "#15803d38",
    diffDel: "#dc262614",
    diffDelWord: "#dc262633",
    scrollbarThumb: "#00000038",
    scrollbarThumbHover: "#00000061",
    // Porcelain uses dark fenced markdown blocks in CSS, so Monaco needs dedicated high-contrast light tokens.
    synComment: "#6e6e77",
    synKw: "#7c3aed",
    synStr: "#15803d",
    synNum: "#c2410c",
    synType: "#0369a1",
    synFn: "#1d4ed8",
    synIdent: "#171717",
    synKey: "#1e40af",
  },
  terminal: {
    mode: "dark",
    bgCanvas: "#09090b",
    bgPanel: "#101014",
    bgElevated: "#16161b",
    bgHover: "#1c1c23",
    borderSubtle: "#202026",
    borderDefault: "#2b2b33",
    textPrimary: "#f4f4f5",
    textMuted: "#767684",
    accent: "#22c55e",
    accentSoft: "#22c55e24",
    diffAdd: "#22c55e21",
    diffAddWord: "#22c55e47",
    diffDel: "#f8717124",
    diffDelWord: "#f871714d",
    scrollbarThumb: "#ffffff33",
    scrollbarThumbHover: "#ffffff57",
    synComment: "#666673",
    synKw: "#c084fc",
    synStr: "#4ade80",
    synNum: "#fbbf24",
    synType: "#38bdf8",
    synFn: "#60a5fa",
    synIdent: "#ececf0",
    synKey: "#86efac",
  },
};

function isValidPresetId(raw: string | null | undefined): raw is ThemePresetId {
  return raw === "obsidian" || raw === "paper" || raw === "porcelain" || raw === "terminal";
}

export function getMonacoThemeName(preset?: ThemePresetId): string {
  if (isValidPresetId(preset)) return `rw-${preset}`;
  if (typeof document !== "undefined") {
    const attr = document.documentElement.getAttribute("data-theme-preset");
    if (isValidPresetId(attr)) return `rw-${attr}`;
  }
  return "rw-obsidian";
}

export function initMonaco(): typeof monaco {
  if (!initialized) {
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

    // Configure TS/JS workers so diff & code views parse JSX/TSX cleanly
    // without bogus red squiggles from unresolved node_modules or alias imports.
    const compilerOptions: monaco.typescript.CompilerOptions = {
      target: monaco.typescript.ScriptTarget.ESNext,
      module: monaco.typescript.ModuleKind.ESNext,
      moduleResolution: monaco.typescript.ModuleResolutionKind.NodeJs,
      jsx: monaco.typescript.JsxEmit.ReactJSX,
      allowJs: true,
      allowNonTsExtensions: true,
      allowSyntheticDefaultImports: true,
      esModuleInterop: true,
      noEmit: true,
    };
    monaco.typescript.typescriptDefaults.setCompilerOptions(compilerOptions);
    monaco.typescript.javascriptDefaults.setCompilerOptions(compilerOptions);
    monaco.typescript.typescriptDefaults.setDiagnosticsOptions({
      noSemanticValidation: true,
      noSyntaxValidation: false,
    });
    monaco.typescript.javascriptDefaults.setDiagnosticsOptions({
      noSemanticValidation: true,
      noSyntaxValidation: false,
    });
  }

  if (!themeListenerBound && typeof window !== "undefined") {
    themeListenerBound = true;
    window.addEventListener("riffwave:theme-applied", (ev) => {
      const detail = (ev as CustomEvent<{ preset?: ThemePresetId; mode?: "dark" | "light" }>).detail;
      if (detail?.preset && detail?.mode) {
        syncMonacoTheme(detail.mode, detail.preset);
      }
    });
    window.addEventListener("riffwave:language-applied", (ev) => {
      const detail = (ev as CustomEvent<{ language?: "zh-CN" | "en" }>).detail;
      if (detail?.language === "zh-CN" || detail?.language === "en") {
        syncMonacoLanguage(detail.language);
      }
    });
  }

  return monaco;
}

function stripHash(hex: string): string {
  return hex.replace(/^#/, "");
}

export function syncMonacoTheme(mode: "dark" | "light", preset?: ThemePresetId): string {
  const m = initMonaco();
  const domPreset =
    typeof document !== "undefined"
      ? document.documentElement.getAttribute("data-theme-preset")
      : null;
  const effectivePreset: ThemePresetId = isValidPresetId(preset)
    ? preset
    : isValidPresetId(domPreset)
      ? domPreset
      : mode === "light"
        ? "paper"
        : "obsidian";

  const palette = PRESET_MONACO_PALETTES[effectivePreset];
  const isDark = palette.mode === "dark";
  const canReadDom = domPreset === effectivePreset;
  const readVar = (name: string, fallback: string): string =>
    canReadDom ? resolveCssColorToHex(readCssVar(name, fallback), fallback) : fallback;

  let bgCanvas = readVar("--bg-canvas", palette.bgCanvas);
  const bgLum = hexLuminance(bgCanvas);
  if (bgLum !== null && ((isDark && bgLum > 0.45) || (!isDark && bgLum < 0.55))) {
    // Guard against inverted canvas background during rapid theme switches or stale CSS
    bgCanvas = palette.bgCanvas;
  }
  const bgPanel = readVar("--bg-panel", palette.bgPanel);
  const bgElevated = readVar("--bg-elevated", palette.bgElevated);
  const bgHover = readVar("--bg-hover", palette.bgHover);
  const borderSubtle = readVar("--border-subtle", palette.borderSubtle);
  const borderDefault = readVar("--border-default", palette.borderDefault);
  const textPrimary = readVar("--text-primary", palette.textPrimary);
  const textMuted = readVar("--text-muted", palette.textMuted);
  const accent = readVar("--accent-primary", palette.accent);
  const accentSoft = readVar("--accent-primary-soft", palette.accentSoft);
  const diffAdd = readVar("--diff-add-bg", palette.diffAdd);
  const diffAddWord = readVar("--diff-add-word", palette.diffAddWord);
  const diffDel = readVar("--diff-del-bg", palette.diffDel);
  const diffDelWord = readVar("--diff-del-word", palette.diffDelWord);
  const scrollbarThumb = readVar("--scrollbar-thumb", palette.scrollbarThumb);
  const scrollbarThumbHover = readVar("--scrollbar-thumb-hover", palette.scrollbarThumbHover);

  const isPorcelain = effectivePreset === "porcelain";
  const synComment = isPorcelain ? palette.synComment : readVar("--syn-comment", palette.synComment);
  const synKw = isPorcelain ? palette.synKw : readVar("--syn-kw", palette.synKw);
  const synStr = isPorcelain ? palette.synStr : readVar("--syn-str", palette.synStr);
  const synNum = isPorcelain ? palette.synNum : readVar("--syn-num", palette.synNum);
  const synType = isPorcelain ? palette.synType : readVar("--syn-type", palette.synType);
  const synFn = isPorcelain ? palette.synFn : readVar("--syn-fn", palette.synFn);
  const synIdent = isPorcelain ? palette.synIdent : readVar("--code-text", palette.synIdent);
  const synKey = isPorcelain ? palette.synKey : readVar("--syn-key", palette.synKey);

  const themeData: monaco.editor.IStandaloneThemeData = {
    base: isDark ? "vs-dark" : "vs",
    inherit: true,
    rules: [
      { token: "comment", foreground: stripHash(synComment), fontStyle: "" },
      { token: "keyword", foreground: stripHash(synKw), fontStyle: "" },
      { token: "string", foreground: stripHash(synStr) },
      { token: "number", foreground: stripHash(synNum) },
      { token: "type", foreground: stripHash(synType) },
      { token: "class", foreground: stripHash(synType) },
      { token: "function", foreground: stripHash(synFn) },
      { token: "identifier", foreground: stripHash(synIdent) },
      { token: "attribute.name", foreground: stripHash(synKey) },
      { token: "tag", foreground: stripHash(synKw) },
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
      "diffEditor.unchangedRegionShadow": borderSubtle,
      "diffEditor.border": borderSubtle,
      "scrollbarSlider.background": scrollbarThumb,
      "scrollbarSlider.hoverBackground": scrollbarThumbHover,
      "minimap.background": bgCanvas,
    },
  };

  const themeName = getMonacoThemeName(effectivePreset);
  m.editor.defineTheme(themeName, themeData);
  // Keep legacy alias updated for any callers referencing "rw"
  m.editor.defineTheme("rw", themeData);
  m.editor.setTheme(themeName);
  return themeName;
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
  cfg: "ini",
  env: "ini",
  dotenv: "ini",
  properties: "ini",
  service: "ini",
  nginx: "ini",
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
  if (base === ".env" || base.startsWith(".env.")) return "ini";
  const dot = base.lastIndexOf(".");
  if (dot > 0) {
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

export { monaco, syncMonacoLanguage };
