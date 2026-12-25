// 预览使用原文件的行号。选择变更后一次重建文本，避免前一块增删导致后续块错位。
import type { WordDiffResult } from "@/types/riffwave";

export interface PatchBlock {
  start: number;
  before: string[];
  after: string[];
}

export interface FilePatch {
  path: string;
  blocks: PatchBlock[];
  firstLine?: number;
}

function relativePath(path: string) {
  if (!path || path !== path.trim() || /[\x00-\x1f\\:*?"<>|]/.test(path) ||
    path.split("/").some((p) => !p || Object.hasOwn(Object.prototype, p) || /[. ]$/.test(p) || /^\.git$/i.test(p) || /^(?:con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p))) {
    throw new Error("补丁只能修改工作区内的普通文件");
  }
  return path;
}

export function parseUnifiedPatch(text: string): FilePatch[] {
  if (text.length > 512_000 || text.includes("\0")) throw new Error("补丁过大或包含二进制内容");
  const rows = text.replace(/\r\n/g, "\n").split("\n");
  const files: FilePatch[] = [];
  const seen = new Set<string>();
  let i = 0;
  let count = 0;
  while (i < rows.length) {
    if (!rows[i].trim()) { i++; continue; }
    if (rows[i].startsWith("diff --git ")) i++;
    if (rows[i]?.startsWith("index ")) i++;
    if (!rows[i]?.startsWith("--- ") || !rows[i + 1]?.startsWith("+++ ")) {
      throw new Error(`第 ${i + 1} 行缺少标准文件头，仅支持现有文本文件的 unified diff`);
    }
    const old = rows[i++].slice(4).split("\t")[0];
    const next = rows[i++].slice(4).split("\t")[0];
    const path = relativePath(old === next ? old : old.replace(/^a\//, ""));
    if (old !== next && (old !== "a/" + path || next !== "b/" + path)) {
      throw new Error("暂不支持创建、删除或重命名文件");
    }
    if (seen.has(path.toLowerCase())) throw new Error(`补丁路径重复：${path}`);
    seen.add(path.toLowerCase());
    if (seen.size > 32) throw new Error("请将补丁拆分为每次不超过 32 个文件");
    const blocks: PatchBlock[] = [];
    let end = 0;
    let delta = 0;
    while (rows[i]?.startsWith("@@")) {
      const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(rows[i++]);
      if (!header || ++count > 300) throw new Error("变更块格式异常或数量超过 300");
      const oldCount = Number(header[2] ?? 1);
      const newCount = Number(header[4] ?? 1);
      const start = Number(header[1]) - (oldCount ? 1 : 0);
      const target = Number(header[3]) - (newCount ? 1 : 0);
      if (!Number.isSafeInteger(start) || start < end || target !== start + delta || !(oldCount || newCount)) {
        throw new Error(`变更块范围不一致：${path}`);
      }
      const before: string[] = [], after: string[] = [];
      while (before.length < oldCount || after.length < newCount) {
        const line = rows[i++];
        if (!line || !/^[ +\-]/.test(line)) throw new Error(`补丁不完整：${path}`);
        if (line[0] !== "+") before.push(line.slice(1));
        if (line[0] !== "-") after.push(line.slice(1));
      }
      if (before.length !== oldCount || after.length !== newCount) throw new Error(`补丁行数不一致：${path}`);
      blocks.push({ start, before, after });
      end = start + oldCount;
      delta += newCount - oldCount;
    }
    if (!blocks.length) throw new Error(`没有可用变更块：${path}`);
    files.push({ path, blocks });
  }
  if (!files.length) throw new Error("没有可预览的补丁");
  return files;
}

function mergeLines(original: string[], blocks: PatchBlock[]) {
  let cursor = 0;
  const result: string[] = [];
  for (const { start, before, after } of blocks) {
    if (start < cursor || start > original.length || before.some((line, j) => line !== original[start + j])) {
      throw new Error(`第 ${start + 1} 行与补丁不匹配，请根据最新代码重新生成`);
    }
    while (cursor < start) result.push(original[cursor++]);
    for (const line of after) result.push(line);
    cursor += before.length;
  }
  return result.concat(original.slice(cursor));
}

export function applyFilePatch(text: string, blocks: PatchBlock[]) {
  if (!blocks.length) return text;
  if (text.includes("\0") || (text.includes("\r") && /(?<!\r)\n|\r(?!\n)/.test(text))) {
    throw new Error("无法安全合并二进制内容或混合换行符");
  }
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text ? text.split(eol) : [];
  const trailing = text.endsWith("\n");
  if (trailing) lines.pop();
  const result = mergeLines(lines, blocks);
  return result.join(eol) + (trailing && result.length ? eol : "");
}

export function applyInlinePatch(text: string, blocks: PatchBlock[]) {
  return mergeLines(text.split(/\r?\n/), blocks).join(text.includes("\r\n") ? "\r\n" : "\n");
}

export function inlineBlocks(text: string, replacement: string, diff: WordDiffResult): PatchBlock[] {
  const before = text.split(/\r?\n/);
  const after = replacement.split(/\r?\n/);
  const blocks: PatchBlock[] = [];
  for (const hunk of diff.hunks) {
    let left = Math.max(0, hunk.oldStart - 1);
    let right = Math.max(0, hunk.newStart - 1);
    let block: PatchBlock | undefined;
    for (const line of hunk.lines) {
      if (line.kind === "context") {
        left++;
        right++;
        block = undefined;
        continue;
      }
      if (!block) {
        block = { start: left, before: [], after: [] };
        blocks.push(block);
      }
      if (line.kind === "removed") block.before.push(before[left++]);
      else block.after.push(after[right++]);
    }
  }
  // 不同引擎对空行、文件尾换行的分组有差异，不能完整复原时以整个选区预览。
  if (blocks.length && blocks.length <= 300 &&
      blocks.every((block) => block.start + block.before.length <= before.length && block.after.every((line) => line !== undefined)) &&
      mergeLines(before, blocks).join("\n") === after.join("\n")) return blocks;
  return [{ start: 0, before, after }];
}
