import type { ReviewSource } from "./review";
import type {
  DiagnosticContext,
  FileTreeNode,
  SearchMatchItem,
  SymbolKind,
  WordDiffLine,
} from "@/types/riffwave";

export type EditorPaneId = "left" | "right";

export type DiffSourceKind = "git_head" | "disk" | "buffer" | "file" | "paste";

export interface DiffSourceSpec {
  kind: DiffSourceKind;
  path?: string;
  label?: string;
  text?: string;
}

export interface GitDiffTabMeta {
  mode: "working" | "commit";
  filePath: string;
  repoRoot?: string;
  staged?: boolean;
  commitOid?: string;
  commitShortOid?: string;
  commitSubject?: string;
  parentOid?: string;
}

export interface PaneTab {
  id: string;
  kind: "file" | "diff" | "git_diff" | "review";
  review?: ReviewSource;
  /** Relative file path for `kind: "file"`, or target path for `kind: "diff" | "git_diff"` */
  path: string;
  name: string;
  language?: string;
  pinned?: boolean;
  readOnly?: boolean;
  /** Present when `kind === "diff"` */
  diff?: {
    left: DiffSourceSpec;
    right: DiffSourceSpec;
  };
  /** Present when `kind === "git_diff"` */
  gitDiff?: GitDiffTabMeta;
}

export interface ClosedTabEntry {
  tab: PaneTab;
  paneId: EditorPaneId;
  index: number;
}

export interface EditorBufferState {
  path: string;
  savedContent: string;
  draftContent: string;
  fileSize: number;
  totalLines: number;
  language: string;
  loaded: boolean;
  loading: boolean;
  readOnly?: boolean;
  isBinary?: boolean;
  blockedReason: string | null;
}

export interface GroupedSearchFile {
  path: string;
  name: string;
  dir: string;
  matches: SearchMatchItem[];
}

export interface SplitDiffRow {
  left: WordDiffLine | null;
  right: WordDiffLine | null;
}

export function getFileName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || path;
}

export function getParentDir(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx > 0 ? normalized.slice(0, idx) : "";
}

export function joinRelativePath(dir: string, name: string): string {
  const cleanDir = dir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const cleanName = name.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!cleanDir) return cleanName;
  if (!cleanName) return cleanDir;
  return `${cleanDir}/${cleanName}`;
}

export function getSymbolKindBadge(kind: SymbolKind | null | undefined): {
  short: string;
  color: string;
} {
  switch (kind) {
    case "function":
      return { short: "fn", color: "var(--syn-fn)" };
    case "method":
      return { short: "m", color: "var(--syn-fn)" };
    case "struct":
      return { short: "S", color: "var(--syn-type)" };
    case "class":
      return { short: "C", color: "var(--syn-type)" };
    case "enum":
      return { short: "E", color: "var(--accent-orange)" };
    case "interface":
      return { short: "I", color: "var(--accent-cyan)" };
    case "trait":
      return { short: "T", color: "var(--accent-violet)" };
    case "type":
      return { short: "t", color: "var(--syn-type)" };
    case "module":
      return { short: "mod", color: "var(--text-secondary)" };
    case "constant":
      return { short: "c", color: "var(--syn-num)" };
    case "variable":
      return { short: "v", color: "var(--text-secondary)" };
    case "section":
      return { short: "#", color: "var(--accent-primary)" };
    case "selector":
      return { short: ".", color: "var(--accent-teal)" };
    case "element":
      return { short: "<>", color: "var(--accent-orange)" };
    case "table":
      return { short: "TBL", color: "var(--accent-primary)" };
    case "view":
      return { short: "VW", color: "var(--accent-cyan)" };
    case "index":
      return { short: "IDX", color: "var(--accent-orange)" };
    case "trigger":
      return { short: "TRG", color: "var(--accent-violet)" };
    default:
      return { short: "·", color: "var(--text-muted)" };
  }
}

export function parseGlobList(raw: string): string[] {
  return raw
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Collect all directory paths in a file tree for Expand/Collapse All actions */
export function collectDirPaths(nodes: FileTreeNode[]): string[] {
  const dirs: string[] = [];
  for (const node of nodes) {
    if (node.isDir) {
      dirs.push(node.path);
      if (node.children) {
        dirs.push(...collectDirPaths(node.children));
      }
    }
  }
  return dirs;
}

export function buildGitStatusColor(status: string | undefined): string {
  if (!status) return "var(--text-muted)";
  const upper = status.toUpperCase();
  if (upper.includes("M")) return "var(--status-warn)";
  if (upper.includes("A") || upper === "?") return "var(--status-ok)";
  if (upper.includes("D") || upper.includes("U")) return "var(--status-err)";
  if (upper.includes("R")) return "var(--accent-cyan)";
  return "var(--text-muted)";
}

export function inferLanguageTag(path: string, explicit?: string): string {
  if (explicit && explicit !== "text" && explicit !== "plain" && explicit !== "plaintext") return explicit;
  const lower = path.toLowerCase();
  const base = lower.split(/[\\/]/).pop() || lower;
  if (base === "dockerfile" || base === "containerfile" || base.startsWith("dockerfile.")) return "dockerfile";
  if (base === "makefile" || base === "gnumakefile" || base === "justfile") return "makefile";
  if (base === "cargo.lock") return "toml";
  if (base === "caddyfile") return "caddy";
  if (base === "nginx.conf") return "nginx";
  if (base === ".env" || base.startsWith(".env.")) return "dotenv";
  if (base === ".gitignore" || base === ".ignore" || base === ".dockerignore") return "gitignore";
  if (base === ".editorconfig" || base === ".gitattributes") return "ini";

  const ext = lower.includes(".") ? lower.slice(lower.lastIndexOf(".") + 1) : "";
  const map: Record<string, string> = {
    rs: "rust",
    ts: "typescript",
    mts: "typescript",
    cts: "typescript",
    tsx: "tsx",
    js: "javascript",
    mjs: "javascript",
    cjs: "javascript",
    jsx: "jsx",
    json: "json",
    jsonc: "jsonc",
    json5: "jsonc",
    jsonl: "jsonl",
    ndjson: "jsonl",
    toml: "toml",
    yaml: "yaml",
    yml: "yaml",
    md: "markdown",
    markdown: "markdown",
    mdx: "markdown",
    adoc: "asciidoc",
    asciidoc: "asciidoc",
    rst: "rst",
    css: "css",
    scss: "scss",
    sass: "scss",
    less: "less",
    html: "html",
    htm: "html",
    xml: "xml",
    xaml: "xml",
    plist: "xml",
    svg: "svg",
    py: "python",
    pyi: "python",
    go: "go",
    java: "java",
    kt: "kotlin",
    kts: "kotlin",
    groovy: "groovy",
    gradle: "groovy",
    c: "c",
    h: "c",
    cpp: "cpp",
    cc: "cpp",
    cxx: "cpp",
    hpp: "cpp",
    cs: "csharp",
    fs: "fsharp",
    fsx: "fsharp",
    php: "php",
    rb: "ruby",
    swift: "swift",
    zig: "zig",
    lua: "lua",
    dart: "dart",
    ex: "elixir",
    exs: "elixir",
    erl: "erlang",
    hs: "haskell",
    ml: "ocaml",
    clj: "clojure",
    scala: "scala",
    jl: "julia",
    r: "r",
    sol: "solidity",
    glsl: "glsl",
    wgsl: "wgsl",
    tex: "latex",
    bib: "latex",
    sh: "shell",
    bash: "shell",
    zsh: "shell",
    fish: "shell",
    ps1: "powershell",
    bat: "batch",
    cmd: "batch",
    sql: "sql",
    ddl: "sql",
    dml: "sql",
    psql: "sql",
    mysql: "sql",
    sqlite: "sql",
    hql: "sql",
    plsql: "sql",
    graphql: "graphql",
    gql: "graphql",
    proto: "proto",
    prisma: "prisma",
    tf: "terraform",
    tfvars: "terraform",
    hcl: "terraform",
    vue: "vue",
    svelte: "svelte",
    astro: "astro",
    ini: "ini",
    cfg: "ini",
    conf: "ini",
    properties: "properties",
    env: "dotenv",
    http: "http",
    rest: "http",
    diff: "diff",
    patch: "diff",
    log: "log",
    csv: "csv",
    tsv: "tsv",
    png: "image",
    jpg: "image",
    jpeg: "image",
    gif: "image",
    webp: "image",
    bmp: "image",
    ico: "image",
    avif: "image",
    pdf: "pdf",
    xlsx: "xlsx",
    docx: "docx",
    zip: "archive",
    jar: "archive",
    whl: "archive",
    apk: "archive",
    wasm: "wasm",
  };
  return map[ext] || explicit || "plaintext";
}

/** Semantic language indicator dot color using only CSS variables from src/index.css */
export function getLanguageDotColor(path: string, language?: string): string {
  const lang = inferLanguageTag(path, language);
  switch (lang) {
    case "rust":
    case "toml":
    case "xml":
    case "svg":
      return "var(--accent-orange)";
    case "typescript":
    case "tsx":
    case "go":
    case "css":
    case "scss":
    case "less":
    case "csv":
    case "tsv":
    case "xlsx":
      return "var(--accent-cyan)";
    case "javascript":
    case "jsx":
    case "log":
    case "json":
    case "jsonc":
    case "jsonl":
      return "var(--status-warn)";
    case "python":
    case "shell":
    case "powershell":
    case "dotenv":
    case "env":
    case "image":
      return "var(--accent-teal)";
    case "markdown":
    case "yaml":
    case "sql":
    case "graphql":
    case "prisma":
    case "docx":
    case "pdf":
      return "var(--accent-violet)";
    default:
      return "var(--text-muted)";
  }
}

/** Strip italic classes from syntax tokens to uphold the zero-italic typography rule */
export function sanitizeTokenClass(cls?: string): string | undefined {
  if (!cls) return undefined;
  const cleaned = cls.replace(/\bitalic\b/g, "").trim();
  return cleaned || undefined;
}

/** Filter file tree recursively by query while keeping ancestor directories of matches */
export function filterFileTree(nodes: FileTreeNode[], rawQuery: string): FileTreeNode[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return nodes;

  const result: FileTreeNode[] = [];
  for (const node of nodes) {
    if (node.isDir) {
      const filteredChildren = node.children ? filterFileTree(node.children, q) : [];
      const selfMatches =
        node.name.toLowerCase().includes(q) || node.path.toLowerCase().includes(q);
      if (filteredChildren.length > 0 || selfMatches) {
        result.push({
          ...node,
          children: filteredChildren.length > 0 ? filteredChildren : node.children,
        });
      }
    } else if (
      node.name.toLowerCase().includes(q) ||
      node.path.toLowerCase().includes(q)
    ) {
      result.push(node);
    }
  }
  return result;
}

export function countTreeFiles(nodes: FileTreeNode[]): number {
  let count = 0;
  for (const node of nodes) {
    if (node.isDir) {
      if (node.children) count += countTreeFiles(node.children);
    } else {
      count += 1;
    }
  }
  return count;
}

export function groupSearchMatches(matches: SearchMatchItem[]): GroupedSearchFile[] {
  const byPath = new Map<string, SearchMatchItem[]>();
  for (const item of matches) {
    const existing = byPath.get(item.path);
    if (existing) {
      existing.push(item);
    } else {
      byPath.set(item.path, [item]);
    }
  }

  return Array.from(byPath.entries()).map(([path, items]) => ({
    path,
    name: getFileName(path),
    dir: getParentDir(path),
    matches: items,
  }));
}

/** Align hunk lines into horizontally synchronized left/right rows for Side-by-Side Split Diff */
export function alignSplitRows(lines: WordDiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let i = 0;

  while (i < lines.length) {
    const current = lines[i];
    if (current.kind === "context") {
      rows.push({ left: current, right: current });
      i += 1;
      continue;
    }

    const removed: WordDiffLine[] = [];
    const added: WordDiffLine[] = [];

    while (i < lines.length && lines[i].kind !== "context") {
      if (lines[i].kind === "removed") {
        removed.push(lines[i]);
      } else {
        added.push(lines[i]);
      }
      i += 1;
    }

    const maxLen = Math.max(removed.length, added.length);
    for (let k = 0; k < maxLen; k += 1) {
      rows.push({
        left: removed[k] ?? null,
        right: added[k] ?? null,
      });
    }
  }

  return rows;
}

export function buildCodeDiagnostic(params: {
  title: string;
  summary: string;
  filePath?: string;
  excerpt: string;
  suggestedPromptZh: string;
  metadata?: Record<string, string>;
}): DiagnosticContext {
  return {
    id: `diag-code-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
    source: "code_snippet",
    severity: "info",
    title: params.title,
    summary: params.summary,
    createdAt: new Date().toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }),
    filePath: params.filePath,
    metadata: params.metadata ?? {},
    rawExcerpt: params.excerpt,
    suggestedPromptZh: params.suggestedPromptZh,
  };
}
