import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Check,
  Copy,
  Plus,
  Rocket,
  Server,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";

export interface SegmentedTabItem<T extends string> {
  id: T;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  badge?: number;
  badgeTone?: "err" | "neutral";
}

interface SegmentedTabsProps<T extends string> {
  items: ReadonlyArray<SegmentedTabItem<T>>;
  activeId: T;
  onChange: (id: T) => void;
  ariaLabel?: string;
}

export function SegmentedTabs<T extends string>({
  items,
  activeId,
  onChange,
  ariaLabel,
}: SegmentedTabsProps<T>) {
  const { tr } = useI18n();
  const resolvedAriaLabel = ariaLabel ?? tr("子视图切换", "Switch view");
  const containerRef = useRef<HTMLDivElement>(null);
  const btnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [indicator, setIndicator] = useState<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  });

  const itemsKey = items.map((i) => `${i.id}:${i.label}:${i.badge ?? 0}`).join("|");

  const measure = () => {
    const container = containerRef.current;
    const activeEl = btnRefs.current[activeId];
    if (!container || !activeEl) return;
    setIndicator({
      left: activeEl.offsetLeft,
      width: activeEl.offsetWidth,
      ready: true,
    });
  };

  useLayoutEffect(() => {
    measure();
  }, [activeId, itemsKey]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(container);
    return () => ro.disconnect();
  }, [activeId, itemsKey]);

  return (
    <div
      ref={containerRef}
      role="tablist"
      aria-label={resolvedAriaLabel}
      className="relative inline-flex items-center gap-0.5 p-0.5 rounded-[var(--radius-sm)] border"
      style={{
        backgroundColor: "var(--bg-inset)",
        borderColor: "var(--border-subtle)",
      }}
    >
      {indicator.ready && (
        <span
          aria-hidden="true"
          className="absolute top-0.5 bottom-0.5 rounded-[var(--radius-xs)] border pointer-events-none"
          style={{
            left: 0,
            width: `${indicator.width}px`,
            transform: `translateX(${indicator.left}px)`,
            backgroundColor: "var(--bg-selected)",
            borderColor: "var(--border-default)",
            transition: "transform 190ms var(--ease-out), width 190ms var(--ease-out)",
          }}
        />
      )}
      {items.map((item) => {
        const Icon = item.icon;
        const active = item.id === activeId;
        return (
          <button
            key={item.id}
            ref={(el) => {
              btnRefs.current[item.id] = el;
            }}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(item.id)}
            className="relative z-10 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[var(--radius-xs)] text-footnote cursor-pointer whitespace-nowrap transition-colors"
            style={{
              color: active ? "var(--text-primary)" : "var(--text-muted)",
              fontWeight: active ? 600 : 500,
            }}
          >
            <Icon className="w-3.5 h-3.5 shrink-0" />
            <span>{item.label}</span>
            {typeof item.badge === "number" && item.badge > 0 && (
              <span
                className="px-1.5 rounded-full text-micro font-mono-code font-semibold tabular-nums"
                style={
                  item.badgeTone === "neutral"
                    ? {
                        backgroundColor: "var(--bg-elevated)",
                        color: "var(--text-secondary)",
                        border: "1px solid var(--border-subtle)",
                      }
                    : {
                        backgroundColor: "var(--status-err-soft)",
                        color: "var(--status-err)",
                      }
                }
              >
                {item.badge}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

interface NoHostsEmptyStateProps {
  onAddHost: () => void;
  onGoToDeploy?: () => void;
  recipeCount?: number;
}

export function NoHostsEmptyState({
  onAddHost,
  onGoToDeploy,
  recipeCount = 0,
}: NoHostsEmptyStateProps) {
  const { tr } = useI18n();
  return (
    <div className="flex-1 flex items-center justify-center p-6 min-h-0 overflow-y-auto rw-scroll">
      <div
        className="w-full max-w-[460px] rounded-[var(--radius-lg)] border p-6 text-center space-y-5"
        style={{
          backgroundColor: "var(--bg-elevated)",
          borderColor: "var(--border-subtle)",
          boxShadow: "var(--shadow-card)",
        }}
      >
        <div
          className="w-11 h-11 rounded-[var(--radius-md)] border mx-auto flex items-center justify-center"
          style={{
            backgroundColor: "var(--bg-inset)",
            borderColor: "var(--border-default)",
          }}
        >
          <Server className="w-5 h-5 text-[var(--accent-primary)]" />
        </div>

        <div className="space-y-1.5">
          <h2 className="text-title font-semibold text-[var(--text-primary)] m-0">
            {tr("添加第一台远程服务器 / VPS", "Add Your First Remote Server / VPS")}
          </h2>
          <p className="text-body-sm text-[var(--text-secondary)] leading-relaxed m-0">
            {tr("通过纯 Rust ", "Connect directly to remote nodes via pure Rust ")}
            <code className="font-mono-code px-1 py-0.5 rounded text-footnote" style={{ backgroundColor: "var(--inline-code-bg)", color: "var(--inline-code-fg)" }}>russh</code>
            {tr(
              " 直连远程节点，无需在服务器安装任何 Agent，即可完成实时探针监控、交互式 SSH 终端、双栏 SFTP 传输与一键发布。",
              " with zero server-side agent required — get live metrics, interactive SSH terminal, dual-pane SFTP, and one-click deploys."
            )}
          </p>
        </div>

        <div
          className="rounded-[var(--radius-sm)] border px-3.5 py-2.5 text-left space-y-1.5 text-footnote text-[var(--text-muted)]"
          style={{
            backgroundColor: "var(--bg-inset)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-3.5 h-3.5 text-[var(--status-ok)] shrink-0" />
            <span>{tr("支持 Ed25519 / RSA 私钥与密码认证，配置仅保存在本机", "Supports Ed25519 / RSA keys and password auth; configs stay local")}</span>
          </div>
          <div className="flex items-center gap-2">
            <Terminal className="w-3.5 h-3.5 text-[var(--accent-cyan)] shrink-0" />
            <span>{tr("支持线上报错日志一键回传 AI Studio 辅助定位修复", "Send production error logs to AI Studio for one-click diagnosis")}</span>
          </div>
        </div>

        <div className="flex items-center justify-center gap-2.5 pt-1">
          <button
            type="button"
            onClick={onAddHost}
            className="rw-btn rw-btn-primary px-4 py-2 text-body-sm"
          >
            <Plus className="w-4 h-4" />
            {tr("添加远程服务器", "Add Server")}
          </button>
          {onGoToDeploy && (
            <button
              type="button"
              onClick={onGoToDeploy}
              className="rw-btn px-3.5 py-2 text-body-sm"
            >
              <Rocket className="w-3.5 h-3.5" />
              {recipeCount > 0
                ? tr(`管理发布配方 (${recipeCount})`, `Deploy Recipes (${recipeCount})`)
                : tr("预先编写发布配方", "Create Deploy Recipe")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

interface WebPreviewNoticeCardProps {
  featureTitle: string;
  featureDescription: string;
  hostLabel?: string;
  onGoToDeploy?: () => void;
  onEditHost?: () => void;
  compact?: boolean;
}

export function WebPreviewNoticeCard({
  featureTitle,
  featureDescription,
  hostLabel,
  onGoToDeploy,
  onEditHost,
  compact = false,
}: WebPreviewNoticeCardProps) {
  const { tr } = useI18n();
  const [copied, setCopied] = useState(false);

  const handleCopyCmd = async () => {
    try {
      await navigator.clipboard.writeText("pnpm tauri dev");
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div
      className={`rounded-[var(--radius-lg)] border ${compact ? "p-4" : "p-5 max-w-[560px] mx-auto"} space-y-3.5`}
      style={{
        backgroundColor: "var(--bg-elevated)",
        borderColor: "var(--border-subtle)",
        boxShadow: compact ? undefined : "var(--shadow-card)",
      }}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <div
            className="w-8 h-8 rounded-[var(--radius-sm)] border flex items-center justify-center shrink-0 mt-0.5"
            style={{
              backgroundColor: "var(--bg-inset)",
              borderColor: "var(--border-default)",
            }}
          >
            <Terminal className="w-4 h-4 text-[var(--accent-primary)]" />
          </div>
          <div className="space-y-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-body-sm font-semibold text-[var(--text-primary)] m-0">
                {featureTitle}
              </h3>
              <span
                className="rw-badge font-mono-code text-caption"
                style={{
                  backgroundColor: "var(--bg-inset)",
                  color: "var(--text-muted)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                {tr("浏览器预览模式", "Browser Preview")}
              </span>
            </div>
            <p className="text-footnote text-[var(--text-secondary)] leading-relaxed m-0">
              {featureDescription}
            </p>
          </div>
        </div>
      </div>

      <div
        className="rounded-[var(--radius-sm)] border px-3 py-2 flex items-center justify-between gap-2"
        style={{
          backgroundColor: "var(--bg-inset)",
          borderColor: "var(--border-default)",
        }}
      >
        <div className="min-w-0 flex items-center gap-2 font-mono-code text-footnote truncate">
          <span className="font-semibold" style={{ color: "var(--accent-primary)" }}>$</span>
          <code className="selectable font-medium" style={{ color: "var(--text-primary)" }}>
            pnpm tauri dev
          </code>
          {hostLabel && (
            <span className="text-caption truncate" style={{ color: "var(--text-muted)" }}>
              {tr(`· 目标 ${hostLabel}`, `· Target ${hostLabel}`)}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => void handleCopyCmd()}
          className="rw-btn py-1 px-2 text-caption shrink-0"
          title={tr("复制启动命令", "Copy launch command")}
        >
          {copied ? (
            <>
              <Check className="w-3 h-3 text-[var(--status-ok)]" />
              <span className="text-[var(--status-ok)]">{tr("已复制", "Copied")}</span>
            </>
          ) : (
            <>
              <Copy className="w-3 h-3" />
              <span>{tr("复制命令", "Copy")}</span>
            </>
          )}
        </button>
      </div>

      <div className="flex items-center justify-between gap-2 flex-wrap pt-0.5">
        <span className="text-footnote text-[var(--text-muted)]">
          {tr(
            "当前已支持持久化管理主机配置与发布配方，启动 Tauri 桌面端后即可直接连通执行。",
            "Host profiles and deploy recipes are saved locally. Launch the Tauri desktop app to connect and execute."
          )}
        </span>
        <div className="flex items-center gap-2">
          {onEditHost && (
            <button type="button" onClick={onEditHost} className="rw-btn text-footnote py-1">
              {tr("编辑主机配置", "Edit Host")}
            </button>
          )}
          {onGoToDeploy && (
            <button
              type="button"
              onClick={onGoToDeploy}
              className="rw-btn rw-btn-primary text-footnote py-1"
            >
              <Rocket className="w-3 h-3" />
              {tr("管理发布配方", "Deploy Recipes")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
