import { useEffect, useMemo, useRef, useState } from "react";
import {
  Code2,
  CornerDownLeft,
  Database,
  FileCode2,
  FileText,
  FolderOpen,
  GitBranch,
  Hash,
  History,
  Home,
  Keyboard,
  MessageSquare,
  Palette,
  PanelLeft,
  PanelRight,
  Play,
  Rocket,
  ScrollText,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  Terminal,
  TerminalSquare,
} from "lucide-react";
import { HighlightedText, Kbd, ListBox, fuzzyMatch } from "@/components/ui";
import { loadThreads } from "@/components/workspaces/ai-studio/storage";
import { useActiveEditorStatus } from "@/lib/editor-status-store";
import { useKeymap } from "@/context/KeymapContext";
import { useWorkbench } from "@/context/WorkbenchContext";
import { isImeComposing } from "@/lib/keyboard";
import { isTabEnabled } from "@/lib/modules";
import { riffwaveApi } from "@/lib/riffwave-api";
import { THEME_PRESETS, type SymbolItem, type WorkspaceFileEntry } from "@/types/riffwave";

type OmnibarMode = "all" | "commands" | "symbols" | "search" | "line";

interface OmnibarItem {
  id: string;
  group: string;
  label: string;
  sublabel?: string;
  shortcut?: string;
  kind: "command" | "file" | "thread" | "symbol" | "action";
  filePath?: string;
  indices?: number[];
  icon: typeof Search;
  run: (opts?: { splitRight?: boolean }) => void;
}

function detectMode(raw: string): { mode: OmnibarMode; query: string } {
  if (raw.startsWith(">")) return { mode: "commands", query: raw.slice(1).trim() };
  if (raw.startsWith("@")) return { mode: "symbols", query: raw.slice(1).trim() };
  if (raw.startsWith("#")) return { mode: "search", query: raw.slice(1).trim() };
  if (raw.startsWith(":")) return { mode: "line", query: raw.slice(1).trim() };
  return { mode: "all", query: raw.trim() };
}

const MODE_LABELS: Record<OmnibarMode, string> = {
  all: "全部",
  commands: "命令",
  symbols: "符号",
  search: "全文搜索",
  line: "跳行",
};

export function CommandPalette() {
  const {
    commandPaletteOpen,
    setCommandPaletteOpen,
    workspacePath,
    hasWorkspace,
    pickWorkspace,
    pickAndOpenFiles,
    setActiveTab,
    enabledModules,
    setLaunchpadOpen,
    setThemePreset,
    openModelHub,
    openSettings,
    setSidebarOpen,
    setInspectorOpen,
    toggleBottomPanel,
    openBottomPanel,
    runningScripts,
    stopAllLaunchScripts,
    createQuickCheckpoint,
    setCheckpointDrawerOpen,
    preferences,
    updatePreferences,
    updateSnapshot,
    checkForUpdates,
  } = useWorkbench();
  const { formatShortcut, openKeymapModal, presetShortName } = useKeymap();
  const activeEditorStatus = useActiveEditorStatus();

  const [rawQuery, setRawQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [files, setFiles] = useState<WorkspaceFileEntry[]>([]);
  const [symbols, setSymbols] = useState<SymbolItem[]>([]);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const { mode, query } = useMemo(() => detectMode(rawQuery), [rawQuery]);

  // Lazily fetch workspace files when Omnibar opens
  useEffect(() => {
    if (!commandPaletteOpen || !hasWorkspace) return;
    let cancelled = false;
    void riffwaveApi
      .listWorkspaceFiles(workspacePath, { maxFiles: 600 })
      .then((list) => {
        if (!cancelled) setFiles(list);
      })
      .catch(() => {
        if (!cancelled) setFiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [commandPaletteOpen, hasWorkspace, workspacePath]);

  // Lazily parse symbols of active editor file when in @ mode
  useEffect(() => {
    if (!commandPaletteOpen || mode !== "symbols" || !activeEditorStatus?.content) {
      setSymbols([]);
      return;
    }
    let cancelled = false;
    void riffwaveApi
      .getFileSymbols(activeEditorStatus.content, activeEditorStatus.language)
      .then((list) => {
        if (!cancelled) setSymbols(list);
      })
      .catch(() => {
        if (!cancelled) setSymbols([]);
      });
    return () => {
      cancelled = true;
    };
  }, [activeEditorStatus?.content, activeEditorStatus?.language, commandPaletteOpen, mode]);

  const commands = useMemo<OmnibarItem[]>(() => {
    const navItems: OmnibarItem[] = [
      { id: "cmd-ai", kind: "command", group: "模块导航", label: "前往 AI Studio（对话与多协议编排）", shortcut: formatShortcut("workbench.navAi"), icon: MessageSquare, run: () => setActiveTab("ai") },
      { id: "cmd-code", kind: "command", group: "模块导航", label: "前往 Code & Diff（Monaco 与词级比对）", shortcut: formatShortcut("workbench.navCode"), icon: Code2, run: () => setActiveTab("code") },
      { id: "cmd-git", kind: "command", group: "模块导航", label: "前往 Git Pro（提交图谱与 3-Way 合并）", shortcut: formatShortcut("workbench.navGit"), icon: GitBranch, run: () => setActiveTab("git") },
      { id: "cmd-api", kind: "command", group: "模块导航", label: "前往 API Lab（原生接口调试）", shortcut: formatShortcut("workbench.navApi"), icon: TerminalSquare, run: () => setActiveTab("api") },
      { id: "cmd-ops", kind: "command", group: "模块导航", label: "前往 Deploy & Ops（服务器与 SFTP）", shortcut: formatShortcut("workbench.navOps"), icon: Rocket, run: () => setActiveTab("ops") },
      { id: "cmd-db", kind: "command", group: "模块导航", label: "前往 DB Studio（多数据库查询、数据浏览与 MCP）", shortcut: formatShortcut("workbench.navDb"), icon: Database, run: () => setActiveTab("db") },
    ];
    const navTabByCmd: Record<string, "ai" | "code" | "git" | "api" | "ops" | "db"> = {
      "cmd-ai": "ai",
      "cmd-code": "code",
      "cmd-git": "git",
      "cmd-api": "api",
      "cmd-ops": "ops",
      "cmd-db": "db",
    };
    const base: OmnibarItem[] = [
      ...navItems.filter((item) => isTabEnabled(navTabByCmd[item.id], enabledModules)),
      { id: "cmd-manage-modules", kind: "command", group: "设置与外观", label: "管理工作区模块（显示 / 隐藏 AI、Code、API、Ops、DB）", icon: SlidersHorizontal, run: () => openSettings("appearance", "modules") },
      { id: "cmd-home", kind: "command", group: "项目与工作区", label: "打开项目启动台（切换 / 无项目对话）", icon: Home, run: () => setLaunchpadOpen(true) },
      { id: "cmd-open-folder", kind: "command", group: "项目与工作区", label: "打开本地项目目录...", icon: FolderOpen, run: () => void pickWorkspace() },
      { id: "cmd-open-file", kind: "command", group: "项目与工作区", label: "打开本地文件（支持大文件 / 日志 / PDF / Office）...", icon: FileText, run: () => void pickAndOpenFiles() },
      { id: "cmd-settings", kind: "command", group: "设置与外观", label: "打开设置中心（主题、字体、自动保存）", shortcut: "Ctrl+,", icon: Settings, run: () => openSettings("appearance") },
      {
        id: "cmd-check-updates",
        kind: "command",
        group: "设置与外观",
        label: `检查软件更新（当前 v${updateSnapshot?.currentVersion ?? "0.2.0"}）`,
        icon: Search,
        run: () => {
          openSettings("about");
          void checkForUpdates(true);
        },
      },
      {
        id: "cmd-autosave",
        kind: "command",
        group: "设置与外观",
        label: preferences.autoSave === "off" ? "开启自动保存（延迟 1 秒）" : "关闭自动保存",
        icon: Settings,
        run: () => updatePreferences({ autoSave: preferences.autoSave === "off" ? "afterDelay" : "off" }),
      },
      { id: "cmd-keymap", kind: "command", group: "设置与外观", label: `打开快捷键设置（当前：${presetShortName}）`, shortcut: formatShortcut("workbench.keymapSettings"), icon: Keyboard, run: () => openKeymapModal() },
      { id: "cmd-hub", kind: "command", group: "AI Studio 与路由", label: "打开模型供应商与本地协议网关中心", shortcut: formatShortcut("workbench.modelHub"), icon: SlidersHorizontal, run: () => openModelHub("providers") },
      { id: "cmd-sidebar", kind: "command", group: "AI Studio 与路由", label: "折叠 / 展开左侧栏", shortcut: formatShortcut("workbench.toggleSidebar"), icon: PanelLeft, run: () => setSidebarOpen((v) => !v) },
      { id: "cmd-inspector", kind: "command", group: "AI Studio 与路由", label: "折叠 / 展开右侧检视抽屉", shortcut: formatShortcut("workbench.toggleInspector"), icon: PanelRight, run: () => setInspectorOpen((v) => !v) },
      { id: "cmd-terminal", kind: "command", group: "终端与控制台", label: "打开 / 折叠集成终端（Shell / PowerShell / Git Bash）", shortcut: formatShortcut("workbench.toggleTerminal"), icon: Terminal, run: () => toggleBottomPanel("terminal") },
      { id: "cmd-git-console", kind: "command", group: "终端与控制台", label: "打开 Git 控制台日志（Fetch / Pull / Push 详情）", icon: ScrollText, run: () => openBottomPanel("git-console") },
      { id: "cmd-output-console", kind: "command", group: "终端与控制台", label: "打开运行与输出日志（通知 / 错误历史）", icon: TerminalSquare, run: () => openBottomPanel("output") },
    ];

    if (hasWorkspace) {
      base.push(
        {
          id: "cmd-run-configs",
          kind: "command",
          group: "终端与控制台",
          label: "打开运行与启动配置（TopHeader 服务栏）",
          icon: Play,
          run: () => window.dispatchEvent(new CustomEvent("riffwave:open-run-configs")),
        },
        { id: "cmd-snap", kind: "command", group: "安全存档", label: "创建 Shadow Checkpoint 安全存档", icon: ShieldCheck, run: () => void createQuickCheckpoint() },
        { id: "cmd-history", kind: "command", group: "安全存档", label: "打开 Shadow Checkpoints 时光机", icon: History, run: () => setCheckpointDrawerOpen(true) }
      );
    }

    if (Object.values(runningScripts).some((r) => r.status === "running")) {
      base.push({
        id: "cmd-stop-all-scripts",
        kind: "command",
        group: "终端与控制台",
        label: "停止全部运行中的启动脚本",
        icon: Square,
        run: () => stopAllLaunchScripts(),
      });
    }

    for (const preset of THEME_PRESETS) {
      base.push({
        id: `theme-${preset.id}`,
        kind: "command",
        group: "外观主题",
        label: `切换主题：${preset.name}（${preset.subtitle}）`,
        icon: Palette,
        run: () => setThemePreset(preset.id),
      });
    }

    return base;
  }, [
    createQuickCheckpoint,
    enabledModules,
    formatShortcut,
    hasWorkspace,
    openKeymapModal,
    openModelHub,
    openSettings,
    checkForUpdates,
    updateSnapshot?.currentVersion,
    pickAndOpenFiles,
    pickWorkspace,
    preferences.autoSave,
    presetShortName,
    setActiveTab,
    setCheckpointDrawerOpen,
    setInspectorOpen,
    setLaunchpadOpen,
    setSidebarOpen,
    setThemePreset,
    toggleBottomPanel,
    openBottomPanel,
    runningScripts,
    stopAllLaunchScripts,
    updatePreferences,
  ]);

  const items = useMemo<OmnibarItem[]>(() => {
    // 1. Line jump mode (:42)
    if (mode === "line") {
      const n = Number(query);
      if (!activeEditorStatus) {
        return [];
      }
      if (Number.isFinite(n) && n >= 1) {
        const line = Math.min(activeEditorStatus.totalLines || n, Math.round(n));
        return [
          {
            id: `line-${line}`,
            kind: "action",
            group: "跳转到行",
            label: `跳转到第 ${line} 行`,
            sublabel: activeEditorStatus.path,
            icon: CornerDownLeft,
            run: () => {
              setActiveTab("code");
              activeEditorStatus.onJumpLine(line);
            },
          },
        ];
      }
      return [
        {
          id: "line-hint",
          kind: "action",
          group: "跳转到行",
          label: `输入行号（1 ~ ${activeEditorStatus.totalLines || "?"}）`,
          sublabel: activeEditorStatus.path,
          icon: CornerDownLeft,
          run: () => undefined,
        },
      ];
    }

    // 2. Full-text search handoff mode (#query)
    if (mode === "search") {
      return [
        {
          id: "search-handoff",
          kind: "action",
          group: "工作区全文搜索",
          label: query ? `在工作区中搜索「${query}」` : "打开工作区全文搜索（Find in Files）",
          sublabel: hasWorkspace ? workspacePath : "请先打开本地项目",
          icon: Hash,
          run: () => {
            if (!hasWorkspace) return;
            setActiveTab("code");
            window.dispatchEvent(
              new CustomEvent("riffwave:open-find", { detail: { query } })
            );
          },
        },
      ];
    }

    // 3. Symbol mode (@sym)
    if (mode === "symbols") {
      if (!activeEditorStatus) return [];
      const ranked = symbols
        .map((s) => {
          if (!query) return { s, score: 0, indices: undefined as number[] | undefined };
          const m = fuzzyMatch(query, s.name);
          return m ? { s, score: m.score, indices: m.indices } : null;
        })
        .filter((x): x is NonNullable<typeof x> => x !== null)
        .sort((a, b) => b.score - a.score)
        .slice(0, 60);

      return ranked.map(({ s, indices }, idx) => ({
        id: `sym-${s.name}-${s.line}-${idx}`,
        kind: "symbol" as const,
        group: `${activeEditorStatus.path.split(/[\\/]/).pop()} 符号`,
        label: s.name,
        sublabel: `${s.kind} · :${s.line}`,
        indices,
        icon: Code2,
        run: () => {
          setActiveTab("code");
          activeEditorStatus.onJumpLine(s.line);
        },
      }));
    }

    // 4. Commands only (>cmd)
    if (mode === "commands") {
      if (!query) return commands;
      return commands
        .map((cmd) => {
          const mLabel = fuzzyMatch(query, cmd.label);
          const mGroup = fuzzyMatch(query, cmd.group);
          if (!mLabel && !mGroup) return null;
          return {
            cmd: { ...cmd, indices: mLabel?.indices },
            score: (mLabel?.score ?? -100) * 1.5 + (mGroup?.score ?? -100) * 0.4,
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null)
        .sort((a, b) => b.score - a.score)
        .map((x) => x.cmd);
    }

    // 5. Mixed mode (no prefix): Files + AI Threads + Commands
    const fileItems: Array<{ item: OmnibarItem; score: number }> = [];
    if (hasWorkspace) {
      for (const f of files) {
        if (!query) {
          if (fileItems.length >= 8) break;
          fileItems.push({
            score: 0,
            item: {
              id: `file-${f.path}`,
              kind: "file",
              group: "项目文件",
              label: f.path.split(/[\\/]/).pop() || f.path,
              sublabel: f.path,
              filePath: f.path,
              icon: FileCode2,
              run: (opts) => {
                setActiveTab("code");
                window.dispatchEvent(
                  new CustomEvent("riffwave:open-file", {
                    detail: { path: f.path, splitRight: opts?.splitRight },
                  })
                );
              },
            },
          });
          continue;
        }
        const mName = fuzzyMatch(query, f.path.split(/[\\/]/).pop() || f.path);
        const mPath = fuzzyMatch(query, f.path);
        if (!mName && !mPath) continue;
        fileItems.push({
          score: (mName?.score ?? -80) * 1.6 + (mPath?.score ?? -80) * 0.6,
          item: {
            id: `file-${f.path}`,
            kind: "file",
            group: "项目文件",
            label: f.path.split(/[\\/]/).pop() || f.path,
            sublabel: f.path,
            filePath: f.path,
            indices: mName?.indices,
            icon: FileCode2,
            run: (opts) => {
              setActiveTab("code");
              window.dispatchEvent(
                new CustomEvent("riffwave:open-file", {
                  detail: { path: f.path, splitRight: opts?.splitRight },
                })
              );
            },
          },
        });
      }
      fileItems.sort((a, b) => b.score - a.score);
    }

    const threadItems: Array<{ item: OmnibarItem; score: number }> = [];
    const threads = loadThreads();
    for (const t of threads) {
      if (!query) {
        if (threadItems.length >= 5) break;
        threadItems.push({
          score: 0,
          item: {
            id: `thread-${t.id}`,
            kind: "thread",
            group: "AI 会话",
            label: t.title,
            sublabel: `${t.messages.length} 条消息`,
            icon: MessageSquare,
            run: () => {
              setActiveTab("ai");
              window.dispatchEvent(
                new CustomEvent("riffwave:select-thread", { detail: { threadId: t.id } })
              );
            },
          },
        });
        continue;
      }
      const m = fuzzyMatch(query, t.title);
      if (!m) continue;
      threadItems.push({
        score: m.score,
        item: {
          id: `thread-${t.id}`,
          kind: "thread",
          group: "AI 会话",
          label: t.title,
          sublabel: `${t.messages.length} 条消息`,
          indices: m.indices,
          icon: MessageSquare,
          run: () => {
            setActiveTab("ai");
            window.dispatchEvent(
              new CustomEvent("riffwave:select-thread", { detail: { threadId: t.id } })
            );
          },
        },
      });
    }
    threadItems.sort((a, b) => b.score - a.score);

    const cmdItems = !query
      ? commands.slice(0, 8)
      : commands
          .map((cmd) => {
            const mLabel = fuzzyMatch(query, cmd.label);
            const mGroup = fuzzyMatch(query, cmd.group);
            if (!mLabel && !mGroup) return null;
            return {
              cmd: { ...cmd, indices: mLabel?.indices },
              score: (mLabel?.score ?? -100) * 1.5 + (mGroup?.score ?? -100) * 0.4,
            };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null)
          .sort((a, b) => b.score - a.score)
          .slice(0, 10)
          .map((x) => x.cmd);

    return [
      ...fileItems.slice(0, 16).map((x) => x.item),
      ...threadItems.slice(0, 6).map((x) => x.item),
      ...cmdItems,
    ];
  }, [activeEditorStatus, commands, files, hasWorkspace, mode, query, setActiveTab, symbols, workspacePath]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [rawQuery, commandPaletteOpen]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (commandPaletteOpen && !dialog.open) {
      dialog.showModal();
      requestAnimationFrame(() => inputRef.current?.focus());
    } else if (!commandPaletteOpen && dialog.open) {
      dialog.close();
    }
  }, [commandPaletteOpen]);

  const executeItem = (item: OmnibarItem, splitRight = false) => {
    setCommandPaletteOpen(false);
    setRawQuery("");
    item.run({ splitRight });
  };

  return (
    <dialog
      ref={dialogRef}
      className="rw-dialog w-[620px]"
      aria-label="Omnibar 快捷命令与文件跳转"
      onCancel={(e) => {
        e.preventDefault();
        setCommandPaletteOpen(false);
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) {
          setCommandPaletteOpen(false);
        }
      }}
    >
      <div
        className="flex items-center gap-2.5 px-3.5 py-3 border-b"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <Search className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
        <span
          className="rw-badge text-micro shrink-0"
          style={{
            backgroundColor: mode === "all" ? "var(--bg-inset)" : "var(--accent-primary-soft)",
            color: mode === "all" ? "var(--text-secondary)" : "var(--accent-primary)",
          }}
        >
          {MODE_LABELS[mode]}
        </span>
        <input
          ref={inputRef}
          type="text"
          value={rawQuery}
          onChange={(e) => setRawQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setSelectedIndex((i) => (items.length ? (i + 1) % items.length : 0));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setSelectedIndex((i) => (items.length ? (i - 1 + items.length) % items.length : 0));
            } else if (e.key === "Enter" && !isImeComposing(e) && items[selectedIndex]) {
              e.preventDefault();
              executeItem(items[selectedIndex], e.ctrlKey || e.metaKey);
            }
          }}
          placeholder="搜索文件、AI 会话或命令（> 命令 · @ 符号 · # 全文 · : 跳行）..."
          className="flex-1 bg-transparent border-0 text-body-sm text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
        />
        <Kbd>ESC</Kbd>
      </div>

      <div className="max-h-[400px] overflow-y-auto rw-scroll p-2">
        <ListBox
          items={items}
          selectedIndex={selectedIndex}
          onSelectIndex={setSelectedIndex}
          onActivate={(item) => executeItem(item)}
          ariaLabel="Omnibar 结果列表"
          idPrefix="omni"
          renderItem={(item, { selected }) => {
            const Icon = item.icon;
            return (
              <>
                <span className="flex items-center gap-2.5 min-w-0 flex-1">
                  <Icon
                    className="w-3.5 h-3.5 shrink-0"
                    style={{ color: selected ? "var(--accent-primary)" : "var(--text-muted)" }}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">
                      <HighlightedText text={item.label} indices={item.indices} />
                    </span>
                    {item.sublabel && (
                      <span className="block text-micro font-mono-code text-[var(--text-muted)] truncate">
                        {item.sublabel}
                      </span>
                    )}
                  </span>
                </span>
                {item.shortcut && <Kbd className="shrink-0">{item.shortcut}</Kbd>}
              </>
            );
          }}
          empty={
            <div className="py-8 text-center text-body-sm text-[var(--text-muted)]">
              {mode === "symbols" && !activeEditorStatus
                ? "请先在 Code 模块打开一个代码文件"
                : "没有找到匹配项"}
            </div>
          }
        />
      </div>

      <div
        className="px-3.5 py-2 border-t flex items-center justify-between gap-2 text-micro text-[var(--text-muted)] select-none"
        style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-3 flex-wrap">
          <span><Kbd>&gt;</Kbd> 命令</span>
          <span><Kbd>@</Kbd> 符号</span>
          <span><Kbd>#</Kbd> 全文搜索</span>
          <span><Kbd>:</Kbd> 跳行</span>
        </div>
        <span className="hidden sm:inline">Ctrl+Enter 分屏打开</span>
      </div>
    </dialog>
  );
}
