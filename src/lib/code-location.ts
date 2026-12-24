// 从回答中的文件引用提取工作区相对路径，所有跳转都由用户点击触发。
export interface CodeLocation {
  path: string;
  line?: number;
  col?: number;
}

export function parseCodeLink(value: string, workspace: string): CodeLocation | null {
  if (!workspace || !value || value.length > 2048 || value !== value.trim()) return null;
  let path: string;
  try {
    path = decodeURIComponent(value).replace(/\\/g, "/");
  } catch {
    return null;
  }
  const location = /(?:#L(\d+)(?:-L?(\d+)|C(\d+))?|:(\d+)(?:-(\d+)|:(\d+))?)$/i.exec(path);
  const line = location ? Number(location[1] ?? location[4]) : undefined;
  const end = location?.[2] ?? location?.[5];
  const col = location?.[3] ?? location?.[6];
  if (location) {
    if (location.slice(1).some((n) => n && (+n < 1 || +n > 2147483647))) return null;
    if (end && line && +end < line) return null;
    path = path.slice(0, location.index);
  }

  const root = workspace.replace(/\\/g, "/").replace(/\/+$/, "") + "/";
  if (path.startsWith("//")) return null;
  if (/^(?:[a-z]:)?\//i.test(path)) {
    const prefix = path.slice(0, root.length);
    if (/^[a-z]:/i.test(root) ? prefix.toLowerCase() !== root.toLowerCase() : prefix !== root) return null;
    path = path.slice(root.length);
  }
  path = path.replace(/^\.\//, "");
  if (/[\x00-\x1f\x7f<>:"|?*#]|%[0-9a-f]{2}/i.test(path)) return null;
  const parts = path.split("/");
  if (parts.some((part) => !part || /[. ]$/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))) return null;
  const file = parts[parts.length - 1];
  if (!/\.[\w+-]+$/.test(file) && !/^(Dockerfile|Makefile|LICENSE|README)$/i.test(file)) return null;
  return { path, line, col: col ? Number(col) : undefined };
}
