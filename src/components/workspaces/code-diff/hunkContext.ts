// 仅序列化当前变更块，避免把其他文件或完整补丁带进提问。
import type { GitDiffHunk } from "@/types/riffwave";

export function hunkContext(hunk: GitDiffHunk, filePath: string, source: string) {
  const limit = 8000;
  let excerpt = hunk.header;
  let truncated = excerpt.length > limit;
  let first: number | undefined;
  let last: number | undefined;
  let cursor = Math.max(1, hunk.newStart);
  for (const line of hunk.lines) {
    const prefix = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
    const remaining = limit - excerpt.length;
    if (remaining < 3) {
      truncated = true;
      break;
    }
    excerpt += "\n" + prefix + line.content.slice(0, remaining - 2);
    if (line.kind !== "context") {
      first ??= line.newLine ?? cursor;
      last = line.newLine ?? cursor;
    }
    if (line.kind !== "del") cursor = (line.newLine ?? cursor) + 1;
    if (line.content.length > remaining - 2) {
      truncated = true;
      break;
    }
  }
  const start = first ?? Math.max(1, hunk.newStart);
  const end = last ?? start;
  const range = start === end ? `L${start}` : `L${start}–${end}`;
  return {
    title: `审查变更 · ${filePath.split(/[\\/]/).pop()} ${range}`,
    filePath,
    summary: `${source} · ${filePath} · ${range}${truncated ? " · 内容已截断" : ""}`,
    metadata: { language: "diff", startLine: String(start), endLine: String(end) },
    excerpt: excerpt.slice(0, limit).replace(/[\uD800-\uDBFF]$/, ""),
    suggestedPromptZh: "请只审查这个变更块，按严重程度列出能复现的问题、影响和最小修复建议，标注文件路径与行号。先不要修改文件。",
  };
}
