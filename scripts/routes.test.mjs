// 按业务注释、框架和路径参数验证 API 目录跨语言行为。
import { test } from "node:test";
import assert from "node:assert/strict";
import { routeGroups, routeParams, fillRoute } from "../src/components/workspaces/api-lab/routeGroups.ts";

const routes = [
  { group: "交易", summary: "删除订单", method: "DELETE", path: "/api/order/{id}", sourceFile: "Order.java", framework: "Spring MVC" },
  { group: "交易", summary: "查询订单", method: "GET", path: "/order/:id", sourceFile: "orders.ts", framework: "Express" },
  { summary: "【财务】导出账单", method: "GET", path: "/bill", sourceFile: "bill.py", framework: "FastAPI", queryParams: ["month"] },
  { method: "POST", path: "/v1/admin/items", sourceFile: "main.go", framework: "Gin" },
];

test("注释、显式分组、路径回退、操作分类与跨语言联合筛选", () => {
  const grouped = new Map(routeGroups(routes, "", "", "business").groups);
  assert.equal(grouped.get("交易").length, 2);
  assert.equal(grouped.get("财务")[0].path, "/bill");
  assert.equal(grouped.get("admin")[0].framework, "Gin");
  assert.equal(routeGroups(routes, "订单 EXPRESS", "GET", "business").count, 1);
  assert.equal(routeGroups(routes, "month", "GET", "action").groups[0][0], "导出与下载");
  assert.equal(routeGroups(routes, "交易", "DELETE", "framework").groups[0][0], "Spring MVC");
  assert.equal(routeGroups(routes, "账单", "POST", "source").count, 0);
});

test("路径值独立编码，不替换环境变量、Spring 配置占位符和端口", () => {
  const path = "{{BASE_URL}}/a/:id/{id}/{team:int}/<uuid:code>/${sse.path}";
  assert.deepEqual(routeParams(path), ["id", "team", "code"]);
  assert.deepEqual(routeParams("https://localhost:8123/api/:user"), ["user"]);
  assert.equal(fillRoute(path, { id: "a/b", team: "x y", code: "?" }),
    "{{BASE_URL}}/a/a%2Fb/a%2Fb/x%20y/%3F/${sse.path}");
  assert.equal(fillRoute("/{id}", {}), "/{id}");
});
