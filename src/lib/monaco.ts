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

// Configure @monaco-editor/react loader synchronously at module load so no caller
// can ever accidentally fall back to the remote jsdelivr CDN before initMonaco() runs.
loader.config({ monaco });

let initialized = false;
let themeListenerBound = false;

interface MonacoPresetPalette {
  mode: "dark" | "light";
  bgCanvas: string;
  bgPanel: string;
  bgElevated: string;
  bgHover: string;
  lineHighlight: string;
  borderSubtle: string;
  borderDefault: string;
  borderStrong: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  accent: string;
  selectionBg: string;
  inactiveSelectionBg: string;
  selectionHighlight: string;
  wordHighlight: string;
  wordHighlightStrong: string;
  findMatch: string;
  findMatchHighlight: string;
  findMatchBorder: string;
  diffAdd: string;
  diffAddWord: string;
  diffDel: string;
  diffDelWord: string;
  scrollbarThumb: string;
  scrollbarThumbHover: string;
  scrollbarThumbActive: string;
  minimapSlider: string;
  minimapSliderHover: string;
  minimapSliderActive: string;
  minimapSelection: string;
  synComment: string;
  synKw: string;
  synStr: string;
  synNum: string;
  synType: string;
  synFn: string;
  synIdent: string;
  synKey: string;
  synOp: string;
  synConst: string;
  synInvalid: string;
  brackets: [string, string, string];
}

const PRESET_MONACO_PALETTES: Record<ThemePresetId, MonacoPresetPalette> = {
  obsidian: {
    mode: "dark",
    bgCanvas: "#0b0c0e",
    bgPanel: "#111215",
    bgElevated: "#17191e",
    bgHover: "#1d2026",
    lineHighlight: "#151820",
    borderSubtle: "#22252d",
    borderDefault: "#313540",
    borderStrong: "#484e5c",
    textPrimary: "#eceef2",
    textSecondary: "#a8aeb8",
    textMuted: "#798294",
    accent: "#e56b24",
    selectionBg: "#e56b2438",
    inactiveSelectionBg: "#ffffff18",
    selectionHighlight: "#79b8ff22",
    wordHighlight: "#79b8ff1f",
    wordHighlightStrong: "#e56b242e",
    findMatch: "#e56b2459",
    findMatchHighlight: "#e5a53433",
    findMatchBorder: "#f07b36",
    diffAdd: "#34c77b20",
    diffAddWord: "#34c77b47",
    diffDel: "#ef646120",
    diffDelWord: "#ef64614d",
    scrollbarThumb: "#9aa2b24d",
    scrollbarThumbHover: "#b5bdcc78",
    scrollbarThumbActive: "#d0d7e499",
    minimapSlider: "#9aa2b22e",
    minimapSliderHover: "#b5bdcc4a",
    minimapSliderActive: "#d0d7e466",
    minimapSelection: "#e56b2488",
    synComment: "#798294",
    synKw: "#c792ea",
    synStr: "#85d49e",
    synNum: "#f5a97f",
    synType: "#7dc4e4",
    synFn: "#79b8ff",
    synIdent: "#e6e8ec",
    synKey: "#9ecbff",
    synOp: "#9aa3b2",
    synConst: "#f5a97f",
    synInvalid: "#ef6461",
    brackets: ["#d49a6a", "#79b8ff", "#c792ea"],
  },
  paper: {
    mode: "light",
    bgCanvas: "#f5f4ee",
    bgPanel: "#efede5",
    bgElevated: "#faf9f5",
    bgHover: "#e6e3d8",
    lineHighlight: "#ece9de",
    borderSubtle: "#1e1d1a16",
    borderDefault: "#1e1d1a26",
    borderStrong: "#1e1d1a40",
    textPrimary: "#1e1d1a",
    textSecondary: "#4e4c46",
    textMuted: "#76736a",
    accent: "#c85a32",
    selectionBg: "#c85a322e",
    inactiveSelectionBg: "#1e1d1a14",
    selectionHighlight: "#2a6ea622",
    wordHighlight: "#2a6ea61c",
    wordHighlightStrong: "#c85a3229",
    findMatch: "#c85a324d",
    findMatchHighlight: "#b6721833",
    findMatchBorder: "#c85a32",
    diffAdd: "#2478541a",
    diffAddWord: "#24785438",
    diffDel: "#b8333317",
    diffDelWord: "#b8333336",
    scrollbarThumb: "#3d3a324a",
    scrollbarThumbHover: "#3d3a3273",
    scrollbarThumbActive: "#3d3a3299",
    minimapSlider: "#3d3a3229",
    minimapSliderHover: "#3d3a3245",
    minimapSliderActive: "#3d3a3261",
    minimapSelection: "#c85a3280",
    synComment: "#7c786d",
    synKw: "#8b3a80",
    synStr: "#1f6f4a",
    synNum: "#b84a1c",
    synType: "#166a7a",
    synFn: "#1d5fa7",
    synIdent: "#22211d",
    synKey: "#0f6a70",
    synOp: "#5c584e",
    synConst: "#a6451b",
    synInvalid: "#b83333",
    brackets: ["#9e5a2b", "#1d5fa7", "#8b3a80"],
  },
  porcelain: {
    mode: "light",
    bgCanvas: "#ffffff",
    bgPanel: "#fafafa",
    bgElevated: "#ffffff",
    bgHover: "#f0f0f2",
    lineHighlight: "#f5f5f7",
    borderSubtle: "#00000014",
    borderDefault: "#00000024",
    borderStrong: "#0000003d",
    textPrimary: "#171717",
    textSecondary: "#4a4a52",
    textMuted: "#6e6e77",
    accent: "#171717",
    selectionBg: "#0070f32b",
    inactiveSelectionBg: "#00000012",
    selectionHighlight: "#0070f31e",
    wordHighlight: "#0070f31a",
    wordHighlightStrong: "#7c3aed24",
    findMatch: "#0070f347",
    findMatchHighlight: "#b453092e",
    findMatchBorder: "#0070f3",
    diffAdd: "#15803d17",
    diffAddWord: "#15803d38",
    diffDel: "#dc262614",
    diffDelWord: "#dc262633",
    scrollbarThumb: "#27272a47",
    scrollbarThumbHover: "#27272a70",
    scrollbarThumbActive: "#27272a96",
    minimapSlider: "#27272a26",
    minimapSliderHover: "#27272a42",
    minimapSliderActive: "#27272a5e",
    minimapSelection: "#0070f37a",
    synComment: "#6e6e77",
    synKw: "#7c3aed",
    synStr: "#15803d",
    synNum: "#c2410c",
    synType: "#0369a1",
    synFn: "#1d4ed8",
    synIdent: "#171717",
    synKey: "#0f766e",
    synOp: "#52525b",
    synConst: "#b45309",
    synInvalid: "#dc2626",
    brackets: ["#0369a1", "#7c3aed", "#0f766e"],
  },
  terminal: {
    mode: "dark",
    bgCanvas: "#09090b",
    bgPanel: "#101014",
    bgElevated: "#16161b",
    bgHover: "#1c1c23",
    lineHighlight: "#13141a",
    borderSubtle: "#22222a",
    borderDefault: "#32323d",
    borderStrong: "#484858",
    textPrimary: "#f4f4f5",
    textSecondary: "#a8a8b3",
    textMuted: "#78788a",
    accent: "#22c55e",
    selectionBg: "#22c55e33",
    inactiveSelectionBg: "#ffffff18",
    selectionHighlight: "#38bdf824",
    wordHighlight: "#38bdf81f",
    wordHighlightStrong: "#22c55e2e",
    findMatch: "#22c55e54",
    findMatchHighlight: "#f59e0b36",
    findMatchBorder: "#34d36c",
    diffAdd: "#22c55e21",
    diffAddWord: "#22c55e47",
    diffDel: "#f8717124",
    diffDelWord: "#f871714d",
    scrollbarThumb: "#a1a1b54d",
    scrollbarThumbHover: "#bcbcd078",
    scrollbarThumbActive: "#d6d6e699",
    minimapSlider: "#a1a1b52e",
    minimapSliderHover: "#bcbcd04a",
    minimapSliderActive: "#d6d6e666",
    minimapSelection: "#22c55e88",
    synComment: "#78788a",
    synKw: "#c084fc",
    synStr: "#4ade80",
    synNum: "#fbbf24",
    synType: "#38bdf8",
    synFn: "#60a5fa",
    synIdent: "#ececf0",
    synKey: "#86efac",
    synOp: "#9494a3",
    synConst: "#fbbf24",
    synInvalid: "#f87171",
    brackets: ["#4ade80", "#38bdf8", "#c084fc"],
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

function stripTokenHex(hex: string, fallback: string): string {
  const clean = hex.replace(/^#/, "");
  if (/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(clean)) return clean.slice(0, 6);
  return fallback.replace(/^#/, "").slice(0, 6);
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
  const borderStrong = readVar("--border-strong", palette.borderStrong);
  const textPrimary = readVar("--text-primary", palette.textPrimary);
  const textSecondary = readVar("--text-secondary", palette.textSecondary);
  const textMuted = readVar("--text-muted", palette.textMuted);
  const accent = readVar("--accent-primary", palette.accent);
  const diffAdd = readVar("--diff-add-bg", palette.diffAdd);
  const diffAddWord = readVar("--diff-add-word", palette.diffAddWord);
  const diffDel = readVar("--diff-del-bg", palette.diffDel);
  const diffDelWord = readVar("--diff-del-word", palette.diffDelWord);

  const synComment = readVar("--syn-comment", palette.synComment);
  const synKw = readVar("--syn-kw", palette.synKw);
  const synStr = readVar("--syn-str", palette.synStr);
  const synNum = readVar("--syn-num", palette.synNum);
  const synType = readVar("--syn-type", palette.synType);
  const synFn = readVar("--syn-fn", palette.synFn);
  const synIdent = readVar("--code-text", palette.synIdent);
  const synKey = readVar("--syn-key", palette.synKey);

  const tkBg = stripTokenHex(bgCanvas, palette.bgCanvas);
  const tkIdent = stripTokenHex(synIdent, palette.synIdent);
  const tkComment = stripTokenHex(synComment, palette.synComment);
  const tkKw = stripTokenHex(synKw, palette.synKw);
  const tkStr = stripTokenHex(synStr, palette.synStr);
  const tkNum = stripTokenHex(synNum, palette.synNum);
  const tkType = stripTokenHex(synType, palette.synType);
  const tkFn = stripTokenHex(synFn, palette.synFn);
  const tkKey = stripTokenHex(synKey, palette.synKey);
  const tkOp = stripTokenHex(palette.synOp, palette.synOp);
  const tkConst = stripTokenHex(palette.synConst, palette.synConst);
  const tkInvalid = stripTokenHex(palette.synInvalid, palette.synInvalid);

  const themeData: monaco.editor.IStandaloneThemeData = {
    base: isDark ? "vs-dark" : "vs",
    inherit: false,
    rules: [
      { token: "", foreground: tkIdent, background: tkBg, fontStyle: "" },
      { token: "comment", foreground: tkComment, fontStyle: "" },
      { token: "comment.doc", foreground: tkComment, fontStyle: "" },
      { token: "comment.quote", foreground: tkComment, fontStyle: "" },
      { token: "keyword", foreground: tkKw, fontStyle: "" },
      { token: "keyword.flow", foreground: tkKw, fontStyle: "" },
      { token: "keyword.control", foreground: tkKw, fontStyle: "" },
      { token: "keyword.operator", foreground: tkKw, fontStyle: "" },
      { token: "keyword.json", foreground: tkKw, fontStyle: "" },
      { token: "keyword.other", foreground: tkKw, fontStyle: "" },
      { token: "string", foreground: tkStr, fontStyle: "" },
      { token: "string.key.json", foreground: tkKey, fontStyle: "" },
      { token: "string.value.json", foreground: tkStr, fontStyle: "" },
      { token: "string.escape", foreground: tkConst, fontStyle: "" },
      { token: "string.sql", foreground: tkStr, fontStyle: "" },
      { token: "string.html", foreground: tkStr, fontStyle: "" },
      { token: "string.yaml", foreground: tkStr, fontStyle: "" },
      { token: "string.invalid", foreground: tkInvalid, fontStyle: "" },
      { token: "regexp", foreground: tkConst, fontStyle: "" },
      { token: "regexp.escape", foreground: tkKw, fontStyle: "" },
      { token: "number", foreground: tkNum, fontStyle: "" },
      { token: "number.hex", foreground: tkNum, fontStyle: "" },
      { token: "number.float", foreground: tkNum, fontStyle: "" },
      { token: "number.octal", foreground: tkNum, fontStyle: "" },
      { token: "number.binary", foreground: tkNum, fontStyle: "" },
      { token: "type", foreground: tkType, fontStyle: "" },
      { token: "type.identifier", foreground: tkType, fontStyle: "" },
      { token: "class", foreground: tkType, fontStyle: "" },
      { token: "interface", foreground: tkType, fontStyle: "" },
      { token: "enum", foreground: tkType, fontStyle: "" },
      { token: "struct", foreground: tkType, fontStyle: "" },
      { token: "namespace", foreground: tkType, fontStyle: "" },
      { token: "annotation", foreground: tkType, fontStyle: "" },
      { token: "decorator", foreground: tkType, fontStyle: "" },
      { token: "function", foreground: tkFn, fontStyle: "" },
      { token: "method", foreground: tkFn, fontStyle: "" },
      { token: "predefined", foreground: tkFn, fontStyle: "" },
      { token: "support.function", foreground: tkFn, fontStyle: "" },
      { token: "variable", foreground: tkIdent, fontStyle: "" },
      { token: "variable.predefined", foreground: tkKey, fontStyle: "" },
      { token: "variable.parameter", foreground: tkIdent, fontStyle: "" },
      { token: "constant", foreground: tkConst, fontStyle: "" },
      { token: "identifier", foreground: tkIdent, fontStyle: "" },
      { token: "key", foreground: tkKey, fontStyle: "" },
      { token: "attribute.name", foreground: tkKey, fontStyle: "" },
      { token: "attribute.value", foreground: tkStr, fontStyle: "" },
      { token: "attribute.value.number", foreground: tkNum, fontStyle: "" },
      { token: "attribute.value.unit", foreground: tkKw, fontStyle: "" },
      { token: "attribute.value.html", foreground: tkStr, fontStyle: "" },
      { token: "attribute.value.xml", foreground: tkStr, fontStyle: "" },
      { token: "tag", foreground: tkKw, fontStyle: "" },
      { token: "tag.id", foreground: tkFn, fontStyle: "" },
      { token: "tag.class", foreground: tkType, fontStyle: "" },
      { token: "metatag", foreground: tkKw, fontStyle: "" },
      { token: "metatag.html", foreground: tkComment, fontStyle: "" },
      { token: "metatag.xml", foreground: tkComment, fontStyle: "" },
      { token: "metatag.content.html", foreground: tkKey, fontStyle: "" },
      { token: "operator", foreground: tkOp, fontStyle: "" },
      { token: "delimiter", foreground: tkOp, fontStyle: "" },
      { token: "delimiter.bracket", foreground: tkOp, fontStyle: "" },
      { token: "delimiter.parenthesis", foreground: tkOp, fontStyle: "" },
      { token: "delimiter.square", foreground: tkOp, fontStyle: "" },
      { token: "delimiter.curly", foreground: tkOp, fontStyle: "" },
      { token: "delimiter.angle", foreground: tkOp, fontStyle: "" },
      { token: "delimiter.html", foreground: tkOp, fontStyle: "" },
      { token: "delimiter.xml", foreground: tkOp, fontStyle: "" },
      { token: "strong", foreground: tkIdent, fontStyle: "bold" },
      { token: "emphasis", foreground: tkIdent, fontStyle: "" },
      { token: "invalid", foreground: tkInvalid, fontStyle: "" },
    ],
    colors: {
      "editor.background": bgCanvas,
      "editor.foreground": textPrimary,
      "editor.lineHighlightBackground": palette.lineHighlight,
      "editor.lineHighlightBorder": "#00000000",
      "editor.selectionBackground": palette.selectionBg,
      "editor.inactiveSelectionBackground": palette.inactiveSelectionBg,
      "editor.selectionHighlightBackground": palette.selectionHighlight,
      "editor.wordHighlightBackground": palette.wordHighlight,
      "editor.wordHighlightStrongBackground": palette.wordHighlightStrong,
      "editor.findMatchBackground": palette.findMatch,
      "editor.findMatchHighlightBackground": palette.findMatchHighlight,
      "editor.findMatchBorder": palette.findMatchBorder,
      "editorCursor.foreground": accent,
      "editorLineNumber.foreground": textMuted,
      "editorLineNumber.activeForeground": textPrimary,
      "editorGutter.background": bgCanvas,
      "editorGutter.foldingControlForeground": textMuted,
      "editorIndentGuide.background": borderSubtle,
      "editorIndentGuide.background1": borderSubtle,
      "editorIndentGuide.activeBackground": borderDefault,
      "editorIndentGuide.activeBackground1": borderDefault,
      "editorWhitespace.foreground": borderDefault,
      "editorRuler.foreground": borderSubtle,
      "editorBracketMatch.background": palette.wordHighlight,
      "editorBracketMatch.border": borderStrong,
      "editorBracketHighlight.foreground1": palette.brackets[0],
      "editorBracketHighlight.foreground2": palette.brackets[1],
      "editorBracketHighlight.foreground3": palette.brackets[2],
      "editorBracketHighlight.foreground4": palette.brackets[0],
      "editorBracketHighlight.foreground5": palette.brackets[1],
      "editorBracketHighlight.foreground6": palette.brackets[2],
      "editorBracketHighlight.unexpectedBracket.foreground": palette.synInvalid,
      "editorWidget.background": bgElevated,
      "editorWidget.foreground": textPrimary,
      "editorWidget.border": borderDefault,
      "editorHoverWidget.background": bgElevated,
      "editorHoverWidget.foreground": textPrimary,
      "editorHoverWidget.border": borderDefault,
      "editorSuggestWidget.background": bgElevated,
      "editorSuggestWidget.foreground": textPrimary,
      "editorSuggestWidget.border": borderDefault,
      "editorSuggestWidget.selectedBackground": bgHover,
      "editorSuggestWidget.highlightForeground": accent,
      "input.background": bgPanel,
      "input.foreground": textPrimary,
      "input.border": borderDefault,
      "input.placeholderForeground": textMuted,
      "focusBorder": accent,
      "dropdown.background": bgElevated,
      "dropdown.foreground": textPrimary,
      "dropdown.border": borderDefault,
      "list.hoverBackground": bgHover,
      "list.activeSelectionBackground": bgHover,
      "list.activeSelectionForeground": textPrimary,
      "list.highlightForeground": accent,
      "editorStickyScroll.background": bgPanel,
      "editorStickyScrollHover.background": bgHover,
      "editorStickyScroll.border": borderSubtle,
      "editorStickyScroll.shadow": "#00000000",
      "diffEditor.insertedTextBackground": diffAddWord,
      "diffEditor.removedTextBackground": diffDelWord,
      "diffEditor.insertedLineBackground": diffAdd,
      "diffEditor.removedLineBackground": diffDel,
      "diffEditor.unchangedRegionBackground": bgPanel,
      "diffEditor.unchangedRegionForeground": textMuted,
      "diffEditor.unchangedRegionShadow": borderSubtle,
      "diffEditor.border": borderSubtle,
      "scrollbar.shadow": "#00000000",
      "scrollbarSlider.background": palette.scrollbarThumb,
      "scrollbarSlider.hoverBackground": palette.scrollbarThumbHover,
      "scrollbarSlider.activeBackground": palette.scrollbarThumbActive,
      "editorOverviewRuler.border": borderSubtle,
      "minimap.background": bgCanvas,
      "minimapSlider.background": palette.minimapSlider,
      "minimapSlider.hoverBackground": palette.minimapSliderHover,
      "minimapSlider.activeBackground": palette.minimapSliderActive,
      "minimap.selectionHighlight": palette.minimapSelection,
      "minimap.findMatchHighlight": palette.findMatchBorder,
      "foreground": textPrimary,
      "descriptionForeground": textSecondary,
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
