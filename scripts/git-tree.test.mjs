// 覆盖目录合并、折叠层次、文件身份以及跨平台的路径复制。
import { reviewGroups } from "../src/components/workspaces/code-diff/review.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { buildGitRows, visibleGitRows, gitAbsolutePath } from "../src/components/workspaces/git-pro/gitTreeModel.ts";

const files = ["main.ts", "src/lib/b.ts", "src/lib/a.ts", "src/index.ts", "app/java/foo/Bar.java",
  "tests/test10.ts", "tests/test2.ts"].map(path => ({ path }));
const describe = rows => rows.map(row => row.kind === "file" ? row.file.path : row.label + "/");

test("平铺保留原顺序，文件树优先显示目录，合并单链并按数字排序", () => {
  const tree = buildGitRows(files, true);
  assert.deepEqual(describe(tree), [
    "app/java/foo/", "app/java/foo/Bar.java", "src/", "lib/", "src/lib/a.ts",
    "src/lib/b.ts", "src/index.ts", "tests/", "tests/test2.ts", "tests/test10.ts", "main.ts",
  ]);
  assert.deepEqual(tree.map(row => row.depth), [0,1,0,1,2,2,1,0,1,1,0]);
  assert.deepEqual(describe(buildGitRows(files, false)), files.map(file => file.path));
  assert.equal(tree[4].file, files[2]);
  assert.deepEqual(tree[2].files, files.slice(1,4));
  assert.equal(tree[3].path, "src/lib");
  assert.deepEqual(buildGitRows([], true), []);
});

test("折叠父目录仍保留子目录的独立折叠状态和整组文件", () => {
  const tree = buildGitRows(files, true);
  const folded = new Set(["src", "src/lib", "app/java/foo"]);
  const rows = visibleGitRows(tree, folded);
  assert.deepEqual(describe(rows), ["app/java/foo/", "src/", "tests/", "tests/test2.ts", "tests/test10.ts", "main.ts"]);
  assert.equal(rows[1].files.length, 3);
  folded.delete("src");
  assert.deepEqual(describe(visibleGitRows(tree, folded)).slice(1,4), ["src/", "lib/", "src/index.ts"]);
  const filtered = buildGitRows(files.filter(file => file.path.includes("lib/")), true);
  assert.equal(filtered[0].label, "src/lib");
  assert.equal(filtered[0].files.length, 2);
});

test("同名文件和特殊目录不串组，重命名保留原始对象", () => {
  const renamed = { path: "__proto__/名称 1.ts", oldPath: "旧.ts" };
  const tree = buildGitRows([renamed, {path: "other\\名称 1.ts"}], true);
  assert.equal(tree.filter(row => row.kind === "dir").length, 2);
  assert.equal(visibleGitRows(tree, new Set(["other"])).find(row => row.kind === "file").file, renamed);
});

test("路径按仓库根目录拼接，兼容 Windows、共享目录和 POSIX", () => {
  assert.equal(gitAbsolutePath("D:/代码/demo/", "src/测试.ts"), "D:\\代码\\demo\\src\\测试.ts");
  assert.equal(gitAbsolutePath("\\\\team\\share\\repo", "src/a.ts"), "\\\\team\\share\\repo\\src\\a.ts");
  assert.equal(gitAbsolutePath("/home/user/", "src/a.ts"), "/home/user/src/a.ts");
  assert.equal(gitAbsolutePath("/", "a.ts"), "/a.ts");
  assert.equal(gitAbsolutePath("D:/repo", "D:\\repo\\file"), "D:\\repo\\file");
});

test("连续审阅与文件树顺序一致，平铺恢复原顺序，部分暂存的两份差异都保留", () => {
  const changes = [
    {path:"root.ts", unstagedStatus:"M"},
    {path:"src/test10.ts", unstagedStatus:"M", stagedStatus:"M"},
    {path:"src/test2.ts", isUntracked:true}
  ];
  assert.deepEqual(reviewGroups(changes, "", true).queue, [
    {filePath:"src/test10.ts", staged:true},
    {filePath:"src/test2.ts", staged:false},
    {filePath:"src/test10.ts", staged:false},
    {filePath:"root.ts", staged:false}
  ]);
  assert.equal(reviewGroups(changes, "", false).queue[1].filePath,"root.ts");
  assert.equal(reviewGroups(changes, "src/", true).queue.length, 3);
});

test("大批量文件在折叠后只显示目录，全部展开后没有丢失或重复", () => {
  const many = Array.from({length: 20000}, (_,i) => ({path: `pkg${i%100}/src/file${i}.ts`}));
  const tree = buildGitRows(many, true);
  const roots = new Set(tree.filter(row => row.kind === "dir").map(row => row.path));
  assert.equal(visibleGitRows(tree, roots).length, 100);
  const visible = visibleGitRows(tree, new Set()).filter(row => row.kind === "file");
  assert.equal(visible.length, many.length);
  assert.equal(new Set(visible.map(row => row.file)).size, many.length);
});
