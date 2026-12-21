import { CheckpointDrawer } from "@/components/layout/CheckpointDrawer";
import { CommandPalette } from "@/components/layout/CommandPalette";
import { IconRail } from "@/components/layout/IconRail";
import { StatusBar } from "@/components/layout/StatusBar";
import { ToastStack } from "@/components/layout/ToastStack";
import { TopHeader } from "@/components/layout/TopHeader";
import { AiStudioWorkspace } from "@/components/workspaces/AiStudioWorkspace";
import { ApiLabWorkspace } from "@/components/workspaces/ApiLabWorkspace";
import { CodeDiffWorkspace } from "@/components/workspaces/CodeDiffWorkspace";
import { DeployOpsWorkspace } from "@/components/workspaces/DeployOpsWorkspace";
import { GitProWorkspace } from "@/components/workspaces/GitProWorkspace";
import { WorkbenchProvider, useWorkbench } from "@/context/WorkbenchContext";

function WorkbenchShell() {
  const { activeTab } = useWorkbench();

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden" style={{ backgroundColor: "var(--bg-canvas)" }}>
      <TopHeader />
      <div className="flex-1 flex min-h-0 overflow-hidden">
        <IconRail />
        <main className="flex-1 flex min-w-0 min-h-0 overflow-hidden">
          {activeTab === "ai" && <AiStudioWorkspace />}
          {activeTab === "code" && <CodeDiffWorkspace />}
          {activeTab === "git" && <GitProWorkspace />}
          {activeTab === "api" && <ApiLabWorkspace />}
          {activeTab === "ops" && <DeployOpsWorkspace />}
        </main>
      </div>
      <StatusBar />
      <CheckpointDrawer />
      <CommandPalette />
      <ToastStack />
    </div>
  );
}

export function App() {
  return (
    <WorkbenchProvider>
      <WorkbenchShell />
    </WorkbenchProvider>
  );
}

export default App;
