import type { HighlighterCore, LanguageRegistration } from "shiki/core";

export interface HighlightedToken {
  content: string;
  color?: string;
}

type LangLoader = () => Promise<{ default: LanguageRegistration[] | LanguageRegistration }>;

/**
 * Curated lazy loaders for mainstream engineering languages.
 * Using `shiki/core` + JS regex engine avoids bundling 200+ obscure grammars
 * (~10+ MB) and the 211 KB Oniguruma WASM binary into the desktop installer.
 */
const LANG_LOADERS: Record<string, LangLoader> = {
  typescript: () => import("shiki/langs/typescript.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  kotlin: () => import("shiki/langs/kotlin.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  csharp: () => import("shiki/langs/csharp.mjs"),
  swift: () => import("shiki/langs/swift.mjs"),
  php: () => import("shiki/langs/php.mjs"),
  ruby: () => import("shiki/langs/ruby.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  scss: () => import("shiki/langs/scss.mjs"),
  vue: () => import("shiki/langs/vue.mjs"),
  svelte: () => import("shiki/langs/svelte.mjs"),
  astro: () => import("shiki/langs/astro.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  jsonc: () => import("shiki/langs/jsonc.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  xml: () => import("shiki/langs/xml.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  graphql: () => import("shiki/langs/graphql.mjs"),
  bash: () => import("shiki/langs/bash.mjs"),
  powershell: () => import("shiki/langs/powershell.mjs"),
  bat: () => import("shiki/langs/bat.mjs"),
  docker: () => import("shiki/langs/docker.mjs"),
  nginx: () => import("shiki/langs/nginx.mjs"),
  ini: () => import("shiki/langs/ini.mjs"),
  dotenv: () => import("shiki/langs/dotenv.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  lua: () => import("shiki/langs/lua.mjs"),
  proto: () => import("shiki/langs/proto.mjs"),
  prisma: () => import("shiki/langs/prisma.mjs"),
};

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
  cmd: "bat",
  yml: "yaml",
  md: "markdown",
  "c++": "cpp",
  cxx: "cpp",
  cc: "cpp",
  h: "c",
  hpp: "cpp",
  "c#": "csharp",
  cs: "csharp",
  kt: "kotlin",
  kts: "kotlin",
  rb: "ruby",
  dockerfile: "docker",
  conf: "nginx",
  env: "dotenv",
  properties: "ini",
  cfg: "ini",
  svg: "xml",
  plist: "xml",
  protobuf: "proto",
  gql: "graphql",
  txt: "plaintext",
  text: "plaintext",
};

const SKIP_LANGS = new Set(["plaintext", "text", "plain", "none", ""]);

let highlighterPromise: Promise<HighlighterCore> | null = null;
let highlighterInstance: HighlighterCore | null = null;
const loadingLangs = new Map<string, Promise<boolean>>();
const loadedLangs = new Set<string>();
const failedLangs = new Set<string>();

export function normalizeHighlightLang(raw?: string): string {
  const cleaned = (raw ?? "").trim().toLowerCase().split(/\s+/)[0] ?? "";
  return LANG_ALIASES[cleaned] ?? cleaned;
}

async function getHighlighter(): Promise<HighlighterCore> {
  if (highlighterInstance) return highlighterInstance;
  if (!highlighterPromise) {
    highlighterPromise = (async () => {
      const [{ createHighlighterCore, createCssVariablesTheme }, { createJavaScriptRegexEngine }] =
        await Promise.all([import("shiki/core"), import("shiki/engine/javascript")]);
      const theme = createCssVariablesTheme({
        name: "rw",
        variablePrefix: "--shiki-",
        variableDefaults: {},
        fontStyle: false,
      });
      const hl = await createHighlighterCore({
        themes: [theme],
        langs: [],
        engine: createJavaScriptRegexEngine({ forgiving: true }),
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

async function ensureLang(hl: HighlighterCore, lang: string): Promise<boolean> {
  if (loadedLangs.has(lang)) return true;
  if (failedLangs.has(lang)) return false;
  const loader = LANG_LOADERS[lang];
  if (!loader) {
    failedLangs.add(lang);
    return false;
  }
  const inflight = loadingLangs.get(lang);
  if (inflight) return inflight;

  const task = (async () => {
    try {
      const mod = await loader();
      await hl.loadLanguage(mod.default);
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
 * Lazily highlights code with Shiki Core using the CSS-variables theme `rw`.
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
      lang,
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
