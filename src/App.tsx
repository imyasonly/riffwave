import { Component, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, FileText, FolderOpen, Home, RefreshCw } from "lucide-react";
import { CheckpointDrawer } from "@/components/layout/CheckpointDrawer";
import { CommandPalette } from "@/components/layout/CommandPalette";
import { IconRail } from "@/components/layout/IconRail";
import { KeymapSettingsModal } from "@/components/layout/KeymapSettingsModal";
import { NativeContextMenuGuard } from "@/components/layout/NativeContextMenuGuard";
import { OpenWorkspaceConfirmModal } from "@/components/layout/OpenWorkspaceConfirmModal";
import { SettingsCenterModal } from "@/components/layout/SettingsCenterModal";
import { SplashIconHandoff, StartupSplash } from "@/components/layout/StartupSplash";
import { StatusBar } from "@/components/layout/StatusBar";
import { ToastStack } from "@/components/layout/ToastStack";
import { TopHeader } from "@/components/layout/TopHeader";
import { WorkspaceLaunchpad } from "@/components/layout/WorkspaceLaunchpad";
import { WorkbenchBottomPanel } from "@/components/terminal/WorkbenchBottomPanel";
import { AiStudioWorkspace } from "@/components/workspaces/AiStudioWorkspace";
import { ModelGatewayHubModal } from "@/components/workspaces/ai-studio/ModelGatewayHubModal";
import { PluginsConnectorsModal } from "@/components/workspaces/ai-studio/PluginsConnectorsModal";
import { ApiLabWorkspace } from "@/components/workspaces/ApiLabWorkspace";
import { CodeDiffWorkspace } from "@/components/workspaces/CodeDiffWorkspace";
import { DatabaseWorkspace } from "@/components/workspaces/DatabaseWorkspace";
import { DeployOpsWorkspace } from "@/components/workspaces/DeployOpsWorkspace";
import { KeymapProvider } from "@/context/KeymapContext";
import { ToastProvider } from "@/context/ToastContext";
import { WorkbenchProvider, useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
import { isTauriRuntime } from "@/lib/riffwave-api";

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
              当前模块渲染发生异常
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
              重新加载当前模块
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

function WorkbenchShell() {
  const {
    activeTab,
    enabledModules,
    launchpadOpen,
    hasWorkspace,
    workspacePath,
    hasStandaloneFiles,
    preferences,
    splashReplayNonce,
    splashCinematic,
    setSplashFlying,
  } = useWorkbench();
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
  const [codeMounted, setCodeMounted] = useState(false);
  const [aiMounted, setAiMounted] = useState(() => isAiEnabled && activeTab === "ai" && !launchpadOpen);
  const [dbMounted, setDbMounted] = useState(() => isDbEnabled && activeTab === "db" && !launchpadOpen);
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

  const isCodeOrGit = activeTab === "code" || activeTab === "git";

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

  const showCode = !launchpadOpen && isCodeEnabled && isCodeOrGit;
  const showAi = !launchpadOpen && isAiEnabled && activeTab === "ai";
  const showDb = !launchpadOpen && isDbEnabled && activeTab === "db";

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden" style={{ backgroundColor: "var(--bg-canvas)" }}>
      <TopHeader />
      <div className="flex-1 flex min-h-0 overflow-hidden">
        <IconRail />
        <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
          <main className="flex-1 flex min-w-0 min-h-0 overflow-hidden">
            <WorkspaceErrorBoundary resetKey={launchpadOpen ? "launchpad" : activeTab}>
              {aiMounted && isAiEnabled && (
                <div className={showAi ? "flex-1 flex min-w-0 min-h-0 overflow-hidden" : "hidden"}>
                  <AiStudioWorkspace />
                </div>
              )}
              {codeMounted && isCodeEnabled && canRenderCode && (
                <div className={showCode ? "flex-1 flex min-w-0 min-h-0 overflow-hidden" : "hidden"}>
                  <CodeDiffWorkspace />
                </div>
              )}
              {apiMounted && isApiEnabled && hasWorkspace && (
                <div className={activeTab === "api" && !launchpadOpen ? "flex-1 flex min-w-0 min-h-0 overflow-hidden" : "hidden"}>
                  <ApiLabWorkspace key={workspacePath} />
                </div>
              )}
              {dbMounted && isDbEnabled && (
                <div className={showDb ? "flex-1 flex min-w-0 min-h-0 overflow-hidden" : "hidden"}>
                  <DatabaseWorkspace />
                </div>
              )}
              {launchpadOpen ? (
                <WorkspaceLaunchpad />
              ) : (
                <>
                  {isCodeEnabled && isCodeOrGit && !canRenderCode && <EmptyWorkspaceGate moduleName="Code & Git" />}
                  {isApiEnabled && activeTab === "api" && !hasWorkspace && <EmptyWorkspaceGate moduleName="API Lab" />}
                  {isOpsEnabled && activeTab === "ops" && <DeployOpsWorkspace />}
                </>
              )}
            </WorkspaceErrorBoundary>
          </main>
          <WorkbenchBottomPanel />
        </div>
      </div>
      <StatusBar />
      <CheckpointDrawer />
      <CommandPalette />
      <OpenWorkspaceConfirmModal />
      <SettingsCenterModal />
      <KeymapSettingsModal />
      <ModelGatewayHubModal />
      <PluginsConnectorsModal />
      <ToastStack />
      <NativeContextMenuGuard />
      <SplashIconHandoff onFlyingChange={setSplashFlying} />
      {showSplash && (
        <StartupSplash
          key={`splash-${splashReplayNonce}`}
          mode="preview"
          targetIconId={preferences.appIcon}
          language={preferences.language}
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
    <KeymapProvider>
      <ToastProvider>
        <WorkbenchProvider>
          <WorkbenchShell />
        </WorkbenchProvider>
      </ToastProvider>
    </KeymapProvider>
  );
}

export default App;
