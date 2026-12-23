import type { ReactNode } from "react";
import {
  Braces,
  Code2,
  Database,
  FileCode2,
  FileImage,
  FileJson,
  FileLock2,
  FileSpreadsheet,
  FileText,
  FileType,
  Globe,
  Settings2,
  TerminalSquare,
} from "lucide-react";

interface IconSpec {
  icon: (className: string) => ReactNode;
  color: string;
}

const BY_BASENAME: Record<string, IconSpec> = {
  "cargo.toml": { icon: (c) => <Settings2 className={c} />, color: "#e56b24" },
  "cargo.lock": { icon: (c) => <FileLock2 className={c} />, color: "var(--text-muted)" },
  "package.json": { icon: (c) => <FileJson className={c} />, color: "#34c77b" },
  "pnpm-lock.yaml": { icon: (c) => <FileLock2 className={c} />, color: "var(--text-muted)" },
  "package-lock.json": { icon: (c) => <FileLock2 className={c} />, color: "var(--text-muted)" },
  "tsconfig.json": { icon: (c) => <Settings2 className={c} />, color: "#58a6ff" },
  "vite.config.ts": { icon: (c) => <Settings2 className={c} />, color: "#9e8cfc" },
  dockerfile: { icon: (c) => <TerminalSquare className={c} />, color: "#38bdf8" },
  ".gitignore": { icon: (c) => <Settings2 className={c} />, color: "var(--text-muted)" },
  ".env": { icon: (c) => <FileLock2 className={c} />, color: "#e5a534" },
  ".env.local": { icon: (c) => <FileLock2 className={c} />, color: "#e5a534" },
  ".env.example": { icon: (c) => <Settings2 className={c} />, color: "#e5a534" },
  makefile: { icon: (c) => <TerminalSquare className={c} />, color: "var(--text-secondary)" },
};

const BY_EXT: Record<string, IconSpec> = {
  ts: { icon: (c) => <Code2 className={c} />, color: "#58a6ff" },
  mts: { icon: (c) => <Code2 className={c} />, color: "#58a6ff" },
  cts: { icon: (c) => <Code2 className={c} />, color: "#58a6ff" },
  tsx: { icon: (c) => <Code2 className={c} />, color: "#38bdf8" },
  js: { icon: (c) => <Code2 className={c} />, color: "#e5a534" },
  mjs: { icon: (c) => <Code2 className={c} />, color: "#e5a534" },
  cjs: { icon: (c) => <Code2 className={c} />, color: "#e5a534" },
  jsx: { icon: (c) => <Code2 className={c} />, color: "#f5a97f" },
  rs: { icon: (c) => <FileCode2 className={c} />, color: "#e56b24" },
  py: { icon: (c) => <FileCode2 className={c} />, color: "#58a6ff" },
  go: { icon: (c) => <FileCode2 className={c} />, color: "#38bdf8" },
  java: { icon: (c) => <FileCode2 className={c} />, color: "#e56b24" },
  kt: { icon: (c) => <FileCode2 className={c} />, color: "#9e8cfc" },
  c: { icon: (c) => <FileCode2 className={c} />, color: "#79b8ff" },
  h: { icon: (c) => <FileCode2 className={c} />, color: "#9e8cfc" },
  cpp: { icon: (c) => <FileCode2 className={c} />, color: "#58a6ff" },
  hpp: { icon: (c) => <FileCode2 className={c} />, color: "#9e8cfc" },
  cs: { icon: (c) => <FileCode2 className={c} />, color: "#34c77b" },
  json: { icon: (c) => <Braces className={c} />, color: "#e5a534" },
  jsonc: { icon: (c) => <Braces className={c} />, color: "#e5a534" },
  toml: { icon: (c) => <Settings2 className={c} />, color: "var(--text-secondary)" },
  ini: { icon: (c) => <Settings2 className={c} />, color: "var(--text-secondary)" },
  conf: { icon: (c) => <Settings2 className={c} />, color: "var(--text-secondary)" },
  yml: { icon: (c) => <Settings2 className={c} />, color: "#ef6461" },
  yaml: { icon: (c) => <Settings2 className={c} />, color: "#ef6461" },
  md: { icon: (c) => <FileText className={c} />, color: "#79b8ff" },
  mdx: { icon: (c) => <FileText className={c} />, color: "#79b8ff" },
  txt: { icon: (c) => <FileText className={c} />, color: "var(--text-muted)" },
  css: { icon: (c) => <FileType className={c} />, color: "#9e8cfc" },
  scss: { icon: (c) => <FileType className={c} />, color: "#c792ea" },
  less: { icon: (c) => <FileType className={c} />, color: "#9e8cfc" },
  html: { icon: (c) => <Globe className={c} />, color: "#e56b24" },
  htm: { icon: (c) => <Globe className={c} />, color: "#e56b24" },
  vue: { icon: (c) => <Code2 className={c} />, color: "#34c77b" },
  svelte: { icon: (c) => <Code2 className={c} />, color: "#e56b24" },
  xml: { icon: (c) => <Globe className={c} />, color: "#e5a534" },
  svg: { icon: (c) => <FileImage className={c} />, color: "#e5a534" },
  png: { icon: (c) => <FileImage className={c} />, color: "#34c77b" },
  jpg: { icon: (c) => <FileImage className={c} />, color: "#34c77b" },
  jpeg: { icon: (c) => <FileImage className={c} />, color: "#34c77b" },
  webp: { icon: (c) => <FileImage className={c} />, color: "#34c77b" },
  gif: { icon: (c) => <FileImage className={c} />, color: "#9e8cfc" },
  ico: { icon: (c) => <FileImage className={c} />, color: "#e5a534" },
  sql: { icon: (c) => <Database className={c} />, color: "#e5a534" },
  csv: { icon: (c) => <FileSpreadsheet className={c} />, color: "#34c77b" },
  sh: { icon: (c) => <TerminalSquare className={c} />, color: "#34c77b" },
  bash: { icon: (c) => <TerminalSquare className={c} />, color: "#34c77b" },
  zsh: { icon: (c) => <TerminalSquare className={c} />, color: "#34c77b" },
  ps1: { icon: (c) => <TerminalSquare className={c} />, color: "#58a6ff" },
  lock: { icon: (c) => <FileLock2 className={c} />, color: "var(--text-muted)" },
};

export function FileTypeIcon({
  path,
  language,
  className = "w-3.5 h-3.5 shrink-0",
}: {
  path: string;
  language?: string;
  className?: string;
}) {
  const base = (path.split(/[\\/]/).pop() ?? path).toLowerCase();
  const byName = BY_BASENAME[base];
  if (byName) {
    return (
      <span className="inline-flex items-center justify-center shrink-0" style={{ color: byName.color }}>
        {byName.icon(className)}
      </span>
    );
  }
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 ? base.slice(dot + 1) : (language ?? "").toLowerCase();
  const spec = BY_EXT[ext] ?? { icon: (c: string) => <FileText className={c} />, color: "var(--text-muted)" };
  return (
    <span className="inline-flex items-center justify-center shrink-0" style={{ color: spec.color }}>
      {spec.icon(className)}
    </span>
  );
}
