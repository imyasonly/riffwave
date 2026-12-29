import type { BundledLanguage, Highlighter } from "shiki";

export interface HighlightedToken {
  content: string;
  color?: string;
}

const LANG_ALIASES: Record<string, string> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  rs: "rust",
  py: "python",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  pwsh: "powershell",
  ps1: "powershell",
  yml: "yaml",
  md: "markdown",
  "c++": "cpp",
  "c#": "csharp",
  cs: "csharp",
  kt: "kotlin",
  rb: "ruby",
  dockerfile: "docker",
  jsonc: "json",
  txt: "plaintext",
  text: "plaintext",
};

const SKIP_LANGS = new Set(["plaintext", "text", "plain", "none", ""]);

let highlighterPromise: Promise<Highlighter> | null = null;
let highlighterInstance: Highlighter | null = null;
const loadingLangs = new Map<string, Promise<boolean>>();
const loadedLangs = new Set<string>();
const failedLangs = new Set<string>();

export function normalizeHighlightLang(raw?: string): string {
  const cleaned = (raw ?? "").trim().toLowerCase().split(/\s+/)[0] ?? "";
  return LANG_ALIASES[cleaned] ?? cleaned;
}

async function getHighlighter(): Promise<Highlighter> {
  if (highlighterInstance) return highlighterInstance;
  if (!highlighterPromise) {
    highlighterPromise = (async () => {
      const { createHighlighter, createCssVariablesTheme } = await import("shiki");
      const theme = createCssVariablesTheme({
        name: "rw",
        variablePrefix: "--shiki-",
        variableDefaults: {},
        fontStyle: false,
      });
      const hl = await createHighlighter({
        themes: [theme],
        langs: [],
      });
      highlighterInstance = hl;
      return hl;
    })().catch((err) => {
      highlighterPromise = null;
      throw err;
    });
  }
  return highlighterPromise;
}

async function ensureLang(hl: Highlighter, lang: string): Promise<boolean> {
  if (loadedLangs.has(lang)) return true;
  if (failedLangs.has(lang)) return false;
  const inflight = loadingLangs.get(lang);
  if (inflight) return inflight;

  const task = (async () => {
    try {
      await hl.loadLanguage(lang as BundledLanguage);
      loadedLangs.add(lang);
      return true;
    } catch {
      failedLangs.add(lang);
      return false;
    } finally {
      loadingLangs.delete(lang);
    }
  })();

  loadingLangs.set(lang, task);
  return task;
}

/**
 * Lazily highlights code with Shiki using the CSS-variables theme `rw`.
 * Returns null for unknown/plain languages or on error so callers can fall back
 * cleanly to synchronous `tokenizeCodeLine`.
 */
export async function highlightCodeTokens(
  code: string,
  rawLang: string
): Promise<HighlightedToken[][] | null> {
  const lang = normalizeHighlightLang(rawLang);
  if (SKIP_LANGS.has(lang) || failedLangs.has(lang)) return null;
  if (code.length > 80_000) return null;

  try {
    const hl = await getHighlighter();
    const ok = await ensureLang(hl, lang);
    if (!ok) return null;
    const result = hl.codeToTokens(code, {
      lang: lang as BundledLanguage,
      theme: "rw",
    });
    return result.tokens.map((line) =>
      line.map((tok) => ({
        content: tok.content,
        color: tok.color,
      }))
    );
  } catch {
    return null;
  }
}
