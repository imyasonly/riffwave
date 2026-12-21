import { GitBranch, RefreshCw, Shield, Wifi } from "lucide-react";
import { useWorkbench } from "@/context/WorkbenchContext";

export function StatusBar() {
  const { gitStatus, gatewayStatus, mode, isTauri, setActiveTab, setCheckpointDrawerOpen } =
    useWorkbench();

  return (
    <footer
      className="h-[25px] shrink-0 flex items-center justify-between px-3 border-t text-[11px] font-mono-code select-none"
      style={{
        backgroundColor: "var(--bg-rail)",
        borderColor: "var(--border-subtle)",
        color: "var(--text-muted)",
      }}
    >
      <div className="flex items-center gap-3.5 min-w-0">
        <button
          type="button"
          onClick={() => setActiveTab("git")}
          className="flex items-center gap-1.5 hover:text-[var(--text-primary)] transition-colors cursor-pointer"
        >
          <GitBranch className="w-3 h-3 text-[var(--accent-orange)]" />
          <span className="text-[var(--text-secondary)]">
            branch: {gitStatus?.branch ?? "main"}
          </span>
        </button>

        <span className="flex items-center gap-1">
          <RefreshCw className="w-3 h-3 text-[var(--accent-cyan)]" />
          <span>
            {gitStatus && (gitStatus.ahead > 0 || gitStatus.behind > 0)
              ? `Sync: ↑${gitStatus.ahead} ↓${gitStatus.behind}`
              : "Sync: 已同步"}
          </span>
        </span>

        {(gitStatus?.conflictCount ?? 0) > 0 && (
          <button
            type="button"
            onClick={() => setActiveTab("git")}
            className="text-[var(--status-err)] font-semibold hover:underline cursor-pointer"
          >
            {gitStatus?.conflictCount} 个合并冲突待处理
          </button>
        )}
      </div>

      <div className="flex items-center gap-3.5">
        <button
          type="button"
          onClick={() => setCheckpointDrawerOpen(true)}
          className="flex items-center gap-1 hover:text-[var(--accent-teal)] transition-colors cursor-pointer"
        >
          <Shield className="w-3 h-3 text-[var(--accent-teal)]" />
          <span>Shadow Guard</span>
        </button>
        <span>{mode === "pro" ? "Pro 工作台" : "Vibe 极简模式"}</span>
        <span>{isTauri ? "Tauri v2 · Rust Safe" : "Preview Mode"}</span>
        <span className="flex items-center gap-1 text-[var(--text-secondary)]">
          <Wifi className="w-3 h-3 text-[var(--status-ok)]" />
          <span>
            {gatewayStatus?.running ? `已连接 :${gatewayStatus.port}` : "网关离线"}
          </span>
        </span>
      </div>
    </footer>
  );
}
