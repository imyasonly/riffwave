// 使用合成数据核对会话隔离、报告和模型模板。
import test from "node:test";
import assert from "node:assert/strict";
import { checkResult, jsonTemplate, withSessionAuth } from "../src/components/workspaces/api-lab/checks.ts";
import { promptCommand, safeHistory, snapshot } from "../src/components/terminal/terminalHistory.ts";

test("只对同源请求继承令牌，尊重已有或显式禁用的认证头", () => {
  const req = { headers: [], followRedirects: true };
  const env = { variables: { BASE_URL: "https://demo.test/v1" } };
  const result = withSessionAuth(req, env, "abc", "https://demo.test/api");
  assert.equal(result.headers[0].value, "Bearer abc");
  assert.equal(result.followRedirects, false);
  assert.equal(req.headers.length, 0);
  assert.throws(() => withSessionAuth(req, env, "abc", "https://demo.test.example/api"));
  for (const enabled of [false, true]) {
    const explicit = { headers: [{ key: "authorization", value: "manual", enabled }] };
    assert.equal(withSessionAuth(explicit, env, "abc", "https://demo.test/api"), explicit);
  }
});

test("断言读取数组路径，既不暴露响应体也不读取原型链", () => {
  const snap = { status: 200, durationMs: 30, bodyRaw: '{"data":[{"id":1,"content":"private"}]}' };
  const rules = { status: "200", maxMs: "30", path: "data.0.id", expected: "1" };
  assert.deepEqual(checkResult("GET", snap, rules).failures, []);
  const bad = checkResult("POST", snap, { ...rules, status: "201", maxMs: "29", path: "constructor" });
  assert.equal(bad.failures.length, 3);
  assert.ok(!JSON.stringify(bad).includes("private"));
  assert.deepEqual(
    JSON.parse(
      jsonTemplate([
        { name: "ids", ty: "List<Integer>" },
        { name: "amount", ty: "number" },
        { name: "live", ty: "bool" },
      ]),
    ),
    { ids: [], amount: 0, live: false },
  );
});

test("布局不保存退出会话、服务和命令，历史跳过常见敏感参数", () => {
  const pane = { cwd: "repo", profileId: "pwsh", id: "1", scriptCommand: "private" };
  const state = snapshot([
    {
      title: "Shell",
      activePaneId: "1",
      panes: [pane, { ...pane, scriptId: "service" }, { ...pane, exited: true }],
    },
  ]);
  assert.deepEqual(state, [{ title: "Shell", active: 0, panes: [{ cwd: "repo", profileId: "pwsh" }] }]);
  assert.equal(promptCommand("PS D:\\Demo> git status"), "git status");
  assert.equal(promptCommand("Password: hidden"), "");
  assert.equal(safeHistory("curl --header 'Authorization: Bearer hidden'"), "");
  assert.equal(safeHistory("cmd\nother"), "");
});
