import { Component, lazy, Suspense, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, FileText, FolderOpen, Home, Loader2, RefreshCw } from "lucide-react";
import { IconRail } from "@/components/layout/IconRail";
import { NativeContextMenuGuard } from "@/components/layout/NativeContextMenuGuard";
import { OpenWorkspaceConfirmModal } from "@/components/layout/OpenWorkspaceConfirmModal";
import { SplashIconHandoff, StartupSplash } from "@/components/layout/StartupSplash";
import { StatusBar } from "@/components/layout/StatusBar";
import { ToastStack } from "@/components/layout/ToastStack";
import { TopHeader } from "@/components/layout/TopHeader";
import { WorkbenchBottomPanel } from "@/components/terminal/WorkbenchBottomPanel";
import { KeymapProvider, useKeymap } from "@/context/KeymapContext";
import { ToastProvider } from "@/context/ToastContext";
import { WorkbenchProvider, useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
import { isTauriRuntime } from "@/lib/riffwave-api";

const LazyAiStudioWorkspace = lazy(() =>
  import("@/components/workspaces/AiStudioWorkspace").then((m) => ({ default: m.AiStudioWorkspace }))
);
const LazyCodeDiffWorkspace = lazy(() =>
  import("@/components/workspaces/CodeDiffWorkspace").then((m) => ({ default: m.CodeDiffWorkspace }))
);
const LazyApiLabWorkspace = lazy(() =>
  import("@/components/workspaces/ApiLabWorkspace").then((m) => ({ default: m.ApiLabWorkspace }))
);
const LazyDatabaseWorkspace = lazy(() =>
  import("@/components/workspaces/DatabaseWorkspace").then((m) => ({ default: m.DatabaseWorkspace }))
);
const LazyDeployOpsWorkspace = lazy(() =>
  import("@/components/workspaces/DeployOpsWorkspace").then((m) => ({ default: m.DeployOpsWorkspace }))
);
const LazySettingsCenterModal = lazy(() =>
  import("@/components/layout/SettingsCenterModal").then((m) => ({ default: m.SettingsCenterModal }))
);
const LazyKeymapSettingsModal = lazy(() =>
  import("@/components/layout/KeymapSettingsModal").then((m) => ({ default: m.KeymapSettingsModal }))
);
const LazyModelGatewayHubModal = lazy(() =>
  import("@/components/workspaces/ai-studio/ModelGatewayHubModal").then((m) => ({ default: m.ModelGatewayHubModal }))
);
const LazyPluginsConnectorsModal = lazy(() =>
  import("@/components/workspaces/ai-studio/PluginsConnectorsModal").then((m) => ({ default: m.PluginsConnectorsModal }))
);
const LazyCommandPalette = lazy(() =>
  import("@/components/layout/CommandPalette").then((m) => ({ default: m.CommandPalette }))
);
const LazyCheckpointDrawer = lazy(() =>
  import("@/components/layout/CheckpointDrawer").then((m) => ({ default: m.CheckpointDrawer }))
);
const LazyWorkspaceLaunchpad = lazy(() =>
  import("@/components/layout/WorkspaceLaunchpad").then((m) => ({ default: m.WorkspaceLaunchpad }))
);

function WorkspaceLoadingFallback() {
  const { tr } = useI18n();
  return (
    <div
      className="flex-1 flex items-center justify-center gap-2 text-footnote text-[var(--text-muted)]"
      style={{ backgroundColor: "var(--bg-canvas)" }}
    >
      <Loader2 className="w-4 h-4 animate-spin text-[var(--accent-primary)]" />
      <span>{tr("加载工作区…", "Loading workspace…")}</span>
    </div>
  );
}

class AppErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[RiffWave AppErrorBoundary]", error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      const isEn = typeof document !== "undefined" && document.documentElement.lang === "en";
      return (
        <div
          className="h-screen w-screen flex items-center justify-center p-8"
          style={{ backgroundColor: "var(--bg-canvas)" }}
        >
          <div
            className="w-full max-w-[480px] rounded-[var(--radius-lg)] border p-6 text-center space-y-3"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-subtle)",
              boxShadow: "var(--shadow-card)",
            }}
          >
            <AlertTriangle className="w-6 h-6 mx-auto text-[var(--status-err)]" />
            <div className="text-body font-semibold text-[var(--text-primary)]">
              {isEn ? "RiffWave encountered an unexpected UI error" : "RiffWave 界面发生意外异常"}
            </div>
            <div className="text-footnote font-mono-code text-[var(--text-muted)] break-words">
              {this.state.error.message || String(this.state.error)}
            </div>
            <div className="flex items-center justify-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => this.setState({ error: null })}
                className="rw-btn rw-btn-primary"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                {isEn ? "Recover Shell" : "尝试恢复界面"}
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="rw-btn"
              >
                {isEn ? "Reload Window" : "刷新窗口"}
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

class SilentBoundary extends Component<{ children: ReactNode }, { hasError: boolean }> {
  state = { hasError: false };
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[RiffWave OverlayBoundary]", error, info.componentStack);
  }
  render() {
    if (this.state.hasError) return null;
    return this.props.children;
  }
}

class WorkspaceErrorBoundary extends Component<
  { resetKey: string; children: ReactNode },
  { error: Error | null }
> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[RiffWave WorkspaceErrorBoundary]", error, info.componentStack);
  }

  componentDidUpdate(prevProps: { resetKey: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  render() {
    if (this.state.error) {
      const isEn = typeof document !== "undefined" && document.documentElement.lang === "en";
      return (
        <div
          className="flex-1 flex items-center justify-center p-8"
          style={{ backgroundColor: "var(--bg-canvas)" }}
        >
          <div
            className="w-full max-w-[460px] rounded-[var(--radius-lg)] border p-6 text-center space-y-3"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-subtle)",
              boxShadow: "var(--shadow-card)",
            }}
          >
            <AlertTriangle className="w-6 h-6 mx-auto text-[var(--status-err)]" />
            <div className="text-body font-semibold text-[var(--text-primary)]">
              {isEn ? "Module rendering failed" : "当前模块渲染发生异常"}
            </div>
            <div className="text-footnote font-mono-code text-[var(--text-muted)] break-words">
              {this.state.error.message || String(this.state.error)}
            </div>
            <button
              type="button"
              onClick={() => this.setState({ error: null })}
              className="rw-btn rw-btn-primary mx-auto"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              {isEn ? "Reload Module" : "重新加载当前模块"}
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function EmptyWorkspaceGate({ moduleName }: { moduleName: string }) {
  const { pickWorkspace, pickAndOpenFiles, setLaunchpadOpen, isTauri } = useWorkbench();
  const { tr } = useI18n();

  const handleOpen = async () => {
    const ok = await pickWorkspace();
    if (!ok && !isTauri) {
      setLaunchpadOpen(true);
    }
  };

  return (
    <div
      className="flex-1 flex items-center justify-center p-8"
      style={{ backgroundColor: "var(--bg-canvas)" }}
    >
      <div
        className="max-w-[440px] w-full rounded-[var(--radius-lg)] border p-6 text-center space-y-4"
        style={{
          backgroundColor: "var(--bg-elevated)",
          borderColor: "var(--border-subtle)",
          boxShadow: "var(--shadow-card)",
        }}
      >
        <div
          className="w-11 h-11 rounded-[10px] mx-auto flex items-center justify-center border"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-default)" }}
        >
          <FolderOpen className="w-5 h-5 text-[var(--accent-primary)]" />
        </div>
        <div className="space-y-1">
          <h2 className="text-title font-semibold text-[var(--text-primary)] m-0">
            {tr(`${moduleName} 需要关联本地项目目录`, `${moduleName} requires a local project folder`)}
          </h2>
          <p className="text-body-sm text-[var(--text-muted)] m-0 leading-relaxed">
            {tr(
              "当前尚未选择本地项目。打开一个代码仓库后即可使用完整文件树、Git 拓扑与本地接口扫描；也可以直接打开单个文件或大日志。",
              "No local project is open yet. Open a repository for the full file tree, Git graph, and API route scanning, or open a single file or large log directly."
            )}
          </p>
        </div>
        <div className="flex items-center justify-center flex-wrap gap-2 pt-1">
          <button type="button" onClick={() => void handleOpen()} className="rw-btn rw-btn-primary">
            <FolderOpen className="w-3.5 h-3.5" />
            {tr("打开本地项目", "Open Project")}
          </button>
          {isTauri && (
            <button type="button" onClick={() => void pickAndOpenFiles()} className="rw-btn">
              <FileText className="w-3.5 h-3.5" />
              {tr("打开单个文件", "Open File")}
            </button>
          )}
          <button type="button" onClick={() => setLaunchpadOpen(true)} className="rw-btn">
            <Home className="w-3.5 h-3.5" />
            {tr("返回启动台", "Back to Launchpad")}
          </button>
        </div>
      </div>
    </div>
  );
}

function WorkspacePaneSlot({
  active,
  children,
}: {
  active: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (active) {
      el.removeAttribute("inert");
    } else {
      el.setAttribute("inert", "");
    }
  }, [active]);
  return (
    <div
      ref={ref}
      className={active ? "rw-workspace-pane" : "rw-workspace-pane rw-workspace-pane--inactive"}
      aria-hidden={!active || undefined}
    >
      {children}
    </div>
  );
}

function WorkbenchShell() {
  const {
    activeTab,
    enabledModules,
    launchpadOpen,
    hasWorkspace,
    workspacePath,
    hasStandaloneFiles,
    preferences,
    resolvedLanguage,
    splashReplayNonce,
    splashCinematic,
    setSplashFlying,
    settingsOpen,
    modelHubOpen,
    pluginsHubOpen,
    commandPaletteOpen,
    checkpointDrawerOpen,
  } = useWorkbench();
  const { keymapModalOpen } = useKeymap();
  const isAiEnabled = enabledModules.includes("ai");
  const isCodeEnabled = enabledModules.includes("code");
  const isApiEnabled = enabledModules.includes("api");
  const isOpsEnabled = enabledModules.includes("ops");
  const isDbEnabled = enabledModules.includes("db");
  const canRenderCode = hasWorkspace || hasStandaloneFiles;
  const [apiMounted, setApiMounted] = useState(false);
  useEffect(() => {
    if (!hasWorkspace || !isApiEnabled) setApiMounted(false);
    else if (!launchpadOpen && activeTab === "api") setApiMounted(true);
  }, [activeTab, hasWorkspace, isApiEnabled, launchpadOpen]);
  const isCodeOrGit = activeTab === "code" || activeTab === "git";
  const [codeMounted, setCodeMounted] = useState(
    () => isCodeEnabled && canRenderCode && isCodeOrGit && !launchpadOpen
  );
  const [aiMounted, setAiMounted] = useState(() => isAiEnabled && activeTab === "ai" && !launchpadOpen);
  const [dbMounted, setDbMounted] = useState(() => isDbEnabled && activeTab === "db" && !launchpadOpen);
  const [opsMounted, setOpsMounted] = useState(() => isOpsEnabled && activeTab === "ops" && !launchpadOpen);
  const [settingsEverOpened, setSettingsEverOpened] = useState(settingsOpen);
  const [keymapEverOpened, setKeymapEverOpened] = useState(keymapModalOpen);
  const [modelHubEverOpened, setModelHubEverOpened] = useState(modelHubOpen);
  const [pluginsEverOpened, setPluginsEverOpened] = useState(pluginsHubOpen);
  const [commandPaletteEverOpened, setCommandPaletteEverOpened] = useState(commandPaletteOpen);
  const [checkpointEverOpened, setCheckpointEverOpened] = useState(checkpointDrawerOpen);
  useEffect(() => { if (settingsOpen) setSettingsEverOpened(true); }, [settingsOpen]);
  useEffect(() => { if (keymapModalOpen) setKeymapEverOpened(true); }, [keymapModalOpen]);
  useEffect(() => { if (modelHubOpen) setModelHubEverOpened(true); }, [modelHubOpen]);
  useEffect(() => { if (pluginsHubOpen) setPluginsEverOpened(true); }, [pluginsHubOpen]);
  useEffect(() => { if (commandPaletteOpen) setCommandPaletteEverOpened(true); }, [commandPaletteOpen]);
  useEffect(() => { if (checkpointDrawerOpen) setCheckpointEverOpened(true); }, [checkpointDrawerOpen]);
  const [showSplash, setShowSplash] = useState(
    () => !isTauriRuntime() && preferences.startupSplashEnabled
  );
  const lastReplayRef = useRef(0);

  useEffect(() => {
    if (splashReplayNonce > lastReplayRef.current) {
      lastReplayRef.current = splashReplayNonce;
      setShowSplash(true);
    }
  }, [splashReplayNonce]);

  useEffect(() => {
    if (!isCodeEnabled || !canRenderCode || codeMounted) return;
    const warm = () => {
      void import("@/components/workspaces/CodeDiffWorkspace");
      void import("@/components/workspaces/code-diff/MonacoCodeEditor");
    };
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof w.requestIdleCallback === "function") {
      const id = w.requestIdleCallback(warm, { timeout: 2500 });
      return () => w.cancelIdleCallback?.(id);
    }
    const tid = window.setTimeout(warm, 1200);
    return () => window.clearTimeout(tid);
  }, [canRenderCode, codeMounted, isCodeEnabled]);

  useEffect(() => {
    if (!canRenderCode || !isCodeEnabled) {
      setCodeMounted(false);
    } else if (!launchpadOpen && isCodeOrGit) {
      setCodeMounted(true);
    }
  }, [canRenderCode, isCodeEnabled, isCodeOrGit, launchpadOpen]);

  useEffect(() => {
    if (!isAiEnabled) {
      setAiMounted(false);
    } else if (!launchpadOpen && activeTab === "ai") {
      setAiMounted(true);
    }
  }, [activeTab, isAiEnabled, launchpadOpen]);

  useEffect(() => {
    if (!isDbEnabled) {
      setDbMounted(false);
    } else if (!launchpadOpen && activeTab === "db") {
      setDbMounted(true);
    }
  }, [activeTab, isDbEnabled, launchpadOpen]);

  useEffect(() => {
    if (!isOpsEnabled) {
      setOpsMounted(false);
    } else if (!launchpadOpen && activeTab === "ops") {
      setOpsMounted(true);
    }
  }, [activeTab, isOpsEnabled, launchpadOpen]);

  const showCode = !launchpadOpen && isCodeEnabled && isCodeOrGit;
  const showAi = !launchpadOpen && isAiEnabled && activeTab === "ai";
  const showDb = !launchpadOpen && isDbEnabled && activeTab === "db";
  const showOps = !launchpadOpen && isOpsEnabled && activeTab === "ops";

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden" style={{ backgroundColor: "var(--bg-canvas)" }}>
      <TopHeader />
      <div className="flex-1 flex min-h-0 overflow-hidden">
        <IconRail />
        <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
          <main className="flex-1 flex min-w-0 min-h-0 overflow-hidden relative">
            <WorkspaceErrorBoundary resetKey={launchpadOpen ? "launchpad" : activeTab}>
              <Suspense fallback={<WorkspaceLoadingFallback />}>
                {aiMounted && isAiEnabled && (
                  <WorkspacePaneSlot active={showAi}>
                    <LazyAiStudioWorkspace />
                  </WorkspacePaneSlot>
                )}
                {codeMounted && isCodeEnabled && canRenderCode && (
                  <WorkspacePaneSlot active={showCode}>
                    <LazyCodeDiffWorkspace />
                  </WorkspacePaneSlot>
                )}
                {apiMounted && isApiEnabled && hasWorkspace && (
                  <WorkspacePaneSlot active={activeTab === "api" && !launchpadOpen}>
                    <LazyApiLabWorkspace key={workspacePath} />
                  </WorkspacePaneSlot>
                )}
                {dbMounted && isDbEnabled && (
                  <WorkspacePaneSlot active={showDb}>
                    <LazyDatabaseWorkspace />
                  </WorkspacePaneSlot>
                )}
                {opsMounted && isOpsEnabled && (
                  <WorkspacePaneSlot active={showOps}>
                    <LazyDeployOpsWorkspace />
                  </WorkspacePaneSlot>
                )}
                {launchpadOpen ? (
                  <LazyWorkspaceLaunchpad />
                ) : (
                  <>
                    {isCodeEnabled && isCodeOrGit && !canRenderCode && <EmptyWorkspaceGate moduleName="Code & Git" />}
                    {isApiEnabled && activeTab === "api" && !hasWorkspace && <EmptyWorkspaceGate moduleName="API Lab" />}
                  </>
                )}
              </Suspense>
            </WorkspaceErrorBoundary>
          </main>
          <WorkspaceErrorBoundary resetKey="bottom-panel">
            <WorkbenchBottomPanel />
          </WorkspaceErrorBoundary>
        </div>
      </div>
      <StatusBar />
      <SilentBoundary>
        <OpenWorkspaceConfirmModal />
        <Suspense fallback={null}>
          {checkpointEverOpened && <LazyCheckpointDrawer />}
          {commandPaletteEverOpened && <LazyCommandPalette />}
          {settingsEverOpened && <LazySettingsCenterModal />}
          {keymapEverOpened && <LazyKeymapSettingsModal />}
          {modelHubEverOpened && <LazyModelGatewayHubModal />}
          {pluginsEverOpened && <LazyPluginsConnectorsModal />}
        </Suspense>
      </SilentBoundary>
      <ToastStack />
      <NativeContextMenuGuard />
      <SplashIconHandoff onFlyingChange={setSplashFlying} />
      {showSplash && (
        <StartupSplash
          key={`splash-${splashReplayNonce}`}
          mode="preview"
          targetIconId={preferences.appIcon}
          language={resolvedLanguage}
          cinematic={splashCinematic}
          onFlyingChange={setSplashFlying}
          onDone={() => setShowSplash(false)}
        />
      )}
    </div>
  );
}

export function App() {
  return (
    <AppErrorBoundary>
      <KeymapProvider>
        <ToastProvider>
          <WorkbenchProvider>
            <WorkbenchShell />
          </WorkbenchProvider>
        </ToastProvider>
      </KeymapProvider>
    </AppErrorBoundary>
  );
}

export default App;
