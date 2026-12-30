import { useEffect, useRef, useState } from "react";
import { Play, SquareTerminal, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { LaunchScriptItem, TerminalProfile } from "@/types/riffwave";
import { readLayout } from "./terminalHistory";

type Props = {
  workspace: string;
  profiles: TerminalProfile[];
  history: string[];
  clear: () => void;
  close: () => void;
  run: (command: string, cwd: string, profileId: string) => void;
  restore: (layout: ReturnType<typeof readLayout>) => void;
  save: () => boolean;
  groups: { groupId: string; title: string; panes: { cwd: string; exited: boolean }[] }[];
  focus: (id: string) => void;
};
export function SessionTools({
  workspace,
  profiles,
  history,
  clear,
  close,
  run,
  restore,
  save,
  groups,
  focus,
}: Props) {
  const { tr } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const [layout, setLayout] = useState(() => readLayout(workspace));
  const [command, setCommand] = useState("");
  const [query, setQuery] = useState("");
  const [cwd, setCwd] = useState("");
  const [profile, setProfile] = useState("");
  const [scripts] = useState<LaunchScriptItem[]>(() => {
    try {
      const items = JSON.parse(localStorage.getItem("rw.launchScripts.v1:" + workspace) ?? "[]");
      return Array.isArray(items) ? items.filter((s) => typeof s?.command === "string") : [];
    } catch {
      return [];
    }
  });
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  const matches = (s: string) => s.toLowerCase().includes(query.toLowerCase());
  const recent = history.filter(matches);
  const saved = scripts.filter((s) => matches(s.name + " " + s.command));
  return (
    <dialog
      ref={ref}
      className="rw-sheet"
      aria-label={tr("终端会话管理", "Terminal Session Manager")}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === ref.current) close();
      }}
    >
      <header>
        <SquareTerminal size={16} />
        <strong>{tr("终端会话", "Terminal Sessions")}</strong>
        <span>{tr(`${groups.length} 个标签`, `${groups.length} ${groups.length === 1 ? "tab" : "tabs"}`)}</span>
        <button type="button" className="rw-btn rw-btn-ghost ml-auto" aria-label={tr("关闭会话管理", "Close session manager")} onClick={close}>
          <X size={15} />
        </button>
      </header>
      <section className="rw-scroll space-y-3">
        <div className="rw-pick rw-scroll">
          {groups.map((g) => (
            <button type="button" className="w-full" key={g.groupId} onClick={() => focus(g.groupId)}>
              <span className="truncate">{g.title}</span>
              <small className="truncate">{g.panes[0]?.cwd}</small>
              <span className="ml-auto shrink-0">
                {g.panes.every((p) => p.exited)
                  ? tr("已退出", "Exited")
                  : g.panes.length === 2
                    ? tr("分屏", "Split")
                    : tr("运行中", "Running")}
              </span>
            </button>
          ))}
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            className="rw-btn"
            disabled={!workspace}
            onClick={() => {
              if (save()) setLayout(readLayout(workspace));
            }}
          >
            {tr("保存布局", "Save Layout")}
          </button>
          <button className="rw-btn" disabled={!layout.length} onClick={() => restore(layout)}>
            {tr(`恢复布局 · ${layout.length}`, `Restore Layout · ${layout.length}`)}
          </button>
        </div>
        <p>
          {tr(
            "关闭项目时记住普通终端的标签、分屏、Shell 和启动目录。恢复时打开新会话，保留现有标签，不执行历史命令。",
            "Remembers regular terminal tabs, splits, shell, and startup directory on workspace close. Restoring opens new sessions while keeping existing tabs without re-running past commands."
          )}
        </p>
        <div className="flex items-center gap-2">
          <input
            placeholder={tr("搜索命令历史和启动配置", "Search command history & launch configs")}
            className="rw-input flex-1"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button className="rw-btn" onClick={clear}>
            {tr("清空历史", "Clear History")}
          </button>
        </div>
        <div className="rw-pick rw-scroll">
          {saved.map((s) => (
            <button
              key={s.id}
              onClick={() => {
                setCommand(s.command);
                setCwd(s.cwd ?? "");
                setProfile(s.profileId ?? "");
              }}
            >
              <code>{tr("配置", "Config")}</code>
              {s.name}
            </button>
          ))}
          {recent.map((s) => (
            <button
              key={s}
              onClick={() => {
                setCommand(s);
                setCwd("");
                setProfile("");
              }}
            >
              <code>{tr("历史", "History")}</code>
              <span className="truncate">{s}</span>
            </button>
          ))}
          {!recent.length && !saved.length && (
            <p>
              {tr(
                "没有匹配项。历史仅保留本次工作区中识别到的命令。",
                "No matches. History only retains commands detected in the current workspace."
              )}
            </p>
          )}
        </div>
        <div className="flex gap-2">
          <select
            aria-label={tr("运行 Shell", "Shell Profile")}
            className="rw-input"
            value={profile}
            onChange={(e) => setProfile(e.target.value)}
          >
            <option value="">{tr("默认 Shell", "Default Shell")}</option>
            {profiles
              .filter((p) => p.available)
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
          </select>
          <input
            placeholder={tr("启动目录，留空使用项目根目录", "Working directory (defaults to project root)")}
            className="rw-input flex-1"
            value={cwd}
            onChange={(e) => setCwd(e.target.value)}
          />
        </div>
        <textarea
          className="rw-input w-full font-mono-code"
          rows={3}
          placeholder={tr("输入命令或从上方选取，留空打开 Shell", "Enter a command or pick one above; leave blank to open shell")}
          value={command}
          onChange={(e) => setCommand(e.target.value)}
        />
      </section>
      <footer>
        <button className="rw-btn ml-auto" onClick={close}>
          {tr("取消", "Cancel")}
        </button>
        <button className="rw-btn rw-btn-primary" onClick={() => run(command, cwd, profile)}>
          <Play size={13} />
          {command.trim() ? tr("在新终端运行", "Run in New Terminal") : tr("新建终端", "New Terminal")}
        </button>
      </footer>
    </dialog>
  );
}
