// 验证文件选择、按块合并和拒绝不完整或不安全的补丁。
import { test } from "node:test";
import assert from "node:assert/strict";
import { commitSelection, matchesIndex, toggleSelection } from "../src/components/workspaces/code-diff/commitSelection.ts";
import { applyFilePatch, applyInlinePatch, inlineBlocks, parseUnifiedPatch } from "../src/components/workspaces/code-diff/aiPatch.ts";

test("全选只覆盖可见可提交项，取消全选保留其他筛选下的选择", () => {
  const files = [{ path: "a", unstagedStatus: "M", stagedStatus: "M" }, { path: "b", isUntracked: true }, { path: "c", unstagedStatus: "M" }];
  const initial = new Set(["c"]);
  const visible = files.slice(0, 2);
  const dirty = new Set(["b"]);
  const scope = commitSelection(files, visible, initial, dirty);
  const all = toggleSelection(initial, scope.available, true);
  assert.deepEqual([...all], ["c", "a"]);
  assert.equal(scope.hidden, 1);
  const selected = commitSelection(files, visible, all, dirty);
  assert.equal(selected.count, 2);
  assert.equal(selected.all, true);
  assert.deepEqual(toggleSelection(all, selected.available, false), initial);
  assert.equal(commitSelection(files, files, all, new Set()).mixed, true);
  assert.equal(commitSelection(files, files, all, new Set(["c"])).blocked, true);
  assert.equal(matchesIndex(files, scope.staged), true);
  assert.equal(matchesIndex([...files, { path: "z", stagedStatus: "A" }], scope.staged), false);
  assert.equal(matchesIndex([...files, { path: "z", isConflicted: true }], scope.staged), false);
});

test("虚拟列表全选覆盖未渲染项，去掉部分暂存的重复计数", () => {
  const files = Array.from({length: 10000}, (_, i) => ({path: String(i), unstagedStatus: "M", stagedStatus: i === 1 ? "M" : null}));
  const scope = commitSelection(files, files, new Set(files.map((f) => f.path)), new Set());
  assert.equal(scope.count, 10000);
  assert.equal(scope.all, true);
});

const text = [
  "diff --git a/one.ts b/one.ts", "index 98765..12345 100644", "--- a/one.ts", "+++ b/one.ts",
  "@@ -1,2 +1,3 @@", " a", "-b", "+B", "+extra", "@@ -4 +5 @@", "-d", "+D",
  "--- a/中文 路径/test.ts", "+++ b/中文 路径/test.ts", "@@ -2 +2 @@", "-two", "+2",
].join("\n");

test("多个文件逐块勾选后按原行号合并，保留 CRLF 和文件尾", () => {
  const [one, two] = parseUnifiedPatch(text);
  assert.equal(two.path, "中文 路径/test.ts");
  assert.equal(applyFilePatch("a\r\nb\r\nc\r\nd\r\n", one.blocks), "a\r\nB\r\nextra\r\nc\r\nD\r\n");
  assert.equal(applyFilePatch("a\nb\nc\nd", [one.blocks[1]]), "a\nb\nc\nD");
  assert.equal(applyFilePatch("one\ntwo", two.blocks), "one\n2");
  assert.throws(() => applyFilePatch("a\nmanual\nc\nd", one.blocks));
  assert.throws(() => applyFilePatch("one\r\ntwo\n", two.blocks));
});

test("拒绝路径逃逸、重复路径、截断与错位的补丁", () => {
  for (const path of ["../x", "a/../../x", "/etc/a", "C:/tmp/a", ".git/config", "x\\..\\y", "NUL.txt"]) {
    assert.throws(() => parseUnifiedPatch(text.replaceAll("one.ts", path)));
  }
  assert.throws(() => parseUnifiedPatch(text + "\n" + text));
  assert.throws(() => parseUnifiedPatch(text.slice(0, -2)));
  assert.throws(() => parseUnifiedPatch(text.replace("-4 +5", "-2 +5")));
  assert.throws(() => parseUnifiedPatch(text.replace("b/one.ts\n@@", "b/another.ts\n@@")));
});

test("内联多个非连续改动可独立接受或全部拒绝", () => {
  const input = "a\r\nb\r\nc";
  const lines = ["removed", "added", "context", "removed", "added"].map((kind) => ({ kind }));
  const blocks = inlineBlocks(input, "A\nb\nC", { hunks: [{ oldStart: 1, newStart: 1, lines }] });
  assert.equal(blocks.length, 2);
  assert.equal(applyInlinePatch(input, [blocks[1]]), "a\r\nb\r\nC");
  assert.equal(applyInlinePatch(input, []), input);
});
