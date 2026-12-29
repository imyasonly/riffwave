import { useCallback, useEffect, useState } from "react";
import {
  Activity,
  ArrowRight,
  Cpu,
  FlaskConical,
  GitBranch,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Square,
  Trash2,
  Zap,
} from "lucide-react";
import { Switch } from "@/components/ui";
import { useWorkbench } from "@/context/WorkbenchContext";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  FailoverGroupDto,
  ModelAliasDto,
  ProviderHealthDto,
  RedactionPreviewDto,
  UsageRecordDto,
} from "@/types/riffwave";
import { badgeForProvider, isLocalProviderUrl } from "./providerCatalog";

const DEFAULT_REDACT_SAMPLE =
  "OPENAI_API_KEY=sk-proj-1234567890abcdefghij1234567890\nDATABASE_URL=postgres://admin:supersecret@db.prod.local:5432/app\n# 请帮我检查这个连接配置是否安全";

export function RoutingTopologyTab() {
  const {
    providers,
    gatewayStatus,
    refreshGatewayStatus,
    acpAgents,
    notify,
  } = useWorkbench();

  const [aliases, setAliases] = useState<ModelAliasDto[]>([]);
  const [failoverGroups, setFailoverGroups] = useState<FailoverGroupDto[]>([]);
  const [traces, setTraces] = useState<UsageRecordDto[]>([]);
  const [healthMap, setHealthMap] = useState<Record<string, ProviderHealthDto>>({});
  const [smartCooldown, setSmartCooldown] = useState<boolean>(
    gatewayStatus?.enableSmartCooldown ?? true
  );
  const [secretRedaction, setSecretRedaction] = useState<boolean>(
    gatewayStatus?.enableSecretRedaction ?? false
  );
  const [redactionsTotal, setRedactionsTotal] = useState<number>(
    gatewayStatus?.redactionsTotal ?? 0
  );
  const [togglingGw, setTogglingGw] = useState(false);

  // Interactive redaction dry-run playground
  const [testerOpen, setTesterOpen] = useState(false);
  const [sampleText, setSampleText] = useState(DEFAULT_REDACT_SAMPLE);
  const [previewResult, setPreviewResult] = useState<RedactionPreviewDto | null>(null);
  const [testingRedact, setTestingRedact] = useState(false);

  // Forms
  const [aliasName, setAliasName] = useState("");
  const [aliasProviderId, setAliasProviderId] = useState("");
  const [aliasTargetModel, setAliasTargetModel] = useState("");
  const [groupName, setGroupName] = useState("");
  const [groupSelectedIds, setGroupSelectedIds] = useState<string[]>([]);
  const [groupRetryCodes, setGroupRetryCodes] = useState("408, 429, 500, 502, 503, 504");

  const loadData = useCallback(async () => {
    const [aList, fgList, uList, hSnap] = await Promise.all([
      riffwaveApi.listAliases().catch(() => []),
      riffwaveApi.listFailoverGroups().catch(() => []),
      riffwaveApi.listUsage(8).catch(() => []),
      riffwaveApi.getRouteHealth().catch(() => null),
    ]);
    setAliases(aList);
    setFailoverGroups(fgList);
    setTraces(uList);
    if (hSnap) {
      setSmartCooldown(hSnap.enableSmartCooldown);
      setSecretRedaction(hSnap.enableSecretRedaction);
      setRedactionsTotal(hSnap.redactionsTotal);
      const map: Record<string, ProviderHealthDto> = {};
      for (const p of hSnap.providers) map[p.providerId] = p;
      setHealthMap(map);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // Live cooldown countdown refresh every 3s while any provider is cooling
  const anyCooling = Object.values(healthMap).some(
    (h) => (h.state === "cooling" || h.state === "quota_exhausted") && h.cooldownRemainingSecs > 0
  );
  useEffect(() => {
    if (!anyCooling) return;
    const t = window.setInterval(() => {
      if (!document.hidden) void loadData();
    }, 3000);
    return () => window.clearInterval(t);
  }, [anyCooling, loadData]);

  const activeGroupId = gatewayStatus?.activeFailoverGroupId ?? null;
  const activeGroup = failoverGroups.find((g) => g.id === activeGroupId) ?? null;
  const activeProviderId = gatewayStatus?.activeProviderId ?? null;
  const enabledProviders = providers.filter((p) => p.enabled);
  const installedAgents = acpAgents.filter((a) => a.installed);
  const trippedCount = Object.values(healthMap).filter((h) => h.state !== "healthy").length;

  const handleToggleShieldOption = async (
    patch: { enableSmartCooldown?: boolean; enableSecretRedaction?: boolean }
  ) => {
    try {
      await riffwaveApi.updateGatewaySettings(patch);
      await refreshGatewayStatus();
      if (patch.enableSmartCooldown !== undefined) {
        setSmartCooldown(patch.enableSmartCooldown);
        notify(
          "success",
          patch.enableSmartCooldown ? "已开启智能熔断与限流冷却" : "已关闭智能熔断冷却"
        );
      }
      if (patch.enableSecretRedaction !== undefined) {
        setSecretRedaction(patch.enableSecretRedaction);
        notify(
          "success",
          patch.enableSecretRedaction
            ? "已开启本地隐私脱敏护盾（密钥不出本机）"
            : "已关闭本地隐私脱敏护盾"
        );
      }
    } catch (err) {
      notify("error", "更新护盾配置失败", String(err));
    }
  };

  const handleResetHealth = async (providerId?: string) => {
    try {
      const snap = await riffwaveApi.resetRouteHealth(providerId);
      const map: Record<string, ProviderHealthDto> = {};
      for (const p of snap.providers) map[p.providerId] = p;
      setHealthMap(map);
      notify("success", providerId ? "已重置该线路健康状态" : "已重置全部线路熔断与冷却状态");
    } catch (err) {
      notify("error", "重置失败", String(err));
    }
  };

  const handleRunRedactPreview = async () => {
    setTestingRedact(true);
    try {
      const res = await riffwaveApi.previewRedaction(sampleText);
      setPreviewResult(res);
    } catch (err) {
      notify("error", "脱敏测试失败", String(err));
    } finally {
      setTestingRedact(false);
    }
  };

  const handleToggleGw = async () => {
    setTogglingGw(true);
    try {
      const next = !(gatewayStatus?.running ?? false);
      await riffwaveApi.toggleGateway(next, gatewayStatus?.port ?? 17425);
      await refreshGatewayStatus();
      notify("success", next ? "本地网关已启动" : "本地网关已停止");
    } catch (err) {
      notify("warn", "切换网关失败", err instanceof Error ? err.message : String(err));
    } finally {
      setTogglingGw(false);
    }
  };

  const handleActivateGroup = async (groupId: string | null) => {
    try {
      await riffwaveApi.updateGatewaySettings({
        activeFailoverGroupId: groupId ?? "",
      });
      await refreshGatewayStatus();
      notify(
        "success",
        groupId ? "已启用为默认故障转移路由组" : "已切回单供应商默认路由"
      );
    } catch (err) {
      notify("error", "切换默认路由组失败", String(err));
    }
  };

  const handleAddGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!groupName.trim() || groupSelectedIds.length === 0) {
      notify("warn", "请输入组名并至少勾选 1 个供应商");
      return;
    }
    const codes = groupRetryCodes
      .split(/[,\s]+/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n >= 400 && n <= 599);
    const next = await riffwaveApi.upsertFailoverGroup({
      id: "",
      name: groupName.trim(),
      targets: groupSelectedIds.map((pid, idx) => ({
        providerId: pid,
        priority: idx + 1,
      })),
      retryOnStatus: codes.length > 0 ? codes : [408, 429, 500, 502, 503, 504],
    });
    setFailoverGroups(next);
    setGroupName("");
    setGroupSelectedIds([]);
    notify("success", "已创建故障转移组");
  };

  const handleAddAlias = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!aliasName.trim() || !aliasTargetModel.trim()) return;
    const next = await riffwaveApi.upsertAlias({
      alias: aliasName.trim(),
      providerId: aliasProviderId || null,
      targetModel: aliasTargetModel.trim(),
    });
    setAliases(next);
    setAliasName("");
    setAliasTargetModel("");
    notify("success", "已添加模型别名映射");
  };

  return (
    <div className="flex-1 overflow-y-auto rw-scroll p-5 space-y-5">
      {/* RiffWave Smart Shield Card (Unique Enterprise Feature) */}
      <div
        className="rounded-[var(--radius-md)] border p-4 space-y-3"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-[var(--accent-primary)]" />
            <span className="text-body-sm font-semibold text-[var(--text-primary)]">
              RiffWave 智能护盾（错误防护与隐私脱敏）
            </span>
            {redactionsTotal > 0 && (
              <span
                className="px-1.5 py-0.5 rounded-full text-micro font-mono-code tabular-nums"
                style={{
                  backgroundColor: "var(--status-ok-soft)",
                  color: "var(--status-ok)",
                }}
              >
                已拦截 {redactionsTotal} 处敏感值
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            {trippedCount > 0 && (
              <button
                type="button"
                onClick={() => void handleResetHealth()}
                className="rw-btn py-0.5 px-2 text-caption"
              >
                <RotateCcw className="w-3 h-3" />
                <span>重置全部冷却 ({trippedCount})</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setTesterOpen((v) => !v)}
              className="rw-btn py-0.5 px-2 text-caption"
            >
              <FlaskConical className="w-3 h-3 text-[var(--accent-primary)]" />
              <span>{testerOpen ? "收起脱敏测试" : "脱敏试一试"}</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div
            className="rounded-[var(--radius-sm)] border p-3 flex items-center justify-between gap-3"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
          >
            <div className="min-w-0 space-y-0.5">
              <div className="text-footnote font-semibold text-[var(--text-primary)]">
                智能熔断与限流冷却
              </div>
              <div className="text-caption text-[var(--text-muted)]">
                401 密钥失效自动挂起，429 遵循 Retry-After 倒计时冷却并自动切换健康线路。
              </div>
            </div>
            <Switch
              ariaLabel="智能熔断与限流冷却"
              checked={smartCooldown}
              onChange={(v) => void handleToggleShieldOption({ enableSmartCooldown: v })}
            />
          </div>

          <div
            className="rounded-[var(--radius-sm)] border p-3 flex items-center justify-between gap-3"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
          >
            <div className="min-w-0 space-y-0.5">
              <div className="text-footnote font-semibold text-[var(--text-primary)]">
                本地隐私脱敏护盾（可逆占位符）
              </div>
              <div className="text-caption text-[var(--text-muted)]">
                请求发出前在 Rust 本地将 API Key / PEM / DB 密码替换为占位符，流式回复自动还原。
              </div>
            </div>
            <Switch
              ariaLabel="本地隐私脱敏护盾"
              checked={secretRedaction}
              onChange={(v) => void handleToggleShieldOption({ enableSecretRedaction: v })}
            />
          </div>
        </div>

        {testerOpen && (
          <div
            className="rounded-[var(--radius-sm)] border p-3 space-y-2.5"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)" }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-caption font-medium text-[var(--text-secondary)]">
                输入示例文本（含 API Key / 数据库密码 / .env 秘钥），验证脱敏与还原效果：
              </span>
              <button
                type="button"
                disabled={testingRedact}
                onClick={() => void handleRunRedactPreview()}
                className="rw-btn rw-btn-primary py-0.5 px-2.5 text-caption shrink-0"
              >
                {testingRedact ? "检测中…" : "立即检测"}
              </button>
            </div>
            <textarea
              rows={3}
              value={sampleText}
              onChange={(e) => setSampleText(e.target.value)}
              className="rw-input w-full font-mono-code text-caption resize-y"
            />
            {previewResult && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                <div
                  className="rounded-[var(--radius-xs)] border p-2.5 space-y-1"
                  style={{ backgroundColor: "var(--code-bg)", borderColor: "var(--code-border)" }}
                >
                  <div className="text-micro font-semibold text-[var(--code-muted)]">
                    发往外部厂商的脱敏结果（命中 {previewResult.matches.length} 处）
                  </div>
                  <pre className="text-caption font-mono-code whitespace-pre-wrap break-all m-0" style={{ color: "var(--code-text)" }}>
                    {previewResult.redactedText}
                  </pre>
                </div>
                <div
                  className="rounded-[var(--radius-xs)] border p-2.5 space-y-1"
                  style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
                >
                  <div className="text-micro font-semibold text-[var(--text-muted)]">
                    识别清单（不落盘原值）
                  </div>
                  {previewResult.matches.length === 0 ? (
                    <div className="text-caption text-[var(--text-muted)]">未检测到高置信度敏感凭据。</div>
                  ) : (
                    <div className="space-y-1">
                      {previewResult.matches.map((m, idx) => (
                        <div key={`${m.placeholder}-${idx}`} className="text-micro font-mono-code flex items-center justify-between gap-2">
                          <span className="text-[var(--accent-primary)] truncate">{m.kind} · {m.placeholder}</span>
                          <span className="text-[var(--text-muted)] shrink-0">{m.preview} ({m.length})</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Live Visual Routing Topology */}
      <div
        className="rounded-[var(--radius-md)] border p-4 space-y-3"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <span
              className={`w-2 h-2 rounded-full ${gatewayStatus?.running ? "rw-pulse" : ""}`}
              style={{
                backgroundColor: gatewayStatus?.running ? "var(--status-ok)" : "var(--text-muted)",
              }}
            />
            <span className="text-body-sm font-semibold text-[var(--text-primary)]">
              实时路由拓扑
            </span>
            <span className="text-caption text-[var(--text-muted)]">
              {activeGroup
                ? `当前策略：故障转移组「${activeGroup.name}」`
                : "当前策略：按默认供应商与优先级直连"}
            </span>
          </div>
          <button
            type="button"
            onClick={() => void loadData()}
            className="rw-btn rw-btn-ghost py-0.5 px-2 text-caption"
          >
            <RefreshCw className="w-3 h-3" />
            刷新状态
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-[180px_auto_190px_auto_1fr] items-center gap-2.5">
          {/* Column 1: Clients / Agents */}
          <div className="space-y-1.5">
            <div
              className="rounded-[var(--radius-sm)] border px-2.5 py-2 text-caption"
              style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
            >
              <div className="font-semibold text-[var(--text-primary)]">AI Studio</div>
              <div className="text-micro text-[var(--text-muted)]">内置多协议工作台</div>
            </div>
            {installedAgents.slice(0, 3).map((agent) => (
              <div
                key={agent.id}
                className="rounded-[var(--radius-sm)] border px-2.5 py-1.5 text-caption"
                style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
              >
                <div className="font-medium text-[var(--text-primary)] truncate">{agent.name}</div>
                <div className="text-micro text-[var(--text-muted)]">官方 CLI 订阅</div>
              </div>
            ))}
          </div>

          <ArrowRight className="w-4 h-4 text-[var(--text-muted)] hidden md:block shrink-0" />

          {/* Column 2: RiffWave Local Hub */}
          <div
            className="rounded-[var(--radius-md)] border p-3 text-center space-y-2"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: gatewayStatus?.running ? "var(--status-ok)" : "var(--border-default)",
            }}
          >
            <div
              className="w-8 h-8 mx-auto rounded-[var(--radius-sm)] flex items-center justify-center border"
              style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
            >
              <Cpu className="w-4 h-4 text-[var(--accent-primary)]" />
            </div>
            <div className="space-y-0.5">
              <div className="text-footnote font-semibold text-[var(--text-primary)]">RiffWave 网关</div>
              <div className="text-micro font-mono-code text-[var(--text-muted)]">
                {gatewayStatus?.host ?? "127.0.0.1"}:{gatewayStatus?.port ?? 17425}
              </div>
            </div>
            <button
              type="button"
              disabled={togglingGw}
              onClick={() => void handleToggleGw()}
              className={`rw-btn text-micro py-0.5 px-2.5 mx-auto ${
                gatewayStatus?.running ? "rw-btn-danger" : "rw-btn-primary"
              }`}
            >
              {gatewayStatus?.running ? (
                <>
                  <Square className="w-2.5 h-2.5 fill-current" /> 停止
                </>
              ) : (
                <>
                  <Play className="w-2.5 h-2.5 fill-current" /> 启动
                </>
              )}
            </button>
          </div>

          <ArrowRight className="w-4 h-4 text-[var(--text-muted)] hidden md:block shrink-0" />

          {/* Column 3: Upstream Pool with Live Health Badges */}
          <div className="space-y-1.5 min-w-0">
            {enabledProviders.length === 0 ? (
              <div
                className="rounded-[var(--radius-sm)] border border-dashed p-3 text-center text-caption text-[var(--text-muted)]"
                style={{ borderColor: "var(--border-default)" }}
              >
                暂无已启用供应商，请前往「供应商」页签添加
              </div>
            ) : (
              enabledProviders.slice(0, 6).map((p) => {
                const isDef = !activeGroup && activeProviderId === p.id;
                const isInGroup = activeGroup?.targets.some((t) => t.providerId === p.id) ?? false;
                const h = healthMap[p.id];
                const stateLabel =
                  !h || h.state === "healthy"
                    ? p.avgLatencyMs > 0
                      ? `${p.avgLatencyMs}ms`
                      : isLocalProviderUrl(p.baseUrl) && !p.hasApiKey
                        ? "本地免密"
                        : p.hasApiKey
                          ? `${p.keyCount} Key`
                          : "未填 Key"
                    : h.state === "auth_failed"
                      ? "密钥失效"
                      : h.state === "quota_exhausted"
                        ? `额度不足 ${h.cooldownRemainingSecs}s`
                        : `冷却 ${h.cooldownRemainingSecs}s`;
                const stateColor =
                  !h || h.state === "healthy"
                    ? "var(--text-muted)"
                    : h.state === "auth_failed"
                      ? "var(--status-err)"
                      : "var(--status-warn)";
                return (
                  <div
                    key={p.id}
                    className="rounded-[var(--radius-sm)] border px-2.5 py-1.5 flex items-center justify-between gap-2 min-w-0"
                    style={{
                      backgroundColor: isDef || isInGroup ? "var(--bg-selected)" : "var(--bg-elevated)",
                      borderColor:
                        h && h.state !== "healthy"
                          ? stateColor
                          : isDef || isInGroup
                            ? "var(--accent-primary)"
                            : "var(--border-subtle)",
                    }}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className="w-5 h-5 rounded-[var(--radius-xs)] text-micro font-mono-code font-semibold flex items-center justify-center shrink-0"
                        style={{ backgroundColor: "var(--bg-inset)", color: "var(--text-primary)" }}
                      >
                        {badgeForProvider(p.name, p.baseUrl)}
                      </span>
                      <span className="text-caption font-medium text-[var(--text-primary)] truncate">
                        {p.name}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <span
                        className="text-micro font-mono-code tabular-nums"
                        style={{ color: stateColor }}
                      >
                        {stateLabel}
                      </span>
                      {h && h.state !== "healthy" && (
                        <button
                          type="button"
                          onClick={() => void handleResetHealth(p.id)}
                          className="p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                          title="重置该线路冷却/熔断状态"
                        >
                          <RotateCcw className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Recent Decision Trace Strip */}
        {traces.length > 0 && (
          <div className="pt-2.5 border-t space-y-1" style={{ borderColor: "var(--border-subtle)" }}>
            <div className="text-micro font-semibold text-[var(--text-muted)]">最近路由决策</div>
            <div className="space-y-1">
              {traces.slice(0, 4).map((tr) => (
                <div
                  key={tr.id}
                  className="text-caption flex items-center justify-between gap-2 px-2 py-1 rounded-[var(--radius-xs)]"
                  style={{ backgroundColor: "var(--bg-elevated)" }}
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span
                      className="w-1.5 h-1.5 rounded-full shrink-0"
                      style={{
                        backgroundColor: tr.succeeded ? "var(--status-ok)" : "var(--status-err)",
                      }}
                    />
                    <span className="font-mono-code text-[var(--text-secondary)] truncate">
                      {tr.requestedModel}
                    </span>
                    <span className="text-[var(--text-muted)]">→</span>
                    <span className="font-medium text-[var(--text-primary)] truncate">
                      {tr.providerLabel}
                    </span>
                    {tr.failoverAttempt > 0 && (
                      <span
                        className="px-1 rounded-[var(--radius-xs)] text-micro shrink-0"
                        style={{
                          backgroundColor: "var(--status-warn-soft)",
                          color: "var(--status-warn)",
                        }}
                      >
                        故障切换 #{tr.failoverAttempt}
                      </span>
                    )}
                  </div>
                  <span className="font-mono-code text-micro text-[var(--text-muted)] shrink-0 tabular-nums">
                    {tr.latencyMs} ms
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Failover Groups & Model Aliases */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
        {/* Failover Groups */}
        <div className="space-y-3">
          <div>
            <h2 className="text-body-sm font-semibold m-0 flex items-center gap-1.5">
              <Activity className="w-4 h-4 text-[var(--accent-primary)]" />
              故障转移组（自动接力）
            </h2>
            <p className="text-footnote text-[var(--text-muted)] mt-0.5 mb-0">
              上游返回 401 / 402 / 429 限流或 5xx 时，按顺序自动切到下一可用供应商。
            </p>
          </div>

          <form
            onSubmit={(e) => void handleAddGroup(e)}
            className="rounded-[var(--radius-md)] border p-3.5 space-y-2.5"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <input
              type="text"
              value={groupName}
              onChange={(e) => setGroupName(e.target.value)}
              placeholder="转移组名称（如：主力编码高可用链）"
              className="rw-input w-full"
            />
            <div className="space-y-1">
              <div className="text-caption text-[var(--text-muted)]">
                勾选参与接力的供应商（按勾选顺序）：
              </div>
              {providers.length === 0 ? (
                <div className="text-footnote text-[var(--text-muted)]">
                  请先在「供应商」页签添加供应商。
                </div>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {providers.map((p) => {
                    const picked = groupSelectedIds.includes(p.id);
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() =>
                          setGroupSelectedIds((prev) =>
                            picked ? prev.filter((id) => id !== p.id) : [...prev, p.id]
                          )
                        }
                        className="rw-btn text-footnote py-1 px-2"
                        style={
                          picked
                            ? {
                                backgroundColor: "var(--accent-primary-soft)",
                                borderColor: "var(--accent-primary)",
                                color: "var(--accent-primary)",
                              }
                            : undefined
                        }
                      >
                        {picked && `${groupSelectedIds.indexOf(p.id) + 1}. `}
                        {p.name}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
            <input
              type="text"
              value={groupRetryCodes}
              onChange={(e) => setGroupRetryCodes(e.target.value)}
              placeholder="触发状态码：408, 429, 500, 502, 503, 504"
              className="rw-input w-full font-mono-code text-footnote"
            />
            <button type="submit" className="rw-btn rw-btn-primary w-full">
              <Plus className="w-3.5 h-3.5" />
              创建故障转移组
            </button>
          </form>

          <div className="space-y-2">
            {failoverGroups.map((g) => {
              const isActive = activeGroupId === g.id;
              return (
                <div
                  key={g.id}
                  className="rounded-[var(--radius-sm)] border p-3 flex items-start justify-between gap-2"
                  style={{
                    backgroundColor: isActive ? "var(--bg-selected)" : "var(--bg-panel)",
                    borderColor: isActive ? "var(--accent-primary)" : "var(--border-subtle)",
                  }}
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-body-sm font-medium text-[var(--text-primary)] truncate">
                        {g.name}
                      </span>
                      {isActive && (
                        <span
                          className="px-1.5 py-0.5 rounded-[var(--radius-xs)] text-micro shrink-0"
                          style={{
                            backgroundColor: "var(--accent-primary-soft)",
                            color: "var(--accent-primary)",
                          }}
                        >
                          生效中
                        </span>
                      )}
                    </div>
                    <div className="text-caption font-mono-code text-[var(--text-muted)]">
                      {g.targets
                        .map((t) => providers.find((p) => p.id === t.providerId)?.name || t.providerId)
                        .join(" → ")}
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => void handleActivateGroup(isActive ? null : g.id)}
                      className="rw-btn py-0.5 px-2 text-caption"
                    >
                      <Zap className="w-3 h-3" />
                      {isActive ? "取消默认" : "设为默认"}
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        const next = await riffwaveApi.deleteFailoverGroup(g.id);
                        setFailoverGroups(next);
                        if (isActive) await handleActivateGroup(null);
                        notify("info", "已删除故障转移组");
                      }}
                      className="rw-btn rw-btn-ghost p-1 text-[var(--status-err)]"
                      aria-label="删除故障转移组"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Model Aliases */}
        <div className="space-y-3">
          <div>
            <h2 className="text-body-sm font-semibold m-0 flex items-center gap-1.5">
              <GitBranch className="w-4 h-4 text-[var(--accent-primary)]" />
              模型别名映射（Model Aliases）
            </h2>
            <p className="text-footnote text-[var(--text-muted)] mt-0.5 mb-0">
              将外部 CLI 请求的模型名（如 `claude-sonnet`）无感重定向到指定供应商和模型。
            </p>
          </div>

          <form
            onSubmit={(e) => void handleAddAlias(e)}
            className="rounded-[var(--radius-md)] border p-3.5 space-y-2.5"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <input
              type="text"
              value={aliasName}
              onChange={(e) => setAliasName(e.target.value)}
              placeholder="请求别名（如：fast-coder）"
              className="rw-input w-full font-mono-code"
            />
            <select
              value={aliasProviderId}
              onChange={(e) => setAliasProviderId(e.target.value)}
              className="rw-input w-full"
            >
              <option value="">自动匹配已启用供应商</option>
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <input
              type="text"
              value={aliasTargetModel}
              onChange={(e) => setAliasTargetModel(e.target.value)}
              placeholder="映射目标模型（如：deepseek-chat）"
              className="rw-input w-full font-mono-code"
            />
            <button type="submit" className="rw-btn rw-btn-primary w-full">
              <Plus className="w-3.5 h-3.5" />
              保存别名规则
            </button>
          </form>

          <div className="space-y-2">
            {aliases.map((a) => (
              <div
                key={a.alias}
                className="rounded-[var(--radius-sm)] border p-2.5 flex items-center justify-between gap-2"
                style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
              >
                <div className="text-footnote font-mono-code min-w-0 truncate">
                  <span className="text-[var(--accent-primary)]">{a.alias}</span>
                  <span className="text-[var(--text-muted)]"> → </span>
                  <span className="text-[var(--text-primary)]">{a.targetModel}</span>
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    const next = await riffwaveApi.deleteAlias(a.alias);
                    setAliases(next);
                    notify("info", "已移除别名规则");
                  }}
                  className="rw-btn rw-btn-ghost p-1 text-[var(--status-err)]"
                  aria-label="删除别名"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
