// 使用 Node 内置测试运行器验证审阅规则，无需打开桌面窗口。
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  editableTabPath,
  findMatchingHunkIndex,
  previewSlot,
  reviewGroups,
  reviewWindow,
  changedSpans, pairedLine, selectLines,
} from "../src/components/workspaces/code-diff/review.ts";

import { parseDraft, resolveDraft } from "../src/components/workspaces/git-pro/conflictDraft.ts";

const path = "src/account.ts";
const working = { mode: "working", filePath: path, staged: false };
const staged = { ...working, staged: true };
const next = { ...working, filePath: "src/order.ts" };
const tab = { kind: "git_diff", path, gitDiff: working };

test("部分暂存文件在两组中独立出现，筛选不改变实际提交数量或隐藏冲突", () => {
  const files = [
    { path, stagedStatus: "M", unstagedStatus: "M" },
    { path: "test.ts", stagedStatus: "A" },
    { path: "conflict.ts", stagedStatus: "U", unstagedStatus: "U", isConflicted: true },
    { path: "new.ts", isUntracked: true },
  ];
  const view = reviewGroups(files, "  ACCOUNT ");
  assert.equal(view.totalStaged, 2);
  assert.equal(view.totalUnstaged, 2);
  assert.equal(view.conflicts, 1);
  assert.deepEqual(view.queue, [{ filePath: path, staged: true }, { filePath: path, staged: false }]);
  assert.equal(reviewGroups(files, "missing").queue.length, 0);
});

test("普通预览可以替换，固定和有草稿的版本必须保留", () => {
  const dirty = new Set([path]);
  assert.equal(previewSlot([tab], next, new Set()), 0);
  assert.equal(previewSlot([tab], next, dirty), -1);
  assert.equal(previewSlot([tab], staged, dirty), -1);
  assert.equal(previewSlot([{ ...tab, pinned: true }], next, new Set()), -1);
  assert.equal(previewSlot([tab, { ...tab, gitDiff: staged }], staged, new Set()), 1);
  assert.equal(editableTabPath({ ...tab, gitDiff: staged }), null);
  assert.equal(editableTabPath(tab), path);
});

test("历史提交不覆盖工作区预览，重复打开同一版本复用现有标签", () => {
  const commit = { mode: "commit", filePath: path, commitOid: "1234" };
  const tabs = [tab, { ...tab, gitDiff: commit, pinned: true }];
  assert.equal(previewSlot(tabs, commit, new Set()), 1);
  assert.equal(previewSlot(tabs, { ...commit, commitOid: "5678" }, new Set()), -1);
  assert.equal(previewSlot(tabs, working, new Set([path])), 0);
});

test("按块暂存仅使用有唯一行号交集的 Git 块，不猜测顺序", () => {
  const changes = {
    modifiedStartLineNumber: 8, modifiedEndLineNumber: 9,
    originalStartLineNumber: 7, originalEndLineNumber: 0,
  };
  const before = { index: 0, lines: [{ kind: "context", newLine: 8 }, { kind: "add", newLine: 4 }] };
  const hit = { index: 7, lines: [{ kind: "add", newLine: 9 }] };
  const other = { index: 8, lines: [{ kind: "add", newLine: 8 }] };
  assert.equal(findMatchingHunkIndex(changes, [before]), null);
  assert.equal(findMatchingHunkIndex(changes, [before, hit]), 7);
  assert.equal(findMatchingHunkIndex(changes, [hit, other]), null);
  assert.equal(findMatchingHunkIndex({ ...changes, originalEndLineNumber: 7, modifiedEndLineNumber: 0 },
    [{ index: 5, lines: [{ kind: "del", oldLine: 7 }] }]), 5);
});

test("按高度查找窗口，支持一万个文件、跨文件滚动及末尾空窗口", () => {
  const rows = Array.from({ length: 10000 }, (_, i) => ({ top: i * 80, bottom: i * 80 + 80 }));
  assert.deepEqual(reviewWindow(rows, 799919, 800000), rows.slice(-2));
  assert.deepEqual(reviewWindow(rows, 799920, 800000), rows.slice(-1));
  assert.deepEqual(reviewWindow(rows, 800000, 800100), []);
  assert.deepEqual(reviewWindow([], -100, 1), []);
});

const conflict = "<<<<<<< HEAD\r\n我方\r\n||||||| base\r\n原文\r\n=======\r\n对方\r\n>>>>>>> incoming\r\n";
test("按草稿定位三方冲突，保留块外手工编辑、空行与换行风格", () => {
  const text = "手工改动\r\n" + conflict + "\r\n" + conflict;
  const draft = resolveDraft(text, "base", 1);
  assert.equal(draft, "手工改动\r\n" + conflict + "\r\n原文\r\n");
  assert.equal(resolveDraft(draft, "both"), "手工改动\r\n我方\r\n对方\r\n\r\n原文\r\n");
  assert.equal(resolveDraft("<<<<<<< HEAD\n=======\nb\n>>>>>>> x\nc", "ours"), "c");
  assert.equal(resolveDraft("已有编辑", "ours"), "已有编辑");
});

test("不完整的冲突标记禁止批量替换，避免误吞相邻代码", () => {
  const damaged = "<<<<<<< unfinished\n保留内容\n" + conflict;
  assert.equal(parseDraft(damaged).broken, true);
  assert.equal(resolveDraft(damaged, "theirs"), damaged);
  assert.equal(parseDraft(">>>>>>> theirs\n").broken, true);
});

test("行选择保留原始补丁索引，反向扩选跳过上下文与文件尾标记", () => {
  const lines = ["context", "del", "add", "context", "add", "context"].map(kind => ({ kind }));
  const selected = selectLines(lines, new Set(), 4, 1);
  assert.deepEqual([...selected], [1, 2, 4]);
  assert.deepEqual([...selectLines(lines, selected, 2, 4)], [1]);
});

test("相邻替换行内分别高亮多处修改，表情和中文保持完整", () => {
  const lines = [{kind:"del", content:"价格🐳=10+20"}, {kind:"add", content:"价格🐟=15+26"}, {kind:"add",content:"新增"}];
  const parts = changedSpans(lines[1].content, pairedLine(lines, 1));
  assert.deepEqual(parts.filter(p => p.changed).map(p => p.text), ["🐟", "5", "6"]);
  assert.equal(parts.map(p => p.text).join(""), lines[1].content);
  assert.equal(pairedLine(lines, 2), undefined);
  assert.equal(changedSpans("a".repeat(5000), "b".repeat(5000)).length, 1);
});
