import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowDownToLine,
  ArrowUpCircle,
  Blocks,
  Check,
  CheckCircle2,
  Cpu,
  ExternalLink,
  GitBranch,
  Info,
  Keyboard,
  Loader2,
  Minus,
  Palette,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import { SegmentedControl, Switch } from "@/components/ui";
import { useKeymap } from "@/context/KeymapContext";
import {
  DEFAULT_PREFERENCES,
  useWorkbench,
  type SettingsTabId,
} from "@/context/WorkbenchContext";
import {
  applyAppIcon,
  APP_ICON_PRESETS,
  DEFAULT_APP_ICON,
  getAppIconPreset,
} from "@/lib/app-icons";
import {
  getAppIconCopy,
  getThemePresetCopy,
  useI18n,
  type AppLanguage,
} from "@/lib/i18n";
import {
  CJK_FONT_PRESETS,
  CODE_FONT_PRESETS,
  UI_FONT_PRESETS,
  isFontInstalled,
  type AutoSaveMode,
  type CodeFontWeight,
  type UiDensity,
} from "@/lib/fonts";
import { KEYMAP_PRESETS } from "@/lib/keymap";
import { ALL_RAIL_MODULES, RAIL_MODULES } from "@/lib/modules";
import { riffwaveApi } from "@/lib/riffwave-api";
import {
  THEME_PRESETS,
  type FormatterMode,
  type FormatterProbeEntry,
  type GitRepoConfigSnapshot,
  type OpenProjectBehavior,
  type ShellOpenWithStatus,
  type ThemePresetId,
} from "@/types/riffwave";

interface NavCategory {
  id: SettingsTabId;
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
  icon: typeof Palette;
  keywords: string[];
}

const CATEGORIES: NavCategory[] = [
  {
    id: "appearance",
    labelZh: "外观与主题",
    labelEn: "Appearance",
    descZh: "语言、模块、配色与图标",
    descEn: "Language, modules, themes & icons",
    icon: Palette,
    keywords: [
      "主题", "外观", "图标", "logo", "icon", "语言", "中文", "英文", "language", "english", "chinese",
      "启动", "动画", "splash", "animation", "黄色", "蜜金黄", "深色", "浅色", "暖纸", "石墨", "瓷白",
      "终端", "theme", "color", "模块", "侧边栏", "导航", "专注", "隐藏", "ai", "code", "api", "ops",
      "db", "database", "module", "sidebar", "rail",
    ],
  },
  {
    id: "editor",
    labelZh: "通用与编辑器",
    labelEn: "Editor & General",
    descZh: "窗口、右键打开方式与格式化",
    descEn: "Windows, Open With & formatting",
    icon: SlidersHorizontal,
    keywords: [
      "字号", "字体", "换行", "diff", "状态栏", "上下文", "格式化", "缩进", "formatter", "java",
      "editor", "font", "wrap", "tab", "窗口", "新窗口", "此窗口", "不再询问", "右键", "打开方式",
      "关联", "大文件",
    ],
  },
  {
    id: "keymap",
    labelZh: "快捷键",
    labelEn: "Keymap",
    descZh: "键位方案与自定义绑定",
    descEn: "Presets & custom bindings",
    icon: Keyboard,
    keywords: ["快捷键", "键位", "idea", "vscode", "keymap", "shortcut"],
  },
  {
    id: "models",
    labelZh: "模型与路由",
    labelEn: "Models & Routing",
    descZh: "API 供应商、本地网关与 CLI",
    descEn: "Providers, local gateway & CLIs",
    icon: Cpu,
    keywords: ["模型", "网关", "路由", "api", "key", "cli", "claude", "codex", "deepseek", "gateway"],
  },
  {
    id: "extensions",
    labelZh: "插件与扩展",
    labelEn: "Extensions",
    descZh: "MCP 服务器、Skills 与插件",
    descEn: "MCP servers, skills & plugins",
    icon: Blocks,
    keywords: ["插件", "mcp", "skill", "扩展", "连接器", "plugin"],
  },
  {
    id: "git",
    labelZh: "Git 与仓库",
    labelEn: "Git & Repository",
    descZh: "作者身份、拉取策略与远端",
    descEn: "Author, pull strategy & remotes",
    icon: GitBranch,
    keywords: ["git", "仓库", "user.name", "email", "rebase", "远端", "remote", "换行符"],
  },
  {
    id: "about",
    labelZh: "关于与更新",
    labelEn: "About & Updates",
    descZh: "版本检查、升级与开源协议",
    descEn: "Updates, release notes & license",
    icon: Info,
    keywords: ["关于", "版本", "更新", "升级", "开源", "协议", "about", "update", "upgrade", "check", "license", "gpl", "rust", "tauri"],
  },
];

// Real preview swatch colors for each of RiffWave's 4 theme presets (theme tile preview)
const THEME_TILE_PALETTE: Record<
  ThemePresetId,
  { bg: string; rail: string; panel: string; text: string; muted: string; accent: string; border: string }
> = {
  obsidian: {
    bg: "#111317",
    rail: "#0c0e11",
    panel: "#171a20",
    text: "#e6edf3",
    muted: "#7d8590",
    accent: "#d97757",
    border: "#262b34",
  },
  paper: {
    bg: "#f6f2ea",
    rail: "#ede7dc",
    panel: "#fbf8f2",
    text: "#2c2824",
    muted: "#7c7267",
    accent: "#c85a32",
    border: "#dfd6c7",
  },
  porcelain: {
    bg: "#f7f9fc",
    rail: "#edf1f7",
    panel: "#ffffff",
    text: "#18202c",
    muted: "#64748b",
    accent: "#2563eb",
    border: "#dce3ee",
  },
  terminal: {
    bg: "#0b110f",
    rail: "#070c0a",
    panel: "#111a16",
    text: "#d6f5e3",
    muted: "#6d9680",
    accent: "#2dd4a0",
    border: "#1c2e26",
  },
};

export function SettingsCenterModal() {
  const {
    settingsOpen,
    settingsTab,
    settingsFocusSection,
    clearSettingsFocusSection,
    openSettings,
    closeSettings,
    enabledModules,
    toggleModuleEnabled,
    enableAllModules,
    settingsSessionInitialModules,
    themePreset,
    setThemePreset,
    preferences,
    updatePreferences,
    resetPreferences,
    replayStartupSplash,
    workspacePath,
    activeGitRepoPath,
    hasWorkspace,
    gitStatus,
    checkpoints,
    refreshCheckpoints,
    setCheckpointDrawerOpen,
    gatewayStatus,
    providers,
    clis,
    mcpServers,
    skills,
    plugins,
    openModelHub,
    openPluginsHub,
    isTauri,
    notify,
    updateSnapshot,
    checkForUpdates,
    downloadUpdate,
    cancelUpdateDownload,
    installAndRestartUpdate,
    skipUpdateVersion,
    updateUpdaterSettings,
  } = useWorkbench();

  const { presetId, setPresetId, overrides, conflicts, openKeymapModal } = useKeymap();
  const { lang, tr } = useI18n();

  const dialogRef = useRef<HTMLDialogElement>(null);
  const modulesCardRef = useRef<HTMLDivElement>(null);
  const [highlightModulesCard, setHighlightModulesCard] = useState(false);
  const [activeTab, setActiveTab] = useState<SettingsTabId>(settingsTab);
  const [search, setSearch] = useState("");

  // Git repo config inline state
  const [repoConfig, setRepoConfig] = useState<GitRepoConfigSnapshot | null>(null);
  const [loadingGitCfg, setLoadingGitCfg] = useState(false);
  const [savingGitKey, setSavingGitKey] = useState<string | null>(null);
  const [confirmClearSnaps, setConfirmClearSnaps] = useState(false);
  const [clearingSnaps, setClearingSnaps] = useState(false);
  // Formatter detection state
  const [formatters, setFormatters] = useState<FormatterProbeEntry[]>([]);
  const [probingFormatters, setProbingFormatters] = useState(false);
  // OS right-click "Open With" integration state
  const [openWithStatus, setOpenWithStatus] = useState<ShellOpenWithStatus | null>(null);
  const [openWithBusy, setOpenWithBusy] = useState(false);
  // In-app update confirm state (inline, never window.confirm)
  const [confirmInstallUpdate, setConfirmInstallUpdate] = useState(false);

  const probeFormatters = () => {
    setProbingFormatters(true);
    riffwaveApi
      .detectFormatters(workspacePath || ".")
      .then((list) => setFormatters(list))
      .catch(() => setFormatters([]))
      .finally(() => setProbingFormatters(false));
  };

  const refreshOpenWithStatus = () => {
    riffwaveApi
      .getShellOpenWithStatus()
      .then((st) => setOpenWithStatus(st))
      .catch(() => setOpenWithStatus(null));
  };

  useEffect(() => {
    if (!settingsOpen || activeTab !== "editor") return;
    probeFormatters();
    refreshOpenWithStatus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, settingsOpen, workspacePath]);

  const handleToggleOpenWith = async (enabled: boolean) => {
    updatePreferences({ shellOpenWithEnabled: enabled });
    if (!isTauri) {
      notify("info", enabled ? "已开启右键「打开方式」偏好" : "已关闭右键「打开方式」偏好", "将在桌面端生效");
      return;
    }
    setOpenWithBusy(true);
    try {
      const next = enabled
        ? await riffwaveApi.registerShellOpenWith()
        : await riffwaveApi.unregisterShellOpenWith();
      setOpenWithStatus(next);
      notify(
        enabled ? "success" : "info",
        enabled ? "已注册系统右键「打开方式」" : "已移除系统右键「打开方式」",
        enabled
          ? `已加入 ${next.extensionCount} 种常见格式候选列表，未修改任何默认文件关联`
          : "已清理当前用户下的 RiffWave Open With 注册表项"
      );
    } catch (err) {
      notify("error", "更新系统右键集成失败", err instanceof Error ? err.message : String(err));
      refreshOpenWithStatus();
    } finally {
      setOpenWithBusy(false);
    }
  };

  const handleRefreshOpenWith = async () => {
    if (!isTauri) return;
    setOpenWithBusy(true);
    try {
      const next = await riffwaveApi.registerShellOpenWith();
      setOpenWithStatus(next);
      notify("success", "已刷新系统右键「打开方式」", `覆盖 ${next.extensionCount} 种格式 · 指向当前程序路径`);
    } catch (err) {
      notify("error", "刷新右键集成失败", err instanceof Error ? err.message : String(err));
    } finally {
      setOpenWithBusy(false);
    }
  };

  useEffect(() => {
    setActiveTab(settingsTab);
  }, [settingsTab]);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (settingsOpen && !dlg.open) {
      setSearch("");
      dlg.showModal();
    } else if (!settingsOpen && dlg.open) {
      dlg.close();
    }
  }, [settingsOpen]);

  // Smoothly scroll & highlight the Modules card when navigated from Single-Module pill or Command Palette
  useEffect(() => {
    if (!settingsOpen || settingsFocusSection !== "modules" || activeTab !== "appearance") return;
    const t = window.setTimeout(() => {
      modulesCardRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
      setHighlightModulesCard(true);
      clearSettingsFocusSection();
    }, 60);
    const clearTimer = window.setTimeout(() => setHighlightModulesCard(false), 1500);
    return () => {
      window.clearTimeout(t);
      window.clearTimeout(clearTimer);
    };
  }, [settingsOpen, settingsFocusSection, activeTab, clearSettingsFocusSection]);

  // Load real Git repo config when opening Git tab
  const gitRepoPath = activeGitRepoPath || gitStatus?.repoRoot || workspacePath;
  useEffect(() => {
    if (!settingsOpen || activeTab !== "git" || !hasWorkspace || !gitStatus) return;
    let cancelled = false;
    setLoadingGitCfg(true);
    riffwaveApi
      .gitGetRepoConfig(gitRepoPath)
      .then((cfg) => {
        if (!cancelled) setRepoConfig(cfg);
      })
      .catch(() => {
        if (!cancelled) setRepoConfig(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingGitCfg(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeTab, gitStatus, hasWorkspace, settingsOpen, gitRepoPath]);

  const filteredCategories = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return CATEGORIES;
    return CATEGORIES.filter(
      (c) =>
        c.labelZh.toLowerCase().includes(q) ||
        c.labelEn.toLowerCase().includes(q) ||
        c.descZh.toLowerCase().includes(q) ||
        c.descEn.toLowerCase().includes(q) ||
        c.keywords.some((k) => k.toLowerCase().includes(q))
    );
  }, [search]);

  useEffect(() => {
    if (
      search.trim() &&
      filteredCategories.length > 0 &&
      !filteredCategories.some((c) => c.id === activeTab)
    ) {
      setActiveTab(filteredCategories[0].id);
    }
  }, [activeTab, filteredCategories, search]);

  const handleSaveGitConfig = async (
    key: "user.name" | "user.email" | "pull.rebase" | "core.autocrlf" | "init.defaultBranch",
    value: string
  ) => {
    if (!hasWorkspace) return;
    setSavingGitKey(key);
    try {
      const updated = await riffwaveApi.gitSetRepoConfig(gitRepoPath, key, value);
      setRepoConfig(updated);
      notify("success", "已更新 Git 仓库配置", `${key} = ${value || "(已清除)"}`);
    } catch (err) {
      notify("error", "保存 Git 配置失败", err instanceof Error ? err.message : String(err));
    } finally {
      setSavingGitKey(null);
    }
  };

  const isPrefsModified =
    preferences.uiFont !== DEFAULT_PREFERENCES.uiFont ||
    preferences.cjkFont !== DEFAULT_PREFERENCES.cjkFont ||
    preferences.uiDensity !== DEFAULT_PREFERENCES.uiDensity ||
    preferences.codeFont !== DEFAULT_PREFERENCES.codeFont ||
    preferences.codeFontSize !== DEFAULT_PREFERENCES.codeFontSize ||
    preferences.codeLineHeight !== DEFAULT_PREFERENCES.codeLineHeight ||
    preferences.codeFontWeight !== DEFAULT_PREFERENCES.codeFontWeight ||
    preferences.codeLigatures !== DEFAULT_PREFERENCES.codeLigatures ||
    preferences.autoSave !== DEFAULT_PREFERENCES.autoSave ||
    preferences.autoSaveDelay !== DEFAULT_PREFERENCES.autoSaveDelay ||
    preferences.formatOnSave !== DEFAULT_PREFERENCES.formatOnSave ||
    preferences.tabSize !== DEFAULT_PREFERENCES.tabSize ||
    preferences.insertSpaces !== DEFAULT_PREFERENCES.insertSpaces ||
    preferences.formatterMode !== DEFAULT_PREFERENCES.formatterMode ||
    Object.values(preferences.customFormatters).some((v) => v.trim().length > 0) ||
    preferences.showStatusBar !== DEFAULT_PREFERENCES.showStatusBar ||
    preferences.defaultDiffMode !== DEFAULT_PREFERENCES.defaultDiffMode ||
    preferences.defaultDiffWrap !== DEFAULT_PREFERENCES.defaultDiffWrap ||
    preferences.defaultDiffContext !== DEFAULT_PREFERENCES.defaultDiffContext ||
    preferences.openProjectBehavior !== DEFAULT_PREFERENCES.openProjectBehavior ||
    preferences.enabledModules.length !== ALL_RAIL_MODULES.length;

  const uiPresetKnown = UI_FONT_PRESETS.some((p) => p.id === preferences.uiFont);
  const cjkPresetKnown = CJK_FONT_PRESETS.some((p) => p.id === preferences.cjkFont);
  const codePresetKnown = CODE_FONT_PRESETS.some((p) => p.id === preferences.codeFont);

  const autoSaveHint: Record<AutoSaveMode, string> = {
    off: "仅在手动按 Ctrl+S / Cmd+S 时写入磁盘",
    afterDelay: `停止输入 ${preferences.autoSaveDelay} ms 后自动保存当前修改`,
    onFocusChange: "编辑器失去焦点或切换标签页时自动保存",
    onWindowChange: "切换应用窗口或窗口失焦时自动保存全部未保存文件",
  };

  const readyProviders = providers.filter(
    (p) => p.enabled && (p.hasApiKey || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(p.baseUrl))
  ).length;
  const installedClis = clis.filter((c) => c.installed).length;
  const overrideCount = Object.keys(overrides).length;

  return (
    <dialog
      ref={dialogRef}
      onCancel={(e) => {
        e.preventDefault();
        closeSettings();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) closeSettings();
      }}
      className="rw-dialog w-[900px] max-w-[94vw] h-[78vh] max-h-[720px] p-0 rounded-[var(--radius-lg)] border overflow-hidden"
      style={{
        backgroundColor: "var(--bg-panel)",
        borderColor: "var(--border-default)",
        color: "var(--text-primary)",
      }}
    >
      <div className="h-full flex min-h-0 overflow-hidden select-none">
        {/* ==================== LEFT CATEGORY SIDEBAR  ==================== */}
        <aside
          className="w-[224px] shrink-0 border-r flex flex-col min-h-0"
          style={{
            backgroundColor: "var(--bg-inset)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <div className="px-3.5 pt-3.5 pb-2.5 space-y-2.5 shrink-0">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Settings className="w-4 h-4 text-[var(--accent-primary)]" />
                <span className="text-body-sm font-semibold text-[var(--text-primary)]">
                  {tr("设置中心", "Settings")}
                </span>
              </div>
              <kbd
                className="text-micro font-mono-code px-1.5 py-0.5 rounded-[var(--radius-xs)]"
                style={{ backgroundColor: "var(--bg-elevated)", color: "var(--text-muted)" }}
              >
                Esc
              </kbd>
            </div>

            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={tr("搜索设置项...", "Search settings...")}
                className="rw-input w-full pl-7 pr-6 py-1 text-footnote"
                aria-label={tr("搜索设置项", "Search settings")}
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          </div>

          <nav className="flex-1 min-h-0 overflow-y-auto rw-scroll px-2 pb-3 space-y-0.5">
            {filteredCategories.length === 0 ? (
              <div className="px-3 py-6 text-center text-footnote text-[var(--text-muted)]">
                未找到匹配的设置分类
              </div>
            ) : (
              filteredCategories.map((cat) => {
                const Icon = cat.icon;
                const active = activeTab === cat.id;
                return (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => {
                      setActiveTab(cat.id);
                      openSettings(cat.id);
                    }}
                    className="w-full text-left px-2.5 py-2 rounded-[var(--radius-sm)] border flex items-center gap-2.5 transition-colors cursor-pointer"
                    style={
                      active
                        ? {
                            backgroundColor: "var(--bg-elevated)",
                            borderColor: "var(--border-default)",
                            color: "var(--text-primary)",
                          }
                        : {
                            backgroundColor: "transparent",
                            borderColor: "transparent",
                            color: "var(--text-secondary)",
                          }
                    }
                  >
                    <Icon
                      className="w-4 h-4 shrink-0"
                      style={{ color: active ? "var(--accent-primary)" : "var(--text-muted)" }}
                    />
                    <div className="min-w-0">
                      <div
                        className="text-footnote truncate leading-tight"
                        style={{ fontWeight: active ? 600 : 500 }}
                      >
                        {tr(cat.labelZh, cat.labelEn)}
                      </div>
                      <div className="text-micro text-[var(--text-muted)] truncate mt-0.5">
                        {tr(cat.descZh, cat.descEn)}
                      </div>
                    </div>
                  </button>
                );
              })
            )}
          </nav>
        </aside>

        {/* ==================== RIGHT CONTENT PANEL (Instant-Apply Cards) ==================== */}
        <section
          className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden"
          style={{ backgroundColor: "var(--bg-canvas)" }}
        >
          <div
            className="h-12 px-6 border-b flex items-center justify-between gap-3 shrink-0"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div>
              <h2 className="text-body font-semibold text-[var(--text-primary)] m-0">
                {(() => {
                  const found = CATEGORIES.find((c) => c.id === activeTab);
                  return found ? tr(found.labelZh, found.labelEn) : "";
                })()}
              </h2>
              <p className="text-caption text-[var(--text-muted)] m-0">
                {(() => {
                  const found = CATEGORIES.find((c) => c.id === activeTab);
                  return `${found ? tr(found.descZh, found.descEn) : ""} · ${tr("所有修改即时生效", "Changes apply immediately")}`;
                })()}
              </p>
            </div>
            <button
              type="button"
              onClick={closeSettings}
              className="rw-btn rw-btn-ghost p-1.5"
              title="关闭设置 (Esc)"
              aria-label="关闭设置"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto rw-scroll px-6 py-5 space-y-5">
            {/* 1. APPEARANCE & THEME TILES */}
            {activeTab === "appearance" && (
              <>
                {/* Language & Startup Splash Card */}
                <div
                  className="rounded-[var(--radius-md)] border divide-y"
                  style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                >
                  <div className="p-4 flex items-center justify-between gap-4 flex-wrap">
                    <div>
                      <div className="text-body-sm font-medium text-[var(--text-primary)]">
                        {tr("界面语言", "Interface Language")}
                      </div>
                      <div className="text-caption text-[var(--text-muted)] mt-0.5">
                        {tr(
                          "切换界面与托盘菜单显示语言（默认简体中文，支持中英双语预览）",
                          "Switch UI and system tray menu language (Chinese default, English preview)"
                        )}
                      </div>
                    </div>
                    <SegmentedControl<AppLanguage>
                      ariaLabel={tr("界面语言", "Interface Language")}
                      value={preferences.language}
                      onChange={(nextLang) => {
                        updatePreferences({ language: nextLang });
                        notify(
                          "success",
                          nextLang === "en" ? "Language switched to English" : "界面语言已切换为简体中文"
                        );
                      }}
                      options={[
                        { id: "zh-CN", label: "简体中文" },
                        { id: "en", label: "English" },
                      ]}
                    />
                  </div>

                  <div
                    className="p-4 flex items-center justify-between gap-4 flex-wrap"
                    style={{ borderColor: "var(--border-subtle)" }}
                  >
                    <div>
                      <div className="text-body-sm font-medium text-[var(--text-primary)]">
                        {tr("启动动画", "Startup Animation")}
                      </div>
                      <div className="text-caption text-[var(--text-muted)] mt-0.5">
                        {tr(
                          "启动时播放拨片扫弦与主题色切换动画，并以您当前选择的图标收尾飞入左上角",
                          "Play the pick-strum intro on launch, settling on your chosen icon and flying into the top-left corner"
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-2.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => replayStartupSplash()}
                        className="rw-btn py-1 px-2.5 text-caption"
                        title={tr("立即播放一遍启动动画", "Preview startup animation now")}
                      >
                        <Play className="w-3 h-3 text-[var(--accent-primary)]" />
                        <span>{tr("立即预览", "Preview")}</span>
                      </button>
                      <Switch
                        ariaLabel={tr("启用启动动画", "Enable startup animation")}
                        checked={preferences.startupSplashEnabled}
                        onChange={(startupSplashEnabled) =>
                          updatePreferences({ startupSplashEnabled })
                        }
                      />
                    </div>
                  </div>
                </div>

                {/* Workbench Modules & Collapsible Sidebar Card */}
                <div
                  id="rw-settings-modules"
                  ref={modulesCardRef}
                  className={`rounded-[var(--radius-md)] border divide-y ${
                    highlightModulesCard ? "rw-section-highlight" : ""
                  }`}
                  style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                >
                  <div className="p-4 flex items-start justify-between gap-3 flex-wrap">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-body-sm font-semibold text-[var(--text-primary)]">
                          {tr("工作区模块与侧边栏", "Workbench Modules & Sidebar")}
                        </span>
                        <span
                          className="rw-badge text-micro font-mono-code tabular-nums"
                          style={
                            enabledModules.length === 1
                              ? {
                                  backgroundColor: "var(--accent-primary-soft)",
                                  color: "var(--accent-primary)",
                                }
                              : {
                                  backgroundColor: "var(--bg-inset)",
                                  color: "var(--text-muted)",
                                }
                          }
                        >
                          {enabledModules.length === 1
                            ? tr("单模块专注 · 已隐藏侧边栏", "Focus mode · Sidebar hidden")
                            : tr(
                                `已启用 ${enabledModules.length} / ${ALL_RAIL_MODULES.length}`,
                                `${enabledModules.length} / ${ALL_RAIL_MODULES.length} active`
                              )}
                        </span>
                      </div>
                      <div className="text-caption text-[var(--text-muted)] leading-relaxed">
                        {tr(
                          "按需开启或隐藏左侧模块（至少保留 1 个）；仅剩 1 个时自动隐藏侧边栏进入专注视图。关闭设置后生效。",
                          "Show or hide left-rail modules (at least 1 required). The sidebar auto-hides in single-module mode. Changes animate out when Settings closes."
                        )}
                      </div>
                    </div>
                    {enabledModules.length < ALL_RAIL_MODULES.length && (
                      <button
                        type="button"
                        onClick={enableAllModules}
                        className="rw-btn py-1 px-2.5 text-caption shrink-0"
                      >
                        {tr("全部开启", "Enable all")}
                      </button>
                    )}
                  </div>

                  {RAIL_MODULES.map((mod) => {
                    const ModIcon = mod.icon;
                    const enabled = enabledModules.includes(mod.id);
                    const isOnlyRemaining = enabled && enabledModules.length === 1;
                    const pendingRemove =
                      !enabled && settingsSessionInitialModules.includes(mod.id);
                    const pendingAdd =
                      enabled && !settingsSessionInitialModules.includes(mod.id);

                    return (
                      <div
                        key={mod.id}
                        className="px-4 py-3 flex items-center justify-between gap-3"
                        style={{ borderColor: "var(--border-subtle)" }}
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <div
                            className="w-8 h-8 rounded-[var(--radius-sm)] border flex items-center justify-center shrink-0"
                            style={{
                              backgroundColor: enabled ? "var(--bg-selected)" : "var(--bg-inset)",
                              borderColor: enabled ? "var(--border-default)" : "var(--border-subtle)",
                            }}
                          >
                            <ModIcon
                              className="w-4 h-4"
                              style={{
                                color: enabled ? "var(--accent-primary)" : "var(--text-muted)",
                              }}
                            />
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-body-sm font-medium text-[var(--text-primary)]">
                                {tr(mod.nameZh, mod.nameEn)}
                              </span>
                              {isOnlyRemaining && (
                                <span
                                  className="rw-badge text-micro"
                                  style={{
                                    backgroundColor: "var(--bg-inset)",
                                    color: "var(--text-muted)",
                                  }}
                                >
                                  {tr("至少保留 1 个", "Keep at least 1")}
                                </span>
                              )}
                              {pendingRemove && (
                                <span
                                  className="rw-badge text-micro"
                                  style={{
                                    backgroundColor: "var(--status-warn-soft)",
                                    color: "var(--status-warn)",
                                  }}
                                >
                                  {tr("关闭设置后移除", "Removes on close")}
                                </span>
                              )}
                              {pendingAdd && (
                                <span
                                  className="rw-badge text-micro"
                                  style={{
                                    backgroundColor: "var(--status-ok-soft)",
                                    color: "var(--status-ok)",
                                  }}
                                >
                                  {tr("关闭设置后入场", "Appears on close")}
                                </span>
                              )}
                            </div>
                            <div className="text-caption text-[var(--text-muted)] truncate mt-0.5">
                              {tr(mod.descZh, mod.descEn)}
                            </div>
                          </div>
                        </div>

                        <Switch
                          ariaLabel={tr(
                            `显示 ${mod.nameZh} 模块`,
                            `Show ${mod.nameEn} module`
                          )}
                          checked={enabled}
                          disabled={isOnlyRemaining}
                          onChange={(next) => toggleModuleEnabled(mod.id, next)}
                        />
                      </div>
                    );
                  })}
                </div>

                <div className="space-y-2.5">
                  <div className="text-body-sm font-semibold text-[var(--text-primary)]">
                    {tr("配色主题", "Color Theme")}
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    {THEME_PRESETS.map((preset) => {
                      const active = themePreset === preset.id;
                      const pal = THEME_TILE_PALETTE[preset.id];
                      const themeCopy = getThemePresetCopy(preset.id, lang);
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          onClick={() => setThemePreset(preset.id)}
                          className="text-left rounded-[var(--radius-md)] border p-2.5 transition-[border-color,background-color,filter] cursor-pointer space-y-2.5 hover:brightness-98"
                          style={{
                            backgroundColor: active ? "var(--bg-selected)" : "var(--bg-elevated)",
                            borderColor: active ? "var(--accent-primary)" : "var(--border-default)",
                          }}
                        >
                          {/* Mini Workbench Preview Tile */}
                          <div
                            className="h-[68px] rounded-[6px] border overflow-hidden flex"
                            style={{ backgroundColor: pal.bg, borderColor: pal.border }}
                          >
                            <div
                              className="w-4 h-full border-r flex flex-col items-center py-2 gap-1.5"
                              style={{ backgroundColor: pal.rail, borderColor: pal.border }}
                            >
                              <span
                                className="w-1.5 h-1.5 rounded-full"
                                style={{ backgroundColor: pal.accent }}
                              />
                              <span
                                className="w-1.5 h-1.5 rounded-full opacity-40"
                                style={{ backgroundColor: pal.muted }}
                              />
                              <span
                                className="w-1.5 h-1.5 rounded-full opacity-40"
                                style={{ backgroundColor: pal.muted }}
                              />
                            </div>
                            <div
                              className="w-12 h-full border-r p-1.5 space-y-1"
                              style={{ backgroundColor: pal.panel, borderColor: pal.border }}
                            >
                              <div
                                className="h-1.5 w-8 rounded-full opacity-60"
                                style={{ backgroundColor: pal.text }}
                              />
                              <div
                                className="h-1.5 w-6 rounded-full opacity-35"
                                style={{ backgroundColor: pal.muted }}
                              />
                              <div
                                className="h-1.5 w-7 rounded-full opacity-35"
                                style={{ backgroundColor: pal.muted }}
                              />
                            </div>
                            <div className="flex-1 p-2 space-y-1.5">
                              <div className="flex items-center gap-1">
                                <span
                                  className="h-1.5 w-10 rounded-full"
                                  style={{ backgroundColor: pal.accent }}
                                />
                                <span
                                  className="h-1.5 w-12 rounded-full opacity-50"
                                  style={{ backgroundColor: pal.text }}
                                />
                              </div>
                              <div
                                className="h-1.5 w-4/5 rounded-full opacity-40"
                                style={{ backgroundColor: pal.text }}
                              />
                              <div
                                className="h-1.5 w-3/5 rounded-full opacity-30"
                                style={{ backgroundColor: pal.muted }}
                              />
                              <div
                                className="h-1.5 w-2/3 rounded-full opacity-40"
                                style={{ backgroundColor: pal.text }}
                              />
                            </div>
                          </div>

                          <div className="flex items-center justify-between gap-2">
                            <div className="min-w-0">
                              <div className="text-body-sm font-semibold text-[var(--text-primary)] truncate">
                                {themeCopy.name}
                              </div>
                              <div className="text-caption text-[var(--text-muted)] truncate">
                                {themeCopy.subtitle}
                              </div>
                            </div>
                            {active && (
                              <span
                                className="w-5 h-5 rounded-full flex items-center justify-center shrink-0"
                                style={{
                                  backgroundColor: "var(--accent-primary)",
                                  color: "var(--accent-fg)",
                                }}
                              >
                                <Check className="w-3 h-3" />
                              </span>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* App Icon Picker (Syncs window, taskbar, tray & Windows shortcuts) */}
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="text-body-sm font-semibold text-[var(--text-primary)]">
                        {tr("应用图标", "App Icon")}
                      </div>
                      <div className="text-caption text-[var(--text-muted)] mt-0.5">
                        {tr(
                          "默认浅金奶黄，切换后同步更新窗口图标、任务栏、系统托盘、桌面快捷方式与左上角 Logo",
                          "Blonde default. Syncs window, taskbar, system tray, desktop shortcuts, and header logo"
                        )}
                      </div>
                    </div>
                    {preferences.appIcon !== DEFAULT_APP_ICON && (
                      <button
                        type="button"
                        onClick={() => {
                          updatePreferences({ appIcon: DEFAULT_APP_ICON });
                          void applyAppIcon(DEFAULT_APP_ICON, { force: true }).then((res) => {
                            const extra = res && res.shortcutsUpdated > 0
                              ? tr(` · 已更新 ${res.shortcutsUpdated} 个快捷方式`, ` · ${res.shortcutsUpdated} shortcut(s) updated`)
                              : "";
                            notify(
                              "success",
                              tr("已恢复默认图标", "Reset to default icon"),
                              tr("应用图标已切回「浅金奶黄」", "Switched back to Blonde") + extra
                            );
                          });
                        }}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border text-caption text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-colors"
                        style={{ borderColor: "var(--border-subtle)" }}
                      >
                        <RotateCcw className="w-3 h-3" />
                        {tr("恢复默认", "Reset")}
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-3 gap-2.5">
                    {APP_ICON_PRESETS.map((iconPreset) => {
                      const active = preferences.appIcon === iconPreset.id;
                      const iconCopy = getAppIconCopy(iconPreset.id, lang);
                      return (
                        <button
                          key={iconPreset.id}
                          type="button"
                          onClick={() => {
                            if (active) return;
                            updatePreferences({ appIcon: iconPreset.id });
                            void applyAppIcon(iconPreset.id, { force: true }).then((res) => {
                              const syncedParts: string[] = [];
                              if (res) {
                                if (res.windowsUpdated > 0) syncedParts.push(tr("窗口/任务栏", "window/taskbar"));
                                if (res.trayUpdated) syncedParts.push(tr("系统托盘", "tray"));
                                if (res.shortcutsUpdated > 0) {
                                  syncedParts.push(
                                    tr(`${res.shortcutsUpdated} 个快捷方式`, `${res.shortcutsUpdated} shortcut(s)`)
                                  );
                                }
                              }
                              const detail =
                                syncedParts.length > 0
                                  ? tr(
                                      `已切换为「${iconCopy.name}」· 已同步：${syncedParts.join("、")}`,
                                      `Switched to ${iconCopy.name} · Synced: ${syncedParts.join(", ")}`
                                    )
                                  : tr(
                                      `已切换为「${iconCopy.name}」`,
                                      `Switched to ${iconCopy.name}`
                                    );
                              notify("success", tr("应用图标已更新", "App icon updated"), detail);
                            });
                          }}
                          className="text-left rounded-[var(--radius-md)] border p-2.5 transition-[border-color,background-color,filter] cursor-pointer flex items-center gap-2.5 hover:brightness-98"
                          style={{
                            backgroundColor: active ? "var(--bg-selected)" : "var(--bg-elevated)",
                            borderColor: active ? "var(--accent-primary)" : "var(--border-default)",
                          }}
                        >
                          <img
                            src={iconPreset.png}
                            alt={iconCopy.name}
                            className="w-10 h-10 shrink-0"
                            style={{ filter: "drop-shadow(0 1px 3px rgba(0,0,0,0.10))" }}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="text-body-sm font-semibold text-[var(--text-primary)] truncate">
                                {iconCopy.name}
                              </span>
                              {iconPreset.isDefault && (
                                <span
                                  className="text-[10px] px-1 py-0.2 rounded font-medium shrink-0"
                                  style={{
                                    backgroundColor: "rgba(244, 208, 111, 0.22)",
                                    color: "var(--text-secondary)",
                                  }}
                                >
                                  {tr("默认", "Default")}
                                </span>
                              )}
                            </div>
                            <div className="text-caption text-[var(--text-muted)] truncate mt-0.5">
                              {iconCopy.desc}
                            </div>
                          </div>
                          {active && (
                            <span
                              className="w-4 h-4 rounded-full flex items-center justify-center shrink-0"
                              style={{
                                backgroundColor: "var(--accent-primary)",
                                color: "var(--accent-fg)",
                              }}
                            >
                              <Check className="w-2.5 h-2.5" />
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Fonts & Density Card  */}
                <div
                  className="rounded-[var(--radius-md)] border divide-y"
                  style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                >
                  <div className="px-4 py-3 flex items-center justify-between gap-2">
                    <div>
                      <div className="text-body-sm font-semibold text-[var(--text-primary)]">
                        {tr("字体与界面密度", "Fonts & UI Density")}
                      </div>
                      <div className="text-caption text-[var(--text-muted)] mt-0.5">
                        {tr(
                          "独立配置界面字体、中文字体、等宽代码字体与排版参数",
                          "Configure UI font, CJK fallback, monospace code font, and typography"
                        )}
                      </div>
                    </div>
                  </div>

                  {/* UI Density */}
                  <div className="p-4 flex items-center justify-between gap-4" style={{ borderColor: "var(--border-subtle)" }}>
                    <div>
                      <div className="text-body-sm font-medium text-[var(--text-primary)]">{tr("界面密度", "UI Density")}</div>
                      <div className="text-caption text-[var(--text-muted)] mt-0.5">
                        {tr(
                          "等比缩放全站字号阶梯（紧凑 92% / 标准 100% / 宽松 108%）",
                          "Scale UI type ramp proportionally (92% / 100% / 108%)"
                        )}
                      </div>
                    </div>
                    <SegmentedControl<UiDensity>
                      ariaLabel={tr("界面密度", "UI Density")}
                      value={preferences.uiDensity}
                      onChange={(uiDensity) => updatePreferences({ uiDensity })}
                      options={[
                        { id: "compact", label: tr("紧凑", "Compact") },
                        { id: "standard", label: tr("标准", "Standard") },
                        { id: "comfortable", label: tr("宽松", "Comfortable") },
                      ]}
                    />
                  </div>

                  {/* UI Font */}
                  <div className="p-4 space-y-2" style={{ borderColor: "var(--border-subtle)" }}>
                    <div className="flex items-center justify-between gap-4">
                      <div>
                        <div className="text-body-sm font-medium text-[var(--text-primary)]">{tr("界面字体 (UI)", "UI Font")}</div>
                        <div className="text-caption text-[var(--text-muted)] mt-0.5">{tr("用于导航、菜单、按钮与英文 UI 标签", "Used for navigation, menus, buttons, and Latin UI labels")}</div>
                      </div>
                      <select
                        value={uiPresetKnown ? preferences.uiFont : "custom"}
                        onChange={(e) => {
                          const v = e.target.value;
                          updatePreferences({ uiFont: v === "custom" ? "Inter" : v });
                        }}
                        className="rw-input py-1 px-2 text-footnote w-[220px]"
                      >
                        {UI_FONT_PRESETS.map((p) => {
                          const missing = p.probe ? !isFontInstalled(p.probe) : false;
                          return (
                            <option key={p.id} value={p.id}>
                              {p.label}{missing ? "（未安装）" : ""}
                            </option>
                          );
                        })}
                      </select>
                    </div>
                    {(!uiPresetKnown || preferences.uiFont === "custom") && (
                      <input
                        type="text"
                        value={preferences.uiFont === "custom" ? "" : preferences.uiFont}
                        onChange={(e) => updatePreferences({ uiFont: e.target.value || "theme" })}
                        placeholder="输入本机已安装字体名，如 Geist, Inter"
                        className="rw-input w-full text-footnote"
                      />
                    )}
                  </div>

                  {/* CJK Font */}
                  <div className="p-4 space-y-2" style={{ borderColor: "var(--border-subtle)" }}>
                    <div className="flex items-center justify-between gap-4">
                      <div>
                        <div className="text-body-sm font-medium text-[var(--text-primary)]">{tr("中文字体 (CJK)", "CJK Font")}</div>
                        <div className="text-caption text-[var(--text-muted)] mt-0.5">{tr("紧随英文字体之后作为中文回退字体栈", "Fallback font stack after Latin UI font")}</div>
                      </div>
                      <select
                        value={cjkPresetKnown ? preferences.cjkFont : "custom"}
                        onChange={(e) => {
                          const v = e.target.value;
                          updatePreferences({ cjkFont: v === "custom" ? "Microsoft YaHei UI" : v });
                        }}
                        className="rw-input py-1 px-2 text-footnote w-[220px]"
                      >
                        {CJK_FONT_PRESETS.map((p) => {
                          const missing = p.probe ? !isFontInstalled(p.probe) : false;
                          return (
                            <option key={p.id} value={p.id}>
                              {p.label}{missing ? "（未安装）" : ""}
                            </option>
                          );
                        })}
                      </select>
                    </div>
                    {(!cjkPresetKnown || preferences.cjkFont === "custom") && (
                      <input
                        type="text"
                        value={preferences.cjkFont === "custom" ? "" : preferences.cjkFont}
                        onChange={(e) => updatePreferences({ cjkFont: e.target.value || "system" })}
                        placeholder="输入本机中文字体名，如 HarmonyOS Sans SC"
                        className="rw-input w-full text-footnote"
                      />
                    )}
                  </div>

                  {/* Code Font */}
                  <div className="p-4 space-y-2" style={{ borderColor: "var(--border-subtle)" }}>
                    <div className="flex items-center justify-between gap-4">
                      <div>
                        <div className="text-body-sm font-medium text-[var(--text-primary)]">{tr("代码字体 (Mono)", "Code Font (Mono)")}</div>
                        <div className="text-caption text-[var(--text-muted)] mt-0.5">{tr("用于代码编辑器、Diff、终端与代码块", "Used in editors, diff views, terminal, and code blocks")}</div>
                      </div>
                      <select
                        value={codePresetKnown ? preferences.codeFont : "custom"}
                        onChange={(e) => {
                          const v = e.target.value;
                          updatePreferences({ codeFont: v === "custom" ? "JetBrains Mono" : v });
                        }}
                        className="rw-input py-1 px-2 text-footnote w-[220px]"
                      >
                        {CODE_FONT_PRESETS.map((p) => {
                          const missing = p.probe ? !isFontInstalled(p.probe) : false;
                          return (
                            <option key={p.id} value={p.id}>
                              {p.label}{missing ? "（未安装）" : ""}
                            </option>
                          );
                        })}
                      </select>
                    </div>
                    {(!codePresetKnown || preferences.codeFont === "custom") && (
                      <input
                        type="text"
                        value={preferences.codeFont === "custom" ? "" : preferences.codeFont}
                        onChange={(e) => updatePreferences({ codeFont: e.target.value || "theme" })}
                        placeholder="输入等宽字体名，如 Maple Mono NF"
                        className="rw-input w-full font-mono-code text-footnote"
                      />
                    )}
                  </div>

                  {/* Code Size, Line Height, Weight, Ligatures */}
                  <div className="p-4 grid grid-cols-1 sm:grid-cols-2 gap-4" style={{ borderColor: "var(--border-subtle)" }}>
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-body-sm font-medium text-[var(--text-primary)]">{tr("代码字号", "Code Font Size")}</span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => updatePreferences({ codeFontSize: Math.max(10, preferences.codeFontSize - 1) })}
                          className="rw-btn p-1"
                          aria-label={tr("减小代码字号", "Decrease code font size")}
                        >
                          <Minus className="w-3.5 h-3.5" />
                        </button>
                        <span className="w-11 text-center font-mono-code text-footnote font-semibold tabular-nums">
                          {preferences.codeFontSize}px
                        </span>
                        <button
                          type="button"
                          onClick={() => updatePreferences({ codeFontSize: Math.min(24, preferences.codeFontSize + 1) })}
                          className="rw-btn p-1"
                          aria-label={tr("增大代码字号", "Increase code font size")}
                        >
                          <Plus className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <span className="text-body-sm font-medium text-[var(--text-primary)]">{tr("代码连字", "Font Ligatures")}</span>
                      <Switch
                        ariaLabel={tr("启用代码连字", "Enable code ligatures")}
                        checked={preferences.codeLigatures}
                        onChange={(codeLigatures) => updatePreferences({ codeLigatures })}
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <span className="text-body-sm font-medium text-[var(--text-primary)]">{tr("行高", "Line Height")}</span>
                      <div className="flex items-center gap-2">
                        <input
                          type="range"
                          min={1.2}
                          max={2.2}
                          step={0.05}
                          value={preferences.codeLineHeight}
                          onChange={(e) => updatePreferences({ codeLineHeight: Number(e.target.value) })}
                          className="w-24"
                          aria-label={tr("代码行高", "Code line height")}
                        />
                        <span className="w-9 text-right font-mono-code text-footnote tabular-nums text-[var(--text-secondary)]">
                          {preferences.codeLineHeight.toFixed(2)}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <span className="text-body-sm font-medium text-[var(--text-primary)]">{tr("字重", "Font Weight")}</span>
                      <SegmentedControl<`${CodeFontWeight}`>
                        ariaLabel={tr("代码字重", "Code font weight")}
                        value={`${preferences.codeFontWeight}` as `${CodeFontWeight}`}
                        onChange={(v) => updatePreferences({ codeFontWeight: Number(v) as CodeFontWeight })}
                        options={[
                          { id: "300", label: tr("细 300", "300") },
                          { id: "400", label: tr("常规", "400") },
                          { id: "500", label: tr("中 500", "500") },
                        ]}
                      />
                    </div>
                  </div>

                  {/* Live Preview Card */}
                  <div className="p-4 space-y-2" style={{ borderColor: "var(--border-subtle)" }}>
                    <div className="text-caption font-medium text-[var(--text-muted)]">{tr("实时预览", "Live Preview")}</div>
                    <div
                      className="rounded-[var(--radius-sm)] border p-3 space-y-2"
                      style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
                    >
                      <div className="text-body text-[var(--text-primary)]">
                        {tr("界面预览：构建原生级 AI 开发工作台 · RiffWave Desktop 2026", "UI Preview: Native AI Development Workbench · RiffWave Desktop 2026")}
                      </div>
                      <pre
                        className="m-0 rounded-[var(--radius-xs)] border p-2.5 overflow-x-auto selectable"
                        style={{
                          backgroundColor: "var(--code-bg)",
                          borderColor: "var(--code-border)",
                          color: "var(--code-text)",
                          fontFamily: "var(--font-mono)",
                          fontSize: "var(--code-font-size)",
                          lineHeight: "var(--code-line-height)",
                          fontWeight: "var(--code-font-weight)",
                          fontFeatureSettings: "var(--code-ligatures)",
                        }}
                      >
{`const isReady = (n: number): boolean => n !== 0 && n === 42;
// 字体连字测试：=>  !==  ===  >=  <=  ->  |>
export function greet(name: string) {
  return \`你好，\${name}！\`;
}`}
                      </pre>
                    </div>
                  </div>
                </div>

                <div
                  className="rounded-[var(--radius-md)] border p-4 flex items-center justify-between gap-4"
                  style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                >
                  <div>
                    <div className="text-body-sm font-medium text-[var(--text-primary)]">
                      {tr("显示底部状态栏", "Show Status Bar")}
                    </div>
                    <div className="text-caption text-[var(--text-muted)] mt-0.5">
                      {tr(
                        "在窗口底部展示分支、模型就绪数与键位提示，关闭可获得更沉浸的画布空间",
                        "Display branch, model status, and keymap hints at the bottom edge"
                      )}
                    </div>
                  </div>
                  <Switch
                    ariaLabel={tr("显示底部状态栏", "Show Status Bar")}
                    checked={preferences.showStatusBar}
                    onChange={(showStatusBar) => updatePreferences({ showStatusBar })}
                  />
                </div>
              </>
            )}

            {/* 2. GENERAL & EDITOR */}
            {activeTab === "editor" && (
              <div className="space-y-3">
                {/* Window & OS Right-Click "Open With" Integration */}
                <div
                  className="rounded-[var(--radius-md)] border divide-y"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div className="p-4 flex items-center justify-between gap-4 flex-wrap">
                    <div>
                      <div className="text-body-sm font-medium text-[var(--text-primary)]">
                        {tr("打开新项目时的窗口行为", "Open Project Window Behavior")}
                      </div>
                      <div className="text-caption text-[var(--text-muted)] mt-0.5">
                        {tr(
                          "当前窗口已打开项目时，切换或打开其他项目目录的默认方式（与弹窗「不再询问」同步）",
                          "Default action when opening another project while one is already open"
                        )}
                      </div>
                    </div>
                    <SegmentedControl<OpenProjectBehavior>
                      ariaLabel={tr("打开新项目时的窗口行为", "Open Project Window Behavior")}
                      value={preferences.openProjectBehavior}
                      onChange={(openProjectBehavior) => updatePreferences({ openProjectBehavior })}
                      options={[
                        { id: "ask", label: tr("每次询问", "Ask") },
                        { id: "new_window", label: tr("新窗口", "New Window") },
                        { id: "current_window", label: tr("此窗口", "Same Window") },
                      ]}
                    />
                  </div>

                  <div className="p-4 space-y-2.5" style={{ borderColor: "var(--border-subtle)" }}>
                    <div className="flex items-start justify-between gap-4">
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-body-sm font-medium text-[var(--text-primary)]">
                            系统右键「打开方式」支持
                          </span>
                          {openWithStatus && openWithStatus.supported ? (
                            <span
                              className="rw-badge text-micro font-mono-code"
                              style={
                                openWithStatus.registered && openWithStatus.matchesCurrentExe
                                  ? { backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }
                                  : openWithStatus.registered
                                    ? { backgroundColor: "var(--status-warn-soft)", color: "var(--status-warn)" }
                                    : { backgroundColor: "var(--bg-inset)", color: "var(--text-muted)" }
                              }
                            >
                              {openWithStatus.registered && openWithStatus.matchesCurrentExe
                                ? `已注册 · 覆盖 ${openWithStatus.extensionCount} 种格式`
                                : openWithStatus.registered
                                  ? "路径已变更 · 需刷新"
                                  : "未注册"}
                            </span>
                          ) : (
                            <span
                              className="rw-badge text-micro"
                              style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-muted)" }}
                            >
                              {openWithStatus?.platform === "macos"
                                ? "macOS 打包时自动写入"
                                : openWithStatus?.platform === "web"
                                  ? "仅桌面端生效"
                                  : "Windows 免安装支持"}
                            </span>
                          )}
                        </div>
                        <div className="text-caption text-[var(--text-muted)] leading-relaxed">
                          仅将 RiffWave 注册到系统右键「打开方式」候选列表，绝不修改或抢占您的默认文件关联；无需安装器，原生支持代码、百兆大日志、PDF、Office、图片与压缩包。
                        </div>
                        {openWithStatus?.supported && openWithStatus.registeredExePath && (
                          <div
                            className="text-caption font-mono-code text-[var(--text-muted)] truncate selectable"
                            title={openWithStatus.registeredExePath}
                          >
                            已绑定：{openWithStatus.registeredExePath}
                          </div>
                        )}
                      </div>
                      <div className="flex items-center gap-2 shrink-0 pt-0.5">
                        {openWithStatus?.supported && preferences.shellOpenWithEnabled && (
                          <button
                            type="button"
                            disabled={openWithBusy}
                            onClick={() => void handleRefreshOpenWith()}
                            className="rw-btn py-1 px-2 text-caption"
                            title="按当前程序路径重新刷新 HKCU 注册表"
                          >
                            <RefreshCw className={`w-3 h-3 ${openWithBusy ? "animate-spin" : ""}`} />
                            <span>刷新注册</span>
                          </button>
                        )}
                        <Switch
                          ariaLabel="启用系统右键打开方式支持"
                          checked={preferences.shellOpenWithEnabled}
                          disabled={openWithBusy}
                          onChange={(checked) => void handleToggleOpenWith(checked)}
                        />
                      </div>
                    </div>
                  </div>
                </div>

                {/* Save Section (Auto Save) */}
                <div
                  className="rounded-[var(--radius-md)] border divide-y"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div className="p-4 space-y-2.5">
                    <div className="flex items-center justify-between gap-4">
                      <div>
                        <div className="text-body-sm font-medium text-[var(--text-primary)]">
                          自动保存 (Auto Save)
                        </div>
                        <div className="text-caption text-[var(--text-muted)] mt-0.5">
                          {autoSaveHint[preferences.autoSave]}
                        </div>
                      </div>
                      <select
                        value={preferences.autoSave}
                        onChange={(e) =>
                          updatePreferences({ autoSave: e.target.value as AutoSaveMode })
                        }
                        className="rw-input py-1 px-2 text-footnote w-[180px]"
                        aria-label="自动保存模式"
                      >
                        <option value="off">关闭</option>
                        <option value="afterDelay">延迟后自动保存</option>
                        <option value="onFocusChange">失去焦点时保存</option>
                        <option value="onWindowChange">切换窗口时保存</option>
                      </select>
                    </div>
                  </div>

                  {preferences.autoSave === "afterDelay" && (
                    <div
                      className="p-4 flex items-center justify-between gap-4"
                      style={{ borderColor: "var(--border-subtle)" }}
                    >
                      <div>
                        <div className="text-body-sm font-medium text-[var(--text-primary)]">
                          自动保存延迟
                        </div>
                        <div className="text-caption text-[var(--text-muted)] mt-0.5">
                          停止编辑后等待的毫秒数（200 ~ 10000 ms）
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <input
                          type="number"
                          min={200}
                          max={10000}
                          step={100}
                          value={preferences.autoSaveDelay}
                          onChange={(e) => {
                            const val = Number(e.target.value);
                            if (Number.isFinite(val)) {
                              updatePreferences({
                                autoSaveDelay: Math.min(10000, Math.max(200, Math.round(val))),
                              });
                            }
                          }}
                          className="rw-input w-24 text-right font-mono-code text-footnote tabular-nums py-1"
                          aria-label="自动保存延迟毫秒"
                        />
                        <span className="text-caption text-[var(--text-muted)] font-mono-code">ms</span>
                      </div>
                    </div>
                  )}

                  <div
                    className="p-4 flex items-center justify-between gap-4"
                    style={{ borderColor: "var(--border-subtle)" }}
                  >
                    <div>
                      <div className="text-body-sm font-medium text-[var(--text-primary)]">
                        保存时自动格式化
                      </div>
                      <div className="text-caption text-[var(--text-muted)] mt-0.5">
                        手动或自动写入磁盘前自动调用文档格式化器
                      </div>
                    </div>
                    <Switch
                      ariaLabel="保存时自动格式化"
                      checked={preferences.formatOnSave}
                      onChange={(formatOnSave) => updatePreferences({ formatOnSave })}
                    />
                  </div>
                </div>

                {/* Dedicated Formatter & Code Style Card  */}
                <div
                  className="rounded-[var(--radius-md)] border divide-y"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div className="p-4 flex items-center justify-between gap-4 flex-wrap">
                    <div>
                      <div className="text-body-sm font-medium text-[var(--text-primary)]">
                        格式化策略 (Formatter Mode)
                      </div>
                      <div className="text-caption text-[var(--text-muted)] mt-0.5">
                        默认优先调用外部 CLI（如 google-java-format / Prettier / rustfmt），未安装时自动使用内置引擎兜底
                      </div>
                    </div>
                    <SegmentedControl<FormatterMode>
                      ariaLabel="格式化策略"
                      value={preferences.formatterMode}
                      onChange={(formatterMode) => updatePreferences({ formatterMode })}
                      options={[
                        { id: "auto", label: "自动 + 兜底" },
                        { id: "builtin", label: "仅内置" },
                        { id: "external", label: "仅外部 CLI" },
                      ]}
                    />
                  </div>

                  <div
                    className="p-4 grid grid-cols-1 sm:grid-cols-2 gap-4"
                    style={{ borderColor: "var(--border-subtle)" }}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-body-sm font-medium text-[var(--text-primary)]">默认缩进</span>
                      <SegmentedControl<`${2 | 4 | 8}`>
                        ariaLabel="默认缩进宽度"
                        value={`${preferences.tabSize}` as `${2 | 4 | 8}`}
                        onChange={(v) => updatePreferences({ tabSize: Number(v) as 2 | 4 | 8 })}
                        options={[
                          { id: "2", label: "2 空格" },
                          { id: "4", label: "4 空格" },
                          { id: "8", label: "8 空格" },
                        ]}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-body-sm font-medium text-[var(--text-primary)]">使用空格代替 Tab</span>
                      <Switch
                        ariaLabel="使用空格代替 Tab"
                        checked={preferences.insertSpaces}
                        onChange={(insertSpaces) => updatePreferences({ insertSpaces })}
                      />
                    </div>
                  </div>

                  <div className="p-4 space-y-2.5" style={{ borderColor: "var(--border-subtle)" }}>
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="text-body-sm font-medium text-[var(--text-primary)]">
                          本地格式化器检测
                        </div>
                        <div className="text-caption text-[var(--text-muted)] mt-0.5">
                          绿点表示已在 PATH / node_modules / .venv 中检测到；未安装但带「内置」标签的语言仍可直接格式化
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={probingFormatters}
                        onClick={probeFormatters}
                        className="rw-btn py-1 px-2 text-caption shrink-0"
                      >
                        <RefreshCw className={`w-3 h-3 ${probingFormatters ? "animate-spin" : ""}`} />
                        <span>刷新检测</span>
                      </button>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {formatters.map((f) => (
                        <span
                          key={f.id}
                          className="rw-badge text-micro font-mono-code"
                          title={
                            f.installed
                              ? `已检测：${f.path ?? f.id}\n支持：${f.languages.join(", ")}`
                              : f.hasBuiltinFallback
                                ? `未安装外部 ${f.label}，自动使用内置格式化兜底\n支持：${f.languages.join(", ")}`
                                : `未安装 ${f.label}\n支持：${f.languages.join(", ")}`
                          }
                          style={
                            f.installed
                              ? { backgroundColor: "var(--status-ok-soft)", color: "var(--status-ok)" }
                              : { backgroundColor: "var(--bg-inset)", color: "var(--text-muted)" }
                          }
                        >
                          <span
                            className="w-1.5 h-1.5 rounded-full shrink-0"
                            style={{
                              backgroundColor: f.installed ? "var(--status-ok)" : "var(--border-strong)",
                            }}
                          />
                          <span>{f.label}</span>
                          {!f.installed && f.hasBuiltinFallback && (
                            <span className="opacity-80">·内置</span>
                          )}
                        </span>
                      ))}
                    </div>
                  </div>

                  <div className="p-4 space-y-2.5" style={{ borderColor: "var(--border-subtle)" }}>
                    <div>
                      <div className="text-body-sm font-medium text-[var(--text-primary)]">
                        按语言自定义格式化命令（stdin → stdout）
                      </div>
                      <div className="text-caption text-[var(--text-muted)] mt-0.5">
                        可选配置，支持 <code className="font-mono-code text-[var(--text-secondary)]">{"{file}"}</code> 占位符。留空则走上方自动/内置策略
                      </div>
                    </div>
                    <div className="grid grid-cols-1 gap-2">
                      {[
                        { key: "java", label: "Java", placeholder: "如：google-java-format --aosp -" },
                        { key: "js_ts", label: "TS / JS / Vue", placeholder: "如：prettier --stdin-filepath {file}" },
                        { key: "python", label: "Python", placeholder: "如：ruff format --stdin-filename {file} -" },
                        { key: "c_cpp", label: "C / C++ / C#", placeholder: "如：clang-format --assume-filename={file}" },
                        { key: "rust", label: "Rust", placeholder: "如：rustfmt --edition 2021" },
                        { key: "go", label: "Go", placeholder: "如：gofmt" },
                      ].map((row) => {
                        const val = preferences.customFormatters[row.key] ?? "";
                        return (
                          <div key={row.key} className="flex items-center gap-2">
                            <span className="w-28 shrink-0 text-caption font-medium text-[var(--text-secondary)]">
                              {row.label}
                            </span>
                            <input
                              type="text"
                              value={val}
                              onChange={(e) =>
                                updatePreferences({
                                  customFormatters: {
                                    ...preferences.customFormatters,
                                    [row.key]: e.target.value,
                                  },
                                })
                              }
                              placeholder={row.placeholder}
                              className="rw-input flex-1 py-1 px-2 text-caption font-mono-code"
                            />
                            {val && (
                              <button
                                type="button"
                                onClick={() => {
                                  const next = { ...preferences.customFormatters };
                                  delete next[row.key];
                                  updatePreferences({ customFormatters: next });
                                }}
                                className="rw-btn rw-btn-ghost p-1 shrink-0"
                                title="清除自定义命令"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>

                <div
                  className="rounded-[var(--radius-md)] border divide-y"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div className="p-4 flex items-center justify-between gap-4">
                    <div>
                      <div className="text-body-sm font-medium text-[var(--text-primary)]">
                        代码与 Diff 字号
                      </div>
                      <div className="text-caption text-[var(--text-muted)] mt-0.5">
                        调整代码编辑器与差异对比视图的等宽字体大小（10px ~ 24px）
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() =>
                          updatePreferences({
                            codeFontSize: Math.max(10, preferences.codeFontSize - 1),
                          })
                        }
                        className="rw-btn p-1"
                        aria-label="减小字号"
                      >
                        <Minus className="w-3.5 h-3.5" />
                      </button>
                      <span className="w-12 text-center font-mono-code text-footnote font-semibold tabular-nums">
                        {preferences.codeFontSize}px
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          updatePreferences({
                            codeFontSize: Math.min(24, preferences.codeFontSize + 1),
                          })
                        }
                        className="rw-btn p-1"
                        aria-label="增大字号"
                      >
                        <Plus className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  <div
                    className="p-4 flex items-center justify-between gap-4"
                    style={{ borderColor: "var(--border-subtle)" }}
                  >
                    <div>
                      <div className="text-body-sm font-medium text-[var(--text-primary)]">
                        {tr("Diff 默认展示模式", "Default Diff Layout")}
                      </div>
                      <div className="text-caption text-[var(--text-muted)] mt-0.5">
                        {tr(
                          "打开变更文件或历史提交对比时默认采用左右并排或单栏视图",
                          "Choose side-by-side or unified inline view when opening diffs"
                        )}
                      </div>
                    </div>
                    <SegmentedControl<"split" | "unified">
                      ariaLabel={tr("Diff 默认展示模式", "Default Diff Layout")}
                      value={preferences.defaultDiffMode}
                      onChange={(defaultDiffMode) => updatePreferences({ defaultDiffMode })}
                      options={[
                        { id: "split", label: tr("左右并排", "Side by Side") },
                        { id: "unified", label: tr("单栏", "Unified") },
                      ]}
                    />
                  </div>

                  <div
                    className="p-4 flex items-center justify-between gap-4"
                    style={{ borderColor: "var(--border-subtle)" }}
                  >
                    <div>
                      <div className="text-body-sm font-medium text-[var(--text-primary)]">
                        Diff 默认上下文范围
                      </div>
                      <div className="text-caption text-[var(--text-muted)] mt-0.5">
                        推荐「折叠未改动」，可第一时间聚焦实际改动位置
                      </div>
                    </div>
                    <select
                      value={preferences.defaultDiffContext}
                      onChange={(e) =>
                        updatePreferences({ defaultDiffContext: Number(e.target.value) })
                      }
                      className="rw-input py-1 px-2 text-footnote"
                    >
                      <option value={3}>折叠未改动 (3行)</option>
                      <option value={10}>10 行上下文</option>
                      <option value={5000}>全文件对比</option>
                    </select>
                  </div>

                  <div
                    className="p-4 flex items-center justify-between gap-4"
                    style={{ borderColor: "var(--border-subtle)" }}
                  >
                    <div>
                      <div className="text-body-sm font-medium text-[var(--text-primary)]">
                        Diff 默认自动换行
                      </div>
                      <div className="text-caption text-[var(--text-muted)] mt-0.5">
                        开启后左右分栏里的长代码行会自动折行显示，避免横向遮挡
                      </div>
                    </div>
                    <Switch
                      ariaLabel="Diff 默认自动换行"
                      checked={preferences.defaultDiffWrap}
                      onChange={(defaultDiffWrap) => updatePreferences({ defaultDiffWrap })}
                    />
                  </div>
                </div>

                {isPrefsModified && (
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={resetPreferences}
                      className="rw-btn text-footnote"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>恢复编辑器默认设置</span>
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* 3. KEYMAP SETTINGS */}
            {activeTab === "keymap" && (
              <div className="space-y-4">
                <div className="space-y-2">
                  <div className="text-body-sm font-semibold text-[var(--text-primary)]">
                    快捷切换键位方案
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                    {KEYMAP_PRESETS.map((preset) => {
                      const active = presetId === preset.id;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          onClick={() => setPresetId(preset.id)}
                          className="p-3 rounded-[var(--radius-md)] border text-left transition-colors cursor-pointer space-y-1"
                          style={{
                            backgroundColor: active ? "var(--bg-selected)" : "var(--bg-elevated)",
                            borderColor: active ? "var(--accent-primary)" : "var(--border-subtle)",
                          }}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-body-sm font-semibold text-[var(--text-primary)]">
                              {preset.name}
                            </span>
                            {active && <Check className="w-3.5 h-3.5 text-[var(--accent-primary)]" />}
                          </div>
                          <div className="text-caption text-[var(--text-muted)] leading-snug">
                            {preset.description}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div
                  className="rounded-[var(--radius-md)] border p-4 flex items-center justify-between gap-4"
                  style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                >
                  <div>
                    <div className="text-body-sm font-medium text-[var(--text-primary)]">
                      自定义按键绑定与导入导出
                    </div>
                    <div className="text-caption text-[var(--text-muted)] mt-0.5">
                      当前自定义 {overrideCount} 项 · 冲突 {conflicts.length} 处 · 支持导入 IDEA XML / VS Code keybindings.json
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      closeSettings();
                      openKeymapModal();
                    }}
                    className="rw-btn rw-btn-primary text-footnote shrink-0"
                  >
                    <Keyboard className="w-3.5 h-3.5" />
                    <span>打开完整快捷键表</span>
                  </button>
                </div>
              </div>
            )}

            {/* 4. AI MODELS & GATEWAY */}
            {activeTab === "models" && (
              <div className="space-y-4">
                <div className="grid grid-cols-3 gap-3">
                  <div
                    className="rounded-[var(--radius-md)] border p-3.5 space-y-1"
                    style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                  >
                    <div className="text-caption text-[var(--text-muted)]">本地模型网关</div>
                    <div className="text-title font-mono-code font-semibold text-[var(--text-primary)]">
                      {gatewayStatus?.running ? `:${gatewayStatus.port}` : "未启动"}
                    </div>
                    <div className="text-caption text-[var(--status-ok)]">
                      {gatewayStatus?.running ? "运行中 · OpenAI 兼容" : "点击下方配置启动"}
                    </div>
                  </div>
                  <div
                    className="rounded-[var(--radius-md)] border p-3.5 space-y-1"
                    style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                  >
                    <div className="text-caption text-[var(--text-muted)]">就绪模型供应商</div>
                    <div className="text-title font-mono-code font-semibold text-[var(--text-primary)]">
                      {readyProviders} / {providers.length}
                    </div>
                    <div className="text-caption text-[var(--text-muted)]">DeepSeek / OpenAI / Claude 等</div>
                  </div>
                  <div
                    className="rounded-[var(--radius-md)] border p-3.5 space-y-1"
                    style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                  >
                    <div className="text-caption text-[var(--text-muted)]">本地编码 Agent CLI</div>
                    <div className="text-title font-mono-code font-semibold text-[var(--text-primary)]">
                      {installedClis} 个已就绪
                    </div>
                    <div className="text-caption text-[var(--text-muted)]">Claude Code / Codex / Gemini 等</div>
                  </div>
                </div>

                <div
                  className="rounded-[var(--radius-md)] border p-4 space-y-3"
                  style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                >
                  <div className="text-body-sm font-medium text-[var(--text-primary)]">
                    进入完整模型与路由中心
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {(
                      [
                        { tab: "providers", label: "配置模型 API Key" },
                        { tab: "gateway", label: "本地网关设置" },
                        { tab: "routing", label: "模型别名与故障转移" },
                        { tab: "clis", label: "外部 Agent CLI 管理" },
                      ] as const
                    ).map((btn) => (
                      <button
                        key={btn.tab}
                        type="button"
                        onClick={() => {
                          closeSettings();
                          openModelHub(btn.tab);
                        }}
                        className="rw-btn text-footnote"
                      >
                        <ExternalLink className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                        <span>{btn.label}</span>
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* 5. PLUGINS, MCP & SKILLS */}
            {activeTab === "extensions" && (
              <div className="space-y-4">
                <div className="grid grid-cols-3 gap-3">
                  <div
                    className="rounded-[var(--radius-md)] border p-3.5 space-y-1"
                    style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                  >
                    <div className="text-caption text-[var(--text-muted)]">MCP 服务器</div>
                    <div className="text-title font-mono-code font-semibold">{mcpServers.length}</div>
                  </div>
                  <div
                    className="rounded-[var(--radius-md)] border p-3.5 space-y-1"
                    style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                  >
                    <div className="text-caption text-[var(--text-muted)]">已加载 Skills</div>
                    <div className="text-title font-mono-code font-semibold">{skills.length}</div>
                  </div>
                  <div
                    className="rounded-[var(--radius-md)] border p-3.5 space-y-1"
                    style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                  >
                    <div className="text-caption text-[var(--text-muted)]">自定义工具插件</div>
                    <div className="text-title font-mono-code font-semibold">{plugins.length}</div>
                  </div>
                </div>

                <div
                  className="rounded-[var(--radius-md)] border p-4 flex items-center justify-between gap-4"
                  style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                >
                  <div>
                    <div className="text-body-sm font-medium text-[var(--text-primary)]">
                      插件、MCP 连接器与 Skills 管理
                    </div>
                    <div className="text-caption text-[var(--text-muted)] mt-0.5">
                      添加外部 MCP 工具、编写项目技能提示词或配置自定义执行插件
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      closeSettings();
                      openPluginsHub("mcp");
                    }}
                    className="rw-btn rw-btn-primary text-footnote shrink-0"
                  >
                    <Blocks className="w-3.5 h-3.5" />
                    <span>打开扩展中心</span>
                  </button>
                </div>
              </div>
            )}

            {/* 6. GIT & REPO CONFIG */}
            {activeTab === "git" && (
              !hasWorkspace || !gitStatus ? (
                <div
                  className="rounded-[var(--radius-md)] border p-6 text-center space-y-1.5"
                  style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                >
                  <GitBranch className="w-6 h-6 mx-auto text-[var(--text-muted)]" />
                  <div className="text-body-sm font-medium text-[var(--text-secondary)]">
                    当前未打开本地 Git 仓库
                  </div>
                  <div className="text-caption text-[var(--text-muted)]">
                    打开一个 Git 项目后，可在此直接配置提交作者、Pull 策略、换行符和远端仓库。
                  </div>
                </div>
              ) : loadingGitCfg ? (
                <div className="py-10 text-center text-footnote text-[var(--text-muted)]">
                  正在读取当前仓库 Git 配置...
                </div>
              ) : (
                <div className="space-y-4">
                  <div
                    className="rounded-[var(--radius-md)] border p-4 space-y-3"
                    style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                  >
                    <div className="text-body-sm font-semibold text-[var(--text-primary)]">
                      当前仓库配置（{gitStatus.branch}）
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <label className="space-y-1">
                        <span className="text-caption text-[var(--text-muted)]">提交用户名 (user.name)</span>
                        <input
                          type="text"
                          defaultValue={repoConfig?.userName ?? ""}
                          onBlur={(e) => {
                            const val = e.target.value.trim();
                            if (val !== (repoConfig?.userName ?? "")) {
                              void handleSaveGitConfig("user.name", val);
                            }
                          }}
                          disabled={savingGitKey === "user.name"}
                          placeholder="输入 Git 用户名..."
                          className="rw-input w-full py-1.5 px-2.5 text-footnote"
                        />
                      </label>

                      <label className="space-y-1">
                        <span className="text-caption text-[var(--text-muted)]">提交邮箱 (user.email)</span>
                        <input
                          type="text"
                          defaultValue={repoConfig?.userEmail ?? ""}
                          onBlur={(e) => {
                            const val = e.target.value.trim();
                            if (val !== (repoConfig?.userEmail ?? "")) {
                              void handleSaveGitConfig("user.email", val);
                            }
                          }}
                          disabled={savingGitKey === "user.email"}
                          placeholder="name@example.com"
                          className="rw-input w-full py-1.5 px-2.5 text-footnote font-mono-code"
                        />
                      </label>

                      <label className="space-y-1">
                        <span className="text-caption text-[var(--text-muted)]">拉取策略 (pull.rebase)</span>
                        <select
                          value={repoConfig?.pullRebase ?? ""}
                          onChange={(e) => void handleSaveGitConfig("pull.rebase", e.target.value)}
                          disabled={savingGitKey === "pull.rebase"}
                          className="rw-input w-full py-1.5 px-2.5 text-footnote"
                        >
                          <option value="">跟随全局默认</option>
                          <option value="false">Merge 合并 (false)</option>
                          <option value="true">Rebase 变基 (true)</option>
                        </select>
                      </label>

                      <label className="space-y-1">
                        <span className="text-caption text-[var(--text-muted)]">换行符处理 (core.autocrlf)</span>
                        <select
                          value={repoConfig?.coreAutocrlf ?? ""}
                          onChange={(e) => void handleSaveGitConfig("core.autocrlf", e.target.value)}
                          disabled={savingGitKey === "core.autocrlf"}
                          className="rw-input w-full py-1.5 px-2.5 text-footnote"
                        >
                          <option value="">跟随全局默认</option>
                          <option value="true">Windows 自动转换 (true)</option>
                          <option value="input">提交时转 LF (input)</option>
                          <option value="false">保持原样 (false)</option>
                        </select>
                      </label>
                    </div>
                  </div>

                  {/* Background Shadow Checkpoints Storage Management */}
                  <div
                    className="rounded-[var(--radius-md)] border p-4 flex items-center justify-between gap-4 flex-wrap"
                    style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-body-sm font-semibold text-[var(--text-primary)]">
                        <ShieldCheck className="w-3.5 h-3.5 text-[var(--status-ok)] shrink-0" />
                        <span>后台安全快照 ({checkpoints.length})</span>
                      </div>
                      <div className="text-caption text-[var(--text-muted)] mt-0.5 leading-relaxed">
                        AI 批量改代码或 Rebase 前静默留存的防翻车快照（复用 Git 对象去重）。可随时查看、单条删除或一键清空。
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          closeSettings();
                          setCheckpointDrawerOpen(true);
                        }}
                        className="rw-btn text-footnote"
                      >
                        管理快照
                      </button>
                      {checkpoints.length > 0 && (
                        confirmClearSnaps ? (
                          <>
                            <button
                              type="button"
                              disabled={clearingSnaps}
                              onClick={async () => {
                                setClearingSnaps(true);
                                setConfirmClearSnaps(false);
                                try {
                                  const n = await riffwaveApi.gitClearCheckpoints(workspacePath);
                                  await refreshCheckpoints();
                                  notify("warn", `已清空全部 ${n} 个后台安全快照`);
                                } catch (err) {
                                  notify(
                                    "error",
                                    "清空安全快照失败",
                                    err instanceof Error ? err.message : String(err)
                                  );
                                } finally {
                                  setClearingSnaps(false);
                                }
                              }}
                              className="rw-btn rw-btn-danger text-footnote"
                            >
                              {clearingSnaps ? "清空中..." : "确认清空"}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmClearSnaps(false)}
                              className="rw-btn rw-btn-ghost text-footnote"
                            >
                              取消
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmClearSnaps(true)}
                            className="rw-btn text-footnote hover:text-[var(--status-err)]"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>清空全部</span>
                          </button>
                        )
                      )}
                    </div>
                  </div>

                  {(gitStatus.remotes?.length ?? 0) > 0 && (
                    <div
                      className="rounded-[var(--radius-md)] border p-4 space-y-2"
                      style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                    >
                      <div className="text-body-sm font-semibold text-[var(--text-primary)]">
                        已关联远程仓库 ({gitStatus.remotes?.length ?? 0})
                      </div>
                      <div className="space-y-1.5">
                        {(gitStatus.remotes ?? []).map((r) => (
                          <div
                            key={r.name}
                            className="px-2.5 py-2 rounded-[var(--radius-sm)] border text-footnote font-mono-code space-y-0.5"
                            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
                          >
                            <div className="font-semibold text-[var(--accent-primary)]">{r.name}</div>
                            <div className="text-[var(--text-secondary)] truncate selectable">
                              {r.fetchUrl}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )
            )}

            {/* 7. ABOUT & UPDATES */}
            {activeTab === "about" && (() => {
              const snap = updateSnapshot;
              const currentVersion = snap?.currentVersion ?? "0.2.0";
              const phase = snap?.phase ?? "idle";
              const rel = snap?.availableRelease ?? null;
              const prog = snap?.progress ?? null;
              const isSkipped = Boolean(rel && rel.version === snap?.settings.skippedVersion);
              const installKindLabel: Record<string, string> = {
                nsis: tr("NSIS 用户安装版（支持应用内升级）", "NSIS User Install (In-App Updates)"),
                msi: tr("MSI 系统安装版（支持应用内升级）", "MSI System Install (In-App Updates)"),
                portable: tr("便携版（下载新安装包升级）", "Portable Build (Download Installer)"),
                dev: tr("本地开发构建", "Local Dev Build"),
                macos_app: tr("macOS 应用", "macOS App"),
                linux: tr("Linux 应用", "Linux App"),
              };
              const formatBytes = (bytes: number) => {
                if (!bytes || bytes <= 0) return "0 MB";
                return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
              };
              const formatSpeed = (bps: number) => {
                if (!bps || bps <= 0) return "";
                if (bps >= 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
                return `${Math.round(bps / 1024)} KB/s`;
              };
              const releaseNotesText =
                lang === "zh-CN"
                  ? rel?.notesZh || rel?.notes || ""
                  : rel?.notes || rel?.notesZh || "";
              const lastCheckedText = snap?.settings.lastCheckedAt
                ? new Date(snap.settings.lastCheckedAt).toLocaleString(lang === "en" ? "en-US" : "zh-CN")
                : tr("尚未检查", "Never");

              return (
                <div className="space-y-4">
                  {/* Brand Hero Card */}
                  <div
                    className="rounded-[var(--radius-md)] border p-6 text-center space-y-3"
                    style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                  >
                    <img
                      src={getAppIconPreset(preferences.appIcon).png}
                      alt="RiffWave"
                      onClick={() => replayStartupSplash({ cinematic: true })}
                      className="w-16 h-16 mx-auto cursor-pointer"
                      style={{ filter: "drop-shadow(0 4px 12px rgba(0,0,0,0.12))" }}
                      title={tr("点击重播启动动画", "Click to replay startup animation")}
                    />
                    <div className="space-y-1.5">
                      <div className="font-display text-title font-semibold text-[var(--text-primary)]">
                        RiffWave Desktop
                      </div>
                      <div className="flex flex-wrap items-center justify-center gap-2 text-caption font-mono-code">
                        <span
                          className="px-2 py-0.5 rounded-[var(--radius-xs)] border tabular-nums"
                          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)", color: "var(--text-primary)" }}
                        >
                          v{currentVersion}
                        </span>
                        <span
                          className="px-2 py-0.5 rounded-[var(--radius-xs)] border"
                          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)", color: "var(--text-secondary)" }}
                        >
                          {isTauri
                            ? installKindLabel[snap?.installKind ?? "dev"] ?? "Rust + Tauri v2"
                            : "Web Preview"}
                        </span>
                        <span
                          className="px-2 py-0.5 rounded-[var(--radius-xs)]"
                          style={{ backgroundColor: "var(--accent-primary-soft)", color: "var(--accent-primary)" }}
                        >
                          GPL-3.0-or-later
                        </span>
                      </div>
                    </div>
                    <div className="text-footnote text-[var(--text-secondary)] max-w-[500px] mx-auto leading-relaxed">
                      {tr(
                        "集 AI 编程代理、自研 RiffDiffView 与代码编辑、Rust 原生 Git、多引擎数据库、本地接口调试与 SSH/SFTP 运维于一体的开源全栈桌面工作台。",
                        "Open-source native Rust + Tauri v2 workbench uniting AI coding agents, custom RiffDiffView code editing, Pro Git, multi-engine DB Studio, API Lab, and SSH/SFTP Ops."
                      )}
                    </div>
                    <div className="pt-1 flex flex-wrap justify-center gap-2">
                      {[
                        { label: tr("官网 riffwave.top", "Website"), url: "https://riffwave.top" },
                        { label: tr("技术博客", "Blog"), url: "https://blog.riffwave.top" },
                        { label: tr("GitHub 开源仓库", "GitHub"), url: "https://github.com/imyasonly/riffwave" },
                        { label: tr("Releases 下载页", "Releases"), url: "https://github.com/imyasonly/riffwave/releases" },
                      ].map((link) => (
                        <button
                          key={link.url}
                          type="button"
                          onClick={() => void riffwaveApi.updaterOpenExternal(link.url)}
                          className="rw-btn py-1 px-2.5 text-caption"
                        >
                          <ExternalLink className="w-3 h-3 text-[var(--accent-primary)]" />
                          <span>{link.label}</span>
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Software Update Card */}
                  <div
                    className="rounded-[var(--radius-md)] border divide-y"
                    style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
                  >
                    <div className="p-4 space-y-3">
                      <div className="flex items-start justify-between gap-3 flex-wrap">
                        <div className="flex items-start gap-2.5 min-w-0">
                          {phase === "checking" || phase === "verifying" || phase === "installing" ? (
                            <Loader2 className="w-4 h-4 mt-0.5 shrink-0 animate-spin text-[var(--accent-primary)]" />
                          ) : phase === "up_to_date" || phase === "ready" ? (
                            <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0 text-[var(--status-ok)]" />
                          ) : phase === "available" ? (
                            <ArrowUpCircle className="w-4 h-4 mt-0.5 shrink-0 text-[var(--accent-primary)]" />
                          ) : phase === "downloading" ? (
                            <ArrowDownToLine className="w-4 h-4 mt-0.5 shrink-0 text-[var(--accent-primary)]" />
                          ) : phase === "error" ? (
                            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0 text-[var(--status-err)]" />
                          ) : (
                            <RefreshCw className="w-4 h-4 mt-0.5 shrink-0 text-[var(--text-muted)]" />
                          )}

                          <div className="min-w-0 space-y-0.5">
                            <div className="text-body-sm font-semibold text-[var(--text-primary)]">
                              {phase === "checking"
                                ? tr("正在检查更新...", "Checking for updates...")
                                : phase === "up_to_date"
                                  ? tr("当前已是最新版本", "RiffWave is up to date")
                                  : phase === "available" && rel
                                    ? tr(`发现新版本 v${rel.version}`, `New version v${rel.version} available`)
                                    : phase === "downloading" && rel
                                      ? tr(`正在下载 v${rel.version}...`, `Downloading v${rel.version}...`)
                                      : phase === "verifying"
                                        ? tr("正在校验 SHA-256 签名...", "Verifying SHA-256 checksum...")
                                        : phase === "ready" && rel
                                          ? tr(`v${rel.version} 已下载并校验完成`, `v${rel.version} is verified and ready`)
                                          : phase === "installing"
                                            ? tr("正在启动升级并重启...", "Starting installer and restarting...")
                                            : phase === "error"
                                              ? tr("更新检查或下载失败", "Update failed")
                                              : tr("软件更新", "Software Updates")}
                            </div>
                            <div className="text-caption text-[var(--text-muted)] leading-relaxed">
                              {phase === "error" && snap?.error
                                ? snap.error
                                : phase === "ready"
                                  ? tr(
                                      "安装前将自动关闭当前 SSH、数据库与终端会话，请先保存未提交的代码编辑。",
                                      "Active SSH, DB, and terminal sessions will close before installing. Please save open edits first."
                                    )
                                  : phase === "available" && rel?.pubDate
                                    ? tr(
                                        `发布于 ${new Date(rel.pubDate).toLocaleDateString("zh-CN")}${rel.asset?.size ? ` · ${formatBytes(rel.asset.size)}` : ""}`,
                                        `Published ${new Date(rel.pubDate).toLocaleDateString("en-US")}${rel.asset?.size ? ` · ${formatBytes(rel.asset.size)}` : ""}`
                                      )
                                    : tr(
                                        "优先使用 riffwave.top 官方高速清单，自动回退至 GitHub Releases，全程 SHA-256 校验。",
                                        "Uses riffwave.top CDN manifest with GitHub Releases fallback and SHA-256 verification."
                                      )}
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0 flex-wrap">
                          {(phase === "idle" || phase === "up_to_date" || phase === "error") && (
                            <button
                              type="button"
                              onClick={() => {
                                setConfirmInstallUpdate(false);
                                void checkForUpdates(true);
                              }}
                              className="rw-btn rw-btn-primary text-footnote"
                            >
                              <RefreshCw className="w-3.5 h-3.5" />
                              <span>{tr("检查更新", "Check for Updates")}</span>
                            </button>
                          )}

                          {phase === "available" && rel && (
                            <>
                              {rel.asset && isTauri ? (
                                <button
                                  type="button"
                                  onClick={() => void downloadUpdate()}
                                  className="rw-btn rw-btn-primary text-footnote tabular-nums"
                                >
                                  <ArrowDownToLine className="w-3.5 h-3.5" />
                                  <span>
                                    {tr(
                                      `下载更新 v${rel.version}${rel.asset.size ? ` (${formatBytes(rel.asset.size)})` : ""}`,
                                      `Download v${rel.version}${rel.asset.size ? ` (${formatBytes(rel.asset.size)})` : ""}`
                                    )}
                                  </span>
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => void riffwaveApi.updaterOpenExternal(rel.downloadPageUrl || rel.releaseUrl)}
                                  className="rw-btn rw-btn-primary text-footnote"
                                >
                                  <ExternalLink className="w-3.5 h-3.5" />
                                  <span>{tr("前往下载", "Download")}</span>
                                </button>
                              )}
                              {!isSkipped && (
                                <button
                                  type="button"
                                  onClick={() => void skipUpdateVersion(rel.version)}
                                  className="rw-btn text-footnote"
                                >
                                  {tr("跳过此版本", "Skip Version")}
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => void riffwaveApi.updaterOpenExternal(rel.releaseUrl)}
                                className="rw-btn rw-btn-ghost text-footnote"
                              >
                                <ExternalLink className="w-3.5 h-3.5" />
                                <span>{tr("发布页", "Release Notes")}</span>
                              </button>
                            </>
                          )}

                          {phase === "downloading" && (
                            <button
                              type="button"
                              onClick={() => void cancelUpdateDownload()}
                              className="rw-btn text-footnote"
                            >
                              <X className="w-3.5 h-3.5" />
                              <span>{tr("取消下载", "Cancel")}</span>
                            </button>
                          )}

                          {phase === "ready" && (
                            confirmInstallUpdate ? (
                              <>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setConfirmInstallUpdate(false);
                                    void installAndRestartUpdate();
                                  }}
                                  className="rw-btn rw-btn-primary text-footnote"
                                >
                                  <Check className="w-3.5 h-3.5" />
                                  <span>{tr("确认关闭并安装", "Confirm & Restart")}</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmInstallUpdate(false)}
                                  className="rw-btn rw-btn-ghost text-footnote"
                                >
                                  {tr("取消", "Cancel")}
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmInstallUpdate(true)}
                                className="rw-btn rw-btn-primary text-footnote"
                              >
                                <RefreshCw className="w-3.5 h-3.5" />
                                <span>{tr("立即安装并重启", "Install & Restart")}</span>
                              </button>
                            )
                          )}
                        </div>
                      </div>

                      {/* Download Progress Bar */}
                      {(phase === "downloading" || phase === "verifying") && prog && (
                        <div className="space-y-1.5 pt-1">
                          <div
                            className="h-2 rounded-full overflow-hidden"
                            style={{ backgroundColor: "var(--bg-inset)" }}
                          >
                            <div
                              className="h-full rounded-full transition-all duration-150"
                              style={{
                                width: `${Math.min(100, Math.max(0, prog.percent))}%`,
                                backgroundColor: "var(--accent-primary)",
                              }}
                            />
                          </div>
                          <div className="flex items-center justify-between text-caption font-mono-code text-[var(--text-muted)] tabular-nums">
                            <span>
                              {formatBytes(prog.downloadedBytes)} / {formatBytes(prog.totalBytes)}
                            </span>
                            <span>
                              {prog.speedBps > 0 ? `${formatSpeed(prog.speedBps)} · ` : ""}
                              {prog.percent}%
                            </span>
                          </div>
                        </div>
                      )}

                      {/* Release Notes Panel */}
                      {rel && releaseNotesText.trim().length > 0 && (
                        <div
                          className="rounded-[var(--radius-sm)] border p-3 max-h-[160px] overflow-y-auto rw-scroll text-footnote text-[var(--text-secondary)] whitespace-pre-wrap leading-relaxed selectable"
                          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
                        >
                          {releaseNotesText}
                        </div>
                      )}
                    </div>

                    {/* Update Preferences Sub-section */}
                    <div
                      className="p-4 flex items-center justify-between gap-4 flex-wrap"
                      style={{ borderColor: "var(--border-subtle)" }}
                    >
                      <div>
                        <div className="text-body-sm font-medium text-[var(--text-primary)]">
                          {tr("启动时自动检查更新", "Check for updates automatically")}
                        </div>
                        <div className="text-caption text-[var(--text-muted)] mt-0.5">
                          {tr(
                            "默认每 12 小时静默检查一次，仅发现新版本时轻提示",
                            "Silently checks every 12 hours and shows a non-intrusive notice"
                          )}
                        </div>
                      </div>
                      <Switch
                        ariaLabel={tr("启动时自动检查更新", "Check for updates automatically")}
                        checked={snap?.settings.autoCheck ?? true}
                        onChange={(autoCheck) => void updateUpdaterSettings({ autoCheck })}
                      />
                    </div>

                    <div
                      className="p-4 flex items-center justify-between gap-4 flex-wrap"
                      style={{ borderColor: "var(--border-subtle)" }}
                    >
                      <div>
                        <div className="text-body-sm font-medium text-[var(--text-primary)]">
                          {tr("更新通道", "Update Channel")}
                        </div>
                        <div className="text-caption text-[var(--text-muted)] mt-0.5">
                          {tr(
                            "稳定版推荐日常使用；测试版可抢先体验预发布功能",
                            "Stable for daily use; Beta for early prerelease builds"
                          )}
                        </div>
                      </div>
                      <SegmentedControl<"stable" | "beta">
                        ariaLabel={tr("更新通道", "Update Channel")}
                        value={snap?.settings.channel ?? "stable"}
                        onChange={(channel) => void updateUpdaterSettings({ channel })}
                        options={[
                          { id: "stable", label: tr("稳定版", "Stable") },
                          { id: "beta", label: tr("测试版", "Beta") },
                        ]}
                      />
                    </div>

                    <div
                      className="px-4 py-2.5 flex items-center justify-between gap-3 flex-wrap text-caption text-[var(--text-muted)]"
                      style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-panel)" }}
                    >
                      <span className="font-mono-code tabular-nums">
                        {tr("上次检查：", "Last checked: ")}
                        {lastCheckedText}
                      </span>
                      <div className="flex items-center gap-3 flex-wrap">
                        {snap?.settings.skippedVersion && (
                          <button
                            type="button"
                            onClick={() => void skipUpdateVersion(null)}
                            className="text-[var(--accent-primary)] hover:underline cursor-pointer"
                          >
                            {tr(
                              `已跳过 v${snap.settings.skippedVersion}（恢复提醒）`,
                              `Skipped v${snap.settings.skippedVersion} (Restore)`
                            )}
                          </button>
                        )}
                        <span>{tr("更新源：riffwave.top / GitHub", "Source: riffwave.top / GitHub")}</span>
                      </div>
                    </div>
                  </div>

                  {/* Quick Shortcuts Footer */}
                  <div className="flex flex-wrap justify-center gap-2 text-caption font-mono-code text-[var(--text-muted)]">
                    <span className="px-2 py-1 rounded border" style={{ borderColor: "var(--border-subtle)" }}>
                      Ctrl+, {tr("打开设置", "Settings")}
                    </span>
                    <span className="px-2 py-1 rounded border" style={{ borderColor: "var(--border-subtle)" }}>
                      Ctrl+Shift+A {tr("命令面板", "Command Palette")}
                    </span>
                    <span className="px-2 py-1 rounded border" style={{ borderColor: "var(--border-subtle)" }}>
                      Alt+↑/↓ {tr("跳转 Diff 差异", "Jump Diff Hunk")}
                    </span>
                  </div>
                </div>
              );
            })()}
          </div>
        </section>
      </div>
    </dialog>
  );
}
