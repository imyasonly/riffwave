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
import { useI18n } from "@/lib/i18n";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  FailoverGroupDto,
  ModelAliasDto,
  ProviderHealthDto,
  RedactionPreviewDto,
  UsageRecordDto,
} from "@/types/riffwave";
import { badgeForProvider, isLocalProviderUrl } from "./providerCatalog";

const DEFAULT_REDACT_SAMPLE_ZH =
  "OPENAI_API_KEY=sk-proj-1234567890abcdefghij1234567890\nDATABASE_URL=postgres://admin:supersecret@db.prod.local:5432/app\n# 请帮我检查这个连接配置是否安全";
const DEFAULT_REDACT_SAMPLE_EN =
  "OPENAI_API_KEY=sk-proj-1234567890abcdefghij1234567890\nDATABASE_URL=postgres://admin:supersecret@db.prod.local:5432/app\n# Please check if this connection config is safe";

export function RoutingTopologyTab() {
  const { tr } = useI18n();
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
  const [sampleText, setSampleText] = useState(() =>
    tr(DEFAULT_REDACT_SAMPLE_ZH, DEFAULT_REDACT_SAMPLE_EN)
  );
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
          patch.enableSmartCooldown
            ? tr("已开启智能熔断与限流冷却", "Enabled smart circuit breaker & rate-limit cooldown")
            : tr("已关闭智能熔断冷却", "Disabled smart cooldown")
        );
      }
      if (patch.enableSecretRedaction !== undefined) {
        setSecretRedaction(patch.enableSecretRedaction);
        notify(
          "success",
          patch.enableSecretRedaction
            ? tr("已开启本地隐私脱敏护盾（密钥不出本机）", "Enabled local privacy redaction shield (secrets never leave device)")
            : tr("已关闭本地隐私脱敏护盾", "Disabled local privacy redaction shield")
        );
      }
    } catch (err) {
      notify("error", tr("更新护盾配置失败", "Failed to update shield settings"), String(err));
    }
  };

  const handleResetHealth = async (providerId?: string) => {
    try {
      const snap = await riffwaveApi.resetRouteHealth(providerId);
      const map: Record<string, ProviderHealthDto> = {};
      for (const p of snap.providers) map[p.providerId] = p;
      setHealthMap(map);
      notify(
        "success",
        providerId
          ? tr("已重置该线路健康状态", "Reset route health state")
          : tr("已重置全部线路熔断与冷却状态", "Reset all route circuit breakers and cooldowns")
      );
    } catch (err) {
      notify("error", tr("重置失败", "Reset failed"), String(err));
    }
  };

  const handleRunRedactPreview = async () => {
    setTestingRedact(true);
    try {
      const res = await riffwaveApi.previewRedaction(sampleText);
      setPreviewResult(res);
    } catch (err) {
      notify("error", tr("脱敏测试失败", "Redaction test failed"), String(err));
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
      notify("success", next ? tr("本地网关已启动", "Local gateway started") : tr("本地网关已停止", "Local gateway stopped"));
    } catch (err) {
      notify("warn", tr("切换网关失败", "Failed to toggle gateway"), err instanceof Error ? err.message : String(err));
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
        groupId
          ? tr("已启用为默认故障转移路由组", "Set as default failover group")
          : tr("已切回单供应商默认路由", "Switched back to single-provider default route")
      );
    } catch (err) {
      notify("error", tr("切换默认路由组失败", "Failed to switch default routing group"), String(err));
    }
  };

  const handleAddGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!groupName.trim() || groupSelectedIds.length === 0) {
      notify("warn", tr("请输入组名并至少勾选 1 个供应商", "Enter a group name and select at least 1 provider"));
      return;
    }
    const codes = groupRetryCodes
      .split(/[,\s]+/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n >= 400 && n <= 599);
    try {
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
      notify("success", tr("已创建故障转移组", "Created failover group"));
    } catch (err) {
      notify("error", tr("创建故障转移组失败", "Failed to create failover group"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleAddAlias = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!aliasName.trim() || !aliasTargetModel.trim()) return;
    try {
      const next = await riffwaveApi.upsertAlias({
        alias: aliasName.trim(),
        providerId: aliasProviderId || null,
        targetModel: aliasTargetModel.trim(),
      });
      setAliases(next);
      setAliasName("");
      setAliasTargetModel("");
      notify("success", tr("已添加模型别名映射", "Added model alias mapping"));
    } catch (err) {
      notify("error", tr("添加模型别名失败", "Failed to add model alias"), err instanceof Error ? err.message : String(err));
    }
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
              {tr("RiffWave 智能护盾（错误防护与隐私脱敏）", "RiffWave Smart Shield (Resilience & Redaction)")}
            </span>
            {redactionsTotal > 0 && (
              <span
                className="px-1.5 py-0.5 rounded-full text-micro font-mono-code tabular-nums"
                style={{
                  backgroundColor: "var(--status-ok-soft)",
                  color: "var(--status-ok)",
                }}
              >
                {tr(`已拦截 ${redactionsTotal} 处敏感值`, `Redacted ${redactionsTotal} secrets`)}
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
                <span>{tr(`重置全部冷却 (${trippedCount})`, `Reset All (${trippedCount})`)}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setTesterOpen((v) => !v)}
              className="rw-btn py-0.5 px-2 text-caption"
            >
              <FlaskConical className="w-3 h-3 text-[var(--accent-primary)]" />
              <span>{testerOpen ? tr("收起脱敏测试", "Hide Redaction Test") : tr("脱敏试一试", "Test Redaction")}</span>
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
                {tr("智能熔断与限流冷却", "Smart Circuit Breaker & Cooldown")}
              </div>
              <div className="text-caption text-[var(--text-muted)]">
                {tr(
                  "401 密钥失效自动挂起，429 遵循 Retry-After 倒计时冷却并自动切换健康线路。",
                  "Auto-suspends 401 auth failures and honors 429 Retry-After cooldowns while failing over to healthy routes."
                )}
              </div>
            </div>
            <Switch
              ariaLabel={tr("智能熔断与限流冷却", "Smart circuit breaker and cooldown")}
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
                {tr("本地隐私脱敏护盾（可逆占位符）", "Local Privacy Redaction Shield")}
              </div>
              <div className="text-caption text-[var(--text-muted)]">
                {tr(
                  "请求发出前在 Rust 本地将 API Key / PEM / DB 密码替换为占位符，流式回复自动还原。",
                  "Replaces API keys, PEMs, and DB passwords with reversible placeholders locally in Rust before sending."
                )}
              </div>
            </div>
            <Switch
              ariaLabel={tr("本地隐私脱敏护盾", "Local privacy redaction shield")}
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
                {tr(
                  "输入示例文本（含 API Key / 数据库密码 / .env 秘钥），验证脱敏与还原效果：",
                  "Enter sample text (API keys, DB passwords, .env secrets) to preview redaction:"
                )}
              </span>
              <button
                type="button"
                disabled={testingRedact}
                onClick={() => void handleRunRedactPreview()}
                className="rw-btn rw-btn-primary py-0.5 px-2.5 text-caption shrink-0"
              >
                {testingRedact ? tr("检测中…", "Scanning…") : tr("立即检测", "Run Test")}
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
                    {tr(
                      `发往外部厂商的脱敏结果（命中 ${previewResult.matches.length} 处）`,
                      `Outbound Redacted Payload (${previewResult.matches.length} matched)`
                    )}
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
                    {tr("识别清单（不落盘原值）", "Detected Matches (raw values never persisted)")}
                  </div>
                  {previewResult.matches.length === 0 ? (
                    <div className="text-caption text-[var(--text-muted)]">
                      {tr("未检测到高置信度敏感凭据。", "No high-confidence credentials detected.")}
                    </div>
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
              {tr("实时路由拓扑", "Live Routing Topology")}
            </span>
            <span className="text-caption text-[var(--text-muted)]">
              {activeGroup
                ? tr(`当前策略：故障转移组「${activeGroup.name}」`, `Policy: Failover group "${activeGroup.name}"`)
                : tr("当前策略：按默认供应商与优先级直连", "Policy: Default provider & priority order")}
            </span>
          </div>
          <button
            type="button"
            onClick={() => void loadData()}
            className="rw-btn rw-btn-ghost py-0.5 px-2 text-caption"
          >
            <RefreshCw className="w-3 h-3" />
            {tr("刷新状态", "Refresh")}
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
              <div className="text-micro text-[var(--text-muted)]">{tr("内置多协议工作台", "Built-in multi-protocol workbench")}</div>
            </div>
            {installedAgents.slice(0, 3).map((agent) => (
              <div
                key={agent.id}
                className="rounded-[var(--radius-sm)] border px-2.5 py-1.5 text-caption"
                style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
              >
                <div className="font-medium text-[var(--text-primary)] truncate">{agent.name}</div>
                <div className="text-micro text-[var(--text-muted)]">{tr("官方 CLI 订阅", "Official CLI subscription")}</div>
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
              <div className="text-footnote font-semibold text-[var(--text-primary)]">
                {tr("RiffWave 网关", "RiffWave Gateway")}
              </div>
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
                  <Square className="w-2.5 h-2.5 fill-current" /> {tr("停止", "Stop")}
                </>
              ) : (
                <>
                  <Play className="w-2.5 h-2.5 fill-current" /> {tr("启动", "Start")}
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
                {tr("暂无已启用供应商，请前往「供应商」页签添加", "No enabled providers yet. Add one in the Providers tab.")}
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
                        ? tr("本地免密", "Local")
                        : p.hasApiKey
                          ? `${p.keyCount} Key`
                          : tr("未填 Key", "No Key")
                    : h.state === "auth_failed"
                      ? tr("密钥失效", "Auth Failed")
                      : h.state === "quota_exhausted"
                        ? tr(`额度不足 ${h.cooldownRemainingSecs}s`, `Quota ${h.cooldownRemainingSecs}s`)
                        : tr(`冷却 ${h.cooldownRemainingSecs}s`, `Cooling ${h.cooldownRemainingSecs}s`);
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
                          title={tr("重置该线路冷却/熔断状态", "Reset route cooldown/circuit state")}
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
            <div className="text-micro font-semibold text-[var(--text-muted)]">
              {tr("最近路由决策", "Recent Routing Decisions")}
            </div>
            <div className="space-y-1">
              {traces.slice(0, 4).map((trace) => (
                <div
                  key={trace.id}
                  className="text-caption flex items-center justify-between gap-2 px-2 py-1 rounded-[var(--radius-xs)]"
                  style={{ backgroundColor: "var(--bg-elevated)" }}
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span
                      className="w-1.5 h-1.5 rounded-full shrink-0"
                      style={{
                        backgroundColor: trace.succeeded ? "var(--status-ok)" : "var(--status-err)",
                      }}
                    />
                    <span className="font-mono-code text-[var(--text-secondary)] truncate">
                      {trace.requestedModel}
                    </span>
                    <span className="text-[var(--text-muted)]">→</span>
                    <span className="font-medium text-[var(--text-primary)] truncate">
                      {trace.providerLabel}
                    </span>
                    {trace.failoverAttempt > 0 && (
                      <span
                        className="px-1 rounded-[var(--radius-xs)] text-micro shrink-0"
                        style={{
                          backgroundColor: "var(--status-warn-soft)",
                          color: "var(--status-warn)",
                        }}
                      >
                        {tr(`故障切换 #${trace.failoverAttempt}`, `Failover #${trace.failoverAttempt}`)}
                      </span>
                    )}
                  </div>
                  <span className="font-mono-code text-micro text-[var(--text-muted)] shrink-0 tabular-nums">
                    {trace.latencyMs} ms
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
              {tr("故障转移组（自动接力）", "Failover Groups (Auto-Fallback)")}
            </h2>
            <p className="text-footnote text-[var(--text-muted)] mt-0.5 mb-0">
              {tr(
                "上游返回 401 / 402 / 429 限流或 5xx 时，按顺序自动切到下一可用供应商。",
                "Automatically falls back in priority order on upstream 401, 402, 429, or 5xx responses."
              )}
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
              placeholder={tr("转移组名称（如：主力编码高可用链）", "Group name (e.g., Primary Coding HA)")}
              className="rw-input w-full"
            />
            <div className="space-y-1">
              <div className="text-caption text-[var(--text-muted)]">
                {tr("勾选参与接力的供应商（按勾选顺序）：", "Select providers in fallback order:")}
              </div>
              {providers.length === 0 ? (
                <div className="text-footnote text-[var(--text-muted)]">
                  {tr("请先在「供应商」页签添加供应商。", "Add providers in the Providers tab first.")}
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
              placeholder={tr("触发状态码：408, 429, 500, 502, 503, 504", "Retry status codes: 408, 429, 500, 502, 503, 504")}
              className="rw-input w-full font-mono-code text-footnote"
            />
            <button type="submit" className="rw-btn rw-btn-primary w-full">
              <Plus className="w-3.5 h-3.5" />
              {tr("创建故障转移组", "Create Failover Group")}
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
                          {tr("生效中", "Active")}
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
                      {isActive ? tr("取消默认", "Unset Default") : tr("设为默认", "Set Default")}
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        const next = await riffwaveApi.deleteFailoverGroup(g.id);
                        setFailoverGroups(next);
                        if (isActive) await handleActivateGroup(null);
                        notify("info", tr("已删除故障转移组", "Deleted failover group"));
                      }}
                      className="rw-btn rw-btn-ghost p-1 text-[var(--status-err)]"
                      aria-label={tr("删除故障转移组", "Delete failover group")}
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
              {tr("模型别名映射（Model Aliases）", "Model Aliases")}
            </h2>
            <p className="text-footnote text-[var(--text-muted)] mt-0.5 mb-0">
              {tr(
                "将外部 CLI 请求的模型名（如 `claude-sonnet`）无感重定向到指定供应商和模型。",
                "Transparently redirect external CLI model names (e.g. `claude-sonnet`) to a target provider and model."
              )}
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
              placeholder={tr("请求别名（如：fast-coder）", "Requested alias (e.g., fast-coder)")}
              className="rw-input w-full font-mono-code"
            />
            <select
              value={aliasProviderId}
              onChange={(e) => setAliasProviderId(e.target.value)}
              className="rw-input w-full"
            >
              <option value="">{tr("自动匹配已启用供应商", "Auto-match enabled providers")}</option>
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
              placeholder={tr("映射目标模型（如：deepseek-chat）", "Target model (e.g., deepseek-chat)")}
              className="rw-input w-full font-mono-code"
            />
            <button type="submit" className="rw-btn rw-btn-primary w-full">
              <Plus className="w-3.5 h-3.5" />
              {tr("保存别名规则", "Save Alias Rule")}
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
                    notify("info", tr("已移除别名规则", "Removed alias rule"));
                  }}
                  className="rw-btn rw-btn-ghost p-1 text-[var(--status-err)]"
                  aria-label={tr("删除别名", "Delete alias")}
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
