import { tokenizeCodeLine, type SyntaxToken } from "@/lib/syntax";
import type { ConflictHunk } from "@/types/riffwave";

export type GitSubView =
  | "graph"
  | "changes"
  | "conflicts"
  | "rebase"
  | "stash"
  | "worktrees"
  | "checkpoints";

export type DiffViewMode = "unified" | "split";

export interface DiffDisplayOptions {
  ignoreWhitespace: boolean;
  contextLines: number;
}

export type ConflictChoice = "ours" | "theirs" | "both";

/** Theme-harmonious lane colors strictly derived from CSS semantic variables */
export const GRAPH_LANE_COLORS = [
  "var(--accent-primary)",
  "var(--accent-cyan)",
  "var(--status-ok)",
  "var(--accent-violet)",
  "var(--status-warn)",
] as const;

export function inferLanguageFromPath(filePath: string): string | undefined {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".json") || lower.endsWith(".jsonc") || lower.endsWith(".jsonl")) return "json";
  if (lower.endsWith(".rs")) return "rust";
  if (lower.endsWith(".ts") || lower.endsWith(".tsx") || lower.endsWith(".mts")) return "typescript";
  if (lower.endsWith(".js") || lower.endsWith(".jsx") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return "javascript";
  if (lower.endsWith(".py") || lower.endsWith(".pyi")) return "python";
  if (lower.endsWith(".sql")) return "sql";
  if (lower.endsWith(".go")) return "go";
  if (lower.endsWith(".java") || lower.endsWith(".kt")) return "java";
  if (lower.endsWith(".c") || lower.endsWith(".h") || lower.endsWith(".cpp") || lower.endsWith(".hpp") || lower.endsWith(".cc")) return "cpp";
  if (lower.endsWith(".cs")) return "csharp";
  if (lower.endsWith(".css") || lower.endsWith(".scss") || lower.endsWith(".less")) return "css";
  if (lower.endsWith(".html") || lower.endsWith(".htm") || lower.endsWith(".xml") || lower.endsWith(".svg")) return "xml";
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return "yaml";
  if (lower.endsWith(".toml")) return "toml";
  if (lower.endsWith(".sh") || lower.endsWith(".bash") || lower.endsWith(".zsh") || lower.endsWith(".ps1")) return "bash";
  if (lower.endsWith(".md") || lower.endsWith(".mdx")) return "markdown";
  return undefined;
}

/** Tokenize a code line for syntax coloring while strictly stripping any italic class (DESIGN.md zero-italic rule). */
export function tokenizeSafeCodeLine(line: string, filePath?: string): SyntaxToken[] {
  const lang = filePath ? inferLanguageFromPath(filePath) : undefined;
  return tokenizeCodeLine(line, lang).map((tok) => ({
    text: tok.text,
    cls: tok.cls ? tok.cls.replace(/\bitalic\b/g, "").trim() : undefined,
  }));
}

export function splitFilePath(fullPath: string): { dir: string; name: string } {
  const normalized = fullPath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  if (idx === -1) return { dir: "", name: normalized };
  return {
    dir: normalized.slice(0, idx),
    name: normalized.slice(idx + 1),
  };
}

export function statusBadgeStyle(code: string): { bg: string; fg: string; label: string } {
  switch (code) {
    case "A":
      return { bg: "var(--status-ok-soft)", fg: "var(--status-ok)", label: "A" };
    case "D":
      return { bg: "var(--status-err-soft)", fg: "var(--status-err)", label: "D" };
    case "R":
    case "C":
      return { bg: "var(--accent-cyan-soft)", fg: "var(--accent-cyan)", label: code };
    case "U":
    case "?":
      return { bg: "var(--accent-teal-soft)", fg: "var(--accent-teal)", label: "U" };
    case "M":
    default:
      return { bg: "var(--status-warn-soft)", fg: "var(--status-warn)", label: code || "M" };
  }
}

export interface ConflictMarkerSpan {
  start: number;
  end: number;
  ours: string;
  theirs: string;
}

const CONFLICT_BLOCK_RE =
  /^<{7}[^\n]*\r?\n([\s\S]*?)(?:^\|{7}[^\n]*\r?\n[\s\S]*?)?^={7}\r?\n([\s\S]*?)^>{7}[^\n]*(?:\r?\n|$)/gm;

export function countConflictMarkers(text: string): number {
  CONFLICT_BLOCK_RE.lastIndex = 0;
  let count = 0;
  while (CONFLICT_BLOCK_RE.exec(text) !== null) {
    count += 1;
  }
  return count;
}

/**
 * Rebuild merged conflict text from the original conflict working tree by applying per-hunk user choices.
 * Falls back cleanly if conflict markers cannot be matched by index.
 */
export function applyHunkChoicesToText(
  originalMerged: string,
  hunks: ConflictHunk[],
  choices: Record<number, ConflictChoice>
): string {
  CONFLICT_BLOCK_RE.lastIndex = 0;
  let blockIdx = 0;
  let matchedAny = false;

  const replaced = originalMerged.replace(CONFLICT_BLOCK_RE, (fullMatch, oursBody: string, theirsBody: string) => {
    matchedAny = true;
    const hunk = hunks[blockIdx];
    const key = hunk ? hunk.index : blockIdx;
    const choice = choices[key];
    blockIdx += 1;
    if (!choice) return fullMatch;

    const oursClean = oursBody.replace(/\r?\n$/, "");
    const theirsClean = theirsBody.replace(/\r?\n$/, "");
    const trailingNewline = fullMatch.endsWith("\n") ? "\n" : "";

    if (choice === "ours") return `${oursClean}${trailingNewline}`;
    if (choice === "theirs") return `${theirsClean}${trailingNewline}`;
    return `${oursClean}\n${theirsClean}${trailingNewline}`;
  });

  if (matchedAny) return replaced;

  // Fallback when working tree text lacks raw markers: apply single-hunk choice directly if available
  const firstHunk = hunks[0];
  if (firstHunk && choices[firstHunk.index]) {
    const choice = choices[firstHunk.index];
    if (choice === "ours") return firstHunk.ours;
    if (choice === "theirs") return firstHunk.theirs;
    return `${firstHunk.ours}\n${firstHunk.theirs}`;
  }

  return originalMerged;
}
