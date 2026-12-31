import type { CodeLocation } from "@/lib/code-location";
import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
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
  DEFAULT_LANGUAGE_PREFERENCE,
  isValidLanguagePreference,
  resolveAppLanguage,
  setActiveLanguage,
  t,
  type LanguagePreference,
  type ResolvedAppLanguage,
} from "@/lib/i18n-core";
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
import {
  ALL_RAIL_MODULES,
  getRailModuleMeta,
  isTabEnabled,
  normalizeEnabledModules,
  workspaceToRailModule,
  type RailModuleId,
} from "@/lib/modules";
import { runViewTransition } from "@/lib/transitions";
import {
  normalizeRepoKey,
  pickInitialActiveRepo,
} from "@/components/workspaces/git-pro/multiRepo";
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
  type GitRepoSummary,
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
  type UpdateSettingsPatch,
  type UpdateSnapshotDto,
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

export type SettingsFocusSection = "modules" | null;

export interface PendingModuleTransition {
  id: number;
  removed: RailModuleId[];
  added: RailModuleId[];
  wasRailHidden: boolean;
}

import { useActiveEditorPath, setActiveEditorStatus as publishActiveEditorStatus, type ActiveEditorStatus } from "@/lib/editor-status-store";
export type { ActiveEditorStatus };

export interface WorkbenchPreferences {
  language: LanguagePreference;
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
  enabledModules: RailModuleId[];
}

export const DEFAULT_PREFERENCES: WorkbenchPreferences = {
  language: DEFAULT_LANGUAGE_PREFERENCE,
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
  enabledModules: [...ALL_RAIL_MODULES],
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
const KEY_ACTIVE_GIT_REPO = "rw.git.activeRepo.v1";
const KEY_GIT_REPO_EDITS = "rw.git.repoEdits.v1";

interface GitRepoEdits {
  added: string[];
  hidden: string[];
}

function readJsonMap<T>(key: string): Record<string, T> {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, T>) : {};
  } catch {
    return {};
  }
}

function writeJsonMap<T>(key: string, map: Record<string, T>) {
  try {
    localStorage.setItem(key, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

function getSavedActiveGitRepo(wsPath: string): string | null {
  if (!wsPath.trim()) return null;
  const map = readJsonMap<string>(KEY_ACTIVE_GIT_REPO);
  return map[normalizeRepoKey(wsPath)] ?? null;
}

function setSavedActiveGitRepo(wsPath: string, repoRoot: string) {
  if (!wsPath.trim()) return;
  const map = readJsonMap<string>(KEY_ACTIVE_GIT_REPO);
  const key = normalizeRepoKey(wsPath);
  if (repoRoot.trim()) {
    map[key] = repoRoot;
  } else {
    delete map[key];
  }
  writeJsonMap(KEY_ACTIVE_GIT_REPO, map);
}

function getSavedGitRepoEdits(wsPath: string): GitRepoEdits {
  if (!wsPath.trim()) return { added: [], hidden: [] };
  const map = readJsonMap<Partial<GitRepoEdits>>(KEY_GIT_REPO_EDITS);
  const entry = map[normalizeRepoKey(wsPath)];
  return {
    added: Array.isArray(entry?.added) ? entry.added.filter((p): p is string => typeof p === "string") : [],
    hidden: Array.isArray(entry?.hidden) ? entry.hidden.filter((p): p is string => typeof p === "string") : [],
  };
}

function setSavedGitRepoEdits(wsPath: string, edits: GitRepoEdits) {
  if (!wsPath.trim()) return;
  const map = readJsonMap<GitRepoEdits>(KEY_GIT_REPO_EDITS);
  const key = normalizeRepoKey(wsPath);
  if (edits.added.length === 0 && edits.hidden.length === 0) {
    delete map[key];
  } else {
    map[key] = edits;
  }
  writeJsonMap(KEY_GIT_REPO_EDITS, map);
}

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
      language: isValidLanguagePreference(parsed.language)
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
      enabledModules: normalizeEnabledModules(parsed.enabledModules),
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

function applyThemeToDocument(preset: ThemePresetId): ThemeMode {
  const meta = THEME_PRESETS.find((p) => p.id === preset) ?? THEME_PRESETS[0];
  document.documentElement.setAttribute("data-theme-preset", meta.id);
  document.documentElement.setAttribute("data-theme", meta.mode);
  return meta.mode;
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
  return "paper";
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
  setActiveTab: (tab: WorkspaceId, opts?: { autoEnable?: boolean }) => void;

  enabledModules: RailModuleId[];
  isSingleModuleMode: boolean;
  railHidden: boolean;
  toggleModuleEnabled: (id: RailModuleId, nextEnabled?: boolean) => void;
  enableAllModules: () => void;
  settingsSessionInitialModules: RailModuleId[];
  pendingModuleTransition: PendingModuleTransition | null;
  completeModuleTransition: (transitionId: number) => void;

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
  gitRepositories: GitRepoSummary[];
  gitReposScanning: boolean;
  activeGitRepoPath: string;
  hiddenGitRepoCount: number;
  totalGitChangesCount: number;
  totalGitConflictCount: number;
  refreshGitRepositories: () => Promise<GitRepoSummary[]>;
  selectGitRepo: (repoRoot: string) => void;
  addGitRepository: (inputPath?: string) => Promise<boolean>;
  hideGitRepository: (repoRoot: string) => void;
  restoreHiddenGitRepositories: () => void;
  refreshGitStatus: (opts?: { rescanRepos?: boolean }) => Promise<void>;
  checkpoints: ShadowCheckpointDto[];
  refreshCheckpoints: () => Promise<void>;
  createQuickCheckpoint: (label?: string) => Promise<void>;

  checkpointDrawerOpen: boolean;
  setCheckpointDrawerOpen: (open: boolean) => void;
  commandPaletteOpen: boolean;
  setCommandPaletteOpen: (open: boolean) => void;

  settingsOpen: boolean;
  settingsTab: SettingsTabId;
  settingsFocusSection: SettingsFocusSection;
  clearSettingsFocusSection: () => void;
  openSettings: (tab?: SettingsTabId, focusSection?: SettingsFocusSection) => void;
  closeSettings: () => void;
  preferences: WorkbenchPreferences;
  resolvedLanguage: ResolvedAppLanguage;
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

  updateSnapshot: UpdateSnapshotDto | null;
  checkForUpdates: (manual?: boolean) => Promise<UpdateSnapshotDto | null>;
  downloadUpdate: () => Promise<void>;
  cancelUpdateDownload: () => Promise<void>;
  installAndRestartUpdate: () => Promise<void>;
  skipUpdateVersion: (version: string | null) => Promise<void>;
  updateUpdaterSettings: (patch: UpdateSettingsPatch) => Promise<void>;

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

  const [preferences, setPreferences] = useState<WorkbenchPreferences>(() => loadPreferences());
  const [systemLanguageTick, setSystemLanguageTick] = useState(0);
  const resolvedLanguage = useMemo<ResolvedAppLanguage>(() => {
    void systemLanguageTick;
    return resolveAppLanguage(preferences.language);
  }, [preferences.language, systemLanguageTick]);
  setActiveLanguage(resolvedLanguage);

  useEffect(() => {
    const onLanguageChange = () => setSystemLanguageTick((n) => n + 1);
    window.addEventListener("languagechange", onLanguageChange);
    return () => window.removeEventListener("languagechange", onLanguageChange);
  }, []);
  const [settingsFocusSection, setSettingsFocusSection] = useState<SettingsFocusSection>(null);
  const [settingsSessionInitialModules, setSettingsSessionInitialModules] = useState<RailModuleId[]>(
    () => loadPreferences().enabledModules
  );
  const [pendingModuleTransition, setPendingModuleTransition] = useState<PendingModuleTransition | null>(null);
  const [vanishInProgress, setVanishInProgress] = useState(false);
  const prevSettingsOpenRef = useRef(false);
  const settingsSessionModulesRef = useRef<RailModuleId[]>(preferences.enabledModules);
  const moduleTransitionSeqRef = useRef(0);

  const [activeTab, setActiveTabState] = useState<WorkspaceId>(() => {
    const enabled = preferences.enabledModules;
    const params = new URLSearchParams(window.location.search);
    if (params.get("file") && enabled.includes("code")) return "code";
    const tab = params.get("tab") as WorkspaceId | null;
    if (tab && ["ai", "code", "git", "api", "ops", "db"].includes(tab) && isTabEnabled(tab, enabled)) {
      return tab;
    }
    return enabled[0] ?? "ai";
  });

  const [themePreset, setThemePresetState] = useState<ThemePresetId>(resolveInitialPreset);

  const [gatewayStatus, setGatewayStatus] = useState<GatewayStatusDto | null>(null);
  const [providers, setProviders] = useState<ProviderConfigDto[]>([]);
  const [clis, setClis] = useState<DetectedCliDto[]>([]);
  const [acpAgents, setAcpAgents] = useState<AcpAgentStatusDto[]>([]);
  const [acpOptionsMap, setAcpOptionsMap] = useState<Record<string, AcpAgentOptionsDto>>({});
  const [probingAcpId, setProbingAcpId] = useState<string | null>(null);
  const [gitStatus, setGitStatus] = useState<GitRepoStatus | null>(null);
  const [gitRepositories, setGitRepositories] = useState<GitRepoSummary[]>([]);
  const [gitReposScanning, setGitReposScanning] = useState<boolean>(false);
  const [activeGitRepoPath, setActiveGitRepoPath] = useState<string>("");
  const activeGitRepoPathRef = useRef<string>("");
  activeGitRepoPathRef.current = activeGitRepoPath;
  const [repoEditsVersion, setRepoEditsVersion] = useState(0);
  const [checkpoints, setCheckpoints] = useState<ShadowCheckpointDto[]>([]);

  const [checkpointDrawerOpen, setCheckpointDrawerOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>("appearance");
  const [splashReplayNonce, setSplashReplayNonce] = useState(0);
  const [splashCinematic, setSplashCinematic] = useState(false);
  const [splashFlying, setSplashFlying] = useState(false);
  const activeEditorPath = useActiveEditorPath();
  const setActiveEditorStatus = publishActiveEditorStatus;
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
  const extensionsReqSeqRef = useRef(0);
  const preferencesRef = useRef(preferences);
  preferencesRef.current = preferences;
  const themeMeta = THEME_PRESETS.find((p) => p.id === themePreset) ?? THEME_PRESETS[0];
  const theme: ThemeMode = themeMeta.mode;

  useLayoutEffect(() => {
    const mode = applyThemeToDocument(themePreset);
    try {
      localStorage.setItem(KEY_THEME_PRESET, themePreset);
    } catch {
      // ignore storage quota / privacy errors
    }
    window.dispatchEvent(
      new CustomEvent("riffwave:theme-applied", {
        detail: { preset: themePreset, mode },
      })
    );
  }, [themePreset, theme]);

  useEffect(() => {
    try {
      localStorage.setItem(KEY_RECENT, JSON.stringify(recentWorkspaces));
    } catch {
      // ignore
    }
  }, [recentWorkspaces]);

  const enabledModules = preferences.enabledModules;
  const isSingleModuleMode = enabledModules.length === 1;
  const railHidden = settingsOpen
    ? settingsSessionInitialModules.length <= 1
    : isSingleModuleMode &&
      !vanishInProgress &&
      !(pendingModuleTransition && pendingModuleTransition.removed.length > 0);

  const emitImmediateModuleAdd = useCallback(
    (addedId: RailModuleId, prevEnabled: readonly RailModuleId[]) => {
      if (prevEnabled.includes(addedId)) return;
      const nextId = ++moduleTransitionSeqRef.current;
      setVanishInProgress(true);
      setPendingModuleTransition({
        id: nextId,
        removed: [],
        added: [addedId],
        wasRailHidden: prevEnabled.length <= 1,
      });
    },
    []
  );

  const setActiveTab = useCallback(
    (tab: WorkspaceId, opts?: { autoEnable?: boolean }) => {
      const currentEnabled = preferencesRef.current.enabledModules;
      if (!isTabEnabled(tab, currentEnabled)) {
        const railId = workspaceToRailModule(tab);
        const meta = getRailModuleMeta(railId);
        const metaName = resolveAppLanguage(preferencesRef.current.language) === "en" ? meta.nameEn : meta.nameZh;
        if (opts?.autoEnable) {
          const nextEnabled = normalizeEnabledModules([...currentEnabled, railId]);
          setPreferences((prev) => ({ ...prev, enabledModules: nextEnabled }));
          emitImmediateModuleAdd(railId, currentEnabled);
          setActiveTabState(tab);
          setLaunchpadOpen(false);
          notify(
            "info",
            t(`已自动开启「${metaName}」`, `Enabled "${metaName}"`),
            t("可在设置中心随时调整显示的模块", "You can customize visible modules anytime in Settings")
          );
          return;
        }
        notify(
          "info",
          t(`「${metaName}」模块当前已隐藏`, `"${metaName}" is currently hidden`),
          t("点击右侧按钮立即重新开启并切换。", "Click the button to re-enable and switch now."),
          {
            action: {
              label: t("立即开启", "Enable Now"),
              run: () => {
                const latest = preferencesRef.current.enabledModules;
                const nextEnabled = normalizeEnabledModules([...latest, railId]);
                setPreferences((prev) => ({ ...prev, enabledModules: nextEnabled }));
                emitImmediateModuleAdd(railId, latest);
                setActiveTabState(tab);
                setLaunchpadOpen(false);
              },
            },
          }
        );
        return;
      }
      setActiveTabState(tab);
      setLaunchpadOpen(false);
    },
    [emitImmediateModuleAdd, notify]
  );

  const toggleModuleEnabled = useCallback((id: RailModuleId, nextEnabled?: boolean) => {
    const current = preferencesRef.current.enabledModules;
    const isOn = current.includes(id);
    const shouldEnable = nextEnabled !== undefined ? nextEnabled : !isOn;
    if (shouldEnable === isOn) return;

    if (shouldEnable) {
      const next = normalizeEnabledModules([...current, id]);
      setPreferences((prev) => ({ ...prev, enabledModules: next }));
      return;
    }

    if (current.length <= 1) return;
    const next = normalizeEnabledModules(current.filter((m) => m !== id));
    setPreferences((prev) => ({ ...prev, enabledModules: next }));
    setActiveTabState((cur) => (workspaceToRailModule(cur) === id ? next[0] : cur));
  }, []);

  const enableAllModules = useCallback(() => {
    setPreferences((prev) => ({ ...prev, enabledModules: [...ALL_RAIL_MODULES] }));
  }, []);

  const completeModuleTransition = useCallback((transitionId: number) => {
    setPendingModuleTransition((cur) => (cur && cur.id === transitionId ? null : cur));
    setVanishInProgress(false);
  }, []);

  // Guarantee activeTab always maps to an enabled module (e.g. after cross-window storage sync)
  useEffect(() => {
    if (!isTabEnabled(activeTab, enabledModules)) {
      setActiveTabState(enabledModules[0] ?? "ai");
    }
  }, [activeTab, enabledModules]);

  // Orchestrate module vanish VFX strictly AFTER Settings closes
  useEffect(() => {
    const wasOpen = prevSettingsOpenRef.current;
    prevSettingsOpenRef.current = settingsOpen;
    if (!wasOpen && settingsOpen) {
      const snap = [...preferencesRef.current.enabledModules];
      settingsSessionModulesRef.current = snap;
      setSettingsSessionInitialModules(snap);
      setPendingModuleTransition(null);
      setVanishInProgress(false);
    } else if (wasOpen && !settingsOpen) {
      const before = settingsSessionModulesRef.current;
      const after = preferencesRef.current.enabledModules;
      const removed = before.filter((id) => !after.includes(id));
      const added = after.filter((id) => !before.includes(id));
      if (removed.length > 0 || added.length > 0) {
        const nextId = ++moduleTransitionSeqRef.current;
        setVanishInProgress(true);
        setPendingModuleTransition({
          id: nextId,
          removed,
          added,
          wasRailHidden: before.length <= 1 && after.length > 1,
        });
      }
    }
  }, [settingsOpen]);

  const themePresetRef = useRef(themePreset);
  themePresetRef.current = themePreset;

  const setThemePreset = useCallback((preset: ThemePresetId) => {
    runViewTransition(() => {
      const mode = applyThemeToDocument(preset);
      try {
        flushSync(() => {
          setThemePresetState(preset);
        });
      } catch {
        setThemePresetState(preset);
      }
      window.dispatchEvent(
        new CustomEvent("riffwave:theme-applied", {
          detail: { preset, mode },
        })
      );
    }, { kind: "theme" });
  }, []);

  const toggleTheme = useCallback(() => {
    const current = THEME_PRESETS.find((p) => p.id === themePresetRef.current);
    const next: ThemePresetId = current?.mode === "dark" ? "paper" : "obsidian";
    setThemePreset(next);
  }, [setThemePreset]);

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
        setPendingReview(null);
      }
      setWorkspacePathState(trimmed);
      setLaunchpadOpen(false);
      try {
        localStorage.setItem(KEY_WORKSPACE, trimmed);
      } catch {
        // ignore storage errors
      }
      recordRecentWorkspace(trimmed);
      if (!opts?.silent) {
        notify("success", t("已打开项目工作区", "Workspace opened"), trimmed);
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
        notify("error", t("打开新窗口失败", "Failed to open new window"), err instanceof Error ? err.message : String(err));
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
        notify("error", t("在新窗口打开文件失败", "Failed to open file in new window"), err instanceof Error ? err.message : String(err));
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
      if (!preferencesRef.current.enabledModules.includes("code")) {
        const prevEnabled = preferencesRef.current.enabledModules;
        const nextEnabled = normalizeEnabledModules([...prevEnabled, "code"]);
        setPreferences((prev) => ({ ...prev, enabledModules: nextEnabled }));
        emitImmediateModuleAdd("code", prevEnabled);
      }
      setLaunchpadOpen(false);
      setActiveTabState("code");

      if (opts?.notifyOpened) {
        if (rawAbsoluteList.length === 1) {
          const firstAbs = rawAbsoluteList[0];
          notify("success", t("已打开文件", "File opened"), getPathBasename(firstAbs), {
            action: {
              label: t("在新窗口打开", "Open in New Window"),
              run: () => void openFileInNewWindow(firstAbs),
            },
          });
        } else {
          notify(
            "success",
            t(`已打开 ${rawAbsoluteList.length} 个文件`, `Opened ${rawAbsoluteList.length} files`),
            rawAbsoluteList.map(getPathBasename).join(t("、", ", "))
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
    setActiveTab("code", { autoEnable: true });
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
      notify("error", t("打开文件失败", "Failed to open file"), err instanceof Error ? err.message : String(err));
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
    setGitRepositories([]);
    setGitReposScanning(false);
    setActiveGitRepoPath("");
    activeGitRepoPathRef.current = "";
    setCheckpoints([]);
    setLaunchpadOpen(true);
  }, []);

  const enterScratchpad = useCallback(() => {
    const enabled = preferencesRef.current.enabledModules;
    setActiveTabState(enabled.includes("ai") ? "ai" : (enabled[0] ?? "ai"));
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
        notify("warn", t("探测 ACP 模型列表失败", "Failed to probe ACP models"), err instanceof Error ? err.message : String(err));
        return null;
      } finally {
        setProbingAcpId((cur) => (cur === agentId ? null : cur));
      }
    },
    [notify]
  );

  const statusRequest = useRef(0);
  const lastGitStatusSigRef = useRef<string>("");
  const gitAutoRefreshInFlightRef = useRef(false);
  const discoverRequest = useRef(0);
  const checkpointRequest = useRef(0);

  const hiddenGitRepoCount = useMemo(() => {
    void repoEditsVersion;
    return getSavedGitRepoEdits(workspacePath).hidden.length;
  }, [workspacePath, repoEditsVersion]);

  const totalGitChangesCount = useMemo(() => {
    if (gitRepositories.length > 0) {
      return gitRepositories.reduce((sum, r) => sum + (r.changeCount || 0), 0);
    }
    return gitStatus?.files.length ?? 0;
  }, [gitRepositories, gitStatus]);

  const totalGitConflictCount = useMemo(() => {
    if (gitRepositories.length > 0) {
      return gitRepositories.reduce((sum, r) => sum + (r.conflictCount || 0), 0);
    }
    return gitStatus?.conflictCount ?? 0;
  }, [gitRepositories, gitStatus]);

  const fetchCheckpointsForRepo = useCallback(
    async (targetRepo: string, wsSnapshot: string) => {
      if (workspacePathRef.current !== wsSnapshot) return;
      const request = ++checkpointRequest.current;
      if (!targetRepo.trim()) {
        setCheckpoints([]);
        return;
      }
      try {
        const list = await riffwaveApi.gitListCheckpoints(targetRepo);
        if (
          request === checkpointRequest.current &&
          workspacePathRef.current === wsSnapshot &&
          (!activeGitRepoPathRef.current ||
            normalizeRepoKey(activeGitRepoPathRef.current) === normalizeRepoKey(targetRepo))
        ) {
          setCheckpoints(list);
        }
      } catch {
        if (request === checkpointRequest.current && workspacePathRef.current === wsSnapshot) {
          setCheckpoints([]);
        }
      }
    },
    []
  );

  const fetchStatusForRepo = useCallback(
    async (targetRepo: string, wsSnapshot: string) => {
      if (workspacePathRef.current !== wsSnapshot) return;
      const request = ++statusRequest.current;
      if (!targetRepo.trim()) {
        setGitStatus(null);
        return;
      }
      try {
        const status = await riffwaveApi.gitStatus(targetRepo);
        if (
          request !== statusRequest.current ||
          workspacePathRef.current !== wsSnapshot ||
          (activeGitRepoPathRef.current &&
            normalizeRepoKey(activeGitRepoPathRef.current) !== normalizeRepoKey(targetRepo))
        ) {
          return;
        }
        const nextSig = status
          ? [
              status.repoRoot,
              status.branch,
              status.detached ? "1" : "0",
              status.upstream ?? "",
              status.ahead,
              status.behind,
              status.conflictCount,
              status.headMessage ?? "",
              status.files
                .map(
                  (f) =>
                    `${f.path}|${f.stagedStatus ?? ""}|${f.unstagedStatus ?? ""}|${f.isUntracked ? "1" : "0"}|${f.isConflicted ? "1" : "0"}`
                )
                .join(";"),
            ].join("::")
          : "null";
        if (nextSig === lastGitStatusSigRef.current) {
          return;
        }
        lastGitStatusSigRef.current = nextSig;
        setGitStatus(status);
        if (status) {
          const targetKey = normalizeRepoKey(targetRepo);
          setGitRepositories((prev) =>
            prev.map((r) => {
              if (normalizeRepoKey(r.repoRoot) !== targetKey) return r;
              const stagedCount = status.files.filter((f) => Boolean(f.stagedStatus)).length;
              const unstagedCount = status.files.filter((f) => Boolean(f.unstagedStatus)).length;
              const untrackedCount = status.files.filter((f) => f.isUntracked).length;
              return {
                ...r,
                branch: status.branch,
                detached: status.detached,
                upstream: status.upstream,
                ahead: status.ahead,
                behind: status.behind,
                stagedCount,
                unstagedCount,
                untrackedCount,
                conflictCount: status.conflictCount,
                changeCount: status.files.length,
                files: status.files,
              };
            })
          );
          if (status.branch) {
            setRecentWorkspaces((prev) =>
              prev.map((w) => (w.path === wsSnapshot ? { ...w, branch: status.branch } : w))
            );
          }
        }
      } catch {
        if (request === statusRequest.current && workspacePathRef.current === wsSnapshot) {
          setGitStatus(null);
        }
      }
    },
    []
  );

  const refreshGitRepositories = useCallback(async (): Promise<GitRepoSummary[]> => {
    const wsSnapshot = workspacePath;
    if (workspacePathRef.current !== wsSnapshot) return [];
    const request = ++discoverRequest.current;
    if (!wsSnapshot.trim()) {
      setGitRepositories([]);
      setGitReposScanning(false);
      setActiveGitRepoPath("");
      activeGitRepoPathRef.current = "";
      setGitStatus(null);
      setCheckpoints([]);
      return [];
    }

    setGitReposScanning(true);
    try {
      const edits = getSavedGitRepoEdits(wsSnapshot);
      const repos = await riffwaveApi.gitDiscoverRepos(wsSnapshot, {
        extraPaths: edits.added,
        ignoredPaths: edits.hidden,
      });
      if (request !== discoverRequest.current || workspacePathRef.current !== wsSnapshot) {
        return [];
      }
      setGitRepositories(repos);
      const preferred = activeGitRepoPathRef.current || getSavedActiveGitRepo(wsSnapshot);
      const nextActive = pickInitialActiveRepo(repos, preferred);
      setActiveGitRepoPath(nextActive);
      activeGitRepoPathRef.current = nextActive;
      if (nextActive) {
        setSavedActiveGitRepo(wsSnapshot, nextActive);
        void fetchStatusForRepo(nextActive, wsSnapshot);
        void fetchCheckpointsForRepo(nextActive, wsSnapshot);
      } else {
        setGitStatus(null);
        setCheckpoints([]);
      }
      return repos;
    } catch {
      if (request === discoverRequest.current && workspacePathRef.current === wsSnapshot) {
        setGitRepositories([]);
        void fetchStatusForRepo(wsSnapshot, wsSnapshot);
      }
      return [];
    } finally {
      if (request === discoverRequest.current && workspacePathRef.current === wsSnapshot) {
        setGitReposScanning(false);
      }
    }
  }, [workspacePath, fetchCheckpointsForRepo, fetchStatusForRepo]);

  const selectGitRepo = useCallback(
    (repoRoot: string) => {
      const trimmed = repoRoot.trim();
      if (!trimmed || !workspacePath.trim()) return;
      if (normalizeRepoKey(activeGitRepoPathRef.current) === normalizeRepoKey(trimmed)) {
        void fetchStatusForRepo(trimmed, workspacePath);
        return;
      }
      setActiveGitRepoPath(trimmed);
      activeGitRepoPathRef.current = trimmed;
      setSavedActiveGitRepo(workspacePath, trimmed);
      lastGitStatusSigRef.current = "";
      setGitStatus(null);
      void fetchStatusForRepo(trimmed, workspacePath);
      void fetchCheckpointsForRepo(trimmed, workspacePath);
    },
    [workspacePath, fetchCheckpointsForRepo, fetchStatusForRepo]
  );

  const addGitRepository = useCallback(
    async (inputPath?: string): Promise<boolean> => {
      if (!workspacePath.trim()) return false;
      try {
        const chosen = inputPath?.trim() || (await riffwaveApi.pickGitRepoFolder(workspacePath));
        if (!chosen) return false;
        const resolved = await riffwaveApi.gitResolveRepoRoot(chosen);
        if (!resolved) {
          notify(
            "warn",
            t("所选目录不是 Git 仓库", "Selected folder is not a Git repository"),
            t("请选择包含 .git 目录或文件的仓库路径。", "Choose a folder containing a .git directory or file.")
          );
          return false;
        }
        const resolvedKey = normalizeRepoKey(resolved);
        const edits = getSavedGitRepoEdits(workspacePath);
        const nextHidden = edits.hidden.filter((p) => normalizeRepoKey(p) !== resolvedKey);
        const nextAdded = edits.added.some((p) => normalizeRepoKey(p) === resolvedKey)
          ? edits.added
          : [...edits.added, resolved];
        setSavedGitRepoEdits(workspacePath, { added: nextAdded, hidden: nextHidden });
        setRepoEditsVersion((v) => v + 1);
        setActiveGitRepoPath(resolved);
        activeGitRepoPathRef.current = resolved;
        setSavedActiveGitRepo(workspacePath, resolved);
        await refreshGitRepositories();
        notify("success", t("已添加 Git 仓库", "Git repository added"), getPathBasename(resolved) || resolved);
        return true;
      } catch (err) {
        notify("error", t("添加 Git 仓库失败", "Failed to add Git repository"), err instanceof Error ? err.message : String(err));
        return false;
      }
    },
    [workspacePath, notify, refreshGitRepositories]
  );

  const hideGitRepository = useCallback(
    (repoRoot: string) => {
      if (!workspacePath.trim() || !repoRoot.trim()) return;
      const targetKey = normalizeRepoKey(repoRoot);
      const edits = getSavedGitRepoEdits(workspacePath);
      const nextAdded = edits.added.filter((p) => normalizeRepoKey(p) !== targetKey);
      const nextHidden = edits.hidden.some((p) => normalizeRepoKey(p) === targetKey)
        ? edits.hidden
        : [...edits.hidden, repoRoot];
      setSavedGitRepoEdits(workspacePath, { added: nextAdded, hidden: nextHidden });
      setRepoEditsVersion((v) => v + 1);
      if (normalizeRepoKey(activeGitRepoPathRef.current) === targetKey) {
        setActiveGitRepoPath("");
        activeGitRepoPathRef.current = "";
        setSavedActiveGitRepo(workspacePath, "");
      }
      void refreshGitRepositories();
    },
    [workspacePath, refreshGitRepositories]
  );

  const restoreHiddenGitRepositories = useCallback(() => {
    if (!workspacePath.trim()) return;
    const edits = getSavedGitRepoEdits(workspacePath);
    if (edits.hidden.length === 0) return;
    setSavedGitRepoEdits(workspacePath, { added: edits.added, hidden: [] });
    setRepoEditsVersion((v) => v + 1);
    void refreshGitRepositories();
  }, [workspacePath, refreshGitRepositories]);

  const refreshGitStatus = useCallback(
    async (opts?: { rescanRepos?: boolean }) => {
      if (workspacePathRef.current !== workspacePath) return;
      if (!workspacePath.trim()) {
        setGitStatus(null);
        setGitRepositories([]);
        setActiveGitRepoPath("");
        activeGitRepoPathRef.current = "";
        return;
      }
      if (opts?.rescanRepos || gitRepositories.length === 0) {
        await refreshGitRepositories();
        return;
      }
      const target = activeGitRepoPathRef.current || gitStatus?.repoRoot || workspacePath;
      await Promise.all([
        fetchStatusForRepo(target, workspacePath),
        (async () => {
          const request = ++discoverRequest.current;
          const edits = getSavedGitRepoEdits(workspacePath);
          try {
            const repos = await riffwaveApi.gitDiscoverRepos(workspacePath, {
              extraPaths: edits.added,
              ignoredPaths: edits.hidden,
            });
            if (request === discoverRequest.current && workspacePathRef.current === workspacePath) {
              setGitRepositories(repos);
            }
          } catch {
            // keep existing list
          }
        })(),
      ]);
    },
    [workspacePath, gitRepositories.length, gitStatus?.repoRoot, refreshGitRepositories, fetchStatusForRepo]
  );

  const refreshCheckpoints = useCallback(async () => {
    const target = activeGitRepoPathRef.current || gitStatus?.repoRoot || workspacePath;
    await fetchCheckpointsForRepo(target, workspacePath);
  }, [workspacePath, gitStatus?.repoRoot, fetchCheckpointsForRepo]);

  const refreshExtensions = useCallback(async () => {
    const reqSeq = ++extensionsReqSeqRef.current;
    const ws = workspacePath.trim() || undefined;
    const [mList, sList, pList] = await Promise.all([
      riffwaveApi.listMcpServers(ws).catch(() => []),
      riffwaveApi.listSkills(ws).catch(() => []),
      riffwaveApi.listPlugins(ws).catch(() => []),
    ]);
    if (reqSeq !== extensionsReqSeqRef.current) return;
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
    lastGitStatusSigRef.current = "";
    setGitStatus(null);
    setGitRepositories([]);
    setActiveGitRepoPath("");
    activeGitRepoPathRef.current = "";
    setCheckpoints([]);
    void refreshGitRepositories();
    void refreshExtensions();
  }, [workspacePath, refreshGitRepositories, refreshExtensions]);

  // Auto-refresh active Git repository status on window focus, visibility restore, and gentle 4s polling while focused
  useEffect(() => {
    if (!isTauri || !workspacePath.trim()) return;
    const wsSnapshot = workspacePath;
    let focusDebounce: number | null = null;

    const triggerSilentRefresh = () => {
      if (gitAutoRefreshInFlightRef.current) return;
      if (workspacePathRef.current !== wsSnapshot) return;
      const target = activeGitRepoPathRef.current || wsSnapshot;
      if (!target.trim()) return;
      gitAutoRefreshInFlightRef.current = true;
      void fetchStatusForRepo(target, wsSnapshot).finally(() => {
        gitAutoRefreshInFlightRef.current = false;
      });
    };

    const scheduleFocusRefresh = () => {
      if (document.hidden) return;
      if (focusDebounce !== null) window.clearTimeout(focusDebounce);
      focusDebounce = window.setTimeout(() => {
        focusDebounce = null;
        triggerSilentRefresh();
      }, 250);
    };

    const onVisibility = () => {
      if (!document.hidden) scheduleFocusRefresh();
    };

    window.addEventListener("focus", scheduleFocusRefresh);
    document.addEventListener("visibilitychange", onVisibility);

    const intervalId = window.setInterval(() => {
      if (!document.hidden && document.hasFocus()) {
        triggerSilentRefresh();
      }
    }, 4000);

    return () => {
      if (focusDebounce !== null) window.clearTimeout(focusDebounce);
      window.removeEventListener("focus", scheduleFocusRefresh);
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearInterval(intervalId);
    };
  }, [isTauri, workspacePath, fetchStatusForRepo]);

  useEffect(() => {
    try {
      localStorage.setItem(KEY_PREFS, JSON.stringify(preferences));
    } catch {
      // ignore
    }
    setActiveLanguage(resolvedLanguage);
    if (typeof document !== "undefined") {
      document.documentElement.lang = resolvedLanguage;
      document.title =
        resolvedLanguage === "en"
          ? "RiffWave — AI-Native Desktop Dev Workbench"
          : "RiffWave — AI 原生桌面开发工作台";
      window.dispatchEvent(
        new CustomEvent("riffwave:language-applied", {
          detail: { language: resolvedLanguage },
        })
      );
    }
    applyAppearancePreferences(preferences);
    void applyAppIcon(preferences.appIcon);
    if (isTauriRuntime()) {
      void riffwaveApi.setTrayLanguage(resolvedLanguage).catch(() => undefined);
      void riffwaveApi.setStartupSplash(preferences.startupSplashEnabled).catch(() => undefined);
    }
  }, [preferences, resolvedLanguage]);

  const openSettings = useCallback(
    (tab: SettingsTabId = "appearance", focusSection: SettingsFocusSection = null) => {
      setSettingsTab(tab);
      setSettingsFocusSection(focusSection);
      setSettingsOpen(true);
    },
    []
  );

  const clearSettingsFocusSection = useCallback(() => {
    setSettingsFocusSection(null);
  }, []);

  const closeSettings = useCallback(() => {
    setSettingsFocusSection(null);
    setSettingsOpen(false);
  }, []);

  // ==================== In-App Updater State & Lifecycle ====================
  const [updateSnapshot, setUpdateSnapshot] = useState<UpdateSnapshotDto | null>(null);
  const notifiedUpdateVersionRef = useRef<string | null>(null);

  const checkForUpdates = useCallback(
    async (manual = true): Promise<UpdateSnapshotDto | null> => {
      try {
        const snap = await riffwaveApi.updaterCheck(manual);
        setUpdateSnapshot(snap);
        if (manual) {
          if (snap.phase === "up_to_date") {
            notify(
              "success",
              t("当前已是最新版本", "You're up to date"),
              `v${snap.currentVersion}`
            );
          } else if (snap.phase === "available" && snap.availableRelease) {
            notify(
              "info",
              t(
                `发现新版本 v${snap.availableRelease.version}`,
                `New version v${snap.availableRelease.version} available`
              ),
              t(
                "前往「关于与更新」即可查看说明并下载升级。",
                "Open About & Updates to download and install."
              ),
              {
                action: {
                  label: t("查看更新", "View Update"),
                  run: () => openSettings("about"),
                },
              }
            );
          } else if (snap.phase === "error" && snap.error) {
            notify(
              "warn",
              t("检查更新失败", "Update check failed"),
              snap.error
            );
          }
        }
        return snap;
      } catch (err) {
        if (manual) {
          notify(
            "error",
            t("检查更新失败", "Update check failed"),
            err instanceof Error ? err.message : String(err)
          );
        }
        return null;
      }
    },
    [notify, openSettings]
  );

  const downloadUpdate = useCallback(async () => {
    try {
      const snap = await riffwaveApi.updaterDownload();
      setUpdateSnapshot(snap);
      if (snap.phase === "ready" && snap.availableRelease) {
        notify(
          "success",
          t(
            `v${snap.availableRelease.version} 下载并校验完成`,
            `v${snap.availableRelease.version} is ready to install`
          ),
          t(
            "保存当前工作后，点击「立即安装并重启」即可升级。",
            "Click Install & Restart when ready."
          ),
          {
            action: {
              label: t("立即升级", "Install Now"),
              run: () => openSettings("about"),
            },
          }
        );
      } else if (snap.phase === "error" && snap.error) {
        notify(
          "error",
          t("下载更新失败", "Download failed"),
          snap.error
        );
      }
    } catch (err) {
      notify(
        "error",
        t("下载更新失败", "Download failed"),
        err instanceof Error ? err.message : String(err)
      );
    }
  }, [notify, openSettings]);

  const cancelUpdateDownload = useCallback(async () => {
    try {
      const snap = await riffwaveApi.updaterCancelDownload();
      setUpdateSnapshot(snap);
    } catch {
      // ignore
    }
  }, []);

  const installAndRestartUpdate = useCallback(async () => {
    try {
      await riffwaveApi.updaterInstallAndRestart();
    } catch (err) {
      notify(
        "error",
        t("启动升级失败", "Failed to launch updater"),
        err instanceof Error ? err.message : String(err)
      );
    }
  }, [notify]);

  const skipUpdateVersion = useCallback(async (version: string | null) => {
    try {
      const snap = await riffwaveApi.updaterUpdateSettings({ skippedVersion: version });
      setUpdateSnapshot(snap);
    } catch {
      // ignore
    }
  }, []);

  const updateUpdaterSettings = useCallback(async (patch: UpdateSettingsPatch) => {
    try {
      const snap = await riffwaveApi.updaterUpdateSettings(patch);
      setUpdateSnapshot(snap);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    let active = true;
    let autoTimer: number | undefined;
    void riffwaveApi
      .updaterGetState()
      .then((snap) => {
        if (!active) return;
        setUpdateSnapshot(snap);
        if (snap.lastInstallError) {
          notify(
            "error",
            t("上次自动升级未完成", "Previous update did not finish"),
            snap.lastInstallError
          );
        }
        if (isTauri && snap.settings.autoCheck) {
          const lastMs = snap.settings.lastCheckedAt
            ? Date.parse(snap.settings.lastCheckedAt)
            : 0;
          const intervalMs = Math.max(1, snap.settings.checkIntervalHours || 12) * 3600 * 1000;
          if (!Number.isFinite(lastMs) || Date.now() - lastMs >= intervalMs) {
            autoTimer = window.setTimeout(() => {
              if (!active) return;
              void riffwaveApi
                .updaterCheck(false)
                .then((next) => {
                  if (!active) return;
                  setUpdateSnapshot(next);
                  const foundVer = next.availableRelease?.version;
                  if (
                    next.phase === "available" &&
                    foundVer &&
                    foundVer !== next.settings.skippedVersion &&
                    notifiedUpdateVersionRef.current !== foundVer
                  ) {
                    notifiedUpdateVersionRef.current = foundVer;
                    notify(
                      "info",
                      t(`发现 RiffWave 新版本 v${foundVer}`, `RiffWave v${foundVer} is available`),
                      t("点击查看更新日志并一键升级。", "Click to view release notes and upgrade."),
                      {
                        action: {
                          label: t("查看更新", "View Update"),
                          run: () => openSettings("about"),
                        },
                      }
                    );
                  }
                })
                .catch(() => undefined);
            }, 6000);
          }
        }
      })
      .catch(() => undefined);

    if (!isTauri) {
      return () => {
        active = false;
        if (autoTimer !== undefined) window.clearTimeout(autoTimer);
      };
    }

    let unlistenStatus: (() => void) | undefined;
    let unlistenOpen: (() => void) | undefined;
    void listen<UpdateSnapshotDto>("riffwave:update-status", (ev) => {
      if (active) setUpdateSnapshot(ev.payload);
    }).then((fn) => {
      if (active) unlistenStatus = fn;
      else fn();
    });
    void listen("riffwave:open-updates", () => {
      if (!active) return;
      openSettings("about");
      void checkForUpdates(true);
    }).then((fn) => {
      if (active) unlistenOpen = fn;
      else fn();
    });

    return () => {
      active = false;
      if (autoTimer !== undefined) window.clearTimeout(autoTimer);
      unlistenStatus?.();
      unlistenOpen?.();
    };
  }, [checkForUpdates, isTauri, notify, openSettings]);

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
      subscribeAction("workbench.settings", () => {
        openSettings("appearance");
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
        openModelHub("providers");
      }),
      subscribeAction("workbench.navAi", () => setActiveTab("ai")),
      subscribeAction("workbench.navCode", () => setActiveTab("code")),
      subscribeAction("workbench.navGit", () => setActiveTab("git")),
      subscribeAction("workbench.navApi", () => setActiveTab("api")),
      subscribeAction("workbench.navOps", () => setActiveTab("ops")),
      subscribeAction("workbench.navDb", () => setActiveTab("db")),
    ];
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [openModelHub, setActiveTab, subscribeAction, toggleBottomPanel]);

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
      !ws && activeEditorPath
        ? getPathBasename(activeEditorPath)
        : !ws && standaloneFiles.length > 0
          ? getPathBasename(standaloneFiles[0])
          : null;
    void riffwaveApi
      .reportWindowWorkspace(ws || null, standaloneName)
      .catch(() => undefined);
  }, [workspacePath, activeEditorPath, standaloneFiles]);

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
      notify("error", t("打开文件夹失败", "Failed to open folder"), String(err));
      return false;
    }
  }, [notify, requestOpenWorkspace]);

  const createQuickCheckpoint = useCallback(
    async (label?: string) => {
      const targetRepo = activeGitRepoPathRef.current || gitStatus?.repoRoot || workspacePath;
      if (!targetRepo.trim()) {
        notify(
          "warn",
          t("当前未打开本地项目", "No local project open"),
          t(
            "请先在项目启动台打开本地 Git 项目后再创建安全存档。",
            "Open a local Git project from the Launchpad before creating a checkpoint."
          )
        );
        return;
      }
      try {
        const created = await riffwaveApi.gitCreateCheckpoint(
          targetRepo,
          label || t(`安全存档 (${new Date().toLocaleTimeString()})`, `Checkpoint (${new Date().toLocaleTimeString()})`)
        );
        setCheckpoints((prev) => [created, ...prev]);
        notify(
          "success",
          t("Shadow Checkpoint 已保存", "Shadow Checkpoint saved"),
          `${created.label} · ${t("零污染 Git 提交历史", "Zero Git history pollution")}`
        );
      } catch (err) {
        notify("error", t("创建安全存档失败", "Failed to create checkpoint"), err instanceof Error ? err.message : String(err));
      }
    },
    [notify, workspacePath, gitStatus?.repoRoot]
  );

  const handoffToAi = useCallback(
    (diagnostic: DiagnosticContext) => {
      setActiveDiagnostic(diagnostic);
      void riffwaveApi.pushDiagnostic(diagnostic).catch(() => undefined);
      if (!preferencesRef.current.enabledModules.includes("ai")) {
        const prevEnabled = preferencesRef.current.enabledModules;
        const nextEnabled = normalizeEnabledModules([...prevEnabled, "ai"]);
        setPreferences((prev) => ({ ...prev, enabledModules: nextEnabled }));
        emitImmediateModuleAdd("ai", prevEnabled);
      }
      setLaunchpadOpen(false);
      setActiveTabState("ai");
      notify("info", t("诊断上下文已移交 AI Studio", "Diagnostic context sent to AI Studio"), diagnostic.title);
    },
    [emitImmediateModuleAdd, notify]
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
      enabledModules,
      isSingleModuleMode,
      railHidden,
      toggleModuleEnabled,
      enableAllModules,
      settingsSessionInitialModules,
      pendingModuleTransition,
      completeModuleTransition,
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
      gitRepositories,
      gitReposScanning,
      activeGitRepoPath,
      hiddenGitRepoCount,
      totalGitChangesCount,
      totalGitConflictCount,
      refreshGitRepositories,
      selectGitRepo,
      addGitRepository,
      hideGitRepository,
      restoreHiddenGitRepositories,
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
      settingsFocusSection,
      clearSettingsFocusSection,
      openSettings,
      closeSettings,
      preferences,
      resolvedLanguage,
      updatePreferences,
      resetPreferences,
      splashReplayNonce,
      splashCinematic,
      replayStartupSplash,
      splashFlying,
      setSplashFlying,
      activeEditorStatus: null,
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
      updateSnapshot,
      checkForUpdates,
      downloadUpdate,
      cancelUpdateDownload,
      installAndRestartUpdate,
      skipUpdateVersion,
      updateUpdaterSettings,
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
      enabledModules,
      isSingleModuleMode,
      railHidden,
      toggleModuleEnabled,
      enableAllModules,
      settingsSessionInitialModules,
      pendingModuleTransition,
      completeModuleTransition,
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
      gitRepositories,
      gitReposScanning,
      activeGitRepoPath,
      hiddenGitRepoCount,
      totalGitChangesCount,
      totalGitConflictCount,
      refreshGitRepositories,
      selectGitRepo,
      addGitRepository,
      hideGitRepository,
      restoreHiddenGitRepositories,
      refreshGitStatus,
      checkpoints,
      refreshCheckpoints,
      createQuickCheckpoint,
      checkpointDrawerOpen,
      commandPaletteOpen,
      settingsOpen,
      settingsTab,
      settingsFocusSection,
      clearSettingsFocusSection,
      openSettings,
      closeSettings,
      preferences,
      resolvedLanguage,
      updatePreferences,
      resetPreferences,
      splashReplayNonce,
      splashCinematic,
      replayStartupSplash,
      splashFlying,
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
      updateSnapshot,
      checkForUpdates,
      downloadUpdate,
      cancelUpdateDownload,
      installAndRestartUpdate,
      skipUpdateVersion,
      updateUpdaterSettings,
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
