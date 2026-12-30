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
import { getThemePresetCopy, useI18n } from "@/lib/i18n";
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

function getModeLabel(mode: OmnibarMode, tr: (zh: string, en: string) => string): string {
  switch (mode) {
    case "all":
      return tr("全部", "All");
    case "commands":
      return tr("命令", "Commands");
    case "symbols":
      return tr("符号", "Symbols");
    case "search":
      return tr("全文搜索", "Search");
    case "line":
      return tr("跳行", "Go to Line");
  }
}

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
  const { lang, tr } = useI18n();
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
    const navGroup = tr("模块导航", "Navigation");
    const settingsGroup = tr("设置与外观", "Settings & Appearance");
    const workspaceGroup = tr("项目与工作区", "Project & Workspace");
    const aiGroup = tr("AI Studio 与路由", "AI Studio & Routing");
    const terminalGroup = tr("终端与控制台", "Terminal & Console");
    const checkpointGroup = tr("安全存档", "Checkpoints");
    const themeGroup = tr("外观主题", "Appearance Themes");

    const navItems: OmnibarItem[] = [
      { id: "cmd-ai", kind: "command", group: navGroup, label: tr("前往 AI Studio（对话与多协议编排）", "Go to AI Studio (Chat & Multi-Protocol Orchestration)"), shortcut: formatShortcut("workbench.navAi"), icon: MessageSquare, run: () => setActiveTab("ai") },
      { id: "cmd-code", kind: "command", group: navGroup, label: tr("前往 Code & Diff（Monaco 与词级比对）", "Go to Code & Diff (Monaco & Word Diff)"), shortcut: formatShortcut("workbench.navCode"), icon: Code2, run: () => setActiveTab("code") },
      { id: "cmd-git", kind: "command", group: navGroup, label: tr("前往 Git Pro（提交图谱与 3-Way 合并）", "Go to Git Pro (Commit Graph & 3-Way Merge)"), shortcut: formatShortcut("workbench.navGit"), icon: GitBranch, run: () => setActiveTab("git") },
      { id: "cmd-api", kind: "command", group: navGroup, label: tr("前往 API Lab（原生接口调试）", "Go to API Lab (Native HTTP Client)"), shortcut: formatShortcut("workbench.navApi"), icon: TerminalSquare, run: () => setActiveTab("api") },
      { id: "cmd-ops", kind: "command", group: navGroup, label: tr("前往 Deploy & Ops（服务器与 SFTP）", "Go to Deploy & Ops (Servers & SFTP)"), shortcut: formatShortcut("workbench.navOps"), icon: Rocket, run: () => setActiveTab("ops") },
      { id: "cmd-db", kind: "command", group: navGroup, label: tr("前往 DB Studio（多数据库查询、数据浏览与 MCP）", "Go to DB Studio (Multi-DB Query, Browser & MCP)"), shortcut: formatShortcut("workbench.navDb"), icon: Database, run: () => setActiveTab("db") },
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
      { id: "cmd-manage-modules", kind: "command", group: settingsGroup, label: tr("管理工作区模块（显示 / 隐藏 AI、Code、API、Ops、DB）", "Manage Workbench Modules (Show/Hide AI, Code, API, Ops, DB)"), icon: SlidersHorizontal, run: () => openSettings("appearance", "modules") },
      { id: "cmd-home", kind: "command", group: workspaceGroup, label: tr("打开项目启动台（切换 / 无项目对话）", "Open Launchpad (Switch Project / Scratchpad)"), icon: Home, run: () => setLaunchpadOpen(true) },
      { id: "cmd-open-folder", kind: "command", group: workspaceGroup, label: tr("打开本地项目目录...", "Open Local Project Folder..."), icon: FolderOpen, run: () => void pickWorkspace() },
      { id: "cmd-open-file", kind: "command", group: workspaceGroup, label: tr("打开本地文件（支持大文件 / 日志 / PDF / Office）...", "Open Local File (Large Files / Logs / PDF / Office)..."), icon: FileText, run: () => void pickAndOpenFiles() },
      { id: "cmd-settings", kind: "command", group: settingsGroup, label: tr("打开设置中心（主题、字体、自动保存）", "Open Settings (Theme, Fonts, Auto Save)"), shortcut: "Ctrl+,", icon: Settings, run: () => openSettings("appearance") },
      {
        id: "cmd-check-updates",
        kind: "command",
        group: settingsGroup,
        label: tr(
          `检查软件更新（当前 v${updateSnapshot?.currentVersion ?? "0.2.0"}）`,
          `Check for Updates (current v${updateSnapshot?.currentVersion ?? "0.2.0"})`
        ),
        icon: Search,
        run: () => {
          openSettings("about");
          void checkForUpdates(true);
        },
      },
      {
        id: "cmd-autosave",
        kind: "command",
        group: settingsGroup,
        label:
          preferences.autoSave === "off"
            ? tr("开启自动保存（延迟 1 秒）", "Enable Auto Save (1s delay)")
            : tr("关闭自动保存", "Disable Auto Save"),
        icon: Settings,
        run: () => updatePreferences({ autoSave: preferences.autoSave === "off" ? "afterDelay" : "off" }),
      },
      { id: "cmd-keymap", kind: "command", group: settingsGroup, label: tr(`打开快捷键设置（当前：${presetShortName}）`, `Open Keymap Settings (Current: ${presetShortName})`), shortcut: formatShortcut("workbench.keymapSettings"), icon: Keyboard, run: () => openKeymapModal() },
      { id: "cmd-hub", kind: "command", group: aiGroup, label: tr("打开模型供应商与本地协议网关中心", "Open Model Providers & Local Gateway Hub"), shortcut: formatShortcut("workbench.modelHub"), icon: SlidersHorizontal, run: () => openModelHub("providers") },
      { id: "cmd-sidebar", kind: "command", group: aiGroup, label: tr("折叠 / 展开左侧栏", "Toggle Left Sidebar"), shortcut: formatShortcut("workbench.toggleSidebar"), icon: PanelLeft, run: () => setSidebarOpen((v) => !v) },
      { id: "cmd-inspector", kind: "command", group: aiGroup, label: tr("折叠 / 展开右侧检视抽屉", "Toggle Right Inspector Drawer"), shortcut: formatShortcut("workbench.toggleInspector"), icon: PanelRight, run: () => setInspectorOpen((v) => !v) },
      { id: "cmd-terminal", kind: "command", group: terminalGroup, label: tr("打开 / 折叠集成终端（Shell / PowerShell / Git Bash）", "Toggle Integrated Terminal (Shell / PowerShell / Git Bash)"), shortcut: formatShortcut("workbench.toggleTerminal"), icon: Terminal, run: () => toggleBottomPanel("terminal") },
      { id: "cmd-git-console", kind: "command", group: terminalGroup, label: tr("打开 Git 控制台日志（Fetch / Pull / Push 详情）", "Open Git Console Log (Fetch / Pull / Push Details)"), icon: ScrollText, run: () => openBottomPanel("git-console") },
      { id: "cmd-output-console", kind: "command", group: terminalGroup, label: tr("打开运行与输出日志（通知 / 错误历史）", "Open Output & Run Log (Notifications / Error History)"), icon: TerminalSquare, run: () => openBottomPanel("output") },
    ];

    if (hasWorkspace) {
      base.push(
        {
          id: "cmd-run-configs",
          kind: "command",
          group: terminalGroup,
          label: tr("打开运行与启动配置（TopHeader 服务栏）", "Open Run & Service Configurations"),
          icon: Play,
          run: () => window.dispatchEvent(new CustomEvent("riffwave:open-run-configs")),
        },
        { id: "cmd-snap", kind: "command", group: checkpointGroup, label: tr("创建 Shadow Checkpoint 安全存档", "Create Shadow Checkpoint"), icon: ShieldCheck, run: () => void createQuickCheckpoint() },
        { id: "cmd-history", kind: "command", group: checkpointGroup, label: tr("打开 Shadow Checkpoints 时光机", "Open Shadow Checkpoints Drawer"), icon: History, run: () => setCheckpointDrawerOpen(true) }
      );
    }

    if (Object.values(runningScripts).some((r) => r.status === "running")) {
      base.push({
        id: "cmd-stop-all-scripts",
        kind: "command",
        group: terminalGroup,
        label: tr("停止全部运行中的启动脚本", "Stop All Running Launch Scripts"),
        icon: Square,
        run: () => stopAllLaunchScripts(),
      });
    }

    for (const preset of THEME_PRESETS) {
      const copy = getThemePresetCopy(preset.id, lang);
      base.push({
        id: `theme-${preset.id}`,
        kind: "command",
        group: themeGroup,
        label: tr(`切换主题：${copy.name}（${copy.subtitle}）`, `Switch Theme: ${copy.name} (${copy.subtitle})`),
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
    lang,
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
    tr,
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
            group: tr("跳转到行", "Go to Line"),
            label: tr(`跳转到第 ${line} 行`, `Go to Line ${line}`),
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
          group: tr("跳转到行", "Go to Line"),
          label: tr(
            `输入行号（1 ~ ${activeEditorStatus.totalLines || "?"}）`,
            `Enter a line number (1–${activeEditorStatus.totalLines || "?"})`
          ),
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
          group: tr("工作区全文搜索", "Find in Files"),
          label: query
            ? tr(`在工作区中搜索「${query}」`, `Search workspace for "${query}"`)
            : tr("打开工作区全文搜索（Find in Files）", "Open Find in Files"),
          sublabel: hasWorkspace ? workspacePath : tr("请先打开本地项目", "Open a local project first"),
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

      const fileBase = activeEditorStatus.path.split(/[\\/]/).pop();
      return ranked.map(({ s, indices }, idx) => ({
        id: `sym-${s.name}-${s.line}-${idx}`,
        kind: "symbol" as const,
        group: tr(`${fileBase} 符号`, `Symbols in ${fileBase}`),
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
    const fileGroup = tr("项目文件", "Project Files");
    if (hasWorkspace) {
      for (const f of files) {
        if (!query) {
          if (fileItems.length >= 8) break;
          fileItems.push({
            score: 0,
            item: {
              id: `file-${f.path}`,
              kind: "file",
              group: fileGroup,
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
            group: fileGroup,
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
    const threadGroup = tr("AI 会话", "AI Threads");
    const threads = loadThreads();
    for (const t of threads) {
      if (!query) {
        if (threadItems.length >= 5) break;
        threadItems.push({
          score: 0,
          item: {
            id: `thread-${t.id}`,
            kind: "thread",
            group: threadGroup,
            label: t.title,
            sublabel: tr(`${t.messages.length} 条消息`, `${t.messages.length} messages`),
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
          group: threadGroup,
          label: t.title,
          sublabel: tr(`${t.messages.length} 条消息`, `${t.messages.length} messages`),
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
  }, [activeEditorStatus, commands, files, hasWorkspace, mode, query, setActiveTab, symbols, tr, workspacePath]);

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
      className="rw-dialog rw-dialog--instant w-[620px]"
      aria-label={tr("Omnibar 快捷命令与文件跳转", "Command Palette & Quick Open")}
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
          {getModeLabel(mode, tr)}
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
          placeholder={tr(
            "搜索文件、AI 会话或命令（> 命令 · @ 符号 · # 全文 · : 跳行）...",
            "Search files, threads, or commands (> commands · @ symbols · # search · : line)..."
          )}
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
          ariaLabel={tr("Omnibar 结果列表", "Command Palette results")}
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
                ? tr("请先在 Code 模块打开一个代码文件", "Open a code file in Code view first")
                : tr("没有找到匹配项", "No matching items")}
            </div>
          }
        />
      </div>

      <div
        className="px-3.5 py-2 border-t flex items-center justify-between gap-2 text-micro text-[var(--text-muted)] select-none"
        style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-3 flex-wrap">
          <span><Kbd>&gt;</Kbd> {tr("命令", "Commands")}</span>
          <span><Kbd>@</Kbd> {tr("符号", "Symbols")}</span>
          <span><Kbd>#</Kbd> {tr("全文搜索", "Search")}</span>
          <span><Kbd>:</Kbd> {tr("跳行", "Go to Line")}</span>
        </div>
        <span className="hidden sm:inline">{tr("Ctrl+Enter 分屏打开", "Ctrl+Enter split right")}</span>
      </div>
    </dialog>
  );
}
