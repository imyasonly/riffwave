import { useEffect, useRef, useState } from "react";
import { FileText, FolderOpen, Home } from "lucide-react";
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
import { DeployOpsWorkspace } from "@/components/workspaces/DeployOpsWorkspace";
import { KeymapProvider } from "@/context/KeymapContext";
import { ToastProvider } from "@/context/ToastContext";
import { WorkbenchProvider, useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
import { isTauriRuntime } from "@/lib/riffwave-api";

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
    launchpadOpen,
    hasWorkspace,
    workspacePath,
    hasStandaloneFiles,
    preferences,
    splashReplayNonce,
    splashCinematic,
    setSplashFlying,
  } = useWorkbench();
  const canRenderCode = hasWorkspace || hasStandaloneFiles;
  const [apiMounted, setApiMounted] = useState(false);
  useEffect(() => {
    if (!hasWorkspace) setApiMounted(false);
    else if (!launchpadOpen && activeTab === "api") setApiMounted(true);
  }, [activeTab, hasWorkspace, launchpadOpen]);
  const [codeMounted, setCodeMounted] = useState(false);
  const [aiMounted, setAiMounted] = useState(() => activeTab === "ai" && !launchpadOpen);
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
    if (!canRenderCode) {
      setCodeMounted(false);
    } else if (!launchpadOpen && isCodeOrGit) {
      setCodeMounted(true);
    }
  }, [canRenderCode, isCodeOrGit, launchpadOpen]);

  useEffect(() => {
    if (!launchpadOpen && activeTab === "ai") {
      setAiMounted(true);
    }
  }, [activeTab, launchpadOpen]);

  const showCode = !launchpadOpen && isCodeOrGit;
  const showAi = !launchpadOpen && activeTab === "ai";

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden" style={{ backgroundColor: "var(--bg-canvas)" }}>
      <TopHeader />
      <div className="flex-1 flex min-h-0 overflow-hidden">
        <IconRail />
        <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
          <main className="flex-1 flex min-w-0 min-h-0 overflow-hidden">
            {aiMounted && (
              <div className={showAi ? "flex-1 flex min-w-0 min-h-0 overflow-hidden" : "hidden"}>
                <AiStudioWorkspace />
              </div>
            )}
            {codeMounted && canRenderCode && (
              <div className={showCode ? "flex-1 flex min-w-0 min-h-0 overflow-hidden" : "hidden"}>
                <CodeDiffWorkspace />
              </div>
            )}
            {apiMounted && hasWorkspace && (
              <div className={activeTab === "api" && !launchpadOpen ? "flex-1 flex min-w-0 min-h-0 overflow-hidden" : "hidden"}>
                <ApiLabWorkspace key={workspacePath} />
              </div>
            )}
            {launchpadOpen ? (
              <WorkspaceLaunchpad />
            ) : (
              <>
                {isCodeOrGit && !canRenderCode && <EmptyWorkspaceGate moduleName="Code & Git" />}
                {activeTab === "api" && !hasWorkspace && <EmptyWorkspaceGate moduleName="API Lab" />}
                {activeTab === "ops" && <DeployOpsWorkspace />}
              </>
            )}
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
