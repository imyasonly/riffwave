import {
  FileCode2,
  FolderGit2,
  Plus,
  Radar,
  Send,
  Sparkles,
} from "lucide-react";
interface EmptyRequestStageProps {
  isTauri: boolean;
  hasWorkspace: boolean;
  scanning: boolean;
  onCreateRequest: () => void;
  onCreateBlankGet: () => void;
  onScanRoutes: () => void;
}

export function EmptyRequestStage({
  isTauri,
  hasWorkspace,
  scanning,
  onCreateRequest,
  onCreateBlankGet,
  onScanRoutes,
}: EmptyRequestStageProps) {
  return (
    <div
      className="flex-1 flex items-center justify-center p-6 overflow-y-auto rw-scroll"
      style={{ backgroundColor: "var(--bg-canvas)" }}
    >
      <div
        className="w-full max-w-[520px] rounded-[var(--radius-lg)] border p-6 space-y-5"
        style={{
          backgroundColor: "var(--bg-elevated)",
          borderColor: "var(--border-default)",
          boxShadow: "var(--shadow-card)",
        }}
      >
        <div className="flex items-start gap-3.5">
          <div
            className="w-10 h-10 rounded-[var(--radius-md)] border flex items-center justify-center shrink-0"
            style={{
              backgroundColor: "var(--bg-inset)",
              borderColor: "var(--border-default)",
            }}
          >
            <Send className="w-4 h-4 text-[var(--accent-primary)]" />
          </div>
          <div className="space-y-1 min-w-0">
            <h2 className="text-title font-semibold text-[var(--text-primary)] m-0">
              API Lab 原生接口工作台
            </h2>
            <p className="text-body-sm text-[var(--text-secondary)] leading-relaxed m-0">
              无需登录云端账号，零预置假数据。直接发起真实 HTTP 请求、管理本地环境变量，或在接口报错时一键将诊断上下文交给 AI Studio 定位后端代码。
            </p>
          </div>
        </div>

        {/* Primary & Quick Actions */}
        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={onCreateRequest}
            className="rw-btn rw-btn-primary px-4 py-2 text-body-sm"
          >
            <Plus className="w-3.5 h-3.5" />
            新建 HTTP 请求
          </button>

          <button
            type="button"
            onClick={onCreateBlankGet}
            className="rw-btn px-3.5 py-2 text-body-sm"
          >
            <FileCode2 className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />
            新建空白 GET 请求
          </button>

          <button
            type="button"
            onClick={onScanRoutes}
            disabled={scanning}
            className="rw-btn px-3.5 py-2 text-body-sm"
          >
            <Radar className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
            {scanning ? "正在扫描..." : "扫描项目路由"}
          </button>
        </div>

        {/* Feature Capabilities Footnote (Honest Runtime Info) */}
        <div
          className="rounded-[var(--radius-md)] border p-3.5 space-y-2 text-footnote"
          style={{
            backgroundColor: "var(--bg-inset)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <div className="flex items-start gap-2 text-[var(--text-secondary)]">
            <FolderGit2 className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0 mt-0.5" />
            <span>
              请求集合以 Git 友好的{" "}
              <code
                className="font-mono-code px-1 py-0.5 rounded text-caption"
                style={{
                  backgroundColor: "var(--inline-code-bg)",
                  color: "var(--inline-code-fg)",
                }}
              >
                .riffwave/api/*.toml
              </code>{" "}
              格式保存，支持随仓库版本控制。
            </span>
          </div>

          <div className="flex items-start gap-2 text-[var(--text-secondary)]">
            <Sparkles className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0 mt-0.5" />
            <span>
              {isTauri
                ? hasWorkspace
                  ? "已连接 Tauri 原生 Rust 引擎：支持无 CORS 限制请求与本地代码路由扫描。"
                  : "已连接 Tauri 原生 Rust 引擎：无 CORS 限制；打开项目目录后可扫描代码路由。"
                : "当前为 Web 预览模式：发送按钮会执行真实浏览器 fetch 请求（受目标站点 CORS 策略限制）；运行 pnpm tauri dev 可解锁原生无跨域引擎与代码路由扫描。"}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
