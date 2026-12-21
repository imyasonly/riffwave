import React, { createContext, useCallback, useContext, useEffect, useState } from "react";
import { DEFAULT_WORKSPACE_PATH } from "@/lib/mock-data";
import { isTauriRuntime, riffwaveApi } from "@/lib/riffwave-api";
import type {
  DiagnosticContext,
  GatewayStatusDto,
  GitRepoStatus,
  ShadowCheckpointDto,
  ThemeMode,
  WorkbenchMode,
  WorkspaceId,
} from "@/types/riffwave";

export interface ToastNotice {
  id: string;
  tone: "info" | "success" | "warn" | "error";
  title: string;
  detail?: string;
}

interface WorkbenchContextValue {
  workspacePath: string;
  setWorkspacePath: (path: string) => void;
  pickWorkspace: () => Promise<void>;
  activeTab: WorkspaceId;
  setActiveTab: (tab: WorkspaceId) => void;
  mode: WorkbenchMode;
  setMode: (mode: WorkbenchMode) => void;
  theme: ThemeMode;
  toggleTheme: () => void;
  isTauri: boolean;
  gatewayStatus: GatewayStatusDto | null;
  refreshGatewayStatus: () => Promise<void>;
  gitStatus: GitRepoStatus | null;
  refreshGitStatus: () => Promise<void>;
  checkpoints: ShadowCheckpointDto[];
  refreshCheckpoints: () => Promise<void>;
  createQuickCheckpoint: (label?: string) => Promise<void>;
  checkpointDrawerOpen: boolean;
  setCheckpointDrawerOpen: (open: boolean) => void;
  commandPaletteOpen: boolean;
  setCommandPaletteOpen: (open: boolean) => void;
  activeDiagnostic: DiagnosticContext | null;
  handoffToAi: (diagnostic: DiagnosticContext) => void;
  clearActiveDiagnostic: () => void;
  toasts: ToastNotice[];
  notify: (tone: ToastNotice["tone"], title: string, detail?: string) => void;
  dismissToast: (id: string) => void;
}

const WorkbenchContext = createContext<WorkbenchContextValue | null>(null);

export function WorkbenchProvider({ children }: { children: React.ReactNode }) {
  const [workspacePath, setWorkspacePathState] = useState<string>(() => {
    return localStorage.getItem("rw.workspace") || DEFAULT_WORKSPACE_PATH;
  });
  const [activeTab, setActiveTab] = useState<WorkspaceId>(() => {
    const params = new URLSearchParams(window.location.search);
    const tab = params.get("tab") as WorkspaceId | null;
    if (tab && ["ai", "code", "git", "api", "ops"].includes(tab)) return tab;
    return "ai";
  });
  const [mode, setMode] = useState<WorkbenchMode>(() => {
    const params = new URLSearchParams(window.location.search);
    const qMode = params.get("mode");
    if (qMode === "vibe" || qMode === "pro") return qMode;
    return (localStorage.getItem("rw.mode") as WorkbenchMode) || "pro";
  });
  const [theme, setTheme] = useState<ThemeMode>(() => {
    const params = new URLSearchParams(window.location.search);
    const qTheme = params.get("theme");
    if (qTheme === "light" || qTheme === "dark") return qTheme;
    return (localStorage.getItem("rw.theme") as ThemeMode) || "dark";
  });

  const [gatewayStatus, setGatewayStatus] = useState<GatewayStatusDto | null>(null);
  const [gitStatus, setGitStatus] = useState<GitRepoStatus | null>(null);
  const [checkpoints, setCheckpoints] = useState<ShadowCheckpointDto[]>([]);
  const [checkpointDrawerOpen, setCheckpointDrawerOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [activeDiagnostic, setActiveDiagnostic] = useState<DiagnosticContext | null>(null);
  const [toasts, setToasts] = useState<ToastNotice[]>([]);

  const isTauri = isTauriRuntime();

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("rw.theme", theme);
  }, [theme]);

  useEffect(() => {
    localStorage.setItem("rw.mode", mode);
  }, [mode]);

  const setWorkspacePath = useCallback((path: string) => {
    const trimmed = path.trim();
    if (!trimmed) return;
    setWorkspacePathState(trimmed);
    localStorage.setItem("rw.workspace", trimmed);
  }, []);

  const notify = useCallback((tone: ToastNotice["tone"], title: string, detail?: string) => {
    const id = `toast-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
    setToasts((prev) => [...prev.slice(-3), { id, tone, title, detail }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4200);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const refreshGatewayStatus = useCallback(async () => {
    try {
      const status = await riffwaveApi.getGatewayStatus();
      setGatewayStatus(status);
    } catch (err) {
      notify("warn", "获取 AI 网关状态失败", String(err));
    }
  }, [notify]);

  const refreshGitStatus = useCallback(async () => {
    try {
      const status = await riffwaveApi.gitStatus(workspacePath);
      setGitStatus(status);
    } catch {
      setGitStatus(null);
    }
  }, [workspacePath]);

  const refreshCheckpoints = useCallback(async () => {
    try {
      const list = await riffwaveApi.gitListCheckpoints(workspacePath);
      setCheckpoints(list);
    } catch {
      setCheckpoints([]);
    }
  }, [workspacePath]);

  useEffect(() => {
    void refreshGatewayStatus();
    void refreshGitStatus();
    void refreshCheckpoints();
  }, [refreshGatewayStatus, refreshGitStatus, refreshCheckpoints]);

  // Global desktop keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCommandPaletteOpen((v) => !v);
      } else if (e.altKey && ["1", "2", "3", "4", "5"].includes(e.key)) {
        e.preventDefault();
        const order: WorkspaceId[] = ["ai", "code", "git", "api", "ops"];
        setActiveTab(order[Number(e.key) - 1]);
      } else if (e.key === "Escape") {
        setCommandPaletteOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const pickWorkspace = useCallback(async () => {
    try {
      const selected = await riffwaveApi.pickWorkspaceFolder();
      if (selected) {
        setWorkspacePath(selected);
        notify("success", "已切换工作区", selected);
      }
    } catch (err) {
      notify("error", "打开文件夹失败", String(err));
    }
  }, [notify, setWorkspacePath]);

  const createQuickCheckpoint = useCallback(
    async (label?: string) => {
      try {
        const created = await riffwaveApi.gitCreateCheckpoint(
          workspacePath,
          label || `一键安全存档 (${new Date().toLocaleTimeString()})`
        );
        setCheckpoints((prev) => [created, ...prev]);
        notify("success", "Shadow Checkpoint 已保存", `${created.label} · 零污染 Git 提交历史`);
      } catch (err) {
        notify("error", "创建安全存档失败", String(err));
      }
    },
    [notify, workspacePath]
  );

  const toggleTheme = useCallback(() => {
    setTheme((t) => (t === "dark" ? "light" : "dark"));
  }, []);

  const handoffToAi = useCallback(
    (diagnostic: DiagnosticContext) => {
      setActiveDiagnostic(diagnostic);
      void riffwaveApi.pushDiagnostic(diagnostic).catch(() => undefined);
      setActiveTab("ai");
      notify("info", "诊断上下文已移交 AI Studio", diagnostic.title);
    },
    [notify]
  );

  const clearActiveDiagnostic = useCallback(() => {
    setActiveDiagnostic(null);
  }, []);

  return (
    <WorkbenchContext.Provider
      value={{
        workspacePath,
        setWorkspacePath,
        pickWorkspace,
        activeTab,
        setActiveTab,
        mode,
        setMode,
        theme,
        toggleTheme,
        isTauri,
        gatewayStatus,
        refreshGatewayStatus,
        gitStatus,
        refreshGitStatus,
        checkpoints,
        refreshCheckpoints,
        createQuickCheckpoint,
        checkpointDrawerOpen,
        setCheckpointDrawerOpen,
        commandPaletteOpen,
        setCommandPaletteOpen,
        activeDiagnostic,
        handoffToAi,
        clearActiveDiagnostic,
        toasts,
        notify,
        dismissToast,
      }}
    >
      {children}
    </WorkbenchContext.Provider>
  );
}

export function useWorkbench() {
  const ctx = useContext(WorkbenchContext);
  if (!ctx) throw new Error("useWorkbench must be used inside WorkbenchProvider");
  return ctx;
}
