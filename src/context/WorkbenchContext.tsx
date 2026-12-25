import type { CodeLocation } from "@/lib/code-location";
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { useKeymap } from "@/context/KeymapContext";
import { useToasts, type ToastAction, type ToastNotice } from "@/context/ToastContext";
import {
  applyAppIcon,
  DEFAULT_APP_ICON,
  isValidAppIconId,
  type AppIconId,
} from "@/lib/app-icons";
import {
  DEFAULT_LANGUAGE,
  isValidAppLanguage,
  type AppLanguage,
} from "@/lib/i18n";
import {
  applyAppearancePreferences,
  type AutoSaveMode,
  type CodeFontWeight,
  type UiDensity,
} from "@/lib/fonts";
import {
  getPathBasename,
  normalizePathForCompare,
  normalizePathSlashes,
  toWorkspaceRelativePath,
} from "@/lib/file-path";
import { isTauriRuntime, riffwaveApi } from "@/lib/riffwave-api";
import { runViewTransition } from "@/lib/transitions";
import {
  THEME_PRESETS,
  type AcpAgentOptionsDto,
  type AcpAgentStatusDto,
  type BottomPanelTab,
  type CustomToolPluginDto,
  type DetectedCliDto,
  type DiagnosticContext,
  type FormatDocumentOptions,
  type FormatterMode,
  type GatewayStatusDto,
  type GitCommandLogEntry,
  type GitRepoStatus,
  type IncomingOpenTarget,
  type LaunchScriptItem,
  type McpServerStatusDto,
  type OpenProjectBehavior,
  type ProviderConfigDto,
  type RecentWorkspace,
  type RunningScriptState,
  type ShadowCheckpointDto,
  type SkillSummaryDto,
  type ThemeMode,
  type ThemePresetId,
  type WorkspaceId,
} from "@/types/riffwave";

export type ModelHubTab = "providers" | "routing" | "gateway" | "clis" | "usage";
export type PluginsHubTab = "mcp" | "skills" | "plugins";
export type SettingsTabId =
  | "appearance"
  | "editor"
  | "keymap"
  | "models"
  | "extensions"
  | "git"
  | "about";

export interface ActiveEditorStatus {
  path: string;
  language: string;
  content: string;
  line: number;
  col: number;
  totalLines: number;
  eol: "LF" | "CRLF";
  onOpenFile: (path: string, line?: number) => void;
  onJumpLine: (line: number) => void;
  siblingFiles?: string[];
}

export interface WorkbenchPreferences {
  language: AppLanguage;
  startupSplashEnabled: boolean;
  appIcon: AppIconId;
  uiFont: string;
  cjkFont: string;
  uiDensity: UiDensity;
  codeFont: string;
  codeFontSize: number;
  codeLineHeight: number;
  codeFontWeight: CodeFontWeight;
  codeLigatures: boolean;
  autoSave: AutoSaveMode;
  autoSaveDelay: number;
  formatOnSave: boolean;
  tabSize: 2 | 4 | 8;
  insertSpaces: boolean;
  formatterMode: FormatterMode;
  customFormatters: Record<string, string>;
  showStatusBar: boolean;
  defaultDiffMode: "split" | "unified";
  defaultDiffWrap: boolean;
  defaultDiffContext: number;
  openProjectBehavior: OpenProjectBehavior;
  shellOpenWithEnabled: boolean;
}

export const DEFAULT_PREFERENCES: WorkbenchPreferences = {
  language: DEFAULT_LANGUAGE,
  startupSplashEnabled: true,
  appIcon: DEFAULT_APP_ICON,
  uiFont: "theme",
  cjkFont: "system",
  uiDensity: "standard",
  codeFont: "theme",
  codeFontSize: 13,
  codeLineHeight: 1.6,
  codeFontWeight: 400,
  codeLigatures: true,
  autoSave: "off",
  autoSaveDelay: 1000,
  formatOnSave: false,
  tabSize: 2,
  insertSpaces: true,
  formatterMode: "auto",
  customFormatters: {},
  showStatusBar: true,
  defaultDiffMode: "split",
  defaultDiffWrap: true,
  defaultDiffContext: 3,
  openProjectBehavior: "ask",
  shellOpenWithEnabled: true,
};

export function resolveFormatOptionsForLanguage(
  preferences: WorkbenchPreferences,
  language: string
): FormatDocumentOptions {
  const lang = (language || "").toLowerCase();
  const groupKey = (() => {
    if (lang === "java") return "java";
    if (["typescript", "tsx", "javascript", "jsx", "ts", "js", "vue", "svelte", "astro", "jsonc"].includes(lang)) {
      return "js_ts";
    }
    if (lang === "python" || lang === "py") return "python";
    if (["c", "cpp", "csharp", "proto"].includes(lang)) return "c_cpp";
    if (lang === "rust" || lang === "rs") return "rust";
    if (lang === "go") return "go";
    if (["sql", "xml", "svg", "html", "htm"].includes(lang)) return "sql_xml";
    return lang;
  })();
  const customCommand = (
    preferences.customFormatters[lang] ??
    preferences.customFormatters[groupKey] ??
    ""
  ).trim();
  const defaultTabForLang =
    ["java", "kotlin", "csharp", "python", "py", "php", "scala", "groovy"].includes(lang) &&
    preferences.tabSize === DEFAULT_PREFERENCES.tabSize
      ? 4
      : preferences.tabSize;
  return {
    tabSize: defaultTabForLang,
    insertSpaces: preferences.insertSpaces,
    mode: preferences.formatterMode,
    customCommand: customCommand || undefined,
  };
}

export type { ToastAction, ToastNotice };

const KEY_WORKSPACE = "rw.workspace.v2";
const KEY_RECENT = "rw.recentWorkspaces.v2";
const KEY_THEME_PRESET = "rw.themePreset.v2";
const KEY_PREFS = "rw.preferences.v1";

function loadPreferences(): WorkbenchPreferences {
  try {
    const raw = localStorage.getItem(KEY_PREFS);
    if (!raw) return DEFAULT_PREFERENCES;
    const parsed = JSON.parse(raw) as Partial<WorkbenchPreferences>;
    const validDensity =
      parsed.uiDensity === "compact" ||
      parsed.uiDensity === "standard" ||
      parsed.uiDensity === "comfortable"
        ? parsed.uiDensity
        : DEFAULT_PREFERENCES.uiDensity;
    const validWeight =
      parsed.codeFontWeight === 300 ||
      parsed.codeFontWeight === 400 ||
      parsed.codeFontWeight === 500
        ? parsed.codeFontWeight
        : DEFAULT_PREFERENCES.codeFontWeight;
    const validAutoSave =
      parsed.autoSave === "off" ||
      parsed.autoSave === "afterDelay" ||
      parsed.autoSave === "onFocusChange" ||
      parsed.autoSave === "onWindowChange"
        ? parsed.autoSave
        : DEFAULT_PREFERENCES.autoSave;
    const validTabSize: 2 | 4 | 8 =
      parsed.tabSize === 4 || parsed.tabSize === 8 || parsed.tabSize === 2
        ? parsed.tabSize
        : DEFAULT_PREFERENCES.tabSize;
    const validFormatterMode: FormatterMode =
      parsed.formatterMode === "builtin" ||
      parsed.formatterMode === "external" ||
      parsed.formatterMode === "auto"
        ? parsed.formatterMode
        : DEFAULT_PREFERENCES.formatterMode;
    const validCustomFormatters: Record<string, string> = {};
    if (parsed.customFormatters && typeof parsed.customFormatters === "object") {
      for (const [k, v] of Object.entries(parsed.customFormatters)) {
        if (typeof v === "string") validCustomFormatters[k] = v;
      }
    }
    const validOpenProjectBehavior: OpenProjectBehavior =
      parsed.openProjectBehavior === "current_window" ||
      parsed.openProjectBehavior === "new_window" ||
      parsed.openProjectBehavior === "ask"
        ? parsed.openProjectBehavior
        : DEFAULT_PREFERENCES.openProjectBehavior;
    return {
      language: isValidAppLanguage(parsed.language)
        ? parsed.language
        : DEFAULT_PREFERENCES.language,
      startupSplashEnabled:
        typeof parsed.startupSplashEnabled === "boolean"
          ? parsed.startupSplashEnabled
          : DEFAULT_PREFERENCES.startupSplashEnabled,
      appIcon: isValidAppIconId(parsed.appIcon)
        ? parsed.appIcon
        : DEFAULT_PREFERENCES.appIcon,
      uiFont:
        typeof parsed.uiFont === "string" && parsed.uiFont.trim()
          ? parsed.uiFont
          : DEFAULT_PREFERENCES.uiFont,
      cjkFont:
        typeof parsed.cjkFont === "string" && parsed.cjkFont.trim()
          ? parsed.cjkFont
          : DEFAULT_PREFERENCES.cjkFont,
      uiDensity: validDensity,
      codeFont:
        typeof parsed.codeFont === "string" && parsed.codeFont.trim()
          ? parsed.codeFont
          : DEFAULT_PREFERENCES.codeFont,
      codeFontSize:
        typeof parsed.codeFontSize === "number"
          ? Math.min(24, Math.max(10, parsed.codeFontSize))
          : DEFAULT_PREFERENCES.codeFontSize,
      codeLineHeight:
        typeof parsed.codeLineHeight === "number"
          ? Math.min(2.2, Math.max(1.2, Math.round(parsed.codeLineHeight * 100) / 100))
          : DEFAULT_PREFERENCES.codeLineHeight,
      codeFontWeight: validWeight,
      codeLigatures:
        typeof parsed.codeLigatures === "boolean"
          ? parsed.codeLigatures
          : DEFAULT_PREFERENCES.codeLigatures,
      autoSave: validAutoSave,
      autoSaveDelay:
        typeof parsed.autoSaveDelay === "number"
          ? Math.min(10000, Math.max(200, Math.round(parsed.autoSaveDelay)))
          : DEFAULT_PREFERENCES.autoSaveDelay,
      formatOnSave:
        typeof parsed.formatOnSave === "boolean"
          ? parsed.formatOnSave
          : DEFAULT_PREFERENCES.formatOnSave,
      tabSize: validTabSize,
      insertSpaces:
        typeof parsed.insertSpaces === "boolean"
          ? parsed.insertSpaces
          : DEFAULT_PREFERENCES.insertSpaces,
      formatterMode: validFormatterMode,
      customFormatters: validCustomFormatters,
      showStatusBar:
        typeof parsed.showStatusBar === "boolean"
          ? parsed.showStatusBar
          : DEFAULT_PREFERENCES.showStatusBar,
      defaultDiffMode:
        parsed.defaultDiffMode === "unified" ? "unified" : "split",
      defaultDiffWrap:
        typeof parsed.defaultDiffWrap === "boolean"
          ? parsed.defaultDiffWrap
          : DEFAULT_PREFERENCES.defaultDiffWrap,
      defaultDiffContext:
        typeof parsed.defaultDiffContext === "number"
          ? parsed.defaultDiffContext
          : DEFAULT_PREFERENCES.defaultDiffContext,
      openProjectBehavior: validOpenProjectBehavior,
      shellOpenWithEnabled:
        typeof parsed.shellOpenWithEnabled === "boolean"
          ? parsed.shellOpenWithEnabled
          : DEFAULT_PREFERENCES.shellOpenWithEnabled,
    };
  } catch {
    return DEFAULT_PREFERENCES;
  }
}

function extractFolderName(rawPath: string): string {
  const parts = rawPath.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || rawPath;
}

function loadRecentWorkspaces(): RecentWorkspace[] {
  try {
    const raw = localStorage.getItem(KEY_RECENT);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as RecentWorkspace[]) : [];
  } catch {
    return [];
  }
}

function resolveInitialPreset(): ThemePresetId {
  const params = new URLSearchParams(window.location.search);
  const qPreset = params.get("preset") as ThemePresetId | null;
  if (qPreset && THEME_PRESETS.some((p) => p.id === qPreset)) return qPreset;
  const qTheme = params.get("theme");
  if (qTheme === "light") return "paper";
  if (qTheme === "dark") return "obsidian";
  const saved = localStorage.getItem(KEY_THEME_PRESET) as ThemePresetId | null;
  if (saved && THEME_PRESETS.some((p) => p.id === saved)) return saved;
  return "obsidian";
}

export interface PendingWorkspaceOpen {
  targetPath: string;
  targetName: string;
  currentName: string;
}

export interface QueuedOpenFile {
  workspace?: string;
  line?: number;
  col?: number;
  id: number;
  path: string;
}

interface WorkbenchContextValue {
  workspacePath: string;
  hasWorkspace: boolean;
  setWorkspacePath: (path: string) => void;
  requestOpenWorkspace: (
    path: string,
    opts?: { forceMode?: "current" | "new" | "ask" }
  ) => Promise<void>;
  pendingWorkspaceOpen: PendingWorkspaceOpen | null;
  resolvePendingWorkspaceOpen: (choice: "cancel" | "current" | "new", remember: boolean) => void;
  openWorkspaceInNewWindow: (path: string, initialFile?: string) => Promise<void>;
  openFileInNewWindow: (path: string) => Promise<void>;
  standaloneFiles: string[];
  hasStandaloneFiles: boolean;
  queuedOpenFiles: QueuedOpenFile[];
  openCodeLocation: (location: CodeLocation) => void;
  pendingPatch: { workspace: string; text: string } | null;
  setPendingPatch: (request: { workspace: string; text: string } | null) => void;
  pendingReview: { workspace: string; refName?: string } | null;
  setPendingReview: (request: { workspace: string; refName?: string } | null) => void;
  ackQueuedOpenFiles: (ids: number[]) => void;
  openExternalFiles: (paths: string[], opts?: { notifyOpened?: boolean }) => void;
  removeStandaloneFile: (path: string) => void;
  clearStandaloneFiles: () => void;
  pickAndOpenFiles: () => Promise<boolean>;
  closeWorkspace: () => void;
  pickWorkspace: () => Promise<boolean>;
  recentWorkspaces: RecentWorkspace[];
  togglePinWorkspace: (path: string) => void;
  removeRecentWorkspace: (path: string) => void;
  launchpadOpen: boolean;
  setLaunchpadOpen: (open: boolean) => void;
  enterScratchpad: () => void;

  activeTab: WorkspaceId;
  setActiveTab: (tab: WorkspaceId) => void;

  themePreset: ThemePresetId;
  setThemePreset: (preset: ThemePresetId) => void;
  theme: ThemeMode;
  toggleTheme: () => void;

  isTauri: boolean;
  gatewayStatus: GatewayStatusDto | null;
  refreshGatewayStatus: () => Promise<void>;
  providers: ProviderConfigDto[];
  refreshProviders: () => Promise<void>;
  clis: DetectedCliDto[];
  refreshClis: () => Promise<void>;
  acpAgents: AcpAgentStatusDto[];
  refreshAcpAgents: () => Promise<void>;
  acpOptionsMap: Record<string, AcpAgentOptionsDto>;
  probingAcpId: string | null;
  probeAcpAgent: (agentId: string) => Promise<AcpAgentOptionsDto | null>;
  updateAcpOptionsCache: (agentId: string, options: AcpAgentOptionsDto) => void;

  gitStatus: GitRepoStatus | null;
  refreshGitStatus: () => Promise<void>;
  checkpoints: ShadowCheckpointDto[];
  refreshCheckpoints: () => Promise<void>;
  createQuickCheckpoint: (label?: string) => Promise<void>;

  checkpointDrawerOpen: boolean;
  setCheckpointDrawerOpen: (open: boolean) => void;
  commandPaletteOpen: boolean;
  setCommandPaletteOpen: (open: boolean) => void;

  settingsOpen: boolean;
  settingsTab: SettingsTabId;
  openSettings: (tab?: SettingsTabId) => void;
  closeSettings: () => void;
  preferences: WorkbenchPreferences;
  updatePreferences: (patch: Partial<WorkbenchPreferences>) => void;
  resetPreferences: () => void;
  splashReplayNonce: number;
  splashCinematic: boolean;
  replayStartupSplash: (opts?: { cinematic?: boolean }) => void;
  splashFlying: boolean;
  setSplashFlying: (flying: boolean) => void;
  activeEditorStatus: ActiveEditorStatus | null;
  setActiveEditorStatus: (status: ActiveEditorStatus | null) => void;

  modelHubOpen: boolean;
  modelHubTab: ModelHubTab;
  openModelHub: (tab?: ModelHubTab) => void;
  closeModelHub: () => void;

  pluginsHubOpen: boolean;
  pluginsHubTab: PluginsHubTab;
  openPluginsHub: (tab?: PluginsHubTab) => void;
  closePluginsHub: () => void;
  mcpServers: McpServerStatusDto[];
  skills: SkillSummaryDto[];
  plugins: CustomToolPluginDto[];
  refreshExtensions: () => Promise<void>;

  sidebarOpen: boolean;
  setSidebarOpen: React.Dispatch<React.SetStateAction<boolean>>;
  inspectorOpen: boolean;
  setInspectorOpen: React.Dispatch<React.SetStateAction<boolean>>;

  bottomPanelOpen: boolean;
  bottomPanelTab: BottomPanelTab;
  openBottomPanel: (tab?: BottomPanelTab) => void;
  toggleBottomPanel: (tab?: BottomPanelTab) => void;
  closeBottomPanel: () => void;
  runInTerminal: (command: string, opts?: { profileId?: string; cwd?: string }) => void;
  activeTerminalCount: number;
  setActiveTerminalCount: (count: number) => void;
  runningScripts: Record<string, RunningScriptState>;
  setRunningScripts: React.Dispatch<React.SetStateAction<Record<string, RunningScriptState>>>;
  runLaunchScript: (script: LaunchScriptItem, opts?: { focus?: boolean }) => void;
  stopLaunchScript: (scriptId: string) => void;
  stopAllLaunchScripts: () => void;
  focusLaunchScript: (scriptId: string) => void;
  gitLogUnreadAlerts: number;
  clearGitLogAlerts: () => void;

  activeDiagnostic: DiagnosticContext | null;
  handoffToAi: (diagnostic: DiagnosticContext) => void;
  clearActiveDiagnostic: () => void;

  agentEditingPaths: string[];
  markAgentEditing: (path: string) => void;
  clearAgentEditing: (path?: string) => void;

  notify: (
    tone: ToastNotice["tone"],
    title: string,
    detail?: string,
    opts?: { action?: ToastAction; durationMs?: number }
  ) => void;
}

const WorkbenchContext = createContext<WorkbenchContextValue | null>(null);

export function WorkbenchProvider({ children }: { children: React.ReactNode }) {
  const [workspacePath, setWorkspacePathState] = useState<string>(() => {
    const params = new URLSearchParams(window.location.search);
    const qWs = params.get("workspace");
    if (qWs !== null) return qWs.trim();
    if (params.get("file")) return "";
    return localStorage.getItem(KEY_WORKSPACE) || "";
  });

  const [recentWorkspaces, setRecentWorkspaces] = useState<RecentWorkspace[]>(loadRecentWorkspaces);
  const [pendingWorkspaceOpen, setPendingWorkspaceOpen] = useState<PendingWorkspaceOpen | null>(null);
  const [standaloneFiles, setStandaloneFiles] = useState<string[]>([]);
  const [pendingPatch, setPendingPatch] = useState<WorkbenchContextValue["pendingPatch"]>(null);
  const [pendingReview, setPendingReview] = useState<WorkbenchContextValue["pendingReview"]>(null);
  const [queuedOpenFiles, setQueuedOpenFiles] = useState<QueuedOpenFile[]>([]);
  const openFileQueueSeqRef = useRef(0);

  const [launchpadOpen, setLaunchpadOpen] = useState<boolean>(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("view") === "launchpad") return true;
    if (params.get("view") === "studio") return false;
    if (params.get("file")) return false;
    const initialPath = params.get("workspace") ?? localStorage.getItem(KEY_WORKSPACE) ?? "";
    return initialPath.trim().length === 0;
  });

  const [activeTab, setActiveTabState] = useState<WorkspaceId>(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("file")) return "code";
    const tab = params.get("tab") as WorkspaceId | null;
    if (tab && ["ai", "code", "git", "api", "ops"].includes(tab)) return tab;
    return "ai";
  });

  const [themePreset, setThemePresetState] = useState<ThemePresetId>(resolveInitialPreset);

  const [gatewayStatus, setGatewayStatus] = useState<GatewayStatusDto | null>(null);
  const [providers, setProviders] = useState<ProviderConfigDto[]>([]);
  const [clis, setClis] = useState<DetectedCliDto[]>([]);
  const [acpAgents, setAcpAgents] = useState<AcpAgentStatusDto[]>([]);
  const [acpOptionsMap, setAcpOptionsMap] = useState<Record<string, AcpAgentOptionsDto>>({});
  const [probingAcpId, setProbingAcpId] = useState<string | null>(null);
  const [gitStatus, setGitStatus] = useState<GitRepoStatus | null>(null);
  const [checkpoints, setCheckpoints] = useState<ShadowCheckpointDto[]>([]);

  const [checkpointDrawerOpen, setCheckpointDrawerOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>("appearance");
  const [preferences, setPreferences] = useState<WorkbenchPreferences>(() => loadPreferences());
  const [splashReplayNonce, setSplashReplayNonce] = useState(0);
  const [splashCinematic, setSplashCinematic] = useState(false);
  const [splashFlying, setSplashFlying] = useState(false);
  const [activeEditorStatus, setActiveEditorStatus] = useState<ActiveEditorStatus | null>(null);
  const [modelHubOpen, setModelHubOpen] = useState(false);
  const [modelHubTab, setModelHubTab] = useState<ModelHubTab>("providers");
  const [pluginsHubOpen, setPluginsHubOpen] = useState(false);
  const [pluginsHubTab, setPluginsHubTab] = useState<PluginsHubTab>("mcp");
  const [mcpServers, setMcpServers] = useState<McpServerStatusDto[]>([]);
  const [skills, setSkills] = useState<SkillSummaryDto[]>([]);
  const [plugins, setPlugins] = useState<CustomToolPluginDto[]>([]);

  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => window.innerWidth >= 960);
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(false);

  const [bottomPanelOpen, setBottomPanelOpen] = useState<boolean>(false);
  const [bottomPanelTab, setBottomPanelTab] = useState<BottomPanelTab>("terminal");
  const [activeTerminalCount, setActiveTerminalCount] = useState<number>(0);
  const [runningScripts, setRunningScripts] = useState<Record<string, RunningScriptState>>({});
  const [gitLogUnreadAlerts, setGitLogUnreadAlerts] = useState<number>(0);
  const bottomPanelStateRef = useRef({ open: false, tab: "terminal" as BottomPanelTab });
  bottomPanelStateRef.current = { open: bottomPanelOpen, tab: bottomPanelTab };

  const clearGitLogAlerts = useCallback(() => {
    setGitLogUnreadAlerts(0);
  }, []);

  const openBottomPanel = useCallback((tab?: BottomPanelTab) => {
    if (tab) {
      setBottomPanelTab(tab);
      if (tab === "git-console") setGitLogUnreadAlerts(0);
    }
    setBottomPanelOpen(true);
  }, []);

  const toggleBottomPanel = useCallback((tab?: BottomPanelTab) => {
    setBottomPanelOpen((prevOpen) => {
      if (!tab) {
        if (!prevOpen && bottomPanelStateRef.current.tab === "git-console") {
          setGitLogUnreadAlerts(0);
        }
        return !prevOpen;
      }
      if (prevOpen && bottomPanelStateRef.current.tab === tab) {
        return false;
      }
      setBottomPanelTab(tab);
      if (tab === "git-console") setGitLogUnreadAlerts(0);
      return true;
    });
  }, []);

  const closeBottomPanel = useCallback(() => {
    setBottomPanelOpen(false);
  }, []);

  const runInTerminal = useCallback(
    (command: string, opts?: { profileId?: string; cwd?: string }) => {
      setBottomPanelTab("terminal");
      setBottomPanelOpen(true);
      window.dispatchEvent(
        new CustomEvent("riffwave:run-in-terminal", {
          detail: { command, profileId: opts?.profileId, cwd: opts?.cwd },
        })
      );
    },
    []
  );

  const runLaunchScript = useCallback(
    (script: LaunchScriptItem, opts?: { focus?: boolean }) => {
      const focus = opts?.focus ?? true;
      if (focus) {
        setBottomPanelTab("terminal");
        setBottomPanelOpen(true);
      }
      window.dispatchEvent(
        new CustomEvent("riffwave:run-launch-script", {
          detail: { script, focus },
        })
      );
    },
    []
  );

  const stopLaunchScript = useCallback((scriptId: string) => {
    window.dispatchEvent(
      new CustomEvent("riffwave:stop-launch-script", { detail: { scriptId } })
    );
  }, []);

  const stopAllLaunchScripts = useCallback(() => {
    window.dispatchEvent(new CustomEvent("riffwave:stop-all-launch-scripts"));
  }, []);

  const focusLaunchScript = useCallback((scriptId: string) => {
    setBottomPanelTab("terminal");
    setBottomPanelOpen(true);
    window.dispatchEvent(
      new CustomEvent("riffwave:focus-launch-script", { detail: { scriptId } })
    );
  }, []);

  const [activeDiagnostic, setActiveDiagnostic] = useState<DiagnosticContext | null>(null);
  const [agentEditingPaths, setAgentEditingPaths] = useState<string[]>([]);
  const { notify } = useToasts();

  const markAgentEditing = useCallback((rawPath: string) => {
    const norm = rawPath.trim().replace(/\\/g, "/");
    if (!norm) return;
    setAgentEditingPaths((prev) => (prev.includes(norm) ? prev : [...prev, norm]));
  }, []);

  const clearAgentEditing = useCallback((rawPath?: string) => {
    if (!rawPath) {
      setAgentEditingPaths([]);
      return;
    }
    const norm = rawPath.trim().replace(/\\/g, "/");
    setAgentEditingPaths((prev) => prev.filter((p) => p !== norm));
  }, []);

  const isTauri = isTauriRuntime();
  const hasWorkspace = workspacePath.trim().length > 0;
  const hasStandaloneFiles = standaloneFiles.length > 0;
  const workspacePathRef = useRef(workspacePath);
  workspacePathRef.current = workspacePath;
  const preferencesRef = useRef(preferences);
  preferencesRef.current = preferences;
  const themeMeta = THEME_PRESETS.find((p) => p.id === themePreset) ?? THEME_PRESETS[0];
  const theme: ThemeMode = themeMeta.mode;

  useEffect(() => {
    document.documentElement.setAttribute("data-theme-preset", themePreset);
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem(KEY_THEME_PRESET, themePreset);
  }, [themePreset, theme]);

  useEffect(() => {
    try {
      localStorage.setItem(KEY_RECENT, JSON.stringify(recentWorkspaces));
    } catch {
      // ignore
    }
  }, [recentWorkspaces]);

  const setActiveTab = useCallback((tab: WorkspaceId) => {
    runViewTransition(
      () => {
        setActiveTabState(tab);
        setLaunchpadOpen(false);
      },
      { kind: "fade" }
    );
  }, []);

  const setThemePreset = useCallback((preset: ThemePresetId) => {
    runViewTransition(() => setThemePresetState(preset), { kind: "theme" });
  }, []);

  const toggleTheme = useCallback(() => {
    setThemePresetState((prev) => {
      const current = THEME_PRESETS.find((p) => p.id === prev);
      return current?.mode === "dark" ? "paper" : "obsidian";
    });
  }, []);

  const recordRecentWorkspace = useCallback((trimmed: string) => {
    setRecentWorkspaces((prev) => {
      const existing = prev.find((w) => w.path === trimmed);
      const updated: RecentWorkspace = {
        path: trimmed,
        name: extractFolderName(trimmed),
        lastOpenedAt: new Date().toISOString(),
        pinned: existing?.pinned ?? false,
        branch: existing?.branch,
      };
      return [updated, ...prev.filter((w) => w.path !== trimmed)].slice(0, 12);
    });
  }, []);

  const applyWorkspaceInCurrentWindow = useCallback(
    (rawPath: string, opts?: { silent?: boolean }) => {
      const trimmed = rawPath.trim();
      if (!trimmed) return;
      const cur = workspacePathRef.current.trim();
      if (cur && normalizePathForCompare(cur) !== normalizePathForCompare(trimmed)) {
        window.dispatchEvent(new CustomEvent("riffwave:close-workspace-terminals"));
      }
      if (cur !== trimmed) {
        setActiveDiagnostic(null);
        setPendingPatch(null);
      }
      setWorkspacePathState(trimmed);
      setLaunchpadOpen(false);
      localStorage.setItem(KEY_WORKSPACE, trimmed);
      recordRecentWorkspace(trimmed);
      if (!opts?.silent) {
        notify("success", "已打开项目工作区", trimmed);
      }
    },
    [notify, recordRecentWorkspace]
  );

  const setWorkspacePath = useCallback(
    (rawPath: string) => {
      applyWorkspaceInCurrentWindow(rawPath, { silent: true });
    },
    [applyWorkspaceInCurrentWindow]
  );

  const openWorkspaceInNewWindow = useCallback(
    async (rawPath: string, initialFile?: string) => {
      const trimmed = rawPath.trim();
      if (!trimmed) return;
      recordRecentWorkspace(trimmed);
      try {
        await riffwaveApi.openWorkspaceWindow(trimmed, initialFile);
      } catch (err) {
        notify("error", "打开新窗口失败", err instanceof Error ? err.message : String(err));
      }
    },
    [notify, recordRecentWorkspace]
  );

  const requestOpenWorkspace = useCallback(
    async (rawPath: string, opts?: { forceMode?: "current" | "new" | "ask" }) => {
      const trimmed = rawPath.trim();
      if (!trimmed) return;
      const cur = workspacePathRef.current.trim();

      if (!cur) {
        applyWorkspaceInCurrentWindow(trimmed);
        return;
      }

      if (normalizePathForCompare(cur) === normalizePathForCompare(trimmed)) {
        setLaunchpadOpen(false);
        return;
      }

      const behavior = opts?.forceMode ?? preferencesRef.current.openProjectBehavior;
      if (behavior === "current" || behavior === "current_window") {
        applyWorkspaceInCurrentWindow(trimmed);
        return;
      }
      if (behavior === "new" || behavior === "new_window") {
        await openWorkspaceInNewWindow(trimmed);
        return;
      }

      setPendingWorkspaceOpen({
        targetPath: trimmed,
        targetName: extractFolderName(trimmed),
        currentName: extractFolderName(cur),
      });
    },
    [applyWorkspaceInCurrentWindow, openWorkspaceInNewWindow]
  );

  const updatePreferences = useCallback((patch: Partial<WorkbenchPreferences>) => {
    setPreferences((prev) => ({ ...prev, ...patch }));
  }, []);

  const resolvePendingWorkspaceOpen = useCallback(
    (choice: "cancel" | "current" | "new", remember: boolean) => {
      const pending = pendingWorkspaceOpen;
      setPendingWorkspaceOpen(null);
      if (!pending || choice === "cancel") return;
      if (remember) {
        updatePreferences({
          openProjectBehavior: choice === "new" ? "new_window" : "current_window",
        });
      }
      if (choice === "new") {
        void openWorkspaceInNewWindow(pending.targetPath);
      } else {
        applyWorkspaceInCurrentWindow(pending.targetPath);
      }
    },
    [applyWorkspaceInCurrentWindow, openWorkspaceInNewWindow, pendingWorkspaceOpen, updatePreferences]
  );

  const openFileInNewWindow = useCallback(
    async (rawPath: string) => {
      const trimmed = rawPath.trim();
      if (!trimmed) return;
      try {
        await riffwaveApi.openWorkspaceWindow("", trimmed);
      } catch (err) {
        notify("error", "在新窗口打开文件失败", err instanceof Error ? err.message : String(err));
      }
    },
    [notify]
  );

  const openExternalFiles = useCallback(
    (paths: string[], opts?: { notifyOpened?: boolean }) => {
      const cleaned = paths.map((p) => p.trim()).filter(Boolean);
      if (cleaned.length === 0) return;

      const ws = workspacePathRef.current.trim();
      const resolvedForQueue: string[] = [];
      const newStandalone: string[] = [];
      const rawAbsoluteList: string[] = [];

      for (const p of cleaned) {
        rawAbsoluteList.push(normalizePathSlashes(p));
        const rel = ws ? toWorkspaceRelativePath(ws, p) : null;
        if (rel) {
          resolvedForQueue.push(rel);
        } else {
          const norm = normalizePathSlashes(p);
          resolvedForQueue.push(norm);
          newStandalone.push(norm);
        }
      }

      if (newStandalone.length > 0) {
        setStandaloneFiles((prev) => {
          const seen = new Set(prev.map(normalizePathForCompare));
          const next = [...prev];
          for (const f of newStandalone) {
            const k = normalizePathForCompare(f);
            if (!seen.has(k)) {
              seen.add(k);
              next.push(f);
            }
          }
          return next;
        });
      }

      const items: QueuedOpenFile[] = resolvedForQueue.map((path) => ({
        id: ++openFileQueueSeqRef.current,
        path,
      }));
      setQueuedOpenFiles((prev) => [...prev, ...items]);
      setLaunchpadOpen(false);
      setActiveTabState("code");

      if (opts?.notifyOpened) {
        if (rawAbsoluteList.length === 1) {
          const firstAbs = rawAbsoluteList[0];
          notify("success", "已打开文件", getPathBasename(firstAbs), {
            action: {
              label: "在新窗口打开",
              run: () => void openFileInNewWindow(firstAbs),
            },
          });
        } else {
          notify(
            "success",
            `已打开 ${rawAbsoluteList.length} 个文件`,
            rawAbsoluteList.map(getPathBasename).join("、")
          );
        }
      }
    },
    [notify, openFileInNewWindow]
  );

  const openCodeLocation = useCallback((location: CodeLocation) => {
    if (!workspacePath || workspacePathRef.current !== workspacePath) return;
    const item = { ...location, workspace: workspacePath, id: ++openFileQueueSeqRef.current };
    setQueuedOpenFiles((prev) => [...prev, item]);
    setActiveTab("code");
  }, [workspacePath, setActiveTab]);

  const ackQueuedOpenFiles = useCallback((ids: number[]) => {
    if (ids.length === 0) return;
    const idSet = new Set(ids);
    setQueuedOpenFiles((prev) => prev.filter((item) => !idSet.has(item.id)));
  }, []);

  const removeStandaloneFile = useCallback((rawPath: string) => {
    const key = normalizePathForCompare(rawPath);
    setStandaloneFiles((prev) => prev.filter((p) => normalizePathForCompare(p) !== key));
  }, []);

  const clearStandaloneFiles = useCallback(() => {
    setStandaloneFiles([]);
  }, []);

  const pickAndOpenFiles = useCallback(async (): Promise<boolean> => {
    try {
      const selected = await riffwaveApi.pickLocalFiles();
      if (selected.length > 0) {
        openExternalFiles(selected);
        return true;
      }
      return false;
    } catch (err) {
      notify("error", "打开文件失败", err instanceof Error ? err.message : String(err));
      return false;
    }
  }, [notify, openExternalFiles]);

  const closeWorkspace = useCallback(() => {
    window.dispatchEvent(new CustomEvent("riffwave:close-workspace-terminals"));
    setActiveDiagnostic(null);
    setPendingPatch(null);
    setWorkspacePathState("");
    localStorage.removeItem(KEY_WORKSPACE);
    setGitStatus(null);
    setCheckpoints([]);
    setLaunchpadOpen(true);
  }, []);

  const enterScratchpad = useCallback(() => {
    setActiveTabState("ai");
    setLaunchpadOpen(false);
  }, []);

  const togglePinWorkspace = useCallback((path: string) => {
    setRecentWorkspaces((prev) =>
      prev.map((w) => (w.path === path ? { ...w, pinned: !w.pinned } : w))
    );
  }, []);

  const removeRecentWorkspace = useCallback((path: string) => {
    setRecentWorkspaces((prev) => prev.filter((w) => w.path !== path));
  }, []);

  const refreshGatewayStatus = useCallback(async () => {
    try {
      const status = await riffwaveApi.getGatewayStatus();
      setGatewayStatus(status);
    } catch {
      setGatewayStatus(null);
    }
  }, []);

  const refreshProviders = useCallback(async () => {
    try {
      const list = await riffwaveApi.listProviders();
      setProviders(list);
    } catch {
      setProviders([]);
    }
  }, []);

  const refreshClis = useCallback(async () => {
    try {
      const list = await riffwaveApi.detectLocalClis();
      setClis(list);
    } catch {
      setClis([]);
    }
  }, []);

  const refreshAcpAgents = useCallback(async () => {
    try {
      const list = await riffwaveApi.listAcpAgents();
      setAcpAgents(list);
      setAcpOptionsMap((prev) => {
        const next = { ...prev };
        for (const a of list) {
          if (a.cachedOptions) next[a.id] = a.cachedOptions;
        }
        return next;
      });
    } catch {
      setAcpAgents([]);
    }
  }, []);

  const updateAcpOptionsCache = useCallback((agentId: string, options: AcpAgentOptionsDto) => {
    setAcpOptionsMap((prev) => ({ ...prev, [agentId]: options }));
  }, []);

  const probeAcpAgent = useCallback(
    async (agentId: string): Promise<AcpAgentOptionsDto | null> => {
      setProbingAcpId(agentId);
      try {
        const opts = await riffwaveApi.probeAcpOptions(agentId);
        setAcpOptionsMap((prev) => ({ ...prev, [agentId]: opts }));
        return opts;
      } catch (err) {
        notify("warn", "探测 ACP 模型列表失败", err instanceof Error ? err.message : String(err));
        return null;
      } finally {
        setProbingAcpId((cur) => (cur === agentId ? null : cur));
      }
    },
    [notify]
  );

  const statusRequest = useRef(0);
  const refreshGitStatus = useCallback(async () => {
    if (workspacePathRef.current !== workspacePath) return;
    const request = ++statusRequest.current;
    if (!workspacePath.trim()) {
      setGitStatus(null);
      return;
    }
    try {
      const status = await riffwaveApi.gitStatus(workspacePath);
      if (request !== statusRequest.current || workspacePathRef.current !== workspacePath) return;
      setGitStatus(status);
      if (status?.branch) {
        setRecentWorkspaces((prev) =>
          prev.map((w) => (w.path === workspacePath ? { ...w, branch: status.branch } : w))
        );
      }
    } catch {
      if (request === statusRequest.current && workspacePathRef.current === workspacePath) setGitStatus(null);
    }
  }, [workspacePath]);

  const checkpointRequest = useRef(0);
  const refreshCheckpoints = useCallback(async () => {
    if (workspacePathRef.current !== workspacePath) return;
    const request = ++checkpointRequest.current;
    if (!workspacePath.trim()) {
      setCheckpoints([]);
      return;
    }
    try {
      const list = await riffwaveApi.gitListCheckpoints(workspacePath);
      if (request === checkpointRequest.current && workspacePathRef.current === workspacePath) setCheckpoints(list);
    } catch {
      if (request === checkpointRequest.current && workspacePathRef.current === workspacePath) setCheckpoints([]);
    }
  }, [workspacePath]);

  const refreshExtensions = useCallback(async () => {
    const ws = workspacePath.trim() || undefined;
    const [mList, sList, pList] = await Promise.all([
      riffwaveApi.listMcpServers(ws).catch(() => []),
      riffwaveApi.listSkills(ws).catch(() => []),
      riffwaveApi.listPlugins(ws).catch(() => []),
    ]);
    setMcpServers(mList);
    setSkills(sList);
    setPlugins(pList);
  }, [workspacePath]);

  useEffect(() => {
    void refreshGatewayStatus();
    void refreshProviders();
    void refreshClis();
    void refreshAcpAgents();
  }, [refreshGatewayStatus, refreshProviders, refreshClis, refreshAcpAgents]);

  useEffect(() => {
    void refreshGitStatus();
    void refreshCheckpoints();
    void refreshExtensions();
  }, [refreshGitStatus, refreshCheckpoints, refreshExtensions]);

  useEffect(() => {
    try {
      localStorage.setItem(KEY_PREFS, JSON.stringify(preferences));
    } catch {
      // ignore
    }
    if (typeof document !== "undefined") {
      document.documentElement.lang = preferences.language;
    }
    applyAppearancePreferences(preferences);
    void applyAppIcon(preferences.appIcon);
    if (isTauriRuntime()) {
      void riffwaveApi.setTrayLanguage(preferences.language).catch(() => undefined);
      void riffwaveApi.setStartupSplash(preferences.startupSplashEnabled).catch(() => undefined);
    }
  }, [preferences]);

  const openSettings = useCallback((tab: SettingsTabId = "appearance") => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  }, []);

  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
  }, []);

  const resetPreferences = useCallback(() => {
    setPreferences(DEFAULT_PREFERENCES);
  }, []);

  const replayStartupSplash = useCallback((opts?: { cinematic?: boolean }) => {
    setSettingsOpen(false);
    setSplashCinematic(Boolean(opts?.cinematic));
    setSplashReplayNonce((n) => n + 1);
  }, []);

  const openModelHub = useCallback((tab: ModelHubTab = "providers") => {
    setModelHubTab(tab);
    setModelHubOpen(true);
  }, []);

  const closeModelHub = useCallback(() => {
    setModelHubOpen(false);
    void refreshProviders();
    void refreshGatewayStatus();
    void refreshClis();
  }, [refreshClis, refreshGatewayStatus, refreshProviders]);

  const openPluginsHub = useCallback((tab: PluginsHubTab = "mcp") => {
    setPluginsHubTab(tab);
    setPluginsHubOpen(true);
    void refreshExtensions();
  }, [refreshExtensions]);

  const closePluginsHub = useCallback(() => {
    setPluginsHubOpen(false);
    void refreshExtensions();
  }, [refreshExtensions]);

  // Migrate global desktop keyboard shortcuts to centralized KeymapContext bus (zero duplicate listeners)
  const { subscribeAction } = useKeymap();

  useEffect(() => {
    const unsubs = [
      subscribeAction("workbench.commandPalette", () => {
        setCommandPaletteOpen((v) => !v);
      }),
      subscribeAction("workbench.toggleSidebar", () => {
        setSidebarOpen((v) => !v);
      }),
      subscribeAction("workbench.toggleInspector", () => {
        setInspectorOpen((v) => !v);
      }),
      subscribeAction("workbench.toggleTerminal", () => {
        toggleBottomPanel();
      }),
      subscribeAction("workbench.modelHub", () => {
        openSettings("appearance");
      }),
      subscribeAction("workbench.navAi", () => setActiveTab("ai")),
      subscribeAction("workbench.navCode", () => setActiveTab("code")),
      subscribeAction("workbench.navGit", () => setActiveTab("git")),
      subscribeAction("workbench.navApi", () => setActiveTab("api")),
      subscribeAction("workbench.navOps", () => setActiveTab("ops")),
    ];
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [openSettings, setActiveTab, subscribeAction, toggleBottomPanel]);

  // Track unread Git warnings/errors when Git Console tab is not open
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let mounted = true;
    let unlisten: (() => void) | null = null;
    void listen<GitCommandLogEntry>("riffwave:git-log", (ev) => {
      if (!mounted) return;
      const entry = ev.payload;
      const hasAlert =
        entry.exitCode !== 0 || (!entry.isReadonly && entry.stderr.trim().length > 0);
      if (hasAlert) {
        if (!bottomPanelStateRef.current.open || bottomPanelStateRef.current.tab !== "git-console") {
          setGitLogUnreadAlerts((n) => Math.min(99, n + 1));
        }
      }
    }).then((fn) => {
      if (mounted) unlisten = fn;
      else fn();
    });
    return () => {
      mounted = false;
      unlisten?.();
    };
  }, []);

  // Escape closes the slide-over checkpoint drawer when no native <dialog> modal is open
  useEffect(() => {
    if (!checkpointDrawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector("dialog[open]")) {
        setCheckpointDrawerOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [checkpointDrawerOpen]);

  // Open initial ?file= query parameter (used by multi-window spawns & browser preview)
  const handledUrlFileRef = useRef(false);
  useEffect(() => {
    if (handledUrlFileRef.current) return;
    handledUrlFileRef.current = true;
    const params = new URLSearchParams(window.location.search);
    const qFile = params.get("file");
    if (qFile && qFile.trim()) {
      openExternalFiles([qFile.trim()]);
    }
  }, [openExternalFiles]);

  // Pull cold-start file/folder arguments once mounted (prevents setup-emit race)
  const pulledLaunchTargetsRef = useRef(false);
  useEffect(() => {
    if (!isTauriRuntime() || pulledLaunchTargetsRef.current) return;
    pulledLaunchTargetsRef.current = true;
    void riffwaveApi
      .takePendingLaunchTargets()
      .then((targets) => {
        if (!targets || targets.length === 0) return;
        const dirs = targets.filter((t) => t.kind === "dir").map((t) => t.path);
        const files = targets.filter((t) => t.kind === "file").map((t) => t.path);
        if (dirs.length > 0) {
          applyWorkspaceInCurrentWindow(dirs[0], { silent: true });
          for (const extraDir of dirs.slice(1)) {
            void openWorkspaceInNewWindow(extraDir);
          }
        }
        if (files.length > 0) {
          openExternalFiles(files);
        }
      })
      .catch(() => undefined);
  }, [applyWorkspaceInCurrentWindow, openExternalFiles, openWorkspaceInNewWindow]);

  // Listen for second-instance / macOS Opened file & folder launches targeted at THIS window
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let mounted = true;
    let unlisten: (() => void) | null = null;
    void getCurrentWebviewWindow()
      .listen<IncomingOpenTarget[]>("riffwave:open-targets", (ev) => {
        if (!mounted) return;
        const targets = Array.isArray(ev.payload) ? ev.payload : [];
        if (targets.length === 0) return;
        const dirs = targets.filter((t) => t.kind === "dir").map((t) => t.path);
        const files = targets.filter((t) => t.kind === "file").map((t) => t.path);
        if (files.length > 0) {
          openExternalFiles(files, { notifyOpened: true });
        }
        if (dirs.length > 0) {
          void requestOpenWorkspace(dirs[0]);
        }
      })
      .then((fn) => {
        if (mounted) unlisten = fn;
        else fn();
      });
    return () => {
      mounted = false;
      unlisten?.();
    };
  }, [openExternalFiles, requestOpenWorkspace]);

  // Idempotently ensure Windows HKCU "Open With" registration matches current executable path
  const ensuredOpenWithRef = useRef(false);
  useEffect(() => {
    if (!isTauriRuntime() || ensuredOpenWithRef.current) return;
    ensuredOpenWithRef.current = true;
    if (preferencesRef.current.shellOpenWithEnabled) {
      void riffwaveApi.ensureShellOpenWithRegistered().catch(() => undefined);
    }
  }, []);

  // Report current window workspace & dynamic native title to Rust window manager
  useEffect(() => {
    if (!isTauriRuntime()) return;
    const ws = workspacePath.trim();
    const standaloneName =
      !ws && activeEditorStatus?.path
        ? getPathBasename(activeEditorStatus.path)
        : !ws && standaloneFiles.length > 0
          ? getPathBasename(standaloneFiles[0])
          : null;
    void riffwaveApi
      .reportWindowWorkspace(ws || null, standaloneName)
      .catch(() => undefined);
  }, [workspacePath, activeEditorStatus?.path, standaloneFiles]);

  // Cross-window sync for preferences, theme preset, and recent workspaces
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === KEY_PREFS) {
        setPreferences(loadPreferences());
      } else if (e.key === KEY_THEME_PRESET && e.newValue) {
        if (THEME_PRESETS.some((p) => p.id === e.newValue)) {
          setThemePresetState(e.newValue as ThemePresetId);
        }
      } else if (e.key === KEY_RECENT) {
        setRecentWorkspaces(loadRecentWorkspaces());
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const pickWorkspace = useCallback(async (): Promise<boolean> => {
    try {
      const selected = await riffwaveApi.pickWorkspaceFolder();
      if (selected) {
        await requestOpenWorkspace(selected);
        return true;
      }
      return false;
    } catch (err) {
      notify("error", "打开文件夹失败", String(err));
      return false;
    }
  }, [notify, requestOpenWorkspace]);

  const createQuickCheckpoint = useCallback(
    async (label?: string) => {
      if (!workspacePath.trim()) {
        notify("warn", "当前未打开本地项目", "请先在项目启动台打开本地 Git 项目后再创建安全存档。");
        return;
      }
      try {
        const created = await riffwaveApi.gitCreateCheckpoint(
          workspacePath,
          label || `安全存档 (${new Date().toLocaleTimeString()})`
        );
        setCheckpoints((prev) => [created, ...prev]);
        notify("success", "Shadow Checkpoint 已保存", `${created.label} · 零污染 Git 提交历史`);
      } catch (err) {
        notify("error", "创建安全存档失败", err instanceof Error ? err.message : String(err));
      }
    },
    [notify, workspacePath]
  );

  const handoffToAi = useCallback(
    (diagnostic: DiagnosticContext) => {
      setActiveDiagnostic(diagnostic);
      void riffwaveApi.pushDiagnostic(diagnostic).catch(() => undefined);
      setLaunchpadOpen(false);
      setActiveTabState("ai");
      notify("info", "诊断上下文已移交 AI Studio", diagnostic.title);
    },
    [notify]
  );

  const clearActiveDiagnostic = useCallback(() => {
    setActiveDiagnostic(null);
  }, []);

  const contextValue = useMemo<WorkbenchContextValue>(
    () => ({
      workspacePath,
      hasWorkspace,
      setWorkspacePath,
      requestOpenWorkspace,
      pendingWorkspaceOpen,
      resolvePendingWorkspaceOpen,
      openWorkspaceInNewWindow,
      openFileInNewWindow,
      standaloneFiles,
      hasStandaloneFiles,
      pendingPatch,
      setPendingPatch,
      pendingReview,
      setPendingReview,
      queuedOpenFiles,
      openCodeLocation,
      ackQueuedOpenFiles,
      openExternalFiles,
      removeStandaloneFile,
      clearStandaloneFiles,
      pickAndOpenFiles,
      closeWorkspace,
      pickWorkspace,
      recentWorkspaces,
      togglePinWorkspace,
      removeRecentWorkspace,
      launchpadOpen,
      setLaunchpadOpen,
      enterScratchpad,
      activeTab,
      setActiveTab,
      themePreset,
      setThemePreset,
      theme,
      toggleTheme,
      isTauri,
      gatewayStatus,
      refreshGatewayStatus,
      providers,
      refreshProviders,
      clis,
      refreshClis,
      acpAgents,
      refreshAcpAgents,
      acpOptionsMap,
      probingAcpId,
      probeAcpAgent,
      updateAcpOptionsCache,
      gitStatus,
      refreshGitStatus,
      checkpoints,
      refreshCheckpoints,
      createQuickCheckpoint,
      checkpointDrawerOpen,
      setCheckpointDrawerOpen,
      commandPaletteOpen,
      setCommandPaletteOpen,
      settingsOpen,
      settingsTab,
      openSettings,
      closeSettings,
      preferences,
      updatePreferences,
      resetPreferences,
      splashReplayNonce,
      splashCinematic,
      replayStartupSplash,
      splashFlying,
      setSplashFlying,
      activeEditorStatus,
      setActiveEditorStatus,
      modelHubOpen,
      modelHubTab,
      openModelHub,
      closeModelHub,
      pluginsHubOpen,
      pluginsHubTab,
      openPluginsHub,
      closePluginsHub,
      mcpServers,
      skills,
      plugins,
      refreshExtensions,
      sidebarOpen,
      setSidebarOpen,
      inspectorOpen,
      setInspectorOpen,
      bottomPanelOpen,
      bottomPanelTab,
      openBottomPanel,
      toggleBottomPanel,
      closeBottomPanel,
      runInTerminal,
      activeTerminalCount,
      setActiveTerminalCount,
      runningScripts,
      setRunningScripts,
      runLaunchScript,
      stopLaunchScript,
      stopAllLaunchScripts,
      focusLaunchScript,
      gitLogUnreadAlerts,
      clearGitLogAlerts,
      activeDiagnostic,
      handoffToAi,
      clearActiveDiagnostic,
      agentEditingPaths,
      markAgentEditing,
      clearAgentEditing,
      notify,
    }),
    [
      workspacePath,
      hasWorkspace,
      setWorkspacePath,
      requestOpenWorkspace,
      pendingWorkspaceOpen,
      resolvePendingWorkspaceOpen,
      openWorkspaceInNewWindow,
      openFileInNewWindow,
      standaloneFiles,
      hasStandaloneFiles,
      pendingPatch,
      pendingReview,
      queuedOpenFiles,
      openCodeLocation,
      ackQueuedOpenFiles,
      openExternalFiles,
      removeStandaloneFile,
      clearStandaloneFiles,
      pickAndOpenFiles,
      closeWorkspace,
      pickWorkspace,
      recentWorkspaces,
      togglePinWorkspace,
      removeRecentWorkspace,
      launchpadOpen,
      enterScratchpad,
      activeTab,
      setActiveTab,
      themePreset,
      setThemePreset,
      theme,
      toggleTheme,
      isTauri,
      gatewayStatus,
      refreshGatewayStatus,
      providers,
      refreshProviders,
      clis,
      refreshClis,
      acpAgents,
      refreshAcpAgents,
      acpOptionsMap,
      probingAcpId,
      probeAcpAgent,
      updateAcpOptionsCache,
      gitStatus,
      refreshGitStatus,
      checkpoints,
      refreshCheckpoints,
      createQuickCheckpoint,
      checkpointDrawerOpen,
      commandPaletteOpen,
      settingsOpen,
      settingsTab,
      openSettings,
      closeSettings,
      preferences,
      updatePreferences,
      resetPreferences,
      splashReplayNonce,
      splashCinematic,
      replayStartupSplash,
      splashFlying,
      activeEditorStatus,
      modelHubOpen,
      modelHubTab,
      openModelHub,
      closeModelHub,
      pluginsHubOpen,
      pluginsHubTab,
      openPluginsHub,
      closePluginsHub,
      mcpServers,
      skills,
      plugins,
      refreshExtensions,
      sidebarOpen,
      inspectorOpen,
      bottomPanelOpen,
      bottomPanelTab,
      openBottomPanel,
      toggleBottomPanel,
      closeBottomPanel,
      runInTerminal,
      activeTerminalCount,
      runningScripts,
      runLaunchScript,
      stopLaunchScript,
      stopAllLaunchScripts,
      focusLaunchScript,
      gitLogUnreadAlerts,
      clearGitLogAlerts,
      activeDiagnostic,
      handoffToAi,
      clearActiveDiagnostic,
      agentEditingPaths,
      markAgentEditing,
      clearAgentEditing,
      notify,
    ]
  );

  return (
    <WorkbenchContext.Provider value={contextValue}>
      {children}
    </WorkbenchContext.Provider>
  );
}

export function useWorkbench() {
  const ctx = useContext(WorkbenchContext);
  if (!ctx) throw new Error("useWorkbench must be used inside WorkbenchProvider");
  return ctx;
}
