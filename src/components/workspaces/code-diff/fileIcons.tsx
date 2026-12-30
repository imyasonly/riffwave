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
  "cargo.toml": { icon: (c) => <Settings2 className={c} />, color: "var(--accent-primary)" },
  "cargo.lock": { icon: (c) => <FileLock2 className={c} />, color: "var(--text-muted)" },
  "package.json": { icon: (c) => <FileJson className={c} />, color: "var(--status-ok)" },
  "pnpm-lock.yaml": { icon: (c) => <FileLock2 className={c} />, color: "var(--text-muted)" },
  "package-lock.json": { icon: (c) => <FileLock2 className={c} />, color: "var(--text-muted)" },
  "tsconfig.json": { icon: (c) => <Settings2 className={c} />, color: "var(--accent-cyan)" },
  "vite.config.ts": { icon: (c) => <Settings2 className={c} />, color: "var(--accent-violet)" },
  dockerfile: { icon: (c) => <TerminalSquare className={c} />, color: "var(--accent-cyan)" },
  ".gitignore": { icon: (c) => <Settings2 className={c} />, color: "var(--text-muted)" },
  ".env": { icon: (c) => <FileLock2 className={c} />, color: "var(--status-warn)" },
  ".env.local": { icon: (c) => <FileLock2 className={c} />, color: "var(--status-warn)" },
  ".env.example": { icon: (c) => <Settings2 className={c} />, color: "var(--status-warn)" },
  makefile: { icon: (c) => <TerminalSquare className={c} />, color: "var(--text-secondary)" },
};

const BY_EXT: Record<string, IconSpec> = {
  ts: { icon: (c) => <Code2 className={c} />, color: "var(--accent-cyan)" },
  mts: { icon: (c) => <Code2 className={c} />, color: "var(--accent-cyan)" },
  cts: { icon: (c) => <Code2 className={c} />, color: "var(--accent-cyan)" },
  tsx: { icon: (c) => <Code2 className={c} />, color: "var(--accent-cyan)" },
  js: { icon: (c) => <Code2 className={c} />, color: "var(--status-warn)" },
  mjs: { icon: (c) => <Code2 className={c} />, color: "var(--status-warn)" },
  cjs: { icon: (c) => <Code2 className={c} />, color: "var(--status-warn)" },
  jsx: { icon: (c) => <Code2 className={c} />, color: "var(--accent-orange)" },
  rs: { icon: (c) => <FileCode2 className={c} />, color: "var(--accent-primary)" },
  py: { icon: (c) => <FileCode2 className={c} />, color: "var(--accent-cyan)" },
  go: { icon: (c) => <FileCode2 className={c} />, color: "var(--accent-cyan)" },
  java: { icon: (c) => <FileCode2 className={c} />, color: "var(--accent-primary)" },
  kt: { icon: (c) => <FileCode2 className={c} />, color: "var(--accent-violet)" },
  c: { icon: (c) => <FileCode2 className={c} />, color: "var(--accent-cyan)" },
  h: { icon: (c) => <FileCode2 className={c} />, color: "var(--accent-violet)" },
  cpp: { icon: (c) => <FileCode2 className={c} />, color: "var(--accent-cyan)" },
  hpp: { icon: (c) => <FileCode2 className={c} />, color: "var(--accent-violet)" },
  cs: { icon: (c) => <FileCode2 className={c} />, color: "var(--status-ok)" },
  json: { icon: (c) => <Braces className={c} />, color: "var(--status-warn)" },
  jsonc: { icon: (c) => <Braces className={c} />, color: "var(--status-warn)" },
  toml: { icon: (c) => <Settings2 className={c} />, color: "var(--text-secondary)" },
  ini: { icon: (c) => <Settings2 className={c} />, color: "var(--text-secondary)" },
  conf: { icon: (c) => <Settings2 className={c} />, color: "var(--text-secondary)" },
  yml: { icon: (c) => <Settings2 className={c} />, color: "var(--status-err)" },
  yaml: { icon: (c) => <Settings2 className={c} />, color: "var(--status-err)" },
  md: { icon: (c) => <FileText className={c} />, color: "var(--accent-cyan)" },
  mdx: { icon: (c) => <FileText className={c} />, color: "var(--accent-cyan)" },
  txt: { icon: (c) => <FileText className={c} />, color: "var(--text-muted)" },
  css: { icon: (c) => <FileType className={c} />, color: "var(--accent-violet)" },
  scss: { icon: (c) => <FileType className={c} />, color: "var(--accent-violet)" },
  less: { icon: (c) => <FileType className={c} />, color: "var(--accent-violet)" },
  html: { icon: (c) => <Globe className={c} />, color: "var(--accent-primary)" },
  htm: { icon: (c) => <Globe className={c} />, color: "var(--accent-primary)" },
  vue: { icon: (c) => <Code2 className={c} />, color: "var(--status-ok)" },
  svelte: { icon: (c) => <Code2 className={c} />, color: "var(--accent-primary)" },
  xml: { icon: (c) => <Globe className={c} />, color: "var(--status-warn)" },
  svg: { icon: (c) => <FileImage className={c} />, color: "var(--status-warn)" },
  png: { icon: (c) => <FileImage className={c} />, color: "var(--status-ok)" },
  jpg: { icon: (c) => <FileImage className={c} />, color: "var(--status-ok)" },
  jpeg: { icon: (c) => <FileImage className={c} />, color: "var(--status-ok)" },
  webp: { icon: (c) => <FileImage className={c} />, color: "var(--status-ok)" },
  gif: { icon: (c) => <FileImage className={c} />, color: "var(--accent-violet)" },
  ico: { icon: (c) => <FileImage className={c} />, color: "var(--status-warn)" },
  sql: { icon: (c) => <Database className={c} />, color: "var(--status-warn)" },
  csv: { icon: (c) => <FileSpreadsheet className={c} />, color: "var(--status-ok)" },
  sh: { icon: (c) => <TerminalSquare className={c} />, color: "var(--status-ok)" },
  bash: { icon: (c) => <TerminalSquare className={c} />, color: "var(--status-ok)" },
  zsh: { icon: (c) => <TerminalSquare className={c} />, color: "var(--status-ok)" },
  ps1: { icon: (c) => <TerminalSquare className={c} />, color: "var(--accent-cyan)" },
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
