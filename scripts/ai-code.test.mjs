// 用真实界面接收的引用格式和 Git 行结构验证跳转与上下文边界。
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCodeLink } from "../src/lib/code-location.ts";
import { hunkContext } from "../src/components/workspaces/code-diff/hunkContext.ts";

test("支持相对路径、工作区内绝对路径、中文、行范围和列", () => {
  for (const ref of ["./src/a.ts#L12-L19", "src/a.ts:12-19", "D:\\demo\\src\\a.ts:12", "src/a.ts#L12"]) {
    assert.deepEqual(parseCodeLink(ref, "D:/Demo/"), { path: "src/a.ts", line: 12, col: undefined });
  }
  assert.deepEqual(parseCodeLink("/repo/示例%20A.ts:3:8", "/repo"), { path: "示例 A.ts", line: 3, col: 8 });
  assert.deepEqual(parseCodeLink("src/a.ts#L3C8", "/repo"), { path: "src/a.ts", line: 3, col: 8 });
});

test("拒绝越界、非本地链接、无效行列、Windows 设备及编码绕行", () => {
  for (const ref of ["../private.ts", "D:/demo2/a.ts", "D:/demo/../a.ts", "D:\\Other\\a.ts", "https://site.io/a.ts",
    "//host/f.ts", "\\\\host\\a.ts", "file:///a.ts", "/etc/a.ts", "x/%2e%2e/a.ts", "%252e%252e/a.ts",
    "a.ts:0", "a.ts:12:0", "a.ts#L4-L1", "a.ts:999999999999", "a.ts%00.md", "aux.ts", "x/.. /a.ts", "a.ts:abc.md",
    "src/%zz.ts", "foo.ts?url", "src//a.ts"]) {
    assert.equal(parseCodeLink(ref, "D:/Demo"), null, ref);
  }
  assert.equal(parseCodeLink("src/app.ts", ""), null);
  assert.equal(parseCodeLink("/Repo/a.ts", "/repo"), null);
});

test("只携带当前变更块并以新文件首个改动行定位", () => {
  const result = hunkContext({ header: "@@ -3,2 +3,2 @@", newStart: 3, lines: [
    { kind: "context", content: "ok", newLine: 3 },
    { kind: "del", content: "old", oldLine: 4 },
    { kind: "add", content: "new", newLine: 4 },
  ], rawPatch: "不应携带" }, "src/t.ts", "已暂存");
  assert.equal(result.excerpt, "@@ -3,2 +3,2 @@\n ok\n-old\n+new");
  assert.deepEqual(result.metadata, { language: "diff", startLine: "4", endLine: "4" });
  assert.match(result.summary, /已暂存/);
});

test("删除首行和超长内容有有效定位与截断标记", () => {
  const result = hunkContext({ header: "@@ -1 +0,0 @@", newStart: 0,
    lines: [{ kind: "del", oldLine: 1, content: "🌍".repeat(10000) }] }, "src/t.ts", "工作区");
  assert.equal(result.metadata.startLine, "1");
  assert.ok(result.excerpt.length <= 8000);
  assert.ok(result.excerpt.isWellFormed());
  assert.match(result.summary, /已截断/);
});
