import { inferLanguageTag } from "./types.ts";

export type PreviewKind = "markdown" | "sql" | "table" | "tree" | "html" | "svg";
export type PreviewLayout = "code" | "split" | "preview";

export interface PreviewSpec {
  kind: PreviewKind;
  label: string;
}

export const MD_PREVIEW_STORAGE_KEY = "rw.editor.mdPreviewMode.v1";

const TREE_PREVIEW_LANGS = new Set([
  "json",
  "jsonc",
  "jsonl",
  "toml",
  "yaml",
  "ini",
  "dotenv",
  "properties",
]);

export function resolvePreviewSpec(
  filePath: string,
  explicitLanguage?: string
): PreviewSpec | null {
  const language = inferLanguageTag(filePath, explicitLanguage);
  if (language === "markdown") return { kind: "markdown", label: "预览" };
  if (language === "html") return { kind: "html", label: "预览" };
  if (language === "svg") return { kind: "svg", label: "预览" };
  if (language === "csv" || language === "tsv") return { kind: "table", label: "表格" };
  if (language === "sql") return { kind: "sql", label: "结构/ER" };
  if (TREE_PREVIEW_LANGS.has(language)) return { kind: "tree", label: "结构树" };
  return null;
}

export function isValidPreviewLayout(value: unknown): value is PreviewLayout {
  return value === "code" || value === "split" || value === "preview";
}

export function readStoredMarkdownLayout(
  storage?: Pick<Storage, "getItem">
): PreviewLayout {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
    const raw = store?.getItem(MD_PREVIEW_STORAGE_KEY);
    if (isValidPreviewLayout(raw)) return raw;
  } catch {
    // ignore storage errors
  }
  return "preview";
}

export function saveStoredMarkdownLayout(
  layout: PreviewLayout,
  storage?: Pick<Storage, "setItem">
): void {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
    store?.setItem(MD_PREVIEW_STORAGE_KEY, layout);
  } catch {
    // ignore storage errors
  }
}

export function resolveInitialPreviewLayout(
  spec: PreviewSpec | null,
  storedMdLayout: PreviewLayout,
  hasJumpTarget: boolean
): PreviewLayout {
  if (!spec) return "code";
  if (spec.kind === "markdown") {
    if (hasJumpTarget && storedMdLayout === "preview") return "split";
    return storedMdLayout;
  }
  return "code";
}
