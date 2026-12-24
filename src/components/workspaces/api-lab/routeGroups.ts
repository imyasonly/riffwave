// 路由分类和路径参数处理不依赖具体后端框架。
import type { DiscoveredRoute } from "@/types/riffwave";

export type GroupMode = "business" | "action" | "framework" | "source" | "path";

export const routeTitle = (route: DiscoveredRoute) =>
  route.summary || (route.handlerName !== "handler" && route.handlerName) || route.path;

function category(route: DiscoveredRoute, mode: GroupMode) {
  const title = routeTitle(route);
  if (mode === "action") {
    const action = title.replace(/^(?:【.*?】|\[.*?\])\s*/, "");
    if (/导出|下载|export|download/i.test(action)) return "导出与下载";
    if (/导入|上传|import|upload/i.test(action)) return "导入与上传";
    if (/删除|移除|清空|注销|delete|remove/i.test(action)) return "删除与清理";
    if (/新增|创建|添加|注册|create|add/i.test(action)) return "新增与创建";
    if (/更新|保存|修改|设置|编辑|update|edit|save/i.test(action)) return "编辑与更新";
    if (/查询|列表|分页|获取|详情|搜索|list|find|search|get/i.test(action)) return "查询与读取";
    return route.method + " · 其他";
  }
  if (mode === "framework") return route.framework;
  if (mode === "source") return route.sourceFile;
  const segments = route.path.split("/").filter(Boolean);
  const prefix = segments.find((part) => !/^(?:api|v\d+|[:{].*)$/i.test(part));
  if (mode === "path") return "/" + (prefix || segments[0] || "");
  const label = /^(?:【([^】]+)】|\[([^\]]+)\])/.exec(title);
  return (label?.[1] || label?.[2] || route.group || prefix || route.framework)
    .replace(/\{@code\s+([^}]+)\}/g, "$1")
    .replace(/[。.]$/, "");
}

export function routeGroups(routes: DiscoveredRoute[], query: string, method: string, mode: GroupMode) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const groups = new Map<string, DiscoveredRoute[]>();
  let count = 0;
  for (const route of routes) {
    if (method && route.method !== method) continue;
    const name = category(route, mode);
    if (terms.length) {
      const haystack = [
        name,
        route.group,
        route.summary,
        route.handlerName,
        route.method,
        route.path,
        route.framework,
        route.sourceFile,
        ...(route.queryParams ?? []),
      ]
        .join(" ")
        .toLowerCase();
      if (terms.some((term) => !haystack.includes(term))) continue;
    }
    const list = groups.get(name);
    if (list) list.push(route);
    else groups.set(name, [route]);
    count++;
  }
  return { count, groups: [...groups].sort(([a], [b]) => a.localeCompare(b, "zh-CN", { numeric: true })) };
}

// 保留环境变量和协议端口，只替换路径段中的框架参数。
const pathToken =
  /(?<![\{$])\{([\w.-]+)(?::[^{}]+)?\}(?!\})|(?<=\/):([\w-]+)|<(?:(?:int|string|uuid|path|float|slug):)?([\w-]+)>/g;
export function routeParams(path: string) {
  return [...new Set([...path.matchAll(pathToken)].map((match) => match[1] || match[2] || match[3]))];
}

export function fillRoute(path: string, values: Record<string, string>) {
  return path.replace(pathToken, (token, a, b, c) => {
    const key = a || b || c;
    return Object.hasOwn(values, key) && values[key] ? encodeURIComponent(values[key]) : token;
  });
}
