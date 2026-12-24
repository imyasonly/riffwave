// 仅记住布局元数据。关闭应用后新建 Shell，不重放上次运行的命令。
type LayoutPane = { profileId: string; cwd: string };
type LayoutGroup = { title: string; panes: LayoutPane[]; active: number };
export function snapshot(
  groups: {
    title: string;
    panes: (LayoutPane & { id: string; exited: boolean; scriptId?: string })[];
    activePaneId: string;
  }[],
): LayoutGroup[] {
  return groups
    .flatMap((g) => {
      const live = g.panes.filter((p) => !p.exited && !p.scriptId);
      return live.length
        ? [
            {
              title: g.title,
              active: Math.max(
                0,
                live.findIndex((p) => p.id === g.activePaneId),
              ),
              panes: live.map(({ profileId, cwd }) => ({ profileId, cwd })),
            },
          ]
        : [];
    })
    .slice(0, 12);
}
export function readLayout(workspace: string): LayoutGroup[] {
  try {
    const value = JSON.parse(localStorage.getItem("rw.layout.v1:" + workspace) ?? "[]");
    return Array.isArray(value)
      ? value
          .slice(0, 12)
          .filter(
            (g) =>
              g &&
              typeof g.title === "string" &&
              Array.isArray(g.panes) &&
              g.panes.length > 0 &&
              g.panes.length <= 2 &&
              g.panes.every(
                (p: LayoutPane) => p && typeof p.profileId === "string" && typeof p.cwd === "string",
              ),
          )
      : [];
  } catch {
    return [];
  }
}
export function safeHistory(command: string) {
  const s = command.trim();
  return !s ||
    s.length > 500 ||
    /[\x00-\x1f]|password|passwd|secret|token|api[_-]?key|authorization|bearer|cookie|--?p\s|:\/\/[^/\s]+@|(?:^|\s)(?:export|set|setx|sshpass)\s|[A-Za-z0-9_-]{32,}/i.test(
      s,
    )
    ? ""
    : s;
}
export function promptCommand(line: string) {
  const match = /^(?:PS [^>]*>|[a-z]:\\[^>]*>|[^\r\n]*?[$%❯➜λ#])\s+(.+)$/i.exec(line);
  return match ? safeHistory(match[1]) : "";
}
